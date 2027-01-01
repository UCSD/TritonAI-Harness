// @effect-diagnostics nodeBuiltinImport:off -- Loopback HTTP test helper for Chrome bridge.
import * as NodePathService from "@effect/platform-node/NodePath";
import { assert, describe, expect, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { vi } from "vite-plus/test";
import { WebSocket, WebSocketServer } from "ws";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import {
  CHROME_BRIDGE_PROTOCOL_VERSION,
  DesktopChromeBridge,
  layer as desktopChromeBridgeLayer,
  startChromeBridgeServer,
} from "./DesktopChromeBridge.ts";

const EXTENSION_ORIGIN = "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

function httpJson(
  port: number,
  options: {
    readonly method: "GET" | "POST";
    readonly path: string;
    readonly token?: string;
    readonly origin?: string;
    readonly host?: string;
    readonly body?: unknown;
  },
): Promise<{ readonly status: number; readonly body: unknown }> {
  return new Promise((resolve, reject) => {
    const payload = options.body === undefined ? undefined : JSON.stringify(options.body);
    const req = NodeHttp.request(
      {
        host: "127.0.0.1",
        port,
        method: options.method,
        path: options.path,
        headers: {
          ...(options.host ? { host: options.host } : {}),
          ...(options.origin ? { origin: options.origin } : {}),
          ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
          ...(payload === undefined
            ? {}
            : {
                "content-type": "application/json",
                "content-length": Buffer.byteLength(payload),
              }),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          resolve({
            status: res.statusCode ?? 0,
            body: text ? JSON.parse(text) : null,
          });
        });
      },
    );
    req.on("error", reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

describe("DesktopChromeBridge", () => {
  it("keeps website decisions off the command API and binds them to the authenticated connection", async () => {
    let changes = 0;
    const bridge = await startChromeBridgeServer({
      port: 0,
      requireHostApprovals: true,
      onAccessChanged: () => {
        changes++;
      },
    });
    const ws = new WebSocket("ws://127.0.0.1:" + bridge.port + "/extension", {
      origin: EXTENSION_ORIGIN,
    });
    try {
      await new Promise<void>((resolve, reject) => {
        ws.once("open", () => resolve());
        ws.once("error", reject);
      });
      const nonce = NodeCrypto.randomUUID();
      const proof = (role: string, serverNonce: string) =>
        NodeCrypto.createHmac("sha256", bridge.token)
          .update([role, bridge.port, nonce, serverNonce].join(":"))
          .digest("hex");
      const frames: string[] = [];
      const requestId = NodeCrypto.randomUUID();
      ws.on("message", (raw) => {
        const frame = JSON.parse(raw.toString());
        frames.push(frame.type);
        if (frame.type === "host.challenge") {
          assert.equal(frame.proof, proof("desktop", frame.nonce));
          ws.send(
            JSON.stringify({
              type: "hello",
              browser: "Chrome",
              version: 1,
              proof: proof("extension", frame.nonce),
            }),
          );
        } else if (frame.type === "hello_ack") {
          ws.send(
            JSON.stringify({
              type: "access.state",
              state: {
                once: [],
                sites: [],
                allowAll: false,
                warning: "",
                pending: [
                  {
                    origin: "https://example.com",
                    capability: "ordinary",
                    sessionId: "task",
                    taskName: "Example",
                    requestId,
                  },
                ],
              },
            }),
          );
        } else if (frame.type === "host.access") {
          assert.equal(frame.args.requestId, requestId);
          ws.send(JSON.stringify({ type: "result", id: frame.id, result: true }));
        }
      });
      ws.send(
        JSON.stringify({ type: "host.hello", mode: "manual", nonce, proof: proof("identify", "") }),
      );
      await expect.poll(() => changes).toBe(1);
      const current = bridge.getAccess();
      assert.isNotNull(current);
      const change = {
        connectionId: current.connectionId,
        action: "decide",
        requestId,
        decision: "once",
      } as const;
      for (const body of [
        { type: "host.access", sessionId: "task", operation: "tabs.list", args: change },
        { type: "command", sessionId: "task", operation: "host.access", args: change },
        { type: "command", sessionId: "task", operation: "access.grant", args: change },
      ]) {
        const response = await httpJson(bridge.port, {
          method: "POST",
          path: "/command",
          token: bridge.httpToken,
          body,
        });
        assert.equal(response.status, 400);
      }
      await expect(
        bridge.changeAccess({ ...change, connectionId: NodeCrypto.randomUUID() }),
      ).rejects.toMatchObject({ code: "ACCESS_CHANGED" });
      await expect(
        bridge.changeAccess({ ...change, requestId: NodeCrypto.randomUUID() }),
      ).rejects.toMatchObject({ code: "ACCESS_CHANGED" });
      await bridge.changeAccess(change);
      assert.deepEqual(frames, ["host.challenge", "hello_ack", "host.access"]);
      ws.close();
      await expect.poll(() => changes).toBe(2);
      assert.isNull(bridge.getAccess());
      await expect(bridge.changeAccess(change)).rejects.toMatchObject({ code: "ACCESS_CHANGED" });
    } finally {
      ws.terminate();
      await bridge.close();
    }
  });

  it("rejects a pairing that was relayed from another port", async () => {
    const bridge = await startChromeBridgeServer({ port: 0, requireHostApprovals: true });
    // The extension connects to a stale port. A program listening there passes
    // everything on to the real bridge and rewrites the headers it checks.
    const relay = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    const frames: string[] = [];
    relay.on("connection", (downstream) => {
      const upstream = new WebSocket(`ws://127.0.0.1:${bridge.port}/extension`, {
        origin: EXTENSION_ORIGIN,
      });
      const opened = new Promise((resolve) => upstream.once("open", resolve));
      downstream.on("message", (raw) => void opened.then(() => upstream.send(raw.toString())));
      upstream.on("message", (raw) => {
        frames.push(raw.toString());
        downstream.send(raw.toString());
      });
      upstream.on("close", () => downstream.close());
      upstream.on("error", () => downstream.close());
    });
    try {
      await new Promise((resolve) => relay.once("listening", resolve));
      const { port } = relay.address() as { port: number };
      const extension = new WebSocket(`ws://127.0.0.1:${port}/extension`);
      await new Promise((resolve) => extension.once("open", resolve));
      const nonce = NodeCrypto.randomUUID();
      const closed = new Promise((resolve) => extension.once("close", resolve));
      extension.send(
        JSON.stringify({
          type: "host.hello",
          mode: "manual",
          nonce,
          proof: NodeCrypto.createHmac("sha256", bridge.token)
            .update(["identify", port, nonce, ""].join(":"))
            .digest("hex"),
        }),
      );
      await closed;
      assert.deepEqual(frames, []);
      assert.isFalse(bridge.getStatus().connected);
    } finally {
      relay.close();
      await bridge.close();
    }
  });

  it("rejects unauthorized HTTP calls, website origins, and hostile Host headers", async () => {
    const bridge = await startChromeBridgeServer({ port: 0 });
    try {
      const noAuth = await httpJson(bridge.port, { method: "GET", path: "/status" });
      assert.equal(noAuth.status, 401);

      const manual = await httpJson(bridge.port, {
        method: "GET",
        path: "/status",
        token: bridge.token,
      });
      assert.equal(manual.status, 401);

      const webOrigin = await httpJson(bridge.port, {
        method: "GET",
        path: "/status",
        token: bridge.httpToken,
        origin: "https://evil.example",
      });
      assert.equal(webOrigin.status, 403);

      const badHost = await httpJson(bridge.port, {
        method: "GET",
        path: "/status",
        token: bridge.httpToken,
        host: "evil.example:43188",
      });
      assert.equal(badHost.status, 403);

      const ok = await httpJson(bridge.port, {
        method: "GET",
        path: "/status",
        token: bridge.httpToken,
      });
      assert.equal(ok.status, 200);
      assert.deepEqual(ok.body, {
        result: { connected: false, version: CHROME_BRIDGE_PROTOCOL_VERSION },
      });
    } finally {
      await bridge.close();
    }
  });

  it("authenticates an extension over WebSocket, dispatches commands, and fails pending commands on disconnect without replay", async () => {
    const bridge = await startChromeBridgeServer({ port: 0, requestTimeoutMs: 5_000 });
    try {
      const ws = new WebSocket(
        `ws://127.0.0.1:${bridge.port}/extension?token=${encodeURIComponent(bridge.token)}`,
        { origin: EXTENSION_ORIGIN },
      );
      await new Promise<void>((resolve, reject) => {
        ws.once("open", () => resolve());
        ws.once("error", reject);
      });

      const received: Array<{ id: string; sessionId: string; operation: string }> = [];
      ws.on("message", (raw) => {
        const message = JSON.parse(raw.toString()) as {
          type: string;
          id?: string;
          sessionId?: string;
          operation?: string;
        };
        if (message.type === "command" && message.id && message.sessionId && message.operation) {
          received.push({
            id: message.id,
            sessionId: message.sessionId,
            operation: message.operation,
          });
          if (message.operation === "tabs.list") {
            ws.send(
              JSON.stringify({ type: "result", id: message.id, result: { tabs: [], total: 0 } }),
            );
          } else if (message.operation === "page.click") {
            // Simulate abrupt disconnect mid-command.
            ws.close();
          }
        }
      });

      ws.send(JSON.stringify({ type: "hello", version: 1, browser: "Chrome" }));
      await expect.poll(() => bridge.getStatus().connected).toBe(true);
      assert.equal(bridge.getStatus().browser, "Chrome");

      const listed = await httpJson(bridge.port, {
        method: "POST",
        path: "/command",
        token: bridge.httpToken,
        body: { sessionId: "thread-1", operation: "tabs.list", args: {} },
      });
      assert.equal(listed.status, 200);
      assert.deepEqual(listed.body, { result: { tabs: [], total: 0 } });

      const disconnected = await httpJson(bridge.port, {
        method: "POST",
        path: "/command",
        token: bridge.httpToken,
        body: { sessionId: "thread-1", operation: "page.click", args: { tabId: 1, ref: "r1" } },
      });
      assert.equal(disconnected.status, 503);
      assert.equal(
        (disconnected.body as { error?: { code?: string } }).error?.code,
        "EXTENSION_DISCONNECTED",
      );
      assert.equal(received.length, 2);
    } finally {
      await bridge.close();
    }
  });

  it("supports token authentication inside the hello frame without a query string", async () => {
    const bridge = await startChromeBridgeServer({ port: 0 });
    try {
      const ws = new WebSocket(`ws://127.0.0.1:${bridge.port}/extension`, {
        origin: EXTENSION_ORIGIN,
      });
      await new Promise<void>((resolve, reject) => {
        ws.once("open", () => resolve());
        ws.once("error", reject);
      });
      ws.send(
        JSON.stringify({ type: "hello", version: 1, browser: "Chrome", token: bridge.token }),
      );
      await expect.poll(() => bridge.getStatus().connected).toBe(true);
      ws.close();
    } finally {
      await bridge.close();
    }
  });

  it.effect(
    "serializes concurrent starts and mirrors packaged extension files into a stable stateDir path",
    () =>
      Effect.gen(function* () {
        const tempRoot = yield* Effect.promise(() =>
          NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-chrome-bridge-layer-")),
        );
        const resourcesDir = NodePath.join(tempRoot, "ephemeral-mount");
        const bundledExtDir = NodePath.join(resourcesDir, "chrome-extension");
        const baseDir = NodePath.join(tempRoot, "base");
        const stateDir = NodePath.join(tempRoot, "state");

        try {
          yield* Effect.promise(async () => {
            await NodeFSP.mkdir(NodePath.join(bundledExtDir, "icons"), { recursive: true });
            await NodeFSP.writeFile(
              NodePath.join(bundledExtDir, "manifest.json"),
              JSON.stringify({ manifest_version: 3, name: "TritonAI Browser", version: "1.0.0" }),
              "utf8",
            );
            await NodeFSP.writeFile(
              NodePath.join(bundledExtDir, "icons", "icon.txt"),
              "icon-bytes",
              "utf8",
            );
            // Pre-populate a stale file inside stateDir/chrome-extension to ensure sync prunes it.
            await NodeFSP.mkdir(NodePath.join(stateDir, "chrome-extension"), { recursive: true });
            await NodeFSP.writeFile(
              NodePath.join(stateDir, "chrome-extension", "obsolete.js"),
              "stale",
              "utf8",
            );
          });

          const envLayer = Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
            path: yield* Effect.provide(
              Effect.gen(function* () {
                return yield* (yield* Effect.promise(() => import("effect/Path"))).Path;
              }),
              NodePathService.layer,
            ),
            // Keep lifecycle test isolated to POSIX manifests inside tempRoot (never touch host Windows HKCU).
            platform: "linux",
            homeDirectory: tempRoot,
            isPackaged: true,
            resourcesPath: resourcesDir,
            appRoot: tempRoot,
            baseDir,
            stateDir,
          } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]);

          const bridgeLayer = desktopChromeBridgeLayer.pipe(Layer.provide(envLayer));

          yield* Effect.scoped(
            Effect.gen(function* () {
              const bridge = yield* DesktopChromeBridge;

              // Trigger concurrent starts; only one server may bind and be retained.
              yield* Effect.all([bridge.start, bridge.start, bridge.start], {
                concurrency: "unbounded",
              });

              const state = yield* bridge.getState(true);
              assert.isTrue(state.running);
              assert.isNotNull(state.port);
              assert.equal(state.extensionPath, NodePath.join(stateDir, "chrome-extension"));
              assert.equal(state.distribution, "unpacked");
              assert.isTrue(state.nativeHostRegistered);
              assert.isNull(state.nativeHostError);

              // Stale files were pruned and bundled files were mirrored into stateDir.
              const obsoleteExists = yield* Effect.promise(() =>
                NodeFSP.stat(NodePath.join(stateDir, "chrome-extension", "obsolete.js"))
                  .then(() => true)
                  .catch(() => false),
              );
              assert.isFalse(obsoleteExists);

              // Simulate an AppImage mount disappearing; the stable stateDir copy remains valid.
              yield* Effect.promise(() =>
                NodeFSP.rm(resourcesDir, { recursive: true, force: true }),
              );
              const extensionPathAfterUnmount = yield* bridge.getExtensionPath;
              assert.equal(extensionPathAfterUnmount, NodePath.join(stateDir, "chrome-extension"));

              const stableManifestExists = yield* Effect.promise(() =>
                NodeFSP.stat(NodePath.join(stateDir, "chrome-extension", "manifest.json"))
                  .then((stat) => stat.isFile())
                  .catch(() => false),
              );
              assert.isTrue(stableManifestExists);

              const readRuntime = () =>
                Effect.promise(
                  async () =>
                    JSON.parse(await NodeFSP.readFile(bridge.runtimeBridgeFilePath, "utf8")) as {
                      httpToken: string;
                      token?: string;
                    },
                );
              const first = yield* readRuntime();
              const manual = yield* bridge.getPairingDetails;
              assert.isUndefined(first.token);
              assert.isString(first.httpToken);
              assert.notEqual(first.httpToken, manual?.token);
              yield* bridge.stop;
              yield* bridge.start;
              const second = yield* readRuntime();
              assert.notEqual(second.httpToken, first.httpToken);
              assert.equal((yield* bridge.getPairingDetails)?.token, manual?.token);
              yield* bridge.stop;
              const stoppedState = yield* bridge.getState(false);
              assert.isFalse(stoppedState.running);
              assert.isFalse(stoppedState.nativeHostRegistered);
            }).pipe(Effect.provide(bridgeLayer)),
          );
        } finally {
          yield* Effect.promise(() => NodeFSP.rm(tempRoot, { recursive: true, force: true }));
        }
      }),
  );

  it.effect("a second app waits for the running one and then connects by itself", () =>
    Effect.gen(function* () {
      const tempRoot = yield* Effect.promise(() =>
        NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-chrome-two-apps-")),
      );
      yield* Effect.addFinalizer(() =>
        Effect.promise(() => NodeFSP.rm(tempRoot, { recursive: true, force: true })),
      );
      const path = yield* Path.Path.pipe(Effect.provide(NodePathService.layer));
      const app = (name: string) =>
        Layer.build(
          desktopChromeBridgeLayer.pipe(
            Layer.provide(
              Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
                path,
                platform: "linux",
                homeDirectory: tempRoot,
                isPackaged: false,
                resourcesPath: tempRoot,
                appRoot: tempRoot,
                baseDir: NodePath.join(tempRoot, name),
                stateDir: NodePath.join(tempRoot, name, "userdata"),
              } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]),
            ),
          ),
        ).pipe(Effect.map(Context.get(DesktopChromeBridge)));
      const stable = yield* app("stable");
      const nightly = yield* app("nightly");
      const read = (bridge: DesktopChromeBridge["Service"]) =>
        bridge.getState(true).pipe(
          Effect.map(({ nativeHostRegistered, nativeHostHeldByOtherApp }) => ({
            registered: nativeHostRegistered,
            held: nativeHostHeldByOtherApp,
          })),
        );

      yield* stable.start;
      yield* nightly.start;
      assert.deepEqual(yield* read(stable), { registered: true, held: false });
      assert.deepEqual(yield* read(nightly), { registered: false, held: true });

      yield* stable.stop;
      yield* TestClock.adjust("5 seconds");
      // Starts and registrations take turns, so this returns after the retry.
      yield* nightly.start;
      assert.deepEqual(yield* read(nightly), { registered: true, held: false });

      yield* stable.start;
      assert.deepEqual(yield* read(stable), { registered: false, held: true });
      yield* stable.stop;
      assert.deepEqual(yield* read(nightly), { registered: true, held: false });
    }).pipe(Effect.scoped),
  );

  it("preserves Chrome cancellation times and dates legacy Stops only once", async () => {
    const bridge = await startChromeBridgeServer({ port: 0 });
    const socket = new WebSocket(`ws://127.0.0.1:${bridge.port}/extension`, {
      origin: EXTENSION_ORIGIN,
    });
    try {
      await new Promise<void>((resolve, reject) => {
        socket.once("open", resolve);
        socket.once("error", reject);
      });
      const sessions = [
        { sessionId: "banner", stopped: true, stoppedAt: 2_000 },
        { sessionId: "other", stopped: true, stoppedAt: 3_000 },
        { sessionId: "legacy", stopped: true },
        { sessionId: "invalid", stopped: true, stoppedAt: -1 },
        { sessionId: "active" },
      ];
      socket.on("message", (raw) => {
        const msg = JSON.parse(raw.toString());
        if (msg.type !== "command") return;
        const result = msg.operation === "session.list" ? sessions : { stopped: true };
        socket.send(JSON.stringify({ type: "result", id: msg.id, result }));
      });
      socket.send(
        JSON.stringify({ type: "hello", version: 1, browser: "Chrome", token: bridge.token }),
      );
      await expect.poll(() => bridge.getStatus().connected).toBe(true);
      const list = () =>
        bridge.execute({ sessionId: "harness-server-inspect", operation: "session.list" });
      using clock = vi.spyOn(Date, "now").mockReturnValue(4_000);
      const first = await list();
      expect(first).toEqual([
        sessions[0],
        sessions[1],
        { sessionId: "legacy", stopped: true, stoppedAt: 4_000 },
        { sessionId: "invalid", stopped: true, stoppedAt: 4_000 },
        sessions[4],
      ]);
      clock.mockReturnValue(5_000);
      await bridge.stopAllSessions();
      assert(Array.isArray(first));
      expect(await list()).toEqual([
        ...first.slice(0, 4),
        { sessionId: "active", stopped: true, ended: true, stoppedAt: 5_000 },
      ]);
    } finally {
      socket.terminate();
      await bridge.close();
    }
  });

  it("retains idle Stops across a profile switch and Chrome restart, including incomplete cleanup", async () => {
    const bridge = await startChromeBridgeServer({ port: 0, requestTimeoutMs: 2_000 });
    using clock = vi.spyOn(Date, "now").mockReturnValue(1_000);
    const connect = async (
      sessions: Array<{
        sessionId: string;
        stopped?: boolean;
        ended?: boolean;
        tabCount?: number;
        stoppedAt?: number;
      }>,
      failClose = false,
      profileId = "fe581a8a-06c3-42b1-9bd6-89a6e72ec9af",
    ) => {
      const socket = new WebSocket(`ws://127.0.0.1:${bridge.port}/extension`, {
        origin: EXTENSION_ORIGIN,
      });
      await new Promise<void>((resolve, reject) => {
        socket.once("open", resolve);
        socket.once("error", reject);
      });
      socket.on("message", (raw) => {
        const msg = JSON.parse(raw.toString());
        if (msg.type !== "command") return;
        if (msg.operation === "session.stop") {
          for (const item of sessions) {
            if (msg.args.all || item.sessionId === msg.args.sessionId) {
              item.stopped = true;
              item.ended = true;
              item.tabCount = failClose ? 1 : 0;
              item.stoppedAt ??= 2_000;
            }
          }
        }
        const result =
          msg.operation === "session.list"
            ? sessions
            : msg.operation === "session.stop"
              ? { stopped: true, cleanupPending: failClose }
              : { ok: true };
        socket.send(JSON.stringify({ type: "result", id: msg.id, result }));
      });
      socket.send(
        JSON.stringify({
          type: "hello",
          version: 1,
          browser: "Chrome",
          token: bridge.token,
          profileId,
        }),
      );
      await expect.poll(() => bridge.getStatus().connected).toBe(true);
      return async () => {
        socket.close();
        await expect.poll(() => bridge.getStatus().connected).toBe(false);
      };
    };
    const list = () =>
      bridge.execute({ sessionId: "harness-server-inspect", operation: "session.list" });
    const start = (sessionId: string) =>
      bridge.execute({ sessionId, operation: "session.start", args: { name: "Task" } });
    const owner = [{ sessionId: "idle" }];
    try {
      const leaveOwner = await connect(owner);
      await start("idle");
      await leaveOwner();
      const leaveOther = await connect([], false, "9214184a-6c3d-4052-9361-ecc09de3a4f1");
      clock.mockReturnValue(2_000);
      await bridge.stopAllSessions();
      expect(await list()).toMatchObject([
        { sessionId: "idle", stopped: true, ended: true, stoppedAt: 2_000 },
      ]);
      expect(bridge.getStatus().cleanupPending).toBe(true);
      await expect(start("idle")).rejects.toMatchObject({ code: "SESSION_STOPPED" });
      await leaveOther();
      const leaveReturned = await connect(owner, true);
      await expect.poll(() => owner[0]).toMatchObject({ stopped: true, ended: true, tabCount: 1 });
      expect(bridge.getStatus().cleanupPending).toBe(true);
      await bridge.stopAllSessions();
      expect(bridge.getStatus().cleanupPending).toBe(true);
      // A later successful release can happen without a second user Stop.
      for (const item of owner) Object.assign(item, { tabCount: 0 });
      await list();
      expect(bridge.getStatus().cleanupPending).toBe(false);
      await leaveReturned();
      const leaveClean = await connect(owner);
      await bridge.stopAllSessions();
      expect(bridge.getStatus().cleanupPending).toBe(false);
      await leaveClean();
      // Browser session storage is empty after restart.
      clock.mockReturnValue(3_000);
      const leaveRestarted = await connect([]);
      expect(await list()).toMatchObject([
        { sessionId: "idle", stopped: true, ended: true, stoppedAt: 2_000 },
      ]);
      await expect(start("idle")).rejects.toMatchObject({ code: "SESSION_STOPPED" });
      await expect(start("fresh")).resolves.toEqual({ ok: true });
      // Chrome quits while a task is active, before Stop can be applied.
      await leaveRestarted();
      const leaveEmpty = await connect([]);
      await bridge.stopAllSessions();
      expect(bridge.getStatus().cleanupPending).toBe(false);
      await expect(start("fresh")).rejects.toMatchObject({ code: "SESSION_STOPPED" });
      await leaveEmpty();

      // Chrome quits with tab cleanup still pending. Only the returning owner
      // can establish that it no longer has a task to clean up.
      const leavePartial = await connect([{ sessionId: "partial" }], true);
      await start("partial");
      await bridge.stopAllSessions();
      expect(bridge.getStatus().cleanupPending).toBe(true);
      await leavePartial();
      const leaveWrong = await connect([], false, "9214184a-6c3d-4052-9361-ecc09de3a4f1");
      await list();
      expect(bridge.getStatus().cleanupPending).toBe(true);
      await leaveWrong();
      await connect([]);
      await list();
      expect(bridge.getStatus().cleanupPending).toBe(false);
      await expect(start("partial")).rejects.toMatchObject({ code: "SESSION_STOPPED" });
    } finally {
      await bridge.close();
    }
  });

  it("holds commands after an unconfirmed Stop and reapplies Stop before reconnecting tasks", async () => {
    const bridge = await startChromeBridgeServer({ port: 0, requestTimeoutMs: 2_000 });
    const socket = new WebSocket(`ws://127.0.0.1:${bridge.port}/extension`, {
      origin: EXTENSION_ORIGIN,
    });
    try {
      await new Promise<void>((resolve, reject) => {
        socket.once("open", () => resolve());
        socket.once("error", reject);
      });
      // Settings still showed a task, but the socket was gone when Stop reached the desktop.
      await expect(bridge.stopAllSessions()).rejects.toMatchObject({
        code: "EXTENSION_DISCONNECTED",
      });
      const received: string[] = [];
      let stopId: string | undefined;
      socket.on("message", (raw) => {
        const msg = JSON.parse(raw.toString());
        if (msg.type !== "command") return;
        received.push(msg.operation);
        if (msg.operation === "session.stop") {
          stopId = msg.id;
          return;
        }
        const result =
          msg.operation === "session.list"
            ? [{ sessionId: "old-task", stopped: true, ended: true }]
            : { ok: true };
        socket.send(JSON.stringify({ type: "result", id: msg.id, result }));
      });
      socket.send(
        JSON.stringify({ type: "hello", version: 1, browser: "Chrome", token: bridge.token }),
      );
      await expect.poll(() => stopId).toBeDefined();
      const start = () =>
        bridge.execute({
          sessionId: "new-task",
          operation: "session.start",
          args: { name: "Fresh task" },
        });
      await expect(start()).rejects.toMatchObject({ code: "SESSION_STOPPED" });
      assert.deepEqual(received, ["session.stop"]);
      socket.send(JSON.stringify({ type: "result", id: stopId, result: { stopped: true } }));
      // Stop now verifies the owning profile's session list before it releases the gate.
      await expect.poll(() => received).toContain("session.list");
      const listed = await bridge.execute({
        sessionId: "harness-desktop-status",
        operation: "session.list",
      });
      expect(listed).toMatchObject([
        { sessionId: "old-task", stopped: true, stoppedAt: expect.any(Number) },
      ]);
      await expect(start()).resolves.toEqual({ ok: true });
    } finally {
      socket.terminate();
      await bridge.close();
    }
  });

  it("enforces pinned origins, closes conflicting Chrome profiles with 4409, and stops all sessions with explicit all:true", async () => {
    const allowedOrigin = "chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const rogueOrigin = "chrome-extension://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const bridge = await startChromeBridgeServer({
      port: 0,
      allowedOrigins: new Set([allowedOrigin]),
      requirePinnedOrigin: true,
    });

    try {
      // Rogue origin is rejected at WebSocket upgrade when pinned origins are required.
      const rogueWs = new WebSocket(
        `ws://127.0.0.1:${bridge.port}/extension?token=${encodeURIComponent(bridge.token)}`,
        { origin: rogueOrigin },
      );
      await expect(
        new Promise<void>((resolve, reject) => {
          rogueWs.once("open", () => resolve());
          rogueWs.once("error", reject);
        }),
      ).rejects.toThrow("403");

      // Connect first allowed profile.
      const first = new WebSocket(`ws://127.0.0.1:${bridge.port}/extension`, {
        origin: allowedOrigin,
      });
      await new Promise<void>((resolve, reject) => {
        first.once("open", () => resolve());
        first.once("error", reject);
      });
      const stopArgs: Array<Record<string, unknown>> = [];
      first.on("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as {
          type: string;
          id?: string;
          operation?: string;
          args?: Record<string, unknown>;
        };
        if (msg.type === "command" && msg.id) {
          if (msg.operation === "session.list") {
            first.send(JSON.stringify({ type: "result", id: msg.id, result: [] }));
          } else if (msg.operation === "session.stop") {
            stopArgs.push(msg.args ?? {});
            first.send(JSON.stringify({ type: "result", id: msg.id, result: { stopped: true } }));
          }
        }
      });
      first.send(
        JSON.stringify({ type: "hello", version: 1, browser: "Chrome", token: bridge.token }),
      );
      await expect.poll(() => bridge.getStatus().connected).toBe(true);

      // Second profile receives dedicated 4409 close code so it backs off cleanly.
      const second = new WebSocket(`ws://127.0.0.1:${bridge.port}/extension`, {
        origin: allowedOrigin,
      });
      const secondClosed = new Promise<number>((resolve) => {
        second.once("close", (code) => resolve(code));
      });
      await new Promise<void>((resolve, reject) => {
        second.once("open", () => resolve());
        second.once("error", reject);
      });
      second.send(
        JSON.stringify({ type: "hello", version: 1, browser: "Chrome", token: bridge.token }),
      );
      assert.equal(await secondClosed, 4409);

      // stopAllSessions passes explicit { all: true }.
      await bridge.stopAllSessions();
      assert.deepEqual(stopArgs, [{ all: true }]);

      // Result frames where the extension omitted `result` (e.g. undefined dialog race) resolve to null without dropping the socket.
      first.once("message", (raw) => {
        const msg = JSON.parse(raw.toString()) as { type: string; id?: string };
        if (msg.type === "command" && msg.id) {
          first.send(JSON.stringify({ type: "result", id: msg.id }));
        }
      });
      const nullResult = await bridge.execute({
        sessionId: "dialog-race",
        operation: "page.read",
        args: { tabId: 1 },
      });
      assert.isNull(nullResult);
      assert.isTrue(bridge.getStatus().connected);
      first.close();
    } finally {
      await bridge.close();
    }
  });
});
