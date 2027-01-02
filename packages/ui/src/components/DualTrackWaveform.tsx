import { useCallback, type KeyboardEvent, type MouseEvent } from "react";
import type { WireTrackRole } from "@cominutes/contracts";
import { readElementRect } from "../dom-guards";
import { formatAudioOffsetMs } from "../format";
import { DesignTokens, resolvePalette, type ColorMode } from "../tokens/index";

export type WaveformPeakData = {
  readonly version: 1;
  readonly bucketCount: number;
  readonly peaks: readonly number[];
};

export type WaveformTrackInput = {
  readonly trackRole: WireTrackRole;
  readonly label?: string;
  readonly waveformPeaks: WaveformPeakData;
};

export type DualTrackWaveformProps = {
  readonly tracks: readonly WaveformTrackInput[];
  readonly durationMs: number;
  readonly currentTimeMs: number;
  readonly onSeek: (offsetMs: number) => void;
  readonly isRecording?: boolean;
  readonly stepMs?: number;
  readonly heightPx?: number;
  readonly mode?: ColorMode;
};

export function calculateSeekMsFromRatio(
  ratio: number,
  durationMs: number,
): number {
  if (!Number.isFinite(durationMs) || durationMs <= 0) return 0;
  const clamped = Number.isFinite(ratio) ? Math.min(1, Math.max(0, ratio)) : 0;
  return Math.round(clamped * durationMs);
}

export function normalizePeakHeight(
  peak: number,
  maxBarHeight: number,
): number {
  if (!Number.isFinite(peak) || maxBarHeight <= 0) return 1;
  const clamped = Math.min(255, Math.max(0, peak));
  return Math.max(1, (clamped / 255) * maxBarHeight);
}

function defaultTrackLabel(trackRole: WireTrackRole): string {
  switch (trackRole) {
    case "local_mic":
      return "Local mic";
    case "system_audio":
      return "System audio";
    case "plaud_mixed":
      return "Plaud mixed";
    default: {
      const exhaustive: never = trackRole;
      return exhaustive;
    }
  }
}

function trackColor(trackRole: WireTrackRole): string {
  switch (trackRole) {
    case "local_mic":
      return DesignTokens.accents.localOnly;
    case "system_audio":
      return DesignTokens.accents.hubMcpOnly;
    case "plaud_mixed":
      return DesignTokens.accents.citation;
    default: {
      const exhaustive: never = trackRole;
      return exhaustive;
    }
  }
}

export function DualTrackWaveform({
  tracks,
  durationMs,
  currentTimeMs,
  onSeek,
  isRecording = false,
  stepMs = 5000,
  heightPx = 96,
  mode = "dark",
}: DualTrackWaveformProps) {
  const palette = resolvePalette(mode);
  const safeDuration = Math.max(0, durationMs);
  const safeCurrent = Math.min(safeDuration, Math.max(0, currentTimeMs));
  const progressRatio = safeDuration > 0 ? safeCurrent / safeDuration : 0;
  const viewWidth = 1000;
  const laneCount = Math.max(1, tracks.length);
  const laneHeight = heightPx / laneCount;

  const handleClick = useCallback(
    (event: MouseEvent<SVGSVGElement>) => {
      const rect = readElementRect(event.currentTarget);
      if (rect === undefined || rect.width <= 0) return;
      const ratio = (event.clientX - rect.left) / rect.width;
      onSeek(calculateSeekMsFromRatio(ratio, safeDuration));
    },
    [onSeek, safeDuration],
  );

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      const delta = event.shiftKey ? stepMs * 2 : stepMs;
      switch (event.key) {
        case "ArrowRight":
        case "ArrowUp":
          event.preventDefault();
          onSeek(Math.min(safeDuration, safeCurrent + delta));
          break;
        case "ArrowLeft":
        case "ArrowDown":
          event.preventDefault();
          onSeek(Math.max(0, safeCurrent - delta));
          break;
        case "Home":
          event.preventDefault();
          onSeek(0);
          break;
        case "End":
          event.preventDefault();
          onSeek(safeDuration);
          break;
        default:
          break;
      }
    },
    [onSeek, safeCurrent, safeDuration, stepMs],
  );

  return (
    <div
      data-component="dual-track-waveform"
      data-theme={mode}
      style={{
        backgroundColor: palette.surface,
        border: `1px solid ${palette.border}`,
        borderRadius: `${DesignTokens.radii.md}px`,
        fontFamily: DesignTokens.typography.fontFamily.sans,
      }}
      className="flex flex-col gap-2 p-3"
    >
      <div className="flex items-center justify-between text-xs">
        <div className="flex items-center gap-3">
          {isRecording && (
            <span
              style={{ color: palette.accentText.recording }}
              className="inline-flex items-center gap-1.5 font-medium"
            >
              <span
                style={{ backgroundColor: DesignTokens.accents.recording }}
                className="inline-block h-2 w-2 rounded-full"
              />
              Recording
            </span>
          )}
          {tracks.map((track) => (
            <span
              key={track.trackRole}
              style={{ color: palette.textSecondary }}
              className="inline-flex items-center gap-1.5"
            >
              <span
                style={{ backgroundColor: trackColor(track.trackRole) }}
                className="inline-block h-2 w-2 rounded-full"
              />
              {track.label ?? defaultTrackLabel(track.trackRole)}
            </span>
          ))}
        </div>

        <div
          style={{
            color: palette.textSecondary,
            fontFamily: DesignTokens.typography.fontFamily.mono,
            fontVariantNumeric:
              DesignTokens.typography.fontVariantNumeric.tabular,
          }}
          className="text-xs"
        >
          <span>{formatAudioOffsetMs(safeCurrent)}</span>
          <span style={{ color: palette.textMuted }}>
            {" / "}
            {formatAudioOffsetMs(safeDuration)}
          </span>
        </div>
      </div>

      <div
        role="slider"
        tabIndex={0}
        aria-label="Audio waveform playhead"
        aria-valuemin={0}
        aria-valuemax={safeDuration}
        aria-valuenow={safeCurrent}
        aria-valuetext={`${formatAudioOffsetMs(safeCurrent)} of ${formatAudioOffsetMs(safeDuration)}`}
        onKeyDown={handleKeyDown}
        className="relative cursor-pointer outline-none focus-visible:ring-1 focus-visible:ring-indigo-500"
      >
        <svg
          data-slot="waveform-svg"
          viewBox={`0 0 ${viewWidth} ${heightPx}`}
          width="100%"
          height={heightPx}
          preserveAspectRatio="none"
          onClick={handleClick}
          className="block w-full select-none"
        >
          {tracks.map((track, trackIndex) => {
            const laneTop = trackIndex * laneHeight;
            const centerY = laneTop + laneHeight / 2;
            const maxHalfHeight = Math.max(2, laneHeight / 2 - 4);
            const peaks = track.waveformPeaks.peaks;
            const count = Math.max(1, peaks.length);
            const stepX = viewWidth / count;
            const barWidth = Math.max(1, stepX * 0.65);
            const playedColor = trackColor(track.trackRole);

            return (
              <g key={track.trackRole} data-track-role={track.trackRole}>
                <line
                  x1={0}
                  y1={centerY}
                  x2={viewWidth}
                  y2={centerY}
                  stroke={palette.border}
                  strokeWidth={1}
                />
                {peaks.map((peak, bucketIndex) => {
                  const x = bucketIndex * stepX;
                  const half = normalizePeakHeight(peak, maxHalfHeight);
                  const bucketRatio = (bucketIndex + 0.5) / count;
                  const isPlayed = bucketRatio <= progressRatio;
                  return (
                    <rect
                      key={`${track.trackRole}-${bucketIndex}`}
                      x={x}
                      y={centerY - half}
                      width={barWidth}
                      height={half * 2}
                      rx={1}
                      fill={isPlayed ? playedColor : palette.textMuted}
                      fillOpacity={isPlayed ? 0.92 : 0.32}
                    />
                  );
                })}
              </g>
            );
          })}

          <line
            data-slot="playhead"
            x1={progressRatio * viewWidth}
            y1={0}
            x2={progressRatio * viewWidth}
            y2={heightPx}
            stroke={DesignTokens.accents.citation}
            strokeWidth={2}
          />
        </svg>
      </div>
    </div>
  );
}
