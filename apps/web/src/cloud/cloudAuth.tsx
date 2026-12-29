import { createContext, useContext, type ReactNode } from "react";

import type { T3ConnectAccountPageUrl } from "../components/clerk/T3ConnectAccountPages";
import type { CloudAuthMode } from "./publicConfig";

export interface CloudAuthProfile {
  readonly displayName: string;
  readonly email: string;
}

export interface CloudAuthContextValue {
  readonly mode: CloudAuthMode | null;
  readonly isLoaded: boolean;
  readonly isSignedIn: boolean;
  readonly userId: string | null;
  readonly profile: CloudAuthProfile | null;
  readonly loadFailed: boolean;
  readonly getRelayToken: () => Promise<string | null>;
  readonly openSignIn: (redirectUrl?: string) => void;
  readonly signOut: (options?: { readonly redirectUrl?: string }) => Promise<void>;
  readonly retryLoad: () => void;
  readonly openAccountPage: ((page?: T3ConnectAccountPageUrl) => void) | null;
}

const UNCONFIGURED_CLOUD_AUTH: CloudAuthContextValue = {
  mode: null,
  isLoaded: true,
  isSignedIn: false,
  userId: null,
  profile: null,
  loadFailed: false,
  getRelayToken: async () => null,
  openSignIn: () => undefined,
  signOut: async () => undefined,
  retryLoad: () => window.location.reload(),
  openAccountPage: null,
};

export const CloudAuthContext = createContext<CloudAuthContextValue | null>(null);

export function CloudAuthProvider({
  value,
  children,
}: {
  readonly value: CloudAuthContextValue;
  readonly children: ReactNode;
}) {
  return <CloudAuthContext.Provider value={value}>{children}</CloudAuthContext.Provider>;
}

export function useCloudAuth(): CloudAuthContextValue {
  return useContext(CloudAuthContext) ?? UNCONFIGURED_CLOUD_AUTH;
}
