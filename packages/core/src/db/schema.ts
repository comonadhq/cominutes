import type { Result } from "../result";

export type SqlParam = string | number | null | Uint8Array;

export type SqlRow = Readonly<Record<string, unknown>>;

export type SqlError = {
  readonly kind: "sql-error";
  readonly message: string;
};

export type SqlExecutor = {
  readonly exec: (sql: string) => Promise<Result<void, SqlError>>;
  readonly run: (
    sql: string,
    params?: readonly SqlParam[],
  ) => Promise<Result<{ readonly changes: number }, SqlError>>;
  readonly get: (
    sql: string,
    params?: readonly SqlParam[],
  ) => Promise<Result<SqlRow | undefined, SqlError>>;
  readonly all: (
    sql: string,
    params?: readonly SqlParam[],
  ) => Promise<Result<readonly SqlRow[], SqlError>>;
};

export type SqlAdapter = SqlExecutor & {
  readonly transaction: <A, E>(
    fn: (tx: SqlExecutor) => Promise<Result<A, E>>,
  ) => Promise<Result<A, E | SqlError>>;
  readonly journalMode: () => string;
  readonly close: () => void;
};

export const VAULT_SCHEMA_STATEMENTS: readonly string[] = [
  "PRAGMA journal_mode = WAL;",
  "PRAGMA synchronous = FULL;",
  "PRAGMA foreign_keys = ON;",
  `CREATE TABLE IF NOT EXISTS blobs (
    blob_id TEXT PRIMARY KEY NOT NULL CHECK(length(blob_id) = 64),
    status TEXT NOT NULL CHECK(status IN ('Verified', 'Referenced', 'Quarantined')),
    byte_length INTEGER NOT NULL CHECK(
      (status = 'Quarantined' AND byte_length >= 0) OR
      (status != 'Quarantined' AND byte_length > 0)
    ),
    relative_path TEXT NOT NULL,
    format TEXT NOT NULL DEFAULT 'ogg_opus_48k' CHECK(format = 'ogg_opus_48k'),
    created_at_ms INTEGER NOT NULL CHECK(created_at_ms >= 0)
  );`,
  `CREATE TABLE IF NOT EXISTS recordings (
    recording_id TEXT PRIMARY KEY NOT NULL CHECK(length(recording_id) > 0),
    title TEXT NOT NULL,
    source TEXT NOT NULL CHECK(source IN (
      'desktop_macos',
      'desktop_windows',
      'desktop_linux',
      'mobile_ios',
      'mobile_android',
      'plaud_note',
      'import'
    )),
    audio_inference_policy TEXT NOT NULL DEFAULT 'LocalOnly'
      CHECK(audio_inference_policy IN ('LocalOnly', 'CloudAllowed')),
    text_inference_policy TEXT NOT NULL DEFAULT 'LocalOnly'
      CHECK(text_inference_policy IN ('LocalOnly', 'CloudAllowed')),
    mcp_visibility TEXT NOT NULL DEFAULT 'LocalOnly'
      CHECK(mcp_visibility IN (
        'LocalOnly',
        'HubMcpOnly',
        'CloudMirrorEncrypted',
        'CloudMirrorPlaintext'
      )),
    policy_version INTEGER NOT NULL DEFAULT 1 CHECK(policy_version >= 1),
    duration_ms INTEGER NOT NULL CHECK(duration_ms >= 0),
    created_at_ms INTEGER NOT NULL CHECK(created_at_ms >= 0),
    updated_at_ms INTEGER NOT NULL CHECK(updated_at_ms >= created_at_ms)
  );`,
  `CREATE TABLE IF NOT EXISTS recording_tracks (
    recording_id TEXT NOT NULL REFERENCES recordings(recording_id) ON DELETE CASCADE,
    track_role TEXT NOT NULL CHECK(track_role IN ('local_mic', 'system_audio', 'plaud_mixed')),
    blob_id TEXT NOT NULL REFERENCES blobs(blob_id),
    waveform_peaks_json TEXT,
    PRIMARY KEY (recording_id, track_role)
  );`,
  `CREATE TRIGGER IF NOT EXISTS forbid_quarantined_track_insert
    BEFORE INSERT ON recording_tracks
    WHEN (SELECT status FROM blobs WHERE blob_id = NEW.blob_id) = 'Quarantined'
    BEGIN
      SELECT RAISE(ABORT, 'cannot attach quarantined blob');
    END;`,
  `CREATE TRIGGER IF NOT EXISTS forbid_quarantined_track_update
    BEFORE UPDATE OF blob_id ON recording_tracks
    WHEN (SELECT status FROM blobs WHERE blob_id = NEW.blob_id) = 'Quarantined'
    BEGIN
      SELECT RAISE(ABORT, 'cannot attach quarantined blob');
    END;`,
  `CREATE TRIGGER IF NOT EXISTS forbid_blob_id_mutation
    BEFORE UPDATE OF blob_id ON blobs
    WHEN NEW.blob_id IS NOT OLD.blob_id
    BEGIN
      SELECT RAISE(ABORT, 'blob_id is immutable');
    END;`,
  `CREATE TRIGGER IF NOT EXISTS forbid_quarantine_referenced_blob
    BEFORE UPDATE ON blobs
    WHEN NEW.status = 'Quarantined'
      AND EXISTS (
        SELECT 1 FROM recording_tracks
        WHERE blob_id = NEW.blob_id OR blob_id = OLD.blob_id
      )
    BEGIN
      SELECT RAISE(ABORT, 'cannot quarantine referenced blob');
    END;`,
  `CREATE TRIGGER IF NOT EXISTS forbid_quarantine_referenced_blob_insert
    BEFORE INSERT ON blobs
    WHEN NEW.status = 'Quarantined'
      AND EXISTS (SELECT 1 FROM recording_tracks WHERE blob_id = NEW.blob_id)
    BEGIN
      SELECT RAISE(ABORT, 'cannot quarantine referenced blob');
    END;`,
  `CREATE TRIGGER IF NOT EXISTS demote_unreferenced_blob_after_track_delete
    AFTER DELETE ON recording_tracks
    WHEN NOT EXISTS (SELECT 1 FROM recording_tracks WHERE blob_id = OLD.blob_id)
    BEGIN
      UPDATE blobs SET status = 'Verified' WHERE blob_id = OLD.blob_id AND status = 'Referenced';
    END;`,
  `CREATE TRIGGER IF NOT EXISTS demote_unreferenced_blob_after_track_update
    AFTER UPDATE OF blob_id ON recording_tracks
    WHEN OLD.blob_id IS NOT NEW.blob_id
      AND NOT EXISTS (SELECT 1 FROM recording_tracks WHERE blob_id = OLD.blob_id)
    BEGIN
      UPDATE blobs SET status = 'Verified' WHERE blob_id = OLD.blob_id AND status = 'Referenced';
    END;`,
  `CREATE TABLE IF NOT EXISTS blob_quarantine_events (
    event_id INTEGER PRIMARY KEY AUTOINCREMENT,
    expected_blob_id TEXT,
    actual_blob_id TEXT NOT NULL CHECK(length(actual_blob_id) = 64),
    quarantine_path TEXT NOT NULL,
    reason TEXT NOT NULL CHECK(reason IN ('digest-mismatch', 'corrupt-chunk', 'empty-payload')),
    byte_length INTEGER NOT NULL CHECK(byte_length >= 0),
    recorded_at_ms INTEGER NOT NULL CHECK(recorded_at_ms >= 0)
  );`,
  `CREATE TABLE IF NOT EXISTS transcript_segments (
    segment_id TEXT PRIMARY KEY NOT NULL CHECK(length(segment_id) > 0),
    recording_id TEXT NOT NULL REFERENCES recordings(recording_id) ON DELETE CASCADE,
    track_role TEXT NOT NULL CHECK(track_role IN ('local_mic', 'system_audio', 'plaud_mixed')),
    speaker_label TEXT,
    start_ms INTEGER NOT NULL CHECK(start_ms >= 0),
    end_ms INTEGER NOT NULL CHECK(end_ms >= start_ms),
    text TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1 CHECK(revision >= 1)
  );`,
  `CREATE INDEX IF NOT EXISTS idx_transcript_segments_recording
    ON transcript_segments(recording_id, start_ms);`,
  `CREATE VIRTUAL TABLE IF NOT EXISTS transcript_fts USING fts5(
    text,
    recording_id UNINDEXED,
    segment_id UNINDEXED,
    track_role UNINDEXED,
    start_ms UNINDEXED,
    end_ms UNINDEXED,
    content = 'transcript_segments',
    content_rowid = 'rowid',
    tokenize = 'porter unicode61'
  );`,
  `CREATE TRIGGER IF NOT EXISTS transcript_segments_ai
    AFTER INSERT ON transcript_segments
    BEGIN
      INSERT INTO transcript_fts(rowid, text, recording_id, segment_id, track_role, start_ms, end_ms)
      VALUES (NEW.rowid, NEW.text, NEW.recording_id, NEW.segment_id, NEW.track_role, NEW.start_ms, NEW.end_ms);
    END;`,
  `CREATE TRIGGER IF NOT EXISTS transcript_segments_ad
    AFTER DELETE ON transcript_segments
    BEGIN
      INSERT INTO transcript_fts(transcript_fts, rowid, text, recording_id, segment_id, track_role, start_ms, end_ms)
      VALUES ('delete', OLD.rowid, OLD.text, OLD.recording_id, OLD.segment_id, OLD.track_role, OLD.start_ms, OLD.end_ms);
    END;`,
  `CREATE TRIGGER IF NOT EXISTS transcript_segments_au
    AFTER UPDATE ON transcript_segments
    BEGIN
      INSERT INTO transcript_fts(transcript_fts, rowid, text, recording_id, segment_id, track_role, start_ms, end_ms)
      VALUES ('delete', OLD.rowid, OLD.text, OLD.recording_id, OLD.segment_id, OLD.track_role, OLD.start_ms, OLD.end_ms);
      INSERT INTO transcript_fts(rowid, text, recording_id, segment_id, track_role, start_ms, end_ms)
      VALUES (NEW.rowid, NEW.text, NEW.recording_id, NEW.segment_id, NEW.track_role, NEW.start_ms, NEW.end_ms);
    END;`,
  `CREATE TABLE IF NOT EXISTS devices (
    device_id TEXT PRIMARY KEY NOT NULL CHECK(length(device_id) = 36),
    label TEXT NOT NULL CHECK(length(label) > 0),
    public_key_hex TEXT NOT NULL UNIQUE CHECK(length(public_key_hex) = 64),
    status TEXT NOT NULL CHECK(status IN ('Paired', 'Revoked')),
    created_at_ms INTEGER NOT NULL CHECK(created_at_ms >= 0),
    revoked_at_ms INTEGER,
    revoked_reason TEXT,
    CHECK(
      (status = 'Paired' AND revoked_at_ms IS NULL AND revoked_reason IS NULL)
      OR
      (status = 'Revoked' AND revoked_at_ms IS NOT NULL AND revoked_reason IS NOT NULL)
    )
  );`,
];
