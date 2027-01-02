import { err, ok, type Result } from "../result";
import {
  blobRelativePath,
  parseBlobId,
  quarantineRelativePath,
  type BlobFsAdapter,
  type BlobId,
  type BlobIoError,
  type BlobQuarantined,
  type BlobVerified,
  type CryptoHashAdapter,
} from "./types";

export type PutBlobInput = {
  readonly chunks: readonly Uint8Array[];
  readonly expectedBlobId?: BlobId;
  readonly rejectIfExists?: boolean;
};

export type BlobStoreError =
  | { readonly kind: "empty-payload" }
  | { readonly kind: "invalid-digest"; readonly rawDigest: string }
  | { readonly kind: "already-exists"; readonly blobId: BlobId }
  | { readonly kind: "quarantined"; readonly state: BlobQuarantined }
  | { readonly kind: "hash-error"; readonly message: string }
  | { readonly kind: "io"; readonly error: BlobIoError };

export type ExclusiveBlobStore = {
  readonly lockScopeKey: string;
  readonly putBlob: (
    input: PutBlobInput,
  ) => Promise<Result<BlobVerified, BlobStoreError>>;
  readonly getVerifiedBlob: (
    blobId: BlobId,
  ) => Promise<Result<Uint8Array, BlobStoreError>>;
  readonly hasBlob: (
    blobId: BlobId,
  ) => Promise<Result<boolean, BlobStoreError>>;
  readonly hasAnyBlobs: () => Promise<Result<boolean, BlobStoreError>>;
  readonly removeBlob: (
    blobId: BlobId,
  ) => Promise<Result<void, BlobStoreError>>;
};

export type ExclusiveRestoreHandle = {
  readonly store: ExclusiveBlobStore;
  readonly release: () => void;
};

export type BlobStore = ExclusiveBlobStore & {
  readonly acquireExclusiveRestore: () => Promise<ExclusiveRestoreHandle>;
};

export type BlobStoreDeps = {
  readonly fs: BlobFsAdapter;
  readonly hash: CryptoHashAdapter;
  readonly nextTempName: () => string;
};

async function safeHash(
  hash: CryptoHashAdapter,
  chunks: readonly Uint8Array[],
): Promise<Result<BlobId, BlobStoreError>> {
  let rawDigest: string;
  try {
    rawDigest = await hash.sha256Hex(chunks);
  } catch (cause) {
    return err({
      kind: "hash-error",
      message: cause instanceof Error ? cause.message : String(cause),
    });
  }
  const parsed = parseBlobId(rawDigest);
  if (!parsed.ok) {
    return err({ kind: "invalid-digest", rawDigest });
  }
  return ok(parsed.value);
}

async function cleanupTemp(
  fs: BlobFsAdapter,
  tempPath: string,
  primary: BlobStoreError,
): Promise<BlobStoreError> {
  const removed = await fs.remove(tempPath);
  if (!removed.ok) {
    return {
      kind: "io",
      error: {
        kind: "io-error",
        path: tempPath,
        message: `cleanup failed after ${primary.kind}: ${removed.error.kind}`,
      },
    };
  }
  return primary;
}

type BarrierWaiter =
  | { readonly mode: "shared"; readonly grant: () => void }
  | { readonly mode: "exclusive"; readonly grant: () => void };

type RootRwBarrier = {
  activeShared: number;
  activeExclusive: boolean;
  readonly queue: BarrierWaiter[];
};

const adapterLockTables = new WeakMap<
  BlobFsAdapter,
  Map<string, Promise<void>>
>();
const scopedLockTables = new Map<string, Map<string, Promise<void>>>();
const adapterBarriers = new WeakMap<BlobFsAdapter, RootRwBarrier>();
const scopedBarriers = new Map<string, RootRwBarrier>();
const adapterScopeKeys = new WeakMap<BlobFsAdapter, string>();
let nextFsScopeId = 1;

function resolveFsLockScopeKey(fs: BlobFsAdapter): string {
  const scopeKey = fs.lockScopeKey;
  if (scopeKey !== undefined && scopeKey.length > 0) {
    return `blobfs:${scopeKey}`;
  }
  const existing = adapterScopeKeys.get(fs);
  if (existing !== undefined) return existing;
  const generated = `blobfs-instance:${nextFsScopeId++}`;
  adapterScopeKeys.set(fs, generated);
  return generated;
}

function getLockTable(fs: BlobFsAdapter): {
  readonly table: Map<string, Promise<void>>;
  readonly scopedKey: string | undefined;
} {
  const scopeKey = fs.lockScopeKey;
  if (scopeKey !== undefined && scopeKey.length > 0) {
    let table = scopedLockTables.get(scopeKey);
    if (table === undefined) {
      table = new Map<string, Promise<void>>();
      scopedLockTables.set(scopeKey, table);
    }
    return { table, scopedKey: scopeKey };
  }
  let table = adapterLockTables.get(fs);
  if (table === undefined) {
    table = new Map<string, Promise<void>>();
    adapterLockTables.set(fs, table);
  }
  return { table, scopedKey: undefined };
}

function getOrCreateBarrier(fs: BlobFsAdapter): {
  readonly barrier: RootRwBarrier;
  readonly scopedKey: string | undefined;
} {
  const scopeKey = fs.lockScopeKey;
  if (scopeKey !== undefined && scopeKey.length > 0) {
    let barrier = scopedBarriers.get(scopeKey);
    if (barrier === undefined) {
      barrier = { activeShared: 0, activeExclusive: false, queue: [] };
      scopedBarriers.set(scopeKey, barrier);
    }
    return { barrier, scopedKey: scopeKey };
  }
  let barrier = adapterBarriers.get(fs);
  if (barrier === undefined) {
    barrier = { activeShared: 0, activeExclusive: false, queue: [] };
    adapterBarriers.set(fs, barrier);
  }
  return { barrier, scopedKey: undefined };
}

function drainBarrier(
  barrier: RootRwBarrier,
  scopedKey: string | undefined,
): void {
  while (barrier.queue.length > 0) {
    const head = barrier.queue[0];
    if (head === undefined) break;
    if (head.mode === "exclusive") {
      if (barrier.activeExclusive || barrier.activeShared > 0) {
        break;
      }
      barrier.queue.shift();
      barrier.activeExclusive = true;
      head.grant();
      break;
    }
    if (barrier.activeExclusive) {
      break;
    }
    barrier.queue.shift();
    barrier.activeShared += 1;
    head.grant();
  }
  if (
    scopedKey !== undefined &&
    !barrier.activeExclusive &&
    barrier.activeShared === 0 &&
    barrier.queue.length === 0 &&
    scopedBarriers.get(scopedKey) === barrier
  ) {
    scopedBarriers.delete(scopedKey);
  }
}

async function withSharedBarrier<T>(
  fs: BlobFsAdapter,
  work: () => Promise<T>,
): Promise<T> {
  const { barrier, scopedKey } = getOrCreateBarrier(fs);
  if (!barrier.activeExclusive && barrier.queue.length === 0) {
    barrier.activeShared += 1;
  } else {
    await new Promise<void>((resolve) => {
      barrier.queue.push({ mode: "shared", grant: resolve });
    });
  }
  try {
    return await work();
  } finally {
    barrier.activeShared -= 1;
    drainBarrier(barrier, scopedKey);
  }
}

async function acquireExclusiveBarrier(fs: BlobFsAdapter): Promise<() => void> {
  const { barrier, scopedKey } = getOrCreateBarrier(fs);
  if (
    !barrier.activeExclusive &&
    barrier.activeShared === 0 &&
    barrier.queue.length === 0
  ) {
    barrier.activeExclusive = true;
  } else {
    await new Promise<void>((resolve) => {
      barrier.queue.push({ mode: "exclusive", grant: resolve });
    });
  }
  let released = false;
  return () => {
    if (released) return;
    released = true;
    barrier.activeExclusive = false;
    drainBarrier(barrier, scopedKey);
  };
}

export function createBlobStore(deps: BlobStoreDeps): BlobStore {
  function withBlobLock<T>(blobId: BlobId, work: () => Promise<T>): Promise<T> {
    const { table: blobLocks, scopedKey } = getLockTable(deps.fs);
    const key = String(blobId);
    const prev = blobLocks.get(key) ?? Promise.resolve();
    const run = prev.then(work, work);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    blobLocks.set(key, tail);
    void tail.finally(() => {
      if (blobLocks.get(key) === tail) {
        blobLocks.delete(key);
        if (
          scopedKey !== undefined &&
          blobLocks.size === 0 &&
          scopedLockTables.get(scopedKey) === blobLocks
        ) {
          scopedLockTables.delete(scopedKey);
        }
      }
    });
    return run;
  }

  async function putBlobDirect(
    input: PutBlobInput,
  ): Promise<Result<BlobVerified, BlobStoreError>> {
    const declaredBytes = input.chunks.reduce(
      (sum, chunk) => sum + chunk.byteLength,
      0,
    );
    if (declaredBytes === 0) {
      return err({ kind: "empty-payload" });
    }

    const tempResult = await deps.fs.writeTemp(
      deps.nextTempName(),
      input.chunks,
    );
    if (!tempResult.ok) {
      return err({ kind: "io", error: tempResult.error });
    }
    const tempPath = tempResult.value;

    const persistedRes = await deps.fs.readFile(tempPath);
    if (!persistedRes.ok) {
      return err(
        await cleanupTemp(deps.fs, tempPath, {
          kind: "io",
          error: persistedRes.error,
        }),
      );
    }
    const persistedBytes = persistedRes.value;
    if (persistedBytes.byteLength === 0) {
      return err(
        await cleanupTemp(deps.fs, tempPath, { kind: "empty-payload" }),
      );
    }

    const digestRes = await safeHash(deps.hash, [persistedBytes]);
    if (!digestRes.ok) {
      return err(await cleanupTemp(deps.fs, tempPath, digestRes.error));
    }
    const actualBlobId = digestRes.value;

    if (
      input.expectedBlobId !== undefined &&
      actualBlobId !== input.expectedBlobId
    ) {
      const quarantinePath = quarantineRelativePath(actualBlobId);
      const moved = await deps.fs.renameAtomic(tempPath, quarantinePath);
      if (!moved.ok) {
        return err(
          await cleanupTemp(deps.fs, tempPath, {
            kind: "io",
            error: moved.error,
          }),
        );
      }
      return err({
        kind: "quarantined",
        state: {
          status: "Quarantined",
          expectedBlobId: input.expectedBlobId,
          actualBlobId,
          quarantinePath,
          reason: "digest-mismatch",
        },
      });
    }

    return withBlobLock(actualBlobId, async () => {
      const relativePath = blobRelativePath(actualBlobId);

      if (input.rejectIfExists === true) {
        if (typeof deps.fs.promoteExclusive !== "function") {
          return err(
            await cleanupTemp(deps.fs, tempPath, {
              kind: "io",
              error: { kind: "unsupported", operation: "promoteExclusive" },
            }),
          );
        }
        const promoted = await deps.fs.promoteExclusive(tempPath, relativePath);
        if (!promoted.ok) {
          const primary: BlobStoreError =
            promoted.error.kind === "already-exists"
              ? { kind: "already-exists", blobId: actualBlobId }
              : { kind: "io", error: promoted.error };
          return err(await cleanupTemp(deps.fs, tempPath, primary));
        }
        return ok({
          status: "Verified",
          blobId: actualBlobId,
          byteLength: persistedBytes.byteLength,
          relativePath,
        });
      }

      const alreadyExists = await deps.fs.exists(relativePath);
      if (!alreadyExists.ok) {
        return err(
          await cleanupTemp(deps.fs, tempPath, {
            kind: "io",
            error: alreadyExists.error,
          }),
        );
      }

      if (alreadyExists.value) {
        const existingBytesRes = await deps.fs.readFile(relativePath);
        if (!existingBytesRes.ok) {
          return err(
            await cleanupTemp(deps.fs, tempPath, {
              kind: "io",
              error: existingBytesRes.error,
            }),
          );
        }
        const existingDigestRes = await safeHash(deps.hash, [
          existingBytesRes.value,
        ]);
        if (!existingDigestRes.ok) {
          return err(
            await cleanupTemp(deps.fs, tempPath, existingDigestRes.error),
          );
        }
        if (existingDigestRes.value === actualBlobId) {
          if (deps.fs.syncParentDir !== undefined) {
            const synced = await deps.fs.syncParentDir(relativePath);
            if (!synced.ok) {
              return err(
                await cleanupTemp(deps.fs, tempPath, {
                  kind: "io",
                  error: synced.error,
                }),
              );
            }
          }
          const cleaned = await deps.fs.remove(tempPath);
          if (!cleaned.ok) {
            return err({ kind: "io", error: cleaned.error });
          }
          return ok({
            status: "Verified",
            blobId: actualBlobId,
            byteLength: persistedBytes.byteLength,
            relativePath,
          });
        }
        const corruptQuarantinePath = quarantineRelativePath(
          existingDigestRes.value,
        );
        const quarantinedCorrupt = await deps.fs.renameAtomic(
          relativePath,
          corruptQuarantinePath,
        );
        if (!quarantinedCorrupt.ok) {
          return err(
            await cleanupTemp(deps.fs, tempPath, {
              kind: "io",
              error: quarantinedCorrupt.error,
            }),
          );
        }
      }

      const renamed = await deps.fs.renameAtomic(tempPath, relativePath);
      if (!renamed.ok) {
        return err(
          await cleanupTemp(deps.fs, tempPath, {
            kind: "io",
            error: renamed.error,
          }),
        );
      }

      return ok({
        status: "Verified",
        blobId: actualBlobId,
        byteLength: persistedBytes.byteLength,
        relativePath,
      });
    });
  }

  function getVerifiedBlobDirect(
    blobId: BlobId,
  ): Promise<Result<Uint8Array, BlobStoreError>> {
    return withBlobLock(blobId, async () => {
      const relativePath = blobRelativePath(blobId);
      const read = await deps.fs.readFile(relativePath);
      if (!read.ok) {
        return err({ kind: "io", error: read.error });
      }
      const actualRes = await safeHash(deps.hash, [read.value]);
      if (!actualRes.ok) {
        return actualRes;
      }
      if (actualRes.value !== blobId) {
        const quarantinePath = quarantineRelativePath(actualRes.value);
        const moved = await deps.fs.renameAtomic(relativePath, quarantinePath);
        if (!moved.ok) {
          return err({ kind: "io", error: moved.error });
        }
        return err({
          kind: "quarantined",
          state: {
            status: "Quarantined",
            expectedBlobId: blobId,
            actualBlobId: actualRes.value,
            quarantinePath,
            reason: "digest-mismatch",
          },
        });
      }
      return ok(read.value);
    });
  }

  async function hasBlobDirect(
    blobId: BlobId,
  ): Promise<Result<boolean, BlobStoreError>> {
    const exists = await deps.fs.exists(blobRelativePath(blobId));
    return exists.ok
      ? ok(exists.value)
      : err({ kind: "io", error: exists.error });
  }

  async function hasAnyBlobsDirect(): Promise<Result<boolean, BlobStoreError>> {
    if (typeof deps.fs.hasAnyFiles !== "function") {
      return err({
        kind: "io",
        error: { kind: "unsupported", operation: "hasAnyFiles" },
      });
    }
    const res = await deps.fs.hasAnyFiles("blobs/sha256");
    return res.ok ? ok(res.value) : err({ kind: "io", error: res.error });
  }

  function removeBlobDirect(
    blobId: BlobId,
  ): Promise<Result<void, BlobStoreError>> {
    return withBlobLock(blobId, async () => {
      const removed = await deps.fs.remove(blobRelativePath(blobId));
      return removed.ok
        ? ok(undefined)
        : err({ kind: "io", error: removed.error });
    });
  }

  return {
    get lockScopeKey(): string {
      return resolveFsLockScopeKey(deps.fs);
    },

    putBlob(
      input: PutBlobInput,
    ): Promise<Result<BlobVerified, BlobStoreError>> {
      return withSharedBarrier(deps.fs, () => putBlobDirect(input));
    },

    getVerifiedBlob(
      blobId: BlobId,
    ): Promise<Result<Uint8Array, BlobStoreError>> {
      return withSharedBarrier(deps.fs, () => getVerifiedBlobDirect(blobId));
    },

    hasBlob(blobId: BlobId): Promise<Result<boolean, BlobStoreError>> {
      return withSharedBarrier(deps.fs, () => hasBlobDirect(blobId));
    },

    hasAnyBlobs(): Promise<Result<boolean, BlobStoreError>> {
      return withSharedBarrier(deps.fs, () => hasAnyBlobsDirect());
    },

    removeBlob(blobId: BlobId): Promise<Result<void, BlobStoreError>> {
      return withSharedBarrier(deps.fs, () => removeBlobDirect(blobId));
    },

    async acquireExclusiveRestore(): Promise<ExclusiveRestoreHandle> {
      const releaseBarrier = await acquireExclusiveBarrier(deps.fs);
      let active = true;
      const inactiveErr: BlobStoreError = {
        kind: "io",
        error: {
          kind: "io-error",
          path: "",
          message: "Exclusive restore barrier is no longer active",
        },
      };
      const store: ExclusiveBlobStore = {
        get lockScopeKey(): string {
          return resolveFsLockScopeKey(deps.fs);
        },
        putBlob(input) {
          return active
            ? putBlobDirect(input)
            : Promise.resolve(err(inactiveErr));
        },
        getVerifiedBlob(blobId) {
          return active
            ? getVerifiedBlobDirect(blobId)
            : Promise.resolve(err(inactiveErr));
        },
        hasBlob(blobId) {
          return active
            ? hasBlobDirect(blobId)
            : Promise.resolve(err(inactiveErr));
        },
        hasAnyBlobs() {
          return active
            ? hasAnyBlobsDirect()
            : Promise.resolve(err(inactiveErr));
        },
        removeBlob(blobId) {
          return active
            ? removeBlobDirect(blobId)
            : Promise.resolve(err(inactiveErr));
        },
      };
      return {
        store,
        release() {
          if (!active) return;
          active = false;
          releaseBarrier();
        },
      };
    },
  };
}
