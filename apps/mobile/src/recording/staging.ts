import { inspectOpus } from "./opus";
import { sessionMeta, validSessionId } from "./state-machine";
import type {
  CaptureResult,
  MobileCaptureError,
  MobileCaptureStorageAdapter,
  MobileCaptureVault,
  MobileRecoveredRecording,
  MobileSessionMeta,
} from "./types";

export const metadataFile = "mobile-session.json";

export function chunkName(sequence: number) {
  return `chunk-${String(sequence).padStart(6, "0")}.ogg`;
}

export async function publish(
  storage: MobileCaptureStorageAdapter,
  path: string,
  bytes: Uint8Array,
): Promise<CaptureResult<void>> {
  const temp = path + ".tmp";
  let owned = true;
  try {
    try {
      await storage.writeExclusive(temp, bytes);
    } catch (cause) {
      if (cause instanceof Error && "code" in cause && cause.code === "EEXIST")
        owned = false;
      throw cause;
    }
    const written = await storage.read(temp);
    if (
      written.length !== bytes.length ||
      !bytes.every((byte, i) => written[i] === byte)
    )
      return { ok: false, error: "storage" };
    await storage.promoteExclusive(temp, path);
    owned = false;
    return { ok: true, value: undefined };
  } finally {
    if (owned) await storage.removeTemp(temp);
  }
}

function readMeta(bytes: Uint8Array, id: string) {
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return undefined;
  }
  if (
    typeof raw !== "object" ||
    raw === null ||
    !("flushIntervalMs" in raw) ||
    typeof raw.flushIntervalMs !== "number"
  )
    return undefined;
  const meta = sessionMeta(id, raw.flushIntervalMs);
  if (
    !meta.ok ||
    !Object.entries(meta.value).every(
      ([key, value]) => Reflect.get(raw, key) === value,
    )
  )
    return undefined;
  const ownerPid = "ownerPid" in raw ? raw.ownerPid : undefined;
  if (
    ownerPid !== undefined &&
    (typeof ownerPid !== "number" ||
      !Number.isSafeInteger(ownerPid) ||
      ownerPid < 1 ||
      ownerPid > 2147483647)
  )
    return undefined;
  return meta.value;
}

type Staging = {
  storage: MobileCaptureStorageAdapter;
  vault: MobileCaptureVault;
};

export async function seal(
  { storage, vault }: Staging,
  meta: MobileSessionMeta,
  files: readonly string[],
  mode:
    | { kind: "stop"; expectedCount: number }
    | { kind: "recover"; existing: MobileRecoveredRecording | undefined },
): Promise<CaptureResult<MobileRecoveredRecording>> {
  const { sessionId } = meta;
  if (
    (await storage.isSymbolicLink(sessionId)) ||
    (await storage.isSymbolicLink(sessionId + "/" + metadataFile))
  )
    return { ok: false, error: "storage" };
  const recovered = mode.kind === "recover";
  const names = files
    .filter((name) => /^chunk-\d+\.ogg$/.test(name))
    .sort((a, b) => a.length - b.length || a.localeCompare(b));
  const chunks: Uint8Array[] = [];
  const serials = new Set<number>();
  let discardedCorruptChunks = 0;
  let durationMs = 0;
  for (const name of names) {
    const path = sessionId + "/" + name;
    if (await storage.isSymbolicLink(path))
      return { ok: false, error: "storage" };
    const bytes = await storage.read(path);
    const info = inspectOpus(bytes);
    if (typeof info === "string") return { ok: false, error: "corrupt-chunk" };
    if (!info || info.durationMs > meta.flushIntervalMs) {
      if (!recovered) return { ok: false, error: "corrupt-chunk" };
      discardedCorruptChunks++;
      continue;
    }
    if (
      name !== chunkName(chunks.length + 1) ||
      discardedCorruptChunks > 0 ||
      serials.has(info.serial)
    )
      return { ok: false, error: "invalid-sequence" };
    serials.add(info.serial);
    durationMs += info.durationMs;
    chunks.push(bytes);
  }
  if (chunks.length === 0) return { ok: false, error: "empty-recording" };
  if (!recovered && chunks.length !== mode.expectedCount)
    return { ok: false, error: "invalid-sequence" };
  const expectedDigest = await vault.hash.sha256Hex(chunks);
  if (recovered && mode.existing) {
    if (mode.existing.blobId !== expectedDigest)
      return { ok: false, error: "occupied" };
    await storage.removeSession(sessionId);
    return { ok: true, value: mode.existing };
  }
  const blob = await vault.blobs.putBlob({ chunks });
  if (
    !blob.ok ||
    blob.value.blobId !== expectedDigest ||
    blob.value.byteLength !==
      chunks.reduce((total, bytes) => total + bytes.length, 0)
  )
    return { ok: false, error: "persistence" };
  const recording = {
    ...meta,
    blobId: blob.value.blobId,
    byteLength: blob.value.byteLength,
    chunkCount: chunks.length,
    durationMs,
    recovered,
    discardedCorruptChunks,
    discardedTempFiles: files.filter((name) => name.endsWith(".tmp")).length,
  };
  await vault.insertExclusive(recording);
  await storage.removeSession(sessionId);
  return { ok: true, value: recording };
}

async function recoverStaged(
  deps: Staging,
  id: string,
): Promise<CaptureResult<MobileRecoveredRecording | undefined>> {
  const { storage, vault } = deps;
  const skipped = {
    ok: true,
    value: undefined,
  } satisfies CaptureResult<undefined>;
  if (await storage.isSymbolicLink(id)) return { ok: false, error: "storage" };
  const files = await storage.listFiles(id);
  if (!files.includes(metadataFile)) {
    if (files.length === 1 && files[0] === metadataFile + ".tmp") {
      await storage.removeTemp(id + "/" + files[0]);
    } else if (files.length > 0) return skipped;
    await storage.removeEmptySession(id);
    return skipped;
  }
  const path = id + "/" + metadataFile;
  if (await storage.isSymbolicLink(path))
    return { ok: false, error: "storage" };
  const meta = readMeta(await storage.read(path), id);
  if (!meta) return { ok: false, error: "invalid-metadata" };
  const existing = await vault.find(id);
  const result = await seal(deps, meta, files, { kind: "recover", existing });
  if (existing && result.ok) return skipped;
  if (!result.ok && result.error === "empty-recording") {
    await storage.removeSession(id);
    return skipped;
  }
  return result;
}

function missing(cause: unknown) {
  return cause instanceof Error && "code" in cause && cause.code === "ENOENT";
}

async function recoverOne(
  deps: Staging,
  id: string,
): Promise<CaptureResult<MobileRecoveredRecording | undefined>> {
  try {
    return await recoverStaged(deps, id);
  } catch (cause) {
    if (missing(cause)) {
      try {
        await deps.storage.isSymbolicLink(id);
      } catch (probe) {
        if (missing(probe)) return { ok: true, value: undefined };
        throw probe;
      }
    }
    throw cause;
  }
}

export async function recover(deps: Staging) {
  const recordings: MobileRecoveredRecording[] = [];
  const failures: { sessionId: string; error: MobileCaptureError }[] = [];
  for (const sessionId of await deps.storage.listSessions()) {
    if (!validSessionId(sessionId)) continue;
    let release: (() => void) | undefined;
    try {
      release = await deps.storage.tryClaim(sessionId);
      if (!release) continue;
      const result = await recoverOne(deps, sessionId);
      if (!result.ok) failures.push({ sessionId, error: result.error });
      else if (result.value) recordings.push(result.value);
    } catch {
      failures.push({ sessionId, error: "storage" });
    } finally {
      release?.();
    }
  }
  return { recordings, failures };
}
