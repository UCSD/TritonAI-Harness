// @effect-diagnostics nodeBuiltinImport:off - Temporary folder names use Node crypto.
/**
 * What this environment keeps of the team skills its users turned on: the text and files of the
 * version in use, so it can stay in use while newer scripts wait for an OK, and those files
 * unpacked for the agent.
 */
import { TeamsError } from "@t3tools/contracts";
import * as NodeCrypto from "node:crypto";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Semaphore from "effect/Semaphore";
import { ServerConfig } from "../config.ts";
import { fingerprint, type SkillFile } from "./teamSkillFiles.ts";

export class TeamSkillStore extends Context.Service<
  TeamSkillStore,
  {
    /** Saved bytes by their fingerprint, or null when they aren't here or were altered. */
    readonly load: (digest: string) => Effect.Effect<Uint8Array | null, TeamsError>;
    readonly save: (bytes: Uint8Array) => Effect.Effect<void, TeamsError>;
    /** Where a bundle's files are once unpacked. */
    readonly folder: (digest: string) => string;
    /** Writes a bundle's files there for the agent. Only for scripts the user allowed. */
    readonly unpack: (
      digest: string,
      files: readonly SkillFile[],
    ) => Effect.Effect<string, TeamsError>;
    /** Removes everything saved or unpacked except these fingerprints. */
    readonly keepOnly: (digests: ReadonlySet<string>) => Effect.Effect<void>;
  }
>()("t3/teams/TeamSkillStore") {}

const failure = (message: string) => new TeamsError({ code: "unavailable", message });
const FINGERPRINT = /^[a-f0-9]{64}$/u;

export const layer = Layer.effect(
  TeamSkillStore,
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const config = yield* ServerConfig;
    const saved = path.join(config.stateDir, "team-skills");
    // Agents are already given the attachments folder, so skill files there need no other access.
    const unpacked = path.join(config.attachmentsDir, "team-skills");
    const folder = (digest: string) => path.join(unpacked, digest);
    /** Clearing out never removes what is being written. */
    const lock = yield* Semaphore.make(1);
    /** Fills a new folder or file under another name first, so a half-written one is never used. */
    const place = Effect.fn("TeamSkillStore.place")(
      function* (
        target: string,
        write: (temporary: string) => Effect.Effect<void, PlatformError.PlatformError>,
      ) {
        if (yield* fs.exists(target)) return;
        yield* fs.makeDirectory(path.dirname(target), { recursive: true, mode: 0o700 });
        const temporary = path.join(path.dirname(target), `.${NodeCrypto.randomUUID()}`);
        yield* write(temporary).pipe(
          Effect.andThen(fs.rename(temporary, target)),
          Effect.ensuring(
            fs.remove(temporary, { recursive: true, force: true }).pipe(Effect.ignore),
          ),
        );
      },
      (effect) => lock.withPermits(1)(effect),
    );
    return TeamSkillStore.of({
      folder,
      load: Effect.fn("TeamSkillStore.load")(function* (digest: string) {
        const bytes = yield* fs.readFile(path.join(saved, digest)).pipe(
          Effect.catchTags({
            PlatformError: (error) =>
              error.reason._tag === "NotFound"
                ? Effect.succeed(null)
                : Effect.fail(failure("A saved team skill could not be read.")),
          }),
        );
        return bytes && fingerprint(bytes) === digest ? bytes : null;
      }),
      save: Effect.fn("TeamSkillStore.save")(
        function* (bytes: Uint8Array) {
          const target = path.join(saved, fingerprint(bytes));
          yield* place(target, (temporary) => fs.writeFile(temporary, bytes, { mode: 0o600 }));
        },
        Effect.mapError(() => failure("This team skill could not be saved on this computer.")),
      ),
      unpack: Effect.fn("TeamSkillStore.unpack")(
        function* (digest: string, files: readonly SkillFile[]) {
          const target = folder(digest);
          yield* place(target, (temporary) =>
            Effect.gen(function* () {
              yield* fs.makeDirectory(temporary, { mode: 0o700 });
              for (const file of files) {
                const at = path.join(temporary, ...file.path.split("/"));
                yield* fs.makeDirectory(path.dirname(at), { recursive: true, mode: 0o700 });
                yield* fs.writeFile(at, file.data, { mode: file.executable ? 0o500 : 0o400 });
              }
            }),
          );
          return target;
        },
        Effect.mapError(() => failure("This skill’s files could not be saved on this computer.")),
      ),
      keepOnly: Effect.fn("TeamSkillStore.keepOnly")(function* (digests: ReadonlySet<string>) {
        for (const directory of [saved, unpacked]) {
          const entries = yield* fs
            .readDirectory(directory)
            .pipe(Effect.orElseSucceed((): string[] => []));
          for (const entry of entries)
            if (!digests.has(entry) && (FINGERPRINT.test(entry) || entry.startsWith(".")))
              yield* fs
                .remove(path.join(directory, entry), { recursive: true, force: true })
                .pipe(Effect.ignore({ log: true }));
        }
      }, lock.withPermits(1)),
    });
  }),
);

/** Kept only in memory, for tests and Teams services running without a server's folders. */
export const makeMemory = () => {
  const saved = new Map<string, Uint8Array>();
  const unpacked = new Map<string, readonly SkillFile[]>();
  const folder = (digest: string) => `/team-skills/${digest}`;
  return {
    saved,
    unpacked,
    service: TeamSkillStore.of({
      folder,
      load: Effect.fn("TeamSkillStore.memory.load")((digest: string) =>
        Effect.sync(() => saved.get(digest) ?? null),
      ),
      save: Effect.fn("TeamSkillStore.memory.save")((bytes: Uint8Array) =>
        Effect.sync(() => void saved.set(fingerprint(bytes), bytes)),
      ),
      unpack: Effect.fn("TeamSkillStore.memory.unpack")(
        (digest: string, files: readonly SkillFile[]) =>
          Effect.sync(() => {
            unpacked.set(digest, files);
            return folder(digest);
          }),
      ),
      keepOnly: Effect.fn("TeamSkillStore.memory.keepOnly")((digests: ReadonlySet<string>) =>
        Effect.sync(() => {
          for (const map of [saved, unpacked])
            for (const digest of map.keys()) if (!digests.has(digest)) map.delete(digest);
        }),
      ),
    }),
  };
};
