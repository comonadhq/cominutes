import {
  blobRelativePath,
  parseBlobId,
} from "../../../../packages/core/src/blobs/types";
import type {
  MobileCaptureStorageAdapter,
  MobileCaptureVault,
  MobileRecoveredRecording,
} from "../recording/types";
import { sha256Hex } from "./sha256";

export function createLocalStorage(): MobileCaptureStorageAdapter {
  const sessions = new Set<string>();
  const files = new Map<string, Uint8Array>();
  const claims = new Set<string>();
  function list(id: string) {
    const prefix = id + "/";
    return [...files.keys()]
      .filter((name) => name.startsWith(prefix))
      .map((name) => name.slice(prefix.length));
  }
  function write(name: string, bytes: Uint8Array) {
    if (files.has(name))
      throw Object.assign(Error("occupied"), { code: "EEXIST" });
    files.set(name, new Uint8Array(bytes));
  }
  function read(name: string) {
    const bytes = files.get(name);
    if (!bytes) throw Error("missing file");
    return new Uint8Array(bytes);
  }
  return {
    async tryClaim(id) {
      if (claims.has(id)) return undefined;
      claims.add(id);
      return () => {
        claims.delete(id);
      };
    },
    async isSymbolicLink() {
      return false;
    },
    async listSessions() {
      return [...sessions];
    },
    async createDirectoryExclusive(id) {
      if (sessions.has(id)) return false;
      sessions.add(id);
      return true;
    },
    async listFiles(id) {
      return list(id);
    },
    async writeExclusive(name, bytes) {
      write(name, bytes);
    },
    async read(name) {
      return read(name);
    },
    async promoteExclusive(temp, final) {
      write(final, read(temp));
      files.delete(temp);
    },
    async removeTemp(name) {
      if (name.endsWith(".tmp")) files.delete(name);
    },
    async removeEmptySession(id) {
      if (!list(id).length) sessions.delete(id);
    },
    async removeSession(id) {
      for (const name of list(id)) files.delete(id + "/" + name);
      sessions.delete(id);
    },
  };
}

export function createLocalVault(
  onSave: (recording: MobileRecoveredRecording) => void,
): MobileCaptureVault {
  const blobs = new Map<string, readonly Uint8Array[]>();
  const records = new Map<string, MobileRecoveredRecording>();
  return {
    hash: {
      async sha256Hex(chunks) {
        return sha256Hex(chunks);
      },
    },
    blobs: {
      async putBlob({ chunks }) {
        const digest = sha256Hex(chunks);
        const id = parseBlobId(digest);
        if (!id.ok)
          return {
            ok: false,
            error: { kind: "invalid-digest", rawDigest: digest },
          };
        const blobId = id.value;
        blobs.set(
          blobId,
          chunks.map((chunk) => new Uint8Array(chunk)),
        );
        return {
          ok: true,
          value: {
            status: "Verified",
            blobId,
            relativePath: blobRelativePath(blobId),
            byteLength: chunks.reduce((sum, chunk) => sum + chunk.length, 0),
          },
        };
      },
    },
    async find(id) {
      return records.get(id);
    },
    async insertExclusive(recording) {
      if (records.has(recording.sessionId) || !blobs.has(recording.blobId))
        throw Error("invalid recording");
      records.set(recording.sessionId, recording);
      onSave(recording);
    },
  };
}
