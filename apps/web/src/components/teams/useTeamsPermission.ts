import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { serverEnvironment } from "../../state/server";
import { environmentSession } from "../../state/session";

const noTeamsPermission = Atom.make(false);

/** The destination environment's grant controls every Teams entry point. */
export function useTeamsPermission(environmentId: EnvironmentId | null): boolean {
  return useAtomValue(
    environmentId === null
      ? noTeamsPermission
      : serverEnvironment.teams.permissionAtom(environmentId),
  );
}

/** The grant isn't known yet, so its absence isn't a refusal. */
export function useTeamsPermissionPending(environmentId: EnvironmentId): boolean {
  return useAtomValue(environmentSession.sessionStateAtom(environmentId))._tag === "Initial";
}
