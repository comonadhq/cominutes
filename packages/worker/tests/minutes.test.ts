import { describe, expect, test } from "bun:test";
import {
  DEFAULT_RECORDING_POLICY,
  MinutesArtefactSchema,
  type RecordingPolicy,
} from "@cominutes/core";
import { Effect, Schema } from "effect";
import {
  appendMinutesRevision,
  buildMinutesPrompt,
  generateMinutes,
  mergeDualTrackSegments,
  parseMinutesOutput,
} from "../src/minutes/index";
import {
  SecretResolutionError,
  createDefaultProviderRegistry,
  type SecretKeyRef,
  type SecretResolver,
  type TranscriptSegment,
} from "../src/providers/index";

const FIRST_SEGMENT: TranscriptSegment = {
  segmentId: "seg-sys-1",
  recordingId: "rec-q1",
  trackRole: "system_audio",
  speakerLabel: "Alex",
  startMs: 4_000,
  endMs: 9_500,
  text: "Let us lock the release date for Friday and cut the tag after QA.",
};

const DUAL_TRACK_SEGMENTS: readonly TranscriptSegment[] = [
  FIRST_SEGMENT,
  {
    segmentId: "seg-mic-1",
    recordingId: "rec-q1",
    trackRole: "local_mic",
    speakerLabel: "Owner",
    startMs: 1_000,
    endMs: 3_800,
    text: "I will prepare the macOS signing notarization checklist today.",
  },
  {
    segmentId: "seg-mic-2",
    recordingId: "rec-q1",
    trackRole: "local_mic",
    speakerLabel: "Owner",
    startMs: 10_000,
    endMs: 14_200,
    text: "Sounds good, Friday morning works for me.",
  },
];

const VALID_LLM_MINUTES_JSON = JSON.stringify({
  summary:
    "Team agreed to lock the release for Friday after QA, with the owner preparing macOS signing notarization today.",
  decisions: [
    {
      text: "Lock the release date for Friday after QA completes.",
      citation: {
        segmentId: "seg-sys-1",
        trackRole: "system_audio",
        startMs: 4_000,
        endMs: 6_500,
        quote: "lock the release date for Friday",
      },
    },
  ],
  actionItems: [
    {
      owner: "Owner",
      text: "Prepare the macOS signing notarization checklist.",
      dueHint: "today",
      citation: {
        segmentId: "seg-mic-1",
        trackRole: "local_mic",
        startMs: 1_000,
        endMs: 3_800,
        quote: "prepare the macOS signing notarization checklist today",
      },
    },
  ],
  topics: [
    {
      title: "Release schedule",
      summary: "Confirmed Friday morning release window and QA tag cut.",
      citations: [
        {
          segmentId: "seg-sys-1",
          startMs: 6_600,
          endMs: 9_500,
          quote: "cut the tag after QA",
        },
        {
          segmentId: "seg-mic-2",
          quote: "Friday morning works for me.",
        },
      ],
    },
  ],
  citations: [
    {
      segmentId: "seg-mic-1",
      startMs: 1_000,
      endMs: 3_800,
      quote: "prepare the macOS signing notarization checklist today",
    },
  ],
});

function createTestSecrets(
  map: Readonly<Record<string, string>>,
): SecretResolver {
  return {
    resolveSecret(ref: SecretKeyRef) {
      const value = map[ref.providerId];
      if (value === undefined) {
        return Effect.fail(
          new SecretResolutionError({
            providerId: ref.providerId,
            reason: "not-found",
          }),
        );
      }
      return Effect.succeed(value);
    },
  };
}

describe("structured Minutes generation and hardened citation verification [control:minutes-citations]", () => {
  test("merges dual-track segments chronologically and preserves distinct offset citations within one segment", () => {
    const merged = mergeDualTrackSegments(DUAL_TRACK_SEGMENTS);
    expect(merged).toEqual([
      {
        segmentId: "seg-mic-1",
        recordingId: "rec-q1",
        trackRole: "local_mic",
        speakerLabel: "Owner",
        startMs: 1_000,
        endMs: 3_800,
        text: "I will prepare the macOS signing notarization checklist today.",
      },
      {
        segmentId: "seg-sys-1",
        recordingId: "rec-q1",
        trackRole: "system_audio",
        speakerLabel: "Alex",
        startMs: 4_000,
        endMs: 9_500,
        text: "Let us lock the release date for Friday and cut the tag after QA.",
      },
      {
        segmentId: "seg-mic-2",
        recordingId: "rec-q1",
        trackRole: "local_mic",
        speakerLabel: "Owner",
        startMs: 10_000,
        endMs: 14_200,
        text: "Sounds good, Friday morning works for me.",
      },
    ]);

    const prompt = buildMinutesPrompt({
      recordingId: "rec-q1",
      segments: merged,
      scratchpadNotes: "Remember to verify Apple notarization staple step.",
    });
    expect(prompt.userPrompt).toContain("seg-mic-1");
    expect(prompt.userPrompt).toContain(
      "Remember to verify Apple notarization",
    );

    const parsed = parseMinutesOutput(
      VALID_LLM_MINUTES_JSON,
      "rec-q1",
      DUAL_TRACK_SEGMENTS,
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const segSysCitations = parsed.value.citations.filter(
      (c) => c.segmentId === "seg-sys-1",
    );
    expect(segSysCitations.length).toBe(2);
    expect(segSysCitations.map((c) => [c.startMs, c.endMs])).toEqual([
      [4_000, 6_500],
      [6_600, 9_500],
    ]);
  });

  test("rejects duplicate input segment IDs, forged quotes not in segment text, and never echoes untrusted IDs in errors", () => {
    const duplicated = parseMinutesOutput(VALID_LLM_MINUTES_JSON, "rec-q1", [
      ...DUAL_TRACK_SEGMENTS,
      FIRST_SEGMENT,
    ]);
    expect(duplicated.ok).toBe(false);
    if (!duplicated.ok) {
      expect(duplicated.error.code).toBe("duplicate-segment-id");
    }

    const forgedQuote = JSON.stringify({
      summary: "Summary",
      decisions: [
        {
          text: "Forged",
          citation: {
            segmentId: "seg-mic-1",
            quote: "we promised a million dollar refund",
          },
        },
      ],
      actionItems: [],
      topics: [],
      citations: [],
    });
    const resForged = parseMinutesOutput(
      forgedQuote,
      "rec-q1",
      DUAL_TRACK_SEGMENTS,
    );
    expect(resForged.ok).toBe(false);
    if (!resForged.ok) {
      expect(resForged.error.code).toBe("quote-not-in-segment");
    }

    const unknownSegmentMarker = "synthetic-unknown-segment-marker-999";
    const markerInUnknownId = JSON.stringify({
      summary: "Summary",
      decisions: [
        {
          text: "Decision",
          citation: {
            segmentId: unknownSegmentMarker,
            quote: "any quote",
          },
        },
      ],
      actionItems: [],
      topics: [],
      citations: [],
    });
    const resUnknown = parseMinutesOutput(
      markerInUnknownId,
      "rec-q1",
      DUAL_TRACK_SEGMENTS,
    );
    expect(resUnknown.ok).toBe(false);
    if (!resUnknown.ok) {
      expect(resUnknown.error.code).toBe("unknown-segment-citation");
      expect(resUnknown.error.message).not.toContain(unknownSegmentMarker);
    }
  });

  test("generates cited MinutesArtefact and preserves prior revisions immutably", async () => {
    const registry = createDefaultProviderRegistry({
      commandRunner: async () => ({ exitCode: 0, stdout: "{}", stderr: "" }),
      httpFetcher: async (req) => {
        if (req.url.includes("/api/chat")) {
          return {
            status: 200,
            bodyText: JSON.stringify({
              message: { role: "assistant", content: VALID_LLM_MINUTES_JSON },
            }),
          };
        }
        return {
          status: 200,
          bodyText: JSON.stringify({
            content: [
              {
                type: "text",
                text: `\`\`\`json\n${VALID_LLM_MINUTES_JSON}\n\`\`\``,
              },
            ],
          }),
        };
      },
      secretResolver: createTestSecrets({
        "cloud:anthropic": "sk-ant-minutes-key-1234",
      }),
    });

    const rev1 = await Effect.runPromise(
      generateMinutes({
        recordingId: "rec-q1",
        policy: DEFAULT_RECORDING_POLICY,
        segments: DUAL_TRACK_SEGMENTS,
        scratchpadNotes: "Verify notarization staple.",
        preferredProviderId: "local:ollama",
        generatedAtMs: 50_000,
        registry,
      }),
    );
    expect(rev1.artefact.revision).toBe(1);
    const rev1Snapshot = structuredClone(rev1.artefact);

    const cloudTextPolicy: RecordingPolicy = {
      inference: { audio: "LocalOnly", text: "CloudAllowed" },
      visibility: "LocalOnly",
    };

    const rev2 = await Effect.runPromise(
      generateMinutes({
        recordingId: "rec-q1",
        policy: cloudTextPolicy,
        segments: DUAL_TRACK_SEGMENTS,
        priorRevisions: rev1.history,
        preferredProviderId: "cloud:anthropic",
        generatedAtMs: 60_000,
        registry,
      }),
    );
    expect(rev2.artefact.revision).toBe(2);
    expect(rev2.history[0]).toEqual(rev1Snapshot);
    expect(appendMinutesRevision(rev2.history, rev1.artefact).ok).toBe(false);

    expect(
      Schema.decodeUnknownSync(MinutesArtefactSchema)(rev1.artefact).revision,
    ).toBe(1);
    expect(() =>
      Schema.decodeUnknownSync(MinutesArtefactSchema)({
        ...rev1.artefact,
        revision: 0,
      }),
    ).toThrow();
    expect(() =>
      Schema.decodeUnknownSync(MinutesArtefactSchema)({
        ...rev1.artefact,
        revision: 1.5,
      }),
    ).toThrow();
  });
});
