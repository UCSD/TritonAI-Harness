const fs = require("node:fs");
const { readChangedPaths } = require("./windows-test-scope.cjs");

// Web source builds to the same files on every platform, and Preflight builds it and opens
// it in the desktop app. Test files are never packaged.
const COVERED_BY_PREFLIGHT = /^apps\/web\/src\/|\.test\.tsx?$/;

function affectsDesktopPackaging(path) {
  if (COVERED_BY_PREFLIGHT.test(path)) return false;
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

function needsDesktopPackaging({ base, head }, readPaths = readChangedPaths) {
  const validSha = (sha) => /^[a-f0-9]{40}$/i.test(sha ?? "") && !/^0+$/.test(sha);
  if (!validSha(base) || !validSha(head)) return true;
  try {
    return readPaths(base, head).some(affectsDesktopPackaging);
  } catch (error) {
    console.warn(`Could not resolve packaging inputs; running native builds: ${error}`);
    return true;
  }
}

module.exports = { needsDesktopPackaging };

if (require.main === module) {
  const changed = needsDesktopPackaging({ base: process.env.BASE_SHA, head: process.env.HEAD_SHA });
  fs.appendFileSync(process.env.GITHUB_OUTPUT, `changed=${changed}\n`);
}
