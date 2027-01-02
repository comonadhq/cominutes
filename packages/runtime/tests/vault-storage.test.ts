import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_RECORDING_POLICY,
  computeWaveformPeaks,
  createBlobStore,
  createPairedDevice,
  createVaultRepository,
  parseBlobId,
  revokeDevice,
  type RecordingPolicy,
} from "@cominutes/core";
import {
  createBunBlobFsAdapter,
  createBunSqliteAdapter,
  createNodeCryptoAdapter,
} from "../src/bun";

describe("Bun runtime local vault storage, concurrency, FTS5 and containment", () => {
  test("persists verified dual-track blobs, metadata, devices and FTS5 across reopen under 30ms", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cominutes-vault-"));
    try {
      const dbPath = join(dir, "vault.sqlite");
      const crypto = createNodeCryptoAdapter();
      const fsAdapter = createBunBlobFsAdapter(dir);
      let tempSeq = 0;
      const blobStore = createBlobStore({
        fs: fsAdapter,
        hash: crypto,
        nextTempName: () => `tmp-${++tempSeq}`,
      });

      const sql1 = createBunSqliteAdapter(dbPath);
      const repo1 = createVaultRepository(sql1);
      expect((await repo1.initialize()).ok).toBe(true);
      expect(sql1.journalMode()).toBe("wal");

      const micStored = await blobStore.putBlob({
        chunks: [new TextEncoder().encode("OggS-mic-track-48k-opus")],
      });
      const sysStored = await blobStore.putBlob({
        chunks: [new TextEncoder().encode("OggS-system-track-48k-opus")],
      });
      expect(micStored.ok).toBe(true);
      expect(sysStored.ok).toBe(true);
      if (!micStored.ok || !sysStored.ok) return;

      expect(
        (await repo1.recordBlob(micStored.value, 1_700_000_000_000)).ok,
      ).toBe(true);
      expect(
        (await repo1.recordBlob(sysStored.value, 1_700_000_000_000)).ok,
      ).toBe(true);

      const created = await repo1.createRecording({
        recordingId: "rec-001",
        title: "Architecture review",
        source: "desktop_macos",
        durationMs: 180_000,
        createdAtMs: 1_700_000_000_000,
      });
      expect(created.ok).toBe(true);
      if (!created.ok) return;
      expect(created.value.policy).toEqual(DEFAULT_RECORDING_POLICY);
      expect(created.value.policyVersion).toBe(1);

      const peaks = computeWaveformPeaks([0.1, -0.5, 0.9, -0.2], 4);
      expect(peaks.ok).toBe(true);
      if (!peaks.ok) return;

      expect(
        (
          await repo1.attachTrack({
            recordingId: "rec-001",
            trackRole: "local_mic",
            blobId: micStored.value.blobId,
            waveformPeaks: peaks.value,
          })
        ).ok,
      ).toBe(true);
      expect(
        (
          await repo1.attachTrack({
            recordingId: "rec-001",
            trackRole: "system_audio",
            blobId: sysStored.value.blobId,
            waveformPeaks: peaks.value,
          })
        ).ok,
      ).toBe(true);

      // Cannot quarantine an already referenced canonical blob
      const quarantineReferenced = await repo1.recordQuarantinedBlob(
        {
          status: "Quarantined",
          expectedBlobId: undefined,
          actualBlobId: micStored.value.blobId,
          quarantinePath: `quarantine/sha256/00/${micStored.value.blobId}`,
          reason: "digest-mismatch",
        },
        23,
        1_700_000_001_000,
      );
      expect(quarantineReferenced.ok).toBe(false);

      const directQuarantine = await sql1.run(
        `UPDATE blobs SET status = 'Quarantined' WHERE blob_id = ?`,
        [micStored.value.blobId],
      );
      expect(directQuarantine.ok).toBe(false);

      const badDigest = parseBlobId("f".repeat(64));
      expect(badDigest.ok).toBe(true);
      if (!badDigest.ok) return;
      const quarantined = await blobStore.putBlob({
        chunks: [new TextEncoder().encode("corrupt-payload")],
        expectedBlobId: badDigest.value,
      });
      expect(quarantined.ok).toBe(false);
      if (quarantined.ok || quarantined.error.kind !== "quarantined") return;

      expect(
        (
          await repo1.recordQuarantinedBlob(
            quarantined.error.state,
            15,
            1_700_000_001_000,
          )
        ).ok,
      ).toBe(true);

      // recordBlob rejects a Quarantined digest instead of returning false ok
      const recordOverQuarantined = await repo1.recordBlob(
        {
          status: "Verified",
          blobId: quarantined.error.state.actualBlobId,
          byteLength: 15,
          relativePath: `blobs/sha256/00/${quarantined.error.state.actualBlobId}`,
        },
        1_700_000_002_000,
      );
      expect(recordOverQuarantined.ok).toBe(false);

      const badAttach = await repo1.attachTrack({
        recordingId: "rec-001",
        trackRole: "plaud_mixed",
        blobId: quarantined.error.state.actualBlobId,
      });
      expect(badAttach.ok).toBe(false);

      const segments = [];
      for (let i = 0; i < 1000; i++) {
        segments.push({
          segmentId: `seg-${i}`,
          trackRole:
            i % 2 === 0 ? ("local_mic" as const) : ("system_audio" as const),
          speakerLabel: i % 2 === 0 ? "Owner" : "Speaker 2",
          startMs: i * 1000,
          endMs: i * 1000 + 900,
          text:
            i === 742
              ? "We decided to ship local Ogg Opus capture, séparation and FTS5 search in Milestone ١٢."
              : `Routine synthetic discussion line number ${i} about meeting schedules.`,
          revision: 1,
        });
      }
      expect(
        (await repo1.upsertTranscriptSegments("rec-001", segments)).ok,
      ).toBe(true);

      sql1.close();

      const sql2 = createBunSqliteAdapter(dbPath);
      const repo2 = createVaultRepository(sql2);
      expect((await repo2.initialize()).ok).toBe(true);

      const loaded = await repo2.getRecording("rec-001");
      expect(loaded.ok).toBe(true);
      if (!loaded.ok) return;
      expect(loaded.value.title).toBe("Architecture review");
      expect(loaded.value.policy).toEqual(DEFAULT_RECORDING_POLICY);
      expect(loaded.value.tracks.length).toBe(2);

      const started = performance.now();
      const hits = await repo2.searchTranscripts({
        text: "Ogg Opus se\u0301paration FTS5 ١٢",
        limit: 10,
      });
      const elapsedMs = performance.now() - started;

      expect(hits.ok).toBe(true);
      if (!hits.ok) return;
      expect(hits.value.length).toBe(1);
      expect(hits.value[0]?.segmentId).toBe("seg-742");
      expect(hits.value[0]?.startMs).toBe(742_000);
      expect(elapsedMs).toBeLessThan(30);

      // Deleting recording clears both transcript_segments and transcript_fts
      expect((await repo2.deleteRecording("rec-001")).ok).toBe(true);
      const hitsAfterDelete = await repo2.searchTranscripts({
        text: "Ogg Opus FTS5",
        limit: 10,
      });
      expect(hitsAfterDelete).toEqual({ ok: true, value: [] });

      sql2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("serializes concurrent transactions so a failing write never rolls back a privacy downgrade", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cominutes-concurrency-"));
    try {
      const dbPath = join(dir, "vault.sqlite");
      const sql = createBunSqliteAdapter(dbPath);
      const repo = createVaultRepository(sql);
      expect((await repo.initialize()).ok).toBe(true);

      const cloudPolicy: RecordingPolicy = {
        inference: { audio: "CloudAllowed", text: "CloudAllowed" },
        visibility: "CloudMirrorPlaintext",
      };
      expect(
        (
          await repo.createRecording({
            recordingId: "rec-privacy",
            title: "Sensitive call",
            source: "desktop_macos",
            policy: cloudPolicy,
            durationMs: 60_000,
            createdAtMs: 1_700_000_000_000,
          })
        ).ok,
      ).toBe(true);

      const [badTx, downgrade, concurrentGoodTx] = await Promise.all([
        repo.upsertTranscriptSegments("rec-privacy", [
          {
            segmentId: "bad-seg",
            trackRole: "local_mic",
            startMs: 500,
            endMs: 100,
            text: "violates end_ms >= start_ms",
            revision: 1,
          },
        ]),
        repo.updateRecordingPolicy("rec-privacy", DEFAULT_RECORDING_POLICY, {
          expectedPolicyVersion: 1,
          updatedAtMs: 1_700_000_005_000,
        }),
        repo.upsertTranscriptSegments("rec-privacy", [
          {
            segmentId: "good-mic",
            trackRole: "local_mic",
            startMs: 0,
            endMs: 1000,
            text: "local microphone segment",
            revision: 2,
          },
        ]),
      ]);

      expect(badTx.ok).toBe(false);
      expect(downgrade).toEqual({ ok: true, value: { policyVersion: 2 } });
      expect(concurrentGoodTx.ok).toBe(true);

      const after = await repo.getRecording("rec-privacy");
      expect(after.ok).toBe(true);
      if (!after.ok) return;
      expect(after.value.policy).toEqual(DEFAULT_RECORDING_POLICY);
      expect(after.value.policyVersion).toBe(2);

      // Older policy version or older timestamp cannot overwrite newer LocalOnly
      const staleVersion = await repo.updateRecordingPolicy(
        "rec-privacy",
        cloudPolicy,
        { expectedPolicyVersion: 1, updatedAtMs: 1_700_000_010_000 },
      );
      expect(staleVersion.ok).toBe(false);

      const staleTimestamp = await repo.updateRecordingPolicy(
        "rec-privacy",
        cloudPolicy,
        { expectedPolicyVersion: 2, updatedAtMs: 1_700_000_001_000 },
      );
      expect(staleTimestamp.ok).toBe(false);

      // Incremental system_audio segments preserve local_mic and reject older revision
      expect(
        (
          await repo.upsertTranscriptSegments("rec-privacy", [
            {
              segmentId: "good-sys",
              trackRole: "system_audio",
              startMs: 1000,
              endMs: 2000,
              text: "system audio segment",
              revision: 1,
            },
          ])
        ).ok,
      ).toBe(true);

      const staleRevision = await repo.upsertTranscriptSegments("rec-privacy", [
        {
          segmentId: "good-mic",
          trackRole: "local_mic",
          startMs: 0,
          endMs: 1000,
          text: "older revision 1",
          revision: 1,
        },
      ]);
      expect(staleRevision.ok).toBe(false);

      const segs = await repo.listTranscriptSegments("rec-privacy");
      expect(segs.ok).toBe(true);
      if (!segs.ok) return;
      expect(segs.value.map((s) => s.segmentId)).toEqual([
        "good-mic",
        "good-sys",
      ]);
      expect(segs.value[0]?.revision).toBe(2);

      sql.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("enforces strict device registration conflicts, unknown revocations and symlink containment", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cominutes-devices-"));
    const outsideDir = mkdtempSync(join(tmpdir(), "cominutes-outside-"));
    try {
      const dbPath = join(dir, "vault.sqlite");
      const crypto = createNodeCryptoAdapter();
      const sql = createBunSqliteAdapter(dbPath);
      const repo = createVaultRepository(sql);
      expect((await repo.initialize()).ok).toBe(true);

      const kp1 = crypto.generateEd25519KeyPair();
      const kp2 = crypto.generateEd25519KeyPair();
      const dev1Res = await createPairedDevice({
        label: "Studio Mac",
        publicKeyHex: kp1.publicKeyHex,
        createdAtMs: 1_700_000_000_000,
        hash: crypto,
      });
      const dev2Res = await createPairedDevice({
        label: "Travel Mac",
        publicKeyHex: kp2.publicKeyHex,
        createdAtMs: 1_700_000_000_000,
        hash: crypto,
      });
      expect(dev1Res.ok).toBe(true);
      expect(dev2Res.ok).toBe(true);
      if (!dev1Res.ok || !dev2Res.ok) return;

      // Revoking an absent device fails with not-found
      const unknownRevoke = await repo.revokeDevice(
        revokeDevice(dev2Res.value, 1_700_000_001_000, "absent"),
      );
      expect(unknownRevoke.ok).toBe(false);

      // Registering same device twice is idempotent; conflicting label or revoked re-register fails
      expect((await repo.registerDevice(dev1Res.value)).ok).toBe(true);
      expect((await repo.registerDevice(dev1Res.value)).ok).toBe(true);
      expect(
        (
          await repo.registerDevice({
            ...dev1Res.value,
            label: "Conflicting Label",
          })
        ).ok,
      ).toBe(false);

      const revoked1 = revokeDevice(
        dev1Res.value,
        1_700_000_005_000,
        "rotated",
      );
      expect((await repo.revokeDevice(revoked1)).ok).toBe(true);
      expect((await repo.registerDevice(dev1Res.value)).ok).toBe(false);

      // Symlink escape inside vault root is rejected
      writeFileSync(join(outsideDir, "secret.txt"), "do-not-read");
      symlinkSync(join(outsideDir, "secret.txt"), join(dir, "escape.txt"));
      const fsAdapter = createBunBlobFsAdapter(dir);
      const escapeRead = await fsAdapter.readFile("escape.txt");
      expect(escapeRead.ok).toBe(false);

      // Portable @cominutes/runtime root entry bundles for Node with zero bun:sqlite imports
      const built = await Bun.build({
        entrypoints: [join(import.meta.dir, "..", "src", "index.ts")],
        target: "node",
        external: ["effect", "@cominutes/core"],
      });
      expect(built.success).toBe(true);
      const bundleText = await built.outputs[0]?.text();
      expect(bundleText).toBeDefined();
      expect(bundleText?.includes("bun:sqlite")).toBe(false);

      sql.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
      rmSync(outsideDir, { recursive: true, force: true });
    }
  });
});
