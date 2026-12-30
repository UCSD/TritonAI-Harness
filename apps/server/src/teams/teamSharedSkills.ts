// @effect-diagnostics nodeBuiltinImport:off - Synchronous SHA-256 document fingerprints and record ids use Node crypto.
/**
 * The user's own skills kept in a team's Skills folder. Harness publishes a skill's instructions
 * and files once the user chooses it, then again whenever one changes. It never writes the other
 * way, and never over a change someone made to the team's copy. See docs/internals/team-memory.md.
 */
import {
  cutTeamText,
  formatTeamNote,
  hasHiddenTeamText,
  MAX_TEAM_PROJECT_SKILL_CHARS,
  type TeamDocument,
  TeamDocumentChange,
  type TeamLocalSkill,
  type TeamSharedSkill,
  teamSkillFilesLine,
  TeamStorage,
  type TeamStorageStatus,
  TeamsError,
} from "@t3tools/contracts";
import { formatPatch, OMIT_HEADERS, structuredPatch } from "diff";
import * as NodeCrypto from "node:crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import type { AccountService } from "../auth/AccountService.ts";
import type { ServerSecretStore } from "../auth/ServerSecretStore.ts";
import { extractFrontmatter } from "../provider/installProviderSkill.ts";
import { isExperimentPaused } from "./experimentalTeams.ts";
import type { TeamLocalSkillFile, TeamLocalSkills } from "./TeamLocalSkills.ts";
import { identityOf, type TeamMemoryAccount } from "./teamMemoryMirror.ts";
import {
  credentialProblem,
  fingerprint,
  isScript,
  packSkillFiles,
  secretFileProblem,
  skillFilesProblem,
} from "./teamSkillFiles.ts";
import type { TeamStorageService } from "./TeamStorageService.ts";

const SECRET_NAME = "team-shared-skills";
const MAX_SHARED = 500;
const SharedSkill = Schema.Struct({
  /** Who shares it: sha256 of `[issuer, subject]`, as the membership service names author folders. */
  identity: Schema.String,
  teamId: Schema.String,
  storage: TeamStorage,
  /** The team's copy. */
  path: Schema.String,
  /** The user's own `SKILL.md`. */
  localPath: Schema.String,
  /** The project label it was shared with. */
  project: Schema.String,
  /** SHA-256 hex of the text Harness last saved to the team's copy. */
  published: Schema.String,
  etag: Schema.String,
  /** Fingerprint of the files `published` names, when it has some. */
  files: Schema.optionalKey(Schema.String),
  sharedAt: Schema.String,
  /** Someone changed the team's copy, so edits to the file wait for the user's decision. */
  edited: Schema.optionalKey(Schema.NullOr(TeamDocumentChange)),
});
type SharedSkill = typeof SharedSkill.Type;
const Store = Schema.fromJsonString(
  Schema.Struct({
    /** Tells this environment's copies from the same person's copies shared elsewhere. */
    installId: Schema.String,
    skills: Schema.Array(SharedSkill).check(Schema.isMaxLength(MAX_SHARED)),
  }),
);
type Store = { readonly installId: string; readonly skills: readonly SharedSkill[] };
const decodeStore = Schema.decodeUnknownEffect(Store);
const encodeStore = Schema.encodeEffect(Store);

export const versionOf = (text: string) => fingerprint(text);
/** What changed between two texts. The added line ends keep an unchanged last line out of it. */
export const patchOf = (before: string, after: string) =>
  formatPatch(
    structuredPatch("", "", `${before}\n`, `${after}\n`, "", "", { context: 2 }),
    OMIT_HEADERS,
  );
const failure = (message: string) => new TeamsError({ code: "unavailable", message });
/** The same id for the same skill each time, so sharing it again finds its earlier copy. */
const recordIdOf = (parts: readonly string[]) => {
  const hex = NodeCrypto.createHash("sha256").update(JSON.stringify(parts)).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};
const titleOf = (name: string) =>
  name
    .split(/[\s:_-]+/u)
    .filter((word) => word.length > 0)
    .map((word) => `${word[0]!.toUpperCase()}${word.slice(1)}`)
    .join(" ");

/** What sharing a skill publishes: its instructions under a team document's header, and its files. */
const documentOf = Effect.fn("teamSharedSkills.documentOf")(function* (
  localPath: string,
  file: TeamLocalSkillFile,
  project: string,
) {
  const text = file.content.replace(/^\uFEFF/u, "");
  const frontmatter = Option.getOrNull(yield* extractFrontmatter(text).pipe(Effect.option));
  const folder = localPath.split(/[\\/]/u).at(-2) ?? "";
  const title = cutTeamText(titleOf(frontmatter?.name || folder) || "Untitled skill", 80);
  const description = cutTeamText(
    (frontmatter?.description ?? "").replace(/\s+/gu, " ").trim(),
    200,
  );
  const instructions = text.replace(/^---\r?\n[\s\S]*?\r?\n---[^\S\r\n]*(?:\r?\n|$)/u, "").trim();
  const bundle = file.files.length > 0 ? packSkillFiles(file.files) : null;
  const body = bundle ? `${teamSkillFilesLine(bundle.reference)}\n\n${instructions}` : instructions;
  const published = formatTeamNote({ title, description, project, text: body });
  const problem =
    file.problem ??
    (frontmatter === null || !description
      ? "Add a name and description to the top of its SKILL.md to share it."
      : !instructions
        ? "It has no instructions to share."
        : hasHiddenTeamText(published)
          ? "It contains hidden or control characters. Remove them to share it."
          : published.length > MAX_TEAM_PROJECT_SKILL_CHARS
            ? `It’s longer than ${MAX_TEAM_PROJECT_SKILL_CHARS.toLocaleString("en-US")} characters, the most Harness can add to a message.`
            : (credentialProblem("Its SKILL.md", text) ??
              skillFilesProblem(file.files) ??
              secretFileProblem(file.files)));
  return {
    title,
    description,
    body,
    text: published,
    version: versionOf(published),
    problem,
    bundle: bundle && { bytes: bundle.bytes, digest: bundle.reference.digest },
    files: file.files.map((entry) => ({ path: entry.path, script: isScript(entry) })),
  };
});

interface Files {
  readonly bytes: Uint8Array;
  readonly digest: string;
}
type Pushed =
  | { readonly kind: "saved"; readonly etag: string }
  | { readonly kind: "edited"; readonly change: TeamDocumentChange | null }
  | { readonly kind: "gone" };

export const makeTeamSharedSkills = Effect.fn("teamSharedSkills.make")(function* (input: {
  readonly account: AccountService["Service"];
  readonly storage: TeamStorageService["Service"];
  readonly secrets: ServerSecretStore["Service"];
  readonly local: TeamLocalSkills["Service"];
  /** The account Teams uses here in the background, or null when none does. */
  readonly memoryAccount: Effect.Effect<TeamMemoryAccount | null, TeamsError>;
  readonly storageUnavailable: (status: TeamStorageStatus["status"]) => TeamsError;
}) {
  const { account, storage, secrets, local } = input;
  /** One change to a team's copies at a time, so stopping never races an update. */
  const lock = yield* Semaphore.make(1);
  const storeLock = yield* Semaphore.make(1);
  /** Why a skill's edits are waiting, by team path, for this server's life. */
  const waiting = new Map<string, string>();
  /** A changed file's version when last seen; it is published once it stops changing. */
  const settling = new Map<string, string>();
  /** A skill's stamp when its files last matched the team's copy, so they aren't read again. */
  const unchanged = new Map<string, string>();

  const readStore = secrets.get(SECRET_NAME).pipe(
    Effect.flatMap((value) =>
      Option.isSome(value)
        ? decodeStore(new TextDecoder().decode(value.value)).pipe(Effect.asSome)
        : Effect.succeedNone,
    ),
    Effect.map(Option.getOrElse((): Store => ({ installId: "", skills: [] }))),
    Effect.mapError(() => failure("Your shared skills could not be read securely.")),
  );
  const update = (change: (store: Store) => Store) =>
    storeLock.withPermits(1)(
      Effect.gen(function* () {
        const current = yield* readStore;
        const next = change(current);
        if (next !== current)
          yield* encodeStore(next).pipe(
            Effect.flatMap((encoded) =>
              secrets.set(SECRET_NAME, new TextEncoder().encode(encoded)),
            ),
            Effect.mapError(() => failure("Your shared skills could not be saved securely.")),
          );
        return next;
      }),
    );
  /** Changes a skill that is still shared; one stopped meanwhile stays stopped. */
  const updateSkill = (path: string, change: (skill: SharedSkill) => SharedSkill) =>
    update((store) => ({
      ...store,
      skills: store.skills.map((skill) => (skill.path === path ? change(skill) : skill)),
    }));
  const forget = (matches: (skill: { path: string; teamId: string }) => boolean) =>
    update((store) => {
      const kept = store.skills.filter((skill) => !matches(skill));
      if (kept.length === store.skills.length) return store;
      for (const skill of store.skills)
        if (matches(skill)) {
          waiting.delete(skill.path);
          settling.delete(skill.path);
          unchanged.delete(skill.path);
        }
      return { ...store, skills: kept };
    });

  const documentIn = (status: TeamStorageStatus) =>
    status.document
      ? Effect.succeed(status.document)
      : Effect.fail(input.storageUnavailable(status.status));
  const readCopy = (sessionId: string, skill: Pick<SharedSkill, "teamId" | "path" | "storage">) =>
    storage
      .execute(
        sessionId,
        { action: "read-file", teamId: skill.teamId, path: skill.path },
        { storage: skill.storage },
      )
      .pipe(Effect.flatMap(documentIn));

  /**
   * Saves a skill's files beside its document, before the document that names them: whoever reads
   * the document can then always open them.
   */
  const pushFiles = (
    sessionId: string,
    skill: Pick<SharedSkill, "teamId" | "path" | "storage">,
    bundle: Files | null,
  ) =>
    bundle === null
      ? Effect.void
      : Effect.asVoid(
          storage.skillFiles(
            sessionId,
            { action: "files-write", teamId: skill.teamId, path: skill.path, ...bundle },
            { storage: skill.storage },
          ),
        );
  const tidyFiles = (
    sessionId: string,
    skill: Pick<SharedSkill, "teamId" | "path" | "storage">,
    keep: string | null,
  ) =>
    Effect.asVoid(
      storage.skillFiles(
        sessionId,
        { action: "files-tidy", teamId: skill.teamId, path: skill.path, digest: keep },
        { storage: skill.storage },
      ),
    );
  /** Removes files of earlier versions; ones left behind go with the next change. */
  const removeOldFiles = (...args: Parameters<typeof tidyFiles>) =>
    tidyFiles(...args).pipe(Effect.ignore);

  /**
   * Runs `gone` when a document isn't there anymore. A lost team answers with the same code, which
   * says nothing about the document.
   */
  const ifGone = <A, B>(
    sessionId: string,
    teamId: string,
    effect: Effect.Effect<A, TeamsError>,
    gone: Effect.Effect<B, TeamsError>,
  ) =>
    effect.pipe(
      Effect.catchIf(
        (error) => error.code === "not_found",
        (error) =>
          account
            .teams(sessionId, { action: "get", teamId })
            .pipe(
              Effect.flatMap(({ team }): Effect.Effect<B, TeamsError> =>
                team?.id === teamId && team.state !== "archived" ? gone : Effect.fail(error),
              ),
            ),
      ),
    );

  /**
   * Saves a skill over the copy Harness last saved, or over anyone's copy with `replace`. Its files
   * go only where that copy is known to be: nobody could see or remove them beside another one.
   */
  const push = Effect.fn("teamSharedSkills.push")(function* (
    sessionId: string,
    skill: Pick<SharedSkill, "teamId" | "path" | "storage" | "etag" | "published">,
    { text, bundle }: { readonly text: string; readonly bundle: Files | null },
    replace: boolean,
  ) {
    const save = (etag: string) =>
      storage
        .execute(
          sessionId,
          { action: "update-file", teamId: skill.teamId, path: skill.path, etag, text },
          { storage: skill.storage },
        )
        .pipe(
          Effect.flatMap(documentIn),
          Effect.map((document: TeamDocument): Pushed => ({ kind: "saved", etag: document.etag })),
        );
    const checkThenSave = Effect.gen(function* () {
      const current = yield* readCopy(sessionId, skill);
      const same = current.text === text;
      if (!same && !replace && versionOf(current.text) !== skill.published)
        return { kind: "edited", change: current.lastChange ?? null } satisfies Pushed;
      yield* pushFiles(sessionId, skill, bundle);
      if (same) return { kind: "saved", etag: current.etag } satisfies Pushed;
      return yield* save(current.etag);
    });
    const saved = (bundle === null ? save(skill.etag) : checkThenSave).pipe(
      // The copy isn't the version last saved, or access changed; reading it tells them apart.
      Effect.catchIf(
        (error) => error.code === "conflict",
        () => checkThenSave,
      ),
    );
    return yield* ifGone(sessionId, skill.teamId, saved, Effect.succeed<Pushed>({ kind: "gone" }));
  });

  const listShared = Effect.fn("teamSharedSkills.list")(function* (
    identity: string,
    teamId: string,
  ) {
    return (yield* readStore).skills
      .filter((skill) => skill.identity === identity && skill.teamId === teamId)
      .map((skill): TeamSharedSkill => {
        const message =
          skill.edited !== undefined
            ? `${skill.edited?.by ?? "Someone"} edited the team’s copy, so your edits aren’t being shared.`
            : (waiting.get(skill.path) ?? null);
        return {
          path: skill.path,
          localPath: skill.localPath,
          state: skill.edited !== undefined ? "edited" : message ? "waiting" : "current",
          message,
        };
      });
  });

  /** Whether the team's copy is this user's own file as Harness last saved it. */
  const isOwnText = (identity: string, path: string, version: string) =>
    readStore.pipe(
      Effect.map((store) =>
        store.skills.some(
          (skill) =>
            skill.identity === identity && skill.path === path && skill.published === version,
        ),
      ),
      Effect.orElseSucceed(() => false),
    );

  interface Sharing {
    readonly identity: string;
    readonly teamId: string;
    /** The label for a skill shared from this project now; one already shared keeps its own. */
    readonly project: string;
  }
  const sharedBy = (sharing: Sharing) =>
    readStore.pipe(
      Effect.map(
        (store) =>
          new Map(
            store.skills
              .filter(
                (skill) => skill.identity === sharing.identity && skill.teamId === sharing.teamId,
              )
              .map((skill) => [skill.localPath, skill]),
          ),
      ),
    );

  /** A local skill as sharing it now would publish it, and as the user chooses it. */
  const describe = Effect.fnUntraced(function* (
    sharing: Sharing,
    localPath: string,
    file: TeamLocalSkillFile,
    known: SharedSkill | undefined,
  ) {
    const document = yield* documentOf(localPath, file, known?.project ?? sharing.project);
    const skill: TeamLocalSkill = {
      localPath,
      title: document.title,
      description: document.description,
      version: document.version,
      files: document.files,
      ...(document.problem ? { problem: document.problem } : {}),
      ...(known ? { sharedPath: known.path } : {}),
    };
    return { ...document, skill };
  });
  const candidates = Effect.fn("teamSharedSkills.candidates")(function* (sharing: Sharing) {
    const shared = yield* sharedBy(sharing);
    const found = yield* Effect.forEach(
      yield* local.list,
      (localPath) =>
        Effect.gen(function* () {
          const file = yield* local.read(localPath).pipe(Effect.orElseSucceed(() => null));
          if (!file) return null;
          return (yield* describe(sharing, localPath, file, shared.get(localPath))).skill;
        }),
      { concurrency: 8 },
    );
    return found
      .filter((skill) => skill !== null)
      .toSorted((a, b) => a.title.localeCompare(b.title) || a.localPath.localeCompare(b.localPath));
  });

  /** One of the user's own skills as sharing it now would publish it. */
  const readOwn = Effect.fn("teamSharedSkills.readOwn")(function* (
    sharing: Sharing,
    localPath: string,
  ) {
    const file = (yield* local.list).includes(localPath) ? yield* local.read(localPath) : null;
    if (!file)
      return yield* new TeamsError({
        code: "not_found",
        message: "This skill isn’t one of yours on this computer anymore. Refresh the list.",
      });
    return yield* describe(sharing, localPath, file, (yield* sharedBy(sharing)).get(localPath));
  });

  const share = Effect.fn("teamSharedSkills.share")(function* (
    sessionId: string,
    request: Sharing & {
      readonly storage: TeamStorage;
      readonly localPath: string;
      readonly version: string;
      readonly replace: boolean;
    },
  ) {
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const { identity, teamId, localPath } = request;
        const known = (yield* sharedBy(request)).get(localPath);
        if (!known && (yield* readStore).skills.length >= MAX_SHARED)
          return yield* failure("Too many skills are shared from this environment.");
        const project = known?.project ?? request.project;
        const document = yield* readOwn(request, localPath);
        if (document.problem)
          return yield* new TeamsError({ code: "invalid_request", message: document.problem });
        if (document.version !== request.version)
          return yield* new TeamsError({
            code: "conflict",
            message: "This skill changed since you opened it. Check it again, then share it.",
          });
        const { installId } = yield* update((store) =>
          store.installId ? store : { ...store, installId: NodeCrypto.randomUUID() },
        );
        const deviceId = recordIdOf([installId]);
        const recordId = recordIdOf([installId, identity, teamId, localPath]);
        const target = {
          teamId,
          storage: request.storage,
          path: known?.path ?? `Skills/${identity}/${deviceId}/${recordId}.md`,
          etag: known?.etag ?? "",
          published: known?.published ?? "",
        };
        const publish = storage
          .execute(
            sessionId,
            {
              action: "publish",
              teamId,
              kind: "skill",
              recordId,
              deviceId,
              title: document.title,
              description: document.description,
              project,
              text: document.body,
            },
            { storage: request.storage },
          )
          .pipe(
            Effect.flatMap(documentIn),
            Effect.map((saved): Pushed => ({ kind: "saved", etag: saved.etag })),
          );
        // A copy may be there without a record, shared before the project was unlinked.
        const again = yield* push(sessionId, target, document, request.replace);
        const result =
          again.kind !== "gone"
            ? again
            : yield* pushFiles(sessionId, target, document.bundle).pipe(Effect.andThen(publish));
        if (result.kind === "gone")
          return yield* failure(
            "The team’s copy was removed while it was being shared. Try again.",
          );
        const digest = document.bundle?.digest;
        // Without a record, any older files there are unknown.
        if (result.kind === "saved" && (!known || known.files !== digest))
          yield* removeOldFiles(sessionId, target, digest ?? null);
        const sharedAt = known?.sharedAt ?? DateTime.formatIso(yield* DateTime.now);
        const files = result.kind === "saved" ? digest : known?.files;
        const next: SharedSkill = {
          identity,
          teamId,
          storage: target.storage,
          path: target.path,
          localPath,
          project,
          // An edited copy keeps the last saved version here, so it is never taken for Harness's own.
          published: result.kind === "saved" ? document.version : target.published,
          etag: result.kind === "saved" ? result.etag : target.etag,
          ...(files ? { files } : {}),
          sharedAt,
          ...(result.kind === "edited" ? { edited: result.change } : {}),
        };
        waiting.delete(next.path);
        settling.delete(next.path);
        unchanged.delete(next.path);
        yield* update((store) => ({
          ...store,
          skills: [...store.skills.filter((skill) => skill.path !== next.path), next],
        }));
      }),
    );
  });

  /** Removes the team's copy and stops updating it. */
  const unshare = Effect.fn("teamSharedSkills.unshare")(function* (
    sessionId: string,
    identity: string,
    teamId: string,
    path: string,
  ) {
    yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const skill = (yield* readStore).skills.find(
          (entry) => entry.identity === identity && entry.teamId === teamId && entry.path === path,
        );
        if (!skill)
          return yield* new TeamsError({
            code: "not_found",
            message: "This skill isn’t shared from this computer.",
          });
        const removed = readCopy(sessionId, skill).pipe(
          Effect.flatMap((copy) =>
            storage.execute(
              sessionId,
              { action: "delete-file", teamId, path, etag: copy.etag },
              { storage: skill.storage },
            ),
          ),
          Effect.flatMap(({ status }) =>
            status === "connected" ? Effect.void : Effect.fail(input.storageUnavailable(status)),
          ),
        );
        // Someone removed the document another way, which can leave its files behind.
        yield* ifGone(sessionId, teamId, removed, tidyFiles(sessionId, skill, null));
        yield* forget((entry) => entry.path === path);
      }),
    );
  });

  /** Stops sharing skills whose team copy someone deleted, given the paths a team list shows. */
  const dropRemoved = Effect.fn("teamSharedSkills.dropRemoved")(function* (
    sessionId: string,
    identity: string,
    teamId: string,
    listed: ReadonlySet<string>,
  ) {
    const missing = (yield* readStore).skills.filter(
      (skill) => skill.identity === identity && skill.teamId === teamId && !listed.has(skill.path),
    );
    yield* Effect.forEach(
      missing,
      (skill) =>
        // SharePoint lists a new file late, so only a failed read of it proves it is gone.
        readCopy(sessionId, skill).pipe(
          Effect.asVoid,
          Effect.catchIf(
            (error) => error.code === "not_found",
            () =>
              tidyFiles(sessionId, skill, null).pipe(
                Effect.andThen(forget((entry) => entry.path === skill.path)),
                Effect.asVoid,
              ),
          ),
          Effect.ignore,
        ),
      { discard: true },
    );
  });

  /** The session that publishes for a skill's author, or null while nobody can. */
  const authorSession = Effect.fn("teamSharedSkills.authorSession")(function* (identity: string) {
    const owner = yield* input.memoryAccount;
    if (owner?.identity !== identity) return null;
    const status = yield* account
      .getStatus(owner.sessionId)
      .pipe(Effect.mapError(() => failure("Your UC San Diego account couldn’t be checked.")));
    return status.status === "signed-in" &&
      status.profile &&
      identityOf(status.profile) === identity
      ? owner.sessionId
      : null;
  });
  const syncOne = Effect.fn("teamSharedSkills.syncOne")(
    function* (path: string) {
      const skill = (yield* readStore).skills.find((entry) => entry.path === path);
      if (!skill || skill.edited !== undefined) return;
      const wait = (message: string) => Effect.sync(() => void waiting.set(path, message));
      const stamp = yield* local.stamp(skill.localPath);
      if (stamp !== null && unchanged.get(path) === stamp) return;
      const file = yield* local.read(skill.localPath);
      if (!file)
        return yield* wait("Your skill was moved or deleted, so the team’s copy isn’t updated.");
      const document = yield* documentOf(skill.localPath, file, skill.project);
      if (document.version === skill.published) {
        waiting.delete(path);
        settling.delete(path);
        if (stamp !== null) unchanged.set(path, stamp);
        return;
      }
      if (document.problem)
        return yield* wait(`Your latest edits aren’t shared. ${document.problem}`);
      // An agent or editor may still be writing; publish only text that held for a whole pass.
      if (settling.get(path) !== document.version) {
        settling.set(path, document.version);
        return;
      }
      const sessionId = yield* authorSession(skill.identity);
      if (!sessionId)
        return yield* wait("Sign in with UC San Diego in Teams to share your latest edits.");
      const pushed = yield* push(sessionId, skill, document, false);
      settling.delete(path);
      waiting.delete(path);
      // Someone removed it from the team; sharing it again is the user's choice.
      if (pushed.kind === "gone") {
        yield* tidyFiles(sessionId, skill, null);
        return yield* Effect.asVoid(forget((e) => e.path === path));
      }
      const digest = document.bundle?.digest;
      yield* updateSkill(path, (current) => {
        if (pushed.kind === "edited") return { ...current, edited: pushed.change };
        const { files: _files, ...rest } = current;
        return {
          ...rest,
          published: document.version,
          etag: pushed.etag,
          ...(digest ? { files: digest } : {}),
        };
      });
      if (pushed.kind === "saved" && skill.files !== digest)
        yield* removeOldFiles(sessionId, skill, digest ?? null);
    },
    (effect, path) =>
      effect.pipe(
        Effect.catch((error) =>
          // Leaving a team ends sharing there; anything else is tried again on a later pass.
          !isExperimentPaused(error) && error.code === "not_found"
            ? forget((skill) => skill.path === path).pipe(Effect.ignore)
            : Effect.sync(() => void waiting.set(path, error.message)),
        ),
        lock.withPermits(1),
      ),
  );
  /** Publishes edits made since the last pass. Only checks local files while nothing changed. */
  const sync = readStore.pipe(
    Effect.flatMap((store) =>
      Effect.forEach(store.skills, (skill) => syncOne(skill.path), { discard: true }),
    ),
    Effect.catch((error) => Effect.logWarning("shared team skills unreadable", error)),
    Effect.withSpan("teamSharedSkills.sync"),
  );
  return {
    candidates,
    readOwn,
    share,
    unshare,
    listShared,
    dropRemoved,
    isOwnText,
    forget,
    sync,
  };
});
