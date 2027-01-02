import type { Result } from "@cominutes/core";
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

function ok<A>(value: A): Result<A, never> {
  return { ok: true, value };
}

function err<E>(error: E): Result<never, E> {
  return { ok: false, error };
}

export const IPC_CHANNELS = {
  captureGetState: "cominutes:capture:get-state",
  captureGetStartupRecovery: "cominutes:capture:get-startup-recovery",
  captureStart: "cominutes:capture:start",
  captureStop: "cominutes:capture:stop",
  captureRecover: "cominutes:capture:recover",
  captureTelemetry: "cominutes:capture:telemetry",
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
  credentialsListStatuses: "cominutes:credentials:list-statuses",
  credentialsSet: "cominutes:credentials:set",
  credentialsClear: "cominutes:credentials:clear",
} as const;

export type IpcChannelName = (typeof IPC_CHANNELS)[keyof typeof IPC_CHANNELS];

export type IpcValidationError = {
  readonly kind: "ipc-invalid-input";
  readonly field: string;
  readonly message: string;
};

export type StartCaptureIpcPayload = {
  readonly sessionId: string;
  readonly title: string;
  readonly mode?: CaptureBackendMode;
  readonly flushIntervalMs?: number;
};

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

export type DesktopIpcChannelMap = {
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

export type DesktopPreloadApi = {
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
};
