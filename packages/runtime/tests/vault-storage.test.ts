import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_RECORDING_POLICY,
  computeWaveformPeaks,
  createBlobStore,
  createPairedDevice,
  createVaultRepository,
  deriveDeviceId,
  parseBlobId,
  revokeDevice,
} from "@cominutes/core";
import {
  createBunBlobFsAdapter,
  createBunSqliteAdapter,
  createNodeCryptoAdapter,
} from "../src/index";

describe("Bun runtime local vault storage, WAL durability and FTS5 search", () => {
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
      const init1 = await repo1.initialize();
      expect(init1.ok).toBe(true);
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

      const badAttach = await repo1.attachTrack({
        recordingId: "rec-001",
        trackRole: "plaud_mixed",
        blobId: quarantined.error.state.actualBlobId,
      });
      expect(badAttach.ok).toBe(false);

      const keyPair = crypto.generateEd25519KeyPair();
      const deviceIdRes = await deriveDeviceId(keyPair.publicKeyHex, crypto);
      expect(deviceIdRes.ok).toBe(true);
      if (!deviceIdRes.ok) return;
      const pairedRes = createPairedDevice({
        deviceId: deviceIdRes.value,
        label: "Studio Mac",
        publicKeyHex: keyPair.publicKeyHex,
        createdAtMs: 1_700_000_000_000,
      });
      expect(pairedRes.ok).toBe(true);
      if (!pairedRes.ok) return;
      expect((await repo1.registerDevice(pairedRes.value)).ok).toBe(true);
      const revoked = revokeDevice(
        pairedRes.value,
        1_700_000_005_000,
        "rotated",
      );
      expect((await repo1.revokeDevice(revoked)).ok).toBe(true);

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
              ? "We decided to ship local Ogg Opus capture and FTS5 search in Milestone One."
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

      const illegalDirectAttach = await sql2.run(
        `INSERT INTO recording_tracks (recording_id, track_role, blob_id) VALUES (?, ?, ?)`,
        ["rec-001", "plaud_mixed", quarantined.error.state.actualBlobId],
      );
      expect(illegalDirectAttach.ok).toBe(false);

      const illegalDeviceRow = await sql2.run(
        `INSERT INTO devices (device_id, label, public_key_hex, status, created_at_ms, revoked_at_ms, revoked_reason)
         VALUES (?, ?, ?, 'Paired', ?, ?, ?)`,
        [
          "dev_00000000000000000000000000000001",
          "Bad",
          "1".repeat(64),
          1_700_000_000_000,
          1_700_000_001_000,
          "contradiction",
        ],
      );
      expect(illegalDeviceRow.ok).toBe(false);

      const loaded = await repo2.getRecording("rec-001");
      expect(loaded.ok).toBe(true);
      if (!loaded.ok) return;
      expect(loaded.value.title).toBe("Architecture review");
      expect(loaded.value.policy).toEqual(DEFAULT_RECORDING_POLICY);
      expect(loaded.value.tracks.length).toBe(2);

      const started = performance.now();
      const hits = await repo2.searchTranscripts({
        text: "Ogg Opus FTS5 Milestone",
        limit: 10,
      });
      const elapsedMs = performance.now() - started;

      expect(hits.ok).toBe(true);
      if (!hits.ok) return;
      expect(hits.value.length).toBe(1);
      expect(hits.value[0]?.segmentId).toBe("seg-742");
      expect(hits.value[0]?.startMs).toBe(742_000);
      expect(elapsedMs).toBeLessThan(30);

      const devices = await repo2.listDevices();
      expect(devices.ok).toBe(true);
      if (!devices.ok) return;
      expect(devices.value.length).toBe(1);
      expect(devices.value[0]?.status).toBe("Revoked");

      const signed = crypto.signEd25519(
        new TextEncoder().encode("sync-op-1"),
        keyPair.privateKeyDer,
      );
      expect(
        crypto.verifyEd25519(
          new TextEncoder().encode("sync-op-1"),
          signed,
          keyPair.publicKeyHex,
        ),
      ).toBe(true);

      sql2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
