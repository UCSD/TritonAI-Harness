import React from "react";
import ReactDOM from "react-dom/client";

import "@fontsource-variable/inter";
import "./index.css";

import { trackKeyboardLayout } from "./keyboardLayout";
import { hasCloudPublicConfig, resolveCloudPublicConfig } from "./cloud/publicConfig";
import { isElectron } from "./env";
import { startAppServices } from "./appInit";
import { AppRoot } from "./AppRoot";
import { whenLocaleReady } from "./i18n/runtime";
import { chunkLoadState } from "./lib/chunkReloadGuard";

const stopTrackingKeyboardLayout = trackKeyboardLayout();
import.meta.hot?.dispose(stopTrackingKeyboardLayout);

const router = startAppServices();

const cloudConfig = resolveCloudPublicConfig();
const cloudEnabled = hasCloudPublicConfig();
const clerkPublishableKey = cloudConfig.clerkPublishableKey;

// Split by runtime and auth provider to keep Clerk out of UCSD and local builds.
const managedAuthShellModule = !cloudEnabled
  ? null
  : cloudConfig.authMode === "ucsd"
    ? import("./components/ucsd/UcsdManagedAuthShell").then((module) => ({
        kind: "ucsd" as const,
        Component: module.default,
      }))
    : clerkPublishableKey
      ? (isElectron
          ? import("./components/clerk/ElectronManagedAuthShell")
          : import("./components/clerk/BrowserManagedAuthShell")
        ).then((module) => ({
          kind: "clerk" as const,
          Component: module.default,
        }))
      : null;

export const startup = Promise.all([
  managedAuthShellModule,
  // Chained so settings have usually hydrated; English resolves without a chunk load.
  router.load().then(whenLocaleReady),
])
  .then(([managedAuthShell]) => {
    // Route chunk failures resolve router.load() and surface later through the error boundary.
    if (chunkLoadState.reloadScheduled) return;
    ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
      <React.StrictMode>
        <AppRoot
          router={router}
          {...(managedAuthShell?.kind === "ucsd"
            ? {
                wrapAuth: (children) => (
                  <managedAuthShell.Component>{children}</managedAuthShell.Component>
                ),
              }
            : managedAuthShell?.kind === "clerk" && clerkPublishableKey
              ? {
                  wrapAuth: (children) => (
                    <managedAuthShell.Component publishableKey={clerkPublishableKey}>
                      {children}
                    </managedAuthShell.Component>
                  ),
                }
              : {})}
        />
      </React.StrictMode>,
    );
  })
  .catch((error: unknown) => {
    if (chunkLoadState.reloadScheduled) return;
    throw error;
  });
