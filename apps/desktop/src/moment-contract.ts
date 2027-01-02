import type { RecordingMoment, Result } from "@cominutes/core";
import type { MomentInputs } from "./live-moments";

export type MomentEvent = {
  readonly type: "moment_added";
  readonly moment: RecordingMoment;
};
export type DrawFrame = {
  readonly frameId: string;
  readonly offsetMs: number;
  readonly pngBase64: string;
  readonly width: number;
  readonly height: number;
  readonly sourceLabel: string;
};
export type LiveResult<T> = Result<
  T,
  {
    readonly kind: "invalid-input" | "unavailable" | "storage-error";
    readonly message: string;
  }
>;
type Outputs = {
  captureScreenshot: RecordingMoment;
  captureScreenForDraw: DrawFrame;
  saveAnnotatedScreenshot: RecordingMoment;
  addQuickNote: RecordingMoment;
  addBookmark: RecordingMoment;
  addActionMarker: RecordingMoment;
  listMoments: readonly RecordingMoment[];
  deleteMoment: boolean;
  copyMomentImage: void;
  setHudContentProtection: void;
  resizeHud: void;
  openDrawOverlay: void;
  closeDrawOverlay: void;
};
type HudAction =
  | "setHudContentProtection"
  | "resizeHud"
  | "openDrawOverlay"
  | "closeDrawOverlay";
export type LiveChannels = {
  [K in keyof Outputs as `cominutes:live:${K}`]: {
    readonly request: MomentInputs[K];
    readonly response: LiveResult<Outputs[K]>;
  };
};
type Actions<T extends keyof Outputs> = {
  readonly [K in T]: (
    ...args: MomentInputs[K] extends undefined ? [] : [MomentInputs[K]]
  ) => Promise<LiveResult<Outputs[K]>>;
};
export type LiveApi = {
  readonly moments: Actions<Exclude<keyof Outputs, HudAction>> & {
    readonly onMomentAdded: (
      listener: (event: MomentEvent) => void,
    ) => () => void;
  };
  readonly hud: Actions<HudAction>;
};
export type LiveHandlers = {
  readonly [K in keyof Outputs]: (
    payload: unknown,
  ) => Promise<LiveResult<Outputs[K]>>;
};
export function liveUnavailable(
  message = "Live controls unavailable",
): LiveResult<never> {
  return { ok: false, error: { kind: "unavailable", message } };
}
