import { useAuth, useClerk } from "@clerk/react";
import { createCloudAccountService } from "@t3tools/client-runtime/relay";
import { useMessages } from "gt-react";
import { useEffect, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { isElectron } from "../env";
import { resolveClerkSignInProps } from "../components/clerk/authRedirect";
import {
  T3_CONNECT_ACCOUNT_PAGES,
  type T3ConnectAccountPageUrl,
} from "../components/clerk/T3ConnectAccountPages";
import { CloudAuthProvider, type CloudAuthContextValue } from "./cloudAuth";
import {
  activateManagedRelayAuthentication,
  cleanUpManagedRelayAccount,
  deactivateManagedRelayAuthentication,
} from "./managedRelaySession";
import { resolveRelayClerkTokenOptions } from "./publicConfig";

type ClerkInstance = ReturnType<typeof useClerk>;
type PortalTargets = Readonly<Record<string, HTMLDivElement | undefined>>;

function clerkTokenReader(clerk: ClerkInstance): () => Promise<string | null> {
  return async () =>
    clerk.session ? await clerk.session.getToken(resolveRelayClerkTokenOptions()) : null;
}

const managedRelayAccountService = createCloudAccountService<ClerkInstance>({
  deactivate: deactivateManagedRelayAuthentication,
  detach: deactivateManagedRelayAuthentication,
  cleanUp: cleanUpManagedRelayAccount,
  activate: ({ source, accountId }) =>
    activateManagedRelayAuthentication(accountId, clerkTokenReader(source)),
});

export function ManagedRelayAuthProvider({ children }: { readonly children: ReactNode }) {
  // ClerkProvider creates the Clerk instance and owns its lifetime, so the
  // account service observes it for as long as this provider is mounted.
  const clerk = useClerk();
  const { isLoaded, isSignedIn, userId, getToken } = useAuth({ treatPendingAsSignedOut: false });
  const m = useMessages();
  const [targets, setTargets] = useState<PortalTargets>({});
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- attaches the Clerk instance to the managed relay account service for the provider's lifetime
  useEffect(() => managedRelayAccountService.attach(clerk), [clerk]);

  const openAccountPage = (page: T3ConnectAccountPageUrl = "t3-connect") => {
    const setTarget = (key: string, element: HTMLDivElement | undefined) =>
      setTargets((current) => ({ ...current, [key]: element }));
    clerk.openUserProfile({
      __experimental_startPath: `/${page}`,
      customPages: T3_CONNECT_ACCOUNT_PAGES.map((entry) => ({
        label: m(entry.label),
        url: entry.url,
        mount: (element: HTMLDivElement) => setTarget(`content:${entry.url}`, element),
        unmount: () => setTarget(`content:${entry.url}`, undefined),
        mountIcon: (element: HTMLDivElement) => setTarget(`icon:${entry.url}`, element),
        unmountIcon: () => setTarget(`icon:${entry.url}`, undefined),
      })),
    });
  };

  const portals = T3_CONNECT_ACCOUNT_PAGES.flatMap((page) => {
    const content = targets[`content:${page.url}`];
    const icon = targets[`icon:${page.url}`];
    return [
      content ? createPortal(page.content, content, `content:${page.url}`) : null,
      icon ? createPortal(page.icon, icon, `icon:${page.url}`) : null,
    ];
  });

  const value: CloudAuthContextValue = {
    mode: "clerk",
    isLoaded,
    isSignedIn: Boolean(isSignedIn),
    userId: userId ?? null,
    profile: clerk.user
      ? {
          displayName: clerk.user.fullName ?? clerk.user.username ?? "",
          email: clerk.user.primaryEmailAddress?.emailAddress ?? "",
        }
      : null,
    loadFailed: clerk.status === "error",
    getRelayToken: async () => getToken(resolveRelayClerkTokenOptions()),
    openSignIn: (redirectUrl?: string) => {
      if (clerk.status === "error") {
        window.location.reload();
        return;
      }
      clerk.openSignIn(resolveClerkSignInProps(redirectUrl ?? window.location.href, isElectron));
    },
    signOut: async (options) => {
      await clerk.signOut(options);
    },
    retryLoad: () => window.location.reload(),
    openAccountPage: isSignedIn ? openAccountPage : null,
  };

  return (
    <CloudAuthProvider value={value}>
      {children}
      {portals}
    </CloudAuthProvider>
  );
}
