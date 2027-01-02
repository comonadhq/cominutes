import type {
  CaptureResult,
  MobileCaptureError,
  MobileCaptureState,
  MobileRecoveredRecording,
  MobileSessionMeta,
} from "./types";

export const MAX_FLUSH_INTERVAL_MS = 2_000;

export function validSessionId(value: string): boolean {
  return (
    /^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127}$/.test(value) && !value.includes("..")
  );
}

export function sessionMeta(
  sessionId: string,
  flushIntervalMs: number,
): CaptureResult<MobileSessionMeta> {
  if (!validSessionId(sessionId))
    return { ok: false, error: "invalid-session" };
  if (
    !Number.isFinite(flushIntervalMs) ||
    flushIntervalMs <= 0 ||
    flushIntervalMs > MAX_FLUSH_INTERVAL_MS
  )
    return { ok: false, error: "invalid-interval" };
  return {
    ok: true,
    value: {
      sessionId,
      flushIntervalMs,
      codec: "ogg-opus",
      sampleRate: 48000,
      visibility: "LocalOnly",
      inferencePolicy: "LocalOnly",
    },
  };
}

type CaptureEvent =
  | { kind: "Start"; sessionId: string; flushIntervalMs: number }
  | { kind: "Ready" }
  | { kind: "Flush"; sequence: number; durationMs: number }
  | { kind: "Seal"; recording: MobileRecoveredRecording }
  | { kind: "Fail"; error: MobileCaptureError };

export function stepMobileCaptureState(
  state: MobileCaptureState,
  event: CaptureEvent,
): CaptureResult<MobileCaptureState> {
  const invalid = {
    ok: false,
    error: "invalid-transition",
  } satisfies CaptureResult<never>;
  switch (event.kind) {
    case "Start": {
      if (state.kind === "Starting" || state.kind === "Recording")
        return invalid;
      const meta = sessionMeta(event.sessionId, event.flushIntervalMs);
      return meta.ok
        ? { ok: true, value: { kind: "Starting", meta: meta.value } }
        : meta;
    }
    case "Ready":
      return state.kind === "Starting"
        ? {
            ok: true,
            value: {
              kind: "Recording",
              meta: state.meta,
              sequence: 0,
              durationMs: 0,
            },
          }
        : invalid;
    case "Flush": {
      if (state.kind !== "Recording") return invalid;
      const { sequence, durationMs } = event;
      if (!Number.isSafeInteger(sequence) || sequence !== state.sequence + 1)
        return { ok: false, error: "invalid-sequence" };
      if (
        !Number.isFinite(durationMs) ||
        durationMs < 0 ||
        durationMs > state.meta.flushIntervalMs
      )
        return { ok: false, error: "invalid-duration" };
      return {
        ok: true,
        value: {
          ...state,
          sequence,
          durationMs: state.durationMs + durationMs,
        },
      };
    }
    case "Seal":
      return state.kind === "Recording" &&
        state.sequence > 0 &&
        state.sequence === event.recording.chunkCount &&
        event.recording.durationMs === state.durationMs &&
        event.recording.flushIntervalMs === state.meta.flushIntervalMs &&
        state.meta.sessionId === event.recording.sessionId
        ? { ok: true, value: { kind: "Sealed", recording: event.recording } }
        : invalid;
    case "Fail":
      return { ok: true, value: { kind: "Failed", error: event.error } };
    default: {
      const unhandled: never = event;
      return unhandled;
    }
  }
}
