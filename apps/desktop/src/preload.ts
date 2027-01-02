import type { MomentEvent } from "./moment-contract";
import { contextBridge, ipcRenderer } from "electron";
import type { CaptureTelemetryEvent } from "./capture/types";
import {
  createBeforeQuitFlushLifecycle,
  IPC_CHANNELS,
  type DesktopIpcChannelMap,
  type DesktopIpcInvokeChannel,
  type DesktopPreloadApi,
} from "./ipc-contract";

function invokeTyped<K extends DesktopIpcInvokeChannel>(
  channel: K,
  ...args: DesktopIpcChannelMap[K]["request"] extends undefined
    ? []
    : [payload: DesktopIpcChannelMap[K]["request"]]
): Promise<DesktopIpcChannelMap[K]["response"]> {
  return ipcRenderer.invoke(channel, ...args);
}

const desktopApi: DesktopPreloadApi = {
  lifecycle: createBeforeQuitFlushLifecycle(ipcRenderer),
  moments: {
    captureScreenshot: (payload) =>
      invokeTyped(IPC_CHANNELS.captureScreenshot, payload),
    captureScreenForDraw: () => invokeTyped(IPC_CHANNELS.captureScreenForDraw),
    saveAnnotatedScreenshot: (payload) =>
      invokeTyped(IPC_CHANNELS.saveAnnotatedScreenshot, payload),
    addQuickNote: (payload) => invokeTyped(IPC_CHANNELS.addQuickNote, payload),
    addBookmark: (payload) => invokeTyped(IPC_CHANNELS.addBookmark, payload),
    addActionMarker: (payload) =>
      invokeTyped(IPC_CHANNELS.addActionMarker, payload),
    listMoments: (payload) => invokeTyped(IPC_CHANNELS.listMoments, payload),
    deleteMoment: (payload) => invokeTyped(IPC_CHANNELS.deleteMoment, payload),
    copyMomentImage: (payload) =>
      invokeTyped(IPC_CHANNELS.copyMomentImage, payload),
    onMomentAdded(listener) {
      const wrapped = (_event: unknown, event: MomentEvent) => listener(event);
      ipcRenderer.on(IPC_CHANNELS.momentAdded, wrapped);
      return () => {
        ipcRenderer.removeListener(IPC_CHANNELS.momentAdded, wrapped);
      };
    },
  },
  hud: {
    setHudContentProtection: (payload) =>
      invokeTyped(IPC_CHANNELS.setHudContentProtection, payload),
    resizeHud: (payload) => invokeTyped(IPC_CHANNELS.resizeHud, payload),
    openDrawOverlay: () => invokeTyped(IPC_CHANNELS.openDrawOverlay),
    closeDrawOverlay: () => invokeTyped(IPC_CHANNELS.closeDrawOverlay),
  },
  version: "0.1.0",
  capture: {
    getState: () => invokeTyped(IPC_CHANNELS.captureGetState),
    getStartupRecovery: () =>
      invokeTyped(IPC_CHANNELS.captureGetStartupRecovery),
    start: (payload) => invokeTyped(IPC_CHANNELS.captureStart, payload),
    stop: () => invokeTyped(IPC_CHANNELS.captureStop),
    recover: () => invokeTyped(IPC_CHANNELS.captureRecover),
    onTelemetry: (listener: (event: CaptureTelemetryEvent) => void) => {
      const wrapped = (_ipcEvent: unknown, event: CaptureTelemetryEvent) => {
        listener(event);
      };
      ipcRenderer.on(IPC_CHANNELS.captureTelemetry, wrapped);
      return () => {
        ipcRenderer.removeListener(IPC_CHANNELS.captureTelemetry, wrapped);
      };
    },
  },
  recordings: {
    list: () => invokeTyped(IPC_CHANNELS.recordingsList),
    get: (payload) => invokeTyped(IPC_CHANNELS.recordingsGet, payload),
    search: (payload) => invokeTyped(IPC_CHANNELS.recordingsSearch, payload),
    updateTitle: (payload) =>
      invokeTyped(IPC_CHANNELS.recordingsUpdateTitle, payload),
    saveScratchpad: (payload) =>
      invokeTyped(IPC_CHANNELS.recordingsSaveScratchpad, payload),
    setPolicy: (payload) =>
      invokeTyped(IPC_CHANNELS.recordingsSetPolicy, payload),
    deleteRecording: (payload) =>
      invokeTyped(IPC_CHANNELS.recordingsDelete, payload),
    renameSpeaker: (payload) =>
      invokeTyped(IPC_CHANNELS.recordingsRenameSpeaker, payload),
    readAudioBlob: (payload) =>
      invokeTyped(IPC_CHANNELS.recordingsReadAudioBlob, payload),
  },
  providers: {
    list: () => invokeTyped(IPC_CHANNELS.providersList),
    getRouting: () => invokeTyped(IPC_CHANNELS.providersGetRouting),
    setRouting: (payload) =>
      invokeTyped(IPC_CHANNELS.providersSetRouting, payload),
  },
  minutes: {
    generate: (payload) => invokeTyped(IPC_CHANNELS.minutesGenerate, payload),
  },
  queue: {
    status: () => invokeTyped(IPC_CHANNELS.queueStatus),
  },
  plaud: {
    scan: () => invokeTyped(IPC_CHANNELS.plaudScan),
    probe: () => invokeTyped(IPC_CHANNELS.plaudProbe),
    bootstrapKeys: (payload) =>
      invokeTyped(IPC_CHANNELS.plaudBootstrapKeys, payload),
    pair: (payload) => invokeTyped(IPC_CHANNELS.plaudPair, payload),
    status: (payload) => invokeTyped(IPC_CHANNELS.plaudStatus, payload),
    list: (payload) => invokeTyped(IPC_CHANNELS.plaudList, payload),
    sync: (payload) => invokeTyped(IPC_CHANNELS.plaudSync, payload),
    syncAll: (payload) => invokeTyped(IPC_CHANNELS.plaudSyncAll, payload),
    deleteFromDevice: (payload) =>
      invokeTyped(IPC_CHANNELS.plaudDelete, payload),
    importFile: (payload) => invokeTyped(IPC_CHANNELS.plaudImportFile, payload),
    importExport: (payload) =>
      invokeTyped(IPC_CHANNELS.plaudImportExport, payload),
    pickExportSource: () => invokeTyped(IPC_CHANNELS.plaudPickExportSource),
  },
  credentials: {
    listStatuses: () => invokeTyped(IPC_CHANNELS.credentialsListStatuses),
    set: (payload) => invokeTyped(IPC_CHANNELS.credentialsSet, payload),
    clear: (payload) => invokeTyped(IPC_CHANNELS.credentialsClear, payload),
  },
  window: {
    openWorkspace: () => invokeTyped(IPC_CHANNELS.windowOpenWorkspace),
  },
};

contextBridge.exposeInMainWorld("cominutes", desktopApi);
contextBridge.exposeInMainWorld("cominutesDesktop", desktopApi);
