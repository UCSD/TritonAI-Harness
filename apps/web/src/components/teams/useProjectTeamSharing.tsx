import { useAtomValue } from "@effect/atom-react";
import {
  isListedThreadLineage,
  type EnvironmentId,
  type ProjectId,
  type ScopedThreadRef,
  type TeamProjectSharing,
  type ThreadId,
} from "@t3tools/contracts";
import {
  parseScopedThreadKey,
  scopedThreadKey,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { Atom } from "effect/reactivity";
import { useEffect, useState } from "react";
import { readEnvironmentSupportsTeamSharing } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { environmentThreadShells, threadEnvironment } from "../../state/threads";
import { useAtomCommand } from "../../state/use-atom-command";
import { onUcsdAccountChanged } from "../../hooks/ucsdAccountEvents";
import { notifyTeamProjectsChanged } from "./useTeamProjects";

/**
 * Whether work in a project reaches its linked team's daily memory, as the server sees it now:
 * null when the project isn't linked to a team, or the campus account can't open it. Read again
 * when the project changes, after each message is sent, and when the campus account changes.
 */
export function useProjectTeamSharing(
  environmentId: EnvironmentId | null,
  projectId: ProjectId | null,
  sentMessages: number,
  teamsEnabled = true,
): TeamProjectSharing | null {
  const request = useAtomCommand(serverEnvironment.teamProjects, { reportFailure: false });
  const [accountChanges, setAccountChanges] = useState(0);
  const [state, setState] = useState<{ key: string; value: TeamProjectSharing | null } | null>(
    null,
  );
  const key = environmentId && projectId ? `${environmentId}:${projectId}:${accountChanges}` : null;
  const refresh = key === null ? null : `${key}\n${sentMessages}\n${teamsEnabled}`;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Subscribe to campus account changes, which invalidate the sharing answer.
  useEffect(
    () =>
      onUcsdAccountChanged(environmentId, () => {
        setState(null);
        setAccountChanges((count) => count + 1);
      }),
    [environmentId],
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Read the project's sharing state from the server again after each sent message or account change.
  useEffect(() => {
    if (!environmentId || !projectId || key === null || refresh === null) return;
    if (!readEnvironmentSupportsTeamSharing(environmentId)) return;
    let current = true;
    void request({ environmentId, input: { action: "sharing-status", projectId } }).then(
      (result) => {
        if (!current) return;
        const answer = (teamName: string | null) =>
          notifyTeamProjectsChanged({ environmentId, project: { id: projectId, teamName } });
        if (result._tag === "Success") {
          answer(result.value.sharing?.teamName ?? null);
          return setState({ key, value: result.value.sharing ?? null });
        }
        const cause = squashAtomCommandFailure(result) as { code?: unknown; message?: unknown };
        // Only a definite answer (unlinked, no access, signed out) clears what is known. A check
        // that failed for this account and project keeps the team, marked as waiting, so the
        // thread can still be kept out of it.
        const settled =
          cause.code === "not_found" ||
          cause.code === "forbidden" ||
          cause.code === "sign_in_required";
        if (settled) answer(null);
        setState((previous) =>
          !settled && previous?.key === key && previous.value
            ? {
                key,
                value: {
                  ...previous.value,
                  state: "held",
                  message:
                    typeof cause.message === "string"
                      ? cause.message
                      : "Harness couldn't check sharing with your team. It will try again.",
                },
              }
            : { key, value: null },
        );
      },
    );
    return () => {
      current = false;
    };
  }, [environmentId, projectId, key, refresh, request]);
  return state?.key === key ? state.value : null;
}

/** Turns a thread's team sharing off (Don't share this thread) or back on. */
export function useSetThreadTeamSharing() {
  const mutate = useAtomCommand(threadEnvironment.setTeamSharing, { reportFailure: true });
  return (environmentId: EnvironmentId, threadId: ThreadId, shared: boolean) => {
    // Version skew: an older server doesn't understand the command, so it isn't sent.
    if (!readEnvironmentSupportsTeamSharing(environmentId)) return;
    void mutate({ environmentId, input: { threadId, shared } });
  };
}

/** What the composer says before a new thread's first message, or null when nothing would be shared. */
export function draftTeamSharingNotice(sharing: TeamProjectSharing, teamsEnabled = true) {
  if (!teamsEnabled) return null;
  if (sharing.state === "held")
    return {
      variant: "warning" as const,
      title: `Sharing with ${sharing.teamName} is waiting`,
      description:
        sharing.message ?? "Your work here will be added to the team's memory once it can be.",
      action: null,
    };
  return {
    variant: "info" as const,
    title: `Will be shared with ${sharing.teamName}`,
    description:
      "Once you send a message, a summary of this thread's work is added to the team's daily memory, which every member can read. To keep it out, choose Don't share this thread after you send.",
    action: null,
  };
}

type SharingLineage = Pick<EnvironmentThreadShell, "lineage" | "teamSharingOffAt">;

/** Whether a side chat or subagent sits under a thread kept out, however deep; see teamSharingOf. */
export function followsUnsharedThread(
  thread: SharingLineage | null,
  threadOf: (threadId: ThreadId) => SharingLineage | null,
) {
  const seen = new Set<ThreadId>();
  for (let current = thread; current && !isListedThreadLineage(current.lineage);) {
    const parentId = current.lineage.parentThreadId;
    if (parentId === null || seen.has(parentId)) return false;
    seen.add(parentId);
    current = threadOf(parentId);
    if (current?.teamSharingOffAt != null) return true;
  }
  return false;
}
const followsUnsharedThreadAtom = Atom.family((key: string) => {
  const ref = parseScopedThreadKey(key);
  return Atom.make((get) => {
    if (ref === null) return false;
    const threadOf = (threadId: ThreadId) =>
      get(
        environmentThreadShells.quietThreadShellAtom(scopeThreadRef(ref.environmentId, threadId)),
      );
    return followsUnsharedThread(threadOf(ref.threadId), threadOf);
  });
});
export const useFollowsUnsharedThread = (ref: ScopedThreadRef | null) =>
  useAtomValue(followsUnsharedThreadAtom(ref === null ? "" : scopedThreadKey(ref)));

/** What the composer says in a side chat or subagent of a thread kept out, which it follows. */
export const parentNotSharedNotice = (sharing: TeamProjectSharing) => ({
  variant: "info" as const,
  title: `Not shared with ${sharing.teamName}`,
  description: "This is part of a thread you chose not to share, so it stays out too.",
  action: null,
});

/** What the composer says about a thread in a team workspace. */
export function threadTeamSharingNotice(
  sharing: TeamProjectSharing,
  threadShared: boolean,
  teamsEnabled = true,
) {
  if (!threadShared)
    return {
      variant: "info" as const,
      title: `Not shared with ${sharing.teamName}`,
      description: teamsEnabled
        ? "You chose Don't share this thread, so its work stays out of the team's daily memory."
        : "You chose Don't share this thread, so its work stays out of the team's daily memory. Teams is turned off on this environment, so it can't be shared again until Teams is back on.",
      action: teamsEnabled ? "Share this thread" : null,
    };
  if (!teamsEnabled)
    return {
      variant: "info" as const,
      title: `Sharing with ${sharing.teamName} is paused`,
      description:
        "Teams is off on this environment, so background summaries are paused. Previously shared summaries remain available to team members. You can still choose Don't share this thread.",
      action: "Don't share this thread",
    };
  if (sharing.state === "held")
    return {
      variant: "warning" as const,
      title: `Sharing with ${sharing.teamName} is waiting`,
      description:
        sharing.message ?? "Your work here will be added to the team's memory once it can be.",
      action: "Don't share this thread",
    };
  return {
    variant: "info" as const,
    title: `Shared with ${sharing.teamName}`,
    description:
      "A summary of this thread's work is added to the team's daily memory, which every member can read.",
    action: "Don't share this thread",
  };
}
