import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  DEFAULT_RECORDING_POLICY,
  ok,
  redactErrorMessage,
  redactSecrets,
  sha256PayloadDigest,
  toAssistantContextRecording,
} from "../packages/core/src/index";
import {
  createAuthorizationRequest,
  createExternalMcpGateway,
  createExternalMcpRegistry,
  createInMemoryCredentialStore,
  createOAuth21Client,
  createSqliteAuditLogRepository,
  type ExternalMcpGateway,
} from "../packages/mcp/src/index";
import { createBunSqliteAdapter } from "../packages/runtime/src/bun";

const serverId = "calendar";
const resource = "https://calendar.example.test/mcp";

test("[control:mcp-oauth] S256 binds the verifier to the request and the token to the resource", async () => {
  const clientId = "desktop";
  const tokenEndpoint = "https://auth.example.test/token";
  const request = createAuthorizationRequest({
    serverId,
    clientId,
    resource,
    authorizationEndpoint: "https://auth.example.test/authorize",
    redirectUri: "http://127.0.0.1:9300/callback",
  });
  if (!request.ok) throw new Error(request.error.kind);
  const { pendingSession, authorizationUrl } = request.value;
  const query = new URL(authorizationUrl).searchParams;
  expect(query.get("resource")).toBe(resource);
  expect(query.get("code_challenge_method")).toBe("S256");
  expect(query.get("code_challenge")).toBe(
    createHash("sha256")
      .update(pendingSession.codeVerifier)
      .digest("base64url"),
  );
  const requests: URLSearchParams[] = [];
  const client = createOAuth21Client({
    credentialStore: createInMemoryCredentialStore(),
    async fetchFn(input) {
      requests.push(new URLSearchParams(input.body));
      return ok({
        status: 200,
        headers: {},
        bodyText: JSON.stringify({
          access_token: "fixture",
          token_type: "Bearer",
        }),
      });
    },
  });
  const exchange = await client.exchangeAuthorizationCode({
    pendingSession,
    tokenEndpoint,
    callback: { state: pendingSession.state, code: "fixture" },
  });
  expect(exchange).toMatchObject({ ok: true, value: { resource } });
  expect(requests).toHaveLength(1);
  expect(requests[0]?.get("code_verifier")).toBe(pendingSession.codeVerifier);
  expect(requests[0]?.get("resource")).toBe(resource);
  expect(
    await client.getValidAccessToken({
      serverId,
      clientId,
      tokenEndpoint,
      resource: "https://mail.example.test/mcp",
    }),
  ).toMatchObject({ ok: false, error: { kind: "oauth-resource-mismatch" } });
});

async function withGateway(
  check: (
    gateway: ExternalMcpGateway,
    sent: readonly unknown[],
  ) => Promise<void>,
) {
  const sent: unknown[] = [];
  const registry = createExternalMcpRegistry({
    credentialStore: createInMemoryCredentialStore(),
    createTransportClient: () => ({
      serverId,
      async connect() {
        return ok({
          protocolVersion: "2025-03-26",
          serverInfo: { name: "Calendar", version: "1" },
        });
      },
      async listTools() {
        return ok([
          { name: "create", inputSchema: {}, riskLevel: "write" },
          {
            name: "list",
            inputSchema: {},
            riskLevel: "read",
            annotations: { readOnlyHint: true },
          },
        ]);
      },
      async callTool(input) {
        sent.push({ name: input.name, arguments: input.arguments });
        return ok({ content: [], isError: false });
      },
      async close() {},
    }),
  });
  const sql = createBunSqliteAdapter(":memory:");
  try {
    const auditLog = createSqliteAuditLogRepository(sql);
    expect(await auditLog.initialize()).toEqual(ok(undefined));
    expect(
      registry.registerServer({
        serverId,
        displayName: "Calendar",
        transport: "http",
        endpointUrl: resource,
      }),
    ).toEqual(ok(undefined));
    expect(await registry.connect(serverId)).toMatchObject({
      ok: true,
      value: { state: "Connected", toolCount: 2 },
    });
    await check(createExternalMcpGateway({ registry, auditLog }), sent);
  } finally {
    sql.close();
    await registry.closeAll();
  }
}

test("[control:mcp-approval] A1 permits one write with the approved arguments", () =>
  withGateway(async (gateway, sent) => {
    const proposed = await gateway.proposeToolCall({
      serverId,
      toolName: "create",
      arguments: { day: 1 },
      contextRecordings: [],
    });
    if (!proposed.ok) throw new Error(proposed.error.kind);
    const { callId, payloadSha256 } = proposed.value;
    expect(proposed.value.status).toBe("AwaitingApproval");
    expect(await gateway.executeToolCall({ callId })).toMatchObject({
      ok: false,
      error: { kind: "unapproved-write-blocked" },
    });
    const approved = await gateway.approveToolCall({
      callId,
      approvedByOwner: true,
      expectedPayloadSha256: payloadSha256,
      acknowledgedTaint: false,
      acknowledgedRecordingIds: [],
    });
    if (!approved.ok) throw new Error(approved.error.kind);
    const execution = { callId, approvalToken: approved.value.approvalToken };
    expect(
      await gateway.executeToolCall({
        ...execution,
        overrideArguments: { day: 2 },
      }),
    ).toMatchObject({
      ok: false,
      error: { kind: "payload-digest-mismatch", expected: payloadSha256 },
    });
    expect(sent).toEqual([]);
    expect(await gateway.executeToolCall(execution)).toMatchObject({
      ok: true,
      value: { state: { status: "Executed" } },
    });
    expect(await gateway.executeToolCall(execution)).toMatchObject({
      ok: false,
      error: { kind: "approval-already-consumed" },
    });
    expect(sent).toEqual([{ name: "create", arguments: { day: 1 } }]);
  }));

test("[control:mcp-taint] A2 requires acknowledgement of each LocalOnly recording even for a read", () =>
  withGateway(async (gateway, sent) => {
    const contextRecordings = ["a", "b"].map((id) =>
      toAssistantContextRecording(id, DEFAULT_RECORDING_POLICY),
    );
    const proposed = await gateway.proposeToolCall({
      serverId,
      toolName: "list",
      arguments: {},
      contextRecordings,
    });
    if (!proposed.ok) throw new Error(proposed.error.kind);
    const { callId, payloadSha256 } = proposed.value;
    expect(proposed.value).toMatchObject({
      status: "AwaitingApproval",
      riskLevel: "read",
      taintWarning: {
        code: "local-only-taint",
        taintedRecordingIds: ["a", "b"],
      },
    });
    const approval = {
      callId,
      approvedByOwner: true,
      expectedPayloadSha256: payloadSha256,
      acknowledgedTaint: true,
    };
    expect(
      await gateway.approveToolCall({
        ...approval,
        acknowledgedRecordingIds: ["a"],
      }),
    ).toMatchObject({
      ok: false,
      error: {
        kind: "taint-acknowledgement-required",
        missingRecordingIds: ["b"],
      },
    });
    expect(await gateway.executeToolCall({ callId })).toMatchObject({
      ok: false,
      error: { kind: "taint-acknowledgement-required" },
    });
    expect(
      await gateway.guardCloudAssistantDispatch({
        providerId: "cloud",
        targetProviderIsCloud: true,
        contextRecordings,
      }),
    ).toMatchObject({
      ok: true,
      value: {
        kind: "blocked",
        code: "local-only-cloud-blocked",
        blockedRecordingIds: ["a", "b"],
      },
    });
    expect(sent).toEqual([]);
    const approved = await gateway.approveToolCall({
      ...approval,
      acknowledgedRecordingIds: ["a", "b"],
    });
    if (!approved.ok) throw new Error(approved.error.kind);
    expect(
      await gateway.executeToolCall({
        callId,
        approvalToken: approved.value.approvalToken,
      }),
    ).toMatchObject({ ok: true, value: { state: { status: "Executed" } } });
    expect(sent).toEqual([{ name: "list", arguments: {} }]);
  }));

test("[control:mcp-audit] SQLite preserves the redacted audit row after update and delete attempts", async () => {
  const sql = createBunSqliteAdapter(":memory:");
  try {
    const audit = createSqliteAuditLogRepository(sql);
    expect(await audit.initialize()).toEqual(ok(undefined));
    const digest = sha256PayloadDigest("{}");
    if (!digest.ok) throw new Error(digest.error.kind);
    const row = await audit.append({
      door: "desktop",
      actorKind: "internal_assistant",
      serverId,
      toolName: "list",
      riskLevel: "read",
      decision: "allowed",
      taintedRecordingIds: [],
      payloadDigest: digest.value,
      metadata: {
        authorization: "Bearer fixture",
        url: "/callback?code=a[b](c)&page=1",
      },
      createdAtMs: 1,
    });
    if (!row.ok) throw new Error(row.error.kind);
    expect(row.value.metadataJson).toBe(
      '{"authorization":"[REDACTED]","url":"/callback?code=[REDACTED]&page=1"}',
    );
    for (const statement of [
      "UPDATE api_audit_log SET metadata_json = '{}' WHERE audit_id = ?",
      "DELETE FROM api_audit_log WHERE audit_id = ?",
    ]) {
      expect(await sql.run(statement, [row.value.auditId])).toMatchObject({
        ok: false,
        error: {
          kind: "sql-error",
          message: expect.stringContaining("api_audit_log is append-only"),
        },
      });
    }
    expect(await audit.listEntries()).toEqual(ok([row.value]));
  } finally {
    sql.close();
  }
});

test("[control:mcp-redaction] identity and composition preserve redacted error text", () => {
  const id = (text: string) => text;
  const compose = (g: typeof id, f: typeof id) => (text: string) => g(f(text));
  const input = "  Authorization: Bearer fixture  ";
  const expected = "Authorization: Bearer [REDACTED]";
  for (const { redact, output } of [
    { redact: redactSecrets, output: "  Authorization: Bearer [REDACTED]  " },
    { redact: redactErrorMessage, output: expected },
  ]) {
    expect(compose(id, redact)(input)).toBe(output);
    expect(compose(redact, id)(input)).toBe(output);
  }
  expect(
    compose(compose(redactErrorMessage, redactSecrets), redactSecrets)(input),
  ).toBe(expected);
  expect(
    compose(redactErrorMessage, compose(redactSecrets, redactSecrets))(input),
  ).toBe(expected);
});
