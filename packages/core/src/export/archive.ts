import {
  decodeWaveformPeaks,
  parseBlobId,
  type BlobId,
  type BlobQuarantined,
  type BlobStore,
  type BlobStoreError,
  type BlobVerified,
  type CryptoHashAdapter,
  type ExclusiveBlobStore,
  type ExclusiveRestoreHandle,
  type WaveformPeaks,
} from "../blobs/index";
import {
  parseRecordingSource,
  parseTrackRole,
  type RecordingRecord,
  type RecordingTrack,
  type TranscriptSegmentRecord,
  type VaultRepository,
  type VaultRepositoryError,
} from "../db/index";
import {
  deriveDeviceId,
  parseDeviceId,
  parseEd25519PublicKeyHex,
  type DeviceRecord,
} from "../identity/index";
import { parseRecordingPolicy } from "../policy/index";
import { err, ok, type Result } from "../result";
import {
  applySyncOps,
  canonicalizeSyncOpForJson,
  compareSyncOpOrder,
  emptySyncLogState,
  listAppliedOps,
  listPendingOps,
  listSyncOpConflicts,
  materializeVaultState,
  parseSyncOp,
  serializeSyncOp,
  type OpId,
  type SyncLogState,
  type SyncOp,
} from "../sync/index";

export const VAULT_ARCHIVE_FORMAT = "cominutes-vault-archive" as const;
export const VAULT_ARCHIVE_VERSION = 1 as const;

export type VaultArchiveBlobEntry = {
  readonly blobId: BlobId;
  readonly status: "Verified" | "Referenced";
  readonly byteLength: number;
  readonly format: "ogg_opus_48k";
  readonly createdAtMs: number;
  readonly bytesBase64: string;
};

export type VaultArchiveManifest = {
  readonly blobCount: number;
  readonly totalBlobBytes: number;
  readonly recordingCount: number;
  readonly transcriptSegmentCount: number;
  readonly deviceCount: number;
  readonly syncOpCount: number;
  readonly blobIds: readonly BlobId[];
  readonly contentSha256: BlobId;
};

export type VaultArchivePayload = {
  readonly blobs: readonly VaultArchiveBlobEntry[];
  readonly recordings: readonly RecordingRecord[];
  readonly transcriptSegments: readonly TranscriptSegmentRecord[];
  readonly devices: readonly DeviceRecord[];
  readonly syncOps: readonly SyncOp[];
};

export type VaultArchive = {
  readonly format: typeof VAULT_ARCHIVE_FORMAT;
  readonly version: typeof VAULT_ARCHIVE_VERSION;
  readonly exportedAtMs: number;
  readonly hostedServicesEnabled: false;
  readonly manifest: VaultArchiveManifest;
  readonly payload: VaultArchivePayload;
};

export type BlobCleanupFailure = {
  readonly blobId: BlobId;
  readonly error: BlobStoreError;
};

export type VaultArchiveError =
  | { readonly kind: "invalid-archive"; readonly message: string }
  | { readonly kind: "invalid-timestamp"; readonly value: unknown }
  | { readonly kind: "repository-error"; readonly error: VaultRepositoryError }
  | { readonly kind: "blob-store-error"; readonly error: BlobStoreError }
  | {
      readonly kind: "blob-tampered";
      readonly expectedBlobId: BlobId;
      readonly quarantined: BlobQuarantined;
    }
  | { readonly kind: "target-blob-corrupt"; readonly blobId: BlobId }
  | { readonly kind: "sync-op-conflict"; readonly opId: OpId }
  | {
      readonly kind: "manifest-tampered";
      readonly expectedDigest: BlobId;
      readonly actualDigest: BlobId;
    }
  | {
      readonly kind: "missing-referenced-blob";
      readonly recordingId: string;
      readonly blobId: BlobId;
    }
  | {
      readonly kind: "orphan-transcript-segment";
      readonly segmentId: string;
      readonly recordingId: string;
    }
  | { readonly kind: "target-vault-not-empty" }
  | {
      readonly kind: "restore-cleanup-failed";
      readonly cause: VaultArchiveError;
      readonly cleanupErrors: readonly BlobCleanupFailure[];
    };

export type ExportVaultDeps = {
  readonly blobStore: BlobStore;
  readonly repository: VaultRepository;
  readonly hash: CryptoHashAdapter;
  readonly exportedAtMs: number;
  readonly syncLog?: SyncLogState;
};

export type RestoreVaultDeps = {
  readonly blobStore: BlobStore;
  readonly repository: VaultRepository;
  readonly hash: CryptoHashAdapter;
  readonly restoredAtMs: number;
};

export type RestoreVaultReport = {
  readonly blobCount: number;
  readonly recordingCount: number;
  readonly transcriptSegmentCount: number;
  readonly deviceCount: number;
  readonly syncOpCount: number;
  readonly syncLog: SyncLogState;
};

const RESTORE_LOCK_TAILS = new Map<string, Promise<void>>();

async function withStringLock<A>(
  key: string,
  fn: () => Promise<A>,
): Promise<A> {
  const previous = RESTORE_LOCK_TAILS.get(key) ?? Promise.resolve();
  let release: () => void = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const nextTail = previous.then(() => gate);
  RESTORE_LOCK_TAILS.set(key, nextTail);
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (RESTORE_LOCK_TAILS.get(key) === nextTail) {
      RESTORE_LOCK_TAILS.delete(key);
    }
  }
}

async function withVaultRestoreLock<A>(
  repository: VaultRepository,
  blobStore: BlobStore,
  fn: () => Promise<A>,
): Promise<A> {
  const repoKey = repository.lockScopeKey;
  const storeKey = blobStore.lockScopeKey;
  if (repoKey === storeKey) {
    return withStringLock(repoKey, fn);
  }
  const first = repoKey < storeKey ? repoKey : storeKey;
  const second = repoKey < storeKey ? storeKey : repoKey;
  return withStringLock(first, () => withStringLock(second, fn));
}

const BASE64_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

const BASE64_DECODE_MAP: ReadonlyMap<string, number> = new Map(
  Array.from(BASE64_ALPHABET, (char, index) => [char, index] as const),
);

function encodeBase64(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i] ?? 0;
    const hasB1 = i + 1 < bytes.length;
    const hasB2 = i + 2 < bytes.length;
    const b1 = hasB1 ? (bytes[i + 1] ?? 0) : 0;
    const b2 = hasB2 ? (bytes[i + 2] ?? 0) : 0;

    const triplet = (b0 << 16) | (b1 << 8) | b2;
    out += BASE64_ALPHABET[(triplet >> 18) & 0x3f] ?? "";
    out += BASE64_ALPHABET[(triplet >> 12) & 0x3f] ?? "";
    out += hasB1 ? (BASE64_ALPHABET[(triplet >> 6) & 0x3f] ?? "") : "=";
    out += hasB2 ? (BASE64_ALPHABET[triplet & 0x3f] ?? "") : "=";
  }
  return out;
}

function validateBase64Syntax(encoded: string): Result<number, string> {
  if (encoded.length === 0) {
    return err("Base64 payload must not be empty");
  }
  if (encoded.length % 4 !== 0) {
    return err("Base64 length must be a multiple of 4");
  }
  const padCount = encoded.endsWith("==") ? 2 : encoded.endsWith("=") ? 1 : 0;
  for (let i = 0; i < encoded.length; i += 4) {
    const isLast = i + 4 === encoded.length;
    const c0 = encoded[i];
    const c1 = encoded[i + 1];
    const c2 = encoded[i + 2];
    const c3 = encoded[i + 3];
    if (
      c0 === undefined ||
      c1 === undefined ||
      c2 === undefined ||
      c3 === undefined
    ) {
      return err("Unexpected end of base64 string");
    }
    const v0 = BASE64_DECODE_MAP.get(c0);
    const v1 = BASE64_DECODE_MAP.get(c1);
    if (v0 === undefined || v1 === undefined) {
      return err("Invalid base64 character");
    }
    if (isLast && padCount === 2) {
      if (c2 !== "=" || c3 !== "=") return err("Invalid base64 padding");
      if ((v1 & 0x0f) !== 0) return err("Non-canonical base64 padding bits");
      continue;
    }
    const v2 = BASE64_DECODE_MAP.get(c2);
    if (v2 === undefined) return err("Invalid base64 character");
    if (isLast && padCount === 1) {
      if (c3 !== "=") return err("Invalid base64 padding");
      if ((v2 & 0x03) !== 0) return err("Non-canonical base64 padding bits");
      continue;
    }
    if (BASE64_DECODE_MAP.get(c3) === undefined) {
      return err("Invalid base64 character");
    }
  }
  return ok((encoded.length / 4) * 3 - padCount);
}

function decodeBase64(encoded: string): Result<Uint8Array, string> {
  const lengthRes = validateBase64Syntax(encoded);
  if (!lengthRes.ok) return lengthRes;
  const padCount = encoded.endsWith("==") ? 2 : encoded.endsWith("=") ? 1 : 0;
  const out = new Uint8Array(lengthRes.value);
  let outIndex = 0;

  for (let i = 0; i < encoded.length; i += 4) {
    const isLast = i + 4 === encoded.length;
    const c0 = encoded[i];
    const c1 = encoded[i + 1];
    const c2 = encoded[i + 2];
    const c3 = encoded[i + 3];
    if (
      c0 === undefined ||
      c1 === undefined ||
      c2 === undefined ||
      c3 === undefined
    ) {
      return err("Unexpected end of base64 string");
    }
    const v0 = BASE64_DECODE_MAP.get(c0) ?? 0;
    const v1 = BASE64_DECODE_MAP.get(c1) ?? 0;

    if (isLast && padCount === 2) {
      out[outIndex++] = (v0 << 2) | (v1 >> 4);
      continue;
    }

    const v2 = BASE64_DECODE_MAP.get(c2) ?? 0;
    if (isLast && padCount === 1) {
      out[outIndex++] = (v0 << 2) | (v1 >> 4);
      out[outIndex++] = ((v1 & 0x0f) << 4) | (v2 >> 2);
      continue;
    }

    const v3 = BASE64_DECODE_MAP.get(c3) ?? 0;
    out[outIndex++] = (v0 << 2) | (v1 >> 4);
    out[outIndex++] = ((v1 & 0x0f) << 4) | (v2 >> 2);
    out[outIndex++] = ((v2 & 0x03) << 6) | v3;
  }

  return ok(out);
}

function compareLex(left: string, right: string): -1 | 0 | 1 {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPlainArray(value: unknown): value is readonly unknown[] {
  return (
    Array.isArray(value) && Object.getPrototypeOf(value) === Array.prototype
  );
}

function readOwn(record: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

function canonicalizeDevice(device: DeviceRecord): Record<string, unknown> {
  switch (device.status) {
    case "Paired":
      return {
        status: "Paired",
        deviceId: device.deviceId,
        label: device.label,
        publicKeyHex: device.publicKeyHex,
        createdAtMs: device.createdAtMs,
      };
    case "Revoked":
      return {
        status: "Revoked",
        deviceId: device.deviceId,
        label: device.label,
        publicKeyHex: device.publicKeyHex,
        createdAtMs: device.createdAtMs,
        revokedAtMs: device.revokedAtMs,
        revokedReason: device.revokedReason,
      };
    default: {
      const exhaustive: never = device;
      return exhaustive;
    }
  }
}

function canonicalizeMetadataSections(payload: VaultArchivePayload): {
  readonly recordings: readonly Record<string, unknown>[];
  readonly transcriptSegments: readonly Record<string, unknown>[];
  readonly devices: readonly Record<string, unknown>[];
  readonly syncOps: readonly Record<string, unknown>[];
} {
  const recordings = [...payload.recordings]
    .sort((a, b) => compareLex(a.recordingId, b.recordingId))
    .map((r) => ({
      recordingId: r.recordingId,
      title: r.title,
      source: r.source,
      policy: {
        inference: {
          audio: r.policy.inference.audio,
          text: r.policy.inference.text,
        },
        visibility: r.policy.visibility,
      },
      policyVersion: r.policyVersion,
      durationMs: r.durationMs,
      createdAtMs: r.createdAtMs,
      updatedAtMs: r.updatedAtMs,
      tracks: [...r.tracks]
        .sort((a, b) => compareLex(a.trackRole, b.trackRole))
        .map((t) => ({
          recordingId: t.recordingId,
          trackRole: t.trackRole,
          blobId: t.blobId,
          waveformPeaks:
            t.waveformPeaks !== undefined
              ? {
                  version: t.waveformPeaks.version,
                  bucketCount: t.waveformPeaks.bucketCount,
                  peaks: [...t.waveformPeaks.peaks],
                }
              : null,
        })),
    }));

  const transcriptSegments = [...payload.transcriptSegments]
    .sort((a, b) => {
      const recCmp = compareLex(a.recordingId, b.recordingId);
      if (recCmp !== 0) return recCmp;
      if (a.startMs !== b.startMs) return a.startMs < b.startMs ? -1 : 1;
      return compareLex(a.segmentId, b.segmentId);
    })
    .map((s) => ({
      segmentId: s.segmentId,
      recordingId: s.recordingId,
      trackRole: s.trackRole,
      speakerLabel: s.speakerLabel ?? null,
      startMs: s.startMs,
      endMs: s.endMs,
      text: s.text,
      revision: s.revision,
    }));

  const devices = [...payload.devices]
    .sort((a, b) => {
      if (a.createdAtMs !== b.createdAtMs) {
        return a.createdAtMs < b.createdAtMs ? -1 : 1;
      }
      return compareLex(a.deviceId, b.deviceId);
    })
    .map(canonicalizeDevice);

  const syncOps = [...payload.syncOps]
    .sort(compareSyncOpOrder)
    .map(canonicalizeSyncOpForJson);

  return { recordings, transcriptSegments, devices, syncOps };
}

function canonicalizePayloadForJson(
  payload: VaultArchivePayload,
): Record<string, unknown> {
  const blobs = [...payload.blobs]
    .sort((a, b) => compareLex(a.blobId, b.blobId))
    .map((b) => ({
      blobId: b.blobId,
      status: b.status,
      byteLength: b.byteLength,
      format: b.format,
      createdAtMs: b.createdAtMs,
      bytesBase64: b.bytesBase64,
    }));

  const sections = canonicalizeMetadataSections(payload);
  return {
    blobs,
    recordings: sections.recordings,
    transcriptSegments: sections.transcriptSegments,
    devices: sections.devices,
    syncOps: sections.syncOps,
  };
}

type EnvelopeDigestInput = {
  readonly format: typeof VAULT_ARCHIVE_FORMAT;
  readonly version: typeof VAULT_ARCHIVE_VERSION;
  readonly exportedAtMs: number;
  readonly hostedServicesEnabled: false;
  readonly manifest: Omit<VaultArchiveManifest, "contentSha256">;
  readonly payload: VaultArchivePayload;
};

async function computeEnvelopeDigest(
  input: EnvelopeDigestInput,
  hash: CryptoHashAdapter,
): Promise<Result<BlobId, VaultArchiveError>> {
  const blobMeta = [...input.payload.blobs]
    .sort((a, b) => compareLex(a.blobId, b.blobId))
    .map((b) => ({
      blobId: b.blobId,
      status: b.status,
      byteLength: b.byteLength,
      format: b.format,
      createdAtMs: b.createdAtMs,
    }));
  const sections = canonicalizeMetadataSections(input.payload);
  const canonicalEnvelopeJson = JSON.stringify({
    format: input.format,
    version: input.version,
    exportedAtMs: input.exportedAtMs,
    hostedServicesEnabled: input.hostedServicesEnabled,
    manifest: {
      blobCount: input.manifest.blobCount,
      totalBlobBytes: input.manifest.totalBlobBytes,
      recordingCount: input.manifest.recordingCount,
      transcriptSegmentCount: input.manifest.transcriptSegmentCount,
      deviceCount: input.manifest.deviceCount,
      syncOpCount: input.manifest.syncOpCount,
      blobIds: [...input.manifest.blobIds],
    },
    payload: {
      blobs: blobMeta,
      recordings: sections.recordings,
      transcriptSegments: sections.transcriptSegments,
      devices: sections.devices,
      syncOps: sections.syncOps,
    },
  });
  const digestHex = await hash.sha256Hex([
    new TextEncoder().encode(canonicalEnvelopeJson),
  ]);
  const parsed = parseBlobId(digestHex);
  if (!parsed.ok) {
    return err({
      kind: "invalid-archive",
      message: "Crypto adapter produced invalid SHA-256 digest",
    });
  }
  return ok(parsed.value);
}

export function serializeVaultArchive(archive: VaultArchive): string {
  return JSON.stringify({
    format: archive.format,
    version: archive.version,
    exportedAtMs: archive.exportedAtMs,
    hostedServicesEnabled: archive.hostedServicesEnabled,
    manifest: {
      blobCount: archive.manifest.blobCount,
      totalBlobBytes: archive.manifest.totalBlobBytes,
      recordingCount: archive.manifest.recordingCount,
      transcriptSegmentCount: archive.manifest.transcriptSegmentCount,
      deviceCount: archive.manifest.deviceCount,
      syncOpCount: archive.manifest.syncOpCount,
      blobIds: [...archive.manifest.blobIds],
      contentSha256: archive.manifest.contentSha256,
    },
    payload: canonicalizePayloadForJson(archive.payload),
  });
}

function decodeBlobEntry(
  input: unknown,
): Result<VaultArchiveBlobEntry, VaultArchiveError> {
  if (!isRecord(input)) {
    return err({
      kind: "invalid-archive",
      message: "Blob entry must be an object",
    });
  }
  const blobIdRes = parseBlobId(readOwn(input, "blobId"));
  const status = readOwn(input, "status");
  const byteLength = readOwn(input, "byteLength");
  const format = readOwn(input, "format");
  const createdAtMs = readOwn(input, "createdAtMs");
  const bytesBase64 = readOwn(input, "bytesBase64");
  if (
    !blobIdRes.ok ||
    (status !== "Verified" && status !== "Referenced") ||
    !isPositiveSafeInt(byteLength) ||
    format !== "ogg_opus_48k" ||
    !isNonNegativeSafeInt(createdAtMs) ||
    typeof bytesBase64 !== "string"
  ) {
    return err({ kind: "invalid-archive", message: "Invalid blob entry" });
  }
  const syntaxRes = validateBase64Syntax(bytesBase64);
  if (!syntaxRes.ok || syntaxRes.value === 0) {
    return err({
      kind: "invalid-archive",
      message: "Invalid or empty blob base64 payload",
    });
  }
  return ok({
    blobId: blobIdRes.value,
    status,
    byteLength,
    format,
    createdAtMs,
    bytesBase64,
  });
}

function decodeTrack(
  input: unknown,
): Result<RecordingTrack, VaultArchiveError> {
  if (!isRecord(input)) {
    return err({ kind: "invalid-archive", message: "Track must be an object" });
  }
  const recordingId = readOwn(input, "recordingId");
  const trackRole = parseTrackRole(readOwn(input, "trackRole"));
  const blobIdRes = parseBlobId(readOwn(input, "blobId"));
  if (
    typeof recordingId !== "string" ||
    recordingId.length === 0 ||
    trackRole === undefined ||
    !blobIdRes.ok
  ) {
    return err({ kind: "invalid-archive", message: "Invalid recording track" });
  }
  const rawPeaks = readOwn(input, "waveformPeaks");
  let waveformPeaks: WaveformPeaks | undefined;
  if (rawPeaks !== undefined && rawPeaks !== null) {
    const parsedPeaks = decodeWaveformPeaks(rawPeaks);
    if (!parsedPeaks.ok) {
      return err({
        kind: "invalid-archive",
        message: "Invalid track waveform peaks",
      });
    }
    waveformPeaks = parsedPeaks.value;
  }
  return ok({
    recordingId,
    trackRole,
    blobId: blobIdRes.value,
    waveformPeaks,
  });
}

function decodeRecording(
  input: unknown,
): Result<RecordingRecord, VaultArchiveError> {
  if (!isRecord(input)) {
    return err({
      kind: "invalid-archive",
      message: "Recording must be an object",
    });
  }
  const recordingId = readOwn(input, "recordingId");
  const title = readOwn(input, "title");
  const source = parseRecordingSource(readOwn(input, "source"));
  const policyRes = parseRecordingPolicy(readOwn(input, "policy"));
  const policyVersion = readOwn(input, "policyVersion");
  const durationMs = readOwn(input, "durationMs");
  const createdAtMs = readOwn(input, "createdAtMs");
  const updatedAtMs = readOwn(input, "updatedAtMs");
  const rawTracks = readOwn(input, "tracks");
  if (
    typeof recordingId !== "string" ||
    recordingId.length === 0 ||
    typeof title !== "string" ||
    source === undefined ||
    !policyRes.ok ||
    !isPositiveSafeInt(policyVersion) ||
    !isNonNegativeSafeInt(durationMs) ||
    !isNonNegativeSafeInt(createdAtMs) ||
    !isNonNegativeSafeInt(updatedAtMs) ||
    updatedAtMs < createdAtMs ||
    !isPlainArray(rawTracks)
  ) {
    return err({
      kind: "invalid-archive",
      message: "Invalid recording entry",
    });
  }
  const tracks: RecordingTrack[] = [];
  for (let i = 0; i < rawTracks.length; i++) {
    if (!Object.hasOwn(rawTracks, i)) {
      return err({
        kind: "invalid-archive",
        message: "Recording tracks array must not be sparse",
      });
    }
    const parsedTrack = decodeTrack(rawTracks[i]);
    if (!parsedTrack.ok) return parsedTrack;
    if (parsedTrack.value.recordingId !== recordingId) {
      return err({
        kind: "invalid-archive",
        message: "Track recordingId disagrees with parent recording",
      });
    }
    tracks.push(parsedTrack.value);
  }
  return ok({
    recordingId,
    title,
    source,
    policy: policyRes.value,
    policyVersion,
    durationMs,
    createdAtMs,
    updatedAtMs,
    tracks,
  });
}

function decodeTranscriptSegment(
  input: unknown,
): Result<TranscriptSegmentRecord, VaultArchiveError> {
  if (!isRecord(input)) {
    return err({
      kind: "invalid-archive",
      message: "Transcript segment must be an object",
    });
  }
  const segmentId = readOwn(input, "segmentId");
  const recordingId = readOwn(input, "recordingId");
  const trackRole = parseTrackRole(readOwn(input, "trackRole"));
  const rawSpeaker = readOwn(input, "speakerLabel");
  const startMs = readOwn(input, "startMs");
  const endMs = readOwn(input, "endMs");
  const text = readOwn(input, "text");
  const revision = readOwn(input, "revision");
  if (
    typeof segmentId !== "string" ||
    segmentId.length === 0 ||
    typeof recordingId !== "string" ||
    recordingId.length === 0 ||
    trackRole === undefined ||
    (rawSpeaker !== null &&
      rawSpeaker !== undefined &&
      typeof rawSpeaker !== "string") ||
    !isNonNegativeSafeInt(startMs) ||
    !isNonNegativeSafeInt(endMs) ||
    endMs < startMs ||
    typeof text !== "string" ||
    !isPositiveSafeInt(revision)
  ) {
    return err({
      kind: "invalid-archive",
      message: "Invalid transcript segment entry",
    });
  }
  return ok({
    segmentId,
    recordingId,
    trackRole,
    speakerLabel: typeof rawSpeaker === "string" ? rawSpeaker : undefined,
    startMs,
    endMs,
    text,
    revision,
  });
}

function decodeDevice(input: unknown): Result<DeviceRecord, VaultArchiveError> {
  if (!isRecord(input)) {
    return err({
      kind: "invalid-archive",
      message: "Device must be an object",
    });
  }
  const status = readOwn(input, "status");
  const deviceIdRes = parseDeviceId(readOwn(input, "deviceId"));
  const label = readOwn(input, "label");
  const keyRes = parseEd25519PublicKeyHex(readOwn(input, "publicKeyHex"));
  const createdAtMs = readOwn(input, "createdAtMs");
  if (
    !deviceIdRes.ok ||
    typeof label !== "string" ||
    label.trim().length === 0 ||
    !keyRes.ok ||
    !isNonNegativeSafeInt(createdAtMs)
  ) {
    return err({ kind: "invalid-archive", message: "Invalid device entry" });
  }
  if (status === "Paired") {
    return ok({
      status: "Paired",
      deviceId: deviceIdRes.value,
      label,
      publicKeyHex: keyRes.value,
      createdAtMs,
    });
  }
  if (status === "Revoked") {
    const revokedAtMs = readOwn(input, "revokedAtMs");
    const revokedReason = readOwn(input, "revokedReason");
    if (
      !isNonNegativeSafeInt(revokedAtMs) ||
      typeof revokedReason !== "string" ||
      revokedReason.trim().length === 0
    ) {
      return err({
        kind: "invalid-archive",
        message: "Invalid revoked device entry",
      });
    }
    return ok({
      status: "Revoked",
      deviceId: deviceIdRes.value,
      label,
      publicKeyHex: keyRes.value,
      createdAtMs,
      revokedAtMs,
      revokedReason,
    });
  }
  return err({ kind: "invalid-archive", message: "Unknown device status" });
}

function decodeArrayItems<A>(
  raw: readonly unknown[],
  label: string,
  decodeItem: (item: unknown) => Result<A, VaultArchiveError>,
): Result<readonly A[], VaultArchiveError> {
  const out: A[] = [];
  for (let i = 0; i < raw.length; i++) {
    if (!Object.hasOwn(raw, i)) {
      return err({
        kind: "invalid-archive",
        message: `${label} array must not be sparse`,
      });
    }
    const decoded = decodeItem(raw[i]);
    if (!decoded.ok) return decoded;
    out.push(decoded.value);
  }
  return ok(out);
}

export function decodeVaultArchive(
  input: unknown,
): Result<VaultArchive, VaultArchiveError> {
  if (!isRecord(input)) {
    return err({
      kind: "invalid-archive",
      message: "Archive must be an object",
    });
  }
  if (readOwn(input, "format") !== VAULT_ARCHIVE_FORMAT) {
    return err({
      kind: "invalid-archive",
      message: "Unsupported vault archive format",
    });
  }
  if (readOwn(input, "version") !== VAULT_ARCHIVE_VERSION) {
    return err({
      kind: "invalid-archive",
      message: "Unsupported vault archive version",
    });
  }
  const exportedAtMs = readOwn(input, "exportedAtMs");
  if (!isNonNegativeSafeInt(exportedAtMs)) {
    return err({ kind: "invalid-timestamp", value: exportedAtMs });
  }
  if (readOwn(input, "hostedServicesEnabled") !== false) {
    return err({
      kind: "invalid-archive",
      message: "Archive must declare hostedServicesEnabled: false",
    });
  }

  const rawManifest = readOwn(input, "manifest");
  if (!isRecord(rawManifest)) {
    return err({
      kind: "invalid-archive",
      message: "Archive manifest missing",
    });
  }
  const blobCount = readOwn(rawManifest, "blobCount");
  const totalBlobBytes = readOwn(rawManifest, "totalBlobBytes");
  const recordingCount = readOwn(rawManifest, "recordingCount");
  const transcriptSegmentCount = readOwn(rawManifest, "transcriptSegmentCount");
  const deviceCount = readOwn(rawManifest, "deviceCount");
  const syncOpCount = readOwn(rawManifest, "syncOpCount");
  const rawBlobIds = readOwn(rawManifest, "blobIds");
  const contentSha256Res = parseBlobId(readOwn(rawManifest, "contentSha256"));
  if (
    !isNonNegativeSafeInt(blobCount) ||
    !isNonNegativeSafeInt(totalBlobBytes) ||
    !isNonNegativeSafeInt(recordingCount) ||
    !isNonNegativeSafeInt(transcriptSegmentCount) ||
    !isNonNegativeSafeInt(deviceCount) ||
    !isNonNegativeSafeInt(syncOpCount) ||
    !isPlainArray(rawBlobIds) ||
    !contentSha256Res.ok
  ) {
    return err({
      kind: "invalid-archive",
      message: "Invalid archive manifest",
    });
  }
  const blobIdsRes = decodeArrayItems(
    rawBlobIds,
    "manifest.blobIds",
    (item) => {
      const parsedId = parseBlobId(item);
      return parsedId.ok
        ? ok(parsedId.value)
        : err({ kind: "invalid-archive", message: "Invalid manifest blobId" });
    },
  );
  if (!blobIdsRes.ok) return blobIdsRes;

  const rawPayload = readOwn(input, "payload");
  if (!isRecord(rawPayload)) {
    return err({ kind: "invalid-archive", message: "Archive payload missing" });
  }
  const rawBlobs = readOwn(rawPayload, "blobs");
  const rawRecordings = readOwn(rawPayload, "recordings");
  const rawSegments = readOwn(rawPayload, "transcriptSegments");
  const rawDevices = readOwn(rawPayload, "devices");
  const rawSyncOps = readOwn(rawPayload, "syncOps");
  if (
    !isPlainArray(rawBlobs) ||
    !isPlainArray(rawRecordings) ||
    !isPlainArray(rawSegments) ||
    !isPlainArray(rawDevices) ||
    !isPlainArray(rawSyncOps)
  ) {
    return err({
      kind: "invalid-archive",
      message: "Archive payload sections must be arrays",
    });
  }

  const blobs = decodeArrayItems(rawBlobs, "blobs", decodeBlobEntry);
  if (!blobs.ok) return blobs;

  const recordings = decodeArrayItems(
    rawRecordings,
    "recordings",
    decodeRecording,
  );
  if (!recordings.ok) return recordings;

  const transcriptSegments = decodeArrayItems(
    rawSegments,
    "transcriptSegments",
    decodeTranscriptSegment,
  );
  if (!transcriptSegments.ok) return transcriptSegments;

  const devices = decodeArrayItems(rawDevices, "devices", decodeDevice);
  if (!devices.ok) return devices;

  const syncOps = decodeArrayItems(rawSyncOps, "syncOps", (item) => {
    const decoded = parseSyncOp(item);
    return decoded.ok
      ? ok(decoded.value)
      : err({
          kind: "invalid-archive",
          message: "Invalid sync operation in archive",
        });
  });
  if (!syncOps.ok) return syncOps;

  return ok({
    format: VAULT_ARCHIVE_FORMAT,
    version: VAULT_ARCHIVE_VERSION,
    exportedAtMs,
    hostedServicesEnabled: false,
    manifest: {
      blobCount,
      totalBlobBytes,
      recordingCount,
      transcriptSegmentCount,
      deviceCount,
      syncOpCount,
      blobIds: blobIdsRes.value,
      contentSha256: contentSha256Res.value,
    },
    payload: {
      blobs: blobs.value,
      recordings: recordings.value,
      transcriptSegments: transcriptSegments.value,
      devices: devices.value,
      syncOps: syncOps.value,
    },
  });
}

export function parseVaultArchive(
  raw: string,
): Result<VaultArchive, VaultArchiveError> {
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch {
    return err({
      kind: "invalid-archive",
      message: "Malformed vault archive JSON",
    });
  }
  return decodeVaultArchive(decoded);
}

function mergeSyncOpsChecked(
  repoOps: readonly SyncOp[],
  syncLog: SyncLogState | undefined,
): Result<readonly SyncOp[], VaultArchiveError> {
  if (syncLog !== undefined) {
    const conflicts = listSyncOpConflicts(syncLog);
    const firstConflict = conflicts[0];
    if (firstConflict !== undefined) {
      return err({ kind: "sync-op-conflict", opId: firstConflict.opId });
    }
  }
  const opsById = new Map<
    OpId,
    { readonly op: SyncOp; readonly json: string }
  >();
  const addChecked = (op: SyncOp): Result<void, VaultArchiveError> => {
    const json = serializeSyncOp(op);
    const existing = opsById.get(op.opId);
    if (existing !== undefined) {
      if (existing.json !== json) {
        return err({ kind: "sync-op-conflict", opId: op.opId });
      }
      return ok(undefined);
    }
    opsById.set(op.opId, { op, json });
    return ok(undefined);
  };

  for (const op of repoOps) {
    const res = addChecked(op);
    if (!res.ok) return res;
  }
  if (syncLog !== undefined) {
    for (const op of listAppliedOps(syncLog)) {
      const res = addChecked(op);
      if (!res.ok) return res;
    }
    for (const op of listPendingOps(syncLog)) {
      const res = addChecked(op);
      if (!res.ok) return res;
    }
  }
  const merged = Array.from(opsById.values(), (entry) => entry.op);
  merged.sort(compareSyncOpOrder);
  return ok(merged);
}

export async function exportVault(
  deps: ExportVaultDeps,
): Promise<Result<VaultArchive, VaultArchiveError>> {
  if (!isNonNegativeSafeInt(deps.exportedAtMs)) {
    return err({ kind: "invalid-timestamp", value: deps.exportedAtMs });
  }

  const snapshotRes = await deps.repository.readVaultSnapshot();
  if (!snapshotRes.ok) {
    return err({ kind: "repository-error", error: snapshotRes.error });
  }
  const snapshot = snapshotRes.value;

  const mergedOpsRes = mergeSyncOpsChecked(snapshot.syncOps, deps.syncLog);
  if (!mergedOpsRes.ok) return mergedOpsRes;
  const syncOps = mergedOpsRes.value;

  const replayedLog = applySyncOps(emptySyncLogState(), syncOps);
  const replayedConflicts = listSyncOpConflicts(replayedLog);
  const firstReplayedConflict = replayedConflicts[0];
  if (firstReplayedConflict !== undefined) {
    return err({ kind: "sync-op-conflict", opId: firstReplayedConflict.opId });
  }
  const materializedLog = materializeVaultState(replayedLog);
  const tombstonedIds = new Set(Object.keys(materializedLog.tombstones));

  const recordings = snapshot.recordings
    .filter((r) => !tombstonedIds.has(r.recordingId))
    .sort((a, b) => compareLex(a.recordingId, b.recordingId));
  const recordingIdSet = new Set(recordings.map((r) => r.recordingId));

  const transcriptSegments = snapshot.transcriptSegments
    .filter((s) => !tombstonedIds.has(s.recordingId))
    .sort((a, b) => {
      const recCmp = compareLex(a.recordingId, b.recordingId);
      if (recCmp !== 0) return recCmp;
      if (a.startMs !== b.startMs) return a.startMs < b.startMs ? -1 : 1;
      return compareLex(a.segmentId, b.segmentId);
    });

  for (const segment of transcriptSegments) {
    if (!recordingIdSet.has(segment.recordingId)) {
      return err({
        kind: "orphan-transcript-segment",
        segmentId: segment.segmentId,
        recordingId: segment.recordingId,
      });
    }
  }

  const verifiedBlobRows = snapshot.blobs
    .filter(
      (b): b is typeof b & { readonly status: "Verified" | "Referenced" } =>
        b.status === "Verified" || b.status === "Referenced",
    )
    .sort((a, b) => compareLex(a.blobId, b.blobId));
  const verifiedBlobIds = new Set(verifiedBlobRows.map((b) => b.blobId));

  const referencedBlobIds = new Set<BlobId>();
  for (const recording of recordings) {
    for (const track of recording.tracks) {
      if (!verifiedBlobIds.has(track.blobId)) {
        return err({
          kind: "missing-referenced-blob",
          recordingId: recording.recordingId,
          blobId: track.blobId,
        });
      }
      referencedBlobIds.add(track.blobId);
    }
  }

  for (const crdtRec of Object.values(materializedLog.recordings)) {
    for (const track of crdtRec.tracks) {
      if (!verifiedBlobIds.has(track.blobId)) {
        return err({
          kind: "missing-referenced-blob",
          recordingId: crdtRec.recordingId,
          blobId: track.blobId,
        });
      }
    }
  }

  const blobEntries: VaultArchiveBlobEntry[] = [];
  let totalBlobBytes = 0;
  for (const row of verifiedBlobRows) {
    const bytesRes = await deps.blobStore.getVerifiedBlob(row.blobId);
    if (!bytesRes.ok) {
      return err({ kind: "blob-store-error", error: bytesRes.error });
    }
    if (bytesRes.value.byteLength !== row.byteLength) {
      return err({
        kind: "invalid-archive",
        message: "Verified blob byte length disagrees with repository metadata",
      });
    }
    totalBlobBytes += bytesRes.value.byteLength;
    blobEntries.push({
      blobId: row.blobId,
      status: referencedBlobIds.has(row.blobId) ? "Referenced" : "Verified",
      byteLength: row.byteLength,
      format: row.format,
      createdAtMs: row.createdAtMs,
      bytesBase64: encodeBase64(bytesRes.value),
    });
  }

  const devices = [...snapshot.devices].sort((a, b) => {
    if (a.createdAtMs !== b.createdAtMs) {
      return a.createdAtMs < b.createdAtMs ? -1 : 1;
    }
    return compareLex(a.deviceId, b.deviceId);
  });

  const payload: VaultArchivePayload = {
    blobs: blobEntries,
    recordings,
    transcriptSegments,
    devices,
    syncOps,
  };

  const manifestWithoutDigest = {
    blobCount: blobEntries.length,
    totalBlobBytes,
    recordingCount: recordings.length,
    transcriptSegmentCount: transcriptSegments.length,
    deviceCount: devices.length,
    syncOpCount: syncOps.length,
    blobIds: blobEntries.map((b) => b.blobId),
  };

  const digestRes = await computeEnvelopeDigest(
    {
      format: VAULT_ARCHIVE_FORMAT,
      version: VAULT_ARCHIVE_VERSION,
      exportedAtMs: deps.exportedAtMs,
      hostedServicesEnabled: false,
      manifest: manifestWithoutDigest,
      payload,
    },
    deps.hash,
  );
  if (!digestRes.ok) return digestRes;

  return ok({
    format: VAULT_ARCHIVE_FORMAT,
    version: VAULT_ARCHIVE_VERSION,
    exportedAtMs: deps.exportedAtMs,
    hostedServicesEnabled: false,
    manifest: {
      ...manifestWithoutDigest,
      contentSha256: digestRes.value,
    },
    payload,
  });
}

function validateArchiveReferentialIntegrity(
  archive: VaultArchive,
): Result<SyncLogState, VaultArchiveError> {
  const { manifest, payload } = archive;
  if (
    manifest.blobCount !== payload.blobs.length ||
    manifest.recordingCount !== payload.recordings.length ||
    manifest.transcriptSegmentCount !== payload.transcriptSegments.length ||
    manifest.deviceCount !== payload.devices.length ||
    manifest.syncOpCount !== payload.syncOps.length ||
    manifest.blobIds.length !== payload.blobs.length
  ) {
    return err({
      kind: "invalid-archive",
      message: "Archive manifest counts disagree with payload",
    });
  }

  let totalBytes = 0;
  const blobIds = new Set<BlobId>();
  for (let i = 0; i < payload.blobs.length; i++) {
    const entry = payload.blobs[i];
    const manifestId = manifest.blobIds[i];
    if (entry === undefined || manifestId === undefined) {
      return err({
        kind: "invalid-archive",
        message: "Missing blob entry at manifest index",
      });
    }
    if (entry.blobId !== manifestId) {
      return err({
        kind: "invalid-archive",
        message: "Manifest blobIds disagree with payload blobs",
      });
    }
    if (blobIds.has(entry.blobId)) {
      return err({
        kind: "invalid-archive",
        message: "Duplicate blobId in archive",
      });
    }
    blobIds.add(entry.blobId);
    totalBytes += entry.byteLength;
  }

  if (totalBytes !== manifest.totalBlobBytes) {
    return err({
      kind: "invalid-archive",
      message: "Manifest totalBlobBytes disagrees with payload blobs",
    });
  }

  const recordingIds = new Set<string>();
  for (const recording of payload.recordings) {
    recordingIds.add(recording.recordingId);
    for (const track of recording.tracks) {
      if (!blobIds.has(track.blobId)) {
        return err({
          kind: "missing-referenced-blob",
          recordingId: recording.recordingId,
          blobId: track.blobId,
        });
      }
    }
  }

  for (const segment of payload.transcriptSegments) {
    if (!recordingIds.has(segment.recordingId)) {
      return err({
        kind: "orphan-transcript-segment",
        segmentId: segment.segmentId,
        recordingId: segment.recordingId,
      });
    }
  }

  const seenOps = new Map<OpId, string>();
  for (const op of payload.syncOps) {
    const canonical = serializeSyncOp(op);
    const existing = seenOps.get(op.opId);
    if (existing !== undefined) {
      if (existing !== canonical) {
        return err({ kind: "sync-op-conflict", opId: op.opId });
      }
      return err({
        kind: "invalid-archive",
        message: "Duplicate sync opId in archive",
      });
    }
    seenOps.set(op.opId, canonical);
  }

  const syncLog = applySyncOps(emptySyncLogState(), payload.syncOps);
  const logConflicts = listSyncOpConflicts(syncLog);
  const firstConflict = logConflicts[0];
  if (firstConflict !== undefined) {
    return err({ kind: "sync-op-conflict", opId: firstConflict.opId });
  }
  const materialized = materializeVaultState(syncLog);
  for (const crdtRec of Object.values(materialized.recordings)) {
    for (const track of crdtRec.tracks) {
      if (!blobIds.has(track.blobId)) {
        return err({
          kind: "missing-referenced-blob",
          recordingId: crdtRec.recordingId,
          blobId: track.blobId,
        });
      }
    }
  }

  return ok(syncLog);
}

async function restoreVaultLocked(
  rawArchive: unknown,
  deps: RestoreVaultDeps,
): Promise<Result<RestoreVaultReport, VaultArchiveError>> {
  if (!isNonNegativeSafeInt(deps.restoredAtMs)) {
    return err({ kind: "invalid-timestamp", value: deps.restoredAtMs });
  }

  const decodedArchive = decodeVaultArchive(rawArchive);
  if (!decodedArchive.ok) return decodedArchive;
  const archive = decodedArchive.value;

  const initRes = await deps.repository.initialize();
  if (!initRes.ok) {
    return err({ kind: "repository-error", error: initRes.error });
  }

  const integrityRes = validateArchiveReferentialIntegrity(archive);
  if (!integrityRes.ok) return integrityRes;
  const syncLog = integrityRes.value;

  const decodedBlobs: Array<{
    readonly entry: VaultArchiveBlobEntry;
    readonly bytes: Uint8Array;
  }> = [];
  let precheckTamperedBlob:
    | {
        readonly entry: VaultArchiveBlobEntry;
        readonly bytes: Uint8Array;
      }
    | undefined;

  for (const entry of archive.payload.blobs) {
    const decoded = decodeBase64(entry.bytesBase64);
    if (!decoded.ok || decoded.value.byteLength === 0) {
      return err({
        kind: "invalid-archive",
        message: "Invalid or empty base64 blob data",
      });
    }
    const bytes = decoded.value;
    const actualHex = await deps.hash.sha256Hex([bytes]);
    if (actualHex !== entry.blobId) {
      precheckTamperedBlob = { entry, bytes };
      break;
    }
    if (bytes.byteLength !== entry.byteLength) {
      return err({
        kind: "invalid-archive",
        message: "Decoded blob byte length disagrees with manifest",
      });
    }
    decodedBlobs.push({ entry, bytes });
  }

  if (precheckTamperedBlob === undefined) {
    const actualDigestRes = await computeEnvelopeDigest(
      {
        format: archive.format,
        version: archive.version,
        exportedAtMs: archive.exportedAtMs,
        hostedServicesEnabled: archive.hostedServicesEnabled,
        manifest: {
          blobCount: archive.manifest.blobCount,
          totalBlobBytes: archive.manifest.totalBlobBytes,
          recordingCount: archive.manifest.recordingCount,
          transcriptSegmentCount: archive.manifest.transcriptSegmentCount,
          deviceCount: archive.manifest.deviceCount,
          syncOpCount: archive.manifest.syncOpCount,
          blobIds: archive.manifest.blobIds,
        },
        payload: archive.payload,
      },
      deps.hash,
    );
    if (!actualDigestRes.ok) return actualDigestRes;
    if (actualDigestRes.value !== archive.manifest.contentSha256) {
      return err({
        kind: "manifest-tampered",
        expectedDigest: archive.manifest.contentSha256,
        actualDigest: actualDigestRes.value,
      });
    }

    for (const device of archive.payload.devices) {
      const derived = await deriveDeviceId(device.publicKeyHex, deps.hash);
      if (!derived.ok || derived.value !== device.deviceId) {
        return err({
          kind: "repository-error",
          error: {
            kind: "invalid-device",
            message: "DeviceId does not match Ed25519 public key",
          },
        });
      }
    }
  }

  const tombstonedIds = new Set(
    Object.keys(materializeVaultState(syncLog).tombstones),
  );
  const liveRecordings = archive.payload.recordings.filter(
    (r) => !tombstonedIds.has(r.recordingId),
  );
  const liveSegments = archive.payload.transcriptSegments.filter(
    (s) => !tombstonedIds.has(s.recordingId),
  );

  const writtenBlobIds: BlobId[] = [];
  let exclusive: ExclusiveRestoreHandle | undefined;
  let exclusiveReleasedInTx = false;
  let pendingQuarantine:
    | {
        readonly state: BlobQuarantined;
        readonly byteLength: number;
        readonly failOnAuditError: boolean;
      }
    | undefined;

  const cleanupWrittenBlobs = async (
    store: ExclusiveBlobStore,
    cause: VaultArchiveError,
  ): Promise<VaultArchiveError> => {
    const cleanupErrors: BlobCleanupFailure[] = [];
    for (const blobId of writtenBlobIds) {
      const removed = await store.removeBlob(blobId);
      if (!removed.ok) {
        cleanupErrors.push({ blobId, error: removed.error });
      }
    }
    writtenBlobIds.length = 0;
    if (cleanupErrors.length > 0) {
      return {
        kind: "restore-cleanup-failed",
        cause,
        cleanupErrors,
      };
    }
    return cause;
  };

  let outcome: Result<RestoreVaultReport, VaultArchiveError>;
  try {
    const txRes = await deps.repository.runRestoreTransaction<
      RestoreVaultReport,
      VaultArchiveError
    >(async (ctx) => {
      const hasLiveRes = await ctx.hasAnyLiveData();
      if (!hasLiveRes.ok) {
        return err({ kind: "repository-error", error: hasLiveRes.error });
      }
      if (hasLiveRes.value) {
        return err({ kind: "target-vault-not-empty" });
      }

      const handle = await deps.blobStore.acquireExclusiveRestore();
      exclusive = handle;

      const abortInsideTx = async (
        cause: VaultArchiveError,
      ): Promise<Result<RestoreVaultReport, VaultArchiveError>> => {
        const finalError = await cleanupWrittenBlobs(handle.store, cause);
        exclusiveReleasedInTx = true;
        handle.release();
        return err(finalError);
      };

      for (const entry of archive.payload.blobs) {
        const hasRes = await handle.store.hasBlob(entry.blobId);
        if (!hasRes.ok) {
          return abortInsideTx({
            kind: "blob-store-error",
            error: hasRes.error,
          });
        }
        if (hasRes.value) {
          const checkExisting = await handle.store.getVerifiedBlob(
            entry.blobId,
          );
          if (!checkExisting.ok && checkExisting.error.kind === "quarantined") {
            return abortInsideTx({
              kind: "target-blob-corrupt",
              blobId: entry.blobId,
            });
          }
          return abortInsideTx({ kind: "target-vault-not-empty" });
        }
      }

      const hasAnyTargetBlobs = await handle.store.hasAnyBlobs();
      if (!hasAnyTargetBlobs.ok) {
        return abortInsideTx({
          kind: "blob-store-error",
          error: hasAnyTargetBlobs.error,
        });
      }
      if (hasAnyTargetBlobs.value) {
        return abortInsideTx({ kind: "target-vault-not-empty" });
      }

      if (precheckTamperedBlob !== undefined) {
        const quarantineRes = await handle.store.putBlob({
          chunks: [precheckTamperedBlob.bytes],
          expectedBlobId: precheckTamperedBlob.entry.blobId,
        });
        if (!quarantineRes.ok && quarantineRes.error.kind === "quarantined") {
          pendingQuarantine = {
            state: quarantineRes.error.state,
            byteLength: precheckTamperedBlob.bytes.byteLength,
            failOnAuditError: true,
          };
          return abortInsideTx({
            kind: "blob-tampered",
            expectedBlobId: precheckTamperedBlob.entry.blobId,
            quarantined: quarantineRes.error.state,
          });
        }
        if (!quarantineRes.ok) {
          return abortInsideTx({
            kind: "blob-store-error",
            error: quarantineRes.error,
          });
        }
        return abortInsideTx({
          kind: "invalid-archive",
          message: "Blob hash verification failed unexpectedly",
        });
      }

      const verifiedBlobs: Array<{
        readonly blob: BlobVerified;
        readonly createdAtMs: number;
      }> = [];

      for (const item of decodedBlobs) {
        const stored = await handle.store.putBlob({
          chunks: [item.bytes],
          expectedBlobId: item.entry.blobId,
          rejectIfExists: true,
        });
        if (!stored.ok) {
          if (stored.error.kind === "already-exists") {
            return abortInsideTx({ kind: "target-vault-not-empty" });
          }
          if (stored.error.kind === "quarantined") {
            pendingQuarantine = {
              state: stored.error.state,
              byteLength: item.bytes.byteLength,
              failOnAuditError: false,
            };
            return abortInsideTx({
              kind: "blob-tampered",
              expectedBlobId: item.entry.blobId,
              quarantined: stored.error.state,
            });
          }
          return abortInsideTx({
            kind: "blob-store-error",
            error: stored.error,
          });
        }
        writtenBlobIds.push(stored.value.blobId);

        const verifiedOnDisk = await handle.store.getVerifiedBlob(
          item.entry.blobId,
        );
        if (!verifiedOnDisk.ok) {
          if (verifiedOnDisk.error.kind === "quarantined") {
            pendingQuarantine = {
              state: verifiedOnDisk.error.state,
              byteLength: item.bytes.byteLength,
              failOnAuditError: false,
            };
            return abortInsideTx({
              kind: "blob-tampered",
              expectedBlobId: item.entry.blobId,
              quarantined: verifiedOnDisk.error.state,
            });
          }
          return abortInsideTx({
            kind: "blob-store-error",
            error: verifiedOnDisk.error,
          });
        }
        if (verifiedOnDisk.value.byteLength !== item.entry.byteLength) {
          return abortInsideTx({
            kind: "target-blob-corrupt",
            blobId: item.entry.blobId,
          });
        }

        verifiedBlobs.push({
          blob: stored.value,
          createdAtMs: item.entry.createdAtMs,
        });
      }

      const writeRes = await ctx.writeSnapshot({
        blobs: verifiedBlobs,
        recordings: liveRecordings,
        transcriptSegments: liveSegments,
        devices: archive.payload.devices,
        syncOps: archive.payload.syncOps,
      });
      if (!writeRes.ok) {
        if (writeRes.error.kind === "target-vault-not-empty") {
          return abortInsideTx({ kind: "target-vault-not-empty" });
        }
        if (writeRes.error.kind === "sync-op-conflict") {
          return abortInsideTx({
            kind: "sync-op-conflict",
            opId: writeRes.error.opId,
          });
        }
        return abortInsideTx({
          kind: "repository-error",
          error: writeRes.error,
        });
      }

      return ok({
        blobCount: verifiedBlobs.length,
        recordingCount: liveRecordings.length,
        transcriptSegmentCount: liveSegments.length,
        deviceCount: archive.payload.devices.length,
        syncOpCount: archive.payload.syncOps.length,
        syncLog,
      });
    });

    if (txRes.ok) {
      outcome = txRes;
    } else {
      switch (txRes.error.kind) {
        case "callback-error":
          outcome = err(txRes.error.error);
          break;
        case "sql-error": {
          const baseErr: VaultArchiveError = {
            kind: "repository-error",
            error: txRes.error.error,
          };
          if (exclusive !== undefined && !exclusiveReleasedInTx) {
            const cleanedErr = await cleanupWrittenBlobs(
              exclusive.store,
              baseErr,
            );
            outcome = err(cleanedErr);
          } else {
            outcome = err(baseErr);
          }
          break;
        }
        default: {
          const exhaustive: never = txRes.error;
          outcome = err(exhaustive);
        }
      }
    }
  } catch (cause) {
    if (exclusive !== undefined && !exclusiveReleasedInTx) {
      const baseErr: VaultArchiveError = {
        kind: "repository-error",
        error: {
          kind: "sql-error",
          message: cause instanceof Error ? cause.message : String(cause),
        },
      };
      await cleanupWrittenBlobs(exclusive.store, baseErr);
    }
    throw cause;
  } finally {
    exclusive?.release();
  }

  if (pendingQuarantine !== undefined) {
    const recordRes = await deps.repository.recordBlobQuarantineEvent(
      pendingQuarantine.state,
      pendingQuarantine.byteLength,
      deps.restoredAtMs,
    );
    if (!recordRes.ok && pendingQuarantine.failOnAuditError) {
      return err({ kind: "repository-error", error: recordRes.error });
    }
  }

  return outcome;
}

export async function restoreVault(
  rawArchive: unknown,
  deps: RestoreVaultDeps,
): Promise<Result<RestoreVaultReport, VaultArchiveError>> {
  return withVaultRestoreLock(deps.repository, deps.blobStore, () =>
    restoreVaultLocked(rawArchive, deps),
  );
}

export async function restoreVaultFromJson(
  raw: string,
  deps: RestoreVaultDeps,
): Promise<Result<RestoreVaultReport, VaultArchiveError>> {
  const parsed = parseVaultArchive(raw);
  if (!parsed.ok) return parsed;
  return restoreVault(parsed.value, deps);
}
