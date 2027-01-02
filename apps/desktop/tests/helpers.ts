import { mkdir } from "node:fs/promises";
import { Database } from "bun:sqlite";
import {
  createBlobStore,
  createVaultRepository,
  err,
  ok,
  type BlobStore,
  type Result,
  type SqlAdapter,
  type SqlError,
  type SqlExecutor,
  type SqlParam,
  type SqlRow,
  type VaultRepository,
} from "@cominutes/core";
import { canonicalScopePath } from "../src/scope-path";
import {
  createDesktopBlobFsAdapter,
  createNodeSha256Adapter,
} from "../src/storage";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toSqlError(cause: unknown): SqlError {
  return {
    kind: "sql-error",
    message: cause instanceof Error ? cause.message : String(cause),
  };
}

export function createTestSqliteAdapter(dbPath: string): SqlAdapter {
  const db = new Database(dbPath, { create: true });
  db.exec("PRAGMA busy_timeout = 5000;");
  let queueTail: Promise<void> = Promise.resolve();

  function enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = queueTail.then(task, task);
    queueTail = run.then(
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
        const info = db.query(sql).run(...params);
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
        const raw: unknown = db.query(sql).get(...params);
        if (raw === null || raw === undefined) return ok(undefined);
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
        const rawRows: unknown = db.query(sql).all(...params);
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
      return enqueue(() => rawExecutor.exec(sql));
    },
    run(
      sql: string,
      params?: readonly SqlParam[],
    ): Promise<Result<{ readonly changes: number }, SqlError>> {
      return enqueue(() => rawExecutor.run(sql, params));
    },
    get(
      sql: string,
      params?: readonly SqlParam[],
    ): Promise<Result<SqlRow | undefined, SqlError>> {
      return enqueue(() => rawExecutor.get(sql, params));
    },
    all(
      sql: string,
      params?: readonly SqlParam[],
    ): Promise<Result<readonly SqlRow[], SqlError>> {
      return enqueue(() => rawExecutor.all(sql, params));
    },
    transaction<A, E>(
      fn: (tx: SqlExecutor) => Promise<Result<A, E>>,
    ): Promise<Result<A, E | SqlError>> {
      return enqueue(async () => {
        try {
          db.exec("BEGIN IMMEDIATE");
        } catch (cause) {
          return err(toSqlError(cause));
        }
        let active = true;
        const expiredError: SqlError = {
          kind: "sql-error",
          message: "Transaction-scoped SQLite executor has expired",
        };
        const tx: SqlExecutor = {
          exec(sql) {
            return active
              ? rawExecutor.exec(sql)
              : Promise.resolve(err(expiredError));
          },
          run(sql, params) {
            return active
              ? rawExecutor.run(sql, params)
              : Promise.resolve(err(expiredError));
          },
          get(sql, params) {
            return active
              ? rawExecutor.get(sql, params)
              : Promise.resolve(err(expiredError));
          },
          all(sql, params) {
            return active
              ? rawExecutor.all(sql, params)
              : Promise.resolve(err(expiredError));
          },
        };
        try {
          const res = await fn(tx);
          active = false;
          if (res.ok) {
            db.exec("COMMIT");
            return res;
          }
          db.exec("ROLLBACK");
          return res;
        } catch (cause) {
          active = false;
          try {
            db.exec("ROLLBACK");
          } catch {
            return err(toSqlError(cause));
          }
          return err(toSqlError(cause));
        } finally {
          active = false;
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

  if (dbPath === ":memory:" || dbPath === "") {
    return adapterBase;
  }

  return {
    ...adapterBase,
    get lockScopeKey(): string {
      return canonicalScopePath(dbPath);
    },
  };
}

export async function createTestVaultFixture(rootDir: string): Promise<{
  readonly blobStore: BlobStore;
  readonly vault: VaultRepository;
  readonly sql: SqlAdapter;
  readonly close: () => void;
}> {
  await mkdir(rootDir, { recursive: true });
  let tempCounter = 0;
  const blobStore = createBlobStore({
    fs: createDesktopBlobFsAdapter(rootDir),
    hash: createNodeSha256Adapter(),
    nextTempName: () => `blob-tmp-${++tempCounter}`,
  });
  const sql = createTestSqliteAdapter(`${rootDir}/vault.sqlite`);
  const vault = createVaultRepository(sql, {
    hash: createNodeSha256Adapter(),
  });
  const init = await vault.initialize();
  if (!init.ok) {
    throw new Error(`Failed to initialize test vault: ${init.error.kind}`);
  }
  return {
    blobStore,
    vault,
    sql,
    close: () => sql.close(),
  };
}
