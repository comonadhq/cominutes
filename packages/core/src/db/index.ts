export {
  VAULT_SCHEMA_STATEMENTS,
  type SqlAdapter,
  type SqlError,
  type SqlExecutor,
  type SqlParam,
  type SqlRow,
} from "./schema";
export {
  createVaultRepository,
  type AttachTrackInput,
  type CreateRecordingInput,
  type RecordingRecord,
  type RecordingSource,
  type RecordingTrack,
  type TrackRole,
  type TranscriptSearchHit,
  type TranscriptSegmentInput,
  type UpdateRecordingPolicyInput,
  type VaultRepository,
  type VaultRepositoryError,
  type VaultRepositoryOptions,
} from "./repository";
