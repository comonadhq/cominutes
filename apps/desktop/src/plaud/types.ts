import type { BlobId, Result } from "@cominutes/core";

export type PlaudProtocolBranch = "ProtocolV10" | "ProtocolV20";

export type PlaudProtocolOverride = "v10" | "v20";

export type PlaudDiscoveredDevice = {
  readonly id: string;
  readonly model: string;
  readonly portVersion: number;
};

export type PlaudScanResult = {
  readonly devices: readonly PlaudDiscoveredDevice[];
  readonly peripheralsCount: number;
};

export type PlaudProbeResult = {
  readonly id: string;
  readonly model: string;
  readonly portVersion: number;
  readonly branch: PlaudProtocolBranch;
};

export type PlaudDeviceStatus = {
  readonly state: string;
  readonly recording: boolean;
};

export type PlaudDeviceRecording = {
  readonly sessionId: number;
  readonly fileSize: number;
};

export type PlaudWasmVerifyMetadata = {
  readonly durationMs?: number;
  readonly sampleRate?: number;
  readonly channelCount?: number;
};

export type PlaudWasmVerifier = (
  oggBytes: Uint8Array,
) => Promise<Result<PlaudWasmVerifyMetadata, string>>;

export type PlaudPcmDecoder = (
  oggBytes: Uint8Array,
) => Promise<Result<Float32Array, string>>;

export type PlaudProcessRequest = {
  readonly args: readonly string[];
  readonly stdin?: string;
  readonly timeoutMs: number;
  readonly redactSecrets?: readonly string[];
};

export type PlaudProcessOutput = {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
};

export type PlaudProcessRunner = {
  readonly exec: (
    request: PlaudProcessRequest,
  ) => Promise<Result<PlaudProcessOutput, PlaudBridgeError>>;
};

export type PlaudSyncRecordingOptions = {
  readonly protocol?: PlaudProtocolOverride;
  readonly fileSize?: number;
  readonly title?: string;
  readonly keepVerifiedBackupDir?: string;
};

export type PlaudSyncRecordingOutcome = {
  readonly recordingId: string;
  readonly deviceId: string;
  readonly sessionId: number;
  readonly blobId: BlobId;
  readonly byteLength: number;
  readonly durationMs: number;
  readonly deduplicated: boolean;
  readonly verifiedBackupPath: string | undefined;
};

export type PlaudSyncAllFailure = {
  readonly sessionId: number;
  readonly error: PlaudBridgeError;
};

export type PlaudSyncAllOutcome = {
  readonly deviceId: string;
  readonly synced: readonly PlaudSyncRecordingOutcome[];
  readonly skippedSessionIds: readonly number[];
  readonly failed: readonly PlaudSyncAllFailure[];
};

export type PlaudImportFileOptions = {
  readonly title?: string;
  readonly recordingId?: string;
};

export type PlaudImportFileOutcome = {
  readonly recordingId: string;
  readonly blobId: BlobId;
  readonly byteLength: number;
  readonly durationMs: number;
  readonly deduplicated: boolean;
};

export type PlaudBridgeError =
  | { readonly kind: "invalid-input"; readonly message: string }
  | { readonly kind: "plaud-cli-not-configured"; readonly message: string }
  | {
      readonly kind: "cli-failed";
      readonly exitCode: number;
      readonly message: string;
    }
  | { readonly kind: "cli-timeout"; readonly timeoutMs: number }
  | { readonly kind: "parse-error"; readonly message: string }
  | { readonly kind: "invalid-ogg"; readonly message: string }
  | { readonly kind: "delete-not-confirmed"; readonly message: string }
  | { readonly kind: "backup-invalid"; readonly message: string }
  | { readonly kind: "storage-error"; readonly message: string };
