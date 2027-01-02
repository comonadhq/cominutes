export { err, ok, type Result } from "./result";
export {
  MAX_WAVEFORM_BUCKETS,
  blobRelativePath,
  computeWaveformPeaks,
  createBlobStore,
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
  VAULT_SCHEMA_STATEMENTS,
  createVaultRepository,
  type AttachTrackInput,
  type CreateRecordingInput,
  type RecordingRecord,
  type RecordingSource,
  type RecordingTrack,
  type SqlAdapter,
  type SqlError,
  type SqlExecutor,
  type SqlParam,
  type SqlRow,
  type TrackRole,
  type TranscriptSearchHit,
  type TranscriptSegmentInput,
  type UpdateRecordingPolicyInput,
  type VaultRepository,
  type VaultRepositoryError,
  type VaultRepositoryOptions,
} from "./db/index";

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
