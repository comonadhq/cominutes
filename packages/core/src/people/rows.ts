import type { SqlRow } from "../db/schema";
import { err, type Result } from "../result";
import { parseVoiceprintEmbedding } from "../voiceprints/tombstone";
import {
  parsePersonAlias,
  parsePersonRecord,
  parseSpeakerAssignment,
  type DirectoryParseError,
} from "./types";

function malformed(field: string): Result<never, DirectoryParseError> {
  return err({ kind: "invalid-directory-value", field });
}

export function personRow(row: SqlRow) {
  if (Object.keys(row).length !== 9) return malformed("person");
  const mode = row.voiceprint_tombstone_mode;
  const wallMs = row.voiceprint_tombstone_hlc_wall_ms;
  const counter = row.voiceprint_tombstone_hlc_counter;
  const deviceId = row.voiceprint_tombstone_hlc_device_id;
  const empty =
    mode === null && wallMs === null && counter === null && deviceId === null;
  return parsePersonRecord({
    personId: row.person_id,
    displayName: row.display_name,
    status: row.status,
    createdAtMs: row.created_at_ms,
    updatedAtMs: row.updated_at_ms,
    voiceprintTombstone: empty
      ? null
      : { mode, hlc: { wallMs, counter, deviceId } },
  });
}

export function aliasRow(row: SqlRow) {
  if (Object.keys(row).length !== 5) return malformed("alias");
  return parsePersonAlias({
    aliasId: row.alias_id,
    personId: row.person_id,
    aliasName: row.alias_name,
    normalizedAlias: row.normalized_alias,
    createdAtMs: row.created_at_ms,
  });
}

export function assignmentRow(row: SqlRow) {
  if (Object.keys(row).length !== 8) return malformed("assignment");
  return parseSpeakerAssignment({
    recordingId: row.recording_id,
    trackRole: row.track_role,
    speakerClusterId: row.speaker_cluster_id,
    personId: row.person_id,
    displayLabel: row.display_label,
    source: row.source,
    confidence: row.confidence,
    assignedAtMs: row.assigned_at_ms,
  });
}

export function embeddingRow(row: SqlRow) {
  if (
    Object.keys(row).length !== 12 ||
    typeof row.vector_json !== "string" ||
    (row.confirmed !== 0 && row.confirmed !== 1)
  )
    return malformed("embedding");
  let vector: unknown;
  try {
    vector = JSON.parse(row.vector_json);
  } catch {
    return malformed("vector");
  }
  return parseVoiceprintEmbedding({
    embeddingId: row.embedding_id,
    personId: row.person_id,
    recordingId: row.recording_id,
    segmentId: row.segment_id,
    modelId: row.model_id,
    dimension: row.dimension,
    vector,
    confirmed: row.confirmed === 1,
    hlc: {
      wallMs: row.hlc_wall_ms,
      counter: row.hlc_counter,
      deviceId: row.hlc_device_id,
    },
    createdAtMs: row.created_at_ms,
  });
}
