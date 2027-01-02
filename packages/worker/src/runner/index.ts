import {
  authoritativeProviderLocality,
  computeEffectiveLocality,
  createInMemoryQueueCoordinator,
  isFailureReasonCode,
  type DiariseStageInput,
  type DiariseStageResult,
  type EmbedStageInput,
  type EmbedStageResult,
  type FailureReasonCode,
  type JobLease,
  type MatchVoiceprintsStageInput,
  type MatchVoiceprintsStageResult,
  type MinutesStageInput,
  type MinutesStageResult,
  type QueueCoordinator,
  type QueueCoordinatorError,
  type StageJobInput,
  type TranscribeStageInput,
  type TranscribeStageResult,
  type WorkerJobArtifact,
  type WorkerRegistration,
} from "@cominutes/core";
import { Data, Effect } from "effect";
import { generateMinutes, type GenerateMinutesError } from "../minutes/index";
import {
  ProviderExecutionError,
  matchVoiceprintsLocally,
  redactSecrets,
  type DispatchAuthorizer,
  type ProviderRegistry,
} from "../providers/index";

export {
  createInMemoryQueueCoordinator,
  type DiariseStageInput,
  type DiariseStageResult,
  type EmbedStageInput,
  type EmbedStageResult,
  type MatchVoiceprintsStageInput,
  type MatchVoiceprintsStageResult,
  type MinutesStageInput,
  type MinutesStageResult,
  type QueueCoordinator,
  type StageJobInput,
  type TranscribeStageInput,
  type TranscribeStageResult,
  type WorkerJobArtifact,
};

export type WorkerLogEntry = {
  readonly level: "info" | "warn" | "error";
  readonly timestampMs: number;
  readonly workerId: string;
  readonly jobId?: string | undefined;
  readonly message: string;
};

export type WorkerPollOutcome =
  | { readonly status: "idle" }
  | {
      readonly status: "lease_error";
      readonly errorKind: QueueCoordinatorError["kind"];
    }
  | {
      readonly status: "committed";
      readonly jobId: string;
      readonly epoch: number;
      readonly fencingToken: number;
      readonly artefactRevision: number;
    }
  | {
      readonly status: "rejected";
      readonly jobId: string;
      readonly epoch: number;
      readonly fencingToken: number;
      readonly reason: QueueCoordinatorError["kind"];
    }
  | {
      readonly status: "operational_failure";
      readonly jobId: string;
      readonly epoch: number;
      readonly fencingToken: number;
      readonly code: string;
      readonly failTransitionOk: boolean;
    };

export class RunnerConfigError extends Data.TaggedError("RunnerConfigError")<{
  readonly reason: string;
}> {}

export type PullWorkerRunnerOptions = {
  readonly worker: WorkerRegistration;
  readonly coordinator: QueueCoordinator;
  readonly registry: ProviderRegistry;
  readonly nowMs: () => number;
  readonly onLog?: ((entry: WorkerLogEntry) => void) | undefined;
  readonly knownSecrets?: (() => readonly string[]) | undefined;
  readonly maxConsecutiveErrors?: number | undefined;
  readonly heartbeatIntervalMs?: number | undefined;
  readonly stageTimeoutMs?: number | undefined;
  readonly baseBackoffMs?: number | undefined;
  readonly maxBackoffMs?: number | undefined;
  readonly sleepMs?: ((ms: number) => Promise<void>) | undefined;
};

export interface PullWorkerRunner {
  readonly pollOnce: () => Effect.Effect<WorkerPollOutcome>;
  readonly runBounded: (
    maxIterations: number,
  ) => Effect.Effect<readonly WorkerPollOutcome[], RunnerConfigError>;
}

type StageExecutionError =
  | GenerateMinutesError
  | {
      readonly _tag: "VoiceprintExecutionError";
      readonly code: string;
      readonly message: string;
    }
  | {
      readonly _tag: "CoordinatorReadError";
      readonly errorKind: QueueCoordinatorError["kind"];
    };

function toAllowlistedFailureCode(code: string): FailureReasonCode {
  const candidate = `stage-failed:${code}`;
  return isFailureReasonCode(candidate) ? candidate : "worker-failed";
}

function classifyStageError(error: StageExecutionError): {
  readonly code: string;
  readonly isPolicyOrLeaseLoss: boolean;
  readonly leaseReason?: QueueCoordinatorError["kind"];
} {
  switch (error._tag) {
    case "ProviderPolicyViolationError":
      return {
        code: "policy-violation",
        isPolicyOrLeaseLoss: true,
        leaseReason: "policy-violation",
      };
    case "ProviderExecutionError":
      if (error.code === "policy-revoked") {
        return {
          code: "policy-revoked",
          isPolicyOrLeaseLoss: true,
          leaseReason: "policy-violation",
        };
      }
      if (error.code === "aborted") {
        return {
          code: "aborted",
          isPolicyOrLeaseLoss: true,
          leaseReason: "stale-token",
        };
      }
      return { code: error.code, isPolicyOrLeaseLoss: false };
    case "ProviderNotFoundError":
      return { code: "provider-not-found", isPolicyOrLeaseLoss: false };
    case "MinutesParseError":
      return { code: error.code, isPolicyOrLeaseLoss: false };
    case "MinutesRevisionError":
      return { code: error.code, isPolicyOrLeaseLoss: false };
    case "VoiceprintExecutionError":
      return { code: error.code, isPolicyOrLeaseLoss: false };
    case "CoordinatorReadError":
      return { code: error.errorKind, isPolicyOrLeaseLoss: false };
    default: {
      const exhaustive: never = error;
      return exhaustive;
    }
  }
}

function executeScopedStage(
  lease: JobLease,
  input: StageJobInput,
  worker: WorkerRegistration,
  coordinator: QueueCoordinator,
  registry: ProviderRegistry,
  nowMs: () => number,
  signal: AbortSignal,
  timeoutMs: number,
  authorizeBeforeDispatch: DispatchAuthorizer,
): Effect.Effect<WorkerJobArtifact, StageExecutionError> {
  const allowedProviderIds = worker.capabilities.providers.map(
    (p) => p.providerId,
  );
  const job = lease.job;

  switch (input.stage) {
    case "Transcribe":
      return Effect.gen(function* () {
        const stt = yield* registry.resolveSttForStage(
          "Transcribe",
          job.policy,
          {
            preferredProviderId: lease.boundProviderId,
            allowedProviderIds,
            isOwnerDevice: worker.isOwnerDevice,
          },
        );
        const output = yield* stt.transcribe({
          recordingId: job.recordingId,
          tracks: input.tracks,
          language: input.language,
          modelId: input.modelId,
          enableDiarisation: false,
          extractSpeakerEmbeddings: false,
          signal,
          timeoutMs,
          authorizeBeforeDispatch,
        });
        const providerLoc =
          authoritativeProviderLocality(output.providerId) ?? output.locality;
        const effectiveLocality = computeEffectiveLocality(
          worker.locality,
          providerLoc,
        );
        return {
          kind: "transcribe" as const,
          stage: "Transcribe" as const,
          recordingId: job.recordingId,
          providerId: output.providerId,
          effectiveLocality,
          output,
        };
      });
    case "Diarise":
      return Effect.gen(function* () {
        const stt = yield* registry.resolveSttForStage("Diarise", job.policy, {
          preferredProviderId: lease.boundProviderId,
          allowedProviderIds,
          isOwnerDevice: worker.isOwnerDevice,
        });
        const output = yield* stt.transcribe({
          recordingId: job.recordingId,
          tracks: input.tracks,
          language: input.language,
          modelId: input.modelId,
          enableDiarisation: true,
          extractSpeakerEmbeddings: true,
          signal,
          timeoutMs,
          authorizeBeforeDispatch,
        });
        const providerLoc =
          authoritativeProviderLocality(output.providerId) ?? output.locality;
        const effectiveLocality = computeEffectiveLocality(
          worker.locality,
          providerLoc,
        );
        return {
          kind: "diarise" as const,
          stage: "Diarise" as const,
          recordingId: job.recordingId,
          providerId: output.providerId,
          effectiveLocality,
          output,
        };
      });
    case "MatchVoiceprints":
      return Effect.gen(function* () {
        yield* registry.resolveForStage("MatchVoiceprints", job.policy, {
          preferredProviderId: lease.boundProviderId,
          allowedProviderIds,
          isOwnerDevice: worker.isOwnerDevice,
        });
        yield* authorizeBeforeDispatch();
        const matched = matchVoiceprintsLocally({
          speakerEmbeddings: input.speakerEmbeddings,
          enrolledVoiceprints: input.enrolledVoiceprints,
          minCosineSimilarity: input.minCosineSimilarity,
          providerId: lease.boundProviderId,
        });
        if (!matched.ok) {
          return yield* Effect.fail({
            _tag: "VoiceprintExecutionError" as const,
            code: matched.error.code,
            message: matched.error.message,
          });
        }
        return {
          kind: "match_voiceprints" as const,
          stage: "MatchVoiceprints" as const,
          recordingId: job.recordingId,
          providerId: matched.value.providerId,
          effectiveLocality: "local" as const,
          matches: matched.value.matches,
        };
      });
    case "Embed":
      return Effect.gen(function* () {
        const llm = yield* registry.resolveLlmForStage("Embed", job.policy, {
          preferredProviderId: lease.boundProviderId,
          allowedProviderIds,
          isOwnerDevice: worker.isOwnerDevice,
        });
        if (llm.embed === undefined) {
          return yield* Effect.fail(
            new ProviderExecutionError({
              providerId: llm.id,
              code: "unsupported-operation",
              message: `Provider ${llm.id} does not support vector embeddings`,
            }),
          );
        }
        const embedOut = yield* llm.embed({
          texts: input.segments.map((s) => s.text),
          modelId: input.modelId,
          signal,
          timeoutMs,
          authorizeBeforeDispatch,
        });
        const vectors = input.segments.map((segment, index) => ({
          segmentId: segment.segmentId,
          vector: embedOut.vectors[index] ?? [],
        }));
        const providerLoc =
          authoritativeProviderLocality(embedOut.providerId) ??
          embedOut.locality;
        const effectiveLocality = computeEffectiveLocality(
          worker.locality,
          providerLoc,
        );
        return {
          kind: "embed" as const,
          stage: "Embed" as const,
          recordingId: job.recordingId,
          providerId: embedOut.providerId,
          modelId: embedOut.modelId,
          effectiveLocality,
          vectors,
        };
      });
    case "Minutes":
      return Effect.gen(function* () {
        const historyRes = yield* Effect.promise(() =>
          coordinator.getMinutesHistory(job.recordingId),
        );
        if (!historyRes.ok) {
          return yield* Effect.fail({
            _tag: "CoordinatorReadError" as const,
            errorKind: historyRes.error.kind,
          });
        }
        const latestRevision =
          historyRes.value[historyRes.value.length - 1]?.revision ?? 0;
        const res = yield* generateMinutes({
          recordingId: job.recordingId,
          policy: job.policy,
          segments: input.segments,
          scratchpadNotes: input.scratchpadNotes,
          priorRevisions: historyRes.value,
          expectedRevision: latestRevision + 1,
          preferredProviderId: lease.boundProviderId,
          allowedProviderIds,
          isOwnerDevice: worker.isOwnerDevice,
          modelId: input.modelId,
          generatedAtMs: nowMs(),
          registry,
          signal,
          timeoutMs,
          authorizeBeforeDispatch,
        });
        const providerLoc =
          authoritativeProviderLocality(res.artefact.providerId) ??
          res.artefact.locality;
        const effectiveLocality = computeEffectiveLocality(
          worker.locality,
          providerLoc,
        );
        const artefactWithEffectiveLocality = {
          ...res.artefact,
          locality: effectiveLocality,
        };
        return {
          kind: "minutes" as const,
          stage: "Minutes" as const,
          recordingId: job.recordingId,
          providerId: res.artefact.providerId,
          effectiveLocality,
          artefact: artefactWithEffectiveLocality,
          history: [...historyRes.value, artefactWithEffectiveLocality],
        };
      });
    default: {
      const exhaustive: never = input;
      return exhaustive;
    }
  }
}

function waitForAbortSignal(
  signal: AbortSignal,
  providerId: string,
  isTimedOut: () => boolean,
): Effect.Effect<never, ProviderExecutionError> {
  return Effect.callback<never, ProviderExecutionError>((resume) => {
    const failNow = (): void => {
      const timedOut = isTimedOut();
      resume(
        Effect.fail(
          new ProviderExecutionError({
            providerId,
            code: timedOut ? "timeout" : "aborted",
            message: timedOut
              ? `Stage deadline exceeded for ${providerId}`
              : `Stage aborted for ${providerId}`,
          }),
        ),
      );
    };
    if (signal.aborted) {
      failNow();
      return;
    }
    signal.addEventListener("abort", failNow, { once: true });
    return Effect.sync(() => {
      signal.removeEventListener("abort", failNow);
    });
  });
}

export function createPullWorkerRunner(
  options: PullWorkerRunnerOptions,
): PullWorkerRunner {
  const maxConsecutiveErrors = Math.max(1, options.maxConsecutiveErrors ?? 5);
  const heartbeatIntervalMs = Math.max(
    5,
    options.heartbeatIntervalMs ?? Math.floor(options.worker.leaseTtlMs / 3),
  );
  const stageTimeoutMs = Math.max(20, options.stageTimeoutMs ?? 60_000);
  const baseBackoffMs = Math.max(1, options.baseBackoffMs ?? 50);
  const maxBackoffMs = Math.max(baseBackoffMs, options.maxBackoffMs ?? 2_000);
  const sleep =
    options.sleepMs ??
    ((ms: number) =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, ms);
      }));

  const emitLog = (
    level: WorkerLogEntry["level"],
    message: string,
    jobId?: string,
  ): void => {
    if (options.onLog === undefined) {
      return;
    }
    const secrets = options.knownSecrets?.() ?? [];
    const safeWorkerId = redactSecrets(options.worker.workerId, secrets);
    const safeMessage = redactSecrets(message, secrets);
    const safeJobId =
      jobId !== undefined ? redactSecrets(jobId, secrets) : undefined;
    options.onLog(
      safeJobId !== undefined
        ? {
            level,
            timestampMs: options.nowMs(),
            workerId: safeWorkerId,
            jobId: safeJobId,
            message: safeMessage,
          }
        : {
            level,
            timestampMs: options.nowMs(),
            workerId: safeWorkerId,
            message: safeMessage,
          },
    );
  };

  const pollOnce = (): Effect.Effect<WorkerPollOutcome> =>
    Effect.gen(function* () {
      const leased = yield* Effect.promise(() =>
        options.coordinator.leaseNext(options.worker, options.nowMs()),
      );
      if (!leased.ok) {
        emitLog("error", `Lease failed with ${leased.error.kind}`);
        return {
          status: "lease_error" as const,
          errorKind: leased.error.kind,
        };
      }
      const lease = leased.value;
      if (lease === undefined) {
        return { status: "idle" as const };
      }

      const job = lease.job;
      const inputRes = yield* Effect.promise(() =>
        options.coordinator.getAuthorizedJobInput(
          job.jobId,
          options.worker.workerId,
          lease.epoch,
          lease.fencingToken,
          options.nowMs(),
        ),
      );
      if (!inputRes.ok) {
        emitLog(
          "warn",
          `Input authorization rejected: ${inputRes.error.kind}`,
          job.jobId,
        );
        return {
          status: "rejected" as const,
          jobId: job.jobId,
          epoch: lease.epoch,
          fencingToken: lease.fencingToken,
          reason: inputRes.error.kind,
        };
      }

      const abortController = new AbortController();
      let lostLeaseReason: QueueCoordinatorError["kind"] | undefined;
      let deadlineExceeded = false;
      const stageStartedAtMs = options.nowMs();
      const clockDeadlineMs = stageStartedAtMs + stageTimeoutMs;
      const wallDeadlineMs = Date.now() + stageTimeoutMs;

      const isDeadlinePassed = (): boolean =>
        deadlineExceeded ||
        options.nowMs() > clockDeadlineMs ||
        Date.now() > wallDeadlineMs;

      const authorizeBeforeDispatch: DispatchAuthorizer = () =>
        Effect.gen(function* () {
          if (isDeadlinePassed()) {
            deadlineExceeded = true;
            abortController.abort();
            return yield* Effect.fail(
              new ProviderExecutionError({
                providerId: lease.boundProviderId,
                code: "timeout",
                message: `Stage deadline exceeded for ${lease.boundProviderId}`,
              }),
            );
          }
          const auth = yield* Effect.promise(() =>
            options.coordinator.assertLeaseAuthorized(
              job.jobId,
              options.worker.workerId,
              lease.epoch,
              lease.fencingToken,
              options.nowMs(),
            ),
          );
          if (!auth.ok) {
            lostLeaseReason = auth.error.kind;
            abortController.abort();
            return yield* Effect.fail(
              new ProviderExecutionError({
                providerId: lease.boundProviderId,
                code:
                  auth.error.kind === "policy-violation"
                    ? "policy-revoked"
                    : "aborted",
                message: `Dispatch blocked: ${auth.error.kind}`,
              }),
            );
          }
        });

      const deadlineTimer = setTimeout(() => {
        deadlineExceeded = true;
        abortController.abort();
      }, stageTimeoutMs);

      let heartbeatInFlight = false;
      const heartbeatTimer = setInterval(() => {
        if (heartbeatInFlight || abortController.signal.aborted) {
          return;
        }
        heartbeatInFlight = true;
        void options.coordinator
          .heartbeat(
            job.jobId,
            options.worker.workerId,
            lease.epoch,
            lease.fencingToken,
            options.nowMs(),
          )
          .then((hb) => {
            if (!hb.ok) {
              lostLeaseReason = hb.error.kind;
              abortController.abort();
            }
          })
          .finally(() => {
            heartbeatInFlight = false;
          });
      }, heartbeatIntervalMs);

      const stageEffect = executeScopedStage(
        lease,
        inputRes.value,
        options.worker,
        options.coordinator,
        options.registry,
        options.nowMs,
        abortController.signal,
        stageTimeoutMs,
        authorizeBeforeDispatch,
      );

      const executed = yield* Effect.result(
        Effect.raceFirst(
          stageEffect,
          waitForAbortSignal(
            abortController.signal,
            lease.boundProviderId,
            isDeadlinePassed,
          ),
        ),
      ).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            clearInterval(heartbeatTimer);
            clearTimeout(deadlineTimer);
          }),
        ),
      );

      if (executed._tag === "Failure") {
        const timedOut = isDeadlinePassed();
        if (timedOut) {
          deadlineExceeded = true;
        }
        const classified = classifyStageError(executed.failure);
        if (
          !timedOut &&
          (lostLeaseReason !== undefined || classified.isPolicyOrLeaseLoss)
        ) {
          const reason =
            lostLeaseReason ?? classified.leaseReason ?? "stale-token";
          emitLog("warn", `Execution stopped: ${reason}`, job.jobId);
          return {
            status: "rejected" as const,
            jobId: job.jobId,
            epoch: lease.epoch,
            fencingToken: lease.fencingToken,
            reason,
          };
        }

        const failureCode = timedOut
          ? ("stage-failed:timeout" as const)
          : toAllowlistedFailureCode(classified.code);
        emitLog("error", `Job failed with ${failureCode}`, job.jobId);
        const failRes = yield* Effect.promise(() =>
          options.coordinator.fail(
            job.jobId,
            options.worker.workerId,
            lease.epoch,
            lease.fencingToken,
            failureCode,
            options.nowMs(),
          ),
        );
        return {
          status: "operational_failure" as const,
          jobId: job.jobId,
          epoch: lease.epoch,
          fencingToken: lease.fencingToken,
          code: timedOut ? "timeout" : classified.code,
          failTransitionOk: failRes.ok,
        };
      }

      if (abortController.signal.aborted || isDeadlinePassed()) {
        if (isDeadlinePassed()) {
          deadlineExceeded = true;
          abortController.abort();
          emitLog("error", "Job failed with stage-failed:timeout", job.jobId);
          const failRes = yield* Effect.promise(() =>
            options.coordinator.fail(
              job.jobId,
              options.worker.workerId,
              lease.epoch,
              lease.fencingToken,
              "stage-failed:timeout",
              options.nowMs(),
            ),
          );
          return {
            status: "operational_failure" as const,
            jobId: job.jobId,
            epoch: lease.epoch,
            fencingToken: lease.fencingToken,
            code: "timeout",
            failTransitionOk: failRes.ok,
          };
        }
        const reason = lostLeaseReason ?? "stale-token";
        emitLog("warn", `Commit skipped after abort: ${reason}`, job.jobId);
        return {
          status: "rejected" as const,
          jobId: job.jobId,
          epoch: lease.epoch,
          fencingToken: lease.fencingToken,
          reason,
        };
      }

      const artifact = executed.success;
      const commitPayload =
        artifact.stage === "Minutes"
          ? {
              providerId: artifact.providerId,
              artefactLocality: artifact.effectiveLocality,
              artefactRevision: artifact.artefact.revision,
            }
          : {
              providerId: artifact.providerId,
              artefactLocality: artifact.effectiveLocality,
            };

      const committed = yield* Effect.promise(() =>
        options.coordinator.commit(
          job.jobId,
          options.worker.workerId,
          lease.epoch,
          lease.fencingToken,
          commitPayload,
          artifact,
          options.nowMs(),
        ),
      );

      if (!committed.ok) {
        emitLog("warn", `Commit rejected: ${committed.error.kind}`, job.jobId);
        return {
          status: "rejected" as const,
          jobId: job.jobId,
          epoch: lease.epoch,
          fencingToken: lease.fencingToken,
          reason: committed.error.kind,
        };
      }

      emitLog(
        "info",
        `Committed rev ${committed.value.artefactRevision} epoch ${lease.epoch} token ${lease.fencingToken}`,
        job.jobId,
      );
      return {
        status: "committed" as const,
        jobId: job.jobId,
        epoch: lease.epoch,
        fencingToken: lease.fencingToken,
        artefactRevision: committed.value.artefactRevision,
      };
    });

  return {
    pollOnce,
    runBounded(
      maxIterations: number,
    ): Effect.Effect<readonly WorkerPollOutcome[], RunnerConfigError> {
      if (!Number.isSafeInteger(maxIterations) || maxIterations <= 0) {
        return Effect.fail(
          new RunnerConfigError({
            reason: "maxIterations must be a positive safe integer",
          }),
        );
      }
      return Effect.gen(function* () {
        const outcomes: WorkerPollOutcome[] = [];
        let consecutiveErrors = 0;

        for (let step = 0; step < maxIterations; step++) {
          const outcome = yield* pollOnce();
          outcomes.push(outcome);
          if (
            outcome.status === "operational_failure" ||
            outcome.status === "lease_error"
          ) {
            consecutiveErrors += 1;
            if (consecutiveErrors >= maxConsecutiveErrors) {
              break;
            }
            if (step + 1 < maxIterations) {
              const backoffMs = Math.min(
                maxBackoffMs,
                baseBackoffMs * 2 ** (consecutiveErrors - 1),
              );
              yield* Effect.promise(() => sleep(backoffMs));
            }
          } else {
            consecutiveErrors = 0;
          }
        }
        return outcomes;
      });
    },
  };
}
