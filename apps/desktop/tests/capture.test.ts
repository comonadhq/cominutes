import { describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, sep } from "node:path";
import {
  DEFAULT_RECORDING_POLICY,
  err,
  ok,
  parseRecordingSource,
  type RecordingSource,
} from "@cominutes/core";
import {
  MAX_CAPTURE_FLUSH_INTERVAL_MS,
  buildHeaderOnlyOggOpus,
  buildMultiplexedPlaudOggOpus,
  buildSyntheticOggOpus,
  computeOggCrc32,
  createDesktopCaptureSupervisor,
  createMacosCaptureProcessRunner,
  createSyntheticTestCaptureRunner,
  normalizePlaudOggBytes,
  parseCaptureTelemetryLine,
  recordingSourceForPlatform,
  recoverNativeSegSessionDir,
  serializeOggPage,
  transitionCaptureState,
  validateOpusPacketAndCountSamples,
  verifyOggOpusBytes,
  type ActiveCaptureHandle,
  type CaptureProcessRunner,
  type CaptureTelemetryEvent,
  type DesktopPlatform,
} from "../src/capture/index";
import {
  IPC_CHANNELS,
  registerDesktopIpcHandlers,
  type IpcMainLike,
} from "../src/ipc";
import { createDesktopCredentialStore } from "../src/credentials/index";
import { createPlaudDesktopBridge } from "../src/plaud/index";
import { bindStartupRecoveryTelemetry } from "../src/runtime-services";
import { createTestVaultFixture } from "./helpers";

const MACOS_CAPTURE_BIN = join(
  import.meta.dir,
  "..",
  "native",
  "macos-capture",
  ".build",
  "debug",
  "macos-capture",
);

function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
  const out = new Uint8Array(total);
  let cursor = 0;
  for (const chunk of chunks) {
    out.set(chunk, cursor);
    cursor += chunk.byteLength;
  }
  return out;
}

function makeOpusHeadPacket(channels: 1 | 2): Uint8Array {
  const pkt = new Uint8Array(19);
  pkt.set(new TextEncoder().encode("OpusHead"), 0);
  pkt[8] = 1;
  pkt[9] = channels;
  pkt[10] = 0x38;
  pkt[11] = 0x01;
  pkt[12] = 0x80;
  pkt[13] = 0xbb;
  pkt[18] = 0;
  return pkt;
}

function makeOpusTagsPacket(): Uint8Array {
  const vendor = new TextEncoder().encode("test");
  const pkt = new Uint8Array(16 + vendor.byteLength);
  pkt.set(new TextEncoder().encode("OpusTags"), 0);
  pkt[8] = vendor.byteLength;
  pkt.set(vendor, 12);
  return pkt;
}

describe("DesktopCaptureSupervisor and Ogg Opus crash recovery", () => {
  test("verifies single-stream and RFC 3533 multiplexed Plaud Ogg Opus streams and enforces RFC 6716 / RFC 7845 checks", () => {
    const valid = buildSyntheticOggOpus({
      trackRole: "local_mic",
      channelCount: 1,
      frameCount: 50,
    });
    const parsed = verifyOggOpusBytes(valid);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.value.channelCount).toBe(1);
    expect(parsed.value.inputSampleRate).toBe(48_000);
    expect(parsed.value.trackRoleTag).toBe("local_mic");
    expect(parsed.value.durationMs).toBe(1_000);
    expect(parsed.value.hasEndOfStream).toBe(true);
    expect(parsed.value.logicalStreamCount).toBe(1);
    expect(parsed.value.audioPacketCount).toBe(51);

    const headerOnly = buildHeaderOnlyOggOpus(1);
    expect(verifyOggOpusBytes(headerOnly).ok).toBe(false);

    const multiplexed = buildMultiplexedPlaudOggOpus({ frameCount: 75 });
    const muxRes = verifyOggOpusBytes(multiplexed);
    expect(muxRes.ok).toBe(true);
    if (!muxRes.ok) return;
    expect(muxRes.value.logicalStreamCount).toBe(2);
    expect(muxRes.value.audioPageCount).toBe(2);
    expect(muxRes.value.audioPacketCount).toBe(76);
    expect(muxRes.value.durationMs).toBe(1_500);
    expect(muxRes.value.trackRoleTag).toBe("plaud_mixed");

    const validPlusHeaderOnlySecondOpus = concatBytes([
      valid,
      buildHeaderOnlyOggOpus(1, 0x9999_0002),
    ]);
    expect(verifyOggOpusBytes(validPlusHeaderOnlySecondOpus).ok).toBe(false);

    const truncatedNoEos = concatBytes([
      serializeOggPage({
        headerType: 0x02,
        granulePosition: 0,
        bitstreamSerial: 0x6001,
        pageSequence: 0,
        packets: [makeOpusHeadPacket(1)],
      }),
      serializeOggPage({
        headerType: 0x00,
        granulePosition: 0,
        bitstreamSerial: 0x6001,
        pageSequence: 1,
        packets: [makeOpusTagsPacket()],
      }),
      serializeOggPage({
        headerType: 0x00,
        granulePosition: 960,
        bitstreamSerial: 0x6001,
        pageSequence: 2,
        packets: [new Uint8Array([0xf8, 0xff, 0xfe])],
      }),
    ]);
    expect(verifyOggOpusBytes(truncatedNoEos).ok).toBe(false);

    expect(validateOpusPacketAndCountSamples(new Uint8Array([0xfa])).ok).toBe(
      false,
    );
    expect(validateOpusPacketAndCountSamples(new Uint8Array([0xfb])).ok).toBe(
      false,
    );

    const invalidOneBytePacketStream = concatBytes([
      serializeOggPage({
        headerType: 0x02,
        granulePosition: 0,
        bitstreamSerial: 0x6002,
        pageSequence: 0,
        packets: [makeOpusHeadPacket(1)],
      }),
      serializeOggPage({
        headerType: 0x00,
        granulePosition: 0,
        bitstreamSerial: 0x6002,
        pageSequence: 1,
        packets: [makeOpusTagsPacket()],
      }),
      serializeOggPage({
        headerType: 0x04,
        granulePosition: 960,
        bitstreamSerial: 0x6002,
        pageSequence: 2,
        packets: [new Uint8Array([0xfa])],
      }),
    ]);
    expect(verifyOggOpusBytes(invalidOneBytePacketStream).ok).toBe(false);

    const sentinelGranuleCompletedStream = concatBytes([
      serializeOggPage({
        headerType: 0x02,
        granulePosition: 0,
        bitstreamSerial: 0x6003,
        pageSequence: 0,
        packets: [makeOpusHeadPacket(1)],
      }),
      serializeOggPage({
        headerType: 0x00,
        granulePosition: 0,
        bitstreamSerial: 0x6003,
        pageSequence: 1,
        packets: [makeOpusTagsPacket()],
      }),
      serializeOggPage({
        headerType: 0x04,
        granulePosition: -1,
        bitstreamSerial: 0x6003,
        pageSequence: 2,
        packets: [new Uint8Array([0xf8, 0xff, 0xfe])],
      }),
    ]);
    expect(verifyOggOpusBytes(sentinelGranuleCompletedStream).ok).toBe(false);

    const emptyNonEosPageStream = concatBytes([
      serializeOggPage({
        headerType: 0x02,
        granulePosition: 0,
        bitstreamSerial: 0x6004,
        pageSequence: 0,
        packets: [makeOpusHeadPacket(1)],
      }),
      serializeOggPage({
        headerType: 0x00,
        granulePosition: 0,
        bitstreamSerial: 0x6004,
        pageSequence: 1,
        packets: [makeOpusTagsPacket()],
      }),
      serializeOggPage({
        headerType: 0x00,
        granulePosition: 0,
        bitstreamSerial: 0x6004,
        pageSequence: 2,
        packets: [],
      }),
      serializeOggPage({
        headerType: 0x04,
        granulePosition: 960,
        bitstreamSerial: 0x6004,
        pageSequence: 3,
        packets: [new Uint8Array([0xf8, 0xff, 0xfe])],
      }),
    ]);
    expect(verifyOggOpusBytes(emptyNonEosPageStream).ok).toBe(false);

    const corrupted = new Uint8Array(valid);
    corrupted[corrupted.byteLength - 1] =
      (corrupted[corrupted.byteLength - 1] ?? 0) ^ 0xff;
    expect(verifyOggOpusBytes(corrupted).ok).toBe(false);
  });

  test("validates RFC 7845 channel mappings, RFC 6716 Appendix B.1 multistream packets, and RFC 7845 §4.5 initial granule offsets", () => {
    function makeMultistreamOpusHead(opts: {
      readonly channels: number;
      readonly mappingFamily: number;
      readonly streamCount: number;
      readonly coupledCount: number;
      readonly mapping: readonly number[];
    }): Uint8Array {
      const pkt = new Uint8Array(21 + opts.mapping.length);
      pkt.set(new TextEncoder().encode("OpusHead"), 0);
      pkt[8] = 1;
      pkt[9] = opts.channels;
      pkt[10] = 0x38;
      pkt[11] = 0x01;
      pkt[12] = 0x80;
      pkt[13] = 0xbb;
      pkt[18] = opts.mappingFamily;
      pkt[19] = opts.streamCount;
      pkt[20] = opts.coupledCount;
      for (let i = 0; i < opts.mapping.length; i++) {
        pkt[21 + i] = opts.mapping[i] ?? 0;
      }
      return pkt;
    }

    function encodeOpusLen(len: number): Uint8Array {
      if (len <= 251) return new Uint8Array([len]);
      const b1 = Math.floor((len - 252) / 4);
      const b0 = len - 4 * b1;
      return new Uint8Array([b0, b1]);
    }

    function makeSelfDelimitingCode0SubPacket(
      payloadBytes: number,
    ): Uint8Array {
      const lenEnc = encodeOpusLen(payloadBytes);
      const out = new Uint8Array(1 + lenEnc.byteLength + payloadBytes);
      out[0] = 0xf8;
      out.set(lenEnc, 1);
      out.fill(0x5a, 1 + lenEnc.byteLength);
      return out;
    }

    function makeOrdinaryCode0SubPacket(payloadBytes: number): Uint8Array {
      const out = new Uint8Array(1 + payloadBytes);
      out[0] = 0xf8;
      out.fill(0x5a, 1);
      return out;
    }

    const zeroStreamHead = makeMultistreamOpusHead({
      channels: 6,
      mappingFamily: 1,
      streamCount: 0,
      coupledCount: 0,
      mapping: [0, 0, 0, 0, 0, 0],
    });
    const zeroStreamOgg = concatBytes([
      serializeOggPage({
        headerType: 0x02,
        granulePosition: 0,
        bitstreamSerial: 0x7101,
        pageSequence: 0,
        packets: [zeroStreamHead],
      }),
      serializeOggPage({
        headerType: 0x00,
        granulePosition: 0,
        bitstreamSerial: 0x7101,
        pageSequence: 1,
        packets: [makeOpusTagsPacket()],
      }),
      serializeOggPage({
        headerType: 0x04,
        granulePosition: 960,
        bitstreamSerial: 0x7101,
        pageSequence: 2,
        packets: [new Uint8Array([0xf8, 0xff, 0xfe])],
      }),
    ]);
    expect(verifyOggOpusBytes(zeroStreamOgg).ok).toBe(false);

    const twoStreamHead = makeMultistreamOpusHead({
      channels: 3,
      mappingFamily: 1,
      streamCount: 2,
      coupledCount: 1,
      mapping: [0, 1, 2],
    });
    const twoStreamSingleOrdinaryOgg = concatBytes([
      serializeOggPage({
        headerType: 0x02,
        granulePosition: 0,
        bitstreamSerial: 0x7102,
        pageSequence: 0,
        packets: [twoStreamHead],
      }),
      serializeOggPage({
        headerType: 0x00,
        granulePosition: 0,
        bitstreamSerial: 0x7102,
        pageSequence: 1,
        packets: [makeOpusTagsPacket()],
      }),
      serializeOggPage({
        headerType: 0x04,
        granulePosition: 960,
        bitstreamSerial: 0x7102,
        pageSequence: 2,
        packets: [new Uint8Array([0xf8, 0x02, 0xaa, 0xbb])],
      }),
    ]);
    expect(verifyOggOpusBytes(twoStreamSingleOrdinaryOgg).ok).toBe(false);

    const surround51Head = makeMultistreamOpusHead({
      channels: 6,
      mappingFamily: 1,
      streamCount: 4,
      coupledCount: 2,
      mapping: [0, 4, 1, 2, 3, 5],
    });
    const surroundPacket = concatBytes([
      makeSelfDelimitingCode0SubPacket(640),
      makeSelfDelimitingCode0SubPacket(640),
      makeSelfDelimitingCode0SubPacket(640),
      makeOrdinaryCode0SubPacket(640),
    ]);
    expect(surroundPacket.byteLength).toBeGreaterThan(2_500);
    const surround51Ogg = concatBytes([
      serializeOggPage({
        headerType: 0x02,
        granulePosition: 0,
        bitstreamSerial: 0x7103,
        pageSequence: 0,
        packets: [surround51Head],
      }),
      serializeOggPage({
        headerType: 0x00,
        granulePosition: 0,
        bitstreamSerial: 0x7103,
        pageSequence: 1,
        packets: [makeOpusTagsPacket()],
      }),
      serializeOggPage({
        headerType: 0x04,
        granulePosition: 960,
        bitstreamSerial: 0x7103,
        pageSequence: 2,
        packets: [surroundPacket],
      }),
    ]);
    const surroundRes = verifyOggOpusBytes(surround51Ogg);
    expect(surroundRes.ok).toBe(true);
    if (surroundRes.ok) {
      expect(surroundRes.value.channelCount).toBe(6);
    }

    const ffmpegPath = existsSync("/opt/homebrew/bin/ffmpeg")
      ? "/opt/homebrew/bin/ffmpeg"
      : existsSync("/usr/local/bin/ffmpeg")
        ? "/usr/local/bin/ffmpeg"
        : undefined;
    if (ffmpegPath !== undefined) {
      const ff = spawnSync(ffmpegPath, [
        "-v",
        "error",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=440:sample_rate=48000:duration=0.2",
        "-af",
        "pan=5.1|FL=c0|FR=c0|FC=c0|LFE=c0|BL=c0|BR=c0",
        "-c:a",
        "libopus",
        "-b:a",
        "320k",
        "-f",
        "ogg",
        "pipe:1",
      ]);
      if (ff.status === 0 && ff.stdout.byteLength > 0) {
        const ffBytes = new Uint8Array(
          ff.stdout.buffer,
          ff.stdout.byteOffset,
          ff.stdout.byteLength,
        );
        const ffVerified = verifyOggOpusBytes(ffBytes);
        expect(ffVerified.ok).toBe(true);
        if (ffVerified.ok) {
          expect(ffVerified.value.channelCount).toBe(6);
        }
      }
    }

    const initialOffset = 48_000;
    const fiftyPackets = Array.from(
      { length: 50 },
      () => new Uint8Array([0xf8, 0xff, 0xfe]),
    );
    const offsetStream = concatBytes([
      serializeOggPage({
        headerType: 0x02,
        granulePosition: 0,
        bitstreamSerial: 0x7104,
        pageSequence: 0,
        packets: [makeOpusHeadPacket(1)],
      }),
      serializeOggPage({
        headerType: 0x00,
        granulePosition: 0,
        bitstreamSerial: 0x7104,
        pageSequence: 1,
        packets: [makeOpusTagsPacket()],
      }),
      serializeOggPage({
        headerType: 0x00,
        granulePosition: initialOffset + 48_000,
        bitstreamSerial: 0x7104,
        pageSequence: 2,
        packets: fiftyPackets,
      }),
      serializeOggPage({
        headerType: 0x00,
        granulePosition: initialOffset + 96_000,
        bitstreamSerial: 0x7104,
        pageSequence: 3,
        packets: fiftyPackets,
      }),
      serializeOggPage({
        headerType: 0x00,
        granulePosition: initialOffset + 144_000,
        bitstreamSerial: 0x7104,
        pageSequence: 4,
        packets: fiftyPackets,
      }),
      serializeOggPage({
        headerType: 0x04,
        granulePosition: initialOffset + 144_312,
        bitstreamSerial: 0x7104,
        pageSequence: 5,
        packets: [new Uint8Array([0xf8, 0xff, 0xfe])],
      }),
    ]);
    const offsetRes = verifyOggOpusBytes(offsetStream);
    expect(offsetRes.ok).toBe(true);
    if (offsetRes.ok) {
      expect(offsetRes.value.durationMs).toBe(3_000);
      expect(offsetRes.value.totalGranuleSamples).toBe(144_000);
    }
  });

  test("handles real Plaud firmware 0-byte EOS marker pages and unsealed PLAUD.AI multiplexed streams without relaxing strict verification", () => {
    const encoder = new TextEncoder();

    const withZeroByteEos = concatBytes([
      serializeOggPage({
        headerType: 0x02,
        granulePosition: 0,
        bitstreamSerial: 0x8101,
        pageSequence: 0,
        packets: [makeOpusHeadPacket(1)],
      }),
      serializeOggPage({
        headerType: 0x00,
        granulePosition: 0,
        bitstreamSerial: 0x8101,
        pageSequence: 1,
        packets: [makeOpusTagsPacket()],
      }),
      serializeOggPage({
        headerType: 0x00,
        granulePosition: 960,
        bitstreamSerial: 0x8101,
        pageSequence: 2,
        packets: [new Uint8Array([0xf8, 0xff, 0xfe])],
      }),
      serializeOggPage({
        headerType: 0x04,
        granulePosition: 960,
        bitstreamSerial: 0x8101,
        pageSequence: 3,
        packets: [new Uint8Array(0)],
      }),
    ]);
    const zeroEosRes = verifyOggOpusBytes(withZeroByteEos);
    expect(zeroEosRes.ok).toBe(true);
    if (zeroEosRes.ok) {
      expect(zeroEosRes.value.audioPacketCount).toBe(1);
      expect(zeroEosRes.value.hasEndOfStream).toBe(true);
    }

    const midStreamZeroByte = concatBytes([
      serializeOggPage({
        headerType: 0x02,
        granulePosition: 0,
        bitstreamSerial: 0x8102,
        pageSequence: 0,
        packets: [makeOpusHeadPacket(1)],
      }),
      serializeOggPage({
        headerType: 0x00,
        granulePosition: 0,
        bitstreamSerial: 0x8102,
        pageSequence: 1,
        packets: [makeOpusTagsPacket()],
      }),
      serializeOggPage({
        headerType: 0x00,
        granulePosition: 960,
        bitstreamSerial: 0x8102,
        pageSequence: 2,
        packets: [new Uint8Array([0xf8, 0xff, 0xfe]), new Uint8Array(0)],
      }),
      serializeOggPage({
        headerType: 0x04,
        granulePosition: 1_920,
        bitstreamSerial: 0x8102,
        pageSequence: 3,
        packets: [new Uint8Array([0xf8, 0xff, 0xfe])],
      }),
    ]);
    expect(verifyOggOpusBytes(midStreamZeroByte).ok).toBe(false);

    const zeroEosAdvancingGranule = concatBytes([
      serializeOggPage({
        headerType: 0x02,
        granulePosition: 0,
        bitstreamSerial: 0x8103,
        pageSequence: 0,
        packets: [makeOpusHeadPacket(1)],
      }),
      serializeOggPage({
        headerType: 0x00,
        granulePosition: 0,
        bitstreamSerial: 0x8103,
        pageSequence: 1,
        packets: [makeOpusTagsPacket()],
      }),
      serializeOggPage({
        headerType: 0x00,
        granulePosition: 960,
        bitstreamSerial: 0x8103,
        pageSequence: 2,
        packets: [new Uint8Array([0xf8, 0xff, 0xfe])],
      }),
      serializeOggPage({
        headerType: 0x04,
        granulePosition: 1_920,
        bitstreamSerial: 0x8103,
        pageSequence: 3,
        packets: [new Uint8Array(0)],
      }),
    ]);
    expect(verifyOggOpusBytes(zeroEosAdvancingGranule).ok).toBe(false);

    const unsealedPlaudAiMux = concatBytes([
      serializeOggPage({
        headerType: 0x02,
        granulePosition: 0,
        bitstreamSerial: 0x8201,
        pageSequence: 0,
        packets: [makeOpusHeadPacket(1)],
      }),
      serializeOggPage({
        headerType: 0x02,
        granulePosition: 0,
        bitstreamSerial: 0x8202,
        pageSequence: 0,
        packets: [encoder.encode("PLAUD.AI\x01\x00meta")],
      }),
      serializeOggPage({
        headerType: 0x00,
        granulePosition: 0,
        bitstreamSerial: 0x8201,
        pageSequence: 1,
        packets: [makeOpusTagsPacket()],
      }),
      serializeOggPage({
        headerType: 0x00,
        granulePosition: 1,
        bitstreamSerial: 0x8202,
        pageSequence: 1,
        packets: [encoder.encode("frame:1")],
      }),
      serializeOggPage({
        headerType: 0x00,
        granulePosition: 48_000,
        bitstreamSerial: 0x8201,
        pageSequence: 2,
        packets: Array.from(
          { length: 50 },
          () => new Uint8Array([0xf8, 0xff, 0xfe]),
        ),
      }),
    ]);

    expect(verifyOggOpusBytes(unsealedPlaudAiMux).ok).toBe(false);

    const normalized = normalizePlaudOggBytes(unsealedPlaudAiMux);
    expect(normalized.ok).toBe(true);
    if (!normalized.ok) return;
    expect(normalized.value.sealedMissingEos).toBe(true);
    expect(normalized.value.info.hasEndOfStream).toBe(true);
    expect(normalized.value.info.logicalStreamCount).toBe(2);
    expect(verifyOggOpusBytes(normalized.value.bytes).ok).toBe(true);
    expect(verifyOggOpusBytes(unsealedPlaudAiMux).ok).toBe(false);

    const truncatedWithoutPlaudSidecar = concatBytes([
      serializeOggPage({
        headerType: 0x02,
        granulePosition: 0,
        bitstreamSerial: 0x8203,
        pageSequence: 0,
        packets: [makeOpusHeadPacket(1)],
      }),
      serializeOggPage({
        headerType: 0x00,
        granulePosition: 0,
        bitstreamSerial: 0x8203,
        pageSequence: 1,
        packets: [makeOpusTagsPacket()],
      }),
      serializeOggPage({
        headerType: 0x00,
        granulePosition: 960,
        bitstreamSerial: 0x8203,
        pageSequence: 2,
        packets: [new Uint8Array([0xf8, 0xff, 0xfe])],
      }),
    ]);
    expect(normalizePlaudOggBytes(truncatedWithoutPlaudSidecar).ok).toBe(false);

    const withTrailingGarbage = concatBytes([
      unsealedPlaudAiMux,
      new Uint8Array([0xde, 0xad, 0xbe, 0xef]),
    ]);
    expect(normalizePlaudOggBytes(withTrailingGarbage).ok).toBe(false);

    const withBadCrc = new Uint8Array(unsealedPlaudAiMux);
    withBadCrc[withBadCrc.byteLength - 1] =
      (withBadCrc[withBadCrc.byteLength - 1] ?? 0) ^ 0xff;
    expect(normalizePlaudOggBytes(withBadCrc).ok).toBe(false);
  });

  test("rejects split PLAUD.AI BOS packets when magic spans two packets on the BOS page", () => {
    const encoder = new TextEncoder();
    const splitBosMagic = concatBytes([
      serializeOggPage({
        headerType: 0x02,
        granulePosition: 0,
        bitstreamSerial: 0x8301,
        pageSequence: 0,
        packets: [makeOpusHeadPacket(1)],
      }),
      serializeOggPage({
        headerType: 0x02,
        granulePosition: 0,
        bitstreamSerial: 0x8302,
        pageSequence: 0,
        packets: [encoder.encode("PLAU"), encoder.encode("D.AI")],
      }),
      serializeOggPage({
        headerType: 0x00,
        granulePosition: 0,
        bitstreamSerial: 0x8301,
        pageSequence: 1,
        packets: [makeOpusTagsPacket()],
      }),
      serializeOggPage({
        headerType: 0x00,
        granulePosition: 960,
        bitstreamSerial: 0x8301,
        pageSequence: 2,
        packets: [new Uint8Array([0xf8, 0xff, 0xfe])],
      }),
    ]);
    expect(normalizePlaudOggBytes(splitBosMagic).ok).toBe(false);
  });

  test("seals an unsealed PLAUD.AI sidecar stream even when the Opus stream already has EOS", () => {
    const encoder = new TextEncoder();
    const collectLastHeaderTypes = (bytes: Uint8Array): Map<number, number> => {
      const lastTypes = new Map<number, number>();
      const view = new DataView(
        bytes.buffer,
        bytes.byteOffset,
        bytes.byteLength,
      );
      let offset = 0;
      while (offset < bytes.byteLength) {
        const headerType = bytes[offset + 5] ?? 0;
        const serial = view.getUint32(offset + 14, true);
        const segCount = bytes[offset + 26] ?? 0;
        let bodyLen = 0;
        for (let i = 0; i < segCount; i++) {
          bodyLen += bytes[offset + 27 + i] ?? 0;
        }
        lastTypes.set(serial, headerType);
        offset += 27 + segCount + bodyLen;
      }
      return lastTypes;
    };

    const sealedOpusUnsealedSidecar = concatBytes([
      serializeOggPage({
        headerType: 0x02,
        granulePosition: 0,
        bitstreamSerial: 0x8311,
        pageSequence: 0,
        packets: [makeOpusHeadPacket(1)],
      }),
      serializeOggPage({
        headerType: 0x02,
        granulePosition: 0,
        bitstreamSerial: 0x8312,
        pageSequence: 0,
        packets: [encoder.encode("PLAUD.AI\x01\x00meta")],
      }),
      serializeOggPage({
        headerType: 0x00,
        granulePosition: 0,
        bitstreamSerial: 0x8311,
        pageSequence: 1,
        packets: [makeOpusTagsPacket()],
      }),
      serializeOggPage({
        headerType: 0x04,
        granulePosition: 960,
        bitstreamSerial: 0x8311,
        pageSequence: 2,
        packets: [new Uint8Array([0xf8, 0xff, 0xfe])],
      }),
    ]);
    const sealedSidecarRes = normalizePlaudOggBytes(sealedOpusUnsealedSidecar);
    expect(sealedSidecarRes.ok).toBe(true);
    if (!sealedSidecarRes.ok) return;
    expect(sealedSidecarRes.value.sealedMissingEos).toBe(true);
    const lastTypes = collectLastHeaderTypes(sealedSidecarRes.value.bytes);
    expect(((lastTypes.get(0x8311) ?? 0) & 0x04) !== 0).toBe(true);
    expect(((lastTypes.get(0x8312) ?? 0) & 0x04) !== 0).toBe(true);

    const secondPass = normalizePlaudOggBytes(sealedSidecarRes.value.bytes);
    expect(secondPass.ok).toBe(true);
    if (secondPass.ok) {
      expect(secondPass.value.sealedMissingEos).toBe(false);
      expect(secondPass.value.bytes).toEqual(sealedSidecarRes.value.bytes);
    }
  });

  test("rejects sealing a PLAUD.AI sidecar whose final page ends in an unterminated 255 lace", () => {
    const encoder = new TextEncoder();
    const buildRawPage = (
      headerType: number,
      granule: bigint,
      serial: number,
      sequence: number,
      lacing: readonly number[],
      body: Uint8Array,
    ): Uint8Array => {
      const page = new Uint8Array(27 + lacing.length + body.byteLength);
      page[0] = 0x4f;
      page[1] = 0x67;
      page[2] = 0x67;
      page[3] = 0x53;
      page[4] = 0x00;
      page[5] = headerType;
      const view = new DataView(page.buffer, page.byteOffset, page.byteLength);
      view.setBigInt64(6, granule, true);
      view.setUint32(14, serial, true);
      view.setUint32(18, sequence, true);
      view.setUint32(22, 0, true);
      page[26] = lacing.length;
      for (let i = 0; i < lacing.length; i++) {
        page[27 + i] = lacing[i] ?? 0;
      }
      page.set(body, 27 + lacing.length);
      view.setUint32(22, computeOggCrc32(page), true);
      return page;
    };

    const unterminatedSidecarUnsealedOpus = concatBytes([
      serializeOggPage({
        headerType: 0x02,
        granulePosition: 0,
        bitstreamSerial: 0x8321,
        pageSequence: 0,
        packets: [makeOpusHeadPacket(1)],
      }),
      serializeOggPage({
        headerType: 0x02,
        granulePosition: 0,
        bitstreamSerial: 0x8322,
        pageSequence: 0,
        packets: [encoder.encode("PLAUD.AI\x01\x00meta")],
      }),
      serializeOggPage({
        headerType: 0x00,
        granulePosition: 0,
        bitstreamSerial: 0x8321,
        pageSequence: 1,
        packets: [makeOpusTagsPacket()],
      }),
      buildRawPage(0x00, 1n, 0x8322, 1, [255], new Uint8Array(255).fill(0x41)),
      serializeOggPage({
        headerType: 0x00,
        granulePosition: 960,
        bitstreamSerial: 0x8321,
        pageSequence: 2,
        packets: [new Uint8Array([0xf8, 0xff, 0xfe])],
      }),
    ]);
    expect(normalizePlaudOggBytes(unterminatedSidecarUnsealedOpus).ok).toBe(
      false,
    );

    const unterminatedSidecarSealedOpus = concatBytes([
      serializeOggPage({
        headerType: 0x02,
        granulePosition: 0,
        bitstreamSerial: 0x8323,
        pageSequence: 0,
        packets: [makeOpusHeadPacket(1)],
      }),
      serializeOggPage({
        headerType: 0x02,
        granulePosition: 0,
        bitstreamSerial: 0x8324,
        pageSequence: 0,
        packets: [encoder.encode("PLAUD.AI\x01\x00meta")],
      }),
      serializeOggPage({
        headerType: 0x00,
        granulePosition: 0,
        bitstreamSerial: 0x8323,
        pageSequence: 1,
        packets: [makeOpusTagsPacket()],
      }),
      buildRawPage(0x00, 1n, 0x8324, 1, [255], new Uint8Array(255).fill(0x42)),
      serializeOggPage({
        headerType: 0x04,
        granulePosition: 960,
        bitstreamSerial: 0x8323,
        pageSequence: 2,
        packets: [new Uint8Array([0xf8, 0xff, 0xfe])],
      }),
    ]);
    expect(normalizePlaudOggBytes(unterminatedSidecarSealedOpus).ok).toBe(
      false,
    );
  });

  test("compares 64-bit granule positions with exact BigInt precision on 0-byte EOS pages", () => {
    const patchGranuleAndCrc = (
      page: Uint8Array,
      granule: bigint,
    ): Uint8Array => {
      const cloned = new Uint8Array(page);
      const view = new DataView(
        cloned.buffer,
        cloned.byteOffset,
        cloned.byteLength,
      );
      view.setBigInt64(6, granule, true);
      cloned[22] = 0;
      cloned[23] = 0;
      cloned[24] = 0;
      cloned[25] = 0;
      view.setUint32(22, computeOggCrc32(cloned), true);
      return cloned;
    };

    const advancing64BitZeroEos = concatBytes([
      serializeOggPage({
        headerType: 0x02,
        granulePosition: 0,
        bitstreamSerial: 0x8331,
        pageSequence: 0,
        packets: [makeOpusHeadPacket(1)],
      }),
      serializeOggPage({
        headerType: 0x00,
        granulePosition: 0,
        bitstreamSerial: 0x8331,
        pageSequence: 1,
        packets: [makeOpusTagsPacket()],
      }),
      patchGranuleAndCrc(
        serializeOggPage({
          headerType: 0x00,
          granulePosition: 960,
          bitstreamSerial: 0x8331,
          pageSequence: 2,
          packets: [new Uint8Array([0xf8, 0xff, 0xfe])],
        }),
        9007199254740992n,
      ),
      patchGranuleAndCrc(
        serializeOggPage({
          headerType: 0x04,
          granulePosition: 960,
          bitstreamSerial: 0x8331,
          pageSequence: 3,
          packets: [new Uint8Array(0)],
        }),
        9007199254740993n,
      ),
    ]);
    expect(verifyOggOpusBytes(advancing64BitZeroEos).ok).toBe(false);

    const exact64BitZeroEos = concatBytes([
      serializeOggPage({
        headerType: 0x02,
        granulePosition: 0,
        bitstreamSerial: 0x8332,
        pageSequence: 0,
        packets: [makeOpusHeadPacket(1)],
      }),
      serializeOggPage({
        headerType: 0x00,
        granulePosition: 0,
        bitstreamSerial: 0x8332,
        pageSequence: 1,
        packets: [makeOpusTagsPacket()],
      }),
      patchGranuleAndCrc(
        serializeOggPage({
          headerType: 0x00,
          granulePosition: 960,
          bitstreamSerial: 0x8332,
          pageSequence: 2,
          packets: [new Uint8Array([0xf8, 0xff, 0xfe])],
        }),
        9007199254740992n,
      ),
      patchGranuleAndCrc(
        serializeOggPage({
          headerType: 0x04,
          granulePosition: 960,
          bitstreamSerial: 0x8332,
          pageSequence: 3,
          packets: [new Uint8Array(0)],
        }),
        9007199254740992n,
      ),
    ]);
    expect(verifyOggOpusBytes(exact64BitZeroEos).ok).toBe(true);
  });

  test("refuses synthetic fallback in production when native capture helper is absent and preserves staged native .seg files", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-cap-no-fallback-"));
    const stagingDir = join(workDir, "staging");
    const fixture = await createTestVaultFixture(join(workDir, "vault"));
    try {
      const prodSupervisor = createDesktopCaptureSupervisor({
        blobStore: fixture.blobStore,
        vault: fixture.vault,
        stagingRootDir: stagingDir,
        platform: "darwin",
      });

      const startRes = await prodSupervisor.startRecording({
        sessionId: "sess-no-helper",
        title: "No Native Helper",
      });
      expect(startRes.ok).toBe(false);
      if (!startRes.ok) {
        expect(startRes.error.kind).toBe("capture-backend-unavailable");
      }

      const segDir = join(
        stagingDir,
        "sess-native-01",
        "segments",
        "local_mic",
      );
      await mkdir(segDir, { recursive: true });
      const packet = new Uint8Array([0xf8, 0xff, 0xfe]);
      const prefix = new TextEncoder().encode("local_mic:1:960:");
      const crcBuf = new Uint8Array(prefix.byteLength + packet.byteLength);
      crcBuf.set(prefix, 0);
      crcBuf.set(packet, prefix.byteLength);
      const segFile = join(segDir, "seg-000001.seg");
      const segPayload = JSON.stringify({
        version: 1,
        trackRole: "local_mic",
        sequence: 1,
        sampleRate: 48_000,
        channelCount: 1,
        sampleCount: 960,
        durationMs: 20,
        granuleEnd: 960,
        packetsBase64: [Buffer.from(packet).toString("base64")],
        peakBuckets: [0.4],
        payloadCrc32: computeOggCrc32(crcBuf),
      });
      await writeFile(segFile, segPayload);

      const recoverRes = await prodSupervisor.recoverInterruptedSessions();
      expect(recoverRes.ok).toBe(false);
      if (!recoverRes.ok) {
        expect(recoverRes.error.kind).toBe("capture-backend-unavailable");
      }
      expect(existsSync(segFile)).toBe(true);
      expect(await readFile(segFile, "utf8")).toBe(segPayload);

      const nativeRecovered = await recoverNativeSegSessionDir(
        join(stagingDir, "sess-native-01"),
      );
      expect(nativeRecovered.ok).toBe(true);
      if (nativeRecovered.ok) {
        expect(nativeRecovered.value.tracks).toHaveLength(1);
        expect(nativeRecovered.value.tracks[0]?.trackRole).toBe("local_mic");
      }
    } finally {
      fixture.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("continues startup recovery past failed staged sessions while preserving failed dirs untouched", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-cap-partial-rec-"));
    const stagingDir = join(workDir, "staging");
    const fixture = await createTestVaultFixture(join(workDir, "vault"));
    try {
      const emptyDir = join(stagingDir, "a-empty");
      await mkdir(emptyDir, { recursive: true });
      await writeFile(join(emptyDir, "orphan.tmp"), "incomplete");

      const validSegDir = join(stagingDir, "b-valid", "segments", "local_mic");
      await mkdir(validSegDir, { recursive: true });
      await writeFile(
        join(stagingDir, "b-valid", "desktop-session.json"),
        JSON.stringify({
          sessionId: "b-valid",
          title: "Recovered After Empty Dir",
          platform: "linux",
          startedAtMs: 2_000,
        }),
      );
      await writeFile(
        join(validSegDir, "seg-000001.json"),
        JSON.stringify({
          trackRole: "local_mic",
          sequence: 1,
          frameCount: 50,
          peaks: [0.3, 0.5],
        }),
      );

      const supervisor = createDesktopCaptureSupervisor({
        blobStore: fixture.blobStore,
        vault: fixture.vault,
        stagingRootDir: stagingDir,
        platform: "linux",
        runner: createSyntheticTestCaptureRunner(() => 5_000),
      });

      const res = await supervisor.recoverInterruptedSessions();
      expect(res.ok).toBe(true);
      if (!res.ok) return;

      expect(res.value.recovered).toHaveLength(1);
      expect(res.value.recovered[0]?.sessionId).toBe("b-valid");
      expect(res.value.failed).toHaveLength(1);
      expect(res.value.failed[0]?.sessionDir).toBe(emptyDir);

      expect(existsSync(emptyDir)).toBe(true);
      expect(existsSync(join(stagingDir, "b-valid"))).toBe(false);

      const partialEvents: CaptureTelemetryEvent[] = [];
      let partialFinishLoad: (() => void) | undefined;
      bindStartupRecoveryTelemetry(
        {
          isDestroyed: () => false,
          send(_channel, payload) {
            partialEvents.push(payload);
          },
          on(_event, listener) {
            partialFinishLoad = listener;
          },
        },
        () => supervisor.getStartupRecovery(),
        () => 6_000,
      );
      expect(partialEvents).toEqual([]);
      partialFinishLoad?.();
      expect(partialEvents).toHaveLength(1);
      if (partialEvents[0]?.type === "error") {
        expect(partialEvents[0].code).toBe("startup_recovery_partial");
      }

      const rec = await fixture.vault.getRecording("capture:b-valid");
      expect(rec.ok).toBe(true);
    } finally {
      fixture.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("transitions out of Recording into Failed on terminal io_error telemetry and unexpected post-ready helper exit", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-cap-term-err-"));
    const fixture = await createTestVaultFixture(join(workDir, "vault"));
    try {
      let emitToSupervisor:
        ((event: CaptureTelemetryEvent) => void) | undefined;
      let killedAbruptly = false;
      const observedErrors: CaptureTelemetryEvent[] = [];

      const errorInjectingRunner: CaptureProcessRunner = {
        async start(req) {
          emitToSupervisor = req.onEvent;
          req.onEvent({
            type: "ready",
            sessionId: req.sessionId,
            mode: req.mode,
            flushIntervalMs: req.flushIntervalMs,
            timestampMs: 1_000,
          });
          return ok({
            async stopAndSeal() {
              return {
                ok: false,
                error: {
                  kind: "helper-error",
                  code: "io_error",
                  message: "disk full",
                },
              };
            },
            async killAbruptly() {
              killedAbruptly = true;
            },
          });
        },
        async recover(sessionDir) {
          return recoverNativeSegSessionDir(sessionDir);
        },
      };

      const supervisorA = createDesktopCaptureSupervisor({
        blobStore: fixture.blobStore,
        vault: fixture.vault,
        stagingRootDir: join(workDir, "staging-a"),
        platform: "darwin",
        macosRunner: errorInjectingRunner,
        onTelemetry(event) {
          if (event.type === "error") observedErrors.push(event);
        },
      });

      const startedA = await supervisorA.startRecording({
        sessionId: "sess-io-fail",
        title: "Disk Full Test",
      });
      expect(startedA.ok).toBe(true);
      expect(supervisorA.getState().status).toBe("Recording");

      emitToSupervisor?.({
        type: "error",
        code: "io_error",
        message: "Disk full during atomic segment flush",
        recoverable: false,
        timestampMs: 2_500,
      });

      const failedStateA = supervisorA.getState();
      expect(failedStateA.status).toBe("Failed");
      if (failedStateA.status === "Failed") {
        expect(failedStateA.code).toBe("io_error");
      }
      expect(killedAbruptly).toBe(true);
      expect(observedErrors).toHaveLength(1);

      const scriptPath = join(workDir, "crash-after-ready.sh");
      await writeFile(
        scriptPath,
        [
          "#!/bin/sh",
          'printf \'{"type":"ready","sessionId":"sess-post-ready","mode":"synthetic","flushIntervalMs":1000,"timestampMs":1000}\\n\'',
          "sleep 0.05",
          "exit 42",
        ].join("\n"),
      );
      await chmod(scriptPath, 0o700);

      let resolveCrashEvent: ((ev: CaptureTelemetryEvent) => void) | undefined;
      const crashEventSeen = new Promise<CaptureTelemetryEvent>((resolve) => {
        resolveCrashEvent = resolve;
      });

      const supervisorB = createDesktopCaptureSupervisor({
        blobStore: fixture.blobStore,
        vault: fixture.vault,
        stagingRootDir: join(workDir, "staging-b"),
        platform: "darwin",
        macosRunner: createMacosCaptureProcessRunner({
          binaryPath: scriptPath,
          readyTimeoutMs: 2_000,
        }),
        onTelemetry(event) {
          if (event.type === "error") {
            resolveCrashEvent?.(event);
          }
        },
      });

      const startedB = await supervisorB.startRecording({
        sessionId: "sess-post-ready",
        title: "Post-Ready Crash Test",
        mode: "synthetic",
        flushIntervalMs: 1_000,
      });
      expect(startedB.ok).toBe(true);
      expect(supervisorB.getState().status).toBe("Recording");

      const crashEvent = await Promise.race([
        crashEventSeen,
        new Promise<CaptureTelemetryEvent>((_, reject) =>
          setTimeout(
            () => reject(new Error("Timed out waiting for unexpected exit")),
            3_000,
          ),
        ),
      ]);
      expect(crashEvent.type).toBe("error");
      if (crashEvent.type === "error") {
        expect(crashEvent.code).toBe("unexpected_exit");
        expect(crashEvent.recoverable).toBe(false);
      }

      const failedStateB = supervisorB.getState();
      expect(failedStateB.status).toBe("Failed");
      if (failedStateB.status === "Failed") {
        expect(failedStateB.code).toBe("unexpected_exit");
      }
      const stopAfterCrash = await supervisorB.stopRecording();
      expect(stopAfterCrash.ok).toBe(false);
    } finally {
      fixture.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("preserves Failed state when terminal io_error occurs during stopRecording and propagates ENOTDIR staging errors", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-cap-b6-"));
    const fixture = await createTestVaultFixture(join(workDir, "vault"));
    try {
      const stopErrorRunner: CaptureProcessRunner = {
        async start(req) {
          req.onEvent({
            type: "ready",
            sessionId: req.sessionId,
            mode: req.mode,
            flushIntervalMs: req.flushIntervalMs,
            timestampMs: 1_000,
          });
          return ok({
            async stopAndSeal() {
              req.onEvent({
                type: "error",
                code: "io_error",
                message: "disk full while sealing",
                recoverable: false,
                timestampMs: 2_000,
              });
              return {
                ok: false,
                error: {
                  kind: "helper-error",
                  code: "io_error",
                  message: "disk full while sealing",
                },
              };
            },
            async killAbruptly() {
              return undefined;
            },
          });
        },
        async recover(sessionDir) {
          return recoverNativeSegSessionDir(sessionDir);
        },
      };

      const stopFailSupervisor = createDesktopCaptureSupervisor({
        blobStore: fixture.blobStore,
        vault: fixture.vault,
        stagingRootDir: join(workDir, "staging-stop-fail"),
        platform: "darwin",
        macosRunner: stopErrorRunner,
      });

      const started = await stopFailSupervisor.startRecording({
        sessionId: "sess-stop-io-err",
        title: "Stop IO Error",
      });
      expect(started.ok).toBe(true);

      const stopRes = await stopFailSupervisor.stopRecording();
      expect(stopRes.ok).toBe(false);
      const afterStopState = stopFailSupervisor.getState();
      expect(afterStopState.status).toBe("Failed");
      if (afterStopState.status === "Failed") {
        expect(afterStopState.code).toBe("io_error");
      }

      const notADirPath = join(workDir, "not-a-directory");
      await writeFile(notADirPath, "regular-file-blocking-staging");

      const badRootSupervisor = createDesktopCaptureSupervisor({
        blobStore: fixture.blobStore,
        vault: fixture.vault,
        stagingRootDir: notADirPath,
        platform: "linux",
        runner: createSyntheticTestCaptureRunner(() => 3_000),
      });

      const enotdirRes = await badRootSupervisor.recoverInterruptedSessions();
      expect(enotdirRes.ok).toBe(false);
      if (!enotdirRes.ok) {
        expect(enotdirRes.error.kind).toBe("storage-error");
      }
      const failedRecoveryState = badRootSupervisor.getStartupRecovery();
      expect(failedRecoveryState.status).toBe("failed");

      const sentEvents: Array<{
        readonly channel: string;
        readonly payload: CaptureTelemetryEvent;
      }> = [];
      let finishLoadHandler: (() => void) | undefined;
      bindStartupRecoveryTelemetry(
        {
          isDestroyed: () => false,
          send(channel, payload) {
            sentEvents.push({ channel, payload });
          },
          on(_event, listener) {
            finishLoadHandler = listener;
          },
        },
        () => badRootSupervisor.getStartupRecovery(),
        () => 9_000,
      );
      expect(sentEvents).toEqual([]);
      finishLoadHandler?.();
      expect(sentEvents).toHaveLength(1);
      expect(sentEvents[0]?.channel).toBe(IPC_CHANNELS.captureTelemetry);
      expect(sentEvents[0]?.payload.type).toBe("error");
      if (sentEvents[0]?.payload.type === "error") {
        expect(sentEvents[0].payload.code).toBe("startup_recovery_failed");
      }

      const ipcHandlers = new Map<
        string,
        (event: unknown, ...args: unknown[]) => unknown
      >();
      const fakeIpc: IpcMainLike = {
        handle(channel, listener) {
          ipcHandlers.set(channel, listener);
        },
      };
      registerDesktopIpcHandlers(fakeIpc, {
        capture: badRootSupervisor,
        plaud: createPlaudDesktopBridge({
          blobStore: fixture.blobStore,
          vault: fixture.vault,
          pullStagingDir: join(workDir, "pulls"),
        }),
        credentials: createDesktopCredentialStore({
          filePath: join(workDir, "creds.json"),
          safeStorage: {
            isEncryptionAvailable: () => true,
            encryptString: (t) => Buffer.from(t, "utf8"),
            decryptString: (b) => b.toString("utf8"),
          },
        }),
      });
      const ipcStartupState = await ipcHandlers.get(
        IPC_CHANNELS.captureGetStartupRecovery,
      )?.({});
      expect(ipcStartupState).toEqual(failedRecoveryState);
    } finally {
      fixture.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("rejects early-exiting helper binary immediately before ready and serializes concurrent start() atomically", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-cap-conc-"));
    const fixture = await createTestVaultFixture(join(workDir, "vault"));
    try {
      const falseRunner = createMacosCaptureProcessRunner({
        binaryPath: "/usr/bin/false",
        readyTimeoutMs: 2_000,
      });
      const failingSupervisor = createDesktopCaptureSupervisor({
        blobStore: fixture.blobStore,
        vault: fixture.vault,
        stagingRootDir: join(workDir, "staging-fail"),
        platform: "darwin",
        macosRunner: falseRunner,
      });

      const earlyExit = await failingSupervisor.startRecording({
        sessionId: "sess-false",
        title: "Immediate Exit Helper",
      });
      expect(earlyExit.ok).toBe(false);
      if (!earlyExit.ok) {
        expect(earlyExit.error.kind).toBe("helper-error");
        if (earlyExit.error.kind === "helper-error") {
          expect(earlyExit.error.code).toBe("early_exit");
        }
      }
      expect(failingSupervisor.getState().status).toBe("Idle");

      let runnerStarts = 0;
      const slowRunner: CaptureProcessRunner = {
        async start(req) {
          runnerStarts += 1;
          await new Promise<void>((resolve) => setTimeout(resolve, 40));
          req.onEvent({
            type: "ready",
            sessionId: req.sessionId,
            mode: req.mode,
            flushIntervalMs: req.flushIntervalMs,
            timestampMs: 1_000,
          });
          return ok({
            async stopAndSeal() {
              const oggPath = join(req.sessionDir, "local_mic.ogg");
              const ogg = buildSyntheticOggOpus({
                trackRole: "local_mic",
                channelCount: 1,
                frameCount: 50,
              });
              await writeFile(oggPath, ogg);
              return ok({
                type: "sealed",
                sessionId: req.sessionId,
                durationMs: 1_000,
                tracks: [
                  {
                    trackRole: "local_mic",
                    filePath: oggPath,
                    byteLength: ogg.byteLength,
                    durationMs: 1_000,
                    sampleRate: 48_000,
                    channelCount: 1,
                    waveformPeaks: [0.5],
                  },
                ],
                recovered: false,
                discardedTempFiles: 0,
                discardedCorruptSegments: 0,
                timestampMs: 2_000,
              });
            },
            async killAbruptly() {
              return undefined;
            },
          });
        },
        async recover(sessionDir) {
          return recoverNativeSegSessionDir(sessionDir);
        },
      };

      const concSupervisor = createDesktopCaptureSupervisor({
        blobStore: fixture.blobStore,
        vault: fixture.vault,
        stagingRootDir: join(workDir, "staging-conc"),
        platform: "darwin",
        macosRunner: slowRunner,
      });

      const [r1, r2] = await Promise.all([
        concSupervisor.startRecording({
          sessionId: "sess-race-1",
          title: "First Caller",
        }),
        concSupervisor.startRecording({
          sessionId: "sess-race-2",
          title: "Second Caller",
        }),
      ]);

      expect(runnerStarts).toBe(1);
      expect(r1.ok).toBe(true);
      expect(r2.ok).toBe(false);
      if (!r2.ok) {
        expect(r2.error.kind).toBe("already-recording");
      }
      const sealed = await concSupervisor.stopRecording();
      expect(sealed.ok).toBe(true);
    } finally {
      fixture.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("enforces Idle -> Recording -> Sealed state machine and rejects flush intervals > 2000 ms", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-cap-state-"));
    const fixture = await createTestVaultFixture(join(workDir, "vault"));
    try {
      const supervisor = createDesktopCaptureSupervisor({
        blobStore: fixture.blobStore,
        vault: fixture.vault,
        stagingRootDir: join(workDir, "staging"),
        platform: "linux",
        runner: createSyntheticTestCaptureRunner(() => 10_000),
        nowMs: () => 10_000,
      });

      const tooSlow = await supervisor.startRecording({
        sessionId: "sess-invalid",
        title: "Invalid cadence",
        flushIntervalMs: MAX_CAPTURE_FLUSH_INTERVAL_MS + 1,
      });
      expect(tooSlow.ok).toBe(false);
      if (!tooSlow.ok) {
        expect(tooSlow.error.kind).toBe("invalid-flush-interval");
      }

      const stopWhileIdle = await supervisor.stopRecording();
      expect(stopWhileIdle.ok).toBe(false);

      const started = await supervisor.startRecording({
        sessionId: "sess-linux-1",
        title: "Linux Standup",
        flushIntervalMs: 500,
      });
      expect(started.ok).toBe(true);
      expect(supervisor.getState().status).toBe("Recording");

      const duplicateStart = await supervisor.startRecording({
        sessionId: "sess-linux-2",
        title: "Overlap",
        flushIntervalMs: 500,
      });
      expect(duplicateStart.ok).toBe(false);

      const sealed = await supervisor.stopRecording();
      expect(sealed.ok).toBe(true);
      if (!sealed.ok) return;
      expect(supervisor.getState().status).toBe("Sealed");
      expect(sealed.value.tracks.map((t) => t.trackRole)).toEqual([
        "local_mic",
        "system_audio",
      ]);

      const storedRec = await fixture.vault.getRecording(
        sealed.value.recordingId,
      );
      expect(storedRec.ok).toBe(true);
      if (!storedRec.ok) return;
      expect(storedRec.value.source).toBe("desktop_linux");
      expect(storedRec.value.policy).toEqual(DEFAULT_RECORDING_POLICY);
      expect(storedRec.value.tracks).toHaveLength(2);
      for (const track of storedRec.value.tracks) {
        expect(track.waveformPeaks).toBeDefined();
        const blob = await fixture.blobStore.getVerifiedBlob(track.blobId);
        expect(blob.ok).toBe(true);
        if (!blob.ok) continue;
        expect(verifyOggOpusBytes(blob.value).ok).toBe(true);
      }

      const invalidReset = transitionCaptureState(
        { status: "Idle" },
        {
          kind: "seal",
          recordingId: "x",
          sealedAtMs: 1,
          durationMs: 1,
          tracks: [],
        },
      );
      expect(invalidReset.ok).toBe(false);
    } finally {
      fixture.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("parses all NDJSON capture telemetry event shapes including ready and rejects malformed JSON", () => {
    const readyLine = JSON.stringify({
      type: "ready",
      sessionId: "s-1",
      mode: "process-tap",
      flushIntervalMs: 2_000,
      timestampMs: 400,
    });
    const parsedReady = parseCaptureTelemetryLine(readyLine);
    expect(parsedReady.ok).toBe(true);
    if (parsedReady.ok && parsedReady.value.type === "ready") {
      expect(parsedReady.value.mode).toBe("process-tap");
    }

    const vuLine = JSON.stringify({
      type: "vu",
      sessionId: "s-1",
      localMic: { track: "local_mic", rms: 0.2, peak: 0.6, clipping: false },
      systemAudio: {
        track: "system_audio",
        rms: 0.1,
        peak: 0.3,
        clipping: false,
      },
      timestampMs: 500,
    });
    const parsed = parseCaptureTelemetryLine(vuLine);
    expect(parsed.ok).toBe(true);
    if (parsed.ok && parsed.value.type === "vu") {
      expect(parsed.value.localMic.peak).toBe(0.6);
      expect(parsed.value.systemAudio.rms).toBe(0.1);
    }

    expect(parseCaptureTelemetryLine("not-json").ok).toBe(false);
    expect(
      parseCaptureTelemetryLine('{"type":"unknown","timestampMs":1}').ok,
    ).toBe(false);
  });

  test("recovers all flushed <=2s chunks into verified dual-track recordings after abrupt crash [control:capture-recovery]", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-cap-recover-"));
    const stagingDir = join(workDir, "staging");
    const fixture = await createTestVaultFixture(join(workDir, "vault"));
    const queuedForTranscription: string[] = [];

    try {
      const useRealMacosBinary =
        process.platform === "darwin" && existsSync(MACOS_CAPTURE_BIN);
      const macosRunner = useRealMacosBinary
        ? createMacosCaptureProcessRunner({ binaryPath: MACOS_CAPTURE_BIN })
        : undefined;
      const syntheticRunner = createSyntheticTestCaptureRunner();

      const flushedEvents: CaptureTelemetryEvent[] = [];
      let resolveFlushed: (() => void) | undefined;
      const bothTracksFlushed = new Promise<void>((resolve) => {
        resolveFlushed = resolve;
      });
      const flushedTracks = new Set<string>();

      const supervisorBeforeCrash = createDesktopCaptureSupervisor({
        blobStore: fixture.blobStore,
        vault: fixture.vault,
        stagingRootDir: stagingDir,
        platform: useRealMacosBinary ? "darwin" : "linux",
        ...(macosRunner !== undefined
          ? { macosRunner }
          : { runner: syntheticRunner }),
        onTelemetry(event) {
          if (event.type === "chunk_flushed") {
            flushedEvents.push(event);
            flushedTracks.add(event.track);
            if (
              flushedTracks.has("local_mic") &&
              flushedTracks.has("system_audio")
            ) {
              resolveFlushed?.();
            }
          }
        },
      });

      const started = await supervisorBeforeCrash.startRecording({
        sessionId: "sess-sigkill-01",
        title: "Interrupted Design Review",
        mode: "synthetic",
        flushIntervalMs: 500,
      });
      expect(started.ok).toBe(true);

      await Promise.race([
        bothTracksFlushed,
        new Promise<void>((_, reject) => {
          setTimeout(
            () => reject(new Error("Timed out waiting for dual-track flush")),
            5_000,
          );
        }),
      ]);

      await supervisorBeforeCrash.simulateCrashForTest();

      const corruptTmpDir = join(
        stagingDir,
        "sess-sigkill-01",
        "segments",
        "local_mic",
      );
      await mkdir(corruptTmpDir, { recursive: true });
      await writeFile(
        join(corruptTmpDir, "seg-999999.seg.tmp.crashed"),
        "partial-unflushed-write",
      );

      const supervisorAfterRestart = createDesktopCaptureSupervisor({
        blobStore: fixture.blobStore,
        vault: fixture.vault,
        stagingRootDir: stagingDir,
        platform: useRealMacosBinary ? "darwin" : "linux",
        ...(macosRunner !== undefined
          ? { macosRunner }
          : { runner: syntheticRunner }),
        onReadyForTranscription(recordingId) {
          queuedForTranscription.push(recordingId);
          return ok(undefined);
        },
      });

      const recovered =
        await supervisorAfterRestart.recoverInterruptedSessions();
      expect(recovered.ok).toBe(true);
      if (!recovered.ok) return;
      expect(recovered.value.failed).toEqual([]);
      expect(recovered.value.recovered).toHaveLength(1);
      const outcome = recovered.value.recovered[0];
      expect(outcome).toBeDefined();
      if (outcome === undefined) return;

      expect(outcome.recovered).toBe(true);
      expect(outcome.sessionId).toBe("sess-sigkill-01");
      expect(outcome.recordingId).toBe("capture:sess-sigkill-01");
      expect(outcome.discardedTempFiles).toBeGreaterThanOrEqual(1);
      expect(outcome.tracks.map((t) => t.trackRole)).toEqual([
        "local_mic",
        "system_audio",
      ]);
      expect(queuedForTranscription).toEqual(["capture:sess-sigkill-01"]);

      const recording = await fixture.vault.getRecording(outcome.recordingId);
      expect(recording.ok).toBe(true);
      if (!recording.ok) return;
      expect(recording.value.title).toBe("Interrupted Design Review");
      expect(recording.value.policy).toEqual(DEFAULT_RECORDING_POLICY);
      expect(recording.value.tracks).toHaveLength(2);
      for (const track of recording.value.tracks) {
        const blobRes = await fixture.blobStore.getVerifiedBlob(track.blobId);
        expect(blobRes.ok).toBe(true);
        if (!blobRes.ok) continue;
        const verifiedOgg = verifyOggOpusBytes(blobRes.value);
        expect(verifiedOgg.ok).toBe(true);
        if (verifiedOgg.ok) {
          expect(verifiedOgg.value.inputSampleRate).toBe(48_000);
          expect(verifiedOgg.value.trackRoleTag).toBe(track.trackRole);
        }
      }

      const secondRestart =
        await supervisorAfterRestart.recoverInterruptedSessions();
      expect(secondRestart).toEqual({
        ok: true,
        value: { recovered: [], failed: [] },
      });
      expect(flushedEvents.length).toBeGreaterThanOrEqual(2);
    } finally {
      fixture.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("rejects startRecording that reuses an occupied staging directory or file and preserves staged audio for recovery", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-cap-occupied-"));
    const stagingDir = join(workDir, "staging");
    const fixture = await createTestVaultFixture(join(workDir, "vault"));

    try {
      const innerRunner = createSyntheticTestCaptureRunner(() => 5_000);
      let startCalls = 0;
      let emitToSupervisor:
        ((event: CaptureTelemetryEvent) => void) | undefined;
      let resolveFlushed: (() => void) | undefined;
      const bothTracksFlushed = new Promise<void>((resolve) => {
        resolveFlushed = resolve;
      });
      const flushedTracks = new Set<string>();

      const countingRunner: CaptureProcessRunner = {
        async start(req) {
          startCalls += 1;
          emitToSupervisor = req.onEvent;
          return innerRunner.start(req);
        },
        async recover(sessionDir) {
          return innerRunner.recover(sessionDir);
        },
      };

      const supervisor = createDesktopCaptureSupervisor({
        blobStore: fixture.blobStore,
        vault: fixture.vault,
        stagingRootDir: stagingDir,
        platform: "linux",
        runner: countingRunner,
        nowMs: () => 5_000,
        onTelemetry(event) {
          if (event.type === "chunk_flushed") {
            flushedTracks.add(event.track);
            if (
              flushedTracks.has("local_mic") &&
              flushedTracks.has("system_audio")
            ) {
              resolveFlushed?.();
            }
          }
        },
      });

      const firstStart = await supervisor.startRecording({
        sessionId: "sess-occupied-01",
        title: "Original Interrupted Meeting",
        flushIntervalMs: 100,
      });
      expect(firstStart.ok).toBe(true);

      await Promise.race([
        bothTracksFlushed,
        new Promise<void>((_, reject) => {
          setTimeout(
            () => reject(new Error("Timed out waiting for staged segments")),
            5_000,
          );
        }),
      ]);

      emitToSupervisor?.({
        type: "error",
        code: "io_error",
        message: "Disk I/O interrupted capture",
        recoverable: false,
        timestampMs: 6_000,
      });
      const failedState = supervisor.getState();
      expect(failedState.status).toBe("Failed");
      expect(startCalls).toBe(1);

      const sessionDir = join(stagingDir, "sess-occupied-01");
      const metaPath = join(sessionDir, "desktop-session.json");
      const localMicSegPath = join(
        sessionDir,
        "segments",
        "local_mic",
        "seg-000001.json",
      );
      const originalMeta = await readFile(metaPath, "utf8");
      const originalSegBytes = new Uint8Array(await readFile(localMicSegPath));

      const retryStart = await supervisor.startRecording({
        sessionId: "sess-occupied-01",
        title: "Overwrite Attempt",
        flushIntervalMs: 100,
      });
      expect(retryStart.ok).toBe(false);
      if (!retryStart.ok) {
        expect(retryStart.error.kind).toBe("storage-error");
      }
      expect(startCalls).toBe(1);
      expect(supervisor.getState()).toEqual(failedState);
      expect(await readFile(metaPath, "utf8")).toBe(originalMeta);
      expect(new Uint8Array(await readFile(localMicSegPath))).toEqual(
        originalSegBytes,
      );

      const preExistingFile = join(stagingDir, "sess-file-occupied");
      await writeFile(preExistingFile, "do-not-clobber");
      const fileCollision = await supervisor.startRecording({
        sessionId: "sess-file-occupied",
        title: "File Collision Attempt",
        flushIntervalMs: 100,
      });
      expect(fileCollision.ok).toBe(false);
      if (!fileCollision.ok) {
        expect(fileCollision.error.kind).toBe("storage-error");
      }
      expect(startCalls).toBe(1);
      expect(supervisor.getState()).toEqual(failedState);
      expect(await readFile(preExistingFile, "utf8")).toBe("do-not-clobber");

      const recovered = await supervisor.recoverInterruptedSessions();
      expect(recovered.ok).toBe(true);
      if (!recovered.ok) return;
      expect(recovered.value.failed).toEqual([]);
      expect(recovered.value.recovered).toHaveLength(1);
      const outcome = recovered.value.recovered[0];
      expect(outcome?.sessionId).toBe("sess-occupied-01");
      expect(outcome?.recordingId).toBe("capture:sess-occupied-01");
      expect(outcome?.tracks.map((t) => t.trackRole)).toEqual([
        "local_mic",
        "system_audio",
      ]);

      const stored = await fixture.vault.getRecording(
        "capture:sess-occupied-01",
      );
      expect(stored.ok).toBe(true);
      if (stored.ok) {
        expect(stored.value.title).toBe("Original Interrupted Meeting");
        expect(stored.value.tracks).toHaveLength(2);
        for (const track of stored.value.tracks) {
          const blob = await fixture.blobStore.getVerifiedBlob(track.blobId);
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

  test("rolls back partial desktop-session.json and sessionDir on metadata write failure so retries succeed while leaving pre-existing dirs untouched", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-cap-meta-efbig-"));
    const stagingDir = join(workDir, "staging");
    const fixture = await createTestVaultFixture(join(workDir, "vault"));
    const desktopRoot = join(import.meta.dir, "..");

    const childScript = [
      'import { createBlobStore, createVaultRepository } from "@cominutes/core";',
      'import { createDesktopCaptureSupervisor, createSyntheticTestCaptureRunner } from "./src/capture/index";',
      'import { createDesktopBlobFsAdapter, createNodeSha256Adapter } from "./src/storage";',
      'import { createTestSqliteAdapter } from "./tests/helpers";',
      "const stagingRootDir = process.argv[1];",
      "const sessionId = process.argv[2];",
      "if (stagingRootDir === undefined || sessionId === undefined) process.exit(2);",
      "const blobStore = createBlobStore({",
      "  fs: createDesktopBlobFsAdapter(`${stagingRootDir}-blobs`),",
      "  hash: createNodeSha256Adapter(),",
      '  nextTempName: () => "tmp-1",',
      "});",
      'const sql = createTestSqliteAdapter(":memory:");',
      "const vault = createVaultRepository(sql, { hash: createNodeSha256Adapter() });",
      "const init = await vault.initialize();",
      "if (!init.ok) throw new Error(init.error.kind);",
      "const supervisor = createDesktopCaptureSupervisor({",
      "  blobStore,",
      "  vault,",
      "  stagingRootDir,",
      '  platform: "linux",',
      "  runner: createSyntheticTestCaptureRunner(() => 5_000),",
      "  nowMs: () => 5_000,",
      "});",
      "const res = await supervisor.startRecording({",
      "  sessionId,",
      '  title: "T".repeat(8_192),',
      "  flushIntervalMs: 100,",
      "});",
      "process.stdout.write(JSON.stringify({",
      "  ok: res.ok,",
      "  errorKind: res.ok ? undefined : res.error.kind,",
      "  errorMessage: res.ok ? undefined : res.error.message,",
      "  status: supervisor.getState().status,",
      "}));",
      "sql.close();",
    ].join("\n");

    const runUnderFileSizeLimit = (sessionId: string) => {
      const child = spawnSync(
        "bash",
        [
          "-c",
          'trap "" XFSZ; ulimit -f 1; exec "$1" -e "$2" "$3" "$4"',
          "_",
          process.execPath,
          childScript,
          stagingDir,
          sessionId,
        ],
        { cwd: desktopRoot, encoding: "utf8" },
      );
      expect(child.status).toBe(0);
      const decoded: unknown = JSON.parse(child.stdout);
      expect(typeof decoded === "object" && decoded !== null).toBe(true);
      const record =
        typeof decoded === "object" && decoded !== null
          ? Object.fromEntries(Object.entries(decoded))
          : {};
      return {
        ok: record["ok"],
        errorKind: record["errorKind"],
        errorMessage:
          typeof record["errorMessage"] === "string"
            ? record["errorMessage"]
            : "",
        status: record["status"],
      };
    };

    try {
      const partialSessionId = "sess-partial-meta";
      const partialSessionDir = join(stagingDir, partialSessionId);
      const partialMetaPath = join(partialSessionDir, "desktop-session.json");

      const firstAttempt = runUnderFileSizeLimit(partialSessionId);
      expect(firstAttempt.ok).toBe(false);
      expect(firstAttempt.errorKind).toBe("storage-error");
      expect(firstAttempt.errorMessage).toContain("EFBIG");
      expect(firstAttempt.status).toBe("Idle");

      expect(existsSync(partialMetaPath)).toBe(false);
      expect(existsSync(partialSessionDir)).toBe(false);

      const supervisor = createDesktopCaptureSupervisor({
        blobStore: fixture.blobStore,
        vault: fixture.vault,
        stagingRootDir: stagingDir,
        platform: "linux",
        runner: createSyntheticTestCaptureRunner(() => 6_000),
        nowMs: () => 6_000,
      });

      const retryStart = await supervisor.startRecording({
        sessionId: partialSessionId,
        title: "Clean Retry After EFBIG",
        flushIntervalMs: 100,
      });
      expect(retryStart.ok).toBe(true);
      const sealed = await supervisor.stopRecording();
      expect(sealed.ok).toBe(true);
      if (sealed.ok) {
        expect(sealed.value.recordingId).toBe(`capture:${partialSessionId}`);
      }

      const occupiedSessionId = "sess-preexisting-occupied";
      const occupiedDir = join(stagingDir, occupiedSessionId);
      const occupiedMetaPath = join(occupiedDir, "desktop-session.json");
      const occupiedExtraPath = join(occupiedDir, "staged.txt");
      await mkdir(occupiedDir, { recursive: true });
      await writeFile(occupiedMetaPath, '{"keep":"original"}');
      await writeFile(occupiedExtraPath, "preserve-me");

      const occupiedAttempt = runUnderFileSizeLimit(occupiedSessionId);
      expect(occupiedAttempt.ok).toBe(false);
      expect(occupiedAttempt.errorKind).toBe("storage-error");
      expect(occupiedAttempt.errorMessage).toContain("already exists");
      expect(existsSync(occupiedDir)).toBe(true);
      expect(await readFile(occupiedMetaPath, "utf8")).toBe(
        '{"keep":"original"}',
      );
      expect(await readFile(occupiedExtraPath, "utf8")).toBe("preserve-me");

      const emptySessionId = "sess-preexisting-empty";
      const emptyDir = join(stagingDir, emptySessionId);
      await mkdir(emptyDir, { recursive: true });
      const emptyAttempt = await supervisor.startRecording({
        sessionId: emptySessionId,
        title: "Must Not Remove Pre-Existing Empty Dir",
        flushIntervalMs: 100,
      });
      expect(emptyAttempt.ok).toBe(false);
      if (!emptyAttempt.ok) {
        expect(emptyAttempt.error.kind).toBe("storage-error");
      }
      expect(existsSync(emptyDir)).toBe(true);
    } finally {
      fixture.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("preserves competing desktop-session.json file and symlink when open(wx) fails with EEXIST", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-cap-meta-race-"));
    const stagingDir = join(workDir, "staging");
    const fixture = await createTestVaultFixture(join(workDir, "vault"));

    try {
      await mkdir(stagingDir, { recursive: true });
      const externalTarget = join(workDir, "external-target.txt");
      await writeFile(externalTarget, "do-not-delete");

      const supervisor = createDesktopCaptureSupervisor({
        blobStore: fixture.blobStore,
        vault: fixture.vault,
        stagingRootDir: stagingDir,
        platform: "linux",
        runner: createSyntheticTestCaptureRunner(() => 6_500),
        nowMs: () => 6_500,
      });

      const racerScript = [
        'import { existsSync, symlinkSync, writeFileSync } from "node:fs";',
        "const [sessionDir, metaPath, mode, linkTarget] = process.argv.slice(1);",
        "if (!sessionDir || !metaPath || !mode || !linkTarget) process.exit(2);",
        'process.stdout.write("ready\\n");',
        "const deadline = Date.now() + 5_000;",
        "while (!existsSync(sessionDir) && Date.now() < deadline) {}",
        "if (!existsSync(sessionDir)) process.exit(3);",
        'if (mode === "symlink") {',
        "  symlinkSync(linkTarget, metaPath);",
        "} else {",
        '  writeFileSync(metaPath, "competing-writer-payload", { flag: "wx" });',
        "}",
      ].join("\n");

      const variants: ReadonlyArray<{
        readonly sessionId: string;
        readonly mode: "file" | "symlink";
      }> = [
        { sessionId: "sess-race-file", mode: "file" },
        { sessionId: "sess-race-link", mode: "symlink" },
      ];

      for (const variant of variants) {
        const sessionDir = join(stagingDir, variant.sessionId);
        const metaPath = join(sessionDir, "desktop-session.json");
        const writer = spawn(
          process.execPath,
          [
            "-e",
            racerScript,
            sessionDir,
            metaPath,
            variant.mode,
            externalTarget,
          ],
          { stdio: ["ignore", "pipe", "pipe"] },
        );
        const closed = once(writer, "close");
        await once(writer.stdout, "data");

        const res = await supervisor.startRecording({
          sessionId: variant.sessionId,
          title: '"'.repeat(2 * 1024 * 1024),
          flushIntervalMs: 100,
        });
        const [exitCode] = await closed;
        if (res.ok) {
          await supervisor.simulateCrashForTest();
        }

        expect(exitCode).toBe(0);
        expect(res.ok).toBe(false);
        if (!res.ok) {
          expect(res.error.kind).toBe("storage-error");
          if (res.error.kind === "storage-error") {
            expect(res.error.message).toContain("EEXIST");
          }
        }
        expect(supervisor.getState()).toEqual({ status: "Idle" });

        const metaStat = await lstat(metaPath);
        if (variant.mode === "symlink") {
          expect(metaStat.isSymbolicLink()).toBe(true);
          expect(await readlink(metaPath)).toBe(externalTarget);
        } else {
          expect(metaStat.isFile()).toBe(true);
          expect(await readFile(metaPath, "utf8")).toBe(
            "competing-writer-payload",
          );
        }
      }
    } finally {
      fixture.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("never unlinks competing desktop-session.json file or symlink across EFBIG rollback timings while cleaning partial temp files for retry", async () => {
    const workDir = await mkdtemp(
      join(tmpdir(), "cominutes-cap-efbig-replace-"),
    );
    const stagingDir = join(workDir, "staging");
    const fixture = await createTestVaultFixture(join(workDir, "vault"));
    const desktopRoot = join(import.meta.dir, "..");
    const externalTarget = join(workDir, "external-target.txt");
    await writeFile(externalTarget, "do-not-delete");

    const childScript = [
      'import { existsSync, readdirSync, renameSync, symlinkSync } from "node:fs";',
      'import { lstat, open, unlink } from "node:fs/promises";',
      'import { join } from "node:path";',
      'import { createBlobStore, createVaultRepository } from "@cominutes/core";',
      'import { createDesktopCaptureSupervisor, createSyntheticTestCaptureRunner } from "./src/capture/index";',
      'import { createDesktopBlobFsAdapter, createNodeSha256Adapter } from "./src/storage";',
      'import { createTestSqliteAdapter } from "./tests/helpers";',
      "const [stagingRootDir, sessionId, mode, timing, replacementSourcePath, externalTargetPath] = process.argv.slice(1);",
      "if (!stagingRootDir || !sessionId || !mode || !timing || !replacementSourcePath || !externalTargetPath) process.exit(2);",
      "const probePath = `${stagingRootDir}-probe-${sessionId}`;",
      'const probeHandle = await open(probePath, "wx", 0o600);',
      "const fileHandleProto = Object.getPrototypeOf(probeHandle);",
      "const probeStat = await lstat(probePath, { bigint: true });",
      "const bigIntStatsProto = Object.getPrototypeOf(probeStat);",
      "await probeHandle.close();",
      "await unlink(probePath);",
      "const sessionDir = join(stagingRootDir, sessionId);",
      'const metaPath = join(sessionDir, "desktop-session.json");',
      "const origWriteFile = fileHandleProto.writeFile;",
      "const origClose = fileHandleProto.close;",
      "const origIsFile = bigIntStatsProto.isFile;",
      "let interceptedWrite = false;",
      "let placedCompeting = false;",
      "let metaExistedDuringWrite;",
      "let tmpFilesDuringWrite = 0;",
      "const placeCompeting = () => {",
      "  if (placedCompeting) return;",
      "  placedCompeting = true;",
      '  if (mode === "file") {',
      "    renameSync(replacementSourcePath, metaPath);",
      '  } else if (mode === "symlink") {',
      "    const tmpLinkPath = join(stagingRootDir, `.competing-link-${sessionId}`);",
      "    symlinkSync(externalTargetPath, tmpLinkPath);",
      "    renameSync(tmpLinkPath, metaPath);",
      "  }",
      "};",
      "fileHandleProto.writeFile = function (...args) {",
      "  if (!interceptedWrite && existsSync(sessionDir)) {",
      "    interceptedWrite = true;",
      "    metaExistedDuringWrite = existsSync(metaPath);",
      '    tmpFilesDuringWrite = readdirSync(sessionDir).filter((name) => name.startsWith(".desktop-session.") && name.endsWith(".tmp")).length;',
      '    if (timing === "during-write") {',
      "      placeCompeting();",
      "    }",
      "  }",
      "  return origWriteFile.apply(this, args);",
      "};",
      "bigIntStatsProto.isFile = function (...args) {",
      '  if (interceptedWrite && timing === "post-lstat" && !placedCompeting) {',
      "    placeCompeting();",
      "  }",
      "  return origIsFile.apply(this, args);",
      "};",
      "fileHandleProto.close = function (...args) {",
      '  if (interceptedWrite && timing === "post-lstat" && !placedCompeting) {',
      "    placeCompeting();",
      "  }",
      "  return origClose.apply(this, args);",
      "};",
      "const blobStore = createBlobStore({",
      "  fs: createDesktopBlobFsAdapter(`${stagingRootDir}-blobs`),",
      "  hash: createNodeSha256Adapter(),",
      '  nextTempName: () => "tmp-1",',
      "});",
      'const sql = createTestSqliteAdapter(":memory:");',
      "const vault = createVaultRepository(sql, { hash: createNodeSha256Adapter() });",
      "const init = await vault.initialize();",
      "if (!init.ok) throw new Error(init.error.kind);",
      "const supervisor = createDesktopCaptureSupervisor({",
      "  blobStore,",
      "  vault,",
      "  stagingRootDir,",
      '  platform: "linux",',
      "  runner: createSyntheticTestCaptureRunner(() => 5_000),",
      "  nowMs: () => 5_000,",
      "});",
      "try {",
      "  const res = await supervisor.startRecording({",
      "    sessionId,",
      '    title: timing === "after-mkdir" ? \'"\'.repeat(2 * 1024 * 1024) : "T".repeat(8_192),',
      "    flushIntervalMs: 100,",
      "  });",
      "  process.stdout.write(JSON.stringify({",
      "    ok: res.ok,",
      "    errorKind: res.ok ? undefined : res.error.kind,",
      "    errorMessage: res.ok ? undefined : res.error.message,",
      "    status: supervisor.getState().status,",
      "    interceptedWrite,",
      "    placedCompeting,",
      "    metaExistedDuringWrite,",
      "    tmpFilesDuringWrite,",
      "  }));",
      "} finally {",
      "  fileHandleProto.writeFile = origWriteFile;",
      "  fileHandleProto.close = origClose;",
      "  bigIntStatsProto.isFile = origIsFile;",
      "  sql.close();",
      "}",
    ].join("\n");

    const racerScript = [
      'import { existsSync, renameSync, symlinkSync } from "node:fs";',
      "const [sessionDir, metaPath, mode, replacementSourcePath, linkTarget, tmpLinkPath] = process.argv.slice(1);",
      "if (!sessionDir || !metaPath || !mode || !replacementSourcePath || !linkTarget || !tmpLinkPath) process.exit(2);",
      'process.stdout.write("ready\\n");',
      "const deadline = Date.now() + 5_000;",
      "while (!existsSync(sessionDir) && Date.now() < deadline) {}",
      "if (!existsSync(sessionDir)) process.exit(3);",
      'if (mode === "symlink") {',
      "  symlinkSync(linkTarget, tmpLinkPath);",
      "  renameSync(tmpLinkPath, metaPath);",
      "} else {",
      "  renameSync(replacementSourcePath, metaPath);",
      "}",
    ].join("\n");

    const runScenario = (
      sessionId: string,
      mode: "file" | "symlink" | "none",
      timing: "post-lstat" | "during-write" | "after-mkdir",
      replacementSourcePath: string,
    ) => {
      const child = spawnSync(
        "bash",
        [
          "-c",
          'trap "" XFSZ; ulimit -f 1; exec "$1" -e "$2" "$3" "$4" "$5" "$6" "$7" "$8"',
          "_",
          process.execPath,
          childScript,
          stagingDir,
          sessionId,
          mode,
          timing,
          replacementSourcePath,
          externalTarget,
        ],
        { cwd: desktopRoot, encoding: "utf8" },
      );
      expect(child.status).toBe(0);
      const decoded: unknown = JSON.parse(child.stdout);
      expect(typeof decoded === "object" && decoded !== null).toBe(true);
      const record =
        typeof decoded === "object" && decoded !== null
          ? Object.fromEntries(Object.entries(decoded))
          : {};
      return {
        ok: record["ok"],
        errorKind: record["errorKind"],
        errorMessage:
          typeof record["errorMessage"] === "string"
            ? record["errorMessage"]
            : "",
        status: record["status"],
        interceptedWrite: record["interceptedWrite"],
        placedCompeting: record["placedCompeting"],
        metaExistedDuringWrite: record["metaExistedDuringWrite"],
        tmpFilesDuringWrite: record["tmpFilesDuringWrite"],
      };
    };

    try {
      const replacementPayload = '{"owner":"competing-replacement"}';
      const hookedTimings: ReadonlyArray<"post-lstat" | "during-write"> = [
        "post-lstat",
        "during-write",
      ];

      for (const timing of hookedTimings) {
        const replacementSourcePath = join(
          workDir,
          `replacement-${timing}.json`,
        );
        await writeFile(replacementSourcePath, replacementPayload);
        const replacementStat = await lstat(replacementSourcePath, {
          bigint: true,
        });

        const fileSessionId = `sess-efbig-${timing}-file`;
        const fileSessionDir = join(stagingDir, fileSessionId);
        const fileMetaPath = join(fileSessionDir, "desktop-session.json");
        const fileAttempt = runScenario(
          fileSessionId,
          "file",
          timing,
          replacementSourcePath,
        );
        expect(fileAttempt.ok).toBe(false);
        expect(fileAttempt.errorKind).toBe("storage-error");
        expect(fileAttempt.errorMessage).toContain("EFBIG");
        expect(fileAttempt.status).toBe("Idle");
        expect(fileAttempt.interceptedWrite).toBe(true);
        expect(fileAttempt.placedCompeting).toBe(true);
        expect(existsSync(fileSessionDir)).toBe(true);
        expect(existsSync(fileMetaPath)).toBe(true);
        expect(fileAttempt.metaExistedDuringWrite).toBe(false);
        expect(fileAttempt.tmpFilesDuringWrite).toBe(1);
        expect(await readdir(fileSessionDir)).toEqual(["desktop-session.json"]);
        const survivingFileStat = await lstat(fileMetaPath, { bigint: true });
        expect(survivingFileStat.isSymbolicLink()).toBe(false);
        expect(survivingFileStat.isFile()).toBe(true);
        expect(survivingFileStat.dev).toBe(replacementStat.dev);
        expect(survivingFileStat.ino).toBe(replacementStat.ino);
        expect(await readFile(fileMetaPath, "utf8")).toBe(replacementPayload);

        const linkSessionId = `sess-efbig-${timing}-link`;
        const linkSessionDir = join(stagingDir, linkSessionId);
        const linkMetaPath = join(linkSessionDir, "desktop-session.json");
        const linkAttempt = runScenario(
          linkSessionId,
          "symlink",
          timing,
          externalTarget,
        );
        expect(linkAttempt.ok).toBe(false);
        expect(linkAttempt.errorKind).toBe("storage-error");
        expect(linkAttempt.errorMessage).toContain("EFBIG");
        expect(linkAttempt.status).toBe("Idle");
        expect(linkAttempt.interceptedWrite).toBe(true);
        expect(linkAttempt.placedCompeting).toBe(true);
        expect(existsSync(linkSessionDir)).toBe(true);
        expect(linkAttempt.metaExistedDuringWrite).toBe(false);
        expect(linkAttempt.tmpFilesDuringWrite).toBe(1);
        expect(await readdir(linkSessionDir)).toEqual(["desktop-session.json"]);
        const survivingLinkStat = await lstat(linkMetaPath);
        expect(survivingLinkStat.isSymbolicLink()).toBe(true);
        expect(await readlink(linkMetaPath)).toBe(externalTarget);
        expect(await readFile(externalTarget, "utf8")).toBe("do-not-delete");
      }

      const afterMkdirVariants: ReadonlyArray<{
        readonly sessionId: string;
        readonly mode: "file" | "symlink";
      }> = [
        { sessionId: "sess-efbig-after-mkdir-file", mode: "file" },
        { sessionId: "sess-efbig-after-mkdir-link", mode: "symlink" },
      ];
      for (const variant of afterMkdirVariants) {
        const sessionDir = join(stagingDir, variant.sessionId);
        const metaPath = join(sessionDir, "desktop-session.json");
        const replacementSourcePath = join(
          workDir,
          `replacement-${variant.sessionId}.json`,
        );
        await writeFile(replacementSourcePath, replacementPayload);
        const replacementStat = await lstat(replacementSourcePath, {
          bigint: true,
        });
        const tmpLinkPath = join(workDir, `racer-link-${variant.sessionId}`);
        const writer = spawn(
          process.execPath,
          [
            "-e",
            racerScript,
            sessionDir,
            metaPath,
            variant.mode,
            replacementSourcePath,
            externalTarget,
            tmpLinkPath,
          ],
          { stdio: ["ignore", "pipe", "pipe"] },
        );
        const closed = once(writer, "close");
        await once(writer.stdout, "data");

        const attempt = runScenario(
          variant.sessionId,
          variant.mode,
          "after-mkdir",
          replacementSourcePath,
        );
        const [exitCode] = await closed;

        expect(exitCode).toBe(0);
        expect(attempt.ok).toBe(false);
        expect(attempt.errorKind).toBe("storage-error");
        expect(attempt.errorMessage).toContain("EFBIG");
        expect(attempt.status).toBe("Idle");
        expect(attempt.interceptedWrite).toBe(true);
        expect(attempt.tmpFilesDuringWrite).toBe(1);
        expect(existsSync(sessionDir)).toBe(true);
        expect(await readdir(sessionDir)).toEqual(["desktop-session.json"]);
        const metaStat = await lstat(metaPath, { bigint: true });
        if (variant.mode === "symlink") {
          expect(metaStat.isSymbolicLink()).toBe(true);
          expect(await readlink(metaPath)).toBe(externalTarget);
          expect(await readFile(externalTarget, "utf8")).toBe("do-not-delete");
        } else {
          expect(metaStat.isSymbolicLink()).toBe(false);
          expect(metaStat.isFile()).toBe(true);
          expect(metaStat.dev).toBe(replacementStat.dev);
          expect(metaStat.ino).toBe(replacementStat.ino);
          expect(await readFile(metaPath, "utf8")).toBe(replacementPayload);
        }
      }

      const normalSessionId = "sess-efbig-no-replace";
      const normalSessionDir = join(stagingDir, normalSessionId);
      const normalMetaPath = join(normalSessionDir, "desktop-session.json");
      const normalAttempt = runScenario(
        normalSessionId,
        "none",
        "during-write",
        externalTarget,
      );
      expect(normalAttempt.ok).toBe(false);
      expect(normalAttempt.errorKind).toBe("storage-error");
      expect(normalAttempt.errorMessage).toContain("EFBIG");
      expect(normalAttempt.status).toBe("Idle");
      expect(normalAttempt.interceptedWrite).toBe(true);
      expect(normalAttempt.metaExistedDuringWrite).toBe(false);
      expect(normalAttempt.tmpFilesDuringWrite).toBe(1);
      expect(existsSync(normalMetaPath)).toBe(false);
      expect(existsSync(normalSessionDir)).toBe(false);

      const supervisor = createDesktopCaptureSupervisor({
        blobStore: fixture.blobStore,
        vault: fixture.vault,
        stagingRootDir: stagingDir,
        platform: "linux",
        runner: createSyntheticTestCaptureRunner(() => 6_000),
        nowMs: () => 6_000,
      });
      const retryStart = await supervisor.startRecording({
        sessionId: normalSessionId,
        title: "Clean Retry After EFBIG Temp Rollback",
        flushIntervalMs: 100,
      });
      expect(retryStart.ok).toBe(true);
      const liveEntries = await readdir(normalSessionDir);
      expect(liveEntries).toContain("desktop-session.json");
      expect(
        liveEntries.some(
          (name) =>
            name.startsWith(".desktop-session.") && name.endsWith(".tmp"),
        ),
      ).toBe(false);
      const retrySealed = await supervisor.stopRecording();
      expect(retrySealed.ok).toBe(true);
      if (retrySealed.ok) {
        expect(retrySealed.value.recordingId).toBe(
          `capture:${normalSessionId}`,
        );
      }
    } finally {
      fixture.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("rejects dot-segment sessionIds '.' and '..' with invalid-input before touching the filesystem", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-cap-dot-id-"));
    const stagingDir = join(workDir, "uncreated-staging");
    const fixture = await createTestVaultFixture(join(workDir, "vault"));

    try {
      const innerRunner = createSyntheticTestCaptureRunner(() => 7_000);
      let startCalls = 0;
      const countingRunner: CaptureProcessRunner = {
        async start(req) {
          startCalls += 1;
          return innerRunner.start(req);
        },
        async recover(sessionDir) {
          return innerRunner.recover(sessionDir);
        },
      };

      const supervisor = createDesktopCaptureSupervisor({
        blobStore: fixture.blobStore,
        vault: fixture.vault,
        stagingRootDir: stagingDir,
        platform: "linux",
        runner: countingRunner,
        nowMs: () => 7_000,
      });

      for (const candidate of [".", "..", " . ", " .. "]) {
        const res = await supervisor.startRecording({
          sessionId: candidate,
          title: "Dot Segment Rejection",
          flushIntervalMs: 100,
        });
        expect(res.ok).toBe(false);
        if (!res.ok) {
          expect(res.error.kind).toBe("invalid-input");
        }
      }

      expect(startCalls).toBe(0);
      expect(supervisor.getState()).toEqual({ status: "Idle" });
      expect(existsSync(stagingDir)).toBe(false);

      const validDotted = await supervisor.startRecording({
        sessionId: "sess.v1",
        title: "Valid Dotted Session",
        flushIntervalMs: 100,
      });
      expect(validDotted.ok).toBe(true);
      const sealed = await supervisor.stopRecording();
      expect(sealed.ok).toBe(true);
    } finally {
      fixture.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("rejects startRecording when sessionId already belongs to a completed or recovered recording while preserving idempotent crash recovery", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-cap-reuse-vault-"));
    const stagingDir = join(workDir, "staging");
    const fixture = await createTestVaultFixture(join(workDir, "vault"));

    try {
      const innerRunner = createSyntheticTestCaptureRunner(() => 10_000);
      let startCalls = 0;
      const countingRunner: CaptureProcessRunner = {
        async start(req) {
          startCalls += 1;
          return innerRunner.start(req);
        },
        async recover(sessionDir) {
          return innerRunner.recover(sessionDir);
        },
      };

      const supervisor = createDesktopCaptureSupervisor({
        blobStore: fixture.blobStore,
        vault: fixture.vault,
        stagingRootDir: stagingDir,
        platform: "linux",
        runner: countingRunner,
        nowMs: () => 10_000,
      });

      const firstStart = await supervisor.startRecording({
        sessionId: "sess-completed-1",
        title: "Completed Meeting",
        flushIntervalMs: 2_000,
      });
      expect(firstStart.ok).toBe(true);

      const firstSealed = await supervisor.stopRecording();
      expect(firstSealed.ok).toBe(true);
      if (!firstSealed.ok) return;
      expect(startCalls).toBe(1);
      expect(existsSync(join(stagingDir, "sess-completed-1"))).toBe(false);

      const sealedState = supervisor.getState();
      expect(sealedState.status).toBe("Sealed");

      const originalRec = await fixture.vault.getRecording(
        "capture:sess-completed-1",
      );
      expect(originalRec.ok).toBe(true);
      if (!originalRec.ok) return;
      expect(originalRec.value.title).toBe("Completed Meeting");
      expect(originalRec.value.durationMs).toBe(2_000);
      expect(originalRec.value.tracks).toHaveLength(2);
      const originalTrackRefs = originalRec.value.tracks.map((track) => ({
        trackRole: track.trackRole,
        blobId: track.blobId,
      }));

      const reusedCompleted = await supervisor.startRecording({
        sessionId: "sess-completed-1",
        title: "Reused",
        flushIntervalMs: 500,
      });
      expect(reusedCompleted.ok).toBe(false);
      if (!reusedCompleted.ok) {
        expect(reusedCompleted.error.kind).toBe("storage-error");
      }
      expect(startCalls).toBe(1);
      expect(existsSync(join(stagingDir, "sess-completed-1"))).toBe(false);
      expect(supervisor.getState()).toEqual(sealedState);

      const afterCompletedReuse = await fixture.vault.getRecording(
        "capture:sess-completed-1",
      );
      expect(afterCompletedReuse.ok).toBe(true);
      if (!afterCompletedReuse.ok) return;
      expect(afterCompletedReuse.value.title).toBe("Completed Meeting");
      expect(afterCompletedReuse.value.durationMs).toBe(2_000);
      expect(
        afterCompletedReuse.value.tracks.map((track) => ({
          trackRole: track.trackRole,
          blobId: track.blobId,
        })),
      ).toEqual(originalTrackRefs);

      const crashedStart = await supervisor.startRecording({
        sessionId: "sess-recovered-1",
        title: "Recovered Meeting",
        flushIntervalMs: 1_000,
      });
      expect(crashedStart.ok).toBe(true);
      await supervisor.simulateCrashForTest();
      expect(startCalls).toBe(2);
      expect(existsSync(join(stagingDir, "sess-recovered-1"))).toBe(true);

      const recoveredRes = await supervisor.recoverInterruptedSessions();
      expect(recoveredRes.ok).toBe(true);
      if (!recoveredRes.ok) return;
      expect(recoveredRes.value.failed).toEqual([]);
      expect(recoveredRes.value.recovered).toHaveLength(1);
      expect(existsSync(join(stagingDir, "sess-recovered-1"))).toBe(false);

      const recoveredRec = await fixture.vault.getRecording(
        "capture:sess-recovered-1",
      );
      expect(recoveredRec.ok).toBe(true);
      if (!recoveredRec.ok) return;
      const recoveredDurationMs = recoveredRec.value.durationMs;
      const recoveredTrackRefs = recoveredRec.value.tracks.map((track) => ({
        trackRole: track.trackRole,
        blobId: track.blobId,
      }));

      const reusedRecovered = await supervisor.startRecording({
        sessionId: "sess-recovered-1",
        title: "Reused After Recovery",
        flushIntervalMs: 500,
      });
      expect(reusedRecovered.ok).toBe(false);
      if (!reusedRecovered.ok) {
        expect(reusedRecovered.error.kind).toBe("storage-error");
      }
      expect(startCalls).toBe(2);
      expect(existsSync(join(stagingDir, "sess-recovered-1"))).toBe(false);
      expect(supervisor.getState()).toEqual({ status: "Idle" });

      const afterRecoveredReuse = await fixture.vault.getRecording(
        "capture:sess-recovered-1",
      );
      expect(afterRecoveredReuse.ok).toBe(true);
      if (!afterRecoveredReuse.ok) return;
      expect(afterRecoveredReuse.value.title).toBe("Recovered Meeting");
      expect(afterRecoveredReuse.value.durationMs).toBe(recoveredDurationMs);
      expect(
        afterRecoveredReuse.value.tracks.map((track) => ({
          trackRole: track.trackRole,
          blobId: track.blobId,
        })),
      ).toEqual(recoveredTrackRefs);

      const partialCreate = await fixture.vault.createRecording({
        recordingId: "capture:sess-partial-vault-1",
        title: "Partially Persisted Crash",
        source: "desktop_linux",
        policy: DEFAULT_RECORDING_POLICY,
        durationMs: 1_000,
        createdAtMs: 8_000,
      });
      expect(partialCreate.ok).toBe(true);

      const partialDir = join(stagingDir, "sess-partial-vault-1");
      await mkdir(join(partialDir, "segments", "local_mic"), {
        recursive: true,
      });
      await mkdir(join(partialDir, "segments", "system_audio"), {
        recursive: true,
      });
      await writeFile(
        join(partialDir, "desktop-session.json"),
        JSON.stringify({
          sessionId: "sess-partial-vault-1",
          title: "Partially Persisted Crash",
          platform: "linux",
          startedAtMs: 8_000,
        }),
      );
      await writeFile(
        join(partialDir, "segments", "local_mic", "seg-000001.json"),
        JSON.stringify({
          trackRole: "local_mic",
          sequence: 1,
          frameCount: 50,
          peaks: [0.3, 0.5],
        }),
      );
      await writeFile(
        join(partialDir, "segments", "system_audio", "seg-000001.json"),
        JSON.stringify({
          trackRole: "system_audio",
          sequence: 1,
          frameCount: 50,
          peaks: [0.2, 0.4],
        }),
      );

      const partialRecovered = await supervisor.recoverInterruptedSessions();
      expect(partialRecovered.ok).toBe(true);
      if (!partialRecovered.ok) return;
      expect(partialRecovered.value.failed).toEqual([]);
      expect(partialRecovered.value.recovered).toHaveLength(1);
      expect(partialRecovered.value.recovered[0]?.recordingId).toBe(
        "capture:sess-partial-vault-1",
      );
      expect(existsSync(partialDir)).toBe(false);

      const partialRec = await fixture.vault.getRecording(
        "capture:sess-partial-vault-1",
      );
      expect(partialRec.ok).toBe(true);
      if (!partialRec.ok) return;
      expect(partialRec.value.title).toBe("Partially Persisted Crash");
      expect(partialRec.value.tracks).toHaveLength(2);
      for (const track of partialRec.value.tracks) {
        const blob = await fixture.blobStore.getVerifiedBlob(track.blobId);
        expect(blob.ok).toBe(true);
        if (blob.ok) {
          expect(verifyOggOpusBytes(blob.value).ok).toBe(true);
        }
      }

      const closedFixture = await createTestVaultFixture(
        join(workDir, "closed-vault"),
      );
      closedFixture.close();
      const closedStagingDir = join(workDir, "closed-staging");
      const closedSupervisor = createDesktopCaptureSupervisor({
        blobStore: closedFixture.blobStore,
        vault: closedFixture.vault,
        stagingRootDir: closedStagingDir,
        platform: "linux",
        runner: countingRunner,
        nowMs: () => 11_000,
      });

      const closedVaultStart = await closedSupervisor.startRecording({
        sessionId: "sess-vault-err",
        title: "Closed Vault",
        flushIntervalMs: 500,
      });
      expect(closedVaultStart.ok).toBe(false);
      if (!closedVaultStart.ok) {
        expect(closedVaultStart.error.kind).toBe("storage-error");
      }
      expect(startCalls).toBe(2);
      expect(existsSync(closedStagingDir)).toBe(false);
      expect(closedSupervisor.getState()).toEqual({ status: "Idle" });
    } finally {
      fixture.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("excludes Starting and stopping captures from recoverInterruptedSessions so live staging directories stay intact until sealed", async () => {
    const workDir = await mkdtemp(
      join(tmpdir(), "cominutes-cap-starting-rec-"),
    );
    const stagingDir = join(workDir, "staging");
    const fixture = await createTestVaultFixture(join(workDir, "vault"));

    let signalSegmentsFlushed: (() => void) | undefined;
    const segmentsFlushed = new Promise<void>((resolve) => {
      signalSegmentsFlushed = resolve;
    });
    let releaseStart: (() => void) | undefined;
    const allowStartToComplete = new Promise<void>((resolve) => {
      releaseStart = resolve;
    });
    let signalStopInFlight: (() => void) | undefined;
    const stopInFlight = new Promise<void>((resolve) => {
      signalStopInFlight = resolve;
    });
    let releaseStop: (() => void) | undefined;
    const allowStopToComplete = new Promise<void>((resolve) => {
      releaseStop = resolve;
    });

    let activeInnerHandle:
      { readonly killAbruptly: () => Promise<void> } | undefined;

    try {
      const innerRunner = createSyntheticTestCaptureRunner(() => 10_000);
      const deferredRunner: CaptureProcessRunner = {
        async start(req) {
          const handleRes = await innerRunner.start(req);
          if (handleRes.ok) {
            activeInnerHandle = handleRes.value;
          }
          signalSegmentsFlushed?.();
          await allowStartToComplete;
          if (!handleRes.ok) return handleRes;
          const innerHandle = handleRes.value;
          return ok({
            async stopAndSeal() {
              signalStopInFlight?.();
              await allowStopToComplete;
              return innerHandle.stopAndSeal();
            },
            async killAbruptly() {
              return innerHandle.killAbruptly();
            },
          });
        },
        async recover(sessionDir) {
          return innerRunner.recover(sessionDir);
        },
      };

      const supervisor = createDesktopCaptureSupervisor({
        blobStore: fixture.blobStore,
        vault: fixture.vault,
        stagingRootDir: stagingDir,
        platform: "linux",
        runner: deferredRunner,
        nowMs: () => 10_000,
      });

      const sessionId = "sess-starting-race";
      const sessionDir = join(stagingDir, sessionId);
      const startPromise = supervisor.startRecording({
        sessionId,
        title: "Live Starting Capture",
        flushIntervalMs: 1_000,
      });

      await segmentsFlushed;
      expect(supervisor.getState()).toEqual({
        status: "Starting",
        sessionId,
      });
      expect(
        existsSync(
          join(sessionDir, "segments", "local_mic", "seg-000001.json"),
        ),
      ).toBe(true);

      const recoveryDuringStart = await supervisor.recoverInterruptedSessions();
      expect(recoveryDuringStart).toEqual({
        ok: true,
        value: { recovered: [], failed: [] },
      });
      expect(existsSync(sessionDir)).toBe(true);
      expect(
        existsSync(
          join(sessionDir, "segments", "local_mic", "seg-000001.json"),
        ),
      ).toBe(true);

      releaseStart?.();
      const startRes = await startPromise;
      expect(startRes.ok).toBe(true);
      expect(supervisor.getState().status).toBe("Recording");

      const stopPromise = supervisor.stopRecording();
      await stopInFlight;

      const recoveryDuringStop = await supervisor.recoverInterruptedSessions();
      expect(recoveryDuringStop).toEqual({
        ok: true,
        value: { recovered: [], failed: [] },
      });
      expect(existsSync(sessionDir)).toBe(true);

      releaseStop?.();
      const sealedRes = await stopPromise;
      expect(sealedRes.ok).toBe(true);
      if (!sealedRes.ok) return;
      expect(sealedRes.value.sessionId).toBe(sessionId);
      expect(sealedRes.value.recordingId).toBe(`capture:${sessionId}`);
      expect(sealedRes.value.recovered).toBe(false);
      expect(sealedRes.value.tracks.map((track) => track.trackRole)).toEqual([
        "local_mic",
        "system_audio",
      ]);
      expect(supervisor.getState().status).toBe("Sealed");
      expect(existsSync(sessionDir)).toBe(false);

      const stored = await fixture.vault.getRecording(`capture:${sessionId}`);
      expect(stored.ok).toBe(true);
      if (!stored.ok) return;
      expect(stored.value.title).toBe("Live Starting Capture");
      expect(stored.value.tracks).toHaveLength(2);
      for (const track of stored.value.tracks) {
        const blob = await fixture.blobStore.getVerifiedBlob(track.blobId);
        expect(blob.ok).toBe(true);
        if (blob.ok) {
          expect(verifyOggOpusBytes(blob.value).ok).toBe(true);
        }
      }
    } finally {
      releaseStart?.();
      releaseStop?.();
      await activeInnerHandle?.killAbruptly();
      fixture.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("rejects startRecording during active recovery of the same sessionId and still recovers Failed captures", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-cap-rec-mutex-"));
    const stagingDir = join(workDir, "staging");
    const fixture = await createTestVaultFixture(join(workDir, "vault"));

    let signalRecoverStarted: (() => void) | undefined;
    const recoverStarted = new Promise<void>((resolve) => {
      signalRecoverStarted = resolve;
    });
    let releaseRecover: (() => void) | undefined;
    const allowRecoverToComplete = new Promise<void>((resolve) => {
      releaseRecover = resolve;
    });
    let gateNextRecover = true;
    let startCalls = 0;
    let recoverCalls = 0;
    let emitToSupervisor: ((event: CaptureTelemetryEvent) => void) | undefined;
    let emitTerminalDuringStart = false;
    const handlesToCleanup: Array<{
      readonly killAbruptly: () => Promise<void>;
    }> = [];

    try {
      const innerRunner = createSyntheticTestCaptureRunner(() => 12_000);
      const controlledRunner: CaptureProcessRunner = {
        async start(req) {
          startCalls += 1;
          emitToSupervisor = req.onEvent;
          const handleRes = await innerRunner.start(req);
          if (handleRes.ok) {
            handlesToCleanup.push(handleRes.value);
          }
          if (emitTerminalDuringStart) {
            req.onEvent({
              type: "error",
              code: "io_error",
              message: "Disk full during helper startup",
              recoverable: false,
              timestampMs: 12_500,
            });
          }
          return handleRes;
        },
        async recover(sessionDir) {
          recoverCalls += 1;
          if (gateNextRecover) {
            gateNextRecover = false;
            signalRecoverStarted?.();
            await allowRecoverToComplete;
          }
          return innerRunner.recover(sessionDir);
        },
      };

      const stagedSessionId = "sess-recovering-race";
      const stagedDir = join(stagingDir, stagedSessionId);
      await mkdir(join(stagedDir, "segments", "local_mic"), {
        recursive: true,
      });
      await mkdir(join(stagedDir, "segments", "system_audio"), {
        recursive: true,
      });
      await writeFile(
        join(stagedDir, "desktop-session.json"),
        JSON.stringify({
          sessionId: stagedSessionId,
          title: "Crashed Before Restart",
          platform: "linux",
          startedAtMs: 9_000,
        }),
      );
      await writeFile(
        join(stagedDir, "segments", "local_mic", "seg-000001.json"),
        JSON.stringify({
          trackRole: "local_mic",
          sequence: 1,
          frameCount: 50,
          peaks: [0.3, 0.5],
        }),
      );
      await writeFile(
        join(stagedDir, "segments", "system_audio", "seg-000001.json"),
        JSON.stringify({
          trackRole: "system_audio",
          sequence: 1,
          frameCount: 50,
          peaks: [0.2, 0.4],
        }),
      );

      const supervisor = createDesktopCaptureSupervisor({
        blobStore: fixture.blobStore,
        vault: fixture.vault,
        stagingRootDir: stagingDir,
        platform: "linux",
        runner: controlledRunner,
        nowMs: () => 12_000,
      });

      const recoverPromise = supervisor.recoverInterruptedSessions();
      await recoverStarted;

      const overlappingStartPromise = supervisor.startRecording({
        sessionId: stagedSessionId,
        title: "Concurrent Start During Recovery",
        flushIntervalMs: 500,
      });
      expect(supervisor.getState()).toEqual({ status: "Idle" });
      const overlappingStart = await overlappingStartPromise;
      expect(overlappingStart.ok).toBe(false);
      if (!overlappingStart.ok) {
        expect(overlappingStart.error.kind).toBe("storage-error");
      }
      expect(startCalls).toBe(0);
      expect(supervisor.getState()).toEqual({ status: "Idle" });

      const overlappingRecover = await supervisor.recoverInterruptedSessions();
      expect(overlappingRecover).toEqual({
        ok: true,
        value: { recovered: [], failed: [] },
      });
      expect(recoverCalls).toBe(1);

      releaseRecover?.();
      const recoverRes = await recoverPromise;
      expect(recoverRes.ok).toBe(true);
      if (!recoverRes.ok) return;
      expect(recoverRes.value.failed).toEqual([]);
      expect(recoverRes.value.recovered).toHaveLength(1);
      expect(recoverRes.value.recovered[0]?.recordingId).toBe(
        `capture:${stagedSessionId}`,
      );
      expect(existsSync(stagedDir)).toBe(false);

      const recoveredRec = await fixture.vault.getRecording(
        `capture:${stagedSessionId}`,
      );
      expect(recoveredRec.ok).toBe(true);
      if (!recoveredRec.ok) return;
      expect(recoveredRec.value.title).toBe("Crashed Before Restart");
      expect(recoveredRec.value.tracks).toHaveLength(2);

      const failedStart = await supervisor.startRecording({
        sessionId: "sess-failed-recoverable",
        title: "Failed Mid-Recording",
        flushIntervalMs: 1_000,
      });
      expect(failedStart.ok).toBe(true);

      emitToSupervisor?.({
        type: "error",
        code: "io_error",
        message: "Disk full during recording",
        recoverable: false,
        timestampMs: 12_100,
      });
      expect(supervisor.getState().status).toBe("Failed");

      const recoverAfterFail = await supervisor.recoverInterruptedSessions();
      expect(recoverAfterFail.ok).toBe(true);
      if (!recoverAfterFail.ok) return;
      expect(recoverAfterFail.value.failed).toEqual([]);
      expect(recoverAfterFail.value.recovered).toHaveLength(1);
      expect(recoverAfterFail.value.recovered[0]?.recordingId).toBe(
        "capture:sess-failed-recoverable",
      );
      expect(existsSync(join(stagingDir, "sess-failed-recoverable"))).toBe(
        false,
      );

      const recoveredFailedRec = await fixture.vault.getRecording(
        "capture:sess-failed-recoverable",
      );
      expect(recoveredFailedRec.ok).toBe(true);
      if (!recoveredFailedRec.ok) return;
      expect(recoveredFailedRec.value.title).toBe("Failed Mid-Recording");
      expect(recoveredFailedRec.value.tracks).toHaveLength(2);

      emitTerminalDuringStart = true;
      const failedDuringStart = await supervisor.startRecording({
        sessionId: "sess-failed-starting",
        title: "Failed During Startup",
        flushIntervalMs: 1_000,
      });
      emitTerminalDuringStart = false;
      expect(failedDuringStart.ok).toBe(false);
      expect(supervisor.getState().status).toBe("Failed");

      const recoverAfterStartFail =
        await supervisor.recoverInterruptedSessions();
      expect(recoverAfterStartFail.ok).toBe(true);
      if (!recoverAfterStartFail.ok) return;
      expect(recoverAfterStartFail.value.failed).toEqual([]);
      expect(recoverAfterStartFail.value.recovered).toHaveLength(1);
      expect(recoverAfterStartFail.value.recovered[0]?.recordingId).toBe(
        "capture:sess-failed-starting",
      );
      expect(existsSync(join(stagingDir, "sess-failed-starting"))).toBe(false);
    } finally {
      releaseRecover?.();
      for (const handle of handlesToCleanup) {
        await handle.killAbruptly();
      }
      fixture.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("ignores symlink entries in stagingRootDir during recoverInterruptedSessions so live captures seal cleanly", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-cap-symlink-rec-"));
    const stagingDir = join(workDir, "staging");
    const fixture = await createTestVaultFixture(join(workDir, "vault"));

    let flushedCount = 0;
    let resolveEnoughFlushes: (() => void) | undefined;
    const enoughFlushes = new Promise<void>((resolve) => {
      resolveEnoughFlushes = resolve;
    });

    const supervisor = createDesktopCaptureSupervisor({
      blobStore: fixture.blobStore,
      vault: fixture.vault,
      stagingRootDir: stagingDir,
      platform: "linux",
      runner: createSyntheticTestCaptureRunner(() => 15_000),
      nowMs: () => 15_000,
      onTelemetry(event) {
        if (event.type === "chunk_flushed") {
          flushedCount += 1;
          if (flushedCount >= 6) {
            resolveEnoughFlushes?.();
          }
        }
      },
    });

    try {
      await mkdir(stagingDir, { recursive: true });
      const aliasPath = join(stagingDir, "link");
      await symlink("active", aliasPath);

      const started = await supervisor.startRecording({
        sessionId: "active",
        title: "Live Capture Behind Symlink",
        flushIntervalMs: 100,
      });
      expect(started.ok).toBe(true);
      expect(supervisor.getState().status).toBe("Recording");

      const recovery = await supervisor.recoverInterruptedSessions();
      expect(recovery).toEqual({
        ok: true,
        value: { recovered: [], failed: [] },
      });
      expect(supervisor.getState().status).toBe("Recording");
      expect((await lstat(aliasPath)).isSymbolicLink()).toBe(true);

      const notYetInVault = await fixture.vault.getRecording("capture:active");
      expect(notYetInVault.ok).toBe(false);

      await Promise.race([
        enoughFlushes,
        new Promise<void>((_, reject) => {
          setTimeout(
            () => reject(new Error("Timed out waiting for active flush ticks")),
            5_000,
          );
        }),
      ]);

      const sealed = await supervisor.stopRecording();
      expect(sealed.ok).toBe(true);
      if (!sealed.ok) return;
      expect(sealed.value.recordingId).toBe("capture:active");
      expect(sealed.value.durationMs).toBeGreaterThanOrEqual(300);
      expect(sealed.value.tracks).toHaveLength(2);
      expect(supervisor.getState().status).toBe("Sealed");

      const stored = await fixture.vault.getRecording("capture:active");
      expect(stored.ok).toBe(true);
      if (!stored.ok) return;
      expect(stored.value.durationMs).toBe(sealed.value.durationMs);
      expect(stored.value.tracks).toHaveLength(2);
    } finally {
      if (supervisor.getState().status === "Recording") {
        await supervisor.simulateCrashForTest();
      }
      fixture.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("rejects startRecording while a failed stopRecording is still unwinding so a subsequent session starts and seals cleanly", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-cap-stop-race-"));
    const stagingDir = join(workDir, "staging");
    const fixture = await createTestVaultFixture(join(workDir, "vault"));

    let signalStopEntered: (() => void) | undefined;
    const stopEntered = new Promise<void>((resolve) => {
      signalStopEntered = resolve;
    });
    let releaseStop: (() => void) | undefined;
    const allowStopFinish = new Promise<void>((resolve) => {
      releaseStop = resolve;
    });

    const innerRunner = createSyntheticTestCaptureRunner(() => 16_000);
    const startedSessions: string[] = [];
    const runner: CaptureProcessRunner = {
      async start(req) {
        startedSessions.push(req.sessionId);
        const started = await innerRunner.start(req);
        if (!started.ok || req.sessionId !== "a") {
          return started;
        }
        const innerHandle = started.value;
        return ok({
          async stopAndSeal() {
            await innerHandle.killAbruptly();
            req.onEvent({
              type: "error",
              code: "io_error",
              message: "simulated full disk during stop",
              recoverable: false,
              timestampMs: 16_500,
            });
            signalStopEntered?.();
            await allowStopFinish;
            return err({
              kind: "helper-error",
              code: "io_error",
              message: "simulated full disk during stop",
            });
          },
          async killAbruptly() {
            return innerHandle.killAbruptly();
          },
        });
      },
      async recover(sessionDir) {
        return innerRunner.recover(sessionDir);
      },
    };

    const supervisor = createDesktopCaptureSupervisor({
      blobStore: fixture.blobStore,
      vault: fixture.vault,
      stagingRootDir: stagingDir,
      platform: "linux",
      runner,
      nowMs: () => 16_000,
    });

    try {
      const startA = await supervisor.startRecording({
        sessionId: "a",
        title: "Session A",
        flushIntervalMs: 500,
      });
      expect(startA.ok).toBe(true);

      const stoppingA = supervisor.stopRecording();
      await stopEntered;

      const duringStopState = supervisor.getState();
      expect(duringStopState.status).toBe("Failed");
      if (duringStopState.status === "Failed") {
        expect(duringStopState.sessionId).toBe("a");
      }

      const startBWhileStopping = await supervisor.startRecording({
        sessionId: "b",
        title: "Session B",
        flushIntervalMs: 500,
      });
      expect(startBWhileStopping).toEqual(
        err({ kind: "already-recording", sessionId: "a" }),
      );
      expect(startedSessions).toEqual(["a"]);
      expect(supervisor.getState()).toEqual(duringStopState);

      releaseStop?.();
      const stopARes = await stoppingA;
      expect(stopARes.ok).toBe(false);
      if (!stopARes.ok) {
        expect(stopARes.error.kind).toBe("helper-error");
      }

      const startBAfterStop = await supervisor.startRecording({
        sessionId: "b",
        title: "Session B",
        flushIntervalMs: 500,
      });
      expect(startBAfterStop.ok).toBe(true);
      const stateB = supervisor.getState();
      expect(stateB.status).toBe("Recording");
      if (stateB.status === "Recording") {
        expect(stateB.sessionId).toBe("b");
      }

      const stopBRes = await supervisor.stopRecording();
      expect(stopBRes.ok).toBe(true);
      if (!stopBRes.ok) return;
      expect(stopBRes.value.recordingId).toBe("capture:b");
      expect(stopBRes.value.tracks).toHaveLength(2);
      const sealedStateB = supervisor.getState();
      expect(sealedStateB.status).toBe("Sealed");
      if (sealedStateB.status === "Sealed") {
        expect(sealedStateB.sessionId).toBe("b");
      }

      const storedB = await fixture.vault.getRecording("capture:b");
      expect(storedB.ok).toBe(true);
      if (storedB.ok) {
        expect(storedB.value.tracks).toHaveLength(2);
      }
    } finally {
      releaseStop?.();
      if (supervisor.getState().status === "Recording") {
        await supervisor.simulateCrashForTest();
      }
      fixture.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("skips already-removed sessions cleanly during overlapping recoverInterruptedSessions scans without duplicate runner calls or spurious failures", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-cap-overlap-rec-"));
    const stagingDir = join(workDir, "staging");
    const fixture = await createTestVaultFixture(join(workDir, "vault"));

    let signalScan1Paused: (() => void) | undefined;
    const scan1Paused = new Promise<void>((resolve) => {
      signalScan1Paused = resolve;
    });
    let releaseScan1: (() => void) | undefined;
    const allowScan1Resume = new Promise<void>((resolve) => {
      releaseScan1 = resolve;
    });

    const innerRunner = createSyntheticTestCaptureRunner(() => 17_000);
    const recoverCalls: string[] = [];
    const runner: CaptureProcessRunner = {
      async start(req) {
        return innerRunner.start(req);
      },
      async recover(sessionDir) {
        const id = basename(sessionDir);
        recoverCalls.push(id);
        if (id === "a") {
          signalScan1Paused?.();
          await allowScan1Resume;
        }
        return innerRunner.recover(sessionDir);
      },
    };

    const supervisor = createDesktopCaptureSupervisor({
      blobStore: fixture.blobStore,
      vault: fixture.vault,
      stagingRootDir: stagingDir,
      platform: "linux",
      runner,
      nowMs: () => 17_000,
    });

    try {
      for (const sessionId of ["a", "b"]) {
        const started = await supervisor.startRecording({
          sessionId,
          title: `Interrupted Session ${sessionId}`,
          flushIntervalMs: 500,
        });
        expect(started.ok).toBe(true);
        await supervisor.simulateCrashForTest();
      }

      const scan1Promise = supervisor.recoverInterruptedSessions();
      await scan1Paused;

      const scan2Res = await supervisor.recoverInterruptedSessions();
      expect(scan2Res.ok).toBe(true);
      if (!scan2Res.ok) return;
      expect(scan2Res.value.recovered.map((r) => r.sessionId)).toEqual(["b"]);
      expect(scan2Res.value.failed).toEqual([]);

      releaseScan1?.();
      const scan1Res = await scan1Promise;
      expect(scan1Res.ok).toBe(true);
      if (!scan1Res.ok) return;
      expect(scan1Res.value.recovered.map((r) => r.sessionId)).toEqual(["a"]);
      expect(scan1Res.value.failed).toEqual([]);
      expect(recoverCalls).toEqual(["a", "b"]);

      for (const sessionId of ["a", "b"]) {
        const stored = await fixture.vault.getRecording(`capture:${sessionId}`);
        expect(stored.ok).toBe(true);
        if (stored.ok) {
          expect(stored.value.tracks).toHaveLength(2);
        }
      }
    } finally {
      releaseScan1?.();
      fixture.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("protects active and recovering sessions across multiple supervisors sharing a staging root or symlink alias", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-cap-multi-sup-"));
    const stagingDir = join(workDir, "staging");
    const aliasedStagingDir = join(workDir, "staging-alias");
    const fixture = await createTestVaultFixture(join(workDir, "vault"));

    await symlink(stagingDir, aliasedStagingDir);

    let flushedCount = 0;
    let resolveEnoughFlushes: (() => void) | undefined;
    const enoughFlushes = new Promise<void>((resolve) => {
      resolveEnoughFlushes = resolve;
    });

    let signalRecoveryPaused: (() => void) | undefined;
    const recoveryPaused = new Promise<void>((resolve) => {
      signalRecoveryPaused = resolve;
    });
    let releaseRecovery: (() => void) | undefined;
    const allowRecoveryFinish = new Promise<void>((resolve) => {
      releaseRecovery = resolve;
    });

    const baseRunner = createSyntheticTestCaptureRunner(() => 18_000);
    const recoverCalls: string[] = [];
    const coordinatedRunner: CaptureProcessRunner = {
      async start(req) {
        return baseRunner.start(req);
      },
      async recover(sessionDir) {
        const id = basename(sessionDir);
        recoverCalls.push(id);
        if (id === "sess-crashed-shared") {
          signalRecoveryPaused?.();
          await allowRecoveryFinish;
        }
        return baseRunner.recover(sessionDir);
      },
    };

    const supervisorA = createDesktopCaptureSupervisor({
      blobStore: fixture.blobStore,
      vault: fixture.vault,
      stagingRootDir: stagingDir,
      platform: "linux",
      runner: coordinatedRunner,
      nowMs: () => 18_000,
      onTelemetry(event) {
        if (event.type === "chunk_flushed") {
          flushedCount += 1;
          if (flushedCount >= 4) {
            resolveEnoughFlushes?.();
          }
        }
      },
    });
    const supervisorB = createDesktopCaptureSupervisor({
      blobStore: fixture.blobStore,
      vault: fixture.vault,
      stagingRootDir: stagingDir,
      platform: "linux",
      runner: coordinatedRunner,
      nowMs: () => 18_000,
    });
    const supervisorAlias = createDesktopCaptureSupervisor({
      blobStore: fixture.blobStore,
      vault: fixture.vault,
      stagingRootDir: aliasedStagingDir,
      platform: "linux",
      runner: coordinatedRunner,
      nowMs: () => 18_000,
    });

    try {
      const started = await supervisorA.startRecording({
        sessionId: "sess-live",
        title: "Active Capture Owned By Supervisor A",
        flushIntervalMs: 100,
      });
      expect(started.ok).toBe(true);
      expect(supervisorA.getState().status).toBe("Recording");

      await Promise.race([
        enoughFlushes,
        new Promise<void>((_, reject) => {
          setTimeout(
            () => reject(new Error("Timed out waiting for active flush ticks")),
            5_000,
          );
        }),
      ]);

      const metaRaw = await readFile(
        join(stagingDir, "sess-live", "desktop-session.json"),
        "utf8",
      );
      expect(JSON.parse(metaRaw)).toMatchObject({
        sessionId: "sess-live",
        ownerPid: process.pid,
      });

      const recoveryFromSameRoot =
        await supervisorB.recoverInterruptedSessions();
      expect(recoveryFromSameRoot).toEqual({
        ok: true,
        value: { recovered: [], failed: [] },
      });

      const recoveryFromAlias =
        await supervisorAlias.recoverInterruptedSessions();
      expect(recoveryFromAlias).toEqual({
        ok: true,
        value: { recovered: [], failed: [] },
      });
      expect(existsSync(join(stagingDir, "sess-live"))).toBe(true);

      const collidingStart = await supervisorAlias.startRecording({
        sessionId: "sess-live",
        title: "Duplicate Session On Alias",
        flushIntervalMs: 100,
      });
      expect(collidingStart.ok).toBe(false);
      if (!collidingStart.ok) {
        expect(collidingStart.error.kind).toBe("storage-error");
      }
      expect(supervisorAlias.getState()).toEqual({ status: "Idle" });

      const sealed = await supervisorA.stopRecording();
      expect(sealed.ok).toBe(true);
      if (!sealed.ok) return;
      expect(sealed.value.recordingId).toBe("capture:sess-live");
      expect(sealed.value.tracks).toHaveLength(2);
      expect(supervisorA.getState().status).toBe("Sealed");

      const storedLive = await fixture.vault.getRecording("capture:sess-live");
      expect(storedLive.ok).toBe(true);
      if (storedLive.ok) {
        expect(storedLive.value.tracks).toHaveLength(2);
      }

      const crashedStart = await supervisorA.startRecording({
        sessionId: "sess-crashed-shared",
        title: "Crashed Capture Recovered Across Supervisors",
        flushIntervalMs: 100,
      });
      expect(crashedStart.ok).toBe(true);
      await supervisorA.simulateCrashForTest();

      const recoveryByB = supervisorB.recoverInterruptedSessions();
      await recoveryPaused;

      const concurrentAliasRecover =
        await supervisorAlias.recoverInterruptedSessions();
      expect(concurrentAliasRecover).toEqual({
        ok: true,
        value: { recovered: [], failed: [] },
      });

      const concurrentAliasStart = await supervisorAlias.startRecording({
        sessionId: "sess-crashed-shared",
        title: "Start During Other Supervisor Recovery",
        flushIntervalMs: 100,
      });
      expect(concurrentAliasStart.ok).toBe(false);
      if (!concurrentAliasStart.ok) {
        expect(concurrentAliasStart.error.kind).toBe("storage-error");
      }

      releaseRecovery?.();
      const bSummary = await recoveryByB;
      expect(bSummary.ok).toBe(true);
      if (!bSummary.ok) return;
      expect(bSummary.value.failed).toEqual([]);
      expect(bSummary.value.recovered.map((r) => r.sessionId)).toEqual([
        "sess-crashed-shared",
      ]);
      expect(recoverCalls).toEqual(["sess-crashed-shared"]);
      expect(existsSync(join(stagingDir, "sess-crashed-shared"))).toBe(false);
    } finally {
      releaseRecovery?.();
      if (supervisorA.getState().status === "Recording") {
        await supervisorA.simulateCrashForTest();
      }
      fixture.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("normalizes dot-dot stagingRootDir segments before canonical lock-key derivation so recovery skips Starting and Recording captures", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-cap-norm-root-"));
    const directStagingDir = join(workDir, "staging");
    const nestedChildDir = join(workDir, "nested", "child");
    const aliasPath = join(workDir, "alias");
    const aliasedDotDotStagingDir = `${workDir}${sep}alias${sep}..${sep}staging`;
    const fixture = await createTestVaultFixture(join(workDir, "vault"));

    await mkdir(nestedChildDir, { recursive: true });
    await mkdir(directStagingDir, { recursive: true });
    await symlink(nestedChildDir, aliasPath);

    let markStartPaused: (() => void) | undefined;
    const startPaused = new Promise<void>((resolveGate) => {
      markStartPaused = resolveGate;
    });
    let releaseStart: (() => void) | undefined;
    const allowStart = new Promise<void>((resolveGate) => {
      releaseStart = resolveGate;
    });

    let maxFlushedSequence = 0;
    let resolveEnoughFlushes: (() => void) | undefined;
    const enoughFlushes = new Promise<void>((resolveGate) => {
      resolveEnoughFlushes = resolveGate;
    });

    const baseRunner = createSyntheticTestCaptureRunner(() => 21_000);
    const recoverCalls: string[] = [];
    const coordinatedRunner: CaptureProcessRunner = {
      async start(req) {
        markStartPaused?.();
        await allowStart;
        return baseRunner.start(req);
      },
      async recover(sessionDir) {
        recoverCalls.push(basename(sessionDir));
        return baseRunner.recover(sessionDir);
      },
    };

    const supervisorA = createDesktopCaptureSupervisor({
      blobStore: fixture.blobStore,
      vault: fixture.vault,
      stagingRootDir: aliasedDotDotStagingDir,
      platform: "linux",
      runner: coordinatedRunner,
      nowMs: () => 21_000,
      onTelemetry(event) {
        if (event.type === "chunk_flushed") {
          if (event.sequence > maxFlushedSequence) {
            maxFlushedSequence = event.sequence;
          }
          if (maxFlushedSequence >= 3) {
            resolveEnoughFlushes?.();
          }
        }
      },
    });
    const supervisorB = createDesktopCaptureSupervisor({
      blobStore: fixture.blobStore,
      vault: fixture.vault,
      stagingRootDir: directStagingDir,
      platform: "linux",
      runner: coordinatedRunner,
      nowMs: () => 21_000,
    });

    let startPromise: ReturnType<typeof supervisorA.startRecording> | undefined;
    try {
      startPromise = supervisorA.startRecording({
        sessionId: "sess-norm-live",
        title: "Dot-Dot Staging Root Live Capture",
        flushIntervalMs: 100,
      });

      await startPaused;
      expect(supervisorA.getState()).toEqual({
        status: "Starting",
        sessionId: "sess-norm-live",
      });
      expect(
        existsSync(
          join(directStagingDir, "sess-norm-live", "desktop-session.json"),
        ),
      ).toBe(true);

      const recoveryDuringStarting =
        await supervisorB.recoverInterruptedSessions();
      expect(recoveryDuringStarting).toEqual({
        ok: true,
        value: { recovered: [], failed: [] },
      });
      expect(recoverCalls).toEqual([]);
      expect(existsSync(join(directStagingDir, "sess-norm-live"))).toBe(true);

      releaseStart?.();
      const started = await startPromise;
      expect(started.ok).toBe(true);
      expect(supervisorA.getState().status).toBe("Recording");

      await Promise.race([
        enoughFlushes,
        new Promise<void>((_, reject) => {
          setTimeout(
            () => reject(new Error("Timed out waiting for flush ticks")),
            5_000,
          );
        }),
      ]);

      const recoveryDuringRecording =
        await supervisorB.recoverInterruptedSessions();
      expect(recoveryDuringRecording).toEqual({
        ok: true,
        value: { recovered: [], failed: [] },
      });
      expect(recoverCalls).toEqual([]);
      expect(existsSync(join(directStagingDir, "sess-norm-live"))).toBe(true);

      const sealed = await supervisorA.stopRecording();
      expect(sealed.ok).toBe(true);
      if (!sealed.ok) return;
      expect(sealed.value.recordingId).toBe("capture:sess-norm-live");
      expect(sealed.value.tracks).toHaveLength(2);
      expect(sealed.value.durationMs).toBeGreaterThanOrEqual(
        maxFlushedSequence * 100,
      );
      expect(supervisorA.getState().status).toBe("Sealed");
      expect(recoverCalls).toEqual([]);
      expect(existsSync(join(workDir, "nested", "staging"))).toBe(false);

      const stored = await fixture.vault.getRecording("capture:sess-norm-live");
      expect(stored.ok).toBe(true);
      if (stored.ok) {
        expect(stored.value.tracks).toHaveLength(2);
        expect(stored.value.durationMs).toBe(sealed.value.durationMs);
      }
    } finally {
      releaseStart?.();
      if (startPromise !== undefined) {
        await startPromise.catch(() => undefined);
      }
      if (supervisorA.getState().status === "Recording") {
        await supervisorA.simulateCrashForTest();
      }
      fixture.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("skips staged sessions owned by a live external process PID and recovers them once the owner exits", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-cap-owner-pid-"));
    const stagingDir = join(workDir, "staging");
    const fixture = await createTestVaultFixture(join(workDir, "vault"));
    const child = Bun.spawn(["sleep", "30"], {
      stdout: "ignore",
      stderr: "ignore",
    });

    const baseRunner = createSyntheticTestCaptureRunner(() => 19_000);
    const recoverCalls: string[] = [];
    const trackingRunner: CaptureProcessRunner = {
      async start(req) {
        return baseRunner.start(req);
      },
      async recover(sessionDir) {
        recoverCalls.push(basename(sessionDir));
        return baseRunner.recover(sessionDir);
      },
    };

    const producer = createDesktopCaptureSupervisor({
      blobStore: fixture.blobStore,
      vault: fixture.vault,
      stagingRootDir: stagingDir,
      platform: "linux",
      runner: baseRunner,
      nowMs: () => 19_000,
    });
    const observer = createDesktopCaptureSupervisor({
      blobStore: fixture.blobStore,
      vault: fixture.vault,
      stagingRootDir: stagingDir,
      platform: "linux",
      runner: trackingRunner,
      nowMs: () => 19_000,
    });

    const fakeExternalPid = process.pid + 100_000;
    const aliveFakePids = new Set<number>([fakeExternalPid]);
    const injectedObserver = createDesktopCaptureSupervisor({
      blobStore: fixture.blobStore,
      vault: fixture.vault,
      stagingRootDir: stagingDir,
      platform: "linux",
      runner: trackingRunner,
      nowMs: () => 19_000,
      isProcessAlive: (pid) => aliveFakePids.has(pid),
    });
    const noRunnerObserver = createDesktopCaptureSupervisor({
      blobStore: fixture.blobStore,
      vault: fixture.vault,
      stagingRootDir: stagingDir,
      platform: "linux",
      nowMs: () => 19_000,
      isProcessAlive: (pid) => aliveFakePids.has(pid),
    });

    try {
      const started = await producer.startRecording({
        sessionId: "sess-ext-owner",
        title: "Owned By External Process",
        flushIntervalMs: 100,
      });
      expect(started.ok).toBe(true);
      await producer.simulateCrashForTest();

      const sessionDir = join(stagingDir, "sess-ext-owner");
      const metaPath = join(sessionDir, "desktop-session.json");
      await writeFile(
        metaPath,
        JSON.stringify({
          sessionId: "sess-ext-owner",
          title: "Owned By External Process",
          platform: "linux",
          startedAtMs: 19_000,
          ownerPid: child.pid,
        }),
      );

      const whileAlive = await observer.recoverInterruptedSessions();
      expect(whileAlive).toEqual({
        ok: true,
        value: { recovered: [], failed: [] },
      });
      expect(recoverCalls).toEqual([]);
      expect(existsSync(sessionDir)).toBe(true);

      child.kill("SIGKILL");
      await child.exited;

      const afterExit = await observer.recoverInterruptedSessions();
      expect(afterExit.ok).toBe(true);
      if (!afterExit.ok) return;
      expect(afterExit.value.failed).toEqual([]);
      expect(afterExit.value.recovered).toHaveLength(1);
      expect(afterExit.value.recovered[0]?.recordingId).toBe(
        "capture:sess-ext-owner",
      );
      expect(recoverCalls).toEqual(["sess-ext-owner"]);
      expect(existsSync(sessionDir)).toBe(false);

      const startedFake = await producer.startRecording({
        sessionId: "sess-fake-pid",
        title: "Owned By Injected PID",
        flushIntervalMs: 100,
      });
      expect(startedFake.ok).toBe(true);
      await producer.simulateCrashForTest();

      const fakeSessionDir = join(stagingDir, "sess-fake-pid");
      await writeFile(
        join(fakeSessionDir, "desktop-session.json"),
        JSON.stringify({
          sessionId: "sess-fake-pid",
          title: "Owned By Injected PID",
          platform: "linux",
          startedAtMs: 19_100,
          ownerPid: fakeExternalPid,
        }),
      );

      expect(await injectedObserver.recoverInterruptedSessions()).toEqual({
        ok: true,
        value: { recovered: [], failed: [] },
      });
      expect(await noRunnerObserver.recoverInterruptedSessions()).toEqual({
        ok: true,
        value: { recovered: [], failed: [] },
      });
      expect(existsSync(fakeSessionDir)).toBe(true);

      aliveFakePids.delete(fakeExternalPid);

      const afterFakeExit = await injectedObserver.recoverInterruptedSessions();
      expect(afterFakeExit.ok).toBe(true);
      if (!afterFakeExit.ok) return;
      expect(afterFakeExit.value.failed).toEqual([]);
      expect(afterFakeExit.value.recovered.map((r) => r.recordingId)).toEqual([
        "capture:sess-fake-pid",
      ]);
      expect(existsSync(fakeSessionDir)).toBe(false);

      const startedSymlinkMeta = await producer.startRecording({
        sessionId: "sess-symlink-meta",
        title: "Original Title",
        flushIntervalMs: 100,
      });
      expect(startedSymlinkMeta.ok).toBe(true);
      await producer.simulateCrashForTest();

      aliveFakePids.add(fakeExternalPid);
      const externalSpoofMeta = join(workDir, "spoof-meta.json");
      await writeFile(
        externalSpoofMeta,
        JSON.stringify({
          sessionId: "sess-symlink-meta",
          title: "Spoofed Live Owner",
          platform: "linux",
          startedAtMs: 19_200,
          ownerPid: fakeExternalPid,
        }),
      );
      const symlinkSessionDir = join(stagingDir, "sess-symlink-meta");
      const symlinkMetaPath = join(symlinkSessionDir, "desktop-session.json");
      await rm(symlinkMetaPath);
      await symlink(externalSpoofMeta, symlinkMetaPath);

      const afterSymlinkMeta =
        await injectedObserver.recoverInterruptedSessions();
      expect(afterSymlinkMeta.ok).toBe(true);
      if (!afterSymlinkMeta.ok) return;
      expect(afterSymlinkMeta.value.failed).toEqual([]);
      expect(
        afterSymlinkMeta.value.recovered.map((r) => r.recordingId),
      ).toEqual(["capture:sess-symlink-meta"]);
      expect(existsSync(symlinkSessionDir)).toBe(false);
      expect(existsSync(externalSpoofMeta)).toBe(true);

      const symlinkRec = await fixture.vault.getRecording(
        "capture:sess-symlink-meta",
      );
      expect(symlinkRec.ok).toBe(true);
      if (symlinkRec.ok) {
        expect(symlinkRec.value.title).toBe(
          "Recovered meeting (sess-symlink-meta)",
        );
      }
    } finally {
      try {
        child.kill("SIGKILL");
      } catch {
        void 0;
      }
      fixture.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("shutdownForQuit reports active/pending capture state, seals Starting/Recording/stopping sessions, rejects post-shutdown starts, and bounds hung helpers by timeoutMs", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-cap-shutdown-"));
    const fixture = await createTestVaultFixture(join(workDir, "vault"));
    try {
      let releaseHungStop: (() => void) | undefined;
      const hungStopGate = new Promise<void>((resolveGate) => {
        releaseHungStop = resolveGate;
      });
      let killAbruptlyCalls = 0;

      const hungStopRunner: CaptureProcessRunner = {
        async start(req) {
          req.onEvent({
            type: "ready",
            sessionId: req.sessionId,
            mode: req.mode,
            flushIntervalMs: req.flushIntervalMs,
            timestampMs: 25_000,
          });
          return ok({
            async stopAndSeal() {
              await hungStopGate;
              return err({
                kind: "helper-error",
                code: "aborted",
                message: "stopped after timeout",
              });
            },
            async killAbruptly() {
              killAbruptlyCalls += 1;
            },
          });
        },
        async recover(sessionDir) {
          return recoverNativeSegSessionDir(sessionDir);
        },
      };

      const stagingHungStop = join(workDir, "staging-hung-stop");
      const supervisor = createDesktopCaptureSupervisor({
        blobStore: fixture.blobStore,
        vault: fixture.vault,
        stagingRootDir: stagingHungStop,
        platform: "linux",
        runner: hungStopRunner,
        nowMs: () => 25_000,
      });

      expect(supervisor.hasActiveOrPendingCapture()).toBe(false);
      expect(
        (
          await supervisor.startRecording({
            sessionId: "sess-hung-stop",
            title: "Hung Stop Helper",
            flushIntervalMs: 1_000,
          })
        ).ok,
      ).toBe(true);
      expect(supervisor.hasActiveOrPendingCapture()).toBe(true);

      await supervisor.shutdownForQuit(40);
      expect(killAbruptlyCalls).toBe(1);
      expect(existsSync(join(stagingHungStop, "sess-hung-stop"))).toBe(true);

      const postShutdownStart = await supervisor.startRecording({
        sessionId: "sess-after-quit",
        title: "Blocked After Quit",
        flushIntervalMs: 1_000,
      });
      expect(postShutdownStart.ok).toBe(false);
      if (!postShutdownStart.ok) {
        expect(postShutdownStart.error.kind).toBe("helper-error");
        if (postShutdownStart.error.kind === "helper-error") {
          expect(postShutdownStart.error.code).toBe("shutting_down");
        }
      }

      releaseHungStop?.();
      await Bun.sleep(10);

      let markHungStartEntered: (() => void) | undefined;
      const hungStartEntered = new Promise<void>((resolveGate) => {
        markHungStartEntered = resolveGate;
      });
      let releaseHungStart: (() => void) | undefined;
      const hungStartGate = new Promise<void>((resolveGate) => {
        releaseHungStart = resolveGate;
      });
      let lateStartKilled = 0;

      const hungStartRunner: CaptureProcessRunner = {
        async start() {
          markHungStartEntered?.();
          await hungStartGate;
          return ok({
            async stopAndSeal() {
              return err({
                kind: "helper-error",
                code: "unused",
                message: "unused",
              });
            },
            async killAbruptly() {
              lateStartKilled += 1;
            },
          });
        },
        async recover(sessionDir) {
          return recoverNativeSegSessionDir(sessionDir);
        },
      };

      const startTimeoutSupervisor = createDesktopCaptureSupervisor({
        blobStore: fixture.blobStore,
        vault: fixture.vault,
        stagingRootDir: join(workDir, "staging-hung-start"),
        platform: "linux",
        runner: hungStartRunner,
        nowMs: () => 26_000,
      });

      const hungStartPromise = startTimeoutSupervisor.startRecording({
        sessionId: "sess-hung-start",
        title: "Hung Start Helper",
        flushIntervalMs: 1_000,
      });
      await hungStartEntered;
      expect(startTimeoutSupervisor.hasActiveOrPendingCapture()).toBe(true);

      await startTimeoutSupervisor.shutdownForQuit(40);
      releaseHungStart?.();
      const lateStartRes = await hungStartPromise;
      expect(lateStartRes.ok).toBe(false);
      expect(lateStartKilled).toBe(1);
    } finally {
      fixture.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("never unlinks published desktop-session.json or competing replacements when shutdownForQuit times out after link", async () => {
    const workDir = await mkdtemp(
      join(tmpdir(), "cominutes-cap-shutdown-link-"),
    );
    const stagingDir = join(workDir, "staging");
    const externalTarget = join(workDir, "external-target.txt");
    await writeFile(externalTarget, "do-not-delete");
    const desktopRoot = join(import.meta.dir, "..");
    const replacementPayload = '{"owner":"competing-replacement"}';

    const childScript = [
      'import * as realFsp from "node:fs/promises";',
      'import { existsSync, renameSync, symlinkSync } from "node:fs";',
      'import { basename, join } from "node:path";',
      'import { mock } from "bun:test";',
      "const [stagingRootDir, sessionId, mode, replacementSourcePath, externalTargetPath] = process.argv.slice(1);",
      "if (!stagingRootDir || !sessionId || !mode || !replacementSourcePath || !externalTargetPath) process.exit(2);",
      "const origFsp = { ...realFsp };",
      "const sessionDir = join(stagingRootDir, sessionId);",
      'const metaPath = join(sessionDir, "desktop-session.json");',
      "let linkCalls = 0;",
      "let metaUnlinkCalls = 0;",
      "let tmpUnlinkCalls = 0;",
      "let paused = false;",
      "let resolvePauseReached;",
      "const pauseReached = new Promise((r) => { resolvePauseReached = r; });",
      "let resolveResume;",
      "const resumeGate = new Promise((r) => { resolveResume = r; });",
      'mock.module("node:fs/promises", () => ({',
      "  ...origFsp,",
      "  async open(targetPath, flags, fileMode) {",
      "    const handle = await origFsp.open(targetPath, flags, fileMode);",
      "    const base = basename(String(targetPath));",
      '    if (mode === "pre-link" && base.startsWith(".desktop-session.") && base.endsWith(".tmp")) {',
      "      const origClose = handle.close.bind(handle);",
      "      handle.close = async () => {",
      "        await origClose();",
      "        if (!paused) {",
      "          paused = true;",
      "          resolvePauseReached();",
      "          await resumeGate;",
      "        }",
      "      };",
      "    }",
      "    return handle;",
      "  },",
      "  async link(src, dst) {",
      "    linkCalls += 1;",
      "    return origFsp.link(src, dst);",
      "  },",
      "  async unlink(targetPath) {",
      "    const base = basename(String(targetPath));",
      '    if (base === "desktop-session.json") {',
      "      metaUnlinkCalls += 1;",
      '    } else if (base.startsWith(".desktop-session.") && base.endsWith(".tmp")) {',
      "      tmpUnlinkCalls += 1;",
      '      if ((mode === "post-link-file" || mode === "post-link-symlink") && linkCalls > 0 && !paused) {',
      "        paused = true;",
      "        resolvePauseReached();",
      "        await resumeGate;",
      "      }",
      "    }",
      "    return origFsp.unlink(targetPath);",
      "  },",
      "}));",
      'const { createBlobStore, createVaultRepository } = await import("@cominutes/core");',
      'const { createDesktopCaptureSupervisor, createSyntheticTestCaptureRunner } = await import("./src/capture/index");',
      'const { createDesktopBlobFsAdapter, createNodeSha256Adapter } = await import("./src/storage");',
      'const { createTestSqliteAdapter } = await import("./tests/helpers");',
      "const blobStore = createBlobStore({",
      "  fs: createDesktopBlobFsAdapter(`${stagingRootDir}-blobs`),",
      "  hash: createNodeSha256Adapter(),",
      '  nextTempName: () => "tmp-1",',
      "});",
      'const sql = createTestSqliteAdapter(":memory:");',
      "const vault = createVaultRepository(sql, { hash: createNodeSha256Adapter() });",
      "const init = await vault.initialize();",
      "if (!init.ok) throw new Error(init.error.kind);",
      "const supervisor = createDesktopCaptureSupervisor({",
      "  blobStore,",
      "  vault,",
      "  stagingRootDir,",
      '  platform: "linux",',
      "  runner: createSyntheticTestCaptureRunner(() => 27_000),",
      "  nowMs: () => 27_000,",
      "});",
      "try {",
      "  const startPromise = supervisor.startRecording({",
      "    sessionId,",
      '    title: "Shutdown Timeout During Metadata Publish",',
      "    flushIntervalMs: 100,",
      "  });",
      "  await pauseReached;",
      "  const metaExistedAtPause = existsSync(metaPath);",
      "  await supervisor.shutdownForQuit(10);",
      '  if (mode === "post-link-file") {',
      "    renameSync(replacementSourcePath, metaPath);",
      '  } else if (mode === "post-link-symlink") {',
      "    const tmpLinkPath = join(stagingRootDir, `.competing-link-${sessionId}`);",
      "    symlinkSync(externalTargetPath, tmpLinkPath);",
      "    renameSync(tmpLinkPath, metaPath);",
      "  }",
      "  resolveResume();",
      "  const res = await startPromise;",
      "  process.stdout.write(JSON.stringify({",
      "    ok: res.ok,",
      "    errorKind: res.ok ? undefined : res.error.kind,",
      '    errorCode: !res.ok && res.error.kind === "helper-error" ? res.error.code : undefined,',
      "    status: supervisor.getState().status,",
      "    linkCalls,",
      "    metaUnlinkCalls,",
      "    tmpUnlinkCalls,",
      "    metaExistedAtPause,",
      "  }));",
      "} finally {",
      "  sql.close();",
      "}",
    ].join("\n");

    const runScenario = (
      sessionId: string,
      mode: "post-link-file" | "post-link-symlink" | "pre-link",
      replacementSourcePath: string,
    ) => {
      const child = spawnSync(
        process.execPath,
        [
          "-e",
          childScript,
          stagingDir,
          sessionId,
          mode,
          replacementSourcePath,
          externalTarget,
        ],
        { cwd: desktopRoot, encoding: "utf8" },
      );
      expect(child.status).toBe(0);
      const decoded: unknown = JSON.parse(child.stdout);
      expect(typeof decoded === "object" && decoded !== null).toBe(true);
      const record =
        typeof decoded === "object" && decoded !== null
          ? Object.fromEntries(Object.entries(decoded))
          : {};
      return {
        ok: record["ok"],
        errorKind: record["errorKind"],
        errorCode: record["errorCode"],
        status: record["status"],
        linkCalls: record["linkCalls"],
        metaUnlinkCalls: record["metaUnlinkCalls"],
        tmpUnlinkCalls: record["tmpUnlinkCalls"],
        metaExistedAtPause: record["metaExistedAtPause"],
      };
    };

    try {
      const replacementSourcePath = join(workDir, "replacement-timeout.json");
      await writeFile(replacementSourcePath, replacementPayload);
      const replacementStat = await lstat(replacementSourcePath, {
        bigint: true,
      });

      const fileSessionId = "sess-timeout-post-link-file";
      const fileSessionDir = join(stagingDir, fileSessionId);
      const fileMetaPath = join(fileSessionDir, "desktop-session.json");
      const fileAttempt = runScenario(
        fileSessionId,
        "post-link-file",
        replacementSourcePath,
      );
      expect(fileAttempt).toEqual({
        ok: false,
        errorKind: "helper-error",
        errorCode: "shutdown_timeout",
        status: "Idle",
        linkCalls: 1,
        metaUnlinkCalls: 0,
        tmpUnlinkCalls: 1,
        metaExistedAtPause: true,
      });
      expect(existsSync(fileSessionDir)).toBe(true);
      expect(await readdir(fileSessionDir)).toEqual(["desktop-session.json"]);
      const survivingFileStat = await lstat(fileMetaPath, { bigint: true });
      expect(survivingFileStat.isSymbolicLink()).toBe(false);
      expect(survivingFileStat.isFile()).toBe(true);
      expect(survivingFileStat.dev).toBe(replacementStat.dev);
      expect(survivingFileStat.ino).toBe(replacementStat.ino);
      expect(await readFile(fileMetaPath, "utf8")).toBe(replacementPayload);

      const linkSessionId = "sess-timeout-post-link-symlink";
      const linkSessionDir = join(stagingDir, linkSessionId);
      const linkMetaPath = join(linkSessionDir, "desktop-session.json");
      const linkAttempt = runScenario(
        linkSessionId,
        "post-link-symlink",
        externalTarget,
      );
      expect(linkAttempt).toEqual({
        ok: false,
        errorKind: "helper-error",
        errorCode: "shutdown_timeout",
        status: "Idle",
        linkCalls: 1,
        metaUnlinkCalls: 0,
        tmpUnlinkCalls: 1,
        metaExistedAtPause: true,
      });
      expect(existsSync(linkSessionDir)).toBe(true);
      expect(await readdir(linkSessionDir)).toEqual(["desktop-session.json"]);
      const survivingLinkStat = await lstat(linkMetaPath);
      expect(survivingLinkStat.isSymbolicLink()).toBe(true);
      expect(await readlink(linkMetaPath)).toBe(externalTarget);
      expect(await readFile(externalTarget, "utf8")).toBe("do-not-delete");

      const preLinkSessionId = "sess-timeout-pre-link";
      const preLinkSessionDir = join(stagingDir, preLinkSessionId);
      const preLinkMetaPath = join(preLinkSessionDir, "desktop-session.json");
      const preLinkAttempt = runScenario(
        preLinkSessionId,
        "pre-link",
        externalTarget,
      );
      expect(preLinkAttempt).toEqual({
        ok: false,
        errorKind: "helper-error",
        errorCode: "shutdown_timeout",
        status: "Idle",
        linkCalls: 0,
        metaUnlinkCalls: 0,
        tmpUnlinkCalls: 1,
        metaExistedAtPause: false,
      });
      expect(existsSync(preLinkMetaPath)).toBe(false);
      expect(existsSync(preLinkSessionDir)).toBe(false);
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("capture platform, telemetry, and Ogg Opus arrows satisfy exact structural equality and id-left law [control:capture-ogg-contract]", () => {
    const id = <T>(x: T): T => x;

    const platformCases: ReadonlyArray<
      readonly [DesktopPlatform, RecordingSource]
    > = [
      ["darwin", "desktop_macos"],
      ["win32", "desktop_windows"],
      ["linux", "desktop_linux"],
    ];
    for (const [platform, expectedSource] of platformCases) {
      const source = recordingSourceForPlatform(platform);
      expect(source).toBe(expectedSource);
      expect(id(source)).toBe(expectedSource);
      const parsedSource = parseRecordingSource(source);
      expect(parsedSource).toBe(expectedSource);
      expect(id(parsedSource)).toBe(expectedSource);
    }

    const readyLine = JSON.stringify({
      type: "ready",
      sessionId: "sess-01",
      mode: "auto",
      flushIntervalMs: 1000,
      timestampMs: 1234,
    });
    const parsedTelemetry = parseCaptureTelemetryLine(readyLine);
    expect(parsedTelemetry).toEqual({
      ok: true,
      value: {
        type: "ready",
        sessionId: "sess-01",
        mode: "auto",
        flushIntervalMs: 1000,
        timestampMs: 1234,
      },
    });
    expect(id(parsedTelemetry)).toEqual(parsedTelemetry);
    expect(parseCaptureTelemetryLine("")).toEqual({
      ok: false,
      error: {
        kind: "telemetry-parse-error",
        message: "Empty telemetry line",
      },
    });

    const ogg = buildSyntheticOggOpus({
      trackRole: "local_mic",
      channelCount: 1,
      frameCount: 50,
      serial: 101,
    });
    const expectedInfo = {
      bitstreamSerial: 101,
      logicalStreamCount: 1,
      channelCount: 1,
      inputSampleRate: 48_000,
      preSkip: 312,
      pageCount: 4,
      audioPageCount: 2,
      audioPacketCount: 51,
      totalGranuleSamples: 48_000,
      durationMs: 1_000,
      hasEndOfStream: true,
      trackRoleTag: "local_mic" as const,
    };
    const verified = verifyOggOpusBytes(ogg);
    expect(verified).toEqual({ ok: true, value: expectedInfo });
    expect(id(verified)).toEqual({ ok: true, value: expectedInfo });

    const normalized = normalizePlaudOggBytes(ogg);
    expect(normalized).toEqual({
      ok: true,
      value: {
        bytes: ogg,
        info: expectedInfo,
        sealedMissingEos: false,
      },
    });
    expect(id(normalized)).toEqual({
      ok: true,
      value: {
        bytes: ogg,
        info: expectedInfo,
        sealedMissingEos: false,
      },
    });
  });

  test("drops all stale telemetry events including io_error from a superseded session without affecting the active recording", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-cap-stale-err-"));
    const fixture = await createTestVaultFixture(join(workDir, "vault"));
    let clock = 1_760_470_000_000;
    const tick = (): number => {
      clock += 100;
      return clock;
    };

    try {
      const baseRunner = createSyntheticTestCaptureRunner(tick);
      const retainedCallbacks = new Map<
        string,
        (event: CaptureTelemetryEvent) => void
      >();
      const trackingRunner: CaptureProcessRunner = {
        ...baseRunner,
        start(req) {
          retainedCallbacks.set(req.sessionId, req.onEvent);
          return baseRunner.start(req);
        },
      };

      const forwardedEvents: CaptureTelemetryEvent[] = [];
      const supervisor = createDesktopCaptureSupervisor({
        blobStore: fixture.blobStore,
        vault: fixture.vault,
        stagingRootDir: join(workDir, "staging"),
        platform: "darwin",
        macosRunner: trackingRunner,
        nowMs: tick,
        onTelemetry(event) {
          forwardedEvents.push(event);
        },
      });

      const startedA = await supervisor.startRecording({
        sessionId: "sess-a",
        title: "Session A",
        flushIntervalMs: 500,
      });
      expect(startedA.ok).toBe(true);
      const callbackA = retainedCallbacks.get("sess-a");
      expect(callbackA).toBeDefined();

      const sealedA = await supervisor.stopRecording();
      expect(sealedA.ok).toBe(true);
      expect(supervisor.getState().status).toBe("Sealed");

      const countAfterSealA = forwardedEvents.length;
      callbackA?.({
        type: "error",
        code: "io_error",
        message: "Late error after A sealed",
        recoverable: true,
        timestampMs: tick(),
      });
      expect(supervisor.getState().status).toBe("Sealed");
      expect(forwardedEvents).toHaveLength(countAfterSealA);

      const startedB = await supervisor.startRecording({
        sessionId: "sess-b",
        title: "Session B",
        flushIntervalMs: 500,
      });
      expect(startedB.ok).toBe(true);
      const callbackB = retainedCallbacks.get("sess-b");
      expect(callbackB).toBeDefined();

      const countBeforeStale = forwardedEvents.length;
      callbackA?.({
        type: "error",
        code: "io_error",
        message: "Stale disk error from A",
        recoverable: true,
        timestampMs: tick(),
      });
      callbackA?.({
        type: "vu",
        sessionId: "sess-a",
        localMic: { track: "local_mic", rms: 0.99, peak: 1, clipping: true },
        systemAudio: {
          track: "system_audio",
          rms: 0.99,
          peak: 1,
          clipping: true,
        },
        timestampMs: tick(),
      });
      callbackA?.({
        type: "chunk_flushed",
        sessionId: "sess-a",
        track: "local_mic",
        sequence: 99,
        granulePosition: 96_000,
        durationMs: 2_000,
        byteLength: 1_024,
        timestampMs: tick(),
      });
      callbackA?.({
        type: "ready",
        sessionId: "sess-a",
        mode: "synthetic",
        flushIntervalMs: 500,
        timestampMs: tick(),
      });
      callbackA?.({
        type: "sealed",
        sessionId: "sess-a",
        durationMs: 500,
        tracks: [],
        recovered: false,
        discardedTempFiles: 0,
        discardedCorruptSegments: 0,
        timestampMs: tick(),
      });

      const stateAfterStale = supervisor.getState();
      expect(stateAfterStale.status).toBe("Recording");
      if (stateAfterStale.status === "Recording") {
        expect(stateAfterStale.sessionId).toBe("sess-b");
      }
      expect(forwardedEvents).toHaveLength(countBeforeStale);

      callbackB?.({
        type: "vu",
        sessionId: "sess-b",
        localMic: {
          track: "local_mic",
          rms: 0.42,
          peak: 0.65,
          clipping: false,
        },
        systemAudio: {
          track: "system_audio",
          rms: 0.21,
          peak: 0.35,
          clipping: false,
        },
        timestampMs: tick(),
      });
      const stateAfterB = supervisor.getState();
      expect(stateAfterB.status).toBe("Recording");
      if (stateAfterB.status === "Recording") {
        expect(stateAfterB.sessionId).toBe("sess-b");
        expect(stateAfterB.latestVu?.localMic.rms).toBe(0.42);
      }
      expect(forwardedEvents).toHaveLength(countBeforeStale + 1);

      const sealedB = await supervisor.stopRecording();
      expect(sealedB.ok).toBe(true);
      if (sealedB.ok) {
        expect(sealedB.value.sessionId).toBe("sess-b");
      }
    } finally {
      fixture.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("rejects new startRecording while prior stopRecording is unwinding and never lets a finishing stop clear a newer session token", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-cap-stop-race-"));
    const fixture = await createTestVaultFixture(join(workDir, "vault"));
    let clock = 1_760_475_000_000;
    const tick = (): number => {
      clock += 100;
      return clock;
    };

    try {
      const callbacks = new Map<
        string,
        (event: CaptureTelemetryEvent) => void
      >();
      const stopResolvers = new Map<
        string,
        (res: Awaited<ReturnType<ActiveCaptureHandle["stopAndSeal"]>>) => void
      >();
      const startGates = new Map<string, Promise<void>>();
      const startResolvers = new Map<string, () => void>();
      const killedSessions: string[] = [];

      const deferredRunner: CaptureProcessRunner = {
        async start(req) {
          callbacks.set(req.sessionId, req.onEvent);
          const gate = startGates.get(req.sessionId);
          if (gate !== undefined) {
            await gate;
          }
          req.onEvent({
            type: "ready",
            sessionId: req.sessionId,
            mode: req.mode,
            flushIntervalMs: req.flushIntervalMs,
            timestampMs: tick(),
          });
          return ok({
            stopAndSeal() {
              return new Promise((resolve) => {
                stopResolvers.set(req.sessionId, resolve);
              });
            },
            async killAbruptly() {
              killedSessions.push(req.sessionId);
            },
          });
        },
        async recover(sessionDir) {
          return recoverNativeSegSessionDir(sessionDir);
        },
      };

      const forwardedEvents: CaptureTelemetryEvent[] = [];
      const supervisor = createDesktopCaptureSupervisor({
        blobStore: fixture.blobStore,
        vault: fixture.vault,
        stagingRootDir: join(workDir, "staging"),
        platform: "darwin",
        macosRunner: deferredRunner,
        nowMs: tick,
        onTelemetry(event) {
          forwardedEvents.push(event);
        },
      });

      const startedA = await supervisor.startRecording({
        sessionId: "sess-a",
        title: "Session A",
        flushIntervalMs: 500,
      });
      expect(startedA.ok).toBe(true);
      const callbackA = callbacks.get("sess-a");
      expect(callbackA).toBeDefined();

      const stopAPromise = supervisor.stopRecording();
      await Promise.resolve();

      callbackA?.({
        type: "error",
        code: "io_error",
        message: "Disk error during stop of A",
        recoverable: true,
        timestampMs: tick(),
      });
      expect(supervisor.getState().status).toBe("Failed");

      const blockedB = await supervisor.startRecording({
        sessionId: "sess-b",
        title: "Session B",
        flushIntervalMs: 500,
      });
      expect(blockedB).toEqual({
        ok: false,
        error: {
          kind: "already-recording",
          sessionId: "sess-a",
        },
      });

      stopResolvers.get("sess-a")?.({
        ok: false,
        error: {
          kind: "helper-error",
          code: "io_error",
          message: "Disk error during stop of A",
        },
      });
      const stopAResult = await stopAPromise;
      expect(stopAResult.ok).toBe(false);

      const startedB = await supervisor.startRecording({
        sessionId: "sess-b",
        title: "Session B",
        flushIntervalMs: 500,
      });
      expect(startedB.ok).toBe(true);
      const callbackB = callbacks.get("sess-b");
      expect(callbackB).toBeDefined();

      const forwardedBeforeVuB = forwardedEvents.length;
      callbackB?.({
        type: "vu",
        sessionId: "sess-b",
        localMic: {
          track: "local_mic",
          rms: 0.64,
          peak: 0.82,
          clipping: false,
        },
        systemAudio: {
          track: "system_audio",
          rms: 0.31,
          peak: 0.5,
          clipping: false,
        },
        timestampMs: tick(),
      });
      const stateAfterVuB = supervisor.getState();
      expect(stateAfterVuB.status).toBe("Recording");
      if (stateAfterVuB.status === "Recording") {
        expect(stateAfterVuB.sessionId).toBe("sess-b");
        expect(stateAfterVuB.latestVu?.localMic.rms).toBe(0.64);
      }
      expect(forwardedEvents).toHaveLength(forwardedBeforeVuB + 1);

      callbackB?.({
        type: "error",
        code: "io_error",
        message: "Session B write failure",
        recoverable: true,
        timestampMs: tick(),
      });
      const stateAfterErrB = supervisor.getState();
      expect(stateAfterErrB.status).toBe("Failed");
      if (stateAfterErrB.status === "Failed") {
        expect(stateAfterErrB.sessionId).toBe("sess-b");
        expect(stateAfterErrB.code).toBe("io_error");
      }

      const startedA2 = await supervisor.startRecording({
        sessionId: "sess-a2",
        title: "Session A2",
        flushIntervalMs: 500,
      });
      expect(startedA2.ok).toBe(true);

      const stopA2Promise = supervisor.stopRecording();
      await Promise.resolve();
      await supervisor.simulateCrashForTest();

      startGates.set(
        "sess-b2",
        new Promise<void>((resolve) => {
          startResolvers.set("sess-b2", resolve);
        }),
      );
      const startB2Promise = supervisor.startRecording({
        sessionId: "sess-b2",
        title: "Session B2",
        flushIntervalMs: 500,
      });
      while (!callbacks.has("sess-b2")) {
        await new Promise<void>((resolve) => setTimeout(resolve, 5));
      }

      stopResolvers.get("sess-a2")?.({
        ok: false,
        error: {
          kind: "helper-error",
          code: "io_error",
          message: "Late stop failure from A2",
        },
      });
      await stopA2Promise;

      expect(supervisor.getState()).toEqual({
        status: "Starting",
        sessionId: "sess-b2",
      });

      startResolvers.get("sess-b2")?.();
      const startedB2 = await startB2Promise;
      expect(startedB2.ok).toBe(true);
      const callbackB2 = callbacks.get("sess-b2");
      expect(callbackB2).toBeDefined();

      callbackB2?.({
        type: "vu",
        sessionId: "sess-b2",
        localMic: {
          track: "local_mic",
          rms: 0.64,
          peak: 0.85,
          clipping: false,
        },
        systemAudio: {
          track: "system_audio",
          rms: 0.25,
          peak: 0.4,
          clipping: false,
        },
        timestampMs: tick(),
      });
      const stateAfterVuB2 = supervisor.getState();
      expect(stateAfterVuB2.status).toBe("Recording");
      if (stateAfterVuB2.status === "Recording") {
        expect(stateAfterVuB2.sessionId).toBe("sess-b2");
        expect(stateAfterVuB2.latestVu?.localMic.rms).toBe(0.64);
      }

      callbackB2?.({
        type: "error",
        code: "io_error",
        message: "Session B2 write failure",
        recoverable: true,
        timestampMs: tick(),
      });
      const stateAfterErrB2 = supervisor.getState();
      expect(stateAfterErrB2.status).toBe("Failed");
      if (stateAfterErrB2.status === "Failed") {
        expect(stateAfterErrB2.sessionId).toBe("sess-b2");
        expect(stateAfterErrB2.code).toBe("io_error");
      }
      expect(killedSessions).toContain("sess-b2");
    } finally {
      fixture.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("buffers non-terminal start-phase telemetry until Recording and activeHandle are committed and discards it when start fails or aborts", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-cap-start-buf-"));
    const fixture = await createTestVaultFixture(join(workDir, "vault"));
    let clock = 1_760_480_000_000;
    const tick = (): number => {
      clock += 100;
      return clock;
    };

    try {
      const observedOrder: Array<{
        readonly type: CaptureTelemetryEvent["type"];
        readonly stateStatus: ReturnType<
          ReturnType<typeof createDesktopCaptureSupervisor>["getState"]
        >["status"];
      }> = [];
      let stopOnReadyPromise:
        | ReturnType<
            ReturnType<typeof createDesktopCaptureSupervisor>["stopRecording"]
          >
        | undefined;
      let startEmittedBeforeDelay: (() => void) | undefined;
      const emittedBeforeDelay = new Promise<void>((resolve) => {
        startEmittedBeforeDelay = resolve;
      });
      const baseRunner = createSyntheticTestCaptureRunner(tick);

      const delayedReadyRunner: CaptureProcessRunner = {
        async start(req) {
          req.onEvent({
            type: "ready",
            sessionId: req.sessionId,
            mode: req.mode,
            flushIntervalMs: req.flushIntervalMs,
            timestampMs: tick(),
          });
          req.onEvent({
            type: "status",
            state: "recording",
            sessionId: req.sessionId,
            mode: req.mode,
            flushIntervalMs: req.flushIntervalMs,
            timestampMs: tick(),
          });
          req.onEvent({
            type: "chunk_flushed",
            sessionId: req.sessionId,
            track: "local_mic",
            sequence: 1,
            granulePosition: 48_000,
            durationMs: 1_000,
            byteLength: 512,
            timestampMs: tick(),
          });
          req.onEvent({
            type: "vu",
            sessionId: req.sessionId,
            localMic: {
              track: "local_mic",
              rms: 0.45,
              peak: 0.72,
              clipping: false,
            },
            systemAudio: {
              track: "system_audio",
              rms: 0.25,
              peak: 0.41,
              clipping: false,
            },
            timestampMs: tick(),
          });
          startEmittedBeforeDelay?.();
          await new Promise<void>((resolve) => setTimeout(resolve, 50));
          const oggPath = join(req.sessionDir, "local_mic.ogg");
          const ogg = buildSyntheticOggOpus({
            trackRole: "local_mic",
            channelCount: 1,
            frameCount: 50,
          });
          await writeFile(oggPath, ogg);
          return ok({
            async stopAndSeal() {
              await Promise.resolve();
              const sealedEvent: Extract<
                CaptureTelemetryEvent,
                { readonly type: "sealed" }
              > = {
                type: "sealed",
                sessionId: req.sessionId,
                durationMs: 1_000,
                tracks: [
                  {
                    trackRole: "local_mic",
                    filePath: oggPath,
                    byteLength: ogg.byteLength,
                    durationMs: 1_000,
                    sampleRate: 48_000,
                    channelCount: 1,
                    waveformPeaks: [0.45],
                  },
                ],
                recovered: false,
                discardedTempFiles: 0,
                discardedCorruptSegments: 0,
                timestampMs: tick(),
              };
              req.onEvent(sealedEvent);
              return ok(sealedEvent);
            },
            async killAbruptly() {
              return undefined;
            },
          });
        },
        recover(sessionDir) {
          return baseRunner.recover(sessionDir);
        },
      };

      const supervisor = createDesktopCaptureSupervisor({
        blobStore: fixture.blobStore,
        vault: fixture.vault,
        stagingRootDir: join(workDir, "staging-ok"),
        platform: "darwin",
        macosRunner: delayedReadyRunner,
        nowMs: tick,
        onTelemetry(event) {
          observedOrder.push({
            type: event.type,
            stateStatus: supervisor.getState().status,
          });
          if (event.type === "ready" && stopOnReadyPromise === undefined) {
            stopOnReadyPromise = supervisor.stopRecording();
          }
        },
      });

      const startPromise = supervisor.startRecording({
        sessionId: "sess-delayed-ready",
        title: "Delayed Ready Handshake",
        flushIntervalMs: 1_000,
      });
      await emittedBeforeDelay;
      expect(supervisor.getState()).toEqual({
        status: "Starting",
        sessionId: "sess-delayed-ready",
      });
      expect(observedOrder).toEqual([]);

      const started = await startPromise;
      expect(started.ok).toBe(true);
      expect(stopOnReadyPromise).toBeDefined();
      const stopped = await stopOnReadyPromise;
      expect(stopped?.ok).toBe(true);
      if (stopped?.ok) {
        expect(stopped.value.recordingId).toBe("capture:sess-delayed-ready");
      }
      expect(supervisor.getState().status).toBe("Sealed");
      expect(observedOrder.slice(0, 4)).toEqual([
        { type: "ready", stateStatus: "Recording" },
        { type: "status", stateStatus: "Recording" },
        { type: "chunk_flushed", stateStatus: "Recording" },
        { type: "vu", stateStatus: "Recording" },
      ]);
      expect(observedOrder[4]?.type).toBe("sealed");

      const failedEvents: CaptureTelemetryEvent[] = [];
      let failMode: "return-error" | "terminal-telemetry" = "return-error";
      let killedFailedHandle = 0;
      const failingStartRunner: CaptureProcessRunner = {
        async start(req) {
          req.onEvent({
            type: "ready",
            sessionId: req.sessionId,
            mode: req.mode,
            flushIntervalMs: req.flushIntervalMs,
            timestampMs: tick(),
          });
          req.onEvent({
            type: "vu",
            sessionId: req.sessionId,
            localMic: {
              track: "local_mic",
              rms: 0.3,
              peak: 0.5,
              clipping: false,
            },
            systemAudio: {
              track: "system_audio",
              rms: 0.1,
              peak: 0.2,
              clipping: false,
            },
            timestampMs: tick(),
          });
          if (failMode === "return-error") {
            return err({
              kind: "helper-error",
              code: "startup_aborted",
              message: "helper aborted before ready returned",
            });
          }
          req.onEvent({
            type: "error",
            code: "io_error",
            message: "disk full during startup",
            recoverable: false,
            timestampMs: tick(),
          });
          return ok({
            async stopAndSeal() {
              return err({
                kind: "helper-error",
                code: "unused",
                message: "unused",
              });
            },
            async killAbruptly() {
              killedFailedHandle += 1;
            },
          });
        },
        recover(sessionDir) {
          return baseRunner.recover(sessionDir);
        },
      };

      const failSupervisor = createDesktopCaptureSupervisor({
        blobStore: fixture.blobStore,
        vault: fixture.vault,
        stagingRootDir: join(workDir, "staging-fail"),
        platform: "darwin",
        macosRunner: failingStartRunner,
        nowMs: tick,
        onTelemetry(event) {
          failedEvents.push(event);
        },
      });

      const failedReturn = await failSupervisor.startRecording({
        sessionId: "sess-fail-return",
        title: "Failed Start Return",
        flushIntervalMs: 1_000,
      });
      expect(failedReturn.ok).toBe(false);
      expect(failedEvents).toEqual([]);

      failMode = "terminal-telemetry";
      const failedTerminal = await failSupervisor.startRecording({
        sessionId: "sess-fail-terminal",
        title: "Failed Start Terminal Telemetry",
        flushIntervalMs: 1_000,
      });
      expect(failedTerminal.ok).toBe(false);
      expect(failSupervisor.getState().status).toBe("Failed");
      expect(killedFailedHandle).toBe(1);
      expect(failedEvents.map((e) => e.type)).toEqual(["error"]);
      if (failedEvents[0]?.type === "error") {
        expect(failedEvents[0].sessionId).toBe("sess-fail-terminal");
        expect(failedEvents[0].code).toBe("io_error");
      }

      const shutdownEvents: CaptureTelemetryEvent[] = [];
      let signalShutdownGate: (() => void) | undefined;
      const shutdownGateEntered = new Promise<void>((resolve) => {
        signalShutdownGate = resolve;
      });
      let releaseShutdownStart: (() => void) | undefined;
      const allowShutdownStart = new Promise<void>((resolve) => {
        releaseShutdownStart = resolve;
      });
      let killedShutdownHandle = 0;

      const shutdownSupervisor = createDesktopCaptureSupervisor({
        blobStore: fixture.blobStore,
        vault: fixture.vault,
        stagingRootDir: join(workDir, "staging-shutdown"),
        platform: "darwin",
        macosRunner: {
          async start(req) {
            req.onEvent({
              type: "ready",
              sessionId: req.sessionId,
              mode: req.mode,
              flushIntervalMs: req.flushIntervalMs,
              timestampMs: tick(),
            });
            req.onEvent({
              type: "vu",
              sessionId: req.sessionId,
              localMic: {
                track: "local_mic",
                rms: 0.4,
                peak: 0.6,
                clipping: false,
              },
              systemAudio: {
                track: "system_audio",
                rms: 0.2,
                peak: 0.3,
                clipping: false,
              },
              timestampMs: tick(),
            });
            signalShutdownGate?.();
            await allowShutdownStart;
            return ok({
              async stopAndSeal() {
                return err({
                  kind: "helper-error",
                  code: "unused",
                  message: "unused",
                });
              },
              async killAbruptly() {
                killedShutdownHandle += 1;
              },
            });
          },
          recover(sessionDir) {
            return baseRunner.recover(sessionDir);
          },
        },
        nowMs: tick,
        onTelemetry(event) {
          shutdownEvents.push(event);
        },
      });

      const hungStartPromise = shutdownSupervisor.startRecording({
        sessionId: "sess-shutdown-timeout",
        title: "Shutdown Timeout Start",
        flushIntervalMs: 1_000,
      });
      await shutdownGateEntered;
      await shutdownSupervisor.shutdownForQuit(25);
      releaseShutdownStart?.();
      const shutdownStartRes = await hungStartPromise;
      expect(shutdownStartRes.ok).toBe(false);
      expect(killedShutdownHandle).toBe(1);
      expect(shutdownEvents).toEqual([]);
    } finally {
      fixture.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("does not expose Sealed before stopRecording removes stagingDir and clears stop ownership so a follow-up session starts immediately", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-cap-seal-race-"));
    const stagingDir = join(workDir, "staging");
    const fixture = await createTestVaultFixture(join(workDir, "vault"));
    let clock = 1_760_490_000_000;
    const tick = (): number => {
      clock += 100;
      return clock;
    };

    const session1Id = "sess-seal-race-1";
    const session2Id = "sess-seal-race-2";
    const session1Dir = join(stagingDir, session1Id);
    let stopFinished = false;

    type StartResult = Awaited<
      ReturnType<
        ReturnType<typeof createDesktopCaptureSupervisor>["startRecording"]
      >
    >;
    type SealObservation = {
      readonly observedSealed: boolean;
      readonly activeOrPendingAtSealed: boolean;
      readonly sessionDirExistsAtSealed: boolean;
      readonly nextStartResult: StartResult | undefined;
    };

    let observerPromise: Promise<SealObservation> | undefined;

    const supervisor = createDesktopCaptureSupervisor({
      blobStore: fixture.blobStore,
      vault: fixture.vault,
      stagingRootDir: stagingDir,
      platform: "linux",
      runner: createSyntheticTestCaptureRunner(tick),
      nowMs: tick,
      onReadyForTranscription(recordingId) {
        if (
          recordingId === `capture:${session1Id}` &&
          observerPromise === undefined
        ) {
          const captureWhenSealed = async (): Promise<
            SealObservation | undefined
          > => {
            if (supervisor.getState().status !== "Sealed") {
              return undefined;
            }
            const activeOrPendingAtSealed =
              supervisor.hasActiveOrPendingCapture();
            const sessionDirExistsAtSealed = existsSync(session1Dir);
            const nextStartResult = await supervisor.startRecording({
              sessionId: session2Id,
              title: "Follow-up Session After Sealed",
              flushIntervalMs: 500,
            });
            return {
              observedSealed: true,
              activeOrPendingAtSealed,
              sessionDirExistsAtSealed,
              nextStartResult,
            };
          };

          observerPromise = (async (): Promise<SealObservation> => {
            for (let microtask = 0; microtask < 16; microtask++) {
              await Promise.resolve();
              const hit = await captureWhenSealed();
              if (hit !== undefined) return hit;
            }
            for (let attempt = 0; attempt < 200; attempt++) {
              const hit = await captureWhenSealed();
              if (hit !== undefined) return hit;
              if (stopFinished) break;
              await new Promise<void>((resolve) => setTimeout(resolve, 1));
            }
            return {
              observedSealed: false,
              activeOrPendingAtSealed: supervisor.hasActiveOrPendingCapture(),
              sessionDirExistsAtSealed: existsSync(session1Dir),
              nextStartResult: undefined,
            };
          })();
        }
        return ok(undefined);
      },
    });

    try {
      const started1 = await supervisor.startRecording({
        sessionId: session1Id,
        title: "First Session Before Sealed Race",
        flushIntervalMs: 500,
      });
      expect(started1.ok).toBe(true);
      expect(existsSync(session1Dir)).toBe(true);

      const stop1Res = await supervisor.stopRecording();
      stopFinished = true;
      expect(stop1Res.ok).toBe(true);
      expect(observerPromise).toBeDefined();

      const observed = await observerPromise;
      expect(observed?.observedSealed).toBe(true);
      expect(observed?.nextStartResult).toMatchObject({ ok: true });
      expect(observed?.activeOrPendingAtSealed).toBe(false);
      expect(observed?.sessionDirExistsAtSealed).toBe(false);

      const stateAfterStart2 = supervisor.getState();
      expect(stateAfterStart2.status).toBe("Recording");
      if (stateAfterStart2.status === "Recording") {
        expect(stateAfterStart2.sessionId).toBe(session2Id);
      }

      const stop2Res = await supervisor.stopRecording();
      expect(stop2Res.ok).toBe(true);
      if (!stop2Res.ok) return;
      expect(stop2Res.value.recordingId).toBe(`capture:${session2Id}`);
      expect(supervisor.getState().status).toBe("Sealed");
      expect(supervisor.hasActiveOrPendingCapture()).toBe(false);
      expect(existsSync(join(stagingDir, session2Id))).toBe(false);

      const rec1 = await fixture.vault.getRecording(`capture:${session1Id}`);
      const rec2 = await fixture.vault.getRecording(`capture:${session2Id}`);
      expect(rec1.ok).toBe(true);
      expect(rec2.ok).toBe(true);
    } finally {
      if (supervisor.getState().status === "Recording") {
        await supervisor.simulateCrashForTest();
      }
      fixture.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });
});
