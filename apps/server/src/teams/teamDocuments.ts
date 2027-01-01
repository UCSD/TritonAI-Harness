import {
  type TeamDocument,
  MAX_TEAM_DOCUMENT_BYTES,
  type TeamDocumentChange,
  type TeamDocumentVersion,
  type TeamStorage,
  type TeamStorageCommand,
  type TeamStorageStatus,
  formatTeamNote,
  hasHiddenTeamText,
  summarizeTeamNote,
  type TeamDocumentSummary,
  TeamsError,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import {
  isTeamDailyPath,
  summarizeTeamDaily,
  teamDailyAuthor,
  teamDailyMarkerAuthor,
} from "../memory/teamDaily.ts";
import { MAX_SKILL_BUNDLE_BYTES } from "./teamSkillFiles.ts";
import {
  FetchHttpClient,
  HttpClient,
  HttpClientRequest,
  type HttpClientResponse,
} from "effect/http";

const MAX_BYTES = MAX_TEAM_DOCUMENT_BYTES;
const roots = { memory: "Memory", sop: "SOPs", skill: "Skills" } as const;
const uuid = "[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}";
const documentPath = new RegExp(
  `^(Memory|SOPs|Skills)/([A-Za-z0-9_-]{43})/(${uuid})/(${uuid})\\.md$`,
  "u",
);
/** A skill's files, saved beside its document under a name that says which skill and version. */
const skillFilesPath = (path: string, digest: string) =>
  `${path.replace(/\.md$/u, "")}-${digest}.json`;
const skillFilesName = /-[a-f0-9]{64}\.json$/u;
/** Whether a path holds a skill's files, which lists leave out: they are part of its document. */
export const isTeamSkillFilesPath = (path: string) =>
  path.startsWith("Skills/") &&
  skillFilesName.test(path) &&
  documentPath.test(path.replace(skillFilesName, ".md"));
/** Whether a path is one of the Harness documents under `Memory`, `SOPs`, or `Skills`. */
export const isTeamDocumentPath = (path: string) => documentPath.test(path);
/** Whether a list can say what a file is about: a Harness document or a daily memory file. */
export const isSummarizedPath = (path: string) => isTeamDocumentPath(path) || isTeamDailyPath(path);
const Modifier = Schema.Struct({
  displayName: Schema.optionalKey(Schema.String),
  email: Schema.optionalKey(Schema.String),
});
const Modified = Schema.Struct({
  lastModifiedDateTime: Schema.optionalKey(Schema.String),
  lastModifiedBy: Schema.optionalKey(
    Schema.Struct({
      user: Schema.optionalKey(Modifier),
      application: Schema.optionalKey(Modifier),
    }),
  ),
});
const Item = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  eTag: Schema.optionalKey(Schema.String),
  size: Schema.optionalKey(Schema.Int),
  parentReference: Schema.Struct({ id: Schema.String }),
  folder: Schema.optionalKey(Schema.Struct({})),
  file: Schema.optionalKey(Schema.Struct({})),
  remoteItem: Schema.optionalKey(Schema.Unknown),
  "@microsoft.graph.downloadUrl": Schema.optionalKey(Schema.String),
  ...Modified.fields,
});
const Version = Schema.Struct({
  id: Schema.String,
  size: Schema.optionalKey(Schema.Int),
  ...Modified.fields,
});
const Versions = Schema.Struct({ value: Schema.Array(Version) });
/** Kept versions a history lists; SharePoint keeps up to 500 by default. */
const MAX_VERSIONS = 50;
const unavailable = (message: string) => new TeamsError({ code: "unavailable", message });
const conflict = () =>
  new TeamsError({
    code: "conflict",
    message:
      "This document changed. Reopen it before saving or deleting; your draft has been kept.",
  });
const invalid = () =>
  new TeamsError({
    code: "invalid_request",
    message: "Only Harness team documents can be opened or changed here.",
  });
const decodeItem = Schema.decodeUnknownEffect(Schema.fromJsonString(Item));
const decodeVersions = Schema.decodeUnknownEffect(Schema.fromJsonString(Versions));
const decodeVersion = Schema.decodeUnknownEffect(Schema.fromJsonString(Version));
const decodeNames = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({ value: Schema.Array(Schema.Struct({ name: Schema.String })) }),
  ),
);
const versionId = /^[A-Za-z0-9._-]{1,32}$/u;

/**
 * Who SharePoint says last saved an item or version, and when. Names are Microsoft display names,
 * so hidden and control characters are removed before anyone reads them.
 */
const changeOf = (modified: typeof Modified.Type): TeamDocumentChange | undefined => {
  const at = DateTime.make(modified.lastModifiedDateTime ?? "");
  if (Option.isNone(at)) return undefined;
  const who = modified.lastModifiedBy?.user ?? modified.lastModifiedBy?.application;
  const name = Array.from(
    (who?.displayName || who?.email || "").replace(/[\p{Cc}\p{Cf}]/gu, "").trim(),
  )
    .slice(0, 60)
    .join("");
  return { by: name || "An unknown account", at: DateTime.formatIso(at.value) };
};
const withChange = <A extends object>(value: A, modified: typeof Modified.Type) => {
  const change = changeOf(modified);
  return change ? { ...value, lastChange: change } : value;
};

/** Bounds the stream itself, including a chunked response with no Content-Length. */
const readBytes = Effect.fn("teamDocuments.readBytes")(function* (
  response: HttpClientResponse.HttpClientResponse,
  max: number,
) {
  let size = 0;
  const chunks: Uint8Array[] = [];
  yield* response.stream.pipe(
    Stream.runForEach((chunk) =>
      Effect.gen(function* () {
        size += chunk.byteLength;
        if (size > max) return yield* unavailable("This document is too large to open in Harness.");
        chunks.push(chunk);
      }),
    ),
    Effect.mapError(() => unavailable("The document could not be read within its size limit.")),
  );
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
});
const decodeText = (bytes: Uint8Array) =>
  Effect.try({
    try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    catch: () => unavailable("The document is not valid UTF-8 text."),
  });
const readText = Effect.fn("teamDocuments.readText")(function* (
  response: HttpClientResponse.HttpClientResponse,
  max = MAX_BYTES,
) {
  return yield* decodeText(yield* readBytes(response, max));
});

/**
 * The signed download address Graph gave for an item, only on the team's own SharePoint site.
 * The trusted membership service pins that site. Never expose the signed URL or forward a Graph
 * bearer to its download host.
 */
const downloadUrl = (item: typeof Item.Type, storage: TeamStorage) =>
  signedUrl(item["@microsoft.graph.downloadUrl"] ?? "", storage);
const signedUrl = Effect.fn("teamDocuments.signedUrl")(function* (
  address: string,
  storage: TeamStorage,
) {
  const url = yield* Effect.try({
    try: () => new URL(address),
    catch: () => unavailable("Shared storage did not provide a valid document download."),
  });
  const siteHost = storage.siteId.split(",")[0]?.toLowerCase() ?? "";
  if (
    url.protocol !== "https:" ||
    !/^[a-z0-9][a-z0-9-]*\.sharepoint\.com$/u.test(siteHost) ||
    url.hostname !== siteHost ||
    url.port ||
    url.username ||
    url.password
  )
    return yield* unavailable("Shared storage returned an unexpected download host.");
  return url;
});

/**
 * Writes (`text`) or removes (`null`) the caller's own daily team memory file or change marker.
 * Internal: Harness writes these on the author's behalf; no client sends this command.
 */
export interface TeamDailyWriteCommand {
  readonly action: "daily-write";
  readonly teamId: string;
  readonly path: string;
  readonly text: string | null;
  /** The version this device last wrote, or null for a file it has never confirmed writing. */
  readonly etag: string | null;
  /** Runs immediately before each request that changes the file; failing abandons the write. */
  readonly guard: Effect.Effect<void, TeamsError>;
  /** Only content PUT/DELETE requests, after the final guard and token refresh. */
  readonly observeMutation?: (state: "sent" | "rejected") => Effect.Effect<void>;
  /**
   * Replace the file even if it isn't the version last written. Only for change markers, which
   * hold no memory; a daily file someone changed is never overwritten or removed.
   */
  readonly replaceChanged?: boolean;
}

/**
 * The files of the skill document at `path`, by the fingerprint its header names. Internal: no
 * client sends these. `files-tidy` removes every version's files but `digest`'s.
 */
export type TeamSkillFilesCommand = { readonly teamId: string; readonly path: string } & (
  | { readonly action: "files-read"; readonly digest: string }
  | { readonly action: "files-write"; readonly digest: string; readonly bytes: Uint8Array }
  | { readonly action: "files-tidy"; readonly digest: string | null }
);

type DocumentCommand = Extract<
  TeamStorageCommand,
  {
    action:
      | "publish"
      | "read-file"
      | "update-file"
      | "delete-file"
      | "list-versions"
      | "read-version";
  }
>;
/** What a document command adds to the storage status: the document, or a history read. */
type DocumentResult = Pick<TeamStorageStatus, "document" | "history" | "priorVersion"> & {
  /** From `files-read`; never sent to a client. */
  readonly skillFiles?: Uint8Array;
};
type Send = (
  request: HttpClientRequest.HttpClientRequest,
) => Effect.Effect<HttpClientResponse.HttpClientResponse, TeamsError>;
/** Sends a few reads at once behind one membership check. */
type SendReads = (
  urls: readonly string[],
) => Effect.Effect<readonly HttpClientResponse.HttpClientResponse[], TeamsError>;

/**
 * Documents are read for the team's local copy and the Teams page, never written into a provider
 * home. Version history is read-only: SharePoint keeps it, and Harness lists and reads it but
 * never restores a version.
 */
export const executeDocument = Effect.fn("teamDocuments.executeDocument")(
  function* (input: {
    command: DocumentCommand | TeamDailyWriteCommand | TeamSkillFilesCommand;
    storage: TeamStorage;
    actorId: string;
    canWrite: boolean;
    canManage: boolean;
    send: Send;
    sendReads: SendReads;
    verifyCurrent: Effect.Effect<void, TeamsError>;
  }) {
    const { command, storage, send, sendReads, verifyCurrent } = input;
    const http = yield* HttpClient.HttpClient;
    const reading =
      command.action === "read-file" ||
      command.action === "files-read" ||
      command.action === "list-versions" ||
      command.action === "read-version";
    if (!reading && !input.canWrite)
      return yield* new TeamsError({
        code: "forbidden",
        message: "You have read-only access to this team.",
      });
    const root = `https://graph.microsoft.com/v1.0/drives/${encodeURIComponent(storage.driveId)}/items/`;
    const endpoint = (id: string) => `${root}${encodeURIComponent(id)}`;
    const download = Effect.fn("teamDocuments.download")(function* (url: URL) {
      yield* verifyCurrent;
      return yield* http.execute(HttpClientRequest.get(url.href)).pipe(
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
        Effect.mapError(() => unavailable("The document download failed.")),
      );
    });
    const parse = (response: HttpClientResponse.HttpClientResponse) =>
      readText(response).pipe(
        Effect.flatMap(decodeItem),
        Effect.mapError(() => unavailable("Shared storage returned invalid document metadata.")),
      );
    const checked = (item: typeof Item.Type, parentId: string, name: string, folder: boolean) => {
      if (
        item.parentReference.id !== parentId ||
        item.name !== name ||
        item.remoteItem !== undefined ||
        (folder
          ? item.folder === undefined || item.file !== undefined
          : item.file === undefined || item.folder !== undefined)
      )
        return Effect.fail(
          unavailable("The document moved or its folder is no longer valid. Refresh this team."),
        );
      return Effect.succeed(item);
    };
    const itemUrl = (names: readonly string[]) =>
      `${endpoint(storage.folderId)}:/${names.map(encodeURIComponent).join("/")}`;
    const accept = Effect.fnUntraced(function* (
      response: HttpClientResponse.HttpClientResponse,
      parentId: string,
      name: string,
      folder: boolean,
    ) {
      if (response.status !== 200 && response.status !== 201)
        return yield* new TeamsError({
          code: response.status === 404 ? "not_found" : "unavailable",
          message: "The team document is unavailable. Refresh your membership and files.",
        });
      return yield* checked(yield* parse(response), parentId, name, folder);
    });
    const child = Effect.fn("teamDocuments.child")(function* (
      parentId: string,
      names: string[],
      folder: boolean,
      create: boolean,
    ) {
      const name = names.at(-1)!;
      const url = itemUrl(names);
      const lookup = send(HttpClientRequest.get(url));
      let response = yield* lookup;
      if (response.status === 404 && folder && create) {
        const parentPath = names.slice(0, -1).map(encodeURIComponent).join("/");
        const collection = parentPath
          ? `${endpoint(storage.folderId)}:/${parentPath}:/children`
          : `${endpoint(storage.folderId)}/children`;
        response = yield* send(
          HttpClientRequest.post(collection).pipe(
            HttpClientRequest.bodyJsonUnsafe({
              name,
              folder: {},
              "@microsoft.graph.conflictBehavior": "fail",
            }),
          ),
        );
        if (response.status === 409) response = yield* lookup;
      }
      return yield* accept(response, parentId, name, folder);
    });
    const documentAt =
      command.action === "publish"
        ? `${roots[command.kind]}/${input.actorId}/${command.deviceId}/${command.recordId}.md`
        : command.path;
    const match = documentPath.exec(documentAt);
    const digest =
      command.action === "files-read" || command.action === "files-write" ? command.digest : null;
    const path = digest === null ? documentAt : skillFilesPath(documentAt, digest);
    // Daily team memory can be read by every member, and written only by its author's devices.
    const dailyAuthor = isTeamDailyPath(path) ? teamDailyAuthor(path) : teamDailyMarkerAuthor(path);
    if (command.action === "daily-write") {
      if (dailyAuthor !== input.actorId) return yield* invalid();
    } else if (!match && !(dailyAuthor !== null && command.action === "read-file")) {
      return yield* invalid();
    }
    if (
      (command.action === "files-read" ||
        command.action === "files-write" ||
        command.action === "files-tidy") &&
      (match?.[1] !== "Skills" ||
        (digest !== null && !/^[a-f0-9]{64}$/u.test(digest)) ||
        // Only a skill's author saves files for it; anyone who writes to the team can remove them.
        (command.action === "files-write" && match[2] !== input.actorId))
    )
      return yield* invalid();
    if (
      command.action === "delete-file" &&
      match?.[1] === "Memory" &&
      match[2] !== input.actorId &&
      !input.canManage
    )
      return yield* new TeamsError({
        code: "forbidden",
        message: "Only the author or a team owner can remove this memory note.",
      });
    // Skills become agent instructions: say what they are for, and keep nothing out of review.
    // Checked before any folder is created.
    if (
      match?.[1] === "Skills" &&
      (command.action === "publish" || command.action === "update-file")
    ) {
      if (command.action === "publish" && !command.description?.trim())
        return yield* new TeamsError({
          code: "invalid_request",
          message: "Describe what this skill is for before publishing it.",
        });
      if (hasHiddenTeamText(command.action === "publish" ? formatTeamNote(command) : command.text))
        return yield* new TeamsError({
          code: "invalid_request",
          message:
            "Skill documents can't contain hidden or control characters. Remove them and try again.",
        });
    }
    const parts = path.split("/");
    /** Resolves the document's folders, and the document with `file`, from the team root. */
    const resolve = Effect.fn("teamDocuments.resolve")(function* (file: boolean) {
      const names = file ? parts : parts.slice(0, -1);
      const responses = yield* sendReads(
        names.map((_, index) => itemUrl(parts.slice(0, index + 1))),
      );
      let parentId = storage.folderId;
      for (const [index, name] of parts.slice(0, -1).entries())
        parentId = (yield* accept(responses[index]!, parentId, name, true)).id;
      const item = file ? yield* accept(responses.at(-1)!, parentId, parts.at(-1)!, false) : null;
      return { parentId, item };
    });
    const locateParent = Effect.fn("teamDocuments.locateParent")(function* (create: boolean) {
      if (!create) return (yield* resolve(false)).parentId;
      let id = storage.folderId;
      for (let depth = 1; depth < parts.length; depth++)
        id = (yield* child(id, parts.slice(0, depth), true, create)).id;
      return id;
    });
    const filename = parts.at(-1)!;
    // Resolve mutations from the authorized team root, so a moved parent ID cannot redirect a write into another team.
    const anchoredPath = `${endpoint(storage.folderId)}:/${parts.map(encodeURIComponent).join("/")}`;
    if (command.action === "daily-write") {
      // A daily file is only changed at the version this device last confirmed. If it isn't that
      // version, someone changed it in SharePoint: nothing is sent, and the day is checked and
      // held until what it holds is known. The guard is checked here and, last, inside `send`
      // after any token refresh, before each changing request.
      const guarded = verifyCurrent.pipe(Effect.andThen(command.guard));
      const changedElsewhere = () =>
        new TeamsError({
          code: "conflict",
          message:
            "This day's shared memory was changed in SharePoint, so Harness won't change it.",
        });
      const missing = (error: TeamsError) => error.code === "not_found";
      const currentTag = (parent: string) =>
        child(parent, parts, false, false).pipe(
          Effect.map((item) => item.eTag ?? null),
          Effect.catchIf(missing, () => Effect.succeed(null)),
        );
      if (command.text === null) {
        const parent = yield* locateParent(false).pipe(
          Effect.catchIf(missing, () => Effect.succeed(null)),
        );
        if (parent === null) return null;
        let etag = command.etag;
        if (etag === null && !command.replaceChanged) return yield* changedElsewhere();
        for (let attempt = 0; attempt < 2; attempt++) {
          yield* guarded;
          const request = HttpClientRequest.delete(anchoredPath);
          const response = yield* send(
            etag ? request.pipe(HttpClientRequest.setHeader("if-match", etag)) : request,
          );
          if (response.status === 204 || response.status === 404) {
            yield* verifyCurrent;
            return null;
          }
          if (response.status !== 412) break;
          if (!command.replaceChanged) return yield* changedElsewhere();
          etag = yield* currentTag(parent);
          if (etag === null) return null;
        }
        return yield* unavailable("The daily note could not be removed. Harness will try again.");
      }
      const bytes = new TextEncoder().encode(command.text);
      if (bytes.byteLength > MAX_BYTES)
        return yield* new TeamsError({
          code: "invalid_request",
          message: "This day's team memory is larger than 64 KB, so it can't be shared.",
        });
      const parent = yield* locateParent(true);
      let etag = command.etag;
      if (etag === null && isTeamDailyPath(path)) {
        // A delayed create must never resurrect withdrawn memory after this path is removed.
        // Reserve it without content first; every memory-bearing request then needs its ETag.
        yield* guarded;
        const reserved = yield* send(
          HttpClientRequest.put(
            `${anchoredPath}:/content?@microsoft.graph.conflictBehavior=fail`,
          ).pipe(
            HttpClientRequest.bodyUint8Array(new Uint8Array(), "text/markdown; charset=utf-8"),
          ),
        );
        if (reserved.status === 409 || reserved.status === 412) return yield* changedElsewhere();
        if (reserved.status !== 200 && reserved.status !== 201)
          return yield* unavailable(
            "The daily note could not be prepared. Harness will try again.",
          );
        const saved = yield* checked(yield* parse(reserved), parent, filename, false);
        if (!saved.eTag)
          return yield* unavailable("Shared storage did not confirm the daily note's version.");
        etag = saved.eTag;
      }
      for (let attempt = 0; attempt < 3; attempt++) {
        yield* guarded;
        // Without a confirmed version, only a new file is created; an existing one is left alone.
        const request = HttpClientRequest.put(
          `${anchoredPath}:/content${etag ? "" : "?@microsoft.graph.conflictBehavior=fail"}`,
        ).pipe(HttpClientRequest.bodyUint8Array(bytes, "text/markdown; charset=utf-8"));
        const response = yield* send(
          etag ? request.pipe(HttpClientRequest.setHeader("if-match", etag)) : request,
        );
        if (response.status === 200 || response.status === 201) {
          const saved = yield* checked(yield* parse(response), parent, filename, false);
          if (!saved.eTag)
            return yield* unavailable("Shared storage did not confirm the daily note's version.");
          yield* verifyCurrent;
          return { path, etag: saved.eTag, text: command.text } satisfies TeamDocument;
        }
        const notTheVersion =
          response.status === 409 || response.status === 412 || (response.status === 404 && etag);
        if (!notTheVersion) break;
        if (!command.replaceChanged) return yield* changedElsewhere();
        etag = response.status === 404 ? null : yield* currentTag(parent);
      }
      return yield* unavailable("The daily note could not be saved. Harness will try again.");
    }
    /**
     * Removes the files saved beside a skill's document, except the version to keep. Nothing else
     * shows them to anyone, so a failure is always reported.
     */
    const tidySkillFiles = Effect.fn("teamDocuments.tidySkillFiles")(function* (
      keep: string | null,
    ) {
      const folder = parts.slice(0, -1);
      const prefix = `${parts.at(-1)!.replace(/\.md$/u, "")}-`;
      // One author's folder holds two files for each skill they share, up to 500 skills.
      const listed = yield* send(
        HttpClientRequest.get(`${itemUrl(folder)}:/children?$select=id,name&$top=999`),
      );
      if (listed.status === 404) return;
      if (listed.status !== 200)
        return yield* unavailable("A skill's earlier files could not be listed.");
      const { value } = yield* readText(listed, 16 * MAX_BYTES).pipe(
        Effect.flatMap(decodeNames),
        Effect.mapError(() => unavailable("Shared storage returned an invalid file list.")),
      );
      for (const { name } of value) {
        const found = name.startsWith(prefix)
          ? /^([a-f0-9]{64})\.json$/u.exec(name.slice(prefix.length))?.[1]
          : undefined;
        if (!found || found === keep) continue;
        const removed = yield* send(HttpClientRequest.delete(itemUrl([...folder, name])));
        if (removed.status !== 204 && removed.status !== 404)
          return yield* unavailable("This skill's files could not all be removed. Try again.");
      }
    });
    if (command.action === "files-tidy") {
      yield* tidySkillFiles(command.digest);
      return null;
    }
    if (command.action === "files-write") {
      if (command.bytes.byteLength > MAX_SKILL_BUNDLE_BYTES)
        return yield* new TeamsError({
          code: "invalid_request",
          message: "This skill's files are too large to share.",
        });
      const parent = yield* locateParent(true);
      yield* verifyCurrent;
      // The name says what the bytes are, so saving them again changes nothing.
      const response = yield* send(
        HttpClientRequest.put(`${anchoredPath}:/content`).pipe(
          HttpClientRequest.bodyUint8Array(command.bytes, "application/json"),
        ),
      );
      if (response.status !== 200 && response.status !== 201)
        return yield* unavailable("This skill's files could not be saved. Try again.");
      yield* checked(yield* parse(response), parent, filename, false);
      yield* verifyCurrent;
      return null;
    }
    const parentId = yield* locateParent(command.action === "publish");
    /** The document, still in the folder this request first resolved. */
    const resolveIn = Effect.fnUntraced(function* (expectedParent: string) {
      const { parentId: current, item } = yield* resolve(true);
      if (current !== expectedParent || !item) return yield* conflict();
      return item;
    });
    const readContent = Effect.fn("teamDocuments.read")(function* (max: number, tooLarge: string) {
      const item = yield* resolveIn(parentId);
      if (!item.eTag || item.size === undefined || item.size < 0 || item.size > max)
        return yield* unavailable(tooLarge);
      const response = yield* download(yield* downloadUrl(item, storage));
      if (response.status !== 200)
        return yield* unavailable(
          "The document download expired or was redirected. Refresh and try again.",
        );
      const bytes = yield* readBytes(response, max);
      const latest = yield* resolveIn(parentId);
      if (latest.id !== item.id || latest.eTag !== item.eTag) return yield* conflict();
      yield* verifyCurrent;
      return { item: { ...item, eTag: item.eTag }, bytes };
    });
    const read = Effect.fnUntraced(function* () {
      const { item, bytes } = yield* readContent(
        MAX_BYTES,
        "The document is missing a version or exceeds 64 KB.",
      );
      return withChange(
        { path, etag: item.eTag, text: yield* decodeText(bytes) },
        item,
      ) satisfies TeamDocument;
    });
    if (command.action === "files-read")
      return {
        skillFiles: (yield* readContent(
          MAX_SKILL_BUNDLE_BYTES,
          "This skill's files are too large to open.",
        )).bytes,
      };
    if (command.action === "read-file") return yield* read();
    if (command.action === "list-versions" || command.action === "read-version") {
      // Versions are read by the item id just resolved from the team root, then the path is
      // resolved again, so a document moved or replaced meanwhile is refused.
      const item = yield* child(parentId, parts, false, false);
      const stillHere = Effect.gen(function* () {
        if ((yield* resolveIn(parentId)).id !== item.id) return yield* conflict();
        yield* verifyCurrent;
      });
      const versions = `${endpoint(item.id)}/versions`;
      const toVersion = (version: typeof Version.Type): TeamDocumentVersion => {
        const change = changeOf(version);
        return { id: version.id, size: version.size ?? 0, ...(change ? { change } : {}) };
      };
      const invalidHistory = () => unavailable("Shared storage returned invalid version history.");
      if (command.action === "list-versions") {
        const response = yield* send(HttpClientRequest.get(versions));
        if (response.status !== 200)
          return yield* unavailable("This document's history could not be read. Try again.");
        const listed = yield* readText(response, 16 * MAX_BYTES).pipe(
          Effect.flatMap(decodeVersions),
          Effect.mapError(invalidHistory),
        );
        if (listed.value.some((version) => !versionId.test(version.id)))
          return yield* invalidHistory();
        const newest = listed.value
          .toSorted(
            (a, b) =>
              (Date.parse(b.lastModifiedDateTime ?? "") || 0) -
              (Date.parse(a.lastModifiedDateTime ?? "") || 0),
          )
          .slice(0, MAX_VERSIONS);
        yield* stillHere;
        return { history: { path, versions: newest.map(toVersion) } };
      }
      const at = `${versions}/${encodeURIComponent(command.versionId)}`;
      const found = yield* send(HttpClientRequest.get(at));
      // A version that is gone means the document changed, not that the team was lost.
      if (found.status === 404)
        return yield* new TeamsError({
          code: "conflict",
          message: "Shared storage no longer keeps that version. Reopen the history.",
        });
      if (found.status !== 200)
        return yield* unavailable("That version could not be read. Try again.");
      const version = yield* readText(found).pipe(
        Effect.flatMap(decodeVersion),
        Effect.mapError(invalidHistory),
      );
      if (version.id !== command.versionId) return yield* invalidHistory();
      if (version.size !== undefined && version.size > MAX_BYTES)
        return yield* unavailable("That version is larger than 64 KB, so Harness can't open it.");
      // Graph answers with the bytes or, usually, a redirect to a signed download on the team's
      // site. The bearer stays with Graph: the signed address is fetched without it.
      let content = yield* send(HttpClientRequest.get(`${at}/content`));
      if ([302, 303, 307].includes(content.status))
        content = yield* download(yield* signedUrl(content.headers.location ?? "", storage));
      if (content.status !== 200)
        return yield* unavailable("That version's download expired or was redirected. Try again.");
      const text = yield* readText(content);
      yield* stillHere;
      return { priorVersion: { path, version: toVersion(version), text } };
    }
    if (command.action === "delete-file") {
      const skill = match?.[1] === "Skills";
      const current = yield* child(parentId, parts, false, false).pipe(
        Effect.map((item) => item.eTag),
        // Deleting a skill again removes files an earlier try left behind.
        Effect.catchIf(
          (error) => skill && error.code === "not_found",
          () => Effect.succeed(null),
        ),
      );
      if (current !== null && current !== command.etag) return yield* conflict();
      yield* verifyCurrent;
      if (current !== null) {
        const response = yield* send(
          HttpClientRequest.delete(anchoredPath).pipe(
            HttpClientRequest.setHeader("if-match", command.etag),
          ),
        );
        if (response.status === 409 || response.status === 412) return yield* conflict();
        if (response.status !== 204 && response.status !== 404)
          return yield* unavailable("The document could not be removed. Refresh before retrying.");
      }
      if (skill) yield* tidySkillFiles(null);
      yield* verifyCurrent;
      return null;
    }
    const text = command.action === "publish" ? formatTeamNote(command) : command.text;
    const bytes = new TextEncoder().encode(text);
    if (bytes.byteLength > MAX_BYTES)
      return yield* new TeamsError({
        code: "invalid_request",
        message: "Team documents must be smaller than 64 KB.",
      });
    if (command.action === "update-file") {
      const item = yield* child(parentId, parts, false, false);
      if (item.eTag !== command.etag) {
        const found = yield* read();
        if (found.text === text) return found;
        return yield* conflict();
      }
    }
    yield* verifyCurrent;
    const query = command.action === "publish" ? "?@microsoft.graph.conflictBehavior=fail" : "";
    const request = HttpClientRequest.put(`${anchoredPath}:/content${query}`).pipe(
      HttpClientRequest.bodyUint8Array(bytes, "text/markdown; charset=utf-8"),
    );
    const response = yield* send(
      command.action === "publish"
        ? request
        : request.pipe(HttpClientRequest.setHeader("if-match", command.etag)),
    );
    if ([409, 412].includes(response.status)) {
      // Recovers an upload whose success response was lost without replacing a different file.
      const found = yield* read();
      if (found.text === text) return found;
      return yield* conflict();
    }
    if (response.status !== 200 && response.status !== 201)
      return yield* unavailable(
        "The document was not confirmed saved. Keep your draft and retry the same operation.",
      );
    const saved = yield* checked(yield* parse(response), parentId, filename, false);
    if (!saved.eTag)
      return yield* unavailable(
        "Shared storage did not confirm a document version. Keep your draft and retry.",
      );
    if ((yield* locateParent(false)) !== parentId) return yield* conflict();
    yield* verifyCurrent;
    return withChange({ path, etag: saved.eTag, text }, saved) satisfies TeamDocument;
  },
  Effect.map((result): DocumentResult =>
    result !== null && ("history" in result || "priorVersion" in result || "skillFiles" in result)
      ? { document: null, ...result }
      : { document: result },
  ),
);

/** Enough of a document's start for the header `formatTeamNote` writes, whose fields are capped. */
const SUMMARY_BYTES = 4096;
/** A daily file is named by its threads, which are headings spread through it. */
const DAILY_SUMMARY_BYTES = 16 * 1024;

/**
 * Reads the start of one document a list just found, for its title and description. Runs inside
 * the list's own authorized storage call: the item was resolved again from the team root and must
 * still be the listed item, version, and folder. Any problem here leaves this document without a
 * summary, so it can still be opened in full.
 */
export const summarizeDocument = Effect.fn("teamDocuments.summarizeDocument")(function* (input: {
  storage: TeamStorage;
  file: { id: string; path: string; etag: string; parentId: string };
  /** The item at the file's path, read again through the list's own access check. */
  response: HttpClientResponse.HttpClientResponse;
}) {
  const { storage, file, response } = input;
  const daily = isTeamDailyPath(file.path);
  const limit = daily ? DAILY_SUMMARY_BYTES : SUMMARY_BYTES;
  const http = yield* HttpClient.HttpClient;
  const read = Effect.gen(function* () {
    if (response.status !== 200) return null;
    const item = yield* readText(response).pipe(Effect.flatMap(decodeItem));
    if (
      item.id !== file.id ||
      item.eTag !== file.etag ||
      item.parentReference.id !== file.parentId ||
      item.file === undefined ||
      item.folder !== undefined ||
      item.remoteItem !== undefined
    )
      return null;
    const url = yield* downloadUrl(item, storage);
    const download = yield* http.execute(
      HttpClientRequest.get(url.href).pipe(
        HttpClientRequest.setHeader("range", `bytes=0-${limit - 1}`),
      ),
    );
    // A host that ignores the range answers 200 with the whole file; only its start is read.
    if (download.status !== 200 && download.status !== 206) return null;
    const chunks: Uint8Array[] = [];
    let size = 0;
    yield* download.stream.pipe(
      Stream.runForEachWhile((chunk) =>
        Effect.sync(() => {
          chunks.push(chunk);
          size += chunk.byteLength;
          return size < limit;
        }),
      ),
    );
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const start = new TextDecoder().decode(bytes.subarray(0, limit));
    // A cut-off final line could hold half a title or a broken character.
    const text = size >= limit ? start.slice(0, Math.max(0, start.lastIndexOf("\n"))) : start;
    return (
      daily ? summarizeTeamDaily(text) : summarizeTeamNote(text)
    ) satisfies TeamDocumentSummary;
  });
  return yield* read.pipe(
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
    Effect.orElseSucceed(() => null),
  );
});
