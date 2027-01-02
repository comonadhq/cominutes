import { err, ok, type DeviceId, type Result } from "@cominutes/core";

export type ReplayCacheError =
  | {
      readonly kind: "replay-detected";
      readonly deviceId: DeviceId;
      readonly nonce: string;
    }
  | { readonly kind: "replay-cache-full"; readonly maxEntries: number }
  | { readonly kind: "invalid-timestamp"; readonly value: number };

export type ReplayNonceCacheOptions = {
  readonly windowMs?: number | undefined;
  readonly maxEntries?: number | undefined;
  readonly maxEntriesPerDevice?: number | undefined;
};

export type ReplayNonceCache = {
  readonly checkAndRecord: (
    deviceId: DeviceId,
    nonce: string,
    nowMs: number,
  ) => Result<void, ReplayCacheError>;
  readonly size: () => number;
};

const DEFAULT_WINDOW_MS = 120_000;
const DEFAULT_MAX_ENTRIES = 10_000;
const DEFAULT_MAX_ENTRIES_PER_DEVICE = 1_000;

type ReplayEntry = {
  readonly deviceId: DeviceId;
  readonly expiresAtMs: number;
};

export function createReplayNonceCache(
  options: ReplayNonceCacheOptions = {},
): ReplayNonceCache {
  const windowMs =
    options.windowMs !== undefined &&
    Number.isSafeInteger(options.windowMs) &&
    options.windowMs > 0
      ? options.windowMs
      : DEFAULT_WINDOW_MS;
  const maxEntries =
    options.maxEntries !== undefined &&
    Number.isSafeInteger(options.maxEntries) &&
    options.maxEntries > 0
      ? options.maxEntries
      : DEFAULT_MAX_ENTRIES;
  const configuredPerDevice =
    options.maxEntriesPerDevice !== undefined &&
    Number.isSafeInteger(options.maxEntriesPerDevice) &&
    options.maxEntriesPerDevice > 0
      ? options.maxEntriesPerDevice
      : DEFAULT_MAX_ENTRIES_PER_DEVICE;
  const maxEntriesPerDevice = Math.min(configuredPerDevice, maxEntries);

  const entries = new Map<string, ReplayEntry>();
  const deviceCounts = new Map<DeviceId, number>();

  function decrementDeviceCount(deviceId: DeviceId): void {
    const remaining = (deviceCounts.get(deviceId) ?? 1) - 1;
    if (remaining <= 0) {
      deviceCounts.delete(deviceId);
    } else {
      deviceCounts.set(deviceId, remaining);
    }
  }

  function pruneExpired(nowMs: number): void {
    for (const [key, entry] of entries) {
      if (entry.expiresAtMs < nowMs) {
        entries.delete(key);
        decrementDeviceCount(entry.deviceId);
      }
    }
  }

  return {
    checkAndRecord(
      deviceId: DeviceId,
      nonce: string,
      nowMs: number,
    ): Result<void, ReplayCacheError> {
      if (
        !Number.isSafeInteger(nowMs) ||
        nowMs < 0 ||
        !Number.isSafeInteger(nowMs + windowMs)
      ) {
        return err({ kind: "invalid-timestamp", value: nowMs });
      }
      pruneExpired(nowMs);
      const cacheKey = `${deviceId}:${nonce}`;
      const existing = entries.get(cacheKey);
      if (existing !== undefined && existing.expiresAtMs >= nowMs) {
        return err({ kind: "replay-detected", deviceId, nonce });
      }
      const currentDeviceCount = deviceCounts.get(deviceId) ?? 0;
      if (currentDeviceCount >= maxEntriesPerDevice) {
        return err({
          kind: "replay-cache-full",
          maxEntries: maxEntriesPerDevice,
        });
      }
      if (entries.size >= maxEntries) {
        return err({ kind: "replay-cache-full", maxEntries });
      }
      entries.set(cacheKey, { deviceId, expiresAtMs: nowMs + windowMs });
      deviceCounts.set(deviceId, currentDeviceCount + 1);
      return ok(undefined);
    },

    size(): number {
      return entries.size;
    },
  };
}
