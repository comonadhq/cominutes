export const CONTRACTS_PACKAGE = "@cominutes/contracts" as const;

export const WIRE_STAGE_INFERENCE_POLICIES = [
  "LocalOnly",
  "CloudAllowed",
] as const;

export type WireStageInferencePolicy =
  (typeof WIRE_STAGE_INFERENCE_POLICIES)[number];

export type WireInferencePolicy = {
  readonly audio: WireStageInferencePolicy;
  readonly text: WireStageInferencePolicy;
};

export const WIRE_MCP_VISIBILITIES = [
  "LocalOnly",
  "HubMcpOnly",
  "CloudMirrorEncrypted",
  "CloudMirrorPlaintext",
] as const;

export type WireVisibility = (typeof WIRE_MCP_VISIBILITIES)[number];

export type WireRecordingPolicy = {
  readonly inference: WireInferencePolicy;
  readonly visibility: WireVisibility;
};

export const DEFAULT_WIRE_RECORDING_POLICY: WireRecordingPolicy = {
  inference: {
    audio: "LocalOnly",
    text: "LocalOnly",
  },
  visibility: "LocalOnly",
};

export const WIRE_TRACK_ROLES = [
  "local_mic",
  "system_audio",
  "plaud_mixed",
] as const;

export type WireTrackRole = (typeof WIRE_TRACK_ROLES)[number];

export const WIRE_AUDIO_FORMAT = "ogg_opus_48k" as const;

export type WireAudioFormat = typeof WIRE_AUDIO_FORMAT;

export const WIRE_RECORDING_SOURCES = [
  "desktop_macos",
  "desktop_windows",
  "desktop_linux",
  "mobile_ios",
  "mobile_android",
  "plaud_note",
  "import",
] as const;

export type WireRecordingSource = (typeof WIRE_RECORDING_SOURCES)[number];

export const WIRE_DOORS = ["desktop", "mobile", "http", "mcp", "cli"] as const;

export type WireDoor = (typeof WIRE_DOORS)[number];

export const OWNER_ONLY_DOORS = ["desktop", "mobile", "cli"] as const;

export type OwnerOnlyDoor = (typeof OWNER_ONLY_DOORS)[number];

export const WIRE_SCOPES = ["vault:read", "vault:write-safe"] as const;

export type WireScope = (typeof WIRE_SCOPES)[number];

export const WIRE_ERROR_CODES = [
  "not_found",
  "unauthorized",
  "forbidden_scope",
  "policy_blocked",
  "invalid_input",
  "quarantined_blob",
  "stale_token",
  "conflict",
] as const;

export type WireErrorCode = (typeof WIRE_ERROR_CODES)[number];

export type WireCapabilitySpec = {
  readonly doors: readonly WireDoor[];
  readonly requiredScope: WireScope | "owner-only";
  readonly mutates: boolean;
};

export const CAPABILITY_OPERATIONS = {
  listRecordings: {
    doors: WIRE_DOORS,
    requiredScope: "vault:read",
    mutates: false,
  },
  getRecording: {
    doors: WIRE_DOORS,
    requiredScope: "vault:read",
    mutates: false,
  },
  searchTranscripts: {
    doors: WIRE_DOORS,
    requiredScope: "vault:read",
    mutates: false,
  },
  getWaveformPeaks: {
    doors: WIRE_DOORS,
    requiredScope: "vault:read",
    mutates: false,
  },
  updateRecordingMetadata: {
    doors: WIRE_DOORS,
    requiredScope: "vault:write-safe",
    mutates: true,
  },
  updateRecordingPolicy: {
    doors: OWNER_ONLY_DOORS,
    requiredScope: "owner-only",
    mutates: true,
  },
  exportVault: {
    doors: OWNER_ONLY_DOORS,
    requiredScope: "owner-only",
    mutates: false,
  },
  deleteRecording: {
    doors: OWNER_ONLY_DOORS,
    requiredScope: "owner-only",
    mutates: true,
  },
} as const satisfies Record<string, WireCapabilitySpec>;

export type WireCapabilityName = keyof typeof CAPABILITY_OPERATIONS;

export const CAPABILITY_CONTRACT = {
  version: "v1" as const,
  doors: WIRE_DOORS,
  operations: CAPABILITY_OPERATIONS,
} as const;

export function isCapabilityAllowedOnDoor(
  capability: WireCapabilityName,
  door: WireDoor,
): boolean {
  const allowed: readonly WireDoor[] = CAPABILITY_OPERATIONS[capability].doors;
  return allowed.includes(door);
}

export type WireSearchQuery = {
  readonly text: string;
  readonly limit: number;
};

export type WireSearchHit = {
  readonly recordingId: string;
  readonly segmentId: string;
  readonly trackRole: WireTrackRole;
  readonly startMs: number;
  readonly endMs: number;
  readonly snippet: string;
  readonly score: number;
};

export type ContractResult<A, E> =
  | { readonly ok: true; readonly value: A }
  | { readonly ok: false; readonly error: E };

export type ContractParseError = {
  readonly code: "invalid_input";
  readonly field: string;
  readonly message: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseStageInferencePolicy(
  value: unknown,
): WireStageInferencePolicy | undefined {
  switch (value) {
    case "LocalOnly":
    case "CloudAllowed":
      return value;
    default:
      return undefined;
  }
}

function parseVisibility(value: unknown): WireVisibility | undefined {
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

export function parseWireRecordingPolicy(
  input: unknown,
): ContractResult<WireRecordingPolicy, ContractParseError> {
  if (!isRecord(input)) {
    return {
      ok: false,
      error: {
        code: "invalid_input",
        field: "policy",
        message: "Recording policy must be an object",
      },
    };
  }
  const rawInference = input["inference"];
  if (!isRecord(rawInference)) {
    return {
      ok: false,
      error: {
        code: "invalid_input",
        field: "inference",
        message: "Inference policy must be an object",
      },
    };
  }
  const audio = parseStageInferencePolicy(rawInference["audio"]);
  if (audio === undefined) {
    return {
      ok: false,
      error: {
        code: "invalid_input",
        field: "inference.audio",
        message: "Audio inference policy must be LocalOnly or CloudAllowed",
      },
    };
  }
  const text = parseStageInferencePolicy(rawInference["text"]);
  if (text === undefined) {
    return {
      ok: false,
      error: {
        code: "invalid_input",
        field: "inference.text",
        message: "Text inference policy must be LocalOnly or CloudAllowed",
      },
    };
  }
  const visibility = parseVisibility(input["visibility"]);
  if (visibility === undefined) {
    return {
      ok: false,
      error: {
        code: "invalid_input",
        field: "visibility",
        message: "Visibility must be a valid McpVisibility tier",
      },
    };
  }
  return {
    ok: true,
    value: {
      inference: { audio, text },
      visibility,
    },
  };
}

const MAX_SEARCH_LIMIT = 100;
const DEFAULT_SEARCH_LIMIT = 20;
const SEARCH_TOKEN_RE = /[\p{L}\p{N}\p{M}]+/u;

export function parseSearchQuery(
  input: unknown,
): ContractResult<WireSearchQuery, ContractParseError> {
  if (!isRecord(input)) {
    return {
      ok: false,
      error: {
        code: "invalid_input",
        field: "query",
        message: "Search query must be an object",
      },
    };
  }
  const rawText = input["text"];
  if (typeof rawText !== "string") {
    return {
      ok: false,
      error: {
        code: "invalid_input",
        field: "text",
        message: "Search text must be a string",
      },
    };
  }
  const normalized = rawText.normalize("NFC").trim().replaceAll(/\s+/g, " ");
  if (normalized.length === 0 || !SEARCH_TOKEN_RE.test(normalized)) {
    return {
      ok: false,
      error: {
        code: "invalid_input",
        field: "text",
        message: "Search text must contain searchable terms",
      },
    };
  }
  const rawLimit = input["limit"];
  let limit = DEFAULT_SEARCH_LIMIT;
  if (rawLimit !== undefined) {
    if (
      typeof rawLimit !== "number" ||
      !Number.isInteger(rawLimit) ||
      rawLimit < 1 ||
      rawLimit > MAX_SEARCH_LIMIT
    ) {
      return {
        ok: false,
        error: {
          code: "invalid_input",
          field: "limit",
          message: "Search limit must be an integer between 1 and 100",
        },
      };
    }
    limit = rawLimit;
  }
  return {
    ok: true,
    value: { text: normalized, limit },
  };
}
