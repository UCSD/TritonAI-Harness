import type { EnvironmentId, ProjectId, TeamsResult } from "@t3tools/contracts";
import { CheckIcon } from "lucide-react";
import { type ReactNode, useEffect, useRef } from "react";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { useNewThreadHandler } from "../../hooks/useHandleNewThread";
import { cn } from "../../lib/utils";
import { useProjects } from "../../state/entities";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Spinner } from "../ui/spinner";
import { type TeamProjectLinks, TeamProjects, useTeamProjectLinks } from "./TeamProjects";
import {
  MicrosoftSignInCode,
  type TeamStorage,
  TeamSharedStorage,
  useTeamStorage,
} from "./TeamSharedStorage";

type Team = NonNullable<TeamsResult["team"]>;

/**
 * A ready team's storage and projects on this environment, and the window that sets them up.
 * Keyed by team and folder within one signed-in account, so a change of either discards it.
 */
export function ReadyTeam({
  environmentId,
  team,
  linkProjectId,
  settingUp,
  onSettingUpChange,
  onAccessChange,
  inviteForm,
  error,
}: {
  environmentId: EnvironmentId;
  team: Team;
  linkProjectId: ProjectId | null;
  settingUp: boolean;
  onSettingUpChange: (open: boolean) => void;
  /** Microsoft was connected or a project's link changed, so local copies may have too. */
  onAccessChange: () => void;
  /** Owners' form for inviting people; null for members. */
  inviteForm: ReactNode;
  /** The last team change that failed, such as an invitation sent from the setup window. */
  error: string | null;
}) {
  const storage = useTeamStorage(environmentId, team.id, onAccessChange);
  const projects = useTeamProjectLinks(environmentId, team.id, onAccessChange);
  const canWrite = team.role !== "reader" || team.canManage;
  const status = storage.state?.status;
  // Once files have been open here, reconnecting stays beside them so unsaved edits are in view.
  const needsMicrosoft =
    !storage.editorState && (status === "disconnected" || status === "pending");
  return (
    <>
      {needsMicrosoft ? (
        <div className="flex flex-wrap items-center gap-3 rounded-lg border border-border bg-muted/40 p-4">
          <div className="min-w-48 flex-1">
            <p className="text-sm font-medium">Finish setting up {team.name}</p>
            <p className="mt-1 text-sm text-muted-foreground">
              {projects.links?.length === 0
                ? "Connect Microsoft and get a project for this team. Until then, nothing here is shared with it."
                : "Connect Microsoft to open the team’s files, memory, and skills. Until then, your work in the team’s project waits here and isn’t shared."}
            </p>
          </div>
          <Button onClick={() => onSettingUpChange(true)}>Finish setup</Button>
        </div>
      ) : null}
      <TeamProjects
        environmentId={environmentId}
        teamId={team.id}
        teamName={team.name}
        linkProjectId={linkProjectId}
        canWrite={canWrite}
        projects={projects}
      />
      {needsMicrosoft ? null : (
        <TeamSharedStorage teamId={team.id} canWrite={canWrite} storage={storage} />
      )}
      {settingUp ? (
        <TeamSetupDialog
          environmentId={environmentId}
          team={team}
          linkProjectId={linkProjectId}
          storage={storage}
          projects={projects}
          inviteForm={inviteForm}
          error={error}
          onClose={() => onSettingUpChange(false)}
        />
      ) : null}
    </>
  );
}

function Step({
  number,
  title,
  state,
  children,
}: {
  number: number;
  title: string;
  state: "todo" | "working" | "done";
  children: ReactNode;
}) {
  return (
    <li className="flex gap-3">
      <span
        aria-hidden
        className={cn(
          "grid size-6 shrink-0 place-items-center rounded-full text-xs font-medium ring-1",
          state === "done"
            ? "bg-primary text-primary-foreground ring-primary"
            : "bg-primary/10 text-primary ring-primary/30",
        )}
      >
        {state === "done" ? (
          <CheckIcon className="size-4" />
        ) : state === "working" ? (
          <Spinner size="sm" />
        ) : (
          number
        )}
      </span>
      <div className="min-w-0 flex-1 space-y-2 pt-0.5 text-sm">
        <h3 className="font-medium">
          {title}
          {state === "done" ? <span className="sr-only"> (done)</span> : null}
        </h3>
        {children}
      </div>
    </li>
  );
}

/**
 * Everything a new or just-joined team needs here, in one place: its project is made without
 * asking, Microsoft is one sign-in, and owners can invite people. Each part can wait, and the
 * team's page offers whatever is left. Mount to open.
 */
function TeamSetupDialog({
  environmentId,
  team,
  linkProjectId,
  storage,
  projects,
  inviteForm,
  error,
  onClose,
}: {
  environmentId: EnvironmentId;
  team: Team;
  linkProjectId: ProjectId | null;
  storage: TeamStorage;
  projects: TeamProjectLinks;
  inviteForm: ReactNode;
  error: string | null;
  onClose: () => void;
}) {
  const { links, makeProject } = projects;
  // Someone who came here to link one of their projects chooses that before one is made.
  const chosen =
    useProjects().find(
      (project) => project.environmentId === environmentId && project.id === linkProjectId,
    ) ?? null;
  const needsProject = links?.length === 0;
  const makeNow = needsProject && !chosen;
  const linked = links?.[0] ?? null;
  const connected = storage.state?.status === "connected";
  const invited = team.invitations.map((invitation) => invitation.email);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Creating or joining a team includes its project; make it once the server says there is none.
  useEffect(() => {
    if (makeNow) void makeProject(team.name);
  }, [makeNow, makeProject, team.name]);
  const ready = linked !== null && connected;
  const needsPeople = inviteForm !== null && invited.length === 0;
  const startThread = useNewThreadHandler();
  // The steps fill in after opening; focusing them keeps the cursor out of the invitation field.
  const steps = useRef<HTMLOListElement>(null);
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup initialFocus={steps}>
        <DialogHeader>
          <DialogTitle>{ready ? `${team.name} is ready` : `Set up ${team.name}`}</DialogTitle>
          <DialogDescription>
            {ready
              ? "Start a thread in the team’s project whenever you like."
              : "You can do any of this later from the team’s page."}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <ol ref={steps} tabIndex={-1} className="space-y-6 outline-none">
            <Step
              number={1}
              title="Team project"
              state={linked ? "done" : projects.busy ? "working" : "todo"}
            >
              <ProjectStep
                team={team}
                chosen={chosen}
                projects={projects}
                linkedTitle={linked?.projectTitle ?? null}
              />
            </Step>
            <Step number={2} title="Microsoft account" state={connected ? "done" : "todo"}>
              <MicrosoftStep teamId={team.id} storage={storage} />
            </Step>
            {inviteForm ? (
              <Step number={3} title="Teammates" state={invited.length ? "done" : "todo"}>
                {invited.length ? (
                  <p className="text-muted-foreground">
                    Invited {invited.join(", ")}. Harness doesn’t send an email, so let them know:
                    the invitation is on their Teams page once they sign in.
                  </p>
                ) : null}
                {inviteForm}
                {error ? (
                  <p role="alert" className="text-destructive">
                    {error}
                  </p>
                ) : null}
              </Step>
            ) : null}
          </ol>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            {!ready ? "Finish later" : needsPeople ? "Invite later" : "Done"}
          </Button>
          {ready && !needsPeople ? (
            <Button
              onClick={() => {
                onClose();
                void startThread(scopeProjectRef(environmentId, linked.projectId));
              }}
            >
              Start a thread
            </Button>
          ) : null}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function ProjectStep({
  team,
  chosen,
  projects: { links, busy, making, error, apply, makeProject },
  linkedTitle,
}: {
  team: Team;
  chosen: { id: ProjectId; title: string } | null;
  projects: TeamProjectLinks;
  linkedTitle: string | null;
}) {
  if (linkedTitle !== null)
    return (
      <p className="text-muted-foreground">
        New work in <strong className="font-medium text-foreground">{linkedTitle}</strong> is
        summarized for the team each day. Its files and full chats stay in this Harness, and you can
        keep any thread out.
      </p>
    );
  const failed = error ? (
    <p role="alert" className="text-destructive">
      {error}
    </p>
  ) : null;
  // A project they chose to link is offered again below, never swapped for a new one.
  if (failed && (links === null || !chosen))
    return (
      <>
        {failed}
        <Button
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() =>
            void (links === null
              ? apply({ action: "list", teamId: team.id })
              : makeProject(team.name))
          }
        >
          Try again
        </Button>
      </>
    );
  if (links === null || making || !chosen)
    return (
      <p className="text-muted-foreground">
        {links === null ? "Checking this team’s projects…" : "Making a folder and project…"}
      </p>
    );
  return (
    <>
      {failed}
      <p className="text-muted-foreground">
        Link {chosen.title}, and new work in it is summarized for the team each day. Its files, full
        chats, and earlier work stay in this Harness.
      </p>
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          disabled={busy}
          onClick={() => void apply({ action: "bind", teamId: team.id, projectId: chosen.id })}
        >
          Link and share new summaries
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => void makeProject(team.name)}
        >
          Make a new project instead
        </Button>
      </div>
    </>
  );
}

function MicrosoftStep({
  teamId,
  storage: { state, busy, error, run },
}: {
  teamId: string;
  storage: TeamStorage;
}) {
  return (
    <>
      {state?.status === "connected" ? (
        <p className="text-muted-foreground">
          Connected{state.account ? ` as ${state.account}` : ""}. You stay connected, for this team
          and any other.
        </p>
      ) : state?.status === "not-configured" ? (
        <p className="text-muted-foreground">
          Your administrator needs to finish the Microsoft storage connection for this environment.
        </p>
      ) : state?.status === "pending" ? (
        <>
          <MicrosoftSignInCode state={state} />
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => void run({ action: "disconnect", teamId })}
          >
            Cancel
          </Button>
        </>
      ) : state?.status === "disconnected" ? (
        <>
          <p className="text-muted-foreground">
            The team’s files, memory, and skills are kept in UC San Diego’s SharePoint. Connect once
            and it covers every team you join.
          </p>
          <Button size="sm" disabled={busy} onClick={() => void run({ action: "connect", teamId })}>
            Connect Microsoft
          </Button>
        </>
      ) : null}
      {error ? (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      ) : null}
      {state ? null : (
        <Button
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => void run({ action: "status", teamId })}
        >
          {busy ? "Checking…" : "Try again"}
        </Button>
      )}
    </>
  );
}
