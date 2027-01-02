import { checksum } from "../recording/opus";
import type { BackgroundEncoder, MobileAudioChunk } from "../recording/types";

function page(
  serial: number,
  index: number,
  flags: number,
  payload: Uint8Array,
  frames = 0,
) {
  const count = frames || 1;
  const bytes = new Uint8Array(27 + count + payload.length * count);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, 0x4f676753);
  bytes[5] = flags;
  view.setUint32(6, 960 * frames, true);
  view.setUint32(14, serial, true);
  view.setUint32(18, index, true);
  bytes[26] = count;
  bytes.fill(payload.length, 27, 27 + count);
  for (let i = 0; i < count; i++)
    bytes.set(payload, 27 + count + i * payload.length);
  view.setUint32(22, checksum(bytes), true);
  return bytes;
}

function silence(sequence: number, frames: number): MobileAudioChunk {
  const head = new Uint8Array(19);
  head.set(new TextEncoder().encode("OpusHead"));
  head[8] = 1;
  head[9] = 1;
  new DataView(head.buffer).setUint32(12, 48000, true);
  const tags = new Uint8Array(16);
  tags.set(new TextEncoder().encode("OpusTags"));
  const first = page(sequence, 0, 2, head);
  const second = page(sequence, 1, 0, tags);
  const audio = page(
    sequence,
    2,
    4,
    new Uint8Array([0xf8, 0xff, 0xfe]),
    frames,
  );
  const bytes = new Uint8Array(first.length + second.length + audio.length);
  bytes.set(first);
  bytes.set(second, first.length);
  bytes.set(audio, first.length + second.length);
  return { sequence, durationMs: frames * 20, bytes };
}

export function createPreviewEncoder(): BackgroundEncoder {
  return {
    async start(meta, emit) {
      const frames = Math.min(10, Math.floor(meta.flushIntervalMs / 20));
      if (frames === 0) throw Error("interval below one frame");
      let sequence = 0;
      const started = Date.now();
      let stopped = false;
      const timer = setInterval(() => {
        if (!stopped) void emit(silence(++sequence, frames));
      }, frames * 20);
      return {
        async stop(complete) {
          stopped = true;
          clearInterval(timer);
          const remaining =
            Math.ceil((Date.now() - started) / 20) - sequence * frames;
          if (sequence > 0 && remaining <= 0) return complete();
          complete(
            silence(++sequence, Math.max(1, Math.min(remaining, frames))),
          );
        },
      };
    },
  };
}
