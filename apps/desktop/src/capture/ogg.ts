import { err, ok, type Result, type TrackRole } from "@cominutes/core";

const RFC3533_OGG_CRC32_POLY = 0x04c1_1db7;

const OGG_CRC_TABLE: readonly number[] = (() => {
  const entries: number[] = [];
  for (let i = 0; i < 256; i++) {
    let r = (i << 24) >>> 0;
    for (let bit = 0; bit < 8; bit++) {
      if ((r & 0x8000_0000) !== 0) {
        r = (((r << 1) >>> 0) ^ RFC3533_OGG_CRC32_POLY) >>> 0;
      } else {
        r = (r << 1) >>> 0;
      }
    }
    entries.push(r);
  }
  return entries;
})();

const OGG_MAGIC = [0x4f, 0x67, 0x67, 0x53] as const;
const OPUS_HEAD_MAGIC = new TextEncoder().encode("OpusHead");
const OPUS_TAGS_MAGIC = new TextEncoder().encode("OpusTags");
const PLAUD_AI_BOS_MAGIC = new TextEncoder().encode("PLAUD.AI");
const DEFAULT_PRE_SKIP = 312;
const CANONICAL_SAMPLE_RATE = 48_000;
const SAMPLES_PER_FRAME = 960;
const MAX_OPUS_FRAME_BYTES = 1_275;
const MAX_OPUS_PACKET_SAMPLES = 5_760;
const MAX_SAFE_INTEGER_BIGINT = BigInt(Number.MAX_SAFE_INTEGER);

export type OggOpusError = {
  readonly kind: "invalid-ogg-opus";
  readonly message: string;
};

export type VerifiedOggOpusInfo = {
  readonly bitstreamSerial: number;
  readonly logicalStreamCount: number;
  readonly channelCount: number;
  readonly inputSampleRate: number;
  readonly preSkip: number;
  readonly pageCount: number;
  readonly audioPageCount: number;
  readonly audioPacketCount: number;
  readonly totalGranuleSamples: number;
  readonly durationMs: number;
  readonly hasEndOfStream: boolean;
  readonly trackRoleTag: TrackRole | undefined;
};

type LogicalBitstreamState = {
  readonly serial: number;
  expectedSeq: number;
  hasBos: boolean;
  isOpus: boolean;
  hasOpusTags: boolean;
  tagsStarted: boolean;
  hasPendingPacket: boolean;
  pendingPacketChunks: Uint8Array[];
  channelCount: number;
  streamCount: number;
  coupledCount: number;
  inputSampleRate: number;
  preSkip: number;
  pageCount: number;
  audioPageCount: number;
  audioPacketCount: number;
  hasSeenAudioGranule: boolean;
  initialGranuleOffset: bigint;
  lastGranule: bigint;
  hasEos: boolean;
  trackRoleTag: TrackRole | undefined;
};

export function computeOggCrc32(bytes: Uint8Array): number {
  let crc = 0;
  for (let i = 0; i < bytes.byteLength; i++) {
    const byte = bytes[i];
    if (byte === undefined) continue;
    const tableIndex = ((crc >>> 24) ^ byte) & 0xff;
    const entry = OGG_CRC_TABLE[tableIndex] ?? 0;
    crc = (((crc << 8) >>> 0) ^ entry) >>> 0;
  }
  return crc >>> 0;
}

function readUInt16LE(bytes: Uint8Array, offset: number): number {
  const b0 = bytes[offset] ?? 0;
  const b1 = bytes[offset + 1] ?? 0;
  return (b0 | (b1 << 8)) >>> 0;
}

function readUInt32LE(bytes: Uint8Array, offset: number): number {
  const b0 = bytes[offset] ?? 0;
  const b1 = bytes[offset + 1] ?? 0;
  const b2 = bytes[offset + 2] ?? 0;
  const b3 = bytes[offset + 3] ?? 0;
  return (b0 | (b1 << 8) | (b2 << 16) | (b3 << 24)) >>> 0;
}

function writeUInt16LE(
  target: Uint8Array,
  offset: number,
  value: number,
): void {
  target[offset] = value & 0xff;
  target[offset + 1] = (value >>> 8) & 0xff;
}

function writeUInt32LE(
  target: Uint8Array,
  offset: number,
  value: number,
): void {
  target[offset] = value & 0xff;
  target[offset + 1] = (value >>> 8) & 0xff;
  target[offset + 2] = (value >>> 16) & 0xff;
  target[offset + 3] = (value >>> 24) & 0xff;
}

function writeInt64LE(
  target: Uint8Array,
  offset: number,
  value: number | bigint,
): void {
  const view = new DataView(
    target.buffer,
    target.byteOffset,
    target.byteLength,
  );
  if (typeof value === "bigint") {
    view.setBigInt64(offset, value, true);
    return;
  }
  if (value < 0) {
    view.setBigInt64(offset, -1n, true);
    return;
  }
  view.setBigInt64(offset, BigInt(Math.trunc(value)), true);
}

function bytesMatchAt(
  haystack: Uint8Array,
  offset: number,
  needle: readonly number[] | Uint8Array,
): boolean {
  if (offset + needle.length > haystack.byteLength) return false;
  for (let i = 0; i < needle.length; i++) {
    if (haystack[offset + i] !== needle[i]) return false;
  }
  return true;
}

function concatUint8Arrays(chunks: readonly Uint8Array[]): Uint8Array {
  if (chunks.length === 1) {
    const first = chunks[0];
    if (first !== undefined) return first;
  }
  let total = 0;
  for (const chunk of chunks) total += chunk.byteLength;
  const out = new Uint8Array(total);
  let cursor = 0;
  for (const chunk of chunks) {
    out.set(chunk, cursor);
    cursor += chunk.byteLength;
  }
  return out;
}

function parseTrackRoleComment(value: string): TrackRole | undefined {
  switch (value) {
    case "local_mic":
    case "system_audio":
    case "plaud_mixed":
      return value;
    default:
      return undefined;
  }
}

function validateAndExtractOpusTags(
  packet: Uint8Array,
): Result<TrackRole | undefined, OggOpusError> {
  if (packet.byteLength < 16 || !bytesMatchAt(packet, 0, OPUS_TAGS_MAGIC)) {
    return err({
      kind: "invalid-ogg-opus",
      message: "Invalid OpusTags packet header",
    });
  }
  const vendorLength = readUInt32LE(packet, 8);
  const countOffset = 12 + vendorLength;
  if (countOffset + 4 > packet.byteLength) {
    return err({
      kind: "invalid-ogg-opus",
      message: "OpusTags vendor string exceeds packet length",
    });
  }
  const commentCount = readUInt32LE(packet, countOffset);
  const decoder = new TextDecoder();
  let cursor = countOffset + 4;
  let trackRole: TrackRole | undefined;
  for (let i = 0; i < commentCount; i++) {
    if (cursor + 4 > packet.byteLength) {
      return err({
        kind: "invalid-ogg-opus",
        message: "OpusTags comment header out of bounds",
      });
    }
    const len = readUInt32LE(packet, cursor);
    cursor += 4;
    if (cursor + len > packet.byteLength) {
      return err({
        kind: "invalid-ogg-opus",
        message: "OpusTags comment payload out of bounds",
      });
    }
    const comment = decoder.decode(packet.subarray(cursor, cursor + len));
    cursor += len;
    if (comment.startsWith("TRACK_ROLE=")) {
      trackRole = parseTrackRoleComment(comment.slice("TRACK_ROLE=".length));
    }
  }
  return ok(trackRole);
}

function opusFrameSamplesForConfig(config: number): number {
  if (config < 12) {
    const rem = config & 0x03;
    if (rem === 0) return 480;
    if (rem === 1) return 960;
    if (rem === 2) return 1_920;
    return 2_880;
  }
  if (config < 16) {
    return (config & 0x01) === 0 ? 480 : 960;
  }
  const rem = config & 0x03;
  if (rem === 0) return 120;
  if (rem === 1) return 240;
  if (rem === 2) return 480;
  return 960;
}

function readOpusFrameLength(
  packet: Uint8Array,
  offset: number,
  endOffset: number,
): Result<
  { readonly length: number; readonly nextOffset: number },
  OggOpusError
> {
  if (offset >= endOffset) {
    return err({
      kind: "invalid-ogg-opus",
      message: "Truncated Opus frame length coding",
    });
  }
  const b0 = packet[offset] ?? 0;
  if (b0 <= 251) {
    return ok({ length: b0, nextOffset: offset + 1 });
  }
  if (offset + 1 >= endOffset) {
    return err({
      kind: "invalid-ogg-opus",
      message: "Truncated two-byte Opus frame length coding",
    });
  }
  const b1 = packet[offset + 1] ?? 0;
  const length = b0 + 4 * b1;
  if (length > MAX_OPUS_FRAME_BYTES) {
    return err({
      kind: "invalid-ogg-opus",
      message: `Opus frame length ${length} exceeds ${MAX_OPUS_FRAME_BYTES}-byte RFC 6716 limit`,
    });
  }
  return ok({ length, nextOffset: offset + 2 });
}

function parseOpusSubPacket(
  packet: Uint8Array,
  startOffset: number,
  selfDelimiting: boolean,
): Result<
  { readonly samples: number; readonly nextOffset: number },
  OggOpusError
> {
  if (startOffset >= packet.byteLength) {
    return err({
      kind: "invalid-ogg-opus",
      message: "Opus sub-packet is truncated before TOC byte",
    });
  }
  const toc = packet[startOffset] ?? 0;
  const config = (toc >>> 3) & 0x1f;
  const code = toc & 0x03;
  const frameSamples = opusFrameSamplesForConfig(config);

  let cursor = startOffset + 1;
  let frameCount = 0;
  let nextOffset = packet.byteLength;

  if (code === 0) {
    if (selfDelimiting) {
      const lenRes = readOpusFrameLength(packet, cursor, packet.byteLength);
      if (!lenRes.ok) return lenRes;
      cursor = lenRes.value.nextOffset;
      nextOffset = cursor + lenRes.value.length;
      if (nextOffset > packet.byteLength) {
        return err({
          kind: "invalid-ogg-opus",
          message: "Self-delimiting Opus code-0 frame exceeds packet bounds",
        });
      }
    } else {
      const frameLen = packet.byteLength - cursor;
      if (frameLen > MAX_OPUS_FRAME_BYTES) {
        return err({
          kind: "invalid-ogg-opus",
          message: `Opus code-0 frame length ${frameLen} exceeds ${MAX_OPUS_FRAME_BYTES}-byte limit`,
        });
      }
      nextOffset = packet.byteLength;
    }
    frameCount = 1;
  } else if (code === 1) {
    if (selfDelimiting) {
      const lenRes = readOpusFrameLength(packet, cursor, packet.byteLength);
      if (!lenRes.ok) return lenRes;
      cursor = lenRes.value.nextOffset;
      nextOffset = cursor + lenRes.value.length * 2;
      if (nextOffset > packet.byteLength) {
        return err({
          kind: "invalid-ogg-opus",
          message: "Self-delimiting Opus code-1 frames exceed packet bounds",
        });
      }
    } else {
      const payloadLen = packet.byteLength - cursor;
      if (payloadLen % 2 !== 0) {
        return err({
          kind: "invalid-ogg-opus",
          message: "Opus code-1 packet payload length must be even",
        });
      }
      const frameLen = payloadLen / 2;
      if (frameLen > MAX_OPUS_FRAME_BYTES) {
        return err({
          kind: "invalid-ogg-opus",
          message: `Opus code-1 frame length ${frameLen} exceeds ${MAX_OPUS_FRAME_BYTES}-byte limit`,
        });
      }
      nextOffset = packet.byteLength;
    }
    frameCount = 2;
  } else if (code === 2) {
    const first = readOpusFrameLength(packet, cursor, packet.byteLength);
    if (!first.ok) return first;
    cursor = first.value.nextOffset;
    if (selfDelimiting) {
      const second = readOpusFrameLength(packet, cursor, packet.byteLength);
      if (!second.ok) return second;
      cursor = second.value.nextOffset;
      nextOffset = cursor + first.value.length + second.value.length;
      if (nextOffset > packet.byteLength) {
        return err({
          kind: "invalid-ogg-opus",
          message: "Self-delimiting Opus code-2 frames exceed packet bounds",
        });
      }
    } else {
      const secondLen = packet.byteLength - cursor - first.value.length;
      if (secondLen < 0) {
        return err({
          kind: "invalid-ogg-opus",
          message: "Opus code-2 first frame length exceeds packet bounds",
        });
      }
      if (secondLen > MAX_OPUS_FRAME_BYTES) {
        return err({
          kind: "invalid-ogg-opus",
          message: `Opus code-2 second frame length ${secondLen} exceeds ${MAX_OPUS_FRAME_BYTES}-byte limit`,
        });
      }
      nextOffset = packet.byteLength;
    }
    frameCount = 2;
  } else {
    if (cursor >= packet.byteLength) {
      return err({
        kind: "invalid-ogg-opus",
        message: "Opus code-3 packet is missing frame count byte",
      });
    }
    const frameCountByte = packet[cursor] ?? 0;
    cursor += 1;
    const isVbr = (frameCountByte & 0x80) !== 0;
    const hasPadding = (frameCountByte & 0x40) !== 0;
    frameCount = frameCountByte & 0x3f;
    if (frameCount < 1 || frameCount > 48) {
      return err({
        kind: "invalid-ogg-opus",
        message: `Opus code-3 frame count ${frameCount} is outside RFC 6716 bounds 1..48`,
      });
    }

    let paddingBytes = 0;
    if (hasPadding) {
      while (true) {
        if (cursor >= packet.byteLength) {
          return err({
            kind: "invalid-ogg-opus",
            message: "Truncated Opus code-3 padding indicator",
          });
        }
        const padByte = packet[cursor] ?? 0;
        cursor += 1;
        if (padByte === 255) {
          paddingBytes += 254;
        } else {
          paddingBytes += padByte;
          break;
        }
        if (paddingBytes > packet.byteLength - cursor) {
          return err({
            kind: "invalid-ogg-opus",
            message: "Opus code-3 padding length exceeds packet payload",
          });
        }
      }
    }

    if (selfDelimiting) {
      if (!isVbr) {
        const lenRes = readOpusFrameLength(packet, cursor, packet.byteLength);
        if (!lenRes.ok) return lenRes;
        cursor = lenRes.value.nextOffset;
        nextOffset = cursor + lenRes.value.length * frameCount + paddingBytes;
        if (nextOffset > packet.byteLength) {
          return err({
            kind: "invalid-ogg-opus",
            message:
              "Self-delimiting Opus code-3 CBR payload exceeds packet bounds",
          });
        }
      } else {
        let totalFrameBytes = 0;
        for (let i = 0; i < frameCount; i++) {
          const parsed = readOpusFrameLength(packet, cursor, packet.byteLength);
          if (!parsed.ok) return parsed;
          cursor = parsed.value.nextOffset;
          totalFrameBytes += parsed.value.length;
        }
        nextOffset = cursor + totalFrameBytes + paddingBytes;
        if (nextOffset > packet.byteLength) {
          return err({
            kind: "invalid-ogg-opus",
            message:
              "Self-delimiting Opus code-3 VBR payload exceeds packet bounds",
          });
        }
      }
    } else {
      const payloadEnd = packet.byteLength - paddingBytes;
      if (payloadEnd < cursor) {
        return err({
          kind: "invalid-ogg-opus",
          message: "Opus code-3 padding exceeds packet payload",
        });
      }
      if (!isVbr) {
        const rem = payloadEnd - cursor;
        if (rem % frameCount !== 0) {
          return err({
            kind: "invalid-ogg-opus",
            message: "Opus code-3 CBR payload is not divisible by frame count",
          });
        }
        const frameLen = rem / frameCount;
        if (frameLen > MAX_OPUS_FRAME_BYTES) {
          return err({
            kind: "invalid-ogg-opus",
            message: `Opus code-3 CBR frame length ${frameLen} exceeds ${MAX_OPUS_FRAME_BYTES}-byte limit`,
          });
        }
      } else {
        let explicitBytes = 0;
        for (let i = 0; i < frameCount - 1; i++) {
          const parsed = readOpusFrameLength(packet, cursor, payloadEnd);
          if (!parsed.ok) return parsed;
          cursor = parsed.value.nextOffset;
          explicitBytes += parsed.value.length;
        }
        const trailingLen = payloadEnd - cursor - explicitBytes;
        if (trailingLen < 0) {
          return err({
            kind: "invalid-ogg-opus",
            message: "Opus code-3 VBR frame lengths exceed packet payload",
          });
        }
        if (trailingLen > MAX_OPUS_FRAME_BYTES) {
          return err({
            kind: "invalid-ogg-opus",
            message: `Opus code-3 trailing VBR frame length ${trailingLen} exceeds ${MAX_OPUS_FRAME_BYTES}-byte limit`,
          });
        }
      }
      nextOffset = packet.byteLength;
    }
  }

  const totalSamples = frameCount * frameSamples;
  if (totalSamples <= 0 || totalSamples > MAX_OPUS_PACKET_SAMPLES) {
    return err({
      kind: "invalid-ogg-opus",
      message: `Opus packet duration ${totalSamples} samples exceeds RFC 6716 120 ms limit`,
    });
  }
  return ok({ samples: totalSamples, nextOffset });
}

export function validateOpusPacketAndCountSamples(
  packet: Uint8Array,
  streamCount = 1,
): Result<number, OggOpusError> {
  if (packet.byteLength < 1) {
    return err({
      kind: "invalid-ogg-opus",
      message: "Opus audio packet must not be empty",
    });
  }
  if (!Number.isInteger(streamCount) || streamCount < 1 || streamCount > 255) {
    return err({
      kind: "invalid-ogg-opus",
      message: `Invalid Opus stream count ${streamCount}`,
    });
  }

  let offset = 0;
  let packetSamples = 0;
  for (let streamIdx = 0; streamIdx < streamCount; streamIdx++) {
    const isSelfDelimiting = streamIdx < streamCount - 1;
    const subRes = parseOpusSubPacket(packet, offset, isSelfDelimiting);
    if (!subRes.ok) return subRes;
    if (streamIdx === 0) {
      packetSamples = subRes.value.samples;
    } else if (subRes.value.samples !== packetSamples) {
      return err({
        kind: "invalid-ogg-opus",
        message:
          "Multistream Opus sub-packets must share identical sample duration",
      });
    }
    offset = subRes.value.nextOffset;
  }

  if (offset !== packet.byteLength) {
    return err({
      kind: "invalid-ogg-opus",
      message: "Multistream Opus packet contains trailing unconsumed bytes",
    });
  }
  return ok(packetSamples);
}

function collectPagePackets(
  stream: LogicalBitstreamState,
  bytes: Uint8Array,
  segTableStart: number,
  segmentCount: number,
  bodyStart: number,
): readonly Uint8Array[] {
  const completed: Uint8Array[] = [];
  let bodyCursor = bodyStart;
  let lastSegLen = 0;
  for (let i = 0; i < segmentCount; i++) {
    const segLen = bytes[segTableStart + i] ?? 0;
    lastSegLen = segLen;
    if (segLen > 0) {
      stream.pendingPacketChunks.push(
        bytes.subarray(bodyCursor, bodyCursor + segLen),
      );
      bodyCursor += segLen;
    }
    if (segLen < 255) {
      completed.push(concatUint8Arrays(stream.pendingPacketChunks));
      stream.pendingPacketChunks = [];
    }
  }
  stream.hasPendingPacket = segmentCount > 0 && lastSegLen === 255;
  return completed;
}

export function verifyOggOpusBytes(
  bytes: Uint8Array,
): Result<VerifiedOggOpusInfo, OggOpusError> {
  if (bytes.byteLength < 27) {
    return err({
      kind: "invalid-ogg-opus",
      message: "Ogg Opus payload is shorter than minimum page header",
    });
  }

  let offset = 0;
  let totalPages = 0;
  const streams = new Map<number, LogicalBitstreamState>();
  const dataView = new DataView(
    bytes.buffer,
    bytes.byteOffset,
    bytes.byteLength,
  );

  while (offset < bytes.byteLength) {
    if (bytes.byteLength - offset < 27) {
      return err({
        kind: "invalid-ogg-opus",
        message: `Truncated Ogg page header at byte ${offset}`,
      });
    }
    if (!bytesMatchAt(bytes, offset, OGG_MAGIC)) {
      return err({
        kind: "invalid-ogg-opus",
        message: `Missing OggS capture pattern at byte ${offset}`,
      });
    }
    const version = bytes[offset + 4];
    if (version !== 0) {
      return err({
        kind: "invalid-ogg-opus",
        message: `Unsupported Ogg version ${String(version)}`,
      });
    }

    const headerType = bytes[offset + 5] ?? 0;
    const isCont = (headerType & 0x01) !== 0;
    const isBos = (headerType & 0x02) !== 0;
    const isEos = (headerType & 0x04) !== 0;
    const granule = dataView.getBigInt64(offset + 6, true);
    const sentinelGranule = granule === -1n;
    const serial = readUInt32LE(bytes, offset + 14);
    const sequence = readUInt32LE(bytes, offset + 18);
    const storedCrc = readUInt32LE(bytes, offset + 22);
    const segmentCount = bytes[offset + 26] ?? 0;

    const segTableStart = offset + 27;
    const bodyStart = segTableStart + segmentCount;
    if (bodyStart > bytes.byteLength) {
      return err({
        kind: "invalid-ogg-opus",
        message: `Truncated Ogg segment table at byte ${offset}`,
      });
    }

    let bodyLength = 0;
    for (let i = 0; i < segmentCount; i++) {
      bodyLength += bytes[segTableStart + i] ?? 0;
    }
    const pageEnd = bodyStart + bodyLength;
    if (pageEnd > bytes.byteLength) {
      return err({
        kind: "invalid-ogg-opus",
        message: `Truncated Ogg page payload at byte ${offset}`,
      });
    }

    const crcView = new Uint8Array(pageEnd - offset);
    crcView.set(bytes.subarray(offset, pageEnd), 0);
    crcView[22] = 0;
    crcView[23] = 0;
    crcView[24] = 0;
    crcView[25] = 0;
    const actualCrc = computeOggCrc32(crcView);
    if (actualCrc !== storedCrc) {
      return err({
        kind: "invalid-ogg-opus",
        message: `Ogg page ${sequence} (serial ${serial}) failed CRC-32 verification`,
      });
    }

    let stream = streams.get(serial);
    if (stream === undefined) {
      if (!isBos) {
        return err({
          kind: "invalid-ogg-opus",
          message: `Logical bitstream ${serial} missing BOS flag on first page`,
        });
      }
      if (isCont) {
        return err({
          kind: "invalid-ogg-opus",
          message: `Logical bitstream ${serial} cannot set continuation flag on BOS page`,
        });
      }
      if (sequence !== 0) {
        return err({
          kind: "invalid-ogg-opus",
          message: `Logical bitstream ${serial} must start at sequence 0`,
        });
      }
      stream = {
        serial,
        expectedSeq: 0,
        hasBos: true,
        isOpus: false,
        hasOpusTags: false,
        tagsStarted: false,
        hasPendingPacket: false,
        pendingPacketChunks: [],
        channelCount: 0,
        streamCount: 1,
        coupledCount: 0,
        inputSampleRate: 0,
        preSkip: 0,
        pageCount: 0,
        audioPageCount: 0,
        audioPacketCount: 0,
        hasSeenAudioGranule: false,
        initialGranuleOffset: 0n,
        lastGranule: 0n,
        hasEos: false,
        trackRoleTag: undefined,
      };
      streams.set(serial, stream);

      const firstPacket = bytes.subarray(bodyStart, pageEnd);
      if (bytesMatchAt(firstPacket, 0, OPUS_HEAD_MAGIC)) {
        const bosPackets = collectPagePackets(
          stream,
          bytes,
          segTableStart,
          segmentCount,
          bodyStart,
        );
        if (
          bosPackets.length !== 1 ||
          stream.hasPendingPacket ||
          sentinelGranule ||
          granule !== 0n
        ) {
          return err({
            kind: "invalid-ogg-opus",
            message: `OpusHead BOS page (serial ${serial}) must hold one complete packet at granule 0`,
          });
        }
        const headPkt = bosPackets[0];
        if (headPkt === undefined || headPkt.byteLength < 19) {
          return err({
            kind: "invalid-ogg-opus",
            message: `OpusHead packet (serial ${serial}) is shorter than 19 bytes`,
          });
        }
        if (headPkt[8] !== 1) {
          return err({
            kind: "invalid-ogg-opus",
            message: "Unsupported OpusHead version",
          });
        }
        const channels = headPkt[9] ?? 0;
        if (channels < 1 || channels > 255) {
          return err({
            kind: "invalid-ogg-opus",
            message: "OpusHead channel count must be between 1 and 255",
          });
        }
        const mappingFamily = headPkt[18] ?? 0;
        let streamCount = 1;
        let coupledCount = channels === 2 ? 1 : 0;
        if (mappingFamily === 0) {
          if (channels > 2) {
            return err({
              kind: "invalid-ogg-opus",
              message: "OpusHead mapping family 0 supports at most 2 channels",
            });
          }
          if (headPkt.byteLength !== 19) {
            return err({
              kind: "invalid-ogg-opus",
              message: "OpusHead mapping family 0 must be exactly 19 bytes",
            });
          }
        } else {
          if (mappingFamily === 1 && channels > 8) {
            return err({
              kind: "invalid-ogg-opus",
              message: "OpusHead mapping family 1 supports at most 8 channels",
            });
          }
          if (headPkt.byteLength !== 21 + channels) {
            return err({
              kind: "invalid-ogg-opus",
              message: `OpusHead channel mapping table must be ${21 + channels} bytes`,
            });
          }
          streamCount = headPkt[19] ?? 0;
          coupledCount = headPkt[20] ?? 0;
          if (streamCount < 1) {
            return err({
              kind: "invalid-ogg-opus",
              message: "OpusHead stream count must be at least 1",
            });
          }
          if (coupledCount > streamCount || streamCount + coupledCount > 255) {
            return err({
              kind: "invalid-ogg-opus",
              message:
                "OpusHead coupled stream count is out of RFC 7845 bounds",
            });
          }
          const maxMapped = streamCount + coupledCount;
          for (let ch = 0; ch < channels; ch++) {
            const mapped = headPkt[21 + ch] ?? 0;
            if (mapped >= maxMapped && mapped !== 255) {
              return err({
                kind: "invalid-ogg-opus",
                message: `OpusHead channel mapping index ${mapped} exceeds ${maxMapped - 1}`,
              });
            }
          }
        }
        stream.isOpus = true;
        stream.channelCount = channels;
        stream.streamCount = streamCount;
        stream.coupledCount = coupledCount;
        stream.preSkip = readUInt16LE(headPkt, 10);
        stream.inputSampleRate = readUInt32LE(headPkt, 12);
      }
    } else {
      if (stream.hasEos) {
        return err({
          kind: "invalid-ogg-opus",
          message: `Unexpected Ogg page after EOS on logical bitstream ${serial}`,
        });
      }
      if (isBos) {
        return err({
          kind: "invalid-ogg-opus",
          message: `Duplicate BOS flag on logical bitstream ${serial}`,
        });
      }
      if (sequence !== stream.expectedSeq) {
        return err({
          kind: "invalid-ogg-opus",
          message: `Expected Ogg page sequence ${stream.expectedSeq} for serial ${serial}, found ${sequence}`,
        });
      }

      if (stream.isOpus) {
        if (!stream.hasOpusTags) {
          if (!stream.tagsStarted) {
            if (isCont) {
              return err({
                kind: "invalid-ogg-opus",
                message: `OpusTags start page (serial ${serial}) cannot set continuation flag`,
              });
            }
            if (segmentCount === 0) {
              return err({
                kind: "invalid-ogg-opus",
                message: `OpusTags page (serial ${serial}) must not be empty`,
              });
            }
            stream.tagsStarted = true;
          } else if (!isCont) {
            return err({
              kind: "invalid-ogg-opus",
              message: `Continued OpusTags page (serial ${serial}) missing continuation flag`,
            });
          }

          const completed = collectPagePackets(
            stream,
            bytes,
            segTableStart,
            segmentCount,
            bodyStart,
          );
          if (stream.hasPendingPacket) {
            if (completed.length > 0 || !sentinelGranule) {
              return err({
                kind: "invalid-ogg-opus",
                message: `Continued OpusTags page (serial ${serial}) must use sentinel granule and no extra packets`,
              });
            }
          } else {
            if (completed.length !== 1 || sentinelGranule || granule !== 0n) {
              return err({
                kind: "invalid-ogg-opus",
                message: `OpusTags page (serial ${serial}) must end cleanly at granule 0 with one packet`,
              });
            }
            const tagsPacket = completed[0];
            if (tagsPacket === undefined) {
              return err({
                kind: "invalid-ogg-opus",
                message: `Opus logical bitstream ${serial} missing OpusTags header packet`,
              });
            }
            const tagsRes = validateAndExtractOpusTags(tagsPacket);
            if (!tagsRes.ok) return tagsRes;
            stream.hasOpusTags = true;
            stream.trackRoleTag = tagsRes.value;
          }
        } else {
          if (isCont !== stream.hasPendingPacket) {
            return err({
              kind: "invalid-ogg-opus",
              message: `Ogg continuation flag mismatch on Opus page ${sequence} (serial ${serial})`,
            });
          }
          if (segmentCount === 0) {
            if (!isEos) {
              return err({
                kind: "invalid-ogg-opus",
                message: `Empty 0-segment non-EOS Ogg page ${sequence} on Opus bitstream ${serial}`,
              });
            }
            if (!sentinelGranule && granule !== stream.lastGranule) {
              return err({
                kind: "invalid-ogg-opus",
                message: `Empty EOS page ${sequence} changed granule position on Opus bitstream ${serial}`,
              });
            }
          } else {
            const hadPendingBeforePage = stream.hasPendingPacket;
            const completedPackets = collectPagePackets(
              stream,
              bytes,
              segTableStart,
              segmentCount,
              bodyStart,
            );
            const isZeroByteEosTerminator =
              isEos &&
              !hadPendingBeforePage &&
              !stream.hasPendingPacket &&
              segmentCount === 1 &&
              stream.audioPacketCount >= 1 &&
              completedPackets.length === 1 &&
              completedPackets[0]?.byteLength === 0;

            if (isZeroByteEosTerminator) {
              if (sentinelGranule || granule !== stream.lastGranule) {
                return err({
                  kind: "invalid-ogg-opus",
                  message: `0-byte EOS marker page ${sequence} (serial ${serial}) must match previous granule position ${stream.lastGranule}`,
                });
              }
            } else {
              let pagePacketSamples = 0;
              for (const pkt of completedPackets) {
                const pktSamples = validateOpusPacketAndCountSamples(
                  pkt,
                  stream.streamCount,
                );
                if (!pktSamples.ok) return pktSamples;
                pagePacketSamples += pktSamples.value;
              }

              if (completedPackets.length === 0) {
                if (!isEos && !sentinelGranule) {
                  return err({
                    kind: "invalid-ogg-opus",
                    message: `Opus page ${sequence} (serial ${serial}) with no completed packets must use -1 granule`,
                  });
                }
              } else {
                if (sentinelGranule) {
                  return err({
                    kind: "invalid-ogg-opus",
                    message: `Opus page ${sequence} (serial ${serial}) has completed packets with -1 granule`,
                  });
                }
                if (granule < 0n) {
                  return err({
                    kind: "invalid-ogg-opus",
                    message: `Opus page ${sequence} (serial ${serial}) has negative non-sentinel granule ${granule}`,
                  });
                }
                const pagePacketSamplesBig = BigInt(pagePacketSamples);
                if (!stream.hasSeenAudioGranule) {
                  if (!isEos) {
                    if (granule < pagePacketSamplesBig) {
                      return err({
                        kind: "invalid-ogg-opus",
                        message: `First non-EOS Opus page ${sequence} (serial ${serial}) granule ${granule} is smaller than packet samples ${pagePacketSamples}`,
                      });
                    }
                    stream.initialGranuleOffset =
                      granule - pagePacketSamplesBig;
                  } else {
                    stream.initialGranuleOffset =
                      granule >= pagePacketSamplesBig
                        ? granule - pagePacketSamplesBig
                        : 0n;
                  }
                  stream.hasSeenAudioGranule = true;
                  stream.lastGranule = granule;
                } else {
                  if (granule < stream.lastGranule) {
                    return err({
                      kind: "invalid-ogg-opus",
                      message: `Non-monotonic granule position on Opus page ${sequence} (serial ${serial})`,
                    });
                  }
                  const pageAdvance = granule - stream.lastGranule;
                  if (!isEos) {
                    if (pageAdvance !== pagePacketSamplesBig) {
                      return err({
                        kind: "invalid-ogg-opus",
                        message: `Non-EOS Opus page ${sequence} (serial ${serial}) granule advance ${pageAdvance} does not match packet samples ${pagePacketSamples}`,
                      });
                    }
                  } else if (pageAdvance > pagePacketSamplesBig) {
                    return err({
                      kind: "invalid-ogg-opus",
                      message: `EOS Opus page ${sequence} (serial ${serial}) granule advance ${pageAdvance} exceeds packet samples ${pagePacketSamples}`,
                    });
                  }
                  stream.lastGranule = granule;
                }

                stream.audioPageCount += 1;
                stream.audioPacketCount += completedPackets.length;
              }
            }
          }

          if (isEos && stream.hasPendingPacket) {
            return err({
              kind: "invalid-ogg-opus",
              message: `Truncated Opus packet spanning past EOS on bitstream ${serial}`,
            });
          }
        }
      }
    }

    stream.expectedSeq += 1;
    stream.pageCount += 1;
    if (isEos) {
      stream.hasEos = true;
    }
    totalPages += 1;
    offset = pageEnd;
  }

  const opusStreams: LogicalBitstreamState[] = [];
  for (const candidate of streams.values()) {
    if (candidate.isOpus) {
      opusStreams.push(candidate);
    }
  }

  if (opusStreams.length === 0) {
    return err({
      kind: "invalid-ogg-opus",
      message: "Ogg container does not contain an OpusHead logical bitstream",
    });
  }

  for (const opus of opusStreams) {
    if (!opus.hasOpusTags) {
      return err({
        kind: "invalid-ogg-opus",
        message: `Opus logical bitstream ${opus.serial} missing OpusTags header`,
      });
    }
    if (opus.audioPageCount === 0 || opus.audioPacketCount === 0) {
      return err({
        kind: "invalid-ogg-opus",
        message: `Opus logical bitstream ${opus.serial} contains zero audio packets`,
      });
    }
    if (!opus.hasEos) {
      return err({
        kind: "invalid-ogg-opus",
        message: `Opus logical bitstream ${opus.serial} is truncated (missing EOS flag)`,
      });
    }
    if (opus.hasPendingPacket) {
      return err({
        kind: "invalid-ogg-opus",
        message: `Opus logical bitstream ${opus.serial} ends with an incomplete packet`,
      });
    }
    const preSkipBig = BigInt(opus.preSkip);
    const totalGranuleSpan = opus.lastGranule - opus.initialGranuleOffset;
    const streamAudioSamples =
      totalGranuleSpan > preSkipBig ? totalGranuleSpan - preSkipBig : 0n;
    if (streamAudioSamples === 0n) {
      return err({
        kind: "invalid-ogg-opus",
        message: `Opus logical bitstream ${opus.serial} has zero decoded audio samples`,
      });
    }
    if (streamAudioSamples > MAX_SAFE_INTEGER_BIGINT) {
      return err({
        kind: "invalid-ogg-opus",
        message: `Opus logical bitstream ${opus.serial} sample count exceeds safe integer range`,
      });
    }
  }

  const primaryOpus = opusStreams[0];
  if (primaryOpus === undefined) {
    return err({
      kind: "invalid-ogg-opus",
      message: "Ogg container does not contain an OpusHead logical bitstream",
    });
  }
  const audioSamplesBig =
    primaryOpus.lastGranule -
    primaryOpus.initialGranuleOffset -
    BigInt(primaryOpus.preSkip);
  const durationMsBig = (audioSamplesBig * 1_000n + 24_000n) / 48_000n;
  if (
    audioSamplesBig > MAX_SAFE_INTEGER_BIGINT ||
    durationMsBig > MAX_SAFE_INTEGER_BIGINT
  ) {
    return err({
      kind: "invalid-ogg-opus",
      message: `Opus logical bitstream ${primaryOpus.serial} duration exceeds safe integer range`,
    });
  }
  const audioSamples = Number(audioSamplesBig);
  const durationMs = Math.max(1, Number(durationMsBig));

  return ok({
    bitstreamSerial: primaryOpus.serial,
    logicalStreamCount: streams.size,
    channelCount: primaryOpus.channelCount,
    inputSampleRate: primaryOpus.inputSampleRate,
    preSkip: primaryOpus.preSkip,
    pageCount: totalPages,
    audioPageCount: primaryOpus.audioPageCount,
    audioPacketCount: primaryOpus.audioPacketCount,
    totalGranuleSamples: audioSamples,
    durationMs,
    hasEndOfStream: primaryOpus.hasEos,
    trackRoleTag: primaryOpus.trackRoleTag,
  });
}

export type NormalizedPlaudOgg = {
  readonly bytes: Uint8Array;
  readonly info: VerifiedOggOpusInfo;
  readonly sealedMissingEos: boolean;
};

type ScannedBitstreamState = {
  expectedSeq: number;
  hasEos: boolean;
  hasPendingPacket: boolean;
  lastPageOffset: number;
  lastPageEnd: number;
  lastHeaderType: number;
};

function firstPacketLengthOnPage(
  bytes: Uint8Array,
  segTableStart: number,
  segmentCount: number,
): number {
  let length = 0;
  for (let i = 0; i < segmentCount; i++) {
    const seg = bytes[segTableStart + i] ?? 0;
    length += seg;
    if (seg < 255) {
      break;
    }
  }
  return length;
}

export function normalizePlaudOggBytes(
  bytes: Uint8Array,
): Result<NormalizedPlaudOgg, OggOpusError> {
  if (bytes.byteLength < 27) {
    return err({
      kind: "invalid-ogg-opus",
      message: "Ogg Opus payload is shorter than minimum page header",
    });
  }

  let offset = 0;
  let hasPlaudAiSidecar = false;
  let scanFramingValid = true;
  const scannedStreams = new Map<number, ScannedBitstreamState>();

  while (offset < bytes.byteLength) {
    if (bytes.byteLength - offset < 27) {
      scanFramingValid = false;
      break;
    }
    if (!bytesMatchAt(bytes, offset, OGG_MAGIC) || bytes[offset + 4] !== 0) {
      scanFramingValid = false;
      break;
    }

    const headerType = bytes[offset + 5] ?? 0;
    const isCont = (headerType & 0x01) !== 0;
    const isBos = (headerType & 0x02) !== 0;
    const isEos = (headerType & 0x04) !== 0;
    const serial = readUInt32LE(bytes, offset + 14);
    const sequence = readUInt32LE(bytes, offset + 18);
    const storedCrc = readUInt32LE(bytes, offset + 22);
    const segmentCount = bytes[offset + 26] ?? 0;

    const segTableStart = offset + 27;
    const bodyStart = segTableStart + segmentCount;
    if (bodyStart > bytes.byteLength) {
      scanFramingValid = false;
      break;
    }

    let bodyLength = 0;
    for (let i = 0; i < segmentCount; i++) {
      bodyLength += bytes[segTableStart + i] ?? 0;
    }
    const pageEnd = bodyStart + bodyLength;
    if (pageEnd > bytes.byteLength) {
      scanFramingValid = false;
      break;
    }

    const crcView = new Uint8Array(pageEnd - offset);
    crcView.set(bytes.subarray(offset, pageEnd), 0);
    crcView[22] = 0;
    crcView[23] = 0;
    crcView[24] = 0;
    crcView[25] = 0;
    if (computeOggCrc32(crcView) !== storedCrc) {
      scanFramingValid = false;
      break;
    }

    const existing = scannedStreams.get(serial);
    if (existing === undefined) {
      if (!isBos || isCont || sequence !== 0) {
        scanFramingValid = false;
        break;
      }
      const firstPacketLen = firstPacketLengthOnPage(
        bytes,
        segTableStart,
        segmentCount,
      );
      const firstPacket = bytes.subarray(bodyStart, bodyStart + firstPacketLen);
      if (
        !bytesMatchAt(firstPacket, 0, OPUS_HEAD_MAGIC) &&
        bytesMatchAt(firstPacket, 0, PLAUD_AI_BOS_MAGIC)
      ) {
        hasPlaudAiSidecar = true;
      }
      const endsWithContinuation =
        segmentCount > 0 &&
        (bytes[segTableStart + segmentCount - 1] ?? 0) === 255;
      scannedStreams.set(serial, {
        expectedSeq: 1,
        hasEos: isEos,
        hasPendingPacket: endsWithContinuation,
        lastPageOffset: offset,
        lastPageEnd: pageEnd,
        lastHeaderType: headerType,
      });
    } else {
      if (
        existing.hasEos ||
        isBos ||
        sequence !== existing.expectedSeq ||
        isCont !== existing.hasPendingPacket
      ) {
        scanFramingValid = false;
        break;
      }
      const nextPending =
        segmentCount > 0
          ? (bytes[segTableStart + segmentCount - 1] ?? 0) === 255
          : existing.hasPendingPacket;
      existing.expectedSeq += 1;
      existing.hasEos = isEos;
      existing.hasPendingPacket = nextPending;
      existing.lastPageOffset = offset;
      existing.lastPageEnd = pageEnd;
      existing.lastHeaderType = headerType;
    }

    offset = pageEnd;
  }

  if (!scanFramingValid || offset !== bytes.byteLength) {
    const strictRes = verifyOggOpusBytes(bytes);
    if (!strictRes.ok) return strictRes;
    return err({
      kind: "invalid-ogg-opus",
      message:
        "Ogg logical bitstream has invalid RFC 3533 framing or continuation flags",
    });
  }

  if (!hasPlaudAiSidecar) {
    const strictRes = verifyOggOpusBytes(bytes);
    if (!strictRes.ok) return strictRes;
    return ok({
      bytes,
      info: strictRes.value,
      sealedMissingEos: false,
    });
  }

  const unsealedStreams: ScannedBitstreamState[] = [];
  for (const [serial, state] of scannedStreams.entries()) {
    if (state.hasPendingPacket) {
      return err({
        kind: "invalid-ogg-opus",
        message: `Logical bitstream ${serial} ends with an unterminated Ogg packet`,
      });
    }
    if ((state.lastHeaderType & 0x04) === 0) {
      unsealedStreams.push(state);
    }
  }

  if (unsealedStreams.length === 0) {
    const strictRes = verifyOggOpusBytes(bytes);
    if (!strictRes.ok) return strictRes;
    return ok({
      bytes,
      info: strictRes.value,
      sealedMissingEos: false,
    });
  }

  const sealedBytes = new Uint8Array(bytes);
  for (const state of unsealedStreams) {
    sealedBytes[state.lastPageOffset + 5] =
      (sealedBytes[state.lastPageOffset + 5] ?? 0) | 0x04;
    sealedBytes[state.lastPageOffset + 22] = 0;
    sealedBytes[state.lastPageOffset + 23] = 0;
    sealedBytes[state.lastPageOffset + 24] = 0;
    sealedBytes[state.lastPageOffset + 25] = 0;
    const recomputedCrc = computeOggCrc32(
      sealedBytes.subarray(state.lastPageOffset, state.lastPageEnd),
    );
    writeUInt32LE(sealedBytes, state.lastPageOffset + 22, recomputedCrc);
  }

  const verifiedSealed = verifyOggOpusBytes(sealedBytes);
  if (!verifiedSealed.ok) {
    return verifiedSealed;
  }

  return ok({
    bytes: sealedBytes,
    info: verifiedSealed.value,
    sealedMissingEos: true,
  });
}

export function serializeOggPage(input: {
  readonly headerType: number;
  readonly granulePosition: number | bigint;
  readonly bitstreamSerial: number;
  readonly pageSequence: number;
  readonly packets: readonly Uint8Array[];
}): Uint8Array {
  const segments: number[] = [];
  let bodyLength = 0;
  for (const packet of input.packets) {
    let remaining = packet.byteLength;
    while (remaining >= 255) {
      segments.push(255);
      remaining -= 255;
    }
    segments.push(remaining);
    bodyLength += packet.byteLength;
  }

  const page = new Uint8Array(27 + segments.length + bodyLength);
  page[0] = 0x4f;
  page[1] = 0x67;
  page[2] = 0x67;
  page[3] = 0x53;
  page[4] = 0x00;
  page[5] = input.headerType;
  writeInt64LE(page, 6, input.granulePosition);
  writeUInt32LE(page, 14, input.bitstreamSerial);
  writeUInt32LE(page, 18, input.pageSequence);
  writeUInt32LE(page, 22, 0);
  page[26] = segments.length;
  for (let i = 0; i < segments.length; i++) {
    page[27 + i] = segments[i] ?? 0;
  }
  let cursor = 27 + segments.length;
  for (const packet of input.packets) {
    page.set(packet, cursor);
    cursor += packet.byteLength;
  }
  const crc = computeOggCrc32(page);
  writeUInt32LE(page, 22, crc);
  return page;
}

function makeOpusHeadPacket(channelCount: 1 | 2): Uint8Array {
  const packet = new Uint8Array(19);
  packet.set(OPUS_HEAD_MAGIC, 0);
  packet[8] = 1;
  packet[9] = channelCount;
  writeUInt16LE(packet, 10, DEFAULT_PRE_SKIP);
  writeUInt32LE(packet, 12, CANONICAL_SAMPLE_RATE);
  writeUInt16LE(packet, 16, 0);
  packet[18] = 0;
  return packet;
}

function makeOpusTagsPacket(trackRole: TrackRole): Uint8Array {
  const encoder = new TextEncoder();
  const vendor = encoder.encode("CoMinutes desktop");
  const comments = [
    encoder.encode(`TRACK_ROLE=${trackRole}`),
    encoder.encode(`SAMPLE_RATE=${CANONICAL_SAMPLE_RATE}`),
  ];
  let total = 8 + 4 + vendor.byteLength + 4;
  for (const c of comments) {
    total += 4 + c.byteLength;
  }
  const packet = new Uint8Array(total);
  packet.set(OPUS_TAGS_MAGIC, 0);
  writeUInt32LE(packet, 8, vendor.byteLength);
  packet.set(vendor, 12);
  let cursor = 12 + vendor.byteLength;
  writeUInt32LE(packet, cursor, comments.length);
  cursor += 4;
  for (const c of comments) {
    writeUInt32LE(packet, cursor, c.byteLength);
    cursor += 4;
    packet.set(c, cursor);
    cursor += c.byteLength;
  }
  return packet;
}

function concatPages(pages: readonly Uint8Array[]): Uint8Array {
  const totalLength = pages.reduce((sum, p) => sum + p.byteLength, 0);
  const combined = new Uint8Array(totalLength);
  let offset = 0;
  for (const page of pages) {
    combined.set(page, offset);
    offset += page.byteLength;
  }
  return combined;
}

export function buildOggOpusFromPackets(options: {
  readonly trackRole: TrackRole;
  readonly channelCount: 1 | 2;
  readonly packets: readonly Uint8Array[];
  readonly totalAudioFrames?: number;
  readonly serial?: number;
}): Uint8Array {
  const serial =
    options.serial ??
    (options.trackRole === "local_mic"
      ? 0x434d_0001
      : options.trackRole === "system_audio"
        ? 0x434d_0002
        : 0x434d_0003);

  const pages: Uint8Array[] = [
    serializeOggPage({
      headerType: 0x02,
      granulePosition: 0,
      bitstreamSerial: serial,
      pageSequence: 0,
      packets: [makeOpusHeadPacket(options.channelCount)],
    }),
    serializeOggPage({
      headerType: 0x00,
      granulePosition: 0,
      bitstreamSerial: serial,
      pageSequence: 1,
      packets: [makeOpusTagsPacket(options.trackRole)],
    }),
  ];

  let sequence = 2;
  let granule = 0;
  let cursor = 0;
  const targetGranule =
    options.totalAudioFrames !== undefined
      ? DEFAULT_PRE_SKIP + options.totalAudioFrames
      : undefined;

  while (cursor < options.packets.length) {
    const batch: Uint8Array[] = [];
    let segCost = 0;
    while (cursor < options.packets.length && batch.length < 50) {
      const pkt = options.packets[cursor];
      if (pkt === undefined) break;
      const cost = Math.floor(pkt.byteLength / 255) + 1;
      if (batch.length > 0 && segCost + cost > 240) break;
      batch.push(pkt);
      segCost += cost;
      cursor += 1;
    }
    const isLast = cursor >= options.packets.length;
    const prevGranule = granule;
    granule += batch.length * SAMPLES_PER_FRAME;
    if (
      isLast &&
      targetGranule !== undefined &&
      targetGranule > prevGranule &&
      targetGranule <= granule
    ) {
      granule = targetGranule;
    }
    pages.push(
      serializeOggPage({
        headerType: isLast ? 0x04 : 0x00,
        granulePosition: granule,
        bitstreamSerial: serial,
        pageSequence: sequence,
        packets: batch,
      }),
    );
    sequence += 1;
  }

  return concatPages(pages);
}

export function buildSyntheticOggOpus(options: {
  readonly trackRole: TrackRole;
  readonly channelCount: 1 | 2;
  readonly frameCount: number;
  readonly serial?: number;
}): Uint8Array {
  const frames = Math.max(1, Math.floor(options.frameCount));
  const totalAudioFrames = frames * SAMPLES_PER_FRAME;
  const packetCount = Math.ceil(
    (totalAudioFrames + DEFAULT_PRE_SKIP) / SAMPLES_PER_FRAME,
  );
  const toc = options.channelCount === 2 ? 0xfc : 0xf8;
  const packets: Uint8Array[] = [];
  for (let i = 0; i < packetCount; i++) {
    packets.push(new Uint8Array([toc, 0xff, 0xfe]));
  }
  return buildOggOpusFromPackets({
    trackRole: options.trackRole,
    channelCount: options.channelCount,
    packets,
    totalAudioFrames,
    ...(options.serial !== undefined ? { serial: options.serial } : {}),
  });
}

export function buildHeaderOnlyOggOpus(
  channelCount: 1 | 2 = 1,
  serial = 0x5151_0001,
): Uint8Array {
  return concatPages([
    serializeOggPage({
      headerType: 0x02,
      granulePosition: 0,
      bitstreamSerial: serial,
      pageSequence: 0,
      packets: [makeOpusHeadPacket(channelCount)],
    }),
    serializeOggPage({
      headerType: 0x04,
      granulePosition: 0,
      bitstreamSerial: serial,
      pageSequence: 1,
      packets: [makeOpusTagsPacket("plaud_mixed")],
    }),
  ]);
}

export function buildMultiplexedPlaudOggOpus(options: {
  readonly frameCount: number;
  readonly opusSerial?: number;
  readonly sidecarSerial?: number;
}): Uint8Array {
  const opusSerial = options.opusSerial ?? 0x1001;
  const sidecarSerial = options.sidecarSerial ?? 0x2002;
  const frames = Math.max(1, Math.floor(options.frameCount));
  const totalAudioFrames = frames * SAMPLES_PER_FRAME;
  const packetCount = Math.ceil(
    (totalAudioFrames + DEFAULT_PRE_SKIP) / SAMPLES_PER_FRAME,
  );
  const encoder = new TextEncoder();

  const opusPackets: Uint8Array[] = [];
  for (let i = 0; i < packetCount; i++) {
    opusPackets.push(new Uint8Array([0xf8, 0xff, 0xfe]));
  }

  const pages: Uint8Array[] = [
    serializeOggPage({
      headerType: 0x02,
      granulePosition: 0,
      bitstreamSerial: opusSerial,
      pageSequence: 0,
      packets: [makeOpusHeadPacket(1)],
    }),
    serializeOggPage({
      headerType: 0x02,
      granulePosition: 0,
      bitstreamSerial: sidecarSerial,
      pageSequence: 0,
      packets: [encoder.encode("PLAUDIDX\x01\x00")],
    }),
    serializeOggPage({
      headerType: 0x00,
      granulePosition: 0,
      bitstreamSerial: opusSerial,
      pageSequence: 1,
      packets: [makeOpusTagsPacket("plaud_mixed")],
    }),
    serializeOggPage({
      headerType: 0x00,
      granulePosition: 1,
      bitstreamSerial: sidecarSerial,
      pageSequence: 1,
      packets: [encoder.encode("marker:0")],
    }),
  ];

  let opusSeq = 2;
  let granule = 0;
  let cursor = 0;
  const targetGranule = DEFAULT_PRE_SKIP + totalAudioFrames;
  while (cursor < opusPackets.length) {
    const batch = opusPackets.slice(cursor, cursor + 50);
    cursor += batch.length;
    const isLast = cursor >= opusPackets.length;
    const prevGranule = granule;
    granule += batch.length * SAMPLES_PER_FRAME;
    if (isLast && targetGranule > prevGranule && targetGranule <= granule) {
      granule = targetGranule;
    }
    pages.push(
      serializeOggPage({
        headerType: isLast ? 0x04 : 0x00,
        granulePosition: granule,
        bitstreamSerial: opusSerial,
        pageSequence: opusSeq,
        packets: batch,
      }),
    );
    opusSeq += 1;
  }

  pages.push(
    serializeOggPage({
      headerType: 0x04,
      granulePosition: 2,
      bitstreamSerial: sidecarSerial,
      pageSequence: 2,
      packets: [encoder.encode("marker:end")],
    }),
  );

  return concatPages(pages);
}
