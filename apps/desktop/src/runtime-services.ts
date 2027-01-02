import { existsSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createBlobStore,
  createVaultRepository,
  err,
  ok,
  type BlobStore,
  type Result,
  type SqlAdapter,
  type VaultRepository,
} from "@cominutes/core";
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
} from "./db/index";
import { IPC_CHANNELS, type DesktopIpcServices } from "./ipc";
import {
  createFfmpegAudioTranscoder,
  createFfmpegPcmDecoder,
  createPlaudCliProcessRunner,
  createPlaudDesktopBridge,
  createUnconfiguredPlaudProcessRunner,
  type PlaudProcessRunner,
} from "./plaud/index";
import { createDesktopBlobFsAdapter, createNodeSha256Adapter } from "./storage";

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
  readonly blobStore: BlobStore;
  readonly vault: VaultRepository;
  readonly metadata: DesktopMetadataStore;
  readonly sql: SqlAdapter;
  readonly close: () => void;
};

export async function createDesktopServices(options: {
  readonly userDataDir: string;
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
  readonly nowMs?: () => number;
  readonly onTelemetry?: (event: CaptureTelemetryEvent) => void;
}): Promise<DesktopRuntimeServices> {
  const nowMs = options.nowMs ?? (() => Date.now());
  let blobSeq = 0;
  const vaultRoot = join(options.userDataDir, "vault");
  const hash = createNodeSha256Adapter();
  const blobStore = createBlobStore({
    fs: createDesktopBlobFsAdapter(vaultRoot),
    hash,
    nextTempName: () => `desktop-${process.pid}-${++blobSeq}`,
  });

  const sql = createNodeSqliteAdapter(join(vaultRoot, "vault.sqlite"));
  const vault = createVaultRepository(sql, { hash });
  const vaultInit = await vault.initialize();
  if (!vaultInit.ok) {
    sql.close();
    throw new Error(
      `Failed to initialize desktop vault: ${vaultInit.error.kind}`,
    );
  }

  const metadata = createDesktopMetadataStore(sql);
  const metaInit = await metadata.initialize();
  if (!metaInit.ok) {
    sql.close();
    throw new Error(
      `Failed to initialize desktop metadata tables: ${metaInit.error.message}`,
    );
  }

  const binaryPath = resolveMacosCaptureBinary(
    options.macosCaptureBinaryPath,
    options.resourcesPath,
  );
  const macosRunner =
    binaryPath !== undefined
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
    stagingRootDir: join(options.userDataDir, "capture-staging"),
    platform: options.platform ?? resolveDesktopPlatform(),
    nowMs,
    ...(macosRunner !== undefined ? { macosRunner } : {}),
    ...(options.captureRunner !== undefined
      ? { runner: options.captureRunner }
      : {}),
    onReadyForTranscription,
    ...(options.onTelemetry !== undefined
      ? { onTelemetry: options.onTelemetry }
      : {}),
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

  return {
    capture,
    plaud,
    credentials,
    blobStore,
    vault,
    metadata,
    sql,
    close: () => sql.close(),
  };
}
