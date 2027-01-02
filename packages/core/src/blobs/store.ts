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
};

export type BlobStoreError =
  | { readonly kind: "empty-payload" }
  | { readonly kind: "invalid-digest"; readonly rawDigest: string }
  | { readonly kind: "quarantined"; readonly state: BlobQuarantined }
  | { readonly kind: "hash-error"; readonly message: string }
  | { readonly kind: "io"; readonly error: BlobIoError };

export type BlobStore = {
  readonly putBlob: (
    input: PutBlobInput,
  ) => Promise<Result<BlobVerified, BlobStoreError>>;
  readonly getVerifiedBlob: (
    blobId: BlobId,
  ) => Promise<Result<Uint8Array, BlobStoreError>>;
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

const adapterLockTables = new WeakMap<
  BlobFsAdapter,
  Map<string, Promise<void>>
>();
const scopedLockTables = new Map<string, Map<string, Promise<void>>>();

function getLockTable(fs: BlobFsAdapter): Map<string, Promise<void>> {
  if (fs.lockScopeKey !== undefined) {
    let table = scopedLockTables.get(fs.lockScopeKey);
    if (table === undefined) {
      table = new Map<string, Promise<void>>();
      scopedLockTables.set(fs.lockScopeKey, table);
    }
    return table;
  }
  let table = adapterLockTables.get(fs);
  if (table === undefined) {
    table = new Map<string, Promise<void>>();
    adapterLockTables.set(fs, table);
  }
  return table;
}

export function createBlobStore(deps: BlobStoreDeps): BlobStore {
  const blobLocks = getLockTable(deps.fs);

  function withBlobLock<T>(blobId: BlobId, work: () => Promise<T>): Promise<T> {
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
      }
    });
    return run;
  }

  return {
    async putBlob(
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
    },

    getVerifiedBlob(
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
          const moved = await deps.fs.renameAtomic(
            relativePath,
            quarantinePath,
          );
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
    },
  };
}
