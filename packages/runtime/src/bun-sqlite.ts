import { AsyncLocalStorage } from "node:async_hooks";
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

const DEFAULT_BUSY_TIMEOUT_MS = 5000;

const WAIT_FOR_CYCLE_ERROR: SqlError = {
  kind: "sql-error",
  message:
    "database is locked: handle has queued writes waiting on active transaction",
};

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

type ActiveTxScope = {
  readonly fileKey: string | undefined;
  readonly adapter: object;
  active: boolean;
};

const scopedWriteLocks = new Map<string, WriteLock>();
const activeFileTxScopes = new AsyncLocalStorage<readonly ActiveTxScope[]>();

function appendActiveTxScope(scope: ActiveTxScope): readonly ActiveTxScope[] {
  const current = activeFileTxScopes.getStore();
  if (current === undefined) {
    return [scope];
  }
  const activeOnly = current.filter((entry) => entry.active);
  activeOnly.push(scope);
  return activeOnly;
}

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
  db.exec(`PRAGMA busy_timeout = ${DEFAULT_BUSY_TIMEOUT_MS};`);
  const isMemory = dbPath === ":memory:" || dbPath === "";
  const adapterToken = {};
  const queuedFileWrites = new Map<string, number>();
  let queueTail: Promise<void> = Promise.resolve();

  function resolveFileKey(): string | undefined {
    return isMemory ? undefined : canonicalScopePath(dbPath);
  }

  function isNestedOnFile(fileKey: string | undefined): boolean {
    if (fileKey === undefined) {
      return false;
    }
    const scopes = activeFileTxScopes.getStore();
    if (scopes === undefined) {
      return false;
    }
    for (const scope of scopes) {
      if (scope.active && scope.fileKey === fileKey) {
        return true;
      }
    }
    return false;
  }

  function hasWaitForCycle(fileKey: string | undefined): boolean {
    const scopes = activeFileTxScopes.getStore();
    if (scopes === undefined) {
      return false;
    }
    for (const scope of scopes) {
      if (!scope.active) {
        continue;
      }
      if (scope.adapter === adapterToken) {
        return true;
      }
      if (
        fileKey !== undefined &&
        scope.fileKey === fileKey &&
        (queuedFileWrites.get(fileKey) ?? 0) > 0
      ) {
        return true;
      }
    }
    return false;
  }

  function enqueueAdapter<T>(task: () => Promise<T>): Promise<T> {
    const run = queueTail.then(task, task);
    queueTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  function enqueueTrackedWrite<T>(
    fileKey: string | undefined,
    task: () => Promise<T>,
  ): Promise<T> {
    let decremented = false;
    const decrement = (): void => {
      if (decremented || fileKey === undefined) {
        return;
      }
      decremented = true;
      const remaining = (queuedFileWrites.get(fileKey) ?? 1) - 1;
      if (remaining <= 0) {
        queuedFileWrites.delete(fileKey);
      } else {
        queuedFileWrites.set(fileKey, remaining);
      }
    };
    if (fileKey !== undefined) {
      queuedFileWrites.set(fileKey, (queuedFileWrites.get(fileKey) ?? 0) + 1);
    }
    return enqueueAdapter(async () => {
      try {
        return await withScopedWriteLock(fileKey, async () => {
          try {
            return await task();
          } finally {
            decrement();
          }
        });
      } finally {
        decrement();
      }
    });
  }

  function execSync(sql: string): Result<void, SqlError> {
    try {
      db.exec(sql);
      return ok(undefined);
    } catch (cause) {
      return err(toSqlError(cause));
    }
  }

  function runSync(
    sql: string,
    params: readonly SqlParam[] = [],
  ): Result<{ readonly changes: number }, SqlError> {
    try {
      const stmt = db.query(sql);
      const info = stmt.run(...params);
      return ok({ changes: info.changes });
    } catch (cause) {
      return err(toSqlError(cause));
    }
  }

  function readBusyTimeoutMs(): number {
    try {
      const row: unknown = db.query("PRAGMA busy_timeout;").get();
      if (isRecord(row)) {
        const value = row["timeout"] ?? row["busy_timeout"];
        if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
          return Math.trunc(value);
        }
      }
    } catch (cause) {
      void cause;
    }
    return DEFAULT_BUSY_TIMEOUT_MS;
  }

  function runWithZeroBusyTimeout<T>(work: () => T): T {
    const previousTimeoutMs = readBusyTimeoutMs();
    if (previousTimeoutMs === 0) {
      return work();
    }
    try {
      db.exec("PRAGMA busy_timeout = 0;");
    } catch (cause) {
      void cause;
    }
    try {
      return work();
    } finally {
      if (readBusyTimeoutMs() === 0) {
        try {
          db.exec(`PRAGMA busy_timeout = ${previousTimeoutMs};`);
        } catch (cause) {
          void cause;
        }
      }
    }
  }

  const direct: SqlExecutor = {
    async exec(sql: string): Promise<Result<void, SqlError>> {
      return execSync(sql);
    },

    async run(
      sql: string,
      params: readonly SqlParam[] = [],
    ): Promise<Result<{ readonly changes: number }, SqlError>> {
      return runSync(sql, params);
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

  async function runTransactionBody<A, E>(
    fileKey: string | undefined,
    fn: (tx: SqlExecutor) => Promise<Result<A, E>>,
    immediateBusyFail: boolean,
  ): Promise<Result<A, E | SqlError>> {
    const beginRes = immediateBusyFail
      ? runWithZeroBusyTimeout(() => execSync("BEGIN IMMEDIATE"))
      : execSync("BEGIN IMMEDIATE");
    if (!beginRes.ok) {
      return beginRes;
    }
    const txScope: ActiveTxScope = {
      fileKey,
      adapter: adapterToken,
      active: true,
    };
    let active = true;
    const inactiveError: SqlError = {
      kind: "sql-error",
      message: "Transaction executor is no longer active",
    };
    const tx: SqlExecutor = {
      exec(sql) {
        return active ? direct.exec(sql) : Promise.resolve(err(inactiveError));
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
      const result = await activeFileTxScopes.run(
        appendActiveTxScope(txScope),
        () => fn(tx),
      );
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
    } finally {
      txScope.active = false;
    }
  }

  const adapterBase = {
    exec(sql: string): Promise<Result<void, SqlError>> {
      const fileKey = resolveFileKey();
      if (hasWaitForCycle(fileKey)) {
        return Promise.resolve(err(WAIT_FOR_CYCLE_ERROR));
      }
      if (isNestedOnFile(fileKey)) {
        return enqueueAdapter(() =>
          Promise.resolve(runWithZeroBusyTimeout(() => execSync(sql))),
        );
      }
      return enqueueTrackedWrite(fileKey, () => direct.exec(sql));
    },

    run(
      sql: string,
      params: readonly SqlParam[] = [],
    ): Promise<Result<{ readonly changes: number }, SqlError>> {
      const fileKey = resolveFileKey();
      if (hasWaitForCycle(fileKey)) {
        return Promise.resolve(err(WAIT_FOR_CYCLE_ERROR));
      }
      if (isNestedOnFile(fileKey)) {
        return enqueueAdapter(() =>
          Promise.resolve(runWithZeroBusyTimeout(() => runSync(sql, params))),
        );
      }
      return enqueueTrackedWrite(fileKey, () => direct.run(sql, params));
    },

    get(
      sql: string,
      params: readonly SqlParam[] = [],
    ): Promise<Result<SqlRow | undefined, SqlError>> {
      const fileKey = resolveFileKey();
      if (hasWaitForCycle(fileKey)) {
        return Promise.resolve(err(WAIT_FOR_CYCLE_ERROR));
      }
      return enqueueAdapter(() => direct.get(sql, params));
    },

    all(
      sql: string,
      params: readonly SqlParam[] = [],
    ): Promise<Result<readonly SqlRow[], SqlError>> {
      const fileKey = resolveFileKey();
      if (hasWaitForCycle(fileKey)) {
        return Promise.resolve(err(WAIT_FOR_CYCLE_ERROR));
      }
      return enqueueAdapter(() => direct.all(sql, params));
    },

    transaction<A, E>(
      fn: (tx: SqlExecutor) => Promise<Result<A, E>>,
    ): Promise<Result<A, E | SqlError>> {
      const fileKey = resolveFileKey();
      if (hasWaitForCycle(fileKey)) {
        return Promise.resolve(err(WAIT_FOR_CYCLE_ERROR));
      }
      if (isNestedOnFile(fileKey)) {
        return enqueueAdapter(() => runTransactionBody(fileKey, fn, true));
      }
      return enqueueTrackedWrite(fileKey, () =>
        runTransactionBody(fileKey, fn, false),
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

  if (isMemory) {
    return adapterBase;
  }

  return {
    ...adapterBase,
    get lockScopeKey(): string {
      return canonicalScopePath(dbPath);
    },
  };
}
