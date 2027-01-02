import {
  access,
  mkdir,
  open,
  readFile,
  rename,
  unlink,
} from "node:fs/promises";
import { dirname, relative, resolve } from "node:path";
import {
  err,
  ok,
  type BlobFsAdapter,
  type BlobIoError,
  type Result,
} from "@cominutes/core";

function resolveInsideRoot(
  rootDir: string,
  relativePath: string,
): Result<string, BlobIoError> {
  const rootAbs = resolve(rootDir);
  const targetAbs = resolve(rootAbs, relativePath);
  const rel = relative(rootAbs, targetAbs);
  if (rel === "" || rel.startsWith("..") || resolve(rel) === rel) {
    return err({
      kind: "io-error",
      path: relativePath,
      message: "Path escapes vault root",
    });
  }
  return ok(targetAbs);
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
      const absRes = resolveInsideRoot(rootDir, tempRel);
      if (!absRes.ok) return absRes;
      try {
        await mkdir(dirname(absRes.value), { recursive: true });
        const handle = await open(absRes.value, "w");
        try {
          for (const chunk of chunks) {
            await handle.write(chunk);
          }
          await handle.sync();
        } finally {
          await handle.close();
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
      const fromAbs = resolveInsideRoot(rootDir, from);
      if (!fromAbs.ok) return fromAbs;
      const toAbs = resolveInsideRoot(rootDir, to);
      if (!toAbs.ok) return toAbs;
      try {
        await mkdir(dirname(toAbs.value), { recursive: true });
        await rename(fromAbs.value, toAbs.value);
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
      const absRes = resolveInsideRoot(rootDir, relativePath);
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
      const absRes = resolveInsideRoot(rootDir, relativePath);
      if (!absRes.ok) return absRes;
      try {
        await access(absRes.value);
        return ok(true);
      } catch {
        return ok(false);
      }
    },

    async remove(relativePath: string): Promise<Result<void, BlobIoError>> {
      const absRes = resolveInsideRoot(rootDir, relativePath);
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
