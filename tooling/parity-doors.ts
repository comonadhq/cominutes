import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CAPABILITY_OPERATIONS,
  DEFAULT_WIRE_RECORDING_POLICY,
  OWNER_ONLY_DOORS,
  WIRE_DOORS,
  isCapabilityAllowedOnDoor,
  parseWireDeleteRecordingResponse,
  parseWireExportVaultResponse,
  parseWireGetRecordingResponse,
  parseWireGetWaveformPeaksResponse,
  parseWireImportPlaudResponse,
  parseWireListRecordingsResponse,
  parseWireSearchTranscriptsResponse,
  parseWireUpdateRecordingMetadataResponse,
  parseWireUpdateRecordingPolicyResponse,
  type WireCapabilityName,
} from "../packages/contracts/src/index";
import {
  computeWaveformPeaks,
  createBlobStore,
  createVaultRepository,
  err,
  ok,
  type BlobFsAdapter,
} from "../packages/core/src/index";
import {
  createBunSqliteAdapter,
  createNodeCryptoAdapter,
} from "../packages/runtime/src/bun";
import {
  CLI_CAPABILITY_COMMANDS,
  computeOggPageCrc32,
  parseCliArgs,
  runCli,
  type CliDeps,
} from "../packages/cli/src/index";

export type ParityReport = {
  readonly ok: boolean;
  readonly errors: readonly string[];
  readonly capabilityCount: number;
  readonly cliCommandCount: number;
  readonly parserCount: number;
  readonly liveExecutedCount: number;
  readonly executedCapabilities: readonly WireCapabilityName[];
  readonly ownerOnlyCapabilities: readonly WireCapabilityName[];
  readonly sharedCapabilities: readonly WireCapabilityName[];
};

const OWNER_ONLY_OPERATIONS: readonly WireCapabilityName[] = [
  "updateRecordingPolicy",
  "exportVault",
  "importPlaudRecording",
  "deleteRecording",
];

const SHARED_FIVE_DOOR_OPERATIONS: readonly WireCapabilityName[] = [
  "listRecordings",
  "getRecording",
  "searchTranscripts",
  "getWaveformPeaks",
  "updateRecordingMetadata",
];

function createInMemoryBlobFs(): {
  readonly adapter: BlobFsAdapter;
  readonly readBytes: (relativePath: string) => Promise<Uint8Array>;
} {
  const files = new Map<string, Uint8Array>();
  const adapter: BlobFsAdapter = {
    async writeTemp(tempName, chunks) {
      let total = 0;
      for (const chunk of chunks) total += chunk.byteLength;
      const buf = new Uint8Array(total);
      let pos = 0;
      for (const chunk of chunks) {
        buf.set(chunk, pos);
        pos += chunk.byteLength;
      }
      const rel = `.tmp/${tempName}`;
      files.set(rel, buf);
      return ok(rel);
    },
    async renameAtomic(from, to) {
      const data = files.get(from);
      if (data === undefined) {
        return err({ kind: "not-found", path: from });
      }
      files.delete(from);
      files.set(to, data);
      return ok(undefined);
    },
    async promoteExclusive(from, to) {
      const data = files.get(from);
      if (data === undefined) {
        return err({ kind: "not-found", path: from });
      }
      if (files.has(to)) {
        return err({ kind: "already-exists", path: to });
      }
      files.delete(from);
      files.set(to, data);
      return ok(undefined);
    },
    async readFile(relativePath) {
      const data = files.get(relativePath);
      if (data === undefined) {
        return err({ kind: "not-found", path: relativePath });
      }
      return ok(new Uint8Array(data));
    },
    async exists(relativePath) {
      return ok(files.has(relativePath));
    },
    async remove(relativePath) {
      files.delete(relativePath);
      return ok(undefined);
    },
    async hasAnyFiles(prefix) {
      const normalized = prefix.endsWith("/") ? prefix : `${prefix}/`;
      for (const key of files.keys()) {
        if (key === prefix || key.startsWith(normalized)) {
          return ok(true);
        }
      }
      return ok(false);
    },
  };
  return {
    adapter,
    async readBytes(relativePath: string): Promise<Uint8Array> {
      const data = files.get(relativePath);
      if (data === undefined) {
        throw new Error(`Missing in-memory blob at ${relativePath}`);
      }
      return new Uint8Array(data);
    },
  };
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
  view.setUint32(22, computeOggPageCrc32(page), true);
  return page;
}

function buildValidOpusFixture(durationMs: number): Uint8Array {
  const serial = 0x51525354;
  const preSkip = 312;
  const head = new Uint8Array(19);
  const headView = new DataView(head.buffer);
  head.set(new TextEncoder().encode("OpusHead"), 0);
  head[8] = 1;
  head[9] = 1;
  headView.setUint16(10, preSkip, true);
  headView.setUint32(12, 48_000, true);
  headView.setInt16(16, 0, true);
  head[18] = 0;

  const vendor = new TextEncoder().encode("cominutes-parity");
  const tags = new Uint8Array(8 + 4 + vendor.byteLength + 4);
  const tagsView = new DataView(tags.buffer);
  tags.set(new TextEncoder().encode("OpusTags"), 0);
  tagsView.setUint32(8, vendor.byteLength, true);
  tags.set(vendor, 12);
  tagsView.setUint32(12 + vendor.byteLength, 0, true);

  const frame = new Uint8Array([0xf8, 0xff, 0xfe]);
  const targetSamples = (BigInt(durationMs) * 48_000n) / 1000n;
  const neededSamples = BigInt(preSkip) + targetSamples;
  const frameSamples = 960n;
  const totalFrames = Number(
    (neededSamples + frameSamples - 1n) / frameSamples,
  );

  const pages: Uint8Array[] = [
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
  ];

  let seq = 2;
  let emittedFrames = 0;
  const framesPerPage = 50;
  while (emittedFrames < totalFrames) {
    const count = Math.min(framesPerPage, totalFrames - emittedFrames);
    emittedFrames += count;
    const isLast = emittedFrames === totalFrames;
    const pagePackets: Uint8Array[] = [];
    for (let i = 0; i < count; i++) {
      pagePackets.push(frame);
    }
    const granule = isLast
      ? neededSamples
      : BigInt(emittedFrames) * frameSamples;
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

  let totalBytes = 0;
  for (const page of pages) totalBytes += page.byteLength;
  const out = new Uint8Array(totalBytes);
  let pos = 0;
  for (const page of pages) {
    out.set(page, pos);
    pos += page.byteLength;
  }
  return out;
}

async function execLiveCli(
  args: readonly string[],
  deps: Omit<CliDeps, "stdout" | "stderr">,
): Promise<{
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}> {
  let stdout = "";
  let stderr = "";
  const res = await runCli(args, {
    ...deps,
    stdout: (chunk) => {
      stdout += chunk;
    },
    stderr: (chunk) => {
      stderr += chunk;
    },
  });
  return { exitCode: res.exitCode, stdout, stderr };
}

export async function verifyDoorParity(): Promise<ParityReport> {
  const errors: string[] = [];
  const allCapabilities = Object.keys(CAPABILITY_OPERATIONS);

  for (const op of OWNER_ONLY_OPERATIONS) {
    for (const door of OWNER_ONLY_DOORS) {
      if (!isCapabilityAllowedOnDoor(op, door)) {
        errors.push(`owner-only capability ${op} missing on door ${door}`);
      }
    }
    if (isCapabilityAllowedOnDoor(op, "mcp")) {
      errors.push(`owner-only capability ${op} must not be exposed on mcp`);
    }
    if (isCapabilityAllowedOnDoor(op, "http")) {
      errors.push(`owner-only capability ${op} must not be exposed on http`);
    }
  }

  for (const op of SHARED_FIVE_DOOR_OPERATIONS) {
    for (const door of WIRE_DOORS) {
      if (!isCapabilityAllowedOnDoor(op, door)) {
        errors.push(`shared capability ${op} missing on door ${door}`);
      }
    }
  }

  const covered = new Set<WireCapabilityName>();
  for (const entry of CLI_CAPABILITY_COMMANDS) {
    if (!isCapabilityAllowedOnDoor(entry.capability, "cli")) {
      errors.push(
        `CLI command "${entry.command}" references disallowed capability ${entry.capability}`,
      );
    }
    const parsed = parseCliArgs(entry.sampleArgs);
    if (!parsed.ok) {
      errors.push(
        `CLI sample args for "${entry.command}" failed to parse: ${parsed.error.message}`,
      );
    }
    covered.add(entry.capability);
  }

  for (const op of [...SHARED_FIVE_DOOR_OPERATIONS, ...OWNER_ONLY_OPERATIONS]) {
    if (!covered.has(op)) {
      errors.push(`CLI door does not expose capability ${op}`);
    }
  }

  const sampleSha = "a".repeat(64);
  const negativeChecks: readonly {
    readonly name: WireCapabilityName;
    readonly parse: (input: unknown) => { readonly ok: boolean };
    readonly invalid: unknown;
  }[] = [
    {
      name: "listRecordings",
      parse: parseWireListRecordingsResponse,
      invalid: { operation: "listRecordings" },
    },
    {
      name: "searchTranscripts",
      parse: parseWireSearchTranscriptsResponse,
      invalid: {
        contractVersion: "v1",
        door: "cli",
        operation: "searchTranscripts",
        hits: [],
      },
    },
    {
      name: "getRecording",
      parse: parseWireGetRecordingResponse,
      invalid: {
        contractVersion: "v1",
        door: "cli",
        operation: "getRecording",
      },
    },
    {
      name: "getWaveformPeaks",
      parse: parseWireGetWaveformPeaksResponse,
      invalid: {
        contractVersion: "v1",
        door: "cli",
        operation: "getWaveformPeaks",
        recordingId: "",
        tracks: [],
      },
    },
    {
      name: "updateRecordingMetadata",
      parse: parseWireUpdateRecordingMetadataResponse,
      invalid: {
        contractVersion: "v1",
        door: "cli",
        operation: "updateRecordingMetadata",
        recordingId: "rec-1",
        title: "  ",
        updatedAtMs: 100,
      },
    },
    {
      name: "updateRecordingPolicy",
      parse: parseWireUpdateRecordingPolicyResponse,
      invalid: {
        contractVersion: "v1",
        door: "mcp",
        operation: "updateRecordingPolicy",
        recordingId: "rec-1",
        policy: DEFAULT_WIRE_RECORDING_POLICY,
        updatedAtMs: 100,
      },
    },
    {
      name: "deleteRecording",
      parse: parseWireDeleteRecordingResponse,
      invalid: {
        contractVersion: "v1",
        door: "mcp",
        operation: "deleteRecording",
        recordingId: "rec-1",
        deleted: true,
      },
    },
    {
      name: "exportVault",
      parse: parseWireExportVaultResponse,
      invalid: {
        contractVersion: "v1",
        door: "cli",
        operation: "exportVault",
        hostedServicesEnabled: true,
        outDir: "/tmp/out",
        manifestPath: "/tmp/out/manifest.json",
        manifestSha256: sampleSha,
        recordingCount: 0,
        blobCount: 0,
        transcriptSegmentCount: 0,
        deviceCount: 0,
      },
    },
    {
      name: "importPlaudRecording",
      parse: parseWireImportPlaudResponse,
      invalid: {
        contractVersion: "v1",
        door: "mcp",
        operation: "importPlaudRecording",
        recordingId: "plaud_1",
        title: "Field Note",
        source: "plaud_note",
        blobId: sampleSha,
        trackRole: "plaud_mixed",
        byteLength: 32,
        policy: DEFAULT_WIRE_RECORDING_POLICY,
      },
    },
  ];

  for (const check of negativeChecks) {
    if (check.parse(check.invalid).ok) {
      errors.push(`contract parser ${check.name} accepted invalid fixture`);
    }
  }

  const sql = createBunSqliteAdapter(":memory:");
  const repo = createVaultRepository(sql);
  const crypto = createNodeCryptoAdapter();
  const memFs = createInMemoryBlobFs();
  let tmpSeq = 0;
  const blobStore = createBlobStore({
    fs: memFs.adapter,
    hash: crypto,
    nextTempName: () => `parity-${++tmpSeq}`,
  });

  const tempDir = mkdtempSync(join(tmpdir(), "cominutes-parity-"));
  const plaudFile = join(tempDir, "parity-3s.opus");
  const exportDir = join(tempDir, "export");
  const liveExecuted = new Set<WireCapabilityName>();

  try {
    const initRes = await repo.initialize();
    if (!initRes.ok) {
      errors.push(`in-memory vault init failed: ${initRes.error.kind}`);
    } else {
      const opusFixture = buildValidOpusFixture(3000);
      writeFileSync(plaudFile, opusFixture);

      const micBlob = await blobStore.putBlob({ chunks: [opusFixture] });
      const peaks = computeWaveformPeaks([0.2, -0.8, 0.5, -0.4], 4);
      if (!micBlob.ok || !peaks.ok) {
        errors.push("failed to seed in-memory parity fixture blob or peaks");
      } else {
        await repo.recordBlob(micBlob.value, 1_700_000_000_000);
        await repo.createRecording({
          recordingId: "rec-parity",
          title: "Parity Seed Meeting",
          source: "desktop_macos",
          durationMs: 3000,
          createdAtMs: 1_700_000_000_000,
        });
        await repo.attachTrack({
          recordingId: "rec-parity",
          trackRole: "local_mic",
          blobId: micBlob.value.blobId,
          waveformPeaks: peaks.value,
        });
        await repo.upsertTranscriptSegments("rec-parity", [
          {
            segmentId: "seg-parity-1",
            trackRole: "local_mic",
            speakerLabel: "Owner",
            startMs: 0,
            endMs: 1500,
            text: "LocalOnly vault parity check across all nine capabilities.",
            revision: 1,
          },
        ]);

        const baseDeps: Omit<CliDeps, "stdout" | "stderr"> = {
          sql,
          repo,
          nowMs: () => 1_700_000_500_000,
          readBlob: memFs.readBytes,
          blobStore,
          hash: crypto,
        };

        const liveChecks: readonly {
          readonly capability: WireCapabilityName;
          readonly args: readonly string[];
          readonly parse: (input: unknown) => { readonly ok: boolean };
        }[] = [
          {
            capability: "listRecordings",
            args: ["list", "--json"],
            parse: parseWireListRecordingsResponse,
          },
          {
            capability: "searchTranscripts",
            args: ["search", "LocalOnly", "--limit", "5", "--json"],
            parse: parseWireSearchTranscriptsResponse,
          },
          {
            capability: "getRecording",
            args: ["show", "rec-parity", "--json"],
            parse: parseWireGetRecordingResponse,
          },
          {
            capability: "getWaveformPeaks",
            args: ["waveform", "rec-parity", "--json"],
            parse: parseWireGetWaveformPeaksResponse,
          },
          {
            capability: "updateRecordingMetadata",
            args: [
              "update",
              "rec-parity",
              "--title",
              "Updated Parity Title",
              "--json",
            ],
            parse: parseWireUpdateRecordingMetadataResponse,
          },
          {
            capability: "updateRecordingPolicy",
            args: [
              "policy",
              "rec-parity",
              "--visibility",
              "HubMcpOnly",
              "--json",
            ],
            parse: parseWireUpdateRecordingPolicyResponse,
          },
          {
            capability: "importPlaudRecording",
            args: [
              "import",
              "plaud",
              plaudFile,
              "--title",
              "Parity Plaud",
              "--json",
            ],
            parse: parseWireImportPlaudResponse,
          },
          {
            capability: "exportVault",
            args: ["export", "--out", exportDir, "--json"],
            parse: parseWireExportVaultResponse,
          },
        ];

        for (const check of liveChecks) {
          const out = await execLiveCli(check.args, baseDeps);
          if (out.exitCode !== 0) {
            errors.push(
              `live CLI ${check.capability} exited ${out.exitCode}: ${out.stderr.trim()}`,
            );
            continue;
          }
          const parsedJson: unknown = JSON.parse(out.stdout);
          if (!check.parse(parsedJson).ok) {
            errors.push(
              `live CLI ${check.capability} output failed @cominutes/contracts parser`,
            );
            continue;
          }
          liveExecuted.add(check.capability);
        }

        const unconfirmedDelete = await execLiveCli(
          ["delete", "rec-parity", "--json"],
          baseDeps,
        );
        if (unconfirmedDelete.exitCode === 0) {
          errors.push("deleteRecording succeeded without --confirm");
        }

        const confirmedDelete = await execLiveCli(
          ["delete", "rec-parity", "--confirm", "--json"],
          baseDeps,
        );
        if (confirmedDelete.exitCode !== 0) {
          errors.push(
            `live CLI deleteRecording exited ${confirmedDelete.exitCode}: ${confirmedDelete.stderr.trim()}`,
          );
        } else if (
          !parseWireDeleteRecordingResponse(JSON.parse(confirmedDelete.stdout))
            .ok
        ) {
          errors.push(
            "live CLI deleteRecording output failed @cominutes/contracts parser",
          );
        } else {
          liveExecuted.add("deleteRecording");
        }
      }
    }
  } finally {
    sql.close();
    rmSync(tempDir, { recursive: true, force: true });
  }

  if (liveExecuted.size !== allCapabilities.length) {
    errors.push(
      `expected ${allCapabilities.length} live-executed CLI capabilities, got ${liveExecuted.size}`,
    );
  }

  return {
    ok: errors.length === 0,
    errors,
    capabilityCount: allCapabilities.length,
    cliCommandCount: CLI_CAPABILITY_COMMANDS.length,
    parserCount: negativeChecks.length,
    liveExecutedCount: liveExecuted.size,
    executedCapabilities: Array.from(liveExecuted).sort(),
    ownerOnlyCapabilities: [...OWNER_ONLY_OPERATIONS].sort(),
    sharedCapabilities: [...SHARED_FIVE_DOOR_OPERATIONS].sort(),
  };
}

async function main(): Promise<number> {
  const report = await verifyDoorParity();
  if (!report.ok) {
    for (const message of report.errors) {
      process.stderr.write(`parity-doors: ${message}\n`);
    }
    return 1;
  }
  process.stdout.write(
    `parity-doors: verified ${report.capabilityCount}/${report.capabilityCount} capabilities across ${WIRE_DOORS.length} doors, ${report.cliCommandCount} CLI commands, ${report.parserCount} contract parsers, and ${report.liveExecutedCount} live executions\n`,
  );
  return 0;
}

if (import.meta.main) {
  process.exit(await main());
}
