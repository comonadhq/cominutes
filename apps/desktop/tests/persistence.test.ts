import { describe, expect, jest, test } from "bun:test";
import { EventEmitter } from "node:events";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve, win32 } from "node:path";
import {
  DEFAULT_RECORDING_POLICY,
  createBlobStore,
  createSqliteQueueCoordinator,
  createVaultRepository,
  err,
  exportVault,
  ok,
  restoreVault,
  type SqlError,
  type SqlExecutor,
} from "@cominutes/core";
import {
  bootDesktopApp,
  type DesktopAppLike,
  type DesktopWindowLike,
  type MiniRecorderWindowLike,
} from "../src/boot";
import { buildSyntheticOggOpus } from "../src/capture/ogg";
import {
  createSyntheticTestCaptureRunner,
  type CaptureTelemetryEvent,
} from "../src/capture/index";
import type { SafeStorageAdapter } from "../src/credentials/index";
import {
  createDesktopMetadataStore,
  createNodeSqliteAdapter,
} from "../src/db/index";
import {
  IPC_CHANNELS,
  registerDesktopIpcHandlers,
  type IpcMainLike,
} from "../src/ipc";
import {
  MEDIA_PROTOCOL_SCHEME,
  buildMediaBlobUrl,
} from "../src/media-protocol";
import type { PlaudProcessRunner } from "../src/plaud/index";
import {
  createDesktopServices,
  resolvePinnedPlaudCliPath,
} from "../src/runtime-services";
import { canonicalScopePath } from "../src/scope-path";
import {
  createDesktopBlobFsAdapter,
  createNodeSha256Adapter,
} from "../src/storage";
import { MINI_RECORDER_SHORTCUT } from "../src/tray";

const fakeSafeStorage: SafeStorageAdapter = {
  isEncryptionAvailable: () => true,
  encryptString: (t) => Buffer.from(t, "utf8"),
  decryptString: (b) => b.toString("utf8"),
};

describe("Durable node:sqlite desktop vault, summaries, transcription queue and renderer shell [control:desktop-sqlite-storage-contract]", () => {
  test("node:sqlite adapter expires transaction-scoped executors after transaction completion", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-nodesql-tx-"));
    const sql = createNodeSqliteAdapter(join(workDir, "test.sqlite"));
    try {
      let leakedTx: SqlExecutor | undefined;
      const txRes = await sql.transaction(async (tx) => {
        leakedTx = tx;
        const created = await tx.exec(
          "CREATE TABLE items (id INTEGER PRIMARY KEY);",
        );
        if (!created.ok) return created;
        return ok(42);
      });
      expect(txRes).toEqual(ok(42));
      expect(leakedTx).toBeDefined();
      if (leakedTx !== undefined) {
        const afterCommit = await leakedTx.all("SELECT id FROM items");
        expect(afterCommit.ok).toBe(false);
        if (!afterCommit.ok) {
          expect(afterCommit.error.message).toContain("expired");
        }
      }
    } finally {
      sql.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("recordings, FTS5 transcripts, Plaud summaries and queued transcriptions survive full restart", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-restart-vault-"));
    const userDataDir = join(workDir, "user-data");
    const exportDir = join(workDir, "plaud-export");

    try {
      const meetingDir = join(
        exportDir,
        "Recordings",
        "2027-01-06 Restart Proof",
        "2027-01-06 Restart Proof",
      );
      await mkdir(meetingDir, { recursive: true });
      const oggBytes = buildSyntheticOggOpus({
        trackRole: "plaud_mixed",
        channelCount: 1,
        frameCount: 50,
      });
      await writeFile(join(meetingDir, "audio.ogg"), oggBytes);
      await writeFile(
        join(meetingDir, "transcript.txt"),
        "00:00:00 Speaker 1\nDurable SQLite persistence across Electron restarts.",
      );
      await writeFile(
        join(meetingDir, "summary.txt"),
        "Key decision: persist vault rows with node:sqlite.",
      );

      const standaloneOgg = join(workDir, "standalone.ogg");
      await writeFile(standaloneOgg, oggBytes);

      const session1 = await createDesktopServices({
        userDataDir,
        safeStorage: fakeSafeStorage,
        disableFfmpeg: true,
        nowMs: () => 50_000,
      });

      const importedExport = await session1.plaud.importPlaudExport({
        sourcePath: exportDir,
      });
      expect(importedExport.ok).toBe(true);
      if (!importedExport.ok) return;
      const exportedRecordingId = importedExport.value.meetings[0]?.recordingId;
      expect(exportedRecordingId).toBeDefined();

      const importedAudioOnly = await session1.plaud.importPlaudOggFile(
        standaloneOgg,
        {
          recordingId: "plaud:queue:restart-1",
          title: "Queued Audio Memo",
        },
      );
      expect(importedAudioOnly.ok).toBe(true);

      await session1.close();

      const session2 = await createDesktopServices({
        userDataDir,
        safeStorage: fakeSafeStorage,
        disableFfmpeg: true,
        nowMs: () => 60_000,
      });
      try {
        if (exportedRecordingId !== undefined) {
          const rec = await session2.vault.getRecording(exportedRecordingId);
          expect(rec.ok).toBe(true);
          if (rec.ok) {
            expect(rec.value.title).toBe("2027-01-06 Restart Proof");
            expect(rec.value.tracks).toHaveLength(1);
          }

          const summaries =
            await session2.metadata.listSummaries(exportedRecordingId);
          expect(summaries.ok).toBe(true);
          if (summaries.ok) {
            expect(summaries.value).toHaveLength(1);
            expect(summaries.value[0]?.content).toContain("node:sqlite");
          }
        }

        const hits = await session2.vault.searchTranscripts({
          text: "Durable SQLite restarts",
          limit: 5,
        });
        expect(hits.ok).toBe(true);
        if (hits.ok) {
          expect(hits.value).toHaveLength(1);
          expect(hits.value[0]?.recordingId).toBe(exportedRecordingId);
        }

        const queued = await session2.metadata.listQueuedTranscriptions();
        expect(queued.ok).toBe(true);
        if (queued.ok) {
          expect(queued.value).toEqual([
            {
              recordingId: "plaud:queue:restart-1",
              status: "queued",
              enqueuedAtMs: 50_000,
            },
          ]);
        }
      } finally {
        await session2.close();
      }
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("propagates SQLite BEFORE INSERT queue and summary failures and retries cleanly once triggers drop", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-trigger-fail-"));
    const userDataDir = join(workDir, "user-data");
    const exportDir = join(workDir, "export");

    try {
      const oggBytes = buildSyntheticOggOpus({
        trackRole: "plaud_mixed",
        channelCount: 1,
        frameCount: 50,
      });

      const meetingDir = join(
        exportDir,
        "Recordings",
        "2027-01-07 Trigger Test",
      );
      await mkdir(meetingDir, { recursive: true });
      await writeFile(join(meetingDir, "audio.ogg"), oggBytes);
      await writeFile(
        join(meetingDir, "summary.txt"),
        "Summary blocked by SQLite trigger on first pass.",
      );

      const pullRunner: PlaudProcessRunner = {
        async exec(req) {
          if (req.args[0] === "pull") {
            const outIdx = req.args.indexOf("--out");
            const outPath = outIdx >= 0 ? req.args[outIdx + 1] : "";
            if (outPath !== undefined && outPath.length > 0) {
              await writeFile(outPath, oggBytes);
            }
            return ok({ exitCode: 0, stdout: "pulled\n", stderr: "" });
          }
          return ok({ exitCode: 1, stdout: "", stderr: "unexpected" });
        },
      };

      const services = await createDesktopServices({
        userDataDir,
        safeStorage: fakeSafeStorage,
        plaudRunner: pullRunner,
        disableFfmpeg: true,
        nowMs: () => 70_000,
      });

      try {
        const queueTrigger = await services.sql.exec(`
          CREATE TRIGGER fail_queue_insert
          BEFORE INSERT ON desktop_transcription_queue
          BEGIN
            SELECT RAISE(ABORT, 'simulated queue disk failure');
          END;
        `);
        expect(queueTrigger.ok).toBe(true);

        const failedSync = await services.plaud.syncRecording(
          "plaud-trig-1",
          901,
        );
        expect(failedSync.ok).toBe(false);
        if (!failedSync.ok) {
          expect(failedSync.error.kind).toBe("storage-error");
        }
        const queueAfterFail =
          await services.metadata.listQueuedTranscriptions();
        expect(queueAfterFail).toEqual(ok([]));

        const dropQueueTrigger = await services.sql.exec(
          "DROP TRIGGER fail_queue_insert;",
        );
        expect(dropQueueTrigger.ok).toBe(true);

        const retrySync = await services.plaud.syncRecording(
          "plaud-trig-1",
          901,
        );
        expect(retrySync.ok).toBe(true);
        const queueAfterRetry =
          await services.metadata.listQueuedTranscriptions();
        expect(queueAfterRetry.ok).toBe(true);
        if (queueAfterRetry.ok) {
          expect(queueAfterRetry.value.map((q) => q.recordingId)).toEqual([
            "plaud:plaud-trig-1:901",
          ]);
        }

        const summaryTrigger = await services.sql.exec(`
          CREATE TRIGGER fail_summary_insert
          BEFORE INSERT ON desktop_plaud_summaries
          BEGIN
            SELECT RAISE(ABORT, 'simulated summary write failure');
          END;
        `);
        expect(summaryTrigger.ok).toBe(true);

        const failedExport = await services.plaud.importPlaudExport({
          sourcePath: exportDir,
        });
        expect(failedExport.ok).toBe(true);
        if (!failedExport.ok) return;
        expect(failedExport.value.errors).toHaveLength(1);
        expect(failedExport.value.summariesImported).toBe(0);
        expect(failedExport.value.imported).toBe(0);

        const dropSummaryTrigger = await services.sql.exec(
          "DROP TRIGGER fail_summary_insert;",
        );
        expect(dropSummaryTrigger.ok).toBe(true);

        const retryExport = await services.plaud.importPlaudExport({
          sourcePath: exportDir,
        });
        expect(retryExport.ok).toBe(true);
        if (!retryExport.ok) return;
        expect(retryExport.value.errors).toEqual([]);
        expect(retryExport.value.imported).toBe(1);
        expect(retryExport.value.summariesImported).toBe(1);

        const persistedSummaries = await services.metadata.listSummaries();
        expect(persistedSummaries.ok).toBe(true);
        if (persistedSummaries.ok) {
          expect(persistedSummaries.value).toHaveLength(1);
          expect(persistedSummaries.value[0]?.content).toContain(
            "SQLite trigger",
          );
        }
      } finally {
        await services.close();
      }
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("refuses bare PATH plaud-cli lookup in production when neither configured nor staged", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-plaud-unpinned-"));
    const prevEnv = process.env.COMINUTES_PLAUD_CLI_PATH;
    const prevPath = process.env.PATH;
    const prevCwd = process.cwd();
    delete process.env.COMINUTES_PLAUD_CLI_PATH;

    try {
      const services = await createDesktopServices({
        userDataDir: join(workDir, "user-data"),
        resourcesPath: join(workDir, "empty-resources"),
        safeStorage: fakeSafeStorage,
        disableFfmpeg: true,
      });
      try {
        const scanRes = await services.plaud.scanDevices();
        expect(scanRes.ok).toBe(false);
        if (!scanRes.ok) {
          expect(scanRes.error.kind).toBe("plaud-cli-not-configured");
        }
      } finally {
        await services.close();
      }

      const cwdDir = join(workDir, "cwd");
      const pathDir = join(workDir, "bin");
      await mkdir(cwdDir, { recursive: true });
      await mkdir(pathDir, { recursive: true });
      const cwdCli = join(cwdDir, "plaud-cli");
      const pathCli = join(pathDir, "plaud-cli");
      await writeFile(
        cwdCli,
        "#!/bin/sh\necho id=cwd-hijack model=X portVersion=1\n",
      );
      await writeFile(
        pathCli,
        "#!/bin/sh\necho id=path-hijack model=X portVersion=1\n",
      );
      await chmod(cwdCli, 0o700);
      await chmod(pathCli, 0o700);

      process.chdir(cwdDir);
      process.env.PATH = `${pathDir}:${prevPath ?? ""}`;
      process.env.COMINUTES_PLAUD_CLI_PATH = "plaud-cli";

      expect(resolvePinnedPlaudCliPath()).toBeUndefined();
      expect(resolvePinnedPlaudCliPath({ explicitPath: "./plaud-cli" })).toBe(
        resolve(process.cwd(), "plaud-cli"),
      );

      const servicesBareEnv = await createDesktopServices({
        userDataDir: join(workDir, "user-data-bare"),
        resourcesPath: join(workDir, "empty-resources"),
        safeStorage: fakeSafeStorage,
        disableFfmpeg: true,
      });
      try {
        const bareScan = await servicesBareEnv.plaud.scanDevices();
        expect(bareScan.ok).toBe(false);
        if (!bareScan.ok) {
          expect(bareScan.error.kind).toBe("plaud-cli-not-configured");
        }
      } finally {
        await servicesBareEnv.close();
      }
    } finally {
      process.chdir(prevCwd);
      if (prevPath !== undefined) {
        process.env.PATH = prevPath;
      } else {
        delete process.env.PATH;
      }
      if (prevEnv !== undefined) {
        process.env.COMINUTES_PLAUD_CLI_PATH = prevEnv;
      } else {
        delete process.env.COMINUTES_PLAUD_CLI_PATH;
      }
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("renderer shell ships strict CSP HTML and loads without inline scripts", async () => {
    const html = await readFile(
      join(import.meta.dir, "..", "src", "renderer", "index.html"),
      "utf8",
    );
    expect(html).toContain("Content-Security-Policy");
    expect(html).toContain("script-src 'self'");
    expect(html).toContain('<script type="module" src="./main.tsx"></script>');
  });

  test("node:sqlite adapter keeps PRAGMA busy_timeout=5000, FIFO serialization, wait-for cycle rejection, rollback tx expiry, and live canonical lockScopeKey", async () => {
    const workDir = await mkdtemp(
      join(tmpdir(), "cominutes-nodesql-contract-"),
    );
    const realTargetDir = join(workDir, "real-vault");
    const linkDir = join(workDir, "vault-link");
    const dbLinkPath = join(linkDir, "vault.sqlite");
    const memSql = createNodeSqliteAdapter(":memory:");
    let fileSql: ReturnType<typeof createNodeSqliteAdapter> | undefined;

    try {
      expect(memSql.lockScopeKey).toBeUndefined();

      await mkdir(realTargetDir, { recursive: true });
      await symlink(realTargetDir, linkDir);
      fileSql = createNodeSqliteAdapter(dbLinkPath);
      const canonicalDir = await realpath(realTargetDir);
      expect(fileSql.lockScopeKey).toBe(join(canonicalDir, "vault.sqlite"));

      const timeoutRow = await fileSql.get("PRAGMA busy_timeout;");
      expect(timeoutRow.ok).toBe(true);
      if (timeoutRow.ok && timeoutRow.value !== undefined) {
        const value =
          timeoutRow.value["timeout"] ?? timeoutRow.value["busy_timeout"];
        expect(value).toBe(5000);
      }

      const initRes = await fileSql.exec(
        "CREATE TABLE fifo_log (seq INTEGER PRIMARY KEY AUTOINCREMENT, label TEXT NOT NULL);",
      );
      expect(initRes.ok).toBe(true);

      let leakedRollbackTx: SqlExecutor | undefined;
      const rollbackRes = await fileSql.transaction<void, string | SqlError>(
        async (tx) => {
          leakedRollbackTx = tx;
          const ins = await tx.run("INSERT INTO fifo_log (label) VALUES (?)", [
            "rolled-back",
          ]);
          if (!ins.ok) return ins;
          const cycleRes = await fileSql?.get(
            "SELECT COUNT(*) AS n FROM fifo_log",
          );
          expect(cycleRes?.ok).toBe(false);
          return err("abort-tx");
        },
      );
      expect(rollbackRes).toEqual(err("abort-tx"));
      expect(leakedRollbackTx).toBeDefined();
      if (leakedRollbackTx !== undefined) {
        const afterRollback = await leakedRollbackTx.all(
          "SELECT label FROM fifo_log",
        );
        expect(afterRollback.ok).toBe(false);
        if (!afterRollback.ok) {
          expect(afterRollback.error.message).toContain("expired");
        }
      }

      const order: string[] = [];
      const activeFileSql = fileSql;
      const txHold = activeFileSql.transaction(async (tx) => {
        order.push("tx-start");
        await tx.run("INSERT INTO fifo_log (label) VALUES (?)", ["first"]);
        await Bun.sleep(15);
        order.push("tx-end");
        return ok(undefined);
      });
      const queuedRead = activeFileSql
        .all("SELECT label FROM fifo_log ORDER BY seq ASC")
        .then((res) => {
          order.push("read-done");
          return res;
        });

      const [txOutcome, readOutcome] = await Promise.all([txHold, queuedRead]);
      expect(txOutcome.ok).toBe(true);
      expect(readOutcome.ok).toBe(true);
      expect(order).toEqual(["tx-start", "tx-end", "read-done"]);
      if (readOutcome.ok) {
        expect(readOutcome.value).toEqual([{ label: "first" }]);
      }
    } finally {
      memSql.close();
      fileSql?.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("node:sqlite and desktop BlobFsAdapter integrate cleanly with VaultRepository, deleteRecording + vault_local_identity, SqliteQueueCoordinator, and export/restore", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-stack-integ-"));
    const srcDir = join(workDir, "src-vault");
    const dstDir = join(workDir, "dst-vault");
    const hash = createNodeSha256Adapter();
    let seq = 0;

    const srcSql = createNodeSqliteAdapter(join(srcDir, "vault.sqlite"));
    const srcFs = createDesktopBlobFsAdapter(srcDir);
    const srcBlobStore = createBlobStore({
      fs: srcFs,
      hash,
      nextTempName: () => `src-tmp-${++seq}`,
    });
    const srcVault = createVaultRepository(srcSql, { hash });
    const srcMeta = createDesktopMetadataStore(srcSql);
    const srcQueue = createSqliteQueueCoordinator(srcSql);

    const dstSql = createNodeSqliteAdapter(join(dstDir, "vault.sqlite"));
    const dstFs = createDesktopBlobFsAdapter(dstDir);
    const dstBlobStore = createBlobStore({
      fs: dstFs,
      hash,
      nextTempName: () => `dst-tmp-${++seq}`,
    });
    const dstVault = createVaultRepository(dstSql, { hash });

    try {
      expect((await srcVault.initialize()).ok).toBe(true);
      expect((await srcMeta.initialize()).ok).toBe(true);
      expect((await srcQueue.initialize(1)).ok).toBe(true);
      expect((await dstVault.initialize()).ok).toBe(true);

      const actor1 = await srcVault.getOrCreateLocalActorId();
      const actor2 = await srcVault.getOrCreateLocalActorId();
      expect(actor1.ok).toBe(true);
      expect(actor2).toEqual(actor1);

      const oggBytes = buildSyntheticOggOpus({
        trackRole: "plaud_mixed",
        channelCount: 1,
        frameCount: 50,
      });
      const storedBlob = await srcBlobStore.putBlob({ chunks: [oggBytes] });
      expect(storedBlob.ok).toBe(true);
      if (!storedBlob.ok) return;
      expect((await srcVault.recordBlob(storedBlob.value, 10_000)).ok).toBe(
        true,
      );

      const createdKeep = await srcVault.createRecording({
        recordingId: "rec-keep-1",
        title: "Keep Across Restore",
        source: "desktop_macos",
        policy: DEFAULT_RECORDING_POLICY,
        durationMs: 1_000,
        createdAtMs: 10_000,
      });
      expect(createdKeep.ok).toBe(true);
      expect(
        (
          await srcVault.attachTrack({
            recordingId: "rec-keep-1",
            trackRole: "local_mic",
            blobId: storedBlob.value.blobId,
          })
        ).ok,
      ).toBe(true);

      const createdDelete = await srcVault.createRecording({
        recordingId: "rec-delete-1",
        title: "Delete With Cascade",
        source: "plaud_note",
        policy: DEFAULT_RECORDING_POLICY,
        durationMs: 1_000,
        createdAtMs: 11_000,
      });
      expect(createdDelete.ok).toBe(true);
      expect(
        (
          await srcMeta.upsertSummary(
            {
              recordingId: "rec-delete-1",
              category: "Recordings",
              meetingFolder: "2027-01-02 Delete",
              title: "Delete With Cascade",
              fileName: "summary.txt",
              format: "text",
              content: "Temporary summary to cascade on delete.",
            },
            11_500,
          )
        ).ok,
      ).toBe(true);
      expect(
        (await srcMeta.enqueueTranscription("rec-delete-1", 11_600)).ok,
      ).toBe(true);
      const enqueuedJob = await srcQueue.enqueue(
        {
          jobId: "job-del-1",
          recordingId: "rec-delete-1",
          stage: "Transcribe",
          policy: DEFAULT_RECORDING_POLICY,
          routing: { kind: "AnyEligible" },
          enqueuedAtMs: 11_700,
        },
        {
          stage: "Transcribe",
          recordingId: "rec-delete-1",
          tracks: [
            {
              trackRole: "plaud_mixed",
              audioPath: storedBlob.value.relativePath,
            },
          ],
        },
      );
      expect(enqueuedJob.ok).toBe(true);

      const deleted = await srcVault.deleteRecording("rec-delete-1", {
        deletedAtMs: 12_000,
      });
      expect(deleted.ok).toBe(true);
      const gone = await srcVault.getRecording("rec-delete-1");
      expect(gone.ok).toBe(false);
      expect(await srcMeta.listSummaries("rec-delete-1")).toEqual(ok([]));
      expect(await srcMeta.hasQueuedTranscription("rec-delete-1")).toEqual(
        ok(false),
      );

      const queueState = await srcQueue.getState();
      expect(queueState.ok).toBe(true);
      if (queueState.ok) {
        expect(queueState.value.jobs["job-del-1"]).toBeUndefined();
      }
      const revokedRow = await srcSql.get(
        "SELECT deleted, policy_version FROM queue_recording_policies WHERE recording_id = ?",
        ["rec-delete-1"],
      );
      expect(revokedRow).toEqual(ok({ deleted: 1, policy_version: 2 }));

      const syncOps = await srcVault.listSyncOps();
      expect(syncOps.ok).toBe(true);
      if (syncOps.ok && actor1.ok) {
        expect(
          syncOps.value.some(
            (op) =>
              op.kind === "DeleteRecording" &&
              op.recordingId === "rec-delete-1" &&
              op.hlc.deviceId === actor1.value,
          ),
        ).toBe(true);
      }

      const exported = await exportVault({
        blobStore: srcBlobStore,
        repository: srcVault,
        hash,
        exportedAtMs: 13_000,
      });
      expect(exported.ok).toBe(true);
      if (!exported.ok) return;

      const restored = await restoreVault(exported.value, {
        blobStore: dstBlobStore,
        repository: dstVault,
        hash,
        restoredAtMs: 14_000,
      });
      expect(restored.ok).toBe(true);
      if (restored.ok) {
        expect(restored.value.recordingCount).toBe(1);
        expect(restored.value.blobCount).toBe(1);
      }
      const restoredRec = await dstVault.getRecording("rec-keep-1");
      expect(restoredRec.ok).toBe(true);
      if (restoredRec.ok) {
        expect(restoredRec.value.title).toBe("Keep Across Restore");
      }
    } finally {
      srcSql.close();
      dstSql.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("DesktopMetadataStore.updateRecordingDurationMs replaces zero or stale nonzero durations with positive values, never clobbers positive with zero, and rejects invalid inputs", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-meta-duration-"));
    const sql = createNodeSqliteAdapter(join(workDir, "vault.sqlite"));
    const hash = createNodeSha256Adapter();
    const vault = createVaultRepository(sql, { hash });
    const meta = createDesktopMetadataStore(sql);

    try {
      expect((await vault.initialize()).ok).toBe(true);
      expect((await meta.initialize()).ok).toBe(true);

      expect(
        (
          await vault.createRecording({
            recordingId: "rec-dur-0",
            title: "Zero Initial",
            source: "plaud_note",
            policy: DEFAULT_RECORDING_POLICY,
            durationMs: 0,
            createdAtMs: 1_000,
          })
        ).ok,
      ).toBe(true);
      expect(
        (
          await vault.createRecording({
            recordingId: "rec-dur-under",
            title: "Underestimated Initial",
            source: "plaud_note",
            policy: DEFAULT_RECORDING_POLICY,
            durationMs: 1_000,
            createdAtMs: 1_000,
          })
        ).ok,
      ).toBe(true);
      expect(
        (
          await vault.createRecording({
            recordingId: "rec-dur-over",
            title: "Overestimated Initial",
            source: "plaud_note",
            policy: DEFAULT_RECORDING_POLICY,
            durationMs: 15_000,
            createdAtMs: 1_000,
          })
        ).ok,
      ).toBe(true);

      expect(
        (await meta.updateRecordingDurationMs("rec-dur-0", 10_000)).ok,
      ).toBe(true);
      expect(
        (await meta.updateRecordingDurationMs("rec-dur-under", 10_000.4)).ok,
      ).toBe(true);
      expect(
        (await meta.updateRecordingDurationMs("rec-dur-over", 9_999.6)).ok,
      ).toBe(true);

      for (const id of ["rec-dur-0", "rec-dur-under", "rec-dur-over"]) {
        const rec = await vault.getRecording(id);
        expect(rec.ok).toBe(true);
        if (rec.ok) {
          expect(rec.value.durationMs).toBe(10_000);
        }
      }

      expect((await meta.updateRecordingDurationMs("rec-dur-0", 0)).ok).toBe(
        true,
      );
      expect((await meta.updateRecordingDurationMs("rec-dur-0", 0.4)).ok).toBe(
        true,
      );
      const afterZero = await vault.getRecording("rec-dur-0");
      expect(afterZero.ok).toBe(true);
      if (afterZero.ok) {
        expect(afterZero.value.durationMs).toBe(10_000);
      }

      for (const invalid of [
        -1,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Number.NEGATIVE_INFINITY,
      ]) {
        const rejected = await meta.updateRecordingDurationMs(
          "rec-dur-0",
          invalid,
        );
        expect(rejected.ok).toBe(false);
        if (!rejected.ok) {
          expect(rejected.error.kind).toBe("sql-error");
        }
      }

      expect(
        (
          await vault.createRecording({
            recordingId: "rec-dur-est-empty",
            title: "Transcript Estimate Eligible",
            source: "plaud_note",
            policy: DEFAULT_RECORDING_POLICY,
            durationMs: 0,
            createdAtMs: 1_000,
          })
        ).ok,
      ).toBe(true);
      expect(
        (
          await meta.updateRecordingDurationMs(
            "rec-dur-est-empty",
            31_000,
            "transcript-estimate",
          )
        ).ok,
      ).toBe(true);
      const estUpdated = await vault.getRecording("rec-dur-est-empty");
      expect(estUpdated.ok).toBe(true);
      if (estUpdated.ok) {
        expect(estUpdated.value.durationMs).toBe(31_000);
      }

      expect(
        (
          await meta.updateRecordingDurationMs(
            "rec-dur-est-empty",
            45_000,
            "transcript-estimate",
          )
        ).ok,
      ).toBe(true);
      const estNoOverwriteNonzero =
        await vault.getRecording("rec-dur-est-empty");
      expect(estNoOverwriteNonzero.ok).toBe(true);
      if (estNoOverwriteNonzero.ok) {
        expect(estNoOverwriteNonzero.value.durationMs).toBe(31_000);
      }

      expect(
        (
          await meta.updateRecordingDurationMs(
            "rec-dur-est-empty",
            10_000,
            "verified-audio",
          )
        ).ok,
      ).toBe(true);
      const audioReplacedEst = await vault.getRecording("rec-dur-est-empty");
      expect(audioReplacedEst.ok).toBe(true);
      if (audioReplacedEst.ok) {
        expect(audioReplacedEst.value.durationMs).toBe(10_000);
      }

      const blobStore = createBlobStore({
        fs: createDesktopBlobFsAdapter(workDir),
        hash,
        nextTempName: () => "tmp-track-guard",
      });
      const oggBytes = buildSyntheticOggOpus({
        trackRole: "plaud_mixed",
        channelCount: 1,
        frameCount: 500,
      });
      const storedBlob = await blobStore.putBlob({ chunks: [oggBytes] });
      expect(storedBlob.ok).toBe(true);
      if (!storedBlob.ok) return;
      expect((await vault.recordBlob(storedBlob.value, 1_000)).ok).toBe(true);

      expect(
        (
          await vault.createRecording({
            recordingId: "rec-dur-zero-with-track",
            title: "Zero Duration With Track Attached",
            source: "plaud_note",
            policy: DEFAULT_RECORDING_POLICY,
            durationMs: 0,
            createdAtMs: 1_000,
          })
        ).ok,
      ).toBe(true);
      expect(
        (
          await vault.attachTrack({
            recordingId: "rec-dur-zero-with-track",
            trackRole: "plaud_mixed",
            blobId: storedBlob.value.blobId,
          })
        ).ok,
      ).toBe(true);

      expect(
        (
          await meta.updateRecordingDurationMs(
            "rec-dur-zero-with-track",
            31_000,
            "transcript-estimate",
          )
        ).ok,
      ).toBe(true);
      const trackGuardRec = await vault.getRecording("rec-dur-zero-with-track");
      expect(trackGuardRec.ok).toBe(true);
      if (trackGuardRec.ok) {
        expect(trackGuardRec.value.durationMs).toBe(0);
      }

      expect(
        (
          await meta.updateRecordingDurationMs(
            "rec-dur-zero-with-track",
            10_000,
            "verified-audio",
          )
        ).ok,
      ).toBe(true);
      const trackAudioRec = await vault.getRecording("rec-dur-zero-with-track");
      expect(trackAudioRec.ok).toBe(true);
      if (trackAudioRec.ok) {
        expect(trackAudioRec.value.durationMs).toBe(10_000);
      }
    } finally {
      sql.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("desktop BlobFsAdapter promoteExclusive cleans up orphaned links on fsync failure and hasAnyFiles fails closed", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-blobfs-contract-"));
    const realRoot = join(workDir, "real-root");
    const linkRoot = join(workDir, "link-root");
    try {
      await mkdir(realRoot, { recursive: true });
      await symlink(realRoot, linkRoot);
      const canonicalRoot = await realpath(realRoot);

      let failNextSync = true;
      const fsAdapter = createDesktopBlobFsAdapter(linkRoot, {
        async syncDir() {
          if (failNextSync) {
            failNextSync = false;
            const errSync = Object.assign(new Error("simulated EIO on fsync"), {
              code: "EIO",
            });
            throw errSync;
          }
        },
      });

      expect(fsAdapter.lockScopeKey).toBe(canonicalRoot);
      expect(await fsAdapter.hasAnyFiles("blobs/sha256")).toEqual(ok(false));

      const tempRes = await fsAdapter.writeTemp("p1", [
        new Uint8Array([1, 2, 3, 4]),
      ]);
      expect(tempRes.ok).toBe(true);
      if (!tempRes.ok) return;

      const destRel = "blobs/sha256/ab/abcdef";
      const firstPromote = await fsAdapter.promoteExclusive(
        tempRes.value,
        destRel,
      );
      expect(firstPromote.ok).toBe(false);
      if (!firstPromote.ok) {
        expect(firstPromote.error.kind).toBe("io-error");
      }
      expect(await fsAdapter.exists(destRel)).toEqual(ok(false));

      const retryPromote = await fsAdapter.promoteExclusive(
        tempRes.value,
        destRel,
      );
      expect(retryPromote).toEqual(ok(undefined));
      expect(await fsAdapter.exists(destRel)).toEqual(ok(true));
      expect(await fsAdapter.hasAnyFiles("blobs/sha256")).toEqual(ok(true));

      const tempRes2 = await fsAdapter.writeTemp("p2", [
        new Uint8Array([5, 6, 7, 8]),
      ]);
      expect(tempRes2.ok).toBe(true);
      if (!tempRes2.ok) return;
      const dupPromote = await fsAdapter.promoteExclusive(
        tempRes2.value,
        destRel,
      );
      expect(dupPromote).toEqual(
        err({ kind: "already-exists", path: destRel }),
      );

      const filePrefix = "not-a-dir";
      await writeFile(join(realRoot, filePrefix), "plain-file");
      const notDirCheck = await fsAdapter.hasAnyFiles(filePrefix);
      expect(notDirCheck.ok).toBe(false);
      if (!notDirCheck.ok) {
        expect(notDirCheck.error.kind).toBe("io-error");
      }
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("desktop BlobFsAdapter aligns lockScopeKey with lexical resolve(rootDir) across alias/../vault and serializes exclusive restores", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-blobfs-alias-"));
    const nestedTarget = join(workDir, "nested", "other");
    const aliasPath = join(workDir, "alias");
    const directVaultDir = join(workDir, "vault");
    const aliasParentVaultDir = `${aliasPath}/../vault`;
    const srcDir = join(workDir, "src-vault");
    const hash = createNodeSha256Adapter();
    let seq = 0;

    await mkdir(nestedTarget, { recursive: true });
    await mkdir(directVaultDir, { recursive: true });
    await symlink(nestedTarget, aliasPath);

    const directFs = createDesktopBlobFsAdapter(directVaultDir);
    const aliasFs = createDesktopBlobFsAdapter(aliasParentVaultDir);
    const srcSql = createNodeSqliteAdapter(join(srcDir, "vault.sqlite"));
    const dstSqlA = createNodeSqliteAdapter(
      join(directVaultDir, "vault.sqlite"),
    );
    const dstSqlB = createNodeSqliteAdapter(
      join(directVaultDir, "vault.sqlite"),
    );

    try {
      expect(aliasFs.lockScopeKey).toBe(directFs.lockScopeKey);

      const srcBlobStore = createBlobStore({
        fs: createDesktopBlobFsAdapter(srcDir),
        hash,
        nextTempName: () => `src-${++seq}`,
      });
      const srcVault = createVaultRepository(srcSql, { hash });
      expect((await srcVault.initialize()).ok).toBe(true);
      const ogg = buildSyntheticOggOpus({
        trackRole: "plaud_mixed",
        channelCount: 1,
        frameCount: 50,
      });
      const putRes = await srcBlobStore.putBlob({ chunks: [ogg] });
      expect(putRes.ok).toBe(true);
      if (!putRes.ok) return;
      expect((await srcVault.recordBlob(putRes.value, 1_000)).ok).toBe(true);
      const archiveRes = await exportVault({
        blobStore: srcBlobStore,
        repository: srcVault,
        hash,
        exportedAtMs: 2_000,
      });
      expect(archiveRes.ok).toBe(true);
      if (!archiveRes.ok) return;

      const dstVaultA = createVaultRepository(dstSqlA, { hash });
      const dstVaultB = createVaultRepository(dstSqlB, { hash });
      expect((await dstVaultA.initialize()).ok).toBe(true);
      expect((await dstVaultB.initialize()).ok).toBe(true);

      const dstStoreA = createBlobStore({
        fs: directFs,
        hash,
        nextTempName: () => `dst-a-${++seq}`,
      });
      const dstStoreB = createBlobStore({
        fs: aliasFs,
        hash,
        nextTempName: () => `dst-b-${++seq}`,
      });
      expect(dstStoreB.lockScopeKey).toBe(dstStoreA.lockScopeKey);

      const [resA, resB] = await Promise.all([
        restoreVault(archiveRes.value, {
          blobStore: dstStoreA,
          repository: dstVaultA,
          hash,
          restoredAtMs: 3_000,
        }),
        restoreVault(archiveRes.value, {
          blobStore: dstStoreB,
          repository: dstVaultB,
          hash,
          restoredAtMs: 3_001,
        }),
      ]);

      const successes = [resA, resB].filter((r) => r.ok);
      const failures = [resA, resB].filter((r) => !r.ok);
      expect(successes).toHaveLength(1);
      expect(failures).toHaveLength(1);
      if (failures[0] !== undefined && !failures[0].ok) {
        expect(failures[0].error.kind).toBe("target-vault-not-empty");
      }
    } finally {
      srcSql.close();
      dstSqlA.close();
      dstSqlB.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("canonicalScopePath lowercases Windows UNC root prefixes after realpathNative and reads non-enumerable =D: env properties", () => {
    const uncDeps = {
      pathMod: win32,
      cwd: () => "C:\\Work",
      env: {},
      lstatSync: () => ({ isSymbolicLink: () => false }),
      readlinkSync: () => {
        throw new Error("ENOENT");
      },
      realpathNative: (p: string) => p,
    };
    expect(
      canonicalScopePath("\\\\FileServer\\VaultShare\\vault.sqlite", uncDeps),
    ).toBe("\\\\fileserver\\vaultshare\\vault.sqlite");
    expect(
      canonicalScopePath("\\\\FILESERVER\\VAULTSHARE\\vault.sqlite", uncDeps),
    ).toBe("\\\\fileserver\\vaultshare\\vault.sqlite");

    const hiddenEnv: Record<string, string | undefined> = {};
    Object.defineProperty(hiddenEnv, "=D:", {
      value: "D:\\Active",
      enumerable: false,
    });
    expect(
      canonicalScopePath("D:vault\\vault.sqlite", {
        pathMod: win32,
        cwd: () => "C:\\Work",
        env: hiddenEnv,
        lstatSync: () => {
          throw new Error("ENOENT");
        },
        readlinkSync: () => {
          throw new Error("ENOENT");
        },
        realpathNative: (p: string) => p,
      }),
    ).toBe("D:\\Active\\vault\\vault.sqlite");
  });

  test("node:sqlite detects reciprocal cross-adapter deadlocks across :memory: transactions without stalling", async () => {
    const adapterA = createNodeSqliteAdapter(":memory:");
    const adapterB = createNodeSqliteAdapter(":memory:");

    try {
      expect(
        (
          await adapterA.exec(
            "CREATE TABLE kv (k TEXT PRIMARY KEY, v INTEGER NOT NULL); INSERT INTO kv VALUES ('a', 1);",
          )
        ).ok,
      ).toBe(true);
      expect(
        (
          await adapterB.exec(
            "CREATE TABLE kv (k TEXT PRIMARY KEY, v INTEGER NOT NULL); INSERT INTO kv VALUES ('b', 2);",
          )
        ).ok,
      ).toBe(true);

      let markBothInTx: () => void = () => {};
      const bothInTx = new Promise<void>((resolveGate) => {
        markBothInTx = resolveGate;
      });
      let entered = 0;
      const enterTxBarrier = async (): Promise<void> => {
        entered += 1;
        if (entered === 2) {
          markBothInTx();
        }
        await bothInTx;
      };

      let aSawB: Awaited<ReturnType<typeof adapterB.get>> | undefined;
      let bSawA: Awaited<ReturnType<typeof adapterA.get>> | undefined;

      const txA = adapterA.transaction<string, SqlError>(async (tx) => {
        await tx.run("UPDATE kv SET v = 10 WHERE k = 'a'");
        await enterTxBarrier();
        aSawB = await adapterB.get("SELECT v FROM kv WHERE k = 'b'");
        if (!aSawB.ok) return aSawB;
        return ok("a-committed");
      });

      const txB = adapterB.transaction<string, SqlError>(async (tx) => {
        await tx.run("UPDATE kv SET v = 20 WHERE k = 'b'");
        await enterTxBarrier();
        bSawA = await adapterA.get("SELECT v FROM kv WHERE k = 'a'");
        if (!bSawA.ok) return bSawA;
        return ok("b-committed");
      });

      const raced = await Promise.race([
        Promise.all([txA, txB]).then((results) => ({
          timedOut: false as const,
          results,
        })),
        Bun.sleep(250).then(() => ({ timedOut: true as const })),
      ]);

      expect(raced.timedOut).toBe(false);
      if (raced.timedOut) return;

      const [resA, resB] = raced.results;
      const committed = [resA, resB].filter((r) => r.ok);
      const failed = [resA, resB].filter((r) => !r.ok);
      expect(committed).toHaveLength(1);
      expect(failed).toHaveLength(1);
      if (failed[0] !== undefined && !failed[0].ok) {
        expect(failed[0].error.kind).toBe("sql-error");
        expect(failed[0].error.message).toContain("deadlock");
      }
      expect(aSawB !== undefined && bSawA !== undefined).toBe(true);
    } finally {
      adapterA.close();
      adapterB.close();
    }
  });

  test("node:sqlite expires outgoing wait edges when originating transaction commits so B can read A without false deadlock", async () => {
    const adapterA = createNodeSqliteAdapter(":memory:");
    const adapterB = createNodeSqliteAdapter(":memory:");

    try {
      expect(
        (
          await adapterA.exec(
            "CREATE TABLE kv (k TEXT PRIMARY KEY, v INTEGER NOT NULL); INSERT INTO kv VALUES ('a', 42);",
          )
        ).ok,
      ).toBe(true);
      expect(
        (
          await adapterB.exec(
            "CREATE TABLE kv (k TEXT PRIMARY KEY, v INTEGER NOT NULL); INSERT INTO kv VALUES ('b', 7);",
          )
        ).ok,
      ).toBe(true);

      let markBEntered: () => void = () => {};
      const bEntered = new Promise<void>((resolveGate) => {
        markBEntered = resolveGate;
      });
      let releaseB: () => void = () => {};
      const bCanReadA = new Promise<void>((resolveGate) => {
        releaseB = resolveGate;
      });

      const txB = adapterB.transaction<
        Awaited<ReturnType<typeof adapterA.get>>,
        SqlError
      >(async (tx) => {
        await tx.run("UPDATE kv SET v = 7 WHERE k = 'b'");
        markBEntered();
        await bCanReadA;
        const readA = await adapterA.get("SELECT v FROM kv WHERE k = 'a'");
        return ok(readA);
      });

      await bEntered;

      let queuedBRead: ReturnType<typeof adapterB.get> | undefined;
      const txA = await adapterA.transaction<number, SqlError>(async (tx) => {
        queuedBRead = adapterB.get("SELECT v FROM kv WHERE k = 'b'");
        const winner = await Promise.race([
          queuedBRead.then(() => "remote" as const),
          tx.get("SELECT v FROM kv WHERE k = 'a'").then(() => "local" as const),
        ]);
        expect(winner).toBe("local");
        return ok(42);
      });
      expect(txA).toEqual(ok(42));

      releaseB();
      const txBRes = await txB;
      expect(txBRes).toEqual(ok(ok({ v: 42 })));
      expect(queuedBRead).toBeDefined();
      if (queuedBRead !== undefined) {
        expect(await queuedBRead).toEqual(ok({ v: 7 }));
      }
    } finally {
      adapterA.close();
      adapterB.close();
    }
  });

  test("bootDesktopApp acquires Electron single-instance lock before services and recovery, quits duplicates untouched, and focuses the active window on second-instance", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-boot-lock-"));
    const userDataDir = join(workDir, "user-data");
    const stagedSessionDir = join(userDataDir, "capture-staging", "sess-live");
    await mkdir(stagedSessionDir, { recursive: true });
    await writeFile(
      join(stagedSessionDir, "desktop-session.json"),
      JSON.stringify({
        sessionId: "sess-live",
        title: "Active Primary Capture",
        platform: "linux",
        startedAtMs: 20_000,
      }),
    );

    const makeFakeWindow = () => {
      let minimized = false;
      let destroyed = false;
      let restoreCalls = 0;
      let focusCalls = 0;
      const loadedFiles: string[] = [];
      const loadedUrls: string[] = [];
      const sentTelemetry: CaptureTelemetryEvent[] = [];
      const didFinishListeners: Array<() => void> = [];

      const win: DesktopWindowLike = {
        isDestroyed: () => destroyed,
        isMinimized: () => minimized,
        restore() {
          restoreCalls += 1;
          minimized = false;
        },
        focus() {
          focusCalls += 1;
        },
        async loadFile(filePath) {
          loadedFiles.push(filePath);
        },
        async loadURL(url) {
          loadedUrls.push(url);
        },
        webContents: {
          isDestroyed: () => destroyed,
          send(_channel, payload) {
            if ("type" in payload && payload.type !== "moment_added")
              sentTelemetry.push(payload);
          },
          on(event, listener) {
            if (event === "did-finish-load") didFinishListeners.push(listener);
          },
        },
      };

      return {
        win,
        setMinimized(value: boolean) {
          minimized = value;
        },
        setDestroyed(value: boolean) {
          destroyed = value;
        },
        getRestoreCalls: () => restoreCalls,
        getFocusCalls: () => focusCalls,
        loadedFiles,
        loadedUrls,
        sentTelemetry,
        didFinishListeners,
      };
    };

    try {
      const dupCalls: string[] = [];
      const dupApp: DesktopAppLike = {
        requestSingleInstanceLock() {
          dupCalls.push("requestSingleInstanceLock");
          return false;
        },
        quit() {
          dupCalls.push("quit");
        },
        async whenReady() {
          dupCalls.push("whenReady");
        },
        getPath() {
          dupCalls.push("getPath");
          return userDataDir;
        },
        on(event) {
          dupCalls.push(`on:${event}`);
        },
      };
      const dupIpc: IpcMainLike = {
        handle(channel) {
          dupCalls.push(`ipc:${channel}`);
        },
      };

      let dupCreateWindowCalls = 0;
      let dupCreateServicesCalls = 0;
      const dupResult = await bootDesktopApp({
        app: dupApp,
        ipcMain: dupIpc,
        safeStorage: fakeSafeStorage,
        resourcesPath: join(workDir, "empty-resources"),
        rendererHtmlPath: join(workDir, "missing-index.html"),
        createMainWindow() {
          dupCreateWindowCalls += 1;
          return makeFakeWindow().win;
        },
        async createServices(options) {
          dupCreateServicesCalls += 1;
          return createDesktopServices({ ...options, disableFfmpeg: true });
        },
      });
      if (dupResult.status === "started") {
        await dupResult.services.close();
      }

      expect(dupResult).toEqual({ status: "duplicate-instance" });
      expect(dupCalls).toEqual(["requestSingleInstanceLock", "quit"]);
      expect(dupCreateWindowCalls).toBe(0);
      expect(dupCreateServicesCalls).toBe(0);
      expect(
        await readFile(join(stagedSessionDir, "desktop-session.json"), "utf8"),
      ).toContain("Active Primary Capture");

      await rm(stagedSessionDir, { recursive: true, force: true });

      const primaryOrder: string[] = [];
      const secondInstanceListeners: Array<() => void> = [];
      const beforeQuitListeners: Array<
        (ev: { preventDefault(): void }) => void
      > = [];
      let releaseWhenReady: (() => void) | undefined;
      const whenReadyGate = new Promise<void>((resolveReady) => {
        releaseWhenReady = resolveReady;
      });

      const primaryApp: DesktopAppLike = {
        requestSingleInstanceLock() {
          primaryOrder.push("requestSingleInstanceLock");
          return true;
        },
        quit() {
          primaryOrder.push("quit");
        },
        async whenReady() {
          primaryOrder.push("whenReady:enter");
          await whenReadyGate;
          primaryOrder.push("whenReady:resolved");
        },
        getPath() {
          return userDataDir;
        },
        on(
          event: "second-instance" | "before-quit",
          listener: (ev: { preventDefault(): void }) => void,
        ) {
          primaryOrder.push(`on:${event}`);
          if (event === "second-instance") {
            secondInstanceListeners.push(() => {
              listener({ preventDefault() {} });
            });
          } else {
            beforeQuitListeners.push(listener);
          }
        },
      };

      const registeredChannels: string[] = [];
      const primaryIpc: IpcMainLike = {
        handle(channel) {
          registeredChannels.push(channel);
        },
      };

      const primaryWin = makeFakeWindow();
      const bootPromise = bootDesktopApp({
        app: primaryApp,
        ipcMain: primaryIpc,
        safeStorage: fakeSafeStorage,
        resourcesPath: join(workDir, "empty-resources"),
        rendererHtmlPath: join(workDir, "missing-index.html"),
        createMainWindow() {
          primaryOrder.push("createMainWindow");
          return primaryWin.win;
        },
        async createServices(options) {
          primaryOrder.push("createServices");
          return createDesktopServices({ ...options, disableFfmpeg: true });
        },
        registerIpcHandlers(ipc, services) {
          primaryOrder.push("registerIpcHandlers");
          expect(services.capture.getStartupRecovery()).toEqual({
            status: "pending",
          });
          return registerDesktopIpcHandlers(ipc, services);
        },
      });

      expect(primaryOrder).toEqual([
        "requestSingleInstanceLock",
        "on:before-quit",
        "on:second-instance",
        "whenReady:enter",
      ]);

      for (const listener of secondInstanceListeners) {
        listener();
      }
      expect(primaryWin.getFocusCalls()).toBe(0);

      releaseWhenReady?.();
      const started = await bootPromise;
      expect(started.status).toBe("started");
      if (started.status !== "started") return;

      try {
        expect(primaryOrder).toEqual([
          "requestSingleInstanceLock",
          "on:before-quit",
          "on:second-instance",
          "whenReady:enter",
          "whenReady:resolved",
          "createMainWindow",
          "createServices",
          "registerIpcHandlers",
        ]);
        expect(registeredChannels).toContain(IPC_CHANNELS.captureGetState);
        expect(registeredChannels).toContain(IPC_CHANNELS.captureRecover);
        expect(started.services.capture.getStartupRecovery()).toEqual({
          status: "completed",
          summary: { recovered: [], failed: [] },
        });
        expect(primaryWin.getFocusCalls()).toBe(1);
        expect(primaryWin.getRestoreCalls()).toBe(0);

        primaryWin.setMinimized(true);
        for (const listener of secondInstanceListeners) {
          listener();
        }
        expect(primaryWin.getRestoreCalls()).toBe(1);
        expect(primaryWin.getFocusCalls()).toBe(2);

        for (const listener of secondInstanceListeners) {
          listener();
        }
        expect(primaryWin.getRestoreCalls()).toBe(1);
        expect(primaryWin.getFocusCalls()).toBe(3);

        primaryWin.setDestroyed(true);
        for (const listener of secondInstanceListeners) {
          listener();
        }
        expect(primaryWin.getRestoreCalls()).toBe(1);
        expect(primaryWin.getFocusCalls()).toBe(3);
      } finally {
        for (const listener of beforeQuitListeners) {
          listener({ preventDefault() {} });
        }
      }
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test.each([
    "timeout",
    "destroyed",
    "closed",
    "ack",
    "unready",
    "early quit",
    "quit during window creation",
  ])(
    "before-quit releases the workspace and all quit listeners on %s",
    async (scenario) => {
      const userDataDir = await mkdtemp(
        join(tmpdir(), "cominutes-flush-quit-"),
      );
      const nextTurn = setImmediate;
      const app = new EventEmitter();
      const ipcMain = Object.assign(new EventEmitter(), { handle() {} });
      const events: string[] = [];
      let destroyed = false;
      let closed = false;
      let request: unknown;
      const webContents = Object.assign(new EventEmitter(), {
        isDestroyed: () => destroyed,
        send(channel: string, payload: unknown) {
          if (channel === IPC_CHANNELS.beforeQuitFlushRequest)
            request = payload;
        },
      });
      const win = Object.assign(new EventEmitter(), {
        isDestroyed: () => closed,
        isMinimized: () => false,
        restore() {},
        focus() {},
        async loadFile() {},
        async loadURL() {},
        webContents,
      });
      const quit = () => {
        let prevented = false;
        app.emit("before-quit", {
          preventDefault() {
            prevented = true;
          },
        });
        return prevented;
      };
      try {
        const booted = await bootDesktopApp({
          app: Object.assign(app, {
            requestSingleInstanceLock: () => true,
            quit() {
              events.push("app:quit");
            },
            async whenReady() {
              if (scenario === "early quit") expect(quit()).toBe(false);
            },
            getPath: () => userDataDir,
          }),
          ipcMain,
          beforeQuitFlushTimeoutMs: 40,
          safeStorage: fakeSafeStorage,
          resourcesPath: userDataDir,
          rendererHtmlPath: join(userDataDir, "index.html"),
          createMainWindow: () => {
            if (scenario === "quit during window creation")
              expect(quit()).toBe(false);
            return win;
          },
          async createServices(options) {
            const services = await createDesktopServices({
              ...options,
              platform: "linux",
              disableFfmpeg: true,
            });
            return {
              ...services,
              close() {
                events.push("vault:close");
                return services.close();
              },
            };
          },
        });
        jest.useFakeTimers();
        const sender = { sender: webContents };
        if (
          scenario === "early quit" ||
          scenario === "quit during window creation"
        ) {
          expect(booted.status).toBe("quitting");
          expect(events).toEqual([]);
        } else {
          expect(booted.status).toBe("started");
          ipcMain.emit(IPC_CHANNELS.beforeQuitFlushReady, sender);
          if (scenario === "unready") {
            ipcMain.emit(IPC_CHANNELS.beforeQuitFlushUnready, sender);
            expect(quit()).toBe(false);
            expect(request).toBeUndefined();
            expect(events).toEqual(["vault:close"]);
          } else {
            expect(quit()).toBe(true);
            expect(quit()).toBe(true);
            expect(
              typeof request === "object" &&
                request !== null &&
                "requestId" in request &&
                typeof request.requestId === "string" &&
                request.requestId.length > 0,
            ).toBe(true);
            ipcMain.emit(
              IPC_CHANNELS.beforeQuitFlushAck,
              { sender: {} },
              request,
            );
            ipcMain.emit(IPC_CHANNELS.beforeQuitFlushAck, sender, {
              requestId: "wrong",
            });
            ipcMain.emit(IPC_CHANNELS.beforeQuitFlushAck, sender, null);
            jest.advanceTimersByTime(39);
            await new Promise<void>((resolve) => nextTurn(resolve));
            expect(events).toEqual([]);
            if (scenario === "timeout") {
              jest.advanceTimersByTime(1);
            } else if (scenario === "destroyed") {
              destroyed = true;
              webContents.emit("destroyed");
            } else if (scenario === "closed") {
              closed = true;
              win.emit("closed");
            } else {
              ipcMain.emit(IPC_CHANNELS.beforeQuitFlushAck, sender, request);
            }
            await new Promise<void>((resolve) => nextTurn(resolve));
            expect(events).toEqual(["vault:close", "app:quit"]);
            expect(quit()).toBe(false);
          }
        }
        expect(jest.getTimerCount()).toBe(0);
        expect(ipcMain.eventNames()).toEqual([]);
        expect(webContents.listenerCount("destroyed")).toBe(0);
        expect(win.listenerCount("closed")).toBe(0);
      } finally {
        jest.useRealTimers();
        await rm(userDataDir, { recursive: true, force: true });
      }
    },
  );

  test("bootDesktopApp defers before-quit to seal Recording, Starting, and in-flight stopRecording captures before closing SQLite once", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-boot-quit-"));

    const makeFakeWindow = (): DesktopWindowLike => ({
      isDestroyed: () => false,
      isMinimized: () => false,
      restore() {},
      focus() {},
      async loadFile() {},
      async loadURL() {},
      webContents: {
        isDestroyed: () => false,
        send() {},
        on() {},
      },
    });

    const createControlledBootHarness = async (options: {
      readonly caseName: string;
      readonly pauseStart?: boolean;
      readonly pauseStop?: boolean;
      readonly quitShutdownTimeoutMs?: number;
    }) => {
      const userDataDir = join(workDir, options.caseName, "user-data");
      const events: string[] = [];
      let closeCalls = 0;
      let quitCalls = 0;
      const beforeQuitListeners: Array<
        (event: { preventDefault(): void }) => void
      > = [];
      let resolveQuitDone: (() => void) | undefined;
      const quitDone = new Promise<void>((resolveGate) => {
        resolveQuitDone = resolveGate;
      });
      const requitPreventDefaults: boolean[] = [];

      const dispatchBeforeQuit = (): { readonly prevented: boolean } => {
        let prevented = false;
        const ev = {
          preventDefault() {
            prevented = true;
          },
        };
        for (const listener of beforeQuitListeners) {
          listener(ev);
        }
        return { prevented };
      };

      const fakeApp: DesktopAppLike = {
        requestSingleInstanceLock: () => true,
        quit() {
          quitCalls += 1;
          events.push("app:quit");
          const requit = dispatchBeforeQuit();
          requitPreventDefaults.push(requit.prevented);
          resolveQuitDone?.();
        },
        async whenReady() {},
        getPath: () => userDataDir,
        on(
          event: "second-instance" | "before-quit",
          listener: (ev: { preventDefault(): void }) => void,
        ) {
          if (event === "before-quit") {
            beforeQuitListeners.push(listener);
          }
        },
      };

      let markStartEntered: (() => void) | undefined;
      const startEntered = new Promise<void>((resolveGate) => {
        markStartEntered = resolveGate;
      });
      let releaseStart: (() => void) | undefined;
      const startGate = new Promise<void>((resolveGate) => {
        releaseStart = resolveGate;
      });

      let markStopEntered: (() => void) | undefined;
      const stopEntered = new Promise<void>((resolveGate) => {
        markStopEntered = resolveGate;
      });
      let releaseStop: (() => void) | undefined;
      const stopGate = new Promise<void>((resolveGate) => {
        releaseStop = resolveGate;
      });

      const booted = await bootDesktopApp({
        app: fakeApp,
        ipcMain: { handle() {} },
        safeStorage: fakeSafeStorage,
        resourcesPath: join(workDir, "empty-resources"),
        rendererHtmlPath: join(workDir, "missing-index.html"),
        createMainWindow: makeFakeWindow,
        ...(options.quitShutdownTimeoutMs !== undefined
          ? { quitShutdownTimeoutMs: options.quitShutdownTimeoutMs }
          : {}),
        async createServices(serviceOptions) {
          const inner = await createDesktopServices({
            ...serviceOptions,
            platform: "linux",
            disableFfmpeg: true,
            nowMs: () => 40_000,
            captureRunner: {
              async start(req) {
                events.push("runner:start:enter");
                markStartEntered?.();
                if (options.pauseStart === true) {
                  await startGate;
                }
                req.onEvent({
                  type: "ready",
                  sessionId: req.sessionId,
                  mode: req.mode,
                  flushIntervalMs: req.flushIntervalMs,
                  timestampMs: 40_000,
                });
                events.push("runner:start:ready");
                return ok({
                  async stopAndSeal() {
                    events.push("stopAndSeal:enter");
                    markStopEntered?.();
                    if (options.pauseStop === true) {
                      await stopGate;
                    }
                    const micPath = join(req.sessionDir, "local_mic.ogg");
                    const sysPath = join(req.sessionDir, "system_audio.ogg");
                    const micOgg = buildSyntheticOggOpus({
                      trackRole: "local_mic",
                      channelCount: 1,
                      frameCount: 50,
                    });
                    const sysOgg = buildSyntheticOggOpus({
                      trackRole: "system_audio",
                      channelCount: 2,
                      frameCount: 50,
                    });
                    await writeFile(micPath, micOgg);
                    await writeFile(sysPath, sysOgg);
                    events.push("stopAndSeal:done");
                    return ok({
                      type: "sealed",
                      sessionId: req.sessionId,
                      durationMs: 1_000,
                      tracks: [
                        {
                          trackRole: "local_mic",
                          filePath: micPath,
                          byteLength: micOgg.byteLength,
                          durationMs: 1_000,
                          sampleRate: 48_000,
                          channelCount: 1,
                          waveformPeaks: [0.5],
                        },
                        {
                          trackRole: "system_audio",
                          filePath: sysPath,
                          byteLength: sysOgg.byteLength,
                          durationMs: 1_000,
                          sampleRate: 48_000,
                          channelCount: 2,
                          waveformPeaks: [0.4],
                        },
                      ],
                      recovered: false,
                      discardedTempFiles: 0,
                      discardedCorruptSegments: 0,
                      timestampMs: 41_000,
                    });
                  },
                  async killAbruptly() {
                    events.push("killAbruptly");
                  },
                });
              },
              async recover() {
                return err({
                  kind: "helper-error",
                  code: "no_recoverable_segments",
                  message: "none",
                });
              },
            },
          });
          return {
            ...inner,
            close() {
              closeCalls += 1;
              events.push("vault:close");
              return inner.close();
            },
          };
        },
      });
      if (booted.status !== "started") {
        throw new Error("Expected desktop boot to start");
      }
      return {
        userDataDir,
        services: booted.services,
        events,
        getCloseCalls: () => closeCalls,
        getQuitCalls: () => quitCalls,
        requitPreventDefaults,
        dispatchBeforeQuit,
        quitDone,
        startEntered,
        releaseStart: () => releaseStart?.(),
        stopEntered,
        releaseStop: () => releaseStop?.(),
      };
    };

    try {
      const recHarness = await createControlledBootHarness({
        caseName: "quit-while-recording",
        pauseStop: true,
      });
      const startedRec = await recHarness.services.capture.startRecording({
        sessionId: "sess-quit-recording",
        title: "Active Meeting On Quit",
        flushIntervalMs: 1_000,
      });
      expect(startedRec.ok).toBe(true);
      expect(recHarness.services.capture.getState().status).toBe("Recording");

      const firstQuit = recHarness.dispatchBeforeQuit();
      expect(firstQuit.prevented).toBe(true);
      await recHarness.stopEntered;
      expect(recHarness.getCloseCalls()).toBe(0);
      expect(recHarness.getQuitCalls()).toBe(0);

      const secondQuitWhileStopping = recHarness.dispatchBeforeQuit();
      expect(secondQuitWhileStopping.prevented).toBe(true);
      expect(recHarness.getCloseCalls()).toBe(0);

      recHarness.releaseStop();
      await recHarness.quitDone;

      expect(recHarness.getCloseCalls()).toBe(1);
      expect(recHarness.getQuitCalls()).toBe(1);
      expect(recHarness.requitPreventDefaults).toEqual([false]);
      expect(recHarness.events).toEqual([
        "runner:start:enter",
        "runner:start:ready",
        "stopAndSeal:enter",
        "stopAndSeal:done",
        "vault:close",
        "app:quit",
      ]);

      const verifyRecServices = await createDesktopServices({
        userDataDir: recHarness.userDataDir,
        safeStorage: fakeSafeStorage,
        disableFfmpeg: true,
      });
      try {
        const persisted = await verifyRecServices.vault.getRecording(
          "capture:sess-quit-recording",
        );
        expect(persisted.ok).toBe(true);
        if (persisted.ok) {
          expect(persisted.value.title).toBe("Active Meeting On Quit");
          expect(persisted.value.tracks).toHaveLength(2);
        }
      } finally {
        await verifyRecServices.close();
      }

      const stoppingHarness = await createControlledBootHarness({
        caseName: "quit-while-stopping",
        pauseStop: true,
      });
      expect(
        (
          await stoppingHarness.services.capture.startRecording({
            sessionId: "sess-quit-stopping",
            title: "Stopping Meeting On Quit",
            flushIntervalMs: 1_000,
          })
        ).ok,
      ).toBe(true);

      const inFlightStop = stoppingHarness.services.capture.stopRecording();
      await stoppingHarness.stopEntered;

      const quitDuringStop = stoppingHarness.dispatchBeforeQuit();
      expect(quitDuringStop.prevented).toBe(true);
      expect(stoppingHarness.getCloseCalls()).toBe(0);

      stoppingHarness.releaseStop();
      const stopResult = await inFlightStop;
      await stoppingHarness.quitDone;

      expect(stopResult.ok).toBe(true);
      expect(stoppingHarness.getCloseCalls()).toBe(1);
      expect(stoppingHarness.getQuitCalls()).toBe(1);
      expect(stoppingHarness.requitPreventDefaults).toEqual([false]);
      expect(stoppingHarness.events).toEqual([
        "runner:start:enter",
        "runner:start:ready",
        "stopAndSeal:enter",
        "stopAndSeal:done",
        "vault:close",
        "app:quit",
      ]);

      const verifyStoppingServices = await createDesktopServices({
        userDataDir: stoppingHarness.userDataDir,
        safeStorage: fakeSafeStorage,
        disableFfmpeg: true,
      });
      try {
        const persisted = await verifyStoppingServices.vault.getRecording(
          "capture:sess-quit-stopping",
        );
        expect(persisted.ok).toBe(true);
        if (persisted.ok) {
          expect(persisted.value.tracks).toHaveLength(2);
        }
      } finally {
        await verifyStoppingServices.close();
      }

      const startingHarness = await createControlledBootHarness({
        caseName: "quit-while-starting",
        pauseStart: true,
      });
      const inFlightStart = startingHarness.services.capture.startRecording({
        sessionId: "sess-quit-starting",
        title: "Starting Meeting On Quit",
        flushIntervalMs: 1_000,
      });
      await startingHarness.startEntered;
      expect(startingHarness.services.capture.getState().status).toBe(
        "Starting",
      );

      const quitDuringStart = startingHarness.dispatchBeforeQuit();
      expect(quitDuringStart.prevented).toBe(true);
      expect(startingHarness.getCloseCalls()).toBe(0);

      startingHarness.releaseStart();
      const startResult = await inFlightStart;
      await startingHarness.quitDone;

      expect(startResult.ok).toBe(true);
      expect(startingHarness.getCloseCalls()).toBe(1);
      expect(startingHarness.getQuitCalls()).toBe(1);
      expect(startingHarness.requitPreventDefaults).toEqual([false]);
      expect(startingHarness.events).toEqual([
        "runner:start:enter",
        "runner:start:ready",
        "stopAndSeal:enter",
        "stopAndSeal:done",
        "vault:close",
        "app:quit",
      ]);

      const verifyStartingServices = await createDesktopServices({
        userDataDir: startingHarness.userDataDir,
        safeStorage: fakeSafeStorage,
        disableFfmpeg: true,
      });
      try {
        const persisted = await verifyStartingServices.vault.getRecording(
          "capture:sess-quit-starting",
        );
        expect(persisted.ok).toBe(true);
        if (persisted.ok) {
          expect(persisted.value.tracks).toHaveLength(2);
        }
      } finally {
        await verifyStartingServices.close();
      }

      const idleHarness = await createControlledBootHarness({
        caseName: "quit-while-idle",
      });
      const idleQuit = idleHarness.dispatchBeforeQuit();
      expect(idleQuit.prevented).toBe(false);
      expect(idleHarness.getCloseCalls()).toBe(1);
      expect(idleHarness.getQuitCalls()).toBe(0);

      const idleQuitRepeat = idleHarness.dispatchBeforeQuit();
      expect(idleQuitRepeat.prevented).toBe(false);
      expect(idleHarness.getCloseCalls()).toBe(1);

      const hungHarness = await createControlledBootHarness({
        caseName: "quit-hung-helper",
        pauseStop: true,
        quitShutdownTimeoutMs: 40,
      });
      expect(
        (
          await hungHarness.services.capture.startRecording({
            sessionId: "sess-quit-hung",
            title: "Hung Helper On Quit",
            flushIntervalMs: 1_000,
          })
        ).ok,
      ).toBe(true);
      const hungQuit = hungHarness.dispatchBeforeQuit();
      expect(hungQuit.prevented).toBe(true);
      await hungHarness.stopEntered;
      await hungHarness.quitDone;
      expect(hungHarness.getCloseCalls()).toBe(1);
      expect(hungHarness.getQuitCalls()).toBe(1);
      expect(hungHarness.requitPreventDefaults).toEqual([false]);
      expect(hungHarness.events).toEqual([
        "runner:start:enter",
        "runner:start:ready",
        "stopAndSeal:enter",
        "killAbruptly",
        "vault:close",
        "app:quit",
      ]);
      hungHarness.releaseStop();
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("bootDesktopApp integrates cominutes-media protocol, Mini-Recorder lifecycle, tray/shortcut cleanup, and cross-window telemetry fan-out", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-boot-b04s2-"));
    const userDataDir = join(workDir, "user-data");
    const rendererHtmlPath = join(workDir, "index.html");
    await writeFile(
      rendererHtmlPath,
      "<!doctype html><title>CoMinutes</title>",
    );

    const beforeQuitListeners: Array<
      (event: { preventDefault(): void }) => void
    > = [];
    const registeredHandlers = new Map<
      string,
      (request: Request) => Promise<Response> | Response
    >();
    const registeredShortcuts = new Map<string, () => void>();
    let unregisterAllCalls = 0;
    let trayDisposeCalls = 0;
    const trayEvents: CaptureTelemetryEvent[] = [];

    const makeWindow = (initialVisible: boolean) => {
      let visible = initialVisible;
      let focusCalls = 0;
      const loaded: Array<{
        readonly filePath: string;
        readonly query?: Record<string, string>;
      }> = [];
      const telemetry: CaptureTelemetryEvent[] = [];
      const win: MiniRecorderWindowLike = {
        isDestroyed: () => false,
        isMinimized: () => false,
        restore() {},
        focus() {
          focusCalls += 1;
        },
        show() {
          visible = true;
        },
        hide() {
          visible = false;
        },
        isVisible: () => visible,
        on() {},
        async loadFile(filePath, options) {
          loaded.push({
            filePath,
            ...(options?.query !== undefined ? { query: options.query } : {}),
          });
        },
        async loadURL() {},
        webContents: {
          isDestroyed: () => false,
          send(_channel, payload) {
            if ("type" in payload && payload.type !== "moment_added")
              telemetry.push(payload);
          },
          on() {},
        },
      };
      return {
        win,
        isVisible: () => visible,
        getFocusCalls: () => focusCalls,
        loaded,
        telemetry,
      };
    };

    const mainWin = makeWindow(true);
    const miniWin = makeWindow(false);

    try {
      const booted = await bootDesktopApp({
        app: {
          requestSingleInstanceLock: () => true,
          quit() {},
          async whenReady() {},
          getPath: () => userDataDir,
          on(
            event: "second-instance" | "before-quit",
            listener: (ev: { preventDefault(): void }) => void,
          ) {
            if (event === "before-quit") {
              beforeQuitListeners.push(listener);
            }
          },
        },
        ipcMain: { handle() {} },
        safeStorage: fakeSafeStorage,
        resourcesPath: join(workDir, "empty-resources"),
        rendererHtmlPath,
        createMainWindow: () => mainWin.win,
        createMiniRecorderWindow: () => miniWin.win,
        protocol: {
          handle(scheme, handler) {
            registeredHandlers.set(scheme, handler);
          },
        },
        createTrayController: () => ({
          setVariant() {},
          getVariant: () => "idle",
          handleTelemetry(event) {
            trayEvents.push(event);
          },
          dispose() {
            trayDisposeCalls += 1;
          },
        }),
        globalShortcut: {
          register(accelerator, callback) {
            registeredShortcuts.set(accelerator, callback);
            return true;
          },
          unregisterAll() {
            unregisterAllCalls += 1;
          },
        },
        createServices(options) {
          return createDesktopServices({
            ...options,
            platform: "darwin",
            disableFfmpeg: true,
            captureRunner: createSyntheticTestCaptureRunner(() => 50_000),
          });
        },
      });

      expect(booted.status).toBe("started");
      if (booted.status !== "started") return;

      expect(mainWin.loaded).toEqual([{ filePath: rendererHtmlPath }]);
      expect(miniWin.loaded).toEqual([
        { filePath: rendererHtmlPath, query: { view: "menubar" } },
      ]);

      const shortcutHandler = registeredShortcuts.get(MINI_RECORDER_SHORTCUT);
      expect(shortcutHandler).toBeDefined();
      shortcutHandler?.();
      expect(miniWin.isVisible()).toBe(true);
      expect(miniWin.getFocusCalls()).toBe(1);

      const opened = await booted.services.workspace.openWorkspaceWindow();
      expect(opened).toEqual({ ok: true, value: { opened: true } });
      expect(miniWin.isVisible()).toBe(false);
      expect(mainWin.getFocusCalls()).toBe(1);

      const started = await booted.services.capture.startRecording({
        sessionId: "sess-boot-fanout",
        title: "Cross-Window Telemetry",
        flushIntervalMs: 500,
      });
      expect(started.ok).toBe(true);
      expect(trayEvents.some((ev) => ev.type === "ready")).toBe(true);
      expect(mainWin.telemetry.some((ev) => ev.type === "ready")).toBe(true);
      expect(miniWin.telemetry.some((ev) => ev.type === "ready")).toBe(true);

      const sealed = await booted.services.capture.stopRecording();
      expect(sealed.ok).toBe(true);
      if (!sealed.ok) return;
      const trackBlobId = sealed.value.tracks[0]?.blobId;
      expect(trackBlobId).toBeDefined();
      if (trackBlobId === undefined) return;

      const mediaHandler = registeredHandlers.get(MEDIA_PROTOCOL_SCHEME);
      expect(mediaHandler).toBeDefined();
      const mediaResponse = await mediaHandler?.(
        new Request(buildMediaBlobUrl(trackBlobId), {
          headers: { Range: "bytes=0-15" },
        }),
      );
      expect(mediaResponse?.status).toBe(206);
      expect(mediaResponse?.headers.get("content-type")).toBe("audio/ogg");
      expect((await mediaResponse?.arrayBuffer())?.byteLength).toBe(16);

      for (const listener of beforeQuitListeners) {
        listener({ preventDefault() {} });
      }
      expect(trayDisposeCalls).toBe(1);
      expect(unregisterAllCalls).toBe(1);
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("bootDesktopApp hides Mini-Recorder on native close, recreates if destroyed, fans out telemetry to recreated window, and allows close on before-quit", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-mini-close-"));
    const userDataDir = join(workDir, "user-data");
    const rendererHtmlPath = join(workDir, "index.html");
    await writeFile(
      rendererHtmlPath,
      "<!doctype html><title>CoMinutes</title>",
    );

    const beforeQuitListeners: Array<
      (event: { preventDefault(): void }) => void
    > = [];
    let trayToggle: (() => void) | undefined;

    const makeControlledWindow = (initialVisible: boolean) => {
      let visible = initialVisible;
      let destroyed = false;
      let focusCalls = 0;
      let hideCalls = 0;
      const loaded: Array<{
        readonly filePath: string;
        readonly query?: Record<string, string>;
      }> = [];
      const telemetry: CaptureTelemetryEvent[] = [];
      const closeListeners: Array<(event: { preventDefault(): void }) => void> =
        [];

      const win: MiniRecorderWindowLike = {
        isDestroyed: () => destroyed,
        isMinimized: () => false,
        restore() {},
        focus() {
          focusCalls += 1;
        },
        show() {
          visible = true;
        },
        hide() {
          hideCalls += 1;
          visible = false;
        },
        isVisible: () => visible,
        on(event, listener) {
          if (event === "close") {
            closeListeners.push(listener);
          }
        },
        async loadFile(filePath, options) {
          loaded.push({
            filePath,
            ...(options?.query !== undefined ? { query: options.query } : {}),
          });
        },
        async loadURL() {},
        webContents: {
          isDestroyed: () => destroyed,
          send(_channel, payload) {
            if ("type" in payload && payload.type !== "moment_added")
              telemetry.push(payload);
          },
          on() {},
        },
      };

      return {
        win,
        isVisible: () => visible,
        isDestroyed: () => destroyed,
        getFocusCalls: () => focusCalls,
        getHideCalls: () => hideCalls,
        loaded,
        telemetry,
        emitClose(): { readonly prevented: boolean } {
          let prevented = false;
          const ev = {
            preventDefault() {
              prevented = true;
            },
          };
          for (const listener of closeListeners) {
            listener(ev);
          }
          if (!prevented) {
            destroyed = true;
            visible = false;
          }
          return { prevented };
        },
        forceDestroy(): void {
          destroyed = true;
          visible = false;
        },
      };
    };

    const mainWin = makeControlledWindow(true);
    const createdMiniWindows: Array<ReturnType<typeof makeControlledWindow>> =
      [];

    try {
      const booted = await bootDesktopApp({
        app: {
          requestSingleInstanceLock: () => true,
          quit() {},
          async whenReady() {},
          getPath: () => userDataDir,
          on(
            event: "second-instance" | "before-quit",
            listener: (ev: { preventDefault(): void }) => void,
          ) {
            if (event === "before-quit") {
              beforeQuitListeners.push(listener);
            }
          },
        },
        ipcMain: { handle() {} },
        safeStorage: fakeSafeStorage,
        resourcesPath: join(workDir, "empty-resources"),
        rendererHtmlPath,
        createMainWindow: () => mainWin.win,
        createMiniRecorderWindow: () => {
          const next = makeControlledWindow(false);
          createdMiniWindows.push(next);
          return next.win;
        },
        createTrayController: ({ onToggleMiniRecorder }) => {
          trayToggle = onToggleMiniRecorder;
          return {
            setVariant() {},
            getVariant: () => "idle",
            handleTelemetry() {},
            dispose() {},
          };
        },
        createServices(options) {
          return createDesktopServices({
            ...options,
            platform: "darwin",
            disableFfmpeg: true,
            captureRunner: createSyntheticTestCaptureRunner(() => 60_000),
          });
        },
      });

      expect(booted.status).toBe("started");
      if (booted.status !== "started") return;
      expect(createdMiniWindows).toHaveLength(1);
      const firstMini = createdMiniWindows[0];
      expect(firstMini).toBeDefined();
      if (firstMini === undefined) return;

      trayToggle?.();
      expect(firstMini.isVisible()).toBe(true);
      expect(firstMini.getFocusCalls()).toBe(1);

      const closeWhileRunning = firstMini.emitClose();
      expect(closeWhileRunning.prevented).toBe(true);
      expect(firstMini.isDestroyed()).toBe(false);
      expect(firstMini.isVisible()).toBe(false);
      expect(firstMini.getHideCalls()).toBe(1);

      trayToggle?.();
      expect(createdMiniWindows).toHaveLength(1);
      expect(firstMini.isVisible()).toBe(true);
      expect(firstMini.getFocusCalls()).toBe(2);

      firstMini.forceDestroy();
      expect(firstMini.isDestroyed()).toBe(true);

      trayToggle?.();
      expect(createdMiniWindows).toHaveLength(2);
      const recreatedMini = createdMiniWindows[1];
      expect(recreatedMini).toBeDefined();
      if (recreatedMini === undefined) return;

      expect(recreatedMini.isVisible()).toBe(true);
      expect(recreatedMini.getFocusCalls()).toBe(1);
      expect(recreatedMini.loaded).toEqual([
        { filePath: rendererHtmlPath, query: { view: "menubar" } },
      ]);

      const recreatedCloseWhileRunning = recreatedMini.emitClose();
      expect(recreatedCloseWhileRunning.prevented).toBe(true);
      expect(recreatedMini.isDestroyed()).toBe(false);
      expect(recreatedMini.isVisible()).toBe(false);

      trayToggle?.();
      expect(recreatedMini.isVisible()).toBe(true);

      const started = await booted.services.capture.startRecording({
        sessionId: "sess-recreated-mini",
        title: "Recreated Mini Telemetry",
        flushIntervalMs: 500,
      });
      expect(started.ok).toBe(true);
      expect(recreatedMini.telemetry.some((ev) => ev.type === "ready")).toBe(
        true,
      );
      expect(firstMini.telemetry).toEqual([]);

      const stopped = await booted.services.capture.stopRecording();
      expect(stopped.ok).toBe(true);

      for (const listener of beforeQuitListeners) {
        listener({ preventDefault() {} });
      }
      const closeDuringQuit = recreatedMini.emitClose();
      expect(closeDuringQuit.prevented).toBe(false);
      expect(recreatedMini.isDestroyed()).toBe(true);

      trayToggle?.();
      expect(createdMiniWindows).toHaveLength(2);
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("bootDesktopApp hides workspace window on native close, recreates and rebinds if destroyed on Open Workspace and second-instance, fans out telemetry to recreated workspace, and allows close on before-quit", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-main-close-"));
    const userDataDir = join(workDir, "user-data");
    const rendererHtmlPath = join(workDir, "index.html");
    await writeFile(
      rendererHtmlPath,
      "<!doctype html><title>CoMinutes</title>",
    );
    await mkdir(join(userDataDir, "capture-staging", "sess-partial-recovery"), {
      recursive: true,
    });

    const beforeQuitListeners: Array<
      (event: { preventDefault(): void }) => void
    > = [];
    const secondInstanceListeners: Array<() => void> = [];
    let trayToggle: (() => void) | undefined;
    const bootErrors: string[] = [];

    const makeControlledWindow = (initialVisible: boolean) => {
      let visible = initialVisible;
      let destroyed = false;
      let focusCalls = 0;
      let hideCalls = 0;
      const loaded: Array<{
        readonly filePath: string;
        readonly query?: Record<string, string>;
      }> = [];
      const telemetry: CaptureTelemetryEvent[] = [];
      const closeListeners: Array<(event: { preventDefault(): void }) => void> =
        [];
      const didFinishLoadListeners: Array<() => void> = [];

      const win: MiniRecorderWindowLike = {
        isDestroyed: () => destroyed,
        isMinimized: () => false,
        restore() {},
        focus() {
          focusCalls += 1;
        },
        show() {
          visible = true;
        },
        hide() {
          hideCalls += 1;
          visible = false;
        },
        isVisible: () => visible,
        on(event, listener) {
          if (event === "close") {
            closeListeners.push(listener);
          }
        },
        async loadFile(filePath, options) {
          loaded.push({
            filePath,
            ...(options?.query !== undefined ? { query: options.query } : {}),
          });
        },
        async loadURL() {},
        webContents: {
          isDestroyed: () => destroyed,
          send(_channel, payload) {
            if ("type" in payload && payload.type !== "moment_added")
              telemetry.push(payload);
          },
          on(event, listener) {
            if (event === "did-finish-load") {
              didFinishLoadListeners.push(listener);
            }
          },
        },
      };

      return {
        win,
        isVisible: () => visible,
        isDestroyed: () => destroyed,
        getFocusCalls: () => focusCalls,
        getHideCalls: () => hideCalls,
        loaded,
        telemetry,
        emitClose(): { readonly prevented: boolean } {
          let prevented = false;
          const ev = {
            preventDefault() {
              prevented = true;
            },
          };
          for (const listener of closeListeners) {
            listener(ev);
          }
          if (!prevented) {
            destroyed = true;
            visible = false;
          }
          return { prevented };
        },
        emitDidFinishLoad(): void {
          for (const listener of didFinishLoadListeners) {
            listener();
          }
        },
        forceDestroy(): void {
          destroyed = true;
          visible = false;
        },
      };
    };

    const createdMainWindows: Array<ReturnType<typeof makeControlledWindow>> =
      [];
    let returnDestroyedMainWindowOnce = false;
    const miniWin = makeControlledWindow(false);

    try {
      const booted = await bootDesktopApp({
        app: {
          requestSingleInstanceLock: () => true,
          quit() {},
          async whenReady() {},
          getPath: () => userDataDir,
          on(
            event: "second-instance" | "before-quit",
            listener: (ev: { preventDefault(): void }) => void,
          ) {
            if (event === "before-quit") {
              beforeQuitListeners.push(listener);
            } else {
              secondInstanceListeners.push(() => {
                listener({ preventDefault() {} });
              });
            }
          },
        },
        ipcMain: { handle() {} },
        safeStorage: fakeSafeStorage,
        resourcesPath: join(workDir, "empty-resources"),
        rendererHtmlPath,
        createMainWindow: () => {
          const next = makeControlledWindow(true);
          if (returnDestroyedMainWindowOnce) {
            returnDestroyedMainWindowOnce = false;
            next.forceDestroy();
          }
          createdMainWindows.push(next);
          return next.win;
        },
        createMiniRecorderWindow: () => miniWin.win,
        createTrayController: ({ onToggleMiniRecorder }) => {
          trayToggle = onToggleMiniRecorder;
          return {
            setVariant() {},
            getVariant: () => "idle",
            handleTelemetry() {},
            dispose() {},
          };
        },
        onError: (message) => {
          bootErrors.push(message);
        },
        createServices(options) {
          return createDesktopServices({
            ...options,
            platform: "darwin",
            disableFfmpeg: true,
            captureRunner: createSyntheticTestCaptureRunner(() => 70_000),
          });
        },
      });

      expect(booted.status).toBe("started");
      if (booted.status !== "started") return;
      expect(createdMainWindows).toHaveLength(1);
      const firstMain = createdMainWindows[0];
      expect(firstMain).toBeDefined();
      if (firstMain === undefined) return;

      expect(firstMain.loaded).toEqual([{ filePath: rendererHtmlPath }]);
      firstMain.emitDidFinishLoad();
      expect(
        firstMain.telemetry.some(
          (ev) => ev.type === "error" && ev.code === "startup_recovery_partial",
        ),
      ).toBe(true);

      const closeWhileRunning = firstMain.emitClose();
      expect(closeWhileRunning.prevented).toBe(true);
      expect(firstMain.isDestroyed()).toBe(false);
      expect(firstMain.isVisible()).toBe(false);
      expect(firstMain.getHideCalls()).toBe(1);

      trayToggle?.();
      expect(miniWin.isVisible()).toBe(true);

      const restored = await booted.services.workspace.openWorkspaceWindow();
      expect(restored).toEqual({ ok: true, value: { opened: true } });
      expect(createdMainWindows).toHaveLength(1);
      expect(firstMain.isVisible()).toBe(true);
      expect(firstMain.getFocusCalls()).toBe(1);
      expect(miniWin.isVisible()).toBe(false);

      firstMain.forceDestroy();
      expect(firstMain.isDestroyed()).toBe(true);

      trayToggle?.();
      expect(miniWin.isVisible()).toBe(true);

      returnDestroyedMainWindowOnce = true;
      await booted.services.workspace.openWorkspaceWindow();
      expect(createdMainWindows).toHaveLength(2);
      expect(miniWin.isVisible()).toBe(true);

      const recreatedViaWorkspace =
        await booted.services.workspace.openWorkspaceWindow();
      expect(recreatedViaWorkspace).toEqual({
        ok: true,
        value: { opened: true },
      });
      expect(createdMainWindows).toHaveLength(3);
      const secondMain = createdMainWindows[2];
      expect(secondMain).toBeDefined();
      if (secondMain === undefined) return;

      expect(secondMain.isVisible()).toBe(true);
      expect(secondMain.getFocusCalls()).toBe(1);
      expect(secondMain.loaded).toEqual([{ filePath: rendererHtmlPath }]);
      expect(miniWin.isVisible()).toBe(false);

      secondMain.emitDidFinishLoad();
      expect(
        secondMain.telemetry.some(
          (ev) => ev.type === "error" && ev.code === "startup_recovery_partial",
        ),
      ).toBe(true);

      const started = await booted.services.capture.startRecording({
        sessionId: "sess-recreated-workspace",
        title: "Recreated Workspace Telemetry",
        flushIntervalMs: 500,
      });
      expect(started.ok).toBe(true);
      expect(secondMain.telemetry.some((ev) => ev.type === "ready")).toBe(true);
      expect(firstMain.telemetry.some((ev) => ev.type === "ready")).toBe(false);

      const stopped = await booted.services.capture.stopRecording();
      expect(stopped.ok).toBe(true);
      expect(secondMain.telemetry.some((ev) => ev.type === "sealed")).toBe(
        true,
      );

      const recreatedCloseWhileRunning = secondMain.emitClose();
      expect(recreatedCloseWhileRunning.prevented).toBe(true);
      expect(secondMain.isDestroyed()).toBe(false);
      expect(secondMain.isVisible()).toBe(false);

      secondMain.forceDestroy();
      expect(secondMain.isDestroyed()).toBe(true);

      trayToggle?.();
      expect(miniWin.isVisible()).toBe(true);

      for (const listener of secondInstanceListeners) {
        listener();
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      expect(createdMainWindows).toHaveLength(4);
      const thirdMain = createdMainWindows[3];
      expect(thirdMain).toBeDefined();
      if (thirdMain === undefined) return;

      expect(thirdMain.isVisible()).toBe(true);
      expect(thirdMain.getFocusCalls()).toBe(1);
      expect(thirdMain.loaded).toEqual([{ filePath: rendererHtmlPath }]);
      expect(miniWin.isVisible()).toBe(false);

      thirdMain.emitDidFinishLoad();
      expect(
        thirdMain.telemetry.some(
          (ev) => ev.type === "error" && ev.code === "startup_recovery_partial",
        ),
      ).toBe(true);

      for (const listener of beforeQuitListeners) {
        listener({ preventDefault() {} });
      }
      const closeDuringQuit = thirdMain.emitClose();
      expect(closeDuringQuit.prevented).toBe(false);
      expect(thirdMain.isDestroyed()).toBe(true);

      await booted.services.workspace.openWorkspaceWindow();
      for (const listener of secondInstanceListeners) {
        listener();
      }
      expect(createdMainWindows).toHaveLength(4);
      expect(bootErrors).toHaveLength(1);
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("bootDesktopApp keeps Mini-Recorder visible on failed workspace reload, retries reload on same window, and catches throwing createMainWindow on second-instance", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-reload-fail-"));
    const userDataDir = join(workDir, "user-data");
    const rendererHtmlPath = join(workDir, "index.html");
    await writeFile(
      rendererHtmlPath,
      "<!doctype html><title>CoMinutes</title>",
    );

    const beforeQuitListeners: Array<
      (event: { preventDefault(): void }) => void
    > = [];
    const secondInstanceListeners: Array<() => void> = [];
    let trayToggle: (() => void) | undefined;
    const bootErrors: string[] = [];
    let failNextMainLoad = false;
    let throwNextMainFactory = false;

    const makeWindow = (initialVisible: boolean) => {
      let visible = initialVisible;
      let destroyed = false;
      let focusCalls = 0;
      let loadAttempts = 0;
      const closeListeners: Array<(event: { preventDefault(): void }) => void> =
        [];

      const win: MiniRecorderWindowLike = {
        isDestroyed: () => destroyed,
        isMinimized: () => false,
        restore() {},
        focus() {
          focusCalls += 1;
        },
        show() {
          visible = true;
        },
        hide() {
          visible = false;
        },
        isVisible: () => visible,
        on(event, listener) {
          if (event === "close") {
            closeListeners.push(listener);
          }
        },
        async loadFile() {
          loadAttempts += 1;
          if (failNextMainLoad) {
            failNextMainLoad = false;
            throw new Error("Simulated workspace reload failure");
          }
        },
        async loadURL() {},
        webContents: {
          isDestroyed: () => destroyed,
          send() {},
          on() {},
        },
      };

      return {
        win,
        isVisible: () => visible,
        isDestroyed: () => destroyed,
        getFocusCalls: () => focusCalls,
        getLoadAttempts: () => loadAttempts,
        forceDestroy(): void {
          destroyed = true;
          visible = false;
        },
      };
    };

    const createdMainWindows: Array<ReturnType<typeof makeWindow>> = [];
    const miniWin = makeWindow(false);

    try {
      const booted = await bootDesktopApp({
        app: {
          requestSingleInstanceLock: () => true,
          quit() {},
          async whenReady() {},
          getPath: () => userDataDir,
          on(
            event: "second-instance" | "before-quit",
            listener: (ev: { preventDefault(): void }) => void,
          ) {
            if (event === "before-quit") {
              beforeQuitListeners.push(listener);
            } else {
              secondInstanceListeners.push(() => {
                listener({ preventDefault() {} });
              });
            }
          },
        },
        ipcMain: { handle() {} },
        safeStorage: fakeSafeStorage,
        resourcesPath: join(workDir, "empty-resources"),
        rendererHtmlPath,
        createMainWindow: () => {
          if (throwNextMainFactory) {
            throwNextMainFactory = false;
            throw new Error("Simulated main window factory crash");
          }
          const next = makeWindow(true);
          createdMainWindows.push(next);
          return next.win;
        },
        createMiniRecorderWindow: () => miniWin.win,
        createTrayController: ({ onToggleMiniRecorder }) => {
          trayToggle = onToggleMiniRecorder;
          return {
            setVariant() {},
            getVariant: () => "idle",
            handleTelemetry() {},
            dispose() {},
          };
        },
        onError: (message) => {
          bootErrors.push(message);
        },
        createServices(options) {
          return createDesktopServices({
            ...options,
            platform: "darwin",
            disableFfmpeg: true,
            captureRunner: createSyntheticTestCaptureRunner(() => 80_000),
          });
        },
      });

      expect(booted.status).toBe("started");
      if (booted.status !== "started") return;
      const firstMain = createdMainWindows[0];
      expect(firstMain).toBeDefined();
      if (firstMain === undefined) return;

      firstMain.forceDestroy();
      trayToggle?.();
      expect(miniWin.isVisible()).toBe(true);

      failNextMainLoad = true;
      const failedOpen = await booted.services.workspace.openWorkspaceWindow();
      expect(failedOpen).toEqual({ ok: true, value: { opened: false } });
      expect(createdMainWindows).toHaveLength(2);
      const secondMain = createdMainWindows[1];
      expect(secondMain).toBeDefined();
      if (secondMain === undefined) return;

      expect(secondMain.getLoadAttempts()).toBe(1);
      expect(secondMain.getFocusCalls()).toBe(0);
      expect(miniWin.isVisible()).toBe(true);
      expect(
        bootErrors.some((msg) =>
          msg.includes("Simulated workspace reload failure"),
        ),
      ).toBe(true);

      const retriedOpen = await booted.services.workspace.openWorkspaceWindow();
      expect(retriedOpen).toEqual({ ok: true, value: { opened: true } });
      expect(createdMainWindows).toHaveLength(2);
      expect(secondMain.getLoadAttempts()).toBe(2);
      expect(secondMain.getFocusCalls()).toBe(1);
      expect(miniWin.isVisible()).toBe(false);

      secondMain.forceDestroy();
      trayToggle?.();
      expect(miniWin.isVisible()).toBe(true);

      throwNextMainFactory = true;
      expect(() => {
        for (const listener of secondInstanceListeners) {
          listener();
        }
      }).not.toThrow();
      await new Promise<void>((resolve) => setTimeout(resolve, 0));

      expect(miniWin.isVisible()).toBe(true);
      expect(
        bootErrors.some((msg) =>
          msg.includes("Simulated main window factory crash"),
        ),
      ).toBe(true);

      for (const listener of beforeQuitListeners) {
        listener({ preventDefault() {} });
      }
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("bootDesktopApp handles before-quit while createServices or whenReady is pending without leaking services or blocking window close", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-early-quit-"));
    const userDataDir = join(workDir, "user-data");
    const rendererHtmlPath = join(workDir, "index.html");
    await writeFile(
      rendererHtmlPath,
      "<!doctype html><title>CoMinutes</title>",
    );

    const makeClosableWindow = (initialVisible: boolean) => {
      let visible = initialVisible;
      let destroyed = false;
      const loaded: string[] = [];
      const closeListeners: Array<(event: { preventDefault(): void }) => void> =
        [];

      const win: MiniRecorderWindowLike = {
        isDestroyed: () => destroyed,
        isMinimized: () => false,
        restore() {},
        focus() {},
        show() {
          visible = true;
        },
        hide() {
          visible = false;
        },
        isVisible: () => visible,
        on(event, listener) {
          if (event === "close") {
            closeListeners.push(listener);
          }
        },
        async loadFile(filePath) {
          loaded.push(filePath);
        },
        async loadURL(url) {
          loaded.push(url);
        },
        webContents: {
          isDestroyed: () => destroyed,
          send() {},
          on() {},
        },
      };

      return {
        win,
        isDestroyed: () => destroyed,
        loaded,
        emitClose(): { readonly prevented: boolean } {
          let prevented = false;
          const ev = {
            preventDefault() {
              prevented = true;
            },
          };
          for (const listener of closeListeners) {
            listener(ev);
          }
          if (!prevented) {
            destroyed = true;
            visible = false;
          }
          return { prevented };
        },
      };
    };

    try {
      const beforeQuitListeners: Array<
        (event: { preventDefault(): void }) => void
      > = [];
      const requitPreventDefaults: boolean[] = [];
      let quitCalls = 0;
      let resolveQuitDone: (() => void) | undefined;
      const quitDone = new Promise<void>((resolve) => {
        resolveQuitDone = resolve;
      });
      let resolveServicesEntered: (() => void) | undefined;
      const servicesEntered = new Promise<void>((resolve) => {
        resolveServicesEntered = resolve;
      });
      let releaseServices: (() => void) | undefined;
      const servicesGate = new Promise<void>((resolve) => {
        releaseServices = resolve;
      });

      let closeCalls = 0;
      let protocolHandleCalls = 0;
      let registerIpcCalls = 0;
      let createTrayCalls = 0;
      let shortcutRegisterCalls = 0;

      const mainWin = makeClosableWindow(true);
      const miniWin = makeClosableWindow(false);

      const dispatchBeforeQuit = (): { readonly prevented: boolean } => {
        let prevented = false;
        const ev = {
          preventDefault() {
            prevented = true;
          },
        };
        for (const listener of beforeQuitListeners) {
          listener(ev);
        }
        return { prevented };
      };

      const bootPromise = bootDesktopApp({
        app: {
          requestSingleInstanceLock: () => true,
          quit() {
            quitCalls += 1;
            const res = dispatchBeforeQuit();
            requitPreventDefaults.push(res.prevented);
            resolveQuitDone?.();
          },
          async whenReady() {},
          getPath: () => userDataDir,
          on(
            event: "second-instance" | "before-quit",
            listener: (ev: { preventDefault(): void }) => void,
          ) {
            if (event === "before-quit") {
              beforeQuitListeners.push(listener);
            }
          },
        },
        ipcMain: { handle() {} },
        safeStorage: fakeSafeStorage,
        resourcesPath: join(workDir, "empty-resources"),
        rendererHtmlPath,
        createMainWindow: () => mainWin.win,
        createMiniRecorderWindow: () => miniWin.win,
        protocol: {
          handle() {
            protocolHandleCalls += 1;
          },
        },
        registerIpcHandlers() {
          registerIpcCalls += 1;
          return [];
        },
        createTrayController() {
          createTrayCalls += 1;
          return {
            setVariant() {},
            getVariant: () => "idle",
            handleTelemetry() {},
            dispose() {},
          };
        },
        globalShortcut: {
          register() {
            shortcutRegisterCalls += 1;
            return true;
          },
          unregisterAll() {},
        },
        async createServices(options) {
          resolveServicesEntered?.();
          await servicesGate;
          const real = await createDesktopServices({
            ...options,
            platform: "darwin",
            disableFfmpeg: true,
            captureRunner: createSyntheticTestCaptureRunner(() => 90_000),
          });
          return {
            ...real,
            close() {
              closeCalls += 1;
              return real.close();
            },
          };
        },
      });

      await servicesEntered;
      expect(beforeQuitListeners).toHaveLength(1);
      expect(miniWin.emitClose().prevented).toBe(true);

      const firstQuit = dispatchBeforeQuit();
      expect(firstQuit.prevented).toBe(true);
      expect(quitCalls).toBe(0);
      expect(mainWin.emitClose().prevented).toBe(false);
      expect(mainWin.isDestroyed()).toBe(true);
      expect(miniWin.emitClose().prevented).toBe(false);
      expect(miniWin.isDestroyed()).toBe(true);

      const repeatQuit = dispatchBeforeQuit();
      expect(repeatQuit.prevented).toBe(true);

      releaseServices?.();
      const booted = await bootPromise;
      await quitDone;

      expect(booted).toEqual({ status: "quitting" });
      expect(closeCalls).toBe(1);
      expect(quitCalls).toBe(1);
      expect(requitPreventDefaults).toEqual([false]);
      expect(protocolHandleCalls).toBe(0);
      expect(registerIpcCalls).toBe(0);
      expect(createTrayCalls).toBe(0);
      expect(shortcutRegisterCalls).toBe(0);
      expect(mainWin.loaded).toEqual([]);
      expect(miniWin.loaded).toEqual([]);

      const preReadyQuitListeners: Array<
        (event: { preventDefault(): void }) => void
      > = [];
      let releaseWhenReady: (() => void) | undefined;
      const whenReadyGate = new Promise<void>((resolve) => {
        releaseWhenReady = resolve;
      });
      let preReadyServicesCalls = 0;
      let preReadyWindowCalls = 0;

      const preReadyBoot = bootDesktopApp({
        app: {
          requestSingleInstanceLock: () => true,
          quit() {},
          whenReady: () => whenReadyGate,
          getPath: () => join(workDir, "user-data-pre-ready"),
          on(
            event: "second-instance" | "before-quit",
            listener: (ev: { preventDefault(): void }) => void,
          ) {
            if (event === "before-quit") {
              preReadyQuitListeners.push(listener);
            }
          },
        },
        ipcMain: { handle() {} },
        safeStorage: fakeSafeStorage,
        resourcesPath: join(workDir, "empty-resources"),
        rendererHtmlPath,
        createMainWindow: () => {
          preReadyWindowCalls += 1;
          return makeClosableWindow(true).win;
        },
        async createServices(options) {
          preReadyServicesCalls += 1;
          return createDesktopServices({
            ...options,
            platform: "darwin",
            disableFfmpeg: true,
          });
        },
      });

      expect(preReadyQuitListeners).toHaveLength(1);
      let preReadyPrevented = false;
      for (const listener of preReadyQuitListeners) {
        listener({
          preventDefault() {
            preReadyPrevented = true;
          },
        });
      }
      expect(preReadyPrevented).toBe(false);

      releaseWhenReady?.();
      const preReadyResult = await preReadyBoot;
      expect(preReadyResult).toEqual({ status: "quitting" });
      expect(preReadyWindowCalls).toBe(0);
      expect(preReadyServicesCalls).toBe(0);
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("bootDesktopApp restores and focuses workspace window on tray click in tray-only mode without Mini-Recorder", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-tray-only-"));
    const userDataDir = join(workDir, "user-data");
    const rendererHtmlPath = join(workDir, "index.html");
    await writeFile(
      rendererHtmlPath,
      "<!doctype html><title>CoMinutes</title>",
    );

    const beforeQuitListeners: Array<
      (event: { preventDefault(): void }) => void
    > = [];
    let trayClick: (() => void) | undefined;

    const makeWindow = (initialVisible: boolean) => {
      let visible = initialVisible;
      let destroyed = false;
      let focusCalls = 0;
      let hideCalls = 0;
      const loaded: string[] = [];
      const closeListeners: Array<(event: { preventDefault(): void }) => void> =
        [];

      const win: MiniRecorderWindowLike = {
        isDestroyed: () => destroyed,
        isMinimized: () => false,
        restore() {},
        focus() {
          focusCalls += 1;
        },
        show() {
          visible = true;
        },
        hide() {
          hideCalls += 1;
          visible = false;
        },
        isVisible: () => visible,
        on(event, listener) {
          if (event === "close") {
            closeListeners.push(listener);
          }
        },
        async loadFile(filePath) {
          loaded.push(filePath);
        },
        async loadURL(url) {
          loaded.push(url);
        },
        webContents: {
          isDestroyed: () => destroyed,
          send() {},
          on() {},
        },
      };

      return {
        win,
        isVisible: () => visible,
        isDestroyed: () => destroyed,
        getFocusCalls: () => focusCalls,
        getHideCalls: () => hideCalls,
        loaded,
        emitClose(): { readonly prevented: boolean } {
          let prevented = false;
          const ev = {
            preventDefault() {
              prevented = true;
            },
          };
          for (const listener of closeListeners) {
            listener(ev);
          }
          if (!prevented) {
            destroyed = true;
            visible = false;
          }
          return { prevented };
        },
        forceDestroy(): void {
          destroyed = true;
          visible = false;
        },
      };
    };

    const createdMainWindows: Array<ReturnType<typeof makeWindow>> = [];

    try {
      const booted = await bootDesktopApp({
        app: {
          requestSingleInstanceLock: () => true,
          quit() {},
          async whenReady() {},
          getPath: () => userDataDir,
          on(
            event: "second-instance" | "before-quit",
            listener: (ev: { preventDefault(): void }) => void,
          ) {
            if (event === "before-quit") {
              beforeQuitListeners.push(listener);
            }
          },
        },
        ipcMain: { handle() {} },
        safeStorage: fakeSafeStorage,
        resourcesPath: join(workDir, "empty-resources"),
        rendererHtmlPath,
        createMainWindow: () => {
          const next = makeWindow(true);
          createdMainWindows.push(next);
          return next.win;
        },
        createTrayController: ({ onToggleMiniRecorder }) => {
          trayClick = onToggleMiniRecorder;
          return {
            setVariant() {},
            getVariant: () => "idle",
            handleTelemetry() {},
            dispose() {},
          };
        },
        createServices(options) {
          return createDesktopServices({
            ...options,
            platform: "darwin",
            disableFfmpeg: true,
            captureRunner: createSyntheticTestCaptureRunner(() => 95_000),
          });
        },
      });

      expect(booted.status).toBe("started");
      if (booted.status !== "started") return;
      expect(booted.miniWindow).toBeUndefined();
      const firstMain = createdMainWindows[0];
      expect(firstMain).toBeDefined();
      if (firstMain === undefined) return;

      const closedWhileRunning = firstMain.emitClose();
      expect(closedWhileRunning.prevented).toBe(true);
      expect(firstMain.isDestroyed()).toBe(false);
      expect(firstMain.isVisible()).toBe(false);
      expect(firstMain.getHideCalls()).toBe(1);

      trayClick?.();
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      expect(firstMain.isVisible()).toBe(true);
      expect(firstMain.getFocusCalls()).toBe(1);

      firstMain.forceDestroy();
      trayClick?.();
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      expect(createdMainWindows).toHaveLength(2);
      const recreatedMain = createdMainWindows[1];
      expect(recreatedMain).toBeDefined();
      if (recreatedMain === undefined) return;
      expect(recreatedMain.isVisible()).toBe(true);
      expect(recreatedMain.getFocusCalls()).toBe(1);
      expect(recreatedMain.loaded).toEqual([rendererHtmlPath]);

      for (const listener of beforeQuitListeners) {
        listener({ preventDefault() {} });
      }
      expect(recreatedMain.emitClose().prevented).toBe(false);
      expect(recreatedMain.isDestroyed()).toBe(true);
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });
});
