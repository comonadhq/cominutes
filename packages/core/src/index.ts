export { err, ok, type Result } from "./result";
export {
  MAX_WAVEFORM_BUCKETS,
  blobRelativePath,
  computeWaveformPeaks,
  createBlobStore,
  decodeWaveformPeaks,
  parseBlobId,
  parseWaveformPeaks,
  quarantineRelativePath,
  serializeWaveformPeaks,
  transitionBlob,
  type BlobAbsent,
  type BlobComplete,
  type BlobFsAdapter,
  type BlobId,
  type BlobIdError,
  type BlobIoError,
  type BlobLifecycle,
  type BlobPartial,
  type BlobQuarantined,
  type BlobReferenced,
  type BlobStore,
  type BlobStoreDeps,
  type BlobStoreError,
  type BlobTransitionError,
  type BlobTransitionEvent,
  type BlobVerified,
  type CryptoHashAdapter,
  type ExclusiveBlobStore,
  type ExclusiveRestoreHandle,
  type PutBlobInput,
  type QuarantineReason,
  type WaveformError,
  type WaveformPeaks,
} from "./blobs/index";
export {
  DEFAULT_INFERENCE_POLICY,
  DEFAULT_MCP_VISIBILITY,
  DEFAULT_RECORDING_POLICY,
  InferencePolicySchema,
  MCP_VISIBILITIES,
  McpVisibilitySchema,
  RecordingPolicySchema,
  STAGE_INFERENCE_POLICIES,
  StageInferencePolicySchema,
  canCloudWorkerReceive,
  canLocalHubMcpServe,
  canMirrorReceive,
  canMirrorServePlaintext,
  canMode1McpServe,
  evaluateCloudWorkerEligibility,
  parseRecordingPolicy,
  recordingInference,
  recordingVisibility,
  type InferencePolicy,
  type InferenceStage,
  type McpVisibility,
  type PolicyParseError,
  type RecordingPolicy,
  type StageInferencePolicy,
} from "./policy/index";
export {
  createPairedDevice,
  deriveDeviceId,
  isDeviceAuthorized,
  parseDeviceId,
  parseEd25519PublicKeyHex,
  revokeDevice,
  type CreatePairedDeviceInput,
  type DeviceId,
  type DeviceRecord,
  type Ed25519PublicKeyHex,
  type IdentityError,
  type PairedDevice,
  type RevokedDevice,
} from "./identity/index";
export {
  buildFts5Query,
  normalizeSearchText,
  type SearchQueryError,
} from "./search/index";
export {
  RECORDING_SOURCES,
  TRACK_ROLES,
  VAULT_SCHEMA_STATEMENTS,
  createVaultRepository,
  parseRecordingSource,
  parseTrackRole,
  type AttachTrackInput,
  type BlobQuarantineEventRecord,
  type BlobRecord,
  type BlobStatus,
  type CreateRecordingInput,
  type RecordingRecord,
  type RecordingSource,
  type RecordingTrack,
  type RestoreTransactionError,
  type RestoreVaultSnapshotInput,
  type SqlAdapter,
  type SqlError,
  type SqlExecutor,
  type SqlParam,
  type SqlRow,
  type TrackRole,
  type TranscriptSearchHit,
  type TranscriptSegmentInput,
  type TranscriptSegmentRecord,
  type UpdateRecordingPolicyInput,
  type VaultRepository,
  type VaultRepositoryError,
  type VaultRepositoryOptions,
  type VaultRestoreContext,
  type VaultSnapshot,
} from "./db/index";
export {
  SYNC_OP_KINDS,
  SyncLogSemilattice,
  applySyncOp,
  applySyncOps,
  canonicalizeOpIdSet,
  canonicalizeSyncOpForJson,
  compareHlc,
  compareOpId,
  compareSyncOpOrder,
  createHlc,
  detectPendingCycles,
  emptySyncLogState,
  getCausalHeads,
  listAppliedOps,
  listPendingOps,
  listSyncOpConflicts,
  makeOpId,
  materializeVaultState,
  mergeSyncLogStates,
  observedTagOpIds,
  parseHlc,
  parseHlcStamp,
  parseOpId,
  parseSyncOp,
  parseSyncOpJson,
  receiveHlc,
  serializeHlc,
  serializeSyncOp,
  splitOpId,
  tickHlc,
  type AddTagOp,
  type ApplyOpOutcome,
  type ApplyOpResult,
  type AttachTrackOp,
  type CreateRecordingOp,
  type DeleteRecordingOp,
  type HlcError,
  type HlcStamp,
  type MaterializedRecording,
  type MaterializedTrack,
  type MaterializedVaultState,
  type OpError,
  type OpId,
  type OpIdParts,
  type Order,
  type RecordingTombstone,
  type RemoveTagOp,
  type SetRecordingPolicyOp,
  type SetRecordingTitleOp,
  type SyncLogState,
  type SyncOp,
  type SyncOpConflict,
  type SyncOpKind,
} from "./sync/index";
export {
  VAULT_ARCHIVE_FORMAT,
  VAULT_ARCHIVE_VERSION,
  decodeVaultArchive,
  exportVault,
  parseVaultArchive,
  restoreVault,
  restoreVaultFromJson,
  serializeVaultArchive,
  type BlobCleanupFailure,
  type ExportVaultDeps,
  type RestoreVaultDeps,
  type RestoreVaultReport,
  type VaultArchive,
  type VaultArchiveBlobEntry,
  type VaultArchiveError,
  type VaultArchiveManifest,
  type VaultArchivePayload,
} from "./export/index";

import type { Result } from "./result";

export type FencingCommit<A> = {
  readonly currentToken: number;
  readonly presentedToken: number;
  readonly payload: A;
};

export function commitWithFencingToken<A>(
  input: FencingCommit<A>,
): Result<A, "stale-token"> {
  if (input.presentedToken !== input.currentToken) {
    return { ok: false, error: "stale-token" };
  }
  return { ok: true, value: input.payload };
}

export type HubState = {
  readonly designatedHub: string | undefined;
};

export function emptyHubState(): HubState {
  return { designatedHub: undefined };
}

export function designateHub(
  state: HubState,
  deviceId: string,
): Result<HubState, "hub-already-designated"> {
  if (state.designatedHub !== undefined && state.designatedHub !== deviceId) {
    return { ok: false, error: "hub-already-designated" };
  }
  return { ok: true, value: { designatedHub: deviceId } };
}
