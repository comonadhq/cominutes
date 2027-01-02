import { mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import {
  CAPABILITY_CONTRACT,
  isCapabilityAllowedOnDoor,
  parseSearchQuery,
  parseWireRecordingPolicy,
  parseWireRecordingSource,
  parseWireTrackRole,
  type ContractParseError,
  type ContractResult,
  type WireCapabilityName,
  type WireDeleteRecordingResponse,
  type WireExportVaultResponse,
  type WireGetRecordingResponse,
  type WireGetWaveformPeaksResponse,
  type WireImportPlaudResponse,
  type WireListRecordingsResponse,
  type WireRecordingDetail,
  type WireRecordingPolicy,
  type WireRecordingSummary,
  type WireSearchHit,
  type WireSearchQuery,
  type WireSearchTranscriptsResponse,
  type WireStageInferencePolicy,
  type WireTranscriptSegment,
  type WireUpdateRecordingMetadataResponse,
  type WireUpdateRecordingPolicyResponse,
  type WireVisibility,
} from "@cominutes/contracts";
import {
  createBlobStore,
  err,
  exportVault,
  ok,
  serializeVaultArchive,
  syncRecordingPolicyInQueueTx,
  type BlobFsAdapter,
  type BlobStore,
  type CryptoHashAdapter,
  type RecordingRecord,
  type Result,
  type SqlAdapter,
  type SqlExecutor,
  type SqlRow,
  type VaultArchiveError,
  type VaultRepository,
  type VaultRepositoryError,
} from "@cominutes/core";
import { parseOggOpusStream } from "./ogg-opus";

export type CliDeps = {
  readonly sql: SqlAdapter;
  readonly repo: VaultRepository;
  readonly nowMs: () => number;
  readonly stdout: (text: string) => void;
  readonly stderr: (text: string) => void;
  readonly vaultDir?: string;
  readonly readBlob?: (relativePath: string) => Promise<Uint8Array>;
  readonly blobStore?: BlobStore;
  readonly hash?: CryptoHashAdapter;
};

export type CliExitResult = {
  readonly exitCode: number;
};

export const CLI_VERSION = "0.1.0" as const;

export type CliCapabilityDescriptor = {
  readonly capability: WireCapabilityName;
  readonly command: string;
  readonly sampleArgs: readonly string[];
};

export const CLI_CAPABILITY_COMMANDS: readonly CliCapabilityDescriptor[] =
  Object.freeze([
    {
      capability: "listRecordings",
      command: "list",
      sampleArgs: ["list", "--json"],
    },
    {
      capability: "searchTranscripts",
      command: "search",
      sampleArgs: ["search", "local", "--limit", "5", "--json"],
    },
    {
      capability: "getRecording",
      command: "show",
      sampleArgs: ["show", "rec-001", "--json"],
    },
    {
      capability: "getWaveformPeaks",
      command: "waveform",
      sampleArgs: ["waveform", "rec-001", "--json"],
    },
    {
      capability: "updateRecordingMetadata",
      command: "update",
      sampleArgs: ["update", "rec-001", "--title", "Weekly Sync", "--json"],
    },
    {
      capability: "updateRecordingPolicy",
      command: "policy",
      sampleArgs: ["policy", "rec-001", "--visibility", "HubMcpOnly", "--json"],
    },
    {
      capability: "exportVault",
      command: "export",
      sampleArgs: ["export", "--out", "/tmp/cominutes-export", "--json"],
    },
    {
      capability: "importPlaudRecording",
      command: "import plaud",
      sampleArgs: ["import", "plaud", "/tmp/sample.opus", "--json"],
    },
    {
      capability: "deleteRecording",
      command: "delete",
      sampleArgs: ["delete", "rec-001", "--confirm", "--json"],
    },
  ]);

export type CliCommand =
  | { readonly kind: "help" }
  | { readonly kind: "version" }
  | { readonly kind: "list"; readonly json: boolean }
  | {
      readonly kind: "search";
      readonly query: WireSearchQuery;
      readonly json: boolean;
    }
  | {
      readonly kind: "show";
      readonly recordingId: string;
      readonly json: boolean;
    }
  | {
      readonly kind: "waveform";
      readonly recordingId: string;
      readonly json: boolean;
    }
  | {
      readonly kind: "update";
      readonly recordingId: string;
      readonly title: string;
      readonly json: boolean;
    }
  | {
      readonly kind: "policy";
      readonly recordingId: string;
      readonly audio: WireStageInferencePolicy | undefined;
      readonly text: WireStageInferencePolicy | undefined;
      readonly visibility: WireVisibility | undefined;
      readonly json: boolean;
    }
  | {
      readonly kind: "export";
      readonly outDir: string;
      readonly json: boolean;
    }
  | {
      readonly kind: "import-plaud";
      readonly filePath: string;
      readonly title: string | undefined;
      readonly json: boolean;
    }
  | {
      readonly kind: "delete";
      readonly recordingId: string;
      readonly confirm: boolean;
      readonly json: boolean;
    };

export type CliRecordingSummary = WireRecordingSummary;
export type CliTranscriptSegment = WireTranscriptSegment;

function parseError(
  field: string,
  message: string,
): ContractResult<never, ContractParseError> {
  return {
    ok: false,
    error: {
      code: "invalid_input",
      field,
      message,
    },
  };
}

function parseStageFlag(value: string): WireStageInferencePolicy | undefined {
  switch (value) {
    case "LocalOnly":
    case "CloudAllowed":
      return value;
    default:
      return undefined;
  }
}

function parseVisibilityFlag(value: string): WireVisibility | undefined {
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

function readNextFlagValue(
  args: readonly string[],
  index: number,
  flag: string,
): ContractResult<string, ContractParseError> {
  const next = args[index + 1];
  if (next === undefined || next.startsWith("--")) {
    return parseError(flag, `Missing value for ${flag}`);
  }
  return { ok: true, value: next };
}

export function parseCliArgs(
  args: readonly string[],
): ContractResult<CliCommand, ContractParseError> {
  const subcommand = args[0];
  if (
    subcommand === undefined ||
    subcommand === "--help" ||
    subcommand === "-h" ||
    subcommand === "help"
  ) {
    return { ok: true, value: { kind: "help" } };
  }

  if (subcommand === "--version" || subcommand === "-v") {
    return { ok: true, value: { kind: "version" } };
  }

  const rest = args.slice(1);

  switch (subcommand) {
    case "list": {
      let json = false;
      for (const token of rest) {
        if (token === "--json") {
          json = true;
        } else {
          return parseError("args", `Unknown option for list: ${token}`);
        }
      }
      return { ok: true, value: { kind: "list", json } };
    }

    case "search": {
      const terms: string[] = [];
      let json = false;
      let limit: number | undefined;
      for (let i = 0; i < rest.length; i++) {
        const token = rest[i];
        if (token === undefined) continue;
        if (token === "--json") {
          json = true;
        } else if (token === "--limit") {
          const val = readNextFlagValue(rest, i, "--limit");
          if (!val.ok) return val;
          const parsed = Number(val.value);
          if (!Number.isInteger(parsed)) {
            return parseError("limit", "--limit must be an integer");
          }
          limit = parsed;
          i += 1;
        } else if (token.startsWith("--")) {
          return parseError("args", `Unknown option for search: ${token}`);
        } else {
          terms.push(token);
        }
      }
      const queryRes = parseSearchQuery({
        text: terms.join(" "),
        ...(limit !== undefined ? { limit } : {}),
      });
      if (!queryRes.ok) return queryRes;
      return {
        ok: true,
        value: { kind: "search", query: queryRes.value, json },
      };
    }

    case "show": {
      let recordingId: string | undefined;
      let json = false;
      for (const token of rest) {
        if (token === "--json") {
          json = true;
        } else if (token.startsWith("--")) {
          return parseError("args", `Unknown option for show: ${token}`);
        } else if (recordingId === undefined) {
          recordingId = token;
        } else {
          return parseError("args", `Unexpected argument for show: ${token}`);
        }
      }
      if (recordingId === undefined || recordingId.trim().length === 0) {
        return parseError("recordingId", "Usage: cominutes show <recordingId>");
      }
      return {
        ok: true,
        value: { kind: "show", recordingId, json },
      };
    }

    case "waveform": {
      let recordingId: string | undefined;
      let json = false;
      for (const token of rest) {
        if (token === "--json") {
          json = true;
        } else if (token.startsWith("--")) {
          return parseError("args", `Unknown option for waveform: ${token}`);
        } else if (recordingId === undefined) {
          recordingId = token;
        } else {
          return parseError(
            "args",
            `Unexpected argument for waveform: ${token}`,
          );
        }
      }
      if (recordingId === undefined || recordingId.trim().length === 0) {
        return parseError(
          "recordingId",
          "Usage: cominutes waveform <recordingId> [--json]",
        );
      }
      return {
        ok: true,
        value: { kind: "waveform", recordingId, json },
      };
    }

    case "update": {
      let recordingId: string | undefined;
      let title: string | undefined;
      let json = false;
      for (let i = 0; i < rest.length; i++) {
        const token = rest[i];
        if (token === undefined) continue;
        if (token === "--json") {
          json = true;
        } else if (token === "--title") {
          const val = readNextFlagValue(rest, i, "--title");
          if (!val.ok) return val;
          title = val.value;
          i += 1;
        } else if (token.startsWith("--")) {
          return parseError("args", `Unknown option for update: ${token}`);
        } else if (recordingId === undefined) {
          recordingId = token;
        } else {
          return parseError("args", `Unexpected argument for update: ${token}`);
        }
      }
      if (recordingId === undefined || recordingId.trim().length === 0) {
        return parseError(
          "recordingId",
          "Usage: cominutes update <recordingId> --title <title> [--json]",
        );
      }
      if (title === undefined || title.trim().length === 0) {
        return parseError("title", "--title must be a non-empty string");
      }
      return {
        ok: true,
        value: { kind: "update", recordingId, title, json },
      };
    }

    case "policy": {
      let recordingId: string | undefined;
      let audio: WireStageInferencePolicy | undefined;
      let text: WireStageInferencePolicy | undefined;
      let visibility: WireVisibility | undefined;
      let json = false;
      for (let i = 0; i < rest.length; i++) {
        const token = rest[i];
        if (token === undefined) continue;
        if (token === "--json") {
          json = true;
        } else if (token === "--audio") {
          const val = readNextFlagValue(rest, i, "--audio");
          if (!val.ok) return val;
          const parsed = parseStageFlag(val.value);
          if (parsed === undefined) {
            return parseError(
              "inference.audio",
              "--audio must be LocalOnly or CloudAllowed",
            );
          }
          audio = parsed;
          i += 1;
        } else if (token === "--text") {
          const val = readNextFlagValue(rest, i, "--text");
          if (!val.ok) return val;
          const parsed = parseStageFlag(val.value);
          if (parsed === undefined) {
            return parseError(
              "inference.text",
              "--text must be LocalOnly or CloudAllowed",
            );
          }
          text = parsed;
          i += 1;
        } else if (token === "--visibility") {
          const val = readNextFlagValue(rest, i, "--visibility");
          if (!val.ok) return val;
          const parsed = parseVisibilityFlag(val.value);
          if (parsed === undefined) {
            return parseError(
              "visibility",
              "--visibility must be LocalOnly, HubMcpOnly, CloudMirrorEncrypted, or CloudMirrorPlaintext",
            );
          }
          visibility = parsed;
          i += 1;
        } else if (token.startsWith("--")) {
          return parseError("args", `Unknown option for policy: ${token}`);
        } else if (recordingId === undefined) {
          recordingId = token;
        } else {
          return parseError("args", `Unexpected argument for policy: ${token}`);
        }
      }
      if (recordingId === undefined || recordingId.trim().length === 0) {
        return parseError(
          "recordingId",
          "Usage: cominutes policy <recordingId> [--audio ...] [--text ...] [--visibility ...]",
        );
      }
      if (
        audio === undefined &&
        text === undefined &&
        visibility === undefined
      ) {
        return parseError(
          "policy",
          "Specify at least one of --audio, --text, or --visibility",
        );
      }
      return {
        ok: true,
        value: {
          kind: "policy",
          recordingId,
          audio,
          text,
          visibility,
          json,
        },
      };
    }

    case "export": {
      let outDir: string | undefined;
      let json = false;
      for (let i = 0; i < rest.length; i++) {
        const token = rest[i];
        if (token === undefined) continue;
        if (token === "--json") {
          json = true;
        } else if (token === "--out") {
          const val = readNextFlagValue(rest, i, "--out");
          if (!val.ok) return val;
          outDir = val.value;
          i += 1;
        } else {
          return parseError("args", `Unknown option for export: ${token}`);
        }
      }
      if (outDir === undefined || outDir.trim().length === 0) {
        return parseError(
          "out",
          "Usage: cominutes export --out <path> [--json]",
        );
      }
      return {
        ok: true,
        value: { kind: "export", outDir, json },
      };
    }

    case "import": {
      const target = rest[0];
      if (target !== "plaud") {
        return parseError(
          "import",
          "Usage: cominutes import plaud <file> [--title <title>] [--json]",
        );
      }
      let filePath: string | undefined;
      let title: string | undefined;
      let json = false;
      const importRest = rest.slice(1);
      for (let i = 0; i < importRest.length; i++) {
        const token = importRest[i];
        if (token === undefined) continue;
        if (token === "--json") {
          json = true;
        } else if (token === "--title") {
          const val = readNextFlagValue(importRest, i, "--title");
          if (!val.ok) return val;
          title = val.value;
          i += 1;
        } else if (token.startsWith("--")) {
          return parseError(
            "args",
            `Unknown option for import plaud: ${token}`,
          );
        } else if (filePath === undefined) {
          filePath = token;
        } else {
          return parseError(
            "args",
            `Unexpected argument for import plaud: ${token}`,
          );
        }
      }
      if (filePath === undefined || filePath.trim().length === 0) {
        return parseError(
          "file",
          "Usage: cominutes import plaud <file> [--title <title>] [--json]",
        );
      }
      return {
        ok: true,
        value: { kind: "import-plaud", filePath, title, json },
      };
    }

    case "delete": {
      let recordingId: string | undefined;
      let confirm = false;
      let json = false;
      for (const token of rest) {
        if (token === "--confirm") {
          confirm = true;
        } else if (token === "--json") {
          json = true;
        } else if (token.startsWith("--")) {
          return parseError("args", `Unknown option for delete: ${token}`);
        } else if (recordingId === undefined) {
          recordingId = token;
        } else {
          return parseError("args", `Unexpected argument for delete: ${token}`);
        }
      }
      if (recordingId === undefined || recordingId.trim().length === 0) {
        return parseError(
          "recordingId",
          "Usage: cominutes delete <recordingId> --confirm",
        );
      }
      return {
        ok: true,
        value: {
          kind: "delete",
          recordingId,
          confirm,
          json,
        },
      };
    }

    default:
      return parseError("command", `Unknown command: ${subcommand}`);
  }
}

function readString(row: SqlRow, key: string): string | undefined {
  const val = row[key];
  return typeof val === "string" ? val : undefined;
}

function readNumber(row: SqlRow, key: string): number | undefined {
  const val = row[key];
  return typeof val === "number" && Number.isFinite(val) ? val : undefined;
}

async function listRecordingsFromSql(
  sql: SqlExecutor,
): Promise<Result<readonly WireRecordingSummary[], VaultRepositoryError>> {
  const rowsRes = await sql.all(
    `SELECT recording_id, title, source,
            audio_inference_policy, text_inference_policy, mcp_visibility,
            duration_ms, created_at_ms, updated_at_ms
     FROM recordings
     ORDER BY created_at_ms DESC, recording_id ASC`,
  );
  if (!rowsRes.ok) return rowsRes;

  const recordings: WireRecordingSummary[] = [];
  for (const row of rowsRes.value) {
    const recordingId = readString(row, "recording_id");
    const title = readString(row, "title");
    const source = parseWireRecordingSource(row["source"]);
    const durationMs = readNumber(row, "duration_ms");
    const createdAtMs = readNumber(row, "created_at_ms");
    const updatedAtMs = readNumber(row, "updated_at_ms");
    const policyRes = parseWireRecordingPolicy({
      inference: {
        audio: row["audio_inference_policy"],
        text: row["text_inference_policy"],
      },
      visibility: row["mcp_visibility"],
    });
    if (
      recordingId === undefined ||
      title === undefined ||
      source === undefined ||
      durationMs === undefined ||
      createdAtMs === undefined ||
      updatedAtMs === undefined ||
      !policyRes.ok
    ) {
      return err({ kind: "corrupt-row", message: "Invalid recordings row" });
    }
    recordings.push({
      recordingId,
      title,
      source,
      policy: policyRes.value,
      durationMs,
      createdAtMs,
      updatedAtMs,
    });
  }
  return ok(recordings);
}

async function listSegmentsForRecording(
  sql: SqlAdapter,
  recordingId: string,
): Promise<Result<readonly WireTranscriptSegment[], VaultRepositoryError>> {
  const rowsRes = await sql.all(
    `SELECT segment_id, track_role, speaker_label, start_ms, end_ms, text, revision
     FROM transcript_segments
     WHERE recording_id = ?
     ORDER BY start_ms ASC, segment_id ASC`,
    [recordingId],
  );
  if (!rowsRes.ok) return rowsRes;

  const segments: WireTranscriptSegment[] = [];
  for (const row of rowsRes.value) {
    const segmentId = readString(row, "segment_id");
    const trackRole = parseWireTrackRole(row["track_role"]);
    const rawSpeaker = row["speaker_label"];
    const speakerLabel =
      rawSpeaker === null || rawSpeaker === undefined
        ? null
        : typeof rawSpeaker === "string"
          ? rawSpeaker
          : undefined;
    const startMs = readNumber(row, "start_ms");
    const endMs = readNumber(row, "end_ms");
    const text = readString(row, "text");
    const revision = readNumber(row, "revision");
    if (
      segmentId === undefined ||
      trackRole === undefined ||
      speakerLabel === undefined ||
      startMs === undefined ||
      endMs === undefined ||
      text === undefined ||
      revision === undefined
    ) {
      return err({
        kind: "corrupt-row",
        message: "Invalid transcript_segments row",
      });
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
  return ok(segments);
}

async function updateRecordingPolicyAtomically(
  sql: SqlAdapter,
  recordingId: string,
  patch: {
    readonly audio: WireStageInferencePolicy | undefined;
    readonly text: WireStageInferencePolicy | undefined;
    readonly visibility: WireVisibility | undefined;
  },
  nowMs: number,
): Promise<
  Result<
    { readonly policy: WireRecordingPolicy; readonly updatedAtMs: number },
    VaultRepositoryError
  >
> {
  return sql.transaction<
    { readonly policy: WireRecordingPolicy; readonly updatedAtMs: number },
    VaultRepositoryError
  >(async (tx) => {
    const updateRes = await tx.run(
      `UPDATE recordings
       SET audio_inference_policy = COALESCE(?, audio_inference_policy),
           text_inference_policy = COALESCE(?, text_inference_policy),
           mcp_visibility = COALESCE(?, mcp_visibility),
           policy_version = policy_version + 1,
           updated_at_ms = MAX(updated_at_ms, created_at_ms, ?)
       WHERE recording_id = ?`,
      [
        patch.audio ?? null,
        patch.text ?? null,
        patch.visibility ?? null,
        nowMs,
        recordingId,
      ],
    );
    if (!updateRes.ok) return updateRes;
    if (updateRes.value.changes === 0) {
      return err({ kind: "not-found", entity: "recording", id: recordingId });
    }

    const rowRes = await tx.get(
      `SELECT audio_inference_policy, text_inference_policy, mcp_visibility, policy_version, updated_at_ms
       FROM recordings
       WHERE recording_id = ?`,
      [recordingId],
    );
    if (!rowRes.ok) return rowRes;
    if (rowRes.value === undefined) {
      return err({ kind: "not-found", entity: "recording", id: recordingId });
    }

    const policyRes = parseWireRecordingPolicy({
      inference: {
        audio: rowRes.value["audio_inference_policy"],
        text: rowRes.value["text_inference_policy"],
      },
      visibility: rowRes.value["mcp_visibility"],
    });
    const policyVersion = readNumber(rowRes.value, "policy_version");
    const updatedAtMs = readNumber(rowRes.value, "updated_at_ms");
    if (
      !policyRes.ok ||
      policyVersion === undefined ||
      updatedAtMs === undefined
    ) {
      return err({ kind: "corrupt-row", message: "Invalid recordings row" });
    }

    const queueSync = await syncRecordingPolicyInQueueTx(
      tx,
      recordingId,
      policyRes.value,
      policyVersion,
    );
    if (!queueSync.ok) {
      return queueSync.error.kind === "sql-error"
        ? err(queueSync.error)
        : err({
            kind: "corrupt-row",
            message: `Failed to sync queue recording policy: ${queueSync.error.kind}`,
          });
    }

    return ok({ policy: policyRes.value, updatedAtMs });
  });
}

function resolveExportBlobStore(
  deps: CliDeps,
  hash: CryptoHashAdapter,
): BlobStore {
  if (deps.blobStore !== undefined) {
    return deps.blobStore;
  }
  const missingSourceError =
    "Export requires blobStore, vaultDir or readBlob when vault blobs exist";
  const fs: BlobFsAdapter = {
    async writeTemp() {
      return err({ kind: "unsupported", operation: "writeTemp" });
    },
    async renameAtomic() {
      return err({ kind: "unsupported", operation: "renameAtomic" });
    },
    async promoteExclusive() {
      return err({ kind: "unsupported", operation: "promoteExclusive" });
    },
    async readFile(relativePath) {
      if (deps.readBlob !== undefined) {
        try {
          const bytes = await deps.readBlob(relativePath);
          return ok(new Uint8Array(bytes));
        } catch (cause) {
          return err({
            kind: "io-error",
            path: relativePath,
            message: errorMessage(cause),
          });
        }
      }
      if (deps.vaultDir !== undefined) {
        try {
          const bytes = await readFile(join(deps.vaultDir, relativePath));
          return ok(new Uint8Array(bytes));
        } catch (cause) {
          return err({
            kind: "io-error",
            path: relativePath,
            message: errorMessage(cause),
          });
        }
      }
      return err({
        kind: "io-error",
        path: relativePath,
        message: missingSourceError,
      });
    },
    async exists(relativePath) {
      const readRes = await fs.readFile(relativePath);
      return ok(readRes.ok);
    },
    async remove() {
      return err({ kind: "unsupported", operation: "remove" });
    },
    async hasAnyFiles() {
      return ok(false);
    },
  };
  let tempSeq = 0;
  return createBlobStore({
    fs,
    hash,
    nextTempName: () => `cli-export-${++tempSeq}`,
  });
}

function formatArchiveError(error: VaultArchiveError): string {
  switch (error.kind) {
    case "invalid-archive":
      return `Invalid vault archive: ${error.message}`;
    case "invalid-timestamp":
      return `Invalid export timestamp: ${String(error.value)}`;
    case "repository-error":
      return formatRepoError(error.error);
    case "blob-store-error":
      switch (error.error.kind) {
        case "io":
          switch (error.error.error.kind) {
            case "io-error":
              return error.error.error.message;
            case "not-found":
              return `Missing blob: ${error.error.error.path}`;
            case "already-exists":
              return `Blob already exists: ${error.error.error.path}`;
            case "unsupported":
              return `Unsupported blob operation: ${error.error.error.operation}`;
            default: {
              const exhaustive: never = error.error.error;
              return exhaustive;
            }
          }
        case "already-exists":
          return `Blob already exists: ${error.error.blobId}`;
        case "quarantined":
          return `Blob is quarantined: ${error.error.state.actualBlobId}`;
        case "empty-payload":
          return "Blob payload is empty";
        case "invalid-digest":
          return `Invalid blob digest: ${error.error.rawDigest}`;
        case "hash-error":
          return `Blob hash error: ${error.error.message}`;
        default: {
          const exhaustive: never = error.error;
          return exhaustive;
        }
      }
    case "blob-tampered":
      return `Blob integrity mismatch for ${error.expectedBlobId}`;
    case "target-blob-corrupt":
      return `Target blob corrupt: ${error.blobId}`;
    case "sync-op-conflict":
      return `Sync operation conflict: ${error.opId}`;
    case "manifest-tampered":
      return `Manifest digest mismatch: expected ${error.expectedDigest}`;
    case "missing-referenced-blob":
      return `Recording ${error.recordingId} references missing blob ${error.blobId}`;
    case "orphan-transcript-segment":
      return `Orphan transcript segment ${error.segmentId} for recording ${error.recordingId}`;
    case "target-vault-not-empty":
      return "Target vault is not empty";
    case "restore-cleanup-failed":
      return `Restore cleanup failed after: ${formatArchiveError(error.cause)}`;
    default: {
      const exhaustive: never = error;
      return exhaustive;
    }
  }
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function formatRepoError(error: VaultRepositoryError): string {
  switch (error.kind) {
    case "not-found":
      return `${error.entity} not found: ${error.id}`;
    case "conflict":
      return `Conflict on ${error.entity} ${error.id}: ${error.message}`;
    case "quarantined-blob":
      return `Blob is quarantined: ${error.blobId}`;
    case "corrupt-row":
      return `Corrupt vault row: ${error.message}`;
    case "invalid-search-query":
      return "Invalid FTS5 search query";
    case "invalid-blob":
      return `Invalid blob: ${error.message}`;
    case "invalid-device":
      return `Invalid device: ${error.message}`;
    case "invalid-recording":
      return `Invalid recording: ${error.message}`;
    case "invalid-transcript-segment":
      return `Invalid transcript segment: ${error.message}`;
    case "sync-op-conflict":
      return `Sync operation conflict: ${error.opId}`;
    case "invalid-sync-op":
      return `Invalid sync operation: ${error.message}`;
    case "target-vault-not-empty":
      return "Target vault is not empty";
    case "sql-error":
      return `SQLite error: ${error.message}`;
    default: {
      const exhaustive: never = error;
      return exhaustive;
    }
  }
}

async function updateRecordingTitleAtomically(
  sql: SqlAdapter,
  recordingId: string,
  title: string,
  nowMs: number,
): Promise<
  Result<
    { readonly title: string; readonly updatedAtMs: number },
    VaultRepositoryError
  >
> {
  return sql.transaction<
    { readonly title: string; readonly updatedAtMs: number },
    VaultRepositoryError
  >(async (tx) => {
    const updateRes = await tx.run(
      `UPDATE recordings
       SET title = ?,
           updated_at_ms = MAX(updated_at_ms, created_at_ms, ?)
       WHERE recording_id = ?`,
      [title, nowMs, recordingId],
    );
    if (!updateRes.ok) return updateRes;
    if (updateRes.value.changes === 0) {
      return err({ kind: "not-found", entity: "recording", id: recordingId });
    }
    const rowRes = await tx.get(
      `SELECT title, updated_at_ms FROM recordings WHERE recording_id = ?`,
      [recordingId],
    );
    if (!rowRes.ok) return rowRes;
    if (rowRes.value === undefined) {
      return err({ kind: "not-found", entity: "recording", id: recordingId });
    }
    const nextTitle = readString(rowRes.value, "title");
    const updatedAtMs = readNumber(rowRes.value, "updated_at_ms");
    if (nextTitle === undefined || updatedAtMs === undefined) {
      return err({ kind: "corrupt-row", message: "Invalid recordings row" });
    }
    return ok({ title: nextTitle, updatedAtMs });
  });
}

export function formatHelpText(): string {
  return [
    "cominutes — Local Vault CLI Door (CapabilityContract v1)",
    "",
    "Commands:",
    "  cominutes list [--json]",
    "  cominutes search <query> [--limit N] [--json]",
    "  cominutes show <recordingId> [--json]",
    "  cominutes waveform <recordingId> [--json]",
    "  cominutes update <recordingId> --title <title> [--json]",
    "  cominutes policy <recordingId> [--audio LocalOnly|CloudAllowed] [--text LocalOnly|CloudAllowed] [--visibility LocalOnly|HubMcpOnly|CloudMirrorEncrypted|CloudMirrorPlaintext] [--json]",
    "  cominutes export --out <path> [--json]",
    "  cominutes import plaud <file> [--title <title>] [--json]",
    "  cominutes delete <recordingId> --confirm [--json]",
    "",
    "Options:",
    "  --vault <dir>   Local vault directory",
    "  --version, -v   Print CLI version",
    "  --help, -h      Print this help text",
  ].join("\n");
}

export function formatCliError(
  code: string,
  message: string,
  json: boolean,
): string {
  if (json) {
    return `${JSON.stringify({ ok: false, code, message })}\n`;
  }
  return `error [${code}]: ${message}\n`;
}

function writeJson(deps: CliDeps, payload: unknown): void {
  deps.stdout(`${JSON.stringify(payload, null, 2)}\n`);
}

function writeError(
  deps: CliDeps,
  code: string,
  message: string,
  json: boolean,
): CliExitResult {
  deps.stderr(formatCliError(code, message, json));
  return { exitCode: 1 };
}

function serializeRecordingRecord(
  record: RecordingRecord,
): WireRecordingDetail {
  return {
    recordingId: record.recordingId,
    title: record.title,
    source: record.source,
    policy: {
      inference: {
        audio: record.policy.inference.audio,
        text: record.policy.inference.text,
      },
      visibility: record.policy.visibility,
    },
    durationMs: record.durationMs,
    createdAtMs: record.createdAtMs,
    updatedAtMs: record.updatedAtMs,
    tracks: record.tracks.map((track) => ({
      trackRole: track.trackRole,
      blobId: track.blobId,
      hasWaveformPeaks: track.waveformPeaks !== undefined,
    })),
  };
}

export async function runCli(
  args: readonly string[],
  deps: CliDeps,
): Promise<CliExitResult> {
  const parsed = parseCliArgs(args);
  const wantsJson = args.includes("--json");
  if (!parsed.ok) {
    return writeError(deps, parsed.error.code, parsed.error.message, wantsJson);
  }

  const command = parsed.value;

  switch (command.kind) {
    case "help": {
      deps.stdout(`${formatHelpText()}\n`);
      return { exitCode: 0 };
    }

    case "version": {
      deps.stdout(`cominutes ${CLI_VERSION}\n`);
      return { exitCode: 0 };
    }

    case "list": {
      if (!isCapabilityAllowedOnDoor("listRecordings", "cli")) {
        return writeError(
          deps,
          "forbidden_scope",
          "listRecordings is not allowed on the CLI door",
          command.json,
        );
      }
      const res = await listRecordingsFromSql(deps.sql);
      if (!res.ok) {
        return writeError(
          deps,
          "invalid_input",
          formatRepoError(res.error),
          command.json,
        );
      }
      const payload: WireListRecordingsResponse = {
        contractVersion: CAPABILITY_CONTRACT.version,
        door: "cli",
        operation: "listRecordings",
        recordings: res.value,
      };
      if (command.json) {
        writeJson(deps, payload);
      } else if (res.value.length === 0) {
        deps.stdout("No recordings in vault.\n");
      } else {
        for (const rec of res.value) {
          deps.stdout(
            `${rec.recordingId}\t${rec.policy.visibility}\tA:${rec.policy.inference.audio}\tT:${rec.policy.inference.text}\t${rec.title}\n`,
          );
        }
      }
      return { exitCode: 0 };
    }

    case "search": {
      if (!isCapabilityAllowedOnDoor("searchTranscripts", "cli")) {
        return writeError(
          deps,
          "forbidden_scope",
          "searchTranscripts is not allowed on the CLI door",
          command.json,
        );
      }
      const hitsRes = await deps.repo.searchTranscripts(command.query);
      if (!hitsRes.ok) {
        return writeError(
          deps,
          "invalid_input",
          formatRepoError(hitsRes.error),
          command.json,
        );
      }
      const wireHits: readonly WireSearchHit[] = hitsRes.value.map((hit) => ({
        recordingId: hit.recordingId,
        segmentId: hit.segmentId,
        trackRole: hit.trackRole,
        startMs: hit.startMs,
        endMs: hit.endMs,
        snippet: hit.snippet,
        score: hit.score,
      }));
      const payload: WireSearchTranscriptsResponse = {
        contractVersion: CAPABILITY_CONTRACT.version,
        door: "cli",
        operation: "searchTranscripts",
        query: command.query,
        hits: wireHits,
      };
      if (command.json) {
        writeJson(deps, payload);
      } else if (wireHits.length === 0) {
        deps.stdout("No matching transcript segments.\n");
      } else {
        for (const hit of wireHits) {
          deps.stdout(
            `${hit.recordingId} [${hit.startMs}ms] (${hit.trackRole}): ${hit.snippet}\n`,
          );
        }
      }
      return { exitCode: 0 };
    }

    case "show": {
      if (!isCapabilityAllowedOnDoor("getRecording", "cli")) {
        return writeError(
          deps,
          "forbidden_scope",
          "getRecording is not allowed on the CLI door",
          command.json,
        );
      }
      const recRes = await deps.repo.getRecording(command.recordingId);
      if (!recRes.ok) {
        return writeError(
          deps,
          recRes.error.kind === "not-found" ? "not_found" : "invalid_input",
          formatRepoError(recRes.error),
          command.json,
        );
      }
      const segRes = await listSegmentsForRecording(
        deps.sql,
        command.recordingId,
      );
      if (!segRes.ok) {
        return writeError(
          deps,
          "invalid_input",
          formatRepoError(segRes.error),
          command.json,
        );
      }
      const payload: WireGetRecordingResponse = {
        contractVersion: CAPABILITY_CONTRACT.version,
        door: "cli",
        operation: "getRecording",
        recording: serializeRecordingRecord(recRes.value),
        segments: segRes.value,
      };
      if (command.json) {
        writeJson(deps, payload);
      } else {
        const rec = recRes.value;
        deps.stdout(
          [
            `Recording: ${rec.recordingId} — ${rec.title}`,
            `Source: ${rec.source}`,
            `Policy: visibility=${rec.policy.visibility}, audio=${rec.policy.inference.audio}, text=${rec.policy.inference.text}`,
            `Tracks: ${rec.tracks.length}`,
            `Segments: ${segRes.value.length}`,
          ].join("\n") + "\n",
        );
      }
      return { exitCode: 0 };
    }

    case "waveform": {
      if (!isCapabilityAllowedOnDoor("getWaveformPeaks", "cli")) {
        return writeError(
          deps,
          "forbidden_scope",
          "getWaveformPeaks is not allowed on the CLI door",
          command.json,
        );
      }
      const recRes = await deps.repo.getRecording(command.recordingId);
      if (!recRes.ok) {
        return writeError(
          deps,
          recRes.error.kind === "not-found" ? "not_found" : "invalid_input",
          formatRepoError(recRes.error),
          command.json,
        );
      }
      const payload: WireGetWaveformPeaksResponse = {
        contractVersion: CAPABILITY_CONTRACT.version,
        door: "cli",
        operation: "getWaveformPeaks",
        recordingId: recRes.value.recordingId,
        tracks: recRes.value.tracks.map((track) => ({
          trackRole: track.trackRole,
          blobId: track.blobId,
          waveformPeaks:
            track.waveformPeaks !== undefined
              ? {
                  version: track.waveformPeaks.version,
                  bucketCount: track.waveformPeaks.bucketCount,
                  peaks: [...track.waveformPeaks.peaks],
                }
              : null,
        })),
      };
      if (command.json) {
        writeJson(deps, payload);
      } else if (payload.tracks.length === 0) {
        deps.stdout(`No tracks attached to ${payload.recordingId}.\n`);
      } else {
        for (const track of payload.tracks) {
          const buckets =
            track.waveformPeaks !== null
              ? `${track.waveformPeaks.bucketCount} buckets`
              : "no peaks";
          deps.stdout(`${track.trackRole}\t${track.blobId}\t${buckets}\n`);
        }
      }
      return { exitCode: 0 };
    }

    case "update": {
      if (!isCapabilityAllowedOnDoor("updateRecordingMetadata", "cli")) {
        return writeError(
          deps,
          "forbidden_scope",
          "updateRecordingMetadata is not allowed on the CLI door",
          command.json,
        );
      }
      const updateRes = await updateRecordingTitleAtomically(
        deps.sql,
        command.recordingId,
        command.title,
        deps.nowMs(),
      );
      if (!updateRes.ok) {
        return writeError(
          deps,
          updateRes.error.kind === "not-found" ? "not_found" : "invalid_input",
          formatRepoError(updateRes.error),
          command.json,
        );
      }
      const payload: WireUpdateRecordingMetadataResponse = {
        contractVersion: CAPABILITY_CONTRACT.version,
        door: "cli",
        operation: "updateRecordingMetadata",
        recordingId: command.recordingId,
        title: updateRes.value.title,
        updatedAtMs: updateRes.value.updatedAtMs,
      };
      if (command.json) {
        writeJson(deps, payload);
      } else {
        deps.stdout(
          `Updated ${payload.recordingId} title to "${payload.title}"\n`,
        );
      }
      return { exitCode: 0 };
    }

    case "policy": {
      if (!isCapabilityAllowedOnDoor("updateRecordingPolicy", "cli")) {
        return writeError(
          deps,
          "forbidden_scope",
          "updateRecordingPolicy is not allowed on the CLI door",
          command.json,
        );
      }
      const updateRes = await updateRecordingPolicyAtomically(
        deps.sql,
        command.recordingId,
        {
          audio: command.audio,
          text: command.text,
          visibility: command.visibility,
        },
        deps.nowMs(),
      );
      if (!updateRes.ok) {
        return writeError(
          deps,
          updateRes.error.kind === "not-found" ? "not_found" : "invalid_input",
          formatRepoError(updateRes.error),
          command.json,
        );
      }
      const { policy, updatedAtMs } = updateRes.value;
      const payload: WireUpdateRecordingPolicyResponse = {
        contractVersion: CAPABILITY_CONTRACT.version,
        door: "cli",
        operation: "updateRecordingPolicy",
        recordingId: command.recordingId,
        policy,
        updatedAtMs,
      };
      if (command.json) {
        writeJson(deps, payload);
      } else {
        deps.stdout(
          `Updated ${command.recordingId}: visibility=${policy.visibility}, audio=${policy.inference.audio}, text=${policy.inference.text}\n`,
        );
      }
      return { exitCode: 0 };
    }

    case "export": {
      if (!isCapabilityAllowedOnDoor("exportVault", "cli")) {
        return writeError(
          deps,
          "forbidden_scope",
          "exportVault is restricted to owner-only doors",
          command.json,
        );
      }
      if (deps.hash === undefined) {
        return writeError(
          deps,
          "invalid_input",
          "Crypto hash adapter is required to export a vault",
          command.json,
        );
      }

      const blobStore = resolveExportBlobStore(deps, deps.hash);
      const archiveRes = await exportVault({
        blobStore,
        repository: deps.repo,
        hash: deps.hash,
        exportedAtMs: deps.nowMs(),
      });
      if (!archiveRes.ok) {
        return writeError(
          deps,
          "invalid_input",
          formatArchiveError(archiveRes.error),
          command.json,
        );
      }

      const archive = archiveRes.value;
      const manifestSha256 = archive.manifest.contentSha256;
      const manifestPath = join(command.outDir, "manifest.json");
      const serialized = serializeVaultArchive(archive);

      try {
        await mkdir(command.outDir, { recursive: true });
        await writeFile(manifestPath, `${serialized}\n`, "utf8");
      } catch (cause) {
        return writeError(
          deps,
          "invalid_input",
          `Failed to write export to "${command.outDir}": ${errorMessage(cause)}`,
          command.json,
        );
      }

      const payload: WireExportVaultResponse = {
        contractVersion: CAPABILITY_CONTRACT.version,
        door: "cli",
        operation: "exportVault",
        hostedServicesEnabled: false,
        outDir: command.outDir,
        manifestPath,
        manifestSha256,
        recordingCount: archive.manifest.recordingCount,
        blobCount: archive.manifest.blobCount,
        transcriptSegmentCount: archive.manifest.transcriptSegmentCount,
        deviceCount: archive.manifest.deviceCount,
      };
      if (command.json) {
        writeJson(deps, payload);
      } else {
        deps.stdout(
          `Exported vault to ${command.outDir} (${payload.recordingCount} recordings, ${payload.blobCount} blobs, sha256=${manifestSha256})\n`,
        );
      }
      return { exitCode: 0 };
    }

    case "import-plaud": {
      if (!isCapabilityAllowedOnDoor("importPlaudRecording", "cli")) {
        return writeError(
          deps,
          "forbidden_scope",
          "importPlaudRecording is restricted to owner-only doors",
          command.json,
        );
      }
      if (deps.blobStore === undefined) {
        return writeError(
          deps,
          "invalid_input",
          "BlobStore is required to import Plaud audio",
          command.json,
        );
      }
      let fileBytes: Uint8Array;
      try {
        fileBytes = new Uint8Array(await readFile(command.filePath));
      } catch (cause) {
        return writeError(
          deps,
          "not_found",
          `Failed to read Plaud capture "${command.filePath}": ${errorMessage(cause)}`,
          command.json,
        );
      }
      const opusRes = parseOggOpusStream(fileBytes);
      if (!opusRes.ok) {
        return writeError(
          deps,
          "invalid_input",
          opusRes.error.message,
          command.json,
        );
      }

      const stored = await deps.blobStore.putBlob({ chunks: [fileBytes] });
      if (!stored.ok) {
        return writeError(
          deps,
          stored.error.kind === "quarantined"
            ? "quarantined_blob"
            : "invalid_input",
          `Failed to verify Plaud blob: ${stored.error.kind}`,
          command.json,
        );
      }

      const nowMs = deps.nowMs();
      const title =
        command.title !== undefined && command.title.trim().length > 0
          ? command.title
          : basename(command.filePath);

      const imported = await deps.repo.importPlaudRecording({
        blob: stored.value,
        title,
        durationMs: opusRes.value.durationMs,
        importedAtMs: nowMs,
      });
      if (!imported.ok) {
        return writeError(
          deps,
          imported.error.kind === "quarantined-blob"
            ? "quarantined_blob"
            : "invalid_input",
          formatRepoError(imported.error),
          command.json,
        );
      }
      const record = imported.value.recording;

      const payload: WireImportPlaudResponse = {
        contractVersion: CAPABILITY_CONTRACT.version,
        door: "cli",
        operation: "importPlaudRecording",
        recordingId: record.recordingId,
        title: record.title,
        source: "plaud_note",
        blobId: stored.value.blobId,
        trackRole: "plaud_mixed",
        byteLength: stored.value.byteLength,
        policy: {
          inference: {
            audio: record.policy.inference.audio,
            text: record.policy.inference.text,
          },
          visibility: record.policy.visibility,
        },
      };
      if (command.json) {
        writeJson(deps, payload);
      } else {
        deps.stdout(
          `Imported Plaud recording ${payload.recordingId} (${payload.byteLength} bytes, blob=${payload.blobId})\n`,
        );
      }
      return { exitCode: 0 };
    }

    case "delete": {
      if (!isCapabilityAllowedOnDoor("deleteRecording", "cli")) {
        return writeError(
          deps,
          "forbidden_scope",
          "deleteRecording is restricted to owner-only doors",
          command.json,
        );
      }
      if (!command.confirm) {
        return writeError(
          deps,
          "policy_blocked",
          `Refusing to delete recording "${command.recordingId}" without --confirm`,
          command.json,
        );
      }
      const delRes = await deps.repo.deleteRecording(command.recordingId, {
        deletedAtMs: deps.nowMs(),
      });
      if (!delRes.ok) {
        return writeError(
          deps,
          delRes.error.kind === "not-found" ? "not_found" : "invalid_input",
          formatRepoError(delRes.error),
          command.json,
        );
      }
      const payload: WireDeleteRecordingResponse = {
        contractVersion: CAPABILITY_CONTRACT.version,
        door: "cli",
        operation: "deleteRecording",
        recordingId: command.recordingId,
        deleted: true,
      };
      if (command.json) {
        writeJson(deps, payload);
      } else {
        deps.stdout(`Deleted recording ${command.recordingId}\n`);
      }
      return { exitCode: 0 };
    }

    default: {
      const exhaustive: never = command;
      return exhaustive;
    }
  }
}
