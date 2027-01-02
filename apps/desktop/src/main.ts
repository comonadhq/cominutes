import { app, BrowserWindow, ipcMain, safeStorage } from "electron";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  IPC_CHANNELS,
  createSecureWebPreferences,
  registerDesktopIpcHandlers,
} from "./ipc";
import {
  bindStartupRecoveryTelemetry,
  createDesktopServices,
} from "./runtime-services";

const here = dirname(fileURLToPath(import.meta.url));

export function createMainWindow(): BrowserWindow {
  const securePrefs = createSecureWebPreferences(join(here, "preload.js"));
  return new BrowserWindow({
    width: 1120,
    height: 760,
    webPreferences: {
      ...securePrefs,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
    },
  });
}

async function boot(): Promise<void> {
  await app.whenReady();
  const window = createMainWindow();
  const services = await createDesktopServices({
    userDataDir: app.getPath("userData"),
    safeStorage,
    resourcesPath: process.resourcesPath ?? "",
    onTelemetry(event) {
      if (!window.isDestroyed()) {
        window.webContents.send(IPC_CHANNELS.captureTelemetry, event);
      }
    },
  });
  registerDesktopIpcHandlers(ipcMain, services);
  app.on("before-quit", () => {
    services.close();
  });

  const recovery = await services.capture.recoverInterruptedSessions();
  if (!recovery.ok) {
    console.error(
      `[cominutes:desktop] startup capture recovery failed: ${recovery.error.kind}`,
    );
  } else if (recovery.value.failed.length > 0) {
    console.error(
      `[cominutes:desktop] startup capture recovery preserved ${recovery.value.failed.length} failed session(s) and recovered ${recovery.value.recovered.length} session(s)`,
    );
  }

  bindStartupRecoveryTelemetry(window.webContents, () =>
    services.capture.getStartupRecovery(),
  );

  const rendererHtml = join(here, "renderer", "index.html");
  if (existsSync(rendererHtml)) {
    await window.loadFile(rendererHtml);
  } else {
    await window.loadURL(
      "data:text/html,<title>CoMinutes</title><p>CoMinutes desktop shell</p>",
    );
  }
}

if (process.env.COMINUTES_DESKTOP_BOOT !== "0") {
  void boot();
}
