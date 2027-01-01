import type {
  AccountProfile,
  EnvironmentId,
  TeamCommand,
  TeamMember,
  TeamMemberRole,
  TeamRole,
  TeamsResult,
} from "@t3tools/contracts";
import { EllipsisIcon } from "lucide-react";
import { useState } from "react";
import { isElectron } from "../../env";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { cn } from "../../lib/utils";
import { readLocalApi } from "../../localApi";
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
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { toastManager } from "../ui/toast";
import { TeamCard } from "./TeamCard";
import { TeamInviteForm } from "./TeamInviteForm";
import { inviteMessageLinks } from "./teamInviteMessage";
import {
  accountKey,
  canTransferOwnership,
  isOwnMember,
  type MembershipReviewTarget,
  roleLabel,
} from "./teamMembershipReview";

type Team = NonNullable<TeamsResult["team"]>;

const initials = (name: string) => {
  const words = name.trim().split(/\s+/u);
  return [words[0], words.length > 1 ? words.at(-1) : ""]
    .map((word) => [...(word ?? "")][0] ?? "")
    .join("")
    .toUpperCase();
};

function Initials({ name, pending = false }: { name: string; pending?: boolean }) {
  return (
    <span
      aria-hidden
      className={cn(
        "grid size-7 shrink-0 place-items-center rounded-full border text-2xs font-semibold",
        pending
          ? "border-dashed border-border text-muted-foreground"
          : "border-border bg-muted text-foreground",
      )}
    >
      {initials(name)}
    </span>
  );
}

/** Who is in the team at a glance, with the way to the rest. */
export function TeamPeopleSummary({ team, onOpen }: { team: Team; onOpen: () => void }) {
  const names = team.members.map((member) => member.displayName.split(/\s+/u)[0]);
  const shown = names.length > 4 ? names.slice(0, 3) : names;
  return (
    <TeamCard.Root>
      <div className="flex flex-wrap items-center gap-3 px-4 py-2.5">
        <div className="flex shrink-0 gap-1">
          {team.members.slice(0, 5).map((member) => (
            <Initials key={member.identityId} name={member.displayName} />
          ))}
        </div>
        <p className="min-w-40 flex-1 truncate text-sm">
          {shown.join(", ")}
          {names.length > shown.length ? ` and ${names.length - shown.length} more` : ""}
          {team.invitations.length ? (
            <span className="text-muted-foreground"> · {team.invitations.length} invited</span>
          ) : null}
        </p>
        <Button size="sm" variant="ghost-muted" onClick={onOpen}>
          {team.canManage ? "Manage people" : "See people"}
        </Button>
      </div>
    </TeamCard.Root>
  );
}

function RoleSelect({
  value,
  onChange,
  disabled,
  label,
}: {
  value: TeamMemberRole;
  onChange: (role: TeamRole) => void;
  disabled: boolean;
  label: string;
}) {
  return (
    <div className="w-36">
      <Select
        value={value}
        disabled={disabled}
        onValueChange={(role) => {
          if (role === "owner" || role === "member") onChange(role);
        }}
      >
        <SelectTrigger size="sm" aria-label={label}>
          <SelectValue>{roleLabel(value)}</SelectValue>
        </SelectTrigger>
        <SelectPopup alignItemWithTrigger={false}>
          {/* Read-only access from before teams had only owners and members; it can't be given. */}
          {value === "reader" ? (
            <SelectItem value="reader" disabled>
              {roleLabel("reader")}
            </SelectItem>
          ) : null}
          <SelectItem value="member">{roleLabel("member")}</SelectItem>
          <SelectItem value="owner">{roleLabel("owner")}</SelectItem>
        </SelectPopup>
      </Select>
    </div>
  );
}

function MemberRow({
  team,
  member,
  profile,
  owner,
  ready,
  onReview,
}: {
  team: Team;
  member: TeamMember;
  profile: AccountProfile;
  owner: boolean;
  ready: boolean;
  onReview: (target: MembershipReviewTarget) => void;
}) {
  const self = isOwnMember(member, profile);
  return (
    <TeamCard.Row
      icon={<Initials name={member.displayName} />}
      title={self ? `${member.displayName} (you)` : member.displayName}
      detail={member.email}
    >
      {owner ? (
        <>
          <RoleSelect
            label={`Role for ${member.displayName}${self ? " (you)" : ""}`}
            value={member.role}
            disabled={!ready}
            onChange={(role) => {
              if (role !== member.role) onReview({ kind: "role", member, role });
            }}
          />
          {/* Your own way out is Leave, under Settings. */}
          {self ? (
            <span className="w-7" />
          ) : (
            <Menu>
              <MenuTrigger
                render={
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    disabled={!ready}
                    aria-label={`More for ${member.displayName} (${member.email})`}
                  />
                }
              >
                <EllipsisIcon />
              </MenuTrigger>
              <MenuPopup align="end">
                {canTransferOwnership(team, member, profile) ? (
                  <MenuItem onClick={() => onReview({ kind: "transfer", member })}>
                    Transfer ownership
                  </MenuItem>
                ) : null}
                <MenuItem
                  variant="destructive"
                  onClick={() => onReview({ kind: "remove", member })}
                >
                  Remove from team
                </MenuItem>
              </MenuPopup>
            </Menu>
          )}
        </>
      ) : (
        <span className="text-sm text-muted-foreground">{roleLabel(member.role)}</span>
      )}
    </TeamCard.Row>
  );
}

export function TeamPeople({
  team,
  profile,
  owner,
  ready,
  onReview,
  onInvite,
}: {
  team: Team;
  profile: AccountProfile;
  owner: boolean;
  ready: boolean;
  onReview: (target: MembershipReviewTarget) => void;
  onInvite: () => void;
}) {
  return (
    <>
      <TeamCard.Root>
        <TeamCard.Header title="Members" count={team.members.length}>
          {owner ? (
            <Button size="sm" variant="outline" disabled={!ready} onClick={onInvite}>
              Invite
            </Button>
          ) : null}
        </TeamCard.Header>
        <TeamCard.List>
          {team.members.map((member) => (
            <MemberRow
              key={member.identityId}
              team={team}
              member={member}
              profile={profile}
              owner={owner}
              ready={ready}
              onReview={onReview}
            />
          ))}
        </TeamCard.List>
      </TeamCard.Root>
      {owner && team.invitations.length ? (
        <TeamCard.Root>
          <TeamCard.Header title="Invited" count={team.invitations.length} />
          <TeamCard.List>
            {team.invitations.map((invitation) => (
              <TeamCard.Row
                key={invitation.id}
                icon={<Initials name={invitation.email} pending />}
                title={invitation.email}
                detail={`${roleLabel(invitation.role)} · Expires ${new Date(invitation.expiresAt * 1000).toLocaleDateString()}`}
              >
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={!ready}
                  aria-label={`Cancel invitation for ${invitation.email}`}
                  onClick={() => onReview({ kind: "cancel-invite", invitation })}
                >
                  Cancel
                </Button>
              </TeamCard.Row>
            ))}
          </TeamCard.List>
        </TeamCard.Root>
      ) : null}
      {owner ? (
        <p className="px-1 text-xs text-muted-foreground">
          A team always has at least one owner. If its only owner leaves UC San Diego, an
          administrator can assign a new one.
        </p>
      ) : null}
    </>
  );
}

/** Invites people one at a time, and helps the owner tell each of them. */
export function TeamInvite({
  environmentId,
  profile,
  team,
  ready,
  error,
  invitationCode,
  run,
}: {
  environmentId: EnvironmentId;
  profile: AccountProfile;
  team: Team;
  ready: boolean;
  /** The last team change that failed. */
  error: string | null;
  invitationCode: string | null;
  run: (command: TeamCommand) => Promise<boolean>;
}) {
  const [role, setRole] = useState<TeamRole>("member");
  const [last, setLast] = useState<{
    email: string;
    userPrincipalName: string;
    sent: boolean;
  } | null>(null);
  const links = last?.sent ? inviteMessageLinks({ teamName: team.name, ...last }) : null;
  const { copyToClipboard, isCopied } = useCopyToClipboard();
  return (
    <div className="space-y-4">
      <TeamInviteForm
        environmentId={environmentId}
        account={accountKey(profile)}
        teamId={team.id}
        ready={ready}
        invite={async (email, userPrincipalName) => {
          setLast(null);
          const sent = await run({
            action: "invite",
            teamId: team.id,
            email,
            role,
            revision: team.revision,
          });
          setLast({ email, userPrincipalName, sent });
          return sent;
        }}
      >
        <RoleSelect label="Invitation role" value={role} onChange={setRole} disabled={!ready} />
      </TeamInviteForm>
      {last && !last.sent && error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      {last && links ? (
        <div role="status" className="space-y-3 rounded-lg bg-muted/40 p-3 text-sm">
          <p>
            Invited <strong className="font-medium">{last.email}</strong>. Harness doesn’t notify
            them. These open a message for you to check and send.
          </p>
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant="outline"
              render={<a href={links.teams} target="_blank" rel="noreferrer" />}
            >
              Message in Microsoft Teams
            </Button>
            <Button
              size="sm"
              variant="outline"
              // A new tab, because a browser can open webmail in place of Harness.
              render={<a href={links.mail} target="_blank" rel="noreferrer" />}
              onClick={(event) => {
                // The desktop app opens only web links from a new window.
                if (!isElectron) return;
                event.preventDefault();
                void readLocalApi()
                  ?.shell.openExternal(links.mail)
                  .catch(() =>
                    toastManager.add({
                      type: "error",
                      title: "Could not open your mail app",
                      description: `Write to ${last.email} yourself, or use Microsoft Teams.`,
                    }),
                  );
              }}
            >
              Email
            </Button>
          </div>
          {invitationCode ? (
            <div className="flex items-center gap-3">
              <p className="min-w-0 flex-1 text-xs break-all text-muted-foreground">
                They can also join with this code:{" "}
                <span className="font-mono select-all">{invitationCode}</span>
              </p>
              <Button
                size="sm"
                variant="outline"
                aria-label="Copy invitation code"
                onClick={() => copyToClipboard(invitationCode, undefined)}
              >
                {isCopied ? "Copied" : "Copy code"}
              </Button>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export function TeamInviteDialog({
  onClose,
  ...invite
}: { onClose: () => void } & Parameters<typeof TeamInvite>[0]) {
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogPopup>
        <DialogHeader>
          <DialogTitle>Invite to {invite.team.name}</DialogTitle>
          <DialogDescription>
            They’ll see the team’s summaries, documents, and skills. Your chats and files stay
            private.
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <TeamInvite {...invite} />
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Done
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
