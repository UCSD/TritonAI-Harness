// @effect-diagnostics nodeBuiltinImport:off -- Tests for standalone Node Chrome extension packager script.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { assert, describe, it } from "@effect/vitest";

import {
  buildDeterministicZip,
  DEFAULT_CONFIG_PATH,
  DEFAULT_UNPACKED_OUT,
  deriveExtensionIdFromPublicKey,
  validateChromeExtensionConfig,
} from "./build-chrome-extension.ts";

describe("build-chrome-extension", () => {
  it("validates the committed chrome-extension.config.json and derives matching dev extension ID", async () => {
    const raw = JSON.parse(await NodeFSP.readFile(DEFAULT_CONFIG_PATH, "utf8"));
    const config = validateChromeExtensionConfig(raw);
    assert.equal(deriveExtensionIdFromPublicKey(config.dev.publicKey), config.dev.extensionId);
    assert.equal(config.nativeHostName, "edu.ucsd.tritonai.browser");
    assert.equal(config.defaultPort, 43188);

    const bundledManifest = JSON.parse(
      await NodeFSP.readFile(NodePath.join(DEFAULT_UNPACKED_OUT, "manifest.json"), "utf8"),
    ) as { key?: string; permissions?: string[]; name?: string };
    assert.equal(bundledManifest.name, config.brand.displayName);
    assert.equal(bundledManifest.key, config.dev.publicKey);
    assert.include(bundledManifest.permissions ?? [], "nativeMessaging");
    for (const name of ["popup.html", "options.html"]) {
      const html = await NodeFSP.readFile(NodePath.join(DEFAULT_UNPACKED_OUT, name), "utf8");
      assert.include(html, "Manage tasks and website access in TritonAI Harness");
      assert.notMatch(html, /access-requests|site-form|allow-all-sites/);
    }
  });

  it("rejects mismatched extension IDs and invalid public keys", () => {
    const { publicKey } = NodeCrypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
    const spki = publicKey.export({ format: "der", type: "spki" }).toString("base64");
    assert.throws(() =>
      validateChromeExtensionConfig({
        upstreamRepo: "https://github.com/dbalders/agent-browser-extension.git",
        upstreamCommit: "a".repeat(40),
        version: "0.1.0",
        brand: {
          displayName: "Test",
          brandColor: "#00629b",
          privacyUrl: "https://example.edu/privacy",
          iconPath: "apps/desktop/branding/chrome-extension-icon-128.png",
        },
        defaultPort: 43188,
        nativeHostName: "edu.ucsd.tritonai.browser",
        dev: { publicKey: spki, extensionId: "a".repeat(32) },
        store: { extensionId: null, url: null },
      }),
    );
    assert.throws(() => deriveExtensionIdFromPublicKey("not-a-valid-key"));
  });

  it("produces deterministic ZIP bytes regardless of input entry order", async () => {
    const tempDir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-zip-test-"));
    try {
      const a = [
        { name: "manifest.json", data: Buffer.from('{"manifest_version":3}\n', "utf8") },
        { name: "LICENSE", data: Buffer.from("Apache-2.0\n", "utf8") },
      ];
      const b = [...a].toReversed();
      const zipA = buildDeterministicZip(a);
      const zipB = buildDeterministicZip(b);
      assert.isTrue(zipA.equals(zipB));
      // ZIP local file header magic PK\x03\x04
      assert.equal(zipA.readUInt32LE(0), 0x04034b50);
    } finally {
      await NodeFSP.rm(tempDir, { recursive: true, force: true });
    }
  });
});
