#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off -- Standalone Node build script for reproducible Chrome extension packaging.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";
import * as NodeZlib from "node:zlib";

export interface ChromeExtensionBuildConfig {
  readonly upstreamRepo: string;
  readonly upstreamCommit: string;
  readonly version: string;
  readonly brand: {
    readonly displayName: string;
    readonly brandColor: string;
    readonly privacyUrl: string;
    readonly iconPath: string;
  };
  readonly defaultPort: number;
  readonly nativeHostName: string;
  readonly dev: {
    readonly publicKey: string;
    readonly extensionId: string;
  };
  readonly store: {
    readonly extensionId: string | null;
    readonly url: string | null;
  };
}

const SCRIPT_DIR = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
export const REPO_ROOT = NodePath.resolve(SCRIPT_DIR, "..");
export const DEFAULT_CONFIG_PATH = NodePath.join(
  REPO_ROOT,
  "apps",
  "desktop",
  "chrome-extension.config.json",
);
export const DEFAULT_UNPACKED_OUT = NodePath.join(
  REPO_ROOT,
  "apps",
  "desktop",
  "resources",
  "chrome-extension",
);

const EXTENSION_ID_PATTERN = /^[a-p]{32}$/u;
const HOST_NAME_PATTERN = /^[a-z0-9_]+(\.[a-z0-9_]+)*$/u;

export function deriveExtensionIdFromPublicKey(publicKeyBase64: string): string {
  const normalized = publicKeyBase64.replace(/\s+/gu, "");
  const der = Buffer.from(normalized, "base64");
  if (!der.length || der.toString("base64") !== normalized) {
    throw new Error("Invalid base64 DER SubjectPublicKeyInfo public key.");
  }
  // Confirm the DER bytes parse as a valid public key, never a private key or garbage.
  NodeCrypto.createPublicKey({ key: der, format: "der", type: "spki" });
  const digest = NodeCrypto.createHash("sha256").update(der).digest();
  let extensionId = "";
  for (let index = 0; index < 16; index += 1) {
    const byte = digest[index]!;
    extensionId += String.fromCharCode(97 + ((byte >> 4) & 0xf));
    extensionId += String.fromCharCode(97 + (byte & 0xf));
  }
  return extensionId;
}

export function validateChromeExtensionConfig(raw: unknown): ChromeExtensionBuildConfig {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new Error("chrome-extension.config.json must be a JSON object.");
  }
  const config = raw as ChromeExtensionBuildConfig;
  if (!/^[0-9a-f]{40}$/iu.test(config.upstreamCommit ?? "")) {
    throw new Error("upstreamCommit must be a pinned 40-character Git SHA.");
  }
  if (!HOST_NAME_PATTERN.test(config.nativeHostName ?? "")) {
    throw new Error("nativeHostName must match Chrome Native Messaging host naming rules.");
  }
  if (
    !Number.isInteger(config.defaultPort) ||
    config.defaultPort < 1024 ||
    config.defaultPort > 65535
  ) {
    throw new Error("defaultPort must be an integer between 1024 and 65535.");
  }
  const derivedDevId = deriveExtensionIdFromPublicKey(config.dev.publicKey);
  if (derivedDevId !== config.dev.extensionId) {
    throw new Error(
      `dev.extensionId (${config.dev.extensionId}) does not match derived key ID (${derivedDevId}).`,
    );
  }
  if (config.store.extensionId !== null && !EXTENSION_ID_PATTERN.test(config.store.extensionId)) {
    throw new Error("store.extensionId must be null or a 32-character Chrome extension ID.");
  }
  if (config.store.url !== null) {
    let parsed: URL;
    try {
      parsed = new URL(config.store.url);
    } catch {
      throw new Error("store.url must be null or a valid HTTPS URL.");
    }
    if (parsed.protocol !== "https:") {
      throw new Error("store.url must use HTTPS.");
    }
  }
  return config;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export interface ZipEntryInput {
  readonly name: string;
  readonly data: Buffer;
}

/** Deterministic ZIP builder with fixed DOS timestamp and sorted entries. */
export function buildDeterministicZip(entries: readonly ZipEntryInput[]): Buffer {
  const sorted = [...entries].toSorted((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  // Fixed timestamp: 2026-01-01 00:00:00
  const dosTime = 0x0000;
  const dosDate = ((2026 - 1980) << 9) | (1 << 5) | 1;
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of sorted) {
    const nameBytes = Buffer.from(entry.name, "utf8");
    const checksum = crc32(entry.data);
    const compressed = NodeZlib.deflateRawSync(entry.data, { level: 9 });
    const useDeflate = compressed.length < entry.data.length;
    const method = useDeflate ? 8 : 0;
    const payload = useDeflate ? compressed : entry.data;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0x0800, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(checksum, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(entry.data.length, 22);
    localHeader.writeUInt16LE(nameBytes.length, 26);
    localHeader.writeUInt16LE(0, 28);
    localParts.push(localHeader, nameBytes, payload);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE((3 << 8) | 20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0x0800, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(checksum, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(entry.data.length, 24);
    centralHeader.writeUInt16LE(nameBytes.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    centralHeader.writeUInt32LE(offset, 42);
    centralParts.push(centralHeader, nameBytes);

    offset += localHeader.length + nameBytes.length + payload.length;
  }

  const centralDirectory = Buffer.concat(centralParts);
  const endRecord = Buffer.alloc(22);
  endRecord.writeUInt32LE(0x06054b50, 0);
  endRecord.writeUInt16LE(0, 4);
  endRecord.writeUInt16LE(0, 6);
  endRecord.writeUInt16LE(sorted.length, 8);
  endRecord.writeUInt16LE(sorted.length, 10);
  endRecord.writeUInt32LE(centralDirectory.length, 12);
  endRecord.writeUInt32LE(offset, 16);
  endRecord.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDirectory, endRecord]);
}

async function collectFiles(rootDir: string, prefix = ""): Promise<Map<string, Buffer>> {
  const result = new Map<string, Buffer>();
  const entries = await NodeFSP.readdir(rootDir, { withFileTypes: true });
  entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const entry of entries) {
    if (entry.isSymbolicLink()) {
      throw new Error(`Unexpected symlink in extension tree: ${NodePath.join(prefix, entry.name)}`);
    }
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = NodePath.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      const nested = await collectFiles(full, rel);
      for (const [k, v] of nested) result.set(k, v);
    } else if (entry.isFile()) {
      result.set(rel, await NodeFSP.readFile(full));
    }
  }
  return result;
}

export async function compareDirectoryTrees(
  expectedDir: string,
  actualDir: string,
): Promise<readonly string[]> {
  const expected = await collectFiles(expectedDir);
  const actual = await collectFiles(actualDir);
  const differences: string[] = [];
  for (const [rel, data] of expected) {
    const other = actual.get(rel);
    if (!other) {
      differences.push(`missing: ${rel}`);
    } else if (!data.equals(other)) {
      differences.push(`modified: ${rel}`);
    }
  }
  for (const rel of actual.keys()) {
    if (!expected.has(rel)) {
      differences.push(`extra: ${rel}`);
    }
  }
  return differences;
}

function runCommand(command: string, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv) {
  const result = NodeChildProcess.spawnSync(command, args, { cwd, env, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(
      `${command} ${args.join(" ")} failed (exit ${result.status ?? "unknown"}):\n${result.stderr || result.stdout}`,
    );
  }
}

async function prepareUpstreamSnapshot(
  config: ChromeExtensionBuildConfig,
  upstreamDirOverride: string | undefined,
): Promise<{ readonly dir: string; readonly cleanup: () => Promise<void> }> {
  const tempRoot = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "tritonai-ext-build-"));
  const snapshotDir = NodePath.join(tempRoot, "upstream");
  const cleanup = () => NodeFSP.rm(tempRoot, { recursive: true, force: true });

  try {
    if (upstreamDirOverride) {
      const resolved = NodePath.resolve(upstreamDirOverride);
      await NodeFSP.mkdir(snapshotDir, { recursive: true });
      for (const entry of ["extension", "scripts", "LICENSE", "NOTICE"]) {
        const src = NodePath.join(resolved, entry);
        if (NodeFS.existsSync(src)) {
          await NodeFSP.cp(src, NodePath.join(snapshotDir, entry), { recursive: true });
        }
      }
      return { dir: snapshotDir, cleanup };
    }

    runCommand("git", ["init", "-q", snapshotDir], tempRoot, process.env);
    runCommand("git", ["remote", "add", "origin", config.upstreamRepo], snapshotDir, process.env);
    runCommand(
      "git",
      ["fetch", "--depth", "1", "origin", config.upstreamCommit],
      snapshotDir,
      process.env,
    );
    runCommand("git", ["checkout", "-q", "FETCH_HEAD"], snapshotDir, process.env);
    return { dir: snapshotDir, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

export async function runExtensionPackager(input: {
  readonly upstreamDir: string;
  readonly config: ChromeExtensionBuildConfig;
  readonly target: "unpacked" | "store";
  readonly repoRoot?: string;
}): Promise<string> {
  const repoRoot = input.repoRoot ?? REPO_ROOT;
  const iconAbsPath = NodePath.resolve(repoRoot, input.config.brand.iconPath);
  const baseEnv: NodeJS.ProcessEnv = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("BROWSER_")),
  );
  const env: NodeJS.ProcessEnv = {
    ...baseEnv,
    BROWSER_APPROVAL_APP: "TritonAI Harness",
    BROWSER_DISPLAY_NAME: input.config.brand.displayName,
    BROWSER_BRAND_COLOR: input.config.brand.brandColor,
    BROWSER_PRIVACY_URL: input.config.brand.privacyUrl,
    BROWSER_ICON_PATH: iconAbsPath,
    BROWSER_DEFAULT_PORT: String(input.config.defaultPort),
    BROWSER_NATIVE_HOST_NAME: input.config.nativeHostName,
    BROWSER_EXTENSION_VERSION: input.config.version,
    BROWSER_PACKAGE_TARGET: input.target,
    ...(input.target === "unpacked" ? { BROWSER_MANIFEST_KEY: input.config.dev.publicKey } : {}),
  };

  runCommand(process.execPath, ["scripts/package-extension.mjs"], input.upstreamDir, env);
  const outputDir = NodePath.join(input.upstreamDir, "dist", "extension");
  const manifest = JSON.parse(
    await NodeFSP.readFile(NodePath.join(outputDir, "manifest.json"), "utf8"),
  );
  if (input.target === "store" && "key" in manifest) {
    throw new Error("Store build manifest must never include a key field.");
  }
  if (input.target === "unpacked" && manifest.key !== input.config.dev.publicKey) {
    throw new Error("Unpacked build manifest did not include the configured dev.publicKey.");
  }
  if (!Array.isArray(manifest.permissions) || !manifest.permissions.includes("nativeMessaging")) {
    throw new Error("Packaged manifest is missing nativeMessaging permission.");
  }
  return outputDir;
}

export async function buildChromeExtension(options: {
  readonly configPath?: string;
  readonly unpackedOut?: string;
  readonly storeZipPath?: string | null;
  readonly upstreamDir?: string;
  readonly check?: boolean;
}): Promise<{ readonly storeZipSha256?: string }> {
  const configPath = options.configPath ?? DEFAULT_CONFIG_PATH;
  const unpackedOut = options.unpackedOut ?? DEFAULT_UNPACKED_OUT;
  const rawConfig = JSON.parse(await NodeFSP.readFile(configPath, "utf8"));
  const config = validateChromeExtensionConfig(rawConfig);
  const snapshot = await prepareUpstreamSnapshot(
    config,
    options.upstreamDir ?? process.env.AGENT_BROWSER_EXTENSION_DIR,
  );

  try {
    const builtUnpackedDir = await runExtensionPackager({
      upstreamDir: snapshot.dir,
      config,
      target: "unpacked",
    });

    if (options.check) {
      const differences = await compareDirectoryTrees(builtUnpackedDir, unpackedOut);
      if (differences.length > 0) {
        throw new Error(
          `Bundled Chrome extension at ${unpackedOut} differs from reproducible build:\n${differences.join("\n")}`,
        );
      }
    } else {
      await NodeFSP.rm(unpackedOut, { recursive: true, force: true });
      await NodeFSP.mkdir(unpackedOut, { recursive: true });
      await NodeFSP.cp(builtUnpackedDir, unpackedOut, { recursive: true });
    }

    if (options.storeZipPath) {
      const builtStoreDir = await runExtensionPackager({
        upstreamDir: snapshot.dir,
        config,
        target: "store",
      });
      const files = await collectFiles(builtStoreDir);
      if (!files.has("manifest.json") || !files.has("LICENSE") || !files.has("NOTICE")) {
        throw new Error(
          "Store build is missing manifest.json, LICENSE, or NOTICE at archive root.",
        );
      }
      const zipBuffer = buildDeterministicZip(
        [...files.entries()].map(([name, data]) => ({ name, data })),
      );
      const zipPath = NodePath.resolve(options.storeZipPath);
      await NodeFSP.mkdir(NodePath.dirname(zipPath), { recursive: true });
      await NodeFSP.writeFile(zipPath, zipBuffer);
      const sha256 = NodeCrypto.createHash("sha256").update(zipBuffer).digest("hex");
      await NodeFSP.writeFile(
        `${zipPath}.sha256`,
        `${sha256}  ${NodePath.basename(zipPath)}\n`,
        "utf8",
      );
      return { storeZipSha256: sha256 };
    }
    return {};
  } finally {
    await snapshot.cleanup();
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  let upstreamDir: string | undefined;
  let storeZipPath: string | null = null;
  let check = false;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--check") {
      check = true;
    } else if (arg === "--upstream-dir") {
      upstreamDir = args[++i];
    } else if (arg === "--store-zip") {
      const next = args[i + 1];
      if (next && !next.startsWith("--")) {
        storeZipPath = args[++i]!;
      } else {
        const config = validateChromeExtensionConfig(
          JSON.parse(await NodeFSP.readFile(DEFAULT_CONFIG_PATH, "utf8")),
        );
        storeZipPath = NodePath.join(
          REPO_ROOT,
          "dist",
          `tritonai-browser-extension-${config.version}.zip`,
        );
      }
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  const result = await buildChromeExtension({
    ...(upstreamDir !== undefined ? { upstreamDir } : {}),
    storeZipPath,
    check,
  });
  if (check) {
    process.stdout.write("Bundled TritonAI Browser extension matches reproducible build.\n");
  } else {
    process.stdout.write(`Built unpacked TritonAI Browser extension in ${DEFAULT_UNPACKED_OUT}\n`);
  }
  if (storeZipPath && result.storeZipSha256) {
    process.stdout.write(
      `Built Chrome Web Store zip: ${NodePath.resolve(storeZipPath)} (sha256: ${result.storeZipSha256})\n`,
    );
  }
}

if (
  process.argv[1] &&
  NodePath.resolve(process.argv[1]) === NodeURL.fileURLToPath(import.meta.url)
) {
  main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
