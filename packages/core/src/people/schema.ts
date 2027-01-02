import { TRACK_ROLES } from "../db/schema";
import { ANONYMOUS_SPEAKER } from "./types";

const whitespace =
  "char(9,10,11,12,13,32,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279)";
function text(column: string): string {
  return `${column} TEXT NOT NULL CHECK(instr(${column}, char(0)) = 0 AND length(trim(${column}, ${whitespace})) > 0)`;
}
function integer(column: string, min = 0): string {
  return `${column} INTEGER NOT NULL CHECK(${column} BETWEEN ${min} AND 9007199254740991)`;
}
function device(column: string): string {
  return `instr(${column}, char(0)) = 0 AND length(${column})=36 AND substr(${column},1,4)='dev_' AND substr(${column},5) NOT GLOB '*[^0-9a-f]*'`;
}
function tombstone(prefix: string): string {
  return `(${prefix}voiceprint_tombstone_hlc_wall_ms, ${prefix}voiceprint_tombstone_hlc_counter, ${prefix}voiceprint_tombstone_hlc_device_id)`;
}
function embeddingTable(
  table: "voiceprint_embeddings" | "voiceprint_embedding_conflicts",
) {
  return `CREATE TABLE IF NOT EXISTS ${table} (
    ${text("embedding_id")},
    ${text("person_id")} REFERENCES people(person_id) ON DELETE CASCADE,
    ${text("recording_id")},
    ${text("segment_id")},
    ${text("model_id")},
    ${integer("dimension", 1)},
    vector_json TEXT NOT NULL CHECK(instr(vector_json, char(0)) = 0 AND json_valid(vector_json)=1 AND json_type(vector_json)='array' AND json_array_length(vector_json)=dimension),
    confirmed INTEGER NOT NULL CHECK(confirmed IN (0,1)),
    ${integer("hlc_wall_ms")},
    ${integer("hlc_counter")},
    hlc_device_id TEXT NOT NULL CHECK(${device("hlc_device_id")}),
    ${integer("created_at_ms")},
    PRIMARY KEY(embedding_id${table === "voiceprint_embeddings" ? "" : ",person_id"})
  ) STRICT;`;
}

const guards = ["INSERT", "UPDATE"].flatMap((event) => [
  ...["voiceprint_embeddings", "voiceprint_embedding_conflicts"].map(
    (table) => `CREATE TRIGGER IF NOT EXISTS guard_${table}_${event}
    BEFORE ${event} ON ${table}
    BEGIN
      SELECT RAISE(ABORT,'stale voiceprint') WHERE EXISTS (
        SELECT 1 FROM people WHERE person_id=NEW.person_id AND
        (status='Anonymised' OR (NEW.hlc_wall_ms,NEW.hlc_counter,NEW.hlc_device_id) <= ${tombstone("")}));
      SELECT RAISE(ABORT,'invalid vector') WHERE EXISTS (
        SELECT 1 FROM json_each(NEW.vector_json)
        WHERE type NOT IN ('real','integer') OR abs(CAST(value AS REAL)) > 1.7976931348623157e308)
        OR NOT EXISTS (SELECT 1 FROM json_each(NEW.vector_json) WHERE value <> 0);
    END;`,
  ),
  `CREATE TRIGGER IF NOT EXISTS guard_alias_${event}
    BEFORE ${event} ON person_aliases
    WHEN EXISTS (SELECT 1 FROM people WHERE person_id=NEW.person_id AND status='Anonymised') OR EXISTS (SELECT 1 FROM pending_people WHERE person_id=NEW.person_id)
    BEGIN SELECT RAISE(ABORT,'person is anonymous'); END;`,
  `CREATE TRIGGER IF NOT EXISTS guard_assignment_${event}
    BEFORE ${event} ON speaker_assignments
    WHEN NEW.display_label <> '${ANONYMOUS_SPEAKER}' AND
      EXISTS (SELECT 1 FROM people WHERE person_id=NEW.person_id AND status='Anonymised') OR EXISTS (SELECT 1 FROM pending_people WHERE person_id=NEW.person_id)
    BEGIN SELECT RAISE(ABORT,'person is anonymous'); END;`,
]);

export const PEOPLE_VOICEPRINTS_SCHEMA_STATEMENTS = [
  "PRAGMA foreign_keys = ON;",
  `CREATE TABLE IF NOT EXISTS people (
    ${text("person_id")} PRIMARY KEY,
    ${text("display_name")},
    status TEXT NOT NULL CHECK(status IN ('Active','Anonymised')),
    ${integer("created_at_ms")},
    ${integer("updated_at_ms")} CHECK(updated_at_ms >= created_at_ms),
    voiceprint_tombstone_hlc_wall_ms INTEGER,
    voiceprint_tombstone_hlc_counter INTEGER,
    voiceprint_tombstone_hlc_device_id TEXT,
    voiceprint_tombstone_mode TEXT,
    CHECK(
      (status='Active' AND voiceprint_tombstone_mode IS NULL AND voiceprint_tombstone_hlc_wall_ms IS NULL
        AND voiceprint_tombstone_hlc_counter IS NULL AND voiceprint_tombstone_hlc_device_id IS NULL)
      OR
      (voiceprint_tombstone_mode IS NOT NULL AND voiceprint_tombstone_hlc_wall_ms IS NOT NULL
        AND voiceprint_tombstone_hlc_counter IS NOT NULL AND voiceprint_tombstone_hlc_device_id IS NOT NULL
        AND voiceprint_tombstone_hlc_wall_ms BETWEEN 0 AND 9007199254740991
        AND voiceprint_tombstone_hlc_counter BETWEEN 0 AND 9007199254740991
        AND ${device("voiceprint_tombstone_hlc_device_id")}
        AND ((status='Active' AND voiceprint_tombstone_mode='keep_names')
          OR (status='Anonymised' AND display_name='${ANONYMOUS_SPEAKER}' AND voiceprint_tombstone_mode='anonymise')))
    )
  ) STRICT;`,
  `CREATE TABLE IF NOT EXISTS pending_people (
    ${text("person_id")} PRIMARY KEY REFERENCES people(person_id) ON DELETE CASCADE
  ) STRICT;`,
  `CREATE TABLE IF NOT EXISTS person_aliases (
    ${text("alias_id")} PRIMARY KEY,
    ${text("person_id")} REFERENCES people(person_id) ON DELETE CASCADE,
    ${text("alias_name")},
    ${text("normalized_alias")},
    ${integer("created_at_ms")},
    UNIQUE(person_id,normalized_alias)
  ) STRICT;`,
  `CREATE TABLE IF NOT EXISTS speaker_assignments (
    ${text("recording_id")},
    track_role TEXT NOT NULL CHECK(track_role IN ('${TRACK_ROLES.join("','")}')),
    ${text("speaker_cluster_id")},
    person_id TEXT CHECK(instr(person_id, char(0)) = 0) REFERENCES people(person_id) ON DELETE SET NULL,
    ${text("display_label")},
    source TEXT NOT NULL CHECK(source IN ('suggested','confirmed','auto_labeled')),
    confidence REAL NOT NULL CHECK(confidence BETWEEN 0 AND 1),
    ${integer("assigned_at_ms")},
    PRIMARY KEY(recording_id,track_role,speaker_cluster_id)
  ) STRICT;`,
  embeddingTable("voiceprint_embeddings"),
  embeddingTable("voiceprint_embedding_conflicts"),
  "CREATE INDEX IF NOT EXISTS embeddings_by_person ON voiceprint_embeddings(person_id);",
  "CREATE INDEX IF NOT EXISTS assignments_by_person ON speaker_assignments(person_id);",
  ...guards,
  `CREATE TRIGGER IF NOT EXISTS guard_tombstone BEFORE UPDATE ON people
    WHEN (OLD.status='Anonymised' AND NEW.status <> OLD.status)
      OR (OLD.voiceprint_tombstone_mode IS NOT NULL AND
        (NEW.voiceprint_tombstone_mode IS NULL OR ${tombstone("NEW.")} < ${tombstone("OLD.")}))
    BEGIN SELECT RAISE(ABORT,'cannot reverse deletion'); END;`,
  `CREATE TRIGGER IF NOT EXISTS prune_embedding_conflicts AFTER UPDATE ON people
    WHEN NEW.voiceprint_tombstone_mode IS NOT NULL
    BEGIN
      DELETE FROM voiceprint_embedding_conflicts WHERE person_id=NEW.person_id AND
        (NEW.status='Anonymised' OR (hlc_wall_ms,hlc_counter,hlc_device_id) <= ${tombstone("NEW.")});
    END;`,
  `CREATE TRIGGER IF NOT EXISTS apply_tombstone AFTER UPDATE OF voiceprint_tombstone_mode,
    voiceprint_tombstone_hlc_wall_ms,voiceprint_tombstone_hlc_counter,voiceprint_tombstone_hlc_device_id ON people
    WHEN NEW.voiceprint_tombstone_mode IS NOT NULL
    BEGIN
      DELETE FROM voiceprint_embeddings WHERE person_id=NEW.person_id AND
        (NEW.status='Anonymised' OR (hlc_wall_ms,hlc_counter,hlc_device_id) <= ${tombstone("NEW.")});
      DELETE FROM person_aliases WHERE person_id=NEW.person_id AND NEW.status='Anonymised';
      UPDATE speaker_assignments SET display_label='${ANONYMOUS_SPEAKER}'
        WHERE person_id=NEW.person_id AND NEW.status='Anonymised';
    END;`,
] as const;
