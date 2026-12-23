export const REVERSE_TUNNEL_CONNECT_PATH = "/v1/tunnels/connect";
const REVERSE_TUNNEL_PATH_PREFIX = "/t/";
export const REVERSE_TUNNEL_ERROR_HEADER = "x-t3-tunnel-error";
export const REVERSE_TUNNEL_PREFIX_HEADER = "x-forwarded-prefix";
export const REVERSE_TUNNEL_PREFIX_AUTH_HEADER = "x-t3-tunnel-prefix-auth";

/** Max payload for an individual public/local WebSocket stream message. */
export const REVERSE_TUNNEL_MAX_STREAM_WS_PAYLOAD_BYTES = 32 * 1024 * 1024;
/**
 * Max payload for the multiplexed connector WebSocket transport.
 * Reserves headroom for the 5-byte binary frame header and JSON metadata envelopes
 * so a maximum-size stream message never triggers WS 1009 on the shared tunnel socket.
 */
export const REVERSE_TUNNEL_MAX_TRANSPORT_WS_PAYLOAD_BYTES =
  REVERSE_TUNNEL_MAX_STREAM_WS_PAYLOAD_BYTES + 64 * 1024;

export const ReverseTunnelFrameType = {
  HttpReqStart: 0x01,
  HttpReqData: 0x02,
  HttpReqEnd: 0x03,
  HttpResStart: 0x04,
  HttpResData: 0x05,
  HttpResEnd: 0x06,
  StreamError: 0x07,
  StreamAbort: 0x08,
  StreamPause: 0x09,
  StreamResume: 0x0a,
  WsOpen: 0x10,
  WsOpened: 0x11,
  WsText: 0x12,
  WsBinary: 0x13,
  WsClose: 0x14,
  TunnelReady: 0x20,
} as const;

export type ReverseTunnelFrameType =
  (typeof ReverseTunnelFrameType)[keyof typeof ReverseTunnelFrameType];

export type ReverseTunnelHeaders = ReadonlyArray<readonly [string, string]>;

export interface ReverseTunnelHttpReqStartPayload {
  readonly method: string;
  readonly path: string;
  readonly headers: ReverseTunnelHeaders;
  readonly publicOrigin: string;
  readonly publicPrefix: string;
  readonly hasBody?: boolean;
}

export interface ReverseTunnelHttpResStartPayload {
  readonly status: number;
  readonly statusMessage?: string;
  readonly headers: ReverseTunnelHeaders;
}

export interface ReverseTunnelStreamErrorPayload {
  readonly code: "origin_unreachable" | "protocol_error" | "upstream_error";
  readonly message: string;
  readonly status?: number;
}

export interface ReverseTunnelWsOpenPayload {
  readonly path: string;
  readonly headers: ReverseTunnelHeaders;
  readonly protocols?: ReadonlyArray<string>;
  readonly publicOrigin: string;
  readonly publicPrefix: string;
}

export interface ReverseTunnelWsOpenedPayload {
  readonly protocol?: string;
  readonly headers?: ReverseTunnelHeaders;
}

export interface ReverseTunnelWsClosePayload {
  readonly code: number;
  readonly reason: string;
}

export interface ReverseTunnelReadyPayload {
  readonly tunnelId: string;
  readonly publicHttpBaseUrl: string;
  readonly publicWsBaseUrl: string;
  readonly publicOrigin: string;
  readonly publicPrefix: string;
}

export interface ReverseTunnelFrame {
  readonly type: ReverseTunnelFrameType;
  readonly streamId: number;
  readonly payload: Uint8Array;
}

const HEADER_BYTES = 5;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function encodeReverseTunnelFrame(
  type: ReverseTunnelFrameType,
  streamId: number,
  payload: Uint8Array = new Uint8Array(0),
): Uint8Array {
  const frame = new Uint8Array(HEADER_BYTES + payload.byteLength);
  frame[0] = type;
  const view = new DataView(frame.buffer, frame.byteOffset, HEADER_BYTES);
  view.setUint32(1, streamId >>> 0, false);
  if (payload.byteLength > 0) {
    frame.set(payload, HEADER_BYTES);
  }
  return frame;
}

export function encodeReverseTunnelJsonFrame(
  type: ReverseTunnelFrameType,
  streamId: number,
  value: unknown,
): Uint8Array {
  return encodeReverseTunnelFrame(type, streamId, textEncoder.encode(JSON.stringify(value)));
}

export function decodeReverseTunnelFrame(data: Uint8Array): ReverseTunnelFrame | null {
  if (data.byteLength < HEADER_BYTES) {
    return null;
  }
  const type = data[0] as ReverseTunnelFrameType;
  const view = new DataView(data.buffer, data.byteOffset, HEADER_BYTES);
  const streamId = view.getUint32(1, false);
  const payload = data.subarray(HEADER_BYTES);
  return { type, streamId, payload };
}

export function decodeReverseTunnelJsonPayload<T>(payload: Uint8Array): T | null {
  try {
    return JSON.parse(textDecoder.decode(payload)) as T;
  } catch {
    return null;
  }
}

export function normalizeTunnelPathPrefix(prefix: string): string | null {
  const trimmed = prefix.trim();
  if (!trimmed.startsWith("/")) return null;
  const withoutTrailing = trimmed.replace(/\/+$/u, "");
  if (
    withoutTrailing.length === 0 ||
    withoutTrailing.includes("..") ||
    withoutTrailing.includes("?") ||
    withoutTrailing.includes("#") ||
    !/^\/[A-Za-z0-9._~/-]+$/u.test(withoutTrailing)
  ) {
    return null;
  }
  return withoutTrailing;
}

const HTTP_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/u;
const VALID_SENDABLE_WS_CLOSE_CODES = new Set([
  1000, 1001, 1002, 1003, 1007, 1008, 1009, 1010, 1011, 1012, 1013, 1014,
]);

export function isValidHttpToken(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && HTTP_TOKEN_RE.test(value);
}

export function isValidHttpHeaderValue(value: unknown): value is string {
  return typeof value === "string" && !/[\r\n\0]/u.test(value);
}

export function sanitizeWsCloseCode(code: unknown): number {
  if (typeof code !== "number" || !Number.isInteger(code)) {
    return 1000;
  }
  if (VALID_SENDABLE_WS_CLOSE_CODES.has(code) || (code >= 3000 && code <= 4999)) {
    return code;
  }
  if (code === 1006) {
    return 1011;
  }
  return 1000;
}

export function truncateWsCloseReason(reason: unknown, maxBytes = 123): string {
  if (typeof reason !== "string" || reason.length === 0 || maxBytes <= 0) {
    return "";
  }
  const encoded = textEncoder.encode(reason);
  if (encoded.byteLength <= maxBytes) {
    return reason;
  }
  // Walk back to a valid UTF-8 codepoint boundary so we never split a multi-byte sequence.
  let end = maxBytes;
  while (end > 0 && (encoded[end]! & 0b1100_0000) === 0b1000_0000) {
    end -= 1;
  }
  return textDecoder.decode(encoded.subarray(0, end));
}

/**
 * Validates and deduplicates WebSocket subprotocol lists according to RFC 6455.
 * Returns `[]` when absent, a valid array when all tokens are valid and unique,
 * or `null` if any token is empty/malformed or duplicated.
 */
export function parseValidWsSubprotocols(
  input: string | ReadonlyArray<string> | undefined,
): ReadonlyArray<string> | null {
  if (input === undefined) {
    return [];
  }
  const rawTokens =
    typeof input === "string"
      ? input.split(",").map((entry) => entry.trim())
      : input.map((entry) => (typeof entry === "string" ? entry.trim() : ""));
  if (rawTokens.length === 0) {
    return [];
  }
  const seen = new Set<string>();
  const out: Array<string> = [];
  for (const token of rawTokens) {
    if (!isValidHttpToken(token) || seen.has(token)) {
      return null;
    }
    seen.add(token);
    out.push(token);
  }
  return out;
}

/**
 * Validates that a forwarded origin-form path cannot escape the pinned local origin
 * (blocks protocol-relative `//host`, backslash `/\host`, and control characters).
 */
export function validateReverseTunnelForwardPath(path: unknown): string | null {
  if (typeof path !== "string" || !path.startsWith("/")) {
    return null;
  }
  if (path.startsWith("//") || path.startsWith("/\\")) {
    return null;
  }
  if (/[\x00-\x1f\x7f]/u.test(path)) {
    return null;
  }
  const queryIndex = path.indexOf("?");
  const pathname = queryIndex === -1 ? path : path.slice(0, queryIndex);
  if (pathname.includes("\\")) {
    return null;
  }
  return path;
}

const TUNNEL_SLUG_RE = /^[A-Za-z0-9_-]{4,128}$/u;

const WELL_KNOWN_TUNNEL_DISCOVERY_PREFIXES: ReadonlyArray<{
  readonly prefix: string;
  readonly targetBasePath: string;
  readonly allowSubpath: boolean;
}> = [
  {
    prefix: "/.well-known/oauth-authorization-server/t/",
    targetBasePath: "/.well-known/oauth-authorization-server",
    allowSubpath: false,
  },
  {
    prefix: "/.well-known/openid-configuration/t/",
    targetBasePath: "/.well-known/oauth-authorization-server",
    allowSubpath: false,
  },
  {
    prefix: "/.well-known/oauth-protected-resource/t/",
    targetBasePath: "/.well-known/oauth-protected-resource",
    allowSubpath: true,
  },
];

export function extractTunnelSlugFromPath(
  urlPath: string,
  options?: { readonly allowWellKnownDiscovery?: boolean },
): { readonly slug: string; readonly forwardPath: string; readonly publicPrefix: string } | null {
  const queryIndex = urlPath.indexOf("?");
  const pathname = queryIndex === -1 ? urlPath : urlPath.slice(0, queryIndex);
  const search = queryIndex === -1 ? "" : urlPath.slice(queryIndex);

  if (urlPath.startsWith(REVERSE_TUNNEL_PATH_PREFIX)) {
    const rest = pathname.slice(REVERSE_TUNNEL_PATH_PREFIX.length);
    const slashIndex = rest.indexOf("/");
    const slug = slashIndex === -1 ? rest : rest.slice(0, slashIndex);
    if (!TUNNEL_SLUG_RE.test(slug)) {
      return null;
    }
    const remainingPath = slashIndex === -1 ? "/" : rest.slice(slashIndex) || "/";
    const forwardPath = validateReverseTunnelForwardPath(`${remainingPath}${search}`);
    if (!forwardPath) {
      return null;
    }
    return {
      slug,
      forwardPath,
      publicPrefix: `${REVERSE_TUNNEL_PATH_PREFIX}${slug}`,
    };
  }

  if (options?.allowWellKnownDiscovery) {
    // RFC 8414 / RFC 9728 insert `/.well-known/<name>` between the origin and path-prefixed
    // issuer `/t/<slug>`, so route those discovery URLs into the target tunnel.
    for (const rule of WELL_KNOWN_TUNNEL_DISCOVERY_PREFIXES) {
      if (!pathname.startsWith(rule.prefix)) {
        continue;
      }
      const rest = pathname.slice(rule.prefix.length);
      const slashIndex = rest.indexOf("/");
      const slug = slashIndex === -1 ? rest : rest.slice(0, slashIndex);
      if (!TUNNEL_SLUG_RE.test(slug)) {
        return null;
      }
      const suffix = slashIndex === -1 ? "" : rest.slice(slashIndex);
      if (!rule.allowSubpath && suffix.length > 0) {
        return null;
      }
      const forwardPath = validateReverseTunnelForwardPath(
        `${rule.targetBasePath}${suffix}${search}`,
      );
      if (!forwardPath) {
        return null;
      }
      return {
        slug,
        forwardPath,
        publicPrefix: `${REVERSE_TUNNEL_PATH_PREFIX}${slug}`,
      };
    }
  }

  return null;
}
