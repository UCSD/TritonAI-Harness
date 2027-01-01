// @effect-diagnostics nodeBuiltinImport:off -- Uses loopback HTTP server and temp file for bridge integration test.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ThreadId } from "@t3tools/contracts";
import { assert, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as TestClock from "effect/testing/TestClock";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as ServerConfig from "../config.ts";
import * as ChromeBrowserService from "./ChromeBrowserService.ts";

const THREAD_ID = ThreadId.make("thread-chrome-int-1");
const TEST_TOKEN = "a".repeat(48);

function respondToProbe(
  req: NodeHttp.IncomingMessage,
  res: NodeHttp.ServerResponse,
  mode: "valid" | "invalid" | "close" = "valid",
) {
  if (req.method !== "HEAD" || req.url !== "/auth") return false;
  const nonce = req.headers["x-tritonai-nonce"];
  assert.isUndefined(req.headers.authorization);
  assert.isString(nonce);
  const proof = NodeCrypto.createHmac("sha256", TEST_TOKEN)
    .update("chrome-http:" + nonce)
    .digest("hex");
  res.writeHead(204, {
    "x-tritonai-proof": mode === "invalid" ? "0".repeat(64) : proof,
    ...(mode === "close" ? { connection: "close" } : {}),
  });
  res.end();
  return true;
}

async function startFakeBridge() {
  const profile = {
    proof: "valid" as "valid" | "invalid" | "close",
    authenticated: 0,
    connected: true,
    id: "fe581a8a-06c3-42b1-9bd6-89a6e72ec9af",
    sessions: [] as Array<{
      sessionId: string;
      ended?: boolean;
      stopped?: boolean;
      stoppedAt?: number;
    }>,
    endResult: { closed: [], released: [], retained: [], errors: [] } as Record<string, unknown>,
  };
  const received: Array<{
    readonly sessionId: string;
    readonly operation: string;
    readonly args: Record<string, unknown>;
  }> = [];

  const server = NodeHttp.createServer((req, res) => {
    if (respondToProbe(req, res, profile.proof)) return;
    profile.authenticated++;
    if (req.headers.authorization !== `Bearer ${TEST_TOKEN}`) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "UNAUTHORIZED", message: "Bad token" } }));
      return;
    }
    if (req.method === "GET" && req.url === "/status") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ result: { connected: true, version: 1, browser: "Chrome" } }));
      return;
    }
    if (req.method === "POST" && req.url === "/command") {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          sessionId: string;
          operation: string;
          args: Record<string, unknown>;
        };
        received.push(body);
        if (body.operation === "tabs.open" && body.args.url === "https://stopped.test") {
          res.writeHead(502, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              error: {
                code: "SESSION_STOPPED",
                message: "The user stopped this session. Start a new session with a new ID.",
              },
            }),
          );
          return;
        }
        if (body.operation === "tabs.open" && body.args.url === "https://needs-approval.test") {
          res.writeHead(502, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              error: {
                code: "SITE_ACCESS_REQUIRED",
                message: "Approve https://needs-approval.test in Chrome.",
              },
            }),
          );
          return;
        }
        if (body.operation === "session.list" && !profile.connected) {
          res.writeHead(502, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { code: "NOT_CONNECTED", message: "No extension" } }));
          return;
        }
        if (body.operation === "session.list") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ result: profile.sessions, profileId: profile.id }));
          return;
        }
        if (body.operation === "session.end") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ result: profile.endResult }));
          return;
        }
        if (body.operation === "tabs.list") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              result: {
                tabs: [
                  { tabId: 10, url: "https://example.com", ownerSessionId: body.sessionId },
                  { tabId: 99, url: "https://other.test", ownerSessionId: "other-session" },
                ],
                total: 2,
                truncated: true,
              },
            }),
          );
          return;
        }
        if (body.operation === "page.screenshot") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              result: {
                mimeType: "image/png",
                data: "iVBORw0KGgo=",
                image: { width: 1280, height: 720 },
                viewport: { width: 1280, height: 720 },
              },
            }),
          );
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            result: { ok: true, operation: body.operation, tabId: 10 },
            profileId: profile.id,
          }),
        );
      });
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    port,
    profile,
    received,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

it.effect(
  "auto-starts a thread session, formats SITE_ACCESS_REQUIRED guidance, decodes screenshots, and cleans up",
  () =>
    Effect.gen(function* () {
      const dir = yield* Effect.promise(() =>
        NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-chrome-svc-")),
      );
      yield* Effect.promise(() => NodeFSP.chmod(dir, 0o700));
      const bridgeFile = NodePath.join(dir, "chrome-browser-bridge.json");
      const bridge = yield* Effect.promise(() => startFakeBridge());
      try {
        yield* Effect.promise(async () => {
          await NodeFSP.writeFile(
            bridgeFile,
            JSON.stringify({ port: bridge.port, httpToken: TEST_TOKEN }),
            { mode: 0o600 },
          );
          await NodeFSP.chmod(bridgeFile, 0o600);
        });

        const layer = ChromeBrowserService.layer.pipe(
          Layer.provide(
            ServerConfig.layerTest(process.cwd(), dir, {
              chromeBrowserBridgeFile: bridgeFile,
            }).pipe(Layer.provide(NodeServices.layer)),
          ),
        );

        yield* Effect.gen(function* () {
          const service = yield* ChromeBrowserService.ChromeBrowserService;
          assert.isTrue(yield* service.isConfigured);

          for (const proof of ["invalid", "close"] as const) {
            bridge.profile.proof = proof;
            const attempt = yield* Effect.result(
              service.execute({
                threadId: THREAD_ID,
                operation: "tabs.list",
              }),
            );
            assert(Result.isFailure(attempt));
            assert.equal(bridge.profile.authenticated, 0);
            assert.isEmpty(bridge.received);
          }
          bridge.profile.proof = "valid";
          const openResult = yield* service.execute({
            threadId: THREAD_ID,
            threadTitle: "Check orders",
            operation: "tabs.open",
            args: { url: "https://example.com", background: true },
          });
          assert.deepEqual(openResult, { ok: true, operation: "tabs.open", tabId: 10 });

          const approvalExit = yield* Effect.exit(
            service.execute({
              threadId: THREAD_ID,
              operation: "tabs.open",
              args: { url: "https://needs-approval.test", background: true },
            }),
          );
          assert.equal(approvalExit._tag, "Failure");
          assert.include(String(approvalExit), "Review the website request in TritonAI Harness");
          assert.notInclude(String(approvalExit), "in Chrome.");
          assert.include(String(approvalExit), "chrome_open or chrome_use");
          assert.include(String(approvalExit), "inspect the existing task tab");

          const shot = yield* service.screenshot({
            threadId: THREAD_ID,
            tabId: 10,
          });
          assert.equal(shot.screenshot.mimeType, "image/png");
          assert.equal(shot.screenshot.width, 1280);

          const statusWithoutTabs = yield* service.status(THREAD_ID, { includeTabs: false });
          assert.equal((statusWithoutTabs as { ownedTabs?: unknown }).ownedTabs, undefined);

          // Default status queries extension-side ownedOnly filtering so owned tabs are never
          // dropped behind >100 unrelated user tabs, and surfaces truncation if the byte cap hits.
          const statusWithTabs = (yield* service.status(THREAD_ID)) as {
            ownedTabs?: Array<{ tabId: number }>;
            ownedTabsTruncated?: boolean;
          };
          assert.deepEqual(
            statusWithTabs.ownedTabs?.map((tab) => tab.tabId),
            [10],
          );
          assert.equal(statusWithTabs.ownedTabsTruncated, true);
          const tabsListCall = bridge.received.find((entry) => entry.operation === "tabs.list");
          assert.deepEqual(tabsListCall?.args, { limit: 100, ownedOnly: true });

          const stoppedExit = yield* Effect.exit(
            service.execute({
              threadId: THREAD_ID,
              operation: "tabs.open",
              args: { url: "https://stopped.test", background: true },
            }),
          );
          assert.equal(stoppedExit._tag, "Failure");

          // After user stops the session, neither direct execute nor chrome_finish -> execute may auto-restart.
          const callCountBeforeRetry = bridge.received.length;
          const retryExit = yield* Effect.exit(
            service.execute({
              threadId: THREAD_ID,
              operation: "tabs.open",
              args: { url: "https://example.com", background: true },
            }),
          );
          assert.equal(retryExit._tag, "Failure");
          const finishAfterStop = yield* service.finishThread({
            threadId: THREAD_ID,
          });
          assert.deepEqual(finishAfterStop, {
            finished: true,
            stoppedByUser: true,
            closedTabs: 0,
          });
          const retryAfterFinishExit = yield* Effect.exit(
            service.execute({
              threadId: THREAD_ID,
              operation: "tabs.open",
              args: { url: "https://example.com", background: true },
            }),
          );
          assert.equal(retryAfterFinishExit._tag, "Failure");
          assert.equal(bridge.received.length, callCountBeforeRetry);

          // An explicit user-initiated resume (`clearUserStop`, called only on `createdBy === "user"` turns) resumes cleanly.
          yield* service.clearUserStop(THREAD_ID, Effect.succeed(1_000));
          const resumed = yield* service.execute({
            threadId: THREAD_ID,
            threadTitle: "Fresh user turn",
            operation: "tabs.open",
            args: { url: "https://example.com", background: true },
          });
          assert.deepEqual(resumed, { ok: true, operation: "tabs.open", tabId: 10 });

          yield* service.cleanupThread(THREAD_ID);
          assert.equal(bridge.received.at(-1)?.operation, "session.end");
          yield* service.execute({
            threadId: THREAD_ID,
            operation: "tabs.claim",
            args: { tabId: 10 },
          });
          // Only the extension knows whether a tab was borrowed or created by the task.
          yield* service.finishThread({ threadId: THREAD_ID, closeTabIds: [10] });
          assert.deepEqual(
            bridge.received.slice(-2).map(({ operation, args }) => ({ operation, args })),
            [
              { operation: "tabs.mark", args: { tabId: 10, disposition: "temporary" } },
              { operation: "session.end", args: {} },
            ],
          );
          assert.isFalse(bridge.received.some(({ operation }) => operation === "tabs.close"));
        }).pipe(Effect.provide(layer));

        const starts = bridge.received.filter((entry) => entry.operation === "session.start");
        assert.equal(starts.length, 3);
        assert.deepEqual(starts[0]?.args, { name: "Check orders" });
        assert.notEqual(starts[0]?.sessionId, starts[1]?.sessionId);
        assert.isTrue(bridge.received.some((entry) => entry.operation === "tabs.open"));
        assert.equal(bridge.received.filter((entry) => entry.operation === "tabs.list").length, 1);
        assert.equal(bridge.received.at(-1)?.operation, "session.end");
      } finally {
        yield* Effect.promise(() => bridge.close());
        yield* Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true }));
      }
    }),
);

it.effect(
  "restores user-stopped state across server restarts until an explicit user-initiated turn resumes",
  () =>
    Effect.gen(function* () {
      const dir = yield* Effect.promise(() =>
        NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-chrome-restart-")),
      );
      yield* Effect.promise(() => NodeFSP.chmod(dir, 0o700));
      const bridgeFile = NodePath.join(dir, "chrome-browser-bridge.json");

      const sessions = new Map<
        string,
        {
          readonly sessionId: string;
          stopped: boolean;
          stoppedAt?: number;
          ended: boolean;
        }
      >();
      const received: Array<{ readonly sessionId: string; readonly operation: string }> = [];
      let disconnected = false;

      const server = NodeHttp.createServer((req, res) => {
        if (respondToProbe(req, res)) return;
        if (req.headers.authorization !== `Bearer ${TEST_TOKEN}`) {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { code: "UNAUTHORIZED", message: "Bad token" } }));
          return;
        }
        if (req.method === "GET" && req.url === "/status") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ result: { connected: true, version: 1, browser: "Chrome" } }));
          return;
        }
        if (req.method === "POST" && req.url === "/command") {
          const chunks: Buffer[] = [];
          req.on("data", (chunk: Buffer) => chunks.push(chunk));
          req.on("end", () => {
            const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
              sessionId: string;
              operation: string;
            };
            received.push({ sessionId: body.sessionId, operation: body.operation });
            if (body.operation === "session.list") {
              if (disconnected) {
                res.writeHead(503, { "content-type": "application/json" });
                res.end(
                  JSON.stringify({ error: { code: "EXTENSION_DISCONNECTED", message: "Offline" } }),
                );
                return;
              }
              res.writeHead(200, { "content-type": "application/json" });
              res.end(
                JSON.stringify({
                  result: Array.from(sessions.values(), (entry) => ({ stoppedAt: 200, ...entry })),
                }),
              );
              return;
            }
            if (body.operation === "session.start") {
              const existing = sessions.get(body.sessionId);
              if (existing?.stopped) {
                res.writeHead(502, { "content-type": "application/json" });
                res.end(
                  JSON.stringify({
                    error: { code: "SESSION_STOPPED", message: "Stopped" },
                  }),
                );
                return;
              }
              sessions.set(body.sessionId, {
                sessionId: body.sessionId,
                stopped: false,
                ended: false,
              });
              res.writeHead(200, { "content-type": "application/json" });
              res.end(JSON.stringify({ result: { sessionId: body.sessionId } }));
              return;
            }
            if (body.operation === "session.end") {
              const existing = sessions.get(body.sessionId);
              if (existing) {
                existing.ended = true;
                if (!existing.stopped) {
                  sessions.delete(body.sessionId);
                }
              }
              res.writeHead(200, { "content-type": "application/json" });
              res.end(
                JSON.stringify({ result: { closed: [], released: [], retained: [], errors: [] } }),
              );
              return;
            }
            if (sessions.get(body.sessionId)?.stopped) {
              res.writeHead(502, { "content-type": "application/json" });
              res.end(
                JSON.stringify({
                  error: { code: "SESSION_STOPPED", message: "Stopped" },
                }),
              );
              return;
            }
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ result: { ok: true, tabId: 11 } }));
          });
          return;
        }
        res.writeHead(404);
        res.end();
      });

      yield* Effect.promise(
        () => new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve())),
      );
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;

      const makeLayer = () =>
        ChromeBrowserService.layer.pipe(
          Layer.provide(
            ServerConfig.layerTest(process.cwd(), dir, {
              chromeBrowserBridgeFile: bridgeFile,
            }).pipe(Layer.provide(NodeServices.layer)),
          ),
        );

      try {
        yield* Effect.promise(async () => {
          await NodeFSP.writeFile(bridgeFile, JSON.stringify({ port, httpToken: TEST_TOKEN }), {
            mode: 0o600,
          });
          await NodeFSP.chmod(bridgeFile, 0o600);
        });

        // First server instance starts a session, then the user stops it in Chrome.
        yield* Effect.gen(function* () {
          const service = yield* ChromeBrowserService.ChromeBrowserService;
          yield* service.execute({
            threadId: THREAD_ID,
            threadTitle: "Initial run",
            operation: "tabs.open",
            args: { url: "https://example.com", background: true },
          });
        }).pipe(Effect.provide(makeLayer()));

        const [firstSession] = Array.from(sessions.values());
        assert.isDefined(firstSession);
        firstSession.stopped = true;
        firstSession.stoppedAt = 200;
        firstSession.ended = true;

        // Second server instance (fresh memory after restart): automatic continuation must NOT start a replacement.
        yield* Effect.gen(function* () {
          const service = yield* ChromeBrowserService.ChromeBrowserService;
          const blockedExit = yield* Effect.exit(
            service.execute({
              threadId: THREAD_ID,
              threadTitle: "Restart continuation",
              operation: "tabs.open",
              args: { url: "https://example.com", background: true },
            }),
          );
          assert.equal(blockedExit._tag, "Failure");

          const finishResult = yield* service.finishThread({ threadId: THREAD_ID });
          assert.deepEqual(finishResult, {
            finished: true,
            stoppedByUser: true,
            closedTabs: 0,
          });

          const startsBeforeUserResume = received.filter(
            (entry) => entry.operation === "session.start",
          ).length;
          assert.equal(startsBeforeUserResume, 1);

          // Only input strictly after cancellation can resume. Queued input may arrive late.
          for (const submittedAt of [199, 200]) {
            yield* service.clearUserStop(THREAD_ID, Effect.succeed(submittedAt));
            const stale = yield* Effect.result(
              service.execute({
                threadId: THREAD_ID,
                operation: "tabs.list",
              }),
            );
            assert(Result.isFailure(stale));
            assert.equal(stale.failure.code, "SESSION_STOPPED");
          }
          assert.equal(
            received.filter((entry) => entry.operation === "session.start").length,
            startsBeforeUserResume,
          );

          // Only a later message may acknowledge that Stop.
          yield* service.clearUserStop(THREAD_ID, Effect.succeed(201));
          yield* service.execute({
            threadId: THREAD_ID,
            threadTitle: "User resumed",
            operation: "tabs.open",
            args: { url: "https://example.com", background: true },
          });
          yield* service.finishThread({ threadId: THREAD_ID });
        }).pipe(Effect.provide(makeLayer()));

        // Third server instance after restart: the already-acknowledged first Stop must NOT re-block browsing.
        yield* Effect.gen(function* () {
          const service = yield* ChromeBrowserService.ChromeBrowserService;
          yield* service.execute({
            threadId: THREAD_ID,
            threadTitle: "Post-restart follow-up task",
            operation: "tabs.open",
            args: { url: "https://example.com", background: true },
          });
        }).pipe(Effect.provide(makeLayer()));

        // Stopping the newly started session must block again across another server restart.
        const activeAfterThird = Array.from(sessions.values()).find((entry) => !entry.stopped);
        assert.isDefined(activeAfterThird);
        activeAfterThird.stopped = true;
        activeAfterThird.ended = true;

        yield* Effect.gen(function* () {
          const service = yield* ChromeBrowserService.ChromeBrowserService;
          // The user asks to resume while Chrome is disconnected. Reconnection must not
          // acknowledge a Stop the restarted server couldn't verify at turn start.
          disconnected = true;
          yield* service.clearUserStop(THREAD_ID, Effect.succeed(1_000));
          disconnected = false;
          // A missing pointer during the turn has the same diagnostic as a dropped socket.
          yield* Effect.promise(() => NodeFSP.rename(bridgeFile, bridgeFile + ".offline"));
          yield* service.clearUserStop(THREAD_ID, Effect.succeed(1_000));
          yield* Effect.promise(() => NodeFSP.rename(bridgeFile + ".offline", bridgeFile));
          const starts = received.filter((entry) => entry.operation === "session.start").length;
          const blockedAgain = yield* Effect.result(
            service.execute({
              threadId: THREAD_ID,
              threadTitle: "Blocked after second stop",
              operation: "tabs.open",
              args: { url: "https://example.com", background: true },
            }),
          );
          assert(Result.isFailure(blockedAgain));
          assert.equal(blockedAgain.failure.code, "SESSION_STOPPED");
          assert.include(blockedAgain.failure.message, "could not check");
          assert.include(blockedAgain.failure.message, "new message");
          const status = yield* service.status(THREAD_ID);
          assert.isObject(status);
          assert.include(status, {
            taskStoppedByUser: true,
            message: blockedAgain.failure.message,
          });
          assert.lengthOf(
            received.filter((entry) => entry.operation === "session.start"),
            starts,
          );

          // User resumes and starts a new active session, then stops it before `chrome_finish`.
          // `chrome_finish` must detect the stop and block any automatic restart afterwards.
          yield* service.clearUserStop(THREAD_ID, Effect.succeed(1_000));
          yield* service.execute({
            threadId: THREAD_ID,
            threadTitle: "Active before mid-turn stop",
            operation: "tabs.open",
            args: { url: "https://example.com", background: true },
          });
          // A missed check on a later turn with a live session must not mislabel a new
          // Stop once an actual browser operation has succeeded after reconnection.
          disconnected = true;
          yield* service.clearUserStop(THREAD_ID, Effect.succeed(1_000));
          disconnected = false;
          yield* service.execute({
            threadId: THREAD_ID,
            operation: "tabs.list",
          });
          const activeBeforeFinish = Array.from(sessions.values()).find((entry) => !entry.stopped);
          assert.isDefined(activeBeforeFinish);
          activeBeforeFinish.stopped = true;
          activeBeforeFinish.ended = true;

          const finishOnStoppedActive = yield* service.finishThread({ threadId: THREAD_ID });
          assert.deepEqual(finishOnStoppedActive, {
            finished: true,
            stoppedByUser: true,
            closedTabs: 0,
          });

          const restartAfterFinish = yield* Effect.result(
            service.execute({
              threadId: THREAD_ID,
              threadTitle: "Must not bypass stop via chrome_finish",
              operation: "tabs.open",
              args: { url: "https://example.com", background: true },
            }),
          );
          assert(Result.isFailure(restartAfterFinish));
          assert.equal(restartAfterFinish.failure.code, "SESSION_STOPPED");
          assert.notInclude(restartAfterFinish.failure.message, "could not check");

          // Follow-up user turn on a live session must keep `chrome_status` showing `taskActive: true`.
          yield* service.clearUserStop(THREAD_ID, Effect.succeed(1_000));
          yield* service.execute({
            threadId: THREAD_ID,
            threadTitle: "Active before unobserved stop",
            operation: "tabs.open",
            args: { url: "https://example.com", background: true },
          });
          yield* service.clearUserStop(THREAD_ID, Effect.succeed(1_000));
          const liveStatusAfterFollowUp = yield* service.status(THREAD_ID, { includeTabs: false });
          assert.equal((liveStatusAfterFollowUp as { taskActive?: boolean }).taskActive, true);

          // If the user presses Stop AFTER sending that follow-up message (before any Chrome call
          // in the new turn succeeds), the next Chrome call MUST NOT auto-restart browsing.
          const stoppedAfterFollowUp = Array.from(sessions.values()).find(
            (entry) => !entry.stopped,
          );
          assert.isDefined(stoppedAfterFollowUp);
          stoppedAfterFollowUp.stopped = true;
          stoppedAfterFollowUp.ended = true;

          const blockedAfterFollowUpStop = yield* Effect.exit(
            service.execute({
              threadId: THREAD_ID,
              threadTitle: "Must halt on Stop pressed during follow-up turn",
              operation: "tabs.open",
              args: { url: "https://example.com", background: true },
            }),
          );
          assert.equal(blockedAfterFollowUpStop._tag, "Failure");

          // Now a NEW explicit user turn after that Stop resumes immediately on the first call.
          yield* service.clearUserStop(THREAD_ID, Effect.succeed(1_000));
          yield* service.execute({
            threadId: THREAD_ID,
            threadTitle: "Active before unobserved stop",
            operation: "tabs.open",
            args: { url: "https://example.com", background: true },
          });

          // If the user stops an active session in Chrome and immediately sends a new user turn
          // (`clearUserStop`) before the server observes `SESSION_STOPPED`, the very next Chrome
          // call in that turn must resume immediately with a fresh session ID.
          const unobservedStopped = Array.from(sessions.values()).find((entry) => !entry.stopped);
          assert.isDefined(unobservedStopped);
          unobservedStopped.stopped = true;
          unobservedStopped.ended = true;

          yield* service.clearUserStop(THREAD_ID, Effect.succeed(1_000));
          yield* service.execute({
            threadId: THREAD_ID,
            threadTitle: "Immediate resume on first user message",
            operation: "tabs.open",
            args: { url: "https://example.com", background: true },
          });
          // Thread archive/delete cleanup (not per-turn) must retain acknowledgments for stopped
          // tombstones Chrome still holds so a subsequent continuation does not re-arm an
          // already-acknowledged Stop.
          yield* service.cleanupThread(THREAD_ID);
          yield* service.execute({
            threadId: THREAD_ID,
            threadTitle: "Continuation after archive/delete cleanup must not re-arm old stop",
            operation: "tabs.open",
            args: { url: "https://example.com", background: true },
          });
          // Starting a follow-up user turn (`clearUserStop`) while a Chrome session is still
          // active (e.g., after the user clicks Allow in the Harness approval dialog) must keep
          // the same active session alive without issuing a new session.start.
          yield* service.clearUserStop(THREAD_ID, Effect.succeed(1_000));
          yield* service.execute({
            threadId: THREAD_ID,
            threadTitle: "Retry after user site approval in same session",
            operation: "tabs.open",
            args: { url: "https://example.com", background: true },
          });
          yield* service.cleanupThread(THREAD_ID);
        }).pipe(Effect.provide(makeLayer()));

        const startIds = received
          .filter((entry) => entry.operation === "session.start")
          .map((entry) => entry.sessionId);
        assert.equal(startIds.length, 8);
        assert.equal(new Set(startIds).size, 8);
      } finally {
        yield* Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve())));
        yield* Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true }));
      }
    }),
);

it.effect(
  "keeps deferred cleanup with the owning task across a restart, an empty profile and partial cleanup",
  () =>
    Effect.gen(function* () {
      const dir = yield* Effect.promise(() =>
        NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-cleanup-")),
      );
      const bridgeFile = NodePath.join(dir, "chrome-browser-bridge.json");
      const bridge = yield* Effect.promise(startFakeBridge);
      const makeLayer = () =>
        ChromeBrowserService.layer.pipe(
          Layer.provide(
            ServerConfig.layerTest(process.cwd(), dir, {
              chromeBrowserBridgeFile: bridgeFile,
              stateDir: dir,
            }).pipe(Layer.provide(NodeServices.layer)),
          ),
        );
      const queued = () =>
        NodeFSP.readFile(NodePath.join(dir, "chrome-browser-cleanup.json"), "utf8");
      const waitForEmpty = () =>
        Effect.promise(async () => {
          await expect.poll(async () => JSON.parse(await queued())).toEqual([]);
        });
      const ends = () =>
        bridge.received.filter((r) => r.operation === "session.end").map((r) => r.sessionId);
      try {
        yield* Effect.promise(() =>
          NodeFSP.writeFile(
            bridgeFile,
            JSON.stringify({ port: bridge.port, httpToken: TEST_TOKEN }),
            {
              mode: 0o600,
            },
          ),
        );
        yield* Effect.gen(function* () {
          const service = yield* ChromeBrowserService.ChromeBrowserService;
          yield* service.execute({ threadId: THREAD_ID, operation: "tabs.list" });
          bridge.profile.id = "9214184a-6c3d-4052-9361-ecc09de3a4f1";
          bridge.profile.endResult = { owned: false, closed: [], retained: [], released: [] };
          yield* service.cleanupThread(THREAD_ID);
        }).pipe(Effect.provide(makeLayer()));
        const original = ends()[0];
        assert.isDefined(original);
        yield* Effect.gen(function* () {
          const service = yield* ChromeBrowserService.ChromeBrowserService;
          const status = service.status(THREAD_ID, { includeTabs: false });
          // The other profile does not list the task and cannot retire it.
          yield* status;
          yield* status;
          bridge.profile.id = "fe581a8a-06c3-42b1-9bd6-89a6e72ec9af";
          bridge.profile.sessions = [{ sessionId: original }];
          bridge.profile.endResult = {
            closed: [],
            released: [],
            retained: [],
            errors: [{ tabId: 2, message: "Still open" }],
          };
          yield* status.pipe(Effect.repeat({ until: () => ends().length >= 2, times: 50 }));
          assert.isAtLeast(ends().length, 2);
          bridge.profile.sessions = [{ sessionId: original, ended: true }];
          bridge.profile.endResult = { closed: [2], released: [], retained: [], errors: [] };
          yield* status.pipe(Effect.repeat({ until: () => ends().length >= 3, times: 50 }));
          assert.isAtLeast(ends().length, 3);
          assert.isTrue(ends().every((id) => id === original));
          yield* waitForEmpty();
          yield* service.execute({ threadId: THREAD_ID, operation: "tabs.list" });
          bridge.profile.id = "9214184a-6c3d-4052-9361-ecc09de3a4f1";
          bridge.profile.sessions = [];
          bridge.profile.endResult = { owned: false };
          yield* service.cleanupThread(THREAD_ID);
          const next = ends().at(-1);
          assert(next && next !== original);
          yield* status;
          yield* status;
          assert.include(yield* Effect.promise(queued), next);
        }).pipe(Effect.provide(makeLayer()));
        // Chrome restarted and the owning installation no longer owns tabs.
        bridge.profile.id = "fe581a8a-06c3-42b1-9bd6-89a6e72ec9af";
        yield* Effect.gen(function* () {
          const service = yield* ChromeBrowserService.ChromeBrowserService;
          yield* service.status(THREAD_ID);
          yield* waitForEmpty();
        }).pipe(Effect.provide(makeLayer()));
      } finally {
        yield* Effect.promise(bridge.close);
        yield* Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true }));
      }
    }),
);

it.effect("restores a full 4096-entry cleanup queue with owner tags", () =>
  Effect.gen(function* () {
    const dir = yield* Effect.promise(() =>
      NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-cleanup-limit-")),
    );
    const bridge = yield* Effect.promise(startFakeBridge);
    const file = NodePath.join(dir, "chrome-browser-cleanup.json");
    const bridgeFile = NodePath.join(dir, "chrome-browser-bridge.json");
    try {
      const records = Array.from(
        { length: 4096 },
        (_, i) =>
          ["t3-" + "a".repeat(20) + "-" + i.toString(16).padStart(8, "0"), "b".repeat(64)] as const,
      );
      const target = records.at(-1)?.[0];
      assert.isDefined(target);
      bridge.profile.sessions = [{ sessionId: target }];
      yield* Effect.promise(async () => {
        await NodeFSP.writeFile(file, JSON.stringify(records), { mode: 0o600 });
        await NodeFSP.writeFile(
          bridgeFile,
          JSON.stringify({ port: bridge.port, httpToken: TEST_TOKEN }),
          { mode: 0o600 },
        );
      });
      const layer = ChromeBrowserService.layer.pipe(
        Layer.provide(
          ServerConfig.layerTest(process.cwd(), dir, {
            chromeBrowserBridgeFile: bridgeFile,
            stateDir: dir,
          }).pipe(Layer.provide(NodeServices.layer)),
        ),
      );
      yield* Effect.gen(function* () {
        const service = yield* ChromeBrowserService.ChromeBrowserService;
        yield* service.status(THREAD_ID, { includeTabs: false });
        yield* Effect.promise(async () => {
          await expect
            .poll(async () => JSON.parse(await NodeFSP.readFile(file, "utf8")).length)
            .toEqual(4095);
        });
        assert.deepEqual(
          bridge.received.filter((r) => r.operation === "session.end").map((r) => r.sessionId),
          [target],
        );
      }).pipe(Effect.provide(layer));
    } finally {
      yield* Effect.promise(bridge.close);
      yield* Effect.promise(() => NodeFSP.rm(dir, { recursive: true, force: true }));
    }
  }),
);

const withRestartableService = <E>(
  run: (context: {
    readonly dir: string;
    readonly bridgeFile: string;
    readonly bridge: Awaited<ReturnType<typeof startFakeBridge>>;
    readonly enable: Effect.Effect<void>;
    /** Runs against a new server process that shares the saved state. */
    readonly server: <A, E2>(
      use: (service: ChromeBrowserService.ChromeBrowserService["Service"]) => Effect.Effect<A, E2>,
    ) => Effect.Effect<A, E2>;
  }) => Effect.Effect<void, E>,
) =>
  Effect.gen(function* () {
    const dir = yield* Effect.promise(() =>
      NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-chrome-restart-")),
    );
    const bridgeFile = NodePath.join(dir, "chrome-browser-bridge.json");
    const bridge = yield* Effect.promise(startFakeBridge);
    const enable = Effect.promise(() =>
      NodeFSP.writeFile(bridgeFile, JSON.stringify({ port: bridge.port, httpToken: TEST_TOKEN }), {
        mode: 0o600,
      }),
    );
    yield* enable;
    yield* run({
      dir,
      bridgeFile,
      bridge,
      enable,
      server: (use) =>
        Effect.flatMap(ChromeBrowserService.ChromeBrowserService, use).pipe(
          Effect.provide(
            ChromeBrowserService.layer.pipe(
              Layer.provide(
                ServerConfig.layerTest(process.cwd(), dir, {
                  chromeBrowserBridgeFile: bridgeFile,
                  stateDir: dir,
                }).pipe(Layer.provide(NodeServices.layer)),
              ),
              Layer.orDie,
            ),
          ),
        ),
    }).pipe(
      Effect.ensuring(
        Effect.promise(async () => {
          await bridge.close();
          await NodeFSP.rm(dir, { recursive: true, force: true });
        }),
      ),
    );
  });

it.effect.each(["Chrome is disconnected", "Chrome is turned off"])(
  "closes a thread's tabs later when it is archived after a restart while %s",
  (reason) =>
    withRestartableService(({ bridge, bridgeFile, enable, server }) =>
      Effect.gen(function* () {
        const ends = () =>
          bridge.received.filter((r) => r.operation === "session.end").map((r) => r.sessionId);
        yield* server((service) =>
          service.execute({ threadId: THREAD_ID, operation: "tabs.list" }),
        );
        const sessionId = bridge.received.find((r) => r.operation === "session.start")?.sessionId;
        assert.isDefined(sessionId);
        const off = reason === "Chrome is turned off";
        if (off) yield* Effect.promise(() => NodeFSP.rm(bridgeFile));
        else bridge.profile.connected = false;
        bridge.profile.endResult = {};
        yield* server((service) => service.cleanupThread(THREAD_ID));
        // Chrome comes back after yet another restart.
        const before = ends().length;
        yield* enable;
        bridge.profile.connected = true;
        bridge.profile.sessions = [{ sessionId }];
        bridge.profile.endResult = { closed: [10], released: [], retained: [], errors: [] };
        yield* server((service) =>
          Effect.gen(function* () {
            yield* service.status(ThreadId.make("another-thread"), { includeTabs: false });
            yield* Effect.promise(() => expect.poll(() => ends().length).toBe(before + 1));
          }),
        );
        assert.strictEqual(ends().at(-1), sessionId);
      }),
    ),
);

it.effect("does not queue cleanup for a thread that never used Chrome", () =>
  withRestartableService(({ bridge, dir, server }) =>
    Effect.gen(function* () {
      bridge.profile.connected = false;
      yield* server((service) => service.cleanupThread(THREAD_ID));
      const files = yield* Effect.promise(() => NodeFSP.readdir(dir));
      assert.notInclude(files, "chrome-browser-cleanup.json");
    }),
  ),
);

it.effect("saves an acknowledged Stop again after a failed write", () =>
  withRestartableService(({ bridge, dir, server }) =>
    Effect.gen(function* () {
      const file = NodePath.join(dir, "chrome-browser-stop-acks.json");
      const resume = (service: ChromeBrowserService.ChromeBrowserService["Service"]) =>
        service.clearUserStop(THREAD_ID, Effect.succeed(2_000));
      yield* server((service) =>
        Effect.gen(function* () {
          yield* service.execute({ threadId: THREAD_ID, operation: "tabs.list" });
          const started = bridge.received.find((r) => r.operation === "session.start");
          assert.isDefined(started);
          bridge.profile.sessions = [
            { sessionId: started.sessionId, stopped: true, stoppedAt: 1_000 },
          ];
          // A folder in the way makes every write fail.
          yield* Effect.promise(() =>
            NodeFSP.mkdir(NodePath.join(file, "in-the-way"), { recursive: true }),
          );
          yield* resume(service);
          yield* Effect.promise(() => NodeFSP.rm(file, { recursive: true }));
          yield* TestClock.adjust("2 seconds");
          yield* Effect.promise(() =>
            expect
              .poll(async () => JSON.parse(await NodeFSP.readFile(file, "utf8").catch(() => "{}")))
              .toEqual({ [THREAD_ID]: [started.sessionId] }),
          );
        }),
      );
      // The next server run must not bring back the Stop the user cleared.
      yield* server((service) => service.execute({ threadId: THREAD_ID, operation: "tabs.list" }));
    }),
  ),
);
