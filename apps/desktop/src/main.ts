import { app, BrowserWindow, ipcMain, safeStorage } from "electron";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { bootDesktopApp } from "./boot";
import { createSecureWebPreferences } from "./ipc";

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

if (process.env.COMINUTES_DESKTOP_BOOT !== "0") {
  void bootDesktopApp({
    app,
    ipcMain,
    safeStorage,
    resourcesPath: process.resourcesPath ?? "",
    rendererHtmlPath: join(here, "renderer", "index.html"),
    createMainWindow,
  });
}
