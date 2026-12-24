// @effect-diagnostics nodeBuiltinImport:off - Standalone Node HTTP/crypto/URL entrypoint for DSMLP relay hosting.
// @effect-diagnostics globalTimers:off - Uses Node AbortSignal/setTimeout for raw HTTP server shutdown and loopback probe timeouts.
// @effect-diagnostics globalConsole:off - Emits startup/shutdown status lines from the standalone Node CLI entrypoint.
// @effect-diagnostics globalFetch:off - Performs loopback /health probe outside Effect services when verifying local relay startup.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import * as NodeURL from "node:url";
import type { JSONWebKeySet } from "jose";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Digest from "effect/crypto/Digest";
import * as Mac from "effect/crypto/Mac";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Signature from "effect/crypto/Signature";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Scope from "effect/Scope";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpApiScalar from "effect/http-api/HttpApiScalar";

import { RelayApi } from "@t3tools/contracts/relay";

import * as RelayConfiguration from "./Config.ts";
import * as ClientTokenVerifier from "./auth/ClientTokenVerifier.ts";
import * as CloudMintSigner from "./auth/CloudMintSigner.ts";
import * as DpopProofs from "./auth/DpopProofs.ts";
import * as RelayTokens from "./auth/RelayTokens.ts";
import * as AgentActivityPublisher from "./agentActivity/AgentActivityPublisher.ts";
import * as AgentActivityRows from "./agentActivity/AgentActivityRows.ts";
import * as ApnsClient from "./agentActivity/ApnsClient.ts";
import * as ApnsDeliveries from "./agentActivity/ApnsDeliveries.ts";
import * as ApnsDeliveryQueue from "./agentActivity/ApnsDeliveryQueue.ts";
import * as ApnsProviderTokens from "./agentActivity/ApnsProviderTokens.ts";
import * as DeliveryAttempts from "./agentActivity/DeliveryAttempts.ts";
import * as Devices from "./agentActivity/Devices.ts";
import * as FcmDeliveries from "./agentActivity/FcmDeliveries.ts";
import * as LiveActivities from "./agentActivity/LiveActivities.ts";
import * as MobileRegistrations from "./agentActivity/MobileRegistrations.ts";
import * as EnvironmentConnector from "./environments/EnvironmentConnector.ts";
import * as EnvironmentCredentials from "./environments/EnvironmentCredentials.ts";
import * as EnvironmentLinker from "./environments/EnvironmentLinker.ts";
import * as EnvironmentLinks from "./environments/EnvironmentLinks.ts";
import * as EnvironmentPublishSignatures from "./environments/EnvironmentPublishSignatures.ts";
import * as ManagedEndpointAllocations from "./environments/ManagedEndpointAllocations.ts";
import * as ManagedTunnelLimits from "./environments/ManagedTunnelLimits.ts";
import * as HeldHooks from "./hooks/HeldHooks.ts";
import * as HookInbox from "./hooks/HookInbox.ts";
import * as RelayHttpApi from "./http/Api.ts";
import { layerNodeRelayDb } from "./nodeDb.ts";
import * as T3ChatAccounts from "./t3chat/T3ChatAccounts.ts";
import { layerReverseTunnel } from "./tunnels/ReverseTunnelEndpointProvider.ts";
import { ReverseTunnelHub, type ReverseTunnelTokenClaims } from "./tunnels/ReverseTunnelHub.ts";

export interface NodeRelayServerConfig {
  readonly host?: string | undefined;
  readonly port: number;
  /** Public base URL clients and hosts use, e.g. `https://pod2.david.apps.ucsd.edu`. */
  readonly publicOrigin: string;
  readonly dataDir?: string | undefined;
  readonly migrationsDir?: string | undefined;
  readonly managedEndpointNamespace?: string | undefined;
  /** Accounts JWKS URL (e.g. `https://23ys8aak93.execute-api.us-west-2.amazonaws.com/.well-known/jwks.json`). */
  readonly clientJwksUrl?: string | undefined;
  /** Optional static JWKS for tests. */
  readonly clientLocalJwks?: JSONWebKeySet | undefined;
  /** Expected `iss` claim in client relay JWTs. */
  readonly clientJwtIssuer: string;
  /** Expected `aud` claim in client relay JWTs (default `"t3-code-relay"`). */
  readonly clientJwtAudience?: string | undefined;
  readonly cloudMintPrivateKey: string;
  readonly cloudMintPublicKey: string;
  readonly tunnelSigningSecret: string;
  readonly apnsDeliveryJobSigningSecret?: string | undefined;
}

export interface RunningNodeRelayServer {
  readonly port: number;
  readonly publicOrigin: string;
  readonly hub: ReverseTunnelHub;
  readonly close: () => Promise<void>;
}

const layerWebcrypto = Layer.mergeAll(
  Digest.layerWebCrypto,
  Mac.layerWebCrypto,
  Signature.layerWebCrypto,
).pipe(Layer.provideMerge(SecureRandom.layerWebCrypto));

const layerHttpPlatformNotSupported = Layer.succeed(HttpPlatform.HttpPlatform, {
  platform: "web",
  compression: {
    algorithms: new Set<HttpPlatform.CompressionAlgorithm>(),
    compressResponse: (response) => Effect.succeed(response),
  },
  fileResponse: Effect.fn("HttpPlatform.fileResponse")(function () {
    return Effect.die("Relay API does not serve filesystem responses");
  }),
  fileWebResponse: Effect.fn("HttpPlatform.fileWebResponse")(function () {
    return Effect.die("Relay API does not serve file responses");
  }),
});

const layerDisabledHooksApi = HttpApiBuilder.group(RelayApi, "hooks", (handlers) =>
  handlers
    .handle("forwardGet", () => Effect.succeed(HttpServerResponse.empty({ status: 404 })))
    .handle("forwardPost", () => Effect.succeed(HttpServerResponse.empty({ status: 404 })))
    .handle("forwardPut", () => Effect.succeed(HttpServerResponse.empty({ status: 404 })))
    .handle("forwardPatch", () => Effect.succeed(HttpServerResponse.empty({ status: 404 }))),
);

const layerDisabledMobileTelemetryApi = HttpApiBuilder.group(
  RelayApi,
  "mobileTelemetry",
  (handlers) =>
    handlers.handle("ingest", () => Effect.succeed(HttpServerResponse.empty({ status: 404 }))),
);

const layerDisabledAccountWebhooksApi = HttpApiBuilder.group(
  RelayApi,
  "accountWebhooks",
  (handlers) =>
    handlers.handle("clerk", () => Effect.succeed(HttpServerResponse.empty({ status: 404 }))),
);

const layerRelayApi = Layer.mergeAll(
  RelayHttpApi.layerHealthApi,
  RelayHttpApi.layerMetadataApi,
  RelayHttpApi.layerMobileApi,
  RelayHttpApi.layerClientApi,
  RelayHttpApi.layerTokenApi,
  RelayHttpApi.layerDpopClientApi,
  RelayHttpApi.layerServerApi,
  layerDisabledHooksApi,
  layerDisabledMobileTelemetryApi,
  layerDisabledAccountWebhooksApi,
);

const layerNoopHookInbox = Layer.succeed(HookInbox.HookInbox, {
  hold: Effect.fn("HookInbox.HookInbox.hold")(() => Effect.succeed(false)),
  wake: Effect.fn("HookInbox.HookInbox.wake")(() => Effect.succeed(false)),
  clear: Effect.fn("HookInbox.HookInbox.clear")(() => Effect.void),
});

const layerNoopApnsDeliveryQueue = Layer.succeed(ApnsDeliveryQueue.ApnsDeliveryQueue, {
  enqueueLiveActivity: Effect.fn("ApnsDeliveryQueue.ApnsDeliveryQueue.enqueueLiveActivity")(
    (input) =>
      Effect.succeed({
        kind: input.kind,
        deviceId: input.deviceId,
        ok: false,
        queued: false,
        apnsStatus: null,
        apnsReason: "apns_not_configured",
        apnsId: null,
      }),
  ),
  enqueuePushNotification: Effect.fn("ApnsDeliveryQueue.ApnsDeliveryQueue.enqueuePushNotification")(
    (input) =>
      Effect.succeed({
        kind: "push_notification" as const,
        deviceId: input.deviceId,
        ok: false,
        queued: false,
        apnsStatus: null,
        apnsReason: "apns_not_configured",
        apnsId: null,
      }),
  ),
});

const layerNoopFcmDeliveries = Layer.succeed(FcmDeliveries.FcmDeliveries, {
  enqueue: Effect.fn("FcmDeliveries.FcmDeliveries.enqueue")(() => Effect.succeed(null)),
  process: Effect.fn("FcmDeliveries.FcmDeliveries.process")(() => Effect.void),
});

function createLoopbackTunnelAwareHttpClient(
  publicOrigin: string,
  getLocalPort: () => number,
): Layer.Layer<HttpClient.HttpClient> {
  const normalizedPublicOrigin = publicOrigin.replace(/\/+$/u, "");
  const tunnelPrefix = `${normalizedPublicOrigin}/t/`;
  const tunnelAwareFetch: typeof globalThis.fetch = (input, init) => {
    const rawUrl =
      typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (rawUrl.startsWith(tunnelPrefix)) {
      const parsed = new URL(rawUrl);
      const localUrl = `http://127.0.0.1:${getLocalPort()}${parsed.pathname}${parsed.search}`;
      // Never follow tenant-supplied redirects from relay-initiated health/status requests.
      return globalThis.fetch(localUrl, { ...init, redirect: "error" });
    }
    return globalThis.fetch(input, init);
  };
  return FetchHttpClient.layer.pipe(
    Layer.provide(Layer.succeed(FetchHttpClient.Fetch, tunnelAwareFetch)),
  );
}

const MAX_CONTROL_PLANE_BODY_BYTES = 1024 * 1024;

type NodeToWebRequestResult =
  | { readonly ok: true; readonly request: Request }
  | { readonly ok: false; readonly status: 413; readonly message: string };

async function nodeRequestToWebRequest(
  req: NodeHttp.IncomingMessage,
  publicOrigin: string,
): Promise<NodeToWebRequestResult> {
  const method = (req.method ?? "GET").toUpperCase();
  const url = new URL(req.url ?? "/", publicOrigin);
  const headers = new Headers();
  for (let i = 0; i + 1 < req.rawHeaders.length; i += 2) {
    const name = req.rawHeaders[i]!;
    const value = req.rawHeaders[i + 1]!;
    if (name.toLowerCase() === "host") {
      continue;
    }
    headers.append(name, value);
  }
  headers.set("host", url.host);

  let body: Uint8Array<ArrayBuffer> | undefined;
  if (method !== "GET" && method !== "HEAD") {
    const declaredLength = req.headers["content-length"];
    if (declaredLength !== undefined) {
      const parsedLength = Number(declaredLength);
      if (Number.isFinite(parsedLength) && parsedLength > MAX_CONTROL_PLANE_BODY_BYTES) {
        req.resume();
        return {
          ok: false,
          status: 413,
          message: "Request body exceeds maximum allowed size.",
        };
      }
    }
    const chunks: Array<Buffer> = [];
    let totalBytes = 0;
    for await (const chunk of req) {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer);
      totalBytes += buf.byteLength;
      if (totalBytes > MAX_CONTROL_PLANE_BODY_BYTES) {
        req.destroy();
        return {
          ok: false,
          status: 413,
          message: "Request body exceeds maximum allowed size.",
        };
      }
      chunks.push(buf);
    }
    if (chunks.length > 0) {
      const combined = Buffer.concat(chunks, totalBytes);
      const copy = new Uint8Array(combined.byteLength);
      copy.set(combined);
      body = copy;
    }
  }

  return {
    ok: true,
    request: new Request(url, {
      method,
      headers,
      ...(body ? { body } : {}),
    }),
  };
}

async function writeWebResponseToNode(
  webResponse: Response,
  res: NodeHttp.ServerResponse,
): Promise<void> {
  const headers: Record<string, string | Array<string>> = {};
  webResponse.headers.forEach((value, key) => {
    const existing = headers[key];
    if (existing === undefined) {
      headers[key] = value;
    } else if (Array.isArray(existing)) {
      existing.push(value);
    } else {
      headers[key] = [existing, value];
    }
  });
  res.writeHead(webResponse.status, webResponse.statusText, headers);
  if (!webResponse.body) {
    res.end();
    return;
  }
  const reader = webResponse.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      if (value) {
        res.write(value);
      }
    }
  } finally {
    reader.releaseLock();
    if (!res.writableEnded) {
      res.end();
    }
  }
}

export async function startNodeRelayServer(
  config: NodeRelayServerConfig,
): Promise<RunningNodeRelayServer> {
  let boundPort = config.port;
  const host = config.host ?? "0.0.0.0";
  const initialPublicOrigin = config.publicOrigin.replace(/\/+$/u, "");

  let validateConnectorRef:
    | ((claims: ReverseTunnelTokenClaims) => Promise<{ ok: boolean; reason?: string }>)
    | undefined;

  let resolvedPublicOrigin = initialPublicOrigin;
  let activeRequestHandler:
    | ((req: NodeHttp.IncomingMessage, res: NodeHttp.ServerResponse) => void)
    | null = null;
  let activeUpgradeHandler:
    | ((req: NodeHttp.IncomingMessage, socket: import("node:stream").Duplex, head: Buffer) => void)
    | null = null;

  const server = NodeHttp.createServer((req, res) => {
    if (activeRequestHandler) {
      activeRequestHandler(req, res);
      return;
    }
    res.writeHead(503, {
      "content-type": "application/json; charset=utf-8",
      "retry-after": "1",
    });
    res.end(JSON.stringify({ ok: false, status: "starting" }));
  });
  server.on("upgrade", (req, socket, head) => {
    socket.on("error", () => {
      if (!socket.destroyed) {
        socket.destroy();
      }
    });
    if (activeUpgradeHandler) {
      activeUpgradeHandler(req, socket, head);
      return;
    }
    if (!socket.destroyed) {
      socket.write(
        "HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
      );
      socket.destroy();
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.port, host, () => {
      server.off("error", reject);
      const address = server.address();
      if (address && typeof address === "object") {
        boundPort = address.port;
      }
      resolve();
    });
  });

  if (resolvedPublicOrigin.includes(":0")) {
    resolvedPublicOrigin = resolvedPublicOrigin.replace(":0", `:${boundPort}`);
  }

  const hub = new ReverseTunnelHub({
    publicOrigin: resolvedPublicOrigin,
    signingSecret: config.tunnelSigningSecret,
    validateConnector: async (claims) => {
      if (!validateConnectorRef) {
        return { ok: false, reason: "relay_starting" };
      }
      return validateConnectorRef(claims);
    },
  });

  const audience = config.clientJwtAudience ?? "t3-code-relay";
  const namespace = config.managedEndpointNamespace ?? "dsmlp";
  const apnsDeliveryJobSigningSecret =
    config.apnsDeliveryJobSigningSecret ?? NodeCrypto.randomBytes(32).toString("hex");

  const layerConfig = RelayConfiguration.layer({
    relayIssuer: resolvedPublicOrigin,
    apns: null,
    clerkSecretKey: Redacted.make("unused-in-jwks-mode"),
    clerkPublishableKey: "unused-in-jwks-mode",
    clerkJwtAudience: audience,
    apnsDeliveryJobSigningSecret: Redacted.make(apnsDeliveryJobSigningSecret),
    cloudMintPrivateKey: Redacted.make(config.cloudMintPrivateKey),
    cloudMintPublicKey: config.cloudMintPublicKey,
    managedEndpointBaseDomain: undefined,
    managedEndpointNamespace: namespace,
  });

  const layerClientTokenVerifier = ClientTokenVerifier.layerJwks({
    issuer: config.clientJwtIssuer,
    audience,
    ...(config.clientJwksUrl ? { jwksUrl: config.clientJwksUrl } : {}),
    ...(config.clientLocalJwks ? { localJwks: config.clientLocalJwks } : {}),
  });

  const layerDb = layerNodeRelayDb({
    dataDir: config.dataDir,
    migrationsDir: config.migrationsDir,
  });

  const layerHttpClient = createLoopbackTunnelAwareHttpClient(
    resolvedPublicOrigin,
    () => boundPort,
  );

  const layerBase = Layer.mergeAll(
    layerWebcrypto,
    layerHttpClient,
    layerConfig,
    layerClientTokenVerifier,
    layerDb,
  );

  const layerPersistence = Layer.empty.pipe(
    Layer.provideMerge(DpopProofs.layer),
    Layer.provideMerge(ApnsDeliveries.layer),
    Layer.provideMerge(layerNoopFcmDeliveries),
    Layer.provideMerge(ApnsClient.layer.pipe(Layer.provideMerge(ApnsProviderTokens.layer))),
    Layer.provideMerge(layerNoopApnsDeliveryQueue),
    Layer.provideMerge(Layer.mergeAll(AgentActivityRows.layer, Devices.layer, layerNoopHookInbox)),
    Layer.provideMerge(EnvironmentCredentials.layer),
    Layer.provideMerge(
      Layer.mergeAll(
        EnvironmentLinks.layer,
        ManagedEndpointAllocations.layer,
        ManagedTunnelLimits.layer,
      ),
    ),
    Layer.provideMerge(Layer.mergeAll(LiveActivities.layer, T3ChatAccounts.layer)),
    Layer.provideMerge(DeliveryAttempts.layer),
    Layer.provideMerge(RelayTokens.layer.pipe(Layer.provideMerge(CloudMintSigner.layer))),
    Layer.provideMerge(layerBase),
  );

  const layerRuntime = Layer.empty.pipe(
    Layer.provideMerge(MobileRegistrations.layer),
    Layer.provideMerge(AgentActivityPublisher.layer),
    Layer.provideMerge(EnvironmentConnector.layer),
    Layer.provideMerge(EnvironmentLinker.layer),
    Layer.provideMerge(Layer.mergeAll(EnvironmentPublishSignatures.layer, HeldHooks.layer)),
    Layer.provideMerge(layerReverseTunnel(hub)),
    Layer.provideMerge(layerPersistence),
  );

  const scope = Scope.makeUnsafe();
  const builtRuntime = await Effect.runPromise(
    Layer.buildWithScope(layerRuntime, scope).pipe(Effect.orDie),
  ).catch(async (error) => {
    await Effect.runPromise(Scope.close(scope, Exit.void)).catch(() => undefined);
    await new Promise<void>((resolve) => server.close(() => resolve()));
    throw error;
  });

  const sharedRuntimeLayer = Layer.succeedContext(builtRuntime);

  validateConnectorRef = async (claims) => {
    return Effect.runPromise(
      Effect.gen(function* () {
        const allocations = yield* ManagedEndpointAllocations.ManagedEndpointAllocations;
        const links = yield* EnvironmentLinks.EnvironmentLinks;
        const [allocation, link] = yield* Effect.all(
          [
            allocations.get({ userId: claims.userId, environmentId: claims.environmentId }),
            links.getForUser({ userId: claims.userId, environmentId: claims.environmentId }),
          ],
          { concurrency: 2 },
        );
        if (!allocation || !link) {
          return { ok: false, reason: "allocation_or_link_missing" };
        }
        if (
          allocation.tunnelId !== claims.tunnelId ||
          allocation.tunnelReleasedAt !== null ||
          allocation.readyAt === null ||
          claims.generation > allocation.generation
        ) {
          return { ok: false, reason: "tunnel_mismatch_or_released" };
        }
        if (!allocation.hostname.endsWith(`/t/${claims.slug}`)) {
          return { ok: false, reason: "slug_mismatch" };
        }
        return { ok: true };
      }).pipe(
        Effect.provide(sharedRuntimeLayer),
        Effect.orElseSucceed(() => ({ ok: false, reason: "validation_error" })),
      ),
    );
  };

  const layerApp = layerRelayApi.pipe(
    Layer.provideMerge(RelayHttpApi.layerClientAuth),
    Layer.provideMerge(RelayHttpApi.layerDpopClientAuth),
    Layer.provideMerge(RelayHttpApi.layerEnvironmentAuth),
    Layer.provide(sharedRuntimeLayer),
  );

  const layerRouter = Layer.mergeAll(
    HttpApiBuilder.layer(RelayApi, { openapiPath: "/openapi.json" }).pipe(Layer.provide(layerApp)),
    HttpApiScalar.layer(RelayApi, { path: "/docs" }),
    RelayHttpApi.layerDocsRedirectRoute,
    RelayHttpApi.layerNotFoundRoute,
    RelayHttpApi.layerCors,
  ).pipe(Layer.provide([Etag.layerWeak, layerHttpPlatformNotSupported, NodeServices.layer]));

  const webApp = HttpRouter.toWebHandler(layerRouter, {
    disableLogger: true,
    routerConfig: RelayHttpApi.RELAY_HTTP_ROUTER_CONFIG,
  });

  const pruneTimer = setInterval(() => {
    void Effect.runPromise(
      DpopProofs.DpopProofReplay.pipe(
        Effect.flatMap((proofs) => proofs.pruneExpired),
        Effect.provide(sharedRuntimeLayer),
        Effect.ignore,
      ),
    );
  }, 5 * 60_000);
  pruneTimer.unref();

  activeRequestHandler = (req, res) => {
    if (hub.handleHttpRequest(req, res)) {
      return;
    }
    void (async () => {
      try {
        const converted = await nodeRequestToWebRequest(req, resolvedPublicOrigin);
        if (!converted.ok) {
          if (!res.headersSent) {
            res.writeHead(converted.status, {
              "content-type": "application/json; charset=utf-8",
            });
          }
          if (!res.writableEnded) {
            res.end(
              JSON.stringify({
                error: "payload_too_large",
                message: converted.message,
              }),
            );
          }
          return;
        }
        const webRes = await webApp.handler(converted.request, builtRuntime);
        await writeWebResponseToNode(webRes, res);
      } catch (error) {
        if (!res.headersSent) {
          res.writeHead(500, {
            "content-type": "application/json; charset=utf-8",
          });
        }
        if (!res.writableEnded) {
          res.end(
            JSON.stringify({
              error: "internal_error",
              message: error instanceof Error ? error.message : String(error),
            }),
          );
        }
      }
    })();
  };

  activeUpgradeHandler = (req, socket, head) => {
    void hub
      .handleUpgrade(req, socket, head)
      .then((handled) => {
        if (!handled && !socket.destroyed) {
          socket.write("HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
          socket.destroy();
        }
      })
      .catch(() => {
        if (!socket.destroyed) {
          socket.write(
            "HTTP/1.1 500 Internal Server Error\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
          );
          socket.destroy();
        }
      });
  };

  return {
    port: boundPort,
    publicOrigin: resolvedPublicOrigin,
    hub,
    close: async () => {
      clearInterval(pruneTimer);
      hub.closeAll();
      await webApp.dispose();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await Effect.runPromise(Scope.close(scope, Exit.void));
    },
  };
}

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

async function runCli(): Promise<void> {
  const port = Number.parseInt(process.env.PORT ?? "8080", 10);
  const host = process.env.HOST?.trim() || "0.0.0.0";
  const publicOrigin = requiredEnv("RELAY_PUBLIC_ORIGIN");
  const clientJwksUrl = requiredEnv("CLIENT_JWKS_URL");
  const clientJwtIssuer = requiredEnv("CLIENT_JWT_ISSUER");
  const clientJwtAudience = process.env.CLIENT_JWT_AUDIENCE?.trim() || "t3-code-relay";
  const cloudMintPrivateKey = requiredEnv("CLOUD_MINT_PRIVATE_KEY");
  const cloudMintPublicKey = requiredEnv("CLOUD_MINT_PUBLIC_KEY");
  const tunnelSigningSecret = requiredEnv("TUNNEL_SIGNING_SECRET");
  const allowMemoryDb = process.env.RELAY_ALLOW_MEMORY_DB?.trim() === "1";
  const dataDir = allowMemoryDb
    ? process.env.RELAY_DATA_DIR?.trim() || undefined
    : requiredEnv("RELAY_DATA_DIR");
  const migrationsDir = process.env.RELAY_MIGRATIONS_DIR?.trim() || undefined;
  const managedEndpointNamespace = process.env.MANAGED_ENDPOINT_NAMESPACE?.trim() || "dsmlp";

  const running = await startNodeRelayServer({
    host,
    port,
    publicOrigin,
    dataDir,
    migrationsDir,
    managedEndpointNamespace,
    clientJwksUrl,
    clientJwtIssuer,
    clientJwtAudience,
    cloudMintPrivateKey,
    cloudMintPublicKey,
    tunnelSigningSecret,
  });

  console.log(
    JSON.stringify({
      event: "relay_started",
      host,
      port: running.port,
      publicOrigin: running.publicOrigin,
      clientJwksUrl,
      clientJwtIssuer,
      clientJwtAudience,
      managedEndpointNamespace,
      dataDir: dataDir ?? ":memory:",
    }),
  );

  let closing = false;
  const shutdown = (signal: string) => {
    if (closing) return;
    closing = true;
    console.log(JSON.stringify({ event: "relay_stopping", signal }));
    void running.close().finally(() => process.exit(0));
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

const isEntrypoint =
  process.argv[1] !== undefined && import.meta.url === NodeURL.pathToFileURL(process.argv[1]).href;

if (isEntrypoint) {
  void runCli().catch((error) => {
    console.error("Failed to start T3 Connect node relay:", error);
    process.exit(1);
  });
}
