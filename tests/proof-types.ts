import type { WireSearchQuery } from "../packages/contracts/src/index";
import {
  normalizePlaudOggBytes,
  parseCaptureTelemetryLine,
  recordingSourceForPlatform,
  verifyOggOpusBytes,
  type DesktopPlatform,
} from "../apps/desktop/src/capture/index";
import { parseCloudProviderId } from "../apps/desktop/src/credentials/index";
import {
  parseDesktopProviderRoutingInput,
  type DesktopProviderRoutingInput,
  type DesktopRoutingValidationError,
} from "../apps/desktop/src/db/index";
import {
  parseCredentialSetPayload,
  parseDeleteRecordingPayload,
  parseGenerateMinutesPayload,
  parsePlaudBootstrapPayload,
  parseReadAudioBlobPayload,
  parseRecordingIdPayload,
  parseRenameSpeakerPayload,
  parseSaveScratchpadPayload,
  parseSearchRecordingsPayload,
  parseSetProviderRoutingPayload,
  parseSetRecordingPolicyPayload,
  parseStartCapturePayload,
  parseUpdateRecordingTitlePayload,
  type DeleteRecordingIpcPayload,
  type GenerateMinutesIpcPayload,
  type IpcValidationError,
  type ReadAudioBlobIpcPayload,
  type RecordingIdIpcPayload,
  type RenameSpeakerIpcPayload,
  type SaveScratchpadIpcPayload,
  type SetProviderRoutingIpcPayload,
  type SetRecordingPolicyIpcPayload,
  type UpdateRecordingTitleIpcPayload,
} from "../apps/desktop/src/ipc-contract";
import { createSecureWebPreferences } from "../apps/desktop/src/ipc";
import {
  buildMediaBlobUrl,
  parseMediaBlobUrl,
  type MediaProtocolError,
} from "../apps/desktop/src/media-protocol";
import {
  createMiniRecorderWindowOptions,
  resolveTrayIconFileName,
  type MiniRecorderWindowOptions,
  type TrayIconVariant,
} from "../apps/desktop/src/tray";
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
  type BlobId,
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

export type { BlobId, MiniRecorderWindowOptions, TrayIconVariant };

export type MediaBlobUrlString = string;

export type MediaBlobIdResult = Result<BlobId, MediaProtocolError>;

export type UnknownIpcInput = unknown;

export type RecordingIdPayloadResult = Result<
  RecordingIdIpcPayload,
  IpcValidationError
>;

export type SearchQueryPayloadResult = Result<
  WireSearchQuery,
  IpcValidationError
>;

export type UpdateTitlePayloadResult = Result<
  UpdateRecordingTitleIpcPayload,
  IpcValidationError
>;

export type SaveScratchpadPayloadResult = Result<
  SaveScratchpadIpcPayload,
  IpcValidationError
>;

export type SetPolicyPayloadResult = Result<
  SetRecordingPolicyIpcPayload,
  IpcValidationError
>;

export type DeleteRecordingPayloadResult = Result<
  DeleteRecordingIpcPayload,
  IpcValidationError
>;

export type RenameSpeakerPayloadResult = Result<
  RenameSpeakerIpcPayload,
  IpcValidationError
>;

export type ReadAudioBlobPayloadResult = Result<
  ReadAudioBlobIpcPayload,
  IpcValidationError
>;

export type ProviderRoutingResult = Result<
  DesktopProviderRoutingInput,
  DesktopRoutingValidationError
>;

export type ProviderRoutingIpcResult = Result<
  SetProviderRoutingIpcPayload,
  IpcValidationError
>;

export type GenerateMinutesPayloadResult = Result<
  GenerateMinutesIpcPayload,
  IpcValidationError
>;

export type TrayIconFileName = string;

export type PreloadPath = string;

export const b04S2ArrowWitnesses = {
  buildMediaBlobUrl: buildMediaBlobUrl satisfies (
    blobId: BlobId,
  ) => MediaBlobUrlString,
  parseMediaBlobUrl: parseMediaBlobUrl satisfies (
    rawUrl: MediaBlobUrlString,
  ) => MediaBlobIdResult,
  parseRecordingIdPayload: parseRecordingIdPayload satisfies (
    input: UnknownIpcInput,
  ) => RecordingIdPayloadResult,
  parseSearchRecordingsPayload: parseSearchRecordingsPayload satisfies (
    input: UnknownIpcInput,
  ) => SearchQueryPayloadResult,
  parseUpdateRecordingTitlePayload: parseUpdateRecordingTitlePayload satisfies (
    input: UnknownIpcInput,
  ) => UpdateTitlePayloadResult,
  parseSaveScratchpadPayload: parseSaveScratchpadPayload satisfies (
    input: UnknownIpcInput,
  ) => SaveScratchpadPayloadResult,
  parseSetRecordingPolicyPayload: parseSetRecordingPolicyPayload satisfies (
    input: UnknownIpcInput,
  ) => SetPolicyPayloadResult,
  parseDeleteRecordingPayload: parseDeleteRecordingPayload satisfies (
    input: UnknownIpcInput,
  ) => DeleteRecordingPayloadResult,
  parseRenameSpeakerPayload: parseRenameSpeakerPayload satisfies (
    input: UnknownIpcInput,
  ) => RenameSpeakerPayloadResult,
  parseReadAudioBlobPayload: parseReadAudioBlobPayload satisfies (
    input: UnknownIpcInput,
  ) => ReadAudioBlobPayloadResult,
  parseDesktopProviderRoutingInput: parseDesktopProviderRoutingInput satisfies (
    input: UnknownIpcInput,
  ) => ProviderRoutingResult,
  parseSetProviderRoutingPayload: parseSetProviderRoutingPayload satisfies (
    input: UnknownIpcInput,
  ) => ProviderRoutingIpcResult,
  parseGenerateMinutesPayload: parseGenerateMinutesPayload satisfies (
    input: UnknownIpcInput,
  ) => GenerateMinutesPayloadResult,
  resolveTrayIconFileName: resolveTrayIconFileName satisfies (
    variant: TrayIconVariant,
  ) => TrayIconFileName,
  createMiniRecorderWindowOptions: createMiniRecorderWindowOptions satisfies (
    preloadPath: PreloadPath,
  ) => MiniRecorderWindowOptions,
};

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

export const mediaBlobUrlRoundTrip = (blobId: BlobId): MediaBlobIdResult =>
  parseMediaBlobUrl(buildMediaBlobUrl(blobId));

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
  buildMediaBlobUrl,
  parseMediaBlobUrl,
  mediaBlobUrlRoundTrip,
  parseRecordingIdPayload,
  parseSearchRecordingsPayload,
  parseUpdateRecordingTitlePayload,
  parseSaveScratchpadPayload,
  parseSetRecordingPolicyPayload,
  parseDeleteRecordingPayload,
  parseRenameSpeakerPayload,
  parseReadAudioBlobPayload,
  parseDesktopProviderRoutingInput,
  parseSetProviderRoutingPayload,
  parseGenerateMinutesPayload,
  resolveTrayIconFileName,
  createMiniRecorderWindowOptions,
  b04S2ArrowWitnesses,
};
