import {
  MinutesActionItemSchema,
  MinutesArtefactSchema,
  MinutesCitationSchema,
  MinutesDecisionSchema,
  MinutesTopicSchema,
  TRACK_ROLES,
  TrackRoleSchema,
  err,
  normalizeForQuoteMatch,
  ok,
  type MinutesActionItem,
  type MinutesArtefact,
  type MinutesCitation,
  type MinutesDecision,
  type MinutesTopic,
  type RecordingPolicy,
  type Result,
  type TrackRole,
} from "@cominutes/core";
import { Data, Effect } from "effect";
import {
  ProviderExecutionError,
  ProviderNotFoundError,
  ProviderPolicyViolationError,
  sortTranscriptSegments,
  type DispatchAuthorizer,
  type ProviderRegistry,
  type TranscriptSegment,
} from "../providers/index";
import { isRecord, readFiniteNumber, readString } from "../providers/types";

export {
  MinutesActionItemSchema,
  MinutesArtefactSchema,
  MinutesCitationSchema,
  MinutesDecisionSchema,
  MinutesTopicSchema,
  TRACK_ROLES,
  TrackRoleSchema,
  type MinutesActionItem,
  type MinutesArtefact,
  type MinutesCitation,
  type MinutesDecision,
  type MinutesTopic,
};

export type MinutesParseErrorCode =
  | "invalid-json"
  | "invalid-schema"
  | "duplicate-segment-id"
  | "unknown-segment-citation"
  | "mismatched-recording-citation"
  | "mismatched-track-role"
  | "invalid-citation-offset"
  | "quote-not-in-segment";

export class MinutesParseError extends Data.TaggedError("MinutesParseError")<{
  readonly code: MinutesParseErrorCode;
  readonly message: string;
}> {}

export class MinutesRevisionError extends Data.TaggedError(
  "MinutesRevisionError",
)<{
  readonly code: "non-monotonic-revision" | "mismatched-recording";
  readonly message: string;
}> {}

export type ParsedMinutesBody = {
  readonly summary: string;
  readonly decisions: readonly MinutesDecision[];
  readonly actionItems: readonly MinutesActionItem[];
  readonly topics: readonly MinutesTopic[];
  readonly citations: readonly MinutesCitation[];
};

export function mergeDualTrackSegments(
  segments: readonly TranscriptSegment[],
): readonly TranscriptSegment[] {
  return sortTranscriptSegments(segments);
}

export function buildMinutesPrompt(input: {
  readonly recordingId: string;
  readonly segments: readonly TranscriptSegment[];
  readonly scratchpadNotes?: string | undefined;
}): {
  readonly systemPrompt: string;
  readonly userPrompt: string;
  readonly scratchpadIncluded: boolean;
} {
  const ordered = mergeDualTrackSegments(input.segments);
  const transcriptLines = ordered.map((segment) => {
    const speaker = segment.speakerLabel ?? "unknown";
    return `[${segment.segmentId} | ${segment.trackRole} | ${segment.startMs}-${segment.endMs} | ${speaker}] ${segment.text}`;
  });
  const scratchpad = input.scratchpadNotes?.trim() ?? "";
  const scratchpadIncluded = scratchpad.length > 0;

  const sections = [
    `Recording: ${input.recordingId}`,
    "Transcript segments:",
    ...transcriptLines,
  ];
  if (scratchpadIncluded) {
    sections.push("", "Owner scratchpad notes:", scratchpad);
  }

  return {
    systemPrompt:
      "Produce strict JSON with keys summary, decisions, actionItems, topics, citations. Every citation must reference an exact segmentId, verbatim quote substring, trackRole and millisecond range from the provided transcript segments.",
    userPrompt: sections.join("\n"),
    scratchpadIncluded,
  };
}

function extractJsonPayload(rawText: string): string {
  const trimmed = rawText.trim();
  const fenceMatch = /^```(?:json)?\s*\n([\s\S]*?)\n```$/i.exec(trimmed);
  if (fenceMatch !== null && fenceMatch[1] !== undefined) {
    return fenceMatch[1].trim();
  }
  return trimmed;
}

function parseTrackRole(value: unknown): TrackRole | undefined {
  switch (value) {
    case "local_mic":
    case "system_audio":
    case "plaud_mixed":
      return value;
    default:
      return undefined;
  }
}

function parseAndVerifyCitation(
  raw: unknown,
  recordingId: string,
  segmentById: ReadonlyMap<string, TranscriptSegment>,
): Result<MinutesCitation, MinutesParseError> {
  if (!isRecord(raw)) {
    return err(
      new MinutesParseError({
        code: "invalid-schema",
        message: "Citation must be an object",
      }),
    );
  }
  const segmentId = readString(raw, "segmentId")?.trim();
  const quote = readString(raw, "quote")?.trim();
  if (
    segmentId === undefined ||
    segmentId.length === 0 ||
    quote === undefined ||
    quote.length === 0
  ) {
    return err(
      new MinutesParseError({
        code: "invalid-schema",
        message: "Citation requires non-empty segmentId and quote",
      }),
    );
  }

  const rawRecordingId = readString(raw, "recordingId");
  if (rawRecordingId !== undefined && rawRecordingId !== recordingId) {
    return err(
      new MinutesParseError({
        code: "mismatched-recording-citation",
        message:
          "Citation recording identifier does not match target recording",
      }),
    );
  }

  const segment = segmentById.get(segmentId);
  if (segment === undefined) {
    return err(
      new MinutesParseError({
        code: "unknown-segment-citation",
        message: "Citation references an unknown transcript segment",
      }),
    );
  }

  if (raw["trackRole"] !== undefined) {
    const parsedRole = parseTrackRole(raw["trackRole"]);
    if (parsedRole === undefined || parsedRole !== segment.trackRole) {
      return err(
        new MinutesParseError({
          code: "mismatched-track-role",
          message: "Citation track role does not match referenced segment",
        }),
      );
    }
  }

  const rawStartMs = raw["startMs"];
  const rawEndMs = raw["endMs"];
  const startMs =
    rawStartMs !== undefined
      ? readFiniteNumber(raw, "startMs")
      : segment.startMs;
  const endMs =
    rawEndMs !== undefined ? readFiniteNumber(raw, "endMs") : segment.endMs;

  if (
    startMs === undefined ||
    endMs === undefined ||
    !Number.isSafeInteger(startMs) ||
    !Number.isSafeInteger(endMs) ||
    startMs < segment.startMs ||
    startMs > segment.endMs ||
    endMs < segment.startMs ||
    endMs > segment.endMs ||
    endMs < startMs
  ) {
    return err(
      new MinutesParseError({
        code: "invalid-citation-offset",
        message: "Citation audio offset falls outside referenced segment range",
      }),
    );
  }

  const normalizedSegment = normalizeForQuoteMatch(segment.text);
  const normalizedQuote = normalizeForQuoteMatch(quote);
  if (
    normalizedQuote.length === 0 ||
    !normalizedSegment.includes(normalizedQuote)
  ) {
    return err(
      new MinutesParseError({
        code: "quote-not-in-segment",
        message:
          "Citation quote was not found in referenced transcript segment",
      }),
    );
  }

  return ok({
    recordingId: segment.recordingId,
    segmentId: segment.segmentId,
    trackRole: segment.trackRole,
    startMs,
    endMs,
    quote,
  });
}

export function parseMinutesOutput(
  rawText: string,
  recordingId: string,
  validSegments: readonly TranscriptSegment[],
): Result<ParsedMinutesBody, MinutesParseError> {
  const segmentById = new Map<string, TranscriptSegment>();
  for (const segment of validSegments) {
    if (segment.recordingId !== recordingId) {
      continue;
    }
    if (segmentById.has(segment.segmentId)) {
      return err(
        new MinutesParseError({
          code: "duplicate-segment-id",
          message: "Duplicate segment identifier in transcript input",
        }),
      );
    }
    segmentById.set(segment.segmentId, segment);
  }

  let parsedUnknown: unknown;
  try {
    parsedUnknown = JSON.parse(extractJsonPayload(rawText));
  } catch {
    return err(
      new MinutesParseError({
        code: "invalid-json",
        message: "Minutes output was not valid JSON",
      }),
    );
  }

  if (!isRecord(parsedUnknown)) {
    return err(
      new MinutesParseError({
        code: "invalid-schema",
        message: "Minutes JSON payload must be an object",
      }),
    );
  }

  const summary = readString(parsedUnknown, "summary")?.trim();
  if (summary === undefined || summary.length === 0) {
    return err(
      new MinutesParseError({
        code: "invalid-schema",
        message: "Minutes payload requires a non-empty summary",
      }),
    );
  }

  const rawDecisions = parsedUnknown["decisions"];
  const rawActionItems = parsedUnknown["actionItems"];
  const rawTopics = parsedUnknown["topics"];
  const rawCitations = parsedUnknown["citations"];
  if (
    !Array.isArray(rawDecisions) ||
    !Array.isArray(rawActionItems) ||
    !Array.isArray(rawTopics) ||
    !Array.isArray(rawCitations)
  ) {
    return err(
      new MinutesParseError({
        code: "invalid-schema",
        message:
          "Minutes payload requires decisions, actionItems, topics and citations arrays",
      }),
    );
  }

  const citationIndex = new Map<string, MinutesCitation>();
  const registerCitation = (citation: MinutesCitation): void => {
    const key = `${citation.segmentId}:${citation.startMs}:${citation.endMs}`;
    if (!citationIndex.has(key)) {
      citationIndex.set(key, citation);
    }
  };

  const decisions: MinutesDecision[] = [];
  for (const item of rawDecisions) {
    if (!isRecord(item)) {
      return err(
        new MinutesParseError({
          code: "invalid-schema",
          message: "Decision entry must be an object",
        }),
      );
    }
    const text = readString(item, "text")?.trim();
    if (text === undefined || text.length === 0) {
      return err(
        new MinutesParseError({
          code: "invalid-schema",
          message: "Decision requires non-empty text",
        }),
      );
    }
    const citationRes = parseAndVerifyCitation(
      item["citation"],
      recordingId,
      segmentById,
    );
    if (!citationRes.ok) {
      return citationRes;
    }
    registerCitation(citationRes.value);
    decisions.push({ text, citation: citationRes.value });
  }

  const actionItems: MinutesActionItem[] = [];
  for (const item of rawActionItems) {
    if (!isRecord(item)) {
      return err(
        new MinutesParseError({
          code: "invalid-schema",
          message: "ActionItem entry must be an object",
        }),
      );
    }
    const owner = readString(item, "owner")?.trim();
    const text = readString(item, "text")?.trim();
    if (
      owner === undefined ||
      owner.length === 0 ||
      text === undefined ||
      text.length === 0
    ) {
      return err(
        new MinutesParseError({
          code: "invalid-schema",
          message: "ActionItem requires non-empty owner and text",
        }),
      );
    }
    const dueHintRaw = readString(item, "dueHint")?.trim();
    const citationRes = parseAndVerifyCitation(
      item["citation"],
      recordingId,
      segmentById,
    );
    if (!citationRes.ok) {
      return citationRes;
    }
    registerCitation(citationRes.value);
    actionItems.push(
      dueHintRaw !== undefined && dueHintRaw.length > 0
        ? { owner, text, dueHint: dueHintRaw, citation: citationRes.value }
        : { owner, text, citation: citationRes.value },
    );
  }

  const topics: MinutesTopic[] = [];
  for (const item of rawTopics) {
    if (!isRecord(item)) {
      return err(
        new MinutesParseError({
          code: "invalid-schema",
          message: "Topic entry must be an object",
        }),
      );
    }
    const title = readString(item, "title")?.trim();
    const topicSummary = readString(item, "summary")?.trim();
    const rawTopicCitations = item["citations"];
    if (
      title === undefined ||
      title.length === 0 ||
      topicSummary === undefined ||
      topicSummary.length === 0 ||
      !Array.isArray(rawTopicCitations)
    ) {
      return err(
        new MinutesParseError({
          code: "invalid-schema",
          message: "Topic requires title, summary and citations array",
        }),
      );
    }
    const topicCitations: MinutesCitation[] = [];
    for (const rawCit of rawTopicCitations) {
      const citationRes = parseAndVerifyCitation(
        rawCit,
        recordingId,
        segmentById,
      );
      if (!citationRes.ok) {
        return citationRes;
      }
      registerCitation(citationRes.value);
      topicCitations.push(citationRes.value);
    }
    topics.push({
      title,
      summary: topicSummary,
      citations: topicCitations,
    });
  }

  for (const rawCit of rawCitations) {
    const citationRes = parseAndVerifyCitation(
      rawCit,
      recordingId,
      segmentById,
    );
    if (!citationRes.ok) {
      return citationRes;
    }
    registerCitation(citationRes.value);
  }

  const citations = [...citationIndex.values()].sort((left, right) => {
    if (left.startMs !== right.startMs) {
      return left.startMs - right.startMs;
    }
    if (left.endMs !== right.endMs) {
      return left.endMs - right.endMs;
    }
    return left.segmentId.localeCompare(right.segmentId);
  });

  return ok({
    summary,
    decisions,
    actionItems,
    topics,
    citations,
  });
}

export function appendMinutesRevision(
  history: readonly MinutesArtefact[],
  next: MinutesArtefact,
): Result<readonly MinutesArtefact[], MinutesRevisionError> {
  const previous = history[history.length - 1];
  if (previous === undefined) {
    if (next.revision !== 1) {
      return err(
        new MinutesRevisionError({
          code: "non-monotonic-revision",
          message: "Initial minutes revision must equal 1",
        }),
      );
    }
    return ok([next]);
  }
  if (previous.recordingId !== next.recordingId) {
    return err(
      new MinutesRevisionError({
        code: "mismatched-recording",
        message: "Minutes revision recording identifier does not match history",
      }),
    );
  }
  if (next.revision !== previous.revision + 1) {
    return err(
      new MinutesRevisionError({
        code: "non-monotonic-revision",
        message: "Minutes revision must increment by exactly 1",
      }),
    );
  }
  return ok([...history, next]);
}

export type GenerateMinutesInput = {
  readonly recordingId: string;
  readonly policy: RecordingPolicy;
  readonly segments: readonly TranscriptSegment[];
  readonly scratchpadNotes?: string | undefined;
  readonly priorRevisions?: readonly MinutesArtefact[] | undefined;
  readonly expectedRevision?: number | undefined;
  readonly preferredProviderId?: string | undefined;
  readonly allowedProviderIds?: readonly string[] | undefined;
  readonly isOwnerDevice?: boolean | undefined;
  readonly modelId?: string | undefined;
  readonly generatedAtMs: number;
  readonly registry: ProviderRegistry;
  readonly signal?: AbortSignal | undefined;
  readonly timeoutMs?: number | undefined;
  readonly authorizeBeforeDispatch?: DispatchAuthorizer | undefined;
};

export type GenerateMinutesResult = {
  readonly artefact: MinutesArtefact;
  readonly history: readonly MinutesArtefact[];
};

export type GenerateMinutesError =
  | ProviderPolicyViolationError
  | ProviderNotFoundError
  | ProviderExecutionError
  | MinutesParseError
  | MinutesRevisionError;

export function generateMinutes(
  input: GenerateMinutesInput,
): Effect.Effect<GenerateMinutesResult, GenerateMinutesError> {
  return Effect.gen(function* () {
    const matchingSegments = mergeDualTrackSegments(
      input.segments.filter((s) => s.recordingId === input.recordingId),
    );
    if (matchingSegments.length === 0) {
      return yield* Effect.fail(
        new MinutesParseError({
          code: "invalid-schema",
          message: "No transcript segments available for target recording",
        }),
      );
    }

    const llm = yield* input.registry.resolveLlmForStage(
      "Minutes",
      input.policy,
      {
        preferredProviderId: input.preferredProviderId,
        allowedProviderIds: input.allowedProviderIds,
        isOwnerDevice: input.isOwnerDevice,
      },
    );
    const prompt = buildMinutesPrompt({
      recordingId: input.recordingId,
      segments: matchingSegments,
      scratchpadNotes: input.scratchpadNotes,
    });
    const generated = yield* llm.generateText({
      systemPrompt: prompt.systemPrompt,
      userPrompt: prompt.userPrompt,
      modelId: input.modelId,
      responseFormat: "json",
      signal: input.signal,
      timeoutMs: input.timeoutMs,
      authorizeBeforeDispatch: input.authorizeBeforeDispatch,
    });

    const parsed = parseMinutesOutput(
      generated.text,
      input.recordingId,
      matchingSegments,
    );
    if (!parsed.ok) {
      return yield* Effect.fail(parsed.error);
    }

    const prior = input.priorRevisions ?? [];
    const lastPrior = prior[prior.length - 1];
    const computedRevision =
      lastPrior !== undefined ? lastPrior.revision + 1 : 1;
    if (
      input.expectedRevision !== undefined &&
      input.expectedRevision !== computedRevision
    ) {
      return yield* Effect.fail(
        new MinutesRevisionError({
          code: "non-monotonic-revision",
          message:
            "Expected minutes revision diverges from authoritative history",
        }),
      );
    }

    const artefact: MinutesArtefact = {
      recordingId: input.recordingId,
      revision: computedRevision,
      providerId: generated.providerId,
      modelId: generated.modelId,
      locality: generated.locality,
      generatedAtMs: input.generatedAtMs,
      summary: parsed.value.summary,
      decisions: parsed.value.decisions,
      actionItems: parsed.value.actionItems,
      topics: parsed.value.topics,
      citations: parsed.value.citations,
      scratchpadIncluded: prompt.scratchpadIncluded,
    };

    const appended = appendMinutesRevision(prior, artefact);
    if (!appended.ok) {
      return yield* Effect.fail(appended.error);
    }

    return {
      artefact,
      history: appended.value,
    };
  });
}
