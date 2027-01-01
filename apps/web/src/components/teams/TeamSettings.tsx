import type { AccountProfile, TeamCommand, TeamsResult } from "@t3tools/contracts";
import { useState } from "react";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { TeamCard } from "./TeamCard";
import { type TeamMemoryCopies, TeamMemoryCopyRow } from "./TeamMemoryCopies";
import { isOnlyOwner, ownMember, type MembershipReviewTarget } from "./teamMembershipReview";
import { LinkedProjects, type TeamProjectLinks } from "./TeamProjects";
import { MicrosoftConnection, type TeamStorage } from "./TeamSharedStorage";

type Team = NonNullable<TeamsResult["team"]>;

/** What an administrator needs to find this exact team. */
export function TeamReference({ team }: { team: Team }) {
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  return (
    <TeamCard.Row
      title="Team reference"
      detail={
        <>
          Give this to an administrator if you need help:{" "}
          <span className="font-mono select-all">{team.reference}</span>
        </>
      }
    >
      <Button
        size="sm"
        variant="outline"
        aria-label="Copy team reference"
        onClick={() => copyToClipboard(`${team.name} · ${team.reference} · ${team.id}`, undefined)}
      >
        {isCopied ? "Copied" : "Copy"}
      </Button>
    </TeamCard.Row>
  );
}

function TeamName({
  team,
  ready,
  run,
}: {
  team: Team;
  ready: boolean;
  run: (command: TeamCommand) => Promise<boolean>;
}) {
  const [name, setName] = useState(team.name);
  const next = name.trim();
  return (
    <form
      className="flex flex-wrap items-end gap-2 px-4 py-3"
      onSubmit={(event) => {
        event.preventDefault();
        if (next && next !== team.name)
          void run({ action: "rename", teamId: team.id, name: next, revision: team.revision });
      }}
    >
      <label className="min-w-44 flex-1 space-y-1 text-sm font-medium">
        Team name
        <Input
          value={name}
          maxLength={80}
          disabled={!ready}
          onChange={(event) => setName(event.target.value)}
        />
      </label>
      <Button type="submit" variant="outline" disabled={!ready || !next || next === team.name}>
        Save name
      </Button>
    </form>
  );
}

export function TeamSettings({
  team,
  profile,
  owner,
  ready,
  storage,
  projects,
  copies,
  run,
  onReview,
  onLink,
}: {
  team: Team;
  profile: AccountProfile;
  owner: boolean;
  ready: boolean;
  storage: TeamStorage;
  projects: TeamProjectLinks;
  copies: TeamMemoryCopies;
  run: (command: TeamCommand) => Promise<boolean>;
  onReview: (target: MembershipReviewTarget) => void;
  onLink: () => void;
}) {
  const onlyOwner = isOnlyOwner(team, profile);
  const connected = storage.state?.status === "connected";
  return (
    <>
      <LinkedProjects teamId={team.id} projects={projects} onLink={onLink} />
      <TeamCard.Root>
        <TeamCard.Header title="On this computer" />
        <TeamCard.List>
          <TeamMemoryCopyRow copies={copies} teamId={team.id} />
          {connected ? (
            <TeamCard.Row
              title="Microsoft account"
              detail={`Connected${storage.state?.account ? ` as ${storage.state.account}` : ""}, for every team you’re in.`}
            >
              <Button
                size="sm"
                variant="outline"
                disabled={storage.busy}
                aria-label="Disconnect Microsoft"
                onClick={() => void storage.run({ action: "disconnect", teamId: team.id })}
              >
                Disconnect
              </Button>
            </TeamCard.Row>
          ) : (
            <li className="space-y-2 px-4 py-3">
              <p className="text-sm font-medium">Microsoft account</p>
              <MicrosoftConnection
                teamId={team.id}
                purpose="Connect once to open the files of every team you’re in."
                storage={storage}
              />
            </li>
          )}
        </TeamCard.List>
      </TeamCard.Root>
      <TeamCard.Root>
        <TeamCard.Header title="Team" />
        <div className="divide-y divide-border border-t border-border">
          {owner ? <TeamName key={team.name} team={team} ready={ready} run={run} /> : null}
          <TeamCard.List>
            <TeamReference team={team} />
            <TeamCard.Row
              title="Leave team"
              detail={
                onlyOwner
                  ? "You’re the only owner. Transfer ownership to another member before you leave, or archive the team."
                  : "Files you added stay with the team."
              }
            >
              <Button
                size="sm"
                variant="outline"
                disabled={!ready || onlyOwner}
                aria-label={`Leave team ${team.name}`}
                onClick={() =>
                  onReview({
                    kind: "leave",
                    owner: owner && ownMember(team, profile)?.role === "owner",
                  })
                }
              >
                Leave
              </Button>
            </TeamCard.Row>
            {owner ? (
              <TeamCard.Row
                title="Archive team"
                detail="Ends access for everyone. Its files move to the team archive."
              >
                <Button
                  size="sm"
                  variant="destructive-outline"
                  disabled={!ready}
                  aria-label={`Archive team ${team.name}`}
                  onClick={() => onReview({ kind: "archive" })}
                >
                  Archive
                </Button>
              </TeamCard.Row>
            ) : null}
          </TeamCard.List>
        </div>
      </TeamCard.Root>
    </>
  );
}
