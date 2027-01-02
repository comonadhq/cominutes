import {
  evaluateCloudWorkerEligibility,
  type RecordingPolicy,
} from "../policy/index";
import { err, ok, type Result } from "../result";
import {
  authoritativeProviderLocality,
  computeEffectiveLocality,
  getQueueJob,
  getRecordingPolicy,
  isFailureReasonCode,
  isOwnerLocalOnlyStage,
  stageInferenceClass,
  type EnqueueJobInput,
  type JobCommitPayload,
  type JobLeasedState,
  type LeaseNextOutcome,
  type QueueError,
  type QueueJob,
  type QueueState,
  type RecordingPolicyRecord,
  type RoutingPolicy,
  type WorkerId,
  type WorkerLocality,
  type WorkerProviderCapability,
  type WorkerRegistration,
} from "./types";

function isSafeNonNegativeInt(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function isSafePositiveInt(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0;
}

function createJobDictionary(
  entries?: Readonly<Record<string, QueueJob>>,
): Record<string, QueueJob> {
  const dict: Record<string, QueueJob> = Object.create(null);
  if (entries !== undefined) {
    for (const key of Object.keys(entries)) {
      const value = entries[key];
      if (value !== undefined) {
        dict[key] = value;
      }
    }
  }
  return dict;
}

function setJobEntry(
  jobs: Readonly<Record<string, QueueJob>>,
  jobId: string,
  job: QueueJob,
): Record<string, QueueJob> {
  const next = createJobDictionary(jobs);
  next[jobId] = job;
  return next;
}

function createPolicyDictionary(
  entries?: Readonly<Record<string, RecordingPolicyRecord>>,
): Record<string, RecordingPolicyRecord> {
  const dict: Record<string, RecordingPolicyRecord> = Object.create(null);
  if (entries !== undefined) {
    for (const key of Object.keys(entries)) {
      const value = entries[key];
      if (value !== undefined) {
        dict[key] = value;
      }
    }
  }
  return dict;
}

function setPolicyEntry(
  policies: Readonly<Record<string, RecordingPolicyRecord>>,
  recordingId: string,
  record: RecordingPolicyRecord,
): Record<string, RecordingPolicyRecord> {
  const next = createPolicyDictionary(policies);
  next[recordingId] = record;
  return next;
}

function policiesEqual(left: RecordingPolicy, right: RecordingPolicy): boolean {
  return (
    left.inference.audio === right.inference.audio &&
    left.inference.text === right.inference.text &&
    left.visibility === right.visibility
  );
}

function validateRoutingPolicy(routing: RoutingPolicy): string | undefined {
  switch (routing.kind) {
    case "AnyEligible":
      return undefined;
    case "Pin":
      return routing.deviceId.trim().length > 0
        ? undefined
        : "routing.deviceId";
    case "Chain": {
      if (routing.chain.length === 0) {
        return "routing.chain";
      }
      const seen = new Set<string>();
      for (const deviceId of routing.chain) {
        if (deviceId.trim().length === 0 || seen.has(deviceId)) {
          return "routing.chain";
        }
        seen.add(deviceId);
      }
      if (!isSafeNonNegativeInt(routing.graceWindowMs)) {
        return "routing.graceWindowMs";
      }
      return undefined;
    }
    default: {
      const exhaustive: never = routing;
      return exhaustive;
    }
  }
}

function isRoutingEligible(
  routing: RoutingPolicy,
  deviceId: string,
  enqueuedAtMs: number,
  nowMs: number,
): boolean {
  if (nowMs < enqueuedAtMs) {
    return false;
  }
  switch (routing.kind) {
    case "AnyEligible":
      return true;
    case "Pin":
      return routing.deviceId === deviceId;
    case "Chain": {
      const index = routing.chain.indexOf(deviceId);
      if (index === -1) {
        return false;
      }
      const elapsedMs = nowMs - enqueuedAtMs;
      return elapsedMs >= index * routing.graceWindowMs;
    }
    default: {
      const exhaustive: never = routing;
      return exhaustive;
    }
  }
}

function validateWorkerRegistration(
  worker: WorkerRegistration,
): QueueError | undefined {
  if (!isSafePositiveInt(worker.leaseTtlMs)) {
    return { kind: "invalid-job-input", field: "worker.leaseTtlMs" };
  }
  if (worker.deviceId.trim().length === 0) {
    return { kind: "invalid-job-input", field: "worker.deviceId" };
  }
  if (worker.locality === "cloud" && worker.isOwnerDevice) {
    return { kind: "invalid-job-input", field: "worker.isOwnerDevice" };
  }
  for (const provider of worker.capabilities.providers) {
    const authLocality = authoritativeProviderLocality(provider.providerId);
    if (authLocality === undefined || provider.locality !== authLocality) {
      return {
        kind: "invalid-job-input",
        field: "worker.capabilities.providers",
      };
    }
  }
  return undefined;
}

export function isLocalityAllowedForJob(
  job: QueueJob,
  effectiveLocality: WorkerLocality,
  isOwnerDevice: boolean,
): boolean {
  if (isOwnerLocalOnlyStage(job.stage)) {
    return effectiveLocality === "local" && isOwnerDevice;
  }
  if (effectiveLocality === "cloud") {
    return evaluateCloudWorkerEligibility(
      job.policy,
      stageInferenceClass(job.stage),
    );
  }
  return true;
}

function selectEligibleProviderForWorker(
  job: QueueJob,
  worker: WorkerRegistration,
):
  | {
      readonly provider: WorkerProviderCapability;
      readonly effectiveLocality: WorkerLocality;
    }
  | undefined {
  if (!worker.capabilities.stages.includes(job.stage)) {
    return undefined;
  }
  const eligible: Array<{
    readonly provider: WorkerProviderCapability;
    readonly effectiveLocality: WorkerLocality;
  }> = [];

  for (const provider of worker.capabilities.providers) {
    const authLocality = authoritativeProviderLocality(provider.providerId);
    if (authLocality === undefined || provider.locality !== authLocality) {
      continue;
    }
    if (!provider.stages.includes(job.stage)) {
      continue;
    }
    if (
      job.preferredProviderId !== undefined &&
      provider.providerId !== job.preferredProviderId
    ) {
      continue;
    }
    const effectiveLocality = computeEffectiveLocality(
      worker.locality,
      authLocality,
    );
    if (
      !isLocalityAllowedForJob(job, effectiveLocality, worker.isOwnerDevice)
    ) {
      continue;
    }
    eligible.push({ provider, effectiveLocality });
  }

  const localChoice = eligible.find((c) => c.effectiveLocality === "local");
  return localChoice ?? eligible[0];
}

function currentJobToken(job: QueueJob): number {
  switch (job.state.status) {
    case "Queued":
      return job.state.lastFencingToken;
    case "Leased":
    case "Done":
    case "Failed":
      return job.state.fencingToken;
    default: {
      const exhaustive: never = job.state;
      return exhaustive;
    }
  }
}

function validateActiveLease(
  state: QueueState,
  jobId: string,
  workerId: WorkerId,
  epoch: number,
  fencingToken: number,
  nowMs: number,
): Result<
  { readonly job: QueueJob; readonly lease: JobLeasedState },
  QueueError
> {
  if (!isSafeNonNegativeInt(nowMs)) {
    return err({ kind: "invalid-timestamp", value: nowMs });
  }
  if (!isSafePositiveInt(epoch) || !isSafePositiveInt(fencingToken)) {
    return err({
      kind: "stale-token",
      jobId,
      reason: "token-mismatch",
      expectedEpoch: state.hubEpoch,
      presentedEpoch: epoch,
      expectedToken: state.nextFencingToken,
      presentedToken: fencingToken,
    });
  }
  const job = getQueueJob(state, jobId);
  if (job === undefined) {
    return err({ kind: "job-not-found", jobId });
  }
  if (job.state.status !== "Leased") {
    return err({
      kind: "stale-token",
      jobId,
      reason: "not-leased",
      expectedEpoch: state.hubEpoch,
      presentedEpoch: epoch,
      expectedToken: currentJobToken(job),
      presentedToken: fencingToken,
    });
  }
  if (epoch !== state.hubEpoch || job.state.epoch !== state.hubEpoch) {
    return err({
      kind: "stale-token",
      jobId,
      reason: "epoch-mismatch",
      expectedEpoch: state.hubEpoch,
      presentedEpoch: epoch,
      expectedToken: job.state.fencingToken,
      presentedToken: fencingToken,
    });
  }
  if (job.state.fencingToken !== fencingToken) {
    return err({
      kind: "stale-token",
      jobId,
      reason: "token-mismatch",
      expectedEpoch: state.hubEpoch,
      presentedEpoch: epoch,
      expectedToken: job.state.fencingToken,
      presentedToken: fencingToken,
    });
  }
  if (job.state.workerId !== workerId) {
    return err({
      kind: "stale-token",
      jobId,
      reason: "worker-mismatch",
      expectedEpoch: state.hubEpoch,
      presentedEpoch: epoch,
      expectedToken: job.state.fencingToken,
      presentedToken: fencingToken,
    });
  }
  if (nowMs >= job.state.expiresAtMs) {
    return err({
      kind: "stale-token",
      jobId,
      reason: "lease-expired",
      expectedEpoch: state.hubEpoch,
      presentedEpoch: epoch,
      expectedToken: job.state.fencingToken,
      presentedToken: fencingToken,
    });
  }
  return ok({ job, lease: job.state });
}

export function createEmptyQueueState(initialEpoch = 1): QueueState {
  return {
    hubEpoch: isSafePositiveInt(initialEpoch) ? initialEpoch : 1,
    nextFencingToken: 1,
    recordingPolicies: createPolicyDictionary(),
    jobs: createJobDictionary(),
    jobOrder: [],
  };
}

export function enqueueJob(
  state: QueueState,
  input: EnqueueJobInput,
): Result<QueueState, QueueError> {
  if (input.jobId.trim().length === 0) {
    return err({ kind: "invalid-job-input", field: "jobId" });
  }
  if (input.recordingId.trim().length === 0) {
    return err({ kind: "invalid-job-input", field: "recordingId" });
  }
  if (!isSafeNonNegativeInt(input.enqueuedAtMs)) {
    return err({ kind: "invalid-timestamp", value: input.enqueuedAtMs });
  }
  if (
    input.preferredProviderId !== undefined &&
    authoritativeProviderLocality(input.preferredProviderId) === undefined
  ) {
    return err({ kind: "invalid-job-input", field: "preferredProviderId" });
  }
  const routingError = validateRoutingPolicy(input.routing);
  if (routingError !== undefined) {
    return err({ kind: "invalid-job-input", field: routingError });
  }
  const nextArtefactRevision = input.nextArtefactRevision ?? 1;
  if (!isSafePositiveInt(nextArtefactRevision)) {
    return err({ kind: "invalid-job-input", field: "nextArtefactRevision" });
  }
  if (getQueueJob(state, input.jobId) !== undefined) {
    return err({ kind: "duplicate-job-id", jobId: input.jobId });
  }

  let recordingPolicies = state.recordingPolicies;
  let effectivePolicy = input.policy;
  const authoritativeRecord = getRecordingPolicy(state, input.recordingId);
  if (authoritativeRecord !== undefined) {
    if (
      (input.policyVersion !== undefined &&
        input.policyVersion !== authoritativeRecord.policyVersion) ||
      !policiesEqual(input.policy, authoritativeRecord.policy)
    ) {
      return err({
        kind: "stale-policy",
        recordingId: input.recordingId,
        expectedVersion: authoritativeRecord.policyVersion,
        presentedVersion: input.policyVersion ?? 0,
      });
    }
    effectivePolicy = authoritativeRecord.policy;
  } else {
    const initialVersion = input.policyVersion ?? 1;
    if (!isSafePositiveInt(initialVersion)) {
      return err({ kind: "invalid-job-input", field: "policyVersion" });
    }
    recordingPolicies = setPolicyEntry(recordingPolicies, input.recordingId, {
      policy: input.policy,
      policyVersion: initialVersion,
    });
  }

  const job: QueueJob = {
    jobId: input.jobId,
    recordingId: input.recordingId,
    stage: input.stage,
    policy: effectivePolicy,
    routing: input.routing,
    preferredProviderId: input.preferredProviderId,
    enqueuedAtMs: input.enqueuedAtMs,
    nextArtefactRevision,
    state: {
      status: "Queued",
      lastFencingToken: 0,
    },
  };

  return ok({
    hubEpoch: state.hubEpoch,
    nextFencingToken: state.nextFencingToken,
    recordingPolicies,
    jobs: setJobEntry(state.jobs, job.jobId, job),
    jobOrder: [...state.jobOrder, job.jobId],
  });
}

export function reclaimExpiredLeases(
  state: QueueState,
  nowMs: number,
): Result<QueueState, QueueError> {
  if (!isSafeNonNegativeInt(nowMs)) {
    return err({ kind: "invalid-timestamp", value: nowMs });
  }
  let changed = false;
  const updatedJobs = createJobDictionary(state.jobs);

  for (const jobId of state.jobOrder) {
    const job = getQueueJob(state, jobId);
    if (job === undefined) {
      continue;
    }
    if (job.state.status === "Leased" && nowMs >= job.state.expiresAtMs) {
      changed = true;
      updatedJobs[jobId] = {
        ...job,
        state: {
          status: "Queued",
          lastFencingToken: job.state.fencingToken,
        },
      };
    }
  }

  if (!changed) {
    return ok(state);
  }

  return ok({
    hubEpoch: state.hubEpoch,
    nextFencingToken: state.nextFencingToken,
    recordingPolicies: state.recordingPolicies,
    jobs: updatedJobs,
    jobOrder: state.jobOrder,
  });
}

export function advanceHubEpoch(state: QueueState): QueueState {
  const updatedJobs = createJobDictionary(state.jobs);

  for (const jobId of state.jobOrder) {
    const job = getQueueJob(state, jobId);
    if (job === undefined) {
      continue;
    }
    if (job.state.status === "Leased") {
      updatedJobs[jobId] = {
        ...job,
        state: {
          status: "Queued",
          lastFencingToken: job.state.fencingToken,
        },
      };
    }
  }

  return {
    hubEpoch: state.hubEpoch + 1,
    nextFencingToken: state.nextFencingToken,
    recordingPolicies: state.recordingPolicies,
    jobs: updatedJobs,
    jobOrder: state.jobOrder,
  };
}

export function applyRecordingPolicy(
  state: QueueState,
  recordingId: string,
  policy: RecordingPolicy,
): Result<QueueState, QueueError> {
  if (recordingId.trim().length === 0) {
    return err({ kind: "invalid-job-input", field: "recordingId" });
  }
  const existing = getRecordingPolicy(state, recordingId);
  const nextVersion = (existing?.policyVersion ?? 0) + 1;
  const recordingPolicies = setPolicyEntry(
    state.recordingPolicies,
    recordingId,
    {
      policy,
      policyVersion: nextVersion,
    },
  );

  const updatedJobs = createJobDictionary(state.jobs);
  for (const jobId of state.jobOrder) {
    const job = getQueueJob(state, jobId);
    if (job === undefined || job.recordingId !== recordingId) {
      continue;
    }
    const updatedJobBase: QueueJob = {
      ...job,
      policy,
    };
    const shouldCancelLease =
      job.state.status === "Leased" &&
      !isLocalityAllowedForJob(
        updatedJobBase,
        job.state.effectiveLocality,
        job.state.isOwnerDevice,
      );

    updatedJobs[jobId] = {
      ...updatedJobBase,
      state:
        shouldCancelLease && job.state.status === "Leased"
          ? {
              status: "Queued",
              lastFencingToken: job.state.fencingToken,
            }
          : job.state,
    };
  }

  return ok({
    hubEpoch: state.hubEpoch,
    nextFencingToken: state.nextFencingToken,
    recordingPolicies,
    jobs: updatedJobs,
    jobOrder: state.jobOrder,
  });
}

export function updateRecordingPolicyInQueue(
  state: QueueState,
  recordingId: string,
  policy: RecordingPolicy,
): QueueState {
  const res = applyRecordingPolicy(state, recordingId, policy);
  return res.ok ? res.value : state;
}

export function leaseNextJob(
  state: QueueState,
  worker: WorkerRegistration,
  nowMs: number,
): Result<LeaseNextOutcome, QueueError> {
  if (!isSafeNonNegativeInt(nowMs)) {
    return err({ kind: "invalid-timestamp", value: nowMs });
  }
  const workerErr = validateWorkerRegistration(worker);
  if (workerErr !== undefined) {
    return err(workerErr);
  }

  const reclaimedRes = reclaimExpiredLeases(state, nowMs);
  if (!reclaimedRes.ok) {
    return reclaimedRes;
  }
  const reclaimed = reclaimedRes.value;

  for (const jobId of reclaimed.jobOrder) {
    const job = getQueueJob(reclaimed, jobId);
    if (job === undefined || job.state.status !== "Queued") {
      continue;
    }
    const authoritative = getRecordingPolicy(reclaimed, job.recordingId);
    const governedJob: QueueJob =
      authoritative !== undefined
        ? { ...job, policy: authoritative.policy }
        : job;

    if (
      !isRoutingEligible(
        governedJob.routing,
        worker.deviceId,
        governedJob.enqueuedAtMs,
        nowMs,
      )
    ) {
      continue;
    }
    const selection = selectEligibleProviderForWorker(governedJob, worker);
    if (selection === undefined) {
      continue;
    }

    const fencingToken = Math.max(
      reclaimed.nextFencingToken,
      governedJob.state.status === "Queued"
        ? governedJob.state.lastFencingToken + 1
        : reclaimed.nextFencingToken,
    );
    const expiresAtMs = nowMs + worker.leaseTtlMs;
    if (!Number.isSafeInteger(expiresAtMs)) {
      return err({ kind: "invalid-timestamp", value: expiresAtMs });
    }

    const leasedJob: QueueJob = {
      ...governedJob,
      state: {
        status: "Leased",
        workerId: worker.workerId,
        deviceId: worker.deviceId,
        workerLocality: worker.locality,
        isOwnerDevice: worker.isOwnerDevice,
        boundProviderId: selection.provider.providerId,
        effectiveLocality: selection.effectiveLocality,
        fencingToken,
        epoch: reclaimed.hubEpoch,
        leasedAtMs: nowMs,
        expiresAtMs,
        leaseTtlMs: worker.leaseTtlMs,
      },
    };

    const nextState: QueueState = {
      hubEpoch: reclaimed.hubEpoch,
      nextFencingToken: fencingToken + 1,
      recordingPolicies: reclaimed.recordingPolicies,
      jobs: setJobEntry(reclaimed.jobs, jobId, leasedJob),
      jobOrder: reclaimed.jobOrder,
    };

    return ok({
      state: nextState,
      lease: {
        job: leasedJob,
        workerId: worker.workerId,
        boundProviderId: selection.provider.providerId,
        effectiveLocality: selection.effectiveLocality,
        fencingToken,
        epoch: reclaimed.hubEpoch,
        leasedAtMs: nowMs,
        expiresAtMs,
      },
    });
  }

  return ok({
    state: reclaimed,
    lease: undefined,
  });
}

export function assertLeaseAuthorizedForDispatch(
  state: QueueState,
  jobId: string,
  workerId: WorkerId,
  epoch: number,
  fencingToken: number,
  nowMs: number,
): Result<
  { readonly job: QueueJob; readonly lease: JobLeasedState },
  QueueError
> {
  const active = validateActiveLease(
    state,
    jobId,
    workerId,
    epoch,
    fencingToken,
    nowMs,
  );
  if (!active.ok) {
    return active;
  }
  const { job, lease } = active.value;
  const authoritative = getRecordingPolicy(state, job.recordingId);
  const governedJob: QueueJob =
    authoritative !== undefined
      ? { ...job, policy: authoritative.policy }
      : job;

  const authProviderLocality = authoritativeProviderLocality(
    lease.boundProviderId,
  );
  if (authProviderLocality === undefined) {
    return err({
      kind: "policy-violation",
      jobId,
      stage: governedJob.stage,
      inferenceStage: stageInferenceClass(governedJob.stage),
      reason: "Bound provider lacks authoritative locality prefix",
    });
  }
  const expectedEffectiveLocality = computeEffectiveLocality(
    lease.workerLocality,
    authProviderLocality,
  );
  if (
    lease.effectiveLocality !== expectedEffectiveLocality ||
    !isLocalityAllowedForJob(
      governedJob,
      expectedEffectiveLocality,
      lease.isOwnerDevice,
    )
  ) {
    return err({
      kind: "policy-violation",
      jobId,
      stage: governedJob.stage,
      inferenceStage: stageInferenceClass(governedJob.stage),
      reason: "Lease locality is no longer permitted by recording policy",
    });
  }
  return ok({ job: governedJob, lease });
}

export function heartbeatLease(
  state: QueueState,
  jobId: string,
  workerId: WorkerId,
  epoch: number,
  fencingToken: number,
  nowMs: number,
): Result<QueueState, QueueError> {
  const active = assertLeaseAuthorizedForDispatch(
    state,
    jobId,
    workerId,
    epoch,
    fencingToken,
    nowMs,
  );
  if (!active.ok) {
    return active;
  }

  const { job, lease } = active.value;
  const nextExpiry = nowMs + lease.leaseTtlMs;
  if (!Number.isSafeInteger(nextExpiry)) {
    return err({ kind: "invalid-timestamp", value: nextExpiry });
  }

  const updatedJob: QueueJob = {
    ...job,
    state: {
      ...lease,
      expiresAtMs: nextExpiry,
    },
  };

  return ok({
    hubEpoch: state.hubEpoch,
    nextFencingToken: state.nextFencingToken,
    recordingPolicies: state.recordingPolicies,
    jobs: setJobEntry(state.jobs, jobId, updatedJob),
    jobOrder: state.jobOrder,
  });
}

export function commitJobResult(
  state: QueueState,
  jobId: string,
  workerId: WorkerId,
  epoch: number,
  fencingToken: number,
  result: JobCommitPayload,
  nowMs: number,
): Result<QueueState, QueueError> {
  if (!isSafeNonNegativeInt(nowMs)) {
    return err({ kind: "invalid-timestamp", value: nowMs });
  }
  const job = getQueueJob(state, jobId);
  if (job === undefined) {
    return err({ kind: "job-not-found", jobId });
  }
  const authoritative = getRecordingPolicy(state, job.recordingId);
  const governedJob: QueueJob =
    authoritative !== undefined
      ? { ...job, policy: authoritative.policy }
      : job;
  const inferenceStage = stageInferenceClass(governedJob.stage);

  const authProviderLocality = authoritativeProviderLocality(result.providerId);
  if (authProviderLocality === undefined) {
    return err({
      kind: "policy-violation",
      jobId,
      stage: governedJob.stage,
      inferenceStage,
      reason: "Committed provider lacks authoritative locality prefix",
    });
  }

  const ownerCheck =
    governedJob.state.status === "Leased"
      ? governedJob.state.isOwnerDevice
      : false;
  const commitEffectiveLocality =
    governedJob.state.status === "Leased"
      ? computeEffectiveLocality(
          governedJob.state.workerLocality,
          authProviderLocality,
        )
      : result.artefactLocality;
  if (
    !isLocalityAllowedForJob(
      governedJob,
      commitEffectiveLocality,
      ownerCheck,
    ) &&
    (commitEffectiveLocality === "cloud" ||
      result.artefactLocality === "cloud" ||
      isOwnerLocalOnlyStage(governedJob.stage))
  ) {
    return err({
      kind: "policy-violation",
      jobId,
      stage: governedJob.stage,
      inferenceStage,
      reason: "Artefact locality violates current recording policy",
    });
  }

  const active = assertLeaseAuthorizedForDispatch(
    state,
    jobId,
    workerId,
    epoch,
    fencingToken,
    nowMs,
  );
  if (!active.ok) {
    return active;
  }

  const { lease } = active.value;
  if (result.providerId !== lease.boundProviderId) {
    return err({
      kind: "policy-violation",
      jobId,
      stage: governedJob.stage,
      inferenceStage,
      reason: "Committed provider does not match bound lease provider",
    });
  }
  if (result.artefactLocality !== lease.effectiveLocality) {
    return err({
      kind: "policy-violation",
      jobId,
      stage: governedJob.stage,
      inferenceStage,
      reason: "Committed locality does not match bound lease locality",
    });
  }

  const presentedRevision =
    result.artefactRevision ?? governedJob.nextArtefactRevision;
  if (!isSafePositiveInt(presentedRevision)) {
    return err({ kind: "invalid-job-input", field: "result.artefactRevision" });
  }
  if (presentedRevision !== governedJob.nextArtefactRevision) {
    return err({
      kind: "revision-mismatch",
      jobId,
      expectedRevision: governedJob.nextArtefactRevision,
      presentedRevision,
    });
  }

  const completedJob: QueueJob = {
    ...governedJob,
    nextArtefactRevision: presentedRevision + 1,
    state: {
      status: "Done",
      workerId,
      fencingToken,
      epoch: state.hubEpoch,
      artefactRevision: presentedRevision,
      providerId: result.providerId,
      artefactLocality: result.artefactLocality,
      completedAtMs: nowMs,
    },
  };

  return ok({
    hubEpoch: state.hubEpoch,
    nextFencingToken: state.nextFencingToken,
    recordingPolicies: state.recordingPolicies,
    jobs: setJobEntry(state.jobs, jobId, completedJob),
    jobOrder: state.jobOrder,
  });
}

export function failJob(
  state: QueueState,
  jobId: string,
  workerId: WorkerId,
  epoch: number,
  fencingToken: number,
  reason: string,
  nowMs: number,
): Result<QueueState, QueueError> {
  if (!isFailureReasonCode(reason)) {
    return err({ kind: "invalid-job-input", field: "reason" });
  }
  const active = validateActiveLease(
    state,
    jobId,
    workerId,
    epoch,
    fencingToken,
    nowMs,
  );
  if (!active.ok) {
    return active;
  }

  const { job } = active.value;
  const failedJob: QueueJob = {
    ...job,
    state: {
      status: "Failed",
      workerId,
      fencingToken,
      epoch: state.hubEpoch,
      reason,
      failedAtMs: nowMs,
    },
  };

  return ok({
    hubEpoch: state.hubEpoch,
    nextFencingToken: state.nextFencingToken,
    recordingPolicies: state.recordingPolicies,
    jobs: setJobEntry(state.jobs, jobId, failedJob),
    jobOrder: state.jobOrder,
  });
}

export function requeueJobForNewRevision(
  state: QueueState,
  jobId: string,
  enqueuedAtMs: number,
): Result<QueueState, QueueError> {
  if (!isSafeNonNegativeInt(enqueuedAtMs)) {
    return err({ kind: "invalid-timestamp", value: enqueuedAtMs });
  }
  const job = getQueueJob(state, jobId);
  if (job === undefined) {
    return err({ kind: "job-not-found", jobId });
  }
  const authoritative = getRecordingPolicy(state, job.recordingId);
  const lastFencingToken = currentJobToken(job);
  const requeuedJob: QueueJob = {
    ...job,
    policy: authoritative?.policy ?? job.policy,
    enqueuedAtMs,
    state: {
      status: "Queued",
      lastFencingToken,
    },
  };
  return ok({
    hubEpoch: state.hubEpoch,
    nextFencingToken: state.nextFencingToken,
    recordingPolicies: state.recordingPolicies,
    jobs: setJobEntry(state.jobs, jobId, requeuedJob),
    jobOrder: state.jobOrder,
  });
}
