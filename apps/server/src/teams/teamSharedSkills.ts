// @effect-diagnostics nodeBuiltinImport:off - Synchronous SHA-256 document fingerprints and record ids use Node crypto.
/**
 * The user's own skills kept in a team's Skills folder. Harness publishes the file's instructions
 * once the user chooses it, then again whenever the file changes. It never writes the other way,
 * and never over a change someone made to the team's copy. See docs/internals/team-memory.md.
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
import type { TeamLocalSkills } from "./TeamLocalSkills.ts";
import { identityOf, type TeamMemoryAccount } from "./teamMemoryMirror.ts";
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

export const versionOf = (text: string) =>
  NodeCrypto.createHash("sha256").update(text).digest("hex");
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

/** What sharing a `SKILL.md` publishes: its instructions under a team document's header. */
const documentOf = Effect.fn("teamSharedSkills.documentOf")(function* (
  localPath: string,
  content: string,
  project: string,
) {
  const text = content.replace(/^\uFEFF/u, "");
  const frontmatter = Option.getOrNull(yield* extractFrontmatter(text).pipe(Effect.option));
  const folder = localPath.split(/[\\/]/u).at(-2) ?? "";
  const title = cutTeamText(titleOf(frontmatter?.name || folder) || "Untitled skill", 80);
  const description = cutTeamText(
    (frontmatter?.description ?? "").replace(/\s+/gu, " ").trim(),
    200,
  );
  const body = text.replace(/^---\r?\n[\s\S]*?\r?\n---[^\S\r\n]*(?:\r?\n|$)/u, "").trim();
  const published = formatTeamNote({ title, description, project, text: body });
  const problem =
    frontmatter === null || !description
      ? "Add a name and description to the top of its SKILL.md to share it."
      : !body
        ? "It has no instructions to share."
        : hasHiddenTeamText(published)
          ? "It contains hidden or control characters. Remove them to share it."
          : published.length > MAX_TEAM_PROJECT_SKILL_CHARS
            ? `It’s longer than ${MAX_TEAM_PROJECT_SKILL_CHARS.toLocaleString("en-US")} characters, the most Harness can add to a message.`
            : null;
  return { title, description, body, text: published, version: versionOf(published), problem };
});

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

  /** Saves `text` over the copy Harness last saved, or over anyone's copy with `replace`. */
  const push = Effect.fn("teamSharedSkills.push")(function* (
    sessionId: string,
    skill: Pick<SharedSkill, "teamId" | "path" | "storage" | "etag" | "published">,
    text: string,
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
    return yield* save(skill.etag).pipe(
      // The copy isn't the version last saved, or access changed; reading it tells them apart.
      Effect.catchIf(
        (error) => error.code === "conflict",
        () =>
          Effect.gen(function* () {
            const current = yield* readCopy(sessionId, skill);
            if (current.text === text)
              return { kind: "saved", etag: current.etag } satisfies Pushed;
            if (!replace && versionOf(current.text) !== skill.published)
              return { kind: "edited", change: current.lastChange ?? null } satisfies Pushed;
            return yield* save(current.etag);
          }),
      ),
      Effect.catchIf(
        (error) => error.code === "not_found",
        // The same code means the team is gone, which the caller must not take for a removed file.
        (error) =>
          account
            .teams(sessionId, { action: "get", teamId: skill.teamId })
            .pipe(
              Effect.flatMap((result) =>
                result.team?.id === skill.teamId && result.team.state !== "archived"
                  ? Effect.succeed({ kind: "gone" } satisfies Pushed)
                  : Effect.fail(error),
              ),
            ),
      ),
    );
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

  const candidates = Effect.fn("teamSharedSkills.candidates")(function* (sharing: Sharing) {
    const shared = yield* sharedBy(sharing);
    const found = yield* Effect.forEach(
      yield* local.list,
      (localPath) =>
        Effect.gen(function* () {
          const file = yield* local.read(localPath).pipe(Effect.orElseSucceed(() => null));
          if (!file) return null;
          const known = shared.get(localPath);
          const document = yield* documentOf(
            localPath,
            file.content,
            known?.project ?? sharing.project,
          );
          return {
            localPath,
            title: document.title,
            description: document.description,
            version: document.version,
            otherFiles: file.otherFiles,
            ...(document.problem ? { problem: document.problem } : {}),
            ...(known ? { sharedPath: known.path } : {}),
          } satisfies TeamLocalSkill;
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
    const known = (yield* sharedBy(sharing)).get(localPath);
    return yield* documentOf(localPath, file.content, known?.project ?? sharing.project);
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
        const again = known ? yield* push(sessionId, target, document.text, request.replace) : null;
        const result =
          again && again.kind !== "gone"
            ? again
            : yield* publish.pipe(
                // Already there: shared before its record was dropped, such as by unlinking.
                Effect.catchIf(
                  (error) => error.code === "conflict",
                  () => push(sessionId, target, document.text, request.replace),
                ),
              );
        if (result.kind === "gone")
          return yield* failure(
            "The team’s copy was removed while it was being shared. Try again.",
          );
        const sharedAt = known?.sharedAt ?? DateTime.formatIso(yield* DateTime.now);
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
          sharedAt,
          ...(result.kind === "edited" ? { edited: result.change } : {}),
        };
        waiting.delete(next.path);
        settling.delete(next.path);
        const kept = (store: Store) => store.skills.filter((skill) => skill.path !== next.path);
        if (kept(yield* readStore).length >= MAX_SHARED)
          return yield* failure("Too many skills are shared from this environment.");
        yield* update((store) => ({ ...store, skills: [...kept(store), next] }));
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
        yield* readCopy(sessionId, skill).pipe(
          Effect.flatMap((copy) =>
            storage.execute(
              sessionId,
              { action: "delete-file", teamId, path, etag: copy.etag },
              { storage: skill.storage },
            ),
          ),
          Effect.catchIf(
            (error) => error.code === "not_found",
            () => Effect.void,
          ),
        );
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
            () => Effect.asVoid(forget((entry) => entry.path === skill.path)),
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
      const file = yield* local.read(skill.localPath);
      if (!file)
        return yield* wait("Your skill was moved or deleted, so the team’s copy isn’t updated.");
      const document = yield* documentOf(skill.localPath, file.content, skill.project);
      if (document.version === skill.published) {
        waiting.delete(path);
        settling.delete(path);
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
      const pushed = yield* push(sessionId, skill, document.text, false);
      settling.delete(path);
      waiting.delete(path);
      // Someone removed it from the team; sharing it again is the user's choice.
      if (pushed.kind === "gone") return yield* Effect.asVoid(forget((e) => e.path === path));
      yield* updateSkill(path, (current) =>
        pushed.kind === "edited"
          ? { ...current, edited: pushed.change }
          : { ...current, published: document.version, etag: pushed.etag },
      );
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
  /** Publishes edits made since the last pass. Reads only local files while nothing changed. */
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
