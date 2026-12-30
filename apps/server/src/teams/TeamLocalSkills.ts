/** The user's own skills on this environment, provided by the provider side to Teams. */
import type { TeamsError } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

export interface TeamLocalSkillFile {
  readonly content: string;
  /** The skill's folder has files besides `SKILL.md`. */
  readonly otherFiles: boolean;
}

export class TeamLocalSkills extends Context.Service<
  TeamLocalSkills,
  {
    /**
     * Absolute `SKILL.md` paths of the skills the user wrote or added themselves. Fails when
     * Harness can't tell them from the ones TritonAI manages.
     */
    readonly list: Effect.Effect<ReadonlyArray<string>, TeamsError>;
    /** A skill's file now, or null when it is gone. */
    readonly read: (path: string) => Effect.Effect<TeamLocalSkillFile | null, TeamsError>;
  }
>()("t3/teams/TeamLocalSkills") {}

/** No local skills, for Teams services running without providers. */
export const noTeamLocalSkills = TeamLocalSkills.of({
  list: Effect.succeed([]),
  read: Effect.fn("TeamLocalSkills.read")(() => Effect.succeed(null)),
});
