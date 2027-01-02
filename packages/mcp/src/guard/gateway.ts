import { randomBytes } from "node:crypto";
import {
  canonicalJsonStringify,
  classifyExternalMcpToolRisk,
  computeToolCallPayloadDigest,
  snapshotToolArguments,
  createProposedToolCall,
  err,
  evaluateCloudAssistantDispatch,
  ok,
  redactErrorMessage,
  sha256PayloadDigest,
  stepToolCall,
  type ApiAuditActorKind,
  type ApiAuditDecision,
  type ApiAuditDoor,
  type ApprovedToolCall,
  type AssistantContextRecording,
  type AwaitingApprovalToolCall,
  type CloudAssistantDispatchDecision,
  type CloudAssistantOverride,
  type ExecutedToolCall,
  type PayloadDigest,
  type ProposedToolCall,
  type RejectedToolCall,
  type Result,
  type ToolCallError,
  type ToolCallState,
} from "@cominutes/core";
import type {
  ExternalMcpRegistry,
  ExternalMcpToolCallResult,
  ExternalMcpToolDefinition,
} from "../client/index";
import type { AuditRepositoryError, SqliteAuditLogRepository } from "./audit";

export type ExternalMcpGatewayOptions = {
  readonly registry: ExternalMcpRegistry;
  readonly auditLog: SqliteAuditLogRepository;
  readonly door?: ApiAuditDoor | undefined;
  readonly nowMs?: (() => number) | undefined;
  readonly generateId?: (() => string) | undefined;
};

export type ProposeToolCallInput = {
  readonly callId?: string | undefined;
  readonly serverId: string;
  readonly toolName: string;
  readonly arguments: Readonly<Record<string, unknown>>;
  readonly contextRecordings: readonly AssistantContextRecording[];
  readonly payloadExcerpt?: string | undefined;
  readonly actorKind?: ApiAuditActorKind | undefined;
  readonly door?: ApiAuditDoor | undefined;
};

export type ApproveToolCallInput = {
  readonly callId: string;
  readonly approvedByOwner: boolean;
  readonly expectedPayloadSha256: PayloadDigest;
  readonly acknowledgedTaint: boolean;
  readonly acknowledgedRecordingIds: readonly string[];
  readonly door?: ApiAuditDoor | undefined;
};

export type RejectToolCallInput = {
  readonly callId: string;
  readonly reason: string;
  readonly door?: ApiAuditDoor | undefined;
};

export type ExecuteToolCallInput = {
  readonly callId: string;
  readonly approvalToken?: string | undefined;
  readonly expectedPayloadSha256?: PayloadDigest | undefined;
  readonly overrideArguments?: Readonly<Record<string, unknown>> | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly timeoutMs?: number | undefined;
  readonly door?: ApiAuditDoor | undefined;
};

export type ExecuteToolCallSuccess = {
  readonly state: ExecutedToolCall;
  readonly result: ExternalMcpToolCallResult;
};

export type GuardCloudAssistantDispatchInput = {
  readonly providerId: string;
  readonly contextRecordings: readonly AssistantContextRecording[];
  readonly targetProviderIsCloud: boolean;
  readonly includesAudio?: boolean | undefined;
  readonly explicitOverride?: CloudAssistantOverride | undefined;
  readonly actorKind?: ApiAuditActorKind | undefined;
  readonly door?: ApiAuditDoor | undefined;
};

export type ExternalMcpGatewayError =
  | ToolCallError
  | { readonly kind: "duplicate-call-id"; readonly callId: string }
  | { readonly kind: "tool-call-not-found"; readonly callId: string }
  | {
      readonly kind: "tool-not-found";
      readonly serverId: string;
      readonly toolName: string;
    }
  | { readonly kind: "audit-log-failed"; readonly cause: AuditRepositoryError }
  | {
      readonly kind: "execution-failed";
      readonly callId: string;
      readonly errorCode: string;
      readonly message: string;
    };

export interface ExternalMcpGateway {
  readonly proposeToolCall: (
    input: ProposeToolCallInput,
  ) => Promise<
    Result<ProposedToolCall | AwaitingApprovalToolCall, ExternalMcpGatewayError>
  >;
  readonly approveToolCall: (
    input: ApproveToolCallInput,
  ) => Promise<Result<ApprovedToolCall, ExternalMcpGatewayError>>;
  readonly rejectToolCall: (
    input: RejectToolCallInput,
  ) => Promise<Result<RejectedToolCall, ExternalMcpGatewayError>>;
  readonly executeToolCall: (
    input: ExecuteToolCallInput,
  ) => Promise<Result<ExecuteToolCallSuccess, ExternalMcpGatewayError>>;
  readonly guardCloudAssistantDispatch: (
    input: GuardCloudAssistantDispatchInput,
  ) => Promise<Result<CloudAssistantDispatchDecision, ExternalMcpGatewayError>>;
  readonly getToolCall: (callId: string) => ToolCallState | undefined;
  readonly listToolCalls: () => readonly ToolCallState[];
}

function snapshotContextRecordings(
  recordings: readonly AssistantContextRecording[],
): readonly AssistantContextRecording[] {
  return recordings.map((recording) => ({
    recordingId: recording.recordingId,
    audioInferencePolicy: recording.audioInferencePolicy,
    textInferencePolicy: recording.textInferencePolicy,
    mcpVisibility: recording.mcpVisibility,
  }));
}

function decisionForBlockedToolError(error: ToolCallError): ApiAuditDecision {
  switch (error.kind) {
    case "taint-acknowledgement-required":
    case "invalid-recording-id":
      return "blocked_tainted";
    case "unapproved-write-blocked":
    case "owner-approval-required":
    case "payload-digest-mismatch":
    case "approval-token-mismatch":
    case "approval-already-consumed":
    case "tool-call-rejected":
    case "invalid-transition":
    case "invalid-input":
    case "invalid-payload":
      return "blocked_unapproved";
    default: {
      const exhaustive: never = error;
      return exhaustive;
    }
  }
}

export function createExternalMcpGateway(
  options: ExternalMcpGatewayOptions,
): ExternalMcpGateway {
  const defaultDoor: ApiAuditDoor = options.door ?? "desktop";
  const nowMs = options.nowMs ?? (() => Date.now());
  const generateId =
    options.generateId ?? (() => randomBytes(16).toString("hex"));

  const calls = new Map<string, ToolCallState>();
  const pendingProposalCallIds = new Set<string>();
  const callActors = new Map<string, ApiAuditActorKind>();

  async function resolveToolDefinition(
    serverId: string,
    toolName: string,
  ): Promise<ExternalMcpToolDefinition | undefined> {
    const cached = options.registry.getTool(serverId, toolName);
    if (cached !== undefined) {
      return cached;
    }
    const listed = await options.registry.listTools(serverId);
    if (!listed.ok) {
      return undefined;
    }
    return listed.value.find((tool) => tool.name === toolName);
  }

  async function recordAudit(input: {
    readonly door: ApiAuditDoor;
    readonly actorKind: ApiAuditActorKind;
    readonly serverId: string;
    readonly toolName: string;
    readonly riskLevel: "read" | "write" | "cloud_llm";
    readonly decision: ApiAuditDecision;
    readonly taintedRecordingIds: readonly string[];
    readonly payloadDigest: PayloadDigest;
    readonly errorCode?: string | null | undefined;
    readonly callId?: string | null | undefined;
    readonly metadata?: Readonly<Record<string, unknown>> | undefined;
    readonly createdAtMs: number;
  }): Promise<Result<void, ExternalMcpGatewayError>> {
    const res = await options.auditLog.append(input);
    if (!res.ok) {
      return err({ kind: "audit-log-failed", cause: res.error });
    }
    return ok(undefined);
  }

  return {
    async proposeToolCall(input) {
      const callId = input.callId?.trim() || `call_${generateId()}`;
      if (calls.has(callId) || pendingProposalCallIds.has(callId)) {
        return err({ kind: "duplicate-call-id", callId });
      }
      pendingProposalCallIds.add(callId);
      try {
        const contextRecordings = snapshotContextRecordings(
          input.contextRecordings,
        );
        const snapshot = snapshotToolArguments(input.arguments);
        if (!snapshot.ok)
          return err({ kind: "invalid-payload", cause: snapshot.error });
        const tool = await resolveToolDefinition(
          input.serverId,
          input.toolName,
        );
        if (tool === undefined) {
          return err({
            kind: "tool-not-found",
            serverId: input.serverId,
            toolName: input.toolName,
          });
        }

        const timestamp = nowMs();
        const proposedRes = createProposedToolCall({
          callId,
          serverId: input.serverId,
          toolName: input.toolName,
          arguments: snapshot.value,
          annotations: tool.annotations,
          riskLevelOverride: tool.riskLevel,
          contextRecordings,
          payloadExcerpt: input.payloadExcerpt,
          proposedAtMs: timestamp,
        });

        const actorKind: ApiAuditActorKind =
          input.actorKind ?? "internal_assistant";
        const door = input.door ?? defaultDoor;

        if (!proposedRes.ok) {
          const error = proposedRes.error;
          if (error.kind === "invalid-recording-id") {
            const digest = computeToolCallPayloadDigest({
              serverId: input.serverId,
              toolName: input.toolName,
              arguments: snapshot.value,
              riskLevel: tool.riskLevel,
              taintedRecordingIds: contextRecordings.map((r) => r.recordingId),
            });
            if (!digest.ok)
              return err({ kind: "invalid-payload", cause: digest.error });
            const audit = await recordAudit({
              door,
              actorKind,
              serverId: input.serverId,
              toolName: input.toolName,
              riskLevel: tool.riskLevel,
              decision: decisionForBlockedToolError(error),
              taintedRecordingIds: [],
              payloadDigest: digest.value,
              errorCode: error.kind,
              callId,
              metadata: {
                phase: "propose",
                invalidRecordingCount: error.invalidRecordingCount,
              },
              createdAtMs: timestamp,
            });
            if (!audit.ok) return audit;
          }
          return proposedRes;
        }
        let finalState: ProposedToolCall | AwaitingApprovalToolCall =
          proposedRes.value;
        let decision: ApiAuditDecision = "allowed";

        if (proposedRes.value.requiresApproval) {
          const awaitingRes = stepToolCall(proposedRes.value, {
            kind: "request-approval",
            requestedAtMs: timestamp,
          });
          if (!awaitingRes.ok) return awaitingRes;
          if (awaitingRes.value.status !== "AwaitingApproval") {
            return err({
              kind: "invalid-transition",
              from: "Proposed",
              event: "request-approval",
            });
          }
          finalState = awaitingRes.value;
          decision = "awaiting_approval";
        }

        const auditRes = await recordAudit({
          door,
          actorKind,
          serverId: finalState.serverId,
          toolName: finalState.toolName,
          riskLevel: finalState.riskLevel,
          decision,
          taintedRecordingIds: finalState.taintedRecordingIds,
          payloadDigest: finalState.payloadSha256,
          errorCode: null,
          callId: finalState.callId,
          metadata: {
            phase: "propose",
            status: finalState.status,
            requiresApproval: finalState.requiresApproval,
            requiresTaintAcknowledgement:
              finalState.requiresTaintAcknowledgement,
          },
          createdAtMs: timestamp,
        });
        if (!auditRes.ok) return auditRes;

        calls.set(callId, Object.freeze(finalState));
        callActors.set(callId, actorKind);
        return ok(finalState);
      } finally {
        pendingProposalCallIds.delete(callId);
      }
    },

    async approveToolCall(input) {
      const current = calls.get(input.callId);
      if (current === undefined) {
        return err({ kind: "tool-call-not-found", callId: input.callId });
      }
      const timestamp = nowMs();
      const door = input.door ?? defaultDoor;
      const approvalToken = `apv_${generateId()}`;

      const stepped = stepToolCall(current, {
        kind: "approve",
        approvedByOwner: input.approvedByOwner,
        approvalToken,
        expectedPayloadSha256: input.expectedPayloadSha256,
        acknowledgedTaint: input.acknowledgedTaint,
        acknowledgedRecordingIds: input.acknowledgedRecordingIds,
        approvedAtMs: timestamp,
      });

      if (!stepped.ok) {
        const auditErr = await recordAudit({
          door,
          actorKind: "vault_owner",
          serverId: current.serverId,
          toolName: current.toolName,
          riskLevel: current.riskLevel,
          decision: decisionForBlockedToolError(stepped.error),
          taintedRecordingIds: current.taintedRecordingIds,
          payloadDigest: current.payloadSha256,
          errorCode: stepped.error.kind,
          callId: current.callId,
          metadata: { phase: "approve" },
          createdAtMs: timestamp,
        });
        if (!auditErr.ok) return auditErr;
        return stepped;
      }

      if (stepped.value.status !== "Approved") {
        return err({
          kind: "invalid-transition",
          from: current.status,
          event: "approve",
        });
      }

      const auditOk = await recordAudit({
        door,
        actorKind: "vault_owner",
        serverId: stepped.value.serverId,
        toolName: stepped.value.toolName,
        riskLevel: stepped.value.riskLevel,
        decision: "allowed",
        taintedRecordingIds: stepped.value.taintedRecordingIds,
        payloadDigest: stepped.value.payloadSha256,
        errorCode: null,
        callId: stepped.value.callId,
        metadata: {
          phase: "approve",
          acknowledgedTaint: stepped.value.acknowledgedTaint,
        },
        createdAtMs: timestamp,
      });
      if (!auditOk.ok) return auditOk;

      if (calls.get(current.callId) !== current)
        return err({
          kind: "invalid-transition",
          from: calls.get(current.callId)?.status ?? current.status,
          event: "approve",
        });
      calls.set(current.callId, Object.freeze(stepped.value));
      return ok(stepped.value);
    },

    async rejectToolCall(input) {
      const current = calls.get(input.callId);
      if (current === undefined) {
        return err({ kind: "tool-call-not-found", callId: input.callId });
      }
      const timestamp = nowMs();
      const door = input.door ?? defaultDoor;

      const stepped = stepToolCall(current, {
        kind: "reject",
        rejectedAtMs: timestamp,
        reason: input.reason,
      });
      if (!stepped.ok) return stepped;
      if (stepped.value.status !== "Rejected") {
        return err({
          kind: "invalid-transition",
          from: current.status,
          event: "reject",
        });
      }

      calls.set(current.callId, Object.freeze(stepped.value));
      const auditOk = await recordAudit({
        door,
        actorKind: "vault_owner",
        serverId: stepped.value.serverId,
        toolName: stepped.value.toolName,
        riskLevel: stepped.value.riskLevel,
        decision: "rejected_by_owner",
        taintedRecordingIds: stepped.value.taintedRecordingIds,
        payloadDigest: stepped.value.payloadSha256,
        errorCode: "rejected-by-owner",
        callId: stepped.value.callId,
        metadata: {
          phase: "reject",
          reason: stepped.value.reason,
        },
        createdAtMs: timestamp,
      });
      if (!auditOk.ok) {
        calls.set(current.callId, current);
        return auditOk;
      }
      return ok(stepped.value);
    },

    async executeToolCall(input) {
      const current = calls.get(input.callId);
      if (current === undefined) {
        return err({ kind: "tool-call-not-found", callId: input.callId });
      }

      const door = input.door ?? defaultDoor;
      const actorKind = callActors.get(input.callId) ?? "internal_assistant";
      const timestamp = nowMs();

      let presentedDigest: PayloadDigest;
      if (input.overrideArguments !== undefined) {
        const recomputed = computeToolCallPayloadDigest({
          serverId: current.serverId,
          toolName: current.toolName,
          arguments: input.overrideArguments,
          riskLevel: current.riskLevel,
          taintedRecordingIds: current.taintedRecordingIds,
        });
        if (!recomputed.ok) {
          const auditRes = await recordAudit({
            door,
            actorKind,
            serverId: current.serverId,
            toolName: current.toolName,
            riskLevel: current.riskLevel,
            decision: "blocked_unapproved",
            taintedRecordingIds: current.taintedRecordingIds,
            payloadDigest: current.payloadSha256,
            errorCode: "invalid-payload",
            callId: current.callId,
            metadata: { phase: "execute" },
            createdAtMs: timestamp,
          });
          if (!auditRes.ok) return auditRes;
          return err({ kind: "invalid-payload", cause: recomputed.error });
        }
        presentedDigest = recomputed.value;
      } else {
        presentedDigest = input.expectedPayloadSha256 ?? current.payloadSha256;
      }

      const preflight = stepToolCall(current, {
        kind: "begin-execution",
        approvalToken: input.approvalToken,
        presentedPayloadSha256: presentedDigest,
      });
      if (!preflight.ok) {
        const blocked = {
          door,
          actorKind,
          serverId: current.serverId,
          toolName: current.toolName,
          riskLevel: current.riskLevel,
          taintedRecordingIds: current.taintedRecordingIds,
          payloadDigest: current.payloadSha256,
          callId: current.callId,
          metadata: {
            phase: "execute",
            state: current.status,
          },
          createdAtMs: timestamp,
        };
        if (
          preflight.error.kind === "unapproved-write-blocked" &&
          current.requiresTaintAcknowledgement
        ) {
          const taintAudit = await recordAudit({
            ...blocked,
            decision: "blocked_tainted",
            errorCode: "taint-acknowledgement-required",
          });
          if (!taintAudit.ok) return taintAudit;
        }
        const auditRes = await recordAudit({
          ...blocked,
          decision: decisionForBlockedToolError(preflight.error),
          errorCode: preflight.error.kind,
        });
        if (!auditRes.ok) return auditRes;
        return preflight;
      }

      if (preflight.value.status !== "Executing")
        return err({
          kind: "invalid-transition",
          from: current.status,
          event: "begin-execution",
        });
      const executing = Object.freeze(preflight.value);
      calls.set(current.callId, executing);
      const dispatchAudit = await recordAudit({
        door,
        actorKind,
        serverId: current.serverId,
        toolName: current.toolName,
        riskLevel: current.riskLevel,
        decision: "allowed",
        taintedRecordingIds: current.taintedRecordingIds,
        payloadDigest: current.payloadSha256,
        callId: current.callId,
        metadata: { phase: "dispatch" },
        createdAtMs: timestamp,
      });
      if (!dispatchAudit.ok) {
        calls.set(current.callId, current);
        return dispatchAudit;
      }
      const live = options.registry.getTool(current.serverId, current.toolName);
      const liveWrite =
        live?.riskLevel === "write" ||
        classifyExternalMcpToolRisk(live?.annotations) === "write";
      if (
        live === undefined ||
        (liveWrite &&
          (current.riskLevel === "read" || current.status !== "Approved"))
      ) {
        const error: ExternalMcpGatewayError =
          live === undefined
            ? {
                kind: "tool-not-found",
                serverId: current.serverId,
                toolName: current.toolName,
              }
            : {
                kind: "unapproved-write-blocked",
                callId: current.callId,
                status: current.status,
              };
        const audit = await recordAudit({
          door,
          actorKind,
          serverId: current.serverId,
          toolName: current.toolName,
          riskLevel: live === undefined ? current.riskLevel : "write",
          decision: "blocked_unapproved",
          taintedRecordingIds: current.taintedRecordingIds,
          payloadDigest: current.payloadSha256,
          errorCode: error.kind,
          callId: current.callId,
          metadata: { phase: "execute" },
          createdAtMs: timestamp,
        });
        calls.set(current.callId, current);
        if (!audit.ok) return audit;
        return err(error);
      }
      const dispatchDigest = computeToolCallPayloadDigest(current);
      if (
        !dispatchDigest.ok ||
        dispatchDigest.value !== current.payloadSha256
      ) {
        const error: ToolCallError = dispatchDigest.ok
          ? {
              kind: "payload-digest-mismatch",
              expected: current.payloadSha256,
              presented: dispatchDigest.value,
            }
          : { kind: "invalid-payload", cause: dispatchDigest.error };
        const audit = await recordAudit({
          door,
          actorKind,
          serverId: current.serverId,
          toolName: current.toolName,
          riskLevel: current.riskLevel,
          decision: "blocked_unapproved",
          taintedRecordingIds: current.taintedRecordingIds,
          payloadDigest: current.payloadSha256,
          errorCode: error.kind,
          callId: current.callId,
          metadata: { phase: "execute" },
          createdAtMs: timestamp,
        });
        calls.set(current.callId, current);
        if (!audit.ok) return audit;
        return err(error);
      }
      const callRes = await options.registry.callTool(current.serverId, {
        name: current.toolName,
        arguments: current.arguments,
        signal: input.signal,
        timeoutMs: input.timeoutMs,
      });

      const completedAtMs = nowMs();

      if (!callRes.ok) {
        const errorCode =
          callRes.error.kind === "client-error"
            ? callRes.error.cause.kind
            : callRes.error.kind;
        const rawMessage =
          callRes.error.kind === "client-error"
            ? "message" in callRes.error.cause
              ? callRes.error.cause.message
              : callRes.error.cause.reason
            : callRes.error.kind;
        const safeMessage = redactErrorMessage(rawMessage);

        const failedStateRes = stepToolCall(executing, {
          kind: "fail-execution",
          approvalToken: input.approvalToken,
          presentedPayloadSha256: presentedDigest,
          failedAtMs: completedAtMs,
          errorCode,
          errorMessage: safeMessage,
        });
        if (!failedStateRes.ok) return failedStateRes;
        calls.set(current.callId, Object.freeze(failedStateRes.value));

        const auditFail = await recordAudit({
          door,
          actorKind,
          serverId: current.serverId,
          toolName: current.toolName,
          riskLevel: current.riskLevel,
          decision: "execution_failed",
          taintedRecordingIds: current.taintedRecordingIds,
          payloadDigest: current.payloadSha256,
          errorCode,
          callId: current.callId,
          metadata: {
            phase: "execute",
            errorMessage: safeMessage,
          },
          createdAtMs: completedAtMs,
        });
        if (!auditFail.ok) return auditFail;

        return err({
          kind: "execution-failed",
          callId: current.callId,
          errorCode,
          message: safeMessage,
        });
      }

      if (callRes.value.isError) {
        const errorCode = "tool-returned-error";
        const firstText = callRes.value.content.find(
          (block) => block.type === "text",
        );
        const safeMessage = redactErrorMessage(
          firstText !== undefined && firstText.type === "text"
            ? firstText.text
            : "ExternalMcp tool returned isError=true",
        );

        const failedStateRes = stepToolCall(executing, {
          kind: "fail-execution",
          approvalToken: input.approvalToken,
          presentedPayloadSha256: presentedDigest,
          failedAtMs: completedAtMs,
          errorCode,
          errorMessage: safeMessage,
        });
        if (!failedStateRes.ok) return failedStateRes;
        calls.set(current.callId, Object.freeze(failedStateRes.value));

        const auditFail = await recordAudit({
          door,
          actorKind,
          serverId: current.serverId,
          toolName: current.toolName,
          riskLevel: current.riskLevel,
          decision: "execution_failed",
          taintedRecordingIds: current.taintedRecordingIds,
          payloadDigest: current.payloadSha256,
          errorCode,
          callId: current.callId,
          metadata: {
            phase: "execute",
            errorMessage: safeMessage,
          },
          createdAtMs: completedAtMs,
        });
        if (!auditFail.ok) return auditFail;

        return err({
          kind: "execution-failed",
          callId: current.callId,
          errorCode,
          message: safeMessage,
        });
      }

      const serializedResult = canonicalJsonStringify(callRes.value);
      const resultDigestRes = sha256PayloadDigest(
        serializedResult.ok
          ? serializedResult.value
          : JSON.stringify(callRes.value),
      );
      const resultDigest = resultDigestRes.ok
        ? resultDigestRes.value
        : current.payloadSha256;

      const executedStateRes = stepToolCall(executing, {
        kind: "execute",
        approvalToken: input.approvalToken,
        presentedPayloadSha256: presentedDigest,
        executedAtMs: completedAtMs,
        resultDigest,
      });
      if (!executedStateRes.ok) return executedStateRes;
      if (executedStateRes.value.status !== "Executed") {
        return err({
          kind: "invalid-transition",
          from: current.status,
          event: "execute",
        });
      }

      calls.set(current.callId, Object.freeze(executedStateRes.value));

      const auditDone = await recordAudit({
        door,
        actorKind,
        serverId: current.serverId,
        toolName: current.toolName,
        riskLevel: current.riskLevel,
        decision: "executed",
        taintedRecordingIds: current.taintedRecordingIds,
        payloadDigest: current.payloadSha256,
        errorCode: null,
        callId: current.callId,
        metadata: {
          phase: "execute",
          resultDigest,
          contentBlocks: callRes.value.content.length,
        },
        createdAtMs: completedAtMs,
      });
      if (!auditDone.ok) return auditDone;

      return ok({
        state: executedStateRes.value,
        result: callRes.value,
      });
    },

    async guardCloudAssistantDispatch(input) {
      const contextRecordings = snapshotContextRecordings(
        input.contextRecordings,
      );
      const providerId = input.providerId.trim();
      if (providerId.length === 0) {
        return err({ kind: "invalid-input", field: "providerId" });
      }
      const timestamp = nowMs();
      const door = input.door ?? defaultDoor;
      const actorKind = input.actorKind ?? "internal_assistant";

      const decision = evaluateCloudAssistantDispatch({
        contextRecordings,
        targetProviderIsCloud: input.targetProviderIsCloud,
        includesAudio: input.includesAudio,
        explicitOverride: input.explicitOverride,
      });

      const canonicalPayload = canonicalJsonStringify({
        providerId,
        targetProviderIsCloud: input.targetProviderIsCloud,
        includesAudio: input.includesAudio === true,
        recordingIds: contextRecordings.map((r) => r.recordingId).sort(),
        overrideApproved: input.explicitOverride?.approvedByOwner === true,
      });
      const digestRes = sha256PayloadDigest(
        canonicalPayload.ok ? canonicalPayload.value : providerId,
      );
      if (!digestRes.ok) {
        return err({ kind: "invalid-payload", cause: digestRes.error });
      }

      if (decision.kind === "blocked") {
        const auditRes = await recordAudit({
          door,
          actorKind,
          serverId: providerId,
          toolName: "cloud_assistant_dispatch",
          riskLevel: "cloud_llm",
          decision: "blocked_cloud_local_only",
          taintedRecordingIds: decision.blockedRecordingIds,
          payloadDigest: digestRes.value,
          errorCode: decision.code,
          callId: null,
          metadata: {
            missingOverrideRecordingIds: decision.missingOverrideRecordingIds,
            includesAudio: input.includesAudio === true,
          },
          createdAtMs: timestamp,
        });
        if (!auditRes.ok) return auditRes;
        return ok(decision);
      }

      const auditRes = await recordAudit({
        door,
        actorKind,
        serverId: providerId,
        toolName: "cloud_assistant_dispatch",
        riskLevel: "cloud_llm",
        decision: "allowed",
        taintedRecordingIds: decision.localOnlyRecordingIds,
        payloadDigest: digestRes.value,
        errorCode: null,
        callId: null,
        metadata: {
          reason: decision.reason,
          overriddenRecordingIds: decision.overriddenRecordingIds,
          includesAudio: input.includesAudio === true,
        },
        createdAtMs: timestamp,
      });
      if (!auditRes.ok) return auditRes;
      return ok(decision);
    },

    getToolCall(callId) {
      return calls.get(callId);
    },

    listToolCalls() {
      return Array.from(calls.values());
    },
  };
}
