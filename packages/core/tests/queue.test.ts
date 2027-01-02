import { describe, expect, test } from "bun:test";
import { Schema } from "effect";
import {
  DEFAULT_RECORDING_POLICY,
  EmbedStageResultSchema,
  FiniteNonEmptyVectorSchema,
  JOB_STAGES,
  MCP_VISIBILITIES,
  RoutingPolicySchema,
  advanceHubEpoch,
  applyRecordingPolicy,
  assertLeaseAuthorizedForDispatch,
  commitJobResult,
  createEmptyQueueState,
  enqueueJob,
  failJob,
  getQueueJob,
  getRecordingPolicy,
  heartbeatLease,
  leaseNextJob,
  parseWorkerId,
  reclaimExpiredLeases,
  requeueJobForNewRevision,
  stageInferenceClass,
  type JobStage,
  type QueueError,
  type RecordingPolicy,
  type Result,
  type WorkerProviderCapability,
  type WorkerRegistration,
} from "../src/index";

function mustWorkerId(raw: string) {
  const parsed = parseWorkerId(raw);
  if (!parsed.ok) {
    throw new Error(`Invalid test worker id: ${raw}`);
  }
  return parsed.value;
}

const DEFAULT_LOCAL_PROVIDERS: readonly WorkerProviderCapability[] = [
  {
    providerId: "local:whisper-cpp",
    locality: "local",
    stages: ["Transcribe"],
  },
  {
    providerId: "local:sherpa-onnx",
    locality: "local",
    stages: ["Transcribe", "Diarise", "MatchVoiceprints"],
  },
  {
    providerId: "local:ollama",
    locality: "local",
    stages: ["Minutes", "Embed"],
  },
];

const DEFAULT_CLOUD_PROVIDERS: readonly WorkerProviderCapability[] = [
  {
    providerId: "cloud:openai",
    locality: "cloud",
    stages: ["Minutes", "Embed"],
  },
  {
    providerId: "cloud:anthropic",
    locality: "cloud",
    stages: ["Minutes"],
  },
  {
    providerId: "cloud:deepgram",
    locality: "cloud",
    stages: ["Transcribe", "Diarise"],
  },
];

function makeWorker(
  overrides: Partial<Omit<WorkerRegistration, "workerId">> & {
    readonly workerId: string;
    readonly deviceId: string;
  },
): WorkerRegistration {
  const locality = overrides.locality ?? "local";
  return {
    deviceClass: locality === "cloud" ? "cloud_api" : "desktop_apple_silicon",
    locality,
    isOwnerDevice: overrides.isOwnerDevice ?? locality === "local",
    capabilities: {
      stages: JOB_STAGES,
      providers:
        locality === "cloud"
          ? DEFAULT_CLOUD_PROVIDERS
          : DEFAULT_LOCAL_PROVIDERS,
    },
    leaseTtlMs: 5_000,
    ...overrides,
    workerId: mustWorkerId(overrides.workerId),
  };
}

describe("pure capability queue, fencing tokens, authoritative locality and policy governance", () => {
  test("maps audio and text job stages to orthogonal InferencePolicy classes", () => {
    const expected: Readonly<Record<JobStage, "audio" | "text">> = {
      Transcribe: "audio",
      Diarise: "audio",
      MatchVoiceprints: "audio",
      Embed: "text",
      Minutes: "text",
    };

    for (const stage of JOB_STAGES) {
      expect(stageInferenceClass(stage)).toBe(expected[stage]);
    }
    expect<Result<string, QueueError>>(parseWorkerId("worker-mac-1")).toEqual({
      ok: true,
      value: "worker-mac-1",
    });
    expect<Result<string, QueueError>>(parseWorkerId("")).toEqual({
      ok: false,
      error: { kind: "invalid-worker-id", value: "" },
    });
  });

  test("rejects worker spoofing cloud:openai as local and allows cloud worker running local engine under CloudAllowed with effectiveLocality cloud", () => {
    const spoofingWorker = makeWorker({
      workerId: "worker-spoof",
      deviceId: "mac-spoof",
      locality: "local",
      isOwnerDevice: true,
      capabilities: {
        stages: ["Minutes"],
        providers: [
          {
            providerId: "cloud:openai",
            locality: "local",
            stages: ["Minutes"],
          },
        ],
      },
    });

    const localQueue = enqueueJob(createEmptyQueueState(), {
      jobId: "job-spoof-check",
      recordingId: "rec-spoof",
      stage: "Minutes",
      policy: DEFAULT_RECORDING_POLICY,
      routing: { kind: "AnyEligible" },
      enqueuedAtMs: 0,
    });
    if (!localQueue.ok) throw new Error("enqueue failed");

    const spoofAttempt = leaseNextJob(localQueue.value, spoofingWorker, 100);
    expect(spoofAttempt.ok).toBe(false);
    if (!spoofAttempt.ok) {
      expect(spoofAttempt.error.kind).toBe("invalid-job-input");
    }

    const cloudRunningLocalEngine = makeWorker({
      workerId: "worker-cloud-ollama",
      deviceId: "cloud-vm-1",
      locality: "cloud",
      isOwnerDevice: false,
      capabilities: {
        stages: ["Minutes"],
        providers: [
          {
            providerId: "local:ollama",
            locality: "local",
            stages: ["Minutes"],
          },
        ],
      },
    });

    const blockedOnLocalOnly = leaseNextJob(
      localQueue.value,
      cloudRunningLocalEngine,
      100,
    );
    expect(
      blockedOnLocalOnly.ok && blockedOnLocalOnly.value.lease === undefined,
    ).toBe(true);

    const cloudTextQueue = enqueueJob(createEmptyQueueState(), {
      jobId: "job-cloud-local-engine",
      recordingId: "rec-cloud-text",
      stage: "Minutes",
      policy: {
        inference: { audio: "LocalOnly", text: "CloudAllowed" },
        visibility: "LocalOnly",
      },
      routing: { kind: "AnyEligible" },
      enqueuedAtMs: 0,
    });
    if (!cloudTextQueue.ok) throw new Error("enqueue cloudText failed");

    const leased = leaseNextJob(
      cloudTextQueue.value,
      cloudRunningLocalEngine,
      100,
    );
    expect(leased.ok).toBe(true);
    if (!leased.ok || leased.value.lease === undefined) {
      throw new Error("Expected cloud worker running local engine to lease");
    }
    expect(leased.value.lease.boundProviderId).toBe("local:ollama");
    expect(leased.value.lease.effectiveLocality).toBe("cloud");

    const committed = commitJobResult(
      leased.value.state,
      "job-cloud-local-engine",
      cloudRunningLocalEngine.workerId,
      1,
      1,
      {
        providerId: "local:ollama",
        artefactLocality: "cloud",
        artefactRevision: 1,
      },
      200,
    );
    expect(committed.ok).toBe(true);
    if (committed.ok) {
      expect(
        getQueueJob(committed.value, "job-cloud-local-engine")?.state,
      ).toMatchObject({
        status: "Done",
        providerId: "local:ollama",
        artefactLocality: "cloud",
      });
    }
  });

  test("rejects stale CloudAllowed enqueue after authoritative downgrade to LocalOnly [control:queue-local-only-barrier]", () => {
    const cloudPolicy: RecordingPolicy = {
      inference: { audio: "CloudAllowed", text: "CloudAllowed" },
      visibility: "CloudMirrorPlaintext",
    };

    const q1 = enqueueJob(createEmptyQueueState(), {
      jobId: "job-pol-1",
      recordingId: "rec-gov",
      stage: "Minutes",
      policy: cloudPolicy,
      routing: { kind: "AnyEligible" },
      enqueuedAtMs: 0,
    });
    if (!q1.ok) throw new Error("enqueue failed");
    expect(getRecordingPolicy(q1.value, "rec-gov")?.policyVersion).toBe(1);

    const downgraded = applyRecordingPolicy(
      q1.value,
      "rec-gov",
      DEFAULT_RECORDING_POLICY,
    );
    expect(downgraded.ok).toBe(true);
    if (!downgraded.ok) return;
    expect(getRecordingPolicy(downgraded.value, "rec-gov")?.policyVersion).toBe(
      2,
    );

    const staleEnqueue = enqueueJob(downgraded.value, {
      jobId: "job-pol-stale",
      recordingId: "rec-gov",
      stage: "Transcribe",
      policy: cloudPolicy,
      policyVersion: 1,
      routing: { kind: "AnyEligible" },
      enqueuedAtMs: 100,
    });
    expect(staleEnqueue.ok).toBe(false);
    if (!staleEnqueue.ok) {
      expect(staleEnqueue.error.kind).toBe("stale-policy");
    }

    const unversionedStaleEnqueue = enqueueJob(downgraded.value, {
      jobId: "job-pol-stale-2",
      recordingId: "rec-gov",
      stage: "Transcribe",
      policy: cloudPolicy,
      routing: { kind: "AnyEligible" },
      enqueuedAtMs: 100,
    });
    expect(unversionedStaleEnqueue.ok).toBe(false);
    if (!unversionedStaleEnqueue.ok) {
      expect(unversionedStaleEnqueue.error.kind).toBe("stale-policy");
    }

    const matchingLocalEnqueue = enqueueJob(downgraded.value, {
      jobId: "job-pol-local-ok",
      recordingId: "rec-gov",
      stage: "Transcribe",
      policy: DEFAULT_RECORDING_POLICY,
      policyVersion: 2,
      routing: { kind: "AnyEligible" },
      enqueuedAtMs: 100,
    });
    expect(matchingLocalEnqueue.ok).toBe(true);
  });

  test("rejects stale fencing token across lease expiry and epoch handover [control:queue-fencing-stale-reject]", () => {
    const w1 = makeWorker({
      workerId: "worker-mac-1",
      deviceId: "mac-studio",
      leaseTtlMs: 5_000,
    });
    const w2 = makeWorker({
      workerId: "worker-mac-2",
      deviceId: "macbook-pro",
      leaseTtlMs: 5_000,
    });

    const enqueued = enqueueJob(createEmptyQueueState(), {
      jobId: "job-1",
      recordingId: "rec-1",
      stage: "Transcribe",
      policy: DEFAULT_RECORDING_POLICY,
      routing: { kind: "AnyEligible" },
      enqueuedAtMs: 1_000,
    });
    if (!enqueued.ok) throw new Error("enqueue failed");

    const lease1 = leaseNextJob(enqueued.value, w1, 1_000);
    if (!lease1.ok || lease1.value.lease === undefined) {
      throw new Error("Expected first lease");
    }

    const lease2 = leaseNextJob(lease1.value.state, w2, 6_000);
    if (!lease2.ok || lease2.value.lease === undefined) {
      throw new Error("Expected reclaimed lease");
    }

    const staleCommit = commitJobResult(
      lease2.value.state,
      "job-1",
      w1.workerId,
      1,
      1,
      {
        providerId: "local:whisper-cpp",
        artefactLocality: "local",
        artefactRevision: 1,
      },
      6_100,
    );
    expect(staleCommit.ok).toBe(false);
    if (!staleCommit.ok) {
      expect(staleCommit.error.kind).toBe("stale-token");
    }

    const afterHandover = advanceHubEpoch(lease1.value.state);
    const staleHb = heartbeatLease(
      afterHandover,
      "job-1",
      w1.workerId,
      1,
      1,
      1_500,
    );
    expect(staleHb.ok).toBe(false);

    const authAfterHandover = assertLeaseAuthorizedForDispatch(
      afterHandover,
      "job-1",
      w1.workerId,
      1,
      1,
      1_500,
    );
    expect(authAfterHandover.ok).toBe(false);

    const sameTokenEpoch2 = enqueueJob(createEmptyQueueState(2), {
      jobId: "job-1",
      recordingId: "rec-1",
      stage: "Transcribe",
      policy: DEFAULT_RECORDING_POLICY,
      routing: { kind: "AnyEligible" },
      enqueuedAtMs: 1_000,
    });
    if (!sameTokenEpoch2.ok) throw new Error("enqueue epoch 2 failed");
    const leaseEpoch2 = leaseNextJob(sameTokenEpoch2.value, w2, 1_000);
    if (!leaseEpoch2.ok || leaseEpoch2.value.lease === undefined) {
      throw new Error("lease epoch 2 failed");
    }
    expect(leaseEpoch2.value.lease.fencingToken).toBe(1);
    const epoch1AgainstEpoch2 = commitJobResult(
      leaseEpoch2.value.state,
      "job-1",
      w2.workerId,
      1,
      1,
      {
        providerId: "local:whisper-cpp",
        artefactLocality: "local",
        artefactRevision: 1,
      },
      1_200,
    );
    expect(epoch1AgainstEpoch2.ok).toBe(false);
    if (!epoch1AgainstEpoch2.ok) {
      expect(epoch1AgainstEpoch2.error.kind).toBe("stale-token");
    }

    const expiredFail = failJob(
      lease1.value.state,
      "job-1",
      w1.workerId,
      1,
      1,
      "stage-failed:timeout",
      6_000,
    );
    expect(expiredFail.ok).toBe(false);
    if (!expiredFail.ok) {
      expect(expiredFail.error.kind).toBe("stale-token");
    }
  });

  test("enforces Pin(device) and Chain([...]) grace windows and nowMs < enqueuedAtMs rejection [control:queue-routing-policy]", () => {
    const macStudio = makeWorker({
      workerId: "worker-studio",
      deviceId: "mac-studio",
    });
    const macBook = makeWorker({
      workerId: "worker-book",
      deviceId: "macbook-pro",
    });
    const nas = makeWorker({
      workerId: "worker-nas",
      deviceId: "home-nas",
    });

    const pinnedQ = enqueueJob(createEmptyQueueState(), {
      jobId: "job-pin",
      recordingId: "rec-pin",
      stage: "Transcribe",
      policy: DEFAULT_RECORDING_POLICY,
      routing: { kind: "Pin", deviceId: "mac-studio" },
      enqueuedAtMs: 5_000,
    });
    if (!pinnedQ.ok) throw new Error("enqueue pin failed");

    const beforeEnqueue = leaseNextJob(pinnedQ.value, macStudio, 4_999);
    expect(beforeEnqueue.ok && beforeEnqueue.value.lease === undefined).toBe(
      true,
    );
    const wrongDevice = leaseNextJob(pinnedQ.value, macBook, 6_000);
    expect(wrongDevice.ok && wrongDevice.value.lease === undefined).toBe(true);
    const rightDevice = leaseNextJob(pinnedQ.value, macStudio, 5_000);
    expect(
      rightDevice.ok && rightDevice.value.lease?.job.jobId === "job-pin",
    ).toBe(true);

    const chainQ = enqueueJob(createEmptyQueueState(), {
      jobId: "job-chain",
      recordingId: "rec-chain",
      stage: "Minutes",
      policy: DEFAULT_RECORDING_POLICY,
      routing: {
        kind: "Chain",
        chain: ["mac-studio", "macbook-pro", "home-nas"],
        graceWindowMs: 10_000,
      },
      enqueuedAtMs: 1_000,
    });
    if (!chainQ.ok) throw new Error("enqueue chain failed");

    const bookEarly = leaseNextJob(chainQ.value, macBook, 10_999);
    expect(bookEarly.ok && bookEarly.value.lease === undefined).toBe(true);
    const bookAtGrace = leaseNextJob(chainQ.value, macBook, 11_000);
    expect(
      bookAtGrace.ok && bookAtGrace.value.lease?.job.jobId === "job-chain",
    ).toBe(true);
    const nasEarly = leaseNextJob(chainQ.value, nas, 20_999);
    expect(nasEarly.ok && nasEarly.value.lease === undefined).toBe(true);
    const nasAtSecondGrace = leaseNextJob(chainQ.value, nas, 21_000);
    expect(
      nasAtSecondGrace.ok &&
        nasAtSecondGrace.value.lease?.job.jobId === "job-chain",
    ).toBe(true);
  });

  test("rejects non-finite nowMs in reclaimExpiredLeases, raw failure strings in failJob, and invalid RoutingPolicySchema shapes", () => {
    const w1 = makeWorker({ workerId: "w-1", deviceId: "mac-1" });
    const q = enqueueJob(createEmptyQueueState(), {
      jobId: "job-diag",
      recordingId: "rec-diag",
      stage: "Minutes",
      policy: DEFAULT_RECORDING_POLICY,
      routing: { kind: "AnyEligible" },
      enqueuedAtMs: 0,
    });
    if (!q.ok) throw new Error("enqueue failed");
    const l1 = leaseNextJob(q.value, w1, 100);
    if (!l1.ok || l1.value.lease === undefined) throw new Error("lease failed");

    expect(
      reclaimExpiredLeases(l1.value.state, Number.POSITIVE_INFINITY).ok,
    ).toBe(false);
    expect(reclaimExpiredLeases(l1.value.state, Number.NaN).ok).toBe(false);
    expect(reclaimExpiredLeases(l1.value.state, -1).ok).toBe(false);

    const rawSecretFail = failJob(
      l1.value.state,
      "job-diag",
      w1.workerId,
      1,
      1,
      "raw upstream error sk-secret-123456",
      200,
    );
    expect(rawSecretFail.ok).toBe(false);
    if (!rawSecretFail.ok) {
      expect(rawSecretFail.error.kind).toBe("invalid-job-input");
    }

    const allowlistedFail = failJob(
      l1.value.state,
      "job-diag",
      w1.workerId,
      1,
      1,
      "stage-failed:http-failed",
      200,
    );
    expect(allowlistedFail.ok).toBe(true);

    expect(() =>
      Schema.decodeUnknownSync(RoutingPolicySchema)({
        kind: "Chain",
        chain: ["mac-1", "mac-1"],
        graceWindowMs: 1_000,
      }),
    ).toThrow();
    expect(() =>
      Schema.decodeUnknownSync(RoutingPolicySchema)({
        kind: "Chain",
        chain: ["mac-1"],
        graceWindowMs: -5,
      }),
    ).toThrow();

    const customProto: object = Object.create(Array.prototype);
    Object.defineProperty(customProto, 1, { value: 2, enumerable: true });
    const sparseInherited: number[] = [1, 2, 3];
    delete sparseInherited[1];
    Object.setPrototypeOf(sparseInherited, customProto);
    expect(sparseInherited[1]).toBe(2);
    expect(Object.hasOwn(sparseInherited, 1)).toBe(false);

    expect(
      Schema.decodeUnknownSync(FiniteNonEmptyVectorSchema)([0.25, -0.5, 1]),
    ).toEqual([0.25, -0.5, 1]);
    for (const badVector of [
      [],
      sparseInherited,
      [1, Number.NaN],
      [1, Number.POSITIVE_INFINITY],
    ]) {
      expect(() =>
        Schema.decodeUnknownSync(FiniteNonEmptyVectorSchema)(badVector),
      ).toThrow();
      expect(() =>
        Schema.decodeUnknownSync(EmbedStageResultSchema)({
          kind: "embed",
          stage: "Embed",
          recordingId: "rec-1",
          providerId: "local:ollama",
          modelId: "nomic",
          effectiveLocality: "local",
          vectors: [{ segmentId: "seg-1", vector: badVector }],
        }),
      ).toThrow();
    }
  });

  test("enforces MatchVoiceprints owner-local-only, prototype-safe job IDs, and MCP visibility orthogonality", () => {
    const cloudWorker = makeWorker({
      workerId: "cloud-gpu-1",
      deviceId: "cloud-east",
      locality: "cloud",
      isOwnerDevice: false,
    });

    for (const visibility of MCP_VISIBILITIES) {
      const policy: RecordingPolicy = {
        inference: { audio: "LocalOnly", text: "CloudAllowed" },
        visibility,
      };
      const q = enqueueJob(createEmptyQueueState(), {
        jobId: `audio-${visibility}`,
        recordingId: `rec-${visibility}`,
        stage: "Transcribe",
        policy,
        routing: { kind: "AnyEligible" },
        enqueuedAtMs: 0,
      });
      if (!q.ok) throw new Error("enqueue failed");
      const leased = leaseNextJob(q.value, cloudWorker, 100_000);
      expect(leased.ok && leased.value.lease === undefined).toBe(true);
    }

    const worker = makeWorker({ workerId: "w-proto", deviceId: "mac-proto" });
    for (const id of ["constructor", "__proto__", "toString"]) {
      const q = enqueueJob(createEmptyQueueState(), {
        jobId: id,
        recordingId: "rec-proto",
        stage: "Minutes",
        policy: DEFAULT_RECORDING_POLICY,
        routing: { kind: "AnyEligible" },
        enqueuedAtMs: 1_000,
      });
      expect(q.ok).toBe(true);
      if (!q.ok) continue;
      const leased = leaseNextJob(q.value, worker, 1_000);
      expect(leased.ok && leased.value.lease?.job.jobId === id).toBe(true);
      if (!leased.ok || leased.value.lease === undefined) continue;
      const committed = commitJobResult(
        leased.value.state,
        id,
        worker.workerId,
        1,
        1,
        {
          providerId: "local:ollama",
          artefactLocality: "local",
          artefactRevision: 1,
        },
        1_100,
      );
      expect(committed.ok).toBe(true);
      if (committed.ok) {
        expect(requeueJobForNewRevision(committed.value, id, 1_200).ok).toBe(
          true,
        );
      }
    }
  });
});
