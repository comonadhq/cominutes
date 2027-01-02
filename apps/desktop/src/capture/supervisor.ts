import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import {
  link,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rm,
  rmdir,
  unlink,
  type FileHandle,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  DEFAULT_RECORDING_POLICY,
  MAX_WAVEFORM_BUCKETS,
  computeWaveformPeaks,
  err,
  ok,
  type BlobStore,
  type Result,
  type VaultRepository,
} from "@cominutes/core";
import { canonicalScopePath } from "../scope-path";
import { isTerminalCaptureError } from "../shared-constants";
import { verifyOggOpusBytes } from "./ogg";
import {
  MAX_CAPTURE_FLUSH_INTERVAL_MS,
  recordingSourceForPlatform,
  transitionCaptureState,
  type ActiveCaptureHandle,
  type CaptureBackendMode,
  type CaptureLifecycleState,
  type CaptureProcessRunner,
  type CaptureRecoverySummary,
  type CaptureSupervisorError,
  type CaptureTelemetryEvent,
  type DesktopPlatform,
  type FailedRecoverySession,
  type SealedCaptureOutcome,
  type SealedTrackTelemetry,
  type StartupRecoveryState,
  type StoredTrackSummary,
} from "./types";

export type {
  CaptureRecoverySummary,
  FailedRecoverySession,
  SealedCaptureOutcome,
  StartupRecoveryState,
} from "./types";

export type StartRecordingInput = {
  readonly sessionId: string;
  readonly title: string;
  readonly mode?: CaptureBackendMode;
  readonly flushIntervalMs?: number;
  readonly durationMs?: number;
};

export type DesktopCaptureSupervisorDeps = {
  readonly blobStore: BlobStore;
  readonly vault: VaultRepository;
  readonly stagingRootDir: string;
  readonly platform: DesktopPlatform;
  readonly macosRunner?: CaptureProcessRunner;
  readonly runner?: CaptureProcessRunner;
  readonly nowMs?: () => number;
  readonly isProcessAlive?: (pid: number) => boolean;
  readonly onSessionReset?: () => void;
  readonly clearSessionMoments?: (
    recordingId: string,
  ) => Promise<Result<unknown, { readonly message: string }>>;
  readonly onTelemetry?: (event: CaptureTelemetryEvent) => void;
  readonly onReadyForTranscription?: (
    recordingId: string,
  ) => Promise<Result<void, string>> | Result<void, string>;
};

export type DesktopCaptureSupervisor = {
  readonly activeTokenFor: (sessionId: string) => number | undefined;
  readonly getState: () => CaptureLifecycleState;
  readonly getStartupRecovery: () => StartupRecoveryState;
  readonly hasActiveOrPendingCapture: () => boolean;
  readonly startRecording: (
    input: StartRecordingInput,
  ) => Promise<Result<CaptureLifecycleState, CaptureSupervisorError>>;
  readonly stopRecording: () => Promise<
    Result<SealedCaptureOutcome, CaptureSupervisorError>
  >;
  readonly shutdownForQuit: (timeoutMs?: number) => Promise<void>;
  readonly simulateCrashForTest: () => Promise<void>;
  readonly recoverInterruptedSessions: () => Promise<
    Result<CaptureRecoverySummary, CaptureSupervisorError>
  >;
};

const SAFE_SESSION_ID_RE = /^[a-zA-Z0-9._-]{1,128}$/;
const MAX_POSIX_PID = 0x7fff_ffff;
const DEFAULT_QUIT_SHUTDOWN_TIMEOUT_MS = 10_000;

const sharedLiveSessionsByRoot = new Map<string, Set<string>>();
const sharedRecoveringSessionsByRoot = new Map<string, Set<string>>();

export function hasLiveCapture(stagingRoot: string) {
  return sharedLiveSessionsByRoot.has(canonicalScopePath(stagingRoot));
}

function hasSharedSession(
  registry: ReadonlyMap<string, ReadonlySet<string>>,
  rootKey: string,
  sessionId: string,
): boolean {
  return registry.get(rootKey)?.has(sessionId) === true;
}

function addSharedSession(
  registry: Map<string, Set<string>>,
  rootKey: string,
  sessionId: string,
): void {
  let sessions = registry.get(rootKey);
  if (sessions === undefined) {
    sessions = new Set<string>();
    registry.set(rootKey, sessions);
  }
  sessions.add(sessionId);
}

function removeSharedSession(
  registry: Map<string, Set<string>>,
  rootKey: string,
  sessionId: string,
): void {
  const sessions = registry.get(rootKey);
  if (sessions === undefined) return;
  sessions.delete(sessionId);
  if (sessions.size === 0) {
    registry.delete(rootKey);
  }
}

function defaultIsProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > MAX_POSIX_PID) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (cause) {
    return readNodeErrorCode(cause) === "EPERM";
  }
}

function recordingIdForSession(sessionId: string): string {
  return `capture:${sessionId}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readNodeErrorCode(cause: unknown): string | undefined {
  if (!isRecord(cause)) return undefined;
  const code = cause["code"];
  return typeof code === "string" ? code : undefined;
}

function supervisorErrorMessage(error: CaptureSupervisorError): string {
  switch (error.kind) {
    case "helper-error":
      return error.message;
    case "capture-backend-unavailable":
    case "invalid-input":
    case "telemetry-parse-error":
    case "invalid-audio":
    case "storage-error":
      return error.message;
    case "already-recording":
      return `Capture session ${error.sessionId} is already active`;
    case "invalid-flush-interval":
      return `Invalid capture flush interval ${error.flushIntervalMs} ms`;
    case "invalid-transition":
      return `Invalid capture transition from ${error.from} on ${error.event}`;
    default: {
      const exhaustive: never = error;
      return exhaustive;
    }
  }
}

function isTerminalErrorEvent(
  event: Extract<CaptureTelemetryEvent, { readonly type: "error" }>,
): boolean {
  return isTerminalCaptureError(event.code, event.recoverable);
}

type DesktopSessionMeta = {
  readonly sessionId: string;
  readonly title: string;
  readonly platform: DesktopPlatform;
  readonly startedAtMs: number;
  readonly ownerPid?: number;
};

function parseDesktopSessionMeta(raw: string): DesktopSessionMeta | undefined {
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isRecord(decoded)) return undefined;
  const sessionId = decoded["sessionId"];
  const title = decoded["title"];
  const platform = decoded["platform"];
  const startedAtMs = decoded["startedAtMs"];
  const rawOwnerPid = decoded["ownerPid"];
  if (
    typeof sessionId !== "string" ||
    typeof title !== "string" ||
    (platform !== "darwin" && platform !== "win32" && platform !== "linux") ||
    typeof startedAtMs !== "number" ||
    !Number.isFinite(startedAtMs)
  ) {
    return undefined;
  }
  if (rawOwnerPid !== undefined) {
    if (
      typeof rawOwnerPid !== "number" ||
      !Number.isSafeInteger(rawOwnerPid) ||
      rawOwnerPid <= 0
    ) {
      return undefined;
    }
    return { sessionId, title, platform, startedAtMs, ownerPid: rawOwnerPid };
  }
  return { sessionId, title, platform, startedAtMs };
}

async function readDesktopSessionMetaSafe(
  sessionDir: string,
): Promise<DesktopSessionMeta | undefined> {
  const metaPath = join(sessionDir, "desktop-session.json");
  let metaStat: Awaited<ReturnType<typeof lstat>>;
  try {
    metaStat = await lstat(metaPath);
  } catch {
    return undefined;
  }
  if (metaStat.isSymbolicLink() || !metaStat.isFile()) {
    return undefined;
  }
  let handle: FileHandle | undefined;
  try {
    const noFollowFlag =
      typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0;
    handle = await open(metaPath, fsConstants.O_RDONLY | noFollowFlag);
    const openedStat = await handle.stat();
    if (!openedStat.isFile()) {
      return undefined;
    }
    const raw = await handle.readFile({ encoding: "utf8" });
    return parseDesktopSessionMeta(raw);
  } catch {
    return undefined;
  } finally {
    if (handle !== undefined) {
      await handle.close().catch(() => undefined);
    }
  }
}

export function createDesktopCaptureSupervisor(
  deps: DesktopCaptureSupervisorDeps,
): DesktopCaptureSupervisor {
  const normalizedStagingRoot = resolve(deps.stagingRootDir);
  const nowMs = deps.nowMs ?? (() => Date.now());
  const isProcessAlive = deps.isProcessAlive ?? defaultIsProcessAlive;
  let state: CaptureLifecycleState = { status: "Idle" };
  let activeHandle: ActiveCaptureHandle | undefined;
  let stoppingHandle: ActiveCaptureHandle | undefined;
  let nextSessionToken = 0;
  let sealedToken: number | undefined;
  let activeSessionToken: number | undefined;
  let stateSessionToken: number | undefined;
  let lastRecoveryState: StartupRecoveryState = { status: "pending" };
  const liveSessionIds = new Map<
    string,
    { readonly rootKey: string; readonly token: number }
  >();
  const recoveringSessionIds = new Set<string>();
  let stoppingSessionId: string | undefined;
  let stoppingSessionToken: number | undefined;
  let inFlightStart:
    Promise<Result<CaptureLifecycleState, CaptureSupervisorError>> | undefined;
  let inFlightStop:
    Promise<Result<SealedCaptureOutcome, CaptureSupervisorError>> | undefined;
  let shuttingDown = false;
  let shutdownTimedOut = false;
  let inFlightShutdown: Promise<void> | undefined;

  function currentState(): CaptureLifecycleState {
    return state;
  }

  function registerLiveSession(
    sessionId: string,
    rootKey: string,
    token: number,
  ): void {
    liveSessionIds.set(sessionId, { rootKey, token });
    addSharedSession(sharedLiveSessionsByRoot, rootKey, sessionId);
  }

  function releaseLiveSession(sessionId: string, expectedToken?: number): void {
    const existing = liveSessionIds.get(sessionId);
    if (existing === undefined) return;
    if (expectedToken !== undefined && existing.token !== expectedToken) {
      return;
    }
    liveSessionIds.delete(sessionId);
    removeSharedSession(sharedLiveSessionsByRoot, existing.rootKey, sessionId);
  }

  function isSessionProtectedFromRecovery(
    entryName: string,
    rootKey: string,
  ): boolean {
    return (
      liveSessionIds.has(entryName) ||
      recoveringSessionIds.has(entryName) ||
      stoppingSessionId === entryName ||
      ((state.status === "Starting" || state.status === "Recording") &&
        state.sessionId === entryName) ||
      hasSharedSession(sharedLiveSessionsByRoot, rootKey, entryName) ||
      hasSharedSession(sharedRecoveringSessionsByRoot, rootKey, entryName)
    );
  }

  function isOwnedByLiveExternalProcess(
    meta: DesktopSessionMeta | undefined,
  ): boolean {
    if (meta?.ownerPid === undefined || meta.ownerPid === process.pid) {
      return false;
    }
    return isProcessAlive(meta.ownerPid);
  }

  function resolveCaptureRunner(): Result<
    CaptureProcessRunner,
    CaptureSupervisorError
  > {
    if (deps.platform === "darwin" && deps.macosRunner !== undefined) {
      return ok(deps.macosRunner);
    }
    if (deps.runner !== undefined) {
      return ok(deps.runner);
    }
    return err({
      kind: "capture-backend-unavailable",
      message: `Native audio capture helper is unavailable on ${deps.platform}; synthetic fallback is disabled in production`,
    });
  }

  async function ingestSealedTracks(input: {
    readonly sessionId: string;
    readonly title: string;
    readonly platform: DesktopPlatform;
    readonly startedAtMs: number;
    readonly durationMs: number;
    readonly tracks: readonly SealedTrackTelemetry[];
    readonly recovered: boolean;
    readonly discardedTempFiles: number;
    readonly discardedCorruptSegments: number;
  }): Promise<Result<SealedCaptureOutcome, CaptureSupervisorError>> {
    if (input.tracks.length === 0) {
      return err({
        kind: "invalid-audio",
        message: "Sealed capture produced zero audio tracks",
      });
    }

    const createdAtMs = nowMs();
    const storedTracks: StoredTrackSummary[] = [];

    for (const track of input.tracks) {
      let bytes: Uint8Array;
      try {
        bytes = new Uint8Array(await readFile(track.filePath));
      } catch (cause) {
        return err({
          kind: "storage-error",
          message: `Failed to read sealed track ${track.trackRole}: ${cause instanceof Error ? cause.message : String(cause)}`,
        });
      }

      const verifiedOgg = verifyOggOpusBytes(bytes);
      if (!verifiedOgg.ok) {
        return err({
          kind: "invalid-audio",
          message: `Track ${track.trackRole} failed Ogg Opus verification: ${verifiedOgg.error.message}`,
        });
      }

      const putRes = await deps.blobStore.putBlob({ chunks: [bytes] });
      if (!putRes.ok) {
        return err({
          kind: "storage-error",
          message: `Failed to store blob for ${track.trackRole}: ${putRes.error.kind}`,
        });
      }

      const recordBlobRes = await deps.vault.recordBlob(
        putRes.value,
        createdAtMs,
      );
      if (!recordBlobRes.ok) {
        return err({
          kind: "storage-error",
          message: `Failed to index blob for ${track.trackRole}: ${recordBlobRes.error.kind}`,
        });
      }

      const samplesForPeaks =
        track.waveformPeaks.length > 0 ? track.waveformPeaks : [0];
      const bucketCount = Math.min(
        MAX_WAVEFORM_BUCKETS,
        Math.max(1, samplesForPeaks.length),
      );
      const peaksRes = computeWaveformPeaks(samplesForPeaks, bucketCount);
      if (!peaksRes.ok) {
        return err({
          kind: "invalid-audio",
          message: peaksRes.error.message,
        });
      }

      storedTracks.push({
        trackRole: track.trackRole,
        blobId: putRes.value.blobId,
        byteLength: putRes.value.byteLength,
        durationMs: Math.max(track.durationMs, verifiedOgg.value.durationMs),
        waveformPeaks: peaksRes.value,
      });
    }

    const recordingId = recordingIdForSession(input.sessionId);
    const existing = await deps.vault.getRecording(recordingId);
    if (!existing.ok) {
      if (existing.error.kind !== "not-found") {
        return err({
          kind: "storage-error",
          message: `Vault lookup failed: ${existing.error.kind}`,
        });
      }
      const created = await deps.vault.createRecording({
        recordingId,
        title: input.title,
        source: recordingSourceForPlatform(input.platform),
        policy: DEFAULT_RECORDING_POLICY,
        durationMs: Math.max(0, input.durationMs),
        createdAtMs: input.startedAtMs,
      });
      if (!created.ok) {
        return err({
          kind: "storage-error",
          message: `Failed to create recording ${recordingId}: ${created.error.kind}`,
        });
      }
    }

    for (const stored of storedTracks) {
      const attached = await deps.vault.attachTrack({
        recordingId,
        trackRole: stored.trackRole,
        blobId: stored.blobId,
        waveformPeaks: stored.waveformPeaks,
      });
      if (!attached.ok) {
        return err({
          kind: "storage-error",
          message: `Failed to attach track ${stored.trackRole}: ${attached.error.kind}`,
        });
      }
    }

    if (deps.onReadyForTranscription !== undefined) {
      const queued = await deps.onReadyForTranscription(recordingId);
      if (!queued.ok) {
        return err({
          kind: "storage-error",
          message: `Failed to enqueue transcription for ${recordingId}: ${queued.error}`,
        });
      }
    }

    return ok({
      sessionId: input.sessionId,
      recordingId,
      durationMs: input.durationMs,
      tracks: storedTracks,
      recovered: input.recovered,
      discardedTempFiles: input.discardedTempFiles,
      discardedCorruptSegments: input.discardedCorruptSegments,
    });
  }

  function hasActiveOrPendingCapture(): boolean {
    return (
      state.status === "Starting" ||
      state.status === "Recording" ||
      inFlightStart !== undefined ||
      inFlightStop !== undefined
    );
  }

  async function startRecording(
    input: StartRecordingInput,
  ): Promise<Result<CaptureLifecycleState, CaptureSupervisorError>> {
    if (shuttingDown) {
      return err({
        kind: "helper-error",
        code: "shutting_down",
        message: "Capture supervisor is shutting down",
      });
    }
    if (stoppingSessionId !== undefined) {
      return err({
        kind: "already-recording",
        sessionId: stoppingSessionId,
      });
    }
    if (state.status === "Starting" || state.status === "Recording") {
      return err({
        kind: "already-recording",
        sessionId: state.sessionId,
      });
    }

    const sessionId = input.sessionId.trim();
    if (
      !SAFE_SESSION_ID_RE.test(sessionId) ||
      sessionId === "." ||
      sessionId === ".."
    ) {
      return err({
        kind: "invalid-input",
        message:
          "sessionId must be 1-128 alphanumeric, dot, underscore, or dash characters and must not be '.' or '..'",
      });
    }
    const title = input.title.trim();
    if (title.length === 0) {
      return err({
        kind: "invalid-input",
        message: "Recording title must not be empty",
      });
    }
    const flushIntervalMs =
      input.flushIntervalMs ?? MAX_CAPTURE_FLUSH_INTERVAL_MS;
    if (
      !Number.isInteger(flushIntervalMs) ||
      flushIntervalMs < 1 ||
      flushIntervalMs > MAX_CAPTURE_FLUSH_INTERVAL_MS
    ) {
      return err({
        kind: "invalid-flush-interval",
        flushIntervalMs,
      });
    }

    const runnerRes = resolveCaptureRunner();
    if (!runnerRes.ok) return runnerRes;

    const previousState = state;
    const previousStateSessionToken = stateSessionToken;
    const reserved = transitionCaptureState(state, {
      kind: "reserve-start",
      sessionId,
    });
    if (!reserved.ok) return reserved;
    state = reserved.value;
    const sessionToken = ++nextSessionToken;
    activeSessionToken = sessionToken;
    stateSessionToken = sessionToken;
    deps.onSessionReset?.();

    const rollbackStartState = (): void => {
      if (activeSessionToken === sessionToken) {
        activeSessionToken = undefined;
      }
      if (
        stateSessionToken === sessionToken &&
        state.status === "Starting" &&
        state.sessionId === sessionId
      ) {
        state = previousState;
        stateSessionToken = previousStateSessionToken;
      }
    };

    const initialRootKey = canonicalScopePath(normalizedStagingRoot);
    if (
      recoveringSessionIds.has(sessionId) ||
      liveSessionIds.has(sessionId) ||
      hasSharedSession(
        sharedRecoveringSessionsByRoot,
        initialRootKey,
        sessionId,
      ) ||
      hasSharedSession(sharedLiveSessionsByRoot, initialRootKey, sessionId)
    ) {
      rollbackStartState();
      return err({
        kind: "storage-error",
        message: `Capture session ${sessionId} is currently active or being recovered`,
      });
    }

    const mode = input.mode ?? "auto";
    const startedAtMs = nowMs();
    const sessionDir = join(normalizedStagingRoot, sessionId);

    const recordingStateRes = transitionCaptureState(state, {
      kind: "start",
      sessionId,
      sessionDir,
      title,
      mode,
      startedAtMs,
      flushIntervalMs,
      platform: deps.platform,
    });
    if (!recordingStateRes.ok) {
      rollbackStartState();
      return recordingStateRes;
    }

    registerLiveSession(sessionId, initialRootKey, sessionToken);
    let handedOffToRecording = false;
    let sessionTerminated = false;
    const bufferedStartTelemetry: CaptureTelemetryEvent[] = [];
    let startSettled = false;
    let startTask:
      | Promise<Result<CaptureLifecycleState, CaptureSupervisorError>>
      | undefined;

    startTask = (async (): Promise<
      Result<CaptureLifecycleState, CaptureSupervisorError>
    > => {
      try {
        let existingRecording: Awaited<
          ReturnType<VaultRepository["getRecording"]>
        >;
        try {
          existingRecording = await deps.vault.getRecording(
            recordingIdForSession(sessionId),
          );
        } catch (cause) {
          rollbackStartState();
          return err({
            kind: "storage-error",
            message: `Failed to check vault for existing session ${sessionId}: ${cause instanceof Error ? cause.message : String(cause)}`,
          });
        }
        if (existingRecording.ok) {
          rollbackStartState();
          return err({
            kind: "storage-error",
            message: `Capture recording already exists for session ${sessionId}; choose a new sessionId`,
          });
        }
        if (existingRecording.error.kind !== "not-found") {
          rollbackStartState();
          return err({
            kind: "storage-error",
            message: `Vault lookup failed for session ${sessionId}: ${existingRecording.error.kind}`,
          });
        }
        if (shutdownTimedOut) {
          return err({
            kind: "helper-error",
            code: "shutdown_timeout",
            message: "Capture shutdown timed out before recording started",
          });
        }

        try {
          await mkdir(normalizedStagingRoot, { recursive: true, mode: 0o700 });
        } catch (cause) {
          rollbackStartState();
          return err({
            kind: "storage-error",
            message: `Failed to initialize capture staging root: ${cause instanceof Error ? cause.message : String(cause)}`,
          });
        }

        const postMkdirRootKey = canonicalScopePath(normalizedStagingRoot);
        if (postMkdirRootKey !== initialRootKey) {
          if (
            hasSharedSession(
              sharedRecoveringSessionsByRoot,
              postMkdirRootKey,
              sessionId,
            ) ||
            hasSharedSession(
              sharedLiveSessionsByRoot,
              postMkdirRootKey,
              sessionId,
            )
          ) {
            rollbackStartState();
            return err({
              kind: "storage-error",
              message: `Capture session ${sessionId} is currently active or being recovered`,
            });
          }
          if (liveSessionIds.get(sessionId)?.token === sessionToken) {
            removeSharedSession(
              sharedLiveSessionsByRoot,
              initialRootKey,
              sessionId,
            );
            liveSessionIds.set(sessionId, {
              rootKey: postMkdirRootKey,
              token: sessionToken,
            });
            addSharedSession(
              sharedLiveSessionsByRoot,
              postMkdirRootKey,
              sessionId,
            );
          }
        }

        if (shutdownTimedOut) {
          return err({
            kind: "helper-error",
            code: "shutdown_timeout",
            message: "Capture shutdown timed out before recording started",
          });
        }

        const metaPath = join(sessionDir, "desktop-session.json");
        const tmpMetaPath = join(
          sessionDir,
          `.desktop-session.${randomUUID()}.tmp`,
        );
        let createdSessionDir = false;
        let createdTmpMetaFile = false;
        let abortedBeforePublish = false;
        try {
          await mkdir(sessionDir, { mode: 0o700 });
          createdSessionDir = true;
          const cleared = await deps.clearSessionMoments?.(
            recordingIdForSession(sessionId),
          );
          if (cleared && !cleared.ok) throw new Error(cleared.error.message);
          const meta: DesktopSessionMeta = {
            sessionId,
            title,
            platform: deps.platform,
            startedAtMs,
            ownerPid: process.pid,
          };
          const serializedMeta = JSON.stringify(meta);
          try {
            let metaHandle: FileHandle | undefined;
            let metaHandleClosed = false;
            try {
              metaHandle = await open(tmpMetaPath, "wx", 0o600);
              createdTmpMetaFile = true;
              await metaHandle.writeFile(serializedMeta, "utf8");
              metaHandleClosed = true;
              await metaHandle.close();
            } finally {
              if (metaHandle !== undefined && !metaHandleClosed) {
                metaHandleClosed = true;
                await metaHandle.close().catch(() => undefined);
              }
            }
            if (shutdownTimedOut) {
              abortedBeforePublish = true;
            } else {
              await link(tmpMetaPath, metaPath);
            }
          } finally {
            if (createdTmpMetaFile) {
              await unlink(tmpMetaPath).catch(() => undefined);
            }
          }
        } catch (cause) {
          if (createdSessionDir) {
            await rmdir(sessionDir).catch(() => undefined);
          }
          rollbackStartState();
          if (!createdSessionDir && readNodeErrorCode(cause) === "EEXIST") {
            return err({
              kind: "storage-error",
              message: `Capture staging directory already exists for session ${sessionId}; recover existing staged capture before reusing this sessionId`,
            });
          }
          return err({
            kind: "storage-error",
            message: `Failed to initialize capture staging directory: ${cause instanceof Error ? cause.message : String(cause)}`,
          });
        }

        if (abortedBeforePublish || shutdownTimedOut) {
          if (abortedBeforePublish && createdSessionDir) {
            await rmdir(sessionDir).catch(() => undefined);
          }
          return err({
            kind: "helper-error",
            code: "shutdown_timeout",
            message: "Capture shutdown timed out before recording started",
          });
        }

        let bufferedFlushes = 0;
        let bufferedVu:
          Extract<CaptureTelemetryEvent, { readonly type: "vu" }> | undefined;
        let bufferedTerminalError:
          | Extract<CaptureTelemetryEvent, { readonly type: "error" }>
          | undefined;

        const startReq = {
          sessionId,
          sessionDir,
          mode,
          flushIntervalMs,
          ...(input.durationMs !== undefined
            ? { durationMs: input.durationMs }
            : {}),
          onEvent(event: CaptureTelemetryEvent): void {
            const isCurrentActiveSession =
              !sessionTerminated &&
              bufferedTerminalError === undefined &&
              activeSessionToken === sessionToken &&
              (state.status === "Starting" || state.status === "Recording") &&
              state.sessionId === sessionId;
            if (!isCurrentActiveSession) {
              return;
            }
            if (
              event.sessionId !== undefined &&
              event.sessionId !== sessionId
            ) {
              return;
            }
            const forwardedEvent: CaptureTelemetryEvent =
              event.type === "error" && event.sessionId === undefined
                ? { ...event, sessionId }
                : event;
            const isStartingPhase =
              state.status === "Starting" && state.sessionId === sessionId;
            switch (event.type) {
              case "ready":
              case "status":
                if (isStartingPhase) {
                  bufferedStartTelemetry.push(forwardedEvent);
                  return;
                }
                break;
              case "vu":
                if (
                  state.status === "Recording" &&
                  state.sessionId === sessionId
                ) {
                  const updated = transitionCaptureState(state, {
                    kind: "vu",
                    vu: {
                      localMic: event.localMic,
                      systemAudio: event.systemAudio,
                      timestampMs: event.timestampMs,
                    },
                  });
                  if (updated.ok) state = updated.value;
                } else if (isStartingPhase) {
                  bufferedVu = event;
                  bufferedStartTelemetry.push(forwardedEvent);
                  return;
                }
                break;
              case "chunk_flushed":
                if (
                  state.status === "Recording" &&
                  state.sessionId === sessionId
                ) {
                  const updated = transitionCaptureState(state, {
                    kind: "chunk-flushed",
                  });
                  if (updated.ok) state = updated.value;
                } else if (isStartingPhase) {
                  bufferedFlushes += 1;
                  bufferedStartTelemetry.push(forwardedEvent);
                  return;
                }
                break;
              case "sealed":
                sealedToken = sessionToken;
                sessionTerminated = true;
                bufferedStartTelemetry.length = 0;
                break;
              case "error":
                if (isTerminalErrorEvent(event)) {
                  sessionTerminated = true;
                  bufferedStartTelemetry.length = 0;
                  if (
                    state.status === "Recording" &&
                    state.sessionId === sessionId
                  ) {
                    if (activeSessionToken === sessionToken) {
                      activeSessionToken = undefined;
                    }
                    const handleToAbort = activeHandle;
                    activeHandle = undefined;
                    const failed = transitionCaptureState(state, {
                      kind: "fail",
                      code: event.code,
                      message: event.message,
                      failedAtMs: event.timestampMs,
                    });
                    if (failed.ok && stateSessionToken === sessionToken) {
                      state = failed.value;
                    }
                    if (stoppingSessionId !== sessionId) {
                      releaseLiveSession(sessionId, sessionToken);
                    }
                    if (handleToAbort !== undefined) {
                      void handleToAbort.killAbruptly().catch(() => undefined);
                    }
                  } else if (isStartingPhase) {
                    bufferedTerminalError = event;
                  }
                }
                break;
              default: {
                const unhandled: never = event;
                return unhandled;
              }
            }
            deps.onTelemetry?.(forwardedEvent);
          },
        };

        const started = await runnerRes.value.start(startReq);
        if (!started.ok) {
          sessionTerminated = true;
          bufferedStartTelemetry.length = 0;
          rollbackStartState();
          return started;
        }

        if (shutdownTimedOut) {
          sessionTerminated = true;
          bufferedStartTelemetry.length = 0;
          await started.value.killAbruptly().catch(() => undefined);
          return err({
            kind: "helper-error",
            code: "shutdown_timeout",
            message: "Capture shutdown timed out before recording started",
          });
        }

        if (bufferedTerminalError !== undefined) {
          sessionTerminated = true;
          bufferedStartTelemetry.length = 0;
          if (activeSessionToken === sessionToken) {
            activeSessionToken = undefined;
          }
          if (
            stateSessionToken === sessionToken &&
            state.status === "Starting" &&
            state.sessionId === sessionId
          ) {
            const failed = transitionCaptureState(state, {
              kind: "fail",
              code: bufferedTerminalError.code,
              message: bufferedTerminalError.message,
              failedAtMs: bufferedTerminalError.timestampMs,
            });
            state = failed.ok ? failed.value : { status: "Idle" };
          }
          await started.value.killAbruptly().catch(() => undefined);
          return err({
            kind: "helper-error",
            code: bufferedTerminalError.code,
            message: bufferedTerminalError.message,
          });
        }

        if (
          activeSessionToken !== sessionToken ||
          stateSessionToken !== sessionToken
        ) {
          sessionTerminated = true;
          bufferedStartTelemetry.length = 0;
          await started.value.killAbruptly().catch(() => undefined);
          return err({
            kind: "invalid-transition",
            from: state.status,
            event: "start",
          });
        }

        state = recordingStateRes.value;
        for (let i = 0; i < bufferedFlushes; i++) {
          const updated = transitionCaptureState(state, {
            kind: "chunk-flushed",
          });
          if (updated.ok) state = updated.value;
        }
        if (bufferedVu !== undefined) {
          const updated = transitionCaptureState(state, {
            kind: "vu",
            vu: {
              localMic: bufferedVu.localMic,
              systemAudio: bufferedVu.systemAudio,
              timestampMs: bufferedVu.timestampMs,
            },
          });
          if (updated.ok) state = updated.value;
        }
        activeHandle = started.value;
        handedOffToRecording = true;
        const startTelemetryToFlush = bufferedStartTelemetry.splice(0);
        for (const bufferedEvent of startTelemetryToFlush) {
          if (
            sessionTerminated ||
            activeSessionToken !== sessionToken ||
            state.status !== "Recording" ||
            state.sessionId !== sessionId
          ) {
            break;
          }
          deps.onTelemetry?.(bufferedEvent);
        }
        return ok(state);
      } finally {
        if (!handedOffToRecording) {
          sessionTerminated = true;
          bufferedStartTelemetry.length = 0;
          if (stateSessionToken === sessionToken) deps.onSessionReset?.();
          rollbackStartState();
          releaseLiveSession(sessionId, sessionToken);
        }
        startSettled = true;
        if (inFlightStart === startTask) {
          inFlightStart = undefined;
        }
      }
    })();

    if (!startSettled) {
      inFlightStart = startTask;
    }
    return startTask;
  }

  async function stopRecording(): Promise<
    Result<SealedCaptureOutcome, CaptureSupervisorError>
  > {
    if (state.status === "Failed") {
      return err({
        kind: "helper-error",
        code: state.code,
        message: state.message,
      });
    }
    if (
      state.status !== "Recording" ||
      activeHandle === undefined ||
      stoppingSessionId !== undefined
    ) {
      return err({
        kind: "invalid-transition",
        from: state.status,
        event: "seal",
      });
    }
    const recordingSnapshot = state;
    const handle = activeHandle;
    const sessionToken = activeSessionToken;
    activeHandle = undefined;
    stoppingHandle = handle;
    stoppingSessionId = recordingSnapshot.sessionId;
    stoppingSessionToken = sessionToken;

    const isStateOwnedByThisStop = (): boolean =>
      sessionToken !== undefined && stateSessionToken === sessionToken;

    let stopSettled = false;
    let stopTask:
      Promise<Result<SealedCaptureOutcome, CaptureSupervisorError>> | undefined;

    const clearStopOwnership = (): void => {
      if (sessionToken !== undefined && activeSessionToken === sessionToken) {
        activeSessionToken = undefined;
      }
      if (activeHandle === handle) {
        activeHandle = undefined;
      }
      if (stoppingHandle === handle) {
        stoppingHandle = undefined;
      }
      if (sessionToken !== undefined && stoppingSessionToken === sessionToken) {
        stoppingSessionId = undefined;
        stoppingSessionToken = undefined;
      }
      releaseLiveSession(recordingSnapshot.sessionId, sessionToken);
      stopSettled = true;
      if (inFlightStop === stopTask) {
        inFlightStop = undefined;
      }
    };

    stopTask = (async (): Promise<
      Result<SealedCaptureOutcome, CaptureSupervisorError>
    > => {
      try {
        const sealedRes = await handle.stopAndSeal();
        if (sessionToken !== undefined && activeSessionToken === sessionToken) {
          activeSessionToken = undefined;
        }
        if (activeHandle === handle) {
          activeHandle = undefined;
        }
        if (shutdownTimedOut) {
          return err({
            kind: "helper-error",
            code: "shutdown_timeout",
            message: "Capture shutdown timed out before sealing completed",
          });
        }
        const postSealState = currentState();
        if (isStateOwnedByThisStop() && postSealState.status === "Failed") {
          return err({
            kind: "helper-error",
            code: postSealState.code,
            message: postSealState.message,
          });
        }
        if (!sealedRes.ok) {
          if (isStateOwnedByThisStop()) {
            state = {
              status: "Failed",
              sessionId: recordingSnapshot.sessionId,
              code:
                sealedRes.error.kind === "helper-error"
                  ? sealedRes.error.code
                  : sealedRes.error.kind,
              message: supervisorErrorMessage(sealedRes.error),
              failedAtMs: nowMs(),
            };
          }
          return sealedRes;
        }
        if (!isStateOwnedByThisStop()) {
          return err({
            kind: "invalid-transition",
            from: postSealState.status,
            event: "seal",
          });
        }

        const ingested = await ingestSealedTracks({
          sessionId: recordingSnapshot.sessionId,
          title: recordingSnapshot.title,
          platform: recordingSnapshot.platform,
          startedAtMs: recordingSnapshot.startedAtMs,
          durationMs: sealedRes.value.durationMs,
          tracks: sealedRes.value.tracks,
          recovered: sealedRes.value.recovered,
          discardedTempFiles: sealedRes.value.discardedTempFiles,
          discardedCorruptSegments: sealedRes.value.discardedCorruptSegments,
        });
        const postIngestState = currentState();
        if (isStateOwnedByThisStop() && postIngestState.status === "Failed") {
          return err({
            kind: "helper-error",
            code: postIngestState.code,
            message: postIngestState.message,
          });
        }
        if (!ingested.ok) {
          if (isStateOwnedByThisStop()) {
            state = {
              status: "Failed",
              sessionId: recordingSnapshot.sessionId,
              code:
                ingested.error.kind === "helper-error"
                  ? ingested.error.code
                  : ingested.error.kind,
              message: supervisorErrorMessage(ingested.error),
              failedAtMs: nowMs(),
            };
          }
          return ingested;
        }
        if (!isStateOwnedByThisStop()) {
          return err({
            kind: "invalid-transition",
            from: postIngestState.status,
            event: "seal",
          });
        }

        try {
          await rm(recordingSnapshot.sessionDir, {
            recursive: true,
            force: true,
          });
        } finally {
          const postCleanupState = currentState();
          if (
            isStateOwnedByThisStop() &&
            postCleanupState.status === "Recording" &&
            postCleanupState.sessionId === recordingSnapshot.sessionId
          ) {
            const nextState = transitionCaptureState(postCleanupState, {
              kind: "seal",
              recordingId: ingested.value.recordingId,
              sealedAtMs: nowMs(),
              durationMs: ingested.value.durationMs,
              tracks: ingested.value.tracks,
            });
            if (nextState.ok) {
              state = nextState.value;
            }
          }
          clearStopOwnership();
        }
        return ok(ingested.value);
      } finally {
        try {
          if (isStateOwnedByThisStop()) deps.onSessionReset?.();
        } finally {
          clearStopOwnership();
        }
      }
    })();

    if (!stopSettled) {
      inFlightStop = stopTask;
    }
    return stopTask;
  }

  async function drainForQuit(): Promise<void> {
    if (inFlightStart !== undefined) {
      await inFlightStart.catch(() => undefined);
    }
    if (shutdownTimedOut) {
      return;
    }
    if (inFlightStop !== undefined) {
      await inFlightStop.catch(() => undefined);
      return;
    }
    if (state.status === "Recording" && activeHandle !== undefined) {
      await stopRecording().catch(() => undefined);
    }
  }

  function shutdownForQuit(
    timeoutMs: number = DEFAULT_QUIT_SHUTDOWN_TIMEOUT_MS,
  ): Promise<void> {
    shuttingDown = true;
    if (inFlightShutdown !== undefined) {
      return inFlightShutdown;
    }
    if (shutdownTimedOut || !hasActiveOrPendingCapture()) {
      return Promise.resolve();
    }
    const effectiveTimeoutMs =
      Number.isFinite(timeoutMs) && timeoutMs > 0
        ? timeoutMs
        : DEFAULT_QUIT_SHUTDOWN_TIMEOUT_MS;

    let shutdownSettled = false;
    let shutdownTask: Promise<void> | undefined;
    shutdownTask = (async (): Promise<void> => {
      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
      let timedOut = false;
      const timeoutPromise = new Promise<void>((resolveTimeout) => {
        timeoutHandle = setTimeout(() => {
          timedOut = true;
          resolveTimeout();
        }, effectiveTimeoutMs);
      });
      try {
        await Promise.race([drainForQuit(), timeoutPromise]);
      } finally {
        if (timeoutHandle !== undefined) {
          clearTimeout(timeoutHandle);
        }
        if (timedOut) {
          shutdownTimedOut = true;
          const hungHandle = activeHandle ?? stoppingHandle;
          if (hungHandle !== undefined) {
            void hungHandle.killAbruptly().catch(() => undefined);
          }
        }
        shutdownSettled = true;
        if (inFlightShutdown === shutdownTask) {
          inFlightShutdown = undefined;
        }
      }
    })();

    if (!shutdownSettled) {
      inFlightShutdown = shutdownTask;
    }
    return shutdownTask;
  }

  return {
    activeTokenFor(sessionId) {
      return state.status === "Recording" &&
        state.sessionId === sessionId &&
        activeHandle !== undefined &&
        activeSessionToken !== sealedToken
        ? activeSessionToken
        : undefined;
    },
    getState(): CaptureLifecycleState {
      return state;
    },

    getStartupRecovery(): StartupRecoveryState {
      return lastRecoveryState;
    },

    hasActiveOrPendingCapture,

    startRecording,

    stopRecording,

    shutdownForQuit,

    async simulateCrashForTest(): Promise<void> {
      const crashedSessionId =
        state.status === "Starting" || state.status === "Recording"
          ? state.sessionId
          : stoppingSessionId;
      const handle = activeHandle;
      activeHandle = undefined;
      activeSessionToken = undefined;
      stateSessionToken = undefined;
      stoppingSessionId = undefined;
      stoppingSessionToken = undefined;
      state = { status: "Idle" };
      try {
        if (handle !== undefined) {
          await handle.killAbruptly();
        }
      } finally {
        if (crashedSessionId !== undefined) {
          releaseLiveSession(crashedSessionId);
        }
      }
    },

    async recoverInterruptedSessions(): Promise<
      Result<CaptureRecoverySummary, CaptureSupervisorError>
    > {
      let entries: string[];
      try {
        entries = (await readdir(normalizedStagingRoot)).sort();
      } catch (cause) {
        const errCode = readNodeErrorCode(cause);
        if (errCode === "ENOENT") {
          const emptySummary: CaptureRecoverySummary = {
            recovered: [],
            failed: [],
          };
          lastRecoveryState = { status: "completed", summary: emptySummary };
          return ok(emptySummary);
        }
        const storageError: CaptureSupervisorError = {
          kind: "storage-error",
          message: `Failed to read capture staging directory (${errCode ?? "unknown"}): ${cause instanceof Error ? cause.message : String(cause)}`,
        };
        lastRecoveryState = { status: "failed", error: storageError };
        return err(storageError);
      }

      const scanRootKey = canonicalScopePath(normalizedStagingRoot);
      const pendingEntries: Array<{
        readonly entryName: string;
        readonly sessionDir: string;
      }> = [];
      for (const entryName of entries) {
        if (isSessionProtectedFromRecovery(entryName, scanRootKey)) {
          continue;
        }
        const sessionDir = join(normalizedStagingRoot, entryName);
        let entryStat: Awaited<ReturnType<typeof lstat>>;
        try {
          entryStat = await lstat(sessionDir);
        } catch {
          continue;
        }
        if (entryStat.isSymbolicLink() || !entryStat.isDirectory()) continue;
        if (isSessionProtectedFromRecovery(entryName, scanRootKey)) {
          continue;
        }
        const preScanMeta = await readDesktopSessionMetaSafe(sessionDir);
        if (isOwnedByLiveExternalProcess(preScanMeta)) {
          continue;
        }
        if (isSessionProtectedFromRecovery(entryName, scanRootKey)) {
          continue;
        }
        pendingEntries.push({ entryName, sessionDir });
      }

      if (pendingEntries.length === 0) {
        const emptySummary: CaptureRecoverySummary = {
          recovered: [],
          failed: [],
        };
        lastRecoveryState = { status: "completed", summary: emptySummary };
        return ok(emptySummary);
      }

      const runnerRes = resolveCaptureRunner();
      if (!runnerRes.ok) {
        const unavailableError: CaptureSupervisorError = {
          kind: "capture-backend-unavailable",
          message: `Cannot recover ${pendingEntries.length} staged capture session(s) while capture helper is unavailable; staging directories preserved untouched`,
        };
        lastRecoveryState = { status: "failed", error: unavailableError };
        return err(unavailableError);
      }

      const recoveredOutcomes: SealedCaptureOutcome[] = [];
      const failedSessions: FailedRecoverySession[] = [];

      for (const { entryName, sessionDir } of pendingEntries) {
        const currentRootKey = canonicalScopePath(normalizedStagingRoot);
        if (isSessionProtectedFromRecovery(entryName, currentRootKey)) {
          continue;
        }
        recoveringSessionIds.add(entryName);
        addSharedSession(
          sharedRecoveringSessionsByRoot,
          currentRootKey,
          entryName,
        );
        try {
          let currentStat: Awaited<ReturnType<typeof lstat>>;
          try {
            currentStat = await lstat(sessionDir);
          } catch (cause) {
            if (readNodeErrorCode(cause) === "ENOENT") {
              continue;
            }
            failedSessions.push({
              sessionDir,
              error: {
                kind: "storage-error",
                message: `Failed to inspect staged capture directory ${entryName}: ${cause instanceof Error ? cause.message : String(cause)}`,
              },
            });
            continue;
          }
          if (currentStat.isSymbolicLink() || !currentStat.isDirectory()) {
            continue;
          }

          const meta = await readDesktopSessionMetaSafe(sessionDir);
          if (isOwnedByLiveExternalProcess(meta)) {
            continue;
          }

          const recoveredRes = await runnerRes.value.recover(sessionDir);
          if (!recoveredRes.ok) {
            failedSessions.push({ sessionDir, error: recoveredRes.error });
            continue;
          }

          const ingested = await ingestSealedTracks({
            sessionId: meta?.sessionId ?? recoveredRes.value.sessionId,
            title:
              meta?.title ??
              `Recovered meeting (${recoveredRes.value.sessionId})`,
            platform: meta?.platform ?? deps.platform,
            startedAtMs: meta?.startedAtMs ?? nowMs(),
            durationMs: recoveredRes.value.durationMs,
            tracks: recoveredRes.value.tracks,
            recovered: true,
            discardedTempFiles: recoveredRes.value.discardedTempFiles,
            discardedCorruptSegments:
              recoveredRes.value.discardedCorruptSegments,
          });
          if (!ingested.ok) {
            failedSessions.push({ sessionDir, error: ingested.error });
            continue;
          }

          recoveredOutcomes.push(ingested.value);
          await rm(sessionDir, { recursive: true, force: true });
        } finally {
          recoveringSessionIds.delete(entryName);
          removeSharedSession(
            sharedRecoveringSessionsByRoot,
            currentRootKey,
            entryName,
          );
        }
      }

      const summary: CaptureRecoverySummary = {
        recovered: recoveredOutcomes,
        failed: failedSessions,
      };
      lastRecoveryState = { status: "completed", summary };
      return ok(summary);
    },
  };
}
