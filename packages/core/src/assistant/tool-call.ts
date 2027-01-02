import { err, ok, type Result } from "../result";
import {
  computeToolCallPayloadDigest,
  snapshotToolArguments,
  type PayloadDigest,
  type PayloadDigestError,
} from "./digest";
import { redactErrorMessage } from "./redaction";
import {
  canonicalizeRecordingIds,
  evaluateExternalMcpTaint,
  type AssistantContextRecording,
  type TaintWarning,
} from "./taint";

export const EXTERNAL_MCP_TOOL_RISKS = ["read", "write"] as const;

export type ExternalMcpToolRisk = (typeof EXTERNAL_MCP_TOOL_RISKS)[number];

export type ExternalMcpToolAnnotations = {
  readonly title?: string | undefined;
  readonly readOnlyHint?: boolean | undefined;
  readonly destructiveHint?: boolean | undefined;
  readonly idempotentHint?: boolean | undefined;
  readonly openWorldHint?: boolean | undefined;
};

export function classifyExternalMcpToolRisk(
  annotations?: ExternalMcpToolAnnotations | null,
): ExternalMcpToolRisk {
  if (annotations === undefined || annotations === null) {
    return "write";
  }
  if (
    annotations.readOnlyHint === true &&
    annotations.destructiveHint !== true
  ) {
    return "read";
  }
  return "write";
}

type ToolCallBase = {
  readonly callId: string;
  readonly serverId: string;
  readonly toolName: string;
  readonly arguments: Readonly<Record<string, unknown>>;
  readonly riskLevel: ExternalMcpToolRisk;
  readonly taintedRecordingIds: readonly string[];
  readonly taintWarning?: TaintWarning | undefined;
  readonly requiresApproval: boolean;
  readonly requiresTaintAcknowledgement: boolean;
  readonly payloadSha256: PayloadDigest;
  readonly proposedAtMs: number;
};

export type ProposedToolCall = ToolCallBase & {
  readonly status: "Proposed";
};

export type AwaitingApprovalToolCall = ToolCallBase & {
  readonly status: "AwaitingApproval";
  readonly requestedAtMs: number;
};

export type ApprovedToolCall = ToolCallBase & {
  readonly status: "Approved";
  readonly requestedAtMs: number;
  readonly approvedAtMs: number;
  readonly approvalToken: string;
  readonly acknowledgedTaint: boolean;
  readonly acknowledgedRecordingIds: readonly string[];
};

export type RejectedToolCall = ToolCallBase & {
  readonly status: "Rejected";
  readonly rejectedAtMs: number;
  readonly reason: string;
};

export type ExecutingToolCall = ToolCallBase & {
  readonly status: "Executing";
  readonly consumedApprovalToken?: string | undefined;
};

export type ExecutedToolCall = ToolCallBase & {
  readonly status: "Executed";
  readonly executedAtMs: number;
  readonly resultDigest: PayloadDigest;
  readonly consumedApprovalToken?: string | undefined;
};

export type FailedToolCall = ToolCallBase & {
  readonly status: "Failed";
  readonly failedAtMs: number;
  readonly errorCode: string;
  readonly errorMessage: string;
  readonly consumedApprovalToken?: string | undefined;
};

export type ToolCallState =
  | ProposedToolCall
  | AwaitingApprovalToolCall
  | ApprovedToolCall
  | RejectedToolCall
  | ExecutingToolCall
  | ExecutedToolCall
  | FailedToolCall;

export type ToolCallEvent =
  | {
      readonly kind: "begin-execution";
      readonly approvalToken?: string | undefined;
      readonly presentedPayloadSha256: PayloadDigest;
    }
  | {
      readonly kind: "request-approval";
      readonly requestedAtMs: number;
    }
  | {
      readonly kind: "approve";
      readonly approvedByOwner: boolean;
      readonly approvalToken: string;
      readonly expectedPayloadSha256: PayloadDigest;
      readonly acknowledgedTaint: boolean;
      readonly acknowledgedRecordingIds: readonly string[];
      readonly approvedAtMs: number;
    }
  | {
      readonly kind: "reject";
      readonly rejectedAtMs: number;
      readonly reason: string;
    }
  | {
      readonly kind: "execute";
      readonly approvalToken?: string | undefined;
      readonly presentedPayloadSha256: PayloadDigest;
      readonly executedAtMs: number;
      readonly resultDigest: PayloadDigest;
    }
  | {
      readonly kind: "fail-execution";
      readonly approvalToken?: string | undefined;
      readonly presentedPayloadSha256: PayloadDigest;
      readonly failedAtMs: number;
      readonly errorCode: string;
      readonly errorMessage: string;
    };

export type ToolCallError =
  | {
      readonly kind: "invalid-recording-id";
      readonly invalidRecordingCount: number;
    }
  | { readonly kind: "invalid-input"; readonly field: string }
  | { readonly kind: "invalid-payload"; readonly cause: PayloadDigestError }
  | {
      readonly kind: "invalid-transition";
      readonly from: ToolCallState["status"];
      readonly event: ToolCallEvent["kind"];
    }
  | {
      readonly kind: "unapproved-write-blocked";
      readonly callId: string;
      readonly status: ToolCallState["status"];
    }
  | {
      readonly kind: "taint-acknowledgement-required";
      readonly callId: string;
      readonly missingRecordingIds: readonly string[];
    }
  | {
      readonly kind: "owner-approval-required";
      readonly callId: string;
    }
  | {
      readonly kind: "payload-digest-mismatch";
      readonly expected: PayloadDigest;
      readonly presented: PayloadDigest;
    }
  | {
      readonly kind: "approval-token-mismatch";
      readonly callId: string;
    }
  | {
      readonly kind: "approval-already-consumed";
      readonly callId: string;
      readonly status: "Executing" | "Executed" | "Failed";
    }
  | {
      readonly kind: "tool-call-rejected";
      readonly callId: string;
    };

export type CreateProposedToolCallInput = {
  readonly callId: string;
  readonly serverId: string;
  readonly toolName: string;
  readonly arguments: Readonly<Record<string, unknown>>;
  readonly annotations?: ExternalMcpToolAnnotations | null | undefined;
  readonly riskLevelOverride?: ExternalMcpToolRisk | undefined;
  readonly contextRecordings: readonly AssistantContextRecording[];
  readonly payloadExcerpt?: string | undefined;
  readonly proposedAtMs: number;
};

function isNonNegativeSafeInt(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

export function createProposedToolCall(
  input: CreateProposedToolCallInput,
): Result<ProposedToolCall, ToolCallError> {
  const callId = input.callId.trim();
  if (callId.length === 0) {
    return err({ kind: "invalid-input", field: "callId" });
  }
  const serverId = input.serverId.trim();
  if (serverId.length === 0) {
    return err({ kind: "invalid-input", field: "serverId" });
  }
  const toolName = input.toolName.trim();
  if (toolName.length === 0) {
    return err({ kind: "invalid-input", field: "toolName" });
  }
  if (!isNonNegativeSafeInt(input.proposedAtMs)) {
    return err({ kind: "invalid-input", field: "proposedAtMs" });
  }

  const riskLevel =
    input.riskLevelOverride ?? classifyExternalMcpToolRisk(input.annotations);
  const taint = evaluateExternalMcpTaint({
    contextRecordings: input.contextRecordings,
    toolRisk: riskLevel,
    payloadExcerpt: input.payloadExcerpt,
  });

  if (taint.status === "blocked")
    return err({
      kind: taint.code,
      invalidRecordingCount: taint.invalidRecordingCount,
    });
  const snapshot = snapshotToolArguments(input.arguments);
  if (!snapshot.ok)
    return err({ kind: "invalid-payload", cause: snapshot.error });
  Object.freeze(taint.taintedRecordingIds);
  const digestRes = computeToolCallPayloadDigest({
    serverId,
    toolName,
    arguments: snapshot.value,
    riskLevel,
    taintedRecordingIds: taint.taintedRecordingIds,
  });
  if (!digestRes.ok) {
    return err({ kind: "invalid-payload", cause: digestRes.error });
  }

  const base: ToolCallBase = {
    callId,
    serverId,
    toolName,
    arguments: snapshot.value,
    riskLevel,
    taintedRecordingIds: taint.taintedRecordingIds,
    taintWarning: taint.status === "tainted" ? taint.warning : undefined,
    requiresApproval: taint.requiresApproval,
    requiresTaintAcknowledgement: taint.requiresTaintAcknowledgement,
    payloadSha256: digestRes.value,
    proposedAtMs: input.proposedAtMs,
  };

  return ok({ ...base, status: "Proposed" });
}

function toBase(state: ToolCallState): ToolCallBase {
  return {
    callId: state.callId,
    serverId: state.serverId,
    toolName: state.toolName,
    arguments: state.arguments,
    riskLevel: state.riskLevel,
    taintedRecordingIds: state.taintedRecordingIds,
    taintWarning: state.taintWarning,
    requiresApproval: state.requiresApproval,
    requiresTaintAcknowledgement: state.requiresTaintAcknowledgement,
    payloadSha256: state.payloadSha256,
    proposedAtMs: state.proposedAtMs,
  };
}

function canExecuteWithoutApproval(state: ProposedToolCall): boolean {
  return (
    state.riskLevel === "read" &&
    state.requiresApproval === false &&
    state.requiresTaintAcknowledgement === false &&
    state.taintedRecordingIds.length === 0
  );
}

function blockedUnapprovedError(
  state: ProposedToolCall | AwaitingApprovalToolCall,
): ToolCallError {
  if (state.riskLevel === "write") {
    return {
      kind: "unapproved-write-blocked",
      callId: state.callId,
      status: state.status,
    };
  }
  return {
    kind: "taint-acknowledgement-required",
    callId: state.callId,
    missingRecordingIds: state.taintedRecordingIds,
  };
}

export function stepToolCall(
  state: ToolCallState,
  event: ToolCallEvent,
): Result<ToolCallState, ToolCallError> {
  if (
    event.kind === "begin-execution" ||
    event.kind === "execute" ||
    event.kind === "fail-execution"
  ) {
    let consumedApprovalToken: string | undefined;
    switch (state.status) {
      case "Proposed":
        if (!canExecuteWithoutApproval(state))
          return err(blockedUnapprovedError(state));
        break;
      case "AwaitingApproval":
        return err(blockedUnapprovedError(state));
      case "Approved":
        if (event.approvalToken !== state.approvalToken)
          return err({ kind: "approval-token-mismatch", callId: state.callId });
        if (state.requiresTaintAcknowledgement && !state.acknowledgedTaint)
          return err({
            kind: "taint-acknowledgement-required",
            callId: state.callId,
            missingRecordingIds: state.taintedRecordingIds,
          });
        consumedApprovalToken = state.approvalToken;
        break;
      case "Rejected":
        return err({ kind: "tool-call-rejected", callId: state.callId });
      case "Executing":
        if (event.kind === "begin-execution")
          return err({
            kind: "approval-already-consumed",
            callId: state.callId,
            status: state.status,
          });
        consumedApprovalToken = state.consumedApprovalToken;
        break;
      case "Executed":
      case "Failed":
        return err({
          kind: "approval-already-consumed",
          callId: state.callId,
          status: state.status,
        });
      default: {
        const exhaustive: never = state;
        return exhaustive;
      }
    }
    if (event.presentedPayloadSha256 !== state.payloadSha256)
      return err({
        kind: "payload-digest-mismatch",
        expected: state.payloadSha256,
        presented: event.presentedPayloadSha256,
      });
    const base = { ...toBase(state), consumedApprovalToken };
    switch (event.kind) {
      case "begin-execution":
        return ok({ ...base, status: "Executing" });
      case "execute":
        if (!isNonNegativeSafeInt(event.executedAtMs))
          return err({ kind: "invalid-input", field: "executedAtMs" });
        return ok({
          ...base,
          status: "Executed",
          executedAtMs: event.executedAtMs,
          resultDigest: event.resultDigest,
        });
      case "fail-execution":
        if (!isNonNegativeSafeInt(event.failedAtMs))
          return err({ kind: "invalid-input", field: "failedAtMs" });
        return ok({
          ...base,
          status: "Failed",
          failedAtMs: event.failedAtMs,
          errorCode: event.errorCode.trim() || "execution-failed",
          errorMessage: redactErrorMessage(event.errorMessage),
        });
      default: {
        const exhaustive: never = event;
        return exhaustive;
      }
    }
  }
  switch (state.status) {
    case "Proposed": {
      switch (event.kind) {
        case "request-approval": {
          if (!isNonNegativeSafeInt(event.requestedAtMs)) {
            return err({ kind: "invalid-input", field: "requestedAtMs" });
          }
          return ok({
            ...toBase(state),
            status: "AwaitingApproval",
            requestedAtMs: event.requestedAtMs,
          });
        }
        case "reject": {
          if (!isNonNegativeSafeInt(event.rejectedAtMs)) {
            return err({ kind: "invalid-input", field: "rejectedAtMs" });
          }
          return ok({
            ...toBase(state),
            status: "Rejected",
            rejectedAtMs: event.rejectedAtMs,
            reason:
              event.reason.trim().length > 0
                ? redactErrorMessage(event.reason)
                : "rejected-by-owner",
          });
        }
        case "approve":
          return err({
            kind: "invalid-transition",
            from: state.status,
            event: event.kind,
          });
        default: {
          const exhaustive: never = event;
          return exhaustive;
        }
      }
    }

    case "AwaitingApproval": {
      switch (event.kind) {
        case "approve": {
          if (!event.approvedByOwner) {
            return err({
              kind: "owner-approval-required",
              callId: state.callId,
            });
          }
          const token = event.approvalToken.trim();
          if (token.length === 0) {
            return err({ kind: "invalid-input", field: "approvalToken" });
          }
          if (!isNonNegativeSafeInt(event.approvedAtMs)) {
            return err({ kind: "invalid-input", field: "approvedAtMs" });
          }
          if (event.expectedPayloadSha256 !== state.payloadSha256) {
            return err({
              kind: "payload-digest-mismatch",
              expected: state.payloadSha256,
              presented: event.expectedPayloadSha256,
            });
          }
          const canonicalAck = canonicalizeRecordingIds(
            event.acknowledgedRecordingIds,
          );
          if (state.requiresTaintAcknowledgement) {
            if (!event.acknowledgedTaint) {
              return err({
                kind: "taint-acknowledgement-required",
                callId: state.callId,
                missingRecordingIds: state.taintedRecordingIds,
              });
            }
            const ackSet = new Set(canonicalAck);
            const missing = state.taintedRecordingIds.filter(
              (id) => !ackSet.has(id),
            );
            if (missing.length > 0) {
              return err({
                kind: "taint-acknowledgement-required",
                callId: state.callId,
                missingRecordingIds: missing,
              });
            }
          }
          return ok({
            ...toBase(state),
            status: "Approved",
            requestedAtMs: state.requestedAtMs,
            approvedAtMs: event.approvedAtMs,
            approvalToken: token,
            acknowledgedTaint: event.acknowledgedTaint,
            acknowledgedRecordingIds: canonicalAck,
          });
        }
        case "reject": {
          if (!isNonNegativeSafeInt(event.rejectedAtMs)) {
            return err({ kind: "invalid-input", field: "rejectedAtMs" });
          }
          return ok({
            ...toBase(state),
            status: "Rejected",
            rejectedAtMs: event.rejectedAtMs,
            reason:
              event.reason.trim().length > 0
                ? redactErrorMessage(event.reason)
                : "rejected-by-owner",
          });
        }
        case "request-approval":
          return err({
            kind: "invalid-transition",
            from: state.status,
            event: event.kind,
          });
        default: {
          const exhaustive: never = event;
          return exhaustive;
        }
      }
    }

    case "Approved": {
      switch (event.kind) {
        case "reject": {
          if (!isNonNegativeSafeInt(event.rejectedAtMs)) {
            return err({ kind: "invalid-input", field: "rejectedAtMs" });
          }
          return ok({
            ...toBase(state),
            status: "Rejected",
            rejectedAtMs: event.rejectedAtMs,
            reason:
              event.reason.trim().length > 0
                ? redactErrorMessage(event.reason)
                : "cancelled-by-owner",
          });
        }
        case "request-approval":
        case "approve":
          return err({
            kind: "invalid-transition",
            from: state.status,
            event: event.kind,
          });
        default: {
          const exhaustive: never = event;
          return exhaustive;
        }
      }
    }

    case "Rejected": {
      switch (event.kind) {
        case "request-approval":
        case "approve":
        case "reject":
          return err({
            kind: "invalid-transition",
            from: state.status,
            event: event.kind,
          });
        default: {
          const exhaustive: never = event;
          return exhaustive;
        }
      }
    }

    case "Executing":
    case "Executed":
    case "Failed":
      return err({
        kind: "invalid-transition",
        from: state.status,
        event: event.kind,
      });

    default: {
      const exhaustive: never = state;
      return exhaustive;
    }
  }
}
