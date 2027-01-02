import {
  ActionButton,
  CoMinutesTrayIcon,
  DesignTokens,
  formatAudioOffsetMs,
  resolvePalette,
  type ColorMode,
} from "@cominutes/ui";
import type { DualTrackVu, TrackVuLevel } from "../../capture/types";

export type MiniRecorderViewProps = {
  readonly isRecording: boolean;
  readonly elapsedMs: number;
  readonly flushedChunks: number;
  readonly sessionTitle: string;
  readonly onSessionTitleChange: (next: string) => void;
  readonly vu: DualTrackVu | undefined;
  readonly onStartRecording: () => void;
  readonly onStopRecording: () => void;
  readonly onOpenWorkspace: () => void;
  readonly statusMessage?: string;
  readonly mode: ColorMode;
};

function VuMeterRow({
  label,
  trackKey,
  level,
  accentColor,
  mode,
}: {
  readonly label: string;
  readonly trackKey: "local_mic" | "system_audio";
  readonly level: TrackVuLevel | undefined;
  readonly accentColor: string;
  readonly mode: ColorMode;
}) {
  const palette = resolvePalette(mode);
  const rms = level !== undefined ? Math.min(1, Math.max(0, level.rms)) : 0;
  const peak = level !== undefined ? Math.min(1, Math.max(0, level.peak)) : 0;
  const clipping = level?.clipping === true;
  const rmsPercent = Math.round(rms * 100);
  const peakPercent = Math.round(peak * 100);
  const segmentCount = 20;
  const activeSegments = Math.round(rms * segmentCount);
  const peakSegment = Math.min(
    segmentCount - 1,
    Math.max(0, Math.round(peak * segmentCount) - 1),
  );

  return (
    <div
      data-vu-track={trackKey}
      data-vu-rms={rms.toFixed(3)}
      data-vu-peak={peak.toFixed(3)}
      data-vu-clipping={clipping ? "true" : "false"}
      aria-label={`${label} VU meter ${rmsPercent}%`}
      className="flex flex-col gap-1.5"
    >
      <div className="flex items-center justify-between text-[11px]">
        <span className="inline-flex items-center gap-1.5 font-medium">
          <span
            style={{ backgroundColor: accentColor }}
            className="inline-block h-1.5 w-1.5 rounded-full"
          />
          <span style={{ color: palette.textPrimary }}>{label}</span>
        </span>
        <span
          style={{
            color: clipping
              ? palette.accentText.recording
              : palette.textSecondary,
            fontFamily: DesignTokens.typography.fontFamily.mono,
          }}
          className="cm-tabular text-[11px]"
        >
          {rmsPercent}% · pk {peakPercent}%
        </span>
      </div>

      <div
        role="meter"
        aria-label={`${label} level`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={rmsPercent}
        style={{
          backgroundColor: palette.canvas,
          border: `1px solid ${palette.border}`,
        }}
        className="grid grid-cols-20 gap-0.5 rounded-md p-1"
      >
        {Array.from({ length: segmentCount }, (_, idx) => {
          const isLit = idx < activeSegments;
          const isPeakHold = peak > 0.02 && idx === peakSegment;
          const segColor =
            idx >= segmentCount - 2
              ? DesignTokens.accents.recording
              : accentColor;
          return (
            <span
              key={idx}
              style={{
                backgroundColor:
                  isLit || isPeakHold ? segColor : palette.borderStrong,
                opacity: isLit ? 0.95 : isPeakHold ? 0.85 : 0.25,
              }}
              className="block h-2.5 rounded-[2px] transition-opacity duration-75"
            />
          );
        })}
      </div>
    </div>
  );
}

export function MiniRecorderView({
  isRecording,
  elapsedMs,
  flushedChunks,
  sessionTitle,
  onSessionTitleChange,
  vu,
  onStartRecording,
  onStopRecording,
  onOpenWorkspace,
  statusMessage,
  mode,
}: MiniRecorderViewProps) {
  const palette = resolvePalette(mode);

  return (
    <div
      data-component="mini-recorder-view"
      data-recording={isRecording ? "true" : "false"}
      data-theme={mode}
      style={{
        backgroundColor: palette.surface,
        color: palette.textPrimary,
      }}
      className="flex h-screen w-full flex-col justify-between p-4 select-none"
    >
      <header
        style={{ borderBottom: `1px solid ${palette.border}` }}
        className="flex items-center justify-between pb-3"
      >
        <div className="flex items-center gap-2">
          <CoMinutesTrayIcon size={18} recording={isRecording} theme={mode} />
          <span className="text-xs font-semibold tracking-tight">
            CoMinutes
          </span>
          <span
            style={{
              backgroundColor: isRecording
                ? "rgba(239,68,68,0.14)"
                : "rgba(16,185,129,0.14)",
              color: isRecording
                ? palette.accentText.recording
                : palette.accentText.localOnly,
              fontFamily: DesignTokens.typography.fontFamily.mono,
            }}
            className="cm-tabular rounded-full px-2 py-0.5 text-[10px] font-medium"
          >
            {isRecording
              ? `REC ${formatAudioOffsetMs(elapsedMs)}`
              : "LocalOnly"}
          </span>
        </div>

        <ActionButton
          risk="safe"
          aria-label="Open Workspace"
          onClick={onOpenWorkspace}
          style={{
            backgroundColor: palette.elevated,
            border: `1px solid ${palette.borderStrong}`,
            color: palette.textSecondary,
            borderRadius: `${DesignTokens.radii.sm}px`,
          }}
          className="cursor-pointer px-2 py-1 text-[11px] font-medium"
        >
          Open Workspace
        </ActionButton>
      </header>

      <div className="flex flex-col gap-3 py-3">
        <input
          aria-label="Mini recorder meeting title"
          value={sessionTitle}
          disabled={isRecording}
          onChange={(event) => onSessionTitleChange(event.currentTarget.value)}
          placeholder="Untitled local meeting..."
          style={{
            backgroundColor: palette.canvas,
            border: `1px solid ${palette.border}`,
            borderRadius: `${DesignTokens.radii.sm}px`,
            color: palette.textPrimary,
          }}
          className="w-full px-2.5 py-1.5 text-xs outline-none focus:border-indigo-500 disabled:opacity-60"
        />

        <div className="flex flex-col gap-2.5">
          <VuMeterRow
            label="Mic"
            trackKey="local_mic"
            level={vu?.localMic}
            accentColor={DesignTokens.accents.localOnly}
            mode={mode}
          />
          <VuMeterRow
            label="System"
            trackKey="system_audio"
            level={vu?.systemAudio}
            accentColor={DesignTokens.accents.hubMcpOnly}
            mode={mode}
          />
        </div>
      </div>

      <footer
        style={{ borderTop: `1px solid ${palette.border}` }}
        className="flex items-center justify-between gap-2 pt-3"
      >
        <div
          style={{
            color: palette.textMuted,
            fontFamily: DesignTokens.typography.fontFamily.mono,
          }}
          className="cm-tabular truncate text-[10px]"
        >
          {statusMessage ??
            (isRecording
              ? `48 kHz Opus · ${flushedChunks} flushed`
              : "Dual-track · 2s crash-safe flush")}
        </div>

        {isRecording ? (
          <ActionButton
            risk="safe"
            aria-label="Stop Recording"
            onClick={onStopRecording}
            style={{
              backgroundColor: DesignTokens.accents.recording,
              color: "#FFFFFF",
              borderRadius: `${DesignTokens.radii.sm}px`,
            }}
            className="shrink-0 cursor-pointer px-3 py-1.5 text-xs font-medium"
          >
            Stop Recording
          </ActionButton>
        ) : (
          <ActionButton
            risk="safe"
            aria-label="Start Recording"
            onClick={onStartRecording}
            style={{
              backgroundColor: palette.interactive.primaryBg,
              color: palette.interactive.primaryFg,
              borderRadius: `${DesignTokens.radii.sm}px`,
            }}
            className="shrink-0 cursor-pointer px-3 py-1.5 text-xs font-medium"
          >
            Start Recording
          </ActionButton>
        )}
      </footer>
    </div>
  );
}
