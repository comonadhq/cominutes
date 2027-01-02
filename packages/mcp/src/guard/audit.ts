import {
  API_AUDIT_LOG_SCHEMA_STATEMENTS,
  buildApiAuditLogEntry,
  err,
  ok,
  parseApiAuditLogRow,
  type ApiAuditDecision,
  type ApiAuditLogInput,
  type ApiAuditLogRow,
  type AuditBuildError,
  type Result,
  type SqlAdapter,
  type SqlError,
  type SqlParam,
} from "@cominutes/core";

const DEFAULT_LIST_LIMIT = 100;
const MAX_LIST_LIMIT = 1_000;

export type AuditRepositoryError =
  | SqlError
  | AuditBuildError
  | { readonly kind: "audit-insert-readback-failed" };

export type ListAuditEntriesFilter = {
  readonly serverId?: string | undefined;
  readonly decision?: ApiAuditDecision | undefined;
  readonly callId?: string | undefined;
  readonly limit?: number | undefined;
};

export interface SqliteAuditLogRepository {
  readonly initialize: () => Promise<Result<void, AuditRepositoryError>>;
  readonly append: (
    input: ApiAuditLogInput,
  ) => Promise<Result<ApiAuditLogRow, AuditRepositoryError>>;
  readonly listEntries: (
    filter?: ListAuditEntriesFilter,
  ) => Promise<Result<readonly ApiAuditLogRow[], AuditRepositoryError>>;
}

export function createSqliteAuditLogRepository(
  sql: SqlAdapter,
): SqliteAuditLogRepository {
  return {
    async initialize() {
      for (const stmt of API_AUDIT_LOG_SCHEMA_STATEMENTS) {
        const res = await sql.exec(stmt);
        if (!res.ok) return res;
      }
      return ok(undefined);
    },

    async append(input) {
      const built = buildApiAuditLogEntry(input);
      if (!built.ok) return built;
      const entry = built.value;

      return sql.transaction<ApiAuditLogRow, AuditRepositoryError>(
        async (tx) => {
          const insertRes = await tx.run(
            `INSERT INTO api_audit_log (
            door,
            actor_kind,
            server_id,
            tool_name,
            risk_level,
            decision,
            tainted_recording_ids_json,
            payload_digest,
            error_code,
            call_id,
            metadata_json,
            created_at_ms
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            [
              entry.door,
              entry.actorKind,
              entry.serverId,
              entry.toolName,
              entry.riskLevel,
              entry.decision,
              entry.taintedRecordingIdsJson,
              entry.payloadDigest,
              entry.errorCode,
              entry.callId,
              entry.metadataJson,
              entry.createdAtMs,
            ],
          );
          if (!insertRes.ok) return insertRes;

          const rowRes = await tx.get(
            `SELECT
            audit_id,
            door,
            actor_kind,
            server_id,
            tool_name,
            risk_level,
            decision,
            tainted_recording_ids_json,
            payload_digest,
            error_code,
            call_id,
            metadata_json,
            created_at_ms
          FROM api_audit_log
          WHERE audit_id = last_insert_rowid()`,
          );
          if (!rowRes.ok) return rowRes;
          if (rowRes.value === undefined) {
            return err({ kind: "audit-insert-readback-failed" });
          }
          return parseApiAuditLogRow(rowRes.value);
        },
      );
    },

    async listEntries(filter = {}) {
      const clauses: string[] = [];
      const params: SqlParam[] = [];

      if (filter.serverId !== undefined) {
        clauses.push("server_id = ?");
        params.push(filter.serverId);
      }
      if (filter.decision !== undefined) {
        clauses.push("decision = ?");
        params.push(filter.decision);
      }
      if (filter.callId !== undefined) {
        clauses.push("call_id = ?");
        params.push(filter.callId);
      }

      const rawLimit = filter.limit ?? DEFAULT_LIST_LIMIT;
      const limit = Math.min(
        MAX_LIST_LIMIT,
        Math.max(
          1,
          Number.isSafeInteger(rawLimit) ? rawLimit : DEFAULT_LIST_LIMIT,
        ),
      );
      params.push(limit);

      const whereSql =
        clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
      const rowsRes = await sql.all(
        `SELECT
          audit_id,
          door,
          actor_kind,
          server_id,
          tool_name,
          risk_level,
          decision,
          tainted_recording_ids_json,
          payload_digest,
          error_code,
          call_id,
          metadata_json,
          created_at_ms
        FROM api_audit_log
        ${whereSql}
        ORDER BY audit_id ASC
        LIMIT ?`,
        params,
      );
      if (!rowsRes.ok) return rowsRes;

      const parsedRows: ApiAuditLogRow[] = [];
      for (const row of rowsRes.value) {
        const parsed = parseApiAuditLogRow(row);
        if (!parsed.ok) return parsed;
        parsedRows.push(parsed.value);
      }
      return ok(parsedRows);
    },
  };
}
