import { MAX_MOMENT_TEXT_CODE_POINTS } from "./types";

const whitespace =
  "char(9,10,11,12,13,32,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279)";

const textFields = {
  moment_id: "NOT NULL",
  recording_id: "NOT NULL",
  caption: "",
  source_label: "",
  note_text: "",
  label: "",
  action_text: "",
  assignee_hint: "",
};

function validText(name: string) {
  return `instr(${name},char(0))=0 AND length(${name}) BETWEEN 1 AND ${MAX_MOMENT_TEXT_CODE_POINTS} AND ${name}=trim(${name},${whitespace})`;
}
function textColumn(name: keyof typeof textFields) {
  return `${name} TEXT ${textFields[name]} CHECK(${validText(name)})`;
}
const invalidText = Object.keys(textFields)
  .map((name) => `NOT (${validText("NEW." + name)})`)
  .join(" OR ");
const textTriggers = ["recording_moments", "session_moments"].flatMap((table) =>
  ["INSERT", "UPDATE"].map((operation) => {
    const trigger = `check_${table}_text_${operation.toLowerCase()}`;
    return `DROP TRIGGER IF EXISTS ${trigger};
      CREATE TRIGGER ${trigger} BEFORE ${operation} ON ${table}
      WHEN ${invalidText} BEGIN SELECT RAISE(ABORT,'CHECK failed: invalid moment text'); END;`;
  }),
);
const columns = `
 ${textColumn("moment_id")} PRIMARY KEY,
 ${textColumn("recording_id")},
 offset_ms INTEGER NOT NULL CHECK(offset_ms>=0),
 created_at_ms INTEGER NOT NULL CHECK(created_at_ms>=0),
 kind TEXT NOT NULL CHECK(kind IN ('screenshot','annotated_screenshot','quick_note','bookmark','action_marker')),
 image_blob_id TEXT CHECK(length(image_blob_id)=64 AND instr(image_blob_id,char(0))=0 AND image_blob_id NOT GLOB '*[^0-9a-f]*'),
 image_width INTEGER CHECK(image_width>0),
 image_height INTEGER CHECK(image_height>0),
 ${textColumn("caption")},
 ${textColumn("source_label")},
 annotation_strokes_json TEXT CHECK(annotation_strokes_json IS NULL OR
  (instr(annotation_strokes_json,char(0))=0 AND json_valid(annotation_strokes_json) AND json_type(annotation_strokes_json)='array' AND json_array_length(annotation_strokes_json)>0)),
 ${textColumn("note_text")},
 category TEXT CHECK(category IN ('decision','action','question','important')),
 ${textColumn("label")},
 ${textColumn("action_text")},
 ${textColumn("assignee_hint")},
 CHECK((kind IN ('screenshot','annotated_screenshot'))=(image_blob_id IS NOT NULL)),
 CHECK((image_blob_id IS NOT NULL)=(image_width IS NOT NULL) AND (image_blob_id IS NOT NULL)=(image_height IS NOT NULL)),
 CHECK(image_blob_id IS NOT NULL OR (caption IS NULL AND source_label IS NULL)),
 CHECK((kind='annotated_screenshot')=(annotation_strokes_json IS NOT NULL)),
 CHECK((kind='quick_note')=(note_text IS NOT NULL)),
 CHECK((kind='bookmark')=(category IS NOT NULL) AND (kind='bookmark')=(label IS NOT NULL)),
 CHECK((kind='action_marker')=(action_text IS NOT NULL)),
 CHECK(kind='action_marker' OR assignee_hint IS NULL)`;

export const RECORDING_MOMENTS_SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS moment_pin_owners (
    owner_token TEXT PRIMARY KEY, socket_path TEXT NOT NULL
  ) STRICT`,
  `CREATE TABLE IF NOT EXISTS moment_image_pins (
    image_blob_id TEXT NOT NULL, pin_id TEXT PRIMARY KEY, owner_token TEXT NOT NULL, created_at_ms INTEGER NOT NULL
  ) STRICT`,
  "CREATE INDEX IF NOT EXISTS idx_moment_image_pins_blob ON moment_image_pins(image_blob_id)",
  `CREATE TABLE IF NOT EXISTS recording_moments (${columns},
 FOREIGN KEY(recording_id) REFERENCES recordings(recording_id) ON DELETE CASCADE) STRICT`,
  "CREATE INDEX IF NOT EXISTS idx_recording_moments_time ON recording_moments(recording_id,offset_ms,created_at_ms)",
  `CREATE TABLE IF NOT EXISTS session_moments (${columns}, CHECK(recording_id LIKE 'capture:%')) STRICT`,
  `SAVEPOINT upgrade_moment_text;
   ${textTriggers.join("\n")}
   RELEASE upgrade_moment_text;`,
  `CREATE TRIGGER IF NOT EXISTS attach_session_moments AFTER INSERT ON recordings BEGIN
  INSERT INTO recording_moments SELECT * FROM session_moments WHERE recording_id=NEW.recording_id ORDER BY offset_ms,created_at_ms,moment_id;
  DELETE FROM session_moments WHERE recording_id=NEW.recording_id;
 END`,
];
