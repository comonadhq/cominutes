import type {
  MinutesArtefact,
  RecordingSource,
  TrackRole,
  TranscriptSegmentRecord,
  WordTiming,
} from "@cominutes/core";
import {
  formatAudioOffsetMs,
  type MinutesDocument,
  type ProviderOption,
  type TranscriptLine,
  type TranscriptWord,
  type WaveformTrackInput,
} from "@cominutes/ui";
import type { PersistedPlaudSummary } from "../db/desktop-store";
import type { DesktopRecordingDetail } from "../ipc-contract";
import type { DesktopProviderInfo } from "../worker-engine";

export type SourceBadgeInfo = {
  readonly label: string;
  readonly category: "mac" | "plaud" | "import";
};

export function describeRecordingSource(
  source: RecordingSource,
  recordingId: string,
): SourceBadgeInfo {
  switch (source) {
    case "desktop_macos":
      return { label: "Mac Dual-Track", category: "mac" };
    case "desktop_windows":
      return { label: "Windows Capture", category: "mac" };
    case "desktop_linux":
      return { label: "Linux Capture", category: "mac" };
    case "plaud_note":
      return recordingId.startsWith("plaud:export:")
        ? { label: "Plaud Export", category: "plaud" }
        : { label: "Plaud BLE", category: "plaud" };
    case "mobile_ios":
      return { label: "iOS Capture", category: "import" };
    case "mobile_android":
      return { label: "Android Capture", category: "import" };
    case "import":
      return { label: "Audio Import", category: "import" };
    default: {
      const exhaustive: never = source;
      return exhaustive;
    }
  }
}

export type TranscriptSegmentViewInput = TranscriptSegmentRecord & {
  readonly words?: readonly (WordTiming | TranscriptWord)[];
};

function toTranscriptWord(word: WordTiming | TranscriptWord): TranscriptWord {
  if ("word" in word) {
    return {
      text: word.word.trim(),
      startMs: word.startMs,
      endMs: word.endMs,
    };
  }
  return {
    text: word.text.trim(),
    startMs: word.startMs,
    endMs: word.endMs,
  };
}

function tokenizeSegmentText(text: string): readonly string[] {
  return text
    .trim()
    .split(/\s+/)
    .filter((token) => token.length > 0);
}

function wordsMatchSegment(
  words: readonly TranscriptWord[],
  segment: {
    readonly text: string;
    readonly startMs: number;
    readonly endMs: number;
  },
): boolean {
  const segmentTokens = tokenizeSegmentText(segment.text);
  if (segmentTokens.length === 0 || words.length !== segmentTokens.length) {
    return false;
  }
  const enforceSegmentRange =
    Number.isFinite(segment.startMs) &&
    Number.isFinite(segment.endMs) &&
    segment.endMs >= segment.startMs;

  let prevEndMs = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i];
    const expectedToken = segmentTokens[i];
    if (word === undefined || expectedToken === undefined) {
      return false;
    }
    if (word.text !== expectedToken) {
      return false;
    }
    if (
      !Number.isFinite(word.startMs) ||
      !Number.isFinite(word.endMs) ||
      word.startMs < 0 ||
      word.endMs < word.startMs ||
      word.startMs < prevEndMs
    ) {
      return false;
    }
    if (
      enforceSegmentRange &&
      (word.startMs < segment.startMs || word.endMs > segment.endMs)
    ) {
      return false;
    }
    prevEndMs = word.endMs;
  }
  return true;
}

export function fallbackSpeakerLabelForTrackRole(trackRole: TrackRole): string {
  switch (trackRole) {
    case "local_mic":
      return "Vault Owner";
    case "system_audio":
      return "Remote Speaker";
    case "plaud_mixed":
      return "Speaker";
    default: {
      const exhaustive: never = trackRole;
      return exhaustive;
    }
  }
}

export function fallbackTrackRoleForSpeakerLabel(
  displayLabel: string,
): TrackRole | undefined {
  switch (displayLabel) {
    case "Vault Owner":
      return "local_mic";
    case "Remote Speaker":
      return "system_audio";
    case "Speaker":
      return "plaud_mixed";
    default:
      return undefined;
  }
}

export function buildTranscriptLines(
  segments: readonly TranscriptSegmentViewInput[],
): readonly TranscriptLine[] {
  return segments.map((seg) => {
    let words: readonly TranscriptWord[] | undefined;
    const candidateWords =
      seg.words !== undefined && seg.words.length > 0
        ? seg.words.map(toTranscriptWord)
        : undefined;
    if (
      candidateWords !== undefined &&
      wordsMatchSegment(candidateWords, seg)
    ) {
      words = candidateWords;
    } else {
      const rawWords = tokenizeSegmentText(seg.text);
      const totalDuration = Math.max(0, seg.endMs - seg.startMs);
      const stepMs =
        rawWords.length > 0 ? Math.floor(totalDuration / rawWords.length) : 0;
      words =
        rawWords.length > 0
          ? rawWords.map((word, index) => {
              const wordStart = seg.startMs + index * stepMs;
              const wordEnd =
                index === rawWords.length - 1
                  ? seg.endMs
                  : Math.min(seg.endMs, wordStart + Math.max(1, stepMs));
              return { text: word, startMs: wordStart, endMs: wordEnd };
            })
          : undefined;
    }

    return {
      segmentId: seg.segmentId,
      trackRole: seg.trackRole,
      speakerLabel:
        seg.speakerLabel !== undefined && seg.speakerLabel.trim().length > 0
          ? seg.speakerLabel
          : fallbackSpeakerLabelForTrackRole(seg.trackRole),
      startMs: seg.startMs,
      endMs: seg.endMs,
      text: seg.text,
      ...(words !== undefined ? { words } : {}),
    };
  });
}

export function buildWaveformTracks(
  detail: DesktopRecordingDetail,
): readonly WaveformTrackInput[] {
  if (detail.tracks.length === 0) {
    return [
      {
        trackRole: "plaud_mixed",
        label: "Transcript only",
        waveformPeaks: {
          version: 1,
          bucketCount: 32,
          peaks: Array.from({ length: 32 }, () => 18),
        },
      },
    ];
  }
  return detail.tracks.map((track) => ({
    trackRole: track.trackRole,
    waveformPeaks: track.waveformPeaks ?? {
      version: 1,
      bucketCount: 48,
      peaks: Array.from({ length: 48 }, (_, idx) =>
        Math.round(40 + Math.abs(Math.sin(idx * 0.45)) * 120),
      ),
    },
  }));
}

export function minutesArtefactToDocument(
  artefact: MinutesArtefact,
  title: string,
  completedActionIds: ReadonlySet<string>,
): MinutesDocument {
  const recordingScope = encodeURIComponent(artefact.recordingId);
  return {
    title: `${title} — Rev ${artefact.revision}`,
    summary: artefact.summary,
    decisions: artefact.decisions.map((decision, idx) => ({
      id: `${recordingScope}:dec-${artefact.revision}-${idx}`,
      text: decision.text,
      citations: [
        {
          segmentId: decision.citation.segmentId,
          startMs: decision.citation.startMs,
          label: formatAudioOffsetMs(decision.citation.startMs),
        },
      ],
    })),
    actionItems: artefact.actionItems.map((item, idx) => {
      const id = `${recordingScope}:act-${artefact.revision}-${idx}`;
      return {
        id,
        text:
          item.dueHint !== undefined
            ? `${item.text} (${item.dueHint})`
            : item.text,
        owner: item.owner,
        completed: completedActionIds.has(id),
        citations: [
          {
            segmentId: item.citation.segmentId,
            startMs: item.citation.startMs,
            label: formatAudioOffsetMs(item.citation.startMs),
          },
        ],
      };
    }),
    topics: artefact.topics.map((topic, idx) => ({
      id: `${recordingScope}:top-${artefact.revision}-${idx}`,
      heading: topic.title,
      summary: topic.summary,
      citations: topic.citations.map((citation) => ({
        segmentId: citation.segmentId,
        startMs: citation.startMs,
        label: formatAudioOffsetMs(citation.startMs),
      })),
    })),
  };
}

export function buildEmptyMinutesDocument(
  title: string,
  plaudSummaries: readonly PersistedPlaudSummary[],
): MinutesDocument {
  if (plaudSummaries.length > 0) {
    const first = plaudSummaries[0];
    return {
      title,
      summary:
        first !== undefined
          ? `Imported Plaud summary (${first.fileName}) is preserved below. Click Generate Minutes to synthesize structured, timestamp-cited CoMinutes.`
          : "Click Generate Minutes to synthesize structured, timestamp-cited CoMinutes.",
      decisions: [],
      actionItems: [],
      topics: [],
    };
  }
  return {
    title,
    summary:
      "No CoMinutes revision generated yet. Click Generate Minutes to run local or explicitly opted-in inference with verifiable audio citations.",
    decisions: [],
    actionItems: [],
    topics: [],
  };
}

export function toProviderOptions(
  providers: readonly DesktopProviderInfo[],
): readonly ProviderOption[] {
  return providers.map((provider) => {
    const stages: ("audio" | "text")[] = [];
    if (
      provider.stages.includes("Transcribe") ||
      provider.stages.includes("Diarise")
    ) {
      stages.push("audio");
    }
    if (
      provider.stages.includes("Minutes") ||
      provider.stages.includes("Embed")
    ) {
      stages.push("text");
    }
    return {
      id: provider.id,
      name: `${provider.displayName} (${provider.defaultModel})`,
      locality: provider.locality,
      stages,
      retentionNote: provider.retentionNote,
    };
  });
}

export function formatRelativeTimestamp(timestampMs: number): string {
  const date = new Date(timestampMs);
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  const day = String(date.getUTCDate()).padStart(2, "0");
  const hours = String(date.getUTCHours()).padStart(2, "0");
  const mins = String(date.getUTCMinutes()).padStart(2, "0");
  return `${year}-${month}-${day} ${hours}:${mins}`;
}
