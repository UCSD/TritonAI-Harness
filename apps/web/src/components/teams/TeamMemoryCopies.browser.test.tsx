import { EnvironmentId, type TeamMemoryMirror } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { act, fakeTimers, render } from "../../../test/render";

const mocks = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock("./TeamProjects", () => ({
  useTeamProjectRequest: () => ({ run: mocks.run, busy: false, error: null }),
}));

import { LeftoverTeamCopies, TeamMemoryCopyRow, useTeamMemoryCopies } from "./TeamMemoryCopies";

const mirror: TeamMemoryMirror = {
  teamId: "11111111-2222-4333-8444-555555555555",
  teamName: "Alpha",
  folder: "teams/alpha-1a2b3c",
  state: "mirrored",
  lastSyncedAt: null,
  message: null,
};

function Copies() {
  const copies = useTeamMemoryCopies(EnvironmentId.make("env"));
  return (
    <ul>
      <TeamMemoryCopyRow copies={copies} teamId={mirror.teamId} />
    </ul>
  );
}

it("notices the first copy arriving, then stops looking", async () => {
  using _timers = fakeTimers();
  let lastSyncedAt: string | null = null;
  mocks.run.mockImplementation(async () => ({ mirrors: [{ ...mirror, lastSyncedAt }] }));
  await using screen = await render(<Copies />);
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect(screen.container.textContent).toContain("Checking for updates…");
  lastSyncedAt = "2026-12-24T22:00:00.000Z";
  await act(() => vi.advanceTimersByTimeAsync(10_000));
  expect(screen.container.textContent).toContain("Updated ");
  const calls = mocks.run.mock.calls.length;
  await act(() => vi.advanceTimersByTimeAsync(60_000));
  expect(mocks.run).toHaveBeenCalledTimes(calls);
});

it("says when a copy from a team that is gone couldn't be dismissed", async () => {
  const dismissed = vi.fn(async () => {});
  await using screen = await render(
    <LeftoverTeamCopies
      copies={{
        mirrors: [{ ...mirror, state: "detached", message: "The team was archived." }],
        busy: false,
        error: "Teams could not be reached.",
        apply: dismissed,
      }}
      readyTeamIds={new Set([mirror.teamId])}
    />,
  );
  await expect.element(page.getByRole("alert")).toMatchTextContent("could not be reached");
  await page.getByRole("button", { name: "Dismiss the copy of Alpha" }).click();
  expect(dismissed).toHaveBeenCalledWith({ action: "mirror-off", teamId: mirror.teamId });
  expect(screen.container.textContent).toContain("The team was archived.");
});

it("lists a copy of a team that can't be opened until it is stopped", async () => {
  const copies = { busy: false, error: null, apply: async () => {} };
  await using screen = await render(
    <LeftoverTeamCopies copies={{ ...copies, mirrors: [mirror] }} readyTeamIds={new Set()} />,
  );
  await expect.element(page.getByRole("button", { name: "Stop the copy of Alpha" })).toBeVisible();
  await screen.rerender(
    <LeftoverTeamCopies
      copies={{ ...copies, mirrors: [{ ...mirror, state: "off" }] }}
      readyTeamIds={new Set()}
    />,
  );
  expect(screen.container.textContent).toBe("");
});
