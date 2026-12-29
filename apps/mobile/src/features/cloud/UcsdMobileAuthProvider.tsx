import { type ReactNode, useEffect, useSyncExternalStore } from "react";
import { AppState } from "react-native";

import { CloudAuthContext } from "./cloudAuth";
import type { UcsdAccountClient } from "./ucsdAccountClient";

export function UcsdMobileAuthProvider(props: {
  readonly account: UcsdAccountClient;
  readonly children: ReactNode;
}) {
  const { account } = props;
  const state = useSyncExternalStore(account.subscribe, account.getSnapshot);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- timers stop while the app is suspended, so returning to it checks a pending sign-in and renews an aging one
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (next) => {
      if (next === "active") void account.resume();
    });
    return () => subscription.remove();
  }, [account]);

  return (
    <CloudAuthContext
      value={{
        mode: "ucsd",
        isLoaded: state.status !== "loading",
        isSignedIn: state.relaySubject !== null,
        userId: state.relaySubject,
        profile: state.profile,
        isSigningIn: state.status === "starting" || state.status === "pending",
        pendingUserCode: state.userCode,
        error: state.error,
        signIn: account.signIn,
        cancelSignIn: account.cancelSignIn,
        reopenBrowser: account.reopenBrowser,
        signOut: account.signOut,
        readRelayToken: account.readRelayToken,
      }}
    >
      {props.children}
    </CloudAuthContext>
  );
}
