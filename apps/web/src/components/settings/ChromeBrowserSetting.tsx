import type { DesktopChromeBrowserState, DesktopChromeBrowserTestResult } from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import {
  CheckIcon,
  CircleAlertIcon,
  CopyIcon,
  ExternalLinkIcon,
  FolderOpenIcon,
  GlobeIcon,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { ChromeAccessSettings, ChromePendingAccessBadge } from "../desktop/ChromeAccessDialog";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

function usesStore(state: DesktopChromeBrowserState) {
  return state.distribution === "store" && Boolean(state.storeUrl);
}

export function ChromeBrowserSetting() {
  const gt = useGT();
  const statusFailure = gt("Could not check Chrome browser status.");
  const searchableSetting = useSearchableSetting();
  const bridge = typeof window === "undefined" ? undefined : window.desktopBridge;
  const supported =
    bridge?.getChromeBrowserState !== undefined && bridge?.setChromeBrowserEnabled !== undefined;

  const [state, setState] = useState<DesktopChromeBrowserState | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [pageOpened, setPageOpened] = useState<boolean | null>(null);
  const [settingUp, setSettingUp] = useState(false);
  const connectedBefore = useRef(false);
  const [copiedKind, setCopiedKind] = useState<"code" | "path" | "address" | null>(null);
  const [testResult, setTestResult] = useState<DesktopChromeBrowserTestResult | null>(null);
  const [testing, setTesting] = useState(false);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Poll live desktop Chrome extension bridge state while settings are open.
  useEffect(() => {
    if (!supported || !bridge?.getChromeBrowserState || pending) return;
    let active = true;
    const poll = async () => {
      try {
        const next = await bridge.getChromeBrowserState!();
        if (!active) return;
        if (next.connected) connectedBefore.current = true;
        setState(next);
        setStatusError(null);
      } catch (cause) {
        if (!active) return;
        setStatusError(cause instanceof Error ? cause.message : statusFailure);
      }
    };
    void poll();
    const timer = window.setInterval(() => void poll(), 2_000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [bridge, pending, statusFailure, supported]);

  if (!supported || !bridge) return null;

  const copyText = async (kind: "path" | "address" | "code") => {
    setError(null);
    try {
      const value =
        kind === "address"
          ? "chrome://extensions"
          : kind === "path"
            ? state?.extensionPath
            : (await bridge.getChromeBrowserPairingDetails?.())?.token;
      if (!value) {
        setError(gt("Enable Chrome background browser before copying a connection code."));
        return;
      }
      await navigator.clipboard.writeText(value);
      setCopiedKind(kind);
      window.setTimeout(
        () => setCopiedKind((current) => (current === kind ? null : current)),
        2_500,
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : gt("Could not copy to clipboard."));
    }
  };

  const revealExtension = async () => {
    if (!bridge.revealChromeBrowserExtension) return;
    setError(null);
    try {
      const opened = await bridge.revealChromeBrowserExtension();
      if (!opened) {
        setError(gt("Could not open the TritonAI Browser extension folder."));
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : gt("Could not open extension folder."));
    }
  };

  const startSetup = async (next: DesktopChromeBrowserState) => {
    if (!next.enabled || !next.running || next.connected) return;
    const store = usesStore(next);
    if (!store && !next.extensionAvailable) return;
    setSettingUp(true);
    setError(null);
    const opened = await bridge.openChromeBrowserSetup?.().catch(() => false);
    if (store) {
      if (!opened) setError(gt("Could not open the Chrome Web Store listing."));
    } else {
      setPageOpened(Boolean(opened));
      if (!opened) await revealExtension();
    }
    setSettingUp(false);
  };

  // Only an explicit enable or retry can open Chrome. Polling and app startup never do.
  const updateEnabled = async (enabled: boolean) => {
    setPending(true);
    setError(null);
    setTestResult(null);
    setPageOpened(null);
    try {
      const next = await bridge.setChromeBrowserEnabled!(enabled);
      setState(next);
      if (next.connected) connectedBefore.current = true;
      if (enabled && !connectedBefore.current) await startSetup(next);
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : gt("Could not update Chrome browser setting."),
      );
    }
    setPending(false);
  };

  const runTest = async () => {
    if (!bridge.testChromeBrowserConnection) return;
    setTesting(true);
    setError(null);
    try {
      setTestResult(await bridge.testChromeBrowserConnection());
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : gt("Chrome connection test failed."));
    }
    setTesting(false);
  };

  const stopTasks = async () => {
    if (!bridge.stopChromeBrowserTasks) return;
    setError(null);
    try {
      setState(await bridge.stopChromeBrowserTasks());
    } catch {
      setError(gt("Could not stop Chrome browser tasks."));
    }
  };

  const isStoreDistribution = state && usesStore(state);
  const needsSetup =
    state?.enabled && state.running && !state.connected && !state.nativeHostHeldByOtherApp;

  const statusLabel =
    pending && !settingUp
      ? gt("Updating Chrome bridge…")
      : !state
        ? gt("Checking status…")
        : !state.enabled
          ? gt("Off")
          : state.connected
            ? state.pairingMode === "automatic"
              ? gt("Connected to {browser} · automatic", { browser: state.browser ?? "Chrome" })
              : gt("Connected to {browser}", { browser: state.browser ?? "Chrome" })
            : state.running
              ? state.nativeHostRegistered
                ? gt("Waiting for TritonAI Browser")
                : gt("Waiting for Chrome extension on port {port}", {
                    port: String(state.port ?? ""),
                  })
              : gt("Bridge not running");

  return (
    <SettingsRow
      {...searchableSetting("chrome-background-browser")}
      description={gt(
        "Agents can see open tab titles and URLs. You approve site access in Harness before agents use your signed-in Chrome in background tabs.",
      )}
      control={
        <Switch
          aria-label={gt("Chrome background browser")}
          checked={state?.enabled ?? false}
          disabled={pending || settingUp || state === null}
          onCheckedChange={(enabled) => void updateEnabled(Boolean(enabled))}
        />
      }
    >
      <div className="my-3 rounded-lg border border-border/70 bg-muted/20 p-3 text-sm">
        <div className="flex flex-wrap items-center gap-2 font-medium" role="status">
          <span className="inline-flex items-center gap-2">
            {state?.connected ? (
              <CheckIcon className="size-4 shrink-0 text-success" aria-hidden />
            ) : state?.enabled ? (
              <CircleAlertIcon className="size-4 shrink-0 text-warning" aria-hidden />
            ) : (
              <GlobeIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            )}
            <span>{statusLabel}</span>
          </span>
          {state?.connected && state.activeSessionCount > 0 && (
            <span className="rounded bg-primary/10 px-1.5 py-0.5 text-xs text-primary">
              {gt("{count} active", { count: state.activeSessionCount })}
            </span>
          )}
          {state?.connected && <ChromePendingAccessBadge />}
        </div>

        {needsSetup && isStoreDistribution && (
          <p className="mt-2 text-xs text-muted-foreground">
            <T>
              In Chrome, choose <strong>Add to Chrome</strong> and confirm{" "}
              <strong>Add extension</strong>.
            </T>
          </p>
        )}

        {needsSetup &&
          !isStoreDistribution &&
          (state.extensionAvailable ? (
            <div className="mt-2 space-y-2 text-xs text-muted-foreground">
              {(pageOpened === false || !bridge.openChromeBrowserSetup) && (
                <div className="flex flex-wrap items-center gap-2">
                  <T>
                    In Chrome, open <code>chrome://extensions</code>.
                  </T>
                  <Button size="xs" variant="outline" onClick={() => void copyText("address")}>
                    <CopyIcon className="mr-1.5 size-3.5" aria-hidden />
                    {copiedKind === "address" ? gt("Copied") : gt("Copy address")}
                  </Button>
                </div>
              )}
              {pageOpened ? (
                <p>
                  <T>
                    Turn on <strong className="text-foreground">Developer mode</strong>, then drag{" "}
                    <strong className="text-foreground">chrome-extension</strong> from the Harness
                    panel onto the Extensions page.
                  </T>
                </p>
              ) : pageOpened === false || !bridge.openChromeBrowserSetup ? (
                <p>
                  <T>
                    Turn on <strong className="text-foreground">Developer mode</strong>, then drag
                    the <strong className="text-foreground">chrome-extension</strong> folder onto
                    the Extensions page. If the folder is hidden, click{" "}
                    <strong>Show extension folder</strong>.
                  </T>
                </p>
              ) : null}
            </div>
          ) : (
            <p className="mt-2 text-xs text-destructive">
              {gt("The Chrome extension folder is missing. Reinstall Harness to restore it.")}
            </p>
          ))}

        {needsSetup && (isStoreDistribution || state.extensionAvailable) && (
          <p className="mt-2 text-xs text-muted-foreground">
            {state.nativeHostRegistered ? (
              gt("Harness connects automatically after installation.")
            ) : (
              <T>
                In the TritonAI Browser popup, enter port <Var>{state.port ?? "..."}</Var>, paste
                your connection code and click <strong>Connect</strong>.
              </T>
            )}
          </p>
        )}

        {state?.enabled && state.connected && (
          <p className="mt-2 text-xs text-muted-foreground">
            <T>
              Agents use background Chrome tabs. Harness asks you before allowing access to a new
              website.
            </T>
          </p>
        )}

        {state?.connected && <ChromeAccessSettings />}

        {state?.enabled && (
          <div className="mt-3 flex flex-wrap gap-2">
            {needsSetup &&
              bridge.openChromeBrowserSetup &&
              (isStoreDistribution || (state.extensionAvailable && pageOpened !== false)) && (
                <Button
                  size="xs"
                  disabled={pending || settingUp}
                  onClick={() => void startSetup(state)}
                >
                  <ExternalLinkIcon className="mr-1.5 size-3.5" aria-hidden />
                  {isStoreDistribution
                    ? gt("Add TritonAI Browser to Chrome")
                    : gt("Set up in Chrome")}
                </Button>
              )}
            {needsSetup && !isStoreDistribution && state.extensionAvailable && (
              <Button
                size="xs"
                variant="outline"
                disabled={settingUp}
                onClick={() => void revealExtension()}
              >
                <FolderOpenIcon className="mr-1.5 size-3.5" aria-hidden />
                {gt("Show extension folder")}
              </Button>
            )}
            {state.running && !state.nativeHostRegistered && (
              <Button size="xs" variant="outline" onClick={() => void copyText("code")}>
                <CopyIcon className="mr-1.5 size-3.5" aria-hidden />
                {copiedKind === "code" ? gt("Code copied") : gt("Copy connection code")}
              </Button>
            )}
            {state.running && (
              <Button size="xs" variant="outline" disabled={testing} onClick={() => void runTest()}>
                {testing ? gt("Testing…") : gt("Test connection")}
              </Button>
            )}
            {state.connected && (state.activeSessionCount > 0 || state.cleanupPending) && (
              <Button size="xs" variant="destructive-outline" onClick={() => void stopTasks()}>
                {gt("Stop all tasks")}
              </Button>
            )}
          </div>
        )}

        {needsSetup && !isStoreDistribution && state.extensionPath && (
          <details className="mt-3 text-xs text-muted-foreground">
            <summary className="cursor-pointer select-none font-medium">
              {gt("Use Load unpacked instead")}
            </summary>
            <div className="mt-2 space-y-2">
              <T>
                In <code>chrome://extensions</code>, turn on <strong>Developer mode</strong>, click{" "}
                <strong>Load unpacked</strong> and select this folder.
              </T>
              <div className="font-mono break-all">{state.extensionPath}</div>
              <Button size="xs" variant="outline" onClick={() => void copyText("path")}>
                <CopyIcon className="mr-1.5 size-3.5" aria-hidden />
                {copiedKind === "path" ? gt("Path copied") : gt("Copy extension path")}
              </Button>
            </div>
          </details>
        )}

        {state?.enabled && state.running && state.nativeHostRegistered && (
          <details className="mt-3 text-xs text-muted-foreground">
            <summary className="cursor-pointer select-none font-medium hover:text-foreground">
              {gt("Advanced: Manual pairing")}
            </summary>
            <div className="mt-2 space-y-2 pl-2">
              <p>
                <T>
                  Automatic pairing is active. Use manual pairing on port{" "}
                  <span className="font-mono font-medium text-foreground">
                    <Var>{state.port ?? "..."}</Var>
                  </span>{" "}
                  only for sandboxed browsers (such as Flatpak or Snap Chrome) that cannot reach
                  user-level native messaging hosts.
                </T>
              </p>
              <Button size="xs" variant="outline" onClick={() => void copyText("code")}>
                <CopyIcon className="mr-1.5 size-3.5" aria-hidden />
                {copiedKind === "code" ? gt("Code copied") : gt("Copy connection code")}
              </Button>
            </div>
          </details>
        )}

        {state?.nativeHostHeldByOtherApp && !state.connected && (
          <p className="mt-2 text-xs text-warning-foreground">
            {gt(
              "Another TritonAI Harness app is using Chrome. Turn this setting off there or quit that app, and this one connects automatically.",
            )}
          </p>
        )}
        {state?.nativeHostError && (
          <p className="mt-2 text-xs text-warning-foreground">
            {gt("Automatic Chrome pairing unavailable ({reason}). Manual pairing still works.", {
              reason: state.nativeHostError,
            })}
          </p>
        )}
        {testResult && (
          <p
            className={`mt-2 text-xs ${testResult.ok ? "text-success" : "text-warning-foreground"}`}
          >
            {testResult.message}
          </p>
        )}
        {state?.cleanupPending && (
          <p role="alert" className="text-sm text-destructive">
            {gt(
              "Automation stopped. Check Chrome for tabs that could not be closed or released. Reconnect the original profile and try Stop all tasks again.",
            )}
          </p>
        )}
        {(error || statusError || state?.error) && (
          <p role="alert" className="mt-2 text-xs text-destructive">
            {error ?? statusError ?? state?.error}
          </p>
        )}
      </div>
    </SettingsRow>
  );
}
