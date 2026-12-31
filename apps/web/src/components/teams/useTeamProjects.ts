import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ProjectId, TeamProjectLink } from "@t3tools/contracts";
import { useEffect, useRef, useState } from "react";
import { onUcsdAccountChanged } from "../../hooks/ucsdAccountEvents";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useTeamsEnabledEnvironments } from "./useTeamsEnabled";

const TEAM_PROJECTS_CHANGED_EVENT = "t3code:team-projects-changed";
type TeamProjectsChange = {
  readonly environmentId: EnvironmentId;
  /** What the server just said about one project, when that is all that is known. */
  readonly project?: {
    readonly id: ProjectId;
    readonly team: Pick<TeamProjectLink, "teamName" | "readOnly"> | null;
  };
};
/** Tells the sidebar that a project was linked or unlinked, or that a team changed. */
export const notifyTeamProjectsChanged = (change: TeamProjectsChange) =>
  void window.dispatchEvent(
    new CustomEvent<TeamProjectsChange>(TEAM_PROJECTS_CHANGED_EVENT, { detail: change }),
  );

export type TeamProjectsByKey = ReadonlyMap<string, TeamProjectLink>;

/**
 * The projects linked to a team the signed-in account can open, by `environmentId:projectId`. One
 * request answers for a whole environment, so rows only look their project up. Asked again when
 * links, teams, or the campus account change, and when a composer hears a different answer.
 */
export function useTeamProjects(
  environments: readonly { readonly environmentId: EnvironmentId }[],
): TeamProjectsByKey {
  const request = useAtomCommand(serverEnvironment.teamProjects, { reportFailure: false });
  const enabled = useTeamsEnabledEnvironments(environments);
  const enabledKey = [...enabled].join("\n");
  const [links, setLinks] = useState<ReadonlyMap<EnvironmentId, readonly TeamProjectLink[]>>(
    () => new Map(),
  );
  const known = useRef(links);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Read each environment's team projects from its server, and again when they change.
  useEffect(() => {
    const environmentIds = (enabledKey === "" ? [] : enabledKey.split("\n")) as EnvironmentId[];
    // While Teams is off an account change goes unheard, so nothing is kept for later.
    const kept = new Map([...known.current].filter(([id]) => environmentIds.includes(id)));
    if (kept.size < known.current.size) setLinks((known.current = kept));
    const latest = new Map<EnvironmentId, number>();
    let current = true;
    const store = (environmentId: EnvironmentId, next: readonly TeamProjectLink[]) => {
      if (next.length === 0 && !known.current.get(environmentId)?.length) return;
      known.current = new Map(known.current).set(environmentId, next);
      setLinks(known.current);
    };
    const load = async (environmentId: EnvironmentId) => {
      const requestId = (latest.get(environmentId) ?? 0) + 1;
      latest.set(environmentId, requestId);
      const result = await request({ environmentId, input: { action: "project-links" } });
      if (!current || latest.get(environmentId) !== requestId) return;
      if (result._tag === "Success") return store(environmentId, result.value.projects);
      // A check that couldn't be made keeps what is known; signing out doesn't.
      const { code } = squashAtomCommandFailure(result) as { code?: unknown };
      if (code === "sign_in_required" || code === "forbidden") store(environmentId, []);
    };
    const onChange = (event: Event) => {
      const { environmentId, project } = (event as CustomEvent<TeamProjectsChange>).detail;
      if (!environmentIds.includes(environmentId)) return;
      const shown = known.current
        .get(environmentId)
        ?.find((link) => link.projectId === project?.id);
      if (
        project === undefined ||
        project.team?.teamName !== shown?.teamName ||
        project.team?.readOnly !== shown?.readOnly
      )
        void load(environmentId);
    };
    window.addEventListener(TEAM_PROJECTS_CHANGED_EVENT, onChange);
    const stops = environmentIds.map((environmentId) =>
      onUcsdAccountChanged(environmentId, () => {
        store(environmentId, []);
        void load(environmentId);
      }),
    );
    for (const environmentId of environmentIds) void load(environmentId);
    return () => {
      current = false;
      window.removeEventListener(TEAM_PROJECTS_CHANGED_EVENT, onChange);
      for (const stop of stops) stop();
    };
  }, [enabledKey, request]);
  return new Map(
    [...links]
      .filter(([environmentId]) => enabled.has(environmentId))
      .flatMap(([environmentId, projects]) =>
        projects.map((link) => [`${environmentId}:${link.projectId}`, link] as const),
      ),
  );
}
