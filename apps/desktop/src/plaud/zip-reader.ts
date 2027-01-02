import { open, type FileHandle } from "node:fs/promises";
import { createInflateRaw, deflateRawSync } from "node:zlib";
import { err, ok, type Result } from "@cominutes/core";

const ISO3309_CRC32_POLY = 0xedb8_8320;
const ZIP_EOCD_SIG = 0x0605_4b50;
const ZIP64_EOCD_LOCATOR_SIG = 0x0706_4b50;
const ZIP64_EOCD_SIG = 0x0606_4b50;
const ZIP_CD_HEADER_SIG = 0x0201_4b50;
const ZIP_LOCAL_HEADER_SIG = 0x0403_4b50;
const ZIP_METHOD_STORE = 0;
const ZIP_METHOD_DEFLATE = 8;
const STREAM_CHUNK_BYTES = 64 * 1024;
const MAX_EOCD_SCAN_BYTES = 65_557;
const DEFAULT_MAX_STREAM_BYTES = 512 * 1024 * 1024;
const UNIX_FILE_TYPE_MASK = 0o170000;
const UNIX_SYMLINK_TYPE = 0o120000;

const CRC32_TABLE: readonly number[] = (() => {
  const table: number[] = [];
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let bit = 0; bit < 8; bit++) {
      c = (c & 1) !== 0 ? ISO3309_CRC32_POLY ^ (c >>> 1) : c >>> 1;
    }
    table.push(c >>> 0);
  }
  return table;
})();

function updateCrc32(crc: number, chunk: Uint8Array): number {
  let state = crc >>> 0;
  for (let i = 0; i < chunk.byteLength; i++) {
    const byte = chunk[i] ?? 0;
    const entry = CRC32_TABLE[(state ^ byte) & 0xff] ?? 0;
    state = (entry ^ (state >>> 8)) >>> 0;
  }
  return state >>> 0;
}

export function computeZipCrc32(bytes: Uint8Array): number {
  return (updateCrc32(0xffff_ffff, bytes) ^ 0xffff_ffff) >>> 0;
}

export type ZipError =
  | { readonly kind: "invalid-zip"; readonly message: string }
  | {
      readonly kind: "unsafe-path";
      readonly entryName: string;
      readonly message: string;
    }
  | { readonly kind: "io-error"; readonly message: string };

export type ZipEntryMeta = {
  readonly archivePath: string;
  readonly entryName: string;
  readonly segments: readonly string[];
  readonly compressionMethod: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly crc32: number;
  readonly localHeaderOffset: number;
  readonly isDirectory: boolean;
  readonly isSymlink: boolean;
};

function readU16(buf: Uint8Array, offset: number): number {
  const b0 = buf[offset] ?? 0;
  const b1 = buf[offset + 1] ?? 0;
  return (b0 | (b1 << 8)) >>> 0;
}

function readU32(buf: Uint8Array, offset: number): number {
  const b0 = buf[offset] ?? 0;
  const b1 = buf[offset + 1] ?? 0;
  const b2 = buf[offset + 2] ?? 0;
  const b3 = buf[offset + 3] ?? 0;
  return (b0 | (b1 << 8) | (b2 << 16) | (b3 << 24)) >>> 0;
}

function readU64(buf: Uint8Array, offset: number): number {
  const lo = readU32(buf, offset);
  const hi = readU32(buf, offset + 4);
  return hi * 0x1_0000_0000 + lo;
}

function writeU16(buf: Uint8Array, offset: number, value: number): void {
  buf[offset] = value & 0xff;
  buf[offset + 1] = (value >>> 8) & 0xff;
}

function writeU32(buf: Uint8Array, offset: number, value: number): void {
  buf[offset] = value & 0xff;
  buf[offset + 1] = (value >>> 8) & 0xff;
  buf[offset + 2] = (value >>> 16) & 0xff;
  buf[offset + 3] = (value >>> 24) & 0xff;
}

export function normalizeSafeArchivePath(
  rawName: string,
): Result<readonly string[], ZipError> {
  if (rawName.includes("\0")) {
    return err({
      kind: "unsafe-path",
      entryName: rawName,
      message: "Archive entry contains NUL byte",
    });
  }
  const unified = rawName.replaceAll("\\", "/");
  if (unified.startsWith("/") || /^[a-zA-Z]:/.test(unified)) {
    return err({
      kind: "unsafe-path",
      entryName: rawName,
      message: "Archive entry uses an absolute path",
    });
  }
  const parts = unified.split("/").filter((part) => part.length > 0);
  for (const part of parts) {
    if (part === ".." || part === ".") {
      return err({
        kind: "unsafe-path",
        entryName: rawName,
        message: "Archive entry attempts directory traversal",
      });
    }
  }
  return ok(parts);
}

async function readExact(
  handle: FileHandle,
  position: number,
  length: number,
): Promise<Uint8Array> {
  const buf = Buffer.alloc(length);
  let totalRead = 0;
  while (totalRead < length) {
    const { bytesRead } = await handle.read(
      buf,
      totalRead,
      length - totalRead,
      position + totalRead,
    );
    if (bytesRead <= 0) {
      throw new Error(`Unexpected EOF reading ${length} bytes at ${position}`);
    }
    totalRead += bytesRead;
  }
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

async function writeAll(handle: FileHandle, chunk: Uint8Array): Promise<void> {
  let offset = 0;
  while (offset < chunk.byteLength) {
    const { bytesWritten } = await handle.write(
      chunk,
      offset,
      chunk.byteLength - offset,
    );
    if (bytesWritten <= 0) {
      throw new Error("Short write while extracting archive entry");
    }
    offset += bytesWritten;
  }
}

export async function listZipEntries(
  archivePath: string,
): Promise<Result<readonly ZipEntryMeta[], ZipError>> {
  let handle: FileHandle;
  try {
    handle = await open(archivePath, "r");
  } catch (cause) {
    return err({
      kind: "io-error",
      message: `Cannot open ZIP archive: ${cause instanceof Error ? cause.message : String(cause)}`,
    });
  }

  try {
    const fileInfo = await handle.stat();
    const fileSize = fileInfo.size;
    if (fileSize < 22) {
      return err({
        kind: "invalid-zip",
        message: "ZIP archive is smaller than EOCD header",
      });
    }

    const scanLen = Math.min(fileSize, MAX_EOCD_SCAN_BYTES);
    const tailOffset = fileSize - scanLen;
    const tail = await readExact(handle, tailOffset, scanLen);

    let eocdPos = -1;
    for (let pos = tail.byteLength - 22; pos >= 0; pos--) {
      if (readU32(tail, pos) === ZIP_EOCD_SIG) {
        const commentLen = readU16(tail, pos + 20);
        if (pos + 22 + commentLen === tail.byteLength) {
          eocdPos = pos;
          break;
        }
      }
    }
    if (eocdPos < 0) {
      return err({
        kind: "invalid-zip",
        message: "ZIP End of Central Directory record not found",
      });
    }

    let entryCount = readU16(tail, eocdPos + 10);
    let cdSize = readU32(tail, eocdPos + 12);
    let cdOffset = readU32(tail, eocdPos + 16);

    const eocdAbsOffset = tailOffset + eocdPos;
    if (
      (entryCount === 0xffff ||
        cdSize === 0xffff_ffff ||
        cdOffset === 0xffff_ffff) &&
      eocdAbsOffset >= 20
    ) {
      const locBuf = await readExact(handle, eocdAbsOffset - 20, 20);
      if (readU32(locBuf, 0) === ZIP64_EOCD_LOCATOR_SIG) {
        const zip64EocdOffset = readU64(locBuf, 8);
        const zip64Eocd = await readExact(handle, zip64EocdOffset, 56);
        if (readU32(zip64Eocd, 0) !== ZIP64_EOCD_SIG) {
          return err({
            kind: "invalid-zip",
            message: "Invalid ZIP64 EOCD signature",
          });
        }
        entryCount = readU64(zip64Eocd, 32);
        cdSize = readU64(zip64Eocd, 40);
        cdOffset = readU64(zip64Eocd, 48);
      }
    }

    if (cdOffset + cdSize > fileSize) {
      return err({
        kind: "invalid-zip",
        message: "ZIP Central Directory extends past end of file",
      });
    }

    const cdBuf = await readExact(handle, cdOffset, cdSize);
    const decoder = new TextDecoder("utf-8", { fatal: false });
    const entries: ZipEntryMeta[] = [];
    let cursor = 0;

    for (let i = 0; i < entryCount; i++) {
      if (cursor + 46 > cdBuf.byteLength) {
        return err({
          kind: "invalid-zip",
          message: "Truncated Central Directory entry",
        });
      }
      if (readU32(cdBuf, cursor) !== ZIP_CD_HEADER_SIG) {
        return err({
          kind: "invalid-zip",
          message: "Invalid Central Directory header signature",
        });
      }

      const versionMadeBy = readU16(cdBuf, cursor + 4);
      const compressionMethod = readU16(cdBuf, cursor + 10);
      const crc32 = readU32(cdBuf, cursor + 16);
      let compressedSize = readU32(cdBuf, cursor + 20);
      let uncompressedSize = readU32(cdBuf, cursor + 24);
      const nameLen = readU16(cdBuf, cursor + 28);
      const extraLen = readU16(cdBuf, cursor + 30);
      const commentLen = readU16(cdBuf, cursor + 32);
      const externalAttrs = readU32(cdBuf, cursor + 38);
      let localHeaderOffset = readU32(cdBuf, cursor + 42);

      const nameStart = cursor + 46;
      const extraStart = nameStart + nameLen;
      const nextCursor = extraStart + extraLen + commentLen;
      if (nextCursor > cdBuf.byteLength) {
        return err({
          kind: "invalid-zip",
          message: "Central Directory entry metadata extends past directory",
        });
      }

      const entryName = decoder.decode(cdBuf.subarray(nameStart, extraStart));

      let extraCursor = extraStart;
      const extraEnd = extraStart + extraLen;
      while (extraCursor + 4 <= extraEnd) {
        const headerId = readU16(cdBuf, extraCursor);
        const dataSize = readU16(cdBuf, extraCursor + 2);
        const fieldStart = extraCursor + 4;
        const fieldEnd = fieldStart + dataSize;
        if (fieldEnd > extraEnd) break;
        if (headerId === 0x0001) {
          let fCursor = fieldStart;
          if (uncompressedSize === 0xffff_ffff && fCursor + 8 <= fieldEnd) {
            uncompressedSize = readU64(cdBuf, fCursor);
            fCursor += 8;
          }
          if (compressedSize === 0xffff_ffff && fCursor + 8 <= fieldEnd) {
            compressedSize = readU64(cdBuf, fCursor);
            fCursor += 8;
          }
          if (localHeaderOffset === 0xffff_ffff && fCursor + 8 <= fieldEnd) {
            localHeaderOffset = readU64(cdBuf, fCursor);
          }
        }
        extraCursor = fieldEnd;
      }

      const isDirectory = entryName.endsWith("/");
      const unixHost = versionMadeBy >>> 8 === 3;
      const unixMode = (externalAttrs >>> 16) & UNIX_FILE_TYPE_MASK;
      const isSymlink = unixHost && unixMode === UNIX_SYMLINK_TYPE;

      const safeSegments = normalizeSafeArchivePath(entryName);
      if (!safeSegments.ok) {
        return safeSegments;
      }
      if (isSymlink) {
        return err({
          kind: "unsafe-path",
          entryName,
          message: "Symlink entries inside ZIP archives are forbidden",
        });
      }

      entries.push({
        archivePath,
        entryName,
        segments: safeSegments.value,
        compressionMethod,
        compressedSize,
        uncompressedSize,
        crc32,
        localHeaderOffset,
        isDirectory,
        isSymlink,
      });

      cursor = nextCursor;
    }

    return ok(entries);
  } catch (cause) {
    return err({
      kind: "invalid-zip",
      message: cause instanceof Error ? cause.message : String(cause),
    });
  } finally {
    await handle.close();
  }
}

async function resolveDataStartOffset(
  handle: FileHandle,
  entry: ZipEntryMeta,
): Promise<Result<number, ZipError>> {
  const localHeader = await readExact(handle, entry.localHeaderOffset, 30);
  if (readU32(localHeader, 0) !== ZIP_LOCAL_HEADER_SIG) {
    return err({
      kind: "invalid-zip",
      message: `Invalid local file header for ${entry.entryName}`,
    });
  }
  const localNameLen = readU16(localHeader, 26);
  const localExtraLen = readU16(localHeader, 28);
  return ok(entry.localHeaderOffset + 30 + localNameLen + localExtraLen);
}

async function inflateWithBackpressure(input: {
  readonly srcHandle: FileHandle;
  readonly dataStart: number;
  readonly compressedSize: number;
  readonly maxBytes: number;
  readonly entryName: string;
  readonly onChunk: (slice: Uint8Array) => Promise<void>;
}): Promise<
  Result<{ readonly totalBytes: number; readonly crc32: number }, ZipError>
> {
  const inflate = createInflateRaw();
  let crcState = 0xffff_ffff;
  let totalBytes = 0;
  let abortedError: ZipError | undefined;

  const feeder = (async () => {
    let remaining = input.compressedSize;
    let cursor = input.dataStart;
    const chunkBuf = Buffer.alloc(STREAM_CHUNK_BYTES);
    try {
      while (remaining > 0 && abortedError === undefined) {
        const toRead = Math.min(STREAM_CHUNK_BYTES, remaining);
        const { bytesRead } = await input.srcHandle.read(
          chunkBuf,
          0,
          toRead,
          cursor,
        );
        if (bytesRead <= 0) {
          abortedError = {
            kind: "invalid-zip",
            message: `Unexpected EOF reading ${input.entryName}`,
          };
          inflate.destroy(new Error(abortedError.message));
          return;
        }
        const copy = Buffer.from(chunkBuf.subarray(0, bytesRead));
        const okToContinue = inflate.write(copy);
        cursor += bytesRead;
        remaining -= bytesRead;
        if (!okToContinue && abortedError === undefined) {
          await new Promise<void>((resolve) => {
            const onDone = (): void => {
              inflate.removeListener("drain", onDone);
              inflate.removeListener("close", onDone);
              inflate.removeListener("error", onDone);
              resolve();
            };
            inflate.once("drain", onDone);
            inflate.once("close", onDone);
            inflate.once("error", onDone);
          });
        }
      }
      if (abortedError === undefined) {
        inflate.end();
      }
    } catch (cause) {
      abortedError = {
        kind: "io-error",
        message: cause instanceof Error ? cause.message : String(cause),
      };
      inflate.destroy();
    }
  })();

  try {
    for await (const rawChunk of inflate) {
      const buf = Buffer.isBuffer(rawChunk)
        ? rawChunk
        : Buffer.from(String(rawChunk));
      const slice = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
      totalBytes += slice.byteLength;
      if (totalBytes > input.maxBytes) {
        abortedError = {
          kind: "invalid-zip",
          message: `Inflated entry ${input.entryName} exceeds maximum byte limit (${input.maxBytes})`,
        };
        inflate.destroy();
        break;
      }
      crcState = updateCrc32(crcState, slice);
      await input.onChunk(slice);
    }
  } catch (cause) {
    if (abortedError === undefined) {
      abortedError = {
        kind: "invalid-zip",
        message: `Inflate failed for ${input.entryName}: ${cause instanceof Error ? cause.message : String(cause)}`,
      };
    }
  }

  await feeder;

  if (abortedError !== undefined) {
    return err(abortedError);
  }
  return ok({ totalBytes, crc32: (crcState ^ 0xffff_ffff) >>> 0 });
}

export async function streamZipEntryToHandle(
  entry: ZipEntryMeta,
  destHandle: FileHandle,
  maxBytes = DEFAULT_MAX_STREAM_BYTES,
): Promise<Result<{ readonly bytesWritten: number }, ZipError>> {
  if (
    entry.compressionMethod !== ZIP_METHOD_STORE &&
    entry.compressionMethod !== ZIP_METHOD_DEFLATE
  ) {
    return err({
      kind: "invalid-zip",
      message: `Unsupported ZIP compression method ${entry.compressionMethod} for ${entry.entryName}`,
    });
  }

  let srcHandle: FileHandle;
  try {
    srcHandle = await open(entry.archivePath, "r");
  } catch (cause) {
    return err({
      kind: "io-error",
      message: cause instanceof Error ? cause.message : String(cause),
    });
  }

  try {
    const startRes = await resolveDataStartOffset(srcHandle, entry);
    if (!startRes.ok) return startRes;
    const dataStart = startRes.value;

    let actualCrc = 0;
    let bytesWritten = 0;

    if (entry.compressionMethod === ZIP_METHOD_STORE) {
      if (entry.compressedSize > maxBytes) {
        return err({
          kind: "invalid-zip",
          message: `Stored entry ${entry.entryName} exceeds maximum byte limit (${maxBytes})`,
        });
      }
      let crcState = 0xffff_ffff;
      let remaining = entry.compressedSize;
      let cursor = dataStart;
      const chunkBuf = Buffer.alloc(STREAM_CHUNK_BYTES);
      while (remaining > 0) {
        const toRead = Math.min(STREAM_CHUNK_BYTES, remaining);
        const { bytesRead } = await srcHandle.read(chunkBuf, 0, toRead, cursor);
        if (bytesRead <= 0) {
          return err({
            kind: "invalid-zip",
            message: `Unexpected EOF reading stored entry ${entry.entryName}`,
          });
        }
        const slice = new Uint8Array(
          chunkBuf.buffer,
          chunkBuf.byteOffset,
          bytesRead,
        );
        bytesWritten += bytesRead;
        if (bytesWritten > maxBytes) {
          return err({
            kind: "invalid-zip",
            message: `Stored entry ${entry.entryName} exceeds maximum byte limit (${maxBytes})`,
          });
        }
        crcState = updateCrc32(crcState, slice);
        await writeAll(destHandle, slice);
        cursor += bytesRead;
        remaining -= bytesRead;
      }
      actualCrc = (crcState ^ 0xffff_ffff) >>> 0;
    } else {
      const inflated = await inflateWithBackpressure({
        srcHandle,
        dataStart,
        compressedSize: entry.compressedSize,
        maxBytes,
        entryName: entry.entryName,
        async onChunk(slice) {
          await writeAll(destHandle, slice);
        },
      });
      if (!inflated.ok) return inflated;
      bytesWritten = inflated.value.totalBytes;
      actualCrc = inflated.value.crc32;
    }

    if (actualCrc !== entry.crc32) {
      return err({
        kind: "invalid-zip",
        message: `CRC-32 mismatch for ${entry.entryName}`,
      });
    }
    if (bytesWritten !== entry.uncompressedSize) {
      return err({
        kind: "invalid-zip",
        message: `Uncompressed size mismatch for ${entry.entryName}`,
      });
    }
    return ok({ bytesWritten });
  } catch (cause) {
    return err({
      kind: "io-error",
      message: cause instanceof Error ? cause.message : String(cause),
    });
  } finally {
    await srcHandle.close();
  }
}

export async function readZipEntryBytes(
  entry: ZipEntryMeta,
  maxBytes = 64 * 1024 * 1024,
): Promise<Result<Uint8Array, ZipError>> {
  if (entry.uncompressedSize > maxBytes) {
    return err({
      kind: "invalid-zip",
      message: `Entry ${entry.entryName} exceeds maximum in-memory read size (${maxBytes})`,
    });
  }
  if (
    entry.compressionMethod !== ZIP_METHOD_STORE &&
    entry.compressionMethod !== ZIP_METHOD_DEFLATE
  ) {
    return err({
      kind: "invalid-zip",
      message: `Unsupported ZIP compression method ${entry.compressionMethod}`,
    });
  }

  let handle: FileHandle;
  try {
    handle = await open(entry.archivePath, "r");
  } catch (cause) {
    return err({
      kind: "io-error",
      message: cause instanceof Error ? cause.message : String(cause),
    });
  }

  try {
    const startRes = await resolveDataStartOffset(handle, entry);
    if (!startRes.ok) return startRes;

    if (entry.compressionMethod === ZIP_METHOD_STORE) {
      if (entry.compressedSize > maxBytes) {
        return err({
          kind: "invalid-zip",
          message: `Entry ${entry.entryName} exceeds maximum in-memory read size (${maxBytes})`,
        });
      }
      const output = await readExact(
        handle,
        startRes.value,
        entry.compressedSize,
      );
      const actualCrc = computeZipCrc32(output);
      if (actualCrc !== entry.crc32) {
        return err({
          kind: "invalid-zip",
          message: `CRC-32 mismatch for ${entry.entryName}`,
        });
      }
      if (output.byteLength !== entry.uncompressedSize) {
        return err({
          kind: "invalid-zip",
          message: `Uncompressed size mismatch for ${entry.entryName}`,
        });
      }
      return ok(output);
    }

    const chunks: Uint8Array[] = [];
    const inflated = await inflateWithBackpressure({
      srcHandle: handle,
      dataStart: startRes.value,
      compressedSize: entry.compressedSize,
      maxBytes,
      entryName: entry.entryName,
      async onChunk(slice) {
        chunks.push(new Uint8Array(slice));
      },
    });
    if (!inflated.ok) return inflated;

    if (inflated.value.crc32 !== entry.crc32) {
      return err({
        kind: "invalid-zip",
        message: `CRC-32 mismatch for ${entry.entryName}`,
      });
    }
    if (inflated.value.totalBytes !== entry.uncompressedSize) {
      return err({
        kind: "invalid-zip",
        message: `Uncompressed size mismatch for ${entry.entryName}`,
      });
    }

    const merged = new Uint8Array(inflated.value.totalBytes);
    let offset = 0;
    for (const part of chunks) {
      merged.set(part, offset);
      offset += part.byteLength;
    }
    return ok(merged);
  } catch (cause) {
    return err({
      kind: "invalid-zip",
      message: cause instanceof Error ? cause.message : String(cause),
    });
  } finally {
    await handle.close();
  }
}

export type ZipWriteEntry = {
  readonly name: string;
  readonly data: Uint8Array;
  readonly compress?: boolean;
  readonly overrideUncompressedSize?: number;
};

export function createZipBuffer(entries: readonly ZipWriteEntry[]): Uint8Array {
  const encoder = new TextEncoder();
  const localParts: Uint8Array[] = [];
  const cdParts: Uint8Array[] = [];
  let offset = 0;

  for (const item of entries) {
    const nameBytes = encoder.encode(item.name);
    const crc = computeZipCrc32(item.data);
    const shouldCompress = item.compress ?? true;
    const payload = shouldCompress
      ? new Uint8Array(deflateRawSync(item.data))
      : item.data;
    const method = shouldCompress ? ZIP_METHOD_DEFLATE : ZIP_METHOD_STORE;
    const declaredUncompressed =
      item.overrideUncompressedSize ?? item.data.byteLength;

    const local = new Uint8Array(
      30 + nameBytes.byteLength + payload.byteLength,
    );
    writeU32(local, 0, ZIP_LOCAL_HEADER_SIG);
    writeU16(local, 4, 20);
    writeU16(local, 6, 0x0800);
    writeU16(local, 8, method);
    writeU16(local, 10, 0);
    writeU16(local, 12, 0);
    writeU32(local, 14, crc);
    writeU32(local, 18, payload.byteLength);
    writeU32(local, 22, declaredUncompressed);
    writeU16(local, 26, nameBytes.byteLength);
    writeU16(local, 28, 0);
    local.set(nameBytes, 30);
    local.set(payload, 30 + nameBytes.byteLength);
    localParts.push(local);

    const cd = new Uint8Array(46 + nameBytes.byteLength);
    writeU32(cd, 0, ZIP_CD_HEADER_SIG);
    writeU16(cd, 4, 0x031e);
    writeU16(cd, 6, 20);
    writeU16(cd, 8, 0x0800);
    writeU16(cd, 10, method);
    writeU16(cd, 12, 0);
    writeU16(cd, 14, 0);
    writeU32(cd, 16, crc);
    writeU32(cd, 20, payload.byteLength);
    writeU32(cd, 24, declaredUncompressed);
    writeU16(cd, 28, nameBytes.byteLength);
    writeU16(cd, 30, 0);
    writeU16(cd, 32, 0);
    writeU16(cd, 34, 0);
    writeU16(cd, 36, 0);
    writeU32(cd, 38, 0o100644 << 16);
    writeU32(cd, 42, offset);
    cd.set(nameBytes, 46);
    cdParts.push(cd);

    offset += local.byteLength;
  }

  const cdOffset = offset;
  const cdSize = cdParts.reduce((sum, c) => sum + c.byteLength, 0);
  const eocd = new Uint8Array(22);
  writeU32(eocd, 0, ZIP_EOCD_SIG);
  writeU16(eocd, 4, 0);
  writeU16(eocd, 6, 0);
  writeU16(eocd, 8, entries.length);
  writeU16(eocd, 10, entries.length);
  writeU32(eocd, 12, cdSize);
  writeU32(eocd, 16, cdOffset);
  writeU16(eocd, 20, 0);

  const totalSize = cdOffset + cdSize + eocd.byteLength;
  const out = new Uint8Array(totalSize);
  let cursor = 0;
  for (const part of localParts) {
    out.set(part, cursor);
    cursor += part.byteLength;
  }
  for (const part of cdParts) {
    out.set(part, cursor);
    cursor += part.byteLength;
  }
  out.set(eocd, cursor);
  return out;
}
