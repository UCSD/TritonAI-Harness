// @effect-diagnostics nodeBuiltinImport:off - Multiplexes raw Node HTTP/stream/crypto primitives over ws sockets in the Node relay host.
// @effect-diagnostics globalTimers:off - Drives raw WebSocket heartbeat pings and stream idle timeouts outside Effect fibers.
import * as NodeCrypto from "node:crypto";
import type * as NodeHttp from "node:http";
import type * as NodeStream from "node:stream";
import { WebSocketServer, WebSocket, type RawData } from "ws";
import {
  decodeReverseTunnelFrame,
  decodeReverseTunnelJsonPayload,
  encodeReverseTunnelFrame,
  encodeReverseTunnelJsonFrame,
  extractTunnelSlugFromPath,
  isValidHttpHeaderValue,
  isValidHttpToken,
  parseValidWsSubprotocols,
  REVERSE_TUNNEL_CONNECT_PATH,
  REVERSE_TUNNEL_ERROR_HEADER,
  REVERSE_TUNNEL_MAX_STREAM_WS_PAYLOAD_BYTES,
  REVERSE_TUNNEL_MAX_TRANSPORT_WS_PAYLOAD_BYTES,
  ReverseTunnelFrameType,
  sanitizeWsCloseCode,
  truncateWsCloseReason,
  type ReverseTunnelHeaders,
  type ReverseTunnelHttpReqStartPayload,
  type ReverseTunnelHttpResStartPayload,
  type ReverseTunnelReadyPayload,
  type ReverseTunnelStreamErrorPayload,
  type ReverseTunnelWsClosePayload,
  type ReverseTunnelWsOpenedPayload,
  type ReverseTunnelWsOpenPayload,
} from "@t3tools/shared/reverseTunnelProtocol";

export interface ReverseTunnelTokenClaims {
  readonly v: 1;
  readonly tunnelId: string;
  readonly slug: string;
  readonly userId: string;
  readonly environmentId: string;
  readonly generation: number;
}

export interface ReverseTunnelAuthValidation {
  readonly ok: boolean;
  readonly reason?: string;
}

export interface ReverseTunnelHubOptions {
  readonly publicOrigin: string;
  readonly signingSecret: string;
  readonly validateConnector?: (
    claims: ReverseTunnelTokenClaims,
  ) => Promise<ReverseTunnelAuthValidation>;
  readonly heartbeatIntervalMs?: number;
  readonly responseHeaderTimeoutMs?: number;
  readonly wsOpenTimeoutMs?: number;
}

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

/**
 * Allowlist of tenant HTTP response headers safe on the shared relay origin (`/t/<slug>/...`).
 * Drops origin-wide headers (`Set-Cookie`, `NEL`, `Report-To`, `HSTS`, `Alt-Svc`, etc.)
 * and `Content-Length` so Node frames streamed responses safely.
 */
const ALLOWED_TENANT_RESPONSE_HEADERS = new Set([
  "accept-ranges",
  "access-control-allow-credentials",
  "access-control-allow-headers",
  "access-control-allow-methods",
  "access-control-allow-origin",
  "access-control-expose-headers",
  "access-control-max-age",
  "age",
  "cache-control",
  "content-disposition",
  "content-encoding",
  "content-language",
  "content-range",
  "content-type",
  "date",
  "dpop-nonce",
  "etag",
  "expires",
  "last-modified",
  "location",
  "mcp-protocol-version",
  "mcp-session-id",
  "retry-after",
  "vary",
  "www-authenticate",
  "x-request-id",
]);

function isAllowedTenantResponseHeader(lowerName: string): boolean {
  if (ALLOWED_TENANT_RESPONSE_HEADERS.has(lowerName)) {
    return true;
  }
  return lowerName.startsWith("x-t3-") && !lowerName.startsWith("x-t3-tunnel-");
}

const MAX_INGRESS_HEADER_COUNT = 256;
const MAX_CONTROL_FRAME_BYTES = 128 * 1024;
const MAX_STATUS_MESSAGE_CHARS = 128;
const MAX_ERROR_MESSAGE_CHARS = 512;
const MAX_RESPONSE_HEADER_COUNT = 128;
const MAX_RESPONSE_HEADER_BYTES = 64 * 1024;
const MAX_CONCURRENT_HTTP_STREAMS_PER_TUNNEL = 128;
const MAX_CONCURRENT_WS_STREAMS_PER_TUNNEL = 32;
const WS_BACKPRESSURE_HIGH_WATER_BYTES = 4 * 1024 * 1024;
const WS_BACKPRESSURE_HARD_CAP_BYTES = 16 * 1024 * 1024;
const HTTP_RESPONSE_BUFFER_HARD_CAP_BYTES = 16 * 1024 * 1024;
const BACKPRESSURE_DRAIN_POLL_MS = 25;

function safeCloseWebSocket(ws: WebSocket, code: unknown, reason: unknown): void {
  const safeCode = sanitizeWsCloseCode(code);
  const safeReason = truncateWsCloseReason(reason);
  try {
    ws.close(safeCode, safeReason);
  } catch {
    ws.terminate();
  }
}

function attachSocketErrorGuard(socket: NodeStream.Duplex): void {
  if (socket.listenerCount("error") === 0) {
    socket.on("error", () => {
      if (!socket.destroyed) {
        socket.destroy();
      }
    });
  }
}

function encodeBase64Url(input: Buffer | Uint8Array | string): string {
  return Buffer.from(input).toString("base64url");
}

function rawDataToUint8Array(data: RawData): Uint8Array {
  if (data instanceof Uint8Array) {
    return data;
  }
  if (Array.isArray(data)) {
    return Buffer.concat(data);
  }
  return new Uint8Array(data);
}

function collectRequestHeaders(rawHeaders: ReadonlyArray<string>): ReverseTunnelHeaders {
  const result: Array<readonly [string, string]> = [];
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    const name = rawHeaders[i]!;
    const value = rawHeaders[i + 1]!;
    const lower = name.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower)) {
      continue;
    }
    if (
      lower === "host" ||
      lower.startsWith("x-forwarded-") ||
      lower === "x-t3-tunnel-prefix-auth"
    ) {
      continue;
    }
    result.push([lower, value]);
  }
  return result;
}

function writeRawHttpError(
  socket: NodeStream.Duplex,
  status: number,
  reason: string,
  extraHeaders: Readonly<Record<string, string>> = {},
): void {
  if (socket.destroyed || !socket.writable) {
    return;
  }
  const headerLines = Object.entries(extraHeaders)
    .map(([key, value]) => `${key}: ${value}\r\n`)
    .join("");
  socket.write(
    `HTTP/1.1 ${status} ${reason}\r\n${headerLines}Content-Length: 0\r\nConnection: close\r\n\r\n`,
  );
  socket.destroy();
}

interface PendingHttpStream {
  readonly kind: "http";
  readonly req: NodeHttp.IncomingMessage;
  readonly res: NodeHttp.ServerResponse;
  headersSent: boolean;
  pausedByDownstream: boolean;
  uploadPausedByConnector: boolean;
  uploadPausedByBackpressure: boolean;
  headerTimer: ReturnType<typeof setTimeout>;
  drainTimer: ReturnType<typeof setInterval> | null;
  readonly resetHeaderTimer: () => void;
  readonly cleanupRequestListeners: () => void;
}

interface PendingWsStream {
  readonly kind: "ws";
  readonly req: NodeHttp.IncomingMessage;
  readonly socket: NodeStream.Duplex;
  readonly head: Buffer;
  readonly requestedProtocols: ReadonlyArray<string>;
  opened: boolean;
  clientWs: WebSocket | null;
  readonly openTimer: ReturnType<typeof setTimeout>;
}

type ActiveStream = PendingHttpStream | PendingWsStream;

interface LiveConnector {
  readonly claims: ReverseTunnelTokenClaims;
  readonly ws: WebSocket;
  readonly streams: Map<number, ActiveStream>;
  drainingHttpResponses: number;
  nextStreamId: number;
  missedPongs: number;
  readonly heartbeatTimer: ReturnType<typeof setInterval>;
}

export class ReverseTunnelHub {
  private readonly publicOrigin: string;
  private readonly publicWsOrigin: string;
  private readonly signingKey: Buffer;
  private readonly validateConnector:
    | ((claims: ReverseTunnelTokenClaims) => Promise<ReverseTunnelAuthValidation>)
    | undefined;
  private readonly heartbeatIntervalMs: number;
  private readonly responseHeaderTimeoutMs: number;
  private readonly wsOpenTimeoutMs: number;
  private readonly connectorWss = new WebSocketServer({
    noServer: true,
    maxPayload: REVERSE_TUNNEL_MAX_TRANSPORT_WS_PAYLOAD_BYTES,
  });
  private readonly clientWss = new WebSocketServer({
    noServer: true,
    maxPayload: REVERSE_TUNNEL_MAX_STREAM_WS_PAYLOAD_BYTES,
  });
  private readonly connectorsBySlug = new Map<string, LiveConnector>();
  private readonly connectorsByTunnelId = new Map<string, LiveConnector>();

  constructor(options: ReverseTunnelHubOptions) {
    this.publicOrigin = options.publicOrigin.replace(/\/+$/u, "");
    this.publicWsOrigin = this.publicOrigin.replace(/^http/u, "ws");
    this.signingKey = NodeCrypto.createHash("sha256").update(options.signingSecret).digest();
    this.validateConnector = options.validateConnector;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 20_000;
    this.responseHeaderTimeoutMs = options.responseHeaderTimeoutMs ?? 30_000;
    this.wsOpenTimeoutMs = options.wsOpenTimeoutMs ?? 15_000;
  }

  signConnectorToken(claims: Omit<ReverseTunnelTokenClaims, "v">): string {
    const payload = encodeBase64Url(JSON.stringify({ v: 1, ...claims }));
    const signature = NodeCrypto.createHmac("sha256", this.signingKey)
      .update(payload)
      .digest("base64url");
    return `${payload}.${signature}`;
  }

  verifyConnectorToken(token: string): ReverseTunnelTokenClaims | null {
    const trimmed = token.trim();
    const dotIndex = trimmed.indexOf(".");
    if (dotIndex <= 0 || dotIndex === trimmed.length - 1) {
      return null;
    }
    const payloadPart = trimmed.slice(0, dotIndex);
    const sigPart = trimmed.slice(dotIndex + 1);
    const expectedSig = NodeCrypto.createHmac("sha256", this.signingKey)
      .update(payloadPart)
      .digest();
    let providedSig: Buffer;
    try {
      providedSig = Buffer.from(sigPart, "base64url");
    } catch {
      return null;
    }
    if (
      providedSig.length !== expectedSig.length ||
      !NodeCrypto.timingSafeEqual(providedSig, expectedSig)
    ) {
      return null;
    }
    try {
      const parsed = JSON.parse(
        Buffer.from(payloadPart, "base64url").toString("utf8"),
      ) as Partial<ReverseTunnelTokenClaims>;
      if (
        parsed.v !== 1 ||
        typeof parsed.tunnelId !== "string" ||
        parsed.tunnelId.length === 0 ||
        typeof parsed.slug !== "string" ||
        parsed.slug.length === 0 ||
        typeof parsed.userId !== "string" ||
        parsed.userId.length === 0 ||
        typeof parsed.environmentId !== "string" ||
        parsed.environmentId.length === 0 ||
        typeof parsed.generation !== "number"
      ) {
        return null;
      }
      return parsed as ReverseTunnelTokenClaims;
    } catch {
      return null;
    }
  }

  hasActiveConnector(slug: string): boolean {
    const connector = this.connectorsBySlug.get(slug);
    return connector !== undefined && connector.ws.readyState === WebSocket.OPEN;
  }

  hasActiveTunnel(tunnelId: string): boolean {
    const connector = this.connectorsByTunnelId.get(tunnelId);
    return connector !== undefined && connector.ws.readyState === WebSocket.OPEN;
  }

  disconnectTunnel(tunnelId: string, reason = "tunnel_revoked"): boolean {
    const connector = this.connectorsByTunnelId.get(tunnelId);
    if (!connector) {
      return false;
    }
    this.removeConnector(connector);
    try {
      connector.ws.close(4001, reason);
    } catch {
      connector.ws.terminate();
    }
    return true;
  }

  closeAll(): void {
    for (const connector of Array.from(this.connectorsByTunnelId.values())) {
      this.removeConnector(connector);
      try {
        connector.ws.close(1001, "relay_shutdown");
      } catch {
        connector.ws.terminate();
      }
    }
    this.connectorWss.close();
    this.clientWss.close();
  }

  async handleUpgrade(
    req: NodeHttp.IncomingMessage,
    socket: NodeStream.Duplex,
    head: Buffer,
  ): Promise<boolean> {
    attachSocketErrorGuard(socket);
    const rawUrl = req.url ?? "/";
    const pathname = rawUrl.split("?")[0] ?? "/";

    if (pathname === REVERSE_TUNNEL_CONNECT_PATH) {
      await this.handleConnectorUpgrade(req, socket, head);
      return true;
    }

    const extracted = extractTunnelSlugFromPath(rawUrl);
    if (!extracted) {
      return false;
    }
    this.handlePublicWebSocketUpgrade(
      req,
      socket,
      head,
      extracted.slug,
      extracted.forwardPath,
      extracted.publicPrefix,
    );
    return true;
  }

  handleHttpRequest(req: NodeHttp.IncomingMessage, res: NodeHttp.ServerResponse): boolean {
    const rawUrl = req.url ?? "/";
    const extracted = extractTunnelSlugFromPath(rawUrl, { allowWellKnownDiscovery: true });
    if (!extracted) {
      return false;
    }
    const connector = this.connectorsBySlug.get(extracted.slug);
    if (!connector || connector.ws.readyState !== WebSocket.OPEN) {
      res.writeHead(503, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        [REVERSE_TUNNEL_ERROR_HEADER]: "tunnel_down",
      });
      res.end(JSON.stringify({ error: "tunnel_down", message: "Environment tunnel is offline." }));
      return true;
    }

    const method = (req.method ?? "GET").toUpperCase();
    if (req.rawHeaders.length / 2 > MAX_INGRESS_HEADER_COUNT) {
      res.writeHead(431, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      });
      res.end(JSON.stringify({ error: "request_header_fields_too_large" }));
      return true;
    }
    const hasBody =
      req.headers["content-length"] !== undefined || req.headers["transfer-encoding"] !== undefined;
    if ((method === "GET" || method === "HEAD") && hasBody) {
      res.writeHead(400, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
      });
      res.end(JSON.stringify({ error: "bad_request", message: "Request body not allowed." }));
      return true;
    }

    let activeHttpCount = connector.drainingHttpResponses;
    for (const existing of connector.streams.values()) {
      if (existing.kind === "http") {
        activeHttpCount += 1;
      }
    }
    if (
      activeHttpCount >= MAX_CONCURRENT_HTTP_STREAMS_PER_TUNNEL ||
      connector.ws.bufferedAmount > WS_BACKPRESSURE_HARD_CAP_BYTES
    ) {
      res.writeHead(503, {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "no-store",
        [REVERSE_TUNNEL_ERROR_HEADER]: "tunnel_overloaded",
      });
      res.end(JSON.stringify({ error: "tunnel_overloaded" }));
      return true;
    }

    const streamId = this.allocateStreamId(connector);
    const startPayload: ReverseTunnelHttpReqStartPayload = {
      method,
      path: extracted.forwardPath,
      headers: collectRequestHeaders(req.rawHeaders),
      publicOrigin: this.publicOrigin,
      publicPrefix: extracted.publicPrefix,
      hasBody,
    };

    const clearDrainTimer = () => {
      if (stream.drainTimer !== null) {
        clearInterval(stream.drainTimer);
        stream.drainTimer = null;
      }
    };

    const onReqData = (chunk: Buffer | Uint8Array) => {
      if (connector.ws.readyState !== WebSocket.OPEN || !connector.streams.has(streamId)) {
        return;
      }
      if (connector.ws.bufferedAmount > WS_BACKPRESSURE_HARD_CAP_BYTES) {
        connector.streams.delete(streamId);
        clearTimeout(stream.headerTimer);
        clearDrainTimer();
        stream.cleanupRequestListeners();
        connector.ws.send(encodeReverseTunnelFrame(ReverseTunnelFrameType.StreamAbort, streamId));
        if (!stream.headersSent && !res.headersSent) {
          res.writeHead(503, {
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store",
            [REVERSE_TUNNEL_ERROR_HEADER]: "tunnel_overloaded",
          });
          res.end(JSON.stringify({ error: "tunnel_overloaded" }));
        } else if (!res.writableEnded) {
          res.destroy();
        }
        return;
      }
      connector.ws.send(
        encodeReverseTunnelFrame(ReverseTunnelFrameType.HttpReqData, streamId, chunk),
      );
      stream.resetHeaderTimer();
      if (
        connector.ws.bufferedAmount > WS_BACKPRESSURE_HIGH_WATER_BYTES &&
        !stream.uploadPausedByBackpressure
      ) {
        stream.uploadPausedByBackpressure = true;
        req.pause();
        if (stream.drainTimer === null) {
          stream.drainTimer = setInterval(() => {
            if (
              connector.ws.readyState !== WebSocket.OPEN ||
              !connector.streams.has(streamId) ||
              req.destroyed
            ) {
              clearDrainTimer();
              return;
            }
            if (connector.ws.bufferedAmount <= WS_BACKPRESSURE_HIGH_WATER_BYTES / 2) {
              clearDrainTimer();
              stream.uploadPausedByBackpressure = false;
              stream.resetHeaderTimer();
              if (!stream.uploadPausedByConnector) {
                req.resume();
              }
            }
          }, BACKPRESSURE_DRAIN_POLL_MS);
          stream.drainTimer.unref();
        }
      }
    };
    const onReqEnd = () => {
      clearDrainTimer();
      stream.resetHeaderTimer();
      if (connector.ws.readyState === WebSocket.OPEN && connector.streams.has(streamId)) {
        connector.ws.send(encodeReverseTunnelFrame(ReverseTunnelFrameType.HttpReqEnd, streamId));
      }
    };
    const onReqAborted = () => {
      if (connector.streams.delete(streamId)) {
        clearTimeout(stream.headerTimer);
        clearDrainTimer();
        if (connector.ws.readyState === WebSocket.OPEN) {
          connector.ws.send(encodeReverseTunnelFrame(ReverseTunnelFrameType.StreamAbort, streamId));
        }
      }
    };
    const onResClose = () => {
      if (!res.writableEnded && connector.streams.delete(streamId)) {
        clearTimeout(stream.headerTimer);
        clearDrainTimer();
        if (connector.ws.readyState === WebSocket.OPEN) {
          connector.ws.send(encodeReverseTunnelFrame(ReverseTunnelFrameType.StreamAbort, streamId));
        }
      }
    };

    const onHeaderTimeout = () => {
      if (!connector.streams.delete(streamId)) {
        return;
      }
      clearDrainTimer();
      stream.cleanupRequestListeners();
      if (connector.ws.readyState === WebSocket.OPEN) {
        connector.ws.send(encodeReverseTunnelFrame(ReverseTunnelFrameType.StreamAbort, streamId));
      }
      if (!stream.headersSent && !res.headersSent) {
        res.writeHead(504, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
        });
        res.end(JSON.stringify({ error: "gateway_timeout" }));
      } else if (!res.writableEnded) {
        res.destroy();
      }
    };
    const armHeaderTimer = () => setTimeout(onHeaderTimeout, this.responseHeaderTimeoutMs);

    const stream: PendingHttpStream = {
      kind: "http",
      req,
      res,
      headersSent: false,
      pausedByDownstream: false,
      uploadPausedByConnector: false,
      uploadPausedByBackpressure: false,
      headerTimer: armHeaderTimer(),
      drainTimer: null,
      resetHeaderTimer: () => {
        if (!stream.headersSent && connector.streams.has(streamId)) {
          clearTimeout(stream.headerTimer);
          stream.headerTimer = armHeaderTimer();
        }
      },
      cleanupRequestListeners: () => {
        clearDrainTimer();
        req.off("data", onReqData);
        req.off("end", onReqEnd);
        req.off("aborted", onReqAborted);
        res.off("close", onResClose);
      },
    };

    connector.streams.set(streamId, stream);
    req.on("data", onReqData);
    req.on("end", onReqEnd);
    req.on("aborted", onReqAborted);
    res.on("close", onResClose);

    connector.ws.send(
      encodeReverseTunnelJsonFrame(ReverseTunnelFrameType.HttpReqStart, streamId, startPayload),
    );
    return true;
  }

  private async handleConnectorUpgrade(
    req: NodeHttp.IncomingMessage,
    socket: NodeStream.Duplex,
    head: Buffer,
  ): Promise<void> {
    const authHeader = req.headers.authorization;
    const bearerMatch =
      typeof authHeader === "string" ? /^Bearer\s+(.+)$/iu.exec(authHeader) : null;
    const token = bearerMatch?.[1]?.trim();
    if (!token) {
      writeRawHttpError(socket, 401, "Unauthorized");
      return;
    }

    const claims = this.verifyConnectorToken(token);
    if (!claims) {
      writeRawHttpError(socket, 401, "Unauthorized");
      return;
    }

    if (this.validateConnector) {
      try {
        const validation = await this.validateConnector(claims);
        if (!validation.ok) {
          writeRawHttpError(socket, 403, "Forbidden");
          return;
        }
      } catch {
        writeRawHttpError(socket, 503, "Service Unavailable");
        return;
      }
    }

    this.connectorWss.handleUpgrade(req, socket, head, (ws) => {
      this.attachConnector(claims, ws);
    });
  }

  private attachConnector(claims: ReverseTunnelTokenClaims, ws: WebSocket): void {
    // Replace any superseded connection for the same slug or tunnelId.
    const previousBySlug = this.connectorsBySlug.get(claims.slug);
    if (previousBySlug) {
      this.removeConnector(previousBySlug);
      try {
        previousBySlug.ws.close(4000, "replaced_by_new_connector");
      } catch {
        previousBySlug.ws.terminate();
      }
    }
    const previousById = this.connectorsByTunnelId.get(claims.tunnelId);
    if (previousById && previousById !== previousBySlug) {
      this.removeConnector(previousById);
      try {
        previousById.ws.close(4000, "replaced_by_new_connector");
      } catch {
        previousById.ws.terminate();
      }
    }

    const connector: LiveConnector = {
      claims,
      ws,
      streams: new Map(),
      drainingHttpResponses: 0,
      nextStreamId: 1,
      missedPongs: 0,
      heartbeatTimer: setInterval(() => {
        if (ws.readyState !== WebSocket.OPEN) {
          return;
        }
        if (connector.missedPongs >= 2) {
          ws.terminate();
          return;
        }
        connector.missedPongs += 1;
        try {
          ws.ping();
        } catch {
          ws.terminate();
        }
      }, this.heartbeatIntervalMs),
    };

    this.connectorsBySlug.set(claims.slug, connector);
    this.connectorsByTunnelId.set(claims.tunnelId, connector);

    ws.on("pong", () => {
      connector.missedPongs = 0;
    });

    ws.on("message", (data, isBinary) => {
      if (!isBinary) {
        return;
      }
      const frame = decodeReverseTunnelFrame(rawDataToUint8Array(data));
      if (!frame) {
        return;
      }
      try {
        this.handleConnectorFrame(connector, frame.type, frame.streamId, frame.payload);
      } catch {
        this.failConnectorStream(connector, frame.streamId, 502, "protocol_error");
      }
    });

    ws.on("close", () => {
      this.removeConnector(connector);
    });

    ws.on("error", () => {
      this.removeConnector(connector);
    });

    const publicPrefix = `/t/${claims.slug}`;
    const readyPayload: ReverseTunnelReadyPayload = {
      tunnelId: claims.tunnelId,
      publicHttpBaseUrl: `${this.publicOrigin}${publicPrefix}/`,
      publicWsBaseUrl: `${this.publicWsOrigin}${publicPrefix}/ws`,
      publicOrigin: this.publicOrigin,
      publicPrefix,
    };
    ws.send(encodeReverseTunnelJsonFrame(ReverseTunnelFrameType.TunnelReady, 0, readyPayload));
  }

  private removeConnector(connector: LiveConnector): void {
    clearInterval(connector.heartbeatTimer);
    if (this.connectorsBySlug.get(connector.claims.slug) === connector) {
      this.connectorsBySlug.delete(connector.claims.slug);
    }
    if (this.connectorsByTunnelId.get(connector.claims.tunnelId) === connector) {
      this.connectorsByTunnelId.delete(connector.claims.tunnelId);
    }
    for (const [streamId, stream] of connector.streams) {
      connector.streams.delete(streamId);
      if (stream.kind === "http") {
        clearTimeout(stream.headerTimer);
        stream.cleanupRequestListeners();
        if (!stream.headersSent && !stream.res.headersSent) {
          stream.res.writeHead(503, {
            "content-type": "application/json; charset=utf-8",
            "cache-control": "no-store",
            [REVERSE_TUNNEL_ERROR_HEADER]: "tunnel_down",
          });
          stream.res.end(JSON.stringify({ error: "tunnel_down" }));
        } else if (!stream.res.writableEnded) {
          stream.res.destroy();
        }
      } else {
        clearTimeout(stream.openTimer);
        if (stream.clientWs && stream.clientWs.readyState === WebSocket.OPEN) {
          safeCloseWebSocket(stream.clientWs, 1011, "tunnel_disconnected");
        } else if (!stream.opened) {
          writeRawHttpError(stream.socket, 503, "Service Unavailable", {
            [REVERSE_TUNNEL_ERROR_HEADER]: "tunnel_down",
          });
        }
      }
    }
  }

  private allocateStreamId(connector: LiveConnector): number {
    let id = connector.nextStreamId;
    connector.nextStreamId = id >= 0xffff_fffe ? 1 : id + 1;
    while (connector.streams.has(id) || id === 0) {
      id = id >= 0xffff_fffe ? 1 : id + 1;
    }
    return id;
  }

  private failConnectorStream(
    connector: LiveConnector,
    streamId: number,
    status: number,
    reason: string,
  ): void {
    const stream = connector.streams.get(streamId);
    if (!stream) {
      return;
    }
    connector.streams.delete(streamId);
    if (connector.ws.readyState === WebSocket.OPEN) {
      try {
        connector.ws.send(encodeReverseTunnelFrame(ReverseTunnelFrameType.StreamAbort, streamId));
      } catch {
        // Ignore send errors while tearing down an invalid stream.
      }
    }
    if (stream.kind === "http") {
      clearTimeout(stream.headerTimer);
      stream.cleanupRequestListeners();
      if (!stream.headersSent && !stream.res.headersSent) {
        stream.res.writeHead(status, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
          [REVERSE_TUNNEL_ERROR_HEADER]: "upstream_error",
        });
        stream.res.end(JSON.stringify({ error: reason }));
      } else if (!stream.res.writableEnded) {
        stream.res.destroy();
      }
    } else {
      clearTimeout(stream.openTimer);
      if (stream.clientWs && stream.clientWs.readyState === WebSocket.OPEN) {
        safeCloseWebSocket(stream.clientWs, 1011, reason);
      } else if (!stream.opened) {
        writeRawHttpError(stream.socket, status, "Bad Gateway");
      }
    }
  }

  private handlePublicWebSocketUpgrade(
    req: NodeHttp.IncomingMessage,
    socket: NodeStream.Duplex,
    head: Buffer,
    slug: string,
    forwardPath: string,
    publicPrefix: string,
  ): void {
    attachSocketErrorGuard(socket);
    const connector = this.connectorsBySlug.get(slug);
    if (!connector || connector.ws.readyState !== WebSocket.OPEN) {
      writeRawHttpError(socket, 503, "Service Unavailable", {
        [REVERSE_TUNNEL_ERROR_HEADER]: "tunnel_down",
      });
      return;
    }

    const protocolHeader = req.headers["sec-websocket-protocol"];
    const protocols = parseValidWsSubprotocols(
      Array.isArray(protocolHeader) ? protocolHeader.join(",") : protocolHeader,
    );
    if (protocols === null) {
      writeRawHttpError(socket, 400, "Bad Request");
      return;
    }

    let activeWsCount = 0;
    for (const existing of connector.streams.values()) {
      if (existing.kind === "ws") {
        activeWsCount += 1;
      }
    }
    if (
      activeWsCount >= MAX_CONCURRENT_WS_STREAMS_PER_TUNNEL ||
      connector.ws.bufferedAmount > WS_BACKPRESSURE_HARD_CAP_BYTES
    ) {
      writeRawHttpError(socket, 503, "Service Unavailable", {
        [REVERSE_TUNNEL_ERROR_HEADER]: "tunnel_overloaded",
      });
      return;
    }

    const streamId = this.allocateStreamId(connector);

    const openTimer = setTimeout(() => {
      const pending = connector.streams.get(streamId);
      if (!pending || pending.kind !== "ws" || pending.opened) {
        return;
      }
      connector.streams.delete(streamId);
      if (connector.ws.readyState === WebSocket.OPEN) {
        connector.ws.send(encodeReverseTunnelFrame(ReverseTunnelFrameType.StreamAbort, streamId));
      }
      writeRawHttpError(socket, 504, "Gateway Timeout");
    }, this.wsOpenTimeoutMs);

    const stream: PendingWsStream = {
      kind: "ws",
      req,
      socket,
      head,
      requestedProtocols: protocols,
      opened: false,
      clientWs: null,
      openTimer,
    };
    connector.streams.set(streamId, stream);

    socket.once("close", () => {
      if (!stream.opened && connector.streams.delete(streamId)) {
        clearTimeout(stream.openTimer);
        if (connector.ws.readyState === WebSocket.OPEN) {
          connector.ws.send(encodeReverseTunnelFrame(ReverseTunnelFrameType.StreamAbort, streamId));
        }
      }
    });

    const openPayload: ReverseTunnelWsOpenPayload = {
      path: forwardPath,
      headers: collectRequestHeaders(req.rawHeaders),
      ...(protocols.length > 0 ? { protocols } : {}),
      publicOrigin: this.publicOrigin,
      publicPrefix,
    };
    connector.ws.send(
      encodeReverseTunnelJsonFrame(ReverseTunnelFrameType.WsOpen, streamId, openPayload),
    );
  }

  private handleConnectorFrame(
    connector: LiveConnector,
    type: number,
    streamId: number,
    payload: Uint8Array,
  ): void {
    const stream = connector.streams.get(streamId);
    if (!stream) {
      return;
    }

    if (stream.kind === "http") {
      switch (type) {
        case ReverseTunnelFrameType.HttpResStart: {
          clearTimeout(stream.headerTimer);
          if (payload.byteLength > MAX_CONTROL_FRAME_BYTES) {
            this.failConnectorStream(connector, streamId, 502, "control_frame_too_large");
            return;
          }
          const meta = decodeReverseTunnelJsonPayload<ReverseTunnelHttpResStartPayload>(payload);
          if (
            !meta ||
            typeof meta !== "object" ||
            typeof meta.status !== "number" ||
            !Number.isInteger(meta.status) ||
            meta.status < 200 ||
            meta.status > 599 ||
            !Array.isArray(meta.headers) ||
            (meta.statusMessage !== undefined && !isValidHttpHeaderValue(meta.statusMessage))
          ) {
            this.failConnectorStream(connector, streamId, 502, "invalid_response_frame");
            return;
          }
          const safeStatusMessage =
            meta.statusMessage !== undefined
              ? meta.statusMessage.slice(0, MAX_STATUS_MESSAGE_CHARS)
              : undefined;
          if (stream.headersSent || stream.res.headersSent) {
            return;
          }
          if (meta.headers.length > MAX_RESPONSE_HEADER_COUNT) {
            this.failConnectorStream(connector, streamId, 502, "too_many_response_headers");
            return;
          }
          const groupedHeaders = new Map<string, Array<string>>();
          let totalHeaderBytes = 0;
          for (const entry of meta.headers) {
            if (!Array.isArray(entry) || entry.length !== 2) {
              this.failConnectorStream(connector, streamId, 502, "invalid_response_headers");
              return;
            }
            const [name, value] = entry;
            if (!isValidHttpToken(name) || !isValidHttpHeaderValue(value)) {
              this.failConnectorStream(connector, streamId, 502, "invalid_response_headers");
              return;
            }
            totalHeaderBytes += name.length + value.length;
            if (totalHeaderBytes > MAX_RESPONSE_HEADER_BYTES) {
              this.failConnectorStream(connector, streamId, 502, "response_headers_too_large");
              return;
            }
            const lower = name.toLowerCase();
            if (HOP_BY_HOP_HEADERS.has(lower) || !isAllowedTenantResponseHeader(lower)) {
              continue;
            }
            const existing = groupedHeaders.get(lower);
            if (existing === undefined) {
              groupedHeaders.set(lower, [value]);
            } else {
              existing.push(value);
            }
          }
          stream.headersSent = true;
          for (const [lower, values] of groupedHeaders) {
            stream.res.setHeader(lower, values.length === 1 ? values[0]! : values);
          }
          // Enforce tenant isolation on the shared relay browser origin.
          stream.res.setHeader("content-security-policy", "sandbox; default-src 'none'");
          stream.res.setHeader("x-content-type-options", "nosniff");
          stream.res.setHeader("referrer-policy", "no-referrer");
          stream.res.writeHead(meta.status, safeStatusMessage);
          return;
        }
        case ReverseTunnelFrameType.HttpResData: {
          if (stream.headersSent && !stream.res.writableEnded) {
            if (
              stream.res.writableLength + payload.byteLength >
              HTTP_RESPONSE_BUFFER_HARD_CAP_BYTES
            ) {
              this.failConnectorStream(connector, streamId, 503, "backpressure_exceeded");
              return;
            }
            const canContinue = stream.res.write(payload);
            if (!canContinue && !stream.pausedByDownstream) {
              stream.pausedByDownstream = true;
              if (connector.ws.readyState === WebSocket.OPEN) {
                connector.ws.send(
                  encodeReverseTunnelFrame(ReverseTunnelFrameType.StreamPause, streamId),
                );
              }
              stream.res.once("drain", () => {
                if (connector.streams.get(streamId) !== stream) {
                  return;
                }
                stream.pausedByDownstream = false;
                if (connector.ws.readyState === WebSocket.OPEN) {
                  connector.ws.send(
                    encodeReverseTunnelFrame(ReverseTunnelFrameType.StreamResume, streamId),
                  );
                }
              });
            }
          }
          return;
        }
        case ReverseTunnelFrameType.StreamPause: {
          stream.uploadPausedByConnector = true;
          if (!stream.req.destroyed) {
            stream.req.pause();
          }
          return;
        }
        case ReverseTunnelFrameType.StreamResume: {
          stream.uploadPausedByConnector = false;
          stream.resetHeaderTimer();
          if (!stream.req.destroyed && !stream.uploadPausedByBackpressure) {
            stream.req.resume();
          }
          return;
        }
        case ReverseTunnelFrameType.HttpResEnd: {
          clearTimeout(stream.headerTimer);
          connector.streams.delete(streamId);
          stream.cleanupRequestListeners();
          if (!stream.res.writableEnded) {
            // Keep the HTTP concurrency slot accounted for until the buffered response
            // actually flushes or closes so slow clients cannot accumulate unbounded buffers.
            connector.drainingHttpResponses += 1;
            let released = false;
            const drainTimeout = setTimeout(() => {
              if (!released && !stream.res.writableFinished) {
                stream.res.destroy();
              }
            }, this.responseHeaderTimeoutMs);
            drainTimeout.unref();
            const releaseDrainSlot = () => {
              if (released) return;
              released = true;
              clearTimeout(drainTimeout);
              connector.drainingHttpResponses = Math.max(0, connector.drainingHttpResponses - 1);
            };
            stream.res.once("finish", releaseDrainSlot);
            stream.res.once("close", releaseDrainSlot);
            stream.res.end();
          }
          return;
        }
        case ReverseTunnelFrameType.StreamError: {
          clearTimeout(stream.headerTimer);
          connector.streams.delete(streamId);
          stream.cleanupRequestListeners();
          const err =
            payload.byteLength <= MAX_CONTROL_FRAME_BYTES
              ? decodeReverseTunnelJsonPayload<ReverseTunnelStreamErrorPayload>(payload)
              : null;
          if (!stream.headersSent && !stream.res.headersSent) {
            const rawStatus = err?.status;
            const status =
              typeof rawStatus === "number" &&
              Number.isInteger(rawStatus) &&
              rawStatus >= 400 &&
              rawStatus <= 599
                ? rawStatus
                : 502;
            const tunnelErrHeader =
              err?.code === "origin_unreachable" ? "origin_unreachable" : "upstream_error";
            stream.res.writeHead(status, {
              "content-type": "application/json; charset=utf-8",
              "cache-control": "no-store",
              [REVERSE_TUNNEL_ERROR_HEADER]: tunnelErrHeader,
            });
            stream.res.end(
              JSON.stringify({
                error: tunnelErrHeader,
                message:
                  typeof err?.message === "string"
                    ? err.message.slice(0, MAX_ERROR_MESSAGE_CHARS)
                    : "Local environment origin failed.",
              }),
            );
          } else if (!stream.res.writableEnded) {
            stream.res.destroy();
          }
          return;
        }
        default:
          return;
      }
    }

    // WebSocket stream
    switch (type) {
      case ReverseTunnelFrameType.WsOpened: {
        if (stream.opened) {
          return;
        }
        clearTimeout(stream.openTimer);
        if (payload.byteLength > MAX_CONTROL_FRAME_BYTES) {
          this.failConnectorStream(connector, streamId, 502, "control_frame_too_large");
          return;
        }
        const meta = decodeReverseTunnelJsonPayload<ReverseTunnelWsOpenedPayload>(payload);
        if (meta?.protocol !== undefined) {
          if (
            !isValidHttpToken(meta.protocol) ||
            !stream.requestedProtocols.includes(meta.protocol)
          ) {
            this.failConnectorStream(connector, streamId, 502, "invalid_ws_protocol");
            return;
          }
          stream.req.headers["sec-websocket-protocol"] = meta.protocol;
        }
        stream.opened = true;
        this.clientWss.handleUpgrade(stream.req, stream.socket, stream.head, (clientWs) => {
          stream.clientWs = clientWs;
          clientWs.on("message", (data, isBinary) => {
            if (connector.ws.readyState !== WebSocket.OPEN) {
              return;
            }
            if (connector.ws.bufferedAmount > WS_BACKPRESSURE_HARD_CAP_BYTES) {
              this.failConnectorStream(connector, streamId, 503, "backpressure_exceeded");
              return;
            }
            const bytes = rawDataToUint8Array(data);
            connector.ws.send(
              encodeReverseTunnelFrame(
                isBinary ? ReverseTunnelFrameType.WsBinary : ReverseTunnelFrameType.WsText,
                streamId,
                bytes,
              ),
            );
          });
          clientWs.on("close", (code, reasonBuf) => {
            if (connector.streams.delete(streamId) && connector.ws.readyState === WebSocket.OPEN) {
              const closePayload: ReverseTunnelWsClosePayload = {
                code: sanitizeWsCloseCode(code),
                reason: truncateWsCloseReason(reasonBuf.toString("utf8")),
              };
              connector.ws.send(
                encodeReverseTunnelJsonFrame(
                  ReverseTunnelFrameType.WsClose,
                  streamId,
                  closePayload,
                ),
              );
            }
          });
          clientWs.on("error", () => {
            if (connector.streams.delete(streamId) && connector.ws.readyState === WebSocket.OPEN) {
              connector.ws.send(
                encodeReverseTunnelFrame(ReverseTunnelFrameType.StreamAbort, streamId),
              );
            }
          });
        });
        return;
      }
      case ReverseTunnelFrameType.WsText: {
        if (stream.clientWs && stream.clientWs.readyState === WebSocket.OPEN) {
          if (stream.clientWs.bufferedAmount > WS_BACKPRESSURE_HARD_CAP_BYTES) {
            this.failConnectorStream(connector, streamId, 503, "backpressure_exceeded");
            return;
          }
          stream.clientWs.send(Buffer.from(payload).toString("utf8"), { binary: false });
        }
        return;
      }
      case ReverseTunnelFrameType.WsBinary: {
        if (stream.clientWs && stream.clientWs.readyState === WebSocket.OPEN) {
          if (stream.clientWs.bufferedAmount > WS_BACKPRESSURE_HARD_CAP_BYTES) {
            this.failConnectorStream(connector, streamId, 503, "backpressure_exceeded");
            return;
          }
          stream.clientWs.send(payload, { binary: true });
        }
        return;
      }
      case ReverseTunnelFrameType.WsClose: {
        clearTimeout(stream.openTimer);
        connector.streams.delete(streamId);
        const closeInfo =
          payload.byteLength <= MAX_CONTROL_FRAME_BYTES
            ? decodeReverseTunnelJsonPayload<ReverseTunnelWsClosePayload>(payload)
            : null;
        if (stream.clientWs && stream.clientWs.readyState === WebSocket.OPEN) {
          safeCloseWebSocket(stream.clientWs, closeInfo?.code, closeInfo?.reason ?? "");
        } else if (!stream.opened) {
          writeRawHttpError(stream.socket, 502, "Bad Gateway");
        }
        return;
      }
      case ReverseTunnelFrameType.StreamError: {
        clearTimeout(stream.openTimer);
        connector.streams.delete(streamId);
        const err =
          payload.byteLength <= MAX_CONTROL_FRAME_BYTES
            ? decodeReverseTunnelJsonPayload<ReverseTunnelStreamErrorPayload>(payload)
            : null;
        if (stream.clientWs && stream.clientWs.readyState === WebSocket.OPEN) {
          safeCloseWebSocket(stream.clientWs, 1011, err?.message ?? "origin_error");
        } else if (!stream.opened) {
          const rawStatus = err?.status;
          const status =
            typeof rawStatus === "number" &&
            Number.isInteger(rawStatus) &&
            rawStatus >= 400 &&
            rawStatus <= 599
              ? rawStatus
              : 502;
          const reason =
            status === 400
              ? "Bad Request"
              : status === 401
                ? "Unauthorized"
                : status === 403
                  ? "Forbidden"
                  : status === 404
                    ? "Not Found"
                    : "Bad Gateway";
          writeRawHttpError(
            stream.socket,
            status,
            reason,
            err?.code === "origin_unreachable"
              ? { [REVERSE_TUNNEL_ERROR_HEADER]: "origin_unreachable" }
              : {},
          );
        }
        return;
      }
      default:
        return;
    }
  }
}
