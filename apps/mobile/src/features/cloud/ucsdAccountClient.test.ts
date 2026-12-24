import * as NodeCrypto from "node:crypto";

import { describe, expect, it, vi } from "vite-plus/test";

import { createUcsdAccountClient, ucsdAccountSource } from "./ucsdAccountClient";

vi.mock("./cloudAccountService", () => ({}));

const SERVICE_URL = "https://accounts.example.test";
const REQUEST_ID = "r".repeat(43);
const VERIFICATION_URL = `${SERVICE_URL}/login?requestId=${REQUEST_ID}`;
const START_SECONDS = 1_800_000_000;
const PROFILE = {
  issuer: "https://idp.example.test",
  subject: "subject-1",
  email: "triton@example.test",
  displayName: "Test Triton",
};

interface Reply {
  readonly status: number;
  readonly body?: unknown;
}
type Handler = (request: {
  readonly token: string | null;
  readonly body: Record<string, string> | null;
}) => Reply | Promise<Reply>;

const credential = (overrides: Record<string, unknown> = {}) => ({
  accessToken: "access-1",
  expiresAt: START_SECONDS + 3_600,
  profile: PROFILE,
  renewalToken: "renewal-1",
  renewalExpiresAt: START_SECONDS + 2_592_000,
  ...overrides,
});
const savedAccount = (overrides: Record<string, unknown> = {}) =>
  JSON.stringify({
    serviceUrl: SERVICE_URL,
    credential: credential(),
    relaySubject: "relay-user-1",
    ...overrides,
  });
const relayToken = (token: string, expiresAt = START_SECONDS + 300) => ({
  status: 200,
  body: { token, expiresAt, sub: "relay-user-1", profile: PROFILE },
});

/** A phone and an account service, with time that only moves when a test moves it. */
function setup(options: { readonly stored?: string; readonly routes?: Record<string, Handler> }) {
  let nowSeconds = START_SECONDS;
  let stored = options.stored ?? null;
  const timers = new Set<{ readonly at: number; readonly run: () => void }>();
  const calls: string[] = [];
  const routes: Record<string, Handler> = {
    "/v1/login/start": () => ({
      status: 200,
      body: {
        requestId: REQUEST_ID,
        verificationUrl: VERIFICATION_URL,
        userCode: "ABCD1234",
        expiresAt: nowSeconds + 600,
        pollIntervalSeconds: 5,
      },
    }),
    "/v1/login/token": () => ({ status: 202, body: { pending: true } }),
    "/v1/connect/relay-token": () => relayToken("relay-1", nowSeconds + 300),
    "/v1/logout": () => ({ status: 204 }),
    ...options.routes,
  };
  const storage = {
    read: vi.fn(async () => stored),
    write: vi.fn(async (value: string) => {
      stored = value;
    }),
    remove: vi.fn(async () => {
      stored = null;
    }),
  };
  const openBrowser = vi.fn(async (_url: string) => {});
  const closeBrowser = vi.fn();
  const client = createUcsdAccountClient({
    serviceUrl: SERVICE_URL,
    fetch: async (input, init) => {
      const path = String(input).slice(SERVICE_URL.length);
      calls.push(path);
      const handler = routes[path];
      if (!handler) throw new TypeError(`Unexpected request to ${path}`);
      const reply = await handler({
        token: new Headers(init?.headers).get("Authorization")?.slice("Bearer ".length) ?? null,
        body: init?.body ? (JSON.parse(String(init.body)) as Record<string, string>) : null,
      });
      return new Response(reply.body === undefined ? null : JSON.stringify(reply.body), {
        status: reply.status,
      });
    },
    storage,
    randomBytes: (length) => new Uint8Array(length).fill(7),
    sha256: async (data) => new Uint8Array(NodeCrypto.createHash("sha256").update(data).digest()),
    openBrowser,
    closeBrowser,
    nowMillis: () => nowSeconds * 1_000,
    schedule: (run, delayMs) => {
      const timer = { at: nowSeconds + delayMs / 1_000, run };
      timers.add(timer);
      return () => timers.delete(timer);
    },
  });
  return {
    client,
    routes,
    storage,
    openBrowser,
    closeBrowser,
    calls,
    saved: () => (stored === null ? null : (JSON.parse(stored) as Record<string, unknown>)),
    /** Moves the clock without firing timers, as a suspended app sees it. */
    suspend: (seconds: number) => {
      nowSeconds += seconds;
    },
    advance: (seconds: number) => {
      nowSeconds += seconds;
      for (const timer of timers) {
        if (timer.at > nowSeconds) continue;
        timers.delete(timer);
        timer.run();
      }
    },
  };
}

const status = (phone: ReturnType<typeof setup>) => phone.client.getSnapshot().status;

describe("signing in", () => {
  it("proves the browser sign-in is its own and saves the credential", async () => {
    const phone = setup({});
    let challenge = "";
    let exchanged: Record<string, string> | null = null;
    const start = phone.routes["/v1/login/start"]!;
    phone.routes["/v1/login/start"] = (request) => {
      expect(Object.keys(request.body ?? {})).toEqual(["codeChallenge"]);
      challenge = request.body?.codeChallenge ?? "";
      return start(request);
    };

    await phone.client.signIn();

    expect(phone.openBrowser).toHaveBeenCalledExactlyOnceWith(VERIFICATION_URL);
    expect(phone.client.getSnapshot()).toMatchObject({ status: "pending", userCode: "ABCD1234" });

    phone.routes["/v1/login/token"] = ({ body }) => {
      exchanged = body;
      return { status: 200, body: credential() };
    };
    phone.advance(5);
    await vi.waitFor(() =>
      expect(phone.client.getSnapshot()).toEqual({
        status: "signed-in",
        profile: PROFILE,
        relaySubject: "relay-user-1",
        userCode: null,
        error: null,
      }),
    );

    const { requestId, codeVerifier } = exchanged as unknown as Record<string, string>;
    expect(requestId).toBe(REQUEST_ID);
    expect(NodeCrypto.createHash("sha256").update(codeVerifier!).digest("base64url")).toBe(
      challenge,
    );
    expect(phone.closeBrowser).toHaveBeenCalled();
    await vi.waitFor(() =>
      expect(phone.saved()).toMatchObject({
        serviceUrl: SERVICE_URL,
        relaySubject: "relay-user-1",
        credential: { accessToken: "access-1", renewalToken: "renewal-1" },
      }),
    );
  });

  it("finishes as soon as the app is active again, without its poll timer", async () => {
    const phone = setup({});
    await phone.client.signIn();
    phone.routes["/v1/login/token"] = () => ({ status: 200, body: credential() });

    phone.suspend(60);
    await phone.client.resume();

    expect(status(phone)).toBe("signed-in");
  });

  it("keeps waiting through an unreachable or busy service", async () => {
    const phone = setup({});
    await phone.client.signIn();
    const replies: Handler[] = [
      () => {
        throw new TypeError("offline");
      },
      () => ({ status: 503 }),
      () => ({ status: 200, body: credential() }),
    ];
    phone.routes["/v1/login/token"] = (request) => replies.shift()!(request);

    await phone.client.resume();
    await phone.client.resume();
    expect(phone.client.getSnapshot()).toMatchObject({ status: "pending", error: null });
    await phone.client.resume();

    expect(status(phone)).toBe("signed-in");
  });

  it("asks to start again once the request has expired", async () => {
    const phone = setup({});
    await phone.client.signIn();

    phone.suspend(601);
    await phone.client.resume();

    expect(phone.client.getSnapshot()).toMatchObject({
      status: "signed-out",
      userCode: null,
      error: "Sign-in expired. Start again.",
    });
  });

  it("revokes a credential that arrives after cancelling", async () => {
    const phone = setup({});
    await phone.client.signIn();
    const asked = Promise.withResolvers<void>();
    const reply = Promise.withResolvers<Reply>();
    let revoked: string | null = null;
    phone.routes["/v1/login/token"] = () => {
      asked.resolve();
      return reply.promise;
    };
    phone.routes["/v1/logout"] = ({ token }) => {
      revoked = token;
      return { status: 204 };
    };

    const polling = phone.client.resume();
    await asked.promise;
    await phone.client.cancelSignIn();
    reply.resolve({ status: 200, body: credential() });
    await polling;

    expect(status(phone)).toBe("signed-out");
    expect(phone.saved()).toBeNull();
    expect(revoked).toBe("renewal-1");
  });

  it("does not open a sign-in page on another host", async () => {
    const phone = setup({
      routes: {
        "/v1/login/start": () => ({
          status: 200,
          body: {
            requestId: REQUEST_ID,
            verificationUrl: `https://evil.example.test/login?requestId=${REQUEST_ID}`,
            userCode: "ABCD1234",
            expiresAt: START_SECONDS + 600,
            pollIntervalSeconds: 5,
          },
        }),
      },
    });

    await phone.client.signIn();

    expect(phone.openBrowser).not.toHaveBeenCalled();
    expect(phone.client.getSnapshot()).toMatchObject({
      status: "signed-out",
      error: "The account service returned an invalid response.",
    });
  });
});

describe("a saved sign-in", () => {
  it("is restored offline", async () => {
    const phone = setup({ stored: savedAccount() });

    await phone.client.resume();

    expect(phone.client.getSnapshot()).toMatchObject({
      status: "signed-in",
      relaySubject: "relay-user-1",
    });
    expect(phone.calls).toEqual([]);
  });

  it("is never sent to another account service", async () => {
    const phone = setup({ stored: savedAccount({ serviceUrl: "https://old.example.test" }) });

    await expect(phone.client.readRelayToken()).resolves.toBeNull();

    expect(phone.calls).toEqual([]);
    expect(phone.saved()).toBeNull();
  });

  it("is not mistaken for signed out while storage cannot be read", async () => {
    const phone = setup({ stored: savedAccount() });
    phone.storage.read.mockRejectedValueOnce(new Error("keychain locked"));

    await expect(phone.client.readRelayToken()).rejects.toThrow("could not be read");
    expect(status(phone)).toBe("loading");

    await phone.client.resume();
    expect(status(phone)).toBe("signed-in");
  });

  it("renews before it expires and keeps its renewal token", async () => {
    const phone = setup({
      stored: savedAccount(),
      routes: {
        "/v1/session/refresh": ({ token }) => ({
          status: token === "renewal-1" ? 200 : 401,
          body: {
            accessToken: "access-2",
            expiresAt: START_SECONDS + 7_200,
            renewalExpiresAt: START_SECONDS + 2_600_000,
            profile: PROFILE,
          },
        }),
      },
    });
    let used: string | null = null;
    phone.routes["/v1/connect/relay-token"] = ({ token }) => {
      used = token;
      return relayToken("relay-1", START_SECONDS + 4_000);
    };

    phone.suspend(3_400);
    await expect(phone.client.readRelayToken()).resolves.toBe("relay-1");

    expect(used).toBe("access-2");
    expect(phone.saved()).toMatchObject({
      credential: { accessToken: "access-2", renewalToken: "renewal-1" },
    });
  });

  it.each<[string, Handler]>([
    ["503", () => ({ status: 503 })],
    [
      "no answer",
      () => {
        throw new TypeError("offline");
      },
    ],
  ])("survives a renewal that gets %s", async (_name, refresh) => {
    const phone = setup({
      stored: savedAccount(),
      routes: { "/v1/session/refresh": refresh },
    });

    phone.suspend(4_000);
    await expect(phone.client.readRelayToken()).rejects.toThrow("could not be reached");

    expect(status(phone)).toBe("signed-in");
    expect(phone.saved()).not.toBeNull();
  });

  it.each([401, 403] as const)("ends when its renewal is rejected with %s", async (code) => {
    const phone = setup({
      stored: savedAccount(),
      routes: { "/v1/session/refresh": () => ({ status: code }) },
    });

    phone.suspend(4_000);
    await expect(phone.client.readRelayToken()).resolves.toBeNull();

    expect(phone.client.getSnapshot()).toMatchObject({
      status: "signed-out",
      error: "Your UC San Diego sign-in expired. Sign in again.",
    });
    await vi.waitFor(() => expect(phone.saved()).toBeNull());
  });
});

describe("relay tokens", () => {
  it("are minted once for concurrent readers and reused until 30 seconds before expiry", async () => {
    let minted = 0;
    const phone = setup({ stored: savedAccount() });
    phone.routes["/v1/connect/relay-token"] = () =>
      relayToken(`relay-${++minted}`, START_SECONDS + minted * 300);

    await expect(
      Promise.all([phone.client.readRelayToken(), phone.client.readRelayToken()]),
    ).resolves.toEqual(["relay-1", "relay-1"]);
    phone.suspend(269);
    await expect(phone.client.readRelayToken()).resolves.toBe("relay-1");
    phone.suspend(1);
    await expect(phone.client.readRelayToken()).resolves.toBe("relay-2");
  });

  it("keep the saved sign-in when the account is refused", async () => {
    const phone = setup({
      stored: savedAccount(),
      routes: { "/v1/connect/relay-token": () => ({ status: 403 }) },
    });

    await expect(phone.client.readRelayToken()).rejects.toThrow("not authorized");

    expect(phone.client.getSnapshot()).toMatchObject({ status: "signed-in", profile: PROFILE });
    expect(phone.client.getSnapshot().error).toContain("not authorized");
    expect(phone.storage.remove).not.toHaveBeenCalled();
  });

  it("renew the sign-in when its access token is refused", async () => {
    const phone = setup({
      stored: savedAccount(),
      routes: {
        "/v1/session/refresh": () => ({
          status: 200,
          body: {
            accessToken: "access-2",
            expiresAt: START_SECONDS + 7_200,
            renewalExpiresAt: START_SECONDS + 2_600_000,
            profile: PROFILE,
          },
        }),
        "/v1/connect/relay-token": ({ token }) =>
          token === "access-2" ? relayToken("relay-2") : { status: 401 },
      },
    });

    await expect(phone.client.readRelayToken()).resolves.toBe("relay-2");
  });

  it("are gone after signing out, even when revoking fails, while exposing a one-time cleanup token", async () => {
    const phone = setup({
      stored: savedAccount(),
      routes: { "/v1/logout": () => ({ status: 503 }) },
    });
    await phone.client.readRelayToken();

    await phone.client.signOut();

    expect(phone.calls).toContain("/v1/logout");
    expect(phone.saved()).toBeNull();
    expect(status(phone)).toBe("signed-out");
    await expect(phone.client.readRelayToken()).resolves.toBeNull();
    await expect(phone.client.consumeCleanupRelayToken("other-account")).resolves.toBeNull();
    await expect(phone.client.consumeCleanupRelayToken("relay-user-1")).resolves.toBe("relay-1");
    await expect(phone.client.consumeCleanupRelayToken("relay-user-1")).resolves.toBeNull();
  });

  it("stays signed in with a retryable error when removing the stored credential fails", async () => {
    const phone = setup({ stored: savedAccount() });
    await phone.client.readRelayToken();
    phone.storage.remove.mockRejectedValueOnce(new Error("keychain locked"));

    await phone.client.signOut();

    expect(status(phone)).toBe("signed-in");
    expect(phone.client.getSnapshot().error).toContain("could not be removed");
    expect(phone.calls).not.toContain("/v1/logout");
    expect(phone.saved()).not.toBeNull();

    await phone.client.signOut();
    expect(status(phone)).toBe("signed-out");
    expect(phone.saved()).toBeNull();
  });

  it("renews an expired access token during sign-out so push cleanup gets a relay token without ending the session on storage failure", async () => {
    const phone = setup({
      stored: savedAccount({
        credential: {
          accessToken: "expired-access",
          expiresAt: START_SECONDS - 10,
          renewalToken: "renewal-1",
          renewalExpiresAt: START_SECONDS + 86_400,
          profile: PROFILE,
        },
      }),
      routes: {
        "/v1/session/refresh": ({ token }) =>
          token === "renewal-1"
            ? {
                status: 200,
                body: {
                  accessToken: "access-2",
                  expiresAt: START_SECONDS + 3_600,
                  renewalToken: "renewal-2",
                  renewalExpiresAt: START_SECONDS + 86_400,
                  profile: PROFILE,
                },
              }
            : { status: 403 },
        "/v1/connect/relay-token": ({ token }) =>
          token === "access-2" ? relayToken("relay-cleanup") : { status: 401 },
      },
    });
    await phone.client.signOut();

    expect(status(phone)).toBe("signed-out");
    expect(phone.calls).toContain("/v1/session/refresh");
    expect(phone.calls).toContain("/v1/connect/relay-token");
    expect(phone.calls).toContain("/v1/logout");
    await expect(phone.client.consumeCleanupRelayToken("relay-user-1")).resolves.toBe(
      "relay-cleanup",
    );
  });

  it("stays signed in when refresh returns 403 during sign-out and storage removal fails", async () => {
    const phone = setup({
      stored: savedAccount({
        credential: {
          accessToken: "expired-access",
          expiresAt: START_SECONDS - 10,
          renewalToken: "renewal-1",
          renewalExpiresAt: START_SECONDS + 86_400,
          profile: PROFILE,
        },
      }),
      routes: {
        "/v1/session/refresh": () => ({ status: 403 }),
      },
    });
    phone.storage.remove.mockRejectedValueOnce(new Error("keychain locked"));

    await phone.client.signOut();

    expect(status(phone)).toBe("signed-in");
    expect(phone.client.getSnapshot().error).toContain("could not be removed");
    expect(phone.saved()).not.toBeNull();
  });

  it("does not re-poll while persisting a redeemed sign-in", async () => {
    let releaseSave!: () => void;
    let tokenPolls = 0;
    const phone = setup({
      routes: {
        "/v1/login/token": () => {
          tokenPolls += 1;
          return tokenPolls === 1
            ? {
                status: 200,
                body: {
                  accessToken: "access-1",
                  expiresAt: START_SECONDS + 3_600,
                  profile: PROFILE,
                },
              }
            : { status: 410 };
        },
      },
    });
    phone.storage.write.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseSave = resolve;
        }),
    );

    const signingIn = phone.client.signIn();
    await vi.waitFor(() => expect(tokenPolls).toBe(1));
    await phone.client.resume();
    expect(tokenPolls).toBe(1);
    releaseSave();
    await signingIn;

    expect(status(phone)).toBe("signed-in");
    expect(tokenPolls).toBe(1);
  });
});

describe("ucsdAccountSource", () => {
  it("reports an account only once the relay's id for it is known", async () => {
    const phone = setup({ stored: savedAccount({ relaySubject: null }) });
    phone.routes["/v1/connect/relay-token"] = () => ({ status: 403 });
    const accounts: Array<string | null | undefined> = [];
    const unsubscribe = ucsdAccountSource(phone.client).addListener(({ user }) => {
      accounts.push(user === null ? null : user?.id);
    });

    await phone.client.resume();
    expect(accounts).toEqual([]);

    phone.routes["/v1/connect/relay-token"] = () => relayToken("relay-1");
    await phone.client.resume();
    expect(accounts).toEqual(["relay-user-1"]);

    await phone.client.signOut();
    expect(accounts).toEqual(["relay-user-1", null]);
    unsubscribe();
  });
});
