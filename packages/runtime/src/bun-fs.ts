import { realpathSync } from "node:fs";
import {
  access,
  link,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  unlink,
} from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import {
  err,
  ok,
  type BlobFsAdapter,
  type BlobIoError,
  type Result,
} from "@cominutes/core";

const UNSUPPORTED_DIR_SYNC_CODES = new Set(["EINVAL", "ENOTSUP", "EOPNOTSUPP"]);

function canonicalScopePath(targetPath: string): string {
  const abs = resolve(targetPath);
  try {
    return realpathSync(abs);
  } catch {
    try {
      return join(realpathSync(dirname(abs)), basename(abs));
    } catch {
      return abs;
    }
  }
}

function isWithin(root: string, candidate: string): boolean {
  const rel = relative(root, candidate);
  return (
    rel !== "" &&
    rel !== "." &&
    !rel.startsWith(`..${sep}`) &&
    rel !== ".." &&
    resolve(rel) !== rel
  );
}

async function resolveSafePath(
  rootDir: string,
  relativePath: string,
): Promise<Result<string, BlobIoError>> {
  const rootAbs = resolve(rootDir);
  const targetAbs = resolve(rootAbs, relativePath);
  if (!isWithin(rootAbs, targetAbs)) {
    return err({
      kind: "io-error",
      path: relativePath,
      message: "Path escapes vault root",
    });
  }

  let realRoot: string;
  try {
    realRoot = await realpath(rootAbs);
  } catch {
    realRoot = rootAbs;
  }

  let cursor = targetAbs;
  const trailingSegments: string[] = [];
  while (cursor !== rootAbs) {
    try {
      const stat = await lstat(cursor);
      if (stat.isSymbolicLink()) {
        return err({
          kind: "io-error",
          path: relativePath,
          message: "Symlink traversal inside vault root is forbidden",
        });
      }
      const realCursor = await realpath(cursor);
      if (realCursor !== realRoot && !isWithin(realRoot, realCursor)) {
        return err({
          kind: "io-error",
          path: relativePath,
          message: "Resolved path escapes vault root",
        });
      }
      return ok(resolve(realCursor, ...trailingSegments.reverse()));
    } catch {
      const parent = dirname(cursor);
      if (parent === cursor) break;
      trailingSegments.push(cursor.slice(parent.length + 1));
      cursor = parent;
    }
  }
  return ok(resolve(realRoot, ...trailingSegments.reverse()));
}

function errorCode(cause: unknown): string | undefined {
  if (typeof cause === "object" && cause !== null && "code" in cause) {
    const code = Reflect.get(cause, "code");
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

async function defaultSyncDirectory(dirPath: string): Promise<void> {
  const dirHandle = await open(dirPath, "r");
  try {
    await dirHandle.sync();
  } finally {
    await dirHandle.close();
  }
}

export type BunBlobFsOptions = {
  readonly syncDir?: (dirPath: string) => Promise<void>;
  readonly openFile?: typeof open;
  readonly unlinkFile?: typeof unlink;
};

export function createBunBlobFsAdapter(
  rootDir: string,
  options?: BunBlobFsOptions,
): BlobFsAdapter {
  const syncDir = options?.syncDir ?? defaultSyncDirectory;
  const openFile = options?.openFile ?? open;
  const unlinkFile = options?.unlinkFile ?? unlink;
  const lockScopeKey = canonicalScopePath(rootDir);

  async function syncDirChecked(
    dirPath: string,
    reportedPath: string,
  ): Promise<Result<void, BlobIoError>> {
    try {
      await syncDir(dirPath);
      return ok(undefined);
    } catch (syncErr) {
      const code = errorCode(syncErr);
      if (code !== undefined && UNSUPPORTED_DIR_SYNC_CODES.has(code)) {
        return ok(undefined);
      }
      return err({
        kind: "io-error",
        path: reportedPath,
        message: `Directory fsync failed: ${errorMessage(syncErr)}`,
      });
    }
  }

  return {
    lockScopeKey,

    async writeTemp(
      tempName: string,
      chunks: readonly Uint8Array[],
    ): Promise<Result<string, BlobIoError>> {
      const tempRel = `.tmp/${tempName}`;
      const absRes = await resolveSafePath(rootDir, tempRel);
      if (!absRes.ok) return absRes;
      try {
        await mkdir(dirname(absRes.value), { recursive: true, mode: 0o700 });
        const handle = await openFile(absRes.value, "wx", 0o600);
        let primaryErr: unknown;
        try {
          for (const chunk of chunks) {
            let offset = 0;
            while (offset < chunk.byteLength) {
              const { bytesWritten } = await handle.write(
                chunk,
                offset,
                chunk.byteLength - offset,
              );
              if (bytesWritten <= 0) {
                throw new Error("Short write to temporary blob file");
              }
              offset += bytesWritten;
            }
          }
          await handle.sync();
        } catch (errWrite) {
          primaryErr = errWrite;
        }
        let closeErr: unknown;
        try {
          await handle.close();
        } catch (errClose) {
          closeErr = errClose;
        }
        if (primaryErr !== undefined || closeErr !== undefined) {
          const baseMessage =
            primaryErr !== undefined
              ? errorMessage(primaryErr)
              : errorMessage(closeErr);
          try {
            await unlinkFile(absRes.value);
          } catch (unlinkErr) {
            return err({
              kind: "io-error",
              path: tempRel,
              message: `${baseMessage}; cleanup failed: ${errorMessage(unlinkErr)}`,
            });
          }
          return err({
            kind: "io-error",
            path: tempRel,
            message:
              primaryErr !== undefined && closeErr !== undefined
                ? `${baseMessage}; close failed: ${errorMessage(closeErr)}`
                : baseMessage,
          });
        }
        return ok(tempRel);
      } catch (cause) {
        return err({
          kind: "io-error",
          path: tempRel,
          message: errorMessage(cause),
        });
      }
    },

    async renameAtomic(
      from: string,
      to: string,
    ): Promise<Result<void, BlobIoError>> {
      const fromAbs = await resolveSafePath(rootDir, from);
      if (!fromAbs.ok) return fromAbs;
      const toAbs = await resolveSafePath(rootDir, to);
      if (!toAbs.ok) return toAbs;
      try {
        const destDir = dirname(toAbs.value);
        await mkdir(destDir, { recursive: true, mode: 0o700 });
        await rename(fromAbs.value, toAbs.value);
        return await syncDirChecked(destDir, to);
      } catch (cause) {
        return err({
          kind: "io-error",
          path: to,
          message: errorMessage(cause),
        });
      }
    },

    async promoteExclusive(
      from: string,
      to: string,
    ): Promise<Result<void, BlobIoError>> {
      const fromAbs = await resolveSafePath(rootDir, from);
      if (!fromAbs.ok) return fromAbs;
      const toAbs = await resolveSafePath(rootDir, to);
      if (!toAbs.ok) return toAbs;
      try {
        const destDir = dirname(toAbs.value);
        await mkdir(destDir, { recursive: true, mode: 0o700 });
        await link(fromAbs.value, toAbs.value);
        const synced = await syncDirChecked(destDir, to);
        if (!synced.ok) {
          try {
            await unlinkFile(toAbs.value);
          } catch (unlinkErr) {
            if (errorCode(unlinkErr) !== "ENOENT") {
              const primaryMessage =
                synced.error.kind === "io-error"
                  ? synced.error.message
                  : synced.error.kind;
              return err({
                kind: "io-error",
                path: to,
                message: `${primaryMessage}; cleanup failed: ${errorMessage(unlinkErr)}`,
              });
            }
          }
          return synced;
        }
        try {
          await unlinkFile(fromAbs.value);
        } catch {
          return ok(undefined);
        }
        return ok(undefined);
      } catch (cause) {
        if (errorCode(cause) === "EEXIST") {
          return err({ kind: "already-exists", path: to });
        }
        return err({
          kind: "io-error",
          path: to,
          message: errorMessage(cause),
        });
      }
    },

    async syncParentDir(
      relativePath: string,
    ): Promise<Result<void, BlobIoError>> {
      const absRes = await resolveSafePath(rootDir, relativePath);
      if (!absRes.ok) return absRes;
      return syncDirChecked(dirname(absRes.value), relativePath);
    },

    async readFile(
      relativePath: string,
    ): Promise<Result<Uint8Array, BlobIoError>> {
      const absRes = await resolveSafePath(rootDir, relativePath);
      if (!absRes.ok) return absRes;
      try {
        const buffer = await readFile(absRes.value);
        return ok(new Uint8Array(buffer));
      } catch (cause) {
        if (errorCode(cause) === "ENOENT") {
          return err({ kind: "not-found", path: relativePath });
        }
        return err({
          kind: "io-error",
          path: relativePath,
          message: errorMessage(cause),
        });
      }
    },

    async exists(relativePath: string): Promise<Result<boolean, BlobIoError>> {
      const absRes = await resolveSafePath(rootDir, relativePath);
      if (!absRes.ok) return absRes;
      try {
        await access(absRes.value);
        return ok(true);
      } catch {
        return ok(false);
      }
    },

    async remove(relativePath: string): Promise<Result<void, BlobIoError>> {
      const absRes = await resolveSafePath(rootDir, relativePath);
      if (!absRes.ok) return absRes;
      try {
        await unlinkFile(absRes.value);
        return ok(undefined);
      } catch (cause) {
        if (errorCode(cause) === "ENOENT") {
          return ok(undefined);
        }
        return err({
          kind: "io-error",
          path: relativePath,
          message: errorMessage(cause),
        });
      }
    },

    async hasAnyFiles(prefix: string): Promise<Result<boolean, BlobIoError>> {
      const absRes = await resolveSafePath(rootDir, prefix);
      if (!absRes.ok) return absRes;
      const dirs: string[] = [absRes.value];
      while (dirs.length > 0) {
        const current = dirs.pop();
        if (current === undefined) break;
        try {
          const entries = await readdir(current, { withFileTypes: true });
          for (const entry of entries) {
            if (entry.isDirectory()) {
              dirs.push(join(current, entry.name));
            } else {
              return ok(true);
            }
          }
        } catch (cause) {
          if (errorCode(cause) === "ENOENT") {
            continue;
          }
          return err({
            kind: "io-error",
            path: prefix,
            message: errorMessage(cause),
          });
        }
      }
      return ok(false);
    },
  };
}
