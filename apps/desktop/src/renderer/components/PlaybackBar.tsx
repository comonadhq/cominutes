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
  readonly onEnded?: () => void;
  readonly onCycleRate: () => void;
  readonly mode: ColorMode;
};

function playAudioElement(el: HTMLAudioElement): void {
  if (typeof el.play !== "function") return;
  const promise = el.play();
  if (promise !== undefined && typeof promise.catch === "function") {
    void promise.catch(() => undefined);
  }
}

function pauseAudioElement(el: HTMLAudioElement): void {
  if (typeof el.pause !== "function") return;
  try {
    el.pause();
  } catch {
    void 0;
  }
}

function isTrackAtOrPastEnd(
  el: HTMLAudioElement,
  positionSec: number,
): boolean {
  return (
    Number.isFinite(el.duration) &&
    el.duration > 0 &&
    positionSec >= el.duration - 0.001
  );
}

function isTrackEndedForResume(
  role: TrackRole,
  el: HTMLAudioElement,
  targetSec: number,
  endedRoles: ReadonlySet<TrackRole>,
): boolean {
  return endedRoles.has(role) || el.ended || isTrackAtOrPastEnd(el, targetSec);
}

function resolveLivePauseSeconds(
  entries: readonly (readonly [TrackRole, HTMLAudioElement])[],
  endedRoles: ReadonlySet<TrackRole>,
): number | undefined {
  let activeMax: number | undefined;
  let unfinishedMax: number | undefined;
  let allMax: number | undefined;
  for (const [role, el] of entries) {
    if (!Number.isFinite(el.currentTime)) continue;
    if (allMax === undefined || el.currentTime > allMax) {
      allMax = el.currentTime;
    }
    if (!endedRoles.has(role) && !el.ended) {
      if (unfinishedMax === undefined || el.currentTime > unfinishedMax) {
        unfinishedMax = el.currentTime;
      }
      if (!el.paused) {
        if (activeMax === undefined || el.currentTime > activeMax) {
          activeMax = el.currentTime;
        }
      }
    }
  }
  return activeMax ?? unfinishedMax ?? allMax;
}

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
  onEnded,
  onCycleRate,
  mode,
}: PlaybackBarProps) {
  const palette = resolvePalette(mode);
  const [mutedRoles, setMutedRoles] = useState<ReadonlySet<TrackRole>>(
    () => new Set(),
  );
  const audioRefs = useRef<Map<TrackRole, HTMLAudioElement>>(new Map());
  const endedRolesRef = useRef<Set<TrackRole>>(new Set());
  const isPlayingRef = useRef(isPlaying);
  isPlayingRef.current = isPlaying;
  const lastSeekNonceRef = useRef<number | undefined>(undefined);
  const lastReportedTimeMsRef = useRef<number | undefined>(undefined);
  const safeDuration = Math.max(0, durationMs);
  const safeDurationRef = useRef(safeDuration);
  safeDurationRef.current = safeDuration;
  const safeCurrent = Math.min(safeDuration, Math.max(0, currentTimeMs));
  const safeCurrentRef = useRef(safeCurrent);
  safeCurrentRef.current = safeCurrent;
  const tracksKey = tracks
    .map((track) => `${track.trackRole}:${track.blobId}`)
    .join("|");
  const prevPlaybackStateRef = useRef<{
    readonly isPlaying: boolean;
    readonly tracksKey: string;
  }>({ isPlaying: false, tracksKey });

  const isTrackFinished = (role: TrackRole): boolean => {
    if (endedRolesRef.current.has(role)) return true;
    const el = audioRefs.current.get(role);
    return el === undefined || el.ended || el.paused;
  };

  const reportTimeMs = (nextMs: number): void => {
    lastReportedTimeMsRef.current = nextMs;
    if (onTimeUpdate !== undefined) {
      onTimeUpdate(nextMs);
    } else {
      onSeek(nextMs);
    }
  };
  const reportTimeMsRef = useRef(reportTimeMs);
  reportTimeMsRef.current = reportTimeMs;

  useEffect(() => {
    const applySeek = (clampedMs: number): void => {
      const targetSec = clampedMs / 1_000;
      lastReportedTimeMsRef.current = clampedMs;
      for (const [role, el] of audioRefs.current.entries()) {
        if (isTrackAtOrPastEnd(el, targetSec)) {
          endedRolesRef.current.add(role);
          pauseAudioElement(el);
          try {
            el.currentTime = el.duration;
          } catch {
            void 0;
          }
          continue;
        }
        endedRolesRef.current.delete(role);
        try {
          el.currentTime = targetSec;
        } catch {
          void 0;
        }
        if (isPlayingRef.current && el.paused) {
          playAudioElement(el);
        }
      }
    };

    if (seekRequest !== undefined) {
      if (lastSeekNonceRef.current === seekRequest.nonce) {
        return;
      }
      lastSeekNonceRef.current = seekRequest.nonce;
      applySeek(Math.min(safeDuration, Math.max(0, seekRequest.ms)));
      return;
    }

    if (lastReportedTimeMsRef.current === safeCurrent) {
      return;
    }
    applySeek(safeCurrent);
  }, [safeCurrent, safeDuration, seekRequest, tracks]);

  useEffect(() => {
    for (const [role, el] of audioRefs.current.entries()) {
      el.muted = mutedRoles.has(role);
      el.playbackRate = playbackRate;
    }
  }, [mutedRoles, playbackRate, tracksKey]);

  useEffect(() => {
    const prev = prevPlaybackStateRef.current;
    prevPlaybackStateRef.current = { isPlaying, tracksKey };
    const mountedEntries = Array.from(audioRefs.current.entries());
    if (!isPlaying) {
      const liveSec =
        prev.isPlaying && prev.tracksKey === tracksKey
          ? resolveLivePauseSeconds(mountedEntries, endedRolesRef.current)
          : undefined;
      for (const [, el] of mountedEntries) {
        pauseAudioElement(el);
      }
      if (liveSec !== undefined) {
        const liveMs = Math.min(
          safeDurationRef.current,
          Math.max(0, Math.round(liveSec * 1_000)),
        );
        if (liveMs !== safeCurrentRef.current) {
          reportTimeMsRef.current(liveMs);
        }
      }
      return;
    }
    if (mountedEntries.length === 0) {
      return;
    }
    const targetSec = safeCurrentRef.current / 1_000;
    const allMountedFinished = mountedEntries.every(([role, el]) =>
      isTrackEndedForResume(role, el, targetSec, endedRolesRef.current),
    );
    if (allMountedFinished) {
      endedRolesRef.current.clear();
      for (const [, el] of mountedEntries) {
        try {
          el.currentTime = 0;
        } catch {
          void 0;
        }
      }
      reportTimeMsRef.current(0);
      for (const [, el] of mountedEntries) {
        playAudioElement(el);
      }
      return;
    }
    for (const [role, el] of mountedEntries) {
      if (isTrackEndedForResume(role, el, targetSec, endedRolesRef.current)) {
        endedRolesRef.current.add(role);
        pauseAudioElement(el);
      } else {
        endedRolesRef.current.delete(role);
        playAudioElement(el);
      }
    }
  }, [isPlaying, tracksKey]);

  const handleAudioEnded = (
    role: TrackRole,
    target: HTMLAudioElement,
  ): void => {
    endedRolesRef.current.add(role);
    if (!isPlayingRef.current || audioRefs.current.size === 0) {
      return;
    }
    for (const mountedRole of audioRefs.current.keys()) {
      if (!isTrackFinished(mountedRole)) {
        return;
      }
    }
    let maxSec = Number.isFinite(target.currentTime) ? target.currentTime : 0;
    for (const el of audioRefs.current.values()) {
      if (Number.isFinite(el.currentTime) && el.currentTime > maxSec) {
        maxSec = el.currentTime;
      }
    }
    const finalMs = Math.min(
      safeDuration,
      Math.max(0, Math.round(maxSec * 1_000)),
    );
    if (finalMs > safeCurrentRef.current) {
      reportTimeMs(finalMs);
    }
    onEnded?.();
  };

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
          key={`${track.trackRole}:${track.blobId}`}
          ref={(node) => {
            if (node === null) {
              audioRefs.current.delete(track.trackRole);
              endedRolesRef.current.delete(track.trackRole);
            } else {
              audioRefs.current.set(track.trackRole, node);
            }
          }}
          src={track.mediaUrl}
          preload="metadata"
          onPlay={() => {
            endedRolesRef.current.delete(track.trackRole);
          }}
          onEnded={(event) => {
            handleAudioEnded(track.trackRole, event.currentTarget);
          }}
          onTimeUpdate={(event) => {
            if (!isPlayingRef.current || isTrackFinished(track.trackRole)) {
              return;
            }
            if (
              tracks
                .slice(0, index)
                .some((prior) => !isTrackFinished(prior.trackRole))
            ) {
              return;
            }
            const sec = event.currentTarget.currentTime;
            if (!Number.isFinite(sec)) return;
            const nextMs = Math.min(
              safeDuration,
              Math.max(0, Math.round(sec * 1_000)),
            );
            if (
              isTrackAtOrPastEnd(event.currentTarget, sec) &&
              nextMs < safeCurrentRef.current &&
              tracks.some(
                (other) =>
                  other.trackRole !== track.trackRole &&
                  !isTrackFinished(other.trackRole),
              )
            ) {
              return;
            }
            reportTimeMs(nextMs);
          }}
          className="hidden"
        />
      ))}
    </div>
  );
}
