import {
  type EnvironmentId,
  formatTeamContext,
  type ProjectId,
  shortTeamSkillVersion,
  type TeamDocument,
  teamNoteHeader,
  type TeamSkillFile,
  type TeamSkillFiles,
} from "@t3tools/contracts";
import { useEffect, useState } from "react";
import { useStableCallback } from "../../hooks/useStableCallback";
import { cn } from "../../lib/utils";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { toastManager } from "../ui/toast";
import { notifyTeamSkillsChanged, teamSkillFilesHint } from "./teamProjectSkills";
import { useTeamProjectRequest } from "./TeamProjects";
import { teamDocumentAuthor, teamDocumentChange } from "./threadTeamContext";

export interface TeamSkillReview {
  readonly document: TeamDocument;
  readonly version: string;
  /** Turning a skill on, allowing a version with other scripts, or looking at the one in use. */
  readonly mode: "enable" | "update" | "view";
  /** It changed between being shown and being turned on. */
  readonly changed: boolean;
  /** What an edit changed since the user last looked; null when that can't be shown. */
  readonly patch?: string | null | undefined;
  readonly files?: TeamSkillFiles | undefined;
}

/** A unified diff's lines, colored as added or removed. */
function PatchLines({ patch, label }: { patch: string; label: string }) {
  return (
    <pre
      aria-label={label}
      className="max-h-60 overflow-auto rounded-lg border border-border bg-muted/40 py-2 text-xs whitespace-pre-wrap"
    >
      {patch
        .split("\n")
        .filter((line) => line && !line.startsWith("@@") && !line.startsWith("\\"))
        .map((line, index) => (
          <span
            // oxlint-disable-next-line react/no-array-index-key -- Lines of one fixed text never reorder.
            key={index}
            className={cn(
              "block px-3",
              line.startsWith("+") && "bg-success/10 text-success-foreground",
              line.startsWith("-") && "bg-destructive/10 text-destructive-foreground",
            )}
          >
            {line}
          </span>
        ))}
    </pre>
  );
}

const changes = { added: "New", changed: "Changed", removed: "Removed" } as const;
const sizeOf = (bytes: number) =>
  bytes < 1024 ? `${bytes} B` : `${Math.round(bytes / 1024).toLocaleString()} KB`;

function SkillScript({ file, open: initiallyOpen }: { file: TeamSkillFile; open: boolean }) {
  const [open, setOpen] = useState(initiallyOpen);
  const viewable = file.patch !== undefined || file.text !== undefined;
  return (
    <li className="space-y-2 px-3 py-2">
      <div className="flex min-h-6 items-center gap-2 text-xs">
        <code className="truncate">{file.path}</code>
        {file.change ? (
          <Badge size="sm" variant="warning">
            {changes[file.change]}
          </Badge>
        ) : null}
        <span className="text-muted-foreground">{sizeOf(file.size)}</span>
        {viewable ? (
          <Button
            className="ml-auto"
            size="xs"
            variant="ghost"
            aria-expanded={open}
            aria-label={`View ${file.path}`}
            onClick={() => setOpen(!open)}
          >
            {open ? "Hide" : "View"}
          </Button>
        ) : file.change !== "removed" ? (
          <span className="ml-auto text-muted-foreground">Can’t be shown here</span>
        ) : null}
      </div>
      {!open ? null : file.patch !== undefined ? (
        <PatchLines patch={file.patch} label={`What changed in ${file.path}`} />
      ) : file.text !== undefined ? (
        <pre
          aria-label={`Contents of ${file.path}`}
          className="max-h-60 overflow-auto rounded-lg border border-border bg-muted/40 p-3 text-xs whitespace-pre-wrap"
        >
          {file.text}
        </pre>
      ) : null}
    </li>
  );
}

/** A skill's scripts, which can be read here, and the names of its other files. */
export function SkillFiles({
  files,
  showChanges = false,
}: {
  files: TeamSkillFiles;
  /** Opens the scripts that differ from the version in use. */
  showChanges?: boolean;
}) {
  const scripts = files.files.filter((file) => file.script);
  const others = files.files.filter((file) => !file.script && file.change !== "removed");
  const current = scripts.filter((file) => file.change !== "removed").length;
  return (
    <section aria-label="Files in this skill" className="space-y-2">
      <h4 className="text-xs font-medium">
        {teamSkillFilesHint({ total: current + others.length, scripts: current })}
      </h4>
      {scripts.length > 0 ? (
        <ul className="divide-y divide-border rounded-lg border border-border">
          {scripts.map((file) => (
            <SkillScript
              key={file.path}
              file={file}
              open={showChanges && file.change !== undefined}
            />
          ))}
        </ul>
      ) : null}
      {others.length > 0 ? (
        <p className="text-xs wrap-anywhere text-muted-foreground">
          {scripts.length > 0 ? "Other files: " : ""}
          {others.map((file) => file.path).join(", ")}
        </p>
      ) : null}
    </section>
  );
}

/** Shows exactly what Harness adds to each message, before a skill is turned on and after. */
export function SkillReviewDialog({
  review,
  teamName,
  projectTitle,
  authors,
  busy,
  error,
  onApprove,
  onTurnOff,
  onClose,
}: {
  review: TeamSkillReview | null;
  teamName: string;
  projectTitle: string;
  authors: Readonly<Record<string, string>> | undefined;
  busy: boolean;
  error?: string | null;
  onApprove: (review: TeamSkillReview) => void;
  /** Offered while looking at a skill that is on. */
  onTurnOff?: (path: string) => void;
  onClose: () => void;
}) {
  const details = review ? teamNoteHeader(review.document.text) : null;
  const title = details?.title || "Untitled skill";
  const missingFiles = Boolean(details?.files) && !review?.files;
  const describe = (mode: TeamSkillReview["mode"]) =>
    mode === "view"
      ? `Harness adds exactly this to each message you send in ${projectTitle}.`
      : mode === "update"
        ? "Until you use the new version, your messages keep the one you allowed before, instructions and scripts together."
        : `Harness will add exactly this to each message you send in ${projectTitle}, until you turn it off. It applies to you only. If someone edits it, you get the new version automatically${review?.files ? ", but Harness asks you again before using new or changed scripts" : ""}.`;
  return (
    <Dialog open={review !== null} onOpenChange={(next) => (next ? undefined : onClose())}>
      <DialogPopup className="max-w-2xl">
        {review && details ? (
          <>
            <DialogHeader>
              <DialogTitle>
                {review.mode === "enable"
                  ? `Turn on “${title}” for ${projectTitle}?`
                  : review.mode === "update"
                    ? `Use the new version of “${title}”?`
                    : `“${title}” in ${projectTitle}`}
              </DialogTitle>
              <DialogDescription>{describe(review.mode)}</DialogDescription>
            </DialogHeader>
            <DialogPanel>
              <div className="space-y-3">
                {error ? (
                  <p role="alert" className="text-sm text-destructive">
                    {error}
                  </p>
                ) : null}
                {review.changed ? (
                  <p role="status" className="text-sm">
                    This skill changed since you opened it. This is the current text.
                  </p>
                ) : null}
                {review.patch ? (
                  <div className="space-y-1">
                    <h4 className="text-xs font-medium">
                      {review.mode === "update"
                        ? "What changed in its instructions"
                        : "What changed since you last looked"}
                    </h4>
                    <PatchLines patch={review.patch} label="What changed" />
                  </div>
                ) : null}
                {review.patch === null ? (
                  <p className="text-xs text-muted-foreground">
                    The version you last saw isn’t available to compare. This is the current text.
                  </p>
                ) : null}
                {review.files ? (
                  <SkillFiles
                    key={review.version}
                    files={review.files}
                    showChanges={review.mode === "update"}
                  />
                ) : missingFiles ? (
                  <p role="alert" className="text-sm text-destructive">
                    Its files can’t be opened, so it can’t be used. Ask its author to share it
                    again.
                  </p>
                ) : null}
                <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 rounded-lg border border-border p-3 text-xs">
                  <dt className="text-muted-foreground">Skill</dt>
                  <dd>{title}</dd>
                  <dt className="text-muted-foreground">For</dt>
                  <dd>{details.description || "No description"}</dd>
                  <dt className="text-muted-foreground">Source</dt>
                  <dd>
                    {teamName} shared Skills folder, in{" "}
                    {teamDocumentAuthor(review.document.path, authors)}’s folder
                  </dd>
                  <dt className="text-muted-foreground">Last changed by</dt>
                  <dd>{teamDocumentChange(review.document.lastChange)}</dd>
                  <dt className="text-muted-foreground">Version</dt>
                  <dd>{shortTeamSkillVersion(review.version)}</dd>
                  <dt className="text-muted-foreground">Who can change it</dt>
                  <dd>
                    Every member of {teamName} can read and change it. A change reaches your agent
                    with your next message, and Harness tells you who made it.
                    {review.files ? " New or changed scripts wait for you." : ""}
                  </dd>
                </dl>
                <pre
                  aria-label="Team skill added to each message"
                  className="max-h-80 overflow-auto rounded-lg border border-border bg-muted/40 p-3 text-xs whitespace-pre-wrap"
                >
                  {formatTeamContext({
                    kind: "skill",
                    teamName,
                    path: review.document.path,
                    text: review.document.text,
                    projectVersion: review.version,
                    filesFolder: review.files?.folder,
                  })}
                </pre>
                <p className="text-xs text-muted-foreground">
                  The agent may act on these instructions
                  {review.files ? " and run these scripts with your access" : ""}. Your team access
                  is checked every time a message is sent, and what was already sent stays in that
                  conversation.
                </p>
              </div>
            </DialogPanel>
            <DialogFooter>
              {review.mode === "view" && onTurnOff ? (
                <Button
                  variant="outline"
                  disabled={busy}
                  onClick={() => onTurnOff(review.document.path)}
                >
                  Turn off
                </Button>
              ) : review.mode === "view" ? null : (
                <Button variant="outline" disabled={busy} onClick={onClose}>
                  {review.mode === "update" ? "Not now" : "Cancel"}
                </Button>
              )}
              {review.mode === "view" ? (
                <Button disabled={busy} onClick={onClose}>
                  Done
                </Button>
              ) : (
                <Button disabled={busy || missingFiles} onClick={() => onApprove(review)}>
                  {review.mode === "update" ? "Use new version" : `Turn on for ${projectTitle}`}
                </Button>
              )}
            </DialogFooter>
          </>
        ) : null}
      </DialogPopup>
    </Dialog>
  );
}

/** Shows a waiting version of a skill from the composer. Mount to open. */
export function TeamSkillUpdateDialog({
  environmentId,
  projectId,
  projectTitle,
  teamName,
  path,
  inUse,
  onClose,
}: {
  environmentId: EnvironmentId;
  projectId: ProjectId;
  projectTitle: string;
  teamName: string;
  path: string;
  /** The version messages get now. */
  inUse: string;
  onClose: () => void;
}) {
  const { run, busy, error } = useTeamProjectRequest(environmentId);
  const [review, setReview] = useState<TeamSkillReview | null>(null);
  const [authors, setAuthors] = useState<Readonly<Record<string, string>>>();
  const read = useStableCallback(async (changed: boolean) => {
    const result = await run({ action: "skill-read", projectId, path, since: inUse });
    if (!result) return;
    if ("error" in result || !result.storage?.document || !result.version) {
      const cause = "error" in result ? result.error : null;
      toastManager.add({
        type: "error",
        title: "The new version could not be opened",
        description: cause instanceof Error ? cause.message : "Try again.",
      });
      return onClose();
    }
    setAuthors(result.authors);
    setReview({
      document: result.storage.document,
      version: result.version,
      mode: "update",
      changed,
      patch: result.patch ?? null,
      files: result.skillFiles,
    });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Read the waiting version from the server when the dialog opens.
  useEffect(() => {
    void read(false);
  }, [read]);
  const approve = async (current: TeamSkillReview) => {
    const result = await run({
      action: "skill-enable",
      projectId,
      path,
      version: current.version,
    });
    if (!result) return;
    if ("error" in result) {
      if ((result.error as { code?: unknown }).code === "conflict") await read(true);
      return;
    }
    notifyTeamSkillsChanged();
    onClose();
  };
  return (
    <SkillReviewDialog
      review={review}
      teamName={teamName}
      projectTitle={projectTitle}
      authors={authors}
      busy={busy}
      error={error}
      onApprove={(current) => void approve(current)}
      onClose={onClose}
    />
  );
}
