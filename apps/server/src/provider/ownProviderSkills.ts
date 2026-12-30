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
import * as Path from "effect/Path";
import { isMemorySkillName } from "../memory/memoryVault.ts";
import { TeamLocalSkills } from "../teams/TeamLocalSkills.ts";
import { listProviderSkillCatalog } from "./CodexManagement.ts";
import { managedSkillManifestBlocksMutation } from "./managedSkillManifest.ts";
import * as ProviderRegistry from "./ProviderRegistry.ts";
import { isProtectedLocalSkillPathForCommons } from "./tritonAiCommons.ts";

/** Larger than any skill a team can store, so a stray huge file is never read into memory. */
const MAX_SKILL_FILE_BYTES = 256 * 1024;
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

const readOwnSkill = Effect.fn("ownProviderSkills.read")(
  function* (skillPath: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const info = yield* fs.stat(skillPath);
    if (info.type !== "File") return null;
    if (info.size > MAX_SKILL_FILE_BYTES)
      return yield* new TeamsError({
        code: "invalid_request",
        message: "This skill's file is too large to share.",
      });
    const content = yield* fs.readFileString(skillPath);
    const entries = yield* fs.readDirectory(path.dirname(skillPath));
    return {
      content,
      otherFiles: entries.some((entry) => entry !== "SKILL.md" && !entry.startsWith(".")),
    };
  },
  Effect.catchTags({
    PlatformError: (error) =>
      error.reason._tag === "NotFound"
        ? Effect.succeed(null)
        : Effect.fail(failure("This skill's file could not be read.")),
  }),
);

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
    });
  }),
);
