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
  importPlaudRecording: {
    doors: OWNER_ONLY_DOORS,
    requiredScope: "owner-only",
    mutates: true,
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

export type WireRecordingSummary = {
  readonly recordingId: string;
  readonly title: string;
  readonly source: WireRecordingSource;
  readonly policy: WireRecordingPolicy;
  readonly durationMs: number;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
};

export type WireRecordingTrackSummary = {
  readonly trackRole: WireTrackRole;
  readonly blobId: string;
  readonly hasWaveformPeaks: boolean;
};

export type WireWaveformPeaks = {
  readonly version: 1;
  readonly bucketCount: number;
  readonly peaks: readonly number[];
};

export type WireWaveformTrack = {
  readonly trackRole: WireTrackRole;
  readonly blobId: string;
  readonly waveformPeaks: WireWaveformPeaks | null;
};

export type WireRecordingDetail = WireRecordingSummary & {
  readonly tracks: readonly WireRecordingTrackSummary[];
};

export type WireTranscriptSegment = {
  readonly segmentId: string;
  readonly trackRole: WireTrackRole;
  readonly speakerLabel: string | null;
  readonly startMs: number;
  readonly endMs: number;
  readonly text: string;
  readonly revision: number;
};

export type WireResponseEnvelope<
  Op extends WireCapabilityName,
  Door extends WireDoor = WireDoor,
> = {
  readonly contractVersion: typeof CAPABILITY_CONTRACT.version;
  readonly door: Door;
  readonly operation: Op;
};

export type WireListRecordingsResponse =
  WireResponseEnvelope<"listRecordings"> & {
    readonly recordings: readonly WireRecordingSummary[];
  };

export type WireSearchTranscriptsResponse =
  WireResponseEnvelope<"searchTranscripts"> & {
    readonly query: WireSearchQuery;
    readonly hits: readonly WireSearchHit[];
  };

export type WireGetRecordingResponse = WireResponseEnvelope<"getRecording"> & {
  readonly recording: WireRecordingDetail;
  readonly segments: readonly WireTranscriptSegment[];
};

export type WireGetWaveformPeaksResponse =
  WireResponseEnvelope<"getWaveformPeaks"> & {
    readonly recordingId: string;
    readonly tracks: readonly WireWaveformTrack[];
  };

export type WireUpdateRecordingMetadataResponse =
  WireResponseEnvelope<"updateRecordingMetadata"> & {
    readonly recordingId: string;
    readonly title: string;
    readonly updatedAtMs: number;
  };

export type WireUpdateRecordingPolicyResponse =
  WireResponseEnvelope<"updateRecordingPolicy"> & {
    readonly recordingId: string;
    readonly policy: WireRecordingPolicy;
    readonly updatedAtMs: number;
  };

export type WireDeleteRecordingResponse =
  WireResponseEnvelope<"deleteRecording"> & {
    readonly recordingId: string;
    readonly deleted: true;
  };

export type WireExportVaultResponse = WireResponseEnvelope<"exportVault"> & {
  readonly hostedServicesEnabled: false;
  readonly outDir: string;
  readonly manifestPath: string;
  readonly manifestSha256: string;
  readonly recordingCount: number;
  readonly blobCount: number;
  readonly transcriptSegmentCount: number;
  readonly deviceCount: number;
};

export type WireImportPlaudResponse =
  WireResponseEnvelope<"importPlaudRecording"> & {
    readonly recordingId: string;
    readonly title: string;
    readonly source: "plaud_note";
    readonly blobId: string;
    readonly trackRole: "plaud_mixed";
    readonly byteLength: number;
    readonly policy: WireRecordingPolicy;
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

function fail(
  field: string,
  message: string,
): ContractResult<never, ContractParseError> {
  return {
    ok: false,
    error: { code: "invalid_input", field, message },
  };
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isSha256Hex(value: unknown): value is string {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

export function parseWireDoor(value: unknown): WireDoor | undefined {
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

export function parseWireTrackRole(value: unknown): WireTrackRole | undefined {
  switch (value) {
    case "local_mic":
    case "system_audio":
    case "plaud_mixed":
      return value;
    default:
      return undefined;
  }
}

export function parseWireRecordingSource(
  value: unknown,
): WireRecordingSource | undefined {
  switch (value) {
    case "desktop_macos":
    case "desktop_windows":
    case "desktop_linux":
    case "mobile_ios":
    case "mobile_android":
    case "plaud_note":
    case "import":
      return value;
    default:
      return undefined;
  }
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
    return fail("policy", "Recording policy must be an object");
  }
  const rawInference = input["inference"];
  if (!isRecord(rawInference)) {
    return fail("inference", "Inference policy must be an object");
  }
  const audio = parseStageInferencePolicy(rawInference["audio"]);
  if (audio === undefined) {
    return fail(
      "inference.audio",
      "Audio inference policy must be LocalOnly or CloudAllowed",
    );
  }
  const text = parseStageInferencePolicy(rawInference["text"]);
  if (text === undefined) {
    return fail(
      "inference.text",
      "Text inference policy must be LocalOnly or CloudAllowed",
    );
  }
  const visibility = parseVisibility(input["visibility"]);
  if (visibility === undefined) {
    return fail("visibility", "Visibility must be a valid McpVisibility tier");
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
    return fail("query", "Search query must be an object");
  }
  const rawText = input["text"];
  if (typeof rawText !== "string") {
    return fail("text", "Search text must be a string");
  }
  const normalized = rawText.normalize("NFC").trim().replaceAll(/\s+/g, " ");
  if (normalized.length === 0 || !SEARCH_TOKEN_RE.test(normalized)) {
    return fail("text", "Search text must contain searchable terms");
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
      return fail("limit", "Search limit must be an integer between 1 and 100");
    }
    limit = rawLimit;
  }
  return {
    ok: true,
    value: { text: normalized, limit },
  };
}

function parseEnvelope<Op extends WireCapabilityName>(
  input: unknown,
  expectedOp: Op,
): ContractResult<
  {
    readonly raw: Record<string, unknown>;
    readonly door: WireDoor;
  },
  ContractParseError
> {
  if (!isRecord(input)) {
    return fail("response", "Response payload must be an object");
  }
  if (input["contractVersion"] !== CAPABILITY_CONTRACT.version) {
    return fail("contractVersion", "Unsupported contract version");
  }
  const door = parseWireDoor(input["door"]);
  if (door === undefined) {
    return fail("door", "Unknown door identifier");
  }
  if (input["operation"] !== expectedOp) {
    return fail("operation", `Expected operation ${expectedOp}`);
  }
  if (!isCapabilityAllowedOnDoor(expectedOp, door)) {
    return fail("door", `Operation ${expectedOp} is not permitted on ${door}`);
  }
  return { ok: true, value: { raw: input, door } };
}

function parseRecordingSummary(
  input: unknown,
): ContractResult<WireRecordingSummary, ContractParseError> {
  if (!isRecord(input)) {
    return fail("recording", "Recording summary must be an object");
  }
  const recordingId = input["recordingId"];
  const title = input["title"];
  const source = parseWireRecordingSource(input["source"]);
  const policyRes = parseWireRecordingPolicy(input["policy"]);
  const durationMs = input["durationMs"];
  const createdAtMs = input["createdAtMs"];
  const updatedAtMs = input["updatedAtMs"];
  if (
    typeof recordingId !== "string" ||
    recordingId.length === 0 ||
    typeof title !== "string" ||
    source === undefined ||
    !policyRes.ok ||
    !isNonNegativeInt(durationMs) ||
    !isNonNegativeInt(createdAtMs) ||
    !isNonNegativeInt(updatedAtMs)
  ) {
    return fail("recording", "Invalid recording summary fields");
  }
  return {
    ok: true,
    value: {
      recordingId,
      title,
      source,
      policy: policyRes.value,
      durationMs,
      createdAtMs,
      updatedAtMs,
    },
  };
}

export function parseWireListRecordingsResponse(
  input: unknown,
): ContractResult<WireListRecordingsResponse, ContractParseError> {
  const env = parseEnvelope(input, "listRecordings");
  if (!env.ok) return env;
  const rawList = env.value.raw["recordings"];
  if (!Array.isArray(rawList)) {
    return fail("recordings", "recordings must be an array");
  }
  const recordings: WireRecordingSummary[] = [];
  for (const item of rawList) {
    const parsed = parseRecordingSummary(item);
    if (!parsed.ok) return parsed;
    recordings.push(parsed.value);
  }
  return {
    ok: true,
    value: {
      contractVersion: CAPABILITY_CONTRACT.version,
      door: env.value.door,
      operation: "listRecordings",
      recordings,
    },
  };
}

export function parseWireSearchTranscriptsResponse(
  input: unknown,
): ContractResult<WireSearchTranscriptsResponse, ContractParseError> {
  const env = parseEnvelope(input, "searchTranscripts");
  if (!env.ok) return env;
  const queryRes = parseSearchQuery(env.value.raw["query"]);
  if (!queryRes.ok) return queryRes;
  const rawHits = env.value.raw["hits"];
  if (!Array.isArray(rawHits)) {
    return fail("hits", "hits must be an array");
  }
  const hits: WireSearchHit[] = [];
  for (const item of rawHits) {
    if (!isRecord(item)) {
      return fail("hits", "Each search hit must be an object");
    }
    const recordingId = item["recordingId"];
    const segmentId = item["segmentId"];
    const trackRole = parseWireTrackRole(item["trackRole"]);
    const startMs = item["startMs"];
    const endMs = item["endMs"];
    const snippet = item["snippet"];
    const score = item["score"];
    if (
      typeof recordingId !== "string" ||
      typeof segmentId !== "string" ||
      trackRole === undefined ||
      !isNonNegativeInt(startMs) ||
      !isNonNegativeInt(endMs) ||
      typeof snippet !== "string" ||
      !isFiniteNumber(score)
    ) {
      return fail("hits", "Invalid search hit fields");
    }
    hits.push({
      recordingId,
      segmentId,
      trackRole,
      startMs,
      endMs,
      snippet,
      score,
    });
  }
  return {
    ok: true,
    value: {
      contractVersion: CAPABILITY_CONTRACT.version,
      door: env.value.door,
      operation: "searchTranscripts",
      query: queryRes.value,
      hits,
    },
  };
}

export function parseWireGetRecordingResponse(
  input: unknown,
): ContractResult<WireGetRecordingResponse, ContractParseError> {
  const env = parseEnvelope(input, "getRecording");
  if (!env.ok) return env;
  const rawRec = env.value.raw["recording"];
  const baseRec = parseRecordingSummary(rawRec);
  if (!baseRec.ok || !isRecord(rawRec)) {
    return fail("recording", "Invalid recording detail");
  }
  const rawTracks = rawRec["tracks"];
  if (!Array.isArray(rawTracks)) {
    return fail("recording.tracks", "tracks must be an array");
  }
  const tracks: WireRecordingTrackSummary[] = [];
  for (const item of rawTracks) {
    if (!isRecord(item)) {
      return fail("recording.tracks", "Each track must be an object");
    }
    const trackRole = parseWireTrackRole(item["trackRole"]);
    const blobId = item["blobId"];
    const hasWaveformPeaks = item["hasWaveformPeaks"];
    if (
      trackRole === undefined ||
      !isSha256Hex(blobId) ||
      typeof hasWaveformPeaks !== "boolean"
    ) {
      return fail("recording.tracks", "Invalid track fields");
    }
    tracks.push({ trackRole, blobId, hasWaveformPeaks });
  }
  const rawSegments = env.value.raw["segments"];
  if (!Array.isArray(rawSegments)) {
    return fail("segments", "segments must be an array");
  }
  const segments: WireTranscriptSegment[] = [];
  for (const item of rawSegments) {
    if (!isRecord(item)) {
      return fail("segments", "Each segment must be an object");
    }
    const segmentId = item["segmentId"];
    const trackRole = parseWireTrackRole(item["trackRole"]);
    const speakerLabel = item["speakerLabel"];
    const startMs = item["startMs"];
    const endMs = item["endMs"];
    const text = item["text"];
    const revision = item["revision"];
    if (
      typeof segmentId !== "string" ||
      trackRole === undefined ||
      (speakerLabel !== null && typeof speakerLabel !== "string") ||
      !isNonNegativeInt(startMs) ||
      !isNonNegativeInt(endMs) ||
      typeof text !== "string" ||
      !isNonNegativeInt(revision)
    ) {
      return fail("segments", "Invalid transcript segment fields");
    }
    segments.push({
      segmentId,
      trackRole,
      speakerLabel,
      startMs,
      endMs,
      text,
      revision,
    });
  }
  return {
    ok: true,
    value: {
      contractVersion: CAPABILITY_CONTRACT.version,
      door: env.value.door,
      operation: "getRecording",
      recording: { ...baseRec.value, tracks },
      segments,
    },
  };
}

export function parseWireUpdateRecordingPolicyResponse(
  input: unknown,
): ContractResult<WireUpdateRecordingPolicyResponse, ContractParseError> {
  const env = parseEnvelope(input, "updateRecordingPolicy");
  if (!env.ok) return env;
  const recordingId = env.value.raw["recordingId"];
  const policyRes = parseWireRecordingPolicy(env.value.raw["policy"]);
  const updatedAtMs = env.value.raw["updatedAtMs"];
  if (
    typeof recordingId !== "string" ||
    recordingId.length === 0 ||
    !policyRes.ok ||
    !isNonNegativeInt(updatedAtMs)
  ) {
    return fail("policy", "Invalid updateRecordingPolicy response");
  }
  return {
    ok: true,
    value: {
      contractVersion: CAPABILITY_CONTRACT.version,
      door: env.value.door,
      operation: "updateRecordingPolicy",
      recordingId,
      policy: policyRes.value,
      updatedAtMs,
    },
  };
}

export function parseWireDeleteRecordingResponse(
  input: unknown,
): ContractResult<WireDeleteRecordingResponse, ContractParseError> {
  const env = parseEnvelope(input, "deleteRecording");
  if (!env.ok) return env;
  const recordingId = env.value.raw["recordingId"];
  const deleted = env.value.raw["deleted"];
  if (
    typeof recordingId !== "string" ||
    recordingId.length === 0 ||
    deleted !== true
  ) {
    return fail("deleted", "Invalid deleteRecording response");
  }
  return {
    ok: true,
    value: {
      contractVersion: CAPABILITY_CONTRACT.version,
      door: env.value.door,
      operation: "deleteRecording",
      recordingId,
      deleted: true,
    },
  };
}

export function parseWireExportVaultResponse(
  input: unknown,
): ContractResult<WireExportVaultResponse, ContractParseError> {
  const env = parseEnvelope(input, "exportVault");
  if (!env.ok) return env;
  const raw = env.value.raw;
  if (raw["hostedServicesEnabled"] !== false) {
    return fail(
      "hostedServicesEnabled",
      "Local vault export must set hostedServicesEnabled to false",
    );
  }
  const outDir = raw["outDir"];
  const manifestPath = raw["manifestPath"];
  const manifestSha256 = raw["manifestSha256"];
  const recordingCount = raw["recordingCount"];
  const blobCount = raw["blobCount"];
  const transcriptSegmentCount = raw["transcriptSegmentCount"];
  const deviceCount = raw["deviceCount"];
  if (
    typeof outDir !== "string" ||
    outDir.length === 0 ||
    typeof manifestPath !== "string" ||
    manifestPath.length === 0 ||
    !isSha256Hex(manifestSha256) ||
    !isNonNegativeInt(recordingCount) ||
    !isNonNegativeInt(blobCount) ||
    !isNonNegativeInt(transcriptSegmentCount) ||
    !isNonNegativeInt(deviceCount)
  ) {
    return fail("export", "Invalid exportVault response");
  }
  return {
    ok: true,
    value: {
      contractVersion: CAPABILITY_CONTRACT.version,
      door: env.value.door,
      operation: "exportVault",
      hostedServicesEnabled: false,
      outDir,
      manifestPath,
      manifestSha256,
      recordingCount,
      blobCount,
      transcriptSegmentCount,
      deviceCount,
    },
  };
}

export function parseWireImportPlaudResponse(
  input: unknown,
): ContractResult<WireImportPlaudResponse, ContractParseError> {
  const env = parseEnvelope(input, "importPlaudRecording");
  if (!env.ok) return env;
  const raw = env.value.raw;
  const recordingId = raw["recordingId"];
  const title = raw["title"];
  const source = raw["source"];
  const blobId = raw["blobId"];
  const trackRole = raw["trackRole"];
  const byteLength = raw["byteLength"];
  const policyRes = parseWireRecordingPolicy(raw["policy"]);
  if (
    typeof recordingId !== "string" ||
    recordingId.length === 0 ||
    typeof title !== "string" ||
    title.length === 0 ||
    source !== "plaud_note" ||
    !isSha256Hex(blobId) ||
    trackRole !== "plaud_mixed" ||
    !isNonNegativeInt(byteLength) ||
    byteLength < 1 ||
    !policyRes.ok
  ) {
    return fail("import", "Invalid importPlaudRecording response");
  }
  return {
    ok: true,
    value: {
      contractVersion: CAPABILITY_CONTRACT.version,
      door: env.value.door,
      operation: "importPlaudRecording",
      recordingId,
      title,
      source: "plaud_note",
      blobId,
      trackRole: "plaud_mixed",
      byteLength,
      policy: policyRes.value,
    },
  };
}

function parseWireWaveformPeaks(
  input: unknown,
): ContractResult<WireWaveformPeaks, ContractParseError> {
  if (!isRecord(input)) {
    return fail("waveformPeaks", "waveformPeaks must be an object");
  }
  const version = input["version"];
  const bucketCount = input["bucketCount"];
  const rawPeaks = input["peaks"];
  if (
    version !== 1 ||
    !isNonNegativeInt(bucketCount) ||
    bucketCount < 1 ||
    !Array.isArray(rawPeaks) ||
    rawPeaks.length !== bucketCount
  ) {
    return fail("waveformPeaks", "Invalid waveformPeaks structure");
  }
  const peaks: number[] = [];
  for (const item of rawPeaks) {
    if (!isNonNegativeInt(item) || item > 255) {
      return fail(
        "waveformPeaks.peaks",
        "Each waveform peak must be an integer between 0 and 255",
      );
    }
    peaks.push(item);
  }
  return {
    ok: true,
    value: { version: 1, bucketCount, peaks },
  };
}

export function parseWireGetWaveformPeaksResponse(
  input: unknown,
): ContractResult<WireGetWaveformPeaksResponse, ContractParseError> {
  const env = parseEnvelope(input, "getWaveformPeaks");
  if (!env.ok) return env;
  const recordingId = env.value.raw["recordingId"];
  const rawTracks = env.value.raw["tracks"];
  if (
    typeof recordingId !== "string" ||
    recordingId.length === 0 ||
    !Array.isArray(rawTracks)
  ) {
    return fail("waveform", "Invalid getWaveformPeaks response");
  }
  const tracks: WireWaveformTrack[] = [];
  for (const item of rawTracks) {
    if (!isRecord(item)) {
      return fail("tracks", "Each waveform track must be an object");
    }
    const trackRole = parseWireTrackRole(item["trackRole"]);
    const blobId = item["blobId"];
    const rawPeaks = item["waveformPeaks"];
    if (trackRole === undefined || !isSha256Hex(blobId)) {
      return fail("tracks", "Invalid waveform track metadata");
    }
    let waveformPeaks: WireWaveformPeaks | null = null;
    if (rawPeaks !== null) {
      const parsedPeaks = parseWireWaveformPeaks(rawPeaks);
      if (!parsedPeaks.ok) return parsedPeaks;
      waveformPeaks = parsedPeaks.value;
    }
    tracks.push({ trackRole, blobId, waveformPeaks });
  }
  return {
    ok: true,
    value: {
      contractVersion: CAPABILITY_CONTRACT.version,
      door: env.value.door,
      operation: "getWaveformPeaks",
      recordingId,
      tracks,
    },
  };
}

export function parseWireUpdateRecordingMetadataResponse(
  input: unknown,
): ContractResult<WireUpdateRecordingMetadataResponse, ContractParseError> {
  const env = parseEnvelope(input, "updateRecordingMetadata");
  if (!env.ok) return env;
  const recordingId = env.value.raw["recordingId"];
  const title = env.value.raw["title"];
  const updatedAtMs = env.value.raw["updatedAtMs"];
  if (
    typeof recordingId !== "string" ||
    recordingId.length === 0 ||
    typeof title !== "string" ||
    title.trim().length === 0 ||
    !isNonNegativeInt(updatedAtMs)
  ) {
    return fail("metadata", "Invalid updateRecordingMetadata response");
  }
  return {
    ok: true,
    value: {
      contractVersion: CAPABILITY_CONTRACT.version,
      door: env.value.door,
      operation: "updateRecordingMetadata",
      recordingId,
      title,
      updatedAtMs,
    },
  };
}
