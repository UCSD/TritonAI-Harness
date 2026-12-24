import { EnvironmentId, type TeamMemoryMirror } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { act, fakeTimers, render } from "../../../test/render";

const mocks = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock("./TeamProjects", () => ({
  useTeamProjectRequest: () => ({ run: mocks.run, busy: false, error: null }),
}));

import { TeamMemoryCopyList, useTeamMemoryCopies } from "./TeamMemoryCopies";

const mirror: TeamMemoryMirror = {
  teamId: "11111111-2222-4333-8444-555555555555",
  teamName: "Alpha",
  folder: "teams/alpha-1a2b3c",
  state: "mirrored",
  lastSyncedAt: null,
  message: null,
};

function Copies() {
  return <TeamMemoryCopyList copies={useTeamMemoryCopies(EnvironmentId.make("env"))} />;
}

it("notices the first copy arriving, then stops looking", async () => {
  using _timers = fakeTimers();
  let lastSyncedAt: string | null = null;
  mocks.run.mockImplementation(async () => ({ mirrors: [{ ...mirror, lastSyncedAt }] }));
  await using screen = await render(<Copies />, { router: false });
  await act(() => vi.advanceTimersByTimeAsync(0));
  expect(screen.container.textContent).toContain("Waiting for the first copy.");
  lastSyncedAt = "2026-12-24T22:00:00.000Z";
  await act(() => vi.advanceTimersByTimeAsync(10_000));
  expect(screen.container.textContent).toContain("Updated ");
  const calls = mocks.run.mock.calls.length;
  await act(() => vi.advanceTimersByTimeAsync(60_000));
  expect(mocks.run).toHaveBeenCalledTimes(calls);
});
