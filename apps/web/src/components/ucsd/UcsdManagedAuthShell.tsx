import { createCloudAccountService, type CloudAccountSource } from "@t3tools/client-runtime/relay";
import {
  accountCommandValue,
  createAccountLoginController,
} from "@t3tools/client-runtime/state/server";
import {
  AuthRelayConfigureScope,
  TRITONAI_CONNECT_NAME,
  type AccountRelayToken,
} from "@t3tools/contracts";
import { accountCallbackId } from "@t3tools/shared/accountCallback";
import { T, Var, useGT } from "gt-react";
import { LogOutIcon, ServerIcon, SmartphoneIcon } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";

import { CloudAuthProvider, type CloudAuthContextValue } from "../../cloud/cloudAuth";
import {
  activateManagedRelayAuthentication,
  cleanUpManagedRelayAccount,
  deactivateManagedRelayAuthentication,
} from "../../cloud/managedRelaySession";
import { useClientSettings } from "../../hooks/useSettings";
import { useStableCallback } from "../../hooks/useStableCallback";
import { ensureLocalApi } from "../../localApi";
import { usePrimaryEnvironmentId } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import {
  useEnvironmentScope,
  useEnvironmentScopeDenied,
  usePreparedConnection,
} from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { MobileClientsUserProfilePage } from "../clerk/MobileClientsUserProfilePage";
import type { T3ConnectAccountPageUrl } from "../clerk/T3ConnectAccountPages";
import { T3ConnectUserProfilePage } from "../clerk/T3ConnectUserProfilePage";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";

const RELAY_TOKEN_REFRESH_MARGIN_SECONDS = 30;
const EMPTY_ACCOUNT_SNAPSHOT = {
  account: null,
  busy: false,
  error: null,
  checkedAt: null,
} as const;

type CloudAccountListener = Parameters<CloudAccountSource["addListener"]>[0];

interface UcsdAccountSource extends CloudAccountSource {
  readonly readRelayToken: () => Promise<string | null>;
}

interface RelayTokenUiState {
  readonly key: string | null;
  readonly sub: string | null;
  readonly error: string | null;
}

const ucsdManagedRelayAccountService = createCloudAccountService<UcsdAccountSource>({
  deactivate: deactivateManagedRelayAuthentication,
  detach: deactivateManagedRelayAuthentication,
  cleanUp: cleanUpManagedRelayAccount,
  activate: ({ source, accountId }) =>
    activateManagedRelayAuthentication(accountId, source.readRelayToken),
});

/**
 * UCSD OAuth auth shell for TritonAI Connect.
 * Sources identity and relay-audience JWTs from the local Harness server's `AccountService`
 * instead of loading Clerk, while feeding upstream's `createCloudAccountService`.
 */
export default function UcsdManagedAuthShell({ children }: { readonly children: ReactNode }) {
  const gt = useGT();
  const betaEnabled = useClientSettings((settings) => settings.tritonConnectBetaEnabled);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const preparedConnection = usePreparedConnection(primaryEnvironmentId);
  const canMintRelayToken = useEnvironmentScope(primaryEnvironmentId, AuthRelayConfigureScope);
  const relayPermissionDenied = useEnvironmentScopeDenied(
    primaryEnvironmentId,
    AuthRelayConfigureScope,
  );

  const getStatusCmd = useAtomCommand(serverEnvironment.getAccountStatus, { reportFailure: false });
  const startLoginCmd = useAtomCommand(serverEnvironment.startAccountLogin, {
    reportFailure: false,
  });
  const pollLoginCmd = useAtomCommand(serverEnvironment.pollAccountLogin, { reportFailure: false });
  const signOutCmd = useAtomCommand(serverEnvironment.signOutAccount, { reportFailure: false });
  const getRelayTokenCmd = useAtomCommand(serverEnvironment.getAccountRelayToken, {
    reportFailure: false,
  });

  const cachedTokenRef = useRef<{ readonly key: string; readonly token: AccountRelayToken } | null>(
    null,
  );
  const inFlightTokenRef = useRef<{
    readonly key: string;
    readonly generation: number;
    readonly promise: Promise<AccountRelayToken | null>;
  } | null>(null);
  const authGenerationRef = useRef(0);
  const [relayState, setRelayState] = useState<RelayTokenUiState>({
    key: null,
    sub: null,
    error: null,
  });
  const [signInOpen, setSignInOpen] = useState(false);
  const [accountPage, setAccountPage] = useState<T3ConnectAccountPageUrl | null>(null);

  const invalidateTokenCache = useStableCallback(() => {
    authGenerationRef.current += 1;
    cachedTokenRef.current = null;
    inFlightTokenRef.current = null;
    setRelayState({ key: null, sub: null, error: null });
  });

  const controller = primaryEnvironmentId
    ? createAccountLoginController({
        getStatus: async () =>
          accountCommandValue(
            await getStatusCmd({ environmentId: primaryEnvironmentId, input: {} }),
          ),
        start: async () => {
          const bridge = window.desktopBridge?.accountLogin;
          if (!bridge) {
            return accountCommandValue(
              await startLoginCmd({ environmentId: primaryEnvironmentId, input: {} }),
            );
          }
          const receiver = await bridge.prepare();
          try {
            const account = accountCommandValue(
              await startLoginCmd({
                environmentId: primaryEnvironmentId,
                input: { returnUrl: receiver.returnUrl },
              }),
            );
            if (account.returnUrl !== receiver.returnUrl) await bridge.cancel(receiver.id);
            return account;
          } catch (error) {
            await bridge.cancel(receiver.id);
            throw error;
          }
        },
        poll: async (account) => {
          const id = account.returnUrl ? accountCallbackId(account.returnUrl) : null;
          const bridge = window.desktopBridge?.accountLogin;
          const completion = id && bridge ? await bridge.read(id) : null;
          const next = accountCommandValue(
            await pollLoginCmd({ environmentId: primaryEnvironmentId, input: completion ?? {} }),
          );
          if (id && bridge && next.status !== "pending") await bridge.cancel(id);
          return next;
        },
        signOut: async (account) => {
          const id = account?.returnUrl ? accountCallbackId(account.returnUrl) : null;
          if (id) await window.desktopBridge?.accountLogin?.cancel(id);
          invalidateTokenCache();
          return accountCommandValue(
            await signOutCmd({ environmentId: primaryEnvironmentId, input: {} }),
          );
        },
        openExternal: (url) => ensureLocalApi().shell.openExternal(url),
        now: Date.now,
        schedule: (callback, delay) => {
          const timer = setTimeout(callback, delay);
          return () => clearTimeout(timer);
        },
      })
    : null;

  const subscribe = (listener: () => void) =>
    controller ? controller.subscribe(listener) : () => {};
  const getSnapshot = () => (controller ? controller.getSnapshot() : EMPTY_ACCOUNT_SNAPSHOT);
  const { account, busy, error } = useSyncExternalStore(subscribe, getSnapshot);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- activates UCSD account status polling while the primary environment connection is ready and Connect beta is enabled
  useEffect(() => {
    if (!betaEnabled || !controller || preparedConnection._tag === "None") return;
    return controller.activate();
  }, [betaEnabled, controller, preparedConnection]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- rechecks sign-in when returning from the system browser
  useEffect(() => {
    if (!betaEnabled || !controller) return;
    const onFocus = () => {
      void controller.check();
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [betaEnabled, controller]);

  const isAccountSignedIn = account?.status === "signed-in";
  const isAccountPending = account?.status === "pending";
  const accountIdentityKey =
    betaEnabled && canMintRelayToken && isAccountSignedIn && primaryEnvironmentId
      ? `${primaryEnvironmentId}:${account?.profile?.email ?? ""}:${account?.profile?.displayName ?? ""}`
      : null;

  const relaySub =
    accountIdentityKey !== null && relayState.key === accountIdentityKey ? relayState.sub : null;
  const tokenError =
    accountIdentityKey !== null && relayState.key === accountIdentityKey ? relayState.error : null;

  const fetchRelayTokenRecord = useStableCallback(async (): Promise<AccountRelayToken | null> => {
    if (!primaryEnvironmentId || !accountIdentityKey || !canMintRelayToken) return null;
    const generation = authGenerationRef.current;
    const cached = cachedTokenRef.current;
    const nowSeconds = Math.floor(Date.now() / 1_000);
    if (
      cached &&
      cached.key === accountIdentityKey &&
      cached.token.expiresAt - RELAY_TOKEN_REFRESH_MARGIN_SECONDS > nowSeconds
    ) {
      return cached.token;
    }
    const inFlight = inFlightTokenRef.current;
    if (inFlight && inFlight.key === accountIdentityKey && inFlight.generation === generation) {
      return inFlight.promise;
    }
    const clearInFlight = () => {
      if (inFlightTokenRef.current?.generation === generation) {
        inFlightTokenRef.current = null;
      }
    };
    const promise = getRelayTokenCmd({ environmentId: primaryEnvironmentId, input: {} })
      .then((result) => {
        const minted = accountCommandValue(result);
        if (authGenerationRef.current !== generation) {
          return null;
        }
        cachedTokenRef.current = { key: accountIdentityKey, token: minted };
        setRelayState({ key: accountIdentityKey, sub: minted.sub, error: null });
        setSignInOpen(false);
        return minted;
      })
      .catch((err: unknown) => {
        if (authGenerationRef.current !== generation) {
          return null;
        }
        cachedTokenRef.current = null;
        setRelayState({
          key: accountIdentityKey,
          sub: null,
          error:
            err instanceof Error
              ? err.message
              : gt("Could not mint {connect} token.", { connect: TRITONAI_CONNECT_NAME }),
        });
        return null;
      })
      .finally(clearInFlight);
    inFlightTokenRef.current = { key: accountIdentityKey, generation, promise };
    return promise;
  });

  const getRelayToken = useStableCallback(async (): Promise<string | null> => {
    const minted = await fetchRelayTokenRecord();
    return minted?.token ?? null;
  });

  // Invalidate cached tokens and mint a fresh relay token whenever the active identity changes.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- resolves canonical relay subject when UCSD sign-in identity changes
  useEffect(() => {
    authGenerationRef.current += 1;
    cachedTokenRef.current = null;
    inFlightTokenRef.current = null;
    if (!accountIdentityKey) {
      return;
    }
    void fetchRelayTokenRecord();
  }, [accountIdentityKey, fetchRelayTokenRecord]);

  // Bridge UCSD auth state into upstream's `createCloudAccountService`.
  const listenersRef = useRef<Set<CloudAccountListener>>(new Set());

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- attaches UCSD account source to upstream managed relay account service
  useEffect(() => {
    const source: UcsdAccountSource = {
      addListener: (listener) => {
        listenersRef.current.add(listener);
        return () => {
          listenersRef.current.delete(listener);
        };
      },
      readRelayToken: () => getRelayToken(),
    };
    return ucsdManagedRelayAccountService.attach(source);
  }, [getRelayToken]);

  const hasPublishedUserRef = useRef(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- notifies upstream account service when UCSD relay identity changes
  useEffect(() => {
    if (!betaEnabled) {
      if (!hasPublishedUserRef.current) return;
      hasPublishedUserRef.current = false;
      const resources = { client: { id: "ucsd-accounts" }, user: null };
      for (const listener of listenersRef.current) {
        listener(resources);
      }
      return;
    }
    if (account === null) return;
    if (isAccountSignedIn && !relayPermissionDenied && !relaySub && !hasPublishedUserRef.current) {
      return;
    }
    const nextUser = isAccountSignedIn && relaySub ? { id: relaySub } : null;
    hasPublishedUserRef.current = nextUser !== null;
    const resources = {
      client: { id: "ucsd-accounts" },
      user: nextUser,
    };
    for (const listener of listenersRef.current) {
      listener(resources);
    }
  }, [account, betaEnabled, isAccountSignedIn, relayPermissionDenied, relaySub]);

  const isLoaded =
    betaEnabled &&
    primaryEnvironmentId !== null &&
    account !== null &&
    (!isAccountSignedIn || relayPermissionDenied || relaySub !== null || tokenError !== null);
  const isSignedIn = betaEnabled && isAccountSignedIn && relaySub !== null;
  const profile = account?.profile
    ? {
        displayName: account.profile.displayName || account.profile.email || gt("UC San Diego"),
        email: account.profile.email,
      }
    : null;

  const openSignIn = () => {
    setSignInOpen(true);
    if (controller && !relayPermissionDenied && account?.status === "signed-out") {
      void controller.signIn();
    }
  };

  const signOut = async () => {
    setAccountPage(null);
    if (controller) {
      await controller.signOut();
    }
  };

  const retryLoad = () => {
    setRelayState({ key: null, sub: null, error: null });
    if (controller) {
      void controller.check();
    }
    if (accountIdentityKey) {
      void fetchRelayTokenRecord();
    }
  };

  const authValue: CloudAuthContextValue = {
    mode: "ucsd",
    isLoaded,
    isSignedIn,
    userId: relaySub,
    profile,
    loadFailed: Boolean(tokenError && isAccountSignedIn && !relaySub),
    getRelayToken,
    openSignIn,
    signOut,
    retryLoad,
    openAccountPage: isSignedIn ? (page = "t3-connect") => setAccountPage(page) : null,
  };

  return (
    <CloudAuthProvider value={authValue}>
      {children}

      <Dialog open={signInOpen} onOpenChange={setSignInOpen}>
        <DialogPopup className="max-w-md">
          <DialogHeader>
            <DialogTitle>
              <T>
                Sign in to <Var>{TRITONAI_CONNECT_NAME}</Var>
              </T>
            </DialogTitle>
            <DialogDescription>
              <T>
                Use your UC San Diego Single Sign-On account to link and reach your environments.
              </T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="space-y-3">
              {!primaryEnvironmentId ? (
                <p className="text-sm text-muted-foreground">
                  <T>Connect to your local environment first to sign in with UC San Diego.</T>
                </p>
              ) : relayPermissionDenied ? (
                <p className="text-sm text-destructive">
                  <T>
                    This session does not have permission to manage{" "}
                    <Var>{TRITONAI_CONNECT_NAME}</Var> on this environment.
                  </T>
                </p>
              ) : account && !account.configured ? (
                <p className="text-sm text-destructive">
                  <T>UC San Diego sign-in is not configured on this server.</T>
                </p>
              ) : isAccountPending ? (
                <div className="space-y-3">
                  <p className="text-sm text-muted-foreground">
                    <T>Finish signing in with UC San Diego in your browser.</T>
                  </p>
                  {account?.userCode ? (
                    <div className="rounded-md border border-border px-3 py-2 text-sm">
                      <T>Confirmation code:</T>{" "}
                      <strong className="ml-2 select-all font-mono tracking-wider">
                        {account.userCode}
                      </strong>
                    </div>
                  ) : null}
                </div>
              ) : (
                <p className="text-sm text-muted-foreground">
                  <T>
                    This opens UC San Diego sign-in in your browser and connects your account to{" "}
                    <Var>{TRITONAI_CONNECT_NAME}</Var>.
                  </T>
                </p>
              )}
              {error || tokenError ? (
                <p className="text-xs text-destructive">{error ?? tokenError}</p>
              ) : null}
            </div>
          </DialogPanel>
          <DialogFooter>
            {isAccountPending ? (
              <>
                <Button
                  variant="outline"
                  disabled={busy}
                  onClick={() => void controller?.signOut()}
                >
                  <T>Cancel</T>
                </Button>
                <Button
                  disabled={busy || !account?.verificationUrl}
                  onClick={() => void controller?.reopenBrowser()}
                >
                  <T>Reopen browser</T>
                </Button>
              </>
            ) : (
              <>
                <Button variant="ghost" onClick={() => setSignInOpen(false)}>
                  <T>Close</T>
                </Button>
                <Button
                  disabled={
                    busy ||
                    !controller ||
                    relayPermissionDenied ||
                    (account !== null && !account.configured)
                  }
                  onClick={() => void controller?.signIn()}
                >
                  {busy ? <T>Opening…</T> : <T>Sign in with UC San Diego</T>}
                </Button>
              </>
            )}
          </DialogFooter>
        </DialogPopup>
      </Dialog>

      <Dialog
        open={accountPage !== null}
        onOpenChange={(open) => {
          if (!open) setAccountPage(null);
        }}
      >
        <DialogPopup className="max-w-2xl">
          <DialogHeader>
            <div className="flex items-start justify-between gap-4">
              <div>
                <DialogTitle>
                  <T>
                    <Var>{TRITONAI_CONNECT_NAME}</Var> Account
                  </T>
                </DialogTitle>
                <DialogDescription>
                  {profile?.displayName}
                  {profile?.email ? ` · ${profile.email}` : ""}
                </DialogDescription>
              </div>
              <Button size="sm" variant="outline" onClick={() => void signOut()}>
                <LogOutIcon className="mr-1.5 size-3.5" />
                <T>Sign out</T>
              </Button>
            </div>
            <div className="mt-3 flex items-center gap-2">
              <Button
                size="xs"
                variant={accountPage === "t3-connect" ? "default" : "outline"}
                onClick={() => setAccountPage("t3-connect")}
              >
                <ServerIcon className="mr-1.5 size-3.5" />
                {TRITONAI_CONNECT_NAME}
              </Button>
              <Button
                size="xs"
                variant={accountPage === "mobile-clients" ? "default" : "outline"}
                onClick={() => setAccountPage("mobile-clients")}
              >
                <SmartphoneIcon className="mr-1.5 size-3.5" />
                <T>Mobile clients</T>
              </Button>
            </div>
          </DialogHeader>
          <DialogPanel className="max-h-[65vh] overflow-y-auto">
            {accountPage === "mobile-clients" ? (
              <MobileClientsUserProfilePage />
            ) : (
              <T3ConnectUserProfilePage />
            )}
          </DialogPanel>
        </DialogPopup>
      </Dialog>
    </CloudAuthProvider>
  );
}
