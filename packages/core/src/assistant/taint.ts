import type {
  McpVisibility,
  RecordingPolicy,
  StageInferencePolicy,
} from "../policy/index";

export type AssistantContextRecording = {
  readonly recordingId: string;
  readonly audioInferencePolicy: StageInferencePolicy;
  readonly textInferencePolicy: StageInferencePolicy;
  readonly mcpVisibility: McpVisibility;
};

export function toAssistantContextRecording(
  recordingId: string,
  policy: RecordingPolicy,
): AssistantContextRecording {
  return {
    recordingId,
    audioInferencePolicy: policy.inference.audio,
    textInferencePolicy: policy.inference.text,
    mcpVisibility: policy.visibility,
  };
}

function compareLex(left: string, right: string): -1 | 0 | 1 {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

export function canonicalizeRecordingIds(
  ids: readonly string[],
): readonly string[] {
  const unique = new Set<string>();
  for (const raw of ids) {
    const trimmed = raw.trim();
    if (trimmed.length > 0) {
      unique.add(trimmed);
    }
  }
  return Array.from(unique).sort(compareLex);
}

export type CloudAssistantOverride = {
  readonly approvedByOwner: boolean;
  readonly acknowledgedRecordingIds: readonly string[];
  readonly reason?: string | undefined;
  readonly approvedAtMs?: number | undefined;
};

export type CloudAssistantDispatchInput = {
  readonly contextRecordings: readonly AssistantContextRecording[];
  readonly targetProviderIsCloud: boolean;
  readonly includesAudio?: boolean | undefined;
  readonly explicitOverride?: CloudAssistantOverride | undefined;
};

export type CloudAssistantDispatchDecision =
  | {
      readonly kind: "blocked";
      readonly code: "invalid-recording-id";
      readonly invalidRecordingCount: number;
      readonly blockedRecordingIds: readonly string[];
      readonly missingOverrideRecordingIds: readonly string[];
    }
  | {
      readonly kind: "allowed";
      readonly reason:
        "local-provider" | "policy-permitted" | "explicit-owner-override";
      readonly localOnlyRecordingIds: readonly string[];
      readonly overriddenRecordingIds: readonly string[];
    }
  | {
      readonly kind: "blocked";
      readonly code: "local-only-cloud-blocked";
      readonly blockedRecordingIds: readonly [string, ...string[]];
      readonly missingOverrideRecordingIds: readonly [string, ...string[]];
    };

function isNonEmptyStringTuple(
  values: readonly string[],
): values is readonly [string, ...string[]] {
  return values.length > 0;
}

export function evaluateCloudAssistantDispatch(
  input: CloudAssistantDispatchInput,
): CloudAssistantDispatchDecision {
  const includesAudio = input.includesAudio === true;
  const blockedIds: string[] = [];

  let invalidRecordingCount = 0;
  for (const rec of input.contextRecordings) {
    const recordingId = rec.recordingId.trim();
    if (recordingId.length === 0) {
      invalidRecordingCount++;
      continue;
    }
    const textLocalOnly = rec.textInferencePolicy === "LocalOnly";
    const audioLocalOnly =
      includesAudio && rec.audioInferencePolicy === "LocalOnly";
    if (textLocalOnly || audioLocalOnly) {
      blockedIds.push(recordingId);
    }
  }

  const canonicalBlocked = canonicalizeRecordingIds(blockedIds);

  if (invalidRecordingCount > 0)
    return {
      kind: "blocked",
      code: "invalid-recording-id",
      invalidRecordingCount,
      blockedRecordingIds: canonicalBlocked,
      missingOverrideRecordingIds: canonicalBlocked,
    };
  if (!input.targetProviderIsCloud) {
    return {
      kind: "allowed",
      reason: "local-provider",
      localOnlyRecordingIds: canonicalBlocked,
      overriddenRecordingIds: [],
    };
  }

  if (!isNonEmptyStringTuple(canonicalBlocked)) {
    return {
      kind: "allowed",
      reason: "policy-permitted",
      localOnlyRecordingIds: [],
      overriddenRecordingIds: [],
    };
  }

  const override = input.explicitOverride;
  if (override !== undefined && override.approvedByOwner === true) {
    const acknowledgedSet = new Set(
      canonicalizeRecordingIds(override.acknowledgedRecordingIds),
    );
    const missing = canonicalBlocked.filter((id) => !acknowledgedSet.has(id));
    if (!isNonEmptyStringTuple(missing)) {
      return {
        kind: "allowed",
        reason: "explicit-owner-override",
        localOnlyRecordingIds: canonicalBlocked,
        overriddenRecordingIds: canonicalBlocked,
      };
    }
    return {
      kind: "blocked",
      code: "local-only-cloud-blocked",
      blockedRecordingIds: canonicalBlocked,
      missingOverrideRecordingIds: missing,
    };
  }

  return {
    kind: "blocked",
    code: "local-only-cloud-blocked",
    blockedRecordingIds: canonicalBlocked,
    missingOverrideRecordingIds: canonicalBlocked,
  };
}

export type TaintWarning = {
  readonly code: "local-only-taint";
  readonly taintedRecordingIds: readonly [string, ...string[]];
  readonly message: string;
  readonly hasPayloadExcerpt: boolean;
};

export type ExternalMcpTaintInput = {
  readonly contextRecordings: readonly AssistantContextRecording[];
  readonly toolRisk: "read" | "write";
  readonly payloadExcerpt?: string | undefined;
};

export type ExternalMcpTaintAssessment =
  | {
      readonly status: "blocked";
      readonly code: "invalid-recording-id";
      readonly invalidRecordingCount: number;
      readonly taintedRecordingIds: readonly string[];
      readonly requiresApproval: true;
      readonly requiresTaintAcknowledgement: true;
    }
  | {
      readonly status: "clean";
      readonly taintedRecordingIds: readonly [];
      readonly requiresApproval: boolean;
      readonly requiresTaintAcknowledgement: false;
    }
  | {
      readonly status: "tainted";
      readonly taintedRecordingIds: readonly [string, ...string[]];
      readonly warning: TaintWarning;
      readonly requiresApproval: true;
      readonly requiresTaintAcknowledgement: true;
    };

export function evaluateExternalMcpTaint(
  input: ExternalMcpTaintInput,
): ExternalMcpTaintAssessment {
  const taintedIds: string[] = [];
  let invalidRecordingCount = 0;
  for (const rec of input.contextRecordings) {
    const recordingId = rec.recordingId.trim();
    if (recordingId.length === 0) {
      invalidRecordingCount++;
      continue;
    }
    if (
      rec.mcpVisibility === "LocalOnly" ||
      rec.textInferencePolicy === "LocalOnly"
    ) {
      taintedIds.push(recordingId);
    }
  }

  const canonicalTainted = canonicalizeRecordingIds(taintedIds);
  if (invalidRecordingCount > 0)
    return {
      status: "blocked",
      code: "invalid-recording-id",
      invalidRecordingCount,
      taintedRecordingIds: canonicalTainted,
      requiresApproval: true,
      requiresTaintAcknowledgement: true,
    };
  if (!isNonEmptyStringTuple(canonicalTainted)) {
    return {
      status: "clean",
      taintedRecordingIds: [],
      requiresApproval: input.toolRisk === "write",
      requiresTaintAcknowledgement: false,
    };
  }

  const hasPayloadExcerpt =
    input.payloadExcerpt !== undefined &&
    input.payloadExcerpt.trim().length > 0;

  return {
    status: "tainted",
    taintedRecordingIds: canonicalTainted,
    warning: {
      code: "local-only-taint",
      taintedRecordingIds: canonicalTainted,
      message: `LocalOnly context attached (${canonicalTainted.join(", ")}); owner approval and taint acknowledgement required before ExternalMcp dispatch`,
      hasPayloadExcerpt,
    },
    requiresApproval: true,
    requiresTaintAcknowledgement: true,
  };
}
