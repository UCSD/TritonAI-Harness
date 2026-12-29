// @effect-diagnostics nodeBuiltinImport:off - Bridges multiplexed ws frames directly onto local Node HTTP/TCP sockets.
// @effect-diagnostics globalTimers:off - Schedules reconnect backoff and WebSocket keepalive timers inside the standalone connector loop.
// @effect-diagnostics globalDate:off - Tracks monotonic/wall-clock connection state timestamps in plain connector callbacks.
import * as NodeCrypto from "node:crypto";
import * as NodeHttp from "node:http";
import { WebSocket, type RawData } from "ws";
import {
  decodeReverseTunnelFrame,
  decodeReverseTunnelJsonPayload,
  encodeReverseTunnelFrame,
  encodeReverseTunnelJsonFrame,
  isValidHttpHeaderValue,
  isValidHttpToken,
  parseValidWsSubprotocols,
  REVERSE_TUNNEL_CONNECT_PATH,
  REVERSE_TUNNEL_MAX_STREAM_WS_PAYLOAD_BYTES,
  REVERSE_TUNNEL_MAX_TRANSPORT_WS_PAYLOAD_BYTES,
  REVERSE_TUNNEL_PREFIX_AUTH_HEADER,
  REVERSE_TUNNEL_PREFIX_HEADER,
  ReverseTunnelFrameType,
  sanitizeWsCloseCode,
  truncateWsCloseReason,
  validateReverseTunnelForwardPath,
  type ReverseTunnelHeaders,
  type ReverseTunnelHttpReqStartPayload,
  type ReverseTunnelHttpResStartPayload,
  type ReverseTunnelReadyPayload,
  type ReverseTunnelStreamErrorPayload,
  type ReverseTunnelWsClosePayload,
  type ReverseTunnelWsOpenedPayload,
  type ReverseTunnelWsOpenPayload,
} from "@t3tools/shared/reverseTunnelProtocol";
import { registerReverseTunnelPrefixAuth } from "../requestUrl.ts";

export interface ReverseTunnelConnectorFacts {
  readonly pid: number;
  readonly readyConnections: number;
  readonly hostname: string | null;
  readonly origin: string;
  readonly protocol: "t3_relay";
}

export interface ReverseTunnelConnectorOptions {
  readonly relayUrl: string;
  readonly connectorToken: string;
  readonly localOrigin: string;
  readonly tunnelId?: string | undefined;
  readonly tunnelName?: string | undefined;
  readonly onReady?: (ready: ReverseTunnelReadyPayload) => void;
  readonly onDisconnected?: (code?: number, reason?: string) => void;
  readonly onRejected?: (statusCode: number) => void;
}

export interface ReverseTunnelConnectorHandle {
  readonly inspect: () => ReverseTunnelConnectorFacts;
  readonly updateLocalOrigin: (localOrigin: string) => void;
  readonly stop: () => void;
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

const RECONNECT_INITIAL_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;
const STABLE_UPTIME_MS = 10_000;
const MAX_ACTIVE_HTTP_STREAMS = 128;
const MAX_ACTIVE_WS_STREAMS = 32;
const BACKPRESSURE_HIGH_WATER_BYTES = 4 * 1024 * 1024;
const BACKPRESSURE_HARD_CAP_BYTES = 16 * 1024 * 1024;
const LOCAL_REQUEST_BUFFER_HARD_CAP_BYTES = 8 * 1024 * 1024;
const BACKPRESSURE_DRAIN_POLL_MS = 25;

const PROCESS_PREFIX_AUTH_SECRET = NodeCrypto.randomBytes(32).toString("base64url");
registerReverseTunnelPrefixAuth(PROCESS_PREFIX_AUTH_SECRET);

function resolvePinnedLocalTarget(
  localOrigin: string,
  rawPath: unknown,
): {
  readonly hostname: string;
  readonly port: number;
  readonly path: string;
  readonly wsUrl: string;
} | null {
  const safePath = validateReverseTunnelForwardPath(rawPath);
  if (!safePath) {
    return null;
  }
  let base: URL;
  let resolved: URL;
  try {
    base = new URL(localOrigin);
    resolved = new URL(safePath, base);
  } catch {
    return null;
  }
  if (resolved.origin !== base.origin) {
    return null;
  }
  const port = base.port ? Number(base.port) : base.protocol === "https:" ? 443 : 80;
  const path = `${resolved.pathname}${resolved.search}`;
  const wsBase = new URL(base.origin);
  wsBase.protocol = base.protocol === "https:" ? "wss:" : "ws:";
  return {
    hostname: base.hostname,
    port,
    path,
    wsUrl: `${wsBase.origin}${path}`,
  };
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

function toNodeHeaders(
  headers: ReverseTunnelHeaders,
  publicOrigin: string,
  publicPrefix: string,
): Record<string, string | Array<string>> {
  const result: Record<string, string | Array<string>> = {};
  if (Array.isArray(headers)) {
    for (const entry of headers) {
      if (!Array.isArray(entry) || entry.length !== 2) {
        continue;
      }
      const [name, value] = entry;
      if (!isValidHttpToken(name) || !isValidHttpHeaderValue(value)) {
        continue;
      }
      const lower = name.toLowerCase();
      if (
        HOP_BY_HOP_HEADERS.has(lower) ||
        lower === "host" ||
        lower === "sec-websocket-key" ||
        lower === "sec-websocket-version" ||
        lower === "sec-websocket-extensions" ||
        lower === "sec-websocket-accept" ||
        lower === REVERSE_TUNNEL_PREFIX_HEADER ||
        lower === REVERSE_TUNNEL_PREFIX_AUTH_HEADER
      ) {
        continue;
      }
      const existing = result[lower];
      if (existing === undefined) {
        result[lower] = value;
      } else if (Array.isArray(existing)) {
        existing.push(value);
      } else {
        result[lower] = [existing, value];
      }
    }
  }
  const publicUrl = new URL(publicOrigin);
  result.host = publicUrl.host;
  result["x-forwarded-host"] = publicUrl.host;
  result["x-forwarded-proto"] = publicUrl.protocol === "http:" ? "http" : "https";
  result[REVERSE_TUNNEL_PREFIX_HEADER] = publicPrefix;
  result[REVERSE_TUNNEL_PREFIX_AUTH_HEADER] = PROCESS_PREFIX_AUTH_SECRET;
  return result;
}

function collectResponseHeaders(rawHeaders: ReadonlyArray<string>): ReverseTunnelHeaders {
  const result: Array<readonly [string, string]> = [];
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    const name = rawHeaders[i]!;
    const value = rawHeaders[i + 1]!;
    if (HOP_BY_HOP_HEADERS.has(name.toLowerCase())) {
      continue;
    }
    result.push([name.toLowerCase(), value]);
  }
  return result;
}

function toWebSocketRelayUrl(relayUrl: string): string {
  const url = new URL(relayUrl);
  url.protocol = url.protocol === "http:" ? "ws:" : "wss:";
  url.pathname = REVERSE_TUNNEL_CONNECT_PATH;
  url.search = "";
  url.hash = "";
  return url.toString();
}

export function createReverseTunnelConnector(
  options: ReverseTunnelConnectorOptions,
): ReverseTunnelConnectorHandle {
  let stopped = false;
  let localOrigin = options.localOrigin;
  let ws: WebSocket | null = null;
  let connectionGeneration = 0;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnectDelayMs = RECONNECT_INITIAL_MS;
  let connectedAtMs = 0;
  let readyConnections = 0;
  let advertisedHostname: string | null = null;

  interface ActiveHttpEntry {
    readonly connGen: number;
    readonly req: NodeHttp.ClientRequest;
    res: NodeHttp.IncomingMessage | null;
    readonly method: string;
    readonly allowBody: boolean;
    pausedByRemote: boolean;
    pausedByBackpressure: boolean;
    uploadPaused: boolean;
    drainTimer: ReturnType<typeof setInterval> | null;
  }

  interface ActiveWsEntry {
    readonly connGen: number;
    readonly ws: WebSocket;
  }

  const activeHttpRequests = new Map<number, ActiveHttpEntry>();
  const activeWsStreams = new Map<number, ActiveWsEntry>();

  const cleanupStreams = () => {
    for (const entry of activeHttpRequests.values()) {
      if (entry.drainTimer !== null) {
        clearInterval(entry.drainTimer);
      }
      entry.res?.destroy();
      entry.req.destroy();
    }
    activeHttpRequests.clear();
    for (const entry of activeWsStreams.values()) {
      try {
        entry.ws.close(1001, "tunnel_closed");
      } catch {
        entry.ws.terminate();
      }
    }
    activeWsStreams.clear();
  };

  const cleanupHttpStream = (streamId: number, expectedEntry?: ActiveHttpEntry) => {
    const entry = activeHttpRequests.get(streamId);
    if (!entry || (expectedEntry !== undefined && entry !== expectedEntry)) {
      return;
    }
    activeHttpRequests.delete(streamId);
    if (entry.drainTimer !== null) {
      clearInterval(entry.drainTimer);
      entry.drainTimer = null;
    }
  };

  const sendFrameForGeneration = (connGen: number, frame: Uint8Array): boolean => {
    if (connGen === connectionGeneration && ws && ws.readyState === WebSocket.OPEN) {
      try {
        ws.send(frame);
        return true;
      } catch {
        return false;
      }
    }
    return false;
  };

  const handleHttpReqStart = (
    connGen: number,
    streamId: number,
    payload: ReverseTunnelHttpReqStartPayload,
  ) => {
    if (activeHttpRequests.size >= MAX_ACTIVE_HTTP_STREAMS) {
      sendFrameForGeneration(
        connGen,
        encodeReverseTunnelJsonFrame(ReverseTunnelFrameType.StreamError, streamId, {
          code: "upstream_error",
          message: "Too many concurrent tunnel HTTP requests.",
          status: 503,
        } satisfies ReverseTunnelStreamErrorPayload),
      );
      return;
    }
    const method = typeof payload.method === "string" ? payload.method.toUpperCase() : "";
    if (!isValidHttpToken(method)) {
      sendFrameForGeneration(
        connGen,
        encodeReverseTunnelJsonFrame(ReverseTunnelFrameType.StreamError, streamId, {
          code: "protocol_error",
          message: "Invalid HTTP method.",
          status: 400,
        } satisfies ReverseTunnelStreamErrorPayload),
      );
      return;
    }
    const target = resolvePinnedLocalTarget(localOrigin, payload.path);
    if (!target) {
      sendFrameForGeneration(
        connGen,
        encodeReverseTunnelJsonFrame(ReverseTunnelFrameType.StreamError, streamId, {
          code: "protocol_error",
          message: "Invalid request path.",
          status: 400,
        } satisfies ReverseTunnelStreamErrorPayload),
      );
      return;
    }

    const allowBody = method !== "GET" && method !== "HEAD" && payload.hasBody !== false;
    if ((method === "GET" || method === "HEAD") && payload.hasBody === true) {
      sendFrameForGeneration(
        connGen,
        encodeReverseTunnelJsonFrame(ReverseTunnelFrameType.StreamError, streamId, {
          code: "protocol_error",
          message: "Request body is not permitted for GET or HEAD.",
          status: 400,
        } satisfies ReverseTunnelStreamErrorPayload),
      );
      return;
    }

    let reqHeaders: Record<string, string | Array<string>>;
    try {
      reqHeaders = toNodeHeaders(payload.headers, payload.publicOrigin, payload.publicPrefix);
    } catch {
      sendFrameForGeneration(
        connGen,
        encodeReverseTunnelJsonFrame(ReverseTunnelFrameType.StreamError, streamId, {
          code: "protocol_error",
          message: "Invalid request metadata.",
          status: 400,
        } satisfies ReverseTunnelStreamErrorPayload),
      );
      return;
    }

    // Explicitly enable chunked framing for body-bearing requests lacking Content-Length
    // (including DELETE and OPTIONS, where Node does not enable chunked encoding by default).
    if (allowBody && payload.hasBody === true && reqHeaders["content-length"] === undefined) {
      reqHeaders["transfer-encoding"] = "chunked";
    }

    let entryRef: ActiveHttpEntry;
    const localReq = NodeHttp.request(
      {
        hostname: target.hostname,
        port: target.port,
        path: target.path,
        method,
        headers: reqHeaders,
      },
      (localRes) => {
        if (activeHttpRequests.get(streamId) !== entryRef || connGen !== connectionGeneration) {
          localRes.destroy();
          return;
        }
        entryRef.res = localRes;
        const startMeta: ReverseTunnelHttpResStartPayload = {
          status: localRes.statusCode ?? 502,
          ...(localRes.statusMessage ? { statusMessage: localRes.statusMessage } : {}),
          headers: collectResponseHeaders(localRes.rawHeaders),
        };
        sendFrameForGeneration(
          connGen,
          encodeReverseTunnelJsonFrame(ReverseTunnelFrameType.HttpResStart, streamId, startMeta),
        );
        if (entryRef.pausedByRemote) {
          localRes.pause();
        }
        localRes.on("data", (chunk: Buffer | Uint8Array) => {
          if (
            activeHttpRequests.get(streamId) !== entryRef ||
            connGen !== connectionGeneration ||
            !ws ||
            ws.readyState !== WebSocket.OPEN
          ) {
            localRes.destroy();
            return;
          }
          if (ws.bufferedAmount > BACKPRESSURE_HARD_CAP_BYTES) {
            cleanupHttpStream(streamId, entryRef);
            localRes.destroy();
            sendFrameForGeneration(
              connGen,
              encodeReverseTunnelJsonFrame(ReverseTunnelFrameType.StreamError, streamId, {
                code: "upstream_error",
                message: "Tunnel backpressure limit exceeded.",
                status: 503,
              } satisfies ReverseTunnelStreamErrorPayload),
            );
            return;
          }
          sendFrameForGeneration(
            connGen,
            encodeReverseTunnelFrame(ReverseTunnelFrameType.HttpResData, streamId, chunk),
          );
          if (ws.bufferedAmount > BACKPRESSURE_HIGH_WATER_BYTES && !entryRef.pausedByBackpressure) {
            entryRef.pausedByBackpressure = true;
            localRes.pause();
            if (entryRef.drainTimer === null) {
              entryRef.drainTimer = setInterval(() => {
                if (
                  activeHttpRequests.get(streamId) !== entryRef ||
                  connGen !== connectionGeneration ||
                  !ws ||
                  ws.readyState !== WebSocket.OPEN ||
                  localRes.destroyed
                ) {
                  if (entryRef.drainTimer !== null) {
                    clearInterval(entryRef.drainTimer);
                    entryRef.drainTimer = null;
                  }
                  return;
                }
                if (ws.bufferedAmount <= BACKPRESSURE_HIGH_WATER_BYTES / 2) {
                  clearInterval(entryRef.drainTimer!);
                  entryRef.drainTimer = null;
                  entryRef.pausedByBackpressure = false;
                  if (!entryRef.pausedByRemote) {
                    localRes.resume();
                  }
                }
              }, BACKPRESSURE_DRAIN_POLL_MS);
              entryRef.drainTimer.unref();
            }
          }
        });
        localRes.on("end", () => {
          if (activeHttpRequests.get(streamId) !== entryRef) {
            return;
          }
          cleanupHttpStream(streamId, entryRef);
          sendFrameForGeneration(
            connGen,
            encodeReverseTunnelFrame(ReverseTunnelFrameType.HttpResEnd, streamId),
          );
        });
        localRes.on("error", (err) => {
          if (activeHttpRequests.get(streamId) !== entryRef) {
            return;
          }
          cleanupHttpStream(streamId, entryRef);
          sendFrameForGeneration(
            connGen,
            encodeReverseTunnelJsonFrame(ReverseTunnelFrameType.StreamError, streamId, {
              code: "upstream_error",
              message: err.message,
              status: 502,
            } satisfies ReverseTunnelStreamErrorPayload),
          );
        });
      },
    );

    entryRef = {
      connGen,
      req: localReq,
      res: null,
      method,
      allowBody,
      pausedByRemote: false,
      pausedByBackpressure: false,
      uploadPaused: false,
      drainTimer: null,
    };

    localReq.on("error", (err) => {
      if (activeHttpRequests.get(streamId) !== entryRef) {
        return;
      }
      cleanupHttpStream(streamId, entryRef);
      sendFrameForGeneration(
        connGen,
        encodeReverseTunnelJsonFrame(ReverseTunnelFrameType.StreamError, streamId, {
          code: "origin_unreachable",
          message: err.message,
          status: 502,
        } satisfies ReverseTunnelStreamErrorPayload),
      );
    });

    activeHttpRequests.set(streamId, entryRef);
  };

  const handleWsOpen = (connGen: number, streamId: number, payload: ReverseTunnelWsOpenPayload) => {
    if (activeWsStreams.size >= MAX_ACTIVE_WS_STREAMS) {
      sendFrameForGeneration(
        connGen,
        encodeReverseTunnelJsonFrame(ReverseTunnelFrameType.StreamError, streamId, {
          code: "upstream_error",
          message: "Too many concurrent tunnel WebSocket streams.",
          status: 503,
        } satisfies ReverseTunnelStreamErrorPayload),
      );
      return;
    }
    const target = resolvePinnedLocalTarget(localOrigin, payload.path);
    if (!target) {
      sendFrameForGeneration(
        connGen,
        encodeReverseTunnelJsonFrame(ReverseTunnelFrameType.StreamError, streamId, {
          code: "protocol_error",
          message: "Invalid WebSocket path.",
          status: 400,
        } satisfies ReverseTunnelStreamErrorPayload),
      );
      return;
    }

    const validatedProtocols = parseValidWsSubprotocols(payload.protocols);
    if (validatedProtocols === null) {
      sendFrameForGeneration(
        connGen,
        encodeReverseTunnelJsonFrame(ReverseTunnelFrameType.StreamError, streamId, {
          code: "protocol_error",
          message: "Invalid or duplicate WebSocket subprotocols.",
          status: 400,
        } satisfies ReverseTunnelStreamErrorPayload),
      );
      return;
    }

    let localHeaders: Record<string, string>;
    try {
      const headers = toNodeHeaders(payload.headers, payload.publicOrigin, payload.publicPrefix);
      localHeaders = {};
      for (const [key, value] of Object.entries(headers)) {
        localHeaders[key] = Array.isArray(value) ? value.join(", ") : value;
      }
    } catch {
      sendFrameForGeneration(
        connGen,
        encodeReverseTunnelJsonFrame(ReverseTunnelFrameType.StreamError, streamId, {
          code: "protocol_error",
          message: "Invalid WebSocket metadata.",
          status: 400,
        } satisfies ReverseTunnelStreamErrorPayload),
      );
      return;
    }

    let opened = false;
    let localWs: WebSocket;
    try {
      localWs =
        validatedProtocols.length > 0
          ? new WebSocket(target.wsUrl, [...validatedProtocols], {
              headers: localHeaders,
              maxPayload: REVERSE_TUNNEL_MAX_STREAM_WS_PAYLOAD_BYTES,
            })
          : new WebSocket(target.wsUrl, {
              headers: localHeaders,
              maxPayload: REVERSE_TUNNEL_MAX_STREAM_WS_PAYLOAD_BYTES,
            });
    } catch (err) {
      sendFrameForGeneration(
        connGen,
        encodeReverseTunnelJsonFrame(ReverseTunnelFrameType.StreamError, streamId, {
          code: "protocol_error",
          message: err instanceof Error ? err.message : "Failed to construct local WebSocket.",
          status: 400,
        } satisfies ReverseTunnelStreamErrorPayload),
      );
      return;
    }

    const wsEntry: ActiveWsEntry = { connGen, ws: localWs };
    activeWsStreams.set(streamId, wsEntry);

    const isCurrentWs = () =>
      connGen === connectionGeneration && activeWsStreams.get(streamId) === wsEntry;

    localWs.on("open", () => {
      if (!isCurrentWs()) {
        localWs.terminate();
        return;
      }
      opened = true;
      const openedPayload: ReverseTunnelWsOpenedPayload = localWs.protocol
        ? { protocol: localWs.protocol }
        : {};
      sendFrameForGeneration(
        connGen,
        encodeReverseTunnelJsonFrame(ReverseTunnelFrameType.WsOpened, streamId, openedPayload),
      );
    });

    localWs.on("unexpected-response", (_req, res) => {
      res.resume();
      if (!isCurrentWs()) {
        return;
      }
      activeWsStreams.delete(streamId);
      sendFrameForGeneration(
        connGen,
        encodeReverseTunnelJsonFrame(ReverseTunnelFrameType.StreamError, streamId, {
          code: "upstream_error",
          message: res.statusMessage || "WebSocket upgrade rejected by local server.",
          status: res.statusCode ?? 502,
        } satisfies ReverseTunnelStreamErrorPayload),
      );
    });

    localWs.on("message", (data, isBinary) => {
      if (!isCurrentWs()) {
        localWs.terminate();
        return;
      }
      if (ws && ws.bufferedAmount > BACKPRESSURE_HARD_CAP_BYTES) {
        activeWsStreams.delete(streamId);
        try {
          localWs.close(1011, "backpressure_exceeded");
        } catch {
          localWs.terminate();
        }
        sendFrameForGeneration(
          connGen,
          encodeReverseTunnelJsonFrame(ReverseTunnelFrameType.WsClose, streamId, {
            code: 1011,
            reason: "backpressure_exceeded",
          } satisfies ReverseTunnelWsClosePayload),
        );
        return;
      }
      const bytes = rawDataToUint8Array(data);
      sendFrameForGeneration(
        connGen,
        encodeReverseTunnelFrame(
          isBinary ? ReverseTunnelFrameType.WsBinary : ReverseTunnelFrameType.WsText,
          streamId,
          bytes,
        ),
      );
    });

    localWs.on("close", (code, reasonBuf) => {
      if (!isCurrentWs()) {
        return;
      }
      activeWsStreams.delete(streamId);
      const closePayload: ReverseTunnelWsClosePayload = {
        code: sanitizeWsCloseCode(code),
        reason: truncateWsCloseReason(reasonBuf.toString("utf8")),
      };
      sendFrameForGeneration(
        connGen,
        encodeReverseTunnelJsonFrame(ReverseTunnelFrameType.WsClose, streamId, closePayload),
      );
    });

    localWs.on("error", (err) => {
      if (!isCurrentWs()) {
        return;
      }
      activeWsStreams.delete(streamId);
      if (!opened) {
        sendFrameForGeneration(
          connGen,
          encodeReverseTunnelJsonFrame(ReverseTunnelFrameType.StreamError, streamId, {
            code: "origin_unreachable",
            message: err.message,
            status: 502,
          } satisfies ReverseTunnelStreamErrorPayload),
        );
      } else {
        sendFrameForGeneration(
          connGen,
          encodeReverseTunnelJsonFrame(ReverseTunnelFrameType.WsClose, streamId, {
            code: 1011,
            reason: truncateWsCloseReason(err.message),
          } satisfies ReverseTunnelWsClosePayload),
        );
      }
    });
  };

  const handleFrame = (connGen: number, type: number, streamId: number, payload: Uint8Array) => {
    switch (type) {
      case ReverseTunnelFrameType.TunnelReady: {
        const ready = decodeReverseTunnelJsonPayload<ReverseTunnelReadyPayload>(payload);
        if (!ready) return;
        connectedAtMs = Date.now();
        readyConnections = 1;
        try {
          const parsed = new URL(ready.publicHttpBaseUrl);
          const trimmedPath = parsed.pathname.replace(/\/+$/u, "");
          advertisedHostname = `${parsed.host}${trimmedPath}`;
        } catch {
          advertisedHostname = null;
        }
        options.onReady?.(ready);
        return;
      }
      case ReverseTunnelFrameType.HttpReqStart: {
        const reqMeta = decodeReverseTunnelJsonPayload<ReverseTunnelHttpReqStartPayload>(payload);
        if (reqMeta) {
          handleHttpReqStart(connGen, streamId, reqMeta);
        }
        return;
      }
      case ReverseTunnelFrameType.HttpReqData: {
        const entry = activeHttpRequests.get(streamId);
        if (entry && entry.connGen === connGen && !entry.req.destroyed) {
          if (!entry.allowBody) {
            cleanupHttpStream(streamId, entry);
            entry.req.destroy();
            sendFrameForGeneration(
              connGen,
              encodeReverseTunnelJsonFrame(ReverseTunnelFrameType.StreamError, streamId, {
                code: "protocol_error",
                message: "Request body is not permitted for GET or HEAD.",
                status: 400,
              } satisfies ReverseTunnelStreamErrorPayload),
            );
            return;
          }
          if (entry.req.writableLength + payload.byteLength > LOCAL_REQUEST_BUFFER_HARD_CAP_BYTES) {
            cleanupHttpStream(streamId, entry);
            entry.req.destroy();
            sendFrameForGeneration(
              connGen,
              encodeReverseTunnelJsonFrame(ReverseTunnelFrameType.StreamError, streamId, {
                code: "upstream_error",
                message: "Local request upload buffer limit exceeded.",
                status: 503,
              } satisfies ReverseTunnelStreamErrorPayload),
            );
            return;
          }
          const ok = entry.req.write(payload);
          if (!ok && !entry.uploadPaused) {
            entry.uploadPaused = true;
            sendFrameForGeneration(
              connGen,
              encodeReverseTunnelFrame(ReverseTunnelFrameType.StreamPause, streamId),
            );
            entry.req.once("drain", () => {
              if (activeHttpRequests.get(streamId) !== entry || connGen !== connectionGeneration) {
                return;
              }
              entry.uploadPaused = false;
              sendFrameForGeneration(
                connGen,
                encodeReverseTunnelFrame(ReverseTunnelFrameType.StreamResume, streamId),
              );
            });
          }
        }
        return;
      }
      case ReverseTunnelFrameType.HttpReqEnd: {
        const entry = activeHttpRequests.get(streamId);
        if (entry && entry.connGen === connGen && !entry.req.destroyed) {
          entry.req.end();
        }
        return;
      }
      case ReverseTunnelFrameType.StreamPause: {
        const entry = activeHttpRequests.get(streamId);
        if (entry && entry.connGen === connGen) {
          entry.pausedByRemote = true;
          if (entry.res && !entry.res.destroyed) {
            entry.res.pause();
          }
        }
        return;
      }
      case ReverseTunnelFrameType.StreamResume: {
        const entry = activeHttpRequests.get(streamId);
        if (entry && entry.connGen === connGen) {
          entry.pausedByRemote = false;
          if (entry.res && !entry.res.destroyed && !entry.pausedByBackpressure) {
            entry.res.resume();
          }
        }
        return;
      }
      case ReverseTunnelFrameType.StreamAbort: {
        const entry = activeHttpRequests.get(streamId);
        if (entry && entry.connGen === connGen) {
          cleanupHttpStream(streamId, entry);
          entry.res?.destroy();
          entry.req.destroy();
        }
        const wsEntry = activeWsStreams.get(streamId);
        if (wsEntry && wsEntry.connGen === connGen) {
          activeWsStreams.delete(streamId);
          try {
            wsEntry.ws.close(1000, "client_aborted");
          } catch {
            wsEntry.ws.terminate();
          }
        }
        return;
      }
      case ReverseTunnelFrameType.WsOpen: {
        const wsMeta = decodeReverseTunnelJsonPayload<ReverseTunnelWsOpenPayload>(payload);
        if (wsMeta) {
          handleWsOpen(connGen, streamId, wsMeta);
        }
        return;
      }
      case ReverseTunnelFrameType.WsText: {
        const wsEntry = activeWsStreams.get(streamId);
        if (wsEntry && wsEntry.connGen === connGen && wsEntry.ws.readyState === WebSocket.OPEN) {
          if (wsEntry.ws.bufferedAmount > BACKPRESSURE_HARD_CAP_BYTES) {
            activeWsStreams.delete(streamId);
            try {
              wsEntry.ws.close(1011, "backpressure_exceeded");
            } catch {
              wsEntry.ws.terminate();
            }
            return;
          }
          wsEntry.ws.send(Buffer.from(payload).toString("utf8"), { binary: false });
        }
        return;
      }
      case ReverseTunnelFrameType.WsBinary: {
        const wsEntry = activeWsStreams.get(streamId);
        if (wsEntry && wsEntry.connGen === connGen && wsEntry.ws.readyState === WebSocket.OPEN) {
          if (wsEntry.ws.bufferedAmount > BACKPRESSURE_HARD_CAP_BYTES) {
            activeWsStreams.delete(streamId);
            try {
              wsEntry.ws.close(1011, "backpressure_exceeded");
            } catch {
              wsEntry.ws.terminate();
            }
            return;
          }
          wsEntry.ws.send(payload, { binary: true });
        }
        return;
      }
      case ReverseTunnelFrameType.WsClose: {
        const wsEntry = activeWsStreams.get(streamId);
        if (wsEntry && wsEntry.connGen === connGen) {
          activeWsStreams.delete(streamId);
          const closeInfo = decodeReverseTunnelJsonPayload<ReverseTunnelWsClosePayload>(payload);
          const code = sanitizeWsCloseCode(closeInfo?.code);
          const reason = truncateWsCloseReason(closeInfo?.reason ?? "");
          try {
            wsEntry.ws.close(code, reason);
          } catch {
            wsEntry.ws.terminate();
          }
        }
        return;
      }
      default:
        return;
    }
  };

  const scheduleReconnect = () => {
    if (stopped || reconnectTimer !== null) {
      return;
    }
    const delay = reconnectDelayMs;
    reconnectDelayMs = Math.min(reconnectDelayMs * 2, RECONNECT_MAX_MS);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, delay);
    reconnectTimer.unref();
  };

  const connect = () => {
    if (stopped) {
      return;
    }
    connectionGeneration += 1;
    const connGen = connectionGeneration;
    const connectUrl = toWebSocketRelayUrl(options.relayUrl);
    const socket = new WebSocket(connectUrl, {
      headers: {
        authorization: `Bearer ${options.connectorToken}`,
      },
      maxPayload: REVERSE_TUNNEL_MAX_TRANSPORT_WS_PAYLOAD_BYTES,
    });
    ws = socket;

    socket.on("message", (data, isBinary) => {
      if (!isBinary || connGen !== connectionGeneration) return;
      const frame = decodeReverseTunnelFrame(rawDataToUint8Array(data));
      if (!frame) return;
      try {
        handleFrame(connGen, frame.type, frame.streamId, frame.payload);
      } catch (err) {
        cleanupHttpStream(frame.streamId);
        const existingWs = activeWsStreams.get(frame.streamId);
        if (existingWs && existingWs.connGen === connGen) {
          activeWsStreams.delete(frame.streamId);
          existingWs.ws.terminate();
        }
        if (frame.streamId !== 0) {
          sendFrameForGeneration(
            connGen,
            encodeReverseTunnelJsonFrame(ReverseTunnelFrameType.StreamError, frame.streamId, {
              code: "protocol_error",
              message: err instanceof Error ? err.message : "Tunnel frame error.",
              status: 400,
            } satisfies ReverseTunnelStreamErrorPayload),
          );
        }
      }
    });

    socket.on("unexpected-response", (_req, res) => {
      const statusCode = res.statusCode ?? 0;
      res.resume();
      if (ws === socket) {
        ws = null;
      }
      readyConnections = 0;
      cleanupStreams();
      if (statusCode === 401 || statusCode === 403) {
        options.onRejected?.(statusCode);
      }
      options.onDisconnected?.(statusCode, res.statusMessage);
      scheduleReconnect();
    });

    socket.on("close", (code, reasonBuf) => {
      if (ws === socket) {
        ws = null;
      }
      if (connectedAtMs > 0 && Date.now() - connectedAtMs >= STABLE_UPTIME_MS) {
        reconnectDelayMs = RECONNECT_INITIAL_MS;
      }
      connectedAtMs = 0;
      const wasReady = readyConnections > 0;
      readyConnections = 0;
      cleanupStreams();
      if (code === 4001) {
        options.onRejected?.(403);
      }
      if (wasReady) {
        options.onDisconnected?.(code, reasonBuf.toString("utf8"));
      }
      if (!stopped) {
        scheduleReconnect();
      }
    });

    socket.on("error", () => {
      // `close` or `unexpected-response` handles cleanup & reconnect.
    });
  };

  connect();

  return {
    inspect: () => ({
      pid: process.pid,
      readyConnections,
      hostname: advertisedHostname,
      origin: localOrigin,
      protocol: "t3_relay",
    }),
    updateLocalOrigin: (nextLocalOrigin: string) => {
      localOrigin = nextLocalOrigin;
    },
    stop: () => {
      stopped = true;
      readyConnections = 0;
      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      cleanupStreams();
      if (ws) {
        const socket = ws;
        ws = null;
        try {
          socket.close(1000, "connector_stopped");
        } catch {
          socket.terminate();
        }
      }
    },
  };
}
