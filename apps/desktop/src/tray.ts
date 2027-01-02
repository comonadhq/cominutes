import { existsSync } from "node:fs";
import { join } from "node:path";
import type { CaptureTelemetryEvent } from "./capture/types";
import {
  createSecureWebPreferences,
  type DesktopSecureWebPreferences,
} from "./ipc";
import { isTerminalCaptureError } from "./shared-constants";

export const MINI_RECORDER_SHORTCUT = "CommandOrControl+Shift+R" as const;

export type TrayIconVariant = "idle" | "recording";

export function resolveTrayIconFileName(variant: TrayIconVariant): string {
  switch (variant) {
    case "idle":
      return "trayTemplate.png";
    case "recording":
      return "trayRecording.png";
    default: {
      const exhaustive: never = variant;
      return exhaustive;
    }
  }
}

export function resolveTrayIconPath(
  variant: TrayIconVariant,
  brandDir: string,
): string | undefined {
  const candidate = join(brandDir, resolveTrayIconFileName(variant));
  return existsSync(candidate) ? candidate : undefined;
}

export type MiniRecorderWindowOptions = {
  readonly width: 344;
  readonly height: 268;
  readonly resizable: false;
  readonly maximizable: false;
  readonly minimizable: false;
  readonly fullscreenable: false;
  readonly alwaysOnTop: true;
  readonly show: false;
  readonly title: "CoMinutes Mini-Recorder";
  readonly webPreferences: DesktopSecureWebPreferences;
};

export function createMiniRecorderWindowOptions(
  preloadPath: string,
): MiniRecorderWindowOptions {
  return {
    width: 344,
    height: 268,
    resizable: false,
    maximizable: false,
    minimizable: false,
    fullscreenable: false,
    alwaysOnTop: true,
    show: false,
    title: "CoMinutes Mini-Recorder",
    webPreferences: createSecureWebPreferences(preloadPath),
  };
}

export function trayVariantForTelemetry(
  event: CaptureTelemetryEvent,
  current: TrayIconVariant,
): TrayIconVariant {
  switch (event.type) {
    case "ready":
    case "vu":
    case "chunk_flushed":
      return "recording";
    case "status":
      return event.state === "recording" ? "recording" : current;
    case "sealed":
      return "idle";
    case "error":
      return isTerminalCaptureError(event.code, event.recoverable)
        ? "idle"
        : current;
    default: {
      const exhaustive: never = event;
      return exhaustive;
    }
  }
}

export type TrayImageLike = {
  readonly isEmpty?: () => boolean;
  readonly setTemplateImage?: (option: boolean) => void;
};

export type TrayLike<TImage extends TrayImageLike = TrayImageLike> = {
  readonly setImage: (image: TImage) => void;
  readonly setToolTip: (toolTip: string) => void;
  readonly on: (event: "click", listener: () => void) => void;
  readonly destroy: () => void;
};

export type TrayController = {
  readonly setVariant: (variant: TrayIconVariant) => void;
  readonly handleTelemetry: (event: CaptureTelemetryEvent) => void;
  readonly getVariant: () => TrayIconVariant;
  readonly dispose: () => void;
};

export function createDesktopTrayController<
  TImage extends TrayImageLike = TrayImageLike,
>(deps: {
  readonly brandDir: string;
  readonly isMacOs: boolean;
  readonly createImageFromPath: (path: string) => TImage;
  readonly createEmptyImage: () => TImage;
  readonly createTray: (image: TImage) => TrayLike<TImage>;
  readonly onToggleMiniRecorder: () => void;
}): TrayController | undefined {
  let variant: TrayIconVariant = "idle";

  function loadImage(target: TrayIconVariant): TImage {
    const iconPath = resolveTrayIconPath(target, deps.brandDir);
    const image =
      iconPath !== undefined
        ? deps.createImageFromPath(iconPath)
        : deps.createEmptyImage();
    if (deps.isMacOs && typeof image.setTemplateImage === "function") {
      image.setTemplateImage(target === "idle");
    }
    return image;
  }

  let tray: TrayLike<TImage>;
  try {
    tray = deps.createTray(loadImage("idle"));
    tray.setToolTip("CoMinutes — Local-First Recorder");
    tray.on("click", () => {
      deps.onToggleMiniRecorder();
    });
  } catch {
    return undefined;
  }

  function applyVariant(next: TrayIconVariant): void {
    if (next === variant) return;
    variant = next;
    try {
      tray.setImage(loadImage(next));
      tray.setToolTip(
        next === "recording"
          ? "CoMinutes — Recording dual-track audio"
          : "CoMinutes — Local-First Recorder",
      );
    } catch {
      return;
    }
  }

  return {
    setVariant: applyVariant,
    handleTelemetry(event: CaptureTelemetryEvent): void {
      applyVariant(trayVariantForTelemetry(event, variant));
    },
    getVariant: () => variant,
    dispose(): void {
      try {
        tray.destroy();
      } catch {
        return;
      }
    },
  };
}
