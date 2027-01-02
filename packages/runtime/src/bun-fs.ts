import {
  access,
  lstat,
  mkdir,
  open,
  readFile,
  realpath,
  rename,
  unlink,
} from "node:fs/promises";
import { dirname, relative, resolve, sep } from "node:path";
import {
  err,
  ok,
  type BlobFsAdapter,
  type BlobIoError,
  type Result,
} from "@cominutes/core";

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

async function syncDirectory(dirPath: string): Promise<void> {
  try {
    const dirHandle = await open(dirPath, "r");
    try {
      await dirHandle.sync();
    } finally {
      await dirHandle.close();
    }
  } catch {
    // Directory fsync is unsupported on some platforms
  }
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

export function createBunBlobFsAdapter(rootDir: string): BlobFsAdapter {
  return {
    async writeTemp(
      tempName: string,
      chunks: readonly Uint8Array[],
    ): Promise<Result<string, BlobIoError>> {
      const tempRel = `.tmp/${tempName}`;
      const absRes = await resolveSafePath(rootDir, tempRel);
      if (!absRes.ok) return absRes;
      try {
        await mkdir(dirname(absRes.value), { recursive: true, mode: 0o700 });
        const handle = await open(absRes.value, "wx", 0o600);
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
        } catch (writeErr) {
          await handle.close();
          await unlink(absRes.value).catch(() => undefined);
          throw writeErr;
        }
        await handle.close();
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
        await syncDirectory(destDir);
        return ok(undefined);
      } catch (cause) {
        return err({
          kind: "io-error",
          path: to,
          message: errorMessage(cause),
        });
      }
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
        if (
          cause instanceof Error &&
          "code" in cause &&
          cause.code === "ENOENT"
        ) {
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
        await unlink(absRes.value);
        return ok(undefined);
      } catch (cause) {
        if (
          cause instanceof Error &&
          "code" in cause &&
          cause.code === "ENOENT"
        ) {
          return ok(undefined);
        }
        return err({
          kind: "io-error",
          path: relativePath,
          message: errorMessage(cause),
        });
      }
    },
  };
}
