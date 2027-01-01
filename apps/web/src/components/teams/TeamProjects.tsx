import { useStableCallback } from "../../hooks/useStableCallback";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  ProjectId,
  StuckTeamProjectLink,
  TeamProjectCommand,
  TeamProjectLink,
} from "@t3tools/contracts";
import { useEffect, useRef, useState } from "react";
import { useProjects } from "../../state/entities";
import { projectEnvironment } from "../../state/projects";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { TeamCard } from "./TeamCard";
import { isRetryableTeamError, useTeamRequest } from "./useTeamRequest";
import { notifyTeamProjectsChanged } from "./useTeamProjects";

/** One request at a time; a newer mount or unmount discards late answers. */
export function useTeamProjectRequest(environmentId: EnvironmentId) {
  const request = useAtomCommand(serverEnvironment.teamProjects, { reportFailure: false });
  return useTeamRequest(async (input: TeamProjectCommand) => {
    const response = await request({ environmentId, input });
    // The sidebar outlives this view, so it hears of a change even after the view is gone.
    if (response._tag === "Success" && (input.action === "bind" || input.action === "unbind"))
      notifyTeamProjectsChanged({ environmentId });
    return response;
  }, "Team projects are unavailable.");
}

/** One ready team's linked projects in this environment, shared by the views that show them. */
export function useTeamProjectLinks(
  environmentId: EnvironmentId,
  teamId: string,
  /** Whether any project here is linked, after each load, link, or unlink. */
  onLinksChange?: (linked: boolean) => void,
) {
  const { run, busy, error } = useTeamProjectRequest(environmentId);
  const createNew = useAtomCommand(projectEnvironment.createNew, { reportFailure: false });
  const [links, setLinks] = useState<readonly TeamProjectLink[] | null>(null);
  const [making, setMaking] = useState(false);
  const [makeError, setMakeError] = useState<string | null>(null);
  const makingNow = useRef(false);
  const made = useRef<ProjectId | null>(null);
  const apply = useStableCallback(async (command: TeamProjectCommand): Promise<boolean> => {
    const result = await run(command);
    if (!result) return false;
    if ("error" in result) {
      if (!isRetryableTeamError(result.error)) setLinks(null);
      return false;
    }
    setLinks(result.projects);
    // Linked, however it was: a later "make" is a new project, never one unlinked since.
    if (result.projects.some((link) => link.projectId === made.current)) made.current = null;
    onLinksChange?.(result.projects.length > 0);
    return true;
  });
  // The project gets a new, empty folder, so linking it shares nothing already on this computer.
  const makeProject = useStableCallback(async (name: string) => {
    if (makingNow.current) return;
    makingNow.current = true;
    setMaking(true);
    setMakeError(null);
    // After a failed link, trying again links the project already made instead of adding another.
    if (made.current === null) {
      const response = await createNew({ environmentId, input: { name } });
      if (response._tag === "Success") made.current = response.value.projectId;
      else {
        const cause = squashAtomCommandFailure(response);
        setMakeError(cause instanceof Error ? cause.message : "The project couldn’t be made.");
      }
    }
    if (made.current !== null) await apply({ action: "bind", teamId, projectId: made.current });
    makingNow.current = false;
    setMaking(false);
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Load the team's linked projects when its card mounts.
  useEffect(() => {
    void apply({ action: "list", teamId });
  }, [apply, teamId]);
  return { links, busy: busy || making, making, error: makeError ?? error, apply, makeProject };
}

export type TeamProjectLinks = ReturnType<typeof useTeamProjectLinks>;

/** The projects whose new work this team's daily summaries cover, each with its way out. */
export function LinkedProjects({
  teamId,
  projects: { links, busy, error, apply },
  onLink,
}: {
  teamId: string;
  projects: TeamProjectLinks;
  onLink: () => void;
}) {
  const [confirmUnlink, setConfirmUnlink] = useState<ProjectId | null>(null);
  const unlink = async (projectId: ProjectId) => {
    if (await apply({ action: "unbind", teamId, projectId })) setConfirmUnlink(null);
  };
  return (
    <TeamCard.Root>
      <TeamCard.Header title="Linked projects">
        {links ? (
          <Button size="sm" variant="outline" disabled={busy} onClick={onLink}>
            {links.length ? "Link another project" : "Link a project"}
          </Button>
        ) : (
          <Button
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => void apply({ action: "list", teamId })}
          >
            {busy ? "Loading…" : "Try again"}
          </Button>
        )}
      </TeamCard.Header>
      {error ? <TeamCard.Problem>{error}</TeamCard.Problem> : null}
      {links?.length === 0 ? (
        <TeamCard.Empty>No projects are linked, so nothing here is shared yet.</TeamCard.Empty>
      ) : null}
      {links?.length ? (
        <TeamCard.List>
          {links.map((link) => (
            <TeamCard.Row
              key={link.projectId}
              title={link.projectTitle}
              detail="New work is summarized for the team each day."
            >
              {confirmUnlink === link.projectId ? (
                <Button
                  size="sm"
                  variant="destructive"
                  disabled={busy}
                  onClick={() => void unlink(link.projectId)}
                >
                  Confirm unlink
                </Button>
              ) : (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  aria-label={`Unlink ${link.projectTitle}`}
                  onClick={() => setConfirmUnlink(link.projectId)}
                >
                  Unlink
                </Button>
              )}
            </TeamCard.Row>
          ))}
        </TeamCard.List>
      ) : null}
    </TeamCard.Root>
  );
}

/** Links a project someone already has, after they accept what that shares. Mount to open. */
export function LinkProjectDialog({
  environmentId,
  teamId,
  teamName,
  initialProjectId,
  projects: { links, busy, error, apply },
  onClose,
}: {
  environmentId: EnvironmentId;
  teamId: string;
  teamName: string;
  /** Chosen already when it can still be linked. */
  initialProjectId: ProjectId | null;
  projects: TeamProjectLinks;
  onClose: () => void;
}) {
  const linked = new Set(links?.map((link) => link.projectId));
  const available = useProjects().filter(
    (project) => project.environmentId === environmentId && !linked.has(project.id),
  );
  const [preferred, setPreferred] = useState<string | null>(initialProjectId);
  const [acknowledged, setAcknowledged] = useState(false);
  const chosen = available.find((project) => project.id === preferred) ?? null;
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogPopup>
        <form
          className="contents"
          onSubmit={(event) => {
            event.preventDefault();
            if (!chosen || !acknowledged) return;
            void apply({ action: "bind", teamId, projectId: chosen.id }).then((ok) => {
              if (ok) onClose();
            });
          }}
        >
          <DialogHeader>
            <DialogTitle>Link a project to {teamName}</DialogTitle>
            <DialogDescription>
              New work in the project is summarized each day for everyone in {teamName}. Its files
              and full chats stay in this Harness.
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            {available.length ? (
              <>
                <Select
                  value={chosen?.id ?? null}
                  disabled={busy}
                  onValueChange={(value) => {
                    setPreferred(value);
                    setAcknowledged(false);
                  }}
                >
                  <SelectTrigger aria-label="Harness project to link">
                    <SelectValue placeholder="Choose a project">{chosen?.title}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup alignItemWithTrigger={false}>
                    {available.map((project) => (
                      <SelectItem key={project.id} value={project.id}>
                        {project.title}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
                <label className="flex items-start gap-2 text-sm">
                  <span className="mt-0.5 flex">
                    <Checkbox
                      checked={acknowledged}
                      disabled={busy || !chosen}
                      onCheckedChange={(checked) => setAcknowledged(checked)}
                    />
                  </span>
                  I understand that new work summaries will be shared with this team.
                </label>
                <p className="text-xs text-muted-foreground">
                  You can keep any thread out, or unlink the project later. Summaries already shared
                  may stay in the team’s files and version history.
                </p>
              </>
            ) : (
              <p className="text-sm text-muted-foreground">
                Every project here is already linked to this team.
              </p>
            )}
            {error ? (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            ) : null}
          </DialogPanel>
          <DialogFooter>
            <Button variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={busy || !chosen || !acknowledged}>
              Link and share new summaries
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}

/**
 * Projects in this environment linked to a team the signed-in account can't open, or one that
 * isn't ready. No team page can unlink them, so this is their way out. Shows nothing without any.
 */
export function StuckProjectLinks({ environmentId }: { environmentId: EnvironmentId }) {
  const { run, busy, error } = useTeamProjectRequest(environmentId);
  const [links, setLinks] = useState<readonly StuckTeamProjectLink[]>([]);
  const [confirmRemove, setConfirmRemove] = useState<ProjectId | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Load the stuck project links when the page mounts.
  useEffect(() => {
    void run({ action: "stuck-links" }).then((result) => {
      if (result && !("error" in result)) setLinks(result.stuckLinks ?? []);
    });
  }, [run]);
  const remove = async (projectId: ProjectId) => {
    const result = await run({ action: "remove-link", projectId });
    if (!result) return;
    setConfirmRemove(null);
    if (!("error" in result))
      setLinks((current) => current.filter((link) => link.projectId !== projectId));
  };
  if (!links.length) return null;
  return (
    <TeamCard.Root>
      <TeamCard.Header
        title="Stuck project links"
        detail="These projects belong to a team you can’t open right now. Remove a link to use the project with a team again; its team skills turn off for everyone using it."
      />
      {error ? <TeamCard.Problem>{error}</TeamCard.Problem> : null}
      <TeamCard.List>
        {links.map((link) => (
          <TeamCard.Row
            key={link.projectId}
            title={link.projectTitle}
            detail={
              link.reason === "held"
                ? `${link.teamName ?? "Its team"} is waiting for an administrator check`
                : "Linked to a team you can’t open"
            }
          >
            {confirmRemove === link.projectId ? (
              <Button
                size="sm"
                variant="destructive"
                disabled={busy}
                onClick={() => void remove(link.projectId)}
              >
                Confirm remove
              </Button>
            ) : (
              <Button
                size="sm"
                variant="outline"
                disabled={busy}
                aria-label={`Remove team link from ${link.projectTitle}`}
                onClick={() => setConfirmRemove(link.projectId)}
              >
                Remove link
              </Button>
            )}
          </TeamCard.Row>
        ))}
      </TeamCard.List>
    </TeamCard.Root>
  );
}
