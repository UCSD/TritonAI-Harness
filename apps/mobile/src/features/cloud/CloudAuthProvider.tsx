import { ClerkProvider, getClerkInstance, useAuth, useClerk, useUser } from "@clerk/expo";
import { tokenCache } from "@clerk/expo/token-cache";
import type { ReactNode } from "react";

import { CloudAuthContext, UNCONFIGURED_CLOUD_AUTH } from "./cloudAuth";
import {
  clerkAccountSource,
  cloudAccountService,
  deactivateCloudRelayAccount,
} from "./cloudAccountService";
import {
  resolveCloudAuthMode,
  resolveCloudPublicConfig,
  resolveRelayClerkTokenOptions,
} from "./publicConfig";
import { createDeviceUcsdAccountClient } from "./ucsdAccount";
import { ucsdAccountSource } from "./ucsdAccountClient";
import { UcsdMobileAuthProvider } from "./UcsdMobileAuthProvider";

// Build-time constants: both stay null when this build has no cloud config.
const cloudConfig = resolveCloudPublicConfig();
const mode = resolveCloudAuthMode(cloudConfig);
const publishableKey = mode === "clerk" ? cloudConfig.clerk.publishableKey : null;
const { accountServiceUrl } = cloudConfig.cloudAuth;
const ucsdClient =
  mode === "ucsd" && accountServiceUrl ? createDeviceUcsdAccountClient(accountServiceUrl) : null;

if (publishableKey) {
  // The same native singleton ClerkProvider renders with, so the service
  // observes it for the app's lifetime without a React subscription.
  cloudAccountService.attach(clerkAccountSource(getClerkInstance({ publishableKey })));
} else if (ucsdClient) {
  cloudAccountService.attach(ucsdAccountSource(ucsdClient));
  void ucsdClient.resume();
} else {
  // Without cloud config no account can ever activate, so drop anything a
  // previous build with cloud enabled left registered.
  deactivateCloudRelayAccount();
}

export function CloudAuthProvider(props: { readonly children: ReactNode }) {
  if (ucsdClient) {
    return <UcsdMobileAuthProvider account={ucsdClient}>{props.children}</UcsdMobileAuthProvider>;
  }
  if (!publishableKey) {
    return props.children;
  }

  return (
    <ClerkProvider publishableKey={publishableKey} tokenCache={tokenCache}>
      <ClerkCloudAuth>{props.children}</ClerkCloudAuth>
    </ClerkProvider>
  );
}

function ClerkCloudAuth(props: { readonly children: ReactNode }) {
  const { getToken, isLoaded, isSignedIn, userId } = useAuth({ treatPendingAsSignedOut: false });
  const { user } = useUser();
  const clerk = useClerk();

  return (
    <CloudAuthContext
      value={{
        ...UNCONFIGURED_CLOUD_AUTH,
        mode: "clerk",
        isLoaded,
        isSignedIn: isSignedIn === true,
        userId: userId ?? null,
        profile: user
          ? {
              displayName: user.fullName,
              email: user.primaryEmailAddress?.emailAddress ?? null,
            }
          : null,
        signOut: async () => {
          await clerk.signOut();
        },
        readRelayToken: () => getToken(resolveRelayClerkTokenOptions()),
      }}
    >
      {props.children}
    </CloudAuthContext>
  );
}
