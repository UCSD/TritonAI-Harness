import { createContext, use } from "react";

import type { CloudAuthMode } from "./publicConfig";

export interface CloudAuth {
  /** The provider this build signs in with, or null without cloud config. */
  readonly mode: CloudAuthMode | null;
  readonly isLoaded: boolean;
  /** The relay knows this account. A UCSD account it has refused keeps its `profile` only. */
  readonly isSignedIn: boolean;
  readonly userId: string | null;
  readonly profile: { readonly displayName: string | null; readonly email: string | null } | null;
  readonly isSigningIn: boolean;
  /** The code the UC San Diego sign-in page asks the user to compare. */
  readonly pendingUserCode: string | null;
  readonly error: string | null;
  /** Clerk signs in through its own native view, so these three do nothing there. */
  readonly signIn: () => Promise<void>;
  readonly cancelSignIn: () => Promise<void>;
  readonly reopenBrowser: () => Promise<void>;
  readonly signOut: () => Promise<void>;
  /** Null when signed out; rejects when a signed-in account cannot get a token right now. */
  readonly readRelayToken: () => Promise<string | null>;
}

const inert = async () => {};

export const UNCONFIGURED_CLOUD_AUTH: CloudAuth = {
  mode: null,
  isLoaded: true,
  isSignedIn: false,
  userId: null,
  profile: null,
  isSigningIn: false,
  pendingUserCode: null,
  error: null,
  signIn: inert,
  cancelSignIn: inert,
  reopenBrowser: inert,
  signOut: inert,
  readRelayToken: async () => null,
};

export const CloudAuthContext = createContext<CloudAuth>(UNCONFIGURED_CLOUD_AUTH);

/** The signed-in Connect account, whichever provider this build uses. */
export function useCloudAuth(): CloudAuth {
  return use(CloudAuthContext);
}
