import { existsSync } from "node:fs";
import type { SafeStorageAdapter } from "./credentials/index";
import {
  IPC_CHANNELS,
  registerDesktopIpcHandlers,
  type IpcMainLike,
} from "./ipc";
import {
  bindStartupRecoveryTelemetry,
  createDesktopServices,
  type DesktopRuntimeServices,
  type StartupRecoveryWebContentsLike,
} from "./runtime-services";

export interface DesktopAppLike {
  requestSingleInstanceLock(): boolean;
  quit(): void;
  whenReady(): Promise<void>;
  getPath(name: "userData"): string;
  on(event: "second-instance", listener: () => void): unknown;
  on(event: "before-quit", listener: () => void): unknown;
}

export interface DesktopWindowLike {
  isDestroyed(): boolean;
  isMinimized(): boolean;
  restore(): void;
  focus(): void;
  loadFile(filePath: string): Promise<void>;
  loadURL(url: string): Promise<void>;
  readonly webContents: StartupRecoveryWebContentsLike;
}

export type DesktopBootDeps = {
  readonly app: DesktopAppLike;
  readonly ipcMain: IpcMainLike;
  readonly safeStorage: SafeStorageAdapter;
  readonly resourcesPath: string;
  readonly rendererHtmlPath: string;
  readonly createMainWindow: () => DesktopWindowLike;
  readonly createServices?: typeof createDesktopServices;
  readonly registerIpcHandlers?: typeof registerDesktopIpcHandlers;
  readonly rendererHtmlExists?: (filePath: string) => boolean;
  readonly onError?: (message: string) => void;
};

export type DesktopBootResult =
  | { readonly status: "duplicate-instance" }
  | {
      readonly status: "started";
      readonly window: DesktopWindowLike;
      readonly services: DesktopRuntimeServices;
    };

export async function bootDesktopApp(
  deps: DesktopBootDeps,
): Promise<DesktopBootResult> {
  if (!deps.app.requestSingleInstanceLock()) {
    deps.app.quit();
    return { status: "duplicate-instance" };
  }

  let activeWindow: DesktopWindowLike | undefined;
  let pendingFocus = false;
  const focusMainWindow = (win: DesktopWindowLike): void => {
    if (win.isDestroyed()) return;
    if (win.isMinimized()) {
      win.restore();
    }
    win.focus();
  };

  deps.app.on("second-instance", () => {
    if (activeWindow === undefined) {
      pendingFocus = true;
      return;
    }
    focusMainWindow(activeWindow);
  });

  await deps.app.whenReady();
  const window = deps.createMainWindow();
  activeWindow = window;
  if (pendingFocus) {
    pendingFocus = false;
    focusMainWindow(window);
  }

  const createServicesFn = deps.createServices ?? createDesktopServices;
  const registerIpcFn = deps.registerIpcHandlers ?? registerDesktopIpcHandlers;
  const rendererHtmlExistsFn = deps.rendererHtmlExists ?? existsSync;
  const logError =
    deps.onError ?? ((message: string) => console.error(message));

  const services = await createServicesFn({
    userDataDir: deps.app.getPath("userData"),
    safeStorage: deps.safeStorage,
    resourcesPath: deps.resourcesPath,
    onTelemetry(event) {
      if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
        window.webContents.send(IPC_CHANNELS.captureTelemetry, event);
      }
    },
  });
  registerIpcFn(deps.ipcMain, services);
  deps.app.on("before-quit", () => {
    services.close();
  });

  const recovery = await services.capture.recoverInterruptedSessions();
  if (!recovery.ok) {
    logError(
      `[cominutes:desktop] startup capture recovery failed: ${recovery.error.kind}`,
    );
  } else if (recovery.value.failed.length > 0) {
    logError(
      `[cominutes:desktop] startup capture recovery preserved ${recovery.value.failed.length} failed session(s) and recovered ${recovery.value.recovered.length} session(s)`,
    );
  }

  bindStartupRecoveryTelemetry(window.webContents, () =>
    services.capture.getStartupRecovery(),
  );

  if (rendererHtmlExistsFn(deps.rendererHtmlPath)) {
    await window.loadFile(deps.rendererHtmlPath);
  } else {
    await window.loadURL(
      "data:text/html,<title>CoMinutes</title><p>CoMinutes desktop shell</p>",
    );
  }

  return { status: "started", window, services };
}
