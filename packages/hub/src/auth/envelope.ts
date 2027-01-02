import {
  err,
  isDeviceAuthorized,
  ok,
  parseDeviceId,
  type DeviceId,
  type PairedDevice,
  type Result,
} from "@cominutes/core";
import {
  HUB_ROUTE_HEADER,
  parseHubHttpMethod,
  parseHubRoute,
  type HubHttpMethod,
  type HubRoute,
} from "../transport/index";
import {
  bytesToHex,
  encodeLengthPrefixedFields,
  hexToBytes,
  type DeviceIdentity,
  type Ed25519CryptoAdapter,
} from "./crypto";
import type { PeerRegistry, PeerRegistryError } from "./peers";
import type { ReplayNonceCache } from "./replay";

export const AUTH_HEADERS = {
  deviceId: "x-cominutes-device-id",
  timestampMs: "x-cominutes-timestamp-ms",
  nonce: "x-cominutes-nonce",
  bodySha256: "x-cominutes-body-sha256",
  signature: "x-cominutes-signature",
} as const;

export const DEFAULT_MAX_CLOCK_SKEW_MS = 60_000;

const ENVELOPE_DOMAIN = "cominutes-hub-auth-v1";
const NONCE_RE = /^[A-Za-z0-9._-]{16,128}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const ED25519_SIG_HEX_RE = /^[0-9a-f]{128}$/;
const SAFE_PATH_RE = /^\/[^\s\r\n]*$/;

export type SignedRequestEnvelope = {
  readonly deviceId: DeviceId;
  readonly timestampMs: number;
  readonly nonce: string;
  readonly method: HubHttpMethod;
  readonly path: string;
  readonly bodySha256: string;
  readonly signatureHex: string;
};

export type SignRequestEnvelopeInput = {
  readonly identity: DeviceIdentity;
  readonly timestampMs: number;
  readonly nonce: string;
  readonly method: HubHttpMethod;
  readonly path: string;
  readonly body: Uint8Array;
};

export type AuthError =
  | { readonly kind: "missing-auth-header"; readonly header: string }
  | {
      readonly kind: "invalid-auth-header";
      readonly header: string;
      readonly message: string;
    }
  | { readonly kind: "invalid-method"; readonly value: string }
  | { readonly kind: "invalid-path"; readonly value: string }
  | { readonly kind: "invalid-route"; readonly value: unknown }
  | {
      readonly kind: "body-digest-mismatch";
      readonly expected: string;
      readonly actual: string;
    }
  | {
      readonly kind: "clock-skew-exceeded";
      readonly nowMs: number;
      readonly timestampMs: number;
      readonly maxClockSkewMs: number;
    }
  | { readonly kind: "unknown-peer"; readonly deviceId: DeviceId }
  | { readonly kind: "peer-revoked"; readonly deviceId: DeviceId }
  | { readonly kind: "invalid-signature"; readonly deviceId: DeviceId }
  | {
      readonly kind: "replay-detected";
      readonly deviceId: DeviceId;
      readonly nonce: string;
    }
  | { readonly kind: "replay-cache-full"; readonly maxEntries: number }
  | { readonly kind: "peer-registry-error"; readonly error: PeerRegistryError };

export type AuthenticatedRequest = {
  readonly peer: PairedDevice;
  readonly route: HubRoute;
  readonly envelope: SignedRequestEnvelope;
};

export type AuthenticateRequestInput = {
  readonly headers: Readonly<Record<string, string>>;
  readonly method: string;
  readonly path: string;
  readonly body: Uint8Array;
  readonly route: HubRoute;
  readonly nowMs: number;
  readonly maxClockSkewMs?: number | undefined;
  readonly peers: PeerRegistry;
  readonly replayCache: ReplayNonceCache;
  readonly crypto: Ed25519CryptoAdapter;
};

export function canonicalEnvelopeTranscript(
  fields: Omit<SignedRequestEnvelope, "signatureHex">,
): Uint8Array {
  return encodeLengthPrefixedFields([
    ENVELOPE_DOMAIN,
    fields.deviceId,
    String(fields.timestampMs),
    fields.nonce,
    fields.method,
    fields.path,
    fields.bodySha256,
  ]);
}

function readHeaderCaseInsensitive(
  headers: Readonly<Record<string, string>>,
  target: string,
): string | undefined {
  const lowerTarget = target.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lowerTarget) {
      return value;
    }
  }
  return undefined;
}

export async function signRequestEnvelope(
  input: SignRequestEnvelopeInput,
  crypto: Ed25519CryptoAdapter,
): Promise<Result<SignedRequestEnvelope, AuthError>> {
  if (!Number.isSafeInteger(input.timestampMs) || input.timestampMs < 0) {
    return err({
      kind: "invalid-auth-header",
      header: AUTH_HEADERS.timestampMs,
      message: "timestampMs must be a non-negative safe integer",
    });
  }
  if (!NONCE_RE.test(input.nonce)) {
    return err({
      kind: "invalid-auth-header",
      header: AUTH_HEADERS.nonce,
      message: "nonce must be 16-128 URL-safe characters",
    });
  }
  if (!SAFE_PATH_RE.test(input.path)) {
    return err({ kind: "invalid-path", value: input.path });
  }
  const bodySha256 = await crypto.sha256Hex([input.body]);
  const unsigned = {
    deviceId: input.identity.deviceId,
    timestampMs: input.timestampMs,
    nonce: input.nonce,
    method: input.method,
    path: input.path,
    bodySha256,
  };
  const transcript = canonicalEnvelopeTranscript(unsigned);
  const sigBytes = crypto.signEd25519(transcript, input.identity.privateKeyDer);
  const signatureHex = bytesToHex(sigBytes);
  return ok({
    ...unsigned,
    signatureHex,
  });
}

export function encodeAuthHeaders(
  envelope: SignedRequestEnvelope,
  route?: HubRoute,
): Record<string, string> {
  const out: Record<string, string> = {
    [AUTH_HEADERS.deviceId]: envelope.deviceId,
    [AUTH_HEADERS.timestampMs]: String(envelope.timestampMs),
    [AUTH_HEADERS.nonce]: envelope.nonce,
    [AUTH_HEADERS.bodySha256]: envelope.bodySha256,
    [AUTH_HEADERS.signature]: envelope.signatureHex,
  };
  if (route !== undefined) {
    out[HUB_ROUTE_HEADER] = route;
  }
  return out;
}

export function parseRequestEnvelopeFromHeaders(
  headers: Readonly<Record<string, string>>,
  rawMethod: string,
  path: string,
  actualBodySha256: string,
): Result<SignedRequestEnvelope, AuthError> {
  const method = parseHubHttpMethod(rawMethod);
  if (method === undefined) {
    return err({ kind: "invalid-method", value: rawMethod });
  }
  if (!SAFE_PATH_RE.test(path)) {
    return err({ kind: "invalid-path", value: path });
  }

  const rawDeviceId = readHeaderCaseInsensitive(headers, AUTH_HEADERS.deviceId);
  if (rawDeviceId === undefined) {
    return err({ kind: "missing-auth-header", header: AUTH_HEADERS.deviceId });
  }
  const deviceIdRes = parseDeviceId(rawDeviceId.trim());
  if (!deviceIdRes.ok) {
    return err({
      kind: "invalid-auth-header",
      header: AUTH_HEADERS.deviceId,
      message: "Invalid DeviceId format",
    });
  }

  const rawTimestamp = readHeaderCaseInsensitive(
    headers,
    AUTH_HEADERS.timestampMs,
  );
  if (rawTimestamp === undefined) {
    return err({
      kind: "missing-auth-header",
      header: AUTH_HEADERS.timestampMs,
    });
  }
  const trimmedTs = rawTimestamp.trim();
  if (!/^\d{1,16}$/.test(trimmedTs)) {
    return err({
      kind: "invalid-auth-header",
      header: AUTH_HEADERS.timestampMs,
      message: "Invalid timestampMs",
    });
  }
  const timestampMs = Number(trimmedTs);
  if (!Number.isSafeInteger(timestampMs) || timestampMs < 0) {
    return err({
      kind: "invalid-auth-header",
      header: AUTH_HEADERS.timestampMs,
      message: "timestampMs out of safe range",
    });
  }

  const rawNonce = readHeaderCaseInsensitive(headers, AUTH_HEADERS.nonce);
  if (rawNonce === undefined) {
    return err({ kind: "missing-auth-header", header: AUTH_HEADERS.nonce });
  }
  const nonce = rawNonce.trim();
  if (!NONCE_RE.test(nonce)) {
    return err({
      kind: "invalid-auth-header",
      header: AUTH_HEADERS.nonce,
      message: "Invalid nonce",
    });
  }

  const rawBodySha = readHeaderCaseInsensitive(
    headers,
    AUTH_HEADERS.bodySha256,
  );
  if (rawBodySha === undefined) {
    return err({
      kind: "missing-auth-header",
      header: AUTH_HEADERS.bodySha256,
    });
  }
  const bodySha256 = rawBodySha.trim().toLowerCase();
  if (!SHA256_HEX_RE.test(bodySha256)) {
    return err({
      kind: "invalid-auth-header",
      header: AUTH_HEADERS.bodySha256,
      message: "Invalid body SHA-256 digest",
    });
  }
  if (bodySha256 !== actualBodySha256) {
    return err({
      kind: "body-digest-mismatch",
      expected: bodySha256,
      actual: actualBodySha256,
    });
  }

  const rawSig = readHeaderCaseInsensitive(headers, AUTH_HEADERS.signature);
  if (rawSig === undefined) {
    return err({
      kind: "missing-auth-header",
      header: AUTH_HEADERS.signature,
    });
  }
  const signatureHex = rawSig.trim().toLowerCase();
  if (!ED25519_SIG_HEX_RE.test(signatureHex)) {
    return err({
      kind: "invalid-auth-header",
      header: AUTH_HEADERS.signature,
      message: "Invalid Ed25519 signature hex",
    });
  }

  return ok({
    deviceId: deviceIdRes.value,
    timestampMs,
    nonce,
    method,
    path,
    bodySha256,
    signatureHex,
  });
}

export async function authenticateRequest(
  input: AuthenticateRequestInput,
): Promise<Result<AuthenticatedRequest, AuthError>> {
  const routeRes = parseHubRoute(input.route);
  if (!routeRes.ok) {
    return err({ kind: "invalid-route", value: input.route });
  }
  const route = routeRes.value;

  const actualBodySha256 = await input.crypto.sha256Hex([input.body]);
  const envelopeRes = parseRequestEnvelopeFromHeaders(
    input.headers,
    input.method,
    input.path,
    actualBodySha256,
  );
  if (!envelopeRes.ok) {
    return envelopeRes;
  }
  const envelope = envelopeRes.value;

  const maxClockSkewMs = input.maxClockSkewMs ?? DEFAULT_MAX_CLOCK_SKEW_MS;
  if (
    !Number.isSafeInteger(input.nowMs) ||
    input.nowMs < 0 ||
    Math.abs(input.nowMs - envelope.timestampMs) > maxClockSkewMs
  ) {
    return err({
      kind: "clock-skew-exceeded",
      nowMs: input.nowMs,
      timestampMs: envelope.timestampMs,
      maxClockSkewMs,
    });
  }

  const peerRes = await input.peers.getPeer(envelope.deviceId);
  if (!peerRes.ok) {
    return err({ kind: "peer-registry-error", error: peerRes.error });
  }
  const peer = peerRes.value;
  if (peer === undefined) {
    return err({ kind: "unknown-peer", deviceId: envelope.deviceId });
  }
  if (peer.status === "Revoked" || !isDeviceAuthorized(peer)) {
    return err({ kind: "peer-revoked", deviceId: envelope.deviceId });
  }

  const sigBytes = hexToBytes(envelope.signatureHex, 64);
  if (sigBytes === undefined) {
    return err({ kind: "invalid-signature", deviceId: envelope.deviceId });
  }
  const transcript = canonicalEnvelopeTranscript({
    deviceId: envelope.deviceId,
    timestampMs: envelope.timestampMs,
    nonce: envelope.nonce,
    method: envelope.method,
    path: envelope.path,
    bodySha256: envelope.bodySha256,
  });
  const sigValid = input.crypto.verifyEd25519(
    transcript,
    sigBytes,
    peer.publicKeyHex,
  );
  if (!sigValid) {
    return err({ kind: "invalid-signature", deviceId: envelope.deviceId });
  }

  const replayRes = input.replayCache.checkAndRecord(
    envelope.deviceId,
    envelope.nonce,
    input.nowMs,
  );
  if (!replayRes.ok) {
    switch (replayRes.error.kind) {
      case "replay-detected":
        return err(replayRes.error);
      case "replay-cache-full":
        return err(replayRes.error);
      case "invalid-timestamp":
        return err({
          kind: "clock-skew-exceeded",
          nowMs: input.nowMs,
          timestampMs: envelope.timestampMs,
          maxClockSkewMs,
        });
      default: {
        const exhaustive: never = replayRes.error;
        return exhaustive;
      }
    }
  }

  return ok({
    peer,
    route,
    envelope,
  });
}
