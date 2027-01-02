import { describe, expect, test } from "bun:test";
import {
  DEFAULT_RECORDING_POLICY,
  JOB_STAGES,
  parseAndSanitizeStageJobInput,
  parseWorkerId,
  type WorkerProviderCapability,
  type WorkerRegistration,
} from "@cominutes/core";
import { Effect } from "effect";
import {
  SecretResolutionError,
  createDefaultProviderRegistry,
  type HttpRequest,
  type SecretKeyRef,
  type SecretResolver,
  type TranscriptSegment,
} from "../src/providers/index";
import {
  createInMemoryQueueCoordinator,
  createPullWorkerRunner,
  type WorkerLogEntry,
} from "../src/runner/index";

function mustWorkerId(raw: string) {
  const parsed = parseWorkerId(raw);
  if (!parsed.ok) {
    throw new Error(`Invalid worker id ${raw}`);
  }
  return parsed.value;
}

const SAMPLE_AUDIO_BYTES = new Uint8Array([0x4f, 0x67, 0x67, 0x53, 0x10, 0x20]);

const SEGMENTS_REC_1: readonly TranscriptSegment[] = [
  {
    segmentId: "seg-mic-0",
    recordingId: "rec-1",
    trackRole: "local_mic",
    speakerLabel: "Owner",
    startMs: 0,
    endMs: 2_000,
    text: "We will keep raw audio local only.",
  },
  {
    segmentId: "seg-sys-0",
    recordingId: "rec-1",
    trackRole: "system_audio",
    speakerLabel: "Teammate",
    startMs: 2_500,
    endMs: 5_000,
    text: "Minutes can run on cloud when opted in.",
  },
];

const VALID_MINUTES_JSON = JSON.stringify({
  summary: "Raw audio stays local while minutes may run on cloud.",
  decisions: [
    {
      text: "Keep raw audio local only.",
      citation: {
        segmentId: "seg-mic-0",
        quote: "keep raw audio local only",
      },
    },
  ],
  actionItems: [],
  topics: [],
  citations: [
    {
      segmentId: "seg-sys-0",
      quote: "Minutes can run on cloud when opted in.",
    },
  ],
});

function makeSecretResolver(
  secrets: Readonly<Record<string, string>>,
  onResolve?: (providerId: string) => void | Promise<void>,
): SecretResolver {
  return {
    resolveSecret(ref: SecretKeyRef) {
      return Effect.gen(function* () {
        if (onResolve !== undefined) {
          yield* Effect.promise(async () => {
            await onResolve(ref.providerId);
          });
        }
        const value = secrets[ref.providerId];
        if (value === undefined) {
          return yield* Effect.fail(
            new SecretResolutionError({
              providerId: ref.providerId,
              reason: "not-found",
            }),
          );
        }
        return value;
      });
    },
  };
}

function makeWorker(
  workerId: string,
  deviceId: string,
  locality: "local" | "cloud",
  providers: readonly WorkerProviderCapability[],
  overrides?: {
    readonly leaseTtlMs?: number;
    readonly isOwnerDevice?: boolean;
  },
): WorkerRegistration {
  return {
    workerId: mustWorkerId(workerId),
    deviceId,
    deviceClass: locality === "cloud" ? "cloud_api" : "desktop_apple_silicon",
    locality,
    isOwnerDevice: overrides?.isOwnerDevice ?? locality === "local",
    capabilities: {
      stages: JOB_STAGES,
      providers,
    },
    leaseTtlMs: overrides?.leaseTtlMs ?? 5_000,
  };
}

describe("hardened async pull worker runner: deadlines, locality, scoped inputs and atomic commits [control:worker-queue-fencing]", () => {
  test("aborts slow secret resolution exceeding overall stageTimeoutMs before dispatch or commit", async () => {
    const httpCalls: HttpRequest[] = [];
    const coordinator = createInMemoryQueueCoordinator();

    await coordinator.enqueue(
      {
        jobId: "job-slow-secret",
        recordingId: "rec-1",
        stage: "Minutes",
        policy: {
          inference: { audio: "LocalOnly", text: "CloudAllowed" },
          visibility: "LocalOnly",
        },
        routing: { kind: "AnyEligible" },
        preferredProviderId: "cloud:openai",
        enqueuedAtMs: 0,
      },
      {
        stage: "Minutes",
        recordingId: "rec-1",
        segments: SEGMENTS_REC_1,
      },
    );

    const slowSecrets: SecretResolver = {
      resolveSecret() {
        return Effect.promise(
          () =>
            new Promise<string>((resolve) => {
              setTimeout(() => resolve("sk-slow-secret"), 500);
            }),
        );
      },
    };

    const registry = createDefaultProviderRegistry({
      commandRunner: async () => ({ exitCode: 0, stdout: "{}", stderr: "" }),
      httpFetcher: async (req) => {
        httpCalls.push(req);
        return { status: 200, bodyText: "{}" };
      },
      secretResolver: slowSecrets,
    });

    const runner = createPullWorkerRunner({
      worker: makeWorker("worker-cloud-slow", "cloud-1", "cloud", [
        { providerId: "cloud:openai", locality: "cloud", stages: ["Minutes"] },
      ]),
      coordinator,
      registry,
      nowMs: () => 1_000,
      stageTimeoutMs: 40,
    });

    const outcome = await Effect.runPromise(runner.pollOnce());
    expect(outcome.status).toBe("operational_failure");
    if (outcome.status === "operational_failure") {
      expect(outcome.code).toBe("timeout");
    }
    expect(httpCalls.length).toBe(0);
    const saved = await coordinator.getArtifact("job-slow-secret");
    expect(saved.ok && saved.value === undefined).toBe(true);
  });

  test("aborts before commit when synchronous parsing exceeds stageTimeoutMs", async () => {
    const coordinator = createInMemoryQueueCoordinator();
    await coordinator.enqueue(
      {
        jobId: "job-slow-sync-parse",
        recordingId: "rec-1",
        stage: "Minutes",
        policy: DEFAULT_RECORDING_POLICY,
        routing: { kind: "AnyEligible" },
        enqueuedAtMs: 0,
      },
      {
        stage: "Minutes",
        recordingId: "rec-1",
        segments: SEGMENTS_REC_1,
      },
    );

    const registry = createDefaultProviderRegistry({
      commandRunner: async () => ({ exitCode: 0, stdout: "{}", stderr: "" }),
      httpFetcher: async () => ({
        status: 200,
        get bodyText(): string {
          const until = Date.now() + 35;
          while (Date.now() < until) {
            continue;
          }
          return JSON.stringify({
            message: { role: "assistant", content: VALID_MINUTES_JSON },
          });
        },
      }),
      secretResolver: makeSecretResolver({}),
    });

    const runner = createPullWorkerRunner({
      worker: makeWorker("worker-sync-parse", "mac-1", "local", [
        { providerId: "local:ollama", locality: "local", stages: ["Minutes"] },
      ]),
      coordinator,
      registry,
      nowMs: () => Date.now(),
      stageTimeoutMs: 20,
    });

    const outcome = await Effect.runPromise(runner.pollOnce());
    expect(outcome.status).toBe("operational_failure");
    if (outcome.status === "operational_failure") {
      expect(outcome.code).toBe("timeout");
    }
    const saved = await coordinator.getArtifact("job-slow-sync-parse");
    expect(saved.ok && saved.value === undefined).toBe(true);
  });

  test("cloud worker running local Ollama under CloudAllowed commits cleanly with effectiveLocality cloud", async () => {
    const coordinator = createInMemoryQueueCoordinator();
    await coordinator.enqueue(
      {
        jobId: "job-cloud-ollama",
        recordingId: "rec-1",
        stage: "Minutes",
        policy: {
          inference: { audio: "LocalOnly", text: "CloudAllowed" },
          visibility: "LocalOnly",
        },
        routing: { kind: "AnyEligible" },
        enqueuedAtMs: 0,
      },
      {
        stage: "Minutes",
        recordingId: "rec-1",
        segments: SEGMENTS_REC_1,
      },
    );

    const registry = createDefaultProviderRegistry({
      commandRunner: async () => ({ exitCode: 0, stdout: "{}", stderr: "" }),
      httpFetcher: async () => ({
        status: 200,
        bodyText: JSON.stringify({
          message: { role: "assistant", content: VALID_MINUTES_JSON },
        }),
      }),
      secretResolver: makeSecretResolver({}),
    });

    const runner = createPullWorkerRunner({
      worker: makeWorker("worker-cloud-vm", "cloud-vm-1", "cloud", [
        { providerId: "local:ollama", locality: "local", stages: ["Minutes"] },
      ]),
      coordinator,
      registry,
      nowMs: () => 1_000,
    });

    const outcome = await Effect.runPromise(runner.pollOnce());
    expect(outcome.status).toBe("committed");
    const art = await coordinator.getArtifact("job-cloud-ollama");
    expect(art.ok && art.value?.effectiveLocality === "cloud").toBe(true);
  });

  test("blocks local hybrid worker picking cloud OpenAI when policy downgrades during secret resolution", async () => {
    const httpCalls: HttpRequest[] = [];
    const coordinator = createInMemoryQueueCoordinator();

    await coordinator.enqueue(
      {
        jobId: "job-secret-downgrade",
        recordingId: "rec-1",
        stage: "Minutes",
        policy: {
          inference: { audio: "LocalOnly", text: "CloudAllowed" },
          visibility: "LocalOnly",
        },
        routing: { kind: "AnyEligible" },
        preferredProviderId: "cloud:openai",
        enqueuedAtMs: 0,
      },
      {
        stage: "Minutes",
        recordingId: "rec-1",
        segments: SEGMENTS_REC_1,
      },
    );

    const registry = createDefaultProviderRegistry({
      commandRunner: async () => ({ exitCode: 0, stdout: "{}", stderr: "" }),
      httpFetcher: async (req) => {
        httpCalls.push(req);
        return {
          status: 200,
          bodyText: JSON.stringify({
            choices: [{ message: { content: VALID_MINUTES_JSON } }],
          }),
        };
      },
      secretResolver: makeSecretResolver(
        { "cloud:openai": "sk-openai-secret-1" },
        async () => {
          await coordinator.applyRecordingPolicy(
            "rec-1",
            DEFAULT_RECORDING_POLICY,
          );
        },
      ),
    });

    const runner = createPullWorkerRunner({
      worker: makeWorker("worker-mac-hybrid", "mac-studio", "local", [
        { providerId: "cloud:openai", locality: "cloud", stages: ["Minutes"] },
      ]),
      coordinator,
      registry,
      nowMs: () => 1_000,
    });

    const outcome = await Effect.runPromise(runner.pollOnce());
    expect(httpCalls.length).toBe(0);
    expect(outcome.status).toBe("rejected");
  });

  test("rejects extra tracks property on Minutes input and rejects invalid artifacts in commit transaction", async () => {
    const taintedInput = {
      stage: "Minutes",
      recordingId: "rec-1",
      segments: SEGMENTS_REC_1,
      tracks: [
        {
          trackRole: "local_mic",
          audioPath: "/vault/mic.opus",
          audioBytes: SAMPLE_AUDIO_BYTES,
        },
      ],
    };
    expect(
      parseAndSanitizeStageJobInput("Minutes", "rec-1", taintedInput).ok,
    ).toBe(false);

    const coordinator = createInMemoryQueueCoordinator();
    await coordinator.enqueue(
      {
        jobId: "job-min-valid",
        recordingId: "rec-1",
        stage: "Minutes",
        policy: DEFAULT_RECORDING_POLICY,
        routing: { kind: "AnyEligible" },
        enqueuedAtMs: 0,
      },
      {
        stage: "Minutes",
        recordingId: "rec-1",
        segments: SEGMENTS_REC_1,
      },
    );

    const worker = makeWorker("worker-local-1", "mac-1", "local", [
      { providerId: "local:ollama", locality: "local", stages: ["Minutes"] },
    ]);
    const lease = await coordinator.leaseNext(worker, 100);
    if (!lease.ok || lease.value === undefined) throw new Error("lease failed");

    const wrongStageArtifact = await coordinator.commit(
      "job-min-valid",
      worker.workerId,
      1,
      1,
      {
        providerId: "local:ollama",
        artefactLocality: "local",
        artefactRevision: 1,
      },
      {
        kind: "embed",
        stage: "Embed",
        recordingId: "rec-1",
        providerId: "local:ollama",
        modelId: "nomic",
        effectiveLocality: "local",
        vectors: [{ segmentId: "seg-mic-0", vector: [0.1, 0.2] }],
      },
      200,
    );
    expect(wrongStageArtifact.ok).toBe(false);

    const wrongRevision5 = await coordinator.commit(
      "job-min-valid",
      worker.workerId,
      1,
      1,
      {
        providerId: "local:ollama",
        artefactLocality: "local",
        artefactRevision: 5,
      },
      {
        kind: "minutes",
        stage: "Minutes",
        recordingId: "rec-1",
        providerId: "local:ollama",
        effectiveLocality: "local",
        artefact: {
          recordingId: "rec-1",
          revision: 5,
          providerId: "local:ollama",
          modelId: "qwen",
          locality: "local",
          generatedAtMs: 200,
          summary: "Bad rev",
          decisions: [],
          actionItems: [],
          topics: [],
          citations: [],
          scratchpadIncluded: false,
        },
        history: [],
      },
      200,
    );
    expect(wrongRevision5.ok).toBe(false);

    const wrongRecordingMinutes = await coordinator.commit(
      "job-min-valid",
      worker.workerId,
      1,
      1,
      {
        providerId: "local:ollama",
        artefactLocality: "local",
        artefactRevision: 1,
      },
      {
        kind: "minutes",
        stage: "Minutes",
        recordingId: "rec-1",
        providerId: "local:ollama",
        effectiveLocality: "local",
        artefact: {
          recordingId: "rec-OTHER",
          revision: 1,
          providerId: "local:ollama",
          modelId: "qwen",
          locality: "local",
          generatedAtMs: 200,
          summary: "Cross recording",
          decisions: [],
          actionItems: [],
          topics: [],
          citations: [],
          scratchpadIncluded: false,
        },
        history: [],
      },
      200,
    );
    expect(wrongRecordingMinutes.ok).toBe(false);

    const cloudOnLocalCommit = await coordinator.commit(
      "job-min-valid",
      worker.workerId,
      1,
      1,
      {
        providerId: "cloud:openai",
        artefactLocality: "cloud",
        artefactRevision: 1,
      },
      {
        kind: "minutes",
        stage: "Minutes",
        recordingId: "rec-1",
        providerId: "cloud:openai",
        effectiveLocality: "cloud",
        artefact: {
          recordingId: "rec-1",
          revision: 1,
          providerId: "cloud:openai",
          modelId: "gpt-4.1",
          locality: "cloud",
          generatedAtMs: 200,
          summary: "Cloud on local",
          decisions: [],
          actionItems: [],
          topics: [],
          citations: [],
          scratchpadIncluded: false,
        },
        history: [],
      },
      200,
    );
    expect(cloudOnLocalCommit.ok).toBe(false);
    if (!cloudOnLocalCommit.ok) {
      expect(cloudOnLocalCommit.error.kind).toBe("policy-violation");
    }

    const nestedCloudLocalityCommit = await coordinator.commit(
      "job-min-valid",
      worker.workerId,
      1,
      1,
      {
        providerId: "local:ollama",
        artefactLocality: "local",
        artefactRevision: 1,
      },
      {
        kind: "minutes",
        stage: "Minutes",
        recordingId: "rec-1",
        providerId: "local:ollama",
        effectiveLocality: "local",
        artefact: {
          recordingId: "rec-1",
          revision: 1,
          providerId: "local:ollama",
          modelId: "qwen",
          locality: "cloud",
          generatedAtMs: 200,
          summary: "Nested cloud locality on local lease",
          decisions: [],
          actionItems: [],
          topics: [],
          citations: [],
          scratchpadIncluded: false,
        },
        history: [],
      },
      200,
    );
    expect(nestedCloudLocalityCommit.ok).toBe(false);
    if (!nestedCloudLocalityCommit.ok) {
      expect(nestedCloudLocalityCommit.error.kind).toBe("policy-violation");
    }

    const crossRecCitationCommit = await coordinator.commit(
      "job-min-valid",
      worker.workerId,
      1,
      1,
      {
        providerId: "local:ollama",
        artefactLocality: "local",
        artefactRevision: 1,
      },
      {
        kind: "minutes",
        stage: "Minutes",
        recordingId: "rec-1",
        providerId: "local:ollama",
        effectiveLocality: "local",
        artefact: {
          recordingId: "rec-1",
          revision: 1,
          providerId: "local:ollama",
          modelId: "qwen",
          locality: "local",
          generatedAtMs: 200,
          summary: "Cross recording citation",
          decisions: [
            {
              text: "Decision",
              citation: {
                recordingId: "rec-OTHER",
                segmentId: "seg-mic-0",
                trackRole: "local_mic",
                startMs: 0,
                endMs: 1_000,
                quote: "We will keep raw audio local only.",
              },
            },
          ],
          actionItems: [],
          topics: [],
          citations: [],
          scratchpadIncluded: false,
        },
        history: [],
      },
      200,
    );
    expect(crossRecCitationCommit.ok).toBe(false);

    const unknownSegmentCitationCommit = await coordinator.commit(
      "job-min-valid",
      worker.workerId,
      1,
      1,
      {
        providerId: "local:ollama",
        artefactLocality: "local",
        artefactRevision: 1,
      },
      {
        kind: "minutes",
        stage: "Minutes",
        recordingId: "rec-1",
        providerId: "local:ollama",
        effectiveLocality: "local",
        artefact: {
          recordingId: "rec-1",
          revision: 1,
          providerId: "local:ollama",
          modelId: "qwen",
          locality: "local",
          generatedAtMs: 200,
          summary: "Unknown segment citation",
          decisions: [],
          actionItems: [],
          topics: [],
          citations: [
            {
              recordingId: "rec-1",
              segmentId: "seg-does-not-exist",
              trackRole: "local_mic",
              startMs: 0,
              endMs: 1_000,
              quote: "Fabricated citation",
            },
          ],
          scratchpadIncluded: false,
        },
        history: [],
      },
      200,
    );
    expect(unknownSegmentCitationCommit.ok).toBe(false);

    await coordinator.enqueue(
      {
        jobId: "job-forged-quote",
        recordingId: "rec-quote-check",
        stage: "Minutes",
        policy: DEFAULT_RECORDING_POLICY,
        routing: { kind: "AnyEligible" },
        enqueuedAtMs: 0,
      },
      {
        stage: "Minutes",
        recordingId: "rec-quote-check",
        segments: [
          {
            segmentId: "seg-postponed",
            recordingId: "rec-quote-check",
            trackRole: "local_mic",
            speakerLabel: "Owner",
            startMs: 0,
            endMs: 2_000,
            text: "Review postponed.",
          },
        ],
      },
    );
    const quoteLease = await coordinator.leaseNext(worker, 100);
    if (!quoteLease.ok || quoteLease.value === undefined) {
      throw new Error("quote lease failed");
    }
    const fetchedQuoteInput = await coordinator.getAuthorizedJobInput(
      "job-forged-quote",
      worker.workerId,
      quoteLease.value.epoch,
      quoteLease.value.fencingToken,
      150,
    );
    expect(fetchedQuoteInput.ok).toBe(true);
    if (fetchedQuoteInput.ok) {
      Reflect.set(fetchedQuoteInput.value, "stage", "Embed");
      if (fetchedQuoteInput.value.stage === "Minutes") {
        Reflect.deleteProperty(fetchedQuoteInput.value, "stage");
      }
    }
    const forgedQuoteCommit = await coordinator.commit(
      "job-forged-quote",
      worker.workerId,
      quoteLease.value.epoch,
      quoteLease.value.fencingToken,
      {
        providerId: "local:ollama",
        artefactLocality: "local",
        artefactRevision: 1,
      },
      {
        kind: "minutes",
        stage: "Minutes",
        recordingId: "rec-quote-check",
        providerId: "local:ollama",
        effectiveLocality: "local",
        artefact: {
          recordingId: "rec-quote-check",
          revision: 1,
          providerId: "local:ollama",
          modelId: "qwen",
          locality: "local",
          generatedAtMs: 200,
          summary: "Forged quote summary",
          decisions: [
            {
              text: "Budget approved.",
              citation: {
                recordingId: "rec-quote-check",
                segmentId: "seg-postponed",
                trackRole: "local_mic",
                startMs: 0,
                endMs: 2_000,
                quote: "Budget approved.",
              },
            },
          ],
          actionItems: [],
          topics: [],
          citations: [],
          scratchpadIncluded: false,
        },
        history: [],
      },
      200,
    );
    expect(forgedQuoteCommit.ok).toBe(false);

    await coordinator.enqueue(
      {
        jobId: "job-transcribe-sparse-check",
        recordingId: "rec-1",
        stage: "Transcribe",
        policy: DEFAULT_RECORDING_POLICY,
        routing: { kind: "AnyEligible" },
        enqueuedAtMs: 0,
      },
      {
        stage: "Transcribe",
        recordingId: "rec-1",
        tracks: [{ trackRole: "local_mic", audioPath: "/vault/mic.opus" }],
      },
    );
    const sttWorker = makeWorker("worker-stt-dense", "mac-1", "local", [
      {
        providerId: "local:sherpa-onnx",
        locality: "local",
        stages: ["Transcribe", "Diarise"],
      },
    ]);
    const sttLease = await coordinator.leaseNext(sttWorker, 100);
    if (!sttLease.ok || sttLease.value === undefined) {
      throw new Error("stt lease failed");
    }
    const emptyTranscribeEmbCommit = await coordinator.commit(
      "job-transcribe-sparse-check",
      sttWorker.workerId,
      sttLease.value.epoch,
      sttLease.value.fencingToken,
      {
        providerId: "local:sherpa-onnx",
        artefactLocality: "local",
        artefactRevision: 1,
      },
      {
        kind: "transcribe",
        stage: "Transcribe",
        recordingId: "rec-1",
        providerId: "local:sherpa-onnx",
        effectiveLocality: "local",
        output: {
          providerId: "local:sherpa-onnx",
          modelId: "sherpa",
          locality: "local",
          segments: [
            {
              segmentId: "seg-tr-1",
              recordingId: "rec-1",
              trackRole: "local_mic",
              speakerLabel: "speaker_0",
              startMs: 0,
              endMs: 1_000,
              text: "Hello world.",
            },
          ],
          speakerEmbeddings: [
            {
              speakerLabel: "speaker_0",
              trackRole: "local_mic",
              vector: [],
            },
          ],
        },
      },
      200,
    );
    expect(emptyTranscribeEmbCommit.ok).toBe(false);

    const sparseVector: number[] = [1, 2, 3];
    delete sparseVector[1];
    expect(Object.hasOwn(sparseVector, 1)).toBe(false);

    await coordinator.enqueue(
      {
        jobId: "job-diarise-check",
        recordingId: "rec-1",
        stage: "Diarise",
        policy: DEFAULT_RECORDING_POLICY,
        routing: { kind: "AnyEligible" },
        enqueuedAtMs: 0,
      },
      {
        stage: "Diarise",
        recordingId: "rec-1",
        tracks: [{ trackRole: "local_mic", audioPath: "/vault/mic.opus" }],
      },
    );
    const diariseWorker = makeWorker("worker-diarise", "mac-1", "local", [
      {
        providerId: "local:sherpa-onnx",
        locality: "local",
        stages: ["Diarise", "Transcribe"],
      },
    ]);
    const diariseLease = await coordinator.leaseNext(diariseWorker, 100);
    if (!diariseLease.ok || diariseLease.value === undefined) {
      throw new Error("diarise lease failed");
    }
    const sparseDiariseCommit = await coordinator.commit(
      "job-diarise-check",
      diariseWorker.workerId,
      diariseLease.value.epoch,
      diariseLease.value.fencingToken,
      {
        providerId: "local:sherpa-onnx",
        artefactLocality: "local",
        artefactRevision: 1,
      },
      {
        kind: "diarise",
        stage: "Diarise",
        recordingId: "rec-1",
        providerId: "local:sherpa-onnx",
        effectiveLocality: "local",
        output: {
          providerId: "local:sherpa-onnx",
          modelId: "sherpa",
          locality: "local",
          segments: [
            {
              segmentId: "seg-sparse-1",
              recordingId: "rec-1",
              trackRole: "local_mic",
              speakerLabel: "speaker_0",
              startMs: 0,
              endMs: 1_000,
              text: "Sparse embedding test.",
            },
          ],
          speakerEmbeddings: [
            {
              speakerLabel: "speaker_0",
              trackRole: "local_mic",
              vector: sparseVector,
            },
          ],
        },
      },
      200,
    );
    expect(sparseDiariseCommit.ok).toBe(false);
    const emptyDiariseCommit = await coordinator.commit(
      "job-diarise-check",
      diariseWorker.workerId,
      diariseLease.value.epoch,
      diariseLease.value.fencingToken,
      {
        providerId: "local:sherpa-onnx",
        artefactLocality: "local",
        artefactRevision: 1,
      },
      {
        kind: "diarise",
        stage: "Diarise",
        recordingId: "rec-1",
        providerId: "local:sherpa-onnx",
        effectiveLocality: "local",
        output: {
          providerId: "local:sherpa-onnx",
          modelId: "sherpa",
          locality: "local",
          segments: [
            {
              segmentId: "seg-no-speaker",
              recordingId: "rec-1",
              trackRole: "local_mic",
              speakerLabel: undefined,
              startMs: 0,
              endMs: 1_000,
              text: "No speaker label present.",
            },
          ],
          speakerEmbeddings: [
            {
              speakerLabel: "",
              trackRole: "system_audio",
              vector: [],
            },
          ],
        },
      },
      200,
    );
    expect(emptyDiariseCommit.ok).toBe(false);

    const badEmbeddingOnLabeledDiarise = await coordinator.commit(
      "job-diarise-check",
      diariseWorker.workerId,
      diariseLease.value.epoch,
      diariseLease.value.fencingToken,
      {
        providerId: "local:sherpa-onnx",
        artefactLocality: "local",
        artefactRevision: 1,
      },
      {
        kind: "diarise",
        stage: "Diarise",
        recordingId: "rec-1",
        providerId: "local:sherpa-onnx",
        effectiveLocality: "local",
        output: {
          providerId: "local:sherpa-onnx",
          modelId: "sherpa",
          locality: "local",
          segments: [
            {
              segmentId: "seg-labeled",
              recordingId: "rec-1",
              trackRole: "local_mic",
              speakerLabel: "speaker_0",
              startMs: 0,
              endMs: 1_000,
              text: "Labeled segment with empty embedding.",
            },
          ],
          speakerEmbeddings: [
            {
              speakerLabel: "",
              trackRole: "system_audio",
              vector: [],
            },
          ],
        },
      },
      200,
    );
    expect(badEmbeddingOnLabeledDiarise.ok).toBe(false);

    const badWordBoundsCommit = await coordinator.commit(
      "job-diarise-check",
      diariseWorker.workerId,
      diariseLease.value.epoch,
      diariseLease.value.fencingToken,
      {
        providerId: "local:sherpa-onnx",
        artefactLocality: "local",
        artefactRevision: 1,
      },
      {
        kind: "diarise",
        stage: "Diarise",
        recordingId: "rec-1",
        providerId: "local:sherpa-onnx",
        effectiveLocality: "local",
        output: {
          providerId: "local:sherpa-onnx",
          modelId: "sherpa",
          locality: "local",
          segments: [
            {
              segmentId: "seg-bad-word",
              recordingId: "rec-1",
              trackRole: "local_mic",
              speakerLabel: "speaker_0",
              startMs: 500,
              endMs: 1_000,
              text: "Bad word bounds.",
              words: [{ word: "Bad", startMs: 400, endMs: 1_200 }],
            },
          ],
        },
      },
      200,
    );
    expect(badWordBoundsCommit.ok).toBe(false);
  });

  test("renews lease via periodic heartbeat, aborts on lease loss, and scrubs secrets from all log fields", async () => {
    let clockMs = 1_000;
    const coordinator = createInMemoryQueueCoordinator();
    const secretInId = "sk-hidden-secret-777";

    await coordinator.enqueue(
      {
        jobId: `job-${secretInId}`,
        recordingId: "rec-1",
        stage: "Minutes",
        policy: DEFAULT_RECORDING_POLICY,
        routing: { kind: "AnyEligible" },
        enqueuedAtMs: clockMs,
      },
      {
        stage: "Minutes",
        recordingId: "rec-1",
        segments: SEGMENTS_REC_1,
      },
    );

    const worker1 = makeWorker(
      `worker-${secretInId}`,
      "mac-1",
      "local",
      [{ providerId: "local:ollama", locality: "local", stages: ["Minutes"] }],
      { leaseTtlMs: 60 },
    );
    const worker2 = makeWorker(
      "worker-2",
      "mac-2",
      "local",
      [{ providerId: "local:ollama", locality: "local", stages: ["Minutes"] }],
      { leaseTtlMs: 60 },
    );

    const registryLong = createDefaultProviderRegistry({
      commandRunner: async () => ({ exitCode: 0, stdout: "{}", stderr: "" }),
      httpFetcher: async () => {
        for (let step = 0; step < 5; step++) {
          await new Promise((resolve) => setTimeout(resolve, 25));
          clockMs += 25;
          const competing = await coordinator.leaseNext(worker2, clockMs);
          expect(competing.ok && competing.value === undefined).toBe(true);
        }
        return {
          status: 200,
          bodyText: JSON.stringify({
            message: { role: "assistant", content: VALID_MINUTES_JSON },
          }),
        };
      },
      secretResolver: makeSecretResolver({}),
    });

    const logs: WorkerLogEntry[] = [];
    const runner1 = createPullWorkerRunner({
      worker: worker1,
      coordinator,
      registry: registryLong,
      nowMs: () => clockMs,
      heartbeatIntervalMs: 15,
      onLog: (entry) => logs.push(entry),
      knownSecrets: () => [secretInId],
    });

    const longOutcome = await Effect.runPromise(runner1.pollOnce());
    expect(longOutcome.status).toBe("committed");
    expect(logs.length).toBeGreaterThan(0);
    expect(JSON.stringify(logs)).not.toContain(secretInId);
    expect(logs[0]?.workerId).toContain("[REDACTED]");
    expect(logs[0]?.jobId).toContain("[REDACTED]");

    let abortObserved = false;
    await coordinator.enqueue(
      {
        jobId: "job-abort-heartbeat",
        recordingId: "rec-abort",
        stage: "Minutes",
        policy: DEFAULT_RECORDING_POLICY,
        routing: { kind: "AnyEligible" },
        enqueuedAtMs: clockMs,
      },
      {
        stage: "Minutes",
        recordingId: "rec-abort",
        segments: [
          {
            segmentId: "seg-abort-0",
            recordingId: "rec-abort",
            trackRole: "local_mic",
            speakerLabel: "Owner",
            startMs: 0,
            endMs: 1_000,
            text: "Abort on lease loss.",
          },
        ],
      },
    );
    const registryAbort = createDefaultProviderRegistry({
      commandRunner: async () => ({ exitCode: 0, stdout: "{}", stderr: "" }),
      httpFetcher: async (req) =>
        new Promise((resolve, reject) => {
          req.signal?.addEventListener("abort", () => {
            abortObserved = true;
            reject(new Error("aborted"));
          });
          setTimeout(() => {
            void coordinator.advanceEpoch();
          }, 10);
          setTimeout(() => {
            resolve({
              status: 200,
              bodyText: JSON.stringify({
                message: { role: "assistant", content: VALID_MINUTES_JSON },
              }),
            });
          }, 400);
        }),
      secretResolver: makeSecretResolver({}),
    });

    const abortRunner = createPullWorkerRunner({
      worker: worker2,
      coordinator,
      registry: registryAbort,
      nowMs: () => clockMs,
      heartbeatIntervalMs: 15,
    });
    const abortOutcome = await Effect.runPromise(abortRunner.pollOnce());
    expect(abortObserved).toBe(true);
    expect(abortOutcome.status).toBe("rejected");
  });
});
