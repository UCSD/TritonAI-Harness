import { AccountProfile, AccountRelayToken, TRITONAI_CONNECT_NAME } from "@t3tools/contracts";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Schema from "effect/Schema";
import { msg } from "gt-react-native";

import { m } from "../../i18n/messages";
import type { MobileCloudAccountSource } from "./cloudAccountService";

const RENEW_BEFORE_EXPIRY_SECONDS = 300;
const RELAY_TOKEN_REFRESH_MARGIN_SECONDS = 30;
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_RESPONSE_LENGTH = 32_768;

const EpochSeconds = Schema.Int.check(Schema.isGreaterThan(0));
const LoginStart = Schema.Struct({
  requestId: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{43}$/u)),
  verificationUrl: Schema.String,
  userCode: Schema.NullOr(Schema.String.check(Schema.isPattern(/^[A-Z0-9]{8}$/u))),
  expiresAt: EpochSeconds,
  pollIntervalSeconds: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 30 })),
});
const Credential = Schema.Struct({
  accessToken: Schema.NonEmptyString,
  expiresAt: EpochSeconds,
  profile: AccountProfile,
  renewalToken: Schema.optionalKey(Schema.NonEmptyString),
  renewalExpiresAt: Schema.optionalKey(EpochSeconds),
});
const StoredAccount = Schema.Struct({
  // A credential is only ever sent to the service that issued it.
  serviceUrl: Schema.String,
  credential: Credential,
  /** The relay's id for this account, known after the first relay token and needed offline. */
  relaySubject: Schema.NullOr(Schema.String),
});
type StoredAccount = typeof StoredAccount.Type;

const decodeLoginStart = Schema.decodeUnknownSync(Schema.fromJsonString(LoginStart));
const decodeCredential = Schema.decodeUnknownSync(Schema.fromJsonString(Credential));
const decodeRelayToken = Schema.decodeUnknownSync(Schema.fromJsonString(AccountRelayToken));
const decodeStoredAccount = Schema.decodeUnknownSync(Schema.fromJsonString(StoredAccount));
const encodeStoredAccount = Schema.encodeSync(Schema.fromJsonString(StoredAccount));

export interface UcsdAccountState {
  /** `loading` until the saved sign-in has been read, so nothing mistakes it for a sign-out. */
  readonly status: "loading" | "signed-out" | "starting" | "pending" | "signed-in";
  readonly profile: AccountProfile | null;
  readonly relaySubject: string | null;
  readonly userCode: string | null;
  readonly error: string | null;
}

export interface UcsdAccountDependencies {
  readonly serviceUrl: string;
  readonly fetch: typeof globalThis.fetch;
  /** Encrypted device storage for the one saved sign-in. */
  readonly storage: {
    readonly read: () => Promise<string | null>;
    readonly write: (value: string) => Promise<void>;
    readonly remove: () => Promise<void>;
  };
  readonly randomBytes: (length: number) => Uint8Array;
  readonly sha256: (data: Uint8Array) => Promise<Uint8Array>;
  /** Settles once the browser has closed, or right away where the platform cannot tell. */
  readonly openBrowser: (url: string) => Promise<void>;
  readonly closeBrowser: () => void;
  readonly nowMillis: () => number;
  readonly schedule: (callback: () => void, delayMs: number) => () => void;
}

interface PendingLogin {
  readonly requestId: string;
  readonly verificationUrl: string;
  readonly expiresAt: number;
  readonly pollIntervalMs: number;
  readonly verifier: string;
  polling: boolean;
}

const SIGNED_OUT = {
  status: "signed-out",
  profile: null,
  relaySubject: null,
  userCode: null,
  error: null,
} as const satisfies UcsdAccountState;

const unreachable = () => new Error(m(msg("The account service could not be reached. Try again.")));
const invalidResponse = () =>
  new Error(m(msg("The account service returned an invalid response.")));
const messageOf = (error: unknown) => (error instanceof Error ? error : unreachable()).message;

function parseResponse<A>(decode: (body: unknown) => A, body: string): A {
  if (body.length > MAX_RESPONSE_LENGTH) throw invalidResponse();
  try {
    return decode(body);
  } catch {
    throw invalidResponse();
  }
}

function isExpectedVerificationUrl(value: string, serviceUrl: string, requestId: string): boolean {
  try {
    const url = new URL(value);
    return (
      url.origin === serviceUrl &&
      url.pathname === "/login" &&
      !url.username &&
      !url.password &&
      !url.hash &&
      url.search === `?requestId=${requestId}`
    );
  } catch {
    return false;
  }
}

/**
 * Signs this phone in to TritonAI Accounts and mints the relay's short-lived tokens. Desktop and
 * web go through a Harness server for this; a phone has none, so it holds the credential itself.
 */
export function createUcsdAccountClient(deps: UcsdAccountDependencies) {
  let state: UcsdAccountState = { ...SIGNED_OUT, status: "loading" };
  let account: StoredAccount | null = null;
  let pending: PendingLogin | null = null;
  let relayToken: AccountRelayToken | null = null;
  const departingCleanupTokens = new Map<string, string>();
  // Bumped whenever the account changes hands, so late responses for the old one are dropped.
  let generation = 0;
  let restoring: Promise<void> | null = null;
  let renewing: Promise<StoredAccount | null> | null = null;
  let minting: Promise<string | null> | null = null;
  let storageTail: Promise<unknown> = Promise.resolve();
  let cancelPollTimer: (() => void) | null = null;
  const listeners = new Set<() => void>();

  const nowSeconds = () => Math.floor(deps.nowMillis() / 1_000);
  const publish = (update: Partial<UcsdAccountState>) => {
    state = { ...state, ...update };
    for (const listener of listeners) listener();
  };

  // One at a time and in order, so a slow save cannot land after the sign-out that follows it.
  const enqueueStorage = (operation: () => Promise<void>): Promise<void> => {
    const run = storageTail.then(operation);
    storageTail = run.catch(() => undefined);
    return run;
  };
  const save = (next: StoredAccount) => {
    const request = generation;
    return enqueueStorage(async () => {
      if (request === generation) await deps.storage.write(encodeStoredAccount(next));
    });
  };

  const post = async (
    path: string,
    input: { readonly token?: string; readonly body?: Readonly<Record<string, string>> },
  ): Promise<{ readonly status: number; readonly body: string }> => {
    const controller = new AbortController();
    const cancelTimeout = deps.schedule(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      const response = await deps.fetch(`${deps.serviceUrl}${path}`, {
        method: "POST",
        headers: {
          Accept: "application/json",
          ...(input.token ? { Authorization: `Bearer ${input.token}` } : {}),
          ...(input.body ? { "Content-Type": "application/json" } : {}),
        },
        ...(input.body ? { body: JSON.stringify(input.body) } : {}),
        redirect: "error",
        credentials: "omit",
        signal: controller.signal,
      });
      return { status: response.status, body: await response.text() };
    } catch {
      throw unreachable();
    } finally {
      cancelTimeout();
    }
  };

  const revoke = async (credential: StoredAccount["credential"]) => {
    // Best effort: an unreachable service must not keep someone signed in on this phone.
    await post("/v1/logout", { token: credential.renewalToken ?? credential.accessToken }).catch(
      () => undefined,
    );
  };

  /** Drops the account from memory at once; the returned promise settles when storage follows. */
  const clearAccount = (error: string | null = null): Promise<void> => {
    generation += 1;
    account = null;
    pending = null;
    relayToken = null;
    renewing = null;
    minting = null;
    cancelPollTimer?.();
    cancelPollTimer = null;
    publish({ ...SIGNED_OUT, error });
    return enqueueStorage(deps.storage.remove);
  };
  const endSession = () => {
    clearAccount(m(msg("Your UC San Diego sign-in expired. Sign in again."))).catch(
      () => undefined,
    );
    return null;
  };

  const restore = (): Promise<void> => {
    if (state.status !== "loading") return Promise.resolve();
    restoring ??= (async () => {
      const request = generation;
      let encoded: string | null;
      try {
        encoded = await deps.storage.read();
      } catch {
        // Unreadable is not signed out: a locked keychain opens on the next attempt.
        restoring = null;
        const message = m(msg("Your saved sign-in could not be read. Try again."));
        publish({ error: message });
        throw new Error(message);
      }
      if (request !== generation) return;
      let stored: StoredAccount | null = null;
      try {
        stored = encoded === null ? null : decodeStoredAccount(encoded);
      } catch {
        // A sign-in this version cannot read is replaced by the next one.
      }
      if (stored === null || stored.serviceUrl !== deps.serviceUrl) {
        if (encoded === null) publish(SIGNED_OUT);
        else await clearAccount().catch(() => undefined);
        return;
      }
      account = stored;
      publish({
        ...SIGNED_OUT,
        status: "signed-in",
        profile: stored.credential.profile,
        relaySubject: stored.relaySubject,
      });
    })();
    return restoring;
  };

  const renew = (current: StoredAccount): Promise<StoredAccount | null> => {
    const { renewalToken, renewalExpiresAt } = current.credential;
    if (!renewalToken || !renewalExpiresAt || renewalExpiresAt <= nowSeconds()) {
      return Promise.resolve(endSession());
    }
    if (renewing) return renewing;
    const request = generation;
    const operation = (async () => {
      const response = await post("/v1/session/refresh", { token: renewalToken });
      if (request !== generation) return null;
      if (response.status === 401 || response.status === 403) return endSession();
      if (response.status !== 200) throw unreachable();
      const renewed = parseResponse(decodeCredential, response.body);
      if (
        renewed.profile.issuer !== current.credential.profile.issuer ||
        renewed.profile.subject !== current.credential.profile.subject ||
        renewed.expiresAt <= nowSeconds()
      ) {
        throw invalidResponse();
      }
      const next: StoredAccount = {
        ...current,
        credential: { ...current.credential, ...renewed },
      };
      account = next;
      publish({ profile: renewed.profile });
      // The renewal token on disk still works, so a failed write only costs another renewal.
      await save(next).catch(() => undefined);
      return request === generation ? next : null;
    })();
    renewing = operation;
    const settled = () => {
      if (renewing === operation) renewing = null;
    };
    operation.then(settled, settled);
    return operation;
  };

  /** The signed-in account with a usable access token, or null once its sign-in has ended. */
  const freshAccount = async (): Promise<StoredAccount | null> => {
    const current = account;
    if (!current) return null;
    const { expiresAt, renewalToken } = current.credential;
    const remaining = expiresAt - nowSeconds();
    if (remaining > RENEW_BEFORE_EXPIRY_SECONDS || (remaining > 0 && !renewalToken)) return current;
    try {
      return await renew(current);
    } catch (error) {
      if (remaining > 0 && account === current) return current;
      throw error;
    }
  };

  const mint = async (): Promise<string | null> => {
    const request = generation;
    const requestToken = (current: StoredAccount) =>
      post("/v1/connect/relay-token", { token: current.credential.accessToken });
    let current = await freshAccount();
    if (!current) return null;
    let response = await requestToken(current);
    if (request !== generation) return null;
    if (response.status === 401) {
      current = await renew(current);
      if (!current) return null;
      response = await requestToken(current);
      if (request !== generation) return null;
      if (response.status === 401) return endSession();
    }
    // Being refused Connect says nothing about the sign-in itself, so it is kept.
    if (response.status === 403) {
      throw new Error(
        m(
          msg("Your UC San Diego account is not authorized to use {connect}.", {
            connect: TRITONAI_CONNECT_NAME,
          }),
        ),
      );
    }
    if (response.status !== 200) throw unreachable();
    const minted = parseResponse(decodeRelayToken, response.body);
    if (
      minted.expiresAt <= nowSeconds() ||
      minted.profile.issuer !== current.credential.profile.issuer ||
      minted.profile.subject !== current.credential.profile.subject
    ) {
      throw invalidResponse();
    }
    relayToken = minted;
    if (current.relaySubject !== minted.sub) {
      account = { ...current, relaySubject: minted.sub };
      // The next token read learns the id again if this write is lost.
      void save(account).catch(() => undefined);
    }
    departingCleanupTokens.delete(minted.sub);
    if (state.relaySubject !== minted.sub || state.error !== null) {
      publish({ relaySubject: minted.sub, error: null });
    }
    return minted.token;
  };

  /** Null when signed out; rejects when the account is kept but no token can be had right now. */
  const readRelayToken = async (): Promise<string | null> => {
    await restore();
    if (!account) return null;
    if (relayToken && relayToken.expiresAt - RELAY_TOKEN_REFRESH_MARGIN_SECONDS > nowSeconds()) {
      return relayToken.token;
    }
    if (minting) return minting;
    const request = generation;
    const operation = mint().catch((error: unknown) => {
      if (request !== generation) return null;
      publish({ error: messageOf(error) });
      throw error;
    });
    minting = operation;
    const settled = () => {
      if (minting === operation) minting = null;
    };
    operation.then(settled, settled);
    return operation;
  };

  const schedulePoll = (login: PendingLogin) => {
    cancelPollTimer?.();
    cancelPollTimer = deps.schedule(() => void poll(login), login.pollIntervalMs);
  };

  const poll = async (login: PendingLogin): Promise<void> => {
    if (pending !== login || login.polling) return;
    if (login.expiresAt <= nowSeconds()) {
      deps.closeBrowser();
      clearAccount(m(msg("Sign-in expired. Start again."))).catch(() => undefined);
      return;
    }
    login.polling = true;
    try {
      const response = await post("/v1/login/token", {
        body: { requestId: login.requestId, codeVerifier: login.verifier },
      }).catch(() => null);
      if (response === null || [202, 429].includes(response.status) || response.status >= 500) {
        if (pending === login) schedulePoll(login);
        return;
      }
      let credential: StoredAccount["credential"];
      try {
        if (response.status !== 200) {
          throw new Error(
            response.status === 410
              ? m(msg("Sign-in expired. Start again."))
              : m(msg("The account service could not complete sign-in. Start again.")),
          );
        }
        credential = parseResponse(decodeCredential, response.body);
        if (credential.expiresAt <= nowSeconds()) throw invalidResponse();
      } catch (error) {
        if (pending !== login) return;
        deps.closeBrowser();
        clearAccount(messageOf(error)).catch(() => undefined);
        return;
      }
      if (pending !== login) {
        await revoke(credential);
        return;
      }
      // Stop further timers while writing the redeemed credential to encrypted storage.
      cancelPollTimer?.();
      cancelPollTimer = null;
      const next: StoredAccount = { serviceUrl: deps.serviceUrl, credential, relaySubject: null };
      try {
        await save(next);
      } catch {
        if (pending === login) {
          deps.closeBrowser();
          clearAccount(m(msg("Your sign-in could not be saved on this device. Try again."))).catch(
            () => undefined,
          );
        }
        await revoke(credential);
        return;
      }
      // Cancelled while saving: the cancel queued its own removal behind this write.
      if (pending !== login) {
        await revoke(credential);
        return;
      }
      pending = null;
      account = next;
      deps.closeBrowser();
      publish({ ...SIGNED_OUT, status: "signed-in", profile: credential.profile });
      // Learns the relay's account id, which is what brings the linked machines in.
      await readRelayToken().catch(() => undefined);
    } finally {
      login.polling = false;
    }
  };

  const reopenBrowser = async (): Promise<void> => {
    const login = pending;
    if (!login) return;
    publish({ error: null });
    try {
      await deps.openBrowser(login.verificationUrl);
    } catch {
      if (pending === login) {
        publish({
          error: m(msg("Could not open the sign-in page. Use Reopen browser to try again.")),
        });
      }
      return;
    }
    await poll(login);
  };

  const signIn = async (): Promise<void> => {
    try {
      await restore();
    } catch {
      return;
    }
    if (state.status !== "signed-out") return;
    generation += 1;
    const request = generation;
    publish({ ...SIGNED_OUT, status: "starting" });
    try {
      const verifier = Base64Url.encode(deps.randomBytes(48));
      const codeChallenge = Base64Url.encode(await deps.sha256(new TextEncoder().encode(verifier)));
      const response = await post("/v1/login/start", { body: { codeChallenge } });
      if (request !== generation) return;
      if (response.status !== 200) {
        throw new Error(m(msg("The account service could not start sign-in.")));
      }
      const started = parseResponse(decodeLoginStart, response.body);
      if (
        !isExpectedVerificationUrl(started.verificationUrl, deps.serviceUrl, started.requestId) ||
        started.expiresAt <= nowSeconds()
      ) {
        throw invalidResponse();
      }
      const login: PendingLogin = {
        requestId: started.requestId,
        verificationUrl: started.verificationUrl,
        expiresAt: started.expiresAt,
        pollIntervalMs: started.pollIntervalSeconds * 1_000,
        verifier,
        polling: false,
      };
      pending = login;
      publish({ status: "pending", userCode: started.userCode });
      schedulePoll(login);
    } catch (error) {
      if (request === generation) publish({ ...SIGNED_OUT, error: messageOf(error) });
      return;
    }
    await reopenBrowser();
  };

  const cancelSignIn = async (): Promise<void> => {
    if (state.status !== "starting" && state.status !== "pending") return;
    deps.closeBrowser();
    await clearAccount().catch(() => undefined);
  };

  const mintCleanupRelayToken = async (
    current: StoredAccount,
  ): Promise<{ cleanupToken: string | null; credentialToRevoke: StoredAccount["credential"] }> => {
    const departingAccountId = current.relaySubject;
    let credentialToRevoke = current.credential;
    if (departingAccountId === null) {
      return { cleanupToken: null, credentialToRevoke };
    }
    if (
      relayToken &&
      relayToken.expiresAt > nowSeconds() &&
      relayToken.sub === departingAccountId
    ) {
      return { cleanupToken: relayToken.token, credentialToRevoke };
    }

    const requestCleanupToken = async (
      accessToken: string,
    ): Promise<{ status: number; token: string | null }> => {
      const response = await post("/v1/connect/relay-token", { token: accessToken });
      if (response.status !== 200) {
        return { status: response.status, token: null };
      }
      const minted = parseResponse(decodeRelayToken, response.body);
      return {
        status: 200,
        token:
          minted.expiresAt > nowSeconds() &&
          minted.sub === departingAccountId &&
          minted.profile.issuer === current.credential.profile.issuer &&
          minted.profile.subject === current.credential.profile.subject
            ? minted.token
            : null,
      };
    };

    const renewAccessTokenForCleanup = async (): Promise<string | null> => {
      const { renewalToken, renewalExpiresAt } = current.credential;
      if (!renewalToken || !renewalExpiresAt || renewalExpiresAt <= nowSeconds()) {
        return null;
      }
      const response = await post("/v1/session/refresh", { token: renewalToken });
      if (response.status !== 200) return null;
      const renewed = parseResponse(decodeCredential, response.body);
      if (
        renewed.profile.issuer !== current.credential.profile.issuer ||
        renewed.profile.subject !== current.credential.profile.subject ||
        renewed.expiresAt <= nowSeconds()
      ) {
        return null;
      }
      credentialToRevoke = { ...current.credential, ...renewed };
      return renewed.accessToken;
    };

    try {
      let accessToken: string | null =
        current.credential.expiresAt > nowSeconds() ? current.credential.accessToken : null;
      let renewed = false;
      if (accessToken === null) {
        accessToken = await renewAccessTokenForCleanup();
        renewed = true;
      }
      if (accessToken === null) {
        return { cleanupToken: null, credentialToRevoke };
      }
      let result = await requestCleanupToken(accessToken);
      if (result.status === 401 && !renewed) {
        const refreshedAccessToken = await renewAccessTokenForCleanup();
        if (refreshedAccessToken === null) {
          return { cleanupToken: null, credentialToRevoke };
        }
        result = await requestCleanupToken(refreshedAccessToken);
      }
      return { cleanupToken: result.token, credentialToRevoke };
    } catch {
      return { cleanupToken: null, credentialToRevoke };
    }
  };

  const signOut = async (): Promise<void> => {
    await restore().catch(() => undefined);
    const request = generation;
    const current = account;
    const departingAccountId = current?.relaySubject ?? null;
    // Capture a relay token for the departing account without mutating session state so a
    // storage-removal failure never leaves the UI falsely signed out.
    const cleanup = current
      ? await mintCleanupRelayToken(current)
      : { cleanupToken: null, credentialToRevoke: null };
    if (request !== generation) return;
    try {
      await enqueueStorage(deps.storage.remove);
    } catch {
      publish({
        error: m(msg("Your saved sign-in could not be removed from this device. Try again.")),
      });
      return;
    }
    if (request !== generation) return;
    if (departingAccountId !== null && cleanup.cleanupToken !== null) {
      departingCleanupTokens.set(departingAccountId, cleanup.cleanupToken);
    }
    generation += 1;
    account = null;
    pending = null;
    relayToken = null;
    renewing = null;
    minting = null;
    cancelPollTimer?.();
    cancelPollTimer = null;
    publish(SIGNED_OUT);
    if (cleanup.credentialToRevoke) {
      await revoke(cleanup.credentialToRevoke);
    }
  };

  const consumeCleanupRelayToken = async (accountId: string | null): Promise<string | null> => {
    if (accountId === null) return null;
    const token = departingCleanupTokens.get(accountId) ?? null;
    if (token !== null) {
      departingCleanupTokens.delete(accountId);
    }
    return token;
  };

  /** Catches up after the app was suspended: timers do not run in the background. */
  const resume = async (): Promise<void> => {
    try {
      await restore();
      if (pending) await poll(pending);
      else if (account?.relaySubject === null) await readRelayToken();
      else await freshAccount();
    } catch {
      // The state already carries the reason, and the next foreground or read tries again.
    }
  };

  return {
    getSnapshot: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    signIn,
    cancelSignIn,
    reopenBrowser,
    signOut,
    resume,
    readRelayToken,
    consumeCleanupRelayToken,
  };
}

export type UcsdAccountClient = ReturnType<typeof createUcsdAccountClient>;

/** Presents the UCSD account to the service that activates the relay for whoever is signed in. */
export function ucsdAccountSource(client: UcsdAccountClient): MobileCloudAccountSource {
  return {
    addListener: (listener) => {
      const emit = () => {
        const { status, relaySubject } = client.getSnapshot();
        // Not an account yet, but not a sign-out either: saved environments must survive both.
        if (status === "loading" || (status === "signed-in" && relaySubject === null)) return;
        listener({
          client: { id: "ucsd-accounts" },
          user: relaySubject === null ? null : { id: relaySubject },
        });
      };
      emit();
      return client.subscribe(emit);
    },
    readRelayToken: client.readRelayToken,
    readCleanupRelayToken: client.consumeCleanupRelayToken,
    autoConnectEnvironments: true,
  };
}
