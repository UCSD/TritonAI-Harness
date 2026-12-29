// @effect-diagnostics nodeBuiltinImport:off - Test spins up a real local node:http server to verify reverse-tunnel forwarding.
// @effect-diagnostics globalFetch:off - Sends real loopback requests in integration assertions.
// @effect-diagnostics globalTimers:off - Uses bounded timeout promises for raw WebSocket frame assertions.
import * as NodeHttp from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import { describe, expect, it } from "vite-plus/test";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as Option from "effect/Option";
import {
  decodeReverseTunnelFrame,
  decodeReverseTunnelJsonPayload,
  encodeReverseTunnelFrame,
  encodeReverseTunnelJsonFrame,
  REVERSE_TUNNEL_CONNECT_PATH,
  REVERSE_TUNNEL_PREFIX_AUTH_HEADER,
  REVERSE_TUNNEL_PREFIX_HEADER,
  ReverseTunnelFrameType,
  type ReverseTunnelHttpResStartPayload,
  type ReverseTunnelReadyPayload,
} from "@t3tools/shared/reverseTunnelProtocol";

import { registerReverseTunnelPrefixAuth, requestBaseOrigin, requestUrl } from "../requestUrl.ts";
import { createReverseTunnelConnector } from "./ReverseTunnelConnector.ts";

describe("requestUrl reverse-tunnel prefix authorization", () => {
  it("prepends X-Forwarded-Prefix only when X-T3-Tunnel-Prefix-Auth matches the registered secret", () => {
    registerReverseTunnelPrefixAuth("unit-test-secret-123");

    const authorized = HttpServerRequest.fromWeb(
      new Request("http://pod2.david.apps.ucsd.edu/oauth/token", {
        headers: {
          host: "pod2.david.apps.ucsd.edu",
          "x-forwarded-proto": "https",
          [REVERSE_TUNNEL_PREFIX_HEADER]: "/t/dsmlp-abcdef",
          [REVERSE_TUNNEL_PREFIX_AUTH_HEADER]: "unit-test-secret-123",
        },
      }),
    );
    expect(Option.getOrUndefined(requestUrl(authorized))?.toString()).toBe(
      "https://pod2.david.apps.ucsd.edu/t/dsmlp-abcdef/oauth/token",
    );
    expect(Option.getOrUndefined(requestBaseOrigin(authorized))).toBe(
      "https://pod2.david.apps.ucsd.edu/t/dsmlp-abcdef",
    );

    const spoofed = HttpServerRequest.fromWeb(
      new Request("http://pod2.david.apps.ucsd.edu/oauth/token", {
        headers: {
          host: "pod2.david.apps.ucsd.edu",
          "x-forwarded-proto": "https",
          [REVERSE_TUNNEL_PREFIX_HEADER]: "/t/spoofed",
          [REVERSE_TUNNEL_PREFIX_AUTH_HEADER]: "wrong-secret",
        },
      }),
    );
    expect(Option.getOrUndefined(requestUrl(spoofed))?.toString()).toBe(
      "https://pod2.david.apps.ucsd.edu/oauth/token",
    );
    expect(Option.getOrUndefined(requestBaseOrigin(spoofed))).toBe(
      "https://pod2.david.apps.ucsd.edu",
    );
  });
});

describe("ReverseTunnelConnector", () => {
  it("connects outbound to relay, forwards HTTP and WebSocket streams to local origin with authenticated prefix headers", async () => {
    // 1. Local mock Harness server (HTTP + WS)
    const localWss = new WebSocketServer({ noServer: true });
    const receivedHeaders: Array<NodeHttp.IncomingHttpHeaders> = [];
    const localServer = NodeHttp.createServer((req, res) => {
      receivedHeaders.push(req.headers);
      const chunks: Array<Buffer> = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            method: req.method,
            url: req.url,
            host: req.headers.host,
            proto: req.headers["x-forwarded-proto"],
            prefix: req.headers[REVERSE_TUNNEL_PREFIX_HEADER],
            hasPrefixAuth: Boolean(req.headers[REVERSE_TUNNEL_PREFIX_AUTH_HEADER]),
            body: Buffer.concat(chunks).toString("utf8"),
          }),
        );
      });
    });
    localServer.on("upgrade", (req, socket, head) => {
      localWss.handleUpgrade(req, socket, head, (ws) => {
        ws.send(`connected:${req.url}:${req.headers[REVERSE_TUNNEL_PREFIX_HEADER]}`);
        ws.on("message", (msg) => ws.send(`echo:${msg.toString()}`));
      });
    });
    await new Promise<void>((resolve) => localServer.listen(0, "127.0.0.1", () => resolve()));
    const localPort = (localServer.address() as { port: number }).port;

    // 2. Mock relay WS server on /v1/tunnels/connect
    const relayWss = new WebSocketServer({ noServer: true });
    let relaySocket: WebSocket | null = null;
    let relayAuthHeader: string | undefined;
    const relayConnected = new Promise<void>((resolve) => {
      relayWss.on("connection", (ws, req) => {
        relaySocket = ws;
        relayAuthHeader = req.headers.authorization;
        const ready: ReverseTunnelReadyPayload = {
          tunnelId: "tun-1",
          publicHttpBaseUrl: "https://pod2.david.apps.ucsd.edu/t/dsmlp-0011223344556677/",
          publicWsBaseUrl: "wss://pod2.david.apps.ucsd.edu/t/dsmlp-0011223344556677/ws",
          publicOrigin: "https://pod2.david.apps.ucsd.edu",
          publicPrefix: "/t/dsmlp-0011223344556677",
        };
        ws.send(encodeReverseTunnelJsonFrame(ReverseTunnelFrameType.TunnelReady, 0, ready));
        resolve();
      });
    });
    const relayServer = NodeHttp.createServer();
    relayServer.on("upgrade", (req, socket, head) => {
      if (req.url === REVERSE_TUNNEL_CONNECT_PATH) {
        relayWss.handleUpgrade(req, socket, head, (ws) => relayWss.emit("connection", ws, req));
      } else {
        socket.destroy();
      }
    });
    await new Promise<void>((resolve) => relayServer.listen(0, "127.0.0.1", () => resolve()));
    const relayPort = (relayServer.address() as { port: number }).port;

    let readyFired = false;
    let resolveReady: (() => void) | null = null;
    const readyPromise = new Promise<void>((resolve) => {
      resolveReady = resolve;
    });
    const connector = createReverseTunnelConnector({
      relayUrl: `http://127.0.0.1:${relayPort}`,
      connectorToken: "test-connector-token",
      localOrigin: `http://127.0.0.1:${localPort}`,
      tunnelId: "tun-1",
      tunnelName: "dsmlp-test",
      onReady: () => {
        readyFired = true;
        resolveReady?.();
      },
    });

    try {
      await relayConnected;
      await readyPromise;

      expect(relayAuthHeader).toBe("Bearer test-connector-token");
      expect(readyFired).toBe(true);
      expect(connector.inspect()).toEqual({
        pid: process.pid,
        readyConnections: 1,
        hostname: "pod2.david.apps.ucsd.edu/t/dsmlp-0011223344556677",
        origin: `http://127.0.0.1:${localPort}`,
        protocol: "t3_relay",
      });

      // 3. Send a multiplexed HTTP request over the tunnel WS
      const httpResponse = await new Promise<{ status: number; body: string }>((resolve) => {
        let status = 0;
        const bodyChunks: Array<Buffer> = [];
        const onMsg = (data: WebSocket.RawData, isBinary: boolean) => {
          if (!isBinary) return;
          const frame = decodeReverseTunnelFrame(
            Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer),
          );
          if (!frame || frame.streamId !== 42) return;
          if (frame.type === ReverseTunnelFrameType.HttpResStart) {
            status = decodeReverseTunnelJsonPayload<ReverseTunnelHttpResStartPayload>(
              frame.payload,
            )!.status;
          } else if (frame.type === ReverseTunnelFrameType.HttpResData) {
            bodyChunks.push(Buffer.from(frame.payload));
          } else if (frame.type === ReverseTunnelFrameType.HttpResEnd) {
            relaySocket!.off("message", onMsg);
            resolve({ status, body: Buffer.concat(bodyChunks).toString("utf8") });
          }
        };
        relaySocket!.on("message", onMsg);
        relaySocket!.send(
          encodeReverseTunnelJsonFrame(ReverseTunnelFrameType.HttpReqStart, 42, {
            method: "POST",
            path: "/oauth/token?x=1",
            headers: [["content-type", "text/plain"]],
            publicOrigin: "https://pod2.david.apps.ucsd.edu",
            publicPrefix: "/t/dsmlp-0011223344556677",
          }),
        );
        relaySocket!.send(
          encodeReverseTunnelFrame(
            ReverseTunnelFrameType.HttpReqData,
            42,
            Buffer.from("payload-ok"),
          ),
        );
        relaySocket!.send(encodeReverseTunnelFrame(ReverseTunnelFrameType.HttpReqEnd, 42));
      });

      expect(httpResponse.status).toBe(200);
      expect(JSON.parse(httpResponse.body)).toEqual({
        method: "POST",
        url: "/oauth/token?x=1",
        host: "pod2.david.apps.ucsd.edu",
        proto: "https",
        prefix: "/t/dsmlp-0011223344556677",
        hasPrefixAuth: true,
        body: "payload-ok",
      });

      // 4. Send a multiplexed WebSocket stream over the tunnel WS
      const wsResult = await new Promise<Array<string>>((resolve) => {
        const messages: Array<string> = [];
        const onMsg = (data: WebSocket.RawData, isBinary: boolean) => {
          if (!isBinary) return;
          const frame = decodeReverseTunnelFrame(
            Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer),
          );
          if (!frame || frame.streamId !== 99) return;
          if (frame.type === ReverseTunnelFrameType.WsText) {
            messages.push(Buffer.from(frame.payload).toString("utf8"));
            if (messages.length === 1) {
              relaySocket!.send(
                encodeReverseTunnelFrame(ReverseTunnelFrameType.WsText, 99, Buffer.from("ping")),
              );
            } else if (messages.length === 2) {
              relaySocket!.off("message", onMsg);
              resolve(messages);
            }
          }
        };
        relaySocket!.on("message", onMsg);
        relaySocket!.send(
          encodeReverseTunnelJsonFrame(ReverseTunnelFrameType.WsOpen, 99, {
            path: "/ws?wsTicket=t1",
            headers: [],
            publicOrigin: "https://pod2.david.apps.ucsd.edu",
            publicPrefix: "/t/dsmlp-0011223344556677",
          }),
        );
      });

      expect(wsResult).toEqual([
        "connected:/ws?wsTicket=t1:/t/dsmlp-0011223344556677",
        "echo:ping",
      ]);

      // 5. Rejects protocol-relative SSRF paths for both HTTP and WS without leaking prefix-auth
      const waitStreamError = (streamId: number) =>
        new Promise<{ code: string; status?: number }>((resolve) => {
          const onMsg = (data: WebSocket.RawData, isBinary: boolean) => {
            if (!isBinary) return;
            const frame = decodeReverseTunnelFrame(
              Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer),
            );
            if (!frame || frame.streamId !== streamId) return;
            if (frame.type === ReverseTunnelFrameType.StreamError) {
              relaySocket!.off("message", onMsg);
              resolve(
                decodeReverseTunnelJsonPayload<{ code: string; status?: number }>(frame.payload)!,
              );
            }
          };
          relaySocket!.on("message", onMsg);
        });

      const ssrfHttpPromise = waitStreamError(101);
      relaySocket!.send(
        encodeReverseTunnelJsonFrame(ReverseTunnelFrameType.HttpReqStart, 101, {
          method: "GET",
          path: "//169.254.169.254/latest/meta-data/",
          headers: [],
          publicOrigin: "https://pod2.david.apps.ucsd.edu",
          publicPrefix: "/t/dsmlp-0011223344556677",
        }),
      );
      expect(await ssrfHttpPromise).toMatchObject({ code: "protocol_error", status: 400 });

      const ssrfWsPromise = waitStreamError(102);
      relaySocket!.send(
        encodeReverseTunnelJsonFrame(ReverseTunnelFrameType.WsOpen, 102, {
          path: "/\\169.254.169.254/ws",
          headers: [],
          publicOrigin: "https://pod2.david.apps.ucsd.edu",
          publicPrefix: "/t/dsmlp-0011223344556677",
        }),
      );
      expect(await ssrfWsPromise).toMatchObject({ code: "protocol_error", status: 400 });

      // 6. Rejects duplicate/invalid WS subprotocols without crashing the server
      const badProtoPromise = waitStreamError(103);
      relaySocket!.send(
        encodeReverseTunnelJsonFrame(ReverseTunnelFrameType.WsOpen, 103, {
          path: "/ws",
          headers: [],
          protocols: ["dup", "dup"],
          publicOrigin: "https://pod2.david.apps.ucsd.edu",
          publicPrefix: "/t/dsmlp-0011223344556677",
        }),
      );
      expect(await badProtoPromise).toMatchObject({ code: "protocol_error", status: 400 });

      // 7. Rejects GET with a body and frames chunked DELETE bodies cleanly
      const getBodyPromise = waitStreamError(104);
      relaySocket!.send(
        encodeReverseTunnelJsonFrame(ReverseTunnelFrameType.HttpReqStart, 104, {
          method: "GET",
          path: "/smuggle",
          headers: [],
          publicOrigin: "https://pod2.david.apps.ucsd.edu",
          publicPrefix: "/t/dsmlp-0011223344556677",
          hasBody: true,
        }),
      );
      expect(await getBodyPromise).toMatchObject({ code: "protocol_error", status: 400 });

      const deleteResponse = await new Promise<{ status: number; body: string }>((resolve) => {
        let status = 0;
        const bodyChunks: Array<Buffer> = [];
        const onMsg = (data: WebSocket.RawData, isBinary: boolean) => {
          if (!isBinary) return;
          const frame = decodeReverseTunnelFrame(
            Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer),
          );
          if (!frame || frame.streamId !== 105) return;
          if (frame.type === ReverseTunnelFrameType.HttpResStart) {
            status = decodeReverseTunnelJsonPayload<ReverseTunnelHttpResStartPayload>(
              frame.payload,
            )!.status;
          } else if (frame.type === ReverseTunnelFrameType.HttpResData) {
            bodyChunks.push(Buffer.from(frame.payload));
          } else if (frame.type === ReverseTunnelFrameType.HttpResEnd) {
            relaySocket!.off("message", onMsg);
            resolve({ status, body: Buffer.concat(bodyChunks).toString("utf8") });
          }
        };
        relaySocket!.on("message", onMsg);
        relaySocket!.send(
          encodeReverseTunnelJsonFrame(ReverseTunnelFrameType.HttpReqStart, 105, {
            method: "DELETE",
            path: "/resource/1",
            headers: [["content-type", "text/plain"]],
            publicOrigin: "https://pod2.david.apps.ucsd.edu",
            publicPrefix: "/t/dsmlp-0011223344556677",
            hasBody: true,
          }),
        );
        relaySocket!.send(
          encodeReverseTunnelFrame(
            ReverseTunnelFrameType.HttpReqData,
            105,
            Buffer.from("del-body"),
          ),
        );
        relaySocket!.send(encodeReverseTunnelFrame(ReverseTunnelFrameType.HttpReqEnd, 105));
      });
      expect(deleteResponse.status).toBe(200);
      expect(JSON.parse(deleteResponse.body)).toMatchObject({
        method: "DELETE",
        url: "/resource/1",
        body: "del-body",
      });
    } finally {
      connector.stop();
      relayWss.close();
      localWss.close();
      await new Promise<void>((resolve) => relayServer.close(() => resolve()));
      await new Promise<void>((resolve) => localServer.close(() => resolve()));
    }
  });
});
