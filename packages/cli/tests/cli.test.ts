import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CAPABILITY_CONTRACT,
  DEFAULT_WIRE_RECORDING_POLICY,
  isCapabilityAllowedOnDoor,
  parseWireDeleteRecordingResponse,
  parseWireExportVaultResponse,
  parseWireGetRecordingResponse,
  parseWireGetWaveformPeaksResponse,
  parseWireImportPlaudResponse,
  parseWireListRecordingsResponse,
  parseWireRecordingPolicy,
  parseWireSearchTranscriptsResponse,
  parseWireUpdateRecordingMetadataResponse,
  parseWireUpdateRecordingPolicyResponse,
} from "@cominutes/contracts";
import {
  DEFAULT_RECORDING_POLICY,
  applySyncOps,
  compareHlc,
  computeWaveformPeaks,
  createBlobStore,
  createHlc,
  createPairedDevice,
  createSqliteQueueCoordinator,
  createVaultRepository,
  emptySyncLogState,
  exportVault,
  listSyncOpConflicts,
  makeOpId,
  materializeVaultState,
  mergeSyncLogStates,
  parseBlobId,
  parseSyncOp,
  parseVaultArchive,
  parseWorkerId,
  restoreVaultFromJson,
  serializeVaultArchive,
  type CreateRecordingOp,
  type WorkerRegistration,
} from "@cominutes/core";
import {
  createBunBlobFsAdapter,
  createBunSqliteAdapter,
  createNodeCryptoAdapter,
} from "@cominutes/runtime/bun";
import {
  parseCliArgs,
  parseOggOpusStream,
  parseOpusPacketSamples,
  runCli,
  type CliDeps,
} from "../src/index";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function oggCrc32(page: Uint8Array): number {
  let crc = 0;
  for (let i = 0; i < page.byteLength; i++) {
    const byte = i >= 22 && i < 26 ? 0 : (page[i] ?? 0);
    let r = (((crc >>> 24) ^ byte) & 0xff) << 24;
    for (let b = 0; b < 8; b++) {
      r =
        (r & 0x80000000) !== 0 ? ((r << 1) ^ 0x04c11db7) >>> 0 : (r << 1) >>> 0;
    }
    crc = (((crc << 8) >>> 0) ^ r) >>> 0;
  }
  return crc >>> 0;
}

function makeOggPage(params: {
  readonly headerType: number;
  readonly granule: bigint;
  readonly serial: number;
  readonly seq: number;
  readonly packets: readonly Uint8Array[];
}): Uint8Array {
  const laces: number[] = [];
  let bodyLength = 0;
  for (const packet of params.packets) {
    let remaining = packet.byteLength;
    while (remaining >= 255) {
      laces.push(255);
      remaining -= 255;
    }
    laces.push(remaining);
    bodyLength += packet.byteLength;
  }
  const page = new Uint8Array(27 + laces.length + bodyLength);
  const view = new DataView(page.buffer);
  page.set([0x4f, 0x67, 0x67, 0x53], 0);
  page[4] = 0;
  page[5] = params.headerType;
  view.setBigInt64(6, params.granule, true);
  view.setUint32(14, params.serial, true);
  view.setUint32(18, params.seq, true);
  view.setUint32(22, 0, true);
  page[26] = laces.length;
  page.set(laces, 27);
  let cursor = 27 + laces.length;
  for (const packet of params.packets) {
    page.set(packet, cursor);
    cursor += packet.byteLength;
  }
  view.setUint32(22, oggCrc32(page), true);
  return page;
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  let total = 0;
  for (const part of parts) total += part.byteLength;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const part of parts) {
    out.set(part, pos);
    pos += part.byteLength;
  }
  return out;
}

function makeOpusHeaders(
  preSkip: number,
  options?: {
    readonly channels?: number;
    readonly inputSampleRate?: number;
  },
): {
  readonly head: Uint8Array;
  readonly tags: Uint8Array;
} {
  const channels = options?.channels ?? 1;
  const inputSampleRate = options?.inputSampleRate ?? 48_000;
  const head = new Uint8Array(19);
  const headView = new DataView(head.buffer);
  head.set(new TextEncoder().encode("OpusHead"), 0);
  head[8] = 1;
  head[9] = channels;
  headView.setUint16(10, preSkip, true);
  headView.setUint32(12, inputSampleRate, true);
  headView.setInt16(16, 0, true);
  head[18] = 0;

  const vendor = new TextEncoder().encode("cominutes-test");
  const tags = new Uint8Array(8 + 4 + vendor.byteLength + 4);
  const tagsView = new DataView(tags.buffer);
  tags.set(new TextEncoder().encode("OpusTags"), 0);
  tagsView.setUint32(8, vendor.byteLength, true);
  tags.set(vendor, 12);
  tagsView.setUint32(12 + vendor.byteLength, 0, true);
  return { head, tags };
}

function makeSilentOggOpus(
  durationMs: number,
  options?: {
    readonly granuleOrigin?: bigint;
    readonly withSidecarStream?: boolean;
    readonly channels?: number;
    readonly inputSampleRate?: number;
    readonly preSkip?: number;
  },
): Uint8Array<ArrayBuffer> {
  const serial = 0x12345678;
  const preSkip = options?.preSkip ?? 312;
  const origin = options?.granuleOrigin ?? 0n;
  const { head, tags } = makeOpusHeaders(preSkip, {
    ...(options?.channels !== undefined ? { channels: options.channels } : {}),
    ...(options?.inputSampleRate !== undefined
      ? { inputSampleRate: options.inputSampleRate }
      : {}),
  });

  const targetSamples = (BigInt(durationMs) * 48_000n) / 1000n;
  const neededSamples = BigInt(preSkip) + targetSamples;
  const frameSamples = 960n;
  const totalFrames = Number(
    (neededSamples + frameSamples - 1n) / frameSamples,
  );
  const silentOpusFrame = new Uint8Array([0xf8, 0xff, 0xfe]);

  const pages: Uint8Array[] = [];
  pages.push(
    makeOggPage({
      headerType: 0x02,
      granule: 0n,
      serial,
      seq: 0,
      packets: [head],
    }),
  );

  const sidecarSerial = 0x87654321;
  if (options?.withSidecarStream === true) {
    pages.push(
      makeOggPage({
        headerType: 0x02,
        granule: 0n,
        serial: sidecarSerial,
        seq: 0,
        packets: [new TextEncoder().encode("fishead\x00sidecar-bos")],
      }),
    );
  }

  pages.push(
    makeOggPage({
      headerType: 0x00,
      granule: 0n,
      serial,
      seq: 1,
      packets: [tags],
    }),
  );

  if (options?.withSidecarStream === true) {
    pages.push(
      makeOggPage({
        headerType: 0x04,
        granule: 0n,
        serial: sidecarSerial,
        seq: 1,
        packets: [new TextEncoder().encode("sidecar-eos")],
      }),
    );
  }

  let seq = 2;
  let emittedFrames = 0;
  const framesPerPage = 50;
  while (emittedFrames < totalFrames) {
    const count = Math.min(framesPerPage, totalFrames - emittedFrames);
    emittedFrames += count;
    const isLast = emittedFrames === totalFrames;
    const pagePackets: Uint8Array[] = [];
    for (let i = 0; i < count; i++) {
      pagePackets.push(silentOpusFrame);
    }
    const rawCumulative = BigInt(emittedFrames) * frameSamples;
    const granule = isLast ? origin + neededSamples : origin + rawCumulative;
    pages.push(
      makeOggPage({
        headerType: isLast ? 0x04 : 0x00,
        granule,
        serial,
        seq,
        packets: pagePackets,
      }),
    );
    seq += 1;
  }

  return concatBytes(pages);
}

async function seedVault(dir: string) {
  const dbPath = join(dir, "vault.sqlite");
  const sql = createBunSqliteAdapter(dbPath);
  const repo = createVaultRepository(sql);
  const init = await repo.initialize();
  if (!init.ok) {
    throw new Error(`Failed to initialize vault: ${init.error.kind}`);
  }

  const crypto = createNodeCryptoAdapter();
  const fsAdapter = createBunBlobFsAdapter(dir);
  let seq = 0;
  const blobStore = createBlobStore({
    fs: fsAdapter,
    hash: crypto,
    nextTempName: () => `cli-tmp-${++seq}`,
  });

  const micBlob = await blobStore.putBlob({
    chunks: [new TextEncoder().encode("OggS-synthetic-mic-track-48k")],
  });
  if (!micBlob.ok) throw new Error("Failed to store mic blob");
  await repo.recordBlob(micBlob.value, 1_700_000_000_000);

  await repo.createRecording({
    recordingId: "rec-001",
    title: "Weekly Design Sync",
    source: "desktop_macos",
    durationMs: 120_000,
    createdAtMs: 1_700_000_000_000,
  });

  const peaks = computeWaveformPeaks([0.2, -0.8, 0.4, -0.6], 4);
  if (!peaks.ok) throw new Error("Failed to compute peaks");

  await repo.attachTrack({
    recordingId: "rec-001",
    trackRole: "local_mic",
    blobId: micBlob.value.blobId,
    waveformPeaks: peaks.value,
  });

  await repo.upsertTranscriptSegments("rec-001", [
    {
      segmentId: "seg-1",
      trackRole: "local_mic",
      speakerLabel: "Owner",
      startMs: 1000,
      endMs: 4000,
      text: "We confirmed LocalOnly default policy and FTS5 instant search.",
      revision: 1,
    },
    {
      segmentId: "seg-2",
      trackRole: "system_audio",
      speakerLabel: "Jordan",
      startMs: 5000,
      endMs: 8500,
      text: "The fifth door CLI exposes list, search, show, policy and confirmed delete.",
      revision: 1,
    },
  ]);

  await repo.createRecording({
    recordingId: "rec-002",
    title: "Plaud Hardware Import",
    source: "plaud_note",
    durationMs: 60_000,
    createdAtMs: 1_700_000_100_000,
  });

  return { sql, repo };
}

async function execCli(
  args: readonly string[],
  sql: CliDeps["sql"],
  repo: CliDeps["repo"],
) {
  let out = "";
  let errOut = "";
  const result = await runCli(args, {
    sql,
    repo,
    nowMs: () => 1_700_000_500_000,
    stdout: (chunk) => {
      out += chunk;
    },
    stderr: (chunk) => {
      errOut += chunk;
    },
  });
  return { exitCode: result.exitCode, stdout: out, stderr: errOut };
}

describe("@cominutes/cli Fifth Door over CapabilityContract [control:cli-door-contract]", () => {
  test("lists, searches, shows, updates orthogonal policy and enforces --confirm on delete", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cominutes-cli-"));
    const { sql, repo } = await seedVault(dir);

    try {
      expect(isCapabilityAllowedOnDoor("deleteRecording", "cli")).toBe(true);
      expect(isCapabilityAllowedOnDoor("deleteRecording", "mcp")).toBe(false);
      expect(isCapabilityAllowedOnDoor("deleteRecording", "http")).toBe(false);

      const listRes = await execCli(["list", "--json"], sql, repo);
      expect(listRes.exitCode).toBe(0);
      const listJson: unknown = JSON.parse(listRes.stdout);
      expect(isRecord(listJson)).toBe(true);
      if (!isRecord(listJson)) return;
      expect(listJson["contractVersion"]).toBe(CAPABILITY_CONTRACT.version);
      expect(listJson["door"]).toBe("cli");
      expect(listJson["operation"]).toBe("listRecordings");
      const recordings = listJson["recordings"];
      expect(Array.isArray(recordings)).toBe(true);
      if (!Array.isArray(recordings)) return;
      expect(recordings.length).toBe(2);
      const firstRec = recordings[0];
      expect(isRecord(firstRec)).toBe(true);
      if (isRecord(firstRec)) {
        const parsedPolicy = parseWireRecordingPolicy(firstRec["policy"]);
        expect(parsedPolicy.ok).toBe(true);
        if (parsedPolicy.ok) {
          expect(parsedPolicy.value).toEqual(DEFAULT_WIRE_RECORDING_POLICY);
        }
      }

      const searchRes = await execCli(
        ["search", "LocalOnly FTS5", "--limit", "5", "--json"],
        sql,
        repo,
      );
      expect(searchRes.exitCode).toBe(0);
      const searchJson: unknown = JSON.parse(searchRes.stdout);
      expect(isRecord(searchJson)).toBe(true);
      if (!isRecord(searchJson)) return;
      expect(searchJson["operation"]).toBe("searchTranscripts");
      const hits = searchJson["hits"];
      expect(Array.isArray(hits)).toBe(true);
      if (!Array.isArray(hits)) return;
      expect(hits.length).toBe(1);
      const hit0 = hits[0];
      expect(isRecord(hit0)).toBe(true);
      if (isRecord(hit0)) {
        expect(hit0["recordingId"]).toBe("rec-001");
        expect(hit0["segmentId"]).toBe("seg-1");
        expect(hit0["trackRole"]).toBe("local_mic");
        expect(hit0["startMs"]).toBe(1000);
        expect(hit0["endMs"]).toBe(4000);
      }

      const badLimit = await execCli(
        ["search", "LocalOnly", "--limit", "0", "--json"],
        sql,
        repo,
      );
      expect(badLimit.exitCode).toBe(1);
      expect(badLimit.stderr).toContain("invalid_input");

      const showRes = await execCli(["show", "rec-001", "--json"], sql, repo);
      expect(showRes.exitCode).toBe(0);
      const showJson: unknown = JSON.parse(showRes.stdout);
      expect(isRecord(showJson)).toBe(true);
      if (!isRecord(showJson)) return;
      expect(showJson["operation"]).toBe("getRecording");
      const segments = showJson["segments"];
      expect(Array.isArray(segments)).toBe(true);
      if (Array.isArray(segments)) {
        expect(segments.length).toBe(2);
      }

      const policyTextRes = await execCli(
        ["policy", "rec-001", "--text", "CloudAllowed", "--json"],
        sql,
        repo,
      );
      expect(policyTextRes.exitCode).toBe(0);
      const policyTextJson: unknown = JSON.parse(policyTextRes.stdout);
      expect(isRecord(policyTextJson)).toBe(true);
      if (isRecord(policyTextJson)) {
        expect(policyTextJson["policy"]).toEqual({
          inference: { audio: "LocalOnly", text: "CloudAllowed" },
          visibility: "LocalOnly",
        });
      }

      const policyVisRes = await execCli(
        ["policy", "rec-001", "--visibility", "HubMcpOnly", "--json"],
        sql,
        repo,
      );
      expect(policyVisRes.exitCode).toBe(0);
      const reloaded = await repo.getRecording("rec-001");
      expect(reloaded.ok).toBe(true);
      if (reloaded.ok) {
        expect(reloaded.value.policy).toEqual({
          inference: { audio: "LocalOnly", text: "CloudAllowed" },
          visibility: "HubMcpOnly",
        });
      }

      const unconfirmedDelete = await execCli(
        ["delete", "rec-001", "--json"],
        sql,
        repo,
      );
      expect(unconfirmedDelete.exitCode).toBe(1);
      expect(unconfirmedDelete.stderr).toContain("--confirm");
      expect((await repo.getRecording("rec-001")).ok).toBe(true);

      const confirmedDelete = await execCli(
        ["delete", "rec-001", "--confirm", "--json"],
        sql,
        repo,
      );
      expect(confirmedDelete.exitCode).toBe(0);
      const delJson: unknown = JSON.parse(confirmedDelete.stdout);
      expect(isRecord(delJson)).toBe(true);
      if (isRecord(delJson)) {
        expect(delJson["operation"]).toBe("deleteRecording");
        expect(delJson["deleted"]).toBe(true);
      }

      const missingAfterDelete = await repo.getRecording("rec-001");
      expect(missingAfterDelete.ok).toBe(false);

      const ftsAfterDelete = await repo.searchTranscripts({
        text: "LocalOnly FTS5",
        limit: 5,
      });
      expect(ftsAfterDelete.ok).toBe(true);
      if (ftsAfterDelete.ok) {
        expect(ftsAfterDelete.value).toEqual([]);
      }

      expect((await repo.getRecording("rec-002")).ok).toBe(true);
    } finally {
      sql.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("executes bin.ts against a temporary vault directory", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cominutes-cli-bin-"));
    const { sql } = await seedVault(dir);
    sql.close();

    try {
      const binPath = join(import.meta.dir, "..", "src", "bin.ts");
      const proc = Bun.spawn(
        ["bun", binPath, "--vault", dir, "list", "--json"],
        {
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const exitCode = await proc.exited;
      const stdout = await new Response(proc.stdout).text();
      expect(exitCode).toBe(0);
      const parsed: unknown = JSON.parse(stdout);
      expect(isRecord(parsed)).toBe(true);
      if (isRecord(parsed)) {
        expect(parsed["door"]).toBe("cli");
        expect(Array.isArray(parsed["recordings"])).toBe(true);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("H2: preserves exact opaque recording IDs so deleting ' rec ' never deletes 'rec'", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cominutes-cli-h2-"));
    const dbPath = join(dir, "vault.sqlite");
    const sql = createBunSqliteAdapter(dbPath);
    const repo = createVaultRepository(sql);
    await repo.initialize();

    try {
      await repo.createRecording({
        recordingId: "rec",
        title: "Exact rec",
        source: "desktop_macos",
        durationMs: 10_000,
        createdAtMs: 1_700_000_000_000,
      });
      await repo.createRecording({
        recordingId: " rec ",
        title: "Padded rec",
        source: "desktop_macos",
        durationMs: 10_000,
        createdAtMs: 1_700_000_001_000,
      });

      const showPadded = await execCli(["show", " rec ", "--json"], sql, repo);
      expect(showPadded.exitCode).toBe(0);
      const showJson: unknown = JSON.parse(showPadded.stdout);
      expect(isRecord(showJson)).toBe(true);
      if (isRecord(showJson) && isRecord(showJson["recording"])) {
        expect(showJson["recording"]["recordingId"]).toBe(" rec ");
        expect(showJson["recording"]["title"]).toBe("Padded rec");
      }

      const policyPadded = await execCli(
        ["policy", " rec ", "--text", "CloudAllowed", "--json"],
        sql,
        repo,
      );
      expect(policyPadded.exitCode).toBe(0);
      const exactAfterPolicy = await repo.getRecording("rec");
      expect(exactAfterPolicy.ok).toBe(true);
      if (exactAfterPolicy.ok) {
        expect(exactAfterPolicy.value.policy.inference.text).toBe("LocalOnly");
      }

      const delPadded = await execCli(
        ["delete", " rec ", "--confirm", "--json"],
        sql,
        repo,
      );
      expect(delPadded.exitCode).toBe(0);

      expect((await repo.getRecording(" rec ")).ok).toBe(false);
      const exactStillPresent = await repo.getRecording("rec");
      expect(exactStillPresent.ok).toBe(true);
      if (exactStillPresent.ok) {
        expect(exactStillPresent.value.title).toBe("Exact rec");
      }

      const blankRes = await execCli(
        ["delete", "   ", "--confirm", "--json"],
        sql,
        repo,
      );
      expect(blankRes.exitCode).toBe(1);
    } finally {
      sql.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("H3: concurrent policy updates never overwrite unrelated axes or restore CloudAllowed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cominutes-cli-h3-"));
    const dbPath = join(dir, "vault.sqlite");
    const setupSql = createBunSqliteAdapter(dbPath);
    const setupRepo = createVaultRepository(setupSql);
    await setupRepo.initialize();

    try {
      await setupRepo.createRecording({
        recordingId: "rec-race",
        title: "Race Test",
        source: "desktop_macos",
        policy: {
          inference: { audio: "CloudAllowed", text: "LocalOnly" },
          visibility: "LocalOnly",
        },
        durationMs: 30_000,
        createdAtMs: 1_700_000_000_000,
      });
      setupSql.close();

      const binPath = join(import.meta.dir, "..", "src", "bin.ts");
      const visProc = Bun.spawn(
        [
          "bun",
          binPath,
          "--vault",
          dir,
          "policy",
          "rec-race",
          "--visibility",
          "HubMcpOnly",
          "--json",
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      const audioProc = Bun.spawn(
        [
          "bun",
          binPath,
          "--vault",
          dir,
          "policy",
          "rec-race",
          "--audio",
          "LocalOnly",
          "--json",
        ],
        { stdout: "pipe", stderr: "pipe" },
      );

      const [visCode, audioCode] = await Promise.all([
        visProc.exited,
        audioProc.exited,
      ]);
      expect(visCode).toBe(0);
      expect(audioCode).toBe(0);

      const verifySql = createBunSqliteAdapter(dbPath);
      const verifyRepo = createVaultRepository(verifySql);
      try {
        const finalRec = await verifyRepo.getRecording("rec-race");
        expect(finalRec.ok).toBe(true);
        if (finalRec.ok) {
          expect(finalRec.value.policy).toEqual({
            inference: { audio: "LocalOnly", text: "LocalOnly" },
            visibility: "HubMcpOnly",
          });
        }
      } finally {
        verifySql.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("M8: deleting a recording demotes unshared blobs to Verified while keeping shared blobs Referenced", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cominutes-cli-m8-"));
    const dbPath = join(dir, "vault.sqlite");
    const sql = createBunSqliteAdapter(dbPath);
    const repo = createVaultRepository(sql);
    await repo.initialize();

    try {
      const crypto = createNodeCryptoAdapter();
      const fsAdapter = createBunBlobFsAdapter(dir);
      let seq = 0;
      const blobStore = createBlobStore({
        fs: fsAdapter,
        hash: crypto,
        nextTempName: () => `m8-tmp-${++seq}`,
      });

      const unshared = await blobStore.putBlob({
        chunks: [new TextEncoder().encode("OggS-unshared-audio-track")],
      });
      const shared = await blobStore.putBlob({
        chunks: [new TextEncoder().encode("OggS-shared-system-track")],
      });
      if (!unshared.ok || !shared.ok) {
        throw new Error("Failed to seed M8 blobs");
      }

      await repo.recordBlob(unshared.value, 1_700_000_000_000);
      await repo.recordBlob(shared.value, 1_700_000_000_000);

      await repo.createRecording({
        recordingId: "rec-m8-1",
        title: "First recording",
        source: "desktop_macos",
        durationMs: 15_000,
        createdAtMs: 1_700_000_000_000,
      });
      await repo.createRecording({
        recordingId: "rec-m8-2",
        title: "Second recording",
        source: "desktop_macos",
        durationMs: 15_000,
        createdAtMs: 1_700_000_001_000,
      });

      await repo.attachTrack({
        recordingId: "rec-m8-1",
        trackRole: "local_mic",
        blobId: unshared.value.blobId,
      });
      await repo.attachTrack({
        recordingId: "rec-m8-1",
        trackRole: "system_audio",
        blobId: shared.value.blobId,
      });
      await repo.attachTrack({
        recordingId: "rec-m8-2",
        trackRole: "system_audio",
        blobId: shared.value.blobId,
      });

      const readStatus = async (
        blobId: string,
      ): Promise<string | undefined> => {
        const row = await sql.get(
          `SELECT status FROM blobs WHERE blob_id = ?`,
          [blobId],
        );
        if (!row.ok || row.value === undefined) return undefined;
        const st = row.value["status"];
        return typeof st === "string" ? st : undefined;
      };

      expect(await readStatus(unshared.value.blobId)).toBe("Referenced");
      expect(await readStatus(shared.value.blobId)).toBe("Referenced");

      const del1 = await execCli(
        ["delete", "rec-m8-1", "--confirm", "--json"],
        sql,
        repo,
      );
      expect(del1.exitCode).toBe(0);

      const tracksAfterDel1 = await sql.all(
        `SELECT track_role FROM recording_tracks WHERE recording_id = ?`,
        ["rec-m8-1"],
      );
      expect(tracksAfterDel1.ok).toBe(true);
      if (tracksAfterDel1.ok) {
        expect(tracksAfterDel1.value.length).toBe(0);
      }

      expect(await readStatus(unshared.value.blobId)).toBe("Verified");
      expect(await readStatus(shared.value.blobId)).toBe("Referenced");

      const del2 = await execCli(
        ["delete", "rec-m8-2", "--confirm", "--json"],
        sql,
        repo,
      );
      expect(del2.exitCode).toBe(0);
      expect(await readStatus(shared.value.blobId)).toBe("Verified");
    } finally {
      sql.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("M7: parses --help and --version before opening vault and emits structured JSON errors on bad vault paths", async () => {
    const binPath = join(import.meta.dir, "..", "src", "bin.ts");

    const helpProc = Bun.spawn(
      ["bun", binPath, "--vault", "/dev/null/vault", "--help"],
      { stdout: "pipe", stderr: "pipe" },
    );
    const helpCode = await helpProc.exited;
    const helpOut = await new Response(helpProc.stdout).text();
    const helpErr = await new Response(helpProc.stderr).text();
    expect(helpCode).toBe(0);
    expect(helpOut).toContain("cominutes");
    expect(helpErr).toBe("");

    const versionProc = Bun.spawn(
      ["bun", binPath, "--vault", "/dev/null/vault", "--version"],
      { stdout: "pipe", stderr: "pipe" },
    );
    const versionCode = await versionProc.exited;
    const versionOut = await new Response(versionProc.stdout).text();
    expect(versionCode).toBe(0);
    expect(versionOut.trim().length).toBeGreaterThan(0);

    const badVaultProc = Bun.spawn(
      ["bun", binPath, "--vault", "/dev/null/vault", "list", "--json"],
      { stdout: "pipe", stderr: "pipe" },
    );
    const badVaultCode = await badVaultProc.exited;
    const badVaultErr = await new Response(badVaultProc.stderr).text();
    expect(badVaultCode).toBe(1);
    const parsedErr: unknown = JSON.parse(badVaultErr);
    expect(isRecord(parsedErr)).toBe(true);
    if (isRecord(parsedErr)) {
      expect(parsedErr["ok"]).toBe(false);
      expect(typeof parsedErr["code"]).toBe("string");
      expect(typeof parsedErr["message"]).toBe("string");
    }
  });

  test("H4: supports import plaud and deterministic export with hostedServicesEnabled false", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cominutes-cli-h4-"));
    const vaultDir = join(dir, "vault");
    const exportDir1 = join(dir, "exported-vault-1");
    const exportDir2 = join(dir, "exported-vault-2");
    const validPlaudFile = join(dir, "sample-plaud.opus");
    const invalidPlaudFile = join(dir, "invalid.bin");
    const binPath = join(import.meta.dir, "..", "src", "bin.ts");
    const sampleBytes = makeSilentOggOpus(3000);

    try {
      await Bun.write(validPlaudFile, sampleBytes);
      await Bun.write(
        invalidPlaudFile,
        new TextEncoder().encode("NOT-OGG-DATA"),
      );

      const badImport = Bun.spawn(
        [
          "bun",
          binPath,
          "--vault",
          vaultDir,
          "import",
          "plaud",
          invalidPlaudFile,
          "--json",
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      expect(await badImport.exited).toBe(1);

      const goodImport = Bun.spawn(
        [
          "bun",
          binPath,
          "--vault",
          vaultDir,
          "import",
          "plaud",
          validPlaudFile,
          "--title",
          "Field Note",
          "--json",
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      expect(await goodImport.exited).toBe(0);
      const importParsed = parseWireImportPlaudResponse(
        JSON.parse(await new Response(goodImport.stdout).text()),
      );
      expect(importParsed.ok).toBe(true);
      if (!importParsed.ok) return;
      expect(importParsed.value.source).toBe("plaud_note");
      expect(importParsed.value.title).toBe("Field Note");
      expect(importParsed.value.trackRole).toBe("plaud_mixed");
      expect(importParsed.value.byteLength).toBe(sampleBytes.byteLength);

      const listProc = Bun.spawn(
        ["bun", binPath, "--vault", vaultDir, "list", "--json"],
        { stdout: "pipe", stderr: "pipe" },
      );
      expect(await listProc.exited).toBe(0);
      const listParsed = parseWireListRecordingsResponse(
        JSON.parse(await new Response(listProc.stdout).text()),
      );
      expect(listParsed.ok).toBe(true);
      if (listParsed.ok) {
        expect(listParsed.value.recordings.length).toBe(1);
      }

      const showProc = Bun.spawn(
        [
          "bun",
          binPath,
          "--vault",
          vaultDir,
          "show",
          importParsed.value.recordingId,
          "--json",
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      expect(await showProc.exited).toBe(0);
      const showParsed = parseWireGetRecordingResponse(
        JSON.parse(await new Response(showProc.stdout).text()),
      );
      expect(showParsed.ok).toBe(true);

      const searchProc = Bun.spawn(
        ["bun", binPath, "--vault", vaultDir, "search", "field", "--json"],
        { stdout: "pipe", stderr: "pipe" },
      );
      expect(await searchProc.exited).toBe(0);
      const searchParsed = parseWireSearchTranscriptsResponse(
        JSON.parse(await new Response(searchProc.stdout).text()),
      );
      expect(searchParsed.ok).toBe(true);

      const policyProc = Bun.spawn(
        [
          "bun",
          binPath,
          "--vault",
          vaultDir,
          "policy",
          importParsed.value.recordingId,
          "--visibility",
          "HubMcpOnly",
          "--json",
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      expect(await policyProc.exited).toBe(0);
      const policyParsed = parseWireUpdateRecordingPolicyResponse(
        JSON.parse(await new Response(policyProc.stdout).text()),
      );
      expect(policyParsed.ok).toBe(true);

      const exportProc1 = Bun.spawn(
        [
          "bun",
          binPath,
          "--vault",
          vaultDir,
          "export",
          "--out",
          exportDir1,
          "--json",
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      expect(await exportProc1.exited).toBe(0);
      const export1 = parseWireExportVaultResponse(
        JSON.parse(await new Response(exportProc1.stdout).text()),
      );
      expect(export1.ok).toBe(true);
      if (!export1.ok) return;
      expect(export1.value.hostedServicesEnabled).toBe(false);
      expect(export1.value.recordingCount).toBe(1);
      expect(export1.value.blobCount).toBe(1);

      const exportProc2 = Bun.spawn(
        [
          "bun",
          binPath,
          "--vault",
          vaultDir,
          "export",
          "--out",
          exportDir2,
          "--json",
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      expect(await exportProc2.exited).toBe(0);
      const export2 = parseWireExportVaultResponse(
        JSON.parse(await new Response(exportProc2.stdout).text()),
      );
      expect(export2.ok).toBe(true);
      if (!export2.ok) return;

      const rawArchive1 = await Bun.file(export1.value.manifestPath).text();
      const rawArchive2 = await Bun.file(export2.value.manifestPath).text();
      const parsedArchive1 = parseVaultArchive(rawArchive1);
      const parsedArchive2 = parseVaultArchive(rawArchive2);
      expect(parsedArchive1.ok).toBe(true);
      expect(parsedArchive2.ok).toBe(true);
      if (parsedArchive1.ok && parsedArchive2.ok) {
        expect(parsedArchive1.value.hostedServicesEnabled).toBe(false);
        expect(export1.value.manifestSha256).toBe(
          parsedArchive1.value.manifest.contentSha256,
        );
        expect(export2.value.manifestSha256).toBe(
          parsedArchive2.value.manifest.contentSha256,
        );
        expect(parsedArchive2.value.payload).toEqual(
          parsedArchive1.value.payload,
        );
        const firstBlob = parsedArchive1.value.payload.blobs[0];
        expect(firstBlob).toBeDefined();
        if (firstBlob !== undefined) {
          const decodedBytes = new Uint8Array(
            Buffer.from(firstBlob.bytesBase64, "base64"),
          );
          expect(decodedBytes).toEqual(sampleBytes);
        }
      }

      const deleteProc = Bun.spawn(
        [
          "bun",
          binPath,
          "--vault",
          vaultDir,
          "delete",
          importParsed.value.recordingId,
          "--confirm",
          "--json",
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      expect(await deleteProc.exited).toBe(0);
      const deleteParsed = parseWireDeleteRecordingResponse(
        JSON.parse(await new Response(deleteProc.stdout).text()),
      );
      expect(deleteParsed.ok).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("H4: rejects truncated OggSx and bad CRC, imports 3-second RFC 7845 Ogg Opus with durationMs 3000 and no fabricated peaks", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cominutes-cli-opus-"));
    const vaultDir = join(dir, "vault");
    const fakeOgg = join(dir, "fake.opus");
    const badCrcOgg = join(dir, "bad-crc.opus");
    const validOgg = join(dir, "silent-3s.opus");
    const binPath = join(import.meta.dir, "..", "src", "bin.ts");

    try {
      await Bun.write(fakeOgg, new TextEncoder().encode("OggSx"));
      const validBytes = makeSilentOggOpus(3000);
      await Bun.write(validOgg, validBytes);
      const corrupted = new Uint8Array(validBytes);
      corrupted[corrupted.byteLength - 1] =
        (corrupted[corrupted.byteLength - 1] ?? 0) ^ 0xff;
      await Bun.write(badCrcOgg, corrupted);

      const fakeRes = Bun.spawn(
        [
          "bun",
          binPath,
          "--vault",
          vaultDir,
          "import",
          "plaud",
          fakeOgg,
          "--json",
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      expect(await fakeRes.exited).toBe(1);

      const badCrcRes = Bun.spawn(
        [
          "bun",
          binPath,
          "--vault",
          vaultDir,
          "import",
          "plaud",
          badCrcOgg,
          "--json",
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      expect(await badCrcRes.exited).toBe(1);

      const validRes = Bun.spawn(
        [
          "bun",
          binPath,
          "--vault",
          vaultDir,
          "import",
          "plaud",
          validOgg,
          "--title",
          "Silent Three Seconds",
          "--json",
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      expect(await validRes.exited).toBe(0);
      const imported = parseWireImportPlaudResponse(
        JSON.parse(await new Response(validRes.stdout).text()),
      );
      expect(imported.ok).toBe(true);
      if (!imported.ok) return;

      const showRes = Bun.spawn(
        [
          "bun",
          binPath,
          "--vault",
          vaultDir,
          "show",
          imported.value.recordingId,
          "--json",
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      expect(await showRes.exited).toBe(0);
      const shown = parseWireGetRecordingResponse(
        JSON.parse(await new Response(showRes.stdout).text()),
      );
      expect(shown.ok).toBe(true);
      if (!shown.ok) return;
      expect(shown.value.recording.durationMs).toBe(3000);
      expect(shown.value.recording.tracks[0]?.hasWaveformPeaks).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("N1: CLI export reads all tables inside one SQLite snapshot transaction so concurrent inserts never tear recordings and tracks", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cominutes-cli-n1-"));
    const exportDir = join(dir, "export");
    const dbPath = join(dir, "vault.sqlite");
    const readerSql = createBunSqliteAdapter(dbPath);
    const readerRepo = createVaultRepository(readerSql);

    try {
      await readerRepo.initialize();

      const crypto = createNodeCryptoAdapter();
      const fsAdapter = createBunBlobFsAdapter(dir);
      let seq = 0;
      const blobStore = createBlobStore({
        fs: fsAdapter,
        hash: crypto,
        nextTempName: () => `n1-tmp-${++seq}`,
      });

      const blobA = await blobStore.putBlob({
        chunks: [makeSilentOggOpus(1000)],
      });
      const blobB = await blobStore.putBlob({
        chunks: [makeSilentOggOpus(2000)],
      });
      if (!blobA.ok || !blobB.ok) throw new Error("Failed to seed N1 blobs");
      await readerRepo.recordBlob(blobA.value, 1_700_000_000_000);
      await readerRepo.createRecording({
        recordingId: "rec-a",
        title: "Recording A",
        source: "desktop_macos",
        durationMs: 1000,
        createdAtMs: 1_700_000_000_000,
      });
      await readerRepo.attachTrack({
        recordingId: "rec-a",
        trackRole: "local_mic",
        blobId: blobA.value.blobId,
      });

      let injected = false;
      let releaseWrite: (() => void) | undefined;
      const writeTrigger = new Promise<void>((resolve) => {
        releaseWrite = resolve;
      });
      const concurrentWrite = (async () => {
        await writeTrigger;
        await readerRepo.recordBlob(blobB.value, 1_700_000_005_000);
        await readerRepo.createRecording({
          recordingId: "rec-b",
          title: "Recording B",
          source: "desktop_macos",
          durationMs: 2000,
          createdAtMs: 1_700_000_005_000,
        });
        await readerRepo.attachTrack({
          recordingId: "rec-b",
          trackRole: "local_mic",
          blobId: blobB.value.blobId,
        });
      })();

      const interleavedSql: CliDeps["sql"] = {
        ...readerSql,
        transaction(fn) {
          return readerSql.transaction((tx) =>
            fn({
              ...tx,
              async all(query, params) {
                const res = await tx.all(query, params);
                if (!injected && query.includes("FROM recordings")) {
                  injected = true;
                  releaseWrite?.();
                }
                return res;
              },
            }),
          );
        },
      };
      const interleavedRepo = createVaultRepository(interleavedSql);

      let out = "";
      let errOut = "";
      const res = await runCli(["export", "--out", exportDir, "--json"], {
        sql: interleavedSql,
        repo: interleavedRepo,
        nowMs: () => 1_700_000_010_000,
        stdout: (chunk) => {
          out += chunk;
        },
        stderr: (chunk) => {
          errOut += chunk;
        },
        vaultDir: dir,
        hash: crypto,
      });
      await concurrentWrite;
      expect(errOut).toBe("");
      expect(res.exitCode).toBe(0);
      expect(injected).toBe(true);

      const parsed = parseWireExportVaultResponse(JSON.parse(out));
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) return;

      const rawArchive = await Bun.file(parsed.value.manifestPath).text();
      const archiveRes = parseVaultArchive(rawArchive);
      expect(archiveRes.ok).toBe(true);
      if (!archiveRes.ok) return;

      const recordings = archiveRes.value.payload.recordings;
      const recIds = new Set(recordings.map((item) => item.recordingId));
      const tracks = recordings.flatMap((item) => item.tracks);
      for (const track of tracks) {
        expect(recIds.has(track.recordingId)).toBe(true);
      }
      expect([...recIds]).toEqual(["rec-a"]);
      expect(tracks.length).toBe(1);
    } finally {
      readerSql.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("N2: CLI export fails with structured error when blobs exist but neither vaultDir nor readBlob is supplied", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cominutes-cli-n2-"));
    const exportDir = join(dir, "export");
    const { sql, repo } = await seedVault(dir);

    try {
      let out = "";
      let errOut = "";
      const res = await runCli(["export", "--out", exportDir, "--json"], {
        sql,
        repo,
        nowMs: () => 1_700_000_500_000,
        stdout: (chunk) => {
          out += chunk;
        },
        stderr: (chunk) => {
          errOut += chunk;
        },
        hash: createNodeCryptoAdapter(),
      });

      expect(res.exitCode).toBe(1);
      expect(out).toBe("");
      const parsedErr: unknown = JSON.parse(errOut);
      expect(isRecord(parsedErr)).toBe(true);
      if (isRecord(parsedErr)) {
        expect(parsedErr["ok"]).toBe(false);
        expect(parsedErr["code"]).toBe("invalid_input");
        expect(typeof parsedErr["message"]).toBe("string");
      }
      expect(await Bun.file(join(exportDir, "manifest.json")).exists()).toBe(
        false,
      );
    } finally {
      sql.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("H4: supports waveform and update metadata CLI commands for 9/9 CapabilityContract parity", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cominutes-cli-parity9-"));
    const { sql, repo } = await seedVault(dir);

    try {
      const waveRes = await execCli(
        ["waveform", "rec-001", "--json"],
        sql,
        repo,
      );
      expect(waveRes.exitCode).toBe(0);
      const waveParsed = parseWireGetWaveformPeaksResponse(
        JSON.parse(waveRes.stdout),
      );
      expect(waveParsed.ok).toBe(true);
      if (waveParsed.ok) {
        expect(waveParsed.value.recordingId).toBe("rec-001");
        expect(waveParsed.value.tracks.length).toBe(1);
        expect(waveParsed.value.tracks[0]?.waveformPeaks?.bucketCount).toBe(4);
      }

      const updateRes = await execCli(
        ["update", "rec-001", "--title", "Renamed Design Sync", "--json"],
        sql,
        repo,
      );
      expect(updateRes.exitCode).toBe(0);
      const updateParsed = parseWireUpdateRecordingMetadataResponse(
        JSON.parse(updateRes.stdout),
      );
      expect(updateParsed.ok).toBe(true);
      if (updateParsed.ok) {
        expect(updateParsed.value.recordingId).toBe("rec-001");
        expect(updateParsed.value.title).toBe("Renamed Design Sync");
      }

      const reloaded = await repo.getRecording("rec-001");
      expect(reloaded.ok).toBe(true);
      if (reloaded.ok) {
        expect(reloaded.value.title).toBe("Renamed Design Sync");
      }
    } finally {
      sql.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("H4: rejects headers-only Opus, honors 1-second granule origin, rejects inflated 1-frame and invalid Opus framing, and supports multiplexed Ogg streams", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cominutes-cli-opus-r3-"));
    const vaultDir = join(dir, "vault");
    const binPath = join(import.meta.dir, "..", "src", "bin.ts");
    const { head, tags } = makeOpusHeaders(312);
    const serial = 0x22334455;
    const silentFrame = new Uint8Array([0xf8, 0xff, 0xfe]);

    const headersOnly = concatBytes([
      makeOggPage({
        headerType: 0x02,
        granule: 0n,
        serial,
        seq: 0,
        packets: [head],
      }),
      makeOggPage({
        headerType: 0x04,
        granule: 0n,
        serial,
        seq: 1,
        packets: [tags],
      }),
    ]);

    const offset3s = makeSilentOggOpus(3000, { granuleOrigin: 48_000n });

    const inflatedSingleFrame = concatBytes([
      makeOggPage({
        headerType: 0x02,
        granule: 0n,
        serial,
        seq: 0,
        packets: [head],
      }),
      makeOggPage({
        headerType: 0x00,
        granule: 0n,
        serial,
        seq: 1,
        packets: [tags],
      }),
      makeOggPage({
        headerType: 0x04,
        granule: 144_312n,
        serial,
        seq: 2,
        packets: [silentFrame],
      }),
    ]);

    const inflatedJumpTwoPages = concatBytes([
      makeOggPage({
        headerType: 0x02,
        granule: 0n,
        serial,
        seq: 0,
        packets: [head],
      }),
      makeOggPage({
        headerType: 0x00,
        granule: 0n,
        serial,
        seq: 1,
        packets: [tags],
      }),
      makeOggPage({
        headerType: 0x00,
        granule: 960n,
        serial,
        seq: 2,
        packets: [silentFrame],
      }),
      makeOggPage({
        headerType: 0x04,
        granule: 144_312n,
        serial,
        seq: 3,
        packets: [silentFrame],
      }),
    ]);

    const multiplexed3s = makeSilentOggOpus(3000, { withSidecarStream: true });

    try {
      const headersPath = join(dir, "headers-only.opus");
      const offsetPath = join(dir, "offset-3s.opus");
      const inflated1Path = join(dir, "inflated-1frame.opus");
      const inflated2Path = join(dir, "inflated-jump.opus");
      const muxPath = join(dir, "mux-3s.opus");

      await Bun.write(headersPath, headersOnly);
      await Bun.write(offsetPath, offset3s);
      await Bun.write(inflated1Path, inflatedSingleFrame);
      await Bun.write(inflated2Path, inflatedJumpTwoPages);
      await Bun.write(muxPath, multiplexed3s);

      const headersRes = Bun.spawn(
        [
          "bun",
          binPath,
          "--vault",
          vaultDir,
          "import",
          "plaud",
          headersPath,
          "--json",
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      expect(await headersRes.exited).toBe(1);

      const jumpRes = Bun.spawn(
        [
          "bun",
          binPath,
          "--vault",
          vaultDir,
          "import",
          "plaud",
          inflated2Path,
          "--json",
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      expect(await jumpRes.exited).toBe(1);

      const singleRes = Bun.spawn(
        [
          "bun",
          binPath,
          "--vault",
          vaultDir,
          "import",
          "plaud",
          inflated1Path,
          "--json",
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      expect(await singleRes.exited).toBe(1);
      expect(parseOggOpusStream(inflatedSingleFrame).ok).toBe(false);

      expect(parseOpusPacketSamples(new Uint8Array([0xfa, 0xff])).ok).toBe(
        false,
      );
      expect(
        parseOpusPacketSamples(new Uint8Array([0xfb, 0x06, 0xff])).ok,
      ).toBe(false);
      expect(
        parseOpusPacketSamples(new Uint8Array([0xfb, 0x41, 0xff])).ok,
      ).toBe(false);
      expect(
        parseOpusPacketSamples(new Uint8Array([0xfb, 0x82, 0xff])).ok,
      ).toBe(false);
      expect(
        parseOpusPacketSamples(new Uint8Array([0xfb, 0x02, 0x00, 0x00])),
      ).toEqual({ ok: true, value: 1920 });
      expect(
        parseOpusPacketSamples(new Uint8Array([0xfa, 0x01, 0x00, 0x00])),
      ).toEqual({ ok: true, value: 1920 });

      const code0Over = new Uint8Array(1 + 1276);
      code0Over[0] = 0xf8;
      expect(parseOpusPacketSamples(code0Over).ok).toBe(false);
      const code0Max = new Uint8Array(1 + 1275);
      code0Max[0] = 0xf8;
      expect(parseOpusPacketSamples(code0Max)).toEqual({
        ok: true,
        value: 960,
      });

      const code1Over = new Uint8Array(1 + 2 * 1276);
      code1Over[0] = 0xf9;
      expect(parseOpusPacketSamples(code1Over).ok).toBe(false);
      const code1Max = new Uint8Array(1 + 2 * 1275);
      code1Max[0] = 0xf9;
      expect(parseOpusPacketSamples(code1Max)).toEqual({
        ok: true,
        value: 1920,
      });

      const code2Over = new Uint8Array(2 + 1 + 1276);
      code2Over[0] = 0xfa;
      code2Over[1] = 1;
      expect(parseOpusPacketSamples(code2Over).ok).toBe(false);
      const code2Max = new Uint8Array(2 + 1 + 1275);
      code2Max[0] = 0xfa;
      code2Max[1] = 1;
      expect(parseOpusPacketSamples(code2Max)).toEqual({
        ok: true,
        value: 1920,
      });

      const code3CbrOver = new Uint8Array(2 + 2 * 1276);
      code3CbrOver[0] = 0xfb;
      code3CbrOver[1] = 0x02;
      expect(parseOpusPacketSamples(code3CbrOver).ok).toBe(false);
      const code3CbrMax = new Uint8Array(2 + 2 * 1275);
      code3CbrMax[0] = 0xfb;
      code3CbrMax[1] = 0x02;
      expect(parseOpusPacketSamples(code3CbrMax)).toEqual({
        ok: true,
        value: 1920,
      });

      const code3VbrPadOver = new Uint8Array(4 + 1 + 1276 + 4);
      code3VbrPadOver[0] = 0xfb;
      code3VbrPadOver[1] = 0xc2;
      code3VbrPadOver[2] = 4;
      code3VbrPadOver[3] = 1;
      expect(parseOpusPacketSamples(code3VbrPadOver).ok).toBe(false);
      const code3VbrPadMax = new Uint8Array(4 + 1 + 1275 + 4);
      code3VbrPadMax[0] = 0xfb;
      code3VbrPadMax[1] = 0xc2;
      code3VbrPadMax[2] = 4;
      code3VbrPadMax[3] = 1;
      expect(parseOpusPacketSamples(code3VbrPadMax)).toEqual({
        ok: true,
        value: 1920,
      });

      const unevenGranuleStream = concatBytes([
        makeOggPage({
          headerType: 0x02,
          granule: 0n,
          serial,
          seq: 0,
          packets: [head],
        }),
        makeOggPage({
          headerType: 0x00,
          granule: 0n,
          serial,
          seq: 1,
          packets: [tags],
        }),
        makeOggPage({
          headerType: 0x00,
          granule: 960n,
          serial,
          seq: 2,
          packets: [silentFrame],
        }),
        makeOggPage({
          headerType: 0x00,
          granule: 1440n,
          serial,
          seq: 3,
          packets: [silentFrame],
        }),
        makeOggPage({
          headerType: 0x04,
          granule: 2880n,
          serial,
          seq: 4,
          packets: [silentFrame],
        }),
      ]);
      expect(parseOggOpusStream(unevenGranuleStream).ok).toBe(false);

      const negMidGranuleStream = concatBytes([
        makeOggPage({
          headerType: 0x02,
          granule: 0n,
          serial,
          seq: 0,
          packets: [head],
        }),
        makeOggPage({
          headerType: 0x00,
          granule: 0n,
          serial,
          seq: 1,
          packets: [tags],
        }),
        makeOggPage({
          headerType: 0x00,
          granule: 960n,
          serial,
          seq: 2,
          packets: [silentFrame],
        }),
        makeOggPage({
          headerType: 0x00,
          granule: -1n,
          serial,
          seq: 3,
          packets: [silentFrame],
        }),
        makeOggPage({
          headerType: 0x04,
          granule: 2880n,
          serial,
          seq: 4,
          packets: [silentFrame],
        }),
      ]);
      expect(parseOggOpusStream(negMidGranuleStream).ok).toBe(false);

      const negEosGranuleStream = concatBytes([
        makeOggPage({
          headerType: 0x02,
          granule: 0n,
          serial,
          seq: 0,
          packets: [head],
        }),
        makeOggPage({
          headerType: 0x00,
          granule: 0n,
          serial,
          seq: 1,
          packets: [tags],
        }),
        makeOggPage({
          headerType: 0x00,
          granule: 960n,
          serial,
          seq: 2,
          packets: [silentFrame],
        }),
        makeOggPage({
          headerType: 0x00,
          granule: 1920n,
          serial,
          seq: 3,
          packets: [silentFrame],
        }),
        makeOggPage({
          headerType: 0x04,
          granule: -1n,
          serial,
          seq: 4,
          packets: [silentFrame],
        }),
      ]);
      expect(parseOggOpusStream(negEosGranuleStream).ok).toBe(false);

      const continuedPacket = new Uint8Array(300);
      continuedPacket[0] = 0xf8;
      const makeRawLacedPage = (
        headerType: number,
        granule: bigint,
        seq: number,
        laces: readonly number[],
        body: Uint8Array,
      ): Uint8Array => {
        const page = new Uint8Array(27 + laces.length + body.byteLength);
        const view = new DataView(page.buffer);
        page.set([0x4f, 0x67, 0x67, 0x53], 0);
        page[4] = 0;
        page[5] = headerType;
        view.setBigInt64(6, granule, true);
        view.setUint32(14, serial, true);
        view.setUint32(18, seq, true);
        view.setUint32(22, 0, true);
        page[26] = laces.length;
        page.set(laces, 27);
        page.set(body, 27 + laces.length);
        view.setUint32(22, oggCrc32(page), true);
        return page;
      };
      const continuedStream = concatBytes([
        makeOggPage({
          headerType: 0x02,
          granule: 0n,
          serial,
          seq: 0,
          packets: [head],
        }),
        makeOggPage({
          headerType: 0x00,
          granule: 0n,
          serial,
          seq: 1,
          packets: [tags],
        }),
        makeRawLacedPage(0x00, -1n, 2, [255], continuedPacket.subarray(0, 255)),
        makeRawLacedPage(0x05, 960n, 3, [45], continuedPacket.subarray(255)),
      ]);
      expect(parseOggOpusStream(continuedStream)).toEqual({
        ok: true,
        value: {
          version: 1,
          channels: 1,
          preSkip: 312,
          inputSampleRate: 48_000,
          pageCount: 4,
          audioPacketCount: 1,
          totalAudioSamples: 960n,
          granuleOrigin: 0n,
          finalGranule: 960n,
          durationMs: 14,
        },
      });

      expect(parseOggOpusStream(offset3s)).toEqual({
        ok: true,
        value: {
          version: 1,
          channels: 1,
          preSkip: 312,
          inputSampleRate: 48_000,
          pageCount: 6,
          audioPacketCount: 151,
          totalAudioSamples: 144_960n,
          granuleOrigin: 48_000n,
          finalGranule: 192_312n,
          durationMs: 3000,
        },
      });

      expect(parseOggOpusStream(multiplexed3s)).toEqual({
        ok: true,
        value: {
          version: 1,
          channels: 1,
          preSkip: 312,
          inputSampleRate: 48_000,
          pageCount: 6,
          audioPacketCount: 151,
          totalAudioSamples: 144_960n,
          granuleOrigin: 0n,
          finalGranule: 144_312n,
          durationMs: 3000,
        },
      });

      const stereo1s = makeSilentOggOpus(1000, {
        channels: 2,
        inputSampleRate: 44_100,
        preSkip: 384,
      });
      expect(parseOggOpusStream(stereo1s)).toEqual({
        ok: true,
        value: {
          version: 1,
          channels: 2,
          preSkip: 384,
          inputSampleRate: 44_100,
          pageCount: 4,
          audioPacketCount: 51,
          totalAudioSamples: 48_960n,
          granuleOrigin: 0n,
          finalGranule: 48_384n,
          durationMs: 1000,
        },
      });

      const emptyNegGranuleStream = concatBytes([
        makeOggPage({
          headerType: 0x02,
          granule: 0n,
          serial,
          seq: 0,
          packets: [head],
        }),
        makeOggPage({
          headerType: 0x00,
          granule: 0n,
          serial,
          seq: 1,
          packets: [tags],
        }),
        makeOggPage({
          headerType: 0x00,
          granule: 960n,
          serial,
          seq: 2,
          packets: [silentFrame],
        }),
        makeRawLacedPage(0x00, -1n, 3, [], new Uint8Array(0)),
        makeOggPage({
          headerType: 0x04,
          granule: 1920n,
          serial,
          seq: 4,
          packets: [silentFrame],
        }),
      ]);
      expect(parseOggOpusStream(emptyNegGranuleStream).ok).toBe(false);

      const offsetRes = Bun.spawn(
        [
          "bun",
          binPath,
          "--vault",
          vaultDir,
          "import",
          "plaud",
          offsetPath,
          "--title",
          "Offset Stream",
          "--json",
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      expect(await offsetRes.exited).toBe(0);
      const offsetImport = parseWireImportPlaudResponse(
        JSON.parse(await new Response(offsetRes.stdout).text()),
      );
      expect(offsetImport.ok).toBe(true);
      if (offsetImport.ok) {
        const showOffset = Bun.spawn(
          [
            "bun",
            binPath,
            "--vault",
            vaultDir,
            "show",
            offsetImport.value.recordingId,
            "--json",
          ],
          { stdout: "pipe", stderr: "pipe" },
        );
        expect(await showOffset.exited).toBe(0);
        const shownOffset = parseWireGetRecordingResponse(
          JSON.parse(await new Response(showOffset.stdout).text()),
        );
        expect(shownOffset.ok).toBe(true);
        if (shownOffset.ok) {
          expect(shownOffset.value.recording.durationMs).toBe(3000);
        }
      }

      const muxRes = Bun.spawn(
        [
          "bun",
          binPath,
          "--vault",
          vaultDir,
          "import",
          "plaud",
          muxPath,
          "--title",
          "Multiplexed Stream",
          "--json",
        ],
        { stdout: "pipe", stderr: "pipe" },
      );
      expect(await muxRes.exited).toBe(0);
      const muxImport = parseWireImportPlaudResponse(
        JSON.parse(await new Response(muxRes.stdout).text()),
      );
      expect(muxImport.ok).toBe(true);
      if (muxImport.ok) {
        const showMux = Bun.spawn(
          [
            "bun",
            binPath,
            "--vault",
            vaultDir,
            "show",
            muxImport.value.recordingId,
            "--json",
          ],
          { stdout: "pipe", stderr: "pipe" },
        );
        expect(await showMux.exited).toBe(0);
        const shownMux = parseWireGetRecordingResponse(
          JSON.parse(await new Response(showMux.stdout).text()),
        );
        expect(shownMux.ok).toBe(true);
        if (shownMux.ok) {
          expect(shownMux.value.recording.durationMs).toBe(3000);
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("F1: CLI policy downgrade and confirmed delete atomically block worker queue leases and authorized input", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cominutes-cli-f1-"));
    const dbPath = join(dir, "vault.sqlite");
    const sql = createBunSqliteAdapter(dbPath);
    const repo = createVaultRepository(sql);
    const queue = createSqliteQueueCoordinator(sql);

    try {
      expect((await repo.initialize()).ok).toBe(true);
      expect((await queue.initialize(1)).ok).toBe(true);

      const cloudWorkerId = parseWorkerId("worker-cloud-f1");
      const localWorkerId = parseWorkerId("worker-local-f1");
      expect(cloudWorkerId.ok && localWorkerId.ok).toBe(true);
      if (!cloudWorkerId.ok || !localWorkerId.ok) return;

      const cloudWorker: WorkerRegistration = {
        workerId: cloudWorkerId.value,
        deviceId: "cloud-node-1",
        deviceClass: "cloud_api",
        locality: "cloud",
        isOwnerDevice: false,
        leaseTtlMs: 30_000,
        capabilities: {
          stages: ["Minutes"],
          providers: [
            {
              providerId: "cloud:openai",
              locality: "cloud",
              stages: ["Minutes"],
            },
          ],
        },
      };
      const localWorker: WorkerRegistration = {
        workerId: localWorkerId.value,
        deviceId: "owner-mac-1",
        deviceClass: "desktop_apple_silicon",
        locality: "local",
        isOwnerDevice: true,
        leaseTtlMs: 30_000,
        capabilities: {
          stages: ["Minutes"],
          providers: [
            {
              providerId: "local:ollama",
              locality: "local",
              stages: ["Minutes"],
            },
          ],
        },
      };

      const cloudTextPolicy = {
        inference: {
          audio: "LocalOnly" as const,
          text: "CloudAllowed" as const,
        },
        visibility: "HubMcpOnly" as const,
      };
      const makeMinutesInput = (recordingId: string) => ({
        stage: "Minutes" as const,
        recordingId,
        segments: [
          {
            segmentId: `seg-${recordingId}`,
            recordingId,
            trackRole: "local_mic" as const,
            speakerLabel: "Owner",
            startMs: 0,
            endMs: 1000,
            text: "Confidential board roadmap.",
          },
        ],
      });

      for (const recId of ["rec-gov-queued", "rec-gov-leased", "rec-gov-del"]) {
        expect(
          (
            await repo.createRecording({
              recordingId: recId,
              title: `Gov ${recId}`,
              source: "desktop_macos",
              policy: cloudTextPolicy,
              durationMs: 10_000,
              createdAtMs: 1_700_000_000_000,
            })
          ).ok,
        ).toBe(true);
      }

      expect(
        (
          await queue.enqueue(
            {
              jobId: "job-gov-leased",
              recordingId: "rec-gov-leased",
              stage: "Minutes",
              policy: cloudTextPolicy,
              policyVersion: 1,
              routing: { kind: "AnyEligible" },
              enqueuedAtMs: 1_700_000_000_000,
            },
            makeMinutesInput("rec-gov-leased"),
          )
        ).ok,
      ).toBe(true);

      const leasedBeforeDowngrade = await queue.leaseNext(
        cloudWorker,
        1_700_000_001_000,
      );
      expect(leasedBeforeDowngrade.ok).toBe(true);
      if (
        !leasedBeforeDowngrade.ok ||
        leasedBeforeDowngrade.value === undefined
      ) {
        throw new Error("Expected active cloud lease before downgrade");
      }
      const activeCloudLease = leasedBeforeDowngrade.value;

      expect(
        (
          await queue.enqueue(
            {
              jobId: "job-gov-queued",
              recordingId: "rec-gov-queued",
              stage: "Minutes",
              policy: cloudTextPolicy,
              policyVersion: 1,
              routing: { kind: "AnyEligible" },
              enqueuedAtMs: 1_700_000_002_000,
            },
            makeMinutesInput("rec-gov-queued"),
          )
        ).ok,
      ).toBe(true);

      const downgradeQueued = await execCli(
        ["policy", "rec-gov-queued", "--text", "LocalOnly", "--json"],
        sql,
        repo,
      );
      expect(downgradeQueued.exitCode).toBe(0);

      const cloudLeaseAfterDowngrade = await queue.leaseNext(
        cloudWorker,
        1_700_000_003_000,
      );
      expect(cloudLeaseAfterDowngrade).toEqual({ ok: true, value: undefined });

      const downgradeLeased = await execCli(
        ["policy", "rec-gov-leased", "--text", "LocalOnly", "--json"],
        sql,
        repo,
      );
      expect(downgradeLeased.exitCode).toBe(0);

      const inputAfterDowngrade = await queue.getAuthorizedJobInput(
        activeCloudLease.job.jobId,
        cloudWorker.workerId,
        activeCloudLease.epoch,
        activeCloudLease.fencingToken,
        1_700_000_004_000,
      );
      expect(inputAfterDowngrade.ok).toBe(false);

      const heartbeatAfterDowngrade = await queue.heartbeat(
        activeCloudLease.job.jobId,
        cloudWorker.workerId,
        activeCloudLease.epoch,
        activeCloudLease.fencingToken,
        1_700_000_004_000,
      );
      expect(heartbeatAfterDowngrade.ok).toBe(false);

      expect(
        (
          await queue.enqueue(
            {
              jobId: "job-del-leased",
              recordingId: "rec-gov-del",
              stage: "Minutes",
              policy: cloudTextPolicy,
              policyVersion: 1,
              routing: { kind: "AnyEligible" },
              enqueuedAtMs: 1_700_000_005_000,
            },
            makeMinutesInput("rec-gov-del"),
          )
        ).ok,
      ).toBe(true);
      const leasedBeforeDelete = await queue.leaseNext(
        cloudWorker,
        1_700_000_006_000,
      );
      expect(leasedBeforeDelete.ok).toBe(true);
      if (!leasedBeforeDelete.ok || leasedBeforeDelete.value === undefined) {
        throw new Error("Expected active lease before delete");
      }
      const activeDeleteLease = leasedBeforeDelete.value;

      expect(
        (
          await queue.enqueue(
            {
              jobId: "job-del-queued",
              recordingId: "rec-gov-del",
              stage: "Minutes",
              policy: cloudTextPolicy,
              policyVersion: 1,
              routing: { kind: "AnyEligible" },
              enqueuedAtMs: 1_700_000_007_000,
            },
            makeMinutesInput("rec-gov-del"),
          )
        ).ok,
      ).toBe(true);

      const deleted = await execCli(
        ["delete", "rec-gov-del", "--confirm", "--json"],
        sql,
        repo,
      );
      expect(deleted.exitCode).toBe(0);

      expect(await queue.leaseNext(cloudWorker, 1_700_000_008_000)).toEqual({
        ok: true,
        value: undefined,
      });
      const localLeaseAfterDel = await queue.leaseNext(
        localWorker,
        1_700_000_008_000,
      );
      expect(localLeaseAfterDel.ok).toBe(true);
      if (localLeaseAfterDel.ok && localLeaseAfterDel.value !== undefined) {
        expect(localLeaseAfterDel.value.job.recordingId).not.toBe(
          "rec-gov-del",
        );
      }

      const inputAfterDelete = await queue.getAuthorizedJobInput(
        activeDeleteLease.job.jobId,
        cloudWorker.workerId,
        activeDeleteLease.epoch,
        activeDeleteLease.fencingToken,
        1_700_000_009_000,
      );
      expect(inputAfterDelete.ok).toBe(false);

      const heartbeatAfterDelete = await queue.heartbeat(
        activeDeleteLease.job.jobId,
        cloudWorker.workerId,
        activeDeleteLease.epoch,
        activeDeleteLease.fencingToken,
        1_700_000_009_000,
      );
      expect(heartbeatAfterDelete.ok).toBe(false);
    } finally {
      sql.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("F2: confirmed CLI deletion persists a causal DeleteRecording tombstone that dominates CreateRecording after export and restore", async () => {
    const srcDir = mkdtempSync(join(tmpdir(), "cominutes-cli-f2-src-"));
    const dstDir = mkdtempSync(join(tmpdir(), "cominutes-cli-f2-dst-"));
    const srcSql = createBunSqliteAdapter(join(srcDir, "vault.sqlite"));
    const dstSql = createBunSqliteAdapter(join(dstDir, "vault.sqlite"));
    const crypto = createNodeCryptoAdapter();
    const srcRepo = createVaultRepository(srcSql, { hash: crypto });
    const dstRepo = createVaultRepository(dstSql, { hash: crypto });

    try {
      expect((await srcRepo.initialize()).ok).toBe(true);
      expect((await dstRepo.initialize()).ok).toBe(true);

      let seq = 0;
      const srcBlobStore = createBlobStore({
        fs: createBunBlobFsAdapter(srcDir),
        hash: crypto,
        nextTempName: () => `f2-src-${++seq}`,
      });
      const dstBlobStore = createBlobStore({
        fs: createBunBlobFsAdapter(dstDir),
        hash: crypto,
        nextTempName: () => `f2-dst-${++seq}`,
      });

      const kp = crypto.generateEd25519KeyPair();
      const devRes = await createPairedDevice({
        label: "Owner Mac",
        publicKeyHex: kp.publicKeyHex,
        createdAtMs: 1_700_000_000_000,
        hash: crypto,
      });
      expect(devRes.ok).toBe(true);
      if (!devRes.ok) return;
      expect((await srcRepo.registerDevice(devRes.value)).ok).toBe(true);

      expect(
        (
          await srcRepo.createRecording({
            recordingId: "rec-tombstone-1",
            title: "Will Be Deleted",
            source: "desktop_macos",
            durationMs: 12_000,
            createdAtMs: 1_700_000_000_000,
          })
        ).ok,
      ).toBe(true);

      const createOpId = makeOpId(devRes.value.deviceId, 1);
      const createHlcRes = createHlc(
        devRes.value.deviceId,
        1_700_000_000_000,
        0,
      );
      expect(createOpId.ok && createHlcRes.ok).toBe(true);
      if (!createOpId.ok || !createHlcRes.ok) return;

      const createOp: CreateRecordingOp = {
        kind: "CreateRecording",
        opId: createOpId.value,
        hlc: createHlcRes.value,
        deps: [],
        recordingId: "rec-tombstone-1",
        title: "Will Be Deleted",
        source: "desktop_macos",
        policy: DEFAULT_RECORDING_POLICY,
        durationMs: 12_000,
        createdAtMs: 1_700_000_000_000,
      };
      expect((await srcRepo.appendSyncOp(createOp)).ok).toBe(true);

      const delRes = await execCli(
        ["delete", "rec-tombstone-1", "--confirm", "--json"],
        srcSql,
        srcRepo,
      );
      expect(delRes.exitCode).toBe(0);

      const exported = await exportVault({
        blobStore: srcBlobStore,
        repository: srcRepo,
        hash: crypto,
        exportedAtMs: 1_700_000_500_000,
      });
      expect(exported.ok).toBe(true);
      if (!exported.ok) return;

      const restored = await restoreVaultFromJson(
        serializeVaultArchive(exported.value),
        {
          blobStore: dstBlobStore,
          repository: dstRepo,
          hash: crypto,
          restoredAtMs: 1_700_000_600_000,
        },
      );
      expect(restored.ok).toBe(true);
      if (!restored.ok) return;

      const restoredRecs = await dstRepo.listRecordings();
      expect(restoredRecs).toEqual({ ok: true, value: [] });
      expect(restored.value.syncOpCount).toBe(2);

      const materialized = materializeVaultState(restored.value.syncLog);
      expect(Object.keys(materialized.recordings)).toEqual([]);
      expect(Object.keys(materialized.tombstones)).toEqual(["rec-tombstone-1"]);

      const tombstoneOps = exported.value.payload.syncOps.filter(
        (op) => op.kind === "DeleteRecording",
      );
      expect(tombstoneOps.length).toBe(1);
      const tombstone = tombstoneOps[0];
      expect(tombstone).toBeDefined();
      if (tombstone !== undefined) {
        expect(parseSyncOp(tombstone).ok).toBe(true);
        expect(compareHlc(tombstone.hlc, createOp.hlc)).toBe(1);
        expect(tombstone.deps).toContain(createOp.opId);
      }
    } finally {
      srcSql.close();
      dstSql.close();
      rmSync(srcDir, { recursive: true, force: true });
      rmSync(dstDir, { recursive: true, force: true });
    }
  });

  test("F4: concurrent CLI export and deleteRecording on the same SQLite adapter serialize cleanly without nested transaction errors", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cominutes-cli-f4-"));
    const exportDir = join(dir, "export");
    const { sql, repo } = await seedVault(dir);
    const crypto = createNodeCryptoAdapter();
    let seq = 0;
    const blobStore = createBlobStore({
      fs: createBunBlobFsAdapter(dir),
      hash: crypto,
      nextTempName: () => `f4-tmp-${++seq}`,
    });

    try {
      let out = "";
      let errOut = "";
      const [exportRes, delRes] = await Promise.all([
        runCli(["export", "--out", exportDir, "--json"], {
          sql,
          repo,
          nowMs: () => 1_700_000_500_000,
          stdout: (chunk) => {
            out += chunk;
          },
          stderr: (chunk) => {
            errOut += chunk;
          },
          vaultDir: dir,
          blobStore,
          hash: crypto,
        }),
        repo.deleteRecording("rec-001", { deletedAtMs: 1_700_000_500_001 }),
      ]);

      expect(delRes).toEqual({ ok: true, value: undefined });
      expect(errOut).toBe("");
      expect(exportRes.exitCode).toBe(0);
      expect(parseWireExportVaultResponse(JSON.parse(out)).ok).toBe(true);
    } finally {
      sql.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("F3: CLI export writes canonical B02/S2 VaultArchive excluding quarantined blobs and round-trips through restoreVaultFromJson", async () => {
    const srcDir = mkdtempSync(join(tmpdir(), "cominutes-cli-f3-src-"));
    const dstDir = mkdtempSync(join(tmpdir(), "cominutes-cli-f3-dst-"));
    const exportDir = join(srcDir, "export");
    const srcSql = createBunSqliteAdapter(join(srcDir, "vault.sqlite"));
    const dstSql = createBunSqliteAdapter(join(dstDir, "vault.sqlite"));
    const crypto = createNodeCryptoAdapter();
    const srcRepo = createVaultRepository(srcSql, { hash: crypto });
    const dstRepo = createVaultRepository(dstSql, { hash: crypto });

    try {
      expect((await srcRepo.initialize()).ok).toBe(true);
      expect((await dstRepo.initialize()).ok).toBe(true);

      let seq = 0;
      const srcBlobStore = createBlobStore({
        fs: createBunBlobFsAdapter(srcDir),
        hash: crypto,
        nextTempName: () => `f3-src-${++seq}`,
      });
      const dstBlobStore = createBlobStore({
        fs: createBunBlobFsAdapter(dstDir),
        hash: crypto,
        nextTempName: () => `f3-dst-${++seq}`,
      });

      const kp = crypto.generateEd25519KeyPair();
      const devRes = await createPairedDevice({
        label: "Export Mac",
        publicKeyHex: kp.publicKeyHex,
        createdAtMs: 1_700_000_000_000,
        hash: crypto,
      });
      expect(devRes.ok).toBe(true);
      if (!devRes.ok) return;
      expect((await srcRepo.registerDevice(devRes.value)).ok).toBe(true);

      const audioBytes = makeSilentOggOpus(2000);
      const goodBlob = await srcBlobStore.putBlob({ chunks: [audioBytes] });
      expect(goodBlob.ok).toBe(true);
      if (!goodBlob.ok) return;
      expect(
        (await srcRepo.recordBlob(goodBlob.value, 1_700_000_000_000)).ok,
      ).toBe(true);

      const wrongDigest = parseBlobId("e".repeat(64));
      expect(wrongDigest.ok).toBe(true);
      if (!wrongDigest.ok) return;
      const badPayload = new TextEncoder().encode("tampered-corrupt-audio");
      const quarantined = await srcBlobStore.putBlob({
        chunks: [badPayload],
        expectedBlobId: wrongDigest.value,
      });
      expect(quarantined.ok).toBe(false);
      if (quarantined.ok || quarantined.error.kind !== "quarantined") return;
      expect(
        (
          await srcRepo.recordQuarantinedBlob(
            quarantined.error.state,
            badPayload.byteLength,
            1_700_000_000_500,
          )
        ).ok,
      ).toBe(true);

      expect(
        (
          await srcRepo.createRecording({
            recordingId: "rec-export-1",
            title: "Exportable Recording",
            source: "desktop_macos",
            durationMs: 2000,
            createdAtMs: 1_700_000_000_000,
          })
        ).ok,
      ).toBe(true);
      expect(
        (
          await srcRepo.attachTrack({
            recordingId: "rec-export-1",
            trackRole: "local_mic",
            blobId: goodBlob.value.blobId,
          })
        ).ok,
      ).toBe(true);
      expect(
        (
          await srcRepo.updateRecordingPolicy(
            "rec-export-1",
            {
              inference: { audio: "LocalOnly", text: "CloudAllowed" },
              visibility: "HubMcpOnly",
            },
            { expectedPolicyVersion: 1, updatedAtMs: 1_700_000_001_000 },
          )
        ).ok,
      ).toBe(true);

      const opIdRes = makeOpId(devRes.value.deviceId, 1);
      const hlcRes = createHlc(devRes.value.deviceId, 1_700_000_000_000, 0);
      expect(opIdRes.ok && hlcRes.ok).toBe(true);
      if (!opIdRes.ok || !hlcRes.ok) return;
      expect(
        (
          await srcRepo.appendSyncOp({
            kind: "CreateRecording",
            opId: opIdRes.value,
            hlc: hlcRes.value,
            deps: [],
            recordingId: "rec-export-1",
            title: "Exportable Recording",
            source: "desktop_macos",
            policy: DEFAULT_RECORDING_POLICY,
            durationMs: 2000,
            createdAtMs: 1_700_000_000_000,
          })
        ).ok,
      ).toBe(true);

      let out = "";
      let errOut = "";
      const cliRes = await runCli(["export", "--out", exportDir, "--json"], {
        sql: srcSql,
        repo: srcRepo,
        nowMs: () => 1_700_000_500_000,
        stdout: (chunk) => {
          out += chunk;
        },
        stderr: (chunk) => {
          errOut += chunk;
        },
        vaultDir: srcDir,
        blobStore: srcBlobStore,
        hash: crypto,
      });
      expect(errOut).toBe("");
      expect(cliRes.exitCode).toBe(0);

      const wireRes = parseWireExportVaultResponse(JSON.parse(out));
      expect(wireRes.ok).toBe(true);
      if (!wireRes.ok) return;
      expect(wireRes.value.blobCount).toBe(1);

      const rawArchive = await Bun.file(wireRes.value.manifestPath).text();
      const parsedArchive = parseVaultArchive(rawArchive);
      expect(parsedArchive.ok).toBe(true);
      if (!parsedArchive.ok) return;

      expect(parsedArchive.value.hostedServicesEnabled).toBe(false);
      expect(wireRes.value.manifestSha256).toBe(
        parsedArchive.value.manifest.contentSha256,
      );
      expect(parsedArchive.value.payload.blobs.map((b) => b.blobId)).toEqual([
        goodBlob.value.blobId,
      ]);
      expect(parsedArchive.value.payload.recordings[0]?.policyVersion).toBe(2);
      expect(parsedArchive.value.payload.syncOps.length).toBe(1);
      expect(
        await Bun.file(
          join(exportDir, quarantined.error.state.quarantinePath),
        ).exists(),
      ).toBe(false);

      const restored = await restoreVaultFromJson(rawArchive, {
        blobStore: dstBlobStore,
        repository: dstRepo,
        hash: crypto,
        restoredAtMs: 1_700_000_600_000,
      });
      expect(restored.ok).toBe(true);
      if (!restored.ok) return;
      expect(restored.value.blobCount).toBe(1);
      expect(restored.value.recordingCount).toBe(1);
      expect(restored.value.syncOpCount).toBe(1);

      const restoredRec = await dstRepo.getRecording("rec-export-1");
      expect(restoredRec.ok).toBe(true);
      if (restoredRec.ok) {
        expect(restoredRec.value.policyVersion).toBe(2);
        expect(restoredRec.value.policy.visibility).toBe("HubMcpOnly");
      }
      const restoredBlobBytes = await dstBlobStore.getVerifiedBlob(
        goodBlob.value.blobId,
      );
      expect(restoredBlobBytes).toEqual({ ok: true, value: audioBytes });
    } finally {
      srcSql.close();
      dstSql.close();
      rmSync(srcDir, { recursive: true, force: true });
      rmSync(dstDir, { recursive: true, force: true });
    }
  });

  test("F5: parseCliArgs returns exact command structures and category arrows satisfy associativity", () => {
    expect(parseCliArgs(["list", "--json"])).toEqual({
      ok: true,
      value: { kind: "list", json: true },
    });
    expect(parseCliArgs(["show", "rec-001", "--json"])).toEqual({
      ok: true,
      value: { kind: "show", recordingId: "rec-001", json: true },
    });
    expect(parseCliArgs(["delete", "rec-001", "--confirm", "--json"])).toEqual({
      ok: true,
      value: {
        kind: "delete",
        recordingId: "rec-001",
        confirm: true,
        json: true,
      },
    });

    const compose =
      <A, B, C>(g: (b: B) => C, f: (a: A) => B) =>
      (a: A): C =>
        g(f(a));

    const commandKind = (res: ReturnType<typeof parseCliArgs>): string =>
      res.ok ? res.value.kind : res.error.code;
    const labelLength = (label: string): number => label.length;
    const isPositive = (n: number): boolean => n > 0;

    const lhsCli = compose(
      compose(isPositive, labelLength),
      compose(commandKind, parseCliArgs),
    );
    const rhsCli = compose(
      isPositive,
      compose(labelLength, compose(commandKind, parseCliArgs)),
    );
    for (const argv of [
      ["list", "--json"],
      ["show", "rec-1"],
      ["delete", "rec-1", "--confirm"],
      ["unknown-subcommand"],
    ]) {
      expect(lhsCli(argv)).toBe(rhsCli(argv));
    }

    const mono2s = makeSilentOggOpus(2000);
    const stereo1s = makeSilentOggOpus(1000, {
      channels: 2,
      inputSampleRate: 44_100,
      preSkip: 384,
    });
    const invalidBytes = new Uint8Array([0, 1, 2]);

    expect(parseOggOpusStream(mono2s)).toEqual({
      ok: true,
      value: {
        version: 1,
        channels: 1,
        preSkip: 312,
        inputSampleRate: 48_000,
        pageCount: 5,
        audioPacketCount: 101,
        totalAudioSamples: 96_960n,
        granuleOrigin: 0n,
        finalGranule: 96_312n,
        durationMs: 2000,
      },
    });
    expect(parseOggOpusStream(stereo1s)).toEqual({
      ok: true,
      value: {
        version: 1,
        channels: 2,
        preSkip: 384,
        inputSampleRate: 44_100,
        pageCount: 4,
        audioPacketCount: 51,
        totalAudioSamples: 48_960n,
        granuleOrigin: 0n,
        finalGranule: 48_384n,
        durationMs: 1000,
      },
    });

    const projectMetadata = (
      res: ReturnType<typeof parseOggOpusStream>,
    ): string =>
      res.ok
        ? [
            res.value.version,
            res.value.channels,
            res.value.preSkip,
            res.value.inputSampleRate,
            res.value.pageCount,
            res.value.audioPacketCount,
            res.value.totalAudioSamples.toString(),
            res.value.granuleOrigin.toString(),
            res.value.finalGranule.toString(),
            res.value.durationMs,
          ].join("|")
        : `err:${res.error.kind}`;
    const prefixStream = (tuple: string): string => `ogg:${tuple}`;
    const toTag = (tagged: string): string => `[${tagged}]`;

    const lhsOgg = compose(
      compose(toTag, prefixStream),
      compose(projectMetadata, parseOggOpusStream),
    );
    const rhsOgg = compose(
      toTag,
      compose(prefixStream, compose(projectMetadata, parseOggOpusStream)),
    );
    const oggCases: ReadonlyArray<{
      readonly stream: Uint8Array;
      readonly expected: string;
    }> = [
      {
        stream: mono2s,
        expected: "[ogg:1|1|312|48000|5|101|96960|0|96312|2000]",
      },
      {
        stream: stereo1s,
        expected: "[ogg:1|2|384|44100|4|51|48960|0|48384|1000]",
      },
      {
        stream: invalidBytes,
        expected: "[ogg:err:invalid-ogg-opus]",
      },
    ];
    for (const item of oggCases) {
      expect(lhsOgg(item.stream)).toBe(rhsOgg(item.stream));
      expect(lhsOgg(item.stream)).toBe(item.expected);
    }

    const extractSamples = (
      res: ReturnType<typeof parseOpusPacketSamples>,
    ): number => (res.ok ? res.value : 0);
    const doubleSamples = (n: number): number => n * 2;
    const isMultipleOf960 = (n: number): boolean => n > 0 && n % 960 === 0;

    const lhsPkt = compose(
      compose(isMultipleOf960, doubleSamples),
      compose(extractSamples, parseOpusPacketSamples),
    );
    const rhsPkt = compose(
      isMultipleOf960,
      compose(doubleSamples, compose(extractSamples, parseOpusPacketSamples)),
    );
    for (const pkt of [
      new Uint8Array([0xf8, 0x00]),
      new Uint8Array([0xfb, 0x02, 0x00, 0x00]),
      new Uint8Array([0xfa, 0xff]),
    ]) {
      expect(lhsPkt(pkt)).toBe(rhsPkt(pkt));
    }
  });

  test("R2-F1: queue enforces live recordings table before init and rejects delayed LocalOnly enqueue after zero-job delete", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cominutes-cli-r2f1-"));
    const dbPath = join(dir, "vault.sqlite");
    const sql = createBunSqliteAdapter(dbPath);
    const repo = createVaultRepository(sql);

    try {
      expect((await repo.initialize()).ok).toBe(true);

      const cloudWorkerId = parseWorkerId("worker-cloud-r2f1");
      const localWorkerId = parseWorkerId("worker-local-r2f1");
      expect(cloudWorkerId.ok && localWorkerId.ok).toBe(true);
      if (!cloudWorkerId.ok || !localWorkerId.ok) return;

      const cloudWorker: WorkerRegistration = {
        workerId: cloudWorkerId.value,
        deviceId: "cloud-node-r2",
        deviceClass: "cloud_api",
        locality: "cloud",
        isOwnerDevice: false,
        leaseTtlMs: 30_000,
        capabilities: {
          stages: ["Minutes"],
          providers: [
            {
              providerId: "cloud:openai",
              locality: "cloud",
              stages: ["Minutes"],
            },
          ],
        },
      };
      const localWorker: WorkerRegistration = {
        workerId: localWorkerId.value,
        deviceId: "owner-mac-r2",
        deviceClass: "desktop_apple_silicon",
        locality: "local",
        isOwnerDevice: true,
        leaseTtlMs: 30_000,
        capabilities: {
          stages: ["Minutes"],
          providers: [
            {
              providerId: "local:ollama",
              locality: "local",
              stages: ["Minutes"],
            },
          ],
        },
      };

      const cloudTextPolicy = {
        inference: {
          audio: "LocalOnly" as const,
          text: "CloudAllowed" as const,
        },
        visibility: "HubMcpOnly" as const,
      };
      const makeInput = (recordingId: string) => ({
        stage: "Minutes" as const,
        recordingId,
        segments: [
          {
            segmentId: `seg-${recordingId}`,
            recordingId,
            trackRole: "local_mic" as const,
            speakerLabel: "Owner",
            startMs: 0,
            endMs: 1000,
            text: "Private minutes input.",
          },
        ],
      });

      for (const recId of ["rec-pre-downgrade", "rec-pre-delete"]) {
        expect(
          (
            await repo.createRecording({
              recordingId: recId,
              title: recId,
              source: "desktop_macos",
              policy: cloudTextPolicy,
              durationMs: 10_000,
              createdAtMs: 1_700_000_000_000,
            })
          ).ok,
        ).toBe(true);
      }

      const preDowngrade = await execCli(
        ["policy", "rec-pre-downgrade", "--text", "LocalOnly", "--json"],
        sql,
        repo,
      );
      expect(preDowngrade.exitCode).toBe(0);

      const preDelete = await execCli(
        ["delete", "rec-pre-delete", "--confirm", "--json"],
        sql,
        repo,
      );
      expect(preDelete.exitCode).toBe(0);

      const queue = createSqliteQueueCoordinator(sql);
      expect((await queue.initialize(1)).ok).toBe(true);

      const staleEnqueueDowngraded = await queue.enqueue(
        {
          jobId: "job-stale-pre-downgrade",
          recordingId: "rec-pre-downgrade",
          stage: "Minutes",
          policy: cloudTextPolicy,
          policyVersion: 1,
          routing: { kind: "AnyEligible" },
          enqueuedAtMs: 1_700_000_001_000,
        },
        makeInput("rec-pre-downgrade"),
      );
      expect(staleEnqueueDowngraded.ok).toBe(false);

      const staleEnqueueDeleted = await queue.enqueue(
        {
          jobId: "job-stale-pre-delete",
          recordingId: "rec-pre-delete",
          stage: "Minutes",
          policy: cloudTextPolicy,
          policyVersion: 1,
          routing: { kind: "AnyEligible" },
          enqueuedAtMs: 1_700_000_002_000,
        },
        makeInput("rec-pre-delete"),
      );
      expect(staleEnqueueDeleted.ok).toBe(false);

      expect(await queue.leaseNext(cloudWorker, 1_700_000_003_000)).toEqual({
        ok: true,
        value: undefined,
      });

      expect(
        (
          await repo.createRecording({
            recordingId: "rec-zero-jobs-del",
            title: "Zero prior jobs",
            source: "desktop_macos",
            policy: DEFAULT_RECORDING_POLICY,
            durationMs: 5_000,
            createdAtMs: 1_700_000_004_000,
          })
        ).ok,
      ).toBe(true);

      const zeroJobDel = await execCli(
        ["delete", "rec-zero-jobs-del", "--confirm", "--json"],
        sql,
        repo,
      );
      expect(zeroJobDel.exitCode).toBe(0);

      const delayedLocalEnqueue = await queue.enqueue(
        {
          jobId: "job-delayed-local-after-delete",
          recordingId: "rec-zero-jobs-del",
          stage: "Minutes",
          policy: DEFAULT_RECORDING_POLICY,
          policyVersion: 1,
          routing: { kind: "AnyEligible" },
          enqueuedAtMs: 1_700_000_005_000,
        },
        makeInput("rec-zero-jobs-del"),
      );
      expect(delayedLocalEnqueue.ok).toBe(false);

      expect(await queue.leaseNext(localWorker, 1_700_000_006_000)).toEqual({
        ok: true,
        value: undefined,
      });
    } finally {
      sql.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("R2-F2: independent replicas restored from the same archive mint distinct local tombstone actors and merge with zero conflicts", async () => {
    const srcDir = mkdtempSync(join(tmpdir(), "cominutes-cli-r2f2-src-"));
    const repADir = mkdtempSync(join(tmpdir(), "cominutes-cli-r2f2-a-"));
    const repBDir = mkdtempSync(join(tmpdir(), "cominutes-cli-r2f2-b-"));
    const crypto = createNodeCryptoAdapter();

    const srcSql = createBunSqliteAdapter(join(srcDir, "vault.sqlite"));
    const repASql = createBunSqliteAdapter(join(repADir, "vault.sqlite"));
    const repBSql = createBunSqliteAdapter(join(repBDir, "vault.sqlite"));
    const srcRepo = createVaultRepository(srcSql, { hash: crypto });
    const repARepo = createVaultRepository(repASql, { hash: crypto });
    const repBRepo = createVaultRepository(repBSql, { hash: crypto });

    try {
      expect((await srcRepo.initialize()).ok).toBe(true);
      expect((await repARepo.initialize()).ok).toBe(true);
      expect((await repBRepo.initialize()).ok).toBe(true);

      let seq = 0;
      const srcBlobStore = createBlobStore({
        fs: createBunBlobFsAdapter(srcDir),
        hash: crypto,
        nextTempName: () => `r2f2-src-${++seq}`,
      });
      const repABlobStore = createBlobStore({
        fs: createBunBlobFsAdapter(repADir),
        hash: crypto,
        nextTempName: () => `r2f2-a-${++seq}`,
      });
      const repBBlobStore = createBlobStore({
        fs: createBunBlobFsAdapter(repBDir),
        hash: crypto,
        nextTempName: () => `r2f2-b-${++seq}`,
      });

      const kp1 = crypto.generateEd25519KeyPair();
      const kp2 = crypto.generateEd25519KeyPair();
      const dev1 = await createPairedDevice({
        label: "Studio Mac",
        publicKeyHex: kp1.publicKeyHex,
        createdAtMs: 1_700_000_000_000,
        hash: crypto,
      });
      const dev2 = await createPairedDevice({
        label: "Travel Mac",
        publicKeyHex: kp2.publicKeyHex,
        createdAtMs: 1_700_000_001_000,
        hash: crypto,
      });
      expect(dev1.ok && dev2.ok).toBe(true);
      if (!dev1.ok || !dev2.ok) return;
      expect((await srcRepo.registerDevice(dev1.value)).ok).toBe(true);
      expect((await srcRepo.registerDevice(dev2.value)).ok).toBe(true);

      for (const [idx, recId] of ["rec-m1", "rec-m2"].entries()) {
        expect(
          (
            await srcRepo.createRecording({
              recordingId: recId,
              title: `Meeting ${idx + 1}`,
              source: "desktop_macos",
              durationMs: 10_000,
              createdAtMs: 1_700_000_000_000 + idx * 1000,
            })
          ).ok,
        ).toBe(true);
        const opIdRes = makeOpId(dev1.value.deviceId, idx + 1);
        const hlcRes = createHlc(
          dev1.value.deviceId,
          1_700_000_000_000 + idx * 1000,
          0,
        );
        expect(opIdRes.ok && hlcRes.ok).toBe(true);
        if (!opIdRes.ok || !hlcRes.ok) return;
        expect(
          (
            await srcRepo.appendSyncOp({
              kind: "CreateRecording",
              opId: opIdRes.value,
              hlc: hlcRes.value,
              deps: [],
              recordingId: recId,
              title: `Meeting ${idx + 1}`,
              source: "desktop_macos",
              policy: DEFAULT_RECORDING_POLICY,
              durationMs: 10_000,
              createdAtMs: 1_700_000_000_000 + idx * 1000,
            })
          ).ok,
        ).toBe(true);
      }

      const exported = await exportVault({
        blobStore: srcBlobStore,
        repository: srcRepo,
        hash: crypto,
        exportedAtMs: 1_700_000_100_000,
      });
      expect(exported.ok).toBe(true);
      if (!exported.ok) return;
      const archiveJson = serializeVaultArchive(exported.value);

      expect(
        (
          await restoreVaultFromJson(archiveJson, {
            blobStore: repABlobStore,
            repository: repARepo,
            hash: crypto,
            restoredAtMs: 1_700_000_200_000,
          })
        ).ok,
      ).toBe(true);
      expect(
        (
          await restoreVaultFromJson(archiveJson, {
            blobStore: repBBlobStore,
            repository: repBRepo,
            hash: crypto,
            restoredAtMs: 1_700_000_200_000,
          })
        ).ok,
      ).toBe(true);

      const delA = await execCli(
        ["delete", "rec-m1", "--confirm", "--json"],
        repASql,
        repARepo,
      );
      const delB = await execCli(
        ["delete", "rec-m2", "--confirm", "--json"],
        repBSql,
        repBRepo,
      );
      expect(delA.exitCode).toBe(0);
      expect(delB.exitCode).toBe(0);

      const opsA = await repARepo.listSyncOps();
      const opsB = await repBRepo.listSyncOps();
      expect(opsA.ok && opsB.ok).toBe(true);
      if (!opsA.ok || !opsB.ok) return;

      const merged = mergeSyncLogStates(
        applySyncOps(emptySyncLogState(), opsA.value),
        applySyncOps(emptySyncLogState(), opsB.value),
      );
      expect(listSyncOpConflicts(merged)).toEqual([]);

      const materialized = materializeVaultState(merged);
      expect(Object.keys(materialized.recordings)).toEqual([]);
      expect(Object.keys(materialized.tombstones)).toEqual([
        "rec-m1",
        "rec-m2",
      ]);
    } finally {
      srcSql.close();
      repASql.close();
      repBSql.close();
      rmSync(srcDir, { recursive: true, force: true });
      rmSync(repADir, { recursive: true, force: true });
      rmSync(repBDir, { recursive: true, force: true });
    }
  });

  test("R2-F3: reimporting identical Plaud Opus bytes after confirmed deletion mints a fresh non-tombstoned recordingId that survives export and restore", async () => {
    const srcDir = mkdtempSync(join(tmpdir(), "cominutes-cli-r2f3-src-"));
    const dstDir = mkdtempSync(join(tmpdir(), "cominutes-cli-r2f3-dst-"));
    const exportDir = join(srcDir, "export");
    const samplePath = join(srcDir, "reimport.opus");
    const crypto = createNodeCryptoAdapter();

    const srcSql = createBunSqliteAdapter(join(srcDir, "vault.sqlite"));
    const dstSql = createBunSqliteAdapter(join(dstDir, "vault.sqlite"));
    const srcRepo = createVaultRepository(srcSql, { hash: crypto });
    const dstRepo = createVaultRepository(dstSql, { hash: crypto });

    try {
      expect((await srcRepo.initialize()).ok).toBe(true);
      expect((await dstRepo.initialize()).ok).toBe(true);

      let seq = 0;
      const srcBlobStore = createBlobStore({
        fs: createBunBlobFsAdapter(srcDir),
        hash: crypto,
        nextTempName: () => `r2f3-src-${++seq}`,
      });
      const dstBlobStore = createBlobStore({
        fs: createBunBlobFsAdapter(dstDir),
        hash: crypto,
        nextTempName: () => `r2f3-dst-${++seq}`,
      });

      const opusBytes = makeSilentOggOpus(2000);
      await Bun.write(samplePath, opusBytes);

      const runSrc = async (args: readonly string[], nowMs: number) => {
        let stdout = "";
        let stderr = "";
        const res = await runCli(args, {
          sql: srcSql,
          repo: srcRepo,
          nowMs: () => nowMs,
          stdout: (chunk) => {
            stdout += chunk;
          },
          stderr: (chunk) => {
            stderr += chunk;
          },
          vaultDir: srcDir,
          blobStore: srcBlobStore,
          hash: crypto,
        });
        return { exitCode: res.exitCode, stdout, stderr };
      };

      const import1 = await runSrc(
        ["import", "plaud", samplePath, "--title", "First Import", "--json"],
        1_700_000_000_000,
      );
      expect(import1.exitCode).toBe(0);
      const parsed1 = parseWireImportPlaudResponse(JSON.parse(import1.stdout));
      expect(parsed1.ok).toBe(true);
      if (!parsed1.ok) return;
      const firstId = parsed1.value.recordingId;

      const importIdempotent = await runSrc(
        ["import", "plaud", samplePath, "--title", "First Import", "--json"],
        1_700_000_001_000,
      );
      expect(importIdempotent.exitCode).toBe(0);
      const parsedIdempotent = parseWireImportPlaudResponse(
        JSON.parse(importIdempotent.stdout),
      );
      expect(parsedIdempotent.ok).toBe(true);
      if (parsedIdempotent.ok) {
        expect(parsedIdempotent.value.recordingId).toBe(firstId);
      }

      const del1 = await runSrc(
        ["delete", firstId, "--confirm", "--json"],
        1_700_000_002_000,
      );
      expect(del1.exitCode).toBe(0);

      const import2 = await runSrc(
        ["import", "plaud", samplePath, "--title", "Reimported Note", "--json"],
        1_700_000_003_000,
      );
      expect(import2.exitCode).toBe(0);
      const parsed2 = parseWireImportPlaudResponse(JSON.parse(import2.stdout));
      expect(parsed2.ok).toBe(true);
      if (!parsed2.ok) return;
      const reimportedId = parsed2.value.recordingId;
      expect(reimportedId).not.toBe(firstId);

      const exported = await runSrc(
        ["export", "--out", exportDir, "--json"],
        1_700_000_004_000,
      );
      expect(exported.exitCode).toBe(0);
      const exportWire = parseWireExportVaultResponse(
        JSON.parse(exported.stdout),
      );
      expect(exportWire.ok).toBe(true);
      if (!exportWire.ok) return;
      expect(exportWire.value.recordingCount).toBe(1);
      expect(exportWire.value.blobCount).toBe(1);

      const rawArchive = await Bun.file(exportWire.value.manifestPath).text();
      const restored = await restoreVaultFromJson(rawArchive, {
        blobStore: dstBlobStore,
        repository: dstRepo,
        hash: crypto,
        restoredAtMs: 1_700_000_005_000,
      });
      expect(restored.ok).toBe(true);
      if (!restored.ok) return;
      expect(restored.value.recordingCount).toBe(1);

      const dstRecs = await dstRepo.listRecordings();
      expect(dstRecs.ok).toBe(true);
      if (dstRecs.ok) {
        expect(dstRecs.value.map((r) => r.recordingId)).toEqual([reimportedId]);
      }

      const materialized = materializeVaultState(restored.value.syncLog);
      expect(Object.keys(materialized.recordings)).toEqual([reimportedId]);
      expect(Object.keys(materialized.tombstones)).toEqual([firstId]);
    } finally {
      srcSql.close();
      dstSql.close();
      rmSync(srcDir, { recursive: true, force: true });
      rmSync(dstDir, { recursive: true, force: true });
    }
  });

  test("R3-F1: applyRecordingPolicy updates recordings atomically and reconciliation never weakens newer or equal-version queue policy", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cominutes-cli-r3f1-"));
    const dbPath = join(dir, "vault.sqlite");
    const sql = createBunSqliteAdapter(dbPath);
    const repo = createVaultRepository(sql);
    const queue = createSqliteQueueCoordinator(sql);

    try {
      expect((await repo.initialize()).ok).toBe(true);
      expect((await queue.initialize(1)).ok).toBe(true);

      const cloudWorkerId = parseWorkerId("worker-cloud-r3f1");
      expect(cloudWorkerId.ok).toBe(true);
      if (!cloudWorkerId.ok) return;

      const cloudWorker: WorkerRegistration = {
        workerId: cloudWorkerId.value,
        deviceId: "cloud-node-r3",
        deviceClass: "cloud_api",
        locality: "cloud",
        isOwnerDevice: false,
        leaseTtlMs: 30_000,
        capabilities: {
          stages: ["Minutes"],
          providers: [
            {
              providerId: "cloud:openai",
              locality: "cloud",
              stages: ["Minutes"],
            },
          ],
        },
      };

      const cloudPolicy = {
        inference: {
          audio: "CloudAllowed" as const,
          text: "CloudAllowed" as const,
        },
        visibility: "CloudMirrorPlaintext" as const,
      };
      const recId = "rec-r3f1-downgrade";

      expect(
        (
          await repo.createRecording({
            recordingId: recId,
            title: "R3-F1 Downgrade",
            source: "desktop_macos",
            policy: cloudPolicy,
            durationMs: 10_000,
            createdAtMs: 1_700_000_000_000,
          })
        ).ok,
      ).toBe(true);

      const enq = await queue.enqueue(
        {
          jobId: "job-r3f1-1",
          recordingId: recId,
          stage: "Minutes",
          policy: cloudPolicy,
          policyVersion: 1,
          routing: { kind: "AnyEligible" },
          enqueuedAtMs: 1_700_000_000_100,
        },
        {
          stage: "Minutes",
          recordingId: recId,
          segments: [
            {
              segmentId: "seg-r3f1-1",
              recordingId: recId,
              trackRole: "local_mic",
              speakerLabel: "Owner",
              startMs: 0,
              endMs: 1000,
              text: "Confidential discussion.",
            },
          ],
        },
      );
      expect(enq.ok).toBe(true);

      const lease1 = await queue.leaseNext(cloudWorker, 1_700_000_000_200);
      expect(lease1.ok).toBe(true);
      if (!lease1.ok || lease1.value === undefined) return;
      expect(lease1.value.fencingToken).toBe(1);

      const applied = await queue.applyRecordingPolicy(
        recId,
        DEFAULT_RECORDING_POLICY,
      );
      expect(applied.ok).toBe(true);

      const input1 = await queue.getAuthorizedJobInput(
        lease1.value.job.jobId,
        cloudWorker.workerId,
        lease1.value.epoch,
        lease1.value.fencingToken,
        1_700_000_000_300,
      );
      expect(input1.ok).toBe(false);
      if (!input1.ok) {
        expect(input1.error.kind).not.toBe("job-not-found");
      }

      const lease2 = await queue.leaseNext(cloudWorker, 1_700_000_000_400);
      expect(lease2).toEqual({ ok: true, value: undefined });

      const recAfter = await repo.getRecording(recId);
      expect(recAfter.ok).toBe(true);
      if (recAfter.ok) {
        expect(recAfter.value.policy).toEqual(DEFAULT_RECORDING_POLICY);
        expect(recAfter.value.policyVersion).toBe(2);
      }

      const qState = await queue.getState();
      expect(qState.ok).toBe(true);
      if (qState.ok) {
        expect(qState.value.recordingPolicies[recId]).toEqual({
          policy: DEFAULT_RECORDING_POLICY,
          policyVersion: 2,
        });
      }

      const staleRecId = "rec-r3f1-stale-vault";
      expect(
        (
          await repo.createRecording({
            recordingId: staleRecId,
            title: "Stale Vault Row",
            source: "desktop_macos",
            policy: cloudPolicy,
            durationMs: 10_000,
            createdAtMs: 1_700_000_000_000,
          })
        ).ok,
      ).toBe(true);
      expect(
        (
          await queue.enqueue(
            {
              jobId: "job-r3f1-stale",
              recordingId: staleRecId,
              stage: "Minutes",
              policy: cloudPolicy,
              policyVersion: 1,
              routing: { kind: "AnyEligible" },
              enqueuedAtMs: 1_700_000_000_500,
            },
            {
              stage: "Minutes",
              recordingId: staleRecId,
              segments: [
                {
                  segmentId: "seg-r3f1-stale",
                  recordingId: staleRecId,
                  trackRole: "local_mic",
                  speakerLabel: "Owner",
                  startMs: 0,
                  endMs: 1000,
                  text: "Stale vault row check.",
                },
              ],
            },
          )
        ).ok,
      ).toBe(true);
      expect(
        (
          await sql.run(
            `UPDATE queue_recording_policies
             SET audio_inference_policy = 'LocalOnly',
                 text_inference_policy = 'LocalOnly',
                 mcp_visibility = 'LocalOnly',
                 policy_version = 2
             WHERE recording_id = ?`,
            [staleRecId],
          )
        ).ok,
      ).toBe(true);
      expect(await queue.leaseNext(cloudWorker, 1_700_000_000_600)).toEqual({
        ok: true,
        value: undefined,
      });

      const tieRecId = "rec-r3f1-same-version";
      expect(
        (
          await repo.createRecording({
            recordingId: tieRecId,
            title: "Same Version Conflict",
            source: "desktop_macos",
            policy: cloudPolicy,
            durationMs: 10_000,
            createdAtMs: 1_700_000_000_000,
          })
        ).ok,
      ).toBe(true);
      expect(
        (
          await queue.enqueue(
            {
              jobId: "job-r3f1-tie",
              recordingId: tieRecId,
              stage: "Minutes",
              policy: cloudPolicy,
              policyVersion: 1,
              routing: { kind: "AnyEligible" },
              enqueuedAtMs: 1_700_000_000_700,
            },
            {
              stage: "Minutes",
              recordingId: tieRecId,
              segments: [
                {
                  segmentId: "seg-r3f1-tie",
                  recordingId: tieRecId,
                  trackRole: "local_mic",
                  speakerLabel: "Owner",
                  startMs: 0,
                  endMs: 1000,
                  text: "Same version conservative merge.",
                },
              ],
            },
          )
        ).ok,
      ).toBe(true);
      expect(
        (
          await sql.run(
            `UPDATE queue_recording_policies
             SET text_inference_policy = 'LocalOnly',
                 mcp_visibility = 'HubMcpOnly'
             WHERE recording_id = ?`,
            [tieRecId],
          )
        ).ok,
      ).toBe(true);
      expect(await queue.leaseNext(cloudWorker, 1_700_000_000_800)).toEqual({
        ok: true,
        value: undefined,
      });
      const tieState = await queue.getState();
      expect(tieState.ok).toBe(true);
      if (tieState.ok) {
        expect(tieState.value.recordingPolicies[tieRecId]).toEqual({
          policy: {
            inference: { audio: "CloudAllowed", text: "LocalOnly" },
            visibility: "HubMcpOnly",
          },
          policyVersion: 1,
        });
      }
    } finally {
      sql.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("R3-F2: concurrent Promise.all Plaud reimports commit recording, track and causal sync_ops in one atomic transaction", async () => {
    const srcDir = mkdtempSync(join(tmpdir(), "cominutes-cli-r3f2-src-"));
    const dstDir = mkdtempSync(join(tmpdir(), "cominutes-cli-r3f2-dst-"));
    const exportDir = join(srcDir, "export-out");
    const pathA = join(srcDir, "note-a.opus");
    const pathB = join(srcDir, "note-b.opus");
    const pathC = join(srcDir, "note-c.opus");
    await Bun.write(pathA, makeSilentOggOpus(2000));
    await Bun.write(pathB, makeSilentOggOpus(2000, { granuleOrigin: 48_000n }));
    await Bun.write(pathC, makeSilentOggOpus(2000, { granuleOrigin: 96_000n }));

    const crypto = createNodeCryptoAdapter();
    let tmpSeq = 0;
    const srcSql = createBunSqliteAdapter(join(srcDir, "vault.sqlite"));
    const dstSql = createBunSqliteAdapter(join(dstDir, "vault.sqlite"));
    const srcRepo = createVaultRepository(srcSql, { hash: crypto });
    const dstRepo = createVaultRepository(dstSql, { hash: crypto });
    const srcBlobStore = createBlobStore({
      fs: createBunBlobFsAdapter(srcDir),
      hash: crypto,
      nextTempName: () => `r3f2-src-${++tmpSeq}`,
    });
    const dstBlobStore = createBlobStore({
      fs: createBunBlobFsAdapter(dstDir),
      hash: crypto,
      nextTempName: () => `r3f2-dst-${++tmpSeq}`,
    });

    try {
      expect((await srcRepo.initialize()).ok).toBe(true);
      expect((await dstRepo.initialize()).ok).toBe(true);

      const runSrc = async (
        args: readonly string[],
        nowMs: number,
        blobStoreOverride = srcBlobStore,
      ) => {
        let stdout = "";
        let stderr = "";
        const res = await runCli(args, {
          sql: srcSql,
          repo: srcRepo,
          nowMs: () => nowMs,
          stdout: (chunk) => {
            stdout += chunk;
          },
          stderr: (chunk) => {
            stderr += chunk;
          },
          vaultDir: srcDir,
          blobStore: blobStoreOverride,
          hash: crypto,
        });
        return { exitCode: res.exitCode, stdout, stderr };
      };

      const makeSyncedBlobStore = (parties: number) => {
        let arrived = 0;
        let release: (() => void) | undefined;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        return {
          ...srcBlobStore,
          putBlob: async (
            input: Parameters<typeof srcBlobStore.putBlob>[0],
          ) => {
            const res = await srcBlobStore.putBlob(input);
            arrived += 1;
            if (arrived >= parties && release !== undefined) {
              release();
            }
            await gate;
            return res;
          },
        };
      };

      const impA1 = await runSrc(
        ["import", "plaud", pathA, "--title", "Note A1", "--json"],
        1_700_000_000_000,
      );
      const impB1 = await runSrc(
        ["import", "plaud", pathB, "--title", "Note B1", "--json"],
        1_700_000_001_000,
      );
      const impC1 = await runSrc(
        ["import", "plaud", pathC, "--title", "Note C1", "--json"],
        1_700_000_002_000,
      );
      expect(impA1.stderr).toBe("");
      expect(impB1.stderr).toBe("");
      expect(impC1.stderr).toBe("");
      expect(impA1.exitCode).toBe(0);
      expect(impB1.exitCode).toBe(0);
      expect(impC1.exitCode).toBe(0);

      const parsedA1 = parseWireImportPlaudResponse(JSON.parse(impA1.stdout));
      const parsedB1 = parseWireImportPlaudResponse(JSON.parse(impB1.stdout));
      const parsedC1 = parseWireImportPlaudResponse(JSON.parse(impC1.stdout));
      expect(parsedA1.ok && parsedB1.ok && parsedC1.ok).toBe(true);
      if (!parsedA1.ok || !parsedB1.ok || !parsedC1.ok) return;

      const idA1 = parsedA1.value.recordingId;
      const idB1 = parsedB1.value.recordingId;
      const idC1 = parsedC1.value.recordingId;

      expect(
        (
          await runSrc(
            ["delete", idA1, "--confirm", "--json"],
            1_700_000_003_000,
          )
        ).exitCode,
      ).toBe(0);
      expect(
        (
          await runSrc(
            ["delete", idB1, "--confirm", "--json"],
            1_700_000_004_000,
          )
        ).exitCode,
      ).toBe(0);
      expect(
        (
          await runSrc(
            ["delete", idC1, "--confirm", "--json"],
            1_700_000_005_000,
          )
        ).exitCode,
      ).toBe(0);

      const barrierAB = makeSyncedBlobStore(2);
      const [reA, reB] = await Promise.all([
        runSrc(
          ["import", "plaud", pathA, "--title", "Note A2", "--json"],
          1_700_000_006_000,
          barrierAB,
        ),
        runSrc(
          ["import", "plaud", pathB, "--title", "Note B2", "--json"],
          1_700_000_006_000,
          barrierAB,
        ),
      ]);
      expect(reA.stderr).toBe("");
      expect(reB.stderr).toBe("");
      expect(reA.exitCode).toBe(0);
      expect(reB.exitCode).toBe(0);

      const parsedA2 = parseWireImportPlaudResponse(JSON.parse(reA.stdout));
      const parsedB2 = parseWireImportPlaudResponse(JSON.parse(reB.stdout));
      expect(parsedA2.ok && parsedB2.ok).toBe(true);
      if (!parsedA2.ok || !parsedB2.ok) return;
      expect(parsedA2.value.recordingId).not.toBe(idA1);
      expect(parsedB2.value.recordingId).not.toBe(idB1);

      const barrierC = makeSyncedBlobStore(2);
      const [reC1, reC2] = await Promise.all([
        runSrc(
          ["import", "plaud", pathC, "--title", "Note C2", "--json"],
          1_700_000_007_000,
          barrierC,
        ),
        runSrc(
          ["import", "plaud", pathC, "--title", "Note C2", "--json"],
          1_700_000_007_000,
          barrierC,
        ),
      ]);
      expect(reC1.stderr).toBe("");
      expect(reC2.stderr).toBe("");
      expect(reC1.exitCode).toBe(0);
      expect(reC2.exitCode).toBe(0);

      const parsedC2a = parseWireImportPlaudResponse(JSON.parse(reC1.stdout));
      const parsedC2b = parseWireImportPlaudResponse(JSON.parse(reC2.stdout));
      expect(parsedC2a.ok && parsedC2b.ok).toBe(true);
      if (!parsedC2a.ok || !parsedC2b.ok) return;
      expect(parsedC2a.value.recordingId).not.toBe(idC1);
      expect(parsedC2b.value.recordingId).toBe(parsedC2a.value.recordingId);

      const expectedLive = [
        parsedA2.value.recordingId,
        parsedB2.value.recordingId,
        parsedC2a.value.recordingId,
      ].sort();
      const expectedTombstones = [idA1, idB1, idC1].sort();

      const exported = await runSrc(
        ["export", "--out", exportDir, "--json"],
        1_700_000_008_000,
      );
      expect(exported.exitCode).toBe(0);
      const exportWire = parseWireExportVaultResponse(
        JSON.parse(exported.stdout),
      );
      expect(exportWire.ok).toBe(true);
      if (!exportWire.ok) return;
      expect(exportWire.value.recordingCount).toBe(3);

      const rawArchive = await Bun.file(exportWire.value.manifestPath).text();
      const restored = await restoreVaultFromJson(rawArchive, {
        blobStore: dstBlobStore,
        repository: dstRepo,
        hash: crypto,
        restoredAtMs: 1_700_000_009_000,
      });
      expect(restored.ok).toBe(true);
      if (!restored.ok) return;
      expect(restored.value.recordingCount).toBe(3);

      const dstRecs = await dstRepo.listRecordings();
      expect(dstRecs.ok).toBe(true);
      if (dstRecs.ok) {
        expect(dstRecs.value.map((r) => r.recordingId).sort()).toEqual(
          expectedLive,
        );
      }

      expect(listSyncOpConflicts(restored.value.syncLog)).toEqual([]);
      const materialized = materializeVaultState(restored.value.syncLog);
      expect(Object.keys(materialized.recordings).sort()).toEqual(expectedLive);
      expect(Object.keys(materialized.tombstones).sort()).toEqual(
        expectedTombstones,
      );
    } finally {
      srcSql.close();
      dstSql.close();
      rmSync(srcDir, { recursive: true, force: true });
      rmSync(dstDir, { recursive: true, force: true });
    }
  });
});
