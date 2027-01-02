import { expect, test } from "bun:test";
import { Schema } from "effect";
import { Database } from "bun:sqlite";
import {
  AnnotationStrokeSchema,
  RecordingMomentSchema,
  RECORDING_MOMENTS_SCHEMA_STATEMENTS,
  interleaveTranscriptAndMoments,
  formatMomentsForMinutesContext,
  type RecordingMoment,
} from "../src";

const base = {
  recordingId: "capture:test",
  momentId: "m",
  offsetMs: 1000,
  createdAtMs: 2000,
};
const stroke = {
  strokeId: "s",
  tool: "arrow",
  strokeWidth: 4,
  colorHex: "#EF4444",
  opacity: 1,
  points: [
    { x: 0, y: 1 },
    { x: 0.25, y: 0.75 },
  ],
};
test("annotations require finite normalized points and a nonempty drawing", () => {
  const valid = Schema.is(AnnotationStrokeSchema);
  expect(valid(stroke)).toBe(true);
  for (const patch of [
    { points: [] },
    ...[-1, 1.01, NaN, Infinity].map((x) => ({ points: [{ x, y: 0 }] })),
    { strokeWidth: 0 },
    { opacity: 2 },
    { colorHex: "red" },
    { tool: "text" },
    { tool: "unknown" },
  ])
    expect(valid({ ...stroke, ...patch })).toBe(false);
  const shot = {
    ...base,
    kind: "annotated_screenshot",
    imageBlobId: "a".repeat(64),
    imageWidth: 1,
    imageHeight: 2,
  };
  expect(Schema.is(RecordingMomentSchema)({ ...shot, strokes: [stroke] })).toBe(
    true,
  );
  expect(Schema.is(RecordingMomentSchema)({ ...shot, strokes: [] })).toBe(
    false,
  );
  for (const noteText of ["", "  ", "abc\0def", " padded "])
    expect(
      Schema.is(RecordingMomentSchema)({
        ...base,
        kind: "quick_note",
        noteText,
      }),
    ).toBe(false);
});

test("moment text allows 8192 Unicode code points across planes", () => {
  const valid = (noteText: string) =>
    Schema.is(RecordingMomentSchema)({ ...base, kind: "quick_note", noteText });
  for (const text of [
    "x".repeat(8192),
    "😀".repeat(4097) + "x".repeat(4095),
    "😀".repeat(8192),
  ]) {
    expect(valid(text)).toBe(true);
    expect(valid(text + "x")).toBe(false);
    expect(valid(text + "😀")).toBe(false);
  }
});

test("moment rows couple kind to columns and cascade with the recording", () => {
  const db = new Database(":memory:");
  db.exec(
    "PRAGMA foreign_keys=ON; CREATE TABLE recordings(recording_id TEXT PRIMARY KEY); INSERT INTO recordings VALUES ('r')",
  );
  for (const sql of RECORDING_MOMENTS_SCHEMA_STATEMENTS) db.exec(sql);
  const insert = db.query(
    "INSERT INTO recording_moments(moment_id,recording_id,offset_ms,created_at_ms,kind,note_text) VALUES ('n','r',0,1,'quick_note',?)",
  );
  for (const note of [null, " ", "a\0b"])
    expect(() => insert.run(note)).toThrow();
  insert.run("hello");
  for (const update of [
    "offset_ms=-1",
    "kind='bookmark'",
    "label='extra'",
    "kind='unknown'",
    "moment_id='x'||char(0)",
    "recording_id='absent'",
  ])
    expect(() => db.exec("UPDATE recording_moments SET " + update)).toThrow();
  const shot = db.query(
    "INSERT INTO recording_moments(moment_id,recording_id,offset_ms,created_at_ms,kind,image_blob_id,image_width,image_height,annotation_strokes_json) VALUES ('s','r',1,2,'annotated_screenshot',?,10,10,?)",
  );
  for (const json of [null, "[]", "{}", "oops"])
    expect(() => shot.run("a".repeat(64), json)).toThrow();
  for (const id of ["f", "A".repeat(64), "g".repeat(64)])
    expect(() => shot.run(id, JSON.stringify([stroke]))).toThrow();
  shot.run("a".repeat(64), JSON.stringify([stroke]));
  expect(db.query("SELECT count(*) FROM recording_moments").values()).toEqual([
    [2],
  ]);
  db.exec("DELETE FROM recordings");
  expect(db.query("SELECT count(*) FROM recording_moments").values()).toEqual([
    [0],
  ]);
  db.close();
});

test("segment ties precede pins by creation time and ID, independent of input order", () => {
  const moments: RecordingMoment[] = [
    {
      ...base,
      momentId: "z",
      kind: "action_marker",
      actionText: "Ship",
      assigneeHint: "Team",
    },
    {
      ...base,
      momentId: "b",
      kind: "bookmark",
      category: "decision",
      label: "Approved",
    },
    {
      ...base,
      momentId: "x",
      createdAtMs: 1,
      kind: "quick_note",
      noteText: "Review",
    },
    {
      ...base,
      momentId: "a",
      kind: "screenshot",
      offsetMs: 65000,
      imageBlobId: "a".repeat(64),
      imageWidth: 1,
      imageHeight: 2,
      caption: "Graph",
    },
  ];
  const lines = [
    { segmentId: "later", startMs: 2000 },
    { segmentId: "early", startMs: 1000 },
  ];
  for (const pins of [moments, moments.toReversed()]) {
    expect(
      interleaveTranscriptAndMoments(lines, pins).map((item) =>
        item.kind === "segment" ? item.segment.segmentId : item.moment.momentId,
      ),
    ).toEqual(["early", "x", "b", "z", "later", "a"]);
    expect(formatMomentsForMinutesContext(pins)).toBe(
      "[00:01] Review\n[00:01] Decision: Approved\n[00:01] Action: Ship (Team)\n[01:05] Screenshot: Graph",
    );
  }
  expect(formatMomentsForMinutesContext([])).toBe("");
});
test("failure to attach any pin rolls back the whole seal and leaves both pins available for recovery", () => {
  const db = new Database(":memory:");
  db.exec(
    "PRAGMA foreign_keys=ON; CREATE TABLE recordings(recording_id TEXT PRIMARY KEY)",
  );
  for (const statement of RECORDING_MOMENTS_SCHEMA_STATEMENTS)
    db.exec(statement);
  db.exec(`INSERT INTO session_moments(moment_id,recording_id,kind,offset_ms,created_at_ms,note_text)
 VALUES ('one','capture:s','quick_note',0,0,'First'),('two','capture:s','quick_note',1,1,'Second');
 CREATE TRIGGER force_failure BEFORE INSERT ON recording_moments WHEN NEW.moment_id='two' BEGIN SELECT RAISE(ABORT,'full'); END`);
  const seal = () => db.exec("INSERT INTO recordings VALUES ('capture:s')");
  expect(seal).toThrow();
  const counts = () =>
    db
      .query(
        "SELECT (SELECT count(*) FROM recordings),(SELECT count(*) FROM recording_moments),(SELECT count(*) FROM session_moments)",
      )
      .values();
  expect(counts()).toEqual([[0, 0, 2]]);
  db.exec("DROP TRIGGER force_failure");
  seal();
  expect(counts()).toEqual([[1, 2, 0]]);
  db.close();
});

function originalMomentSchema() {
  function textColumn(name: string, required = false): string {
    return `${name} TEXT ${required ? "NOT NULL" : ""} CHECK(instr(${name},char(0))=0 AND length(trim(${name},char(9,10,11,12,13,32,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279))) BETWEEN 1 AND 8192)`;
  }
  const columns = `
 ${textColumn("moment_id", true)} PRIMARY KEY,
 ${textColumn("recording_id", true)},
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

  return [
    `CREATE TABLE IF NOT EXISTS recording_moments (${columns},
 FOREIGN KEY(recording_id) REFERENCES recordings(recording_id) ON DELETE CASCADE) STRICT`,
    "CREATE INDEX IF NOT EXISTS idx_recording_moments_time ON recording_moments(recording_id,offset_ms,created_at_ms)",
    `CREATE TABLE IF NOT EXISTS session_moments (${columns}, CHECK(recording_id LIKE 'capture:%')) STRICT`,
    `CREATE TRIGGER IF NOT EXISTS attach_session_moments AFTER INSERT ON recordings BEGIN
  INSERT INTO recording_moments SELECT * FROM session_moments WHERE recording_id=NEW.recording_id ORDER BY offset_ms,created_at_ms,moment_id;
  DELETE FROM session_moments WHERE recording_id=NEW.recording_id;
 END`,
  ];
}

test.each(
  ["session_moments", "recording_moments"].flatMap((table) =>
    ["\u2003Valid note", "Valid note\u00a0"].map(
      (text) => [table, text] satisfies [string, string],
    ),
  ),
)(
  "reopening a legacy vault protects %s against padded text %j",
  (table, padded) => {
    const db = new Database(":memory:");
    try {
      db.exec(
        "PRAGMA foreign_keys=ON; CREATE TABLE recordings(recording_id TEXT PRIMARY KEY); INSERT INTO recordings VALUES ('capture:test')",
      );
      for (const statement of originalMomentSchema()) db.exec(statement);
      const insert =
        db.query(`INSERT INTO ${table}(moment_id,recording_id,offset_ms,created_at_ms,kind,note_text)
        VALUES (?, 'capture:test', 0, 1, 'quick_note', ?)`);
      expect(insert.run("existing", "Valid note").changes).toBe(1);
      expect(insert.run("legacy", padded).changes).toBe(1);
      db.exec(`DELETE FROM ${table} WHERE moment_id='legacy'`);
      for (let open = 0; open < 2; open++)
        for (const statement of RECORDING_MOMENTS_SCHEMA_STATEMENTS)
          db.exec(statement);
      const update = db.query(
        `UPDATE ${table} SET note_text=? WHERE moment_id='existing'`,
      );
      for (const text of [padded, "A\0B", "x".repeat(8193)]) {
        expect(() => insert.run("new", text)).toThrow(/CHECK/);
        expect(() => update.run(text)).toThrow(/CHECK/);
      }
      expect(
        db.query(`SELECT moment_id,note_text FROM ${table}`).values(),
      ).toEqual([["existing", "Valid note"]]);
      expect(update.run("Revised").changes).toBe(1);
      expect(insert.run("new", "New note").changes).toBe(1);
    } finally {
      db.close();
    }
  },
);

test("SQLite rejects all ECMAScript whitespace in live and sealed moment text", () => {
  const db = new Database(":memory:");
  try {
    db.exec(
      "PRAGMA foreign_keys=ON; CREATE TABLE recordings(recording_id TEXT PRIMARY KEY); INSERT INTO recordings VALUES ('capture:test')",
    );
    for (const sql of RECORDING_MOMENTS_SCHEMA_STATEMENTS) db.exec(sql);
    for (const table of ["recording_moments", "session_moments"]) {
      const insert = db.query(
        `INSERT INTO ${table}(moment_id,recording_id,offset_ms,created_at_ms,kind,note_text) VALUES ('n','capture:test',0,1,'quick_note',?)`,
      );
      for (const blank of "\u2003\t\n\u00a0\u3000\ufeff\v\f\r \u1680\u2000\u2001\u2002\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f") {
        expect(() => insert.run(blank)).toThrow(/CHECK/);
        expect(() => insert.run(blank + "Valid note")).toThrow(/CHECK/);
        expect(() => insert.run("Valid note" + blank)).toThrow(/CHECK/);
      }
      expect(() =>
        db
          .query(
            `INSERT INTO ${table}(moment_id,recording_id,offset_ms,created_at_ms,kind,category,label) VALUES ('b','capture:test',0,1,'bookmark','important',?)`,
          )
          .run("\u00a0Label"),
      ).toThrow(/CHECK/);
      expect(insert.run("Valid note").changes).toBe(1);
      for (const [kind, fields] of [
        ["bookmark", "category='important',label=?"],
        ["action_marker", "action_text=?"],
        ["action_marker", "action_text='Task',assignee_hint=?"],
        [
          "screenshot",
          "image_blob_id=lower(hex(zeroblob(32))),image_width=1,image_height=1,caption=?",
        ],
      ])
        expect(() =>
          db
            .query(
              `UPDATE ${table} SET kind='${kind}',note_text=NULL,${fields}`,
            )
            .run("\u2003"),
        ).toThrow(/CHECK/);
    }
  } finally {
    db.close();
  }
});

test("timeline snapshots isolate segments, moments and nested stroke points", () => {
  const line = { segmentId: "s", startMs: 0, words: [{ text: "Original" }] };
  const point = { x: 0.5, y: 0.75 };
  const drawing = {
    ...stroke,
    tool: "arrow",
    points: [point],
  } satisfies import("../src").AnnotationStroke;
  const moment = {
    ...base,
    kind: "annotated_screenshot",
    imageBlobId: "a".repeat(64),
    imageWidth: 1,
    imageHeight: 1,
    strokes: [drawing],
  } satisfies RecordingMoment;
  const items = interleaveTranscriptAndMoments([line], [moment]);
  const original = structuredClone(items);
  line.startMs = 3000;
  line.words.splice(0, 1, { text: "Changed" });
  moment.offsetMs = 4000;
  point.x = 1;
  drawing.points.push({ x: 0, y: 0 });
  moment.strokes.push(drawing);
  expect(items).toEqual(original);
});
