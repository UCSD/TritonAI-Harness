import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  isListedThreadLineage,
  type ProjectId,
  type TeamMemoryReference,
  type ThreadId,
} from "@t3tools/contracts";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts";
import { Link } from "@tanstack/react-router";
import { UsersIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { type ComposerThreadTarget, composerTargetKey } from "../../composerDraftStore";
import { useStableCallback } from "../../hooks/useStableCallback";
import { useQuietThreadShell } from "../../state/entities";
import type { ComposerBannerStackItem } from "../chat/ComposerBannerStack";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import {
  addDraftTeamMemory,
  clearDraftTeamReferenceText,
  removeDraftTeamMemory,
  useDraftTeamMemorySummary,
} from "./teamMemoryDrafts";
import {
  notifyTeamSkillsChanged,
  pendingTeamSkill,
  teamProjectSkillsNotice,
  teamSkillPendingNotice,
  type TeamSkillPending,
} from "./teamProjectSkills";
import { useTeamProjectRequest } from "./TeamProjects";
import { TeamSkillUpdateDialog } from "./TeamSkillReview";
import { ShareToTeamDialog, TeamContextDialog } from "./ThreadTeamDialogs";
import { onOpenThreadTeamDialog } from "./threadTeamDialogBus";
import {
  draftTeamSharingNotice,
  parentNotSharedNotice,
  threadTeamSharingNotice,
  useProjectTeamSharing,
  useSetThreadTeamSharing,
} from "./useProjectTeamSharing";
import { ManageTeamSkillsButton, useProjectTeamSkills } from "./useProjectTeamSkills";
import { useTeamsEnabled } from "./useTeamsEnabled";
import { useTeamsPermission } from "./useTeamsPermission";

/** The team notices, header actions, and dialogs of the thread one chat view shows. */
export function useThreadTeams(input: {
  readonly environmentId: EnvironmentId;
  readonly draftTarget: ComposerThreadTarget;
  readonly thread: EnvironmentThreadShell | undefined;
  readonly project: { readonly id: ProjectId; readonly title: string } | null;
  readonly isServerThread: boolean;
  /** Changes after each sent message, when the server's sharing and skills answers can change. */
  readonly sentUserMessages: number;
  readonly editingQueuedRun: boolean;
  readonly insertTextAtEnd: (text: string) => boolean;
}) {
  const {
    environmentId,
    draftTarget,
    thread,
    project,
    isServerThread,
    sentUserMessages,
    editingQueuedRun,
    insertTextAtEnd,
  } = input;
  const canUseTeams = useTeamsPermission(environmentId);
  const teamsEnabled = useTeamsEnabled(environmentId);
  // Bound to the thread it was opened from, so switching threads closes it and drops its draft.
  const [teamDialog, setTeamDialog] = useState<
    | { kind: "share"; threadId: ThreadId; text: string }
    | { kind: "skill"; threadId: ThreadId }
    | { kind: "skill-update"; threadId: ThreadId; pending: TeamSkillPending }
    | null
  >(null);
  const threadId = thread?.id ?? null;
  const dialogsAvailable = teamsEnabled && isServerThread && project !== null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the command palette opens this thread's team dialogs through a window event
  useEffect(
    () =>
      onOpenThreadTeamDialog((request) => {
        if (dialogsAvailable && request.threadId === threadId) setTeamDialog(request);
      }),
    [threadId, dialogsAvailable],
  );
  const draftTeamMemory = useDraftTeamMemorySummary(draftTarget);
  const projectTeamSkills = useProjectTeamSkills(
    canUseTeams ? (thread?.environmentId ?? null) : null,
    thread?.projectId ?? null,
    sentUserMessages,
    teamsEnabled,
  );
  const projectTeamSharing = useProjectTeamSharing(
    canUseTeams ? (thread?.environmentId ?? null) : null,
    thread?.projectId ?? null,
    sentUserMessages,
    teamsEnabled,
  );
  const setThreadTeamSharing = useSetThreadTeamSharing();
  const threadTeamShared = thread?.teamSharingOffAt == null;
  const parent = useQuietThreadShell(
    thread?.lineage.parentThreadId && !isListedThreadLineage(thread.lineage)
      ? scopeThreadRef(thread.environmentId, thread.lineage.parentThreadId)
      : null,
  );
  const parentNotShared = parent !== null && parent.teamSharingOffAt != null;
  // In a project linked to a team, say that this thread's work is or will be shared, and offer
  // the way out (or back in) once it exists.
  const teamSharingBannerItem = (() => {
    if (!projectTeamSharing || !thread) return null;
    const notice = parentNotShared
      ? parentNotSharedNotice(projectTeamSharing)
      : isServerThread
        ? threadTeamSharingNotice(projectTeamSharing, threadTeamShared, teamsEnabled)
        : draftTeamSharingNotice(projectTeamSharing, teamsEnabled);
    if (!notice) return null;
    return {
      id: `team-sharing:${thread.environmentId}:${thread.id}`,
      variant: notice.variant,
      compact: notice.variant === "info",
      icon: <UsersIcon />,
      title: notice.title,
      description: notice.description,
      actions: (
        <>
          {notice.action ? (
            <Button
              size="xs"
              variant="outline"
              onClick={() => {
                if (!threadTeamShared && !teamsEnabled) return;
                setThreadTeamSharing(thread.environmentId, thread.id, !threadTeamShared);
              }}
            >
              {notice.action}
            </Button>
          ) : null}
          {!teamsEnabled ? (
            <Button
              size="xs"
              variant="outline"
              render={
                <Link
                  to="/settings/labs"
                  search={{ machine: thread.environmentId }}
                  hash="experimental-teams"
                />
              }
            >
              Experimental settings
            </Button>
          ) : null}
        </>
      ),
    };
  })() as ComposerBannerStackItem | null;
  // A teammate's new scripts wait for the user, who can carry on with the version in use.
  const pendingSkill =
    teamsEnabled && !projectTeamSkills?.problem
      ? pendingTeamSkill(projectTeamSkills?.skills ?? [])
      : null;
  const pendingSkillBannerItem = (() => {
    if (!pendingSkill || !thread) return null;
    const notice = teamSkillPendingNotice(pendingSkill);
    return {
      id: `team-skill-update:${thread.environmentId}:${thread.projectId}:${pendingSkill.path}`,
      variant: notice.variant,
      compact: notice.variant === "info",
      icon: <UsersIcon />,
      title: notice.title,
      description: notice.description,
      actions: (
        <TeamSkillUpdateActions
          environmentId={thread.environmentId}
          projectId={thread.projectId}
          pending={pendingSkill}
          onReview={() =>
            setTeamDialog({ kind: "skill-update", threadId: thread.id, pending: pendingSkill })
          }
        />
      ),
    };
  })() as ComposerBannerStackItem | null;
  // Team skills turned on for this project are added by the server at send; say which, and
  // which are held back.
  const projectTeamSkillsBannerItem = (() => {
    if (!projectTeamSkills || !thread) return null;
    const notice = !teamsEnabled
      ? projectTeamSkills.problem || projectTeamSkills.skills.length > 0
        ? {
            variant: "info" as const,
            updated: false,
            title: "Team skills are paused",
            description:
              "Teams is off on this environment, so project team skills are not added to messages. Enable Teams in Experimental settings to use them again.",
          }
        : null
      : projectTeamSkills.problem
        ? {
            variant: "warning" as const,
            updated: false,
            title: "Team skills couldn’t be checked",
            description: projectTeamSkills.problem,
          }
        : teamProjectSkillsNotice(projectTeamSkills.teamName, projectTeamSkills.skills);
    if (!notice || (pendingSkill && notice.variant === "info" && !notice.updated)) return null;
    return {
      id: `team-project-skills:${thread.environmentId}:${thread.projectId}`,
      variant: notice.variant,
      compact: notice.variant === "info",
      icon: <UsersIcon />,
      title: notice.title,
      description: notice.description,
      actions: teamsEnabled ? (
        <ManageTeamSkillsButton environmentId={thread.environmentId} projectId={thread.projectId}>
          {notice.updated ? "See changes" : "Manage"}
        </ManageTeamSkillsButton>
      ) : (
        <Button
          size="xs"
          variant="outline"
          render={
            <Link
              to="/settings/labs"
              search={{ machine: thread.environmentId }}
              hash="experimental-teams"
            />
          }
        >
          Experimental settings
        </Button>
      ),
    };
  })() as ComposerBannerStackItem | null;
  // Team memory in an unsent draft stays visible with a way out until it is sent or removed.
  const teamMemoryBannerItem = (() => {
    if (!draftTeamMemory.teams) return null;
    return {
      id: `team-memory:${composerTargetKey(draftTarget)}`,
      variant: draftTeamMemory.problem || draftTeamMemory.unresolvedTeams ? "warning" : "info",
      icon: <UsersIcon />,
      title: draftTeamMemory.problem
        ? `${draftTeamMemory.label} in this draft can’t be sent`
        : draftTeamMemory.unresolvedTeams
          ? `Edited ${draftTeamMemory.label.toLowerCase()} from ${draftTeamMemory.unresolvedTeams}`
          : `${draftTeamMemory.label} from ${draftTeamMemory.teams}`,
      description:
        draftTeamMemory.problem ??
        (draftTeamMemory.inherited
          ? editingQueuedRun
            ? "This queued message keeps its original team access checks after editing. Restore team access to send it, or cancel the queued message and compose a new message without team context."
            : "This recovered message carries team references. Harness will recheck access before sending. Clear the message text to remove this context."
          : draftTeamMemory.unresolvedTeams
            ? "Harness can’t separate edited team text from the rest of this message. Your access is still checked when you send. Clear the message text to remove it, or restore its attributed block so Remove can separate it."
            : draftTeamMemory.label === "Team memory"
              ? "Your access is checked again when you send. Once sent, it stays in this conversation and can’t be taken back."
              : "Skill instructions apply to this message only and aren’t installed. Your access is checked again when you send. Once sent, they stay in this conversation and can’t be taken back."),
      actions:
        draftTeamMemory.inherited && editingQueuedRun ? null : (
          <Button
            size="xs"
            variant="outline"
            onClick={() =>
              draftTeamMemory.inherited || draftTeamMemory.unresolvedTeams
                ? clearDraftTeamReferenceText(draftTarget)
                : removeDraftTeamMemory(draftTarget)
            }
          >
            {draftTeamMemory.inherited || draftTeamMemory.unresolvedTeams
              ? "Clear message text"
              : "Remove"}
          </Button>
        ),
    };
  })() as ComposerBannerStackItem | null;
  const shareText = useStableCallback((text: string) => {
    if (threadId !== null) setTeamDialog({ kind: "share", threadId, text });
  });
  return {
    bannerItems: [
      teamMemoryBannerItem,
      teamSharingBannerItem,
      projectTeamSkillsBannerItem,
      pendingSkillBannerItem,
    ].filter((item) => item !== null),
    headerActions:
      dialogsAvailable && thread
        ? {
            onShare: () => shareText(""),
            onUseSkill: () => setTeamDialog({ kind: "skill", threadId: thread.id }),
            ...(projectTeamSharing && !parentNotShared
              ? {
                  sharing: {
                    shared: threadTeamShared,
                    onToggle: () =>
                      setThreadTeamSharing(thread.environmentId, thread.id, !threadTeamShared),
                  },
                }
              : {}),
          }
        : undefined,
    onShareAssistantText: dialogsAvailable ? shareText : undefined,
    dialogs:
      dialogsAvailable && thread ? (
        <>
          <ShareToTeamDialog
            environmentId={thread.environmentId}
            threadId={thread.id}
            projectId={project.id}
            projectTitle={project.title}
            initialText={teamDialog?.kind === "share" ? teamDialog.text : ""}
            open={teamDialog?.kind === "share" && teamDialog.threadId === thread.id}
            onOpenChange={(open) => {
              if (!open) setTeamDialog(null);
            }}
          />
          <TeamContextDialog
            environmentId={thread.environmentId}
            projectId={project.id}
            open={teamDialog?.kind === "skill" && teamDialog.threadId === thread.id}
            onOpenChange={(open) => {
              if (!open) setTeamDialog(null);
            }}
            onInsert={(reference: TeamMemoryReference, identity: string) =>
              addDraftTeamMemory(
                {
                  ...reference,
                  thread: draftTarget,
                  environmentId: thread.environmentId,
                  identity,
                },
                () => insertTextAtEnd(reference.block),
              )
            }
          />
          {teamDialog?.kind === "skill-update" && teamDialog.threadId === thread.id ? (
            <TeamSkillUpdateDialog
              environmentId={thread.environmentId}
              projectId={project.id}
              projectTitle={project.title}
              teamName={projectTeamSkills?.teamName ?? "your team"}
              path={teamDialog.pending.path}
              inUse={teamDialog.pending.inUse}
              onClose={() => setTeamDialog(null)}
            />
          ) : null}
        </>
      ) : null,
  };
}

/** Lets the user look at a teammate's new scripts, or start using them right away. */
function TeamSkillUpdateActions({
  environmentId,
  projectId,
  pending,
  onReview,
}: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  pending: TeamSkillPending;
  onReview: () => void;
}) {
  const { run, busy } = useTeamProjectRequest(environmentId);
  const allow = async () => {
    const result = await run({
      action: "skill-enable",
      projectId,
      path: pending.path,
      version: pending.version,
    });
    if (!result) return;
    if ("error" in result)
      toastManager.add({
        type: "error",
        title: `“${pending.title}” wasn’t updated`,
        description: result.error instanceof Error ? result.error.message : "Try again.",
      });
    // After a refusal, this shows the version that is there now.
    notifyTeamSkillsChanged();
  };
  return (
    <>
      <Button size="xs" variant="ghost" disabled={busy} onClick={onReview}>
        See changes
      </Button>
      <Button size="xs" variant="outline" disabled={busy} onClick={() => void allow()}>
        Use new version
      </Button>
    </>
  );
}
