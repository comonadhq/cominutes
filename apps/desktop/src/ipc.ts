import { liveUnavailable } from "./moment-contract";
import type { createLiveMoments } from "./live-moments";
import type {
  WireRecordingPolicy,
  WireSearchQuery,
} from "@cominutes/contracts";
import {
  err,
  type RecordingPolicy,
  type RecordingRecord,
  type Result,
} from "@cominutes/core";
import type { DesktopCaptureSupervisor } from "./capture/index";
import type { DesktopCredentialStore } from "./credentials/index";
import type {
  DesktopProviderRouting,
  DesktopProviderRoutingInput,
  DesktopScratchpad,
} from "./db/desktop-store";
import {
  IPC_CHANNELS,
  parseCredentialClearPayload,
  parseCredentialSetPayload,
  parseDeleteRecordingPayload,
  parseGenerateMinutesPayload,
  parsePlaudBootstrapPayload,
  parsePlaudDeletePayload,
  parsePlaudDeviceProtocolPayload,
  parsePlaudImportExportPayload,
  parsePlaudImportPayload,
  parsePlaudSyncPayload,
  parseReadAudioBlobPayload,
  parseRecordingIdPayload,
  parseRenameSpeakerPayload,
  parseSaveScratchpadPayload,
  parseSearchRecordingsPayload,
  parseSetProviderRoutingPayload,
  parseSetRecordingPolicyPayload,
  parseStartCapturePayload,
  parseUpdateRecordingTitlePayload,
  type DesktopAudioBlobSlice,
  type DesktopIpcChannelMap,
  type DesktopIpcInvokeChannel,
  type DesktopRecordingDetail,
  type DesktopSearchOutcome,
  type DesktopWorkspaceError,
  type PlaudPickExportSourceOutcome,
  type ReadAudioBlobIpcPayload,
  type RenameSpeakerIpcPayload,
} from "./ipc-contract";
import type { PlaudDesktopBridge } from "./plaud/index";
import type {
  DesktopProviderInfo,
  DesktopQueueStatus,
  DesktopWorkerEngineError,
  GenerateMinutesOutcome,
  GenerateMinutesRequest,
} from "./worker-engine";

export {
  IPC_CHANNELS,
  parseCredentialClearPayload,
  parseCredentialSetPayload,
  parseDeleteRecordingPayload,
  parseGenerateMinutesPayload,
  parsePlaudBootstrapPayload,
  parsePlaudDeletePayload,
  parsePlaudDeviceProtocolPayload,
  parsePlaudImportExportPayload,
  parsePlaudImportPayload,
  parsePlaudSyncPayload,
  parseReadAudioBlobPayload,
  parseRecordingIdPayload,
  parseRenameSpeakerPayload,
  parseSaveScratchpadPayload,
  parseSearchRecordingsPayload,
  parseSetProviderRoutingPayload,
  parseSetRecordingPolicyPayload,
  parseStartCapturePayload,
  parseUpdateRecordingTitlePayload,
  type CredentialClearIpcPayload,
  type CredentialSetIpcPayload,
  type DeleteRecordingIpcPayload,
  type DesktopAudioBlobSlice,
  type DesktopIpcChannelMap,
  type DesktopIpcInvokeChannel,
  type DesktopPreloadApi,
  type DesktopRecordingDetail,
  type DesktopRecordingTrackDetail,
  type DesktopSearchOutcome,
  type DesktopWorkspaceError,
  type GenerateMinutesIpcPayload,
  type IpcChannelName,
  type IpcValidationError,
  type PlaudBootstrapIpcPayload,
  type PlaudDeleteIpcPayload,
  type PlaudDeviceProtocolIpcPayload,
  type PlaudImportExportIpcPayload,
  type PlaudImportFileIpcPayload,
  type PlaudPickExportSourceOutcome,
  type PlaudSyncAllIpcPayload,
  type PlaudSyncIpcPayload,
  type ReadAudioBlobIpcPayload,
  type RecordingIdIpcPayload,
  type RenameSpeakerIpcPayload,
  type SaveScratchpadIpcPayload,
  type SearchRecordingsIpcPayload,
  type SetProviderRoutingIpcPayload,
  type SetRecordingPolicyIpcPayload,
  type StartCaptureIpcPayload,
  type UpdateRecordingTitleIpcPayload,
} from "./ipc-contract";

export type DesktopSecureWebPreferences = {
  readonly contextIsolation: true;
  readonly sandbox: true;
  readonly nodeIntegration: false;
  readonly webSecurity: true;
  readonly allowRunningInsecureContent: false;
  readonly webviewTag: false;
  readonly preload: string;
};

export function createSecureWebPreferences(
  preloadPath: string,
): DesktopSecureWebPreferences {
  return {
    contextIsolation: true,
    sandbox: true,
    nodeIntegration: false,
    webSecurity: true,
    allowRunningInsecureContent: false,
    webviewTag: false,
    preload: preloadPath,
  };
}

type IpcMainListener = (
  event: { readonly sender: object },
  payload: unknown,
) => void;

export type IpcMainLike = {
  on?(channel: string, listener: IpcMainListener): unknown;
  removeListener?(channel: string, listener: IpcMainListener): unknown;
  readonly handle: (
    channel: string,
    listener: (event: unknown, ...args: unknown[]) => unknown,
  ) => void;
};

export type DesktopWorkspaceService = {
  readonly listRecordings: () => Promise<
    Result<readonly RecordingRecord[], DesktopWorkspaceError>
  >;
  readonly getRecording: (
    recordingId: string,
  ) => Promise<Result<DesktopRecordingDetail, DesktopWorkspaceError>>;
  readonly searchRecordings: (
    query: WireSearchQuery,
  ) => Promise<Result<DesktopSearchOutcome, DesktopWorkspaceError>>;
  readonly updateRecordingTitle: (
    recordingId: string,
    title: string,
  ) => Promise<
    Result<
      {
        readonly recordingId: string;
        readonly title: string;
        readonly updatedAtMs: number;
      },
      DesktopWorkspaceError
    >
  >;
  readonly saveScratchpad: (
    recordingId: string,
    markdownText: string,
  ) => Promise<Result<DesktopScratchpad, DesktopWorkspaceError>>;
  readonly setRecordingPolicy: (
    recordingId: string,
    policy: WireRecordingPolicy,
  ) => Promise<
    Result<
      {
        readonly recordingId: string;
        readonly policy: RecordingPolicy;
        readonly policyVersion: number;
        readonly updatedAtMs: number;
      },
      DesktopWorkspaceError
    >
  >;
  readonly deleteRecording: (
    recordingId: string,
    confirmed: boolean,
  ) => Promise<
    Result<
      { readonly recordingId: string; readonly deleted: true },
      DesktopWorkspaceError
    >
  >;
  readonly renameSpeaker: (
    input: RenameSpeakerIpcPayload,
  ) => Promise<
    Result<
      { readonly recordingId: string; readonly updatedSegments: number },
      DesktopWorkspaceError
    >
  >;
  readonly readAudioBlob: (
    input: ReadAudioBlobIpcPayload,
  ) => Promise<Result<DesktopAudioBlobSlice, DesktopWorkspaceError>>;
  readonly listProviders: () => Promise<
    Result<readonly DesktopProviderInfo[], DesktopWorkerEngineError>
  >;
  readonly getProviderRouting: () => Promise<
    Result<DesktopProviderRouting, DesktopWorkspaceError>
  >;
  readonly setProviderRouting: (
    routing: DesktopProviderRoutingInput,
  ) => Promise<Result<DesktopProviderRouting, DesktopWorkspaceError>>;
  readonly generateMinutes: (
    request: GenerateMinutesRequest,
  ) => Promise<Result<GenerateMinutesOutcome, DesktopWorkerEngineError>>;
  readonly getQueueStatus: () => Promise<
    Result<DesktopQueueStatus, DesktopWorkerEngineError>
  >;
  readonly pickPlaudExportSource: () => Promise<
    Result<PlaudPickExportSourceOutcome, DesktopWorkspaceError>
  >;
  readonly openWorkspaceWindow: () => Promise<
    Result<{ readonly opened: boolean }, DesktopWorkspaceError>
  >;
};

export type DesktopIpcServices = {
  readonly live?: ReturnType<typeof createLiveMoments>;
  readonly capture: DesktopCaptureSupervisor;
  readonly plaud: PlaudDesktopBridge;
  readonly credentials: DesktopCredentialStore;
  readonly workspace?: DesktopWorkspaceService;
};

function unavailableError(operation: string): DesktopWorkspaceError {
  return {
    kind: "unavailable",
    message: `Desktop workspace service is not wired for ${operation}`,
  };
}

export type DesktopIpcHandlerTable = {
  readonly [K in DesktopIpcInvokeChannel]: (
    payload: unknown,
  ) =>
    | DesktopIpcChannelMap[K]["response"]
    | Promise<DesktopIpcChannelMap[K]["response"]>;
};

export function createDesktopIpcHandlerTable(
  services: DesktopIpcServices,
): DesktopIpcHandlerTable {
  return {
    [IPC_CHANNELS.captureScreenshot]: (payload) =>
      services.live?.handlers.captureScreenshot(payload) ?? liveUnavailable(),
    [IPC_CHANNELS.captureScreenForDraw]: (payload) =>
      services.live?.handlers.captureScreenForDraw(payload) ??
      liveUnavailable(),
    [IPC_CHANNELS.saveAnnotatedScreenshot]: (payload) =>
      services.live?.handlers.saveAnnotatedScreenshot(payload) ??
      liveUnavailable(),
    [IPC_CHANNELS.addQuickNote]: (payload) =>
      services.live?.handlers.addQuickNote(payload) ?? liveUnavailable(),
    [IPC_CHANNELS.addBookmark]: (payload) =>
      services.live?.handlers.addBookmark(payload) ?? liveUnavailable(),
    [IPC_CHANNELS.addActionMarker]: (payload) =>
      services.live?.handlers.addActionMarker(payload) ?? liveUnavailable(),
    [IPC_CHANNELS.listMoments]: (payload) =>
      services.live?.handlers.listMoments(payload) ?? liveUnavailable(),
    [IPC_CHANNELS.deleteMoment]: (payload) =>
      services.live?.handlers.deleteMoment(payload) ?? liveUnavailable(),
    [IPC_CHANNELS.copyMomentImage]: (payload) =>
      services.live?.handlers.copyMomentImage(payload) ?? liveUnavailable(),
    [IPC_CHANNELS.setHudContentProtection]: (payload) =>
      services.live?.handlers.setHudContentProtection(payload) ??
      liveUnavailable(),
    [IPC_CHANNELS.resizeHud]: (payload) =>
      services.live?.handlers.resizeHud(payload) ?? liveUnavailable(),
    [IPC_CHANNELS.openDrawOverlay]: (payload) =>
      services.live?.handlers.openDrawOverlay(payload) ?? liveUnavailable(),
    [IPC_CHANNELS.closeDrawOverlay]: (payload) =>
      services.live?.handlers.closeDrawOverlay(payload) ?? liveUnavailable(),
    [IPC_CHANNELS.captureGetState]: () => services.capture.getState(),

    [IPC_CHANNELS.captureGetStartupRecovery]: () =>
      services.capture.getStartupRecovery(),

    [IPC_CHANNELS.captureStart]: (payload) => {
      const parsed = parseStartCapturePayload(payload);
      if (!parsed.ok) return parsed;
      return services.capture.startRecording(parsed.value);
    },

    [IPC_CHANNELS.captureStop]: () => services.capture.stopRecording(),

    [IPC_CHANNELS.captureRecover]: () =>
      services.capture.recoverInterruptedSessions(),

    [IPC_CHANNELS.recordingsList]: () => {
      if (services.workspace === undefined) {
        return err(unavailableError("recordings:list"));
      }
      return services.workspace.listRecordings();
    },

    [IPC_CHANNELS.recordingsGet]: (payload) => {
      const parsed = parseRecordingIdPayload(payload);
      if (!parsed.ok) return parsed;
      if (services.workspace === undefined) {
        return err(unavailableError("recordings:get"));
      }
      return services.workspace.getRecording(parsed.value.recordingId);
    },

    [IPC_CHANNELS.recordingsSearch]: (payload) => {
      const parsed = parseSearchRecordingsPayload(payload);
      if (!parsed.ok) return parsed;
      if (services.workspace === undefined) {
        return err(unavailableError("recordings:search"));
      }
      return services.workspace.searchRecordings(parsed.value);
    },

    [IPC_CHANNELS.recordingsUpdateTitle]: (payload) => {
      const parsed = parseUpdateRecordingTitlePayload(payload);
      if (!parsed.ok) return parsed;
      if (services.workspace === undefined) {
        return err(unavailableError("recordings:updateTitle"));
      }
      return services.workspace.updateRecordingTitle(
        parsed.value.recordingId,
        parsed.value.title,
      );
    },

    [IPC_CHANNELS.recordingsSaveScratchpad]: (payload) => {
      const parsed = parseSaveScratchpadPayload(payload);
      if (!parsed.ok) return parsed;
      if (services.workspace === undefined) {
        return err(unavailableError("recordings:saveScratchpad"));
      }
      return services.workspace.saveScratchpad(
        parsed.value.recordingId,
        parsed.value.markdownText,
      );
    },

    [IPC_CHANNELS.recordingsSetPolicy]: (payload) => {
      const parsed = parseSetRecordingPolicyPayload(payload);
      if (!parsed.ok) return parsed;
      if (services.workspace === undefined) {
        return err(unavailableError("recordings:setPolicy"));
      }
      return services.workspace.setRecordingPolicy(
        parsed.value.recordingId,
        parsed.value.policy,
      );
    },

    [IPC_CHANNELS.recordingsDelete]: (payload) => {
      const parsed = parseDeleteRecordingPayload(payload);
      if (!parsed.ok) return parsed;
      if (services.workspace === undefined) {
        return err(unavailableError("recordings:delete"));
      }
      return services.workspace.deleteRecording(
        parsed.value.recordingId,
        parsed.value.confirmed,
      );
    },

    [IPC_CHANNELS.recordingsRenameSpeaker]: (payload) => {
      const parsed = parseRenameSpeakerPayload(payload);
      if (!parsed.ok) return parsed;
      if (services.workspace === undefined) {
        return err(unavailableError("recordings:renameSpeaker"));
      }
      return services.workspace.renameSpeaker(parsed.value);
    },

    [IPC_CHANNELS.recordingsReadAudioBlob]: (payload) => {
      const parsed = parseReadAudioBlobPayload(payload);
      if (!parsed.ok) return parsed;
      if (services.workspace === undefined) {
        return err(unavailableError("recordings:readAudioBlob"));
      }
      return services.workspace.readAudioBlob(parsed.value);
    },

    [IPC_CHANNELS.providersList]: () => {
      if (services.workspace === undefined) {
        return err(unavailableError("providers:list"));
      }
      return services.workspace.listProviders();
    },

    [IPC_CHANNELS.providersGetRouting]: () => {
      if (services.workspace === undefined) {
        return err(unavailableError("providers:getRouting"));
      }
      return services.workspace.getProviderRouting();
    },

    [IPC_CHANNELS.providersSetRouting]: (payload) => {
      const parsed = parseSetProviderRoutingPayload(payload);
      if (!parsed.ok) return parsed;
      if (services.workspace === undefined) {
        return err(unavailableError("providers:setRouting"));
      }
      return services.workspace.setProviderRouting(parsed.value);
    },

    [IPC_CHANNELS.minutesGenerate]: (payload) => {
      const parsed = parseGenerateMinutesPayload(payload);
      if (!parsed.ok) return parsed;
      if (services.workspace === undefined) {
        return err(unavailableError("minutes:generate"));
      }
      return services.workspace.generateMinutes(parsed.value);
    },

    [IPC_CHANNELS.queueStatus]: () => {
      if (services.workspace === undefined) {
        return err(unavailableError("queue:status"));
      }
      return services.workspace.getQueueStatus();
    },

    [IPC_CHANNELS.plaudScan]: () => services.plaud.scanDevices(),

    [IPC_CHANNELS.plaudProbe]: () => services.plaud.probeDevice(),

    [IPC_CHANNELS.plaudBootstrapKeys]: (payload) => {
      const parsed = parsePlaudBootstrapPayload(payload);
      if (!parsed.ok) return parsed;
      return services.plaud.bootstrapProtocolV20Keys(
        parsed.value.deviceId,
        parsed.value.userToken,
        parsed.value.apiBase !== undefined
          ? { apiBase: parsed.value.apiBase }
          : undefined,
      );
    },

    [IPC_CHANNELS.plaudPair]: (payload) => {
      const parsed = parsePlaudDeviceProtocolPayload(payload);
      if (!parsed.ok) return parsed;
      return services.plaud.pairDevice(
        parsed.value.deviceId,
        parsed.value.protocol,
      );
    },

    [IPC_CHANNELS.plaudStatus]: (payload) => {
      const parsed = parsePlaudDeviceProtocolPayload(payload);
      if (!parsed.ok) return parsed;
      return services.plaud.getDeviceStatus(
        parsed.value.deviceId,
        parsed.value.protocol,
      );
    },

    [IPC_CHANNELS.plaudList]: (payload) => {
      const parsed = parsePlaudDeviceProtocolPayload(payload);
      if (!parsed.ok) return parsed;
      return services.plaud.listRecordings(
        parsed.value.deviceId,
        parsed.value.protocol,
      );
    },

    [IPC_CHANNELS.plaudSync]: (payload) => {
      const parsed = parsePlaudSyncPayload(payload);
      if (!parsed.ok) return parsed;
      return services.plaud.syncRecording(
        parsed.value.deviceId,
        parsed.value.sessionId,
        {
          ...(parsed.value.protocol !== undefined
            ? { protocol: parsed.value.protocol }
            : {}),
          ...(parsed.value.fileSize !== undefined
            ? { fileSize: parsed.value.fileSize }
            : {}),
          ...(parsed.value.title !== undefined
            ? { title: parsed.value.title }
            : {}),
        },
      );
    },

    [IPC_CHANNELS.plaudSyncAll]: (payload) => {
      const parsed = parsePlaudDeviceProtocolPayload(payload);
      if (!parsed.ok) return parsed;
      return services.plaud.syncAllNewRecordings(
        parsed.value.deviceId,
        parsed.value.protocol !== undefined
          ? { protocol: parsed.value.protocol }
          : undefined,
      );
    },

    [IPC_CHANNELS.plaudDelete]: (payload) => {
      const parsed = parsePlaudDeletePayload(payload);
      if (!parsed.ok) return parsed;
      return services.plaud.deleteFromDevice(
        parsed.value.deviceId,
        parsed.value.sessionId,
        parsed.value.confirmed,
        parsed.value.verifiedBackupPath,
        parsed.value.protocol,
      );
    },

    [IPC_CHANNELS.plaudImportFile]: (payload) => {
      const parsed = parsePlaudImportPayload(payload);
      if (!parsed.ok) return parsed;
      return services.plaud.importPlaudOggFile(
        parsed.value.filePath,
        parsed.value.title !== undefined
          ? { title: parsed.value.title }
          : undefined,
      );
    },

    [IPC_CHANNELS.plaudImportExport]: (payload) => {
      const parsed = parsePlaudImportExportPayload(payload);
      if (!parsed.ok) return parsed;
      return services.plaud.importPlaudExport(parsed.value);
    },

    [IPC_CHANNELS.plaudPickExportSource]: () => {
      if (services.workspace === undefined) {
        return err(unavailableError("plaud:pickExportSource"));
      }
      return services.workspace.pickPlaudExportSource();
    },

    [IPC_CHANNELS.credentialsListStatuses]: () =>
      services.credentials.listStatuses(),

    [IPC_CHANNELS.credentialsSet]: (payload) => {
      const parsed = parseCredentialSetPayload(payload);
      if (!parsed.ok) return parsed;
      return services.credentials.setCredential(
        parsed.value.providerId,
        parsed.value.secret,
      );
    },

    [IPC_CHANNELS.credentialsClear]: (payload) => {
      const parsed = parseCredentialClearPayload(payload);
      if (!parsed.ok) return parsed;
      return services.credentials.clearCredential(parsed.value.providerId);
    },

    [IPC_CHANNELS.windowOpenWorkspace]: () => {
      if (services.workspace === undefined) {
        return err(unavailableError("window:openWorkspace"));
      }
      return services.workspace.openWorkspaceWindow();
    },
  };
}

const ALL_INVOKE_CHANNELS: readonly DesktopIpcInvokeChannel[] = [
  IPC_CHANNELS.captureScreenshot,
  IPC_CHANNELS.captureScreenForDraw,
  IPC_CHANNELS.saveAnnotatedScreenshot,
  IPC_CHANNELS.addQuickNote,
  IPC_CHANNELS.addBookmark,
  IPC_CHANNELS.addActionMarker,
  IPC_CHANNELS.listMoments,
  IPC_CHANNELS.deleteMoment,
  IPC_CHANNELS.copyMomentImage,
  IPC_CHANNELS.setHudContentProtection,
  IPC_CHANNELS.resizeHud,
  IPC_CHANNELS.openDrawOverlay,
  IPC_CHANNELS.closeDrawOverlay,

  IPC_CHANNELS.captureGetState,
  IPC_CHANNELS.captureGetStartupRecovery,
  IPC_CHANNELS.captureStart,
  IPC_CHANNELS.captureStop,
  IPC_CHANNELS.captureRecover,
  IPC_CHANNELS.recordingsList,
  IPC_CHANNELS.recordingsGet,
  IPC_CHANNELS.recordingsSearch,
  IPC_CHANNELS.recordingsUpdateTitle,
  IPC_CHANNELS.recordingsSaveScratchpad,
  IPC_CHANNELS.recordingsSetPolicy,
  IPC_CHANNELS.recordingsDelete,
  IPC_CHANNELS.recordingsRenameSpeaker,
  IPC_CHANNELS.recordingsReadAudioBlob,
  IPC_CHANNELS.providersList,
  IPC_CHANNELS.providersGetRouting,
  IPC_CHANNELS.providersSetRouting,
  IPC_CHANNELS.minutesGenerate,
  IPC_CHANNELS.queueStatus,
  IPC_CHANNELS.plaudScan,
  IPC_CHANNELS.plaudProbe,
  IPC_CHANNELS.plaudBootstrapKeys,
  IPC_CHANNELS.plaudPair,
  IPC_CHANNELS.plaudStatus,
  IPC_CHANNELS.plaudList,
  IPC_CHANNELS.plaudSync,
  IPC_CHANNELS.plaudSyncAll,
  IPC_CHANNELS.plaudDelete,
  IPC_CHANNELS.plaudImportFile,
  IPC_CHANNELS.plaudImportExport,
  IPC_CHANNELS.plaudPickExportSource,
  IPC_CHANNELS.credentialsListStatuses,
  IPC_CHANNELS.credentialsSet,
  IPC_CHANNELS.credentialsClear,
  IPC_CHANNELS.windowOpenWorkspace,
];

export function registerDesktopIpcHandlers(
  ipcMain: IpcMainLike,
  services: DesktopIpcServices,
): readonly DesktopIpcInvokeChannel[] {
  const table = createDesktopIpcHandlerTable(services);
  for (const channel of ALL_INVOKE_CHANNELS) {
    const handler = table[channel];
    ipcMain.handle(channel, (_event, payload) => handler(payload));
  }
  return [...ALL_INVOKE_CHANNELS];
}
