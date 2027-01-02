import type { LiveApi, LiveChannels } from "./moment-contract";
import type { RecordingMoment } from "@cominutes/core";
import {
  parseSearchQuery,
  parseWireRecordingPolicy,
  type WireRecordingPolicy,
  type WireSearchQuery,
} from "@cominutes/contracts";
import {
  parseBlobId,
  parseTrackRole,
  type BlobId,
  type MinutesArtefact,
  type RecordingPolicy,
  type RecordingRecord,
  type RecordingSource,
  type Result,
  type TrackRole,
  type TranscriptSearchHit,
  type TranscriptSegmentRecord,
  type WaveformPeaks,
  type WordTiming,
} from "@cominutes/core";
import type {
  CaptureBackendMode,
  CaptureLifecycleState,
  CaptureRecoverySummary,
  CaptureSupervisorError,
  CaptureTelemetryEvent,
  SealedCaptureOutcome,
  StartupRecoveryState,
} from "./capture/types";
import type {
  CloudProviderId,
  CredentialStoreError,
  CredentialSummary,
} from "./credentials/store";
import {
  parseDesktopProviderRoutingInput,
  type DesktopProviderRouting,
  type DesktopProviderRoutingInput,
  type DesktopScratchpad,
  type PersistedPlaudSummary,
} from "./db/desktop-store";
import { isAudioProviderId, isTextProviderId } from "./shared-constants";
import type {
  PlaudExportError,
  PlaudExportImportOptions,
  PlaudExportImportOutcome,
} from "./plaud/export-importer";
import type {
  PlaudBridgeError,
  PlaudDeviceRecording,
  PlaudDeviceStatus,
  PlaudImportFileOutcome,
  PlaudProbeResult,
  PlaudProtocolOverride,
  PlaudScanResult,
  PlaudSyncAllOutcome,
  PlaudSyncRecordingOutcome,
} from "./plaud/types";
import type {
  DesktopProviderInfo,
  DesktopQueueStatus,
  DesktopWorkerEngineError,
  GenerateMinutesOutcome,
  GenerateMinutesRequest,
} from "./worker-engine";

function ok<A>(value: A): Result<A, never> {
  return { ok: true, value };
}

function err<E>(error: E): Result<never, E> {
  return { ok: false, error };
}

export const IPC_CHANNELS = {
  momentAdded: "cominutes:live:moment_added",
  captureScreenshot: "cominutes:live:captureScreenshot",
  captureScreenForDraw: "cominutes:live:captureScreenForDraw",
  saveAnnotatedScreenshot: "cominutes:live:saveAnnotatedScreenshot",
  addQuickNote: "cominutes:live:addQuickNote",
  addBookmark: "cominutes:live:addBookmark",
  addActionMarker: "cominutes:live:addActionMarker",
  listMoments: "cominutes:live:listMoments",
  deleteMoment: "cominutes:live:deleteMoment",
  copyMomentImage: "cominutes:live:copyMomentImage",
  setHudContentProtection: "cominutes:live:setHudContentProtection",
  resizeHud: "cominutes:live:resizeHud",
  openDrawOverlay: "cominutes:live:openDrawOverlay",
  closeDrawOverlay: "cominutes:live:closeDrawOverlay",

  beforeQuitFlushReady: "cominutes:lifecycle:before-quit-flush-ready",
  beforeQuitFlushUnready: "cominutes:lifecycle:before-quit-flush-unready",
  beforeQuitFlushRequest: "cominutes:lifecycle:before-quit-flush-request",
  beforeQuitFlushAck: "cominutes:lifecycle:before-quit-flush-ack",
  captureGetState: "cominutes:capture:get-state",
  captureGetStartupRecovery: "cominutes:capture:get-startup-recovery",
  captureStart: "cominutes:capture:start",
  captureStop: "cominutes:capture:stop",
  captureRecover: "cominutes:capture:recover",
  captureTelemetry: "cominutes:capture:telemetry",
  recordingsList: "cominutes:recordings:list",
  recordingsGet: "cominutes:recordings:get",
  recordingsSearch: "cominutes:recordings:search",
  recordingsUpdateTitle: "cominutes:recordings:update-title",
  recordingsSaveScratchpad: "cominutes:recordings:save-scratchpad",
  recordingsSetPolicy: "cominutes:recordings:set-policy",
  recordingsDelete: "cominutes:recordings:delete",
  recordingsRenameSpeaker: "cominutes:recordings:rename-speaker",
  recordingsReadAudioBlob: "cominutes:recordings:read-audio-blob",
  providersList: "cominutes:providers:list",
  providersGetRouting: "cominutes:providers:get-routing",
  providersSetRouting: "cominutes:providers:set-routing",
  minutesGenerate: "cominutes:minutes:generate",
  queueStatus: "cominutes:queue:status",
  plaudScan: "cominutes:plaud:scan",
  plaudProbe: "cominutes:plaud:probe",
  plaudBootstrapKeys: "cominutes:plaud:bootstrap-keys",
  plaudPair: "cominutes:plaud:pair",
  plaudStatus: "cominutes:plaud:status",
  plaudList: "cominutes:plaud:list",
  plaudSync: "cominutes:plaud:sync",
  plaudSyncAll: "cominutes:plaud:sync-all",
  plaudDelete: "cominutes:plaud:delete",
  plaudImportFile: "cominutes:plaud:import-file",
  plaudImportExport: "cominutes:plaud:import-export",
  plaudPickExportSource: "cominutes:plaud:pick-export-source",
  credentialsListStatuses: "cominutes:credentials:list-statuses",
  credentialsSet: "cominutes:credentials:set",
  credentialsClear: "cominutes:credentials:clear",
  windowOpenWorkspace: "cominutes:window:open-workspace",
} as const;

export type IpcChannelName = (typeof IPC_CHANNELS)[keyof typeof IPC_CHANNELS];

export type IpcValidationError = {
  readonly kind: "ipc-invalid-input";
  readonly field: string;
  readonly message: string;
};

export type DesktopWorkspaceError =
  | { readonly kind: "not-found"; readonly entity: string; readonly id: string }
  | { readonly kind: "delete-not-confirmed"; readonly message: string }
  | { readonly kind: "quarantined-blob"; readonly blobId: BlobId }
  | { readonly kind: "invalid-range"; readonly message: string }
  | { readonly kind: "unavailable"; readonly message: string }
  | { readonly kind: "storage-error"; readonly message: string };

export type DesktopRecordingTrackDetail = {
  readonly trackRole: TrackRole;
  readonly blobId: BlobId;
  readonly mediaUrl: string;
  readonly waveformPeaks: WaveformPeaks | undefined;
};

export type DesktopTranscriptSegment = TranscriptSegmentRecord & {
  readonly words?: readonly WordTiming[];
};

export type DesktopRecordingDetail = {
  readonly recordingId: string;
  readonly title: string;
  readonly source: RecordingSource;
  readonly policy: RecordingPolicy;
  readonly policyVersion: number;
  readonly durationMs: number;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly tracks: readonly DesktopRecordingTrackDetail[];
  readonly segments: readonly DesktopTranscriptSegment[];
  readonly moments?: readonly RecordingMoment[];
  readonly scratchpad: DesktopScratchpad | undefined;
  readonly minutesRevisions: readonly MinutesArtefact[];
  readonly plaudSummaries: readonly PersistedPlaudSummary[];
};

export type DesktopSearchOutcome = {
  readonly query: WireSearchQuery;
  readonly hits: readonly TranscriptSearchHit[];
  readonly elapsedMs: number;
};

export type DesktopAudioBlobSlice = {
  readonly blobId: BlobId;
  readonly mimeType: "audio/ogg";
  readonly totalBytes: number;
  readonly startByte: number;
  readonly endByte: number;
  readonly bytes: Uint8Array;
};

export type PlaudPickExportSourceOutcome = {
  readonly canceled: boolean;
  readonly sourcePath: string | undefined;
};

export type StartCaptureIpcPayload = {
  readonly sessionId: string;
  readonly title: string;
  readonly mode?: CaptureBackendMode;
  readonly flushIntervalMs?: number;
};

export type RecordingIdIpcPayload = {
  readonly recordingId: string;
};

export type SearchRecordingsIpcPayload = {
  readonly text: string;
  readonly limit?: number;
};

export type UpdateRecordingTitleIpcPayload = {
  readonly recordingId: string;
  readonly title: string;
};

export type SaveScratchpadIpcPayload = {
  readonly recordingId: string;
  readonly markdownText: string;
};

export type SetRecordingPolicyIpcPayload = {
  readonly recordingId: string;
  readonly policy: WireRecordingPolicy;
};

export type DeleteRecordingIpcPayload = {
  readonly recordingId: string;
  readonly confirmed: boolean;
};

export type RenameSpeakerIpcPayload = {
  readonly recordingId: string;
  readonly segmentId?: string;
  readonly previousSpeakerLabel?: string;
  readonly unlabeledTrackRole?: TrackRole;
  readonly newSpeakerLabel: string;
};

export type ReadAudioBlobIpcPayload = {
  readonly blobId: BlobId;
  readonly startByte?: number;
  readonly endByte?: number;
};

export type SetProviderRoutingIpcPayload = DesktopProviderRoutingInput;

export type GenerateMinutesIpcPayload = GenerateMinutesRequest;

export type PlaudBootstrapIpcPayload = {
  readonly deviceId: string;
  readonly userToken: string;
  readonly apiBase?: string;
};

export type PlaudDeviceProtocolIpcPayload = {
  readonly deviceId: string;
  readonly protocol?: PlaudProtocolOverride;
};

export type PlaudSyncIpcPayload = {
  readonly deviceId: string;
  readonly sessionId: number;
  readonly protocol?: PlaudProtocolOverride;
  readonly fileSize?: number;
  readonly title?: string;
};

export type PlaudSyncAllIpcPayload = {
  readonly deviceId: string;
  readonly protocol?: PlaudProtocolOverride;
};

export type PlaudDeleteIpcPayload = {
  readonly deviceId: string;
  readonly sessionId: number;
  readonly confirmed: boolean;
  readonly verifiedBackupPath: string;
  readonly protocol?: PlaudProtocolOverride;
};

export type PlaudImportFileIpcPayload = {
  readonly filePath: string;
  readonly title?: string;
};

export type PlaudImportExportIpcPayload = PlaudExportImportOptions;

export type CredentialSetIpcPayload = {
  readonly providerId: CloudProviderId;
  readonly secret: string;
};

export type CredentialClearIpcPayload = {
  readonly providerId: CloudProviderId;
};

export type DesktopIpcChannelMap = LiveChannels & {
  readonly [IPC_CHANNELS.captureGetState]: {
    readonly request: undefined;
    readonly response: CaptureLifecycleState;
  };
  readonly [IPC_CHANNELS.captureGetStartupRecovery]: {
    readonly request: undefined;
    readonly response: StartupRecoveryState;
  };
  readonly [IPC_CHANNELS.captureStart]: {
    readonly request: StartCaptureIpcPayload;
    readonly response: Result<
      CaptureLifecycleState,
      CaptureSupervisorError | IpcValidationError
    >;
  };
  readonly [IPC_CHANNELS.captureStop]: {
    readonly request: undefined;
    readonly response: Result<SealedCaptureOutcome, CaptureSupervisorError>;
  };
  readonly [IPC_CHANNELS.captureRecover]: {
    readonly request: undefined;
    readonly response: Result<CaptureRecoverySummary, CaptureSupervisorError>;
  };
  readonly [IPC_CHANNELS.recordingsList]: {
    readonly request: undefined;
    readonly response: Result<
      readonly RecordingRecord[],
      DesktopWorkspaceError
    >;
  };
  readonly [IPC_CHANNELS.recordingsGet]: {
    readonly request: RecordingIdIpcPayload;
    readonly response: Result<
      DesktopRecordingDetail,
      DesktopWorkspaceError | IpcValidationError
    >;
  };
  readonly [IPC_CHANNELS.recordingsSearch]: {
    readonly request: SearchRecordingsIpcPayload;
    readonly response: Result<
      DesktopSearchOutcome,
      DesktopWorkspaceError | IpcValidationError
    >;
  };
  readonly [IPC_CHANNELS.recordingsUpdateTitle]: {
    readonly request: UpdateRecordingTitleIpcPayload;
    readonly response: Result<
      {
        readonly recordingId: string;
        readonly title: string;
        readonly updatedAtMs: number;
      },
      DesktopWorkspaceError | IpcValidationError
    >;
  };
  readonly [IPC_CHANNELS.recordingsSaveScratchpad]: {
    readonly request: SaveScratchpadIpcPayload;
    readonly response: Result<
      DesktopScratchpad,
      DesktopWorkspaceError | IpcValidationError
    >;
  };
  readonly [IPC_CHANNELS.recordingsSetPolicy]: {
    readonly request: SetRecordingPolicyIpcPayload;
    readonly response: Result<
      {
        readonly recordingId: string;
        readonly policy: RecordingPolicy;
        readonly policyVersion: number;
        readonly updatedAtMs: number;
      },
      DesktopWorkspaceError | IpcValidationError
    >;
  };
  readonly [IPC_CHANNELS.recordingsDelete]: {
    readonly request: DeleteRecordingIpcPayload;
    readonly response: Result<
      { readonly recordingId: string; readonly deleted: true },
      DesktopWorkspaceError | IpcValidationError
    >;
  };
  readonly [IPC_CHANNELS.recordingsRenameSpeaker]: {
    readonly request: RenameSpeakerIpcPayload;
    readonly response: Result<
      { readonly recordingId: string; readonly updatedSegments: number },
      DesktopWorkspaceError | IpcValidationError
    >;
  };
  readonly [IPC_CHANNELS.recordingsReadAudioBlob]: {
    readonly request: ReadAudioBlobIpcPayload;
    readonly response: Result<
      DesktopAudioBlobSlice,
      DesktopWorkspaceError | IpcValidationError
    >;
  };
  readonly [IPC_CHANNELS.providersList]: {
    readonly request: undefined;
    readonly response: Result<
      readonly DesktopProviderInfo[],
      DesktopWorkerEngineError | DesktopWorkspaceError
    >;
  };
  readonly [IPC_CHANNELS.providersGetRouting]: {
    readonly request: undefined;
    readonly response: Result<DesktopProviderRouting, DesktopWorkspaceError>;
  };
  readonly [IPC_CHANNELS.providersSetRouting]: {
    readonly request: SetProviderRoutingIpcPayload;
    readonly response: Result<
      DesktopProviderRouting,
      DesktopWorkspaceError | IpcValidationError
    >;
  };
  readonly [IPC_CHANNELS.minutesGenerate]: {
    readonly request: GenerateMinutesIpcPayload;
    readonly response: Result<
      GenerateMinutesOutcome,
      DesktopWorkerEngineError | DesktopWorkspaceError | IpcValidationError
    >;
  };
  readonly [IPC_CHANNELS.queueStatus]: {
    readonly request: undefined;
    readonly response: Result<
      DesktopQueueStatus,
      DesktopWorkerEngineError | DesktopWorkspaceError
    >;
  };
  readonly [IPC_CHANNELS.plaudScan]: {
    readonly request: undefined;
    readonly response: Result<PlaudScanResult, PlaudBridgeError>;
  };
  readonly [IPC_CHANNELS.plaudProbe]: {
    readonly request: undefined;
    readonly response: Result<PlaudProbeResult, PlaudBridgeError>;
  };
  readonly [IPC_CHANNELS.plaudBootstrapKeys]: {
    readonly request: PlaudBootstrapIpcPayload;
    readonly response: Result<
      { readonly deviceId: string; readonly provisioned: true },
      PlaudBridgeError | IpcValidationError
    >;
  };
  readonly [IPC_CHANNELS.plaudPair]: {
    readonly request: PlaudDeviceProtocolIpcPayload;
    readonly response: Result<
      { readonly deviceId: string; readonly paired: true },
      PlaudBridgeError | IpcValidationError
    >;
  };
  readonly [IPC_CHANNELS.plaudStatus]: {
    readonly request: PlaudDeviceProtocolIpcPayload;
    readonly response: Result<
      PlaudDeviceStatus,
      PlaudBridgeError | IpcValidationError
    >;
  };
  readonly [IPC_CHANNELS.plaudList]: {
    readonly request: PlaudDeviceProtocolIpcPayload;
    readonly response: Result<
      readonly PlaudDeviceRecording[],
      PlaudBridgeError | IpcValidationError
    >;
  };
  readonly [IPC_CHANNELS.plaudSync]: {
    readonly request: PlaudSyncIpcPayload;
    readonly response: Result<
      PlaudSyncRecordingOutcome,
      PlaudBridgeError | IpcValidationError
    >;
  };
  readonly [IPC_CHANNELS.plaudSyncAll]: {
    readonly request: PlaudSyncAllIpcPayload;
    readonly response: Result<
      PlaudSyncAllOutcome,
      PlaudBridgeError | IpcValidationError
    >;
  };
  readonly [IPC_CHANNELS.plaudDelete]: {
    readonly request: PlaudDeleteIpcPayload;
    readonly response: Result<
      {
        readonly deviceId: string;
        readonly sessionId: number;
        readonly deleted: true;
      },
      PlaudBridgeError | IpcValidationError
    >;
  };
  readonly [IPC_CHANNELS.plaudImportFile]: {
    readonly request: PlaudImportFileIpcPayload;
    readonly response: Result<
      PlaudImportFileOutcome,
      PlaudBridgeError | IpcValidationError
    >;
  };
  readonly [IPC_CHANNELS.plaudImportExport]: {
    readonly request: PlaudImportExportIpcPayload;
    readonly response: Result<
      PlaudExportImportOutcome,
      PlaudExportError | IpcValidationError
    >;
  };
  readonly [IPC_CHANNELS.plaudPickExportSource]: {
    readonly request: undefined;
    readonly response: Result<
      PlaudPickExportSourceOutcome,
      DesktopWorkspaceError
    >;
  };
  readonly [IPC_CHANNELS.credentialsListStatuses]: {
    readonly request: undefined;
    readonly response: Result<
      readonly CredentialSummary[],
      CredentialStoreError
    >;
  };
  readonly [IPC_CHANNELS.credentialsSet]: {
    readonly request: CredentialSetIpcPayload;
    readonly response: Result<
      CredentialSummary,
      CredentialStoreError | IpcValidationError
    >;
  };
  readonly [IPC_CHANNELS.credentialsClear]: {
    readonly request: CredentialClearIpcPayload;
    readonly response: Result<
      CredentialSummary,
      CredentialStoreError | IpcValidationError
    >;
  };
  readonly [IPC_CHANNELS.windowOpenWorkspace]: {
    readonly request: undefined;
    readonly response: Result<
      { readonly opened: boolean },
      DesktopWorkspaceError
    >;
  };
};

export type DesktopIpcInvokeChannel = keyof DesktopIpcChannelMap;

const VALID_PROVIDER_IDS: readonly CloudProviderId[] = [
  "cloud:openai",
  "cloud:anthropic",
  "cloud:xai",
  "cloud:google",
  "cloud:openrouter",
  "cloud:vercel-ai-gateway",
  "cloud:openai-compatible",
  "cloud:openai-stt",
  "cloud:deepgram",
  "cloud:groq",
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseOptionalProtocol(
  value: unknown,
): Result<PlaudProtocolOverride | undefined, IpcValidationError> {
  if (value === undefined) return ok(undefined);
  if (value === "v10" || value === "v20") return ok(value);
  return err({
    kind: "ipc-invalid-input",
    field: "protocol",
    message: "Protocol override must be v10 or v20",
  });
}

function parseOptionalMode(
  value: unknown,
): Result<CaptureBackendMode | undefined, IpcValidationError> {
  if (value === undefined) return ok(undefined);
  if (
    value === "auto" ||
    value === "process-tap" ||
    value === "screen-capture-kit" ||
    value === "synthetic"
  ) {
    return ok(value);
  }
  return err({
    kind: "ipc-invalid-input",
    field: "mode",
    message:
      "Capture mode must be auto, process-tap, screen-capture-kit, or synthetic",
  });
}

function parseProviderId(
  value: unknown,
): Result<CloudProviderId, IpcValidationError> {
  if (typeof value === "string") {
    for (const candidate of VALID_PROVIDER_IDS) {
      if (candidate === value) return ok(candidate);
    }
  }
  return err({
    kind: "ipc-invalid-input",
    field: "providerId",
    message: "Unsupported cloud provider identifier",
  });
}

export function parseStartCapturePayload(
  input: unknown,
): Result<StartCaptureIpcPayload, IpcValidationError> {
  if (!isRecord(input)) {
    return err({
      kind: "ipc-invalid-input",
      field: "payload",
      message: "Capture start payload must be an object",
    });
  }
  const sessionId = input["sessionId"];
  const title = input["title"];
  if (typeof sessionId !== "string" || sessionId.trim().length === 0) {
    return err({
      kind: "ipc-invalid-input",
      field: "sessionId",
      message: "sessionId must be a non-empty string",
    });
  }
  if (typeof title !== "string" || title.trim().length === 0) {
    return err({
      kind: "ipc-invalid-input",
      field: "title",
      message: "title must be a non-empty string",
    });
  }
  const modeRes = parseOptionalMode(input["mode"]);
  if (!modeRes.ok) return modeRes;

  const rawFlush = input["flushIntervalMs"];
  let flushIntervalMs: number | undefined;
  if (rawFlush !== undefined) {
    if (typeof rawFlush !== "number" || !Number.isInteger(rawFlush)) {
      return err({
        kind: "ipc-invalid-input",
        field: "flushIntervalMs",
        message: "flushIntervalMs must be an integer",
      });
    }
    flushIntervalMs = rawFlush;
  }

  return ok({
    sessionId,
    title,
    ...(modeRes.value !== undefined ? { mode: modeRes.value } : {}),
    ...(flushIntervalMs !== undefined ? { flushIntervalMs } : {}),
  });
}

export function parseRecordingIdPayload(
  input: unknown,
): Result<RecordingIdIpcPayload, IpcValidationError> {
  if (!isRecord(input)) {
    return err({
      kind: "ipc-invalid-input",
      field: "payload",
      message: "Recording payload must be an object",
    });
  }
  const recordingId = input["recordingId"];
  if (typeof recordingId !== "string" || recordingId.trim().length === 0) {
    return err({
      kind: "ipc-invalid-input",
      field: "recordingId",
      message: "recordingId must be a non-empty string",
    });
  }
  return ok({ recordingId });
}

export function parseSearchRecordingsPayload(
  input: unknown,
): Result<WireSearchQuery, IpcValidationError> {
  const parsed = parseSearchQuery(input);
  if (!parsed.ok) {
    return err({
      kind: "ipc-invalid-input",
      field: parsed.error.field,
      message: parsed.error.message,
    });
  }
  return ok(parsed.value);
}

export function parseUpdateRecordingTitlePayload(
  input: unknown,
): Result<UpdateRecordingTitleIpcPayload, IpcValidationError> {
  if (!isRecord(input)) {
    return err({
      kind: "ipc-invalid-input",
      field: "payload",
      message: "Update title payload must be an object",
    });
  }
  const recordingId = input["recordingId"];
  const title = input["title"];
  if (typeof recordingId !== "string" || recordingId.trim().length === 0) {
    return err({
      kind: "ipc-invalid-input",
      field: "recordingId",
      message: "recordingId must be a non-empty string",
    });
  }
  if (typeof title !== "string" || title.trim().length === 0) {
    return err({
      kind: "ipc-invalid-input",
      field: "title",
      message: "title must be a non-empty string",
    });
  }
  return ok({ recordingId, title: title.trim() });
}

export function parseSaveScratchpadPayload(
  input: unknown,
): Result<SaveScratchpadIpcPayload, IpcValidationError> {
  if (!isRecord(input)) {
    return err({
      kind: "ipc-invalid-input",
      field: "payload",
      message: "Scratchpad payload must be an object",
    });
  }
  const recordingId = input["recordingId"];
  const markdownText = input["markdownText"];
  if (typeof recordingId !== "string" || recordingId.trim().length === 0) {
    return err({
      kind: "ipc-invalid-input",
      field: "recordingId",
      message: "recordingId must be a non-empty string",
    });
  }
  if (typeof markdownText !== "string") {
    return err({
      kind: "ipc-invalid-input",
      field: "markdownText",
      message: "markdownText must be a string",
    });
  }
  return ok({ recordingId, markdownText });
}

export function parseSetRecordingPolicyPayload(
  input: unknown,
): Result<SetRecordingPolicyIpcPayload, IpcValidationError> {
  if (!isRecord(input)) {
    return err({
      kind: "ipc-invalid-input",
      field: "payload",
      message: "Set policy payload must be an object",
    });
  }
  const recordingId = input["recordingId"];
  if (typeof recordingId !== "string" || recordingId.trim().length === 0) {
    return err({
      kind: "ipc-invalid-input",
      field: "recordingId",
      message: "recordingId must be a non-empty string",
    });
  }
  const policyRes = parseWireRecordingPolicy(input["policy"]);
  if (!policyRes.ok) {
    return err({
      kind: "ipc-invalid-input",
      field: policyRes.error.field,
      message: policyRes.error.message,
    });
  }
  return ok({ recordingId, policy: policyRes.value });
}

export function parseDeleteRecordingPayload(
  input: unknown,
): Result<DeleteRecordingIpcPayload, IpcValidationError> {
  if (!isRecord(input)) {
    return err({
      kind: "ipc-invalid-input",
      field: "payload",
      message: "Delete recording payload must be an object",
    });
  }
  const recordingId = input["recordingId"];
  const confirmed = input["confirmed"];
  if (typeof recordingId !== "string" || recordingId.trim().length === 0) {
    return err({
      kind: "ipc-invalid-input",
      field: "recordingId",
      message: "recordingId must be a non-empty string",
    });
  }
  if (typeof confirmed !== "boolean") {
    return err({
      kind: "ipc-invalid-input",
      field: "confirmed",
      message: "confirmed must be a boolean",
    });
  }
  return ok({ recordingId, confirmed });
}

export function parseRenameSpeakerPayload(
  input: unknown,
): Result<RenameSpeakerIpcPayload, IpcValidationError> {
  if (!isRecord(input)) {
    return err({
      kind: "ipc-invalid-input",
      field: "payload",
      message: "Rename speaker payload must be an object",
    });
  }
  const recordingId = input["recordingId"];
  const newSpeakerLabel = input["newSpeakerLabel"];
  const segmentId = input["segmentId"];
  const previousSpeakerLabel = input["previousSpeakerLabel"];
  const rawUnlabeledTrackRole = input["unlabeledTrackRole"];
  if (typeof recordingId !== "string" || recordingId.trim().length === 0) {
    return err({
      kind: "ipc-invalid-input",
      field: "recordingId",
      message: "recordingId must be a non-empty string",
    });
  }
  if (
    typeof newSpeakerLabel !== "string" ||
    newSpeakerLabel.trim().length === 0
  ) {
    return err({
      kind: "ipc-invalid-input",
      field: "newSpeakerLabel",
      message: "newSpeakerLabel must be a non-empty string",
    });
  }
  if (
    segmentId !== undefined &&
    (typeof segmentId !== "string" || segmentId.trim().length === 0)
  ) {
    return err({
      kind: "ipc-invalid-input",
      field: "segmentId",
      message: "segmentId must be a non-empty string when provided",
    });
  }
  if (
    previousSpeakerLabel !== undefined &&
    (typeof previousSpeakerLabel !== "string" ||
      previousSpeakerLabel.trim().length === 0)
  ) {
    return err({
      kind: "ipc-invalid-input",
      field: "previousSpeakerLabel",
      message: "previousSpeakerLabel must be a non-empty string when provided",
    });
  }
  let unlabeledTrackRole: TrackRole | undefined;
  if (rawUnlabeledTrackRole !== undefined) {
    const parsedRole = parseTrackRole(rawUnlabeledTrackRole);
    if (parsedRole === undefined) {
      return err({
        kind: "ipc-invalid-input",
        field: "unlabeledTrackRole",
        message:
          "unlabeledTrackRole must be local_mic, system_audio, or plaud_mixed",
      });
    }
    unlabeledTrackRole = parsedRole;
  }
  if (
    segmentId === undefined &&
    previousSpeakerLabel === undefined &&
    unlabeledTrackRole === undefined
  ) {
    return err({
      kind: "ipc-invalid-input",
      field: "target",
      message:
        "At least one of segmentId, previousSpeakerLabel, or unlabeledTrackRole is required",
    });
  }
  return ok({
    recordingId,
    newSpeakerLabel: newSpeakerLabel.trim(),
    ...(segmentId !== undefined ? { segmentId } : {}),
    ...(previousSpeakerLabel !== undefined ? { previousSpeakerLabel } : {}),
    ...(unlabeledTrackRole !== undefined ? { unlabeledTrackRole } : {}),
  });
}

export function parseReadAudioBlobPayload(
  input: unknown,
): Result<ReadAudioBlobIpcPayload, IpcValidationError> {
  if (!isRecord(input)) {
    return err({
      kind: "ipc-invalid-input",
      field: "payload",
      message: "Read audio blob payload must be an object",
    });
  }
  const blobRes = parseBlobId(input["blobId"]);
  if (!blobRes.ok) {
    return err({
      kind: "ipc-invalid-input",
      field: "blobId",
      message: "blobId must be a valid 64-character SHA-256 hex digest",
    });
  }
  const startByte = input["startByte"];
  const endByte = input["endByte"];
  if (
    startByte !== undefined &&
    (typeof startByte !== "number" ||
      !Number.isSafeInteger(startByte) ||
      startByte < 0)
  ) {
    return err({
      kind: "ipc-invalid-input",
      field: "startByte",
      message: "startByte must be a non-negative integer",
    });
  }
  if (
    endByte !== undefined &&
    (typeof endByte !== "number" ||
      !Number.isSafeInteger(endByte) ||
      endByte < 0)
  ) {
    return err({
      kind: "ipc-invalid-input",
      field: "endByte",
      message: "endByte must be a non-negative integer",
    });
  }
  if (startByte !== undefined && endByte !== undefined && endByte < startByte) {
    return err({
      kind: "ipc-invalid-input",
      field: "endByte",
      message: "endByte must be greater than or equal to startByte",
    });
  }
  return ok({
    blobId: blobRes.value,
    ...(startByte !== undefined ? { startByte } : {}),
    ...(endByte !== undefined ? { endByte } : {}),
  });
}

export function parseSetProviderRoutingPayload(
  input: unknown,
): Result<SetProviderRoutingIpcPayload, IpcValidationError> {
  const parsed = parseDesktopProviderRoutingInput(input);
  if (!parsed.ok) {
    return err({
      kind: "ipc-invalid-input",
      field: parsed.error.field,
      message: parsed.error.message,
    });
  }
  return ok(parsed.value);
}

export function parseGenerateMinutesPayload(
  input: unknown,
): Result<GenerateMinutesIpcPayload, IpcValidationError> {
  if (!isRecord(input)) {
    return err({
      kind: "ipc-invalid-input",
      field: "payload",
      message: "Generate minutes payload must be an object",
    });
  }
  const recordingId = input["recordingId"];
  if (typeof recordingId !== "string" || recordingId.trim().length === 0) {
    return err({
      kind: "ipc-invalid-input",
      field: "recordingId",
      message: "recordingId must be a non-empty string",
    });
  }
  const audioProviderId = input["audioProviderId"];
  const textProviderId = input["textProviderId"];
  const modelId = input["modelId"];
  const transcribeFirst = input["transcribeFirst"];
  if (audioProviderId !== undefined) {
    if (
      typeof audioProviderId !== "string" ||
      audioProviderId.trim().length === 0 ||
      !isAudioProviderId(audioProviderId)
    ) {
      return err({
        kind: "ipc-invalid-input",
        field: "audioProviderId",
        message: "Unsupported or wrong-stage audio transcription provider ID",
      });
    }
  }
  if (textProviderId !== undefined) {
    if (
      typeof textProviderId !== "string" ||
      textProviderId.trim().length === 0 ||
      !isTextProviderId(textProviderId)
    ) {
      return err({
        kind: "ipc-invalid-input",
        field: "textProviderId",
        message: "Unsupported or wrong-stage text Minutes provider ID",
      });
    }
  }
  if (modelId !== undefined && typeof modelId !== "string") {
    return err({
      kind: "ipc-invalid-input",
      field: "modelId",
      message: "modelId must be a string when provided",
    });
  }
  if (transcribeFirst !== undefined && typeof transcribeFirst !== "boolean") {
    return err({
      kind: "ipc-invalid-input",
      field: "transcribeFirst",
      message: "transcribeFirst must be a boolean when provided",
    });
  }
  return ok({
    recordingId,
    ...(audioProviderId !== undefined ? { audioProviderId } : {}),
    ...(textProviderId !== undefined ? { textProviderId } : {}),
    ...(modelId !== undefined ? { modelId } : {}),
    ...(transcribeFirst !== undefined ? { transcribeFirst } : {}),
  });
}

export function parsePlaudBootstrapPayload(
  input: unknown,
): Result<PlaudBootstrapIpcPayload, IpcValidationError> {
  if (!isRecord(input)) {
    return err({
      kind: "ipc-invalid-input",
      field: "payload",
      message: "Bootstrap payload must be an object",
    });
  }
  const deviceId = input["deviceId"];
  const userToken = input["userToken"];
  const apiBase = input["apiBase"];
  if (typeof deviceId !== "string" || deviceId.trim().length === 0) {
    return err({
      kind: "ipc-invalid-input",
      field: "deviceId",
      message: "deviceId must be a non-empty string",
    });
  }
  if (typeof userToken !== "string" || userToken.trim().length === 0) {
    return err({
      kind: "ipc-invalid-input",
      field: "userToken",
      message: "userToken must be a non-empty string",
    });
  }
  if (apiBase !== undefined && typeof apiBase !== "string") {
    return err({
      kind: "ipc-invalid-input",
      field: "apiBase",
      message: "apiBase must be a string when provided",
    });
  }
  return ok({
    deviceId,
    userToken,
    ...(apiBase !== undefined ? { apiBase } : {}),
  });
}

export function parsePlaudDeviceProtocolPayload(
  input: unknown,
): Result<PlaudDeviceProtocolIpcPayload, IpcValidationError> {
  if (!isRecord(input)) {
    return err({
      kind: "ipc-invalid-input",
      field: "payload",
      message: "Device payload must be an object",
    });
  }
  const deviceId = input["deviceId"];
  if (typeof deviceId !== "string" || deviceId.trim().length === 0) {
    return err({
      kind: "ipc-invalid-input",
      field: "deviceId",
      message: "deviceId must be a non-empty string",
    });
  }
  const protoRes = parseOptionalProtocol(input["protocol"]);
  if (!protoRes.ok) return protoRes;
  return ok({
    deviceId,
    ...(protoRes.value !== undefined ? { protocol: protoRes.value } : {}),
  });
}

export function parsePlaudSyncPayload(
  input: unknown,
): Result<PlaudSyncIpcPayload, IpcValidationError> {
  if (!isRecord(input)) {
    return err({
      kind: "ipc-invalid-input",
      field: "payload",
      message: "Sync payload must be an object",
    });
  }
  const deviceId = input["deviceId"];
  const sessionId = input["sessionId"];
  const fileSize = input["fileSize"];
  const title = input["title"];
  if (typeof deviceId !== "string" || deviceId.trim().length === 0) {
    return err({
      kind: "ipc-invalid-input",
      field: "deviceId",
      message: "deviceId must be a non-empty string",
    });
  }
  if (
    typeof sessionId !== "number" ||
    !Number.isInteger(sessionId) ||
    sessionId < 0
  ) {
    return err({
      kind: "ipc-invalid-input",
      field: "sessionId",
      message: "sessionId must be a non-negative integer",
    });
  }
  const protoRes = parseOptionalProtocol(input["protocol"]);
  if (!protoRes.ok) return protoRes;
  if (
    fileSize !== undefined &&
    (typeof fileSize !== "number" ||
      !Number.isInteger(fileSize) ||
      fileSize < 0)
  ) {
    return err({
      kind: "ipc-invalid-input",
      field: "fileSize",
      message: "fileSize must be a non-negative integer",
    });
  }
  if (title !== undefined && typeof title !== "string") {
    return err({
      kind: "ipc-invalid-input",
      field: "title",
      message: "title must be a string",
    });
  }
  return ok({
    deviceId,
    sessionId,
    ...(protoRes.value !== undefined ? { protocol: protoRes.value } : {}),
    ...(fileSize !== undefined ? { fileSize } : {}),
    ...(title !== undefined ? { title } : {}),
  });
}

export function parsePlaudDeletePayload(
  input: unknown,
): Result<PlaudDeleteIpcPayload, IpcValidationError> {
  if (!isRecord(input)) {
    return err({
      kind: "ipc-invalid-input",
      field: "payload",
      message: "Delete payload must be an object",
    });
  }
  const deviceId = input["deviceId"];
  const sessionId = input["sessionId"];
  const confirmed = input["confirmed"];
  const verifiedBackupPath = input["verifiedBackupPath"];
  if (typeof deviceId !== "string" || deviceId.trim().length === 0) {
    return err({
      kind: "ipc-invalid-input",
      field: "deviceId",
      message: "deviceId must be a non-empty string",
    });
  }
  if (
    typeof sessionId !== "number" ||
    !Number.isInteger(sessionId) ||
    sessionId < 0
  ) {
    return err({
      kind: "ipc-invalid-input",
      field: "sessionId",
      message: "sessionId must be a non-negative integer",
    });
  }
  if (typeof confirmed !== "boolean") {
    return err({
      kind: "ipc-invalid-input",
      field: "confirmed",
      message: "confirmed must be a boolean",
    });
  }
  if (typeof verifiedBackupPath !== "string") {
    return err({
      kind: "ipc-invalid-input",
      field: "verifiedBackupPath",
      message: "verifiedBackupPath must be a string",
    });
  }
  const protoRes = parseOptionalProtocol(input["protocol"]);
  if (!protoRes.ok) return protoRes;
  return ok({
    deviceId,
    sessionId,
    confirmed,
    verifiedBackupPath,
    ...(protoRes.value !== undefined ? { protocol: protoRes.value } : {}),
  });
}

export function parsePlaudImportPayload(
  input: unknown,
): Result<PlaudImportFileIpcPayload, IpcValidationError> {
  if (!isRecord(input)) {
    return err({
      kind: "ipc-invalid-input",
      field: "payload",
      message: "Import payload must be an object",
    });
  }
  const filePath = input["filePath"];
  const title = input["title"];
  if (typeof filePath !== "string" || filePath.trim().length === 0) {
    return err({
      kind: "ipc-invalid-input",
      field: "filePath",
      message: "filePath must be a non-empty string",
    });
  }
  if (title !== undefined && typeof title !== "string") {
    return err({
      kind: "ipc-invalid-input",
      field: "title",
      message: "title must be a string",
    });
  }
  return ok({
    filePath,
    ...(title !== undefined ? { title } : {}),
  });
}

export function parsePlaudImportExportPayload(
  input: unknown,
): Result<PlaudImportExportIpcPayload, IpcValidationError> {
  if (!isRecord(input)) {
    return err({
      kind: "ipc-invalid-input",
      field: "payload",
      message: "Export import payload must be an object",
    });
  }
  const sourcePath = input["sourcePath"];
  if (typeof sourcePath !== "string" || sourcePath.trim().length === 0) {
    return err({
      kind: "ipc-invalid-input",
      field: "sourcePath",
      message: "sourcePath must be a non-empty string",
    });
  }
  const includeTrash = input["includeTrash"];
  if (includeTrash !== undefined && typeof includeTrash !== "boolean") {
    return err({
      kind: "ipc-invalid-input",
      field: "includeTrash",
      message: "includeTrash must be a boolean when provided",
    });
  }
  const maxMeetings = input["maxMeetings"];
  if (
    maxMeetings !== undefined &&
    (typeof maxMeetings !== "number" ||
      !Number.isInteger(maxMeetings) ||
      maxMeetings < 1)
  ) {
    return err({
      kind: "ipc-invalid-input",
      field: "maxMeetings",
      message: "maxMeetings must be a positive integer when provided",
    });
  }
  return ok({
    sourcePath,
    ...(includeTrash !== undefined ? { includeTrash } : {}),
    ...(maxMeetings !== undefined ? { maxMeetings } : {}),
  });
}

export function parseCredentialSetPayload(
  input: unknown,
): Result<CredentialSetIpcPayload, IpcValidationError> {
  if (!isRecord(input)) {
    return err({
      kind: "ipc-invalid-input",
      field: "payload",
      message: "Credential set payload must be an object",
    });
  }
  const providerRes = parseProviderId(input["providerId"]);
  if (!providerRes.ok) return providerRes;
  const secret = input["secret"];
  if (typeof secret !== "string" || secret.trim().length === 0) {
    return err({
      kind: "ipc-invalid-input",
      field: "secret",
      message: "Credential secret must be a non-empty string",
    });
  }
  return ok({ providerId: providerRes.value, secret });
}

export function parseCredentialClearPayload(
  input: unknown,
): Result<CredentialClearIpcPayload, IpcValidationError> {
  if (!isRecord(input)) {
    return err({
      kind: "ipc-invalid-input",
      field: "payload",
      message: "Credential clear payload must be an object",
    });
  }
  const providerRes = parseProviderId(input["providerId"]);
  if (!providerRes.ok) return providerRes;
  return ok({ providerId: providerRes.value });
}

export type BeforeQuitFlushIpcPayload = { readonly requestId: string };

export function parseBeforeQuitFlushPayload(
  input: unknown,
): BeforeQuitFlushIpcPayload | undefined {
  if (!isRecord(input)) return undefined;
  const requestId = input["requestId"];
  return typeof requestId === "string" && requestId.trim().length > 0
    ? { requestId }
    : undefined;
}

type DesktopLifecycle = {
  readonly onBeforeQuitFlush: (handler: () => Promise<void>) => () => void;
};

type QuitRequestListener = (event: unknown, payload: unknown) => void;

export function createBeforeQuitFlushLifecycle(ipcRenderer: {
  on(channel: string, listener: QuitRequestListener): unknown;
  removeListener(channel: string, listener: QuitRequestListener): unknown;
  send(channel: string, payload?: BeforeQuitFlushIpcPayload): void;
}): DesktopLifecycle {
  return {
    onBeforeQuitFlush(handler) {
      const onRequest = async (_event: unknown, input: unknown) => {
        const payload = parseBeforeQuitFlushPayload(input);
        if (payload === undefined) return;
        try {
          await handler();
        } finally {
          ipcRenderer.send(IPC_CHANNELS.beforeQuitFlushAck, payload);
        }
      };
      ipcRenderer.on(IPC_CHANNELS.beforeQuitFlushRequest, onRequest);
      ipcRenderer.send(IPC_CHANNELS.beforeQuitFlushReady);
      return () => {
        ipcRenderer.removeListener(
          IPC_CHANNELS.beforeQuitFlushRequest,
          onRequest,
        );
        ipcRenderer.send(IPC_CHANNELS.beforeQuitFlushUnready);
      };
    },
  };
}

export type DesktopPreloadApi = LiveApi & {
  readonly lifecycle?: DesktopLifecycle;
  readonly version: string;
  readonly capture: {
    readonly getState: () => Promise<
      DesktopIpcChannelMap[typeof IPC_CHANNELS.captureGetState]["response"]
    >;
    readonly getStartupRecovery: () => Promise<
      DesktopIpcChannelMap[typeof IPC_CHANNELS.captureGetStartupRecovery]["response"]
    >;
    readonly start: (
      payload: DesktopIpcChannelMap[typeof IPC_CHANNELS.captureStart]["request"],
    ) => Promise<
      DesktopIpcChannelMap[typeof IPC_CHANNELS.captureStart]["response"]
    >;
    readonly stop: () => Promise<
      DesktopIpcChannelMap[typeof IPC_CHANNELS.captureStop]["response"]
    >;
    readonly recover: () => Promise<
      DesktopIpcChannelMap[typeof IPC_CHANNELS.captureRecover]["response"]
    >;
    readonly onTelemetry: (
      listener: (event: CaptureTelemetryEvent) => void,
    ) => () => void;
  };
  readonly recordings: {
    readonly list: () => Promise<
      DesktopIpcChannelMap[typeof IPC_CHANNELS.recordingsList]["response"]
    >;
    readonly get: (
      payload: DesktopIpcChannelMap[typeof IPC_CHANNELS.recordingsGet]["request"],
    ) => Promise<
      DesktopIpcChannelMap[typeof IPC_CHANNELS.recordingsGet]["response"]
    >;
    readonly search: (
      payload: DesktopIpcChannelMap[typeof IPC_CHANNELS.recordingsSearch]["request"],
    ) => Promise<
      DesktopIpcChannelMap[typeof IPC_CHANNELS.recordingsSearch]["response"]
    >;
    readonly updateTitle: (
      payload: DesktopIpcChannelMap[typeof IPC_CHANNELS.recordingsUpdateTitle]["request"],
    ) => Promise<
      DesktopIpcChannelMap[typeof IPC_CHANNELS.recordingsUpdateTitle]["response"]
    >;
    readonly saveScratchpad: (
      payload: DesktopIpcChannelMap[typeof IPC_CHANNELS.recordingsSaveScratchpad]["request"],
    ) => Promise<
      DesktopIpcChannelMap[typeof IPC_CHANNELS.recordingsSaveScratchpad]["response"]
    >;
    readonly setPolicy: (
      payload: DesktopIpcChannelMap[typeof IPC_CHANNELS.recordingsSetPolicy]["request"],
    ) => Promise<
      DesktopIpcChannelMap[typeof IPC_CHANNELS.recordingsSetPolicy]["response"]
    >;
    readonly deleteRecording: (
      payload: DesktopIpcChannelMap[typeof IPC_CHANNELS.recordingsDelete]["request"],
    ) => Promise<
      DesktopIpcChannelMap[typeof IPC_CHANNELS.recordingsDelete]["response"]
    >;
    readonly renameSpeaker: (
      payload: DesktopIpcChannelMap[typeof IPC_CHANNELS.recordingsRenameSpeaker]["request"],
    ) => Promise<
      DesktopIpcChannelMap[typeof IPC_CHANNELS.recordingsRenameSpeaker]["response"]
    >;
    readonly readAudioBlob: (
      payload: DesktopIpcChannelMap[typeof IPC_CHANNELS.recordingsReadAudioBlob]["request"],
    ) => Promise<
      DesktopIpcChannelMap[typeof IPC_CHANNELS.recordingsReadAudioBlob]["response"]
    >;
  };
  readonly providers: {
    readonly list: () => Promise<
      DesktopIpcChannelMap[typeof IPC_CHANNELS.providersList]["response"]
    >;
    readonly getRouting: () => Promise<
      DesktopIpcChannelMap[typeof IPC_CHANNELS.providersGetRouting]["response"]
    >;
    readonly setRouting: (
      payload: DesktopIpcChannelMap[typeof IPC_CHANNELS.providersSetRouting]["request"],
    ) => Promise<
      DesktopIpcChannelMap[typeof IPC_CHANNELS.providersSetRouting]["response"]
    >;
  };
  readonly minutes: {
    readonly generate: (
      payload: DesktopIpcChannelMap[typeof IPC_CHANNELS.minutesGenerate]["request"],
    ) => Promise<
      DesktopIpcChannelMap[typeof IPC_CHANNELS.minutesGenerate]["response"]
    >;
  };
  readonly queue: {
    readonly status: () => Promise<
      DesktopIpcChannelMap[typeof IPC_CHANNELS.queueStatus]["response"]
    >;
  };
  readonly plaud: {
    readonly scan: () => Promise<
      DesktopIpcChannelMap[typeof IPC_CHANNELS.plaudScan]["response"]
    >;
    readonly probe: () => Promise<
      DesktopIpcChannelMap[typeof IPC_CHANNELS.plaudProbe]["response"]
    >;
    readonly bootstrapKeys: (
      payload: DesktopIpcChannelMap[typeof IPC_CHANNELS.plaudBootstrapKeys]["request"],
    ) => Promise<
      DesktopIpcChannelMap[typeof IPC_CHANNELS.plaudBootstrapKeys]["response"]
    >;
    readonly pair: (
      payload: DesktopIpcChannelMap[typeof IPC_CHANNELS.plaudPair]["request"],
    ) => Promise<
      DesktopIpcChannelMap[typeof IPC_CHANNELS.plaudPair]["response"]
    >;
    readonly status: (
      payload: DesktopIpcChannelMap[typeof IPC_CHANNELS.plaudStatus]["request"],
    ) => Promise<
      DesktopIpcChannelMap[typeof IPC_CHANNELS.plaudStatus]["response"]
    >;
    readonly list: (
      payload: DesktopIpcChannelMap[typeof IPC_CHANNELS.plaudList]["request"],
    ) => Promise<
      DesktopIpcChannelMap[typeof IPC_CHANNELS.plaudList]["response"]
    >;
    readonly sync: (
      payload: DesktopIpcChannelMap[typeof IPC_CHANNELS.plaudSync]["request"],
    ) => Promise<
      DesktopIpcChannelMap[typeof IPC_CHANNELS.plaudSync]["response"]
    >;
    readonly syncAll: (
      payload: DesktopIpcChannelMap[typeof IPC_CHANNELS.plaudSyncAll]["request"],
    ) => Promise<
      DesktopIpcChannelMap[typeof IPC_CHANNELS.plaudSyncAll]["response"]
    >;
    readonly deleteFromDevice: (
      payload: DesktopIpcChannelMap[typeof IPC_CHANNELS.plaudDelete]["request"],
    ) => Promise<
      DesktopIpcChannelMap[typeof IPC_CHANNELS.plaudDelete]["response"]
    >;
    readonly importFile: (
      payload: DesktopIpcChannelMap[typeof IPC_CHANNELS.plaudImportFile]["request"],
    ) => Promise<
      DesktopIpcChannelMap[typeof IPC_CHANNELS.plaudImportFile]["response"]
    >;
    readonly importExport: (
      payload: DesktopIpcChannelMap[typeof IPC_CHANNELS.plaudImportExport]["request"],
    ) => Promise<
      DesktopIpcChannelMap[typeof IPC_CHANNELS.plaudImportExport]["response"]
    >;
    readonly pickExportSource: () => Promise<
      DesktopIpcChannelMap[typeof IPC_CHANNELS.plaudPickExportSource]["response"]
    >;
  };
  readonly credentials: {
    readonly listStatuses: () => Promise<
      DesktopIpcChannelMap[typeof IPC_CHANNELS.credentialsListStatuses]["response"]
    >;
    readonly set: (
      payload: DesktopIpcChannelMap[typeof IPC_CHANNELS.credentialsSet]["request"],
    ) => Promise<
      DesktopIpcChannelMap[typeof IPC_CHANNELS.credentialsSet]["response"]
    >;
    readonly clear: (
      payload: DesktopIpcChannelMap[typeof IPC_CHANNELS.credentialsClear]["request"],
    ) => Promise<
      DesktopIpcChannelMap[typeof IPC_CHANNELS.credentialsClear]["response"]
    >;
  };
  readonly window: {
    readonly openWorkspace: () => Promise<
      DesktopIpcChannelMap[typeof IPC_CHANNELS.windowOpenWorkspace]["response"]
    >;
  };
};
