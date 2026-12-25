import type { DesktopChromeAccessChange, DesktopChromeAccessState } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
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

function stubAccess(failSave = false) {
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
      if (failSave) throw new Error("Cannot save");
    },
  });
  return {
    changes,
    disconnect: () => {
      state = null;
      notify();
    },
    debug: (canRemember?: boolean) => {
      if (state)
        state = {
          ...state,
          pending: [
            {
              ...request,
              requestId: "debug",
              capability: "debug",
              ...(canRemember === undefined ? {} : { canRemember }),
            },
          ],
          allowAll: canRemember !== undefined,
          sites: [{ origin: request.origin, ordinary: "ask", debug: "ask" }],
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
  const dialog = page.getByRole("dialog", { name: "Allow website access?" });
  await expect.element(dialog.getByText(request.origin)).toBeVisible();
  await expect.element(dialog.getByText(request.taskName)).toBeVisible();
  await dialog.getByRole("button", { name: "Allow for this task" }).click();
  await expect.element(dialog).not.toBeInTheDocument();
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

it("removes a saved site that only asks, unless every website is allowed", async () => {
  using bridge = stubAccess();
  await using screen = await render(<ChromeAccessSettings />);
  bridge.debug(true);
  await expect.element(screen.getByText("Asks before browsing")).toBeVisible();
  const remove = screen.getByRole("button", { name: "Remove from list" });
  await expect.element(remove).not.toBeInTheDocument();
  bridge.debug();
  await remove.click();
  expect(bridge.changes).toEqual([
    { connectionId: "profile", action: "forget", origin: request.origin },
  ]);
});

it("separates debug access, clears a stale request on disconnect and never grants on dismissal", async () => {
  using bridge = stubAccess();
  await using _screen = await render(<ChromeAccessDialog />);
  await expect.element(page.getByRole("dialog", { name: "Allow website access?" })).toBeVisible();
  bridge.debug();
  const debug = page.getByRole("dialog", { name: "Allow Chrome debugging?" });
  await expect.element(debug).toBeVisible();
  await expect.element(debug.getByText("Remember for future tasks")).not.toBeInTheDocument();
  bridge.disconnect();
  await expect.element(debug).not.toBeInTheDocument();
  expect(bridge.changes).toEqual([]);
});

it("persists a block only when explicitly requested", async () => {
  using bridge = stubAccess();
  await using _screen = await render(<ChromeAccessDialog />);
  const dialog = page.getByRole("dialog", { name: "Allow website access?" });
  await dialog.getByRole("checkbox", { name: "Remember for future tasks" }).click();
  await dialog.getByRole("button", { name: "Always block" }).click();
  expect(bridge.changes).toEqual([
    { connectionId: "profile", action: "decide", decision: "block", requestId: "request" },
  ]);
});

it("keeps a failed block visible after the final request disappears", async () => {
  using bridge = stubAccess(true);
  await using _screen = await render(<ChromeAccessDialog />);
  const dialog = page.getByRole("dialog", { name: "Allow website access?" });
  await dialog.getByRole("checkbox").click();
  await dialog.getByRole("button", { name: "Always block" }).click();
  await expect
    .element(page.getByRole("alert"))
    .toHaveTextContent(
      "Could not update website access. Check the Chrome connection and try again.",
    );
  await page.getByRole("button", { name: "Close" }).click();
  await expect.element(page.getByRole("dialog")).not.toBeInTheDocument();
  expect(bridge.changes).toHaveLength(1);
});

it.each([true, false])(
  "uses the extension’s debug eligibility under allow-all (%s)",
  async (eligible) => {
    using bridge = stubAccess();
    await using _screen = await render(<ChromeAccessDialog />);
    await expect.element(page.getByRole("dialog", { name: "Allow website access?" })).toBeVisible();
    bridge.debug(eligible);
    const dialog = page.getByRole("dialog", { name: "Allow Chrome debugging?" });
    await expect.element(dialog).toBeVisible();
    if (eligible) {
      await dialog.getByRole("checkbox").click();
      await dialog.getByRole("button", { name: "Always allow" }).click();
      expect(bridge.changes).toEqual([
        { action: "decide", connectionId: "profile", requestId: "debug", decision: "always" },
      ]);
    } else {
      await expect.element(dialog.getByRole("checkbox")).not.toBeInTheDocument();
    }
  },
);
