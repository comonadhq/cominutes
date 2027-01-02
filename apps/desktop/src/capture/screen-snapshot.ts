import { isUtf8 } from "node:buffer";
import { crc32, inflateSync } from "node:zlib";
import { createHash, randomUUID } from "node:crypto";
import { constants, unlinkSync } from "node:fs";
import { mkdir, link, lstat, open, opendir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { ok, err, type Result } from "@cominutes/core";

export const MAX_PNG_BYTES = 16 * 1024 * 1024;
const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
export type ScreenSnapshot = {
  readonly png: Uint8Array;
  readonly width: number;
  readonly height: number;
  readonly sourceLabel: string;
};
export type ScreenSnapshotProvider = (
  displayId?: string,
) => Promise<ScreenSnapshot>;

export function electronSnapshotProvider(
  capturer: Pick<Electron.DesktopCapturer, "getSources">,
  activeDisplay: () => string,
): ScreenSnapshotProvider {
  return async (displayId = activeDisplay()) => {
    const sources = await capturer.getSources({
      types: ["screen", "window"],
      thumbnailSize: { width: 1920, height: 1080 },
    });
    const screen = sources.find(
      (source) =>
        source.id.startsWith("screen:") && source.display_id === displayId,
    );
    if (!screen || screen.thumbnail.isEmpty())
      throw new Error("Screen capture unavailable");
    const png = screen.thumbnail.toPNG();
    return {
      png,
      width: png.readUInt32BE(16),
      height: png.readUInt32BE(20),
      sourceLabel: screen.name,
    };
  };
}
const adam7: readonly [number, number, number, number][] = [
  [0, 0, 8, 8],
  [4, 0, 8, 8],
  [0, 4, 4, 8],
  [2, 0, 4, 4],
  [0, 2, 2, 4],
  [1, 0, 2, 2],
  [0, 1, 1, 2],
];
const nonInterlaced: readonly [number, number, number, number][] = [
  [0, 0, 1, 1],
];

function bitsPerPixel(color: number, depth: number) {
  if (color === 0 && [1, 2, 4, 8, 16].includes(depth)) return depth;
  if (color === 3 && [1, 2, 4, 8].includes(depth)) return depth;
  if (depth !== 8 && depth !== 16) return undefined;
  if (color === 2) return depth * 3;
  if (color === 4) return depth * 2;
  if (color === 6) return depth * 4;
  return undefined;
}

function inflateChunk(compressed: Buffer, maxOutputLength: number) {
  try {
    const result: unknown = inflateSync(compressed, {
      maxOutputLength,
      info: true,
    });
    if (
      typeof result !== "object" ||
      result === null ||
      !("buffer" in result) ||
      !Buffer.isBuffer(result.buffer) ||
      !("engine" in result) ||
      typeof result.engine !== "object" ||
      result.engine === null ||
      !("bytesWritten" in result.engine) ||
      result.engine.bytesWritten !== compressed.length
    )
      return undefined;
    return result.buffer;
  } catch {
    return undefined;
  }
}

function paeth(left: number, above: number, diagonal: number) {
  const prediction = left + above - diagonal;
  const a = Math.abs(prediction - left);
  const b = Math.abs(prediction - above);
  const c = Math.abs(prediction - diagonal);
  if (a <= b && a <= c) return left;
  return b <= c ? above : diagonal;
}

function validPaletteRow(
  data: Buffer,
  offset: number,
  stride: number,
  columns: number,
  depth: number,
  entries: number,
  first: boolean,
) {
  const filter = data.readUInt8(offset);
  let left = 0;
  let diagonal = 0;
  let remaining = columns;
  const mask = (1 << depth) - 1;
  for (let pos = offset + 1; pos < offset + stride; pos++) {
    const above = first ? 0 : data.readUInt8(pos - stride);
    let sample = data.readUInt8(pos);
    switch (filter) {
      case 0:
        break;
      case 1:
        sample += left;
        break;
      case 2:
        sample += above;
        break;
      case 3:
        sample += (left + above) >> 1;
        break;
      case 4:
        sample += paeth(left, above, diagonal);
        break;
      default:
        return false;
    }
    left = sample & 255;
    data[pos] = left;
    diagonal = above;
    for (let shift = 8 - depth; shift >= 0 && remaining > 0; shift -= depth) {
      if (((left >> shift) & mask) >= entries) return false;
      remaining--;
    }
  }
  return true;
}

function validScanlines(
  compressed: Buffer,
  width: number,
  height: number,
  bits: number,
  interlaced: boolean,
  paletteEntries: number,
) {
  const passes = interlaced ? adam7 : nonInterlaced;
  const rows = [];
  let expected = 0;
  for (const [x, y, dx, dy] of passes) {
    if (width <= x || height <= y) continue;
    const columns = Math.ceil((width - x) / dx);
    const count = Math.ceil((height - y) / dy);
    const stride = 1 + Math.ceil((columns * bits) / 8);
    expected += stride * count;
    rows.push({ stride, count, columns });
  }
  if (expected > 64 * 1024 * 1024) return false;
  const data = inflateChunk(compressed, expected);
  if (!data || data.length !== expected) return false;
  let offset = 0;
  for (const { stride, count, columns } of rows) {
    for (let row = 0; row < count; row++) {
      if (data.readUInt8(offset) > 4) return false;
      if (
        paletteEntries &&
        !validPaletteRow(
          data,
          offset,
          stride,
          columns,
          bits,
          paletteEntries,
          row === 0,
        )
      )
        return false;
      offset += stride;
    }
  }
  return true;
}

function namedPayload(data: Buffer) {
  const end = data.indexOf(0);
  if (end < 1 || end > 79) return undefined;
  const name = data.toString("latin1", 0, end);
  if (/[^ -~\xa1-\xff]|^ | $|  /.test(name)) return undefined;
  return { name, bytes: data.subarray(end + 1) };
}

function validText(type: "tEXt" | "zTXt" | "iTXt", data: Buffer) {
  const bytes = namedPayload(data)?.bytes;
  if (!bytes) return false;
  if (type === "tEXt") return !bytes.includes(0);
  if (type === "zTXt") {
    if (bytes[0] !== 0) return false;
    const text = inflateChunk(bytes.subarray(1), MAX_PNG_BYTES);
    return text !== undefined && !text.includes(0);
  }
  const flag = bytes[0];
  if ((flag !== 0 && flag !== 1) || bytes[1] !== 0) return false;
  const languageEnd = bytes.indexOf(0, 2);
  if (languageEnd < 0) return false;
  const language = bytes.toString("latin1", 2, languageEnd);
  if (language && !/^[A-Za-z]+(?:-[A-Za-z0-9]+)*$/.test(language)) return false;
  const translationEnd = bytes.indexOf(0, languageEnd + 1);
  if (
    translationEnd < 0 ||
    !isUtf8(bytes.subarray(languageEnd + 1, translationEnd))
  )
    return false;
  const payload = bytes.subarray(translationEnd + 1);
  const text = flag === 1 ? inflateChunk(payload, MAX_PNG_BYTES) : payload;
  return text !== undefined && isUtf8(text) && !text.includes(0);
}

function validSamples(data: Buffer, color: number, depth: number) {
  if (data.length !== (color === 0 || color === 4 ? 2 : 6)) return false;
  const maxSample = (1 << depth) - 1;
  for (let offset = 0; offset < data.length; offset += 2) {
    if (data.readUInt16BE(offset) > maxSample) return false;
  }
  return true;
}

function suggestedPaletteName(data: Buffer) {
  const palette = namedPayload(data);
  if (!palette || palette.bytes.length <= 1) return undefined;
  const size = palette.bytes.length - 1;
  const depth = palette.bytes[0];
  if (depth === 8 && size % 6 === 0) return palette.name;
  if (depth === 16 && size % 10 === 0) return palette.name;
  return undefined;
}

const beforePalette = new Set(["cHRM", "gAMA", "iCCP", "sBIT", "sRGB"]);
const singletons = new Set([
  ...beforePalette,
  "tRNS",
  "bKGD",
  "hIST",
  "pHYs",
  "tIME",
]);
function validAncillary(
  type: string,
  data: Buffer,
  color: number,
  depth: number,
  entries: number,
) {
  const length = data.length;
  switch (type) {
    case "cHRM":
      return length === 32;
    case "gAMA":
      return length === 4 && data.readUInt32BE(0) > 0;
    case "iCCP": {
      const profile = namedPayload(data);
      return (
        profile?.bytes[0] === 0 &&
        (inflateChunk(profile.bytes.subarray(1), MAX_PNG_BYTES)?.length ?? 0) >
          0
      );
    }
    case "sBIT": {
      const channels = [1, 0, 3, 3, 2, 0, 4][color];
      const limit = color === 3 ? 8 : depth;
      return (
        length === channels &&
        data.every((value) => value > 0 && value <= limit)
      );
    }
    case "sRGB":
      return length === 1 && data.readUInt8(0) <= 3;
    case "tRNS":
      if (color === 3) return length >= 1 && length <= entries;
      return (color === 0 || color === 2) && validSamples(data, color, depth);
    case "bKGD":
      if (color === 3) return length === 1 && data.readUInt8(0) < entries;
      return validSamples(data, color, depth);
    case "hIST":
      return entries > 0 && length === entries * 2;
    case "pHYs":
      return length === 9 && data.readUInt8(8) <= 1;
    case "tIME":
      return (
        length === 7 &&
        data.readUInt8(2) >= 1 &&
        data.readUInt8(2) <= 12 &&
        data.readUInt8(3) >= 1 &&
        data.readUInt8(3) <= 31 &&
        data.readUInt8(4) <= 23 &&
        data.readUInt8(5) <= 59 &&
        data.readUInt8(6) <= 60
      );
    default:
      return false;
  }
}

export function validPng(
  bytes: Uint8Array,
  width?: number,
  height?: number,
): boolean {
  if (bytes.length < 33 || bytes.length > MAX_PNG_BYTES) return false;
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (
    !data.subarray(0, 8).equals(signature) ||
    data.readUInt32BE(8) !== 13 ||
    data.toString("latin1", 12, 16) !== "IHDR" ||
    crc32(data.subarray(12, 29)) !== data.readUInt32BE(29)
  )
    return false;
  const w = data.readUInt32BE(16);
  const h = data.readUInt32BE(20);
  const depth = data.readUInt8(24);
  const color = data.readUInt8(25);
  const bits = bitsPerPixel(color, depth);
  const interlace = data.readUInt8(28);
  if (
    w === 0 ||
    h === 0 ||
    w > 32768 ||
    h > 32768 ||
    w * h > 16777216 ||
    (width !== undefined && w !== width) ||
    (height !== undefined && h !== height) ||
    bits === undefined ||
    data.readUInt8(26) !== 0 ||
    data.readUInt8(27) !== 0 ||
    interlace > 1
  )
    return false;

  const compressed = Buffer.alloc(data.length);
  let size = 0;
  let paletteEntries = 0;
  const seen = new Set<string>();
  const suggestedPalettes = new Set<string>();
  let phase: "before" | "data" | "after" = "before";
  let offset = 33;
  while (offset + 12 <= data.length) {
    const length = data.readUInt32BE(offset);
    const end = offset + 8 + length;
    if (
      end + 4 > data.length ||
      crc32(data.subarray(offset + 4, end)) !== data.readUInt32BE(end)
    )
      return false;
    const type = data.toString("latin1", offset + 4, offset + 8);
    if (!/^[a-zA-Z]{2}[A-Z][a-zA-Z]$/.test(type)) return false;
    switch (type) {
      case "PLTE":
        if (
          paletteEntries > 0 ||
          seen.has("tRNS") ||
          seen.has("bKGD") ||
          phase !== "before" ||
          color === 0 ||
          color === 4 ||
          length < 3 ||
          length > 768 ||
          length % 3 !== 0 ||
          (color === 3 && length / 3 > 2 ** depth)
        )
          return false;
        paletteEntries = length / 3;
        break;
      case "IDAT":
        if (phase === "after" || (color === 3 && paletteEntries === 0))
          return false;
        phase = "data";
        size += data.copy(compressed, size, offset + 8, end);
        break;
      case "IEND":
        return (
          size > 0 &&
          length === 0 &&
          end + 4 === data.length &&
          validScanlines(
            compressed.subarray(0, size),
            w,
            h,
            bits,
            interlace === 1,
            color === 3 ? paletteEntries : 0,
          )
        );
      case "sPLT": {
        if (phase !== "before") return false;
        const name = suggestedPaletteName(data.subarray(offset + 8, end));
        if (!name || suggestedPalettes.has(name)) return false;
        suggestedPalettes.add(name);
        break;
      }
      case "tEXt":
      case "zTXt":
      case "iTXt":
        if (!validText(type, data.subarray(offset + 8, end))) return false;
        if (phase === "data") phase = "after";
        break;
      default:
        if (/^[A-Z]/.test(type)) return false;
        if (singletons.has(type)) {
          if (
            seen.has(type) ||
            (type !== "tIME" && phase !== "before") ||
            (beforePalette.has(type) && paletteEntries > 0) ||
            !validAncillary(
              type,
              data.subarray(offset + 8, end),
              color,
              depth,
              paletteEntries,
            )
          )
            return false;
          seen.add(type);
        }
        if (phase === "data") phase = "after";
    }
    offset = end + 4;
  }
  return false;
}

type ImageError = "invalid-png" | "not-found" | "integrity" | "io";
export interface MomentBlobStore {
  ids(): AsyncIterable<string>;
  remove(id: string): Promise<Result<void, ImageError>>;
  put(
    png: Uint8Array,
    signal?: AbortSignal,
  ): Promise<Result<string, ImageError>>;
  read(id: string): Promise<Result<Uint8Array, ImageError>>;
}
export function momentImageId(bytes: Uint8Array) {
  return createHash("sha256").update(bytes).digest("hex");
}
function hasCode(cause: unknown, code: string) {
  return (
    typeof cause === "object" &&
    cause !== null &&
    "code" in cause &&
    cause.code === code
  );
}
export function createMomentBlobStore(vaultRoot: string): MomentBlobStore {
  const dir = join(vaultRoot, "moments");
  const path = (id: string) => join(dir, id + ".png");
  async function read(id: string): Promise<Result<Uint8Array, ImageError>> {
    if (!/^[a-f0-9]{64}$/.test(id)) return err("not-found");
    try {
      const file = await open(
        path(id),
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
      try {
        const info = await file.stat();
        if (!info.isFile() || info.size > MAX_PNG_BYTES)
          return err("integrity");
        const bytes = Buffer.alloc(info.size);
        let offset = 0;
        while (offset < bytes.length) {
          const { bytesRead } = await file.read(
            bytes,
            offset,
            bytes.length - offset,
            offset,
          );
          if (bytesRead === 0) return err("integrity");
          offset += bytesRead;
        }
        return validPng(bytes) && momentImageId(bytes) === id
          ? ok(bytes)
          : err("integrity");
      } finally {
        await file.close();
      }
    } catch (cause) {
      return err(hasCode(cause, "ENOENT") ? "not-found" : "io");
    }
  }
  return {
    read,
    async *ids() {
      try {
        if (!(await lstat(dir)).isDirectory()) return;
        for await (const entry of await opendir(dir)) {
          if (entry.isFile() && /^[a-f0-9]{64}\.png$/.test(entry.name))
            yield entry.name.slice(0, 64);
        }
      } catch (cause) {
        if (!hasCode(cause, "ENOENT")) throw cause;
      }
    },
    async remove(id) {
      if (!/^[a-f0-9]{64}$/.test(id)) return err("not-found");
      try {
        unlinkSync(path(id));
        return ok(undefined);
      } catch (cause) {
        return hasCode(cause, "ENOENT") ? ok(undefined) : err("io");
      }
    },
    async put(png, signal) {
      if (!validPng(png)) return err("invalid-png");
      const bytes = Buffer.from(png);
      const id = momentImageId(bytes);
      const temp = join(dir, randomUUID() + ".tmp");
      try {
        await mkdir(dir, { recursive: true, mode: 0o700 });
        const file = await open(temp, "wx", 0o600);
        try {
          try {
            await file.writeFile(bytes);
            await file.sync();
          } finally {
            await file.close();
          }
          if (signal?.aborted) return err("io");
          try {
            await link(temp, path(id));
          } catch (cause) {
            if (!hasCode(cause, "EEXIST")) throw cause;
          }
          const verified = await read(id);
          return verified.ok ? ok(id) : verified;
        } finally {
          await unlink(temp);
        }
      } catch {
        return err("io");
      }
    },
  };
}
