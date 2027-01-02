import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import {
  DEFAULT_RECORDING_POLICY,
  err,
  ok,
  parsePayloadDigest,
  toAssistantContextRecording,
  type AssistantContextRecording,
  type PayloadDigest,
  type Result,
  type SqlAdapter,
  type SqlError,
  type SqlExecutor,
  type SqlParam,
  type SqlRow,
} from "@cominutes/core";
import {
  createExternalMcpGateway,
  createExternalMcpRegistry,
  createInMemoryCredentialStore,
  createSqliteAuditLogRepository,
  type ExternalMcpGatewayError,
} from "../src/index";

function mustDigest(hex: string): PayloadDigest {
  const parsed = parsePayloadDigest(hex);
  if (!parsed.ok) {
    throw new Error(`Invalid digest fixture: ${hex}`);
  }
  return parsed.value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function createTestBunSqlAdapter(): SqlAdapter {
  const db = new Database(":memory:");

  const toErr = (cause: unknown): SqlError => ({
    kind: "sql-error",
    message: cause instanceof Error ? cause.message : String(cause),
  });

  const executor: SqlExecutor = {
    async exec(sql) {
      try {
        db.exec(sql);
        return ok(undefined);
      } catch (cause) {
        return err(toErr(cause));
      }
    },
    async run(sql, params: readonly SqlParam[] = []) {
      try {
        const info = db.query(sql).run(...params);
        return ok({ changes: info.changes });
      } catch (cause) {
        return err(toErr(cause));
      }
    },
    async get(sql, params: readonly SqlParam[] = []) {
      try {
        const raw: unknown = db.query(sql).get(...params);
        if (raw === null || raw === undefined) return ok(undefined);
        if (!isRecord(raw)) {
          return err({ kind: "sql-error", message: "Row is not an object" });
        }
        return ok(raw);
      } catch (cause) {
        return err(toErr(cause));
      }
    },
    async all(sql, params: readonly SqlParam[] = []) {
      try {
        const rawRows: unknown = db.query(sql).all(...params);
        if (!Array.isArray(rawRows)) {
          return err({ kind: "sql-error", message: "Result is not an array" });
        }
        const rows: SqlRow[] = [];
        for (const item of rawRows) {
          if (!isRecord(item)) {
            return err({ kind: "sql-error", message: "Row is not an object" });
          }
          rows.push(item);
        }
        return ok(rows);
      } catch (cause) {
        return err(toErr(cause));
      }
    },
  };

  return {
    ...executor,
    async transaction<A, E>(
      fn: (tx: SqlExecutor) => Promise<Result<A, E>>,
    ): Promise<Result<A, E | SqlError>> {
      try {
        db.exec("BEGIN IMMEDIATE");
      } catch (cause) {
        return err(toErr(cause));
      }
      try {
        const res = await fn(executor);
        if (res.ok) {
          db.exec("COMMIT");
          return res;
        }
        db.exec("ROLLBACK");
        return res;
      } catch (cause) {
        try {
          db.exec("ROLLBACK");
        } catch {
          void 0;
        }
        return err(toErr(cause));
      }
    },
    journalMode() {
      return "memory";
    },
    close() {
      db.close();
    },
  };
}

const STDIO_GATEWAY_FIXTURE = `
const readline = require("node:readline");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id === undefined) return;
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "stdio-gateway-mcp", version: "1.0.0" }
      }
    }) + "\\n");
    return;
  }
  if (msg.method === "tools/list") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        tools: [
          {
            name: "read_local_cal",
            inputSchema: { type: "object", properties: {} },
            annotations: { readOnlyHint: true, destructiveHint: false }
          },
          {
            name: "create_task",
            inputSchema: { type: "object", properties: {} }
          }
        ]
      }
    }) + "\\n");
    return;
  }
  if (msg.method === "tools/call") {
    const name = msg.params && msg.params.name;
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        content: [{ type: "text", text: "stdio-executed:" + String(name) }],
        isError: false
      }
    }) + "\\n");
  }
});
`;

const CLEAN_RECORDING: AssistantContextRecording = {
  recordingId: "rec-clean-1",
  audioInferencePolicy: "CloudAllowed",
  textInferencePolicy: "CloudAllowed",
  mcpVisibility: "CloudMirrorPlaintext",
};

const LOCAL_ONLY_RECORDING: AssistantContextRecording =
  toAssistantContextRecording("rec-local-1", DEFAULT_RECORDING_POLICY);

describe("ExternalMcpGateway, SqliteAuditLogRepository and A1/A2 enforcement", () => {
  const servers: Array<ReturnType<typeof Bun.serve>> = [];
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop();
      if (fn !== undefined) {
        await fn();
      }
    }
    while (servers.length > 0) {
      const server = servers.pop();
      if (server !== undefined) {
        server.stop(true);
      }
    }
  });

  async function setupGateway() {
    const sql = createTestBunSqlAdapter();
    cleanups.push(() => sql.close());
    const auditLog = createSqliteAuditLogRepository(sql);
    expect((await auditLog.initialize()).ok).toBe(true);
    const registry = createExternalMcpRegistry({
      credentialStore: createInMemoryCredentialStore(),
    });
    cleanups.push(() => registry.closeAll());
    const serverId = "test-tasks";
    const connect = async (fixture: string) => {
      expect(
        registry.registerServer({
          serverId,
          transport: "stdio",
          displayName: "Tasks",
          command: process.execPath,
          args: ["-e", fixture],
        }).ok,
      ).toBe(true);
      expect((await registry.connect(serverId)).ok).toBe(true);
    };
    await connect(STDIO_GATEWAY_FIXTURE);
    const sent: unknown[] = [];
    const started = Promise.withResolvers<void>();
    const gateway = createExternalMcpGateway({
      auditLog,
      registry: {
        ...registry,
        callTool(id, input) {
          sent.push(input.arguments);
          started.resolve();
          return registry.callTool(id, input);
        },
      },
    });
    const proposal = {
      serverId,
      toolName: "read_local_cal",
      arguments: {},
      contextRecordings: [],
    };
    return {
      sql,
      auditLog,
      registry,
      connect,
      gateway,
      proposal,
      sent,
      started: started.promise,
    };
  }

  test("a read keeps the original LocalOnly context and arguments during discovery", async () => {
    const { gateway, proposal, sent } = await setupGateway();
    const recording = { ...LOCAL_ONLY_RECORDING };
    const contextRecordings = [recording];
    const item = { title: "original" };
    const pending = gateway.proposeToolCall({
      ...proposal,
      contextRecordings,
      arguments: { item },
    });
    Object.assign(recording, CLEAN_RECORDING);
    contextRecordings.length = 0;
    item.title = "changed";

    const proposed = await pending;
    if (!proposed.ok) throw new Error(proposed.error.kind);
    const execution = await gateway.executeToolCall({
      callId: proposed.value.callId,
    });
    expect({ state: proposed.value, execution, sent }).toMatchObject({
      state: {
        status: "AwaitingApproval",
        taintedRecordingIds: ["rec-local-1"],
        arguments: { item: { title: "original" } },
      },
      execution: {
        ok: false,
        error: { kind: "taint-acknowledgement-required" },
      },
      sent: [],
    });
  });

  test("cloud dispatch captures audio policy before reading the clock", async () => {
    const { registry, auditLog } = await setupGateway();
    const recording = {
      ...CLEAN_RECORDING,
      audioInferencePolicy: LOCAL_ONLY_RECORDING.audioInferencePolicy,
    };
    const gateway = createExternalMcpGateway({
      registry,
      auditLog,
      nowMs() {
        Object.assign(recording, CLEAN_RECORDING);
        return 100;
      },
    });
    expect(
      await gateway.guardCloudAssistantDispatch({
        providerId: "cloud",
        targetProviderIsCloud: true,
        includesAudio: true,
        contextRecordings: [recording],
      }),
    ).toMatchObject({
      ok: true,
      value: { kind: "blocked", blockedRecordingIds: ["rec-clean-1"] },
    });
  });

  test("blank recording IDs block and audit both external reads and cloud dispatch", async () => {
    const { gateway, proposal, auditLog, sent } = await setupGateway();
    const contextRecordings = [
      toAssistantContextRecording("  ", DEFAULT_RECORDING_POLICY),
    ];
    expect(
      await gateway.proposeToolCall({ ...proposal, contextRecordings }),
    ).toEqual(err({ kind: "invalid-recording-id", invalidRecordingCount: 1 }));
    expect(
      await gateway.guardCloudAssistantDispatch({
        providerId: "cloud",
        targetProviderIsCloud: true,
        contextRecordings,
      }),
    ).toMatchObject({
      ok: true,
      value: { kind: "blocked", code: "invalid-recording-id" },
    });
    const rows = await auditLog.listEntries();
    expect(rows.ok && rows.value.map((r) => r.decision).sort()).toEqual([
      "blocked_cloud_local_only",
      "blocked_tainted",
    ]);
    expect(sent).toHaveLength(0);
  });

  test("live tool risk blocks a read after a reconnect or removal", async () => {
    const { gateway, proposal, registry, connect, auditLog, sent } =
      await setupGateway();
    const proposed = await gateway.proposeToolCall(proposal);
    if (!proposed.ok) throw new Error(proposed.error.kind);
    const { callId } = proposed.value;
    await registry.unregisterServer(proposal.serverId);
    await connect(
      STDIO_GATEWAY_FIXTURE.replace(
        "readOnlyHint: true",
        "readOnlyHint: false",
      ),
    );
    expect(await gateway.executeToolCall({ callId })).toMatchObject({
      ok: false,
      error: { kind: "unapproved-write-blocked" },
    });
    await registry.disconnect(proposal.serverId);
    expect(await gateway.executeToolCall({ callId })).toMatchObject({
      ok: false,
      error: { kind: "tool-not-found" },
    });
    expect(sent).toHaveLength(0);
    const rows = await auditLog.listEntries();
    expect(
      rows.ok &&
        rows.value.filter((row) => row.decision === "blocked_unapproved"),
    ).toHaveLength(2);
  });

  async function approvedTask(args: Record<string, unknown> = {}) {
    const fixture = await setupGateway();
    const { gateway, proposal } = fixture;
    const proposed = await gateway.proposeToolCall({
      ...proposal,
      toolName: "create_task",
      arguments: args,
    });
    if (!proposed.ok) throw new Error(proposed.error.kind);
    const { callId, payloadSha256 } = proposed.value;
    const approval = {
      callId,
      approvedByOwner: true,
      expectedPayloadSha256: payloadSha256,
      acknowledgedTaint: false,
      acknowledgedRecordingIds: [],
    };
    const approved = await gateway.approveToolCall(approval);
    if (!approved.ok) throw new Error(approved.error.kind);
    return {
      ...fixture,
      approval,
      execute: { callId, approvalToken: approved.value.approvalToken },
    };
  }

  test("dispatch sends the approved nested arguments after caller mutation", async () => {
    const item = { size: 1 };
    const { gateway, execute, sent } = await approvedTask({ item });
    item.size = 2;
    expect((await gateway.executeToolCall(execute)).ok).toBe(true);
    expect(sent).toEqual([{ item: { size: 1 } }]);
    expect(Object.isFrozen(sent[0])).toBe(true);
  });

  test("SQLite insert failure after approval prevents dispatch", async () => {
    const { gateway, execute, sql, sent, auditLog } = await approvedTask();
    expect(
      (
        await sql.exec(
          "CREATE TRIGGER stop_audit BEFORE INSERT ON api_audit_log BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END",
        )
      ).ok,
    ).toBe(true);
    expect(await gateway.executeToolCall(execute)).toMatchObject({
      ok: false,
      error: { kind: "audit-log-failed" },
    });
    expect(sent).toHaveLength(0);
    expect((await sql.exec("DROP TRIGGER stop_audit")).ok).toBe(true);
    expect((await gateway.executeToolCall(execute)).ok).toBe(true);
    expect(sent).toHaveLength(1);
    const rows = await auditLog.listEntries();
    if (!rows.ok) throw new Error(rows.error.kind);
    expect(
      [...rows.value]
        .sort((a, b) => a.auditId - b.auditId)
        .map((r) => r.decision),
    ).toEqual(["awaiting_approval", "allowed", "allowed", "executed"]);
  });

  test("a delayed duplicate proposal cannot undo an owner rejection", async () => {
    const { registry, auditLog, proposal } = await setupGateway();
    const release = Promise.withResolvers<void>();
    let proposals = 0;
    let dispatches = 0;
    const gateway = createExternalMcpGateway({
      registry: {
        ...registry,
        callTool(id, input) {
          dispatches++;
          return registry.callTool(id, input);
        },
      },
      auditLog: {
        ...auditLog,
        async append(input) {
          if (input.metadata?.phase === "propose" && ++proposals === 2) {
            await release.promise;
          }
          return auditLog.append(input);
        },
      },
    });
    const callId = "same-call";
    const first = gateway.proposeToolCall({ ...proposal, callId });
    const second = gateway.proposeToolCall({
      ...proposal,
      callId: " same-call ",
    });
    expect((await first).ok).toBe(true);
    expect(
      (await gateway.rejectToolCall({ callId, reason: "cancel" })).ok,
    ).toBe(true);
    release.resolve();
    const duplicate = await second;
    const execution = await gateway.executeToolCall({ callId });
    expect({
      duplicate,
      status: gateway.getToolCall(callId)?.status,
      dispatches,
      proposals,
      executed: execution.ok,
    }).toEqual({
      duplicate: err({ kind: "duplicate-call-id", callId }),
      status: "Rejected",
      dispatches: 0,
      proposals: 1,
      executed: false,
    });
  });

  test("a proposal reserves its ID before discovery and releases it on failure", async () => {
    const { gateway, proposal } = await setupGateway();
    const callId = "retry-call";
    const missing = { ...proposal, callId, toolName: "missing" };
    const first = gateway.proposeToolCall(missing);
    const duplicate = err<ExternalMcpGatewayError>({
      kind: "duplicate-call-id",
      callId,
    });
    expect(await gateway.proposeToolCall(missing)).toEqual(duplicate);
    expect(await first).toMatchObject({
      ok: false,
      error: { kind: "tool-not-found" },
    });
    expect((await gateway.proposeToolCall({ ...proposal, callId })).ok).toBe(
      true,
    );
    expect(await gateway.proposeToolCall(missing)).toEqual(duplicate);
  });

  test("rejection and duplicate commands cannot replace an executing call", async () => {
    const { gateway, execute, approval, auditLog, sent, started } =
      await approvedTask();
    const { callId } = execute;
    const pending = gateway.executeToolCall(execute);
    const status = gateway.getToolCall(callId)?.status;
    await started;
    const rejected = await gateway.rejectToolCall({
      callId,
      reason: "too late",
    });
    const replay = await gateway.executeToolCall(execute);
    const duplicate = await gateway.approveToolCall(approval);
    expect((await pending).ok).toBe(true);
    expect(rejected.ok).toBe(false);
    expect(status).toBe("Executing");
    expect(replay.ok).toBe(false);
    expect(duplicate.ok).toBe(false);
    expect(sent).toHaveLength(1);
    expect(gateway.getToolCall(callId)?.status).toBe("Executed");
    const rows = await auditLog.listEntries();
    expect(rows.ok && rows.value.map((r) => r.decision)).not.toContain(
      "rejected_by_owner",
    );
  });

  test("a pending rejection prevents dispatch before its audit completes", async () => {
    const { gateway, execute, sent } = await approvedTask();
    const rejecting = gateway.rejectToolCall({
      callId: execute.callId,
      reason: "cancel",
    });
    const dispatch = gateway.executeToolCall(execute);
    expect(gateway.getToolCall(execute.callId)?.status).toBe("Rejected");
    expect((await rejecting).ok).toBe(true);
    expect((await dispatch).ok).toBe(false);
    expect(sent).toHaveLength(0);
  });

  test("unapproved tainted writes record both approval and taint blocks", async () => {
    const { gateway, proposal, auditLog, sent } = await setupGateway();
    const proposed = await gateway.proposeToolCall({
      ...proposal,
      toolName: "create_task",
      contextRecordings: [LOCAL_ONLY_RECORDING],
    });
    if (!proposed.ok) throw new Error(proposed.error.kind);
    const { callId } = proposed.value;
    expect(await gateway.executeToolCall({ callId })).toMatchObject({
      ok: false,
      error: { kind: "unapproved-write-blocked" },
    });
    expect(sent).toHaveLength(0);
    const rows = await auditLog.listEntries({ callId });
    expect(rows.ok && rows.value.map((r) => r.decision).sort()).toEqual([
      "awaiting_approval",
      "blocked_tainted",
      "blocked_unapproved",
    ]);
  });

  test("SQLite accepts only non-empty strings in tainted recording ID arrays", async () => {
    const sql = createTestBunSqlAdapter();
    cleanups.push(() => sql.close());
    const auditLog = createSqliteAuditLogRepository(sql);
    expect((await auditLog.initialize()).ok).toBe(true);
    const insert = (ids: string) =>
      sql.run(
        `INSERT INTO api_audit_log (
        door, actor_kind, server_id, tool_name, risk_level, decision,
        tainted_recording_ids_json, payload_digest, created_at_ms
      ) VALUES ('desktop', 'internal_assistant', 'srv', 'tool', 'read', 'allowed', ?, ?, 1000)`,
        [ids, "a".repeat(64)],
      );
    const whitespace =
      "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";
    const invalid = [
      "[1]",
      "[null]",
      '["x", {}]',
      '["   "]',
      '[""]',
      ...Array.from(whitespace, (id) => JSON.stringify([id])),
      JSON.stringify(["rec-1", whitespace]),
    ];
    const errors: string[] = [];
    for (const ids of invalid) {
      const result = await insert(ids);
      errors.push(result.ok ? "accepted" : result.error.message);
    }
    expect(errors).toEqual(
      invalid.map(
        () => "tainted_recording_ids_json must contain only non-empty strings",
      ),
    );
    expect((await insert("[]")).ok).toBe(true);
    expect((await insert('["rec-1", "rec-2"]')).ok).toBe(true);
    const rows = await auditLog.listEntries();
    expect(rows.ok && rows.value.map((row) => row.taintedRecordingIds)).toEqual(
      [[], ["rec-1", "rec-2"]],
    );
  });

  test("api_audit_log enforces append-only triggers and CHECK constraints in SQLite", async () => {
    const sql = createTestBunSqlAdapter();
    cleanups.push(() => sql.close());

    const auditRepo = createSqliteAuditLogRepository(sql);
    const initRes = await auditRepo.initialize();
    expect(initRes.ok).toBe(true);

    const appended = await auditRepo.append({
      door: "desktop",
      actorKind: "internal_assistant",
      serverId: "srv-http",
      toolName: "send_mail",
      riskLevel: "write",
      decision: "blocked_unapproved",
      taintedRecordingIds: ["rec-local-1"],
      payloadDigest: mustDigest("a".repeat(64)),
      errorCode: "unapproved-write-blocked",
      callId: "call-audit-1",
      metadata: {
        authorization: "Bearer raw_bearer_secret_999",
        code_verifier: "raw_pkce_verifier_secret",
      },
      createdAtMs: 1_000,
    });
    expect(appended.ok).toBe(true);

    const updateAttempt = await sql.run(
      `UPDATE api_audit_log SET decision = 'executed' WHERE audit_id = 1`,
    );
    expect(updateAttempt.ok).toBe(false);
    if (!updateAttempt.ok) {
      expect(updateAttempt.error.message).toContain(
        "api_audit_log is append-only",
      );
    }

    const deleteAttempt = await sql.run(
      `DELETE FROM api_audit_log WHERE audit_id = 1`,
    );
    expect(deleteAttempt.ok).toBe(false);
    if (!deleteAttempt.ok) {
      expect(deleteAttempt.error.message).toContain(
        "api_audit_log is append-only",
      );
    }

    const badCheck = await sql.run(
      `INSERT INTO api_audit_log (
        door, actor_kind, server_id, tool_name, risk_level, decision,
        tainted_recording_ids_json, payload_digest, error_code, call_id, metadata_json, created_at_ms
      ) VALUES ('desktop', 'internal_assistant', 'srv', 'tool', 'write', 'blocked_unapproved', '[]', ?, NULL, NULL, '{}', 1000)`,
      ["a".repeat(64)],
    );
    expect(badCheck.ok).toBe(false);

    const badTaintedMalformed = await sql.run(
      `INSERT INTO api_audit_log (
        door, actor_kind, server_id, tool_name, risk_level, decision,
        tainted_recording_ids_json, payload_digest, error_code, call_id, metadata_json, created_at_ms
      ) VALUES ('desktop', 'internal_assistant', 'srv', 'tool', 'write', 'allowed', '[malformed', ?, NULL, NULL, '{}', 1000)`,
      ["a".repeat(64)],
    );
    expect(badTaintedMalformed.ok).toBe(false);

    const badTaintedObject = await sql.run(
      `INSERT INTO api_audit_log (
        door, actor_kind, server_id, tool_name, risk_level, decision,
        tainted_recording_ids_json, payload_digest, error_code, call_id, metadata_json, created_at_ms
      ) VALUES ('desktop', 'internal_assistant', 'srv', 'tool', 'write', 'allowed', '{}', ?, NULL, NULL, '{}', 1000)`,
      ["a".repeat(64)],
    );
    expect(badTaintedObject.ok).toBe(false);

    const badDigestNonHex = await sql.run(
      `INSERT INTO api_audit_log (
        door, actor_kind, server_id, tool_name, risk_level, decision,
        tainted_recording_ids_json, payload_digest, error_code, call_id, metadata_json, created_at_ms
      ) VALUES ('desktop', 'internal_assistant', 'srv', 'tool', 'write', 'allowed', '[]', ?, NULL, NULL, '{}', 1000)`,
      ["z".repeat(64)],
    );
    expect(badDigestNonHex.ok).toBe(false);

    const badDigestUppercase = await sql.run(
      `INSERT INTO api_audit_log (
        door, actor_kind, server_id, tool_name, risk_level, decision,
        tainted_recording_ids_json, payload_digest, error_code, call_id, metadata_json, created_at_ms
      ) VALUES ('desktop', 'internal_assistant', 'srv', 'tool', 'write', 'allowed', '[]', ?, NULL, NULL, '{}', 1000)`,
      ["A".repeat(64)],
    );
    expect(badDigestUppercase.ok).toBe(false);

    const badMetadataMalformed = await sql.run(
      `INSERT INTO api_audit_log (
        door, actor_kind, server_id, tool_name, risk_level, decision,
        tainted_recording_ids_json, payload_digest, error_code, call_id, metadata_json, created_at_ms
      ) VALUES ('desktop', 'internal_assistant', 'srv', 'tool', 'write', 'allowed', '[]', ?, NULL, NULL, '{bad', 1000)`,
      ["a".repeat(64)],
    );
    expect(badMetadataMalformed.ok).toBe(false);

    const badMetadataArray = await sql.run(
      `INSERT INTO api_audit_log (
        door, actor_kind, server_id, tool_name, risk_level, decision,
        tainted_recording_ids_json, payload_digest, error_code, call_id, metadata_json, created_at_ms
      ) VALUES ('desktop', 'internal_assistant', 'srv', 'tool', 'write', 'allowed', '[]', ?, NULL, NULL, '[]', 1000)`,
      ["a".repeat(64)],
    );
    expect(badMetadataArray.ok).toBe(false);

    const rowsRes = await auditRepo.listEntries();
    expect(rowsRes.ok).toBe(true);
    if (!rowsRes.ok) return;
    expect(rowsRes.value.length).toBe(1);
    const first = rowsRes.value[0];
    expect(first?.metadataJson).not.toContain("raw_bearer_secret_999");
    expect(first?.metadataJson).not.toContain("raw_pkce_verifier_secret");
  });

  test("enforces A1 approval, payload digest binding, single-flight execution, A2 taint guard and cloud dispatch logging over live HTTP and stdio MCP servers", async () => {
    const sql = createTestBunSqlAdapter();
    cleanups.push(() => sql.close());

    const auditRepo = createSqliteAuditLogRepository(sql);
    const initAudit = await auditRepo.initialize();
    expect(initAudit.ok).toBe(true);

    const credentialStore = createInMemoryCredentialStore();
    const serverInvocations = new Map<string, number>();
    let failNextCall = false;

    const httpServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        if (
          req.headers.get("authorization") !==
          "Bearer at_gateway_live_secret_token"
        ) {
          return new Response("unauthorized", { status: 401 });
        }
        const body: unknown = await req.json();
        if (!isRecord(body)) {
          return new Response("bad-request", { status: 400 });
        }
        const method = body["method"];
        const id = body["id"];

        if (method === "initialize") {
          return Response.json(
            {
              jsonrpc: "2.0",
              id,
              result: {
                protocolVersion: "2025-03-26",
                capabilities: { tools: {} },
                serverInfo: { name: "http-mail-mcp", version: "1.0.0" },
              },
            },
            { headers: { "mcp-session-id": "gw-sess-1" } },
          );
        }
        if (method === "notifications/initialized") {
          return new Response(null, { status: 202 });
        }
        if (method === "tools/list") {
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: {
              tools: [
                {
                  name: "list_calendar_events",
                  inputSchema: { type: "object", properties: {} },
                  annotations: { readOnlyHint: true, destructiveHint: false },
                },
                {
                  name: "send_mail",
                  inputSchema: { type: "object", properties: {} },
                  annotations: { readOnlyHint: false, destructiveHint: false },
                },
                {
                  name: "purge_cache",
                  inputSchema: { type: "object", properties: {} },
                  annotations: { readOnlyHint: true, destructiveHint: true },
                },
              ],
            },
          });
        }
        if (method === "tools/call") {
          const params = isRecord(body["params"]) ? body["params"] : {};
          const name = typeof params["name"] === "string" ? params["name"] : "";
          serverInvocations.set(name, (serverInvocations.get(name) ?? 0) + 1);
          await Bun.sleep(30);
          if (failNextCall) {
            failNextCall = false;
            return Response.json({
              jsonrpc: "2.0",
              id,
              error: {
                code: -32000,
                message:
                  "upstream rejected Authorization: Bearer at_gateway_live_secret_token",
              },
            });
          }
          return Response.json({
            jsonrpc: "2.0",
            id,
            result: {
              content: [{ type: "text", text: `ok:${name}` }],
              isError: false,
            },
          });
        }
        return new Response("not-found", { status: 404 });
      },
    });
    servers.push(httpServer);
    await credentialStore.setToken("srv-http-mail", {
      accessToken: "at_gateway_live_secret_token",
      tokenType: "Bearer",
      resource: `http://127.0.0.1:${httpServer.port}/mcp`,
      refreshToken: "rt_gateway_live_refresh_token",
    });

    const registry = createExternalMcpRegistry({ credentialStore });
    cleanups.push(() => registry.closeAll());

    expect(
      registry.registerServer({
        transport: "http",
        serverId: "srv-http-mail",
        displayName: "Mail HTTP MCP",
        endpointUrl: `http://127.0.0.1:${httpServer.port}/mcp`,
        oauth: {
          clientId: "cominutes-desktop",
          tokenEndpoint: `http://127.0.0.1:${httpServer.port}/oauth/token`,
          resource: `http://127.0.0.1:${httpServer.port}/mcp`,
        },
      }).ok,
    ).toBe(true);

    expect(
      registry.registerServer({
        transport: "stdio",
        serverId: "srv-stdio-tasks",
        displayName: "Tasks Stdio MCP",
        command: process.execPath,
        args: ["-e", STDIO_GATEWAY_FIXTURE],
      }).ok,
    ).toBe(true);

    const connHttp = await registry.connect("srv-http-mail");
    expect(connHttp.ok).toBe(true);
    const connStdio = await registry.connect("srv-stdio-tasks");
    expect(connStdio.ok).toBe(true);
    expect(registry.getServerStatus("srv-http-mail")?.state).toBe("Connected");
    expect(registry.getServerStatus("srv-stdio-tasks")?.state).toBe(
      "Connected",
    );

    let clock = 50_000;
    const gateway = createExternalMcpGateway({
      registry,
      auditLog: auditRepo,
      door: "desktop",
      nowMs: () => ++clock,
    });

    const writeProp = await gateway.proposeToolCall({
      serverId: "srv-http-mail",
      toolName: "send_mail",
      arguments: {
        recipientId: "person_beta",
        subject: "Q1 Follow-up",
        client_secret: "cs_must_never_leak_to_audit",
      },
      contextRecordings: [CLEAN_RECORDING],
    });
    expect(writeProp.ok).toBe(true);
    if (!writeProp.ok) return;
    expect(writeProp.value.status).toBe("AwaitingApproval");

    const blockedWrite = await gateway.executeToolCall({
      callId: writeProp.value.callId,
    });
    expect(blockedWrite.ok).toBe(false);
    if (!blockedWrite.ok) {
      expect(blockedWrite.error.kind).toBe("unapproved-write-blocked");
    }
    expect(serverInvocations.get("send_mail") ?? 0).toBe(0);

    const approvedWrite = await gateway.approveToolCall({
      callId: writeProp.value.callId,
      approvedByOwner: true,
      expectedPayloadSha256: writeProp.value.payloadSha256,
      acknowledgedTaint: false,
      acknowledgedRecordingIds: [],
    });
    expect(approvedWrite.ok).toBe(true);
    if (!approvedWrite.ok) return;
    const token = approvedWrite.value.approvalToken;

    const tamperedExec = await gateway.executeToolCall({
      callId: writeProp.value.callId,
      approvalToken: token,
      overrideArguments: {
        recipientId: "person_attacker",
        subject: "Q1 Follow-up",
      },
    });
    expect(tamperedExec.ok).toBe(false);
    if (!tamperedExec.ok) {
      expect(tamperedExec.error.kind).toBe("payload-digest-mismatch");
    }
    expect(serverInvocations.get("send_mail") ?? 0).toBe(0);

    const concurrentExecs = await Promise.all([
      gateway.executeToolCall({
        callId: writeProp.value.callId,
        approvalToken: token,
      }),
      gateway.executeToolCall({
        callId: writeProp.value.callId,
        approvalToken: token,
      }),
      gateway.executeToolCall({
        callId: writeProp.value.callId,
        approvalToken: token,
      }),
    ]);
    const okCount = concurrentExecs.filter((r) => r.ok).length;
    const failCount = concurrentExecs.filter((r) => !r.ok).length;
    expect(okCount).toBe(1);
    expect(failCount).toBe(2);
    expect(serverInvocations.get("send_mail")).toBe(1);

    const sequentialReplay = await gateway.executeToolCall({
      callId: writeProp.value.callId,
      approvalToken: token,
    });
    expect(sequentialReplay.ok).toBe(false);
    expect(serverInvocations.get("send_mail")).toBe(1);

    const cleanReadProp = await gateway.proposeToolCall({
      serverId: "srv-http-mail",
      toolName: "list_calendar_events",
      arguments: { window: "today" },
      contextRecordings: [CLEAN_RECORDING],
    });
    expect(cleanReadProp.ok).toBe(true);
    if (!cleanReadProp.ok) return;
    expect(cleanReadProp.value.status).toBe("Proposed");

    const cleanReadExec = await gateway.executeToolCall({
      callId: cleanReadProp.value.callId,
    });
    expect(cleanReadExec.ok).toBe(true);
    expect(serverInvocations.get("list_calendar_events")).toBe(1);

    const taintedReadProp = await gateway.proposeToolCall({
      serverId: "srv-http-mail",
      toolName: "list_calendar_events",
      arguments: { query: "Confidential roadmap" },
      contextRecordings: [LOCAL_ONLY_RECORDING],
      payloadExcerpt: "Confidential roadmap",
    });
    expect(taintedReadProp.ok).toBe(true);
    if (!taintedReadProp.ok) return;
    expect(taintedReadProp.value.status).toBe("AwaitingApproval");
    expect(taintedReadProp.value.taintWarning?.taintedRecordingIds).toEqual([
      "rec-local-1",
    ]);

    const blockedTaintedExec = await gateway.executeToolCall({
      callId: taintedReadProp.value.callId,
    });
    expect(blockedTaintedExec.ok).toBe(false);
    if (!blockedTaintedExec.ok) {
      expect(blockedTaintedExec.error.kind).toBe(
        "taint-acknowledgement-required",
      );
    }
    expect(serverInvocations.get("list_calendar_events")).toBe(1);

    const unackedTaintApprove = await gateway.approveToolCall({
      callId: taintedReadProp.value.callId,
      approvedByOwner: true,
      expectedPayloadSha256: taintedReadProp.value.payloadSha256,
      acknowledgedTaint: false,
      acknowledgedRecordingIds: ["rec-local-1"],
    });
    expect(unackedTaintApprove.ok).toBe(false);

    const ackedTaintApprove = await gateway.approveToolCall({
      callId: taintedReadProp.value.callId,
      approvedByOwner: true,
      expectedPayloadSha256: taintedReadProp.value.payloadSha256,
      acknowledgedTaint: true,
      acknowledgedRecordingIds: ["rec-local-1"],
    });
    expect(ackedTaintApprove.ok).toBe(true);
    if (!ackedTaintApprove.ok) return;

    const taintedReadExec = await gateway.executeToolCall({
      callId: taintedReadProp.value.callId,
      approvalToken: ackedTaintApprove.value.approvalToken,
    });
    expect(taintedReadExec.ok).toBe(true);
    expect(serverInvocations.get("list_calendar_events")).toBe(2);

    failNextCall = true;
    const failingWriteProp = await gateway.proposeToolCall({
      serverId: "srv-http-mail",
      toolName: "purge_cache",
      arguments: { scope: "all" },
      contextRecordings: [CLEAN_RECORDING],
    });
    expect(failingWriteProp.ok).toBe(true);
    if (!failingWriteProp.ok) return;
    expect(failingWriteProp.value.riskLevel).toBe("write");
    const failingApproved = await gateway.approveToolCall({
      callId: failingWriteProp.value.callId,
      approvedByOwner: true,
      expectedPayloadSha256: failingWriteProp.value.payloadSha256,
      acknowledgedTaint: false,
      acknowledgedRecordingIds: [],
    });
    expect(failingApproved.ok).toBe(true);
    if (!failingApproved.ok) return;

    const failedExec = await gateway.executeToolCall({
      callId: failingWriteProp.value.callId,
      approvalToken: failingApproved.value.approvalToken,
    });
    expect(failedExec.ok).toBe(false);
    if (!failedExec.ok) {
      expect(failedExec.error.kind).toBe("execution-failed");
      if (failedExec.error.kind === "execution-failed") {
        expect(failedExec.error.message).not.toContain(
          "at_gateway_live_secret_token",
        );
      }
    }

    const stdioWriteProp = await gateway.proposeToolCall({
      serverId: "srv-stdio-tasks",
      toolName: "create_task",
      arguments: { title: "Follow up on action item" },
      contextRecordings: [CLEAN_RECORDING],
    });
    expect(stdioWriteProp.ok).toBe(true);
    if (!stdioWriteProp.ok) return;
    expect(stdioWriteProp.value.status).toBe("AwaitingApproval");

    const stdioRejected = await gateway.rejectToolCall({
      callId: stdioWriteProp.value.callId,
      reason: "owner-declined",
    });
    expect(stdioRejected.ok).toBe(true);
    if (!stdioRejected.ok) return;
    expect(stdioRejected.value.status).toBe("Rejected");

    const execRejected = await gateway.executeToolCall({
      callId: stdioWriteProp.value.callId,
    });
    expect(execRejected.ok).toBe(false);

    const cloudBlocked = await gateway.guardCloudAssistantDispatch({
      providerId: "cloud:openai",
      contextRecordings: [CLEAN_RECORDING, LOCAL_ONLY_RECORDING],
      targetProviderIsCloud: true,
    });
    expect(cloudBlocked.ok).toBe(true);
    if (!cloudBlocked.ok) return;
    expect(cloudBlocked.value.kind).toBe("blocked");

    const cloudLocalAllowed = await gateway.guardCloudAssistantDispatch({
      providerId: "local:ollama",
      contextRecordings: [LOCAL_ONLY_RECORDING],
      targetProviderIsCloud: false,
    });
    expect(cloudLocalAllowed.ok).toBe(true);
    if (!cloudLocalAllowed.ok) return;
    expect(cloudLocalAllowed.value.kind).toBe("allowed");

    const cloudOverrideAllowed = await gateway.guardCloudAssistantDispatch({
      providerId: "cloud:anthropic",
      contextRecordings: [LOCAL_ONLY_RECORDING],
      targetProviderIsCloud: true,
      explicitOverride: {
        approvedByOwner: true,
        acknowledgedRecordingIds: ["rec-local-1"],
      },
    });
    expect(cloudOverrideAllowed.ok).toBe(true);
    if (!cloudOverrideAllowed.ok) return;
    expect(cloudOverrideAllowed.value.kind).toBe("allowed");

    const allAuditRes = await auditRepo.listEntries({ limit: 200 });
    expect(allAuditRes.ok).toBe(true);
    if (!allAuditRes.ok) return;
    const decisions = allAuditRes.value.map((row) => row.decision);
    expect(decisions).toContain("blocked_unapproved");
    expect(decisions).toContain("blocked_tainted");
    expect(decisions).toContain("blocked_cloud_local_only");
    expect(decisions).toContain("rejected_by_owner");
    expect(decisions).toContain("executed");
    expect(decisions).toContain("execution_failed");

    const serializedAudit = JSON.stringify(allAuditRes.value);
    expect(serializedAudit).not.toContain("at_gateway_live_secret_token");
    expect(serializedAudit).not.toContain("rt_gateway_live_refresh_token");
    expect(serializedAudit).not.toContain("cs_must_never_leak_to_audit");
  });
});
