"use strict";
const fs = require("node:fs");
const path = require("node:path");
const {
  assertCanonicalPluginRepository,
  parseGitHubRepository,
} = require("./managed-plugins/plugin-provenance.cjs");

const COMMIT = /^[a-f0-9]{40}$/;
const PLUGINS_COMMIT_LINE = /^Plugins commit:\s*[a-f0-9]{40}\s*$/;

async function verifyPluginsCiForComposition(
  manifestPath = path.resolve(".release-input", "plugins", "manifest.json"),
  options = {},
) {
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  } catch (error) {
    throw new Error(`Could not read managed plugin composition manifest: ${error.message}`, {
      cause: error,
    });
  }
  const repository = manifest?.source?.repository;
  const commit = manifest?.source?.commit;
  assertCanonicalPluginRepository(repository, "Managed plugin composition source.repository");
  if (typeof commit !== "string" || !COMMIT.test(commit)) {
    throw new Error("Managed plugin composition is missing a valid 40-character source commit.");
  }
  const parsed = parseGitHubRepository(repository);
  if (!parsed) {
    throw new Error("Managed plugin composition repository must be a canonical GitHub repository.");
  }
  const branch = options.branch || "main";
  const workflow = options.workflow || "ci.yml";
  const apiBase = (options.apiBase || "https://api.github.com").replace(/\/+$/, "");
  const url =
    `${apiBase}/repos/${parsed.owner}/${parsed.repository}/actions/workflows/${encodeURIComponent(workflow)}/runs` +
    `?head_sha=${encodeURIComponent(commit)}&branch=${encodeURIComponent(branch)}&event=push&per_page=10`;
  const headers = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    "User-Agent": "TritonAI-Harness-Release",
  };
  if (options.token) {
    headers.Authorization = `Bearer ${options.token}`;
  }
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    throw new Error("Fetch API is unavailable for Plugins CI verification.");
  }
  const response = await fetchImpl(url, { headers });
  if (!response.ok) {
    throw new Error(
      `Could not verify Plugins CI for ${parsed.owner}/${parsed.repository}@${commit}: HTTP ${response.status}.`,
    );
  }
  const data = await response.json();
  const runs = Array.isArray(data?.workflow_runs) ? data.workflow_runs : [];
  const matchingRuns = runs.filter(
    (run) => run && run.head_sha === commit && run.head_branch === branch,
  );
  const passing = matchingRuns.find(
    (run) => run.status === "completed" && run.conclusion === "success",
  );
  if (!passing) {
    const summary =
      matchingRuns.length > 0
        ? matchingRuns.map((run) => `${run.status}/${run.conclusion ?? "pending"}`).join(", ")
        : "no push CI runs found";
    throw new Error(
      `Plugins CI (${workflow}) has not succeeded for ${parsed.owner}/${parsed.repository}@${commit} on ${branch} (${summary}).`,
    );
  }
  return {
    owner: parsed.owner,
    repository: parsed.repository,
    commit,
    runId: passing.id ?? null,
    htmlUrl: passing.html_url ?? null,
  };
}

function readVerifiedPluginsCommit(directory) {
  const entries = fs
    .readdirSync(directory)
    .filter((name) => /^tritonai-plugin-composition-.*\.json$/.test(name))
    .sort();
  if (entries.length === 0) {
    throw new Error(`No verified plugin composition manifests found in ${directory}.`);
  }
  let resolvedCommit = null;
  for (const name of entries) {
    const filePath = path.join(directory, name);
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new Error(`Verified plugin composition must be a regular file: ${name}.`);
    }
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    } catch (error) {
      throw new Error(`Verified plugin composition ${name} is not valid JSON: ${error.message}`, {
        cause: error,
      });
    }
    const commit = parsed?.source?.commit;
    if (typeof commit !== "string" || !COMMIT.test(commit)) {
      throw new Error(`Verified plugin composition ${name} is missing a valid source commit.`);
    }
    if (resolvedCommit === null) {
      resolvedCommit = commit;
    } else if (resolvedCommit !== commit) {
      throw new Error(
        `Verified plugin compositions disagree on source commit: ${resolvedCommit} vs ${commit}.`,
      );
    }
  }
  return resolvedCommit;
}

function upsertPluginsCommitFooter(body, pluginsCommit) {
  if (typeof pluginsCommit !== "string" || !COMMIT.test(pluginsCommit)) {
    throw new Error("Plugins commit footer requires a full lowercase 40-character Git commit SHA.");
  }
  const footer = `Plugins commit: ${pluginsCommit}`;
  const normalized = String(body || "").replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  let replaced = false;
  const updated = [];
  for (const line of lines) {
    if (PLUGINS_COMMIT_LINE.test(line)) {
      if (!replaced) {
        updated.push(footer);
        replaced = true;
      }
      continue;
    }
    updated.push(line);
  }
  if (replaced) {
    return `${updated.join("\n").replace(/\n+$/, "")}\n`;
  }
  const trimmed = normalized.replace(/\s+$/, "");
  if (!trimmed) {
    return `${footer}\n`;
  }
  return `${trimmed}\n\n${footer}\n`;
}

async function main(args = process.argv.slice(2), env = process.env) {
  const [command, ...rest] = args;
  if (command === "verify-ci") {
    const manifestPath = rest[0] || path.resolve(".release-input", "plugins", "manifest.json");
    const result = await verifyPluginsCiForComposition(manifestPath, {
      token: (env.GH_TOKEN || env.GITHUB_TOKEN || "").trim() || undefined,
    });
    console.log(
      `Verified Plugins CI success for ${result.owner}/${result.repository}@${result.commit}` +
        (result.runId ? ` (run ${result.runId})` : "") +
        ".",
    );
    return result;
  }
  if (command === "format-notes") {
    const [directory, inputFile, outputFile] = rest;
    if (!directory || !inputFile || !outputFile) {
      throw new Error(
        "Usage: controlled-release-plugins.cjs format-notes <verified-assets-dir> <input-body-file> <output-body-file>",
      );
    }
    const pluginsCommit = readVerifiedPluginsCommit(directory);
    const currentBody = fs.readFileSync(inputFile, "utf8");
    const nextBody = upsertPluginsCommitFooter(currentBody, pluginsCommit);
    fs.writeFileSync(outputFile, nextBody, "utf8");
    console.log(`Prepared draft release notes with Plugins commit: ${pluginsCommit}.`);
    return { pluginsCommit, changed: currentBody !== nextBody };
  }
  throw new Error(`Unsupported controlled-release-plugins command: ${command || "(none)"}.`);
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = {
  main,
  readVerifiedPluginsCommit,
  upsertPluginsCommitFooter,
  verifyPluginsCiForComposition,
};
