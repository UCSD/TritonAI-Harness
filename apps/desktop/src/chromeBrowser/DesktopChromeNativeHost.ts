// @effect-diagnostics nodeBuiltinImport:off -- Per-user Chrome Native Messaging host installer and extension identity resolver.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import chromeExtensionConfig from "../../chrome-extension.config.json" with { type: "json" };

const NATIVE_HOST_MARKER = "Written by TritonAI Harness: Chrome Native Messaging pairing host.";

const HOST_SCRIPT_FILENAME = "native-host.cjs";

const EXTENSION_ID_PATTERN = /^[a-p]{32}$/u;
const HOST_NAME_PATTERN = /^[a-z0-9_]+(\.[a-z0-9_]+)*$/u;

export interface ChromeExtensionIdentity {
  readonly nativeHostName: string;
  readonly defaultPort: number;
  readonly devExtensionId: string;
  readonly storeExtensionId: string | null;
  readonly storeUrl: string | null;
  readonly distribution: "store" | "unpacked";
  readonly allowedExtensionIds: readonly string[];
  readonly allowedOrigins: ReadonlySet<string>;
  readonly requirePinnedOrigin: boolean;
}

export interface NativeHostRegistrationResult {
  readonly registered: boolean;
  /** Another running Harness app holds the registration, so this one left it in place. */
  readonly heldByOtherApp: boolean;
  readonly hostDir: string;
  readonly launcherPath: string;
  readonly manifestPaths: readonly string[];
  readonly error: string | null;
}

const shellWord = (value: string): string => `'${value.replaceAll("'", `'"'"'`)}'`;
/** cmd.exe expands `%` even inside quotes; Windows paths cannot contain `"`. */
const cmdText = (value: string): string => value.replaceAll("%", "%%");
const cmdWord = (value: string): string => `"${cmdText(value)}"`;

function normalizeOptionalExtensionId(value: unknown): string | null {
  return typeof value === "string" && EXTENSION_ID_PATTERN.test(value) ? value : null;
}

function normalizeOptionalHttpsUrl(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const parsed = new URL(value.trim());
    return parsed.protocol === "https:" ? parsed.href : null;
  } catch {
    return null;
  }
}

export function resolveChromeExtensionIdentity(
  isPackaged: boolean,
  overrides?: {
    readonly storeExtensionId?: string | null;
    readonly storeUrl?: string | null;
  },
): ChromeExtensionIdentity {
  const nativeHostName = HOST_NAME_PATTERN.test(chromeExtensionConfig.nativeHostName)
    ? chromeExtensionConfig.nativeHostName
    : "edu.ucsd.tritonai.browser";
  const defaultPort =
    Number.isInteger(chromeExtensionConfig.defaultPort) &&
    chromeExtensionConfig.defaultPort >= 1024 &&
    chromeExtensionConfig.defaultPort <= 65535
      ? chromeExtensionConfig.defaultPort
      : 43188;
  const devExtensionId = chromeExtensionConfig.dev.extensionId;
  const storeExtensionId =
    overrides && "storeExtensionId" in overrides
      ? normalizeOptionalExtensionId(overrides.storeExtensionId)
      : normalizeOptionalExtensionId(chromeExtensionConfig.store.extensionId);
  const storeUrl =
    overrides && "storeUrl" in overrides
      ? normalizeOptionalHttpsUrl(overrides.storeUrl)
      : normalizeOptionalHttpsUrl(chromeExtensionConfig.store.url);

  const allowedExtensionIds = storeExtensionId
    ? isPackaged
      ? [storeExtensionId]
      : Array.from(new Set([storeExtensionId, devExtensionId]))
    : [devExtensionId];

  const allowedOrigins = new Set<string>();
  for (const id of allowedExtensionIds) {
    allowedOrigins.add(`chrome-extension://${id}`);
    allowedOrigins.add(`edge-extension://${id}`);
  }

  return {
    nativeHostName,
    defaultPort,
    devExtensionId,
    storeExtensionId,
    storeUrl,
    distribution: storeExtensionId && storeUrl ? "store" : "unpacked",
    allowedExtensionIds,
    allowedOrigins,
    requirePinnedOrigin: Boolean(isPackaged && storeExtensionId),
  };
}

/**
 * Generates a self-contained CommonJS Native Messaging host script (no external deps).
 * Chrome starts it with the caller origin on argv, writes one length-prefixed JSON
 * pairing request to stdin, reads one length-prefixed JSON reply from stdout, and exits.
 */
export function renderNativeHostScript(input: {
  readonly bridgeFilePath: string;
  readonly allowedOrigins: readonly string[];
}): string {
  const bakedBridgePath = JSON.stringify(input.bridgeFilePath);
  const bakedOrigins = JSON.stringify([...input.allowedOrigins]);
  return [
    `// ${NATIVE_HOST_MARKER}`,
    '"use strict";',
    'const fs = require("node:fs");',
    'const http = require("node:http");',
    'const crypto = require("node:crypto");',
    `const BRIDGE_FILE = ${bakedBridgePath};`,
    `const ALLOWED_ORIGINS = new Set(${bakedOrigins});`,
    "const ORIGIN_PATTERN = /^((?:chrome|edge)-extension:\\/\\/[a-p]{32})\\/?$/u;",
    "const MAX_REQUEST_BYTES = 4096;",
    "",
    "function writeFrame(payload) {",
    "  const body = Buffer.from(JSON.stringify(payload), 'utf8');",
    "  const header = Buffer.alloc(4);",
    "  header.writeUInt32LE(body.length, 0);",
    "  process.stdout.write(Buffer.concat([header, body]));",
    "}",
    "",
    "function replyAndExit(payload) {",
    "  writeFrame(payload);",
    "  process.stdout.end(() => process.exit(0));",
    "}",
    "",
    "function extractCallerOrigin(argv) {",
    "  for (const arg of argv) {",
    "    const match = ORIGIN_PATTERN.exec(arg);",
    "    if (match) return match[1];",
    "  }",
    "  return null;",
    "}",
    "",
    "function readPrivateBridgePointer(filePath) {",
    "  try {",
    "    const stat = fs.lstatSync(filePath);",
    "    if (!stat.isFile() || stat.isSymbolicLink()) return null;",
    '    if (process.platform !== "win32") {',
    "      if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) return null;",
    "      if ((stat.mode & 0o077) !== 0) return null;",
    "    }",
    "    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));",
    "    if (!parsed || typeof parsed !== 'object') return null;",
    "    const port = Number(parsed.port);",
    "    const httpToken = typeof parsed.httpToken === 'string' ? parsed.httpToken : '';",
    "    if (!Number.isInteger(port) || port < 1024 || port > 65535 || !/^[a-zA-Z0-9_-]{43}$/u.test(httpToken)) return null;",
    "    return { port, httpToken };",
    "  } catch {",
    "    return null;",
    "  }",
    "}",
    "",
    "function verifyBridge(pointer, agent) {",
    "  return new Promise((resolve) => {",
    '    const nonce = crypto.randomBytes(32).toString("hex");',
    '    const expected = crypto.createHmac("sha256", pointer.httpToken).update("chrome-http:" + nonce).digest();',
    "    const probe = http.request({",
    '      agent, host: "127.0.0.1", port: pointer.port, method: "HEAD", path: "/auth",',
    '      headers: { "x-tritonai-nonce": nonce }, timeout: 2500,',
    "    }, (res) => {",
    "      const socket = res.socket;",
    '      const proof = res.headers["x-tritonai-proof"];',
    '      res.on("error", () => resolve(null));',
    '      res.on("end", () => {',
    '        const valid = res.statusCode === 204 && typeof proof === "string" && /^[0-9a-f]{64}$/u.test(proof) &&',
    '          crypto.timingSafeEqual(expected, Buffer.from(proof, "hex"));',
    "        resolve(valid ? socket : null);",
    "      });",
    "      res.resume();",
    "    });",
    '    probe.on("timeout", () => { probe.destroy(); resolve(null); });',
    '    probe.on("error", () => resolve(null));',
    "    probe.end();",
    "  });",
    "}",
    "",
    "async function requestTicket(pointer, origin) {",
    "  const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });",
    "  try {",
    "    const verified = await verifyBridge(pointer, agent);",
    '    if (!verified) return { version: 1, type: "pair", status: "unavailable" };',
    "    return await requestVerifiedTicket(pointer, origin, agent, verified);",
    "  } finally {",
    "    agent.destroy();",
    "  }",
    "}",
    "",
    "function requestVerifiedTicket(pointer, origin, agent, verified) {",
    "  return new Promise((resolve) => {",
    "    const body = JSON.stringify({ origin });",
    "    const req = http.request(",
    "      {",
    "        agent,",
    '        host: "127.0.0.1",',
    "        port: pointer.port,",
    '        method: "POST",',
    '        path: "/native/ticket",',
    "        timeout: 2500,",
    "        headers: {",
    '          "content-type": "application/json",',
    '          "content-length": Buffer.byteLength(body),',
    "        },",
    "      },",
    "      (res) => {",
    "        const chunks = [];",
    "        res.on('error', () => resolve({version: 1, type: 'pair', status: 'unavailable'}));",
    "        res.on('data', (chunk) => chunks.push(chunk));",
    "        res.on('end', () => {",
    "          let parsed = null;",
    "          try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {}",
    "          if (res.statusCode === 200 && parsed && parsed.result && typeof parsed.result.ticket === 'string') {",
    "            resolve({",
    "              version: 1,",
    '              type: "pair",',
    '              status: "ready",',
    "              port: parsed.result.port,",
    "              ticket: parsed.result.ticket,",
    "              expiresInMs: parsed.result.expiresInMs || 30000,",
    "            });",
    "            return;",
    "          }",
    "          if (res.statusCode === 409) {",
    '            resolve({ version: 1, type: "pair", status: "busy" });',
    "            return;",
    "          }",
    "          if (res.statusCode === 503 && parsed && parsed.error && parsed.error.code === 'BRIDGE_DISABLED') {",
    '            resolve({ version: 1, type: "pair", status: "disabled" });',
    "            return;",
    "          }",
    '          resolve({ version: 1, type: "pair", status: "unavailable" });',
    "        });",
    "      },",
    "    );",
    "    req.on('timeout', () => {",
    "      req.destroy();",
    '      resolve({ version: 1, type: "pair", status: "unavailable" });',
    "    });",
    "    req.on('error', () => {",
    '      resolve({ version: 1, type: "pair", status: "unavailable" });',
    "    });",
    '    req.once("socket", (socket) => {',
    "      if (socket !== verified || socket.destroyed) {",
    "        req.destroy();",
    '        resolve({ version: 1, type: "pair", status: "unavailable" });',
    "        return;",
    "      }",
    '      req.setHeader("authorization", "Bearer " + pointer.httpToken);',
    "      req.end(body);",
    "    });",
    "  });",
    "}",
    "",
    "const callerOrigin = extractCallerOrigin(process.argv.slice(2));",
    "if (!callerOrigin || !ALLOWED_ORIGINS.has(callerOrigin)) {",
    "  process.exit(0);",
    "}",
    "",
    "let buffer = Buffer.alloc(0);",
    "let handled = false;",
    "function handleBuffer() {",
    "  if (handled || buffer.length < 4) return;",
    "  const expectedLength = buffer.readUInt32LE(0);",
    "  if (expectedLength === 0 || expectedLength > MAX_REQUEST_BYTES) {",
    "    handled = true;",
    '    replyAndExit({ version: 1, type: "pair", status: "error" });',
    "    return;",
    "  }",
    "  if (buffer.length < 4 + expectedLength) return;",
    "  handled = true;",
    "  let message = null;",
    "  try {",
    "    message = JSON.parse(buffer.subarray(4, 4 + expectedLength).toString('utf8'));",
    "  } catch {",
    '    replyAndExit({ version: 1, type: "pair", status: "error" });',
    "    return;",
    "  }",
    '  if (!message || message.type !== "pair" || message.version !== 1) {',
    '    replyAndExit({ version: 1, type: "pair", status: "error" });',
    "    return;",
    "  }",
    "  const pointer = readPrivateBridgePointer(BRIDGE_FILE);",
    "  if (!pointer) {",
    '    replyAndExit({ version: 1, type: "pair", status: "unavailable" });',
    "    return;",
    "  }",
    "  void requestTicket(pointer, callerOrigin).then(replyAndExit);",
    "}",
    "",
    "process.stdin.on('data', (chunk) => {",
    "  if (handled) return;",
    "  buffer = Buffer.concat([buffer, chunk]);",
    "  if (buffer.length > 4 + MAX_REQUEST_BYTES) {",
    "    handled = true;",
    '    replyAndExit({ version: 1, type: "pair", status: "error" });',
    "    return;",
    "  }",
    "  handleBuffer();",
    "});",
    "process.stdin.on('end', () => {",
    "  if (!handled) process.exit(0);",
    "});",
    "",
  ].join("\n");
}

export function renderNativeHostLauncher(input: {
  readonly platform: NodeJS.Platform;
  readonly execPath: string;
  readonly hostScriptPath: string;
  readonly bridgeFilePath: string;
}): string {
  if (input.platform === "win32") {
    const utf8 = [input.execPath, input.hostScriptPath, input.bridgeFilePath].some((value) =>
      [...value].some((character) => character.codePointAt(0)! > 0x7f),
    );
    return [
      "@echo off",
      `rem ${NATIVE_HOST_MARKER}`,
      "setlocal EnableExtensions DisableDelayedExpansion",
      ...(utf8 ? ["chcp 65001 >nul"] : []),
      // Exit silently without spawning Electron when the desktop app is closed or moved.
      `if not exist ${cmdWord(input.bridgeFilePath)} exit /b 0`,
      `if not exist ${cmdWord(input.execPath)} exit /b 0`,
      'set "ELECTRON_RUN_AS_NODE=1"',
      "goto run",
      ":run",
      `${cmdWord(input.execPath)} ${cmdWord(input.hostScriptPath)} %*`,
      "exit /b %ERRORLEVEL%",
      "",
    ].join("\r\n");
  }

  return [
    "#!/bin/sh",
    `# ${NATIVE_HOST_MARKER}`,
    `[ -f ${shellWord(input.bridgeFilePath)} ] || exit 0`,
    `[ -x ${shellWord(input.execPath)} ] || exit 0`,
    "export ELECTRON_RUN_AS_NODE=1",
    `exec ${shellWord(input.execPath)} ${shellWord(input.hostScriptPath)} "$@"`,
    "",
  ].join("\n");
}

export function renderNativeHostManifest(input: {
  readonly hostName: string;
  readonly launcherPath: string;
  readonly allowedExtensionIds: readonly string[];
  readonly platform: NodeJS.Platform;
}): string {
  const manifest = {
    name: input.hostName,
    description: "TritonAI Browser local pairing host",
    // On Windows, Chrome supports a path relative to the manifest directory, avoiding backslash escapes.
    path:
      input.platform === "win32" ? NodePath.win32.basename(input.launcherPath) : input.launcherPath,
    type: "stdio",
    allowed_origins: input.allowedExtensionIds.map((id) => `chrome-extension://${id}/`),
  };
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

export const WINDOWS_NATIVE_HOST_REGISTRY_ROOTS = [
  "HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts",
  "HKCU\\Software\\Chromium\\NativeMessagingHosts",
  "HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts",
  "HKCU\\Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts",
] as const;

function resolvePosixNativeMessagingManifestPaths(input: {
  readonly platform: NodeJS.Platform;
  readonly homeDir: string;
  readonly xdgConfigHome?: string;
  readonly hostName: string;
  readonly includeAll?: boolean;
  readonly existsSync?: (dir: string) => boolean;
}): readonly string[] {
  const exists = input.existsSync ?? NodeFS.existsSync;
  const filename = `${input.hostName}.json`;
  const candidates: readonly string[] =
    input.platform === "darwin"
      ? [
          NodePath.join(input.homeDir, "Library", "Application Support", "Google", "Chrome"),
          NodePath.join(input.homeDir, "Library", "Application Support", "Chromium"),
          NodePath.join(input.homeDir, "Library", "Application Support", "Microsoft Edge"),
          NodePath.join(
            input.homeDir,
            "Library",
            "Application Support",
            "BraveSoftware",
            "Brave-Browser",
          ),
        ]
      : (() => {
          const configHome = input.xdgConfigHome?.trim()
            ? NodePath.resolve(input.xdgConfigHome.trim())
            : NodePath.join(input.homeDir, ".config");
          return [
            NodePath.join(configHome, "google-chrome"),
            NodePath.join(configHome, "chromium"),
            NodePath.join(configHome, "microsoft-edge"),
            NodePath.join(configHome, "BraveSoftware", "Brave-Browser"),
          ];
        })();

  if (input.includeAll) {
    return candidates.map((root) => NodePath.join(root, "NativeMessagingHosts", filename));
  }
  const existing = candidates.filter((root) => exists(root));
  const selected = Array.from(new Set([candidates[0]!, ...existing]));
  return selected.map((root) => NodePath.join(root, "NativeMessagingHosts", filename));
}

async function writeFileAtomic(
  filePath: string,
  content: string,
  mode: number,
  platform: NodeJS.Platform,
): Promise<void> {
  const dir = NodePath.dirname(filePath);
  await NodeFSP.mkdir(dir, { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${NodeCrypto.randomBytes(6).toString("hex")}.tmp`;
  await NodeFSP.writeFile(tempPath, content, { encoding: "utf8", mode });
  if (platform !== "win32") {
    await NodeFSP.chmod(tempPath, mode).catch(() => undefined);
  }
  await NodeFSP.rename(tempPath, filePath);
}

function runWindowsReg(args: readonly string[]): Promise<string> {
  const systemRoot = process.env.SystemRoot || "C:\\Windows";
  const regExe = NodePath.join(systemRoot, "System32", "reg.exe");
  return new Promise((resolve, reject) => {
    NodeChildProcess.execFile(
      regExe,
      [...args],
      { windowsHide: true, encoding: "utf8", timeout: 5_000 },
      (error, stdout) => {
        if (error) reject(error);
        else resolve(typeof stdout === "string" ? stdout : "");
      },
    );
  });
}

function parseWindowsRegDefaultValue(output: string): string | null {
  for (const line of output.split(/\r?\n/u)) {
    // `reg query <key> /ve` returns only the default value, whose display label is localized
    // (e.g. `(Default)`, `(Standard)`, `(Predeterminado)`).
    const match = /^\s*\S.*?\s+REG_(?:SZ|EXPAND_SZ)\s+(.*)$/iu.exec(line);
    if (match?.[1] !== undefined) {
      return match[1].trim();
    }
  }
  return null;
}

function normalizeWindowsPath(filePath: string): string {
  return NodePath.win32.normalize(filePath).toLowerCase();
}

/** Proves an app is running with the bridge on; files a crash left behind cannot answer. */
async function isBridgeRunning(bridgeFilePath: string): Promise<boolean> {
  const pointer = JSON.parse(await NodeFSP.readFile(bridgeFilePath, "utf8")) as {
    readonly port?: unknown;
    readonly httpToken?: unknown;
  };
  const { port, httpToken } = pointer;
  if (typeof port !== "number" || typeof httpToken !== "string") return false;
  const nonce = NodeCrypto.randomBytes(32).toString("hex");
  const expected = NodeCrypto.createHmac("sha256", httpToken)
    .update(`chrome-http:${nonce}`)
    .digest("hex");
  return new Promise((resolve) => {
    const probe = NodeHttp.request(
      {
        host: "127.0.0.1",
        port,
        method: "HEAD",
        path: "/auth",
        headers: { "x-tritonai-nonce": nonce },
        agent: false,
        signal: AbortSignal.timeout(2_500),
      },
      (response) => {
        response.resume();
        resolve(response.headers["x-tritonai-proof"] === expected);
      },
    );
    probe.on("error", () => resolve(false));
    probe.end();
  });
}

/** Stable and Nightly share one host name, so a registration can belong to the other app. */
async function isHeldByOtherApp(
  registeredHostDirs: readonly string[],
  own: { readonly hostDir: string; readonly bridgeFilePath: string },
): Promise<boolean> {
  for (const otherDir of new Set(registeredHostDirs)) {
    if (NodePath.relative(otherDir, own.hostDir) === "") continue;
    try {
      const script = await NodeFSP.readFile(NodePath.join(otherDir, HOST_SCRIPT_FILENAME), "utf8");
      const literal = /^const BRIDGE_FILE = (".*");$/mu.exec(script)?.[1];
      if (!script.includes(NATIVE_HOST_MARKER) || literal === undefined) continue;
      const bridgeFile = JSON.parse(literal) as string;
      // Development builds share the Stable runtime file, which now names this bridge.
      if (NodePath.relative(bridgeFile, own.bridgeFilePath) === "") continue;
      if (await isBridgeRunning(bridgeFile)) return true;
    } catch {
      // A missing or unreadable host cannot serve Chrome, so it holds nothing.
    }
  }
  return false;
}

async function readManifestLauncherPath(manifestPath: string): Promise<string | null> {
  try {
    const { path } = JSON.parse(await NodeFSP.readFile(manifestPath, "utf8")) as {
      readonly path?: unknown;
    };
    return typeof path === "string" ? path : null;
  } catch {
    return null;
  }
}

export async function registerNativeMessagingHost(input: {
  readonly stateDir: string;
  readonly bridgeFilePath: string;
  readonly execPath: string;
  readonly identity: ChromeExtensionIdentity;
  readonly platform: NodeJS.Platform;
  readonly homeDir?: string;
  readonly xdgConfigHome?: string;
  readonly runReg?: (args: readonly string[]) => Promise<string | void>;
}): Promise<NativeHostRegistrationResult> {
  const platform = input.platform;
  const homeDir = input.homeDir ?? NodeOS.homedir();
  const hostDir = NodePath.join(input.stateDir, "chrome-browser", "native");
  const hostScriptPath = NodePath.join(hostDir, HOST_SCRIPT_FILENAME);
  const launcherPath = NodePath.join(
    hostDir,
    platform === "win32" ? "tritonai-browser-host.cmd" : "tritonai-browser-host.sh",
  );

  const execReg = input.runReg ?? runWindowsReg;
  const posixManifestPaths =
    platform === "win32"
      ? []
      : resolvePosixNativeMessagingManifestPaths({
          platform,
          homeDir,
          ...(input.xdgConfigHome !== undefined
            ? { xdgConfigHome: input.xdgConfigHome }
            : process.env.XDG_CONFIG_HOME !== undefined
              ? { xdgConfigHome: process.env.XDG_CONFIG_HOME }
              : {}),
          hostName: input.identity.nativeHostName,
        });

  try {
    const registeredFiles =
      platform === "win32"
        ? await Promise.all(
            WINDOWS_NATIVE_HOST_REGISTRY_ROOTS.map((root) =>
              execReg(["query", `${root}\\${input.identity.nativeHostName}`, "/ve"]).then(
                (output) =>
                  typeof output === "string" ? parseWindowsRegDefaultValue(output) : null,
                () => null,
              ),
            ),
          )
        : await Promise.all(posixManifestPaths.map(readManifestLauncherPath));
    const registeredHostDirs = registeredFiles.flatMap((file) =>
      file === null ? [] : [NodePath.dirname(file)],
    );
    if (
      await isHeldByOtherApp(registeredHostDirs, { hostDir, bridgeFilePath: input.bridgeFilePath })
    ) {
      return {
        registered: false,
        heldByOtherApp: true,
        hostDir,
        launcherPath,
        manifestPaths: [],
        error: null,
      };
    }

    await NodeFSP.mkdir(hostDir, { recursive: true, mode: 0o700 });
    if (platform !== "win32") {
      await NodeFSP.chmod(hostDir, 0o700).catch(() => undefined);
    }

    const scriptContent = renderNativeHostScript({
      bridgeFilePath: input.bridgeFilePath,
      allowedOrigins: [...input.identity.allowedOrigins],
    });
    await writeFileAtomic(hostScriptPath, scriptContent, 0o600, platform);

    const launcherContent = renderNativeHostLauncher({
      platform,
      execPath: input.execPath,
      hostScriptPath,
      bridgeFilePath: input.bridgeFilePath,
    });
    await writeFileAtomic(launcherPath, launcherContent, 0o755, platform);

    const manifestContent = renderNativeHostManifest({
      hostName: input.identity.nativeHostName,
      launcherPath,
      allowedExtensionIds: input.identity.allowedExtensionIds,
      platform,
    });

    if (platform === "win32") {
      const manifestPath = NodePath.join(hostDir, `${input.identity.nativeHostName}.json`);
      await writeFileAtomic(manifestPath, manifestContent, 0o644, platform);
      for (const root of WINDOWS_NATIVE_HOST_REGISTRY_ROOTS) {
        const key = `${root}\\${input.identity.nativeHostName}`;
        await execReg(["add", key, "/ve", "/t", "REG_SZ", "/d", manifestPath, "/f"]);
      }
      return {
        registered: true,
        heldByOtherApp: false,
        hostDir,
        launcherPath,
        manifestPaths: [manifestPath],
        error: null,
      };
    }

    for (const manifestPath of posixManifestPaths) {
      await writeFileAtomic(manifestPath, manifestContent, 0o644, platform);
    }
    return {
      registered: true,
      heldByOtherApp: false,
      hostDir,
      launcherPath,
      manifestPaths: posixManifestPaths,
      error: null,
    };
  } catch (cause) {
    return {
      registered: false,
      heldByOtherApp: false,
      hostDir,
      launcherPath,
      manifestPaths: [],
      error: cause instanceof Error ? cause.message : String(cause),
    };
  }
}

export async function unregisterNativeMessagingHost(input: {
  readonly stateDir: string;
  readonly hostName: string;
  readonly platform: NodeJS.Platform;
  readonly homeDir?: string;
  readonly xdgConfigHome?: string;
  readonly runReg?: (args: readonly string[]) => Promise<string | void>;
}): Promise<void> {
  const platform = input.platform;
  const homeDir = input.homeDir ?? NodeOS.homedir();
  const hostDir = NodePath.join(input.stateDir, "chrome-browser", "native");

  if (platform === "win32") {
    const expectedManifestPath = NodePath.join(hostDir, `${input.hostName}.json`);
    const normalizedExpected = normalizeWindowsPath(expectedManifestPath);
    const execReg = input.runReg ?? runWindowsReg;
    for (const root of WINDOWS_NATIVE_HOST_REGISTRY_ROOTS) {
      const key = `${root}\\${input.hostName}`;
      const queryOutput = await execReg(["query", key, "/ve"]).catch(() => null);
      if (typeof queryOutput !== "string") continue;
      const currentValue = parseWindowsRegDefaultValue(queryOutput);
      if (currentValue === null || normalizeWindowsPath(currentValue) !== normalizedExpected) {
        continue;
      }
      await execReg(["delete", key, "/f"]).catch(() => undefined);
    }
  } else {
    const expectedLauncherPath = NodePath.join(hostDir, "tritonai-browser-host.sh");
    const manifestPaths = resolvePosixNativeMessagingManifestPaths({
      platform,
      homeDir,
      ...(input.xdgConfigHome !== undefined
        ? { xdgConfigHome: input.xdgConfigHome }
        : process.env.XDG_CONFIG_HOME !== undefined
          ? { xdgConfigHome: process.env.XDG_CONFIG_HOME }
          : {}),
      hostName: input.hostName,
      includeAll: true,
    });
    for (const manifestPath of manifestPaths) {
      if ((await readManifestLauncherPath(manifestPath)) !== expectedLauncherPath) continue;
      await NodeFSP.rm(manifestPath, { force: true }).catch(() => undefined);
    }
  }
  await NodeFSP.rm(hostDir, { recursive: true, force: true }).catch(() => undefined);
}

// Chrome rejects chrome:// links from external apps. Its macOS scripting interface
// can open a new tab with the user's Automation consent. Send no browser data back
// and never accept a script, URL or path from the renderer.
export async function tryOpenChromeExtensions(platform: NodeJS.Platform): Promise<boolean> {
  if (platform !== "darwin") return false;
  if (
    !NodeFS.existsSync("/Applications/Google Chrome.app") &&
    !NodeFS.existsSync(NodePath.join(NodeOS.homedir(), "Applications", "Google Chrome.app"))
  )
    return false;
  const script = `tell application id "com.google.Chrome"
  activate
  if (count of windows) is 0 then make new window
  tell front window to set setupTab to make new tab with properties {URL:"chrome://extensions/"}
  repeat 20 times
    if frontmost and not (loading of setupTab) then exit repeat
    delay 0.05
  end repeat
end tell
return true`;
  return new Promise((resolve) => {
    NodeChildProcess.execFile(
      "/usr/bin/osascript",
      ["-e", script],
      { timeout: 30_000, env: { PATH: "/usr/bin:/bin" } },
      (error) => resolve(error === null),
    );
  });
}

// A background Electron process can reveal the right item behind Chrome. Ask
// Launch Services to select it and bring Finder forward without scripting Finder.
export async function revealChromeExtensionInFinder(extensionPath: string): Promise<boolean> {
  const open = (args: string[]) =>
    new Promise<boolean>((resolve) => {
      NodeChildProcess.execFile(
        "/usr/bin/open",
        args,
        { timeout: 5_000, env: { PATH: "/usr/bin:/bin" } },
        (error) => resolve(error === null),
      );
    });
  if (!(await open(["-R", extensionPath]))) return false;
  await open(["-b", "com.apple.finder"]);
  return true;
}

/**
 * Attempts to open a Chrome Web Store URL directly in Google Chrome (so macOS Safari or
 * Linux Firefox users land in Chrome), returning false when Chrome is not found so the
 * caller can fall back to the OS default browser.
 */
export async function tryOpenUrlInChrome(url: string, platform: NodeJS.Platform): Promise<boolean> {
  const spawnEnv: NodeJS.ProcessEnv = { ...process.env };
  delete spawnEnv.ELECTRON_RUN_AS_NODE;
  const spawnDetached = (command: string, args: readonly string[]): Promise<boolean> =>
    new Promise((resolve) => {
      try {
        const child = NodeChildProcess.spawn(command, [...args], {
          detached: true,
          stdio: "ignore",
          windowsHide: true,
          env: spawnEnv,
        });
        let settled = false;
        child.once("error", () => {
          if (!settled) {
            settled = true;
            resolve(false);
          }
        });
        child.once("spawn", () => {
          child.unref();
          if (!settled) {
            settled = true;
            resolve(true);
          }
        });
      } catch {
        resolve(false);
      }
    });

  if (platform === "darwin") {
    if (!NodeFS.existsSync("/Applications/Google Chrome.app")) return false;
    return spawnDetached("/usr/bin/open", ["-a", "Google Chrome", url]);
  }
  if (platform === "win32") {
    const candidates = [
      process.env.PROGRAMFILES &&
        NodePath.join(process.env.PROGRAMFILES, "Google", "Chrome", "Application", "chrome.exe"),
      process.env["PROGRAMFILES(X86)"] &&
        NodePath.join(
          process.env["PROGRAMFILES(X86)"],
          "Google",
          "Chrome",
          "Application",
          "chrome.exe",
        ),
      process.env.LOCALAPPDATA &&
        NodePath.join(process.env.LOCALAPPDATA, "Google", "Chrome", "Application", "chrome.exe"),
    ].filter((value): value is string => Boolean(value && NodeFS.existsSync(value)));
    for (const exe of candidates) {
      if (await spawnDetached(exe, [url])) return true;
    }
    return false;
  }
  for (const bin of ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"]) {
    if (await spawnDetached(bin, [url])) return true;
  }
  return false;
}
