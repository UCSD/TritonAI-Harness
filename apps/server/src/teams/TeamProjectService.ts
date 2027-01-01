// @effect-diagnostics nodeBuiltinImport:off - Synchronous SHA-256 document fingerprints and campus identity keys use Node crypto.
import * as ExperimentalTeams from "./experimentalTeams.ts";
import {
  type AccountStatus,
  type OrchestrationV2Command,
  formatTeamContext,
  hasHiddenTeamText,
  MAX_TEAM_PROJECT_SKILL_CHARS,
  MAX_TEAM_MESSAGE_REFERENCES,
  MAX_TEAM_PROJECT_SKILLS,
  ProjectId,
  type StuckTeamProjectLink,
  ServerAccountError,
  type TeamContextKind,
  type ThreadId,
  type TeamProjectCommand,
  type TeamProjectLink,
  type TeamProjectResult,
  type TeamProjectSkill,
  type TeamCommand,
  teamNoteHeader,
  teamSkillFilesLine,
  TeamStorage,
  type TeamStorageCommand,
  type TeamStorageStatus,
  TeamsError,
  type TeamsResult,
} from "@t3tools/contracts";
import * as NodeCrypto from "node:crypto";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { AccountService } from "../auth/AccountService.ts";
import { ServerSecretStore } from "../auth/ServerSecretStore.ts";
import { TeamMirrorHost } from "../memory/sync/teamMirror.ts";
import { TeamDailyHost } from "../memory/teamDailySource.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import * as TeamMessageGate from "./TeamMessageGate.ts";
import { makeTeamDailySource } from "./teamDailyAdapter.ts";
import { TeamLocalSkills } from "./TeamLocalSkills.ts";
import { identityOf as mirrorIdentityOf, makeTeamMemoryMirror } from "./teamMemoryMirror.ts";
import { makeTeamSharedSkills, patchOf, versionOf } from "./teamSharedSkills.ts";
import {
  changedScripts,
  describeSkillFiles,
  scriptsFingerprint,
  type SkillFile,
  unpackSkillFiles,
} from "./teamSkillFiles.ts";
import { TeamSkillStore } from "./TeamSkillStore.ts";
import { TeamStorageService } from "./TeamStorageService.ts";

const MAX_LINKS = 500;
const SECRET_NAME = "team-project-links";
const Link = Schema.Struct({
  projectId: ProjectId,
  teamId: Schema.String,
  storage: TeamStorage,
  linkedAt: Schema.String,
  /**
   * When work in the project began being shared with the team's daily memory: when it was
   * linked, or for a link made before automatic sharing, when Harness first saw it afterwards.
   */
  sharingSince: Schema.optionalKey(Schema.String),
});
type Link = typeof Link.Type;
const Links = Schema.fromJsonString(Schema.Array(Link).check(Schema.isMaxLength(MAX_LINKS)));
const sameLink = (a: Link, b: Link | undefined) =>
  b !== undefined &&
  a.projectId === b.projectId &&
  a.teamId === b.teamId &&
  a.linkedAt === b.linkedAt &&
  a.storage.tenantId === b.storage.tenantId &&
  a.storage.siteId === b.storage.siteId &&
  a.storage.driveId === b.storage.driveId &&
  a.storage.folderId === b.storage.folderId;
const decodeLinks = Schema.decodeUnknownEffect(Links);
const ACCOUNT_SECRET_NAME = "team-memory-account";
/** The campus session whose account shares and copies team memory in this environment. */
const MemoryAccount = Schema.fromJsonString(
  Schema.Struct({
    sessionId: Schema.String,
    identity: Schema.String,
    /** When the identity became the Teams account here; its work is shared from then on. */
    since: Schema.optionalKey(Schema.String),
  }),
);
const decodeMemoryAccount = Schema.decodeUnknownEffect(MemoryAccount);
const encodeMemoryAccount = Schema.encodeEffect(MemoryAccount);
const encodeLinks = Schema.encodeEffect(Links);
const ENABLED_SECRET_NAME = "team-project-skills";
const MAX_ENABLED = 2_000;
/** How often shared skills are compared with their files; unchanged ones cost no requests. */
const SKILL_SYNC_INTERVAL = "20 seconds";
/** Earlier versions read to show what changed since the user last looked at a skill. */
const MAX_CHANGE_LOOKBACK = 10;
/**
 * A skill one campus identity turned on for one project. It applies only while the project keeps
 * the exact link it was turned on under, with whatever text the team's copy has at each message,
 * unless that comes with scripts they haven't allowed.
 */
const Enabled = Schema.Struct({
  /** The caller's author-folder id: sha256 of `[issuer, subject]`, as the membership service names it. */
  identity: Schema.String,
  link: Link,
  path: Schema.String,
  /** SHA-256 hex of the document text the user last looked at. */
  version: Schema.String,
  title: Schema.String,
  chars: Schema.Int,
  approvedAt: Schema.String,
  /**
   * What messages last got: the document's version, the fingerprint of its files, and that of only
   * the scripts, which the user allowed. It stays in use while newer scripts wait for their OK.
   */
  inUse: Schema.optionalKey(
    Schema.Struct({
      version: Schema.String,
      files: Schema.optionalKey(Schema.String),
      scripts: Schema.optionalKey(Schema.String),
    }),
  ),
});
type Enabled = typeof Enabled.Type;
const EnabledList = Schema.fromJsonString(
  Schema.Array(Enabled).check(Schema.isMaxLength(MAX_ENABLED)),
);
const decodeEnabled = Schema.decodeUnknownEffect(EnabledList);
const encodeEnabled = Schema.encodeEffect(EnabledList);
const identityOf = (profile: { issuer: string; subject: string }) =>
  NodeCrypto.createHash("sha256")
    .update(JSON.stringify([profile.issuer, profile.subject]))
    .digest("base64url");
/** Losing the team itself, as opposed to failing to check it. */
const lostTeam = (error: TeamsError) =>
  !ExperimentalTeams.isExperimentPaused(error) &&
  (error.code === "not_found" || error.code === "forbidden");
const failure = (message: string) => new TeamsError({ code: "unavailable", message });
const notLinked = () =>
  new TeamsError({
    code: "not_found",
    message: "This project is not linked to a team you can open. Link it from Teams.",
  });
/** The project was linked to another team after the caller chose what to share with the first. */
const otherTeam = () =>
  new TeamsError({
    code: "conflict",
    message:
      "This project is linked to a different team now, so nothing was shared. Reopen it to see which.",
  });
const storageUnavailable = (status: TeamStorageStatus["status"]) =>
  new TeamsError({
    code: "unavailable",
    message:
      status === "not-configured"
        ? "Microsoft storage is not set up for this environment yet."
        : "Connect Microsoft in Teams → your team, then try again.",
  });
/** Complete wrappers emitted by formatTeamContext; ordinary mentions of tag names are prose. */
const teamContextBlocks = (text: string) => {
  const opening =
    /<team-(memory|skill) team="[^"\r\n]*" (note|skill)="[^"\r\n]*"(?: version="[a-f0-9]{12}")?>\r?\n/gu;
  const blocks: string[] = [];
  // A kind with no closing tag left is never searched for again, so any text takes linear time.
  const unclosed = new Set<string>();
  for (let match = opening.exec(text); match; match = opening.exec(text)) {
    const [, kind, attribute] = match;
    if (unclosed.has(kind!)) continue;
    const closing = `\n</team-${kind}>`;
    const end = text.indexOf(closing, opening.lastIndex);
    if (end < 0) {
      unclosed.add(kind!);
      continue;
    }
    opening.lastIndex = end + closing.length;
    if (attribute === (kind === "memory" ? "note" : "skill"))
      blocks.push(text.slice(match.index, opening.lastIndex));
  }
  return blocks;
};
const teamContextHeader = (block: string) => block.split("\n", 1)[0]?.replace(/\r$/u, "") ?? "";
const folders = { memory: "Memory", skill: "Skills" } as const;
/** Documents a project's memory or skill list titles; the rest show their titles once previewed. */
const LIST_SUMMARIES = 20;
/** The same for a team's whole folder, whose page shows recent daily memory too. */
const TEAM_LIST_SUMMARIES = 40;
/** The one top-level team folder a project command may touch; the contract pins its path too. */
const folderOf = (
  command: Extract<TeamProjectCommand, { projectId: ProjectId }>,
): (typeof folders)[TeamContextKind] | null =>
  command.action.startsWith("skill-")
    ? folders.skill
    : command.action.startsWith("memory-")
      ? folders.memory
      : null;
const wrongFolder = () =>
  new TeamsError({
    code: "invalid_request",
    message: "Only this team's memory notes and skills can be opened here.",
  });
const hiddenSkillText = () =>
  new TeamsError({
    code: "invalid_request",
    message:
      "This skill contains hidden or control characters, so Harness won't use it. Ask its author to remove them in Teams → Documents & skills.",
  });
type Issued = TeamMessageGate.Reference;
/** An enabled skill as checked for one request, with the team's text when it can be used. */
interface CheckedSkill {
  readonly skill: TeamProjectSkill;
  readonly text?: string;
  /** Its files, unpacked for the agent, when it has some. */
  readonly files?: { readonly digest: string; readonly folder: string };
}
const encodeText = (text: string) => new TextEncoder().encode(text);
const decodeText = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
/** A skill's text without the line naming its files, which would only show as a changed number. */
const withoutFiles = (text: string) => {
  const { files } = teamNoteHeader(text);
  return files ? text.replace(`\n\n${teamSkillFilesLine(files)}`, "") : text;
};
const useOf = (version: string, digest: string | undefined, files: readonly SkillFile[]) => {
  const scripts = scriptsFingerprint(files);
  return { version, ...(digest ? { files: digest } : {}), ...(scripts ? { scripts } : {}) };
};

/**
 * Links a local Harness project to one team. The link is local metadata, not a filesystem boundary:
 * every call reresolves the team from this record and rechecks the caller's campus identity,
 * membership, role, and exact storage root. See docs/internals/team-memory.md.
 */
export class TeamProjectService extends Context.Service<
  TeamProjectService,
  {
    /**
     * A membership command, answered by the membership service. A team any answer shows as
     * archived is unlinked from every project on this environment, as `unbind` does.
     */
    readonly teams: (
      sessionId: string,
      command: TeamCommand,
    ) => Effect.Effect<TeamsResult, TeamsError>;
    /** A shared storage command. Connecting Microsoft also shares the daily work that waited for it. */
    readonly executeStorage: (
      sessionId: string,
      command: TeamStorageCommand,
    ) => Effect.Effect<TeamStorageStatus, TeamsError>;
    readonly execute: (
      sessionId: string,
      command: TeamProjectCommand,
    ) => Effect.Effect<TeamProjectResult, TeamsError>;
    /** Rechecks server-issued references, including edited draft references and queued edits. */
    readonly authorizeOutgoingCommand: (
      sessionId: string,
      command: OrchestrationV2Command,
    ) => Effect.Effect<void, TeamsError>;
    /**
     * Authorizes a client's message, then adds the skills its sender approved for the project, each
     * rechecked now. A lost, changed, or removed skill is left out; a check that can't complete
     * fails the send. Slash commands pass unchanged. A launch names its project, since its thread
     * doesn't exist yet.
     */
    readonly prepareOutgoingCommand: (
      sessionId: string,
      command: OrchestrationV2Command,
      launchProjectId?: ProjectId,
    ) => Effect.Effect<OrchestrationV2Command, TeamsError>;
    /** Campus sign-out, which also removes the local team copies read through this session. */
    readonly signOutAccount: (
      sessionId: string,
    ) => Effect.Effect<AccountStatus, ServerAccountError>;
    /** Publishes edits to skills users here share with a team. Runs on a schedule. */
    readonly syncSharedSkills: Effect.Effect<void>;
  }
>()("t3/teams/TeamProjectService") {}

export const make = Effect.gen(function* () {
  const teamsAccess = yield* ExperimentalTeams.makeAccess;
  const account = yield* AccountService;
  const storage = yield* TeamStorageService;
  const secrets = yield* ServerSecretStore;
  const projects = yield* ProjectService;
  const projections = yield* ProjectionStoreV2;
  const gate = yield* TeamMessageGate.TeamMessageGate;
  const lock = yield* Semaphore.make(1);
  const host = yield* TeamMirrorHost;
  const daily = yield* TeamDailyHost;
  const localSkills = yield* TeamLocalSkills;
  const skillStore = yield* TeamSkillStore;

  const readLinks = secrets.get(SECRET_NAME).pipe(
    Effect.flatMap((value) =>
      Option.isSome(value)
        ? decodeLinks(new TextDecoder().decode(value.value))
        : Effect.succeed([] as readonly Link[]),
    ),
    Effect.mapError(() => failure("Team project links could not be read securely.")),
  );
  const writeLinks = (links: readonly Link[]) =>
    encodeLinks(links).pipe(
      Effect.flatMap((encoded) => secrets.set(SECRET_NAME, new TextEncoder().encode(encoded))),
      Effect.mapError(() => failure("Team project links could not be saved securely.")),
    );
  const readMemoryAccount = secrets.get(ACCOUNT_SECRET_NAME).pipe(
    Effect.flatMap((value) =>
      Option.isSome(value)
        ? decodeMemoryAccount(new TextDecoder().decode(value.value)).pipe(Effect.asSome)
        : Effect.succeedNone,
    ),
    Effect.map(Option.getOrNull),
    Effect.mapError(() => failure("The Teams account for team memory could not be read.")),
  );
  /**
   * Makes a signed-in session the one team memory uses here. Another account only takes over
   * once the current one's session is no longer signed in as that account.
   */
  const noteAccount = Effect.fn("TeamProjectService.noteAccount")(
    function* (sessionId: string) {
      const status = yield* account.getStatus(sessionId);
      if (status.status !== "signed-in" || !status.profile) return;
      const identity = mirrorIdentityOf(status.profile);
      const current = yield* readMemoryAccount;
      if (current?.sessionId === sessionId && current.identity === identity) return;
      if (current && current.identity !== identity) {
        const holder = yield* account.getStatus(current.sessionId).pipe(Effect.option);
        if (
          Option.isSome(holder) &&
          holder.value.status === "signed-in" &&
          holder.value.profile &&
          mirrorIdentityOf(holder.value.profile) === current.identity
        )
          return;
      }
      // The same person on a newer session keeps their start; anyone else starts now, so work
      // done here before they became the Teams account is never shared as theirs.
      const since =
        current?.identity === identity && current.since !== undefined
          ? current.since
          : DateTime.formatIso(yield* DateTime.now);
      const encoded = yield* encodeMemoryAccount({ sessionId, identity, since });
      yield* secrets.set(ACCOUNT_SECRET_NAME, new TextEncoder().encode(encoded));
    },
    (effect) => Effect.ignore(effect),
  );
  const mirrors = yield* makeTeamMemoryMirror({
    account,
    storage,
    secrets,
    host,
    memoryAccount: readMemoryAccount,
  });
  const sharedSkills = yield* makeTeamSharedSkills({
    account,
    storage,
    secrets,
    local: localSkills,
    memoryAccount: readMemoryAccount,
    storageUnavailable,
  });
  /** Stops updating skills shared with teams no project here is linked to anymore. */
  const stopUnlinkedSharing = (teamIds: readonly string[], links: readonly Link[]) => {
    const unlinked = teamIds.filter((teamId) => !links.some((link) => link.teamId === teamId));
    return unlinked.length === 0
      ? Effect.void
      : Effect.asVoid(sharedSkills.forget((skill) => unlinked.includes(skill.teamId)));
  };
  /**
   * Links with when each began sharing, for projects that still exist. A link made before
   * automatic sharing starts sharing now: earlier work in it is never shared.
   */
  const dailyLinks = Effect.gen(function* () {
    let links = yield* readLinks;
    if (links.some((link) => link.sharingSince === undefined)) {
      const since = DateTime.formatIso(yield* DateTime.now);
      links = yield* lock.withPermits(1)(
        Effect.gen(function* () {
          const current = yield* readLinks;
          const next = current.map((link) =>
            link.sharingSince === undefined ? { ...link, sharingSince: since } : link,
          );
          yield* writeLinks(next);
          return next;
        }),
      );
    }
    const result = [];
    for (const link of links)
      if (yield* activeProject(link.projectId as ProjectId))
        result.push({ ...link, sharingSince: link.sharingSince ?? link.linkedAt });
    return result;
  });
  /**
   * Starts sharing with these teams over, at `since` or when the links are next used to share. Work
   * done while the account was out of a team is never shared, as if the project were linked again.
   */
  const restartSharing = Effect.fn("TeamProjectService.restartSharing")(function* (
    teamIds: readonly string[],
    since?: string,
  ) {
    yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const links = yield* readLinks;
        const restarted = (link: Link) =>
          teamIds.includes(link.teamId) && link.sharingSince !== since;
        if (!links.some(restarted)) return;
        yield* writeLinks(
          links.map((link) => {
            if (!restarted(link)) return link;
            const { sharingSince: _sharingSince, ...kept } = link;
            return since === undefined ? kept : { ...kept, sharingSince: since };
          }),
        );
      }),
    );
  });
  yield* daily.attach(
    makeTeamDailySource({
      account,
      storage,
      memoryAccount: readMemoryAccount,
      links: dailyLinks,
      accessLost: (teamIds) => restartSharing(teamIds).pipe(Effect.ignore),
    }),
  );
  const readEnabled = secrets.get(ENABLED_SECRET_NAME).pipe(
    Effect.flatMap((value) =>
      Option.isSome(value)
        ? decodeEnabled(new TextDecoder().decode(value.value))
        : Effect.succeed([] as readonly Enabled[]),
    ),
    Effect.mapError(() => failure("Team skill settings could not be read securely.")),
  );
  const writeEnabled = (entries: readonly Enabled[]) =>
    encodeEnabled(entries).pipe(
      Effect.flatMap((encoded) =>
        secrets.set(ENABLED_SECRET_NAME, new TextEncoder().encode(encoded)),
      ),
      Effect.mapError(() => failure("Team skill settings could not be saved securely.")),
    );
  /**
   * Removes saved text and files that no skill someone has on uses, and that no message the user
   * recently added a skill to points an agent to. `signedOut`'s don't count.
   */
  const tidySkills = Effect.fn("TeamProjectService.tidySkills")(
    function* (signedOut?: string) {
      const inUse = (yield* readEnabled)
        .filter((entry) => entry.identity !== signedOut)
        .flatMap(({ inUse }) =>
          inUse ? [inUse.version, ...(inUse.files ? [inUse.files] : [])] : [],
        );
      const links = yield* readLinks;
      const attached = (yield* gate.recent)
        .filter(
          (entry) =>
            !entry.applied &&
            identityOf(entry) !== signedOut &&
            links.some(
              (link) => link.projectId === entry.projectId && link.teamId === entry.link.teamId,
            ),
        )
        .flatMap(({ files }) => (files ? [files] : []));
      yield* skillStore.keepOnly(new Set([...inUse, ...attached]));
    },
    (effect, _signedOut?: string) => effect.pipe(Effect.ignore),
  );
  yield* tidySkills();
  /** Turns off the matching skills; callers hold `lock`. */
  const removeEnabled = Effect.fn("TeamProjectService.removeEnabled")(function* (
    matches: (entry: Enabled) => boolean,
  ) {
    const entries = yield* readEnabled;
    const next = entries.filter((entry) => !matches(entry));
    if (next.length === entries.length) return;
    yield* writeEnabled(next);
    yield* tidySkills();
  });
  const activeProject = (projectId: ProjectId) =>
    projects.getById(projectId).pipe(
      Effect.mapError(() => failure("Harness projects could not be read.")),
      Effect.map(Option.getOrNull),
    );
  /**
   * Unlinks every project on this environment from the archived teams and turns off the skills
   * anyone turned on under those links. Archiving is team-wide, so one member's answer is enough.
   */
  const detachArchived = (teamIds: readonly string[]) =>
    teamIds.length === 0
      ? Effect.void
      : lock.withPermits(1)(
          Effect.gen(function* () {
            const links = yield* readLinks;
            const next = links.filter((link) => !teamIds.includes(link.teamId));
            if (next.length !== links.length) yield* writeLinks(next);
            yield* removeEnabled((entry) => teamIds.includes(entry.link.teamId));
            yield* stopUnlinkedSharing(teamIds, next);
          }),
        );
  const teams = Effect.fn("TeamProjectService.teams")(function* (
    sessionId: string,
    command: TeamCommand,
  ) {
    yield* teamsAccess.requireEnabled;
    const result = yield* account.teams(sessionId, command);
    yield* teamsAccess.requireEnabled;
    yield* noteAccount(sessionId);
    yield* detachArchived(
      [...result.teams, ...(result.team ? [result.team] : [])]
        .filter((team) => team.state === "archived")
        .map((team) => team.id),
    );
    // Only the account whose work is shared here restarts it; another session's teams don't matter.
    if ((yield* readMemoryAccount)?.sessionId === sessionId) {
      if (command.action === "list") {
        const member = new Set(result.teams.map((team) => team.id));
        const links = yield* readLinks;
        yield* restartSharing(
          links.map((link) => link.teamId).filter((teamId) => !member.has(teamId)),
        );
      }
      if ((command.action === "accept" || command.action === "accept-pending") && result.team)
        yield* restartSharing([result.team.id], DateTime.formatIso(yield* DateTime.now));
    }
    return result;
  });
  const archived = () => new TeamsError({ code: "not_found", message: "This team was archived." });
  /** Membership for the exact requested team; non-members get the same answer as unknown teams. */
  const readyTeam = Effect.fn("TeamProjectService.readyTeam")(function* (
    sessionId: string,
    teamId: string,
  ) {
    const team = (yield* account.teams(sessionId, { action: "get", teamId })).team;
    if (!team || team.id !== teamId)
      return yield* new TeamsError({
        code: "not_found",
        message: "This team is not available to your account.",
      });
    if (team.state === "archived") {
      yield* detachArchived([teamId]);
      return yield* archived();
    }
    if (team.state !== "ready" || !team.storage)
      return yield* failure("The team's private folder is not ready.");
    return { ...team, storage: team.storage };
  });
  const listFor = Effect.fn("TeamProjectService.listFor")(function* (
    team: Pick<TeamsResult["teams"][number], "id" | "name" | "role">,
    links: readonly Link[],
  ) {
    const result: TeamProjectLink[] = [];
    for (const link of links) {
      if (link.teamId !== team.id) continue;
      const project = yield* activeProject(link.projectId as ProjectId);
      if (project)
        result.push({
          projectId: project.id,
          projectTitle: project.title,
          teamId: link.teamId,
          teamName: team.name,
          linkedAt: link.linkedAt,
          ...(team.role === "reader" ? { readOnly: true } : {}),
        });
    }
    return result;
  });

  const signedInProfile = (sessionId: string) =>
    account.getStatus(sessionId).pipe(
      Effect.mapError(() => failure("Your UC San Diego account could not be verified.")),
      Effect.flatMap((status) =>
        status.status === "signed-in" && status.profile
          ? Effect.succeed(status.profile)
          : Effect.fail(
              new TeamsError({
                code: "sign_in_required",
                message: "Sign in with UC San Diego to use team memory.",
              }),
            ),
      ),
    );
  const linkFor = (projectId: string) =>
    readLinks.pipe(Effect.map((links) => links.find((entry) => entry.projectId === projectId)));
  const memoryChanged = () =>
    new TeamsError({
      code: "conflict",
      message: "Team access changed while this was checked. Try again.",
    });
  /**
   * Whether this session can still send an issued block: signed in, the project still linked to
   * the same team and root it was issued under, and a ready member of that exact team now.
   * Owned references must also come from the same session and campus identity that received them.
   */
  const authorizeIssued = Effect.fn("TeamProjectService.authorizeIssued")(function* (
    sessionId: string,
    entry: Issued,
    owned: boolean,
  ) {
    yield* teamsAccess.requireEnabled;
    const profile = yield* signedInProfile(sessionId);
    if (
      owned &&
      (entry.sessionId !== sessionId ||
        entry.issuer !== profile.issuer ||
        entry.subject !== profile.subject)
    )
      return yield* new TeamsError({
        code: "sign_in_required",
        message: "This team memory was added under another account. Remove it to send.",
      });
    const unchangedLink = Effect.gen(function* () {
      if (!sameLink(entry.link, yield* linkFor(entry.projectId as ProjectId)))
        return yield* new TeamsError({
          code: "not_found",
          message: "This project's team link changed since the memory was added.",
        });
      if (!(yield* activeProject(entry.projectId as ProjectId))) return yield* notLinked();
    });
    yield* unchangedLink;
    const team = yield* readyTeam(sessionId, entry.link.teamId);
    const root = entry.link.storage;
    if (
      team.storage.tenantId.toLowerCase() !== root.tenantId.toLowerCase() ||
      team.storage.siteId !== root.siteId ||
      team.storage.driveId !== root.driveId ||
      team.storage.folderId !== root.folderId
    )
      return yield* new TeamsError({
        code: "conflict",
        message: "This team's folder changed since the memory was added.",
      });
    // An account switch or unlink that landed during the membership check wins.
    const after = yield* signedInProfile(sessionId);
    if (after.issuer !== profile.issuer || after.subject !== profile.subject)
      return yield* memoryChanged();
    yield* unchangedLink;
    // These reads can wait behind account or link updates. A pause that lands
    // during them must win before any team content reaches the provider.
    yield* teamsAccess.requireEnabled;
  });
  const remember = gate.remember;

  /**
   * The caller's link, team, and own skills for a project, after the membership check every use
   * of them makes. Losing the team turns the caller's skills for the project off.
   */
  const projectSkills = Effect.fn("TeamProjectService.projectSkills")(function* (
    sessionId: string,
    projectId: ProjectId,
    profile: { issuer: string; subject: string },
  ) {
    const link = yield* linkFor(projectId);
    if (!link || !(yield* activeProject(projectId))) return yield* notLinked();
    const identity = identityOf(profile);
    const mineFor = (entry: Enabled) =>
      entry.identity === identity && entry.link.projectId === projectId;
    const team = yield* readyTeam(sessionId, link.teamId).pipe(
      Effect.tapError((error) =>
        lostTeam(error) ? lock.withPermits(1)(removeEnabled(mineFor)) : Effect.void,
      ),
    );
    const root = link.storage;
    if (
      team.storage.tenantId.toLowerCase() !== root.tenantId.toLowerCase() ||
      team.storage.siteId !== root.siteId ||
      team.storage.driveId !== root.driveId ||
      team.storage.folderId !== root.folderId
    )
      return yield* new TeamsError({
        code: "conflict",
        message: "This project's team folder changed. Unlink the project and link it again.",
      });
    // Skills approved under an earlier link of this project never apply to the current one.
    const mine = (yield* readEnabled).filter(
      (entry) => mineFor(entry) && sameLink(entry.link, link),
    );
    return { link, team, identity, mine };
  });
  /** One version of a skill's files, from this environment or else the team's folder. */
  const openFiles = Effect.fn("TeamProjectService.openFiles")(function* (
    sessionId: string,
    link: Link,
    path: string,
    digest: string,
  ) {
    const saved = yield* skillStore.load(digest);
    if (saved) return yield* unpackSkillFiles(saved, digest);
    const missing = () =>
      new TeamsError({
        code: "conflict",
        message:
          "This skill’s files aren’t in the team’s folder. Try again in a minute, or ask its author to share it again.",
      });
    const bytes = yield* storage
      .skillFiles(
        sessionId,
        { action: "files-read", teamId: link.teamId, path, digest },
        { storage: link.storage },
      )
      .pipe(Effect.catchIf((error) => error.code === "not_found", missing));
    if (!bytes) return yield* missing();
    const files = yield* unpackSkillFiles(bytes, digest);
    yield* skillStore.save(bytes);
    return files;
  });
  /** The text and files a skill last used here, or null when they aren't kept anymore. */
  const lastUsed = Effect.fn("TeamProjectService.lastUsed")(function* (entry: Enabled | undefined) {
    const { inUse } = entry ?? {};
    const text = inUse ? yield* skillStore.load(inUse.version) : null;
    if (!inUse || !text) return null;
    const bytes = inUse.files ? yield* skillStore.load(inUse.files) : null;
    if (inUse.files && !bytes) return null;
    return {
      ...inUse,
      text: decodeText(text),
      contents: bytes && inUse.files ? yield* unpackSkillFiles(bytes, inUse.files) : [],
    };
  });
  /** Whether the user already allowed every script here, for this skill or a skill with the same ones. */
  const scriptsAllowed = Effect.fn("TeamProjectService.scriptsAllowed")(function* (
    identity: string,
    files: readonly SkillFile[],
    before: readonly SkillFile[],
  ) {
    if (changedScripts(files, before).length === 0) return true;
    const scripts = scriptsFingerprint(files);
    return (yield* readEnabled).some(
      (entry) => entry.identity === identity && entry.inUse?.scripts === scripts,
    );
  });
  /** Keeps what a skill's messages get from now on, so it can stay in use if its scripts change. */
  const noteInUse = Effect.fn("TeamProjectService.noteInUse")(
    function* (entry: Enabled, text: string, digest?: string, files: readonly SkillFile[] = []) {
      const inUse = useOf(versionOf(text), digest, files);
      yield* skillStore.save(encodeText(text));
      if (entry.inUse?.version === inUse.version) return;
      yield* lock.withPermits(1)(
        Effect.gen(function* () {
          yield* writeEnabled(
            (yield* readEnabled).map((current) =>
              current.identity === entry.identity &&
              current.path === entry.path &&
              sameLink(current.link, entry.link)
                ? { ...current, inUse }
                : current,
            ),
          );
        }),
      );
    },
    Effect.ignore({ log: true }),
  );
  /**
   * Reads one skill as a message sent now would get it. New or changed scripts keep the version
   * the user allowed in use, instructions included, until they allow the newer one.
   */
  const checkSkill = Effect.fn("TeamProjectService.checkSkill")(function* (
    sessionId: string,
    link: Link,
    entry: Enabled,
    again = false,
  ): Effect.fn.Return<CheckedSkill, TeamsError> {
    const base = { path: entry.path, title: entry.title, version: entry.version } as const;
    const withheld = (reason: string, skill: Partial<TeamProjectSkill> = {}): CheckedSkill => ({
      skill: { ...base, ...skill, state: "unavailable", reason },
    });
    const read = yield* storage
      .execute(
        sessionId,
        { action: "read-file", teamId: link.teamId, path: entry.path },
        { storage: link.storage },
      )
      .pipe(Effect.result);
    if (read._tag === "Failure") {
      if (read.failure.code === "sign_in_required") return withheld(read.failure.message);
      if (read.failure.code !== "not_found") return yield* read.failure;
      return withheld("This skill is no longer in the team's Skills folder.");
    }
    const document = read.success.document;
    if (!document) return withheld(storageUnavailable(read.success.status).message);
    const current = versionOf(document.text);
    // The user's own edit to a skill they share needs no note that it changed.
    const own = yield* sharedSkills.isOwnText(entry.identity, entry.path, current);
    const lastChange = document.lastChange ? { lastChange: document.lastChange } : {};
    const header = teamNoteHeader(document.text);
    const changed = {
      ...base,
      title: header.title || entry.title,
      ...(current === entry.version || own
        ? { version: current }
        : { currentVersion: current, ...lastChange }),
    };
    if (hasHiddenTeamText(document.text))
      return withheld(
        "This skill now contains hidden or control characters, so Harness won't use it.",
        { ...changed, title: entry.title },
      );
    const digest = header.files?.digest;
    if (!digest) {
      yield* noteInUse(entry, document.text);
      return { skill: { ...changed, state: "active" }, text: document.text };
    }
    const opened = yield* openFiles(sessionId, link, entry.path, digest).pipe(Effect.result);
    if (opened._tag === "Failure") {
      if (opened.failure.code === "unavailable") return yield* opened.failure;
      // Its author may have replaced both since the document was read.
      if (opened.failure.code === "conflict" && !again)
        return yield* checkSkill(sessionId, link, entry, true);
      return withheld(opened.failure.message, changed);
    }
    const files = opened.success;
    const before = yield* lastUsed(entry);
    if (own || (yield* scriptsAllowed(entry.identity, files, before?.contents ?? []))) {
      const folder = yield* skillStore.unpack(digest, files);
      yield* noteInUse(entry, document.text, digest, files);
      return {
        skill: { ...changed, state: "active" },
        text: document.text,
        files: { digest, folder },
      };
    }
    const pending = {
      version: current,
      ...lastChange,
      scripts: changedScripts(files, before?.contents ?? []),
    };
    if (!before)
      return withheld("Its scripts are new or changed. Look at them to keep using this skill.", {
        pending,
      });
    return {
      skill: {
        ...base,
        title: teamNoteHeader(before.text).title || entry.title,
        version: before.version,
        state: "active",
        pending,
      },
      text: before.text,
      ...(before.files
        ? {
            files: {
              digest: before.files,
              folder: yield* skillStore.unpack(before.files, before.contents),
            },
          }
        : {}),
    };
  });
  /**
   * Reads each of the caller's skills for the project now, so an edit reaches the next message. A
   * removed or hidden-text document is withheld with its reason, as is one the team's edits made
   * too long, and all of them when this session has no working Microsoft connection; a read that
   * can't complete fails.
   */
  const checkSkills = (
    sessionId: string,
    link: Link,
    mine: readonly Enabled[],
  ): Effect.Effect<CheckedSkill[], TeamsError> =>
    Effect.forEach(mine, (entry) => checkSkill(sessionId, link, entry)).pipe(
      Effect.map((checked) => {
        let used = 0;
        return checked.map((entry): CheckedSkill => {
          if (entry.text === undefined) return entry;
          if (used + entry.text.length > MAX_TEAM_PROJECT_SKILL_CHARS)
            return {
              skill: {
                ...entry.skill,
                state: "unavailable",
                reason: `An edit took the skills on for this project past ${MAX_TEAM_PROJECT_SKILL_CHARS.toLocaleString("en-US")} characters, so this one is left out. Turn another off to use it.`,
              },
            };
          used += entry.text.length;
          return entry;
        });
      }),
    );
  /** Puts back the files a queued message points the agent to, in case they were cleared out. */
  const restoreFiles = (entry: Issued) =>
    entry.files && entry.path
      ? openFiles(entry.sessionId, entry.link, entry.path, entry.files).pipe(
          Effect.flatMap((files) => skillStore.unpack(entry.files!, files)),
          Effect.asVoid,
          Effect.mapError((error) =>
            error.code === "unavailable"
              ? error
              : new TeamsError({
                  code: "conflict",
                  message: "A team skill on this queued message has newer files now.",
                }),
          ),
        )
      : Effect.void;
  const projectOf = (threadId: ThreadId, launchProjectId: ProjectId | undefined) =>
    launchProjectId !== undefined
      ? Effect.succeed(launchProjectId)
      : projections.getThreadShell(threadId).pipe(
          Effect.mapError(() => failure("The thread could not be read.")),
          Effect.map((thread) => thread?.projectId ?? null),
        );
  /** Adds the session's active project skills to a user message; see `prepareOutgoingCommand`. */
  const applyProjectSkills = Effect.fn("TeamProjectService.applyProjectSkills")(function* (
    sessionId: string,
    command: OrchestrationV2Command,
    launchProjectId?: ProjectId,
  ) {
    if (!(yield* teamsAccess.enabled)) return command;
    if (
      command.type !== "message.dispatch" ||
      command.createdBy !== "user" ||
      command.creationSource === "mcp" ||
      command.scheduledTaskId !== undefined ||
      // The server sends its own text for these, so skills added here would be lost or refused.
      command.guestMessageId !== undefined ||
      command.manualContinuationOfRunId !== undefined
    )
      return command;
    const text = command.text;
    // A slash command must reach the provider exactly as typed.
    if (text.trimStart().startsWith("/")) return command;
    // Unreadable settings add nothing rather than stop every message on this server; Settings →
    // Skills reports the error.
    const enabled = yield* readEnabled.pipe(
      Effect.tapError((error) => Effect.logWarning("team skill settings unreadable", error)),
      Effect.orElseSucceed((): readonly Enabled[] => []),
    );
    if (enabled.length === 0) return command;
    const projectId = yield* projectOf(command.threadId, launchProjectId);
    if (!projectId || !enabled.some((entry) => entry.link.projectId === projectId)) return command;
    const status = yield* account
      .getStatus(sessionId)
      .pipe(Effect.mapError(() => failure("Your UC San Diego account could not be verified.")));
    // Only the signed-in identity's own choices apply; nobody else's ever do.
    if (status.status !== "signed-in" || !status.profile) return command;
    const profile = status.profile;
    const identity = identityOf(profile);
    if (!enabled.some((entry) => entry.identity === identity && entry.link.projectId === projectId))
      return command;
    const cannotCheck = (error: TeamsError) =>
      new TeamsError({
        code: "unavailable",
        message: `Team skills are on for this project, but they couldn't be checked. ${error.message} Try again, or turn them off in Settings → Skills.`,
      });
    const context = yield* projectSkills(sessionId, projectId, profile).pipe(Effect.result);
    if (context._tag === "Failure") {
      // A team the caller lost, or a link that's gone, withholds its skills; the message goes.
      if (context.failure.code !== "unavailable" && context.failure.code !== "conflict")
        return command;
      return yield* cannotCheck(context.failure);
    }
    const { link, team, identity: owner, mine } = context.success;
    if (mine.length === 0) return command;
    const checked = yield* checkSkills(sessionId, link, mine).pipe(Effect.mapError(cannotCheck));
    const entries: (Issued & { readonly path: string; readonly version: string })[] = [];
    for (const { skill, text: skillText, files } of checked) {
      if (skill.state !== "active" || skillText === undefined) continue;
      // A skill the user also added to this message by hand is already there.
      const added = formatTeamContext({
        kind: "skill",
        teamName: team.name,
        path: skill.path,
        text: "",
      });
      if (text.includes(added.slice(0, added.indexOf(">")))) continue;
      const version = skill.currentVersion ?? skill.version;
      entries.push({
        path: skill.path,
        version,
        id: NodeCrypto.randomUUID(),
        sessionId,
        issuer: profile.issuer,
        subject: profile.subject,
        projectId,
        link,
        applied: true,
        ...(files ? { files: files.digest } : {}),
        block: formatTeamContext({
          kind: "skill",
          teamName: team.name,
          path: skill.path,
          text: skillText,
          projectVersion: version,
          filesFolder: files?.folder,
        }),
      });
    }
    if (entries.length === 0) return command;
    // The same check the dispatch gate makes: an account switch or unlink during the reads wins.
    const held = yield* authorizeIssued(sessionId, entries[0]!, true).pipe(Effect.result);
    if (held._tag === "Failure") {
      if (held.failure.code === "unavailable") return yield* cannotCheck(held.failure);
      return command;
    }
    // A skill turned off while it was being read isn't added.
    const stillOn = yield* readEnabled.pipe(Effect.orElseSucceed((): readonly Enabled[] => []));
    const applied = entries.filter((entry) =>
      stillOn.some(
        (current) =>
          current.identity === owner &&
          current.link.projectId === projectId &&
          sameLink(current.link, link) &&
          current.path === entry.path,
      ),
    );
    if (applied.length === 0) return command;
    const remembered = yield* Effect.forEach(applied, remember);
    const blocks = remembered.map((entry) => entry.block).join("\n\n");
    return {
      ...command,
      text: text.trim() ? `${text}\n\n${blocks}` : blocks,
      teamReferences: [...(command.teamReferences ?? []), ...remembered.map((entry) => entry.id)],
    };
  });
  const enabledSkills = Effect.fn("TeamProjectService.enabledSkills")(function* (
    sessionId: string,
    projectId: ProjectId,
  ) {
    const profile = yield* signedInProfile(sessionId);
    const context = yield* projectSkills(sessionId, projectId, profile).pipe(Effect.result);
    if (context._tag === "Failure") {
      // A team that can't be checked now fails sends that would carry the caller's skills, so
      // show their own choices, as recorded, to turn off. Nothing is read from the team.
      const error = context.failure;
      const link = yield* linkFor(projectId);
      const identity = identityOf(profile);
      const own = link
        ? (yield* readEnabled).filter(
            (entry) =>
              entry.identity === identity &&
              entry.link.projectId === projectId &&
              sameLink(entry.link, link),
          )
        : [];
      if ((error.code !== "unavailable" && error.code !== "conflict") || own.length === 0)
        return yield* error;
      // An account switch, sign-out, or unlink that landed during the failed lookup wins.
      const after = yield* signedInProfile(sessionId);
      if (
        after.issuer !== profile.issuer ||
        after.subject !== profile.subject ||
        link === undefined ||
        !sameLink(link, yield* linkFor(projectId))
      )
        return yield* memoryChanged();
      return {
        projects: [],
        storage: null,
        problem: error.message,
        enabledSkills: own.map((entry): TeamProjectSkill => ({
          path: entry.path,
          title: entry.title,
          version: entry.version,
          state: "unavailable",
          reason: error.message,
        })),
      };
    }
    const { link, team, mine } = context.success;
    const checked = yield* checkSkills(sessionId, link, mine).pipe(
      Effect.catch((error) =>
        Effect.succeed(
          mine.map((entry): CheckedSkill => ({
            skill: {
              path: entry.path,
              title: entry.title,
              version: entry.version,
              state: "unavailable",
              reason: error.message,
            },
          })),
        ),
      ),
    );
    // An unlink or account switch that landed during the reads wins.
    const after = yield* signedInProfile(sessionId);
    if (
      after.issuer !== profile.issuer ||
      after.subject !== profile.subject ||
      !sameLink(link, yield* linkFor(projectId))
    )
      return yield* memoryChanged();
    return {
      projects: yield* listFor(team, [link]),
      storage: null,
      enabledSkills: checked.map((entry) => entry.skill),
    };
  });
  const enableSkill = Effect.fn("TeamProjectService.enableSkill")(function* (
    sessionId: string,
    command: Extract<TeamProjectCommand, { action: "skill-enable" }>,
  ) {
    if (!command.path.startsWith(`${folders.skill}/`)) return yield* wrongFolder();
    const profile = yield* signedInProfile(sessionId);
    const { link, identity } = yield* projectSkills(sessionId, command.projectId, profile);
    const status = yield* storage.execute(
      sessionId,
      { action: "read-file", teamId: link.teamId, path: command.path },
      { storage: link.storage },
    );
    const document = status.document;
    if (!document) return yield* storageUnavailable(status.status);
    if (hasHiddenTeamText(document.text)) return yield* hiddenSkillText();
    if (versionOf(document.text) !== command.version)
      return yield* new TeamsError({
        code: "conflict",
        message: "This skill changed since you reviewed it. Review it again to turn it on.",
      });
    const digest = teamNoteHeader(document.text).files?.digest;
    const files = digest ? yield* openFiles(sessionId, link, command.path, digest) : [];
    // An account switch or unlink that landed during the read wins.
    const after = yield* signedInProfile(sessionId);
    if (
      after.issuer !== profile.issuer ||
      after.subject !== profile.subject ||
      !sameLink(link, yield* linkFor(command.projectId))
    )
      return yield* memoryChanged();
    yield* teamsAccess.requireEnabled;
    // The user was shown this exact version with its scripts, so they can be put in place.
    yield* skillStore.save(encodeText(document.text));
    if (digest) yield* skillStore.unpack(digest, files);
    const approvedAt = DateTime.formatIso(yield* DateTime.now);
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const entries = yield* readEnabled;
        const mineFor = (entry: Enabled) =>
          entry.identity === identity && entry.link.projectId === command.projectId;
        const others = entries.filter(
          (entry) => mineFor(entry) && sameLink(entry.link, link) && entry.path !== command.path,
        );
        if (others.length >= MAX_TEAM_PROJECT_SKILLS)
          return yield* new TeamsError({
            code: "invalid_request",
            message: `At most ${MAX_TEAM_PROJECT_SKILLS} team skills can be on for one project, because each is added to every message. Turn one off first.`,
          });
        if (
          others.reduce((total, entry) => total + entry.chars, 0) + document.text.length >
          MAX_TEAM_PROJECT_SKILL_CHARS
        )
          return yield* new TeamsError({
            code: "invalid_request",
            message: `Team skills on for one project can total at most ${MAX_TEAM_PROJECT_SKILL_CHARS.toLocaleString("en-US")} characters, because they're added to every message. Turn another off, or use this one in a single message instead.`,
          });
        const approved: Enabled = {
          identity,
          link,
          path: command.path,
          version: command.version,
          title: teamNoteHeader(document.text).title || command.path.split("/").at(-1)!,
          chars: document.text.length,
          approvedAt,
          inUse: useOf(command.version, digest, files),
        };
        // A seen update keeps its place; skills from an earlier link of the project go.
        let replaced = false;
        const next = entries.flatMap((entry) => {
          if (!mineFor(entry)) return [entry];
          if (!sameLink(entry.link, link)) return [];
          if (entry.path !== command.path) return [entry];
          replaced = true;
          return [approved];
        });
        if (!replaced) next.push(approved);
        if (next.length > MAX_ENABLED)
          return yield* failure("Too many team skills are on in this environment.");
        yield* writeEnabled(next);
        return { projects: [], storage: null };
      }),
    );
  });
  const disableSkill = Effect.fn("TeamProjectService.disableSkill")(function* (
    sessionId: string,
    command: Extract<TeamProjectCommand, { action: "skill-disable" }>,
  ) {
    // Turning a skill off only reduces what is sent, so it needs no team or link.
    const identity = identityOf(yield* signedInProfile(sessionId));
    yield* lock.withPermits(1)(
      removeEnabled(
        (entry) =>
          entry.identity === identity &&
          entry.link.projectId === command.projectId &&
          entry.path === command.path,
      ),
    );
    return { projects: [], storage: null };
  });
  const disableAllSkills = Effect.fn("TeamProjectService.disableAllSkills")(function* (
    sessionId: string,
    projectId: ProjectId,
  ) {
    // Like turning one off, this only reduces what is sent, so it needs no team, link, or read.
    const identity = identityOf(yield* signedInProfile(sessionId));
    yield* lock.withPermits(1)(
      removeEnabled((entry) => entry.identity === identity && entry.link.projectId === projectId),
    );
    return { projects: [], storage: null, enabledSkills: [] };
  });
  const projectLinks = Effect.fn("TeamProjectService.projectLinks")(function* (sessionId: string) {
    yield* signedInProfile(sessionId);
    const ready = new Map(
      (yield* teams(sessionId, { action: "list" })).teams
        .filter((team) => team.state === "ready")
        .map((team) => [team.id, team] as const),
    );
    const result: TeamProjectLink[] = [];
    for (const link of yield* readLinks) {
      const team = ready.get(link.teamId);
      if (team) result.push(...(yield* listFor(team, [link])));
    }
    return { projects: result, storage: null };
  });

  /**
   * Links in this environment that the caller can't use or unlink from a team page: their team
   * isn't one the caller belongs to, or isn't ready. A link to a ready team is never listed.
   */
  const stuckLinks = Effect.fn("TeamProjectService.stuckLinks")(function* (sessionId: string) {
    yield* signedInProfile(sessionId);
    // Links to an archived team are removed by this read, so they are never listed as stuck.
    const listed = new Map(
      (yield* teams(sessionId, { action: "list" })).teams.map((team) => [team.id, team] as const),
    );
    const result: StuckTeamProjectLink[] = [];
    for (const link of yield* readLinks) {
      const team = listed.get(link.teamId);
      if (team?.state === "ready") continue;
      const project = yield* activeProject(link.projectId as ProjectId);
      if (project)
        result.push({
          projectId: project.id,
          projectTitle: project.title,
          teamName: team?.name ?? null,
          reason: team ? "held" : "no-access",
          linkedAt: link.linkedAt,
        });
    }
    return { projects: [], storage: null, stuckLinks: result };
  });
  /**
   * Removes a link whose team the caller can't open or that isn't ready. The link is this
   * environment's own record and removing it only reduces access, so it needs no team; a team the
   * caller can open is unlinked from its page instead, so that stays the one ordinary path.
   */
  const removeLink = Effect.fn("TeamProjectService.removeLink")(function* (
    sessionId: string,
    projectId: ProjectId,
  ) {
    yield* signedInProfile(sessionId);
    const link = yield* linkFor(projectId);
    if (!link) return { projects: [], storage: null };
    const team = !(yield* teamsAccess.enabled)
      ? null
      : yield* account.teams(sessionId, { action: "get", teamId: link.teamId }).pipe(
          Effect.map((result) => result.team),
          // A check that can't complete is not evidence the team is gone.
          Effect.catchIf(lostTeam, () => Effect.succeed(null)),
        );
    if (team?.id === link.teamId && team.state === "ready")
      return yield* new TeamsError({
        code: "conflict",
        message: "You can open this project's team now. Unlink the project from that team.",
      });
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const links = yield* readLinks;
        const current = links.find((entry) => entry.projectId === projectId);
        if (!current) return { projects: [], storage: null };
        // A relink landed during the check: that link wasn't the one checked.
        if (!sameLink(link, current))
          return yield* new TeamsError({
            code: "conflict",
            message: "This project's team link changed. Refresh and try again.",
          });
        const next = links.filter((entry) => entry.projectId !== projectId);
        yield* writeLinks(next);
        // As with unlinking, skills turned on under the removed link never apply again.
        yield* removeEnabled((entry) => entry.link.projectId === projectId);
        yield* stopUnlinkedSharing([current.teamId], next);
        return { projects: [], storage: null };
      }),
    );
  });

  const attach = Effect.fn("TeamProjectService.attach")(function* (
    sessionId: string,
    command: Extract<TeamProjectCommand, { action: "skill-attach" }>,
  ) {
    if (!command.path.startsWith(`${folders.skill}/`)) return yield* wrongFolder();
    const profile = yield* signedInProfile(sessionId);
    const link = yield* linkFor(command.projectId);
    if (!link || !(yield* activeProject(command.projectId))) return yield* notLinked();
    const team = yield* readyTeam(sessionId, link.teamId);
    const status = yield* storage.execute(
      sessionId,
      { action: "read-file", teamId: link.teamId, path: command.path },
      { storage: link.storage },
    );
    const document = status.document;
    if (!document) return yield* storageUnavailable(status.status);
    if (hasHiddenTeamText(document.text)) return yield* hiddenSkillText();
    // Adding it to a message the user can read, scripts included, allows them for that message.
    const digest = teamNoteHeader(document.text).files?.digest;
    const folder = digest
      ? yield* skillStore.unpack(digest, yield* openFiles(sessionId, link, command.path, digest))
      : undefined;
    const entry: Issued = {
      id: NodeCrypto.randomUUID(),
      sessionId,
      issuer: profile.issuer,
      subject: profile.subject,
      projectId: command.projectId,
      link,
      ...(digest ? { path: document.path, files: digest } : {}),
      block: formatTeamContext({
        kind: "skill",
        teamName: team.name,
        path: document.path,
        text: document.text,
        filesFolder: folder,
      }),
    };
    // The read must still hold for the same account and link when it is handed out.
    yield* authorizeIssued(sessionId, entry, true);
    yield* remember(entry);
    return {
      projects: [],
      // The document the block was made from, so a changed one is reviewed under its current title.
      storage: status,
      reference: {
        id: entry.id,
        kind: "skill",
        projectId: entry.projectId as ProjectId,
        teamName: team.name,
        path: document.path,
        block: entry.block,
      },
    };
  });
  const verify = Effect.fn("TeamProjectService.verify")(function* (
    sessionId: string,
    references: readonly string[],
  ) {
    for (const id of new Set(references)) {
      const entry = yield* gate.get(id);
      if (!entry)
        return yield* new TeamsError({
          code: "not_found",
          message: "This team memory has expired. Remove it and add it again.",
        });
      yield* authorizeIssued(sessionId, entry, true);
    }
    return { projects: [], storage: null };
  });
  const commandReferences = Effect.fn("TeamProjectService.commandReferences")(function* (
    sessionId: string,
    command: OrchestrationV2Command,
    launchProjectId?: ProjectId,
  ) {
    if (command.type !== "message.dispatch" && command.type !== "queued-run.edit")
      return [] as readonly Issued[];
    const references = new Map<string, Issued>();
    if (command.type === "queued-run.edit") {
      const records = yield* projections
        .getThreadRecords(command.threadId, ["runs"], { runIds: [command.runId] })
        .pipe(Effect.mapError(() => failure("The queued message could not be read.")));
      const run = records.runs.find((candidate) => candidate.id === command.runId);
      if (run)
        for (const entry of yield* gate.previous(run.userMessageId))
          references.set(entry.id, entry);
    }
    for (const id of command.teamReferences ?? []) {
      const entry = references.get(id) ?? (yield* gate.get(id));
      if (!entry)
        return yield* new TeamsError({
          code: "not_found",
          message: "This team memory has expired. Remove it and add it again.",
        });
      references.set(entry.id, entry);
    }
    const declaredHeaders = new Set(
      [...references.values()].map((entry) => teamContextHeader(entry.block)),
    );
    const blocks = teamContextBlocks(command.text);
    if (blocks.length > 0) {
      const projectId = yield* projectOf(command.threadId, launchProjectId);
      if (!projectId) return yield* notLinked();
      const profile = yield* signedInProfile(sessionId);
      const matches = yield* gate.matching({
        text: command.text,
        sessionId,
        issuer: profile.issuer,
        subject: profile.subject,
        projectId,
      });
      // Explicit IDs (and durable queue snapshots) keep their authority. A different
      // issuance of identical text must not append an unrelated session/project.
      const coveredBlocks = new Set([...references.values()].map((entry) => entry.block));
      for (const entry of matches)
        if (!coveredBlocks.has(entry.block)) {
          references.set(entry.id, entry);
          coveredBlocks.add(entry.block);
        }
      // Every complete wrapper needs its own source: an exact owned issuance,
      // or the original source header of a declared reference whose body was edited.
      // A valid reference must never exempt unrelated, expired team context.
      const matchingBlocks = new Set(matches.map((entry) => entry.block));
      if (
        blocks.some(
          (block) => !matchingBlocks.has(block) && !declaredHeaders.has(teamContextHeader(block)),
        )
      )
        return yield* new TeamsError({
          code: "not_found",
          message:
            "This team context has expired or could not be verified. Remove the team context and add it again before sending.",
        });
    }
    if (references.size > MAX_TEAM_MESSAGE_REFERENCES)
      return yield* new TeamsError({
        code: "invalid_request",
        message:
          "This message has too many team references. Remove some team context before sending.",
      });
    for (const entry of references.values()) {
      yield* authorizeIssued(sessionId, entry, true);
      if ((yield* projectOf(command.threadId, launchProjectId)) !== entry.projectId)
        return yield* notLinked();
    }
    return [...references.values()];
  });
  const authorizeOutgoingCommand = Effect.fn("TeamProjectService.authorizeOutgoingCommand")(
    function* (sessionId: string, command: OrchestrationV2Command) {
      yield* commandReferences(sessionId, command);
    },
  );

  const share = Effect.fn("TeamProjectService.share")(function* (
    sessionId: string,
    command: Extract<TeamProjectCommand, { action: "share" }>,
  ) {
    const thread = yield* projections
      .getThreadShell(command.threadId as ThreadId)
      .pipe(Effect.mapError(() => failure("The thread could not be read.")));
    const project = thread ? yield* activeProject(thread.projectId) : null;
    if (!thread || !project)
      return yield* new TeamsError({
        code: "not_found",
        message: "This thread no longer exists.",
      });
    // A project linked to this team keeps using the root it was linked to.
    const link = (yield* readLinks).find(
      (entry) => entry.projectId === project.id && entry.teamId === command.teamId,
    );
    const status = yield* storage.execute(
      sessionId,
      {
        action: "publish",
        teamId: command.teamId,
        kind: "memory",
        recordId: command.recordId,
        deviceId: command.deviceId,
        title: command.title,
        project: project.title.slice(0, 80),
        text: command.text,
      },
      link ? { storage: link.storage } : undefined,
    );
    return { projects: [], storage: status };
  });

  /** The caller's own skills on this environment, and sharing them with the project's team. */
  const ownSkills = Effect.fn("TeamProjectService.ownSkills")(function* (
    sessionId: string,
    command: Extract<
      TeamProjectCommand,
      { action: "skill-local" | "skill-local-read" | "skill-share" | "skill-unshare" }
    >,
  ) {
    const identity = identityOf(yield* signedInProfile(sessionId));
    const link = yield* linkFor(command.projectId);
    const project = yield* activeProject(command.projectId);
    if (!link || !project) return yield* notLinked();
    if (command.action === "skill-share" && command.teamId !== link.teamId)
      return yield* otherTeam();
    const team = yield* readyTeam(sessionId, link.teamId);
    const sharing = { identity, teamId: team.id, project: project.title.slice(0, 80) };
    if (command.action === "skill-local")
      return {
        projects: [],
        storage: null,
        localSkills: yield* sharedSkills.candidates(sharing),
      };
    if (command.action === "skill-local-read") {
      const own = yield* sharedSkills.readOwn(sharing, command.localPath);
      return {
        projects: [],
        storage: null,
        localText: own.text,
        version: own.version,
        localSkills: [own.skill],
      };
    }
    if (command.action === "skill-unshare")
      yield* sharedSkills.unshare(sessionId, identity, team.id, command.path);
    else
      yield* sharedSkills.share(sessionId, {
        ...sharing,
        storage: link.storage,
        localPath: command.localPath,
        version: command.version,
        replace: command.replace === true,
      });
    // An unlink that landed meanwhile ends sharing with a team nothing here is linked to.
    yield* stopUnlinkedSharing([team.id], yield* readLinks);
    return {
      projects: [],
      storage: null,
      sharedSkills: yield* sharedSkills.listShared(identity, team.id),
    };
  });
  /** How a skill changed after version `since`, or null when that text is no longer kept. */
  const changeSince = Effect.fn("TeamProjectService.changeSince")(function* (
    sessionId: string,
    link: Link,
    path: string,
    text: string,
    since: string,
  ) {
    const saved = yield* skillStore.load(since);
    if (saved) return patchOf(withoutFiles(decodeText(saved)), withoutFiles(text));
    const scope = { storage: link.storage };
    const { teamId } = link;
    const { history } = yield* storage.execute(
      sessionId,
      { action: "list-versions", teamId, path },
      scope,
    );
    for (const version of history?.versions.slice(1, 1 + MAX_CHANGE_LOOKBACK) ?? []) {
      const { priorVersion } = yield* storage.execute(
        sessionId,
        { action: "read-version", teamId, path, versionId: version.id },
        scope,
      );
      if (priorVersion && versionOf(priorVersion.text) === since)
        return patchOf(withoutFiles(priorVersion.text), withoutFiles(text));
    }
    return null;
  });

  /** A skill's files for the caller to look at, compared with the ones they use now. */
  const readSkillFiles = Effect.fn("TeamProjectService.readSkillFiles")(function* (
    sessionId: string,
    link: Link,
    path: string,
    text: string,
  ) {
    const digest = teamNoteHeader(text).files?.digest;
    const identity = identityOf(yield* signedInProfile(sessionId));
    const before = yield* lastUsed(
      (yield* readEnabled).find(
        (entry) => entry.identity === identity && entry.path === path && sameLink(entry.link, link),
      ),
    );
    if (!digest && !before?.files) return undefined;
    const files = digest ? yield* openFiles(sessionId, link, path, digest) : [];
    return {
      folder: skillStore.folder(digest ?? before!.files!),
      allowed:
        (yield* sharedSkills.isOwnText(identity, path, versionOf(text))) ||
        (yield* scriptsAllowed(identity, files, before?.contents ?? [])),
      files: describeSkillFiles(files, before?.contents ?? null, patchOf),
    };
  });

  /** Whether a project's work reaches its linked team, and what holds it up. */
  const sharingStatus = Effect.fn("TeamProjectService.sharingStatus")(function* (
    sessionId: string,
    projectId: ProjectId,
  ) {
    const link = yield* linkFor(projectId);
    if (!link || !(yield* activeProject(projectId)))
      return { projects: [], storage: null, sharing: null };
    const team = yield* readyTeam(sessionId, link.teamId);
    const status = yield* daily.status(team.id);
    // A pass only notices a missing Microsoft connection once there is work to publish.
    const microsoft =
      status?.state !== "held" && (yield* teamsAccess.enabled)
        ? yield* storage.execute(sessionId, { action: "status", teamId: team.id }).pipe(
            Effect.map((found) => found.status),
            Effect.orElseSucceed(() => null),
          )
        : null;
    const waiting =
      microsoft === null || microsoft === "connected"
        ? null
        : microsoft === "not-configured"
          ? storageUnavailable(microsoft).message
          : "Connect Microsoft in Teams to share your work.";
    return {
      projects: [],
      storage: null,
      sharing: {
        teamId: team.id,
        teamName: team.name,
        ...(team.role === "reader" ? { readOnly: true } : {}),
        state: waiting !== null ? ("held" as const) : (status?.state ?? ("sharing" as const)),
        message: waiting ?? status?.message ?? null,
        lastPublishedAt: status?.lastPublishedAt ?? null,
      },
    };
  });

  const execute = Effect.fn("TeamProjectService.execute")(function* (
    sessionId: string,
    command: TeamProjectCommand,
  ) {
    if (!(yield* teamsAccess.enabled)) {
      if (command.action === "skill-disable") return yield* disableSkill(sessionId, command);
      if (command.action === "skill-disable-all")
        return yield* disableAllSkills(sessionId, command.projectId);
      if (command.action === "remove-link") return yield* removeLink(sessionId, command.projectId);
      // Summaries already with the team can still be withdrawn, so a thread keeps saying so.
      if (command.action === "sharing-status")
        return yield* ExperimentalTeams.withPrivacyCleanup(
          sharingStatus(sessionId, command.projectId),
        );
      if (command.action === "unbind") {
        yield* signedInProfile(sessionId);
        return yield* lock.withPermits(1)(
          Effect.gen(function* () {
            const links = yield* readLinks;
            const link = links.find((entry) => entry.projectId === command.projectId);
            if (link && link.teamId !== command.teamId) return yield* notLinked();
            const next = links.filter((entry) => entry.projectId !== command.projectId);
            yield* writeLinks(next);
            yield* removeEnabled((entry) => entry.link.projectId === command.projectId);
            yield* stopUnlinkedSharing([command.teamId], next);
            return { projects: [], storage: null };
          }),
        );
      }
      if (command.action === "mirror-off") {
        const profile = yield* signedInProfile(sessionId);
        return {
          projects: [],
          storage: null,
          mirrors: yield* mirrors.disable(profile, command.teamId),
        };
      }
      yield* teamsAccess.requireEnabled;
    }
    if (command.action === "list") {
      const team = yield* readyTeam(sessionId, command.teamId);
      return { projects: yield* listFor(team, yield* readLinks), storage: null };
    }
    if (command.action === "share") return yield* share(sessionId, command);
    if (command.action === "skill-attach") return yield* attach(sessionId, command);
    if (command.action === "memory-verify") return yield* verify(sessionId, command.references);
    if (command.action === "project-links") return yield* projectLinks(sessionId);
    if (command.action === "stuck-links") return yield* stuckLinks(sessionId);
    if (command.action === "remove-link") return yield* removeLink(sessionId, command.projectId);
    if (command.action === "mirror-list" || command.action === "mirror-off") {
      // Stopping a copy only removes it, so it needs no team or link.
      const profile = yield* signedInProfile(sessionId);
      return {
        projects: [],
        storage: null,
        mirrors:
          command.action === "mirror-off"
            ? yield* mirrors.disable(profile, command.teamId)
            : yield* mirrors.list(profile),
      };
    }
    if (command.action === "mirror-on") {
      const profile = yield* signedInProfile(sessionId);
      const team = yield* readyTeam(sessionId, command.teamId);
      return {
        projects: [],
        storage: null,
        mirrors: yield* mirrors.enable(profile, team.id),
      };
    }
    if (command.action === "sharing-status")
      return yield* sharingStatus(sessionId, command.projectId);
    if (command.action === "skill-enabled")
      return yield* enabledSkills(sessionId, command.projectId);
    if (
      command.action === "skill-local" ||
      command.action === "skill-local-read" ||
      command.action === "skill-share" ||
      command.action === "skill-unshare"
    )
      return yield* ownSkills(sessionId, command);
    if (command.action === "skill-enable") return yield* enableSkill(sessionId, command);
    if (command.action === "skill-disable") return yield* disableSkill(sessionId, command);
    if (command.action === "skill-disable-all")
      return yield* disableAllSkills(sessionId, command.projectId);
    if (command.action === "bind" || command.action === "unbind") {
      const team = yield* readyTeam(sessionId, command.teamId);
      return yield* lock.withPermits(1)(
        Effect.gen(function* () {
          const links = yield* readLinks;
          const existing = links.find((link) => link.projectId === command.projectId);
          if (command.action === "unbind") {
            // Unlinking only ever reduces access, but it must name the team it was linked to.
            if (existing && existing.teamId !== team.id) return yield* notLinked();
            const next = links.filter((link) => link.projectId !== command.projectId);
            if (existing) yield* writeLinks(next);
            // Skills turned on under the old link never apply to a later one.
            yield* removeEnabled((entry) => entry.link.projectId === command.projectId);
            yield* stopUnlinkedSharing([team.id], next);
            return { projects: yield* listFor(team, next), storage: null };
          }
          if (!(yield* activeProject(command.projectId)))
            return yield* new TeamsError({
              code: "not_found",
              message: "This Harness project no longer exists.",
            });
          // A link never moves between teams; relinking requires an explicit unlink first.
          if (existing && existing.teamId !== team.id)
            return yield* new TeamsError({
              code: "conflict",
              message:
                "This project is already linked to another team. Unlink it there first, or remove it under Stuck project links if you can't open that team.",
            });
          let next = links;
          if (!existing) {
            if (links.length >= MAX_LINKS)
              return yield* failure("Too many projects are linked on this environment.");
            const linkedAt = DateTime.formatIso(yield* DateTime.now);
            next = [
              ...links,
              {
                projectId: command.projectId,
                teamId: team.id,
                storage: team.storage,
                linkedAt,
                sharingSince: linkedAt,
              },
            ];
            yield* teamsAccess.requireEnabled;
            yield* writeLinks(next);
          }
          return { projects: yield* listFor(team, next), storage: null };
        }),
      );
    }
    const project = yield* activeProject(command.projectId);
    const link = (yield* readLinks).find((entry) => entry.projectId === command.projectId);
    if (!project || !link) return yield* notLinked();
    if (command.action === "project-link") {
      const team = yield* readyTeam(sessionId, link.teamId);
      return { projects: yield* listFor(team, [link]), storage: null };
    }
    const folder = folderOf(command);
    if (folder === null || ("path" in command && !command.path.startsWith(`${folder}/`)))
      return yield* wrongFolder();
    const scope = { storage: link.storage };
    const teamId = link.teamId;
    if (
      (command.action === "memory-publish" || command.action === "skill-publish") &&
      command.teamId !== teamId
    )
      return yield* otherTeam();
    const browsing =
      command.action === "memory-list" ||
      command.action === "memory-read" ||
      command.action === "skill-list" ||
      command.action === "skill-read";
    const history =
      command.action === "memory-versions" ||
      command.action === "skill-versions" ||
      command.action === "memory-read-version" ||
      command.action === "skill-read-version";
    const reading = browsing || history || command.action === "memory-status";
    const status = yield* (() => {
      switch (command.action) {
        case "memory-status":
          return storage.execute(sessionId, { action: "status", teamId }, scope);
        case "memory-list":
        case "skill-list":
          return storage.execute(
            sessionId,
            { action: "list-files", teamId },
            { ...scope, listRoot: folder, summaries: LIST_SUMMARIES },
          );
        case "memory-read":
        case "skill-read":
          return storage.execute(
            sessionId,
            { action: "read-file", teamId, path: command.path },
            scope,
          );
        case "memory-versions":
        case "skill-versions":
          return storage.execute(
            sessionId,
            { action: "list-versions", teamId, path: command.path },
            scope,
          );
        case "memory-read-version":
        case "skill-read-version":
          return storage.execute(
            sessionId,
            { action: "read-version", teamId, path: command.path, versionId: command.versionId },
            scope,
          );
        case "memory-publish":
        case "skill-publish":
          // The project label comes from the linked project, not the client.
          return storage.execute(
            sessionId,
            {
              action: "publish",
              teamId,
              kind: command.action === "skill-publish" ? "skill" : "memory",
              recordId: command.recordId,
              deviceId: command.deviceId,
              title: command.title,
              ...(command.action === "skill-publish" ? { description: command.description } : {}),
              project: project.title.slice(0, 80),
              text: command.text,
            },
            scope,
          );
        case "memory-update":
        case "skill-update":
          return storage.execute(
            sessionId,
            {
              action: "update-file",
              teamId,
              path: command.path,
              etag: command.etag,
              text: command.text,
            },
            scope,
          );
        case "memory-delete":
        case "skill-delete":
          return storage.execute(
            sessionId,
            { action: "delete-file", teamId, path: command.path, etag: command.etag },
            scope,
          );
      }
    })();
    // Names for author folders, from the same membership read every call makes.
    const authors =
      browsing && status.status === "connected"
        ? Object.fromEntries(
            (yield* readyTeam(sessionId, teamId)).members.map((member) => [
              member.identityId,
              member.displayName,
            ]),
          )
        : undefined;
    // The skill itself is already read, so history that can't be opened only hides the change.
    const patch =
      command.action === "skill-read" &&
      command.since !== undefined &&
      status.document &&
      versionOf(status.document.text) !== command.since
        ? yield* changeSince(
            sessionId,
            link,
            command.path,
            status.document.text,
            command.since,
          ).pipe(Effect.orElseSucceed(() => null))
        : undefined;
    const skillFiles =
      command.action === "skill-read" && status.document
        ? yield* readSkillFiles(sessionId, link, command.path, status.document.text).pipe(
            // Its text can still be read and repaired; turning it on says what is wrong.
            Effect.catchIf(
              (error) => error.code === "conflict" || error.code === "invalid_request",
              () => Effect.undefined,
            ),
          )
        : undefined;
    // An unlink or relink that landed while a read was in flight wins: its content is withheld.
    if (
      reading &&
      !sameLink(
        link,
        (yield* readLinks).find((entry) => entry.projectId === command.projectId),
      )
    )
      return yield* notLinked();
    if (
      command.action === "skill-read" &&
      status.document &&
      hasHiddenTeamText(status.document.text)
    )
      return yield* hiddenSkillText();
    const version =
      command.action === "skill-read" && status.document ? versionOf(status.document.text) : null;
    const lister =
      command.action === "skill-list" ? identityOf(yield* signedInProfile(sessionId)) : null;
    if (lister && status.status === "connected")
      yield* sharedSkills.dropRemoved(
        sessionId,
        lister,
        teamId,
        new Set(status.files.map((file) => file.path)),
      );
    return {
      projects: [],
      storage: status,
      ...(authors ? { authors } : {}),
      ...(version ? { version } : {}),
      ...(patch === undefined ? {} : { patch }),
      ...(skillFiles ? { skillFiles } : {}),
      ...(lister ? { sharedSkills: yield* sharedSkills.listShared(lister, teamId) } : {}),
    };
  });
  const prepareOutgoingCommand = Effect.fn("TeamProjectService.prepareOutgoingCommand")(function* (
    sessionId: string,
    command: OrchestrationV2Command,
    launchProjectId?: ProjectId,
  ) {
    yield* commandReferences(sessionId, command, launchProjectId);
    const prepared = yield* applyProjectSkills(sessionId, command, launchProjectId);
    const references = yield* commandReferences(sessionId, prepared, launchProjectId);
    if (prepared.type === "message.dispatch") {
      yield* gate.bind({
        messageId: prepared.messageId,
        threadId: prepared.threadId,
        text: prepared.text,
        references,
      });
    } else if (prepared.type === "queued-run.edit") {
      const records = yield* projections
        .getThreadRecords(prepared.threadId, ["runs"], { runIds: [prepared.runId] })
        .pipe(Effect.mapError(() => failure("The queued message could not be read.")));
      const run = records.runs.find((candidate) => candidate.id === prepared.runId);
      if (run)
        yield* gate.bind({
          messageId: run.userMessageId,
          threadId: prepared.threadId,
          text: prepared.text,
          references,
        });
    }
    return (prepared.type === "message.dispatch" || prepared.type === "queued-run.edit") &&
      references.length > 0
      ? { ...prepared, teamReferences: references.map((entry) => entry.id) }
      : prepared;
  });
  const executeStorage = Effect.fn("TeamProjectService.executeStorage")(function* (
    sessionId: string,
    command: TeamStorageCommand,
  ) {
    const since = DateTime.formatIso(DateTime.subtract(yield* DateTime.now, { months: 1 })).slice(
      0,
      7,
    );
    const status = yield* storage.execute(
      sessionId,
      command,
      command.action === "list-files"
        ? {
            storage: null,
            summaries: TEAM_LIST_SUMMARIES,
            // Everyone has a folder for each month, so the team's page opens only the recent ones.
            descend: (path) => (/^Daily\/[^/]+\/(\d{4}-\d{2})$/u.exec(path)?.[1] ?? since) >= since,
          }
        : undefined,
    );
    if (
      (command.action === "connect" || command.action === "poll") &&
      status.status === "connected"
    )
      yield* daily.run.pipe(Effect.forkDetach);
    return status;
  });
  const signOutAccount = Effect.fn("TeamProjectService.signOutAccount")(function* (
    sessionId: string,
  ) {
    const before = yield* account.getStatus(sessionId).pipe(Effect.option);
    const status = yield* storage.signOutAccount(sessionId);
    // Files of team skills go with the account; they come back with its next message.
    if (Option.isSome(before) && before.value.profile)
      yield* tidySkills(identityOf(before.value.profile));
    // Team memory stops with the session that shared it; the next pass forgets its record.
    const owner = yield* readMemoryAccount.pipe(Effect.orElseSucceed(() => null));
    if (owner?.sessionId === sessionId)
      yield* secrets.remove(ACCOUNT_SECRET_NAME).pipe(Effect.ignore);
    yield* daily.run.pipe(Effect.forkDetach);
    yield* mirrors.signedOut(sessionId).pipe(
      Effect.mapError(
        () =>
          new ServerAccountError({
            code: "storage_error",
            message:
              "Your campus account is signed out, but local team copies could not be fully removed. Retry sign-out.",
          }),
      ),
    );
    return status;
  });
  yield* gate.registerValidator((entry) =>
    Effect.gen(function* () {
      yield* authorizeIssued(entry.sessionId, entry, true);
      if (!entry.applied) {
        yield* restoreFiles(entry);
        // Downloading the files again may have raced sign-out or unlink.
        if (entry.files) yield* authorizeIssued(entry.sessionId, entry, true);
        return;
      }
      const stillOn = readEnabled.pipe(
        Effect.map((enabled) =>
          enabled.find(
            (current) =>
              current.identity === identityOf(entry) &&
              sameLink(current.link, entry.link) &&
              current.path === entry.path,
          ),
        ),
      );
      const on = yield* stillOn;
      if (!on)
        return yield* new TeamsError({
          code: "conflict",
          message: "A team skill on this queued message was turned off.",
        });
      // An edit made while the message waited doesn't hold it: it goes with the text it shows.
      const checked = yield* checkSkills(entry.sessionId, entry.link, [on]);
      if (checked[0]?.skill.state !== "active")
        return yield* new TeamsError({
          code: "conflict",
          message: "A team skill on this queued message can’t be used anymore.",
        });
      yield* restoreFiles(entry);
      // That read may have raced sign-out, unlink, or turning the skill off.
      yield* authorizeIssued(entry.sessionId, entry, true);
      if (!(yield* stillOn)) return yield* memoryChanged();
      // Reading whether it is on can also wait after authorizeIssued returns.
      yield* teamsAccess.requireEnabled;
    }),
  );
  return TeamProjectService.of({
    teams,
    executeStorage,
    execute,
    authorizeOutgoingCommand,
    prepareOutgoingCommand,
    signOutAccount,
    syncSharedSkills: teamsAccess.enabled.pipe(
      Effect.flatMap((on) => (on ? sharedSkills.sync : Effect.void)),
    ),
  });
});

/** Publishes edits to shared skills for as long as the server runs. */
export const runSkillSync = (service: TeamProjectService["Service"]) =>
  service.syncSharedSkills.pipe(
    Effect.repeat(Schedule.spaced(SKILL_SYNC_INTERVAL)),
    Effect.forkScoped,
  );
export const layer = Layer.effect(TeamProjectService, make.pipe(Effect.tap(runSkillSync)));
