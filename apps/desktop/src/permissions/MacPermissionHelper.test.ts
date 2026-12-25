import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { MacPermissionHelper } from "./MacPermissionHelper.ts";
import type { SettingsWindow } from "./MacSettingsWindow.ts";

const mocks = vi.hoisted(() => ({
  granted: false,
  createFromPath: vi.fn(),
  startDrag: vi.fn(),
  showItemInFolder: vi.fn(),
  send: vi.fn(),
  loadURL: vi.fn(),
  stopTracking: vi.fn(),
  trackingFailed: undefined as (() => void) | undefined,
  settingsChanged: undefined as ((state: SettingsWindow) => void) | undefined,
}));
const windows = vi.hoisted(
  () =>
    [] as Array<{
      destroyed: boolean;
      webContents: { mainFrame: object };
      setBounds: ReturnType<typeof vi.fn>;
      hide: ReturnType<typeof vi.fn>;
      showInactive: ReturnType<typeof vi.fn>;
    }>,
);
vi.mock("electron", async () => {
  const { EventEmitter } = await import("node:events");
  class MockWindow extends EventEmitter {
    destroyed = false;
    webContents = Object.assign(new EventEmitter(), {
      mainFrame: {},
      startDrag: mocks.startDrag,
      send: mocks.send,
      setWindowOpenHandler: vi.fn(),
    });
    constructor(_options: unknown) {
      super();
      windows.push(this);
    }
    isDestroyed() {
      return this.destroyed;
    }
    destroy() {
      this.destroyed = true;
      this.emit("closed");
    }
    close() {
      this.destroy();
    }
    loadURL = mocks.loadURL;
    showInactive = vi.fn();
    hide = vi.fn();
    setBounds = vi.fn();
    isVisible = () => false;
    isFocused = () => false;
    show = vi.fn();
    focus = vi.fn();
    getBounds = () => ({ x: 0, y: 0, width: 800, height: 600 });
  }
  return {
    app: {
      getPath: () => "/Applications/T3 Code (Nightly).app/Contents/MacOS/T3 Code",
      getFileIcon: async () => ({ toDataURL: () => "data:image/png;base64,abc" }),
    },
    nativeImage: { createFromPath: mocks.createFromPath },
    BrowserWindow: class extends MockWindow {},
    ipcMain: new EventEmitter(),
    screen: {
      getDisplayMatching: () => ({ workArea: { x: 0, y: 0, width: 1200, height: 900 } }),
      getCursorScreenPoint: () => ({ x: 10, y: 10 }),
      getDisplayNearestPoint: () => ({ workArea: { x: -1200, y: 0, width: 1200, height: 900 } }),
    },
    systemPreferences: {
      getMediaAccessStatus: () => (mocks.granted ? "granted" : "denied"),
      isTrustedAccessibilityClient: () => mocks.granted,
    },
    shell: { showItemInFolder: mocks.showItemInFolder },
  };
});
vi.mock("./MacSettingsWindow.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./MacSettingsWindow.ts")>();
  return {
    ...actual,
    watchMacSettingsWindow: (
      onChange: (state: SettingsWindow) => void,
      onUnavailable: () => void,
    ) => {
      mocks.settingsChanged = onChange;
      mocks.trackingFailed = onUnavailable;
      return mocks.stopTracking;
    },
  };
});
let helper: MacPermissionHelper;
beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  mocks.granted = false;
  const icon = { toDataURL: () => "data:image/png;base64,abc" };
  mocks.createFromPath.mockReturnValue({ isEmpty: () => false, resize: () => icon });
  mocks.loadURL.mockResolvedValue(undefined);
  windows.length = 0;
  helper = new MacPermissionHelper();
});
afterEach(() => {
  helper.close();
  vi.useRealTimers();
});
const iconPaths = ["/bundle/prod-resources/icon.png"];
const open = () =>
  helper.show("accessibility", "/bundle/mac-permission-preload.cjs", null, iconPaths);
it("does not reopen a superseded helper when its initial probe completes", async () => {
  const pending = Promise.withResolvers<boolean>();
  const first = helper.show(
    "full-disk-access",
    "/bundle/mac-permission-preload.cjs",
    null,
    iconPaths,
    () => pending.promise,
  );
  await open();
  pending.resolve(false);
  await first;
  expect(windows).toHaveLength(1);
  expect(windows[0]!.destroyed).toBe(false);
});

it("keeps the Chrome drop target below the toolbar, trusts only its own frame, and closes on pairing", async () => {
  const electron = await import("electron");
  const owner = Object.assign(new (await import("node:events")).EventEmitter(), {
    isDestroyed: () => false,
  });
  let done = false;
  await helper.showChromeExtension(
    "/bundle/mac-permission-preload.cjs",
    owner as unknown as import("electron").BrowserWindow,
    "/qa/chrome-extension",
    async () => done,
  );
  const panel = windows[0]!;
  const html = decodeURIComponent(mocks.loadURL.mock.calls[0]![0]);
  expect(html).toContain("Turn on Developer mode");
  expect(html).not.toContain("/qa/");
  const bounds = { x: 10, y: 20, width: 1000, height: 740, frontmost: true };
  mocks.settingsChanged!(bounds);
  expect(panel.setBounds).toHaveBeenCalledWith({ x: 290, y: 596, width: 440, height: 144 }, false);
  expect(panel.showInactive).toHaveBeenCalledOnce();
  const sender = panel.webContents;
  const { MAC_PERMISSION_HELPER_CHANNEL } = await import("../ipc/channels.ts");
  const send = (event: unknown) =>
    electron.ipcMain.emit(MAC_PERMISSION_HELPER_CHANNEL, event, "drag");
  send({ sender, senderFrame: {} });
  send({ sender: {}, senderFrame: sender.mainFrame });
  expect(mocks.startDrag).not.toHaveBeenCalled();
  send({ sender, senderFrame: sender.mainFrame });
  expect(mocks.startDrag).toHaveBeenCalledWith({
    file: "/qa/chrome-extension",
    icon: expect.objectContaining({ toDataURL: expect.any(Function) }),
  });
  mocks.settingsChanged!({ ...bounds, frontmost: false });
  expect(panel.hide).toHaveBeenCalledOnce();
  done = true;
  await vi.advanceTimersByTimeAsync(1_000);
  expect(panel.destroyed).toBe(true);
  expect(mocks.stopTracking).toHaveBeenCalledOnce();
  send({ sender, senderFrame: sender.mainFrame });
  expect(mocks.startDrag).toHaveBeenCalledOnce();
});
