import {
  DesktopChromeAccessStateSchema,
  DesktopChromeAccessChangeSchema,
  DesktopChromeBrowserPairingDetailsSchema,
  DesktopChromeBrowserStateSchema,
  DesktopChromeBrowserTestResultSchema,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Electron from "electron";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as DesktopEnvironment from "../../app/DesktopEnvironment.ts";
import * as DesktopChromeBridge from "../../chromeBrowser/DesktopChromeBridge.ts";
import {
  revealChromeExtensionInFinder,
  tryOpenChromeExtensions,
  tryOpenUrlInChrome,
} from "../../chromeBrowser/DesktopChromeNativeHost.ts";
import * as ElectronWindow from "../../electron/ElectronWindow.ts";
import * as ElectronShell from "../../electron/ElectronShell.ts";
import { MacPermissionHelper } from "../../permissions/MacPermissionHelper.ts";
import * as DesktopAppSettings from "../../settings/DesktopAppSettings.ts";
import * as IpcChannels from "../channels.ts";
import { makeIpcMethod } from "../DesktopIpc.ts";

const chromeSetup = new MacPermissionHelper();

export const installChromeAccessForwarding = Effect.gen(function* () {
  const bridge = yield* DesktopChromeBridge.DesktopChromeBridge;
  const windows = yield* ElectronWindow.ElectronWindow;
  const runFork = Effect.runForkWith(yield* Effect.context<never>());
  const unsubscribe = bridge.onAccessChanged(() => {
    runFork(windows.sendAll(IpcChannels.CHROME_ACCESS_CHANGED_CHANNEL));
  });
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      unsubscribe();
      chromeSetup.close();
    }),
  );
});

export const getChromeAccess = makeIpcMethod({
  channel: IpcChannels.GET_CHROME_ACCESS_CHANNEL,
  payload: Schema.Void,
  result: Schema.NullOr(DesktopChromeAccessStateSchema),
  handler: Effect.fn("desktop.ipc.chromeBrowser.getAccess")(function* () {
    const bridge = yield* DesktopChromeBridge.DesktopChromeBridge;
    return yield* bridge.getAccess;
  }),
});

export const changeChromeAccess = makeIpcMethod({
  channel: IpcChannels.CHANGE_CHROME_ACCESS_CHANNEL,
  payload: DesktopChromeAccessChangeSchema,
  result: Schema.Void,
  handler: Effect.fn("desktop.ipc.chromeBrowser.changeAccess")(function* (change) {
    const bridge = yield* DesktopChromeBridge.DesktopChromeBridge;
    yield* bridge.changeAccess(change);
  }),
});

const readChromeBrowserState = Effect.gen(function* () {
  const appSettings = yield* DesktopAppSettings.DesktopAppSettings;
  const chromeBridge = yield* DesktopChromeBridge.DesktopChromeBridge;
  const settings = yield* appSettings.get;
  return yield* chromeBridge.getState(settings.chromeBrowserEnabled);
});

export const getChromeBrowserState = makeIpcMethod({
  channel: IpcChannels.GET_CHROME_BROWSER_STATE_CHANNEL,
  payload: Schema.Void,
  result: DesktopChromeBrowserStateSchema,
  handler: Effect.fn("desktop.ipc.chromeBrowser.getState")(function* () {
    return yield* readChromeBrowserState;
  }),
});

export const setChromeBrowserEnabled = makeIpcMethod({
  channel: IpcChannels.SET_CHROME_BROWSER_ENABLED_CHANNEL,
  payload: Schema.Boolean,
  result: DesktopChromeBrowserStateSchema,
  handler: Effect.fn("desktop.ipc.chromeBrowser.setEnabled")(function* (enabled) {
    const appSettings = yield* DesktopAppSettings.DesktopAppSettings;
    const chromeBridge = yield* DesktopChromeBridge.DesktopChromeBridge;
    yield* appSettings.setChromeBrowserEnabled(enabled);
    if (enabled) {
      yield* chromeBridge.start.pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not start Chrome background browser bridge", error),
        ),
      );
    } else {
      chromeSetup.close();
      yield* chromeBridge.stop.pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not stop Chrome background browser bridge", error),
        ),
      );
    }
    return yield* readChromeBrowserState;
  }),
});

export const getChromeBrowserPairingDetails = makeIpcMethod({
  channel: IpcChannels.GET_CHROME_BROWSER_PAIRING_DETAILS_CHANNEL,
  payload: Schema.Void,
  result: Schema.NullOr(DesktopChromeBrowserPairingDetailsSchema),
  handler: Effect.fn("desktop.ipc.chromeBrowser.getPairingDetails")(function* () {
    const chromeBridge = yield* DesktopChromeBridge.DesktopChromeBridge;
    return yield* chromeBridge.getPairingDetails;
  }),
});

export const revealChromeBrowserExtension = makeIpcMethod({
  channel: IpcChannels.REVEAL_CHROME_BROWSER_EXTENSION_CHANNEL,
  payload: Schema.Void,
  result: Schema.Boolean,
  handler: Effect.fn("desktop.ipc.chromeBrowser.revealExtension")(function* () {
    const chromeBridge = yield* DesktopChromeBridge.DesktopChromeBridge;
    const extensionPath = yield* chromeBridge.getExtensionPath;
    if (extensionPath === null) return false;
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    if (environment.platform === "darwin") {
      const revealed = yield* Effect.promise(() => revealChromeExtensionInFinder(extensionPath));
      if (revealed) return true;
    }
    // Select the folder itself so the user can drop it onto Chrome's Extensions page.
    return yield* Effect.try({
      try: () => Electron.shell.showItemInFolder(extensionPath),
      catch: () => false,
    }).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
  }),
});

export const openChromeBrowserSetup = makeIpcMethod({
  channel: IpcChannels.OPEN_CHROME_BROWSER_SETUP_CHANNEL,
  payload: Schema.Void,
  result: Schema.Boolean,
  handler: Effect.fn("desktop.ipc.chromeBrowser.openSetup")(function* () {
    const state = yield* readChromeBrowserState;
    if (!state.enabled || !state.running || state.connected) return false;
    const environment = yield* DesktopEnvironment.DesktopEnvironment;
    if (state.distribution === "unpacked") {
      const folder = state.extensionPath;
      if (!state.extensionAvailable || !folder) return false;
      const opened = yield* Effect.promise(() => tryOpenChromeExtensions(environment.platform));
      if (!opened) return false;
      const owner = yield* (yield* ElectronWindow.ElectronWindow).main;
      if (Option.isNone(owner)) return false;
      const bridge = yield* DesktopChromeBridge.DesktopChromeBridge;
      const preload = environment.path.join(environment.dirname, "mac-permission-preload.cjs");
      const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
      const isComplete = async () => {
        const current = await runPromise(bridge.getState(true));
        return !current.running || current.connected;
      };
      return yield* Effect.tryPromise({
        try: () => chromeSetup.showChromeExtension(preload, owner.value, folder, isComplete),
        catch: () => false,
      }).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
    }
    const storeUrl = state.storeUrl;
    if (!storeUrl) return false;
    const shell = yield* ElectronShell.ElectronShell;
    const openedInChrome = yield* Effect.tryPromise({
      try: () => tryOpenUrlInChrome(storeUrl, environment.platform),
      catch: () => false,
    }).pipe(Effect.orElseSucceed(() => false));
    if (openedInChrome) return true;
    return yield* shell.openExternal(storeUrl);
  }),
});

export const stopChromeBrowserTasks = makeIpcMethod({
  channel: IpcChannels.STOP_CHROME_BROWSER_TASKS_CHANNEL,
  payload: Schema.Void,
  result: DesktopChromeBrowserStateSchema,
  handler: Effect.fn("desktop.ipc.chromeBrowser.stopTasks")(function* () {
    const appSettings = yield* DesktopAppSettings.DesktopAppSettings;
    const chromeBridge = yield* DesktopChromeBridge.DesktopChromeBridge;
    const settings = yield* appSettings.get;
    return yield* chromeBridge.stopAllTasks(settings.chromeBrowserEnabled);
  }),
});

export const testChromeBrowserConnection = makeIpcMethod({
  channel: IpcChannels.TEST_CHROME_BROWSER_CONNECTION_CHANNEL,
  payload: Schema.Void,
  result: DesktopChromeBrowserTestResultSchema,
  handler: Effect.fn("desktop.ipc.chromeBrowser.testConnection")(function* () {
    const chromeBridge = yield* DesktopChromeBridge.DesktopChromeBridge;
    return yield* chromeBridge.testConnection;
  }),
});
