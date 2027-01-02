import type { RecordingMoment } from "./types";

type TimedSegment = {
  readonly segmentId: string;
  readonly startMs: number;
  readonly createdAtMs?: number;
};
type TimelineItem<S> = { readonly offsetMs: number } & (
  | { readonly kind: "segment"; readonly segment: S }
  | { readonly kind: "moment"; readonly moment: RecordingMoment }
);

export function interleaveTranscriptAndMoments<S extends TimedSegment>(
  segments: readonly S[],
  moments: readonly RecordingMoment[],
): readonly TimelineItem<S>[] {
  const items: TimelineItem<S>[] = [];
  for (const segment of segments)
    items.push({
      kind: "segment",
      offsetMs: segment.startMs,
      segment: structuredClone(segment),
    });
  for (const moment of moments)
    items.push({
      kind: "moment",
      offsetMs: moment.offsetMs,
      moment: structuredClone(moment),
    });
  return items.sort((a, b) => {
    if (a.offsetMs !== b.offsetMs) return a.offsetMs - b.offsetMs;
    if (a.kind !== b.kind) return a.kind === "segment" ? -1 : 1;
    const left = a.kind === "segment" ? a.segment : a.moment;
    const right = b.kind === "segment" ? b.segment : b.moment;
    const time = (left.createdAtMs ?? 0) - (right.createdAtMs ?? 0);
    const x = a.kind === "segment" ? a.segment.segmentId : a.moment.momentId;
    const y = b.kind === "segment" ? b.segment.segmentId : b.moment.momentId;
    return time || (x < y ? -1 : x > y ? 1 : 0);
  });
}
export function momentTimestamp(offsetMs: number): string {
  const seconds = Math.floor(offsetMs / 1000);
  return [Math.floor(seconds / 60), seconds % 60]
    .map((n) => String(n).padStart(2, "0"))
    .join(":");
}
export function describeMoment(moment: RecordingMoment): string {
  switch (moment.kind) {
    case "screenshot":
    case "annotated_screenshot": {
      const label =
        moment.kind === "screenshot" ? "Screenshot" : "Annotated screenshot";
      return moment.caption ? `${label}: ${moment.caption}` : label;
    }
    case "bookmark":
      return `${moment.category.charAt(0).toUpperCase()}${moment.category.slice(1)}: ${moment.label}`;
    case "quick_note":
      return moment.noteText;
    case "action_marker":
      return `Action: ${moment.actionText}${moment.assigneeHint ? ` (${moment.assigneeHint})` : ""}`;
    default: {
      const exhaustive: never = moment;
      return exhaustive;
    }
  }
}
export function formatMomentsForMinutesContext(
  moments: readonly RecordingMoment[],
): string {
  return interleaveTranscriptAndMoments([], moments)
    .flatMap((item) =>
      item.kind === "moment"
        ? [`[${momentTimestamp(item.offsetMs)}] ${describeMoment(item.moment)}`]
        : [],
    )
    .join("\n");
}
