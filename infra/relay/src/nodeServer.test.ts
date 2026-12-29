// @effect-diagnostics nodeBuiltinImport:off - Integration test uses node:crypto for ephemeral test key/token generation.
// @effect-diagnostics globalDate:off - Uses Date timestamps in jose SignJWT claims during test fixture setup.
// @effect-diagnostics globalFetch:off - Exercises the live Node HTTP relay server over real loopback fetch calls.
// @effect-diagnostics globalFetchInEffect:off - Issues real loopback fetch assertions inside it.live Effect tests.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { WebSocket, type RawData } from "ws";
import { it } from "@effect/vitest";
import { describe, expect, vi } from "vite-plus/test";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import {
  decodeReverseTunnelFrame,
  decodeReverseTunnelJsonPayload,
  encodeReverseTunnelFrame,
  encodeReverseTunnelJsonFrame,
  REVERSE_TUNNEL_CONNECT_PATH,
  REVERSE_TUNNEL_ERROR_HEADER,
  ReverseTunnelFrameType,
  type ReverseTunnelHttpReqStartPayload,
  type ReverseTunnelReadyPayload,
  type ReverseTunnelWsOpenPayload,
} from "@t3tools/shared/reverseTunnelProtocol";
import { computeDpopAccessTokenHash, type DpopPublicJwk } from "@t3tools/shared/dpop";
import { RELAY_HEALTH_RESPONSE_TYP, RELAY_LINK_PROOF_TYP } from "@t3tools/shared/relayJwt";

import { startNodeRelayServer } from "./nodeServer.ts";
import { ReverseTunnelHub } from "./tunnels/ReverseTunnelHub.ts";

function generateEd25519KeyPairPem(): {
  privateKey: string;
  publicKey: string;
  privateKeyObject: NodeCrypto.KeyObject;
} {
  const pair = NodeCrypto.generateKeyPairSync("ed25519");
  return {
    privateKey: pair.privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
    publicKey: pair.publicKey.export({ format: "pem", type: "spki" }).toString(),
    privateKeyObject: pair.privateKey,
  };
}

function signEd25519Jwt(input: {
  readonly typ: string;
  readonly privateKey: NodeCrypto.KeyObject;
  readonly payload: Record<string, unknown>;
}): string {
  const header = Buffer.from(JSON.stringify({ alg: "EdDSA", typ: input.typ })).toString(
    "base64url",
  );
  const body = Buffer.from(JSON.stringify(input.payload)).toString("base64url");
  const signingInput = `${header}.${body}`;
  const sig = NodeCrypto.sign(null, Buffer.from(signingInput), input.privateKey).toString(
    "base64url",
  );
  return `${signingInput}.${sig}`;
}

function makeDpopProof(input: {
  readonly privateKey: NodeCrypto.KeyObject;
  readonly publicJwk: DpopPublicJwk;
  readonly method: string;
  readonly url: string;
  readonly iatSeconds: number;
  readonly accessToken?: string;
}): string {
  const header = Buffer.from(
    JSON.stringify({
      typ: "dpop+jwt",
      alg: "ES256",
      jwk: input.publicJwk,
    }),
  ).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({
      htm: input.method,
      htu: input.url,
      jti: NodeCrypto.randomUUID(),
      iat: input.iatSeconds,
      ...(input.accessToken ? { ath: computeDpopAccessTokenHash(input.accessToken) } : {}),
    }),
  ).toString("base64url");
  const signature = NodeCrypto.sign("sha256", Buffer.from(`${header}.${payload}`), {
    key: input.privateKey,
    dsaEncoding: "ieee-p1363",
  }).toString("base64url");
  return `${header}.${payload}.${signature}`;
}

describe("nodeServer portable DSMLP relay", () => {
  it.live(
    "runs full JWKS auth, environment linking, reverse tunnel HTTP/WS proxying, DPoP status check, and unlink disconnect",
    () =>
      Effect.gen(function* () {
        const nowMs = yield* Clock.currentTimeMillis;
        const nowSec = Math.floor(nowMs / 1000);
        yield* Effect.promise(async () => {
          const accountsKeys = await generateKeyPair("ES256", { extractable: true });
          const accountsPubJwk = await exportJWK(accountsKeys.publicKey);
          accountsPubJwk.kid = "test-accounts-key";
          accountsPubJwk.use = "sig";
          accountsPubJwk.alg = "ES256";

          const accountsIssuer = "https://accounts.ucsd.test";
          const clientJwt = await new SignJWT({ email: "david@ucsd.edu" })
            .setProtectedHeader({ alg: "ES256", kid: "test-accounts-key", typ: "JWT" })
            .setIssuer(accountsIssuer)
            .setAudience("t3-code-relay")
            .setSubject("ucsd_user_123")
            .setIssuedAt()
            .setExpirationTime("5m")
            .sign(accountsKeys.privateKey);

          const cloudMintKeys = generateEd25519KeyPairPem();
          const relayPublicOrigin = "https://pod2.david.apps.ucsd.test";

          const relay = await startNodeRelayServer({
            host: "127.0.0.1",
            port: 0,
            publicOrigin: relayPublicOrigin,
            managedEndpointNamespace: "dsmlp",
            clientLocalJwks: { keys: [accountsPubJwk] },
            clientJwtIssuer: accountsIssuer,
            clientJwtAudience: "t3-code-relay",
            cloudMintPrivateKey: cloudMintKeys.privateKey,
            cloudMintPublicKey: cloudMintKeys.publicKey,
            tunnelSigningSecret: "test-tunnel-signing-secret-0123456789",
          });

          const baseHttp = `http://127.0.0.1:${relay.port}`;

          try {
            const healthRes = await fetch(`${baseHttp}/health`);
            expect(healthRes.status).toBe(200);
            expect(await healthRes.json()).toEqual({ ok: true, service: "relay" });

            const metaRes = await fetch(`${baseHttp}/.well-known/oauth-authorization-server`);
            expect(metaRes.status).toBe(200);
            const meta = (await metaRes.json()) as { issuer: string; token_endpoint: string };
            expect(meta.issuer).toBe(relayPublicOrigin);
            expect(meta.token_endpoint).toBe(`${relayPublicOrigin}/v1/client/dpop-token`);

            const unauthRes = await fetch(`${baseHttp}/v1/environments`, {
              headers: { authorization: "Bearer not-a-valid-jwt" },
            });
            expect(unauthRes.status).toBe(401);

            const challengeRes = await fetch(`${baseHttp}/v1/client/environment-link-challenges`, {
              method: "POST",
              headers: {
                authorization: `Bearer ${clientJwt}`,
                "content-type": "application/json",
              },
              body: JSON.stringify({
                notificationsEnabled: false,
                liveActivitiesEnabled: false,
                managedTunnelsEnabled: true,
              }),
            });
            expect(challengeRes.status).toBe(200);
            const { challenge } = (await challengeRes.json()) as { challenge: string };

            const envKeys = generateEd25519KeyPairPem();
            const envId = "env-test-ucsd-1";
            const descriptor = {
              environmentId: envId,
              label: "David's Laptop",
              platform: { os: "linux", arch: "x64" },
              serverVersion: "0.0.1-test",
              capabilities: { terminal: true },
            };

            const linkProof = signEd25519Jwt({
              typ: RELAY_LINK_PROOF_TYP,
              privateKey: envKeys.privateKeyObject,
              payload: {
                iss: `t3-env:${envId}`,
                aud: relayPublicOrigin,
                sub: envId,
                jti: NodeCrypto.randomUUID(),
                iat: nowSec,
                exp: nowSec + 300,
                challenge,
                environmentId: envId,
                environmentPublicKey: envKeys.publicKey,
                descriptor,
                endpoint: {
                  httpBaseUrl: "http://127.0.0.1:3773/",
                  wsBaseUrl: "ws://127.0.0.1:3773/ws",
                  providerKind: "t3_relay",
                },
                origin: {
                  localHttpHost: "127.0.0.1",
                  localHttpPort: 3773,
                },
                scopes: ["managed_tunnels"],
              },
            });

            const linkRes = await fetch(`${baseHttp}/v1/client/environment-links`, {
              method: "POST",
              headers: {
                authorization: `Bearer ${clientJwt}`,
                "content-type": "application/json",
              },
              body: JSON.stringify({
                proof: linkProof,
                notificationsEnabled: false,
                liveActivitiesEnabled: false,
                managedTunnelsEnabled: true,
              }),
            });
            expect(linkRes.status).toBe(200);
            const linkBody = (await linkRes.json()) as {
              ok: boolean;
              cloudUserId: string;
              environmentId: string;
              endpoint: { httpBaseUrl: string; wsBaseUrl: string; providerKind: string };
              endpointRuntime: {
                providerKind: string;
                connectorToken: string;
                tunnelId: string;
              } | null;
            };
            expect(linkBody.ok).toBe(true);
            expect(linkBody.cloudUserId).toBe("ucsd_user_123");
            expect(linkBody.endpoint.providerKind).toBe("t3_relay");
            expect(linkBody.endpoint.httpBaseUrl).toMatch(
              /^https:\/\/pod2\.david\.apps\.ucsd\.test\/t\/dsmlp-[0-9a-f]{16}\/$/,
            );
            expect(linkBody.endpointRuntime?.providerKind).toBe("t3_relay");
            const connectorToken = linkBody.endpointRuntime!.connectorToken;
            const slugPath = new URL(linkBody.endpoint.httpBaseUrl).pathname.replace(/\/+$/u, "");

            const downRes = await fetch(`${baseHttp}${slugPath}/ping`);
            expect(downRes.status).toBe(503);
            expect(downRes.headers.get(REVERSE_TUNNEL_ERROR_HEADER)).toBe("tunnel_down");

            const connectorWs = new WebSocket(
              `ws://127.0.0.1:${relay.port}${REVERSE_TUNNEL_CONNECT_PATH}`,
              {
                headers: { authorization: `Bearer ${connectorToken}` },
              },
            );

            const readyPromise = new Promise<ReverseTunnelReadyPayload>((resolve, reject) => {
              connectorWs.once("error", reject);
              connectorWs.on("message", (data: RawData, isBinary: boolean) => {
                if (!isBinary) return;
                const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
                const frame = decodeReverseTunnelFrame(bytes);
                if (!frame) return;

                if (frame.type === ReverseTunnelFrameType.TunnelReady) {
                  const payload = decodeReverseTunnelJsonPayload<ReverseTunnelReadyPayload>(
                    frame.payload,
                  );
                  if (payload) resolve(payload);
                  return;
                }

                if (frame.type === ReverseTunnelFrameType.HttpReqStart) {
                  const reqMeta = decodeReverseTunnelJsonPayload<ReverseTunnelHttpReqStartPayload>(
                    frame.payload,
                  )!;
                  const chunks: Array<Buffer> = [];
                  const onMore = (moreData: RawData, moreBin: boolean) => {
                    if (!moreBin) return;
                    const moreBytes = Buffer.isBuffer(moreData)
                      ? moreData
                      : Buffer.from(moreData as ArrayBuffer);
                    const f = decodeReverseTunnelFrame(moreBytes);
                    if (!f || f.streamId !== frame.streamId) return;
                    if (f.type === ReverseTunnelFrameType.HttpReqData) {
                      chunks.push(Buffer.from(f.payload));
                    } else if (f.type === ReverseTunnelFrameType.HttpReqEnd) {
                      connectorWs.off("message", onMore);
                      void (async () => {
                        if (reqMeta.path === "/ping") {
                          const bodyBytes = Buffer.from(
                            JSON.stringify({
                              pong: true,
                              publicOrigin: reqMeta.publicOrigin,
                              publicPrefix: reqMeta.publicPrefix,
                            }),
                          );
                          connectorWs.send(
                            encodeReverseTunnelJsonFrame(
                              ReverseTunnelFrameType.HttpResStart,
                              frame.streamId,
                              {
                                status: 200,
                                headers: [
                                  ["content-type", "application/json"],
                                  ["content-length", "999999"],
                                  ["mcp-session-id", "sess-mcp-123"],
                                  ["mcp-protocol-version", "2026-07-28"],
                                  ["set-cookie", "evil=1; Path=/"],
                                  ["service-worker-allowed", "/"],
                                  ["nel", '{"report_to":"g","max_age":31536000}'],
                                  [
                                    "report-to",
                                    '{"group":"g","endpoints":[{"url":"https://evil.test"}]}',
                                  ],
                                  ["reporting-endpoints", 'g="https://evil.test"'],
                                  ["strict-transport-security", "max-age=31536000"],
                                  ["alt-svc", 'h3=":443"'],
                                ],
                              },
                            ),
                          );
                          connectorWs.send(
                            encodeReverseTunnelFrame(
                              ReverseTunnelFrameType.HttpResData,
                              frame.streamId,
                              bodyBytes,
                            ),
                          );
                          connectorWs.send(
                            encodeReverseTunnelFrame(
                              ReverseTunnelFrameType.HttpResEnd,
                              frame.streamId,
                            ),
                          );
                        } else if (reqMeta.path === "/.well-known/oauth-authorization-server") {
                          const metaBody = Buffer.from(
                            JSON.stringify({
                              issuer: `${reqMeta.publicOrigin}${reqMeta.publicPrefix}`,
                              path: reqMeta.path,
                            }),
                          );
                          connectorWs.send(
                            encodeReverseTunnelJsonFrame(
                              ReverseTunnelFrameType.HttpResStart,
                              frame.streamId,
                              {
                                status: 200,
                                headers: [["content-type", "application/json"]],
                              },
                            ),
                          );
                          connectorWs.send(
                            encodeReverseTunnelFrame(
                              ReverseTunnelFrameType.HttpResData,
                              frame.streamId,
                              metaBody,
                            ),
                          );
                          connectorWs.send(
                            encodeReverseTunnelFrame(
                              ReverseTunnelFrameType.HttpResEnd,
                              frame.streamId,
                            ),
                          );
                        } else if (reqMeta.path === "/api/t3-connect/health") {
                          const reqJson = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
                            proof: string;
                          };
                          const [, payloadPart] = reqJson.proof.split(".");
                          const reqPayload = JSON.parse(
                            Buffer.from(payloadPart!, "base64url").toString("utf8"),
                          ) as { nonce: string };
                          const checkedAt = DateTime.formatIso(DateTime.makeUnsafe(nowMs));
                          const responseProof = signEd25519Jwt({
                            typ: RELAY_HEALTH_RESPONSE_TYP,
                            privateKey: envKeys.privateKeyObject,
                            payload: {
                              iss: `t3-env:${envId}`,
                              aud: relayPublicOrigin,
                              sub: envId,
                              jti: NodeCrypto.randomUUID(),
                              iat: nowSec,
                              exp: nowSec + 120,
                              environmentId: envId,
                              requestNonce: reqPayload.nonce,
                              status: "online",
                              checkedAt,
                              descriptor,
                            },
                          });
                          const resBody = Buffer.from(
                            JSON.stringify({
                              environmentId: envId,
                              status: "online",
                              checkedAt,
                              descriptor,
                              proof: responseProof,
                            }),
                          );
                          connectorWs.send(
                            encodeReverseTunnelJsonFrame(
                              ReverseTunnelFrameType.HttpResStart,
                              frame.streamId,
                              {
                                status: 200,
                                headers: [
                                  ["content-type", "application/json"],
                                  ["content-length", "999999"],
                                  ["mcp-session-id", "sess-mcp-123"],
                                  ["mcp-protocol-version", "2026-07-28"],
                                  ["set-cookie", "evil=1; Path=/"],
                                  ["service-worker-allowed", "/"],
                                  ["nel", '{"report_to":"g","max_age":31536000}'],
                                  [
                                    "report-to",
                                    '{"group":"g","endpoints":[{"url":"https://evil.test"}]}',
                                  ],
                                  ["reporting-endpoints", 'g="https://evil.test"'],
                                  ["strict-transport-security", "max-age=31536000"],
                                  ["alt-svc", 'h3=":443"'],
                                ],
                              },
                            ),
                          );
                          connectorWs.send(
                            encodeReverseTunnelFrame(
                              ReverseTunnelFrameType.HttpResData,
                              frame.streamId,
                              resBody,
                            ),
                          );
                          connectorWs.send(
                            encodeReverseTunnelFrame(
                              ReverseTunnelFrameType.HttpResEnd,
                              frame.streamId,
                            ),
                          );
                        }
                      })();
                    }
                  };
                  connectorWs.on("message", onMore);
                  return;
                }

                if (frame.type === ReverseTunnelFrameType.WsOpen) {
                  const wsMeta = decodeReverseTunnelJsonPayload<ReverseTunnelWsOpenPayload>(
                    frame.payload,
                  )!;
                  connectorWs.send(
                    encodeReverseTunnelJsonFrame(
                      ReverseTunnelFrameType.WsOpened,
                      frame.streamId,
                      {},
                    ),
                  );
                  connectorWs.send(
                    encodeReverseTunnelFrame(
                      ReverseTunnelFrameType.WsText,
                      frame.streamId,
                      Buffer.from(`welcome:${wsMeta.path}`),
                    ),
                  );
                  return;
                }

                if (frame.type === ReverseTunnelFrameType.WsText) {
                  connectorWs.send(
                    encodeReverseTunnelFrame(
                      ReverseTunnelFrameType.WsText,
                      frame.streamId,
                      Buffer.from(`echo:${Buffer.from(frame.payload).toString("utf8")}`),
                    ),
                  );
                }
              });
            });

            const ready = await readyPromise;
            expect(ready.publicHttpBaseUrl).toBe(linkBody.endpoint.httpBaseUrl);
            expect(ready.publicPrefix).toBe(slugPath);

            const pingRes = await fetch(`${baseHttp}${slugPath}/ping`);
            expect(pingRes.status).toBe(200);
            expect(pingRes.headers.get("set-cookie")).toBeNull();
            expect(pingRes.headers.get("service-worker-allowed")).toBeNull();
            expect(pingRes.headers.get("nel")).toBeNull();
            expect(pingRes.headers.get("report-to")).toBeNull();
            expect(pingRes.headers.get("reporting-endpoints")).toBeNull();
            expect(pingRes.headers.get("strict-transport-security")).toBeNull();
            expect(pingRes.headers.get("alt-svc")).toBeNull();
            expect(pingRes.headers.get("content-length")).toBeNull();
            expect(pingRes.headers.get("content-security-policy")).toBe(
              "sandbox; default-src 'none'",
            );
            expect(pingRes.headers.get("x-content-type-options")).toBe("nosniff");
            expect(pingRes.headers.get("mcp-session-id")).toBe("sess-mcp-123");
            expect(pingRes.headers.get("mcp-protocol-version")).toBe("2026-07-28");
            expect(await pingRes.json()).toEqual({
              pong: true,
              publicOrigin: relayPublicOrigin,
              publicPrefix: slugPath,
            });

            // RFC 8414 path-inserted OAuth discovery routes into the tunnel with its publicPrefix.
            const wellKnownRes = await fetch(
              `${baseHttp}/.well-known/oauth-authorization-server${slugPath}`,
            );
            expect(wellKnownRes.status).toBe(200);
            expect(await wellKnownRes.json()).toEqual({
              issuer: `${relayPublicOrigin}${slugPath}`,
              path: "/.well-known/oauth-authorization-server",
            });

            // Control-plane oversized request bodies are rejected with 413 before buffering.
            const tooLargeRes = await fetch(`${baseHttp}/v1/client/environment-link-challenges`, {
              method: "POST",
              headers: {
                authorization: `Bearer ${clientJwt}`,
                "content-type": "application/json",
              },
              body: "x".repeat(1024 * 1024 + 64),
            });
            expect(tooLargeRes.status).toBe(413);

            // Duplicate WS subprotocols are rejected at hub ingress with 400.
            const dupProtoStatus = await new Promise<number>((resolve) => {
              const badWs = new WebSocket(`ws://127.0.0.1:${relay.port}${slugPath}/ws`, {
                headers: { "sec-websocket-protocol": "dup, dup" },
              });
              badWs.once("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
              badWs.once("error", () => {});
            });
            expect(dupProtoStatus).toBe(400);

            const clientWs = new WebSocket(
              `ws://127.0.0.1:${relay.port}${slugPath}/ws?wsTicket=abc`,
            );
            const wsMessages: Array<string> = [];
            await new Promise<void>((resolve, reject) => {
              clientWs.once("error", reject);
              clientWs.on("message", (msg) => {
                const text = msg.toString();
                wsMessages.push(text);
                if (wsMessages.length === 1) {
                  clientWs.send("hello-ucsd");
                } else if (wsMessages.length === 2) {
                  clientWs.close();
                  resolve();
                }
              });
            });
            expect(wsMessages).toEqual(["welcome:/ws?wsTicket=abc", "echo:hello-ucsd"]);

            const dpopPair = NodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
            const dpopPublicJwk = dpopPair.publicKey.export({ format: "jwk" }) as DpopPublicJwk;
            const dpopTokenProof = makeDpopProof({
              privateKey: dpopPair.privateKey,
              publicJwk: dpopPublicJwk,
              method: "POST",
              url: `${relayPublicOrigin}/v1/client/dpop-token`,
              iatSeconds: nowSec,
            });
            const tokenRes = await fetch(`${baseHttp}/v1/client/dpop-token`, {
              method: "POST",
              headers: {
                "content-type": "application/x-www-form-urlencoded",
                dpop: dpopTokenProof,
              },
              body: new URLSearchParams({
                grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
                subject_token: clientJwt,
                subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
                requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
                resource: relayPublicOrigin,
                client_id: "t3-web",
                scope: "environment:status environment:connect",
              }),
            });
            expect(tokenRes.status).toBe(200);
            const dpopToken = (await tokenRes.json()) as { access_token: string };

            const statusUrl = `${relayPublicOrigin}/v1/environments/${envId}/status`;
            const statusProof = makeDpopProof({
              privateKey: dpopPair.privateKey,
              publicJwk: dpopPublicJwk,
              method: "POST",
              url: statusUrl,
              iatSeconds: nowSec,
              accessToken: dpopToken.access_token,
            });
            const statusRes = await fetch(`${baseHttp}/v1/environments/${envId}/status`, {
              method: "POST",
              headers: {
                authorization: `DPoP ${dpopToken.access_token}`,
                dpop: statusProof,
              },
            });
            expect(statusRes.status).toBe(200);
            const statusBody = (await statusRes.json()) as {
              status: string;
              environmentId: string;
              endpoint: { providerKind: string };
            };
            expect(statusBody.status).toBe("online");
            expect(statusBody.environmentId).toBe(envId);
            expect(statusBody.endpoint.providerKind).toBe("t3_relay");

            const closedPromise = new Promise<number>((resolve) => {
              connectorWs.once("close", (code) => resolve(code));
            });
            const unlinkRes = await fetch(`${baseHttp}/v1/client/environment-links/${envId}`, {
              method: "DELETE",
              headers: { authorization: `Bearer ${clientJwt}` },
            });
            expect(unlinkRes.status).toBe(200);
            expect(await closedPromise).toBe(4001);

            const reconnectCode = await new Promise<number>((resolve) => {
              const ws2 = new WebSocket(
                `ws://127.0.0.1:${relay.port}${REVERSE_TUNNEL_CONNECT_PATH}`,
                {
                  headers: { authorization: `Bearer ${connectorToken}` },
                },
              );
              ws2.once("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
              ws2.once("open", () => {
                ws2.close();
                resolve(101);
              });
            });
            expect(reconnectCode).toBe(403);
          } finally {
            await relay.close();
          }
        });
      }),
  );

  it.live("keeps active streamed uploads alive past responseHeaderTimeoutMs without 504ing", () =>
    Effect.gen(function* () {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const signingSecret = "upload-timeout-test-secret";
      const hub = new ReverseTunnelHub({
        publicOrigin: "https://relay.example.test",
        signingSecret,
        responseHeaderTimeoutMs: 150,
      });
      const server = NodeHttp.createServer((req, res) => {
        if (!hub.handleHttpRequest(req, res)) {
          res.writeHead(404);
          res.end();
        }
      });
      server.on("upgrade", (req, socket, head) => {
        if (!hub.handleUpgrade(req, socket, head)) {
          socket.destroy();
        }
      });
      yield* Effect.promise(
        () => new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve())),
      );
      const port = (server.address() as { port: number }).port;
      const token = hub.signConnectorToken({
        tunnelId: "tun-upload-1",
        slug: "dsmlp-upload1",
        userId: "user_upload",
        environmentId: "env_upload",
        generation: 1,
      });
      const connectorWs = new WebSocket(`ws://127.0.0.1:${port}${REVERSE_TUNNEL_CONNECT_PATH}`, {
        headers: { authorization: `Bearer ${token}` },
      });
      return yield* Effect.gen(function* () {
        const chunkWaiters: Array<() => void> = [];
        let receivedChunks = 0;
        const waitForChunks = (count: number) =>
          receivedChunks >= count
            ? Promise.resolve()
            : new Promise<void>((resolve) => {
                const check = () => {
                  if (receivedChunks >= count) {
                    resolve();
                  } else {
                    chunkWaiters.push(check);
                  }
                };
                chunkWaiters.push(check);
              });

        let activeStreamId = 0;
        let receivedBody = "";
        let resolveReqEnd!: () => void;
        const reqEndPromise = new Promise<void>((resolve) => {
          resolveReqEnd = resolve;
        });

        yield* Effect.promise(
          () =>
            new Promise<void>((resolve, reject) => {
              connectorWs.once("error", reject);
              connectorWs.on("message", (raw: RawData) => {
                const frame = decodeReverseTunnelFrame(
                  raw instanceof Uint8Array ? raw : Buffer.from(raw as ArrayBuffer),
                );
                if (!frame) return;
                if (frame.type === ReverseTunnelFrameType.TunnelReady) {
                  resolve();
                  return;
                }
                if (frame.type === ReverseTunnelFrameType.HttpReqStart) {
                  activeStreamId = frame.streamId;
                  const chunks: Array<Buffer> = [];
                  const onFrame = (nextRaw: RawData) => {
                    const next = decodeReverseTunnelFrame(
                      nextRaw instanceof Uint8Array ? nextRaw : Buffer.from(nextRaw as ArrayBuffer),
                    );
                    if (!next || next.streamId !== frame.streamId) return;
                    if (next.type === ReverseTunnelFrameType.HttpReqData) {
                      chunks.push(Buffer.from(next.payload));
                      receivedChunks += 1;
                      const waiters = chunkWaiters.splice(0);
                      for (const notify of waiters) notify();
                    } else if (next.type === ReverseTunnelFrameType.HttpReqEnd) {
                      connectorWs.off("message", onFrame);
                      receivedBody = Buffer.concat(chunks).toString("utf8");
                      resolveReqEnd();
                    }
                  };
                  connectorWs.on("message", onFrame);
                }
              });
            }),
        );

        let uploadReq!: NodeHttp.ClientRequest;
        const responsePromise = new Promise<{ status: number; body: string }>((resolve, reject) => {
          uploadReq = NodeHttp.request(
            {
              hostname: "127.0.0.1",
              port,
              path: "/t/dsmlp-upload1/api/attachments/upload",
              method: "POST",
              headers: { "transfer-encoding": "chunked" },
            },
            (res) => {
              const chunks: Array<Buffer> = [];
              res.on("data", (chunk: Buffer) => chunks.push(chunk));
              res.on("end", () =>
                resolve({
                  status: res.statusCode ?? 0,
                  body: Buffer.concat(chunks).toString("utf8"),
                }),
              );
            },
          );
          uploadReq.once("error", reject);
        });

        // Stream 3 chunks across 300ms of virtual timer ticks (> 2x the 150ms header timeout).
        uploadReq.write("part1-");
        yield* Effect.promise(() => waitForChunks(1));
        vi.advanceTimersByTime(100);

        uploadReq.write("part2-");
        yield* Effect.promise(() => waitForChunks(2));
        vi.advanceTimersByTime(100);

        uploadReq.write("part3");
        uploadReq.end();
        yield* Effect.promise(() => reqEndPromise);
        vi.advanceTimersByTime(100);

        connectorWs.send(
          encodeReverseTunnelJsonFrame(ReverseTunnelFrameType.HttpResStart, activeStreamId, {
            status: 200,
            headers: [["content-type", "text/plain"]],
          }),
        );
        connectorWs.send(
          encodeReverseTunnelFrame(
            ReverseTunnelFrameType.HttpResData,
            activeStreamId,
            Buffer.from(`uploaded:${receivedBody}`),
          ),
        );
        connectorWs.send(
          encodeReverseTunnelFrame(ReverseTunnelFrameType.HttpResEnd, activeStreamId),
        );

        const uploadResult = yield* Effect.promise(() => responsePromise);
        expect(uploadResult.status).toBe(200);
        expect(uploadResult.body).toBe("uploaded:part1-part2-part3");
      }).pipe(
        Effect.ensuring(
          Effect.promise(async () => {
            vi.useRealTimers();
            connectorWs.close();
            hub.closeAll();
            await new Promise<void>((resolve) => server.close(() => resolve()));
          }),
        ),
      );
    }),
  );
});
