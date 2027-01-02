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
  type DeviceId,
  type PairedDevice,
  type QueueCoordinatorError,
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
  authenticateRequest,
  createVaultHub,
  decodePairingQrPayload,
  encodePairingQrPayload,
  signPairingProof,
  signRequestEnvelope,
  transitionHubState,
  type AuthError,
  type AuthenticateRequestInput,
  type AuthenticatedRequest,
  type CompletePairingRequest,
  type Ed25519CryptoAdapter,
  type HubActiveState,
  type HubDrainResult,
  type HubLifecycleEvent,
  type HubLifecycleState,
  type HubTransitionError,
  type PairingProtocolError,
  type PairingQrError,
  type PairingQrPayload,
  type RevokePeerResult,
  type SignPairingProofInput,
  type SignRequestEnvelopeInput,
  type SignedRequestEnvelope,
  type VaultHub,
  type VaultHubDrainError,
  type VaultHubOptions,
  type VaultHubPairingError,
  type VaultHubRevokeError,
  type VaultHubStartError,
} from "../packages/hub/src/index";
import {
  parseHubdArgs,
  runHubDaemonCli,
  type HubDaemonCliDeps,
  type HubdArgsError,
  type HubdCliAction,
} from "../packages/hub/src/daemon/hubd";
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

export type { PairingQrPayload };
export type PairingQrText = string;
export type PairingQrResult = Result<PairingQrPayload, PairingQrError>;

export const pairingQrRoundTrip = (
  payload: PairingQrPayload,
): PairingQrResult => decodePairingQrPayload(encodePairingQrPayload(payload));

export const b03S1ArrowWitnesses = {
  transitionHubState: transitionHubState satisfies (
    state: HubLifecycleState,
    event: HubLifecycleEvent,
  ) => Result<HubLifecycleState, HubTransitionError>,
  createVaultHub: createVaultHub satisfies (
    options: VaultHubOptions,
  ) => VaultHub,
  start: (hub: VaultHub): Promise<Result<HubActiveState, VaultHubStartError>> =>
    hub.start(),
  drain: (
    hub: VaultHub,
    reason: string,
    timeoutMs: number,
  ): Promise<Result<HubDrainResult, VaultHubDrainError>> =>
    hub.drain(reason, timeoutMs),
  signRequestEnvelope: signRequestEnvelope satisfies (
    input: SignRequestEnvelopeInput,
    crypto: Ed25519CryptoAdapter,
  ) => Promise<Result<SignedRequestEnvelope, AuthError>>,
  authenticateRequest: authenticateRequest satisfies (
    input: AuthenticateRequestInput,
  ) => Promise<Result<AuthenticatedRequest, AuthError>>,
  revokePeer: (
    hub: VaultHub,
    deviceId: DeviceId,
    reason: string,
  ): Promise<Result<RevokePeerResult, VaultHubRevokeError>> =>
    hub.revokePeer(deviceId, reason),
  encodePairingQrPayload: encodePairingQrPayload satisfies (
    payload: PairingQrPayload,
  ) => PairingQrText,
  decodePairingQrPayload: decodePairingQrPayload satisfies (
    text: PairingQrText,
  ) => PairingQrResult,
  signPairingProof: signPairingProof satisfies (
    input: SignPairingProofInput,
    crypto: Ed25519CryptoAdapter,
  ) => Result<CompletePairingRequest, PairingProtocolError>,
  completePairing: (
    hub: VaultHub,
    request: CompletePairingRequest,
  ): Promise<Result<PairedDevice, VaultHubPairingError>> =>
    hub.completePairing(request),
  assertLeaseAuthorized: (
    hub: VaultHub,
    jobId: string,
    workerId: WorkerId,
    epoch: number,
    fencingToken: number,
    nowMs: number,
  ): Promise<Result<void, QueueCoordinatorError>> =>
    hub
      .getQueue()
      .assertLeaseAuthorized(jobId, workerId, epoch, fencingToken, nowMs),
  getJobInputModelId: (
    hub: VaultHub,
    jobId: string,
  ): Promise<Result<string | undefined, QueueCoordinatorError>> =>
    hub.getQueue().getJobInputModelId(jobId),
  parseHubdArgs: parseHubdArgs satisfies (
    argv: readonly string[],
  ) => Result<HubdCliAction, HubdArgsError>,
  runHubDaemonCli: runHubDaemonCli satisfies (
    argv: readonly string[],
    deps?: HubDaemonCliDeps,
  ) => Promise<number>,
};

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
  ...b03S1ArrowWitnesses,
  pairingQrRoundTrip,
};

import {
  computeToolCallPayloadDigest,
  evaluateCloudAssistantDispatch,
  evaluateExternalMcpTaint,
  redactErrorMessage,
  redactSecrets,
  stepToolCall,
  type CloudAssistantDispatchDecision,
  type CloudAssistantDispatchInput,
  type ExternalMcpTaintAssessment,
  type ExternalMcpTaintInput,
  type PayloadDigest,
  type PayloadDigestError,
  type ToolCallDigestInput,
  type ToolCallError,
  type ToolCallEvent,
  type ToolCallState,
} from "../packages/core/src/assistant/index";
import {
  createAuthorizationRequest,
  createExternalMcpGateway,
  createSqliteAuditLogRepository,
  type AuthorizationRequestResult,
  type CreateAuthorizationRequestInput,
  type ExternalMcpGateway,
  type ExternalMcpGatewayOptions,
  type OAuthClientError,
  type SqliteAuditLogRepository,
} from "../packages/mcp/src/index";
import type { SqlAdapter } from "../packages/core/src/db/schema";

export type AuditText = string;

export const b10S1ArrowWitnesses = {
  redactSecrets: redactSecrets satisfies (text: AuditText) => AuditText,
  redactErrorMessage: redactErrorMessage satisfies (
    text: AuditText,
  ) => AuditText,
  redactAuditError: (text: AuditText): AuditText =>
    redactErrorMessage(redactSecrets(text)),
  computeToolCallPayloadDigest: computeToolCallPayloadDigest satisfies (
    input: ToolCallDigestInput,
  ) => Result<PayloadDigest, PayloadDigestError>,
  stepToolCall: stepToolCall satisfies (
    state: ToolCallState,
    event: ToolCallEvent,
  ) => Result<ToolCallState, ToolCallError>,
  evaluateExternalMcpTaint: evaluateExternalMcpTaint satisfies (
    input: ExternalMcpTaintInput,
  ) => ExternalMcpTaintAssessment,
  evaluateCloudAssistantDispatch: evaluateCloudAssistantDispatch satisfies (
    input: CloudAssistantDispatchInput,
  ) => CloudAssistantDispatchDecision,
  createAuthorizationRequest: createAuthorizationRequest satisfies (
    input: CreateAuthorizationRequestInput,
  ) => Result<AuthorizationRequestResult, OAuthClientError>,
  createExternalMcpGateway: createExternalMcpGateway satisfies (
    options: ExternalMcpGatewayOptions,
  ) => ExternalMcpGateway,
  createSqliteAuditLogRepository: createSqliteAuditLogRepository satisfies (
    sql: SqlAdapter,
  ) => SqliteAuditLogRepository,
};

import {
  applyVoiceprintOp,
  createPeopleDirectoryRepository,
  matchVoiceprintCluster,
  mergeVoiceprintStates,
  normalizeAlias,
  toCloudSafePersonPayload,
  toMirrorSafePayload,
  type CloudSafePersonPayload,
  type MirrorSafePayload,
  type PeopleDirectoryRepository,
  type VoiceprintClusterInput,
  type VoiceprintClusterMatch,
  type VoiceprintReplicaState,
  type VoiceprintSyncOp,
} from "../packages/core/src/index";

export type AliasText = string;

export const b07S1ArrowWitnesses = {
  normalizeAlias: normalizeAlias satisfies (text: AliasText) => AliasText,
  normalizeAliasTwice: (text: AliasText): AliasText =>
    normalizeAlias(normalizeAlias(text)),
  createPeopleDirectoryRepository: createPeopleDirectoryRepository satisfies (
    sql: SqlAdapter,
  ) => PeopleDirectoryRepository,
  matchVoiceprintCluster: matchVoiceprintCluster satisfies (
    input: VoiceprintClusterInput,
  ) => VoiceprintClusterMatch,
  applyVoiceprintOp: applyVoiceprintOp satisfies (
    state: VoiceprintReplicaState,
    op: VoiceprintSyncOp,
  ) => VoiceprintReplicaState,
  mergeVoiceprintStates: mergeVoiceprintStates satisfies (
    left: VoiceprintReplicaState,
    right: VoiceprintReplicaState,
  ) => VoiceprintReplicaState,
  toCloudSafePersonPayload: toCloudSafePersonPayload satisfies (
    input: unknown,
  ) => Result<CloudSafePersonPayload, { readonly kind: "unsafe-cloud-person" }>,
  toMirrorSafePayload: toMirrorSafePayload satisfies (
    input: unknown,
  ) => Result<MirrorSafePayload, { readonly kind: "unsafe-mirror-payload" }>,
};

type LocalVoiceprintField =
  | "voiceprint"
  | "VOICEPRINTS"
  | "voiceprintTombstone"
  | "embedding"
  | "speakerEmbedding"
  | "voiceprint_embeddings"
  | "vector"
  | "vectorJson"
  | "VECTOR_JSON";

type AssertNoVoiceprintValue<T extends never> = T;
export type I4_2Cloud = AssertNoVoiceprintValue<
  Exclude<CloudSafePersonPayload[LocalVoiceprintField], undefined>
>;
export type I4_2Mirror = AssertNoVoiceprintValue<
  Exclude<MirrorSafePayload[LocalVoiceprintField], undefined>
>;
type NestedVoiceprint = { rows: readonly { voiceprint: number[] }[] };
export type I4_2Nested = AssertNoVoiceprintValue<
  NestedVoiceprint extends
    CloudSafePersonPayload[string] | MirrorSafePayload[string]
    ? NestedVoiceprint
    : never
>;

import type { ColorMode } from "../packages/ui/src/tokens";
import { mobileTheme, type MobileTheme } from "../apps/mobile/src/theme";
import { waveformBars } from "../apps/mobile/src/screens/view-models";
import {
  MobileHubPairingStateMachine,
  type MobileHubPairingState,
} from "../apps/mobile/src/pairing";
import { inspectOpus } from "../apps/mobile/src/recording/opus";
import { sessionMeta } from "../apps/mobile/src/recording/state-machine";
import type {
  CaptureResult,
  MobileRecoveredRecording,
  MobileSessionMeta,
} from "../apps/mobile/src/recording/types";

export type MobileLevels = readonly number[];

export const b06S1ArrowWitnesses = {
  waveformBars: waveformBars satisfies (levels: MobileLevels) => MobileLevels,
  waveformBarsTwice: (levels: MobileLevels): MobileLevels =>
    waveformBars(waveformBars(levels)),
  mobileTheme: mobileTheme satisfies (mode: ColorMode) => MobileTheme,
  inspectOpus: inspectOpus satisfies (
    bytes: Uint8Array,
  ) =>
    | { serial: number; durationMs: number }
    | "invalid-head"
    | "invalid-packet"
    | undefined,
  pairing: MobileHubPairingStateMachine satisfies (
    state: MobileHubPairingState,
    event: Parameters<typeof MobileHubPairingStateMachine>[1],
  ) => MobileHubPairingState,
  sessionMeta: sessionMeta satisfies (
    sessionId: string,
    flushIntervalMs: number,
  ) => CaptureResult<MobileSessionMeta>,
};

type LocalCapture<
  T extends {
    visibility: "LocalOnly";
    inferencePolicy: "LocalOnly";
    codec: "ogg-opus";
    sampleRate: 48000;
  },
> = T;
export type I4_3Recovery = LocalCapture<MobileRecoveredRecording>;

import {
  formatMomentsForMinutesContext,
  interleaveTranscriptAndMoments,
  type RecordingMoment,
} from "../packages/core/src/index";
import {
  momentImageId,
  validPng,
} from "../apps/desktop/src/capture/screen-snapshot";
import { momentImageUrl } from "../apps/desktop/src/shared-constants";
import type { MomentInputs } from "../apps/desktop/src/live-moments";
export type { MissingStrokes, MissingOffset } from "./b04-s3.test-d";

export type MomentPng = Uint8Array;
export type MomentImageId = string;
export type MomentImageUrl = string;
export type MomentAnnotation = MomentInputs["saveAnnotatedScreenshot"];
export type AnnotatedMoment = Extract<
  RecordingMoment,
  { kind: "annotated_screenshot" }
>;

export const b04S3ArrowWitnesses = {
  momentImageId: momentImageId satisfies (png: MomentPng) => MomentImageId,
  momentImageUrl: momentImageUrl satisfies (
    id: MomentImageId,
  ) => MomentImageUrl,
  imageAddress: (png: MomentPng): MomentImageUrl =>
    momentImageUrl(momentImageId(png)),
  validPng: validPng satisfies (
    png: MomentPng,
    width: number,
    height: number,
  ) => boolean,
  formatMomentsForMinutesContext: formatMomentsForMinutesContext satisfies (
    moments: readonly RecordingMoment[],
  ) => string,
  timeline: (moments: readonly RecordingMoment[]) =>
    interleaveTranscriptAndMoments([], moments),
};
