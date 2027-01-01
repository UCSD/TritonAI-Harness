// @effect-diagnostics cryptoRandomUUID:off - Browser-generated record IDs; this component does not run in an Effect runtime.
import type { EnvironmentId, TeamStorageCommand } from "@t3tools/contracts";
import { useRef, useState } from "react";
import { ensureLocalApi } from "../../localApi";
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
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Textarea } from "../ui/textarea";
import { toastManager } from "../ui/toast";
import { teamDocumentDeviceId } from "./teamDocumentDevice";
import { type TeamDocumentKind, teamDocumentKindLabels } from "./teamLibrary";
import { MicrosoftConnection, type TeamStorage, useTeamDocumentRequest } from "./TeamSharedStorage";
import { isRetryableTeamError, teamErrorCode } from "./useTeamRequest";

type Publish = Extract<TeamStorageCommand, { action: "publish" }>;
const KINDS = ["memory", "sop", "skill"] as const satisfies readonly TeamDocumentKind[];

/** Writes a new note, SOP, or skill into the team's folder. Mount to open. */
export function AddTeamDocumentDialog({
  environmentId,
  teamId,
  teamName,
  storage,
  onClose,
}: {
  environmentId: EnvironmentId;
  teamId: string;
  teamName: string;
  storage: TeamStorage;
  onClose: () => void;
}) {
  const { run, busy, error } = useTeamDocumentRequest(environmentId);
  const [kind, setKind] = useState<TeamDocumentKind>("memory");
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [text, setText] = useState("");
  const [deviceId] = useState(teamDocumentDeviceId);
  const pending = useRef<Publish | null>(null);
  const connected = storage.state?.status === "connected";
  const skill = kind === "skill";
  const ready = title.trim() !== "" && text.trim() !== "" && (!skill || description.trim() !== "");
  const publish = async () => {
    const previous = pending.current;
    // A retry of the same text reuses its record, so a lost response can't add it twice.
    const command: Publish =
      previous &&
      previous.kind === kind &&
      previous.title === title &&
      (previous.description ?? "") === (skill ? description : "") &&
      previous.text === text
        ? previous
        : {
            action: "publish",
            teamId,
            recordId: crypto.randomUUID(),
            deviceId,
            kind,
            title,
            ...(skill ? { description } : {}),
            project: "",
            text,
          };
    pending.current = command;
    const result = await run(command);
    if (!result) return;
    if ("document" in result && result.document) {
      void storage.refresh();
      toastManager.add({ type: "success", title: `Added to ${teamName}` });
      onClose();
      return;
    }
    const failure = "error" in result ? result.error : null;
    if (failure !== null && !isRetryableTeamError(failure)) {
      setTitle("");
      setDescription("");
      setText("");
    }
    if (teamErrorCode(failure) !== "conflict") void storage.run({ action: "status", teamId });
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (open) return;
        if (![title, description, text].some((value) => value.trim())) return onClose();
        void ensureLocalApi()
          .dialogs.confirm(
            busy
              ? "Close while it’s still being added?\n\nIf it can’t be added, what you wrote is lost."
              : "Discard what you wrote?\n\nIt hasn’t been added to the team.",
          )
          .then((ok) => {
            if (ok) onClose();
          });
      }}
    >
      <DialogPopup className="max-w-2xl">
        <form
          className="contents"
          onSubmit={(event) => {
            event.preventDefault();
            if (ready && connected) void publish();
          }}
        >
          <DialogHeader>
            <DialogTitle>Add to {teamName}</DialogTitle>
            <DialogDescription>Everyone in the team can read and edit it.</DialogDescription>
          </DialogHeader>
          <DialogPanel>
            {connected ? null : (
              <MicrosoftConnection
                teamId={teamId}
                purpose="Connect Microsoft to add to the team’s files."
                storage={storage}
              />
            )}
            {error ? (
              <p role="alert" className="text-sm text-destructive">
                {error}
                {title || text ? " What you wrote is still here." : ""}
              </p>
            ) : null}
            <div className="grid gap-4 sm:grid-cols-[10rem_minmax(0,1fr)]">
              <div className="space-y-1 text-sm">
                <span>Type</span>
                <Select
                  value={kind}
                  disabled={busy}
                  onValueChange={(value) => {
                    if (value !== null) setKind(value);
                  }}
                >
                  <SelectTrigger aria-label="Document type">
                    <SelectValue>{teamDocumentKindLabels[kind]}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup alignItemWithTrigger={false}>
                    {KINDS.map((value) => (
                      <SelectItem key={value} value={value}>
                        {teamDocumentKindLabels[value]}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </div>
              <label className="space-y-1 text-sm">
                Title
                <Input
                  aria-label="Document title"
                  value={title}
                  maxLength={80}
                  disabled={busy}
                  required
                  onChange={(event) => setTitle(event.target.value)}
                />
              </label>
            </div>
            {skill ? (
              <label className="block space-y-1 text-sm">
                What it’s for
                <Input
                  aria-label="Skill description"
                  value={description}
                  maxLength={200}
                  disabled={busy}
                  required
                  placeholder="When a teammate should use this skill"
                  onChange={(event) => setDescription(event.target.value)}
                />
              </label>
            ) : null}
            <label className="block space-y-1 text-sm">
              {skill ? "Instructions" : "Text"}
              <Textarea
                aria-label="Document text"
                rows={10}
                value={text}
                maxLength={60_000}
                disabled={busy}
                required
                placeholder={
                  skill
                    ? "Write the steps an agent should follow. To include scripts, share one of your own skills instead."
                    : undefined
                }
                onChange={(event) => setText(event.target.value)}
              />
            </label>
          </DialogPanel>
          <DialogFooter>
            <Button type="submit" disabled={busy || !connected || !ready}>
              {busy ? "Adding…" : "Add to team"}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}
