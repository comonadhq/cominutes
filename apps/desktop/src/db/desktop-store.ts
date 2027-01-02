import { createHash } from "node:crypto";
import {
  err,
  ok,
  type Result,
  type SqlAdapter,
  type SqlError,
  type SqlRow,
} from "@cominutes/core";
import type {
  ImportedPlaudSummary,
  RecordingDurationUpdateMode,
} from "../plaud/export-importer";

export type { RecordingDurationUpdateMode };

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

export type DesktopMetadataStore = {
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
): DesktopMetadataStore {
  return {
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
  };
}
