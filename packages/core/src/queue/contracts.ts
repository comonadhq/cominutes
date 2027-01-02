import { Schema } from "effect";
import { TRACK_ROLES, type SqlError } from "../db/schema";
import type { RecordingPolicy } from "../policy/index";
import { err, ok, type Result } from "../result";
import {
  advanceHubEpoch,
  applyRecordingPolicy,
  assertLeaseAuthorizedForDispatch,
  commitJobResult,
  createEmptyQueueState,
  enqueueJob,
  failJob,
  heartbeatLease,
  isLocalityAllowedForJob,
  leaseNextJob,
  requeueJobForNewRevision,
} from "./engine";
import {
  NonEmptyTrimmedStringSchema,
  NonNegativeSafeIntSchema,
  PositiveSafeIntSchema,
  WorkerLocalitySchema,
  authoritativeProviderLocality,
  computeEffectiveLocality,
  getQueueJob,
  stageInferenceClass,
  type EnqueueJobInput,
  type FailureReasonCode,
  type JobCommitPayload,
  type JobLease,
  type JobLeasedState,
  type QueueError,
  type QueueJob,
  type QueueState,
  type WorkerId,
  type WorkerRegistration,
} from "./types";

export { TRACK_ROLES };

export const TrackRoleSchema = Schema.Literals(TRACK_ROLES);

export const WordTimingSchema = Schema.Struct({
  word: Schema.String,
  startMs: NonNegativeSafeIntSchema,
  endMs: NonNegativeSafeIntSchema,
  confidence: Schema.optional(Schema.Number),
});

export type WordTiming = Schema.Schema.Type<typeof WordTimingSchema>;

export function normalizeForQuoteMatch(text: string): string {
  return text.trim().replace(/\s+/g, " ").toLowerCase();
}

export function isValidDenseEmbeddingVector(
  vec: unknown,
): vec is readonly number[] {
  if (!Array.isArray(vec) || vec.length === 0) {
    return false;
  }
  for (let i = 0; i < vec.length; i++) {
    if (!Object.hasOwn(vec, i)) {
      return false;
    }
    const value: unknown = vec[i];
    if (typeof value !== "number" || !Number.isFinite(value)) {
      return false;
    }
  }
  return true;
}

export const FiniteNonEmptyVectorSchema = Schema.declare(
  (value): value is readonly number[] => isValidDenseEmbeddingVector(value),
);

export const TranscriptSegmentSchema = Schema.Struct({
  segmentId: NonEmptyTrimmedStringSchema,
  recordingId: NonEmptyTrimmedStringSchema,
  trackRole: TrackRoleSchema,
  speakerLabel: Schema.optional(
    Schema.Union([Schema.String, Schema.Undefined]),
  ),
  startMs: NonNegativeSafeIntSchema,
  endMs: NonNegativeSafeIntSchema,
  text: NonEmptyTrimmedStringSchema,
  words: Schema.optional(Schema.Array(WordTimingSchema)),
});

export type TranscriptSegment = Schema.Schema.Type<
  typeof TranscriptSegmentSchema
>;

export const SpeakerEmbeddingSchema = Schema.Struct({
  speakerLabel: NonEmptyTrimmedStringSchema,
  trackRole: TrackRoleSchema,
  vector: FiniteNonEmptyVectorSchema,
});

export type SpeakerEmbedding = Schema.Schema.Type<
  typeof SpeakerEmbeddingSchema
>;

export const EnrolledVoiceprintSchema = Schema.Struct({
  personId: NonEmptyTrimmedStringSchema,
  displayName: NonEmptyTrimmedStringSchema,
  vector: FiniteNonEmptyVectorSchema,
});

export type EnrolledVoiceprint = Schema.Schema.Type<
  typeof EnrolledVoiceprintSchema
>;

export const VoiceprintMatchSchema = Schema.Struct({
  speakerLabel: NonEmptyTrimmedStringSchema,
  trackRole: TrackRoleSchema,
  matchedPersonId: Schema.optional(
    Schema.Union([Schema.String, Schema.Undefined]),
  ),
  score: Schema.Number,
});

export type VoiceprintMatch = Schema.Schema.Type<typeof VoiceprintMatchSchema>;

export const Uint8ArraySchema = Schema.declare(
  (value): value is Uint8Array => value instanceof Uint8Array,
);

export const SttTrackInputSchema = Schema.Struct({
  trackRole: TrackRoleSchema,
  audioPath: NonEmptyTrimmedStringSchema,
  audioBytes: Schema.optional(Uint8ArraySchema),
  mimeType: Schema.optional(NonEmptyTrimmedStringSchema),
});

export type SttTrackInput = Schema.Schema.Type<typeof SttTrackInputSchema>;

export const SttTranscribeOutputSchema = Schema.Struct({
  providerId: NonEmptyTrimmedStringSchema,
  modelId: NonEmptyTrimmedStringSchema,
  locality: WorkerLocalitySchema,
  segments: Schema.Array(TranscriptSegmentSchema),
  speakerEmbeddings: Schema.optional(Schema.Array(SpeakerEmbeddingSchema)),
});

export type SttTranscribeOutput = Schema.Schema.Type<
  typeof SttTranscribeOutputSchema
>;

export const MinutesCitationSchema = Schema.Struct({
  recordingId: NonEmptyTrimmedStringSchema,
  segmentId: NonEmptyTrimmedStringSchema,
  trackRole: TrackRoleSchema,
  startMs: NonNegativeSafeIntSchema,
  endMs: NonNegativeSafeIntSchema,
  quote: NonEmptyTrimmedStringSchema,
});

export type MinutesCitation = Schema.Schema.Type<typeof MinutesCitationSchema>;

export const MinutesDecisionSchema = Schema.Struct({
  text: NonEmptyTrimmedStringSchema,
  citation: MinutesCitationSchema,
});

export type MinutesDecision = Schema.Schema.Type<typeof MinutesDecisionSchema>;

export const MinutesActionItemSchema = Schema.Struct({
  owner: NonEmptyTrimmedStringSchema,
  text: NonEmptyTrimmedStringSchema,
  dueHint: Schema.optional(NonEmptyTrimmedStringSchema),
  citation: MinutesCitationSchema,
});

export type MinutesActionItem = Schema.Schema.Type<
  typeof MinutesActionItemSchema
>;

export const MinutesTopicSchema = Schema.Struct({
  title: NonEmptyTrimmedStringSchema,
  summary: NonEmptyTrimmedStringSchema,
  citations: Schema.Array(MinutesCitationSchema),
});

export type MinutesTopic = Schema.Schema.Type<typeof MinutesTopicSchema>;

export const MinutesArtefactSchema = Schema.Struct({
  recordingId: NonEmptyTrimmedStringSchema,
  revision: PositiveSafeIntSchema,
  providerId: NonEmptyTrimmedStringSchema,
  modelId: NonEmptyTrimmedStringSchema,
  locality: WorkerLocalitySchema,
  generatedAtMs: NonNegativeSafeIntSchema,
  summary: NonEmptyTrimmedStringSchema,
  decisions: Schema.Array(MinutesDecisionSchema),
  actionItems: Schema.Array(MinutesActionItemSchema),
  topics: Schema.Array(MinutesTopicSchema),
  citations: Schema.Array(MinutesCitationSchema),
  scratchpadIncluded: Schema.Boolean,
});

export type MinutesArtefact = Schema.Schema.Type<typeof MinutesArtefactSchema>;

export const TranscribeStageInputSchema = Schema.Struct({
  stage: Schema.Literal("Transcribe"),
  recordingId: NonEmptyTrimmedStringSchema,
  tracks: Schema.Array(SttTrackInputSchema),
  language: Schema.optional(NonEmptyTrimmedStringSchema),
  modelId: Schema.optional(NonEmptyTrimmedStringSchema),
});

export type TranscribeStageInput = Schema.Schema.Type<
  typeof TranscribeStageInputSchema
>;

export const DiariseStageInputSchema = Schema.Struct({
  stage: Schema.Literal("Diarise"),
  recordingId: NonEmptyTrimmedStringSchema,
  tracks: Schema.Array(SttTrackInputSchema),
  language: Schema.optional(NonEmptyTrimmedStringSchema),
  modelId: Schema.optional(NonEmptyTrimmedStringSchema),
});

export type DiariseStageInput = Schema.Schema.Type<
  typeof DiariseStageInputSchema
>;

export const MatchVoiceprintsStageInputSchema = Schema.Struct({
  stage: Schema.Literal("MatchVoiceprints"),
  recordingId: NonEmptyTrimmedStringSchema,
  speakerEmbeddings: Schema.Array(SpeakerEmbeddingSchema),
  enrolledVoiceprints: Schema.Array(EnrolledVoiceprintSchema),
  minCosineSimilarity: Schema.optional(Schema.Number),
});

export type MatchVoiceprintsStageInput = Schema.Schema.Type<
  typeof MatchVoiceprintsStageInputSchema
>;

export const EmbedStageInputSchema = Schema.Struct({
  stage: Schema.Literal("Embed"),
  recordingId: NonEmptyTrimmedStringSchema,
  segments: Schema.Array(TranscriptSegmentSchema),
  modelId: Schema.optional(NonEmptyTrimmedStringSchema),
});

export type EmbedStageInput = Schema.Schema.Type<typeof EmbedStageInputSchema>;

export const MinutesStageInputSchema = Schema.Struct({
  stage: Schema.Literal("Minutes"),
  recordingId: NonEmptyTrimmedStringSchema,
  segments: Schema.Array(TranscriptSegmentSchema),
  scratchpadNotes: Schema.optional(Schema.String),
  modelId: Schema.optional(NonEmptyTrimmedStringSchema),
});

export type MinutesStageInput = Schema.Schema.Type<
  typeof MinutesStageInputSchema
>;

export const StageJobInputSchema = Schema.Union([
  TranscribeStageInputSchema,
  DiariseStageInputSchema,
  MatchVoiceprintsStageInputSchema,
  EmbedStageInputSchema,
  MinutesStageInputSchema,
]);

export type StageJobInput = Schema.Schema.Type<typeof StageJobInputSchema>;

export const TranscribeStageResultSchema = Schema.Struct({
  kind: Schema.Literal("transcribe"),
  stage: Schema.Literal("Transcribe"),
  recordingId: NonEmptyTrimmedStringSchema,
  providerId: NonEmptyTrimmedStringSchema,
  effectiveLocality: WorkerLocalitySchema,
  output: SttTranscribeOutputSchema,
});

export type TranscribeStageResult = Schema.Schema.Type<
  typeof TranscribeStageResultSchema
>;

export const DiariseStageResultSchema = Schema.Struct({
  kind: Schema.Literal("diarise"),
  stage: Schema.Literal("Diarise"),
  recordingId: NonEmptyTrimmedStringSchema,
  providerId: NonEmptyTrimmedStringSchema,
  effectiveLocality: WorkerLocalitySchema,
  output: SttTranscribeOutputSchema,
});

export type DiariseStageResult = Schema.Schema.Type<
  typeof DiariseStageResultSchema
>;

export const MatchVoiceprintsStageResultSchema = Schema.Struct({
  kind: Schema.Literal("match_voiceprints"),
  stage: Schema.Literal("MatchVoiceprints"),
  recordingId: NonEmptyTrimmedStringSchema,
  providerId: NonEmptyTrimmedStringSchema,
  effectiveLocality: Schema.Literal("local"),
  matches: Schema.Array(VoiceprintMatchSchema),
});

export type MatchVoiceprintsStageResult = Schema.Schema.Type<
  typeof MatchVoiceprintsStageResultSchema
>;

export const EmbedStageResultSchema = Schema.Struct({
  kind: Schema.Literal("embed"),
  stage: Schema.Literal("Embed"),
  recordingId: NonEmptyTrimmedStringSchema,
  providerId: NonEmptyTrimmedStringSchema,
  modelId: NonEmptyTrimmedStringSchema,
  effectiveLocality: WorkerLocalitySchema,
  vectors: Schema.Array(
    Schema.Struct({
      segmentId: NonEmptyTrimmedStringSchema,
      vector: FiniteNonEmptyVectorSchema,
    }),
  ),
});

export type EmbedStageResult = Schema.Schema.Type<
  typeof EmbedStageResultSchema
>;

export const MinutesStageResultSchema = Schema.Struct({
  kind: Schema.Literal("minutes"),
  stage: Schema.Literal("Minutes"),
  recordingId: NonEmptyTrimmedStringSchema,
  providerId: NonEmptyTrimmedStringSchema,
  effectiveLocality: WorkerLocalitySchema,
  artefact: MinutesArtefactSchema,
  history: Schema.Array(MinutesArtefactSchema),
});

export type MinutesStageResult = Schema.Schema.Type<
  typeof MinutesStageResultSchema
>;

export const WorkerJobArtifactSchema = Schema.Union([
  TranscribeStageResultSchema,
  DiariseStageResultSchema,
  MatchVoiceprintsStageResultSchema,
  EmbedStageResultSchema,
  MinutesStageResultSchema,
]);

export type WorkerJobArtifact = Schema.Schema.Type<
  typeof WorkerJobArtifactSchema
>;

export type QueueCoordinatorError =
  | QueueError
  | SqlError
  | { readonly kind: "corrupt-queue-row"; readonly message: string };

export interface QueueCoordinator {
  readonly enqueue: (
    input: EnqueueJobInput,
    stageInput: StageJobInput,
  ) => Promise<Result<QueueState, QueueCoordinatorError>>;
  readonly leaseNext: (
    worker: WorkerRegistration,
    nowMs: number,
  ) => Promise<Result<JobLease | undefined, QueueCoordinatorError>>;
  readonly heartbeat: (
    jobId: string,
    workerId: WorkerId,
    epoch: number,
    fencingToken: number,
    nowMs: number,
  ) => Promise<Result<void, QueueCoordinatorError>>;
  readonly assertLeaseAuthorized: (
    jobId: string,
    workerId: WorkerId,
    epoch: number,
    fencingToken: number,
    nowMs: number,
  ) => Promise<Result<void, QueueCoordinatorError>>;
  readonly getAuthorizedJobInput: (
    jobId: string,
    workerId: WorkerId,
    epoch: number,
    fencingToken: number,
    nowMs: number,
  ) => Promise<Result<StageJobInput, QueueCoordinatorError>>;
  readonly getMinutesHistory: (
    recordingId: string,
  ) => Promise<Result<readonly MinutesArtefact[], QueueCoordinatorError>>;
  readonly commit: (
    jobId: string,
    workerId: WorkerId,
    epoch: number,
    fencingToken: number,
    payload: JobCommitPayload,
    artifact: WorkerJobArtifact,
    nowMs: number,
  ) => Promise<
    Result<{ readonly artefactRevision: number }, QueueCoordinatorError>
  >;
  readonly fail: (
    jobId: string,
    workerId: WorkerId,
    epoch: number,
    fencingToken: number,
    reason: FailureReasonCode,
    nowMs: number,
  ) => Promise<Result<void, QueueCoordinatorError>>;
  readonly requeueForNewRevision: (
    jobId: string,
    enqueuedAtMs: number,
  ) => Promise<Result<QueueState, QueueCoordinatorError>>;
  readonly advanceEpoch: () => Promise<
    Result<QueueState, QueueCoordinatorError>
  >;
  readonly applyRecordingPolicy: (
    recordingId: string,
    policy: RecordingPolicy,
  ) => Promise<Result<QueueState, QueueCoordinatorError>>;
  readonly getArtifact: (
    jobId: string,
  ) => Promise<Result<WorkerJobArtifact | undefined, QueueCoordinatorError>>;
  readonly getJobInputModelId: (
    jobId: string,
  ) => Promise<Result<string | undefined, QueueCoordinatorError>>;
  readonly getState: () => Promise<Result<QueueState, QueueCoordinatorError>>;
}

export function parseStageInputModelId(
  rawJson: string,
): Result<string | undefined, QueueCoordinatorError> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return err({
      kind: "corrupt-queue-row",
      message: "Corrupt input_payload_json in queue_jobs",
    });
  }
  if (!isPlainRecord(parsed)) {
    return err({
      kind: "corrupt-queue-row",
      message: "Corrupt input_payload_json in queue_jobs",
    });
  }
  const modelId = parsed["modelId"];
  if (modelId === undefined) {
    return ok(undefined);
  }
  if (typeof modelId !== "string") {
    return err({
      kind: "corrupt-queue-row",
      message: "Corrupt modelId in input_payload_json",
    });
  }
  return ok(modelId);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasUnexpectedKeys(
  record: Record<string, unknown>,
  allowed: ReadonlySet<string>,
): boolean {
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      return true;
    }
  }
  return false;
}

function parseTrackRoleValue(
  value: unknown,
): Schema.Schema.Type<typeof TrackRoleSchema> | undefined {
  switch (value) {
    case "local_mic":
    case "system_audio":
    case "plaud_mixed":
      return value;
    default:
      return undefined;
  }
}

function encodeBytesBase64(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

function decodeBytesBase64(raw: string): Uint8Array | undefined {
  try {
    const binary = atob(raw);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      out[i] = binary.charCodeAt(i);
    }
    return out;
  } catch {
    return undefined;
  }
}

const TRACK_ALLOWED_KEYS = new Set([
  "trackRole",
  "audioPath",
  "audioBytes",
  "audioBytesBase64",
  "mimeType",
]);

function parseCleanTracks(
  rawTracks: unknown,
): Result<readonly SttTrackInput[], QueueError> {
  if (!Array.isArray(rawTracks) || rawTracks.length === 0) {
    return err({ kind: "invalid-job-input", field: "stageInput.tracks" });
  }
  const tracks: SttTrackInput[] = [];
  for (const item of rawTracks) {
    if (!isPlainRecord(item) || hasUnexpectedKeys(item, TRACK_ALLOWED_KEYS)) {
      return err({ kind: "invalid-job-input", field: "stageInput.tracks" });
    }
    const trackRole = parseTrackRoleValue(item["trackRole"]);
    const audioPath = item["audioPath"];
    if (
      trackRole === undefined ||
      typeof audioPath !== "string" ||
      audioPath.trim().length === 0
    ) {
      return err({ kind: "invalid-job-input", field: "stageInput.tracks" });
    }
    let audioBytes: Uint8Array | undefined;
    if (item["audioBytes"] !== undefined) {
      if (!(item["audioBytes"] instanceof Uint8Array)) {
        return err({
          kind: "invalid-job-input",
          field: "stageInput.tracks.audioBytes",
        });
      }
      audioBytes = new Uint8Array(item["audioBytes"]);
    } else if (typeof item["audioBytesBase64"] === "string") {
      const decoded = decodeBytesBase64(item["audioBytesBase64"]);
      if (decoded === undefined) {
        return err({
          kind: "invalid-job-input",
          field: "stageInput.tracks.audioBytes",
        });
      }
      audioBytes = decoded;
    }
    const mimeType =
      typeof item["mimeType"] === "string" ? item["mimeType"] : undefined;
    if (item["mimeType"] !== undefined && mimeType === undefined) {
      return err({
        kind: "invalid-job-input",
        field: "stageInput.tracks.mimeType",
      });
    }
    tracks.push({
      trackRole,
      audioPath,
      ...(audioBytes !== undefined ? { audioBytes } : {}),
      ...(mimeType !== undefined ? { mimeType } : {}),
    });
  }
  return ok(tracks);
}

const SEGMENT_ALLOWED_KEYS = new Set([
  "segmentId",
  "recordingId",
  "trackRole",
  "speakerLabel",
  "startMs",
  "endMs",
  "text",
  "words",
]);

function parseCleanSegments(
  rawSegments: unknown,
  expectedRecordingId: string,
): Result<readonly TranscriptSegment[], QueueError> {
  if (!Array.isArray(rawSegments) || rawSegments.length === 0) {
    return err({ kind: "invalid-job-input", field: "stageInput.segments" });
  }
  const segments: TranscriptSegment[] = [];
  for (const item of rawSegments) {
    if (!isPlainRecord(item) || hasUnexpectedKeys(item, SEGMENT_ALLOWED_KEYS)) {
      return err({ kind: "invalid-job-input", field: "stageInput.segments" });
    }
    const segmentId = item["segmentId"];
    const recordingId = item["recordingId"];
    const trackRole = parseTrackRoleValue(item["trackRole"]);
    const startMs = item["startMs"];
    const endMs = item["endMs"];
    const text = item["text"];
    const speakerLabel =
      typeof item["speakerLabel"] === "string"
        ? item["speakerLabel"]
        : undefined;
    if (
      typeof segmentId !== "string" ||
      segmentId.trim().length === 0 ||
      typeof recordingId !== "string" ||
      recordingId !== expectedRecordingId ||
      trackRole === undefined ||
      typeof startMs !== "number" ||
      !Number.isSafeInteger(startMs) ||
      startMs < 0 ||
      typeof endMs !== "number" ||
      !Number.isSafeInteger(endMs) ||
      endMs < startMs ||
      typeof text !== "string" ||
      text.trim().length === 0
    ) {
      return err({
        kind: "invalid-job-input",
        field: "stageInput.segments.recordingId",
      });
    }
    let words: WordTiming[] | undefined;
    if (item["words"] !== undefined) {
      if (!Array.isArray(item["words"])) {
        return err({
          kind: "invalid-job-input",
          field: "stageInput.segments.words",
        });
      }
      words = [];
      for (const rawWord of item["words"]) {
        if (!isPlainRecord(rawWord)) {
          return err({
            kind: "invalid-job-input",
            field: "stageInput.segments.words",
          });
        }
        const word = rawWord["word"];
        const wStart = rawWord["startMs"];
        const wEnd = rawWord["endMs"];
        const conf = rawWord["confidence"];
        if (
          typeof word !== "string" ||
          typeof wStart !== "number" ||
          !Number.isSafeInteger(wStart) ||
          typeof wEnd !== "number" ||
          !Number.isSafeInteger(wEnd) ||
          wStart < startMs ||
          wEnd < wStart ||
          wEnd > endMs
        ) {
          return err({
            kind: "invalid-job-input",
            field: "stageInput.segments.words",
          });
        }
        words.push(
          typeof conf === "number" && Number.isFinite(conf)
            ? { word, startMs: wStart, endMs: wEnd, confidence: conf }
            : { word, startMs: wStart, endMs: wEnd },
        );
      }
    }
    segments.push({
      segmentId,
      recordingId,
      trackRole,
      speakerLabel,
      startMs,
      endMs,
      text,
      ...(words !== undefined ? { words } : {}),
    });
  }
  return ok(segments);
}

const TRANSCRIBE_INPUT_KEYS = new Set([
  "stage",
  "recordingId",
  "tracks",
  "language",
  "modelId",
]);
const VOICEPRINT_INPUT_KEYS = new Set([
  "stage",
  "recordingId",
  "speakerEmbeddings",
  "enrolledVoiceprints",
  "minCosineSimilarity",
]);
const EMBED_INPUT_KEYS = new Set([
  "stage",
  "recordingId",
  "segments",
  "modelId",
]);
const MINUTES_INPUT_KEYS = new Set([
  "stage",
  "recordingId",
  "segments",
  "scratchpadNotes",
  "modelId",
]);

function parseFiniteVector(raw: unknown): readonly number[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) {
    return undefined;
  }
  const vec: number[] = [];
  for (let i = 0; i < raw.length; i++) {
    if (!Object.hasOwn(raw, i)) {
      return undefined;
    }
    const num: unknown = raw[i];
    if (typeof num !== "number" || !Number.isFinite(num)) {
      return undefined;
    }
    vec.push(num);
  }
  return vec;
}

export function parseAndSanitizeStageJobInput(
  expectedStage: EnqueueJobInput["stage"],
  expectedRecordingId: string,
  rawInput: unknown,
): Result<StageJobInput, QueueError> {
  if (!isPlainRecord(rawInput)) {
    return err({ kind: "invalid-job-input", field: "stageInput" });
  }
  if (rawInput["stage"] !== expectedStage) {
    return err({ kind: "invalid-job-input", field: "stageInput.stage" });
  }
  if (rawInput["recordingId"] !== expectedRecordingId) {
    return err({ kind: "invalid-job-input", field: "stageInput.recordingId" });
  }

  switch (expectedStage) {
    case "Transcribe":
    case "Diarise": {
      if (hasUnexpectedKeys(rawInput, TRANSCRIBE_INPUT_KEYS)) {
        return err({
          kind: "invalid-job-input",
          field: "stageInput.unexpectedField",
        });
      }
      const tracksRes = parseCleanTracks(rawInput["tracks"]);
      if (!tracksRes.ok) return tracksRes;
      const language =
        typeof rawInput["language"] === "string"
          ? rawInput["language"]
          : undefined;
      if (rawInput["language"] !== undefined && language === undefined) {
        return err({ kind: "invalid-job-input", field: "stageInput.language" });
      }
      const modelId =
        typeof rawInput["modelId"] === "string"
          ? rawInput["modelId"]
          : undefined;
      if (rawInput["modelId"] !== undefined && modelId === undefined) {
        return err({ kind: "invalid-job-input", field: "stageInput.modelId" });
      }
      return ok({
        stage: expectedStage,
        recordingId: expectedRecordingId,
        tracks: tracksRes.value,
        ...(language !== undefined ? { language } : {}),
        ...(modelId !== undefined ? { modelId } : {}),
      });
    }
    case "MatchVoiceprints": {
      if (hasUnexpectedKeys(rawInput, VOICEPRINT_INPUT_KEYS)) {
        return err({
          kind: "invalid-job-input",
          field: "stageInput.unexpectedField",
        });
      }
      const rawSpeakers = rawInput["speakerEmbeddings"];
      const rawEnrolled = rawInput["enrolledVoiceprints"];
      if (!Array.isArray(rawSpeakers) || !Array.isArray(rawEnrolled)) {
        return err({
          kind: "invalid-job-input",
          field: "stageInput.speakerEmbeddings",
        });
      }
      const speakerEmbeddings: SpeakerEmbedding[] = [];
      for (const item of rawSpeakers) {
        if (!isPlainRecord(item)) {
          return err({
            kind: "invalid-job-input",
            field: "stageInput.speakerEmbeddings",
          });
        }
        const speakerLabel = item["speakerLabel"];
        const trackRole = parseTrackRoleValue(item["trackRole"]);
        const vector = parseFiniteVector(item["vector"]);
        if (
          typeof speakerLabel !== "string" ||
          speakerLabel.trim().length === 0 ||
          trackRole === undefined ||
          vector === undefined
        ) {
          return err({
            kind: "invalid-job-input",
            field: "stageInput.speakerEmbeddings",
          });
        }
        speakerEmbeddings.push({ speakerLabel, trackRole, vector });
      }
      const enrolledVoiceprints: EnrolledVoiceprint[] = [];
      for (const item of rawEnrolled) {
        if (!isPlainRecord(item)) {
          return err({
            kind: "invalid-job-input",
            field: "stageInput.enrolledVoiceprints",
          });
        }
        const personId = item["personId"];
        const displayName = item["displayName"];
        const vector = parseFiniteVector(item["vector"]);
        if (
          typeof personId !== "string" ||
          personId.trim().length === 0 ||
          typeof displayName !== "string" ||
          displayName.trim().length === 0 ||
          vector === undefined
        ) {
          return err({
            kind: "invalid-job-input",
            field: "stageInput.enrolledVoiceprints",
          });
        }
        enrolledVoiceprints.push({ personId, displayName, vector });
      }
      const minSim = rawInput["minCosineSimilarity"];
      if (
        minSim !== undefined &&
        (typeof minSim !== "number" || !Number.isFinite(minSim))
      ) {
        return err({
          kind: "invalid-job-input",
          field: "stageInput.minCosineSimilarity",
        });
      }
      return ok({
        stage: "MatchVoiceprints",
        recordingId: expectedRecordingId,
        speakerEmbeddings,
        enrolledVoiceprints,
        ...(typeof minSim === "number" ? { minCosineSimilarity: minSim } : {}),
      });
    }
    case "Embed": {
      if (hasUnexpectedKeys(rawInput, EMBED_INPUT_KEYS)) {
        return err({
          kind: "invalid-job-input",
          field: "stageInput.unexpectedField",
        });
      }
      const segmentsRes = parseCleanSegments(
        rawInput["segments"],
        expectedRecordingId,
      );
      if (!segmentsRes.ok) return segmentsRes;
      const modelId =
        typeof rawInput["modelId"] === "string"
          ? rawInput["modelId"]
          : undefined;
      if (rawInput["modelId"] !== undefined && modelId === undefined) {
        return err({ kind: "invalid-job-input", field: "stageInput.modelId" });
      }
      return ok({
        stage: "Embed",
        recordingId: expectedRecordingId,
        segments: segmentsRes.value,
        ...(modelId !== undefined ? { modelId } : {}),
      });
    }
    case "Minutes": {
      if (hasUnexpectedKeys(rawInput, MINUTES_INPUT_KEYS)) {
        return err({
          kind: "invalid-job-input",
          field: "stageInput.unexpectedField",
        });
      }
      const segmentsRes = parseCleanSegments(
        rawInput["segments"],
        expectedRecordingId,
      );
      if (!segmentsRes.ok) return segmentsRes;
      const scratchpadNotes =
        typeof rawInput["scratchpadNotes"] === "string"
          ? rawInput["scratchpadNotes"]
          : undefined;
      if (
        rawInput["scratchpadNotes"] !== undefined &&
        scratchpadNotes === undefined
      ) {
        return err({
          kind: "invalid-job-input",
          field: "stageInput.scratchpadNotes",
        });
      }
      const modelId =
        typeof rawInput["modelId"] === "string"
          ? rawInput["modelId"]
          : undefined;
      if (rawInput["modelId"] !== undefined && modelId === undefined) {
        return err({ kind: "invalid-job-input", field: "stageInput.modelId" });
      }
      return ok({
        stage: "Minutes",
        recordingId: expectedRecordingId,
        segments: segmentsRes.value,
        ...(scratchpadNotes !== undefined ? { scratchpadNotes } : {}),
        ...(modelId !== undefined ? { modelId } : {}),
      });
    }
    default: {
      const exhaustive: never = expectedStage;
      return exhaustive;
    }
  }
}

export function serializeStageJobInput(input: StageJobInput): string {
  switch (input.stage) {
    case "Transcribe":
    case "Diarise":
      return JSON.stringify({
        stage: input.stage,
        recordingId: input.recordingId,
        tracks: input.tracks.map((track) => ({
          trackRole: track.trackRole,
          audioPath: track.audioPath,
          ...(track.audioBytes !== undefined
            ? { audioBytesBase64: encodeBytesBase64(track.audioBytes) }
            : {}),
          ...(track.mimeType !== undefined ? { mimeType: track.mimeType } : {}),
        })),
        ...(input.language !== undefined ? { language: input.language } : {}),
        ...(input.modelId !== undefined ? { modelId: input.modelId } : {}),
      });
    case "MatchVoiceprints":
    case "Embed":
    case "Minutes":
      return JSON.stringify(input);
    default: {
      const exhaustive: never = input;
      return exhaustive;
    }
  }
}

export function deserializeStageJobInput(
  expectedStage: EnqueueJobInput["stage"],
  expectedRecordingId: string,
  rawJson: string,
): Result<StageJobInput, QueueError> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return err({ kind: "invalid-job-input", field: "stageInput" });
  }
  return parseAndSanitizeStageJobInput(
    expectedStage,
    expectedRecordingId,
    parsed,
  );
}

function validateTranscriptSegmentsSemantics(
  recordingId: string,
  segments: readonly TranscriptSegment[],
): boolean {
  if (segments.length === 0) {
    return false;
  }
  for (const seg of segments) {
    if (
      seg.recordingId !== recordingId ||
      !Number.isSafeInteger(seg.startMs) ||
      !Number.isSafeInteger(seg.endMs) ||
      seg.startMs < 0 ||
      seg.endMs < seg.startMs ||
      seg.text.trim().length === 0
    ) {
      return false;
    }
    if (seg.words !== undefined) {
      for (const word of seg.words) {
        if (
          !Number.isSafeInteger(word.startMs) ||
          !Number.isSafeInteger(word.endMs) ||
          word.startMs < seg.startMs ||
          word.endMs < word.startMs ||
          word.endMs > seg.endMs
        ) {
          return false;
        }
      }
    }
  }
  return true;
}

function validateSpeakerEmbeddings(
  speakerEmbeddings: readonly SpeakerEmbedding[] | undefined,
): boolean {
  if (speakerEmbeddings === undefined) {
    return true;
  }
  for (const emb of speakerEmbeddings) {
    if (
      emb.speakerLabel.trim().length === 0 ||
      !isValidDenseEmbeddingVector(emb.vector)
    ) {
      return false;
    }
  }
  return true;
}

export function validateStageArtifactForCommit(
  job: QueueJob,
  lease: JobLeasedState,
  artifact: WorkerJobArtifact,
  authoritativeMinutesHistory: readonly MinutesArtefact[],
  stageInput?: StageJobInput | undefined,
): Result<void, QueueError> {
  const inferenceStage = stageInferenceClass(job.stage);

  if (artifact.stage !== job.stage) {
    return err({ kind: "invalid-job-input", field: "artifact.stage" });
  }
  if (artifact.recordingId !== job.recordingId) {
    return err({ kind: "invalid-job-input", field: "artifact.recordingId" });
  }
  const authProviderLocality = authoritativeProviderLocality(
    artifact.providerId,
  );
  if (
    authProviderLocality === undefined ||
    artifact.providerId !== lease.boundProviderId
  ) {
    return err({
      kind: "policy-violation",
      jobId: job.jobId,
      stage: job.stage,
      inferenceStage,
      reason: "Artifact provider does not match bound lease provider",
    });
  }
  const expectedLocality = computeEffectiveLocality(
    lease.workerLocality,
    authProviderLocality,
  );
  if (
    artifact.effectiveLocality !== lease.effectiveLocality ||
    artifact.effectiveLocality !== expectedLocality ||
    !isLocalityAllowedForJob(
      job,
      artifact.effectiveLocality,
      lease.isOwnerDevice,
    )
  ) {
    return err({
      kind: "policy-violation",
      jobId: job.jobId,
      stage: job.stage,
      inferenceStage,
      reason: "Artifact locality violates lease or current recording policy",
    });
  }

  switch (artifact.stage) {
    case "Transcribe": {
      if (
        artifact.output.providerId !== artifact.providerId ||
        !validateTranscriptSegmentsSemantics(
          job.recordingId,
          artifact.output.segments,
        )
      ) {
        return err({ kind: "invalid-job-input", field: "artifact.output" });
      }
      if (!validateSpeakerEmbeddings(artifact.output.speakerEmbeddings)) {
        return err({
          kind: "invalid-job-input",
          field: "artifact.output.speakerEmbeddings",
        });
      }
      return ok(undefined);
    }
    case "Diarise": {
      if (
        artifact.output.providerId !== artifact.providerId ||
        !validateTranscriptSegmentsSemantics(
          job.recordingId,
          artifact.output.segments,
        )
      ) {
        return err({ kind: "invalid-job-input", field: "artifact.output" });
      }
      const allSegmentsLabeled = artifact.output.segments.every(
        (s) => s.speakerLabel !== undefined && s.speakerLabel.trim().length > 0,
      );
      if (!allSegmentsLabeled) {
        return err({
          kind: "invalid-job-input",
          field: "artifact.output.diarisation",
        });
      }
      if (!validateSpeakerEmbeddings(artifact.output.speakerEmbeddings)) {
        return err({
          kind: "invalid-job-input",
          field: "artifact.output.speakerEmbeddings",
        });
      }
      return ok(undefined);
    }
    case "MatchVoiceprints": {
      if (
        artifact.effectiveLocality !== "local" ||
        !lease.isOwnerDevice ||
        artifact.matches.length === 0
      ) {
        return err({ kind: "invalid-job-input", field: "artifact.matches" });
      }
      return ok(undefined);
    }
    case "Embed": {
      if (artifact.vectors.length === 0) {
        return err({ kind: "invalid-job-input", field: "artifact.vectors" });
      }
      if (
        stageInput !== undefined &&
        stageInput.stage === "Embed" &&
        artifact.vectors.length !== stageInput.segments.length
      ) {
        return err({ kind: "invalid-job-input", field: "artifact.vectors" });
      }
      const expectedSegmentIds =
        stageInput !== undefined && stageInput.stage === "Embed"
          ? new Set(stageInput.segments.map((s) => s.segmentId))
          : undefined;
      const seenSegmentIds = new Set<string>();
      const firstDim = artifact.vectors[0]?.vector.length ?? 0;
      if (firstDim === 0) {
        return err({ kind: "invalid-job-input", field: "artifact.vectors" });
      }
      for (const item of artifact.vectors) {
        if (
          seenSegmentIds.has(item.segmentId) ||
          (expectedSegmentIds !== undefined &&
            !expectedSegmentIds.has(item.segmentId))
        ) {
          return err({ kind: "invalid-job-input", field: "artifact.vectors" });
        }
        seenSegmentIds.add(item.segmentId);
        if (
          !isValidDenseEmbeddingVector(item.vector) ||
          item.vector.length !== firstDim
        ) {
          return err({ kind: "invalid-job-input", field: "artifact.vectors" });
        }
      }
      return ok(undefined);
    }
    case "Minutes": {
      if (artifact.artefact.recordingId !== job.recordingId) {
        return err({
          kind: "invalid-job-input",
          field: "artifact.artefact.recordingId",
        });
      }
      if (
        artifact.artefact.summary.trim().length === 0 ||
        artifact.artefact.modelId.trim().length === 0 ||
        !Number.isSafeInteger(artifact.artefact.generatedAtMs) ||
        artifact.artefact.generatedAtMs < 0
      ) {
        return err({
          kind: "invalid-job-input",
          field: "artifact.artefact",
        });
      }
      if (artifact.artefact.providerId !== lease.boundProviderId) {
        return err({
          kind: "policy-violation",
          jobId: job.jobId,
          stage: job.stage,
          inferenceStage,
          reason: "Minutes artefact provider does not match bound lease",
        });
      }
      if (
        artifact.artefact.locality !== artifact.effectiveLocality ||
        !isLocalityAllowedForJob(
          job,
          artifact.artefact.locality,
          lease.isOwnerDevice,
        )
      ) {
        return err({
          kind: "policy-violation",
          jobId: job.jobId,
          stage: job.stage,
          inferenceStage,
          reason:
            "Minutes artefact locality violates lease or current recording policy",
        });
      }
      const allCitations: MinutesCitation[] = [
        ...artifact.artefact.citations,
        ...artifact.artefact.decisions.map((decision) => decision.citation),
        ...artifact.artefact.actionItems.map((item) => item.citation),
        ...artifact.artefact.topics.flatMap((topic) => topic.citations),
      ];
      const segmentMap =
        stageInput !== undefined && stageInput.stage === "Minutes"
          ? new Map(stageInput.segments.map((seg) => [seg.segmentId, seg]))
          : undefined;
      for (const citation of allCitations) {
        if (citation.recordingId !== job.recordingId) {
          return err({
            kind: "invalid-job-input",
            field: "artifact.artefact.citations.recordingId",
          });
        }
        if (
          citation.segmentId.trim().length === 0 ||
          citation.quote.trim().length === 0 ||
          !Number.isSafeInteger(citation.startMs) ||
          !Number.isSafeInteger(citation.endMs) ||
          citation.startMs < 0 ||
          citation.endMs < citation.startMs
        ) {
          return err({
            kind: "invalid-job-input",
            field: "artifact.artefact.citations",
          });
        }
        if (segmentMap !== undefined) {
          const seg = segmentMap.get(citation.segmentId);
          if (
            seg === undefined ||
            seg.recordingId !== job.recordingId ||
            citation.trackRole !== seg.trackRole ||
            citation.startMs < seg.startMs ||
            citation.endMs > seg.endMs
          ) {
            return err({
              kind: "invalid-job-input",
              field: "artifact.artefact.citations.segmentId",
            });
          }
          const normalizedQuote = normalizeForQuoteMatch(citation.quote);
          const normalizedSegmentText = normalizeForQuoteMatch(seg.text);
          if (
            normalizedQuote.length === 0 ||
            !normalizedSegmentText.includes(normalizedQuote)
          ) {
            return err({
              kind: "invalid-job-input",
              field: "artifact.artefact.citations.quote",
            });
          }
        }
      }
      const latestRevision =
        authoritativeMinutesHistory[authoritativeMinutesHistory.length - 1]
          ?.revision ?? 0;
      const expectedRevision = latestRevision + 1;
      if (artifact.artefact.revision !== expectedRevision) {
        return err({
          kind: "revision-mismatch",
          jobId: job.jobId,
          expectedRevision,
          presentedRevision: artifact.artefact.revision,
        });
      }
      return ok(undefined);
    }
    default: {
      const exhaustive: never = artifact;
      return exhaustive;
    }
  }
}

export function nextMinutesRevisionFromHistory(
  history: readonly MinutesArtefact[],
): number {
  const latest = history[history.length - 1]?.revision ?? 0;
  return latest + 1;
}

export function withQueueJobRevision(
  state: QueueState,
  jobId: string,
  nextArtefactRevision: number,
): QueueState {
  const existing = getQueueJob(state, jobId);
  if (
    existing === undefined ||
    existing.nextArtefactRevision === nextArtefactRevision
  ) {
    return state;
  }
  const jobs: Record<string, QueueJob> = Object.create(null);
  for (const key of Object.keys(state.jobs)) {
    const value = state.jobs[key];
    if (value !== undefined) {
      jobs[key] = key === jobId ? { ...value, nextArtefactRevision } : value;
    }
  }
  return {
    ...state,
    jobs,
  };
}

export function createInMemoryQueueCoordinator(
  initialEpoch = 1,
): QueueCoordinator {
  let state = createEmptyQueueState(initialEpoch);
  const inputsByJobId = new Map<string, string>();
  const artifactsByJobId = new Map<string, WorkerJobArtifact>();
  const minutesByRecording = new Map<string, readonly MinutesArtefact[]>();

  return {
    async enqueue(
      input: EnqueueJobInput,
      stageInput: StageJobInput,
    ): Promise<Result<QueueState, QueueCoordinatorError>> {
      const sanitized = parseAndSanitizeStageJobInput(
        input.stage,
        input.recordingId,
        stageInput,
      );
      if (!sanitized.ok) {
        return sanitized;
      }
      const res = enqueueJob(state, input);
      if (!res.ok) {
        return res;
      }
      state = res.value;
      inputsByJobId.set(input.jobId, serializeStageJobInput(sanitized.value));
      return res;
    },

    async leaseNext(
      worker: WorkerRegistration,
      nowMs: number,
    ): Promise<Result<JobLease | undefined, QueueCoordinatorError>> {
      const res = leaseNextJob(state, worker, nowMs);
      if (!res.ok) {
        return res;
      }
      state = res.value.state;
      const lease = res.value.lease;
      if (lease !== undefined && lease.job.stage === "Minutes") {
        const expectedRevision = nextMinutesRevisionFromHistory(
          minutesByRecording.get(lease.job.recordingId) ?? [],
        );
        if (lease.job.nextArtefactRevision !== expectedRevision) {
          state = withQueueJobRevision(
            state,
            lease.job.jobId,
            expectedRevision,
          );
          return ok({
            ...lease,
            job: { ...lease.job, nextArtefactRevision: expectedRevision },
          });
        }
      }
      return ok(lease);
    },

    async heartbeat(
      jobId: string,
      workerId: WorkerId,
      epoch: number,
      fencingToken: number,
      nowMs: number,
    ): Promise<Result<void, QueueCoordinatorError>> {
      const res = heartbeatLease(
        state,
        jobId,
        workerId,
        epoch,
        fencingToken,
        nowMs,
      );
      if (!res.ok) {
        return res;
      }
      state = res.value;
      return ok(undefined);
    },

    async assertLeaseAuthorized(
      jobId: string,
      workerId: WorkerId,
      epoch: number,
      fencingToken: number,
      nowMs: number,
    ): Promise<Result<void, QueueCoordinatorError>> {
      const res = assertLeaseAuthorizedForDispatch(
        state,
        jobId,
        workerId,
        epoch,
        fencingToken,
        nowMs,
      );
      return res.ok ? ok(undefined) : res;
    },

    async getAuthorizedJobInput(
      jobId: string,
      workerId: WorkerId,
      epoch: number,
      fencingToken: number,
      nowMs: number,
    ): Promise<Result<StageJobInput, QueueCoordinatorError>> {
      const auth = assertLeaseAuthorizedForDispatch(
        state,
        jobId,
        workerId,
        epoch,
        fencingToken,
        nowMs,
      );
      if (!auth.ok) {
        return auth;
      }
      const rawJson = inputsByJobId.get(jobId);
      if (rawJson === undefined) {
        return err({ kind: "job-not-found", jobId });
      }
      const decoded = deserializeStageJobInput(
        auth.value.job.stage,
        auth.value.job.recordingId,
        rawJson,
      );
      if (!decoded.ok) {
        return err({
          kind: "corrupt-queue-row",
          message: "Corrupt stage input for job",
        });
      }
      return ok(decoded.value);
    },

    async getMinutesHistory(
      recordingId: string,
    ): Promise<Result<readonly MinutesArtefact[], QueueCoordinatorError>> {
      return ok(minutesByRecording.get(recordingId) ?? []);
    },

    async commit(
      jobId: string,
      workerId: WorkerId,
      epoch: number,
      fencingToken: number,
      payload: JobCommitPayload,
      artifact: WorkerJobArtifact,
      nowMs: number,
    ): Promise<
      Result<{ readonly artefactRevision: number }, QueueCoordinatorError>
    > {
      const auth = assertLeaseAuthorizedForDispatch(
        state,
        jobId,
        workerId,
        epoch,
        fencingToken,
        nowMs,
      );
      if (!auth.ok) {
        const preCheck = commitJobResult(
          state,
          jobId,
          workerId,
          epoch,
          fencingToken,
          payload,
          nowMs,
        );
        return preCheck.ok ? auth : preCheck;
      }
      const rawJson = inputsByJobId.get(jobId);
      if (rawJson === undefined) {
        return err({
          kind: "corrupt-queue-row",
          message: "Missing stage input for job",
        });
      }
      const decodedInput = deserializeStageJobInput(
        auth.value.job.stage,
        auth.value.job.recordingId,
        rawJson,
      );
      if (!decodedInput.ok) {
        return err({
          kind: "corrupt-queue-row",
          message: "Corrupt stage input for job",
        });
      }
      const stageInput = decodedInput.value;
      const priorMinutes =
        minutesByRecording.get(auth.value.job.recordingId) ?? [];
      const artifactValid = validateStageArtifactForCommit(
        auth.value.job,
        auth.value.lease,
        artifact,
        priorMinutes,
        stageInput,
      );
      if (!artifactValid.ok) {
        return artifactValid;
      }

      const stateForCommit =
        artifact.stage === "Minutes"
          ? withQueueJobRevision(
              state,
              jobId,
              nextMinutesRevisionFromHistory(priorMinutes),
            )
          : state;
      const committed = commitJobResult(
        stateForCommit,
        jobId,
        workerId,
        epoch,
        fencingToken,
        payload,
        nowMs,
      );
      if (!committed.ok) {
        return committed;
      }

      state = committed.value;
      if (artifact.stage === "Minutes") {
        const nextHistory = [...priorMinutes, artifact.artefact];
        minutesByRecording.set(auth.value.job.recordingId, nextHistory);
        artifactsByJobId.set(jobId, {
          ...artifact,
          history: nextHistory,
        });
        return ok({ artefactRevision: artifact.artefact.revision });
      }

      artifactsByJobId.set(jobId, artifact);
      const doneJob = getQueueJob(state, jobId);
      const revision =
        doneJob !== undefined && doneJob.state.status === "Done"
          ? doneJob.state.artefactRevision
          : 1;
      return ok({ artefactRevision: revision });
    },

    async fail(
      jobId: string,
      workerId: WorkerId,
      epoch: number,
      fencingToken: number,
      reason: FailureReasonCode,
      nowMs: number,
    ): Promise<Result<void, QueueCoordinatorError>> {
      const res = failJob(
        state,
        jobId,
        workerId,
        epoch,
        fencingToken,
        reason,
        nowMs,
      );
      if (!res.ok) {
        return res;
      }
      state = res.value;
      return ok(undefined);
    },

    async requeueForNewRevision(
      jobId: string,
      enqueuedAtMs: number,
    ): Promise<Result<QueueState, QueueCoordinatorError>> {
      const res = requeueJobForNewRevision(state, jobId, enqueuedAtMs);
      if (!res.ok) {
        return res;
      }
      state = res.value;
      return res;
    },

    async advanceEpoch(): Promise<Result<QueueState, QueueCoordinatorError>> {
      state = advanceHubEpoch(state);
      return ok(state);
    },

    async applyRecordingPolicy(
      recordingId: string,
      policy: RecordingPolicy,
    ): Promise<Result<QueueState, QueueCoordinatorError>> {
      const res = applyRecordingPolicy(state, recordingId, policy);
      if (!res.ok) {
        return res;
      }
      state = res.value;
      return res;
    },

    async getArtifact(
      jobId: string,
    ): Promise<Result<WorkerJobArtifact | undefined, QueueCoordinatorError>> {
      return ok(artifactsByJobId.get(jobId));
    },

    async getJobInputModelId(
      jobId: string,
    ): Promise<Result<string | undefined, QueueCoordinatorError>> {
      const rawJson = inputsByJobId.get(jobId);
      if (rawJson === undefined) {
        return err({ kind: "job-not-found", jobId });
      }
      return parseStageInputModelId(rawJson);
    },

    async getState(): Promise<Result<QueueState, QueueCoordinatorError>> {
      return ok(state);
    },
  };
}
