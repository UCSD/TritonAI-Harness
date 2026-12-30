/** Which installed skills are the user's own, so only those can be shared with a team. */
import {
  type ServerListProviderSkillCatalogResult,
  type ServerProvider,
  TeamsError,
} from "@t3tools/contracts";
import { TRITONAI_FEEDBACK_SKILL_NAME } from "@t3tools/shared/tritonAiFeedback";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import { isMemorySkillName } from "../memory/memoryVault.ts";
import { type TeamLocalSkillFile, TeamLocalSkills } from "../teams/TeamLocalSkills.ts";
import { MAX_SKILL_FILE_BYTES, MAX_SKILL_FILES, type SkillFile } from "../teams/teamSkillFiles.ts";
import { listProviderSkillCatalog } from "./CodexManagement.ts";
import { isSymbolicLinkPath } from "./installProviderSkill.ts";
import { managedSkillManifestBlocksMutation } from "./managedSkillManifest.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";
import { isProtectedLocalSkillPathForCommons } from "./tritonAiCommons.ts";

/** Larger than any instructions a team can store, so a stray huge file is never read into memory. */
const MAX_INSTRUCTIONS_BYTES = 256 * 1024;
const failure = (message: string) => new TeamsError({ code: "unavailable", message });

/** The same skills Settings → Skills lists as yours, without the ones Harness itself installs. */
export const ownSkillPaths = (input: {
  readonly providers: ReadonlyArray<Pick<ServerProvider, "driver" | "skills">>;
  /** Names TritonAI manages or offers in TritonAI Commons. */
  readonly tritonAiSkillNames: ReadonlySet<string>;
  readonly isAbsolute: (path: string) => boolean;
}): ReadonlyArray<string> => [
  ...new Set(
    input.providers
      .filter((provider) => provider.driver === "codex")
      .flatMap((provider) => provider.skills)
      .filter(
        (skill) =>
          skill.scope?.trim().toLowerCase() !== "system" &&
          !isProtectedLocalSkillPathForCommons(skill.path) &&
          !input.tritonAiSkillNames.has(skill.name) &&
          skill.name !== TRITONAI_FEEDBACK_SKILL_NAME &&
          !isMemorySkillName(skill.name) &&
          input.isAbsolute(skill.path) &&
          /[\\/]SKILL\.md$/u.test(skill.path),
      )
      .map((skill) => skill.path),
  ),
];

const listOwnSkills = Effect.fn("ownProviderSkills.list")(function* () {
  const path = yield* Path.Path;
  const catalog: ServerListProviderSkillCatalogResult = yield* listProviderSkillCatalog();
  if (managedSkillManifestBlocksMutation(catalog.managedSkillsStatus))
    return yield* failure(
      "Harness can't tell your skills from the ones TritonAI manages. Run the TritonAI Installer to repair them, then try again.",
    );
  const registry = yield* ProviderRegistry.ProviderRegistry;
  return ownSkillPaths({
    providers: yield* registry.getProviders,
    tritonAiSkillNames: new Set([
      ...catalog.managedSkillNames,
      ...(catalog.catalog?.entries.map((entry) => entry.name) ?? []),
    ]),
    isAbsolute: path.isAbsolute,
  });
});

/** Folders and files a skill's tools make for themselves, never part of the skill. */
const GENERATED = /^(?:node_modules|__pycache__|venv|thumbs\.db|desktop\.ini)$|\.py[co]$/iu;
/** Stops a `SKILL.md` saved in a folder full of other things from reading all of them. */
const MAX_ENTRIES = 2_000;
const goneSkill = <A, R>(effect: Effect.Effect<A, PlatformError.PlatformError, R>) =>
  effect.pipe(
    Effect.catchTags({
      PlatformError: (error) =>
        error.reason._tag === "NotFound"
          ? Effect.succeed(null)
          : Effect.fail(failure("This skill's files could not be read.")),
    }),
  );

/** The files beside a `SKILL.md`, by path in its folder, or null when there are too many. */
const listSkillFiles = Effect.fn("ownProviderSkills.files")(function* (skillPath: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const found: { path: string; at: string; info: FileSystem.File.Info }[] = [];
  const folders = [{ at: path.dirname(skillPath), prefix: "" }];
  let seen = 0;
  for (let folder = folders.pop(); folder; folder = folders.pop())
    for (const name of (yield* fs.readDirectory(folder.at)).toSorted()) {
      if (name.startsWith(".") || GENERATED.test(name)) continue;
      const at = path.join(folder.at, name);
      if (at === skillPath || (yield* isSymbolicLinkPath(fs, at))) continue;
      if (++seen > MAX_ENTRIES) return null;
      const info = yield* fs.stat(at);
      if (info.type === "Directory") folders.push({ at, prefix: `${folder.prefix}${name}/` });
      else if (info.type === "File") found.push({ path: `${folder.prefix}${name}`, at, info });
      if (found.length > MAX_SKILL_FILES) return null;
    }
  return found;
});

export const readOwnSkill = Effect.fn("ownProviderSkills.read")(function* (
  skillPath: string,
): Effect.fn.Return<
  TeamLocalSkillFile | null,
  PlatformError.PlatformError,
  FileSystem.FileSystem | Path.Path
> {
  const fs = yield* FileSystem.FileSystem;
  const info = yield* fs.stat(skillPath);
  if (info.type !== "File") return null;
  if (info.size > MAX_INSTRUCTIONS_BYTES)
    return { content: "", files: [], problem: "Its SKILL.md is too large to share." };
  const content = yield* fs.readFileString(skillPath);
  const found = yield* listSkillFiles(skillPath);
  if (found === null)
    return {
      content,
      files: [],
      problem: `Its folder has more than ${MAX_SKILL_FILES} files, the most a shared skill can have.`,
    };
  if (found.reduce((total, file) => total + Number(file.info.size), 0) > MAX_SKILL_FILE_BYTES)
    return {
      content,
      files: [],
      problem: "Its files total more than 2 MB, the most a shared skill can have.",
    };
  const files = yield* Effect.forEach(found, (file) =>
    fs.readFile(file.at).pipe(
      Effect.map((data): SkillFile => ({
        path: file.path,
        data,
        executable: (file.info.mode & 0o100) !== 0,
      })),
    ),
  );
  return { content, files };
}, goneSkill);

export const stampOwnSkill = Effect.fn("ownProviderSkills.stamp")(function* (skillPath: string) {
  const fs = yield* FileSystem.FileSystem;
  const stampOf = (name: string, info: FileSystem.File.Info) =>
    [name, info.size, Option.getOrNull(info.mtime)?.getTime() ?? 0, info.mode].join(":");
  const own = yield* fs.stat(skillPath);
  const files = yield* listSkillFiles(skillPath);
  return files === null
    ? null
    : [stampOf("", own), ...files.map((file) => stampOf(file.path, file.info))].join("\n");
}, goneSkill);

export const teamLocalSkillsLayer = Layer.effect(
  TeamLocalSkills,
  Effect.gen(function* () {
    const services = yield* Effect.context<
      | Effect.Services<ReturnType<typeof listOwnSkills>>
      | Effect.Services<ReturnType<typeof readOwnSkill>>
    >();
    return TeamLocalSkills.of({
      list: listOwnSkills().pipe(Effect.provide(services)),
      read: Effect.fn("TeamLocalSkills.read")((skillPath) =>
        readOwnSkill(skillPath).pipe(Effect.provide(services)),
      ),
      stamp: Effect.fn("TeamLocalSkills.stamp")((skillPath) =>
        stampOwnSkill(skillPath).pipe(Effect.provide(services)),
      ),
    });
  }),
);
