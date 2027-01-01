import {
  type AtomCommandResult,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { useEffect, useRef, useState } from "react";
import { useStableCallback } from "../../hooks/useStableCallback";

/** One request at a time; a newer mount or unmount discards late answers. */
export function useTeamRequest<Input, Result>(
  send: (input: Input) => Promise<AtomCommandResult<Result, unknown>>,
  /** Shown when a failure says nothing itself. */
  fallback: string,
) {
  const [running, setRunning] = useState<{ readonly input: Input } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const generation = useRef(0);
  const inFlight = useRef(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Discard an in-flight request when this view unmounts.
  useEffect(
    () => () => {
      generation.current++;
      inFlight.current = false;
    },
    [],
  );
  const run = useStableCallback(
    async (input: Input): Promise<Result | { error: unknown } | null> => {
      if (inFlight.current) return null;
      inFlight.current = true;
      const requestId = ++generation.current;
      setRunning({ input });
      setError(null);
      const response = await send(input);
      if (generation.current !== requestId) return null;
      inFlight.current = false;
      setRunning(null);
      if (response._tag === "Success") return response.value;
      const cause = squashAtomCommandFailure(response);
      setError(cause instanceof Error ? cause.message : fallback);
      return { error: cause };
    },
  );
  return { run, busy: running !== null, running: running?.input ?? null, error };
}

const RETRYABLE: ReadonlySet<unknown> = new Set([
  "conflict",
  "unavailable",
  "invalid_request",
  "sign_in_required",
]);
export const teamErrorCode = (cause: unknown) =>
  cause instanceof Error && "code" in cause ? cause.code : null;
/** Whether what was loaded may still be shown: anything else means access to the team ended. */
export const isRetryableTeamError = (cause: unknown) => RETRYABLE.has(teamErrorCode(cause));
