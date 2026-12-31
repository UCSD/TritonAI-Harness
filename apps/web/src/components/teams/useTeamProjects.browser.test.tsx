import {
  EnvironmentId,
  ProjectId,
  TeamsError,
  type TeamProjectLink,
  type TeamProjectResult,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { act, render } from "../../../test/render";
import { expect, it, vi } from "vite-plus/test";

type Reply =
  | { _tag: "Success"; value: TeamProjectResult }
  | { _tag: "Failure"; cause: Cause.Cause<unknown> };
const mocks = vi.hoisted(() => ({
  requests: [] as { environmentId: string; reply: (reply: Reply) => void }[],
  enabled: [] as string[],
}));
vi.mock("../../state/use-atom-command", () => {
  const request = ({ environmentId }: { environmentId: string }) =>
    new Promise<Reply>((reply) => mocks.requests.push({ environmentId, reply }));
  return { useAtomCommand: () => request };
});
vi.mock("../../state/server", () => ({ serverEnvironment: { teamProjects: "teamProjects" } }));
vi.mock("./useTeamsEnabled", () => ({
  useTeamsEnabledEnvironments: () => new Set(mocks.enabled),
}));

import { emitUcsdAccountChanged } from "../../hooks/ucsdAccountEvents";
import { notifyTeamProjectsChanged, useTeamProjects } from "./useTeamProjects";

const laptop = EnvironmentId.make("laptop");
const remote = EnvironmentId.make("remote");
const projectId = ProjectId.make("project");
function Projects() {
  const projects = useTeamProjects([{ environmentId: laptop }, { environmentId: remote }]);
  return <p>{[...projects].map(([key, link]) => `${key}=${link.teamName}`).join(";")}</p>;
}
const linked = (...teamNames: string[]): Reply => ({
  _tag: "Success",
  value: {
    projects: teamNames.map((teamName): TeamProjectLink => ({
      projectId,
      projectTitle: "Reports",
      teamId: "11111111-2222-4333-8444-555555555555",
      teamName,
      linkedAt: "2026-12-30T00:00:00.000Z",
    })),
    storage: null,
  },
});
const failed = (code: "unavailable" | "sign_in_required"): Reply => ({
  _tag: "Failure",
  cause: Cause.fail(new TeamsError({ code, message: code })),
});
const answer = (index: number, reply: Reply) =>
  act(async () => mocks.requests[index]!.reply(reply));

function setup(...enabled: string[]) {
  mocks.requests.length = 0;
  mocks.enabled = enabled;
}

it("asks each environment with Teams once, and keeps what it knows when a check fails", async () => {
  setup("laptop");
  await using screen = await render(<Projects />, { router: false });
  const text = () => screen.container.textContent;
  expect(mocks.requests.map((request) => request.environmentId)).toEqual(["laptop"]);
  await answer(0, linked("Finance"));
  expect(text()).toBe("laptop:project=Finance");
  await act(async () => notifyTeamProjectsChanged({ environmentId: laptop }));
  await answer(1, failed("unavailable"));
  expect(text()).toBe("laptop:project=Finance");
  await act(async () => notifyTeamProjectsChanged({ environmentId: laptop }));
  await answer(2, failed("sign_in_required"));
  expect(text()).toBe("");
});

it("drops the last account's teams, and an answer that was on its way for them", async () => {
  setup("laptop");
  await using screen = await render(<Projects />, { router: false });
  await answer(0, linked("Finance"));
  await act(async () => notifyTeamProjectsChanged({ environmentId: laptop }));
  await act(async () => emitUcsdAccountChanged(laptop));
  expect(screen.container.textContent).toBe("");
  await answer(1, linked("Finance"));
  expect(screen.container.textContent).toBe("");
  await answer(2, linked("Grants"));
  expect(screen.container.textContent).toBe("laptop:project=Grants");
});

it("asks again only when a composer hears something else about a project", async () => {
  setup("laptop");
  await using screen = await render(<Projects />, { router: false });
  await answer(0, failed("unavailable"));
  const heard = (environmentId: EnvironmentId, teamName: string | null, readOnly?: true) =>
    act(async () =>
      notifyTeamProjectsChanged({
        environmentId,
        project: {
          id: projectId,
          team: teamName === null ? null : { teamName, ...(readOnly && { readOnly }) },
        },
      }),
    );
  await heard(laptop, null);
  await heard(remote, "Finance");
  expect(mocks.requests).toHaveLength(1);
  await heard(laptop, "Finance");
  await answer(1, linked("Finance"));
  expect(screen.container.textContent).toBe("laptop:project=Finance");
  await heard(laptop, "Finance");
  expect(mocks.requests).toHaveLength(2);
  // A role change keeps the team's name, but turns "Shares with" into "Not shared with" and back.
  await heard(laptop, "Finance", true);
  expect(mocks.requests).toHaveLength(3);
});

it("keeps no teams from before Teams was turned off, when the account may have changed", async () => {
  setup("laptop");
  await using screen = await render(<Projects />, { router: false });
  await answer(0, linked("Finance"));
  mocks.enabled = [];
  await screen.rerender(<Projects />);
  await act(async () => emitUcsdAccountChanged(laptop));
  mocks.enabled = ["laptop"];
  await screen.rerender(<Projects />);
  await answer(1, failed("unavailable"));
  expect(screen.container.textContent).toBe("");
});
