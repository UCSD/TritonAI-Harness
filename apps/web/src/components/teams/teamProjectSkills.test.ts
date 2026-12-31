import type { TeamProjectSkill } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  pendingTeamSkill,
  teamProjectSkillRows,
  teamProjectSkillsNotice,
  teamSkillFilesHint,
  teamSkillPendingNotice,
} from "./teamProjectSkills";

const author = "a".repeat(43);
const path = (id: string) => `Skills/${author}/device/${id}.md`;
const version = (digit: string) => digit.repeat(64);
const skill = (overrides: Partial<TeamProjectSkill> & { path: string }): TeamProjectSkill => ({
  title: "Grant summary",
  version: version("1"),
  state: "active",
  ...overrides,
});

describe("teamProjectSkillRows", () => {
  it("lists skills that are on first, in the order they're added, then the rest", () => {
    const files = [
      {
        path: path("a"),
        summary: { title: "Agenda", description: "Plan a meeting", hidden: false },
      },
      { path: path("b"), summary: { title: "Budget", description: "Check costs", hidden: false } },
      { path: path("c"), summary: { title: "Hidden", description: "", hidden: true } },
      { path: path("d") },
    ];
    const rows = teamProjectSkillRows(files, { [author]: "Alice" }, [
      skill({ path: path("b"), title: "Budget" }),
      skill({ path: path("d"), title: "Draft letters", currentVersion: version("2") }),
      skill({ path: path("gone"), title: "Old", state: "unavailable", reason: "Removed." }),
    ]);
    expect(rows.map((row) => [row.label, row.state, row.reason])).toEqual([
      ["Budget", "on", null],
      // An unsummarized listing keeps the title the skill was turned on under.
      ["Draft letters", "on", null],
      ["Old", "not-applied", "Removed."],
      ["Agenda", "off", null],
      ["Hidden", "off", null],
    ]);
    expect(rows[0]).toMatchObject({ source: "From Alice", version: "111111111111" });
    expect(rows[1]).toMatchObject({ version: "222222222222", seenVersion: version("1") });
    expect(rows[2]!.source).toBe("No longer in the team’s Skills folder");
    // A hidden-text skill can't be turned on, and says so.
    expect(rows.find((row) => row.label === "Hidden")!.warning).toContain("hidden or control");
  });

  it("doesn't say a skill left the folder when the folder couldn't be listed", () => {
    const rows = teamProjectSkillRows(null, undefined, [
      skill({ path: path("a"), title: "Agenda", state: "unavailable" }),
    ]);
    expect(rows.map((row) => [row.label, row.source, row.state])).toEqual([
      ["Agenda", "Turned on earlier", "not-applied"],
    ]);
  });
});

describe("a skill whose new scripts wait for the user", () => {
  const pending = {
    version: version("2"),
    scripts: ["lookup.py"],
    lastChange: { by: "Bob Editor", at: "2026-10-09T12:00:00.000Z" },
  };

  it("says who updated what, and that the allowed version stays in use", () => {
    const waiting = skill({ path: path("a"), title: "Rates", pending });
    const first = pendingTeamSkill([skill({ path: path("b") }), waiting])!;
    expect(first).toMatchObject({
      path: path("a"),
      version: version("2"),
      inUse: version("1"),
      active: true,
    });
    expect(teamSkillPendingNotice(first)).toEqual({
      variant: "info",
      title: "Bob Editor updated a script in “Rates”",
      description: "Your messages keep the version you allowed until you use the new one.",
    });
    expect(teamProjectSkillRows(null, undefined, [waiting])[0]).toMatchObject({
      state: "on",
      updated: null,
      pending: first,
    });
    expect(pendingTeamSkill([skill({ path: path("b") })])).toBeNull();
  });

  it("warns once when no allowed version is left to use", () => {
    const waiting = skill({
      path: path("a"),
      title: "Rates",
      state: "unavailable",
      reason: "Its scripts are new or changed.",
      pending: { version: version("2"), scripts: ["a.py", "b.py"] },
    });
    expect(teamSkillPendingNotice(pendingTeamSkill([waiting])!)).toEqual({
      variant: "warning",
      title: "Your team updated 2 scripts in “Rates”",
      description: "It isn’t added to your messages until you use the new version.",
    });
    expect(teamProjectSkillsNotice("Team A", [waiting])).toBeNull();
  });

  it("says before a skill is turned on that it has scripts", () => {
    expect(teamSkillFilesHint({ total: 3, scripts: 2 })).toBe(
      "Includes 2 scripts that can run on your computer",
    );
    expect(teamSkillFilesHint({ total: 1, scripts: 1 })).toBe(
      "Includes a script that can run on your computer",
    );
    expect(teamSkillFilesHint({ total: 2, scripts: 0 })).toBe("Includes 2 files");
  });
});

describe("teamProjectSkillsNotice", () => {
  it("names what is added to each message, and what is held back and why", () => {
    expect(teamProjectSkillsNotice("Team A", [])).toBeNull();
    expect(
      teamProjectSkillsNotice("Team A", [
        skill({ path: path("a"), title: "Agenda" }),
        skill({ path: path("b"), title: "Budget" }),
      ]),
    ).toMatchObject({ variant: "info", title: "Team skills on: “Agenda”, “Budget”" });
    expect(
      teamProjectSkillsNotice("Team A", [
        skill({ path: path("a"), title: "Agenda" }),
        skill({
          path: path("b"),
          title: "Budget",
          currentVersion: version("2"),
          lastChange: { by: "Bob Editor", at: "2026-10-09T12:00:00.000Z" },
        }),
      ]),
    ).toMatchObject({ variant: "info", updated: true, title: "Bob Editor updated “Budget”" });
    const withheld = teamProjectSkillsNotice("Team A", [
      skill({ path: path("a"), title: "Agenda" }),
      skill({
        path: path("b"),
        title: "Budget",
        state: "unavailable",
        reason: "This skill is no longer in the team's Skills folder.",
      }),
    ]);
    expect(withheld).toEqual({
      variant: "warning",
      updated: false,
      title: "“Budget” isn’t being added to your messages",
      description:
        "This skill is no longer in the team's Skills folder. Turn it off in Settings → Skills to hide this. Still added: “Agenda”.",
    });
  });
});
