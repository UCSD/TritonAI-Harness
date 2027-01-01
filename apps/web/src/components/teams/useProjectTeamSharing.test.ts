import { ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  draftTeamSharingNotice,
  followsUnsharedThread,
  threadTeamSharingNotice,
} from "./useProjectTeamSharing";

const sharing = {
  teamId: "11111111-2222-4333-8444-555555555555",
  teamName: "Alpha",
  state: "sharing" as const,
  message: null,
  lastPublishedAt: null,
};

describe("followsUnsharedThread", () => {
  const thread = (
    parent: string | null,
    kind: "fork" | "subagent" | "side" | null,
    off = false,
  ) => ({
    lineage: {
      rootThreadId: ThreadId.make("main"),
      parentThreadId: parent === null ? null : ThreadId.make(parent),
      relationshipToParent: kind === "subagent" ? ("subagent" as const) : kind && ("fork" as const),
      ...(kind === "side" ? { sideChat: true } : {}),
    },
    teamSharingOffAt: off ? "2026-12-29T00:00:00.000Z" : null,
  });
  const follows = (threads: Record<string, ReturnType<typeof thread>>, id: string) =>
    followsUnsharedThread(threads[id]!, (threadId) => threads[threadId] ?? null);

  it("covers a task inside a side chat, but not a fork or the thread itself", () => {
    const threads = {
      main: thread(null, null, true),
      side: thread("main", "side"),
      task: thread("side", "subagent"),
      fork: thread("main", "fork"),
      forkTask: thread("fork", "subagent"),
    };
    expect(follows(threads, "side")).toBe(true);
    expect(follows(threads, "task")).toBe(true);
    expect(follows(threads, "main")).toBe(false);
    expect(follows(threads, "fork")).toBe(false);
    expect(follows(threads, "forkTask")).toBe(false);
    expect(follows({ ...threads, main: thread(null, null) }, "task")).toBe(false);
  });
});

describe("draftTeamSharingNotice", () => {
  it("says a new thread will be shared before its first message, unless Teams is off", () => {
    expect(draftTeamSharingNotice(sharing)).toMatchObject({ title: "Will be shared with Alpha" });
    expect(draftTeamSharingNotice(sharing, false)).toBeNull();
  });

  it("says sharing is waiting, and why, instead of promising it", () => {
    const message = "Connect Microsoft in Teams to share your work.";
    expect(draftTeamSharingNotice({ ...sharing, state: "held", message })).toMatchObject({
      variant: "warning",
      title: "Sharing with Alpha is waiting",
      description: message,
    });
  });
});

describe("threadTeamSharingNotice", () => {
  it("shows paused sharing while Teams is off and keeps the privacy opt-out available", () => {
    expect(threadTeamSharingNotice(sharing, true, false)).toMatchObject({
      variant: "info",
      title: "Sharing with Alpha is paused",
      action: "Don't share this thread",
    });
    expect(
      threadTeamSharingNotice({ ...sharing, state: "held" }, true, false).description,
    ).toContain("Previously shared summaries remain available");
  });

  it("does not offer to resume an opted-out thread until Teams is enabled again", () => {
    expect(threadTeamSharingNotice(sharing, false, false)).toMatchObject({
      title: "Not shared with Alpha",
      action: null,
    });
    expect(threadTeamSharingNotice(sharing, false, false).description).toContain(
      "until Teams is back on",
    );
    expect(threadTeamSharingNotice(sharing, false, true).action).toBe("Share this thread");
  });

  it("says a thread in a team project is shared, and offers the way out", () => {
    expect(threadTeamSharingNotice(sharing, true)).toMatchObject({
      variant: "info",
      title: "Shared with Alpha",
      action: "Don't share this thread",
    });
  });

  it("says a thread chosen as Don't share stays out, and offers the way back", () => {
    expect(threadTeamSharingNotice(sharing, false)).toMatchObject({
      title: "Not shared with Alpha",
      action: "Share this thread",
    });
    // A held team doesn't change what an opted-out thread says.
    expect(threadTeamSharingNotice({ ...sharing, state: "held" }, false)).toMatchObject({
      title: "Not shared with Alpha",
    });
  });

  it("warns with the reason when sharing is waiting", () => {
    expect(
      threadTeamSharingNotice(
        { ...sharing, state: "held", message: "Memory is off, so your work isn't summarized." },
        true,
      ),
    ).toMatchObject({
      variant: "warning",
      description: "Memory is off, so your work isn't summarized.",
      action: "Don't share this thread",
    });
  });
});
