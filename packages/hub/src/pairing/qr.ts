import {
  err,
  ok,
  parseDeviceId,
  parseEd25519PublicKeyHex,
  type DeviceId,
  type Ed25519PublicKeyHex,
  type Result,
} from "@cominutes/core";
import type { Ed25519CryptoAdapter } from "../auth/index";

export const PAIRING_QR_PREFIX = "cominutes-pair://v1?data=" as const;

const CROCKFORD_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const SESSION_ID_RE = /^pair_[0-9a-f]{32}$/;
const CHALLENGE_HEX_RE = /^[0-9a-f]{64}$/;

export type PairingQrPayload = {
  readonly version: 1;
  readonly sessionId: string;
  readonly hubDeviceId: DeviceId;
  readonly hubPublicKeyHex: Ed25519PublicKeyHex;
  readonly challengeHex: string;
  readonly expiresAtMs: number;
};

export type PairingQrError = {
  readonly kind: "invalid-qr-payload";
  readonly message: string;
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function encodeBase64UrlUtf8(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

function decodeBase64UrlUtf8(encoded: string): string | undefined {
  if (!/^[A-Za-z0-9_-]+$/.test(encoded)) {
    return undefined;
  }
  const padded = encoded
    .replaceAll("-", "+")
    .replaceAll("_", "/")
    .padEnd(Math.ceil(encoded.length / 4) * 4, "=");
  try {
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

export function encodePairingQrPayload(payload: PairingQrPayload): string {
  const canonicalJson = JSON.stringify({
    version: payload.version,
    sessionId: payload.sessionId,
    hubDeviceId: payload.hubDeviceId,
    hubPublicKeyHex: payload.hubPublicKeyHex,
    challengeHex: payload.challengeHex,
    expiresAtMs: payload.expiresAtMs,
  });
  return `${PAIRING_QR_PREFIX}${encodeBase64UrlUtf8(canonicalJson)}`;
}

export function decodePairingQrPayload(
  raw: unknown,
): Result<PairingQrPayload, PairingQrError> {
  if (typeof raw !== "string" || !raw.startsWith(PAIRING_QR_PREFIX)) {
    return err({
      kind: "invalid-qr-payload",
      message: "QR payload must start with cominutes-pair://v1?data=",
    });
  }
  const encoded = raw.slice(PAIRING_QR_PREFIX.length);
  const decodedJson = decodeBase64UrlUtf8(encoded);
  if (decodedJson === undefined) {
    return err({
      kind: "invalid-qr-payload",
      message: "QR payload base64url decoding failed",
    });
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(decodedJson);
  } catch {
    return err({
      kind: "invalid-qr-payload",
      message: "QR payload JSON is malformed",
    });
  }

  if (!isPlainRecord(parsed)) {
    return err({
      kind: "invalid-qr-payload",
      message: "QR payload must decode to an object",
    });
  }

  if (parsed["version"] !== 1) {
    return err({
      kind: "invalid-qr-payload",
      message: "Unsupported pairing QR payload version",
    });
  }

  const sessionId = parsed["sessionId"];
  if (typeof sessionId !== "string" || !SESSION_ID_RE.test(sessionId)) {
    return err({
      kind: "invalid-qr-payload",
      message: "Invalid pairing sessionId",
    });
  }

  const hubDeviceIdRes = parseDeviceId(parsed["hubDeviceId"]);
  if (!hubDeviceIdRes.ok) {
    return err({
      kind: "invalid-qr-payload",
      message: "Invalid hubDeviceId in QR payload",
    });
  }

  const hubPublicKeyRes = parseEd25519PublicKeyHex(parsed["hubPublicKeyHex"]);
  if (!hubPublicKeyRes.ok) {
    return err({
      kind: "invalid-qr-payload",
      message: "Invalid hubPublicKeyHex in QR payload",
    });
  }

  const challengeHex = parsed["challengeHex"];
  if (
    typeof challengeHex !== "string" ||
    !CHALLENGE_HEX_RE.test(challengeHex)
  ) {
    return err({
      kind: "invalid-qr-payload",
      message: "Invalid challengeHex in QR payload",
    });
  }

  const expiresAtMs = parsed["expiresAtMs"];
  if (
    typeof expiresAtMs !== "number" ||
    !Number.isSafeInteger(expiresAtMs) ||
    expiresAtMs < 0
  ) {
    return err({
      kind: "invalid-qr-payload",
      message: "Invalid expiresAtMs in QR payload",
    });
  }

  return ok({
    version: 1,
    sessionId,
    hubDeviceId: hubDeviceIdRes.value,
    hubPublicKeyHex: hubPublicKeyRes.value,
    challengeHex,
    expiresAtMs,
  });
}

export function normalizeVerificationCode(raw: string): string {
  const cleaned = raw
    .trim()
    .toUpperCase()
    .replaceAll("-", "")
    .replace(/\s+/g, "");
  if (cleaned.length === 8) {
    return `${cleaned.slice(0, 4)}-${cleaned.slice(4)}`;
  }
  return cleaned;
}

export function generateVerificationCode(crypto: Ed25519CryptoAdapter): string {
  const bytes = crypto.randomBytes(8);
  let chars = "";
  for (let i = 0; i < 8; i++) {
    const byte = bytes[i];
    if (byte === undefined) {
      throw new Error("Short random buffer when generating verification code");
    }
    const ch = CROCKFORD_ALPHABET[byte % CROCKFORD_ALPHABET.length];
    if (ch === undefined) {
      throw new Error("Crockford alphabet lookup failed");
    }
    chars += ch;
  }
  return `${chars.slice(0, 4)}-${chars.slice(4)}`;
}
