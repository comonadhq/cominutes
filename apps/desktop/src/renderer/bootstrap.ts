import type { ColorMode } from "@cominutes/ui";
import type { DesktopPreloadApi } from "../ipc-contract";
import type { DesktopAppView, DesktopInitialDrawer } from "./App";

export type RendererQueryOptions = {
  readonly view: DesktopAppView;
  readonly demo: boolean;
  readonly demoRecording: boolean;
  readonly theme: ColorMode;
  readonly drawer: DesktopInitialDrawer;
  readonly paletteOpen: boolean;
};

export function isDesktopPreloadApi(
  value: unknown,
): value is DesktopPreloadApi {
  return (
    typeof value === "object" &&
    value !== null &&
    "version" in value &&
    typeof value.version === "string" &&
    "capture" in value &&
    typeof value.capture === "object" &&
    value.capture !== null &&
    "recordings" in value &&
    typeof value.recordings === "object" &&
    value.recordings !== null
  );
}

export function parseRendererQueryOptions(
  search: string,
): RendererQueryOptions {
  const params = new URLSearchParams(search);
  const rawView = params.get("view");
  const view: DesktopAppView =
    rawView === "hud" || rawView === "draw-overlay" || rawView === "menubar"
      ? rawView
      : "workspace";
  const demo = params.get("demo") === "1";
  const demoRecording =
    params.get("recording") === "1" ||
    (view === "menubar" && params.get("recording") !== "0");
  const theme: ColorMode = params.get("theme") === "light" ? "light" : "dark";
  const rawDrawer = params.get("drawer");
  const drawer: DesktopInitialDrawer =
    rawDrawer === "providers"
      ? "providers"
      : rawDrawer === "plaud"
        ? "plaud"
        : "none";
  const paletteOpen = params.get("palette") === "1";
  return { view, demo, demoRecording, theme, drawer, paletteOpen };
}

export function findLiveElectronPreloadApi(
  targetWindow: object,
): DesktopPreloadApi | undefined {
  const desktopBridge: unknown = Reflect.get(targetWindow, "cominutesDesktop");
  if (isDesktopPreloadApi(desktopBridge)) {
    return desktopBridge;
  }
  const legacyBridge: unknown = Reflect.get(targetWindow, "cominutes");
  if (isDesktopPreloadApi(legacyBridge)) {
    return legacyBridge;
  }
  return undefined;
}

export async function resolveRendererPreloadApi(
  targetWindow: object,
  opts: { readonly demo: boolean; readonly demoRecording: boolean },
  loadDemo: (recording: boolean) => Promise<DesktopPreloadApi> = async (
    recording,
  ) =>
    (await import("./demo-bridge")).createDemoPreloadApi({
      initialRecording: recording,
    }),
): Promise<DesktopPreloadApi | undefined> {
  const livePreload = findLiveElectronPreloadApi(targetWindow);
  if (livePreload !== undefined) {
    return livePreload;
  }
  if (opts.demo) {
    return loadDemo(opts.demoRecording);
  }
  return undefined;
}
