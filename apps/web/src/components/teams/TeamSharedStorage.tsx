import { mergeTeamStorageResult } from "@t3tools/client-runtime/state/server";
import type { EnvironmentId, TeamStorageCommand, TeamStorageStatus } from "@t3tools/contracts";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { useEffect, useRef, useState } from "react";
import { useStableCallback } from "../../hooks/useStableCallback";
import { ensureLocalApi } from "../../localApi";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { isRetryableTeamError, teamErrorCode, useTeamRequest } from "./useTeamRequest";

type StorageAction = Extract<
  TeamStorageCommand,
  { action: "status" | "connect" | "poll" | "disconnect" | "list-files" }
>;

interface TeamListing {
  readonly files: TeamStorageStatus["files"];
  /** When it was read, which is what "today" means beside its dates. */
  readonly at: Date;
}

/**
 * One ready team's Microsoft connection and the files in its folder, shared by the views that show
 * them. Used only for the current account; no cross-account or persistent UI cache.
 */
export function useTeamStorage(
  environmentId: EnvironmentId,
  teamId: string,
  /** Microsoft was just connected here, so status shown elsewhere may be out of date. */
  onConnected: () => void,
) {
  const request = useAtomCommand(serverEnvironment.teamStorage, { reportFailure: false });
  const [state, setState] = useState<TeamStorageStatus | null>(null);
  const [listing, setListing] = useState<TeamListing | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<StorageAction["action"] | null>(null);
  const generation = useRef(0);
  const inFlight = useRef(false);
  const run = useStableCallback(async function send(input: StorageAction): Promise<void> {
    if (inFlight.current) return;
    inFlight.current = true;
    const requestId = ++generation.current;
    setBusy(input.action);
    setError(null);
    const response = await request({ environmentId, input });
    if (generation.current !== requestId) return;
    inFlight.current = false;
    setBusy(null);
    if (response._tag !== "Success") {
      const cause = squashAtomCommandFailure(response);
      if (!isRetryableTeamError(cause)) {
        setState(null);
        setListing(null);
      } else if (teamErrorCode(cause) === "sign_in_required") setState(null);
      setError(cause instanceof Error ? cause.message : "Shared storage is unavailable.");
      return;
    }
    const next = response.value;
    setState((previous) => mergeTeamStorageResult(previous, next));
    if (next.status === "not-configured" || input.action === "disconnect") setListing(null);
    if (input.action === "connect" && next.verificationUri)
      void ensureLocalApi()
        .shell.openExternal(next.verificationUri)
        .catch(() => undefined);
    if (next.status !== "connected") return;
    if (input.action === "list-files") {
      setListing({ files: next.files, at: new Date() });
      return;
    }
    if (input.action === "connect" || input.action === "poll") onConnected();
    void send({ action: "list-files", teamId });
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Load the team's Microsoft storage status and drop a late answer when the team changes.
  useEffect(() => {
    void run({ action: "status", teamId });
    return () => {
      generation.current++;
      inFlight.current = false;
    };
  }, [run, teamId]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Own the Microsoft sign-in polling timer and cancel it when the flow ends.
  useEffect(() => {
    if (state?.status !== "pending" || !state.flowId || busy) return;
    if (state.expiresAt && Date.parse(state.expiresAt) <= Date.now()) return;
    const timer = setTimeout(
      () => void run({ action: "poll", teamId, flowId: state.flowId! }),
      Math.max(1, state.retryAfterSeconds ?? 5) * 1000,
    );
    return () => clearTimeout(timer);
  }, [busy, run, state, teamId]);
  return {
    state,
    /** Null until the folder has been read. */
    listing,
    error,
    busy: busy !== null,
    reading: busy === "list-files",
    run,
    refresh: () => run({ action: "list-files", teamId }),
    /** Takes a file that was just removed off the list, which takes seconds to read again. */
    drop: (path: string) =>
      setListing(
        (current) =>
          current && { ...current, files: current.files.filter((file) => file.path !== path) },
      ),
  };
}

export type TeamStorage = ReturnType<typeof useTeamStorage>;

/** Requests about one document, apart from the connection's, so neither waits for the other here. */
export function useTeamDocumentRequest(environmentId: EnvironmentId) {
  const request = useAtomCommand(serverEnvironment.teamStorage, { reportFailure: false });
  return useTeamRequest(
    (input: TeamStorageCommand) => request({ environmentId, input }),
    "Shared storage is unavailable.",
  );
}

/** The code Microsoft asks for while its sign-in page is open. */
function MicrosoftSignInCode({ state }: { state: TeamStorageStatus }) {
  return (
    <div className="space-y-2 rounded-lg bg-muted/40 p-3 text-sm">
      <p>Enter this code on the Microsoft sign-in page using your UCSD account.</p>
      <p className="select-all font-mono font-semibold tracking-widest">{state.userCode}</p>
      {state.verificationUri ? (
        <Button
          variant="outline"
          onClick={() => void ensureLocalApi().shell.openExternal(state.verificationUri!)}
        >
          Reopen Microsoft sign-in
        </Button>
      ) : null}
      {state.expiresAt ? (
        <p className="text-xs text-muted-foreground">
          Code expires {new Date(state.expiresAt).toLocaleTimeString()}.
        </p>
      ) : null}
    </div>
  );
}

/** The one Microsoft sign-in, wherever it is needed. Once connected it shows only a problem. */
export function MicrosoftConnection({
  teamId,
  purpose,
  storage: { state, busy, error, run },
}: {
  teamId: string;
  /** Why to connect, shown before the button. */
  purpose: string;
  storage: TeamStorage;
}) {
  return (
    <>
      {state?.status === "not-configured" ? (
        <p className="text-sm text-muted-foreground">
          Your administrator needs to finish the Microsoft storage connection for this environment.
        </p>
      ) : state?.status === "pending" ? (
        <>
          <MicrosoftSignInCode state={state} />
          <Button
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => void run({ action: "disconnect", teamId })}
          >
            Cancel
          </Button>
        </>
      ) : state?.status === "disconnected" ? (
        <>
          <p className="text-sm text-muted-foreground">{purpose}</p>
          <Button size="sm" disabled={busy} onClick={() => void run({ action: "connect", teamId })}>
            Connect Microsoft
          </Button>
        </>
      ) : null}
      {error ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      {error || !state ? (
        <Button
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => void run({ action: "status", teamId })}
        >
          {busy ? "Checking…" : "Try again"}
        </Button>
      ) : null}
    </>
  );
}
