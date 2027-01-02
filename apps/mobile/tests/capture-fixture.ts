import { createHash } from "node:crypto";
import { createNodeStorage } from "../src/recording/node-storage";
import { createBlobStore, err, ok } from "@cominutes/core";
import type {
  BackgroundEncoder,
  MobileAudioChunk,
  MobileCaptureVault,
  MobileRecoveredRecording,
} from "../src/recording/types";

export function fixtureAt(root: string) {
  const { storage, terminate } = createNodeStorage(root);
  const files = new Map<string, Uint8Array>();
  const hash: MobileCaptureVault["hash"] = {
    async sha256Hex(chunks) {
      const digest = createHash("sha256");
      for (const chunk of chunks) digest.update(chunk);
      return digest.digest("hex");
    },
  };
  const blobs = createBlobStore({
    nextTempName: () => crypto.randomUUID(),
    hash,
    fs: {
      async writeTemp(name, chunks) {
        files.set(name, Buffer.concat(chunks));
        return ok(name);
      },
      async readFile(name) {
        const bytes = files.get(name);
        return bytes ? ok(bytes) : err({ kind: "not-found", path: name });
      },
      async exists(name) {
        return ok(files.has(name));
      },
      async renameAtomic(from, to) {
        const bytes = files.get(from);
        if (!bytes) return err({ kind: "not-found", path: from });
        files.set(to, bytes);
        files.delete(from);
        return ok(undefined);
      },
      async promoteExclusive() {
        return err({ kind: "unsupported", operation: "promoteExclusive" });
      },
      async remove(name) {
        files.delete(name);
        return ok(undefined);
      },
      async hasAnyFiles() {
        return ok(files.size > 0);
      },
    },
  });
  const records = new Map<string, MobileRecoveredRecording>();
  const vault: MobileCaptureVault = {
    blobs,
    hash,
    async find(id) {
      return records.get(id);
    },
    async insertExclusive(recording) {
      if (records.has(recording.sessionId)) throw Error("duplicate");
      records.set(recording.sessionId, recording);
    },
  };
  let emit: Parameters<BackgroundEncoder["start"]>[1] | undefined;
  let tail: MobileAudioChunk | undefined;
  const encoder: BackgroundEncoder = {
    async start(_meta, flush) {
      emit = flush;
      return {
        async stop(complete) {
          complete(tail);
          tail = undefined;
        },
      };
    },
  };
  return {
    root,
    storage,
    vault,
    encoder,
    records,
    blobs,
    terminate() {
      terminate();
      emit = undefined;
    },
    buffer(chunk: MobileAudioChunk) {
      tail = chunk;
    },
    flush(chunk: MobileAudioChunk) {
      if (!emit) throw Error("encoder offline");
      return emit(chunk);
    },
  };
}
