import {
  type AccountProfile,
  teamNoteHeader,
  type TeamDocumentSummary,
  type TeamMember,
  type TeamStorageStatus,
} from "@t3tools/contracts";
import { ownMember, type TeamDetail } from "./teamMembershipReview";

type TeamFile = TeamStorageStatus["files"][number];
export type TeamDocumentKind = "memory" | "sop" | "skill";

const uuid = "[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}";
/** The server opens only these; any other file under the folders was put there by hand. */
const documentPath = new RegExp(
  `^(Memory|SOPs|Skills)/([A-Za-z0-9_-]{43})/${uuid}/${uuid}\\.md$`,
  "u",
);
const dailyPath = /^Daily\/([^/]+)\/\d{4}-\d{2}\/(\d{4}-\d{2}-\d{2}) [^/]+\.md$/u;
const dailyRecordPath = /^Daily\/[^/]+\/[^/]+\.changes\.json$/u;
const kinds: Readonly<Record<string, TeamDocumentKind>> = {
  Memory: "memory",
  SOPs: "sop",
  Skills: "skill",
};
export const teamDocumentKindLabels = { memory: "Note", sop: "SOP", skill: "Skill" } as const;

export interface TeamLibraryDocument {
  readonly path: string;
  readonly kind: TeamDocumentKind;
  readonly title: string;
  readonly description: string;
  readonly author: string;
  readonly modifiedAt: string | null;
  readonly warning: string | null;
}

export interface TeamLibraryDay {
  /** `YYYY-MM-DD`, in its author's time zone. */
  readonly day: string;
  readonly entries: ReadonlyArray<{
    readonly path: string;
    readonly author: string;
    /** The threads it covers; empty until the list has read it. */
    readonly threads: string;
  }>;
}

export interface TeamLibrary {
  /** Notes and SOPs, newest first. */
  readonly documents: readonly TeamLibraryDocument[];
  readonly skills: readonly TeamLibraryDocument[];
  readonly days: readonly TeamLibraryDay[];
  /** Files people put in the team's folder themselves, which Harness doesn't open. */
  readonly others: readonly TeamFile[];
}

const warningOf = (kind: TeamDocumentKind, summary: TeamDocumentSummary | undefined) =>
  !summary?.hidden
    ? null
    : kind === "skill"
      ? "Contains hidden characters, so Harness won’t use it."
      : summary.title
        ? null
        : "Its title isn’t shown because it contains hidden characters.";

/** Sorts a team folder's files into what its page shows. Folder names are members' identities. */
export function teamLibrary(
  files: readonly TeamFile[],
  members: readonly TeamMember[],
  ownEmail: string,
): TeamLibrary {
  const own = ownEmail.trim().toLowerCase();
  const names = new Map(
    members.map((member) => [
      member.identityId as string,
      member.email.toLowerCase() === own ? "You" : member.displayName,
    ]),
  );
  const authorOf = (folder: string) => names.get(folder) ?? "A former member";
  const documents: TeamLibraryDocument[] = [];
  const days = new Map<string, Array<TeamLibraryDay["entries"][number]>>();
  const others: TeamFile[] = [];
  for (const file of files) {
    const daily = dailyPath.exec(file.path);
    if (daily) {
      const entries = days.get(daily[2]!) ?? [];
      entries.push({
        path: file.path,
        author: authorOf(daily[1]!),
        threads: file.summary?.description ?? "",
      });
      days.set(daily[2]!, entries);
      continue;
    }
    const document = documentPath.exec(file.path);
    if (document) {
      const kind = kinds[document[1]!]!;
      const label = teamDocumentKindLabels[kind];
      const id = (file.path.split("/").at(-1) ?? "").slice(0, 8);
      documents.push({
        path: file.path,
        kind,
        title: file.summary ? file.summary.title || `Untitled ${label}` : `${label} ${id}`,
        description: file.summary?.description ?? "",
        author: authorOf(document[2]!),
        modifiedAt: file.modifiedAt ?? null,
        warning: warningOf(kind, file.summary),
      });
      continue;
    }
    // Harness's own records beside the daily files aren't anything to read.
    if (!dailyRecordPath.test(file.path)) others.push(file);
  }
  documents.sort(
    (a, b) =>
      (b.modifiedAt ?? "").localeCompare(a.modifiedAt ?? "") ||
      a.title.localeCompare(b.title) ||
      a.path.localeCompare(b.path),
  );
  return {
    documents: documents.filter((document) => document.kind !== "skill"),
    skills: documents.filter((document) => document.kind === "skill"),
    days: [...days]
      .toSorted(([a], [b]) => b.localeCompare(a))
      .map(([day, entries]) => ({
        day,
        entries: entries.toSorted(
          (a, b) => a.author.localeCompare(b.author) || a.path.localeCompare(b.path),
        ),
      })),
    others: others.toSorted((a, b) => a.path.localeCompare(b.path)),
  };
}

/** Anyone who writes to the team can remove an SOP or skill; a note only its author or an owner. */
export const canRemoveTeamDocument = (
  team: Pick<TeamDetail, "role" | "canManage" | "members">,
  profile: Pick<AccountProfile, "email">,
  { kind, path }: { kind: TeamDocumentKind | "daily"; path: string },
) =>
  team.canManage ||
  (team.role !== "reader" &&
    (kind !== "memory" || path.startsWith(`Memory/${ownMember(team, profile)?.identityId}/`)));

const dayKey = (date: Date) =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;

/** The reader's own calendar day a file changed on, as {@link teamDayLabel} takes it. */
export const teamDayOf = (modifiedAt: string) => dayKey(new Date(modifiedAt));

/** "Today", "Yesterday", or a short date, as the reader's own calendar has it. */
export function teamDayLabel(day: string, now: Date): string {
  if (day === dayKey(now)) return "Today";
  if (day === dayKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1)))
    return "Yesterday";
  const [year, month, date] = day.split("-").map(Number) as [number, number, number];
  return new Date(year, month - 1, date).toLocaleDateString(undefined, {
    weekday: "short",
    month: "short",
    day: "numeric",
    ...(year === now.getFullYear() ? {} : { year: "numeric" }),
  });
}

/** What a document says, without the title and labels shown above it. */
export function teamDocumentBody(text: string): string {
  const header = teamNoteHeader(text);
  if (!header.title) return text;
  const [first = "", ...blocks] = text.split("\n\n");
  const labels = [header.description, header.project, header.files].filter(Boolean).length;
  return [first.split("\n").slice(1).join("\n"), ...blocks.slice(labels)]
    .join("\n\n")
    .replace(/^\n+/u, "");
}

/** A daily file's sections, without the file's own header or the thread ids agents look up. */
export function teamDailyBody(text: string): string {
  const sections = text.search(/^## /mu);
  const body = sections < 0 ? text.replace(/^---\n[\s\S]*?\n---\n/u, "") : text.slice(sections);
  return body.replace(/^(Project: .*?) · Thread: \S+/gmu, "$1");
}
