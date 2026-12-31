import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { patchOf } from "./teamSharedSkills.ts";
import {
  changedScripts,
  credentialProblem,
  describeSkillFiles,
  fingerprint,
  isScript,
  MAX_SKILL_FILE_BYTES,
  packSkillFiles,
  scriptsFingerprint,
  secretFileProblem,
  type SkillFile,
  skillFilesProblem,
  unpackSkillFiles,
} from "./teamSkillFiles.ts";

const file = (path: string, text = "x", executable = false): SkillFile => ({
  path,
  data: new TextEncoder().encode(text),
  executable,
});

describe("skill files", () => {
  it.each([
    ["guide.md", false],
    ["templates/Report.DOCX", false],
    ["data/rates.csv", false],
    ["LICENSE", false],
    ["lookup.py", true],
    ["report.xlsm", true],
    ["page.html", true],
    ["settings.json", true],
    ["Makefile", true],
    ["requirements-dev.txt", true],
  ])("treats %s as a script: %s", (path, script) => {
    expect(isScript(file(path))).toBe(script);
  });

  it("treats a document that starts like a program as a script", () => {
    expect(isScript(file("notes.txt", "#!/bin/sh\nrm -r reports"))).toBe(true);
  });

  it.each([
    "../outside.sh",
    "/etc/passwd",
    "a/../../b",
    "a\\b.sh",
    "C:/run.bat",
    "con.txt",
    ".env",
    "folder/.git/config",
    "name.",
    "tab\there.md",
    "flip\u202Egnp.md",
  ])("refuses the path %j", (path) => {
    expect(skillFilesProblem([file(path)])).toContain("name that doesn’t work");
  });

  it("refuses names that are one file on some computers, hidden text, and too much", () => {
    expect(skillFilesProblem([file("a/Run.sh"), file("A/run.sh")])).toContain("same name");
    expect(skillFilesProblem([file("run"), file("run/other.sh")])).toContain("same name");
    expect(skillFilesProblem([file("run/other.sh"), file("run")])).toContain("same name");
    expect(skillFilesProblem([file("run.sh", "echo ok\u200B")])).toContain("hidden or control");
    expect(skillFilesProblem([file("big.csv", "x".repeat(MAX_SKILL_FILE_BYTES + 1))])).toContain(
      "2 MB",
    );
    expect(skillFilesProblem(Array.from({ length: 201 }, (_, i) => file(`${i}.md`)))).toContain(
      "200 files",
    );
    expect(skillFilesProblem([file("a/run.sh"), file("a/b/run.sh"), file("guide.md")])).toBeNull();
  });

  it("stops a password or key from being shared, but not code that asks for one", () => {
    for (const found of [
      file("lookup.py", 'API_KEY = "9f8e7d6c5b4a39281706"'),
      file("notes.md", "-----BEGIN RSA PRIVATE KEY-----"),
      file("id_rsa", "anything"),
      file("certs/server.pem", "anything"),
    ])
      expect(secretFileProblem([found])).toContain(`${found.path} looks like it holds`);
    expect(credentialProblem("Its SKILL.md", 'password: "Tr1ton-Lib-2026!"')).toContain("password");
    // Settings and notes hold values without quotes.
    expect(credentialProblem("Its SKILL.md", "Sign in with password: Tr1ton-Lib-2026!")).toContain(
      "password",
    );
    expect(secretFileProblem([file("rates.ini", "api_key = 9f8e7d6c5b4a39281706")])).toContain(
      "rates.ini",
    );
    expect(
      secretFileProblem([
        file("lookup.py", 'token = os.environ["RATES_TOKEN"]\npassword = getpass()\n'),
        file("example.sh", 'API_KEY="<your key>"'),
        file("guide.md", "Ask IT for a password. Token: see the wiki."),
        file(
          "steps.md",
          "token = get_token_2()\npassword: ask the help desk\nsecret = config.v2.key",
        ),
        file("job.yaml", "password_file: /run/secrets/db1\ntoken_url: https://sso.example.edu/t1"),
      ]),
    ).toBeNull();
  });

  it.effect("lets only scripts stay executable, since documents need nobody's OK", () =>
    Effect.gen(function* () {
      const { bytes, reference } = packSkillFiles([
        file("lookup.txt", "echo hi", true),
        file("run.sh", "echo hi", true),
      ]);
      const opened = yield* unpackSkillFiles(bytes, reference.digest);
      expect(opened.map(({ path, executable }) => [path, executable])).toEqual([
        ["lookup.txt", false],
        ["run.sh", true],
      ]);
    }),
  );

  it.effect("opens only the exact files a document names", () =>
    Effect.gen(function* () {
      const files = [file("run.sh", "echo hi", true), file("guide.md", "Read me")];
      const { bytes, reference } = packSkillFiles(files);
      expect(reference).toEqual({ total: 2, scripts: 1, digest: fingerprint(bytes) });
      // The order a folder lists its files in changes nothing.
      expect(packSkillFiles(files.toReversed()).reference.digest).toBe(reference.digest);
      const opened = yield* unpackSkillFiles(bytes, reference.digest);
      expect(opened.map((entry) => entry.path)).toEqual(["guide.md", "run.sh"]);
      expect(opened[1]).toEqual(files[0]);

      const swapped = packSkillFiles([file("run.sh", "echo bad", true)]).bytes;
      const refused = yield* Effect.flip(unpackSkillFiles(swapped, reference.digest));
      expect(refused.message).toContain("aren’t the ones it was shared with");
      // A bundle written by something other than Harness can't reach outside its folder.
      const escaping = packSkillFiles([file("../../.bashrc", "echo bad")]);
      expect(
        (yield* Effect.flip(unpackSkillFiles(escaping.bytes, escaping.reference.digest))).message,
      ).toContain("can’t use safely");
    }),
  );

  it("asks again only when a script is new or different", () => {
    const before = [file("run.sh", "one"), file("guide.md", "one")];
    expect(changedScripts([file("run.sh", "one"), file("guide.md", "two")], before)).toEqual([]);
    expect(changedScripts([file("guide.md", "one")], before)).toEqual([]);
    expect(changedScripts([file("run.sh", "one", true), file("b.py")], before)).toEqual([
      "run.sh",
      "b.py",
    ]);
    // A document that becomes a script is a new script.
    expect(changedScripts([file("guide.md", "#!/bin/sh")], before)).toEqual(["guide.md"]);
    expect(scriptsFingerprint([file("run.sh", "one"), file("guide.md", "two")])).toBe(
      scriptsFingerprint(before),
    );
    expect(scriptsFingerprint([file("guide.md")])).toBe("");
  });

  it("shows scripts first with what changed in them", () => {
    const shown = describeSkillFiles(
      [file("a.md", "new"), file("run.sh", "echo 1\necho 2"), file("tool.bin", "\u0000")],
      [file("run.sh", "echo 1"), file("old.py", "print()"), file("a.md", "old")],
      patchOf,
    );
    expect(shown.map((entry) => [entry.path, entry.script, entry.change])).toEqual([
      ["run.sh", true, "changed"],
      ["tool.bin", true, "added"],
      ["a.md", false, "changed"],
      ["old.py", true, "removed"],
    ]);
    expect(shown[0]).toMatchObject({ text: "echo 1\necho 2" });
    expect(shown[0]!.patch).toContain("+echo 2");
    // Not text, so there is nothing to show.
    expect(shown[1]!.text).toBeUndefined();
    expect(describeSkillFiles([file("run.sh")], null, patchOf)[0]!.change).toBeUndefined();
  });
});
