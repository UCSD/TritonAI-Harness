import type { getClerkInstance } from "@clerk/expo";
import {
  type CloudAccountSource,
  createCloudAccountService,
  ManagedRelay,
  setManagedRelaySession,
} from "@t3tools/client-runtime/relay";
import {
  reportAtomCommandResult,
  runAtomCommand,
  settleAsyncResult,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import * as Effect from "effect/Effect";

import { runtime } from "../../lib/runtime";
import { appAtomRegistry } from "../../state/atom-registry";
import {
  getComposerCloudAccountId,
  restoreCloudComposerDrafts,
} from "../../state/use-composer-drafts";
import {
  releaseAgentAwarenessRelayTokenProvider,
  setAgentAwarenessRelayTokenProvider,
  unregisterAgentAwarenessDeviceForCurrentUser,
} from "../agent-awareness/remoteRegistration";
import { removeCloudEnvironments } from "./cloud-drafts";
import { startConnectAutoLink, stopConnectAutoLink } from "./connectAutoLink";
import { clearConnectOnboardingRequest, requestConnectOnboarding } from "./connectOnboarding";
import { resolveRelayClerkTokenOptions } from "./publicConfig";

type ClerkInstance = ReturnType<typeof getClerkInstance>;

/** Whoever is signed in, from either provider, and how to get a relay token for them. */
export interface MobileCloudAccountSource extends CloudAccountSource {
  readonly readRelayToken: () => Promise<string | null>;
  /** Returns a relay token captured for a departing account before sign-out cleared its session. */
  readonly readCleanupRelayToken?: (accountId: string | null) => Promise<string | null>;
  /** Saves the account's linked machines on this phone without asking for each one. */
  readonly autoConnectEnvironments?: boolean;
}

export function clerkAccountSource(clerk: ClerkInstance): MobileCloudAccountSource {
  return {
    addListener: (listener) => clerk.addListener(listener),
    readRelayToken: async () =>
      clerk.session ? await clerk.session.getToken(resolveRelayClerkTokenOptions()) : null,
  };
}

export function deactivateCloudRelayAccount(): void {
  void stopConnectAutoLink();
  setAgentAwarenessRelayTokenProvider(null);
  setManagedRelaySession(appAtomRegistry, null);
}

export function activateCloudRelayAccount(
  accountId: string,
  tokenProvider: () => Promise<string | null>,
): void {
  setAgentAwarenessRelayTokenProvider(tokenProvider, accountId);
  setManagedRelaySession(appAtomRegistry, {
    accountId,
    readClerkToken: tokenProvider,
  });
}

const cleanUpCloudAccount = async (
  source: MobileCloudAccountSource,
  accountId: string | null,
  wasActive: boolean,
) => {
  // Capture the departing account's cleanup token immediately so a subsequent sign-in or
  // environment-removal error cannot drop push unregistration.
  const capturedCleanupToken =
    wasActive && source.readCleanupRelayToken
      ? await source.readCleanupRelayToken(accountId).catch(() => null)
      : null;
  const readUnregisterToken = source.readCleanupRelayToken
    ? () => Promise.resolve(capturedCleanupToken)
    : source.readRelayToken;

  // Drain any in-flight auto-link registration before snapshotting and removing environments.
  await stopConnectAutoLink();
  const removal = await runAtomCommand(appAtomRegistry, removeCloudEnvironments, accountId, {
    reportFailure: false,
    reportDefect: false,
  });
  const results = await Promise.all([
    settleAsyncResult(() =>
      runtime.runPromiseExit(
        ManagedRelay.ManagedRelayClient.pipe(Effect.flatMap((client) => client.resetTokenCache)),
      ),
    ),
    ...(wasActive
      ? [
          settleAsyncResult(() =>
            runtime.runPromiseExit(
              unregisterAgentAwarenessDeviceForCurrentUser(readUnregisterToken),
            ),
          ),
        ]
      : []),
  ]);
  for (const result of results) {
    reportAtomCommandResult(result, { label: "cloud account cleanup" });
  }
  if (removal._tag !== "Success") throw squashAtomCommandFailure(removal);
};

export const cloudAccountService = createCloudAccountService<MobileCloudAccountSource>({
  deactivate: deactivateCloudRelayAccount,
  // Detaching is not a sign-out: the user is usually still signed in, so keep
  // lock-screen activities and the persisted registration for the next attach.
  detach: () => {
    void stopConnectAutoLink();
    releaseAgentAwarenessRelayTokenProvider();
    setManagedRelaySession(appAtomRegistry, null);
  },
  // A not-yet-presented onboarding request belongs to the account that left.
  onSignOutTransition: clearConnectOnboardingRequest,
  cleanUp: ({ source, accountId, wasActive }) => cleanUpCloudAccount(source, accountId, wasActive),
  prepare: async ({ source, accountId, isCurrent }) => {
    const storedAccount = await getComposerCloudAccountId();
    if (storedAccount !== null && storedAccount !== accountId) {
      await cleanUpCloudAccount(source, storedAccount, false);
    }
    if (!isCurrent()) return;
    await restoreCloudComposerDrafts(accountId);
  },
  activate: ({ source, accountId, isAccountTransition }) => {
    activateCloudRelayAccount(accountId, source.readRelayToken);
    if (source.autoConnectEnvironments) startConnectAutoLink({ accountId, isAccountTransition });
    // Issued after cleanup so the sheet never lists the previous account's environments.
    if (isAccountTransition) requestConnectOnboarding(accountId);
  },
});
