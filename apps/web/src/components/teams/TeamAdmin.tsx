import type { TeamCommand, TeamsResult } from "@t3tools/contracts";
import { useEffect, useRef, useState } from "react";
import { useStableCallback } from "../../hooks/useStableCallback";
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
import { TeamCard } from "./TeamCard";

export type HeldTeam = TeamsResult["teams"][number];

/** Teams that aren't ready, for a Teams administrator; nothing is asked for anyone else. */
export function useHeldTeams(
  execute: (command: TeamCommand) => Promise<TeamsResult>,
  administrator: boolean,
) {
  const [teams, setTeams] = useState<readonly HeldTeam[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const generation = useRef(0);
  const load = useStableCallback(async () => {
    const request = ++generation.current;
    setBusy(true);
    setError(null);
    return execute({ action: "admin-list" })
      .then((result) => {
        if (generation.current === request) setTeams(result.teams);
      })
      .catch((cause: unknown) => {
        if (generation.current === request)
          setError(cause instanceof Error ? cause.message : "Teams could not be reached.");
      })
      .finally(() => {
        if (generation.current === request) setBusy(false);
      });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Load the administrators' team list for the mounted environment and drop a late answer on unmount.
  useEffect(() => {
    if (!administrator) return;
    void load();
    return () => {
      generation.current++;
    };
  }, [administrator, load]);
  return { teams, busy, error, load };
}

/**
 * Opening a team uses the page's own team view; a recheck goes through the page so its result and
 * confirmation live with the other changes. Mount to open.
 */
export function HeldTeamsDialog({
  held: { teams, busy, error, load },
  disabled,
  onOpen,
  onRecheck,
  onClose,
}: {
  held: ReturnType<typeof useHeldTeams>;
  disabled: boolean;
  onOpen: (teamId: string) => void;
  onRecheck: (team: HeldTeam) => void;
  onClose: () => void;
}) {
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogPopup className="max-w-2xl">
        <DialogHeader>
          <DialogTitle>Stuck teams</DialogTitle>
          <DialogDescription>
            Only Teams administrators see this. Nobody can use these teams, because setup didn’t
            finish or Teams couldn’t confirm who can open the team’s SharePoint folder. Check again
            compares the folder’s permissions with the team’s members, and makes the team ready if
            they match.
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {error ? (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          ) : null}
          {teams?.length ? (
            <TeamCard.Root>
              <TeamCard.List>
                {teams.map((team) => (
                  <TeamCard.Row
                    key={team.id}
                    title={team.name}
                    detail={`${team.reference} · ${team.state === "provisioning" ? "Stuck setting up" : "Needs attention"}`}
                  >
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={disabled}
                      aria-label={`Open ${team.name}`}
                      onClick={() => onOpen(team.id)}
                    >
                      Open
                    </Button>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={disabled}
                      aria-label={`Check ${team.name} again`}
                      onClick={() => onRecheck(team)}
                    >
                      Check again
                    </Button>
                  </TeamCard.Row>
                ))}
              </TeamCard.List>
            </TeamCard.Root>
          ) : teams && !busy ? (
            <p className="text-sm text-muted-foreground">No teams are stuck.</p>
          ) : null}
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={() => void load()}>
            {busy ? "Loading…" : "Refresh list"}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
