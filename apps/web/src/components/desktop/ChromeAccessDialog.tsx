import type { DesktopChromeAccessChange, DesktopChromeAccessState } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { useRef, useState, useSyncExternalStore } from "react";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Switch } from "../ui/switch";

let current: DesktopChromeAccessState | null = null;
let generation = 0;
const listeners = new Set<() => void>();
let unsubscribe: (() => void) | undefined;

async function refresh() {
  const id = ++generation;
  const next = await window.desktopBridge?.getChromeAccess?.().catch(() => null);
  if (id !== generation) return;
  current = next ?? null;
  for (const notify of listeners) notify();
}

function subscribe(notify: () => void) {
  listeners.add(notify);
  if (listeners.size === 1) {
    unsubscribe = window.desktopBridge?.onChromeAccessChanged?.(() => void refresh());
    void refresh();
  }
  return () => {
    listeners.delete(notify);
    if (listeners.size === 0) {
      unsubscribe?.();
      unsubscribe = undefined;
      generation++;
      current = null;
    }
  };
}

export function ChromePendingAccessBadge() {
  const gt = useGT();
  const count = useSyncExternalStore(
    subscribe,
    () => current?.pending.length ?? 0,
    () => 0,
  );
  return count > 0 ? (
    <span className="rounded bg-warning/15 px-1.5 py-0.5 text-xs text-warning-foreground">
      {gt("Pending website requests: {count}", { count })}
    </span>
  ) : null;
}

function useChromeAccess() {
  const state = useSyncExternalStore(
    subscribe,
    () => current,
    () => null,
  );
  const gt = useGT();
  const sending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<DesktopChromeAccessChange | null>(null);
  const send = async (change: DesktopChromeAccessChange) => {
    const bridge = window.desktopBridge;
    if (sending.current || !bridge?.changeChromeAccess) return;
    sending.current = true;
    setBusy(true);
    setFailed(null);
    try {
      await bridge.changeChromeAccess(change);
    } catch {
      setFailed(change);
    }
    await refresh();
    sending.current = false;
    setBusy(false);
  };
  const error = failed ? (
    <p role="alert" className="text-sm text-destructive">
      {gt("Could not update website access. Check the Chrome connection and try again.")}
    </p>
  ) : null;
  return { state, send, busy, error, failed, clearError: () => setFailed(null) };
}

export function ChromeAccessDialog() {
  const gt = useGT();
  const access = useChromeAccess();
  const { state, failed, error, clearError } = access;
  const request = state?.pending[0];
  // A restrictive decision can remove the request before Chrome reports a
  // storage failure. Do not attach that failure to a different site's prompt.
  if (failed?.action === "decide" && failed.requestId !== request?.requestId) {
    return (
      <Dialog
        open
        onOpenChange={(open) => {
          if (!open) clearError();
        }}
      >
        <DialogPopup className="max-w-md" showCloseButton={false}>
          <DialogHeader>
            <DialogTitle>{gt("Chrome background browser")}</DialogTitle>
          </DialogHeader>
          <DialogPanel>
            {error}
            {state?.warning && <p className="mt-2 text-sm">{state.warning}</p>}
          </DialogPanel>
          <DialogFooter>
            <Button onClick={clearError}>{gt("Close")}</Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    );
  }
  if (!state || !request) return null;
  return <ChromeRequest key={request.requestId} request={request} state={state} access={access} />;
}

function ChromeRequest({
  request,
  state,
  access,
}: {
  access: ReturnType<typeof useChromeAccess>;
  request: DesktopChromeAccessState["pending"][number];
  state: DesktopChromeAccessState;
}) {
  const gt = useGT();
  const { send, busy, error } = access;
  const [remember, setRemember] = useState(false);
  const deny = useRef<HTMLButtonElement>(null);
  const debug = request.capability === "debug";
  const saved = state.sites.find((site) => site.origin === request.origin);
  // Older extensions collapse absent and explicitly revoked browsing into "ask".
  const canRemember =
    !debug || (request.canRemember ?? (saved?.ordinary === "allow" || (!saved && state.allowAll)));
  const decide = (allow: boolean, persist = false) => {
    void send({
      action: "decide",
      connectionId: state.connectionId,
      requestId: request.requestId,
      decision: allow ? (persist ? "always" : "once") : persist ? "block" : "deny",
    });
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) decide(false);
      }}
    >
      <DialogPopup className="max-w-md" initialFocus={deny} showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>
            {debug ? gt("Allow Chrome debugging?") : gt("Allow website access?")}
          </DialogTitle>
          <DialogDescription>
            {debug
              ? gt(
                  "Debugging can expose sensitive activity, including other pages sharing this browser process.",
                )
              : gt(
                  "This task can read and interact with the site using your signed-in Chrome account.",
                )}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel scrollFade={false}>
          <div className="space-y-3">
            <div className="rounded-lg border bg-muted/30 px-3 py-2.5">
              <div
                dir="ltr"
                className="select-text font-mono text-sm font-semibold [overflow-wrap:anywhere]"
              >
                {request.origin}
              </div>
              <bdi className="mt-1 block text-sm text-muted-foreground [overflow-wrap:anywhere]">
                {request.taskName}
              </bdi>
            </div>
            {canRemember && (
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={remember}
                  disabled={busy}
                  onChange={(event) => setRemember(event.target.checked)}
                />
                {gt("Remember for future tasks")}
              </label>
            )}
            {error}
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button
            ref={deny}
            variant="outline"
            disabled={busy}
            onClick={(event) => {
              if (event.detail <= 1) decide(false, remember && canRemember);
            }}
          >
            {remember && canRemember ? gt("Always block") : gt("Deny")}
          </Button>
          <Button
            disabled={busy}
            onClick={(event) => {
              if (event.detail <= 1) decide(true, remember && canRemember);
            }}
          >
            {remember && canRemember ? gt("Always allow") : gt("Allow for this task")}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

export function ChromeAccessSettings() {
  const gt = useGT();
  const { state, send, busy, error } = useChromeAccess();
  if (!state) return null;
  const { connectionId } = state;
  const grants = new Map<
    string,
    { origin: string; capability: "ordinary" | "debug"; label: string }
  >();
  for (const grant of state.once) {
    grants.set(grant.origin + grant.capability, { ...grant, label: gt("Active tasks") });
  }
  for (const site of state.sites) {
    for (const capability of ["ordinary", "debug"] as const) {
      const decision = site[capability];
      if (decision === "ask") continue;
      grants.set(site.origin + capability, {
        origin: site.origin,
        capability,
        label: decision === "block" ? gt("Blocked") : gt("Always allowed"),
      });
    }
  }
  // Revoking keeps an "ask" entry, which counts towards Chrome's limit of 500 saved sites.
  const askFirst = state.sites.filter((site) => site.ordinary === "ask" && site.debug === "ask");
  return (
    <div className="mt-3 space-y-2 border-t pt-3">
      <label className="flex items-center justify-between gap-3 font-medium">
        {gt("Allow browsing on all websites")}
        <Switch
          checked={state.allowAll}
          disabled={busy}
          onCheckedChange={(enabled) => {
            void send({ action: "allowAll", connectionId, enabled });
          }}
        />
      </label>
      <p className="text-xs text-muted-foreground">
        {gt("Blocks and revoked sites still apply. Debugging always requires separate permission.")}
      </p>
      {state.warning && <p role="alert">{state.warning}</p>}
      {Array.from(grants, ([key, grant]) => (
        <div key={key} className="flex items-center justify-between gap-2 border-t py-2">
          <div className="min-w-0">
            <div dir="ltr" className="select-text font-mono text-xs [overflow-wrap:anywhere]">
              {grant.origin}
            </div>
            <div className="text-xs text-muted-foreground">
              {grant.capability === "debug" ? gt("Debugging") : gt("Browsing")} · {grant.label}
            </div>
          </div>
          <Button
            size="xs"
            variant="outline"
            disabled={busy}
            onClick={() =>
              void send({
                connectionId,
                action: "revoke",
                origin: grant.origin,
                capability: grant.capability,
              })
            }
          >
            {gt("Ask next time")}
          </Button>
        </div>
      ))}
      {askFirst.map(({ origin }) => (
        <div key={origin} className="flex items-center justify-between gap-2 border-t py-2">
          <div className="min-w-0">
            <div dir="ltr" className="select-text font-mono text-xs [overflow-wrap:anywhere]">
              {origin}
            </div>
            <div className="text-xs text-muted-foreground">{gt("Asks before browsing")}</div>
          </div>
          {!state.allowAll && (
            <Button
              size="xs"
              variant="outline"
              disabled={busy}
              onClick={() => void send({ connectionId, action: "forget", origin })}
            >
              {gt("Remove from list")}
            </Button>
          )}
        </div>
      ))}
      {error}
    </div>
  );
}
