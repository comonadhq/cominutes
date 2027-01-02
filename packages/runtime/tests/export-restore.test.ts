import { describe, expect, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";
import {
  DEFAULT_RECORDING_POLICY,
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
  restoreVault,
  restoreVaultFromJson,
  revokeDevice,
  serializeVaultArchive,
  type BlobIoError,
  type RecordingPolicy,
  type SqlError,
  type SyncOp,
} from "@cominutes/core";
import {
  createBunBlobFsAdapter,
  createBunSqliteAdapter,
  createNodeCryptoAdapter,
} from "../src/bun";
import { canonicalScopePath } from "../src/scope-path";

function openDiskVault(rootDir: string) {
  const crypto = createNodeCryptoAdapter();
  const fsAdapter = createBunBlobFsAdapter(rootDir);
  let tempSeq = 0;
  const blobStore = createBlobStore({
    fs: fsAdapter,
    hash: crypto,
    nextTempName: () => `tmp-${++tempSeq}`,
  });
  const sql = createBunSqliteAdapter(join(rootDir, "vault.sqlite"));
  const repository = createVaultRepository(sql);
  return { crypto, fsAdapter, blobStore, sql, repository };
}

describe("On-disk Bun SQLite + FS vault export and restore parity (I2.9, A3)", () => {
  test("exports a full on-disk vault and restores identically into a brand new empty vault with hosted services disabled", async () => {
    const sourceDir = mkdtempSync(join(tmpdir(), "cominutes-export-src-"));
    const restoreDir = mkdtempSync(join(tmpdir(), "cominutes-export-dst-"));
    const bundlePath = join(sourceDir, "vault-export.json");

    try {
      const src = openDiskVault(sourceDir);
      expect((await src.repository.initialize()).ok).toBe(true);
      expect(src.sql.journalMode()).toBe("wal");

      const micBytes = new TextEncoder().encode(
        "OggS-dual-track-mic-48k-opus-synthetic-payload-01",
      );
      const sysBytes = new TextEncoder().encode(
        "OggS-dual-track-sys-48k-opus-synthetic-payload-02",
      );
      const plaudBytes = new TextEncoder().encode(
        "OggS-plaud-note-48k-opus-synthetic-payload-03",
      );

      const micBlob = await src.blobStore.putBlob({ chunks: [micBytes] });
      const sysBlob = await src.blobStore.putBlob({ chunks: [sysBytes] });
      const plaudBlob = await src.blobStore.putBlob({ chunks: [plaudBytes] });
      expect(micBlob.ok && sysBlob.ok && plaudBlob.ok).toBe(true);
      if (!micBlob.ok || !sysBlob.ok || !plaudBlob.ok) return;

      expect(
        (await src.repository.recordBlob(micBlob.value, 1_700_000_000_000)).ok,
      ).toBe(true);
      expect(
        (await src.repository.recordBlob(sysBlob.value, 1_700_000_000_100)).ok,
      ).toBe(true);
      expect(
        (await src.repository.recordBlob(plaudBlob.value, 1_700_000_000_200))
          .ok,
      ).toBe(true);

      const badExpected = parseBlobId("d".repeat(64));
      expect(badExpected.ok).toBe(true);
      if (!badExpected.ok) return;
      const quarantined = await src.blobStore.putBlob({
        chunks: [new TextEncoder().encode("corrupt-capture-chunk")],
        expectedBlobId: badExpected.value,
      });
      expect(quarantined.ok).toBe(false);
      if (quarantined.ok || quarantined.error.kind !== "quarantined") return;
      expect(
        (
          await src.repository.recordQuarantinedBlob(
            quarantined.error.state,
            21,
            1_700_000_000_300,
          )
        ).ok,
      ).toBe(true);

      const hubPolicy: RecordingPolicy = {
        inference: { audio: "LocalOnly", text: "CloudAllowed" },
        visibility: "HubMcpOnly",
      };
      const mirrorPolicy: RecordingPolicy = {
        inference: { audio: "LocalOnly", text: "LocalOnly" },
        visibility: "CloudMirrorEncrypted",
      };

      expect(
        (
          await src.repository.createRecording({
            recordingId: "rec-meeting-1",
            title: "Q1 Architecture Review",
            source: "desktop_macos",
            policy: DEFAULT_RECORDING_POLICY,
            durationMs: 240_000,
            createdAtMs: 1_700_000_000_000,
          })
        ).ok,
      ).toBe(true);
      expect(
        (
          await src.repository.updateRecordingPolicy(
            "rec-meeting-1",
            hubPolicy,
            {
              expectedPolicyVersion: 1,
              updatedAtMs: 1_700_000_005_000,
            },
          )
        ).ok,
      ).toBe(true);

      expect(
        (
          await src.repository.createRecording({
            recordingId: "rec-meeting-2",
            title: "Field Note Sync",
            source: "plaud_note",
            policy: mirrorPolicy,
            durationMs: 60_000,
            createdAtMs: 1_700_000_001_000,
          })
        ).ok,
      ).toBe(true);

      const peaks = computeWaveformPeaks([0.0, 0.35, -0.75, 0.95], 4);
      expect(peaks.ok).toBe(true);
      if (!peaks.ok) return;

      expect(
        (
          await src.repository.attachTrack({
            recordingId: "rec-meeting-1",
            trackRole: "local_mic",
            blobId: micBlob.value.blobId,
            waveformPeaks: peaks.value,
          })
        ).ok,
      ).toBe(true);
      expect(
        (
          await src.repository.attachTrack({
            recordingId: "rec-meeting-1",
            trackRole: "system_audio",
            blobId: sysBlob.value.blobId,
            waveformPeaks: peaks.value,
          })
        ).ok,
      ).toBe(true);
      expect(
        (
          await src.repository.attachTrack({
            recordingId: "rec-meeting-2",
            trackRole: "plaud_mixed",
            blobId: plaudBlob.value.blobId,
          })
        ).ok,
      ).toBe(true);

      expect(
        (
          await src.repository.upsertTranscriptSegments("rec-meeting-1", [
            {
              segmentId: "seg-101",
              trackRole: "local_mic",
              speakerLabel: "Owner",
              startMs: 0,
              endMs: 2500,
              text: "Every vault backup must pass SHA-256 verification before restore.",
              revision: 1,
            },
            {
              segmentId: "seg-102",
              trackRole: "system_audio",
              speakerLabel: "Collaborator",
              startMs: 2600,
              endMs: 5400,
              text: "Causal CRDT sync logs guarantee identical convergence offline.",
              revision: 1,
            },
          ])
        ).ok,
      ).toBe(true);

      expect(
        (
          await src.repository.upsertTranscriptSegments("rec-meeting-2", [
            {
              segmentId: "seg-201",
              trackRole: "plaud_mixed",
              startMs: 0,
              endMs: 3000,
              text: "Encrypted mirror visibility never unlocks cloud audio inference.",
              revision: 1,
            },
          ])
        ).ok,
      ).toBe(true);

      const kp1 = src.crypto.generateEd25519KeyPair();
      const kp2 = src.crypto.generateEd25519KeyPair();
      const dev1Res = await deriveDeviceId(kp1.publicKeyHex, src.crypto);
      const dev2Res = await deriveDeviceId(kp2.publicKeyHex, src.crypto);
      expect(dev1Res.ok && dev2Res.ok).toBe(true);
      if (!dev1Res.ok || !dev2Res.ok) return;

      const paired1 = await createPairedDevice({
        deviceId: dev1Res.value,
        label: "Primary Mac",
        publicKeyHex: kp1.publicKeyHex,
        createdAtMs: 1_700_000_000_000,
        hash: src.crypto,
      });
      const paired2 = await createPairedDevice({
        deviceId: dev2Res.value,
        label: "Retired Laptop",
        publicKeyHex: kp2.publicKeyHex,
        createdAtMs: 1_700_000_000_500,
        hash: src.crypto,
      });
      expect(paired1.ok && paired2.ok).toBe(true);
      if (!paired1.ok || !paired2.ok) return;

      expect((await src.repository.registerDevice(paired1.value)).ok).toBe(
        true,
      );
      expect((await src.repository.registerDevice(paired2.value)).ok).toBe(
        true,
      );
      expect(
        (
          await src.repository.revokeDevice(
            revokeDevice(paired2.value, 1_700_000_009_000, "rotated"),
          )
        ).ok,
      ).toBe(true);

      const op1Id = makeOpId(dev1Res.value, 1);
      const op2Id = makeOpId(dev1Res.value, 2);
      const op3Id = makeOpId(dev1Res.value, 3);
      const hlc1 = createHlc(dev1Res.value, 1_700_000_000_000, 0);
      const hlc2 = createHlc(dev1Res.value, 1_700_000_005_000, 0);
      const hlc3 = createHlc(dev1Res.value, 1_700_000_006_000, 0);
      expect(
        op1Id.ok && op2Id.ok && op3Id.ok && hlc1.ok && hlc2.ok && hlc3.ok,
      ).toBe(true);
      if (
        !op1Id.ok ||
        !op2Id.ok ||
        !op3Id.ok ||
        !hlc1.ok ||
        !hlc2.ok ||
        !hlc3.ok
      ) {
        return;
      }

      const ops: readonly SyncOp[] = [
        {
          kind: "CreateRecording",
          opId: op1Id.value,
          hlc: hlc1.value,
          deps: [],
          recordingId: "rec-meeting-1",
          title: "Q1 Architecture Review",
          source: "desktop_macos",
          policy: DEFAULT_RECORDING_POLICY,
          durationMs: 240_000,
          createdAtMs: 1_700_000_000_000,
        },
        {
          kind: "SetRecordingPolicy",
          opId: op2Id.value,
          hlc: hlc2.value,
          deps: [op1Id.value],
          recordingId: "rec-meeting-1",
          policy: hubPolicy,
        },
        {
          kind: "AddTag",
          opId: op3Id.value,
          hlc: hlc3.value,
          deps: [op2Id.value],
          recordingId: "rec-meeting-1",
          tag: "milestone-1",
        },
      ];

      expect((await src.repository.appendSyncOps(ops)).ok).toBe(true);
      const duplicateBatch = await src.repository.appendSyncOps(ops);
      expect(duplicateBatch).toEqual(ok({ insertedCount: 0 }));

      const srcRecordings = await src.repository.listRecordings();
      const srcSegments = await src.repository.listTranscriptSegments();
      const srcDevices = await src.repository.listDevices();
      const srcSyncOps = await src.repository.listSyncOps();
      const srcSearch1 = await src.repository.searchTranscripts({
        text: "SHA-256 verification",
        limit: 10,
      });
      const srcSearch2 = await src.repository.searchTranscripts({
        text: "convergence offline",
        limit: 10,
      });
      expect(
        srcRecordings.ok &&
          srcSegments.ok &&
          srcDevices.ok &&
          srcSyncOps.ok &&
          srcSearch1.ok &&
          srcSearch2.ok,
      ).toBe(true);
      if (
        !srcRecordings.ok ||
        !srcSegments.ok ||
        !srcDevices.ok ||
        !srcSyncOps.ok ||
        !srcSearch1.ok ||
        !srcSearch2.ok
      ) {
        return;
      }

      const exported = await exportVault({
        blobStore: src.blobStore,
        repository: src.repository,
        hash: src.crypto,
        exportedAtMs: 1_700_000_050_000,
      });
      expect(exported.ok).toBe(true);
      if (!exported.ok) return;
      expect(exported.value.hostedServicesEnabled).toBe(false);

      const bundleJson = serializeVaultArchive(exported.value);
      writeFileSync(bundlePath, bundleJson, "utf8");
      src.sql.close();

      const dst = openDiskVault(restoreDir);
      try {
        const rawBundle = readFileSync(bundlePath, "utf8");
        const restoreRes = await restoreVaultFromJson(rawBundle, {
          blobStore: dst.blobStore,
          repository: dst.repository,
          hash: dst.crypto,
          restoredAtMs: 1_700_000_060_000,
        });
        expect(restoreRes.ok).toBe(true);
        if (!restoreRes.ok) return;

        expect(dst.sql.journalMode()).toBe("wal");
        expect(restoreRes.value.blobCount).toBe(3);
        expect(restoreRes.value.recordingCount).toBe(2);
        expect(restoreRes.value.transcriptSegmentCount).toBe(3);
        expect(restoreRes.value.deviceCount).toBe(2);
        expect(restoreRes.value.syncOpCount).toBe(3);

        const expectedBlobMap = new Map([
          [micBlob.value.blobId, micBytes],
          [sysBlob.value.blobId, sysBytes],
          [plaudBlob.value.blobId, plaudBytes],
        ]);
        for (const [blobId, expectedBytes] of expectedBlobMap.entries()) {
          expect(existsSync(join(restoreDir, blobRelativePath(blobId)))).toBe(
            true,
          );
          const verified = await dst.blobStore.getVerifiedBlob(blobId);
          expect(verified.ok).toBe(true);
          if (!verified.ok) return;
          expect(verified.value).toEqual(expectedBytes);
        }

        expect(await dst.repository.listRecordings()).toEqual(
          ok(srcRecordings.value),
        );
        expect(await dst.repository.listTranscriptSegments()).toEqual(
          ok(srcSegments.value),
        );
        expect(await dst.repository.listDevices()).toEqual(
          ok(srcDevices.value),
        );
        expect(await dst.repository.listSyncOps()).toEqual(
          ok(srcSyncOps.value),
        );
        expect(
          await dst.repository.searchTranscripts({
            text: "SHA-256 verification",
            limit: 10,
          }),
        ).toEqual(ok(srcSearch1.value));
        expect(
          await dst.repository.searchTranscripts({
            text: "convergence offline",
            limit: 10,
          }),
        ).toEqual(ok(srcSearch2.value));

        expect(materializeVaultState(restoreRes.value.syncLog)).toEqual(
          materializeVaultState(applySyncOps(emptySyncLogState(), ops)),
        );

        const reExported = await exportVault({
          blobStore: dst.blobStore,
          repository: dst.repository,
          hash: dst.crypto,
          exportedAtMs: 1_700_000_050_000,
        });
        expect(reExported.ok).toBe(true);
        if (!reExported.ok) return;
        expect(serializeVaultArchive(reExported.value)).toBe(bundleJson);
      } finally {
        dst.sql.close();
      }
    } finally {
      rmSync(sourceDir, { recursive: true, force: true });
      rmSync(restoreDir, { recursive: true, force: true });
    }
  });

  test("rejects tampered on-disk archive by quarantining corrupt blob and leaving fresh vault empty", async () => {
    const sourceDir = mkdtempSync(join(tmpdir(), "cominutes-tamper-src-"));
    const targetDir = mkdtempSync(join(tmpdir(), "cominutes-tamper-dst-"));

    try {
      const src = openDiskVault(sourceDir);
      expect((await src.repository.initialize()).ok).toBe(true);
      const originalBytes = new TextEncoder().encode(
        "OggS-original-verified-audio",
      );
      const stored = await src.blobStore.putBlob({ chunks: [originalBytes] });
      expect(stored.ok).toBe(true);
      if (!stored.ok) return;

      expect(
        (await src.repository.recordBlob(stored.value, 1_700_000_000_000)).ok,
      ).toBe(true);
      expect(
        (
          await src.repository.createRecording({
            recordingId: "rec-secure",
            title: "Sensitive review",
            source: "desktop_macos",
            durationMs: 15_000,
            createdAtMs: 1_700_000_000_000,
          })
        ).ok,
      ).toBe(true);
      expect(
        (
          await src.repository.attachTrack({
            recordingId: "rec-secure",
            trackRole: "local_mic",
            blobId: stored.value.blobId,
          })
        ).ok,
      ).toBe(true);
      expect(
        (
          await src.repository.upsertTranscriptSegments("rec-secure", [
            {
              segmentId: "seg-sec-1",
              trackRole: "local_mic",
              startMs: 0,
              endMs: 1000,
              text: "Secret keyword must never enter a tampered restore.",
              revision: 1,
            },
          ])
        ).ok,
      ).toBe(true);

      const exported = await exportVault({
        blobStore: src.blobStore,
        repository: src.repository,
        hash: src.crypto,
        exportedAtMs: 1_700_000_010_000,
      });
      expect(exported.ok).toBe(true);
      if (!exported.ok) return;
      src.sql.close();

      const rawOriginal = serializeVaultArchive(exported.value);
      const originalB64 = Buffer.from(originalBytes).toString("base64");
      const corruptB64 = Buffer.from(
        "OggS-tampered-verified-audio",
        "utf8",
      ).toString("base64");
      const tamperedJson = rawOriginal.replace(originalB64, corruptB64);
      expect(tamperedJson).not.toBe(rawOriginal);

      const dst = openDiskVault(targetDir);
      try {
        const res = await restoreVaultFromJson(tamperedJson, {
          blobStore: dst.blobStore,
          repository: dst.repository,
          hash: dst.crypto,
          restoredAtMs: 1_700_000_020_000,
        });
        expect(res.ok).toBe(false);
        if (res.ok) return;
        expect(res.error.kind).toBe("blob-tampered");
        if (res.error.kind !== "blob-tampered") return;

        expect(
          existsSync(join(targetDir, blobRelativePath(stored.value.blobId))),
        ).toBe(false);
        expect(
          existsSync(join(targetDir, res.error.quarantined.quarantinePath)),
        ).toBe(true);
        expect(await dst.repository.listRecordings()).toEqual(ok([]));
        expect(await dst.repository.listTranscriptSegments()).toEqual(ok([]));
        expect(await dst.repository.listDevices()).toEqual(ok([]));
        expect(await dst.repository.listSyncOps()).toEqual(ok([]));
        expect(
          await dst.repository.searchTranscripts({
            text: "Secret keyword",
            limit: 10,
          }),
        ).toEqual(ok([]));
      } finally {
        dst.sql.close();
      }
    } finally {
      rmSync(sourceDir, { recursive: true, force: true });
      rmSync(targetDir, { recursive: true, force: true });
    }
  });

  test("rejects policy-tampered on-disk archive before writing any blobs or SQLite metadata", async () => {
    const sourceDir = mkdtempSync(join(tmpdir(), "cominutes-policy-src-"));
    const targetDir = mkdtempSync(join(tmpdir(), "cominutes-policy-dst-"));

    try {
      const src = openDiskVault(sourceDir);
      expect((await src.repository.initialize()).ok).toBe(true);
      const stored = await src.blobStore.putBlob({
        chunks: [new TextEncoder().encode("OggS-local-policy-guard")],
      });
      expect(stored.ok).toBe(true);
      if (!stored.ok) return;

      expect(
        (await src.repository.recordBlob(stored.value, 1_700_000_000_000)).ok,
      ).toBe(true);
      expect(
        (
          await src.repository.createRecording({
            recordingId: "rec-policy",
            title: "LocalOnly Meeting",
            source: "desktop_macos",
            policy: DEFAULT_RECORDING_POLICY,
            durationMs: 12_000,
            createdAtMs: 1_700_000_000_000,
          })
        ).ok,
      ).toBe(true);

      const exported = await exportVault({
        blobStore: src.blobStore,
        repository: src.repository,
        hash: src.crypto,
        exportedAtMs: 1_700_000_010_000,
      });
      expect(exported.ok).toBe(true);
      if (!exported.ok) return;
      src.sql.close();

      const tampered = serializeVaultArchive(exported.value).replace(
        '"audio":"LocalOnly"',
        '"audio":"CloudAllowed"',
      );

      const dst = openDiskVault(targetDir);
      try {
        const res = await restoreVaultFromJson(tampered, {
          blobStore: dst.blobStore,
          repository: dst.repository,
          hash: dst.crypto,
          restoredAtMs: 1_700_000_020_000,
        });
        expect(res.ok).toBe(false);
        if (res.ok) return;
        expect(res.error.kind).toBe("manifest-tampered");
        expect(
          existsSync(join(targetDir, blobRelativePath(stored.value.blobId))),
        ).toBe(false);
        expect(await dst.repository.listRecordings()).toEqual(ok([]));
      } finally {
        dst.sql.close();
      }
    } finally {
      rmSync(sourceDir, { recursive: true, force: true });
      rmSync(targetDir, { recursive: true, force: true });
    }
  });

  test("Bun SQLite serializes transactions so concurrent writes never roll back across transactions or tear snapshots", async () => {
    const sql = createBunSqliteAdapter(":memory:");
    const repo = createVaultRepository(sql);
    try {
      expect((await repo.initialize()).ok).toBe(true);

      let txStarted: () => void = () => {};
      const txStartedPromise = new Promise<void>((resolve) => {
        txStarted = resolve;
      });
      let allowRollback: () => void = () => {};
      const rollbackGate = new Promise<void>((resolve) => {
        allowRollback = resolve;
      });

      const txPromise = sql.transaction<void, { readonly kind: "abort" }>(
        async (tx) => {
          const ins = await tx.run(
            `INSERT INTO recordings
               (recording_id, title, source, audio_inference_policy, text_inference_policy, mcp_visibility, duration_ms, created_at_ms, updated_at_ms)
             VALUES ('rec-rolled-back', 'Transient', 'import', 'LocalOnly', 'LocalOnly', 'LocalOnly', 1000, 1000, 1000)`,
          );
          expect(ins.ok).toBe(true);
          txStarted();
          await rollbackGate;
          return err({ kind: "abort" });
        },
      );

      await txStartedPromise;
      const concurrentWritePromise = repo.createRecording({
        recordingId: "rec-concurrent-survivor",
        title: "Must survive rollback of other transaction",
        source: "desktop_macos",
        durationMs: 2000,
        createdAtMs: 2000,
      });

      allowRollback();
      const [txRes, writeRes] = await Promise.all([
        txPromise,
        concurrentWritePromise,
      ]);
      expect(txRes.ok).toBe(false);
      expect(writeRes.ok).toBe(true);

      const listed = await repo.listRecordings();
      expect(listed.ok).toBe(true);
      if (!listed.ok) return;
      expect(listed.value.map((r) => r.recordingId)).toEqual([
        "rec-concurrent-survivor",
      ]);

      const [snapRes, secondWriteRes] = await Promise.all([
        repo.readVaultSnapshot(),
        repo.createRecording({
          recordingId: "rec-after-snap",
          title: "After snapshot",
          source: "import",
          durationMs: 1000,
          createdAtMs: 3000,
        }),
      ]);
      expect(snapRes.ok).toBe(true);
      expect(secondWriteRes.ok).toBe(true);
      if (!snapRes.ok) return;
      expect(snapRes.value.recordings.map((r) => r.recordingId)).toEqual([
        "rec-concurrent-survivor",
      ]);

      const sql2 = createBunSqliteAdapter(":memory:");
      const repo2 = createVaultRepository(sql2);
      try {
        expect((await repo2.initialize()).ok).toBe(true);
        const [restoreSnapRes, concurrentCreateRes] = await Promise.all([
          repo2.restoreVaultSnapshot({
            blobs: [],
            recordings: [
              {
                recordingId: "rec-restored-1",
                title: "Restored recording",
                source: "desktop_macos",
                policy: DEFAULT_RECORDING_POLICY,
                policyVersion: 1,
                durationMs: 1000,
                createdAtMs: 1000,
                updatedAtMs: 1000,
                tracks: [],
              },
            ],
            transcriptSegments: [],
            devices: [],
            syncOps: [],
          }),
          repo2.createRecording({
            recordingId: "rec-created-concurrent",
            title: "Concurrent create",
            source: "import",
            durationMs: 500,
            createdAtMs: 2000,
          }),
        ]);
        expect(restoreSnapRes.ok).toBe(true);
        expect(concurrentCreateRes.ok).toBe(true);
        const finalRecs = await repo2.listRecordings();
        expect(finalRecs.ok).toBe(true);
        if (!finalRecs.ok) return;
        expect(finalRecs.value.map((r) => r.recordingId)).toEqual([
          "rec-created-concurrent",
          "rec-restored-1",
        ]);
      } finally {
        sql2.close();
      }
    } finally {
      sql.close();
    }
  });

  test("rejects on-disk restore when an unrelated canonical blob file exists under blobs/sha256", async () => {
    const sourceDir = mkdtempSync(join(tmpdir(), "cominutes-dirty-src-"));
    const targetDir = mkdtempSync(join(tmpdir(), "cominutes-dirty-dst-"));
    try {
      const src = openDiskVault(sourceDir);
      expect((await src.repository.initialize()).ok).toBe(true);
      const exported = await exportVault({
        blobStore: src.blobStore,
        repository: src.repository,
        hash: src.crypto,
        exportedAtMs: 1_700_000_010_000,
      });
      expect(exported.ok).toBe(true);
      if (!exported.ok) return;
      src.sql.close();

      const dst = openDiskVault(targetDir);
      try {
        const unrelated = await dst.blobStore.putBlob({
          chunks: [new TextEncoder().encode("OggS-unrelated-disk-blob")],
        });
        expect(unrelated.ok).toBe(true);

        const res = await restoreVaultFromJson(
          serializeVaultArchive(exported.value),
          {
            blobStore: dst.blobStore,
            repository: dst.repository,
            hash: dst.crypto,
            restoredAtMs: 1_700_000_020_000,
          },
        );
        expect(res).toEqual(err({ kind: "target-vault-not-empty" }));
      } finally {
        dst.sql.close();
      }
    } finally {
      rmSync(sourceDir, { recursive: true, force: true });
      rmSync(targetDir, { recursive: true, force: true });
    }
  });

  test("serializes concurrent on-disk restores across two distinct BlobStore and VaultRepository instances on the same directory", async () => {
    const sourceDir = mkdtempSync(join(tmpdir(), "cominutes-share-src-"));
    const targetDir = mkdtempSync(join(tmpdir(), "cominutes-share-dst-"));
    try {
      const src = openDiskVault(sourceDir);
      expect((await src.repository.initialize()).ok).toBe(true);
      const audioBytes = new TextEncoder().encode(
        "OggS-shared-lock-concurrent-restore",
      );
      const stored = await src.blobStore.putBlob({ chunks: [audioBytes] });
      expect(stored.ok).toBe(true);
      if (!stored.ok) return;
      expect(
        (await src.repository.recordBlob(stored.value, 1_700_000_000_000)).ok,
      ).toBe(true);
      expect(
        (
          await src.repository.createRecording({
            recordingId: "rec-shared-lock",
            title: "Shared lock restore",
            source: "desktop_macos",
            durationMs: 2000,
            createdAtMs: 1_700_000_000_000,
          })
        ).ok,
      ).toBe(true);
      expect(
        (
          await src.repository.attachTrack({
            recordingId: "rec-shared-lock",
            trackRole: "local_mic",
            blobId: stored.value.blobId,
          })
        ).ok,
      ).toBe(true);
      const exported = await exportVault({
        blobStore: src.blobStore,
        repository: src.repository,
        hash: src.crypto,
        exportedAtMs: 1_700_000_010_000,
      });
      expect(exported.ok).toBe(true);
      if (!exported.ok) return;
      src.sql.close();

      const dst1 = openDiskVault(targetDir);
      const dst2 = openDiskVault(targetDir);
      try {
        const [r1, r2] = await Promise.all([
          restoreVaultFromJson(serializeVaultArchive(exported.value), {
            blobStore: dst1.blobStore,
            repository: dst1.repository,
            hash: dst1.crypto,
            restoredAtMs: 1_700_000_020_000,
          }),
          restoreVaultFromJson(serializeVaultArchive(exported.value), {
            blobStore: dst2.blobStore,
            repository: dst2.repository,
            hash: dst2.crypto,
            restoredAtMs: 1_700_000_021_000,
          }),
        ]);
        const successes = [r1, r2].filter((r) => r.ok);
        const failures = [r1, r2].filter((r) => !r.ok);
        expect(successes.length).toBe(1);
        expect(failures.length).toBe(1);
        expect(failures[0]?.error).toEqual({ kind: "target-vault-not-empty" });

        const verified = await dst1.blobStore.getVerifiedBlob(
          stored.value.blobId,
        );
        expect(verified).toEqual(ok(audioBytes));
      } finally {
        dst1.sql.close();
        dst2.sql.close();
      }
    } finally {
      rmSync(sourceDir, { recursive: true, force: true });
      rmSync(targetDir, { recursive: true, force: true });
    }
  });

  test("cleans up orphaned canonical link when promoteExclusive directory fsync fails so retry succeeds cleanly", async () => {
    const sourceDir = mkdtempSync(join(tmpdir(), "cominutes-fsync-src-"));
    const targetDir = mkdtempSync(join(tmpdir(), "cominutes-fsync-dst-"));
    try {
      const src = openDiskVault(sourceDir);
      expect((await src.repository.initialize()).ok).toBe(true);
      const audioBytes = new TextEncoder().encode(
        "OggS-promote-exclusive-dir-fsync-failure",
      );
      const stored = await src.blobStore.putBlob({ chunks: [audioBytes] });
      expect(stored.ok).toBe(true);
      if (!stored.ok) return;

      expect(
        (await src.repository.recordBlob(stored.value, 1_700_000_000_000)).ok,
      ).toBe(true);
      expect(
        (
          await src.repository.createRecording({
            recordingId: "rec-fsync-retry",
            title: "Fsync failure recovery",
            source: "desktop_macos",
            durationMs: 3000,
            createdAtMs: 1_700_000_000_000,
          })
        ).ok,
      ).toBe(true);
      expect(
        (
          await src.repository.attachTrack({
            recordingId: "rec-fsync-retry",
            trackRole: "local_mic",
            blobId: stored.value.blobId,
          })
        ).ok,
      ).toBe(true);

      const exported = await exportVault({
        blobStore: src.blobStore,
        repository: src.repository,
        hash: src.crypto,
        exportedAtMs: 1_700_000_010_000,
      });
      expect(exported.ok).toBe(true);
      if (!exported.ok) return;
      src.sql.close();

      let failSyncDir = true;
      const crypto = createNodeCryptoAdapter();
      const dstFs = createBunBlobFsAdapter(targetDir, {
        async syncDir(): Promise<void> {
          if (failSyncDir) {
            throw Object.assign(new Error("dir sync EIO"), { code: "EIO" });
          }
        },
      });
      let tempSeq = 0;
      const dstBlobStore = createBlobStore({
        fs: dstFs,
        hash: crypto,
        nextTempName: () => `tmp-fsync-${++tempSeq}`,
      });
      const dstSql = createBunSqliteAdapter(join(targetDir, "vault.sqlite"));
      const dstRepo = createVaultRepository(dstSql);

      try {
        const failed = await restoreVault(exported.value, {
          blobStore: dstBlobStore,
          repository: dstRepo,
          hash: crypto,
          restoredAtMs: 1_700_000_020_000,
        });
        expect(failed.ok).toBe(false);
        if (failed.ok) return;
        expect(failed.error.kind).toBe("blob-store-error");
        if (failed.error.kind !== "blob-store-error") return;
        expect(failed.error.error.kind).toBe("io");
        if (failed.error.error.kind !== "io") return;
        expect(failed.error.error.error.kind).toBe("io-error");
        if (failed.error.error.error.kind !== "io-error") return;
        expect(failed.error.error.error.message).toContain("dir sync EIO");

        expect(await dstBlobStore.hasAnyBlobs()).toEqual(ok(false));
        expect(
          existsSync(join(targetDir, blobRelativePath(stored.value.blobId))),
        ).toBe(false);
        const tmpDir = join(targetDir, ".tmp");
        expect(existsSync(tmpDir) ? readdirSync(tmpDir) : []).toEqual([]);

        failSyncDir = false;
        const retried = await restoreVault(exported.value, {
          blobStore: dstBlobStore,
          repository: dstRepo,
          hash: crypto,
          restoredAtMs: 1_700_000_030_000,
        });
        expect(retried.ok).toBe(true);
        if (!retried.ok) return;
        expect(retried.value.blobCount).toBe(1);
        expect(retried.value.recordingCount).toBe(1);
        expect(await dstBlobStore.getVerifiedBlob(stored.value.blobId)).toEqual(
          ok(audioBytes),
        );

        const cleanupFailFs = createBunBlobFsAdapter(targetDir, {
          async syncDir(): Promise<void> {
            throw Object.assign(new Error("dir sync EIO"), { code: "EIO" });
          },
          async unlinkFile(): Promise<void> {
            throw new Error("unlink EACCES");
          },
        });
        const tmpRes = await cleanupFailFs.writeTemp("cleanup-fail-src", [
          new TextEncoder().encode("cleanup-fail-payload"),
        ]);
        expect(tmpRes.ok).toBe(true);
        if (!tmpRes.ok) return;
        const promoteFailed = await cleanupFailFs.promoteExclusive(
          tmpRes.value,
          "blobs/sha256/ff/cleanup-fail-target",
        );
        expect(promoteFailed.ok).toBe(false);
        if (promoteFailed.ok) return;
        expect(promoteFailed.error.kind).toBe("io-error");
        if (promoteFailed.error.kind !== "io-error") return;
        expect(promoteFailed.error.message).toContain("dir sync EIO");
        expect(promoteFailed.error.message).toContain("unlink EACCES");
      } finally {
        dstSql.close();
      }
    } finally {
      rmSync(sourceDir, { recursive: true, force: true });
      rmSync(targetDir, { recursive: true, force: true });
    }
  });

  test("coordinates failing restore rollback and pre-existing writer across separate Bun SQLite and FS instances on the same root", async () => {
    const sourceDir = mkdtempSync(join(tmpdir(), "cominutes-race-src-"));
    const targetDir1 = mkdtempSync(join(tmpdir(), "cominutes-race-dst1-"));
    const targetDir2 = mkdtempSync(join(tmpdir(), "cominutes-race-dst2-"));
    try {
      const src = openDiskVault(sourceDir);
      expect((await src.repository.initialize()).ok).toBe(true);
      const blob1Bytes = new TextEncoder().encode("OggS-bun-race-blob-01");
      const blob2Bytes = new TextEncoder().encode("OggS-bun-race-blob-02");
      const blob1 = await src.blobStore.putBlob({ chunks: [blob1Bytes] });
      const blob2 = await src.blobStore.putBlob({ chunks: [blob2Bytes] });
      expect(blob1.ok && blob2.ok).toBe(true);
      if (!blob1.ok || !blob2.ok) return;

      expect(
        (await src.repository.recordBlob(blob1.value, 1_700_000_000_000)).ok,
      ).toBe(true);
      expect(
        (await src.repository.recordBlob(blob2.value, 1_700_000_000_100)).ok,
      ).toBe(true);
      expect(
        (
          await src.repository.createRecording({
            recordingId: "rec-bun-archive",
            title: "Bun race archive",
            source: "desktop_macos",
            durationMs: 2500,
            createdAtMs: 1_700_000_000_000,
          })
        ).ok,
      ).toBe(true);
      expect(
        (
          await src.repository.attachTrack({
            recordingId: "rec-bun-archive",
            trackRole: "local_mic",
            blobId: blob1.value.blobId,
          })
        ).ok,
      ).toBe(true);
      expect(
        (
          await src.repository.attachTrack({
            recordingId: "rec-bun-archive",
            trackRole: "system_audio",
            blobId: blob2.value.blobId,
          })
        ).ok,
      ).toBe(true);

      const exported = await exportVault({
        blobStore: src.blobStore,
        repository: src.repository,
        hash: src.crypto,
        exportedAtMs: 1_700_000_010_000,
      });
      expect(exported.ok).toBe(true);
      if (!exported.ok) return;
      src.sql.close();

      const firstEntry = exported.value.payload.blobs[0];
      expect(firstEntry).toBeDefined();
      if (firstEntry === undefined) return;
      const firstBytes =
        firstEntry.blobId === blob1.value.blobId ? blob1Bytes : blob2Bytes;

      const dstWriter = openDiskVault(targetDir1);
      const dstRestoreSql = createBunSqliteAdapter(
        join(targetDir1, "vault.sqlite"),
      );
      const dstRestoreRepo = createVaultRepository(dstRestoreSql);
      const baseRestoreFs = createBunBlobFsAdapter(targetDir1);
      let promoteCalls = 0;
      let writerPromise: Promise<void> | undefined;
      let restoreTempSeq = 0;
      const restoreBlobStore = createBlobStore({
        fs: {
          ...baseRestoreFs,
          async promoteExclusive(from, to) {
            promoteCalls++;
            if (promoteCalls === 1) {
              return baseRestoreFs.promoteExclusive(from, to);
            }
            writerPromise = (async () => {
              const put = await dstWriter.blobStore.putBlob({
                chunks: [firstBytes],
              });
              expect(put.ok).toBe(true);
              if (!put.ok) return;
              expect(
                (
                  await dstWriter.repository.recordBlob(
                    put.value,
                    1_700_000_050_000,
                  )
                ).ok,
              ).toBe(true);
              expect(
                (
                  await dstWriter.repository.createRecording({
                    recordingId: "rec-bun-writer",
                    title: "Bun ordinary writer",
                    source: "desktop_macos",
                    durationMs: 1800,
                    createdAtMs: 1_700_000_050_000,
                  })
                ).ok,
              ).toBe(true);
              expect(
                (
                  await dstWriter.repository.attachTrack({
                    recordingId: "rec-bun-writer",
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
              message: "injected second promote error",
            });
          },
        },
        hash: dstWriter.crypto,
        nextTempName: () => `tmp-bun-restore-${++restoreTempSeq}`,
      });

      try {
        expect((await dstWriter.repository.initialize()).ok).toBe(true);
        const res1 = await restoreVault(exported.value, {
          blobStore: restoreBlobStore,
          repository: dstRestoreRepo,
          hash: dstWriter.crypto,
          restoredAtMs: 1_700_000_060_000,
        });
        expect(res1.ok).toBe(false);
        expect(writerPromise).toBeDefined();
        await writerPromise;

        const loadedWriterRec =
          await dstWriter.repository.getRecording("rec-bun-writer");
        expect(loadedWriterRec.ok).toBe(true);
        if (!loadedWriterRec.ok) return;
        expect(loadedWriterRec.value.tracks.length).toBe(1);
        expect(
          await dstWriter.blobStore.getVerifiedBlob(firstEntry.blobId),
        ).toEqual(ok(firstBytes));
      } finally {
        dstRestoreSql.close();
        dstWriter.sql.close();
      }

      const dst2 = openDiskVault(targetDir2);
      const dst2Restore = openDiskVault(targetDir2);
      try {
        expect((await dst2.repository.initialize()).ok).toBe(true);
        const prePut = await dst2.blobStore.putBlob({ chunks: [firstBytes] });
        expect(prePut.ok).toBe(true);
        if (!prePut.ok) return;

        const [restoreRes2, writerCommitOk] = await Promise.all([
          restoreVault(exported.value, {
            blobStore: dst2Restore.blobStore,
            repository: dst2Restore.repository,
            hash: dst2Restore.crypto,
            restoredAtMs: 1_700_000_070_000,
          }),
          (async () => {
            const recBlob = await dst2.repository.recordBlob(
              prePut.value,
              1_700_000_065_000,
            );
            if (!recBlob.ok) return false;
            const recCreated = await dst2.repository.createRecording({
              recordingId: "rec-pre-writer",
              title: "Pre-existing writer",
              source: "desktop_macos",
              durationMs: 1000,
              createdAtMs: 1_700_000_065_000,
            });
            if (!recCreated.ok) return false;
            const attached = await dst2.repository.attachTrack({
              recordingId: "rec-pre-writer",
              trackRole: "local_mic",
              blobId: prePut.value.blobId,
            });
            return attached.ok;
          })(),
        ]);

        expect(restoreRes2).toEqual(err({ kind: "target-vault-not-empty" }));
        expect(writerCommitOk).toBe(true);
        expect(await dst2.blobStore.getVerifiedBlob(firstEntry.blobId)).toEqual(
          ok(firstBytes),
        );
      } finally {
        dst2Restore.sql.close();
        dst2.sql.close();
      }
    } finally {
      rmSync(sourceDir, { recursive: true, force: true });
      rmSync(targetDir1, { recursive: true, force: true });
      rmSync(targetDir2, { recursive: true, force: true });
    }
  });

  test("allows concurrent WAL reads on a second BunSqliteAdapter instance inside an active transaction without deadlocking", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cominutes-wal-read-"));
    try {
      const dbPath = join(dir, "vault.sqlite");
      const crypto = createNodeCryptoAdapter();
      const fsAdapter = createBunBlobFsAdapter(dir);
      let tempSeq = 0;
      const store = createBlobStore({
        fs: fsAdapter,
        hash: crypto,
        nextTempName: () => `tmp-wal-${++tempSeq}`,
      });
      const sqlA = createBunSqliteAdapter(dbPath);
      const sqlB = createBunSqliteAdapter(dbPath);
      try {
        const repoA = createVaultRepository(sqlA);
        expect((await repoA.initialize()).ok).toBe(true);

        const bytes = new TextEncoder().encode("OggS-wal-concurrent-read");
        const outcome = await Promise.race([
          sqlA.transaction(async () => {
            const put = await store.putBlob({ chunks: [bytes] });
            expect(put.ok).toBe(true);
            if (!put.ok) {
              return err<SqlError>({
                kind: "sql-error",
                message: put.error.kind,
              });
            }
            const allRows = await sqlB.all("SELECT 1 AS x");
            if (!allRows.ok) return allRows;
            expect(allRows.value).toEqual([{ x: 1 }]);
            return sqlB.get("SELECT 1 AS x");
          }),
          new Promise<"timeout">((resolve) =>
            setTimeout(() => resolve("timeout"), 1000),
          ),
        ]);

        expect(outcome).not.toBe("timeout");
        expect(outcome).toEqual(ok({ x: 1 }));
      } finally {
        sqlA.close();
        sqlB.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("canonicalizes lockScopeKey across symlinked ancestors when nested vault directories do not exist yet", async () => {
    const baseDir = mkdtempSync(join(tmpdir(), "cominutes-symlink-scope-"));
    const sourceDir = mkdtempSync(join(tmpdir(), "cominutes-symlink-src-"));
    try {
      const realRoot = join(baseDir, "real-root");
      const symlinkRoot = join(baseDir, "symlink-root");
      mkdirSync(realRoot, { recursive: true });
      symlinkSync(realRoot, symlinkRoot);

      const vaultViaSymlink = join(symlinkRoot, "missing_parent", "vault");
      const vaultViaReal = join(realRoot, "missing_parent", "vault");

      const crypto = createNodeCryptoAdapter();
      const fsViaSymlink = createBunBlobFsAdapter(vaultViaSymlink);
      const fsViaReal = createBunBlobFsAdapter(vaultViaReal);
      expect(fsViaSymlink.lockScopeKey).toBe(fsViaReal.lockScopeKey);

      const deepViaSymlink = createBunBlobFsAdapter(
        join(symlinkRoot, "a", "b", "c", "vault"),
      );
      const deepViaReal = createBunBlobFsAdapter(
        join(realRoot, "a", "b", "c", "vault"),
      );
      expect(deepViaSymlink.lockScopeKey).toBe(deepViaReal.lockScopeKey);

      const src = openDiskVault(sourceDir);
      expect((await src.repository.initialize()).ok).toBe(true);
      const blob1Bytes = new TextEncoder().encode("OggS-symlink-coord-01");
      const blob2Bytes = new TextEncoder().encode("OggS-symlink-coord-02");
      const blob1 = await src.blobStore.putBlob({ chunks: [blob1Bytes] });
      const blob2 = await src.blobStore.putBlob({ chunks: [blob2Bytes] });
      expect(blob1.ok && blob2.ok).toBe(true);
      if (!blob1.ok || !blob2.ok) return;

      expect(
        (await src.repository.recordBlob(blob1.value, 1_700_000_000_000)).ok,
      ).toBe(true);
      expect(
        (await src.repository.recordBlob(blob2.value, 1_700_000_000_100)).ok,
      ).toBe(true);
      expect(
        (
          await src.repository.createRecording({
            recordingId: "rec-symlink-archive",
            title: "Symlink ancestor test",
            source: "desktop_macos",
            durationMs: 2000,
            createdAtMs: 1_700_000_000_000,
          })
        ).ok,
      ).toBe(true);
      expect(
        (
          await src.repository.attachTrack({
            recordingId: "rec-symlink-archive",
            trackRole: "local_mic",
            blobId: blob1.value.blobId,
          })
        ).ok,
      ).toBe(true);
      expect(
        (
          await src.repository.attachTrack({
            recordingId: "rec-symlink-archive",
            trackRole: "system_audio",
            blobId: blob2.value.blobId,
          })
        ).ok,
      ).toBe(true);

      const exported = await exportVault({
        blobStore: src.blobStore,
        repository: src.repository,
        hash: src.crypto,
        exportedAtMs: 1_700_000_010_000,
      });
      expect(exported.ok).toBe(true);
      if (!exported.ok) return;
      src.sql.close();

      const firstEntry = exported.value.payload.blobs[0];
      expect(firstEntry).toBeDefined();
      if (firstEntry === undefined) return;
      const firstBytes =
        firstEntry.blobId === blob1.value.blobId ? blob1Bytes : blob2Bytes;

      mkdirSync(vaultViaReal, { recursive: true });
      const writerSql = createBunSqliteAdapter(
        join(vaultViaReal, "vault.sqlite"),
      );
      const restoreSql = createBunSqliteAdapter(
        join(vaultViaSymlink, "vault.sqlite"),
      );
      expect(restoreSql.lockScopeKey).toBe(writerSql.lockScopeKey);

      let writerSeq = 0;
      const writerStore = createBlobStore({
        fs: fsViaReal,
        hash: crypto,
        nextTempName: () => `tmp-sym-w-${++writerSeq}`,
      });
      const writerRepo = createVaultRepository(writerSql);

      let restoreSeq = 0;
      let promoteCalls = 0;
      let writerPromise: Promise<void> | undefined;
      const restoreStore = createBlobStore({
        fs: {
          ...fsViaSymlink,
          async promoteExclusive(from, to) {
            promoteCalls++;
            if (promoteCalls === 1) {
              return fsViaSymlink.promoteExclusive(from, to);
            }
            writerPromise = (async () => {
              const put = await writerStore.putBlob({ chunks: [firstBytes] });
              expect(put.ok).toBe(true);
              if (!put.ok) return;
              expect(
                (await writerRepo.recordBlob(put.value, 1_700_000_050_000)).ok,
              ).toBe(true);
              expect(
                (
                  await writerRepo.createRecording({
                    recordingId: "rec-sym-writer",
                    title: "Symlink writer recording",
                    source: "desktop_macos",
                    durationMs: 1200,
                    createdAtMs: 1_700_000_050_000,
                  })
                ).ok,
              ).toBe(true);
              expect(
                (
                  await writerRepo.attachTrack({
                    recordingId: "rec-sym-writer",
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
              message: "injected second promote error",
            });
          },
        },
        hash: crypto,
        nextTempName: () => `tmp-sym-r-${++restoreSeq}`,
      });
      const restoreRepo = createVaultRepository(restoreSql);

      try {
        expect((await writerRepo.initialize()).ok).toBe(true);
        const res = await restoreVault(exported.value, {
          blobStore: restoreStore,
          repository: restoreRepo,
          hash: crypto,
          restoredAtMs: 1_700_000_060_000,
        });
        expect(res.ok).toBe(false);
        expect(writerPromise).toBeDefined();
        await writerPromise;

        const loaded = await writerRepo.getRecording("rec-sym-writer");
        expect(loaded.ok).toBe(true);
        if (!loaded.ok) return;
        expect(loaded.value.tracks.length).toBe(1);
        expect(await writerStore.getVerifiedBlob(firstEntry.blobId)).toEqual(
          ok(firstBytes),
        );
      } finally {
        restoreSql.close();
        writerSql.close();
      }
    } finally {
      rmSync(baseDir, { recursive: true, force: true });
      rmSync(sourceDir, { recursive: true, force: true });
    }
  });

  test("preserves strict single-adapter FIFO so reads never overtake earlier writes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cominutes-fifo-"));
    try {
      const dbPath = join(dir, "vault.sqlite");
      const sqlA = createBunSqliteAdapter(dbPath);
      const sqlB = createBunSqliteAdapter(dbPath);
      try {
        const repoA = createVaultRepository(sqlA);
        expect((await repoA.initialize()).ok).toBe(true);
        expect(
          (
            await sqlA.exec(
              "CREATE TABLE kv (id INTEGER PRIMARY KEY, n INTEGER NOT NULL);",
            )
          ).ok,
        ).toBe(true);
        expect(
          (await sqlA.run("INSERT INTO kv (id, n) VALUES (1, 0)")).ok,
        ).toBe(true);

        const [w1, w2, rGet, rAll] = await Promise.all([
          sqlA.run("UPDATE kv SET n = 1 WHERE id = 1"),
          sqlA.run("UPDATE kv SET n = 2 WHERE id = 1"),
          sqlA.get("SELECT n FROM kv WHERE id = 1"),
          sqlA.all("SELECT n FROM kv WHERE id = 1"),
        ]);
        expect(w1.ok).toBe(true);
        expect(w2.ok).toBe(true);
        expect(rGet).toEqual(ok({ n: 2 }));
        expect(rAll).toEqual(ok([{ n: 2 }]));

        const holderTx = sqlB.transaction(async () => {
          await new Promise((resolve) => setTimeout(resolve, 25));
          return ok(undefined);
        });
        const [cw1, cw2, crGet, crAll] = await Promise.all([
          sqlA.run("UPDATE kv SET n = 3 WHERE id = 1"),
          sqlA.run("UPDATE kv SET n = 4 WHERE id = 1"),
          sqlA.get("SELECT n FROM kv WHERE id = 1"),
          sqlA.all("SELECT n FROM kv WHERE id = 1"),
        ]);
        expect((await holderTx).ok).toBe(true);
        expect(cw1.ok).toBe(true);
        expect(cw2.ok).toBe(true);
        expect(crGet).toEqual(ok({ n: 4 }));
        expect(crAll).toEqual(ok([{ n: 4 }]));
      } finally {
        sqlA.close();
        sqlB.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("handles nested cross-handle calls inside an active transaction without deadlocking and supports 40 concurrent handles", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cominutes-nested-xhandle-"));
    try {
      const dbPath = join(dir, "vault.sqlite");
      const crypto = createNodeCryptoAdapter();
      const fsAdapter = createBunBlobFsAdapter(dir);
      let tempSeq = 0;
      const store = createBlobStore({
        fs: fsAdapter,
        hash: crypto,
        nextTempName: () => `tmp-nested-${++tempSeq}`,
      });
      const sqlA = createBunSqliteAdapter(dbPath);
      const sqlB = createBunSqliteAdapter(dbPath);
      try {
        const repoA = createVaultRepository(sqlA);
        expect((await repoA.initialize()).ok).toBe(true);
        expect(
          (
            await sqlA.exec(
              "CREATE TABLE items (id INTEGER PRIMARY KEY, label TEXT NOT NULL);",
            )
          ).ok,
        ).toBe(true);

        const startedAt = performance.now();
        const nestedOutcome = await Promise.race([
          sqlA.transaction(async () => {
            const put = await store.putBlob({
              chunks: [new TextEncoder().encode("OggS-nested-xhandle")],
            });
            expect(put.ok).toBe(true);
            if (!put.ok) {
              return err<SqlError>({
                kind: "sql-error",
                message: put.error.kind,
              });
            }

            const getRes = await sqlB.get("SELECT 1 AS x");
            const allRes = await sqlB.all("SELECT 1 AS x");
            const execRes = await sqlB.exec("SELECT 1");
            const runReadRes = await sqlB.run("SELECT 1");
            const nestedTxRes = await sqlB.transaction(async () =>
              ok("unexpected"),
            );
            const nestedWriteRes = await sqlB.run(
              "INSERT INTO items (id, label) VALUES (999, 'conflict')",
            );

            return ok({
              getRes,
              allRes,
              execRes,
              runReadRes,
              nestedTxRes,
              nestedWriteRes,
            });
          }),
          new Promise<"timeout">((resolve) =>
            setTimeout(() => resolve("timeout"), 500),
          ),
        ]);
        const elapsedMs = performance.now() - startedAt;

        expect(nestedOutcome).not.toBe("timeout");
        expect(elapsedMs).toBeLessThan(500);
        if (nestedOutcome === "timeout" || !nestedOutcome.ok) return;

        expect(nestedOutcome.value.getRes).toEqual(ok({ x: 1 }));
        expect(nestedOutcome.value.allRes).toEqual(ok([{ x: 1 }]));
        expect(nestedOutcome.value.execRes).toEqual(ok(undefined));
        expect(nestedOutcome.value.runReadRes.ok).toBe(true);
        expect(nestedOutcome.value.nestedTxRes.ok).toBe(false);
        expect(nestedOutcome.value.nestedWriteRes.ok).toBe(false);

        expect(
          (
            await sqlA.transaction((tx) =>
              tx.run("INSERT INTO items (id, label) VALUES (1000, 'after-a')"),
            )
          ).ok,
        ).toBe(true);
        expect(
          (
            await sqlB.transaction((tx) =>
              tx.run("INSERT INTO items (id, label) VALUES (1001, 'after-b')"),
            )
          ).ok,
        ).toBe(true);

        const handles = Array.from({ length: 40 }, () =>
          createBunSqliteAdapter(dbPath),
        );
        try {
          const results = await Promise.all(
            handles.map((handle, index) =>
              handle.transaction(async (tx) => {
                await new Promise((resolve) => setTimeout(resolve, 1));
                return tx.run("INSERT INTO items (id, label) VALUES (?, ?)", [
                  index + 1,
                  `handle-${index + 1}`,
                ]);
              }),
            ),
          );
          for (const res of results) {
            expect(res.ok).toBe(true);
          }
          const countRow = await sqlA.get("SELECT COUNT(*) AS cnt FROM items");
          expect(countRow).toEqual(ok({ cnt: 42 }));
        } finally {
          for (const handle of handles) {
            handle.close();
          }
        }
      } finally {
        sqlA.close();
        sqlB.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("resolves dangling symlinks and live lockScopeKey before target creation so rollback preserves concurrent writer blobs", async () => {
    const baseDir = mkdtempSync(join(tmpdir(), "cominutes-dangling-scope-"));
    const sourceDir = mkdtempSync(join(tmpdir(), "cominutes-dangling-src-"));
    try {
      const missingTarget = join(baseDir, "future-vault");
      const danglingAbs = join(baseDir, "dangling-abs");
      const danglingRel = join(baseDir, "dangling-rel");
      const lateAlias = join(baseDir, "late-alias");
      symlinkSync(missingTarget, danglingAbs);
      symlinkSync("./future-vault", danglingRel);

      const loopA = join(baseDir, "loop-a");
      const loopB = join(baseDir, "loop-b");
      symlinkSync(loopB, loopA);
      symlinkSync(loopA, loopB);
      expect(createBunBlobFsAdapter(loopA).lockScopeKey).toBeDefined();

      const crypto = createNodeCryptoAdapter();
      const fsViaDanglingAbs = createBunBlobFsAdapter(danglingAbs);
      const fsViaDanglingRel = createBunBlobFsAdapter(danglingRel);
      const fsViaReal = createBunBlobFsAdapter(missingTarget);
      const fsViaLateAlias = createBunBlobFsAdapter(lateAlias);

      let lateSeq = 0;
      const lateStore = createBlobStore({
        fs: fsViaLateAlias,
        hash: crypto,
        nextTempName: () => `tmp-late-${++lateSeq}`,
      });
      let realSeq = 0;
      const preRealStore = createBlobStore({
        fs: fsViaReal,
        hash: crypto,
        nextTempName: () => `tmp-pre-real-${++realSeq}`,
      });

      expect(fsViaDanglingAbs.lockScopeKey).toBe(fsViaReal.lockScopeKey);
      expect(fsViaDanglingRel.lockScopeKey).toBe(fsViaReal.lockScopeKey);
      expect(lateStore.lockScopeKey).not.toBe(preRealStore.lockScopeKey);

      symlinkSync(missingTarget, lateAlias);
      expect(fsViaLateAlias.lockScopeKey).toBe(fsViaReal.lockScopeKey);
      expect(lateStore.lockScopeKey).toBe(preRealStore.lockScopeKey);

      const src = openDiskVault(sourceDir);
      expect((await src.repository.initialize()).ok).toBe(true);
      const blob1Bytes = new TextEncoder().encode("OggS-dangling-coord-01");
      const blob2Bytes = new TextEncoder().encode("OggS-dangling-coord-02");
      const blob1 = await src.blobStore.putBlob({ chunks: [blob1Bytes] });
      const blob2 = await src.blobStore.putBlob({ chunks: [blob2Bytes] });
      expect(blob1.ok && blob2.ok).toBe(true);
      if (!blob1.ok || !blob2.ok) return;

      expect(
        (await src.repository.recordBlob(blob1.value, 1_700_000_000_000)).ok,
      ).toBe(true);
      expect(
        (await src.repository.recordBlob(blob2.value, 1_700_000_000_100)).ok,
      ).toBe(true);
      expect(
        (
          await src.repository.createRecording({
            recordingId: "rec-dangling-archive",
            title: "Dangling symlink test",
            source: "desktop_macos",
            durationMs: 2000,
            createdAtMs: 1_700_000_000_000,
          })
        ).ok,
      ).toBe(true);
      expect(
        (
          await src.repository.attachTrack({
            recordingId: "rec-dangling-archive",
            trackRole: "local_mic",
            blobId: blob1.value.blobId,
          })
        ).ok,
      ).toBe(true);
      expect(
        (
          await src.repository.attachTrack({
            recordingId: "rec-dangling-archive",
            trackRole: "system_audio",
            blobId: blob2.value.blobId,
          })
        ).ok,
      ).toBe(true);

      const exported = await exportVault({
        blobStore: src.blobStore,
        repository: src.repository,
        hash: src.crypto,
        exportedAtMs: 1_700_000_010_000,
      });
      expect(exported.ok).toBe(true);
      if (!exported.ok) return;
      src.sql.close();

      const firstEntry = exported.value.payload.blobs[0];
      expect(firstEntry).toBeDefined();
      if (firstEntry === undefined) return;
      const firstBytes =
        firstEntry.blobId === blob1.value.blobId ? blob1Bytes : blob2Bytes;

      mkdirSync(missingTarget, { recursive: true });
      const writerSql = createBunSqliteAdapter(
        join(missingTarget, "vault.sqlite"),
      );
      const restoreSql = createBunSqliteAdapter(
        join(danglingAbs, "vault.sqlite"),
      );
      expect(restoreSql.lockScopeKey).toBe(writerSql.lockScopeKey);

      const writerRepo = createVaultRepository(writerSql);
      let restoreSeq = 0;
      let promoteCalls = 0;
      let writerPromise: Promise<void> | undefined;
      const restoreFs = {
        get lockScopeKey(): string {
          return fsViaDanglingAbs.lockScopeKey ?? "";
        },
        writeTemp: fsViaDanglingAbs.writeTemp.bind(fsViaDanglingAbs),
        renameAtomic: fsViaDanglingAbs.renameAtomic.bind(fsViaDanglingAbs),
        syncParentDir(relativePath: string) {
          return fsViaDanglingAbs.syncParentDir !== undefined
            ? fsViaDanglingAbs.syncParentDir(relativePath)
            : Promise.resolve(ok(undefined));
        },
        readFile: fsViaDanglingAbs.readFile.bind(fsViaDanglingAbs),
        exists: fsViaDanglingAbs.exists.bind(fsViaDanglingAbs),
        remove: fsViaDanglingAbs.remove.bind(fsViaDanglingAbs),
        hasAnyFiles: fsViaDanglingAbs.hasAnyFiles.bind(fsViaDanglingAbs),
        async promoteExclusive(from: string, to: string) {
          promoteCalls++;
          if (promoteCalls === 1) {
            return fsViaDanglingAbs.promoteExclusive(from, to);
          }
          writerPromise = (async () => {
            const put = await lateStore.putBlob({ chunks: [firstBytes] });
            expect(put.ok).toBe(true);
            if (!put.ok) return;
            expect(
              (await writerRepo.recordBlob(put.value, 1_700_000_050_000)).ok,
            ).toBe(true);
            expect(
              (
                await writerRepo.createRecording({
                  recordingId: "rec-dangling-writer",
                  title: "Dangling writer recording",
                  source: "desktop_macos",
                  durationMs: 1200,
                  createdAtMs: 1_700_000_050_000,
                })
              ).ok,
            ).toBe(true);
            expect(
              (
                await writerRepo.attachTrack({
                  recordingId: "rec-dangling-writer",
                  trackRole: "local_mic",
                  blobId: put.value.blobId,
                })
              ).ok,
            ).toBe(true);
          })();
          await new Promise((resolve) => setTimeout(resolve, 25));
          return err<BlobIoError>({
            kind: "io-error",
            path: to,
            message: "injected second promote error",
          });
        },
      };
      const restoreStore = createBlobStore({
        fs: restoreFs,
        hash: crypto,
        nextTempName: () => `tmp-dang-r-${++restoreSeq}`,
      });
      const restoreRepo = createVaultRepository(restoreSql);

      try {
        expect((await writerRepo.initialize()).ok).toBe(true);
        const res = await restoreVault(exported.value, {
          blobStore: restoreStore,
          repository: restoreRepo,
          hash: crypto,
          restoredAtMs: 1_700_000_060_000,
        });
        expect(res.ok).toBe(false);
        expect(writerPromise).toBeDefined();
        await writerPromise;

        const loaded = await writerRepo.getRecording("rec-dangling-writer");
        expect(loaded.ok).toBe(true);
        if (!loaded.ok) return;
        expect(loaded.value.tracks.length).toBe(1);
        expect(await lateStore.getVerifiedBlob(firstEntry.blobId)).toEqual(
          ok(firstBytes),
        );
      } finally {
        restoreSql.close();
        writerSql.close();
      }
    } finally {
      rmSync(baseDir, { recursive: true, force: true });
      rmSync(sourceDir, { recursive: true, force: true });
    }
  });

  test("fails fast on nested cross-handle calls when target handle already has queued writes waiting on the active transaction", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cominutes-cycle-"));
    try {
      const dbPath = join(dir, "vault.sqlite");
      const sqlA = createBunSqliteAdapter(dbPath);
      const sqlB = createBunSqliteAdapter(dbPath);
      try {
        const repoA = createVaultRepository(sqlA);
        expect((await repoA.initialize()).ok).toBe(true);
        expect(
          (
            await sqlA.exec(
              "CREATE TABLE kv (id INTEGER PRIMARY KEY, n INTEGER NOT NULL);",
            )
          ).ok,
        ).toBe(true);
        expect(
          (await sqlA.run("INSERT INTO kv (id, n) VALUES (1, 0)")).ok,
        ).toBe(true);

        let markTxActive: () => void = () => {};
        const txActive = new Promise<void>((resolve) => {
          markTxActive = resolve;
        });
        let resumeTx: () => void = () => {};
        const canResume = new Promise<void>((resolve) => {
          resumeTx = resolve;
        });

        const txPromise = sqlA.transaction(async () => {
          markTxActive();
          await canResume;
          const nestedGet = await sqlB.get("SELECT n FROM kv WHERE id = 1");
          const nestedAll = await sqlB.all("SELECT n FROM kv WHERE id = 1");
          return ok({ nestedGet, nestedAll });
        });

        await txActive;
        const queuedWrite1 = sqlB.run("UPDATE kv SET n = 1 WHERE id = 1");
        const queuedWrite2 = sqlB.run("UPDATE kv SET n = 2 WHERE id = 1");
        resumeTx();

        const txOutcome = await Promise.race([
          txPromise,
          new Promise<"timeout">((resolve) =>
            setTimeout(() => resolve("timeout"), 500),
          ),
        ]);
        expect(txOutcome).not.toBe("timeout");
        if (txOutcome === "timeout" || !txOutcome.ok) return;

        expect(txOutcome.value.nestedGet.ok).toBe(false);
        expect(txOutcome.value.nestedAll.ok).toBe(false);
        expect((await queuedWrite1).ok).toBe(true);
        expect((await queuedWrite2).ok).toBe(true);
        expect(await sqlB.get("SELECT n FROM kv WHERE id = 1")).toEqual(
          ok({ n: 2 }),
        );
      } finally {
        sqlA.close();
        sqlB.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("preserves caller PRAGMA busy_timeout across nested cross-handle exec, run, and failed transaction calls", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cominutes-busy-timeout-"));
    try {
      const dbPath = join(dir, "vault.sqlite");
      const sqlA = createBunSqliteAdapter(dbPath);
      const sqlB = createBunSqliteAdapter(dbPath);
      try {
        const repoA = createVaultRepository(sqlA);
        expect((await repoA.initialize()).ok).toBe(true);
        expect((await sqlB.exec("PRAGMA busy_timeout = 137;")).ok).toBe(true);
        expect(await sqlB.get("PRAGMA busy_timeout;")).toEqual(
          ok({ timeout: 137 }),
        );

        const txRes = await sqlA.transaction(async () => {
          const execRes = await sqlB.exec("SELECT 1");
          const afterExec = await sqlB.get("PRAGMA busy_timeout;");
          const runRes = await sqlB.run("SELECT 1");
          const afterRun = await sqlB.get("PRAGMA busy_timeout;");
          const nestedTx = await sqlB.transaction(async () => ok(1));
          const afterTx = await sqlB.get("PRAGMA busy_timeout;");
          return ok({
            execRes,
            afterExec,
            runRes,
            afterRun,
            nestedTx,
            afterTx,
          });
        });
        expect(txRes.ok).toBe(true);
        if (!txRes.ok) return;

        expect(txRes.value.execRes).toEqual(ok(undefined));
        expect(txRes.value.afterExec).toEqual(ok({ timeout: 137 }));
        expect(txRes.value.runRes.ok).toBe(true);
        expect(txRes.value.afterRun).toEqual(ok({ timeout: 137 }));
        expect(txRes.value.nestedTx.ok).toBe(false);
        expect(txRes.value.afterTx).toEqual(ok({ timeout: 137 }));
        expect(await sqlB.get("PRAGMA busy_timeout;")).toEqual(
          ok({ timeout: 137 }),
        );
      } finally {
        sqlA.close();
        sqlB.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("expands symlinks left-to-right before applying parent segments in dangling symlink targets", () => {
    const baseDir = mkdtempSync(join(tmpdir(), "cominutes-posix-scope-"));
    try {
      const realParent = join(baseDir, "real-parent");
      const realSub = join(realParent, "sub");
      mkdirSync(realSub, { recursive: true });

      const aliasToSub = join(baseDir, "alias-sub");
      symlinkSync(realSub, aliasToSub);

      const danglingViaAliasParent = join(baseDir, "dangling-via-alias-parent");
      symlinkSync(`${aliasToSub}/../future`, danglingViaAliasParent);

      const expectedFuture = createBunBlobFsAdapter(
        join(realParent, "future"),
      ).lockScopeKey;
      expect(createBunBlobFsAdapter(danglingViaAliasParent).lockScopeKey).toBe(
        expectedFuture,
      );

      if (lstatSync("/tmp").isSymbolicLink()) {
        const danglingTmpParent = join(baseDir, "dangling-tmp-parent");
        symlinkSync("/tmp/../future", danglingTmpParent);
        expect(createBunBlobFsAdapter(danglingTmpParent).lockScopeKey).toBe(
          "/private/future",
        );
      }
    } finally {
      rmSync(baseDir, { recursive: true, force: true });
    }
  });

  test("canonicalizes existing directory case on case-insensitive filesystems so restore locks coordinate across casing variants", async () => {
    const baseDir = mkdtempSync(join(tmpdir(), "cominutes-case-scope-"));
    try {
      const mixedDir = join(baseDir, "CaseTarget");
      const lowerDir = join(baseDir, "casetarget");
      mkdirSync(mixedDir, { recursive: true });

      if (process.platform === "darwin") {
        expect(
          createBunBlobFsAdapter("/private/TMP/missing-round4/vault")
            .lockScopeKey,
        ).toBe(
          createBunBlobFsAdapter("/private/tmp/missing-round4/vault")
            .lockScopeKey,
        );
      }

      if (existsSync(lowerDir)) {
        const crypto = createNodeCryptoAdapter();
        const fsMixed = createBunBlobFsAdapter(
          join(mixedDir, "missing-round4", "vault"),
        );
        const fsLower = createBunBlobFsAdapter(
          join(lowerDir, "missing-round4", "vault"),
        );
        expect(fsLower.lockScopeKey).toBe(fsMixed.lockScopeKey);

        let mixedSeq = 0;
        let lowerSeq = 0;
        const storeMixed = createBlobStore({
          fs: fsMixed,
          hash: crypto,
          nextTempName: () => `tmp-mixed-${++mixedSeq}`,
        });
        const storeLower = createBlobStore({
          fs: fsLower,
          hash: crypto,
          nextTempName: () => `tmp-lower-${++lowerSeq}`,
        });

        const exclusive = await storeMixed.acquireExclusiveRestore();
        let lowerFinished = false;
        const lowerPut = storeLower
          .putBlob({ chunks: [new TextEncoder().encode("OggS-case-lock")] })
          .then((res) => {
            lowerFinished = true;
            return res;
          });
        await new Promise((resolve) => setTimeout(resolve, 25));
        expect(lowerFinished).toBe(false);
        exclusive.release();
        const putRes = await lowerPut;
        expect(putRes.ok).toBe(true);
      }
    } finally {
      rmSync(baseDir, { recursive: true, force: true });
    }
  });

  test("does not report a false wait-for cycle when a prior cross-handle write hands off the file lock to a transaction", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cominutes-handoff-"));
    try {
      const dbPath = join(dir, "vault.sqlite");
      const sqlA = createBunSqliteAdapter(dbPath);
      const sqlB = createBunSqliteAdapter(dbPath);
      try {
        const repoA = createVaultRepository(sqlA);
        expect((await repoA.initialize()).ok).toBe(true);
        expect(
          (
            await sqlA.exec(
              "CREATE TABLE kv (id INTEGER PRIMARY KEY, n INTEGER NOT NULL);",
            )
          ).ok,
        ).toBe(true);
        expect(
          (await sqlA.run("INSERT INTO kv (id, n) VALUES (1, 0)")).ok,
        ).toBe(true);

        for (let i = 1; i <= 10; i += 1) {
          const [writeRes, getTxRes] = await Promise.all([
            sqlB.run("UPDATE kv SET n = ? WHERE id = 1", [i]),
            sqlA.transaction(async () => sqlB.get("SELECT 1 AS x")),
          ]);
          expect(writeRes.ok).toBe(true);
          expect(getTxRes).toEqual(ok({ x: 1 }));

          const [writeRes2, execTxRes] = await Promise.all([
            sqlB.run("UPDATE kv SET n = ? WHERE id = 1", [i + 100]),
            sqlA.transaction(async () => sqlB.exec("SELECT 1")),
          ]);
          expect(writeRes2.ok).toBe(true);
          expect(execTxRes).toEqual(ok(undefined));
        }
      } finally {
        sqlA.close();
        sqlB.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("canonicalizes Windows drive, UNC, separator, case, and symlink paths using platform-native semantics", () => {
    const missingFs = {
      lstatSync: () => {
        throw new Error("ENOENT");
      },
      readlinkSync: () => {
        throw new Error("ENOENT");
      },
      realpathNative: () => {
        throw new Error("ENOENT");
      },
    };
    const winDeps = {
      pathMod: win32,
      cwd: () => "C:\\vault",
      ...missingFs,
    };

    const expected = "C:\\vault\\vault.sqlite";
    expect(canonicalScopePath("vault.sqlite", winDeps)).toBe(expected);
    expect(canonicalScopePath("C:\\vault\\vault.sqlite", winDeps)).toBe(
      expected,
    );
    expect(canonicalScopePath("C:/vault/vault.sqlite", winDeps)).toBe(expected);
    expect(
      canonicalScopePath("c:\\vault\\sub\\..\\vault.sqlite", winDeps),
    ).toBe(expected);
    expect(canonicalScopePath("\\vault\\vault.sqlite", winDeps)).toBe(expected);
    expect(canonicalScopePath("C:vault.sqlite", winDeps)).toBe(expected);

    expect(
      canonicalScopePath(
        "\\\\server\\share\\vault\\sub\\..\\vault.sqlite",
        winDeps,
      ),
    ).toBe("\\\\server\\share\\vault\\vault.sqlite");
    expect(
      canonicalScopePath("//server/share/vault/vault.sqlite", winDeps),
    ).toBe("\\\\server\\share\\vault\\vault.sqlite");

    const winSymlinks = new Map<string, string>([
      ["C:\\vault\\alias", "C:\\real\\deep\\sub"],
      ["C:\\vault\\rel-alias", "..\\real\\deep\\sub"],
      ["C:\\vault\\loop-a", "C:\\vault\\loop-b"],
      ["C:\\vault\\loop-b", "C:\\vault\\loop-a"],
    ]);
    const winExisting = new Map<string, string>([
      ["c:\\vault", "C:\\vault"],
      ["c:\\real", "C:\\real"],
      ["c:\\real\\deep", "C:\\real\\deep"],
      ["c:\\real\\deep\\sub", "C:\\real\\deep\\sub"],
    ]);
    const winSymlinkDeps = {
      pathMod: win32,
      cwd: () => "C:\\vault",
      lstatSync: (target: string) => {
        if (winSymlinks.has(target)) {
          return { isSymbolicLink: () => true };
        }
        if (winExisting.has(target.toLowerCase())) {
          return { isSymbolicLink: () => false };
        }
        throw new Error("ENOENT");
      },
      readlinkSync: (target: string) => {
        const link = winSymlinks.get(target);
        if (link === undefined) throw new Error("ENOENT");
        return link;
      },
      realpathNative: (target: string) => {
        const real = winExisting.get(target.toLowerCase());
        if (real === undefined) throw new Error("ENOENT");
        return real;
      },
    };

    expect(
      canonicalScopePath(
        "c:\\VAULT\\alias\\..\\future\\vault.sqlite",
        winSymlinkDeps,
      ),
    ).toBe("C:\\real\\deep\\future\\vault.sqlite");
    expect(
      canonicalScopePath("rel-alias\\..\\future\\vault.sqlite", winSymlinkDeps),
    ).toBe("C:\\real\\deep\\future\\vault.sqlite");
    expect(canonicalScopePath("C:\\vault\\loop-a", winSymlinkDeps)).toBe(
      "C:\\vault\\loop-a",
    );

    const posixDeps = {
      pathMod: posix,
      cwd: () => "/work",
      lstatSync: (target: string) => {
        if (target === "/tmp") {
          return { isSymbolicLink: () => true };
        }
        throw new Error("ENOENT");
      },
      readlinkSync: (target: string) => {
        if (target === "/tmp") return "private/tmp";
        throw new Error("ENOENT");
      },
      realpathNative: () => {
        throw new Error("ENOENT");
      },
    };
    expect(canonicalScopePath("/tmp/../future", posixDeps)).toBe(
      "/private/future",
    );
  });

  test("resolves Windows cross-drive relative paths via env and canonicalizes UNC roots for lock coordination", async () => {
    const missingFs = {
      lstatSync: () => {
        throw new Error("ENOENT");
      },
      readlinkSync: () => {
        throw new Error("ENOENT");
      },
      realpathNative: () => {
        throw new Error("ENOENT");
      },
    };

    const crossDriveDeps = {
      pathMod: win32,
      cwd: () => "C:\\vault",
      env: { "=D:": "D:\\work" },
      ...missingFs,
    };
    expect(canonicalScopePath("D:vault.sqlite", crossDriveDeps)).toBe(
      canonicalScopePath("D:\\work\\vault.sqlite", crossDriveDeps),
    );
    expect(canonicalScopePath("D:vault.sqlite", crossDriveDeps)).toBe(
      "D:\\work\\vault.sqlite",
    );
    expect(
      canonicalScopePath("d:vault.sqlite", {
        ...crossDriveDeps,
        env: { "=d:": "d:\\work" },
      }),
    ).toBe("D:\\work\\vault.sqlite");
    expect(canonicalScopePath("E:vault.sqlite", crossDriveDeps)).toBe(
      "E:\\vault.sqlite",
    );

    const driveSymlinkDeps = {
      pathMod: win32,
      cwd: () => "C:\\vault",
      env: { "=D:": "D:\\alias" },
      lstatSync: (target: string) => {
        if (target === "D:\\alias") {
          return { isSymbolicLink: () => true };
        }
        throw new Error("ENOENT");
      },
      readlinkSync: (target: string) => {
        if (target === "D:\\alias") return "D:\\real\\sub";
        throw new Error("ENOENT");
      },
      realpathNative: () => {
        throw new Error("ENOENT");
      },
    };
    expect(
      canonicalScopePath("D:..\\future\\vault.sqlite", driveSymlinkDeps),
    ).toBe("D:\\real\\future\\vault.sqlite");

    const uncDeps = {
      pathMod: win32,
      cwd: () => "C:\\vault",
      lstatSync: () => {
        throw new Error("ENOENT");
      },
      readlinkSync: () => {
        throw new Error("ENOENT");
      },
      realpathNative: (target: string) => {
        if (target.toLowerCase() === "\\\\server\\share\\") {
          return "\\\\server\\share\\";
        }
        throw new Error("ENOENT");
      },
    };
    const upperUncKey = canonicalScopePath(
      "\\\\SERVER\\Share\\missing\\vault",
      uncDeps,
    );
    const lowerUncKey = canonicalScopePath(
      "\\\\server\\share\\missing\\vault",
      uncDeps,
    );
    expect(upperUncKey).toBe(lowerUncKey);
    expect(upperUncKey).toBe("\\\\server\\share\\missing\\vault");

    const offlineUncDeps = {
      pathMod: win32,
      cwd: () => "C:\\vault",
      ...missingFs,
    };
    expect(
      canonicalScopePath("\\\\SERVER\\Share\\missing\\vault", offlineUncDeps),
    ).toBe(
      canonicalScopePath("\\\\server\\share\\missing\\vault", offlineUncDeps),
    );

    const passthroughUncDeps = {
      pathMod: win32,
      cwd: () => "C:\\vault",
      lstatSync: () => {
        throw new Error("ENOENT");
      },
      readlinkSync: () => {
        throw new Error("ENOENT");
      },
      realpathNative: (target: string) => target,
    };
    expect(
      canonicalScopePath(
        "\\\\SERVER\\Share\\missing\\vault",
        passthroughUncDeps,
      ),
    ).toBe(
      canonicalScopePath(
        "\\\\server\\share\\missing\\vault",
        passthroughUncDeps,
      ),
    );
    expect(
      canonicalScopePath(
        "\\\\SERVER\\Share\\missing\\vault",
        passthroughUncDeps,
      ),
    ).toBe("\\\\server\\share\\missing\\vault");

    const hiddenEnv: Record<string, string | undefined> = {};
    Object.defineProperty(hiddenEnv, "=D:", {
      value: "D:\\work",
      enumerable: false,
    });
    expect(
      canonicalScopePath("D:vault.sqlite", {
        ...crossDriveDeps,
        env: hiddenEnv,
      }),
    ).toBe("D:\\work\\vault.sqlite");

    const backingDir = mkdtempSync(join(tmpdir(), "cominutes-unc-barrier-"));
    try {
      const crypto = createNodeCryptoAdapter();
      const baseFs = createBunBlobFsAdapter(backingDir);
      let seqUpper = 0;
      let seqLower = 0;
      const storeUpper = createBlobStore({
        fs: { ...baseFs, lockScopeKey: upperUncKey },
        hash: crypto,
        nextTempName: () => `tmp-unc-u-${++seqUpper}`,
      });
      const storeLower = createBlobStore({
        fs: { ...baseFs, lockScopeKey: lowerUncKey },
        hash: crypto,
        nextTempName: () => `tmp-unc-l-${++seqLower}`,
      });

      const exclusive = await storeUpper.acquireExclusiveRestore();
      let lowerDone = false;
      const lowerPut = storeLower
        .putBlob({ chunks: [new TextEncoder().encode("OggS-unc-lock")] })
        .then((res) => {
          lowerDone = true;
          return res;
        });
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(lowerDone).toBe(false);
      exclusive.release();
      expect((await lowerPut).ok).toBe(true);
    } finally {
      rmSync(backingDir, { recursive: true, force: true });
    }
  });

  test("aligns BunBlobFsAdapter lockScopeKey with resolve(rootDir) when rootDir contains a symlink followed by parent traversal", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cominutes-root-align-"));
    try {
      const otherChild = join(dir, "other", "child");
      const vaultDir = join(dir, "vault");
      mkdirSync(otherChild, { recursive: true });
      mkdirSync(vaultDir, { recursive: true });
      symlinkSync(otherChild, join(dir, "alias"));

      const viaAliasParent = `${dir}/alias/../vault`;
      const crypto = createNodeCryptoAdapter();
      const fsViaAliasParent = createBunBlobFsAdapter(viaAliasParent);
      const fsDirect = createBunBlobFsAdapter(vaultDir);

      expect(fsViaAliasParent.lockScopeKey).toBe(fsDirect.lockScopeKey);

      let seq1 = 0;
      let seq2 = 0;
      const store1 = createBlobStore({
        fs: fsViaAliasParent,
        hash: crypto,
        nextTempName: () => `tmp-align-1-${++seq1}`,
      });
      const store2 = createBlobStore({
        fs: fsDirect,
        hash: crypto,
        nextTempName: () => `tmp-align-2-${++seq2}`,
      });

      const exclusive = await store1.acquireExclusiveRestore();
      let secondDone = false;
      const secondPut = store2
        .putBlob({ chunks: [new TextEncoder().encode("OggS-root-align")] })
        .then((res) => {
          secondDone = true;
          return res;
        });
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(secondDone).toBe(false);
      exclusive.release();
      const putRes = await secondPut;
      expect(putRes.ok).toBe(true);
      if (!putRes.ok) return;
      expect(await store1.hasBlob(putRes.value.blobId)).toEqual(ok(true));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
