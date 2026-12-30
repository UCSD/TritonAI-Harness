import { describe, expect, it } from "@effect/vitest";
import { TeamsError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import {
  identityOf,
  otherProject,
  projectId,
  teamA,
  teamProjectFixture as fixture,
} from "./testing/teamProjectFixture.ts";
import { patchOf, versionOf } from "./teamSharedSkills.ts";

const code = <A>(effect: Effect.Effect<A, TeamsError>) =>
  Effect.flip(effect).pipe(Effect.map((error) => error.code));
const localPath = "/home/alice/.codex/skills/grant-summary/SKILL.md";
const skillMd = (body: string, description = "Summarize a grant report.") =>
  `---\nname: grant-summary\ndescription: ${description}\n---\n\n${body}\n`;
const published = (body: string) =>
  `# Grant Summary\n\nDescription: Summarize a grant report.\n\nProject: Grant reports\n\n${body}`;

/** Alice's Harness with a project linked to Team A and one skill of her own. */
const sharing = Effect.gen(function* () {
  const f = fixture();
  f.keepWrites();
  const { service, connect } = yield* f.make;
  // Opening Teams makes this session the one that shares in the background.
  yield* service.teams("s", { action: "list" });
  yield* connect(teamA);
  yield* service.execute("s", { action: "bind", teamId: teamA, projectId });
  const save = (body: string) =>
    f.localSkills.set(localPath, { content: skillMd(body), otherFiles: false });
  save("Use the 2025 template.");
  const local = service
    .execute("s", { action: "skill-local", projectId })
    .pipe(Effect.map((result) => result.localSkills ?? []));
  const share = (options: { replace?: boolean; version?: string } = {}) =>
    Effect.gen(function* () {
      const [skill] = yield* local;
      const result = yield* service.execute("s", {
        action: "skill-share",
        projectId,
        localPath,
        version: options.version ?? skill!.version,
        ...(options.replace ? { replace: true } : {}),
      });
      return result.sharedSkills![0]!;
    });
  const shared = service
    .execute("s", { action: "skill-list", projectId })
    .pipe(Effect.map((result) => result.sharedSkills ?? []));
  /** Two passes: an edit is published once it has held still for one. */
  const pass = service.syncSharedSkills.pipe(Effect.andThen(service.syncSharedSkills));
  const copy = (path: string) => f.contents.get(`rootA:${path}`);
  return { f, service, save, local, share, shared, pass, copy };
});

it("shows only the lines an edit added", () => {
  const lines = patchOf("1. Test.\n2. Ask.", "1. Test.\n2. Ask.\n3. Deploy.").trimEnd().split("\n");
  expect(lines.slice(1)).toEqual([" 1. Test.", " 2. Ask.", "+3. Deploy."]);
});

describe("Sharing your own skills with a team", () => {
  it.effect("publishes exactly what it showed, then every later edit", () =>
    Effect.gen(function* () {
      const { f, service, save, local, share, shared, pass, copy } = yield* sharing;
      expect(yield* local).toEqual([
        {
          localPath,
          title: "Grant Summary",
          description: "Summarize a grant report.",
          version: versionOf(published("Use the 2025 template.")),
          otherFiles: false,
        },
      ]);
      const read = yield* service.execute("s", {
        action: "skill-local-read",
        projectId,
        localPath,
      });
      expect(read.localText).toBe(published("Use the 2025 template."));
      const { path, state } = yield* share();
      expect(state).toBe("current");
      expect(path.startsWith(`Skills/${identityOf("alice")}/`)).toBe(true);
      expect(copy(path)).toBe(read.localText);
      expect((yield* local)[0]?.sharedPath).toBe(path);

      // Nothing changed, so a pass asks Microsoft and the membership service for nothing.
      f.graph.length = 0;
      yield* pass;
      expect(f.graph).toHaveLength(0);

      save("Use the 2026 template.");
      yield* service.syncSharedSkills;
      expect(copy(path)).toBe(read.localText);
      save("Use the 2026 template, then cite the award.");
      yield* pass;
      expect(copy(path)).toBe(published("Use the 2026 template, then cite the award."));
      save("Shorter.");
      yield* pass;
      expect(copy(path)).toBe(published("Shorter."));
      expect(yield* shared).toEqual([{ path, localPath, state: "current", message: null }]);

      // A restarted server keeps sharing it.
      const restarted = yield* f.make;
      save("After a restart.");
      yield* restarted.service.syncSharedSkills;
      yield* restarted.service.syncSharedSkills;
      expect(copy(path)).toBe(published("After a restart."));
    }),
  );

  it.effect("notes a teammate's edit to a skill that is on, but not the user's own", () =>
    Effect.gen(function* () {
      const { f, service, save, share, pass, copy } = yield* sharing;
      const { path } = yield* share();
      yield* service.execute("s", {
        action: "skill-enable",
        projectId,
        path,
        version: versionOf(copy(path)!),
      });
      const enabled = service
        .execute("s", { action: "skill-enabled", projectId })
        .pipe(Effect.map((result) => result.enabledSkills![0]!));

      save("Use the 2026 template.");
      yield* pass;
      const own = yield* enabled;
      expect(own).toMatchObject({ state: "active", version: versionOf(copy(path)!) });
      expect(own.currentVersion).toBeUndefined();

      f.editInTeam(`rootA:${path}`, `${copy(path)}\n\nCite the award.`);
      expect(yield* enabled).toMatchObject({
        state: "active",
        currentVersion: versionOf(copy(path)!),
      });
    }),
  );

  it.effect("never writes over a teammate's edit unless the user chooses to", () =>
    Effect.gen(function* () {
      const { f, save, share, shared, pass, copy } = yield* sharing;
      const { path } = yield* share();
      const theirs = published("Bob's better steps.");
      f.editInTeam(`rootA:${path}`, theirs);
      save("Alice's new steps.");
      yield* pass;
      expect(copy(path)).toBe(theirs);
      expect((yield* shared)[0]?.state).toBe("edited");
      // Later edits, and sharing it again without choosing, still leave it alone.
      save("Alice's newer steps.");
      yield* pass;
      expect((yield* share()).state).toBe("edited");
      expect((yield* share()).state).toBe("edited");
      expect(copy(path)).toBe(theirs);
      expect((yield* share({ replace: true })).state).toBe("current");
      expect(copy(path)).toBe(published("Alice's newer steps."));
      save("And it keeps updating.");
      yield* pass;
      expect(copy(path)).toBe(published("And it keeps updating."));
    }),
  );

  it.effect("stops when unshared, unlinked, removed by the team, or no longer a member", () =>
    Effect.gen(function* () {
      const { f, service, save, local, share, shared, pass, copy } = yield* sharing;
      const first = yield* share();
      yield* service.execute("s", { action: "skill-unshare", projectId, path: first.path });
      expect(copy(first.path)).toBeUndefined();
      save("Edited after unsharing.");
      yield* pass;
      expect(copy(first.path)).toBeUndefined();

      // Unlinking the last project keeps the team's copy and stops updating it.
      const { path } = yield* share();
      expect(path).toBe(first.path);
      yield* service.execute("s", { action: "bind", teamId: teamA, projectId: otherProject });
      yield* service.execute("s", { action: "unbind", teamId: teamA, projectId });
      save("Still linked through the other project.");
      yield* pass;
      expect(copy(path)).toBe(published("Still linked through the other project."));
      yield* service.execute("s", { action: "unbind", teamId: teamA, projectId: otherProject });
      save("Edited after unlinking.");
      yield* pass;
      expect(copy(path)).toBe(published("Still linked through the other project."));

      // Linked again, the earlier copy isn't silently replaced.
      yield* service.execute("s", { action: "bind", teamId: teamA, projectId });
      expect(yield* shared).toEqual([]);
      expect((yield* share()).state).toBe("edited");
      expect((yield* share({ replace: true })).state).toBe("current");

      // A teammate removed it: the next list shows it as the user's own to share again.
      expect((yield* local)[0]?.sharedPath).toBe(path);
      f.contents.delete(`rootA:${path}`);
      expect(yield* shared).toEqual([]);
      expect((yield* local)[0]?.sharedPath).toBeUndefined();
      expect((yield* share()).state).toBe("current");

      // Removed with nobody looking, an edit doesn't put it back.
      f.contents.delete(`rootA:${path}`);
      save("Edited after a teammate removed it.");
      yield* pass;
      expect(copy(path)).toBeUndefined();
      expect(yield* shared).toEqual([]);

      yield* share();
      delete f.roles[teamA]!.alice;
      save("Edited after leaving.");
      yield* pass;
      expect(copy(path)).toBe(published("Edited after a teammate removed it."));
      f.roles[teamA]!.alice = "member";
      expect(yield* shared).toEqual([]);
    }),
  );

  it.effect("waits, saying why, while an edit can't be shared", () =>
    Effect.gen(function* () {
      const { f, save, share, shared, pass, copy } = yield* sharing;
      const { path } = yield* share();
      const first = copy(path);
      const waits = Effect.gen(function* () {
        yield* pass;
        expect(copy(path)).toBe(first);
        const [skill] = yield* shared;
        expect(skill?.state).toBe("waiting");
        return skill?.message ?? "";
      });
      save("Hidden\u202e text.");
      expect(yield* waits).toContain("hidden or control characters");
      f.localSkills.set(localPath, null);
      expect(yield* waits).toContain("moved or deleted");
      save("Ready.");
      f.setTeamsDown(true);
      yield* pass;
      f.setTeamsDown(false);
      expect(copy(path)).toBe(first);
      // Another account at this Harness never publishes Alice's edits.
      f.roles[teamA]!.bob = "member";
      f.switchTo("bob");
      yield* pass;
      expect(copy(path)).toBe(first);
      expect(yield* shared).toEqual([]);
      f.switchTo("alice");
      yield* f.setTeamsEnabled(false);
      yield* pass;
      expect(copy(path)).toBe(first);
      yield* f.setTeamsEnabled(true);
      yield* pass;
      expect(copy(path)).toBe(published("Ready."));
      expect((yield* shared)[0]?.state).toBe("current");
    }),
  );

  it.effect("shares only listed skills, as shown, from a member of the linked team", () =>
    Effect.gen(function* () {
      const { f, service, save, local, share } = yield* sharing;
      const other = (path: string) => ({
        action: "skill-share" as const,
        projectId,
        localPath: path,
        version: versionOf("x"),
      });
      expect(yield* code(service.execute("s", other("/home/alice/.ssh/id_ed25519")))).toBe(
        "not_found",
      );
      expect(
        yield* code(
          service.execute("s", {
            action: "skill-local-read",
            projectId,
            localPath: "/home/alice/.ssh/id_ed25519",
          }),
        ),
      ).toBe("not_found");
      const [shown] = yield* local;
      save("Changed after it was shown.");
      expect(yield* code(share({ version: shown!.version }))).toBe("conflict");
      expect(
        yield* code(service.execute("s", { action: "skill-local", projectId: otherProject })),
      ).toBe("not_found");
      f.localSkills.set(localPath, { content: "No header.", otherFiles: true });
      expect((yield* local)[0]).toMatchObject({
        otherFiles: true,
        problem: expect.stringContaining("name and description"),
      });
      expect(yield* code(share())).toBe("invalid_request");
      save("Ready.");
      f.roles[teamA]!.alice = "reader";
      expect(yield* code(share())).toBe("forbidden");
      delete f.roles[teamA]!.alice;
      expect(yield* code(service.execute("s", { action: "skill-local", projectId }))).toBe(
        "not_found",
      );
      expect(f.writes).toHaveLength(0);
    }),
  );
});
