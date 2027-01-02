import { useEffect, useRef, useState } from "react";
import type { TrackRole } from "@cominutes/core";
import {
  ActionButton,
  DesignTokens,
  formatAudioOffsetMs,
  resolvePalette,
  type ColorMode,
} from "@cominutes/ui";
import type { DesktopRecordingTrackDetail } from "../../ipc-contract";

export type PlaybackSeekRequest = {
  readonly ms: number;
  readonly nonce: number;
};

export type PlaybackBarProps = {
  readonly tracks: readonly DesktopRecordingTrackDetail[];
  readonly durationMs: number;
  readonly currentTimeMs: number;
  readonly seekRequest?: PlaybackSeekRequest;
  readonly isPlaying: boolean;
  readonly playbackRate: number;
  readonly onTogglePlay: () => void;
  readonly onSeek: (offsetMs: number) => void;
  readonly onTimeUpdate?: (offsetMs: number) => void;
  readonly onCycleRate: () => void;
  readonly mode: ColorMode;
};

function labelForTrack(role: TrackRole): string {
  switch (role) {
    case "local_mic":
      return "Mic";
    case "system_audio":
      return "System";
    case "plaud_mixed":
      return "Plaud";
    default: {
      const exhaustive: never = role;
      return exhaustive;
    }
  }
}

export function PlaybackBar({
  tracks,
  durationMs,
  currentTimeMs,
  seekRequest,
  isPlaying,
  playbackRate,
  onTogglePlay,
  onSeek,
  onTimeUpdate,
  onCycleRate,
  mode,
}: PlaybackBarProps) {
  const palette = resolvePalette(mode);
  const [mutedRoles, setMutedRoles] = useState<ReadonlySet<TrackRole>>(
    () => new Set(),
  );
  const audioRefs = useRef<Map<TrackRole, HTMLAudioElement>>(new Map());
  const lastSeekNonceRef = useRef<number | undefined>(undefined);
  const lastReportedTimeMsRef = useRef<number | undefined>(undefined);
  const safeDuration = Math.max(0, durationMs);
  const safeCurrent = Math.min(safeDuration, Math.max(0, currentTimeMs));

  useEffect(() => {
    if (seekRequest !== undefined) {
      if (lastSeekNonceRef.current === seekRequest.nonce) {
        return;
      }
      lastSeekNonceRef.current = seekRequest.nonce;
      const clampedMs = Math.min(safeDuration, Math.max(0, seekRequest.ms));
      const targetSec = clampedMs / 1_000;
      lastReportedTimeMsRef.current = clampedMs;
      for (const el of audioRefs.current.values()) {
        try {
          el.currentTime = targetSec;
        } catch {
          void 0;
        }
      }
      return;
    }

    if (lastReportedTimeMsRef.current === safeCurrent) {
      return;
    }
    const targetSec = safeCurrent / 1_000;
    lastReportedTimeMsRef.current = safeCurrent;
    for (const el of audioRefs.current.values()) {
      try {
        el.currentTime = targetSec;
      } catch {
        void 0;
      }
    }
  }, [safeCurrent, safeDuration, seekRequest, tracks]);

  useEffect(() => {
    for (const [role, el] of audioRefs.current.entries()) {
      el.muted = mutedRoles.has(role);
      el.playbackRate = playbackRate;
      if (isPlaying) {
        if (typeof el.play === "function") {
          const promise = el.play();
          if (promise !== undefined && typeof promise.catch === "function") {
            void promise.catch(() => undefined);
          }
        }
      } else if (typeof el.pause === "function") {
        try {
          el.pause();
        } catch {
          void 0;
        }
      }
    }
  }, [isPlaying, mutedRoles, playbackRate]);

  const toggleTrackMute = (role: TrackRole): void => {
    setMutedRoles((prev) => {
      const next = new Set(prev);
      if (next.has(role)) {
        next.delete(role);
      } else {
        next.add(role);
      }
      return next;
    });
  };

  return (
    <div
      data-component="playback-bar"
      data-current-ms={safeCurrent}
      data-duration-ms={safeDuration}
      data-playing={isPlaying ? "true" : "false"}
      style={{
        backgroundColor: palette.elevated,
        border: `1px solid ${palette.border}`,
        borderRadius: `${DesignTokens.radii.md}px`,
      }}
      className="flex flex-wrap items-center justify-between gap-3 px-3 py-2"
    >
      <div className="flex items-center gap-1.5">
        <ActionButton
          risk="safe"
          aria-label={isPlaying ? "Pause playback" : "Play recording"}
          onClick={onTogglePlay}
          style={{
            backgroundColor: palette.interactive.primaryBg,
            color: palette.interactive.primaryFg,
            borderRadius: `${DesignTokens.radii.sm}px`,
          }}
          className="cursor-pointer px-3 py-1 text-xs font-medium"
        >
          {isPlaying ? "Pause" : "Play"}
        </ActionButton>

        <ActionButton
          risk="safe"
          aria-label="Seek back 5 seconds"
          onClick={() => onSeek(Math.max(0, safeCurrent - 5_000))}
          style={{
            backgroundColor: palette.surface,
            border: `1px solid ${palette.border}`,
            color: palette.textSecondary,
            borderRadius: `${DesignTokens.radii.sm}px`,
          }}
          className="cursor-pointer px-2 py-1 text-xs"
        >
          -5s
        </ActionButton>

        <ActionButton
          risk="safe"
          aria-label="Seek forward 5 seconds"
          onClick={() => onSeek(Math.min(safeDuration, safeCurrent + 5_000))}
          style={{
            backgroundColor: palette.surface,
            border: `1px solid ${palette.border}`,
            color: palette.textSecondary,
            borderRadius: `${DesignTokens.radii.sm}px`,
          }}
          className="cursor-pointer px-2 py-1 text-xs"
        >
          +5s
        </ActionButton>

        <ActionButton
          risk="safe"
          aria-label={`Playback speed ${playbackRate}x`}
          onClick={onCycleRate}
          style={{
            backgroundColor: palette.surface,
            border: `1px solid ${palette.border}`,
            color: palette.textSecondary,
            fontFamily: DesignTokens.typography.fontFamily.mono,
            borderRadius: `${DesignTokens.radii.sm}px`,
          }}
          className="cm-tabular cursor-pointer px-2 py-1 text-[11px]"
        >
          {playbackRate}x
        </ActionButton>
      </div>

      <div
        data-slot="playback-offset-ms"
        data-current-ms={safeCurrent}
        style={{
          color: palette.textPrimary,
          fontFamily: DesignTokens.typography.fontFamily.mono,
        }}
        className="cm-tabular text-xs font-medium"
      >
        <span>{formatAudioOffsetMs(safeCurrent)}</span>
        <span style={{ color: palette.textMuted }}>
          {" / "}
          {formatAudioOffsetMs(safeDuration)}
        </span>
      </div>

      <div className="flex items-center gap-1.5">
        {tracks.map((track) => {
          const muted = mutedRoles.has(track.trackRole);
          const accent =
            track.trackRole === "local_mic"
              ? DesignTokens.accents.localOnly
              : track.trackRole === "system_audio"
                ? DesignTokens.accents.hubMcpOnly
                : DesignTokens.accents.citation;
          return (
            <ActionButton
              key={track.trackRole}
              risk="safe"
              aria-label={`Toggle ${labelForTrack(track.trackRole)} track`}
              onClick={() => toggleTrackMute(track.trackRole)}
              style={{
                backgroundColor: muted ? "transparent" : palette.surface,
                border: `1px solid ${muted ? palette.border : palette.borderStrong}`,
                color: muted ? palette.textMuted : palette.textPrimary,
                borderRadius: `${DesignTokens.radii.full}px`,
                opacity: muted ? 0.55 : 1,
              }}
              className="inline-flex cursor-pointer items-center gap-1.5 px-2.5 py-0.5 text-[11px] font-medium"
            >
              <span
                style={{ backgroundColor: accent }}
                className="inline-block h-1.5 w-1.5 rounded-full"
              />
              {labelForTrack(track.trackRole)} {muted ? "(Muted)" : ""}
            </ActionButton>
          );
        })}
      </div>

      {tracks.map((track, index) => (
        <audio
          key={track.blobId}
          ref={(node) => {
            if (node === null) {
              audioRefs.current.delete(track.trackRole);
            } else {
              audioRefs.current.set(track.trackRole, node);
            }
          }}
          src={track.mediaUrl}
          preload="metadata"
          onTimeUpdate={
            index === 0
              ? (event) => {
                  const sec = event.currentTarget.currentTime;
                  if (!Number.isFinite(sec)) return;
                  const nextMs = Math.min(
                    safeDuration,
                    Math.max(0, Math.round(sec * 1_000)),
                  );
                  lastReportedTimeMsRef.current = nextMs;
                  if (onTimeUpdate !== undefined) {
                    onTimeUpdate(nextMs);
                  } else {
                    onSeek(nextMs);
                  }
                }
              : undefined
          }
          className="hidden"
        />
      ))}
    </div>
  );
}
