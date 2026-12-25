import type { DesktopChromeBrowserState } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import "~/index.css";
import { act, fakeTimers, render, stubGlobal } from "../../../test/render";
import { ChromeBrowserSetting } from "./ChromeBrowserSetting";

const unpacked: DesktopChromeBrowserState = {
  enabled: true,
  running: true,
  connected: false,
  port: 43188,
  browser: null,
  profile: null,
  extensionAvailable: true,
  extensionPath: "/Users/test/long path/chrome-extension",
  distribution: "unpacked",
  storeUrl: null,
  pairingMode: null,
  nativeHostRegistered: true,
  nativeHostError: null,
  activeSessionCount: 0,
  pendingAccessCount: 0,
  error: null,
};

const setup = (next: DesktopChromeBrowserState, alreadyEnabled = false) => {
  const disabled = { ...next, enabled: false, running: false, connected: false };
  let current = alreadyEnabled ? next : disabled;
  const open = vi.fn(async () => true);
  const reveal = vi.fn(async () => true);
  const bridge = stubGlobal("desktopBridge", {
    getChromeBrowserState: async () => current,
    setChromeBrowserEnabled: async (enabled: boolean) => {
      current = enabled ? next : disabled;
      return current;
    },
    openChromeBrowserSetup: open,
    revealChromeBrowserExtension: reveal,
  });
  return { open, reveal, [Symbol.dispose]: () => bridge[Symbol.dispose]() };
};

const toggle = { name: "Chrome background browser" };

it("opens the drag helper once on enable without launching Finder or overwriting the clipboard", async () => {
  using bridge = setup(unpacked);
  using write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  await using screen = await render(<ChromeBrowserSetting />);
  const control = screen.getByRole("switch", toggle);
  await control.click();
  await expect.element(control).toBeChecked();
  await expect.element(control).toBeEnabled();
  expect(bridge.open).toHaveBeenCalledTimes(1);
  expect(write).not.toHaveBeenCalled();
  await expect.element(screen.getByText(/from the Harness panel/)).toBeVisible();
  await expect.element(screen.getByText(unpacked.extensionPath!)).not.toBeVisible();
  await control.click();
  await expect.element(control).not.toBeChecked();
  expect(bridge.open).toHaveBeenCalledTimes(1);
  expect(bridge.reveal).not.toHaveBeenCalled();
});

it("polls on the timer and keeps a copy error visible until retry", async () => {
  using _timers = fakeTimers();
  const state = { ...unpacked, nativeHostRegistered: false };
  // IPC gives each response a new identity. Bound the clones so a render loop fails quickly.
  const get = vi
    .fn(async () => state)
    .mockResolvedValueOnce({ ...state })
    .mockResolvedValueOnce({ ...state });
  using _bridge = stubGlobal("desktopBridge", {
    getChromeBrowserState: get,
    setChromeBrowserEnabled: async () => state,
    getChromeBrowserPairingDetails: async () => ({ token: "test-only", port: state.port }),
  });
  using write = vi
    .spyOn(navigator.clipboard, "writeText")
    .mockRejectedValueOnce(new Error("Clipboard unavailable"))
    .mockResolvedValue(undefined);
  await using screen = await render(<ChromeBrowserSetting />);
  const copy = screen.getByRole("button", { name: "Copy connection code" });
  await copy.click();
  await expect.element(screen.getByRole("alert")).toHaveTextContent("Clipboard unavailable");
  expect(get).toHaveBeenCalledTimes(1);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2_000);
  });
  expect(get).toHaveBeenCalledTimes(2);
  await expect.element(screen.getByRole("alert")).toHaveTextContent("Clipboard unavailable");
  await copy.click();
  await expect.element(screen.getByRole("button", { name: "Code copied" })).toBeVisible();
  await expect.element(screen.getByRole("alert")).not.toBeInTheDocument();
  expect(write).toHaveBeenCalledTimes(2);
});

it("explains that another Harness app has Chrome instead of asking for setup", async () => {
  using _bridge = setup(
    { ...unpacked, nativeHostRegistered: false, nativeHostHeldByOtherApp: true },
    true,
  );
  await using screen = await render(<ChromeBrowserSetting />);
  await expect
    .element(screen.getByText(/Another TritonAI Harness app is using Chrome/))
    .toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Set up in Chrome" }))
    .not.toBeInTheDocument();
});

it("opens only the listing on Store builds and lets the user reopen it", async () => {
  using bridge = setup({
    ...unpacked,
    distribution: "store",
    storeUrl:
      "https://chromewebstore.google.com/detail/tritonai-browser/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  });
  await using screen = await render(<ChromeBrowserSetting />);
  await screen.getByRole("switch", toggle).click();
  await expect.poll(() => bridge.open.mock.calls.length).toBe(1);
  await screen.getByRole("button", { name: "Add TritonAI Browser to Chrome" }).click();
  expect(bridge.open).toHaveBeenCalledTimes(2);
  expect(bridge.reveal).not.toHaveBeenCalled();
  await expect.element(screen.getByText("Developer mode")).not.toBeInTheDocument();
});

it("does not steal focus when returning to Settings and keeps setup available after a denied launch", async () => {
  using bridge = setup(unpacked, true);
  bridge.open.mockResolvedValue(false);
  await using screen = await render(<ChromeBrowserSetting />);
  await expect.element(screen.getByRole("switch", toggle)).toBeChecked();
  expect(bridge.open).not.toHaveBeenCalled();
  expect(bridge.reveal).not.toHaveBeenCalled();
  const manual = screen.getByText("Use Load unpacked instead");
  await manual.click();
  await expect.element(screen.getByText("Developer mode", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("Load unpacked", { exact: true })).toBeVisible();
  await manual.click();
  await screen.getByRole("button", { name: "Set up in Chrome" }).click();
  using write = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  await screen.getByRole("button", { name: "Copy address" }).click();
  expect(write).toHaveBeenCalledWith("chrome://extensions");
  await expect.element(screen.getByText(/If the folder is hidden/)).toBeVisible();
  await expect.element(screen.getByText(/from the Harness panel/)).not.toBeInTheDocument();
  expect(bridge.reveal).toHaveBeenCalledTimes(1);
});

it.each([
  ["already connected", { ...unpacked, connected: true, browser: "Chrome" }],
  ["bridge failed", { ...unpacked, running: false }],
  ["missing folder", { ...unpacked, extensionAvailable: false, extensionPath: null }],
] as const)("skips installation when %s", async (_reason, state) => {
  using bridge = setup(state);
  await using screen = await render(<ChromeBrowserSetting />);
  const control = screen.getByRole("switch", toggle);
  await control.click();
  await expect.element(control).toBeChecked();
  await expect.element(control).toBeEnabled();
  expect(bridge.open).not.toHaveBeenCalled();
  expect(bridge.reveal).not.toHaveBeenCalled();
});

it("shows incomplete tab cleanup after automation has stopped", async () => {
  using _bridge = setup({ ...unpacked, connected: true, cleanupPending: true }, true);
  await using screen = await render(<ChromeBrowserSetting />);
  await expect
    .element(screen.getByRole("alert"))
    .toHaveTextContent(
      "Automation stopped. Check Chrome for tabs that could not be closed or released. Reconnect the original profile and try Stop all tasks again.",
    );
  await expect.element(screen.getByRole("button", { name: "Stop all tasks" })).toBeVisible();
});
