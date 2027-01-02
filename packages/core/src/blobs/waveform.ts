import { err, ok, type Result } from "../result";

export const MAX_WAVEFORM_BUCKETS = 4096;

export type WaveformPeaks = {
  readonly version: 1;
  readonly bucketCount: number;
  readonly peaks: readonly number[];
};

export type WaveformError = {
  readonly kind: "invalid-waveform";
  readonly message: string;
};

export function computeWaveformPeaks(
  samples: Float32Array | readonly number[],
  bucketCount: number,
): Result<WaveformPeaks, WaveformError> {
  if (!(samples instanceof Float32Array) && !Array.isArray(samples)) {
    return err({
      kind: "invalid-waveform",
      message: "Audio samples must be a Float32Array or Array",
    });
  }
  if (samples.length === 0) {
    return err({
      kind: "invalid-waveform",
      message: "Audio samples must not be empty",
    });
  }
  if (
    !Number.isInteger(bucketCount) ||
    bucketCount < 1 ||
    bucketCount > MAX_WAVEFORM_BUCKETS
  ) {
    return err({
      kind: "invalid-waveform",
      message: "Bucket count must be an integer between 1 and 4096",
    });
  }

  const peaks: number[] = [];
  for (let bucket = 0; bucket < bucketCount; bucket++) {
    const start = Math.floor((bucket * samples.length) / bucketCount);
    const rawEnd = Math.floor(((bucket + 1) * samples.length) / bucketCount);
    const end = Math.max(start + 1, Math.min(rawEnd, samples.length));
    let maxAmp = 0;
    for (let i = start; i < end; i++) {
      const sample = samples[i];
      if (sample === undefined || !Number.isFinite(sample)) continue;
      const clamped = Math.min(1, Math.abs(sample));
      if (clamped > maxAmp) maxAmp = clamped;
    }
    peaks.push(Math.round(maxAmp * 255));
  }

  return ok({ version: 1, bucketCount, peaks });
}

export function serializeWaveformPeaks(peaks: WaveformPeaks): string {
  return JSON.stringify(peaks);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function decodeWaveformPeaks(
  input: unknown,
): Result<WaveformPeaks, WaveformError> {
  if (
    !isRecord(input) ||
    !Object.hasOwn(input, "version") ||
    input["version"] !== 1
  ) {
    return err({
      kind: "invalid-waveform",
      message: "Waveform version must be 1",
    });
  }
  const rawPeaks = Object.hasOwn(input, "peaks") ? input["peaks"] : undefined;
  if (
    !Array.isArray(rawPeaks) ||
    Object.getPrototypeOf(rawPeaks) !== Array.prototype ||
    rawPeaks.length === 0 ||
    rawPeaks.length > MAX_WAVEFORM_BUCKETS
  ) {
    return err({
      kind: "invalid-waveform",
      message: "Waveform peaks must be a non-empty bounded array",
    });
  }
  const peaks: number[] = [];
  for (let i = 0; i < rawPeaks.length; i++) {
    if (!Object.hasOwn(rawPeaks, i)) {
      return err({
        kind: "invalid-waveform",
        message: "Waveform peaks array must not be sparse",
      });
    }
    const item: unknown = rawPeaks[i];
    if (
      typeof item !== "number" ||
      !Number.isInteger(item) ||
      item < 0 ||
      item > 255
    ) {
      return err({
        kind: "invalid-waveform",
        message: "Every waveform peak must be an integer between 0 and 255",
      });
    }
    peaks.push(item);
  }
  const rawCount = Object.hasOwn(input, "bucketCount")
    ? input["bucketCount"]
    : undefined;
  if (rawCount !== peaks.length) {
    return err({
      kind: "invalid-waveform",
      message: "Waveform bucketCount must match peaks length",
    });
  }
  return ok({ version: 1, bucketCount: peaks.length, peaks });
}

export function parseWaveformPeaks(
  raw: string,
): Result<WaveformPeaks, WaveformError> {
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch {
    return err({ kind: "invalid-waveform", message: "Invalid waveform JSON" });
  }
  return decodeWaveformPeaks(decoded);
}
