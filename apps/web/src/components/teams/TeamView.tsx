import { Tabs } from "@base-ui/react/tabs";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type {
  AccountProfile,
  EnvironmentId,
  ProjectId,
  TeamCommand,
  TeamProjectLink,
  TeamsResult,
} from "@t3tools/contracts";
import { ChevronDownIcon, PlusIcon } from "lucide-react";
import { type ComponentProps, type ReactNode, useState } from "react";
import { useNewThreadHandler } from "../../hooks/useHandleNewThread";
import { useProject } from "../../state/entities";
import { Alert, AlertAction, AlertDescription, AlertTitle } from "../ui/alert";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { RefreshIcon } from "../ui/refresh-icon";
import { AddTeamDocumentDialog } from "./AddTeamDocumentDialog";
import { ShareSkillsDialog } from "./ShareSkillsDialog";
import { type OpenTeamDocument, TeamDocumentDialog } from "./TeamDocumentDialog";
import { canRemoveTeamDocument, teamLibrary, type TeamLibraryDocument } from "./teamLibrary";
import { OtherTeamFiles, TeamDays, TeamDocumentList, TeamSkillList } from "./TeamLibraryCards";
import type { MembershipReviewTarget } from "./teamMembershipReview";
import type { TeamMemoryCopies } from "./TeamMemoryCopies";
import { TeamInvite, TeamInviteDialog, TeamPeople, TeamPeopleSummary } from "./TeamPeople";
import { LinkProjectDialog, useTeamProjectLinks } from "./TeamProjects";
import { TeamSettings } from "./TeamSettings";
import { TeamSetupDialog } from "./TeamSetup";
import { useTeamStorage } from "./TeamSharedStorage";
import { UseTeamSkillDialog } from "./ThreadTeamDialogs";

type Team = NonNullable<TeamsResult["team"]>;

/** A team's name, what it is doing here, and its actions. */
export function TeamHeading({
  name,
  status,
  children,
}: {
  name: string;
  status: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2">
      <h2 className="min-w-56 flex-1 truncate text-xl font-semibold tracking-tight">{name}</h2>
      {status ? (
        <p className="basis-full text-sm text-muted-foreground sm:order-last">{status}</p>
      ) : null}
      {children ? <div className="flex flex-wrap items-center gap-2">{children}</div> : null}
    </div>
  );
}

/** Acts on the team's linked project, asking which one when it has several. */
function ProjectButton({
  links,
  onChoose,
  children,
  ...button
}: {
  links: readonly TeamProjectLink[];
  onChoose: (projectId: ProjectId) => void;
} & Omit<ComponentProps<typeof Button>, "onClick">) {
  const [only, another] = links;
  if (!only) return null;
  if (!another)
    return (
      <Button {...button} onClick={() => onChoose(only.projectId)}>
        {children}
      </Button>
    );
  return (
    <Menu>
      <MenuTrigger render={<Button {...button} />}>
        {children}
        <ChevronDownIcon />
      </MenuTrigger>
      <MenuPopup align="end">
        {links.map((link) => (
          <MenuItem key={link.projectId} onClick={() => onChoose(link.projectId)}>
            In {link.projectTitle}
          </MenuItem>
        ))}
      </MenuPopup>
    </Menu>
  );
}

const TABS = ["overview", "library", "people", "settings"] as const;
type Tab = (typeof TABS)[number];
const tabLabels: Readonly<Record<Tab, string>> = {
  overview: "Overview",
  library: "Documents & skills",
  people: "People",
  settings: "Settings",
};

type OpenDialog =
  | { readonly kind: "invite" }
  | { readonly kind: "add" }
  | { readonly kind: "share"; readonly projectId: ProjectId }
  | { readonly kind: "link"; readonly projectId: ProjectId | null }
  | { readonly kind: "document"; readonly document: OpenTeamDocument }
  | { readonly kind: "use"; readonly projectId: ProjectId; readonly path: string };

/**
 * A ready team: its shared work, people, and settings. Keyed by team and folder within one
 * signed-in account, so a change of either discards it.
 */
export function ReadyTeam({
  environmentId,
  profile,
  team,
  linkProjectId,
  copies,
  busy,
  error,
  invitationCode,
  settingUp,
  onSettingUpChange,
  onAccessChange,
  run,
  onReview,
  onRefresh,
}: {
  environmentId: EnvironmentId;
  profile: AccountProfile;
  team: Team;
  /** A project someone came here to link. */
  linkProjectId: ProjectId | null;
  copies: TeamMemoryCopies;
  busy: boolean;
  /** The last team change that failed. */
  error: string | null;
  invitationCode: string | null;
  settingUp: boolean;
  onSettingUpChange: (open: boolean) => void;
  /** Microsoft was connected or a project's link changed, so local copies may have too. */
  onAccessChange: () => void;
  run: (command: TeamCommand) => Promise<boolean>;
  onReview: (target: MembershipReviewTarget) => void;
  onRefresh: () => void;
}) {
  const storage = useTeamStorage(environmentId, team.id, onAccessChange);
  const projects = useTeamProjectLinks(environmentId, team.id, onAccessChange);
  const startThread = useNewThreadHandler();
  const [tab, setTab] = useState<Tab>("overview");
  const [dialog, setDialog] = useState<OpenDialog | null>(null);
  const [linkWaiting, setLinkWaiting] = useState(true);
  const toLink = useProject(
    linkProjectId && linkWaiting ? { environmentId, projectId: linkProjectId } : null,
  );
  const close = () => setDialog(null);
  const links = projects.links ?? [];
  const [link, anotherLink] = links;
  const canWrite = team.role !== "reader" || team.canManage;
  const ready = !busy;
  const status = storage.state?.status;
  const connected = status === "connected";
  const { listing } = storage;
  const library = listing ? teamLibrary(listing.files, team.members, profile.email) : null;
  const loading = library === null && storage.busy && (status === undefined || connected);
  const count = library ? library.documents.length + library.skills.length : null;
  const counts: Partial<Record<Tab, number | null>> = {
    library: count,
    people: team.members.length,
  };
  const openDocument = ({ path, title, kind, author }: TeamLibraryDocument) =>
    setDialog({ kind: "document", document: { path, title, kind, author } });
  const skillUser = (path: string) => (projectId: ProjectId) =>
    setDialog({ kind: "use", projectId, path });
  const add =
    canWrite && connected ? (
      <Button size="sm" variant="ghost-muted" onClick={() => setDialog({ kind: "add" })}>
        Add
      </Button>
    ) : null;
  const share =
    canWrite && connected ? (
      <ProjectButton
        links={links}
        size="sm"
        variant="ghost-muted"
        onChoose={(projectId) => setDialog({ kind: "share", projectId })}
      >
        Share
      </ProjectButton>
    ) : null;
  const skillAction = (skill: TeamLibraryDocument) =>
    skill.warning ? null : (
      <ProjectButton
        links={links}
        size="sm"
        variant="outline"
        aria-label={`Use ${skill.title}`}
        onChoose={skillUser(skill.path)}
      >
        Use
      </ProjectButton>
    );
  const invite = team.canManage
    ? { environmentId, profile, team, ready, error, invitationCode, run }
    : null;
  const unconnected =
    connected || status === undefined ? null : (
      <Alert role="status">
        <AlertTitle>
          {status === "not-configured"
            ? "Microsoft isn’t set up here yet"
            : listing
              ? "Microsoft needs to be connected again"
              : `Finish setting up ${team.name}`}
        </AlertTitle>
        <AlertDescription>
          {status === "not-configured"
            ? "Your administrator needs to finish the Microsoft storage connection for this environment."
            : projects.links?.length === 0
              ? "Connect Microsoft and get a project for this team. Until then, nothing here is shared with it."
              : "Connect Microsoft to open the team’s files. Until then, your work in the team’s project waits here and isn’t shared."}
        </AlertDescription>
        {status === "not-configured" ? null : (
          <AlertAction>
            <Button size="sm" onClick={() => onSettingUpChange(true)}>
              {listing ? "Connect Microsoft" : "Finish setup"}
            </Button>
          </AlertAction>
        )}
      </Alert>
    );
  const problem = storage.error ? (
    <Alert variant="error">
      <AlertDescription>{storage.error}</AlertDescription>
      <AlertAction>
        <Button
          size="sm"
          variant="outline"
          disabled={storage.busy}
          onClick={() => void storage.run({ action: "status", teamId: team.id })}
        >
          Try again
        </Button>
      </AlertAction>
    </Alert>
  ) : null;
  const notices = (
    <>
      {unconnected}
      {problem}
      {loading ? (
        <p role="status" className="text-sm text-muted-foreground">
          Opening the team’s files…
        </p>
      ) : null}
    </>
  );
  return (
    <Tabs.Root
      value={tab}
      onValueChange={(value) => setTab(TABS.find((entry) => entry === value) ?? "overview")}
    >
      <div className="border-b border-border px-6 pt-5">
        <div className="max-w-5xl space-y-4">
          <TeamHeading
            name={team.name}
            status={
              projects.links === null || unconnected ? null : link ? (
                <>
                  Work in{" "}
                  {anotherLink
                    ? `${links.length} linked projects`
                    : `the ${link.projectTitle} project`}{" "}
                  is shared as daily summaries. Chats and files stay private.
                </>
              ) : (
                "Nothing is shared yet. A team project shares its work as daily summaries."
              )
            }
          >
            <Button
              size="icon"
              variant="ghost"
              disabled={busy}
              aria-label="Refresh team"
              onClick={() => {
                onRefresh();
                void projects.apply({ action: "list", teamId: team.id });
                void storage.run({
                  action: connected ? "list-files" : "status",
                  teamId: team.id,
                });
              }}
            >
              <RefreshIcon refreshing={busy || storage.reading} />
            </Button>
            {invite ? (
              <div className="max-sm:hidden">
                <Button
                  variant="outline"
                  disabled={!ready}
                  onClick={() => setDialog({ kind: "invite" })}
                >
                  Invite
                </Button>
              </div>
            ) : null}
            {canWrite && connected ? (
              <Menu>
                <MenuTrigger render={<Button variant="outline" />}>
                  Add content
                  <ChevronDownIcon />
                </MenuTrigger>
                <MenuPopup align="end">
                  <MenuItem onClick={() => setDialog({ kind: "add" })}>Write a document</MenuItem>
                  {links.map(({ projectId, projectTitle }) => (
                    <MenuItem
                      key={projectId}
                      onClick={() => setDialog({ kind: "share", projectId })}
                    >
                      Share a skill{anotherLink ? ` from ${projectTitle}` : ""}
                    </MenuItem>
                  ))}
                </MenuPopup>
              </Menu>
            ) : null}
            {projects.links?.length === 0 ? (
              <Button disabled={projects.busy} onClick={() => void projects.makeProject(team.name)}>
                {projects.making ? "Making the project…" : "Make a team project"}
              </Button>
            ) : (
              <ProjectButton
                links={links}
                onChoose={(projectId) =>
                  void startThread(scopeProjectRef(environmentId, projectId))
                }
              >
                <PlusIcon />
                New thread
              </ProjectButton>
            )}
          </TeamHeading>
          <Tabs.List
            aria-label={`${team.name} sections`}
            className="-mb-px flex gap-6 overflow-x-auto"
          >
            {TABS.map((value) => (
              <Tabs.Tab
                key={value}
                value={value}
                className="shrink-0 cursor-pointer border-b-2 border-transparent pt-1 pb-2.5 text-sm font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset data-active:border-foreground data-active:text-foreground"
              >
                {tabLabels[value]}
                {counts[value] == null ? null : (
                  <span className="ms-1.5 font-normal text-muted-foreground tabular-nums">
                    {counts[value]}
                  </span>
                )}
              </Tabs.Tab>
            ))}
          </Tabs.List>
        </div>
      </div>
      <div className="px-6 py-6">
        <div className="@container max-w-5xl">
          <Tabs.Panel value="overview" className="space-y-4 outline-none">
            {toLink && projects.links && !links.some((entry) => entry.projectId === toLink.id) ? (
              <Alert variant="info" role="status">
                <AlertTitle>
                  Link {toLink.title} to {team.name}?
                </AlertTitle>
                <AlertDescription>
                  New work in it would be summarized for the team each day.
                </AlertDescription>
                <AlertAction>
                  <Button size="sm" variant="ghost" onClick={() => setLinkWaiting(false)}>
                    Not now
                  </Button>
                  <Button
                    size="sm"
                    onClick={() => setDialog({ kind: "link", projectId: toLink.id })}
                  >
                    Link project
                  </Button>
                </AlertAction>
              </Alert>
            ) : null}
            {projects.error ? (
              <p role="alert" className="text-sm text-destructive">
                {projects.error}
              </p>
            ) : null}
            {notices}
            {library && listing ? (
              <>
                <TeamDays
                  days={library.days}
                  now={listing.at}
                  onOpen={(document) => setDialog({ kind: "document", document })}
                />
                <div className="grid items-start gap-4 @3xl:grid-cols-2">
                  <TeamDocumentList
                    documents={library.documents}
                    now={listing.at}
                    limit={4}
                    action={add}
                    onOpen={openDocument}
                    onShowAll={() => setTab("library")}
                  />
                  <TeamSkillList
                    skills={library.skills}
                    limit={4}
                    action={share}
                    skillAction={skillAction}
                    onOpen={openDocument}
                    onShowAll={() => setTab("library")}
                  />
                </div>
              </>
            ) : null}
            <TeamPeopleSummary team={team} onOpen={() => setTab("people")} />
          </Tabs.Panel>
          <Tabs.Panel value="library" className="space-y-4 outline-none">
            {notices}
            {library && listing ? (
              <>
                <TeamDocumentList
                  documents={library.documents}
                  now={listing.at}
                  action={add}
                  onOpen={openDocument}
                />
                <TeamSkillList
                  skills={library.skills}
                  action={share}
                  skillAction={skillAction}
                  onOpen={openDocument}
                />
                <OtherTeamFiles files={library.others} />
              </>
            ) : null}
          </Tabs.Panel>
          <Tabs.Panel value="people" className="space-y-4 outline-none">
            <TeamPeople
              team={team}
              profile={profile}
              owner={team.canManage}
              ready={ready}
              onReview={onReview}
              onInvite={() => setDialog({ kind: "invite" })}
            />
          </Tabs.Panel>
          <Tabs.Panel value="settings" className="space-y-4 outline-none">
            <TeamSettings
              team={team}
              profile={profile}
              owner={team.canManage}
              ready={ready}
              storage={storage}
              projects={projects}
              copies={copies}
              run={run}
              onReview={onReview}
              onLink={() => setDialog({ kind: "link", projectId: null })}
            />
          </Tabs.Panel>
        </div>
      </div>
      {settingUp ? (
        <TeamSetupDialog
          environmentId={environmentId}
          team={team}
          linkProjectId={linkProjectId}
          storage={storage}
          projects={projects}
          invite={invite ? <TeamInvite {...invite} /> : null}
          onClose={() => onSettingUpChange(false)}
        />
      ) : null}
      {dialog?.kind === "invite" && invite ? (
        <TeamInviteDialog {...invite} onClose={close} />
      ) : dialog?.kind === "add" ? (
        <AddTeamDocumentDialog
          environmentId={environmentId}
          teamId={team.id}
          teamName={team.name}
          storage={storage}
          onClose={close}
        />
      ) : dialog?.kind === "share" ? (
        <ShareSkillsDialog
          environmentId={environmentId}
          projectId={dialog.projectId}
          teamId={team.id}
          teamName={team.name}
          onClose={close}
          onShared={() => void storage.refresh()}
        />
      ) : dialog?.kind === "link" ? (
        <LinkProjectDialog
          environmentId={environmentId}
          teamId={team.id}
          teamName={team.name}
          initialProjectId={dialog.projectId}
          projects={projects}
          onClose={close}
        />
      ) : dialog?.kind === "document" ? (
        <TeamDocumentDialog
          environmentId={environmentId}
          teamId={team.id}
          opened={dialog.document}
          canWrite={canWrite}
          canRemove={canRemoveTeamDocument(team, profile, dialog.document)}
          storage={storage}
          skillAction={
            dialog.document.kind === "skill" ? (
              <ProjectButton links={links} onChoose={skillUser(dialog.document.path)}>
                Use in a new thread
              </ProjectButton>
            ) : null
          }
          onClose={close}
        />
      ) : dialog?.kind === "use" ? (
        <UseTeamSkillDialog
          environmentId={environmentId}
          projectId={dialog.projectId}
          path={dialog.path}
          onClose={close}
        />
      ) : null}
    </Tabs.Root>
  );
}
