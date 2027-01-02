import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import {
  API_AUDIT_DECISIONS,
  API_AUDIT_LOG_SCHEMA_STATEMENTS,
  ASSISTANT_AUDIT_SCHEMA_STATEMENTS,
  DEFAULT_RECORDING_POLICY,
  MCP_VISIBILITIES,
  STAGE_INFERENCE_POLICIES,
  buildApiAuditLogEntry,
  canonicalJsonStringify,
  classifyExternalMcpToolRisk,
  computeToolCallPayloadDigest,
  createProposedToolCall,
  evaluateCloudAssistantDispatch,
  evaluateExternalMcpTaint,
  parseApiAuditLogRow,
  parsePayloadDigest,
  redactAuditValue,
  redactErrorMessage,
  redactSecrets,
  sha256HexSync,
  stepToolCall,
  toAssistantContextRecording,
  type AssistantContextRecording,
  type ExternalMcpToolAnnotations,
  type ExternalMcpToolRisk,
  type PayloadDigest,
  type ToolCallEvent,
  type ToolCallState,
} from "../src/index";

function createMulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffle<A>(items: readonly A[], nextRand: () => number): A[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(nextRand() * (i + 1));
    const left = copy[i];
    const right = copy[j];
    if (left !== undefined && right !== undefined) {
      copy[i] = right;
      copy[j] = left;
    }
  }
  return copy;
}

function mustDigest(raw: string): PayloadDigest {
  const parsed = parsePayloadDigest(raw);
  if (!parsed.ok) {
    throw new Error(`Invalid test digest: ${raw}`);
  }
  return parsed.value;
}

const CLEAN_CLOUD_RECORDING: AssistantContextRecording = {
  recordingId: "rec-cloud-1",
  audioInferencePolicy: "CloudAllowed",
  textInferencePolicy: "CloudAllowed",
  mcpVisibility: "CloudMirrorPlaintext",
};

const LOCAL_ONLY_RECORDING: AssistantContextRecording =
  toAssistantContextRecording("rec-local-1", DEFAULT_RECORDING_POLICY);

const LOCAL_AUDIO_CLOUD_TEXT_RECORDING: AssistantContextRecording = {
  recordingId: "rec-hybrid-1",
  audioInferencePolicy: "LocalOnly",
  textInferencePolicy: "CloudAllowed",
  mcpVisibility: "HubMcpOnly",
};

describe("pure SHA-256 and canonical ToolCall payload digest", () => {
  test("sha256HexSync matches NIST vectors and node:crypto across empty, ASCII and multi-block UTF-8 inputs", () => {
    const samples = [
      "",
      "abc",
      "abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq",
      "CoMinutes LocalOnly assistant payload — 日本語テスト — " +
        "x".repeat(512),
    ];

    expect(sha256HexSync("")).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
    expect(sha256HexSync("abc")).toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );

    for (const sample of samples) {
      const expected = createHash("sha256")
        .update(sample, "utf8")
        .digest("hex");
      expect(sha256HexSync(sample)).toBe(expected);
      expect(sha256HexSync(new TextEncoder().encode(sample))).toBe(expected);
    }
  });

  test("canonicalJsonStringify is invariant under object key permutations and rejects non-JSON values", () => {
    const left = canonicalJsonStringify({
      b: 2,
      a: { y: [true, null, "ok"], x: 1 },
      ignored: undefined,
    });
    const right = canonicalJsonStringify({
      a: { x: 1, y: [true, null, "ok"] },
      b: 2,
    });
    expect(left).toEqual({
      ok: true,
      value: '{"a":{"x":1,"y":[true,null,"ok"]},"b":2}',
    });
    expect(left).toEqual(right);

    expect(canonicalJsonStringify({ bad: Number.NaN }).ok).toBe(false);
    expect(canonicalJsonStringify({ bad: Number.POSITIVE_INFINITY }).ok).toBe(
      false,
    );
    expect(canonicalJsonStringify({ bad: 1n }).ok).toBe(false);

    const cyclic: Record<string, unknown> = {};
    cyclic["self"] = cyclic;
    expect(canonicalJsonStringify(cyclic).ok).toBe(false);
  });

  test("computeToolCallPayloadDigest binds server, tool, arguments, riskLevel and canonical taintedRecordingIds", () => {
    const first = computeToolCallPayloadDigest({
      serverId: "mcp-mail",
      toolName: "draft_email",
      arguments: {
        subject: "Follow-up",
        body: "Summary",
        recipients: ["person-a"],
      },
      riskLevel: "write",
      taintedRecordingIds: ["rec-b", "rec-a", "rec-b"],
    });
    const reordered = computeToolCallPayloadDigest({
      serverId: "mcp-mail",
      toolName: "draft_email",
      arguments: {
        recipients: ["person-a"],
        body: "Summary",
        subject: "Follow-up",
      },
      riskLevel: "write",
      taintedRecordingIds: ["rec-a", "rec-b"],
    });
    const mutatedArg = computeToolCallPayloadDigest({
      serverId: "mcp-mail",
      toolName: "draft_email",
      arguments: {
        subject: "Follow-up!",
        body: "Summary",
        recipients: ["person-a"],
      },
      riskLevel: "write",
      taintedRecordingIds: ["rec-a", "rec-b"],
    });
    const mutatedServer = computeToolCallPayloadDigest({
      serverId: "mcp-mail-2",
      toolName: "draft_email",
      arguments: {
        subject: "Follow-up",
        body: "Summary",
        recipients: ["person-a"],
      },
      riskLevel: "write",
      taintedRecordingIds: ["rec-a", "rec-b"],
    });
    const mutatedTaint = computeToolCallPayloadDigest({
      serverId: "mcp-mail",
      toolName: "draft_email",
      arguments: {
        subject: "Follow-up",
        body: "Summary",
        recipients: ["person-a"],
      },
      riskLevel: "write",
      taintedRecordingIds: ["rec-a"],
    });

    expect(first.ok).toBe(true);
    expect(reordered).toEqual(first);
    expect(mutatedArg).not.toEqual(first);
    expect(mutatedServer).not.toEqual(first);
    expect(mutatedTaint).not.toEqual(first);
  });
});

test("proposal snapshots nested arguments and freezes all JSON containers", () => {
  const item = { size: 1 };
  const proposed = createProposedToolCall({
    callId: "nested",
    serverId: "task",
    toolName: "create",
    arguments: { items: [item] },
    contextRecordings: [],
    proposedAtMs: 1,
  });
  if (!proposed.ok) throw new Error(proposed.error.kind);
  item.size = 2;
  expect(proposed.value.arguments).toEqual({ items: [{ size: 1 }] });
  const items = proposed.value.arguments["items"];
  expect(Object.isFrozen(proposed.value.arguments)).toBe(true);
  expect(Object.isFrozen(items)).toBe(true);
  expect(Array.isArray(items) && Object.isFrozen(items[0])).toBe(true);
});

describe("ToolCall risk classification and approval state machine [prop:external-mcp-approval]", () => {
  test("classifyExternalMcpToolRisk fails closed to write unless readOnlyHint is true and destructiveHint is not true", () => {
    const cases: ReadonlyArray<{
      readonly label: string;
      readonly annotations: ExternalMcpToolAnnotations | null | undefined;
      readonly expected: ExternalMcpToolRisk;
    }> = [
      {
        label: "missing annotations",
        annotations: undefined,
        expected: "write",
      },
      { label: "null annotations", annotations: null, expected: "write" },
      { label: "empty annotations", annotations: {}, expected: "write" },
      {
        label: "readOnlyHint false",
        annotations: { readOnlyHint: false },
        expected: "write",
      },
      {
        label: "readOnlyHint true and destructiveHint true",
        annotations: { readOnlyHint: true, destructiveHint: true },
        expected: "write",
      },
      {
        label: "readOnlyHint true without destructiveHint",
        annotations: { readOnlyHint: true },
        expected: "read",
      },
      {
        label: "readOnlyHint true and destructiveHint false",
        annotations: {
          readOnlyHint: true,
          destructiveHint: false,
          openWorldHint: true,
        },
        expected: "read",
      },
    ];

    for (const row of cases) {
      expect(classifyExternalMcpToolRisk(row.annotations)).toBe(row.expected);
    }
  });

  test("A1 law: no ExternalMcp write tool executes without an Approved transition matching exact digest and single-use token", () => {
    const proposedRes = createProposedToolCall({
      callId: "call-write-1",
      serverId: "mcp-linear",
      toolName: "create_issue",
      arguments: { title: "Ship B10/S1", team: "ENG" },
      annotations: { readOnlyHint: false, destructiveHint: false },
      contextRecordings: [CLEAN_CLOUD_RECORDING],
      proposedAtMs: 1_000,
    });
    expect(proposedRes.ok).toBe(true);
    if (!proposedRes.ok) return;
    const proposed = proposedRes.value;
    expect(proposed.status).toBe("Proposed");
    expect(proposed.riskLevel).toBe("write");
    expect(proposed.requiresApproval).toBe(true);

    const directExec = stepToolCall(proposed, {
      kind: "execute",
      presentedPayloadSha256: proposed.payloadSha256,
      executedAtMs: 1_001,
      resultDigest: mustDigest("1".repeat(64)),
    });
    expect(directExec).toEqual({
      ok: false,
      error: {
        kind: "unapproved-write-blocked",
        callId: "call-write-1",
        status: "Proposed",
      },
    });

    const awaitingRes = stepToolCall(proposed, {
      kind: "request-approval",
      requestedAtMs: 1_002,
    });
    expect(awaitingRes.ok).toBe(true);
    if (!awaitingRes.ok) return;
    expect(awaitingRes.value.status).toBe("AwaitingApproval");

    const awaitingExec = stepToolCall(awaitingRes.value, {
      kind: "execute",
      presentedPayloadSha256: proposed.payloadSha256,
      executedAtMs: 1_003,
      resultDigest: mustDigest("1".repeat(64)),
    });
    expect(awaitingExec).toEqual({
      ok: false,
      error: {
        kind: "unapproved-write-blocked",
        callId: "call-write-1",
        status: "AwaitingApproval",
      },
    });

    const unownedApproval = stepToolCall(awaitingRes.value, {
      kind: "approve",
      approvedByOwner: false,
      approvalToken: "tok-1",
      expectedPayloadSha256: proposed.payloadSha256,
      acknowledgedTaint: false,
      acknowledgedRecordingIds: [],
      approvedAtMs: 1_004,
    });
    expect(unownedApproval.ok).toBe(false);

    const mismatchedDigestApproval = stepToolCall(awaitingRes.value, {
      kind: "approve",
      approvedByOwner: true,
      approvalToken: "tok-1",
      expectedPayloadSha256: mustDigest("f".repeat(64)),
      acknowledgedTaint: false,
      acknowledgedRecordingIds: [],
      approvedAtMs: 1_004,
    });
    expect(mismatchedDigestApproval).toEqual({
      ok: false,
      error: {
        kind: "payload-digest-mismatch",
        expected: proposed.payloadSha256,
        presented: mustDigest("f".repeat(64)),
      },
    });

    const approvedRes = stepToolCall(awaitingRes.value, {
      kind: "approve",
      approvedByOwner: true,
      approvalToken: "tok-single-use-1",
      expectedPayloadSha256: proposed.payloadSha256,
      acknowledgedTaint: false,
      acknowledgedRecordingIds: [],
      approvedAtMs: 1_005,
    });
    expect(approvedRes.ok).toBe(true);
    if (!approvedRes.ok) return;
    expect(approvedRes.value.status).toBe("Approved");

    const tamperedExec = stepToolCall(approvedRes.value, {
      kind: "execute",
      approvalToken: "tok-single-use-1",
      presentedPayloadSha256: mustDigest("2".repeat(64)),
      executedAtMs: 1_006,
      resultDigest: mustDigest("1".repeat(64)),
    });
    expect(tamperedExec).toEqual({
      ok: false,
      error: {
        kind: "payload-digest-mismatch",
        expected: proposed.payloadSha256,
        presented: mustDigest("2".repeat(64)),
      },
    });

    const wrongTokenExec = stepToolCall(approvedRes.value, {
      kind: "execute",
      approvalToken: "tok-wrong",
      presentedPayloadSha256: proposed.payloadSha256,
      executedAtMs: 1_006,
      resultDigest: mustDigest("1".repeat(64)),
    });
    expect(wrongTokenExec).toEqual({
      ok: false,
      error: {
        kind: "approval-token-mismatch",
        callId: "call-write-1",
      },
    });

    const executedRes = stepToolCall(approvedRes.value, {
      kind: "execute",
      approvalToken: "tok-single-use-1",
      presentedPayloadSha256: proposed.payloadSha256,
      executedAtMs: 1_007,
      resultDigest: mustDigest("3".repeat(64)),
    });
    expect(executedRes.ok).toBe(true);
    if (!executedRes.ok) return;
    expect(executedRes.value.status).toBe("Executed");

    const replayRes = stepToolCall(executedRes.value, {
      kind: "execute",
      approvalToken: "tok-single-use-1",
      presentedPayloadSha256: proposed.payloadSha256,
      executedAtMs: 1_008,
      resultDigest: mustDigest("3".repeat(64)),
    });
    expect(replayRes).toEqual({
      ok: false,
      error: {
        kind: "approval-already-consumed",
        callId: "call-write-1",
        status: "Executed",
      },
    });
  });

  test("failed execution after approval consumes single-use approval token and prevents replay", () => {
    const proposedRes = createProposedToolCall({
      callId: "call-fail-1",
      serverId: "mcp-cal",
      toolName: "create_event",
      arguments: { title: "Review" },
      annotations: undefined,
      contextRecordings: [],
      proposedAtMs: 2_000,
    });
    if (!proposedRes.ok) throw new Error("expected proposed");
    const awaiting = stepToolCall(proposedRes.value, {
      kind: "request-approval",
      requestedAtMs: 2_001,
    });
    if (!awaiting.ok) throw new Error("expected awaiting");
    const approved = stepToolCall(awaiting.value, {
      kind: "approve",
      approvedByOwner: true,
      approvalToken: "tok-fail-1",
      expectedPayloadSha256: proposedRes.value.payloadSha256,
      acknowledgedTaint: false,
      acknowledgedRecordingIds: [],
      approvedAtMs: 2_002,
    });
    if (!approved.ok) throw new Error("expected approved");

    const failed = stepToolCall(approved.value, {
      kind: "fail-execution",
      approvalToken: "tok-fail-1",
      presentedPayloadSha256: proposedRes.value.payloadSha256,
      failedAtMs: 2_003,
      errorCode: "transport-error",
      errorMessage: "upstream Authorization: Bearer secret_abc123456789 failed",
    });
    expect(failed.ok).toBe(true);
    if (!failed.ok) return;
    expect(failed.value.status).toBe("Failed");
    if (failed.value.status === "Failed") {
      expect(failed.value.errorMessage).not.toContain("secret_abc123456789");
    }

    const replayAfterFail = stepToolCall(failed.value, {
      kind: "execute",
      approvalToken: "tok-fail-1",
      presentedPayloadSha256: proposedRes.value.payloadSha256,
      executedAtMs: 2_004,
      resultDigest: mustDigest("4".repeat(64)),
    });
    expect(replayAfterFail).toEqual({
      ok: false,
      error: {
        kind: "approval-already-consumed",
        callId: "call-fail-1",
        status: "Failed",
      },
    });
  });

  test("seeded property check [prop:external-mcp-approval]: arbitrary event sequences never execute an unapproved write or execute twice", () => {
    const nextRand = createMulberry32(0xb10a1);
    const annotationPool: ReadonlyArray<
      ExternalMcpToolAnnotations | undefined
    > = [
      undefined,
      {},
      { readOnlyHint: false },
      { readOnlyHint: true, destructiveHint: true },
      { readOnlyHint: true, destructiveHint: false },
    ];

    for (let trial = 0; trial < 120; trial++) {
      const annotations = annotationPool[trial % annotationPool.length];
      const tainted = nextRand() > 0.5;
      const proposedRes = createProposedToolCall({
        callId: `call-prop-${trial}`,
        serverId: `srv-${trial % 3}`,
        toolName: `tool_${trial % 5}`,
        arguments: { n: trial, flag: tainted },
        annotations,
        contextRecordings: tainted
          ? [LOCAL_ONLY_RECORDING, CLEAN_CLOUD_RECORDING]
          : [CLEAN_CLOUD_RECORDING],
        proposedAtMs: 10_000 + trial * 100,
      });
      expect(proposedRes.ok).toBe(true);
      if (!proposedRes.ok) return;

      let state: ToolCallState = proposedRes.value;
      let sawApproved = false;
      let executionCount = 0;
      const token = `tok-${trial}`;
      const wrongDigest = mustDigest("9".repeat(64));

      for (let step = 0; step < 12; step++) {
        const pick = Math.floor(nextRand() * 6);
        const now = 10_000 + trial * 100 + step + 1;
        let event: ToolCallEvent;
        if (pick === 0) {
          event = { kind: "request-approval", requestedAtMs: now };
        } else if (pick === 1) {
          event = {
            kind: "approve",
            approvedByOwner: nextRand() > 0.2,
            approvalToken: token,
            expectedPayloadSha256:
              nextRand() > 0.2 ? state.payloadSha256 : wrongDigest,
            acknowledgedTaint: nextRand() > 0.3,
            acknowledgedRecordingIds:
              nextRand() > 0.3 ? [...state.taintedRecordingIds] : [],
            approvedAtMs: now,
          };
        } else if (pick === 2) {
          event = {
            kind: "reject",
            rejectedAtMs: now,
            reason: "owner-declined",
          };
        } else if (pick === 3 || pick === 4) {
          event = {
            kind: "execute",
            approvalToken: nextRand() > 0.2 ? token : "wrong-tok",
            presentedPayloadSha256:
              nextRand() > 0.2 ? state.payloadSha256 : wrongDigest,
            executedAtMs: now,
            resultDigest: mustDigest("5".repeat(64)),
          };
        } else {
          event = {
            kind: "fail-execution",
            approvalToken: token,
            presentedPayloadSha256: state.payloadSha256,
            failedAtMs: now,
            errorCode: "upstream-error",
            errorMessage: "upstream failure",
          };
        }

        const next = stepToolCall(state, event);
        if (next.ok) {
          if (next.value.status === "Approved") {
            sawApproved = true;
          }
          if (next.value.status === "Executed") {
            executionCount += 1;
            if (
              state.riskLevel === "write" ||
              state.taintedRecordingIds.length > 0
            ) {
              expect(sawApproved).toBe(true);
            }
          }
          state = next.value;
        }
        expect(executionCount).toBeLessThanOrEqual(1);
      }
    }
  });
});

describe("LocalOnly taint guard and cloud LLM dispatch [prop:assistant-taint-guard]", () => {
  test("A2 law: LocalOnly text or audio blocks cloud LLM dispatch unless explicit owner override names every blocked recording", () => {
    const blockedText = evaluateCloudAssistantDispatch({
      contextRecordings: [CLEAN_CLOUD_RECORDING, LOCAL_ONLY_RECORDING],
      targetProviderIsCloud: true,
    });
    expect(blockedText).toEqual({
      kind: "blocked",
      code: "local-only-cloud-blocked",
      blockedRecordingIds: ["rec-local-1"],
      missingOverrideRecordingIds: ["rec-local-1"],
    });

    const localAllowed = evaluateCloudAssistantDispatch({
      contextRecordings: [LOCAL_ONLY_RECORDING],
      targetProviderIsCloud: false,
    });
    expect(localAllowed).toEqual({
      kind: "allowed",
      reason: "local-provider",
      localOnlyRecordingIds: ["rec-local-1"],
      overriddenRecordingIds: [],
    });

    const hybridTextOnly = evaluateCloudAssistantDispatch({
      contextRecordings: [LOCAL_AUDIO_CLOUD_TEXT_RECORDING],
      targetProviderIsCloud: true,
      includesAudio: false,
    });
    expect(hybridTextOnly).toEqual({
      kind: "allowed",
      reason: "policy-permitted",
      localOnlyRecordingIds: [],
      overriddenRecordingIds: [],
    });

    const hybridWithAudio = evaluateCloudAssistantDispatch({
      contextRecordings: [LOCAL_AUDIO_CLOUD_TEXT_RECORDING],
      targetProviderIsCloud: true,
      includesAudio: true,
    });
    expect(hybridWithAudio).toEqual({
      kind: "blocked",
      code: "local-only-cloud-blocked",
      blockedRecordingIds: ["rec-hybrid-1"],
      missingOverrideRecordingIds: ["rec-hybrid-1"],
    });

    const partialOverride = evaluateCloudAssistantDispatch({
      contextRecordings: [
        LOCAL_ONLY_RECORDING,
        LOCAL_AUDIO_CLOUD_TEXT_RECORDING,
      ],
      targetProviderIsCloud: true,
      includesAudio: true,
      explicitOverride: {
        approvedByOwner: true,
        acknowledgedRecordingIds: ["rec-local-1"],
      },
    });
    expect(partialOverride).toEqual({
      kind: "blocked",
      code: "local-only-cloud-blocked",
      blockedRecordingIds: ["rec-hybrid-1", "rec-local-1"],
      missingOverrideRecordingIds: ["rec-hybrid-1"],
    });

    const unownedOverride = evaluateCloudAssistantDispatch({
      contextRecordings: [LOCAL_ONLY_RECORDING],
      targetProviderIsCloud: true,
      explicitOverride: {
        approvedByOwner: false,
        acknowledgedRecordingIds: ["rec-local-1"],
      },
    });
    expect(unownedOverride).toEqual({
      kind: "blocked",
      code: "local-only-cloud-blocked",
      blockedRecordingIds: ["rec-local-1"],
      missingOverrideRecordingIds: ["rec-local-1"],
    });

    const fullOverride = evaluateCloudAssistantDispatch({
      contextRecordings: [
        LOCAL_ONLY_RECORDING,
        LOCAL_AUDIO_CLOUD_TEXT_RECORDING,
      ],
      targetProviderIsCloud: true,
      includesAudio: true,
      explicitOverride: {
        approvedByOwner: true,
        acknowledgedRecordingIds: ["rec-local-1", "rec-hybrid-1"],
      },
    });
    expect(fullOverride).toEqual({
      kind: "allowed",
      reason: "explicit-owner-override",
      localOnlyRecordingIds: ["rec-hybrid-1", "rec-local-1"],
      overriddenRecordingIds: ["rec-hybrid-1", "rec-local-1"],
    });
  });

  test("A2 law: ExternalMcp taint attaches TaintWarning and requires approval + taint acknowledgement for read and write tools", () => {
    const cleanRead = evaluateExternalMcpTaint({
      contextRecordings: [CLEAN_CLOUD_RECORDING],
      toolRisk: "read",
    });
    expect(cleanRead).toEqual({
      status: "clean",
      taintedRecordingIds: [],
      requiresApproval: false,
      requiresTaintAcknowledgement: false,
    });

    const cleanWrite = evaluateExternalMcpTaint({
      contextRecordings: [CLEAN_CLOUD_RECORDING],
      toolRisk: "write",
    });
    expect(cleanWrite).toEqual({
      status: "clean",
      taintedRecordingIds: [],
      requiresApproval: true,
      requiresTaintAcknowledgement: false,
    });

    const visibilityLocalOnly: AssistantContextRecording = {
      recordingId: "rec-vis-local",
      audioInferencePolicy: "CloudAllowed",
      textInferencePolicy: "CloudAllowed",
      mcpVisibility: "LocalOnly",
    };

    const taintedRead = evaluateExternalMcpTaint({
      contextRecordings: [CLEAN_CLOUD_RECORDING, visibilityLocalOnly],
      toolRisk: "read",
      payloadExcerpt: "agenda excerpt",
    });
    expect(taintedRead.status).toBe("tainted");
    if (taintedRead.status === "tainted") {
      expect(taintedRead.taintedRecordingIds).toEqual(["rec-vis-local"]);
      expect(taintedRead.requiresApproval).toBe(true);
      expect(taintedRead.requiresTaintAcknowledgement).toBe(true);
      expect(taintedRead.warning.code).toBe("local-only-taint");
      expect(taintedRead.warning.taintedRecordingIds).toEqual([
        "rec-vis-local",
      ]);
      expect(taintedRead.warning.hasPayloadExcerpt).toBe(true);
    }

    const taintedProposal = createProposedToolCall({
      callId: "call-tainted-read",
      serverId: "mcp-cal",
      toolName: "list_events",
      arguments: { query: "standup" },
      annotations: { readOnlyHint: true, destructiveHint: false },
      contextRecordings: [visibilityLocalOnly, LOCAL_ONLY_RECORDING],
      proposedAtMs: 3_000,
    });
    expect(taintedProposal.ok).toBe(true);
    if (!taintedProposal.ok) return;
    expect(taintedProposal.value.riskLevel).toBe("read");
    expect(taintedProposal.value.requiresApproval).toBe(true);
    expect(taintedProposal.value.requiresTaintAcknowledgement).toBe(true);
    expect(taintedProposal.value.taintedRecordingIds).toEqual([
      "rec-local-1",
      "rec-vis-local",
    ]);

    const awaiting = stepToolCall(taintedProposal.value, {
      kind: "request-approval",
      requestedAtMs: 3_001,
    });
    if (!awaiting.ok) throw new Error("expected awaiting");

    const missingAck = stepToolCall(awaiting.value, {
      kind: "approve",
      approvedByOwner: true,
      approvalToken: "tok-taint-1",
      expectedPayloadSha256: taintedProposal.value.payloadSha256,
      acknowledgedTaint: false,
      acknowledgedRecordingIds: ["rec-local-1", "rec-vis-local"],
      approvedAtMs: 3_002,
    });
    expect(missingAck.ok).toBe(false);

    const partialIdsAck = stepToolCall(awaiting.value, {
      kind: "approve",
      approvedByOwner: true,
      approvalToken: "tok-taint-1",
      expectedPayloadSha256: taintedProposal.value.payloadSha256,
      acknowledgedTaint: true,
      acknowledgedRecordingIds: ["rec-local-1"],
      approvedAtMs: 3_002,
    });
    expect(partialIdsAck.ok).toBe(false);

    const fullAck = stepToolCall(awaiting.value, {
      kind: "approve",
      approvedByOwner: true,
      approvalToken: "tok-taint-1",
      expectedPayloadSha256: taintedProposal.value.payloadSha256,
      acknowledgedTaint: true,
      acknowledgedRecordingIds: ["rec-vis-local", "rec-local-1"],
      approvedAtMs: 3_002,
    });
    expect(fullAck.ok).toBe(true);
  });

  test("A2 law: empty or whitespace-only recording IDs fail closed in cloud dispatch, taint evaluation and proposal creation", () => {
    const blankLocalOnly = toAssistantContextRecording(
      "   ",
      DEFAULT_RECORDING_POLICY,
    );
    const emptyLocalOnly = toAssistantContextRecording(
      "",
      DEFAULT_RECORDING_POLICY,
    );

    const cloudBlank = evaluateCloudAssistantDispatch({
      contextRecordings: [blankLocalOnly],
      targetProviderIsCloud: true,
    });
    expect(cloudBlank).toEqual({
      kind: "blocked",
      code: "invalid-recording-id",
      blockedRecordingIds: [],
      missingOverrideRecordingIds: [],
      invalidRecordingCount: 1,
    });

    const cloudBlankWithOverride = evaluateCloudAssistantDispatch({
      contextRecordings: [blankLocalOnly, LOCAL_ONLY_RECORDING],
      targetProviderIsCloud: true,
      explicitOverride: {
        approvedByOwner: true,
        acknowledgedRecordingIds: ["rec-local-1", "   "],
      },
    });
    expect(cloudBlankWithOverride).toEqual({
      kind: "blocked",
      code: "invalid-recording-id",
      blockedRecordingIds: ["rec-local-1"],
      missingOverrideRecordingIds: ["rec-local-1"],
      invalidRecordingCount: 1,
    });

    const taintBlankRead = evaluateExternalMcpTaint({
      contextRecordings: [blankLocalOnly, emptyLocalOnly],
      toolRisk: "read",
    });
    expect(taintBlankRead).toEqual({
      status: "blocked",
      code: "invalid-recording-id",
      invalidRecordingCount: 2,
      taintedRecordingIds: [],
      requiresApproval: true,
      requiresTaintAcknowledgement: true,
    });

    const proposedBlank = createProposedToolCall({
      callId: "call-blank-rec",
      serverId: "mcp-cal",
      toolName: "list_events",
      arguments: { query: "standup" },
      annotations: { readOnlyHint: true, destructiveHint: false },
      contextRecordings: [blankLocalOnly],
      proposedAtMs: 3_100,
    });
    expect(proposedBlank).toEqual({
      ok: false,
      error: {
        kind: "invalid-recording-id",
        invalidRecordingCount: 1,
      },
    });
  });

  test("seeded property check [prop:assistant-taint-guard]: order-invariant, idempotent and fail-closed over all policy combinations", () => {
    const nextRand = createMulberry32(0xb10a2);

    for (let trial = 0; trial < 100; trial++) {
      const count = Math.floor(nextRand() * 6);
      const recordings: AssistantContextRecording[] = [];
      for (let i = 0; i < count; i++) {
        const audio =
          STAGE_INFERENCE_POLICIES[
            Math.floor(nextRand() * STAGE_INFERENCE_POLICIES.length)
          ] ?? "LocalOnly";
        const text =
          STAGE_INFERENCE_POLICIES[
            Math.floor(nextRand() * STAGE_INFERENCE_POLICIES.length)
          ] ?? "LocalOnly";
        const visibility =
          MCP_VISIBILITIES[Math.floor(nextRand() * MCP_VISIBILITIES.length)] ??
          "LocalOnly";
        recordings.push({
          recordingId: `rec-${i}`,
          audioInferencePolicy: audio,
          textInferencePolicy: text,
          mcpVisibility: visibility,
        });
      }

      const includesAudio = nextRand() > 0.5;
      const expectedCloudBlocked = Array.from(
        new Set(
          recordings
            .filter(
              (rec) =>
                rec.textInferencePolicy === "LocalOnly" ||
                (includesAudio && rec.audioInferencePolicy === "LocalOnly"),
            )
            .map((rec) => rec.recordingId),
        ),
      ).sort();

      const cloudDecision = evaluateCloudAssistantDispatch({
        contextRecordings: recordings,
        targetProviderIsCloud: true,
        includesAudio,
      });
      const shuffledCloud = evaluateCloudAssistantDispatch({
        contextRecordings: shuffle(recordings, nextRand),
        targetProviderIsCloud: true,
        includesAudio,
      });
      const duplicatedCloud = evaluateCloudAssistantDispatch({
        contextRecordings: [...recordings, ...recordings],
        targetProviderIsCloud: true,
        includesAudio,
      });

      expect(shuffledCloud).toEqual(cloudDecision);
      expect(duplicatedCloud).toEqual(cloudDecision);

      if (expectedCloudBlocked.length > 0) {
        expect(cloudDecision.kind).toBe("blocked");
        if (cloudDecision.kind === "blocked") {
          expect(cloudDecision.code).toBe("local-only-cloud-blocked");
          expect<readonly string[]>(cloudDecision.blockedRecordingIds).toEqual(
            expectedCloudBlocked,
          );
          expect<readonly string[]>(
            cloudDecision.missingOverrideRecordingIds,
          ).toEqual(expectedCloudBlocked);
        }
      } else {
        expect(cloudDecision.kind).toBe("allowed");
      }

      const expectedTainted = Array.from(
        new Set(
          recordings
            .filter(
              (rec) =>
                rec.mcpVisibility === "LocalOnly" ||
                rec.textInferencePolicy === "LocalOnly",
            )
            .map((rec) => rec.recordingId),
        ),
      ).sort();

      const toolRisk: ExternalMcpToolRisk = nextRand() > 0.5 ? "read" : "write";
      const taint = evaluateExternalMcpTaint({
        contextRecordings: recordings,
        toolRisk,
      });
      const shuffledTaint = evaluateExternalMcpTaint({
        contextRecordings: shuffle(recordings, nextRand),
        toolRisk,
      });
      expect(shuffledTaint).toEqual(taint);

      if (expectedTainted.length > 0) {
        expect(taint.status).toBe("tainted");
        expect<readonly string[]>(taint.taintedRecordingIds).toEqual(
          expectedTainted,
        );
        expect(taint.requiresApproval).toBe(true);
        expect(taint.requiresTaintAcknowledgement).toBe(true);
      } else {
        expect(taint.status).toBe("clean");
        expect(taint.requiresApproval).toBe(toolRisk === "write");
        expect(taint.requiresTaintAcknowledgement).toBe(false);
      }
    }
  });
});

describe("secret redaction and api_audit_log schema builders", () => {
  test("redactSecrets and redactAuditValue scrub bearer tokens, OAuth codes, code verifiers, client secrets and auth headers", () => {
    const rawText =
      "Authorization: Bearer tok_live_9876543210abcdef code=authcode_xyz987&code_verifier=pkce_verifier_secret_123456&client_secret=cs_super_secret&refresh_token=rt_secret_999";
    const redacted = redactSecrets(rawText);
    expect(redacted).not.toContain("tok_live_9876543210abcdef");
    expect(redacted).not.toContain("authcode_xyz987");
    expect(redacted).not.toContain("pkce_verifier_secret_123456");
    expect(redacted).not.toContain("cs_super_secret");
    expect(redacted).not.toContain("rt_secret_999");

    const credentialUrl = [
      "https://user_secret:pass_secret",
      "mcp.example.test/token?access_token=at_123456",
    ].join("@");
    const redactedMsg = redactErrorMessage(credentialUrl);
    expect(redactedMsg).not.toContain("user_secret");
    expect(redactedMsg).not.toContain("pass_secret");
    expect(redactedMsg).not.toContain("at_123456");

    const scrubbed = redactAuditValue({
      authorization: "Bearer raw_token_value",
      nested: {
        code_verifier: "raw_verifier",
        clientSecret: "raw_secret",
        safeField: "keep-me",
      },
      list: ["Bearer inline_tok_777", "safe-entry"],
    });
    const serialized = JSON.stringify(scrubbed);
    expect(serialized).not.toContain("raw_token_value");
    expect(serialized).not.toContain("raw_verifier");
    expect(serialized).not.toContain("raw_secret");
    expect(serialized).not.toContain("inline_tok_777");
    expect(serialized).toContain("keep-me");
    expect(serialized).toContain("safe-entry");
  });

  test("audit metadata redacts complete query values with punctuation", () => {
    const nested = {
      query: "?code=example(part1)part2&token=a[b]c",
      redirectUrl:
        "https://mcp.example.test/cb?code=example,part2&token=fixture;part3&view=summary",
      message:
        "See <https://mcp.example.test/cb?code=a:b/c+d=e%20f> for details",
    };
    const redacted = redactAuditValue({ nested });
    expect(redacted).toEqual({
      nested: {
        query: "?code=[REDACTED]&token=[REDACTED]",
        redirectUrl:
          "https://mcp.example.test/cb?code=[REDACTED]&token=[REDACTED]&view=summary",
        message:
          "See <https://mcp.example.test/cb?code=[REDACTED]> for details",
      },
    });
    expect(redactAuditValue(redacted)).toEqual(redacted);
  });

  test("redactSecrets and redactAuditValue scrub sensitive URL query parameters case-insensitively and idempotently", () => {
    const callbackUrl =
      "https://auth.example.test/callback?code=syn_c1&OAuth_Code=syn_oc2&Token=syn_t3&access_token=syn_at4&refresh_token=syn_rt5&id_token=syn_it6&client_secret=syn_cs7&code_verifier=syn_cv8&api_key=syn_ak9&APIKEY=syn_ak10&Key=syn_k11&Secret=syn_s12&Password=syn_p13&Authorization=syn_az14&Sig=syn_sg15&Signature=syn_sgn16&safe=keep_param#done";
    const redactedOnce = redactSecrets(callbackUrl);
    for (const synthetic of [
      "syn_c1",
      "syn_oc2",
      "syn_t3",
      "syn_at4",
      "syn_rt5",
      "syn_it6",
      "syn_cs7",
      "syn_cv8",
      "syn_ak9",
      "syn_ak10",
      "syn_k11",
      "syn_s12",
      "syn_p13",
      "syn_az14",
      "syn_sg15",
      "syn_sgn16",
    ]) {
      expect(redactedOnce).not.toContain(synthetic);
    }
    expect(redactedOnce).toContain("safe=keep_param#done");
    expect(redactSecrets(redactedOnce)).toBe(redactedOnce);

    const built = buildApiAuditLogEntry({
      door: "desktop",
      actorKind: "internal_assistant",
      serverId: "mcp-oauth",
      toolName: "callback",
      riskLevel: "read",
      decision: "allowed",
      taintedRecordingIds: [],
      payloadDigest: mustDigest("b".repeat(64)),
      metadata: {
        nested: {
          redirectUrl:
            "https://mcp.example.test/cb?oauth_code=syn_nested_code&token=syn_nested_tok&view=summary",
        },
      },
      createdAtMs: 5_001,
    });
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.value.metadataJson).not.toContain("syn_nested_code");
    expect(built.value.metadataJson).not.toContain("syn_nested_tok");
    expect(built.value.metadataJson).toContain("view=summary");
  });

  test("audit row parsing rejects blank recording IDs before normalization", () => {
    const parse = (ids: readonly string[]) =>
      parseApiAuditLogRow({
        audit_id: 1,
        door: "desktop",
        actor_kind: "internal_assistant",
        server_id: "srv",
        tool_name: "tool",
        risk_level: "read",
        decision: "allowed",
        tainted_recording_ids_json: JSON.stringify(ids),
        payload_digest: "a".repeat(64),
        error_code: null,
        call_id: null,
        metadata_json: "{}",
        created_at_ms: 1000,
      });
    for (const ids of [
      ["\t"],
      ["\n"],
      ["\u00a0"],
      [""],
      ["rec-1", "\ufeff\u3000"],
    ]) {
      expect(parse(ids)).toMatchObject({
        ok: false,
        error: {
          kind: "invalid-audit-entry",
          field: "tainted_recording_ids_json",
        },
      });
    }
    expect(parse(["\t rec-1\u3000"])).toMatchObject({
      ok: true,
      value: { taintedRecordingIds: ["rec-1"] },
    });
  });

  test("API_AUDIT_LOG_SCHEMA_STATEMENTS defines table, checks and append-only triggers and buildApiAuditLogEntry enforces consistency", () => {
    expect(ASSISTANT_AUDIT_SCHEMA_STATEMENTS).toBe(
      API_AUDIT_LOG_SCHEMA_STATEMENTS,
    );
    const joinedSql = API_AUDIT_LOG_SCHEMA_STATEMENTS.join("\n");
    expect(joinedSql).toContain("CREATE TABLE IF NOT EXISTS api_audit_log");
    expect(joinedSql).toContain("BEFORE UPDATE ON api_audit_log");
    expect(joinedSql).toContain("BEFORE DELETE ON api_audit_log");
    expect(joinedSql).toContain("api_audit_log is append-only");
    for (const decision of API_AUDIT_DECISIONS) {
      expect(joinedSql).toContain(`'${decision}'`);
    }

    const digest = mustDigest("a".repeat(64));
    const built = buildApiAuditLogEntry({
      door: "desktop",
      actorKind: "internal_assistant",
      serverId: "mcp-mail",
      toolName: "send_mail",
      riskLevel: "write",
      decision: "blocked_unapproved",
      taintedRecordingIds: ["rec-2", "rec-1", "rec-2"],
      payloadDigest: digest,
      errorCode: "unapproved-write-blocked",
      callId: "call-1",
      metadata: {
        authorization: "Bearer must_be_redacted",
        note: "blocked before dispatch",
      },
      createdAtMs: 5_000,
    });
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.value.taintedRecordingIdsJson).toBe('["rec-1","rec-2"]');
    expect(built.value.metadataJson).not.toContain("must_be_redacted");
    expect(built.value.metadataJson).toContain("blocked before dispatch");

    const invalidMissingError = buildApiAuditLogEntry({
      door: "desktop",
      actorKind: "internal_assistant",
      serverId: "mcp-mail",
      toolName: "send_mail",
      riskLevel: "write",
      decision: "blocked_unapproved",
      taintedRecordingIds: [],
      payloadDigest: digest,
      errorCode: null,
      createdAtMs: 5_000,
    });
    expect(invalidMissingError.ok).toBe(false);

    const invalidExecutedWithError = buildApiAuditLogEntry({
      door: "desktop",
      actorKind: "internal_assistant",
      serverId: "mcp-mail",
      toolName: "send_mail",
      riskLevel: "write",
      decision: "executed",
      taintedRecordingIds: [],
      payloadDigest: digest,
      errorCode: "should-not-exist",
      createdAtMs: 5_000,
    });
    expect(invalidExecutedWithError.ok).toBe(false);
  });
});
