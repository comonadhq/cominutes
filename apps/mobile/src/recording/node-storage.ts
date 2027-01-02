import { constants, realpathSync } from "node:fs";
import {
  link,
  lstat,
  mkdir,
  open,
  readdir,
  rm,
  rmdir,
  unlink,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { claim, listSessions } from "./node-lease";
import type { MobileCaptureStorageAdapter } from "./types";

export function createNodeStorage(directoryPath: string) {
  const root = realpathSync(directoryPath);
  const claims = new Map<string, () => void>();
  async function directory(id: string) {
    const stat = await lstat(path(id));
    if (stat.isSymbolicLink() || !stat.isDirectory())
      throw Error("invalid session");
  }
  const path = (name: string) => join(root, name);
  const storage: MobileCaptureStorageAdapter = {
    async tryClaim(id) {
      if (claims.has(id)) return undefined;
      const close = await claim(root, id);
      if (!close) return undefined;
      const release = () => {
        if (claims.get(id) !== release) return;
        claims.delete(id);
        close();
      };
      claims.set(id, release);
      return release;
    },
    listSessions: () => listSessions(root),
    async createDirectoryExclusive(id) {
      let release: (() => void) | undefined;
      if (!claims.has(id)) {
        release = await storage.tryClaim(id);
        if (!release) return false;
      }
      try {
        await mkdir(path(id));
        return true;
      } catch (cause) {
        if (
          cause instanceof Error &&
          "code" in cause &&
          cause.code === "EEXIST"
        )
          return false;
        throw cause;
      } finally {
        release?.();
      }
    },
    async isSymbolicLink(name) {
      return (await lstat(path(name))).isSymbolicLink();
    },
    async listFiles(id) {
      await directory(id);
      return readdir(path(id));
    },
    async writeExclusive(name, bytes) {
      await directory(dirname(name));
      const file = await open(
        path(name),
        constants.O_CREAT |
          constants.O_EXCL |
          constants.O_WRONLY |
          constants.O_NOFOLLOW,
        0o600,
      );
      try {
        await file.writeFile(bytes);
        await file.sync();
      } finally {
        await file.close();
      }
    },
    async read(name) {
      await directory(dirname(name));
      const stat = await lstat(path(name));
      if (stat.isSymbolicLink() || !stat.isFile()) throw Error("invalid file");
      const file = await open(
        path(name),
        constants.O_RDONLY | constants.O_NOFOLLOW,
      );
      try {
        return await file.readFile();
      } finally {
        await file.close();
      }
    },
    async promoteExclusive(temp, final) {
      await directory(dirname(temp));
      if (await storage.isSymbolicLink(temp))
        throw Error("invalid temporary file");
      await link(path(temp), path(final));
      await unlink(path(temp));
    },
    async removeTemp(name) {
      await directory(dirname(name));
      if (!name.endsWith(".tmp")) throw Error("invalid temporary file");
      await rm(path(name), { force: true });
    },
    async removeEmptySession(id) {
      await rmdir(path(id));
    },
    async removeSession(id) {
      await directory(id);
      await rm(path(id), { recursive: true });
    },
  };
  return {
    storage,
    terminate: () => {
      for (const release of claims.values()) release();
    },
  };
}
