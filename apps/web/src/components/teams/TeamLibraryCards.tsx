import type { TeamStorageStatus } from "@t3tools/contracts";
import { BookOpenIcon, FileTextIcon } from "lucide-react";
import { type ReactNode, useState } from "react";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { TeamCard } from "./TeamCard";
import type { OpenTeamDocument } from "./TeamDocumentDialog";
import {
  teamDayLabel,
  teamDayOf,
  teamDocumentKindLabels,
  type TeamLibraryDay,
  type TeamLibraryDocument,
} from "./teamLibrary";

const RECENT_DAYS = 3;

/** What each person's shared work was about, by day; a row opens that day's summary. */
export function TeamDays({
  days,
  now,
  onOpen,
}: {
  days: readonly TeamLibraryDay[];
  now: Date;
  onOpen: (document: OpenTeamDocument) => void;
}) {
  const [all, setAll] = useState(false);
  const shown = all ? days : days.slice(0, RECENT_DAYS);
  return (
    <TeamCard.Root>
      <TeamCard.Header title="Daily summaries">
        {days.length > RECENT_DAYS ? (
          <Button size="sm" variant="ghost-muted" onClick={() => setAll(!all)}>
            {all ? "Show fewer" : "Show earlier"}
          </Button>
        ) : null}
      </TeamCard.Header>
      {shown.length ? (
        <dl className="divide-y divide-border border-t border-border">
          {shown.map(({ day, entries }) => {
            const label = teamDayLabel(day, now);
            return (
              <div key={day} className="flex flex-wrap gap-x-4 px-4 py-2 @2xl:flex-nowrap">
                <dt className="w-28 shrink-0 py-1 text-sm font-medium text-muted-foreground">
                  {label}
                </dt>
                <dd className="min-w-0 flex-1 basis-60">
                  {entries.map((entry) => (
                    <button
                      key={entry.path}
                      type="button"
                      className="-mx-2 block w-full cursor-pointer rounded-md px-2 py-1 text-left text-sm outline-none hover:bg-accent/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset"
                      onClick={() =>
                        onOpen({
                          path: entry.path,
                          title: `${entry.author} · ${label}`,
                          kind: "daily",
                          author: entry.author,
                        })
                      }
                    >
                      <span className="font-medium">{entry.author}</span>{" "}
                      <span className="wrap-anywhere text-muted-foreground">
                        {entry.threads || "Work summary"}
                      </span>
                    </button>
                  ))}
                </dd>
              </div>
            );
          })}
        </dl>
      ) : (
        <TeamCard.Empty>
          Nothing yet. Work in the team’s project shows up here, summarized each day.
        </TeamCard.Empty>
      )}
    </TeamCard.Root>
  );
}

function ShowAll({ total, limit, onClick }: { total: number; limit: number; onClick: () => void }) {
  return total > limit ? (
    <div className="border-t border-border px-2 py-1">
      <Button size="sm" variant="ghost-muted" onClick={onClick}>
        See all {total}
      </Button>
    </div>
  ) : null;
}

const sharedBy = (author: string) => `Shared by ${author === "You" ? "you" : author}`;

export function TeamDocumentList({
  documents,
  now,
  limit = Infinity,
  action,
  onOpen,
  onShowAll,
}: {
  documents: readonly TeamLibraryDocument[];
  now: Date;
  limit?: number;
  action: ReactNode;
  onOpen: (document: TeamLibraryDocument) => void;
  onShowAll?: () => void;
}) {
  return (
    <TeamCard.Root>
      <TeamCard.Header title="Documents" count={documents.length}>
        {action}
      </TeamCard.Header>
      {documents.length ? (
        <TeamCard.List>
          {documents.slice(0, limit).map((document) => (
            <TeamCard.Row
              key={document.path}
              icon={<FileTextIcon className="size-4" />}
              title={document.title}
              detail={
                document.modifiedAt
                  ? `${document.author} · ${teamDayLabel(teamDayOf(document.modifiedAt), now)}`
                  : document.author
              }
              warning={document.warning}
              onOpen={() => onOpen(document)}
            >
              <Badge variant="outline">{teamDocumentKindLabels[document.kind]}</Badge>
            </TeamCard.Row>
          ))}
        </TeamCard.List>
      ) : (
        <TeamCard.Empty>Notes and SOPs the team writes down appear here.</TeamCard.Empty>
      )}
      {onShowAll ? <ShowAll total={documents.length} limit={limit} onClick={onShowAll} /> : null}
    </TeamCard.Root>
  );
}

export function TeamSkillList({
  skills,
  limit = Infinity,
  action,
  skillAction,
  onOpen,
  onShowAll,
}: {
  skills: readonly TeamLibraryDocument[];
  limit?: number;
  action: ReactNode;
  skillAction: (skill: TeamLibraryDocument) => ReactNode;
  onOpen: (document: TeamLibraryDocument) => void;
  onShowAll?: () => void;
}) {
  return (
    <TeamCard.Root>
      <TeamCard.Header title="Skills" count={skills.length}>
        {action}
      </TeamCard.Header>
      {skills.length ? (
        <TeamCard.List>
          {skills.slice(0, limit).map((skill) => (
            <TeamCard.Row
              key={skill.path}
              icon={<BookOpenIcon className="size-4" />}
              title={skill.title}
              detail={
                onShowAll || !skill.description
                  ? sharedBy(skill.author)
                  : `${skill.description} · ${sharedBy(skill.author)}`
              }
              warning={skill.warning}
              onOpen={() => onOpen(skill)}
            >
              {skillAction(skill)}
            </TeamCard.Row>
          ))}
        </TeamCard.List>
      ) : (
        <TeamCard.Empty>Skills anyone shares with the team appear here.</TeamCard.Empty>
      )}
      {onShowAll ? <ShowAll total={skills.length} limit={limit} onClick={onShowAll} /> : null}
    </TeamCard.Root>
  );
}

/** Files people put in the folder themselves. Harness lists them and opens only its own. */
export function OtherTeamFiles({ files }: { files: TeamStorageStatus["files"] }) {
  if (!files.length) return null;
  return (
    <TeamCard.Root>
      <TeamCard.Header
        title="Other files"
        count={files.length}
        detail="Added in SharePoint. Open them there."
      />
      <TeamCard.List>
        {files.map((file) => (
          <TeamCard.Row
            key={file.id}
            title={file.path}
            detail={`${Math.max(1, Math.ceil(file.size / 1024))} KB`}
          />
        ))}
      </TeamCard.List>
    </TeamCard.Root>
  );
}
