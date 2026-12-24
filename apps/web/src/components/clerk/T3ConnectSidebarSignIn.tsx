import { TRITONAI_CONNECT_NAME } from "@t3tools/contracts";
import { T, Var } from "gt-react";
import { LogInIcon, RotateCwIcon } from "lucide-react";
import { lazy, Suspense } from "react";

import { useCloudAuth } from "../../cloud/cloudAuth";
import { useCloudConnectEnabled } from "../../cloud/useCloudConnectEnabled";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem } from "../ui/sidebar";
import { useT3ConnectAuthPrompt } from "./useT3ConnectAuthPrompt";

const LazyClerkSidebarAvatar = lazy(() => import("./ClerkSidebarAvatar"));

function initialsFromProfile(displayName: string, email: string): string {
  const source = displayName.trim() || email.trim();
  if (!source) return "UC";
  const parts = source.split(/[\s@._-]+/u).filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[0]![0] ?? ""}${parts[1]![0] ?? ""}`.toUpperCase();
  }
  return source.slice(0, 2).toUpperCase();
}

export function T3ConnectSidebarSignIn() {
  if (!useCloudConnectEnabled()) return null;

  return <ConfiguredT3ConnectSidebarSignIn />;
}

export function T3ConnectSidebarAvatar() {
  if (!useCloudConnectEnabled()) return null;

  return <ConfiguredT3ConnectSidebarAvatar />;
}

function ConfiguredT3ConnectSidebarAvatar() {
  const { mode, isLoaded, isSignedIn, profile, openAccountPage } = useCloudAuth();

  if (!isLoaded || !isSignedIn) return null;

  if (mode === "ucsd") {
    const label = profile?.displayName || profile?.email || TRITONAI_CONNECT_NAME;
    const initials = initialsFromProfile(profile?.displayName ?? "", profile?.email ?? "");
    return (
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type="button"
              aria-label={label}
              onClick={() => openAccountPage?.("t3-connect")}
              className="mb-1 flex size-8 items-center justify-center rounded-lg p-1 text-xs font-medium text-foreground transition-colors hover:bg-sidebar-row-hover"
            >
              <span className="flex size-7 items-center justify-center rounded-full bg-primary/15 text-2xs font-semibold text-primary">
                {initials}
              </span>
            </button>
          }
        />
        <TooltipPopup side="right">{label}</TooltipPopup>
      </Tooltip>
    );
  }

  return (
    <Suspense fallback={null}>
      <LazyClerkSidebarAvatar />
    </Suspense>
  );
}

function ConfiguredT3ConnectSidebarSignIn() {
  const { isLoaded, isSignedIn, loadFailed, retryLoad } = useCloudAuth();
  const { openAuthPrompt } = useT3ConnectAuthPrompt();

  if (loadFailed) {
    return (
      <SidebarMenu>
        <SidebarMenuItem>
          <SidebarMenuButton onClick={retryLoad}>
            <RotateCwIcon />
            <span>
              <T>
                Retry <Var>{TRITONAI_CONNECT_NAME}</Var>
              </T>
            </span>
          </SidebarMenuButton>
        </SidebarMenuItem>
      </SidebarMenu>
    );
  }
  if (!isLoaded || isSignedIn) return null;

  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <SidebarMenuButton onClick={openAuthPrompt}>
          <LogInIcon />
          <span>
            <T>
              Sign in to <Var>{TRITONAI_CONNECT_NAME}</Var>
            </T>
          </span>
        </SidebarMenuButton>
      </SidebarMenuItem>
    </SidebarMenu>
  );
}
