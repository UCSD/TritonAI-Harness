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
import { useEffect, useState } from "react";

import { ChromeAccessSettings } from "../desktop/ChromeAccessDialog";
import { Button } from "../ui/button";
import { Switch } from "../ui/switch";
import { SettingsRow } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

export function ChromeBrowserSetting() {
  const gt = useGT();
  const searchableSetting = useSearchableSetting();
  const bridge = typeof window === "undefined" ? undefined : window.desktopBridge;
  const supported =
    bridge?.getChromeBrowserState !== undefined && bridge?.setChromeBrowserEnabled !== undefined;

  const [state, setState] = useState<DesktopChromeBrowserState | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copiedKind, setCopiedKind] = useState<"code" | "path" | null>(null);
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
        setState(next);
        setError(null);
      } catch (cause) {
        if (!active) return;
        setError(
          cause instanceof Error ? cause.message : gt("Could not check Chrome browser status."),
        );
      }
    };
    void poll();
    const timer = window.setInterval(() => void poll(), 2_000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [bridge, gt, pending, supported]);

  if (!supported || !bridge) return null;

  const updateEnabled = async (enabled: boolean) => {
    setPending(true);
    setError(null);
    setTestResult(null);
    try {
      const next = await bridge.setChromeBrowserEnabled!(enabled);
      setState(next);
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : gt("Could not update Chrome browser setting."),
      );
    }
    setPending(false);
  };

  const copyConnectionCode = async () => {
    if (!bridge.getChromeBrowserPairingDetails) return;
    setError(null);
    try {
      const details = await bridge.getChromeBrowserPairingDetails();
      if (!details) {
        setError(gt("Enable Chrome background browser before copying a connection code."));
        return;
      }
      await navigator.clipboard.writeText(details.token);
      setCopiedKind("code");
      window.setTimeout(
        () => setCopiedKind((current) => (current === "code" ? null : current)),
        2_500,
      );
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : gt("Could not copy connection code."));
    }
  };

  const copyExtensionPath = async () => {
    if (!state?.extensionPath) return;
    try {
      await navigator.clipboard.writeText(state.extensionPath);
      setCopiedKind("path");
      window.setTimeout(
        () => setCopiedKind((current) => (current === "path" ? null : current)),
        2_500,
      );
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : gt("Could not copy extension folder path."),
      );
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

  const openStoreListing = async () => {
    if (!bridge.openChromeBrowserStore) return;
    setError(null);
    try {
      const opened = await bridge.openChromeBrowserStore();
      if (!opened) {
        setError(gt("Could not open the Chrome Web Store listing."));
      }
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : gt("Could not open the Chrome Web Store listing."),
      );
    }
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
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : gt("Could not stop Chrome browser tasks."));
    }
  };

  const isStoreDistribution = state?.distribution === "store" && Boolean(state.storeUrl);

  const statusLabel = pending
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
              ? gt("Waiting for TritonAI Browser in Chrome (connects automatically)")
              : gt("Waiting for Chrome extension on port {port}", {
                  port: String(state.port ?? ""),
                })
            : gt("Bridge not running");

  return (
    <SettingsRow
      {...searchableSetting("chrome-background-browser")}
      description={gt(
        "Let agents work quietly in background tabs in your signed-in Chrome without hijacking your screen or active tab. Works across all providers.",
      )}
      control={
        <Switch
          aria-label={gt("Chrome background browser")}
          checked={state?.enabled ?? false}
          disabled={pending || state === null}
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
          {state?.connected && state.pendingAccessCount > 0 && (
            <span className="rounded bg-warning/15 px-1.5 py-0.5 text-xs text-warning-foreground">
              {gt("Pending website requests: {count}", { count: state.pendingAccessCount })}
            </span>
          )}
        </div>

        {state?.enabled && !state.connected && isStoreDistribution && (
          <p className="mt-2 text-xs text-muted-foreground">
            {state.nativeHostRegistered ? (
              <T>
                Install <strong className="text-foreground">TritonAI Browser</strong> in Chrome. It
                connects automatically once installed. No pairing code needed.
              </T>
            ) : (
              <T>
                Open the <strong className="text-foreground">TritonAI Browser</strong> extension
                popup, enter Port{" "}
                <span className="font-mono font-medium text-foreground">
                  <Var>{state.port ?? "..."}</Var>
                </span>
                , paste your connection code, and click{" "}
                <strong className="text-foreground">Connect</strong>.
              </T>
            )}
          </p>
        )}

        {state?.enabled && !state.connected && !isStoreDistribution && (
          <ol className="mt-3 list-decimal space-y-1.5 pl-4 text-xs text-muted-foreground">
            <li>
              <T>
                Open <span className="font-mono text-foreground">chrome://extensions</span> in
                Chrome and turn on <strong className="text-foreground">Developer mode</strong>.
              </T>
            </li>
            <li>
              <T>
                Click <strong className="text-foreground">Load unpacked</strong> and select the{" "}
                <strong className="text-foreground">TritonAI Browser</strong> folder.
              </T>
              {state.extensionPath && (
                <div className="mt-1 font-mono break-all text-foreground">
                  {state.extensionPath}
                </div>
              )}
            </li>
            {state.nativeHostRegistered ? (
              <li>
                <T>
                  Once loaded, <strong className="text-foreground">TritonAI Browser</strong>{" "}
                  connects automatically. Nothing to copy.
                </T>
              </li>
            ) : (
              <li>
                <T>
                  Open the <strong className="text-foreground">TritonAI Browser</strong> extension
                  popup, enter Port{" "}
                  <span className="font-mono font-medium text-foreground">
                    <Var>{state.port ?? "..."}</Var>
                  </span>
                  , paste your connection code, and click{" "}
                  <strong className="text-foreground">Connect</strong>.
                </T>
              </li>
            )}
          </ol>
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
            {isStoreDistribution && !state.connected && bridge.openChromeBrowserStore && (
              <Button size="xs" onClick={() => void openStoreListing()}>
                <ExternalLinkIcon className="mr-1.5 size-3.5" aria-hidden />
                {gt("Add TritonAI Browser to Chrome")}
              </Button>
            )}
            {!isStoreDistribution && state.extensionAvailable && (
              <Button size="xs" variant="outline" onClick={() => void revealExtension()}>
                <FolderOpenIcon className="mr-1.5 size-3.5" aria-hidden />
                {gt("Open extension folder")}
              </Button>
            )}
            {!isStoreDistribution && state.extensionPath && (
              <Button size="xs" variant="outline" onClick={() => void copyExtensionPath()}>
                <CopyIcon className="mr-1.5 size-3.5" aria-hidden />
                {copiedKind === "path" ? gt("Path copied") : gt("Copy extension path")}
              </Button>
            )}
            {state.running && !state.nativeHostRegistered && (
              <Button size="xs" variant="outline" onClick={() => void copyConnectionCode()}>
                <CopyIcon className="mr-1.5 size-3.5" aria-hidden />
                {copiedKind === "code" ? gt("Code copied") : gt("Copy connection code")}
              </Button>
            )}
            {state.running && (
              <Button size="xs" variant="outline" disabled={testing} onClick={() => void runTest()}>
                {testing ? gt("Testing…") : gt("Test connection")}
              </Button>
            )}
            {state.connected && state.activeSessionCount > 0 && (
              <Button size="xs" variant="destructive-outline" onClick={() => void stopTasks()}>
                {gt("Stop all tasks")}
              </Button>
            )}
          </div>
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
              <Button size="xs" variant="outline" onClick={() => void copyConnectionCode()}>
                <CopyIcon className="mr-1.5 size-3.5" aria-hidden />
                {copiedKind === "code" ? gt("Code copied") : gt("Copy connection code")}
              </Button>
            </div>
          </details>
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
        {(error || state?.error) && (
          <p className="mt-2 text-xs text-destructive">{error ?? state?.error}</p>
        )}
      </div>
    </SettingsRow>
  );
}
