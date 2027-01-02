import { electronSnapshotProvider } from "./capture/screen-snapshot";
import {
  app,
  ClipboardItem,
  clipboard,
  desktopCapturer,
  screen,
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
  const activeDisplay = () =>
    screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  let capturedDisplay: Electron.Display | undefined;
  const snapshot = electronSnapshotProvider(desktopCapturer, () =>
    String(activeDisplay().id),
  );
  void bootDesktopApp({
    screenSnapshotProvider(displayId) {
      capturedDisplay = activeDisplay();
      return snapshot(displayId ?? String(capturedDisplay.id));
    },
    async copyImage(png) {
      await clipboard.write([
        new ClipboardItem({
          "image/png": new Blob([Uint8Array.from(png)], { type: "image/png" }),
        }),
      ]);
    },
    createRecordingWindow(view) {
      const overlay = view === "draw-overlay";
      const display = overlay
        ? (capturedDisplay ?? activeDisplay())
        : activeDisplay();
      const { x, y, width } = display.workArea;
      const bounds = overlay
        ? display.bounds
        : {
            x: x + Math.round((width - 540) / 2),
            y: y + 16,
            width: 540,
            height: 96,
          };
      return new BrowserWindow({
        ...bounds,
        title: overlay ? "CoMinutes Drawing" : "CoMinutes Recording",
        show: false,
        frame: false,
        transparent: true,
        backgroundColor: "#00000000",
        skipTaskbar: true,
        alwaysOnTop: true,
        hasShadow: false,
        resizable: false,
        maximizable: false,
        minimizable: false,
        fullscreenable: false,
        movable: !overlay,
        enableLargerThanScreen: overlay,
        webPreferences: createSecureWebPreferences(join(here, "preload.js")),
      });
    },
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
