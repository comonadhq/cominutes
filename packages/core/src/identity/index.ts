import type { CryptoHashAdapter } from "../blobs/types";
import { err, ok, type Result } from "../result";

declare const DeviceIdBrand: unique symbol;
export type DeviceId = string & { readonly [DeviceIdBrand]: "DeviceId" };

declare const Ed25519PublicKeyHexBrand: unique symbol;
export type Ed25519PublicKeyHex = string & {
  readonly [Ed25519PublicKeyHexBrand]: "Ed25519PublicKeyHex";
};

const DEVICE_ID_RE = /^dev_[0-9a-f]{32}$/;
const ED25519_PUBKEY_HEX_RE = /^[0-9a-f]{64}$/;

function isDeviceId(value: string): value is DeviceId {
  return DEVICE_ID_RE.test(value);
}

function isEd25519PublicKeyHex(value: string): value is Ed25519PublicKeyHex {
  return ED25519_PUBKEY_HEX_RE.test(value);
}

export type IdentityError =
  | { readonly kind: "invalid-device-id"; readonly value: unknown }
  | { readonly kind: "invalid-public-key"; readonly value: unknown }
  | { readonly kind: "device-id-mismatch"; readonly expected: DeviceId }
  | { readonly kind: "invalid-device-label" }
  | { readonly kind: "invalid-timestamp" };

export function parseDeviceId(input: unknown): Result<DeviceId, IdentityError> {
  if (typeof input !== "string" || !isDeviceId(input)) {
    return err({ kind: "invalid-device-id", value: input });
  }
  return ok(input);
}

export function parseEd25519PublicKeyHex(
  input: unknown,
): Result<Ed25519PublicKeyHex, IdentityError> {
  if (typeof input !== "string" || !isEd25519PublicKeyHex(input)) {
    return err({ kind: "invalid-public-key", value: input });
  }
  return ok(input);
}

export async function deriveDeviceId(
  publicKeyHex: Ed25519PublicKeyHex,
  hash: CryptoHashAdapter,
): Promise<Result<DeviceId, IdentityError>> {
  const bytes = new TextEncoder().encode(`cominutes-ed25519:${publicKeyHex}`);
  const digest = await hash.sha256Hex([bytes]);
  return parseDeviceId(`dev_${digest.slice(0, 32)}`);
}

export type PairedDevice = {
  readonly status: "Paired";
  readonly deviceId: DeviceId;
  readonly label: string;
  readonly publicKeyHex: Ed25519PublicKeyHex;
  readonly createdAtMs: number;
};

export type RevokedDevice = {
  readonly status: "Revoked";
  readonly deviceId: DeviceId;
  readonly label: string;
  readonly publicKeyHex: Ed25519PublicKeyHex;
  readonly createdAtMs: number;
  readonly revokedAtMs: number;
  readonly revokedReason: string;
};

export type DeviceRecord = PairedDevice | RevokedDevice;

export type CreatePairedDeviceInput = {
  readonly label: string;
  readonly publicKeyHex: Ed25519PublicKeyHex;
  readonly createdAtMs: number;
  readonly hash: CryptoHashAdapter;
  readonly deviceId?: DeviceId;
};

export async function createPairedDevice(
  input: CreatePairedDeviceInput,
): Promise<Result<PairedDevice, IdentityError>> {
  const label = input.label.trim();
  const publicKeyHex = input.publicKeyHex;
  const createdAtMs = input.createdAtMs;
  const requestedDeviceId = input.deviceId;
  const hash = input.hash;

  if (label.length === 0) {
    return err({ kind: "invalid-device-label" });
  }
  if (!Number.isInteger(createdAtMs) || createdAtMs < 0) {
    return err({ kind: "invalid-timestamp" });
  }
  const keyRes = parseEd25519PublicKeyHex(publicKeyHex);
  if (!keyRes.ok) return keyRes;

  const derived = await deriveDeviceId(keyRes.value, hash);
  if (!derived.ok) return derived;
  if (requestedDeviceId !== undefined && requestedDeviceId !== derived.value) {
    return err({ kind: "device-id-mismatch", expected: derived.value });
  }
  return ok(
    Object.freeze({
      status: "Paired",
      deviceId: derived.value,
      label,
      publicKeyHex: keyRes.value,
      createdAtMs,
    }),
  );
}

export function revokeDevice(
  device: DeviceRecord,
  revokedAtMs: number,
  reason: string,
): RevokedDevice {
  switch (device.status) {
    case "Revoked":
      return device;
    case "Paired":
      return Object.freeze({
        status: "Revoked",
        deviceId: device.deviceId,
        label: device.label,
        publicKeyHex: device.publicKeyHex,
        createdAtMs: device.createdAtMs,
        revokedAtMs,
        revokedReason: reason.trim().length > 0 ? reason.trim() : "revoked",
      });
    default: {
      const exhaustive: never = device;
      return exhaustive;
    }
  }
}

export function isDeviceAuthorized(device: DeviceRecord): boolean {
  switch (device.status) {
    case "Paired":
      return true;
    case "Revoked":
      return false;
    default: {
      const exhaustive: never = device;
      return exhaustive;
    }
  }
}
