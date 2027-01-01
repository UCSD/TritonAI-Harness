// @effect-diagnostics cryptoRandomUUID:off - Browser event creates a retry-stable request ID before dispatch.
import type {
  AccountProfile,
  EnvironmentId,
  ProjectId,
  TeamCommand,
  TeamsResult,
} from "@t3tools/contracts";
import type { TeamsState } from "@t3tools/client-runtime/state/server";
import { ChevronDownIcon, LogInIcon, PlusIcon, ShieldAlertIcon, UsersIcon } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { cn } from "../../lib/utils";
import { Alert, AlertAction, AlertDescription } from "../ui/alert";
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
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "../ui/empty";
import { Input } from "../ui/input";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { type HeldTeam, HeldTeamsDialog, useHeldTeams } from "./TeamAdmin";
import { TeamCard } from "./TeamCard";
import { LeftoverTeamCopies, useTeamMemoryCopies } from "./TeamMemoryCopies";
import {
  accountKey,
  isCurrentReview,
  isOwnMember,
  type MembershipReview,
  type MembershipReviewCopy,
  type MembershipReviewTarget,
  membershipReviewCommand,
  membershipReviewCopy,
  roleLabel,
} from "./teamMembershipReview";
import { StuckProjectLinks } from "./TeamProjects";
import { TeamReviewDialog } from "./TeamReviewDialog";
import { TeamReference } from "./TeamSettings";
import { ReadyTeam, TeamHeading } from "./TeamView";
import { useTeamsCommand, useTeamsController } from "./useTeamsController";

type Team = NonNullable<TeamsResult["team"]>;
type TeamSummary = TeamsResult["teams"][number];

/** Commands that open a team someone is new to, whose setup then opens here. */
const JOINS: ReadonlySet<TeamCommand["action"]> = new Set(["accept", "accept-pending"]);

/** Changes that give or end this account's access, which the server's local copies follow. */
const ACCESS_CHANGES: ReadonlySet<TeamCommand["action"]> = new Set([
  "accept",
  "accept-pending",
  "leave",
  "archive",
]);

const teamDetail = (team: TeamSummary) =>
  team.state === "ready"
    ? roleLabel(team.role)
    : team.state === "provisioning"
      ? "Setting up"
      : team.state === "archived"
        ? "Archived"
        : "Needs attention";

const creationMessage = ({ name, phase }: NonNullable<TeamsState["creation"]>) =>
  phase === "creating"
    ? `Creating “${name}”…`
    : phase === "checking"
      ? `Setting up “${name}”… This usually takes a few seconds.`
      : `We haven’t confirmed that “${name}” is ready yet. It may still be setting up. Check its status before creating another team.`;

function CreateTeamDialog({
  creation,
  requesting,
  error,
  onCreate,
  onCheck,
  onClose,
}: {
  creation: TeamsState["creation"];
  requesting: boolean;
  error: string | null;
  onCreate: (name: string) => void;
  onCheck: () => void;
  onClose: () => void;
}) {
  const [name, setName] = useState("");
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogPopup>
        <form
          className="contents"
          onSubmit={(event) => {
            event.preventDefault();
            if (name.trim()) onCreate(name.trim());
          }}
        >
          <DialogHeader>
            <DialogTitle>New team</DialogTitle>
            <DialogDescription>
              Harness makes a private folder and a project for the team. New work in that project is
              summarized for everyone you invite. Your other projects aren’t shared.
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <label className="block space-y-1 text-sm">
              Team name
              <Input
                value={name}
                disabled={requesting || creation !== null}
                maxLength={80}
                placeholder="e.g. Finance Operations"
                required
                onChange={(event) => setName(event.target.value)}
              />
            </label>
            {creation ? (
              <p role="status" className="text-sm text-muted-foreground">
                {creationMessage(creation)}
              </p>
            ) : error ? (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            ) : null}
          </DialogPanel>
          <DialogFooter>
            <Button variant="outline" onClick={onClose}>
              {creation ? "Close" : "Cancel"}
            </Button>
            {creation?.phase === "unconfirmed" ? (
              <Button disabled={requesting} onClick={onCheck}>
                Check creation status
              </Button>
            ) : (
              <Button type="submit" disabled={requesting || creation !== null || !name.trim()}>
                {creation ? "Creating…" : "Create team"}
              </Button>
            )}
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}

function JoinTeamDialog({
  busy,
  error,
  run,
  onClose,
}: {
  busy: boolean;
  error: string | null;
  run: (command: TeamCommand) => Promise<boolean>;
  onClose: () => void;
}) {
  const [code, setCode] = useState("");
  const [problem, setProblem] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const shown = problem ?? (failed ? error : null);
  return (
    <Dialog open onOpenChange={(open) => (open ? undefined : onClose())}>
      <DialogPopup>
        <form
          className="contents"
          onSubmit={(event) => {
            event.preventDefault();
            const match = code.trim().match(/^triton-team:([a-f0-9-]{36}):([A-Za-z0-9_-]{43})$/u);
            setFailed(false);
            if (!match) {
              setProblem("Paste the complete invitation code from the team owner.");
              return;
            }
            setProblem(null);
            void run({ action: "accept", invitationId: match[1]!, token: match[2]! }).then((ok) =>
              ok ? onClose() : setFailed(true),
            );
          }}
        >
          <DialogHeader>
            <DialogTitle>Join with a code</DialogTitle>
            <DialogDescription>
              Invitations sent to your UCSD address are already on this page. Joining adds a project
              for the team, and new work in it is summarized for everyone in the team each day.
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <label className="block space-y-1 text-sm">
              Invitation code
              <Input
                autoComplete="off"
                spellCheck={false}
                value={code}
                maxLength={160}
                placeholder="triton-team:…"
                required
                onChange={(event) => setCode(event.target.value)}
              />
            </label>
            {shown ? (
              <p role="alert" className="text-sm text-destructive">
                {shown}
              </p>
            ) : null}
          </DialogPanel>
          <DialogFooter>
            <Button variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={busy || !code.trim()}>
              {busy ? "Joining…" : "Join team"}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}

function Invitations({
  invitations,
  busy,
  run,
}: {
  invitations: TeamsResult["invitations"];
  busy: boolean;
  run: (command: TeamCommand) => Promise<boolean>;
}) {
  if (!invitations.length) return null;
  return (
    <TeamCard.Root>
      <TeamCard.Header
        title="Invitations"
        detail="Accepting adds a project for the team. New work in it is summarized for everyone in the team each day."
      />
      <TeamCard.List>
        {invitations.map((invitation) => (
          <TeamCard.Row
            key={invitation.id}
            title={invitation.teamName}
            detail={`${roleLabel(invitation.role)} · ${invitation.teamReference} · Expires ${new Date(invitation.expiresAt * 1000).toLocaleDateString()}`}
          >
            <Button
              size="sm"
              variant="ghost"
              disabled={busy}
              aria-label={`Decline invitation to ${invitation.teamName}`}
              onClick={() => void run({ action: "decline", invitationId: invitation.id })}
            >
              Decline
            </Button>
            <Button
              size="sm"
              disabled={busy}
              aria-label={`Accept invitation to ${invitation.teamName}`}
              onClick={() => void run({ action: "accept-pending", invitationId: invitation.id })}
            >
              Accept
            </Button>
          </TeamCard.Row>
        ))}
      </TeamCard.List>
    </TeamCard.Root>
  );
}

/** A team that can't be used right now, and why. */
function UnavailableTeam({
  team,
  administrator,
  busy,
  run,
}: {
  team: Team;
  administrator: boolean;
  busy: boolean;
  run: (command: TeamCommand) => Promise<boolean>;
}) {
  const archived = team.state === "archived";
  return (
    <div className="max-w-5xl space-y-4 px-6 py-5">
      <TeamHeading
        name={team.name}
        status={
          archived
            ? "This team is archived. Its files, summaries, and skills are no longer available in Harness, and projects linked to it were unlinked. Its files are kept under UC San Diego’s retention policy; ask an administrator if you need them."
            : team.state === "provisioning"
              ? "Your team’s private folder is being set up."
              : administrator
                ? "This team’s storage permissions need to be verified before it can be used. Use Check again under Stuck teams."
                : "This team’s storage permissions need to be verified before it can be used. Give an administrator the team reference below."
        }
      >
        {archived ? (
          <Button
            variant="outline"
            disabled={busy}
            onClick={() => void run({ action: "leave", teamId: team.id, revision: team.revision })}
          >
            Remove from your list
          </Button>
        ) : (
          <Button
            variant="outline"
            disabled={busy}
            onClick={() => void run({ action: "get", teamId: team.id })}
          >
            {busy ? "Checking…" : "Refresh team"}
          </Button>
        )}
      </TeamHeading>
      <TeamCard.Root>
        <ul>
          <TeamReference team={team} />
        </ul>
      </TeamCard.Root>
    </div>
  );
}

type OpenDialog = "create" | "join" | "held";

export function TeamWorkspace({
  environmentId,
  profile,
  linkProjectId = null,
}: {
  environmentId: EnvironmentId;
  profile: AccountProfile;
  linkProjectId?: ProjectId | null;
}) {
  const execute = useTeamsCommand(environmentId);
  const controller = useTeamsController(environmentId, profile)!;
  const {
    result,
    busy: requesting,
    error,
    creation,
  } = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Activate the teams controller only while the page is mounted.
  useEffect(() => controller.activate(), [controller]);
  const busy = requesting || creation !== null;
  const copies = useTeamMemoryCopies(environmentId);
  const { apply: applyCopies } = copies;
  const administrator = result?.administrator === true;
  const held = useHeldTeams(execute, administrator);
  const [dialog, setDialog] = useState<OpenDialog | null>(null);
  const request = useRef<{ name: string; requestId: string } | null>(null);
  const team = result?.team;
  const teams = result?.teams ?? [];
  // The chosen team is marked at once, while its details are still on their way.
  const [opening, setOpening] = useState<string | null>(null);
  const selectedId = (requesting ? opening : null) ?? team?.id ?? null;
  const selected = teams.find((entry) => entry.id === selectedId) ?? null;
  // Creating or joining a team opens its setup here; the team's page reopens it.
  const [settingUp, setSettingUp] = useState<string | null>(null);
  const refreshCopies = () => void applyCopies({ action: "mirror-list" });
  const run = async (command: TeamCommand) => {
    const creating = command.action === "create" || controller.getSnapshot().creation !== null;
    const ok = await controller.run(command);
    if (ok && creating) {
      request.current = null;
      setDialog((current) => (current === "create" ? null : current));
    }
    if (ok && (creating || JOINS.has(command.action)))
      setSettingUp(controller.getSnapshot().result?.team?.id ?? null);
    if (ok && ACCESS_CHANGES.has(command.action)) refreshCopies();
    return ok;
  };
  const openTeam = (teamId: string) => {
    if (controller.getSnapshot().busy || teamId === team?.id) return;
    setOpening(teamId);
    void run({ action: "get", teamId }).then(() =>
      setOpening((current) => (current === teamId ? null : current)),
    );
  };
  const create = (name: string) => {
    const latest = controller.getSnapshot();
    if (latest.busy || latest.creation) return;
    if (request.current?.name !== name) request.current = { name, requestId: crypto.randomUUID() };
    void run({ action: "create", ...request.current });
  };
  const checkCreation = () => void run({ action: "list" });
  const refresh = () => {
    if (administrator) void held.load();
    void run(team && !creation ? { action: "get", teamId: team.id } : { action: "list" }).then(
      refreshCopies,
    );
  };
  const openDialog = (next: OpenDialog) => {
    setDialog(next);
    // A team of the administrator's own can get stuck after this list was loaded.
    if (next === "held" && !held.teams?.length) void held.load();
  };
  const account = accountKey(profile);
  const [review, setReview] = useState<MembershipReview | null>(null);
  const [reviewFailed, setReviewFailed] = useState(false);
  const reviewing = isCurrentReview(review, account, team);
  // A review never survives a change of account, team, revision, or target.
  if (review && !reviewing) setReview(null);
  const reviewCopy =
    reviewing && team
      ? membershipReviewCopy(
          review,
          team.name,
          review.kind === "role" && isOwnMember(review.member, profile),
        )
      : null;
  const openReview = (target: MembershipReviewTarget) => {
    if (!team || busy) return;
    setReviewFailed(false);
    setReview({ account, teamId: team.id, revision: team.revision, ...target });
  };
  const confirmReview = () => {
    // Recheck against the controller's latest snapshot, not this render's.
    const latest = controller.getSnapshot();
    if (latest.busy || !isCurrentReview(review, account, latest.result?.team)) return;
    setReviewFailed(false);
    void run(membershipReviewCommand(review)).then((ok) => {
      if (ok) setReview((current) => (current === review ? null : current));
      else setReviewFailed(true);
    });
  };
  const refreshAfterFailure = () => {
    if (!team) return;
    setReview(null);
    void run({ action: "get", teamId: team.id });
  };
  const [recheck, setRecheck] = useState<HeldTeam | null>(null);
  const [recheckFailed, setRecheckFailed] = useState(false);
  const openRecheck = (target: HeldTeam) => {
    if (busy) return;
    setDialog(null);
    setRecheckFailed(false);
    setRecheck(target);
  };
  const confirmRecheck = () => {
    if (!recheck || controller.getSnapshot().busy) return;
    setRecheckFailed(false);
    void run({ action: "recheck", teamId: recheck.id, revision: recheck.revision }).then((ok) => {
      if (!ok) {
        setRecheckFailed(true);
        return;
      }
      setRecheck(null);
      void held.load();
    });
  };
  // A failed recheck may still be running, so it is never retried against the same revision.
  const refreshAfterRecheck = () => {
    if (!recheck) return;
    setRecheck(null);
    void held.load();
    void run({ action: "get", teamId: recheck.id });
  };
  const recheckCopy: MembershipReviewCopy | null = recheck
    ? {
        title: `Check ${recheck.name} again?`,
        description: `Teams verifies the ${recheck.reference} folder’s SharePoint permissions against the team’s recorded members, and makes the team ready if they match. A join, promotion, or ownership transfer that didn’t finish isn’t applied: the person accepts again, or an owner repeats the change. A team that was being archived finishes archiving instead.`,
        confirm: "Check again",
        working: "Checking…",
        dismiss: "Cancel",
        destructive: false,
      }
    : null;
  const showHeld =
    administrator &&
    (held.error !== null ||
      Boolean(held.teams?.length) ||
      teams.some((entry) => entry.state === "needs-attention"));
  const actions = [
    { label: "New team", icon: PlusIcon, count: null, open: "create" },
    { label: "Join with code", icon: LogInIcon, count: null, open: "join" },
    ...(showHeld
      ? ([
          {
            label: "Stuck teams",
            icon: ShieldAlertIcon,
            count: held.teams?.length || null,
            open: "held",
          },
        ] as const)
      : []),
  ] as const;
  const notices = (
    <div className="max-w-5xl space-y-4 px-6 pt-5 empty:hidden">
      {creation && dialog !== "create" ? (
        <Alert role="status">
          <AlertDescription>{creationMessage(creation)}</AlertDescription>
          {creation.phase === "unconfirmed" ? (
            <AlertAction>
              <Button size="sm" variant="outline" disabled={requesting} onClick={checkCreation}>
                Check creation status
              </Button>
            </AlertAction>
          ) : null}
        </Alert>
      ) : null}
      {error ? (
        <Alert variant="error">
          <AlertDescription>{error}</AlertDescription>
          {result ? null : (
            <AlertAction>
              <Button size="sm" variant="outline" disabled={busy} onClick={refresh}>
                Try again
              </Button>
            </AlertAction>
          )}
        </Alert>
      ) : null}
      <Invitations invitations={result?.invitations ?? []} busy={busy} run={run} />
      {result ? (
        <StuckProjectLinks
          key={teams.map((entry) => `${entry.id}:${entry.state}`).join()}
          environmentId={environmentId}
        />
      ) : null}
    </div>
  );
  const main =
    selected && selected.id !== team?.id ? (
      <div className="px-6 py-5">
        <TeamHeading name={selected.name} status="Opening…" />
      </div>
    ) : team?.state === "ready" ? (
      <ReadyTeam
        key={`${team.id}:${team.storage?.folderId ?? ""}`}
        environmentId={environmentId}
        profile={profile}
        team={team}
        linkProjectId={linkProjectId}
        copies={copies}
        busy={busy}
        error={error}
        invitationCode={result?.invitationCode ?? null}
        settingUp={settingUp === team.id}
        onSettingUpChange={(open) => setSettingUp(open ? team.id : null)}
        onAccessChange={refreshCopies}
        run={run}
        onReview={openReview}
        onRefresh={refresh}
      />
    ) : team ? (
      <UnavailableTeam team={team} administrator={administrator} busy={busy} run={run} />
    ) : !result ? (
      busy ? (
        <p role="status" className="px-6 py-5 text-sm text-muted-foreground">
          Loading your teams…
        </p>
      ) : null
    ) : teams.length ? (
      <p className="px-6 py-5 text-sm text-muted-foreground">
        {busy ? "Opening your team…" : "Choose a team to open it."}
      </p>
    ) : creation ? null : (
      <Empty>
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <UsersIcon />
          </EmptyMedia>
          <EmptyTitle>Work together on a project</EmptyTitle>
          <EmptyDescription>
            A team shares daily summaries, documents, and skills. Everyone’s chats and files stay
            private.
          </EmptyDescription>
        </EmptyHeader>
        <EmptyContent>
          <div className="flex flex-wrap justify-center gap-2">
            <Button disabled={busy} onClick={() => setDialog("create")}>
              New team
            </Button>
            <Button variant="outline" disabled={busy} onClick={() => setDialog("join")}>
              Join with code
            </Button>
          </div>
          <Button size="sm" variant="ghost" disabled={busy} onClick={refresh}>
            {requesting ? "Checking…" : "Check for invitations"}
          </Button>
        </EmptyContent>
      </Empty>
    );
  const hasList = teams.length > 0 || showHeld;
  return (
    <div className="@container flex min-h-0 flex-1">
      {hasList ? (
        <nav
          aria-label="Your teams"
          className="hidden w-56 shrink-0 flex-col overflow-y-auto border-r border-border bg-muted/30 px-2.5 py-3 @3xl:flex"
        >
          <p className="px-2.5 pb-2 text-xs font-medium text-muted-foreground">Your teams</p>
          <ul className="space-y-1">
            {teams.map((entry) => (
              <li key={entry.id}>
                <button
                  type="button"
                  aria-current={entry.id === selectedId ? "true" : undefined}
                  aria-disabled={busy}
                  className={cn(
                    "w-full cursor-pointer rounded-lg border px-2.5 py-2 text-left outline-none aria-disabled:cursor-wait focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
                    entry.id === selectedId
                      ? "border-border bg-card"
                      : "border-transparent hover:bg-accent/50",
                  )}
                  onClick={() => openTeam(entry.id)}
                >
                  <span className="block truncate text-sm font-medium">{entry.name}</span>
                  <span className="block text-xs text-muted-foreground">{teamDetail(entry)}</span>
                </button>
              </li>
            ))}
          </ul>
          <ul className="mt-auto space-y-0.5 border-t border-border pt-2">
            {actions.map(({ label, icon: Icon, count, open }) => (
              <li key={open}>
                <button
                  type="button"
                  className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-sm outline-none hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                  onClick={() => openDialog(open)}
                >
                  <Icon aria-hidden className="size-4 text-muted-foreground" />
                  <span className="flex-1">{label}</span>
                  {count === null ? null : (
                    <span className="text-xs text-muted-foreground tabular-nums">{count}</span>
                  )}
                </button>
              </li>
            ))}
          </ul>
        </nav>
      ) : null}
      <div className="flex min-w-0 flex-1 flex-col overflow-y-auto">
        {hasList ? (
          <div className="border-b border-border px-4 py-2 @3xl:hidden">
            <Menu>
              <MenuTrigger render={<Button variant="ghost" />}>
                <UsersIcon />
                Your teams
                <ChevronDownIcon />
              </MenuTrigger>
              <MenuPopup align="start">
                <MenuRadioGroup value={selectedId ?? ""} onValueChange={openTeam}>
                  {teams.map((entry) => (
                    <MenuRadioItem key={entry.id} value={entry.id} disabled={busy}>
                      {entry.name}
                    </MenuRadioItem>
                  ))}
                </MenuRadioGroup>
                {teams.length ? <MenuSeparator /> : null}
                {actions.map(({ label, icon: Icon, count, open }) => (
                  <MenuItem key={open} onClick={() => openDialog(open)}>
                    <Icon />
                    {count === null ? label : `${label} (${count})`}
                  </MenuItem>
                ))}
              </MenuPopup>
            </Menu>
          </div>
        ) : null}
        {notices}
        {main}
        {result ? (
          <div className="px-6 pb-6">
            <div className="max-w-5xl">
              <LeftoverTeamCopies
                copies={copies}
                readyTeamIds={
                  new Set(teams.filter(({ state }) => state === "ready").map(({ id }) => id))
                }
              />
            </div>
          </div>
        ) : null}
      </div>
      {dialog === "create" ? (
        <CreateTeamDialog
          creation={creation}
          requesting={requesting}
          error={error}
          onCreate={create}
          onCheck={checkCreation}
          onClose={() => setDialog(null)}
        />
      ) : dialog === "join" ? (
        <JoinTeamDialog busy={busy} error={error} run={run} onClose={() => setDialog(null)} />
      ) : dialog === "held" ? (
        <HeldTeamsDialog
          held={held}
          disabled={busy}
          onOpen={(teamId) => {
            setDialog(null);
            openTeam(teamId);
          }}
          onRecheck={openRecheck}
          onClose={() => setDialog(null)}
        />
      ) : null}
      <TeamReviewDialog
        copy={reviewCopy}
        busy={busy}
        error={reviewFailed ? error : null}
        onDismiss={() => setReview(null)}
        onConfirm={confirmReview}
        onRefresh={reviewFailed ? refreshAfterFailure : null}
      />
      <TeamReviewDialog
        copy={recheckCopy}
        busy={busy}
        error={recheckFailed ? error : null}
        onDismiss={() => setRecheck(null)}
        onConfirm={confirmRecheck}
        onRefresh={recheckFailed ? refreshAfterRecheck : null}
      />
    </div>
  );
}
