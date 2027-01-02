import { describe, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  open,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_RECORDING_POLICY,
  err,
  ok,
  type VaultRepository,
} from "@cominutes/core";
import {
  buildMultiplexedPlaudOggOpus,
  buildSyntheticOggOpus,
  createDesktopCaptureSupervisor,
  serializeOggPage,
  verifyOggOpusBytes,
} from "../src/capture/index";
import {
  createDesktopCredentialStore,
  type SafeStorageAdapter,
} from "../src/credentials/index";
import { createDesktopMetadataStore } from "../src/db/index";
import {
  IPC_CHANNELS,
  parsePlaudImportExportPayload,
  registerDesktopIpcHandlers,
  type IpcMainLike,
} from "../src/ipc";
import {
  createPlaudDesktopBridge,
  createPlaudExportImporter,
  createZipBuffer,
  listZipEntries,
  normalizeSafeArchivePath,
  parsePlaudTranscriptText,
  plaudExportRecordingId,
  readZipEntryBytes,
  streamZipEntryToHandle,
  type ImportedPlaudSummary,
} from "../src/plaud/index";
import { createTestVaultFixture } from "./helpers";

const encoder = new TextEncoder();

const SYNTHETIC_TRANSCRIPT = [
  "00:00:00 Speaker 1",
  "Good morning team, let us review the local-first milestone.",
  "Every audio file stays encrypted on owner devices.",
  "00:00:24 Speaker 2",
  "Agreed, the split audio reassembler and FTS5 index are ready.",
  "01:05 Speaker 1",
  "Ship the synthetic benchmark suite before noon.",
].join("\n");

const SYNTHETIC_SUMMARY = [
  "# Synthetic Standup Summary",
  "- Confirmed local-first vault defaults.",
  "- Verified split audio reassembly and FTS5 indexing.",
].join("\n");

describe("Plaud Cloud Export Importer (extracted dir, single ZIP, multi-part ZIP)", () => {
  test("parses Plaud alternating timestamp transcripts and plain-text fallbacks", () => {
    const segments = parsePlaudTranscriptText(
      "plaud:export:demo",
      SYNTHETIC_TRANSCRIPT,
      90_000,
    );
    expect(segments).toHaveLength(3);
    expect(segments[0]).toEqual({
      segmentId: "plaud:export:demo:seg:0",
      trackRole: "plaud_mixed",
      speakerLabel: "Speaker 1",
      startMs: 0,
      endMs: 24_000,
      text: "Good morning team, let us review the local-first milestone. Every audio file stays encrypted on owner devices.",
      revision: 1,
    });
    expect(segments[1]).toEqual({
      segmentId: "plaud:export:demo:seg:1",
      trackRole: "plaud_mixed",
      speakerLabel: "Speaker 2",
      startMs: 24_000,
      endMs: 65_000,
      text: "Agreed, the split audio reassembler and FTS5 index are ready.",
      revision: 1,
    });
    expect(segments[2]).toEqual({
      segmentId: "plaud:export:demo:seg:2",
      trackRole: "plaud_mixed",
      speakerLabel: "Speaker 1",
      startMs: 65_000,
      endMs: 90_000,
      text: "Ship the synthetic benchmark suite before noon.",
      revision: 1,
    });

    const plain = parsePlaudTranscriptText(
      "plaud:export:plain",
      "Plain notes without timestamps.",
      5_000,
    );
    expect(plain).toEqual([
      {
        segmentId: "plaud:export:plain:seg:0",
        trackRole: "plaud_mixed",
        startMs: 0,
        endMs: 5_000,
        text: "Plain notes without timestamps.",
        revision: 1,
      },
    ]);
  });

  test("imports extracted directory with 3-level, 2-level, and multiplexed Plaud Ogg files, skips Trash and empty Welcome, indexes FTS5 and deduplicates", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-plaud-dir-"));
    const exportRoot = join(workDir, "Plaud-Export");
    const fixture = await createTestVaultFixture(join(workDir, "vault"));
    const hookedSummaries: ImportedPlaudSummary[] = [];

    try {
      const nestedMeetingDir = join(
        exportRoot,
        "Recordings",
        "2027-01-01 Synthetic Standup",
        "2027-01-01 Synthetic Standup",
      );
      await mkdir(nestedMeetingDir, { recursive: true });
      const muxOgg = buildMultiplexedPlaudOggOpus({ frameCount: 60 });
      await writeFile(join(nestedMeetingDir, "recording.ogg"), muxOgg);
      await writeFile(
        join(nestedMeetingDir, "transcript.txt"),
        SYNTHETIC_TRANSCRIPT,
      );
      await writeFile(join(nestedMeetingDir, "summary.txt"), SYNTHETIC_SUMMARY);

      const twoLevelMeetingDir = join(
        exportRoot,
        "Product",
        "2027-01-02 Roadmap Sync",
      );
      await mkdir(twoLevelMeetingDir, { recursive: true });
      await writeFile(
        join(twoLevelMeetingDir, "notes.txt"),
        "00:00:00 Alice\nDiscussed desktop exporter architecture.",
      );
      await writeFile(
        join(twoLevelMeetingDir, "minutes.md"),
        "## Minutes\n- Exporter complete.",
      );

      const trashDir = join(
        exportRoot,
        "Trash",
        "2027-01-01 Discarded Memo",
        "2027-01-01 Discarded Memo",
      );
      await mkdir(trashDir, { recursive: true });
      await writeFile(
        join(trashDir, "transcript.txt"),
        "00:00:00 Speaker 1\nDeleted scratch memo.",
      );

      const emptyWelcomeDir = join(exportRoot, "Welcome", "Getting Started");
      await mkdir(emptyWelcomeDir, { recursive: true });
      await writeFile(
        join(emptyWelcomeDir, "cover.png"),
        new Uint8Array([1, 2]),
      );

      const importer = createPlaudExportImporter({
        blobStore: fixture.blobStore,
        vault: fixture.vault,
        tempRootDir: join(workDir, "tmp"),
        onSummaryImported(summary) {
          hookedSummaries.push(summary);
          return ok(undefined);
        },
      });

      const first = await importer.importExport({ sourcePath: exportRoot });
      expect(first.ok).toBe(true);
      if (!first.ok) return;

      expect(first.value.layout).toBe("extracted-directory");
      expect(first.value.imported).toBe(2);
      expect(first.value.skipped).toBe(2);
      expect(first.value.transcriptsImported).toBe(2);
      expect(first.value.summariesImported).toBe(2);
      expect(first.value.splitAudioReassembled).toBe(0);
      expect(first.value.errors).toEqual([]);
      expect(hookedSummaries).toHaveLength(2);
      expect(hookedSummaries.map((s) => s.format).sort()).toEqual([
        "markdown",
        "text",
      ]);

      const standup = first.value.meetings.find(
        (m) => m.meetingFolder === "2027-01-01 Synthetic Standup",
      );
      expect(standup).toBeDefined();
      expect(standup?.category).toBe("Recordings");
      expect(standup?.audioStatus).toBe("attached");
      expect(standup?.blobId).toBeDefined();

      if (standup !== undefined) {
        const stored = await fixture.vault.getRecording(standup.recordingId);
        expect(stored.ok).toBe(true);
        if (stored.ok) {
          expect(stored.value.source).toBe("plaud_note");
          expect(stored.value.policy).toEqual(DEFAULT_RECORDING_POLICY);
          expect(stored.value.tracks).toHaveLength(1);
          expect(stored.value.tracks[0]?.trackRole).toBe("plaud_mixed");
          expect(stored.value.tracks[0]?.waveformPeaks).toBeUndefined();
        }
      }

      const reassemblerHits = await fixture.vault.searchTranscripts({
        text: "split reassembler",
        limit: 10,
      });
      expect(reassemblerHits.ok).toBe(true);
      if (reassemblerHits.ok) {
        expect(reassemblerHits.value).toHaveLength(1);
        expect(reassemblerHits.value[0]?.startMs).toBe(24_000);
      }

      const benchmarkHits = await fixture.vault.searchTranscripts({
        text: "synthetic benchmark",
        limit: 10,
      });
      expect(benchmarkHits.ok).toBe(true);
      if (benchmarkHits.ok) {
        expect(benchmarkHits.value).toHaveLength(1);
        expect(benchmarkHits.value[0]?.startMs).toBe(65_000);
      }

      const rerun = await importer.importExport({ sourcePath: exportRoot });
      expect(rerun.ok).toBe(true);
      if (rerun.ok) {
        expect(rerun.value.imported).toBe(0);
        expect(rerun.value.skipped).toBe(4);
      }

      const withTrash = await importer.importExport({
        sourcePath: exportRoot,
        includeTrash: true,
      });
      expect(withTrash.ok).toBe(true);
      if (withTrash.ok) {
        expect(withTrash.value.imported).toBe(1);
        expect(withTrash.value.meetings[0]?.category).toBe("Trash");
      }
    } finally {
      fixture.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("enforces real inflated byte limit against lied ZIP headers and retries partial transcript import cleanly", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-plaud-bomb-"));
    const fixture = await createTestVaultFixture(join(workDir, "vault"));

    try {
      const liedZipPath = join(workDir, "lied-size.zip");
      const elevenBytes = encoder.encode("0123456789A");
      const liedZip = createZipBuffer([
        {
          name: "Recordings/Bomb/payload.txt",
          data: elevenBytes,
          compress: true,
          overrideUncompressedSize: 5,
        },
      ]);
      await writeFile(liedZipPath, liedZip);

      const listed = await listZipEntries(liedZipPath);
      expect(listed.ok).toBe(true);
      if (!listed.ok) return;
      const entry = listed.value[0];
      expect(entry).toBeDefined();
      if (entry === undefined) return;
      expect(entry.uncompressedSize).toBe(5);

      const memRead = await readZipEntryBytes(entry, 10);
      expect(memRead.ok).toBe(false);
      if (!memRead.ok) {
        expect(memRead.error.kind).toBe("invalid-zip");
      }

      const outPath = join(workDir, "streamed.bin");
      const destHandle = await open(outPath, "wx", 0o600);
      try {
        const streamRes = await streamZipEntryToHandle(entry, destHandle, 10);
        expect(streamRes.ok).toBe(false);
        if (!streamRes.ok) {
          expect(streamRes.error.kind).toBe("invalid-zip");
        }
      } finally {
        await destHandle.close();
      }

      const retryDir = join(workDir, "retry-export");
      const meetingDir = join(retryDir, "Recordings", "2027-01-05 Retryable");
      await mkdir(meetingDir, { recursive: true });
      await writeFile(
        join(meetingDir, "transcript.txt"),
        "00:00:00 Speaker 1\nRetryable transcript indexing check.",
      );

      let failUpsertOnce = true;
      const flakyVault: VaultRepository = {
        ...fixture.vault,
        async upsertTranscriptSegments(recordingId, segments) {
          if (failUpsertOnce) {
            failUpsertOnce = false;
            return err({
              kind: "sql-error",
              message: "injected transient transcript failure",
            });
          }
          return fixture.vault.upsertTranscriptSegments(recordingId, segments);
        },
      };

      const importer = createPlaudExportImporter({
        blobStore: fixture.blobStore,
        vault: flakyVault,
        tempRootDir: join(workDir, "tmp"),
      });

      const attempt1 = await importer.importExport({ sourcePath: retryDir });
      expect(attempt1.ok).toBe(true);
      if (!attempt1.ok) return;
      expect(attempt1.value.errors).toHaveLength(1);
      expect(attempt1.value.transcriptsImported).toBe(0);

      const attempt2 = await importer.importExport({ sourcePath: retryDir });
      expect(attempt2.ok).toBe(true);
      if (!attempt2.ok) return;
      expect(attempt2.value.errors).toEqual([]);
      expect(attempt2.value.imported).toBe(1);
      expect(attempt2.value.transcriptsImported).toBe(1);

      const hits = await fixture.vault.searchTranscripts({
        text: "Retryable transcript",
        limit: 5,
      });
      expect(hits.ok).toBe(true);
      if (hits.ok) {
        expect(hits.value).toHaveLength(1);
      }
    } finally {
      fixture.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("imports single ZIP archive, honors maxMeetings, and rejects zip-slip traversal entries", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-plaud-zip-"));
    const fixture = await createTestVaultFixture(join(workDir, "vault"));

    try {
      const validOgg = buildSyntheticOggOpus({
        trackRole: "plaud_mixed",
        channelCount: 1,
        frameCount: 40,
        serial: 0x401,
      });
      const singleZipPath = join(workDir, "plaud-export.zip");
      const zipBytes = createZipBuffer([
        {
          name: "Plaud-Export/Recordings/2027-01-01 Alpha/2027-01-01 Alpha/audio.ogg",
          data: validOgg,
        },
        {
          name: "Plaud-Export/Recordings/2027-01-01 Alpha/2027-01-01 Alpha/transcript.txt",
          data: encoder.encode(
            "00:00:00 Host\nAlpha launch checklist reviewed.",
          ),
        },
        {
          name: "Plaud-Export/Recordings/2027-01-01 Alpha/2027-01-01 Alpha/summary.txt",
          data: encoder.encode("Alpha summary text."),
        },
        {
          name: "Plaud-Export/Recordings/2027-01-02 Beta/2027-01-02 Beta/transcript.txt",
          data: encoder.encode("00:00:00 Host\nBeta planning checklist."),
        },
      ]);
      await writeFile(singleZipPath, zipBytes);

      const importer = createPlaudExportImporter({
        blobStore: fixture.blobStore,
        vault: fixture.vault,
        tempRootDir: join(workDir, "tmp"),
      });

      const limited = await importer.importExport({
        sourcePath: singleZipPath,
        maxMeetings: 1,
      });
      expect(limited.ok).toBe(true);
      if (!limited.ok) return;
      expect(limited.value.layout).toBe("single-zip");
      expect(limited.value.imported).toBe(1);
      expect(limited.value.transcriptsImported).toBe(1);
      expect(limited.value.summariesImported).toBe(1);
      expect(limited.value.meetings[0]?.audioStatus).toBe("attached");

      const traversalZipPath = join(workDir, "evil-zip-slip.zip");
      const evilZip = createZipBuffer([
        {
          name: "../outside-escape.txt",
          data: encoder.encode("malicious"),
        },
      ]);
      await writeFile(traversalZipPath, evilZip);

      const blocked = await importer.importExport({
        sourcePath: traversalZipPath,
      });
      expect(blocked.ok).toBe(false);
      if (!blocked.ok) {
        expect(blocked.error.kind).toBe("unsafe-archive");
      }
    } finally {
      fixture.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("merges multi-part ZIP folder, reassembles 3-part split MP3 sequentially, rejects missing gaps, and works over IPC", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-plaud-multi-"));
    const multiDir = join(workDir, "MultiPartExport");
    const fixture = await createTestVaultFixture(join(workDir, "vault"));

    try {
      await mkdir(multiDir, { recursive: true });
      await writeFile(
        join(multiDir, "Plaud-Export-Restore-Guide.txt"),
        "Synthetic Plaud export restore instructions.\n",
      );
      await writeFile(
        join(multiDir, "README-manifest.txt"),
        "Synthetic Plaud export manifest.\n",
      );

      const mp3Part1 = encoder.encode("SYNTHETIC-MP3-HEADER-PART-001-");
      const mp3Part2 = encoder.encode("SYNTHETIC-MP3-FRAMES-PART-002-");
      const mp3Part3 = encoder.encode("SYNTHETIC-MP3-TAIL-PART-003");
      const expectedJoinedMp3 = new Uint8Array(
        mp3Part1.byteLength + mp3Part2.byteLength + mp3Part3.byteLength,
      );
      expectedJoinedMp3.set(mp3Part1, 0);
      expectedJoinedMp3.set(mp3Part2, mp3Part1.byteLength);
      expectedJoinedMp3.set(
        mp3Part3,
        mp3Part1.byteLength + mp3Part2.byteLength,
      );

      const splitPrefix =
        "Recordings/2027-01-03 Quarterly Review/2027-01-03 Quarterly Review";
      const brokenPrefix =
        "Recordings/2027-01-04 Broken Split/2027-01-04 Broken Split";

      await writeFile(
        join(multiDir, "Plaud-Export-Audio-Split-part1.zip"),
        createZipBuffer([
          { name: `${splitPrefix}/meeting.mp3.part001`, data: mp3Part1 },
          { name: `${splitPrefix}/meeting.mp3.part002`, data: mp3Part2 },
          { name: `${brokenPrefix}/broken.mp3.part001`, data: mp3Part1 },
        ]),
      );
      await writeFile(
        join(multiDir, "Plaud-Export-Audio-Split-part2.zip"),
        createZipBuffer([
          { name: `${splitPrefix}/meeting.mp3.part003`, data: mp3Part3 },
          { name: `${brokenPrefix}/broken.mp3.part003`, data: mp3Part3 },
        ]),
      );
      await writeFile(
        join(multiDir, "Plaud-Export-Transcripts-Summaries-Images-part1.zip"),
        createZipBuffer([
          {
            name: `${splitPrefix}/transcript.txt`,
            data: encoder.encode(SYNTHETIC_TRANSCRIPT),
          },
          {
            name: `${splitPrefix}/summary.txt`,
            data: encoder.encode(SYNTHETIC_SUMMARY),
          },
          {
            name: `${splitPrefix}/notes.md`,
            data: encoder.encode("# Action Items\n- Verify quarterly budget."),
          },
          {
            name: `${brokenPrefix}/transcript.txt`,
            data: encoder.encode("00:00:00 Host\nMissing middle audio part."),
          },
        ]),
      );

      const transcodedOgg = buildSyntheticOggOpus({
        trackRole: "plaud_mixed",
        channelCount: 1,
        frameCount: 100,
        serial: 0x501,
      });
      let receivedTranscodeInput: Uint8Array | undefined;
      let receivedExt: string | undefined;

      const bridge = createPlaudDesktopBridge({
        blobStore: fixture.blobStore,
        vault: fixture.vault,
        tempRootDir: join(workDir, "tmp"),
        pullStagingDir: join(workDir, "pulls"),
        audioTranscoder: async (inputPath, ext) => {
          receivedExt = ext;
          receivedTranscodeInput = new Uint8Array(await readFile(inputPath));
          return ok(transcodedOgg);
        },
      });

      const handlers = new Map<
        string,
        (event: unknown, ...args: unknown[]) => unknown
      >();
      const fakeIpcMain: IpcMainLike = {
        handle(channel, listener) {
          handlers.set(channel, listener);
        },
      };
      const fakeSafeStorage: SafeStorageAdapter = {
        isEncryptionAvailable: () => true,
        encryptString: (t) => Buffer.from(t, "utf8"),
        decryptString: (b) => b.toString("utf8"),
      };
      registerDesktopIpcHandlers(fakeIpcMain, {
        capture: createDesktopCaptureSupervisor({
          blobStore: fixture.blobStore,
          vault: fixture.vault,
          stagingRootDir: join(workDir, "cap"),
          platform: "linux",
        }),
        plaud: bridge,
        credentials: createDesktopCredentialStore({
          filePath: join(workDir, "creds.json"),
          safeStorage: fakeSafeStorage,
        }),
      });

      const ipcHandler = handlers.get(IPC_CHANNELS.plaudImportExport);
      expect(ipcHandler).toBeDefined();

      const invalidPayload = parsePlaudImportExportPayload({
        sourcePath: "",
        maxMeetings: 0,
      });
      expect(invalidPayload.ok).toBe(false);

      const rawOutcome = await ipcHandler?.({}, { sourcePath: multiDir });
      const res = await bridge.importPlaudExport({ sourcePath: multiDir });
      expect(rawOutcome).toBeDefined();
      expect(res.ok).toBe(true);
      if (!res.ok) return;

      expect(receivedExt).toBe("mp3");
      expect(receivedTranscodeInput).toEqual(expectedJoinedMp3);

      const freshFixture = await createTestVaultFixture(
        join(workDir, "vault-headless"),
      );
      try {
        const headlessImporter = createPlaudExportImporter({
          blobStore: freshFixture.blobStore,
          vault: freshFixture.vault,
          tempRootDir: join(workDir, "tmp-headless"),
        });
        const headlessRes = await headlessImporter.importExport({
          sourcePath: multiDir,
        });
        expect(headlessRes.ok).toBe(true);
        if (!headlessRes.ok) return;
        expect(headlessRes.value.layout).toBe("multi-part-zip");
        expect(headlessRes.value.imported).toBe(1);
        expect(headlessRes.value.transcriptsImported).toBe(1);
        expect(headlessRes.value.summariesImported).toBe(2);
        expect(headlessRes.value.splitAudioReassembled).toBe(1);
        expect(headlessRes.value.meetings[0]?.audioStatus).toBe(
          "deferred-transcode",
        );
        expect(headlessRes.value.errors).toHaveLength(1);
        expect(headlessRes.value.errors[0]?.meetingKey).toBe(
          "Recordings/2027-01-04 Broken Split",
        );
        const searchHits = await freshFixture.vault.searchTranscripts({
          text: "local-first milestone",
          limit: 5,
        });
        expect(searchHits.ok).toBe(true);
        if (searchHits.ok) {
          expect(searchHits.value.length).toBeGreaterThanOrEqual(1);
        }
      } finally {
        freshFixture.close();
      }

      const storedSearch = await fixture.vault.searchTranscripts({
        text: "reassembler",
        limit: 5,
      });
      expect(storedSearch.ok).toBe(true);
      if (storedSearch.ok) {
        expect(storedSearch.value.length).toBe(1);
        const recId = storedSearch.value[0]?.recordingId;
        if (recId !== undefined) {
          const rec = await fixture.vault.getRecording(recId);
          expect(rec.ok).toBe(true);
          if (rec.ok) {
            expect(rec.value.tracks).toHaveLength(1);
            const blobId = rec.value.tracks[0]?.blobId;
            if (blobId !== undefined) {
              const blob = await fixture.blobStore.getVerifiedBlob(blobId);
              expect(blob.ok).toBe(true);
              if (blob.ok) {
                expect(verifyOggOpusBytes(blob.value).ok).toBe(true);
              }
            }
          }
        }
      }
    } finally {
      fixture.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("retries transient summary failures, skips empty .txt transcripts on rerun, and updates deferred MP3 durationMs from 0 to 1000", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-plaud-retry-dur-"));
    const exportDir = join(workDir, "export");
    const fixture = await createTestVaultFixture(join(workDir, "vault"));

    try {
      const mp3MeetingDir = join(
        exportDir,
        "Recordings",
        "2027-01-08 Deferred Audio",
      );
      await mkdir(mp3MeetingDir, { recursive: true });
      await writeFile(
        join(mp3MeetingDir, "recording.mp3"),
        encoder.encode("SYNTHETIC-MP3-PAYLOAD"),
      );
      await writeFile(
        join(mp3MeetingDir, "summary.txt"),
        "Action item: transcode audio once ffmpeg is configured.",
      );

      const emptyTxDir = join(
        exportDir,
        "Recordings",
        "2027-01-09 Empty Transcript",
      );
      await mkdir(emptyTxDir, { recursive: true });
      await writeFile(join(emptyTxDir, "transcript.txt"), "   \n\n  ");
      await writeFile(
        join(emptyTxDir, "summary.txt"),
        "Summary present while transcript file is blank.",
      );

      const metadata = createDesktopMetadataStore(fixture.sql);
      const metaInit = await metadata.initialize();
      expect(metaInit.ok).toBe(true);

      const persistedSummaries = new Map<string, string>();
      let failSummaryOnce = true;

      const updateDuration = async (
        recordingId: string,
        durationMs: number,
      ) => {
        const res = await metadata.updateRecordingDurationMs(
          recordingId,
          durationMs,
        );
        return res.ok ? ok(undefined) : err(res.error.message);
      };

      const pass1Importer = createPlaudExportImporter({
        blobStore: fixture.blobStore,
        vault: fixture.vault,
        tempRootDir: join(workDir, "tmp-1"),
        hasSummary: (id) => ok(persistedSummaries.has(id)),
        onSummaryImported: (summary) => {
          if (
            failSummaryOnce &&
            summary.meetingFolder === "2027-01-08 Deferred Audio"
          ) {
            failSummaryOnce = false;
            return err("transient summary store error");
          }
          persistedSummaries.set(summary.recordingId, summary.content);
          return ok(undefined);
        },
        updateRecordingDurationMs: updateDuration,
      });

      const pass1 = await pass1Importer.importExport({ sourcePath: exportDir });
      expect(pass1.ok).toBe(true);
      if (!pass1.ok) return;
      expect(pass1.value.errors).toHaveLength(1);
      expect(pass1.value.imported).toBe(1);
      expect(pass1.value.summariesImported).toBe(1);

      const deferredRecId = plaudExportRecordingId(
        "Recordings/2027-01-08 Deferred Audio",
      );
      const beforeRetryRec = await fixture.vault.getRecording(deferredRecId);
      expect(beforeRetryRec.ok).toBe(true);
      if (beforeRetryRec.ok) {
        expect(beforeRetryRec.value.durationMs).toBe(0);
      }

      const transcoded1000ms = buildSyntheticOggOpus({
        trackRole: "plaud_mixed",
        channelCount: 1,
        frameCount: 50,
        serial: 0x808,
      });

      const pass2Importer = createPlaudExportImporter({
        blobStore: fixture.blobStore,
        vault: fixture.vault,
        tempRootDir: join(workDir, "tmp-2"),
        audioTranscoder: async () => ok(transcoded1000ms),
        hasSummary: (id) => ok(persistedSummaries.has(id)),
        onSummaryImported: (summary) => {
          persistedSummaries.set(summary.recordingId, summary.content);
          return ok(undefined);
        },
        updateRecordingDurationMs: updateDuration,
      });

      const pass2 = await pass2Importer.importExport({ sourcePath: exportDir });
      expect(pass2.ok).toBe(true);
      if (!pass2.ok) return;
      expect(pass2.value.errors).toEqual([]);
      expect(pass2.value.imported).toBe(1);
      expect(pass2.value.skipped).toBe(1);
      expect(pass2.value.summariesImported).toBe(1);
      expect(persistedSummaries.has(deferredRecId)).toBe(true);

      const afterRetryRec = await fixture.vault.getRecording(deferredRecId);
      expect(afterRetryRec.ok).toBe(true);
      if (afterRetryRec.ok) {
        expect(afterRetryRec.value.durationMs).toBe(1_000);
        expect(afterRetryRec.value.tracks).toHaveLength(1);
      }

      const pass3 = await pass2Importer.importExport({ sourcePath: exportDir });
      expect(pass3.ok).toBe(true);
      if (pass3.ok) {
        expect(pass3.value.imported).toBe(0);
        expect(pass3.value.skipped).toBe(2);
      }
    } finally {
      fixture.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("repairs missing 2nd summary file and interrupted duration_ms update after SQLite triggers drop", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-plaud-b2-"));
    const exportDir = join(workDir, "export");
    const fixture = await createTestVaultFixture(join(workDir, "vault"));

    try {
      const metadata = createDesktopMetadataStore(fixture.sql);
      expect((await metadata.initialize()).ok).toBe(true);

      const multiSumDir = join(
        exportDir,
        "Recordings",
        "2027-01-10 Multi Summary",
      );
      await mkdir(multiSumDir, { recursive: true });
      await writeFile(join(multiSumDir, "a.md"), "# Summary A\nSaved first.");
      await writeFile(
        join(multiSumDir, "b.md"),
        "# Summary B\nAborted on pass 1.",
      );

      const durDir = join(exportDir, "Recordings", "2027-01-11 Duration Retry");
      await mkdir(durDir, { recursive: true });
      await writeFile(
        join(durDir, "audio.mp3"),
        encoder.encode("SYNTHETIC-MP3-DURATION-RETRY"),
      );

      expect(
        (
          await fixture.sql.exec(`
            CREATE TRIGGER abort_second_summary
            BEFORE INSERT ON desktop_plaud_summaries
            WHEN NEW.file_name = 'b.md'
            BEGIN
              SELECT RAISE(ABORT, 'simulated second summary failure');
            END;
          `)
        ).ok,
      ).toBe(true);

      const summaryCalls: string[] = [];
      const makeImporter = (withTranscoder: boolean) => {
        const transcoded1000ms = buildSyntheticOggOpus({
          trackRole: "plaud_mixed",
          channelCount: 1,
          frameCount: 50,
          serial: 0x909,
        });
        return createPlaudExportImporter({
          blobStore: fixture.blobStore,
          vault: fixture.vault,
          tempRootDir: join(workDir, "tmp"),
          ...(withTranscoder
            ? { audioTranscoder: async () => ok(transcoded1000ms) }
            : {}),
          hasSummary: async (id) => {
            const r = await metadata.hasSummary(id);
            return r.ok ? ok(r.value) : err(r.error.message);
          },
          hasSummaryFile: async (id, fileName) => {
            const r = await metadata.hasSummaryFile(id, fileName);
            return r.ok ? ok(r.value) : err(r.error.message);
          },
          onSummaryImported: async (summary) => {
            summaryCalls.push(summary.fileName);
            const r = await metadata.upsertSummary(summary, 1_000);
            return r.ok ? ok(undefined) : err(r.error.message);
          },
          updateRecordingDurationMs: async (id, durationMs) => {
            const r = await metadata.updateRecordingDurationMs(id, durationMs);
            return r.ok ? ok(undefined) : err(r.error.message);
          },
        });
      };

      const run1 = await makeImporter(false).importExport({
        sourcePath: exportDir,
      });
      expect(run1.ok).toBe(true);
      if (!run1.ok) return;
      expect(run1.value.errors).toHaveLength(1);
      expect(run1.value.errors[0]?.meetingKey).toBe(
        "Recordings/2027-01-10 Multi Summary",
      );

      expect(
        (await fixture.sql.exec("DROP TRIGGER abort_second_summary;")).ok,
      ).toBe(true);

      expect(
        (
          await fixture.sql.exec(`
            CREATE TRIGGER abort_duration_update
            BEFORE UPDATE OF duration_ms ON recordings
            BEGIN
              SELECT RAISE(ABORT, 'simulated duration update failure');
            END;
          `)
        ).ok,
      ).toBe(true);

      const run2 = await makeImporter(true).importExport({
        sourcePath: exportDir,
      });
      expect(run2.ok).toBe(true);
      if (!run2.ok) return;
      expect(run2.value.errors).toHaveLength(1);
      expect(run2.value.errors[0]?.meetingKey).toBe(
        "Recordings/2027-01-11 Duration Retry",
      );

      const multiSumRecId = plaudExportRecordingId(
        "Recordings/2027-01-10 Multi Summary",
      );
      const savedSums = await metadata.listSummaries(multiSumRecId);
      expect(savedSums.ok).toBe(true);
      if (savedSums.ok) {
        expect(savedSums.value.map((s) => s.fileName).sort()).toEqual([
          "a.md",
          "b.md",
        ]);
      }

      const durRecId = plaudExportRecordingId(
        "Recordings/2027-01-11 Duration Retry",
      );
      const afterAbortDur = await fixture.vault.getRecording(durRecId);
      expect(afterAbortDur.ok).toBe(true);
      if (afterAbortDur.ok) {
        expect(afterAbortDur.value.tracks).toHaveLength(1);
        expect(afterAbortDur.value.durationMs).toBe(0);
      }

      expect(
        (await fixture.sql.exec("DROP TRIGGER abort_duration_update;")).ok,
      ).toBe(true);

      const run3 = await makeImporter(true).importExport({
        sourcePath: exportDir,
      });
      expect(run3.ok).toBe(true);
      if (!run3.ok) return;
      expect(run3.value.errors).toEqual([]);
      expect(run3.value.imported).toBe(1);
      expect(run3.value.skipped).toBe(1);

      const repairedRec = await fixture.vault.getRecording(durRecId);
      expect(repairedRec.ok).toBe(true);
      if (repairedRec.ok) {
        expect(repairedRec.value.durationMs).toBe(1_000);
      }
      expect(summaryCalls.filter((name) => name === "a.md")).toHaveLength(1);
    } finally {
      fixture.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("replaces nonzero transcript duration estimates (shorter and longer) when deferred MP3 attaches and recovers interrupted duration repair", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-plaud-est-dur-"));
    const exportDir = join(workDir, "export");
    const fixture = await createTestVaultFixture(join(workDir, "vault"));

    try {
      const metadata = createDesktopMetadataStore(fixture.sql);
      expect((await metadata.initialize()).ok).toBe(true);

      const underDir = join(
        exportDir,
        "Recordings",
        "2027-01-14 Underestimated Deferred Audio",
      );
      await mkdir(underDir, { recursive: true });
      await writeFile(
        join(underDir, "transcript.txt"),
        "00:00:00 Speaker 1\nShort transcript leaving a 1000ms estimate.",
      );
      await writeFile(
        join(underDir, "recording.mp3"),
        encoder.encode("SYNTHETIC-MP3-10S-UNDER"),
      );

      const overDir = join(
        exportDir,
        "Recordings",
        "2027-01-15 Overestimated Deferred Audio",
      );
      await mkdir(overDir, { recursive: true });
      await writeFile(
        join(overDir, "transcript.txt"),
        [
          "00:00:00 Speaker 1",
          "Opening remark.",
          "00:00:14 Speaker 2",
          "Timestamped past actual audio end for 15000ms estimate.",
        ].join("\n"),
      );
      await writeFile(
        join(overDir, "recording.mp3"),
        encoder.encode("SYNTHETIC-MP3-10S-OVER"),
      );

      const interruptedDir = join(
        exportDir,
        "Recordings",
        "2027-01-16 Interrupted Nonzero Duration Repair",
      );
      await mkdir(interruptedDir, { recursive: true });
      await writeFile(
        join(interruptedDir, "transcript.txt"),
        "00:00:00 Speaker 1\nTranscript estimate before interrupted duration repair.",
      );
      await writeFile(
        join(interruptedDir, "recording.mp3"),
        encoder.encode("SYNTHETIC-MP3-10S-INTERRUPTED"),
      );

      const underRecId = plaudExportRecordingId(
        "Recordings/2027-01-14 Underestimated Deferred Audio",
      );
      const overRecId = plaudExportRecordingId(
        "Recordings/2027-01-15 Overestimated Deferred Audio",
      );
      const interruptedRecId = plaudExportRecordingId(
        "Recordings/2027-01-16 Interrupted Nonzero Duration Repair",
      );

      const transcoded10000ms = buildSyntheticOggOpus({
        trackRole: "plaud_mixed",
        channelCount: 1,
        frameCount: 500,
        serial: 0x955,
      });
      const verified10s = verifyOggOpusBytes(transcoded10000ms);
      expect(verified10s.ok).toBe(true);
      if (verified10s.ok) {
        expect(verified10s.value.durationMs).toBe(10_000);
      }

      const durationUpdateCalls: Array<{
        readonly recordingId: string;
        readonly durationMs: number;
      }> = [];
      let failInterruptedOnce = true;

      const makeImporter = (withTranscoder: boolean) =>
        createPlaudExportImporter({
          blobStore: fixture.blobStore,
          vault: fixture.vault,
          tempRootDir: join(workDir, "tmp"),
          ...(withTranscoder
            ? { audioTranscoder: async () => ok(transcoded10000ms) }
            : {}),
          updateRecordingDurationMs: async (recordingId, durationMs) => {
            durationUpdateCalls.push({ recordingId, durationMs });
            if (failInterruptedOnce && recordingId === interruptedRecId) {
              failInterruptedOnce = false;
              return err("simulated duration update failure");
            }
            const r = await metadata.updateRecordingDurationMs(
              recordingId,
              durationMs,
            );
            return r.ok ? ok(undefined) : err(r.error.message);
          },
        });

      const pass1 = await makeImporter(false).importExport({
        sourcePath: exportDir,
      });
      expect(pass1.ok).toBe(true);
      if (!pass1.ok) return;
      expect(pass1.value.errors).toEqual([]);
      expect(pass1.value.imported).toBe(3);

      const underBefore = await fixture.vault.getRecording(underRecId);
      const overBefore = await fixture.vault.getRecording(overRecId);
      const interruptedBefore =
        await fixture.vault.getRecording(interruptedRecId);
      expect(underBefore.ok).toBe(true);
      expect(overBefore.ok).toBe(true);
      expect(interruptedBefore.ok).toBe(true);
      if (underBefore.ok) {
        expect(underBefore.value.durationMs).toBe(1_000);
        expect(underBefore.value.tracks).toHaveLength(0);
      }
      if (overBefore.ok) {
        expect(overBefore.value.durationMs).toBe(15_000);
        expect(overBefore.value.tracks).toHaveLength(0);
      }
      if (interruptedBefore.ok) {
        expect(interruptedBefore.value.durationMs).toBe(1_000);
        expect(interruptedBefore.value.tracks).toHaveLength(0);
      }

      const pass2 = await makeImporter(true).importExport({
        sourcePath: exportDir,
      });
      expect(pass2.ok).toBe(true);
      if (!pass2.ok) return;
      expect(pass2.value.imported).toBe(2);
      expect(pass2.value.errors).toHaveLength(1);
      expect(pass2.value.errors[0]?.meetingKey).toBe(
        "Recordings/2027-01-16 Interrupted Nonzero Duration Repair",
      );

      const underAfterAttach = await fixture.vault.getRecording(underRecId);
      const overAfterAttach = await fixture.vault.getRecording(overRecId);
      const interruptedAfterFail =
        await fixture.vault.getRecording(interruptedRecId);
      expect(underAfterAttach.ok).toBe(true);
      expect(overAfterAttach.ok).toBe(true);
      expect(interruptedAfterFail.ok).toBe(true);
      if (underAfterAttach.ok) {
        expect(underAfterAttach.value.tracks).toHaveLength(1);
        expect(underAfterAttach.value.durationMs).toBe(10_000);
      }
      if (overAfterAttach.ok) {
        expect(overAfterAttach.value.tracks).toHaveLength(1);
        expect(overAfterAttach.value.durationMs).toBe(10_000);
      }
      if (interruptedAfterFail.ok) {
        expect(interruptedAfterFail.value.tracks).toHaveLength(1);
        expect(interruptedAfterFail.value.durationMs).toBe(1_000);
      }

      const pass3 = await makeImporter(true).importExport({
        sourcePath: exportDir,
      });
      expect(pass3.ok).toBe(true);
      if (!pass3.ok) return;
      expect(pass3.value.errors).toEqual([]);
      expect(pass3.value.imported).toBe(1);
      expect(pass3.value.skipped).toBe(2);

      const interruptedRepaired =
        await fixture.vault.getRecording(interruptedRecId);
      expect(interruptedRepaired.ok).toBe(true);
      if (interruptedRepaired.ok) {
        expect(interruptedRepaired.value.durationMs).toBe(10_000);
      }

      const callsAfterRepair = durationUpdateCalls.length;
      expect(callsAfterRepair).toBe(4);

      const pass4 = await makeImporter(true).importExport({
        sourcePath: exportDir,
      });
      expect(pass4.ok).toBe(true);
      if (!pass4.ok) return;
      expect(pass4.value.errors).toEqual([]);
      expect(pass4.value.imported).toBe(0);
      expect(pass4.value.skipped).toBe(3);
      expect(durationUpdateCalls).toHaveLength(callsAfterRepair);
    } finally {
      fixture.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("computes identical duration with custom verifyOggWasm across attach and re-import so reruns skip idempotently without extra duration updates", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-plaud-wasm-dur-"));
    const exportDir = join(workDir, "export");
    const fixture = await createTestVaultFixture(join(workDir, "vault"));

    try {
      const metadata = createDesktopMetadataStore(fixture.sql);
      expect((await metadata.initialize()).ok).toBe(true);

      const ogg10000ms = buildSyntheticOggOpus({
        trackRole: "plaud_mixed",
        channelCount: 1,
        frameCount: 500,
        serial: 0x966,
      });
      const verifiedNative = verifyOggOpusBytes(ogg10000ms);
      expect(verifiedNative.ok).toBe(true);
      if (verifiedNative.ok) {
        expect(verifiedNative.value.durationMs).toBe(10_000);
      }

      const deferredDir = join(
        exportDir,
        "Recordings",
        "2027-01-17 Deferred Wasm Duration",
      );
      await mkdir(deferredDir, { recursive: true });
      await writeFile(
        join(deferredDir, "transcript.txt"),
        "00:00:00 Speaker 1\nDeferred audio waiting for transcoder.",
      );
      await writeFile(
        join(deferredDir, "recording.mp3"),
        encoder.encode("SYNTHETIC-MP3-WASM-DUR"),
      );

      const directDir = join(
        exportDir,
        "Recordings",
        "2027-01-18 Direct Ogg Wasm Duration",
      );
      await mkdir(directDir, { recursive: true });
      await writeFile(join(directDir, "recording.ogg"), ogg10000ms);

      const deferredRecId = plaudExportRecordingId(
        "Recordings/2027-01-17 Deferred Wasm Duration",
      );
      const directRecId = plaudExportRecordingId(
        "Recordings/2027-01-18 Direct Ogg Wasm Duration",
      );

      const durationUpdateCalls: Array<{
        readonly recordingId: string;
        readonly durationMs: number;
      }> = [];

      const makeImporter = (withTranscoder: boolean) =>
        createPlaudExportImporter({
          blobStore: fixture.blobStore,
          vault: fixture.vault,
          tempRootDir: join(workDir, "tmp"),
          verifyOggWasm: async () => ok({ durationMs: 10_001 }),
          ...(withTranscoder
            ? { audioTranscoder: async () => ok(ogg10000ms) }
            : {}),
          updateRecordingDurationMs: async (recordingId, durationMs) => {
            durationUpdateCalls.push({ recordingId, durationMs });
            const res = await metadata.updateRecordingDurationMs(
              recordingId,
              durationMs,
            );
            return res.ok ? ok(undefined) : err(res.error.message);
          },
        });

      const pass1 = await makeImporter(false).importExport({
        sourcePath: exportDir,
      });
      expect(pass1.ok).toBe(true);
      if (!pass1.ok) return;
      expect(pass1.value.errors).toEqual([]);
      expect(pass1.value.imported).toBe(2);
      expect(durationUpdateCalls).toEqual([]);

      const directAfterPass1 = await fixture.vault.getRecording(directRecId);
      expect(directAfterPass1.ok).toBe(true);
      if (directAfterPass1.ok) {
        expect(directAfterPass1.value.durationMs).toBe(10_001);
      }

      const pass2 = await makeImporter(true).importExport({
        sourcePath: exportDir,
      });
      expect(pass2.ok).toBe(true);
      if (!pass2.ok) return;
      expect(pass2.value.errors).toEqual([]);
      expect(pass2.value.imported).toBe(1);
      expect(pass2.value.skipped).toBe(1);
      expect(durationUpdateCalls).toEqual([
        { recordingId: deferredRecId, durationMs: 10_001 },
      ]);

      const deferredAfterPass2 =
        await fixture.vault.getRecording(deferredRecId);
      const directAfterPass2 = await fixture.vault.getRecording(directRecId);
      expect(deferredAfterPass2.ok).toBe(true);
      expect(directAfterPass2.ok).toBe(true);
      if (deferredAfterPass2.ok) {
        expect(deferredAfterPass2.value.durationMs).toBe(10_001);
      }
      if (directAfterPass2.ok) {
        expect(directAfterPass2.value.durationMs).toBe(10_001);
      }

      const pass3 = await makeImporter(true).importExport({
        sourcePath: exportDir,
      });
      expect(pass3.ok).toBe(true);
      if (!pass3.ok) return;
      expect(pass3.value.errors).toEqual([]);
      expect(pass3.value.imported).toBe(0);
      expect(pass3.value.skipped).toBe(2);
      expect(durationUpdateCalls).toEqual([
        { recordingId: deferredRecId, durationMs: 10_001 },
      ]);

      const deferredAfterPass3 =
        await fixture.vault.getRecording(deferredRecId);
      const directAfterPass3 = await fixture.vault.getRecording(directRecId);
      if (deferredAfterPass3.ok) {
        expect(deferredAfterPass3.value.durationMs).toBe(10_001);
      }
      if (directAfterPass3.ok) {
        expect(directAfterPass3.value.durationMs).toBe(10_001);
      }
    } finally {
      fixture.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("imports Plaud firmware 0-byte EOS marker and unsealed PLAUD.AI Ogg files cleanly into strict vault blobs", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-plaud-quirks-"));
    const exportDir = join(workDir, "export");
    const fixture = await createTestVaultFixture(join(workDir, "vault"));

    function makeOpusHead(): Uint8Array {
      const pkt = new Uint8Array(19);
      pkt.set(encoder.encode("OpusHead"), 0);
      pkt[8] = 1;
      pkt[9] = 1;
      pkt[10] = 0x38;
      pkt[11] = 0x01;
      pkt[12] = 0x80;
      pkt[13] = 0xbb;
      return pkt;
    }

    function makeOpusTags(): Uint8Array {
      const vendor = encoder.encode("plaud-fw");
      const pkt = new Uint8Array(16 + vendor.byteLength);
      pkt.set(encoder.encode("OpusTags"), 0);
      pkt[8] = vendor.byteLength;
      pkt.set(vendor, 12);
      return pkt;
    }

    function joinPages(pages: readonly Uint8Array[]): Uint8Array {
      const total = pages.reduce((sum, p) => sum + p.byteLength, 0);
      const out = new Uint8Array(total);
      let cursor = 0;
      for (const p of pages) {
        out.set(p, cursor);
        cursor += p.byteLength;
      }
      return out;
    }

    try {
      const zeroEosDir = join(
        exportDir,
        "Recordings",
        "2027-01-12 Plaud Zero EOS",
      );
      await mkdir(zeroEosDir, { recursive: true });
      const zeroEosOgg = joinPages([
        serializeOggPage({
          headerType: 0x02,
          granulePosition: 0,
          bitstreamSerial: 0x9101,
          pageSequence: 0,
          packets: [makeOpusHead()],
        }),
        serializeOggPage({
          headerType: 0x00,
          granulePosition: 0,
          bitstreamSerial: 0x9101,
          pageSequence: 1,
          packets: [makeOpusTags()],
        }),
        serializeOggPage({
          headerType: 0x00,
          granulePosition: 48_000,
          bitstreamSerial: 0x9101,
          pageSequence: 2,
          packets: Array.from(
            { length: 50 },
            () => new Uint8Array([0xf8, 0xff, 0xfe]),
          ),
        }),
        serializeOggPage({
          headerType: 0x04,
          granulePosition: 48_000,
          bitstreamSerial: 0x9101,
          pageSequence: 3,
          packets: [new Uint8Array(0)],
        }),
      ]);
      await writeFile(join(zeroEosDir, "recording.ogg"), zeroEosOgg);

      const unsealedDir = join(
        exportDir,
        "Recordings",
        "2027-01-13 Plaud Unsealed",
      );
      await mkdir(unsealedDir, { recursive: true });
      const unsealedPlaudOgg = joinPages([
        serializeOggPage({
          headerType: 0x02,
          granulePosition: 0,
          bitstreamSerial: 0x9201,
          pageSequence: 0,
          packets: [makeOpusHead()],
        }),
        serializeOggPage({
          headerType: 0x02,
          granulePosition: 0,
          bitstreamSerial: 0x9202,
          pageSequence: 0,
          packets: [encoder.encode("PLAUD.AI\x01\x00")],
        }),
        serializeOggPage({
          headerType: 0x00,
          granulePosition: 0,
          bitstreamSerial: 0x9201,
          pageSequence: 1,
          packets: [makeOpusTags()],
        }),
        serializeOggPage({
          headerType: 0x00,
          granulePosition: 48_000,
          bitstreamSerial: 0x9201,
          pageSequence: 2,
          packets: Array.from(
            { length: 50 },
            () => new Uint8Array([0xf8, 0xff, 0xfe]),
          ),
        }),
      ]);
      await writeFile(join(unsealedDir, "recording.ogg"), unsealedPlaudOgg);

      const importer = createPlaudExportImporter({
        blobStore: fixture.blobStore,
        vault: fixture.vault,
        tempRootDir: join(workDir, "tmp"),
      });

      const res = await importer.importExport({ sourcePath: exportDir });
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.value.errors).toEqual([]);
      expect(res.value.imported).toBe(2);

      for (const meeting of res.value.meetings) {
        expect(meeting.audioStatus).toBe("attached");
        expect(meeting.blobId).toBeDefined();
        if (meeting.blobId !== undefined) {
          const blob = await fixture.blobStore.getVerifiedBlob(meeting.blobId);
          expect(blob.ok).toBe(true);
          if (blob.ok) {
            expect(verifyOggOpusBytes(blob.value).ok).toBe(true);
          }
        }
      }
    } finally {
      fixture.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("persists transcript-estimated duration when adding transcripts without audio, repairs interrupted updates, and preserves verified audio duration", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-plaud-tx-dur-"));
    const exportDir = join(workDir, "export");
    const fixture = await createTestVaultFixture(join(workDir, "vault"));

    const transcript31s = [
      "00:00:00 Speaker 1",
      "Opening note before audio arrives.",
      "00:00:30 Speaker 2",
      "Closing remark thirty seconds into the meeting.",
    ].join("\n");

    try {
      const metadata = createDesktopMetadataStore(fixture.sql);
      expect((await metadata.initialize()).ok).toBe(true);

      const summaryThenTxDir = join(
        exportDir,
        "Recordings",
        "2027-01-19 Summary Then Transcript",
      );
      await mkdir(summaryThenTxDir, { recursive: true });
      await writeFile(
        join(summaryThenTxDir, "summary.txt"),
        "Initial summary imported before transcript arrives.",
      );

      const retryTxDurDir = join(
        exportDir,
        "Recordings",
        "2027-01-20 Summary Then Interrupted Transcript Duration",
      );
      await mkdir(retryTxDurDir, { recursive: true });
      await writeFile(
        join(retryTxDurDir, "summary.txt"),
        "Initial summary waiting for transcript and duration repair.",
      );

      const audioThenTxDir = join(
        exportDir,
        "Recordings",
        "2027-01-21 Audio Then Longer Transcript",
      );
      await mkdir(audioThenTxDir, { recursive: true });
      const ogg10000ms = buildSyntheticOggOpus({
        trackRole: "plaud_mixed",
        channelCount: 1,
        frameCount: 500,
        serial: 0x977,
      });
      const verified10s = verifyOggOpusBytes(ogg10000ms);
      expect(verified10s.ok).toBe(true);
      if (verified10s.ok) {
        expect(verified10s.value.durationMs).toBe(10_000);
      }
      await writeFile(join(audioThenTxDir, "recording.ogg"), ogg10000ms);

      const summaryRecId = plaudExportRecordingId(
        "Recordings/2027-01-19 Summary Then Transcript",
      );
      const retryRecId = plaudExportRecordingId(
        "Recordings/2027-01-20 Summary Then Interrupted Transcript Duration",
      );
      const audioRecId = plaudExportRecordingId(
        "Recordings/2027-01-21 Audio Then Longer Transcript",
      );

      const durationUpdateCalls: Array<{
        readonly recordingId: string;
        readonly durationMs: number;
      }> = [];
      let failRetryOnce = true;

      const importer = createPlaudExportImporter({
        blobStore: fixture.blobStore,
        vault: fixture.vault,
        tempRootDir: join(workDir, "tmp"),
        hasSummary: async (id) => {
          const r = await metadata.hasSummary(id);
          return r.ok ? ok(r.value) : err(r.error.message);
        },
        hasSummaryFile: async (id, fileName) => {
          const r = await metadata.hasSummaryFile(id, fileName);
          return r.ok ? ok(r.value) : err(r.error.message);
        },
        onSummaryImported: async (summary) => {
          const r = await metadata.upsertSummary(summary, 1_000);
          return r.ok ? ok(undefined) : err(r.error.message);
        },
        updateRecordingDurationMs: async (recordingId, durationMs, mode) => {
          durationUpdateCalls.push({ recordingId, durationMs });
          if (failRetryOnce && recordingId === retryRecId) {
            failRetryOnce = false;
            return err("simulated transcript duration update failure");
          }
          const r = await metadata.updateRecordingDurationMs(
            recordingId,
            durationMs,
            mode,
          );
          return r.ok ? ok(undefined) : err(r.error.message);
        },
      });

      const pass1 = await importer.importExport({ sourcePath: exportDir });
      expect(pass1.ok).toBe(true);
      if (!pass1.ok) return;
      expect(pass1.value.errors).toEqual([]);
      expect(pass1.value.imported).toBe(3);
      expect(durationUpdateCalls).toEqual([]);

      const summaryAfterPass1 = await fixture.vault.getRecording(summaryRecId);
      const retryAfterPass1 = await fixture.vault.getRecording(retryRecId);
      const audioAfterPass1 = await fixture.vault.getRecording(audioRecId);
      expect(summaryAfterPass1.ok).toBe(true);
      expect(retryAfterPass1.ok).toBe(true);
      expect(audioAfterPass1.ok).toBe(true);
      if (summaryAfterPass1.ok) {
        expect(summaryAfterPass1.value.durationMs).toBe(0);
        expect(summaryAfterPass1.value.tracks).toHaveLength(0);
      }
      if (retryAfterPass1.ok) {
        expect(retryAfterPass1.value.durationMs).toBe(0);
        expect(retryAfterPass1.value.tracks).toHaveLength(0);
      }
      if (audioAfterPass1.ok) {
        expect(audioAfterPass1.value.durationMs).toBe(10_000);
        expect(audioAfterPass1.value.tracks).toHaveLength(1);
      }

      await writeFile(join(summaryThenTxDir, "transcript.txt"), transcript31s);
      await writeFile(join(retryTxDurDir, "transcript.txt"), transcript31s);
      await writeFile(join(audioThenTxDir, "transcript.txt"), transcript31s);

      const pass2 = await importer.importExport({ sourcePath: exportDir });
      expect(pass2.ok).toBe(true);
      if (!pass2.ok) return;
      expect(pass2.value.imported).toBe(2);
      expect(pass2.value.errors).toHaveLength(1);
      expect(pass2.value.errors[0]?.meetingKey).toBe(
        "Recordings/2027-01-20 Summary Then Interrupted Transcript Duration",
      );

      const summaryAfterPass2 = await fixture.vault.getRecording(summaryRecId);
      const summarySegs =
        await fixture.vault.listTranscriptSegments(summaryRecId);
      expect(summaryAfterPass2.ok).toBe(true);
      expect(summarySegs.ok).toBe(true);
      if (summaryAfterPass2.ok) {
        expect(summaryAfterPass2.value.durationMs).toBe(31_000);
      }
      if (summarySegs.ok) {
        expect(summarySegs.value).toHaveLength(2);
      }

      const retryAfterPass2 = await fixture.vault.getRecording(retryRecId);
      const retrySegsAfterPass2 =
        await fixture.vault.listTranscriptSegments(retryRecId);
      expect(retryAfterPass2.ok).toBe(true);
      expect(retrySegsAfterPass2.ok).toBe(true);
      if (retryAfterPass2.ok) {
        expect(retryAfterPass2.value.durationMs).toBe(0);
      }
      if (retrySegsAfterPass2.ok) {
        expect(retrySegsAfterPass2.value).toHaveLength(2);
      }

      const audioAfterPass2 = await fixture.vault.getRecording(audioRecId);
      const audioSegs = await fixture.vault.listTranscriptSegments(audioRecId);
      expect(audioAfterPass2.ok).toBe(true);
      expect(audioSegs.ok).toBe(true);
      if (audioAfterPass2.ok) {
        expect(audioAfterPass2.value.durationMs).toBe(10_000);
      }
      if (audioSegs.ok) {
        expect(audioSegs.value).toHaveLength(2);
      }

      expect(durationUpdateCalls).toEqual([
        { recordingId: summaryRecId, durationMs: 31_000 },
        { recordingId: retryRecId, durationMs: 31_000 },
      ]);

      const pass3 = await importer.importExport({ sourcePath: exportDir });
      expect(pass3.ok).toBe(true);
      if (!pass3.ok) return;
      expect(pass3.value.errors).toEqual([]);
      expect(pass3.value.imported).toBe(1);
      expect(pass3.value.skipped).toBe(2);

      const retryAfterPass3 = await fixture.vault.getRecording(retryRecId);
      expect(retryAfterPass3.ok).toBe(true);
      if (retryAfterPass3.ok) {
        expect(retryAfterPass3.value.durationMs).toBe(31_000);
      }
      expect(durationUpdateCalls).toEqual([
        { recordingId: summaryRecId, durationMs: 31_000 },
        { recordingId: retryRecId, durationMs: 31_000 },
        { recordingId: retryRecId, durationMs: 31_000 },
      ]);

      const pass4 = await importer.importExport({ sourcePath: exportDir });
      expect(pass4.ok).toBe(true);
      if (!pass4.ok) return;
      expect(pass4.value.errors).toEqual([]);
      expect(pass4.value.imported).toBe(0);
      expect(pass4.value.skipped).toBe(3);
      expect(durationUpdateCalls).toHaveLength(3);

      const audioAfterPass4 = await fixture.vault.getRecording(audioRecId);
      expect(audioAfterPass4.ok).toBe(true);
      if (audioAfterPass4.ok) {
        expect(audioAfterPass4.value.durationMs).toBe(10_000);
      }
    } finally {
      fixture.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("prevents a paused transcript-only import from overwriting verified audio duration during concurrent imports", async () => {
    const workDir = await mkdtemp(
      join(tmpdir(), "cominutes-plaud-conc-dur-race-"),
    );
    const fixture = await createTestVaultFixture(join(workDir, "vault"));

    let signalTranscriptPaused: (() => void) | undefined;
    const transcriptPaused = new Promise<void>((resolve) => {
      signalTranscriptPaused = resolve;
    });
    let releaseTranscript: (() => void) | undefined;
    const allowTranscriptResume = new Promise<void>((resolve) => {
      releaseTranscript = resolve;
    });

    try {
      const metadata = createDesktopMetadataStore(fixture.sql);
      expect((await metadata.initialize()).ok).toBe(true);

      const meetingRel = join("Recordings", "2027-01-22 Concurrent Duration");
      const summaryExportDir = join(workDir, "summary-export");
      const transcriptExportDir = join(workDir, "transcript-export");
      const audioExportDir = join(workDir, "audio-export");
      await mkdir(join(summaryExportDir, meetingRel), { recursive: true });
      await mkdir(join(transcriptExportDir, meetingRel), { recursive: true });
      await mkdir(join(audioExportDir, meetingRel), { recursive: true });

      const ogg10000ms = buildSyntheticOggOpus({
        trackRole: "plaud_mixed",
        channelCount: 1,
        frameCount: 500,
        serial: 0x988,
      });
      await writeFile(
        join(summaryExportDir, meetingRel, "summary.txt"),
        "Initial summary before concurrent transcript and audio imports.",
      );
      await writeFile(
        join(transcriptExportDir, meetingRel, "transcript.txt"),
        [
          "00:00:00 Speaker 1",
          "Opening remark.",
          "00:00:30 Speaker 2",
          "Closing remark yielding a 31000ms estimate.",
        ].join("\n"),
      );
      await writeFile(
        join(audioExportDir, meetingRel, "recording.ogg"),
        ogg10000ms,
      );

      const recordingId = plaudExportRecordingId(
        "Recordings/2027-01-22 Concurrent Duration",
      );
      const calls: Array<{
        readonly durationMs: number;
        readonly mode: string | undefined;
      }> = [];

      const importer = createPlaudExportImporter({
        blobStore: fixture.blobStore,
        vault: fixture.vault,
        tempRootDir: join(workDir, "tmp"),
        updateRecordingDurationMs: async (id, durationMs, mode) => {
          if (durationMs === 31_000) {
            signalTranscriptPaused?.();
            await allowTranscriptResume;
          }
          calls.push({ durationMs, mode });
          const r = await metadata.updateRecordingDurationMs(
            id,
            durationMs,
            mode,
          );
          return r.ok ? ok(undefined) : err(r.error.message);
        },
      });

      const summaryPass = await importer.importExport({
        sourcePath: summaryExportDir,
      });
      expect(summaryPass.ok).toBe(true);
      if (!summaryPass.ok) return;
      expect(summaryPass.value.errors).toEqual([]);

      const pendingTranscript = importer.importExport({
        sourcePath: transcriptExportDir,
      });
      await transcriptPaused;

      const audioPass = await importer.importExport({
        sourcePath: audioExportDir,
      });
      expect(audioPass.ok).toBe(true);
      if (!audioPass.ok) return;
      expect(audioPass.value.errors).toEqual([]);
      expect(audioPass.value.imported).toBe(1);
      expect(audioPass.value.meetings).toHaveLength(1);
      expect(audioPass.value.meetings[0]?.durationMs).toBe(10_000);

      const afterAudio = await fixture.vault.getRecording(recordingId);
      expect(afterAudio.ok).toBe(true);
      if (afterAudio.ok) {
        expect(afterAudio.value.durationMs).toBe(10_000);
        expect(afterAudio.value.tracks).toHaveLength(1);
      }

      releaseTranscript?.();
      const staleTranscript = await pendingTranscript;
      expect(staleTranscript.ok).toBe(true);
      if (!staleTranscript.ok) return;
      expect(staleTranscript.value.errors).toEqual([]);
      expect(staleTranscript.value.imported).toBe(1);
      expect(staleTranscript.value.meetings).toHaveLength(1);
      expect(staleTranscript.value.meetings[0]?.durationMs).toBe(10_000);

      const afterStale = await fixture.vault.getRecording(recordingId);
      expect(afterStale.ok).toBe(true);
      if (afterStale.ok) {
        expect(afterStale.value.durationMs).toBe(10_000);
        expect(afterStale.value.tracks).toHaveLength(1);
      }
      expect(calls).toEqual([
        { durationMs: 10_000, mode: "verified-audio" },
        { durationMs: 31_000, mode: "transcript-estimate" },
      ]);
    } finally {
      releaseTranscript?.();
      fixture.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("reports refresh failure instead of returning stale transcript duration when post-update getRecording fails", async () => {
    const workDir = await mkdtemp(
      join(tmpdir(), "cominutes-plaud-refresh-fail-"),
    );
    const fixture = await createTestVaultFixture(join(workDir, "vault"));

    let signalTranscriptPaused: (() => void) | undefined;
    const transcriptPaused = new Promise<void>((resolve) => {
      signalTranscriptPaused = resolve;
    });
    let releaseTranscript: (() => void) | undefined;
    const allowTranscriptResume = new Promise<void>((resolve) => {
      releaseTranscript = resolve;
    });

    try {
      const metadata = createDesktopMetadataStore(fixture.sql);
      expect((await metadata.initialize()).ok).toBe(true);

      const meetingKey = "Recordings/2027-01-22 Concurrent Refresh Failure";
      const meetingRel = join(
        "Recordings",
        "2027-01-22 Concurrent Refresh Failure",
      );
      const summaryExportDir = join(workDir, "summary-export");
      const transcriptExportDir = join(workDir, "transcript-export");
      const audioExportDir = join(workDir, "audio-export");
      await mkdir(join(summaryExportDir, meetingRel), { recursive: true });
      await mkdir(join(transcriptExportDir, meetingRel), { recursive: true });
      await mkdir(join(audioExportDir, meetingRel), { recursive: true });

      const ogg10000ms = buildSyntheticOggOpus({
        trackRole: "plaud_mixed",
        channelCount: 1,
        frameCount: 500,
        serial: 0x989,
      });
      await writeFile(
        join(summaryExportDir, meetingRel, "summary.txt"),
        "Initial summary before concurrent transcript refresh failure.",
      );
      await writeFile(
        join(transcriptExportDir, meetingRel, "transcript.txt"),
        [
          "00:00:00 Speaker 1",
          "Opening remark.",
          "00:00:30 Speaker 2",
          "Closing remark yielding a 31000ms estimate.",
        ].join("\n"),
      );
      await writeFile(
        join(audioExportDir, meetingRel, "recording.ogg"),
        ogg10000ms,
      );

      const recordingId = plaudExportRecordingId(meetingKey);
      let failNextTranscriptRefresh = false;
      const vaultWithRefreshError: VaultRepository = {
        ...fixture.vault,
        async getRecording(id) {
          if (failNextTranscriptRefresh && id === recordingId) {
            failNextTranscriptRefresh = false;
            return err({
              kind: "sql-error",
              message: "SQLITE_BUSY: database is locked",
            });
          }
          return fixture.vault.getRecording(id);
        },
      };

      const importer = createPlaudExportImporter({
        blobStore: fixture.blobStore,
        vault: vaultWithRefreshError,
        tempRootDir: join(workDir, "tmp"),
        updateRecordingDurationMs: async (id, durationMs, mode) => {
          if (durationMs === 31_000) {
            signalTranscriptPaused?.();
            await allowTranscriptResume;
          }
          const r = await metadata.updateRecordingDurationMs(
            id,
            durationMs,
            mode,
          );
          if (durationMs === 31_000) {
            failNextTranscriptRefresh = true;
          }
          return r.ok ? ok(undefined) : err(r.error.message);
        },
      });

      const summaryPass = await importer.importExport({
        sourcePath: summaryExportDir,
      });
      expect(summaryPass.ok).toBe(true);
      if (!summaryPass.ok) return;
      expect(summaryPass.value.errors).toEqual([]);

      const pendingTranscript = importer.importExport({
        sourcePath: transcriptExportDir,
      });
      await transcriptPaused;

      const audioPass = await importer.importExport({
        sourcePath: audioExportDir,
      });
      expect(audioPass.ok).toBe(true);
      if (!audioPass.ok) return;
      expect(audioPass.value.errors).toEqual([]);
      expect(audioPass.value.imported).toBe(1);
      expect(audioPass.value.meetings[0]?.durationMs).toBe(10_000);

      releaseTranscript?.();
      const transcriptResult = await pendingTranscript;
      expect(transcriptResult.ok).toBe(true);
      if (!transcriptResult.ok) return;
      expect(failNextTranscriptRefresh).toBe(false);
      expect(transcriptResult.value.errors).toEqual([
        {
          meetingKey,
          message: "Failed to verify persisted recording duration: sql-error",
        },
      ]);
      expect(transcriptResult.value.imported).toBe(0);
      expect(transcriptResult.value.meetings).toEqual([]);

      const persisted = await fixture.vault.getRecording(recordingId);
      expect(persisted.ok).toBe(true);
      if (persisted.ok) {
        expect(persisted.value.durationMs).toBe(10_000);
        expect(persisted.value.tracks).toHaveLength(1);
      }
    } finally {
      releaseTranscript?.();
      fixture.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("normalizes fractional verifyOggWasm durations to integer milliseconds so direct and deferred imports skip idempotently", async () => {
    const workDir = await mkdtemp(
      join(tmpdir(), "cominutes-plaud-frac-wasm-dur-"),
    );
    const fixture = await createTestVaultFixture(join(workDir, "vault"));

    try {
      const metadata = createDesktopMetadataStore(fixture.sql);
      expect((await metadata.initialize()).ok).toBe(true);

      const ogg10000ms = buildSyntheticOggOpus({
        trackRole: "plaud_mixed",
        channelCount: 1,
        frameCount: 500,
        serial: 0x999,
      });

      const directExportDir = join(workDir, "direct-export");
      const directMeetingDir = join(
        directExportDir,
        "Recordings",
        "2027-01-23 Direct Fractional Wasm",
      );
      await mkdir(directMeetingDir, { recursive: true });
      await writeFile(join(directMeetingDir, "recording.ogg"), ogg10000ms);

      const deferredSummaryDir = join(workDir, "deferred-summary-export");
      const deferredAudioDir = join(workDir, "deferred-audio-export");
      const deferredRel = join(
        "Recordings",
        "2027-01-24 Deferred Fractional Wasm",
      );
      await mkdir(join(deferredSummaryDir, deferredRel), { recursive: true });
      await mkdir(join(deferredAudioDir, deferredRel), { recursive: true });
      await writeFile(
        join(deferredSummaryDir, deferredRel, "summary.txt"),
        "Initial summary before fractional WASM audio import.",
      );
      await writeFile(
        join(deferredAudioDir, deferredRel, "recording.ogg"),
        ogg10000ms,
      );

      const directRecId = plaudExportRecordingId(
        "Recordings/2027-01-23 Direct Fractional Wasm",
      );
      const deferredRecId = plaudExportRecordingId(
        "Recordings/2027-01-24 Deferred Fractional Wasm",
      );

      const durationUpdateCalls: Array<{
        readonly recordingId: string;
        readonly durationMs: number;
      }> = [];

      const importer = createPlaudExportImporter({
        blobStore: fixture.blobStore,
        vault: fixture.vault,
        tempRootDir: join(workDir, "tmp"),
        verifyOggWasm: async () => ok({ durationMs: 10_001.5 }),
        updateRecordingDurationMs: async (recordingId, durationMs, mode) => {
          durationUpdateCalls.push({ recordingId, durationMs });
          const res = await metadata.updateRecordingDurationMs(
            recordingId,
            durationMs,
            mode,
          );
          return res.ok ? ok(undefined) : err(res.error.message);
        },
      });

      const directPass1 = await importer.importExport({
        sourcePath: directExportDir,
      });
      expect(directPass1.ok).toBe(true);
      if (!directPass1.ok) return;
      expect(directPass1.value.errors).toEqual([]);
      expect(directPass1.value.imported).toBe(1);
      expect(directPass1.value.skipped).toBe(0);

      const directStored = await fixture.vault.getRecording(directRecId);
      expect(directStored.ok).toBe(true);
      if (directStored.ok) {
        expect(directStored.value.durationMs).toBe(10_002);
      }

      for (let rerun = 0; rerun < 2; rerun++) {
        const directRerun = await importer.importExport({
          sourcePath: directExportDir,
        });
        expect(directRerun.ok).toBe(true);
        if (!directRerun.ok) return;
        expect(directRerun.value.errors).toEqual([]);
        expect(directRerun.value.imported).toBe(0);
        expect(directRerun.value.skipped).toBe(1);
      }
      expect(durationUpdateCalls).toEqual([]);

      const summaryPass = await importer.importExport({
        sourcePath: deferredSummaryDir,
      });
      expect(summaryPass.ok).toBe(true);
      if (!summaryPass.ok) return;
      expect(summaryPass.value.errors).toEqual([]);

      const deferredPass1 = await importer.importExport({
        sourcePath: deferredAudioDir,
      });
      expect(deferredPass1.ok).toBe(true);
      if (!deferredPass1.ok) return;
      expect(deferredPass1.value.errors).toEqual([]);
      expect(deferredPass1.value.imported).toBe(1);
      expect(deferredPass1.value.skipped).toBe(0);

      const deferredStored = await fixture.vault.getRecording(deferredRecId);
      expect(deferredStored.ok).toBe(true);
      if (deferredStored.ok) {
        expect(deferredStored.value.durationMs).toBe(10_002);
      }
      expect(durationUpdateCalls).toEqual([
        { recordingId: deferredRecId, durationMs: 10_002 },
      ]);

      for (let rerun = 0; rerun < 2; rerun++) {
        const deferredRerun = await importer.importExport({
          sourcePath: deferredAudioDir,
        });
        expect(deferredRerun.ok).toBe(true);
        if (!deferredRerun.ok) return;
        expect(deferredRerun.value.errors).toEqual([]);
        expect(deferredRerun.value.imported).toBe(0);
        expect(deferredRerun.value.skipped).toBe(1);
      }
      expect(durationUpdateCalls).toEqual([
        { recordingId: deferredRecId, durationMs: 10_002 },
      ]);

      const parsedFractionalTx = parsePlaudTranscriptText(
        "plaud:export:frac",
        "00:00:00 Speaker 1\nFractional duration check.",
        10_001.5,
      );
      expect(parsedFractionalTx[0]?.endMs).toBe(10_002);
    } finally {
      fixture.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("normalizeSafeArchivePath and plaudExportRecordingId satisfy exact structural equality [control:plaud-export-import]", () => {
    expect(
      normalizeSafeArchivePath("Recordings\\2027-01-02 Sync/audio.ogg"),
    ).toEqual({
      ok: true,
      value: ["Recordings", "2027-01-02 Sync", "audio.ogg"],
    });
    expect(normalizeSafeArchivePath("../escape.ogg")).toEqual({
      ok: false,
      error: {
        kind: "unsafe-path",
        entryName: "../escape.ogg",
        message: "Archive entry attempts directory traversal",
      },
    });
    expect(plaudExportRecordingId("Recordings/2027-01-02 Sync")).toBe(
      "plaud:export:07576f244e0154d41e63824e",
    );
  });
});
