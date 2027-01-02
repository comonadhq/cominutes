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
import { canonicalScopePath } from "./scope-path";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toSqlError(cause: unknown): SqlError {
  return {
    kind: "sql-error",
    message: cause instanceof Error ? cause.message : String(cause),
  };
}

type WriteLock = {
  held: boolean;
  readonly waiters: Array<() => void>;
};

const scopedWriteLocks = new Map<string, WriteLock>();

async function withScopedWriteLock<T>(
  scopeKey: string | undefined,
  work: () => Promise<T>,
): Promise<T> {
  if (scopeKey === undefined) {
    return work();
  }
  let lock = scopedWriteLocks.get(scopeKey);
  if (lock === undefined) {
    lock = { held: true, waiters: [] };
    scopedWriteLocks.set(scopeKey, lock);
  } else if (!lock.held) {
    lock.held = true;
  } else {
    const activeLock = lock;
    await new Promise<void>((resolve) => {
      activeLock.waiters.push(resolve);
    });
  }
  try {
    return await work();
  } finally {
    const next = lock.waiters.shift();
    if (next !== undefined) {
      next();
    } else {
      lock.held = false;
      if (scopedWriteLocks.get(scopeKey) === lock) {
        scopedWriteLocks.delete(scopeKey);
      }
    }
  }
}

export function createBunSqliteAdapter(dbPath: string): SqlAdapter {
  const db = new Database(dbPath, { create: true });
  db.exec("PRAGMA busy_timeout = 5000;");
  const scopeKey =
    dbPath === ":memory:" || dbPath === ""
      ? undefined
      : canonicalScopePath(dbPath);
  let queueTail: Promise<void> = Promise.resolve();

  function enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = queueTail.then(task, task);
    queueTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  const direct: SqlExecutor = {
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

  const adapterBase = {
    exec(sql: string): Promise<Result<void, SqlError>> {
      return withScopedWriteLock(scopeKey, () =>
        enqueue(() => direct.exec(sql)),
      );
    },

    run(
      sql: string,
      params: readonly SqlParam[] = [],
    ): Promise<Result<{ readonly changes: number }, SqlError>> {
      return withScopedWriteLock(scopeKey, () =>
        enqueue(() => direct.run(sql, params)),
      );
    },

    get(
      sql: string,
      params: readonly SqlParam[] = [],
    ): Promise<Result<SqlRow | undefined, SqlError>> {
      return enqueue(() => direct.get(sql, params));
    },

    all(
      sql: string,
      params: readonly SqlParam[] = [],
    ): Promise<Result<readonly SqlRow[], SqlError>> {
      return enqueue(() => direct.all(sql, params));
    },

    transaction<A, E>(
      fn: (tx: SqlExecutor) => Promise<Result<A, E>>,
    ): Promise<Result<A, E | SqlError>> {
      return withScopedWriteLock(scopeKey, () =>
        enqueue(async () => {
          try {
            db.exec("BEGIN IMMEDIATE");
          } catch (cause) {
            return err(toSqlError(cause));
          }
          let active = true;
          const inactiveError: SqlError = {
            kind: "sql-error",
            message: "Transaction executor is no longer active",
          };
          const tx: SqlExecutor = {
            exec(sql) {
              return active
                ? direct.exec(sql)
                : Promise.resolve(err(inactiveError));
            },
            run(sql, params) {
              return active
                ? direct.run(sql, params)
                : Promise.resolve(err(inactiveError));
            },
            get(sql, params) {
              return active
                ? direct.get(sql, params)
                : Promise.resolve(err(inactiveError));
            },
            all(sql, params) {
              return active
                ? direct.all(sql, params)
                : Promise.resolve(err(inactiveError));
            },
          };
          try {
            const result = await fn(tx);
            active = false;
            if (result.ok) {
              db.exec("COMMIT");
              return result;
            }
            db.exec("ROLLBACK");
            return result;
          } catch (cause) {
            active = false;
            try {
              db.exec("ROLLBACK");
            } catch {
              return err(toSqlError(cause));
            }
            return err(toSqlError(cause));
          }
        }),
      );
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

  return scopeKey === undefined
    ? adapterBase
    : { ...adapterBase, lockScopeKey: scopeKey };
}
