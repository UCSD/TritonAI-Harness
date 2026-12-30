import { act, render as renderComponent, type Screen } from "../../../test/render";
import type { ReactNode } from "react";
import * as Cause from "effect/Cause";
import {
  ProjectId,
  type TeamLocalSkill,
  type TeamProjectCommand,
  type TeamProjectResult,
  TeamsError,
  type TeamSharedSkill,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

type Reply = TeamProjectResult | TeamsError;
const mocks = vi.hoisted(() => ({
  enabled: true,
  confirm: vi.fn<(message: string) => Promise<boolean>>(),
  calls: [] as TeamProjectCommand[],
  reply: (_command: TeamProjectCommand): Reply => {
    throw new Error("No reply configured");
  },
}));
vi.mock("../../state/use-atom-command", async () => {
  const Schema = await import("effect/Schema");
  const { TeamsError } = await import("@t3tools/contracts");
  const isTeamsError = Schema.is(TeamsError);
  const request = async ({ input }: { input: TeamProjectCommand }) => {
    mocks.calls.push(input);
    const value = mocks.reply(input);
    return isTeamsError(value)
      ? { _tag: "Failure", cause: Cause.fail(value) }
      : { _tag: "Success", value };
  };
  return { useAtomCommand: () => request };
});
vi.mock("../../localApi", () => ({
  ensureLocalApi: () => ({ dialogs: { confirm: mocks.confirm } }),
}));
vi.mock("./useTeamsEnabled", () => ({
  useTeamsEnabled: () => mocks.enabled,
  useTeamsEnabledEnvironments: (targets: { environmentId: string }[]) =>
    new Set(mocks.enabled ? targets.map((target) => target.environmentId) : []),
}));
vi.mock("../../state/entities", () => ({ useProject: () => null, useProjects: () => [] }));
vi.mock("../../state/server", () => ({ serverEnvironment: { teamProjects: "teamProjects" } }));
vi.mock("../../hooks/useUcsdAccount", () => ({
  useUcsdAccount: () => ({
    account: {
      status: "signed-in",
      profile: { issuer: "https://campus.example.test", subject: "alice" },
    },
  }),
}));
vi.mock("@tanstack/react-router", async (original) => ({
  ...(await original<typeof import("@tanstack/react-router")>()),
  Link: ({ children }: { children: ReactNode }) => <a>{children}</a>,
}));
// Layout rows only; their scoped-settings plumbing isn't under test here.
vi.mock("../settings/settingsLayout", () => ({
  SettingsSection: ({ title, children }: { title: string; children: ReactNode }) => (
    <section aria-label={title}>{children}</section>
  ),
  SettingsRow: (props: {
    title: ReactNode;
    description?: ReactNode;
    status?: ReactNode;
    control?: ReactNode;
  }) => (
    <div data-row>
      <div>{props.title}</div>
      <div>{props.description}</div>
      <div>{props.status}</div>
      <div>{props.control}</div>
    </div>
  ),
}));
const projectId = ProjectId.make("project-a");
vi.mock("../settings/SettingsScopeContext", () => ({
  useOptionalSettingsScope: () => ({
    scope: { kind: "project", group: { displayName: "Grant reports" } },
    targets: [{ environmentId: "env", label: "This Mac", projectId: "project-a" }],
    groups: [],
    search: {},
    selectScope: () => {},
  }),
}));

import { TeamSkillsSettingsSection } from "./TeamSkillsSettings";

const path = `Skills/${"a".repeat(43)}/device/record.md`;
const moved = "This project's team folder changed. Unlink the project and link it again.";
const link = {
  projectId,
  projectTitle: "Grant reports",
  teamId: "11111111-2222-4333-8444-555555555555",
  teamName: "Alpha",
  linkedAt: "2026-10-09T00:00:00.000Z",
};

let view: Screen | null = null;
let container: HTMLElement;
async function mount(ui: import("react").ReactNode) {
  if (view) await view.rerender(ui);
  else view = await renderComponent(ui, { router: false });
  container = view.container;
  return view;
}

function setup() {
  view = null;
  mocks.enabled = true;
  mocks.calls = [];
}

const renderView = () => mount(<TeamSkillsSettingsSection />);
const text = () => container.textContent ?? "";
const button = (label: string) =>
  [...container.querySelectorAll("button")].find((entry) => entry.textContent?.trim() === label);
const switches = () => [...container.querySelectorAll<HTMLElement>('[role="switch"]')];
const press = (element: HTMLElement | undefined) => act(async () => element!.click());

it("lets you turn your skills off when the team can't be checked", async () => {
  setup();
  let on = true;
  mocks.reply = (command) => {
    if (command.action === "skill-disable-all") {
      on = false;
      return { projects: [], storage: null, enabledSkills: [] };
    }
    if (command.action === "skill-enabled")
      return on
        ? {
            projects: [],
            storage: null,
            problem: moved,
            enabledSkills: [
              {
                path,
                title: "Grant summary",
                version: "1".repeat(64),
                state: "unavailable",
                reason: moved,
              },
            ],
          }
        : new TeamsError({ code: "conflict", message: moved });
    throw new Error(`Unexpected ${command.action}`);
  };
  await using _screen = await renderView();
  // The team folder isn't listed while it can't be checked; your own approval is shown instead.
  expect(mocks.calls).toEqual([{ action: "skill-enabled", projectId }]);
  expect(text()).toContain("Team skills can’t be checked");
  expect(text()).toContain("aren’t sent while these skills are on");
  expect(text()).toContain("Grant summary");
  expect(switches().map((entry) => entry.getAttribute("aria-checked"))).toEqual(["true"]);
  expect(text()).not.toContain("No team skills yet");

  await press(button("Turn all off"));
  expect(mocks.calls.slice(1)).toEqual([
    { action: "skill-disable-all", projectId },
    { action: "skill-enabled", projectId },
  ]);
  expect(switches()).toEqual([]);
  expect(text()).not.toContain("Team skills can’t be checked");
  expect(text()).not.toContain("No team skills yet");
  expect(text()).toContain(moved);
});

it("turns one skill off by its switch while the team can't be checked", async () => {
  setup();
  mocks.reply = (command) => {
    if (command.action === "skill-disable") return { projects: [], storage: null };
    return {
      projects: [],
      storage: null,
      problem: moved,
      enabledSkills: [
        { path, title: "Grant summary", version: "1".repeat(64), state: "unavailable" },
      ],
    };
  };
  await using _screen = await renderView();
  await press(switches()[0]);
  expect(mocks.calls[1]).toEqual({ action: "skill-disable", projectId, path });
});

it("shows an empty approval list's problem and recovers through Retry", async () => {
  setup();
  let available = false;
  mocks.reply = (command) => {
    if (command.action === "skill-enabled")
      return available
        ? { projects: [link], storage: null, enabledSkills: [] }
        : { projects: [], storage: null, enabledSkills: [], problem: moved };
    if (command.action === "skill-list")
      return {
        projects: [],
        storage: {
          status: "connected",
          account: null,
          flowId: null,
          userCode: null,
          verificationUri: null,
          expiresAt: null,
          retryAfterSeconds: null,
          document: null,
          files: [
            {
              id: "1",
              path,
              etag: "e",
              size: 1,
              summary: { title: "Grant summary", description: "Summaries", hidden: false },
            },
          ],
        },
      };
    throw new Error(`Unexpected ${command.action}`);
  };
  await using _screen = await renderView();
  expect(container.querySelector('[role="alert"]')?.textContent).toContain(moved);
  expect(text()).toContain("No team skills are on for you");
  expect(text()).not.toContain("aren’t sent");
  expect(button("Turn all off")).toBeUndefined();
  expect(button("Retry")).toBeDefined();
  expect(text()).not.toContain("No team skills yet");
  available = true;
  await press(button("Retry"));
  expect(mocks.calls).toEqual([
    { action: "skill-enabled", projectId },
    { action: "skill-enabled", projectId },
    { action: "skill-list", projectId },
  ]);
  expect(text()).toContain("Grant summary");
  expect(switches()[0]?.getAttribute("aria-checked")).toBe("false");
  expect(container.querySelector('[role="alert"]')).toBeNull();
  expect(button("Retry")).toBeUndefined();
});

it("doesn't call a team empty when its skills couldn't be listed", async () => {
  setup();
  mocks.reply = (command) =>
    command.action === "skill-enabled"
      ? { projects: [link], storage: null, enabledSkills: [] }
      : {
          projects: [],
          storage: {
            status: "disconnected",
            account: null,
            flowId: null,
            userCode: null,
            verificationUri: null,
            expiresAt: null,
            retryAfterSeconds: null,
            document: null,
            files: [],
          },
        };
  await using _screen = await renderView();
  expect(text()).toContain("Connect Microsoft");
  expect(text()).not.toContain("No team skills yet");
});

it("drops the earlier team listing when a reload can't check the team", async () => {
  setup();
  const other = `Skills/${"a".repeat(43)}/device/other.md`;
  let disabled = false;
  const listing = {
    status: "connected" as const,
    account: null,
    flowId: null,
    userCode: null,
    verificationUri: null,
    expiresAt: null,
    retryAfterSeconds: null,
    document: null,
    files: [
      {
        id: "1",
        path,
        etag: "e",
        size: 1,
        summary: { title: "Grant summary", description: "Summaries", hidden: false },
      },
      {
        id: "2",
        path: other,
        etag: "e",
        size: 1,
        summary: { title: "Agenda", description: "Meetings", hidden: false },
      },
    ],
  };
  const second = `Skills/${"a".repeat(43)}/device/second.md`;
  mocks.reply = (command) => {
    if (command.action === "skill-disable") {
      disabled = true;
      return { projects: [], storage: null };
    }
    if (command.action === "skill-list")
      return { projects: [], storage: listing, authors: { ["a".repeat(43)]: "Alice" } };
    if (command.action !== "skill-enabled") throw new Error(`Unexpected ${command.action}`);
    return disabled
      ? {
          projects: [],
          storage: null,
          problem: moved,
          enabledSkills: [
            { path: second, title: "Second skill", version: "2".repeat(64), state: "unavailable" },
          ],
        }
      : {
          projects: [link],
          storage: null,
          enabledSkills: [
            { path, title: "Grant summary", version: "1".repeat(64), state: "active" },
            { path: second, title: "Second skill", version: "2".repeat(64), state: "active" },
          ],
        };
  };
  await using _screen = await renderView();
  expect(text()).toContain("Agenda");
  expect(text()).toContain("From Alice");
  // Turning one off reloads; this time the team can't be checked.
  await press(switches()[0]);
  expect(text()).toContain("Team skills can’t be checked");
  expect(text()).toContain("Second skill");
  expect(text()).toContain("Turned on earlier");
  expect(text()).not.toContain("Agenda");
  expect(text()).not.toContain("From Alice");
  expect(text()).not.toContain("Skills from Alpha");
  expect(switches()).toHaveLength(1);
});

const connected = {
  status: "connected" as const,
  account: null,
  flowId: null,
  userCode: null,
  verificationUri: null,
  expiresAt: null,
  retryAfterSeconds: null,
  files: [],
  document: null,
};

it("keeps an edited skill on, and shows who changed it and what changed", async () => {
  setup();
  const [before, now] = ["1".repeat(64), "2".repeat(64)];
  let seen = before;
  const lastChange = { by: "Bob Editor", at: "2026-10-09T12:00:00.000Z" };
  mocks.reply = (command) => {
    if (command.action === "skill-enabled")
      return {
        projects: [link],
        storage: null,
        enabledSkills: [
          {
            path,
            title: "Grant summary",
            version: seen,
            state: "active",
            ...(seen === now ? {} : { currentVersion: now, lastChange }),
          },
        ],
      };
    if (command.action === "skill-list")
      return {
        projects: [],
        storage: { ...connected, files: [{ id: "1", path, etag: "e", size: 1 }] },
      };
    if (command.action === "skill-enable") {
      seen = command.version;
      return { projects: [], storage: null };
    }
    if (command.action === "skill-read")
      return {
        projects: [],
        version: now,
        patch: "@@ -1,2 +1,2 @@\n-Old steps.\n+Rewritten steps.\n",
        storage: {
          ...connected,
          document: {
            path,
            etag: "e2",
            text: "# Grant summary\n\nDescription: Summaries\n\nRewritten steps.",
            lastChange,
          },
        },
      };
    throw new Error(`Unexpected ${command.action}`);
  };
  await using _screen = await renderView();
  expect(switches()[0]?.getAttribute("aria-checked")).toBe("true");
  expect(text()).toContain("Updated by Bob Editor");
  await press(button("See changes"));
  expect(mocks.calls).toContainEqual({
    action: "skill-read",
    projectId,
    path,
    since: before,
  });
  const change = document.querySelector('[aria-label="What changed"]')?.textContent ?? "";
  expect(change).toContain("-Old steps.");
  expect(change).toContain("+Rewritten steps.");
  // Looking at it clears the note; nothing had to be approved.
  await vi.waitFor(() => expect(text()).not.toContain("Updated by"));
  expect(switches()[0]?.getAttribute("aria-checked")).toBe("true");
});

it("shows a skill's scripts before it is on, and asks before using changed ones", async () => {
  setup();
  const [allowed, newer] = ["1".repeat(64), "2".repeat(64)];
  const digest = "f".repeat(64);
  const files = { total: 2, scripts: 1 };
  let inUse: string | null = null;
  let current = allowed;
  const lastChange = { by: "Bob Editor", at: "2026-10-09T12:00:00.000Z" };
  mocks.reply = (command) => {
    if (command.action === "skill-enabled")
      return {
        projects: [link],
        storage: null,
        enabledSkills: inUse
          ? [
              {
                path,
                title: "Rates",
                version: inUse,
                state: "active",
                ...(inUse === current
                  ? {}
                  : { pending: { version: current, lastChange, scripts: ["lookup.py"] } }),
              },
            ]
          : [],
      };
    if (command.action === "skill-list")
      return {
        projects: [],
        storage: {
          ...connected,
          files: [
            {
              id: "1",
              path,
              etag: "e",
              size: 1,
              summary: { title: "Rates", description: "Look up a rate", hidden: false, files },
            },
          ],
        },
      };
    if (command.action === "skill-enable") {
      inUse = command.version;
      return { projects: [], storage: null };
    }
    if (command.action === "skill-read")
      return {
        projects: [],
        version: current,
        ...(command.since ? { patch: "" } : {}),
        storage: {
          ...connected,
          document: {
            path,
            etag: "e",
            text: `# Rates\n\nDescription: Look up a rate\n\nFiles: 2, scripts: 1, sha256: ${digest}\n\nRun lookup.py.`,
          },
        },
        skillFiles: {
          folder: "/state/team-skills/f",
          allowed: inUse === current,
          files: [
            {
              path: "lookup.py",
              size: 40,
              script: true,
              text: "print('rate')",
              ...(command.since
                ? { change: "changed", patch: "@@ -1 +1 @@\n-print(1)\n+print('rate')\n" }
                : {}),
            },
            { path: "rates.csv", size: 2048, script: false },
          ],
        },
      };
    throw new Error(`Unexpected ${command.action}`);
  };
  await using _screen = await renderView();
  expect(text()).toContain("Includes a script that can run on your computer");
  await press(switches()[0]);
  const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
  const inDialog = (label: string) =>
    [...dialog()!.querySelectorAll("button")].find((b) => b.textContent?.trim() === label);
  expect(dialog()!.textContent).toContain("Other files: rates.csv");
  // What the agent gets names the folder, as the message will.
  expect(dialog()!.textContent).toContain("Files: /state/team-skills/f");
  expect(dialog()!.textContent).not.toContain("print('rate')");
  await press(dialog()!.querySelector<HTMLElement>('[aria-label="View lookup.py"]')!);
  expect(dialog()!.textContent).toContain("print('rate')");
  await press(inDialog("Turn on for Grant reports"));
  await vi.waitFor(() => expect(dialog()).toBeNull());
  expect(inUse).toBe(allowed);

  current = newer;
  await mount(<TeamSkillsSettingsSection key="later" />);
  await vi.waitFor(() =>
    expect(text()).toContain("Bob Editor updated a script in “Rates”. Your messages keep"),
  );
  expect(switches()[0]?.getAttribute("aria-checked")).toBe("true");
  await press(button("See changes"));
  expect(dialog()!.textContent).toContain("Use the new version of “Rates”?");
  expect(
    dialog()!.querySelector('[aria-label="What changed in lookup.py"]')?.textContent,
  ).toContain("+print('rate')");
  // Looking isn't allowing.
  expect(inUse).toBe(allowed);
  await press(inDialog("Not now"));
  await vi.waitFor(() => expect(dialog()).toBeNull());
  expect(inUse).toBe(allowed);
  await press(button("See changes"));
  await press(inDialog("Use new version"));
  await vi.waitFor(() => expect(text()).not.toContain("updated a script"));
  expect(inUse).toBe(newer);
});

it("shares chosen skills of your own as they were shown", async () => {
  setup();
  const skill = (name: string, extra: Partial<TeamLocalSkill> = {}): TeamLocalSkill => ({
    localPath: `/home/alice/.codex/skills/${name}/SKILL.md`,
    title: name,
    description: `Use for ${name}`,
    version: "1".repeat(64),
    files: [],
    ...extra,
  });
  const mine = [
    skill("Checklist"),
    skill("Letters", {
      files: [
        { path: "merge.py", script: true },
        { path: "template.docx", script: false },
      ],
    }),
    skill("Broken", { problem: "It has no instructions to share." }),
    skill("Budget", { sharedPath: path }),
  ];
  const shared: string[] = [];
  mocks.reply = (command) => {
    if (command.action === "skill-enabled")
      return { projects: [link], storage: null, enabledSkills: [] };
    if (command.action === "skill-list") return { projects: [], storage: connected };
    if (command.action === "skill-local") return { projects: [], storage: null, localSkills: mine };
    if (command.action === "skill-local-read")
      return {
        projects: [],
        storage: null,
        localText: "# Checklist\n\nThe steps.",
        version: "3".repeat(64),
        localSkills: [skill("Checklist", { version: "3".repeat(64) })],
      };
    if (command.action === "skill-share") {
      shared.push(command.localPath);
      return { projects: [], storage: null, sharedSkills: [] };
    }
    throw new Error(`Unexpected ${command.action}`);
  };
  await using _screen = await renderView();
  await press(button("Share your skills"));
  const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
  const control = (label: string) => dialog.querySelector<HTMLElement>(`[aria-label="${label}"]`)!;
  expect(dialog.textContent).toContain("1 script and 1 other file");
  expect(dialog.textContent).not.toContain("merge.py");
  for (const name of ["Broken", "Budget"])
    expect(control(`Share ${name}`).getAttribute("aria-disabled")).toBe("true");
  await press(control("Read Checklist"));
  expect(dialog.textContent).toContain("The steps.");
  await press(control("Share Checklist"));
  await press(control("Share Letters"));
  // Every file that goes along is named before anything is shared.
  expect(dialog.textContent).toContain("merge.py");
  expect(dialog.textContent).toContain("template.docx");
  await press(
    [...dialog.querySelectorAll("button")].find((b) => b.textContent === "Share 2 skills"),
  );
  expect(shared).toEqual([mine[0]!.localPath, mine[1]!.localPath]);
  // The text shown is the version shared.
  expect(mocks.calls).toContainEqual({
    action: "skill-share",
    projectId,
    teamId: link.teamId,
    localPath: mine[0]!.localPath,
    version: "3".repeat(64),
  });
  await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull());
});

it("lets you replace a copy a teammate edited, or stop sharing it", async () => {
  setup();
  const localPath = "/home/alice/.codex/skills/grant-summary/SKILL.md";
  let state: TeamSharedSkill["state"] = "edited";
  let copy = true;
  mocks.reply = (command) => {
    if (command.action === "skill-enabled")
      return { projects: [link], storage: null, enabledSkills: [] };
    if (command.action === "skill-list")
      return {
        projects: [],
        storage: { ...connected, files: copy ? [{ id: "1", path, etag: "e", size: 1 }] : [] },
        sharedSkills: copy
          ? [
              {
                path,
                localPath,
                state,
                message: state === "edited" ? "Bob edited the team’s copy." : null,
              },
            ]
          : [],
      };
    if (command.action === "skill-local-read")
      return { projects: [], storage: null, localText: "Mine", version: "4".repeat(64) };
    if (command.action === "skill-share") {
      state = "current";
      return { projects: [], storage: null };
    }
    if (command.action === "skill-unshare") {
      copy = false;
      return { projects: [], storage: null };
    }
    throw new Error(`Unexpected ${command.action}`);
  };
  mocks.confirm.mockResolvedValue(false);
  await using _screen = await renderView();
  expect(text()).toContain("Bob edited the team’s copy.");
  await press(button("Use my version"));
  expect(mocks.calls.some((call) => call.action === "skill-share")).toBe(false);
  mocks.confirm.mockResolvedValue(true);
  await press(button("Use my version"));
  expect(mocks.calls).toContainEqual({
    action: "skill-share",
    projectId,
    teamId: link.teamId,
    localPath,
    version: "4".repeat(64),
    replace: true,
  });
  await vi.waitFor(() => expect(text()).toContain("Your edits update it."));
  expect(button("Use my version")).toBeUndefined();
  await press(button("Stop sharing"));
  await vi.waitFor(() => expect(text()).toContain("No team skills yet"));
});

it("hides Team Skills and makes no Teams requests while the experiment is off", async () => {
  setup();
  mocks.enabled = false;
  await using _screen = await renderView();
  expect(text()).toBe("");
  expect(mocks.calls).toEqual([]);
});
