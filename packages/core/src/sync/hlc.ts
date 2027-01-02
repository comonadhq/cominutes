import { parseDeviceId, type DeviceId } from "../identity/index";
import { err, ok, type Result } from "../result";

export type Order = -1 | 0 | 1;

export type HlcStamp = {
  readonly wallMs: number;
  readonly counter: number;
  readonly deviceId: DeviceId;
};

export type HlcError =
  | { readonly kind: "invalid-hlc"; readonly message: string }
  | { readonly kind: "invalid-wall-time"; readonly value: unknown }
  | { readonly kind: "invalid-counter"; readonly value: unknown }
  | { readonly kind: "invalid-device-id"; readonly value: unknown }
  | { readonly kind: "counter-overflow" };

const UNSIGNED_INT_RE = /^\d{1,16}$/;
const HLC_PAD_WIDTH = 16;

function isValidNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function createHlc(
  deviceId: DeviceId,
  wallMs = 0,
  counter = 0,
): Result<HlcStamp, HlcError> {
  if (!isValidNonNegativeSafeInt(wallMs)) {
    return err({ kind: "invalid-wall-time", value: wallMs });
  }
  if (!isValidNonNegativeSafeInt(counter)) {
    return err({ kind: "invalid-counter", value: counter });
  }
  return ok({ wallMs, counter, deviceId });
}

export function compareHlc(left: HlcStamp, right: HlcStamp): Order {
  if (left.wallMs < right.wallMs) return -1;
  if (left.wallMs > right.wallMs) return 1;
  if (left.counter < right.counter) return -1;
  if (left.counter > right.counter) return 1;
  if (left.deviceId < right.deviceId) return -1;
  if (left.deviceId > right.deviceId) return 1;
  return 0;
}

export function tickHlc(
  clock: HlcStamp,
  nowMs: number,
): Result<HlcStamp, HlcError> {
  if (!isValidNonNegativeSafeInt(nowMs)) {
    return err({ kind: "invalid-wall-time", value: nowMs });
  }
  if (nowMs > clock.wallMs) {
    return ok({ wallMs: nowMs, counter: 0, deviceId: clock.deviceId });
  }
  if (clock.counter >= Number.MAX_SAFE_INTEGER) {
    return err({ kind: "counter-overflow" });
  }
  return ok({
    wallMs: clock.wallMs,
    counter: clock.counter + 1,
    deviceId: clock.deviceId,
  });
}

export function receiveHlc(
  local: HlcStamp,
  remote: HlcStamp,
  nowMs: number,
): Result<HlcStamp, HlcError> {
  if (!isValidNonNegativeSafeInt(nowMs)) {
    return err({ kind: "invalid-wall-time", value: nowMs });
  }
  const nextWall = Math.max(local.wallMs, remote.wallMs, nowMs);
  let nextCounter: number;
  if (nextWall === local.wallMs && nextWall === remote.wallMs) {
    const base = Math.max(local.counter, remote.counter);
    if (base >= Number.MAX_SAFE_INTEGER) {
      return err({ kind: "counter-overflow" });
    }
    nextCounter = base + 1;
  } else if (nextWall === local.wallMs) {
    if (local.counter >= Number.MAX_SAFE_INTEGER) {
      return err({ kind: "counter-overflow" });
    }
    nextCounter = local.counter + 1;
  } else if (nextWall === remote.wallMs) {
    if (remote.counter >= Number.MAX_SAFE_INTEGER) {
      return err({ kind: "counter-overflow" });
    }
    nextCounter = remote.counter + 1;
  } else {
    nextCounter = 0;
  }
  return ok({
    wallMs: nextWall,
    counter: nextCounter,
    deviceId: local.deviceId,
  });
}

export function serializeHlc(stamp: HlcStamp): string {
  const wall = String(stamp.wallMs).padStart(HLC_PAD_WIDTH, "0");
  const counter = String(stamp.counter).padStart(HLC_PAD_WIDTH, "0");
  return `${wall}:${counter}:${stamp.deviceId}`;
}

export function parseHlc(input: unknown): Result<HlcStamp, HlcError> {
  if (typeof input !== "string") {
    return err({ kind: "invalid-hlc", message: "HLC must be a string" });
  }
  const parts = input.split(":");
  if (parts.length !== 3) {
    return err({
      kind: "invalid-hlc",
      message: "HLC must have wallMs:counter:deviceId format",
    });
  }
  const rawWall = parts[0];
  const rawCounter = parts[1];
  const rawDevice = parts[2];
  if (
    rawWall === undefined ||
    rawCounter === undefined ||
    rawDevice === undefined
  ) {
    return err({ kind: "invalid-hlc", message: "Missing HLC segment" });
  }
  if (!UNSIGNED_INT_RE.test(rawWall)) {
    return err({ kind: "invalid-wall-time", value: rawWall });
  }
  if (!UNSIGNED_INT_RE.test(rawCounter)) {
    return err({ kind: "invalid-counter", value: rawCounter });
  }
  const wallMs = Number(rawWall);
  const counter = Number(rawCounter);
  if (!isValidNonNegativeSafeInt(wallMs)) {
    return err({ kind: "invalid-wall-time", value: rawWall });
  }
  if (!isValidNonNegativeSafeInt(counter)) {
    return err({ kind: "invalid-counter", value: rawCounter });
  }
  const deviceRes = parseDeviceId(rawDevice);
  if (!deviceRes.ok) {
    return err({ kind: "invalid-device-id", value: rawDevice });
  }
  return ok({ wallMs, counter, deviceId: deviceRes.value });
}

export function parseHlcStamp(input: unknown): Result<HlcStamp, HlcError> {
  if (!isRecord(input)) {
    return err({
      kind: "invalid-hlc",
      message: "HLC stamp must be an object",
    });
  }
  const wallMs = input["wallMs"];
  if (!isValidNonNegativeSafeInt(wallMs)) {
    return err({ kind: "invalid-wall-time", value: wallMs });
  }
  const counter = input["counter"];
  if (!isValidNonNegativeSafeInt(counter)) {
    return err({ kind: "invalid-counter", value: counter });
  }
  const deviceRes = parseDeviceId(input["deviceId"]);
  if (!deviceRes.ok) {
    return err({ kind: "invalid-device-id", value: input["deviceId"] });
  }
  return ok({ wallMs, counter, deviceId: deviceRes.value });
}
