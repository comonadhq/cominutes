import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  formatMomentsForMinutesContext,
  authoritativeProviderLocality,
  blobRelativePath,
  err,
  evaluateCloudWorkerEligibility,
  getQueueJob,
  ok,
  parseWorkerId,
  stageInferenceClass,
  type BlobStore,
  type JobStage,
  type MinutesArtefact,
  type QueueJob,
  type RecordingPolicy,
  type Result,
  type SqliteQueueCoordinator,
  type SttTrackInput,
  type TranscriptSegment,
  type VaultRepository,
  type WorkerRegistration,
} from "@cominutes/core";
import {
  SecretResolutionError,
  createDefaultHttpFetcher,
  createDefaultProviderRegistry,
  createPullWorkerRunner,
  type CommandRequest,
  type CommandResponse,
  type CommandRunner,
  type HttpFetcher,
  type ProviderDescriptor,
  type ProviderRegistry,
  type PullWorkerRunner,
  type SecretKeyRef,
  type SecretResolver,
  type WorkerPollOutcome,
} from "@cominutes/worker";
import { Effect } from "effect";
import {
  parseCloudProviderId,
  type DesktopCredentialStore,
} from "./credentials/index";
import type {
  DesktopMetadataStore,
  DesktopProviderRouting,
  TranscriptionQueueStatus,
} from "./db/desktop-store";

export type DesktopProviderInfo = ProviderDescriptor & {
  readonly credentialConfigured: boolean | null;
  readonly retentionNote: string;
};

export type DesktopQueueJobSummary = {
  readonly jobId: string;
  readonly recordingId: string;
  readonly stage: JobStage;
  readonly status: "Queued" | "Leased" | "Done" | "Failed";
  readonly preferredProviderId: string | undefined;
  readonly enqueuedAtMs: number;
  readonly failedReason: string | undefined;
};

export type DesktopQueueStatus = {
  readonly hubEpoch: number;
  readonly pendingCount: number;
  readonly leasedCount: number;
  readonly doneCount: number;
  readonly failedCount: number;
  readonly totalCount: number;
  readonly jobs: readonly DesktopQueueJobSummary[];
};

export type GenerateMinutesRequest = {
  readonly recordingId: string;
  readonly audioProviderId?: string;
  readonly textProviderId?: string;
  readonly modelId?: string;
  readonly transcribeFirst?: boolean;
};

export type GenerateMinutesOutcome = {
  readonly recordingId: string;
  readonly transcribedSegmentsCount: number;
  readonly artefact: MinutesArtefact;
  readonly history: readonly MinutesArtefact[];
};

export type DesktopWorkerEngineError =
  | { readonly kind: "not-found"; readonly recordingId: string }
  | {
      readonly kind: "invalid-input";
      readonly field: string;
      readonly message: string;
    }
  | {
      readonly kind: "policy-denied";
      readonly stage: JobStage;
      readonly providerId: string;
      readonly reason: string;
    }
  | {
      readonly kind: "no-transcript";
      readonly recordingId: string;
      readonly message: string;
    }
  | {
      readonly kind: "provider-error";
      readonly stage: JobStage;
      readonly code: string;
      readonly message: string;
    }
  | { readonly kind: "storage-error"; readonly message: string };

export type DesktopWorkerEngine = {
  readonly listProviders: () => Promise<
    Result<readonly DesktopProviderInfo[], DesktopWorkerEngineError>
  >;
  readonly getQueueStatus: () => Promise<
    Result<DesktopQueueStatus, DesktopWorkerEngineError>
  >;
  readonly getMinutesHistory: (
    recordingId: string,
  ) => Promise<Result<readonly MinutesArtefact[], DesktopWorkerEngineError>>;
  readonly generateMinutes: (
    request: GenerateMinutesRequest,
  ) => Promise<Result<GenerateMinutesOutcome, DesktopWorkerEngineError>>;
};

export type DesktopWorkerEngineDeps = {
  readonly vault: VaultRepository;
  readonly blobStore: BlobStore;
  readonly metadata: DesktopMetadataStore;
  readonly queue: SqliteQueueCoordinator;
  readonly credentials: DesktopCredentialStore;
  readonly vaultRootDir: string;
  readonly tempRootDir: string;
  readonly platform: "darwin" | "win32" | "linux";
  readonly nowMs?: () => number;
  readonly commandRunner?: CommandRunner;
  readonly httpFetcher?: HttpFetcher;
  readonly createRegistry?: (
    routing: DesktopProviderRouting,
    secretResolver: SecretResolver,
  ) => ProviderRegistry;
};

const RETENTION_NOTES: Readonly<Record<string, string>> = {
  "local:whisper-cpp":
    "Runs offline via whisper.cpp; audio never leaves your device.",
  "local:whisperkit":
    "Runs offline on Apple Silicon via Core ML; zero external retention.",
  "local:sherpa-onnx":
    "Runs offline via ONNX Runtime; supports local diarization and embeddings.",
  "local:ollama":
    "Runs locally on loopback; transcript text never leaves your device.",
  "local:mlx":
    "Runs locally on Apple Silicon MLX; zero external data retention.",
  "local:llama-cpp":
    "Runs locally via llama.cpp loopback server; zero external retention.",
  "cloud:openai":
    "Opt-in cloud API; requires CloudAllowed text policy and safeStorage key.",
  "cloud:anthropic":
    "Opt-in cloud API; requires CloudAllowed text policy and safeStorage key.",
  "cloud:xai":
    "Opt-in cloud API; requires CloudAllowed text policy and safeStorage key.",
  "cloud:google":
    "Opt-in cloud API; requires CloudAllowed text policy and safeStorage key.",
  "cloud:openrouter":
    "Opt-in routed cloud API; requires CloudAllowed text policy and safeStorage key.",
  "cloud:vercel-ai-gateway":
    "Opt-in cloud gateway; requires CloudAllowed text policy and safeStorage key.",
  "cloud:openai-compatible":
    "Opt-in custom remote endpoint; requires CloudAllowed text policy.",
  "cloud:openai-stt":
    "Opt-in cloud speech API; requires CloudAllowed audio policy and safeStorage key.",
  "cloud:deepgram":
    "Opt-in cloud speech API; requires CloudAllowed audio policy and safeStorage key.",
  "cloud:groq":
    "Opt-in cloud speech API; requires CloudAllowed audio policy and safeStorage key.",
};

export function createNodeCommandRunner(
  defaultTimeoutMs = 120_000,
): CommandRunner {
  return (request: CommandRequest): Promise<CommandResponse> =>
    new Promise<CommandResponse>((resolve, reject) => {
      if (request.signal?.aborted === true) {
        reject(new Error("Command aborted"));
        return;
      }
      const child = spawn(request.executable, [...request.args], {
        shell: false,
        stdio: ["pipe", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      let settled = false;

      const cleanup = (): void => {
        clearTimeout(timer);
        request.signal?.removeEventListener("abort", onAbort);
      };

      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        child.kill("SIGKILL");
        reject(new Error("Command aborted"));
      };

      const timeoutMs = Math.max(100, request.timeoutMs ?? defaultTimeoutMs);
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        child.kill("SIGKILL");
        reject(new Error("Command timed out"));
      }, timeoutMs);

      request.signal?.addEventListener("abort", onAbort, { once: true });

      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      child.on("error", (cause) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(cause);
      });
      child.on("close", (code) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve({ exitCode: code ?? -1, stdout, stderr });
      });

      if (request.stdin !== undefined) {
        child.stdin.end(request.stdin);
      } else {
        child.stdin.end();
      }
    });
}

export function createDesktopSecretResolver(
  credentials: DesktopCredentialStore,
): SecretResolver {
  return {
    resolveSecret(
      ref: SecretKeyRef,
      signal?: AbortSignal,
    ): Effect.Effect<string, SecretResolutionError> {
      const isAborted = (): boolean => signal?.aborted === true;
      return Effect.gen(function* () {
        if (isAborted()) {
          return yield* Effect.fail(
            new SecretResolutionError({
              providerId: ref.providerId,
              reason: "aborted",
            }),
          );
        }
        const parsedId = parseCloudProviderId(ref.providerId);
        if (!parsedId.ok) {
          return yield* Effect.fail(
            new SecretResolutionError({
              providerId: ref.providerId,
              reason: "not-found",
            }),
          );
        }
        const res = yield* Effect.promise(() =>
          credentials.getCredential(parsedId.value),
        );
        if (isAborted()) {
          return yield* Effect.fail(
            new SecretResolutionError({
              providerId: ref.providerId,
              reason: "aborted",
            }),
          );
        }
        if (!res.ok) {
          const reason =
            res.error.kind === "encryption-unavailable"
              ? ("keychain-unavailable" as const)
              : ("not-found" as const);
          return yield* Effect.fail(
            new SecretResolutionError({
              providerId: ref.providerId,
              reason,
            }),
          );
        }
        if (res.value.trim().length === 0) {
          return yield* Effect.fail(
            new SecretResolutionError({
              providerId: ref.providerId,
              reason: "empty-secret",
            }),
          );
        }
        return res.value;
      });
    },
  };
}

function buildDesktopWorkerRegistration(
  registry: ProviderRegistry,
  platform: "darwin" | "win32" | "linux",
): Result<WorkerRegistration, DesktopWorkerEngineError> {
  const workerIdRes = parseWorkerId("desktop:owner-worker");
  if (!workerIdRes.ok) {
    return err({
      kind: "storage-error",
      message: "Failed to construct desktop WorkerId",
    });
  }
  const descriptors = registry.listDescriptors();
  const stageSet = new Set<JobStage>();
  const providers: Array<{
    readonly providerId: string;
    readonly locality: "local" | "cloud";
    readonly stages: readonly JobStage[];
  }> = [];

  for (const descriptor of descriptors) {
    for (const stage of descriptor.stages) {
      stageSet.add(stage);
    }
    providers.push({
      providerId: descriptor.id,
      locality: descriptor.locality,
      stages: descriptor.stages,
    });
  }

  return ok({
    workerId: workerIdRes.value,
    deviceId: "desktop-owner-device",
    deviceClass:
      platform === "darwin" ? "desktop_apple_silicon" : "desktop_cpu",
    locality: "local",
    isOwnerDevice: true,
    capabilities: {
      stages: [...stageSet],
      providers,
    },
    leaseTtlMs: 30_000,
  });
}

function checkProviderPolicyGate(
  stage: JobStage,
  providerId: string,
  policy: RecordingPolicy,
): Result<void, DesktopWorkerEngineError> {
  const locality = authoritativeProviderLocality(providerId);
  if (locality === undefined) {
    return err({
      kind: "provider-error",
      stage,
      code: "provider-not-found",
      message: `Unknown provider identifier ${providerId}`,
    });
  }
  const inferenceStage = stageInferenceClass(stage);
  if (
    locality === "cloud" &&
    !evaluateCloudWorkerEligibility(policy, inferenceStage)
  ) {
    return err({
      kind: "policy-denied",
      stage,
      providerId,
      reason: `Provider ${providerId} is blocked because ${inferenceStage} inference policy is LocalOnly`,
    });
  }
  return ok(undefined);
}

const MAX_CONSECUTIVE_NO_PROGRESS = 8;
const MAX_RECENT_JOB_OUTCOMES = 256;
const STALL_BACKOFF_BASE_MS = 20;
const STALL_BACKOFF_MAX_MS = 160;

type TargetJobPollResult =
  | {
      readonly status: "committed";
      readonly epoch: number;
      readonly fencingToken: number;
      readonly artefactRevision: number;
    }
  | {
      readonly status: "rejected";
      readonly reason: Extract<
        WorkerPollOutcome,
        { readonly status: "rejected" }
      >["reason"];
    }
  | { readonly status: "operational_failure"; readonly code: string }
  | { readonly status: "policy_denied"; readonly reason: string }
  | { readonly status: "stalled"; readonly message: string }
  | { readonly status: "lease_error"; readonly errorKind: string };

type TerminalJobStamp =
  | {
      readonly status: "Done";
      readonly epoch: number;
      readonly fencingToken: number;
      readonly artefactRevision: number;
      readonly enqueuedAtMs?: number;
      readonly completedAtMs?: number;
    }
  | {
      readonly status: "Failed";
      readonly epoch: number;
      readonly fencingToken: number;
      readonly enqueuedAtMs?: number;
      readonly failedAtMs?: number;
    };

type CachedJobOutcome = {
  readonly result: TargetJobPollResult;
  readonly stamp: TerminalJobStamp;
};

function inspectJobTerminalOutcome(
  job: QueueJob,
): CachedJobOutcome | undefined {
  switch (job.state.status) {
    case "Done":
      return {
        result: {
          status: "committed",
          epoch: job.state.epoch,
          fencingToken: job.state.fencingToken,
          artefactRevision: job.state.artefactRevision,
        },
        stamp: {
          status: "Done",
          epoch: job.state.epoch,
          fencingToken: job.state.fencingToken,
          artefactRevision: job.state.artefactRevision,
          enqueuedAtMs: job.enqueuedAtMs,
          completedAtMs: job.state.completedAtMs,
        },
      };
    case "Failed":
      return {
        result: { status: "operational_failure", code: job.state.reason },
        stamp: {
          status: "Failed",
          epoch: job.state.epoch,
          fencingToken: job.state.fencingToken,
          enqueuedAtMs: job.enqueuedAtMs,
          failedAtMs: job.state.failedAtMs,
        },
      };
    case "Queued":
    case "Leased":
      return undefined;
    default: {
      const exhaustive: never = job.state;
      return exhaustive;
    }
  }
}

function cachedOutcomeMatchesJob(
  cached: CachedJobOutcome,
  job: QueueJob,
): boolean {
  switch (job.state.status) {
    case "Done":
      return (
        cached.stamp.status === "Done" &&
        cached.stamp.epoch === job.state.epoch &&
        cached.stamp.fencingToken === job.state.fencingToken &&
        cached.stamp.artefactRevision === job.state.artefactRevision &&
        (cached.stamp.enqueuedAtMs === undefined ||
          cached.stamp.enqueuedAtMs === job.enqueuedAtMs) &&
        (cached.stamp.completedAtMs === undefined ||
          cached.stamp.completedAtMs === job.state.completedAtMs)
      );
    case "Failed":
      return (
        cached.stamp.status === "Failed" &&
        cached.stamp.epoch === job.state.epoch &&
        cached.stamp.fencingToken === job.state.fencingToken &&
        (cached.stamp.enqueuedAtMs === undefined ||
          cached.stamp.enqueuedAtMs === job.enqueuedAtMs) &&
        (cached.stamp.failedAtMs === undefined ||
          cached.stamp.failedAtMs === job.state.failedAtMs)
      );
    case "Queued":
    case "Leased":
      return false;
    default: {
      const exhaustive: never = job.state;
      return exhaustive;
    }
  }
}

function recordingPoliciesEqual(
  left: RecordingPolicy,
  right: RecordingPolicy,
): boolean {
  return (
    left.inference.audio === right.inference.audio &&
    left.inference.text === right.inference.text &&
    left.visibility === right.visibility
  );
}

function classifyIdleQueuedJob(job: QueueJob): TargetJobPollResult {
  if (job.preferredProviderId !== undefined) {
    const gate = checkProviderPolicyGate(
      job.stage,
      job.preferredProviderId,
      job.policy,
    );
    if (!gate.ok && gate.error.kind === "policy-denied") {
      return { status: "policy_denied", reason: gate.error.reason };
    }
  }
  return {
    status: "stalled",
    message: `Queue job ${job.jobId} could not be leased by the desktop worker`,
  };
}

function sleepDelayMs(ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

export function createDesktopWorkerEngine(
  deps: DesktopWorkerEngineDeps,
): DesktopWorkerEngine {
  const nowMs = deps.nowMs ?? (() => Date.now());
  const commandRunner = deps.commandRunner ?? createNodeCommandRunner();
  const httpFetcher = deps.httpFetcher ?? createDefaultHttpFetcher();
  const secretResolver = createDesktopSecretResolver(deps.credentials);
  const jobWaiters = new Map<
    string,
    Array<(result: TargetJobPollResult) => void>
  >();
  const recentJobOutcomes = new Map<string, CachedJobOutcome>();
  const transcribeIngestInFlight = new Map<
    string,
    Promise<Result<number, DesktopWorkerEngineError>>
  >();
  let activeDrainPromise: Promise<void> | undefined;
  let drainRequestedAgain = false;

  function buildRegistry(routing: DesktopProviderRouting): ProviderRegistry {
    if (deps.createRegistry !== undefined) {
      return deps.createRegistry(routing, secretResolver);
    }
    return createDefaultProviderRegistry({
      commandRunner,
      httpFetcher,
      secretResolver,
      ollamaEndpoint: routing.ollamaEndpoint,
      mlxEndpoint: routing.mlxEndpoint,
      llamaCppEndpoint: routing.llamaCppEndpoint,
      openAiCompatibleBaseUrl: routing.openAiCompatibleBaseUrl,
    });
  }

  function resolveWaitersOnly(
    jobId: string,
    result: TargetJobPollResult,
  ): void {
    const waiters = jobWaiters.get(jobId);
    if (waiters === undefined) return;
    jobWaiters.delete(jobId);
    for (const resolve of waiters) {
      resolve(result);
    }
  }

  function cacheTerminalJobOutcome(
    jobId: string,
    outcome: CachedJobOutcome,
  ): void {
    if (
      !recentJobOutcomes.has(jobId) &&
      recentJobOutcomes.size >= MAX_RECENT_JOB_OUTCOMES
    ) {
      const oldest = recentJobOutcomes.keys().next().value;
      if (oldest !== undefined) {
        recentJobOutcomes.delete(oldest);
      }
    }
    recentJobOutcomes.set(jobId, outcome);
  }

  function recordTerminalJobOutcome(
    jobId: string,
    outcome: CachedJobOutcome,
  ): void {
    cacheTerminalJobOutcome(jobId, outcome);
    resolveWaitersOnly(jobId, outcome.result);
  }

  function resolveTerminalFromAuthoritativeJob(
    jobId: string,
    job: QueueJob | undefined,
  ): TargetJobPollResult | undefined {
    if (
      job === undefined ||
      job.state.status === "Queued" ||
      job.state.status === "Leased"
    ) {
      recentJobOutcomes.delete(jobId);
      return undefined;
    }
    const cached = recentJobOutcomes.get(jobId);
    if (cached !== undefined) {
      if (cachedOutcomeMatchesJob(cached, job)) {
        return cached.result;
      }
      recentJobOutcomes.delete(jobId);
    }
    const authoritative = inspectJobTerminalOutcome(job);
    if (authoritative !== undefined) {
      cacheTerminalJobOutcome(jobId, authoritative);
      return authoritative.result;
    }
    return undefined;
  }

  function resolveAllWaiters(result: TargetJobPollResult): void {
    for (const jobId of jobWaiters.keys()) {
      resolveWaitersOnly(jobId, result);
    }
  }

  async function resolveSettledWaitersFromQueue(): Promise<void> {
    if (jobWaiters.size === 0) return;
    const stateRes = await deps.queue.getState();
    if (!stateRes.ok) return;
    for (const jobId of jobWaiters.keys()) {
      const job = stateRes.value.jobs[jobId];
      const terminal = resolveTerminalFromAuthoritativeJob(jobId, job);
      if (terminal !== undefined) {
        resolveWaitersOnly(jobId, terminal);
      }
    }
  }

  async function runDrainLoop(): Promise<void> {
    try {
      let consecutiveNoProgress = 0;
      let cachedRoutingKey = "";
      let runner: PullWorkerRunner | undefined;

      while (jobWaiters.size > 0 || drainRequestedAgain) {
        drainRequestedAgain = false;
        await resolveSettledWaitersFromQueue();
        if (jobWaiters.size === 0) break;

        const routingRes = await deps.metadata.getProviderRouting();
        if (!routingRes.ok) {
          resolveAllWaiters({
            status: "lease_error",
            errorKind: "sql-error",
          });
          break;
        }
        const routingKey = JSON.stringify(routingRes.value);
        if (runner === undefined || routingKey !== cachedRoutingKey) {
          const registry = buildRegistry(routingRes.value);
          const workerRes = buildDesktopWorkerRegistration(
            registry,
            deps.platform,
          );
          if (!workerRes.ok) {
            resolveAllWaiters({
              status: "stalled",
              message:
                "message" in workerRes.error
                  ? workerRes.error.message
                  : workerRes.error.kind,
            });
            break;
          }
          runner = createPullWorkerRunner({
            worker: workerRes.value,
            coordinator: deps.queue,
            registry,
            nowMs,
          });
          cachedRoutingKey = routingKey;
        }

        const outcome = await Effect.runPromise(runner.pollOnce());
        switch (outcome.status) {
          case "committed":
            consecutiveNoProgress = 0;
            recordTerminalJobOutcome(outcome.jobId, {
              result: {
                status: "committed",
                epoch: outcome.epoch,
                fencingToken: outcome.fencingToken,
                artefactRevision: outcome.artefactRevision,
              },
              stamp: {
                status: "Done",
                epoch: outcome.epoch,
                fencingToken: outcome.fencingToken,
                artefactRevision: outcome.artefactRevision,
              },
            });
            break;
          case "operational_failure": {
            consecutiveNoProgress = outcome.failTransitionOk
              ? 0
              : consecutiveNoProgress + 1;
            const failureResult: TargetJobPollResult = {
              status: "operational_failure",
              code: outcome.code,
            };
            if (outcome.failTransitionOk) {
              recordTerminalJobOutcome(outcome.jobId, {
                result: failureResult,
                stamp: {
                  status: "Failed",
                  epoch: outcome.epoch,
                  fencingToken: outcome.fencingToken,
                },
              });
            } else {
              recentJobOutcomes.delete(outcome.jobId);
              resolveWaitersOnly(outcome.jobId, failureResult);
            }
            break;
          }
          case "rejected": {
            recentJobOutcomes.delete(outcome.jobId);
            resolveWaitersOnly(outcome.jobId, {
              status: "rejected",
              reason: outcome.reason,
            });
            const afterReject = await deps.queue.getState();
            const rejectedJob = afterReject.ok
              ? afterReject.value.jobs[outcome.jobId]
              : undefined;
            if (
              rejectedJob === undefined ||
              inspectJobTerminalOutcome(rejectedJob) !== undefined
            ) {
              consecutiveNoProgress = 0;
            } else {
              consecutiveNoProgress += 1;
            }
            break;
          }
          case "lease_error":
            consecutiveNoProgress += 1;
            if (consecutiveNoProgress >= MAX_CONSECUTIVE_NO_PROGRESS) {
              resolveAllWaiters({
                status: "lease_error",
                errorKind: outcome.errorKind,
              });
              return;
            }
            await sleepDelayMs(
              Math.min(
                STALL_BACKOFF_MAX_MS,
                STALL_BACKOFF_BASE_MS * 2 ** (consecutiveNoProgress - 1),
              ),
            );
            break;
          case "idle": {
            const stateRes = await deps.queue.getState();
            if (!stateRes.ok) {
              consecutiveNoProgress += 1;
              if (consecutiveNoProgress >= MAX_CONSECUTIVE_NO_PROGRESS) {
                resolveAllWaiters({
                  status: "lease_error",
                  errorKind: stateRes.error.kind,
                });
                return;
              }
              await sleepDelayMs(
                Math.min(
                  STALL_BACKOFF_MAX_MS,
                  STALL_BACKOFF_BASE_MS * 2 ** (consecutiveNoProgress - 1),
                ),
              );
              break;
            }
            for (const jobId of jobWaiters.keys()) {
              const job = stateRes.value.jobs[jobId];
              if (job === undefined) {
                recentJobOutcomes.delete(jobId);
                resolveWaitersOnly(jobId, {
                  status: "stalled",
                  message: `Queue job ${jobId} is no longer present in the queue`,
                });
                continue;
              }
              const terminal = resolveTerminalFromAuthoritativeJob(jobId, job);
              if (terminal !== undefined) {
                resolveWaitersOnly(jobId, terminal);
                continue;
              }
              if (job.state.status === "Queued" && !drainRequestedAgain) {
                resolveWaitersOnly(jobId, classifyIdleQueuedJob(job));
              }
            }
            if (jobWaiters.size === 0) return;
            if (drainRequestedAgain) break;
            consecutiveNoProgress += 1;
            if (consecutiveNoProgress >= MAX_CONSECUTIVE_NO_PROGRESS) {
              for (const jobId of jobWaiters.keys()) {
                resolveWaitersOnly(jobId, {
                  status: "stalled",
                  message: `Queue job ${jobId} made no forward progress after ${MAX_CONSECUTIVE_NO_PROGRESS} consecutive stalls`,
                });
              }
              return;
            }
            await sleepDelayMs(
              Math.min(
                STALL_BACKOFF_MAX_MS,
                STALL_BACKOFF_BASE_MS * 2 ** (consecutiveNoProgress - 1),
              ),
            );
            break;
          }
          default: {
            const exhaustive: never = outcome;
            return exhaustive;
          }
        }

        if (consecutiveNoProgress >= MAX_CONSECUTIVE_NO_PROGRESS) {
          resolveAllWaiters({
            status: "stalled",
            message: `Worker queue stalled for ${MAX_CONSECUTIVE_NO_PROGRESS} consecutive polls without forward progress`,
          });
          break;
        }
      }
    } catch (cause) {
      resolveAllWaiters({
        status: "stalled",
        message: `Worker drain loop error: ${cause instanceof Error ? cause.message : String(cause)}`,
      });
    } finally {
      activeDrainPromise = undefined;
      if (jobWaiters.size > 0 || drainRequestedAgain) {
        ensureDrainLoop();
      }
    }
  }

  function ensureDrainLoop(): void {
    if (activeDrainPromise !== undefined) {
      drainRequestedAgain = true;
      return;
    }
    activeDrainPromise = runDrainLoop();
  }

  async function waitForJob(targetJobId: string): Promise<TargetJobPollResult> {
    const stateRes = await deps.queue.getState();
    if (!stateRes.ok) {
      return { status: "lease_error", errorKind: stateRes.error.kind };
    }
    const existing = stateRes.value.jobs[targetJobId];
    const terminal = resolveTerminalFromAuthoritativeJob(targetJobId, existing);
    if (terminal !== undefined) {
      return terminal;
    }
    return new Promise<TargetJobPollResult>((resolve) => {
      const waiters = jobWaiters.get(targetJobId);
      if (waiters !== undefined) {
        waiters.push(resolve);
      } else {
        jobWaiters.set(targetJobId, [resolve]);
      }
      ensureDrainLoop();
    });
  }

  async function resolveReconciledTranscriptionStatus(
    jobId: string | undefined,
  ): Promise<TranscriptionQueueStatus> {
    if (jobId === undefined) return "failed";
    try {
      const stateRes = await deps.queue.getState();
      if (!stateRes.ok) return "failed";
      const job = getQueueJob(stateRes.value, jobId);
      if (job === undefined) return "failed";
      switch (job.state.status) {
        case "Queued":
          return "queued";
        case "Leased":
          return "running";
        case "Done":
        case "Failed":
          return "failed";
        default: {
          const exhaustive: never = job.state;
          return exhaustive;
        }
      }
    } catch {
      return "failed";
    }
  }

  async function reconcileTranscriptionStatus(
    recordingId: string,
    jobId: string | undefined,
  ): Promise<
    Result<
      TranscriptionQueueStatus,
      { readonly kind: "storage-error"; readonly message: string }
    >
  > {
    const nextStatus = await resolveReconciledTranscriptionStatus(jobId);
    try {
      const marked = await deps.metadata.markTranscriptionStatus(
        recordingId,
        nextStatus,
      );
      if (!marked.ok) {
        return err({
          kind: "storage-error",
          message: `failed to mark transcription ${nextStatus}: ${marked.error.message}`,
        });
      }
      return ok(nextStatus);
    } catch (statusThrown) {
      const statusMsg =
        statusThrown instanceof Error
          ? statusThrown.message
          : String(statusThrown);
      return err({
        kind: "storage-error",
        message: `failed to mark transcription ${nextStatus}: ${statusMsg}`,
      });
    }
  }

  function ingestCommittedTranscribeJob(
    sttJobId: string,
    recordingId: string,
    commitKey: string,
  ): Promise<Result<number, DesktopWorkerEngineError>> {
    const existing = transcribeIngestInFlight.get(commitKey);
    if (existing !== undefined) return existing;

    const promise = (async (): Promise<
      Result<number, DesktopWorkerEngineError>
    > => {
      const artifactRes = await deps.queue.getArtifact(sttJobId);
      if (
        !artifactRes.ok ||
        artifactRes.value === undefined ||
        artifactRes.value.kind !== "transcribe"
      ) {
        return err({
          kind: "storage-error",
          message: "Transcribe job committed without transcript output",
        });
      }
      const wordEntries = artifactRes.value.output.segments.flatMap((seg) =>
        seg.words !== undefined && seg.words.length > 0
          ? [{ segmentId: seg.segmentId, words: seg.words }]
          : [],
      );
      const replaced = await deps.metadata.replaceRecordingTranscript(
        recordingId,
        artifactRes.value.output.segments.map((seg) => ({
          segmentId: seg.segmentId,
          trackRole: seg.trackRole,
          ...(seg.speakerLabel !== undefined
            ? { speakerLabel: seg.speakerLabel }
            : {}),
          startMs: seg.startMs,
          endMs: seg.endMs,
          text: seg.text,
        })),
        wordEntries,
      );
      if (!replaced.ok) {
        return err({
          kind: "storage-error",
          message: `Failed to replace recording transcript: ${replaced.error.message}`,
        });
      }
      const markedCompleted = await deps.metadata.markTranscriptionStatus(
        recordingId,
        "completed",
      );
      if (!markedCompleted.ok) {
        return err({
          kind: "storage-error",
          message: `Failed to mark transcription completed: ${markedCompleted.error.message}`,
        });
      }
      return ok(artifactRes.value.output.segments.length);
    })();

    const cleanup = (): void => {
      if (transcribeIngestInFlight.get(commitKey) === promise) {
        transcribeIngestInFlight.delete(commitKey);
      }
    };
    transcribeIngestInFlight.set(commitKey, promise);
    void promise.then(cleanup, cleanup);
    return promise;
  }

  return {
    async listProviders(): Promise<
      Result<readonly DesktopProviderInfo[], DesktopWorkerEngineError>
    > {
      const routingRes = await deps.metadata.getProviderRouting();
      if (!routingRes.ok) {
        return err({
          kind: "storage-error",
          message: routingRes.error.message,
        });
      }
      const credRes = await deps.credentials.listStatuses();
      if (!credRes.ok) {
        return err({
          kind: "storage-error",
          message: `Failed to read credential statuses: ${credRes.error.kind}`,
        });
      }
      const configuredMap = new Map<string, boolean>();
      for (const item of credRes.value) {
        configuredMap.set(item.providerId, item.configured);
      }

      const registry = buildRegistry(routingRes.value);
      const descriptors = registry.listDescriptors();
      return ok(
        descriptors.map((descriptor) => ({
          ...descriptor,
          credentialConfigured:
            descriptor.locality === "cloud"
              ? (configuredMap.get(descriptor.id) ?? false)
              : null,
          retentionNote:
            RETENTION_NOTES[descriptor.id] ??
            (descriptor.locality === "local"
              ? "Runs locally on owner devices."
              : "Opt-in cloud provider; requires CloudAllowed policy."),
        })),
      );
    },

    async getQueueStatus(): Promise<
      Result<DesktopQueueStatus, DesktopWorkerEngineError>
    > {
      const stateRes = await deps.queue.getState();
      if (!stateRes.ok) {
        return err({
          kind: "storage-error",
          message: `Failed to read queue state: ${stateRes.error.kind}`,
        });
      }
      let pendingCount = 0;
      let leasedCount = 0;
      let doneCount = 0;
      let failedCount = 0;
      const jobs: DesktopQueueJobSummary[] = [];

      for (const jobId of stateRes.value.jobOrder) {
        const job = stateRes.value.jobs[jobId];
        if (job === undefined) continue;
        switch (job.state.status) {
          case "Queued":
            pendingCount += 1;
            break;
          case "Leased":
            leasedCount += 1;
            break;
          case "Done":
            doneCount += 1;
            break;
          case "Failed":
            failedCount += 1;
            break;
          default: {
            const exhaustive: never = job.state;
            return exhaustive;
          }
        }
        jobs.push({
          jobId: job.jobId,
          recordingId: job.recordingId,
          stage: job.stage,
          status: job.state.status,
          preferredProviderId: job.preferredProviderId,
          enqueuedAtMs: job.enqueuedAtMs,
          failedReason:
            job.state.status === "Failed" ? job.state.reason : undefined,
        });
      }

      return ok({
        hubEpoch: stateRes.value.hubEpoch,
        pendingCount,
        leasedCount,
        doneCount,
        failedCount,
        totalCount: jobs.length,
        jobs,
      });
    },

    async getMinutesHistory(
      recordingId: string,
    ): Promise<Result<readonly MinutesArtefact[], DesktopWorkerEngineError>> {
      const historyRes = await deps.queue.getMinutesHistory(recordingId);
      if (!historyRes.ok) {
        return err({
          kind: "storage-error",
          message: `Failed to read Minutes history: ${historyRes.error.kind}`,
        });
      }
      return ok(historyRes.value);
    },

    async generateMinutes(
      request: GenerateMinutesRequest,
    ): Promise<Result<GenerateMinutesOutcome, DesktopWorkerEngineError>> {
      const recordingRes = await deps.vault.getRecording(request.recordingId);
      if (!recordingRes.ok) {
        if (recordingRes.error.kind === "not-found") {
          return err({ kind: "not-found", recordingId: request.recordingId });
        }
        return err({
          kind: "storage-error",
          message: `Failed to load recording: ${recordingRes.error.kind}`,
        });
      }
      const recording = recordingRes.value;

      const routingRes = await deps.metadata.getProviderRouting();
      if (!routingRes.ok) {
        return err({
          kind: "storage-error",
          message: routingRes.error.message,
        });
      }
      const routing = routingRes.value;
      const audioProviderId =
        request.audioProviderId ?? routing.audioProviderId;
      const textProviderId = request.textProviderId ?? routing.textProviderId;

      const registry = buildRegistry(routing);
      const descriptorsById = new Map(
        registry.listDescriptors().map((desc) => [desc.id, desc]),
      );
      if (request.audioProviderId !== undefined) {
        const audioDesc = descriptorsById.get(request.audioProviderId);
        if (
          audioDesc === undefined ||
          !audioDesc.stages.includes("Transcribe") ||
          registry.getSttProvider(request.audioProviderId) === undefined
        ) {
          return err({
            kind: "invalid-input",
            field: "audioProviderId",
            message: `Provider ${request.audioProviderId} is not a registered Transcribe provider`,
          });
        }
      }
      const textDesc = descriptorsById.get(textProviderId);
      if (
        textDesc === undefined ||
        !textDesc.stages.includes("Minutes") ||
        registry.getLlmProvider(textProviderId) === undefined
      ) {
        return err({
          kind: "invalid-input",
          field: "textProviderId",
          message: `Provider ${textProviderId} is not a registered Minutes provider`,
        });
      }

      const existingSegmentsRes = await deps.vault.listTranscriptSegments(
        request.recordingId,
      );
      if (!existingSegmentsRes.ok) {
        return err({
          kind: "storage-error",
          message: `Failed to read transcript segments: ${existingSegmentsRes.error.kind}`,
        });
      }

      let currentSegments = existingSegmentsRes.value;
      let transcribedSegmentsCount = 0;

      if (
        recording.tracks.length > 0 &&
        (currentSegments.length === 0 || request.transcribeFirst === true)
      ) {
        const audioPolicyCheck = checkProviderPolicyGate(
          "Transcribe",
          audioProviderId,
          recording.policy,
        );
        if (!audioPolicyCheck.ok) return audioPolicyCheck;

        const sttProvider = registry.getSttProvider(audioProviderId);
        if (sttProvider === undefined) {
          return err({
            kind: "provider-error",
            stage: "Transcribe",
            code: "provider-not-found",
            message: `Speech provider ${audioProviderId} is not registered`,
          });
        }

        const queueBeforeStt = await deps.queue.getState();
        if (!queueBeforeStt.ok) {
          return err({
            kind: "storage-error",
            message: `Failed to read queue state: ${queueBeforeStt.error.kind}`,
          });
        }
        const configuredAudioModel =
          routing.audioModelId.trim().length > 0
            ? routing.audioModelId.trim()
            : sttProvider.defaultModel;
        const queuePolicyRecord =
          queueBeforeStt.value.recordingPolicies[request.recordingId];
        const queuePolicyVersionMatches =
          queuePolicyRecord === undefined ||
          queuePolicyRecord.policyVersion === recording.policyVersion;
        let sttJobId: string | undefined;
        for (const existingJobId of queueBeforeStt.value.jobOrder) {
          const candidate = queueBeforeStt.value.jobs[existingJobId];
          if (
            candidate === undefined ||
            candidate.stage !== "Transcribe" ||
            candidate.recordingId !== request.recordingId ||
            candidate.preferredProviderId !== audioProviderId ||
            (candidate.state.status !== "Queued" &&
              candidate.state.status !== "Leased") ||
            !queuePolicyVersionMatches ||
            !recordingPoliciesEqual(candidate.policy, recording.policy)
          ) {
            continue;
          }
          const candidateModelRes = await deps.queue.getJobInputModelId(
            candidate.jobId,
          );
          if (!candidateModelRes.ok) {
            if (candidateModelRes.error.kind === "job-not-found") {
              continue;
            }
            return err({
              kind: "storage-error",
              message: `Failed to inspect Transcribe job model: ${candidateModelRes.error.kind}`,
            });
          }
          const candidateAudioModel =
            candidateModelRes.value !== undefined &&
            candidateModelRes.value.trim().length > 0
              ? candidateModelRes.value.trim()
              : sttProvider.defaultModel;
          if (candidateAudioModel === configuredAudioModel) {
            sttJobId = candidate.jobId;
            recentJobOutcomes.delete(sttJobId);
            break;
          }
        }

        const tempJobDir =
          sttJobId === undefined
            ? join(deps.tempRootDir, `stt-${randomUUID()}`)
            : undefined;
        let markedRunning = false;
        let transcriptionSettled = false;

        try {
          if (sttJobId === undefined && tempJobDir !== undefined) {
            const stageTracks: SttTrackInput[] = [];
            await mkdir(tempJobDir, { recursive: true, mode: 0o700 });
            for (const track of recording.tracks) {
              const bytesRes = await deps.blobStore.getVerifiedBlob(
                track.blobId,
              );
              if (!bytesRes.ok) {
                return err({
                  kind: "storage-error",
                  message: `Failed to read verified audio blob ${track.blobId}: ${bytesRes.error.kind}`,
                });
              }
              const audioPath = join(
                deps.vaultRootDir,
                blobRelativePath(track.blobId),
              );
              const fallbackPath = join(tempJobDir, `${track.trackRole}.ogg`);
              await writeFile(fallbackPath, bytesRes.value, { mode: 0o600 });
              stageTracks.push({
                trackRole: track.trackRole,
                audioPath:
                  deps.vaultRootDir.length > 0 ? audioPath : fallbackPath,
                audioBytes: bytesRes.value,
                mimeType: "audio/ogg",
              });
            }

            const createdJobId = `job:transcribe:${request.recordingId}:${nowMs()}:${randomUUID().slice(0, 8)}`;
            const enqueued = await deps.queue.enqueue(
              {
                jobId: createdJobId,
                recordingId: request.recordingId,
                stage: "Transcribe",
                policy: recording.policy,
                policyVersion: recording.policyVersion,
                routing: { kind: "AnyEligible" },
                preferredProviderId: audioProviderId,
                enqueuedAtMs: nowMs(),
              },
              {
                stage: "Transcribe",
                recordingId: request.recordingId,
                tracks: stageTracks,
                ...(routing.audioModelId.trim().length > 0
                  ? { modelId: routing.audioModelId.trim() }
                  : {}),
              },
            );
            if (!enqueued.ok) {
              return err({
                kind: "storage-error",
                message: `Failed to enqueue Transcribe job: ${enqueued.error.kind}`,
              });
            }
            sttJobId = createdJobId;
            recentJobOutcomes.delete(sttJobId);
          }

          if (sttJobId === undefined) {
            return err({
              kind: "storage-error",
              message: "Transcribe job identifier could not be resolved",
            });
          }

          const markedRunningRes = await deps.metadata.markTranscriptionStatus(
            request.recordingId,
            "running",
          );
          if (!markedRunningRes.ok) {
            return err({
              kind: "storage-error",
              message: `Failed to mark transcription running: ${markedRunningRes.error.message}`,
            });
          }
          markedRunning = true;

          const pollOutcome = await waitForJob(sttJobId);
          switch (pollOutcome.status) {
            case "committed": {
              const ingested = await ingestCommittedTranscribeJob(
                sttJobId,
                request.recordingId,
                `${sttJobId}:${pollOutcome.epoch}:${pollOutcome.fencingToken}:${pollOutcome.artefactRevision}`,
              );
              if (!ingested.ok) {
                const reconciled = await reconcileTranscriptionStatus(
                  request.recordingId,
                  sttJobId,
                );
                transcriptionSettled = true;
                if (!reconciled.ok) {
                  const baseMsg =
                    "message" in ingested.error
                      ? ingested.error.message
                      : ingested.error.kind;
                  return err({
                    kind: "storage-error",
                    message: `${baseMsg}; ${reconciled.error.message}`,
                  });
                }
                return ingested;
              }
              transcriptionSettled = true;
              transcribedSegmentsCount = ingested.value;
              const reloaded = await deps.vault.listTranscriptSegments(
                request.recordingId,
              );
              if (!reloaded.ok) {
                return err({
                  kind: "storage-error",
                  message: `Failed to reload transcript segments: ${reloaded.error.kind}`,
                });
              }
              currentSegments = reloaded.value;
              break;
            }
            case "rejected": {
              const reconciled = await reconcileTranscriptionStatus(
                request.recordingId,
                sttJobId,
              );
              transcriptionSettled = true;
              const statusSuffix = reconciled.ok
                ? ""
                : `; ${reconciled.error.message}`;
              if (pollOutcome.reason === "policy-violation") {
                return err({
                  kind: "policy-denied",
                  stage: "Transcribe",
                  providerId: audioProviderId,
                  reason: `Transcribe job was rejected by LocalOnly policy${statusSuffix}`,
                });
              }
              return err({
                kind: "provider-error",
                stage: "Transcribe",
                code: pollOutcome.reason,
                message: `Transcribe job rejected (${pollOutcome.reason})${statusSuffix}`,
              });
            }
            case "operational_failure": {
              const reconciled = await reconcileTranscriptionStatus(
                request.recordingId,
                sttJobId,
              );
              transcriptionSettled = true;
              const statusSuffix = reconciled.ok
                ? ""
                : `; ${reconciled.error.message}`;
              return err({
                kind: "provider-error",
                stage: "Transcribe",
                code: pollOutcome.code,
                message: `Transcription failed with ${pollOutcome.code}${statusSuffix}`,
              });
            }
            case "policy_denied": {
              const reconciled = await reconcileTranscriptionStatus(
                request.recordingId,
                sttJobId,
              );
              transcriptionSettled = true;
              const statusSuffix = reconciled.ok
                ? ""
                : `; ${reconciled.error.message}`;
              return err({
                kind: "policy-denied",
                stage: "Transcribe",
                providerId: audioProviderId,
                reason: `${pollOutcome.reason}${statusSuffix}`,
              });
            }
            case "lease_error": {
              const reconciled = await reconcileTranscriptionStatus(
                request.recordingId,
                sttJobId,
              );
              transcriptionSettled = true;
              const statusSuffix = reconciled.ok
                ? ""
                : `; ${reconciled.error.message}`;
              return err({
                kind: "storage-error",
                message: `Transcribe lease error: ${pollOutcome.errorKind}${statusSuffix}`,
              });
            }
            case "stalled": {
              const reconciled = await reconcileTranscriptionStatus(
                request.recordingId,
                sttJobId,
              );
              transcriptionSettled = true;
              const statusSuffix = reconciled.ok
                ? ""
                : `; ${reconciled.error.message}`;
              return err({
                kind: "storage-error",
                message: `${pollOutcome.message}${statusSuffix}`,
              });
            }
            default: {
              const exhaustive: never = pollOutcome;
              return exhaustive;
            }
          }
        } catch (thrown) {
          const thrownMsg =
            thrown instanceof Error ? thrown.message : String(thrown);
          if (markedRunning && !transcriptionSettled) {
            const reconciled = await reconcileTranscriptionStatus(
              request.recordingId,
              sttJobId,
            );
            transcriptionSettled = true;
            if (!reconciled.ok) {
              return err({
                kind: "storage-error",
                message: `Transcription failed: ${thrownMsg}; ${reconciled.error.message}`,
              });
            }
          }
          return err({
            kind: "storage-error",
            message: `Transcription failed: ${thrownMsg}`,
          });
        } finally {
          if (tempJobDir !== undefined) {
            await rm(tempJobDir, { recursive: true, force: true }).catch(
              () => undefined,
            );
          }
        }
      }

      if (currentSegments.length === 0) {
        return err({
          kind: "no-transcript",
          recordingId: request.recordingId,
          message:
            "Recording has no transcript segments yet; transcribe audio or import a transcript before generating Minutes.",
        });
      }

      const textPolicyCheck = checkProviderPolicyGate(
        "Minutes",
        textProviderId,
        recording.policy,
      );
      if (!textPolicyCheck.ok) return textPolicyCheck;

      const llmProvider = registry.getLlmProvider(textProviderId);
      if (llmProvider === undefined) {
        return err({
          kind: "provider-error",
          stage: "Minutes",
          code: "provider-not-found",
          message: `Minutes LLM provider ${textProviderId} is not registered`,
        });
      }

      const scratchpadRes = await deps.metadata.getScratchpad(
        request.recordingId,
      );
      if (!scratchpadRes.ok) {
        return err({
          kind: "storage-error",
          message: scratchpadRes.error.message,
        });
      }

      const moments = await deps.metadata.listMoments(request.recordingId);
      if (!moments.ok)
        return err({ kind: "storage-error", message: moments.error.message });
      const notes = scratchpadRes.value?.markdownText ?? "";
      const context = formatMomentsForMinutesContext(
        moments.value.filter(
          (m) =>
            m.kind !== "quick_note" ||
            !notes.includes(formatMomentsForMinutesContext([m])),
        ),
      );
      const scratchpadNotes = [notes, context]
        .filter((text) => text.trim())
        .join("\n");
      const stageSegments: TranscriptSegment[] = currentSegments.map((seg) => ({
        segmentId: seg.segmentId,
        recordingId: seg.recordingId,
        trackRole: seg.trackRole,
        speakerLabel: seg.speakerLabel,
        startMs: seg.startMs,
        endMs: seg.endMs,
        text: seg.text,
      }));

      const chosenModelId =
        request.modelId !== undefined && request.modelId.trim().length > 0
          ? request.modelId.trim()
          : routing.textModelId.length > 0
            ? routing.textModelId
            : undefined;

      const minutesJobId = `job:minutes:${request.recordingId}:${nowMs()}:${randomUUID().slice(0, 8)}`;
      const enqueuedMinutes = await deps.queue.enqueue(
        {
          jobId: minutesJobId,
          recordingId: request.recordingId,
          stage: "Minutes",
          policy: recording.policy,
          policyVersion: recording.policyVersion,
          routing: { kind: "AnyEligible" },
          preferredProviderId: textProviderId,
          enqueuedAtMs: nowMs(),
        },
        {
          stage: "Minutes",
          recordingId: request.recordingId,
          segments: stageSegments,
          ...(scratchpadNotes ? { scratchpadNotes } : {}),
          ...(chosenModelId !== undefined ? { modelId: chosenModelId } : {}),
        },
      );
      if (!enqueuedMinutes.ok) {
        return err({
          kind: "storage-error",
          message: `Failed to enqueue Minutes job: ${enqueuedMinutes.error.kind}`,
        });
      }
      recentJobOutcomes.delete(minutesJobId);

      const minutesOutcome = await waitForJob(minutesJobId);
      switch (minutesOutcome.status) {
        case "committed": {
          const artifactRes = await deps.queue.getArtifact(minutesJobId);
          if (
            !artifactRes.ok ||
            artifactRes.value === undefined ||
            artifactRes.value.kind !== "minutes"
          ) {
            return err({
              kind: "storage-error",
              message: "Minutes job committed without artefact payload",
            });
          }
          return ok({
            recordingId: request.recordingId,
            transcribedSegmentsCount,
            artefact: artifactRes.value.artefact,
            history: artifactRes.value.history,
          });
        }
        case "rejected":
          if (minutesOutcome.reason === "policy-violation") {
            return err({
              kind: "policy-denied",
              stage: "Minutes",
              providerId: textProviderId,
              reason: "Minutes job was rejected by LocalOnly policy",
            });
          }
          return err({
            kind: "provider-error",
            stage: "Minutes",
            code: minutesOutcome.reason,
            message: `Minutes job rejected (${minutesOutcome.reason})`,
          });
        case "operational_failure":
          return err({
            kind: "provider-error",
            stage: "Minutes",
            code: minutesOutcome.code,
            message: `Minutes generation failed (${minutesOutcome.code})`,
          });
        case "policy_denied":
          return err({
            kind: "policy-denied",
            stage: "Minutes",
            providerId: textProviderId,
            reason: minutesOutcome.reason,
          });
        case "lease_error":
          return err({
            kind: "storage-error",
            message: `Minutes lease error: ${minutesOutcome.errorKind}`,
          });
        case "stalled":
          return err({
            kind: "storage-error",
            message: minutesOutcome.message,
          });
        default: {
          const exhaustive: never = minutesOutcome;
          return exhaustive;
        }
      }
    },
  };
}
