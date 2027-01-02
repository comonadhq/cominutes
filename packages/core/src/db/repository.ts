import {
  parseBlobId,
  parseWaveformPeaks,
  serializeWaveformPeaks,
  type BlobId,
  type BlobQuarantined,
  type BlobVerified,
  type WaveformPeaks,
} from "../blobs/index";
import {
  parseDeviceId,
  parseEd25519PublicKeyHex,
  type DeviceRecord,
  type PairedDevice,
  type RevokedDevice,
} from "../identity/index";
import {
  DEFAULT_RECORDING_POLICY,
  parseRecordingPolicy,
  type RecordingPolicy,
} from "../policy/index";
import { err, ok, type Result } from "../result";
import { buildFts5Query } from "../search/index";
import {
  VAULT_SCHEMA_STATEMENTS,
  type SqlAdapter,
  type SqlError,
  type SqlRow,
} from "./schema";

export type TrackRole = "local_mic" | "system_audio" | "plaud_mixed";

export type RecordingSource =
  | "desktop_macos"
  | "desktop_windows"
  | "desktop_linux"
  | "mobile_ios"
  | "mobile_android"
  | "plaud_note"
  | "import";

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

export type TranscriptSearchHit = {
  readonly recordingId: string;
  readonly segmentId: string;
  readonly trackRole: TrackRole;
  readonly startMs: number;
  readonly endMs: number;
  readonly snippet: string;
  readonly score: number;
};

export type VaultRepositoryError =
  | SqlError
  | { readonly kind: "not-found"; readonly entity: string; readonly id: string }
  | { readonly kind: "quarantined-blob"; readonly blobId: BlobId }
  | { readonly kind: "corrupt-row"; readonly message: string }
  | { readonly kind: "invalid-search-query" };

export type VaultRepository = {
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
  readonly createRecording: (
    input: CreateRecordingInput,
  ) => Promise<Result<RecordingRecord, VaultRepositoryError>>;
  readonly getRecording: (
    recordingId: string,
  ) => Promise<Result<RecordingRecord, VaultRepositoryError>>;
  readonly updateRecordingPolicy: (
    recordingId: string,
    policy: RecordingPolicy,
    updatedAtMs: number,
  ) => Promise<Result<void, VaultRepositoryError>>;
  readonly attachTrack: (
    input: AttachTrackInput,
  ) => Promise<Result<void, VaultRepositoryError>>;
  readonly upsertTranscriptSegments: (
    recordingId: string,
    segments: readonly TranscriptSegmentInput[],
  ) => Promise<Result<void, VaultRepositoryError>>;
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
  readonly listDevices: () => Promise<
    Result<readonly DeviceRecord[], VaultRepositoryError>
  >;
};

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

function parseTrackRole(value: unknown): TrackRole | undefined {
  switch (value) {
    case "local_mic":
    case "system_audio":
    case "plaud_mixed":
      return value;
    default:
      return undefined;
  }
}

function parseRecordingSource(value: unknown): RecordingSource | undefined {
  switch (value) {
    case "desktop_macos":
    case "desktop_windows":
    case "desktop_linux":
    case "mobile_ios":
    case "mobile_android":
    case "plaud_note":
    case "import":
      return value;
    default:
      return undefined;
  }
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

function decodeDeviceRow(
  row: SqlRow,
): Result<DeviceRecord, VaultRepositoryError> {
  const idRes = parseDeviceId(row["device_id"]);
  const label = readString(row, "label");
  const keyRes = parseEd25519PublicKeyHex(row["public_key_hex"]);
  const status = readString(row, "status");
  const createdAtMs = readNumber(row, "created_at_ms");
  if (
    !idRes.ok ||
    label === undefined ||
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
    const revokedAtMs = readNumber(row, "revoked_at_ms");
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

export function createVaultRepository(sql: SqlAdapter): VaultRepository {
  return {
    async initialize(): Promise<Result<void, VaultRepositoryError>> {
      for (const statement of VAULT_SCHEMA_STATEMENTS) {
        const res = await sql.exec(statement);
        if (!res.ok) return res;
      }
      return ok(undefined);
    },

    async recordBlob(
      blob: BlobVerified,
      createdAtMs: number,
    ): Promise<Result<void, VaultRepositoryError>> {
      const res = await sql.run(
        `INSERT INTO blobs (blob_id, status, byte_length, relative_path, format, created_at_ms)
         VALUES (?, 'Verified', ?, ?, 'ogg_opus_48k', ?)
         ON CONFLICT(blob_id) DO NOTHING`,
        [blob.blobId, blob.byteLength, blob.relativePath, createdAtMs],
      );
      return res.ok ? ok(undefined) : res;
    },

    async recordQuarantinedBlob(
      blob: BlobQuarantined,
      byteLength: number,
      createdAtMs: number,
    ): Promise<Result<void, VaultRepositoryError>> {
      const res = await sql.run(
        `INSERT INTO blobs (blob_id, status, byte_length, relative_path, format, created_at_ms)
         VALUES (?, 'Quarantined', ?, ?, 'ogg_opus_48k', ?)
         ON CONFLICT(blob_id) DO UPDATE SET status = 'Quarantined', relative_path = excluded.relative_path`,
        [blob.actualBlobId, byteLength, blob.quarantinePath, createdAtMs],
      );
      return res.ok ? ok(undefined) : res;
    },

    async createRecording(
      input: CreateRecordingInput,
    ): Promise<Result<RecordingRecord, VaultRepositoryError>> {
      const policy = input.policy ?? DEFAULT_RECORDING_POLICY;
      const inserted = await sql.run(
        `INSERT INTO recordings (
           recording_id, title, source,
           audio_inference_policy, text_inference_policy, mcp_visibility,
           duration_ms, created_at_ms, updated_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          input.recordingId,
          input.title,
          input.source,
          policy.inference.audio,
          policy.inference.text,
          policy.visibility,
          input.durationMs,
          input.createdAtMs,
          input.createdAtMs,
        ],
      );
      if (!inserted.ok) return inserted;
      return ok({
        recordingId: input.recordingId,
        title: input.title,
        source: input.source,
        policy,
        durationMs: input.durationMs,
        createdAtMs: input.createdAtMs,
        updatedAtMs: input.createdAtMs,
        tracks: [],
      });
    },

    async getRecording(
      recordingId: string,
    ): Promise<Result<RecordingRecord, VaultRepositoryError>> {
      const rowRes = await sql.get(
        `SELECT recording_id, title, source,
                audio_inference_policy, text_inference_policy, mcp_visibility,
                duration_ms, created_at_ms, updated_at_ms
         FROM recordings WHERE recording_id = ?`,
        [recordingId],
      );
      if (!rowRes.ok) return rowRes;
      if (rowRes.value === undefined) {
        return err({ kind: "not-found", entity: "recording", id: recordingId });
      }
      const row = rowRes.value;
      const id = readString(row, "recording_id");
      const title = readString(row, "title");
      const source = parseRecordingSource(row["source"]);
      const durationMs = readNumber(row, "duration_ms");
      const createdAtMs = readNumber(row, "created_at_ms");
      const updatedAtMs = readNumber(row, "updated_at_ms");
      const policyRes = parseRecordingPolicy({
        inference: {
          audio: row["audio_inference_policy"],
          text: row["text_inference_policy"],
        },
        visibility: row["mcp_visibility"],
      });
      if (
        id === undefined ||
        title === undefined ||
        source === undefined ||
        durationMs === undefined ||
        createdAtMs === undefined ||
        updatedAtMs === undefined ||
        !policyRes.ok
      ) {
        return err({ kind: "corrupt-row", message: "Invalid recordings row" });
      }

      const trackRowsRes = await sql.all(
        `SELECT recording_id, track_role, blob_id, waveform_peaks_json
         FROM recording_tracks WHERE recording_id = ? ORDER BY track_role`,
        [recordingId],
      );
      if (!trackRowsRes.ok) return trackRowsRes;

      const tracks: RecordingTrack[] = [];
      for (const trackRow of trackRowsRes.value) {
        const decoded = decodeTrackRow(trackRow);
        if (!decoded.ok) return decoded;
        tracks.push(decoded.value);
      }

      return ok({
        recordingId: id,
        title,
        source,
        policy: policyRes.value,
        durationMs,
        createdAtMs,
        updatedAtMs,
        tracks,
      });
    },

    async updateRecordingPolicy(
      recordingId: string,
      policy: RecordingPolicy,
      updatedAtMs: number,
    ): Promise<Result<void, VaultRepositoryError>> {
      const res = await sql.run(
        `UPDATE recordings
         SET audio_inference_policy = ?, text_inference_policy = ?, mcp_visibility = ?, updated_at_ms = ?
         WHERE recording_id = ?`,
        [
          policy.inference.audio,
          policy.inference.text,
          policy.visibility,
          updatedAtMs,
          recordingId,
        ],
      );
      if (!res.ok) return res;
      if (res.value.changes === 0) {
        return err({ kind: "not-found", entity: "recording", id: recordingId });
      }
      return ok(undefined);
    },

    async attachTrack(
      input: AttachTrackInput,
    ): Promise<Result<void, VaultRepositoryError>> {
      return sql.transaction<void, VaultRepositoryError>(async () => {
        const blobRes = await sql.get(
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
        const insertRes = await sql.run(
          `INSERT INTO recording_tracks (recording_id, track_role, blob_id, waveform_peaks_json)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(recording_id, track_role) DO UPDATE
           SET blob_id = excluded.blob_id, waveform_peaks_json = excluded.waveform_peaks_json`,
          [input.recordingId, input.trackRole, input.blobId, peaksJson],
        );
        if (!insertRes.ok) return insertRes;

        const promoteRes = await sql.run(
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
      return sql.transaction<void, VaultRepositoryError>(async () => {
        const delFts = await sql.run(
          `DELETE FROM transcript_fts WHERE recording_id = ?`,
          [recordingId],
        );
        if (!delFts.ok) return delFts;
        const delSeg = await sql.run(
          `DELETE FROM transcript_segments WHERE recording_id = ?`,
          [recordingId],
        );
        if (!delSeg.ok) return delSeg;

        for (const seg of segments) {
          const insSeg = await sql.run(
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
              seg.text,
              seg.revision,
            ],
          );
          if (!insSeg.ok) return insSeg;

          const insFts = await sql.run(
            `INSERT INTO transcript_fts (text, recording_id, segment_id, track_role, start_ms, end_ms)
             VALUES (?, ?, ?, ?, ?, ?)`,
            [
              seg.text,
              recordingId,
              seg.segmentId,
              seg.trackRole,
              seg.startMs,
              seg.endMs,
            ],
          );
          if (!insFts.ok) return insFts;
        }
        return ok(undefined);
      });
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
         ORDER BY score ASC
         LIMIT ?`,
        [ftsQuery.value, input.limit],
      );
      if (!rowsRes.ok) return rowsRes;

      const hits: TranscriptSearchHit[] = [];
      for (const row of rowsRes.value) {
        const recordingId = readString(row, "recording_id");
        const segmentId = readString(row, "segment_id");
        const trackRole = parseTrackRole(row["track_role"]);
        const startMs = readNumber(row, "start_ms");
        const endMs = readNumber(row, "end_ms");
        const snippet = readString(row, "snippet");
        const score = readNumber(row, "score");
        if (
          recordingId === undefined ||
          segmentId === undefined ||
          trackRole === undefined ||
          startMs === undefined ||
          endMs === undefined ||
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
      const res = await sql.run(
        `INSERT INTO devices (device_id, label, public_key_hex, status, created_at_ms, revoked_at_ms, revoked_reason)
         VALUES (?, ?, ?, 'Paired', ?, NULL, NULL)
         ON CONFLICT(device_id) DO NOTHING`,
        [
          device.deviceId,
          device.label,
          device.publicKeyHex,
          device.createdAtMs,
        ],
      );
      return res.ok ? ok(undefined) : res;
    },

    async revokeDevice(
      device: RevokedDevice,
    ): Promise<Result<void, VaultRepositoryError>> {
      const res = await sql.run(
        `UPDATE devices
         SET status = 'Revoked', revoked_at_ms = ?, revoked_reason = ?
         WHERE device_id = ? AND status = 'Paired'`,
        [device.revokedAtMs, device.revokedReason, device.deviceId],
      );
      return res.ok ? ok(undefined) : res;
    },

    async listDevices(): Promise<
      Result<readonly DeviceRecord[], VaultRepositoryError>
    > {
      const rowsRes = await sql.all(
        `SELECT device_id, label, public_key_hex, status, created_at_ms, revoked_at_ms, revoked_reason
         FROM devices ORDER BY created_at_ms ASC`,
      );
      if (!rowsRes.ok) return rowsRes;
      const devices: DeviceRecord[] = [];
      for (const row of rowsRes.value) {
        const decoded = decodeDeviceRow(row);
        if (!decoded.ok) return decoded;
        devices.push(decoded.value);
      }
      return ok(devices);
    },
  };
}
