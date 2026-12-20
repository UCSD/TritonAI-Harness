import type { DesktopChromeAccessChange, DesktopChromeAccessState } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import "~/index.css";
import { render, stubGlobal } from "../../../test/render";
import {
  ChromeAccessDialog,
  ChromeAccessSettings,
  ChromePendingAccessBadge,
} from "./ChromeAccessDialog";

const request = {
  origin: "https://accounts.example:8443",
  taskName: "Check my reservation",
  sessionId: "task",
  requestId: "request",
  capability: "ordinary",
} as const;

function stubAccess() {
  let state: DesktopChromeAccessState | null = {
    connectionId: "profile",
    pending: [request],
    sites: [],
    once: [],
    allowAll: false,
    warning: "",
  };
  const changes: DesktopChromeAccessChange[] = [];
  let notify = () => {};
  const bridge = stubGlobal("desktopBridge", {
    onChromeAccessChanged: (listener: () => void) => {
      notify = listener;
      return () => {
        notify = () => {};
      };
    },
    getChromeAccess: async () => state,
    changeChromeAccess: async (change: DesktopChromeAccessChange) => {
      changes.push(change);
      if (state)
        state = {
          ...state,
          pending: [],
          once: change.action === "decide" && change.decision === "once" ? [request] : [],
        };
      notify();
    },
  });
  return {
    changes,
    disconnect: () => {
      state = null;
      notify();
    },
    debug: () => {
      if (state)
        state = {
          ...state,
          pending: [{ ...request, requestId: "debug", capability: "debug" }],
          once: [request],
        };
      notify();
    },
    [Symbol.dispose]: () => bridge[Symbol.dispose](),
  };
}

it("shows the exact origin and task, grants once by default and supports revocation in Settings", async () => {
  using bridge = stubAccess();
  await using screen = await render(
    <>
      <ChromeAccessDialog />
      <ChromeAccessSettings />
      <ChromePendingAccessBadge />
    </>,
  );
  await expect.element(screen.getByText("Pending website requests: 1")).toBeInTheDocument();
  await expect.element(screen.getByText(request.origin)).toBeVisible();
  await expect.element(screen.getByText(request.taskName)).toBeVisible();
  await screen.getByRole("button", { name: "Allow for this task" }).click();
  await expect.element(screen.getByText("Allow website access?")).not.toBeInTheDocument();
  await expect.element(screen.getByText("Pending website requests: 1")).not.toBeInTheDocument();
  expect(bridge.changes).toEqual([
    { connectionId: "profile", action: "decide", decision: "once", requestId: "request" },
  ]);
  await screen.getByRole("button", { name: "Ask next time" }).click();
  expect(bridge.changes[1]).toEqual({
    connectionId: "profile",
    action: "revoke",
    origin: request.origin,
    capability: "ordinary",
  });
});

it("separates debug access, clears a stale request on disconnect and never grants on dismissal", async () => {
  using bridge = stubAccess();
  await using screen = await render(<ChromeAccessDialog />);
  await expect.element(screen.getByText("Allow website access?")).toBeVisible();
  bridge.debug();
  await expect.element(screen.getByText("Allow Chrome debugging?")).toBeVisible();
  await expect.element(screen.getByText("Remember for future tasks")).not.toBeInTheDocument();
  bridge.disconnect();
  await expect.element(screen.getByText("Allow Chrome debugging?")).not.toBeInTheDocument();
  expect(bridge.changes).toEqual([]);
});

it("persists a block only when explicitly requested", async () => {
  using bridge = stubAccess();
  await using screen = await render(<ChromeAccessDialog />);
  await screen.getByRole("checkbox", { name: "Remember for future tasks" }).click();
  await screen.getByRole("button", { name: "Always block" }).click();
  expect(bridge.changes).toEqual([
    { connectionId: "profile", action: "decide", decision: "block", requestId: "request" },
  ]);
});
