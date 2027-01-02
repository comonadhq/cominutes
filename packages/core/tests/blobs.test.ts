import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  blobRelativePath,
  computeWaveformPeaks,
  createBlobStore,
  decodeWaveformPeaks,
  err,
  ok,
  parseBlobId,
  parseWaveformPeaks,
  serializeWaveformPeaks,
  transitionBlob,
  type BlobFsAdapter,
  type BlobIoError,
  type CryptoHashAdapter,
  type Result,
} from "../src/index";

function createMemoryFs(options?: {
  readonly onWriteTemp?: () => void;
  readonly failRenameToPrefix?: string;
}): {
  readonly adapter: BlobFsAdapter;
  readonly files: Map<string, Uint8Array>;
  readonly ops: string[];
} {
  const files = new Map<string, Uint8Array>();
  const ops: string[] = [];

  const adapter: BlobFsAdapter = {
    async writeTemp(
      tempName: string,
      chunks: readonly Uint8Array[],
    ): Promise<Result<string, BlobIoError>> {
      const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
      const merged = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
      }
      const tempPath = `.tmp/${tempName}`;
      files.set(tempPath, merged);
      ops.push(`writeTemp:${tempPath}`);
      options?.onWriteTemp?.();
      return ok(tempPath);
    },
    async renameAtomic(
      from: string,
      to: string,
    ): Promise<Result<void, BlobIoError>> {
      if (
        options?.failRenameToPrefix !== undefined &&
        to.startsWith(options.failRenameToPrefix)
      ) {
        return err({
          kind: "io-error",
          path: to,
          message: "injected rename fail",
        });
      }
      const data = files.get(from);
      if (data === undefined) {
        return err({ kind: "io-error", path: from, message: "missing source" });
      }
      files.set(to, data);
      files.delete(from);
      ops.push(`renameAtomic:${from}->${to}`);
      return ok(undefined);
    },
    async promoteExclusive(
      from: string,
      to: string,
    ): Promise<Result<void, BlobIoError>> {
      const data = files.get(from);
      if (data === undefined) {
        return err({ kind: "io-error", path: from, message: "missing source" });
      }
      if (files.has(to)) {
        return err({ kind: "already-exists", path: to });
      }
      files.set(to, data);
      files.delete(from);
      ops.push(`promoteExclusive:${from}->${to}`);
      return ok(undefined);
    },
    async readFile(
      relativePath: string,
    ): Promise<Result<Uint8Array, BlobIoError>> {
      const data = files.get(relativePath);
      if (data === undefined) {
        return err({ kind: "not-found", path: relativePath });
      }
      return ok(new Uint8Array(data));
    },
    async exists(relativePath: string): Promise<Result<boolean, BlobIoError>> {
      return ok(files.has(relativePath));
    },
    async remove(relativePath: string): Promise<Result<void, BlobIoError>> {
      files.delete(relativePath);
      ops.push(`remove:${relativePath}`);
      return ok(undefined);
    },
    async hasAnyFiles(prefix: string): Promise<Result<boolean, BlobIoError>> {
      const normalized = prefix.endsWith("/") ? prefix : `${prefix}/`;
      for (const key of files.keys()) {
        if (key.startsWith(normalized)) {
          return ok(true);
        }
      }
      return ok(false);
    },
  };

  return { adapter, files, ops };
}

const nodeSha256: CryptoHashAdapter = {
  async sha256Hex(chunks: readonly Uint8Array[]): Promise<string> {
    const hasher = createHash("sha256");
    for (const chunk of chunks) {
      hasher.update(chunk);
    }
    return hasher.digest("hex");
  },
};

describe("SHA-256 blob store and integrity [control:blob-integrity]", () => {
  test("parseBlobId validates 64 lowercase hex characters and builds sharded path", () => {
    const digest =
      "ab0123456789abcdef0123456789abcdef0123456789abcdef0123456789cdef";
    const parsed = parseBlobId(digest);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(blobRelativePath(parsed.value)).toBe(`blobs/sha256/ab/${digest}`);

    expect(parseBlobId("short").ok).toBe(false);
    expect(parseBlobId(digest.toUpperCase()).ok).toBe(false);
    expect(parseBlobId("z".repeat(64)).ok).toBe(false);
  });

  test("putBlob writes temp file, hashes persisted bytes and atomically renames", async () => {
    const mem = createMemoryFs();
    const store = createBlobStore({
      fs: mem.adapter,
      hash: nodeSha256,
      nextTempName: () => "tmp-1",
    });

    const chunk1 = new TextEncoder().encode("OggS-synthetic-opus-part-1");
    const chunk2 = new TextEncoder().encode("OggS-synthetic-opus-part-2");
    const expectedHex = await nodeSha256.sha256Hex([chunk1, chunk2]);

    const stored = await store.putBlob({ chunks: [chunk1, chunk2] });
    expect(stored.ok).toBe(true);
    if (!stored.ok) return;

    expect(stored.value.status).toBe("Verified");
    expect(String(stored.value.blobId)).toBe(expectedHex);
    expect(stored.value.relativePath).toBe(
      `blobs/sha256/${expectedHex.slice(0, 2)}/${expectedHex}`,
    );
    expect(mem.files.has(".tmp/tmp-1")).toBe(false);

    const fetched = await store.getVerifiedBlob(stored.value.blobId);
    expect(fetched.ok).toBe(true);
    if (!fetched.ok) return;
    expect(fetched.value.byteLength).toBe(
      chunk1.byteLength + chunk2.byteLength,
    );
  });

  test("putBlob hashes persisted bytes even if caller mutates input buffer mid-write", async () => {
    const mutable = new TextEncoder().encode("OggS-original-persisted-bytes");
    const originalCopy = new Uint8Array(mutable);
    const expectedHex = await nodeSha256.sha256Hex([originalCopy]);

    const mem = createMemoryFs({
      onWriteTemp: () => {
        mutable.fill(0xff);
      },
    });
    const store = createBlobStore({
      fs: mem.adapter,
      hash: nodeSha256,
      nextTempName: () => "tmp-mutate",
    });

    const stored = await store.putBlob({ chunks: [mutable] });
    expect(stored.ok).toBe(true);
    if (!stored.ok) return;
    expect(String(stored.value.blobId)).toBe(expectedHex);

    const readBack = await store.getVerifiedBlob(stored.value.blobId);
    expect(readBack.ok).toBe(true);
  });

  test("putBlob is idempotent when existing canonical bytes verify", async () => {
    const mem = createMemoryFs();
    let counter = 0;
    const store = createBlobStore({
      fs: mem.adapter,
      hash: nodeSha256,
      nextTempName: () => `tmp-${++counter}`,
    });

    const bytes = new TextEncoder().encode("OggS-identical-recording");
    const first = await store.putBlob({ chunks: [bytes] });
    const second = await store.putBlob({ chunks: [bytes] });
    expect(first).toEqual(second);
    expect(mem.files.size).toBe(1);
  });

  test("getVerifiedBlob physically quarantines corrupt files and putBlob repairs corrupt canonical blobs", async () => {
    const mem = createMemoryFs();
    let counter = 0;
    const store = createBlobStore({
      fs: mem.adapter,
      hash: nodeSha256,
      nextTempName: () => `tmp-repair-${++counter}`,
    });

    const original = new TextEncoder().encode("OggS-valid-bytes");
    const stored = await store.putBlob({ chunks: [original] });
    expect(stored.ok).toBe(true);
    if (!stored.ok) return;

    mem.files.set(
      stored.value.relativePath,
      new TextEncoder().encode("OggS-bit-flipped"),
    );

    const readCorrupt = await store.getVerifiedBlob(stored.value.blobId);
    expect(readCorrupt.ok).toBe(false);
    if (readCorrupt.ok || readCorrupt.error.kind !== "quarantined") return;
    expect(mem.files.has(stored.value.relativePath)).toBe(false);
    expect(mem.files.has(readCorrupt.error.state.quarantinePath)).toBe(true);

    mem.files.set(
      stored.value.relativePath,
      new TextEncoder().encode("OggS-corrupt-again"),
    );
    const repaired = await store.putBlob({ chunks: [original] });
    expect(repaired.ok).toBe(true);
    if (!repaired.ok) return;
    const readGood = await store.getVerifiedBlob(repaired.value.blobId);
    expect(readGood.ok).toBe(true);
  });

  test("putBlob repairs corrupt bytes already sitting at the canonical blob path", async () => {
    const mem = createMemoryFs();
    let seq = 0;
    const store = createBlobStore({
      fs: mem.adapter,
      hash: nodeSha256,
      nextTempName: () => `tmp-repair-${++seq}`,
    });

    const authentic = new TextEncoder().encode("OggS-authentic-canonical");
    const expectedHex = await nodeSha256.sha256Hex([authentic]);
    const expectedId = parseBlobId(expectedHex);
    expect(expectedId.ok).toBe(true);
    if (!expectedId.ok) return;

    mem.files.set(
      blobRelativePath(expectedId.value),
      new TextEncoder().encode("CORRUPT-PREEXISTING-BYTES"),
    );

    const stored = await store.putBlob({
      chunks: [authentic],
      expectedBlobId: expectedId.value,
    });
    expect(stored.ok).toBe(true);
    if (!stored.ok) return;

    const readBack = await store.getVerifiedBlob(expectedId.value);
    expect(readBack).toEqual(ok(authentic));
  });

  test("putBlob with rejectIfExists uses atomic promoteExclusive and hasAnyBlobs fails closed on enumeration error", async () => {
    const mem = createMemoryFs();
    let seq = 0;
    const store = createBlobStore({
      fs: mem.adapter,
      hash: nodeSha256,
      nextTempName: () => `tmp-excl-${++seq}`,
    });

    const bytes = new TextEncoder().encode("OggS-exclusive-blob-check");
    const first = await store.putBlob({
      chunks: [bytes],
      rejectIfExists: true,
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    const second = await store.putBlob({
      chunks: [bytes],
      rejectIfExists: true,
    });
    expect(second).toEqual(
      err({ kind: "already-exists", blobId: first.value.blobId }),
    );
    expect(await store.hasAnyBlobs()).toEqual(ok(true));

    const unreadableStore = createBlobStore({
      fs: {
        ...mem.adapter,
        async hasAnyFiles(prefix) {
          return err({
            kind: "io-error",
            path: prefix,
            message: "enumeration denied",
          });
        },
      },
      hash: nodeSha256,
      nextTempName: () => `tmp-unreadable-${++seq}`,
    });
    const checkUnreadable = await unreadableStore.hasAnyBlobs();
    expect(checkUnreadable.ok).toBe(false);
  });

  test("serializes concurrent getVerifiedBlob and putBlob repair for the same BlobId", async () => {
    const mem = createMemoryFs();
    const original = new TextEncoder().encode("OggS-good-canonical-bytes");
    const goodDigest = await nodeSha256.sha256Hex([original]);
    const goodBlobIdRes = parseBlobId(goodDigest);
    expect(goodBlobIdRes.ok).toBe(true);
    if (!goodBlobIdRes.ok) return;

    let releasePausedHash: (() => void) | undefined;
    let hashStartedResolve: (() => void) | undefined;
    const hashStarted = new Promise<void>((resolve) => {
      hashStartedResolve = resolve;
    });
    let pauseNextCorruptHash = true;

    const controlledHash: CryptoHashAdapter = {
      async sha256Hex(chunks: readonly Uint8Array[]): Promise<string> {
        const digest = await nodeSha256.sha256Hex(chunks);
        if (pauseNextCorruptHash && digest !== goodDigest) {
          pauseNextCorruptHash = false;
          hashStartedResolve?.();
          await new Promise<void>((resolve) => {
            releasePausedHash = resolve;
          });
        }
        return digest;
      },
    };

    let counter = 0;
    const storeReader = createBlobStore({
      fs: mem.adapter,
      hash: controlledHash,
      nextTempName: () => `tmp-reader-${++counter}`,
    });
    const storeRepairer = createBlobStore({
      fs: mem.adapter,
      hash: nodeSha256,
      nextTempName: () => `tmp-repairer-${++counter}`,
    });

    const canonicalPath = blobRelativePath(goodBlobIdRes.value);
    mem.files.set(
      canonicalPath,
      new TextEncoder().encode("OggS-corrupted-now"),
    );

    const verifyPromise = storeReader.getVerifiedBlob(goodBlobIdRes.value);
    await hashStarted;
    const repairPromise = storeRepairer.putBlob({ chunks: [original] });
    releasePausedHash?.();

    const [verifyRes, repairRes] = await Promise.all([
      verifyPromise,
      repairPromise,
    ]);
    expect(verifyRes.ok).toBe(false);
    expect(repairRes.ok).toBe(true);

    const finalRead = await storeReader.getVerifiedBlob(goodBlobIdRes.value);
    expect(finalRead.ok).toBe(true);
    if (!finalRead.ok) return;
    expect(new TextDecoder().decode(finalRead.value)).toBe(
      "OggS-good-canonical-bytes",
    );
  });

  test("corrupted chunks quarantine the blob and clean up temp files on rename or hash failure", async () => {
    const mem = createMemoryFs();
    const store = createBlobStore({
      fs: mem.adapter,
      hash: nodeSha256,
      nextTempName: () => "tmp-bad",
    });

    const expected = parseBlobId("0".repeat(64));
    expect(expected.ok).toBe(true);
    if (!expected.ok) return;

    const corrupted = new TextEncoder().encode("corrupted-chunk-bytes");
    const res = await store.putBlob({
      chunks: [corrupted],
      expectedBlobId: expected.value,
    });
    expect(res.ok).toBe(false);
    if (res.ok || res.error.kind !== "quarantined") return;
    expect(res.error.state.status).toBe("Quarantined");
    expect(mem.files.has(blobRelativePath(expected.value))).toBe(false);
    expect(mem.files.has(res.error.state.quarantinePath)).toBe(true);

    const failRenameFs = createMemoryFs({ failRenameToPrefix: "blobs/" });
    const failingStore = createBlobStore({
      fs: failRenameFs.adapter,
      hash: nodeSha256,
      nextTempName: () => "tmp-fail-rename",
    });
    const failed = await failingStore.putBlob({ chunks: [corrupted] });
    expect(failed.ok).toBe(false);
    expect(failRenameFs.files.has(".tmp/tmp-fail-rename")).toBe(false);

    const throwingHash: CryptoHashAdapter = {
      async sha256Hex(): Promise<string> {
        throw new Error("hash engine offline");
      },
    };
    const memHashFail = createMemoryFs();
    const hashFailStore = createBlobStore({
      fs: memHashFail.adapter,
      hash: throwingHash,
      nextTempName: () => "tmp-hash-fail",
    });
    const hashFailed = await hashFailStore.putBlob({ chunks: [corrupted] });
    expect(hashFailed.ok).toBe(false);
    expect(memHashFail.files.has(".tmp/tmp-hash-fail")).toBe(false);
  });

  test("putBlob rejects empty audio payloads", async () => {
    const mem = createMemoryFs();
    const store = createBlobStore({
      fs: mem.adapter,
      hash: nodeSha256,
      nextTempName: () => "tmp-empty",
    });

    const res = await store.putBlob({ chunks: [] });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error.kind).toBe("empty-payload");
    expect(mem.files.size).toBe(0);
  });

  test("blob lifecycle state machine forbids referencing a Quarantined blob", () => {
    const parsed = parseBlobId("a".repeat(64));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const quarantined = transitionBlob(
      { status: "Complete", byteLength: 10, tempPath: ".tmp/1" },
      {
        kind: "quarantine",
        expectedBlobId: parsed.value,
        actualBlobId: parsed.value,
        quarantinePath: `quarantine/sha256/aa/${parsed.value}`,
        reason: "digest-mismatch",
      },
    );
    expect(quarantined.ok).toBe(true);
    if (!quarantined.ok) return;
    expect(quarantined.value.status).toBe("Quarantined");

    const illegalRef = transitionBlob(quarantined.value, { kind: "reference" });
    expect(illegalRef.ok).toBe(false);
  });

  test("waveform peaks quantize deterministically and obey serialize/parse retract law", () => {
    const samples = [0, 0.25, -0.5, 1.0, -1.2, 0.0, 0.1, -0.8];
    const computed = computeWaveformPeaks(samples, 4);
    expect(computed.ok).toBe(true);
    if (!computed.ok) return;

    expect(computed.value.bucketCount).toBe(4);
    expect(computed.value.peaks).toEqual([64, 255, 255, 204]);

    const encoded = serializeWaveformPeaks(computed.value);
    const decoded = parseWaveformPeaks(encoded);
    expect(decoded).toEqual(ok(computed.value));

    expect(computeWaveformPeaks([], 4).ok).toBe(false);
    expect(computeWaveformPeaks([0.1], 0).ok).toBe(false);
    expect(parseWaveformPeaks('{"version":1,"peaks":[300]}').ok).toBe(false);
    expect(parseWaveformPeaks("not-json").ok).toBe(false);

    const nullProtoPeaks: unknown = Object.create(null);
    expect(
      decodeWaveformPeaks({
        version: 1,
        bucketCount: 1,
        peaks: nullProtoPeaks,
      }).ok,
    ).toBe(false);

    const nullProtoArray: unknown = Object.setPrototypeOf([10, 20], null);
    expect(
      decodeWaveformPeaks({
        version: 1,
        bucketCount: 2,
        peaks: nullProtoArray,
      }).ok,
    ).toBe(false);
  });
});
