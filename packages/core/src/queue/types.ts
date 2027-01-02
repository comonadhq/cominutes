import { Schema } from "effect";
import {
  RecordingPolicySchema,
  type InferenceStage,
  type RecordingPolicy,
} from "../policy/index";
import { err, ok, type Result } from "../result";

export const PositiveSafeIntSchema = Schema.Number.pipe(
  Schema.check(
    Schema.isInt(),
    Schema.isGreaterThanOrEqualTo(1),
    Schema.makeFilter((value) => Number.isSafeInteger(value)),
  ),
);

export const NonNegativeSafeIntSchema = Schema.Number.pipe(
  Schema.check(
    Schema.isInt(),
    Schema.isGreaterThanOrEqualTo(0),
    Schema.makeFilter((value) => Number.isSafeInteger(value)),
  ),
);

export const NonEmptyTrimmedStringSchema = Schema.String.pipe(
  Schema.check(Schema.makeFilter((value) => value.trim().length > 0)),
);

export const JOB_STAGES = [
  "Transcribe",
  "Diarise",
  "MatchVoiceprints",
  "Embed",
  "Minutes",
] as const;

export const JobStageSchema = Schema.Literals(JOB_STAGES);

export type JobStage = Schema.Schema.Type<typeof JobStageSchema>;

export function stageInferenceClass(stage: JobStage): InferenceStage {
  switch (stage) {
    case "Transcribe":
    case "Diarise":
    case "MatchVoiceprints":
      return "audio";
    case "Embed":
    case "Minutes":
      return "text";
    default: {
      const exhaustive: never = stage;
      return exhaustive;
    }
  }
}

export function isOwnerLocalOnlyStage(stage: JobStage): boolean {
  switch (stage) {
    case "MatchVoiceprints":
      return true;
    case "Transcribe":
    case "Diarise":
    case "Embed":
    case "Minutes":
      return false;
    default: {
      const exhaustive: never = stage;
      return exhaustive;
    }
  }
}

export const WORKER_LOCALITIES = ["local", "cloud"] as const;

export const WorkerLocalitySchema = Schema.Literals(WORKER_LOCALITIES);

export type WorkerLocality = Schema.Schema.Type<typeof WorkerLocalitySchema>;

export function authoritativeProviderLocality(
  providerId: string,
): WorkerLocality | undefined {
  if (providerId.startsWith("cloud:") && providerId.length > "cloud:".length) {
    return "cloud";
  }
  if (providerId.startsWith("local:") && providerId.length > "local:".length) {
    return "local";
  }
  return undefined;
}

export function computeEffectiveLocality(
  workerLocality: WorkerLocality,
  providerLocality: WorkerLocality,
): WorkerLocality {
  return workerLocality === "cloud" || providerLocality === "cloud"
    ? "cloud"
    : "local";
}

export const DEVICE_CLASSES = [
  "desktop_apple_silicon",
  "desktop_gpu",
  "desktop_cpu",
  "mobile",
  "self_hosted_server",
  "cloud_api",
] as const;

export const DeviceClassSchema = Schema.Literals(DEVICE_CLASSES);

export type DeviceClass = Schema.Schema.Type<typeof DeviceClassSchema>;

declare const WorkerIdBrand: unique symbol;
export type WorkerId = string & { readonly [WorkerIdBrand]: "WorkerId" };

const WORKER_ID_RE = /^[a-zA-Z0-9._:-]{1,128}$/;

function isWorkerId(value: string): value is WorkerId {
  return WORKER_ID_RE.test(value);
}

export const WorkerIdSchema = Schema.String.pipe(
  Schema.check(Schema.makeFilter((value) => WORKER_ID_RE.test(value))),
);

export const WorkerProviderCapabilitySchema = Schema.Struct({
  providerId: NonEmptyTrimmedStringSchema,
  locality: WorkerLocalitySchema,
  stages: Schema.Array(JobStageSchema),
}).pipe(
  Schema.check(
    Schema.makeFilter((value) => {
      const auth = authoritativeProviderLocality(value.providerId);
      return auth !== undefined && auth === value.locality;
    }),
  ),
);

export type WorkerProviderCapability = Schema.Schema.Type<
  typeof WorkerProviderCapabilitySchema
>;

export const WorkerCapabilitiesSchema = Schema.Struct({
  stages: Schema.Array(JobStageSchema),
  providers: Schema.Array(WorkerProviderCapabilitySchema),
});

export type WorkerCapabilities = Schema.Schema.Type<
  typeof WorkerCapabilitiesSchema
>;

export const WorkerRegistrationDataSchema = Schema.Struct({
  deviceId: NonEmptyTrimmedStringSchema,
  deviceClass: DeviceClassSchema,
  locality: WorkerLocalitySchema,
  isOwnerDevice: Schema.Boolean,
  capabilities: WorkerCapabilitiesSchema,
  leaseTtlMs: PositiveSafeIntSchema,
}).pipe(
  Schema.check(
    Schema.makeFilter(
      (value) => !(value.locality === "cloud" && value.isOwnerDevice),
    ),
  ),
);

export type WorkerRegistration = Schema.Schema.Type<
  typeof WorkerRegistrationDataSchema
> & {
  readonly workerId: WorkerId;
};

export const RoutingPolicySchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("AnyEligible") }),
  Schema.Struct({
    kind: Schema.Literal("Pin"),
    deviceId: NonEmptyTrimmedStringSchema,
  }),
  Schema.Struct({
    kind: Schema.Literal("Chain"),
    chain: Schema.Array(NonEmptyTrimmedStringSchema),
    graceWindowMs: NonNegativeSafeIntSchema,
  }).pipe(
    Schema.check(
      Schema.makeFilter(
        (value) =>
          value.chain.length > 0 &&
          new Set(value.chain).size === value.chain.length,
      ),
    ),
  ),
]);

export type RoutingPolicy = Schema.Schema.Type<typeof RoutingPolicySchema>;

export const FAILURE_REASON_CODES = [
  "stage-failed:command-failed",
  "stage-failed:http-failed",
  "stage-failed:invalid-response",
  "stage-failed:secret-missing",
  "stage-failed:invalid-input",
  "stage-failed:invalid-endpoint",
  "stage-failed:unsupported-operation",
  "stage-failed:provider-not-found",
  "stage-failed:invalid-json",
  "stage-failed:invalid-schema",
  "stage-failed:duplicate-segment-id",
  "stage-failed:unknown-segment-citation",
  "stage-failed:mismatched-recording-citation",
  "stage-failed:mismatched-track-role",
  "stage-failed:invalid-citation-offset",
  "stage-failed:quote-not-in-segment",
  "stage-failed:non-monotonic-revision",
  "stage-failed:mismatched-recording",
  "stage-failed:empty-embeddings",
  "stage-failed:invalid-vector",
  "stage-failed:timeout",
  "stage-failed:aborted",
  "stage-failed:policy-violation",
  "stage-failed:policy-revoked",
  "worker-failed",
] as const;

export const FailureReasonCodeSchema = Schema.Literals(FAILURE_REASON_CODES);

export type FailureReasonCode = Schema.Schema.Type<
  typeof FailureReasonCodeSchema
>;

const FAILURE_REASON_SET: ReadonlySet<string> = new Set(FAILURE_REASON_CODES);

export function isFailureReasonCode(value: string): value is FailureReasonCode {
  return FAILURE_REASON_SET.has(value);
}

export const JobQueuedStateSchema = Schema.Struct({
  status: Schema.Literal("Queued"),
  lastFencingToken: NonNegativeSafeIntSchema,
});

export type JobQueuedState = Schema.Schema.Type<typeof JobQueuedStateSchema>;

export const JobLeasedStateDataSchema = Schema.Struct({
  status: Schema.Literal("Leased"),
  deviceId: NonEmptyTrimmedStringSchema,
  workerLocality: WorkerLocalitySchema,
  isOwnerDevice: Schema.Boolean,
  boundProviderId: NonEmptyTrimmedStringSchema,
  effectiveLocality: WorkerLocalitySchema,
  fencingToken: PositiveSafeIntSchema,
  epoch: PositiveSafeIntSchema,
  leasedAtMs: NonNegativeSafeIntSchema,
  expiresAtMs: NonNegativeSafeIntSchema,
  leaseTtlMs: PositiveSafeIntSchema,
});

export type JobLeasedState = Schema.Schema.Type<
  typeof JobLeasedStateDataSchema
> & {
  readonly workerId: WorkerId;
};

export const JobDoneStateDataSchema = Schema.Struct({
  status: Schema.Literal("Done"),
  fencingToken: PositiveSafeIntSchema,
  epoch: PositiveSafeIntSchema,
  artefactRevision: PositiveSafeIntSchema,
  providerId: NonEmptyTrimmedStringSchema,
  artefactLocality: WorkerLocalitySchema,
  completedAtMs: NonNegativeSafeIntSchema,
});

export type JobDoneState = Schema.Schema.Type<typeof JobDoneStateDataSchema> & {
  readonly workerId: WorkerId;
};

export const JobFailedStateDataSchema = Schema.Struct({
  status: Schema.Literal("Failed"),
  fencingToken: PositiveSafeIntSchema,
  epoch: PositiveSafeIntSchema,
  reason: FailureReasonCodeSchema,
  failedAtMs: NonNegativeSafeIntSchema,
});

export type JobFailedState = Schema.Schema.Type<
  typeof JobFailedStateDataSchema
> & {
  readonly workerId: WorkerId | undefined;
};

export type JobLifecycle =
  JobQueuedState | JobLeasedState | JobDoneState | JobFailedState;

export const RecordingPolicyRecordSchema = Schema.Struct({
  policy: RecordingPolicySchema,
  policyVersion: PositiveSafeIntSchema,
});

export type RecordingPolicyRecord = Schema.Schema.Type<
  typeof RecordingPolicyRecordSchema
>;

export const QueueJobMetadataSchema = Schema.Struct({
  jobId: NonEmptyTrimmedStringSchema,
  recordingId: NonEmptyTrimmedStringSchema,
  stage: JobStageSchema,
  policy: RecordingPolicySchema,
  routing: RoutingPolicySchema,
  preferredProviderId: Schema.Union([Schema.String, Schema.Undefined]),
  enqueuedAtMs: NonNegativeSafeIntSchema,
  nextArtefactRevision: PositiveSafeIntSchema,
});

export type QueueJob = Schema.Schema.Type<typeof QueueJobMetadataSchema> & {
  readonly state: JobLifecycle;
};

export type QueueState = {
  readonly hubEpoch: number;
  readonly nextFencingToken: number;
  readonly recordingPolicies: Readonly<Record<string, RecordingPolicyRecord>>;
  readonly jobs: Readonly<Record<string, QueueJob>>;
  readonly jobOrder: readonly string[];
};

export type EnqueueJobInput = {
  readonly jobId: string;
  readonly recordingId: string;
  readonly stage: JobStage;
  readonly policy: RecordingPolicy;
  readonly policyVersion?: number | undefined;
  readonly routing: RoutingPolicy;
  readonly preferredProviderId?: string | undefined;
  readonly enqueuedAtMs: number;
  readonly nextArtefactRevision?: number | undefined;
};

export type JobLease = {
  readonly job: QueueJob;
  readonly workerId: WorkerId;
  readonly boundProviderId: string;
  readonly effectiveLocality: WorkerLocality;
  readonly fencingToken: number;
  readonly epoch: number;
  readonly leasedAtMs: number;
  readonly expiresAtMs: number;
};

export type LeaseNextOutcome = {
  readonly state: QueueState;
  readonly lease: JobLease | undefined;
};

export const JobCommitPayloadSchema = Schema.Struct({
  providerId: NonEmptyTrimmedStringSchema,
  artefactLocality: WorkerLocalitySchema,
  artefactRevision: Schema.optional(PositiveSafeIntSchema),
});

export type JobCommitPayload = Schema.Schema.Type<
  typeof JobCommitPayloadSchema
>;

export type StaleTokenReason =
  | "not-leased"
  | "token-mismatch"
  | "worker-mismatch"
  | "epoch-mismatch"
  | "lease-expired";

export type QueueError =
  | { readonly kind: "invalid-worker-id"; readonly value: unknown }
  | { readonly kind: "invalid-job-input"; readonly field: string }
  | { readonly kind: "invalid-timestamp"; readonly value: number }
  | { readonly kind: "duplicate-job-id"; readonly jobId: string }
  | { readonly kind: "job-not-found"; readonly jobId: string }
  | {
      readonly kind: "stale-policy";
      readonly recordingId: string;
      readonly expectedVersion: number;
      readonly presentedVersion: number;
    }
  | {
      readonly kind: "revision-mismatch";
      readonly jobId: string;
      readonly expectedRevision: number;
      readonly presentedRevision: number;
    }
  | {
      readonly kind: "stale-token";
      readonly jobId: string;
      readonly reason: StaleTokenReason;
      readonly expectedEpoch: number;
      readonly presentedEpoch: number;
      readonly expectedToken: number;
      readonly presentedToken: number;
    }
  | {
      readonly kind: "policy-violation";
      readonly jobId: string;
      readonly stage: JobStage;
      readonly inferenceStage: InferenceStage;
      readonly reason: string;
    };

export function parseWorkerId(input: unknown): Result<WorkerId, QueueError> {
  if (typeof input !== "string" || !isWorkerId(input)) {
    return err({ kind: "invalid-worker-id", value: input });
  }
  return ok(input);
}

export function getQueueJob(
  state: QueueState,
  jobId: string,
): QueueJob | undefined {
  return Object.hasOwn(state.jobs, jobId) ? state.jobs[jobId] : undefined;
}

export function getRecordingPolicy(
  state: QueueState,
  recordingId: string,
): RecordingPolicyRecord | undefined {
  return Object.hasOwn(state.recordingPolicies, recordingId)
    ? state.recordingPolicies[recordingId]
    : undefined;
}
