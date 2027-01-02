import {
  app,
  BrowserWindow,
  dialog,
  globalShortcut,
  ipcMain,
  nativeImage,
  protocol,
  safeStorage,
  Tray,
} from "electron";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { bootDesktopApp } from "./boot";
import {
  createSecureWebPreferences,
  type PlaudPickExportSourceOutcome,
} from "./ipc";
import { MEDIA_PROTOCOL_SCHEME } from "./media-protocol";
import {
  createDesktopTrayController,
  createMiniRecorderWindowOptions,
} from "./tray";

const here = dirname(fileURLToPath(import.meta.url));

if (
  protocol !== undefined &&
  typeof protocol.registerSchemesAsPrivileged === "function"
) {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: MEDIA_PROTOCOL_SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        stream: true,
      },
    },
  ]);
}

export function createMainWindow(): BrowserWindow {
  const securePrefs = createSecureWebPreferences(join(here, "preload.js"));
  return new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 960,
    minHeight: 640,
    backgroundColor: "#0A0A0B",
    title: "CoMinutes",
    webPreferences: {
      ...securePrefs,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
    },
  });
}

export function createMiniRecorderWindow(): BrowserWindow {
  const opts = createMiniRecorderWindowOptions(join(here, "preload.js"));
  return new BrowserWindow({
    ...opts,
    backgroundColor: "#0A0A0B",
    webPreferences: {
      ...opts.webPreferences,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
    },
  });
}

if (process.env.COMINUTES_DESKTOP_BOOT !== "0") {
  let activeMainBrowserWindow: BrowserWindow | undefined;
  void bootDesktopApp({
    app,
    ipcMain,
    safeStorage,
    resourcesPath: process.resourcesPath ?? "",
    rendererHtmlPath: join(here, "renderer", "index.html"),
    createMainWindow: () => {
      activeMainBrowserWindow = createMainWindow();
      return activeMainBrowserWindow;
    },
    createMiniRecorderWindow,
    ...(protocol !== undefined && typeof protocol.handle === "function"
      ? { protocol }
      : {}),
    createTrayController: ({ onToggleMiniRecorder }) =>
      createDesktopTrayController({
        brandDir: join(here, "brand"),
        isMacOs: process.platform === "darwin",
        createImageFromPath: (iconPath) => nativeImage.createFromPath(iconPath),
        createEmptyImage: () => nativeImage.createEmpty(),
        createTray: (image) => new Tray(image),
        onToggleMiniRecorder,
      }),
    ...(globalShortcut !== undefined &&
    typeof globalShortcut.register === "function" &&
    typeof globalShortcut.unregisterAll === "function"
      ? { globalShortcut }
      : {}),
    async pickPlaudExportSource(): Promise<PlaudPickExportSourceOutcome> {
      const dialogOptions: Electron.OpenDialogOptions = {
        title: "Select Plaud Export Folder or ZIP Archive",
        properties: ["openFile", "openDirectory"],
        filters: [{ name: "Plaud Export Archive", extensions: ["zip"] }],
      };
      const result =
        activeMainBrowserWindow !== undefined &&
        !activeMainBrowserWindow.isDestroyed()
          ? await dialog.showOpenDialog(activeMainBrowserWindow, dialogOptions)
          : await dialog.showOpenDialog(dialogOptions);
      const selected = result.filePaths[0];
      if (result.canceled || selected === undefined || selected.length === 0) {
        return { canceled: true, sourcePath: undefined };
      }
      return { canceled: false, sourcePath: selected };
    },
  });
}
