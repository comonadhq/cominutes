import { AsyncLocalStorage } from "node:async_hooks";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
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
import { canonicalScopePath } from "../scope-path";

const DEFAULT_BUSY_TIMEOUT_MS = 5000;

const WAIT_FOR_CYCLE_ERROR: SqlError = {
  kind: "sql-error",
  message:
    "database is locked: handle has queued writes waiting on active transaction",
};

const RECIPROCAL_DEADLOCK_ERROR: SqlError = {
  kind: "sql-error",
  message: "database is locked: reciprocal cross-handle deadlock detected",
};

const CLOSED_ERROR: SqlError = {
  kind: "sql-error",
  message: "SQLite connection is closed",
};

const EXPIRED_TX_ERROR: SqlError = {
  kind: "sql-error",
  message: "Transaction-scoped SQLite executor has expired",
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

function toNodeParams(params: readonly SqlParam[]): readonly SQLInputValue[] {
  return params;
}

function cloneRow(raw: Record<string, unknown>): SqlRow {
  const copy: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    copy[key] = typeof value === "bigint" ? Number(value) : value;
  }
  return copy;
}

type WriteLock = {
  readonly lockToken: symbol;
  held: boolean;
  holder: symbol | undefined;
  readonly waiters: Array<() => void>;
};

type ActiveTxScope = {
  readonly fileKey: string | undefined;
  readonly adapter: symbol;
  active: boolean;
  readonly waitCleanups: Set<() => void>;
};

const scopedWriteLocks = new Map<string, WriteLock>();
const activeFileTxScopes = new AsyncLocalStorage<readonly ActiveTxScope[]>();
const waitingEdgeCounts = new Map<symbol, Map<symbol, number>>();

function addWaitEdge(source: symbol, target: symbol): void {
  let targets = waitingEdgeCounts.get(source);
  if (targets === undefined) {
    targets = new Map<symbol, number>();
    waitingEdgeCounts.set(source, targets);
  }
  targets.set(target, (targets.get(target) ?? 0) + 1);
}

function removeWaitEdge(source: symbol, target: symbol): void {
  const targets = waitingEdgeCounts.get(source);
  if (targets === undefined) {
    return;
  }
  const next = (targets.get(target) ?? 1) - 1;
  if (next <= 0) {
    targets.delete(target);
    if (targets.size === 0) {
      waitingEdgeCounts.delete(source);
    }
  } else {
    targets.set(target, next);
  }
}

function getActiveTxScopes(): readonly ActiveTxScope[] {
  const scopes = activeFileTxScopes.getStore();
  if (scopes === undefined) {
    return [];
  }
  return scopes.filter((scope) => scope.active);
}

function tokensForActiveScopes(
  scopes: readonly ActiveTxScope[],
): ReadonlySet<symbol> {
  const tokens = new Set<symbol>();
  for (const scope of scopes) {
    if (scope.active) {
      tokens.add(scope.adapter);
    }
  }
  return tokens;
}

function registerWaitEdgesForScopes(
  scopes: readonly ActiveTxScope[],
  target: symbol,
): () => void {
  const perScopeCleanups: Array<() => void> = [];
  for (const scope of scopes) {
    if (!scope.active) {
      continue;
    }
    addWaitEdge(scope.adapter, target);
    let released = false;
    const cleanup = (): void => {
      if (released) {
        return;
      }
      released = true;
      scope.waitCleanups.delete(cleanup);
      removeWaitEdge(scope.adapter, target);
    };
    scope.waitCleanups.add(cleanup);
    perScopeCleanups.push(cleanup);
  }
  return (): void => {
    for (const cleanup of perScopeCleanups) {
      cleanup();
    }
  };
}

function canReachAnyWaitTarget(
  start: symbol,
  goals: ReadonlySet<symbol>,
): boolean {
  if (goals.size === 0) {
    return false;
  }
  const visited = new Set<symbol>();
  const stack: symbol[] = [start];
  while (stack.length > 0) {
    const current = stack.pop();
    if (current === undefined || visited.has(current)) {
      continue;
    }
    if (goals.has(current)) {
      return true;
    }
    visited.add(current);
    const neighbors = waitingEdgeCounts.get(current);
    if (neighbors !== undefined) {
      for (const next of neighbors.keys()) {
        if (!visited.has(next)) {
          stack.push(next);
        }
      }
    }
  }
  return false;
}

function appendActiveTxScope(scope: ActiveTxScope): readonly ActiveTxScope[] {
  const current = activeFileTxScopes.getStore();
  if (current === undefined) {
    return [scope];
  }
  const activeOnly = current.filter((entry) => entry.active);
  activeOnly.push(scope);
  return activeOnly;
}

async function withScopedWriteLock<A, E>(
  scopeKey: string | undefined,
  holderToken: symbol,
  sourceScopes: readonly ActiveTxScope[],
  work: () => Promise<Result<A, E>>,
): Promise<Result<A, E | SqlError>> {
  if (scopeKey === undefined) {
    return work();
  }
  let lock = scopedWriteLocks.get(scopeKey);
  if (lock === undefined) {
    lock = {
      lockToken: Symbol("sqlite-file-lock"),
      held: true,
      holder: holderToken,
      waiters: [],
    };
    scopedWriteLocks.set(scopeKey, lock);
    addWaitEdge(lock.lockToken, holderToken);
  } else if (!lock.held) {
    lock.held = true;
    lock.holder = holderToken;
    addWaitEdge(lock.lockToken, holderToken);
  } else {
    const liveTokens = tokensForActiveScopes(sourceScopes);
    if (
      liveTokens.size > 0 &&
      canReachAnyWaitTarget(lock.lockToken, liveTokens)
    ) {
      return err(RECIPROCAL_DEADLOCK_ERROR);
    }
    const activeLock = lock;
    const releaseLockEdges = registerWaitEdgesForScopes(
      sourceScopes,
      activeLock.lockToken,
    );
    try {
      await new Promise<void>((resolve) => {
        activeLock.waiters.push(resolve);
      });
    } finally {
      releaseLockEdges();
    }
    activeLock.holder = holderToken;
    addWaitEdge(activeLock.lockToken, holderToken);
  }
  try {
    return await work();
  } finally {
    if (lock.holder === holderToken) {
      removeWaitEdge(lock.lockToken, holderToken);
      lock.holder = undefined;
    }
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

export function createNodeSqliteAdapter(dbPath: string): SqlAdapter {
  const isMemory = dbPath === ":memory:" || dbPath === "";
  if (!isMemory) {
    mkdirSync(dirname(dbPath), { recursive: true, mode: 0o700 });
  }
  const db = new DatabaseSync(dbPath);
  db.exec(`PRAGMA busy_timeout = ${DEFAULT_BUSY_TIMEOUT_MS};`);
  const adapterToken = Symbol("node-sqlite-adapter");
  const queuedFileWrites = new Map<string, number>();
  let closed = false;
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

  function enqueueAdapterRaw<T>(task: () => Promise<T>): Promise<T> {
    const run = queueTail.then(task, task);
    queueTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  function enqueueAdapter<A, E>(
    task: () => Promise<Result<A, E>>,
  ): Promise<Result<A, E | SqlError>> {
    const sourceScopes = getActiveTxScopes();
    const sources = tokensForActiveScopes(sourceScopes);
    if (sources.size > 0 && canReachAnyWaitTarget(adapterToken, sources)) {
      return Promise.resolve(err(RECIPROCAL_DEADLOCK_ERROR));
    }
    const releaseEdges = registerWaitEdgesForScopes(sourceScopes, adapterToken);
    return enqueueAdapterRaw(async () => {
      releaseEdges();
      try {
        return await task();
      } finally {
        releaseEdges();
      }
    });
  }

  function enqueueTrackedWrite<A, E>(
    fileKey: string | undefined,
    task: () => Promise<Result<A, E>>,
  ): Promise<Result<A, E | SqlError>> {
    const sourceScopes = getActiveTxScopes();
    const sources = tokensForActiveScopes(sourceScopes);
    if (sources.size > 0 && canReachAnyWaitTarget(adapterToken, sources)) {
      return Promise.resolve(err(RECIPROCAL_DEADLOCK_ERROR));
    }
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
    const releaseEdges = registerWaitEdgesForScopes(sourceScopes, adapterToken);
    return enqueueAdapterRaw(async () => {
      releaseEdges();
      try {
        return await withScopedWriteLock(
          fileKey,
          adapterToken,
          sourceScopes,
          async () => {
            try {
              return await task();
            } finally {
              decrement();
            }
          },
        );
      } finally {
        releaseEdges();
        decrement();
      }
    });
  }

  function readBusyTimeoutMs(): number {
    if (closed) {
      return DEFAULT_BUSY_TIMEOUT_MS;
    }
    try {
      const row: unknown = db.prepare("PRAGMA busy_timeout;").get();
      if (isRecord(row)) {
        const raw = row["timeout"] ?? row["busy_timeout"];
        const value = typeof raw === "bigint" ? Number(raw) : raw;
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
    if (closed) {
      return work();
    }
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
      if (!closed && readBusyTimeoutMs() === 0) {
        try {
          db.exec(`PRAGMA busy_timeout = ${previousTimeoutMs};`);
        } catch (cause) {
          void cause;
        }
      }
    }
  }

  function execSync(sql: string): Result<void, SqlError> {
    if (closed) return err(CLOSED_ERROR);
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
    if (closed) return err(CLOSED_ERROR);
    try {
      const stmt = db.prepare(sql);
      const info = stmt.run(...toNodeParams(params));
      return ok({ changes: Number(info.changes) });
    } catch (cause) {
      return err(toSqlError(cause));
    }
  }

  function getSync(
    sql: string,
    params: readonly SqlParam[] = [],
  ): Result<SqlRow | undefined, SqlError> {
    if (closed) return err(CLOSED_ERROR);
    try {
      const stmt = db.prepare(sql);
      const raw: unknown = stmt.get(...toNodeParams(params));
      if (raw === null || raw === undefined) {
        return ok(undefined);
      }
      if (!isRecord(raw)) {
        return err({
          kind: "sql-error",
          message: "SQLite row was not an object",
        });
      }
      return ok(cloneRow(raw));
    } catch (cause) {
      return err(toSqlError(cause));
    }
  }

  function allSync(
    sql: string,
    params: readonly SqlParam[] = [],
  ): Result<readonly SqlRow[], SqlError> {
    if (closed) return err(CLOSED_ERROR);
    try {
      const stmt = db.prepare(sql);
      const rawRows: unknown = stmt.all(...toNodeParams(params));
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
        rows.push(cloneRow(item));
      }
      return ok(rows);
    } catch (cause) {
      return err(toSqlError(cause));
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
      return getSync(sql, params);
    },

    async all(
      sql: string,
      params: readonly SqlParam[] = [],
    ): Promise<Result<readonly SqlRow[], SqlError>> {
      return allSync(sql, params);
    },
  };

  async function runTransactionBody<A, E>(
    fileKey: string | undefined,
    fn: (tx: SqlExecutor) => Promise<Result<A, E>>,
    immediateBusyFail: boolean,
  ): Promise<Result<A, E | SqlError>> {
    if (closed) {
      return err(CLOSED_ERROR);
    }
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
      waitCleanups: new Set<() => void>(),
    };
    let active = true;
    const tx: SqlExecutor = {
      exec(sql) {
        return active
          ? direct.exec(sql)
          : Promise.resolve(err(EXPIRED_TX_ERROR));
      },
      run(sql, params) {
        return active
          ? direct.run(sql, params)
          : Promise.resolve(err(EXPIRED_TX_ERROR));
      },
      get(sql, params) {
        return active
          ? direct.get(sql, params)
          : Promise.resolve(err(EXPIRED_TX_ERROR));
      },
      all(sql, params) {
        return active
          ? direct.all(sql, params)
          : Promise.resolve(err(EXPIRED_TX_ERROR));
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
      active = false;
      txScope.active = false;
      for (const cleanup of txScope.waitCleanups) {
        cleanup();
      }
      txScope.waitCleanups.clear();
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
      if (closed) return "closed";
      const row: unknown = db.prepare("PRAGMA journal_mode;").get();
      if (isRecord(row) && typeof row["journal_mode"] === "string") {
        return row["journal_mode"].toLowerCase();
      }
      return "unknown";
    },

    close(): void {
      if (closed) return;
      closed = true;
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
