import { hasLiveCapture } from "./capture/supervisor";
import { createLiveMoments, type HudControls } from "./live-moments";
import {
  createMomentBlobStore,
  type MomentBlobStore,
  type ScreenSnapshotProvider,
} from "./capture/screen-snapshot";
import { isTerminalCaptureError } from "./shared-constants";
import { existsSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createBlobStore,
  createSqliteQueueCoordinator,
  createVaultRepository,
  err,
  ok,
  type BlobStore,
  type Result,
  type SqlAdapter,
  type SqliteQueueCoordinator,
  type VaultRepository,
} from "@cominutes/core";
import type {
  CommandRunner,
  HttpFetcher,
  ProviderRegistry,
  SecretResolver,
} from "@cominutes/worker";
import {
  createDesktopCaptureSupervisor,
  createMacosCaptureProcessRunner,
  type CaptureProcessRunner,
  type CaptureTelemetryEvent,
  type DesktopPlatform,
  type StartupRecoveryState,
} from "./capture/index";
import {
  createDesktopCredentialStore,
  type SafeStorageAdapter,
} from "./credentials/index";
import {
  createDesktopMetadataStore,
  createNodeSqliteAdapter,
  type DesktopMetadataStore,
  type DesktopProviderRouting,
} from "./db/index";
import {
  IPC_CHANNELS,
  type DesktopIpcServices,
  type DesktopWorkspaceError,
  type DesktopWorkspaceService,
  type PlaudPickExportSourceOutcome,
} from "./ipc";
import { buildMediaBlobUrl } from "./media-protocol";
import {
  createFfmpegAudioTranscoder,
  createFfmpegPcmDecoder,
  createPlaudCliProcessRunner,
  createPlaudDesktopBridge,
  createUnconfiguredPlaudProcessRunner,
  type PlaudProcessRunner,
} from "./plaud/index";
import { createDesktopBlobFsAdapter, createNodeSha256Adapter } from "./storage";
import {
  createDesktopWorkerEngine,
  type DesktopWorkerEngine,
} from "./worker-engine";

const here = dirname(fileURLToPath(import.meta.url));

export function resolveDesktopPlatform(): DesktopPlatform {
  if (process.platform === "darwin") return "darwin";
  if (process.platform === "win32") return "win32";
  return "linux";
}

export function resolveMacosCaptureBinary(
  explicitPath?: string,
  resourcesPath?: string,
): string | undefined {
  const candidates = [
    explicitPath ?? "",
    process.env.COMINUTES_MACOS_CAPTURE_BIN ?? "",
    resourcesPath !== undefined && resourcesPath.length > 0
      ? join(resourcesPath, "macos-capture")
      : "",
    join(
      here,
      "..",
      "native",
      "macos-capture",
      ".build",
      "release",
      "macos-capture",
    ),
    join(
      here,
      "..",
      "native",
      "macos-capture",
      ".build",
      "debug",
      "macos-capture",
    ),
  ];
  for (const candidate of candidates) {
    if (candidate.length > 0 && existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

function hasPathSeparator(value: string): boolean {
  return value.includes("/") || value.includes("\\");
}

function isExistingRegularFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function resolvePinnedPlaudCliPath(options?: {
  readonly explicitPath?: string;
  readonly resourcesPath?: string;
  readonly allowPathLookup?: boolean;
}): string | undefined {
  const exeName = process.platform === "win32" ? "plaud-cli.exe" : "plaud-cli";
  const allowPathLookup = options?.allowPathLookup === true;
  const rawExplicit = options?.explicitPath?.trim() ?? "";
  const rawEnv = process.env.COMINUTES_PLAUD_CLI_PATH?.trim() ?? "";
  const stagedCandidate =
    options?.resourcesPath !== undefined &&
    options.resourcesPath.trim().length > 0
      ? join(options.resourcesPath.trim(), exeName)
      : "";

  const candidates = [rawExplicit, rawEnv, stagedCandidate];
  for (const candidate of candidates) {
    if (candidate.length === 0) continue;
    if (
      !allowPathLookup &&
      !isAbsolute(candidate) &&
      !hasPathSeparator(candidate)
    ) {
      continue;
    }
    const canonical = resolve(candidate);
    if (isExistingRegularFile(canonical)) {
      return canonical;
    }
  }
  if (allowPathLookup) {
    if (rawExplicit.length > 0) return rawExplicit;
    if (rawEnv.length > 0) return rawEnv;
    return exeName;
  }
  return undefined;
}

export type StartupRecoveryWebContentsLike = {
  readonly isDestroyed: () => boolean;
  readonly send: (channel: string, payload: CaptureTelemetryEvent) => void;
  readonly on: (event: "did-finish-load", listener: () => void) => void;
};

export function buildStartupRecoveryTelemetry(
  recoveryState: StartupRecoveryState,
  nowMs: () => number = () => Date.now(),
): CaptureTelemetryEvent | undefined {
  switch (recoveryState.status) {
    case "pending":
      return undefined;
    case "failed":
      return {
        type: "error",
        code: "startup_recovery_failed",
        message: `Startup capture recovery failed: ${recoveryState.error.kind}`,
        recoverable: true,
        timestampMs: nowMs(),
      };
    case "completed":
      if (recoveryState.summary.failed.length === 0) {
        return undefined;
      }
      return {
        type: "error",
        code: "startup_recovery_partial",
        message: `Preserved ${recoveryState.summary.failed.length} failed capture session(s) during startup recovery`,
        recoverable: true,
        timestampMs: nowMs(),
      };
    default: {
      const exhaustive: never = recoveryState;
      return exhaustive;
    }
  }
}

export function bindStartupRecoveryTelemetry(
  webContents: StartupRecoveryWebContentsLike,
  getStartupRecovery: () => StartupRecoveryState,
  nowMs: () => number = () => Date.now(),
): void {
  webContents.on("did-finish-load", () => {
    if (webContents.isDestroyed()) return;
    const event = buildStartupRecoveryTelemetry(getStartupRecovery(), nowMs);
    if (event !== undefined) {
      webContents.send(IPC_CHANNELS.captureTelemetry, event);
    }
  });
}

export function resolveFfmpegBinary(explicitPath?: string): string | undefined {
  const candidates = [
    explicitPath ?? "",
    process.env.COMINUTES_FFMPEG_PATH ?? "",
    "/opt/homebrew/bin/ffmpeg",
    "/usr/local/bin/ffmpeg",
    "/usr/bin/ffmpeg",
  ];
  for (const candidate of candidates) {
    if (candidate.length > 0 && existsSync(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

export type DesktopRuntimeServices = DesktopIpcServices & {
  readonly moments: ReturnType<typeof createLiveMoments>;
  readonly live: ReturnType<typeof createLiveMoments>;
  readonly images: MomentBlobStore & Pick<DesktopMetadataStore, "hasImage">;
  readonly workspace: DesktopWorkspaceService;
  readonly worker: DesktopWorkerEngine;
  readonly queue: SqliteQueueCoordinator;
  readonly blobStore: BlobStore;
  readonly vault: VaultRepository;
  readonly metadata: DesktopMetadataStore;
  readonly sql: SqlAdapter;
  readonly close: () => void | Promise<void>;
};

export async function createDesktopServices(options: {
  readonly userDataDir: string;
  readonly screenSnapshotProvider?: ScreenSnapshotProvider;
  readonly hud?: HudControls;
  readonly copyImage?: (png: Uint8Array) => Promise<void>;
  readonly safeStorage: SafeStorageAdapter;
  readonly resourcesPath?: string;
  readonly platform?: DesktopPlatform;
  readonly plaudCliPath?: string;
  readonly allowPlaudPathLookup?: boolean;
  readonly plaudRunner?: PlaudProcessRunner;
  readonly macosCaptureBinaryPath?: string;
  readonly captureRunner?: CaptureProcessRunner;
  readonly ffmpegPath?: string;
  readonly disableFfmpeg?: boolean;
  readonly sql?: SqlAdapter;
  readonly commandRunner?: CommandRunner;
  readonly httpFetcher?: HttpFetcher;
  readonly createRegistry?: (
    routing: DesktopProviderRouting,
    secretResolver: SecretResolver,
  ) => ProviderRegistry;
  readonly pickPlaudExportSource?: () => Promise<PlaudPickExportSourceOutcome>;
  readonly openWorkspaceWindow?: () => Promise<boolean | void> | boolean | void;
  readonly nowMs?: () => number;
  readonly onTelemetry?: (event: CaptureTelemetryEvent) => void;
}): Promise<DesktopRuntimeServices> {
  const nowMs = options.nowMs ?? (() => Date.now());
  const platform = options.platform ?? resolveDesktopPlatform();
  let blobSeq = 0;
  const vaultRoot = join(options.userDataDir, "vault");
  const hash = createNodeSha256Adapter();
  const blobStore = createBlobStore({
    fs: createDesktopBlobFsAdapter(vaultRoot),
    hash,
    nextTempName: () => `desktop-${process.pid}-${++blobSeq}`,
  });

  const sql =
    options.sql ?? createNodeSqliteAdapter(join(vaultRoot, "vault.sqlite"));
  const repository = createVaultRepository(sql, { hash });
  const vaultInit = await repository.initialize();
  if (!vaultInit.ok) {
    sql.close();
    throw new Error(
      `Failed to initialize desktop vault: ${vaultInit.error.kind}`,
    );
  }

  const files = createMomentBlobStore(vaultRoot);
  const metadata = createDesktopMetadataStore(sql, files);
  const vault: VaultRepository = {
    ...repository,
    deleteRecording: (id, options) =>
      metadata.deleteWithImages("recording_id", id, () =>
        repository.deleteRecording(id, options),
      ),
  };
  const metaInit = await metadata.initialize();
  if (!metaInit.ok) {
    sql.close();
    throw new Error(
      `Failed to initialize desktop metadata tables: ${metaInit.error.message}`,
    );
  }

  const stagingRootDir = join(options.userDataDir, "capture-staging");
  try {
    const reclaimed = await metadata.reclaimAbandonedPins();
    if (!reclaimed.ok) throw new Error(reclaimed.error.message);
    if (!hasLiveCapture(stagingRootDir)) {
      for await (const id of files.ids()) {
        if (hasLiveCapture(stagingRootDir)) break;
        const collected = await metadata.collectImage(id);
        if (!collected.ok) throw new Error(collected.error.message);
      }
    }
  } catch (cause) {
    sql.close();
    throw cause;
  }

  const queue = createSqliteQueueCoordinator(sql);
  const queueInit = await queue.initialize();
  if (!queueInit.ok) {
    sql.close();
    throw new Error(
      `Failed to initialize desktop queue tables: ${queueInit.error.kind}`,
    );
  }

  const binaryPath = resolveMacosCaptureBinary(
    options.macosCaptureBinaryPath,
    options.resourcesPath,
  );
  const macosRunner =
    options.captureRunner === undefined && binaryPath !== undefined
      ? createMacosCaptureProcessRunner({ binaryPath })
      : undefined;

  const onReadyForTranscription = async (
    recordingId: string,
  ): Promise<Result<void, string>> => {
    const res = await metadata.enqueueTranscription(recordingId, nowMs());
    return res.ok ? ok(undefined) : err(res.error.message);
  };

  const hasQueuedTranscription = async (
    recordingId: string,
  ): Promise<Result<boolean, string>> => {
    const res = await metadata.hasQueuedTranscription(recordingId);
    return res.ok ? ok(res.value) : err(res.error.message);
  };

  const capture = createDesktopCaptureSupervisor({
    blobStore,
    vault,
    stagingRootDir,
    platform,
    nowMs,
    ...(macosRunner !== undefined ? { macosRunner } : {}),
    ...(options.captureRunner !== undefined
      ? { runner: options.captureRunner }
      : {}),
    onReadyForTranscription,
    clearSessionMoments: (id) => live.clearSessionMoments(id),
    onSessionReset: () => live.dismiss(),
    onTelemetry(event) {
      if (
        event.type === "sealed" ||
        (event.type === "error" &&
          isTerminalCaptureError(event.code, event.recoverable))
      ) {
        const state = capture.getState();
        if (
          event.sessionId === undefined ||
          ("sessionId" in state && state.sessionId === event.sessionId)
        )
          live.dismiss();
      }
      options.onTelemetry?.(event);
    },
  });

  const images = { ...files, hasImage: metadata.hasImage };
  const live = createLiveMoments({
    capture,
    metadata,
    images,
    nowMs,
    snapshot: options.screenSnapshotProvider,
    hud: options.hud,
    copyImage: options.copyImage,
  });
  const ffmpegPath =
    options.disableFfmpeg === true
      ? undefined
      : resolveFfmpegBinary(options.ffmpegPath);
  const pinnedPlaudCli = resolvePinnedPlaudCliPath({
    ...(options.plaudCliPath !== undefined
      ? { explicitPath: options.plaudCliPath }
      : {}),
    ...(options.resourcesPath !== undefined
      ? { resourcesPath: options.resourcesPath }
      : {}),
    ...(options.allowPlaudPathLookup !== undefined
      ? { allowPathLookup: options.allowPlaudPathLookup }
      : {}),
  });
  const plaudRunner =
    options.plaudRunner ??
    (pinnedPlaudCli !== undefined
      ? createPlaudCliProcessRunner(pinnedPlaudCli)
      : createUnconfiguredPlaudProcessRunner(
          "plaud-cli is not configured or staged; configure plaudCliPath or bundle resources/plaud-cli",
        ));

  const plaud = createPlaudDesktopBridge({
    blobStore,
    vault,
    runner: plaudRunner,
    tempRootDir: join(options.userDataDir, "plaud-tmp"),
    pullStagingDir: join(vaultRoot, "plaud-pulls"),
    nowMs,
    ...(ffmpegPath !== undefined
      ? {
          audioTranscoder: createFfmpegAudioTranscoder(ffmpegPath),
          pcmDecoder: createFfmpegPcmDecoder(ffmpegPath),
        }
      : {}),
    onReadyForTranscription,
    hasQueuedTranscription,
    async onSummaryImported(summary) {
      const res = await metadata.upsertSummary(summary, nowMs());
      return res.ok ? ok(undefined) : err(res.error.message);
    },
    async hasSummary(recordingId) {
      const res = await metadata.hasSummary(recordingId);
      return res.ok ? ok(res.value) : err(res.error.message);
    },
    async hasSummaryFile(recordingId, fileName) {
      const res = await metadata.hasSummaryFile(recordingId, fileName);
      return res.ok ? ok(res.value) : err(res.error.message);
    },
    async updateRecordingDurationMs(recordingId, durationMs, mode) {
      const res = await metadata.updateRecordingDurationMs(
        recordingId,
        durationMs,
        mode,
      );
      return res.ok ? ok(undefined) : err(res.error.message);
    },
  });

  const credentials = createDesktopCredentialStore({
    filePath: join(options.userDataDir, "credentials.enc.json"),
    safeStorage: options.safeStorage,
    nowMs,
  });

  const worker = createDesktopWorkerEngine({
    vault,
    blobStore,
    metadata,
    queue,
    credentials,
    vaultRootDir: vaultRoot,
    tempRootDir: join(options.userDataDir, "worker-tmp"),
    platform,
    nowMs,
    ...(options.commandRunner !== undefined
      ? { commandRunner: options.commandRunner }
      : {}),
    ...(options.httpFetcher !== undefined
      ? { httpFetcher: options.httpFetcher }
      : {}),
    ...(options.createRegistry !== undefined
      ? { createRegistry: options.createRegistry }
      : {}),
  });

  const workspace: DesktopWorkspaceService = {
    async listRecordings() {
      const res = await vault.listRecordings();
      if (!res.ok) {
        return err({
          kind: "storage-error",
          message: `Failed to list recordings: ${res.error.kind}`,
        });
      }
      const ordered = [...res.value].sort((left, right) => {
        if (right.createdAtMs !== left.createdAtMs) {
          return right.createdAtMs - left.createdAtMs;
        }
        return left.recordingId.localeCompare(right.recordingId);
      });
      return ok(ordered);
    },

    async getRecording(recordingId) {
      const recRes = await vault.getRecording(recordingId);
      if (!recRes.ok) {
        if (recRes.error.kind === "not-found") {
          return err({
            kind: "not-found",
            entity: "recording",
            id: recordingId,
          });
        }
        return err({
          kind: "storage-error",
          message: `Failed to load recording: ${recRes.error.kind}`,
        });
      }
      const segsRes = await vault.listTranscriptSegments(recordingId);
      if (!segsRes.ok) {
        return err({
          kind: "storage-error",
          message: `Failed to load transcript segments: ${segsRes.error.kind}`,
        });
      }
      const wordsRes = await metadata.listSegmentWords(recordingId);
      if (!wordsRes.ok) {
        return err({
          kind: "storage-error",
          message: wordsRes.error.message,
        });
      }
      const hydratedSegments = segsRes.value.map((seg) => {
        const words = wordsRes.value.get(seg.segmentId);
        return words !== undefined ? { ...seg, words } : seg;
      });
      const scratchpadRes = await metadata.getScratchpad(recordingId);
      if (!scratchpadRes.ok) {
        return err({
          kind: "storage-error",
          message: scratchpadRes.error.message,
        });
      }
      const summariesRes = await metadata.listSummaries(recordingId);
      if (!summariesRes.ok) {
        return err({
          kind: "storage-error",
          message: summariesRes.error.message,
        });
      }
      const minutesRes = await worker.getMinutesHistory(recordingId);
      if (!minutesRes.ok) {
        return err({
          kind: "storage-error",
          message:
            minutesRes.error.kind === "storage-error"
              ? minutesRes.error.message
              : minutesRes.error.kind,
        });
      }

      const moments = await metadata.listMoments(recordingId);
      if (!moments.ok)
        return err({ kind: "storage-error", message: moments.error.message });
      const rec = recRes.value;
      return ok({
        recordingId: rec.recordingId,
        title: rec.title,
        source: rec.source,
        policy: rec.policy,
        policyVersion: rec.policyVersion,
        durationMs: rec.durationMs,
        createdAtMs: rec.createdAtMs,
        updatedAtMs: rec.updatedAtMs,
        tracks: rec.tracks.map((track) => ({
          trackRole: track.trackRole,
          blobId: track.blobId,
          mediaUrl: buildMediaBlobUrl(track.blobId),
          waveformPeaks: track.waveformPeaks,
        })),
        segments: hydratedSegments,
        moments: moments.value,
        scratchpad: scratchpadRes.value,
        minutesRevisions: minutesRes.value,
        plaudSummaries: summariesRes.value,
      });
    },

    async searchRecordings(query) {
      const startedAt = performance.now();
      const res = await vault.searchTranscripts(query);
      const elapsedMs = Math.round((performance.now() - startedAt) * 100) / 100;
      if (!res.ok) {
        return err({
          kind: "storage-error",
          message: `FTS5 search failed: ${res.error.kind}`,
        });
      }
      return ok({ query, hits: res.value, elapsedMs });
    },

    async updateRecordingTitle(recordingId, title) {
      const res = await metadata.updateRecordingTitle(
        recordingId,
        title,
        nowMs(),
      );
      if (!res.ok) {
        if (res.error.kind === "not-found") {
          return err({
            kind: "not-found",
            entity: "recording",
            id: recordingId,
          });
        }
        return err({ kind: "storage-error", message: res.error.message });
      }
      return ok(res.value);
    },

    async saveScratchpad(recordingId, markdownText) {
      const exists = await vault.getRecording(recordingId);
      if (!exists.ok) {
        if (exists.error.kind === "not-found") {
          return err({
            kind: "not-found",
            entity: "recording",
            id: recordingId,
          });
        }
        return err({
          kind: "storage-error",
          message: `Failed to verify recording: ${exists.error.kind}`,
        });
      }
      const saved = await metadata.saveScratchpad(
        recordingId,
        markdownText,
        nowMs(),
      );
      if (!saved.ok) {
        return err({ kind: "storage-error", message: saved.error.message });
      }
      return ok(saved.value);
    },

    async setRecordingPolicy(recordingId, policy) {
      const currentRes = await vault.getRecording(recordingId);
      if (!currentRes.ok) {
        if (currentRes.error.kind === "not-found") {
          return err({
            kind: "not-found",
            entity: "recording",
            id: recordingId,
          });
        }
        return err({
          kind: "storage-error",
          message: `Failed to read recording policy: ${currentRes.error.kind}`,
        });
      }
      const updatedAtMs = Math.max(nowMs(), currentRes.value.updatedAtMs);
      const updated = await vault.updateRecordingPolicy(recordingId, policy, {
        expectedPolicyVersion: currentRes.value.policyVersion,
        updatedAtMs,
      });
      if (!updated.ok) {
        if (updated.error.kind === "not-found") {
          return err({
            kind: "not-found",
            entity: "recording",
            id: recordingId,
          });
        }
        return err({
          kind: "storage-error",
          message: `Failed to update recording policy: ${updated.error.kind}`,
        });
      }
      return ok({
        recordingId,
        policy,
        policyVersion: updated.value.policyVersion,
        updatedAtMs,
      });
    },

    async deleteRecording(recordingId, confirmed) {
      if (!confirmed) {
        return err({
          kind: "delete-not-confirmed",
          message:
            "Deleting a recording requires explicit Vault owner confirmation",
        });
      }
      const deleted = await vault.deleteRecording(recordingId, {
        deletedAtMs: nowMs(),
      });
      if (!deleted.ok) {
        if (deleted.error.kind === "not-found") {
          return err({
            kind: "not-found",
            entity: "recording",
            id: recordingId,
          });
        }
        return err({
          kind: "storage-error",
          message: `Failed to delete recording: ${deleted.error.kind}`,
        });
      }
      return ok({ recordingId, deleted: true as const });
    },

    async renameSpeaker(input) {
      const exists = await vault.getRecording(input.recordingId);
      if (!exists.ok) {
        if (exists.error.kind === "not-found") {
          return err({
            kind: "not-found",
            entity: "recording",
            id: input.recordingId,
          });
        }
        return err({
          kind: "storage-error",
          message: `Failed to read recording: ${exists.error.kind}`,
        });
      }
      const renamed = await metadata.renameSpeaker(input.recordingId, {
        ...(input.segmentId !== undefined
          ? { segmentId: input.segmentId }
          : {}),
        ...(input.previousSpeakerLabel !== undefined
          ? { previousSpeakerLabel: input.previousSpeakerLabel }
          : {}),
        ...(input.unlabeledTrackRole !== undefined
          ? { unlabeledTrackRole: input.unlabeledTrackRole }
          : {}),
        newSpeakerLabel: input.newSpeakerLabel,
      });
      if (!renamed.ok) {
        return err({ kind: "storage-error", message: renamed.error.message });
      }
      return ok({
        recordingId: input.recordingId,
        updatedSegments: renamed.value.updatedSegments,
      });
    },

    async readAudioBlob(input) {
      const verified = await blobStore.getVerifiedBlob(input.blobId);
      if (!verified.ok) {
        switch (verified.error.kind) {
          case "quarantined":
            return err({
              kind: "quarantined-blob",
              blobId: input.blobId,
            });
          case "io":
            if (verified.error.error.kind === "not-found") {
              return err({
                kind: "not-found",
                entity: "blob",
                id: input.blobId,
              });
            }
            return err({
              kind: "storage-error",
              message: `Blob read failed: ${verified.error.error.kind}`,
            });
          default:
            return err({
              kind: "storage-error",
              message: `Blob read failed: ${verified.error.kind}`,
            });
        }
      }
      const allBytes = verified.value;
      const totalBytes = allBytes.byteLength;
      const startByte = input.startByte ?? 0;
      const requestedEnd =
        input.endByte !== undefined ? input.endByte : totalBytes - 1;
      if (startByte >= totalBytes || requestedEnd < startByte) {
        return err({
          kind: "invalid-range",
          message: `Requested range ${startByte}-${requestedEnd} exceeds blob length ${totalBytes}`,
        });
      }
      const endByte = Math.min(totalBytes - 1, requestedEnd);
      const slice = allBytes.slice(startByte, endByte + 1);
      return ok({
        blobId: input.blobId,
        mimeType: "audio/ogg" as const,
        totalBytes,
        startByte,
        endByte,
        bytes: slice,
      });
    },

    listProviders: () => worker.listProviders(),

    async getProviderRouting() {
      const res = await metadata.getProviderRouting();
      if (!res.ok) {
        return err({ kind: "storage-error", message: res.error.message });
      }
      return ok(res.value);
    },

    async setProviderRouting(routing) {
      const res = await metadata.saveProviderRouting(routing, nowMs());
      if (!res.ok) {
        const msg =
          res.error.kind === "invalid-routing"
            ? res.error.message
            : res.error.message;
        return err({ kind: "storage-error", message: msg });
      }
      return ok(res.value);
    },

    generateMinutes: (request) => worker.generateMinutes(request),

    getQueueStatus: () => worker.getQueueStatus(),

    async pickPlaudExportSource(): Promise<
      Result<PlaudPickExportSourceOutcome, DesktopWorkspaceError>
    > {
      if (options.pickPlaudExportSource === undefined) {
        return err({
          kind: "unavailable",
          message: "Native file picker dialog is unavailable in this session",
        });
      }
      try {
        return ok(await options.pickPlaudExportSource());
      } catch (cause) {
        return err({
          kind: "storage-error",
          message: cause instanceof Error ? cause.message : String(cause),
        });
      }
    },

    async openWorkspaceWindow(): Promise<
      Result<{ readonly opened: boolean }, DesktopWorkspaceError>
    > {
      if (options.openWorkspaceWindow !== undefined) {
        const opened = await options.openWorkspaceWindow();
        return ok({ opened: opened !== false });
      }
      return ok({ opened: true });
    },
  };

  return {
    live,
    moments: live,
    images,
    capture,
    plaud,
    credentials,
    workspace,
    worker,
    queue,
    blobStore,
    vault,
    metadata,
    sql,
    close: () => {
      metadata.cancelMomentWork();
      const release = metadata.releaseImagePins();
      if (release) return release.finally(() => sql.close());
      return sql.close();
    },
  };
}
