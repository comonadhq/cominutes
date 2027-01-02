import { Database } from "bun:sqlite";
import {
  err,
  ok,
  type Result,
  type SqlAdapter,
  type SqlError,
  type SqlExecutor,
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
  let tail: Promise<void> = Promise.resolve();

  function serialize<T>(work: () => Promise<T>): Promise<T> {
    const run = tail.then(work, work);
    tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  const rawExecutor: SqlExecutor = {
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
  };

  return {
    exec(sql: string): Promise<Result<void, SqlError>> {
      return serialize(() => rawExecutor.exec(sql));
    },

    run(
      sql: string,
      params?: readonly SqlParam[],
    ): Promise<Result<{ readonly changes: number }, SqlError>> {
      return serialize(() => rawExecutor.run(sql, params));
    },

    get(
      sql: string,
      params?: readonly SqlParam[],
    ): Promise<Result<SqlRow | undefined, SqlError>> {
      return serialize(() => rawExecutor.get(sql, params));
    },

    all(
      sql: string,
      params?: readonly SqlParam[],
    ): Promise<Result<readonly SqlRow[], SqlError>> {
      return serialize(() => rawExecutor.all(sql, params));
    },

    transaction<A, E>(
      fn: (tx: SqlExecutor) => Promise<Result<A, E>>,
    ): Promise<Result<A, E | SqlError>> {
      return serialize(async () => {
        try {
          db.exec("BEGIN IMMEDIATE");
        } catch (cause) {
          return err(toSqlError(cause));
        }
        try {
          const result = await fn(rawExecutor);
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
      });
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
