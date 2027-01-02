import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import type { WireTrackRole } from "@cominutes/contracts";
import { formatAudioOffsetMs, formatConfidencePercent } from "../format";
import { TranscriptSurface, useVirtualList } from "../primitives/index";
import { DesignTokens, resolvePalette, type ColorMode } from "../tokens/index";

export type TranscriptWord = {
  readonly text: string;
  readonly startMs: number;
  readonly endMs: number;
};

export type TranscriptLine = {
  readonly segmentId: string;
  readonly trackRole: WireTrackRole;
  readonly speakerLabel: string;
  readonly speakerId?: string;
  readonly confidence?: number;
  readonly startMs: number;
  readonly endMs: number;
  readonly text: string;
  readonly words?: readonly TranscriptWord[];
};

export type TranscriptStreamProps = {
  readonly lines: readonly TranscriptLine[];
  readonly currentTimeMs?: number;
  readonly onSeek: (offsetMs: number, segmentId: string) => void;
  readonly onSpeakerClick?: (line: TranscriptLine) => void;
  readonly estimatedRowHeightPx?: number;
  readonly heightPx?: number;
  readonly overscan?: number;
  readonly mode?: ColorMode;
};

export function findActiveLineIndex(
  lines: readonly TranscriptLine[],
  currentTimeMs: number | undefined,
): number {
  if (currentTimeMs === undefined || lines.length === 0) return -1;
  let active = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line === undefined) continue;
    if (currentTimeMs >= line.startMs && currentTimeMs <= line.endMs) {
      active = i;
    }
  }
  return active;
}

function firstLineBoundaryStartMs(line: TranscriptLine): number {
  const firstWord = line.words?.[0];
  return firstWord !== undefined ? firstWord.startMs : line.startMs;
}

function computeNextWordStartMsByRow(
  lines: readonly TranscriptLine[],
): readonly (number | undefined)[] {
  const result: Array<number | undefined> = Array.from(
    { length: lines.length },
    () => undefined,
  );
  const nextSameTrackStart = new Map<WireTrackRole, number>();
  const seenLaterStartMs = new Set<number>();

  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (line === undefined) continue;
    const lastWord =
      line.words !== undefined && line.words.length > 0
        ? line.words[line.words.length - 1]
        : undefined;

    if (lastWord !== undefined) {
      const sameTrackNext = nextSameTrackStart.get(line.trackRole);
      let nextStartMs: number | undefined;
      if (sameTrackNext !== undefined && sameTrackNext >= lastWord.startMs) {
        nextStartMs = sameTrackNext;
      }
      if (
        seenLaterStartMs.has(lastWord.endMs) &&
        (nextStartMs === undefined || lastWord.endMs < nextStartMs)
      ) {
        nextStartMs = lastWord.endMs;
      }
      result[i] = nextStartMs;
    }

    const rowStartMs = firstLineBoundaryStartMs(line);
    nextSameTrackStart.set(line.trackRole, rowStartMs);
    seenLaterStartMs.add(rowStartMs);
  }

  return result;
}

function isTranscriptWordActive(
  words: readonly TranscriptWord[],
  wordIdx: number,
  currentTimeMs: number | undefined,
  nextWordStartMs: number | undefined,
): boolean {
  if (currentTimeMs === undefined) return false;
  const word = words[wordIdx];
  if (word === undefined) return false;
  if (wordIdx === words.length - 1) {
    if (nextWordStartMs === undefined || nextWordStartMs > word.endMs) {
      return currentTimeMs >= word.startMs && currentTimeMs <= word.endMs;
    }
    return (
      currentTimeMs >= word.startMs &&
      currentTimeMs < Math.min(word.endMs, nextWordStartMs)
    );
  }
  if (word.startMs === word.endMs) {
    if (currentTimeMs !== word.startMs) return false;
    for (let i = wordIdx + 1; i < words.length; i++) {
      if (words[i]?.startMs === currentTimeMs) {
        return false;
      }
    }
    return true;
  }
  return currentTimeMs >= word.startMs && currentTimeMs < word.endMs;
}

function trackBadgeColor(trackRole: WireTrackRole): string {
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

function isInteractiveDescendant(target: unknown, container: unknown): boolean {
  if (target === container || typeof target !== "object" || target === null) {
    return false;
  }
  let current: unknown = target;
  while (
    typeof current === "object" &&
    current !== null &&
    current !== container
  ) {
    if ("tagName" in current && typeof current.tagName === "string") {
      const tag = current.tagName.toUpperCase();
      if (
        tag === "BUTTON" ||
        tag === "A" ||
        tag === "INPUT" ||
        tag === "SELECT" ||
        tag === "TEXTAREA"
      ) {
        return true;
      }
    }
    current = "parentElement" in current ? current.parentElement : null;
  }
  return false;
}

function MeasuredTranscriptRow({
  index,
  measure,
  children,
  ...props
}: {
  readonly index: number;
  readonly measure: (index: number, el: HTMLElement | null) => () => void;
  readonly id: string;
  readonly role: "row";
  readonly "aria-rowindex": number;
  readonly "aria-selected": boolean;
  readonly "aria-current"?: "time";
  readonly "data-segment-id": string;
  readonly "data-index": number;
  readonly "data-active": "true" | "false";
  readonly onClick: () => void;
  readonly style: {
    readonly position: "absolute";
    readonly top: string;
    readonly left: number;
    readonly right: number;
    readonly minHeight: string;
    readonly borderBottom: string;
    readonly backgroundColor: string;
  };
  readonly className: string;
  readonly children: ReactNode;
}) {
  const rowRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    return measure(index, rowRef.current);
  }, [index, measure]);

  return (
    <div ref={rowRef} {...props}>
      {children}
    </div>
  );
}

export function TranscriptStream({
  lines,
  currentTimeMs,
  onSeek,
  onSpeakerClick,
  estimatedRowHeightPx = 64,
  heightPx = 480,
  overscan = 6,
  mode = "dark",
}: TranscriptStreamProps) {
  const palette = resolvePalette(mode);
  const [focusedIndex, setFocusedIndex] = useState(0);
  const clampedFocusedIndex =
    lines.length === 0
      ? -1
      : Math.min(Math.max(0, focusedIndex), lines.length - 1);

  useEffect(() => {
    if (lines.length === 0 && focusedIndex !== 0) {
      setFocusedIndex(0);
    } else if (lines.length > 0 && focusedIndex >= lines.length) {
      setFocusedIndex(lines.length - 1);
    }
  }, [focusedIndex, lines.length]);

  const activeIndex = useMemo(
    () => findActiveLineIndex(lines, currentTimeMs),
    [lines, currentTimeMs],
  );

  const nextWordStartMsByRow = useMemo(
    () => computeNextWordStartMsByRow(lines),
    [lines],
  );

  const keepIndexes = useMemo(() => {
    const kept: number[] = [];
    if (clampedFocusedIndex >= 0 && clampedFocusedIndex < lines.length) {
      kept.push(clampedFocusedIndex);
    }
    if (
      activeIndex >= 0 &&
      activeIndex < lines.length &&
      activeIndex !== clampedFocusedIndex
    ) {
      kept.push(activeIndex);
    }
    return kept;
  }, [activeIndex, clampedFocusedIndex, lines.length]);

  const { scrollerRef, items, totalSize, scrollToIndex, measure } =
    useVirtualList({
      count: lines.length,
      estimateSize: () => estimatedRowHeightPx,
      getKey: (index) => lines[index]?.segmentId ?? String(index),
      overscan,
      keepIndexes,
    });

  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if (lines.length === 0) return;
      if (isInteractiveDescendant(event.target, event.currentTarget)) {
        return;
      }
      const currentIdx = Math.max(0, clampedFocusedIndex);
      let nextIndex = currentIdx;
      switch (event.key) {
        case "ArrowDown":
          event.preventDefault();
          nextIndex = Math.min(lines.length - 1, currentIdx + 1);
          setFocusedIndex(nextIndex);
          scrollToIndex(nextIndex, { align: "auto" });
          break;
        case "ArrowUp":
          event.preventDefault();
          nextIndex = Math.max(0, currentIdx - 1);
          setFocusedIndex(nextIndex);
          scrollToIndex(nextIndex, { align: "auto" });
          break;
        case "Home":
          event.preventDefault();
          setFocusedIndex(0);
          scrollToIndex(0, { align: "start" });
          break;
        case "End":
          event.preventDefault();
          nextIndex = lines.length - 1;
          setFocusedIndex(nextIndex);
          scrollToIndex(nextIndex, { align: "end" });
          break;
        case "Enter":
        case " ": {
          event.preventDefault();
          const line = lines[currentIdx];
          if (line !== undefined) {
            onSeek(line.startMs, line.segmentId);
          }
          break;
        }
        default:
          break;
      }
    },
    [clampedFocusedIndex, lines, onSeek, scrollToIndex],
  );

  const agentItems = useMemo(
    () =>
      lines.map((line) => ({
        value: line.segmentId,
        label: `${formatAudioOffsetMs(line.startMs)} ${line.speakerLabel}: ${line.text}`,
      })),
    [lines],
  );

  const handleAgentSelect = useCallback(
    (segmentId: string) => {
      const idx = lines.findIndex((line) => line.segmentId === segmentId);
      const line = idx >= 0 ? lines[idx] : undefined;
      if (line === undefined) return;
      setFocusedIndex(idx);
      scrollToIndex(idx, { align: "auto" });
      onSeek(line.startMs, line.segmentId);
    },
    [lines, onSeek, scrollToIndex],
  );

  const selectedSegmentId =
    clampedFocusedIndex >= 0
      ? (lines[clampedFocusedIndex]?.segmentId ?? null)
      : null;

  return (
    <div
      data-component="transcript-stream"
      data-theme={mode}
      data-total-lines={lines.length}
      data-rendered-lines={items.length}
      style={{
        backgroundColor: palette.surface,
        border: `1px solid ${palette.border}`,
        borderRadius: `${DesignTokens.radii.md}px`,
        color: palette.textPrimary,
        fontFamily: DesignTokens.typography.fontFamily.sans,
      }}
      className="overflow-hidden"
    >
      <TranscriptSurface
        value={selectedSegmentId}
        items={agentItems}
        onSelectSegment={handleAgentSelect}
        scrollerRef={scrollerRef}
        rowCount={lines.length}
        activeDescendant={
          selectedSegmentId !== null
            ? `transcript-row-${selectedSegmentId}`
            : undefined
        }
        onKeyDown={handleKeyDown}
        style={{
          height: `${heightPx}px`,
          overflowY: "auto",
          position: "relative",
        }}
        className="outline-none focus-visible:ring-1 focus-visible:ring-indigo-500"
      >
        <div
          role="rowgroup"
          style={{
            height: `${totalSize}px`,
            position: "relative",
            width: "100%",
          }}
        >
          {items.map((virtualRow) => {
            const line = lines[virtualRow.index];
            if (line === undefined) return null;
            const isActive = virtualRow.index === activeIndex;
            const isFocused = virtualRow.index === clampedFocusedIndex;

            return (
              <MeasuredTranscriptRow
                key={virtualRow.key}
                index={virtualRow.index}
                measure={measure}
                id={`transcript-row-${line.segmentId}`}
                role="row"
                aria-rowindex={virtualRow.index + 1}
                aria-selected={isFocused}
                {...(isActive ? { "aria-current": "time" as const } : {})}
                data-segment-id={line.segmentId}
                data-index={virtualRow.index}
                data-active={isActive ? "true" : "false"}
                onClick={() => {
                  setFocusedIndex(virtualRow.index);
                  onSeek(line.startMs, line.segmentId);
                }}
                style={{
                  position: "absolute",
                  top: `${virtualRow.start}px`,
                  left: 0,
                  right: 0,
                  minHeight: `${virtualRow.size}px`,
                  borderBottom: `1px solid ${palette.border}`,
                  backgroundColor: isActive
                    ? palette.interactive.activeRowBg
                    : isFocused
                      ? palette.elevated
                      : "transparent",
                }}
                className="flex cursor-pointer items-start gap-3 px-3 py-2 text-sm"
              >
                <div
                  role="gridcell"
                  style={{
                    color: isActive
                      ? palette.accentText.citation
                      : palette.textMuted,
                    fontFamily: DesignTokens.typography.fontFamily.mono,
                    fontVariantNumeric:
                      DesignTokens.typography.fontVariantNumeric.tabular,
                  }}
                  className="mt-0.5 w-14 shrink-0 text-xs"
                >
                  {formatAudioOffsetMs(line.startMs)}
                </div>

                <div role="gridcell" className="min-w-0 flex-1">
                  <div className="mb-1 flex items-center gap-2">
                    <button
                      type="button"
                      onClick={(event) => {
                        event.stopPropagation();
                        onSpeakerClick?.(line);
                      }}
                      style={{
                        backgroundColor: palette.elevated,
                        border: `1px solid ${palette.border}`,
                        color: palette.textPrimary,
                      }}
                      className="inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-xs font-medium"
                    >
                      <span
                        style={{
                          backgroundColor: trackBadgeColor(line.trackRole),
                        }}
                        className="inline-block h-1.5 w-1.5 rounded-full"
                      />
                      {line.speakerLabel}
                    </button>

                    {line.confidence !== undefined && (
                      <span
                        style={{
                          color: palette.textMuted,
                          fontFamily: DesignTokens.typography.fontFamily.mono,
                          fontVariantNumeric:
                            DesignTokens.typography.fontVariantNumeric.tabular,
                        }}
                        className="text-[11px]"
                      >
                        {formatConfidencePercent(line.confidence)}
                      </span>
                    )}
                  </div>

                  <p className="leading-relaxed">
                    {line.words !== undefined && line.words.length > 0
                      ? line.words.map((word, wordIdx, allWords) => {
                          const wordActive = isTranscriptWordActive(
                            allWords,
                            wordIdx,
                            currentTimeMs,
                            nextWordStartMsByRow[virtualRow.index],
                          );
                          return (
                            <span
                              key={`${line.segmentId}-w-${wordIdx}`}
                              data-active-word={wordActive ? "true" : "false"}
                              data-word-start-ms={word.startMs}
                              onClick={(event) => {
                                event.stopPropagation();
                                setFocusedIndex(virtualRow.index);
                                onSeek(word.startMs, line.segmentId);
                              }}
                              className="cursor-pointer hover:underline"
                              style={
                                wordActive
                                  ? {
                                      backgroundColor:
                                        palette.interactive.activeWordBg,
                                      color: palette.interactive.activeWordFg,
                                      borderRadius: "4px",
                                      padding: "0 2px",
                                    }
                                  : undefined
                              }
                            >
                              {wordIdx > 0 ? " " : ""}
                              {word.text}
                            </span>
                          );
                        })
                      : line.text}
                  </p>
                </div>
              </MeasuredTranscriptRow>
            );
          })}
        </div>
      </TranscriptSurface>
    </div>
  );
}
