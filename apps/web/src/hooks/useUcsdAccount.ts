import { useAtomValue } from "@effect/atom-react";
import {
  accountCommandValue,
  type AccountLoginState,
  createAccountLoginController,
} from "@t3tools/client-runtime/state/server";
import type { EnvironmentId } from "@t3tools/contracts";
import { accountCallbackId } from "@t3tools/shared/accountCallback";
import { useEffect, useId, useSyncExternalStore } from "react";

import {
  draftTeamMemoryAccountRevision,
  reconcileDraftTeamMemoryAccount,
} from "../components/teams/teamMemoryDrafts";
import { toastManager } from "../components/ui/toast";
import { ensureLocalApi } from "../localApi";
import { serverEnvironment } from "../state/server";
import { usePreparedConnection } from "../state/session";
import { useAtomCommand } from "../state/use-atom-command";
import {
  emitUcsdAccountChanged,
  emitUcsdAccountLoginStateChanged,
  onUcsdAccountChanged,
  onUcsdAccountLoginStateChanged,
} from "./ucsdAccountEvents";
export function useUcsdAccount(environmentId: EnvironmentId): AccountLoginState & {
  controller: ReturnType<typeof createAccountLoginController>;
  canSignIn: boolean;
  canSignOut: boolean;
} {
  const canSignIn = useAtomValue(serverEnvironment.startAccountLogin.permissionAtom(environmentId));
  const canSignOut = useAtomValue(serverEnvironment.signOutAccount.permissionAtom(environmentId));
  const preparedConnection = usePreparedConnection(environmentId);
  const getStatus = useAtomCommand(serverEnvironment.getAccountStatus, { reportFailure: false });
  const start = useAtomCommand(serverEnvironment.startAccountLogin, { reportFailure: false });
  const poll = useAtomCommand(serverEnvironment.pollAccountLogin, { reportFailure: false });
  const signOut = useAtomCommand(serverEnvironment.signOutAccount, { reportFailure: false });
  const eventSource = useId();
  const controller = createAccountLoginController({
    getStatus: async () => accountCommandValue(await getStatus({ environmentId, input: {} })),
    start: async () => {
      const bridge = window.desktopBridge?.accountLogin;
      if (!bridge) {
        const account = accountCommandValue(await start({ environmentId, input: {} }));
        emitUcsdAccountLoginStateChanged(environmentId, eventSource);
        return account;
      }
      const receiver = await bridge.prepare();
      try {
        const account = accountCommandValue(
          await start({ environmentId, input: { returnUrl: receiver.returnUrl } }),
        );
        if (account.returnUrl !== receiver.returnUrl) await bridge.cancel(receiver.id);
        emitUcsdAccountLoginStateChanged(environmentId, eventSource);
        return account;
      } catch (error) {
        await bridge.cancel(receiver.id);
        throw error;
      }
    },
    poll: async (account) => {
      const id = account.returnUrl ? accountCallbackId(account.returnUrl) : null;
      const bridge = window.desktopBridge?.accountLogin;
      const completion = id && bridge ? await bridge.read(id) : null;
      const next = accountCommandValue(await poll({ environmentId, input: completion ?? {} }));
      if (id && bridge && next.status !== "pending") await bridge.cancel(id);
      return next;
    },
    signOut: async (account) => {
      const id = account?.returnUrl ? accountCallbackId(account.returnUrl) : null;
      if (id) await window.desktopBridge?.accountLogin?.cancel(id);
      const next = accountCommandValue(await signOut({ environmentId, input: {} }));
      if (account?.status === "pending")
        emitUcsdAccountLoginStateChanged(environmentId, eventSource);
      return next;
    },
    openExternal: (url) => ensureLocalApi().shell.openExternal(url),
    now: Date.now,
    schedule: (callback, delay) => {
      const timer = setTimeout(callback, delay);
      return () => clearTimeout(timer);
    },
  });
  const state = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Activate the account controller only while its environment connection is mounted.
  useEffect(() => {
    if (preparedConnection._tag === "None") return;
    return controller.activate();
  }, [controller, preparedConnection]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Recheck the external sign-in when the browser regains focus or another view changes the account.
  useEffect(() => {
    const checkOnReturn = () => {
      void controller.check();
    };
    window.addEventListener("focus", checkOnReturn);
    const cancelAccountChange = onUcsdAccountChanged(environmentId, checkOnReturn);
    const cancelLoginStateChange = onUcsdAccountLoginStateChanged(
      environmentId,
      eventSource,
      checkOnReturn,
    );
    return () => {
      window.removeEventListener("focus", checkOnReturn);
      cancelAccountChange();
      cancelLoginStateChange();
    };
  }, [controller, environmentId, eventSource]);

  const accountStatus = state.account?.status;
  const identity = state.account?.profile
    ? `${state.account.profile.issuer}:${state.account.profile.subject}`
    : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Reconcile the persisted team drafts and other account views with the account the server reports.
  useEffect(() => {
    if (accountStatus === undefined) return;
    // Unsent team memory and skills belong to the account that added them; sign-out or a switch
    // removes them.
    const previousRevision = draftTeamMemoryAccountRevision(environmentId);
    const { removed, unresolved } = reconcileDraftTeamMemoryAccount(
      environmentId,
      accountStatus === "signed-in" ? identity : null,
    );
    // Reconcile persisted drafts on the first known status too. Only an actual transition
    // from a known account invalidates other consumers, once per environment.
    if (previousRevision > 0 && draftTeamMemoryAccountRevision(environmentId) !== previousRevision)
      emitUcsdAccountChanged(environmentId);
    if (unresolved > 0)
      toastManager.add({
        type: "warning",
        title: "Some team text is still in your drafts",
        description: `Your campus account changed. In ${unresolved === 1 ? "one draft" : `${unresolved} drafts`}, team memory or a team skill was edited and Harness can’t tell where it ends, so it was left in place and marked. Delete it before sending.`,
      });
    else if (removed > 0)
      toastManager.add({
        type: "info",
        title: "Team memory and skills removed from unsent drafts",
        description: "Your campus account changed. The rest of each draft was kept.",
      });
  }, [accountStatus, environmentId, identity]);
  return { ...state, controller, canSignIn, canSignOut };
}
