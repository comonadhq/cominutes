import {
  parseBlobId,
  parseWaveformPeaks,
  serializeWaveformPeaks,
  type BlobId,
  type BlobQuarantined,
  type BlobVerified,
  type CryptoHashAdapter,
  type WaveformPeaks,
} from "../blobs/index";
import {
  deriveDeviceId,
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
import { buildFts5Query, normalizeSearchText } from "../search/index";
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
};

export type UpdateRecordingPolicyInput = {
  readonly expectedPolicyVersion: number;
  readonly updatedAtMs: number;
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
  | {
      readonly kind: "conflict";
      readonly entity: string;
      readonly id: string;
      readonly message: string;
    }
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
  readonly invalidateCorruptBlob: (
    blob: BlobQuarantined,
    byteLength: number,
    recordedAtMs: number,
  ) => Promise<
    Result<{ readonly detachedTracks: number }, VaultRepositoryError>
  >;
  readonly createRecording: (
    input: CreateRecordingInput,
  ) => Promise<Result<RecordingRecord, VaultRepositoryError>>;
  readonly getRecording: (
    recordingId: string,
  ) => Promise<Result<RecordingRecord, VaultRepositoryError>>;
  readonly deleteRecording: (
    recordingId: string,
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
    recordingId: string,
  ) => Promise<Result<readonly TranscriptSegmentInput[], VaultRepositoryError>>;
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

export type VaultRepositoryOptions = {
  readonly hash?: CryptoHashAdapter;
};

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

export function createVaultRepository(
  sql: SqlAdapter,
  options?: VaultRepositoryOptions,
): VaultRepository {
  const hash = options?.hash ?? webCryptoHash;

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

    async invalidateCorruptBlob(
      blob: BlobQuarantined,
      byteLength: number,
      recordedAtMs: number,
    ): Promise<
      Result<{ readonly detachedTracks: number }, VaultRepositoryError>
    > {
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

    async createRecording(
      input: CreateRecordingInput,
    ): Promise<Result<RecordingRecord, VaultRepositoryError>> {
      const policy = input.policy ?? DEFAULT_RECORDING_POLICY;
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
          input.createdAtMs,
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
        updatedAtMs: input.createdAtMs,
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
          const row = rowRes.value;
          const id = readString(row, "recording_id");
          const title = readString(row, "title");
          const source = parseRecordingSource(row["source"]);
          const policyVersion = readNumber(row, "policy_version");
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
            policyVersion === undefined ||
            durationMs === undefined ||
            createdAtMs === undefined ||
            updatedAtMs === undefined ||
            !policyRes.ok
          ) {
            return err({
              kind: "corrupt-row",
              message: "Invalid recordings row",
            });
          }

          const trackRowsRes = await tx.all(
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
            policyVersion,
            durationMs,
            createdAtMs,
            updatedAtMs,
            tracks,
          });
        },
      );
    },

    async deleteRecording(
      recordingId: string,
    ): Promise<Result<void, VaultRepositoryError>> {
      const res = await sql.run(
        `DELETE FROM recordings WHERE recording_id = ?`,
        [recordingId],
      );
      if (!res.ok) return res;
      if (res.value.changes === 0) {
        return err({ kind: "not-found", entity: "recording", id: recordingId });
      }
      return ok(undefined);
    },

    async updateRecordingPolicy(
      recordingId: string,
      policy: RecordingPolicy,
      options: UpdateRecordingPolicyInput,
    ): Promise<
      Result<{ readonly policyVersion: number }, VaultRepositoryError>
    > {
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
        const currentVersion = readNumber(existingRes.value, "policy_version");
        const currentUpdatedAt = readNumber(existingRes.value, "updated_at_ms");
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
        return ok({ policyVersion: nextVersion });
      });
    },

    async attachTrack(
      input: AttachTrackInput,
    ): Promise<Result<void, VaultRepositoryError>> {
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
            const existingRev = readNumber(existing.value, "revision");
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
      recordingId: string,
    ): Promise<
      Result<readonly TranscriptSegmentInput[], VaultRepositoryError>
    > {
      const rowsRes = await sql.all(
        `SELECT segment_id, track_role, speaker_label, start_ms, end_ms, text, revision
         FROM transcript_segments
         WHERE recording_id = ?
         ORDER BY start_ms ASC, segment_id ASC`,
        [recordingId],
      );
      if (!rowsRes.ok) return rowsRes;
      const out: TranscriptSegmentInput[] = [];
      for (const row of rowsRes.value) {
        const segmentId = readString(row, "segment_id");
        const trackRole = parseTrackRole(row["track_role"]);
        const speakerLabel = readString(row, "speaker_label");
        const startMs = readNumber(row, "start_ms");
        const endMs = readNumber(row, "end_ms");
        const text = readString(row, "text");
        const revision = readNumber(row, "revision");
        if (
          segmentId === undefined ||
          trackRole === undefined ||
          startMs === undefined ||
          endMs === undefined ||
          text === undefined ||
          revision === undefined
        ) {
          return err({
            kind: "corrupt-row",
            message: "Invalid transcript_segments row",
          });
        }
        out.push(
          speakerLabel !== undefined
            ? {
                segmentId,
                trackRole,
                speakerLabel,
                startMs,
                endMs,
                text,
                revision,
              }
            : { segmentId, trackRole, startMs, endMs, text, revision },
        );
      }
      return ok(out);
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
