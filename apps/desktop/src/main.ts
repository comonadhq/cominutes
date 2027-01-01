import { app, BrowserWindow } from "electron";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

export function createMainWindow(): BrowserWindow {
  return new BrowserWindow({
    width: 960,
    height: 640,
    webPreferences: {
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      preload: join(here, "preload.js"),
    },
  });
}

async function boot(): Promise<void> {
  await app.whenReady();
  const window = createMainWindow();
  await window.loadURL(
    "data:text/html,<title>CoMinutes</title><p>CoMinutes desktop shell</p>",
  );
}

if (process.env.COMINUTES_DESKTOP_BOOT !== "0") {
  void boot();
}
