import type { Result } from "../result";

export const TRACK_ROLES = [
  "local_mic",
  "system_audio",
  "plaud_mixed",
] as const;

export type TrackRole = (typeof TRACK_ROLES)[number];

export const RECORDING_SOURCES = [
  "desktop_macos",
  "desktop_windows",
  "desktop_linux",
  "mobile_ios",
  "mobile_android",
  "plaud_note",
  "import",
] as const;

export type RecordingSource = (typeof RECORDING_SOURCES)[number];

export function parseTrackRole(value: unknown): TrackRole | undefined {
  switch (value) {
    case "local_mic":
    case "system_audio":
    case "plaud_mixed":
      return value;
    default:
      return undefined;
  }
}

export function parseRecordingSource(
  value: unknown,
): RecordingSource | undefined {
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
  readonly lockScopeKey?: string;
  readonly transaction: <A, E>(
    fn: (tx: SqlExecutor) => Promise<Result<A, E>>,
  ) => Promise<Result<A, E | SqlError>>;
  readonly journalMode: () => string;
  readonly close: () => void;
};

export const VAULT_SCHEMA_STATEMENTS: readonly string[] = [
  "PRAGMA busy_timeout = 5000;",
  "PRAGMA journal_mode = WAL;",
  "PRAGMA synchronous = FULL;",
  "PRAGMA foreign_keys = ON;",
  `CREATE TABLE IF NOT EXISTS blobs (
    blob_id TEXT PRIMARY KEY NOT NULL CHECK(length(blob_id) = 64),
    status TEXT NOT NULL CHECK(status IN ('Verified', 'Referenced', 'Quarantined')),
    byte_length INTEGER NOT NULL CHECK(
      typeof(byte_length) = 'integer' AND byte_length <= 9007199254740991 AND (
        (status = 'Quarantined' AND byte_length >= 0) OR
        (status != 'Quarantined' AND byte_length > 0)
      )
    ),
    relative_path TEXT NOT NULL,
    format TEXT NOT NULL DEFAULT 'ogg_opus_48k' CHECK(format = 'ogg_opus_48k'),
    created_at_ms INTEGER NOT NULL CHECK(typeof(created_at_ms) = 'integer' AND created_at_ms >= 0 AND created_at_ms <= 9007199254740991)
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
    policy_version INTEGER NOT NULL DEFAULT 1 CHECK(typeof(policy_version) = 'integer' AND policy_version >= 1 AND policy_version <= 9007199254740991),
    duration_ms INTEGER NOT NULL CHECK(typeof(duration_ms) = 'integer' AND duration_ms >= 0 AND duration_ms <= 9007199254740991),
    created_at_ms INTEGER NOT NULL CHECK(typeof(created_at_ms) = 'integer' AND created_at_ms >= 0 AND created_at_ms <= 9007199254740991),
    updated_at_ms INTEGER NOT NULL CHECK(typeof(updated_at_ms) = 'integer' AND updated_at_ms >= created_at_ms AND updated_at_ms <= 9007199254740991)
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
    expected_blob_id TEXT CHECK(expected_blob_id IS NULL OR (typeof(expected_blob_id) = 'text' AND length(expected_blob_id) = 64)),
    actual_blob_id TEXT NOT NULL CHECK(typeof(actual_blob_id) = 'text' AND length(actual_blob_id) = 64),
    quarantine_path TEXT NOT NULL CHECK(typeof(quarantine_path) = 'text' AND length(quarantine_path) > 0),
    reason TEXT NOT NULL CHECK(reason IN ('digest-mismatch', 'corrupt-chunk', 'empty-payload')),
    byte_length INTEGER NOT NULL CHECK(typeof(byte_length) = 'integer' AND byte_length >= 0 AND byte_length <= 9007199254740991),
    recorded_at_ms INTEGER NOT NULL CHECK(typeof(recorded_at_ms) = 'integer' AND recorded_at_ms >= 0 AND recorded_at_ms <= 9007199254740991)
  );`,
  `CREATE TABLE IF NOT EXISTS transcript_segments (
    segment_id TEXT PRIMARY KEY NOT NULL CHECK(length(segment_id) > 0),
    recording_id TEXT NOT NULL REFERENCES recordings(recording_id) ON DELETE CASCADE,
    track_role TEXT NOT NULL CHECK(track_role IN ('local_mic', 'system_audio', 'plaud_mixed')),
    speaker_label TEXT,
    start_ms INTEGER NOT NULL CHECK(typeof(start_ms) = 'integer' AND start_ms >= 0 AND start_ms <= 9007199254740991),
    end_ms INTEGER NOT NULL CHECK(typeof(end_ms) = 'integer' AND end_ms >= start_ms AND end_ms <= 9007199254740991),
    text TEXT NOT NULL,
    revision INTEGER NOT NULL DEFAULT 1 CHECK(typeof(revision) = 'integer' AND revision >= 1 AND revision <= 9007199254740991)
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
    created_at_ms INTEGER NOT NULL CHECK(typeof(created_at_ms) = 'integer' AND created_at_ms >= 0 AND created_at_ms <= 9007199254740991),
    revoked_at_ms INTEGER,
    revoked_reason TEXT,
    CHECK(
      (status = 'Paired' AND revoked_at_ms IS NULL AND revoked_reason IS NULL)
      OR
      (status = 'Revoked' AND typeof(revoked_at_ms) = 'integer' AND revoked_at_ms >= 0 AND revoked_at_ms <= 9007199254740991 AND revoked_reason IS NOT NULL)
    )
  );`,
  `CREATE TABLE IF NOT EXISTS sync_ops (
    device_id TEXT NOT NULL CHECK(typeof(device_id) = 'text' AND length(device_id) = 36),
    seq INTEGER NOT NULL CHECK(typeof(seq) = 'integer' AND seq >= 1 AND seq <= 9007199254740991),
    op_id TEXT NOT NULL UNIQUE CHECK(typeof(op_id) = 'text' AND op_id = device_id || ':' || seq),
    hlc_wall_ms INTEGER NOT NULL CHECK(typeof(hlc_wall_ms) = 'integer' AND hlc_wall_ms >= 0 AND hlc_wall_ms <= 9007199254740991),
    hlc_counter INTEGER NOT NULL CHECK(typeof(hlc_counter) = 'integer' AND hlc_counter >= 0 AND hlc_counter <= 9007199254740991),
    hlc_device_id TEXT NOT NULL CHECK(typeof(hlc_device_id) = 'text' AND hlc_device_id = device_id),
    kind TEXT NOT NULL CHECK(kind IN (
      'CreateRecording',
      'SetRecordingTitle',
      'SetRecordingPolicy',
      'AddTag',
      'RemoveTag',
      'AttachTrack',
      'DeleteRecording'
    )),
    recording_id TEXT NOT NULL CHECK(typeof(recording_id) = 'text' AND length(recording_id) > 0),
    deps_json TEXT NOT NULL CHECK(typeof(deps_json) = 'text'),
    op_json TEXT NOT NULL CHECK(typeof(op_json) = 'text'),
    PRIMARY KEY (device_id, seq)
  );`,
  `CREATE INDEX IF NOT EXISTS idx_sync_ops_hlc
    ON sync_ops(hlc_wall_ms, hlc_counter, hlc_device_id, device_id, seq);`,
  `CREATE TABLE IF NOT EXISTS vault_local_identity (
    singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
    actor_device_id TEXT NOT NULL CHECK(typeof(actor_device_id) = 'text' AND length(actor_device_id) = 36)
  );`,
];
