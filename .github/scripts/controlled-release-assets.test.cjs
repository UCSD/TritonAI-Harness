const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const cp = require("node:child_process");
const { createRequire } = require("node:module");
const { parse } = createRequire(path.resolve("scripts/package.json"))("yaml");
const {
  verifyControlledReleaseAssets,
} = require("../../scripts/verify-controlled-release-assets.cjs");
const {
  readVerifiedPluginsCommit,
  upsertPluginsCommitFooter,
  verifyPluginsCiForComposition,
} = require("./controlled-release-plugins.cjs");

for (const [version, channel, prerelease] of [
  ["1.2.3", "stable", "false"],
  ["1.2.3-rc.1", "stable", "true"],
  ["1.2.3-preview.1", "preview", "true"],
  ["v1.2.3-preview", "preview", "true"],
  ["1.2.3-nightly.20261017.1", null, null],
  ["1.2.3-nightly-invalid", null, null],
]) {
  test(
    `resolves ${version} before evaluating the announcement guard`,
    { skip: os.platform() === "win32" },
    (t) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), "release-channel-"));
      t.after(() => fs.rmSync(root, { recursive: true, force: true }));
      const output = path.join(root, "output");
      const workflow = parse(
        fs.readFileSync(path.resolve(".github/workflows/release.yml"), "utf8"),
      );
      const resolver = workflow.jobs.resolve_release.steps.find(
        (step) => step.id === "release_meta",
      );
      const result = cp.spawnSync("bash", ["-e", "-o", "pipefail", "-c", resolver.run], {
        encoding: "utf8",
        timeout: 5_000,
        env: {
          PATH: process.env.PATH,
          GITHUB_EVENT_NAME: "workflow_dispatch",
          DISPATCH_VERSION: version,
          GITHUB_OUTPUT: output,
        },
      });
      if (channel === null) {
        assert.notEqual(result.status, 0);
        assert.match(result.stderr, /Nightly/);
        return;
      }
      assert.equal(result.status, 0, result.stderr);
      const resolved = Object.fromEntries(
        fs
          .readFileSync(output, "utf8")
          .trim()
          .split("\n")
          .map((line) => line.split("=")),
      );
      assert.equal(resolved.release_channel, channel);
      assert.equal(resolved.is_prerelease, prerelease);
      assert.equal(resolved.make_latest, prerelease === "false" ? "true" : "false");
      const announce = new Function(
        "github",
        "inputs",
        "needs",
        "always",
        "cancelled",
        `return (${workflow.jobs.announce_discord.if});`,
      );
      assert.equal(
        announce(
          { event_name: "workflow_dispatch" },
          { publish: true },
          {
            preflight: { result: "success", outputs: resolved },
            release: { result: "success" },
            finalize: { result: "success" },
          },
          () => true,
          () => false,
        ),
        channel !== "preview",
      );
    },
  );
}

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "stable-assets-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const version = "0.3.4";
  const mac = `TritonAI-Harness-${version}-arm64`,
    win = `TritonAI-Harness-${version}-x64`;
  const linux = [`TritonAI-Harness-${version}-amd64.deb`, "TritonAI-Harness-x86_64.AppImage"];
  const artifacts = {};
  for (const name of [`${mac}.zip`, `${mac}.dmg`, `${win}.exe`, ...linux]) {
    const bytes = Buffer.from(name);
    fs.writeFileSync(path.join(root, name), bytes);
    if (!linux.includes(name)) fs.writeFileSync(path.join(root, `${name}.blockmap`), "blockmap");
    artifacts[name] = {
      fileName: name,
      size: bytes.length,
      sha512: crypto.createHash("sha512").update(bytes).digest("base64"),
    };
  }
  const save = (name, value) => fs.writeFileSync(path.join(root, name), JSON.stringify(value));
  for (const [name, names] of [
    ["latest-mac.yml", [`${mac}.zip`, `${mac}.dmg`]],
    ["latest-ucsd-mac.yml", [`${mac}.zip`, `${mac}.dmg`]],
    ["latest-linux.yml", linux],
    ["latest.yml", [`${win}.exe`]],
  ])
    save(name, {
      version,
      files: names.map((n) => ({ url: n, size: artifacts[n].size, sha512: artifacts[n].sha512 })),
      path: names[0],
      sha512: artifacts[names[0]].sha512,
    });
  const composition = { kind: "tritonai-harness-plugin-composition", packages: [{ id: "github" }] };
  save("tritonai-plugin-composition-linux-x64.json", {
    ...composition,
    artifacts: linux.map((name) => artifacts[name]),
  });
  for (const [platform, name] of [
    ["mac-arm64", `${mac}.dmg`],
    ["win-x64", `${win}.exe`],
  ])
    save(`tritonai-plugin-composition-${platform}.json`, {
      ...composition,
      artifacts: [artifacts[name]],
    });
  const unpinnedOptions = {
    legacyBridgeManifestPath: path.join(
      path.dirname(root),
      `${path.basename(root)}-no-bridge-pin.yml`,
    ),
  };
  return {
    root,
    version,
    mac,
    win,
    save,
    verify: (targetVersion = version, options = unpinnedOptions) =>
      verifyControlledReleaseAssets(root, targetVersion, options),
  };
}

// regression: #236 fix(desktop): harden macOS updates and release validation
test("accepts complete Stable assets but blocks a corrupt updater ZIP", async (t) => {
  const f = fixture(t);
  assert.equal(await f.verify(), path.join(f.root, `${f.mac}.zip`));
  fs.appendFileSync(path.join(f.root, `${f.mac}.zip`), "corrupt");
  await assert.rejects(() => f.verify(), /size differs/);
});
// regression: #236 fix(desktop): harden macOS updates and release validation
test("blocks corrupt or missing platform assets", async (t) => {
  const f = fixture(t);
  const image = path.join(f.root, "TritonAI-Harness-x86_64.AppImage");
  const bytes = fs.readFileSync(image);
  fs.writeFileSync(image, Buffer.alloc(bytes.length));
  await assert.rejects(() => f.verify(), /checksum differs/);
  fs.writeFileSync(image, bytes);
  fs.unlinkSync(path.join(f.root, `${f.win}.exe`));
  await assert.rejects(() => f.verify());
});
test(
  "rejects a symlink in place of a release file",
  { skip: os.platform() === "win32" },
  async (t) => {
    const f = fixture(t);
    const name = path.join(f.root, `${f.mac}.zip.blockmap`);
    fs.unlinkSync(name);
    fs.symlinkSync(`${f.mac}.dmg.blockmap`, name);
    await assert.rejects(f.verify(), /regular release asset/);
  },
);
for (const staleAsset of [
  "nightly-mac.yml",
  "TritonAI-Harness-0.3.3-x64.exe",
  "unexpected-build-output.json",
]) {
  test(`blocks an additional draft asset: ${staleAsset}`, async (t) => {
    const f = fixture(t);
    fs.writeFileSync(path.join(f.root, staleAsset), "stale draft content");
    await assert.rejects(() => f.verify(), /exact expected set/);
  });
}
// regression: #236 fix(desktop): harden macOS updates and release validation
test("blocks a feed pointing at another version or the Nightly track", async (t) => {
  const f = fixture(t);
  await assert.rejects(() => f.verify("0.3.4-nightly.20260916.1"), /Nightly releases/);
  const file = path.join(f.root, "latest-mac.yml");
  const manifest = JSON.parse(fs.readFileSync(file));
  manifest.version = "0.3.3";
  f.save("latest-mac.yml", manifest);
  await assert.rejects(() => f.verify(), /wrong version/);
});

test("accepts a pinned legacy bridge latest-mac.yml when it matches the committed pin byte-for-byte", async (t) => {
  const f = fixture(t);
  const pinContents = [
    "version: 0.3.3",
    "files:",
    "  - url: ../v0.3.3/TritonAI-Harness-0.3.3-arm64.zip",
    "    sha512: bridgeZipSha512==",
    "    size: 123456",
    "path: ../v0.3.3/TritonAI-Harness-0.3.3-arm64.zip",
    "sha512: bridgeZipSha512==",
    "releaseName: v0.3.3",
    "releaseNotes: Bridge update for UC San Diego signing transition.",
    "",
  ].join("\n");
  // Keep the pin outside the verified release asset directory.
  const pinRoot = fs.mkdtempSync(path.join(os.tmpdir(), "bridge-pin-"));
  t.after(() => fs.rmSync(pinRoot, { recursive: true, force: true }));
  const committedPin = path.join(pinRoot, "macos-legacy-bridge-manifest.yml");
  fs.writeFileSync(committedPin, pinContents);
  fs.writeFileSync(path.join(f.root, "latest-mac.yml"), pinContents);
  assert.equal(
    await verifyControlledReleaseAssets(f.root, f.version, {
      legacyBridgeManifestPath: committedPin,
    }),
    path.join(f.root, `${f.mac}.zip`),
  );
  fs.writeFileSync(path.join(f.root, "latest-mac.yml"), `${pinContents}\n`);
  await assert.rejects(
    () =>
      verifyControlledReleaseAssets(f.root, f.version, {
        legacyBridgeManifestPath: committedPin,
      }),
    /byte-for-byte/,
  );
});

// regression: #260 fix(release): leave controlled builds as drafts by default
test("controlled releases publish only after an explicit manual opt-in", () => {
  const workflow = parse(fs.readFileSync(path.resolve(".github/workflows/release.yml"), "utf8"));
  assert.equal(workflow.concurrency["cancel-in-progress"], false);
  assert.equal(workflow.concurrency.queue, "max");
  assert.equal(workflow.jobs.resolve_release.permissions.contents, "write");
  assert(workflow.jobs.resolve_release.steps.every((step) => !step.uses));
  assert.equal(workflow.jobs.preflight.permissions.contents, "read");
  assert.deepEqual(workflow.jobs.preflight.needs, ["resolve_release"]);
  assert.equal(workflow.jobs.preflight.steps[0].with["persist-credentials"], false);
  assert.equal(workflow.on.workflow_dispatch.inputs.publish.type, "boolean");
  assert.equal(workflow.on.workflow_dispatch.inputs.publish.default, false);
  const publish = workflow.jobs.release.steps.find(
    (step) => step.name === "Publish controlled release",
  );
  const draft = workflow.jobs.release.steps.find(
    (step) => step.name === "Report draft ready for testing",
  );
  const evaluate = (expression, eventName, input) => {
    const condition = expression.replace(/^\s*\$\{\{\s*|\s*\}\}\s*$/g, "");
    return new Function(
      "github",
      "inputs",
      "needs",
      "failure",
      "cancelled",
      "always",
      `return (${condition});`,
    )(
      { event_name: eventName },
      input === undefined ? {} : { publish: input },
      {
        preflight: { result: "success", outputs: { release_channel: "stable" } },
        release: { result: "success" },
        finalize: { result: "success" },
      },
      () => false,
      () => false,
      () => true,
    );
  };
  for (const [eventName, input, expected] of [
    ["push", undefined, false],
    ["push", true, false],
    ["workflow_dispatch", undefined, false],
    ["workflow_dispatch", false, false],
    ["workflow_dispatch", true, true],
  ]) {
    for (const condition of [
      workflow.jobs.release.steps.find((step) => step.id === "app_token").if,
      publish.if,
      workflow.jobs.finalize.if,
      workflow.jobs.announce_discord.if,
    ]) {
      assert.equal(
        evaluate(condition, eventName, input),
        expected,
        `${eventName}/${input}: ${condition}`,
      );
    }
    assert.equal(evaluate(draft.if, eventName, input), !expected);
  }
  // Draft mode must still verify the actual downloaded release bytes.
  const verify = workflow.jobs.release.steps.find(
    (step) => step.name === "Verify final controlled release assets",
  );
  assert.equal(verify.if, undefined);
});

test("controlled release workflow follows Plugins main by default and validates optional plugins_commit override", () => {
  const workflow = parse(fs.readFileSync(path.resolve(".github/workflows/release.yml"), "utf8"));
  assert.equal(workflow.on.workflow_dispatch.inputs.plugins_commit.type, "string");
  assert.equal(workflow.on.workflow_dispatch.inputs.plugins_commit.default, "");
  assert.equal(workflow.on.workflow_dispatch.inputs.plugins_commit.required, false);

  const prepareStep = workflow.jobs.prepare_managed_plugins.steps.find(
    (step) => step.name === "Prepare managed plugin composition",
  );
  assert(prepareStep);
  assert.match(prepareStep.run, /--production --follow-ref/);
  assert.match(prepareStep.run, /--production --plugins-commit "\$PLUGINS_COMMIT"/);

  const verifyCiStep = workflow.jobs.prepare_managed_plugins.steps.find(
    (step) => step.name === "Verify Plugins CI passed for resolved commit",
  );
  assert(verifyCiStep);
  assert.match(verifyCiStep.run, /controlled-release-plugins\.cjs verify-ci/);

  const notesStep = workflow.jobs.release.steps.find(
    (step) => step.name === "Record verified Plugins commit in draft release notes",
  );
  assert(notesStep);
  assert.equal(notesStep.if, undefined);
  assert.match(notesStep.run, /controlled-release-plugins\.cjs format-notes/);
});

test(
  "resolve_release validates workflow_dispatch plugins_commit overrides",
  { skip: os.platform() === "win32" },
  (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "release-plugins-commit-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const workflow = parse(fs.readFileSync(path.resolve(".github/workflows/release.yml"), "utf8"));
    const resolver = workflow.jobs.resolve_release.steps.find((step) => step.id === "release_meta");
    const validSha = "3e537b5e738b2f3fdce9823ddcfe49f0d0132b31";

    for (const [label, rawValue, expected] of [
      ["blank", "", ""],
      ["whitespace-padded valid", `  ${validSha}  `, validSha],
      ["uppercase invalid", validSha.toUpperCase(), null],
      ["short invalid", "3e537b5", null],
      ["branch name invalid", "main", null],
    ]) {
      const output = path.join(root, `${label.replace(/\s+/g, "-")}.out`);
      const result = cp.spawnSync("bash", ["-e", "-o", "pipefail", "-c", resolver.run], {
        encoding: "utf8",
        timeout: 5_000,
        env: {
          PATH: process.env.PATH,
          GITHUB_EVENT_NAME: "workflow_dispatch",
          DISPATCH_VERSION: "0.4.4",
          DISPATCH_PLUGINS_COMMIT: rawValue,
          GITHUB_OUTPUT: output,
        },
      });
      if (expected === null) {
        assert.notEqual(result.status, 0, `${label} should fail`);
        assert.match(result.stderr, /Invalid plugins_commit override/);
      } else {
        assert.equal(result.status, 0, `${label}: ${result.stderr}`);
        const resolved = Object.fromEntries(
          fs
            .readFileSync(output, "utf8")
            .trim()
            .split("\n")
            .map((line) => line.split("=")),
        );
        assert.equal(resolved.plugins_commit, expected);
      }
    }
  },
);

test("readVerifiedPluginsCommit and upsertPluginsCommitFooter preserve notes idempotently", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "verified-plugins-footer-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sha = "3e537b5e738b2f3fdce9823ddcfe49f0d0132b31";
  const otherSha = "151680562ab87a670ccc557e7191bb1eadb419e3";

  for (const name of [
    "tritonai-plugin-composition-mac-arm64.json",
    "tritonai-plugin-composition-win-x64.json",
    "tritonai-plugin-composition-linux-x64.json",
  ]) {
    fs.writeFileSync(
      path.join(root, name),
      JSON.stringify({ source: { commit: sha }, packages: [] }),
    );
  }
  assert.equal(readVerifiedPluginsCommit(root), sha);

  const curated = "## Highlights\n\n- Improved n8n workflow execution.\n";
  const once = upsertPluginsCommitFooter(curated, sha);
  assert.equal(
    once,
    `## Highlights\n\n- Improved n8n workflow execution.\n\nPlugins commit: ${sha}\n`,
  );
  assert.equal(upsertPluginsCommitFooter(once, sha), once);

  const updated = upsertPluginsCommitFooter(
    `## Highlights\n\nPlugins commit: ${otherSha}\n\nMore notes`,
    sha,
  );
  assert.equal(updated, `## Highlights\n\nPlugins commit: ${sha}\n\nMore notes\n`);
  assert.equal(upsertPluginsCommitFooter("", sha), `Plugins commit: ${sha}\n`);

  fs.writeFileSync(
    path.join(root, "tritonai-plugin-composition-linux-x64.json"),
    JSON.stringify({ source: { commit: otherSha }, packages: [] }),
  );
  assert.throws(() => readVerifiedPluginsCommit(root), /disagree on source commit/);
});

test("verifyPluginsCiForComposition requires a completed passing push CI run on main", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "plugins-ci-check-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sha = "3e537b5e738b2f3fdce9823ddcfe49f0d0132b31";
  const manifestPath = path.join(root, "manifest.json");
  fs.writeFileSync(
    manifestPath,
    JSON.stringify({
      source: {
        repository: "https://github.com/dbalders/TritonAI-Plugins.git",
        ref: "refs/heads/main",
        commit: sha,
      },
      packages: [],
    }),
  );

  const mockFetch =
    (payload, status = 200) =>
    async (url) => {
      assert.match(url, /\/repos\/dbalders\/TritonAI-Plugins\/actions\/workflows\/ci\.yml\/runs\?/);
      assert.match(url, new RegExp(`head_sha=${sha}`));
      return { ok: status >= 200 && status < 300, status, json: async () => payload };
    };

  const ok = await verifyPluginsCiForComposition(manifestPath, {
    fetchImpl: mockFetch({
      workflow_runs: [
        { id: 123, head_sha: sha, head_branch: "main", status: "completed", conclusion: "success" },
      ],
    }),
  });
  assert.equal(ok.commit, sha);
  assert.equal(ok.runId, 123);

  await assert.rejects(
    () =>
      verifyPluginsCiForComposition(manifestPath, {
        fetchImpl: mockFetch({
          workflow_runs: [
            {
              id: 124,
              head_sha: sha,
              head_branch: "main",
              status: "in_progress",
              conclusion: null,
            },
          ],
        }),
      }),
    /has not succeeded/,
  );

  await assert.rejects(
    () =>
      verifyPluginsCiForComposition(manifestPath, {
        fetchImpl: mockFetch({
          workflow_runs: [
            {
              id: 125,
              head_sha: sha,
              head_branch: "feature",
              status: "completed",
              conclusion: "success",
            },
          ],
        }),
      }),
    /no push CI runs found/,
  );

  await assert.rejects(
    () => verifyPluginsCiForComposition(manifestPath, { fetchImpl: mockFetch({}, 503) }),
    /HTTP 503/,
  );
});
