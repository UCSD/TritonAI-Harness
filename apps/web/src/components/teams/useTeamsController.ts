import { useStableCallback } from "../../hooks/useStableCallback";
import {
  type AccountLoginState,
  createTeamsControllerCache,
  pendingTeamInvitationCount,
  type TeamsController,
} from "@t3tools/client-runtime/state/server";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { AccountProfile, EnvironmentId, TeamCommand, TeamsResult } from "@t3tools/contracts";
import { useEffect, useSyncExternalStore } from "react";

import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { useTeamsEnabled } from "./useTeamsEnabled";
import { accountKey } from "./teamMembershipReview";
import { notifyTeamProjectsChanged } from "./useTeamProjects";

const teamsControllers = createTeamsControllerCache();
// Account checks run on focus and renewal; the invitation count rereads teams at most this often.
const INVITATION_REFRESH_MS = 5 * 60 * 1000;
const noSubscription = () => () => {};
/** Commands that can change which team projects the account can open, or a team's name. */
const TEAM_PROJECT_COMMANDS: ReadonlySet<TeamCommand["action"]> = new Set([
  "rename",
  "accept",
  "accept-pending",
  "leave",
  "recheck",
  "archive",
]);

/** Sends one Teams command, failing with the service's error. */
export function useTeamsCommand(environmentId: EnvironmentId) {
  const request = useAtomCommand(serverEnvironment.teams, { reportFailure: false });
  return useStableCallback(async (input: TeamCommand): Promise<TeamsResult> => {
    const response = await request({ environmentId, input });
    if (response._tag === "Success") {
      if (TEAM_PROJECT_COMMANDS.has(input.action)) notifyTeamProjectsChanged({ environmentId });
      return response.value;
    }
    const error = squashAtomCommandFailure(response);
    throw error instanceof Error ? error : new Error("Teams could not be reached.");
  });
}

/** The teams controller every view of one campus account on an environment shares. */
export function useTeamsController(
  environmentId: EnvironmentId,
  profile: AccountProfile | null,
): TeamsController | null {
  const allowed = useTeamsEnabled(environmentId);
  const execute = useTeamsCommand(environmentId);
  const key = allowed && profile ? `${environmentId}\n${accountKey(profile)}` : null;
  return key === null ? null : teamsControllers(key, execute);
}

/** Pending invitations for the signed-in account, kept current by its existing account checks. */
export function usePendingTeamInvitationCount(
  environmentId: EnvironmentId,
  { account, checkedAt }: AccountLoginState,
) {
  const controller = useTeamsController(
    environmentId,
    account?.status === "signed-in" ? account.profile : null,
  );
  const count = useSyncExternalStore(controller?.subscribe ?? noSubscription, () =>
    controller ? pendingTeamInvitationCount(controller.getSnapshot()) : 0,
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Activate the invitation indicator only while its environment is mounted.
  useEffect(() => controller?.activate("indicator"), [controller]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Refresh pending invitations after each successful account check.
  useEffect(() => {
    if (checkedAt !== null) void controller?.refreshList(INVITATION_REFRESH_MS);
  }, [checkedAt, controller]);
  return count;
}
