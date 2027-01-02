import type { DesktopWindowLike, DesktopGlobalShortcutLike } from "./boot";
import type { ScreenSnapshotProvider } from "./capture/screen-snapshot";
import type { CaptureTelemetryEvent } from "./capture";
import type { HudControls, createLiveMoments } from "./live-moments";
import { isTerminalCaptureError } from "./shared-constants";

export type RecordingView = "hud" | "draw-overlay";
export interface RecordingWindow extends DesktopWindowLike {
  setAlwaysOnTop(on: boolean, level: "floating" | "screen-saver"): void;
  setVisibleOnAllWorkspaces(
    all: boolean,
    opts: { visibleOnFullScreen: boolean },
  ): void;
  setContentProtection(enabled: boolean): void;
  setSize(width: number, height: number): void;
  showInactive(): void;
  destroy(): void;
}
const sizes = {
  pill: [202, 48],
  toolbar: [540, 96],
  expanded: [540, 146],
  panelWithStatus: [540, 208],
} satisfies Record<Parameters<HudControls["resize"]>[0], [number, number]>;

export function recordingWindows(
  create: (view: RecordingView) => RecordingWindow,
  html: string,
  log: (message: string) => void,
) {
  let hud: RecordingWindow | undefined;
  let draw: RecordingWindow | undefined;
  let visible = false;
  let session: string | undefined;
  let cancelDraw = () => {};
  function make(view: RecordingView) {
    const win = create(view);
    win.setAlwaysOnTop(true, view === "hud" ? "floating" : "screen-saver");
    win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    win.setContentProtection(true);
    win.on?.("close", (e) => {
      e.preventDefault();
      if (view === "hud") {
        visible = false;
        win.hide?.();
      } else cancelDraw();
    });
    return win;
  }
  function showHud() {
    if (hud && !hud.isDestroyed()) {
      hud.showInactive();
      return;
    }
    const win = make("hud");
    hud = win;
    void win
      .loadFile(html, { query: { view: "hud" } })
      .then(() => {
        if (hud === win && visible && !win.isDestroyed()) win.showInactive();
      })
      .catch(() => {
        if (!win.isDestroyed()) win.destroy();
        log("Could not load recording controls");
      });
  }
  function hideHud() {
    visible = false;
    session = undefined;
    if (hud && !hud.isDestroyed()) hud.destroy();
    hud = undefined;
  }
  function dispose() {
    cancelDraw();
    hideHud();
  }
  const controls: HudControls = {
    hideHud,
    protect(enabled) {
      hud?.setContentProtection(enabled);
    },
    resize(size) {
      const [w, h] = sizes[size];
      hud?.setSize(w, h);
    },
    async showDraw() {
      if (draw && !draw.isDestroyed()) {
        draw.focus();
        return;
      }
      const win = make("draw-overlay");
      draw = win;
      await win.loadFile(html, { query: { view: "draw-overlay" } });
      if (draw === win && !win.isDestroyed()) {
        win.show?.();
        win.focus();
      }
    },
    hideDraw() {
      if (draw && !draw.isDestroyed()) draw.destroy();
      draw = undefined;
    },
  };
  function toggleHud() {
    if (!session) return;
    visible = !visible;
    if (visible) showHud();
    else hud?.hide?.();
  }
  function shortcuts(
    keys: DesktopGlobalShortcutLike,
    live: ReturnType<typeof createLiveMoments>,
  ) {
    const handlers = live.handlers;
    const bindings: Record<string, () => void> = {
      S: () => {
        void handlers.captureScreenshot({});
      },
      D: () => {
        if (draw) live.closeDraw();
        else void handlers.openDrawOverlay(undefined);
      },
      B: () => {
        void handlers.addBookmark({
          category: "important",
          label: "Marked moment",
        });
      },
      H: toggleHud,
    };
    for (const [key, fn] of Object.entries(bindings)) {
      const accelerator = "CommandOrControl+Alt+Shift+" + key;
      try {
        if (keys.register(accelerator, fn)) continue;
      } catch {
        log("Global shortcut registration failed");
      }
      log("Unavailable shortcut " + accelerator);
    }
  }
  return {
    controls,
    dispose,
    shortcuts,
    windows: () => [hud, draw],
    bind(close: () => void) {
      cancelDraw = close;
    },
    capture(provider: ScreenSnapshotProvider): ScreenSnapshotProvider {
      return async (display) => {
        const win = hud;
        if (win?.isVisible?.()) win.hide?.();
        try {
          return await provider(display);
        } finally {
          if (win && win === hud && visible && !win.isDestroyed())
            win.showInactive();
        }
      };
    },
    telemetry(event: CaptureTelemetryEvent) {
      if (event.type === "ready" && session !== event.sessionId) {
        session = event.sessionId;
        visible = true;
        try {
          showHud();
        } catch {
          log("Recording HUD unavailable");
        }
      } else if (
        (event.type === "sealed" ||
          (event.type === "error" &&
            isTerminalCaptureError(event.code, event.recoverable))) &&
        (event.sessionId === undefined || event.sessionId === session)
      ) {
        dispose();
      }
    },
  };
}
