import type {
  SqlAdapter,
  SqlExecutor,
  SqlParam,
  SqlRow,
  SqlError,
} from "../db/schema";
import { err, ok, type Result } from "../result";
import type { HlcStamp } from "../sync/hlc";
import {
  canEnrol,
  compareEmbeddings,
  pendingPerson,
  parseVoiceprintSyncOp,
  withTombstone,
  type VoiceprintEmbedding,
  type VoiceprintSyncOp,
} from "../voiceprints/tombstone";
import { aliasRow, assignmentRow, embeddingRow, personRow } from "./rows";
import { PEOPLE_VOICEPRINTS_SCHEMA_STATEMENTS } from "./schema";
import {
  parsePersonRecord,
  parsePersonAlias,
  parseSpeakerAssignment,
  type DirectoryParseError,
  type PersonAlias,
  type PersonId,
  type PersonRecord,
  type SpeakerAssignment,
} from "./types";

export type PeopleDirectoryError =
  | DirectoryParseError
  | SqlError
  | { readonly kind: "person-not-found" | "directory-conflict" };
type DirectoryResult<T> = Promise<Result<T, PeopleDirectoryError>>;
type RowParser<T> = (row: SqlRow) => Result<T, DirectoryParseError>;
type AssignmentKey = Pick<
  SpeakerAssignment,
  "recordingId" | "trackRole" | "speakerClusterId"
>;
type CreatePersonInput = Pick<
  PersonRecord,
  "personId" | "displayName" | "createdAtMs"
>;

async function one<T>(
  tx: SqlExecutor,
  query: string,
  id: string,
  parse: RowParser<T>,
): DirectoryResult<T | undefined> {
  const row = await tx.get(query, [id]);
  if (!row.ok) return row;
  return row.value === undefined ? ok(undefined) : parse(row.value);
}

async function list<T>(
  sql: SqlExecutor,
  query: string,
  params: readonly SqlParam[],
  parse: RowParser<T>,
): DirectoryResult<readonly T[]> {
  const rows = await sql.all(query, params);
  if (!rows.ok) return rows;
  const values: T[] = [];
  for (const row of rows.value) {
    const parsed = parse(row);
    if (!parsed.ok) return parsed;
    values.push(parsed.value);
  }
  return ok(values);
}

const visible = "person_id NOT IN (SELECT person_id FROM pending_people)";
const insertPerson =
  "INSERT INTO people(person_id,display_name,status,created_at_ms,updated_at_ms) VALUES (?,?,'Active',?,?)";

function personById(sql: SqlExecutor, id: PersonId) {
  return one(
    sql,
    `SELECT * FROM people WHERE person_id=? AND ${visible}`,
    id,
    personRow,
  );
}

async function write(
  tx: SqlExecutor,
  query: string,
  params: readonly SqlParam[],
): DirectoryResult<void> {
  const result = await tx.run(query, params);
  if (!result.ok) return result;
  return result.value.changes === 1
    ? ok(undefined)
    : err({ kind: "directory-conflict" });
}

async function saveEmbedding(
  tx: SqlExecutor,
  person: PersonRecord,
  e: VoiceprintEmbedding,
): DirectoryResult<void> {
  if (!canEnrol(person, e.hlc)) return ok(undefined);
  const previous = await one(
    tx,
    "SELECT * FROM voiceprint_embeddings WHERE embedding_id=?",
    e.embeddingId,
    embeddingRow,
  );
  if (!previous.ok) return previous;
  if (previous.value) {
    if (compareEmbeddings(e, previous.value) <= 0) {
      if (previous.value.personId === e.personId) return ok(undefined);
      const existing = await list(
        tx,
        "SELECT * FROM voiceprint_embedding_conflicts WHERE embedding_id=? AND person_id=?",
        [e.embeddingId, e.personId],
        embeddingRow,
      );
      if (!existing.ok) return existing;
      const prior = existing.value[0];
      if (prior && compareEmbeddings(e, prior) <= 0) return ok(undefined);
      return writeEmbedding(tx, e, "voiceprint_embedding_conflicts");
    }
    if (previous.value.personId !== e.personId) {
      const saved = await writeEmbedding(
        tx,
        previous.value,
        "voiceprint_embedding_conflicts",
      );
      if (!saved.ok) return saved;
    }
  }
  return promoteEmbedding(tx, e);
}

async function promoteEmbedding(
  tx: SqlExecutor,
  e: VoiceprintEmbedding,
): DirectoryResult<void> {
  const removed = await tx.run(
    "DELETE FROM voiceprint_embedding_conflicts WHERE embedding_id=? AND person_id=?",
    [e.embeddingId, e.personId],
  );
  if (!removed.ok) return removed;
  return writeEmbedding(tx, e, "voiceprint_embeddings");
}

async function restoreContenders(tx: SqlExecutor): DirectoryResult<void> {
  const rows = await list(
    tx,
    `SELECT * FROM voiceprint_embedding_conflicts c
    WHERE NOT EXISTS (SELECT 1 FROM voiceprint_embeddings e WHERE e.embedding_id=c.embedding_id)`,
    [],
    embeddingRow,
  );
  if (!rows.ok) return rows;
  const winners = new Map<string, VoiceprintEmbedding>();
  for (const row of rows.value) {
    const current = winners.get(row.embeddingId);
    if (!current || compareEmbeddings(row, current) > 0)
      winners.set(row.embeddingId, row);
  }
  for (const winner of winners.values()) {
    const restored = await promoteEmbedding(tx, winner);
    if (!restored.ok) return restored;
  }
  return ok(undefined);
}

function writeEmbedding(
  tx: SqlExecutor,
  e: VoiceprintEmbedding,
  table: "voiceprint_embeddings" | "voiceprint_embedding_conflicts",
): DirectoryResult<void> {
  return write(
    tx,
    `INSERT INTO ${table} (
    embedding_id,person_id,recording_id,segment_id,model_id,dimension,vector_json,
    confirmed,hlc_wall_ms,hlc_counter,hlc_device_id,created_at_ms
  ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
  ON CONFLICT DO UPDATE SET person_id=excluded.person_id,
    recording_id=excluded.recording_id,segment_id=excluded.segment_id,model_id=excluded.model_id,
    dimension=excluded.dimension,vector_json=excluded.vector_json,confirmed=excluded.confirmed,
    hlc_wall_ms=excluded.hlc_wall_ms,hlc_counter=excluded.hlc_counter,hlc_device_id=excluded.hlc_device_id,
    created_at_ms=excluded.created_at_ms`,
    [
      e.embeddingId,
      e.personId,
      e.recordingId,
      e.segmentId,
      e.modelId,
      e.dimension,
      JSON.stringify(e.vector),
      Number(e.confirmed),
      e.hlc.wallMs,
      e.hlc.counter,
      e.hlc.deviceId,
      e.createdAtMs,
    ],
  );
}

export function createPeopleDirectoryRepository(sql: SqlAdapter) {
  const mutate = (query: string, params: readonly SqlParam[]) =>
    sql.transaction((tx) => write(tx, query, params));

  async function applyVoiceprintSyncOp(
    input: VoiceprintSyncOp,
  ): DirectoryResult<void> {
    const parsed = parseVoiceprintSyncOp(input);
    if (!parsed.ok) return parsed;
    const op = parsed.value;
    return sql.transaction(async (tx): DirectoryResult<void> => {
      const id =
        op.kind === "DeleteVoiceprints" ? op.personId : op.embedding.personId;
      const current = await one(
        tx,
        "SELECT * FROM people WHERE person_id=?",
        id,
        personRow,
      );
      if (!current.ok) return current;
      const person = current.value ?? pendingPerson(id);
      if (current.value === undefined) {
        const inserted = await write(tx, insertPerson, [
          id,
          person.displayName,
          person.createdAtMs,
          person.updatedAtMs,
        ]);
        if (!inserted.ok) return inserted;
        const marked = await write(
          tx,
          "INSERT INTO pending_people VALUES (?)",
          [id],
        );
        if (!marked.ok) return marked;
      }
      switch (op.kind) {
        case "AddVoiceprintEmbedding":
          return saveEmbedding(tx, person, op.embedding);
        case "DeleteVoiceprints": {
          const next = withTombstone(person, op);
          const tombstone = next.voiceprintTombstone;
          const { hlc, mode } = tombstone;
          const updated = await write(
            tx,
            `UPDATE people SET status=?,display_name=?,voiceprint_tombstone_hlc_wall_ms=?,
            voiceprint_tombstone_hlc_counter=?,voiceprint_tombstone_hlc_device_id=?,voiceprint_tombstone_mode=?
            WHERE person_id=?`,
            [
              next.status,
              next.displayName,
              hlc.wallMs,
              hlc.counter,
              hlc.deviceId,
              mode,
              id,
            ],
          );
          return updated.ok ? restoreContenders(tx) : updated;
        }
        default: {
          const exhaustive: never = op;
          return exhaustive;
        }
      }
    });
  }
  return {
    async initialize(): DirectoryResult<void> {
      const [enableKeys, ...ddl] = PEOPLE_VOICEPRINTS_SCHEMA_STATEMENTS;
      const enabled = await sql.exec(enableKeys);
      if (!enabled.ok) return enabled;
      return sql.transaction(async (tx) => {
        for (const statement of ddl) {
          const result = await tx.exec(statement);
          if (!result.ok) return result;
        }
        return ok(undefined);
      });
    },
    async createPerson(input: CreatePersonInput): DirectoryResult<void> {
      const parsed = parsePersonRecord({
        ...input,
        status: "Active",
        updatedAtMs: input.createdAtMs,
        voiceprintTombstone: null,
      });
      if (!parsed.ok) return parsed;
      const p = parsed.value;
      return sql.transaction(async (tx): DirectoryResult<void> => {
        const inserted = await write(
          tx,
          `${insertPerson}
          ON CONFLICT(person_id) DO UPDATE SET
          display_name=CASE WHEN status='Active' THEN excluded.display_name ELSE display_name END,
          created_at_ms=excluded.created_at_ms,updated_at_ms=excluded.updated_at_ms
          WHERE person_id IN (SELECT person_id FROM pending_people)`,
          [p.personId, p.displayName, p.createdAtMs, p.updatedAtMs],
        );
        if (!inserted.ok) return inserted;
        const cleared = await tx.run(
          "DELETE FROM pending_people WHERE person_id=?",
          [p.personId],
        );
        return cleared.ok ? ok(undefined) : cleared;
      });
    },
    getPerson: (id: PersonId) => personById(sql, id),
    listPeople: () =>
      list(
        sql,
        `SELECT * FROM people WHERE ${visible} ORDER BY person_id`,
        [],
        personRow,
      ),
    async renamePerson(
      id: PersonId,
      name: string,
      updatedAtMs: number,
    ): DirectoryResult<void> {
      return sql.transaction(async (tx): DirectoryResult<void> => {
        const current = await personById(tx, id);
        if (!current.ok) return current;
        if (!current.value) return err({ kind: "person-not-found" });
        const next = parsePersonRecord({
          ...current.value,
          displayName: name,
          updatedAtMs,
        });
        if (!next.ok) return next;
        return write(
          tx,
          "UPDATE people SET display_name=?,updated_at_ms=? WHERE person_id=? AND status='Active' AND updated_at_ms<=?",
          [name, updatedAtMs, id, updatedAtMs],
        );
      });
    },
    deletePerson: (personId: PersonId, hlc: HlcStamp) =>
      applyVoiceprintSyncOp({
        kind: "DeleteVoiceprints",
        personId,
        hlc,
        mode: "anonymise",
      }),
    async saveAlias(input: PersonAlias): DirectoryResult<void> {
      const parsed = parsePersonAlias(input);
      if (!parsed.ok) return parsed;
      const a = parsed.value;
      return mutate(
        `INSERT INTO person_aliases(alias_id,person_id,alias_name,normalized_alias,created_at_ms) VALUES (?,?,?,?,?)
        ON CONFLICT(alias_id) DO UPDATE SET alias_name=excluded.alias_name,normalized_alias=excluded.normalized_alias,created_at_ms=excluded.created_at_ms
        WHERE person_id=excluded.person_id`,
        [a.aliasId, a.personId, a.aliasName, a.normalizedAlias, a.createdAtMs],
      );
    },
    listAliases: (id: PersonId) =>
      list(
        sql,
        "SELECT * FROM person_aliases WHERE person_id=? ORDER BY normalized_alias",
        [id],
        aliasRow,
      ),
    deleteAlias: (id: string) =>
      mutate("DELETE FROM person_aliases WHERE alias_id=?", [id]),
    async saveSpeakerAssignment(
      input: SpeakerAssignment,
    ): DirectoryResult<void> {
      const parsed = parseSpeakerAssignment(input);
      if (!parsed.ok) return parsed;
      const a = parsed.value;
      return mutate(
        `INSERT INTO speaker_assignments(recording_id,track_role,speaker_cluster_id,person_id,display_label,source,confidence,assigned_at_ms)
        VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(recording_id,track_role,speaker_cluster_id) DO UPDATE SET
        person_id=excluded.person_id,display_label=excluded.display_label,source=excluded.source,
        confidence=excluded.confidence,assigned_at_ms=excluded.assigned_at_ms`,
        [
          a.recordingId,
          a.trackRole,
          a.speakerClusterId,
          a.personId,
          a.displayLabel,
          a.source,
          a.confidence,
          a.assignedAtMs,
        ],
      );
    },
    listSpeakerAssignments: (recordingId: string) =>
      list(
        sql,
        "SELECT * FROM speaker_assignments WHERE recording_id=? ORDER BY track_role,speaker_cluster_id",
        [recordingId],
        assignmentRow,
      ),
    deleteSpeakerAssignment: (key: AssignmentKey) =>
      mutate(
        "DELETE FROM speaker_assignments WHERE recording_id=? AND track_role=? AND speaker_cluster_id=?",
        [key.recordingId, key.trackRole, key.speakerClusterId],
      ),
    listEmbeddings: (id: PersonId) =>
      list(
        sql,
        `SELECT * FROM voiceprint_embeddings WHERE person_id=? AND ${visible} ORDER BY embedding_id`,
        [id],
        embeddingRow,
      ),
    applyVoiceprintSyncOp,
  };
}
export type PeopleDirectoryRepository = ReturnType<
  typeof createPeopleDirectoryRepository
>;
