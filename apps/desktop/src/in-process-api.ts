import type { CaptureTelemetryEvent } from "./capture/types";
import {
  IPC_CHANNELS,
  createDesktopIpcHandlerTable,
  type DesktopIpcServices,
  type DesktopPreloadApi,
} from "./ipc";

export type InProcessDesktopBridge = {
  readonly api: DesktopPreloadApi;
  readonly flushBeforeQuit: () => Promise<void>;
  readonly emitTelemetry: (event: CaptureTelemetryEvent) => void;
};

export function createInProcessPreloadApi(
  services: DesktopIpcServices,
): InProcessDesktopBridge {
  const table = createDesktopIpcHandlerTable(services);
  const quitHandlers = new Set<() => Promise<void>>();
  const telemetryListeners = new Set<(event: CaptureTelemetryEvent) => void>();

  return {
    api: {
      moments: {
        captureScreenshot: (payload) =>
          Promise.resolve(table[IPC_CHANNELS.captureScreenshot](payload)),
        captureScreenForDraw: () =>
          Promise.resolve(table[IPC_CHANNELS.captureScreenForDraw](undefined)),
        saveAnnotatedScreenshot: (payload) =>
          Promise.resolve(table[IPC_CHANNELS.saveAnnotatedScreenshot](payload)),
        addQuickNote: (payload) =>
          Promise.resolve(table[IPC_CHANNELS.addQuickNote](payload)),
        addBookmark: (payload) =>
          Promise.resolve(table[IPC_CHANNELS.addBookmark](payload)),
        addActionMarker: (payload) =>
          Promise.resolve(table[IPC_CHANNELS.addActionMarker](payload)),
        listMoments: (payload) =>
          Promise.resolve(table[IPC_CHANNELS.listMoments](payload)),
        deleteMoment: (payload) =>
          Promise.resolve(table[IPC_CHANNELS.deleteMoment](payload)),
        copyMomentImage: (payload) =>
          Promise.resolve(table[IPC_CHANNELS.copyMomentImage](payload)),
        onMomentAdded: (listener) =>
          services.live?.onMomentAdded(listener) ?? (() => {}),
      },
      hud: {
        setHudContentProtection: (payload) =>
          Promise.resolve(table[IPC_CHANNELS.setHudContentProtection](payload)),
        resizeHud: (payload) =>
          Promise.resolve(table[IPC_CHANNELS.resizeHud](payload)),
        openDrawOverlay: () =>
          Promise.resolve(table[IPC_CHANNELS.openDrawOverlay](undefined)),
        closeDrawOverlay: () =>
          Promise.resolve(table[IPC_CHANNELS.closeDrawOverlay](undefined)),
      },
      version: "0.1.0",
      lifecycle: {
        onBeforeQuitFlush(handler) {
          quitHandlers.add(handler);
          return () => {
            quitHandlers.delete(handler);
          };
        },
      },
      capture: {
        getState: () =>
          Promise.resolve(table[IPC_CHANNELS.captureGetState](undefined)),
        getStartupRecovery: () =>
          Promise.resolve(
            table[IPC_CHANNELS.captureGetStartupRecovery](undefined),
          ),
        start: (payload) =>
          Promise.resolve(table[IPC_CHANNELS.captureStart](payload)),
        stop: () => Promise.resolve(table[IPC_CHANNELS.captureStop](undefined)),
        recover: () =>
          Promise.resolve(table[IPC_CHANNELS.captureRecover](undefined)),
        onTelemetry(listener) {
          telemetryListeners.add(listener);
          return () => {
            telemetryListeners.delete(listener);
          };
        },
      },
      recordings: {
        list: () =>
          Promise.resolve(table[IPC_CHANNELS.recordingsList](undefined)),
        get: (payload) =>
          Promise.resolve(table[IPC_CHANNELS.recordingsGet](payload)),
        search: (payload) =>
          Promise.resolve(table[IPC_CHANNELS.recordingsSearch](payload)),
        updateTitle: (payload) =>
          Promise.resolve(table[IPC_CHANNELS.recordingsUpdateTitle](payload)),
        saveScratchpad: (payload) =>
          Promise.resolve(
            table[IPC_CHANNELS.recordingsSaveScratchpad](payload),
          ),
        setPolicy: (payload) =>
          Promise.resolve(table[IPC_CHANNELS.recordingsSetPolicy](payload)),
        deleteRecording: (payload) =>
          Promise.resolve(table[IPC_CHANNELS.recordingsDelete](payload)),
        renameSpeaker: (payload) =>
          Promise.resolve(table[IPC_CHANNELS.recordingsRenameSpeaker](payload)),
        readAudioBlob: (payload) =>
          Promise.resolve(table[IPC_CHANNELS.recordingsReadAudioBlob](payload)),
      },
      providers: {
        list: () =>
          Promise.resolve(table[IPC_CHANNELS.providersList](undefined)),
        getRouting: () =>
          Promise.resolve(table[IPC_CHANNELS.providersGetRouting](undefined)),
        setRouting: (payload) =>
          Promise.resolve(table[IPC_CHANNELS.providersSetRouting](payload)),
      },
      minutes: {
        generate: (payload) =>
          Promise.resolve(table[IPC_CHANNELS.minutesGenerate](payload)),
      },
      queue: {
        status: () =>
          Promise.resolve(table[IPC_CHANNELS.queueStatus](undefined)),
      },
      plaud: {
        scan: () => Promise.resolve(table[IPC_CHANNELS.plaudScan](undefined)),
        probe: () => Promise.resolve(table[IPC_CHANNELS.plaudProbe](undefined)),
        bootstrapKeys: (payload) =>
          Promise.resolve(table[IPC_CHANNELS.plaudBootstrapKeys](payload)),
        pair: (payload) =>
          Promise.resolve(table[IPC_CHANNELS.plaudPair](payload)),
        status: (payload) =>
          Promise.resolve(table[IPC_CHANNELS.plaudStatus](payload)),
        list: (payload) =>
          Promise.resolve(table[IPC_CHANNELS.plaudList](payload)),
        sync: (payload) =>
          Promise.resolve(table[IPC_CHANNELS.plaudSync](payload)),
        syncAll: (payload) =>
          Promise.resolve(table[IPC_CHANNELS.plaudSyncAll](payload)),
        deleteFromDevice: (payload) =>
          Promise.resolve(table[IPC_CHANNELS.plaudDelete](payload)),
        importFile: (payload) =>
          Promise.resolve(table[IPC_CHANNELS.plaudImportFile](payload)),
        importExport: (payload) =>
          Promise.resolve(table[IPC_CHANNELS.plaudImportExport](payload)),
        pickExportSource: () =>
          Promise.resolve(table[IPC_CHANNELS.plaudPickExportSource](undefined)),
      },
      credentials: {
        listStatuses: () =>
          Promise.resolve(
            table[IPC_CHANNELS.credentialsListStatuses](undefined),
          ),
        set: (payload) =>
          Promise.resolve(table[IPC_CHANNELS.credentialsSet](payload)),
        clear: (payload) =>
          Promise.resolve(table[IPC_CHANNELS.credentialsClear](payload)),
      },
      window: {
        openWorkspace: () =>
          Promise.resolve(table[IPC_CHANNELS.windowOpenWorkspace](undefined)),
      },
    },
    async flushBeforeQuit() {
      await Promise.allSettled(
        Array.from(quitHandlers, (handler) => handler()),
      );
    },
    emitTelemetry(event) {
      for (const listener of telemetryListeners) {
        listener(event);
      }
    },
  };
}
