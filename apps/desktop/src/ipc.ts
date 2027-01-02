import type { DesktopCaptureSupervisor } from "./capture/index";
import type { DesktopCredentialStore } from "./credentials/index";
import {
  IPC_CHANNELS,
  parseCredentialClearPayload,
  parseCredentialSetPayload,
  parsePlaudBootstrapPayload,
  parsePlaudDeletePayload,
  parsePlaudDeviceProtocolPayload,
  parsePlaudImportExportPayload,
  parsePlaudImportPayload,
  parsePlaudSyncPayload,
  parseStartCapturePayload,
  type DesktopIpcChannelMap,
  type DesktopIpcInvokeChannel,
} from "./ipc-contract";
import type { PlaudDesktopBridge } from "./plaud/index";

export {
  IPC_CHANNELS,
  parseCredentialClearPayload,
  parseCredentialSetPayload,
  parsePlaudBootstrapPayload,
  parsePlaudDeletePayload,
  parsePlaudDeviceProtocolPayload,
  parsePlaudImportExportPayload,
  parsePlaudImportPayload,
  parsePlaudSyncPayload,
  parseStartCapturePayload,
  type CredentialClearIpcPayload,
  type CredentialSetIpcPayload,
  type DesktopIpcChannelMap,
  type DesktopIpcInvokeChannel,
  type DesktopPreloadApi,
  type IpcChannelName,
  type IpcValidationError,
  type PlaudBootstrapIpcPayload,
  type PlaudDeleteIpcPayload,
  type PlaudDeviceProtocolIpcPayload,
  type PlaudImportExportIpcPayload,
  type PlaudImportFileIpcPayload,
  type PlaudSyncAllIpcPayload,
  type PlaudSyncIpcPayload,
  type StartCaptureIpcPayload,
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

export type IpcMainLike = {
  readonly handle: (
    channel: string,
    listener: (event: unknown, ...args: unknown[]) => unknown,
  ) => void;
};

export type DesktopIpcServices = {
  readonly capture: DesktopCaptureSupervisor;
  readonly plaud: PlaudDesktopBridge;
  readonly credentials: DesktopCredentialStore;
};

export function registerDesktopIpcHandlers(
  ipcMain: IpcMainLike,
  services: DesktopIpcServices,
): readonly DesktopIpcInvokeChannel[] {
  const registered: DesktopIpcInvokeChannel[] = [];

  function register<K extends DesktopIpcInvokeChannel>(
    channel: K,
    handler: (
      payload: unknown,
    ) =>
      | DesktopIpcChannelMap[K]["response"]
      | Promise<DesktopIpcChannelMap[K]["response"]>,
  ): void {
    registered.push(channel);
    ipcMain.handle(channel, (_event, payload) => handler(payload));
  }

  register(IPC_CHANNELS.captureGetState, () => services.capture.getState());

  register(IPC_CHANNELS.captureGetStartupRecovery, () =>
    services.capture.getStartupRecovery(),
  );

  register(IPC_CHANNELS.captureStart, (payload) => {
    const parsed = parseStartCapturePayload(payload);
    if (!parsed.ok) return parsed;
    return services.capture.startRecording(parsed.value);
  });

  register(IPC_CHANNELS.captureStop, () => services.capture.stopRecording());

  register(IPC_CHANNELS.captureRecover, () =>
    services.capture.recoverInterruptedSessions(),
  );

  register(IPC_CHANNELS.plaudScan, () => services.plaud.scanDevices());

  register(IPC_CHANNELS.plaudProbe, () => services.plaud.probeDevice());

  register(IPC_CHANNELS.plaudBootstrapKeys, (payload) => {
    const parsed = parsePlaudBootstrapPayload(payload);
    if (!parsed.ok) return parsed;
    return services.plaud.bootstrapProtocolV20Keys(
      parsed.value.deviceId,
      parsed.value.userToken,
      parsed.value.apiBase !== undefined
        ? { apiBase: parsed.value.apiBase }
        : undefined,
    );
  });

  register(IPC_CHANNELS.plaudPair, (payload) => {
    const parsed = parsePlaudDeviceProtocolPayload(payload);
    if (!parsed.ok) return parsed;
    return services.plaud.pairDevice(
      parsed.value.deviceId,
      parsed.value.protocol,
    );
  });

  register(IPC_CHANNELS.plaudStatus, (payload) => {
    const parsed = parsePlaudDeviceProtocolPayload(payload);
    if (!parsed.ok) return parsed;
    return services.plaud.getDeviceStatus(
      parsed.value.deviceId,
      parsed.value.protocol,
    );
  });

  register(IPC_CHANNELS.plaudList, (payload) => {
    const parsed = parsePlaudDeviceProtocolPayload(payload);
    if (!parsed.ok) return parsed;
    return services.plaud.listRecordings(
      parsed.value.deviceId,
      parsed.value.protocol,
    );
  });

  register(IPC_CHANNELS.plaudSync, (payload) => {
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
  });

  register(IPC_CHANNELS.plaudSyncAll, (payload) => {
    const parsed = parsePlaudDeviceProtocolPayload(payload);
    if (!parsed.ok) return parsed;
    return services.plaud.syncAllNewRecordings(
      parsed.value.deviceId,
      parsed.value.protocol !== undefined
        ? { protocol: parsed.value.protocol }
        : undefined,
    );
  });

  register(IPC_CHANNELS.plaudDelete, (payload) => {
    const parsed = parsePlaudDeletePayload(payload);
    if (!parsed.ok) return parsed;
    return services.plaud.deleteFromDevice(
      parsed.value.deviceId,
      parsed.value.sessionId,
      parsed.value.confirmed,
      parsed.value.verifiedBackupPath,
      parsed.value.protocol,
    );
  });

  register(IPC_CHANNELS.plaudImportFile, (payload) => {
    const parsed = parsePlaudImportPayload(payload);
    if (!parsed.ok) return parsed;
    return services.plaud.importPlaudOggFile(
      parsed.value.filePath,
      parsed.value.title !== undefined
        ? { title: parsed.value.title }
        : undefined,
    );
  });

  register(IPC_CHANNELS.plaudImportExport, (payload) => {
    const parsed = parsePlaudImportExportPayload(payload);
    if (!parsed.ok) return parsed;
    return services.plaud.importPlaudExport(parsed.value);
  });

  register(IPC_CHANNELS.credentialsListStatuses, () =>
    services.credentials.listStatuses(),
  );

  register(IPC_CHANNELS.credentialsSet, (payload) => {
    const parsed = parseCredentialSetPayload(payload);
    if (!parsed.ok) return parsed;
    return services.credentials.setCredential(
      parsed.value.providerId,
      parsed.value.secret,
    );
  });

  register(IPC_CHANNELS.credentialsClear, (payload) => {
    const parsed = parseCredentialClearPayload(payload);
    if (!parsed.ok) return parsed;
    return services.credentials.clearCredential(parsed.value.providerId);
  });

  return registered;
}
