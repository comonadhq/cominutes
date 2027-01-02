import {
  deriveDeviceId,
  err,
  ok,
  type CryptoHashAdapter,
  type DeviceId,
  type Ed25519PublicKeyHex,
  type IdentityError,
  type Result,
} from "@cominutes/core";

export type Ed25519KeyPair = {
  readonly publicKeyHex: Ed25519PublicKeyHex;
  readonly privateKeyDer: Uint8Array;
};

export type DeviceIdentity = Ed25519KeyPair & {
  readonly deviceId: DeviceId;
};

export type Ed25519CryptoAdapter = CryptoHashAdapter & {
  readonly generateEd25519KeyPair: () => Ed25519KeyPair;
  readonly signEd25519: (
    message: Uint8Array,
    privateKeyDer: Uint8Array,
  ) => Uint8Array;
  readonly verifyEd25519: (
    message: Uint8Array,
    signature: Uint8Array,
    publicKeyHex: Ed25519PublicKeyHex,
  ) => boolean;
  readonly randomBytes: (length: number) => Uint8Array;
  readonly constantTimeEqualStrings: (left: string, right: string) => boolean;
};

const LOWERCASE_HEX_RE = /^[0-9a-f]+$/;
const UTF8_ENCODER = new TextEncoder();

export function encodeLengthPrefixedFields(
  fields: readonly string[],
): Uint8Array {
  const encodedFields = fields.map((field) => UTF8_ENCODER.encode(field));
  let totalBytes = 4;
  for (const bytes of encodedFields) {
    totalBytes += 4 + bytes.byteLength;
  }
  const out = new Uint8Array(totalBytes);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  view.setUint32(0, encodedFields.length, false);
  let offset = 4;
  for (const bytes of encodedFields) {
    view.setUint32(offset, bytes.byteLength, false);
    offset += 4;
    out.set(bytes, offset);
    offset += bytes.byteLength;
  }
  return out;
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) {
    out += byte.toString(16).padStart(2, "0");
  }
  return out;
}

export function hexToBytes(
  hex: string,
  expectedByteLength?: number,
): Uint8Array | undefined {
  if (hex.length === 0 || hex.length % 2 !== 0 || !LOWERCASE_HEX_RE.test(hex)) {
    return undefined;
  }
  const byteLength = hex.length / 2;
  if (expectedByteLength !== undefined && byteLength !== expectedByteLength) {
    return undefined;
  }
  const out = new Uint8Array(byteLength);
  for (let i = 0; i < byteLength; i++) {
    const parsed = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    if (!Number.isSafeInteger(parsed)) {
      return undefined;
    }
    out[i] = parsed;
  }
  return out;
}

export async function generateDeviceIdentity(
  crypto: Ed25519CryptoAdapter,
): Promise<Result<DeviceIdentity, IdentityError>> {
  const keyPair = crypto.generateEd25519KeyPair();
  const deviceIdRes = await deriveDeviceId(keyPair.publicKeyHex, crypto);
  if (!deviceIdRes.ok) {
    return err(deviceIdRes.error);
  }
  return ok({
    deviceId: deviceIdRes.value,
    publicKeyHex: keyPair.publicKeyHex,
    privateKeyDer: keyPair.privateKeyDer,
  });
}
