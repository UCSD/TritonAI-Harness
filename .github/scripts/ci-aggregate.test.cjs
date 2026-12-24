const assert = require("node:assert/strict");
const cp = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createRequire } = require("node:module");
const test = require("node:test");
const { parse } = createRequire(path.resolve("scripts/package.json"))("yaml");
const { decide, readWorkspace } = require("./ci-changes.cjs");

const workflow = parse(fs.readFileSync(path.resolve(".github/workflows/ci.yml"), "utf8"));
const step = workflow.jobs.check.steps.find((step) => step.name === "Require every job to pass");
const posix = { skip: os.platform() === "win32" };
function results(changed = "true") {
  const needs = Object.fromEntries(
    workflow.jobs.check.needs.map((id) => [id, { result: "success" }]),
  );
  needs.changes.outputs = {};
  needs.mobile_native_changes.outputs = { changed };
  needs.desktop_packaging_scope.outputs = { changed: "true" };
  return needs;
}
function check(needs) {
  return cp.spawnSync("bash", ["-e", "-c", step.run], {
    encoding: "utf8",
    timeout: 5_000,
    env: { PATH: process.env.PATH, RESULTS: JSON.stringify(needs) },
  });
}
for (const changed of ["true", "", undefined, false]) {
  test(`rejects static analysis skipped with changed=${String(changed)}`, posix, () => {
    const needs = results(changed);
    if (changed === undefined) delete needs.mobile_native_changes.outputs.changed;
    needs.mobile_native_static_analysis.result = "skipped";
    assert.notEqual(check(needs).status, 0);
  });
}
for (const result of ["failure", "cancelled", "skipped"]) {
  test(`rejects a ${result} native gate even with a clean output`, posix, () => {
    const needs = results("false");
    needs.mobile_native_changes.result = result;
    needs.mobile_native_static_analysis.result = "skipped";
    assert.notEqual(check(needs).status, 0);
  });
  test(`rejects another required job that is ${result}`, posix, () => {
    const needs = results();
    needs.test.result = result;
    assert.notEqual(check(needs).status, 0);
  });
}

for (const id of ["test", "test_mobile", "test_web", "test_server", "rust", "release_smoke"]) {
  test(`${id} may skip only when a successful changes job excludes it`, posix, () => {
    const needs = results();
    needs[id].result = "skipped";
    for (const value of ["true", "", undefined]) {
      needs.changes.outputs = { [id]: value };
      assert.notEqual(check(needs).status, 0, String(value));
    }
    needs.changes.outputs = { [id]: "false" };
    assert.equal(check(needs).status, 0);
    for (const result of ["failure", "cancelled", "skipped"]) {
      needs.changes.result = result;
      assert.notEqual(check(needs).status, 0, result);
    }
  });
}

test("check requires every other CI job", () => {
  const allOtherJobs = Object.keys(workflow.jobs)
    .filter((id) => id !== "check")
    .sort();
  assert.deepEqual([...workflow.jobs.check.needs].sort(), allOtherJobs);
});

test(
  "requires native packaging unless a successful scope job explicitly excludes it",
  posix,
  () => {
    for (const id of ["packaging_wsl", "desktop_packaging", "desktop_packaging_win"]) {
      for (const result of ["failure", "cancelled", "skipped"]) {
        const needs = results();
        needs[id].result = result;
        assert.notEqual(check(needs).status, 0, `${id}: ${result}`);
      }
    }
    const needs = results();
    needs.packaging_wsl.result = "skipped";
    needs.desktop_packaging.result = "skipped";
    needs.desktop_packaging_win.result = "skipped";
    for (const changed of ["true", "", undefined]) {
      needs.desktop_packaging_scope.outputs.changed = changed;
      assert.notEqual(check(needs).status, 0);
    }
    needs.desktop_packaging_scope.outputs.changed = "false";
    assert.equal(check(needs).status, 0);
    for (const result of ["failure", "cancelled", "skipped"]) {
      needs.desktop_packaging_scope.result = result;
      assert.notEqual(check(needs).status, 0);
    }
  },
);

test("a pull request runs the test jobs that read the files it changes", () => {
  const packages = readWorkspace();
  const jobs = (files, full = false) => {
    const { outputs } = decide(files, packages, full);
    return ["test_web", "test_mobile", "test_server"].filter((id) => outputs[id]);
  };
  const every = ["test_web", "test_mobile", "test_server"];
  assert.deepEqual(jobs(["docs/internals/15_testing.md"]), []);
  assert.deepEqual(jobs(["apps/web/src/main.tsx"]), ["test_web"]);
  assert.deepEqual(jobs(["apps/mobile/src/App.tsx"]), ["test_mobile"]);
  assert.deepEqual(jobs(["apps/server/src/ws.ts"]), ["test_server"]);
  assert.deepEqual(jobs(["apps/web/public/.well-known/assetlinks.json"]), [
    "test_web",
    "test_mobile",
  ]);
  assert.deepEqual(jobs(["packages/client-runtime/src/errors.ts"]), every);
  assert.deepEqual(jobs(["some-new-folder/file.txt"]), every);
  assert.deepEqual(jobs(["docs/internals/15_testing.md"], true), every);
});
