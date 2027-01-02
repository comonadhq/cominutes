import { Database } from "bun:sqlite";
import {
  err,
  ok,
  type Result,
  type SqlAdapter,
  type SqlError,
  type SqlParam,
  type SqlRow,
} from "@cominutes/core";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toSqlError(cause: unknown): SqlError {
  return {
    kind: "sql-error",
    message: cause instanceof Error ? cause.message : String(cause),
  };
}

export function createBunSqliteAdapter(dbPath: string): SqlAdapter {
  const db = new Database(dbPath, { create: true });

  return {
    async exec(sql: string): Promise<Result<void, SqlError>> {
      try {
        db.exec(sql);
        return ok(undefined);
      } catch (cause) {
        return err(toSqlError(cause));
      }
    },

    async run(
      sql: string,
      params: readonly SqlParam[] = [],
    ): Promise<Result<{ readonly changes: number }, SqlError>> {
      try {
        const stmt = db.query(sql);
        const info = stmt.run(...params);
        return ok({ changes: info.changes });
      } catch (cause) {
        return err(toSqlError(cause));
      }
    },

    async get(
      sql: string,
      params: readonly SqlParam[] = [],
    ): Promise<Result<SqlRow | undefined, SqlError>> {
      try {
        const stmt = db.query(sql);
        const raw: unknown = stmt.get(...params);
        if (raw === null || raw === undefined) {
          return ok(undefined);
        }
        if (!isRecord(raw)) {
          return err({
            kind: "sql-error",
            message: "SQLite row was not an object",
          });
        }
        return ok(raw);
      } catch (cause) {
        return err(toSqlError(cause));
      }
    },

    async all(
      sql: string,
      params: readonly SqlParam[] = [],
    ): Promise<Result<readonly SqlRow[], SqlError>> {
      try {
        const stmt = db.query(sql);
        const rawRows: unknown = stmt.all(...params);
        if (!Array.isArray(rawRows)) {
          return err({
            kind: "sql-error",
            message: "SQLite result was not an array",
          });
        }
        const rows: SqlRow[] = [];
        for (const item of rawRows) {
          if (!isRecord(item)) {
            return err({
              kind: "sql-error",
              message: "SQLite row was not an object",
            });
          }
          rows.push(item);
        }
        return ok(rows);
      } catch (cause) {
        return err(toSqlError(cause));
      }
    },

    async transaction<A, E>(
      fn: () => Promise<Result<A, E>>,
    ): Promise<Result<A, E | SqlError>> {
      try {
        db.exec("BEGIN IMMEDIATE");
      } catch (cause) {
        return err(toSqlError(cause));
      }
      try {
        const result = await fn();
        if (result.ok) {
          db.exec("COMMIT");
          return result;
        }
        db.exec("ROLLBACK");
        return result;
      } catch (cause) {
        try {
          db.exec("ROLLBACK");
        } catch {
          return err(toSqlError(cause));
        }
        return err(toSqlError(cause));
      }
    },

    journalMode(): string {
      const row: unknown = db.query("PRAGMA journal_mode;").get();
      if (isRecord(row) && typeof row["journal_mode"] === "string") {
        return row["journal_mode"].toLowerCase();
      }
      return "unknown";
    },

    close(): void {
      db.close();
    },
  };
}
