// @effect-diagnostics nodeBuiltinImport:off -- End-to-end Native Messaging host protocol tests.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeCrypto from "node:crypto";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { assert, describe, expect, it } from "@effect/vitest";
import { WebSocket } from "ws";

import { startChromeBridgeServer } from "./DesktopChromeBridge.ts";
import {
  registerNativeMessagingHost,
  renderNativeHostLauncher,
  renderNativeHostManifest,
  renderNativeHostScript,
  resolveChromeExtensionIdentity,
  unregisterNativeMessagingHost,
  WINDOWS_NATIVE_HOST_REGISTRY_ROOTS,
} from "./DesktopChromeNativeHost.ts";

function frameNativeMessage(payload: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length, 0);
  return Buffer.concat([header, body]);
}

function runNativeHostScript(
  scriptPath: string,
  callerOrigin: string,
  requestPayload: unknown,
): Promise<{ readonly code: number | null; readonly message: Record<string, unknown> | null }> {
  return new Promise((resolve, reject) => {
    const child = NodeChildProcess.spawn(process.execPath, [scriptPath, callerOrigin], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    const stdoutChunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.once("error", reject);
    child.once("close", (code) => {
      const out = Buffer.concat(stdoutChunks);
      if (out.length < 4) {
        resolve({ code, message: null });
        return;
      }
      const len = out.readUInt32LE(0);
      const json = out.subarray(4, 4 + len).toString("utf8");
      resolve({ code, message: JSON.parse(json) as Record<string, unknown> });
    });
    child.stdin.end(frameNativeMessage(requestPayload));
  });
}

describe("DesktopChromeNativeHost", () => {
  it("resolves unpacked vs store extension identity and pins packaged store builds", () => {
    const devUnconfigured = resolveChromeExtensionIdentity(false, {
      storeExtensionId: null,
      storeUrl: null,
    });
    assert.equal(devUnconfigured.distribution, "unpacked");
    assert.deepEqual(devUnconfigured.allowedExtensionIds, [devUnconfigured.devExtensionId]);
    assert.isFalse(devUnconfigured.requirePinnedOrigin);

    const storeId = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const storeUrl =
      "https://chromewebstore.google.com/detail/tritonai-browser/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const packagedStore = resolveChromeExtensionIdentity(true, {
      storeExtensionId: storeId,
      storeUrl,
    });
    assert.equal(packagedStore.distribution, "store");
    assert.equal(packagedStore.storeUrl, storeUrl);
    assert.deepEqual(packagedStore.allowedExtensionIds, [storeId]);
    assert.isTrue(packagedStore.requirePinnedOrigin);
    assert.isTrue(packagedStore.allowedOrigins.has(`chrome-extension://${storeId}`));
    assert.isFalse(
      packagedStore.allowedOrigins.has(`chrome-extension://${packagedStore.devExtensionId}`),
    );

    const devWithStore = resolveChromeExtensionIdentity(false, {
      storeExtensionId: storeId,
      storeUrl,
    });
    assert.deepEqual(devWithStore.allowedExtensionIds, [storeId, devWithStore.devExtensionId]);
    assert.isFalse(devWithStore.requirePinnedOrigin);
  });

  it("renders safe POSIX and Windows native host launchers and manifests", () => {
    const posixLauncher = renderNativeHostLauncher({
      platform: "linux",
      execPath: "/opt/TritonAI Harness/tritonai",
      hostScriptPath: "/home/user's/.t3/chrome-browser/native/native-host.cjs",
      bridgeFilePath: "/home/user's/.t3/runtime/chrome-browser-bridge.json",
    });
    assert.include(posixLauncher, "export ELECTRON_RUN_AS_NODE=1");
    assert.include(posixLauncher, "exec '/opt/TritonAI Harness/tritonai'");

    const winAsciiLauncher = renderNativeHostLauncher({
      platform: "win32",
      execPath: "C:\\Program Files (x86)\\TritonAI\\TritonAI.exe",
      hostScriptPath: "C:\\Users\\user%1\\native\\native-host.cjs",
      bridgeFilePath: "C:\\Users\\user%1\\runtime\\chrome-browser-bridge.json",
    });
    assert.include(winAsciiLauncher, "@echo off");
    assert.include(winAsciiLauncher, "DisableDelayedExpansion");
    assert.include(winAsciiLauncher, "user%%1");
    assert.notInclude(winAsciiLauncher, "chcp 65001");
    assert.include(winAsciiLauncher, "goto run");

    const winUnicodeLauncher = renderNativeHostLauncher({
      platform: "win32",
      execPath: "C:\\Users\\José\\TritonAI.exe",
      hostScriptPath: "C:\\Users\\José\\native-host.cjs",
      bridgeFilePath: "C:\\Users\\José\\bridge.json",
    });
    assert.include(winUnicodeLauncher, "chcp 65001 >nul");

    const winManifest = JSON.parse(
      renderNativeHostManifest({
        hostName: "edu.ucsd.tritonai.browser",
        launcherPath: "C:\\Users\\test\\native\\tritonai-browser-host.cmd",
        allowedExtensionIds: ["nhgnlkmlbmmmlodnpjhglcoomkheaalf"],
        platform: "win32",
      }),
    ) as { path: string; allowed_origins: string[] };
    assert.equal(winManifest.path, "tritonai-browser-host.cmd");
    assert.deepEqual(winManifest.allowed_origins, [
      "chrome-extension://nhgnlkmlbmmmlodnpjhglcoomkheaalf/",
    ]);
  });

  it("keeps credentials and pairing requests off an unverified or replaced loopback connection", async () => {
    const tempRoot = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "native-verify-"));
    const origin = "chrome-extension://" + "a".repeat(32);
    const httpToken = NodeCrypto.randomBytes(32).toString("base64url");
    let mode = "invalid";
    const requests: string[] = [];
    let sentCredential = false;
    const server = NodeHttp.createServer((req, res) => {
      requests.push(req.method + " " + req.url);
      sentCredential ||= req.headers.authorization !== undefined;
      const nonce = req.headers["x-tritonai-nonce"];
      const proof = NodeCrypto.createHmac("sha256", httpToken)
        .update("chrome-http:" + nonce)
        .digest("hex");
      res.writeHead(204, {
        "x-tritonai-proof": mode === "invalid" ? "0".repeat(64) : proof,
        connection: "close",
      });
      res.end();
    });
    try {
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      assert(address && typeof address === "object");
      const bridgeFilePath = NodePath.join(tempRoot, "bridge.json");
      const scriptPath = NodePath.join(tempRoot, "native.cjs");
      await NodeFSP.writeFile(
        scriptPath,
        renderNativeHostScript({ bridgeFilePath, allowedOrigins: [origin] }),
      );
      const pair = () => runNativeHostScript(scriptPath, origin, { version: 1, type: "pair" });
      await NodeFSP.writeFile(
        bridgeFilePath,
        JSON.stringify({ port: address.port, token: httpToken }),
        { mode: 0o600 },
      );
      assert.equal((await pair()).message?.status, "unavailable");
      assert.isEmpty(requests);
      await NodeFSP.writeFile(bridgeFilePath, JSON.stringify({ port: address.port, httpToken }));
      for (mode of ["invalid", "close"]) {
        assert.equal((await pair()).message?.status, "unavailable");
      }
      assert.isFalse(sentCredential);
      assert.deepEqual(requests, ["HEAD /auth", "HEAD /auth"]);
    } finally {
      server.close();
      await NodeFSP.rm(tempRoot, { recursive: true, force: true });
    }
  });

  it("issues single-use origin-bound tickets over Native Messaging and enforces busy/single-use semantics", async () => {
    const tempRoot = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-native-host-e2e-"));
    const identity = resolveChromeExtensionIdentity(false);
    const allowedOrigin = `chrome-extension://${identity.devExtensionId}`;
    const rogueOrigin = "chrome-extension://cccccccccccccccccccccccccccccccc";
    const bridge = await startChromeBridgeServer({
      port: 0,
      allowedOrigins: identity.allowedOrigins,
      requirePinnedOrigin: true,
    });

    try {
      const bridgeFilePath = NodePath.join(tempRoot, "chrome-browser-bridge.json");
      const scriptPath = NodePath.join(tempRoot, "native-host.cjs");
      await NodeFSP.writeFile(
        scriptPath,
        renderNativeHostScript({
          bridgeFilePath,
          allowedOrigins: [...identity.allowedOrigins],
        }),
        { encoding: "utf8", mode: 0o600 },
      );

      // Before the bridge pointer file exists, the host reports unavailable.
      const beforePointer = await runNativeHostScript(scriptPath, `${allowedOrigin}/`, {
        version: 1,
        type: "pair",
      });
      assert.equal(beforePointer.code, 0);
      assert.deepEqual(beforePointer.message, {
        version: 1,
        type: "pair",
        status: "unavailable",
      });

      // Write private 0600 bridge pointer.
      await NodeFSP.writeFile(
        bridgeFilePath,
        JSON.stringify({ port: bridge.port, httpToken: bridge.httpToken }),
        { encoding: "utf8", mode: 0o600 },
      );

      // Rogue extension origin receives no response and exits cleanly.
      const rogueReply = await runNativeHostScript(scriptPath, `${rogueOrigin}/`, {
        version: 1,
        type: "pair",
      });
      assert.equal(rogueReply.code, 0);
      assert.isNull(rogueReply.message);

      // Allowed extension receives a single-use ticket (never the runtime or manual credentials).
      const pairReply = await runNativeHostScript(scriptPath, `${allowedOrigin}/`, {
        version: 1,
        type: "pair",
      });
      assert.equal(pairReply.code, 0);
      assert.equal(pairReply.message?.status, "ready");
      assert.equal(pairReply.message?.port, bridge.port);
      const ticket = String(pairReply.message?.ticket ?? "");
      assert.isAtLeast(ticket.length, 32);
      assert.notEqual(ticket, bridge.token);
      assert.notEqual(ticket, bridge.httpToken);

      // Connect over WebSocket with ticket in hello frame (no token in URL) and wait for hello_ack.
      const ws = new WebSocket(`ws://127.0.0.1:${bridge.port}/extension`, {
        origin: allowedOrigin,
      });
      const ackPromise = new Promise<Record<string, unknown>>((resolve) => {
        ws.once("message", (raw) => resolve(JSON.parse(raw.toString()) as Record<string, unknown>));
      });
      await new Promise<void>((resolve, reject) => {
        ws.once("open", () => resolve());
        ws.once("error", reject);
      });
      ws.send(JSON.stringify({ type: "hello", version: 1, browser: "Chrome", ticket }));
      const ack = await ackPromise;
      assert.deepEqual(ack, { type: "hello_ack", version: 1 });
      await expect.poll(() => bridge.getStatus().connected).toBe(true);
      assert.equal(bridge.getStatus().pairingMode, "automatic");

      // While connected, a second profile pairing request receives status: "busy".
      const busyReply = await runNativeHostScript(scriptPath, `${allowedOrigin}/`, {
        version: 1,
        type: "pair",
      });
      assert.deepEqual(busyReply.message, { version: 1, type: "pair", status: "busy" });

      // Disconnect first profile, then confirm the consumed ticket cannot be replayed.
      ws.close();
      await expect.poll(() => bridge.getStatus().connected).toBe(false);

      const replayWs = new WebSocket(`ws://127.0.0.1:${bridge.port}/extension`, {
        origin: allowedOrigin,
      });
      const replayClose = new Promise<number>((resolve) => {
        replayWs.once("close", (code) => resolve(code));
      });
      await new Promise<void>((resolve, reject) => {
        replayWs.once("open", () => resolve());
        replayWs.once("error", reject);
      });
      replayWs.send(JSON.stringify({ type: "hello", version: 1, browser: "Chrome", ticket }));
      assert.equal(await replayClose, 1008);
    } finally {
      await bridge.close();
      await NodeFSP.rm(tempRoot, { recursive: true, force: true });
    }
  });

  it.each(["linux", "win32"] as const)(
    "leaves a running app's registration alone on %s and takes over once it stops",
    async (platform) => {
      const tempRoot = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-native-held-"));
      const identity = resolveChromeExtensionIdentity(false);
      const registry = new Map<string, string>();
      const app = (name: string) => {
        const stateDir = NodePath.join(tempRoot, name, "userdata");
        const bridgeFilePath = NodePath.join(tempRoot, name, "runtime", "bridge.json");
        const host = {
          stateDir,
          platform,
          homeDir: tempRoot,
          xdgConfigHome: NodePath.join(tempRoot, ".config"),
          runReg: async (args: readonly string[]) => {
            const [verb, key] = args as [string, string];
            if (verb === "add") registry.set(key, args[6]!);
            if (verb === "delete") registry.delete(key);
            const value = registry.get(key);
            if (verb === "query" && value === undefined) throw new Error("not found");
            return `\r\n${key}\r\n    (Default)    REG_SZ    ${value}\r\n`;
          },
        };
        return {
          register: () =>
            registerNativeMessagingHost({
              ...host,
              bridgeFilePath,
              execPath: process.execPath,
              identity,
            }),
          unregister: () =>
            unregisterNativeMessagingHost({ ...host, hostName: identity.nativeHostName }),
          writePointer: async (bridge: { readonly port: number; readonly httpToken: string }) => {
            await NodeFSP.mkdir(NodePath.dirname(bridgeFilePath), { recursive: true });
            await NodeFSP.writeFile(
              bridgeFilePath,
              JSON.stringify({ port: bridge.port, httpToken: bridge.httpToken }),
            );
          },
        };
      };
      const registeredFile = async () =>
        platform === "win32"
          ? [...registry.values()][0]
          : (
              JSON.parse(
                await NodeFSP.readFile(
                  NodePath.join(
                    tempRoot,
                    ".config/google-chrome/NativeMessagingHosts",
                    `${identity.nativeHostName}.json`,
                  ),
                  "utf8",
                ),
              ) as { path: string }
            ).path;
      const stable = app("stable");
      const nightly = app("nightly");
      const stableBridge = await startChromeBridgeServer({ port: 0 });
      try {
        await stable.writePointer(stableBridge);
        assert.isTrue((await stable.register()).registered);
        const stableFile = await registeredFile();

        const held = await nightly.register();
        assert.isFalse(held.registered);
        assert.isTrue(held.heldByOtherApp);
        assert.isNull(held.error);
        assert.equal(await registeredFile(), stableFile);
        await nightly.unregister();
        assert.equal(await registeredFile(), stableFile);
        assert.isTrue((await stable.register()).registered, "an app keeps its own registration");

        // A crash leaves the files behind with nothing answering them.
        await stableBridge.close();
        const taken = await nightly.register();
        assert.isTrue(taken.registered);
        assert.isFalse(taken.heldByOtherApp);
        assert.include(await registeredFile(), NodePath.join(tempRoot, "nightly"));

        // Another program on the abandoned port cannot pass for the app.
        const impostor = NodeHttp.createServer((_, response) => {
          response.writeHead(204, { "x-tritonai-proof": "0".repeat(64) }).end();
        });
        await new Promise<void>((resolve) => impostor.listen(0, "127.0.0.1", resolve));
        try {
          const { port } = impostor.address() as { port: number };
          await nightly.writePointer({ port, httpToken: "a".repeat(43) });
          assert.isTrue((await stable.register()).registered);
        } finally {
          await new Promise((resolve) => impostor.close(resolve));
        }
      } finally {
        await stableBridge.close();
        await NodeFSP.rm(tempRoot, { recursive: true, force: true });
      }
    },
  );

  it("registers and unregisters per-user native messaging manifests on Linux and Windows", async () => {
    const tempRoot = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-native-reg-"));
    const identity = resolveChromeExtensionIdentity(false);

    try {
      const stateDir = NodePath.join(tempRoot, "state");
      const homeDir = NodePath.join(tempRoot, "home");
      const xdgConfig = NodePath.join(homeDir, ".config");
      // Only Brave exists initially; registration still includes Google Chrome alongside Brave.
      await NodeFSP.mkdir(NodePath.join(xdgConfig, "BraveSoftware", "Brave-Browser"), {
        recursive: true,
      });

      const linuxReg = await registerNativeMessagingHost({
        stateDir,
        bridgeFilePath: NodePath.join(tempRoot, "runtime", "chrome-browser-bridge.json"),
        execPath: process.execPath,
        identity,
        platform: "linux",
        homeDir,
        xdgConfigHome: xdgConfig,
      });
      assert.isTrue(linuxReg.registered);
      assert.isNull(linuxReg.error);
      assert.equal(linuxReg.manifestPaths.length, 2);
      assert.include(linuxReg.manifestPaths[0]!, "google-chrome");

      const manifestJson = JSON.parse(
        await NodeFSP.readFile(linuxReg.manifestPaths[0]!, "utf8"),
      ) as { name: string; path: string; allowed_origins: string[] };
      assert.equal(manifestJson.name, identity.nativeHostName);
      assert.equal(manifestJson.path, linuxReg.launcherPath);
      assert.deepEqual(manifestJson.allowed_origins, [
        `chrome-extension://${identity.devExtensionId}/`,
      ]);

      // Unregistering a different install (e.g. Nightly/dev with another stateDir) leaves Stable's registration intact.
      const otherStateDir = NodePath.join(tempRoot, "other-state");
      await unregisterNativeMessagingHost({
        stateDir: otherStateDir,
        hostName: identity.nativeHostName,
        platform: "linux",
        homeDir,
        xdgConfigHome: xdgConfig,
      });
      for (const manifestPath of linuxReg.manifestPaths) {
        const stillExists = await NodeFSP.stat(manifestPath)
          .then(() => true)
          .catch(() => false);
        assert.isTrue(stillExists);
      }

      // Unregistering the owning install removes its manifest.
      await unregisterNativeMessagingHost({
        stateDir,
        hostName: identity.nativeHostName,
        platform: "linux",
        homeDir,
        xdgConfigHome: xdgConfig,
      });
      for (const manifestPath of linuxReg.manifestPaths) {
        const exists = await NodeFSP.stat(manifestPath)
          .then(() => true)
          .catch(() => false);
        assert.isFalse(exists);
      }

      // Windows registration uses reg.exe argument arrays without shell interpolation.
      const regCalls: Array<readonly string[]> = [];
      const winReg = await registerNativeMessagingHost({
        stateDir,
        bridgeFilePath: "C:\\Users\\test\\.t3\\runtime\\chrome-browser-bridge.json",
        execPath: "C:\\Program Files\\TritonAI\\TritonAI.exe",
        identity,
        platform: "win32",
        homeDir,
        runReg: async (args) => {
          if (args[0] === "add") regCalls.push(args);
        },
      });
      assert.isTrue(winReg.registered);
      assert.equal(regCalls.length, WINDOWS_NATIVE_HOST_REGISTRY_ROOTS.length);
      assert.equal(regCalls[0]![0], "add");
      assert.include(regCalls[0]![1], identity.nativeHostName);
      assert.equal(regCalls[0]![6], winReg.manifestPaths[0]);

      // Windows unregister skips keys owned by a different installation.
      const skippedDeletes: Array<readonly string[]> = [];
      await unregisterNativeMessagingHost({
        stateDir: otherStateDir,
        hostName: identity.nativeHostName,
        platform: "win32",
        homeDir,
        runReg: async (args) => {
          if (args[0] === "query") {
            return `\r\n${args[1]}\r\n    (Default)    REG_SZ    ${winReg.manifestPaths[0]}\r\n`;
          }
          skippedDeletes.push(args);
          return "";
        },
      });
      assert.equal(skippedDeletes.length, 0);

      // Windows unregister deletes keys owned by this installation, including localized reg output.
      const deleteCalls: Array<readonly string[]> = [];
      await unregisterNativeMessagingHost({
        stateDir,
        hostName: identity.nativeHostName,
        platform: "win32",
        homeDir,
        runReg: async (args) => {
          if (args[0] === "query") {
            return `\r\n${args[1]}\r\n    (Standard)    REG_SZ    ${winReg.manifestPaths[0]}\r\n`;
          }
          deleteCalls.push(args);
          return "";
        },
      });
      assert.equal(deleteCalls.length, WINDOWS_NATIVE_HOST_REGISTRY_ROOTS.length);
      assert.equal(deleteCalls[0]![0], "delete");
    } finally {
      await NodeFSP.rm(tempRoot, { recursive: true, force: true });
    }
  });
});
