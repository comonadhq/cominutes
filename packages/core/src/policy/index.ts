import { Schema } from "effect";
import { err, ok, type Result } from "../result";

export const STAGE_INFERENCE_POLICIES = ["LocalOnly", "CloudAllowed"] as const;

export const StageInferencePolicySchema = Schema.Literals(
  STAGE_INFERENCE_POLICIES,
);

export type StageInferencePolicy = typeof StageInferencePolicySchema.Type;

export type InferenceStage = "audio" | "text";

export const InferencePolicySchema = Schema.Struct({
  audio: StageInferencePolicySchema,
  text: StageInferencePolicySchema,
});

export type InferencePolicy = typeof InferencePolicySchema.Type;

export const DEFAULT_INFERENCE_POLICY: InferencePolicy = {
  audio: "LocalOnly",
  text: "LocalOnly",
};

export const MCP_VISIBILITIES = [
  "LocalOnly",
  "HubMcpOnly",
  "CloudMirrorEncrypted",
  "CloudMirrorPlaintext",
] as const;

export const McpVisibilitySchema = Schema.Literals(MCP_VISIBILITIES);

export type McpVisibility = typeof McpVisibilitySchema.Type;

export const DEFAULT_MCP_VISIBILITY: McpVisibility = "LocalOnly";

export const RecordingPolicySchema = Schema.Struct({
  inference: InferencePolicySchema,
  visibility: McpVisibilitySchema,
});

export type RecordingPolicy = typeof RecordingPolicySchema.Type;

export const DEFAULT_RECORDING_POLICY: RecordingPolicy = {
  inference: DEFAULT_INFERENCE_POLICY,
  visibility: DEFAULT_MCP_VISIBILITY,
};

export function canCloudWorkerReceive(
  policy: InferencePolicy,
  stage: InferenceStage,
): boolean {
  const stagePolicy = stage === "audio" ? policy.audio : policy.text;
  switch (stagePolicy) {
    case "LocalOnly":
      return false;
    case "CloudAllowed":
      return true;
    default: {
      const exhaustive: never = stagePolicy;
      return exhaustive;
    }
  }
}

export function recordingInference(policy: RecordingPolicy): InferencePolicy {
  return policy.inference;
}

export function recordingVisibility(policy: RecordingPolicy): McpVisibility {
  return policy.visibility;
}

export function evaluateCloudWorkerEligibility(
  policy: RecordingPolicy,
  stage: InferenceStage,
): boolean {
  return canCloudWorkerReceive(recordingInference(policy), stage);
}

export function canLocalHubMcpServe(visibility: McpVisibility): boolean {
  switch (visibility) {
    case "LocalOnly":
      return false;
    case "HubMcpOnly":
    case "CloudMirrorEncrypted":
    case "CloudMirrorPlaintext":
      return true;
    default: {
      const exhaustive: never = visibility;
      return exhaustive;
    }
  }
}

export function canMode1McpServe(visibility: McpVisibility): boolean {
  return canLocalHubMcpServe(visibility);
}

export function canMirrorReceive(visibility: McpVisibility): boolean {
  switch (visibility) {
    case "LocalOnly":
    case "HubMcpOnly":
      return false;
    case "CloudMirrorEncrypted":
    case "CloudMirrorPlaintext":
      return true;
    default: {
      const exhaustive: never = visibility;
      return exhaustive;
    }
  }
}

export function canMirrorServePlaintext(visibility: McpVisibility): boolean {
  switch (visibility) {
    case "LocalOnly":
    case "HubMcpOnly":
    case "CloudMirrorEncrypted":
      return false;
    case "CloudMirrorPlaintext":
      return true;
    default: {
      const exhaustive: never = visibility;
      return exhaustive;
    }
  }
}

export type PolicyParseError = {
  readonly kind: "invalid-policy";
  readonly field: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseStage(value: unknown): StageInferencePolicy | undefined {
  switch (value) {
    case "LocalOnly":
    case "CloudAllowed":
      return value;
    default:
      return undefined;
  }
}

function parseVisibility(value: unknown): McpVisibility | undefined {
  switch (value) {
    case "LocalOnly":
    case "HubMcpOnly":
    case "CloudMirrorEncrypted":
    case "CloudMirrorPlaintext":
      return value;
    default:
      return undefined;
  }
}

export function parseRecordingPolicy(
  input: unknown,
): Result<RecordingPolicy, PolicyParseError> {
  if (!isRecord(input)) {
    return err({ kind: "invalid-policy", field: "policy" });
  }
  const rawInference = input["inference"];
  if (!isRecord(rawInference)) {
    return err({ kind: "invalid-policy", field: "inference" });
  }
  const audio = parseStage(rawInference["audio"]);
  if (audio === undefined) {
    return err({ kind: "invalid-policy", field: "inference.audio" });
  }
  const text = parseStage(rawInference["text"]);
  if (text === undefined) {
    return err({ kind: "invalid-policy", field: "inference.text" });
  }
  const visibility = parseVisibility(input["visibility"]);
  if (visibility === undefined) {
    return err({ kind: "invalid-policy", field: "visibility" });
  }
  return ok({ inference: { audio, text }, visibility });
}
