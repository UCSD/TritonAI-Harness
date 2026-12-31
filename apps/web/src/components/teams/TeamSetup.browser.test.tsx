import {
  EnvironmentId,
  ProjectId,
  TeamsError,
  type TeamProjectCommand,
  type TeamStorageCommand,
  type TeamStorageStatus,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { act, render } from "../../../test/render";

const mocks = vi.hoisted(() => ({
  calls: [] as Array<TeamProjectCommand | TeamStorageCommand | { name: string }>,
  linked: [] as string[],
  bindFails: false,
  storage: "connected" as "connected" | "disconnected",
}));
const failure = (message: string) => ({
  _tag: "Failure",
  cause: Cause.fail(new TeamsError({ code: "unavailable", message })),
});
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand:
    (tag: string) =>
    async ({ input }: { input: TeamProjectCommand | TeamStorageCommand | { name: string } }) => {
      mocks.calls.push(input);
      if (tag === "create-new")
        return { _tag: "Success", value: { projectId: "made", workspaceRoot: "/made" } };
      if (tag === "storage") return { _tag: "Success", value: storageStatus() };
      if ("action" in input && input.action === "bind") {
        if (mocks.bindFails) return failure("Teams did not answer.");
        mocks.linked.push(input.projectId);
      }
      if ("action" in input && input.action === "unbind")
        mocks.linked = mocks.linked.filter((projectId) => projectId !== input.projectId);
      return {
        _tag: "Success",
        value: {
          projects: mocks.linked.map((projectId) => ({
            projectId,
            projectTitle: projectId === "made" ? "Alpha" : "Grant reports",
            teamId: team.id,
            teamName: "Alpha",
            sharingSince: "2026-10-01",
          })),
          storage: null,
        },
      };
    },
}));
vi.mock("../../state/server", () => ({
  serverEnvironment: { teamProjects: "projects", teamStorage: "storage" },
}));
vi.mock("../../state/projects", () => ({ projectEnvironment: { createNew: "create-new" } }));
vi.mock("../../state/entities", () => ({
  useProjects: () => [
    { id: "mine", environmentId: "env", title: "Grant reports" },
    { id: "made", environmentId: "env", title: "Alpha" },
  ],
}));
vi.mock("../../hooks/useHandleNewThread", () => ({ useNewThreadHandler: () => vi.fn() }));
vi.mock("./TeamDocuments", () => ({ TeamDocuments: () => null }));

import { ReadyTeam } from "./TeamSetup";

const team = {
  id: "11111111-2222-4333-8444-555555555555",
  reference: "TEAM-ALPHA",
  name: "Alpha",
  role: "owner" as const,
  canManage: true,
  state: "ready" as const,
  revision: 1,
  members: [],
  invitations: [],
  storage: null,
};
const storageStatus = (): TeamStorageStatus => ({
  status: mocks.storage,
  account: null,
  flowId: null,
  userCode: null,
  verificationUri: null,
  expiresAt: null,
  retryAfterSeconds: null,
  document: null,
  files: [],
});

function setup(overrides: Partial<Omit<typeof mocks, "calls">> = {}) {
  Object.assign(mocks, {
    calls: [],
    linked: [],
    bindFails: false,
    storage: "connected",
    ...overrides,
  });
}

function Team({
  opened,
  linkProjectId = null,
}: {
  opened: boolean;
  linkProjectId?: string | null;
}) {
  const [settingUp, setSettingUp] = useState(opened);
  return (
    <ReadyTeam
      environmentId={EnvironmentId.make("env")}
      team={team}
      linkProjectId={linkProjectId === null ? null : ProjectId.make(linkProjectId)}
      settingUp={settingUp}
      onSettingUpChange={setSettingUp}
      onAccessChange={() => {}}
      inviteForm={null}
      error={null}
    />
  );
}
/** Test pages have no styles, so the dialog's backdrop covers its buttons for a real pointer. */
const press = (locator: { element: () => Element }) =>
  act(async () => (locator.element() as HTMLElement).click());
const made = () => mocks.calls.filter((call) => "name" in call);
const bound = () => mocks.calls.filter((call) => "action" in call && call.action === "bind");

it("makes and links one project for a new team, and links that same one after a failed link", async () => {
  setup({ bindFails: true });
  await using _screen = await render(<Team opened />);
  const retry = page.getByRole("dialog").getByRole("button", { name: "Try again" });
  await expect.element(retry).toBeVisible();
  mocks.bindFails = false;
  await press(retry);
  await expect.element(page.getByRole("heading", { name: "Alpha is ready" })).toBeVisible();
  expect(made()).toEqual([{ name: "Alpha" }]);
  expect(bound()).toEqual([
    { action: "bind", teamId: team.id, projectId: "made" },
    { action: "bind", teamId: team.id, projectId: "made" },
  ]);
});

it("shares nothing on its own when the team already has a project or one was chosen to link", async () => {
  setup({ linked: ["mine"] });
  await using linked = await render(<Team opened />);
  await expect.element(page.getByRole("heading", { name: "Alpha is ready" })).toBeVisible();
  expect([...made(), ...bound()]).toEqual([]);
  await linked.unmount();
  setup();
  await using _chosen = await render(<Team opened linkProjectId="mine" />);
  const link = page
    .getByRole("dialog")
    .getByRole("button", { name: "Link and share new summaries" });
  await expect.element(link).toBeVisible();
  expect([...made(), ...bound()]).toEqual([]);
  await press(link);
  await expect.element(page.getByRole("heading", { name: "Alpha is ready" })).toBeVisible();
  expect(made()).toEqual([]);
  expect(bound()).toEqual([{ action: "bind", teamId: team.id, projectId: "mine" }]);
});

it("offers the chosen project again after its link fails, instead of making another", async () => {
  setup({ bindFails: true });
  await using _screen = await render(<Team opened linkProjectId="mine" />);
  const dialog = page.getByRole("dialog");
  const link = dialog.getByRole("button", { name: "Link and share new summaries" });
  await press(link);
  await expect.element(dialog.getByRole("alert")).toHaveTextContent("Teams did not answer.");
  mocks.bindFails = false;
  await press(link);
  await expect.element(page.getByRole("heading", { name: "Alpha is ready" })).toBeVisible();
  expect(made()).toEqual([]);
  expect(mocks.linked).toEqual(["mine"]);
});

it("makes a new project rather than relink one that was unlinked", async () => {
  setup({ bindFails: true });
  await using screen = await render(<Team opened />);
  await expect
    .element(page.getByRole("dialog").getByRole("button", { name: "Try again" }))
    .toBeVisible();
  await press(page.getByRole("dialog").getByRole("button", { name: "Finish later" }));
  mocks.bindFails = false;
  await press(screen.getByRole("button", { name: "Link a project you have" }));
  await screen.getByRole("combobox", { name: "Harness project to link" }).selectOptions("made");
  await press(screen.getByRole("checkbox"));
  await press(screen.getByRole("button", { name: "Link and share new summaries" }));
  await press(screen.getByRole("button", { name: "Unlink" }));
  await press(screen.getByRole("button", { name: "Confirm unlink" }));
  expect(made()).toHaveLength(1);
  await press(screen.getByRole("button", { name: "Make a team project" }));
  await expect.element(screen.getByRole("button", { name: "New thread in Alpha" })).toBeVisible();
  expect(made()).toHaveLength(2);
});

it("keeps offering setup on the team's page until Microsoft is connected", async () => {
  setup({ storage: "disconnected" });
  await using screen = await render(<Team opened={false} />);
  await expect.element(screen.getByText("Finish setting up Alpha")).toBeVisible();
  // Opening a team only shows what is left; its project waits for someone to set it up.
  expect(made()).toEqual([]);
  await press(screen.getByRole("button", { name: "Finish setup" }));
  await expect.element(page.getByRole("heading", { name: "Set up Alpha" })).toBeVisible();
  mocks.storage = "connected";
  await press(page.getByRole("dialog").getByRole("button", { name: "Connect Microsoft" }));
  await expect.element(page.getByRole("heading", { name: "Alpha is ready" })).toBeVisible();
  await press(page.getByRole("dialog").getByRole("button", { name: "Done" }));
  await expect.element(screen.getByText("Finish setting up Alpha")).not.toBeInTheDocument();
  await expect.element(page.getByRole("heading", { name: "Shared storage" })).toBeVisible();
});
