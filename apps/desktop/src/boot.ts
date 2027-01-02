import { existsSync } from "node:fs";
import type { SafeStorageAdapter } from "./credentials/index";
import {
  IPC_CHANNELS,
  registerDesktopIpcHandlers,
  type IpcMainLike,
  type PlaudPickExportSourceOutcome,
} from "./ipc";
import {
  MEDIA_PROTOCOL_SCHEME,
  handleMediaProtocolRequest,
} from "./media-protocol";
import {
  bindStartupRecoveryTelemetry,
  createDesktopServices,
  type DesktopRuntimeServices,
  type StartupRecoveryWebContentsLike,
} from "./runtime-services";
import { MINI_RECORDER_SHORTCUT, type TrayController } from "./tray";

export interface BeforeQuitEventLike {
  preventDefault(): void;
}

export interface WindowCloseEventLike {
  preventDefault(): void;
}

export interface DesktopAppLike {
  requestSingleInstanceLock(): boolean;
  quit(): void;
  whenReady(): Promise<void>;
  getPath(name: "userData"): string;
  on(event: "second-instance", listener: () => void): unknown;
  on(
    event: "before-quit",
    listener: (event: BeforeQuitEventLike) => void,
  ): unknown;
}

export interface DesktopWindowLike {
  isDestroyed(): boolean;
  isMinimized(): boolean;
  restore(): void;
  focus(): void;
  show?(): void;
  hide?(): void;
  isVisible?(): boolean;
  on?(event: "close", listener: (event: WindowCloseEventLike) => void): unknown;
  loadFile(
    filePath: string,
    options?: { readonly query?: Record<string, string> },
  ): Promise<void>;
  loadURL(url: string): Promise<void>;
  readonly webContents: StartupRecoveryWebContentsLike;
}

export interface MiniRecorderWindowLike extends DesktopWindowLike {
  on(event: "close", listener: (event: WindowCloseEventLike) => void): unknown;
}

export interface DesktopProtocolLike {
  handle(
    scheme: string,
    handler: (request: Request) => Promise<Response> | Response,
  ): void;
}

export interface DesktopGlobalShortcutLike {
  register(accelerator: string, callback: () => void): boolean;
  unregisterAll(): void;
}

export type DesktopBootDeps = {
  readonly app: DesktopAppLike;
  readonly ipcMain: IpcMainLike;
  readonly safeStorage: SafeStorageAdapter;
  readonly resourcesPath: string;
  readonly rendererHtmlPath: string;
  readonly createMainWindow: () => DesktopWindowLike;
  readonly createMiniRecorderWindow?: () => MiniRecorderWindowLike;
  readonly protocol?: DesktopProtocolLike;
  readonly createTrayController?: (options: {
    readonly onToggleMiniRecorder: () => void;
  }) => TrayController | undefined;
  readonly globalShortcut?: DesktopGlobalShortcutLike;
  readonly pickPlaudExportSource?: (
    mainWindow: DesktopWindowLike,
  ) => Promise<PlaudPickExportSourceOutcome>;
  readonly createServices?: typeof createDesktopServices;
  readonly registerIpcHandlers?: typeof registerDesktopIpcHandlers;
  readonly rendererHtmlExists?: (filePath: string) => boolean;
  readonly onError?: (message: string) => void;
  readonly quitShutdownTimeoutMs?: number;
};

type QuitShutdownState = "idle" | "shutting-down" | "done";

export type DesktopBootResult =
  | { readonly status: "duplicate-instance" }
  | {
      readonly status: "started";
      readonly window: DesktopWindowLike;
      readonly miniWindow?: MiniRecorderWindowLike;
      readonly services: DesktopRuntimeServices;
    };

export async function bootDesktopApp(
  deps: DesktopBootDeps,
): Promise<DesktopBootResult> {
  if (!deps.app.requestSingleInstanceLock()) {
    deps.app.quit();
    return { status: "duplicate-instance" };
  }

  const createServicesFn = deps.createServices ?? createDesktopServices;
  const registerIpcFn = deps.registerIpcHandlers ?? registerDesktopIpcHandlers;
  const rendererHtmlExistsFn = deps.rendererHtmlExists ?? existsSync;
  const logError =
    deps.onError ?? ((message: string) => console.error(message));
  const pickPlaudExportSource = deps.pickPlaudExportSource;

  let shutdownState: QuitShutdownState = "idle";
  const isQuitting = (): boolean => shutdownState !== "idle";

  let mainWindow: DesktopWindowLike | undefined;
  let mainWindowLoaded = false;
  let miniWindow: MiniRecorderWindowLike | undefined;
  let trayController: TrayController | undefined;
  let activeServices: DesktopRuntimeServices | undefined;
  let startupRecoveryBound = false;
  let initialRendererLoaded = false;
  let pendingFocus = false;

  const focusMainWindow = (win: DesktopWindowLike): void => {
    if (win.isDestroyed()) return;
    if (win.isMinimized()) {
      win.restore();
    }
    win.show?.();
    win.focus();
  };

  const hasBackgroundShell = (): boolean =>
    deps.createMiniRecorderWindow !== undefined || trayController !== undefined;

  const bindMainWindow = (win: DesktopWindowLike): void => {
    if (win.on === undefined) return;
    win.on("close", (event) => {
      if (isQuitting() || !hasBackgroundShell() || win.hide === undefined) {
        return;
      }
      event.preventDefault();
      win.hide();
    });
  };

  const loadMainWindowRenderer = (win: DesktopWindowLike): Promise<void> => {
    if (rendererHtmlExistsFn(deps.rendererHtmlPath)) {
      return win.loadFile(deps.rendererHtmlPath);
    }
    return win.loadURL(
      "data:text/html,<title>CoMinutes</title><p>CoMinutes desktop shell</p>",
    );
  };

  const attachStartupRecovery = (win: DesktopWindowLike): void => {
    if (
      activeServices === undefined ||
      !startupRecoveryBound ||
      win.isDestroyed() ||
      win.webContents.isDestroyed()
    ) {
      return;
    }
    const servicesRef = activeServices;
    bindStartupRecoveryTelemetry(win.webContents, () =>
      servicesRef.capture.getStartupRecovery(),
    );
  };

  const ensureMainWindow = (): DesktopWindowLike | undefined => {
    if (isQuitting()) {
      return undefined;
    }
    if (mainWindow !== undefined && !mainWindow.isDestroyed()) {
      return mainWindow;
    }
    let recreated: DesktopWindowLike;
    try {
      recreated = deps.createMainWindow();
    } catch (cause) {
      logError(
        `[cominutes:desktop] workspace window creation failed: ${cause instanceof Error ? cause.message : String(cause)}`,
      );
      return undefined;
    }
    mainWindow = recreated;
    mainWindowLoaded = false;
    if (!recreated.isDestroyed()) {
      bindMainWindow(recreated);
      attachStartupRecovery(recreated);
    }
    return recreated;
  };

  const showWorkspace = async (): Promise<boolean> => {
    if (isQuitting()) return false;
    const win = ensureMainWindow();
    if (win === undefined || win.isDestroyed()) {
      return false;
    }
    if (initialRendererLoaded && !mainWindowLoaded) {
      try {
        await loadMainWindowRenderer(win);
      } catch (cause) {
        if (mainWindow === win) {
          mainWindowLoaded = false;
        }
        logError(
          `[cominutes:desktop] workspace window reload failed: ${cause instanceof Error ? cause.message : String(cause)}`,
        );
        return false;
      }
      if (isQuitting() || win.isDestroyed() || mainWindow !== win) {
        return false;
      }
      mainWindowLoaded = true;
    }
    if (
      miniWindow !== undefined &&
      !miniWindow.isDestroyed() &&
      miniWindow.isVisible?.() === true
    ) {
      miniWindow.hide?.();
    }
    focusMainWindow(win);
    return true;
  };

  deps.app.on("second-instance", () => {
    if (isQuitting()) return;
    if (mainWindow === undefined) {
      pendingFocus = true;
      return;
    }
    void showWorkspace().catch((cause: unknown) => {
      logError(
        `[cominutes:desktop] workspace window focus failed: ${cause instanceof Error ? cause.message : String(cause)}`,
      );
    });
  });

  await deps.app.whenReady();
  const initialMainWindow = deps.createMainWindow();
  mainWindow = initialMainWindow;
  mainWindowLoaded = false;
  bindMainWindow(initialMainWindow);
  if (pendingFocus) {
    pendingFocus = false;
    focusMainWindow(initialMainWindow);
  }

  const bindMiniRecorderWindow = (win: MiniRecorderWindowLike): void => {
    win.on("close", (event) => {
      if (isQuitting()) {
        return;
      }
      event.preventDefault();
      win.hide?.();
    });
  };

  const loadMiniRecorderRenderer = (
    win: MiniRecorderWindowLike,
  ): Promise<void> => {
    if (rendererHtmlExistsFn(deps.rendererHtmlPath)) {
      return win.loadFile(deps.rendererHtmlPath, {
        query: { view: "menubar" },
      });
    }
    return win.loadURL(
      "data:text/html,<title>CoMinutes Mini-Recorder</title><p>CoMinutes mini-recorder</p>",
    );
  };

  miniWindow = deps.createMiniRecorderWindow?.();
  if (miniWindow !== undefined) {
    bindMiniRecorderWindow(miniWindow);
  }

  const toggleMiniRecorder = (): void => {
    if (isQuitting()) return;
    if (miniWindow === undefined || miniWindow.isDestroyed()) {
      if (deps.createMiniRecorderWindow === undefined) return;
      const recreated = deps.createMiniRecorderWindow();
      bindMiniRecorderWindow(recreated);
      miniWindow = recreated;
      void loadMiniRecorderRenderer(recreated).catch((cause: unknown) => {
        logError(
          `[cominutes:desktop] mini-recorder reload failed: ${cause instanceof Error ? cause.message : String(cause)}`,
        );
      });
      if (!recreated.isDestroyed()) {
        recreated.show?.();
        recreated.focus();
      }
      return;
    }
    if (miniWindow.isVisible?.() === true) {
      miniWindow.hide?.();
    } else {
      miniWindow.show?.();
      miniWindow.focus();
    }
  };

  const services = await createServicesFn({
    userDataDir: deps.app.getPath("userData"),
    safeStorage: deps.safeStorage,
    resourcesPath: deps.resourcesPath,
    ...(pickPlaudExportSource !== undefined
      ? {
          pickPlaudExportSource: () =>
            pickPlaudExportSource(mainWindow ?? initialMainWindow),
        }
      : {}),
    openWorkspaceWindow: showWorkspace,
    onTelemetry(event) {
      trayController?.handleTelemetry(event);
      if (
        mainWindow !== undefined &&
        !mainWindow.isDestroyed() &&
        !mainWindow.webContents.isDestroyed()
      ) {
        mainWindow.webContents.send(IPC_CHANNELS.captureTelemetry, event);
      }
      if (
        miniWindow !== undefined &&
        !miniWindow.isDestroyed() &&
        !miniWindow.webContents.isDestroyed()
      ) {
        miniWindow.webContents.send(IPC_CHANNELS.captureTelemetry, event);
      }
    },
  });
  activeServices = services;

  if (deps.protocol !== undefined) {
    deps.protocol.handle(MEDIA_PROTOCOL_SCHEME, async (req) => {
      const res = await handleMediaProtocolRequest(
        { url: req.url, rangeHeader: req.headers.get("range") },
        services.blobStore,
      );
      const copy = new Uint8Array(res.body.byteLength);
      copy.set(res.body);
      return new Response(copy, {
        status: res.status,
        headers: res.headers,
      });
    });
  }

  registerIpcFn(deps.ipcMain, services);

  if (deps.createTrayController !== undefined) {
    trayController = deps.createTrayController({
      onToggleMiniRecorder: toggleMiniRecorder,
    });
  }

  if (deps.globalShortcut !== undefined) {
    try {
      deps.globalShortcut.register(MINI_RECORDER_SHORTCUT, toggleMiniRecorder);
    } catch {
      void 0;
    }
  }

  let chromeDisposed = false;
  const disposeShellChrome = (): void => {
    if (chromeDisposed) return;
    chromeDisposed = true;
    trayController?.dispose();
    if (deps.globalShortcut !== undefined) {
      try {
        deps.globalShortcut.unregisterAll();
      } catch {
        void 0;
      }
    }
  };

  deps.app.on("before-quit", (event) => {
    switch (shutdownState) {
      case "done":
        return;
      case "shutting-down":
        event.preventDefault();
        return;
      case "idle": {
        if (!services.capture.hasActiveOrPendingCapture()) {
          shutdownState = "done";
          disposeShellChrome();
          void services.capture.shutdownForQuit();
          services.close();
          return;
        }
        event.preventDefault();
        shutdownState = "shutting-down";
        void (async () => {
          try {
            await services.capture.shutdownForQuit(deps.quitShutdownTimeoutMs);
          } catch (cause) {
            logError(
              `[cominutes:desktop] capture shutdown on quit failed: ${cause instanceof Error ? cause.message : String(cause)}`,
            );
          } finally {
            disposeShellChrome();
            try {
              services.close();
            } catch (cause) {
              logError(
                `[cominutes:desktop] vault close on quit failed: ${cause instanceof Error ? cause.message : String(cause)}`,
              );
            }
            shutdownState = "done";
            deps.app.quit();
          }
        })();
        return;
      }
      default: {
        const unhandled: never = shutdownState;
        return unhandled;
      }
    }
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

  startupRecoveryBound = true;
  const currentMainWindow = mainWindow ?? initialMainWindow;
  attachStartupRecovery(currentMainWindow);

  initialRendererLoaded = true;
  if (!currentMainWindow.isDestroyed()) {
    await loadMainWindowRenderer(currentMainWindow);
    if (mainWindow === currentMainWindow && !currentMainWindow.isDestroyed()) {
      mainWindowLoaded = true;
    }
  }
  if (miniWindow !== undefined && !miniWindow.isDestroyed()) {
    await loadMiniRecorderRenderer(miniWindow);
  }

  return {
    status: "started",
    window: mainWindow ?? initialMainWindow,
    ...(miniWindow !== undefined ? { miniWindow } : {}),
    services,
  };
}
