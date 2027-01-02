import {
  err,
  ok,
  type BlobId,
  type RecordingSource,
  type Result,
  type WaveformPeaks,
} from "@cominutes/core";

export const MAX_CAPTURE_FLUSH_INTERVAL_MS = 2_000;
export const CANONICAL_CAPTURE_SAMPLE_RATE = 48_000;

export type DesktopPlatform = "darwin" | "win32" | "linux";

export type CaptureBackendMode =
  "auto" | "process-tap" | "screen-capture-kit" | "synthetic";

export type DualTrackRole = "local_mic" | "system_audio";

export type TrackVuLevel = {
  readonly track: DualTrackRole;
  readonly rms: number;
  readonly peak: number;
  readonly clipping: boolean;
};

export type DualTrackVu = {
  readonly localMic: TrackVuLevel;
  readonly systemAudio: TrackVuLevel;
  readonly timestampMs: number;
};

export type SealedTrackTelemetry = {
  readonly trackRole: DualTrackRole;
  readonly filePath: string;
  readonly byteLength: number;
  readonly durationMs: number;
  readonly sampleRate: number;
  readonly channelCount: number;
  readonly waveformPeaks: readonly number[];
};

export type CaptureTelemetryEvent =
  | {
      readonly type: "ready";
      readonly sessionId: string;
      readonly mode: CaptureBackendMode;
      readonly flushIntervalMs: number;
      readonly timestampMs: number;
    }
  | {
      readonly type: "status";
      readonly state: string;
      readonly sessionId: string;
      readonly mode: CaptureBackendMode;
      readonly flushIntervalMs: number;
      readonly timestampMs: number;
    }
  | {
      readonly type: "vu";
      readonly sessionId: string;
      readonly localMic: TrackVuLevel;
      readonly systemAudio: TrackVuLevel;
      readonly timestampMs: number;
    }
  | {
      readonly type: "chunk_flushed";
      readonly sessionId: string;
      readonly track: DualTrackRole;
      readonly sequence: number;
      readonly granulePosition: number;
      readonly durationMs: number;
      readonly byteLength: number;
      readonly timestampMs: number;
    }
  | {
      readonly type: "sealed";
      readonly sessionId: string;
      readonly durationMs: number;
      readonly tracks: readonly SealedTrackTelemetry[];
      readonly recovered: boolean;
      readonly discardedTempFiles: number;
      readonly discardedCorruptSegments: number;
      readonly timestampMs: number;
    }
  | {
      readonly type: "error";
      readonly sessionId?: string;
      readonly code: string;
      readonly message: string;
      readonly recoverable: boolean;
      readonly timestampMs: number;
    };

export type StoredTrackSummary = {
  readonly trackRole: DualTrackRole;
  readonly blobId: BlobId;
  readonly byteLength: number;
  readonly durationMs: number;
  readonly waveformPeaks: WaveformPeaks;
};

export type SealedCaptureOutcome = {
  readonly sessionId: string;
  readonly recordingId: string;
  readonly durationMs: number;
  readonly tracks: readonly StoredTrackSummary[];
  readonly recovered: boolean;
  readonly discardedTempFiles: number;
  readonly discardedCorruptSegments: number;
};

export type FailedRecoverySession = {
  readonly sessionDir: string;
  readonly error: CaptureSupervisorError;
};

export type CaptureRecoverySummary = {
  readonly recovered: readonly SealedCaptureOutcome[];
  readonly failed: readonly FailedRecoverySession[];
};

export type StartupRecoveryState =
  | { readonly status: "pending" }
  | {
      readonly status: "completed";
      readonly summary: CaptureRecoverySummary;
    }
  | {
      readonly status: "failed";
      readonly error: CaptureSupervisorError;
    };

export type CaptureLifecycleState =
  | { readonly status: "Idle" }
  | {
      readonly status: "Starting";
      readonly sessionId: string;
    }
  | {
      readonly status: "Recording";
      readonly sessionId: string;
      readonly sessionDir: string;
      readonly title: string;
      readonly mode: CaptureBackendMode;
      readonly startedAtMs: number;
      readonly flushIntervalMs: number;
      readonly platform: DesktopPlatform;
      readonly latestVu: DualTrackVu | undefined;
      readonly flushedChunks: number;
    }
  | {
      readonly status: "Sealed";
      readonly sessionId: string;
      readonly recordingId: string;
      readonly sealedAtMs: number;
      readonly durationMs: number;
      readonly tracks: readonly StoredTrackSummary[];
    }
  | {
      readonly status: "Failed";
      readonly sessionId: string;
      readonly code: string;
      readonly message: string;
      readonly failedAtMs: number;
    };

export type CaptureStateEvent =
  | {
      readonly kind: "reserve-start";
      readonly sessionId: string;
    }
  | {
      readonly kind: "start";
      readonly sessionId: string;
      readonly sessionDir: string;
      readonly title: string;
      readonly mode: CaptureBackendMode;
      readonly startedAtMs: number;
      readonly flushIntervalMs: number;
      readonly platform: DesktopPlatform;
    }
  | { readonly kind: "vu"; readonly vu: DualTrackVu }
  | { readonly kind: "chunk-flushed" }
  | {
      readonly kind: "seal";
      readonly recordingId: string;
      readonly sealedAtMs: number;
      readonly durationMs: number;
      readonly tracks: readonly StoredTrackSummary[];
    }
  | {
      readonly kind: "fail";
      readonly code: string;
      readonly message: string;
      readonly failedAtMs: number;
    }
  | { readonly kind: "reset" };

export type CaptureSupervisorError =
  | {
      readonly kind: "invalid-transition";
      readonly from: CaptureLifecycleState["status"];
      readonly event: CaptureStateEvent["kind"];
    }
  | { readonly kind: "already-recording"; readonly sessionId: string }
  | { readonly kind: "capture-backend-unavailable"; readonly message: string }
  | {
      readonly kind: "invalid-flush-interval";
      readonly flushIntervalMs: number;
    }
  | { readonly kind: "invalid-input"; readonly message: string }
  | { readonly kind: "telemetry-parse-error"; readonly message: string }
  | {
      readonly kind: "helper-error";
      readonly code: string;
      readonly message: string;
    }
  | { readonly kind: "invalid-audio"; readonly message: string }
  | { readonly kind: "storage-error"; readonly message: string };

export function recordingSourceForPlatform(
  platform: DesktopPlatform,
): RecordingSource {
  switch (platform) {
    case "darwin":
      return "desktop_macos";
    case "win32":
      return "desktop_windows";
    case "linux":
      return "desktop_linux";
    default: {
      const unhandled: never = platform;
      return unhandled;
    }
  }
}

export function transitionCaptureState(
  state: CaptureLifecycleState,
  event: CaptureStateEvent,
): Result<CaptureLifecycleState, CaptureSupervisorError> {
  switch (state.status) {
    case "Idle":
      if (event.kind === "reserve-start") {
        return ok({ status: "Starting", sessionId: event.sessionId });
      }
      if (event.kind === "start") {
        return ok({
          status: "Recording",
          sessionId: event.sessionId,
          sessionDir: event.sessionDir,
          title: event.title,
          mode: event.mode,
          startedAtMs: event.startedAtMs,
          flushIntervalMs: event.flushIntervalMs,
          platform: event.platform,
          latestVu: undefined,
          flushedChunks: 0,
        });
      }
      if (event.kind === "reset") {
        return ok(state);
      }
      return err({
        kind: "invalid-transition",
        from: state.status,
        event: event.kind,
      });

    case "Starting":
      if (event.kind === "start") {
        return ok({
          status: "Recording",
          sessionId: event.sessionId,
          sessionDir: event.sessionDir,
          title: event.title,
          mode: event.mode,
          startedAtMs: event.startedAtMs,
          flushIntervalMs: event.flushIntervalMs,
          platform: event.platform,
          latestVu: undefined,
          flushedChunks: 0,
        });
      }
      if (event.kind === "fail") {
        return ok({
          status: "Failed",
          sessionId: state.sessionId,
          code: event.code,
          message: event.message,
          failedAtMs: event.failedAtMs,
        });
      }
      if (event.kind === "reset") {
        return ok({ status: "Idle" });
      }
      if (event.kind === "reserve-start") {
        return err({ kind: "already-recording", sessionId: state.sessionId });
      }
      return err({
        kind: "invalid-transition",
        from: state.status,
        event: event.kind,
      });

    case "Recording":
      switch (event.kind) {
        case "vu":
          return ok({ ...state, latestVu: event.vu });
        case "chunk-flushed":
          return ok({ ...state, flushedChunks: state.flushedChunks + 1 });
        case "seal":
          return ok({
            status: "Sealed",
            sessionId: state.sessionId,
            recordingId: event.recordingId,
            sealedAtMs: event.sealedAtMs,
            durationMs: event.durationMs,
            tracks: event.tracks,
          });
        case "fail":
          return ok({
            status: "Failed",
            sessionId: state.sessionId,
            code: event.code,
            message: event.message,
            failedAtMs: event.failedAtMs,
          });
        case "reset":
          return ok({ status: "Idle" });
        case "reserve-start":
        case "start":
          return err({ kind: "already-recording", sessionId: state.sessionId });
        default: {
          const exhaustive: never = event;
          return exhaustive;
        }
      }

    case "Sealed":
    case "Failed":
      if (event.kind === "reset") {
        return ok({ status: "Idle" });
      }
      if (event.kind === "reserve-start") {
        return ok({ status: "Starting", sessionId: event.sessionId });
      }
      if (event.kind === "start") {
        return ok({
          status: "Recording",
          sessionId: event.sessionId,
          sessionDir: event.sessionDir,
          title: event.title,
          mode: event.mode,
          startedAtMs: event.startedAtMs,
          flushIntervalMs: event.flushIntervalMs,
          platform: event.platform,
          latestVu: undefined,
          flushedChunks: 0,
        });
      }
      return err({
        kind: "invalid-transition",
        from: state.status,
        event: event.kind,
      });

    default: {
      const unhandled: never = state;
      return unhandled;
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseDualTrackRole(value: unknown): DualTrackRole | undefined {
  switch (value) {
    case "local_mic":
    case "system_audio":
      return value;
    default:
      return undefined;
  }
}

function parseBackendMode(value: unknown): CaptureBackendMode | undefined {
  switch (value) {
    case "auto":
    case "process-tap":
    case "screen-capture-kit":
    case "synthetic":
      return value;
    default:
      return undefined;
  }
}

function parseTrackVu(value: unknown): TrackVuLevel | undefined {
  if (!isRecord(value)) return undefined;
  const track = parseDualTrackRole(value["track"]);
  const rms = value["rms"];
  const peak = value["peak"];
  const clipping = value["clipping"];
  if (
    track === undefined ||
    typeof rms !== "number" ||
    !Number.isFinite(rms) ||
    typeof peak !== "number" ||
    !Number.isFinite(peak) ||
    typeof clipping !== "boolean"
  ) {
    return undefined;
  }
  return {
    track,
    rms: Math.min(1, Math.max(0, rms)),
    peak: Math.min(1, Math.max(0, peak)),
    clipping,
  };
}

function parseSealedTrack(value: unknown): SealedTrackTelemetry | undefined {
  if (!isRecord(value)) return undefined;
  const trackRole = parseDualTrackRole(value["trackRole"]);
  const filePath = value["filePath"];
  const byteLength = value["byteLength"];
  const durationMs = value["durationMs"];
  const sampleRate = value["sampleRate"];
  const channelCount = value["channelCount"];
  const rawPeaks = value["waveformPeaks"];
  if (
    trackRole === undefined ||
    typeof filePath !== "string" ||
    filePath.length === 0 ||
    typeof byteLength !== "number" ||
    !Number.isInteger(byteLength) ||
    byteLength <= 0 ||
    typeof durationMs !== "number" ||
    !Number.isInteger(durationMs) ||
    durationMs < 0 ||
    typeof sampleRate !== "number" ||
    !Number.isInteger(sampleRate) ||
    sampleRate <= 0 ||
    typeof channelCount !== "number" ||
    !Number.isInteger(channelCount) ||
    channelCount < 1 ||
    !Array.isArray(rawPeaks)
  ) {
    return undefined;
  }
  const waveformPeaks: number[] = [];
  for (const item of rawPeaks) {
    if (typeof item !== "number" || !Number.isFinite(item)) {
      return undefined;
    }
    waveformPeaks.push(Math.min(1, Math.max(0, item)));
  }
  return {
    trackRole,
    filePath,
    byteLength,
    durationMs,
    sampleRate,
    channelCount,
    waveformPeaks,
  };
}

export function parseCaptureTelemetryLine(
  line: string,
): Result<CaptureTelemetryEvent, CaptureSupervisorError> {
  const trimmed = line.trim();
  if (trimmed.length === 0) {
    return err({
      kind: "telemetry-parse-error",
      message: "Empty telemetry line",
    });
  }
  let raw: unknown;
  try {
    raw = JSON.parse(trimmed);
  } catch {
    return err({
      kind: "telemetry-parse-error",
      message: "Telemetry line is not valid JSON",
    });
  }
  if (!isRecord(raw)) {
    return err({
      kind: "telemetry-parse-error",
      message: "Telemetry line must be a JSON object",
    });
  }
  const type = raw["type"];
  const timestampMs = raw["timestampMs"];
  if (typeof timestampMs !== "number" || !Number.isFinite(timestampMs)) {
    return err({
      kind: "telemetry-parse-error",
      message: "Telemetry timestampMs must be a finite number",
    });
  }

  switch (type) {
    case "ready": {
      const sessionId = raw["sessionId"];
      const mode = parseBackendMode(raw["mode"]);
      const flushIntervalMs = raw["flushIntervalMs"];
      if (
        typeof sessionId !== "string" ||
        mode === undefined ||
        typeof flushIntervalMs !== "number" ||
        !Number.isInteger(flushIntervalMs)
      ) {
        return err({
          kind: "telemetry-parse-error",
          message: "Incomplete ready telemetry event",
        });
      }
      return ok({
        type: "ready",
        sessionId,
        mode,
        flushIntervalMs,
        timestampMs,
      });
    }
    case "status": {
      const state = raw["state"];
      const sessionId = raw["sessionId"];
      const mode = parseBackendMode(raw["mode"]);
      const flushIntervalMs = raw["flushIntervalMs"];
      if (
        typeof state !== "string" ||
        typeof sessionId !== "string" ||
        mode === undefined ||
        typeof flushIntervalMs !== "number" ||
        !Number.isInteger(flushIntervalMs)
      ) {
        return err({
          kind: "telemetry-parse-error",
          message: "Incomplete status telemetry event",
        });
      }
      return ok({
        type: "status",
        state,
        sessionId,
        mode,
        flushIntervalMs,
        timestampMs,
      });
    }
    case "vu": {
      const sessionId = raw["sessionId"];
      const localMic = parseTrackVu(raw["localMic"]);
      const systemAudio = parseTrackVu(raw["systemAudio"]);
      if (
        typeof sessionId !== "string" ||
        localMic === undefined ||
        systemAudio === undefined
      ) {
        return err({
          kind: "telemetry-parse-error",
          message: "Incomplete vu telemetry event",
        });
      }
      return ok({
        type: "vu",
        sessionId,
        localMic,
        systemAudio,
        timestampMs,
      });
    }
    case "chunk_flushed": {
      const sessionId = raw["sessionId"];
      const track = parseDualTrackRole(raw["track"]);
      const sequence = raw["sequence"];
      const granulePosition = raw["granulePosition"];
      const durationMs = raw["durationMs"];
      const byteLength = raw["byteLength"];
      if (
        typeof sessionId !== "string" ||
        track === undefined ||
        typeof sequence !== "number" ||
        !Number.isInteger(sequence) ||
        typeof granulePosition !== "number" ||
        !Number.isFinite(granulePosition) ||
        typeof durationMs !== "number" ||
        !Number.isFinite(durationMs) ||
        typeof byteLength !== "number" ||
        !Number.isInteger(byteLength)
      ) {
        return err({
          kind: "telemetry-parse-error",
          message: "Incomplete chunk_flushed telemetry event",
        });
      }
      return ok({
        type: "chunk_flushed",
        sessionId,
        track,
        sequence,
        granulePosition,
        durationMs,
        byteLength,
        timestampMs,
      });
    }
    case "sealed": {
      const sessionId = raw["sessionId"];
      const durationMs = raw["durationMs"];
      const rawTracks = raw["tracks"];
      const recovered = raw["recovered"];
      const discardedTempFiles = raw["discardedTempFiles"] ?? 0;
      const discardedCorruptSegments = raw["discardedCorruptSegments"] ?? 0;
      if (
        typeof sessionId !== "string" ||
        typeof durationMs !== "number" ||
        !Number.isInteger(durationMs) ||
        !Array.isArray(rawTracks) ||
        typeof recovered !== "boolean" ||
        typeof discardedTempFiles !== "number" ||
        typeof discardedCorruptSegments !== "number"
      ) {
        return err({
          kind: "telemetry-parse-error",
          message: "Incomplete sealed telemetry event",
        });
      }
      const tracks: SealedTrackTelemetry[] = [];
      for (const item of rawTracks) {
        const parsed = parseSealedTrack(item);
        if (parsed === undefined) {
          return err({
            kind: "telemetry-parse-error",
            message: "Invalid track entry in sealed telemetry event",
          });
        }
        tracks.push(parsed);
      }
      return ok({
        type: "sealed",
        sessionId,
        durationMs,
        tracks,
        recovered,
        discardedTempFiles,
        discardedCorruptSegments,
        timestampMs,
      });
    }
    case "error": {
      const sessionId = raw["sessionId"];
      const code = raw["code"];
      const message = raw["message"];
      const recoverable = raw["recoverable"];
      if (
        (sessionId !== undefined && typeof sessionId !== "string") ||
        typeof code !== "string" ||
        typeof message !== "string" ||
        typeof recoverable !== "boolean"
      ) {
        return err({
          kind: "telemetry-parse-error",
          message: "Incomplete error telemetry event",
        });
      }
      return ok({
        type: "error",
        ...(sessionId !== undefined ? { sessionId } : {}),
        code,
        message,
        recoverable,
        timestampMs,
      });
    }
    default:
      return err({
        kind: "telemetry-parse-error",
        message: `Unknown telemetry event type ${String(type)}`,
      });
  }
}

export type CaptureProcessStartRequest = {
  readonly sessionId: string;
  readonly sessionDir: string;
  readonly mode: CaptureBackendMode;
  readonly flushIntervalMs: number;
  readonly durationMs?: number;
  readonly onEvent: (event: CaptureTelemetryEvent) => void;
};

export type ActiveCaptureHandle = {
  readonly stopAndSeal: () => Promise<
    Result<
      Extract<CaptureTelemetryEvent, { readonly type: "sealed" }>,
      CaptureSupervisorError
    >
  >;
  readonly killAbruptly: () => Promise<void>;
};

export type CaptureProcessRunner = {
  readonly start: (
    request: CaptureProcessStartRequest,
  ) => Promise<Result<ActiveCaptureHandle, CaptureSupervisorError>>;
  readonly recover: (
    sessionDir: string,
  ) => Promise<
    Result<
      Extract<CaptureTelemetryEvent, { readonly type: "sealed" }>,
      CaptureSupervisorError
    >
  >;
};
