import type { MomentBlobStore } from "../capture/screen-snapshot";
import { momentStorage, APPEND_QUICK_NOTE } from "./moments";
import { createHash } from "node:crypto";
import {
  err,
  RECORDING_MOMENTS_SCHEMA_STATEMENTS,
  normalizeSearchText,
  ok,
  parseTrackRole,
  type Result,
  type SqlAdapter,
  type SqlError,
  type SqlRow,
  type TrackRole,
  type TranscriptSegmentInput,
  type WordTiming,
} from "@cominutes/core";
import {
  validateCloudEndpoint,
  validateLocalEndpoint,
} from "@cominutes/worker";
import type {
  ImportedPlaudSummary,
  RecordingDurationUpdateMode,
} from "../plaud/export-importer";
import {
  AUDIO_PROVIDER_IDS,
  DEFAULT_DESKTOP_PROVIDER_ROUTING,
  TEXT_PROVIDER_IDS,
  parseBuiltInProviderId,
  type DesktopProviderRouting,
  type DesktopProviderRoutingInput,
} from "../shared-constants";

export {
  DEFAULT_DESKTOP_PROVIDER_ROUTING,
  parseBuiltInProviderId,
  type DesktopProviderRouting,
  type DesktopProviderRoutingInput,
  type RecordingDurationUpdateMode,
};

export type PersistedPlaudSummary = ImportedPlaudSummary & {
  readonly summaryId: string;
  readonly importedAtMs: number;
};

export type TranscriptionQueueStatus =
  "queued" | "running" | "completed" | "failed";

export type TranscriptionQueueItem = {
  readonly recordingId: string;
  readonly status: TranscriptionQueueStatus;
  readonly enqueuedAtMs: number;
};

export type DesktopScratchpad = {
  readonly recordingId: string;
  readonly markdownText: string;
  readonly updatedAtMs: number;
};

export type DesktopRoutingValidationError = {
  readonly kind: "invalid-routing";
  readonly field: string;
  readonly message: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readRequiredStringField(
  input: Record<string, unknown>,
  field: string,
): Result<string, DesktopRoutingValidationError> {
  const value = input[field];
  if (typeof value !== "string" || value.trim().length === 0) {
    return err({
      kind: "invalid-routing",
      field,
      message: `${field} must be a non-empty string URL`,
    });
  }
  return ok(value.trim());
}

export function parseDesktopProviderRoutingInput(
  input: unknown,
): Result<DesktopProviderRoutingInput, DesktopRoutingValidationError> {
  if (!isRecord(input)) {
    return err({
      kind: "invalid-routing",
      field: "routing",
      message: "Provider routing must be an object",
    });
  }
  const audioProviderId = parseBuiltInProviderId(input["audioProviderId"]);
  if (
    audioProviderId === undefined ||
    !AUDIO_PROVIDER_IDS.has(audioProviderId)
  ) {
    return err({
      kind: "invalid-routing",
      field: "audioProviderId",
      message: "Unsupported audio transcription provider identifier",
    });
  }
  const textProviderId = parseBuiltInProviderId(input["textProviderId"]);
  if (textProviderId === undefined || !TEXT_PROVIDER_IDS.has(textProviderId)) {
    return err({
      kind: "invalid-routing",
      field: "textProviderId",
      message: "Unsupported text Minutes provider identifier",
    });
  }
  const audioModelId = input["audioModelId"];
  const textModelId = input["textModelId"];
  if (typeof audioModelId !== "string" || typeof textModelId !== "string") {
    return err({
      kind: "invalid-routing",
      field: "modelId",
      message: "Provider model identifiers must be strings",
    });
  }

  const rawOllamaRes = readRequiredStringField(input, "ollamaEndpoint");
  if (!rawOllamaRes.ok) return rawOllamaRes;
  const rawMlxRes = readRequiredStringField(input, "mlxEndpoint");
  if (!rawMlxRes.ok) return rawMlxRes;
  const rawLlamaCppRes = readRequiredStringField(input, "llamaCppEndpoint");
  if (!rawLlamaCppRes.ok) return rawLlamaCppRes;
  const rawOpenAiCompatRes = readRequiredStringField(
    input,
    "openAiCompatibleBaseUrl",
  );
  if (!rawOpenAiCompatRes.ok) return rawOpenAiCompatRes;

  const validOllama = validateLocalEndpoint(rawOllamaRes.value);
  if (!validOllama.ok) {
    return err({
      kind: "invalid-routing",
      field: "ollamaEndpoint",
      message: `Invalid local Ollama endpoint (${validOllama.error.reason})`,
    });
  }
  const validMlx = validateLocalEndpoint(rawMlxRes.value);
  if (!validMlx.ok) {
    return err({
      kind: "invalid-routing",
      field: "mlxEndpoint",
      message: `Invalid local MLX endpoint (${validMlx.error.reason})`,
    });
  }
  const validLlamaCpp = validateLocalEndpoint(rawLlamaCppRes.value);
  if (!validLlamaCpp.ok) {
    return err({
      kind: "invalid-routing",
      field: "llamaCppEndpoint",
      message: `Invalid local llama.cpp endpoint (${validLlamaCpp.error.reason})`,
    });
  }
  const validCloud = validateCloudEndpoint(rawOpenAiCompatRes.value);
  if (!validCloud.ok) {
    return err({
      kind: "invalid-routing",
      field: "openAiCompatibleBaseUrl",
      message: `Invalid cloud OpenAI-compatible base URL (${validCloud.error.reason})`,
    });
  }

  return ok({
    audioProviderId,
    audioModelId: audioModelId.trim(),
    textProviderId,
    textModelId: textModelId.trim(),
    ollamaEndpoint: validOllama.value,
    mlxEndpoint: validMlx.value,
    llamaCppEndpoint: validLlamaCpp.value,
    openAiCompatibleBaseUrl: validCloud.value,
  });
}

export type RenameSpeakerInput = {
  readonly segmentId?: string;
  readonly previousSpeakerLabel?: string;
  readonly unlabeledTrackRole?: TrackRole;
  readonly newSpeakerLabel: string;
};

export type DesktopMetadataStore = ReturnType<typeof momentStorage> & {
  readonly initialize: () => Promise<Result<void, SqlError>>;
  readonly upsertSummary: (
    summary: ImportedPlaudSummary,
    importedAtMs: number,
  ) => Promise<Result<PersistedPlaudSummary, SqlError>>;
  readonly hasSummary: (
    recordingId: string,
  ) => Promise<Result<boolean, SqlError>>;
  readonly hasSummaryFile: (
    recordingId: string,
    fileName: string,
  ) => Promise<Result<boolean, SqlError>>;
  readonly listSummaries: (
    recordingId?: string,
  ) => Promise<Result<readonly PersistedPlaudSummary[], SqlError>>;
  readonly enqueueTranscription: (
    recordingId: string,
    enqueuedAtMs: number,
  ) => Promise<Result<void, SqlError>>;
  readonly markTranscriptionStatus: (
    recordingId: string,
    status: TranscriptionQueueStatus,
  ) => Promise<Result<void, SqlError>>;
  readonly hasQueuedTranscription: (
    recordingId: string,
  ) => Promise<Result<boolean, SqlError>>;
  readonly listQueuedTranscriptions: () => Promise<
    Result<readonly TranscriptionQueueItem[], SqlError>
  >;
  readonly updateRecordingDurationMs: (
    recordingId: string,
    durationMs: number,
    mode?: RecordingDurationUpdateMode,
  ) => Promise<Result<void, SqlError>>;
  readonly updateRecordingTitle: (
    recordingId: string,
    title: string,
    updatedAtMs: number,
  ) => Promise<
    Result<
      {
        readonly recordingId: string;
        readonly title: string;
        readonly updatedAtMs: number;
      },
      SqlError | { readonly kind: "not-found"; readonly recordingId: string }
    >
  >;
  readonly renameSpeaker: (
    recordingId: string,
    input: RenameSpeakerInput,
  ) => Promise<Result<{ readonly updatedSegments: number }, SqlError>>;
  readonly getScratchpad: (
    recordingId: string,
  ) => Promise<Result<DesktopScratchpad | undefined, SqlError>>;
  readonly saveScratchpad: (
    recordingId: string,
    markdownText: string,
    updatedAtMs: number,
  ) => Promise<Result<DesktopScratchpad, SqlError>>;
  readonly getProviderRouting: () => Promise<
    Result<DesktopProviderRouting, SqlError>
  >;
  readonly saveProviderRouting: (
    input: DesktopProviderRoutingInput,
    updatedAtMs: number,
  ) => Promise<
    Result<DesktopProviderRouting, SqlError | DesktopRoutingValidationError>
  >;
  readonly saveSegmentWords: (
    recordingId: string,
    entries: readonly {
      readonly segmentId: string;
      readonly words: readonly WordTiming[];
    }[],
  ) => Promise<Result<void, SqlError>>;
  readonly replaceSegmentWords: (
    recordingId: string,
    entries: readonly {
      readonly segmentId: string;
      readonly words: readonly WordTiming[];
    }[],
  ) => Promise<Result<void, SqlError>>;
  readonly replaceRecordingTranscript: (
    recordingId: string,
    segments: readonly Omit<TranscriptSegmentInput, "revision">[],
    wordEntries: readonly {
      readonly segmentId: string;
      readonly words: readonly WordTiming[];
    }[],
  ) => Promise<Result<{ readonly revision: number }, SqlError>>;
  readonly listSegmentWords: (
    recordingId: string,
  ) => Promise<Result<ReadonlyMap<string, readonly WordTiming[]>, SqlError>>;
};

const DESKTOP_METADATA_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS desktop_plaud_summaries (
    summary_id TEXT PRIMARY KEY NOT NULL CHECK(length(summary_id) > 0),
    recording_id TEXT NOT NULL REFERENCES recordings(recording_id) ON DELETE CASCADE,
    category TEXT NOT NULL,
    meeting_folder TEXT NOT NULL,
    title TEXT NOT NULL,
    file_name TEXT NOT NULL,
    format TEXT NOT NULL CHECK(format IN ('text', 'markdown')),
    content TEXT NOT NULL,
    imported_at_ms INTEGER NOT NULL CHECK(imported_at_ms >= 0)
  );`,
  `CREATE INDEX IF NOT EXISTS idx_desktop_plaud_summaries_recording
    ON desktop_plaud_summaries(recording_id);`,
  `CREATE TABLE IF NOT EXISTS desktop_transcription_queue (
    recording_id TEXT PRIMARY KEY NOT NULL REFERENCES recordings(recording_id) ON DELETE CASCADE,
    status TEXT NOT NULL DEFAULT 'queued'
      CHECK(status IN ('queued', 'running', 'completed', 'failed')),
    enqueued_at_ms INTEGER NOT NULL CHECK(enqueued_at_ms >= 0)
  );`,
  `CREATE TABLE IF NOT EXISTS desktop_scratchpads (
    recording_id TEXT PRIMARY KEY NOT NULL REFERENCES recordings(recording_id) ON DELETE CASCADE,
    markdown_text TEXT NOT NULL,
    updated_at_ms INTEGER NOT NULL CHECK(updated_at_ms >= 0)
  );`,
  ...RECORDING_MOMENTS_SCHEMA_STATEMENTS,
  APPEND_QUICK_NOTE,
  `CREATE TRIGGER IF NOT EXISTS clear_deleted_session AFTER DELETE ON recordings BEGIN
   DELETE FROM session_moments WHERE recording_id=OLD.recording_id;
   END`,
  `CREATE TABLE IF NOT EXISTS desktop_provider_routing (
    singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
    audio_provider_id TEXT NOT NULL CHECK(length(audio_provider_id) > 0),
    audio_model_id TEXT NOT NULL DEFAULT '',
    text_provider_id TEXT NOT NULL CHECK(length(text_provider_id) > 0),
    text_model_id TEXT NOT NULL DEFAULT '',
    ollama_endpoint TEXT NOT NULL DEFAULT 'http://127.0.0.1:11434',
    mlx_endpoint TEXT NOT NULL DEFAULT 'http://127.0.0.1:8080',
    llama_cpp_endpoint TEXT NOT NULL DEFAULT 'http://127.0.0.1:8081',
    openai_compatible_base_url TEXT NOT NULL DEFAULT 'https://api.openai.com/v1',
    updated_at_ms INTEGER NOT NULL CHECK(updated_at_ms >= 0)
  );`,
  `CREATE TABLE IF NOT EXISTS desktop_segment_words (
    recording_id TEXT NOT NULL REFERENCES recordings(recording_id) ON DELETE CASCADE,
    segment_id TEXT NOT NULL CHECK(length(segment_id) > 0),
    words_json TEXT NOT NULL,
    PRIMARY KEY (recording_id, segment_id)
  );`,
];

function readString(row: SqlRow, key: string): string | undefined {
  const v = row[key];
  return typeof v === "string" ? v : undefined;
}

function readNumber(row: SqlRow, key: string): number | undefined {
  const v = row[key];
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function parseSummaryFormat(value: unknown): "text" | "markdown" | undefined {
  if (value === "text" || value === "markdown") return value;
  return undefined;
}

function parseQueueStatus(
  value: unknown,
): TranscriptionQueueStatus | undefined {
  switch (value) {
    case "queued":
    case "running":
    case "completed":
    case "failed":
      return value;
    default:
      return undefined;
  }
}

function summaryKey(recordingId: string, fileName: string): string {
  return createHash("sha256")
    .update(`${recordingId}:${fileName}`)
    .digest("hex")
    .slice(0, 32);
}

export function createDesktopMetadataStore(
  sql: SqlAdapter,
  images?: MomentBlobStore,
): DesktopMetadataStore {
  return {
    ...momentStorage(sql, images),
    async initialize(): Promise<Result<void, SqlError>> {
      for (const stmt of DESKTOP_METADATA_STATEMENTS) {
        const res = await sql.exec(stmt);
        if (!res.ok) return res;
      }
      return ok(undefined);
    },

    async upsertSummary(
      summary: ImportedPlaudSummary,
      importedAtMs: number,
    ): Promise<Result<PersistedPlaudSummary, SqlError>> {
      const summaryId = summaryKey(summary.recordingId, summary.fileName);
      const res = await sql.run(
        `INSERT INTO desktop_plaud_summaries (
           summary_id, recording_id, category, meeting_folder,
           title, file_name, format, content, imported_at_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(summary_id) DO UPDATE SET
           category = excluded.category,
           meeting_folder = excluded.meeting_folder,
           title = excluded.title,
           format = excluded.format,
           content = excluded.content,
           imported_at_ms = excluded.imported_at_ms`,
        [
          summaryId,
          summary.recordingId,
          summary.category,
          summary.meetingFolder,
          summary.title,
          summary.fileName,
          summary.format,
          summary.content,
          importedAtMs,
        ],
      );
      if (!res.ok) return res;
      return ok({ ...summary, summaryId, importedAtMs });
    },

    async hasSummary(recordingId: string): Promise<Result<boolean, SqlError>> {
      const rowRes = await sql.get(
        `SELECT 1 AS present
         FROM desktop_plaud_summaries
         WHERE recording_id = ?
         LIMIT 1`,
        [recordingId],
      );
      if (!rowRes.ok) return rowRes;
      return ok(rowRes.value !== undefined);
    },

    async hasSummaryFile(
      recordingId: string,
      fileName: string,
    ): Promise<Result<boolean, SqlError>> {
      const rowRes = await sql.get(
        `SELECT 1 AS present
         FROM desktop_plaud_summaries
         WHERE recording_id = ? AND file_name = ?
         LIMIT 1`,
        [recordingId, fileName],
      );
      if (!rowRes.ok) return rowRes;
      return ok(rowRes.value !== undefined);
    },

    async listSummaries(
      recordingId?: string,
    ): Promise<Result<readonly PersistedPlaudSummary[], SqlError>> {
      const rowsRes =
        recordingId !== undefined
          ? await sql.all(
              `SELECT summary_id, recording_id, category, meeting_folder,
                      title, file_name, format, content, imported_at_ms
               FROM desktop_plaud_summaries
               WHERE recording_id = ?
               ORDER BY imported_at_ms ASC, file_name ASC`,
              [recordingId],
            )
          : await sql.all(
              `SELECT summary_id, recording_id, category, meeting_folder,
                      title, file_name, format, content, imported_at_ms
               FROM desktop_plaud_summaries
               ORDER BY imported_at_ms ASC, file_name ASC`,
            );
      if (!rowsRes.ok) return rowsRes;

      const items: PersistedPlaudSummary[] = [];
      for (const row of rowsRes.value) {
        const summaryId = readString(row, "summary_id");
        const recId = readString(row, "recording_id");
        const category = readString(row, "category");
        const meetingFolder = readString(row, "meeting_folder");
        const title = readString(row, "title");
        const fileName = readString(row, "file_name");
        const format = parseSummaryFormat(row["format"]);
        const content = readString(row, "content");
        const importedAtMs = readNumber(row, "imported_at_ms");
        if (
          summaryId === undefined ||
          recId === undefined ||
          category === undefined ||
          meetingFolder === undefined ||
          title === undefined ||
          fileName === undefined ||
          format === undefined ||
          content === undefined ||
          importedAtMs === undefined
        ) {
          return err({
            kind: "sql-error",
            message: "Corrupt desktop_plaud_summaries row",
          });
        }
        items.push({
          summaryId,
          recordingId: recId,
          category,
          meetingFolder,
          title,
          fileName,
          format,
          content,
          importedAtMs,
        });
      }
      return ok(items);
    },

    async enqueueTranscription(
      recordingId: string,
      enqueuedAtMs: number,
    ): Promise<Result<void, SqlError>> {
      const res = await sql.run(
        `INSERT INTO desktop_transcription_queue (recording_id, status, enqueued_at_ms)
         VALUES (?, 'queued', ?)
         ON CONFLICT(recording_id) DO NOTHING`,
        [recordingId, enqueuedAtMs],
      );
      return res.ok ? ok(undefined) : res;
    },

    async markTranscriptionStatus(
      recordingId: string,
      status: TranscriptionQueueStatus,
    ): Promise<Result<void, SqlError>> {
      const fallbackEnqueuedAtMs = Math.max(0, Math.trunc(Date.now()));
      return sql.transaction<void, SqlError>(async (tx) => {
        const res = await tx.run(
          `INSERT INTO desktop_transcription_queue (recording_id, status, enqueued_at_ms)
           VALUES (?, ?, ?)
           ON CONFLICT(recording_id) DO UPDATE SET
             status = excluded.status`,
          [recordingId, status, fallbackEnqueuedAtMs],
        );
        if (!res.ok) return res;
        const verifiedRes = await tx.get(
          `SELECT status
           FROM desktop_transcription_queue
           WHERE recording_id = ?`,
          [recordingId],
        );
        if (!verifiedRes.ok) return verifiedRes;
        const persistedStatus =
          verifiedRes.value !== undefined
            ? parseQueueStatus(verifiedRes.value["status"])
            : undefined;
        if (persistedStatus !== status) {
          return err({
            kind: "sql-error",
            message: `Failed to persist transcription status ${status} for ${recordingId} (stored: ${verifiedRes.value === undefined ? "missing" : String(verifiedRes.value["status"])})`,
          });
        }
        return ok(undefined);
      });
    },

    async hasQueuedTranscription(
      recordingId: string,
    ): Promise<Result<boolean, SqlError>> {
      const rowRes = await sql.get(
        `SELECT 1 AS present
         FROM desktop_transcription_queue
         WHERE recording_id = ?
         LIMIT 1`,
        [recordingId],
      );
      if (!rowRes.ok) return rowRes;
      return ok(rowRes.value !== undefined);
    },

    async listQueuedTranscriptions(): Promise<
      Result<readonly TranscriptionQueueItem[], SqlError>
    > {
      const rowsRes = await sql.all(
        `SELECT recording_id, status, enqueued_at_ms
         FROM desktop_transcription_queue
         ORDER BY enqueued_at_ms ASC, recording_id ASC`,
      );
      if (!rowsRes.ok) return rowsRes;

      const items: TranscriptionQueueItem[] = [];
      for (const row of rowsRes.value) {
        const recordingId = readString(row, "recording_id");
        const status = parseQueueStatus(row["status"]);
        const enqueuedAtMs = readNumber(row, "enqueued_at_ms");
        if (
          recordingId === undefined ||
          status === undefined ||
          enqueuedAtMs === undefined
        ) {
          return err({
            kind: "sql-error",
            message: "Corrupt desktop_transcription_queue row",
          });
        }
        items.push({ recordingId, status, enqueuedAtMs });
      }
      return ok(items);
    },

    async updateRecordingDurationMs(
      recordingId: string,
      durationMs: number,
      mode: RecordingDurationUpdateMode = "verified-audio",
    ): Promise<Result<void, SqlError>> {
      if (!Number.isFinite(durationMs) || durationMs < 0) {
        return err({
          kind: "sql-error",
          message: `Invalid recording durationMs: ${String(durationMs)}`,
        });
      }
      const normalized = Math.round(durationMs);
      if (!Number.isSafeInteger(normalized)) {
        return err({
          kind: "sql-error",
          message: `Invalid recording durationMs: ${String(durationMs)}`,
        });
      }
      switch (mode) {
        case "transcript-estimate": {
          const res = await sql.run(
            `UPDATE recordings
             SET duration_ms = ?
             WHERE recording_id = ?
               AND duration_ms = 0
               AND NOT EXISTS (
                 SELECT 1 FROM recording_tracks WHERE recording_id = ?
               )`,
            [normalized, recordingId, recordingId],
          );
          return res.ok ? ok(undefined) : res;
        }
        case "verified-audio": {
          const res = await sql.run(
            `UPDATE recordings
             SET duration_ms = ?
             WHERE recording_id = ? AND (? > 0 OR duration_ms = 0)`,
            [normalized, recordingId, normalized],
          );
          return res.ok ? ok(undefined) : res;
        }
        default: {
          const exhaustive: never = mode;
          return exhaustive;
        }
      }
    },

    async updateRecordingTitle(
      recordingId: string,
      title: string,
      updatedAtMs: number,
    ): Promise<
      Result<
        {
          readonly recordingId: string;
          readonly title: string;
          readonly updatedAtMs: number;
        },
        SqlError | { readonly kind: "not-found"; readonly recordingId: string }
      >
    > {
      const trimmed = title.trim();
      const safeUpdatedAtMs = Math.max(0, Math.trunc(updatedAtMs));
      return sql.transaction<
        {
          readonly recordingId: string;
          readonly title: string;
          readonly updatedAtMs: number;
        },
        SqlError | { readonly kind: "not-found"; readonly recordingId: string }
      >(async (tx) => {
        const upd = await tx.run(
          `UPDATE recordings
           SET title = ?,
               updated_at_ms = MAX(updated_at_ms, created_at_ms, ?)
           WHERE recording_id = ?`,
          [trimmed, safeUpdatedAtMs, recordingId],
        );
        if (!upd.ok) return upd;
        if (upd.value.changes === 0) {
          return err({ kind: "not-found" as const, recordingId });
        }
        const rowRes = await tx.get(
          `SELECT title, updated_at_ms FROM recordings WHERE recording_id = ?`,
          [recordingId],
        );
        if (!rowRes.ok) return rowRes;
        if (rowRes.value === undefined) {
          return err({ kind: "not-found" as const, recordingId });
        }
        const nextTitle = readString(rowRes.value, "title");
        const nextUpdatedAtMs = readNumber(rowRes.value, "updated_at_ms");
        if (nextTitle === undefined || nextUpdatedAtMs === undefined) {
          return err({
            kind: "sql-error" as const,
            message: "Corrupt recordings row after title update",
          });
        }
        return ok({
          recordingId,
          title: nextTitle,
          updatedAtMs: nextUpdatedAtMs,
        });
      });
    },

    async renameSpeaker(
      recordingId: string,
      input: RenameSpeakerInput,
    ): Promise<Result<{ readonly updatedSegments: number }, SqlError>> {
      const nextLabel = input.newSpeakerLabel.trim();
      const previousSpeakerLabel =
        input.previousSpeakerLabel !== undefined &&
        input.previousSpeakerLabel.trim().length > 0
          ? input.previousSpeakerLabel
          : undefined;
      const unlabeledTrackRole = input.unlabeledTrackRole;
      if (
        unlabeledTrackRole !== undefined &&
        parseTrackRole(unlabeledTrackRole) === undefined
      ) {
        return err({
          kind: "sql-error",
          message: `Invalid track role for speaker rename: ${String(unlabeledTrackRole)}`,
        });
      }
      if (unlabeledTrackRole !== undefined) {
        return sql.transaction<{ readonly updatedSegments: number }, SqlError>(
          async (tx) => {
            const rowsRes = await tx.all(
              `SELECT segment_id, speaker_label, track_role
               FROM transcript_segments
               WHERE recording_id = ?`,
              [recordingId],
            );
            if (!rowsRes.ok) return rowsRes;
            let updatedSegments = 0;
            for (const row of rowsRes.value) {
              const segmentId = readString(row, "segment_id");
              const trackRole = parseTrackRole(row["track_role"]);
              const rawLabel = row["speaker_label"];
              if (
                segmentId === undefined ||
                trackRole === undefined ||
                (rawLabel !== null &&
                  rawLabel !== undefined &&
                  typeof rawLabel !== "string")
              ) {
                return err({
                  kind: "sql-error",
                  message: "Corrupt transcript_segments row",
                });
              }
              if (trackRole !== unlabeledTrackRole) {
                continue;
              }
              const isUnlabeled =
                rawLabel === null ||
                rawLabel === undefined ||
                rawLabel.trim().length === 0;
              const matchesPrevious =
                previousSpeakerLabel !== undefined &&
                rawLabel === previousSpeakerLabel;
              if (!isUnlabeled && !matchesPrevious) {
                continue;
              }
              const updRes = await tx.run(
                `UPDATE transcript_segments
                 SET speaker_label = ?
                 WHERE recording_id = ? AND segment_id = ?`,
                [nextLabel, recordingId, segmentId],
              );
              if (!updRes.ok) return updRes;
              updatedSegments += updRes.value.changes;
            }
            return ok({ updatedSegments });
          },
        );
      }
      if (previousSpeakerLabel !== undefined) {
        const res = await sql.run(
          `UPDATE transcript_segments
           SET speaker_label = ?
           WHERE recording_id = ? AND speaker_label = ?`,
          [nextLabel, recordingId, previousSpeakerLabel],
        );
        return res.ok ? ok({ updatedSegments: res.value.changes }) : res;
      }
      if (input.segmentId !== undefined) {
        if (input.segmentId.trim().length === 0) {
          return ok({ updatedSegments: 0 });
        }
        const res = await sql.run(
          `UPDATE transcript_segments
           SET speaker_label = ?
           WHERE recording_id = ? AND segment_id = ?`,
          [nextLabel, recordingId, input.segmentId],
        );
        return res.ok ? ok({ updatedSegments: res.value.changes }) : res;
      }
      return ok({ updatedSegments: 0 });
    },

    async getScratchpad(
      recordingId: string,
    ): Promise<Result<DesktopScratchpad | undefined, SqlError>> {
      const rowRes = await sql.get(
        `SELECT recording_id, markdown_text, updated_at_ms
         FROM desktop_scratchpads
         WHERE recording_id = ?`,
        [recordingId],
      );
      if (!rowRes.ok) return rowRes;
      if (rowRes.value === undefined) return ok(undefined);
      const recId = readString(rowRes.value, "recording_id");
      const markdownText = readString(rowRes.value, "markdown_text");
      const updatedAtMs = readNumber(rowRes.value, "updated_at_ms");
      if (
        recId === undefined ||
        markdownText === undefined ||
        updatedAtMs === undefined
      ) {
        return err({
          kind: "sql-error",
          message: "Corrupt desktop_scratchpads row",
        });
      }
      return ok({ recordingId: recId, markdownText, updatedAtMs });
    },

    async saveScratchpad(
      recordingId: string,
      markdownText: string,
      updatedAtMs: number,
    ): Promise<Result<DesktopScratchpad, SqlError>> {
      const safeUpdatedAtMs = Math.max(0, Math.trunc(updatedAtMs));
      const res = await sql.run(
        `INSERT INTO desktop_scratchpads (recording_id, markdown_text, updated_at_ms)
         VALUES (?, ?, ?)
         ON CONFLICT(recording_id) DO UPDATE SET
           markdown_text = excluded.markdown_text,
           updated_at_ms = excluded.updated_at_ms`,
        [recordingId, markdownText, safeUpdatedAtMs],
      );
      if (!res.ok) return res;
      return ok({
        recordingId,
        markdownText,
        updatedAtMs: safeUpdatedAtMs,
      });
    },

    async getProviderRouting(): Promise<
      Result<DesktopProviderRouting, SqlError>
    > {
      const rowRes = await sql.get(
        `SELECT audio_provider_id, audio_model_id, text_provider_id, text_model_id,
                ollama_endpoint, mlx_endpoint, llama_cpp_endpoint,
                openai_compatible_base_url, updated_at_ms
         FROM desktop_provider_routing
         WHERE singleton = 1`,
      );
      if (!rowRes.ok) return rowRes;
      if (rowRes.value === undefined) {
        return ok(DEFAULT_DESKTOP_PROVIDER_ROUTING);
      }
      const parsed = parseDesktopProviderRoutingInput({
        audioProviderId: rowRes.value["audio_provider_id"],
        audioModelId: rowRes.value["audio_model_id"],
        textProviderId: rowRes.value["text_provider_id"],
        textModelId: rowRes.value["text_model_id"],
        ollamaEndpoint: rowRes.value["ollama_endpoint"],
        mlxEndpoint: rowRes.value["mlx_endpoint"],
        llamaCppEndpoint: rowRes.value["llama_cpp_endpoint"],
        openAiCompatibleBaseUrl: rowRes.value["openai_compatible_base_url"],
      });
      const updatedAtMs = readNumber(rowRes.value, "updated_at_ms");
      if (!parsed.ok || updatedAtMs === undefined) {
        return err({
          kind: "sql-error",
          message: "Corrupt desktop_provider_routing row",
        });
      }
      return ok({ ...parsed.value, updatedAtMs });
    },

    async saveProviderRouting(
      input: DesktopProviderRoutingInput,
      updatedAtMs: number,
    ): Promise<
      Result<DesktopProviderRouting, SqlError | DesktopRoutingValidationError>
    > {
      const parsed = parseDesktopProviderRoutingInput(input);
      if (!parsed.ok) return parsed;
      const safeUpdatedAtMs = Math.max(0, Math.trunc(updatedAtMs));
      const res = await sql.run(
        `INSERT INTO desktop_provider_routing (
           singleton, audio_provider_id, audio_model_id,
           text_provider_id, text_model_id,
           ollama_endpoint, mlx_endpoint, llama_cpp_endpoint,
           openai_compatible_base_url, updated_at_ms
         ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(singleton) DO UPDATE SET
           audio_provider_id = excluded.audio_provider_id,
           audio_model_id = excluded.audio_model_id,
           text_provider_id = excluded.text_provider_id,
           text_model_id = excluded.text_model_id,
           ollama_endpoint = excluded.ollama_endpoint,
           mlx_endpoint = excluded.mlx_endpoint,
           llama_cpp_endpoint = excluded.llama_cpp_endpoint,
           openai_compatible_base_url = excluded.openai_compatible_base_url,
           updated_at_ms = excluded.updated_at_ms`,
        [
          parsed.value.audioProviderId,
          parsed.value.audioModelId,
          parsed.value.textProviderId,
          parsed.value.textModelId,
          parsed.value.ollamaEndpoint,
          parsed.value.mlxEndpoint,
          parsed.value.llamaCppEndpoint,
          parsed.value.openAiCompatibleBaseUrl,
          safeUpdatedAtMs,
        ],
      );
      if (!res.ok) return res;
      return ok({ ...parsed.value, updatedAtMs: safeUpdatedAtMs });
    },

    async saveSegmentWords(
      recordingId: string,
      entries: readonly {
        readonly segmentId: string;
        readonly words: readonly WordTiming[];
      }[],
    ): Promise<Result<void, SqlError>> {
      return sql.transaction<void, SqlError>(async (tx) => {
        for (const entry of entries) {
          if (entry.words.length === 0) {
            const deleted = await tx.run(
              `DELETE FROM desktop_segment_words
               WHERE recording_id = ? AND segment_id = ?`,
              [recordingId, entry.segmentId],
            );
            if (!deleted.ok) return deleted;
            continue;
          }
          const res = await tx.run(
            `INSERT INTO desktop_segment_words (recording_id, segment_id, words_json)
             VALUES (?, ?, ?)
             ON CONFLICT(recording_id, segment_id) DO UPDATE SET
               words_json = excluded.words_json`,
            [recordingId, entry.segmentId, JSON.stringify(entry.words)],
          );
          if (!res.ok) return res;
        }
        return ok(undefined);
      });
    },

    async replaceSegmentWords(
      recordingId: string,
      entries: readonly {
        readonly segmentId: string;
        readonly words: readonly WordTiming[];
      }[],
    ): Promise<Result<void, SqlError>> {
      return sql.transaction<void, SqlError>(async (tx) => {
        const cleared = await tx.run(
          `DELETE FROM desktop_segment_words WHERE recording_id = ?`,
          [recordingId],
        );
        if (!cleared.ok) return cleared;
        for (const entry of entries) {
          if (entry.words.length === 0) continue;
          const res = await tx.run(
            `INSERT INTO desktop_segment_words (recording_id, segment_id, words_json)
             VALUES (?, ?, ?)
             ON CONFLICT(recording_id, segment_id) DO UPDATE SET
               words_json = excluded.words_json`,
            [recordingId, entry.segmentId, JSON.stringify(entry.words)],
          );
          if (!res.ok) return res;
        }
        return ok(undefined);
      });
    },

    async replaceRecordingTranscript(
      recordingId: string,
      segments: readonly Omit<TranscriptSegmentInput, "revision">[],
      wordEntries: readonly {
        readonly segmentId: string;
        readonly words: readonly WordTiming[];
      }[],
    ): Promise<Result<{ readonly revision: number }, SqlError>> {
      if (recordingId.length === 0) {
        return err({
          kind: "sql-error",
          message: "recordingId must not be empty",
        });
      }
      for (const seg of segments) {
        if (
          seg.segmentId.length === 0 ||
          parseTrackRole(seg.trackRole) === undefined ||
          !Number.isSafeInteger(seg.startMs) ||
          seg.startMs < 0 ||
          !Number.isSafeInteger(seg.endMs) ||
          seg.endMs < seg.startMs
        ) {
          return err({
            kind: "sql-error",
            message: `Invalid transcript segment ${seg.segmentId}`,
          });
        }
      }
      return sql.transaction<{ readonly revision: number }, SqlError>(
        async (tx) => {
          for (const seg of segments) {
            const ownerRes = await tx.get(
              `SELECT recording_id FROM transcript_segments WHERE segment_id = ?`,
              [seg.segmentId],
            );
            if (!ownerRes.ok) return ownerRes;
            if (ownerRes.value !== undefined) {
              const ownerRecId = readString(ownerRes.value, "recording_id");
              if (ownerRecId !== recordingId) {
                return err({
                  kind: "sql-error",
                  message: `Segment ${seg.segmentId} belongs to another recording`,
                });
              }
            }
          }

          const maxRevRes = await tx.get(
            `SELECT MAX(revision) AS max_rev
             FROM transcript_segments
             WHERE recording_id = ?`,
            [recordingId],
          );
          if (!maxRevRes.ok) return maxRevRes;
          const currentMax =
            maxRevRes.value !== undefined
              ? (readNumber(maxRevRes.value, "max_rev") ?? 0)
              : 0;
          const nextRevision = currentMax + 1;

          const deletedSegments = await tx.run(
            `DELETE FROM transcript_segments WHERE recording_id = ?`,
            [recordingId],
          );
          if (!deletedSegments.ok) return deletedSegments;

          for (const seg of segments) {
            const inserted = await tx.run(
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
                normalizeSearchText(seg.text),
                nextRevision,
              ],
            );
            if (!inserted.ok) return inserted;
          }

          const clearedWords = await tx.run(
            `DELETE FROM desktop_segment_words WHERE recording_id = ?`,
            [recordingId],
          );
          if (!clearedWords.ok) return clearedWords;

          for (const entry of wordEntries) {
            if (entry.words.length === 0) continue;
            const savedWord = await tx.run(
              `INSERT INTO desktop_segment_words (recording_id, segment_id, words_json)
               VALUES (?, ?, ?)
               ON CONFLICT(recording_id, segment_id) DO UPDATE SET
                 words_json = excluded.words_json`,
              [recordingId, entry.segmentId, JSON.stringify(entry.words)],
            );
            if (!savedWord.ok) return savedWord;
          }

          return ok({ revision: nextRevision });
        },
      );
    },

    async listSegmentWords(
      recordingId: string,
    ): Promise<Result<ReadonlyMap<string, readonly WordTiming[]>, SqlError>> {
      const rowsRes = await sql.all(
        `SELECT segment_id, words_json
         FROM desktop_segment_words
         WHERE recording_id = ?`,
        [recordingId],
      );
      if (!rowsRes.ok) return rowsRes;
      const out = new Map<string, readonly WordTiming[]>();
      for (const row of rowsRes.value) {
        const segmentId = readString(row, "segment_id");
        const wordsJson = readString(row, "words_json");
        if (segmentId === undefined || wordsJson === undefined) continue;
        try {
          const parsed: unknown = JSON.parse(wordsJson);
          if (!Array.isArray(parsed)) continue;
          const words: WordTiming[] = [];
          for (const item of parsed) {
            if (
              isRecord(item) &&
              typeof item["word"] === "string" &&
              typeof item["startMs"] === "number" &&
              Number.isSafeInteger(item["startMs"]) &&
              item["startMs"] >= 0 &&
              typeof item["endMs"] === "number" &&
              Number.isSafeInteger(item["endMs"]) &&
              item["endMs"] >= item["startMs"]
            ) {
              const conf = item["confidence"];
              words.push({
                word: item["word"],
                startMs: item["startMs"],
                endMs: item["endMs"],
                ...(typeof conf === "number" && Number.isFinite(conf)
                  ? { confidence: conf }
                  : {}),
              });
            }
          }
          if (words.length > 0) {
            out.set(segmentId, words);
          }
        } catch {
          continue;
        }
      }
      return ok(out);
    },
  };
}
