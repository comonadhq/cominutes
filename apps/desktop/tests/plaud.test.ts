import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
  chmod,
  mkdtemp,
  readFile,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_RECORDING_POLICY,
  blobRelativePath,
  err,
  ok,
} from "@cominutes/core";
import {
  buildSyntheticOggOpus,
  serializeOggPage,
  verifyOggOpusBytes,
} from "../src/capture/ogg";
import type { SafeStorageAdapter } from "../src/credentials/index";
import {
  createPlaudCliProcessRunner,
  createPlaudDesktopBridge,
  createStreamingS16lePeakAccumulator,
  findAdjacentReceiptPath,
  parseScanOutput,
  plaudRecordingId,
  validatePlaudDeviceId,
  type PlaudProcessRequest,
  type PlaudProcessRunner,
} from "../src/plaud/index";
import { createDesktopServices } from "../src/runtime-services";
import { createTestVaultFixture } from "./helpers";

const fakeSafeStorage: SafeStorageAdapter = {
  isEncryptionAvailable: () => true,
  encryptString: (text) => Buffer.from(text, "utf8"),
  decryptString: (bytes) => bytes.toString("utf8"),
};

const here = dirname(fileURLToPath(import.meta.url));

type RecordedCall = {
  readonly args: readonly string[];
  readonly stdin: string | undefined;
};

function createFakePlaudRunner(
  handler: (req: PlaudProcessRequest) => Promise<{
    readonly exitCode: number;
    readonly stdout: string;
    readonly stderr: string;
  }>,
): {
  readonly runner: PlaudProcessRunner;
  readonly calls: RecordedCall[];
} {
  const calls: RecordedCall[] = [];
  const runner: PlaudProcessRunner = {
    async exec(request: PlaudProcessRequest) {
      calls.push({ args: [...request.args], stdin: request.stdin });
      const res = await handler(request);
      return ok(res);
    },
  };
  return { runner, calls };
}

describe("PlaudDesktopBridge direct BLE sync via vahaah/plaud-link", () => {
  test("parses scan and probe output while stripping any serial fields", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-plaud-scan-"));
    const fixture = await createTestVaultFixture(join(workDir, "vault"));
    try {
      const fake = createFakePlaudRunner(async (req) => {
        if (req.args[0] === "scan") {
          return {
            exitCode: 0,
            stdout: [
              "id=plaud-note-01 model=Plaud Note portVersion=2 serial=SN-SYNTHETIC-9999",
              "id=plaud-pin-02 model=Plaud NotePin portVersion=1",
              "peripherals=2",
            ].join("\n"),
            stderr: "",
          };
        }
        if (req.args[0] === "probe") {
          return {
            exitCode: 0,
            stdout:
              "id=plaud-note-01 model=Plaud Note portVersion=2 branch=ProtocolV20\n",
            stderr: "",
          };
        }
        return { exitCode: 1, stdout: "", stderr: "unexpected command" };
      });

      const bridge = createPlaudDesktopBridge({
        blobStore: fixture.blobStore,
        vault: fixture.vault,
        runner: fake.runner,
        pullStagingDir: join(workDir, "pulls"),
      });

      const scanned = await bridge.scanDevices();
      expect(scanned).toEqual(
        ok({
          devices: [
            { id: "plaud-note-01", model: "Plaud Note", portVersion: 2 },
            { id: "plaud-pin-02", model: "Plaud NotePin", portVersion: 1 },
          ],
          peripheralsCount: 2,
        }),
      );
      expect(JSON.stringify(scanned)).not.toContain("SN-SYNTHETIC-9999");

      const probed = await bridge.probeDevice();
      expect(probed).toEqual(
        ok({
          id: "plaud-note-01",
          model: "Plaud Note",
          portVersion: 2,
          branch: "ProtocolV20",
        }),
      );
    } finally {
      fixture.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("pipes bootstrap-keys userToken exclusively over stdin and redacts secrets from errors", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-plaud-boot-"));
    const fixture = await createTestVaultFixture(join(workDir, "vault"));
    const syntheticToken = "synthetic-plaud-user-token-0001";
    try {
      let failNext = false;
      const fake = createFakePlaudRunner(async (req) => {
        if (failNext) {
          return {
            exitCode: 1,
            stdout: "",
            stderr: `rejected token ${syntheticToken} from upstream`,
          };
        }
        if (req.args[0] === "bootstrap-keys") {
          return { exitCode: 0, stdout: "provisioned\n", stderr: "" };
        }
        if (req.args[0] === "pair") {
          return { exitCode: 0, stdout: "paired\n", stderr: "" };
        }
        if (req.args[0] === "status") {
          return {
            exitCode: 0,
            stdout: "state=idle recording=false\n",
            stderr: "",
          };
        }
        return { exitCode: 1, stdout: "", stderr: "unexpected" };
      });

      const bridge = createPlaudDesktopBridge({
        blobStore: fixture.blobStore,
        vault: fixture.vault,
        runner: fake.runner,
        pullStagingDir: join(workDir, "pulls"),
      });

      const provisioned = await bridge.bootstrapProtocolV20Keys(
        "plaud-note-01",
        syntheticToken,
        { apiBase: "https://api.plaud.ai" },
      );
      expect(provisioned).toEqual(
        ok({ deviceId: "plaud-note-01", provisioned: true }),
      );

      const bootstrapCall = fake.calls[0];
      expect(bootstrapCall).toBeDefined();
      expect(bootstrapCall?.args).toEqual([
        "bootstrap-keys",
        "--device",
        "plaud-note-01",
        "--api-base",
        "https://api.plaud.ai",
      ]);
      expect(bootstrapCall?.args.join(" ")).not.toContain(syntheticToken);
      expect(bootstrapCall?.stdin).toBe(syntheticToken);

      const badOrigin = await bridge.bootstrapProtocolV20Keys(
        "plaud-note-01",
        syntheticToken,
        { apiBase: "https://evil.example.com" },
      );
      expect(badOrigin.ok).toBe(false);

      failNext = true;
      const failedBoot = await bridge.bootstrapProtocolV20Keys(
        "plaud-note-01",
        syntheticToken,
      );
      expect(failedBoot.ok).toBe(false);
      if (!failedBoot.ok && failedBoot.error.kind === "cli-failed") {
        expect(failedBoot.error.message).not.toContain(syntheticToken);
        expect(failedBoot.error.message).toContain("[redacted-secret]");
      }
      failNext = false;

      const paired = await bridge.pairDevice("plaud-note-01", "v20");
      expect(paired).toEqual(ok({ deviceId: "plaud-note-01", paired: true }));
      expect(fake.calls.at(-1)?.args).toEqual([
        "pair",
        "--device",
        "plaud-note-01",
        "--protocol",
        "v20",
      ]);

      const status = await bridge.getDeviceStatus("plaud-note-01", "v20");
      expect(status).toEqual(ok({ state: "idle", recording: false }));
    } finally {
      fixture.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("lists, syncs, deduplicates, uses PCM decoder for waveform peaks (not compressed bytes), and auto-enqueues transcription without deleting", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-plaud-sync-"));
    const fixture = await createTestVaultFixture(join(workDir, "vault"));
    const enqueuedIds: string[] = [];
    let wasmChecks = 0;

    const validOgg101 = buildSyntheticOggOpus({
      trackRole: "plaud_mixed",
      channelCount: 1,
      frameCount: 100,
      serial: 0x101,
    });
    const validOgg102 = buildSyntheticOggOpus({
      trackRole: "plaud_mixed",
      channelCount: 1,
      frameCount: 150,
      serial: 0x102,
    });

    try {
      const fake = createFakePlaudRunner(async (req) => {
        if (req.args[0] === "list") {
          return {
            exitCode: 0,
            stdout: [
              `session=101 size=${validOgg101.byteLength}`,
              `session=102 size=${validOgg102.byteLength}`,
            ].join("\n"),
            stderr: "",
          };
        }
        if (req.args[0] === "pull") {
          const sessionIdx = req.args.indexOf("--session");
          const outIdx = req.args.indexOf("--out");
          const sessionStr = sessionIdx >= 0 ? req.args[sessionIdx + 1] : "";
          const outPath = outIdx >= 0 ? req.args[outIdx + 1] : "";
          if (outPath !== undefined && outPath.length > 0) {
            await writeFile(
              outPath,
              sessionStr === "101" ? validOgg101 : validOgg102,
            );
          }
          return { exitCode: 0, stdout: "pulled\n", stderr: "" };
        }
        return { exitCode: 1, stdout: "", stderr: "unexpected command" };
      });

      const bridgeNoPcm = createPlaudDesktopBridge({
        blobStore: fixture.blobStore,
        vault: fixture.vault,
        runner: fake.runner,
        pullStagingDir: join(workDir, "pulls"),
        verifyOggWasm: async (bytes) => {
          wasmChecks += 1;
          const check = verifyOggOpusBytes(bytes);
          return check.ok
            ? ok({ durationMs: check.value.durationMs, sampleRate: 48_000 })
            : err(check.error.message);
        },
        onReadyForTranscription: (recordingId) => {
          enqueuedIds.push(recordingId);
          return ok(undefined);
        },
      });

      const firstSync = await bridgeNoPcm.syncAllNewRecordings(
        "plaud-note-01",
        {
          keepVerifiedBackupDir: join(workDir, "backups"),
        },
      );
      expect(firstSync.ok).toBe(true);
      if (!firstSync.ok) return;
      expect(firstSync.value.synced).toHaveLength(2);
      expect(firstSync.value.skippedSessionIds).toEqual([]);
      expect(firstSync.value.failed).toEqual([]);
      expect(wasmChecks).toBe(2);
      expect(enqueuedIds).toEqual([
        plaudRecordingId("plaud-note-01", 101),
        plaudRecordingId("plaud-note-01", 102),
      ]);
      expect(fake.calls.some((c) => c.args[0] === "delete")).toBe(false);

      const rec101 = await fixture.vault.getRecording(
        plaudRecordingId("plaud-note-01", 101),
      );
      expect(rec101.ok).toBe(true);
      if (!rec101.ok) return;
      expect(rec101.value.source).toBe("plaud_note");
      expect(rec101.value.policy).toEqual(DEFAULT_RECORDING_POLICY);
      expect(rec101.value.tracks).toHaveLength(1);
      expect(rec101.value.tracks[0]?.trackRole).toBe("plaud_mixed");
      expect(rec101.value.tracks[0]?.waveformPeaks).toBeUndefined();

      const secondSync =
        await bridgeNoPcm.syncAllNewRecordings("plaud-note-01");
      expect(secondSync.ok).toBe(true);
      if (!secondSync.ok) return;
      expect(secondSync.value.synced).toEqual([]);
      expect(secondSync.value.skippedSessionIds).toEqual([101, 102]);
      expect(enqueuedIds).toHaveLength(2);

      const bridgeWithPcm = createPlaudDesktopBridge({
        blobStore: fixture.blobStore,
        vault: fixture.vault,
        runner: fake.runner,
        pullStagingDir: join(workDir, "pulls-pcm"),
        pcmDecoder: async () => ok(new Float32Array([0.0, 0.5, -1.0, 0.25])),
      });
      const oggPath = join(workDir, "pcm-import.ogg");
      await writeFile(oggPath, validOgg101);
      const importedWithPeaks = await bridgeWithPcm.importPlaudOggFile(
        oggPath,
        { recordingId: "plaud:pcm:1" },
      );
      expect(importedWithPeaks.ok).toBe(true);
      const pcmRec = await fixture.vault.getRecording("plaud:pcm:1");
      expect(pcmRec.ok).toBe(true);
      if (pcmRec.ok) {
        expect(pcmRec.value.tracks[0]?.waveformPeaks?.peaks).toEqual([
          0, 128, 255, 64,
        ]);
      }
    } finally {
      fixture.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("preserves .part resume files and adjacent receipts across interrupted pulls and repairs deleted blobs instead of skipping", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-plaud-resume-"));
    const vaultRoot = join(workDir, "vault");
    const pullStagingDir = join(workDir, "pulls");
    const fixture = await createTestVaultFixture(vaultRoot);

    const validOgg = buildSyntheticOggOpus({
      trackRole: "plaud_mixed",
      channelCount: 1,
      frameCount: 60,
      serial: 0x701,
    });

    try {
      let attempt = 0;
      const pullOutPaths: string[] = [];
      let sawExistingPartOnResume = false;
      let deleteOggArg: string | undefined;

      const fake = createFakePlaudRunner(async (req) => {
        if (req.args[0] === "list") {
          return {
            exitCode: 0,
            stdout: `session=505 size=${validOgg.byteLength}\n`,
            stderr: "",
          };
        }
        if (req.args[0] === "pull") {
          attempt += 1;
          const outIdx = req.args.indexOf("--out");
          const outPath = outIdx >= 0 ? req.args[outIdx + 1] : "";
          if (outPath === undefined || outPath.length === 0) {
            return { exitCode: 1, stdout: "", stderr: "missing --out" };
          }
          pullOutPaths.push(outPath);
          const partPath = `${outPath}.part`;
          if (attempt === 1) {
            await writeFile(partPath, "partial-resume-state");
            return { exitCode: 1, stdout: "", stderr: "ble disconnect" };
          }
          if (attempt === 2) {
            sawExistingPartOnResume = existsSync(partPath);
          }
          await writeFile(outPath, validOgg);
          const validSha = createHash("sha256").update(validOgg).digest("hex");
          await writeFile(
            `${outPath}.receipt.json`,
            JSON.stringify({
              device: "plaud-note-01",
              session: 505,
              raw_len: validOgg.byteLength,
              sha256: validSha,
            }),
          );
          return { exitCode: 0, stdout: "pulled\n", stderr: "" };
        }
        if (req.args[0] === "delete") {
          const oggIdx = req.args.indexOf("--ogg");
          deleteOggArg = oggIdx >= 0 ? req.args[oggIdx + 1] : undefined;
          return { exitCode: 0, stdout: "deleted\n", stderr: "" };
        }
        return { exitCode: 1, stdout: "", stderr: "unexpected" };
      });

      const bridge = createPlaudDesktopBridge({
        blobStore: fixture.blobStore,
        vault: fixture.vault,
        runner: fake.runner,
        pullStagingDir,
      });

      const interrupted = await bridge.syncRecording("plaud-note-01", 505);
      expect(interrupted.ok).toBe(false);
      const firstOut = pullOutPaths[0];
      expect(firstOut).toBeDefined();
      expect(existsSync(`${firstOut ?? ""}.part`)).toBe(true);

      const resumed = await bridge.syncRecording("plaud-note-01", 505);
      expect(resumed.ok).toBe(true);
      if (!resumed.ok) return;
      expect(pullOutPaths[1]).toBe(firstOut);
      expect(sawExistingPartOnResume).toBe(true);
      expect(resumed.value.verifiedBackupPath).toBe(firstOut);
      expect(
        existsSync(`${resumed.value.verifiedBackupPath ?? ""}.receipt.json`),
      ).toBe(true);

      const blobDiskPath = join(
        vaultRoot,
        blobRelativePath(resumed.value.blobId),
      );
      await unlink(blobDiskPath);

      const repairedSingle = await bridge.syncRecording("plaud-note-01", 505);
      expect(repairedSingle.ok).toBe(true);
      if (!repairedSingle.ok) return;
      expect(repairedSingle.value.deduplicated).toBe(false);
      expect(
        (await fixture.blobStore.getVerifiedBlob(repairedSingle.value.blobId))
          .ok,
      ).toBe(true);

      await unlink(blobDiskPath);
      const repairedAll = await bridge.syncAllNewRecordings("plaud-note-01");
      expect(repairedAll.ok).toBe(true);
      if (!repairedAll.ok) return;
      expect(repairedAll.value.synced).toHaveLength(1);
      expect(repairedAll.value.skippedSessionIds).toEqual([]);
      expect(
        (await fixture.blobStore.getVerifiedBlob(repairedSingle.value.blobId))
          .ok,
      ).toBe(true);

      const delRes = await bridge.deleteFromDevice(
        "plaud-note-01",
        505,
        true,
        resumed.value.verifiedBackupPath ?? "",
      );
      expect(delRes.ok).toBe(true);
      expect(deleteOggArg).toBe(firstOut);
      expect(existsSync(`${deleteOggArg ?? ""}.receipt.json`)).toBe(true);
    } finally {
      fixture.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("rejects corrupt Ogg pulls, enforces confirmed+verified delete, and supports local Ogg file import", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-plaud-guard-"));
    const fixture = await createTestVaultFixture(join(workDir, "vault"));
    const enqueued: string[] = [];

    try {
      const fake = createFakePlaudRunner(async (req) => {
        if (req.args[0] === "pull") {
          const outIdx = req.args.indexOf("--out");
          const outPath = outIdx >= 0 ? req.args[outIdx + 1] : "";
          if (outPath !== undefined && outPath.length > 0) {
            await writeFile(outPath, new TextEncoder().encode("NOT-OGG-DATA"));
          }
          return { exitCode: 0, stdout: "pulled\n", stderr: "" };
        }
        if (req.args[0] === "delete") {
          return { exitCode: 0, stdout: "deleted\n", stderr: "" };
        }
        return { exitCode: 1, stdout: "", stderr: "unexpected" };
      });

      const bridge = createPlaudDesktopBridge({
        blobStore: fixture.blobStore,
        vault: fixture.vault,
        runner: fake.runner,
        pullStagingDir: join(workDir, "pulls"),
        onReadyForTranscription: (id) => {
          enqueued.push(id);
          return ok(undefined);
        },
      });

      const corruptPull = await bridge.syncRecording("plaud-note-01", 999);
      expect(corruptPull.ok).toBe(false);
      if (!corruptPull.ok) {
        expect(corruptPull.error.kind).toBe("invalid-ogg");
      }
      expect(enqueued).toEqual([]);

      const backupPath = join(workDir, "verified-backup.ogg");
      const validOgg = buildSyntheticOggOpus({
        trackRole: "plaud_mixed",
        channelCount: 1,
        frameCount: 40,
      });
      await writeFile(backupPath, validOgg);

      const unconfirmedDelete = await bridge.deleteFromDevice(
        "plaud-note-01",
        101,
        false,
        backupPath,
      );
      expect(unconfirmedDelete.ok).toBe(false);
      if (!unconfirmedDelete.ok) {
        expect(unconfirmedDelete.error.kind).toBe("delete-not-confirmed");
      }

      const missingBackupDelete = await bridge.deleteFromDevice(
        "plaud-note-01",
        101,
        true,
        join(workDir, "does-not-exist.ogg"),
      );
      expect(missingBackupDelete.ok).toBe(false);
      if (!missingBackupDelete.ok) {
        expect(missingBackupDelete.error.kind).toBe("backup-invalid");
      }

      const missingReceiptDelete = await bridge.deleteFromDevice(
        "plaud-note-01",
        101,
        true,
        backupPath,
      );
      expect(missingReceiptDelete.ok).toBe(false);
      if (!missingReceiptDelete.ok) {
        expect(missingReceiptDelete.error.kind).toBe("backup-invalid");
      }

      expect(fake.calls.some((c) => c.args[0] === "delete")).toBe(false);

      const backupSha = createHash("sha256").update(validOgg).digest("hex");
      const extensionlessBackup = join(workDir, "backup-no-ext");
      await writeFile(extensionlessBackup, validOgg);
      expect(
        await findAdjacentReceiptPath(extensionlessBackup),
      ).toBeUndefined();
      const extensionlessNoReceipt = await bridge.deleteFromDevice(
        "plaud-note-01",
        101,
        true,
        extensionlessBackup,
      );
      expect(extensionlessNoReceipt.ok).toBe(false);
      if (!extensionlessNoReceipt.ok) {
        expect(extensionlessNoReceipt.error.kind).toBe("backup-invalid");
      }

      await writeFile(`${backupPath}.receipt`, "");
      const emptyReceiptDelete = await bridge.deleteFromDevice(
        "plaud-note-01",
        101,
        true,
        backupPath,
      );
      expect(emptyReceiptDelete.ok).toBe(false);
      if (!emptyReceiptDelete.ok) {
        expect(emptyReceiptDelete.error.kind).toBe("backup-invalid");
      }

      await writeFile(
        `${backupPath}.receipt`,
        [
          "device=other-device-99",
          "session=101",
          `raw_len=${validOgg.byteLength}`,
          `sha256=${backupSha}`,
        ].join("\n"),
      );
      const wrongDeviceDelete = await bridge.deleteFromDevice(
        "plaud-note-01",
        101,
        true,
        backupPath,
      );
      expect(wrongDeviceDelete.ok).toBe(false);
      if (!wrongDeviceDelete.ok) {
        expect(wrongDeviceDelete.error.kind).toBe("backup-invalid");
      }

      await writeFile(
        `${backupPath}.receipt`,
        [
          "device=plaud-note-01",
          "session=202",
          `raw_len=${validOgg.byteLength}`,
          `sha256=${backupSha}`,
        ].join("\n"),
      );
      const wrongSessionDelete = await bridge.deleteFromDevice(
        "plaud-note-01",
        101,
        true,
        backupPath,
      );
      expect(wrongSessionDelete.ok).toBe(false);
      if (!wrongSessionDelete.ok) {
        expect(wrongSessionDelete.error.kind).toBe("backup-invalid");
      }

      await writeFile(
        `${backupPath}.receipt`,
        [
          "device=plaud-note-01",
          "session=101",
          `raw_len=${validOgg.byteLength}`,
          `sha256=${"0".repeat(64)}`,
        ].join("\n"),
      );
      const wrongShaDelete = await bridge.deleteFromDevice(
        "plaud-note-01",
        101,
        true,
        backupPath,
      );
      expect(wrongShaDelete.ok).toBe(false);
      if (!wrongShaDelete.ok) {
        expect(wrongShaDelete.error.kind).toBe("backup-invalid");
      }

      expect(fake.calls.some((c) => c.args[0] === "delete")).toBe(false);

      await writeFile(
        `${backupPath}.receipt`,
        [
          "device=plaud-note-01",
          "session=101",
          `raw_len=${validOgg.byteLength}`,
          `sha256=${backupSha}`,
        ].join("\n"),
      );
      expect(await findAdjacentReceiptPath(backupPath)).toBe(
        `${backupPath}.receipt`,
      );

      const confirmedDelete = await bridge.deleteFromDevice(
        "plaud-note-01",
        101,
        true,
        backupPath,
        "v20",
      );
      expect(confirmedDelete).toEqual(
        ok({ deviceId: "plaud-note-01", sessionId: 101, deleted: true }),
      );
      expect(fake.calls.at(-1)?.args).toEqual([
        "delete",
        "--device",
        "plaud-note-01",
        "--session",
        "101",
        "--yes",
        "--ogg",
        backupPath,
        "--protocol",
        "v20",
      ]);

      const imported = await bridge.importPlaudOggFile(backupPath, {
        title: "Imported Plaud Memo",
      });
      expect(imported.ok).toBe(true);
      if (!imported.ok) return;
      expect(imported.value.deduplicated).toBe(false);
      expect(enqueued).toEqual([imported.value.recordingId]);

      const rec = await fixture.vault.getRecording(imported.value.recordingId);
      expect(rec.ok).toBe(true);
      if (!rec.ok) return;
      expect(rec.value.source).toBe("plaud_note");
      expect(rec.value.policy).toEqual(DEFAULT_RECORDING_POLICY);
    } finally {
      fixture.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("copies real plaud-cli .ogg.receipt alongside keepVerifiedBackupDir backups and computes streaming s16le peaks in fixed memory", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-plaud-receipt-"));
    const backupDir = join(workDir, "backups");
    const fixture = await createTestVaultFixture(join(workDir, "vault"));

    const validOgg = buildSyntheticOggOpus({
      trackRole: "plaud_mixed",
      channelCount: 1,
      frameCount: 50,
      serial: 0x919,
    });

    try {
      const fake = createFakePlaudRunner(async (req) => {
        if (req.args[0] === "pull") {
          const outIdx = req.args.indexOf("--out");
          const outPath = outIdx >= 0 ? req.args[outIdx + 1] : "";
          if (outPath !== undefined && outPath.length > 0) {
            await writeFile(outPath, validOgg);
            await writeFile(
              `${outPath}.receipt`,
              JSON.stringify({ sessionId: 777, bytes: validOgg.byteLength }),
            );
          }
          return { exitCode: 0, stdout: "pulled\n", stderr: "" };
        }
        return { exitCode: 1, stdout: "", stderr: "unexpected" };
      });

      const bridge = createPlaudDesktopBridge({
        blobStore: fixture.blobStore,
        vault: fixture.vault,
        runner: fake.runner,
        pullStagingDir: join(workDir, "pulls"),
      });

      const synced = await bridge.syncRecording("plaud-note-01", 777, {
        keepVerifiedBackupDir: backupDir,
      });
      expect(synced.ok).toBe(true);
      if (!synced.ok) return;
      const backupOgg = synced.value.verifiedBackupPath;
      expect(backupOgg).toBeDefined();
      expect(existsSync(`${backupOgg ?? ""}.receipt`)).toBe(true);
      expect(await findAdjacentReceiptPath(backupOgg ?? "")).toBe(
        `${backupOgg ?? ""}.receipt`,
      );

      const accumulator = createStreamingS16lePeakAccumulator(16);
      const totalSamples = 2_048;
      const pcmBytes = new Uint8Array(totalSamples * 2);
      const view = new DataView(pcmBytes.buffer);
      for (let i = 0; i < totalSamples; i++) {
        const amp = i >= 1_024 && i < 1_040 ? 24_576 : 4_096;
        view.setInt16(i * 2, i % 2 === 0 ? amp : -amp, true);
      }

      for (let off = 0; off < pcmBytes.byteLength; off += 7) {
        accumulator.pushChunk(
          pcmBytes.subarray(off, Math.min(pcmBytes.byteLength, off + 7)),
        );
      }
      const peaks = accumulator.finish();
      expect(accumulator.totalSamples()).toBe(totalSamples);
      expect(peaks.length).toBeGreaterThanOrEqual(16);
      expect(peaks.length).toBeLessThanOrEqual(32);
      let maxPeak = 0;
      for (const value of peaks) {
        expect(value).toBeGreaterThanOrEqual(0);
        expect(value).toBeLessThanOrEqual(1);
        if (value > maxPeak) maxPeak = value;
      }
      expect(maxPeak).toBeCloseTo(0.75, 2);
    } finally {
      fixture.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("preserves raw unsealed PLAUD.AI backup for delete receipt SHA-256 while storing sealed RFC Ogg in vault", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-plaud-unsealed-"));
    const backupDir = join(workDir, "backups");
    const fixture = await createTestVaultFixture(join(workDir, "vault"));
    const encoder = new TextEncoder();

    const head = new Uint8Array(19);
    head.set(encoder.encode("OpusHead"), 0);
    head[8] = 1;
    head[9] = 1;
    head[10] = 0x38;
    head[11] = 0x01;
    head[12] = 0x80;
    head[13] = 0xbb;

    const vendor = encoder.encode("plaud-fw");
    const tags = new Uint8Array(16 + vendor.byteLength);
    tags.set(encoder.encode("OpusTags"), 0);
    tags[8] = vendor.byteLength;
    tags.set(vendor, 12);

    const pages = [
      serializeOggPage({
        headerType: 0x02,
        granulePosition: 0,
        bitstreamSerial: 0x9301,
        pageSequence: 0,
        packets: [head],
      }),
      serializeOggPage({
        headerType: 0x02,
        granulePosition: 0,
        bitstreamSerial: 0x9302,
        pageSequence: 0,
        packets: [encoder.encode("PLAUD.AI\x01\x00")],
      }),
      serializeOggPage({
        headerType: 0x00,
        granulePosition: 0,
        bitstreamSerial: 0x9301,
        pageSequence: 1,
        packets: [tags],
      }),
      serializeOggPage({
        headerType: 0x00,
        granulePosition: 48_000,
        bitstreamSerial: 0x9301,
        pageSequence: 2,
        packets: Array.from(
          { length: 50 },
          () => new Uint8Array([0xf8, 0xff, 0xfe]),
        ),
      }),
    ];
    const totalLen = pages.reduce((sum, p) => sum + p.byteLength, 0);
    const rawUnsealedOgg = new Uint8Array(totalLen);
    let offset = 0;
    for (const p of pages) {
      rawUnsealedOgg.set(p, offset);
      offset += p.byteLength;
    }
    const rawSha = createHash("sha256").update(rawUnsealedOgg).digest("hex");

    try {
      const fake = createFakePlaudRunner(async (req) => {
        if (req.args[0] === "pull") {
          const outIdx = req.args.indexOf("--out");
          const outPath = outIdx >= 0 ? req.args[outIdx + 1] : "";
          if (outPath !== undefined && outPath.length > 0) {
            await writeFile(outPath, rawUnsealedOgg);
            await writeFile(
              `${outPath}.receipt`,
              [
                "device=plaud-note-01",
                "session=888",
                `raw_len=${rawUnsealedOgg.byteLength}`,
                `sha256=${rawSha}`,
              ].join("\n"),
            );
          }
          return { exitCode: 0, stdout: "pulled\n", stderr: "" };
        }
        if (req.args[0] === "delete") {
          return { exitCode: 0, stdout: "deleted\n", stderr: "" };
        }
        return { exitCode: 1, stdout: "", stderr: "unexpected" };
      });

      const bridge = createPlaudDesktopBridge({
        blobStore: fixture.blobStore,
        vault: fixture.vault,
        runner: fake.runner,
        pullStagingDir: join(workDir, "pulls"),
      });

      const synced = await bridge.syncRecording("plaud-note-01", 888, {
        keepVerifiedBackupDir: backupDir,
      });
      expect(synced.ok).toBe(true);
      if (!synced.ok) return;

      const storedBlob = await fixture.blobStore.getVerifiedBlob(
        synced.value.blobId,
      );
      expect(storedBlob.ok).toBe(true);
      if (storedBlob.ok) {
        expect(verifyOggOpusBytes(storedBlob.value).ok).toBe(true);
      }

      const delRes = await bridge.deleteFromDevice(
        "plaud-note-01",
        888,
        true,
        synced.value.verifiedBackupPath ?? "",
      );
      expect(delRes.ok).toBe(true);
    } finally {
      fixture.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("keeps distinct raw backups and receipts when two sessions normalize to the same vault blob", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-plaud-distinct-"));
    const backupDir = join(workDir, "backups");
    const fixture = await createTestVaultFixture(join(workDir, "vault"));
    const encoder = new TextEncoder();

    const head = new Uint8Array(19);
    head.set(encoder.encode("OpusHead"), 0);
    head[8] = 1;
    head[9] = 1;
    head[10] = 0x38;
    head[11] = 0x01;
    head[12] = 0x80;
    head[13] = 0xbb;

    const vendor = encoder.encode("plaud-fw");
    const tags = new Uint8Array(16 + vendor.byteLength);
    tags.set(encoder.encode("OpusTags"), 0);
    tags[8] = vendor.byteLength;
    tags.set(vendor, 12);

    const buildPlaudVariant = (sidecarHeaderType: number) => {
      const pages = [
        serializeOggPage({
          headerType: 0x02,
          granulePosition: 0,
          bitstreamSerial: 0x9401,
          pageSequence: 0,
          packets: [head],
        }),
        serializeOggPage({
          headerType: sidecarHeaderType,
          granulePosition: 0,
          bitstreamSerial: 0x9402,
          pageSequence: 0,
          packets: [encoder.encode("PLAUD.AI\x01\x00")],
        }),
        serializeOggPage({
          headerType: 0x00,
          granulePosition: 0,
          bitstreamSerial: 0x9401,
          pageSequence: 1,
          packets: [tags],
        }),
        serializeOggPage({
          headerType: 0x00,
          granulePosition: 48_000,
          bitstreamSerial: 0x9401,
          pageSequence: 2,
          packets: Array.from(
            { length: 50 },
            () => new Uint8Array([0xf8, 0xff, 0xfe]),
          ),
        }),
      ];
      const totalLen = pages.reduce((sum, p) => sum + p.byteLength, 0);
      const out = new Uint8Array(totalLen);
      let pos = 0;
      for (const p of pages) {
        out.set(p, pos);
        pos += p.byteLength;
      }
      return out;
    };

    const rawSession1 = buildPlaudVariant(0x02);
    const rawSession2 = buildPlaudVariant(0x06);
    const sha1 = createHash("sha256").update(rawSession1).digest("hex");
    const sha2 = createHash("sha256").update(rawSession2).digest("hex");
    expect(sha1).not.toBe(sha2);

    try {
      const fake = createFakePlaudRunner(async (req) => {
        if (req.args[0] === "pull") {
          const sessIdx = req.args.indexOf("--session");
          const outIdx = req.args.indexOf("--out");
          const sess = sessIdx >= 0 ? req.args[sessIdx + 1] : "";
          const outPath = outIdx >= 0 ? req.args[outIdx + 1] : "";
          if (outPath !== undefined && outPath.length > 0) {
            const payload = sess === "901" ? rawSession1 : rawSession2;
            const sha = sess === "901" ? sha1 : sha2;
            await writeFile(outPath, payload);
            await writeFile(
              `${outPath}.receipt`,
              [
                "device=plaud-note-01",
                `session=${sess}`,
                `raw_len=${payload.byteLength}`,
                `sha256=${sha}`,
              ].join("\n"),
            );
          }
          return { exitCode: 0, stdout: "pulled\n", stderr: "" };
        }
        if (req.args[0] === "delete") {
          return { exitCode: 0, stdout: "deleted\n", stderr: "" };
        }
        return { exitCode: 1, stdout: "", stderr: "unexpected" };
      });

      const bridge = createPlaudDesktopBridge({
        blobStore: fixture.blobStore,
        vault: fixture.vault,
        runner: fake.runner,
        pullStagingDir: join(workDir, "pulls"),
      });

      const first = await bridge.syncRecording("plaud-note-01", 901, {
        keepVerifiedBackupDir: backupDir,
      });
      const second = await bridge.syncRecording("plaud-note-01", 902, {
        keepVerifiedBackupDir: backupDir,
      });
      expect(first.ok).toBe(true);
      expect(second.ok).toBe(true);
      if (!first.ok || !second.ok) return;

      expect(first.value.blobId).toBe(second.value.blobId);
      expect(first.value.verifiedBackupPath).toBeDefined();
      expect(second.value.verifiedBackupPath).toBeDefined();
      expect(first.value.verifiedBackupPath).not.toBe(
        second.value.verifiedBackupPath,
      );

      const firstBackupBytes = new Uint8Array(
        await readFile(first.value.verifiedBackupPath ?? ""),
      );
      const secondBackupBytes = new Uint8Array(
        await readFile(second.value.verifiedBackupPath ?? ""),
      );
      expect(firstBackupBytes).toEqual(rawSession1);
      expect(secondBackupBytes).toEqual(rawSession2);

      const firstReceipt = await readFile(
        `${first.value.verifiedBackupPath ?? ""}.receipt`,
        "utf8",
      );
      const secondReceipt = await readFile(
        `${second.value.verifiedBackupPath ?? ""}.receipt`,
        "utf8",
      );
      expect(firstReceipt).toContain("session=901");
      expect(secondReceipt).toContain("session=902");

      const delFirst = await bridge.deleteFromDevice(
        "plaud-note-01",
        901,
        true,
        first.value.verifiedBackupPath ?? "",
      );
      expect(delFirst.ok).toBe(true);

      const delSecond = await bridge.deleteFromDevice(
        "plaud-note-01",
        902,
        true,
        second.value.verifiedBackupPath ?? "",
      );
      expect(delSecond.ok).toBe(true);
    } finally {
      fixture.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("handles early child exit without uncaught stdin EPIPE errors under Bun and Node", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-plaud-epipe-"));
    const fixture = await createTestVaultFixture(join(workDir, "vault"));
    const scriptPath = join(workDir, "early-exit-plaud-cli.sh");
    const uncaughtErrors: unknown[] = [];
    const onUncaught = (cause: unknown): void => {
      uncaughtErrors.push(cause);
    };

    try {
      await writeFile(
        scriptPath,
        [
          "#!/bin/sh",
          "exec 0<&-",
          'echo "bootstrap-keys rejected early" >&2',
          "exit 2",
          "",
        ].join("\n"),
      );
      await chmod(scriptPath, 0o700);

      process.on("uncaughtException", onUncaught);

      const cliRunner = createPlaudCliProcessRunner(scriptPath);
      const bridge = createPlaudDesktopBridge({
        blobStore: fixture.blobStore,
        vault: fixture.vault,
        runner: cliRunner,
        pullStagingDir: join(workDir, "pulls"),
      });

      const largePayload = `synthetic-token-${"A".repeat(256 * 1024)}`;
      const shortPayload = "synthetic-short-bootstrap-token";

      for (let trial = 0; trial < 10; trial++) {
        const token = trial % 2 === 0 ? largePayload : shortPayload;
        const result = await bridge.bootstrapProtocolV20Keys(
          "plaud-note-01",
          token,
        );
        expect(result).toEqual(
          err({
            kind: "cli-failed",
            exitCode: 2,
            message: "bootstrap-keys rejected early",
          }),
        );
      }

      expect(uncaughtErrors).toEqual([]);

      const nodeBin = Bun.which("node");
      if (nodeBin !== null) {
        const bundleOutDir = join(workDir, "node-bundle");
        const built = await Bun.build({
          entrypoints: [resolve(here, "../src/plaud/bridge.ts")],
          outdir: bundleOutDir,
          target: "node",
          format: "esm",
        });
        expect(built.success).toBe(true);

        const nodeCheckPath = join(workDir, "verify-node-epipe.mjs");
        await writeFile(
          nodeCheckPath,
          [
            `import { createFfmpegPcmDecoder, createPlaudCliProcessRunner } from ${JSON.stringify(join(bundleOutDir, "bridge.js"))};`,
            `const runner = createPlaudCliProcessRunner(${JSON.stringify(scriptPath)});`,
            `const largeToken = "synthetic-node-token-" + "B".repeat(256 * 1024);`,
            `const shortToken = "synthetic-node-short-token";`,
            `for (let i = 0; i < 10; i++) {`,
            `  const token = i % 2 === 0 ? largeToken : shortToken;`,
            `  const res = await runner.exec({ args: ["bootstrap-keys", "--device", "plaud-note-01"], stdin: token, timeoutMs: 5000, redactSecrets: [token] });`,
            `  if (!res.ok || res.value.exitCode !== 2 || !res.value.stderr.includes("bootstrap-keys rejected early")) {`,
            `    console.error("unexpected result:", JSON.stringify(res));`,
            `    process.exit(1);`,
            `  }`,
            `}`,
            `const missingRunner = createPlaudCliProcessRunner(${JSON.stringify(join(workDir, "missing-plaud-cli"))});`,
            `const missingRes = await missingRunner.exec({ args: ["bootstrap-keys"], stdin: largeToken, timeoutMs: 5000, redactSecrets: [largeToken] });`,
            `if (missingRes.ok || missingRes.error.kind !== "cli-failed" || missingRes.error.message.includes(largeToken)) {`,
            `  console.error("unexpected missing binary result:", JSON.stringify(missingRes));`,
            `  process.exit(1);`,
            `}`,
            `const pcmDecoder = createFfmpegPcmDecoder(${JSON.stringify(scriptPath)}, 5000);`,
            `const pcmRes = await pcmDecoder(new Uint8Array(256 * 1024));`,
            `if (pcmRes.ok || !pcmRes.error.includes("bootstrap-keys rejected early")) {`,
            `  console.error("unexpected pcm result:", JSON.stringify(pcmRes));`,
            `  process.exit(1);`,
            `}`,
            `console.log("node-epipe-ok");`,
            "",
          ].join("\n"),
        );

        const nodeRun = spawnSync(nodeBin, [nodeCheckPath], {
          encoding: "utf8",
          timeout: 15_000,
        });
        expect(nodeRun.error).toBeUndefined();
        expect(nodeRun.stderr).toBe("");
        expect(nodeRun.status).toBe(0);
        expect(nodeRun.stdout.trim()).toBe("node-epipe-ok");
      }
    } finally {
      process.off("uncaughtException", onUncaught);
      fixture.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("preserves legacy SQLite upgrade deduplication for unambiguous Plaud device IDs without repulling or duplicating queued transcriptions", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-plaud-upgrade-"));
    const userDataDir = join(workDir, "user-data");
    const legacyOggPath = join(workDir, "legacy-plaud-note-01-s7.ogg");
    const legacyOgg = buildSyntheticOggOpus({
      trackRole: "plaud_mixed",
      channelCount: 1,
      frameCount: 60,
      serial: 0x7701,
    });

    try {
      await writeFile(legacyOggPath, legacyOgg);

      const session1 = await createDesktopServices({
        userDataDir,
        safeStorage: fakeSafeStorage,
        disableFfmpeg: true,
        nowMs: () => 80_000,
      });
      try {
        const seeded = await session1.plaud.importPlaudOggFile(legacyOggPath, {
          recordingId: "plaud:plaud-note-01:7",
          title: "Legacy Plaud recording 7",
        });
        expect(seeded.ok).toBe(true);
        if (!seeded.ok) return;
        expect(seeded.value.recordingId).toBe("plaud:plaud-note-01:7");

        const initialRecordings = await session1.vault.listRecordings();
        expect(initialRecordings.ok).toBe(true);
        if (initialRecordings.ok) {
          expect(initialRecordings.value.map((rec) => rec.recordingId)).toEqual(
            ["plaud:plaud-note-01:7"],
          );
        }

        const initialQueue = await session1.metadata.listQueuedTranscriptions();
        expect(initialQueue).toEqual(
          ok([
            {
              recordingId: "plaud:plaud-note-01:7",
              status: "queued",
              enqueuedAtMs: 80_000,
            },
          ]),
        );
      } finally {
        session1.close();
      }

      const fake = createFakePlaudRunner(async (req) => {
        if (req.args[0] === "list") {
          return {
            exitCode: 0,
            stdout: `session=7 size=${legacyOgg.byteLength}\n`,
            stderr: "",
          };
        }
        if (req.args[0] === "pull") {
          const outIdx = req.args.indexOf("--out");
          const outPath = outIdx >= 0 ? req.args[outIdx + 1] : "";
          if (outPath !== undefined && outPath.length > 0) {
            await writeFile(outPath, legacyOgg);
          }
          return { exitCode: 0, stdout: "pulled\n", stderr: "" };
        }
        return { exitCode: 1, stdout: "", stderr: "unexpected command" };
      });

      const session2 = await createDesktopServices({
        userDataDir,
        safeStorage: fakeSafeStorage,
        plaudRunner: fake.runner,
        disableFfmpeg: true,
        nowMs: () => 90_000,
      });
      try {
        const syncedAll =
          await session2.plaud.syncAllNewRecordings("plaud-note-01");
        expect(syncedAll).toEqual(
          ok({
            deviceId: "plaud-note-01",
            synced: [],
            skippedSessionIds: [7],
            failed: [],
          }),
        );
        expect(
          fake.calls.filter((call) => call.args[0] === "pull"),
        ).toHaveLength(0);

        const syncedSingle = await session2.plaud.syncRecording(
          "plaud-note-01",
          7,
        );
        expect(syncedSingle.ok).toBe(true);
        if (!syncedSingle.ok) return;
        expect(syncedSingle.value.recordingId).toBe("plaud:plaud-note-01:7");
        expect(syncedSingle.value.deduplicated).toBe(true);
        expect(
          fake.calls.filter((call) => call.args[0] === "pull"),
        ).toHaveLength(0);

        const finalRecordings = await session2.vault.listRecordings();
        expect(finalRecordings.ok).toBe(true);
        if (finalRecordings.ok) {
          expect(finalRecordings.value.map((rec) => rec.recordingId)).toEqual([
            "plaud:plaud-note-01:7",
          ]);
        }

        const finalQueue = await session2.metadata.listQueuedTranscriptions();
        expect(finalQueue).toEqual(
          ok([
            {
              recordingId: "plaud:plaud-note-01:7",
              status: "queued",
              enqueuedAtMs: 80_000,
            },
          ]),
        );
      } finally {
        session2.close();
      }
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("preserves unambiguous legacy Plaud recording IDs while isolating ambiguous legacy collisions and distinct device pull directories", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-plaud-devid-"));
    const fixture = await createTestVaultFixture(join(workDir, "vault"));

    const deviceColon = "AA:BB:CC:DD:EE:01";
    const deviceUnderscore = "AA_BB_CC_DD_EE_01";
    const deviceLower = "aa:bb:cc:dd:ee:01";
    const deviceDot = "AA.BB.CC.DD.EE.01";
    const deviceV2 = "v2";
    const deviceCoreBluetoothUuid = "550E8400-E29B-41D4-A716-446655440000";
    const legacyUnderscoreId = "plaud:AA_BB_CC_DD_EE_01:7";

    const idVariants = [
      deviceColon,
      deviceUnderscore,
      deviceLower,
      "AA%3ABB%3ACC%3ADD%3AEE%3A01",
      deviceDot,
      "AA-BB-CC-DD-EE-01",
      deviceV2,
      "v2:7",
      "v2_7",
      "",
      deviceCoreBluetoothUuid,
    ].map((deviceId) => plaudRecordingId(deviceId, 7));

    expect(new Set(idVariants).size).toBe(idVariants.length);
    expect(idVariants).not.toContain(legacyUnderscoreId);
    expect(plaudRecordingId(deviceColon, 7)).not.toBe(
      plaudRecordingId(deviceUnderscore, 7),
    );
    expect(plaudRecordingId("plaud-note-01", 7)).toBe("plaud:plaud-note-01:7");
    expect(plaudRecordingId(deviceCoreBluetoothUuid, 7)).toBe(
      "plaud:550E8400-E29B-41D4-A716-446655440000:7",
    );
    expect(plaudRecordingId(deviceV2, 7)).toBe("plaud:v2:7");
    expect(plaudRecordingId("v2:7", 7)).toBe("plaud:v2:v2%3A7:7");
    expect(plaudRecordingId("v2_7", 7)).toBe("plaud:v2:v2_7:7");
    expect(plaudRecordingId("", 7)).toBe("plaud:v2::7");
    expect(plaudRecordingId(deviceColon, 7)).toBe(
      "plaud:v2:AA%3ABB%3ACC%3ADD%3AEE%3A01:7",
    );
    expect(plaudRecordingId(deviceUnderscore, 7)).toBe(
      "plaud:v2:AA_BB_CC_DD_EE_01:7",
    );
    expect(plaudRecordingId(deviceLower, 7)).toBe(
      "plaud:v2:aa%3Abb%3Acc%3Add%3Aee%3A01:7",
    );
    expect(plaudRecordingId(deviceDot, 7)).toBe("plaud:AA.BB.CC.DD.EE.01:7");
    expect(plaudRecordingId("AA%3ABB", 7)).toBe("plaud:v2:AA%253ABB:7");

    expect(validatePlaudDeviceId("AA%3ABB")).toEqual({
      ok: false,
      error: {
        kind: "invalid-input",
        message:
          "Plaud device ID must start with an alphanumeric character and contain only safe ID characters",
      },
    });

    const oggLegacy = buildSyntheticOggOpus({
      trackRole: "plaud_mixed",
      channelCount: 1,
      frameCount: 40,
      serial: 0x9900,
    });
    const oggColon = buildSyntheticOggOpus({
      trackRole: "plaud_mixed",
      channelCount: 1,
      frameCount: 50,
      serial: 0xaa01,
    });
    const oggUnderscore = buildSyntheticOggOpus({
      trackRole: "plaud_mixed",
      channelCount: 1,
      frameCount: 80,
      serial: 0xbb02,
    });
    const oggLower = buildSyntheticOggOpus({
      trackRole: "plaud_mixed",
      channelCount: 1,
      frameCount: 100,
      serial: 0xcc03,
    });
    const oggDot = buildSyntheticOggOpus({
      trackRole: "plaud_mixed",
      channelCount: 1,
      frameCount: 120,
      serial: 0xdd04,
    });
    const oggV2 = buildSyntheticOggOpus({
      trackRole: "plaud_mixed",
      channelCount: 1,
      frameCount: 140,
      serial: 0xee05,
    });

    try {
      const pullPathsByDevice = new Map<string, string>();
      const payloadByDevice = new Map<string, Uint8Array>([
        [deviceColon, oggColon],
        [deviceUnderscore, oggUnderscore],
        [deviceLower, oggLower],
        [deviceDot, oggDot],
        [deviceV2, oggV2],
      ]);
      const fake = createFakePlaudRunner(async (req) => {
        if (req.args[0] === "pull") {
          const devIdx = req.args.indexOf("--device");
          const outIdx = req.args.indexOf("--out");
          const dev = devIdx >= 0 ? (req.args[devIdx + 1] ?? "") : "";
          const outPath = outIdx >= 0 ? (req.args[outIdx + 1] ?? "") : "";
          pullPathsByDevice.set(dev, outPath);
          const payload = payloadByDevice.get(dev);
          if (payload === undefined) {
            return { exitCode: 1, stdout: "", stderr: "unknown device" };
          }
          await writeFile(outPath, payload);
          return { exitCode: 0, stdout: "pulled\n", stderr: "" };
        }
        return { exitCode: 1, stdout: "", stderr: "unexpected command" };
      });

      const bridge = createPlaudDesktopBridge({
        blobStore: fixture.blobStore,
        vault: fixture.vault,
        runner: fake.runner,
        pullStagingDir: join(workDir, "pulls"),
      });

      const legacyOggPath = join(workDir, "legacy-colon-s7.ogg");
      await writeFile(legacyOggPath, oggLegacy);
      const seededLegacy = await bridge.importPlaudOggFile(legacyOggPath, {
        recordingId: legacyUnderscoreId,
        title: "Legacy AA:BB:CC:DD:EE:01 recording 7",
      });
      expect(seededLegacy.ok).toBe(true);
      if (!seededLegacy.ok) return;

      const rejectedPercentSync = await bridge.syncRecording("AA%3ABB", 7);
      expect(rejectedPercentSync).toEqual({
        ok: false,
        error: {
          kind: "invalid-input",
          message:
            "Plaud device ID must start with an alphanumeric character and contain only safe ID characters",
        },
      });
      expect(fake.calls).toHaveLength(0);

      const syncedUnderscore = await bridge.syncRecording(deviceUnderscore, 7);
      expect(syncedUnderscore.ok).toBe(true);
      if (!syncedUnderscore.ok) return;
      expect(syncedUnderscore.value.deduplicated).toBe(false);
      expect(syncedUnderscore.value.recordingId).toBe(
        "plaud:v2:AA_BB_CC_DD_EE_01:7",
      );
      expect(syncedUnderscore.value.blobId).not.toBe(seededLegacy.value.blobId);

      const legacyAfterSync =
        await fixture.vault.getRecording(legacyUnderscoreId);
      expect(legacyAfterSync.ok).toBe(true);
      if (legacyAfterSync.ok) {
        expect(legacyAfterSync.value.tracks[0]?.blobId).toBe(
          seededLegacy.value.blobId,
        );
      }

      const syncedColon = await bridge.syncRecording(deviceColon, 7);
      const syncedLower = await bridge.syncRecording(deviceLower, 7);
      const syncedDot = await bridge.syncRecording(deviceDot, 7);
      const syncedV2 = await bridge.syncRecording(deviceV2, 7);

      expect(syncedColon.ok).toBe(true);
      expect(syncedLower.ok).toBe(true);
      expect(syncedDot.ok).toBe(true);
      expect(syncedV2.ok).toBe(true);
      if (!syncedColon.ok || !syncedLower.ok || !syncedDot.ok || !syncedV2.ok) {
        return;
      }

      expect(fake.calls).toHaveLength(5);
      expect(syncedColon.value.deduplicated).toBe(false);
      expect(syncedLower.value.deduplicated).toBe(false);
      expect(syncedDot.value.deduplicated).toBe(false);
      expect(syncedV2.value.deduplicated).toBe(false);

      expect(syncedColon.value.recordingId).toBe(
        "plaud:v2:AA%3ABB%3ACC%3ADD%3AEE%3A01:7",
      );
      expect(syncedLower.value.recordingId).toBe(
        "plaud:v2:aa%3Abb%3Acc%3Add%3Aee%3A01:7",
      );
      expect(syncedDot.value.recordingId).toBe("plaud:AA.BB.CC.DD.EE.01:7");
      expect(syncedV2.value.recordingId).toBe("plaud:v2:7");

      expect(
        new Set([
          seededLegacy.value.recordingId,
          syncedColon.value.recordingId,
          syncedUnderscore.value.recordingId,
          syncedLower.value.recordingId,
          syncedDot.value.recordingId,
          syncedV2.value.recordingId,
        ]).size,
      ).toBe(6);
      expect(
        new Set([
          seededLegacy.value.blobId,
          syncedColon.value.blobId,
          syncedUnderscore.value.blobId,
          syncedLower.value.blobId,
          syncedDot.value.blobId,
          syncedV2.value.blobId,
        ]).size,
      ).toBe(6);

      const colonOut = pullPathsByDevice.get(deviceColon) ?? "";
      const underscoreOut = pullPathsByDevice.get(deviceUnderscore) ?? "";
      const lowerOut = pullPathsByDevice.get(deviceLower) ?? "";
      const dotOut = pullPathsByDevice.get(deviceDot) ?? "";
      const v2Out = pullPathsByDevice.get(deviceV2) ?? "";
      expect(
        new Set([
          dirname(colonOut).toLowerCase(),
          dirname(underscoreOut).toLowerCase(),
          dirname(lowerOut).toLowerCase(),
          dirname(dotOut).toLowerCase(),
          dirname(v2Out).toLowerCase(),
        ]).size,
      ).toBe(5);

      const colonDiskBytes: Uint8Array = new Uint8Array(
        await readFile(colonOut),
      );
      const underscoreDiskBytes: Uint8Array = new Uint8Array(
        await readFile(underscoreOut),
      );
      const lowerDiskBytes: Uint8Array = new Uint8Array(
        await readFile(lowerOut),
      );
      const dotDiskBytes: Uint8Array = new Uint8Array(await readFile(dotOut));
      const v2DiskBytes: Uint8Array = new Uint8Array(await readFile(v2Out));
      expect(colonDiskBytes).toEqual(oggColon);
      expect(underscoreDiskBytes).toEqual(oggUnderscore);
      expect(lowerDiskBytes).toEqual(oggLower);
      expect(dotDiskBytes).toEqual(oggDot);
      expect(v2DiskBytes).toEqual(oggV2);

      const storedLegacyBlob = await fixture.blobStore.getVerifiedBlob(
        seededLegacy.value.blobId,
      );
      const storedColonBlob = await fixture.blobStore.getVerifiedBlob(
        syncedColon.value.blobId,
      );
      const storedUnderscoreBlob = await fixture.blobStore.getVerifiedBlob(
        syncedUnderscore.value.blobId,
      );
      const storedLowerBlob = await fixture.blobStore.getVerifiedBlob(
        syncedLower.value.blobId,
      );
      const storedDotBlob = await fixture.blobStore.getVerifiedBlob(
        syncedDot.value.blobId,
      );
      const storedV2Blob = await fixture.blobStore.getVerifiedBlob(
        syncedV2.value.blobId,
      );
      expect(storedLegacyBlob).toEqual(ok(oggLegacy));
      expect(storedColonBlob).toEqual(ok(oggColon));
      expect(storedUnderscoreBlob).toEqual(ok(oggUnderscore));
      expect(storedLowerBlob).toEqual(ok(oggLower));
      expect(storedDotBlob).toEqual(ok(oggDot));
      expect(storedV2Blob).toEqual(ok(oggV2));

      const dedupColon = await bridge.syncRecording(deviceColon, 7);
      expect(dedupColon.ok).toBe(true);
      if (dedupColon.ok) {
        expect(dedupColon.value.deduplicated).toBe(true);
        expect(dedupColon.value.blobId).toBe(syncedColon.value.blobId);
        expect(dedupColon.value.verifiedBackupPath).toBe(colonOut);
      }
      expect(fake.calls).toHaveLength(5);
    } finally {
      fixture.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("parseScanOutput and validatePlaudDeviceId satisfy exact structural equality [control:plaud-ble-sync]", () => {
    expect(
      parseScanOutput(
        "id=plaud-note-01 model=PLAUD Note portVersion=2 serial=SECRET-SN-999\nperipherals=1\n",
      ),
    ).toEqual({
      ok: true,
      value: {
        peripheralsCount: 1,
        devices: [
          {
            id: "plaud-note-01",
            model: "PLAUD Note",
            portVersion: 2,
          },
        ],
      },
    });
    expect(validatePlaudDeviceId("  plaud-note-01  ")).toEqual({
      ok: true,
      value: "plaud-note-01",
    });
    expect(validatePlaudDeviceId("../bad-id")).toEqual({
      ok: false,
      error: {
        kind: "invalid-input",
        message:
          "Plaud device ID must start with an alphanumeric character and contain only safe ID characters",
      },
    });
  });
});
