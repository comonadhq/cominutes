import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  DEFAULT_RECORDING_POLICY,
  VAULT_ARCHIVE_FORMAT,
  VAULT_ARCHIVE_VERSION,
  applySyncOps,
  blobRelativePath,
  computeWaveformPeaks,
  createBlobStore,
  createHlc,
  createPairedDevice,
  createVaultRepository,
  deriveDeviceId,
  emptySyncLogState,
  err,
  exportVault,
  makeOpId,
  materializeVaultState,
  ok,
  parseBlobId,
  parseEd25519PublicKeyHex,
  parseVaultArchive,
  restoreVault,
  restoreVaultFromJson,
  revokeDevice,
  serializeVaultArchive,
  type BlobFsAdapter,
  type BlobIoError,
  type CryptoHashAdapter,
  type RecordingPolicy,
  type Result,
  type SqlAdapter,
  type SqlError,
  type SqlExecutor,
  type SqlParam,
  type SqlRow,
  type SyncOp,
} from "../src/index";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function createMemorySqliteAdapter(): SqlAdapter {
  const db = new Database(":memory:");
  let queueTail: Promise<void> = Promise.resolve();
  const enqueue = <T>(task: () => Promise<T>): Promise<T> => {
    const run = queueTail.then(task, task);
    queueTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
  const toErr = (cause: unknown): SqlError => ({
    kind: "sql-error",
    message: cause instanceof Error ? cause.message : String(cause),
  });
  const direct: SqlExecutor = {
    async exec(sql: string): Promise<Result<void, SqlError>> {
      try {
        db.exec(sql);
        return ok(undefined);
      } catch (cause) {
        return err(toErr(cause));
      }
    },
    async run(
      sql: string,
      params: readonly SqlParam[] = [],
    ): Promise<Result<{ readonly changes: number }, SqlError>> {
      try {
        const info = db.query(sql).run(...params);
        return ok({ changes: info.changes });
      } catch (cause) {
        return err(toErr(cause));
      }
    },
    async get(
      sql: string,
      params: readonly SqlParam[] = [],
    ): Promise<Result<SqlRow | undefined, SqlError>> {
      try {
        const raw: unknown = db.query(sql).get(...params);
        if (raw === null || raw === undefined) return ok(undefined);
        if (!isRecord(raw)) {
          return err({ kind: "sql-error", message: "Row was not an object" });
        }
        return ok(raw);
      } catch (cause) {
        return err(toErr(cause));
      }
    },
    async all(
      sql: string,
      params: readonly SqlParam[] = [],
    ): Promise<Result<readonly SqlRow[], SqlError>> {
      try {
        const raw: unknown = db.query(sql).all(...params);
        if (!Array.isArray(raw)) {
          return err({ kind: "sql-error", message: "Rows were not an array" });
        }
        const rows: SqlRow[] = [];
        for (const item of raw) {
          if (!isRecord(item)) {
            return err({ kind: "sql-error", message: "Row was not an object" });
          }
          rows.push(item);
        }
        return ok(rows);
      } catch (cause) {
        return err(toErr(cause));
      }
    },
  };
  return {
    exec(sql: string) {
      return enqueue(() => direct.exec(sql));
    },
    run(sql: string, params: readonly SqlParam[] = []) {
      return enqueue(() => direct.run(sql, params));
    },
    get(sql: string, params: readonly SqlParam[] = []) {
      return enqueue(() => direct.get(sql, params));
    },
    all(sql: string, params: readonly SqlParam[] = []) {
      return enqueue(() => direct.all(sql, params));
    },
    transaction<A, E>(
      fn: (tx: SqlExecutor) => Promise<Result<A, E>>,
    ): Promise<Result<A, E | SqlError>> {
      return enqueue(async () => {
        try {
          db.exec("BEGIN IMMEDIATE");
        } catch (cause) {
          return err(toErr(cause));
        }
        let active = true;
        const inactiveErr: SqlError = {
          kind: "sql-error",
          message: "Transaction executor is no longer active",
        };
        const tx: SqlExecutor = {
          exec: (s) =>
            active ? direct.exec(s) : Promise.resolve(err(inactiveErr)),
          run: (s, p) =>
            active ? direct.run(s, p) : Promise.resolve(err(inactiveErr)),
          get: (s, p) =>
            active ? direct.get(s, p) : Promise.resolve(err(inactiveErr)),
          all: (s, p) =>
            active ? direct.all(s, p) : Promise.resolve(err(inactiveErr)),
        };
        try {
          const res = await fn(tx);
          active = false;
          if (res.ok) {
            db.exec("COMMIT");
            return res;
          }
          db.exec("ROLLBACK");
          return res;
        } catch (cause) {
          active = false;
          try {
            db.exec("ROLLBACK");
          } catch {
            return err(toErr(cause));
          }
          return err(toErr(cause));
        }
      });
    },
    journalMode(): string {
      return "memory";
    },
    close(): void {
      db.close();
    },
  };
}

function createMemoryFs(): {
  readonly adapter: BlobFsAdapter;
  readonly files: Map<string, Uint8Array>;
} {
  const files = new Map<string, Uint8Array>();
  const adapter: BlobFsAdapter = {
    async writeTemp(
      tempName: string,
      chunks: readonly Uint8Array[],
    ): Promise<Result<string, BlobIoError>> {
      const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
      const merged = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
      }
      const tempPath = `.tmp/${tempName}`;
      files.set(tempPath, merged);
      return ok(tempPath);
    },
    async renameAtomic(
      from: string,
      to: string,
    ): Promise<Result<void, BlobIoError>> {
      const data = files.get(from);
      if (data === undefined) {
        return err({ kind: "io-error", path: from, message: "missing" });
      }
      files.set(to, data);
      files.delete(from);
      return ok(undefined);
    },
    async promoteExclusive(
      from: string,
      to: string,
    ): Promise<Result<void, BlobIoError>> {
      const data = files.get(from);
      if (data === undefined) {
        return err({ kind: "io-error", path: from, message: "missing" });
      }
      if (files.has(to)) {
        return err({ kind: "already-exists", path: to });
      }
      files.set(to, data);
      files.delete(from);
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
  return { adapter, files };
}

const sha256Adapter: CryptoHashAdapter = {
  async sha256Hex(chunks: readonly Uint8Array[]): Promise<string> {
    const hasher = createHash("sha256");
    for (const chunk of chunks) {
      hasher.update(chunk);
    }
    return hasher.digest("hex");
  },
};

function createTestVault() {
  const memFs = createMemoryFs();
  let seq = 0;
  const blobStore = createBlobStore({
    fs: memFs.adapter,
    hash: sha256Adapter,
    nextTempName: () => `tmp-${++seq}`,
  });
  const sql = createMemorySqliteAdapter();
  const repository = createVaultRepository(sql);
  return { memFs, blobStore, sql, repository };
}

describe("Vault export and restore engine (I2.9, A3) [control:vault-export-restore]", () => {
  test("exports and restores verified blobs, orthogonal policies, waveform peaks, transcripts, FTS5, devices and sync log identically with hosted services disabled", async () => {
    const source = createTestVault();
    const target = createTestVault();
    try {
      expect((await source.repository.initialize()).ok).toBe(true);

      const binaryBytesAllValues = new Uint8Array(257);
      for (let i = 0; i < binaryBytesAllValues.length; i++) {
        binaryBytesAllValues[i] = i & 0xff;
      }
      const bytesLenMod1 = new Uint8Array([0x4f, 0x67, 0x67, 0x53]);
      const bytesLenMod2 = new Uint8Array([0x4f, 0x67, 0x67, 0x53, 0x01]);

      const blob1 = await source.blobStore.putBlob({
        chunks: [binaryBytesAllValues],
      });
      const blob2 = await source.blobStore.putBlob({ chunks: [bytesLenMod1] });
      const blobUnreferenced = await source.blobStore.putBlob({
        chunks: [bytesLenMod2],
      });
      expect(blob1.ok && blob2.ok && blobUnreferenced.ok).toBe(true);
      if (!blob1.ok || !blob2.ok || !blobUnreferenced.ok) return;

      expect(
        (await source.repository.recordBlob(blob1.value, 1_700_000_000_000)).ok,
      ).toBe(true);
      expect(
        (await source.repository.recordBlob(blob2.value, 1_700_000_000_100)).ok,
      ).toBe(true);
      expect(
        (
          await source.repository.recordBlob(
            blobUnreferenced.value,
            1_700_000_000_200,
          )
        ).ok,
      ).toBe(true);

      const fakeExpected = parseBlobId("e".repeat(64));
      expect(fakeExpected.ok).toBe(true);
      if (!fakeExpected.ok) return;
      const quarantinedRes = await source.blobStore.putBlob({
        chunks: [new TextEncoder().encode("corrupt-source-chunk")],
        expectedBlobId: fakeExpected.value,
      });
      expect(quarantinedRes.ok).toBe(false);
      if (quarantinedRes.ok || quarantinedRes.error.kind !== "quarantined") {
        return;
      }
      expect(
        (
          await source.repository.recordQuarantinedBlob(
            quarantinedRes.error.state,
            20,
            1_700_000_000_300,
          )
        ).ok,
      ).toBe(true);

      const hubPolicy: RecordingPolicy = {
        inference: { audio: "LocalOnly", text: "CloudAllowed" },
        visibility: "HubMcpOnly",
      };
      expect(
        (
          await source.repository.createRecording({
            recordingId: "rec-001",
            title: "Board sync",
            source: "desktop_macos",
            policy: DEFAULT_RECORDING_POLICY,
            durationMs: 90_000,
            createdAtMs: 1_700_000_000_000,
          })
        ).ok,
      ).toBe(true);
      expect(
        (
          await source.repository.updateRecordingPolicy("rec-001", hubPolicy, {
            expectedPolicyVersion: 1,
            updatedAtMs: 1_700_000_005_000,
          })
        ).ok,
      ).toBe(true);

      const peaks = computeWaveformPeaks([0.2, -0.8, 0.4, 1.0], 4);
      expect(peaks.ok).toBe(true);
      if (!peaks.ok) return;

      expect(
        (
          await source.repository.attachTrack({
            recordingId: "rec-001",
            trackRole: "local_mic",
            blobId: blob1.value.blobId,
            waveformPeaks: peaks.value,
          })
        ).ok,
      ).toBe(true);
      expect(
        (
          await source.repository.attachTrack({
            recordingId: "rec-001",
            trackRole: "system_audio",
            blobId: blob2.value.blobId,
          })
        ).ok,
      ).toBe(true);

      expect(
        (
          await source.repository.upsertTranscriptSegments("rec-001", [
            {
              segmentId: "seg-1",
              trackRole: "local_mic",
              speakerLabel: "Owner",
              startMs: 0,
              endMs: 1500,
              text: "Offline causal vault export must verify every digest.",
              revision: 1,
            },
            {
              segmentId: "seg-2",
              trackRole: "system_audio",
              startMs: 1600,
              endMs: 3200,
              text: "Hosted services stay disabled during local restore.",
              revision: 2,
            },
          ])
        ).ok,
      ).toBe(true);

      const key1 = parseEd25519PublicKeyHex("1a".repeat(32));
      const key2 = parseEd25519PublicKeyHex("2b".repeat(32));
      expect(key1.ok && key2.ok).toBe(true);
      if (!key1.ok || !key2.ok) return;

      const dev1Id = await deriveDeviceId(key1.value, sha256Adapter);
      const dev2Id = await deriveDeviceId(key2.value, sha256Adapter);
      expect(dev1Id.ok && dev2Id.ok).toBe(true);
      if (!dev1Id.ok || !dev2Id.ok) return;

      const paired1 = await createPairedDevice({
        deviceId: dev1Id.value,
        label: "Studio Mac",
        publicKeyHex: key1.value,
        createdAtMs: 1_700_000_000_000,
        hash: sha256Adapter,
      });
      const paired2 = await createPairedDevice({
        deviceId: dev2Id.value,
        label: "Old Phone",
        publicKeyHex: key2.value,
        createdAtMs: 1_700_000_000_500,
        hash: sha256Adapter,
      });
      expect(paired1.ok && paired2.ok).toBe(true);
      if (!paired1.ok || !paired2.ok) return;

      expect((await source.repository.registerDevice(paired1.value)).ok).toBe(
        true,
      );
      expect((await source.repository.registerDevice(paired2.value)).ok).toBe(
        true,
      );
      const revoked2 = revokeDevice(
        paired2.value,
        1_700_000_010_000,
        "lost-device",
      );
      expect((await source.repository.revokeDevice(revoked2)).ok).toBe(true);

      const op1Id = makeOpId(dev1Id.value, 1);
      const op2Id = makeOpId(dev1Id.value, 2);
      const hlc1 = createHlc(dev1Id.value, 1_700_000_000_000, 0);
      const hlc2 = createHlc(dev1Id.value, 1_700_000_005_000, 0);
      expect(op1Id.ok && op2Id.ok && hlc1.ok && hlc2.ok).toBe(true);
      if (!op1Id.ok || !op2Id.ok || !hlc1.ok || !hlc2.ok) return;

      const op1: SyncOp = {
        kind: "CreateRecording",
        opId: op1Id.value,
        hlc: hlc1.value,
        deps: [],
        recordingId: "rec-001",
        title: "Board sync",
        source: "desktop_macos",
        policy: DEFAULT_RECORDING_POLICY,
        durationMs: 90_000,
        createdAtMs: 1_700_000_000_000,
      };
      const op2: SyncOp = {
        kind: "SetRecordingPolicy",
        opId: op2Id.value,
        hlc: hlc2.value,
        deps: [op1Id.value],
        recordingId: "rec-001",
        policy: hubPolicy,
      };
      const ops: readonly SyncOp[] = [op1, op2];

      const firstInsert = await source.repository.appendSyncOp(op1);
      expect(firstInsert).toEqual(ok({ inserted: true }));
      const replayInsert = await source.repository.appendSyncOp(op1);
      expect(replayInsert).toEqual(ok({ inserted: false }));
      const batchInsert = await source.repository.appendSyncOps(ops);
      expect(batchInsert).toEqual(ok({ insertedCount: 1 }));

      const exportedRes = await exportVault({
        blobStore: source.blobStore,
        repository: source.repository,
        hash: sha256Adapter,
        exportedAtMs: 1_700_000_020_000,
      });
      expect(exportedRes.ok).toBe(true);
      if (!exportedRes.ok) return;

      const archive = exportedRes.value;
      expect(archive.format).toBe(VAULT_ARCHIVE_FORMAT);
      expect(archive.version).toBe(VAULT_ARCHIVE_VERSION);
      expect(archive.hostedServicesEnabled).toBe(false);
      expect(archive.manifest.blobCount).toBe(3);
      expect(archive.payload.blobs.length).toBe(3);
      expect(
        archive.manifest.blobIds.includes(
          quarantinedRes.error.state.actualBlobId,
        ),
      ).toBe(false);

      const serialized = serializeVaultArchive(archive);
      const reparsed = parseVaultArchive(serialized);
      expect(reparsed).toEqual(ok(archive));

      const restoredRes = await restoreVaultFromJson(serialized, {
        blobStore: target.blobStore,
        repository: target.repository,
        hash: sha256Adapter,
        restoredAtMs: 1_700_000_030_000,
      });
      expect(restoredRes.ok).toBe(true);
      if (!restoredRes.ok) return;

      expect(restoredRes.value.blobCount).toBe(3);
      expect(restoredRes.value.recordingCount).toBe(1);
      expect(restoredRes.value.transcriptSegmentCount).toBe(2);
      expect(restoredRes.value.deviceCount).toBe(2);
      expect(restoredRes.value.syncOpCount).toBe(2);
      expect(materializeVaultState(restoredRes.value.syncLog)).toEqual(
        materializeVaultState(applySyncOps(emptySyncLogState(), ops)),
      );

      for (const blobId of archive.manifest.blobIds) {
        const srcBytes = await source.blobStore.getVerifiedBlob(blobId);
        const dstBytes = await target.blobStore.getVerifiedBlob(blobId);
        expect(srcBytes.ok && dstBytes.ok).toBe(true);
        if (!srcBytes.ok || !dstBytes.ok) return;
        expect(dstBytes.value).toEqual(srcBytes.value);
      }

      const srcHits = await source.repository.searchTranscripts({
        text: "offline digest",
        limit: 10,
      });
      const dstHits = await target.repository.searchTranscripts({
        text: "offline digest",
        limit: 10,
      });
      expect(dstHits).toEqual(srcHits);

      const reExported = await exportVault({
        blobStore: target.blobStore,
        repository: target.repository,
        hash: sha256Adapter,
        exportedAtMs: 1_700_000_020_000,
      });
      expect(reExported.ok).toBe(true);
      if (!reExported.ok) return;
      expect(serializeVaultArchive(reExported.value)).toBe(serialized);
    } finally {
      source.sql.close();
      target.sql.close();
    }
  });

  test("aborts restore and quarantines corrupt blob when archive blob bytes are tampered", async () => {
    const source = createTestVault();
    const target = createTestVault();
    try {
      expect((await source.repository.initialize()).ok).toBe(true);
      const blob = await source.blobStore.putBlob({
        chunks: [new TextEncoder().encode("OggS-authentic-audio-stream")],
      });
      expect(blob.ok).toBe(true);
      if (!blob.ok) return;

      expect(
        (await source.repository.recordBlob(blob.value, 1_700_000_000_000)).ok,
      ).toBe(true);
      expect(
        (
          await source.repository.createRecording({
            recordingId: "rec-tamper",
            title: "Confidential meeting",
            source: "desktop_macos",
            durationMs: 10_000,
            createdAtMs: 1_700_000_000_000,
          })
        ).ok,
      ).toBe(true);
      expect(
        (
          await source.repository.attachTrack({
            recordingId: "rec-tamper",
            trackRole: "local_mic",
            blobId: blob.value.blobId,
          })
        ).ok,
      ).toBe(true);

      const exported = await exportVault({
        blobStore: source.blobStore,
        repository: source.repository,
        hash: sha256Adapter,
        exportedAtMs: 1_700_000_010_000,
      });
      expect(exported.ok).toBe(true);
      if (!exported.ok) return;

      const firstBlob = exported.value.payload.blobs[0];
      expect(firstBlob).toBeDefined();
      if (firstBlob === undefined) return;

      const tamperedArchive = {
        ...exported.value,
        payload: {
          ...exported.value.payload,
          blobs: [
            {
              ...firstBlob,
              bytesBase64: "VGFtcGVyZWQtYXVkaW8tcGF5bG9hZA==",
            },
          ],
        },
      };

      const restored = await restoreVault(tamperedArchive, {
        blobStore: target.blobStore,
        repository: target.repository,
        hash: sha256Adapter,
        restoredAtMs: 1_700_000_020_000,
      });
      expect(restored.ok).toBe(false);
      if (restored.ok) return;
      expect(restored.error.kind).toBe("blob-tampered");
      if (restored.error.kind !== "blob-tampered") return;

      expect(restored.error.expectedBlobId).toBe(blob.value.blobId);
      expect(restored.error.quarantined.status).toBe("Quarantined");
      expect(target.memFs.files.has(blobRelativePath(blob.value.blobId))).toBe(
        false,
      );
      expect(
        target.memFs.files.has(restored.error.quarantined.quarantinePath),
      ).toBe(true);

      const targetRecordings = await target.repository.listRecordings();
      expect(targetRecordings).toEqual(ok([]));
      const targetBlobs = await target.repository.listBlobs();
      expect(targetBlobs).toEqual(ok([]));
      const quarantineEvents =
        await target.repository.listBlobQuarantineEvents();
      expect(quarantineEvents.ok).toBe(true);
      if (!quarantineEvents.ok) return;
      expect(quarantineEvents.value.length).toBe(1);
      expect(quarantineEvents.value[0]?.expectedBlobId).toBe(blob.value.blobId);
      expect(quarantineEvents.value[0]?.reason).toBe("digest-mismatch");
    } finally {
      source.sql.close();
      target.sql.close();
    }
  });

  test("aborts restore on metadata tampering without writing any blobs or rows", async () => {
    const source = createTestVault();
    const target = createTestVault();
    try {
      expect((await source.repository.initialize()).ok).toBe(true);
      const blob = await source.blobStore.putBlob({
        chunks: [new TextEncoder().encode("OggS-local-only-recording")],
      });
      expect(blob.ok).toBe(true);
      if (!blob.ok) return;

      expect(
        (await source.repository.recordBlob(blob.value, 1_700_000_000_000)).ok,
      ).toBe(true);
      expect(
        (
          await source.repository.createRecording({
            recordingId: "rec-local",
            title: "Private notes",
            source: "desktop_macos",
            policy: DEFAULT_RECORDING_POLICY,
            durationMs: 5_000,
            createdAtMs: 1_700_000_000_000,
          })
        ).ok,
      ).toBe(true);

      const exported = await exportVault({
        blobStore: source.blobStore,
        repository: source.repository,
        hash: sha256Adapter,
        exportedAtMs: 1_700_000_005_000,
      });
      expect(exported.ok).toBe(true);
      if (!exported.ok) return;

      const raw = serializeVaultArchive(exported.value);
      const tamperedRaw = raw.replace(
        '"audio":"LocalOnly"',
        '"audio":"CloudAllowed"',
      );
      expect(tamperedRaw).not.toBe(raw);

      const restored = await restoreVaultFromJson(tamperedRaw, {
        blobStore: target.blobStore,
        repository: target.repository,
        hash: sha256Adapter,
        restoredAtMs: 1_700_000_010_000,
      });
      expect(restored.ok).toBe(false);
      if (restored.ok) return;
      expect(restored.error.kind).toBe("manifest-tampered");
      expect(target.memFs.files.size).toBe(0);
      expect(await target.repository.listRecordings()).toEqual(ok([]));
    } finally {
      source.sql.close();
      target.sql.close();
    }
  });

  test("rejects export when a verified source blob was silently corrupted on disk", async () => {
    const source = createTestVault();
    try {
      expect((await source.repository.initialize()).ok).toBe(true);
      const blob = await source.blobStore.putBlob({
        chunks: [new TextEncoder().encode("OggS-original-bytes")],
      });
      expect(blob.ok).toBe(true);
      if (!blob.ok) return;
      expect(
        (await source.repository.recordBlob(blob.value, 1_700_000_000_000)).ok,
      ).toBe(true);

      source.memFs.files.set(
        blob.value.relativePath,
        new TextEncoder().encode("OggS-silent-bitflip"),
      );

      const exported = await exportVault({
        blobStore: source.blobStore,
        repository: source.repository,
        hash: sha256Adapter,
        exportedAtMs: 1_700_000_005_000,
      });
      expect(exported.ok).toBe(false);
      if (exported.ok) return;
      expect(exported.error.kind).toBe("blob-store-error");
    } finally {
      source.sql.close();
    }
  });

  test("enforces sync_ops SQLite constraints and rejects malformed, incomplete, or non-empty target restores", async () => {
    const source = createTestVault();
    const target = createTestVault();
    try {
      expect((await source.repository.initialize()).ok).toBe(true);
      expect((await target.repository.initialize()).ok).toBe(true);

      const badSeq = await source.sql.run(
        `INSERT INTO sync_ops
           (device_id, seq, op_id, hlc_wall_ms, hlc_counter, hlc_device_id, kind, recording_id, deps_json, op_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          "dev_00000000000000000000000000000001",
          0,
          "dev_00000000000000000000000000000001:0",
          1000,
          0,
          "dev_00000000000000000000000000000001",
          "DeleteRecording",
          "rec-x",
          "[]",
          "{}",
        ],
      );
      expect(badSeq.ok).toBe(false);

      const badOpIdMismatch = await source.sql.run(
        `INSERT INTO sync_ops
           (device_id, seq, op_id, hlc_wall_ms, hlc_counter, hlc_device_id, kind, recording_id, deps_json, op_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          "dev_00000000000000000000000000000001",
          1,
          "dev_00000000000000000000000000000001:99",
          1000,
          0,
          "dev_00000000000000000000000000000001",
          "DeleteRecording",
          "rec-x",
          "[]",
          "{}",
        ],
      );
      expect(badOpIdMismatch.ok).toBe(false);

      expect(parseVaultArchive("{bad").ok).toBe(false);
      expect(parseVaultArchive("{}").ok).toBe(false);

      const exported = await exportVault({
        blobStore: source.blobStore,
        repository: source.repository,
        hash: sha256Adapter,
        exportedAtMs: 1_700_000_005_000,
      });
      expect(exported.ok).toBe(true);
      if (!exported.ok) return;

      const hostedEnabledRaw = serializeVaultArchive(exported.value).replace(
        '"hostedServicesEnabled":false',
        '"hostedServicesEnabled":true',
      );
      expect(parseVaultArchive(hostedEnabledRaw).ok).toBe(false);

      expect(
        (
          await target.repository.createRecording({
            recordingId: "rec-existing",
            title: "Existing recording",
            source: "import",
            durationMs: 1000,
            createdAtMs: 1_700_000_000_000,
          })
        ).ok,
      ).toBe(true);

      const nonEmptyRes = await restoreVault(exported.value, {
        blobStore: target.blobStore,
        repository: target.repository,
        hash: sha256Adapter,
        restoredAtMs: 1_700_000_010_000,
      });
      expect(nonEmptyRes).toEqual(err({ kind: "target-vault-not-empty" }));
    } finally {
      source.sql.close();
      target.sql.close();
    }
  });

  test("failed restore rolls back atomically without resurrecting a revoked device as Paired or leaking blobs", async () => {
    const source = createTestVault();
    const targetMemFs = createMemoryFs();
    const targetRawSql = createMemorySqliteAdapter();
    try {
      expect((await source.repository.initialize()).ok).toBe(true);
      const blob = await source.blobStore.putBlob({
        chunks: [new TextEncoder().encode("OggS-atomic-restore-audio")],
      });
      expect(blob.ok).toBe(true);
      if (!blob.ok) return;
      expect(
        (await source.repository.recordBlob(blob.value, 1_700_000_000_000)).ok,
      ).toBe(true);
      expect(
        (
          await source.repository.createRecording({
            recordingId: "rec-atomic",
            title: "Atomic restore",
            source: "desktop_macos",
            durationMs: 5000,
            createdAtMs: 1_700_000_000_000,
          })
        ).ok,
      ).toBe(true);
      expect(
        (
          await source.repository.attachTrack({
            recordingId: "rec-atomic",
            trackRole: "local_mic",
            blobId: blob.value.blobId,
          })
        ).ok,
      ).toBe(true);

      const key1 = parseEd25519PublicKeyHex("aa".repeat(32));
      const key2 = parseEd25519PublicKeyHex("bb".repeat(32));
      expect(key1.ok && key2.ok).toBe(true);
      if (!key1.ok || !key2.ok) return;
      const dev1Id = await deriveDeviceId(key1.value, sha256Adapter);
      const dev2Id = await deriveDeviceId(key2.value, sha256Adapter);
      expect(dev1Id.ok && dev2Id.ok).toBe(true);
      if (!dev1Id.ok || !dev2Id.ok) return;

      const paired1 = await createPairedDevice({
        deviceId: dev1Id.value,
        label: "Active Mac",
        publicKeyHex: key1.value,
        createdAtMs: 1_700_000_000_000,
        hash: sha256Adapter,
      });
      const paired2 = await createPairedDevice({
        deviceId: dev2Id.value,
        label: "Revoked Phone",
        publicKeyHex: key2.value,
        createdAtMs: 1_700_000_000_100,
        hash: sha256Adapter,
      });
      expect(paired1.ok && paired2.ok).toBe(true);
      if (!paired1.ok || !paired2.ok) return;

      expect((await source.repository.registerDevice(paired1.value)).ok).toBe(
        true,
      );
      expect((await source.repository.registerDevice(paired2.value)).ok).toBe(
        true,
      );
      expect(
        (
          await source.repository.revokeDevice(
            revokeDevice(paired2.value, 1_700_000_001_000, "compromised"),
          )
        ).ok,
      ).toBe(true);

      const exported = await exportVault({
        blobStore: source.blobStore,
        repository: source.repository,
        hash: sha256Adapter,
        exportedAtMs: 1_700_000_010_000,
      });
      expect(exported.ok).toBe(true);
      if (!exported.ok) return;

      let failDeviceInsert = true;
      let deviceWrites = 0;
      const failingSql: SqlAdapter = {
        ...targetRawSql,
        async transaction(fn) {
          return targetRawSql.transaction(async (tx) => {
            const wrappedTx: SqlExecutor = {
              ...tx,
              async run(sql, params) {
                if (
                  failDeviceInsert &&
                  (sql.includes("INTO devices") ||
                    sql.includes("UPDATE devices"))
                ) {
                  deviceWrites++;
                  if (deviceWrites >= 2) {
                    return err({
                      kind: "sql-error",
                      message: "injected failure during device restore",
                    });
                  }
                }
                return tx.run(sql, params);
              },
            };
            return fn(wrappedTx);
          });
        },
      };

      let tmpSeq = 0;
      const targetBlobStore = createBlobStore({
        fs: targetMemFs.adapter,
        hash: sha256Adapter,
        nextTempName: () => `tmp-fail-${++tmpSeq}`,
      });
      const targetRepo = createVaultRepository(failingSql);

      const failedRestore = await restoreVault(exported.value, {
        blobStore: targetBlobStore,
        repository: targetRepo,
        hash: sha256Adapter,
        restoredAtMs: 1_700_000_020_000,
      });
      expect(failedRestore.ok).toBe(false);

      const verifyRepo = createVaultRepository(targetRawSql);
      expect(await verifyRepo.listDevices()).toEqual(ok([]));
      expect(await verifyRepo.listRecordings()).toEqual(ok([]));
      expect(await verifyRepo.listBlobs()).toEqual(ok([]));
      expect(targetMemFs.files.size).toBe(0);

      failDeviceInsert = false;
      const retryRestore = await restoreVault(exported.value, {
        blobStore: targetBlobStore,
        repository: verifyRepo,
        hash: sha256Adapter,
        restoredAtMs: 1_700_000_025_000,
      });
      expect(retryRestore.ok).toBe(true);
      const devicesAfterRetry = await verifyRepo.listDevices();
      expect(devicesAfterRetry.ok).toBe(true);
      if (!devicesAfterRetry.ok) return;
      expect(devicesAfterRetry.value.map((d) => d.status)).toEqual([
        "Paired",
        "Revoked",
      ]);
    } finally {
      source.sql.close();
      targetRawSql.close();
    }
  });

  test("rejects restore when corrupt bytes exist at target canonical blob path", async () => {
    const source = createTestVault();
    const target = createTestVault();
    try {
      expect((await source.repository.initialize()).ok).toBe(true);
      const blob = await source.blobStore.putBlob({
        chunks: [new TextEncoder().encode("OggS-clean-source-bytes")],
      });
      expect(blob.ok).toBe(true);
      if (!blob.ok) return;
      expect(
        (await source.repository.recordBlob(blob.value, 1_700_000_000_000)).ok,
      ).toBe(true);

      const exported = await exportVault({
        blobStore: source.blobStore,
        repository: source.repository,
        hash: sha256Adapter,
        exportedAtMs: 1_700_000_010_000,
      });
      expect(exported.ok).toBe(true);
      if (!exported.ok) return;

      target.memFs.files.set(
        blobRelativePath(blob.value.blobId),
        new TextEncoder().encode("CORRUPT-DEST-BYTES"),
      );

      const res = await restoreVault(exported.value, {
        blobStore: target.blobStore,
        repository: target.repository,
        hash: sha256Adapter,
        restoredAtMs: 1_700_000_020_000,
      });
      expect(res).toEqual(
        err({ kind: "target-blob-corrupt", blobId: blob.value.blobId }),
      );
      expect(await target.repository.listBlobs()).toEqual(ok([]));
    } finally {
      source.sql.close();
      target.sql.close();
    }
  });

  test("export reads inside a single snapshot transaction and rejects quarantined referenced blobs", async () => {
    const source = createTestVault();
    try {
      expect((await source.repository.initialize()).ok).toBe(true);
      const blob1 = await source.blobStore.putBlob({
        chunks: [new TextEncoder().encode("OggS-snap-1")],
      });
      expect(blob1.ok).toBe(true);
      if (!blob1.ok) return;

      expect(
        (await source.repository.recordBlob(blob1.value, 1_700_000_000_000)).ok,
      ).toBe(true);
      expect(
        (
          await source.repository.createRecording({
            recordingId: "rec-snap",
            title: "Snapshot test",
            source: "desktop_macos",
            durationMs: 1000,
            createdAtMs: 1_700_000_000_000,
          })
        ).ok,
      ).toBe(true);
      expect(
        (
          await source.repository.attachTrack({
            recordingId: "rec-snap",
            trackRole: "local_mic",
            blobId: blob1.value.blobId,
          })
        ).ok,
      ).toBe(true);

      let inTx = false;
      let selectsOutsideTx = 0;
      const observingSql: SqlAdapter = {
        ...source.sql,
        async transaction(fn) {
          inTx = true;
          try {
            return await source.sql.transaction(fn);
          } finally {
            inTx = false;
          }
        },
        async all(sql, params) {
          if (!inTx) selectsOutsideTx++;
          return source.sql.all(sql, params);
        },
      };
      const observingRepo = createVaultRepository(observingSql);
      const snapExport = await exportVault({
        blobStore: source.blobStore,
        repository: observingRepo,
        hash: sha256Adapter,
        exportedAtMs: 1_700_000_010_000,
      });
      expect(snapExport.ok).toBe(true);
      expect(selectsOutsideTx).toBe(0);

      const blockedQuarantine = await source.sql.run(
        `UPDATE blobs SET status = 'Quarantined' WHERE blob_id = ?`,
        [blob1.value.blobId],
      );
      expect(blockedQuarantine.ok).toBe(false);

      expect(
        (
          await source.sql.exec(
            `DROP TRIGGER forbid_quarantine_referenced_blob`,
          )
        ).ok,
      ).toBe(true);
      expect(
        (
          await source.sql.run(
            `UPDATE blobs SET status = 'Quarantined' WHERE blob_id = ?`,
            [blob1.value.blobId],
          )
        ).ok,
      ).toBe(true);

      const brokenExport = await exportVault({
        blobStore: source.blobStore,
        repository: source.repository,
        hash: sha256Adapter,
        exportedAtMs: 1_700_000_020_000,
      });
      expect(brokenExport).toEqual(
        err({
          kind: "missing-referenced-blob",
          recordingId: "rec-snap",
          blobId: blob1.value.blobId,
        }),
      );
    } finally {
      source.sql.close();
    }
  });

  test("reconciles causal DeleteRecording tombstones so tombstoned recordings and transcripts do not survive restore", async () => {
    const source = createTestVault();
    const target = createTestVault();
    try {
      expect((await source.repository.initialize()).ok).toBe(true);
      const key = parseEd25519PublicKeyHex("cc".repeat(32));
      expect(key.ok).toBe(true);
      if (!key.ok) return;
      const devIdRes = await deriveDeviceId(key.value, sha256Adapter);
      expect(devIdRes.ok).toBe(true);
      if (!devIdRes.ok) return;

      expect(
        (
          await source.repository.createRecording({
            recordingId: "rec-tomb",
            title: "Deleted secret meeting",
            source: "desktop_macos",
            durationMs: 2000,
            createdAtMs: 1_700_000_000_000,
          })
        ).ok,
      ).toBe(true);
      expect(
        (
          await source.repository.upsertTranscriptSegments("rec-tomb", [
            {
              segmentId: "seg-tomb-1",
              trackRole: "local_mic",
              startMs: 0,
              endMs: 1000,
              text: "Tombstoned phrase quantumzebra must never appear after restore.",
              revision: 1,
            },
          ])
        ).ok,
      ).toBe(true);

      const op1Id = makeOpId(devIdRes.value, 1);
      const op2Id = makeOpId(devIdRes.value, 2);
      const hlc1 = createHlc(devIdRes.value, 1_700_000_000_000, 0);
      const hlc2 = createHlc(devIdRes.value, 1_700_000_005_000, 0);
      expect(op1Id.ok && op2Id.ok && hlc1.ok && hlc2.ok).toBe(true);
      if (!op1Id.ok || !op2Id.ok || !hlc1.ok || !hlc2.ok) return;

      expect(
        (
          await source.repository.appendSyncOps([
            {
              kind: "CreateRecording",
              opId: op1Id.value,
              hlc: hlc1.value,
              deps: [],
              recordingId: "rec-tomb",
              title: "Deleted secret meeting",
              source: "desktop_macos",
              policy: DEFAULT_RECORDING_POLICY,
              durationMs: 2000,
              createdAtMs: 1_700_000_000_000,
            },
            {
              kind: "DeleteRecording",
              opId: op2Id.value,
              hlc: hlc2.value,
              deps: [op1Id.value],
              recordingId: "rec-tomb",
            },
          ])
        ).ok,
      ).toBe(true);

      const exported = await exportVault({
        blobStore: source.blobStore,
        repository: source.repository,
        hash: sha256Adapter,
        exportedAtMs: 1_700_000_010_000,
      });
      expect(exported.ok).toBe(true);
      if (!exported.ok) return;

      const restored = await restoreVault(exported.value, {
        blobStore: target.blobStore,
        repository: target.repository,
        hash: sha256Adapter,
        restoredAtMs: 1_700_000_020_000,
      });
      expect(restored.ok).toBe(true);
      if (!restored.ok) return;

      expect(await target.repository.listRecordings()).toEqual(ok([]));
      expect(await target.repository.listTranscriptSegments()).toEqual(ok([]));
      expect(
        await target.repository.searchTranscripts({
          text: "quantumzebra",
          limit: 10,
        }),
      ).toEqual(ok([]));
      expect(
        materializeVaultState(restored.value.syncLog).tombstones["rec-tomb"],
      ).toBeDefined();
    } finally {
      source.sql.close();
      target.sql.close();
    }
  });

  test("rejects conflicting same-OpId payloads, fractional counters, tampered ordering columns, and mismatched HLC device IDs in SQLite", async () => {
    const vault = createTestVault();
    try {
      expect((await vault.repository.initialize()).ok).toBe(true);
      const keyA = parseEd25519PublicKeyHex("11".repeat(32));
      const keyB = parseEd25519PublicKeyHex("22".repeat(32));
      expect(keyA.ok && keyB.ok).toBe(true);
      if (!keyA.ok || !keyB.ok) return;
      const devA = await deriveDeviceId(keyA.value, sha256Adapter);
      const devB = await deriveDeviceId(keyB.value, sha256Adapter);
      expect(devA.ok && devB.ok).toBe(true);
      if (!devA.ok || !devB.ok) return;

      const opId = makeOpId(devA.value, 1);
      const hlcA = createHlc(devA.value, 1000, 0);
      const hlcB = createHlc(devB.value, 1000, 0);
      expect(opId.ok && hlcA.ok && hlcB.ok).toBe(true);
      if (!opId.ok || !hlcA.ok || !hlcB.ok) return;

      const mismatchedDeviceOp: SyncOp = {
        kind: "SetRecordingTitle",
        opId: opId.value,
        hlc: hlcB.value,
        deps: [],
        recordingId: "rec-1",
        title: "Wrong hlc device",
      };
      const badDeviceRes =
        await vault.repository.appendSyncOp(mismatchedDeviceOp);
      expect(badDeviceRes.ok).toBe(false);

      const opOriginal: SyncOp = {
        kind: "SetRecordingTitle",
        opId: opId.value,
        hlc: hlcA.value,
        deps: [],
        recordingId: "rec-1",
        title: "Original title",
      };
      const opConflicting: SyncOp = {
        kind: "SetRecordingTitle",
        opId: opId.value,
        hlc: hlcA.value,
        deps: [],
        recordingId: "rec-1",
        title: "Conflicting title",
      };

      expect(await vault.repository.appendSyncOp(opOriginal)).toEqual(
        ok({ inserted: true }),
      );
      expect(await vault.repository.appendSyncOp(opOriginal)).toEqual(
        ok({ inserted: false }),
      );
      const conflictRes = await vault.repository.appendSyncOp(opConflicting);
      expect(conflictRes).toEqual(
        err({ kind: "sync-op-conflict", opId: opId.value }),
      );

      const conflictingLog = applySyncOps(emptySyncLogState(), [opConflicting]);
      const conflictExport = await exportVault({
        blobStore: vault.blobStore,
        repository: vault.repository,
        hash: sha256Adapter,
        exportedAtMs: 1_700_000_010_000,
        syncLog: conflictingLog,
      });
      expect(conflictExport).toEqual(
        err({ kind: "sync-op-conflict", opId: opId.value }),
      );

      const fractionalCounter = await vault.sql.run(
        `INSERT INTO sync_ops
           (device_id, seq, op_id, hlc_wall_ms, hlc_counter, hlc_device_id, kind, recording_id, deps_json, op_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          devA.value,
          2,
          `${devA.value}:2`,
          1000,
          0.5,
          devA.value,
          "DeleteRecording",
          "rec-1",
          "[]",
          "{}",
        ],
      );
      expect(fractionalCounter.ok).toBe(false);

      expect(
        (
          await vault.sql.run(
            `UPDATE sync_ops SET hlc_wall_ms = 9999 WHERE op_id = ?`,
            [opId.value],
          )
        ).ok,
      ).toBe(true);
      const tamperedRead = await vault.repository.listSyncOps();
      expect(tamperedRead.ok).toBe(false);
      if (tamperedRead.ok) return;
      expect(tamperedRead.error.kind).toBe("corrupt-row");
    } finally {
      vault.sql.close();
    }
  });

  test("authenticates full envelope metadata and validates hostedServicesEnabled in direct restoreVault", async () => {
    const source = createTestVault();
    const target1 = createTestVault();
    const target2 = createTestVault();
    try {
      expect((await source.repository.initialize()).ok).toBe(true);
      const exported = await exportVault({
        blobStore: source.blobStore,
        repository: source.repository,
        hash: sha256Adapter,
        exportedAtMs: 1_700_000_010_000,
      });
      expect(exported.ok).toBe(true);
      if (!exported.ok) return;

      const tamperedTime = {
        ...exported.value,
        exportedAtMs: 1_700_000_999_999,
      };
      const timeRes = await restoreVault(tamperedTime, {
        blobStore: target1.blobStore,
        repository: target1.repository,
        hash: sha256Adapter,
        restoredAtMs: 1_700_000_020_000,
      });
      expect(timeRes.ok).toBe(false);
      if (timeRes.ok) return;
      expect(timeRes.error.kind).toBe("manifest-tampered");

      const hostedEnabledCandidate = {
        ...exported.value,
        hostedServicesEnabled: true,
      };
      const hostedRes = await restoreVault(hostedEnabledCandidate, {
        blobStore: target2.blobStore,
        repository: target2.repository,
        hash: sha256Adapter,
        restoredAtMs: 1_700_000_020_000,
      });
      expect(hostedRes.ok).toBe(false);
      if (hostedRes.ok) return;
      expect(hostedRes.error.kind).toBe("invalid-archive");
    } finally {
      source.sql.close();
      target1.sql.close();
      target2.sql.close();
    }
  });

  test("preserves exact blob status parity after track replacement and deterministic FTS5 tie-breaking after restore", async () => {
    const source = createTestVault();
    const target = createTestVault();
    try {
      expect((await source.repository.initialize()).ok).toBe(true);
      const blobA = await source.blobStore.putBlob({
        chunks: [new TextEncoder().encode("OggS-track-blob-A")],
      });
      const blobB = await source.blobStore.putBlob({
        chunks: [new TextEncoder().encode("OggS-track-blob-B")],
      });
      expect(blobA.ok && blobB.ok).toBe(true);
      if (!blobA.ok || !blobB.ok) return;

      expect(
        (await source.repository.recordBlob(blobA.value, 1_700_000_000_000)).ok,
      ).toBe(true);
      expect(
        (await source.repository.recordBlob(blobB.value, 1_700_000_000_100)).ok,
      ).toBe(true);

      expect(
        (
          await source.repository.createRecording({
            recordingId: "rec-z",
            title: "Recording Z",
            source: "desktop_macos",
            durationMs: 1000,
            createdAtMs: 1_700_000_000_000,
          })
        ).ok,
      ).toBe(true);
      expect(
        (
          await source.repository.createRecording({
            recordingId: "rec-a",
            title: "Recording A",
            source: "desktop_macos",
            durationMs: 1000,
            createdAtMs: 1_700_000_000_100,
          })
        ).ok,
      ).toBe(true);

      expect(
        (
          await source.repository.attachTrack({
            recordingId: "rec-z",
            trackRole: "local_mic",
            blobId: blobA.value.blobId,
          })
        ).ok,
      ).toBe(true);
      expect(
        (
          await source.repository.attachTrack({
            recordingId: "rec-z",
            trackRole: "local_mic",
            blobId: blobB.value.blobId,
          })
        ).ok,
      ).toBe(true);

      expect(
        (
          await source.repository.upsertTranscriptSegments("rec-z", [
            {
              segmentId: "seg-z",
              trackRole: "local_mic",
              startMs: 0,
              endMs: 1000,
              text: "Identical tiebreak search phrase across recordings.",
              revision: 1,
            },
          ])
        ).ok,
      ).toBe(true);
      expect(
        (
          await source.repository.upsertTranscriptSegments("rec-a", [
            {
              segmentId: "seg-a",
              trackRole: "local_mic",
              startMs: 0,
              endMs: 1000,
              text: "Identical tiebreak search phrase across recordings.",
              revision: 1,
            },
          ])
        ).ok,
      ).toBe(true);

      const srcBlobs = await source.repository.listBlobs();
      expect(srcBlobs.ok).toBe(true);
      if (!srcBlobs.ok) return;
      const statusA = srcBlobs.value.find(
        (b) => b.blobId === blobA.value.blobId,
      )?.status;
      const statusB = srcBlobs.value.find(
        (b) => b.blobId === blobB.value.blobId,
      )?.status;
      expect(statusA).toBe("Verified");
      expect(statusB).toBe("Referenced");

      const srcTop1 = await source.repository.searchTranscripts({
        text: "tiebreak phrase",
        limit: 1,
      });
      expect(srcTop1.ok).toBe(true);
      if (!srcTop1.ok) return;
      expect(srcTop1.value[0]?.recordingId).toBe("rec-a");

      const exported = await exportVault({
        blobStore: source.blobStore,
        repository: source.repository,
        hash: sha256Adapter,
        exportedAtMs: 1_700_000_010_000,
      });
      expect(exported.ok).toBe(true);
      if (!exported.ok) return;

      const restored = await restoreVault(exported.value, {
        blobStore: target.blobStore,
        repository: target.repository,
        hash: sha256Adapter,
        restoredAtMs: 1_700_000_020_000,
      });
      expect(restored.ok).toBe(true);
      if (!restored.ok) return;

      expect(await target.repository.listBlobs()).toEqual(ok(srcBlobs.value));
      expect(
        await target.repository.searchTranscripts({
          text: "tiebreak phrase",
          limit: 1,
        }),
      ).toEqual(ok(srcTop1.value));
    } finally {
      source.sql.close();
      target.sql.close();
    }
  });

  test("concurrent restore finishing between preflight and putBlob returns target-vault-not-empty and preserves committed blob", async () => {
    const source = createTestVault();
    const targetMemFs = createMemoryFs();
    const targetSqlA = createMemorySqliteAdapter();
    const targetSqlB = createMemorySqliteAdapter();
    try {
      expect((await source.repository.initialize()).ok).toBe(true);
      const bytes = new TextEncoder().encode("OggS-concurrent-restore-blob");
      const blob = await source.blobStore.putBlob({ chunks: [bytes] });
      expect(blob.ok).toBe(true);
      if (!blob.ok) return;
      expect(
        (await source.repository.recordBlob(blob.value, 1_700_000_000_000)).ok,
      ).toBe(true);
      expect(
        (
          await source.repository.createRecording({
            recordingId: "rec-race",
            title: "Race meeting",
            source: "desktop_macos",
            durationMs: 1000,
            createdAtMs: 1_700_000_000_000,
          })
        ).ok,
      ).toBe(true);
      expect(
        (
          await source.repository.attachTrack({
            recordingId: "rec-race",
            trackRole: "local_mic",
            blobId: blob.value.blobId,
          })
        ).ok,
      ).toBe(true);

      const exported = await exportVault({
        blobStore: source.blobStore,
        repository: source.repository,
        hash: sha256Adapter,
        exportedAtMs: 1_700_000_010_000,
      });
      expect(exported.ok).toBe(true);
      if (!exported.ok) return;

      let tmpSeq = 0;
      const storeB = createBlobStore({
        fs: { ...targetMemFs.adapter, lockScopeKey: "race-b-fs" },
        hash: sha256Adapter,
        nextTempName: () => `tmp-b-${++tmpSeq}`,
      });
      const repoB = createVaultRepository({
        ...targetSqlB,
        lockScopeKey: "race-b-db",
      });

      let injectedB = false;
      const racingFsA: BlobFsAdapter = {
        ...targetMemFs.adapter,
        lockScopeKey: "race-a-fs",
        async writeTemp(tempName, chunks) {
          if (!injectedB) {
            injectedB = true;
            const resB = await restoreVault(exported.value, {
              blobStore: storeB,
              repository: repoB,
              hash: sha256Adapter,
              restoredAtMs: 1_700_000_020_000,
            });
            expect(resB.ok).toBe(true);
          }
          return targetMemFs.adapter.writeTemp(tempName, chunks);
        },
      };
      const storeA = createBlobStore({
        fs: racingFsA,
        hash: sha256Adapter,
        nextTempName: () => `tmp-a-${++tmpSeq}`,
      });
      const repoA = createVaultRepository({
        ...targetSqlA,
        lockScopeKey: "race-a-db",
      });

      const resA = await restoreVault(exported.value, {
        blobStore: storeA,
        repository: repoA,
        hash: sha256Adapter,
        restoredAtMs: 1_700_000_021_000,
      });
      expect(resA).toEqual(err({ kind: "target-vault-not-empty" }));

      const verifiedB = await storeB.getVerifiedBlob(blob.value.blobId);
      expect(verifiedB).toEqual(ok(bytes));
      const recs = await repoB.listRecordings();
      expect(recs.ok).toBe(true);
      if (!recs.ok) return;
      expect(recs.value.length).toBe(1);
    } finally {
      source.sql.close();
      targetSqlA.close();
      targetSqlB.close();
    }
  });

  test("rejects live CRDT AttachTrack referencing an absent blob on both export and restore", async () => {
    const source = createTestVault();
    const target = createTestVault();
    try {
      expect((await source.repository.initialize()).ok).toBe(true);
      const key = parseEd25519PublicKeyHex("33".repeat(32));
      expect(key.ok).toBe(true);
      if (!key.ok) return;
      const devId = await deriveDeviceId(key.value, sha256Adapter);
      expect(devId.ok).toBe(true);
      if (!devId.ok) return;

      const missingBlob = parseBlobId("9".repeat(64));
      const op1Id = makeOpId(devId.value, 1);
      const op2Id = makeOpId(devId.value, 2);
      const hlc1 = createHlc(devId.value, 1_700_000_000_000, 0);
      const hlc2 = createHlc(devId.value, 1_700_000_001_000, 0);
      expect(missingBlob.ok && op1Id.ok && op2Id.ok && hlc1.ok && hlc2.ok).toBe(
        true,
      );
      if (!missingBlob.ok || !op1Id.ok || !op2Id.ok || !hlc1.ok || !hlc2.ok) {
        return;
      }

      const crdtOps: readonly SyncOp[] = [
        {
          kind: "CreateRecording",
          opId: op1Id.value,
          hlc: hlc1.value,
          deps: [],
          recordingId: "rec-crdt-missing",
          title: "CRDT only",
          source: "desktop_macos",
          policy: DEFAULT_RECORDING_POLICY,
          durationMs: 1000,
          createdAtMs: 1_700_000_000_000,
        },
        {
          kind: "AttachTrack",
          opId: op2Id.value,
          hlc: hlc2.value,
          deps: [op1Id.value],
          recordingId: "rec-crdt-missing",
          trackRole: "local_mic",
          blobId: missingBlob.value,
          waveformPeaks: undefined,
        },
      ];
      expect((await source.repository.appendSyncOps(crdtOps)).ok).toBe(true);

      const exported = await exportVault({
        blobStore: source.blobStore,
        repository: source.repository,
        hash: sha256Adapter,
        exportedAtMs: 1_700_000_010_000,
      });
      expect(exported).toEqual(
        err({
          kind: "missing-referenced-blob",
          recordingId: "rec-crdt-missing",
          blobId: missingBlob.value,
        }),
      );

      const cleanExport = await exportVault({
        blobStore: target.blobStore,
        repository: createVaultRepository(createMemorySqliteAdapter()),
        hash: sha256Adapter,
        exportedAtMs: 1_700_000_010_000,
      });
      expect(cleanExport.ok).toBe(false);

      const emptyVault = createTestVault();
      try {
        expect((await emptyVault.repository.initialize()).ok).toBe(true);
        const baseArchive = await exportVault({
          blobStore: emptyVault.blobStore,
          repository: emptyVault.repository,
          hash: sha256Adapter,
          exportedAtMs: 1_700_000_010_000,
        });
        expect(baseArchive.ok).toBe(true);
        if (!baseArchive.ok) return;

        const craftArchive = {
          ...baseArchive.value,
          manifest: {
            ...baseArchive.value.manifest,
            syncOpCount: crdtOps.length,
          },
          payload: {
            ...baseArchive.value.payload,
            syncOps: crdtOps,
          },
        };
        const restoreRes = await restoreVault(craftArchive, {
          blobStore: target.blobStore,
          repository: target.repository,
          hash: sha256Adapter,
          restoredAtMs: 1_700_000_020_000,
        });
        expect(restoreRes).toEqual(
          err({
            kind: "missing-referenced-blob",
            recordingId: "rec-crdt-missing",
            blobId: missingBlob.value,
          }),
        );
      } finally {
        emptyVault.sql.close();
      }
    } finally {
      source.sql.close();
      target.sql.close();
    }
  });

  test("external-content FTS5 clears on recording deletion and restore rejects stale orphan FTS rows", async () => {
    const source = createTestVault();
    const target = createTestVault();
    try {
      expect((await source.repository.initialize()).ok).toBe(true);
      expect(
        (
          await source.repository.createRecording({
            recordingId: "rec-del-fts",
            title: "Delete FTS test",
            source: "desktop_macos",
            durationMs: 1000,
            createdAtMs: 1_700_000_000_000,
          })
        ).ok,
      ).toBe(true);
      expect(
        (
          await source.repository.upsertTranscriptSegments("rec-del-fts", [
            {
              segmentId: "seg-del-fts",
              trackRole: "local_mic",
              startMs: 0,
              endMs: 1000,
              text: "Ephemeral ultramarine keyword must disappear on delete.",
              revision: 1,
            },
          ])
        ).ok,
      ).toBe(true);

      const hitsBefore = await source.repository.searchTranscripts({
        text: "ultramarine",
        limit: 10,
      });
      expect(hitsBefore.ok).toBe(true);
      if (!hitsBefore.ok) return;
      expect(hitsBefore.value.length).toBe(1);

      expect(
        (
          await source.sql.run(
            `DELETE FROM recordings WHERE recording_id = ?`,
            ["rec-del-fts"],
          )
        ).ok,
      ).toBe(true);

      const hitsAfterDelete = await source.repository.searchTranscripts({
        text: "ultramarine",
        limit: 10,
      });
      expect(hitsAfterDelete).toEqual(ok([]));

      const exported = await exportVault({
        blobStore: source.blobStore,
        repository: source.repository,
        hash: sha256Adapter,
        exportedAtMs: 1_700_000_010_000,
      });
      expect(exported.ok).toBe(true);
      if (!exported.ok) return;

      expect((await target.repository.initialize()).ok).toBe(true);
      expect(
        (
          await target.sql.run(
            `INSERT INTO transcript_fts(rowid, text, recording_id, segment_id, track_role, start_ms, end_ms)
             VALUES (99, 'stale orphan fts row', 'rec-stale', 'seg-stale', 'local_mic', 0, 500)`,
          )
        ).ok,
      ).toBe(true);

      const res = await restoreVault(exported.value, {
        blobStore: target.blobStore,
        repository: target.repository,
        hash: sha256Adapter,
        restoredAtMs: 1_700_000_020_000,
      });
      expect(res).toEqual(err({ kind: "target-vault-not-empty" }));
    } finally {
      source.sql.close();
      target.sql.close();
    }
  });

  test("surfaces blob-unlink cleanup failures explicitly when rollback cleanup fails", async () => {
    const source = createTestVault();
    const targetMemFs = createMemoryFs();
    const targetRawSql = createMemorySqliteAdapter();
    try {
      expect((await source.repository.initialize()).ok).toBe(true);
      const blob = await source.blobStore.putBlob({
        chunks: [new TextEncoder().encode("OggS-cleanup-error-test")],
      });
      expect(blob.ok).toBe(true);
      if (!blob.ok) return;
      expect(
        (await source.repository.recordBlob(blob.value, 1_700_000_000_000)).ok,
      ).toBe(true);
      expect(
        (
          await source.repository.createRecording({
            recordingId: "rec-clean",
            title: "Cleanup failure",
            source: "desktop_macos",
            durationMs: 1000,
            createdAtMs: 1_700_000_000_000,
          })
        ).ok,
      ).toBe(true);

      const exported = await exportVault({
        blobStore: source.blobStore,
        repository: source.repository,
        hash: sha256Adapter,
        exportedAtMs: 1_700_000_010_000,
      });
      expect(exported.ok).toBe(true);
      if (!exported.ok) return;

      const failingRemoveFs: BlobFsAdapter = {
        ...targetMemFs.adapter,
        async remove(relativePath) {
          if (relativePath.startsWith("blobs/sha256/")) {
            return err({
              kind: "io-error",
              path: relativePath,
              message: "EACCES unlink denied",
            });
          }
          return targetMemFs.adapter.remove(relativePath);
        },
      };
      let tmpSeq = 0;
      const targetBlobStore = createBlobStore({
        fs: failingRemoveFs,
        hash: sha256Adapter,
        nextTempName: () => `tmp-cln-${++tmpSeq}`,
      });

      const failingSql: SqlAdapter = {
        ...targetRawSql,
        async transaction(fn) {
          return targetRawSql.transaction(async (tx) => {
            const wrappedTx = {
              ...tx,
              async run(sql: string, params?: readonly SqlParam[]) {
                if (sql.includes("INTO recordings")) {
                  return err({
                    kind: "sql-error" as const,
                    message: "injected commit failure",
                  });
                }
                return tx.run(sql, params);
              },
            };
            return fn(wrappedTx);
          });
        },
      };

      const res = await restoreVault(exported.value, {
        blobStore: targetBlobStore,
        repository: createVaultRepository(failingSql),
        hash: sha256Adapter,
        restoredAtMs: 1_700_000_020_000,
      });
      expect(res.ok).toBe(false);
      if (res.ok) return;
      expect(res.error.kind).toBe("restore-cleanup-failed");
      if (res.error.kind !== "restore-cleanup-failed") return;
      expect(res.error.cleanupErrors.length).toBe(1);
      expect(res.error.cleanupErrors[0]?.blobId).toBe(blob.value.blobId);
    } finally {
      source.sql.close();
      targetRawSql.close();
    }
  });

  test("rejects restore when an unrelated canonical blob file exists in the target blob store", async () => {
    const source = createTestVault();
    const target = createTestVault();
    try {
      expect((await source.repository.initialize()).ok).toBe(true);
      const exported = await exportVault({
        blobStore: source.blobStore,
        repository: source.repository,
        hash: sha256Adapter,
        exportedAtMs: 1_700_000_010_000,
      });
      expect(exported.ok).toBe(true);
      if (!exported.ok) return;

      const unrelated = parseBlobId("7".repeat(64));
      expect(unrelated.ok).toBe(true);
      if (!unrelated.ok) return;
      target.memFs.files.set(
        blobRelativePath(unrelated.value),
        new TextEncoder().encode("unrelated-preexisting-blob"),
      );

      const res = await restoreVault(exported.value, {
        blobStore: target.blobStore,
        repository: target.repository,
        hash: sha256Adapter,
        restoredAtMs: 1_700_000_020_000,
      });
      expect(res).toEqual(err({ kind: "target-vault-not-empty" }));
    } finally {
      source.sql.close();
      target.sql.close();
    }
  });

  test("tampered restore quarantines without blocking valid retry and createRecording rejects fractional durationMs", async () => {
    const source = createTestVault();
    const target = createTestVault();
    try {
      expect((await source.repository.initialize()).ok).toBe(true);

      const fractionalRes = await source.repository.createRecording({
        recordingId: "rec-frac",
        title: "Fractional duration",
        source: "desktop_macos",
        durationMs: 1.5,
        createdAtMs: 1_700_000_000_000,
      });
      expect(fractionalRes.ok).toBe(false);

      const rawFractionalSql = await source.sql.run(
        `INSERT INTO recordings
           (recording_id, title, source, audio_inference_policy, text_inference_policy, mcp_visibility, duration_ms, created_at_ms, updated_at_ms)
         VALUES ('rec-frac-sql', 'Bad', 'import', 'LocalOnly', 'LocalOnly', 'LocalOnly', 1.5, 1000, 1000)`,
      );
      expect(rawFractionalSql.ok).toBe(false);

      const blobA = await source.blobStore.putBlob({
        chunks: [new TextEncoder().encode("OggS-valid-blob-alpha")],
      });
      const blobB = await source.blobStore.putBlob({
        chunks: [new TextEncoder().encode("OggS-valid-blob-beta")],
      });
      expect(blobA.ok && blobB.ok).toBe(true);
      if (!blobA.ok || !blobB.ok) return;
      expect(
        (await source.repository.recordBlob(blobA.value, 1_700_000_000_000)).ok,
      ).toBe(true);
      expect(
        (await source.repository.recordBlob(blobB.value, 1_700_000_000_100)).ok,
      ).toBe(true);

      const exported = await exportVault({
        blobStore: source.blobStore,
        repository: source.repository,
        hash: sha256Adapter,
        exportedAtMs: 1_700_000_010_000,
      });
      expect(exported.ok).toBe(true);
      if (!exported.ok) return;

      const entry0 = exported.value.payload.blobs[0];
      const entry1 = exported.value.payload.blobs[1];
      expect(entry0 !== undefined && entry1 !== undefined).toBe(true);
      if (entry0 === undefined || entry1 === undefined) return;

      const swappedTamper = {
        ...exported.value,
        payload: {
          ...exported.value.payload,
          blobs: [{ ...entry0, bytesBase64: entry1.bytesBase64 }, entry1],
        },
      };

      const badRestore = await restoreVault(swappedTamper, {
        blobStore: target.blobStore,
        repository: target.repository,
        hash: sha256Adapter,
        restoredAtMs: 1_700_000_020_000,
      });
      expect(badRestore.ok).toBe(false);
      if (badRestore.ok) return;
      expect(badRestore.error.kind).toBe("blob-tampered");

      const retryValid = await restoreVault(exported.value, {
        blobStore: target.blobStore,
        repository: target.repository,
        hash: sha256Adapter,
        restoredAtMs: 1_700_000_030_000,
      });
      expect(retryValid.ok).toBe(true);
    } finally {
      source.sql.close();
      target.sql.close();
    }
  });

  test("two-instance restore racing right before exclusive promotion never deletes the winning restore's committed blob", async () => {
    const source = createTestVault();
    const targetMemFs = createMemoryFs();
    const targetSqlA = createMemorySqliteAdapter();
    const targetSqlB = createMemorySqliteAdapter();
    try {
      expect((await source.repository.initialize()).ok).toBe(true);
      const bytes = new TextEncoder().encode("OggS-exclusive-promotion-blob");
      const blob = await source.blobStore.putBlob({ chunks: [bytes] });
      expect(blob.ok).toBe(true);
      if (!blob.ok) return;
      expect(
        (await source.repository.recordBlob(blob.value, 1_700_000_000_000)).ok,
      ).toBe(true);
      expect(
        (
          await source.repository.createRecording({
            recordingId: "rec-excl",
            title: "Exclusive promotion",
            source: "desktop_macos",
            durationMs: 1000,
            createdAtMs: 1_700_000_000_000,
          })
        ).ok,
      ).toBe(true);
      expect(
        (
          await source.repository.attachTrack({
            recordingId: "rec-excl",
            trackRole: "local_mic",
            blobId: blob.value.blobId,
          })
        ).ok,
      ).toBe(true);

      const exported = await exportVault({
        blobStore: source.blobStore,
        repository: source.repository,
        hash: sha256Adapter,
        exportedAtMs: 1_700_000_010_000,
      });
      expect(exported.ok).toBe(true);
      if (!exported.ok) return;

      let tmpSeq = 0;
      const storeB = createBlobStore({
        fs: { ...targetMemFs.adapter, lockScopeKey: "proc-b" },
        hash: sha256Adapter,
        nextTempName: () => `tmp-excl-b-${++tmpSeq}`,
      });
      const repoB = createVaultRepository({
        ...targetSqlB,
        lockScopeKey: "proc-b-db",
      });

      let injected = false;
      const racingFsA: BlobFsAdapter = {
        ...targetMemFs.adapter,
        lockScopeKey: "proc-a",
        async promoteExclusive(from, to) {
          if (!injected) {
            injected = true;
            const resB = await restoreVault(exported.value, {
              blobStore: storeB,
              repository: repoB,
              hash: sha256Adapter,
              restoredAtMs: 1_700_000_020_000,
            });
            expect(resB.ok).toBe(true);
          }
          return targetMemFs.adapter.promoteExclusive(from, to);
        },
      };
      const storeA = createBlobStore({
        fs: racingFsA,
        hash: sha256Adapter,
        nextTempName: () => `tmp-excl-a-${++tmpSeq}`,
      });
      const repoA = createVaultRepository({
        ...targetSqlA,
        lockScopeKey: "proc-a-db",
      });

      const resA = await restoreVault(exported.value, {
        blobStore: storeA,
        repository: repoA,
        hash: sha256Adapter,
        restoredAtMs: 1_700_000_021_000,
      });
      expect(resA).toEqual(err({ kind: "target-vault-not-empty" }));

      const readB = await storeB.getVerifiedBlob(blob.value.blobId);
      expect(readB).toEqual(ok(bytes));
    } finally {
      source.sql.close();
      targetSqlA.close();
      targetSqlB.close();
    }
  });

  test("initialize migrates legacy standalone transcript_fts cleanly and supports replace and cascade delete", async () => {
    const sql = createMemorySqliteAdapter();
    try {
      const legacyStatements = [
        "PRAGMA foreign_keys = ON;",
        `CREATE TABLE recordings (
          recording_id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          source TEXT NOT NULL,
          audio_inference_policy TEXT NOT NULL DEFAULT 'LocalOnly',
          text_inference_policy TEXT NOT NULL DEFAULT 'LocalOnly',
          mcp_visibility TEXT NOT NULL DEFAULT 'LocalOnly',
          duration_ms INTEGER NOT NULL,
          created_at_ms INTEGER NOT NULL,
          updated_at_ms INTEGER NOT NULL
        );`,
        `CREATE TABLE transcript_segments (
          segment_id TEXT PRIMARY KEY,
          recording_id TEXT NOT NULL REFERENCES recordings(recording_id) ON DELETE CASCADE,
          track_role TEXT NOT NULL,
          speaker_label TEXT,
          start_ms INTEGER NOT NULL,
          end_ms INTEGER NOT NULL,
          text TEXT NOT NULL,
          revision INTEGER NOT NULL DEFAULT 1
        );`,
        `CREATE VIRTUAL TABLE transcript_fts USING fts5(
          text,
          recording_id UNINDEXED,
          segment_id UNINDEXED,
          track_role UNINDEXED,
          start_ms UNINDEXED,
          end_ms UNINDEXED,
          tokenize = 'porter unicode61'
        );`,
        `INSERT INTO recordings VALUES ('rec-legacy', 'Legacy', 'desktop_macos', 'LocalOnly', 'LocalOnly', 'LocalOnly', 1000, 1000, 1000);`,
        `INSERT INTO transcript_segments VALUES ('seg-legacy', 'rec-legacy', 'local_mic', 'Owner', 0, 1000, 'Legacy heliosphere meeting notes.', 1);`,
        `INSERT INTO transcript_fts VALUES ('Legacy heliosphere meeting notes.', 'rec-legacy', 'seg-legacy', 'local_mic', 0, 1000);`,
      ];
      for (const stmt of legacyStatements) {
        expect((await sql.exec(stmt)).ok).toBe(true);
      }

      const repo = createVaultRepository(sql);
      expect((await repo.initialize()).ok).toBe(true);

      const initialHits = await repo.searchTranscripts({
        text: "heliosphere",
        limit: 10,
      });
      expect(initialHits.ok).toBe(true);
      if (!initialHits.ok) return;
      expect(initialHits.value.length).toBe(1);

      expect(
        (
          await repo.upsertTranscriptSegments("rec-legacy", [
            {
              segmentId: "seg-legacy",
              trackRole: "local_mic",
              speakerLabel: "Owner",
              startMs: 0,
              endMs: 1000,
              text: "Migrated stratosphere replacement text.",
              revision: 2,
            },
          ])
        ).ok,
      ).toBe(true);

      expect(
        await repo.searchTranscripts({ text: "heliosphere", limit: 10 }),
      ).toEqual(ok([]));
      const replacedHits = await repo.searchTranscripts({
        text: "stratosphere",
        limit: 10,
      });
      expect(replacedHits.ok).toBe(true);
      if (!replacedHits.ok) return;
      expect(replacedHits.value.length).toBe(1);

      expect(
        (
          await sql.run(`DELETE FROM recordings WHERE recording_id = ?`, [
            "rec-legacy",
          ])
        ).ok,
      ).toBe(true);
      expect(
        await repo.searchTranscripts({ text: "stratosphere", limit: 10 }),
      ).toEqual(ok([]));
    } finally {
      sql.close();
    }
  });

  test("enforces safe-integer upper bounds for recordings and transcripts and rejects legacy fractional transcript rows on export", async () => {
    const vault = createTestVault();
    const legacySql = createMemorySqliteAdapter();
    try {
      expect((await vault.repository.initialize()).ok).toBe(true);

      const unsafeMaxPlusOne = Number.MAX_SAFE_INTEGER + 1;
      const unsafeDurRes = await vault.repository.createRecording({
        recordingId: "rec-unsafe-dur",
        title: "Too large duration",
        source: "desktop_macos",
        durationMs: unsafeMaxPlusOne,
        createdAtMs: 1_700_000_000_000,
      });
      expect(unsafeDurRes.ok).toBe(false);

      const rawUnsafeDurSql = await vault.sql.run(
        `INSERT INTO recordings
           (recording_id, title, source, audio_inference_policy, text_inference_policy, mcp_visibility, duration_ms, created_at_ms, updated_at_ms)
         VALUES ('rec-sql-unsafe', 'Bad', 'import', 'LocalOnly', 'LocalOnly', 'LocalOnly', 9007199254740992, 1000, 1000)`,
      );
      expect(rawUnsafeDurSql.ok).toBe(false);

      expect(
        (
          await vault.repository.createRecording({
            recordingId: "rec-seg-bounds",
            title: "Transcript bounds",
            source: "desktop_macos",
            durationMs: 10_000,
            createdAtMs: 1_700_000_000_000,
          })
        ).ok,
      ).toBe(true);

      const unsafeRevRes = await vault.repository.upsertTranscriptSegments(
        "rec-seg-bounds",
        [
          {
            segmentId: "seg-bad-rev",
            trackRole: "local_mic",
            startMs: 0,
            endMs: 1000,
            text: "Bad revision",
            revision: unsafeMaxPlusOne,
          },
        ],
      );
      expect(unsafeRevRes.ok).toBe(false);

      const rawUnsafeRevSql = await vault.sql.run(
        `INSERT INTO transcript_segments
           (segment_id, recording_id, track_role, speaker_label, start_ms, end_ms, text, revision)
         VALUES ('seg-sql-bad', 'rec-seg-bounds', 'local_mic', NULL, 0, 1000, 'Bad', 9007199254740992)`,
      );
      expect(rawUnsafeRevSql.ok).toBe(false);

      const legacyInit = [
        "PRAGMA foreign_keys = ON;",
        `CREATE TABLE blobs (
          blob_id TEXT PRIMARY KEY,
          status TEXT NOT NULL,
          byte_length INTEGER NOT NULL,
          relative_path TEXT NOT NULL,
          format TEXT NOT NULL DEFAULT 'ogg_opus_48k',
          created_at_ms INTEGER NOT NULL
        );`,
        `CREATE TABLE recordings (
          recording_id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          source TEXT NOT NULL,
          audio_inference_policy TEXT NOT NULL DEFAULT 'LocalOnly',
          text_inference_policy TEXT NOT NULL DEFAULT 'LocalOnly',
          mcp_visibility TEXT NOT NULL DEFAULT 'LocalOnly',
          duration_ms INTEGER NOT NULL,
          created_at_ms INTEGER NOT NULL,
          updated_at_ms INTEGER NOT NULL
        );`,
        `CREATE TABLE recording_tracks (
          recording_id TEXT NOT NULL,
          track_role TEXT NOT NULL,
          blob_id TEXT NOT NULL,
          waveform_peaks_json TEXT,
          PRIMARY KEY (recording_id, track_role)
        );`,
        `CREATE TABLE transcript_segments (
          segment_id TEXT PRIMARY KEY,
          recording_id TEXT NOT NULL,
          track_role TEXT NOT NULL,
          speaker_label TEXT,
          start_ms INTEGER NOT NULL,
          end_ms INTEGER NOT NULL,
          text TEXT NOT NULL,
          revision INTEGER NOT NULL DEFAULT 1
        );`,
        `INSERT INTO recordings VALUES ('rec-frac-seg', 'Legacy frac', 'import', 'LocalOnly', 'LocalOnly', 'LocalOnly', 1000, 1000, 1000);`,
        `INSERT INTO transcript_segments VALUES ('seg-frac', 'rec-frac-seg', 'local_mic', NULL, 0, 1.5, 'Fractional endMs', 1);`,
      ];
      for (const stmt of legacyInit) {
        expect((await legacySql.exec(stmt)).ok).toBe(true);
      }

      const legacyRepo = createVaultRepository(legacySql);
      expect((await legacyRepo.initialize()).ok).toBe(true);

      const readBadSegments = await legacyRepo.listTranscriptSegments();
      expect(readBadSegments.ok).toBe(false);
      if (readBadSegments.ok) return;
      expect(readBadSegments.error.kind).toBe("corrupt-row");

      const badExport = await exportVault({
        blobStore: vault.blobStore,
        repository: legacyRepo,
        hash: sha256Adapter,
        exportedAtMs: 1_700_000_010_000,
      });
      expect(badExport.ok).toBe(false);
      if (badExport.ok) return;
      expect(badExport.error.kind).toBe("repository-error");
    } finally {
      vault.sql.close();
      legacySql.close();
    }
  });

  test("restoreVault fails closed when target blob store emptiness cannot be enumerated", async () => {
    const source = createTestVault();
    const targetSql = createMemorySqliteAdapter();
    const targetMemFs = createMemoryFs();
    try {
      expect((await source.repository.initialize()).ok).toBe(true);
      const exported = await exportVault({
        blobStore: source.blobStore,
        repository: source.repository,
        hash: sha256Adapter,
        exportedAtMs: 1_700_000_010_000,
      });
      expect(exported.ok).toBe(true);
      if (!exported.ok) return;

      const failingStore = createBlobStore({
        fs: {
          ...targetMemFs.adapter,
          async hasAnyFiles(prefix) {
            return err({
              kind: "io-error",
              path: prefix,
              message: "permission denied",
            });
          },
        },
        hash: sha256Adapter,
        nextTempName: () => "tmp-fail-closed",
      });
      const targetRepo = createVaultRepository(targetSql);

      const res = await restoreVault(exported.value, {
        blobStore: failingStore,
        repository: targetRepo,
        hash: sha256Adapter,
        restoredAtMs: 1_700_000_020_000,
      });
      expect(res.ok).toBe(false);
      if (res.ok) return;
      expect(res.error.kind).toBe("blob-store-error");
    } finally {
      source.sql.close();
      targetSql.close();
    }
  });

  test("restoreVaultSnapshot validates all numeric columns before insert even on legacy base-schema tables", async () => {
    const legacySql = createMemorySqliteAdapter();
    try {
      const baseSchemaStatements = [
        "PRAGMA foreign_keys = ON;",
        `CREATE TABLE blobs (
          blob_id TEXT PRIMARY KEY,
          status TEXT NOT NULL,
          byte_length INTEGER NOT NULL,
          relative_path TEXT NOT NULL,
          format TEXT NOT NULL DEFAULT 'ogg_opus_48k',
          created_at_ms INTEGER NOT NULL
        );`,
        `CREATE TABLE recordings (
          recording_id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          source TEXT NOT NULL,
          audio_inference_policy TEXT NOT NULL DEFAULT 'LocalOnly',
          text_inference_policy TEXT NOT NULL DEFAULT 'LocalOnly',
          mcp_visibility TEXT NOT NULL DEFAULT 'LocalOnly',
          duration_ms INTEGER NOT NULL,
          created_at_ms INTEGER NOT NULL,
          updated_at_ms INTEGER NOT NULL
        );`,
        `CREATE TABLE recording_tracks (
          recording_id TEXT NOT NULL REFERENCES recordings(recording_id) ON DELETE CASCADE,
          track_role TEXT NOT NULL,
          blob_id TEXT NOT NULL REFERENCES blobs(blob_id),
          waveform_peaks_json TEXT,
          PRIMARY KEY (recording_id, track_role)
        );`,
        `CREATE TABLE transcript_segments (
          segment_id TEXT PRIMARY KEY,
          recording_id TEXT NOT NULL REFERENCES recordings(recording_id) ON DELETE CASCADE,
          track_role TEXT NOT NULL,
          speaker_label TEXT,
          start_ms INTEGER NOT NULL,
          end_ms INTEGER NOT NULL,
          text TEXT NOT NULL,
          revision INTEGER NOT NULL DEFAULT 1
        );`,
        `CREATE TABLE devices (
          device_id TEXT PRIMARY KEY,
          label TEXT NOT NULL,
          public_key_hex TEXT NOT NULL UNIQUE,
          status TEXT NOT NULL,
          created_at_ms INTEGER NOT NULL,
          revoked_at_ms INTEGER,
          revoked_reason TEXT
        );`,
      ];
      for (const stmt of baseSchemaStatements) {
        expect((await legacySql.exec(stmt)).ok).toBe(true);
      }

      const repo = createVaultRepository(legacySql);
      expect((await repo.initialize()).ok).toBe(true);

      const blobId = parseBlobId("a".repeat(64));
      const key = parseEd25519PublicKeyHex("55".repeat(32));
      expect(blobId.ok && key.ok).toBe(true);
      if (!blobId.ok || !key.ok) return;
      const devId = await deriveDeviceId(key.value, sha256Adapter);
      expect(devId.ok).toBe(true);
      if (!devId.ok) return;

      const validRecording = {
        recordingId: "rec-base",
        title: "Base schema recording",
        source: "desktop_macos" as const,
        policy: DEFAULT_RECORDING_POLICY,
        policyVersion: 1,
        durationMs: 1000,
        createdAtMs: 1_700_000_000_000,
        updatedAtMs: 1_700_000_000_000,
        tracks: [],
      };

      const unsafeDuration = await repo.restoreVaultSnapshot({
        blobs: [],
        recordings: [
          {
            ...validRecording,
            durationMs: Number.MAX_SAFE_INTEGER + 1,
          },
        ],
        transcriptSegments: [],
        devices: [],
        syncOps: [],
      });
      expect(unsafeDuration.ok).toBe(false);
      if (!unsafeDuration.ok) {
        expect(unsafeDuration.error.kind).toBe("invalid-recording");
      }

      const fractionalEndMs = await repo.restoreVaultSnapshot({
        blobs: [],
        recordings: [validRecording],
        transcriptSegments: [
          {
            segmentId: "seg-frac-restore",
            recordingId: "rec-base",
            trackRole: "local_mic",
            speakerLabel: undefined,
            startMs: 0,
            endMs: 1.5,
            text: "Fractional end timestamp",
            revision: 1,
          },
        ],
        devices: [],
        syncOps: [],
      });
      expect(fractionalEndMs.ok).toBe(false);
      if (!fractionalEndMs.ok) {
        expect(fractionalEndMs.error.kind).toBe("invalid-transcript-segment");
      }

      const unsafeBlob = await repo.restoreVaultSnapshot({
        blobs: [
          {
            blob: {
              status: "Verified",
              blobId: blobId.value,
              byteLength: 16,
              relativePath: `blobs/sha256/aa/${blobId.value}`,
            },
            createdAtMs: Number.MAX_SAFE_INTEGER + 1,
          },
        ],
        recordings: [],
        transcriptSegments: [],
        devices: [],
        syncOps: [],
      });
      expect(unsafeBlob.ok).toBe(false);
      if (!unsafeBlob.ok) {
        expect(unsafeBlob.error.kind).toBe("invalid-blob");
      }

      const unsafeDevice = await repo.restoreVaultSnapshot({
        blobs: [],
        recordings: [],
        transcriptSegments: [],
        devices: [
          {
            status: "Revoked",
            deviceId: devId.value,
            label: "Old phone",
            publicKeyHex: key.value,
            createdAtMs: 1_700_000_000_000,
            revokedAtMs: 1.5,
            revokedReason: "lost",
          },
        ],
        syncOps: [],
      });
      expect(unsafeDevice.ok).toBe(false);
      if (!unsafeDevice.ok) {
        expect(unsafeDevice.error.kind).toBe("invalid-device");
      }

      const opId = makeOpId(devId.value, 1);
      const validHlc = createHlc(devId.value, 1_700_000_000_000, 0);
      expect(opId.ok && validHlc.ok).toBe(true);
      if (!opId.ok || !validHlc.ok) return;

      const unsafeSyncOp = await repo.restoreVaultSnapshot({
        blobs: [],
        recordings: [],
        transcriptSegments: [],
        devices: [],
        syncOps: [
          {
            kind: "DeleteRecording",
            opId: opId.value,
            hlc: { ...validHlc.value, counter: 1.5 },
            deps: [],
            recordingId: "rec-base",
          },
        ],
      });
      expect(unsafeSyncOp.ok).toBe(false);
      if (!unsafeSyncOp.ok) {
        expect(unsafeSyncOp.error.kind).toBe("invalid-sync-op");
      }

      const snapshotAfter = await repo.readVaultSnapshot();
      expect(snapshotAfter.ok).toBe(true);
      if (!snapshotAfter.ok) return;
      expect(snapshotAfter.value.recordings).toEqual([]);
      expect(snapshotAfter.value.transcriptSegments).toEqual([]);
      expect(snapshotAfter.value.blobs).toEqual([]);
      expect(snapshotAfter.value.devices).toEqual([]);
      expect(snapshotAfter.value.syncOps).toEqual([]);
    } finally {
      legacySql.close();
    }
  });

  test("initialize rebuilds newly created transcript_fts when transcript_segments already has rows", async () => {
    const sql = createMemorySqliteAdapter();
    try {
      const preExistingStatements = [
        "PRAGMA foreign_keys = ON;",
        `CREATE TABLE recordings (
          recording_id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          source TEXT NOT NULL,
          audio_inference_policy TEXT NOT NULL DEFAULT 'LocalOnly',
          text_inference_policy TEXT NOT NULL DEFAULT 'LocalOnly',
          mcp_visibility TEXT NOT NULL DEFAULT 'LocalOnly',
          duration_ms INTEGER NOT NULL,
          created_at_ms INTEGER NOT NULL,
          updated_at_ms INTEGER NOT NULL
        );`,
        `CREATE TABLE transcript_segments (
          segment_id TEXT PRIMARY KEY,
          recording_id TEXT NOT NULL REFERENCES recordings(recording_id) ON DELETE CASCADE,
          track_role TEXT NOT NULL,
          speaker_label TEXT,
          start_ms INTEGER NOT NULL,
          end_ms INTEGER NOT NULL,
          text TEXT NOT NULL,
          revision INTEGER NOT NULL DEFAULT 1
        );`,
        `INSERT INTO recordings VALUES ('rec-no-fts', 'No FTS yet', 'desktop_macos', 'LocalOnly', 'LocalOnly', 'LocalOnly', 1000, 1000, 1000);`,
        `INSERT INTO transcript_segments VALUES ('seg-no-fts', 'rec-no-fts', 'local_mic', 'Owner', 0, 1000, 'Existing magnetosphere transcript row.', 1);`,
      ];
      for (const stmt of preExistingStatements) {
        expect((await sql.exec(stmt)).ok).toBe(true);
      }

      const repo = createVaultRepository(sql);
      expect((await repo.initialize()).ok).toBe(true);

      const initialHits = await repo.searchTranscripts({
        text: "magnetosphere",
        limit: 10,
      });
      expect(initialHits.ok).toBe(true);
      if (!initialHits.ok) return;
      expect(initialHits.value.length).toBe(1);
      expect(initialHits.value[0]?.segmentId).toBe("seg-no-fts");

      const replaced = await repo.upsertTranscriptSegments("rec-no-fts", [
        {
          segmentId: "seg-no-fts",
          trackRole: "local_mic",
          speakerLabel: "Owner",
          startMs: 0,
          endMs: 1000,
          text: "Replaced ionosphere transcript row.",
          revision: 2,
        },
      ]);
      expect(replaced.ok).toBe(true);

      expect(
        await repo.searchTranscripts({ text: "magnetosphere", limit: 10 }),
      ).toEqual(ok([]));
      const afterHits = await repo.searchTranscripts({
        text: "ionosphere",
        limit: 10,
      });
      expect(afterHits.ok).toBe(true);
      if (!afterHits.ok) return;
      expect(afterHits.value.length).toBe(1);
      expect(afterHits.value[0]?.segmentId).toBe("seg-no-fts");
    } finally {
      sql.close();
    }
  });

  test("restoreVault replaces matching Quarantined blob rows while preserving quarantine audit events", async () => {
    const source = createTestVault();
    const target = createTestVault();
    try {
      expect((await source.repository.initialize()).ok).toBe(true);
      expect((await target.repository.initialize()).ok).toBe(true);

      const refBytes = new TextEncoder().encode("OggS-referenced-good-blob");
      const unrefBytes = new TextEncoder().encode(
        "OggS-unreferenced-good-blob",
      );
      const refBlob = await source.blobStore.putBlob({ chunks: [refBytes] });
      const unrefBlob = await source.blobStore.putBlob({
        chunks: [unrefBytes],
      });
      expect(refBlob.ok && unrefBlob.ok).toBe(true);
      if (!refBlob.ok || !unrefBlob.ok) return;

      expect(
        (await source.repository.recordBlob(refBlob.value, 1_700_000_000_000))
          .ok,
      ).toBe(true);
      expect(
        (await source.repository.recordBlob(unrefBlob.value, 1_700_000_000_100))
          .ok,
      ).toBe(true);
      expect(
        (
          await source.repository.createRecording({
            recordingId: "rec-q-replace",
            title: "Quarantine replacement test",
            source: "desktop_macos",
            durationMs: 4000,
            createdAtMs: 1_700_000_000_000,
          })
        ).ok,
      ).toBe(true);
      expect(
        (
          await source.repository.attachTrack({
            recordingId: "rec-q-replace",
            trackRole: "local_mic",
            blobId: refBlob.value.blobId,
          })
        ).ok,
      ).toBe(true);

      const exported = await exportVault({
        blobStore: source.blobStore,
        repository: source.repository,
        hash: sha256Adapter,
        exportedAtMs: 1_700_000_010_000,
      });
      expect(exported.ok).toBe(true);
      if (!exported.ok) return;

      const invRef = await target.repository.invalidateCorruptBlob(
        {
          status: "Quarantined",
          expectedBlobId: refBlob.value.blobId,
          actualBlobId: unrefBlob.value.blobId,
          quarantinePath: `quarantine/sha256/00/${unrefBlob.value.blobId}`,
          reason: "corrupt-chunk",
        },
        0,
        1_700_000_015_000,
      );
      expect(invRef).toEqual(ok({ detachedTracks: 0 }));

      const recUnrefQ = await target.repository.recordQuarantinedBlob(
        {
          status: "Quarantined",
          expectedBlobId: undefined,
          actualBlobId: unrefBlob.value.blobId,
          quarantinePath: `quarantine/sha256/11/${unrefBlob.value.blobId}`,
          reason: "digest-mismatch",
        },
        12,
        1_700_000_016_000,
      );
      expect(recUnrefQ.ok).toBe(true);

      const restored = await restoreVault(exported.value, {
        blobStore: target.blobStore,
        repository: target.repository,
        hash: sha256Adapter,
        restoredAtMs: 1_700_000_020_000,
      });
      expect(restored.ok).toBe(true);
      if (!restored.ok) return;
      expect(restored.value.blobCount).toBe(2);
      expect(restored.value.recordingCount).toBe(1);

      const blobsAfter = await target.repository.listBlobs();
      expect(blobsAfter.ok).toBe(true);
      if (!blobsAfter.ok) return;
      const refAfter = blobsAfter.value.find(
        (b) => b.blobId === refBlob.value.blobId,
      );
      const unrefAfter = blobsAfter.value.find(
        (b) => b.blobId === unrefBlob.value.blobId,
      );
      expect(refAfter?.status).toBe("Referenced");
      expect(refAfter?.byteLength).toBe(refBytes.byteLength);
      expect(refAfter?.relativePath).toBe(refBlob.value.relativePath);
      expect(unrefAfter?.status).toBe("Verified");
      expect(unrefAfter?.byteLength).toBe(unrefBytes.byteLength);
      expect(unrefAfter?.relativePath).toBe(unrefBlob.value.relativePath);

      const eventsAfter = await target.repository.listBlobQuarantineEvents();
      expect(eventsAfter.ok).toBe(true);
      if (!eventsAfter.ok) return;
      expect(eventsAfter.value.length).toBe(2);
      expect(eventsAfter.value[0]?.expectedBlobId).toBe(refBlob.value.blobId);
      expect(eventsAfter.value[1]?.actualBlobId).toBe(unrefBlob.value.blobId);

      expect(
        await target.blobStore.getVerifiedBlob(refBlob.value.blobId),
      ).toEqual(ok(refBytes));
      expect(
        await target.blobStore.getVerifiedBlob(unrefBlob.value.blobId),
      ).toEqual(ok(unrefBytes));
    } finally {
      source.sql.close();
      target.sql.close();
    }
  });

  test("coordinates failing restore rollback with ordinary writer so committed tracks never lose their blob", async () => {
    const source = createTestVault();
    const targetMemFs = createMemoryFs();
    const targetSql = createMemorySqliteAdapter();
    try {
      expect((await source.repository.initialize()).ok).toBe(true);
      const blob1Bytes = new TextEncoder().encode("OggS-shared-blob-01");
      const blob2Bytes = new TextEncoder().encode("OggS-shared-blob-02");
      const blob1 = await source.blobStore.putBlob({ chunks: [blob1Bytes] });
      const blob2 = await source.blobStore.putBlob({ chunks: [blob2Bytes] });
      expect(blob1.ok && blob2.ok).toBe(true);
      if (!blob1.ok || !blob2.ok) return;

      expect(
        (await source.repository.recordBlob(blob1.value, 1_700_000_000_000)).ok,
      ).toBe(true);
      expect(
        (await source.repository.recordBlob(blob2.value, 1_700_000_000_100)).ok,
      ).toBe(true);
      expect(
        (
          await source.repository.createRecording({
            recordingId: "rec-archive",
            title: "Archive recording",
            source: "desktop_macos",
            durationMs: 2000,
            createdAtMs: 1_700_000_000_000,
          })
        ).ok,
      ).toBe(true);
      expect(
        (
          await source.repository.attachTrack({
            recordingId: "rec-archive",
            trackRole: "local_mic",
            blobId: blob1.value.blobId,
          })
        ).ok,
      ).toBe(true);
      expect(
        (
          await source.repository.attachTrack({
            recordingId: "rec-archive",
            trackRole: "system_audio",
            blobId: blob2.value.blobId,
          })
        ).ok,
      ).toBe(true);

      const exported = await exportVault({
        blobStore: source.blobStore,
        repository: source.repository,
        hash: sha256Adapter,
        exportedAtMs: 1_700_000_010_000,
      });
      expect(exported.ok).toBe(true);
      if (!exported.ok) return;

      const firstEntry = exported.value.payload.blobs[0];
      expect(firstEntry).toBeDefined();
      if (firstEntry === undefined) return;
      const firstBytes =
        firstEntry.blobId === blob1.value.blobId ? blob1Bytes : blob2Bytes;

      const targetRepo = createVaultRepository(targetSql);
      expect((await targetRepo.initialize()).ok).toBe(true);

      let tmpSeq = 0;
      const sharedWriterStore = createBlobStore({
        fs: { ...targetMemFs.adapter, lockScopeKey: "shared-coord-root" },
        hash: sha256Adapter,
        nextTempName: () => `tmp-shared-writer-${++tmpSeq}`,
      });

      let sharedWriterPromise: Promise<void> | undefined;
      let promoteCount = 0;
      const restoreFsShared: BlobFsAdapter = {
        ...targetMemFs.adapter,
        lockScopeKey: "shared-coord-root",
        async promoteExclusive(from, to) {
          promoteCount++;
          if (promoteCount === 1) {
            return targetMemFs.adapter.promoteExclusive(from, to);
          }
          sharedWriterPromise = (async () => {
            const put = await sharedWriterStore.putBlob({
              chunks: [firstBytes],
            });
            expect(put.ok).toBe(true);
            if (!put.ok) return;
            expect(
              (await targetRepo.recordBlob(put.value, 1_700_000_050_000)).ok,
            ).toBe(true);
            expect(
              (
                await targetRepo.createRecording({
                  recordingId: "rec-ordinary-writer",
                  title: "Ordinary concurrent write",
                  source: "desktop_macos",
                  durationMs: 1500,
                  createdAtMs: 1_700_000_050_000,
                })
              ).ok,
            ).toBe(true);
            expect(
              (
                await targetRepo.attachTrack({
                  recordingId: "rec-ordinary-writer",
                  trackRole: "local_mic",
                  blobId: put.value.blobId,
                })
              ).ok,
            ).toBe(true);
          })();
          await new Promise((resolve) => setTimeout(resolve, 25));
          return err({
            kind: "io-error",
            path: to,
            message: "injected second blob promote failure",
          });
        },
      };
      const coordRestoreStore = createBlobStore({
        fs: restoreFsShared,
        hash: sha256Adapter,
        nextTempName: () => `tmp-coord-restore-${++tmpSeq}`,
      });

      const restoreRes = await restoreVault(exported.value, {
        blobStore: coordRestoreStore,
        repository: targetRepo,
        hash: sha256Adapter,
        restoredAtMs: 1_700_000_060_000,
      });
      expect(restoreRes.ok).toBe(false);
      expect(sharedWriterPromise).toBeDefined();
      await sharedWriterPromise;

      const rec = await targetRepo.getRecording("rec-ordinary-writer");
      expect(rec.ok).toBe(true);
      if (!rec.ok) return;
      expect(rec.value.tracks.length).toBe(1);
      const trackBlobId = rec.value.tracks[0]?.blobId;
      expect(trackBlobId).toBe(firstEntry.blobId);
      if (trackBlobId === undefined) return;
      expect(await sharedWriterStore.getVerifiedBlob(trackBlobId)).toEqual(
        ok(firstBytes),
      );
    } finally {
      source.sql.close();
      targetSql.close();
    }
  });

  test("coordinates COMMIT-failure rollback with ordinary writer so committed tracks stay readable", async () => {
    const source = createTestVault();
    const targetMemFs = createMemoryFs();
    const targetRawSql = createMemorySqliteAdapter();
    try {
      expect((await source.repository.initialize()).ok).toBe(true);
      const bytes = new TextEncoder().encode("OggS-commit-rollback-race");
      const blob = await source.blobStore.putBlob({ chunks: [bytes] });
      expect(blob.ok).toBe(true);
      if (!blob.ok) return;

      expect(
        (await source.repository.recordBlob(blob.value, 1_700_000_000_000)).ok,
      ).toBe(true);
      expect(
        (
          await source.repository.createRecording({
            recordingId: "rec-commit-race",
            title: "Commit race",
            source: "desktop_macos",
            durationMs: 1000,
            createdAtMs: 1_700_000_000_000,
          })
        ).ok,
      ).toBe(true);
      expect(
        (
          await source.repository.attachTrack({
            recordingId: "rec-commit-race",
            trackRole: "local_mic",
            blobId: blob.value.blobId,
          })
        ).ok,
      ).toBe(true);

      const exported = await exportVault({
        blobStore: source.blobStore,
        repository: source.repository,
        hash: sha256Adapter,
        exportedAtMs: 1_700_000_010_000,
      });
      expect(exported.ok).toBe(true);
      if (!exported.ok) return;

      const scopeKey = "commit-fail-race-root";
      let tmpSeq = 0;
      const restoreStore = createBlobStore({
        fs: { ...targetMemFs.adapter, lockScopeKey: scopeKey },
        hash: sha256Adapter,
        nextTempName: () => `tmp-cf-r-${++tmpSeq}`,
      });
      const writerStore = createBlobStore({
        fs: { ...targetMemFs.adapter, lockScopeKey: scopeKey },
        hash: sha256Adapter,
        nextTempName: () => `tmp-cf-w-${++tmpSeq}`,
      });

      const writerRepo = createVaultRepository(targetRawSql);
      expect((await writerRepo.initialize()).ok).toBe(true);

      let writerPromise: Promise<void> | undefined;
      let failNextRestoreCommit = true;
      const commitFailSql: SqlAdapter = {
        ...targetRawSql,
        async transaction<A, E>(
          fn: (tx: SqlExecutor) => Promise<Result<A, E>>,
        ): Promise<Result<A, E | SqlError>> {
          let sawBlobInsert = false;
          const inner = await targetRawSql.transaction<
            A,
            E | { readonly kind: "forced-commit-fail" }
          >(async (tx) => {
            const trackingTx: SqlExecutor = {
              ...tx,
              run(sql, params) {
                if (sql.includes("INTO blobs")) {
                  sawBlobInsert = true;
                }
                return tx.run(sql, params);
              },
            };
            const res = await fn(trackingTx);
            if (res.ok && sawBlobInsert && failNextRestoreCommit) {
              failNextRestoreCommit = false;
              return err({ kind: "forced-commit-fail" });
            }
            return res;
          });
          if (!inner.ok && sawBlobInsert) {
            writerPromise = (async () => {
              const put = await writerStore.putBlob({ chunks: [bytes] });
              expect(put.ok).toBe(true);
              if (!put.ok) return;
              expect(
                (await writerRepo.recordBlob(put.value, 1_700_000_050_000)).ok,
              ).toBe(true);
              expect(
                (
                  await writerRepo.createRecording({
                    recordingId: "rec-after-commit-fail",
                    title: "Writer after commit failure",
                    source: "desktop_macos",
                    durationMs: 1200,
                    createdAtMs: 1_700_000_050_000,
                  })
                ).ok,
              ).toBe(true);
              expect(
                (
                  await writerRepo.attachTrack({
                    recordingId: "rec-after-commit-fail",
                    trackRole: "local_mic",
                    blobId: put.value.blobId,
                  })
                ).ok,
              ).toBe(true);
            })();
            await new Promise((resolve) => setTimeout(resolve, 25));
            return err({
              kind: "sql-error",
              message: "injected COMMIT failure",
            });
          }
          if (!inner.ok) {
            const e = inner.error;
            if (
              typeof e === "object" &&
              e !== null &&
              "kind" in e &&
              e.kind === "forced-commit-fail"
            ) {
              return err({
                kind: "sql-error",
                message: "injected COMMIT failure",
              });
            }
            return err(e);
          }
          return inner;
        },
      };

      const restoreRepo = createVaultRepository(commitFailSql);
      const restoreRes = await restoreVault(exported.value, {
        blobStore: restoreStore,
        repository: restoreRepo,
        hash: sha256Adapter,
        restoredAtMs: 1_700_000_060_000,
      });
      expect(restoreRes.ok).toBe(false);
      expect(writerPromise).toBeDefined();
      await writerPromise;

      const rec = await writerRepo.getRecording("rec-after-commit-fail");
      expect(rec.ok).toBe(true);
      if (!rec.ok) return;
      expect(rec.value.tracks.length).toBe(1);
      expect(await writerStore.getVerifiedBlob(blob.value.blobId)).toEqual(
        ok(bytes),
      );
    } finally {
      source.sql.close();
      targetRawSql.close();
    }
  });

  test("waits for active ordinary writer before acquiring exclusive restore barrier and preserves pre-existing blob", async () => {
    const source = createTestVault();
    const targetMemFs = createMemoryFs();
    const targetSql = createMemorySqliteAdapter();
    try {
      expect((await source.repository.initialize()).ok).toBe(true);
      const bytes = new TextEncoder().encode("OggS-preexisting-writer-race");
      const blob = await source.blobStore.putBlob({ chunks: [bytes] });
      expect(blob.ok).toBe(true);
      if (!blob.ok) return;

      expect(
        (await source.repository.recordBlob(blob.value, 1_700_000_000_000)).ok,
      ).toBe(true);
      expect(
        (
          await source.repository.createRecording({
            recordingId: "rec-pre-archive",
            title: "Pre-existing race archive",
            source: "desktop_macos",
            durationMs: 1000,
            createdAtMs: 1_700_000_000_000,
          })
        ).ok,
      ).toBe(true);
      expect(
        (
          await source.repository.attachTrack({
            recordingId: "rec-pre-archive",
            trackRole: "local_mic",
            blobId: blob.value.blobId,
          })
        ).ok,
      ).toBe(true);

      const exported = await exportVault({
        blobStore: source.blobStore,
        repository: source.repository,
        hash: sha256Adapter,
        exportedAtMs: 1_700_000_010_000,
      });
      expect(exported.ok).toBe(true);
      if (!exported.ok) return;

      const scopeKey = "pre-existing-writer-root";
      let writerInPutBlob: () => void = () => {};
      const writerStarted = new Promise<void>((resolve) => {
        writerInPutBlob = resolve;
      });
      let releaseWriter: () => void = () => {};
      const writerGate = new Promise<void>((resolve) => {
        releaseWriter = resolve;
      });

      let tmpSeq = 0;
      const writerStore = createBlobStore({
        fs: {
          ...targetMemFs.adapter,
          lockScopeKey: scopeKey,
          async writeTemp(tempName, chunks) {
            const res = await targetMemFs.adapter.writeTemp(tempName, chunks);
            writerInPutBlob();
            await writerGate;
            return res;
          },
        },
        hash: sha256Adapter,
        nextTempName: () => `tmp-pre-w-${++tmpSeq}`,
      });
      const restoreStore = createBlobStore({
        fs: { ...targetMemFs.adapter, lockScopeKey: scopeKey },
        hash: sha256Adapter,
        nextTempName: () => `tmp-pre-r-${++tmpSeq}`,
      });
      const targetRepo = createVaultRepository(targetSql);
      expect((await targetRepo.initialize()).ok).toBe(true);

      const writerPromise = (async () => {
        const put = await writerStore.putBlob({ chunks: [bytes] });
        expect(put.ok).toBe(true);
        if (!put.ok) return false;
        const recBlob = await targetRepo.recordBlob(
          put.value,
          1_700_000_020_000,
        );
        if (!recBlob.ok) return false;
        const rec = await targetRepo.createRecording({
          recordingId: "rec-pre-writer",
          title: "In-flight writer",
          source: "desktop_macos",
          durationMs: 900,
          createdAtMs: 1_700_000_020_000,
        });
        if (!rec.ok) return false;
        const track = await targetRepo.attachTrack({
          recordingId: "rec-pre-writer",
          trackRole: "local_mic",
          blobId: put.value.blobId,
        });
        return track.ok;
      })();

      await writerStarted;
      const restorePromise = restoreVault(exported.value, {
        blobStore: restoreStore,
        repository: targetRepo,
        hash: sha256Adapter,
        restoredAtMs: 1_700_000_030_000,
      });
      await new Promise((resolve) => setTimeout(resolve, 15));
      releaseWriter();

      const [restoreRes, writerOk] = await Promise.all([
        restorePromise,
        writerPromise,
      ]);
      expect(restoreRes).toEqual(err({ kind: "target-vault-not-empty" }));
      expect(writerOk).toBe(true);
      expect(await restoreStore.getVerifiedBlob(blob.value.blobId)).toEqual(
        ok(bytes),
      );
    } finally {
      source.sql.close();
      targetSql.close();
    }
  });
});
