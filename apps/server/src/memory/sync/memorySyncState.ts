import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { writeFileStringAtomically } from "../../atomicWrite.ts";
import { MemorySyncFailure } from "./microsoftSignIn.ts";

export const isNotFound = (error: unknown) =>
  typeof error === "object" &&
  error !== null &&
  "reason" in error &&
  (error as { readonly reason?: { readonly _tag?: string } }).reason?._tag === "NotFound";

const CloudItem = Schema.Struct({
  name: Schema.String,
  parentId: Schema.String,
  eTag: Schema.NullOr(Schema.String),
  folder: Schema.Boolean,
});
const SyncState = Schema.Struct({
  version: Schema.Literal(1),
  accountId: Schema.String,
  driveId: Schema.String,
  rootId: Schema.String,
  deltaLink: Schema.NullOr(Schema.String),
  /** Everything below the cloud root, by item id. */
  items: Schema.Record(Schema.String, CloudItem),
  /** What the last sync saw on both sides, by vault-relative path. */
  synced: Schema.Record(
    Schema.String,
    Schema.Struct({
      sha256: Schema.String,
      eTag: Schema.String,
      ownerId: Schema.optionalKey(Schema.String),
    }),
  ),
  /** Pending path to its processed copy, including moves during upload recovery. */
  inboxMoves: Schema.Record(
    Schema.String,
    Schema.Struct({ path: Schema.String, sha256: Schema.String }),
  ).pipe(Schema.withDecodingDefault(Effect.succeed({}))),
  /** Written before uploading, so a restart can recover an unrecorded success. */
  pendingUploads: Schema.Record(Schema.String, Schema.String).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
});
export type SyncState = {
  -readonly [K in keyof typeof SyncState.Type]: (typeof SyncState.Type)[K] extends Readonly<
    Record<string, infer V>
  >
    ? Record<string, V>
    : (typeof SyncState.Type)[K];
};
const SyncStateJson = Schema.fromJsonString(SyncState);
const decodeSyncState = Schema.decodeUnknownEffect(SyncStateJson);
const encodeSyncState = Schema.encodeEffect(SyncStateJson);

/** Daily processing and OneDrive sync hold the same vault lock when updating this file. */
export function syncStateStore(fs: FileSystem.FileSystem, path: Path.Path, vaultRoot: string) {
  const stateFile = path.join(vaultRoot, ".sync", "state.json");
  const readState = fs.readFileString(stateFile).pipe(
    Effect.flatMap((raw) => decodeSyncState(raw)),
    Effect.map((state): SyncState | null => ({
      ...state,
      items: { ...state.items },
      synced: { ...state.synced },
      inboxMoves: { ...state.inboxMoves },
      pendingUploads: { ...state.pendingUploads },
    })),
    Effect.catchIf(isNotFound, () => Effect.succeed(null)),
    Effect.mapError(() => new MemorySyncFailure({ message: "Could not read the sync state." })),
  );

  const writeState = (state: SyncState) =>
    encodeSyncState(state).pipe(
      Effect.flatMap((contents) => writeFileStringAtomically({ filePath: stateFile, contents })),
      Effect.mapError(() => new MemorySyncFailure({ message: "Could not save the sync state." })),
    );
  return { stateFile, readState, writeState };
}
