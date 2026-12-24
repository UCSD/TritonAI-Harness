import { useAtomValue } from "@effect/atom-react";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  type CustomCredential,
  type EnvironmentId,
  type ManageCredentialsInput,
} from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import { PlusIcon } from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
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
import { Label } from "../ui/label";
import { SecretInput } from "./SecretInput";
import { SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

type Editor = { mode: "create" } | { mode: "edit" | "delete"; entry: CustomCredential };

export function SavedCredentials({
  environmentId,
  projectScoped,
}: {
  environmentId: EnvironmentId;
  projectScoped: boolean;
}) {
  const gt = useGT();
  const setting = useSearchableSetting();
  const canManage = useAtomValue(serverEnvironment.manageCredentials.permissionAtom(environmentId));
  const manage = useAtomCommand(serverEnvironment.manageCredentials, {
    reportFailure: false,
    reportDefect: false,
  });
  const [entries, setEntries] = useState<ReadonlyArray<CustomCredential>>([]);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const enabled = canManage && !projectScoped;
  const inFlight = useRef(false);
  const run = async (input: ManageCredentialsInput) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError("");
    setNotice("");
    const result = await manage({ environmentId, input });
    if (result._tag === "Failure" && "revision" in input) {
      // The index may have changed before cleanup failed. Keep a retryable
      // draft only while its original revision is still current.
      const latest = await manage({ environmentId, input: { action: "list" } });
      if (latest._tag === "Success") {
        setEntries(latest.value);
        if (
          !latest.value.some((entry) => entry.id === input.id && entry.revision === input.revision)
        ) {
          setEditor(null);
        }
      }
    }
    inFlight.current = false;
    setBusy(false);
    if (result._tag === "Success") {
      setEntries(result.value);
      setEditor(null);
      if (input.action === "revoke") setNotice(gt("Approvals revoked."));
    } else {
      const cause = squashAtomCommandFailure(result);
      setError(
        cause &&
          typeof cause === "object" &&
          "_tag" in cause &&
          cause._tag === "CredentialError" &&
          "message" in cause &&
          typeof cause.message === "string"
          ? cause.message
          : gt("Could not update secrets. Check your access and try again."),
      );
    }
  };
  const refresh = useEffectEvent(async (signal: AbortSignal) => {
    const result = await manage({ environmentId, input: { action: "list" } }, { signal });
    if (signal.aborted) return;
    setBusy(false);
    if (result._tag === "Success") setEntries(result.value);
    else setError(gt("Could not load saved secrets. Try refreshing."));
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Load the environment's private credential index only while this user has access.
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    // oxlint-disable-next-line react/set-state-in-effect -- The list updates only when the server responds.
    void refresh(controller.signal);
    return () => controller.abort();
  }, [enabled]);
  const open = (next: Editor | null) => {
    setError("");
    setNotice("");
    setEditor(next);
  };
  return (
    <SettingsSection
      {...setting("custom-credentials")}
      headerAction={
        enabled ? (
          <div className="flex gap-1">
            <Button
              size="xs"
              variant="ghost"
              disabled={busy}
              onClick={() => void run({ action: "list" })}
            >
              <T>Refresh</T>
            </Button>
            <Button
              size="xs"
              variant="outline"
              disabled={busy}
              onClick={() => open({ mode: "create" })}
            >
              <PlusIcon className="size-3" aria-hidden />
              <T>Add secret</T>
            </Button>
          </div>
        ) : null
      }
    >
      {!enabled ? (
        <SettingsRow
          title={
            projectScoped
              ? gt("Select an environment to manage its secrets.")
              : gt("Managing secrets requires provider and settings access.")
          }
        />
      ) : (
        <>
          <p className="px-4 py-3 text-xs text-muted-foreground">
            <T>
              Secrets are encrypted here. Agents can see their names. You approve where each secret
              is used.
            </T>
          </p>
          {entries.length === 0 && !error && (
            <SettingsRow title={busy ? gt("Loading secrets…") : gt("No saved secrets")} />
          )}
          {entries.map((entry) => (
            <SettingsRow
              key={entry.id}
              title={entry.name}
              description={
                <span className="block wrap-anywhere">
                  {entry.destination && (
                    <span>
                      {entry.destination} · {entry.header} ·{" "}
                    </span>
                  )}
                  <T>Configured</T>
                  {entry.description && <span className="block">{entry.description}</span>}
                </span>
              }
              control={
                <div className="flex flex-wrap gap-1">
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => open({ mode: "edit", entry })}
                  >
                    <T>Edit</T>
                  </Button>
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={busy}
                    onClick={() =>
                      void run({ action: "revoke", id: entry.id, revision: entry.revision })
                    }
                  >
                    <T>Revoke approvals</T>
                  </Button>
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => open({ mode: "delete", entry })}
                  >
                    <T>Delete</T>
                  </Button>
                </div>
              }
            />
          ))}
          {!editor && error && (
            <p role="alert" className="px-4 py-2 text-sm text-destructive">
              {error}
            </p>
          )}
          {notice && (
            <p role="status" className="px-4 py-2 text-sm">
              {notice}
            </p>
          )}
          {editor && (
            <CredentialDialog
              editor={editor}
              close={() => open(null)}
              save={run}
              error={error}
              busy={busy}
            />
          )}
        </>
      )}
    </SettingsSection>
  );
}

function CredentialDialog({
  editor,
  close,
  save,
  error,
  busy,
}: {
  editor: Editor;
  close: () => void;
  save: (input: ManageCredentialsInput) => Promise<void>;
  error: string;
  busy: boolean;
}) {
  const gt = useGT();
  const entry = editor.mode === "create" ? undefined : editor.entry;
  const [name, setName] = useState(entry?.name ?? "");
  const [value, setValue] = useState("");
  const deleting = editor.mode === "delete";
  const multiline = /[\r\n]/u.test(value);
  const [tooLong, setTooLong] = useState(false);
  const submit = () => {
    if (busy || tooLong || !name.trim()) return;
    if (editor.mode === "delete")
      return void save({ action: "delete", id: editor.entry.id, revision: editor.entry.revision });
    const fields = { name: name.trim() };
    // A successful save unmounts the dialog. Keep the masked value for a retry.
    void save(
      entry
        ? {
            action: "edit",
            ...fields,
            id: entry.id,
            revision: entry.revision,
            ...(value ? { value } : {}),
          }
        : { action: "create", ...fields, value },
    );
  };
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !busy) close();
      }}
    >
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            {deleting ? gt("Delete secret?") : entry ? gt("Edit secret") : gt("Add secret")}
          </DialogTitle>
          <DialogDescription>
            {deleting ? (
              <T>
                Remove <Var>{name}</Var> and cancel all approvals for it? This cannot be undone.
              </T>
            ) : (
              <T>
                Choose a name agents can recognize. Keep private information in the secret field.
              </T>
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id="credential-form"
            className="grid gap-3"
            onSubmit={(event) => {
              event.preventDefault();
              submit();
            }}
          >
            {!deleting && (
              <>
                <div className="grid gap-1">
                  <Label htmlFor="credential-name">
                    <T>Name</T>
                  </Label>
                  <Input
                    id="credential-name"
                    required
                    maxLength={128}
                    placeholder={gt("Campus reports")}
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                  />
                </div>
                <div className="grid gap-1">
                  <Label htmlFor="credential-value">
                    {entry ? gt("Replace secret") : gt("Secret")}
                  </Label>
                  <SecretInput
                    id="credential-value"
                    configured={!!entry && !multiline}
                    required={!entry && !multiline}
                    readOnly={multiline}
                    placeholder={multiline ? gt("Multiline secret ready") : undefined}
                    value={multiline ? "" : value}
                    onPaste={(event) => {
                      // Password inputs drop line breaks. Keep pasted key blocks intact
                      // without putting the unmasked text into a textarea.
                      const pasted = event.clipboardData.getData("text/plain");
                      if (!/[\r\n]/u.test(pasted) && pasted.length <= 65536 && !multiline) return;
                      event.preventDefault();
                      setTooLong(pasted.length > 65536);
                      setValue(pasted.length > 65536 ? "" : pasted);
                    }}
                    onChange={(event) => {
                      setValue(event.target.value);
                      setTooLong(event.target.value.length > 65536);
                    }}
                  />
                  {multiline && (
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      className="justify-self-start"
                      onClick={() => setValue("")}
                    >
                      <T>Clear</T>
                    </Button>
                  )}
                  <p className="text-xs text-muted-foreground">
                    {tooLong
                      ? gt("Use at most 65,536 characters.")
                      : entry
                        ? gt("Leave blank to keep the current secret. Saving revokes approvals.")
                        : gt("Type a value or paste multiple lines.")}
                  </p>
                </div>
              </>
            )}
            {error && (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            )}
          </form>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={close}>
            <T>Cancel</T>
          </Button>
          <Button
            type="submit"
            form="credential-form"
            disabled={busy || tooLong || !name.trim() || (!entry && !value)}
            variant={deleting ? "destructive" : "default"}
          >
            {deleting ? gt("Delete") : gt("Save")}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
