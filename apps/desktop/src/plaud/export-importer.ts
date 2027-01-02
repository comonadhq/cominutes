import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  rm,
  stat,
  type FileHandle,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, extname, join } from "node:path";
import {
  DEFAULT_RECORDING_POLICY,
  computeWaveformPeaks,
  err,
  ok,
  type BlobId,
  type BlobStore,
  type Result,
  type TranscriptSegmentInput,
  type VaultRepository,
  type WaveformPeaks,
} from "@cominutes/core";
import { normalizePlaudOggBytes, verifyOggOpusBytes } from "../capture/ogg";
import type { PlaudPcmDecoder, PlaudWasmVerifier } from "./types";
import {
  listZipEntries,
  readZipEntryBytes,
  streamZipEntryToHandle,
  type ZipEntryMeta,
} from "./zip-reader";

export type PlaudExportLayout =
  "extracted-directory" | "single-zip" | "multi-part-zip";

export type RecordingDurationUpdateMode =
  "verified-audio" | "transcript-estimate";

export type PlaudTranscodableAudioExt = "mp3" | "wav" | "m4a";

export type PlaudAudioTranscoder = (
  inputPath: string,
  extension: PlaudTranscodableAudioExt,
) => Promise<Result<Uint8Array, string>>;

export type ImportedPlaudSummary = {
  readonly recordingId: string;
  readonly category: string;
  readonly meetingFolder: string;
  readonly title: string;
  readonly fileName: string;
  readonly format: "text" | "markdown";
  readonly content: string;
};

export type ImportedPlaudAudioStatus =
  "attached" | "deferred-transcode" | "none";

export type ImportedPlaudMeeting = {
  readonly recordingId: string;
  readonly category: string;
  readonly meetingFolder: string;
  readonly title: string;
  readonly audioStatus: ImportedPlaudAudioStatus;
  readonly blobId: BlobId | undefined;
  readonly durationMs: number;
  readonly transcriptSegmentCount: number;
  readonly summaryCount: number;
  readonly reassembledSplitAudio: boolean;
};

export type PlaudExportItemError = {
  readonly meetingKey: string;
  readonly message: string;
};

export type PlaudExportImportOutcome = {
  readonly sourcePath: string;
  readonly layout: PlaudExportLayout;
  readonly imported: number;
  readonly skipped: number;
  readonly transcriptsImported: number;
  readonly summariesImported: number;
  readonly splitAudioReassembled: number;
  readonly meetings: readonly ImportedPlaudMeeting[];
  readonly summaries: readonly ImportedPlaudSummary[];
  readonly errors: readonly PlaudExportItemError[];
};

export type PlaudExportError =
  | { readonly kind: "invalid-input"; readonly message: string }
  | { readonly kind: "unsafe-archive"; readonly message: string }
  | { readonly kind: "io-error"; readonly message: string };

export type PlaudExportImportOptions = {
  readonly sourcePath: string;
  readonly includeTrash?: boolean;
  readonly maxMeetings?: number;
};

export type PlaudExportImporterDeps = {
  readonly blobStore: BlobStore;
  readonly vault: VaultRepository;
  readonly audioTranscoder?: PlaudAudioTranscoder;
  readonly pcmDecoder?: PlaudPcmDecoder;
  readonly verifyOggWasm?: PlaudWasmVerifier;
  readonly tempRootDir?: string;
  readonly nowMs?: () => number;
  readonly onSummaryImported?: (
    summary: ImportedPlaudSummary,
  ) => Promise<Result<void, string>> | Result<void, string>;
  readonly hasSummary?: (
    recordingId: string,
  ) => Promise<Result<boolean, string>> | Result<boolean, string>;
  readonly hasSummaryFile?: (
    recordingId: string,
    fileName: string,
  ) => Promise<Result<boolean, string>> | Result<boolean, string>;
  readonly onReadyForTranscription?: (
    recordingId: string,
  ) => Promise<Result<void, string>> | Result<void, string>;
  readonly hasQueuedTranscription?: (
    recordingId: string,
  ) => Promise<Result<boolean, string>> | Result<boolean, string>;
  readonly updateRecordingDurationMs?: (
    recordingId: string,
    durationMs: number,
    mode?: RecordingDurationUpdateMode,
  ) => Promise<Result<void, string>> | Result<void, string>;
};

export type PlaudExportImporter = {
  readonly importExport: (
    options: PlaudExportImportOptions,
  ) => Promise<Result<PlaudExportImportOutcome, PlaudExportError>>;
};

const SPLIT_AUDIO_RE = /^(.+\.(mp3|wav|m4a|ogg|opus))\.part(\d+)$/i;
const DIRECT_AUDIO_RE = /\.(mp3|wav|m4a|ogg|opus)$/i;
const TIMESTAMP_HEADER_RE = /^(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s+(.*))?$/;
const GUIDE_FILE_RE =
  /^(?:plaud-export-restore-guide\.txt|readme-manifest\.txt|readme\.txt|readme\.md)$/i;
const STREAM_COPY_CHUNK = 64 * 1024;
const DEFAULT_WAVEFORM_BUCKETS = 256;

type ExportSourceEntry =
  | {
      readonly kind: "fs";
      readonly segments: readonly string[];
      readonly filePath: string;
    }
  | {
      readonly kind: "zip";
      readonly segments: readonly string[];
      readonly zipEntry: ZipEntryMeta;
    };

type SplitAudioPart = {
  readonly baseFileName: string;
  readonly extension: string;
  readonly partIndex: number;
  readonly source: ExportSourceEntry;
};

type MeetingBucket = {
  readonly key: string;
  readonly category: string;
  readonly meetingFolder: string;
  readonly directAudio: ExportSourceEntry[];
  readonly splitPartsByBase: Map<string, SplitAudioPart[]>;
  readonly transcripts: ExportSourceEntry[];
  readonly summaries: ExportSourceEntry[];
};

export function createFfmpegAudioTranscoder(
  ffmpegPath = "ffmpeg",
  timeoutMs = 120_000,
): PlaudAudioTranscoder {
  return (
    inputPath: string,
    _extension: PlaudTranscodableAudioExt,
  ): Promise<Result<Uint8Array, string>> => {
    return new Promise<Result<Uint8Array, string>>((resolve) => {
      const child = spawn(
        ffmpegPath,
        [
          "-v",
          "error",
          "-i",
          inputPath,
          "-vn",
          "-c:a",
          "libopus",
          "-ar",
          "48000",
          "-f",
          "ogg",
          "pipe:1",
        ],
        { shell: false, stdio: ["ignore", "pipe", "pipe"] },
      );

      const chunks: Uint8Array[] = [];
      let stderr = "";
      let settled = false;

      const failTranscode = (cause: Error): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          child.kill("SIGKILL");
        } catch {
          void 0;
        }
        resolve(err(cause.message));
      };

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          child.kill("SIGKILL");
        } catch {
          void 0;
        }
        resolve(err(`ffmpeg timed out after ${timeoutMs} ms`));
      }, timeoutMs);

      child.stdout.on("error", failTranscode);
      child.stderr.on("error", failTranscode);
      child.stdout.on("data", (chunk: Buffer) => {
        chunks.push(
          new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength),
        );
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      child.on("error", failTranscode);
      child.on("close", (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (code !== 0) {
          resolve(err(stderr.trim() || `ffmpeg exited ${String(code)}`));
          return;
        }
        const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
        const merged = new Uint8Array(total);
        let offset = 0;
        for (const c of chunks) {
          merged.set(c, offset);
          offset += c.byteLength;
        }
        resolve(ok(merged));
      });
    });
  };
}

export function normalizeDurationMs(durationMs: number): number {
  if (!Number.isFinite(durationMs) || durationMs <= 0) {
    return 0;
  }
  return Math.min(Number.MAX_SAFE_INTEGER, Math.round(durationMs));
}

function parseTimestampMs(match: RegExpExecArray): number {
  const first = Number.parseInt(match[1] ?? "0", 10);
  const second = Number.parseInt(match[2] ?? "0", 10);
  const third =
    match[3] !== undefined ? Number.parseInt(match[3], 10) : undefined;
  if (third !== undefined) {
    return (first * 3_600 + second * 60 + third) * 1_000;
  }
  return (first * 60 + second) * 1_000;
}

export function parsePlaudTranscriptText(
  recordingId: string,
  rawText: string,
  durationMs: number,
): readonly TranscriptSegmentInput[] {
  const normalizedDurationMs = normalizeDurationMs(durationMs);
  const normalized = rawText.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = normalized.split("\n");

  type RawSection = {
    readonly startMs: number;
    readonly speakerLabel: string | undefined;
    readonly bodyLines: string[];
  };

  const sections: RawSection[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    const headerMatch = TIMESTAMP_HEADER_RE.exec(trimmed);
    if (headerMatch !== null) {
      const startMs = parseTimestampMs(headerMatch);
      const rawSpeaker = headerMatch[4]?.trim() ?? "";
      sections.push({
        startMs,
        speakerLabel: rawSpeaker.length > 0 ? rawSpeaker : undefined,
        bodyLines: [],
      });
      continue;
    }
    const current = sections[sections.length - 1];
    if (current !== undefined) {
      if (trimmed.length > 0) {
        current.bodyLines.push(trimmed);
      }
    }
  }

  const populated = sections.filter((s) => s.bodyLines.length > 0);
  if (populated.length > 0) {
    const segments: TranscriptSegmentInput[] = [];
    for (let i = 0; i < populated.length; i++) {
      const sec = populated[i];
      if (sec === undefined) continue;
      const next = populated[i + 1];
      const endMs =
        next !== undefined
          ? Math.max(sec.startMs, next.startMs)
          : Math.max(sec.startMs + 1_000, normalizedDurationMs);
      segments.push({
        segmentId: `${recordingId}:seg:${i}`,
        trackRole: "plaud_mixed",
        ...(sec.speakerLabel !== undefined
          ? { speakerLabel: sec.speakerLabel }
          : {}),
        startMs: sec.startMs,
        endMs,
        text: sec.bodyLines.join(" "),
        revision: 1,
      });
    }
    return segments;
  }

  const plainText = normalized.trim();
  if (plainText.length === 0) {
    return [];
  }
  return [
    {
      segmentId: `${recordingId}:seg:0`,
      trackRole: "plaud_mixed",
      startMs: 0,
      endMs: Math.max(1_000, normalizedDurationMs),
      text: plainText,
      revision: 1,
    },
  ];
}

export function plaudExportRecordingId(meetingKey: string): string {
  const digest = createHash("sha256").update(meetingKey).digest("hex");
  return `plaud:export:${digest.slice(0, 24)}`;
}

function isIgnoredEntry(segments: readonly string[]): boolean {
  if (segments.length === 0) return true;
  for (const seg of segments) {
    if (seg === "__MACOSX" || seg === ".DS_Store" || seg.startsWith("._")) {
      return true;
    }
  }
  const last = segments[segments.length - 1] ?? "";
  if (segments.length === 1 && GUIDE_FILE_RE.test(last)) {
    return true;
  }
  return false;
}

function shouldStripCommonWrapperRoot(
  entries: readonly ExportSourceEntry[],
): boolean {
  const relevant = entries.filter((e) => !isIgnoredEntry(e.segments));
  if (relevant.length === 0) return false;
  const firstRoot = relevant[0]?.segments[0];
  if (firstRoot === undefined) return false;
  const secondLevels = new Set<string>();
  let allShareRoot = true;
  let allDeepEnough = true;
  let hasFiveLevelDoubleMatch = false;

  for (const entry of relevant) {
    if (entry.segments[0] !== firstRoot) {
      allShareRoot = false;
      break;
    }
    if (
      entry.segments.length === 4 &&
      entry.segments[1] === entry.segments[2]
    ) {
      return false;
    }
    if (entry.segments.length < 4) {
      allDeepEnough = false;
    }
    if (entry.segments[1] !== undefined) {
      secondLevels.add(entry.segments[1]);
    }
    if (entry.segments.length >= 5 && entry.segments[2] === entry.segments[3]) {
      hasFiveLevelDoubleMatch = true;
    }
  }

  if (!allShareRoot || !allDeepEnough) return false;
  if (hasFiveLevelDoubleMatch) return true;
  if (secondLevels.size > 1) return true;
  return /^plaud[-_ ]?export/i.test(firstRoot);
}

function classifyMeetingEntry(
  rawSegments: readonly string[],
  stripWrapper: boolean,
):
  | {
      readonly category: string;
      readonly meetingFolder: string;
      readonly fileName: string;
    }
  | undefined {
  const segments = stripWrapper ? rawSegments.slice(1) : rawSegments;
  if (segments.length < 2) return undefined;
  const fileName = segments[segments.length - 1];
  if (fileName === undefined || fileName.length === 0) return undefined;
  const dirs = segments.slice(0, -1);

  if (dirs.length >= 3 && dirs[1] === dirs[2]) {
    const category = dirs[0];
    const meetingFolder = dirs[1];
    if (category !== undefined && meetingFolder !== undefined) {
      return { category, meetingFolder, fileName };
    }
  }
  if (dirs.length >= 2) {
    const category = dirs[0];
    const meetingFolder = dirs[1];
    if (category !== undefined && meetingFolder !== undefined) {
      return { category, meetingFolder, fileName };
    }
  }
  if (dirs.length === 1) {
    const folder = dirs[0];
    if (folder !== undefined && !GUIDE_FILE_RE.test(fileName)) {
      return { category: "Imported", meetingFolder: folder, fileName };
    }
  }
  return undefined;
}

async function walkExtractedDirectory(
  rootDir: string,
  prefix: readonly string[],
  out: ExportSourceEntry[],
): Promise<void> {
  const dirPath = prefix.length === 0 ? rootDir : join(rootDir, ...prefix);
  const names = (await readdir(dirPath)).sort();
  for (const name of names) {
    if (name === "__MACOSX" || name === ".DS_Store" || name.startsWith("._")) {
      continue;
    }
    const fullPath = join(dirPath, name);
    const info = await stat(fullPath);
    const nextSegments = [...prefix, name];
    if (info.isDirectory()) {
      await walkExtractedDirectory(rootDir, nextSegments, out);
    } else if (info.isFile()) {
      out.push({ kind: "fs", segments: nextSegments, filePath: fullPath });
    }
  }
}

async function readSourceEntryBytes(
  entry: ExportSourceEntry,
): Promise<Result<Uint8Array, string>> {
  if (entry.kind === "fs") {
    try {
      const buf = await readFile(entry.filePath);
      return ok(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
    } catch (cause) {
      return err(cause instanceof Error ? cause.message : String(cause));
    }
  }
  const zipRes = await readZipEntryBytes(entry.zipEntry);
  if (!zipRes.ok) {
    return err(zipRes.error.message);
  }
  return ok(zipRes.value);
}

async function streamSourceEntryToHandle(
  entry: ExportSourceEntry,
  destHandle: FileHandle,
): Promise<Result<void, string>> {
  if (entry.kind === "zip") {
    const streamed = await streamZipEntryToHandle(entry.zipEntry, destHandle);
    return streamed.ok ? ok(undefined) : err(streamed.error.message);
  }
  let srcHandle: FileHandle;
  try {
    srcHandle = await open(entry.filePath, "r");
  } catch (cause) {
    return err(cause instanceof Error ? cause.message : String(cause));
  }
  try {
    const buf = Buffer.alloc(STREAM_COPY_CHUNK);
    let position = 0;
    while (true) {
      const { bytesRead } = await srcHandle.read(
        buf,
        0,
        STREAM_COPY_CHUNK,
        position,
      );
      if (bytesRead <= 0) break;
      let offset = 0;
      while (offset < bytesRead) {
        const { bytesWritten } = await destHandle.write(
          buf,
          offset,
          bytesRead - offset,
        );
        if (bytesWritten <= 0) {
          return err("Short write while copying split audio segment");
        }
        offset += bytesWritten;
      }
      position += bytesRead;
    }
    return ok(undefined);
  } catch (cause) {
    return err(cause instanceof Error ? cause.message : String(cause));
  } finally {
    await srcHandle.close();
  }
}

async function measureVerifiedOggDurationMs(
  oggBytes: Uint8Array,
  nativeDurationMs: number,
  verifyOggWasm?: PlaudWasmVerifier,
): Promise<Result<number, string>> {
  let durationMs = normalizeDurationMs(nativeDurationMs);
  if (verifyOggWasm !== undefined) {
    const wasmRes = await verifyOggWasm(oggBytes);
    if (!wasmRes.ok) {
      return err(wasmRes.error);
    }
    if (
      wasmRes.value.durationMs !== undefined &&
      Number.isFinite(wasmRes.value.durationMs)
    ) {
      const normalizedWasmDurationMs = normalizeDurationMs(
        wasmRes.value.durationMs,
      );
      if (normalizedWasmDurationMs > durationMs) {
        durationMs = normalizedWasmDurationMs;
      }
    }
  }
  return ok(durationMs);
}

async function computeOptionalPcmPeaks(
  oggBytes: Uint8Array,
  pcmDecoder?: PlaudPcmDecoder,
): Promise<WaveformPeaks | undefined> {
  if (pcmDecoder === undefined) return undefined;
  const decoded = await pcmDecoder(oggBytes);
  if (!decoded.ok || decoded.value.length === 0) return undefined;
  const buckets = Math.min(DEFAULT_WAVEFORM_BUCKETS, decoded.value.length);
  const computed = computeWaveformPeaks(decoded.value, buckets);
  return computed.ok ? computed.value : undefined;
}

function parseTranscodableExt(
  ext: string,
): PlaudTranscodableAudioExt | undefined {
  const lower = ext.toLowerCase();
  if (lower === "mp3" || lower === "wav" || lower === "m4a") {
    return lower;
  }
  return undefined;
}

function bucketCanAttachAudioNow(
  bucket: MeetingBucket,
  hasTranscoder: boolean,
): boolean {
  for (const parts of bucket.splitPartsByBase.values()) {
    const ext = parts[0]?.extension.toLowerCase();
    if (ext === "ogg" || ext === "opus") return true;
    if (
      hasTranscoder &&
      ext !== undefined &&
      parseTranscodableExt(ext) !== undefined
    ) {
      return true;
    }
  }
  for (const entry of bucket.directAudio) {
    const name = entry.segments[entry.segments.length - 1] ?? "";
    const ext = extname(name).replace(/^\./, "").toLowerCase();
    if (ext === "ogg" || ext === "opus") return true;
    if (hasTranscoder && parseTranscodableExt(ext) !== undefined) return true;
  }
  return false;
}

export function createPlaudExportImporter(
  deps: PlaudExportImporterDeps,
): PlaudExportImporter {
  const nowMs = deps.nowMs ?? (() => Date.now());

  async function collectSourceEntries(sourcePath: string): Promise<
    Result<
      {
        readonly layout: PlaudExportLayout;
        readonly entries: readonly ExportSourceEntry[];
      },
      PlaudExportError
    >
  > {
    let info: Awaited<ReturnType<typeof stat>>;
    try {
      info = await stat(sourcePath);
    } catch (cause) {
      return err({
        kind: "io-error",
        message: `Cannot access export source: ${cause instanceof Error ? cause.message : String(cause)}`,
      });
    }

    if (info.isFile()) {
      if (!sourcePath.toLowerCase().endsWith(".zip")) {
        return err({
          kind: "invalid-input",
          message: "Export source file must be a .zip archive or directory",
        });
      }
      const listed = await listZipEntries(sourcePath);
      if (!listed.ok) {
        return err({
          kind:
            listed.error.kind === "unsafe-path" ? "unsafe-archive" : "io-error",
          message: listed.error.message,
        });
      }
      const entries: ExportSourceEntry[] = [];
      for (const zipEntry of listed.value) {
        if (zipEntry.isDirectory) continue;
        entries.push({ kind: "zip", segments: zipEntry.segments, zipEntry });
      }
      return ok({ layout: "single-zip", entries });
    }

    if (!info.isDirectory()) {
      return err({
        kind: "invalid-input",
        message: "Export source must be a directory or .zip file",
      });
    }

    const topNames = (await readdir(sourcePath)).sort();
    const zipFiles = topNames.filter((name) =>
      name.toLowerCase().endsWith(".zip"),
    );

    if (zipFiles.length > 0) {
      const entries: ExportSourceEntry[] = [];
      for (const zipName of zipFiles) {
        const zipPath = join(sourcePath, zipName);
        const listed = await listZipEntries(zipPath);
        if (!listed.ok) {
          return err({
            kind:
              listed.error.kind === "unsafe-path"
                ? "unsafe-archive"
                : "io-error",
            message: `${zipName}: ${listed.error.message}`,
          });
        }
        for (const zipEntry of listed.value) {
          if (zipEntry.isDirectory) continue;
          entries.push({ kind: "zip", segments: zipEntry.segments, zipEntry });
        }
      }
      return ok({ layout: "multi-part-zip", entries });
    }

    const entries: ExportSourceEntry[] = [];
    await walkExtractedDirectory(sourcePath, [], entries);
    return ok({ layout: "extracted-directory", entries });
  }

  return {
    async importExport(
      options: PlaudExportImportOptions,
    ): Promise<Result<PlaudExportImportOutcome, PlaudExportError>> {
      const trimmedPath = options.sourcePath.trim();
      if (trimmedPath.length === 0) {
        return err({
          kind: "invalid-input",
          message: "Export sourcePath must not be empty",
        });
      }
      if (
        options.maxMeetings !== undefined &&
        (!Number.isInteger(options.maxMeetings) || options.maxMeetings < 1)
      ) {
        return err({
          kind: "invalid-input",
          message: "maxMeetings must be a positive integer",
        });
      }

      const collected = await collectSourceEntries(trimmedPath);
      if (!collected.ok) return collected;

      const stripWrapper = shouldStripCommonWrapperRoot(
        collected.value.entries,
      );
      const buckets = new Map<string, MeetingBucket>();

      for (const entry of collected.value.entries) {
        if (isIgnoredEntry(entry.segments)) continue;
        const classified = classifyMeetingEntry(entry.segments, stripWrapper);
        if (classified === undefined) continue;
        const key = `${classified.category}/${classified.meetingFolder}`;
        let bucket = buckets.get(key);
        if (bucket === undefined) {
          bucket = {
            key,
            category: classified.category,
            meetingFolder: classified.meetingFolder,
            directAudio: [],
            splitPartsByBase: new Map(),
            transcripts: [],
            summaries: [],
          };
          buckets.set(key, bucket);
        }

        const lowerName = classified.fileName.toLowerCase();
        const splitMatch = SPLIT_AUDIO_RE.exec(classified.fileName);
        if (
          splitMatch !== null &&
          splitMatch[1] !== undefined &&
          splitMatch[2] !== undefined &&
          splitMatch[3] !== undefined
        ) {
          const baseFileName = splitMatch[1];
          const extension = splitMatch[2].toLowerCase();
          const partIndex = Number.parseInt(splitMatch[3], 10);
          const list = bucket.splitPartsByBase.get(baseFileName) ?? [];
          list.push({ baseFileName, extension, partIndex, source: entry });
          bucket.splitPartsByBase.set(baseFileName, list);
          continue;
        }

        if (DIRECT_AUDIO_RE.test(lowerName)) {
          bucket.directAudio.push(entry);
          continue;
        }

        if (lowerName === "summary.txt" || lowerName.endsWith(".md")) {
          bucket.summaries.push(entry);
          continue;
        }

        if (lowerName.endsWith(".txt") && !GUIDE_FILE_RE.test(lowerName)) {
          bucket.transcripts.push(entry);
        }
      }

      const sortedKeys = [...buckets.keys()].sort();
      const includeTrash = options.includeTrash ?? false;
      const tempBase = deps.tempRootDir ?? tmpdir();
      await mkdir(tempBase, { recursive: true, mode: 0o700 });
      const workDir = await mkdtemp(join(tempBase, "cominutes-plaud-export-"));

      let imported = 0;
      let skipped = 0;
      let transcriptsImported = 0;
      let summariesImported = 0;
      let splitAudioReassembled = 0;
      const meetings: ImportedPlaudMeeting[] = [];
      const summaries: ImportedPlaudSummary[] = [];
      const errors: PlaudExportItemError[] = [];

      try {
        for (const key of sortedKeys) {
          if (
            options.maxMeetings !== undefined &&
            imported >= options.maxMeetings
          ) {
            break;
          }
          const bucket = buckets.get(key);
          if (bucket === undefined) continue;

          if (bucket.category.toLowerCase() === "trash" && !includeTrash) {
            skipped += 1;
            continue;
          }

          const hasContent =
            bucket.directAudio.length > 0 ||
            bucket.splitPartsByBase.size > 0 ||
            bucket.transcripts.length > 0 ||
            bucket.summaries.length > 0;
          if (!hasContent) {
            skipped += 1;
            continue;
          }

          const recordingId = plaudExportRecordingId(bucket.key);
          const existing = await deps.vault.getRecording(recordingId);
          let recordingAlreadyExists = false;
          let existingVerifiedBlobId: BlobId | undefined;
          let existingVerifiedAudioDurationMs = 0;
          let existingTranscriptDurationMs = 0;
          let existingDurationMs = 0;
          let existingSegmentCount = 0;

          if (existing.ok) {
            recordingAlreadyExists = true;
            existingDurationMs = existing.value.durationMs;
            const existingTrack = existing.value.tracks.find(
              (t) => t.trackRole === "plaud_mixed",
            );
            if (existingTrack !== undefined) {
              const verifiedBlob = await deps.blobStore.getVerifiedBlob(
                existingTrack.blobId,
              );
              if (verifiedBlob.ok) {
                const verifiedExistingOgg = verifyOggOpusBytes(
                  verifiedBlob.value,
                );
                if (verifiedExistingOgg.ok) {
                  existingVerifiedBlobId = existingTrack.blobId;
                  if (deps.updateRecordingDurationMs !== undefined) {
                    const measured = await measureVerifiedOggDurationMs(
                      verifiedBlob.value,
                      verifiedExistingOgg.value.durationMs,
                      deps.verifyOggWasm,
                    );
                    if (!measured.ok) {
                      errors.push({
                        meetingKey: bucket.key,
                        message: `plaud-wasm verification failed: ${measured.error}`,
                      });
                      continue;
                    }
                    existingVerifiedAudioDurationMs = measured.value;
                  }
                }
              }
            }
            const segsRes =
              await deps.vault.listTranscriptSegments(recordingId);
            if (!segsRes.ok) {
              errors.push({
                meetingKey: bucket.key,
                message: `Transcript lookup failed: ${segsRes.error.kind}`,
              });
              continue;
            }
            existingSegmentCount = segsRes.value.length;
            for (const seg of segsRes.value) {
              const normalizedEndMs = normalizeDurationMs(seg.endMs);
              if (normalizedEndMs > existingTranscriptDurationMs) {
                existingTranscriptDurationMs = normalizedEndMs;
              }
            }
          } else if (existing.error.kind !== "not-found") {
            errors.push({
              meetingKey: bucket.key,
              message: `Vault lookup failed: ${existing.error.kind}`,
            });
            continue;
          }

          const needsAudio =
            existingVerifiedBlobId === undefined &&
            bucketCanAttachAudioNow(bucket, deps.audioTranscoder !== undefined);
          const needsAudioDurationRepair =
            recordingAlreadyExists &&
            existingVerifiedBlobId !== undefined &&
            existingVerifiedAudioDurationMs > 0 &&
            existingDurationMs !== existingVerifiedAudioDurationMs &&
            deps.updateRecordingDurationMs !== undefined;
          const needsTranscriptDurationRepair =
            recordingAlreadyExists &&
            existingVerifiedBlobId === undefined &&
            existingDurationMs === 0 &&
            existingTranscriptDurationMs > 0 &&
            deps.updateRecordingDurationMs !== undefined;
          const needsDurationRepair =
            needsAudioDurationRepair || needsTranscriptDurationRepair;

          let transcriptReadFailed = false;
          const rawTranscriptTexts: string[] = [];
          if (existingSegmentCount === 0 && bucket.transcripts.length > 0) {
            for (const txEntry of bucket.transcripts) {
              const rawBytes = await readSourceEntryBytes(txEntry);
              if (!rawBytes.ok) {
                errors.push({
                  meetingKey: bucket.key,
                  message: `Transcript read failed: ${rawBytes.error}`,
                });
                transcriptReadFailed = true;
                break;
              }
              rawTranscriptTexts.push(
                new TextDecoder("utf-8").decode(rawBytes.value),
              );
            }
          }
          if (transcriptReadFailed) {
            continue;
          }

          let hasNonEmptyTranscripts = false;
          for (const rawText of rawTranscriptTexts) {
            if (
              parsePlaudTranscriptText(
                `${recordingId}:probe`,
                rawText,
                existingDurationMs,
              ).length > 0
            ) {
              hasNonEmptyTranscripts = true;
              break;
            }
          }
          const needsTranscripts =
            existingSegmentCount === 0 && hasNonEmptyTranscripts;

          let summaryCheckFailed = false;
          const summariesToInspect: ExportSourceEntry[] = [];
          if (bucket.summaries.length > 0) {
            if (!recordingAlreadyExists) {
              summariesToInspect.push(...bucket.summaries);
            } else if (deps.hasSummaryFile !== undefined) {
              for (const sumEntry of bucket.summaries) {
                const fileName =
                  sumEntry.segments[sumEntry.segments.length - 1] ??
                  "summary.txt";
                const hasFileRes = await deps.hasSummaryFile(
                  recordingId,
                  fileName,
                );
                if (!hasFileRes.ok) {
                  errors.push({
                    meetingKey: bucket.key,
                    message: `Summary lookup failed: ${hasFileRes.error}`,
                  });
                  summaryCheckFailed = true;
                  break;
                }
                if (!hasFileRes.value) {
                  summariesToInspect.push(sumEntry);
                }
              }
            } else if (deps.hasSummary !== undefined) {
              const hasSumRes = await deps.hasSummary(recordingId);
              if (!hasSumRes.ok) {
                errors.push({
                  meetingKey: bucket.key,
                  message: `Summary lookup failed: ${hasSumRes.error}`,
                });
                summaryCheckFailed = true;
              } else if (!hasSumRes.value) {
                summariesToInspect.push(...bucket.summaries);
              }
            }
          }
          if (summaryCheckFailed) {
            continue;
          }

          let summaryReadFailed = false;
          const meetingSummaries: ImportedPlaudSummary[] = [];
          for (const sumEntry of summariesToInspect) {
            const rawBytes = await readSourceEntryBytes(sumEntry);
            if (!rawBytes.ok) {
              errors.push({
                meetingKey: bucket.key,
                message: `Summary read failed: ${rawBytes.error}`,
              });
              summaryReadFailed = true;
              break;
            }
            const content = new TextDecoder("utf-8")
              .decode(rawBytes.value)
              .trim();
            if (content.length === 0) continue;
            const fileName =
              sumEntry.segments[sumEntry.segments.length - 1] ?? "summary.txt";
            const format = fileName.toLowerCase().endsWith(".md")
              ? "markdown"
              : "text";
            meetingSummaries.push({
              recordingId,
              category: bucket.category,
              meetingFolder: bucket.meetingFolder,
              title: bucket.meetingFolder,
              fileName,
              format,
              content,
            });
          }
          if (summaryReadFailed) {
            continue;
          }
          const needsSummaries = meetingSummaries.length > 0;

          let needsQueue = false;
          if (
            recordingAlreadyExists &&
            existingVerifiedBlobId !== undefined &&
            existingSegmentCount === 0 &&
            !hasNonEmptyTranscripts &&
            deps.onReadyForTranscription !== undefined &&
            deps.hasQueuedTranscription !== undefined
          ) {
            const hasQueued = await deps.hasQueuedTranscription(recordingId);
            if (!hasQueued.ok) {
              errors.push({
                meetingKey: bucket.key,
                message: `Transcription queue lookup failed: ${hasQueued.error}`,
              });
              continue;
            }
            needsQueue = !hasQueued.value;
          }

          if (
            recordingAlreadyExists &&
            !needsAudio &&
            !needsDurationRepair &&
            !needsTranscripts &&
            !needsSummaries &&
            !needsQueue
          ) {
            skipped += 1;
            continue;
          }

          let audioStatus: ImportedPlaudAudioStatus =
            existingVerifiedBlobId !== undefined ? "attached" : "none";
          let audioBlobId: BlobId | undefined = existingVerifiedBlobId;
          let audioDurationMs =
            existingVerifiedAudioDurationMs > 0
              ? existingVerifiedAudioDurationMs
              : existingDurationMs > 0
                ? existingDurationMs
                : existingVerifiedBlobId === undefined
                  ? existingTranscriptDurationMs
                  : 0;
          let audioPeaks: WaveformPeaks | undefined;
          let reassembledSplit = false;
          let meetingAudioFailed = false;

          let resolvedAudioPath: string | undefined;
          let resolvedAudioExt: string | undefined;
          let cleanupAudioPath: string | undefined;

          if (existingVerifiedBlobId === undefined) {
            if (bucket.splitPartsByBase.size > 0) {
              const firstBase = [...bucket.splitPartsByBase.keys()].sort()[0];
              const rawParts =
                firstBase !== undefined
                  ? bucket.splitPartsByBase.get(firstBase)
                  : undefined;
              if (rawParts !== undefined && rawParts.length > 0) {
                const sortedParts = [...rawParts].sort(
                  (a, b) => a.partIndex - b.partIndex,
                );
                let contiguous = true;
                for (let idx = 0; idx < sortedParts.length; idx++) {
                  const part = sortedParts[idx];
                  if (part === undefined || part.partIndex !== idx + 1) {
                    contiguous = false;
                    break;
                  }
                }
                if (!contiguous) {
                  errors.push({
                    meetingKey: bucket.key,
                    message: `Missing or duplicate split audio parts for ${firstBase ?? "audio"}`,
                  });
                  meetingAudioFailed = true;
                } else {
                  const outPath = join(
                    workDir,
                    `${recordingId.replaceAll(":", "_")}-${basename(firstBase ?? "audio.mp3")}`,
                  );
                  const destHandle = await open(outPath, "wx", 0o600);
                  let streamErr: string | undefined;
                  try {
                    for (const part of sortedParts) {
                      const streamed = await streamSourceEntryToHandle(
                        part.source,
                        destHandle,
                      );
                      if (!streamed.ok) {
                        streamErr = streamed.error;
                        break;
                      }
                    }
                  } finally {
                    await destHandle.close();
                  }
                  if (streamErr !== undefined) {
                    await rm(outPath, { force: true });
                    errors.push({
                      meetingKey: bucket.key,
                      message: `Split audio reassembly failed: ${streamErr}`,
                    });
                    meetingAudioFailed = true;
                  } else {
                    resolvedAudioPath = outPath;
                    resolvedAudioExt = sortedParts[0]?.extension;
                    cleanupAudioPath = outPath;
                    reassembledSplit = true;
                    splitAudioReassembled += 1;
                  }
                }
              }
            } else if (bucket.directAudio.length > 0) {
              const preferred = [...bucket.directAudio].sort((a, b) => {
                const aName = a.segments[a.segments.length - 1] ?? "";
                const bName = b.segments[b.segments.length - 1] ?? "";
                const aOgg = /\.(?:ogg|opus)$/i.test(aName) ? 0 : 1;
                const bOgg = /\.(?:ogg|opus)$/i.test(bName) ? 0 : 1;
                if (aOgg !== bOgg) return aOgg - bOgg;
                return aName.localeCompare(bName);
              })[0];

              if (preferred !== undefined) {
                const name =
                  preferred.segments[preferred.segments.length - 1] ?? "";
                const ext = extname(name).replace(/^\./, "").toLowerCase();
                resolvedAudioExt = ext;
                if (preferred.kind === "fs") {
                  resolvedAudioPath = preferred.filePath;
                } else {
                  const outPath = join(
                    workDir,
                    `${recordingId.replaceAll(":", "_")}-${basename(name)}`,
                  );
                  const destHandle = await open(outPath, "wx", 0o600);
                  let streamErr: string | undefined;
                  try {
                    const streamed = await streamSourceEntryToHandle(
                      preferred,
                      destHandle,
                    );
                    if (!streamed.ok) streamErr = streamed.error;
                  } finally {
                    await destHandle.close();
                  }
                  if (streamErr !== undefined) {
                    await rm(outPath, { force: true });
                    errors.push({
                      meetingKey: bucket.key,
                      message: `Audio extraction failed: ${streamErr}`,
                    });
                    meetingAudioFailed = true;
                  } else {
                    resolvedAudioPath = outPath;
                    cleanupAudioPath = outPath;
                  }
                }
              }
            }
          }

          if (meetingAudioFailed) {
            continue;
          }

          try {
            if (
              existingVerifiedBlobId === undefined &&
              resolvedAudioPath !== undefined &&
              resolvedAudioExt !== undefined
            ) {
              let oggBytes: Uint8Array | undefined;
              if (resolvedAudioExt === "ogg" || resolvedAudioExt === "opus") {
                const raw = await readFile(resolvedAudioPath);
                oggBytes = new Uint8Array(
                  raw.buffer,
                  raw.byteOffset,
                  raw.byteLength,
                );
              } else {
                const transcodeExt = parseTranscodableExt(resolvedAudioExt);
                if (
                  transcodeExt !== undefined &&
                  deps.audioTranscoder !== undefined
                ) {
                  const transcoded = await deps.audioTranscoder(
                    resolvedAudioPath,
                    transcodeExt,
                  );
                  if (!transcoded.ok) {
                    errors.push({
                      meetingKey: bucket.key,
                      message: `Audio transcode failed: ${transcoded.error}`,
                    });
                    continue;
                  }
                  oggBytes = transcoded.value;
                } else {
                  audioStatus = "deferred-transcode";
                }
              }

              if (oggBytes !== undefined) {
                const normalizedOgg = normalizePlaudOggBytes(oggBytes);
                if (!normalizedOgg.ok) {
                  errors.push({
                    meetingKey: bucket.key,
                    message: `Audio failed Ogg Opus verification: ${normalizedOgg.error.message}`,
                  });
                  continue;
                }
                const sealedOggBytes = normalizedOgg.value.bytes;
                const measured = await measureVerifiedOggDurationMs(
                  sealedOggBytes,
                  normalizedOgg.value.info.durationMs,
                  deps.verifyOggWasm,
                );
                if (!measured.ok) {
                  errors.push({
                    meetingKey: bucket.key,
                    message: `plaud-wasm verification failed: ${measured.error}`,
                  });
                  continue;
                }
                if (measured.value > 0) {
                  audioDurationMs = measured.value;
                }
                const putRes = await deps.blobStore.putBlob({
                  chunks: [sealedOggBytes],
                });
                if (!putRes.ok) {
                  errors.push({
                    meetingKey: bucket.key,
                    message: `Blob store rejected audio: ${putRes.error.kind}`,
                  });
                  continue;
                }
                const recBlobRes = await deps.vault.recordBlob(
                  putRes.value,
                  nowMs(),
                );
                if (!recBlobRes.ok) {
                  errors.push({
                    meetingKey: bucket.key,
                    message: `Vault blob index failed: ${recBlobRes.error.kind}`,
                  });
                  continue;
                }
                audioBlobId = putRes.value.blobId;
                audioPeaks = await computeOptionalPcmPeaks(
                  sealedOggBytes,
                  deps.pcmDecoder,
                );
                audioStatus = "attached";
              }
            }

            const hasVerifiedAudioDuration =
              audioBlobId !== undefined && audioDurationMs > 0;
            const allSegments: TranscriptSegmentInput[] = [];
            if (existingSegmentCount === 0 && rawTranscriptTexts.length > 0) {
              for (const text of rawTranscriptTexts) {
                const parsed = parsePlaudTranscriptText(
                  `${recordingId}:${allSegments.length}`,
                  text,
                  audioDurationMs,
                );
                for (const seg of parsed) {
                  const normalizedEndMs = normalizeDurationMs(seg.endMs);
                  if (
                    !hasVerifiedAudioDuration &&
                    (!recordingAlreadyExists || existingDurationMs === 0) &&
                    normalizedEndMs > audioDurationMs
                  ) {
                    audioDurationMs = normalizedEndMs;
                  }
                  allSegments.push(seg);
                }
              }
            }

            if (!recordingAlreadyExists) {
              const created = await deps.vault.createRecording({
                recordingId,
                title: bucket.meetingFolder,
                source: "plaud_note",
                policy: DEFAULT_RECORDING_POLICY,
                durationMs: normalizeDurationMs(audioDurationMs),
                createdAtMs: nowMs(),
              });
              if (!created.ok) {
                errors.push({
                  meetingKey: bucket.key,
                  message: `Failed to create recording: ${created.error.kind}`,
                });
                continue;
              }
            }

            const newlyAttachedAudio =
              existingVerifiedBlobId === undefined && audioBlobId !== undefined;
            if (newlyAttachedAudio && audioBlobId !== undefined) {
              const attached = await deps.vault.attachTrack({
                recordingId,
                trackRole: "plaud_mixed",
                blobId: audioBlobId,
                ...(audioPeaks !== undefined
                  ? { waveformPeaks: audioPeaks }
                  : {}),
              });
              if (!attached.ok) {
                errors.push({
                  meetingKey: bucket.key,
                  message: `Failed to attach audio track: ${attached.error.kind}`,
                });
                continue;
              }
            }

            if (allSegments.length > 0) {
              const upserted = await deps.vault.upsertTranscriptSegments(
                recordingId,
                allSegments,
              );
              if (!upserted.ok) {
                errors.push({
                  meetingKey: bucket.key,
                  message: `Failed to index transcript segments: ${upserted.error.kind}`,
                });
                continue;
              }
              transcriptsImported += 1;
            }

            let reportedDurationMs = normalizeDurationMs(audioDurationMs);
            const newlyEstimatedTranscriptDuration =
              recordingAlreadyExists &&
              audioBlobId === undefined &&
              existingDurationMs === 0 &&
              allSegments.length > 0 &&
              audioDurationMs > 0;
            if (
              recordingAlreadyExists &&
              audioDurationMs > 0 &&
              existingDurationMs !== audioDurationMs &&
              (newlyAttachedAudio ||
                needsDurationRepair ||
                newlyEstimatedTranscriptDuration) &&
              deps.updateRecordingDurationMs !== undefined
            ) {
              const durationUpdateMode: RecordingDurationUpdateMode =
                (newlyAttachedAudio && hasVerifiedAudioDuration) ||
                needsAudioDurationRepair
                  ? "verified-audio"
                  : "transcript-estimate";
              const updatedDuration = await deps.updateRecordingDurationMs(
                recordingId,
                audioDurationMs,
                durationUpdateMode,
              );
              if (!updatedDuration.ok) {
                errors.push({
                  meetingKey: bucket.key,
                  message: `Failed to update recording duration: ${updatedDuration.error}`,
                });
                continue;
              }
              const refreshed = await deps.vault.getRecording(recordingId);
              if (!refreshed.ok) {
                errors.push({
                  meetingKey: bucket.key,
                  message: `Failed to verify persisted recording duration: ${refreshed.error.kind}`,
                });
                continue;
              }
              reportedDurationMs = normalizeDurationMs(
                refreshed.value.durationMs,
              );
            }

            let summaryPersistFailed = false;
            const persistedSummariesForMeeting: ImportedPlaudSummary[] = [];
            for (const summary of meetingSummaries) {
              if (deps.onSummaryImported !== undefined) {
                const saved = await deps.onSummaryImported(summary);
                if (!saved.ok) {
                  errors.push({
                    meetingKey: bucket.key,
                    message: `Failed to persist Plaud summary ${summary.fileName}: ${saved.error}`,
                  });
                  summaryPersistFailed = true;
                  break;
                }
              }
              persistedSummariesForMeeting.push(summary);
            }
            if (summaryPersistFailed) {
              continue;
            }
            for (const savedSummary of persistedSummariesForMeeting) {
              summaries.push(savedSummary);
              summariesImported += 1;
            }

            if (
              audioBlobId !== undefined &&
              allSegments.length === 0 &&
              existingSegmentCount === 0 &&
              deps.onReadyForTranscription !== undefined &&
              (!recordingAlreadyExists || newlyAttachedAudio || needsQueue)
            ) {
              const queued = await deps.onReadyForTranscription(recordingId);
              if (!queued.ok) {
                errors.push({
                  meetingKey: bucket.key,
                  message: `Failed to enqueue transcription: ${queued.error}`,
                });
                continue;
              }
            }

            meetings.push({
              recordingId,
              category: bucket.category,
              meetingFolder: bucket.meetingFolder,
              title: bucket.meetingFolder,
              audioStatus,
              blobId: audioBlobId,
              durationMs: reportedDurationMs,
              transcriptSegmentCount:
                allSegments.length > 0
                  ? allSegments.length
                  : existingSegmentCount,
              summaryCount: persistedSummariesForMeeting.length,
              reassembledSplitAudio: reassembledSplit,
            });
            imported += 1;
          } finally {
            if (cleanupAudioPath !== undefined) {
              await rm(cleanupAudioPath, { force: true });
            }
          }
        }

        return ok({
          sourcePath: trimmedPath,
          layout: collected.value.layout,
          imported,
          skipped,
          transcriptsImported,
          summariesImported,
          splitAudioReassembled,
          meetings,
          summaries,
          errors,
        });
      } finally {
        await rm(workDir, { recursive: true, force: true });
      }
    },
  };
}
