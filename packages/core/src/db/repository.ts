import {
  decodeWaveformPeaks,
  parseBlobId,
  parseWaveformPeaks,
  serializeWaveformPeaks,
  type BlobId,
  type BlobQuarantined,
  type BlobVerified,
  type CryptoHashAdapter,
  type QuarantineReason,
  type WaveformPeaks,
} from "../blobs/index";
import {
  deriveDeviceId,
  parseDeviceId,
  parseEd25519PublicKeyHex,
  type DeviceId,
  type DeviceRecord,
  type PairedDevice,
  type RevokedDevice,
} from "../identity/index";
import {
  DEFAULT_RECORDING_POLICY,
  parseRecordingPolicy,
  type RecordingPolicy,
} from "../policy/index";
import {
  revokeDeletedRecordingInQueueTx,
  syncRecordingPolicyInQueueTx,
} from "../queue/sqlite";
import { err, ok, type Result } from "../result";
import { buildFts5Query, normalizeSearchText } from "../search/index";
import {
  applySyncOps,
  canonicalizeOpIdSet,
  compareHlc,
  createHlc,
  emptySyncLogState,
  makeOpId,
  parseSyncOp,
  parseSyncOpJson,
  receiveHlc,
  serializeSyncOp,
  splitOpId,
  tickHlc,
  type HlcStamp,
  type OpId,
  type SyncOp,
} from "../sync/index";
import {
  VAULT_SCHEMA_STATEMENTS,
  parseRecordingSource,
  parseTrackRole,
  type RecordingSource,
  type SqlAdapter,
  type SqlError,
  type SqlExecutor,
  type SqlRow,
  type TrackRole,
} from "./schema";

export type { RecordingSource, TrackRole };

export type BlobStatus = "Verified" | "Referenced" | "Quarantined";

export type BlobRecord = {
  readonly blobId: BlobId;
  readonly status: BlobStatus;
  readonly byteLength: number;
  readonly relativePath: string;
  readonly format: "ogg_opus_48k";
  readonly createdAtMs: number;
};

export type BlobQuarantineEventRecord = {
  readonly eventId: number;
  readonly expectedBlobId: BlobId | undefined;
  readonly actualBlobId: BlobId;
  readonly byteLength: number;
  readonly quarantinePath: string;
  readonly reason: QuarantineReason;
  readonly recordedAtMs: number;
};

export type RecordingTrack = {
  readonly recordingId: string;
  readonly trackRole: TrackRole;
  readonly blobId: BlobId;
  readonly waveformPeaks: WaveformPeaks | undefined;
};

export type RecordingRecord = {
  readonly recordingId: string;
  readonly title: string;
  readonly source: RecordingSource;
  readonly policy: RecordingPolicy;
  readonly policyVersion: number;
  readonly durationMs: number;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly tracks: readonly RecordingTrack[];
};

export type CreateRecordingInput = {
  readonly recordingId: string;
  readonly title: string;
  readonly source: RecordingSource;
  readonly policy?: RecordingPolicy;
  readonly durationMs: number;
  readonly createdAtMs: number;
  readonly updatedAtMs?: number;
};

export type UpdateRecordingPolicyInput = {
  readonly expectedPolicyVersion: number;
  readonly updatedAtMs: number;
};

export type DeleteRecordingOptions = {
  readonly actorDeviceId?: DeviceId;
  readonly deviceId?: DeviceId;
  readonly deletedAtMs?: number;
};

export type AttachTrackInput = {
  readonly recordingId: string;
  readonly trackRole: TrackRole;
  readonly blobId: BlobId;
  readonly waveformPeaks?: WaveformPeaks;
};

export type TranscriptSegmentInput = {
  readonly segmentId: string;
  readonly trackRole: TrackRole;
  readonly speakerLabel?: string;
  readonly startMs: number;
  readonly endMs: number;
  readonly text: string;
  readonly revision: number;
};

export type TranscriptSegmentRecord = {
  readonly segmentId: string;
  readonly recordingId: string;
  readonly trackRole: TrackRole;
  readonly speakerLabel: string | undefined;
  readonly startMs: number;
  readonly endMs: number;
  readonly text: string;
  readonly revision: number;
};

export type TranscriptSearchHit = {
  readonly recordingId: string;
  readonly segmentId: string;
  readonly trackRole: TrackRole;
  readonly startMs: number;
  readonly endMs: number;
  readonly snippet: string;
  readonly score: number;
};

export type VaultSnapshot = {
  readonly blobs: readonly BlobRecord[];
  readonly recordings: readonly RecordingRecord[];
  readonly transcriptSegments: readonly TranscriptSegmentRecord[];
  readonly devices: readonly DeviceRecord[];
  readonly syncOps: readonly SyncOp[];
  readonly ftsIndexRowCount: number;
};

export type RestoreVaultSnapshotInput = {
  readonly blobs: readonly {
    readonly blob: BlobVerified;
    readonly createdAtMs: number;
  }[];
  readonly recordings: readonly RecordingRecord[];
  readonly transcriptSegments: readonly TranscriptSegmentRecord[];
  readonly devices: readonly DeviceRecord[];
  readonly syncOps: readonly SyncOp[];
};

export type VaultRepositoryError =
  | SqlError
  | { readonly kind: "not-found"; readonly entity: string; readonly id: string }
  | {
      readonly kind: "conflict";
      readonly entity: string;
      readonly id: string;
      readonly message: string;
    }
  | { readonly kind: "quarantined-blob"; readonly blobId: BlobId }
  | { readonly kind: "corrupt-row"; readonly message: string }
  | { readonly kind: "invalid-search-query" }
  | { readonly kind: "invalid-blob"; readonly message: string }
  | { readonly kind: "invalid-device"; readonly message: string }
  | { readonly kind: "invalid-recording"; readonly message: string }
  | { readonly kind: "invalid-transcript-segment"; readonly message: string }
  | { readonly kind: "sync-op-conflict"; readonly opId: OpId }
  | { readonly kind: "invalid-sync-op"; readonly message: string }
  | { readonly kind: "target-vault-not-empty" };

export type RestoreTransactionError<E> =
  | { readonly kind: "callback-error"; readonly error: E }
  | { readonly kind: "sql-error"; readonly error: SqlError };

export type VaultRestoreContext = {
  readonly hasAnyLiveData: () => Promise<Result<boolean, VaultRepositoryError>>;
  readonly writeSnapshot: (
    input: RestoreVaultSnapshotInput,
  ) => Promise<Result<void, VaultRepositoryError>>;
};

export type VaultRepository = {
  readonly lockScopeKey: string;
  readonly initialize: () => Promise<Result<void, VaultRepositoryError>>;
  readonly recordBlob: (
    blob: BlobVerified,
    createdAtMs: number,
  ) => Promise<Result<void, VaultRepositoryError>>;
  readonly recordQuarantinedBlob: (
    blob: BlobQuarantined,
    byteLength: number,
    createdAtMs: number,
  ) => Promise<Result<void, VaultRepositoryError>>;
  readonly recordBlobQuarantineEvent: (
    blob: BlobQuarantined,
    byteLength: number,
    recordedAtMs: number,
  ) => Promise<Result<void, VaultRepositoryError>>;
  readonly listBlobQuarantineEvents: () => Promise<
    Result<readonly BlobQuarantineEventRecord[], VaultRepositoryError>
  >;
  readonly invalidateCorruptBlob: (
    blob: BlobQuarantined,
    byteLength: number,
    recordedAtMs: number,
  ) => Promise<
    Result<{ readonly detachedTracks: number }, VaultRepositoryError>
  >;
  readonly listBlobs: () => Promise<
    Result<readonly BlobRecord[], VaultRepositoryError>
  >;
  readonly createRecording: (
    input: CreateRecordingInput,
  ) => Promise<Result<RecordingRecord, VaultRepositoryError>>;
  readonly getRecording: (
    recordingId: string,
  ) => Promise<Result<RecordingRecord, VaultRepositoryError>>;
  readonly listRecordings: () => Promise<
    Result<readonly RecordingRecord[], VaultRepositoryError>
  >;
  readonly deleteRecording: (
    recordingId: string,
    options?: DeleteRecordingOptions,
  ) => Promise<Result<void, VaultRepositoryError>>;
  readonly updateRecordingPolicy: (
    recordingId: string,
    policy: RecordingPolicy,
    options: UpdateRecordingPolicyInput,
  ) => Promise<
    Result<{ readonly policyVersion: number }, VaultRepositoryError>
  >;
  readonly attachTrack: (
    input: AttachTrackInput,
  ) => Promise<Result<void, VaultRepositoryError>>;
  readonly upsertTranscriptSegments: (
    recordingId: string,
    segments: readonly TranscriptSegmentInput[],
  ) => Promise<Result<void, VaultRepositoryError>>;
  readonly listTranscriptSegments: (
    recordingId?: string,
  ) => Promise<
    Result<readonly TranscriptSegmentRecord[], VaultRepositoryError>
  >;
  readonly searchTranscripts: (input: {
    readonly text: string;
    readonly limit: number;
  }) => Promise<Result<readonly TranscriptSearchHit[], VaultRepositoryError>>;
  readonly registerDevice: (
    device: PairedDevice,
  ) => Promise<Result<void, VaultRepositoryError>>;
  readonly revokeDevice: (
    device: RevokedDevice,
  ) => Promise<Result<void, VaultRepositoryError>>;
  readonly restoreDeviceRecord: (
    device: DeviceRecord,
  ) => Promise<Result<void, VaultRepositoryError>>;
  readonly listDevices: () => Promise<
    Result<readonly DeviceRecord[], VaultRepositoryError>
  >;
  readonly appendSyncOp: (
    op: SyncOp,
  ) => Promise<Result<{ readonly inserted: boolean }, VaultRepositoryError>>;
  readonly appendSyncOps: (
    ops: readonly SyncOp[],
  ) => Promise<
    Result<{ readonly insertedCount: number }, VaultRepositoryError>
  >;
  readonly listSyncOps: () => Promise<
    Result<readonly SyncOp[], VaultRepositoryError>
  >;
  readonly readVaultSnapshot: () => Promise<
    Result<VaultSnapshot, VaultRepositoryError>
  >;
  readonly restoreVaultSnapshot: (
    input: RestoreVaultSnapshotInput,
  ) => Promise<Result<void, VaultRepositoryError>>;
  readonly runRestoreTransaction: <A, E>(
    fn: (ctx: VaultRestoreContext) => Promise<Result<A, E>>,
  ) => Promise<Result<A, RestoreTransactionError<E>>>;
  readonly getOrCreateLocalActorId: () => Promise<
    Result<DeviceId, VaultRepositoryError>
  >;
  readonly importPlaudRecording: (
    input: ImportPlaudRecordingInput,
  ) => Promise<Result<ImportPlaudRecordingResult, VaultRepositoryError>>;
};

export type ImportPlaudRecordingInput = {
  readonly blob: BlobVerified;
  readonly title: string;
  readonly durationMs: number;
  readonly importedAtMs: number;
  readonly actorDeviceId?: DeviceId;
};

export type ImportPlaudRecordingResult = {
  readonly recording: RecordingRecord;
  readonly newlyCreated: boolean;
};

export type VaultRepositoryOptions = {
  readonly hash?: CryptoHashAdapter;
  readonly actorDeviceId?: DeviceId;
};

let fallbackActorCounter = 0;

function generateLocalActorDeviceId(): Result<DeviceId, VaultRepositoryError> {
  let hex: string | undefined;
  const cryptoObj = globalThis.crypto;
  if (cryptoObj !== undefined && typeof cryptoObj.randomUUID === "function") {
    hex = cryptoObj.randomUUID().replaceAll("-", "").toLowerCase();
  } else if (
    cryptoObj !== undefined &&
    typeof cryptoObj.getRandomValues === "function"
  ) {
    const bytes = new Uint8Array(16);
    cryptoObj.getRandomValues(bytes);
    hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  } else {
    fallbackActorCounter += 1;
    const nowHex = Date.now().toString(16).padStart(12, "0").slice(-12);
    const seqHex = fallbackActorCounter.toString(16).padStart(8, "0").slice(-8);
    const randHex = Math.floor(Math.random() * 0xffffffffffff)
      .toString(16)
      .padStart(12, "0")
      .slice(-12);
    hex = `${nowHex}${seqHex}${randHex}`;
  }
  const parsed = parseDeviceId(`dev_${hex}`);
  if (!parsed.ok) {
    return err({
      kind: "invalid-device",
      message: "Failed to generate valid local actor DeviceId",
    });
  }
  return parsed;
}

async function resolveLocalActorDeviceIdTx(
  tx: SqlExecutor,
  overrideDeviceId: DeviceId | undefined,
  repoActorDeviceId: DeviceId | undefined,
): Promise<Result<DeviceId, VaultRepositoryError>> {
  const explicit = overrideDeviceId ?? repoActorDeviceId;
  if (explicit !== undefined) {
    const parsed = parseDeviceId(explicit);
    if (!parsed.ok) {
      return err({
        kind: "invalid-device",
        message: "actorDeviceId must be a valid DeviceId",
      });
    }
    return parsed;
  }

  const ensured = await tx.exec(
    `CREATE TABLE IF NOT EXISTS vault_local_identity (
       singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
       actor_device_id TEXT NOT NULL CHECK(typeof(actor_device_id) = 'text' AND length(actor_device_id) = 36)
     );`,
  );
  if (!ensured.ok) return ensured;

  const existingRow = await tx.get(
    `SELECT actor_device_id FROM vault_local_identity WHERE singleton = 1`,
  );
  if (!existingRow.ok) return existingRow;
  if (existingRow.value !== undefined) {
    const existingParsed = parseDeviceId(existingRow.value["actor_device_id"]);
    if (!existingParsed.ok) {
      return err({
        kind: "corrupt-row",
        message: "Invalid actor_device_id in vault_local_identity",
      });
    }
    return existingParsed;
  }

  for (let attempt = 0; attempt < 16; attempt++) {
    const candidateRes = generateLocalActorDeviceId();
    if (!candidateRes.ok) return candidateRes;
    const candidate = candidateRes.value;

    const collisionDev = await tx.get(
      `SELECT 1 AS hit FROM devices WHERE device_id = ? LIMIT 1`,
      [candidate],
    );
    if (!collisionDev.ok) return collisionDev;
    if (collisionDev.value !== undefined) continue;

    const collisionOp = await tx.get(
      `SELECT 1 AS hit FROM sync_ops WHERE device_id = ? LIMIT 1`,
      [candidate],
    );
    if (!collisionOp.ok) return collisionOp;
    if (collisionOp.value !== undefined) continue;

    const ins = await tx.run(
      `INSERT INTO vault_local_identity (singleton, actor_device_id)
       VALUES (1, ?)
       ON CONFLICT(singleton) DO NOTHING`,
      [candidate],
    );
    if (!ins.ok) return ins;

    const stored = await tx.get(
      `SELECT actor_device_id FROM vault_local_identity WHERE singleton = 1`,
    );
    if (!stored.ok) return stored;
    const storedParsed =
      stored.value !== undefined
        ? parseDeviceId(stored.value["actor_device_id"])
        : undefined;
    if (storedParsed !== undefined && storedParsed.ok) {
      return storedParsed;
    }
    return err({
      kind: "corrupt-row",
      message: "Failed to persist local actor identity",
    });
  }

  return err({
    kind: "conflict",
    entity: "vault_local_identity",
    id: "singleton",
    message: "Failed to allocate unique local actor identity",
  });
}

const webCryptoHash: CryptoHashAdapter = {
  async sha256Hex(chunks: readonly Uint8Array[]): Promise<string> {
    const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const digest = await globalThis.crypto.subtle.digest("SHA-256", merged);
    return Array.from(new Uint8Array(digest), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
  },
};

const SQL_SCOPE_KEYS = new WeakMap<SqlAdapter, string>();
let nextSqlScopeId = 1;

function resolveSqlLockScopeKey(sql: SqlAdapter): string {
  const scopeKey = sql.lockScopeKey;
  if (scopeKey !== undefined && scopeKey.length > 0) {
    return `sql:${scopeKey}`;
  }
  const existing = SQL_SCOPE_KEYS.get(sql);
  if (existing !== undefined) return existing;
  const generated = `sql-instance:${nextSqlScopeId++}`;
  SQL_SCOPE_KEYS.set(sql, generated);
  return generated;
}

const HAS_EXTERNAL_CONTENT_RE = /content\s*=\s*['"]?transcript_segments['"]?/i;
const HAS_CONTENT_ROWID_RE = /content_rowid\s*=\s*['"]?rowid['"]?/i;
const PRAGMA_PREFIX_RE = /^\s*PRAGMA\b/i;

function readString(row: SqlRow, key: string): string | undefined {
  const value = row[key];
  return typeof value === "string" ? value : undefined;
}

function readNumber(row: SqlRow, key: string): number | undefined {
  const value = row[key];
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function readNonNegativeSafeInt(row: SqlRow, key: string): number | undefined {
  const value = row[key];
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

function readPositiveSafeInt(row: SqlRow, key: string): number | undefined {
  const value = row[key];
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1
    ? value
    : undefined;
}

function parseBlobStatus(value: unknown): BlobStatus | undefined {
  switch (value) {
    case "Verified":
    case "Referenced":
    case "Quarantined":
      return value;
    default:
      return undefined;
  }
}

function parseQuarantineReason(value: unknown): QuarantineReason | undefined {
  switch (value) {
    case "digest-mismatch":
    case "corrupt-chunk":
    case "empty-payload":
      return value;
    default:
      return undefined;
  }
}

function decodeBlobRow(row: SqlRow): Result<BlobRecord, VaultRepositoryError> {
  const blobIdRes = parseBlobId(row["blob_id"]);
  const status = parseBlobStatus(row["status"]);
  const byteLength =
    status === "Quarantined"
      ? readNonNegativeSafeInt(row, "byte_length")
      : readPositiveSafeInt(row, "byte_length");
  const relativePath = readString(row, "relative_path");
  const format = readString(row, "format");
  const createdAtMs = readNonNegativeSafeInt(row, "created_at_ms");
  if (
    !blobIdRes.ok ||
    status === undefined ||
    byteLength === undefined ||
    relativePath === undefined ||
    relativePath.length === 0 ||
    format !== "ogg_opus_48k" ||
    createdAtMs === undefined
  ) {
    return err({ kind: "corrupt-row", message: "Invalid blobs row" });
  }
  return ok({
    blobId: blobIdRes.value,
    status,
    byteLength,
    relativePath,
    format,
    createdAtMs,
  });
}

function decodeQuarantineEventRow(
  row: SqlRow,
): Result<BlobQuarantineEventRecord, VaultRepositoryError> {
  const eventId = readPositiveSafeInt(row, "event_id");
  const rawExpected = row["expected_blob_id"];
  let expectedBlobId: BlobId | undefined;
  if (rawExpected !== null && rawExpected !== undefined) {
    const parsedExpected = parseBlobId(rawExpected);
    if (!parsedExpected.ok) {
      return err({
        kind: "corrupt-row",
        message: "Invalid quarantine event expected_blob_id",
      });
    }
    expectedBlobId = parsedExpected.value;
  }
  const actualRes = parseBlobId(row["actual_blob_id"]);
  const byteLength = readNonNegativeSafeInt(row, "byte_length");
  const quarantinePath = readString(row, "quarantine_path");
  const reason = parseQuarantineReason(row["reason"]);
  const recordedAtMs = readNonNegativeSafeInt(row, "recorded_at_ms");
  if (
    eventId === undefined ||
    !actualRes.ok ||
    byteLength === undefined ||
    quarantinePath === undefined ||
    reason === undefined ||
    recordedAtMs === undefined
  ) {
    return err({
      kind: "corrupt-row",
      message: "Invalid blob_quarantine_events row",
    });
  }
  return ok({
    eventId,
    expectedBlobId,
    actualBlobId: actualRes.value,
    byteLength,
    quarantinePath,
    reason,
    recordedAtMs,
  });
}

function decodeTrackRow(
  row: SqlRow,
): Result<RecordingTrack, VaultRepositoryError> {
  const recordingId = readString(row, "recording_id");
  const trackRole = parseTrackRole(row["track_role"]);
  const blobIdRes = parseBlobId(row["blob_id"]);
  if (recordingId === undefined || trackRole === undefined || !blobIdRes.ok) {
    return err({
      kind: "corrupt-row",
      message: "Invalid recording_tracks row",
    });
  }
  const rawPeaks = row["waveform_peaks_json"];
  let waveformPeaks: WaveformPeaks | undefined;
  if (typeof rawPeaks === "string") {
    const parsedPeaks = parseWaveformPeaks(rawPeaks);
    if (!parsedPeaks.ok) {
      return err({
        kind: "corrupt-row",
        message: "Invalid waveform peaks JSON",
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

function decodeRecordingRow(
  row: SqlRow,
  tracks: readonly RecordingTrack[],
): Result<RecordingRecord, VaultRepositoryError> {
  const id = readString(row, "recording_id");
  const title = readString(row, "title");
  const source = parseRecordingSource(row["source"]);
  const policyVersion = readPositiveSafeInt(row, "policy_version");
  const durationMs = readNonNegativeSafeInt(row, "duration_ms");
  const createdAtMs = readNonNegativeSafeInt(row, "created_at_ms");
  const updatedAtMs = readNonNegativeSafeInt(row, "updated_at_ms");
  const policyRes = parseRecordingPolicy({
    inference: {
      audio: row["audio_inference_policy"],
      text: row["text_inference_policy"],
    },
    visibility: row["mcp_visibility"],
  });
  if (
    id === undefined ||
    id.length === 0 ||
    title === undefined ||
    source === undefined ||
    policyVersion === undefined ||
    durationMs === undefined ||
    createdAtMs === undefined ||
    updatedAtMs === undefined ||
    updatedAtMs < createdAtMs ||
    !policyRes.ok
  ) {
    return err({ kind: "corrupt-row", message: "Invalid recordings row" });
  }
  return ok({
    recordingId: id,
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

function decodeTranscriptSegmentRow(
  row: SqlRow,
): Result<TranscriptSegmentRecord, VaultRepositoryError> {
  const segmentId = readString(row, "segment_id");
  const recordingId = readString(row, "recording_id");
  const trackRole = parseTrackRole(row["track_role"]);
  const rawSpeaker = row["speaker_label"];
  const startMs = readNonNegativeSafeInt(row, "start_ms");
  const endMs = readNonNegativeSafeInt(row, "end_ms");
  const text = readString(row, "text");
  const revision = readPositiveSafeInt(row, "revision");
  if (
    segmentId === undefined ||
    segmentId.length === 0 ||
    recordingId === undefined ||
    recordingId.length === 0 ||
    trackRole === undefined ||
    (rawSpeaker !== null &&
      rawSpeaker !== undefined &&
      typeof rawSpeaker !== "string") ||
    startMs === undefined ||
    endMs === undefined ||
    endMs < startMs ||
    text === undefined ||
    revision === undefined
  ) {
    return err({
      kind: "corrupt-row",
      message: "Invalid transcript_segments row",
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

function decodeDeviceRow(
  row: SqlRow,
): Result<DeviceRecord, VaultRepositoryError> {
  const idRes = parseDeviceId(row["device_id"]);
  const label = readString(row, "label");
  const keyRes = parseEd25519PublicKeyHex(row["public_key_hex"]);
  const status = readString(row, "status");
  const createdAtMs = readNonNegativeSafeInt(row, "created_at_ms");
  if (
    !idRes.ok ||
    label === undefined ||
    label.length === 0 ||
    !keyRes.ok ||
    createdAtMs === undefined
  ) {
    return err({ kind: "corrupt-row", message: "Invalid devices row" });
  }
  if (status === "Paired") {
    return ok({
      status: "Paired",
      deviceId: idRes.value,
      label,
      publicKeyHex: keyRes.value,
      createdAtMs,
    });
  }
  if (status === "Revoked") {
    const revokedAtMs = readNonNegativeSafeInt(row, "revoked_at_ms");
    const revokedReason = readString(row, "revoked_reason");
    if (revokedAtMs === undefined || revokedReason === undefined) {
      return err({
        kind: "corrupt-row",
        message: "Invalid revoked device row",
      });
    }
    return ok({
      status: "Revoked",
      deviceId: idRes.value,
      label,
      publicKeyHex: keyRes.value,
      createdAtMs,
      revokedAtMs,
      revokedReason,
    });
  }
  return err({ kind: "corrupt-row", message: "Unknown device status" });
}

function decodeSyncOpRow(row: SqlRow): Result<SyncOp, VaultRepositoryError> {
  const opJson = readString(row, "op_json");
  const opId = readString(row, "op_id");
  const deviceId = readString(row, "device_id");
  const seq = readPositiveSafeInt(row, "seq");
  const hlcWallMs = readNonNegativeSafeInt(row, "hlc_wall_ms");
  const hlcCounter = readNonNegativeSafeInt(row, "hlc_counter");
  const hlcDeviceId = readString(row, "hlc_device_id");
  const kind = readString(row, "kind");
  const recordingId = readString(row, "recording_id");
  const depsJson = readString(row, "deps_json");
  if (
    opJson === undefined ||
    opId === undefined ||
    deviceId === undefined ||
    seq === undefined ||
    hlcWallMs === undefined ||
    hlcCounter === undefined ||
    hlcDeviceId === undefined ||
    kind === undefined ||
    recordingId === undefined ||
    depsJson === undefined
  ) {
    return err({ kind: "corrupt-row", message: "Invalid sync_ops row" });
  }
  const parsed = parseSyncOpJson(opJson);
  if (!parsed.ok) {
    return err({
      kind: "corrupt-row",
      message: "Invalid sync_ops JSON payload",
    });
  }
  const op = parsed.value;
  const parts = splitOpId(op.opId);
  if (
    op.opId !== opId ||
    parts.deviceId !== deviceId ||
    parts.seq !== seq ||
    op.hlc.wallMs !== hlcWallMs ||
    op.hlc.counter !== hlcCounter ||
    op.hlc.deviceId !== hlcDeviceId ||
    op.kind !== kind ||
    op.recordingId !== recordingId ||
    JSON.stringify(op.deps) !== depsJson
  ) {
    return err({
      kind: "corrupt-row",
      message: "sync_ops columns disagree with op_json payload",
    });
  }
  return ok(op);
}

async function insertSyncOpRow(
  exec: SqlExecutor,
  op: SyncOp,
): Promise<Result<{ readonly inserted: boolean }, VaultRepositoryError>> {
  const validated = parseSyncOp(op);
  if (!validated.ok) {
    return err({
      kind: "invalid-sync-op",
      message: `Invalid SyncOp: ${validated.error.kind}`,
    });
  }
  const canonicalOp = validated.value;
  const { deviceId, seq } = splitOpId(canonicalOp.opId);
  const canonicalJson = serializeSyncOp(canonicalOp);
  const depsJson = JSON.stringify(canonicalizeOpIdSet(canonicalOp.deps));

  const res = await exec.run(
    `INSERT INTO sync_ops (
       device_id, seq, op_id,
       hlc_wall_ms, hlc_counter, hlc_device_id,
       kind, recording_id, deps_json, op_json
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT DO NOTHING`,
    [
      deviceId,
      seq,
      canonicalOp.opId,
      canonicalOp.hlc.wallMs,
      canonicalOp.hlc.counter,
      canonicalOp.hlc.deviceId,
      canonicalOp.kind,
      canonicalOp.recordingId,
      depsJson,
      canonicalJson,
    ],
  );
  if (!res.ok) return res;
  if (res.value.changes > 0) {
    return ok({ inserted: true });
  }

  const existingRes = await exec.get(
    `SELECT op_json FROM sync_ops WHERE device_id = ? AND seq = ?`,
    [deviceId, seq],
  );
  if (!existingRes.ok) return existingRes;
  if (existingRes.value === undefined) {
    return err({
      kind: "corrupt-row",
      message: "Conflicting sync_ops row disappeared during check",
    });
  }
  const existingRaw = readString(existingRes.value, "op_json");
  if (existingRaw === undefined) {
    return err({
      kind: "corrupt-row",
      message: "Existing sync_ops row missing op_json",
    });
  }
  const existingParsed = parseSyncOpJson(existingRaw);
  if (!existingParsed.ok) {
    return err({
      kind: "corrupt-row",
      message: "Existing sync_ops row holds corrupt JSON",
    });
  }
  if (serializeSyncOp(existingParsed.value) !== canonicalJson) {
    return err({ kind: "sync-op-conflict", opId: canonicalOp.opId });
  }
  return ok({ inserted: false });
}

async function insertDeviceRecordRow(
  exec: SqlExecutor,
  device: DeviceRecord,
): Promise<Result<void, VaultRepositoryError>> {
  switch (device.status) {
    case "Paired": {
      const res = await exec.run(
        `INSERT INTO devices (device_id, label, public_key_hex, status, created_at_ms, revoked_at_ms, revoked_reason)
         VALUES (?, ?, ?, 'Paired', ?, NULL, NULL)`,
        [
          device.deviceId,
          device.label,
          device.publicKeyHex,
          device.createdAtMs,
        ],
      );
      return res.ok ? ok(undefined) : res;
    }
    case "Revoked": {
      const res = await exec.run(
        `INSERT INTO devices (device_id, label, public_key_hex, status, created_at_ms, revoked_at_ms, revoked_reason)
         VALUES (?, ?, ?, 'Revoked', ?, ?, ?)`,
        [
          device.deviceId,
          device.label,
          device.publicKeyHex,
          device.createdAtMs,
          device.revokedAtMs,
          device.revokedReason,
        ],
      );
      return res.ok ? ok(undefined) : res;
    }
    default: {
      const exhaustive: never = device;
      return exhaustive;
    }
  }
}

async function readBlobsQuery(
  exec: SqlExecutor,
): Promise<Result<readonly BlobRecord[], VaultRepositoryError>> {
  const rowsRes = await exec.all(
    `SELECT blob_id, status, byte_length, relative_path, format, created_at_ms
     FROM blobs ORDER BY blob_id ASC`,
  );
  if (!rowsRes.ok) return rowsRes;
  const blobs: BlobRecord[] = [];
  for (const row of rowsRes.value) {
    const decoded = decodeBlobRow(row);
    if (!decoded.ok) return decoded;
    blobs.push(decoded.value);
  }
  return ok(blobs);
}

async function readRecordingsQuery(
  exec: SqlExecutor,
): Promise<Result<readonly RecordingRecord[], VaultRepositoryError>> {
  const rowsRes = await exec.all(
    `SELECT recording_id, title, source,
            audio_inference_policy, text_inference_policy, mcp_visibility,
            policy_version, duration_ms, created_at_ms, updated_at_ms
     FROM recordings ORDER BY recording_id ASC`,
  );
  if (!rowsRes.ok) return rowsRes;

  const trackRowsRes = await exec.all(
    `SELECT recording_id, track_role, blob_id, waveform_peaks_json
     FROM recording_tracks ORDER BY recording_id ASC, track_role ASC`,
  );
  if (!trackRowsRes.ok) return trackRowsRes;

  const tracksByRecording = new Map<string, RecordingTrack[]>();
  for (const trackRow of trackRowsRes.value) {
    const decoded = decodeTrackRow(trackRow);
    if (!decoded.ok) return decoded;
    const list = tracksByRecording.get(decoded.value.recordingId);
    if (list !== undefined) {
      list.push(decoded.value);
    } else {
      tracksByRecording.set(decoded.value.recordingId, [decoded.value]);
    }
  }

  const recordings: RecordingRecord[] = [];
  for (const row of rowsRes.value) {
    const recId = readString(row, "recording_id");
    const tracks =
      recId !== undefined ? (tracksByRecording.get(recId) ?? []) : [];
    const decoded = decodeRecordingRow(row, tracks);
    if (!decoded.ok) return decoded;
    recordings.push(decoded.value);
  }
  return ok(recordings);
}

async function readTranscriptSegmentsQuery(
  exec: SqlExecutor,
  recordingId?: string,
): Promise<Result<readonly TranscriptSegmentRecord[], VaultRepositoryError>> {
  const rowsRes =
    recordingId !== undefined
      ? await exec.all(
          `SELECT segment_id, recording_id, track_role, speaker_label, start_ms, end_ms, text, revision
           FROM transcript_segments
           WHERE recording_id = ?
           ORDER BY start_ms ASC, segment_id ASC`,
          [recordingId],
        )
      : await exec.all(
          `SELECT segment_id, recording_id, track_role, speaker_label, start_ms, end_ms, text, revision
           FROM transcript_segments
           ORDER BY recording_id ASC, start_ms ASC, segment_id ASC`,
        );
  if (!rowsRes.ok) return rowsRes;
  const segments: TranscriptSegmentRecord[] = [];
  for (const row of rowsRes.value) {
    const decoded = decodeTranscriptSegmentRow(row);
    if (!decoded.ok) return decoded;
    segments.push(decoded.value);
  }
  return ok(segments);
}

async function readDevicesQuery(
  exec: SqlExecutor,
): Promise<Result<readonly DeviceRecord[], VaultRepositoryError>> {
  const rowsRes = await exec.all(
    `SELECT device_id, label, public_key_hex, status, created_at_ms, revoked_at_ms, revoked_reason
     FROM devices ORDER BY created_at_ms ASC, device_id ASC`,
  );
  if (!rowsRes.ok) return rowsRes;
  const devices: DeviceRecord[] = [];
  for (const row of rowsRes.value) {
    const decoded = decodeDeviceRow(row);
    if (!decoded.ok) return decoded;
    devices.push(decoded.value);
  }
  return ok(devices);
}

async function readSyncOpsQuery(
  exec: SqlExecutor,
): Promise<Result<readonly SyncOp[], VaultRepositoryError>> {
  const rowsRes = await exec.all(
    `SELECT device_id, seq, op_id, hlc_wall_ms, hlc_counter, hlc_device_id, kind, recording_id, deps_json, op_json
     FROM sync_ops
     ORDER BY hlc_wall_ms ASC, hlc_counter ASC, hlc_device_id ASC, device_id ASC, seq ASC`,
  );
  if (!rowsRes.ok) return rowsRes;
  const ops: SyncOp[] = [];
  for (const row of rowsRes.value) {
    const decoded = decodeSyncOpRow(row);
    if (!decoded.ok) return decoded;
    ops.push(decoded.value);
  }
  return ok(ops);
}

async function readFtsIndexRowCountQuery(
  exec: SqlExecutor,
): Promise<Result<number, VaultRepositoryError>> {
  const rowRes = await exec.get(
    `SELECT COUNT(*) AS cnt FROM transcript_fts_docsize`,
  );
  if (!rowRes.ok) return rowRes;
  const cnt =
    rowRes.value !== undefined
      ? readNonNegativeSafeInt(rowRes.value, "cnt")
      : undefined;
  if (cnt === undefined) {
    return err({
      kind: "corrupt-row",
      message: "Failed to read transcript_fts_docsize count",
    });
  }
  return ok(cnt);
}

function validateBlobInput(
  blob: BlobVerified,
  createdAtMs: number,
): Result<void, VaultRepositoryError> {
  if (!parseBlobId(blob.blobId).ok) {
    return err({
      kind: "invalid-blob",
      message: "blobId must be a valid SHA-256 hex digest",
    });
  }
  if (!Number.isSafeInteger(blob.byteLength) || blob.byteLength < 1) {
    return err({
      kind: "invalid-blob",
      message: "byteLength must be a positive safe integer",
    });
  }
  if (blob.relativePath.length === 0) {
    return err({
      kind: "invalid-blob",
      message: "relativePath must not be empty",
    });
  }
  if (!Number.isSafeInteger(createdAtMs) || createdAtMs < 0) {
    return err({
      kind: "invalid-blob",
      message: "createdAtMs must be a non-negative safe integer",
    });
  }
  return ok(undefined);
}

function validateQuarantinedBlobInput(
  blob: BlobQuarantined,
  byteLength: number,
  timestampMs: number,
): Result<void, VaultRepositoryError> {
  if (!parseBlobId(blob.actualBlobId).ok) {
    return err({
      kind: "invalid-blob",
      message: "actualBlobId must be a valid SHA-256 hex digest",
    });
  }
  if (
    blob.expectedBlobId !== undefined &&
    !parseBlobId(blob.expectedBlobId).ok
  ) {
    return err({
      kind: "invalid-blob",
      message: "expectedBlobId must be a valid SHA-256 hex digest",
    });
  }
  if (!Number.isSafeInteger(byteLength) || byteLength < 0) {
    return err({
      kind: "invalid-blob",
      message: "byteLength must be a non-negative safe integer",
    });
  }
  if (blob.quarantinePath.length === 0) {
    return err({
      kind: "invalid-blob",
      message: "quarantinePath must not be empty",
    });
  }
  if (parseQuarantineReason(blob.reason) === undefined) {
    return err({
      kind: "invalid-blob",
      message: "reason must be a valid quarantine reason",
    });
  }
  if (!Number.isSafeInteger(timestampMs) || timestampMs < 0) {
    return err({
      kind: "invalid-blob",
      message: "timestamp must be a non-negative safe integer",
    });
  }
  return ok(undefined);
}

function validateRecordingFields(input: {
  readonly recordingId: string;
  readonly source: RecordingSource;
  readonly policy: RecordingPolicy;
  readonly policyVersion: number;
  readonly durationMs: number;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
}): Result<void, VaultRepositoryError> {
  if (input.recordingId.length === 0) {
    return err({
      kind: "invalid-recording",
      message: "recordingId must not be empty",
    });
  }
  if (parseRecordingSource(input.source) === undefined) {
    return err({
      kind: "invalid-recording",
      message: "source must be a valid recording source",
    });
  }
  if (!parseRecordingPolicy(input.policy).ok) {
    return err({
      kind: "invalid-recording",
      message: "policy must be a valid recording policy",
    });
  }
  if (!Number.isSafeInteger(input.policyVersion) || input.policyVersion < 1) {
    return err({
      kind: "invalid-recording",
      message: "policyVersion must be a positive safe integer",
    });
  }
  if (!Number.isSafeInteger(input.durationMs) || input.durationMs < 0) {
    return err({
      kind: "invalid-recording",
      message: "durationMs must be a non-negative safe integer",
    });
  }
  if (!Number.isSafeInteger(input.createdAtMs) || input.createdAtMs < 0) {
    return err({
      kind: "invalid-recording",
      message: "createdAtMs must be a non-negative safe integer",
    });
  }
  if (
    !Number.isSafeInteger(input.updatedAtMs) ||
    input.updatedAtMs < input.createdAtMs
  ) {
    return err({
      kind: "invalid-recording",
      message: "updatedAtMs must be a safe integer >= createdAtMs",
    });
  }
  return ok(undefined);
}

function validateTrackInput(
  expectedRecordingId: string,
  track: {
    readonly recordingId: string;
    readonly trackRole: TrackRole;
    readonly blobId: BlobId;
    readonly waveformPeaks?: WaveformPeaks | undefined;
  },
): Result<void, VaultRepositoryError> {
  if (
    track.recordingId.length === 0 ||
    track.recordingId !== expectedRecordingId
  ) {
    return err({
      kind: "invalid-recording",
      message: "track recordingId must match parent recording",
    });
  }
  if (parseTrackRole(track.trackRole) === undefined) {
    return err({
      kind: "invalid-recording",
      message: "trackRole must be a valid track role",
    });
  }
  if (!parseBlobId(track.blobId).ok) {
    return err({
      kind: "invalid-blob",
      message: "track blobId must be a valid SHA-256 hex digest",
    });
  }
  if (
    track.waveformPeaks !== undefined &&
    !decodeWaveformPeaks(track.waveformPeaks).ok
  ) {
    return err({
      kind: "invalid-recording",
      message: "waveformPeaks must be valid",
    });
  }
  return ok(undefined);
}

function validateTranscriptSegmentInput(
  seg: {
    readonly segmentId: string;
    readonly trackRole: TrackRole;
    readonly startMs: number;
    readonly endMs: number;
    readonly revision: number;
  },
  recordingId?: string,
): Result<void, VaultRepositoryError> {
  if (seg.segmentId.length === 0) {
    return err({
      kind: "invalid-transcript-segment",
      message: "segmentId must not be empty",
    });
  }
  if (recordingId !== undefined && recordingId.length === 0) {
    return err({
      kind: "invalid-transcript-segment",
      message: "recordingId must not be empty",
    });
  }
  if (parseTrackRole(seg.trackRole) === undefined) {
    return err({
      kind: "invalid-transcript-segment",
      message: "trackRole must be a valid track role",
    });
  }
  if (!Number.isSafeInteger(seg.startMs) || seg.startMs < 0) {
    return err({
      kind: "invalid-transcript-segment",
      message: "startMs must be a non-negative safe integer",
    });
  }
  if (!Number.isSafeInteger(seg.endMs) || seg.endMs < seg.startMs) {
    return err({
      kind: "invalid-transcript-segment",
      message: "endMs must be a safe integer >= startMs",
    });
  }
  if (!Number.isSafeInteger(seg.revision) || seg.revision < 1) {
    return err({
      kind: "invalid-transcript-segment",
      message: "revision must be a positive safe integer",
    });
  }
  return ok(undefined);
}

function validateDeviceRecordInput(
  device: DeviceRecord,
): Result<void, VaultRepositoryError> {
  if (!parseDeviceId(device.deviceId).ok) {
    return err({
      kind: "invalid-device",
      message: "deviceId must be a valid DeviceId",
    });
  }
  if (device.label.trim().length === 0) {
    return err({
      kind: "invalid-device",
      message: "label must not be empty",
    });
  }
  if (!parseEd25519PublicKeyHex(device.publicKeyHex).ok) {
    return err({
      kind: "invalid-device",
      message: "publicKeyHex must be a valid Ed25519 hex public key",
    });
  }
  if (!Number.isSafeInteger(device.createdAtMs) || device.createdAtMs < 0) {
    return err({
      kind: "invalid-device",
      message: "createdAtMs must be a non-negative safe integer",
    });
  }
  switch (device.status) {
    case "Paired":
      return ok(undefined);
    case "Revoked":
      if (!Number.isSafeInteger(device.revokedAtMs) || device.revokedAtMs < 0) {
        return err({
          kind: "invalid-device",
          message: "revokedAtMs must be a non-negative safe integer",
        });
      }
      if (device.revokedReason.trim().length === 0) {
        return err({
          kind: "invalid-device",
          message: "revokedReason must not be empty",
        });
      }
      return ok(undefined);
    default: {
      const exhaustive: never = device;
      return exhaustive;
    }
  }
}

function validateRestoreVaultSnapshotInput(
  input: RestoreVaultSnapshotInput,
): Result<void, VaultRepositoryError> {
  for (const item of input.blobs) {
    const valid = validateBlobInput(item.blob, item.createdAtMs);
    if (!valid.ok) return valid;
  }
  for (const recording of input.recordings) {
    const validRec = validateRecordingFields(recording);
    if (!validRec.ok) return validRec;
    for (const track of recording.tracks) {
      const validTrack = validateTrackInput(recording.recordingId, track);
      if (!validTrack.ok) return validTrack;
    }
  }
  for (const seg of input.transcriptSegments) {
    const validSeg = validateTranscriptSegmentInput(seg, seg.recordingId);
    if (!validSeg.ok) return validSeg;
  }
  for (const device of input.devices) {
    const validDev = validateDeviceRecordInput(device);
    if (!validDev.ok) return validDev;
  }
  for (const op of input.syncOps) {
    const validOp = parseSyncOp(op);
    if (!validOp.ok) {
      return err({
        kind: "invalid-sync-op",
        message: `Invalid SyncOp: ${validOp.error.kind}`,
      });
    }
  }
  return ok(undefined);
}

export function createVaultRepository(
  sql: SqlAdapter,
  options?: VaultRepositoryOptions,
): VaultRepository {
  const hash = options?.hash ?? webCryptoHash;
  const repoActorDeviceId = options?.actorDeviceId;

  return {
    get lockScopeKey(): string {
      return resolveSqlLockScopeKey(sql);
    },

    async initialize(): Promise<Result<void, VaultRepositoryError>> {
      const pragmas: string[] = [];
      const ddlStatements: string[] = [];
      for (const statement of VAULT_SCHEMA_STATEMENTS) {
        if (PRAGMA_PREFIX_RE.test(statement)) {
          pragmas.push(statement);
        } else {
          ddlStatements.push(statement);
        }
      }
      for (const pragma of pragmas) {
        const res = await sql.exec(pragma);
        if (!res.ok) return res;
      }

      return sql.transaction<void, VaultRepositoryError>(async (tx) => {
        const recordingsCols = await tx.all(`PRAGMA table_info(recordings)`);
        if (!recordingsCols.ok) return recordingsCols;
        if (
          recordingsCols.value.length > 0 &&
          !recordingsCols.value.some((col) => col["name"] === "policy_version")
        ) {
          const addedPolicyVersion = await tx.exec(
            `ALTER TABLE recordings ADD COLUMN policy_version INTEGER NOT NULL DEFAULT 1 CHECK(typeof(policy_version) = 'integer' AND policy_version >= 1 AND policy_version <= 9007199254740991);`,
          );
          if (!addedPolicyVersion.ok) return addedPolicyVersion;
        }

        let needsFtsRebuild = false;
        const ftsRow = await tx.get(
          `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'transcript_fts'`,
        );
        if (!ftsRow.ok) return ftsRow;
        const ftsSql =
          ftsRow.value !== undefined
            ? readString(ftsRow.value, "sql")
            : undefined;
        if (ftsSql === undefined) {
          needsFtsRebuild = true;
        } else if (
          !HAS_EXTERNAL_CONTENT_RE.test(ftsSql) ||
          !HAS_CONTENT_ROWID_RE.test(ftsSql)
        ) {
          const dropStatements = [
            "DROP TRIGGER IF EXISTS transcript_segments_ai;",
            "DROP TRIGGER IF EXISTS transcript_segments_ad;",
            "DROP TRIGGER IF EXISTS transcript_segments_au;",
            "DROP TABLE IF EXISTS transcript_fts;",
          ];
          for (const stmt of dropStatements) {
            const dropped = await tx.exec(stmt);
            if (!dropped.ok) return dropped;
          }
          needsFtsRebuild = true;
        }

        for (const statement of ddlStatements) {
          const res = await tx.exec(statement);
          if (!res.ok) return res;
        }

        if (needsFtsRebuild) {
          const rebuild = await tx.exec(
            `INSERT INTO transcript_fts(transcript_fts) VALUES ('rebuild');`,
          );
          if (!rebuild.ok) return rebuild;
        }
        return ok(undefined);
      });
    },

    async recordBlob(
      blob: BlobVerified,
      createdAtMs: number,
    ): Promise<Result<void, VaultRepositoryError>> {
      const valid = validateBlobInput(blob, createdAtMs);
      if (!valid.ok) return valid;
      return sql.transaction<void, VaultRepositoryError>(async (tx) => {
        const existing = await tx.get(
          `SELECT status FROM blobs WHERE blob_id = ?`,
          [blob.blobId],
        );
        if (!existing.ok) return existing;
        if (existing.value !== undefined) {
          if (existing.value["status"] === "Quarantined") {
            return err({ kind: "quarantined-blob", blobId: blob.blobId });
          }
          return ok(undefined);
        }
        const inserted = await tx.run(
          `INSERT INTO blobs (blob_id, status, byte_length, relative_path, format, created_at_ms)
           VALUES (?, 'Verified', ?, ?, 'ogg_opus_48k', ?)`,
          [blob.blobId, blob.byteLength, blob.relativePath, createdAtMs],
        );
        return inserted.ok ? ok(undefined) : inserted;
      });
    },

    async recordQuarantinedBlob(
      blob: BlobQuarantined,
      byteLength: number,
      createdAtMs: number,
    ): Promise<Result<void, VaultRepositoryError>> {
      const valid = validateQuarantinedBlobInput(blob, byteLength, createdAtMs);
      if (!valid.ok) return valid;

      const outcome = await sql.transaction<
        { readonly conflict: VaultRepositoryError | undefined },
        VaultRepositoryError
      >(async (tx) => {
        const logged = await tx.run(
          `INSERT INTO blob_quarantine_events
             (expected_blob_id, actual_blob_id, quarantine_path, reason, byte_length, recorded_at_ms)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [
            blob.expectedBlobId ?? null,
            blob.actualBlobId,
            blob.quarantinePath,
            blob.reason,
            byteLength,
            createdAtMs,
          ],
        );
        if (!logged.ok) return logged;

        const existing = await tx.get(
          `SELECT status FROM blobs WHERE blob_id = ?`,
          [blob.actualBlobId],
        );
        if (!existing.ok) return existing;
        if (existing.value === undefined) {
          const ins = await tx.run(
            `INSERT INTO blobs (blob_id, status, byte_length, relative_path, format, created_at_ms)
             VALUES (?, 'Quarantined', ?, ?, 'ogg_opus_48k', ?)`,
            [blob.actualBlobId, byteLength, blob.quarantinePath, createdAtMs],
          );
          if (!ins.ok) return ins;
          return ok({ conflict: undefined });
        }
        if (existing.value["status"] === "Referenced") {
          return ok({
            conflict: {
              kind: "conflict",
              entity: "blob",
              id: blob.actualBlobId,
              message: "Cannot quarantine a blob that is referenced by a track",
            },
          });
        }
        if (existing.value["status"] === "Verified") {
          return ok({
            conflict: {
              kind: "conflict",
              entity: "blob",
              id: blob.actualBlobId,
              message:
                "Quarantine event persisted without overwriting verified canonical blob",
            },
          });
        }
        return ok({ conflict: undefined });
      });

      if (!outcome.ok) return outcome;
      if (outcome.value.conflict !== undefined) {
        return err(outcome.value.conflict);
      }
      return ok(undefined);
    },

    async recordBlobQuarantineEvent(
      blob: BlobQuarantined,
      byteLength: number,
      recordedAtMs: number,
    ): Promise<Result<void, VaultRepositoryError>> {
      const valid = validateQuarantinedBlobInput(
        blob,
        byteLength,
        recordedAtMs,
      );
      if (!valid.ok) return valid;
      const res = await sql.run(
        `INSERT INTO blob_quarantine_events
           (expected_blob_id, actual_blob_id, byte_length, quarantine_path, reason, recorded_at_ms)
         VALUES (?, ?, ?, ?, ?, ?)`,
        [
          blob.expectedBlobId ?? null,
          blob.actualBlobId,
          byteLength,
          blob.quarantinePath,
          blob.reason,
          recordedAtMs,
        ],
      );
      return res.ok ? ok(undefined) : res;
    },

    async listBlobQuarantineEvents(): Promise<
      Result<readonly BlobQuarantineEventRecord[], VaultRepositoryError>
    > {
      const rowsRes = await sql.all(
        `SELECT event_id, expected_blob_id, actual_blob_id, byte_length, quarantine_path, reason, recorded_at_ms
         FROM blob_quarantine_events ORDER BY event_id ASC`,
      );
      if (!rowsRes.ok) return rowsRes;
      const events: BlobQuarantineEventRecord[] = [];
      for (const row of rowsRes.value) {
        const decoded = decodeQuarantineEventRow(row);
        if (!decoded.ok) return decoded;
        events.push(decoded.value);
      }
      return ok(events);
    },

    async invalidateCorruptBlob(
      blob: BlobQuarantined,
      byteLength: number,
      recordedAtMs: number,
    ): Promise<
      Result<{ readonly detachedTracks: number }, VaultRepositoryError>
    > {
      const valid = validateQuarantinedBlobInput(
        blob,
        byteLength,
        recordedAtMs,
      );
      if (!valid.ok) return valid;

      const targetBlobId = blob.expectedBlobId ?? blob.actualBlobId;
      return sql.transaction<
        { readonly detachedTracks: number },
        VaultRepositoryError
      >(async (tx) => {
        const logged = await tx.run(
          `INSERT INTO blob_quarantine_events
             (expected_blob_id, actual_blob_id, quarantine_path, reason, byte_length, recorded_at_ms)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [
            blob.expectedBlobId ?? null,
            blob.actualBlobId,
            blob.quarantinePath,
            blob.reason,
            byteLength,
            recordedAtMs,
          ],
        );
        if (!logged.ok) return logged;

        const detached = await tx.run(
          `DELETE FROM recording_tracks WHERE blob_id = ?`,
          [targetBlobId],
        );
        if (!detached.ok) return detached;

        const existing = await tx.get(
          `SELECT blob_id FROM blobs WHERE blob_id = ?`,
          [targetBlobId],
        );
        if (!existing.ok) return existing;

        if (existing.value === undefined) {
          const ins = await tx.run(
            `INSERT INTO blobs (blob_id, status, byte_length, relative_path, format, created_at_ms)
             VALUES (?, 'Quarantined', ?, ?, 'ogg_opus_48k', ?)`,
            [targetBlobId, byteLength, blob.quarantinePath, recordedAtMs],
          );
          if (!ins.ok) return ins;
        } else {
          const upd = await tx.run(
            `UPDATE blobs SET status = 'Quarantined', byte_length = ?, relative_path = ? WHERE blob_id = ?`,
            [byteLength, blob.quarantinePath, targetBlobId],
          );
          if (!upd.ok) return upd;
        }
        return ok({ detachedTracks: detached.value.changes });
      });
    },

    async listBlobs(): Promise<
      Result<readonly BlobRecord[], VaultRepositoryError>
    > {
      return readBlobsQuery(sql);
    },

    async createRecording(
      input: CreateRecordingInput,
    ): Promise<Result<RecordingRecord, VaultRepositoryError>> {
      const policy = input.policy ?? DEFAULT_RECORDING_POLICY;
      const updatedAtMs = input.updatedAtMs ?? input.createdAtMs;
      const valid = validateRecordingFields({
        recordingId: input.recordingId,
        source: input.source,
        policy,
        policyVersion: 1,
        durationMs: input.durationMs,
        createdAtMs: input.createdAtMs,
        updatedAtMs,
      });
      if (!valid.ok) return valid;
      const inserted = await sql.run(
        `INSERT INTO recordings (
           recording_id, title, source,
           audio_inference_policy, text_inference_policy, mcp_visibility,
           policy_version, duration_ms, created_at_ms, updated_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
        [
          input.recordingId,
          input.title,
          input.source,
          policy.inference.audio,
          policy.inference.text,
          policy.visibility,
          input.durationMs,
          input.createdAtMs,
          updatedAtMs,
        ],
      );
      if (!inserted.ok) return inserted;
      return ok({
        recordingId: input.recordingId,
        title: input.title,
        source: input.source,
        policy,
        policyVersion: 1,
        durationMs: input.durationMs,
        createdAtMs: input.createdAtMs,
        updatedAtMs,
        tracks: [],
      });
    },

    async getRecording(
      recordingId: string,
    ): Promise<Result<RecordingRecord, VaultRepositoryError>> {
      return sql.transaction<RecordingRecord, VaultRepositoryError>(
        async (tx) => {
          const rowRes = await tx.get(
            `SELECT recording_id, title, source,
                    audio_inference_policy, text_inference_policy, mcp_visibility,
                    policy_version, duration_ms, created_at_ms, updated_at_ms
             FROM recordings WHERE recording_id = ?`,
            [recordingId],
          );
          if (!rowRes.ok) return rowRes;
          if (rowRes.value === undefined) {
            return err({
              kind: "not-found",
              entity: "recording",
              id: recordingId,
            });
          }

          const trackRowsRes = await tx.all(
            `SELECT recording_id, track_role, blob_id, waveform_peaks_json
             FROM recording_tracks WHERE recording_id = ? ORDER BY track_role ASC`,
            [recordingId],
          );
          if (!trackRowsRes.ok) return trackRowsRes;

          const tracks: RecordingTrack[] = [];
          for (const trackRow of trackRowsRes.value) {
            const decoded = decodeTrackRow(trackRow);
            if (!decoded.ok) return decoded;
            tracks.push(decoded.value);
          }

          return decodeRecordingRow(rowRes.value, tracks);
        },
      );
    },

    async listRecordings(): Promise<
      Result<readonly RecordingRecord[], VaultRepositoryError>
    > {
      return sql.transaction<readonly RecordingRecord[], VaultRepositoryError>(
        async (tx) => readRecordingsQuery(tx),
      );
    },

    async deleteRecording(
      recordingId: string,
      options?: DeleteRecordingOptions,
    ): Promise<Result<void, VaultRepositoryError>> {
      const requestedActor = options?.actorDeviceId ?? options?.deviceId;
      if (requestedActor !== undefined && !parseDeviceId(requestedActor).ok) {
        return err({
          kind: "invalid-device",
          message: "actorDeviceId must be a valid DeviceId",
        });
      }
      if (
        options?.deletedAtMs !== undefined &&
        (!Number.isSafeInteger(options.deletedAtMs) || options.deletedAtMs < 0)
      ) {
        return err({
          kind: "invalid-recording",
          message: "deletedAtMs must be a non-negative safe integer",
        });
      }
      const deletedAtMs = options?.deletedAtMs ?? Date.now();
      return sql.transaction<void, VaultRepositoryError>(async (tx) => {
        const res = await tx.run(
          `DELETE FROM recordings WHERE recording_id = ?`,
          [recordingId],
        );
        if (!res.ok) return res;
        if (res.value.changes === 0) {
          return err({
            kind: "not-found",
            entity: "recording",
            id: recordingId,
          });
        }
        const queueRevoke = await revokeDeletedRecordingInQueueTx(
          tx,
          recordingId,
        );
        if (!queueRevoke.ok) {
          return queueRevoke.error.kind === "sql-error"
            ? err(queueRevoke.error)
            : err({
                kind: "corrupt-row",
                message: `Failed to revoke queue state for deleted recording: ${queueRevoke.error.kind}`,
              });
        }

        const actorRes = await resolveLocalActorDeviceIdTx(
          tx,
          requestedActor,
          repoActorDeviceId,
        );
        if (!actorRes.ok) return actorRes;
        const actorDeviceId = actorRes.value;

        const existingOpsRes = await readSyncOpsQuery(tx);
        if (!existingOpsRes.ok) return existingOpsRes;
        const existingOps = existingOpsRes.value;

        let maxSeq = 0;
        let maxHlc: HlcStamp | undefined;
        for (const op of existingOps) {
          const parts = splitOpId(op.opId);
          if (parts.deviceId === actorDeviceId && parts.seq > maxSeq) {
            maxSeq = parts.seq;
          }
          if (maxHlc === undefined || compareHlc(op.hlc, maxHlc) > 0) {
            maxHlc = op.hlc;
          }
        }
        if (maxSeq >= Number.MAX_SAFE_INTEGER) {
          return err({
            kind: "conflict",
            entity: "sync_op",
            id: actorDeviceId,
            message: "Sync operation sequence overflow",
          });
        }

        const opIdRes = makeOpId(actorDeviceId, maxSeq + 1);
        if (!opIdRes.ok) {
          return err({
            kind: "invalid-sync-op",
            message: `Invalid tombstone opId: ${opIdRes.error.kind}`,
          });
        }

        let tombstoneHlc: HlcStamp;
        if (maxHlc !== undefined) {
          const zeroLocal = createHlc(actorDeviceId, 0, 0);
          if (!zeroLocal.ok) {
            return err({
              kind: "invalid-sync-op",
              message: "Failed to create base HLC stamp",
            });
          }
          const nextHlc = receiveHlc(zeroLocal.value, maxHlc, deletedAtMs);
          if (!nextHlc.ok) {
            return err({
              kind: "invalid-sync-op",
              message: `Failed to advance HLC stamp: ${nextHlc.error.kind}`,
            });
          }
          tombstoneHlc = nextHlc.value;
        } else {
          const initHlc = createHlc(actorDeviceId, deletedAtMs, 0);
          if (!initHlc.ok) {
            return err({
              kind: "invalid-sync-op",
              message: `Failed to initialize HLC stamp: ${initHlc.error.kind}`,
            });
          }
          tombstoneHlc = initHlc.value;
        }

        const replayed = applySyncOps(emptySyncLogState(), existingOps);
        const recApplied = Array.from(replayed.appliedOps.values()).filter(
          (op) => op.recordingId === recordingId,
        );
        const referencedDeps = new Set<OpId>();
        for (const op of recApplied) {
          for (const dep of op.deps) {
            referencedDeps.add(dep);
          }
        }
        const deps = canonicalizeOpIdSet(
          recApplied
            .filter((op) => !referencedDeps.has(op.opId))
            .map((op) => op.opId),
        );

        const tombstoneOp: SyncOp = {
          kind: "DeleteRecording",
          opId: opIdRes.value,
          hlc: tombstoneHlc,
          deps,
          recordingId,
        };
        const insertedOp = await insertSyncOpRow(tx, tombstoneOp);
        if (!insertedOp.ok) return insertedOp;
        return ok(undefined);
      });
    },

    async updateRecordingPolicy(
      recordingId: string,
      policy: RecordingPolicy,
      options: UpdateRecordingPolicyInput,
    ): Promise<
      Result<{ readonly policyVersion: number }, VaultRepositoryError>
    > {
      if (!parseRecordingPolicy(policy).ok) {
        return err({
          kind: "invalid-recording",
          message: "policy must be a valid recording policy",
        });
      }
      if (
        !Number.isSafeInteger(options.expectedPolicyVersion) ||
        options.expectedPolicyVersion < 1
      ) {
        return err({
          kind: "invalid-recording",
          message: "expectedPolicyVersion must be a positive safe integer",
        });
      }
      if (
        !Number.isSafeInteger(options.updatedAtMs) ||
        options.updatedAtMs < 0
      ) {
        return err({
          kind: "invalid-recording",
          message: "updatedAtMs must be a non-negative safe integer",
        });
      }
      return sql.transaction<
        { readonly policyVersion: number },
        VaultRepositoryError
      >(async (tx) => {
        const existingRes = await tx.get(
          `SELECT policy_version, updated_at_ms FROM recordings WHERE recording_id = ?`,
          [recordingId],
        );
        if (!existingRes.ok) return existingRes;
        if (existingRes.value === undefined) {
          return err({
            kind: "not-found",
            entity: "recording",
            id: recordingId,
          });
        }
        const currentVersion = readPositiveSafeInt(
          existingRes.value,
          "policy_version",
        );
        const currentUpdatedAt = readNonNegativeSafeInt(
          existingRes.value,
          "updated_at_ms",
        );
        if (currentVersion === undefined || currentUpdatedAt === undefined) {
          return err({
            kind: "corrupt-row",
            message: "Invalid recordings row",
          });
        }
        if (
          currentVersion !== options.expectedPolicyVersion ||
          options.updatedAtMs < currentUpdatedAt
        ) {
          return err({
            kind: "conflict",
            entity: "recording",
            id: recordingId,
            message: "Stale policy version or timestamp",
          });
        }
        if (currentVersion >= Number.MAX_SAFE_INTEGER) {
          return err({
            kind: "conflict",
            entity: "recording",
            id: recordingId,
            message: "Policy version overflow",
          });
        }
        const nextVersion = currentVersion + 1;
        const updated = await tx.run(
          `UPDATE recordings
           SET audio_inference_policy = ?,
               text_inference_policy = ?,
               mcp_visibility = ?,
               policy_version = ?,
               updated_at_ms = ?
           WHERE recording_id = ? AND policy_version = ?`,
          [
            policy.inference.audio,
            policy.inference.text,
            policy.visibility,
            nextVersion,
            options.updatedAtMs,
            recordingId,
            options.expectedPolicyVersion,
          ],
        );
        if (!updated.ok) return updated;
        if (updated.value.changes === 0) {
          return err({
            kind: "conflict",
            entity: "recording",
            id: recordingId,
            message: "Concurrent policy update conflict",
          });
        }
        const queueSync = await syncRecordingPolicyInQueueTx(
          tx,
          recordingId,
          policy,
          nextVersion,
        );
        if (!queueSync.ok) {
          return queueSync.error.kind === "sql-error"
            ? err(queueSync.error)
            : err({
                kind: "corrupt-row",
                message: `Failed to sync queue recording policy: ${queueSync.error.kind}`,
              });
        }
        return ok({ policyVersion: nextVersion });
      });
    },

    async attachTrack(
      input: AttachTrackInput,
    ): Promise<Result<void, VaultRepositoryError>> {
      const valid = validateTrackInput(input.recordingId, input);
      if (!valid.ok) return valid;
      return sql.transaction<void, VaultRepositoryError>(async (tx) => {
        const blobRes = await tx.get(
          `SELECT status FROM blobs WHERE blob_id = ?`,
          [input.blobId],
        );
        if (!blobRes.ok) return blobRes;
        if (blobRes.value === undefined) {
          return err({ kind: "not-found", entity: "blob", id: input.blobId });
        }
        if (blobRes.value["status"] === "Quarantined") {
          return err({ kind: "quarantined-blob", blobId: input.blobId });
        }
        const peaksJson =
          input.waveformPeaks !== undefined
            ? serializeWaveformPeaks(input.waveformPeaks)
            : null;
        const insertRes = await tx.run(
          `INSERT INTO recording_tracks (recording_id, track_role, blob_id, waveform_peaks_json)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(recording_id, track_role) DO UPDATE
           SET blob_id = excluded.blob_id, waveform_peaks_json = excluded.waveform_peaks_json`,
          [input.recordingId, input.trackRole, input.blobId, peaksJson],
        );
        if (!insertRes.ok) return insertRes;

        const promoteRes = await tx.run(
          `UPDATE blobs SET status = 'Referenced' WHERE blob_id = ? AND status = 'Verified'`,
          [input.blobId],
        );
        return promoteRes.ok ? ok(undefined) : promoteRes;
      });
    },

    async upsertTranscriptSegments(
      recordingId: string,
      segments: readonly TranscriptSegmentInput[],
    ): Promise<Result<void, VaultRepositoryError>> {
      if (recordingId.length === 0) {
        return err({
          kind: "invalid-transcript-segment",
          message: "recordingId must not be empty",
        });
      }
      for (const seg of segments) {
        const valid = validateTranscriptSegmentInput(seg, recordingId);
        if (!valid.ok) return valid;
      }
      return sql.transaction<void, VaultRepositoryError>(async (tx) => {
        for (const seg of segments) {
          const normalizedText = normalizeSearchText(seg.text);
          const existing = await tx.get(
            `SELECT recording_id, revision FROM transcript_segments WHERE segment_id = ?`,
            [seg.segmentId],
          );
          if (!existing.ok) return existing;
          if (existing.value !== undefined) {
            const existingRec = readString(existing.value, "recording_id");
            const existingRev = readPositiveSafeInt(existing.value, "revision");
            if (existingRec !== recordingId) {
              return err({
                kind: "conflict",
                entity: "transcript_segment",
                id: seg.segmentId,
                message: "Segment belongs to another recording",
              });
            }
            if (existingRev !== undefined && seg.revision < existingRev) {
              return err({
                kind: "conflict",
                entity: "transcript_segment",
                id: seg.segmentId,
                message: "Cannot overwrite segment with older revision",
              });
            }
            const upd = await tx.run(
              `UPDATE transcript_segments
               SET track_role = ?, speaker_label = ?, start_ms = ?, end_ms = ?, text = ?, revision = ?
               WHERE segment_id = ? AND recording_id = ?`,
              [
                seg.trackRole,
                seg.speakerLabel ?? null,
                seg.startMs,
                seg.endMs,
                normalizedText,
                seg.revision,
                seg.segmentId,
                recordingId,
              ],
            );
            if (!upd.ok) return upd;
            continue;
          }

          const ins = await tx.run(
            `INSERT INTO transcript_segments
               (segment_id, recording_id, track_role, speaker_label, start_ms, end_ms, text, revision)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              seg.segmentId,
              recordingId,
              seg.trackRole,
              seg.speakerLabel ?? null,
              seg.startMs,
              seg.endMs,
              normalizedText,
              seg.revision,
            ],
          );
          if (!ins.ok) return ins;
        }
        return ok(undefined);
      });
    },

    async listTranscriptSegments(
      recordingId?: string,
    ): Promise<
      Result<readonly TranscriptSegmentRecord[], VaultRepositoryError>
    > {
      return readTranscriptSegmentsQuery(sql, recordingId);
    },

    async searchTranscripts(input: {
      readonly text: string;
      readonly limit: number;
    }): Promise<Result<readonly TranscriptSearchHit[], VaultRepositoryError>> {
      const ftsQuery = buildFts5Query(input.text);
      if (!ftsQuery.ok) {
        return err({ kind: "invalid-search-query" });
      }
      const rowsRes = await sql.all(
        `SELECT
           recording_id,
           segment_id,
           track_role,
           start_ms,
           end_ms,
           snippet(transcript_fts, 0, '[', ']', '...', 12) AS snippet,
           bm25(transcript_fts) AS score
         FROM transcript_fts
         WHERE transcript_fts MATCH ?
         ORDER BY score ASC, recording_id ASC, CAST(start_ms AS INTEGER) ASC, segment_id ASC
         LIMIT ?`,
        [ftsQuery.value, input.limit],
      );
      if (!rowsRes.ok) return rowsRes;

      const hits: TranscriptSearchHit[] = [];
      for (const row of rowsRes.value) {
        const recordingId = readString(row, "recording_id");
        const segmentId = readString(row, "segment_id");
        const trackRole = parseTrackRole(row["track_role"]);
        const startMs = readNonNegativeSafeInt(row, "start_ms");
        const endMs = readNonNegativeSafeInt(row, "end_ms");
        const snippet = readString(row, "snippet");
        const score = readNumber(row, "score");
        if (
          recordingId === undefined ||
          segmentId === undefined ||
          trackRole === undefined ||
          startMs === undefined ||
          endMs === undefined ||
          endMs < startMs ||
          snippet === undefined ||
          score === undefined
        ) {
          return err({
            kind: "corrupt-row",
            message: "Invalid FTS5 search row",
          });
        }
        hits.push({
          recordingId,
          segmentId,
          trackRole,
          startMs,
          endMs,
          snippet,
          score,
        });
      }
      return ok(hits);
    },

    async registerDevice(
      device: PairedDevice,
    ): Promise<Result<void, VaultRepositoryError>> {
      const valid = validateDeviceRecordInput(device);
      if (!valid.ok) return valid;

      const deviceId = device.deviceId;
      const label = device.label.trim();
      const publicKeyHex = device.publicKeyHex;
      const createdAtMs = device.createdAtMs;

      const derived = await deriveDeviceId(publicKeyHex, hash);
      if (!derived.ok || derived.value !== deviceId) {
        return err({
          kind: "conflict",
          entity: "device",
          id: deviceId,
          message: "DeviceId does not match Ed25519 public key",
        });
      }

      return sql.transaction<void, VaultRepositoryError>(async (tx) => {
        const existingRes = await tx.get(
          `SELECT device_id, label, public_key_hex, status, created_at_ms
           FROM devices WHERE device_id = ? OR public_key_hex = ?`,
          [deviceId, publicKeyHex],
        );
        if (!existingRes.ok) return existingRes;
        if (existingRes.value !== undefined) {
          const sameId = existingRes.value["device_id"] === deviceId;
          const sameKey = existingRes.value["public_key_hex"] === publicKeyHex;
          const sameStatus = existingRes.value["status"] === "Paired";
          const sameLabel = existingRes.value["label"] === label;
          if (sameId && sameKey && sameStatus && sameLabel) {
            return ok(undefined);
          }
          return err({
            kind: "conflict",
            entity: "device",
            id: deviceId,
            message: "Device already exists with conflicting state or key",
          });
        }
        const inserted = await tx.run(
          `INSERT INTO devices (device_id, label, public_key_hex, status, created_at_ms, revoked_at_ms, revoked_reason)
           VALUES (?, ?, ?, 'Paired', ?, NULL, NULL)`,
          [deviceId, label, publicKeyHex, createdAtMs],
        );
        return inserted.ok ? ok(undefined) : inserted;
      });
    },

    async revokeDevice(
      device: RevokedDevice,
    ): Promise<Result<void, VaultRepositoryError>> {
      const valid = validateDeviceRecordInput(device);
      if (!valid.ok) return valid;

      return sql.transaction<void, VaultRepositoryError>(async (tx) => {
        const existingRes = await tx.get(
          `SELECT status FROM devices WHERE device_id = ?`,
          [device.deviceId],
        );
        if (!existingRes.ok) return existingRes;
        if (existingRes.value === undefined) {
          return err({
            kind: "not-found",
            entity: "device",
            id: device.deviceId,
          });
        }
        if (existingRes.value["status"] === "Revoked") {
          return ok(undefined);
        }
        const updated = await tx.run(
          `UPDATE devices
           SET status = 'Revoked', revoked_at_ms = ?, revoked_reason = ?
           WHERE device_id = ? AND status = 'Paired'`,
          [device.revokedAtMs, device.revokedReason, device.deviceId],
        );
        return updated.ok ? ok(undefined) : updated;
      });
    },

    async restoreDeviceRecord(
      device: DeviceRecord,
    ): Promise<Result<void, VaultRepositoryError>> {
      const valid = validateDeviceRecordInput(device);
      if (!valid.ok) return valid;
      const derived = await deriveDeviceId(device.publicKeyHex, hash);
      if (!derived.ok || derived.value !== device.deviceId) {
        return err({
          kind: "invalid-device",
          message: "DeviceId does not match Ed25519 public key",
        });
      }
      return insertDeviceRecordRow(sql, device);
    },

    async listDevices(): Promise<
      Result<readonly DeviceRecord[], VaultRepositoryError>
    > {
      return readDevicesQuery(sql);
    },

    async appendSyncOp(
      op: SyncOp,
    ): Promise<Result<{ readonly inserted: boolean }, VaultRepositoryError>> {
      return sql.transaction<
        { readonly inserted: boolean },
        VaultRepositoryError
      >(async (tx) => insertSyncOpRow(tx, op));
    },

    async appendSyncOps(
      ops: readonly SyncOp[],
    ): Promise<
      Result<{ readonly insertedCount: number }, VaultRepositoryError>
    > {
      return sql.transaction<
        { readonly insertedCount: number },
        VaultRepositoryError
      >(async (tx) => {
        let insertedCount = 0;
        for (const op of ops) {
          const res = await insertSyncOpRow(tx, op);
          if (!res.ok) return res;
          if (res.value.inserted) insertedCount++;
        }
        return ok({ insertedCount });
      });
    },

    async listSyncOps(): Promise<
      Result<readonly SyncOp[], VaultRepositoryError>
    > {
      return readSyncOpsQuery(sql);
    },

    async readVaultSnapshot(): Promise<
      Result<VaultSnapshot, VaultRepositoryError>
    > {
      return sql.transaction<VaultSnapshot, VaultRepositoryError>(
        async (tx) => {
          const blobs = await readBlobsQuery(tx);
          if (!blobs.ok) return blobs;
          const recordings = await readRecordingsQuery(tx);
          if (!recordings.ok) return recordings;
          const transcriptSegments = await readTranscriptSegmentsQuery(tx);
          if (!transcriptSegments.ok) return transcriptSegments;
          const devices = await readDevicesQuery(tx);
          if (!devices.ok) return devices;
          const syncOps = await readSyncOpsQuery(tx);
          if (!syncOps.ok) return syncOps;
          const ftsIndexRowCount = await readFtsIndexRowCountQuery(tx);
          if (!ftsIndexRowCount.ok) return ftsIndexRowCount;
          return ok({
            blobs: blobs.value,
            recordings: recordings.value,
            transcriptSegments: transcriptSegments.value,
            devices: devices.value,
            syncOps: syncOps.value,
            ftsIndexRowCount: ftsIndexRowCount.value,
          });
        },
      );
    },

    async restoreVaultSnapshot(
      input: RestoreVaultSnapshotInput,
    ): Promise<Result<void, VaultRepositoryError>> {
      const valid = validateRestoreVaultSnapshotInput(input);
      if (!valid.ok) return valid;

      for (const device of input.devices) {
        const derived = await deriveDeviceId(device.publicKeyHex, hash);
        if (!derived.ok || derived.value !== device.deviceId) {
          return err({
            kind: "invalid-device",
            message: "DeviceId does not match Ed25519 public key",
          });
        }
      }

      return sql.transaction<void, VaultRepositoryError>(async (tx) => {
        const hasLive = await hasAnyLiveDataTx(tx);
        if (!hasLive.ok) return hasLive;
        if (hasLive.value) {
          return err({ kind: "target-vault-not-empty" });
        }
        return writeVaultSnapshotTx(tx, input);
      });
    },

    async runRestoreTransaction<A, E>(
      fn: (ctx: VaultRestoreContext) => Promise<Result<A, E>>,
    ): Promise<Result<A, RestoreTransactionError<E>>> {
      const res = await sql.transaction<
        A,
        { readonly kind: "callback-error"; readonly error: E }
      >(async (tx) => {
        const ctx: VaultRestoreContext = {
          hasAnyLiveData: () => hasAnyLiveDataTx(tx),
          async writeSnapshot(
            input: RestoreVaultSnapshotInput,
          ): Promise<Result<void, VaultRepositoryError>> {
            const valid = validateRestoreVaultSnapshotInput(input);
            if (!valid.ok) return valid;
            for (const device of input.devices) {
              const derived = await deriveDeviceId(device.publicKeyHex, hash);
              if (!derived.ok || derived.value !== device.deviceId) {
                return err({
                  kind: "invalid-device",
                  message: "DeviceId does not match Ed25519 public key",
                });
              }
            }
            const hasLive = await hasAnyLiveDataTx(tx);
            if (!hasLive.ok) return hasLive;
            if (hasLive.value) {
              return err({ kind: "target-vault-not-empty" });
            }
            return writeVaultSnapshotTx(tx, input);
          },
        };
        const inner = await fn(ctx);
        if (!inner.ok) {
          return err({ kind: "callback-error", error: inner.error });
        }
        return inner;
      });
      if (res.ok) return res;
      if (res.error.kind === "callback-error") {
        return err(res.error);
      }
      return err({ kind: "sql-error", error: res.error });
    },

    async getOrCreateLocalActorId(): Promise<
      Result<DeviceId, VaultRepositoryError>
    > {
      return sql.transaction<DeviceId, VaultRepositoryError>(async (tx) =>
        resolveLocalActorDeviceIdTx(tx, undefined, repoActorDeviceId),
      );
    },

    async importPlaudRecording(
      input: ImportPlaudRecordingInput,
    ): Promise<Result<ImportPlaudRecordingResult, VaultRepositoryError>> {
      const validBlob = validateBlobInput(input.blob, input.importedAtMs);
      if (!validBlob.ok) return validBlob;
      if (
        input.actorDeviceId !== undefined &&
        !parseDeviceId(input.actorDeviceId).ok
      ) {
        return err({
          kind: "invalid-device",
          message: "actorDeviceId must be a valid DeviceId",
        });
      }
      const baseRecordingId = `plaud_${input.blob.blobId.slice(0, 16)}`;
      const validRec = validateRecordingFields({
        recordingId: baseRecordingId,
        source: "plaud_note",
        policy: DEFAULT_RECORDING_POLICY,
        policyVersion: 1,
        durationMs: input.durationMs,
        createdAtMs: input.importedAtMs,
        updatedAtMs: input.importedAtMs,
      });
      if (!validRec.ok) return validRec;

      const reimportPrefix = `${baseRecordingId}-reimport-`;
      const isFamilyId = (id: string): boolean =>
        id === baseRecordingId || id.startsWith(reimportPrefix);

      return sql.transaction<ImportPlaudRecordingResult, VaultRepositoryError>(
        async (tx) => {
          const existingBlob = await tx.get(
            `SELECT status FROM blobs WHERE blob_id = ?`,
            [input.blob.blobId],
          );
          if (!existingBlob.ok) return existingBlob;
          if (existingBlob.value !== undefined) {
            if (existingBlob.value["status"] === "Quarantined") {
              return err({
                kind: "quarantined-blob",
                blobId: input.blob.blobId,
              });
            }
          } else {
            const insBlob = await tx.run(
              `INSERT INTO blobs (blob_id, status, byte_length, relative_path, format, created_at_ms)
               VALUES (?, 'Verified', ?, ?, 'ogg_opus_48k', ?)`,
              [
                input.blob.blobId,
                input.blob.byteLength,
                input.blob.relativePath,
                input.importedAtMs,
              ],
            );
            if (!insBlob.ok) return insBlob;
          }

          const existingOpsRes = await readSyncOpsQuery(tx);
          if (!existingOpsRes.ok) return existingOpsRes;
          const existingOps = existingOpsRes.value;

          const tombstonedIds = new Set<string>();
          for (const op of existingOps) {
            if (op.kind === "DeleteRecording" && isFamilyId(op.recordingId)) {
              tombstonedIds.add(op.recordingId);
            }
          }

          const liveMatchRows = await tx.all(
            `SELECT r.recording_id
             FROM recordings r
             INNER JOIN recording_tracks t ON t.recording_id = r.recording_id
             WHERE t.track_role = 'plaud_mixed'
               AND t.blob_id = ?
             ORDER BY r.created_at_ms DESC, r.recording_id DESC`,
            [input.blob.blobId],
          );
          if (!liveMatchRows.ok) return liveMatchRows;

          let liveRecordingId: string | undefined;
          for (const row of liveMatchRows.value) {
            const candidate = readString(row, "recording_id");
            if (
              candidate !== undefined &&
              isFamilyId(candidate) &&
              !tombstonedIds.has(candidate)
            ) {
              liveRecordingId = candidate;
              break;
            }
          }

          if (liveRecordingId !== undefined) {
            const promoteLive = await tx.run(
              `UPDATE blobs SET status = 'Referenced' WHERE blob_id = ? AND status = 'Verified'`,
              [input.blob.blobId],
            );
            if (!promoteLive.ok) return promoteLive;

            const recRowRes = await tx.get(
              `SELECT recording_id, title, source,
                      audio_inference_policy, text_inference_policy, mcp_visibility,
                      policy_version, duration_ms, created_at_ms, updated_at_ms
               FROM recordings WHERE recording_id = ?`,
              [liveRecordingId],
            );
            if (!recRowRes.ok) return recRowRes;
            if (recRowRes.value === undefined) {
              return err({
                kind: "not-found",
                entity: "recording",
                id: liveRecordingId,
              });
            }
            const trackRowsRes = await tx.all(
              `SELECT recording_id, track_role, blob_id, waveform_peaks_json
               FROM recording_tracks WHERE recording_id = ? ORDER BY track_role ASC`,
              [liveRecordingId],
            );
            if (!trackRowsRes.ok) return trackRowsRes;
            const tracks: RecordingTrack[] = [];
            for (const trackRow of trackRowsRes.value) {
              const decoded = decodeTrackRow(trackRow);
              if (!decoded.ok) return decoded;
              tracks.push(decoded.value);
            }
            const decodedRec = decodeRecordingRow(recRowRes.value, tracks);
            if (!decodedRec.ok) return decodedRec;
            return ok({ recording: decodedRec.value, newlyCreated: false });
          }

          const existingRecRows = await tx.all(
            `SELECT recording_id FROM recordings`,
          );
          if (!existingRecRows.ok) return existingRecRows;
          const occupied = new Set<string>(tombstonedIds);
          for (const row of existingRecRows.value) {
            const id = readString(row, "recording_id");
            if (id !== undefined && isFamilyId(id)) {
              occupied.add(id);
            }
          }

          let recordingId = baseRecordingId;
          if (occupied.has(recordingId)) {
            let suffix = 2;
            while (occupied.has(`${reimportPrefix}${suffix}`)) {
              suffix += 1;
            }
            recordingId = `${reimportPrefix}${suffix}`;
          }

          const insRec = await tx.run(
            `INSERT INTO recordings (
               recording_id, title, source,
               audio_inference_policy, text_inference_policy, mcp_visibility,
               policy_version, duration_ms, created_at_ms, updated_at_ms
             ) VALUES (?, ?, 'plaud_note', ?, ?, ?, 1, ?, ?, ?)`,
            [
              recordingId,
              input.title,
              DEFAULT_RECORDING_POLICY.inference.audio,
              DEFAULT_RECORDING_POLICY.inference.text,
              DEFAULT_RECORDING_POLICY.visibility,
              input.durationMs,
              input.importedAtMs,
              input.importedAtMs,
            ],
          );
          if (!insRec.ok) return insRec;

          const insTrack = await tx.run(
            `INSERT INTO recording_tracks (recording_id, track_role, blob_id, waveform_peaks_json)
             VALUES (?, 'plaud_mixed', ?, NULL)`,
            [recordingId, input.blob.blobId],
          );
          if (!insTrack.ok) return insTrack;

          const promoteRes = await tx.run(
            `UPDATE blobs SET status = 'Referenced' WHERE blob_id = ? AND status = 'Verified'`,
            [input.blob.blobId],
          );
          if (!promoteRes.ok) return promoteRes;

          const actorRes = await resolveLocalActorDeviceIdTx(
            tx,
            input.actorDeviceId,
            repoActorDeviceId,
          );
          if (!actorRes.ok) return actorRes;
          const actorDeviceId = actorRes.value;

          let maxSeq = 0;
          let maxHlc: HlcStamp | undefined;
          for (const op of existingOps) {
            const parts = splitOpId(op.opId);
            if (parts.deviceId === actorDeviceId && parts.seq > maxSeq) {
              maxSeq = parts.seq;
            }
            if (maxHlc === undefined || compareHlc(op.hlc, maxHlc) > 0) {
              maxHlc = op.hlc;
            }
          }
          if (maxSeq >= Number.MAX_SAFE_INTEGER - 1) {
            return err({
              kind: "conflict",
              entity: "sync_op",
              id: actorDeviceId,
              message: "Sync operation sequence overflow",
            });
          }

          const createOpIdRes = makeOpId(actorDeviceId, maxSeq + 1);
          const attachOpIdRes = makeOpId(actorDeviceId, maxSeq + 2);
          if (!createOpIdRes.ok || !attachOpIdRes.ok) {
            return err({
              kind: "invalid-sync-op",
              message: "Failed to allocate Plaud import sync op identifiers",
            });
          }

          let createStamp: HlcStamp;
          if (maxHlc !== undefined) {
            const zeroLocal = createHlc(actorDeviceId, 0, 0);
            if (!zeroLocal.ok) {
              return err({
                kind: "invalid-sync-op",
                message: "Failed to create base HLC stamp",
              });
            }
            const nextHlc = receiveHlc(
              zeroLocal.value,
              maxHlc,
              input.importedAtMs,
            );
            if (!nextHlc.ok) {
              return err({
                kind: "invalid-sync-op",
                message: `Failed to advance HLC stamp: ${nextHlc.error.kind}`,
              });
            }
            createStamp = nextHlc.value;
          } else {
            const initHlc = createHlc(actorDeviceId, input.importedAtMs, 0);
            if (!initHlc.ok) {
              return err({
                kind: "invalid-sync-op",
                message: `Failed to initialize HLC stamp: ${initHlc.error.kind}`,
              });
            }
            createStamp = initHlc.value;
          }

          const attachHlcRes = tickHlc(createStamp, input.importedAtMs);
          if (!attachHlcRes.ok) {
            return err({
              kind: "invalid-sync-op",
              message: `Failed to tick HLC stamp: ${attachHlcRes.error.kind}`,
            });
          }

          const createOp: SyncOp = {
            kind: "CreateRecording",
            opId: createOpIdRes.value,
            hlc: createStamp,
            deps: [],
            recordingId,
            title: input.title,
            source: "plaud_note",
            policy: DEFAULT_RECORDING_POLICY,
            durationMs: input.durationMs,
            createdAtMs: input.importedAtMs,
          };
          const attachOp: SyncOp = {
            kind: "AttachTrack",
            opId: attachOpIdRes.value,
            hlc: attachHlcRes.value,
            deps: [createOpIdRes.value],
            recordingId,
            trackRole: "plaud_mixed",
            blobId: input.blob.blobId,
            waveformPeaks: undefined,
          };

          const insCreateOp = await insertSyncOpRow(tx, createOp);
          if (!insCreateOp.ok) return insCreateOp;
          const insAttachOp = await insertSyncOpRow(tx, attachOp);
          if (!insAttachOp.ok) return insAttachOp;

          return ok({
            recording: {
              recordingId,
              title: input.title,
              source: "plaud_note",
              policy: DEFAULT_RECORDING_POLICY,
              policyVersion: 1,
              durationMs: input.durationMs,
              createdAtMs: input.importedAtMs,
              updatedAtMs: input.importedAtMs,
              tracks: [
                {
                  recordingId,
                  trackRole: "plaud_mixed",
                  blobId: input.blob.blobId,
                  waveformPeaks: undefined,
                },
              ],
            },
            newlyCreated: true,
          });
        },
      );
    },
  };
}

async function hasAnyLiveDataTx(
  tx: SqlExecutor,
): Promise<Result<boolean, VaultRepositoryError>> {
  const existingBlobs = await readBlobsQuery(tx);
  if (!existingBlobs.ok) return existingBlobs;
  const existingRecordings = await readRecordingsQuery(tx);
  if (!existingRecordings.ok) return existingRecordings;
  const existingSegments = await readTranscriptSegmentsQuery(tx);
  if (!existingSegments.ok) return existingSegments;
  const existingDevices = await readDevicesQuery(tx);
  if (!existingDevices.ok) return existingDevices;
  const existingOps = await readSyncOpsQuery(tx);
  if (!existingOps.ok) return existingOps;
  const existingFtsCount = await readFtsIndexRowCountQuery(tx);
  if (!existingFtsCount.ok) return existingFtsCount;

  const hasLiveBlobs = existingBlobs.value.some(
    (b) => b.status !== "Quarantined",
  );
  return ok(
    hasLiveBlobs ||
      existingRecordings.value.length > 0 ||
      existingSegments.value.length > 0 ||
      existingDevices.value.length > 0 ||
      existingOps.value.length > 0 ||
      existingFtsCount.value > 0,
  );
}

async function writeVaultSnapshotTx(
  tx: SqlExecutor,
  input: RestoreVaultSnapshotInput,
): Promise<Result<void, VaultRepositoryError>> {
  for (const item of input.blobs) {
    const insBlob = await tx.run(
      `INSERT INTO blobs (blob_id, status, byte_length, relative_path, format, created_at_ms)
       VALUES (?, 'Verified', ?, ?, 'ogg_opus_48k', ?)
       ON CONFLICT(blob_id) DO UPDATE SET
         status = excluded.status,
         byte_length = excluded.byte_length,
         relative_path = excluded.relative_path,
         format = excluded.format,
         created_at_ms = excluded.created_at_ms
       WHERE blobs.status = 'Quarantined'`,
      [
        item.blob.blobId,
        item.blob.byteLength,
        item.blob.relativePath,
        item.createdAtMs,
      ],
    );
    if (!insBlob.ok) return insBlob;
    if (insBlob.value.changes !== 1) {
      return err({
        kind: "conflict",
        entity: "blob",
        id: item.blob.blobId,
        message: "Blob already exists in non-quarantined state",
      });
    }
  }

  for (const recording of input.recordings) {
    const insRec = await tx.run(
      `INSERT INTO recordings (
         recording_id, title, source,
         audio_inference_policy, text_inference_policy, mcp_visibility,
         policy_version, duration_ms, created_at_ms, updated_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        recording.recordingId,
        recording.title,
        recording.source,
        recording.policy.inference.audio,
        recording.policy.inference.text,
        recording.policy.visibility,
        recording.policyVersion,
        recording.durationMs,
        recording.createdAtMs,
        recording.updatedAtMs,
      ],
    );
    if (!insRec.ok) return insRec;

    for (const track of recording.tracks) {
      const peaksJson =
        track.waveformPeaks !== undefined
          ? serializeWaveformPeaks(track.waveformPeaks)
          : null;
      const insTrack = await tx.run(
        `INSERT INTO recording_tracks (recording_id, track_role, blob_id, waveform_peaks_json)
         VALUES (?, ?, ?, ?)`,
        [recording.recordingId, track.trackRole, track.blobId, peaksJson],
      );
      if (!insTrack.ok) return insTrack;

      const promoteRes = await tx.run(
        `UPDATE blobs SET status = 'Referenced' WHERE blob_id = ? AND status = 'Verified'`,
        [track.blobId],
      );
      if (!promoteRes.ok) return promoteRes;
    }
  }

  for (const seg of input.transcriptSegments) {
    const insSeg = await tx.run(
      `INSERT INTO transcript_segments
         (segment_id, recording_id, track_role, speaker_label, start_ms, end_ms, text, revision)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        seg.segmentId,
        seg.recordingId,
        seg.trackRole,
        seg.speakerLabel ?? null,
        seg.startMs,
        seg.endMs,
        seg.text,
        seg.revision,
      ],
    );
    if (!insSeg.ok) return insSeg;
  }

  for (const device of input.devices) {
    const insDev = await insertDeviceRecordRow(tx, device);
    if (!insDev.ok) return insDev;
  }

  for (const op of input.syncOps) {
    const insOp = await insertSyncOpRow(tx, op);
    if (!insOp.ok) return insOp;
  }

  return ok(undefined);
}
