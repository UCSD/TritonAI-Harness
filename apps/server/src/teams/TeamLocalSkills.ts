/** The user's own skills on this environment, provided by the provider side to Teams. */
import type { TeamsError } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type { SkillFile } from "./teamSkillFiles.ts";

export interface TeamLocalSkillFile {
  readonly content: string;
  /** Everything else in the skill's folder, without hidden files, links, and installed packages. */
  readonly files: readonly SkillFile[];
  /** Why those files can't be shared; `files` is then empty. */
  readonly problem?: string;
}

export class TeamLocalSkills extends Context.Service<
  TeamLocalSkills,
  {
    /**
     * Absolute `SKILL.md` paths of the skills the user wrote or added themselves. Fails when
     * Harness can't tell them from the ones TritonAI manages.
     */
    readonly list: Effect.Effect<ReadonlyArray<string>, TeamsError>;
    /** A skill and its files now, or null when it is gone. */
    readonly read: (path: string) => Effect.Effect<TeamLocalSkillFile | null, TeamsError>;
    /**
     * Changes whenever the skill or a file does, without reading them; null when it is gone or
     * can't be told.
     */
    readonly stamp: (path: string) => Effect.Effect<string | null, TeamsError>;
  }
>()("t3/teams/TeamLocalSkills") {}

/** No local skills, for Teams services running without providers. */
export const noTeamLocalSkills = TeamLocalSkills.of({
  list: Effect.succeed([]),
  read: Effect.fn("TeamLocalSkills.read")(() => Effect.succeed(null)),
  stamp: Effect.fn("TeamLocalSkills.stamp")(() => Effect.succeed(null)),
});
