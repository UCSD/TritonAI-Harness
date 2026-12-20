import { assert, it } from "@effect/vitest";
import type { DesktopChromeBrowserState } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { vi } from "vite-plus/test";

const { openExtensions, openStore, selectFolder, revealFinder, openExternal } = vi.hoisted(() => ({
  openExtensions: vi.fn(async (_platform: NodeJS.Platform) => true),
  openStore: vi.fn(async (_url: string, _platform: NodeJS.Platform) => true),
  selectFolder: vi.fn(),
  revealFinder: vi.fn(async (_path: string) => true),
  openExternal: vi.fn((_url: unknown) => Effect.succeed(true)),
}));
const showPanel = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("../../permissions/MacPermissionHelper.ts", () => ({
  MacPermissionHelper: class {
    showChromeExtension = showPanel;
    close = vi.fn();
  },
}));
vi.mock("electron", () => ({ shell: { showItemInFolder: selectFolder } }));
vi.mock("../../chromeBrowser/DesktopChromeNativeHost.ts", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../chromeBrowser/DesktopChromeNativeHost.ts")>()),
  revealChromeExtensionInFinder: revealFinder,
  tryOpenChromeExtensions: openExtensions,
  tryOpenUrlInChrome: openStore,
}));

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as DesktopChromeBridge from "../../chromeBrowser/DesktopChromeBridge.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import * as ElectronShell from "../../electron/ElectronShell.ts";
import * as DesktopAppSettings from "../../settings/DesktopAppSettings.ts";
import { openChromeBrowserSetup, revealChromeBrowserExtension } from "./chromeBrowser.ts";

const extensionPath = "/Applications/QA Harness/chrome-extension";
const services = (overrides: Partial<DesktopChromeBrowserState> = {}) =>
  Effect.provideService(DesktopChromeBridge.DesktopChromeBridge, {
    getState: (enabled: boolean) =>
      Effect.succeed({
        enabled,
        running: true,
        connected: false,
        extensionAvailable: true,
        extensionPath,
        distribution: "unpacked",
        storeUrl: null,
        ...overrides,
      }),
    getExtensionPath: Effect.succeed(overrides.extensionAvailable === false ? null : extensionPath),
  } as unknown as DesktopChromeBridge.DesktopChromeBridge["Service"]);

const openSetup = (overrides: Partial<DesktopChromeBrowserState> = {}) =>
  openChromeBrowserSetup.handler(undefined).pipe(
    services(overrides),
    Effect.provideService(DesktopEnvironment.DesktopEnvironment, {
      platform: "darwin",
      dirname: "/desktop",
      path: { join: (...parts: string[]) => parts.join("/") },
    } as unknown as DesktopEnvironment.DesktopEnvironment["Service"]),
    Effect.provideService(ElectronWindow.ElectronWindow, {
      main: Effect.succeedSome({ id: 1 }),
    } as unknown as ElectronWindow.ElectronWindow["Service"]),
    Effect.provideService(ElectronShell.ElectronShell, { ...ElectronShell.make, openExternal }),
    Effect.provide(
      DesktopAppSettings.layerTest({
        ...DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS,
        chromeBrowserEnabled: overrides.enabled ?? true,
      }),
    ),
  );

it.effect("only launches setup for an enabled, waiting bridge with an available install path", () =>
  Effect.gen(function* () {
    vi.clearAllMocks();
    assert.isFalse(yield* openSetup({ enabled: false }));
    assert.isFalse(yield* openSetup({ running: false }));
    assert.isFalse(yield* openSetup({ connected: true }));
    assert.isFalse(yield* openSetup({ extensionAvailable: false }));
    assert.isFalse(yield* openSetup({ distribution: "store" }));
    assert.deepEqual(openExtensions.mock.calls, []);
    assert.deepEqual(openStore.mock.calls, []);
    assert.isTrue(yield* openSetup());
    openExtensions.mockResolvedValueOnce(false);
    assert.isFalse(yield* openSetup());
    assert.deepEqual(openExtensions.mock.calls, [["darwin"], ["darwin"]]);
    assert.deepEqual(openExternal.mock.calls, []);
    assert.strictEqual(showPanel.mock.calls.length, 1);
    assert.deepEqual(showPanel.mock.calls[0]?.slice(0, 3), [
      "/desktop/mac-permission-preload.cjs",
      { id: 1 },
      extensionPath,
    ]);
    showPanel.mockRejectedValueOnce(new Error("helper unavailable"));
    assert.isFalse(yield* openSetup());
  }),
);

it.effect("uses only the configured Web Store URL, falling back to the default browser", () =>
  Effect.gen(function* () {
    vi.clearAllMocks();
    const storeUrl = "https://chromewebstore.google.com/detail/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const store = { distribution: "store", storeUrl, extensionAvailable: false } as const;
    assert.isTrue(yield* openSetup(store));
    assert.deepEqual(openExternal.mock.calls, []);
    openStore.mockResolvedValueOnce(false);
    assert.isTrue(yield* openSetup(store));
    assert.deepEqual(openStore.mock.calls, [
      [storeUrl, "darwin"],
      [storeUrl, "darwin"],
    ]);
    assert.deepEqual(openExternal.mock.calls, [[storeUrl]]);
    assert.deepEqual(openExtensions.mock.calls, []);
    assert.deepEqual(selectFolder.mock.calls, []);
  }),
);

it.effect("selects the desktop-provided folder itself and handles an unavailable reveal", () =>
  Effect.gen(function* () {
    vi.clearAllMocks();
    const reveal = (platform: NodeJS.Platform) =>
      revealChromeBrowserExtension.handler(undefined).pipe(
        Effect.provideService(DesktopEnvironment.DesktopEnvironment, {
          platform,
        } as DesktopEnvironment.DesktopEnvironment["Service"]),
      );
    assert.isFalse(yield* reveal("darwin").pipe(services({ extensionAvailable: false })));
    assert.isTrue(yield* reveal("darwin").pipe(services()));
    assert.deepEqual(revealFinder.mock.calls, [[extensionPath]]);
    assert.deepEqual(selectFolder.mock.calls, []);
    revealFinder.mockResolvedValueOnce(false);
    assert.isTrue(yield* reveal("darwin").pipe(services()));
    assert.deepEqual(selectFolder.mock.calls, [[extensionPath]]);
    selectFolder.mockImplementationOnce(() => {
      throw new Error("Finder unavailable");
    });
    assert.isFalse(yield* reveal("win32").pipe(services()));
    assert.strictEqual(revealFinder.mock.calls.length, 2);
  }),
);
