import {
  normalizePlaudOggBytes,
  parseCaptureTelemetryLine,
  recordingSourceForPlatform,
  verifyOggOpusBytes,
  type DesktopPlatform,
} from "../apps/desktop/src/capture/index";
import { parseCloudProviderId } from "../apps/desktop/src/credentials/index";
import {
  parseCredentialSetPayload,
  parsePlaudBootstrapPayload,
  parseStartCapturePayload,
} from "../apps/desktop/src/ipc-contract";
import { createSecureWebPreferences } from "../apps/desktop/src/ipc";
import {
  normalizeSafeArchivePath,
  parseScanOutput,
  plaudExportRecordingId,
  validatePlaudDeviceId,
} from "../apps/desktop/src/plaud/index";
import {
  parseCliArgs,
  parseOggOpusStream,
  parseOpusPacketSamples,
} from "../packages/cli/src/index";
import {
  parseSearchQuery,
  parseWireDoor,
  parseWireRecordingPolicy,
} from "../packages/contracts/src/index";
import {
  advanceHubEpoch,
  applySyncOps,
  authoritativeProviderLocality,
  canCloudWorkerReceive,
  canLocalHubMcpServe,
  canMirrorReceive,
  commitWithFencingToken,
  designateHub,
  emptySyncLogState,
  evaluateCloudWorkerEligibility,
  isOwnerLocalOnlyStage,
  materializeVaultState,
  mergeSyncLogStates,
  normalizeForQuoteMatch,
  parseRecordingSource,
  parseSyncOpJson,
  parseVaultArchive,
  parseWorkerId,
  recordingInference,
  recordingVisibility,
  serializeSyncOp,
  serializeVaultArchive,
  stageInferenceClass,
  transitionBlob,
  type InferenceStage,
  type JobStage,
  type QueueError,
  type QueueState,
  type RecordingPolicy,
  type RecordingSource,
  type Result,
  type SyncOp,
  type TranscriptSegment,
  type VaultArchive,
  type WorkerId,
  type WorkerLocality,
} from "../packages/core/src/index";
import {
  accentForInferencePolicy,
  accentForVisibility,
  describeVisibilityTier,
  resolvePalette,
  type VisibilityTierInfo,
} from "../packages/ui/src/index";
import {
  mergeDualTrackSegments,
  validateCloudEndpoint,
  validateLocalEndpoint,
  type EndpointValidationError,
} from "../packages/worker/src/index";
import { scanCore, scanWorkspaceBoundaries } from "../tooling/boundaries";
import {
  decodeRgbaPng,
  rasterizeAppIconPng,
  type DecodedPngInfo,
} from "../tooling/pack-desktop";

export type QueueStateObject = QueueState;
export type JobStageObject = JobStage;
export type InferenceStageObject = InferenceStage;
export type OwnerLocalOnlyFlag = boolean;
export type ProviderIdString = string;
export type OptionalWorkerLocality = WorkerLocality | undefined;
export type UnknownWorkerId = unknown;
export type WorkerIdResult = Result<WorkerId, QueueError>;
export type QuoteText = string;
export type TranscriptSegmentList = readonly TranscriptSegment[];
export type EndpointUrl = string;
export type EndpointValidationResult = Result<string, EndpointValidationError>;

export const syncOpRoundTrip = (op: SyncOp) =>
  parseSyncOpJson(serializeSyncOp(op));

export const vaultArchiveRoundTrip = (archive: VaultArchive) =>
  parseVaultArchive(serializeVaultArchive(archive));

export const advanceHubEpochTwice = (
  state: QueueStateObject,
): QueueStateObject => advanceHubEpoch(advanceHubEpoch(state));

export const normalizeForQuoteMatchTwice = (text: QuoteText): QuoteText =>
  normalizeForQuoteMatch(normalizeForQuoteMatch(text));

export const mergeDualTrackSegmentsTwice = (
  segments: TranscriptSegmentList,
): TranscriptSegmentList =>
  mergeDualTrackSegments(mergeDualTrackSegments(segments));

export const b05Arrows = {
  advanceHubEpoch: advanceHubEpoch satisfies (
    state: QueueStateObject,
  ) => QueueStateObject,
  stageInferenceClass: stageInferenceClass satisfies (
    stage: JobStageObject,
  ) => InferenceStageObject,
  isOwnerLocalOnlyStage: isOwnerLocalOnlyStage satisfies (
    stage: JobStageObject,
  ) => OwnerLocalOnlyFlag,
  authoritativeProviderLocality: authoritativeProviderLocality satisfies (
    providerId: ProviderIdString,
  ) => OptionalWorkerLocality,
  parseWorkerId: parseWorkerId satisfies (
    input: UnknownWorkerId,
  ) => WorkerIdResult,
  normalizeForQuoteMatch: normalizeForQuoteMatch satisfies (
    text: QuoteText,
  ) => QuoteText,
  mergeDualTrackSegments: mergeDualTrackSegments satisfies (
    segments: TranscriptSegmentList,
  ) => TranscriptSegmentList,
  validateLocalEndpoint: validateLocalEndpoint satisfies (
    rawUrl: EndpointUrl,
  ) => EndpointValidationResult,
  validateCloudEndpoint: validateCloudEndpoint satisfies (
    rawUrl: EndpointUrl,
  ) => EndpointValidationResult,
};

export const policyToVisibilityAccent = (policy: RecordingPolicy): string =>
  accentForVisibility(recordingVisibility(policy));

export const policyToVisibilityTier = (
  policy: RecordingPolicy,
): VisibilityTierInfo => describeVisibilityTier(recordingVisibility(policy));

export const platformToParsedRecordingSource = (
  platform: DesktopPlatform,
): RecordingSource | undefined =>
  parseRecordingSource(recordingSourceForPlatform(platform));

export const rasterizeAndDecodeAppIcon = (size: number): DecodedPngInfo =>
  decodeRgbaPng(rasterizeAppIconPng(size));

export const arrows = {
  scanCore,
  scanWorkspaceBoundaries,
  commitWithFencingToken,
  canCloudWorkerReceive,
  canLocalHubMcpServe,
  canMirrorReceive,
  evaluateCloudWorkerEligibility,
  recordingInference,
  recordingVisibility,
  transitionBlob,
  designateHub,
  emptySyncLogState,
  applySyncOps,
  mergeSyncLogStates,
  materializeVaultState,
  serializeSyncOp,
  parseSyncOpJson,
  serializeVaultArchive,
  parseVaultArchive,
  syncOpRoundTrip,
  vaultArchiveRoundTrip,
  ...b05Arrows,
  advanceHubEpochTwice,
  normalizeForQuoteMatchTwice,
  mergeDualTrackSegmentsTwice,
  accentForVisibility,
  describeVisibilityTier,
  accentForInferencePolicy,
  resolvePalette,
  parseWireRecordingPolicy,
  parseSearchQuery,
  parseWireDoor,
  parseCliArgs,
  parseOggOpusStream,
  parseOpusPacketSamples,
  policyToVisibilityAccent,
  policyToVisibilityTier,
  recordingSourceForPlatform,
  parseRecordingSource,
  parseCaptureTelemetryLine,
  verifyOggOpusBytes,
  normalizePlaudOggBytes,
  parseScanOutput,
  validatePlaudDeviceId,
  normalizeSafeArchivePath,
  plaudExportRecordingId,
  parseStartCapturePayload,
  parsePlaudBootstrapPayload,
  parseCredentialSetPayload,
  parseCloudProviderId,
  createSecureWebPreferences,
  rasterizeAppIconPng,
  decodeRgbaPng,
  platformToParsedRecordingSource,
  rasterizeAndDecodeAppIcon,
};
