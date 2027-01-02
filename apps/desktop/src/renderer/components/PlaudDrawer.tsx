import { useState } from "react";
import {
  ActionButton,
  DesignTokens,
  SlideOverDrawer,
  resolvePalette,
  type ColorMode,
} from "@cominutes/ui";
import type { DesktopPreloadApi } from "../../ipc-contract";
import type { PlaudExportImportOutcome } from "../../plaud/export-importer";
import type {
  PlaudDeviceRecording,
  PlaudDeviceStatus,
  PlaudDiscoveredDevice,
  PlaudProtocolOverride,
} from "../../plaud/types";

export type PlaudDrawerProps = {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly api: DesktopPreloadApi;
  readonly onVaultUpdated: (preferredRecordingId?: string) => Promise<void>;
  readonly mode: ColorMode;
};

type PlaudTab = "export" | "ble";

export function PlaudDrawer({
  open,
  onOpenChange,
  api,
  onVaultUpdated,
  mode,
}: PlaudDrawerProps) {
  const palette = resolvePalette(mode);
  const [activeTab, setActiveTab] = useState<PlaudTab>("export");
  const [sourcePath, setSourcePath] = useState("");
  const [includeTrash, setIncludeTrash] = useState(false);
  const [importBusy, setImportBusy] = useState(false);
  const [importReport, setImportReport] = useState<
    PlaudExportImportOutcome | undefined
  >(undefined);
  const [importError, setImportError] = useState<string | undefined>(undefined);

  const [bleDevices, setBleDevices] = useState<
    readonly PlaudDiscoveredDevice[]
  >([]);
  const [selectedDeviceId, setSelectedDeviceId] = useState("");
  const [protocolOverride, setProtocolOverride] = useState<
    "auto" | PlaudProtocolOverride
  >("auto");
  const [deviceStatus, setDeviceStatus] = useState<
    PlaudDeviceStatus | undefined
  >(undefined);
  const [deviceRecordings, setDeviceRecordings] = useState<
    readonly PlaudDeviceRecording[]
  >([]);
  const [backupBySession, setBackupBySession] = useState<
    Readonly<Record<number, string>>
  >({});
  const [deleteConfirmedBySession, setDeleteConfirmedBySession] = useState<
    Readonly<Record<number, boolean>>
  >({});
  const [bleMessage, setBleMessage] = useState<string | undefined>(undefined);
  const [bleBusy, setBleBusy] = useState(false);

  const resolvedProtocol =
    protocolOverride === "auto" ? undefined : protocolOverride;

  const handlePickExport = async (): Promise<void> => {
    const picked = await api.plaud.pickExportSource();
    if (!picked.ok) {
      setImportError(
        "message" in picked.error ? picked.error.message : picked.error.kind,
      );
      return;
    }
    if (!picked.value.canceled && picked.value.sourcePath !== undefined) {
      setSourcePath(picked.value.sourcePath);
      setImportError(undefined);
    }
  };

  const handleRunExportImport = async (): Promise<void> => {
    const trimmed = sourcePath.trim();
    if (trimmed.length === 0) {
      setImportError(
        "Choose a Plaud Export folder, single .zip, or multi-part ZIP folder first.",
      );
      return;
    }
    setImportBusy(true);
    setImportError(undefined);
    const res = await api.plaud.importExport({
      sourcePath: trimmed,
      includeTrash,
    });
    setImportBusy(false);
    if (!res.ok) {
      setImportError(res.error.message);
      return;
    }
    setImportReport(res.value);
    const firstImported = res.value.meetings[0]?.recordingId;
    await onVaultUpdated(firstImported);
  };

  const handleScan = async (): Promise<void> => {
    setBleBusy(true);
    setBleMessage(undefined);
    const res = await api.plaud.scan();
    setBleBusy(false);
    if (!res.ok) {
      setBleMessage(
        "message" in res.error ? res.error.message : res.error.kind,
      );
      return;
    }
    setBleDevices(res.value.devices);
    const first = res.value.devices[0];
    if (first !== undefined && selectedDeviceId.length === 0) {
      setSelectedDeviceId(first.id);
    }
    setBleMessage(
      res.value.devices.length === 0
        ? "No Plaud BLE peripherals found nearby."
        : `Discovered ${res.value.devices.length} Plaud device(s).`,
    );
  };

  const handlePair = async (): Promise<void> => {
    if (selectedDeviceId.trim().length === 0) {
      setBleMessage("Enter or scan a Plaud device ID first.");
      return;
    }
    setBleBusy(true);
    const res = await api.plaud.pair({
      deviceId: selectedDeviceId.trim(),
      ...(resolvedProtocol !== undefined ? { protocol: resolvedProtocol } : {}),
    });
    setBleBusy(false);
    setBleMessage(
      res.ok
        ? `Paired with ${res.value.deviceId}.`
        : "message" in res.error
          ? res.error.message
          : res.error.kind,
    );
  };

  const handleStatus = async (): Promise<void> => {
    if (selectedDeviceId.trim().length === 0) {
      setBleMessage("Enter or scan a Plaud device ID first.");
      return;
    }
    setBleBusy(true);
    const res = await api.plaud.status({
      deviceId: selectedDeviceId.trim(),
      ...(resolvedProtocol !== undefined ? { protocol: resolvedProtocol } : {}),
    });
    setBleBusy(false);
    if (!res.ok) {
      setBleMessage(
        "message" in res.error ? res.error.message : res.error.kind,
      );
      return;
    }
    setDeviceStatus(res.value);
    setBleMessage(
      `Device state: ${res.value.state} (${res.value.recording ? "recording" : "idle"}).`,
    );
  };

  const handleListRecordings = async (): Promise<void> => {
    if (selectedDeviceId.trim().length === 0) {
      setBleMessage("Enter or scan a Plaud device ID first.");
      return;
    }
    setBleBusy(true);
    const res = await api.plaud.list({
      deviceId: selectedDeviceId.trim(),
      ...(resolvedProtocol !== undefined ? { protocol: resolvedProtocol } : {}),
    });
    setBleBusy(false);
    if (!res.ok) {
      setBleMessage(
        "message" in res.error ? res.error.message : res.error.kind,
      );
      return;
    }
    setDeviceRecordings(res.value);
    setBleMessage(`Found ${res.value.length} session(s) on device.`);
  };

  const handlePullSession = async (
    recording: PlaudDeviceRecording,
  ): Promise<void> => {
    setBleBusy(true);
    const res = await api.plaud.sync({
      deviceId: selectedDeviceId.trim(),
      sessionId: recording.sessionId,
      fileSize: recording.fileSize,
      ...(resolvedProtocol !== undefined ? { protocol: resolvedProtocol } : {}),
    });
    setBleBusy(false);
    if (!res.ok) {
      setBleMessage(
        "message" in res.error ? res.error.message : res.error.kind,
      );
      return;
    }
    const backupPath = res.value.verifiedBackupPath;
    if (backupPath !== undefined) {
      setBackupBySession((prev) => ({
        ...prev,
        [recording.sessionId]: backupPath,
      }));
    }
    setBleMessage(
      `Pulled session #${recording.sessionId} (${res.value.byteLength} bytes verified) and queued for local transcription.`,
    );
    await onVaultUpdated(res.value.recordingId);
  };

  const handleSyncAll = async (): Promise<void> => {
    if (selectedDeviceId.trim().length === 0) {
      setBleMessage("Enter or scan a Plaud device ID first.");
      return;
    }
    setBleBusy(true);
    const res = await api.plaud.syncAll({
      deviceId: selectedDeviceId.trim(),
      ...(resolvedProtocol !== undefined ? { protocol: resolvedProtocol } : {}),
    });
    setBleBusy(false);
    if (!res.ok) {
      setBleMessage(
        "message" in res.error ? res.error.message : res.error.kind,
      );
      return;
    }
    setBleMessage(
      `Pulled ${res.value.synced.length} new, skipped ${res.value.skippedSessionIds.length}, failed ${res.value.failed.length}.`,
    );
    await onVaultUpdated(res.value.synced[0]?.recordingId);
  };

  const handleDeleteFromDevice = async (sessionId: number): Promise<void> => {
    const backupPath = backupBySession[sessionId] ?? "";
    const confirmed = deleteConfirmedBySession[sessionId] === true;
    setBleBusy(true);
    const res = await api.plaud.deleteFromDevice({
      deviceId: selectedDeviceId.trim(),
      sessionId,
      confirmed,
      verifiedBackupPath: backupPath,
      ...(resolvedProtocol !== undefined ? { protocol: resolvedProtocol } : {}),
    });
    setBleBusy(false);
    if (!res.ok) {
      setBleMessage(
        "message" in res.error ? res.error.message : res.error.kind,
      );
      return;
    }
    setDeviceRecordings((prev) =>
      prev.filter((item) => item.sessionId !== sessionId),
    );
    setBleMessage(
      `Deleted session #${sessionId} from Plaud after backup verification.`,
    );
  };

  return (
    <SlideOverDrawer
      open={open}
      onOpenChange={onOpenChange}
      title="Plaud Sync & Export"
      description="Pull verified Ogg Opus directly over BLE via vahaah/plaud-link or import Plaud Cloud Export folders and multi-part ZIP archives."
      side="right"
      mode={mode}
    >
      <div className="flex flex-col gap-4">
        <div
          style={{
            backgroundColor: palette.elevated,
            border: `1px solid ${palette.border}`,
            borderRadius: `${DesignTokens.radii.sm}px`,
          }}
          className="grid grid-cols-2 gap-1 p-1"
        >
          <ActionButton
            risk="safe"
            aria-label="Plaud Export Importer Tab"
            onClick={() => setActiveTab("export")}
            style={{
              backgroundColor:
                activeTab === "export" ? palette.surface : "transparent",
              color:
                activeTab === "export"
                  ? palette.textPrimary
                  : palette.textSecondary,
              borderRadius: `${DesignTokens.radii.sm}px`,
            }}
            className="cursor-pointer px-3 py-1.5 text-xs font-medium"
          >
            Plaud Export
          </ActionButton>
          <ActionButton
            risk="safe"
            aria-label="Plaud BLE Hardware Tab"
            onClick={() => setActiveTab("ble")}
            style={{
              backgroundColor:
                activeTab === "ble" ? palette.surface : "transparent",
              color:
                activeTab === "ble"
                  ? palette.textPrimary
                  : palette.textSecondary,
              borderRadius: `${DesignTokens.radii.sm}px`,
            }}
            className="cursor-pointer px-3 py-1.5 text-xs font-medium"
          >
            Plaud BLE Hardware
          </ActionButton>
        </div>

        {activeTab === "export" ? (
          <div className="flex flex-col gap-4">
            <div className="flex flex-col gap-1.5">
              <label
                style={{ color: palette.textSecondary }}
                className="text-xs font-medium"
              >
                Export Directory, Single .zip, or Multi-Part ZIP Folder
              </label>
              <div className="flex items-center gap-2">
                <input
                  aria-label="Plaud export source path"
                  value={sourcePath}
                  onChange={(event) => setSourcePath(event.currentTarget.value)}
                  placeholder="/path/to/Plaud-Export.zip or folder"
                  style={{
                    backgroundColor: palette.canvas,
                    border: `1px solid ${palette.border}`,
                    borderRadius: `${DesignTokens.radii.sm}px`,
                    color: palette.textPrimary,
                    fontFamily: DesignTokens.typography.fontFamily.mono,
                  }}
                  className="flex-1 px-2.5 py-1.5 text-xs outline-none focus:border-indigo-500"
                />
                <ActionButton
                  risk="safe"
                  aria-label="Browse Plaud Export Source"
                  onClick={() => {
                    void handlePickExport();
                  }}
                  style={{
                    backgroundColor: palette.elevated,
                    border: `1px solid ${palette.borderStrong}`,
                    color: palette.textPrimary,
                    borderRadius: `${DesignTokens.radii.sm}px`,
                  }}
                  className="shrink-0 cursor-pointer px-2.5 py-1.5 text-xs font-medium"
                >
                  Browse
                </ActionButton>
              </div>
            </div>

            <label
              style={{
                backgroundColor: palette.elevated,
                border: `1px solid ${palette.border}`,
                borderRadius: `${DesignTokens.radii.sm}px`,
              }}
              className="flex cursor-pointer items-center justify-between gap-2 px-3 py-2 text-xs"
            >
              <div>
                <div className="font-medium">Include Trash</div>
                <div
                  style={{ color: palette.textMuted }}
                  className="text-[11px]"
                >
                  Skipped by default so discarded recordings stay out of your
                  vault.
                </div>
              </div>
              <input
                type="checkbox"
                aria-label="Include Trash"
                checked={includeTrash}
                onChange={(event) =>
                  setIncludeTrash(event.currentTarget.checked)
                }
              />
            </label>

            <ActionButton
              risk="safe"
              aria-label="Run Plaud Export Import"
              disabled={importBusy}
              onClick={() => {
                void handleRunExportImport();
              }}
              style={{
                backgroundColor: palette.interactive.primaryBg,
                color: palette.interactive.primaryFg,
                borderRadius: `${DesignTokens.radii.sm}px`,
              }}
              className="w-full cursor-pointer py-2 text-xs font-medium disabled:opacity-50"
            >
              {importBusy
                ? "Importing Plaud Export..."
                : "Run Plaud Export Import"}
            </ActionButton>

            {importError !== undefined && (
              <div
                data-slot="plaud-import-error"
                style={{
                  backgroundColor: "rgba(239,68,68,0.12)",
                  border: `1px solid ${DesignTokens.accents.recording}`,
                  color: palette.accentText.recording,
                  borderRadius: `${DesignTokens.radii.sm}px`,
                }}
                className="px-3 py-2 text-xs"
              >
                {importError}
              </div>
            )}

            {importReport !== undefined && (
              <div
                data-slot="plaud-import-report"
                style={{
                  backgroundColor: palette.elevated,
                  border: `1px solid ${palette.borderStrong}`,
                  borderRadius: `${DesignTokens.radii.md}px`,
                }}
                className="flex flex-col gap-2 p-3 text-xs"
              >
                <div className="flex items-center justify-between">
                  <span className="font-semibold">Import Complete</span>
                  <span
                    style={{
                      color: palette.accentText.localOnly,
                      fontFamily: DesignTokens.typography.fontFamily.mono,
                    }}
                    className="text-[11px]"
                  >
                    {importReport.layout}
                  </span>
                </div>
                <div
                  style={{
                    color: palette.textSecondary,
                    fontFamily: DesignTokens.typography.fontFamily.mono,
                  }}
                  className="cm-tabular grid grid-cols-2 gap-1.5 text-[11px]"
                >
                  <span>Imported: {importReport.imported}</span>
                  <span>Skipped: {importReport.skipped}</span>
                  <span>Transcripts: {importReport.transcriptsImported}</span>
                  <span>Summaries: {importReport.summariesImported}</span>
                  <span>Split Audio: {importReport.splitAudioReassembled}</span>
                  <span>Errors: {importReport.errors.length}</span>
                </div>
              </div>
            )}
          </div>
        ) : (
          <div className="flex flex-col gap-4">
            <div className="flex flex-wrap items-center gap-2">
              <ActionButton
                risk="safe"
                aria-label="Scan Plaud BLE Devices"
                disabled={bleBusy}
                onClick={() => {
                  void handleScan();
                }}
                style={{
                  backgroundColor: palette.interactive.primaryBg,
                  color: palette.interactive.primaryFg,
                  borderRadius: `${DesignTokens.radii.sm}px`,
                }}
                className="cursor-pointer px-3 py-1.5 text-xs font-medium"
              >
                {bleBusy ? "Working..." : "Scan BLE"}
              </ActionButton>
              <ActionButton
                risk="safe"
                aria-label="Pair Plaud Device"
                disabled={bleBusy}
                onClick={() => {
                  void handlePair();
                }}
                style={{
                  backgroundColor: palette.elevated,
                  border: `1px solid ${palette.borderStrong}`,
                  color: palette.textPrimary,
                  borderRadius: `${DesignTokens.radii.sm}px`,
                }}
                className="cursor-pointer px-2.5 py-1.5 text-xs"
              >
                Pair
              </ActionButton>
              <ActionButton
                risk="safe"
                aria-label="Check Plaud Device Status"
                disabled={bleBusy}
                onClick={() => {
                  void handleStatus();
                }}
                style={{
                  backgroundColor: palette.elevated,
                  border: `1px solid ${palette.borderStrong}`,
                  color: palette.textPrimary,
                  borderRadius: `${DesignTokens.radii.sm}px`,
                }}
                className="cursor-pointer px-2.5 py-1.5 text-xs"
              >
                Status
              </ActionButton>
              <ActionButton
                risk="safe"
                aria-label="List Plaud Device Recordings"
                disabled={bleBusy}
                onClick={() => {
                  void handleListRecordings();
                }}
                style={{
                  backgroundColor: palette.elevated,
                  border: `1px solid ${palette.borderStrong}`,
                  color: palette.textPrimary,
                  borderRadius: `${DesignTokens.radii.sm}px`,
                }}
                className="cursor-pointer px-2.5 py-1.5 text-xs"
              >
                List
              </ActionButton>
              <ActionButton
                risk="safe"
                aria-label="Pull All Plaud Recordings"
                disabled={bleBusy}
                onClick={() => {
                  void handleSyncAll();
                }}
                style={{
                  backgroundColor: palette.elevated,
                  border: `1px solid ${palette.borderStrong}`,
                  color: palette.accentText.localOnly,
                  borderRadius: `${DesignTokens.radii.sm}px`,
                }}
                className="cursor-pointer px-2.5 py-1.5 text-xs font-medium"
              >
                Pull All &amp; Queue
              </ActionButton>
            </div>

            <div className="grid grid-cols-3 gap-2">
              <input
                aria-label="Plaud BLE device ID"
                value={selectedDeviceId}
                onChange={(event) =>
                  setSelectedDeviceId(event.currentTarget.value)
                }
                placeholder="Device ID..."
                style={{
                  backgroundColor: palette.canvas,
                  border: `1px solid ${palette.border}`,
                  borderRadius: `${DesignTokens.radii.sm}px`,
                  color: palette.textPrimary,
                  fontFamily: DesignTokens.typography.fontFamily.mono,
                }}
                className="col-span-2 px-2.5 py-1.5 text-xs outline-none"
              />
              <select
                aria-label="Plaud BLE protocol"
                value={protocolOverride}
                onChange={(event) => {
                  const v = event.currentTarget.value;
                  if (v === "auto" || v === "v10" || v === "v20") {
                    setProtocolOverride(v);
                  }
                }}
                style={{
                  backgroundColor: palette.canvas,
                  border: `1px solid ${palette.border}`,
                  borderRadius: `${DesignTokens.radii.sm}px`,
                  color: palette.textPrimary,
                }}
                className="px-2 py-1.5 text-xs outline-none"
              >
                <option value="auto">Auto</option>
                <option value="v10">ProtocolV10</option>
                <option value="v20">ProtocolV20</option>
              </select>
            </div>

            {bleDevices.length > 0 && (
              <div className="flex flex-col gap-1.5">
                {bleDevices.map((dev) => (
                  <ActionButton
                    key={dev.id}
                    risk="safe"
                    aria-label={`Select Plaud ${dev.id}`}
                    onClick={() => setSelectedDeviceId(dev.id)}
                    style={{
                      backgroundColor:
                        selectedDeviceId === dev.id
                          ? palette.elevated
                          : "transparent",
                      border: `1px solid ${palette.border}`,
                      borderRadius: `${DesignTokens.radii.sm}px`,
                      color: palette.textPrimary,
                    }}
                    className="flex cursor-pointer items-center justify-between px-3 py-2 text-xs"
                  >
                    <span className="font-medium">{dev.id}</span>
                    <span
                      style={{ color: palette.textMuted }}
                      className="text-[11px]"
                    >
                      {dev.model} · port v{dev.portVersion}
                    </span>
                  </ActionButton>
                ))}
              </div>
            )}

            {bleMessage !== undefined && (
              <div
                style={{
                  backgroundColor: palette.elevated,
                  border: `1px solid ${palette.border}`,
                  borderRadius: `${DesignTokens.radii.sm}px`,
                  color: palette.textSecondary,
                }}
                className="px-3 py-2 text-xs"
              >
                {bleMessage}
                {deviceStatus !== undefined && (
                  <span
                    style={{
                      color: palette.textMuted,
                      fontFamily: DesignTokens.typography.fontFamily.mono,
                    }}
                    className="ml-2 text-[11px]"
                  >
                    [{deviceStatus.state}]
                  </span>
                )}
              </div>
            )}

            {deviceRecordings.length > 0 && (
              <ul className="flex flex-col gap-2">
                {deviceRecordings.map((rec) => {
                  const hasReceipt =
                    backupBySession[rec.sessionId] !== undefined;
                  const confirmed =
                    deleteConfirmedBySession[rec.sessionId] === true;
                  return (
                    <li
                      key={rec.sessionId}
                      style={{
                        backgroundColor: palette.elevated,
                        border: `1px solid ${palette.border}`,
                        borderRadius: `${DesignTokens.radii.sm}px`,
                      }}
                      className="flex flex-col gap-2 p-2.5 text-xs"
                    >
                      <div className="flex items-center justify-between">
                        <span
                          style={{
                            fontFamily: DesignTokens.typography.fontFamily.mono,
                          }}
                          className="cm-tabular font-medium"
                        >
                          Session #{rec.sessionId}
                        </span>
                        <span
                          style={{
                            color: palette.textMuted,
                            fontFamily: DesignTokens.typography.fontFamily.mono,
                          }}
                          className="cm-tabular text-[11px]"
                        >
                          {Math.round(rec.fileSize / 1024)} KB
                        </span>
                      </div>
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <ActionButton
                          risk="safe"
                          aria-label={`Pull Plaud session ${rec.sessionId}`}
                          disabled={bleBusy}
                          onClick={() => {
                            void handlePullSession(rec);
                          }}
                          style={{
                            backgroundColor: palette.surface,
                            border: `1px solid ${palette.borderStrong}`,
                            color: palette.textPrimary,
                            borderRadius: `${DesignTokens.radii.sm}px`,
                          }}
                          className="cursor-pointer px-2.5 py-1 text-[11px] font-medium"
                        >
                          Pull &amp; Queue
                        </ActionButton>

                        <div className="flex items-center gap-2">
                          <label
                            style={{ color: palette.textMuted }}
                            className="inline-flex items-center gap-1 text-[11px]"
                          >
                            <input
                              type="checkbox"
                              disabled={!hasReceipt}
                              checked={confirmed}
                              onChange={(event) => {
                                const checked = event.currentTarget.checked;
                                setDeleteConfirmedBySession((prev) => ({
                                  ...prev,
                                  [rec.sessionId]: checked,
                                }));
                              }}
                            />
                            Confirm
                          </label>
                          <ActionButton
                            risk="destructive"
                            confirmMessage={`Delete session #${rec.sessionId} from Plaud hardware`}
                            aria-label={`Delete Plaud session ${rec.sessionId}`}
                            disabled={bleBusy || !hasReceipt || !confirmed}
                            onClick={() => {
                              void handleDeleteFromDevice(rec.sessionId);
                            }}
                            style={{
                              border: `1px solid ${palette.border}`,
                              color: palette.accentText.recording,
                              borderRadius: `${DesignTokens.radii.sm}px`,
                            }}
                            className="cursor-pointer px-2 py-1 text-[11px] disabled:opacity-40"
                          >
                            Delete
                          </ActionButton>
                        </div>
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </div>
        )}
      </div>
    </SlideOverDrawer>
  );
}
