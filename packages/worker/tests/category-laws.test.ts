import { describe, expect, test } from "bun:test";
import {
  DEFAULT_RECORDING_POLICY,
  JOB_STAGES,
  advanceHubEpoch,
  authoritativeProviderLocality,
  createEmptyQueueState,
  enqueueJob,
  isOwnerLocalOnlyStage,
  leaseNextJob,
  normalizeForQuoteMatch,
  parseWorkerId,
  stageInferenceClass,
  type InferenceStage,
  type JobStage,
  type QueueError,
  type QueueState,
  type Result,
  type TranscriptSegment,
  type WorkerId,
  type WorkerLocality,
  type WorkerRegistration,
} from "@cominutes/core";
import {
  mergeDualTrackSegments,
  validateCloudEndpoint,
  validateLocalEndpoint,
} from "../src/index";

function id<T>(value: T): T {
  return value;
}

function compose<A, B, C>(g: (b: B) => C, f: (a: A) => B): (a: A) => C {
  return (a: A) => g(f(a));
}

function composeIdLeft<A, B>(f: (a: A) => B): (a: A) => B {
  return compose(id<B>, f);
}

function composeIdRight<A, B>(f: (a: A) => B): (a: A) => B {
  return compose(f, id<A>);
}

function nullProtoRecord<V>(
  entries: Readonly<Record<string, V>>,
): Readonly<Record<string, V>> {
  const dict: Record<string, V> = Object.create(null);
  for (const [key, value] of Object.entries(entries)) {
    dict[key] = value;
  }
  return dict;
}

function mustParseWorkerId(raw: string): WorkerId {
  const parsed = parseWorkerId(raw);
  if (!parsed.ok) {
    throw new Error(`Invalid worker id: ${raw}`);
  }
  return parsed.value;
}

function buildLeasedQueueState(): QueueState {
  const worker: WorkerRegistration = {
    workerId: mustParseWorkerId("worker-mac-1"),
    deviceId: "mac-studio",
    deviceClass: "desktop_apple_silicon",
    locality: "local",
    isOwnerDevice: true,
    capabilities: {
      stages: ["Transcribe", "Minutes"],
      providers: [
        {
          providerId: "local:whisper-cpp",
          locality: "local",
          stages: ["Transcribe"],
        },
        {
          providerId: "local:ollama",
          locality: "local",
          stages: ["Minutes"],
        },
      ],
    },
    leaseTtlMs: 5_000,
  };

  const q1 = enqueueJob(createEmptyQueueState(1), {
    jobId: "job-leased",
    recordingId: "rec-1",
    stage: "Transcribe",
    policy: DEFAULT_RECORDING_POLICY,
    routing: { kind: "AnyEligible" },
    enqueuedAtMs: 100,
  });
  if (!q1.ok) {
    throw new Error("enqueue job-leased failed");
  }

  const q2 = enqueueJob(q1.value, {
    jobId: "job-queued",
    recordingId: "rec-1",
    stage: "Minutes",
    policy: DEFAULT_RECORDING_POLICY,
    routing: { kind: "Pin", deviceId: "mac-studio" },
    enqueuedAtMs: 200,
  });
  if (!q2.ok) {
    throw new Error("enqueue job-queued failed");
  }

  const leased = leaseNextJob(q2.value, worker, 300);
  if (!leased.ok || leased.value.lease === undefined) {
    throw new Error("lease job-leased failed");
  }
  return leased.value.state;
}

function expectedHandoverQueueState(hubEpoch: number): QueueState {
  return {
    hubEpoch,
    nextFencingToken: 2,
    recordingPolicies: nullProtoRecord({
      "rec-1": {
        policy: DEFAULT_RECORDING_POLICY,
        policyVersion: 1,
      },
    }),
    jobs: nullProtoRecord({
      "job-leased": {
        jobId: "job-leased",
        recordingId: "rec-1",
        stage: "Transcribe",
        policy: DEFAULT_RECORDING_POLICY,
        routing: { kind: "AnyEligible" },
        preferredProviderId: undefined,
        enqueuedAtMs: 100,
        nextArtefactRevision: 1,
        state: {
          status: "Queued",
          lastFencingToken: 1,
        },
      },
      "job-queued": {
        jobId: "job-queued",
        recordingId: "rec-1",
        stage: "Minutes",
        policy: DEFAULT_RECORDING_POLICY,
        routing: { kind: "Pin", deviceId: "mac-studio" },
        preferredProviderId: undefined,
        enqueuedAtMs: 200,
        nextArtefactRevision: 1,
        state: {
          status: "Queued",
          lastFencingToken: 0,
        },
      },
    }),
    jobOrder: ["job-leased", "job-queued"],
  };
}

const UNSORTED_SEGMENTS: readonly TranscriptSegment[] = [
  {
    segmentId: "seg-sys-1",
    recordingId: "rec-1",
    trackRole: "system_audio",
    speakerLabel: "Alex",
    startMs: 4_000,
    endMs: 9_500,
    text: "Ship on Friday after QA.",
  },
  {
    segmentId: "seg-mic-1",
    recordingId: "rec-1",
    trackRole: "local_mic",
    speakerLabel: "Owner",
    startMs: 1_000,
    endMs: 3_800,
    text: "Prepare the signing checklist.",
  },
  {
    segmentId: "seg-mic-2",
    recordingId: "rec-1",
    trackRole: "local_mic",
    speakerLabel: "Owner",
    startMs: 10_000,
    endMs: 14_200,
    text: "Friday morning works.",
  },
];

const EXPECTED_MERGED_SEGMENTS: readonly TranscriptSegment[] = [
  {
    segmentId: "seg-mic-1",
    recordingId: "rec-1",
    trackRole: "local_mic",
    speakerLabel: "Owner",
    startMs: 1_000,
    endMs: 3_800,
    text: "Prepare the signing checklist.",
  },
  {
    segmentId: "seg-sys-1",
    recordingId: "rec-1",
    trackRole: "system_audio",
    speakerLabel: "Alex",
    startMs: 4_000,
    endMs: 9_500,
    text: "Ship on Friday after QA.",
  },
  {
    segmentId: "seg-mic-2",
    recordingId: "rec-1",
    trackRole: "local_mic",
    speakerLabel: "Owner",
    startMs: 10_000,
    endMs: 14_200,
    text: "Friday morning works.",
  },
];

const EXPECTED_STAGE_CLASS: Readonly<Record<JobStage, InferenceStage>> = {
  Transcribe: "audio",
  Diarise: "audio",
  MatchVoiceprints: "audio",
  Embed: "text",
  Minutes: "text",
};

const EXPECTED_OWNER_LOCAL_ONLY: Readonly<Record<JobStage, boolean>> = {
  Transcribe: false,
  Diarise: false,
  MatchVoiceprints: true,
  Embed: false,
  Minutes: false,
};

const LOCALITY_CASES: readonly {
  readonly input: string;
  readonly expected: WorkerLocality | undefined;
}[] = [
  { input: "local:ollama", expected: "local" },
  { input: "cloud:openai", expected: "cloud" },
  { input: "local:", expected: undefined },
  { input: "cloud:", expected: undefined },
  { input: "custom:provider", expected: undefined },
];

const WORKER_ID_CASES: readonly {
  readonly input: unknown;
  readonly expected: Result<string, QueueError>;
}[] = [
  {
    input: "worker-mac-1",
    expected: { ok: true, value: "worker-mac-1" },
  },
  {
    input: "",
    expected: {
      ok: false,
      error: { kind: "invalid-worker-id", value: "" },
    },
  },
  {
    input: "   ",
    expected: {
      ok: false,
      error: { kind: "invalid-worker-id", value: "   " },
    },
  },
  {
    input: 42,
    expected: {
      ok: false,
      error: { kind: "invalid-worker-id", value: 42 },
    },
  },
];

const LOCAL_CREDS_URL = ["http://user:pass", "127.0.0.1:8080"].join("@");
const CLOUD_CREDS_URL = ["https://user:pass", "api.example.invalid"].join("@");

const LOCAL_ENDPOINT_CASES = [
  {
    input: "http://127.0.0.1:11434///",
    expected: { ok: true as const, value: "http://127.0.0.1:11434" },
  },
  {
    input: "http://localhost:8080/v1/",
    expected: { ok: true as const, value: "http://localhost:8080/v1" },
  },
  {
    input: "https://example.invalid/v1",
    expected: {
      ok: false as const,
      error: {
        kind: "invalid-endpoint" as const,
        reason: "non-loopback-host" as const,
      },
    },
  },
  {
    input: LOCAL_CREDS_URL,
    expected: {
      ok: false as const,
      error: {
        kind: "invalid-endpoint" as const,
        reason: "embedded-credentials" as const,
      },
    },
  },
  {
    input: "ftp://127.0.0.1:8080",
    expected: {
      ok: false as const,
      error: {
        kind: "invalid-endpoint" as const,
        reason: "unsupported-protocol" as const,
      },
    },
  },
  {
    input: "not-a-url",
    expected: {
      ok: false as const,
      error: {
        kind: "invalid-endpoint" as const,
        reason: "malformed-url" as const,
      },
    },
  },
];

const CLOUD_ENDPOINT_CASES = [
  {
    input: "https://api.example.invalid/v1///",
    expected: { ok: true as const, value: "https://api.example.invalid/v1" },
  },
  {
    input: "http://127.0.0.1:8080/v1",
    expected: {
      ok: false as const,
      error: {
        kind: "invalid-endpoint" as const,
        reason: "insecure-cloud-protocol" as const,
      },
    },
  },
  {
    input: CLOUD_CREDS_URL,
    expected: {
      ok: false as const,
      error: {
        kind: "invalid-endpoint" as const,
        reason: "embedded-credentials" as const,
      },
    },
  },
  {
    input: "not-a-url",
    expected: {
      ok: false as const,
      error: {
        kind: "invalid-endpoint" as const,
        reason: "malformed-url" as const,
      },
    },
  },
];

describe("B05 ChangeProof category laws and deep structural equality", () => {
  test("verifies id-left (id o f = f) and exact structural outputs across all 9 unary arrows [control:b05-law-id-left]", () => {
    const queueState = buildLeasedQueueState();
    const expectedEpoch2 = expectedHandoverQueueState(2);

    expect(composeIdLeft(advanceHubEpoch)(queueState)).toEqual(
      advanceHubEpoch(queueState),
    );
    expect(advanceHubEpoch(queueState)).toEqual(expectedEpoch2);

    for (const stage of JOB_STAGES) {
      expect(composeIdLeft(stageInferenceClass)(stage)).toEqual(
        stageInferenceClass(stage),
      );
      expect(stageInferenceClass(stage)).toEqual(EXPECTED_STAGE_CLASS[stage]);

      expect(composeIdLeft(isOwnerLocalOnlyStage)(stage)).toEqual(
        isOwnerLocalOnlyStage(stage),
      );
      expect(isOwnerLocalOnlyStage(stage)).toEqual(
        EXPECTED_OWNER_LOCAL_ONLY[stage],
      );
    }

    for (const row of LOCALITY_CASES) {
      expect(composeIdLeft(authoritativeProviderLocality)(row.input)).toEqual(
        authoritativeProviderLocality(row.input),
      );
      expect(authoritativeProviderLocality(row.input)).toEqual(row.expected);
    }

    for (const row of WORKER_ID_CASES) {
      expect(composeIdLeft(parseWorkerId)(row.input)).toEqual(
        parseWorkerId(row.input),
      );
      expect<Result<string, QueueError>>(parseWorkerId(row.input)).toEqual(
        row.expected,
      );
    }

    const rawQuote = "  We   Ship\tOn\nMonday  ";
    expect(composeIdLeft(normalizeForQuoteMatch)(rawQuote)).toEqual(
      normalizeForQuoteMatch(rawQuote),
    );
    expect(normalizeForQuoteMatch(rawQuote)).toEqual("we ship on monday");

    expect(composeIdLeft(mergeDualTrackSegments)(UNSORTED_SEGMENTS)).toEqual(
      mergeDualTrackSegments(UNSORTED_SEGMENTS),
    );
    expect(mergeDualTrackSegments(UNSORTED_SEGMENTS)).toEqual(
      EXPECTED_MERGED_SEGMENTS,
    );

    for (const row of LOCAL_ENDPOINT_CASES) {
      expect(composeIdLeft(validateLocalEndpoint)(row.input)).toEqual(
        validateLocalEndpoint(row.input),
      );
      expect(validateLocalEndpoint(row.input)).toEqual(row.expected);
    }

    for (const row of CLOUD_ENDPOINT_CASES) {
      expect(composeIdLeft(validateCloudEndpoint)(row.input)).toEqual(
        validateCloudEndpoint(row.input),
      );
      expect(validateCloudEndpoint(row.input)).toEqual(row.expected);
    }
  });

  test("verifies id-right (f o id = f) and exact structural outputs across all 9 unary arrows [control:b05-law-id-right]", () => {
    const queueState = buildLeasedQueueState();
    const expectedEpoch2 = expectedHandoverQueueState(2);

    expect(composeIdRight(advanceHubEpoch)(queueState)).toEqual(
      advanceHubEpoch(queueState),
    );
    expect(composeIdRight(advanceHubEpoch)(queueState)).toEqual(expectedEpoch2);

    for (const stage of JOB_STAGES) {
      expect(composeIdRight(stageInferenceClass)(stage)).toEqual(
        stageInferenceClass(stage),
      );
      expect(composeIdRight(stageInferenceClass)(stage)).toEqual(
        EXPECTED_STAGE_CLASS[stage],
      );

      expect(composeIdRight(isOwnerLocalOnlyStage)(stage)).toEqual(
        isOwnerLocalOnlyStage(stage),
      );
      expect(composeIdRight(isOwnerLocalOnlyStage)(stage)).toEqual(
        EXPECTED_OWNER_LOCAL_ONLY[stage],
      );
    }

    for (const row of LOCALITY_CASES) {
      expect(composeIdRight(authoritativeProviderLocality)(row.input)).toEqual(
        authoritativeProviderLocality(row.input),
      );
      expect(composeIdRight(authoritativeProviderLocality)(row.input)).toEqual(
        row.expected,
      );
    }

    for (const row of WORKER_ID_CASES) {
      expect(composeIdRight(parseWorkerId)(row.input)).toEqual(
        parseWorkerId(row.input),
      );
      expect<Result<string, QueueError>>(
        composeIdRight(parseWorkerId)(row.input),
      ).toEqual(row.expected);
    }

    const rawQuote = "  We   Ship\tOn\nMonday  ";
    expect(composeIdRight(normalizeForQuoteMatch)(rawQuote)).toEqual(
      normalizeForQuoteMatch(rawQuote),
    );
    expect(composeIdRight(normalizeForQuoteMatch)(rawQuote)).toEqual(
      "we ship on monday",
    );

    expect(composeIdRight(mergeDualTrackSegments)(UNSORTED_SEGMENTS)).toEqual(
      mergeDualTrackSegments(UNSORTED_SEGMENTS),
    );
    expect(composeIdRight(mergeDualTrackSegments)(UNSORTED_SEGMENTS)).toEqual(
      EXPECTED_MERGED_SEGMENTS,
    );

    for (const row of LOCAL_ENDPOINT_CASES) {
      expect(composeIdRight(validateLocalEndpoint)(row.input)).toEqual(
        validateLocalEndpoint(row.input),
      );
      expect(composeIdRight(validateLocalEndpoint)(row.input)).toEqual(
        row.expected,
      );
    }

    for (const row of CLOUD_ENDPOINT_CASES) {
      expect(composeIdRight(validateCloudEndpoint)(row.input)).toEqual(
        validateCloudEndpoint(row.input),
      );
      expect(composeIdRight(validateCloudEndpoint)(row.input)).toEqual(
        row.expected,
      );
    }
  });

  test("verifies associativity ((f o f) o f = f o (f o f)) and exact composite outputs across all 3 declared composites [control:b05-law-assoc]", () => {
    const queueState = buildLeasedQueueState();
    const epochLeft = compose(
      compose(advanceHubEpoch, advanceHubEpoch),
      advanceHubEpoch,
    );
    const epochRight = compose(
      advanceHubEpoch,
      compose(advanceHubEpoch, advanceHubEpoch),
    );
    const expectedEpoch3 = expectedHandoverQueueState(3);
    const expectedEpoch4 = expectedHandoverQueueState(4);
    expect(compose(advanceHubEpoch, advanceHubEpoch)(queueState)).toEqual(
      expectedEpoch3,
    );
    expect(epochLeft(queueState)).toEqual(epochRight(queueState));
    expect(epochLeft(queueState)).toEqual(expectedEpoch4);

    const rawQuote = "  We   Ship\tOn\nMonday  ";
    const quoteLeft = compose(
      compose(normalizeForQuoteMatch, normalizeForQuoteMatch),
      normalizeForQuoteMatch,
    );
    const quoteRight = compose(
      normalizeForQuoteMatch,
      compose(normalizeForQuoteMatch, normalizeForQuoteMatch),
    );
    expect(
      compose(normalizeForQuoteMatch, normalizeForQuoteMatch)(rawQuote),
    ).toEqual("we ship on monday");
    expect(quoteLeft(rawQuote)).toEqual(quoteRight(rawQuote));
    expect(quoteLeft(rawQuote)).toEqual("we ship on monday");

    const mergeLeft = compose(
      compose(mergeDualTrackSegments, mergeDualTrackSegments),
      mergeDualTrackSegments,
    );
    const mergeRight = compose(
      mergeDualTrackSegments,
      compose(mergeDualTrackSegments, mergeDualTrackSegments),
    );
    expect(
      compose(
        mergeDualTrackSegments,
        mergeDualTrackSegments,
      )(UNSORTED_SEGMENTS),
    ).toEqual(EXPECTED_MERGED_SEGMENTS);
    expect(mergeLeft(UNSORTED_SEGMENTS)).toEqual(mergeRight(UNSORTED_SEGMENTS));
    expect(mergeLeft(UNSORTED_SEGMENTS)).toEqual(EXPECTED_MERGED_SEGMENTS);
  });
});
