// @effect-diagnostics globalTimers:off -- Poll TCC only while the native permission helper is open.
import { TRITONAI_APP_BASE_NAME } from "@t3tools/contracts";
import * as Electron from "electron";
import { msg } from "gt-i18n";

import { m } from "../i18n/messages.ts";
import { MAC_PERMISSION_HELPER_CHANNEL } from "../ipc/channels.ts";

import {
  settingsHelperBounds,
  watchMacSettingsWindow,
  type SettingsWindow,
} from "./MacSettingsWindow.ts";

import { MAC_PERMISSION_SETUP_TITLES, type MacPermission } from "./MacPermission.ts";

const permissionGranted = (permission: MacPermission) => {
  if (permission === "screen-recording")
    return Electron.systemPreferences.getMediaAccessStatus("screen") === "granted";
  if (permission === "accessibility")
    return Electron.systemPreferences.isTrustedAccessibilityClient(false);
  return false;
};

function macAppBundlePath(executable: string): string | undefined {
  return /^(.+\.app)\/Contents\/MacOS\/[^/]+$/.exec(executable)?.[1];
}

const escapeHtml = (value: string) =>
  value.replace(/[&<>"']/g, (character) => {
    switch (character) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      default:
        return "&#39;";
    }
  });

type DragTarget = MacPermission | "chrome-extension";

function helperTitle(target: DragTarget) {
  return target === "chrome-extension"
    ? "TritonAI Browser"
    : m(MAC_PERMISSION_SETUP_TITLES[target]);
}

function helperHtml(target: DragTarget, icon: string) {
  const title = escapeHtml(helperTitle(target));
  const chrome = target === "chrome-extension";
  const instruction = chrome
    ? m(msg("Turn on Developer mode, then drag this folder onto the Extensions page."))
    : m(msg("↑ Drag {product} into the list above", { product: TRITONAI_APP_BASE_NAME }));
  const dragLabel = chrome
    ? m(msg("Drag the extension folder to Chrome, or click to show it in Finder"))
    : m(
        msg("Drag {product} to System Settings, or click to reveal in Finder", {
          product: TRITONAI_APP_BASE_NAME,
        }),
      );
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">
<title>${title}</title><style>
:root { color-scheme: light dark; --base: #fff; --row: #e7e7e7; --text: #292929; --line: #e3e3e3; }
@media (prefers-color-scheme: dark) { :root { --base: #242424; --row: #383838; --text: #f5f5f5; --line: #484848; } }
* { box-sizing: border-box; }
html { background: transparent; }
body { margin: 0; background: transparent; color: var(--text); font: 15px/22px -apple-system, BlinkMacSystemFont, sans-serif; user-select: none; }
#panel { position: relative; margin: 2px; padding: 20px; height: 136px; border: 1px solid var(--line); border-radius: 24px; background: var(--base); }
header { font-weight: 600; white-space: nowrap; }
button { font: inherit; color: inherit; }
button:focus-visible { outline: 2px solid #007aff; outline-offset: -2px; }
#close { position: absolute; right: 8px; top: 6px; width: 22px; height: 22px; padding: 0; border: 0; border-radius: 50%; background: var(--base); font-size: 18px; cursor: pointer; opacity: 0; }
#panel:hover #close, #close:focus-visible { opacity: 1; }
#app { display: flex; align-items: center; gap: 12px; width: 100%; height: 52px; margin-top: 20px; padding: 8px 12px; border: 0; border-radius: 10px; background: var(--row); cursor: grab; text-align: left; font-size: 16px; font-weight: 600; }
#app:active { cursor: grabbing; }
img { width: 32px; height: 32px; pointer-events: none; }
#panel.chrome { height: calc(100vh - 4px); display: flex; flex-direction: column; justify-content: center; gap: 12px; padding: 14px 18px; border-radius: 16px; }
.chrome header { white-space: normal; padding-right: 20px; font-size: 14px; line-height: 19px; }
.chrome #close { opacity: 1; }
.chrome #app { margin: 0; border: 1px dashed #6195bf; background: rgba(0, 112, 181, .08); font-size: 14px; }
.chrome #app::after { content: "⠿"; margin-left: auto; font-size: 22px; color: #6195bf; }
</style></head><body><main id="panel" class="${chrome ? "chrome" : ""}">
<button id="close" aria-label="${escapeHtml(chrome ? m(msg("Close setup")) : m(msg("Close permission helper")))}">×</button>
<header>${escapeHtml(instruction)}</header>
<button id="app" draggable="true" aria-label="${escapeHtml(dragLabel)}"><img src="${escapeHtml(icon)}" alt="" draggable="false">${chrome ? "chrome-extension" : escapeHtml(TRITONAI_APP_BASE_NAME)}</button>
</main></body></html>`;
}

export class MacPermissionHelper {
  private generation = 0;
  private window: Electron.BrowserWindow | undefined;

  close() {
    this.generation++;
    this.window?.destroy();
    this.window = undefined;
  }

  async show(
    permission: MacPermission,
    preload: string,
    owner: Electron.BrowserWindow | null,
    iconPaths: readonly string[],
    isGranted: () => boolean | Promise<boolean> = () => permissionGranted(permission),
  ) {
    this.close();
    const generation = this.generation;
    if (await isGranted()) return;
    if (generation !== this.generation) return;
    const bundle = macAppBundlePath(Electron.app.getPath("exe"));
    if (!bundle) return;
    if (owner?.isDestroyed()) return;
    // Finder can return generic icons for mounted artifacts; use the packaging PNG.
    const appIcon = iconPaths
      .map((iconPath) => Electron.nativeImage.createFromPath(iconPath))
      .find((image) => !image.isEmpty());
    if (!appIcon) throw new Error(`The packaged ${TRITONAI_APP_BASE_NAME} icon is missing.`);
    const icon = appIcon.resize({ width: 64, height: 64 });
    await this.openWindow(permission, preload, owner, bundle, icon, isGranted);
  }

  async showChromeExtension(
    preload: string,
    owner: Electron.BrowserWindow,
    folder: string,
    isComplete: () => Promise<boolean>,
  ) {
    this.close();
    const generation = this.generation;
    const icon = await Electron.app.getFileIcon(folder, { size: "normal" });
    if ((await isComplete()) || owner.isDestroyed() || generation !== this.generation) return;
    await this.openWindow("chrome-extension", preload, owner, folder, icon, isComplete);
  }

  private async openWindow(
    target: DragTarget,
    preload: string,
    owner: Electron.BrowserWindow | null,
    file: string,
    icon: Electron.NativeImage,
    isComplete: () => boolean | Promise<boolean>,
  ) {
    const chrome = target === "chrome-extension";
    const window = new Electron.BrowserWindow({
      width: 560,
      height: 140,
      show: false,
      frame: false,
      transparent: true,
      roundedCorners: false,
      backgroundColor: "#00000000",
      hasShadow: false,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      acceptFirstMouse: chrome,
      title: helperTitle(target),
      webPreferences: { preload, sandbox: true, contextIsolation: true, nodeIntegration: false },
    });
    this.window = window;
    const finish = () => {
      window.close();
      if (!chrome && owner && !owner.isDestroyed()) {
        owner.show();
        owner.focus();
      }
    };
    let checking = false;
    const check = async () => {
      if (checking || window.isDestroyed()) return;
      checking = true;
      try {
        if ((await isComplete()) && !window.isDestroyed()) finish();
      } catch {
      } finally {
        checking = false;
      }
    };
    const onMessage = (event: Electron.IpcMainEvent, action: unknown) => {
      if (event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame)
        return;
      if (action === "drag") {
        try {
          window.webContents.startDrag({ file, icon });
        } catch {
          Electron.shell.showItemInFolder(file);
        }
      } else if (action === "finder") {
        Electron.shell.showItemInFolder(file);
      } else if (action === "close") {
        finish();
      }
    };
    let settingsWindow: SettingsWindow = null;
    let foundSettings = false;
    let trackingAvailable = true;
    const syncPosition = () => {
      if (window.isDestroyed()) return;
      if (!trackingAvailable) {
        window.hide();
        return;
      }
      if (!settingsWindow && foundSettings) {
        finish();
        return;
      }
      if (!settingsWindow || (!settingsWindow.frontmost && !window.isFocused())) {
        window.hide();
        return;
      }
      const bounds = chrome
        ? {
            x: Math.round(settingsWindow.x + (settingsWindow.width - 440) / 2),
            y: Math.round(settingsWindow.y + settingsWindow.height - 164),
            width: 440,
            height: 144,
          }
        : settingsHelperBounds(settingsWindow);
      const current = window.getBounds();
      if (
        current.x !== bounds.x ||
        current.y !== bounds.y ||
        current.width !== bounds.width ||
        current.height !== bounds.height
      ) {
        window.setBounds(bounds, false);
      }
      if (!window.isVisible()) window.showInactive();
    };
    let stopTracking = () => {};
    window.on("blur", syncPosition);
    const onOwnerClosed = () => window.destroy();
    Electron.ipcMain.on(MAC_PERMISSION_HELPER_CHANNEL, onMessage);
    const timer = setInterval(check, 1_000);
    const expiry = chrome ? setTimeout(finish, 120_000) : undefined;
    owner?.once("closed", onOwnerClosed);
    window.once("closed", () => {
      clearInterval(timer);
      clearTimeout(expiry);
      stopTracking();
      Electron.ipcMain.removeListener(MAC_PERMISSION_HELPER_CHANNEL, onMessage);
      owner?.removeListener("closed", onOwnerClosed);
      if (this.window === window) this.window = undefined;
    });
    window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    window.webContents.on("will-navigate", (event) => event.preventDefault());
    try {
      await window.loadURL(
        `data:text/html;charset=utf-8,${encodeURIComponent(helperHtml(target, icon.toDataURL()))}`,
      );
      if (!window.isDestroyed()) {
        stopTracking = watchMacSettingsWindow(
          (current) => {
            trackingAvailable = true;
            settingsWindow = current;
            if (current) foundSettings = true;
            syncPosition();
          },
          () => {
            if (chrome && !window.isDestroyed()) {
              finish();
              Electron.shell.showItemInFolder(file);
              return;
            }
            trackingAvailable = false;
            syncPosition();
          },
          chrome ? "chrome" : "settings",
        );
      }
    } catch (error) {
      if (!window.isDestroyed()) window.destroy();
      throw error;
    }
  }
}
