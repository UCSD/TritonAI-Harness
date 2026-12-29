const fs = require("node:fs");
const { readChangedPaths } = require("./windows-test-scope.cjs");

// Preflight builds web, server and workspace-package source and opens it in the desktop app, and
// test files are never packaged. Preflight has no managed plugins, so server and package files
// named for plugins or integrations still package. Pushes to main package all of it.
const COVERED_BY_PREFLIGHT =
  /^apps\/web\/src\/|^(?!.*(integration|plugin))(apps\/server|packages\/[^/]+)\/src\/|\.test\.tsx?$/i;

function affectsDesktopPackaging(path) {
  return (
    /^(apps\/(desktop|desktop-runtime|server|web)|packages|scripts|native|config|patches|assets)\//.test(
      path,
    ) ||
    /(^|\/)package\.json$/.test(path) ||
    /^(pnpm-lock\.yaml|pnpm-workspace\.yaml|vite\.config\.ts|tsconfig[^/]*\.json|\.npmrc|\.pnpmfile\.cjs|\.node-version|\.gitmodules)$/.test(
      path,
    ) ||
    /^\.github\/(workflows\/(ci|nightly|release|release-linux|desktop-macos-preview)\.yml|scripts\/|fixtures\/packaging-plugin-configuration\.json)/.test(
      path,
    )
  );
}

function needsDesktopPackaging({ base, head, pullRequest }, readPaths = readChangedPaths) {
  const validSha = (sha) => /^[a-f0-9]{40}$/i.test(sha ?? "") && !/^0+$/.test(sha);
  if (!validSha(base) || !validSha(head)) return true;
  try {
    return readPaths(base, head).some(
      (path) => affectsDesktopPackaging(path) && !(pullRequest && COVERED_BY_PREFLIGHT.test(path)),
    );
  } catch (error) {
    console.warn(`Could not resolve packaging inputs; running native builds: ${error}`);
    return true;
  }
}

module.exports = { needsDesktopPackaging };

if (require.main === module) {
  const changed = needsDesktopPackaging({
    base: process.env.BASE_SHA,
    head: process.env.HEAD_SHA,
    pullRequest: process.env.GITHUB_EVENT_NAME === "pull_request",
  });
  fs.appendFileSync(process.env.GITHUB_OUTPUT, `changed=${changed}\n`);
}
