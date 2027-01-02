import { turns, type Posting } from "./src/meeting.ts";

interface IndexDatabase {
  exec(sql: string): unknown;
  prepare(sql: string): {
    run(start: number, text: string): unknown;
    all(): readonly unknown[];
  };
}
export function buildIndex(db: IndexDatabase): Posting[] {
  db.exec(
    "CREATE VIRTUAL TABLE turns USING fts5(body); CREATE VIRTUAL TABLE terms USING fts5vocab(turns,instance);",
  );
  const insert = db.prepare("INSERT INTO turns(rowid,body) VALUES(?,?)");
  for (const line of turns) insert.run(line.start, line.text);
  return db
    .prepare("SELECT DISTINCT term,doc FROM terms")
    .all()
    .map((row) => {
      if (
        typeof row === "object" &&
        row !== null &&
        "term" in row &&
        typeof row.term === "string" &&
        "doc" in row &&
        typeof row.doc === "number"
      )
        return { term: row.term, start: row.doc };
      throw new Error("Unexpected FTS5 posting");
    });
}
