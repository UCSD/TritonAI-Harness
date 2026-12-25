// @effect-diagnostics nodeBuiltinImport:off -- Reads private local bridge file and calls loopback Chrome bridge.
import {
  ChromeBrowserToolError,
  type ChromeBrowserScreenshotResult,
  ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";

import * as ServerConfig from "../config.ts";

const isChromeBrowserToolError = Schema.is(ChromeBrowserToolError);
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

interface BridgeConnection {
  readonly port: number;
  readonly httpToken: string;
}

interface SessionSource {
  profileId?: string;
}

// The server only persists a per-task tag, never a reusable profile identifier.
function ownerTag(sessionId: string, source: SessionSource): string | undefined {
  return source.profileId
    ? NodeCrypto.createHash("sha256")
        .update(sessionId + ":" + source.profileId)
        .digest("hex")
    : undefined;
}

interface ThreadChromeSession {
  readonly owner?: string | undefined;
  readonly sessionId: string;
  readonly started: boolean;
  readonly stopped: boolean;
}

interface ThreadChromeSessionSnapshot extends SessionSource {
  readonly listed: boolean;
  readonly activeIds: ReadonlyArray<string>;
  readonly stoppedIds: ReadonlyArray<string>;
  readonly lastStopAt?: number;
}

const MAX_ACKNOWLEDGED_STOP_THREADS = 256;
const MAX_ACKNOWLEDGED_STOPS_PER_THREAD = 256;
const MAX_PENDING_CLEANUPS = 4096;
const SAVE_RETRY = Schedule.exponential("1 second").pipe(
  Schedule.modifyDelay(({ duration }) =>
    Effect.succeed(Duration.min(duration, Duration.minutes(1))),
  ),
);
// A cleanup record contains a 32-character task ID, a 64-character owner
// tag and JSON punctuation. Leave room for every record and the final newline.
const MAX_CLEANUP_BYTES = MAX_PENDING_CLEANUPS * 128;

function hasUnacknowledgedStoppedSession(
  stoppedIds: ReadonlyArray<string>,
  acknowledgedStoppedIds: ReadonlySet<string> | undefined,
): boolean {
  if (stoppedIds.length === 0) return false;
  if (!acknowledgedStoppedIds) return true;
  return stoppedIds.some((sessionId) => !acknowledgedStoppedIds.has(sessionId));
}

async function readPrivateState(
  filePath: string,
  platform: NodeJS.Platform,
  maxBytes = 262144,
): Promise<unknown> {
  try {
    const handle = await NodeFSP.open(
      filePath,
      NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW,
    );
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > maxBytes) return null;
      if (platform !== "win32" && (stat.mode & 0o077) !== 0) return null;
      const parsed: unknown = JSON.parse(await handle.readFile("utf8"));
      return parsed;
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

// Records are opaque task IDs with the owner tag of the Chrome profile holding them.
async function readTaskRecords(filePath: string, platform: NodeJS.Platform) {
  const saved = await readPrivateState(filePath, platform, MAX_CLEANUP_BYTES);
  const records = new Map<string, string | undefined>();
  if (!Array.isArray(saved)) return records;
  for (const entry of saved.slice(-MAX_PENDING_CLEANUPS)) {
    const [id, owner] = Array.isArray(entry) ? entry : [entry];
    if (typeof id !== "string" || !/^t3-[a-f0-9]{20}(?:-[a-f0-9]{8})?$/u.test(id)) continue;
    records.set(id, typeof owner === "string" && /^[a-f0-9]{64}$/u.test(owner) ? owner : undefined);
  }
  return records;
}

async function readStopAcksFile(
  filePath: string,
  platform: NodeJS.Platform,
): Promise<Map<ThreadId, ReadonlySet<string>>> {
  const result = new Map<ThreadId, ReadonlySet<string>>();
  const parsed = await readPrivateState(filePath, platform);
  if (!isRecord(parsed)) return result;
  for (const [rawThreadId, rawIds] of Object.entries(parsed)) {
    if (result.size >= MAX_ACKNOWLEDGED_STOP_THREADS) break;
    if (!rawThreadId || !Array.isArray(rawIds)) continue;
    const ids = new Set<string>();
    for (const entry of rawIds) {
      if (ids.size >= MAX_ACKNOWLEDGED_STOPS_PER_THREAD) break;
      if (typeof entry === "string" && entry.length > 0 && entry.length <= 160) {
        ids.add(entry);
      }
    }
    if (ids.size > 0) {
      result.set(ThreadId.make(rawThreadId), ids);
    }
  }
  return result;
}

async function writeStopAcksFile(
  filePath: string,
  acknowledgedByThread: ReadonlyMap<ThreadId, ReadonlySet<string>>,
): Promise<void> {
  const payload: Record<string, string[]> = {};
  let threadCount = 0;
  for (const [threadId, ids] of acknowledgedByThread) {
    if (threadCount >= MAX_ACKNOWLEDGED_STOP_THREADS) break;
    if (ids.size === 0) continue;
    payload[threadId] = Array.from(ids).slice(-MAX_ACKNOWLEDGED_STOPS_PER_THREAD);
    threadCount += 1;
  }
  await writePrivateState(filePath, payload);
}

async function writePrivateState(filePath: string, payload: unknown) {
  const directory = NodePath.dirname(filePath);
  await NodeFSP.mkdir(directory, { recursive: true });
  const temporary = NodePath.join(directory, `.tmp-chrome-state-${NodeCrypto.randomUUID()}.json`);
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

function threadSessionPrefix(threadId: ThreadId): string {
  const digest = NodeCrypto.createHash("sha256").update(threadId).digest("hex").slice(0, 20);
  return `t3-${digest}`;
}

function createThreadSessionId(threadId: ThreadId): string {
  return `${threadSessionPrefix(threadId)}-${NodeCrypto.randomUUID().slice(0, 8)}`;
}

function matchesThreadSession(sessionId: string, threadId: ThreadId): boolean {
  const prefix = threadSessionPrefix(threadId);
  return sessionId === prefix || sessionId.startsWith(`${prefix}-`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validBridgeConnection(value: unknown): value is BridgeConnection {
  if (!isRecord(value)) return false;
  const { port, httpToken } = value;
  return (
    typeof port === "number" &&
    Number.isInteger(port) &&
    port > 0 &&
    port <= 65535 &&
    typeof httpToken === "string" &&
    /^[\x21-\x7e]{32,256}$/u.test(httpToken)
  );
}

async function readBridgePointer(
  filePath: string,
  platform: NodeJS.Platform,
): Promise<BridgeConnection | null> {
  try {
    const dirStat = await NodeFSP.lstat(NodePath.dirname(filePath));
    if (!dirStat.isDirectory()) return null;
    if (platform !== "win32" && (dirStat.mode & 0o077) !== 0) return null;
    const handle = await NodeFSP.open(
      filePath,
      NodeFS.constants.O_RDONLY | NodeFS.constants.O_NOFOLLOW,
    );
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > 4096) return null;
      if (platform !== "win32" && (stat.mode & 0o077) !== 0) return null;
      const parsed: unknown = JSON.parse(await handle.readFile("utf8"));
      return validBridgeConnection(parsed) ? parsed : null;
    } finally {
      await handle.close();
    }
  } catch {
    return null;
  }
}

const SESSION_STOPPED_MESSAGE =
  "The user stopped this Chrome browser task. Stop Chrome automation for this turn and ask the user before resuming.";
const RESUME_CHECK_FAILED_MESSAGE =
  "Chrome browsing is stopped. Harness could not check for a previous Stop when this turn began. Ask the user to send a new message with Chrome connected before resuming. Do not retry automatically.";

function formatBridgeError(code: string, message: string): ChromeBrowserToolError {
  if (code === "SESSION_STOPPED") {
    return new ChromeBrowserToolError({
      code,
      message: SESSION_STOPPED_MESSAGE,
    });
  }
  if (code === "SITE_ACCESS_DENIED" || code === "SITE_BLOCKED") {
    return new ChromeBrowserToolError({
      code,
      message:
        "Chrome access was denied or blocked. Stop this action. Do not retry or use another browser without a new user request.",
    });
  }
  if (code === "SITE_ACCESS_REQUIRED") {
    return new ChromeBrowserToolError({
      code,
      message:
        "Review the website request in TritonAI Harness. Do not call chrome_finish while it is pending. After approval, retry chrome_open or chrome_use only if no tab was opened or claimed. Otherwise, inspect the existing task tab before retrying an action. No action was replayed.",
    });
  }
  if (code === "EXTENSION_DISCONNECTED") {
    return new ChromeBrowserToolError({
      code,
      message:
        "Chrome is not connected to the TritonAI Browser bridge. Ask the user to verify Chrome is open and connected in Settings > Browser > Chrome background browser.",
    });
  }
  return new ChromeBrowserToolError({ code, message });
}

function authenticateBridge(
  connection: BridgeConnection,
  agent: NodeHttp.Agent,
  timeoutMs: number,
) {
  return Effect.callback<NodeHttp.IncomingMessage["socket"], ChromeBrowserToolError>((resume) => {
    const nonce = NodeCrypto.randomBytes(32).toString("hex");
    const expected = NodeCrypto.createHmac("sha256", connection.httpToken)
      .update("chrome-http:" + nonce)
      .digest();
    const fail = () =>
      resume(
        Effect.fail(
          new ChromeBrowserToolError({
            code: "BRIDGE_UNREACHABLE",
            message: "Could not verify the local Chrome bridge. Reconnect Chrome in Harness.",
          }),
        ),
      );
    const probe = NodeHttp.request(
      {
        agent,
        host: "127.0.0.1",
        port: connection.port,
        method: "HEAD",
        path: "/auth",
        headers: { "x-tritonai-nonce": nonce },
        timeout: Math.min(timeoutMs, 2500),
      },
      (response) => {
        const socket = response.socket;
        const proof = response.headers["x-tritonai-proof"];
        response.on("error", fail);
        response.on("end", () => {
          if (
            response.statusCode !== 204 ||
            typeof proof !== "string" ||
            !/^[0-9a-f]{64}$/u.test(proof) ||
            !NodeCrypto.timingSafeEqual(expected, Buffer.from(proof, "hex"))
          ) {
            fail();
            return;
          }
          resume(Effect.succeed(socket));
        });
        response.resume();
      },
    );
    probe.on("timeout", () => probe.destroy(new Error("Bridge verification timed out.")));
    probe.on("error", fail);
    probe.end();
    return Effect.sync(() => {
      probe.destroy();
    });
  });
}

function callBridgeHttp(
  connection: BridgeConnection,
  method: "GET" | "POST",
  path: string,
  body?: unknown,
  timeoutMs = 60_000,
  source?: SessionSource,
): Effect.Effect<unknown, ChromeBrowserToolError> {
  // A crash can leave the pointer behind. Prove the desktop is present on
  // this exact socket before sending a credential or any tool arguments.
  return Effect.acquireUseRelease(
    Effect.sync(() => new NodeHttp.Agent({ keepAlive: true, maxSockets: 1 })),
    (agent) =>
      authenticateBridge(connection, agent, timeoutMs).pipe(
        Effect.flatMap((verified) =>
          callVerifiedBridge(connection, agent, verified, method, path, body, timeoutMs, source),
        ),
      ),
    (agent) => Effect.sync(() => agent.destroy()),
  );
}

function callVerifiedBridge(
  connection: BridgeConnection,
  agent: NodeHttp.Agent,
  verified: NodeHttp.IncomingMessage["socket"],
  method: "GET" | "POST",
  path: string,
  body: unknown,
  timeoutMs: number,
  source?: SessionSource,
) {
  return Effect.callback<unknown, ChromeBrowserToolError>((resume) => {
    const payload = body === undefined ? undefined : encodeJson(body);
    const request = NodeHttp.request(
      {
        agent,
        host: "127.0.0.1",
        port: connection.port,
        method,
        path,
        timeout: timeoutMs,
        headers:
          payload === undefined
            ? {}
            : {
                "content-type": "application/json",
                "content-length": Buffer.byteLength(payload),
              },
      },
      (response) => {
        const chunks: Buffer[] = [];
        let settled = false;
        const finish = (effect: Effect.Effect<unknown, ChromeBrowserToolError>) => {
          if (settled) return;
          settled = true;
          resume(effect);
        };
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("error", () => {
          finish(
            Effect.fail(
              new ChromeBrowserToolError({
                code: "BRIDGE_UNREACHABLE",
                message:
                  "The local Chrome bridge connection closed before completing the response.",
              }),
            ),
          );
        });
        response.on("close", () => {
          if (!response.complete) {
            finish(
              Effect.fail(
                new ChromeBrowserToolError({
                  code: "BRIDGE_UNREACHABLE",
                  message:
                    "The local Chrome bridge connection closed before completing the response.",
                }),
              ),
            );
          }
        });
        response.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let parsed: unknown = null;
          try {
            parsed = text ? JSON.parse(text) : null;
          } catch {
            finish(
              Effect.fail(
                new ChromeBrowserToolError({
                  code: "INVALID_RESPONSE",
                  message: "The local Chrome bridge returned an invalid response.",
                }),
              ),
            );
            return;
          }
          const statusCode = response.statusCode ?? 500;
          if (statusCode < 200 || statusCode >= 300) {
            const errorObj = isRecord(parsed) && isRecord(parsed.error) ? parsed.error : undefined;
            const code = typeof errorObj?.code === "string" ? errorObj.code : "BRIDGE_ERROR";
            const message =
              typeof errorObj?.message === "string"
                ? errorObj.message
                : `Chrome bridge request failed (${statusCode}).`;
            finish(Effect.fail(formatBridgeError(code, message)));
            return;
          }
          if (
            source &&
            isRecord(parsed) &&
            typeof parsed.profileId === "string" &&
            /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(parsed.profileId)
          ) {
            source.profileId = parsed.profileId;
          }
          finish(Effect.succeed(isRecord(parsed) && "result" in parsed ? parsed.result : parsed));
        });
      },
    );
    request.on("timeout", () => {
      request.destroy();
      resume(
        Effect.fail(
          new ChromeBrowserToolError({
            code: "TIMEOUT",
            message:
              "The Chrome browser command timed out. Its action may have completed; inspect the page before retrying.",
          }),
        ),
      );
    });
    request.on("error", () => {
      resume(
        Effect.fail(
          new ChromeBrowserToolError({
            code: "BRIDGE_UNREACHABLE",
            message:
              "The local Chrome bridge is not running. Enable Chrome background browser in Settings > Browser.",
          }),
        ),
      );
    });
    request.once("socket", (socket) => {
      if (socket !== verified || socket.destroyed) {
        request.destroy(new Error("Chrome bridge socket changed after verification."));
        return;
      }
      request.setHeader("authorization", `Bearer ${connection.httpToken}`);
      request.end(payload);
    });
    return Effect.sync(() => {
      request.destroy();
    });
  });
}

export class ChromeBrowserService extends Context.Service<
  ChromeBrowserService,
  {
    readonly isConfigured: Effect.Effect<boolean>;
    readonly status: (
      threadId: ThreadId,
      options?: {
        readonly includeTabs?: boolean | undefined;
      },
    ) => Effect.Effect<unknown, ChromeBrowserToolError>;
    readonly execute: (input: {
      readonly threadId: ThreadId;
      readonly threadTitle?: string | undefined;
      readonly operation: string;
      readonly args?: Record<string, unknown>;
      readonly autoStart?: boolean;
      readonly timeoutMs?: number;
    }) => Effect.Effect<unknown, ChromeBrowserToolError>;
    readonly screenshot: (input: {
      readonly threadId: ThreadId;
      readonly threadTitle?: string | undefined;
      readonly tabId: number;
      readonly format?: "png" | "jpeg" | undefined;
      readonly fullPage?: boolean | undefined;
    }) => Effect.Effect<ChromeBrowserScreenshotResult, ChromeBrowserToolError>;
    readonly finishThread: (input: {
      readonly threadId: ThreadId;
      readonly keepTabs?: ReadonlyArray<{
        readonly tabId: number;
        readonly disposition: "deliverable" | "handoff" | "temporary";
      }>;
      readonly releaseTabIds?: ReadonlyArray<number>;
      readonly closeTabIds?: ReadonlyArray<number>;
    }) => Effect.Effect<unknown, ChromeBrowserToolError>;
    readonly clearUserStop: (
      threadId: ThreadId,
      submittedAt: Effect.Effect<number | undefined>,
    ) => Effect.Effect<void>;
    readonly cleanupThread: (threadId: ThreadId) => Effect.Effect<void>;
  }
>()("t3/chromeBrowser/ChromeBrowserService") {}

const make = Effect.gen(function* () {
  const serviceScope = yield* Effect.scope;
  const config = yield* ServerConfig.ServerConfig;
  const platform = yield* HostProcess.Platform;
  const stopAcksPath = NodePath.join(config.stateDir, "chrome-browser-stop-acks.json");
  const initialStopAcks = yield* Effect.tryPromise({
    try: () => readStopAcksFile(stopAcksPath, platform),
    catch: () => new Map<ThreadId, ReadonlySet<string>>(),
  }).pipe(Effect.orElseSucceed(() => new Map<ThreadId, ReadonlySet<string>>()));
  const sessionsRef = yield* Ref.make(new Map<ThreadId, ThreadChromeSession>());
  const acknowledgedStopsRef = yield* Ref.make(initialStopAcks);
  // Diagnostic only. A reconnect must never turn a missed check into permission
  // to clear a Stop that may have happened after the user's message.
  const missedStopChecks = new Set<ThreadId>();
  const persistSemaphore = yield* Semaphore.make(1);
  // Keep only opaque task IDs. Tab IDs and page data belong to the extension.
  const cleanupPath = NodePath.join(config.stateDir, "chrome-browser-cleanup.json");
  const pendingCleanupRef = yield* Ref.make(
    yield* Effect.promise(() => readTaskRecords(cleanupPath, platform)),
  );
  // Tasks a previous server run left open. They must still be closed when their
  // thread is archived while Chrome cannot be asked which tasks it has.
  const openTasksPath = NodePath.join(config.stateDir, "chrome-browser-sessions.json");
  const inheritedTasks = yield* Effect.promise(() => readTaskRecords(openTasksPath, platform));
  const inheritedFor = (threadId: ThreadId) =>
    Array.from(inheritedTasks).filter(([id]) => matchesThreadSession(id, threadId));
  const drainInFlightRef = yield* Ref.make(false);
  let nextToolDrainAt = 0;

  // A failed write stays due and is repeated until it succeeds, even if the
  // state in memory does not change again.
  const saveFile = (write: () => Promise<void>) =>
    Effect.tryPromise({
      try: write,
      catch: () =>
        new ChromeBrowserToolError({
          code: "STATE_NOT_SAVED",
          message: "Could not save Chrome task state.",
        }),
    });
  const makeSaver = (failure: string, write: Effect.Effect<void, ChromeBrowserToolError>) => {
    let due = false;
    let retrying = false;
    const attempt = persistSemaphore.withPermits(1)(
      Effect.suspend(() => {
        if (!due) return Effect.void;
        due = false;
        return write.pipe(
          Effect.tapError(() =>
            Effect.sync(() => {
              due = true;
            }),
          ),
        );
      }),
    );
    return Effect.gen(function* () {
      due = true;
      yield* attempt.pipe(
        Effect.catch(() =>
          Effect.gen(function* () {
            yield* Effect.logWarning(failure);
            if (retrying) return;
            retrying = true;
            yield* Effect.forkIn(
              attempt.pipe(
                Effect.retry(SAVE_RETRY),
                Effect.ignore,
                Effect.ensuring(
                  Effect.sync(() => {
                    retrying = false;
                  }),
                ),
              ),
              serviceScope,
            );
          }),
        ),
      );
    });
  };

  const persistStopAcks = makeSaver(
    "Could not save acknowledged Chrome stops. Retrying.",
    Ref.get(acknowledgedStopsRef).pipe(
      Effect.flatMap((acknowledged) =>
        saveFile(() => writeStopAcksFile(stopAcksPath, acknowledged)),
      ),
    ),
  );
  const persistCleanups = makeSaver(
    "Could not save pending Chrome tab cleanup. Retrying.",
    Ref.get(pendingCleanupRef).pipe(
      Effect.flatMap((pending) =>
        saveFile(() => writePrivateState(cleanupPath, Array.from(pending))),
      ),
    ),
  );
  let savedOpenTasks = encodeJson(Array.from(inheritedTasks));
  const persistOpenTasks = makeSaver(
    "Could not save open Chrome tasks. Retrying.",
    Ref.get(sessionsRef).pipe(
      Effect.flatMap((sessions) => {
        const open = new Map(inheritedTasks);
        for (const session of sessions.values()) {
          if (session.started) open.set(session.sessionId, session.owner);
        }
        const records = Array.from(open).slice(-MAX_PENDING_CLEANUPS);
        const next = encodeJson(records);
        if (next === savedOpenTasks) return Effect.void;
        return saveFile(() => writePrivateState(openTasksPath, records)).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              savedOpenTasks = next;
            }),
          ),
        );
      }),
    ),
  );

  const readConnection = Effect.gen(function* () {
    const filePath = config.chromeBrowserBridgeFile;
    if (!filePath) return null;
    return yield* Effect.tryPromise({
      try: () => readBridgePointer(filePath, platform),
      catch: () => null,
    }).pipe(Effect.orElseSucceed(() => null));
  });

  const requireConnection = readConnection.pipe(
    Effect.filterOrFail(
      (connection): connection is BridgeConnection => connection !== null,
      () =>
        new ChromeBrowserToolError({
          code: "CHROME_NOT_ENABLED",
          message:
            "Chrome background browser is not enabled on this desktop. Turn it on in Settings > Browser > Chrome background browser.",
        }),
    ),
  );

  const getOrCreateSession = (threadId: ThreadId) =>
    Ref.modify(sessionsRef, (sessions) => {
      const existing = sessions.get(threadId);
      if (existing) return [existing, sessions] as const;
      const created: ThreadChromeSession = {
        sessionId: createThreadSessionId(threadId),
        started: false,
        stopped: false,
      };
      const next = new Map(sessions);
      next.set(threadId, created);
      return [created, next] as const;
    });

  const setActiveSession = (threadId: ThreadId, sessionId: string, source: SessionSource) =>
    Ref.modify(sessionsRef, (sessions) => {
      const active: ThreadChromeSession = {
        sessionId,
        owner: ownerTag(sessionId, source),
        started: true,
        stopped: false,
      };
      const next = new Map(sessions);
      next.set(threadId, active);
      inheritedTasks.delete(sessionId);
      return [active, next] as const;
    }).pipe(Effect.tap(() => persistOpenTasks));

  const resetSession = (threadId: ThreadId) =>
    Ref.update(sessionsRef, (sessions) => {
      if (!sessions.has(threadId)) return sessions;
      const next = new Map(sessions);
      next.delete(threadId);
      return next;
    }).pipe(Effect.andThen(persistOpenTasks));

  const runCommand = Effect.fn("ChromeBrowserService.runCommand")(function* (
    connection: BridgeConnection,
    sessionId: string,
    operation: string,
    args: Record<string, unknown>,
    timeoutMs?: number,
    source?: SessionSource,
  ) {
    const now = yield* Clock.currentTimeMillis;
    return yield* callBridgeHttp(
      connection,
      "POST",
      "/command",
      {
        sessionId,
        operation,
        args,
        ...(timeoutMs === undefined ? {} : { deadlineMs: now + timeoutMs }),
      },
      timeoutMs,
      source,
    ).pipe(
      Effect.mapError((error) =>
        isChromeBrowserToolError(error)
          ? error
          : new ChromeBrowserToolError({
              code: "BRIDGE_ERROR",
              message: "Chrome browser command failed.",
            }),
      ),
    );
  });

  const markSessionStopped = (threadId: ThreadId, expectedSessionId?: string) =>
    Ref.update(sessionsRef, (sessions) => {
      const existing = sessions.get(threadId);
      if (expectedSessionId !== undefined && existing?.sessionId !== expectedSessionId) {
        return sessions;
      }
      const next = new Map(sessions);
      next.set(threadId, {
        sessionId: expectedSessionId ?? existing?.sessionId ?? createThreadSessionId(threadId),
        started: false,
        stopped: true,
      });
      return next;
    }).pipe(Effect.andThen(persistOpenTasks));

  const parseThreadSessionSnapshot = (
    listed: unknown,
    threadId: ThreadId,
  ): ThreadChromeSessionSnapshot => {
    if (!Array.isArray(listed)) {
      return {
        listed: false,
        activeIds: [],
        stoppedIds: [],
      };
    }
    const activeIds: string[] = [];
    const stoppedIds: string[] = [];
    let lastStopAt = 0;
    for (const entry of listed) {
      if (
        !isRecord(entry) ||
        typeof entry.sessionId !== "string" ||
        !matchesThreadSession(entry.sessionId, threadId)
      ) {
        continue;
      }
      if (entry.stopped === true) {
        stoppedIds.push(entry.sessionId);
        lastStopAt = Math.max(
          lastStopAt,
          typeof entry.stoppedAt === "number" ? entry.stoppedAt : Infinity,
        );
      } else if (entry.ended !== true) {
        activeIds.push(entry.sessionId);
      }
    }
    return { listed: true, activeIds, stoppedIds, lastStopAt };
  };

  const inspectThreadSessionsStrict = Effect.fn("ChromeBrowserService.inspectThreadSessionsStrict")(
    function* (connection: BridgeConnection, threadId: ThreadId, timeoutMs = 5_000) {
      const source: SessionSource = {};
      const listed = yield* runCommand(
        connection,
        "harness-server-inspect",
        "session.list",
        {},
        timeoutMs,
        source,
      );
      return { ...parseThreadSessionSnapshot(listed, threadId), ...source };
    },
  );

  const inspectThreadSessions = Effect.fn("ChromeBrowserService.inspectThreadSessions")(function* (
    connection: BridgeConnection,
    threadId: ThreadId,
    timeoutMs = 5_000,
  ) {
    return yield* inspectThreadSessionsStrict(connection, threadId, timeoutMs).pipe(
      Effect.orElseSucceed((): ThreadChromeSessionSnapshot => ({
        listed: false,
        activeIds: [],
        stoppedIds: [],
      })),
    );
  });

  const clearUserStop: ChromeBrowserService["Service"]["clearUserStop"] = Effect.fn(
    "ChromeBrowserService.clearUserStop",
  )(function* (threadId, submittedAt) {
    // A queued turn may reach the provider long after the person submitted it.
    const connection = yield* readConnection;
    const inspected = connection
      ? yield* inspectThreadSessions(connection, threadId, 2_000)
      : ({ listed: false, activeIds: [], stoppedIds: [] } satisfies ThreadChromeSessionSnapshot);
    missedStopChecks.delete(threadId);
    if (!inspected.listed) {
      if (missedStopChecks.size >= MAX_ACKNOWLEDGED_STOP_THREADS) {
        const oldest = missedStopChecks.values().next().value;
        if (oldest !== undefined) missedStopChecks.delete(oldest);
      }
      missedStopChecks.add(threadId);
    }
    if (!inspected.listed) return;
    const acknowledged = (yield* Ref.get(acknowledgedStopsRef)).get(threadId);
    if (hasUnacknowledgedStoppedSession(inspected.stoppedIds, acknowledged)) {
      const sentAt = yield* submittedAt;
      if (sentAt === undefined || !(sentAt > (inspected.lastStopAt ?? Infinity))) return;
    }
    const stoppedIdSet = new Set(inspected.stoppedIds);
    const clearedStoppedSessionId = yield* Ref.modify(sessionsRef, (sessions) => {
      const existing = sessions.get(threadId);
      if (!existing) return [null, sessions] as const;
      if (!existing.stopped && !stoppedIdSet.has(existing.sessionId)) {
        return [null, sessions] as const;
      }
      const next = new Map(sessions);
      next.delete(threadId);
      return [existing.sessionId, next] as const;
    });
    if (clearedStoppedSessionId !== null) {
      stoppedIdSet.add(clearedStoppedSessionId);
      yield* persistOpenTasks;
    }
    const changed = yield* Ref.modify(acknowledgedStopsRef, (acknowledgedByThread) => {
      const existing = acknowledgedByThread.get(threadId);
      const nextSet = new Set<string>();
      for (const id of stoppedIdSet) {
        nextSet.add(id);
      }
      while (nextSet.size > MAX_ACKNOWLEDGED_STOPS_PER_THREAD) {
        const oldest = nextSet.values().next().value;
        if (oldest === undefined) break;
        nextSet.delete(oldest);
      }
      const prevSize = existing?.size ?? 0;
      const persistedChanged =
        nextSet.size !== prevSize || Array.from(nextSet).some((id) => !existing?.has(id));
      if (!persistedChanged) return [false, acknowledgedByThread] as const;
      const next = new Map(acknowledgedByThread);
      if (nextSet.size === 0) {
        next.delete(threadId);
      } else {
        if (!next.has(threadId) && next.size >= MAX_ACKNOWLEDGED_STOP_THREADS) {
          const oldest = next.keys().next().value;
          if (oldest !== undefined) next.delete(oldest);
        }
        next.set(threadId, nextSet);
      }
      return [true, next] as const;
    });
    if (changed) {
      yield* persistStopAcks;
    }
  });

  const ensureSessionStarted = Effect.fn("ChromeBrowserService.ensureSessionStarted")(function* (
    connection: BridgeConnection,
    threadId: ThreadId,
    threadTitle?: string,
  ) {
    const session = yield* getOrCreateSession(threadId);
    if (session.stopped) {
      return yield* new ChromeBrowserToolError({
        code: "SESSION_STOPPED",
        message: SESSION_STOPPED_MESSAGE,
      });
    }
    if (session.started) return session;
    // Reattach to an existing active Chrome session or restore a user-initiated Stop across server restarts.
    // The drain can finish while a list response is in flight. Never reattach
    // an ID that was being cleaned up when this snapshot was requested.
    const before = yield* Ref.get(pendingCleanupRef);
    const threadSessions = yield* inspectThreadSessionsStrict(connection, threadId);
    const pendingCleanups = yield* Ref.get(pendingCleanupRef);
    const existingActiveId = threadSessions.activeIds.find(
      (id) => !before.has(id) && !pendingCleanups.has(id),
    );
    if (existingActiveId !== undefined) {
      return yield* setActiveSession(threadId, existingActiveId, threadSessions);
    }
    const acknowledged = (yield* Ref.get(acknowledgedStopsRef)).get(threadId);
    if (hasUnacknowledgedStoppedSession(threadSessions.stoppedIds, acknowledged)) {
      yield* markSessionStopped(threadId);
      return yield* new ChromeBrowserToolError({
        code: "SESSION_STOPPED",
        message: SESSION_STOPPED_MESSAGE,
      });
    }
    const taskName = (threadTitle?.trim() || "Harness task").slice(0, 80);
    const source: SessionSource = {};
    yield* runCommand(
      connection,
      session.sessionId,
      "session.start",
      { name: taskName },
      15_000,
      source,
    ).pipe(
      Effect.tapError((error) =>
        error.code === "SESSION_STOPPED"
          ? markSessionStopped(threadId, session.sessionId)
          : Effect.void,
      ),
    );
    return yield* setActiveSession(threadId, session.sessionId, source);
  });

  const isConfigured = readConnection.pipe(Effect.map((connection) => connection !== null));

  const updateCleanup = (sessionId: string, pending: boolean, owner?: string) =>
    Ref.modify(pendingCleanupRef, (current) => {
      if (current.has(sessionId) === pending) return [false, current] as const;
      const next = new Map(current);
      if (pending) {
        if (next.size >= MAX_PENDING_CLEANUPS) {
          const oldest = next.keys().next().value;
          if (oldest !== undefined) next.delete(oldest);
        }
        next.set(sessionId, owner);
      } else next.delete(sessionId);
      return [true, next] as const;
    }).pipe(Effect.flatMap((changed) => (changed ? persistCleanups : Effect.void)));

  // Only the owning extension reports per-tab errors (including an empty
  // array on full success). Older profiles return empty arrays without
  // "errors" for an unknown task. Neither that nor SESSION_INACTIVE is proof.
  const cleaned = (result: unknown) =>
    isRecord(result) &&
    result.owned !== false &&
    Array.isArray(result.errors) &&
    result.errors.length === 0;

  const drainPendingCleanups = Effect.fn("ChromeBrowserService.drainPendingCleanups")(function* (
    connection: BridgeConnection,
  ) {
    const queued = yield* Ref.get(pendingCleanupRef);
    const source: SessionSource = {};
    const listed = yield* runCommand(
      connection,
      "harness-server-inspect",
      "session.list",
      {},
      5_000,
      source,
    );
    if (!Array.isArray(listed)) return;
    const present = new Set<string>();
    for (const entry of listed) {
      if (!isRecord(entry) || typeof entry.sessionId !== "string") return;
      // The desktop retains synthetic Stop records after Chrome drops a task.
      if (entry.absent !== true) present.add(entry.sessionId);
    }
    for (const [id, owner] of queued) {
      if (!present.has(id)) {
        // Missing on the original installation means Chrome has lost ownership.
        // Never guess from absence on a different or legacy profile.
        if (owner && owner === ownerTag(id, source)) yield* updateCleanup(id, false);
        continue;
      }
      const result = yield* runCommand(connection, id, "session.end", {}, 5_000).pipe(
        Effect.orElseSucceed(() => null),
      );
      if (cleaned(result)) yield* updateCleanup(id, false);
    }
  });

  const schedulePendingCleanupDrain = Effect.fn("ChromeBrowserService.schedulePendingCleanupDrain")(
    function* (connection: BridgeConnection, fromStatus = false) {
      if (!(yield* Ref.get(pendingCleanupRef)).size) return;
      // Don't issue an extra list for every tool call while an owner is offline.
      const now = yield* Clock.currentTimeMillis;
      if (!fromStatus && now < nextToolDrainAt) return;
      const acquired = yield* Ref.modify(drainInFlightRef, (inFlight) =>
        inFlight ? ([false, true] as const) : ([true, true] as const),
      );
      if (!acquired) return;
      nextToolDrainAt = now + 5_000;
      yield* Effect.forkIn(
        drainPendingCleanups(connection).pipe(
          Effect.ignore,
          Effect.ensuring(Ref.set(drainInFlightRef, false)),
        ),
        serviceScope,
      );
    },
  );

  const executeCommand: ChromeBrowserService["Service"]["execute"] = Effect.fn(
    "ChromeBrowserService.execute",
  )(function* (input) {
    const connection = yield* requireConnection;
    yield* schedulePendingCleanupDrain(connection);
    const session =
      input.autoStart === false
        ? yield* getOrCreateSession(input.threadId)
        : yield* ensureSessionStarted(connection, input.threadId, input.threadTitle);
    if (session.stopped) {
      return yield* new ChromeBrowserToolError({
        code: "SESSION_STOPPED",
        message: SESSION_STOPPED_MESSAGE,
      });
    }
    const result = yield* runCommand(
      connection,
      session.sessionId,
      input.operation,
      input.args ?? {},
      input.timeoutMs,
    ).pipe(
      Effect.tapError((error) => {
        if (error.code === "SESSION_STOPPED") {
          return markSessionStopped(input.threadId, session.sessionId);
        }
        if (error.code === "SESSION_INACTIVE") {
          return resetSession(input.threadId);
        }
        return Effect.void;
      }),
    );
    if (session.started) missedStopChecks.delete(input.threadId);
    return result;
  });

  const execute: ChromeBrowserService["Service"]["execute"] = (input) =>
    executeCommand(input).pipe(
      Effect.mapError((error) =>
        error.code === "SESSION_STOPPED" && missedStopChecks.has(input.threadId)
          ? new ChromeBrowserToolError({ code: error.code, message: RESUME_CHECK_FAILED_MESSAGE })
          : error,
      ),
    );

  const status: ChromeBrowserService["Service"]["status"] = Effect.fn(
    "ChromeBrowserService.status",
  )(function* (threadId, options) {
    const connection = yield* readConnection;
    if (!connection) {
      return {
        enabled: false,
        connected: false,
        message:
          "Chrome background browser is off. Ask the user to enable it in Settings > Browser.",
      };
    }
    const bridgeStatus = yield* callBridgeHttp(connection, "GET", "/status", undefined, 5_000);
    const connected = isRecord(bridgeStatus) && bridgeStatus.connected === true;
    if (!connected) {
      return {
        enabled: true,
        connected: false,
        port: connection.port,
        message:
          "Bridge is running, waiting for the TritonAI Browser Chrome extension to connect in Chrome.",
      };
    }
    yield* schedulePendingCleanupDrain(connection, true);
    const sessions = yield* Ref.get(sessionsRef);
    const session = sessions.get(threadId);
    let stoppedByUser = session?.stopped === true;
    const access = session?.started
      ? yield* runCommand(connection, session.sessionId, "access.status", {}, 5_000).pipe(
          Effect.tapError((error) => {
            if (error.code === "SESSION_STOPPED") {
              stoppedByUser = true;
              return markSessionStopped(threadId, session.sessionId);
            }
            return Effect.void;
          }),
          Effect.orElseSucceed(() => null),
        )
      : null;
    const includeTabs = options?.includeTabs !== false;
    const allTabs =
      includeTabs && session?.started && !stoppedByUser
        ? yield* runCommand(
            connection,
            session.sessionId,
            "tabs.list",
            { limit: 100, ownedOnly: true },
            5_000,
          ).pipe(
            Effect.tapError((error) => {
              if (error.code === "SESSION_STOPPED") {
                stoppedByUser = true;
                return markSessionStopped(threadId, session.sessionId);
              }
              return Effect.void;
            }),
            Effect.orElseSucceed(() => null),
          )
        : null;
    const ownedTabs =
      isRecord(allTabs) && Array.isArray(allTabs.tabs)
        ? allTabs.tabs.filter((tab) => isRecord(tab) && tab.ownerSessionId === session?.sessionId)
        : [];
    const ownedTabsTruncated = isRecord(allTabs) && allTabs.truncated === true;
    return {
      enabled: true,
      connected: true,
      browser: isRecord(bridgeStatus) ? bridgeStatus.browser : "Chrome",
      ...(isRecord(bridgeStatus) && typeof bridgeStatus.profile === "string"
        ? { profile: bridgeStatus.profile }
        : {}),
      taskActive: session?.started === true && !stoppedByUser,
      ...(stoppedByUser ? { taskStoppedByUser: true } : {}),
      ...(stoppedByUser && missedStopChecks.has(threadId)
        ? { message: RESUME_CHECK_FAILED_MESSAGE }
        : {}),
      ...(includeTabs ? { ownedTabs } : {}),
      ...(includeTabs && ownedTabsTruncated ? { ownedTabsTruncated: true } : {}),
      ...(access !== null ? { access } : {}),
    };
  });

  const screenshot: ChromeBrowserService["Service"]["screenshot"] = Effect.fn(
    "ChromeBrowserService.screenshot",
  )(function* (input) {
    const raw = yield* execute({
      threadId: input.threadId,
      threadTitle: input.threadTitle,
      operation: "page.screenshot",
      args: {
        tabId: input.tabId,
        ...(input.format ? { format: input.format } : {}),
        ...(input.fullPage !== undefined ? { fullPage: input.fullPage } : {}),
      },
      timeoutMs: 30_000,
    });
    if (!isRecord(raw)) {
      return yield* new ChromeBrowserToolError({
        code: "INVALID_SCREENSHOT",
        message: "Chrome returned an unexpected screenshot payload.",
      });
    }
    let mimeType: "image/png" | "image/jpeg" | undefined;
    let data: string | undefined;
    if (
      (raw.mimeType === "image/png" || raw.mimeType === "image/jpeg") &&
      typeof raw.data === "string"
    ) {
      mimeType = raw.mimeType;
      data = raw.data;
    } else if (typeof raw.dataUrl === "string") {
      const match = /^data:(image\/(?:png|jpeg));base64,([A-Za-z0-9+/=]+)$/u.exec(raw.dataUrl);
      if (match?.[1] && match[2]) {
        mimeType = match[1] as "image/png" | "image/jpeg";
        data = match[2];
      }
    }
    if (!mimeType || !data) {
      return yield* new ChromeBrowserToolError({
        code: "INVALID_SCREENSHOT",
        message: "Chrome screenshot did not include image data.",
      });
    }
    const imageMeta = isRecord(raw.image) ? raw.image : undefined;
    const width =
      typeof imageMeta?.width === "number"
        ? imageMeta.width
        : typeof raw.width === "number"
          ? raw.width
          : 0;
    const height =
      typeof imageMeta?.height === "number"
        ? imageMeta.height
        : typeof raw.height === "number"
          ? raw.height
          : 0;
    return {
      tabId: input.tabId,
      ...(typeof raw.url === "string" ? { url: raw.url } : {}),
      ...(typeof raw.title === "string" ? { title: raw.title } : {}),
      ...(raw.viewport !== undefined ? { viewport: raw.viewport } : {}),
      ...(raw.page !== undefined ? { page: raw.page } : {}),
      screenshot: {
        mimeType,
        width,
        height,
        data,
      },
    } satisfies ChromeBrowserScreenshotResult;
  });

  const finishThread: ChromeBrowserService["Service"]["finishThread"] = Effect.fn(
    "ChromeBrowserService.finishThread",
  )(function* (input) {
    const sessions = yield* Ref.get(sessionsRef);
    const session = sessions.get(input.threadId);
    if (session?.stopped) {
      // Preserve the user-initiated stop state until an explicit user-initiated turn (`clearUserStop`) or thread cleanup clears it.
      return { finished: true, stoppedByUser: true, closedTabs: 0 };
    }
    const connection = yield* requireConnection;
    const threadSessions = yield* inspectThreadSessionsStrict(connection, input.threadId);
    if (session?.started === true && threadSessions.stoppedIds.includes(session.sessionId)) {
      yield* markSessionStopped(input.threadId, session.sessionId);
      return { finished: true, stoppedByUser: true, closedTabs: 0 };
    }
    const pendingCleanups = yield* Ref.get(pendingCleanupRef);
    const targetSessionId =
      session?.started === true
        ? session.sessionId
        : threadSessions.activeIds.find((id) => !pendingCleanups.has(id));
    if (!targetSessionId) {
      const acknowledged = (yield* Ref.get(acknowledgedStopsRef)).get(input.threadId);
      if (hasUnacknowledgedStoppedSession(threadSessions.stoppedIds, acknowledged)) {
        yield* markSessionStopped(input.threadId);
        return { finished: true, stoppedByUser: true, closedTabs: 0 };
      }
      yield* resetSession(input.threadId);
      return { finished: true, closedTabs: 0 };
    }
    const handleFinishStop = (error: ChromeBrowserToolError) =>
      error.code === "SESSION_STOPPED"
        ? markSessionStopped(input.threadId, targetSessionId)
        : Effect.void;
    for (const keep of input.keepTabs ?? []) {
      yield* runCommand(
        connection,
        targetSessionId,
        "tabs.mark",
        { tabId: keep.tabId, disposition: keep.disposition },
        10_000,
      ).pipe(Effect.tapError(handleFinishStop));
    }
    for (const tabId of input.releaseTabIds ?? []) {
      yield* runCommand(connection, targetSessionId, "tabs.release", { tabId }, 10_000).pipe(
        Effect.tapError(handleFinishStop),
      );
    }
    // session.end closes temporary tabs only if the task created them. A direct
    // tabs.close would also destroy borrowed user tabs, including unsaved work.
    for (const tabId of input.closeTabIds ?? []) {
      yield* runCommand(
        connection,
        targetSessionId,
        "tabs.mark",
        { tabId, disposition: "temporary" },
        10_000,
      ).pipe(Effect.tapError(handleFinishStop));
    }
    const result = yield* runCommand(connection, targetSessionId, "session.end", {}, 15_000);
    yield* updateCleanup(
      targetSessionId,
      !cleaned(result),
      session?.sessionId === targetSessionId
        ? session.owner
        : ownerTag(targetSessionId, threadSessions),
    );
    inheritedTasks.delete(targetSessionId);
    yield* resetSession(input.threadId);
    if (!isRecord(result) || result.owned === false || !Array.isArray(result.errors)) {
      return yield* new ChromeBrowserToolError({
        code: "CLEANUP_PENDING",
        message: "Chrome could not confirm task cleanup. Reconnect the original Chrome profile.",
      });
    }
    return result;
  });

  // Called only on thread archive/delete teardown (never between turns), so active Chrome
  // sessions, pending site-access requests, and "Allow for this task" grants stay alive across
  // user round-trips until the agent calls chrome_finish or the thread is archived/deleted.
  const cleanupThread: ChromeBrowserService["Service"]["cleanupThread"] = Effect.fn(
    "ChromeBrowserService.cleanupThread",
  )(function* (threadId) {
    const sessions = yield* Ref.get(sessionsRef);
    const session = sessions.get(threadId);
    const connection = yield* readConnection;
    missedStopChecks.delete(threadId);
    const prunePersistedStopAcks = Effect.fn("ChromeBrowserService.prunePersistedStopAcks")(
      function* (targetThreadId: ThreadId, activeTombstones: ReadonlySet<string>) {
        const changed = yield* Ref.modify(acknowledgedStopsRef, (acknowledgedByThread) => {
          const existing = acknowledgedByThread.get(targetThreadId);
          if (!existing) return [false, acknowledgedByThread] as const;
          const retained = new Set<string>();
          for (const id of existing) {
            if (activeTombstones.has(id)) retained.add(id);
          }
          if (retained.size === existing.size) return [false, acknowledgedByThread] as const;
          const next = new Map(acknowledgedByThread);
          if (retained.size === 0) {
            next.delete(targetThreadId);
          } else {
            next.set(targetThreadId, retained);
          }
          return [true, next] as const;
        });
        if (changed) {
          yield* persistStopAcks;
        }
      },
    );

    // Queued tasks are closed once their Chrome profile connects again.
    const inherited = new Map(inheritedFor(threadId));
    for (const id of inherited.keys()) inheritedTasks.delete(id);
    if (!connection) {
      for (const [id, owner] of inherited) yield* updateCleanup(id, true, owner);
      if (session?.started) {
        yield* updateCleanup(session.sessionId, true, session.owner);
      }
      yield* resetSession(threadId);
      return;
    }
    const threadSessions = yield* inspectThreadSessions(connection, threadId);
    const idsToEnd = new Set<string>(
      Array.from(inherited.keys()).filter((id) => !threadSessions.stoppedIds.includes(id)),
    );
    if (session?.started) {
      idsToEnd.add(session.sessionId);
    }
    // Also recover and end any orphaned session left active in Chrome across a prior server restart.
    for (const activeId of threadSessions.activeIds) {
      idsToEnd.add(activeId);
    }
    for (const sessionId of idsToEnd) {
      const result = yield* runCommand(connection, sessionId, "session.end", {}, 5_000).pipe(
        Effect.orElseSucceed(() => null),
      );
      yield* updateCleanup(
        sessionId,
        !cleaned(result),
        session?.sessionId === sessionId
          ? session.owner
          : (inherited.get(sessionId) ?? ownerTag(sessionId, threadSessions)),
      );
    }
    yield* resetSession(threadId);
    if (threadSessions.listed) {
      yield* prunePersistedStopAcks(threadId, new Set(threadSessions.stoppedIds));
    }
  });

  return ChromeBrowserService.of({
    isConfigured,
    status,
    execute,
    screenshot,
    finishThread,
    clearUserStop,
    cleanupThread,
  });
});

export const layer = Layer.effect(ChromeBrowserService, make);
