import { err, ok, type Result } from "@cominutes/core";

export type OggOpusMetadata = {
  readonly version: 1;
  readonly channels: number;
  readonly preSkip: number;
  readonly inputSampleRate: number;
  readonly pageCount: number;
  readonly audioPacketCount: number;
  readonly totalAudioSamples: bigint;
  readonly granuleOrigin: bigint;
  readonly finalGranule: bigint;
  readonly durationMs: number;
};

export type OggOpusError = {
  readonly kind: "invalid-ogg-opus";
  readonly message: string;
};

const OGG_CRC_TABLE: readonly number[] = (() => {
  const table: number[] = [];
  for (let i = 0; i < 256; i++) {
    let r = (i << 24) >>> 0;
    for (let bit = 0; bit < 8; bit++) {
      r =
        (r & 0x80000000) !== 0 ? ((r << 1) ^ 0x04c11db7) >>> 0 : (r << 1) >>> 0;
    }
    table.push(r >>> 0);
  }
  return table;
})();

const OPUS_CONFIG_SAMPLES_48K: readonly number[] = [
  480, 960, 1920, 2880, 480, 960, 1920, 2880, 480, 960, 1920, 2880, 480, 960,
  480, 960, 120, 240, 480, 960, 120, 240, 480, 960, 120, 240, 480, 960, 120,
  240, 480, 960,
];

const MAX_OPUS_PACKET_SAMPLES_48K = 5760;
const MAX_OPUS_CODE3_FRAMES = 48;
const MAX_OPUS_FRAME_BYTES = 1275;

export function computeOggPageCrc32(page: Uint8Array): number {
  let crc = 0;
  for (let i = 0; i < page.byteLength; i++) {
    const byte = i >= 22 && i < 26 ? 0 : (page[i] ?? 0);
    const idx = ((crc >>> 24) ^ byte) & 0xff;
    crc = (((crc << 8) >>> 0) ^ (OGG_CRC_TABLE[idx] ?? 0)) >>> 0;
  }
  return crc >>> 0;
}

function readOpusFrameLength(
  packet: Uint8Array,
  pos: number,
): Result<{ readonly length: number; readonly nextPos: number }, OggOpusError> {
  if (pos >= packet.byteLength) {
    return err({
      kind: "invalid-ogg-opus",
      message: "Truncated Opus frame length header",
    });
  }
  const b0 = packet[pos] ?? 0;
  if (b0 < 252) {
    return ok({ length: b0, nextPos: pos + 1 });
  }
  if (pos + 1 >= packet.byteLength) {
    return err({
      kind: "invalid-ogg-opus",
      message: "Truncated two-byte Opus frame length header",
    });
  }
  const b1 = packet[pos + 1] ?? 0;
  return ok({ length: 4 * b1 + b0, nextPos: pos + 2 });
}

export function parseOpusPacketSamples(
  packet: Uint8Array,
): Result<number, OggOpusError> {
  if (packet.byteLength < 1) {
    return err({
      kind: "invalid-ogg-opus",
      message: "Opus audio packet must not be empty",
    });
  }
  const toc = packet[0] ?? 0;
  const config = (toc >> 3) & 0x1f;
  const frameSamples = OPUS_CONFIG_SAMPLES_48K[config];
  if (frameSamples === undefined) {
    return err({
      kind: "invalid-ogg-opus",
      message: `Invalid Opus TOC configuration ${config}`,
    });
  }
  const code = toc & 0x03;
  let frameCount: number;
  switch (code) {
    case 0: {
      const frameLen = packet.byteLength - 1;
      if (frameLen > MAX_OPUS_FRAME_BYTES) {
        return err({
          kind: "invalid-ogg-opus",
          message: `Opus code-0 frame length ${frameLen} exceeds ${MAX_OPUS_FRAME_BYTES} bytes`,
        });
      }
      frameCount = 1;
      break;
    }
    case 1: {
      if ((packet.byteLength - 1) % 2 !== 0) {
        return err({
          kind: "invalid-ogg-opus",
          message: "Opus code-1 packet must have even payload byte length",
        });
      }
      const frameLen = (packet.byteLength - 1) / 2;
      if (frameLen > MAX_OPUS_FRAME_BYTES) {
        return err({
          kind: "invalid-ogg-opus",
          message: `Opus code-1 frame length ${frameLen} exceeds ${MAX_OPUS_FRAME_BYTES} bytes`,
        });
      }
      frameCount = 2;
      break;
    }
    case 2: {
      if (packet.byteLength < 2) {
        return err({
          kind: "invalid-ogg-opus",
          message: "Opus code-2 packet is truncated",
        });
      }
      const len1Res = readOpusFrameLength(packet, 1);
      if (!len1Res.ok) return len1Res;
      const frame1Len = len1Res.value.length;
      const frame2Len = packet.byteLength - len1Res.value.nextPos - frame1Len;
      if (frame2Len < 0) {
        return err({
          kind: "invalid-ogg-opus",
          message: "Opus code-2 frame length exceeds packet bounds",
        });
      }
      if (
        frame1Len > MAX_OPUS_FRAME_BYTES ||
        frame2Len > MAX_OPUS_FRAME_BYTES
      ) {
        return err({
          kind: "invalid-ogg-opus",
          message: `Opus code-2 frame length exceeds ${MAX_OPUS_FRAME_BYTES} bytes`,
        });
      }
      frameCount = 2;
      break;
    }
    case 3: {
      if (packet.byteLength < 2) {
        return err({
          kind: "invalid-ogg-opus",
          message: "Opus code-3 packet missing frame count byte",
        });
      }
      const frameCountByte = packet[1] ?? 0;
      const isVbr = (frameCountByte & 0x80) !== 0;
      const hasPad = (frameCountByte & 0x40) !== 0;
      frameCount = frameCountByte & 0x3f;
      if (frameCount < 1 || frameCount > MAX_OPUS_CODE3_FRAMES) {
        return err({
          kind: "invalid-ogg-opus",
          message: `Opus code-3 frame count ${frameCount} is out of range`,
        });
      }
      if (frameCount * frameSamples > MAX_OPUS_PACKET_SAMPLES_48K) {
        return err({
          kind: "invalid-ogg-opus",
          message: `Opus packet duration exceeds 120 ms limit (${frameCount * frameSamples} samples)`,
        });
      }

      let pos = 2;
      let pad = 0;
      if (hasPad) {
        while (true) {
          if (pos >= packet.byteLength) {
            return err({
              kind: "invalid-ogg-opus",
              message: "Truncated Opus code-3 padding header",
            });
          }
          const padByte = packet[pos] ?? 0;
          pos += 1;
          if (padByte === 255) {
            pad += 254;
          } else {
            pad += padByte;
            break;
          }
        }
      }

      const remaining = packet.byteLength - pos - pad;
      if (remaining < 0) {
        return err({
          kind: "invalid-ogg-opus",
          message: "Opus code-3 padding exceeds packet bounds",
        });
      }

      if (!isVbr) {
        if (remaining % frameCount !== 0) {
          return err({
            kind: "invalid-ogg-opus",
            message: "Opus code-3 CBR payload is not divisible by frame count",
          });
        }
        const frameLen = remaining / frameCount;
        if (frameLen > MAX_OPUS_FRAME_BYTES) {
          return err({
            kind: "invalid-ogg-opus",
            message: `Opus code-3 CBR frame length ${frameLen} exceeds ${MAX_OPUS_FRAME_BYTES} bytes`,
          });
        }
      } else {
        let sumFrameLengths = 0;
        for (let i = 0; i < frameCount - 1; i++) {
          const frameLenRes = readOpusFrameLength(packet, pos);
          if (!frameLenRes.ok) return frameLenRes;
          if (frameLenRes.value.length > MAX_OPUS_FRAME_BYTES) {
            return err({
              kind: "invalid-ogg-opus",
              message: `Opus code-3 VBR frame length ${frameLenRes.value.length} exceeds ${MAX_OPUS_FRAME_BYTES} bytes`,
            });
          }
          pos = frameLenRes.value.nextPos;
          sumFrameLengths += frameLenRes.value.length;
        }
        const lastLen = packet.byteLength - pos - pad - sumFrameLengths;
        if (lastLen < 0) {
          return err({
            kind: "invalid-ogg-opus",
            message: "Opus code-3 VBR frame lengths exceed packet bounds",
          });
        }
        if (lastLen > MAX_OPUS_FRAME_BYTES) {
          return err({
            kind: "invalid-ogg-opus",
            message: `Opus code-3 VBR trailing frame length ${lastLen} exceeds ${MAX_OPUS_FRAME_BYTES} bytes`,
          });
        }
      }
      break;
    }
    default:
      return err({
        kind: "invalid-ogg-opus",
        message: `Invalid Opus TOC code ${code}`,
      });
  }

  const totalSamples = frameCount * frameSamples;
  if (totalSamples > MAX_OPUS_PACKET_SAMPLES_48K) {
    return err({
      kind: "invalid-ogg-opus",
      message: `Opus packet duration exceeds 120 ms limit (${totalSamples} samples)`,
    });
  }
  return ok(totalSamples);
}

function hasAsciiMagic(
  bytes: Uint8Array,
  offset: number,
  magic: string,
): boolean {
  if (offset + magic.length > bytes.byteLength) return false;
  for (let i = 0; i < magic.length; i++) {
    if (bytes[offset + i] !== magic.charCodeAt(i)) {
      return false;
    }
  }
  return true;
}

function concatChunks(chunks: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const chunk of chunks) {
    total += chunk.byteLength;
  }
  const out = new Uint8Array(total);
  let pos = 0;
  for (const chunk of chunks) {
    out.set(chunk, pos);
    pos += chunk.byteLength;
  }
  return out;
}

type ParsedOpusHead = {
  readonly version: 1;
  readonly channels: number;
  readonly preSkip: number;
  readonly inputSampleRate: number;
};

function validateOpusHead(
  packet: Uint8Array,
): Result<ParsedOpusHead, OggOpusError> {
  if (packet.byteLength < 19 || !hasAsciiMagic(packet, 0, "OpusHead")) {
    return err({
      kind: "invalid-ogg-opus",
      message: "First Ogg packet must be a valid OpusHead header",
    });
  }
  const version = packet[8];
  if (version !== 1) {
    return err({
      kind: "invalid-ogg-opus",
      message: `Unsupported OpusHead version: ${String(version)}`,
    });
  }
  const channels = packet[9] ?? 0;
  if (channels < 1) {
    return err({
      kind: "invalid-ogg-opus",
      message: "OpusHead channel count must be at least 1",
    });
  }
  const view = new DataView(
    packet.buffer,
    packet.byteOffset,
    packet.byteLength,
  );
  const preSkip = view.getUint16(10, true);
  const inputSampleRate = view.getUint32(12, true);
  const mappingFamily = packet[18] ?? 0;
  if (mappingFamily === 0) {
    if (packet.byteLength !== 19 || (channels !== 1 && channels !== 2)) {
      return err({
        kind: "invalid-ogg-opus",
        message: "OpusHead mapping family 0 requires 19 bytes and 1-2 channels",
      });
    }
  } else {
    const streamCount = packet[19] ?? 0;
    const coupledCount = packet[20] ?? 0;
    if (
      packet.byteLength < 21 + channels ||
      streamCount < 1 ||
      coupledCount > streamCount
    ) {
      return err({
        kind: "invalid-ogg-opus",
        message: "Invalid OpusHead channel mapping table",
      });
    }
  }
  return ok({ version: 1, channels, preSkip, inputSampleRate });
}

function validateOpusTags(packet: Uint8Array): Result<void, OggOpusError> {
  if (packet.byteLength < 16 || !hasAsciiMagic(packet, 0, "OpusTags")) {
    return err({
      kind: "invalid-ogg-opus",
      message: "Second Ogg packet must be a valid OpusTags header",
    });
  }
  const view = new DataView(
    packet.buffer,
    packet.byteOffset,
    packet.byteLength,
  );
  const vendorLen = view.getUint32(8, true);
  if (12 + vendorLen + 4 > packet.byteLength) {
    return err({
      kind: "invalid-ogg-opus",
      message: "Truncated OpusTags vendor string",
    });
  }
  const commentCount = view.getUint32(12 + vendorLen, true);
  let pos = 16 + vendorLen;
  for (let i = 0; i < commentCount; i++) {
    if (pos + 4 > packet.byteLength) {
      return err({
        kind: "invalid-ogg-opus",
        message: "Truncated OpusTags comment entry header",
      });
    }
    const commentLen = view.getUint32(pos, true);
    pos += 4;
    if (pos + commentLen > packet.byteLength) {
      return err({
        kind: "invalid-ogg-opus",
        message: "Truncated OpusTags comment payload",
      });
    }
    pos += commentLen;
  }
  return ok(undefined);
}

type LogicalStreamState = {
  expectedSeq: number;
  ended: boolean;
  inProgressChunks: Uint8Array[];
  pageCount: number;
  opusHead: ParsedOpusHead | undefined;
  tagsValidated: boolean;
  audioPacketCount: number;
  totalAudioSamples: bigint;
  pendingAudioSamples: bigint;
  granuleOrigin: bigint | undefined;
  lastAudioGranule: bigint | undefined;
};

export function parseOggOpusStream(
  bytes: Uint8Array,
): Result<OggOpusMetadata, OggOpusError> {
  if (bytes.byteLength < 27) {
    return err({
      kind: "invalid-ogg-opus",
      message: "Ogg Opus stream is empty or truncated",
    });
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const streams = new Map<number, LogicalStreamState>();
  let opusSerial: number | undefined;
  let offset = 0;
  let totalPageCount = 0;
  let seenNonBos = false;

  while (offset < bytes.byteLength) {
    if (offset + 27 > bytes.byteLength) {
      return err({
        kind: "invalid-ogg-opus",
        message: `Truncated Ogg page header at byte ${offset}`,
      });
    }
    if (!hasAsciiMagic(bytes, offset, "OggS")) {
      return err({
        kind: "invalid-ogg-opus",
        message: `Invalid OggS capture pattern at byte ${offset}`,
      });
    }
    const streamVersion = bytes[offset + 4];
    if (streamVersion !== 0) {
      return err({
        kind: "invalid-ogg-opus",
        message: `Unsupported Ogg stream version ${String(streamVersion)}`,
      });
    }

    const headerType = bytes[offset + 5] ?? 0;
    const isContinued = (headerType & 0x01) !== 0;
    const isBos = (headerType & 0x02) !== 0;
    const isEos = (headerType & 0x04) !== 0;
    const granule = view.getBigInt64(offset + 6, true);
    const serial = view.getUint32(offset + 14, true);
    const seq = view.getUint32(offset + 18, true);
    const storedCrc = view.getUint32(offset + 22, true);
    const segmentCount = bytes[offset + 26] ?? 0;

    const segTableEnd = offset + 27 + segmentCount;
    if (segTableEnd > bytes.byteLength) {
      return err({
        kind: "invalid-ogg-opus",
        message: `Truncated Ogg segment table at page ${totalPageCount}`,
      });
    }

    let bodyLength = 0;
    for (let i = 0; i < segmentCount; i++) {
      bodyLength += bytes[offset + 27 + i] ?? 0;
    }
    const pageEnd = segTableEnd + bodyLength;
    if (pageEnd > bytes.byteLength) {
      return err({
        kind: "invalid-ogg-opus",
        message: `Truncated Ogg page body at page ${totalPageCount}`,
      });
    }

    const computedCrc = computeOggPageCrc32(bytes.subarray(offset, pageEnd));
    if (computedCrc !== storedCrc) {
      return err({
        kind: "invalid-ogg-opus",
        message: `Ogg CRC-32 mismatch at page ${totalPageCount}`,
      });
    }

    let stream = streams.get(serial);
    if (isBos) {
      if (seenNonBos) {
        return err({
          kind: "invalid-ogg-opus",
          message: `BOS page appeared after non-BOS page at page ${totalPageCount}`,
        });
      }
      if (stream !== undefined || isContinued || seq !== 0) {
        return err({
          kind: "invalid-ogg-opus",
          message: `Invalid BOS page for serial ${serial} at page ${totalPageCount}`,
        });
      }
      stream = {
        expectedSeq: 0,
        ended: false,
        inProgressChunks: [],
        pageCount: 0,
        opusHead: undefined,
        tagsValidated: false,
        audioPacketCount: 0,
        totalAudioSamples: 0n,
        pendingAudioSamples: 0n,
        granuleOrigin: undefined,
        lastAudioGranule: undefined,
      };
      streams.set(serial, stream);
    } else {
      seenNonBos = true;
      if (stream === undefined || stream.ended || seq !== stream.expectedSeq) {
        return err({
          kind: "invalid-ogg-opus",
          message: `Invalid Ogg page sequence or unknown serial ${serial} at page ${totalPageCount}`,
        });
      }
      const hasInProgress = stream.inProgressChunks.length > 0;
      if (isContinued !== hasInProgress) {
        return err({
          kind: "invalid-ogg-opus",
          message: `Mismatched Ogg continuation flag at page ${totalPageCount}`,
        });
      }
    }

    const completedPackets: Uint8Array[] = [];
    let bodyCursor = segTableEnd;
    for (let i = 0; i < segmentCount; i++) {
      const lace = bytes[offset + 27 + i] ?? 0;
      if (lace > 0) {
        stream.inProgressChunks.push(
          bytes.subarray(bodyCursor, bodyCursor + lace),
        );
      }
      bodyCursor += lace;
      if (lace < 255) {
        completedPackets.push(concatChunks(stream.inProgressChunks));
        stream.inProgressChunks = [];
      }
    }

    if (stream.pageCount === 0) {
      const firstPacket = completedPackets[0];
      if (
        firstPacket !== undefined &&
        hasAsciiMagic(firstPacket, 0, "OpusHead")
      ) {
        if (opusSerial !== undefined) {
          return err({
            kind: "invalid-ogg-opus",
            message:
              "Multiple Opus logical bitstreams in one capture are unsupported",
          });
        }
        if (
          completedPackets.length !== 1 ||
          stream.inProgressChunks.length > 0
        ) {
          return err({
            kind: "invalid-ogg-opus",
            message: "Opus BOS page must contain solely the OpusHead packet",
          });
        }
        const headRes = validateOpusHead(firstPacket);
        if (!headRes.ok) return headRes;
        stream.opusHead = headRes.value;
        opusSerial = serial;
      }
    } else if (stream.opusHead !== undefined) {
      let tagsCompletedOnThisPage = false;
      let audioPacketsOnThisPage = 0;

      for (const packet of completedPackets) {
        if (!stream.tagsValidated) {
          const tagsRes = validateOpusTags(packet);
          if (!tagsRes.ok) return tagsRes;
          stream.tagsValidated = true;
          tagsCompletedOnThisPage = true;
        } else {
          if (tagsCompletedOnThisPage) {
            return err({
              kind: "invalid-ogg-opus",
              message: "Opus audio packet must not share the OpusTags page",
            });
          }
          const samplesRes = parseOpusPacketSamples(packet);
          if (!samplesRes.ok) return samplesRes;
          const pktSamples = BigInt(samplesRes.value);
          stream.audioPacketCount += 1;
          stream.totalAudioSamples += pktSamples;
          stream.pendingAudioSamples += pktSamples;
          audioPacketsOnThisPage += 1;
        }
      }

      if (tagsCompletedOnThisPage && stream.inProgressChunks.length > 0) {
        return err({
          kind: "invalid-ogg-opus",
          message: "Opus audio packet must not start on the OpusTags page",
        });
      }

      if (stream.tagsValidated && !tagsCompletedOnThisPage) {
        if (granule < 0n) {
          if (granule !== -1n) {
            return err({
              kind: "invalid-ogg-opus",
              message: `Invalid negative Ogg Opus granule position at page ${totalPageCount}`,
            });
          }
          const hasPendingPacket =
            segmentCount > 0 && stream.inProgressChunks.length > 0;
          if (audioPacketsOnThisPage > 0 || isEos || !hasPendingPacket) {
            return err({
              kind: "invalid-ogg-opus",
              message: `Ogg Opus audio page ${totalPageCount} must carry a non-negative granule position`,
            });
          }
        } else {
          if (audioPacketsOnThisPage === 0 && stream.audioPacketCount === 0) {
            return err({
              kind: "invalid-ogg-opus",
              message:
                "Audio page carries a granule position with no Opus packets",
            });
          }
          if (stream.granuleOrigin === undefined) {
            stream.granuleOrigin =
              !isEos && granule > stream.totalAudioSamples
                ? granule - stream.totalAudioSamples
                : 0n;
            const firstAdvance = granule - stream.granuleOrigin;
            if (firstAdvance > stream.totalAudioSamples) {
              return err({
                kind: "invalid-ogg-opus",
                message: "Granule position exceeds decoded Opus packet samples",
              });
            }
            if (!isEos && firstAdvance !== stream.totalAudioSamples) {
              return err({
                kind: "invalid-ogg-opus",
                message:
                  "Non-EOS Ogg Opus page granule advance must equal decoded packet samples",
              });
            }
            stream.lastAudioGranule = granule;
            stream.pendingAudioSamples = 0n;
          } else {
            const prev = stream.lastAudioGranule ?? 0n;
            const pageAdvance = granule - prev;
            if (pageAdvance < 0n) {
              return err({
                kind: "invalid-ogg-opus",
                message: `Non-monotonic Opus granule at page ${totalPageCount}`,
              });
            }
            if (pageAdvance > stream.pendingAudioSamples) {
              return err({
                kind: "invalid-ogg-opus",
                message:
                  "Granule position advance exceeds decoded Opus packet samples",
              });
            }
            if (!isEos && pageAdvance !== stream.pendingAudioSamples) {
              return err({
                kind: "invalid-ogg-opus",
                message:
                  "Non-EOS Ogg Opus page granule advance must equal decoded packet samples",
              });
            }
            stream.lastAudioGranule = granule;
            stream.pendingAudioSamples = 0n;
          }
        }
      }
    }

    stream.expectedSeq += 1;
    stream.pageCount += 1;
    if (isEos) {
      stream.ended = true;
    }

    offset = pageEnd;
    totalPageCount += 1;
  }

  for (const [, stream] of streams) {
    if (stream.inProgressChunks.length > 0) {
      return err({
        kind: "invalid-ogg-opus",
        message: "Unterminated packet at end of Ogg Opus stream",
      });
    }
  }

  if (opusSerial === undefined) {
    return err({
      kind: "invalid-ogg-opus",
      message: "Ogg stream does not contain an OpusHead logical bitstream",
    });
  }
  const opusStream = streams.get(opusSerial);
  if (
    opusStream === undefined ||
    opusStream.opusHead === undefined ||
    !opusStream.tagsValidated
  ) {
    return err({
      kind: "invalid-ogg-opus",
      message: "Ogg Opus stream must include OpusHead and OpusTags packets",
    });
  }

  if (
    opusStream.audioPacketCount < 1 ||
    opusStream.granuleOrigin === undefined ||
    opusStream.lastAudioGranule === undefined
  ) {
    return err({
      kind: "invalid-ogg-opus",
      message: "Ogg Opus stream contains no audio packets",
    });
  }

  const granuleDelta = opusStream.lastAudioGranule - opusStream.granuleOrigin;
  if (granuleDelta > opusStream.totalAudioSamples) {
    return err({
      kind: "invalid-ogg-opus",
      message: "Granule position exceeds decoded Opus packet samples",
    });
  }
  const playableSamples = granuleDelta - BigInt(opusStream.opusHead.preSkip);
  if (playableSamples <= 0n) {
    return err({
      kind: "invalid-ogg-opus",
      message: "Ogg Opus stream must have positive decoded audio duration",
    });
  }

  const durationMs = Number((playableSamples * 1000n + 24_000n) / 48_000n);
  if (durationMs <= 0) {
    return err({
      kind: "invalid-ogg-opus",
      message: "Ogg Opus stream must have positive decoded audio duration",
    });
  }

  return ok({
    version: opusStream.opusHead.version,
    channels: opusStream.opusHead.channels,
    preSkip: opusStream.opusHead.preSkip,
    inputSampleRate: opusStream.opusHead.inputSampleRate,
    pageCount: opusStream.pageCount,
    audioPacketCount: opusStream.audioPacketCount,
    totalAudioSamples: opusStream.totalAudioSamples,
    granuleOrigin: opusStream.granuleOrigin,
    finalGranule: opusStream.lastAudioGranule,
    durationMs,
  });
}
