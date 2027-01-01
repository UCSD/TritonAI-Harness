import {
  hasHiddenTeamText,
  MAX_TEAM_DOCUMENT_BYTES,
  summarizeTeamNote,
  type EnvironmentId,
  type TeamDocument,
  type TeamStorageCommand,
  type TeamStorageStatus,
} from "@t3tools/contracts";
import { type ReactNode, useEffect, useState } from "react";
import { useStableCallback } from "../../hooks/useStableCallback";
import { ensureLocalApi } from "../../localApi";
import ChatMarkdown from "../ChatMarkdown";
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
import { Textarea } from "../ui/textarea";
import {
  teamDailyBody,
  teamDocumentBody,
  type TeamDocumentKind,
  teamDocumentKindLabels,
} from "./teamLibrary";
import { MicrosoftConnection, type TeamStorage, useTeamDocumentRequest } from "./TeamSharedStorage";
import { teamDocumentChange } from "./threadTeamContext";
import { isRetryableTeamError, teamErrorCode } from "./useTeamRequest";

export interface OpenTeamDocument {
  readonly path: string;
  readonly title: string;
  /** Daily memory is written by Harness, so it is only read. */
  readonly kind: TeamDocumentKind | "daily";
  readonly author: string;
}

/** Text shown exactly as saved, for anything an agent would follow or a version being compared. */
function ExactText({ label, children }: { label: string; children: string }) {
  return (
    <>
      {hasHiddenTeamText(children) ? (
        <p role="alert" className="text-sm text-destructive">
          This text contains hidden or control characters.
        </p>
      ) : null}
      <pre
        aria-label={label}
        className="overflow-x-auto rounded-lg border border-border bg-muted/40 p-3 text-xs whitespace-pre-wrap"
      >
        {children}
      </pre>
    </>
  );
}

/**
 * One document from the team's folder: read first, then edited, compared with earlier versions, or
 * removed. Mount to open. An unsaved edit lives only here; it is kept while Microsoft is
 * reconnected and dropped when access to the team ends. Skill documents are shared text: nothing
 * here installs or runs them.
 */
export function TeamDocumentDialog({
  environmentId,
  teamId,
  opened: { path, title: listedTitle, kind, author },
  canWrite,
  canRemove,
  storage,
  skillAction,
  onClose,
}: {
  environmentId: EnvironmentId;
  teamId: string;
  opened: OpenTeamDocument;
  canWrite: boolean;
  canRemove: boolean;
  storage: TeamStorage;
  /** Starts a thread with this skill; null where there is nothing to use it in. */
  skillAction: ReactNode;
  onClose: () => void;
}) {
  const { run, busy, running, error } = useTeamDocumentRequest(environmentId);
  const [document, setDocument] = useState<TeamDocument | null>(null);
  const [edit, setEdit] = useState<string | null>(null);
  const [conflict, setConflict] = useState(false);
  const [confirmRemoval, setConfirmRemoval] = useState(false);
  const [history, setHistory] = useState<TeamStorageStatus["history"] | null>(null);
  const [prior, setPrior] = useState<TeamStorageStatus["priorVersion"] | null>(null);
  const title =
    (document && kind !== "daily" && summarizeTeamNote(document.text).title) || listedTitle;
  const connected = storage.state?.status === "connected";
  const blocked = busy || !connected;
  const unsaved = document !== null && edit !== null && edit !== document.text;
  const show = (next: TeamDocument | null) => {
    setDocument(next);
    setEdit(null);
    setConflict(false);
    setConfirmRemoval(false);
    setHistory(null);
    setPrior(null);
  };
  const send = async (command: TeamStorageCommand) => {
    const result = await run(command);
    if (!result) return null;
    const failure = "error" in result ? result.error : null;
    if (failure === null && "status" in result && result.status === "connected") return result;
    setConflict(teamErrorCode(failure) === "conflict");
    if (failure !== null && !isRetryableTeamError(failure)) show(null);
    // The page asks for itself, and then offers to connect or stops showing the team's files.
    if (teamErrorCode(failure) !== "conflict") void storage.run({ action: "status", teamId });
    return null;
  };
  const read = async () => {
    const result = await send({ action: "read-file", teamId, path });
    if (result?.document) show(result.document);
  };
  const open = useStableCallback(async () => {
    if (document === null) await read();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Read the document when its window opens, or once Microsoft is connected.
  useEffect(() => {
    if (connected) void open();
  }, [connected, open]);
  const discard = async () =>
    !unsaved ||
    (await ensureLocalApi().dialogs.confirm(
      running?.action === "update-file"
        ? `Close while it’s still saving?\n\nIf “${title}” can’t be saved, your edits are lost.`
        : `Discard your unsaved edits?\n\nYou changed “${title}” and haven’t saved it.`,
    ));
  const save = async () => {
    if (!document || edit === null) return;
    const result = await send({
      action: "update-file",
      teamId,
      path,
      etag: document.etag,
      text: edit,
    });
    if (!result?.document) return;
    show(result.document);
    void storage.refresh();
  };
  const remove = async () => {
    if (!document) return;
    if (!(await send({ action: "delete-file", teamId, path, etag: document.etag }))) return;
    storage.drop(path);
    void storage.refresh();
    onClose();
  };
  const toggleHistory = async () => {
    if (history) {
      setHistory(null);
      setPrior(null);
      return;
    }
    const result = await send({ action: "list-versions", teamId, path });
    if (result?.history?.path === path) setHistory(result.history);
  };
  const readVersion = async (versionId: string) => {
    const result = await send({ action: "read-version", teamId, path, versionId });
    if (result?.priorVersion?.path === path) setPrior(result.priorVersion);
  };
  const daily = kind === "daily";
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (next) return;
        void discard().then((ok) => {
          if (ok) onClose();
        });
      }}
    >
      <DialogPopup className="max-w-3xl">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>
            {daily
              ? "Summarized by Harness from work shared with the team."
              : `${teamDocumentKindLabels[kind]} from ${author === "You" ? "you" : author}${
                  document?.lastChange
                    ? ` · Last changed by ${teamDocumentChange(document.lastChange)}`
                    : ""
                }`}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {connected ? null : (
            <MicrosoftConnection
              teamId={teamId}
              purpose="Connect Microsoft to open the team’s files."
              storage={storage}
            />
          )}
          {error ? (
            <div className="flex flex-wrap items-center gap-3">
              <p role="alert" className="min-w-48 flex-1 text-sm text-destructive">
                {error}
                {unsaved ? " Your edits are still here." : ""}
              </p>
              {document === null || conflict ? (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={blocked}
                  onClick={() =>
                    void discard().then(async (ok) => {
                      if (ok) await read();
                    })
                  }
                >
                  {conflict ? "Open the latest version" : "Try again"}
                </Button>
              ) : null}
            </div>
          ) : null}
          {document === null ? (
            busy ? (
              <p role="status" className="text-sm text-muted-foreground">
                Opening…
              </p>
            ) : null
          ) : history ? (
            <>
              <p className="text-sm text-muted-foreground">
                Versions SharePoint kept, newest first. To bring back earlier text, copy it into the
                document and save.
              </p>
              {history.versions.length ? (
                <ul className="divide-y divide-border text-sm">
                  {history.versions.map((version, index) => (
                    <li key={version.id} className="flex items-center gap-2 py-2">
                      <span className="min-w-0 flex-1">
                        {teamDocumentChange(version.change)}
                        {index === 0 ? (
                          <span className="text-muted-foreground"> · Current</span>
                        ) : null}
                      </span>
                      <Button
                        size="sm"
                        variant={prior?.version.id === version.id ? "secondary" : "ghost"}
                        disabled={blocked || index === 0}
                        aria-label={`Read version ${version.id}`}
                        onClick={() => void readVersion(version.id)}
                      >
                        Read
                      </Button>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="text-sm text-muted-foreground">No versions were recorded.</p>
              )}
              {prior ? <ExactText label="Earlier version">{prior.text}</ExactText> : null}
            </>
          ) : edit !== null ? (
            <Textarea
              aria-label="Document text"
              rows={16}
              value={edit}
              disabled={blocked}
              maxLength={MAX_TEAM_DOCUMENT_BYTES}
              onChange={(event) => setEdit(event.target.value)}
            />
          ) : kind === "skill" ? (
            <ExactText label="Skill instructions">{document.text}</ExactText>
          ) : (
            <ChatMarkdown
              text={daily ? teamDailyBody(document.text) : teamDocumentBody(document.text)}
              cwd={undefined}
              parseRawHtml={false}
              headingLevelOffset={2}
            />
          )}
        </DialogPanel>
        {document === null || daily ? null : edit !== null ? (
          <DialogFooter>
            <Button
              variant="outline"
              disabled={busy}
              onClick={() =>
                void discard().then((ok) => {
                  if (ok) setEdit(null);
                })
              }
            >
              Cancel
            </Button>
            <Button disabled={blocked || !unsaved || !edit.trim()} onClick={() => void save()}>
              {busy ? "Saving…" : "Save changes"}
            </Button>
          </DialogFooter>
        ) : (
          <DialogFooter>
            {canRemove && !history ? (
              <div className="sm:mr-auto">
                {confirmRemoval ? (
                  <Button variant="destructive" disabled={blocked} onClick={() => void remove()}>
                    {running?.action === "delete-file" ? "Removing…" : "Remove for everyone"}
                  </Button>
                ) : (
                  <Button
                    variant="ghost"
                    disabled={blocked}
                    onClick={() => setConfirmRemoval(true)}
                  >
                    Remove
                  </Button>
                )}
              </div>
            ) : null}
            <Button
              variant={history ? "outline" : "ghost"}
              disabled={blocked && !history}
              onClick={() => void toggleHistory()}
            >
              {history
                ? "Close history"
                : running?.action === "list-versions"
                  ? "Opening history…"
                  : "History"}
            </Button>
            {canWrite && !history ? (
              <Button
                variant="outline"
                disabled={blocked}
                onClick={() => {
                  setConfirmRemoval(false);
                  setEdit(document.text);
                }}
              >
                Edit
              </Button>
            ) : null}
            {history ? null : skillAction}
          </DialogFooter>
        )}
      </DialogPopup>
    </Dialog>
  );
}
