import { act, render as renderComponent, fakeTimers, type Screen } from "../../../test/render";
import * as Cause from "effect/Cause";
import {
  EnvironmentId,
  type TeamCommand,
  type TeamInviteeLookup,
  type TeamProjectCommand,
  TeamsError,
  type TeamsResult,
  type TeamMemberRole,
  type TeamStorageCommand,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { type Locator, page, userEvent } from "vite-plus/test/browser";

type Reply = TeamsResult | TeamsError | Promise<TeamsResult | TeamsError>;
const mocks = vi.hoisted(() => ({
  calls: [] as TeamCommand[],
  copyCommands: [] as unknown[],
  removed: null as TeamsError | null,
  permission: "allowed" as "allowed" | "pending" | "refused",
  teamsEnabled: true,
  listing: null as Promise<TeamsError> | null,
  invitee: null as TeamInviteeLookup | null,
  serverConfigs: new Map<string, unknown>(),
  reply: (_command: TeamCommand): Reply => {
    throw new Error("No reply configured");
  },
}));
vi.mock("../../state/use-atom-command", async () => {
  const Schema = await import("effect/Schema");
  const { TeamsError } = await import("@t3tools/contracts");
  const isTeamsError = Schema.is(TeamsError);
  const teams = async ({ input }: { input: TeamCommand }) => {
    mocks.calls.push(input);
    const value = await mocks.reply(input);
    return isTeamsError(value)
      ? { _tag: "Failure", cause: Cause.fail(value) }
      : { _tag: "Success", value };
  };
  const projects = async ({ input }: { input: TeamProjectCommand }) =>
    mocks.removed
      ? { _tag: "Failure", cause: Cause.fail(mocks.removed) }
      : {
          _tag: "Success",
          value: {
            projects:
              input.action === "bind"
                ? [{ projectId: input.projectId, projectTitle: "Alpha", teamId: input.teamId }]
                : [],
          },
        };
  const answers: Record<string, unknown> = {
    teams,
    projects,
    storage: async ({ input }: { input: TeamStorageCommand }) =>
      mocks.listing && input.action === "list-files"
        ? { _tag: "Failure", cause: Cause.fail(await mocks.listing) }
        : {
            _tag: "Success",
            value: {
              status: mocks.listing ? "connected" : "disconnected",
              files: [],
              ...(input.action === "lookup-invitee" && mocks.invitee
                ? { invitee: mocks.invitee }
                : {}),
            },
          },
    "create-new": async () => ({ _tag: "Success", value: { projectId: "made" } }),
  };
  return { useAtomCommand: (tag: string) => answers[tag] };
});
vi.mock("./useTeamsPermission", () => ({
  useTeamsPermission: () => mocks.permission === "allowed",
  useTeamsPermissionPending: () => mocks.permission === "pending",
}));
vi.mock("./useTeamsEnabled", () => ({ useTeamsEnabled: () => mocks.teamsEnabled }));
vi.mock("../../state/entities", () => ({
  useProject: () => null,
  useProjects: () => [],
  useServerConfigs: () => mocks.serverConfigs,
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: { teams: "teams", teamStorage: "storage", teamProjects: "projects" },
}));
vi.mock("../../state/projects", () => ({ projectEnvironment: { createNew: "create-new" } }));
vi.mock("../../hooks/useHandleNewThread", () => ({ useNewThreadHandler: () => vi.fn() }));
vi.mock("../../state/environments", () => ({
  useEnvironments: () => ({ environments: [] }),
  usePrimaryEnvironmentId: () => null,
}));
vi.mock("../../hooks/useUcsdAccount", () => ({ useUcsdAccount: vi.fn() }));
vi.mock("./TeamDocumentDialog", () => ({ TeamDocumentDialog: () => null }));
vi.mock("./ThreadTeamDialogs", () => ({ UseTeamSkillDialog: () => null }));
vi.mock("./ShareSkillsDialog", () => ({ ShareSkillsDialog: () => null }));
vi.mock("./TeamMemoryCopies", () => ({
  useTeamMemoryCopies: () => ({
    mirrors: [],
    busy: false,
    error: null,
    apply: async (command: unknown) => void mocks.copyCommands.push(command),
  }),
  LeftoverTeamCopies: () => null,
  TeamMemoryCopyRow: () => null,
}));

import { TeamAccount } from "./TeamsPage";
import { TeamWorkspace } from "./TeamWorkspace";

const TEAM_ID = "11111111-2222-4333-8444-555555555555";
const INVITE_ID = "66666666-7777-4888-8999-aaaaaaaaaaaa";
const id = (letter: string) => letter.repeat(43);
const profile = {
  issuer: "https://campus.example.test",
  subject: "alice",
  email: "Alice@ucsd.edu",
  displayName: "Alice",
};
const member = (name: string, letter: string, role: TeamMemberRole) => ({
  identityId: id(letter),
  displayName: name,
  email: `${name.toLowerCase()}@ucsd.edu`,
  role,
});
const teamResult = (
  revision: number,
  members = [
    member("Alice", "a", "owner"),
    member("Bob", "b", "owner"),
    member("Carol", "c", "member"),
  ],
): TeamsResult => {
  const summary = {
    id: TEAM_ID,
    reference: "TEAM-ALPHA",
    name: "Alpha",
    role: "owner" as const,
    canManage: true,
    state: "ready" as const,
    revision,
  };
  return {
    teams: [summary],
    invitations: [],
    team: {
      ...summary,
      members,
      invitations: [
        {
          id: INVITE_ID,
          teamId: TEAM_ID,
          teamName: "Alpha",
          teamReference: "TEAM-ALPHA",
          email: "dan@ucsd.edu",
          role: "member",
          expiresAt: 4_102_444_800,
        },
      ],
      storage: null,
    },
    invitationCode: null,
  };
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
  mocks.calls = [];
  mocks.copyCommands = [];
  mocks.removed = null;
  mocks.listing = null;
  mocks.invitee = null;
  mocks.reply = () => teamResult(3);
}

async function renderWorkspace() {
  const screen = await mount(
    <TeamWorkspace environmentId={EnvironmentId.make("env")} profile={profile} />,
  );
  expect(mocks.calls).toEqual([{ action: "list" }]);
  mocks.calls = [];
  mocks.copyCommands = [];
  return screen;
}
const byLabel = (label: string) => {
  const element = document.querySelector<HTMLElement>(`[aria-label="${label}"]`);
  if (!element) throw new Error(`Missing ${label}`);
  return element;
};
const tab = async (name: "People" | "Settings") => {
  await page.getByRole("tab", { name: new RegExp(`^${name}`, "u") }).click();
};
const more = async (who: string, action: string) => {
  await page.getByRole("button", { name: new RegExp(`^More for ${who} `, "u") }).click();
  await page.getByRole("menuitem", { name: action }).click();
};
const chooseRole = async (who: string, role: string) => {
  await page.getByRole("combobox", { name: `Role for ${who}` }).click();
  await page.getByRole("option", { name: role }).click();
};
const byText = (within: Locator, text: string) =>
  within.getByText(text, { exact: true }).element() as HTMLElement;
const pageText = () => document.body.textContent;
const pageButton = (name: string) => page.getByRole("button", { name, exact: true });
const dialog = () => document.querySelector<HTMLElement>('[role="alertdialog"]');
/** A button inside the open review, never the page action that opened it. */
const buttonNamed = (text: string) =>
  [...(dialog()?.querySelectorAll("button") ?? [])].find(
    (entry) => entry.textContent?.trim() === text,
  );
const press = (element: HTMLElement | undefined) => act(async () => element!.click());

const createTeam = async (name: string) => {
  await press(pageButton("New team").first().element() as HTMLElement);
  const input = page.getByLabelText("Team name").element() as HTMLInputElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, name);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await press(pageButton("Create team").element() as HTMLElement);
  return input;
};

it("keeps creation visible through a timeout and opens setup without a manual refresh", async () => {
  setup();
  using _timers = fakeTimers();
  mocks.reply = () => ({ teams: [], invitations: [], team: null, invitationCode: null });
  await using _screen = await renderWorkspace();
  let finish: (value: TeamsResult | TeamsError) => void = () => {};
  const first = new Promise<TeamsResult | TeamsError>((resolve) => (finish = resolve));
  let attempts = 0;
  mocks.reply = (command) => {
    if (command.action === "create") {
      if (++attempts === 1) return first;
      const ready = teamResult(3);
      return {
        ...ready,
        teams: ready.teams.map((team) => ({ ...team, state: "provisioning" })),
        team: { ...ready.team!, state: "provisioning" },
      };
    }
    return teamResult(3);
  };
  const input = await createTeam("Alpha");
  expect(input.disabled).toBe(true);
  expect(pageText()).toContain("Creating “Alpha”…");
  expect(container.textContent).not.toContain("Work together on a project");
  expect(mocks.calls).toHaveLength(1);
  await act(async () => finish(new TeamsError({ code: "unavailable", message: "Timed out" })));
  expect(document.querySelector('[role="alert"]')).toBeNull();
  expect(pageText()).toContain("Setting up “Alpha”…");
  await act(async () => vi.advanceTimersByTimeAsync(2_000));
  expect(container.textContent).toContain("Your team’s private folder is being set up.");
  expect(container.textContent).not.toContain("permissions need to be verified");
  await act(async () => vi.advanceTimersByTimeAsync(2_000));
  expect(document.querySelector('[role="alert"]')).toBeNull();
  expect(mocks.calls[1]).toEqual(mocks.calls[0]);
  expect(mocks.calls[2]).toEqual({ action: "get", teamId: TEAM_ID });
  expect(pageText()).toContain("Set up Alpha");
});

it("offers an explicit status check when creation stays unconfirmed, in its window and after closing it", async () => {
  setup();
  using _timers = fakeTimers();
  mocks.reply = () => ({ teams: [], invitations: [], team: null, invitationCode: null });
  await using _screen = await renderWorkspace();
  mocks.reply = () => new TeamsError({ code: "unavailable", message: "Timed out" });
  const input = await createTeam("Alpha");
  await act(async () => vi.advanceTimersByTimeAsync(60_000));
  expect(pageText()).toContain("We haven’t confirmed that “Alpha” is ready yet.");
  expect(container.textContent).not.toContain("Work together on a project");
  expect(document.querySelector('[role="alert"]')).toBeNull();
  expect(input.disabled).toBe(true);
  expect(pageButton("Check creation status").element()).toBeEnabled();
  await press(page.getByRole("dialog").getByText("Close").first().element() as HTMLElement);
  expect(container.textContent).toContain("We haven’t confirmed that “Alpha” is ready yet.");
  mocks.reply = () => teamResult(3);
  await press(pageButton("Check creation status").first().element() as HTMLElement);
  expect(container.textContent).not.toContain("We haven’t confirmed");
  expect(pageText()).toContain("Set up Alpha");
  expect(mocks.calls.at(-1)).toEqual(mocks.calls[0]);
});

it("removes a member only after confirmation, with the reviewed revision and target, once", async () => {
  setup();
  await using _screen = await renderWorkspace();
  await tab("People");
  await more("Carol", "Remove from team");
  expect(mocks.calls).toEqual([]);
  expect(dialog()?.textContent).toContain("Remove Carol from Alpha?");
  expect(dialog()?.textContent).toContain("carol@ucsd.edu");
  expect(dialog()?.textContent).toContain("invite them again");
  await expect.poll(() => document.activeElement?.textContent).toBe("Cancel");

  await press(buttonNamed("Cancel"));
  await expect.poll(dialog).toBeNull();
  expect(mocks.calls).toEqual([]);

  let finish: (value: TeamsResult) => void = () => {};
  mocks.reply = () => new Promise((resolve) => (finish = resolve));
  await more("Carol", "Remove from team");
  await press(buttonNamed("Remove member"));
  const working = buttonNamed("Removing…")!;
  expect(working.disabled).toBe(true);
  await press(working);
  expect(mocks.calls).toEqual([
    { action: "remove-member", teamId: TEAM_ID, identityId: id("c"), revision: 3 },
  ]);
  await act(async () =>
    finish(teamResult(4, [member("Alice", "a", "owner"), member("Bob", "b", "owner")])),
  );
  await expect.poll(dialog).toBeNull();
  expect(container.textContent).not.toContain("carol@ucsd.edu");
});

it("sends a chosen role only from the confirmed review", async () => {
  setup();
  await using _screen = await renderWorkspace();
  await tab("People");
  await chooseRole("Carol", "Owner");
  expect(mocks.calls).toEqual([]);
  expect(dialog()?.textContent).toContain("Change Carol's role to Owner?");
  expect(dialog()?.textContent).toContain("Carol will be able to manage members");
  await press(buttonNamed("Cancel"));
  await expect.poll(dialog).toBeNull();
  expect(mocks.calls).toEqual([]);
  expect(byLabel("Role for Carol").textContent).toBe("Member");

  mocks.reply = () => teamResult(4);
  await chooseRole("Carol", "Owner");
  await press(buttonNamed("Change role"));
  expect(mocks.calls).toEqual([
    { action: "set-role", teamId: TEAM_ID, identityId: id("c"), role: "owner", revision: 3 },
  ]);
  await expect.poll(dialog).toBeNull();
});

it("warns before you lower your own role and keeps the review open on a refusal", async () => {
  setup();
  await using _screen = await renderWorkspace();
  await tab("People");
  // Your own way out is Leave, never a menu on your row.
  expect(document.querySelector('[aria-label^="More for Alice"]')).toBeNull();
  await chooseRole("Alice (you)", "Member");
  expect(dialog()?.textContent).toContain("Change your role in Alpha to Member?");
  expect(dialog()?.textContent).toContain("Only another owner can make you an owner again.");

  mocks.reply = () =>
    new TeamsError({ code: "conflict", message: "Assign another owner before changing roles." });
  await press(buttonNamed("Change role"));
  expect(mocks.calls).toEqual([
    { action: "set-role", teamId: TEAM_ID, identityId: id("a"), role: "member", revision: 3 },
  ]);
  expect(dialog()?.querySelector('[role="alert"]')?.textContent).toBe(
    "Assign another owner before changing roles.",
  );
  expect(buttonNamed("Change role")).toBeUndefined();
  expect(buttonNamed("Refresh team")?.disabled).toBe(false);
});

it("leaves only after confirmation and offers a refresh, not a retry, after a transient failure", async () => {
  setup();
  await using _screen = await renderWorkspace();
  await tab("Settings");
  await press(byLabel("Leave team Alpha"));
  expect(mocks.calls).toEqual([]);
  expect(dialog()?.textContent).toContain("Leave Alpha?");
  expect(dialog()?.textContent).toContain("an owner has to invite you again");

  mocks.reply = () =>
    new TeamsError({ code: "unavailable", message: "Teams did not confirm this change." });
  await press(buttonNamed("Leave team"));
  expect(dialog()?.textContent).toContain("Teams did not confirm this change.");
  // The leave may still be in progress, so the dialog can't send it again.
  expect(buttonNamed("Leave team")).toBeUndefined();
  expect(buttonNamed("Refresh team")?.disabled).toBe(false);

  mocks.reply = () => ({ ...teamResult(4), teams: [], team: null });
  await press(buttonNamed("Refresh team"));
  expect(mocks.calls).toEqual([
    { action: "leave", teamId: TEAM_ID, revision: 3 },
    { action: "get", teamId: TEAM_ID },
  ]);
  await expect.poll(dialog).toBeNull();
});

it("transfers ownership to a named member in one confirmed change", async () => {
  setup();
  await using _screen = await renderWorkspace();
  await tab("People");
  // Only members who aren't owners yet can receive ownership.
  await page.getByRole("button", { name: /^More for Bob /u }).click();
  await expect.element(page.getByRole("menuitem", { name: "Remove from team" })).toBeVisible();
  expect(page.getByRole("menuitem", { name: "Transfer ownership" }).query()).toBeNull();
  await userEvent.keyboard("{Escape}");
  await more("Carol", "Transfer ownership");
  expect(mocks.calls).toEqual([]);
  expect(dialog()?.textContent).toContain("Transfer ownership of Alpha to Carol?");
  expect(dialog()?.textContent).toContain("carol@ucsd.edu");
  expect(dialog()?.textContent).toContain("You'll become a member");
  expect(dialog()?.textContent).toContain("only an owner can make you an owner again");
  await expect.poll(() => document.activeElement?.textContent).toBe("Cancel");

  mocks.reply = () => ({
    ...teamResult(4, [
      member("Alice", "a", "member"),
      member("Bob", "b", "owner"),
      member("Carol", "c", "owner"),
    ]),
  });
  await press(buttonNamed("Transfer ownership"));
  expect(mocks.calls).toEqual([
    { action: "transfer-ownership", teamId: TEAM_ID, identityId: id("c"), revision: 3 },
  ]);
  await expect.poll(dialog).toBeNull();
});

it("asks the only owner to transfer ownership before leaving", async () => {
  setup();
  mocks.reply = () =>
    teamResult(3, [member("Alice", "a", "owner"), member("Carol", "c", "member")]);
  await using _screen = await renderWorkspace();
  await tab("Settings");
  const leave = byLabel("Leave team Alpha") as HTMLButtonElement;
  expect(leave.disabled).toBe(true);
  expect(leave.closest("li")?.textContent).toContain(
    "Transfer ownership to another member before you leave, or archive the team.",
  );
});

it("cancels an invitation only after confirmation", async () => {
  setup();
  await using _screen = await renderWorkspace();
  await tab("People");
  await press(byLabel("Cancel invitation for dan@ucsd.edu"));
  expect(dialog()?.textContent).toContain("Cancel the invitation for dan@ucsd.edu?");
  await press(buttonNamed("Keep invitation"));
  await expect.poll(dialog).toBeNull();
  expect(mocks.calls).toEqual([]);

  await press(byLabel("Cancel invitation for dan@ucsd.edu"));
  await press(buttonNamed("Cancel invitation"));
  expect(mocks.calls).toEqual([
    { action: "cancel-invite", teamId: TEAM_ID, invitationId: INVITE_ID, revision: 3 },
  ]);
});

it("offers a message to someone just invited, addressed by their Microsoft name", async () => {
  setup();
  mocks.invitee = {
    email: "dan@ucsd.edu",
    status: "found",
    displayName: "Dan",
    userPrincipalName: "dsmith@ucsd.edu",
    mail: "dan@ucsd.edu",
  };
  await using _screen = await renderWorkspace();
  await tab("People");
  await press(pageButton("Invite").first().element() as HTMLElement);
  await page.getByRole("textbox", { name: "Invite a UCSD account" }).fill("dan@ucsd.edu");
  await press(pageButton("Check address").element() as HTMLElement);
  expect(page.getByRole("link", { name: "Email" }).query()).toBeNull();
  await press(pageButton("Create invitation").element() as HTMLElement);
  const link = (name: string) =>
    new URL(page.getByRole("link", { name }).element().getAttribute("href")!);
  await expect.element(page.getByRole("link", { name: "Email" })).toBeInTheDocument();
  expect(link("Email").pathname).toBe("dan@ucsd.edu");
  expect(page.getByRole("link", { name: "Email" }).element().getAttribute("target")).toBe("_blank");
  const teams = link("Message in Microsoft Teams");
  expect(teams.searchParams.get("users")).toBe("dsmith@ucsd.edu");
  expect(teams.searchParams.get("message")).toContain("invited you to Alpha,");
});

it("closes a review when the team changes underneath it, so it can't be confirmed", async () => {
  setup();
  await using _screen = await renderWorkspace();
  await tab("People");
  await more("Carol", "Remove from team");
  expect(dialog()).not.toBeNull();
  // Another owner's change arrives through a refresh while the review is open.
  mocks.reply = () => teamResult(4);
  await press(byLabel("Refresh team"));
  await expect.poll(dialog).toBeNull();
  expect(mocks.calls).toEqual([{ action: "get", teamId: TEAM_ID }]);
});

it("clears the review when access is refused", async () => {
  setup();
  await using _screen = await renderWorkspace();
  await tab("People");
  await more("Bob", "Remove from team");
  mocks.reply = () =>
    new TeamsError({ code: "forbidden", message: "Only team owners can do this." });
  await press(buttonNamed("Remove member"));
  await expect.poll(dialog).toBeNull();
  expect(document.querySelector('[role="tab"]')).toBeNull();
  expect(container.querySelector('[role="alert"]')?.textContent).toContain(
    "Only team owners can do this.",
  );
});

const heldTeam = {
  id: "77777777-8888-4999-8aaa-bbbbbbbbbbbb",
  reference: "TEAM-HELD",
  name: "Held",
  role: "owner" as const,
  canManage: true,
  state: "needs-attention" as const,
  revision: 7,
};
const openHeld = () => press(byText(page.getByRole("navigation"), "Stuck teams"));

it("never asks for stuck teams unless the account is an administrator", async () => {
  setup();
  await using _screen = await renderWorkspace();
  expect(container.textContent).not.toContain("Stuck teams");
  expect(mocks.calls).toEqual([]);
});

it("offers Stuck teams to an administrator once there are some", async () => {
  setup();
  mocks.reply = (command) =>
    command.action === "admin-list"
      ? { ...teamResult(3), teams: [], team: null }
      : { ...teamResult(3), administrator: true };
  await using _screen = await mount(
    <TeamWorkspace environmentId={EnvironmentId.make("env")} profile={profile} />,
  );
  expect(mocks.calls).toEqual([{ action: "list" }, { action: "admin-list" }]);
  expect(container.textContent).toContain("Join with code");
  expect(container.textContent).not.toContain("Stuck teams");

  mocks.reply = (command) =>
    command.action === "admin-list"
      ? { ...teamResult(3), teams: [heldTeam], team: null }
      : { ...teamResult(3), administrator: true };
  await press(byLabel("Refresh team"));
  await openHeld();
  expect(pageText()).toContain("TEAM-HELD · Needs attention");
});

it("lists an administrator's own team that got stuck after the list was loaded", async () => {
  setup();
  let teams: TeamsResult["teams"] = [];
  const own = { ...teamResult(3), administrator: true, teams: [heldTeam], team: null };
  mocks.reply = (command) => (command.action === "admin-list" ? { ...own, teams } : own);
  await using _screen = await mount(
    <TeamWorkspace environmentId={EnvironmentId.make("env")} profile={profile} />,
  );
  teams = [heldTeam];
  await openHeld();
  await expect.element(page.getByRole("button", { name: "Check Held again" })).toBeVisible();
});

it("rechecks a held team only after confirmation, at its listed revision", async () => {
  setup();
  mocks.reply = (command) =>
    command.action === "admin-list"
      ? { ...teamResult(3), teams: [heldTeam], team: null }
      : { ...teamResult(3), administrator: true };
  await using _screen = await mount(
    <TeamWorkspace environmentId={EnvironmentId.make("env")} profile={profile} />,
  );
  expect(mocks.calls).toEqual([{ action: "list" }, { action: "admin-list" }]);
  mocks.calls = [];
  await openHeld();
  expect(pageText()).toContain("TEAM-HELD · Needs attention");

  await press(byLabel("Check Held again"));
  expect(mocks.calls).toEqual([]);
  expect(dialog()?.textContent).toContain("Check Held again?");
  expect(dialog()?.textContent).toContain("isn’t applied");
  await press(buttonNamed("Cancel"));
  await expect.poll(dialog).toBeNull();
  expect(mocks.calls).toEqual([]);

  await openHeld();
  await press(byLabel("Check Held again"));
  await press(buttonNamed("Check again"));
  // The list reloads once the team is ready.
  expect(mocks.calls).toEqual([
    { action: "recheck", teamId: heldTeam.id, revision: 7 },
    { action: "admin-list" },
  ]);
  await expect.poll(dialog).toBeNull();
});

it("offers a refresh, not a second check, when a recheck isn't confirmed", async () => {
  setup();
  mocks.reply = (command) =>
    command.action === "admin-list"
      ? { ...teamResult(3), teams: [heldTeam], team: null }
      : command.action === "recheck"
        ? new TeamsError({ code: "unavailable", message: "Teams did not confirm this change." })
        : { ...teamResult(3), administrator: true };
  await using _screen = await mount(
    <TeamWorkspace environmentId={EnvironmentId.make("env")} profile={profile} />,
  );
  mocks.calls = [];
  await openHeld();
  await press(byLabel("Check Held again"));
  await press(buttonNamed("Check again"));
  expect(dialog()?.textContent).toContain("Teams did not confirm this change.");
  expect(buttonNamed("Check again")).toBeUndefined();
  await press(buttonNamed("Refresh team"));
  await expect.poll(dialog).toBeNull();
  expect(mocks.calls).toEqual([
    { action: "recheck", teamId: heldTeam.id, revision: 7 },
    { action: "admin-list" },
    { action: "get", teamId: heldTeam.id },
  ]);
});

it("archives only after a confirmation naming the team, then offers only removal from your list", async () => {
  setup();
  await using _screen = await renderWorkspace();
  await tab("Settings");
  await press(byLabel("Archive team Alpha"));
  expect(mocks.calls).toEqual([]);
  expect(dialog()?.textContent).toContain("Archive Alpha?");
  expect(dialog()?.textContent).toContain("can't be undone in Harness");
  await expect.poll(() => document.activeElement?.textContent).toBe("Cancel");

  const archived = (revision: number): TeamsResult => {
    const result = teamResult(revision);
    return {
      ...result,
      teams: result.teams.map((entry) => ({ ...entry, state: "archived" })),
      team: { ...result.team!, state: "archived", invitations: [] },
    };
  };
  mocks.reply = () => archived(4);
  await press(buttonNamed("Archive team"));
  expect(mocks.calls).toEqual([{ action: "archive", teamId: TEAM_ID, revision: 3 }]);
  await expect.poll(dialog).toBeNull();
  expect(container.textContent).toContain("This team is archived.");
  // The server deleted its local copy with the team, so the page asks what is left.
  expect(mocks.copyCommands).toEqual([{ action: "mirror-list" }]);
  // Nothing about the team can be managed any more, and there is no second archive.
  expect(document.querySelector('[role="tab"]')).toBeNull();

  mocks.calls = [];
  mocks.reply = () => ({ ...archived(5), teams: [], team: null });
  await press(pageButton("Remove from your list").element() as HTMLElement);
  expect(mocks.calls).toEqual([{ action: "leave", teamId: TEAM_ID, revision: 4 }]);
  expect(container.textContent).not.toContain("This team is archived.");
});

it("looks at the local copies again when a refresh finds this account was removed", async () => {
  setup();
  await using _screen = await renderWorkspace();
  const removed = new TeamsError({ code: "not_found", message: "Not available." });
  mocks.removed = removed;
  mocks.reply = () => removed;
  await press(byLabel("Refresh team"));
  expect(mocks.calls).toEqual([{ action: "get", teamId: TEAM_ID }]);
  await expect.poll(() => mocks.copyCommands).toEqual([{ action: "mirror-list" }]);
});

it("shows a reader recorded before owners and members as read-only and offers only member or owner", async () => {
  setup();
  mocks.reply = () =>
    teamResult(3, [member("Alice", "a", "owner"), member("Carol", "c", "reader")]);
  await using _screen = await renderWorkspace();
  await tab("People");
  expect(byLabel("Role for Carol").textContent).toBe("Reader (read-only)");
  await page.getByRole("combobox", { name: "Role for Carol" }).click();
  await expect
    .element(page.getByRole("option", { name: "Reader (read-only)" }))
    .toHaveAttribute("aria-disabled", "true");
  for (const name of ["Member", "Owner"])
    await expect
      .element(page.getByRole("option", { name, exact: true }))
      .not.toHaveAttribute("aria-disabled", "true");
});

it("keeps the page and each open team in step with the team chosen from the list", async () => {
  setup();
  const beta = { ...teamResult(3).teams[0]!, id: INVITE_ID, name: "Beta" };
  const both = (team: TeamsResult["team"]): TeamsResult => ({
    ...teamResult(3),
    teams: [...teamResult(3).teams, beta],
    team,
  });
  mocks.reply = () => both(teamResult(3).team);
  await using _screen = await renderWorkspace();
  let finish: (value: TeamsResult) => void = () => {};
  mocks.reply = () => new Promise((resolve) => (finish = resolve));
  const row = () => byText(page.getByRole("navigation"), "Beta");
  await press(row());
  // The choice shows at once, and never another team's work under its name.
  expect(row().closest("button")?.getAttribute("aria-current")).toBe("true");
  expect(container.textContent).toContain("Opening…");
  expect(document.querySelector('[role="tab"]')).toBeNull();
  await press(row());
  expect(mocks.calls).toEqual([{ action: "get", teamId: INVITE_ID }]);
  await act(async () => finish(both({ ...teamResult(3).team!, ...beta })));
  await expect.element(page.getByRole("heading", { name: "Beta" })).toBeVisible();
});

it("stops saying it is opening the team's files once reading them has failed", async () => {
  setup();
  let fail: (error: TeamsError) => void = () => {};
  mocks.listing = new Promise((resolve) => (fail = resolve));
  await using _screen = await renderWorkspace();
  const opening = page.getByText("Opening the team’s files…");
  await expect.element(opening).toBeVisible();
  await act(async () => fail(new TeamsError({ code: "unavailable", message: "Timed out." })));
  await expect.element(page.getByRole("alert")).toMatchTextContent("Timed out.");
  await expect.element(opening).not.toBeInTheDocument();
});

it("says whether Teams is missing from the release or turned off on the environment", async () => {
  setup();
  mocks.teamsEnabled = false;
  const environmentId = EnvironmentId.make("env");
  const release = (teams?: boolean) =>
    new Map([[environmentId as string, { environment: { capabilities: { teams } } }]]);
  try {
    mocks.serverConfigs = release();
    const stable = await renderComponent(
      <TeamAccount environmentId={environmentId} linkProjectId={null} />,
    );
    expect(stable.container.textContent).toContain("It is available in Nightly.");
    await stable.unmount();
    mocks.serverConfigs = release(true);
    const nightly = await renderComponent(
      <TeamAccount environmentId={environmentId} linkProjectId={null} />,
    );
    expect(nightly.container.textContent).toContain("Teams is turned off on this environment");
  } finally {
    mocks.teamsEnabled = true;
  }
});

it("reports a missing permission only once the connection's grant is known", async () => {
  setup();
  const environmentId = EnvironmentId.make("env");
  mocks.serverConfigs = new Map([
    [environmentId as string, { environment: { capabilities: { teams: true } } }],
  ]);
  try {
    mocks.permission = "pending";
    const screen = await renderComponent(
      <TeamAccount environmentId={environmentId} linkProjectId={null} />,
    );
    expect(screen.container.textContent).toBe("");
    mocks.permission = "refused";
    await screen.rerender(<TeamAccount environmentId={environmentId} linkProjectId={null} />);
    expect(screen.container.textContent).toContain("does not have permission to use Teams");
  } finally {
    mocks.permission = "allowed";
  }
});
