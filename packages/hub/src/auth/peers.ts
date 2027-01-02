import {
  createPairedDevice,
  deriveDeviceId,
  err,
  ok,
  parseDeviceId,
  parseEd25519PublicKeyHex,
  revokeDevice,
  type CryptoHashAdapter,
  type DeviceId,
  type DeviceRecord,
  type Ed25519PublicKeyHex,
  type PairedDevice,
  type Result,
  type RevokedDevice,
  type SqlAdapter,
  type SqlError,
  type SqlRow,
} from "@cominutes/core";
import { HUB_SCHEMA_STATEMENTS } from "./schema";

export type PeerRegistryError =
  | SqlError
  | { readonly kind: "peer-not-found"; readonly deviceId: DeviceId }
  | { readonly kind: "peer-revoked"; readonly deviceId: DeviceId }
  | { readonly kind: "peer-conflict"; readonly message: string }
  | { readonly kind: "invalid-peer"; readonly message: string }
  | { readonly kind: "corrupt-peer-row"; readonly message: string };

export type RegisterPairedPeerInput = {
  readonly deviceId: DeviceId;
  readonly label: string;
  readonly publicKeyHex: Ed25519PublicKeyHex;
  readonly createdAtMs: number;
};

export type RevokePeerResult = {
  readonly peer: RevokedDevice;
  readonly releasedLeases: number;
};

export type PeerRegistry = {
  readonly initialize: () => Promise<Result<void, PeerRegistryError>>;
  readonly registerPairedPeer: (
    input: RegisterPairedPeerInput,
  ) => Promise<Result<PairedDevice, PeerRegistryError>>;
  readonly getPeer: (
    deviceId: DeviceId,
  ) => Promise<Result<DeviceRecord | undefined, PeerRegistryError>>;
  readonly listPeers: () => Promise<
    Result<readonly DeviceRecord[], PeerRegistryError>
  >;
  readonly revokePeer: (
    deviceId: DeviceId,
    reason: string,
    revokedAtMs: number,
  ) => Promise<Result<RevokePeerResult, PeerRegistryError>>;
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

function decodePeerRow(row: SqlRow): Result<DeviceRecord, PeerRegistryError> {
  const idRes = parseDeviceId(row["device_id"]);
  const label = readString(row, "label");
  const keyRes = parseEd25519PublicKeyHex(row["public_key_hex"]);
  const status = readString(row, "status");
  const createdAtMs = readNonNegativeSafeInt(row, "created_at_ms");

  if (
    !idRes.ok ||
    label === undefined ||
    label.length === 0 ||
    !keyRes.ok ||
    createdAtMs === undefined
  ) {
    return err({ kind: "corrupt-peer-row", message: "Invalid devices row" });
  }

  if (status === "Paired") {
    return ok({
      status: "Paired",
      deviceId: idRes.value,
      label,
      publicKeyHex: keyRes.value,
      createdAtMs,
    });
  }

  if (status === "Revoked") {
    const revokedAtMs = readNonNegativeSafeInt(row, "revoked_at_ms");
    const revokedReason = readString(row, "revoked_reason");
    if (revokedAtMs === undefined || revokedReason === undefined) {
      return err({
        kind: "corrupt-peer-row",
        message: "Invalid revoked devices row",
      });
    }
    return ok({
      status: "Revoked",
      deviceId: idRes.value,
      label,
      publicKeyHex: keyRes.value,
      createdAtMs,
      revokedAtMs,
      revokedReason,
    });
  }

  return err({ kind: "corrupt-peer-row", message: "Unknown device status" });
}

export function createPeerRegistry(
  sql: SqlAdapter,
  hash: CryptoHashAdapter,
): PeerRegistry {
  return {
    async initialize(): Promise<Result<void, PeerRegistryError>> {
      for (const statement of HUB_SCHEMA_STATEMENTS) {
        const res = await sql.exec(statement);
        if (!res.ok) return res;
      }
      return ok(undefined);
    },

    async registerPairedPeer(
      input: RegisterPairedPeerInput,
    ): Promise<Result<PairedDevice, PeerRegistryError>> {
      const pairedRes = await createPairedDevice({
        deviceId: input.deviceId,
        label: input.label,
        publicKeyHex: input.publicKeyHex,
        createdAtMs: input.createdAtMs,
        hash,
      });
      if (!pairedRes.ok) {
        return err({
          kind: "invalid-peer",
          message: `Invalid peer registration: ${pairedRes.error.kind}`,
        });
      }
      const paired = pairedRes.value;

      return sql.transaction<PairedDevice, PeerRegistryError>(async (tx) => {
        const existingRes = await tx.get(
          `SELECT device_id, label, public_key_hex, status, created_at_ms, revoked_at_ms, revoked_reason
           FROM devices
           WHERE device_id = ? OR public_key_hex = ?`,
          [paired.deviceId, paired.publicKeyHex],
        );
        if (!existingRes.ok) return existingRes;
        if (existingRes.value !== undefined) {
          const decoded = decodePeerRow(existingRes.value);
          if (!decoded.ok) return decoded;
          if (decoded.value.status === "Revoked") {
            return err({
              kind: "peer-revoked",
              deviceId: decoded.value.deviceId,
            });
          }
          if (
            decoded.value.deviceId === paired.deviceId &&
            decoded.value.publicKeyHex === paired.publicKeyHex &&
            decoded.value.label === paired.label
          ) {
            return ok(decoded.value);
          }
          return err({
            kind: "peer-conflict",
            message: "Device already exists with conflicting attributes",
          });
        }

        const ins = await tx.run(
          `INSERT INTO devices
             (device_id, label, public_key_hex, status, created_at_ms, revoked_at_ms, revoked_reason)
           VALUES (?, ?, ?, 'Paired', ?, NULL, NULL)`,
          [
            paired.deviceId,
            paired.label,
            paired.publicKeyHex,
            paired.createdAtMs,
          ],
        );
        return ins.ok ? ok(paired) : ins;
      });
    },

    async getPeer(
      deviceId: DeviceId,
    ): Promise<Result<DeviceRecord | undefined, PeerRegistryError>> {
      const rowRes = await sql.get(
        `SELECT device_id, label, public_key_hex, status, created_at_ms, revoked_at_ms, revoked_reason
         FROM devices
         WHERE device_id = ?`,
        [deviceId],
      );
      if (!rowRes.ok) return rowRes;
      if (rowRes.value === undefined) return ok(undefined);
      const decoded = decodePeerRow(rowRes.value);
      if (!decoded.ok) return decoded;
      const derived = await deriveDeviceId(decoded.value.publicKeyHex, hash);
      if (!derived.ok || derived.value !== decoded.value.deviceId) {
        return err({
          kind: "corrupt-peer-row",
          message: "Stored DeviceId does not match Ed25519 public key",
        });
      }
      return ok(decoded.value);
    },

    async listPeers(): Promise<
      Result<readonly DeviceRecord[], PeerRegistryError>
    > {
      const rowsRes = await sql.all(
        `SELECT device_id, label, public_key_hex, status, created_at_ms, revoked_at_ms, revoked_reason
         FROM devices
         ORDER BY created_at_ms ASC, device_id ASC`,
      );
      if (!rowsRes.ok) return rowsRes;
      const peers: DeviceRecord[] = [];
      for (const row of rowsRes.value) {
        const decoded = decodePeerRow(row);
        if (!decoded.ok) return decoded;
        peers.push(decoded.value);
      }
      return ok(peers);
    },

    async revokePeer(
      deviceId: DeviceId,
      reason: string,
      revokedAtMs: number,
    ): Promise<Result<RevokePeerResult, PeerRegistryError>> {
      if (!Number.isSafeInteger(revokedAtMs) || revokedAtMs < 0) {
        return err({ kind: "invalid-peer", message: "Invalid revokedAtMs" });
      }
      return sql.transaction<RevokePeerResult, PeerRegistryError>(
        async (tx) => {
          const rowRes = await tx.get(
            `SELECT device_id, label, public_key_hex, status, created_at_ms, revoked_at_ms, revoked_reason
             FROM devices
             WHERE device_id = ?`,
            [deviceId],
          );
          if (!rowRes.ok) return rowRes;
          if (rowRes.value === undefined) {
            return err({ kind: "peer-not-found", deviceId });
          }
          const decoded = decodePeerRow(rowRes.value);
          if (!decoded.ok) return decoded;

          const revoked = revokeDevice(decoded.value, revokedAtMs, reason);
          if (decoded.value.status === "Paired") {
            const upd = await tx.run(
              `UPDATE devices
               SET status = 'Revoked', revoked_at_ms = ?, revoked_reason = ?
               WHERE device_id = ? AND status = 'Paired'`,
              [revoked.revokedAtMs, revoked.revokedReason, deviceId],
            );
            if (!upd.ok) return upd;
          }

          let releasedLeases = 0;
          const queueTableRes = await tx.get(
            `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'queue_jobs'`,
          );
          if (!queueTableRes.ok) return queueTableRes;
          if (queueTableRes.value !== undefined) {
            const releaseRes = await tx.run(
              `UPDATE queue_jobs
               SET status = 'Queued',
                   last_fencing_token = COALESCE(lease_fencing_token, last_fencing_token),
                   lease_worker_id = NULL,
                   lease_device_id = NULL,
                   lease_worker_locality = NULL,
                   lease_is_owner_device = NULL,
                   lease_bound_provider_id = NULL,
                   lease_effective_locality = NULL,
                   lease_fencing_token = NULL,
                   lease_epoch = NULL,
                   lease_leased_at_ms = NULL,
                   lease_expires_at_ms = NULL,
                   lease_ttl_ms = NULL
               WHERE status = 'Leased' AND lease_device_id = ?`,
              [deviceId],
            );
            if (!releaseRes.ok) return releaseRes;
            releasedLeases = releaseRes.value.changes;
          }

          return ok({ peer: revoked, releasedLeases });
        },
      );
    },
  };
}
