import {
  err,
  ok,
  parseDeviceId,
  parseEd25519PublicKeyHex,
  type DeviceId,
  type Ed25519PublicKeyHex,
  type Result,
} from "@cominutes/core";
import {
  bytesToHex,
  encodeLengthPrefixedFields,
  hexToBytes,
  type DeviceIdentity,
  type Ed25519CryptoAdapter,
} from "../auth/index";
import { normalizeVerificationCode, type PairingQrPayload } from "./qr";

const PAIRING_PROOF_DOMAIN = "cominutes-hub-pair-v1";
const SESSION_ID_RE = /^pair_[0-9a-f]{32}$/;
const CHALLENGE_HEX_RE = /^[0-9a-f]{64}$/;
const ED25519_SIG_HEX_RE = /^[0-9a-f]{128}$/;

export type CompletePairingRequest = {
  readonly sessionId: string;
  readonly hubDeviceId: DeviceId;
  readonly challengeHex: string;
  readonly verificationCode: string;
  readonly candidateDeviceId: DeviceId;
  readonly candidatePublicKeyHex: Ed25519PublicKeyHex;
  readonly candidateLabel: string;
  readonly signatureHex: string;
};

export type SignPairingProofInput = {
  readonly qr: PairingQrPayload;
  readonly verificationCode: string;
  readonly candidateIdentity: DeviceIdentity;
  readonly candidateLabel: string;
};

export type PairingProtocolError = {
  readonly kind: "invalid-pairing-request";
  readonly message: string;
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizeLabel(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 128 || /[\r\n]/.test(trimmed)) {
    return undefined;
  }
  return trimmed;
}

export function canonicalPairingTranscript(input: {
  readonly sessionId: string;
  readonly hubDeviceId: DeviceId;
  readonly hubPublicKeyHex: Ed25519PublicKeyHex;
  readonly challengeHex: string;
  readonly verificationCode: string;
  readonly expiresAtMs: number;
  readonly candidateDeviceId: DeviceId;
  readonly candidatePublicKeyHex: Ed25519PublicKeyHex;
  readonly candidateLabel: string;
}): Uint8Array {
  return encodeLengthPrefixedFields([
    PAIRING_PROOF_DOMAIN,
    input.sessionId,
    input.hubDeviceId,
    input.hubPublicKeyHex,
    input.challengeHex,
    normalizeVerificationCode(input.verificationCode),
    String(input.expiresAtMs),
    input.candidateDeviceId,
    input.candidatePublicKeyHex,
    input.candidateLabel.trim(),
  ]);
}

export function signPairingProof(
  input: SignPairingProofInput,
  crypto: Ed25519CryptoAdapter,
): Result<CompletePairingRequest, PairingProtocolError> {
  const label = sanitizeLabel(input.candidateLabel);
  if (label === undefined) {
    return err({
      kind: "invalid-pairing-request",
      message: "candidateLabel must be 1-128 single-line characters",
    });
  }
  const normalizedCode = normalizeVerificationCode(input.verificationCode);
  if (normalizedCode.length < 6) {
    return err({
      kind: "invalid-pairing-request",
      message: "verificationCode is too short",
    });
  }
  const transcript = canonicalPairingTranscript({
    sessionId: input.qr.sessionId,
    hubDeviceId: input.qr.hubDeviceId,
    hubPublicKeyHex: input.qr.hubPublicKeyHex,
    challengeHex: input.qr.challengeHex,
    verificationCode: normalizedCode,
    expiresAtMs: input.qr.expiresAtMs,
    candidateDeviceId: input.candidateIdentity.deviceId,
    candidatePublicKeyHex: input.candidateIdentity.publicKeyHex,
    candidateLabel: label,
  });
  const sigBytes = crypto.signEd25519(
    transcript,
    input.candidateIdentity.privateKeyDer,
  );
  return ok({
    sessionId: input.qr.sessionId,
    hubDeviceId: input.qr.hubDeviceId,
    challengeHex: input.qr.challengeHex,
    verificationCode: normalizedCode,
    candidateDeviceId: input.candidateIdentity.deviceId,
    candidatePublicKeyHex: input.candidateIdentity.publicKeyHex,
    candidateLabel: label,
    signatureHex: bytesToHex(sigBytes),
  });
}

export function parseCompletePairingRequest(
  raw: unknown,
): Result<CompletePairingRequest, PairingProtocolError> {
  if (!isPlainRecord(raw)) {
    return err({
      kind: "invalid-pairing-request",
      message: "Pairing request must be an object",
    });
  }
  const sessionId = raw["sessionId"];
  if (typeof sessionId !== "string" || !SESSION_ID_RE.test(sessionId)) {
    return err({
      kind: "invalid-pairing-request",
      message: "Invalid sessionId",
    });
  }
  const hubDeviceIdRes = parseDeviceId(raw["hubDeviceId"]);
  if (!hubDeviceIdRes.ok) {
    return err({
      kind: "invalid-pairing-request",
      message: "Invalid hubDeviceId",
    });
  }
  const challengeHex = raw["challengeHex"];
  if (
    typeof challengeHex !== "string" ||
    !CHALLENGE_HEX_RE.test(challengeHex)
  ) {
    return err({
      kind: "invalid-pairing-request",
      message: "Invalid challengeHex",
    });
  }
  const rawCode = raw["verificationCode"];
  if (typeof rawCode !== "string") {
    return err({
      kind: "invalid-pairing-request",
      message: "Invalid verificationCode",
    });
  }
  const verificationCode = normalizeVerificationCode(rawCode);
  if (verificationCode.length < 6) {
    return err({
      kind: "invalid-pairing-request",
      message: "verificationCode is too short",
    });
  }
  const candidateDeviceIdRes = parseDeviceId(raw["candidateDeviceId"]);
  if (!candidateDeviceIdRes.ok) {
    return err({
      kind: "invalid-pairing-request",
      message: "Invalid candidateDeviceId",
    });
  }
  const candidateKeyRes = parseEd25519PublicKeyHex(
    raw["candidatePublicKeyHex"],
  );
  if (!candidateKeyRes.ok) {
    return err({
      kind: "invalid-pairing-request",
      message: "Invalid candidatePublicKeyHex",
    });
  }
  const candidateLabel = sanitizeLabel(raw["candidateLabel"]);
  if (candidateLabel === undefined) {
    return err({
      kind: "invalid-pairing-request",
      message: "Invalid candidateLabel",
    });
  }
  const rawSig = raw["signatureHex"];
  if (typeof rawSig !== "string") {
    return err({
      kind: "invalid-pairing-request",
      message: "Invalid signatureHex",
    });
  }
  const signatureHex = rawSig.trim().toLowerCase();
  if (!ED25519_SIG_HEX_RE.test(signatureHex)) {
    return err({
      kind: "invalid-pairing-request",
      message: "Invalid Ed25519 signatureHex",
    });
  }

  return ok({
    sessionId,
    hubDeviceId: hubDeviceIdRes.value,
    challengeHex,
    verificationCode,
    candidateDeviceId: candidateDeviceIdRes.value,
    candidatePublicKeyHex: candidateKeyRes.value,
    candidateLabel,
    signatureHex,
  });
}

export function verifyPairingProofSignature(input: {
  readonly request: CompletePairingRequest;
  readonly hubPublicKeyHex: Ed25519PublicKeyHex;
  readonly expiresAtMs: number;
  readonly crypto: Ed25519CryptoAdapter;
}): boolean {
  const sigBytes = hexToBytes(input.request.signatureHex, 64);
  if (sigBytes === undefined) {
    return false;
  }
  const transcript = canonicalPairingTranscript({
    sessionId: input.request.sessionId,
    hubDeviceId: input.request.hubDeviceId,
    hubPublicKeyHex: input.hubPublicKeyHex,
    challengeHex: input.request.challengeHex,
    verificationCode: input.request.verificationCode,
    expiresAtMs: input.expiresAtMs,
    candidateDeviceId: input.request.candidateDeviceId,
    candidatePublicKeyHex: input.request.candidatePublicKeyHex,
    candidateLabel: input.request.candidateLabel,
  });
  return input.crypto.verifyEd25519(
    transcript,
    sigBytes,
    input.request.candidatePublicKeyHex,
  );
}
