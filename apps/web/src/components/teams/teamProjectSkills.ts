import { shortTeamSkillVersion, type TeamProjectSkill } from "@t3tools/contracts";
import { teamContextRows, teamDocumentChange, type TeamListedDocument } from "./threadTeamContext";

const TEAM_SKILLS_CHANGED_EVENT = "t3code:team-skills-changed";
/** Tells open composers that the skills on for a project changed in Settings. */
export const notifyTeamSkillsChanged = () =>
  void window.dispatchEvent(new Event(TEAM_SKILLS_CHANGED_EVENT));
export function onTeamSkillsChanged(listener: () => void): () => void {
  window.addEventListener(TEAM_SKILLS_CHANGED_EVENT, listener);
  return () => window.removeEventListener(TEAM_SKILLS_CHANGED_EVENT, listener);
}

export type TeamProjectSkillState = "off" | "on" | "not-applied";

/** A skill in the Skills settings for one linked project, with whether it is on for the user. */
export interface TeamProjectSkillRow {
  readonly path: string;
  readonly label: string;
  readonly description: string;
  readonly source: string;
  /** Why the skill can't be turned on, read from its listing. */
  readonly warning: string | null;
  readonly state: TeamProjectSkillState;
  /** Why a skill that is on isn't being added to messages now. */
  readonly reason: string | null;
  /** The short form of the version in use, for a skill that is on. */
  readonly version: string | null;
  /** The version the user last looked at, for a skill edited since. */
  readonly seenVersion: string | null;
  /** Who edited it since the user last looked, and when. */
  readonly updated: string | null;
  /** How many files it has, scripts among them, when it has some. */
  readonly files: { readonly total: number; readonly scripts: number } | null;
  /** A newer version whose scripts wait for the user's OK. */
  readonly pending: TeamSkillPending | null;
}

/** A skill whose newer version has scripts the user hasn't allowed. */
export interface TeamSkillPending {
  readonly path: string;
  readonly title: string;
  readonly version: string;
  /** The version messages get until then. */
  readonly inUse: string;
  /** Messages still get that version; without it they get nothing from this skill. */
  readonly active: boolean;
  readonly scripts: number;
  readonly by: string | null;
}
const pendingOf = (skill: TeamProjectSkill): TeamSkillPending | null =>
  skill.pending
    ? {
        path: skill.path,
        title: skill.title,
        version: skill.pending.version,
        inUse: skill.version,
        active: skill.state === "active",
        scripts: skill.pending.scripts.length,
        by: skill.pending.lastChange?.by ?? null,
      }
    : null;
/** The skill to ask about first; the next one follows once it is settled. */
export const pendingTeamSkill = (skills: readonly TeamProjectSkill[]) =>
  skills.map(pendingOf).find((pending) => pending !== null) ?? null;

export const teamSkillFilesHint = (files: { total: number; scripts: number }) =>
  files.scripts > 0
    ? `Includes ${files.scripts === 1 ? "a script" : `${files.scripts} scripts`} that can run on your computer`
    : `Includes ${files.total === 1 ? "1 file" : `${files.total} files`}`;

/** What to say about a skill whose new version waits for the user. */
export const teamSkillPendingNotice = (pending: TeamSkillPending) => ({
  variant: pending.active ? ("info" as const) : ("warning" as const),
  title: `${pending.by ?? "Your team"} updated ${pending.scripts > 1 ? `${pending.scripts} scripts` : "a script"} in “${pending.title}”`,
  description: pending.active
    ? "Your messages keep the version you allowed until you use the new one."
    : "It isn’t added to your messages until you use the new version.",
});

const states = {
  active: "on",
  unavailable: "not-applied",
} as const;

/**
 * One row per skill in the linked team's Skills folder, plus any skill the user turned on that
 * the folder no longer lists. Skills that are on come first, in the order they are added to
 * messages. `files` is null when the folder couldn't be listed.
 */
export function teamProjectSkillRows(
  files: readonly TeamListedDocument[] | null,
  authors: Readonly<Record<string, string>> | undefined,
  enabled: readonly TeamProjectSkill[],
): TeamProjectSkillRow[] {
  const listed = new Map(
    teamContextRows("skill", files ?? [], authors).map((row) => [row.path, row]),
  );
  const titled = new Set(
    (files ?? []).filter((file) => file.summary?.title).map((file) => file.path),
  );
  const filesOf = new Map((files ?? []).map((file) => [file.path, file.summary?.files]));
  const on = enabled.map((skill): TeamProjectSkillRow => {
    const row = listed.get(skill.path);
    return {
      path: skill.path,
      // A listing that didn't read the skill's title shows the one it had when turned on.
      label: row && titled.has(skill.path) ? row.label : skill.title,
      description: row && titled.has(skill.path) ? row.description : "",
      source:
        row?.source ??
        (files === null ? "Turned on earlier" : "No longer in the team’s Skills folder"),
      warning: null,
      state: states[skill.state],
      reason: skill.reason ?? null,
      version: shortTeamSkillVersion(skill.currentVersion ?? skill.version),
      seenVersion: skill.currentVersion ? skill.version : null,
      updated: skill.currentVersion ? teamDocumentChange(skill.lastChange) : null,
      files: filesOf.get(skill.path) ?? null,
      pending: pendingOf(skill),
    };
  });
  const enabledPaths = new Set(enabled.map((skill) => skill.path));
  const off = [...listed.values()]
    .filter((row) => !enabledPaths.has(row.path))
    .map((row): TeamProjectSkillRow => ({
      ...row,
      state: "off",
      reason: null,
      version: null,
      seenVersion: null,
      updated: null,
      files: filesOf.get(row.path) ?? null,
      pending: null,
    }));
  return [...on, ...off];
}

/**
 * What the composer says about a project's skills that are on, or null when none are. One that is
 * withheld only until its new scripts are allowed has its own notice.
 */
export function teamProjectSkillsNotice(
  teamName: string,
  skills: readonly TeamProjectSkill[],
): {
  variant: "info" | "warning";
  /** An edit the user hasn't looked at yet is in use. */
  updated: boolean;
  title: string;
  description: string;
} | null {
  if (skills.length === 0) return null;
  const active = skills.filter((skill) => skill.state === "active");
  const withheld = skills.filter((skill) => skill.state !== "active" && !skill.pending);
  if (active.length === 0 && withheld.length === 0) return null;
  const names = (list: readonly TeamProjectSkill[]) =>
    list.map((skill) => `“${skill.title}”`).join(", ");
  const updated = active.filter((skill) => skill.currentVersion);
  const lastEditor = updated.length === 1 ? updated[0]!.lastChange?.by : undefined;
  const editor = lastEditor ?? "Your team";
  if (withheld.length === 0)
    return {
      variant: "info",
      updated: updated.length > 0,
      title:
        updated.length > 0
          ? `${editor} updated ${names(updated)}`
          : `Team ${active.length === 1 ? "skill" : "skills"} on: ${names(active)}`,
      description: `Harness adds ${active.length === 1 ? "it" : "them"} from ${teamName} to each message you send in this project, after checking your access. Once sent, ${active.length === 1 ? "it stays" : "they stay"} in the conversation.`,
    };
  const first = withheld[0]!;
  return {
    variant: "warning",
    updated: false,
    title:
      withheld.length === 1
        ? `${names(withheld)} isn’t being added to your messages`
        : `${withheld.length} team skills aren’t being added to your messages`,
    description: [
      withheld.length === 1
        ? (first.reason ?? "It can’t be used right now.")
        : "They can’t be used right now.",
      `Turn ${withheld.length === 1 ? "it" : "them"} off in Settings → Skills to hide this.`,
      active.length > 0 ? `Still added: ${names(active)}.` : "",
    ]
      .filter(Boolean)
      .join(" "),
  };
}
