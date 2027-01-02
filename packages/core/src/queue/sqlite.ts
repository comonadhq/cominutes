import { Schema } from "effect";
import type { SqlAdapter, SqlExecutor, SqlRow } from "../db/schema";
import {
  DEFAULT_RECORDING_POLICY,
  parseRecordingPolicy,
  type McpVisibility,
  type RecordingPolicy,
  type StageInferencePolicy,
} from "../policy/index";
import { err, ok, type Result } from "../result";
import {
  MinutesArtefactSchema,
  WorkerJobArtifactSchema,
  deserializeStageJobInput,
  nextMinutesRevisionFromHistory,
  parseAndSanitizeStageJobInput,
  parseStageInputModelId,
  serializeStageJobInput,
  validateStageArtifactForCommit,
  withQueueJobRevision,
  type MinutesArtefact,
  type QueueCoordinator,
  type QueueCoordinatorError,
  type StageJobInput,
  type WorkerJobArtifact,
} from "./contracts";
import {
  advanceHubEpoch,
  applyRecordingPolicy,
  assertLeaseAuthorizedForDispatch,
  commitJobResult,
  enqueueJob,
  failJob,
  heartbeatLease,
  isLocalityAllowedForJob,
  leaseNextJob,
  requeueJobForNewRevision,
} from "./engine";
import {
  getQueueJob,
  getRecordingPolicy,
  isFailureReasonCode,
  parseWorkerId,
  stageInferenceClass,
  type EnqueueJobInput,
  type FailureReasonCode,
  type JobCommitPayload,
  type JobLease,
  type JobLifecycle,
  type JobStage,
  type QueueJob,
  type QueueState,
  type RecordingPolicyRecord,
  type RoutingPolicy,
  type WorkerId,
  type WorkerLocality,
  type WorkerRegistration,
} from "./types";

export const QUEUE_SCHEMA_STATEMENTS: readonly string[] = [
  "PRAGMA journal_mode = WAL;",
  "PRAGMA synchronous = FULL;",
  "PRAGMA foreign_keys = ON;",
  `CREATE TABLE IF NOT EXISTS queue_meta (
    id INTEGER PRIMARY KEY CHECK(id = 1),
    hub_epoch INTEGER NOT NULL CHECK(hub_epoch >= 1),
    next_fencing_token INTEGER NOT NULL CHECK(next_fencing_token >= 1)
  );`,
  `CREATE TABLE IF NOT EXISTS queue_recording_policies (
    recording_id TEXT PRIMARY KEY CHECK(length(recording_id) > 0),
    audio_inference_policy TEXT NOT NULL CHECK(audio_inference_policy IN ('LocalOnly', 'CloudAllowed')),
    text_inference_policy TEXT NOT NULL CHECK(text_inference_policy IN ('LocalOnly', 'CloudAllowed')),
    mcp_visibility TEXT NOT NULL CHECK(mcp_visibility IN (
      'LocalOnly',
      'HubMcpOnly',
      'CloudMirrorEncrypted',
      'CloudMirrorPlaintext'
    )),
    policy_version INTEGER NOT NULL CHECK(policy_version >= 1),
    deleted INTEGER NOT NULL DEFAULT 0 CHECK(deleted IN (0, 1))
  );`,
  `CREATE TABLE IF NOT EXISTS queue_jobs (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    job_id TEXT NOT NULL UNIQUE CHECK(length(job_id) > 0),
    recording_id TEXT NOT NULL CHECK(length(recording_id) > 0),
    stage TEXT NOT NULL CHECK(stage IN ('Transcribe', 'Diarise', 'MatchVoiceprints', 'Embed', 'Minutes')),
    audio_inference_policy TEXT NOT NULL CHECK(audio_inference_policy IN ('LocalOnly', 'CloudAllowed')),
    text_inference_policy TEXT NOT NULL CHECK(text_inference_policy IN ('LocalOnly', 'CloudAllowed')),
    mcp_visibility TEXT NOT NULL CHECK(mcp_visibility IN (
      'LocalOnly',
      'HubMcpOnly',
      'CloudMirrorEncrypted',
      'CloudMirrorPlaintext'
    )),
    routing_json TEXT NOT NULL,
    preferred_provider_id TEXT,
    enqueued_at_ms INTEGER NOT NULL CHECK(enqueued_at_ms >= 0),
    next_artefact_revision INTEGER NOT NULL CHECK(next_artefact_revision >= 1),
    status TEXT NOT NULL CHECK(status IN ('Queued', 'Leased', 'Done', 'Failed')),
    last_fencing_token INTEGER NOT NULL DEFAULT 0 CHECK(last_fencing_token >= 0),
    lease_worker_id TEXT,
    lease_device_id TEXT,
    lease_worker_locality TEXT CHECK(lease_worker_locality IS NULL OR lease_worker_locality IN ('local', 'cloud')),
    lease_is_owner_device INTEGER CHECK(lease_is_owner_device IS NULL OR lease_is_owner_device IN (0, 1)),
    lease_bound_provider_id TEXT,
    lease_effective_locality TEXT CHECK(lease_effective_locality IS NULL OR lease_effective_locality IN ('local', 'cloud')),
    lease_fencing_token INTEGER CHECK(lease_fencing_token IS NULL OR lease_fencing_token >= 1),
    lease_epoch INTEGER CHECK(lease_epoch IS NULL OR lease_epoch >= 1),
    lease_leased_at_ms INTEGER CHECK(lease_leased_at_ms IS NULL OR lease_leased_at_ms >= 0),
    lease_expires_at_ms INTEGER CHECK(lease_expires_at_ms IS NULL OR lease_expires_at_ms >= 0),
    lease_ttl_ms INTEGER CHECK(lease_ttl_ms IS NULL OR lease_ttl_ms >= 1),
    done_worker_id TEXT,
    done_fencing_token INTEGER CHECK(done_fencing_token IS NULL OR done_fencing_token >= 1),
    done_epoch INTEGER CHECK(done_epoch IS NULL OR done_epoch >= 1),
    done_artefact_revision INTEGER CHECK(done_artefact_revision IS NULL OR done_artefact_revision >= 1),
    done_provider_id TEXT,
    done_locality TEXT CHECK(done_locality IS NULL OR done_locality IN ('local', 'cloud')),
    done_completed_at_ms INTEGER CHECK(done_completed_at_ms IS NULL OR done_completed_at_ms >= 0),
    failed_worker_id TEXT,
    failed_fencing_token INTEGER CHECK(failed_fencing_token IS NULL OR failed_fencing_token >= 1),
    failed_epoch INTEGER CHECK(failed_epoch IS NULL OR failed_epoch >= 1),
    failed_reason TEXT CHECK(failed_reason IS NULL OR failed_reason IN (
      'stage-failed:command-failed',
      'stage-failed:http-failed',
      'stage-failed:invalid-response',
      'stage-failed:secret-missing',
      'stage-failed:invalid-input',
      'stage-failed:invalid-endpoint',
      'stage-failed:unsupported-operation',
      'stage-failed:provider-not-found',
      'stage-failed:invalid-json',
      'stage-failed:invalid-schema',
      'stage-failed:duplicate-segment-id',
      'stage-failed:unknown-segment-citation',
      'stage-failed:mismatched-recording-citation',
      'stage-failed:mismatched-track-role',
      'stage-failed:invalid-citation-offset',
      'stage-failed:quote-not-in-segment',
      'stage-failed:non-monotonic-revision',
      'stage-failed:mismatched-recording',
      'stage-failed:empty-embeddings',
      'stage-failed:invalid-vector',
      'stage-failed:timeout',
      'stage-failed:aborted',
      'stage-failed:policy-violation',
      'stage-failed:policy-revoked',
      'worker-failed'
    )),
    failed_at_ms INTEGER CHECK(failed_at_ms IS NULL OR failed_at_ms >= 0),
    input_payload_json TEXT NOT NULL,
    artifact_json TEXT,
    CHECK(
      (status = 'Queued' AND lease_worker_id IS NULL AND done_worker_id IS NULL AND failed_reason IS NULL)
      OR
      (status = 'Leased' AND lease_worker_id IS NOT NULL AND lease_bound_provider_id IS NOT NULL AND lease_effective_locality IS NOT NULL AND lease_fencing_token IS NOT NULL AND lease_epoch IS NOT NULL AND lease_expires_at_ms IS NOT NULL)
      OR
      (status = 'Done' AND done_worker_id IS NOT NULL AND done_fencing_token IS NOT NULL AND done_epoch IS NOT NULL AND done_artefact_revision IS NOT NULL AND done_provider_id IS NOT NULL AND done_locality IS NOT NULL AND artifact_json IS NOT NULL)
      OR
      (status = 'Failed' AND failed_fencing_token IS NOT NULL AND failed_epoch IS NOT NULL AND failed_reason IS NOT NULL AND failed_at_ms IS NOT NULL)
    )
  );`,
  `CREATE TABLE IF NOT EXISTS minutes_revisions (
    recording_id TEXT NOT NULL CHECK(length(recording_id) > 0),
    revision INTEGER NOT NULL CHECK(revision >= 1),
    provider_id TEXT NOT NULL CHECK(length(provider_id) > 0),
    model_id TEXT NOT NULL CHECK(length(model_id) > 0),
    locality TEXT NOT NULL CHECK(locality IN ('local', 'cloud')),
    generated_at_ms INTEGER NOT NULL CHECK(generated_at_ms >= 0),
    artefact_json TEXT NOT NULL,
    PRIMARY KEY (recording_id, revision)
  );`,
];

export type SqliteQueueStoreError = QueueCoordinatorError;

export interface SqliteQueueCoordinator extends QueueCoordinator {
  readonly initialize: (
    initialEpoch?: number,
  ) => Promise<Result<void, QueueCoordinatorError>>;
}

export type SqliteQueueStore = SqliteQueueCoordinator;

function readString(row: SqlRow, key: string): string | undefined {
  const value = row[key];
  return typeof value === "string" ? value : undefined;
}

function readNumber(row: SqlRow, key: string): number | undefined {
  const value = row[key];
  return typeof value === "number" && Number.isSafeInteger(value)
    ? value
    : undefined;
}

function parseStage(value: unknown): JobStage | undefined {
  switch (value) {
    case "Transcribe":
    case "Diarise":
    case "MatchVoiceprints":
    case "Embed":
    case "Minutes":
      return value;
    default:
      return undefined;
  }
}

function parseLocality(value: unknown): WorkerLocality | undefined {
  switch (value) {
    case "local":
    case "cloud":
      return value;
    default:
      return undefined;
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseRoutingJson(raw: string): RoutingPolicy | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isPlainRecord(parsed)) {
    return undefined;
  }
  const kind = parsed["kind"];
  if (kind === "AnyEligible") {
    return { kind: "AnyEligible" };
  }
  if (kind === "Pin" && typeof parsed["deviceId"] === "string") {
    return { kind: "Pin", deviceId: parsed["deviceId"] };
  }
  if (
    kind === "Chain" &&
    Array.isArray(parsed["chain"]) &&
    typeof parsed["graceWindowMs"] === "number" &&
    Number.isSafeInteger(parsed["graceWindowMs"])
  ) {
    const chain: string[] = [];
    for (const item of parsed["chain"]) {
      if (typeof item !== "string") return undefined;
      chain.push(item);
    }
    return {
      kind: "Chain",
      chain,
      graceWindowMs: parsed["graceWindowMs"],
    };
  }
  return undefined;
}

function decodeJobRow(row: SqlRow): Result<QueueJob, QueueCoordinatorError> {
  const jobId = readString(row, "job_id");
  const recordingId = readString(row, "recording_id");
  const stage = parseStage(row["stage"]);
  const policyRes = parseRecordingPolicy({
    inference: {
      audio: row["audio_inference_policy"],
      text: row["text_inference_policy"],
    },
    visibility: row["mcp_visibility"],
  });
  const routingRaw = readString(row, "routing_json");
  const routing =
    routingRaw !== undefined ? parseRoutingJson(routingRaw) : undefined;
  const preferredProviderId = readString(row, "preferred_provider_id");
  const enqueuedAtMs = readNumber(row, "enqueued_at_ms");
  const nextArtefactRevision = readNumber(row, "next_artefact_revision");
  const status = readString(row, "status");
  const lastFencingToken = readNumber(row, "last_fencing_token");

  if (
    jobId === undefined ||
    recordingId === undefined ||
    stage === undefined ||
    !policyRes.ok ||
    routing === undefined ||
    enqueuedAtMs === undefined ||
    nextArtefactRevision === undefined ||
    status === undefined ||
    lastFencingToken === undefined
  ) {
    return err({
      kind: "corrupt-queue-row",
      message: "Invalid queue_jobs base columns",
    });
  }

  let state: JobLifecycle;
  if (status === "Queued") {
    state = { status: "Queued", lastFencingToken };
  } else if (status === "Leased") {
    const workerIdRes = parseWorkerId(row["lease_worker_id"]);
    const deviceId = readString(row, "lease_device_id");
    const workerLocality = parseLocality(row["lease_worker_locality"]);
    const ownerFlag = readNumber(row, "lease_is_owner_device");
    const boundProviderId = readString(row, "lease_bound_provider_id");
    const effectiveLocality = parseLocality(row["lease_effective_locality"]);
    const fencingToken = readNumber(row, "lease_fencing_token");
    const epoch = readNumber(row, "lease_epoch");
    const leasedAtMs = readNumber(row, "lease_leased_at_ms");
    const expiresAtMs = readNumber(row, "lease_expires_at_ms");
    const leaseTtlMs = readNumber(row, "lease_ttl_ms");
    if (
      !workerIdRes.ok ||
      deviceId === undefined ||
      workerLocality === undefined ||
      (ownerFlag !== 0 && ownerFlag !== 1) ||
      boundProviderId === undefined ||
      effectiveLocality === undefined ||
      fencingToken === undefined ||
      epoch === undefined ||
      leasedAtMs === undefined ||
      expiresAtMs === undefined ||
      leaseTtlMs === undefined
    ) {
      return err({
        kind: "corrupt-queue-row",
        message: "Invalid Leased row in queue_jobs",
      });
    }
    state = {
      status: "Leased",
      workerId: workerIdRes.value,
      deviceId,
      workerLocality,
      isOwnerDevice: ownerFlag === 1,
      boundProviderId,
      effectiveLocality,
      fencingToken,
      epoch,
      leasedAtMs,
      expiresAtMs,
      leaseTtlMs,
    };
  } else if (status === "Done") {
    const workerIdRes = parseWorkerId(row["done_worker_id"]);
    const fencingToken = readNumber(row, "done_fencing_token");
    const epoch = readNumber(row, "done_epoch");
    const artefactRevision = readNumber(row, "done_artefact_revision");
    const providerId = readString(row, "done_provider_id");
    const artefactLocality = parseLocality(row["done_locality"]);
    const completedAtMs = readNumber(row, "done_completed_at_ms");
    if (
      !workerIdRes.ok ||
      fencingToken === undefined ||
      epoch === undefined ||
      artefactRevision === undefined ||
      providerId === undefined ||
      artefactLocality === undefined ||
      completedAtMs === undefined
    ) {
      return err({
        kind: "corrupt-queue-row",
        message: "Invalid Done row in queue_jobs",
      });
    }
    state = {
      status: "Done",
      workerId: workerIdRes.value,
      fencingToken,
      epoch,
      artefactRevision,
      providerId,
      artefactLocality,
      completedAtMs,
    };
  } else if (status === "Failed") {
    const rawFailedWorker = row["failed_worker_id"];
    let failedWorkerId: WorkerId | undefined;
    if (rawFailedWorker !== null && rawFailedWorker !== undefined) {
      const parsed = parseWorkerId(rawFailedWorker);
      if (!parsed.ok) {
        return err({
          kind: "corrupt-queue-row",
          message: "Invalid failed_worker_id in queue_jobs",
        });
      }
      failedWorkerId = parsed.value;
    }
    const fencingToken = readNumber(row, "failed_fencing_token");
    const epoch = readNumber(row, "failed_epoch");
    const reason = readString(row, "failed_reason");
    const failedAtMs = readNumber(row, "failed_at_ms");
    if (
      fencingToken === undefined ||
      epoch === undefined ||
      reason === undefined ||
      !isFailureReasonCode(reason) ||
      failedAtMs === undefined
    ) {
      return err({
        kind: "corrupt-queue-row",
        message: "Invalid Failed row in queue_jobs",
      });
    }
    state = {
      status: "Failed",
      workerId: failedWorkerId,
      fencingToken,
      epoch,
      reason,
      failedAtMs,
    };
  } else {
    return err({
      kind: "corrupt-queue-row",
      message: "Unknown queue_jobs status",
    });
  }

  return ok({
    jobId,
    recordingId,
    stage,
    policy: policyRes.value,
    routing,
    preferredProviderId,
    enqueuedAtMs,
    nextArtefactRevision,
    state,
  });
}

async function loadStateWithExecutor(
  exec: SqlExecutor,
): Promise<Result<QueueState, QueueCoordinatorError>> {
  const metaRes = await exec.get(
    `SELECT hub_epoch, next_fencing_token FROM queue_meta WHERE id = 1`,
  );
  if (!metaRes.ok) return metaRes;
  if (metaRes.value === undefined) {
    return err({
      kind: "corrupt-queue-row",
      message: "queue_meta singleton row missing",
    });
  }
  const hubEpoch = readNumber(metaRes.value, "hub_epoch");
  const nextFencingToken = readNumber(metaRes.value, "next_fencing_token");
  if (hubEpoch === undefined || nextFencingToken === undefined) {
    return err({
      kind: "corrupt-queue-row",
      message: "Invalid queue_meta row",
    });
  }

  const policyRowsRes = await exec.all(
    `SELECT recording_id, audio_inference_policy, text_inference_policy, mcp_visibility, policy_version
     FROM queue_recording_policies`,
  );
  if (!policyRowsRes.ok) return policyRowsRes;

  const recordingPolicies: Record<string, RecordingPolicyRecord> =
    Object.create(null);
  for (const row of policyRowsRes.value) {
    const recId = readString(row, "recording_id");
    const policyVersion = readNumber(row, "policy_version");
    const policyRes = parseRecordingPolicy({
      inference: {
        audio: row["audio_inference_policy"],
        text: row["text_inference_policy"],
      },
      visibility: row["mcp_visibility"],
    });
    if (recId === undefined || policyVersion === undefined || !policyRes.ok) {
      return err({
        kind: "corrupt-queue-row",
        message: "Invalid queue_recording_policies row",
      });
    }
    recordingPolicies[recId] = {
      policy: policyRes.value,
      policyVersion,
    };
  }

  const rowsRes = await exec.all(
    `SELECT
       job_id, recording_id, stage,
       audio_inference_policy, text_inference_policy, mcp_visibility,
       routing_json, preferred_provider_id, enqueued_at_ms, next_artefact_revision,
       status, last_fencing_token,
       lease_worker_id, lease_device_id, lease_worker_locality, lease_is_owner_device,
       lease_bound_provider_id, lease_effective_locality, lease_fencing_token,
       lease_epoch, lease_leased_at_ms, lease_expires_at_ms, lease_ttl_ms,
       done_worker_id, done_fencing_token, done_epoch, done_artefact_revision,
       done_provider_id, done_locality, done_completed_at_ms,
       failed_worker_id, failed_fencing_token, failed_epoch, failed_reason, failed_at_ms
     FROM queue_jobs ORDER BY seq ASC`,
  );
  if (!rowsRes.ok) return rowsRes;

  const jobs: Record<string, QueueJob> = Object.create(null);
  const jobOrder: string[] = [];
  for (const row of rowsRes.value) {
    const decoded = decodeJobRow(row);
    if (!decoded.ok) return decoded;
    jobs[decoded.value.jobId] = decoded.value;
    jobOrder.push(decoded.value.jobId);
  }

  return ok({
    hubEpoch,
    nextFencingToken,
    recordingPolicies,
    jobs,
    jobOrder,
  });
}

async function loadMinutesHistoryWithExecutor(
  exec: SqlExecutor,
  recordingId: string,
): Promise<Result<readonly MinutesArtefact[], QueueCoordinatorError>> {
  const rowsRes = await exec.all(
    `SELECT artefact_json FROM minutes_revisions WHERE recording_id = ? ORDER BY revision ASC`,
    [recordingId],
  );
  if (!rowsRes.ok) return rowsRes;

  const history: MinutesArtefact[] = [];
  for (const row of rowsRes.value) {
    const raw = readString(row, "artefact_json");
    if (raw === undefined) {
      return err({
        kind: "corrupt-queue-row",
        message: "Missing artefact_json in minutes_revisions",
      });
    }
    try {
      const parsed: unknown = JSON.parse(raw);
      const decoded = Schema.decodeUnknownSync(MinutesArtefactSchema)(parsed);
      history.push(decoded);
    } catch {
      return err({
        kind: "corrupt-queue-row",
        message: "Corrupt minutes_revisions JSON",
      });
    }
  }
  return ok(history);
}

async function persistPolicyUpsert(
  exec: SqlExecutor,
  recordingId: string,
  record: RecordingPolicyRecord,
  deleted = false,
): Promise<Result<void, QueueCoordinatorError>> {
  const res = await exec.run(
    `INSERT INTO queue_recording_policies (
       recording_id, audio_inference_policy, text_inference_policy, mcp_visibility, policy_version, deleted
     ) VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(recording_id) DO UPDATE SET
       audio_inference_policy = excluded.audio_inference_policy,
       text_inference_policy = excluded.text_inference_policy,
       mcp_visibility = excluded.mcp_visibility,
       policy_version = excluded.policy_version,
       deleted = excluded.deleted`,
    [
      recordingId,
      record.policy.inference.audio,
      record.policy.inference.text,
      record.policy.visibility,
      record.policyVersion,
      deleted ? 1 : 0,
    ],
  );
  return res.ok ? ok(undefined) : res;
}

async function persistJobUpdate(
  exec: SqlExecutor,
  job: QueueJob,
  artifactJson?: string | null,
): Promise<Result<void, QueueCoordinatorError>> {
  const s = job.state;
  const lastFencingToken =
    s.status === "Queued" ? s.lastFencingToken : s.fencingToken;

  const res = await exec.run(
    `UPDATE queue_jobs SET
       audio_inference_policy = ?,
       text_inference_policy = ?,
       mcp_visibility = ?,
       enqueued_at_ms = ?,
       next_artefact_revision = ?,
       status = ?,
       last_fencing_token = ?,
       lease_worker_id = ?,
       lease_device_id = ?,
       lease_worker_locality = ?,
       lease_is_owner_device = ?,
       lease_bound_provider_id = ?,
       lease_effective_locality = ?,
       lease_fencing_token = ?,
       lease_epoch = ?,
       lease_leased_at_ms = ?,
       lease_expires_at_ms = ?,
       lease_ttl_ms = ?,
       done_worker_id = ?,
       done_fencing_token = ?,
       done_epoch = ?,
       done_artefact_revision = ?,
       done_provider_id = ?,
       done_locality = ?,
       done_completed_at_ms = ?,
       failed_worker_id = ?,
       failed_fencing_token = ?,
       failed_epoch = ?,
       failed_reason = ?,
       failed_at_ms = ?,
       artifact_json = COALESCE(?, artifact_json)
     WHERE job_id = ?`,
    [
      job.policy.inference.audio,
      job.policy.inference.text,
      job.policy.visibility,
      job.enqueuedAtMs,
      job.nextArtefactRevision,
      s.status,
      lastFencingToken,
      s.status === "Leased" ? s.workerId : null,
      s.status === "Leased" ? s.deviceId : null,
      s.status === "Leased" ? s.workerLocality : null,
      s.status === "Leased" ? (s.isOwnerDevice ? 1 : 0) : null,
      s.status === "Leased" ? s.boundProviderId : null,
      s.status === "Leased" ? s.effectiveLocality : null,
      s.status === "Leased" ? s.fencingToken : null,
      s.status === "Leased" ? s.epoch : null,
      s.status === "Leased" ? s.leasedAtMs : null,
      s.status === "Leased" ? s.expiresAtMs : null,
      s.status === "Leased" ? s.leaseTtlMs : null,
      s.status === "Done" ? s.workerId : null,
      s.status === "Done" ? s.fencingToken : null,
      s.status === "Done" ? s.epoch : null,
      s.status === "Done" ? s.artefactRevision : null,
      s.status === "Done" ? s.providerId : null,
      s.status === "Done" ? s.artefactLocality : null,
      s.status === "Done" ? s.completedAtMs : null,
      s.status === "Failed" ? (s.workerId ?? null) : null,
      s.status === "Failed" ? s.fencingToken : null,
      s.status === "Failed" ? s.epoch : null,
      s.status === "Failed" ? s.reason : null,
      s.status === "Failed" ? s.failedAtMs : null,
      artifactJson ?? null,
      job.jobId,
    ],
  );
  return res.ok ? ok(undefined) : res;
}

async function persistMetaUpdate(
  exec: SqlExecutor,
  state: QueueState,
): Promise<Result<void, QueueCoordinatorError>> {
  const res = await exec.run(
    `UPDATE queue_meta SET hub_epoch = ?, next_fencing_token = ? WHERE id = 1`,
    [state.hubEpoch, state.nextFencingToken],
  );
  return res.ok ? ok(undefined) : res;
}

async function listExistingQueueTables(
  exec: SqlExecutor,
): Promise<Result<ReadonlySet<string>, QueueCoordinatorError>> {
  const res = await exec.all(
    `SELECT name FROM sqlite_master
     WHERE type = 'table'
       AND name IN ('queue_recording_policies', 'queue_jobs', 'minutes_revisions', 'recordings')`,
  );
  if (!res.ok) return res;
  const names = new Set<string>();
  for (const row of res.value) {
    const name = readString(row, "name");
    if (name !== undefined) {
      names.add(name);
    }
  }
  return ok(names);
}

async function ensureQueueDeletedColumnTx(
  exec: SqlExecutor,
): Promise<Result<void, QueueCoordinatorError>> {
  const colsRes = await exec.all(`PRAGMA table_info(queue_recording_policies)`);
  if (!colsRes.ok) return colsRes;
  if (
    colsRes.value.length > 0 &&
    !colsRes.value.some((col) => col["name"] === "deleted")
  ) {
    const alterRes = await exec.exec(
      `ALTER TABLE queue_recording_policies ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0 CHECK(deleted IN (0, 1));`,
    );
    if (!alterRes.ok) return alterRes;
  }
  return ok(undefined);
}

function policiesMatch(left: RecordingPolicy, right: RecordingPolicy): boolean {
  return (
    left.inference.audio === right.inference.audio &&
    left.inference.text === right.inference.text &&
    left.visibility === right.visibility
  );
}

function visibilityRank(visibility: McpVisibility): number {
  switch (visibility) {
    case "LocalOnly":
      return 0;
    case "HubMcpOnly":
      return 1;
    case "CloudMirrorEncrypted":
      return 2;
    case "CloudMirrorPlaintext":
      return 3;
    default: {
      const exhaustive: never = visibility;
      return exhaustive;
    }
  }
}

function mergeStagePolicyConservatively(
  left: StageInferencePolicy,
  right: StageInferencePolicy,
): StageInferencePolicy {
  return left === "LocalOnly" || right === "LocalOnly"
    ? "LocalOnly"
    : "CloudAllowed";
}

function mergePolicyConservatively(
  left: RecordingPolicy,
  right: RecordingPolicy,
): RecordingPolicy {
  return {
    inference: {
      audio: mergeStagePolicyConservatively(
        left.inference.audio,
        right.inference.audio,
      ),
      text: mergeStagePolicyConservatively(
        left.inference.text,
        right.inference.text,
      ),
    },
    visibility:
      visibilityRank(left.visibility) <= visibilityRank(right.visibility)
        ? left.visibility
        : right.visibility,
  };
}

async function syncQueueJobsPolicyTx(
  exec: SqlExecutor,
  recordingId: string,
  policy: RecordingPolicy,
): Promise<Result<void, QueueCoordinatorError>> {
  const rowsRes = await exec.all(
    `SELECT
       job_id, recording_id, stage,
       audio_inference_policy, text_inference_policy, mcp_visibility,
       routing_json, preferred_provider_id, enqueued_at_ms, next_artefact_revision,
       status, last_fencing_token,
       lease_worker_id, lease_device_id, lease_worker_locality, lease_is_owner_device,
       lease_bound_provider_id, lease_effective_locality, lease_fencing_token,
       lease_epoch, lease_leased_at_ms, lease_expires_at_ms, lease_ttl_ms,
       done_worker_id, done_fencing_token, done_epoch, done_artefact_revision,
       done_provider_id, done_locality, done_completed_at_ms,
       failed_worker_id, failed_fencing_token, failed_epoch, failed_reason, failed_at_ms
     FROM queue_jobs WHERE recording_id = ? ORDER BY seq ASC`,
    [recordingId],
  );
  if (!rowsRes.ok) return rowsRes;

  for (const row of rowsRes.value) {
    const decoded = decodeJobRow(row);
    if (!decoded.ok) return decoded;
    const job = decoded.value;
    const updatedBase: QueueJob = { ...job, policy };
    const shouldCancelLease =
      job.state.status === "Leased" &&
      !isLocalityAllowedForJob(
        updatedBase,
        job.state.effectiveLocality,
        job.state.isOwnerDevice,
      );
    if (!shouldCancelLease && policiesMatch(job.policy, policy)) {
      continue;
    }
    const nextJob: QueueJob = {
      ...updatedBase,
      state:
        shouldCancelLease && job.state.status === "Leased"
          ? {
              status: "Queued",
              lastFencingToken: job.state.fencingToken,
            }
          : job.state,
    };
    const persisted = await persistJobUpdate(exec, nextJob);
    if (!persisted.ok) return persisted;
  }
  return ok(undefined);
}

export async function syncRecordingPolicyInQueueTx(
  exec: SqlExecutor,
  recordingId: string,
  policy: RecordingPolicy,
  policyVersion?: number,
): Promise<Result<void, QueueCoordinatorError>> {
  if (recordingId.trim().length === 0) {
    return err({ kind: "invalid-job-input", field: "recordingId" });
  }
  if (!parseRecordingPolicy(policy).ok) {
    return err({ kind: "invalid-job-input", field: "policy" });
  }
  const tablesRes = await listExistingQueueTables(exec);
  if (!tablesRes.ok) return tablesRes;
  const tables = tablesRes.value;

  if (tables.has("queue_recording_policies")) {
    const colRes = await ensureQueueDeletedColumnTx(exec);
    if (!colRes.ok) return colRes;
    const existingRes = await exec.get(
      `SELECT policy_version FROM queue_recording_policies WHERE recording_id = ?`,
      [recordingId],
    );
    if (!existingRes.ok) return existingRes;
    const existingVersion =
      existingRes.value !== undefined
        ? readNumber(existingRes.value, "policy_version")
        : undefined;
    const nextVersion = Math.max(
      policyVersion !== undefined &&
        Number.isSafeInteger(policyVersion) &&
        policyVersion >= 1
        ? policyVersion
        : 1,
      (existingVersion ?? 0) + 1,
    );
    const saved = await persistPolicyUpsert(
      exec,
      recordingId,
      {
        policy,
        policyVersion: nextVersion,
      },
      false,
    );
    if (!saved.ok) return saved;
  }

  if (tables.has("queue_jobs")) {
    const syncedJobs = await syncQueueJobsPolicyTx(exec, recordingId, policy);
    if (!syncedJobs.ok) return syncedJobs;
  }

  return ok(undefined);
}

export async function revokeDeletedRecordingInQueueTx(
  exec: SqlExecutor,
  recordingId: string,
): Promise<Result<void, QueueCoordinatorError>> {
  if (recordingId.trim().length === 0) {
    return err({ kind: "invalid-job-input", field: "recordingId" });
  }
  const tablesRes = await listExistingQueueTables(exec);
  if (!tablesRes.ok) return tablesRes;
  const tables = tablesRes.value;

  if (tables.has("queue_jobs")) {
    const deletedJobs = await exec.run(
      `DELETE FROM queue_jobs WHERE recording_id = ?`,
      [recordingId],
    );
    if (!deletedJobs.ok) return deletedJobs;
  }

  if (tables.has("minutes_revisions")) {
    const deletedMinutes = await exec.run(
      `DELETE FROM minutes_revisions WHERE recording_id = ?`,
      [recordingId],
    );
    if (!deletedMinutes.ok) return deletedMinutes;
  }

  if (tables.has("queue_recording_policies")) {
    const colRes = await ensureQueueDeletedColumnTx(exec);
    if (!colRes.ok) return colRes;
    const existingRes = await exec.get(
      `SELECT policy_version FROM queue_recording_policies WHERE recording_id = ?`,
      [recordingId],
    );
    if (!existingRes.ok) return existingRes;
    const existingVersion =
      existingRes.value !== undefined
        ? readNumber(existingRes.value, "policy_version")
        : undefined;
    const saved = await persistPolicyUpsert(
      exec,
      recordingId,
      {
        policy: DEFAULT_RECORDING_POLICY,
        policyVersion: (existingVersion ?? 0) + 1,
      },
      true,
    );
    if (!saved.ok) return saved;
  }

  return ok(undefined);
}

async function reconcileRecordingWithVaultTx(
  exec: SqlExecutor,
  recordingId: string,
): Promise<Result<"live" | "deleted" | "unmanaged", QueueCoordinatorError>> {
  const tablesRes = await listExistingQueueTables(exec);
  if (!tablesRes.ok) return tablesRes;
  const tables = tablesRes.value;

  let existingPolicy: RecordingPolicy | undefined;
  let existingVersion: number | undefined;
  let existingDeleted = false;
  if (tables.has("queue_recording_policies")) {
    const colRes = await ensureQueueDeletedColumnTx(exec);
    if (!colRes.ok) return colRes;
    const qRowRes = await exec.get(
      `SELECT audio_inference_policy, text_inference_policy, mcp_visibility, policy_version, deleted
       FROM queue_recording_policies
       WHERE recording_id = ?`,
      [recordingId],
    );
    if (!qRowRes.ok) return qRowRes;
    if (qRowRes.value !== undefined) {
      const parsed = parseRecordingPolicy({
        inference: {
          audio: qRowRes.value["audio_inference_policy"],
          text: qRowRes.value["text_inference_policy"],
        },
        visibility: qRowRes.value["mcp_visibility"],
      });
      const ver = readNumber(qRowRes.value, "policy_version");
      const delFlag = readNumber(qRowRes.value, "deleted");
      if (!parsed.ok || ver === undefined || (delFlag !== 0 && delFlag !== 1)) {
        return err({
          kind: "corrupt-queue-row",
          message: "Invalid queue_recording_policies row",
        });
      }
      existingPolicy = parsed.value;
      existingVersion = ver;
      existingDeleted = delFlag === 1;
    }
  }

  if (existingDeleted) {
    if (tables.has("queue_jobs")) {
      const purged = await exec.run(
        `DELETE FROM queue_jobs WHERE recording_id = ?`,
        [recordingId],
      );
      if (!purged.ok) return purged;
    }
    if (tables.has("minutes_revisions")) {
      const purged = await exec.run(
        `DELETE FROM minutes_revisions WHERE recording_id = ?`,
        [recordingId],
      );
      if (!purged.ok) return purged;
    }
    return ok("deleted");
  }

  if (!tables.has("recordings")) {
    return ok("unmanaged");
  }

  const recRowRes = await exec.get(
    `SELECT audio_inference_policy, text_inference_policy, mcp_visibility, policy_version
     FROM recordings
     WHERE recording_id = ?`,
    [recordingId],
  );
  if (!recRowRes.ok) return recRowRes;
  if (recRowRes.value === undefined) {
    const revoked = await revokeDeletedRecordingInQueueTx(exec, recordingId);
    if (!revoked.ok) return revoked;
    return ok("deleted");
  }

  const livePolicyRes = parseRecordingPolicy({
    inference: {
      audio: recRowRes.value["audio_inference_policy"],
      text: recRowRes.value["text_inference_policy"],
    },
    visibility: recRowRes.value["mcp_visibility"],
  });
  const liveVersion = readNumber(recRowRes.value, "policy_version");
  if (!livePolicyRes.ok || liveVersion === undefined || liveVersion < 1) {
    return err({
      kind: "corrupt-queue-row",
      message: "Invalid recordings policy row",
    });
  }
  const livePolicy = livePolicyRes.value;
  let authoritativePolicy: RecordingPolicy;
  let authoritativeVersion: number;
  let needsPolicyUpsert: boolean;

  if (existingPolicy === undefined || existingVersion === undefined) {
    authoritativePolicy = livePolicy;
    authoritativeVersion = liveVersion;
    needsPolicyUpsert = true;
  } else if (existingVersion > liveVersion) {
    authoritativePolicy = existingPolicy;
    authoritativeVersion = existingVersion;
    needsPolicyUpsert = false;
  } else if (existingVersion === liveVersion) {
    authoritativePolicy = mergePolicyConservatively(existingPolicy, livePolicy);
    authoritativeVersion = existingVersion;
    needsPolicyUpsert = !policiesMatch(existingPolicy, authoritativePolicy);
  } else {
    authoritativePolicy = livePolicy;
    authoritativeVersion = liveVersion;
    needsPolicyUpsert =
      !policiesMatch(existingPolicy, livePolicy) ||
      existingVersion < liveVersion;
  }

  if (tables.has("queue_recording_policies") && needsPolicyUpsert) {
    const saved = await persistPolicyUpsert(
      exec,
      recordingId,
      {
        policy: authoritativePolicy,
        policyVersion: authoritativeVersion,
      },
      false,
    );
    if (!saved.ok) return saved;
  }

  if (tables.has("queue_jobs")) {
    const synced = await syncQueueJobsPolicyTx(
      exec,
      recordingId,
      authoritativePolicy,
    );
    if (!synced.ok) return synced;
  }

  return ok("live");
}

async function reconcileAllQueuedRecordingsWithVaultTx(
  exec: SqlExecutor,
): Promise<Result<void, QueueCoordinatorError>> {
  const recIds = new Set<string>();
  const jobRowsRes = await exec.all(
    `SELECT DISTINCT recording_id FROM queue_jobs`,
  );
  if (!jobRowsRes.ok) return jobRowsRes;
  for (const row of jobRowsRes.value) {
    const id = readString(row, "recording_id");
    if (id !== undefined) recIds.add(id);
  }
  const policyRowsRes = await exec.all(
    `SELECT recording_id FROM queue_recording_policies`,
  );
  if (!policyRowsRes.ok) return policyRowsRes;
  for (const row of policyRowsRes.value) {
    const id = readString(row, "recording_id");
    if (id !== undefined) recIds.add(id);
  }
  const tablesRes = await listExistingQueueTables(exec);
  if (!tablesRes.ok) return tablesRes;
  if (tablesRes.value.has("recordings")) {
    const liveRowsRes = await exec.all(`SELECT recording_id FROM recordings`);
    if (!liveRowsRes.ok) return liveRowsRes;
    for (const row of liveRowsRes.value) {
      const id = readString(row, "recording_id");
      if (id !== undefined) recIds.add(id);
    }
  }
  for (const recordingId of recIds) {
    const res = await reconcileRecordingWithVaultTx(exec, recordingId);
    if (!res.ok) return res;
  }
  return ok(undefined);
}

async function reconcileJobRecordingWithVaultTx(
  exec: SqlExecutor,
  jobId: string,
): Promise<Result<void, QueueCoordinatorError>> {
  const rowRes = await exec.get(
    `SELECT recording_id, stage FROM queue_jobs WHERE job_id = ?`,
    [jobId],
  );
  if (!rowRes.ok) return rowRes;
  if (rowRes.value === undefined) return ok(undefined);
  const recordingId = readString(rowRes.value, "recording_id");
  const stage = parseStage(rowRes.value["stage"]);
  if (recordingId === undefined || stage === undefined) {
    return err({
      kind: "corrupt-queue-row",
      message: "Invalid queue_jobs recording reference",
    });
  }
  const status = await reconcileRecordingWithVaultTx(exec, recordingId);
  if (!status.ok) return status;
  if (status.value === "deleted") {
    return err({
      kind: "policy-violation",
      jobId,
      stage,
      inferenceStage: stageInferenceClass(stage),
      reason: "Recording does not exist or was deleted",
    });
  }
  return ok(undefined);
}

export function createSqliteQueueCoordinator(
  sql: SqlAdapter,
): SqliteQueueCoordinator {
  return {
    async initialize(
      initialEpoch = 1,
    ): Promise<Result<void, QueueCoordinatorError>> {
      for (const statement of QUEUE_SCHEMA_STATEMENTS) {
        const res = await sql.exec(statement);
        if (!res.ok) return res;
      }
      const epoch =
        Number.isSafeInteger(initialEpoch) && initialEpoch >= 1
          ? initialEpoch
          : 1;
      return sql.transaction<void, QueueCoordinatorError>(async (tx) => {
        const colRes = await ensureQueueDeletedColumnTx(tx);
        if (!colRes.ok) return colRes;
        const seed = await tx.run(
          `INSERT INTO queue_meta (id, hub_epoch, next_fencing_token) VALUES (1, ?, 1) ON CONFLICT(id) DO NOTHING`,
          [epoch],
        );
        if (!seed.ok) return seed;
        return reconcileAllQueuedRecordingsWithVaultTx(tx);
      });
    },

    async getState(): Promise<Result<QueueState, QueueCoordinatorError>> {
      return sql.transaction((tx) => loadStateWithExecutor(tx));
    },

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
      const payloadJson = serializeStageJobInput(sanitized.value);

      return sql.transaction<QueueState, QueueCoordinatorError>(async (tx) => {
        const vaultStatus = await reconcileRecordingWithVaultTx(
          tx,
          input.recordingId,
        );
        if (!vaultStatus.ok) return vaultStatus;
        if (vaultStatus.value === "deleted") {
          return err({
            kind: "policy-violation",
            jobId: input.jobId,
            stage: input.stage,
            inferenceStage: stageInferenceClass(input.stage),
            reason: "Recording does not exist or was deleted",
          });
        }
        const loaded = await loadStateWithExecutor(tx);
        if (!loaded.ok) return loaded;
        const next = enqueueJob(loaded.value, input);
        if (!next.ok) return next;
        const job = getQueueJob(next.value, input.jobId);
        if (job === undefined) {
          return err({
            kind: "corrupt-queue-row",
            message: "Enqueued job missing from state",
          });
        }
        const policyRecord = getRecordingPolicy(next.value, job.recordingId);
        if (policyRecord !== undefined) {
          const policySaved = await persistPolicyUpsert(
            tx,
            job.recordingId,
            policyRecord,
            false,
          );
          if (!policySaved.ok) return policySaved;
        }
        const inserted = await tx.run(
          `INSERT INTO queue_jobs (
             job_id, recording_id, stage,
             audio_inference_policy, text_inference_policy, mcp_visibility,
             routing_json, preferred_provider_id, enqueued_at_ms, next_artefact_revision,
             status, last_fencing_token, input_payload_json
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Queued', 0, ?)`,
          [
            job.jobId,
            job.recordingId,
            job.stage,
            job.policy.inference.audio,
            job.policy.inference.text,
            job.policy.visibility,
            JSON.stringify(job.routing),
            job.preferredProviderId ?? null,
            job.enqueuedAtMs,
            job.nextArtefactRevision,
            payloadJson,
          ],
        );
        if (!inserted.ok) return inserted;
        return ok(next.value);
      });
    },

    async leaseNext(
      worker: WorkerRegistration,
      nowMs: number,
    ): Promise<Result<JobLease | undefined, QueueCoordinatorError>> {
      return sql.transaction<JobLease | undefined, QueueCoordinatorError>(
        async (tx) => {
          const synced = await reconcileAllQueuedRecordingsWithVaultTx(tx);
          if (!synced.ok) return synced;
          const loaded = await loadStateWithExecutor(tx);
          if (!loaded.ok) return loaded;
          const leased = leaseNextJob(loaded.value, worker, nowMs);
          if (!leased.ok) return leased;

          let nextState = leased.value.state;
          let lease = leased.value.lease;
          if (lease !== undefined && lease.job.stage === "Minutes") {
            const historyRes = await loadMinutesHistoryWithExecutor(
              tx,
              lease.job.recordingId,
            );
            if (!historyRes.ok) return historyRes;
            const expectedRevision = nextMinutesRevisionFromHistory(
              historyRes.value,
            );
            if (lease.job.nextArtefactRevision !== expectedRevision) {
              nextState = withQueueJobRevision(
                nextState,
                lease.job.jobId,
                expectedRevision,
              );
              lease = {
                ...lease,
                job: {
                  ...lease.job,
                  nextArtefactRevision: expectedRevision,
                },
              };
            }
          }

          const metaUpdate = await persistMetaUpdate(tx, nextState);
          if (!metaUpdate.ok) return metaUpdate;

          for (const jobId of nextState.jobOrder) {
            const before = getQueueJob(loaded.value, jobId);
            const after = getQueueJob(nextState, jobId);
            if (after !== undefined && before !== after) {
              const updated = await persistJobUpdate(tx, after);
              if (!updated.ok) return updated;
            }
          }
          return ok(lease);
        },
      );
    },

    async heartbeat(
      jobId: string,
      workerId: WorkerId,
      epoch: number,
      fencingToken: number,
      nowMs: number,
    ): Promise<Result<void, QueueCoordinatorError>> {
      return sql.transaction<void, QueueCoordinatorError>(async (tx) => {
        const reconciled = await reconcileJobRecordingWithVaultTx(tx, jobId);
        if (!reconciled.ok) return reconciled;
        const loaded = await loadStateWithExecutor(tx);
        if (!loaded.ok) return loaded;
        const next = heartbeatLease(
          loaded.value,
          jobId,
          workerId,
          epoch,
          fencingToken,
          nowMs,
        );
        if (!next.ok) return next;
        const updatedJob = getQueueJob(next.value, jobId);
        if (updatedJob === undefined) {
          return err({ kind: "job-not-found", jobId });
        }
        return persistJobUpdate(tx, updatedJob);
      });
    },

    async assertLeaseAuthorized(
      jobId: string,
      workerId: WorkerId,
      epoch: number,
      fencingToken: number,
      nowMs: number,
    ): Promise<Result<void, QueueCoordinatorError>> {
      return sql.transaction<void, QueueCoordinatorError>(async (tx) => {
        const reconciled = await reconcileJobRecordingWithVaultTx(tx, jobId);
        if (!reconciled.ok) return reconciled;
        const loaded = await loadStateWithExecutor(tx);
        if (!loaded.ok) return loaded;
        const auth = assertLeaseAuthorizedForDispatch(
          loaded.value,
          jobId,
          workerId,
          epoch,
          fencingToken,
          nowMs,
        );
        return auth.ok ? ok(undefined) : auth;
      });
    },

    async getAuthorizedJobInput(
      jobId: string,
      workerId: WorkerId,
      epoch: number,
      fencingToken: number,
      nowMs: number,
    ): Promise<Result<StageJobInput, QueueCoordinatorError>> {
      return sql.transaction<StageJobInput, QueueCoordinatorError>(
        async (tx) => {
          const reconciled = await reconcileJobRecordingWithVaultTx(tx, jobId);
          if (!reconciled.ok) return reconciled;
          const loaded = await loadStateWithExecutor(tx);
          if (!loaded.ok) return loaded;
          const auth = assertLeaseAuthorizedForDispatch(
            loaded.value,
            jobId,
            workerId,
            epoch,
            fencingToken,
            nowMs,
          );
          if (!auth.ok) return auth;

          const rowRes = await tx.get(
            `SELECT input_payload_json FROM queue_jobs WHERE job_id = ?`,
            [jobId],
          );
          if (!rowRes.ok) return rowRes;
          const rawJson =
            rowRes.value !== undefined
              ? readString(rowRes.value, "input_payload_json")
              : undefined;
          if (rawJson === undefined) {
            return err({
              kind: "corrupt-queue-row",
              message: "Missing input_payload_json",
            });
          }
          return deserializeStageJobInput(
            auth.value.job.stage,
            auth.value.job.recordingId,
            rawJson,
          );
        },
      );
    },

    async getMinutesHistory(
      recordingId: string,
    ): Promise<Result<readonly MinutesArtefact[], QueueCoordinatorError>> {
      return sql.transaction((tx) =>
        loadMinutesHistoryWithExecutor(tx, recordingId),
      );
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
      return sql.transaction<
        { readonly artefactRevision: number },
        QueueCoordinatorError
      >(async (tx) => {
        const reconciled = await reconcileJobRecordingWithVaultTx(tx, jobId);
        if (!reconciled.ok) return reconciled;
        const loaded = await loadStateWithExecutor(tx);
        if (!loaded.ok) return loaded;

        const auth = assertLeaseAuthorizedForDispatch(
          loaded.value,
          jobId,
          workerId,
          epoch,
          fencingToken,
          nowMs,
        );
        if (!auth.ok) {
          const preCheck = commitJobResult(
            loaded.value,
            jobId,
            workerId,
            epoch,
            fencingToken,
            payload,
            nowMs,
          );
          return preCheck.ok ? auth : preCheck;
        }

        const priorMinutesRes = await loadMinutesHistoryWithExecutor(
          tx,
          auth.value.job.recordingId,
        );
        if (!priorMinutesRes.ok) return priorMinutesRes;

        const inputRowRes = await tx.get(
          `SELECT input_payload_json FROM queue_jobs WHERE job_id = ?`,
          [jobId],
        );
        if (!inputRowRes.ok) return inputRowRes;
        const rawInputJson =
          inputRowRes.value !== undefined
            ? readString(inputRowRes.value, "input_payload_json")
            : undefined;
        if (rawInputJson === undefined) {
          return err({
            kind: "corrupt-queue-row",
            message: "Missing or non-text input_payload_json in queue_jobs",
          });
        }
        const decodedInput = deserializeStageJobInput(
          auth.value.job.stage,
          auth.value.job.recordingId,
          rawInputJson,
        );
        if (!decodedInput.ok) {
          return err({
            kind: "corrupt-queue-row",
            message: "Corrupt input_payload_json in queue_jobs",
          });
        }
        const stageInput = decodedInput.value;

        const validArtifact = validateStageArtifactForCommit(
          auth.value.job,
          auth.value.lease,
          artifact,
          priorMinutesRes.value,
          stageInput,
        );
        if (!validArtifact.ok) return validArtifact;

        const stateForCommit =
          artifact.stage === "Minutes"
            ? withQueueJobRevision(
                loaded.value,
                jobId,
                nextMinutesRevisionFromHistory(priorMinutesRes.value),
              )
            : loaded.value;
        const next = commitJobResult(
          stateForCommit,
          jobId,
          workerId,
          epoch,
          fencingToken,
          payload,
          nowMs,
        );
        if (!next.ok) return next;

        const doneJob = getQueueJob(next.value, jobId);
        if (doneJob === undefined || doneJob.state.status !== "Done") {
          return err({
            kind: "corrupt-queue-row",
            message: "Committed job missing Done state",
          });
        }

        let persistedArtifact: WorkerJobArtifact = artifact;
        if (artifact.stage === "Minutes") {
          const nextHistory = [...priorMinutesRes.value, artifact.artefact];
          persistedArtifact = {
            ...artifact,
            history: nextHistory,
          };
          const revInsert = await tx.run(
            `INSERT INTO minutes_revisions (
               recording_id, revision, provider_id, model_id, locality, generated_at_ms, artefact_json
             ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [
              artifact.artefact.recordingId,
              artifact.artefact.revision,
              artifact.artefact.providerId,
              artifact.artefact.modelId,
              artifact.artefact.locality,
              artifact.artefact.generatedAtMs,
              JSON.stringify(artifact.artefact),
            ],
          );
          if (!revInsert.ok) return revInsert;
        }

        const persisted = await persistJobUpdate(
          tx,
          doneJob,
          JSON.stringify(persistedArtifact),
        );
        if (!persisted.ok) return persisted;
        return ok({ artefactRevision: doneJob.state.artefactRevision });
      });
    },

    async fail(
      jobId: string,
      workerId: WorkerId,
      epoch: number,
      fencingToken: number,
      reason: FailureReasonCode,
      nowMs: number,
    ): Promise<Result<void, QueueCoordinatorError>> {
      return sql.transaction<void, QueueCoordinatorError>(async (tx) => {
        const loaded = await loadStateWithExecutor(tx);
        if (!loaded.ok) return loaded;
        const next = failJob(
          loaded.value,
          jobId,
          workerId,
          epoch,
          fencingToken,
          reason,
          nowMs,
        );
        if (!next.ok) return next;
        const failedJob = getQueueJob(next.value, jobId);
        if (failedJob === undefined) {
          return err({ kind: "job-not-found", jobId });
        }
        return persistJobUpdate(tx, failedJob);
      });
    },

    async requeueForNewRevision(
      jobId: string,
      enqueuedAtMs: number,
    ): Promise<Result<QueueState, QueueCoordinatorError>> {
      return sql.transaction<QueueState, QueueCoordinatorError>(async (tx) => {
        const reconciled = await reconcileJobRecordingWithVaultTx(tx, jobId);
        if (!reconciled.ok) return reconciled;
        const loaded = await loadStateWithExecutor(tx);
        if (!loaded.ok) return loaded;
        const next = requeueJobForNewRevision(
          loaded.value,
          jobId,
          enqueuedAtMs,
        );
        if (!next.ok) return next;
        const job = getQueueJob(next.value, jobId);
        if (job === undefined) {
          return err({ kind: "job-not-found", jobId });
        }
        const persisted = await persistJobUpdate(tx, job);
        if (!persisted.ok) return persisted;
        return ok(next.value);
      });
    },

    async advanceEpoch(): Promise<Result<QueueState, QueueCoordinatorError>> {
      return sql.transaction<QueueState, QueueCoordinatorError>(async (tx) => {
        const loaded = await loadStateWithExecutor(tx);
        if (!loaded.ok) return loaded;
        const next = advanceHubEpoch(loaded.value);
        const metaUpdate = await persistMetaUpdate(tx, next);
        if (!metaUpdate.ok) return metaUpdate;
        for (const jobId of next.jobOrder) {
          const before = getQueueJob(loaded.value, jobId);
          const after = getQueueJob(next, jobId);
          if (after !== undefined && before !== after) {
            const persisted = await persistJobUpdate(tx, after);
            if (!persisted.ok) return persisted;
          }
        }
        return ok(next);
      });
    },

    async applyRecordingPolicy(
      recordingId: string,
      policy: RecordingPolicy,
    ): Promise<Result<QueueState, QueueCoordinatorError>> {
      if (recordingId.trim().length === 0) {
        return err({ kind: "invalid-job-input", field: "recordingId" });
      }
      if (!parseRecordingPolicy(policy).ok) {
        return err({ kind: "invalid-job-input", field: "policy" });
      }
      return sql.transaction<QueueState, QueueCoordinatorError>(async (tx) => {
        const vaultStatus = await reconcileRecordingWithVaultTx(
          tx,
          recordingId,
        );
        if (!vaultStatus.ok) return vaultStatus;
        if (vaultStatus.value === "deleted") {
          return err({
            kind: "policy-violation",
            jobId: recordingId,
            stage: "Minutes",
            inferenceStage: "text",
            reason: "Recording does not exist or was deleted",
          });
        }
        const loaded = await loadStateWithExecutor(tx);
        if (!loaded.ok) return loaded;
        const nextRes = applyRecordingPolicy(loaded.value, recordingId, policy);
        if (!nextRes.ok) return nextRes;
        const next = nextRes.value;
        const record = getRecordingPolicy(next, recordingId);
        if (record !== undefined) {
          const savedPolicy = await persistPolicyUpsert(
            tx,
            recordingId,
            record,
            false,
          );
          if (!savedPolicy.ok) return savedPolicy;

          if (vaultStatus.value === "live") {
            const recRowRes = await tx.get(
              `SELECT updated_at_ms FROM recordings WHERE recording_id = ?`,
              [recordingId],
            );
            if (!recRowRes.ok) return recRowRes;
            if (recRowRes.value !== undefined) {
              const currentUpdatedAt =
                readNumber(recRowRes.value, "updated_at_ms") ?? 0;
              const nextUpdatedAt = Math.min(
                Number.MAX_SAFE_INTEGER,
                Math.max(currentUpdatedAt, Math.trunc(Date.now())),
              );
              const updatedRec = await tx.run(
                `UPDATE recordings
                 SET audio_inference_policy = ?,
                     text_inference_policy = ?,
                     mcp_visibility = ?,
                     policy_version = ?,
                     updated_at_ms = ?
                 WHERE recording_id = ?`,
                [
                  record.policy.inference.audio,
                  record.policy.inference.text,
                  record.policy.visibility,
                  record.policyVersion,
                  nextUpdatedAt,
                  recordingId,
                ],
              );
              if (!updatedRec.ok) return updatedRec;
            }
          }
        }
        for (const jobId of next.jobOrder) {
          const before = getQueueJob(loaded.value, jobId);
          const after = getQueueJob(next, jobId);
          if (after !== undefined && before !== after) {
            const persisted = await persistJobUpdate(tx, after);
            if (!persisted.ok) return persisted;
          }
        }
        return ok(next);
      });
    },

    async getArtifact(
      jobId: string,
    ): Promise<Result<WorkerJobArtifact | undefined, QueueCoordinatorError>> {
      return sql.transaction<
        WorkerJobArtifact | undefined,
        QueueCoordinatorError
      >(async (tx) => {
        const rowRes = await tx.get(
          `SELECT artifact_json FROM queue_jobs WHERE job_id = ?`,
          [jobId],
        );
        if (!rowRes.ok) return rowRes;
        if (rowRes.value === undefined) return ok(undefined);
        const raw = readString(rowRes.value, "artifact_json");
        if (raw === undefined) return ok(undefined);
        try {
          const parsed: unknown = JSON.parse(raw);
          const decoded = Schema.decodeUnknownSync(WorkerJobArtifactSchema)(
            parsed,
          );
          return ok(decoded);
        } catch {
          return err({
            kind: "corrupt-queue-row",
            message: "Corrupt artifact_json in queue_jobs",
          });
        }
      });
    },

    async getJobInputModelId(
      jobId: string,
    ): Promise<Result<string | undefined, QueueCoordinatorError>> {
      return sql.transaction<string | undefined, QueueCoordinatorError>(
        async (tx) => {
          const rowRes = await tx.get(
            `SELECT input_payload_json FROM queue_jobs WHERE job_id = ?`,
            [jobId],
          );
          if (!rowRes.ok) return rowRes;
          if (rowRes.value === undefined) {
            return err({ kind: "job-not-found", jobId });
          }
          const rawJson = readString(rowRes.value, "input_payload_json");
          if (rawJson === undefined) {
            return err({
              kind: "corrupt-queue-row",
              message: "Missing input_payload_json in queue_jobs",
            });
          }
          return parseStageInputModelId(rawJson);
        },
      );
    },
  };
}

export const createSqliteQueueStore = createSqliteQueueCoordinator;
