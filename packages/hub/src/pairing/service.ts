import {
  deriveDeviceId,
  err,
  ok,
  parseDeviceId,
  parseEd25519PublicKeyHex,
  type DeviceId,
  type Ed25519PublicKeyHex,
  type PairedDevice,
  type Result,
  type SqlAdapter,
  type SqlError,
  type SqlRow,
} from "@cominutes/core";
import {
  bytesToHex,
  type DeviceIdentity,
  type Ed25519CryptoAdapter,
  type PeerRegistry,
} from "../auth/index";
import {
  parseCompletePairingRequest,
  verifyPairingProofSignature,
  type CompletePairingRequest,
} from "./protocol";
import {
  encodePairingQrPayload,
  generateVerificationCode,
  normalizeVerificationCode,
} from "./qr";

export const DEFAULT_PAIRING_TTL_MS = 300_000;
export const DEFAULT_MAX_PAIRING_ATTEMPTS = 5;

export type PairingSession = {
  readonly sessionId: string;
  readonly hubDeviceId: DeviceId;
  readonly hubPublicKeyHex: Ed25519PublicKeyHex;
  readonly challengeHex: string;
  readonly verificationCode: string;
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
  readonly qrPayload: string;
};

export type CreatePairingSessionInput = {
  readonly nowMs: number;
  readonly ttlMs?: number | undefined;
};

export type PairingError =
  | SqlError
  | { readonly kind: "invalid-pairing-request"; readonly message: string }
  | { readonly kind: "invalid-ttl"; readonly value: number }
  | { readonly kind: "invalid-timestamp"; readonly value: number }
  | { readonly kind: "unknown-session"; readonly sessionId: string }
  | { readonly kind: "session-replayed"; readonly sessionId: string }
  | { readonly kind: "session-expired"; readonly sessionId: string }
  | { readonly kind: "session-locked"; readonly sessionId: string }
  | { readonly kind: "challenge-mismatch"; readonly sessionId: string }
  | { readonly kind: "invalid-verification-code"; readonly sessionId: string }
  | { readonly kind: "device-id-mismatch"; readonly expected: DeviceId }
  | { readonly kind: "invalid-signature" }
  | { readonly kind: "peer-revoked"; readonly deviceId: DeviceId }
  | { readonly kind: "peer-conflict"; readonly message: string }
  | { readonly kind: "corrupt-session-row"; readonly message: string };

export type PairingServiceDeps = {
  readonly sql: SqlAdapter;
  readonly peers: PeerRegistry;
  readonly crypto: Ed25519CryptoAdapter;
  readonly hubIdentity: DeviceIdentity;
  readonly maxFailedAttempts?: number | undefined;
};

export type PairingService = {
  readonly createSession: (
    input: CreatePairingSessionInput,
  ) => Promise<Result<PairingSession, PairingError>>;
  readonly completeSession: (
    request: CompletePairingRequest | unknown,
    nowMs: number,
  ) => Promise<Result<PairedDevice, PairingError>>;
};

type StoredSessionRow = {
  readonly sessionId: string;
  readonly hubDeviceId: DeviceId;
  readonly hubPublicKeyHex: Ed25519PublicKeyHex;
  readonly challengeHex: string;
  readonly verificationCode: string;
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
  readonly failedAttempts: number;
  readonly status: "Pending" | "Consumed" | "Expired" | "Locked";
};

function readString(row: SqlRow, key: string): string | undefined {
  const value = row[key];
  return typeof value === "string" ? value : undefined;
}

function readNonNegativeSafeInt(row: SqlRow, key: string): number | undefined {
  const value = row[key];
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

function parseSessionStatus(
  raw: unknown,
): StoredSessionRow["status"] | undefined {
  switch (raw) {
    case "Pending":
    case "Consumed":
    case "Expired":
    case "Locked":
      return raw;
    default:
      return undefined;
  }
}

function decodeSessionRow(row: SqlRow): Result<StoredSessionRow, PairingError> {
  const sessionId = readString(row, "session_id");
  const hubDeviceIdRes = parseDeviceId(row["hub_device_id"]);
  const hubPublicKeyRes = parseEd25519PublicKeyHex(row["hub_public_key_hex"]);
  const challengeHex = readString(row, "challenge_hex");
  const verificationCode = readString(row, "verification_code");
  const createdAtMs = readNonNegativeSafeInt(row, "created_at_ms");
  const expiresAtMs = readNonNegativeSafeInt(row, "expires_at_ms");
  const failedAttempts = readNonNegativeSafeInt(row, "failed_attempts");
  const status = parseSessionStatus(row["status"]);

  if (
    sessionId === undefined ||
    !hubDeviceIdRes.ok ||
    !hubPublicKeyRes.ok ||
    challengeHex === undefined ||
    verificationCode === undefined ||
    createdAtMs === undefined ||
    expiresAtMs === undefined ||
    failedAttempts === undefined ||
    status === undefined
  ) {
    return err({
      kind: "corrupt-session-row",
      message: "Invalid hub_pairing_sessions row",
    });
  }

  return ok({
    sessionId,
    hubDeviceId: hubDeviceIdRes.value,
    hubPublicKeyHex: hubPublicKeyRes.value,
    challengeHex,
    verificationCode,
    createdAtMs,
    expiresAtMs,
    failedAttempts,
    status,
  });
}

type TxCompletionOutcome =
  | { readonly kind: "paired"; readonly device: PairedDevice }
  | { readonly kind: "rejected"; readonly error: PairingError };

export function createPairingService(deps: PairingServiceDeps): PairingService {
  const maxFailedAttempts =
    deps.maxFailedAttempts !== undefined &&
    Number.isSafeInteger(deps.maxFailedAttempts) &&
    deps.maxFailedAttempts >= 1
      ? deps.maxFailedAttempts
      : DEFAULT_MAX_PAIRING_ATTEMPTS;

  return {
    async createSession(
      input: CreatePairingSessionInput,
    ): Promise<Result<PairingSession, PairingError>> {
      if (!Number.isSafeInteger(input.nowMs) || input.nowMs < 0) {
        return err({ kind: "invalid-timestamp", value: input.nowMs });
      }
      const ttlMs = input.ttlMs ?? DEFAULT_PAIRING_TTL_MS;
      if (
        !Number.isSafeInteger(ttlMs) ||
        ttlMs <= 0 ||
        !Number.isSafeInteger(input.nowMs + ttlMs)
      ) {
        return err({ kind: "invalid-ttl", value: ttlMs });
      }

      const sessionId = `pair_${bytesToHex(deps.crypto.randomBytes(16))}`;
      const challengeHex = bytesToHex(deps.crypto.randomBytes(32));
      const verificationCode = generateVerificationCode(deps.crypto);
      const createdAtMs = input.nowMs;
      const expiresAtMs = createdAtMs + ttlMs;

      const ins = await deps.sql.run(
        `INSERT INTO hub_pairing_sessions (
           session_id,
           hub_device_id,
           hub_public_key_hex,
           challenge_hex,
           verification_code,
           created_at_ms,
           expires_at_ms,
           failed_attempts,
           status,
           consumed_at_ms,
           consumed_by_device_id
         ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 'Pending', NULL, NULL)`,
        [
          sessionId,
          deps.hubIdentity.deviceId,
          deps.hubIdentity.publicKeyHex,
          challengeHex,
          verificationCode,
          createdAtMs,
          expiresAtMs,
        ],
      );
      if (!ins.ok) return ins;

      const qrPayload = encodePairingQrPayload({
        version: 1,
        sessionId,
        hubDeviceId: deps.hubIdentity.deviceId,
        hubPublicKeyHex: deps.hubIdentity.publicKeyHex,
        challengeHex,
        expiresAtMs,
      });

      return ok({
        sessionId,
        hubDeviceId: deps.hubIdentity.deviceId,
        hubPublicKeyHex: deps.hubIdentity.publicKeyHex,
        challengeHex,
        verificationCode,
        createdAtMs,
        expiresAtMs,
        qrPayload,
      });
    },

    async completeSession(
      rawRequest: CompletePairingRequest | unknown,
      nowMs: number,
    ): Promise<Result<PairedDevice, PairingError>> {
      if (!Number.isSafeInteger(nowMs) || nowMs < 0) {
        return err({ kind: "invalid-timestamp", value: nowMs });
      }

      const parsedReq = parseCompletePairingRequest(rawRequest);
      if (!parsedReq.ok) {
        return err(parsedReq.error);
      }
      const req = parsedReq.value;

      const derivedCandidateId = await deriveDeviceId(
        req.candidatePublicKeyHex,
        deps.crypto,
      );
      if (!derivedCandidateId.ok) {
        return err({
          kind: "invalid-pairing-request",
          message: "Failed to derive candidate DeviceId",
        });
      }
      if (derivedCandidateId.value !== req.candidateDeviceId) {
        return err({
          kind: "device-id-mismatch",
          expected: derivedCandidateId.value,
        });
      }

      const txRes = await deps.sql.transaction<
        TxCompletionOutcome,
        PairingError
      >(async (tx) => {
        const rowRes = await tx.get(
          `SELECT
             session_id,
             hub_device_id,
             hub_public_key_hex,
             challenge_hex,
             verification_code,
             created_at_ms,
             expires_at_ms,
             failed_attempts,
             status
           FROM hub_pairing_sessions
           WHERE session_id = ?`,
          [req.sessionId],
        );
        if (!rowRes.ok) return rowRes;
        if (rowRes.value === undefined) {
          return ok({
            kind: "rejected",
            error: { kind: "unknown-session", sessionId: req.sessionId },
          });
        }

        const sessionRes = decodeSessionRow(rowRes.value);
        if (!sessionRes.ok) return sessionRes;
        const session = sessionRes.value;

        switch (session.status) {
          case "Consumed":
            return ok({
              kind: "rejected",
              error: { kind: "session-replayed", sessionId: session.sessionId },
            });
          case "Locked":
            return ok({
              kind: "rejected",
              error: { kind: "session-locked", sessionId: session.sessionId },
            });
          case "Expired":
            return ok({
              kind: "rejected",
              error: { kind: "session-expired", sessionId: session.sessionId },
            });
          case "Pending":
            break;
          default: {
            const exhaustive: never = session.status;
            return exhaustive;
          }
        }

        if (nowMs > session.expiresAtMs) {
          const expireUpd = await tx.run(
            `UPDATE hub_pairing_sessions
             SET status = 'Expired'
             WHERE session_id = ? AND status = 'Pending'`,
            [session.sessionId],
          );
          if (!expireUpd.ok) return expireUpd;
          return ok({
            kind: "rejected",
            error: { kind: "session-expired", sessionId: session.sessionId },
          });
        }

        if (
          req.hubDeviceId !== session.hubDeviceId ||
          req.challengeHex !== session.challengeHex
        ) {
          return ok({
            kind: "rejected",
            error: { kind: "challenge-mismatch", sessionId: session.sessionId },
          });
        }

        const presentedCode = normalizeVerificationCode(req.verificationCode);
        const expectedCode = normalizeVerificationCode(
          session.verificationCode,
        );
        if (
          !deps.crypto.constantTimeEqualStrings(presentedCode, expectedCode)
        ) {
          const nextAttempts = session.failedAttempts + 1;
          const locked = nextAttempts >= maxFailedAttempts;
          const attemptUpd = await tx.run(
            `UPDATE hub_pairing_sessions
             SET failed_attempts = ?, status = ?
             WHERE session_id = ? AND status = 'Pending'`,
            [nextAttempts, locked ? "Locked" : "Pending", session.sessionId],
          );
          if (!attemptUpd.ok) return attemptUpd;
          return ok({
            kind: "rejected",
            error: locked
              ? { kind: "session-locked", sessionId: session.sessionId }
              : {
                  kind: "invalid-verification-code",
                  sessionId: session.sessionId,
                },
          });
        }

        const sigOk = verifyPairingProofSignature({
          request: req,
          hubPublicKeyHex: session.hubPublicKeyHex,
          expiresAtMs: session.expiresAtMs,
          crypto: deps.crypto,
        });
        if (!sigOk) {
          const nextAttempts = session.failedAttempts + 1;
          const locked = nextAttempts >= maxFailedAttempts;
          const attemptUpd = await tx.run(
            `UPDATE hub_pairing_sessions
             SET failed_attempts = ?, status = ?
             WHERE session_id = ? AND status = 'Pending'`,
            [nextAttempts, locked ? "Locked" : "Pending", session.sessionId],
          );
          if (!attemptUpd.ok) return attemptUpd;
          return ok({
            kind: "rejected",
            error: { kind: "invalid-signature" },
          });
        }

        const existingDevice = await tx.get(
          `SELECT device_id, label, public_key_hex, status, created_at_ms
           FROM devices
           WHERE device_id = ? OR public_key_hex = ?`,
          [req.candidateDeviceId, req.candidatePublicKeyHex],
        );
        if (!existingDevice.ok) return existingDevice;
        if (existingDevice.value !== undefined) {
          if (existingDevice.value["status"] === "Revoked") {
            return ok({
              kind: "rejected",
              error: {
                kind: "peer-revoked",
                deviceId: req.candidateDeviceId,
              },
            });
          }
          if (
            existingDevice.value["device_id"] !== req.candidateDeviceId ||
            existingDevice.value["public_key_hex"] !== req.candidatePublicKeyHex
          ) {
            return ok({
              kind: "rejected",
              error: {
                kind: "peer-conflict",
                message: "Existing device conflicts with pairing request",
              },
            });
          }
        }

        const consumeRes = await tx.run(
          `UPDATE hub_pairing_sessions
           SET status = 'Consumed',
               consumed_at_ms = ?,
               consumed_by_device_id = ?
           WHERE session_id = ? AND status = 'Pending'`,
          [nowMs, req.candidateDeviceId, session.sessionId],
        );
        if (!consumeRes.ok) return consumeRes;
        if (consumeRes.value.changes === 0) {
          return ok({
            kind: "rejected",
            error: { kind: "session-replayed", sessionId: session.sessionId },
          });
        }

        if (existingDevice.value === undefined) {
          const insertDevice = await tx.run(
            `INSERT INTO devices
               (device_id, label, public_key_hex, status, created_at_ms, revoked_at_ms, revoked_reason)
             VALUES (?, ?, ?, 'Paired', ?, NULL, NULL)`,
            [
              req.candidateDeviceId,
              req.candidateLabel,
              req.candidatePublicKeyHex,
              nowMs,
            ],
          );
          if (!insertDevice.ok) return insertDevice;
        }

        const storedCreatedAt =
          existingDevice.value !== undefined
            ? (readNonNegativeSafeInt(existingDevice.value, "created_at_ms") ??
              nowMs)
            : nowMs;
        const storedLabel =
          existingDevice.value !== undefined
            ? (readString(existingDevice.value, "label") ?? req.candidateLabel)
            : req.candidateLabel;

        const paired: PairedDevice = Object.freeze({
          status: "Paired",
          deviceId: req.candidateDeviceId,
          label: storedLabel,
          publicKeyHex: req.candidatePublicKeyHex,
          createdAtMs: storedCreatedAt,
        });
        return ok({ kind: "paired", device: paired });
      });

      if (!txRes.ok) {
        return err(txRes.error);
      }
      if (txRes.value.kind === "rejected") {
        return err(txRes.value.error);
      }
      return ok(txRes.value.device);
    },
  };
}
