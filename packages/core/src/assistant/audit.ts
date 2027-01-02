import type { SqlRow } from "../db/schema";
import { err, ok, type Result } from "../result";
import {
  canonicalJsonStringify,
  parsePayloadDigest,
  type PayloadDigest,
} from "./digest";
import { redactAuditValue, redactErrorMessage } from "./redaction";
import { canonicalizeRecordingIds } from "./taint";

export const API_AUDIT_DOORS = [
  "desktop",
  "mobile",
  "http",
  "mcp",
  "cli",
] as const;

export type ApiAuditDoor = (typeof API_AUDIT_DOORS)[number];

export const API_AUDIT_ACTOR_KINDS = [
  "vault_owner",
  "internal_assistant",
  "external_client",
  "system",
] as const;

export type ApiAuditActorKind = (typeof API_AUDIT_ACTOR_KINDS)[number];

export const API_AUDIT_RISK_LEVELS = ["read", "write", "cloud_llm"] as const;

export type ApiAuditRiskLevel = (typeof API_AUDIT_RISK_LEVELS)[number];

export const API_AUDIT_DECISIONS = [
  "awaiting_approval",
  "allowed",
  "blocked_unapproved",
  "blocked_tainted",
  "blocked_cloud_local_only",
  "rejected_by_owner",
  "executed",
  "execution_failed",
] as const;

export type ApiAuditDecision = (typeof API_AUDIT_DECISIONS)[number];

export const API_AUDIT_LOG_SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS api_audit_log (
    audit_id INTEGER PRIMARY KEY AUTOINCREMENT,
    door TEXT NOT NULL CHECK(door IN ('desktop', 'mobile', 'http', 'mcp', 'cli')),
    actor_kind TEXT NOT NULL CHECK(actor_kind IN (
      'vault_owner',
      'internal_assistant',
      'external_client',
      'system'
    )),
    server_id TEXT NOT NULL CHECK(typeof(server_id) = 'text' AND length(server_id) > 0),
    tool_name TEXT NOT NULL CHECK(typeof(tool_name) = 'text' AND length(tool_name) > 0),
    risk_level TEXT NOT NULL CHECK(risk_level IN ('read', 'write', 'cloud_llm')),
    decision TEXT NOT NULL CHECK(decision IN (
      'awaiting_approval',
      'allowed',
      'blocked_unapproved',
      'blocked_tainted',
      'blocked_cloud_local_only',
      'rejected_by_owner',
      'executed',
      'execution_failed'
    )),
    tainted_recording_ids_json TEXT NOT NULL CHECK(
      typeof(tainted_recording_ids_json) = 'text' AND
      json_valid(tainted_recording_ids_json) = 1 AND
      json_type(tainted_recording_ids_json) = 'array'
    ),
    payload_digest TEXT NOT NULL CHECK(
      typeof(payload_digest) = 'text' AND
      length(payload_digest) = 64 AND
      payload_digest NOT GLOB '*[^0-9a-f]*'
    ),
    error_code TEXT CHECK(
      error_code IS NULL OR (typeof(error_code) = 'text' AND length(error_code) > 0)
    ),
    call_id TEXT CHECK(
      call_id IS NULL OR (typeof(call_id) = 'text' AND length(call_id) > 0)
    ),
    metadata_json TEXT NOT NULL DEFAULT '{}' CHECK(
      typeof(metadata_json) = 'text' AND
      json_valid(metadata_json) = 1 AND
      json_type(metadata_json) = 'object'
    ),
    created_at_ms INTEGER NOT NULL CHECK(
      typeof(created_at_ms) = 'integer' AND
      created_at_ms >= 0 AND
      created_at_ms <= 9007199254740991
    ),
    CHECK(
      (decision IN ('blocked_unapproved', 'blocked_tainted', 'blocked_cloud_local_only', 'execution_failed') AND error_code IS NOT NULL)
      OR
      (decision IN ('awaiting_approval', 'allowed', 'executed') AND error_code IS NULL)
      OR
      (decision = 'rejected_by_owner')
    )
  );`,
  `CREATE INDEX IF NOT EXISTS idx_api_audit_log_created_at
    ON api_audit_log(created_at_ms, audit_id);`,
  `CREATE INDEX IF NOT EXISTS idx_api_audit_log_decision
    ON api_audit_log(decision, created_at_ms);`,
  `CREATE TRIGGER IF NOT EXISTS validate_api_audit_log_tainted_ids
    BEFORE INSERT ON api_audit_log
    WHEN EXISTS (
      SELECT 1 FROM json_each(NEW.tainted_recording_ids_json)
      WHERE type <> 'text' OR length(trim(value, char(
        9, 10, 11, 12, 13, 32, 160, 5760, 8192, 8193, 8194, 8195, 8196,
        8197, 8198, 8199, 8200, 8201, 8202, 8232, 8233, 8239, 8287, 12288, 65279
      ))) = 0
    )
    BEGIN
      SELECT RAISE(ABORT, 'tainted_recording_ids_json must contain only non-empty strings');
    END;`,
  `CREATE TRIGGER IF NOT EXISTS forbid_api_audit_log_update
    BEFORE UPDATE ON api_audit_log
    BEGIN
      SELECT RAISE(ABORT, 'api_audit_log is append-only');
    END;`,
  `CREATE TRIGGER IF NOT EXISTS forbid_api_audit_log_delete
    BEFORE DELETE ON api_audit_log
    BEGIN
      SELECT RAISE(ABORT, 'api_audit_log is append-only');
    END;`,
];

export const ASSISTANT_AUDIT_SCHEMA_STATEMENTS: readonly string[] =
  API_AUDIT_LOG_SCHEMA_STATEMENTS;

export type ApiAuditLogInput = {
  readonly door: ApiAuditDoor;
  readonly actorKind: ApiAuditActorKind;
  readonly serverId: string;
  readonly toolName: string;
  readonly riskLevel: ApiAuditRiskLevel;
  readonly decision: ApiAuditDecision;
  readonly taintedRecordingIds: readonly string[];
  readonly payloadDigest: PayloadDigest;
  readonly errorCode?: string | null | undefined;
  readonly callId?: string | null | undefined;
  readonly metadata?: Readonly<Record<string, unknown>> | undefined;
  readonly createdAtMs: number;
};

export type ApiAuditLogEntry = {
  readonly door: ApiAuditDoor;
  readonly actorKind: ApiAuditActorKind;
  readonly serverId: string;
  readonly toolName: string;
  readonly riskLevel: ApiAuditRiskLevel;
  readonly decision: ApiAuditDecision;
  readonly taintedRecordingIds: readonly string[];
  readonly taintedRecordingIdsJson: string;
  readonly payloadDigest: PayloadDigest;
  readonly errorCode: string | null;
  readonly callId: string | null;
  readonly metadataJson: string;
  readonly createdAtMs: number;
};

export type ApiAuditLogRow = ApiAuditLogEntry & {
  readonly auditId: number;
};

export type AuditBuildError = {
  readonly kind: "invalid-audit-entry";
  readonly field: string;
  readonly message: string;
};

export function parseApiAuditDoor(value: unknown): ApiAuditDoor | undefined {
  switch (value) {
    case "desktop":
    case "mobile":
    case "http":
    case "mcp":
    case "cli":
      return value;
    default:
      return undefined;
  }
}

export function parseApiAuditActorKind(
  value: unknown,
): ApiAuditActorKind | undefined {
  switch (value) {
    case "vault_owner":
    case "internal_assistant":
    case "external_client":
    case "system":
      return value;
    default:
      return undefined;
  }
}

export function parseApiAuditRiskLevel(
  value: unknown,
): ApiAuditRiskLevel | undefined {
  switch (value) {
    case "read":
    case "write":
    case "cloud_llm":
      return value;
    default:
      return undefined;
  }
}

export function parseApiAuditDecision(
  value: unknown,
): ApiAuditDecision | undefined {
  switch (value) {
    case "awaiting_approval":
    case "allowed":
    case "blocked_unapproved":
    case "blocked_tainted":
    case "blocked_cloud_local_only":
    case "rejected_by_owner":
    case "executed":
    case "execution_failed":
      return value;
    default:
      return undefined;
  }
}

function decisionErrorCodeRequirement(
  decision: ApiAuditDecision,
): "required" | "forbidden" | "optional" {
  switch (decision) {
    case "blocked_unapproved":
    case "blocked_tainted":
    case "blocked_cloud_local_only":
    case "execution_failed":
      return "required";
    case "awaiting_approval":
    case "allowed":
    case "executed":
      return "forbidden";
    case "rejected_by_owner":
      return "optional";
    default: {
      const exhaustive: never = decision;
      return exhaustive;
    }
  }
}

export function buildApiAuditLogEntry(
  input: ApiAuditLogInput,
): Result<ApiAuditLogEntry, AuditBuildError> {
  const door = parseApiAuditDoor(input.door);
  if (door === undefined) {
    return err({
      kind: "invalid-audit-entry",
      field: "door",
      message: "Unknown audit door",
    });
  }
  const actorKind = parseApiAuditActorKind(input.actorKind);
  if (actorKind === undefined) {
    return err({
      kind: "invalid-audit-entry",
      field: "actorKind",
      message: "Unknown actorKind",
    });
  }
  const serverId = input.serverId.trim();
  if (serverId.length === 0) {
    return err({
      kind: "invalid-audit-entry",
      field: "serverId",
      message: "serverId must be non-empty",
    });
  }
  const toolName = input.toolName.trim();
  if (toolName.length === 0) {
    return err({
      kind: "invalid-audit-entry",
      field: "toolName",
      message: "toolName must be non-empty",
    });
  }
  const riskLevel = parseApiAuditRiskLevel(input.riskLevel);
  if (riskLevel === undefined) {
    return err({
      kind: "invalid-audit-entry",
      field: "riskLevel",
      message: "Unknown riskLevel",
    });
  }
  const decision = parseApiAuditDecision(input.decision);
  if (decision === undefined) {
    return err({
      kind: "invalid-audit-entry",
      field: "decision",
      message: "Unknown decision",
    });
  }
  const digestRes = parsePayloadDigest(input.payloadDigest);
  if (!digestRes.ok) {
    return err({
      kind: "invalid-audit-entry",
      field: "payloadDigest",
      message: "payloadDigest must be a 64-character lowercase hex SHA-256",
    });
  }
  if (!Number.isSafeInteger(input.createdAtMs) || input.createdAtMs < 0) {
    return err({
      kind: "invalid-audit-entry",
      field: "createdAtMs",
      message: "createdAtMs must be a non-negative safe integer",
    });
  }

  const rawErrorCode =
    input.errorCode === null || input.errorCode === undefined
      ? null
      : redactErrorMessage(input.errorCode);
  const errorCode =
    rawErrorCode !== null && rawErrorCode.length > 0 ? rawErrorCode : null;

  const requirement = decisionErrorCodeRequirement(decision);
  if (requirement === "required" && errorCode === null) {
    return err({
      kind: "invalid-audit-entry",
      field: "errorCode",
      message: `Decision ${decision} requires a non-empty errorCode`,
    });
  }
  if (requirement === "forbidden" && errorCode !== null) {
    return err({
      kind: "invalid-audit-entry",
      field: "errorCode",
      message: `Decision ${decision} forbids errorCode`,
    });
  }

  const rawCallId =
    input.callId === null || input.callId === undefined
      ? null
      : input.callId.trim();
  const callId = rawCallId !== null && rawCallId.length > 0 ? rawCallId : null;

  const taintedRecordingIds = canonicalizeRecordingIds(
    input.taintedRecordingIds,
  );
  const taintedRecordingIdsJson = JSON.stringify(taintedRecordingIds);

  const redactedMetadata = redactAuditValue(input.metadata ?? {});
  const metadataRes = canonicalJsonStringify(redactedMetadata);
  if (!metadataRes.ok) {
    return err({
      kind: "invalid-audit-entry",
      field: "metadata",
      message: metadataRes.error.kind,
    });
  }

  return ok({
    door,
    actorKind,
    serverId,
    toolName,
    riskLevel,
    decision,
    taintedRecordingIds,
    taintedRecordingIdsJson,
    payloadDigest: digestRes.value,
    errorCode,
    callId,
    metadataJson: metadataRes.value,
    createdAtMs: input.createdAtMs,
  });
}

export function parseApiAuditLogRow(
  row: SqlRow,
): Result<ApiAuditLogRow, AuditBuildError> {
  const auditId = row["audit_id"];
  if (
    typeof auditId !== "number" ||
    !Number.isSafeInteger(auditId) ||
    auditId < 1
  ) {
    return err({
      kind: "invalid-audit-entry",
      field: "audit_id",
      message: "Invalid audit_id column",
    });
  }
  const door = parseApiAuditDoor(row["door"]);
  const actorKind = parseApiAuditActorKind(row["actor_kind"]);
  const serverId = row["server_id"];
  const toolName = row["tool_name"];
  const riskLevel = parseApiAuditRiskLevel(row["risk_level"]);
  const decision = parseApiAuditDecision(row["decision"]);
  const taintedJson = row["tainted_recording_ids_json"];
  const digestRes = parsePayloadDigest(row["payload_digest"]);
  const errorCode = row["error_code"];
  const callId = row["call_id"];
  const metadataJson = row["metadata_json"];
  const createdAtMs = row["created_at_ms"];

  if (
    door === undefined ||
    actorKind === undefined ||
    typeof serverId !== "string" ||
    serverId.length === 0 ||
    typeof toolName !== "string" ||
    toolName.length === 0 ||
    riskLevel === undefined ||
    decision === undefined ||
    typeof taintedJson !== "string" ||
    !digestRes.ok ||
    (errorCode !== null && typeof errorCode !== "string") ||
    (callId !== null && typeof callId !== "string") ||
    typeof metadataJson !== "string" ||
    typeof createdAtMs !== "number" ||
    !Number.isSafeInteger(createdAtMs) ||
    createdAtMs < 0
  ) {
    return err({
      kind: "invalid-audit-entry",
      field: "row",
      message: "Corrupt api_audit_log row",
    });
  }

  let parsedTainted: unknown;
  try {
    parsedTainted = JSON.parse(taintedJson);
  } catch {
    return err({
      kind: "invalid-audit-entry",
      field: "tainted_recording_ids_json",
      message: "Malformed JSON in tainted_recording_ids_json",
    });
  }
  if (!Array.isArray(parsedTainted)) {
    return err({
      kind: "invalid-audit-entry",
      field: "tainted_recording_ids_json",
      message: "tainted_recording_ids_json must decode to an array",
    });
  }
  const taintedIds: string[] = [];
  for (const item of parsedTainted) {
    if (typeof item === "string" && item.trim().length > 0) {
      taintedIds.push(item);
      continue;
    }
    return err({
      kind: "invalid-audit-entry",
      field: "tainted_recording_ids_json",
      message: "tainted_recording_ids_json must contain only non-empty strings",
    });
  }

  return ok({
    auditId,
    door,
    actorKind,
    serverId,
    toolName,
    riskLevel,
    decision,
    taintedRecordingIds: canonicalizeRecordingIds(taintedIds),
    taintedRecordingIdsJson: taintedJson,
    payloadDigest: digestRes.value,
    errorCode,
    callId,
    metadataJson,
    createdAtMs,
  });
}
