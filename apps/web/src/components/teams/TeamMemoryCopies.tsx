import { useStableCallback } from "../../hooks/useStableCallback";
import type { EnvironmentId, TeamMemoryMirror, TeamProjectCommand } from "@t3tools/contracts";
import { useEffect, useState } from "react";
import { Button } from "../ui/button";
import { TeamCard } from "./TeamCard";
import { useTeamProjectRequest } from "./TeamProjects";

export interface TeamMemoryCopies {
  readonly mirrors: readonly TeamMemoryMirror[] | null;
  readonly busy: boolean;
  readonly error: string | null;
  readonly apply: (
    command: Extract<TeamProjectCommand, { action: `mirror-${string}` }>,
  ) => Promise<void>;
}

/** This environment's local copies of team memory for the signed-in campus account. */
export function useTeamMemoryCopies(environmentId: EnvironmentId): TeamMemoryCopies {
  const { run, busy, error } = useTeamProjectRequest(environmentId);
  const [mirrors, setMirrors] = useState<readonly TeamMemoryMirror[] | null>(null);
  const apply: TeamMemoryCopies["apply"] = useStableCallback(
    async (command: Parameters<TeamMemoryCopies["apply"]>[0]) => {
      const result = await run(command);
      if (result && !("error" in result) && result.mirrors) setMirrors(result.mirrors);
    },
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Load the environment's local team copies when the page mounts.
  useEffect(() => {
    void apply({ action: "mirror-list" });
  }, [apply]);
  const awaitingCopy = mirrors?.some(isAwaitingCopy) ?? false;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- The server syncs copies on its own clock; look again until each first copy has arrived.
  useEffect(() => {
    if (!awaitingCopy || busy) return;
    const timer = setTimeout(() => void apply({ action: "mirror-list" }), FIRST_COPY_CHECK_MS);
    return () => clearTimeout(timer);
  }, [apply, awaitingCopy, busy]);
  return { mirrors, busy, error, apply };
}

const FIRST_COPY_CHECK_MS = 10_000;
const isAwaitingCopy = (mirror: TeamMemoryMirror) =>
  mirror.state === "mirrored" && mirror.lastSyncedAt === null && mirror.message === null;

function describeTeamCopy(mirror: TeamMemoryMirror): string {
  if (mirror.state === "detached") return mirror.message ?? "Detached. The local copy was removed.";
  if (mirror.state === "off")
    return "Off. You stopped this copy, so agents here don't see this team's memory.";
  const when = mirror.lastSyncedAt
    ? `Updated ${new Date(mirror.lastSyncedAt).toLocaleString()}.`
    : "Checking for updates…";
  return mirror.message ? `${when} ${mirror.message}` : when;
}

/**
 * Local copies of teams that can't be opened now, each with a way to remove it. A ready team's own
 * page has its copy.
 */
export function LeftoverTeamCopies({
  copies: { mirrors, busy, error, apply },
  readyTeamIds,
}: {
  copies: TeamMemoryCopies;
  readyTeamIds: ReadonlySet<string>;
}) {
  const leftover = mirrors?.filter(
    (mirror) => mirror.state === "detached" || !readyTeamIds.has(mirror.teamId),
  );
  if (!leftover?.length) return null;
  return (
    <TeamCard.Root>
      <TeamCard.Header title="Copies from teams you can’t open" />
      {error ? <TeamCard.Problem>{error}</TeamCard.Problem> : null}
      <TeamCard.List>
        {leftover.map((mirror) => (
          <TeamCard.Row
            key={mirror.teamId}
            title={mirror.teamName}
            detail={
              mirror.state === "detached" ? (
                describeTeamCopy(mirror)
              ) : (
                <>
                  {describeTeamCopy(mirror)} <code>{mirror.folder}</code>
                </>
              )
            }
          >
            {mirror.state === "off" ? null : (
              <Button
                size="sm"
                variant="ghost"
                disabled={busy}
                aria-label={`${mirror.state === "detached" ? "Dismiss" : "Stop"} the copy of ${mirror.teamName}`}
                onClick={() => void apply({ action: "mirror-off", teamId: mirror.teamId })}
              >
                {mirror.state === "detached" ? "Dismiss" : "Stop local copy"}
              </Button>
            )}
          </TeamCard.Row>
        ))}
      </TeamCard.List>
    </TeamCard.Root>
  );
}

/** The way out of a team's automatic local copy, and back in. */
export function TeamMemoryCopyRow({
  copies: { mirrors, busy, error, apply },
  teamId,
}: {
  copies: TeamMemoryCopies;
  teamId: string;
}) {
  const mirror = mirrors?.find((entry) => entry.teamId === teamId);
  const on = mirror?.state === "mirrored";
  return (
    <TeamCard.Row
      title="Local copy"
      detail={
        <>
          A read-only copy of the team’s summaries, notes, and SOPs, so your agents can look things
          up in any project.{" "}
          {mirror ? (
            <>
              {describeTeamCopy(mirror)} <code>{mirror.folder}</code>
            </>
          ) : (
            "It starts with the next sync."
          )}
        </>
      }
      warning={error}
    >
      <Button
        size="sm"
        variant="outline"
        disabled={busy || (!on && (mirrors === null || mirror?.state === "detached"))}
        onClick={() => void apply({ action: on ? "mirror-off" : "mirror-on", teamId })}
      >
        {on ? "Stop local copy" : "Keep a local copy"}
      </Button>
    </TeamCard.Row>
  );
}
