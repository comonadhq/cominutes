import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { access, copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  DEFAULT_RECORDING_POLICY,
  computeWaveformPeaks,
  err,
  ok,
  type BlobStore,
  type Result,
  type VaultRepository,
  type WaveformPeaks,
} from "@cominutes/core";
import { normalizePlaudOggBytes } from "../capture/ogg";
import {
  createPlaudExportImporter,
  normalizeDurationMs,
  type ImportedPlaudSummary,
  type PlaudAudioTranscoder,
  type PlaudExportError,
  type PlaudExportImportOptions,
  type PlaudExportImportOutcome,
  type RecordingDurationUpdateMode,
} from "./export-importer";
import {
  parseListOutput,
  parseProbeOutput,
  parseScanOutput,
  parseStatusOutput,
  plaudRecordingId,
  sanitizeSensitiveText,
  validatePlaudApiBase,
  validatePlaudDeviceId,
  validatePlaudSessionId,
} from "./parsers";
import type {
  PlaudBridgeError,
  PlaudDeviceRecording,
  PlaudDeviceStatus,
  PlaudImportFileOptions,
  PlaudImportFileOutcome,
  PlaudPcmDecoder,
  PlaudProbeResult,
  PlaudProcessOutput,
  PlaudProcessRequest,
  PlaudProcessRunner,
  PlaudProtocolOverride,
  PlaudScanResult,
  PlaudSyncAllFailure,
  PlaudSyncAllOutcome,
  PlaudSyncRecordingOptions,
  PlaudSyncRecordingOutcome,
  PlaudWasmVerifier,
} from "./types";

const DEFAULT_CLI_TIMEOUT_MS = 30_000;
const DEFAULT_PULL_TIMEOUT_MS = 120_000;
const DEFAULT_WAVEFORM_BUCKETS = 256;

export function createUnconfiguredPlaudProcessRunner(
  message = "plaud-cli binary is not configured or staged",
): PlaudProcessRunner {
  return {
    async exec(): Promise<Result<PlaudProcessOutput, PlaudBridgeError>> {
      return err({
        kind: "plaud-cli-not-configured",
        message,
      });
    },
  };
}

function readErrorCode(cause: unknown): string | undefined {
  if (typeof cause !== "object" || cause === null || !("code" in cause)) {
    return undefined;
  }
  return typeof cause.code === "string" ? cause.code : undefined;
}

function isExpectedStdinCloseError(cause: unknown): boolean {
  const code = readErrorCode(cause);
  return (
    code === "EPIPE" || code === "ERR_STREAM_DESTROYED" || code === "ECONNRESET"
  );
}

export function createPlaudCliProcessRunner(
  binaryPath: string,
): PlaudProcessRunner {
  return {
    exec(
      request: PlaudProcessRequest,
    ): Promise<Result<PlaudProcessOutput, PlaudBridgeError>> {
      const secrets = request.redactSecrets ?? [];
      return new Promise<Result<PlaudProcessOutput, PlaudBridgeError>>(
        (resolve) => {
          const child = spawn(binaryPath, [...request.args], {
            shell: false,
            stdio: [
              request.stdin !== undefined ? "pipe" : "ignore",
              "pipe",
              "pipe",
            ],
          });

          let stdout = "";
          let stderr = "";
          let settled = false;

          const failProcess = (cause: Error): void => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            try {
              child.stdin?.destroy();
            } catch {
              void 0;
            }
            try {
              child.kill("SIGKILL");
            } catch {
              void 0;
            }
            resolve(
              err({
                kind: "cli-failed",
                exitCode: -1,
                message: sanitizeSensitiveText(cause.message, secrets),
              }),
            );
          };

          const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            try {
              child.stdin?.destroy();
            } catch {
              void 0;
            }
            try {
              child.kill("SIGKILL");
            } catch {
              void 0;
            }
            resolve(err({ kind: "cli-timeout", timeoutMs: request.timeoutMs }));
          }, request.timeoutMs);

          child.stdin?.on("error", (cause) => {
            if (isExpectedStdinCloseError(cause)) {
              return;
            }
            failProcess(cause);
          });
          child.stdout?.on("error", failProcess);
          child.stderr?.on("error", failProcess);
          child.stdout?.on("data", (chunk: Buffer) => {
            stdout += chunk.toString("utf8");
          });
          child.stderr?.on("data", (chunk: Buffer) => {
            stderr += chunk.toString("utf8");
          });
          child.on("error", failProcess);
          child.on("close", (code) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(
              ok({
                exitCode: code ?? -1,
                stdout: sanitizeSensitiveText(stdout, secrets),
                stderr: sanitizeSensitiveText(stderr, secrets),
              }),
            );
          });

          if (
            request.stdin !== undefined &&
            child.stdin !== null &&
            !child.stdin.destroyed &&
            child.stdin.writable
          ) {
            const payload = request.stdin.endsWith("\n")
              ? request.stdin
              : `${request.stdin}\n`;
            try {
              child.stdin.end(payload);
            } catch (cause) {
              if (!isExpectedStdinCloseError(cause)) {
                failProcess(
                  cause instanceof Error ? cause : new Error(String(cause)),
                );
              }
            }
          }
        },
      );
    },
  };
}

export type StreamingS16lePeakAccumulator = {
  readonly pushChunk: (chunk: Uint8Array) => void;
  readonly finish: () => Float32Array;
  readonly totalSamples: () => number;
};

export function createStreamingS16lePeakAccumulator(
  maxBuckets = DEFAULT_WAVEFORM_BUCKETS,
): StreamingS16lePeakAccumulator {
  const safeMax = Math.max(1, Math.floor(maxBuckets));
  const capacity = safeMax * 2;
  const buckets = new Float32Array(capacity);
  let bucketCount = 0;
  let samplesPerBucket = 1;
  let currentPeak = 0;
  let currentSamples = 0;
  let sampleTotal = 0;
  let carryByte: number | undefined;

  function recordInt16Sample(lo: number, hi: number): void {
    const raw = lo | (hi << 8);
    const signed = raw >= 0x8000 ? raw - 0x10000 : raw;
    const mag = signed === -32768 ? 1 : Math.abs(signed) / 32768;
    if (mag > currentPeak) {
      currentPeak = mag;
    }
    currentSamples += 1;
    sampleTotal += 1;
    if (currentSamples === samplesPerBucket) {
      buckets[bucketCount] = currentPeak;
      bucketCount += 1;
      currentPeak = 0;
      currentSamples = 0;
      if (bucketCount === capacity) {
        for (let i = 0; i < safeMax; i++) {
          const left = buckets[i * 2] ?? 0;
          const right = buckets[i * 2 + 1] ?? 0;
          buckets[i] = left >= right ? left : right;
        }
        bucketCount = safeMax;
        samplesPerBucket *= 2;
      }
    }
  }

  return {
    pushChunk(chunk: Uint8Array): void {
      let offset = 0;
      if (carryByte !== undefined) {
        if (chunk.byteLength === 0) return;
        recordInt16Sample(carryByte, chunk[0] ?? 0);
        carryByte = undefined;
        offset = 1;
      }
      while (offset + 1 < chunk.byteLength) {
        recordInt16Sample(chunk[offset] ?? 0, chunk[offset + 1] ?? 0);
        offset += 2;
      }
      if (offset < chunk.byteLength) {
        carryByte = chunk[offset];
      }
    },

    finish(): Float32Array {
      let finalCount = bucketCount;
      if (currentSamples > 0 && finalCount < capacity) {
        buckets[finalCount] = currentPeak;
        finalCount += 1;
      }
      return buckets.slice(0, finalCount);
    },

    totalSamples(): number {
      return sampleTotal;
    },
  };
}

export function createFfmpegPcmDecoder(
  ffmpegPath = "ffmpeg",
  timeoutMs = 60_000,
): PlaudPcmDecoder {
  return (oggBytes: Uint8Array): Promise<Result<Float32Array, string>> => {
    return new Promise<Result<Float32Array, string>>((resolve) => {
      const child = spawn(
        ffmpegPath,
        [
          "-v",
          "error",
          "-i",
          "pipe:0",
          "-f",
          "s16le",
          "-ac",
          "1",
          "-ar",
          "8000",
          "pipe:1",
        ],
        { shell: false, stdio: ["pipe", "pipe", "pipe"] },
      );

      const accumulator = createStreamingS16lePeakAccumulator(
        DEFAULT_WAVEFORM_BUCKETS,
      );
      let stderr = "";
      let settled = false;

      const failDecode = (cause: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          child.stdin.destroy();
        } catch {
          void 0;
        }
        try {
          child.kill("SIGKILL");
        } catch {
          void 0;
        }
        resolve(err(cause.message));
      };

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          child.stdin.destroy();
        } catch {
          void 0;
        }
        try {
          child.kill("SIGKILL");
        } catch {
          void 0;
        }
        resolve(err(`ffmpeg PCM decode timed out after ${timeoutMs} ms`));
      }, timeoutMs);

      child.stdin.on("error", (cause) => {
        if (isExpectedStdinCloseError(cause)) {
          return;
        }
        failDecode(cause);
      });
      child.stdout.on("error", failDecode);
      child.stderr.on("error", failDecode);
      child.stdout.on("data", (chunk: Buffer) => {
        accumulator.pushChunk(
          new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength),
        );
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      child.on("error", failDecode);
      child.on("close", (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (code !== 0) {
          resolve(err(stderr.trim() || `ffmpeg exited ${String(code)}`));
          return;
        }
        const peaks = accumulator.finish();
        if (peaks.length === 0) {
          resolve(err("Decoded PCM stream contained zero samples"));
          return;
        }
        resolve(ok(peaks));
      });

      if (!child.stdin.destroyed && child.stdin.writable) {
        try {
          child.stdin.end(Buffer.from(oggBytes));
        } catch (cause) {
          if (!isExpectedStdinCloseError(cause)) {
            failDecode(
              cause instanceof Error ? cause : new Error(String(cause)),
            );
          }
        }
      }
    });
  };
}

async function computeOptionalPcmPeaks(
  oggBytes: Uint8Array,
  pcmDecoder?: PlaudPcmDecoder,
): Promise<WaveformPeaks | undefined> {
  if (pcmDecoder === undefined) return undefined;
  const decoded = await pcmDecoder(oggBytes);
  if (!decoded.ok || decoded.value.length === 0) return undefined;
  const buckets = Math.min(DEFAULT_WAVEFORM_BUCKETS, decoded.value.length);
  const computed = computeWaveformPeaks(decoded.value, buckets);
  return computed.ok ? computed.value : undefined;
}

function sanitizeSegmentForPath(raw: string): string {
  const safePrefix = raw
    .toLowerCase()
    .replaceAll(/[^a-z0-9._-]/g, "_")
    .replace(/^\.+/, "_")
    .slice(0, 48);
  const digest = createHash("sha256").update(raw).digest("hex");
  return safePrefix.length > 0 ? `${safePrefix}-${digest}` : digest;
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

const HEX_SHA256_RE = /^[0-9a-f]{64}$/i;
const UNSIGNED_INT_RE = /^\d+$/;

export type PlaudPullReceipt = {
  readonly device: string;
  readonly session: number;
  readonly rawLen: number;
  readonly sha256: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseNonNegativeIntField(value: unknown): number | undefined {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!UNSIGNED_INT_RE.test(trimmed)) return undefined;
    const parsed = Number.parseInt(trimmed, 10);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : undefined;
  }
  return undefined;
}

export function parsePlaudDeleteReceipt(
  raw: string,
): Result<PlaudPullReceipt, string> {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return err("Plaud pull receipt is empty");
  }

  if (trimmed.startsWith("{")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return err("Plaud JSON pull receipt is malformed");
    }
    if (!isRecord(parsed)) {
      return err("Plaud JSON pull receipt must be an object");
    }
    const rawDevice = parsed["device"] ?? parsed["deviceId"];
    const device = typeof rawDevice === "string" ? rawDevice.trim() : "";
    const session = parseNonNegativeIntField(
      parsed["session"] ?? parsed["sessionId"],
    );
    const rawLen = parseNonNegativeIntField(
      parsed["raw_len"] ?? parsed["rawLen"],
    );
    const rawSha = parsed["sha256"];
    const sha256 =
      typeof rawSha === "string" && HEX_SHA256_RE.test(rawSha.trim())
        ? rawSha.trim().toLowerCase()
        : undefined;
    if (
      device.length === 0 ||
      session === undefined ||
      rawLen === undefined ||
      sha256 === undefined
    ) {
      return err(
        "Plaud JSON pull receipt must include valid device, session, raw_len, and sha256",
      );
    }
    return ok({ device, session, rawLen, sha256 });
  }

  const fields = new Map<string, string>();
  const lines = trimmed.split(/\r?\n/);
  for (const line of lines) {
    const stripped = line.trim();
    if (stripped.length === 0) continue;
    const eqIndex = stripped.indexOf("=");
    if (eqIndex <= 0) {
      return err("Plaud pull receipt contains a malformed line");
    }
    const key = stripped.slice(0, eqIndex).trim();
    const val = stripped.slice(eqIndex + 1).trim();
    if (key.length === 0 || val.length === 0) {
      return err("Plaud pull receipt contains an empty key or value");
    }
    fields.set(key, val);
  }

  const device = fields.get("device") ?? "";
  const session = parseNonNegativeIntField(fields.get("session"));
  const rawLen = parseNonNegativeIntField(fields.get("raw_len"));
  const rawSha = fields.get("sha256");
  const sha256 =
    rawSha !== undefined && HEX_SHA256_RE.test(rawSha)
      ? rawSha.toLowerCase()
      : undefined;

  if (
    device.length === 0 ||
    session === undefined ||
    rawLen === undefined ||
    sha256 === undefined
  ) {
    return err(
      "Plaud pull receipt must specify device, session, raw_len, and 64-hex sha256",
    );
  }

  return ok({ device, session, rawLen, sha256 });
}

function receiptPathMappingsForOgg(
  sourceOggPath: string,
  targetOggPath: string,
): ReadonlyArray<readonly [string, string]> {
  const mappings: Array<readonly [string, string]> = [
    [`${sourceOggPath}.receipt`, `${targetOggPath}.receipt`],
  ];
  if (/\.ogg$/i.test(sourceOggPath) && /\.ogg$/i.test(targetOggPath)) {
    mappings.push([
      `${sourceOggPath}.receipt.json`,
      `${targetOggPath}.receipt.json`,
    ]);
    mappings.push([
      `${sourceOggPath.slice(0, -4)}.receipt.json`,
      `${targetOggPath.slice(0, -4)}.receipt.json`,
    ]);
  }
  return mappings;
}

export async function findAdjacentReceiptPath(
  oggPath: string,
): Promise<string | undefined> {
  const candidates: string[] = [`${oggPath}.receipt`];
  if (/\.ogg$/i.test(oggPath)) {
    candidates.push(`${oggPath}.receipt.json`);
    candidates.push(`${oggPath.slice(0, -4)}.receipt.json`);
  }
  for (const candidate of candidates) {
    if (candidate !== oggPath && (await fileExists(candidate))) {
      return candidate;
    }
  }
  return undefined;
}

export type PlaudDesktopBridgeDeps = {
  readonly blobStore: BlobStore;
  readonly vault: VaultRepository;
  readonly runner?: PlaudProcessRunner;
  readonly verifyOggWasm?: PlaudWasmVerifier;
  readonly audioTranscoder?: PlaudAudioTranscoder;
  readonly pcmDecoder?: PlaudPcmDecoder;
  readonly tempRootDir?: string;
  readonly pullStagingDir?: string;
  readonly nowMs?: () => number;
  readonly onReadyForTranscription?: (
    recordingId: string,
  ) => Promise<Result<void, string>> | Result<void, string>;
  readonly hasQueuedTranscription?: (
    recordingId: string,
  ) => Promise<Result<boolean, string>> | Result<boolean, string>;
  readonly onSummaryImported?: (
    summary: ImportedPlaudSummary,
  ) => Promise<Result<void, string>> | Result<void, string>;
  readonly hasSummary?: (
    recordingId: string,
  ) => Promise<Result<boolean, string>> | Result<boolean, string>;
  readonly hasSummaryFile?: (
    recordingId: string,
    fileName: string,
  ) => Promise<Result<boolean, string>> | Result<boolean, string>;
  readonly updateRecordingDurationMs?: (
    recordingId: string,
    durationMs: number,
    mode?: RecordingDurationUpdateMode,
  ) => Promise<Result<void, string>> | Result<void, string>;
};

export type PlaudDesktopBridge = {
  readonly scanDevices: () => Promise<
    Result<PlaudScanResult, PlaudBridgeError>
  >;
  readonly probeDevice: () => Promise<
    Result<PlaudProbeResult, PlaudBridgeError>
  >;
  readonly bootstrapProtocolV20Keys: (
    deviceId: string,
    userToken: string,
    options?: { readonly apiBase?: string },
  ) => Promise<
    Result<
      { readonly deviceId: string; readonly provisioned: true },
      PlaudBridgeError
    >
  >;
  readonly pairDevice: (
    deviceId: string,
    protocol?: PlaudProtocolOverride,
  ) => Promise<
    Result<
      { readonly deviceId: string; readonly paired: true },
      PlaudBridgeError
    >
  >;
  readonly getDeviceStatus: (
    deviceId: string,
    protocol?: PlaudProtocolOverride,
  ) => Promise<Result<PlaudDeviceStatus, PlaudBridgeError>>;
  readonly listRecordings: (
    deviceId: string,
    protocol?: PlaudProtocolOverride,
  ) => Promise<Result<readonly PlaudDeviceRecording[], PlaudBridgeError>>;
  readonly syncRecording: (
    deviceId: string,
    sessionId: number,
    options?: PlaudSyncRecordingOptions,
  ) => Promise<Result<PlaudSyncRecordingOutcome, PlaudBridgeError>>;
  readonly syncAllNewRecordings: (
    deviceId: string,
    options?: {
      readonly protocol?: PlaudProtocolOverride;
      readonly keepVerifiedBackupDir?: string;
    },
  ) => Promise<Result<PlaudSyncAllOutcome, PlaudBridgeError>>;
  readonly deleteFromDevice: (
    deviceId: string,
    sessionId: number,
    confirmed: boolean,
    verifiedBackupPath: string,
    protocol?: PlaudProtocolOverride,
  ) => Promise<
    Result<
      {
        readonly deviceId: string;
        readonly sessionId: number;
        readonly deleted: true;
      },
      PlaudBridgeError
    >
  >;
  readonly importPlaudOggFile: (
    filePath: string,
    options?: PlaudImportFileOptions,
  ) => Promise<Result<PlaudImportFileOutcome, PlaudBridgeError>>;
  readonly importPlaudExport: (
    options: PlaudExportImportOptions,
  ) => Promise<Result<PlaudExportImportOutcome, PlaudExportError>>;
};

export function createPlaudDesktopBridge(
  deps: PlaudDesktopBridgeDeps,
): PlaudDesktopBridge {
  const runner = deps.runner ?? createUnconfiguredPlaudProcessRunner();
  const nowMs = deps.nowMs ?? (() => Date.now());
  const pullRootDir =
    deps.pullStagingDir ??
    (deps.tempRootDir !== undefined
      ? join(deps.tempRootDir, "plaud-pulls")
      : join(tmpdir(), "cominutes-plaud-pulls"));

  const exportImporter = createPlaudExportImporter({
    blobStore: deps.blobStore,
    vault: deps.vault,
    nowMs,
    ...(deps.audioTranscoder !== undefined
      ? { audioTranscoder: deps.audioTranscoder }
      : {}),
    ...(deps.pcmDecoder !== undefined ? { pcmDecoder: deps.pcmDecoder } : {}),
    ...(deps.verifyOggWasm !== undefined
      ? { verifyOggWasm: deps.verifyOggWasm }
      : {}),
    ...(deps.tempRootDir !== undefined
      ? { tempRootDir: deps.tempRootDir }
      : {}),
    ...(deps.onSummaryImported !== undefined
      ? { onSummaryImported: deps.onSummaryImported }
      : {}),
    ...(deps.hasSummary !== undefined ? { hasSummary: deps.hasSummary } : {}),
    ...(deps.hasSummaryFile !== undefined
      ? { hasSummaryFile: deps.hasSummaryFile }
      : {}),
    ...(deps.onReadyForTranscription !== undefined
      ? { onReadyForTranscription: deps.onReadyForTranscription }
      : {}),
    ...(deps.hasQueuedTranscription !== undefined
      ? { hasQueuedTranscription: deps.hasQueuedTranscription }
      : {}),
    ...(deps.updateRecordingDurationMs !== undefined
      ? { updateRecordingDurationMs: deps.updateRecordingDurationMs }
      : {}),
  });

  function protocolArgs(protocol?: PlaudProtocolOverride): readonly string[] {
    return protocol !== undefined ? ["--protocol", protocol] : [];
  }

  function resolvePersistentPullPath(
    deviceId: string,
    sessionId: number,
  ): string {
    return join(
      pullRootDir,
      sanitizeSegmentForPath(deviceId),
      `${sessionId}.ogg`,
    );
  }

  async function verifyPlaudOgg(
    bytes: Uint8Array,
  ): Promise<
    Result<
      { readonly normalizedBytes: Uint8Array; readonly durationMs: number },
      PlaudBridgeError
    >
  > {
    const oggRes = normalizePlaudOggBytes(bytes);
    if (!oggRes.ok) {
      return err({ kind: "invalid-ogg", message: oggRes.error.message });
    }
    const normalizedBytes = oggRes.value.bytes;
    let durationMs = normalizeDurationMs(oggRes.value.info.durationMs);
    if (deps.verifyOggWasm !== undefined) {
      const wasmRes = await deps.verifyOggWasm(normalizedBytes);
      if (!wasmRes.ok) {
        return err({
          kind: "invalid-ogg",
          message: `plaud-wasm verify_ogg failed: ${wasmRes.error}`,
        });
      }
      if (
        wasmRes.value.durationMs !== undefined &&
        Number.isFinite(wasmRes.value.durationMs)
      ) {
        const normalizedWasmDurationMs = normalizeDurationMs(
          wasmRes.value.durationMs,
        );
        if (normalizedWasmDurationMs > durationMs) {
          durationMs = normalizedWasmDurationMs;
        }
      }
    }
    return ok({ normalizedBytes, durationMs });
  }

  async function ensureTranscriptionQueuedIfMissing(
    recordingId: string,
  ): Promise<Result<boolean, PlaudBridgeError>> {
    if (deps.onReadyForTranscription === undefined) {
      return ok(false);
    }
    if (deps.hasQueuedTranscription !== undefined) {
      const hasRes = await deps.hasQueuedTranscription(recordingId);
      if (!hasRes.ok) {
        return err({
          kind: "storage-error",
          message: `Failed to check transcription queue for ${recordingId}: ${hasRes.error}`,
        });
      }
      if (hasRes.value) {
        return ok(false);
      }
    } else {
      return ok(false);
    }
    const queued = await deps.onReadyForTranscription(recordingId);
    if (!queued.ok) {
      return err({
        kind: "storage-error",
        message: `Failed to enqueue transcription for ${recordingId}: ${queued.error}`,
      });
    }
    return ok(true);
  }

  async function checkVerifiedExistingTrack(recordingId: string): Promise<
    Result<
      | {
          readonly verified: true;
          readonly blobId: PlaudImportFileOutcome["blobId"];
          readonly byteLength: number;
          readonly durationMs: number;
        }
      | { readonly verified: false; readonly recordingExists: boolean },
      PlaudBridgeError
    >
  > {
    const existing = await deps.vault.getRecording(recordingId);
    if (!existing.ok) {
      if (existing.error.kind === "not-found") {
        return ok({ verified: false, recordingExists: false });
      }
      return err({
        kind: "storage-error",
        message: `Vault lookup failed: ${existing.error.kind}`,
      });
    }
    const existingTrack = existing.value.tracks.find(
      (t) => t.trackRole === "plaud_mixed",
    );
    if (existingTrack === undefined) {
      return ok({ verified: false, recordingExists: true });
    }
    const blobRes = await deps.blobStore.getVerifiedBlob(existingTrack.blobId);
    if (!blobRes.ok) {
      return ok({ verified: false, recordingExists: true });
    }
    return ok({
      verified: true,
      blobId: existingTrack.blobId,
      byteLength: blobRes.value.byteLength,
      durationMs: existing.value.durationMs,
    });
  }

  async function storeVerifiedPlaudRecording(input: {
    readonly recordingId: string;
    readonly title: string;
    readonly bytes: Uint8Array;
    readonly durationMs: number;
  }): Promise<
    Result<
      {
        readonly recordingId: string;
        readonly blobId: PlaudImportFileOutcome["blobId"];
        readonly byteLength: number;
        readonly durationMs: number;
        readonly deduplicated: boolean;
      },
      PlaudBridgeError
    >
  > {
    const existingStatus = await checkVerifiedExistingTrack(input.recordingId);
    if (!existingStatus.ok) return existingStatus;
    if (existingStatus.value.verified) {
      const enqueuedOnRetry = await ensureTranscriptionQueuedIfMissing(
        input.recordingId,
      );
      if (!enqueuedOnRetry.ok) return enqueuedOnRetry;
      return ok({
        recordingId: input.recordingId,
        blobId: existingStatus.value.blobId,
        byteLength: existingStatus.value.byteLength,
        durationMs: existingStatus.value.durationMs,
        deduplicated: !enqueuedOnRetry.value,
      });
    }

    const timestamp = nowMs();
    const putRes = await deps.blobStore.putBlob({ chunks: [input.bytes] });
    if (!putRes.ok) {
      return err({
        kind: "storage-error",
        message: `Blob store rejected Plaud recording: ${putRes.error.kind}`,
      });
    }
    const recordedBlob = await deps.vault.recordBlob(putRes.value, timestamp);
    if (!recordedBlob.ok) {
      return err({
        kind: "storage-error",
        message: `Vault blob index failed: ${recordedBlob.error.kind}`,
      });
    }

    if (!existingStatus.value.recordingExists) {
      const created = await deps.vault.createRecording({
        recordingId: input.recordingId,
        title: input.title,
        source: "plaud_note",
        policy: DEFAULT_RECORDING_POLICY,
        durationMs: Math.max(0, input.durationMs),
        createdAtMs: timestamp,
      });
      if (!created.ok) {
        return err({
          kind: "storage-error",
          message: `Failed to create Plaud recording: ${created.error.kind}`,
        });
      }
    }

    const peaks = await computeOptionalPcmPeaks(input.bytes, deps.pcmDecoder);
    const attached = await deps.vault.attachTrack({
      recordingId: input.recordingId,
      trackRole: "plaud_mixed",
      blobId: putRes.value.blobId,
      ...(peaks !== undefined ? { waveformPeaks: peaks } : {}),
    });
    if (!attached.ok) {
      return err({
        kind: "storage-error",
        message: `Failed to attach plaud_mixed track: ${attached.error.kind}`,
      });
    }

    if (deps.onReadyForTranscription !== undefined) {
      const queued = await deps.onReadyForTranscription(input.recordingId);
      if (!queued.ok) {
        return err({
          kind: "storage-error",
          message: `Failed to enqueue transcription for ${input.recordingId}: ${queued.error}`,
        });
      }
    }

    return ok({
      recordingId: input.recordingId,
      blobId: putRes.value.blobId,
      byteLength: putRes.value.byteLength,
      durationMs: input.durationMs,
      deduplicated: false,
    });
  }

  const bridge: PlaudDesktopBridge = {
    async scanDevices(): Promise<Result<PlaudScanResult, PlaudBridgeError>> {
      const res = await runner.exec({
        args: ["scan"],
        timeoutMs: DEFAULT_CLI_TIMEOUT_MS,
      });
      if (!res.ok) return res;
      if (res.value.exitCode !== 0) {
        return err({
          kind: "cli-failed",
          exitCode: res.value.exitCode,
          message:
            sanitizeSensitiveText(
              res.value.stderr || res.value.stdout,
            ).trim() || "plaud-cli scan failed",
        });
      }
      return parseScanOutput(res.value.stdout);
    },

    async probeDevice(): Promise<Result<PlaudProbeResult, PlaudBridgeError>> {
      const res = await runner.exec({
        args: ["probe"],
        timeoutMs: DEFAULT_CLI_TIMEOUT_MS,
      });
      if (!res.ok) return res;
      if (res.value.exitCode !== 0) {
        return err({
          kind: "cli-failed",
          exitCode: res.value.exitCode,
          message:
            sanitizeSensitiveText(
              res.value.stderr || res.value.stdout,
            ).trim() || "plaud-cli probe failed",
        });
      }
      return parseProbeOutput(res.value.stdout);
    },

    async bootstrapProtocolV20Keys(
      deviceId: string,
      userToken: string,
      options?: { readonly apiBase?: string },
    ): Promise<
      Result<
        { readonly deviceId: string; readonly provisioned: true },
        PlaudBridgeError
      >
    > {
      const validId = validatePlaudDeviceId(deviceId);
      if (!validId.ok) return validId;
      const trimmedToken = userToken.trim();
      if (trimmedToken.length === 0) {
        return err({
          kind: "invalid-input",
          message: "Plaud user token must not be empty",
        });
      }

      const args = ["bootstrap-keys", "--device", validId.value];
      if (options?.apiBase !== undefined) {
        const validBase = validatePlaudApiBase(options.apiBase);
        if (!validBase.ok) return validBase;
        args.push("--api-base", validBase.value);
      }

      const res = await runner.exec({
        args,
        stdin: trimmedToken,
        timeoutMs: DEFAULT_CLI_TIMEOUT_MS,
        redactSecrets: [trimmedToken, userToken],
      });
      if (!res.ok) {
        if (res.error.kind === "cli-failed") {
          return err({
            kind: "cli-failed",
            exitCode: res.error.exitCode,
            message: sanitizeSensitiveText(res.error.message, [
              trimmedToken,
              userToken,
            ]),
          });
        }
        return res;
      }
      const safeOut = sanitizeSensitiveText(res.value.stdout, [
        trimmedToken,
        userToken,
      ]);
      const safeErr = sanitizeSensitiveText(res.value.stderr, [
        trimmedToken,
        userToken,
      ]);
      if (res.value.exitCode !== 0) {
        return err({
          kind: "cli-failed",
          exitCode: res.value.exitCode,
          message: (safeErr || safeOut).trim() || "bootstrap-keys failed",
        });
      }
      if (!/\bprovisioned\b/i.test(safeOut)) {
        return err({
          kind: "parse-error",
          message: "bootstrap-keys did not confirm provisioned keys",
        });
      }
      return ok({ deviceId: validId.value, provisioned: true });
    },

    async pairDevice(
      deviceId: string,
      protocol?: PlaudProtocolOverride,
    ): Promise<
      Result<
        { readonly deviceId: string; readonly paired: true },
        PlaudBridgeError
      >
    > {
      const validId = validatePlaudDeviceId(deviceId);
      if (!validId.ok) return validId;

      const res = await runner.exec({
        args: ["pair", "--device", validId.value, ...protocolArgs(protocol)],
        timeoutMs: DEFAULT_CLI_TIMEOUT_MS,
      });
      if (!res.ok) return res;
      if (res.value.exitCode !== 0) {
        return err({
          kind: "cli-failed",
          exitCode: res.value.exitCode,
          message:
            sanitizeSensitiveText(
              res.value.stderr || res.value.stdout,
            ).trim() || "plaud-cli pair failed",
        });
      }
      if (!/\bpaired\b/i.test(res.value.stdout)) {
        return err({
          kind: "parse-error",
          message: "plaud-cli pair did not confirm paired state",
        });
      }
      return ok({ deviceId: validId.value, paired: true });
    },

    async getDeviceStatus(
      deviceId: string,
      protocol?: PlaudProtocolOverride,
    ): Promise<Result<PlaudDeviceStatus, PlaudBridgeError>> {
      const validId = validatePlaudDeviceId(deviceId);
      if (!validId.ok) return validId;

      const res = await runner.exec({
        args: ["status", "--device", validId.value, ...protocolArgs(protocol)],
        timeoutMs: DEFAULT_CLI_TIMEOUT_MS,
      });
      if (!res.ok) return res;
      if (res.value.exitCode !== 0) {
        return err({
          kind: "cli-failed",
          exitCode: res.value.exitCode,
          message:
            sanitizeSensitiveText(
              res.value.stderr || res.value.stdout,
            ).trim() || "plaud-cli status failed",
        });
      }
      return parseStatusOutput(res.value.stdout);
    },

    async listRecordings(
      deviceId: string,
      protocol?: PlaudProtocolOverride,
    ): Promise<Result<readonly PlaudDeviceRecording[], PlaudBridgeError>> {
      const validId = validatePlaudDeviceId(deviceId);
      if (!validId.ok) return validId;

      const res = await runner.exec({
        args: ["list", "--device", validId.value, ...protocolArgs(protocol)],
        timeoutMs: DEFAULT_CLI_TIMEOUT_MS,
      });
      if (!res.ok) return res;
      if (res.value.exitCode !== 0) {
        return err({
          kind: "cli-failed",
          exitCode: res.value.exitCode,
          message:
            sanitizeSensitiveText(
              res.value.stderr || res.value.stdout,
            ).trim() || "plaud-cli list failed",
        });
      }
      return parseListOutput(res.value.stdout);
    },

    async syncRecording(
      deviceId: string,
      sessionId: number,
      options?: PlaudSyncRecordingOptions,
    ): Promise<Result<PlaudSyncRecordingOutcome, PlaudBridgeError>> {
      const validId = validatePlaudDeviceId(deviceId);
      if (!validId.ok) return validId;
      const validSession = validatePlaudSessionId(sessionId);
      if (!validSession.ok) return validSession;

      const recordingId = plaudRecordingId(validId.value, validSession.value);
      const persistentOggPath = resolvePersistentPullPath(
        validId.value,
        validSession.value,
      );

      const existingStatus = await checkVerifiedExistingTrack(recordingId);
      if (!existingStatus.ok) return existingStatus;
      if (existingStatus.value.verified) {
        const enqueuedOnRetry =
          await ensureTranscriptionQueuedIfMissing(recordingId);
        if (!enqueuedOnRetry.ok) return enqueuedOnRetry;
        const hasBackup = await fileExists(persistentOggPath);
        return ok({
          recordingId,
          deviceId: validId.value,
          sessionId: validSession.value,
          blobId: existingStatus.value.blobId,
          byteLength: existingStatus.value.byteLength,
          durationMs: existingStatus.value.durationMs,
          deduplicated: !enqueuedOnRetry.value,
          verifiedBackupPath: hasBackup ? persistentOggPath : undefined,
        });
      }

      const devicePullDir = join(
        pullRootDir,
        sanitizeSegmentForPath(validId.value),
      );
      await mkdir(devicePullDir, { recursive: true, mode: 0o700 });

      const args = [
        "pull",
        "--device",
        validId.value,
        "--session",
        String(validSession.value),
      ];
      if (
        options?.fileSize !== undefined &&
        Number.isInteger(options.fileSize) &&
        options.fileSize > 0
      ) {
        args.push("--size", String(options.fileSize));
      }
      args.push("--out", persistentOggPath, ...protocolArgs(options?.protocol));

      const pulled = await runner.exec({
        args,
        timeoutMs: DEFAULT_PULL_TIMEOUT_MS,
      });
      if (!pulled.ok) return pulled;
      if (pulled.value.exitCode !== 0) {
        return err({
          kind: "cli-failed",
          exitCode: pulled.value.exitCode,
          message:
            sanitizeSensitiveText(
              pulled.value.stderr || pulled.value.stdout,
            ).trim() || "plaud-cli pull failed",
        });
      }

      let bytes: Uint8Array;
      try {
        bytes = new Uint8Array(await readFile(persistentOggPath));
      } catch (cause) {
        return err({
          kind: "invalid-ogg",
          message: `Pulled Ogg output unreadable: ${cause instanceof Error ? cause.message : String(cause)}`,
        });
      }

      const verified = await verifyPlaudOgg(bytes);
      if (!verified.ok) return verified;

      const stored = await storeVerifiedPlaudRecording({
        recordingId,
        title: options?.title ?? `Plaud recording ${validSession.value}`,
        bytes: verified.value.normalizedBytes,
        durationMs: verified.value.durationMs,
      });
      if (!stored.ok) return stored;

      let verifiedBackupPath = persistentOggPath;
      if (options?.keepVerifiedBackupDir !== undefined) {
        await mkdir(options.keepVerifiedBackupDir, {
          recursive: true,
          mode: 0o700,
        });
        const deviceHash = createHash("sha256")
          .update(validId.value)
          .digest("hex")
          .slice(0, 16);
        verifiedBackupPath = join(
          options.keepVerifiedBackupDir,
          `${deviceHash}-s${validSession.value}-${stored.value.blobId.slice(0, 16)}.ogg`,
        );
        await writeFile(verifiedBackupPath, bytes, { mode: 0o600 });

        for (const [receiptSrc, receiptDst] of receiptPathMappingsForOgg(
          persistentOggPath,
          verifiedBackupPath,
        )) {
          if (await fileExists(receiptSrc)) {
            await copyFile(receiptSrc, receiptDst);
          }
        }
      }

      return ok({
        recordingId: stored.value.recordingId,
        deviceId: validId.value,
        sessionId: validSession.value,
        blobId: stored.value.blobId,
        byteLength: stored.value.byteLength,
        durationMs: stored.value.durationMs,
        deduplicated: stored.value.deduplicated,
        verifiedBackupPath,
      });
    },

    async syncAllNewRecordings(
      deviceId: string,
      options?: {
        readonly protocol?: PlaudProtocolOverride;
        readonly keepVerifiedBackupDir?: string;
      },
    ): Promise<Result<PlaudSyncAllOutcome, PlaudBridgeError>> {
      const validId = validatePlaudDeviceId(deviceId);
      if (!validId.ok) return validId;

      const listed = await bridge.listRecordings(
        validId.value,
        options?.protocol,
      );
      if (!listed.ok) return listed;

      const synced: PlaudSyncRecordingOutcome[] = [];
      const skippedSessionIds: number[] = [];
      const failed: PlaudSyncAllFailure[] = [];

      for (const item of listed.value) {
        const recordingId = plaudRecordingId(validId.value, item.sessionId);
        const existingStatus = await checkVerifiedExistingTrack(recordingId);
        let canSkip = existingStatus.ok && existingStatus.value.verified;
        if (canSkip && deps.hasQueuedTranscription !== undefined) {
          const queuedRes = await deps.hasQueuedTranscription(recordingId);
          canSkip = queuedRes.ok && queuedRes.value;
        }
        if (canSkip) {
          skippedSessionIds.push(item.sessionId);
          continue;
        }
        const pulled = await bridge.syncRecording(
          validId.value,
          item.sessionId,
          {
            ...(options?.protocol !== undefined
              ? { protocol: options.protocol }
              : {}),
            ...(options?.keepVerifiedBackupDir !== undefined
              ? { keepVerifiedBackupDir: options.keepVerifiedBackupDir }
              : {}),
            fileSize: item.fileSize,
          },
        );
        if (!pulled.ok) {
          failed.push({ sessionId: item.sessionId, error: pulled.error });
          continue;
        }
        if (pulled.value.deduplicated) {
          skippedSessionIds.push(item.sessionId);
        } else {
          synced.push(pulled.value);
        }
      }

      return ok({
        deviceId: validId.value,
        synced,
        skippedSessionIds,
        failed,
      });
    },

    async deleteFromDevice(
      deviceId: string,
      sessionId: number,
      confirmed: boolean,
      verifiedBackupPath: string,
      protocol?: PlaudProtocolOverride,
    ): Promise<
      Result<
        {
          readonly deviceId: string;
          readonly sessionId: number;
          readonly deleted: true;
        },
        PlaudBridgeError
      >
    > {
      const validId = validatePlaudDeviceId(deviceId);
      if (!validId.ok) return validId;
      const validSession = validatePlaudSessionId(sessionId);
      if (!validSession.ok) return validSession;

      if (confirmed !== true) {
        return err({
          kind: "delete-not-confirmed",
          message:
            "Refusing to delete recording from Plaud device without explicit confirmation",
        });
      }
      const trimmedBackup = verifiedBackupPath.trim();
      if (trimmedBackup.length === 0) {
        return err({
          kind: "backup-invalid",
          message: "Verified local Ogg backup path is required before delete",
        });
      }

      let backupBytes: Uint8Array;
      try {
        backupBytes = new Uint8Array(await readFile(trimmedBackup));
      } catch {
        return err({
          kind: "backup-invalid",
          message:
            "Verified local Ogg backup file does not exist or is unreadable",
        });
      }

      const verified = await verifyPlaudOgg(backupBytes);
      if (!verified.ok) {
        const detail =
          verified.error.kind === "invalid-ogg"
            ? verified.error.message
            : verified.error.kind;
        return err({
          kind: "backup-invalid",
          message: `Local backup failed Ogg Opus verification: ${detail}`,
        });
      }

      const receiptPath = await findAdjacentReceiptPath(trimmedBackup);
      if (receiptPath === undefined) {
        return err({
          kind: "backup-invalid",
          message:
            "Adjacent Plaud pull receipt (.receipt) is required before delete",
        });
      }

      let receiptRaw: string;
      try {
        receiptRaw = await readFile(receiptPath, "utf8");
      } catch {
        return err({
          kind: "backup-invalid",
          message: "Adjacent Plaud pull receipt is unreadable",
        });
      }

      const parsedReceipt = parsePlaudDeleteReceipt(receiptRaw);
      if (!parsedReceipt.ok) {
        return err({
          kind: "backup-invalid",
          message: parsedReceipt.error,
        });
      }
      if (parsedReceipt.value.device !== validId.value) {
        return err({
          kind: "backup-invalid",
          message: "Plaud pull receipt device does not match delete target",
        });
      }
      if (parsedReceipt.value.session !== validSession.value) {
        return err({
          kind: "backup-invalid",
          message: "Plaud pull receipt session does not match delete target",
        });
      }
      const actualSha256 = createHash("sha256")
        .update(backupBytes)
        .digest("hex")
        .toLowerCase();
      if (parsedReceipt.value.sha256 !== actualSha256) {
        return err({
          kind: "backup-invalid",
          message:
            "Plaud pull receipt sha256 does not match verified local backup bytes",
        });
      }

      const res = await runner.exec({
        args: [
          "delete",
          "--device",
          validId.value,
          "--session",
          String(validSession.value),
          "--yes",
          "--ogg",
          trimmedBackup,
          ...protocolArgs(protocol),
        ],
        timeoutMs: DEFAULT_CLI_TIMEOUT_MS,
      });
      if (!res.ok) return res;
      if (res.value.exitCode !== 0) {
        return err({
          kind: "cli-failed",
          exitCode: res.value.exitCode,
          message:
            sanitizeSensitiveText(
              res.value.stderr || res.value.stdout,
            ).trim() || "plaud-cli delete failed",
        });
      }
      return ok({
        deviceId: validId.value,
        sessionId: validSession.value,
        deleted: true,
      });
    },

    async importPlaudOggFile(
      filePath: string,
      options?: PlaudImportFileOptions,
    ): Promise<Result<PlaudImportFileOutcome, PlaudBridgeError>> {
      const trimmedPath = filePath.trim();
      if (trimmedPath.length === 0) {
        return err({
          kind: "invalid-input",
          message: "Import file path must not be empty",
        });
      }
      let bytes: Uint8Array;
      try {
        bytes = new Uint8Array(await readFile(trimmedPath));
      } catch (cause) {
        return err({
          kind: "invalid-ogg",
          message: `Could not read Plaud Ogg file: ${cause instanceof Error ? cause.message : String(cause)}`,
        });
      }

      const verified = await verifyPlaudOgg(bytes);
      if (!verified.ok) return verified;

      const sealedBytes = verified.value.normalizedBytes;
      const prePut = await deps.blobStore.putBlob({ chunks: [sealedBytes] });
      if (!prePut.ok) {
        return err({
          kind: "storage-error",
          message: `Failed to store imported Plaud blob: ${prePut.error.kind}`,
        });
      }
      const recordingId =
        options?.recordingId ??
        `plaud:import:${prePut.value.blobId.slice(0, 16)}`;
      const fallbackTitle = basename(trimmedPath).replace(/\.ogg$/i, "");
      const title =
        options?.title ??
        (fallbackTitle.length > 0 ? fallbackTitle : "Imported Plaud recording");

      return storeVerifiedPlaudRecording({
        recordingId,
        title,
        bytes: sealedBytes,
        durationMs: verified.value.durationMs,
      });
    },

    importPlaudExport(
      options: PlaudExportImportOptions,
    ): Promise<Result<PlaudExportImportOutcome, PlaudExportError>> {
      return exportImporter.importExport(options);
    },
  };

  return bridge;
}
