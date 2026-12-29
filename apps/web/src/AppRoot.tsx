import type { ReactNode } from "react";
import { RouterProvider } from "@tanstack/react-router";

import { ElectronBrowserHost } from "./browser/ElectronBrowserHost";
import { QuitHoldOverlay } from "./components/QuitHoldOverlay";
import { I18nProvider } from "./i18n/I18nProvider";
import { AppAtomRegistryProvider } from "./rpc/atomRegistry";
import type { AppRouter } from "./router";

// Keep webviews outside the router but inside its atom registry so route changes preserve them.
// Optional `wrapAuth` mounts managed auth shells inside the shared i18n and atom registry providers.
export function AppRoot({
  router,
  wrapAuth,
}: {
  readonly router: AppRouter;
  readonly wrapAuth?: (children: ReactNode) => ReactNode;
}) {
  const content = (
    <>
      <RouterProvider router={router} />
      <ElectronBrowserHost />
      <QuitHoldOverlay />
    </>
  );
  return (
    <I18nProvider>
      <AppAtomRegistryProvider>{wrapAuth ? wrapAuth(content) : content}</AppAtomRegistryProvider>
    </I18nProvider>
  );
}
