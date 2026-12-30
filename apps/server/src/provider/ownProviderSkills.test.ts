import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import type { ServerProvider, ServerProviderSkill } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { memorySkillName } from "../memory/memoryVault.ts";
import { ownSkillPaths, readOwnSkill, stampOwnSkill } from "./ownProviderSkills.ts";

const skill = (name: string, extra: Partial<ServerProviderSkill> = {}): ServerProviderSkill => ({
  name,
  path: `/home/alice/.codex/skills/${name}/SKILL.md`,
  enabled: true,
  ...extra,
});
const codex = (skills: ServerProviderSkill[]) =>
  ({ driver: "codex", skills }) as unknown as ServerProvider;

it("offers only skills the user wrote or added themselves", () => {
  const paths = ownSkillPaths({
    providers: [
      codex([
        skill("release-checklist"),
        skill("turned-off", { enabled: false }),
        skill("ucsd-brand"),
        skill("system-tool", { scope: "System" }),
        skill("plugin-tool", { path: "/home/alice/.codex/plugins/x/skills/y/SKILL.md" }),
        skill("tritonai-feedback"),
        skill(memorySkillName("/home/alice/Memory")),
        skill("relative", { path: "skills/relative/SKILL.md" }),
        skill("not-a-skill-file", { path: "/home/alice/notes.md" }),
      ]),
      // The same file through a second Codex account is one skill.
      codex([skill("release-checklist")]),
      { driver: "claude", skills: [skill("elsewhere")] } as unknown as ServerProvider,
    ],
    tritonAiSkillNames: new Set(["ucsd-brand"]),
    isAbsolute: (path) => path.startsWith("/"),
  });
  expect(paths).toEqual([
    "/home/alice/.codex/skills/release-checklist/SKILL.md",
    "/home/alice/.codex/skills/turned-off/SKILL.md",
  ]);
});

it.layer(NodeServices.layer)("reading a skill to share", (it) => {
  const folder = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-own-skill-" });
    const write = (name: string, text: string, mode = 0o644) =>
      Effect.gen(function* () {
        const at = path.join(root, "rates", name);
        yield* fs.makeDirectory(path.dirname(at), { recursive: true });
        yield* fs.writeFileString(at, text, { mode });
      });
    yield* write("SKILL.md", "Look up a rate.");
    return { fs, path, root, write, skill: path.join(root, "rates", "SKILL.md") };
  });

  it.effect("takes the whole folder, but nothing outside it or made by its tools", () =>
    Effect.gen(function* () {
      const { fs, path, root, write, skill } = yield* folder;
      yield* write("scripts/lookup.py", "print(1)", 0o755);
      yield* write("rates.csv", "a,1");
      yield* write(".env", "TOKEN=1");
      yield* write(".git/config", "x");
      yield* write("node_modules/left-pad/index.js", "x");
      yield* write("scripts/__pycache__/lookup.pyc", "x");
      yield* fs.writeFileString(path.join(root, "private.txt"), "private");
      yield* fs.symlink(path.join(root, "private.txt"), path.join(root, "rates", "linked.txt"));
      yield* fs.symlink(root, path.join(root, "rates", "everything"));
      const read = yield* readOwnSkill(skill);
      expect(read?.content).toBe("Look up a rate.");
      expect(read?.problem).toBeUndefined();
      expect(
        read?.files
          .map((file) => [file.path, new TextDecoder().decode(file.data), file.executable])
          .toSorted(),
      ).toEqual([
        ["rates.csv", "a,1", false],
        ["scripts/lookup.py", "print(1)", true],
      ]);
    }),
  );

  it.effect("notices any change to its files without reading them", () =>
    Effect.gen(function* () {
      const { fs, path, root, write, skill } = yield* folder;
      yield* write("scripts/lookup.py", "print(1)");
      const first = yield* stampOwnSkill(skill);
      expect(yield* stampOwnSkill(skill)).toBe(first);
      yield* write("scripts/lookup.py", "print(12)");
      const edited = yield* stampOwnSkill(skill);
      expect(edited).not.toBe(first);
      yield* fs.remove(path.join(root, "rates", "scripts"), { recursive: true });
      expect(yield* stampOwnSkill(skill)).not.toBe(edited);
      yield* fs.remove(path.join(root, "rates"), { recursive: true });
      expect(yield* stampOwnSkill(skill)).toBeNull();
      expect(yield* readOwnSkill(skill)).toBeNull();
    }),
  );

  it.effect("says why a folder that is too big can't be shared, and still lists it", () =>
    Effect.gen(function* () {
      const { write, skill } = yield* folder;
      yield* write("big.csv", "x".repeat(2 * 1024 * 1024 + 1));
      expect(yield* readOwnSkill(skill)).toMatchObject({
        content: "Look up a rate.",
        files: [],
        problem: expect.stringContaining("2 MB"),
      });
    }),
  );

  it.effect("says so when a folder is one file over the limit", () =>
    Effect.gen(function* () {
      const { write, skill } = yield* folder;
      yield* Effect.forEach(
        Array.from({ length: 201 }, (_, index) => `f${index}.txt`),
        (name) => write(name, "x"),
      );
      expect(yield* readOwnSkill(skill)).toMatchObject({
        files: [],
        problem: expect.stringContaining("200 files"),
      });
    }),
  );
});
