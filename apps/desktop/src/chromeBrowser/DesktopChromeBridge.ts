// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off -- Local loopback HTTP/WebSocket bridge for the Chrome background browser extension.
import { ChromeAccessSnapshotSchema } from "@t3tools/contracts";
import type {
  DesktopChromeAccessChange,
  DesktopChromeAccessState,
  DesktopChromeBrowserPairingDetails,
  DesktopChromeBrowserState,
  DesktopChromeBrowserTestResult,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import type * as NodeStream from "node:stream";
import { WebSocket, WebSocketServer } from "ws";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import {
  registerNativeMessagingHost,
  resolveChromeExtensionIdentity,
  unregisterNativeMessagingHost,
} from "./DesktopChromeNativeHost.ts";

const isAccessSnapshot = Schema.is(ChromeAccessSnapshotSchema);
const DEFAULT_CHROME_BRIDGE_PORT = 43188;
export const CHROME_BRIDGE_PROTOCOL_VERSION = 1;
const MAX_MESSAGE_BYTES = 12 * 1024 * 1024;
const MAX_PENDING_COMMANDS = 128;
const MAX_STOPPED_SESSIONS = 4096;
const MAX_ACTIVE_PAIRING_TICKETS = 16;
const PAIRING_TICKET_TTL_MS = 30_000;
const WS_CLOSE_CONFLICT = 4409;
const NATIVE_HOST_RETRY_DELAY = "5 seconds";
const DEFAULT_REQUEST_TIMEOUT_MS = 60_000;
const EXTENSION_ORIGIN_PATTERN = /^(chrome|edge)-extension:\/\/[a-p]{32}$/u;
const CHROME_EXTENSION_DIR_ENV = "TRITONAI_CHROME_EXTENSION_PATH";
const CONNECTION_DIRNAME = "chrome-browser";
const CONNECTION_FILENAME = "connection.json";
const RUNTIME_BRIDGE_FILENAME = "chrome-browser-bridge.json";
const DESKTOP_INTERNAL_SESSION_IDS = new Set([
  "harness-desktop-status",
  "harness-desktop-control",
  "harness-server-inspect",
]);

const SUPPORTED_OPERATIONS = new Set<string>([
  "status",
  "access.status",
  "session.start",
  "session.end",
  "session.list",
  "tabs.list",
  "tabs.open",
  "tabs.claim",
  "tabs.activity",
  "tabs.release",
  "tabs.close",
  "tabs.mark",
  "tabs.show",
  "tabs.navigate",
  "groups.update",
  "page.frames",
  "page.snapshot",
  "page.read",
  "page.check",
  "page.console",
  "page.network",
  "page.profile",
  "page.performance",
  "page.inspect",
  "page.emulate",
  "page.click",
  "page.hover",
  "page.drag",
  "page.select",
  "page.type",
  "page.fill",
  "page.press",
  "page.scroll",
  "page.history",
  "page.evaluate",
  "page.screenshot",
  "page.wait",
  "page.dialog",
  "downloads.list",
  "downloads.wait",
]);

export class ChromeBridgeProtocolError extends Schema.TaggedError<ChromeBridgeProtocolError>()(
  "ChromeBridgeProtocolError",
  {
    code: Schema.String,
    message: Schema.String,
  },
) {}

const isChromeBridgeProtocolError = Schema.is(ChromeBridgeProtocolError);

function bridgeProtocolError(code: string, message: string): ChromeBridgeProtocolError {
  return new ChromeBridgeProtocolError({ code, message });
}

export class DesktopChromeBridgeError extends Schema.TaggedError<DesktopChromeBridgeError>()(
  "DesktopChromeBridgeError",
  {
    operation: Schema.Literals(["start", "stop", "state", "pairing", "command", "reveal"]),
    cause: Schema.Defect(),
  },
) {}

interface PersistedConnection {
  readonly port: number;
  readonly token: string;
}

interface ExtensionHello {
  readonly type: "hello";
  readonly version: number;
  readonly browser: string;
  readonly profile?: string;
  readonly profileId?: string;
}

/** Covers the port, so another local program cannot relay a pairing from a different one. */
function approvalProof(
  secret: string,
  port: number,
  role: string,
  clientNonce: string,
  serverNonce: string,
) {
  return NodeCrypto.createHmac("sha256", secret)
    .update([role, port, clientNonce, serverNonce].join(":"))
    .digest("hex");
}

function matchesProof(value: unknown, expected: string): boolean {
  return (
    typeof value === "string" &&
    /^[a-f0-9]{64}$/u.test(value) &&
    NodeCrypto.timingSafeEqual(Buffer.from(value), Buffer.from(expected))
  );
}

interface ExtensionConnection {
  readonly connectionId: string;
  access?: DesktopChromeAccessState;
  readonly socket: WebSocket;
  readonly origin: string;
  authMode: "automatic" | "manual";
  hello?: ExtensionHello;
  readonly helloTimer: ReturnType<typeof setTimeout>;
}

interface PairingTicketRecord {
  readonly origin: string;
  readonly expiresAt: number;
}

interface PendingCommand {
  readonly connection: ExtensionConnection;
  readonly sessionId: string;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: ChromeBridgeProtocolError) => void;
}

interface ChromeBridgeCommand {
  readonly type: "command" | "host.access";
  readonly id: string;
  readonly sessionId: string;
  readonly operation: string;
  readonly args: Record<string, unknown>;
  deadlineMs?: number;
}

export interface RunningChromeBridge {
  readonly port: number;
  readonly httpToken: string;
  readonly token: string;
  readonly getAccess: () => DesktopChromeAccessState | null;
  readonly changeAccess: (change: DesktopChromeAccessChange) => Promise<void>;
  readonly getStatus: () => {
    readonly cleanupPending: boolean;
    readonly connected: boolean;
    readonly browser: string | null;
    readonly profile: string | null;
    readonly pairingMode: "automatic" | "manual" | null;
  };
  readonly execute: (input: {
    readonly sessionId: string;
    readonly operation: string;
    readonly args?: Record<string, unknown>;
    readonly deadlineMs?: number;
  }) => Promise<unknown>;
  readonly stopAllSessions: () => Promise<void>;
  readonly close: () => Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validIdentity(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 128 &&
    !/[\s\x00-\x1f\x7f]/u.test(value)
  );
}

function validToken(value: unknown): value is string {
  return typeof value === "string" && /^[\x21-\x7e]{32,256}$/u.test(value);
}

function validPersistedConnection(value: unknown): value is PersistedConnection {
  if (!isRecord(value)) return false;
  const { port, token } = value;
  return (
    typeof port === "number" &&
    Number.isInteger(port) &&
    port > 0 &&
    port <= 65535 &&
    validToken(token)
  );
}

function parseCommand(value: unknown): ChromeBridgeCommand {
  if (!isRecord(value)) {
    throw bridgeProtocolError(
      "INVALID_COMMAND",
      "Expected a session ID, supported browser operation and object arguments.",
    );
  }
  const deadlineMs = value.deadlineMs;
  if (
    !validIdentity(value.sessionId) ||
    typeof value.operation !== "string" ||
    !SUPPORTED_OPERATIONS.has(value.operation) ||
    (value.type !== undefined && value.type !== "command") ||
    (value.id !== undefined && !validIdentity(value.id)) ||
    (value.args !== undefined && !isRecord(value.args)) ||
    (deadlineMs !== undefined &&
      (typeof deadlineMs !== "number" || !Number.isSafeInteger(deadlineMs) || deadlineMs < 1)) ||
    Object.keys(value).some(
      (key) => !["type", "id", "sessionId", "operation", "args", "deadlineMs"].includes(key),
    )
  ) {
    throw bridgeProtocolError(
      "INVALID_COMMAND",
      "Expected a session ID, supported browser operation and object arguments.",
    );
  }
  return {
    type: "command",
    id: NodeCrypto.randomUUID(),
    sessionId: value.sessionId,
    operation: value.operation,
    args: value.args ?? {},
    ...(deadlineMs === undefined ? {} : { deadlineMs }),
  };
}

function sendJson(response: NodeHttp.ServerResponse, status: number, value: unknown): void {
  if (response.destroyed || response.writableEnded) return;
  const body = JSON.stringify(value);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "content-length": Buffer.byteLength(body),
  });
  response.end(body);
}

function sendError(
  response: NodeHttp.ServerResponse,
  status: number,
  code: string,
  message: string,
): void {
  sendJson(response, status, { error: { code, message } });
}

async function readJson(request: NodeHttp.IncomingMessage): Promise<unknown> {
  const contentLength = request.headers["content-length"];
  if (contentLength && Number(contentLength) > MAX_MESSAGE_BYTES) {
    throw bridgeProtocolError("REQUEST_TOO_LARGE", "Browser command exceeds the size limit.");
  }
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.byteLength;
    if (size > MAX_MESSAGE_BYTES) {
      throw bridgeProtocolError("REQUEST_TOO_LARGE", "Browser command exceeds the size limit.");
    }
    chunks.push(buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw bridgeProtocolError("INVALID_COMMAND", "The browser command must be valid JSON.");
  }
}

async function writePrivateJsonFile(
  filePath: string,
  payload: PersistedConnection | { readonly port: number; readonly httpToken: string },
  platform: NodeJS.Platform,
): Promise<void> {
  const directory = NodePath.dirname(filePath);
  await NodeFSP.mkdir(directory, { recursive: true, mode: 0o700 });
  const stat = await NodeFSP.lstat(directory);
  if (!stat.isDirectory()) {
    throw new Error(`Expected directory at ${directory}`);
  }
  if (platform !== "win32") {
    await NodeFSP.chmod(directory, 0o700);
  }
  const temporary = NodePath.join(directory, `.tmp-${NodeCrypto.randomUUID()}.json`);
  try {
    const handle = await NodeFSP.open(temporary, "wx", 0o600);
    try {
      await handle.writeFile(`${JSON.stringify(payload)}\n`, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await NodeFSP.rename(temporary, filePath);
  } finally {
    await NodeFSP.unlink(temporary).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
}

async function readPrivateJsonFile(
  filePath: string,
  platform: NodeJS.Platform,
): Promise<PersistedConnection | null> {
  try {
    const dirInfo = await NodeFSP.lstat(NodePath.dirname(filePath));
    if (!dirInfo.isDirectory()) return null;
    if (platform !== "win32" && (dirInfo.mode & 0o077) !== 0) return null;
    const handle = await NodeFSP.open(
      filePath,
      NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW,
    );
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > 4096) return null;
      if (platform !== "win32" && (info.mode & 0o077) !== 0) return null;
      const parsed: unknown = JSON.parse(await handle.readFile("utf8"));
      return validPersistedConnection(parsed) ? parsed : null;
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

export async function startChromeBridgeServer(
  options: {
    readonly port?: number;
    readonly token?: string;
    readonly requestTimeoutMs?: number;
    readonly fallbackToEphemeralPort?: boolean;
    readonly allowedOrigins?: ReadonlySet<string>;
    readonly requirePinnedOrigin?: boolean;
    readonly requireHostApprovals?: boolean;
    readonly onAccessChanged?: () => void;
  } = {},
): Promise<RunningChromeBridge> {
  const requestedPort = options.port ?? DEFAULT_CHROME_BRIDGE_PORT;
  if (!Number.isInteger(requestedPort) || requestedPort < 0 || requestedPort > 65535) {
    throw bridgeProtocolError("INVALID_PORT", "Invalid browser bridge port.");
  }
  const timeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const token = options.token ?? NodeCrypto.randomBytes(32).toString("base64url");
  if (!validToken(token)) {
    throw bridgeProtocolError("INVALID_TOKEN", "Invalid browser bridge token.");
  }
  // Manual extension pairing survives relaunch. Runtime HTTP access does not.
  const httpToken = NodeCrypto.randomBytes(32).toString("base64url");
  const manualSecret = Buffer.from(token);
  const httpSecret = Buffer.from(httpToken);
  const authorized = (candidate: unknown, secret: Buffer): boolean => {
    if (typeof candidate !== "string" || candidate.length > 256) return false;
    const supplied = Buffer.from(candidate);
    return supplied.length === secret.length && NodeCrypto.timingSafeEqual(supplied, secret);
  };

  const allowedOrigins = options.allowedOrigins;
  const requirePinnedOrigin = options.requirePinnedOrigin === true;
  const isAllowedOrigin = (origin: string): boolean => {
    if (!EXTENSION_ORIGIN_PATTERN.test(origin)) return false;
    if (allowedOrigins && allowedOrigins.size > 0) {
      return allowedOrigins.has(origin);
    }
    return !requirePinnedOrigin;
  };

  const pending = new Map<string, PendingCommand>();
  const activeSessions = new Map<string, string | undefined>();
  const stoppedSessions = new Map<string, number>();
  const cleanupPending = new Map<string, string | undefined>();
  let stoppedSessionsOverflowed = false;
  let pendingStop: symbol | undefined;
  const pairingTickets = new Map<string, PairingTicketRecord>();
  const handshakingConnections = new Set<ExtensionConnection>();
  let extension: ExtensionConnection | undefined;
  let closing = false;
  let boundPort = requestedPort;
  const validHost = (request: NodeHttp.IncomingMessage): boolean =>
    request.headers.host === `127.0.0.1:${boundPort}` ||
    request.headers.host === `localhost:${boundPort}`;

  function pruneExpiredTickets(now: number): void {
    for (const [ticket, record] of pairingTickets) {
      if (record.expiresAt <= now) pairingTickets.delete(ticket);
    }
  }

  function mintPairingTicket(origin: string): {
    readonly ticket: string;
    readonly expiresInMs: number;
  } {
    const now = Date.now();
    pruneExpiredTickets(now);
    if (pairingTickets.size >= MAX_ACTIVE_PAIRING_TICKETS) {
      const oldest = pairingTickets.keys().next().value;
      if (oldest !== undefined) pairingTickets.delete(oldest);
    }
    const ticket = NodeCrypto.randomBytes(32).toString("base64url");
    pairingTickets.set(ticket, { origin, expiresAt: now + PAIRING_TICKET_TTL_MS });
    return { ticket, expiresInMs: PAIRING_TICKET_TTL_MS };
  }

  function consumePairingTicket(candidate: unknown, origin: string): boolean {
    if (typeof candidate !== "string" || !validToken(candidate)) return false;
    const now = Date.now();
    pruneExpiredTickets(now);
    const record = pairingTickets.get(candidate);
    if (!record) return false;
    pairingTickets.delete(candidate);
    if (record.expiresAt <= now) return false;
    if (record.origin !== origin) return false;
    if (allowedOrigins && allowedOrigins.size > 0 && !allowedOrigins.has(origin)) return false;
    return true;
  }

  function dropConnection(connection: ExtensionConnection, code: string, message: string): void {
    clearTimeout(connection.helloTimer);
    handshakingConnections.delete(connection);
    if (extension === connection) {
      extension = undefined;
      options.onAccessChanged?.();
    }
    for (const [id, command] of pending) {
      if (command.connection !== connection) continue;
      clearTimeout(command.timer);
      pending.delete(id);
      command.reject(bridgeProtocolError(code, message));
    }
  }

  // Keep only opaque IDs and Stop times. Chrome drops storage.session on
  // restart, and another profile cannot confirm cleanup for a missing ID.
  function rememberActive(id: string) {
    if (DESKTOP_INTERNAL_SESSION_IDS.has(id) || stoppedSessions.has(id)) return;
    if (activeSessions.size >= MAX_STOPPED_SESSIONS && !activeSessions.has(id)) {
      stoppedSessionsOverflowed = true;
      return;
    }
    activeSessions.set(id, extension?.hello?.profileId);
  }

  function rememberStopped(id: string, at: number, pendingCleanup: boolean) {
    if (DESKTOP_INTERNAL_SESSION_IDS.has(id)) return;
    const owner = activeSessions.has(id) ? activeSessions.get(id) : extension?.hello?.profileId;
    activeSessions.delete(id);
    if (!stoppedSessions.has(id)) {
      if (stoppedSessions.size >= MAX_STOPPED_SESSIONS) {
        stoppedSessionsOverflowed = true;
        return;
      }
      stoppedSessions.set(id, at);
    }
    if (pendingCleanup && !cleanupPending.has(id)) cleanupPending.set(id, owner);
  }

  function observeSessions(
    entries: unknown[],
    reconnect: boolean,
    knownAtDispatch: ReadonlySet<string>,
  ) {
    const profileId = extension?.hello?.profileId;
    // A complete list from the original installation can retire ownership,
    // never the Stop itself. Ignore sessions started after dispatch.
    if (profileId && entries.every((entry) => isRecord(entry) && validIdentity(entry.sessionId))) {
      const present = new Set(
        entries.map((entry) => (isRecord(entry) ? entry.sessionId : undefined)),
      );
      for (const id of knownAtDispatch) {
        if (present.has(id)) continue;
        if (activeSessions.get(id) === profileId) activeSessions.delete(id);
        if (cleanupPending.get(id) === profileId) cleanupPending.delete(id);
      }
    }
    const missing = new Set(stoppedSessions.keys());
    const now = Date.now();
    const result = entries.map((entry) => {
      if (!isRecord(entry) || !validIdentity(entry.sessionId)) return entry;
      const { sessionId, startedAt, stoppedAt } = entry;
      missing.delete(sessionId);
      if (entry.stopped === true) {
        rememberStopped(sessionId, now, false);
        // Preserve the actual Chrome-side cancellation time. On old builds
        // without a timestamp, use the first observation and never move it.
        if (
          typeof stoppedAt === "number" &&
          Number.isSafeInteger(stoppedAt) &&
          stoppedAt > 0 &&
          stoppedAt <= now &&
          !(typeof startedAt === "number" && stoppedAt < startedAt) &&
          stoppedSessions.has(sessionId)
        )
          stoppedSessions.set(sessionId, stoppedAt);
        if (entry.ended === true && entry.tabCount === 0) cleanupPending.delete(sessionId);
        else if (
          typeof entry.tabCount === "number" &&
          entry.tabCount > 0 &&
          stoppedSessions.has(sessionId)
        )
          cleanupPending.set(sessionId, profileId);
        return { ...entry, stoppedAt: stoppedSessions.get(sessionId) };
      }
      if (entry.ended === true) activeSessions.delete(sessionId);
      if (!stoppedSessions.has(sessionId)) {
        if (entry.ended !== true) rememberActive(sessionId);
        return entry;
      }
      // A different profile may have acknowledged Stop all while the owner
      // was offline. Never rediscover that old task as a resumable session.
      if (reconnect && cleanupPending.has(sessionId)) {
        void sendStop({ sessionId }).catch(() => undefined);
      }
      return { sessionId, stopped: true, ended: true, stoppedAt: stoppedSessions.get(sessionId) };
    });
    for (const sessionId of missing) {
      result.push({
        sessionId,
        stopped: true,
        ended: true,
        absent: true,
        stoppedAt: stoppedSessions.get(sessionId),
      });
    }
    return result;
  }

  function executeCommand(command: ChromeBridgeCommand, reconnect = false): Promise<unknown> {
    if (
      command.type === "command" &&
      command.operation !== "session.end" &&
      command.operation !== "session.stop" &&
      command.operation !== "session.list" &&
      command.operation !== "status" &&
      (pendingStop !== undefined ||
        stoppedSessionsOverflowed ||
        stoppedSessions.has(command.sessionId))
    ) {
      return Promise.reject(
        bridgeProtocolError(
          "SESSION_STOPPED",
          stoppedSessionsOverflowed
            ? "Too many stopped Chrome browser tasks have accumulated. Toggle Chrome background browser off and on in Settings to reset."
            : "The user stopped this Chrome browser task. Ask the user before resuming.",
        ),
      );
    }
    const now = Date.now();
    command.deadlineMs = Math.min(command.deadlineMs ?? Infinity, now + timeoutMs);
    const remainingMs = command.deadlineMs - now;
    if (remainingMs <= 0) {
      return Promise.reject(
        bridgeProtocolError("COMMAND_EXPIRED", "This browser command expired before dispatch."),
      );
    }
    const connection = extension;
    if (!connection?.hello || connection.socket.readyState !== WebSocket.OPEN) {
      return Promise.reject(
        bridgeProtocolError(
          "EXTENSION_DISCONNECTED",
          "Connect the TritonAI Browser Chrome extension in Settings > Browser before running Chrome browser commands.",
        ),
      );
    }
    if (pending.size >= MAX_PENDING_COMMANDS) {
      return Promise.reject(
        bridgeProtocolError("BRIDGE_BUSY", "Too many browser commands are pending."),
      );
    }
    const observed =
      command.operation === "session.list"
        ? new Set([...activeSessions.keys(), ...cleanupPending.keys()])
        : undefined;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(command.id);
        reject(
          bridgeProtocolError(
            "TIMEOUT",
            "The browser command timed out. Its action may have completed; inspect the page before retrying.",
          ),
        );
      }, remainingMs);
      pending.set(command.id, {
        connection,
        sessionId: command.sessionId,
        timer,
        resolve: (value) => {
          if (command.operation === "session.start") rememberActive(command.sessionId);
          if (
            command.operation === "session.end" &&
            isRecord(value) &&
            value.owned !== false &&
            Array.isArray(value.errors) &&
            value.errors.length === 0
          ) {
            activeSessions.delete(command.sessionId);
            cleanupPending.delete(command.sessionId);
          }
          resolve(
            observed && Array.isArray(value) ? observeSessions(value, reconnect, observed) : value,
          );
        },
        reject,
      });
      connection.socket.send(JSON.stringify(command), (error) => {
        if (!error) return;
        dropConnection(
          connection,
          "EXTENSION_DISCONNECTED",
          "The browser extension disconnected. Actions are not replayed automatically.",
        );
        connection.socket.terminate();
      });
    });
  }

  function readSessionsAfterStop(reconnect = false) {
    return executeCommand(
      {
        type: "command",
        id: NodeCrypto.randomUUID(),
        sessionId: "harness-desktop-control",
        operation: "session.list",
        args: {},
        deadlineMs: Date.now() + 5_000,
      },
      reconnect,
    );
  }

  async function sendStop(args: { all: true } | { sessionId: string }) {
    const result = await executeCommand({
      type: "command",
      id: NodeCrypto.randomUUID(),
      sessionId: "harness-desktop-control",
      operation: "session.stop",
      args,
      deadlineMs: Date.now() + 20_000,
    });
    if (!isRecord(result) || result.stopped !== true) {
      throw bridgeProtocolError("STOP_UNCONFIRMED", "Chrome did not confirm that tasks stopped.");
    }
    // The verified session list is authoritative for per-task failures, so
    // the warning can clear when a tab is released by another cleanup path.
    if (!("all" in args)) await readSessionsAfterStop();
  }

  async function confirmStop(request: symbol): Promise<void> {
    await sendStop({ all: true });
    // Capture idle and restored sessions before returning success. Preserve the
    // guard if the connection disappears before Chrome can confirm the list.
    if (!Array.isArray(await readSessionsAfterStop())) {
      throw bridgeProtocolError("STOP_UNCONFIRMED", "Chrome did not return its stopped tasks.");
    }
    if (pendingStop === request) pendingStop = undefined;
  }

  const server = NodeHttp.createServer((request, response) => {
    void (async () => {
      if (!validHost(request)) {
        return sendError(response, 403, "INVALID_HOST", "Only the local bridge host is accepted.");
      }
      const origin = request.headers.origin;
      if (origin !== undefined && !EXTENSION_ORIGIN_PATTERN.test(origin)) {
        return sendError(
          response,
          403,
          "INVALID_ORIGIN",
          "Website requests are not accepted by the browser bridge.",
        );
      }
      if (request.method === "HEAD" && request.url === "/auth") {
        const nonce = request.headers["x-tritonai-nonce"];
        if (typeof nonce !== "string" || !/^[a-f0-9]{64}$/u.test(nonce)) {
          return sendError(response, 400, "INVALID_NONCE", "Invalid bridge challenge.");
        }
        response.writeHead(204, {
          "cache-control": "no-store",
          "x-tritonai-proof": NodeCrypto.createHmac("sha256", httpSecret)
            .update("chrome-http:" + nonce)
            .digest("hex"),
        });
        response.end();
        return;
      }
      const auth = request.headers.authorization;
      if (!auth?.startsWith("Bearer ") || !authorized(auth.slice(7), httpSecret)) {
        return sendError(response, 401, "UNAUTHORIZED", "A valid bridge token is required.");
      }
      if (closing) {
        return sendError(response, 503, "BRIDGE_CLOSED", "The browser bridge is closing.");
      }
      if (request.method === "GET" && request.url === "/status") {
        return sendJson(response, 200, {
          result: {
            connected: Boolean(extension?.hello),
            version: CHROME_BRIDGE_PROTOCOL_VERSION,
            ...(extension?.hello
              ? {
                  browser: extension.hello.browser,
                  ...(extension.hello.profile === undefined
                    ? {}
                    : { profile: extension.hello.profile }),
                }
              : {}),
          },
        });
      }
      if (request.method === "POST" && request.url === "/native/ticket") {
        if (request.headers["content-type"]?.split(";")[0]?.trim() !== "application/json") {
          return sendError(
            response,
            415,
            "INVALID_CONTENT_TYPE",
            "Pairing ticket requests require application/json.",
          );
        }
        const payload = await readJson(request);
        const requestedOrigin =
          isRecord(payload) && typeof payload.origin === "string" ? payload.origin : "";
        if (!isAllowedOrigin(requestedOrigin)) {
          return sendError(
            response,
            403,
            "INVALID_ORIGIN",
            "This extension origin is not permitted for automatic pairing.",
          );
        }
        if (extension?.hello) {
          return sendError(
            response,
            409,
            "EXTENSION_BUSY",
            "Another Chrome profile is already connected.",
          );
        }
        const minted = mintPairingTicket(requestedOrigin);
        return sendJson(response, 200, {
          result: {
            port: boundPort,
            ticket: minted.ticket,
            expiresInMs: minted.expiresInMs,
          },
        });
      }
      if (request.method !== "POST" || request.url !== "/command") {
        return sendError(response, 404, "NOT_FOUND", "Unknown browser bridge endpoint.");
      }
      if (request.headers["content-type"]?.split(";")[0]?.trim() !== "application/json") {
        return sendError(
          response,
          415,
          "INVALID_CONTENT_TYPE",
          "Browser commands require application/json.",
        );
      }
      const command = parseCommand(await readJson(request));
      // Keep the opaque installation marker outside the tool result. Bind it
      // to the socket at dispatch, even if a new profile connects later.
      const profileId =
        command.operation === "session.start" ||
        (command.operation === "session.list" && command.sessionId === "harness-server-inspect")
          ? extension?.hello?.profileId
          : undefined;
      const result = await executeCommand(command);
      sendJson(response, 200, { result: result === undefined ? null : result, profileId });
    })().catch((error: unknown) => {
      const protocolError = isChromeBridgeProtocolError(error) ? error : null;
      const code = protocolError ? protocolError.code : "BRIDGE_ERROR";
      const status =
        code === "REQUEST_TOO_LARGE"
          ? 413
          : code === "INVALID_COMMAND"
            ? 400
            : code === "TIMEOUT" || code === "COMMAND_EXPIRED"
              ? 504
              : code === "BRIDGE_BUSY"
                ? 429
                : code === "EXTENSION_DISCONNECTED" || code === "BRIDGE_CLOSED"
                  ? 503
                  : 502;
      sendError(
        response,
        status,
        code,
        protocolError
          ? protocolError.message
          : "The browser bridge could not complete the request.",
      );
    });
  });

  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;

  const sockets = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_MESSAGE_BYTES,
    perMessageDeflate: false,
    autoPong: false,
  });

  const rejectUpgrade = (socket: NodeStream.Duplex, status: number, reason: string): void => {
    socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  };

  server.on("upgrade", (request, socket, head) => {
    socket.on("error", () => undefined);
    if (closing || !validHost(request)) return rejectUpgrade(socket, 403, "Forbidden");
    const requestOrigin = request.headers.origin;
    if (!requestOrigin || !EXTENSION_ORIGIN_PATTERN.test(requestOrigin)) {
      return rejectUpgrade(socket, 403, "Forbidden");
    }
    if (requirePinnedOrigin && !isAllowedOrigin(requestOrigin)) {
      return rejectUpgrade(socket, 403, "Forbidden");
    }
    let url: URL;
    try {
      url = new URL(request.url ?? "", `http://127.0.0.1:${boundPort}`);
    } catch {
      return rejectUpgrade(socket, 400, "Bad Request");
    }
    if (
      url.pathname !== "/extension" ||
      url.origin !== `http://127.0.0.1:${boundPort}` ||
      !request.url?.startsWith("/")
    ) {
      return rejectUpgrade(socket, 404, "Not Found");
    }
    const queryTokens = url.searchParams.getAll("token");
    const authenticatedOnUpgrade =
      queryTokens.length === 1 && authorized(queryTokens[0], manualSecret);
    if (queryTokens.length > 0 && !authenticatedOnUpgrade) {
      return rejectUpgrade(socket, 401, "Unauthorized");
    }
    if (handshakingConnections.size >= 8) {
      return rejectUpgrade(socket, 409, "Conflict");
    }

    sockets.handleUpgrade(request, socket, head, (websocket) => {
      const connection: ExtensionConnection = {
        connectionId: NodeCrypto.randomUUID(),
        socket: websocket,
        origin: requestOrigin,
        authMode: "manual",
        helloTimer: setTimeout(() => {
          dropConnection(
            connection,
            "EXTENSION_DISCONNECTED",
            "The extension handshake timed out.",
          );
          websocket.close(1008, "Handshake required");
        }, 5_000),
      };
      handshakingConnections.add(connection);
      let isAuthenticated = authenticatedOnUpgrade;
      let challenge: { expected: string; ticket?: string } | undefined;

      websocket.on("error", () => {
        dropConnection(
          connection,
          "EXTENSION_DISCONNECTED",
          "The browser extension disconnected. Actions are not replayed automatically.",
        );
        websocket.terminate();
      });
      websocket.on("close", () =>
        dropConnection(
          connection,
          "EXTENSION_DISCONNECTED",
          "The browser extension disconnected. Actions are not replayed automatically.",
        ),
      );
      const invalidMessage = (): void => {
        dropConnection(
          connection,
          "INVALID_EXTENSION_MESSAGE",
          "The browser extension sent an invalid protocol message.",
        );
        websocket.close(1002, "Invalid protocol message");
      };

      websocket.on("message", (data, isBinary) => {
        if (isBinary) return invalidMessage();
        let value: unknown;
        try {
          value = JSON.parse(data.toString());
        } catch {
          return invalidMessage();
        }
        if (!isRecord(value)) return invalidMessage();

        if (!connection.hello) {
          // Only the paired desktop can make access decisions. Prove possession
          // in both directions without sending the secret to a loopback listener.
          if (value.type === "host.hello" && !challenge && !isAuthenticated) {
            const nonce = value.nonce;
            if (
              typeof nonce !== "string" ||
              nonce.length !== 36 ||
              (value.mode !== "manual" && value.mode !== "automatic")
            )
              return invalidMessage();
            pruneExpiredTickets(Date.now());
            const automatic = value.mode === "automatic";
            const credential = automatic
              ? [...pairingTickets].find(
                  ([ticket, record]) =>
                    record.origin === connection.origin &&
                    matchesProof(
                      value.proof,
                      approvalProof(ticket, boundPort, "identify", nonce, ""),
                    ),
                )?.[0]
              : token;
            if (
              !credential ||
              !matchesProof(
                value.proof,
                approvalProof(credential, boundPort, "identify", nonce, ""),
              )
            )
              return invalidMessage();
            const serverNonce = NodeCrypto.randomUUID();
            challenge = {
              expected: approvalProof(credential, boundPort, "extension", nonce, serverNonce),
              ...(automatic ? { ticket: credential } : {}),
            };
            websocket.send(
              JSON.stringify({
                type: "host.challenge",
                nonce: serverNonce,
                proof: approvalProof(credential, boundPort, "desktop", nonce, serverNonce),
              }),
            );
            return;
          }
          if (options.requireHostApprovals && !challenge) return invalidMessage();
          if (
            value.type !== "hello" ||
            typeof value.version !== "number" ||
            !Number.isInteger(value.version) ||
            value.version < 1 ||
            value.version > CHROME_BRIDGE_PROTOCOL_VERSION ||
            typeof value.browser !== "string" ||
            value.browser.length < 1 ||
            value.browser.length > 64 ||
            (value.profile !== undefined &&
              (typeof value.profile !== "string" || value.profile.length > 128))
          ) {
            return invalidMessage();
          }
          if (challenge) {
            if (
              !matchesProof(value.proof, challenge.expected) ||
              (challenge.ticket && !consumePairingTicket(challenge.ticket, connection.origin))
            ) {
              return invalidMessage();
            }
            isAuthenticated = true;
            connection.authMode = challenge.ticket ? "automatic" : "manual";
          }
          if (!isAuthenticated) {
            if (consumePairingTicket(value.ticket, connection.origin)) {
              isAuthenticated = true;
              connection.authMode = "automatic";
            } else if (authorized(value.token, manualSecret)) {
              isAuthenticated = true;
              connection.authMode = "manual";
            } else {
              dropConnection(connection, "UNAUTHORIZED", "Invalid extension authentication token.");
              websocket.close(1008, "Unauthorized");
              return;
            }
          }
          if (extension && extension !== connection) {
            dropConnection(connection, "CONFLICT", "Another Chrome profile is already connected.");
            websocket.close(WS_CLOSE_CONFLICT, "Connected in another Chrome profile");
            return;
          }
          handshakingConnections.delete(connection);
          extension = connection;
          connection.hello = {
            type: "hello",
            version: value.version,
            browser: value.browser,
            ...(typeof value.profile === "string" ? { profile: value.profile } : {}),
            ...(typeof value.profileId === "string" &&
            /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(value.profileId)
              ? { profileId: value.profileId }
              : {}),
          };
          clearTimeout(connection.helloTimer);
          if (websocket.readyState === WebSocket.OPEN) {
            websocket.send(
              JSON.stringify({
                type: "hello_ack",
                version: CHROME_BRIDGE_PROTOCOL_VERSION,
              }),
            );
            // Reassert only the user's Stop, never a browser action. A failed
            // acknowledgement leaves the bridge closed to further actions.
            if (pendingStop) void confirmStop(pendingStop).catch(() => undefined);
            else if (cleanupPending.size) void readSessionsAfterStop(true).catch(() => undefined);
          }
          return;
        }

        if (extension !== connection) return invalidMessage();
        if (value.type === "access.state") {
          if (!challenge || !isAccessSnapshot(value.state)) return invalidMessage();
          connection.access = { ...value.state, connectionId: connection.connectionId };
          options.onAccessChanged?.();
          return;
        }
        if (value.type === "ping") {
          websocket.send(JSON.stringify({ type: "pong" }));
          return;
        }
        if (value.type === "pong") return;

        if (
          value.type !== "result" ||
          !validIdentity(value.id) ||
          (value.error !== undefined &&
            (!isRecord(value.error) ||
              typeof value.error.code !== "string" ||
              value.error.code.length > 128 ||
              typeof value.error.message !== "string" ||
              value.error.message.length > 8192)) ||
          ("result" in value && "error" in value)
        ) {
          return invalidMessage();
        }
        const command = pending.get(value.id);
        if (!command || command.connection !== connection || extension !== connection) return;
        pending.delete(value.id);
        clearTimeout(command.timer);
        if (isRecord(value.error)) {
          command.reject(
            bridgeProtocolError(value.error.code as string, value.error.message as string),
          );
        } else {
          command.resolve(value.result ?? null);
        }
      });
    });
  });

  const listenOn = (portToTry: number) =>
    new Promise<number>((resolve, reject) => {
      const onError = (error: NodeJS.ErrnoException) => {
        server.off("listening", onListening);
        reject(error);
      };
      const onListening = () => {
        server.off("error", onError);
        const address = server.address();
        if (typeof address === "object" && address) {
          resolve(address.port);
        } else {
          reject(new Error("Could not determine bound Chrome bridge port."));
        }
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(portToTry, "127.0.0.1");
    });

  try {
    boundPort = await listenOn(requestedPort);
  } catch (error) {
    if (
      options.fallbackToEphemeralPort &&
      requestedPort !== 0 &&
      (error as NodeJS.ErrnoException)?.code === "EADDRINUSE"
    ) {
      boundPort = await listenOn(0);
    } else {
      throw error;
    }
  }

  let closePromise: Promise<void> | undefined;
  return {
    port: boundPort,
    httpToken,
    token,
    getAccess: () => extension?.access ?? null,
    changeAccess: async (change) => {
      const current = extension?.access;
      if (
        !current ||
        current.connectionId !== change.connectionId ||
        (change.action === "decide" &&
          !current.pending.some((item) => item.requestId === change.requestId))
      ) {
        throw bridgeProtocolError("ACCESS_CHANGED", "This permission request is no longer active.");
      }
      // Never route this frame through parseCommand, the HTTP endpoint or a browser tool.
      await executeCommand({
        type: "host.access",
        id: NodeCrypto.randomUUID(),
        sessionId: "harness-desktop-control",
        operation: "host.access",
        args: { ...change },
        deadlineMs: Date.now() + 8_000,
      });
    },
    getStatus: () => ({
      cleanupPending: cleanupPending.size > 0,
      connected: Boolean(extension?.hello),
      browser: extension?.hello?.browser ?? null,
      profile: extension?.hello?.profile ?? null,
      pairingMode: extension?.hello ? extension.authMode : null,
    }),
    execute: (input) =>
      executeCommand(
        parseCommand({
          sessionId: input.sessionId,
          operation: input.operation,
          args: input.args ?? {},
          ...(input.deadlineMs === undefined ? {} : { deadlineMs: input.deadlineMs }),
        }),
      ),
    stopAllSessions: async () => {
      const request = Symbol();
      pendingStop = request;
      const now = Date.now();
      for (const id of activeSessions.keys()) rememberStopped(id, now, true);
      // Immediately reject any in-flight agent commands in the bridge and mark their sessions stopped.
      // Exclude desktop-internal observation requests so Settings status polling keeps working.
      for (const [id, command] of pending) {
        if (DESKTOP_INTERNAL_SESSION_IDS.has(command.sessionId)) continue;
        rememberStopped(command.sessionId, now, true);
        clearTimeout(command.timer);
        pending.delete(id);
        command.reject(
          bridgeProtocolError(
            "SESSION_STOPPED",
            "The user stopped this Chrome browser task. Ask the user before resuming.",
          ),
        );
      }
      await confirmStop(request);
    },
    close: () => {
      closePromise ??= (async () => {
        closing = true;
        for (const candidate of handshakingConnections) {
          dropConnection(candidate, "BRIDGE_CLOSED", "The browser bridge is closing.");
        }
        if (extension) {
          dropConnection(extension, "BRIDGE_CLOSED", "The browser bridge is closing.");
        }
        for (const client of sockets.clients) {
          client.terminate();
        }
        await new Promise<void>((resolve, reject) =>
          sockets.close((error) => (error ? reject(error) : resolve())),
        );
        await new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        );
      })();
      return closePromise;
    },
  };
}

function resolveChromeExtensionDirectory(
  environment: Pick<
    DesktopEnvironment.DesktopEnvironment["Service"],
    "isPackaged" | "resourcesPath" | "appRoot" | "path"
  >,
  configuredPath: string | undefined = process.env[CHROME_EXTENSION_DIR_ENV],
): string {
  const override = configuredPath?.trim();
  if (override && !environment.isPackaged) return environment.path.resolve(override);
  return environment.isPackaged
    ? environment.path.join(environment.resourcesPath, "chrome-extension")
    : environment.path.join(
        environment.appRoot,
        "apps",
        "desktop",
        "resources",
        "chrome-extension",
      );
}

function resolveStableChromeExtensionDirectory(
  environment: Pick<DesktopEnvironment.DesktopEnvironment["Service"], "stateDir" | "path">,
): string {
  return environment.path.join(environment.stateDir, "chrome-extension");
}

async function isRegularFile(filePath: string): Promise<boolean> {
  try {
    const stat = await NodeFSP.stat(filePath);
    return stat.isFile();
  } catch {
    return false;
  }
}

async function syncDirectoryContents(sourceDir: string, targetDir: string): Promise<void> {
  await NodeFSP.mkdir(targetDir, { recursive: true });
  const sourceEntries = await NodeFSP.readdir(sourceDir, { withFileTypes: true });
  const expectedNames = new Set<string>();

  for (const entry of sourceEntries) {
    if (entry.isSymbolicLink()) continue;
    expectedNames.add(entry.name);
    const sourcePath = NodePath.join(sourceDir, entry.name);
    const targetPath = NodePath.join(targetDir, entry.name);
    if (entry.isDirectory()) {
      await syncDirectoryContents(sourcePath, targetPath);
      continue;
    }
    if (!entry.isFile()) continue;
    const sourceBytes = await NodeFSP.readFile(sourcePath);
    const existingBytes = await NodeFSP.readFile(targetPath).catch(() => null);
    if (existingBytes !== null && existingBytes.equals(sourceBytes)) {
      continue;
    }
    const temporary = NodePath.join(targetDir, `.tmp-${NodeCrypto.randomUUID()}`);
    try {
      const handle = await NodeFSP.open(temporary, "wx", 0o644);
      try {
        await handle.writeFile(sourceBytes);
        await handle.sync();
      } finally {
        await handle.close();
      }
      await NodeFSP.rename(temporary, targetPath);
    } finally {
      await NodeFSP.unlink(temporary).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
    }
  }

  const targetEntries = await NodeFSP.readdir(targetDir, { withFileTypes: true });
  for (const entry of targetEntries) {
    if (expectedNames.has(entry.name) || entry.name.startsWith(".tmp-")) continue;
    await NodeFSP.rm(NodePath.join(targetDir, entry.name), { recursive: true, force: true });
  }
}

async function syncStableChromeExtensionDirectory(
  sourceDir: string,
  targetDir: string,
): Promise<{ readonly path: string; readonly synced: boolean } | null> {
  if (!(await isRegularFile(NodePath.join(sourceDir, "manifest.json")))) {
    return null;
  }
  try {
    await syncDirectoryContents(sourceDir, targetDir);
    if (await isRegularFile(NodePath.join(targetDir, "manifest.json"))) {
      return { path: targetDir, synced: true };
    }
  } catch {
    return { path: sourceDir, synced: false };
  }
  return { path: sourceDir, synced: false };
}

export function resolveChromeBridgeRuntimeFile(
  environment: Pick<DesktopEnvironment.DesktopEnvironment["Service"], "baseDir" | "path">,
): string {
  return environment.path.join(environment.baseDir, "runtime", RUNTIME_BRIDGE_FILENAME);
}

export class DesktopChromeBridge extends Context.Service<
  DesktopChromeBridge,
  {
    readonly start: Effect.Effect<void, DesktopChromeBridgeError>;
    readonly stop: Effect.Effect<void, DesktopChromeBridgeError>;
    readonly runtimeBridgeFilePath: string;
    readonly getAccess: Effect.Effect<DesktopChromeAccessState | null>;
    readonly changeAccess: (
      change: DesktopChromeAccessChange,
    ) => Effect.Effect<void, DesktopChromeBridgeError>;
    readonly onAccessChanged: (listener: () => void) => () => void;
    readonly getExtensionPath: Effect.Effect<string | null>;
    readonly getState: (
      enabled: boolean,
    ) => Effect.Effect<DesktopChromeBrowserState, DesktopChromeBridgeError>;
    readonly getPairingDetails: Effect.Effect<
      DesktopChromeBrowserPairingDetails | null,
      DesktopChromeBridgeError
    >;
    readonly stopAllTasks: (
      enabled: boolean,
    ) => Effect.Effect<DesktopChromeBrowserState, DesktopChromeBridgeError>;
    readonly testConnection: Effect.Effect<
      DesktopChromeBrowserTestResult,
      DesktopChromeBridgeError
    >;
  }
>()("@t3tools/desktop/chromeBrowser/DesktopChromeBridge") {}

const isDesktopChromeBridgeError = Schema.is(DesktopChromeBridgeError);

const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const extensionIdentity = resolveChromeExtensionIdentity(environment.isPackaged);
  const listeners = new Set<() => void>();
  const runningRef = yield* Ref.make<RunningChromeBridge | undefined>(undefined);
  const lastErrorRef = yield* Ref.make<string | null>(null);
  const nativeHostRegisteredRef = yield* Ref.make(false);
  const nativeHostErrorRef = yield* Ref.make<string | null>(null);
  const nativeHostHeldRef = yield* Ref.make(false);
  const serviceScope = yield* Effect.scope;
  const syncedExtensionPathRef = yield* Ref.make<string | null | undefined>(undefined);
  const lifecycleSemaphore = yield* Semaphore.make(1);
  const extensionSyncSemaphore = yield* Semaphore.make(1);
  const persistedFile = environment.path.join(
    environment.stateDir,
    CONNECTION_DIRNAME,
    CONNECTION_FILENAME,
  );
  const runtimeBridgeFilePath = resolveChromeBridgeRuntimeFile(environment);
  const bundledExtensionDirectory = resolveChromeExtensionDirectory(environment);
  const stableExtensionDirectory = resolveStableChromeExtensionDirectory(environment);
  const nativeHostHomeDir = environment.homeDirectory || NodeOS.homedir();
  const nativeHostXdgConfigHome =
    nativeHostHomeDir !== NodeOS.homedir()
      ? NodePath.join(nativeHostHomeDir, ".config")
      : undefined;

  const getExtensionPath = extensionSyncSemaphore.withPermits(1)(
    Effect.gen(function* () {
      if (!environment.isPackaged) {
        const available = yield* Effect.tryPromise({
          try: () => isRegularFile(NodePath.join(bundledExtensionDirectory, "manifest.json")),
          catch: () => false,
        }).pipe(Effect.orElseSucceed(() => false));
        return available ? bundledExtensionDirectory : null;
      }
      const cached = yield* Ref.get(syncedExtensionPathRef);
      if (cached !== undefined) {
        if (cached === null) return null;
        const stillExists = yield* Effect.tryPromise({
          try: () => isRegularFile(NodePath.join(cached, "manifest.json")),
          catch: () => false,
        }).pipe(Effect.orElseSucceed(() => false));
        if (stillExists) return cached;
      }
      const resolved = yield* Effect.tryPromise({
        try: () =>
          syncStableChromeExtensionDirectory(bundledExtensionDirectory, stableExtensionDirectory),
        catch: () => null,
      }).pipe(Effect.orElseSucceed(() => null));
      if (resolved === null) {
        yield* Ref.set(syncedExtensionPathRef, null);
        return null;
      }
      if (resolved.synced) {
        yield* Ref.set(syncedExtensionPathRef, resolved.path);
      }
      return resolved.path;
    }),
  );

  const removeRuntimePointer = Effect.tryPromise({
    try: () =>
      NodeFSP.unlink(runtimeBridgeFilePath).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      }),
    catch: () => undefined,
  }).pipe(Effect.ignore);

  const stop = lifecycleSemaphore
    .withPermits(1)(
      Effect.gen(function* () {
        const existing = yield* Ref.getAndSet(runningRef, undefined);
        yield* removeRuntimePointer;
        const cleanupNativeHost = Effect.gen(function* () {
          yield* Effect.tryPromise({
            try: () =>
              unregisterNativeMessagingHost({
                stateDir: environment.stateDir,
                hostName: extensionIdentity.nativeHostName,
                platform: environment.platform,
                homeDir: nativeHostHomeDir,
                ...(nativeHostXdgConfigHome !== undefined
                  ? { xdgConfigHome: nativeHostXdgConfigHome }
                  : {}),
              }),
            catch: () => undefined,
          }).pipe(Effect.ignore);
          yield* Ref.set(nativeHostRegisteredRef, false);
          yield* Ref.set(nativeHostErrorRef, null);
          yield* Ref.set(nativeHostHeldRef, false);
        });
        yield* (
          existing !== undefined
            ? Effect.tryPromise({
                try: () => existing.close(),
                catch: (cause) => new DesktopChromeBridgeError({ operation: "stop", cause }),
              })
            : Effect.void
        ).pipe(Effect.ensuring(cleanupNativeHost));
        yield* Ref.set(lastErrorRef, null);
      }),
    )
    .pipe(Effect.withSpan("desktop.chromeBrowser.stop"));

  const registerNativeHost = Effect.gen(function* () {
    const result = yield* Effect.promise(() =>
      registerNativeMessagingHost({
        stateDir: environment.stateDir,
        bridgeFilePath: runtimeBridgeFilePath,
        execPath: process.execPath,
        identity: extensionIdentity,
        platform: environment.platform,
        homeDir: nativeHostHomeDir,
        ...(nativeHostXdgConfigHome !== undefined
          ? { xdgConfigHome: nativeHostXdgConfigHome }
          : {}),
      }),
    );
    yield* Ref.set(nativeHostRegisteredRef, result.registered);
    yield* Ref.set(nativeHostErrorRef, result.error);
    yield* Ref.set(nativeHostHeldRef, result.heldByOtherApp);
    return result.heldByOtherApp;
  });

  /** Connects this app once the other one quits or turns Chrome off. */
  const registerWhenReleased = Effect.fn("desktop.chromeBrowser.registerWhenReleased")(
    function* (bridge: RunningChromeBridge) {
      return (yield* Ref.get(runningRef)) === bridge && (yield* registerNativeHost);
    },
    (attempt) =>
      attempt.pipe(
        lifecycleSemaphore.withPermits(1),
        Effect.delay(NATIVE_HOST_RETRY_DELAY),
        Effect.repeat({ while: (held) => held }),
      ),
  );

  const start = lifecycleSemaphore
    .withPermits(1)(
      Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const existing = yield* Ref.get(runningRef);
          if (existing !== undefined) return;
          const started = yield* restore(
            Effect.tryPromise({
              try: async () => {
                const previous = await readPrivateJsonFile(persistedFile, environment.platform);
                return startChromeBridgeServer({
                  port: previous?.port ?? extensionIdentity.defaultPort,
                  ...(previous?.token !== undefined ? { token: previous.token } : {}),
                  requireHostApprovals: true,
                  onAccessChanged: () => {
                    for (const listener of listeners) listener();
                  },
                  fallbackToEphemeralPort: true,
                  allowedOrigins: extensionIdentity.allowedOrigins,
                  requirePinnedOrigin: extensionIdentity.requirePinnedOrigin,
                });
              },
              catch: (cause) => new DesktopChromeBridgeError({ operation: "start", cause }),
            }),
          ).pipe(
            Effect.tapError((error) =>
              removeRuntimePointer.pipe(
                Effect.andThen(
                  Ref.set(
                    lastErrorRef,
                    error.cause instanceof Error
                      ? error.cause.message
                      : "Could not start Chrome bridge.",
                  ),
                ),
              ),
            ),
          );
          yield* Effect.tryPromise({
            try: async () => {
              await writePrivateJsonFile(
                persistedFile,
                {
                  port: started.port,
                  token: started.token,
                },
                environment.platform,
              );
              await writePrivateJsonFile(
                runtimeBridgeFilePath,
                {
                  port: started.port,
                  httpToken: started.httpToken,
                },
                environment.platform,
              );
            },
            catch: (cause) => new DesktopChromeBridgeError({ operation: "start", cause }),
          }).pipe(
            Effect.onExit((exit) => {
              if (exit._tag === "Success") return Effect.void;
              const failReason = exit.cause.reasons.find(
                (reason) => reason._tag === "Fail" && isDesktopChromeBridgeError(reason.error),
              );
              const message =
                failReason &&
                failReason._tag === "Fail" &&
                isDesktopChromeBridgeError(failReason.error) &&
                failReason.error.cause instanceof Error
                  ? failReason.error.cause.message
                  : "Could not start Chrome bridge.";
              return Effect.promise(() => started.close().catch(() => undefined)).pipe(
                Effect.andThen(removeRuntimePointer),
                Effect.andThen(Ref.set(lastErrorRef, message)),
              );
            }),
          );
          const heldByOtherApp = yield* registerNativeHost;
          yield* Ref.set(runningRef, started);
          yield* Ref.set(lastErrorRef, null);
          if (heldByOtherApp) {
            yield* registerWhenReleased(started).pipe(
              Effect.interruptible,
              Effect.forkIn(serviceScope),
            );
          }
        }),
      ).pipe(Effect.tap(() => getExtensionPath.pipe(Effect.ignore))),
    )
    .pipe(Effect.withSpan("desktop.chromeBrowser.start"));

  yield* Effect.addFinalizer(() => stop.pipe(Effect.ignore));

  const readActiveSessionCount = Effect.fn("desktop.chromeBrowser.readActiveSessionCount")(
    function* (bridge: RunningChromeBridge) {
      const now = yield* Clock.currentTimeMillis;
      return yield* Effect.tryPromise({
        try: async () => {
          const sessions = await bridge.execute({
            sessionId: "harness-desktop-status",
            operation: "session.list",
            args: {},
            deadlineMs: now + 2_000,
          });
          return Array.isArray(sessions)
            ? sessions.filter(
                (entry) =>
                  isRecord(entry) && entry.ended !== true && typeof entry.sessionId === "string",
              ).length
            : 0;
        },
        catch: () => 0,
      }).pipe(Effect.orElseSucceed(() => 0));
    },
  );

  const getState = Effect.fn("desktop.chromeBrowser.getState")(function* (enabled: boolean) {
    const bridge = yield* Ref.get(runningRef);
    const extensionPath = yield* getExtensionPath;
    const error = yield* Ref.get(lastErrorRef);
    const nativeHostRegistered = yield* Ref.get(nativeHostRegisteredRef);
    const nativeHostError = yield* Ref.get(nativeHostErrorRef);
    const nativeHostHeldByOtherApp = yield* Ref.get(nativeHostHeldRef);
    const status = bridge?.getStatus();
    const activeSessionCount =
      bridge && status?.connected ? yield* readActiveSessionCount(bridge) : 0;
    return {
      enabled,
      running: bridge !== undefined,
      connected: status?.connected ?? false,
      browser: status?.browser ?? null,
      profile: status?.profile ?? null,
      port: bridge?.port ?? null,
      extensionAvailable: extensionPath !== null,
      extensionPath,
      distribution: extensionIdentity.distribution,
      storeUrl: extensionIdentity.storeUrl,
      pairingMode: status?.pairingMode ?? null,
      nativeHostRegistered,
      nativeHostError,
      nativeHostHeldByOtherApp,
      activeSessionCount,
      cleanupPending: bridge?.getStatus().cleanupPending ?? false,
      pendingAccessCount: bridge?.getAccess()?.pending.length ?? 0,
      error,
    } satisfies DesktopChromeBrowserState;
  });

  const getPairingDetails = Effect.gen(function* () {
    const bridge = yield* Ref.get(runningRef);
    if (!bridge) return null;
    const extensionPath = yield* getExtensionPath;
    return {
      port: bridge.port,
      token: bridge.token,
      extensionPath,
    } satisfies DesktopChromeBrowserPairingDetails;
  }).pipe(Effect.withSpan("desktop.chromeBrowser.getPairingDetails"));

  const stopAllTasks = Effect.fn("desktop.chromeBrowser.stopAllTasks")(function* (
    enabled: boolean,
  ) {
    const bridge = yield* Ref.get(runningRef);
    if (!bridge) {
      return yield* new DesktopChromeBridgeError({
        operation: "command",
        cause: "Chrome bridge is off.",
      });
    }
    yield* Effect.tryPromise({
      try: () => bridge.stopAllSessions(),
      catch: (cause) => new DesktopChromeBridgeError({ operation: "command", cause }),
    });
    return yield* getState(enabled);
  });

  const testConnection = Effect.gen(function* () {
    const bridge = yield* Ref.get(runningRef);
    if (!bridge) {
      return {
        ok: false,
        connected: false,
        browser: null,
        tabCount: null,
        message: "Chrome background browser is off. Turn it on first.",
      } satisfies DesktopChromeBrowserTestResult;
    }
    const status = bridge.getStatus();
    if (!status.connected) {
      return {
        ok: false,
        connected: false,
        browser: null,
        tabCount: null,
        message: `Bridge is listening on port ${bridge.port}, waiting for the TritonAI Browser Chrome extension to connect.`,
      } satisfies DesktopChromeBrowserTestResult;
    }
    const probeSessionId = `harness-probe-${NodeCrypto.randomUUID().slice(0, 8)}`;
    const runProbe = Effect.gen(function* () {
      const startNow = yield* Clock.currentTimeMillis;
      yield* Effect.tryPromise({
        try: () =>
          bridge.execute({
            sessionId: probeSessionId,
            operation: "session.start",
            args: { name: "Connection test" },
            deadlineMs: startNow + 5_000,
          }),
        catch: (cause) => new DesktopChromeBridgeError({ operation: "command", cause }),
      });
      const listNow = yield* Clock.currentTimeMillis;
      const tabs = yield* Effect.tryPromise({
        try: () =>
          bridge.execute({
            sessionId: probeSessionId,
            operation: "tabs.list",
            args: { limit: 1 },
            deadlineMs: listNow + 5_000,
          }),
        catch: (cause) => new DesktopChromeBridgeError({ operation: "command", cause }),
      });
      const total = isRecord(tabs) && typeof tabs.total === "number" ? tabs.total : 0;
      return {
        ok: true,
        connected: true,
        browser: status.browser ?? "Chrome",
        tabCount: total,
        message: `Connected to ${status.browser ?? "Chrome"} (${total} open ${total === 1 ? "tab" : "tabs"}). Ready for background browser tasks.`,
      } satisfies DesktopChromeBrowserTestResult;
    }).pipe(
      Effect.ensuring(
        Effect.gen(function* () {
          const endNow = yield* Clock.currentTimeMillis;
          yield* Effect.tryPromise({
            try: () =>
              bridge.execute({
                sessionId: probeSessionId,
                operation: "session.end",
                args: {},
                deadlineMs: endNow + 5_000,
              }),
            catch: (cause) => new DesktopChromeBridgeError({ operation: "command", cause }),
          }).pipe(Effect.ignore);
        }),
      ),
    );
    return yield* runProbe.pipe(
      Effect.catch((error) =>
        Effect.succeed({
          ok: false,
          connected: true,
          browser: status.browser,
          tabCount: null,
          message:
            error.cause instanceof Error ? error.cause.message : "Chrome connection test failed.",
        } satisfies DesktopChromeBrowserTestResult),
      ),
    );
  }).pipe(Effect.withSpan("desktop.chromeBrowser.testConnection"));

  return DesktopChromeBridge.of({
    start,
    stop,
    runtimeBridgeFilePath,
    getExtensionPath,
    onAccessChanged: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getAccess: Ref.get(runningRef).pipe(Effect.map((bridge) => bridge?.getAccess() ?? null)),
    changeAccess: Effect.fn("DesktopChromeBridge.changeAccess")(function* (
      change: DesktopChromeAccessChange,
    ) {
      const bridge = yield* Ref.get(runningRef);
      if (!bridge)
        return yield* new DesktopChromeBridgeError({
          operation: "command",
          cause: "Chrome disconnected.",
        });
      yield* Effect.tryPromise({
        try: () => bridge.changeAccess(change),
        catch: (cause) => new DesktopChromeBridgeError({ operation: "command", cause }),
      });
    }),
    getState,
    getPairingDetails,
    stopAllTasks,
    testConnection,
  });
});

export const layer = Layer.effect(DesktopChromeBridge, make);
