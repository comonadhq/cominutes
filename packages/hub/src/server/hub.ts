import { AsyncLocalStorage } from "node:async_hooks";
import { hostname } from "node:os";
import {
  createSqliteQueueCoordinator,
  createVaultRepository,
  err,
  ok,
  parseDeviceId,
  type BlobStore,
  type DeviceId,
  type DeviceRecord,
  type PairedDevice,
  type RestoreTransactionError,
  type Result,
  type SqlAdapter,
  type SqlError,
  type SqlExecutor,
  type SqlParam,
  type SqliteQueueCoordinator,
  type VaultRepository,
  type VaultRestoreContext,
} from "@cominutes/core";
import {
  DEFAULT_MAX_CLOCK_SKEW_MS,
  HUB_META_SCHEMA_STATEMENTS,
  HUB_META_TABLE_SQL,
  bytesToHex,
  createNodeEd25519CryptoAdapter,
  createPeerRegistry,
  createReplayNonceCache,
  type DeviceIdentity,
  type Ed25519CryptoAdapter,
  type PeerRegistry,
  type PeerRegistryError,
  type RevokePeerResult,
} from "../auth/index";
import {
  createInitialHubState,
  nextHubEpoch,
  parseHubEpoch,
  transitionHubState,
  type HubActiveState,
  type HubEpoch,
  type HubLifecycleState,
  type HubRole,
  type HubStartFailure,
  type HubTransitionError,
  type ListenerHandleId,
} from "../lifecycle/index";
import {
  createPairingService,
  type PairingError,
  type PairingSession,
} from "../pairing/index";
import type {
  BoundListener,
  HubHttpRequest,
  HubHttpResponse,
  HubListenerFactory,
} from "../transport/index";
import {
  createVaultHubServer,
  extractHubLeaseFenceError,
  extractHubNotActiveSqlError,
  tagHubLeaseFenceSqlError,
  tagHubNotActiveSqlError,
  type HubLeaseFenceError,
} from "./http";

export const DEFAULT_DRAIN_TIMEOUT_MS = 5_000;
export const DEFAULT_HUB_LEASE_TTL_MS = 15_000;
export const DEFAULT_HUB_HEARTBEAT_INTERVAL_MS = 5_000;

const MAX_CONSECUTIVE_HEARTBEAT_FAILURES = 3;
const MAX_AUTO_DEACTIVATION_RETRIES = 4;
const INITIAL_AUTO_DEACTIVATION_RETRY_DELAY_MS = 20;
const MAX_AUTO_DEACTIVATION_RETRY_DELAY_MS = 160;

export type VaultHubOptions = {
  readonly sql: SqlAdapter;
  readonly hubIdentity: DeviceIdentity;
  readonly hubLabel?: string | undefined;
  readonly listeners: readonly HubListenerFactory[];
  readonly crypto?: Ed25519CryptoAdapter | undefined;
  readonly blobStore?: BlobStore | undefined;
  readonly nowMs?: (() => number) | undefined;
  readonly maxClockSkewMs?: number | undefined;
  readonly replayWindowMs?: number | undefined;
  readonly maxReplayEntries?: number | undefined;
  readonly maxReplayEntriesPerDevice?: number | undefined;
  readonly maxPairingAttempts?: number | undefined;
  readonly defaultDrainTimeoutMs?: number | undefined;
  readonly leaseTtlMs?: number | undefined;
  readonly heartbeatIntervalMs?: number | undefined;
  readonly ownerPid?: number | null | undefined;
  readonly ownerHostId?: string | null | undefined;
  readonly isProcessAlive?: ((pid: number) => boolean) | undefined;
  readonly ownerDeviceIds?: readonly DeviceId[] | undefined;
  readonly verifyVaultState?: (() => Promise<Result<void, string>>) | undefined;
};

export type ListenerCloseFailure = {
  readonly listenerId: ListenerHandleId;
  readonly message: string;
};

export type PartialListenersOpenError = {
  readonly kind: "partial-listeners-open";
  readonly openListeners: readonly ListenerHandleId[];
  readonly failures: readonly ListenerCloseFailure[];
  readonly triggerFailure?: HubStartFailure | undefined;
};

export type HubStorageError = {
  readonly kind: "storage-error";
  readonly message: string;
  readonly triggerFailure?: HubStartFailure | undefined;
};

export type VaultHubStartError =
  | HubStartFailure
  | Exclude<HubTransitionError, { readonly kind: "partial-listeners-open" }>
  | PartialListenersOpenError
  | HubStorageError
  | { readonly kind: "epoch-overflow" };

export type VaultHubDrainError =
  | Exclude<HubTransitionError, { readonly kind: "partial-listeners-open" }>
  | PartialListenersOpenError
  | HubStorageError;

export type NotActiveHubError = {
  readonly kind: "not-active-hub";
  readonly status: HubLifecycleState["status"];
};

export type VaultHubPairingError =
  PairingError | NotActiveHubError | { readonly kind: "hub-lease-lost" };

export type VaultHubRevokeError =
  | PeerRegistryError
  | NotActiveHubError
  | { readonly kind: "cannot-revoke-active-hub"; readonly deviceId: DeviceId }
  | { readonly kind: "hub-lease-lost" };

export type HubDrainResult = {
  readonly previousEpoch: HubEpoch;
  readonly timedOut: boolean;
  readonly closedListenerCount: number;
};

export type VaultHub = {
  readonly getState: () => HubLifecycleState;
  readonly getBoundListeners: () => readonly BoundListener[];
  readonly getRepository: () => VaultRepository;
  readonly getQueue: () => SqliteQueueCoordinator;
  readonly getPeerRegistry: () => PeerRegistry;
  readonly start: () => Promise<Result<HubActiveState, VaultHubStartError>>;
  readonly drain: (
    reason?: string,
    timeoutMs?: number,
  ) => Promise<Result<HubDrainResult, VaultHubDrainError>>;
  readonly createPairingSession: (
    ttlMs?: number,
  ) => Promise<Result<PairingSession, VaultHubPairingError>>;
  readonly completePairing: (
    request: unknown,
  ) => Promise<Result<PairedDevice, VaultHubPairingError>>;
  readonly revokePeer: (
    deviceId: DeviceId,
    reason: string,
  ) => Promise<Result<RevokePeerResult, VaultHubRevokeError>>;
  readonly listPeers: () => Promise<
    Result<readonly DeviceRecord[], PeerRegistryError>
  >;
  readonly handleRequest: (request: HubHttpRequest) => Promise<HubHttpResponse>;
  readonly registerActiveSession: (
    deviceId: DeviceId,
    controller: AbortController,
  ) => () => void;
};

function unrefTimerHandle(timer: unknown): void {
  if (
    typeof timer === "object" &&
    timer !== null &&
    "unref" in timer &&
    typeof timer.unref === "function"
  ) {
    timer.unref();
  }
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

type LeaseOwnerProcess = {
  readonly pid: number;
  readonly hostId: string;
};

type ReservationClaim =
  | { readonly kind: "idle" }
  | { readonly kind: "expired"; readonly previousControllerId: string }
  | {
      readonly kind: "dead-owner";
      readonly previousControllerId: string;
      readonly deadPid: number;
      readonly hostId: string;
    };

function readNonNegativeSafeInt(
  row: Readonly<Record<string, unknown>>,
  key: string,
): number | undefined {
  const value = row[key];
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

function readPositiveSafeInt(
  row: Readonly<Record<string, unknown>>,
  key: string,
): number | undefined {
  const value = row[key];
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1
    ? value
    : undefined;
}

function readNonEmptyString(
  row: Readonly<Record<string, unknown>>,
  key: string,
): string | undefined {
  const value = row[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function resolveLeaseOwnerProcess(
  ownerPid: number | null | undefined,
  ownerHostId: string | null | undefined,
): LeaseOwnerProcess | undefined {
  if (ownerPid === null || ownerHostId === null) {
    return undefined;
  }
  const pid = ownerPid ?? process.pid;
  const hostId = (ownerHostId ?? hostname()).trim();
  if (!Number.isSafeInteger(pid) || pid < 1 || hostId.length === 0) {
    return undefined;
  }
  return { pid, hostId };
}

function defaultIsProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid < 1) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (cause) {
    if (
      typeof cause === "object" &&
      cause !== null &&
      "code" in cause &&
      cause.code === "ESRCH"
    ) {
      return false;
    }
    return true;
  }
}

function computeLeaseExpiryMs(
  heartbeatMs: number,
  leaseTtlMs: number,
): number | undefined {
  if (
    !Number.isSafeInteger(heartbeatMs) ||
    heartbeatMs < 0 ||
    !Number.isSafeInteger(leaseTtlMs) ||
    leaseTtlMs < 1
  ) {
    return undefined;
  }
  const expiresAtMs = heartbeatMs + leaseTtlMs;
  return Number.isSafeInteger(expiresAtMs) ? expiresAtMs : undefined;
}

function parseActiveHubRole(
  value: unknown,
): Exclude<HubRole, "ClientOnly"> | undefined {
  switch (value) {
    case "HubStarting":
    case "HubActive":
    case "HubDraining":
      return value;
    default:
      return undefined;
  }
}

async function ensureHubMetaSchema(
  sql: SqlAdapter,
): Promise<Result<void, string>> {
  const infoRes = await sql.all(`PRAGMA table_info(hub_meta)`);
  if (!infoRes.ok) {
    return err(infoRes.error.message);
  }
  if (infoRes.value.length === 0) {
    for (const statement of HUB_META_SCHEMA_STATEMENTS) {
      const execRes = await sql.exec(statement);
      if (!execRes.ok) {
        return err(execRes.error.message);
      }
    }
    return ok(undefined);
  }

  const colNames = new Set<string>();
  for (const col of infoRes.value) {
    if (typeof col["name"] === "string") {
      colNames.add(col["name"]);
    }
  }
  if (
    colNames.has("active_controller_id") &&
    colNames.has("lease_expires_at_ms") &&
    colNames.has("owner_pid") &&
    colNames.has("owner_host_id")
  ) {
    return ok(undefined);
  }

  const hasControllerColumn = colNames.has("active_controller_id");
  const copySql = hasControllerColumn
    ? `INSERT INTO hub_meta (
         singleton,
         hub_device_id,
         last_epoch,
         active_controller_id,
         active_state,
         active_epoch,
         lease_heartbeat_ms,
         lease_expires_at_ms,
         owner_pid,
         owner_host_id
       )
       SELECT
         singleton,
         hub_device_id,
         last_epoch,
         active_controller_id,
         active_state,
         active_epoch,
         lease_heartbeat_ms,
         lease_heartbeat_ms,
         NULL,
         NULL
       FROM hub_meta_legacy;`
    : `INSERT INTO hub_meta (
         singleton,
         hub_device_id,
         last_epoch,
         active_controller_id,
         active_state,
         active_epoch,
         lease_heartbeat_ms,
         lease_expires_at_ms,
         owner_pid,
         owner_host_id
       )
       SELECT singleton, hub_device_id, last_epoch, NULL, 'ClientOnly', NULL, NULL, NULL, NULL, NULL
       FROM hub_meta_legacy;`;

  const migrated = await sql.transaction<void, string>(async (tx) => {
    const renameRes = await tx.exec(
      `ALTER TABLE hub_meta RENAME TO hub_meta_legacy;`,
    );
    if (!renameRes.ok) return err(renameRes.error.message);
    const createRes = await tx.exec(HUB_META_TABLE_SQL);
    if (!createRes.ok) return err(createRes.error.message);
    const copyRes = await tx.exec(copySql);
    if (!copyRes.ok) return err(copyRes.error.message);
    const dropRes = await tx.exec(`DROP TABLE hub_meta_legacy;`);
    if (!dropRes.ok) return err(dropRes.error.message);
    return ok(undefined);
  });
  if (!migrated.ok) {
    return err(
      typeof migrated.error === "string"
        ? migrated.error
        : migrated.error.message,
    );
  }
  return ok(undefined);
}

function computeNextTargetEpoch(
  persistedHub: number | undefined,
  persistedQueue: number | undefined,
  inMemoryLast: HubEpoch | undefined,
): Result<HubEpoch, { readonly kind: "epoch-overflow" }> {
  if (
    persistedHub === undefined &&
    inMemoryLast === undefined &&
    persistedQueue === undefined
  ) {
    const first = parseHubEpoch(1);
    return first.ok ? first : err({ kind: "epoch-overflow" });
  }
  if (
    persistedHub === undefined &&
    inMemoryLast === undefined &&
    persistedQueue !== undefined
  ) {
    const fromQueue = parseHubEpoch(Math.max(1, persistedQueue));
    return fromQueue.ok ? fromQueue : err({ kind: "epoch-overflow" });
  }
  const maxSeen = Math.max(
    persistedHub ?? 0,
    persistedQueue ?? 0,
    inMemoryLast ?? 0,
  );
  const currentParsed = parseHubEpoch(Math.max(1, maxSeen));
  if (!currentParsed.ok) {
    return err({ kind: "epoch-overflow" });
  }
  const next = nextHubEpoch(currentParsed.value);
  return next.ok ? next : err({ kind: "epoch-overflow" });
}

type AcquireHubStartInput = {
  readonly sql: SqlAdapter;
  readonly hubDeviceId: DeviceId;
  readonly controllerId: string;
  readonly inMemoryLast: HubEpoch | undefined;
  readonly reserveNowMs: number;
  readonly leaseTtlMs: number;
  readonly owner: LeaseOwnerProcess | undefined;
  readonly isProcessAlive: (pid: number) => boolean;
};

async function acquireHubStartReservation(
  input: AcquireHubStartInput,
): Promise<Result<HubEpoch, VaultHubStartError>> {
  const {
    sql,
    hubDeviceId,
    controllerId,
    inMemoryLast,
    reserveNowMs,
    leaseTtlMs,
    owner,
    isProcessAlive,
  } = input;
  const leaseExpiresAtMs = computeLeaseExpiryMs(reserveNowMs, leaseTtlMs);
  if (leaseExpiresAtMs === undefined) {
    return err({ kind: "invalid-timestamp", value: reserveNowMs });
  }

  const txRes = await sql.transaction<HubEpoch, VaultHubStartError>(
    async (tx) => {
      const metaRes = await tx.get(
        `SELECT
           hub_device_id,
           last_epoch,
           active_controller_id,
           active_state,
           active_epoch,
           lease_expires_at_ms,
           owner_pid,
           owner_host_id
         FROM hub_meta
         WHERE singleton = 1`,
      );
      if (!metaRes.ok) {
        return err({
          kind: "storage-init-failed",
          message: metaRes.error.message,
        });
      }

      const row = metaRes.value;
      let claim: ReservationClaim = { kind: "idle" };
      if (row !== undefined) {
        const activeStateRaw = row["active_state"];
        const activeController = row["active_controller_id"];
        if (activeStateRaw !== "ClientOnly" || activeController !== null) {
          const previousControllerId = readNonEmptyString(
            row,
            "active_controller_id",
          );
          const existingExpiryMs = readNonNegativeSafeInt(
            row,
            "lease_expires_at_ms",
          );
          const existingPid = readPositiveSafeInt(row, "owner_pid");
          const existingHostId = readNonEmptyString(row, "owner_host_id");

          const isLeaseExpired =
            previousControllerId !== undefined &&
            existingExpiryMs !== undefined &&
            existingExpiryMs <= reserveNowMs;
          const isSameHostDeadOwner =
            previousControllerId !== undefined &&
            owner !== undefined &&
            existingHostId !== undefined &&
            existingHostId === owner.hostId &&
            existingPid !== undefined &&
            !isProcessAlive(existingPid);

          if (isLeaseExpired) {
            claim = { kind: "expired", previousControllerId };
          } else if (
            isSameHostDeadOwner &&
            existingPid !== undefined &&
            existingHostId !== undefined
          ) {
            claim = {
              kind: "dead-owner",
              previousControllerId,
              deadPid: existingPid,
              hostId: existingHostId,
            };
          } else {
            const activeDeviceRes = parseDeviceId(row["hub_device_id"]);
            const activeState =
              parseActiveHubRole(activeStateRaw) ?? "HubActive";
            const rawEpoch = readNonNegativeSafeInt(row, "active_epoch");
            const parsedActiveEpoch =
              rawEpoch !== undefined ? parseHubEpoch(rawEpoch) : undefined;
            return err({
              kind: "hub-already-active",
              activeHubDeviceId: activeDeviceRes.ok
                ? activeDeviceRes.value
                : hubDeviceId,
              activeState,
              activeEpoch:
                parsedActiveEpoch !== undefined && parsedActiveEpoch.ok
                  ? parsedActiveEpoch.value
                  : undefined,
            });
          }
        }
      }

      let persistedQueue: number | undefined;
      const queueTableRes = await tx.get(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'queue_meta'`,
      );
      if (!queueTableRes.ok) {
        return err({
          kind: "storage-init-failed",
          message: queueTableRes.error.message,
        });
      }
      if (queueTableRes.value !== undefined) {
        const qRowRes = await tx.get(
          `SELECT hub_epoch FROM queue_meta WHERE id = 1`,
        );
        if (!qRowRes.ok) {
          return err({
            kind: "storage-init-failed",
            message: qRowRes.error.message,
          });
        }
        if (qRowRes.value !== undefined) {
          persistedQueue = readNonNegativeSafeInt(qRowRes.value, "hub_epoch");
        }
      }

      const rawPersistedHub =
        row !== undefined
          ? readNonNegativeSafeInt(row, "last_epoch")
          : undefined;
      const persistedHub =
        rawPersistedHub !== undefined && rawPersistedHub > 0
          ? rawPersistedHub
          : undefined;

      const targetEpochRes = computeNextTargetEpoch(
        persistedHub,
        persistedQueue,
        inMemoryLast,
      );
      if (!targetEpochRes.ok) {
        return err(targetEpochRes.error);
      }

      const ownerPidParam = owner !== undefined ? owner.pid : null;
      const ownerHostParam = owner !== undefined ? owner.hostId : null;

      if (row === undefined) {
        const insertRes = await tx.run(
          `INSERT INTO hub_meta (
             singleton,
             hub_device_id,
             last_epoch,
             active_controller_id,
             active_state,
             active_epoch,
             lease_heartbeat_ms,
             lease_expires_at_ms,
             owner_pid,
             owner_host_id
           ) VALUES (1, ?, 0, ?, 'HubStarting', NULL, ?, ?, ?, ?)`,
          [
            hubDeviceId,
            controllerId,
            reserveNowMs,
            leaseExpiresAtMs,
            ownerPidParam,
            ownerHostParam,
          ],
        );
        if (!insertRes.ok) {
          return err({
            kind: "storage-init-failed",
            message: insertRes.error.message,
          });
        }
      } else {
        let updateRes: Awaited<ReturnType<typeof tx.run>>;
        switch (claim.kind) {
          case "idle":
            updateRes = await tx.run(
              `UPDATE hub_meta
               SET active_controller_id = ?,
                   active_state = 'HubStarting',
                   active_epoch = NULL,
                   lease_heartbeat_ms = ?,
                   lease_expires_at_ms = ?,
                   owner_pid = ?,
                   owner_host_id = ?
               WHERE singleton = 1
                 AND active_state = 'ClientOnly'
                 AND active_controller_id IS NULL`,
              [
                controllerId,
                reserveNowMs,
                leaseExpiresAtMs,
                ownerPidParam,
                ownerHostParam,
              ],
            );
            break;
          case "expired":
            updateRes = await tx.run(
              `UPDATE hub_meta
               SET active_controller_id = ?,
                   active_state = 'HubStarting',
                   active_epoch = NULL,
                   lease_heartbeat_ms = ?,
                   lease_expires_at_ms = ?,
                   owner_pid = ?,
                   owner_host_id = ?
               WHERE singleton = 1
                 AND active_controller_id = ?
                 AND lease_expires_at_ms <= ?`,
              [
                controllerId,
                reserveNowMs,
                leaseExpiresAtMs,
                ownerPidParam,
                ownerHostParam,
                claim.previousControllerId,
                reserveNowMs,
              ],
            );
            break;
          case "dead-owner":
            updateRes = await tx.run(
              `UPDATE hub_meta
               SET active_controller_id = ?,
                   active_state = 'HubStarting',
                   active_epoch = NULL,
                   lease_heartbeat_ms = ?,
                   lease_expires_at_ms = ?,
                   owner_pid = ?,
                   owner_host_id = ?
               WHERE singleton = 1
                 AND active_controller_id = ?
                 AND owner_host_id = ?
                 AND owner_pid = ?`,
              [
                controllerId,
                reserveNowMs,
                leaseExpiresAtMs,
                ownerPidParam,
                ownerHostParam,
                claim.previousControllerId,
                claim.hostId,
                claim.deadPid,
              ],
            );
            break;
          default: {
            const exhaustive: never = claim;
            return exhaustive;
          }
        }
        if (!updateRes.ok) {
          return err({
            kind: "storage-init-failed",
            message: updateRes.error.message,
          });
        }
        if (updateRes.value.changes !== 1) {
          return err({
            kind: "hub-already-active",
            activeHubDeviceId: hubDeviceId,
            activeState: "HubStarting",
            activeEpoch: undefined,
          });
        }
      }

      return ok(targetEpochRes.value);
    },
  );
  if (!txRes.ok) {
    if (txRes.error.kind === "sql-error") {
      return err({
        kind: "storage-init-failed",
        message: txRes.error.message,
      });
    }
    return err(txRes.error);
  }
  return txRes;
}

async function commitHubActiveAndAdvanceQueueEpoch(
  sql: SqlAdapter,
  hubDeviceId: DeviceId,
  controllerId: string,
  targetEpoch: HubEpoch,
  activatedAtMs: number,
  leaseExpiresAtMs: number,
): Promise<Result<void, string>> {
  const txRes = await sql.transaction<void, string>(async (tx) => {
    const hubRes = await tx.run(
      `UPDATE hub_meta
       SET hub_device_id = ?,
           last_epoch = MAX(last_epoch, ?),
           active_state = 'HubActive',
           active_epoch = ?,
           lease_heartbeat_ms = ?,
           lease_expires_at_ms = ?
       WHERE singleton = 1
         AND active_controller_id = ?
         AND active_state = 'HubStarting'
         AND active_epoch IS NULL
         AND lease_expires_at_ms > ?`,
      [
        hubDeviceId,
        targetEpoch,
        targetEpoch,
        activatedAtMs,
        leaseExpiresAtMs,
        controllerId,
        activatedAtMs,
      ],
    );
    if (!hubRes.ok) {
      return err(hubRes.error.message);
    }
    if (hubRes.value.changes !== 1) {
      return err("Lost exclusive hub starting lease before activation commit");
    }

    const qMetaRes = await tx.get(
      `SELECT hub_epoch FROM queue_meta WHERE id = 1`,
    );
    if (!qMetaRes.ok) {
      return err(qMetaRes.error.message);
    }
    const currentQueueEpoch =
      qMetaRes.value !== undefined
        ? readPositiveSafeInt(qMetaRes.value, "hub_epoch")
        : undefined;
    if (currentQueueEpoch === undefined) {
      return err("queue_meta singleton row missing during activation commit");
    }
    if (currentQueueEpoch > targetEpoch) {
      return err(
        `Queue epoch ${currentQueueEpoch} exceeds target hub epoch ${targetEpoch}`,
      );
    }
    if (currentQueueEpoch < targetEpoch) {
      const updateQueueMeta = await tx.run(
        `UPDATE queue_meta
         SET hub_epoch = ?
         WHERE id = 1
           AND hub_epoch = ?`,
        [targetEpoch, currentQueueEpoch],
      );
      if (!updateQueueMeta.ok) {
        return err(updateQueueMeta.error.message);
      }
      if (updateQueueMeta.value.changes !== 1) {
        return err(
          "Concurrent queue_meta epoch change during activation commit",
        );
      }

      const releaseLeases = await tx.run(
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
             lease_ttl_ms = NULL,
             done_worker_id = NULL,
             done_fencing_token = NULL,
             done_epoch = NULL,
             done_artefact_revision = NULL,
             done_provider_id = NULL,
             done_locality = NULL,
             done_completed_at_ms = NULL,
             failed_worker_id = NULL,
             failed_fencing_token = NULL,
             failed_epoch = NULL,
             failed_reason = NULL,
             failed_at_ms = NULL
         WHERE status = 'Leased'`,
      );
      if (!releaseLeases.ok) {
        return err(releaseLeases.error.message);
      }
    }

    return ok(undefined);
  });
  if (!txRes.ok) {
    return err(
      typeof txRes.error === "string" ? txRes.error : txRes.error.message,
    );
  }
  return ok(undefined);
}

async function renewHubLease(
  sql: SqlAdapter,
  controllerId: string,
  expectedEpoch: HubEpoch | undefined,
  heartbeatMs: number,
  leaseExpiresAtMs: number,
): Promise<Result<boolean, string>> {
  try {
    const res =
      expectedEpoch !== undefined
        ? await sql.run(
            `UPDATE hub_meta
             SET lease_heartbeat_ms = ?,
                 lease_expires_at_ms = ?
             WHERE singleton = 1
               AND active_controller_id = ?
               AND active_epoch = ?
               AND active_state IN ('HubActive', 'HubDraining')
               AND lease_expires_at_ms > ?`,
            [
              heartbeatMs,
              leaseExpiresAtMs,
              controllerId,
              expectedEpoch,
              heartbeatMs,
            ],
          )
        : await sql.run(
            `UPDATE hub_meta
             SET lease_heartbeat_ms = ?,
                 lease_expires_at_ms = ?
             WHERE singleton = 1
               AND active_controller_id = ?
               AND active_state = 'HubStarting'
               AND active_epoch IS NULL
               AND lease_expires_at_ms > ?`,
            [heartbeatMs, leaseExpiresAtMs, controllerId, heartbeatMs],
          );
    if (!res.ok) {
      return err(res.error.message);
    }
    return ok(res.value.changes === 1);
  } catch (cause) {
    return err(errorMessage(cause));
  }
}

async function checkHubLeaseOwned(
  executor: SqlExecutor,
  controllerId: string,
  expectedEpoch: HubEpoch,
  checkNowMs: number,
): Promise<Result<boolean, string>> {
  try {
    const res = await executor.get(
      `SELECT 1 AS owned
       FROM hub_meta
       WHERE singleton = 1
         AND active_controller_id = ?
         AND active_epoch = ?
         AND active_state = 'HubActive'
         AND lease_expires_at_ms > ?`,
      [controllerId, expectedEpoch, checkNowMs],
    );
    if (!res.ok) {
      return err(res.error.message);
    }
    return ok(res.value !== undefined);
  } catch (cause) {
    return err(errorMessage(cause));
  }
}

type FencedHubLeaseContext = {
  readonly controllerId: string;
  readonly epoch: HubEpoch;
  readonly isLeaseLost: () => boolean;
  readonly markLeaseLost: () => void;
  readonly onLeaseLost: () => void;
  readonly runWithActivation: <T>(fn: () => T) => T;
};

type FencedHubOriginatingContext =
  | { readonly kind: "active"; readonly lease: FencedHubLeaseContext }
  | { readonly kind: "rejected"; readonly error: SqlError };

type CapturedLeaseBinding =
  | {
      readonly kind: "active";
      readonly lease: FencedHubLeaseContext;
      readonly explicit: boolean;
    }
  | {
      readonly kind: "rejected";
      readonly error: SqlError;
      readonly explicit: boolean;
    };

type FencedHubSqlAdapterDeps = {
  readonly sql: SqlAdapter;
  readonly nowMs: () => number;
  readonly getActiveLease: () => FencedHubLeaseContext | undefined;
  readonly getOriginatingContext: () => FencedHubOriginatingContext | undefined;
  readonly runWithOriginatingContext: <T>(
    context: FencedHubOriginatingContext,
    fn: () => T,
  ) => T;
  readonly getStateStatus: () => HubLifecycleState["status"];
};

function createFencedHubSqlAdapter(deps: FencedHubSqlAdapterDeps): SqlAdapter {
  function captureLeaseAtEntry(): CapturedLeaseBinding {
    const originating = deps.getOriginatingContext();
    const active = deps.getActiveLease();
    const status = deps.getStateStatus();
    if (originating !== undefined) {
      switch (originating.kind) {
        case "rejected":
          return {
            kind: "rejected",
            error: originating.error,
            explicit: true,
          };
        case "active":
          if (originating.lease !== active || originating.lease.isLeaseLost()) {
            return {
              kind: "rejected",
              error: tagHubLeaseFenceSqlError({ kind: "hub-lease-lost" }),
              explicit: true,
            };
          }
          if (status !== "HubActive") {
            return {
              kind: "rejected",
              error: tagHubNotActiveSqlError(status),
              explicit: true,
            };
          }
          return {
            kind: "active",
            lease: originating.lease,
            explicit: true,
          };
        default: {
          const exhaustive: never = originating;
          return exhaustive;
        }
      }
    }
    if (active !== undefined && active.isLeaseLost()) {
      return {
        kind: "rejected",
        error: tagHubLeaseFenceSqlError({ kind: "hub-lease-lost" }),
        explicit: false,
      };
    }
    if (status !== "HubActive") {
      return {
        kind: "rejected",
        error: tagHubNotActiveSqlError(status),
        explicit: false,
      };
    }
    if (active === undefined) {
      return {
        kind: "rejected",
        error: tagHubLeaseFenceSqlError({ kind: "hub-lease-lost" }),
        explicit: false,
      };
    }
    return { kind: "active", lease: active, explicit: false };
  }

  function checkLeaseStillValid(
    lease: FencedHubLeaseContext,
  ): Result<void, SqlError> {
    if (deps.getActiveLease() !== lease || lease.isLeaseLost()) {
      return err(tagHubLeaseFenceSqlError({ kind: "hub-lease-lost" }));
    }
    const status = deps.getStateStatus();
    if (status !== "HubActive") {
      return err(tagHubNotActiveSqlError(status));
    }
    return ok(undefined);
  }

  async function verifyCapturedLeaseInTx(
    tx: SqlExecutor,
    lease: FencedHubLeaseContext,
    onDetectedLoss: (lost: FencedHubLeaseContext) => void,
  ): Promise<Result<FencedHubLeaseContext, SqlError>> {
    const preValid = checkLeaseStillValid(lease);
    if (!preValid.ok) {
      return preValid;
    }
    const ownedRes = await checkHubLeaseOwned(
      tx,
      lease.controllerId,
      lease.epoch,
      deps.nowMs(),
    );
    if (!ownedRes.ok) {
      return err(
        tagHubLeaseFenceSqlError({
          kind: "hub-lease-unverified",
          message: ownedRes.error,
        }),
      );
    }
    const stillValid = checkLeaseStillValid(lease);
    if (!stillValid.ok) {
      return stillValid;
    }
    if (!ownedRes.value) {
      lease.markLeaseLost();
      onDetectedLoss(lease);
      return err(tagHubLeaseFenceSqlError({ kind: "hub-lease-lost" }));
    }
    return ok(lease);
  }

  const adapterBase: SqlAdapter = {
    exec(statement: string): Promise<Result<void, SqlError>> {
      const captured = captureLeaseAtEntry();
      if (captured.kind === "rejected") {
        return Promise.resolve(err(captured.error));
      }
      const boundLease = captured.lease;
      return deps.runWithOriginatingContext(
        { kind: "active", lease: boundLease },
        async () => {
          let lostLease: FencedHubLeaseContext | undefined;
          const res = await deps.sql.transaction<void, SqlError>(async (tx) => {
            const verified = await verifyCapturedLeaseInTx(
              tx,
              boundLease,
              (lease) => {
                lostLease = lease;
              },
            );
            if (!verified.ok) return verified;
            const execRes = await tx.exec(statement);
            if (!execRes.ok) return execRes;
            const stillValid = checkLeaseStillValid(verified.value);
            if (!stillValid.ok) {
              return stillValid;
            }
            return execRes;
          });
          if (lostLease !== undefined) {
            lostLease.onLeaseLost();
          }
          return res;
        },
      );
    },

    run(
      query: string,
      params?: readonly SqlParam[],
    ): Promise<Result<{ readonly changes: number }, SqlError>> {
      const captured = captureLeaseAtEntry();
      if (captured.kind === "rejected") {
        return Promise.resolve(err(captured.error));
      }
      const boundLease = captured.lease;
      return deps.runWithOriginatingContext(
        { kind: "active", lease: boundLease },
        async () => {
          let lostLease: FencedHubLeaseContext | undefined;
          const res = await deps.sql.transaction<
            { readonly changes: number },
            SqlError
          >(async (tx) => {
            const verified = await verifyCapturedLeaseInTx(
              tx,
              boundLease,
              (lease) => {
                lostLease = lease;
              },
            );
            if (!verified.ok) return verified;
            const runRes = await tx.run(query, params);
            if (!runRes.ok) return runRes;
            const stillValid = checkLeaseStillValid(verified.value);
            if (!stillValid.ok) {
              return stillValid;
            }
            return runRes;
          });
          if (lostLease !== undefined) {
            lostLease.onLeaseLost();
          }
          return res;
        },
      );
    },

    get(query: string, params?: readonly SqlParam[]) {
      return deps.sql.get(query, params);
    },

    all(query: string, params?: readonly SqlParam[]) {
      return deps.sql.all(query, params);
    },

    transaction<A, E>(
      fn: (tx: SqlExecutor) => Promise<Result<A, E>>,
    ): Promise<Result<A, E | SqlError>> {
      const captured = captureLeaseAtEntry();
      if (captured.kind === "rejected" && captured.explicit) {
        return Promise.resolve(err(captured.error));
      }
      const context: FencedHubOriginatingContext =
        captured.kind === "active"
          ? { kind: "active", lease: captured.lease }
          : { kind: "rejected", error: captured.error };

      return deps.runWithOriginatingContext(context, async () => {
        let lostLease: FencedHubLeaseContext | undefined;
        const res = await deps.sql.transaction<A, E | SqlError>(async (tx) => {
          let verifiedLease: FencedHubLeaseContext | undefined;

          const ensureMutatingLease = async (): Promise<
            Result<void, SqlError>
          > => {
            if (captured.kind === "rejected") {
              return err(captured.error);
            }
            if (verifiedLease !== undefined) {
              return checkLeaseStillValid(verifiedLease);
            }
            const verified = await verifyCapturedLeaseInTx(
              tx,
              captured.lease,
              (lease) => {
                lostLease = lease;
              },
            );
            if (!verified.ok) {
              return verified;
            }
            verifiedLease = verified.value;
            return ok(undefined);
          };

          if (captured.explicit) {
            const initialFence = await ensureMutatingLease();
            if (!initialFence.ok) {
              return initialFence;
            }
          }

          const fencedTx: SqlExecutor = {
            async exec(statement: string) {
              const fence = await ensureMutatingLease();
              if (!fence.ok) return fence;
              return tx.exec(statement);
            },
            async run(query: string, params?: readonly SqlParam[]) {
              const fence = await ensureMutatingLease();
              if (!fence.ok) return fence;
              return tx.run(query, params);
            },
            get(query: string, params?: readonly SqlParam[]) {
              return tx.get(query, params);
            },
            all(query: string, params?: readonly SqlParam[]) {
              return tx.all(query, params);
            },
          };

          const outcome = await fn(fencedTx);
          if (outcome.ok && verifiedLease !== undefined) {
            const stillValid = checkLeaseStillValid(verifiedLease);
            if (!stillValid.ok) {
              return stillValid;
            }
          }
          return outcome;
        });
        if (lostLease !== undefined) {
          lostLease.onLeaseLost();
        }
        return res;
      });
    },

    journalMode(): string {
      return deps.sql.journalMode();
    },

    close(): void {
      deps.sql.close();
    },
  };

  const scopeKey = deps.sql.lockScopeKey;
  if (scopeKey === undefined) {
    return adapterBase;
  }
  return {
    ...adapterBase,
    lockScopeKey: scopeKey,
  };
}

async function releaseHubLease(
  sql: SqlAdapter,
  controllerId: string,
  expectedEpoch: HubEpoch | undefined,
): Promise<Result<void, string>> {
  try {
    const res =
      expectedEpoch !== undefined
        ? await sql.run(
            `UPDATE hub_meta
             SET active_state = 'ClientOnly',
                 active_controller_id = NULL,
                 active_epoch = NULL,
                 lease_heartbeat_ms = NULL,
                 lease_expires_at_ms = NULL,
                 owner_pid = NULL,
                 owner_host_id = NULL
             WHERE singleton = 1
               AND active_controller_id = ?
               AND active_epoch = ?`,
            [controllerId, expectedEpoch],
          )
        : await sql.run(
            `UPDATE hub_meta
             SET active_state = 'ClientOnly',
                 active_controller_id = NULL,
                 active_epoch = NULL,
                 lease_heartbeat_ms = NULL,
                 lease_expires_at_ms = NULL,
                 owner_pid = NULL,
                 owner_host_id = NULL
             WHERE singleton = 1
               AND active_controller_id = ?
               AND active_state = 'HubStarting'
               AND active_epoch IS NULL`,
            [controllerId],
          );
    if (!res.ok) {
      return err(res.error.message);
    }
    return ok(undefined);
  } catch (cause) {
    return err(errorMessage(cause));
  }
}

type CloseListenersOutcome = {
  readonly closedIds: readonly ListenerHandleId[];
  readonly remainingListeners: readonly BoundListener[];
  readonly failures: readonly ListenerCloseFailure[];
};

async function closeAllListeners(
  listeners: readonly BoundListener[],
  force: boolean,
): Promise<CloseListenersOutcome> {
  const closedIds: ListenerHandleId[] = [];
  const remainingReversed: BoundListener[] = [];
  const failuresReversed: ListenerCloseFailure[] = [];
  for (let i = listeners.length - 1; i >= 0; i--) {
    const listener = listeners[i];
    if (listener === undefined) continue;
    try {
      await listener.close(force);
      closedIds.push(listener.id);
    } catch (cause) {
      remainingReversed.push(listener);
      failuresReversed.push({
        listenerId: listener.id,
        message: errorMessage(cause),
      });
    }
  }
  return {
    closedIds,
    remainingListeners: remainingReversed.reverse(),
    failures: failuresReversed.reverse(),
  };
}

export function createVaultHub(options: VaultHubOptions): VaultHub {
  const crypto = options.crypto ?? createNodeEd25519CryptoAdapter();
  const nowMs = options.nowMs ?? (() => Date.now());
  const hubLabel =
    options.hubLabel !== undefined && options.hubLabel.trim().length > 0
      ? options.hubLabel.trim()
      : "Vault Hub";
  const defaultDrainTimeoutMs =
    options.defaultDrainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS;
  const effectiveLeaseTtlMs =
    options.leaseTtlMs !== undefined &&
    Number.isSafeInteger(options.leaseTtlMs) &&
    options.leaseTtlMs >= 1
      ? options.leaseTtlMs
      : DEFAULT_HUB_LEASE_TTL_MS;
  const defaultHeartbeatMs = Math.max(
    1,
    Math.min(
      DEFAULT_HUB_HEARTBEAT_INTERVAL_MS,
      Math.floor(effectiveLeaseTtlMs / 3),
    ),
  );
  const effectiveHeartbeatIntervalMs =
    options.heartbeatIntervalMs !== undefined &&
    Number.isSafeInteger(options.heartbeatIntervalMs) &&
    options.heartbeatIntervalMs >= 1
      ? options.heartbeatIntervalMs
      : defaultHeartbeatMs;
  const ownerProcess = resolveLeaseOwnerProcess(
    options.ownerPid,
    options.ownerHostId,
  );
  const isProcessAlive = options.isProcessAlive ?? defaultIsProcessAlive;

  const ownerDeviceIds = new Set<DeviceId>([
    options.hubIdentity.deviceId,
    ...(options.ownerDeviceIds ?? []),
  ]);
  const controllerId = `ctrl_${bytesToHex(crypto.randomBytes(16))}`;

  type ActivationContext = {
    readonly token: symbol;
    readonly epoch: HubEpoch;
    readonly inFlight: Set<symbol>;
    readonly leaseFence: FencedHubLeaseContext;
    leaseLost: boolean;
    deactivationStarted: boolean;
  };

  type StoredActivationContext =
    | { readonly kind: "active"; readonly activation: ActivationContext }
    | { readonly kind: "rejected"; readonly error: SqlError };

  let state: HubLifecycleState = createInitialHubState();
  let activeActivation: ActivationContext | undefined;
  const activationStorage = new AsyncLocalStorage<StoredActivationContext>();

  const fencedSql = createFencedHubSqlAdapter({
    sql: options.sql,
    nowMs,
    getActiveLease: () => activeActivation?.leaseFence,
    getOriginatingContext: (): FencedHubOriginatingContext | undefined => {
      const stored = activationStorage.getStore();
      if (stored === undefined) return undefined;
      switch (stored.kind) {
        case "active":
          return { kind: "active", lease: stored.activation.leaseFence };
        case "rejected":
          return stored;
        default: {
          const exhaustive: never = stored;
          return exhaustive;
        }
      }
    },
    runWithOriginatingContext: <T>(
      context: FencedHubOriginatingContext,
      fn: () => T,
    ): T => {
      switch (context.kind) {
        case "active":
          return context.lease.runWithActivation(fn);
        case "rejected":
          return activationStorage.run(context, fn);
        default: {
          const exhaustive: never = context;
          return exhaustive;
        }
      }
    },
    getStateStatus: () => state.status,
  });

  function captureMutationActivation(): Result<ActivationContext, SqlError> {
    const originating = activationStorage.getStore();
    if (originating !== undefined) {
      switch (originating.kind) {
        case "rejected":
          return err(originating.error);
        case "active":
          if (
            activeActivation !== originating.activation ||
            originating.activation.leaseLost
          ) {
            return err(tagHubLeaseFenceSqlError({ kind: "hub-lease-lost" }));
          }
          if (state.status !== "HubActive") {
            return err(tagHubNotActiveSqlError(state.status));
          }
          return ok(originating.activation);
        default: {
          const exhaustive: never = originating;
          return exhaustive;
        }
      }
    }
    if (activeActivation !== undefined && activeActivation.leaseLost) {
      return err(tagHubLeaseFenceSqlError({ kind: "hub-lease-lost" }));
    }
    if (state.status !== "HubActive") {
      return err(tagHubNotActiveSqlError(state.status));
    }
    if (activeActivation === undefined) {
      return err(tagHubLeaseFenceSqlError({ kind: "hub-lease-lost" }));
    }
    return ok(activeActivation);
  }

  function runFencedMutation<A, E>(
    fn: () => Promise<Result<A, E>>,
  ): Promise<Result<A, E | SqlError>> {
    const captured = captureMutationActivation();
    if (!captured.ok) {
      return Promise.resolve(captured);
    }
    return activationStorage.run(
      { kind: "active", activation: captured.value },
      fn,
    );
  }

  const rawRepo = createVaultRepository(fencedSql, {
    hash: crypto,
    actorDeviceId: options.hubIdentity.deviceId,
  });
  const rawQueue = createSqliteQueueCoordinator(fencedSql);
  const rawPeers = createPeerRegistry(fencedSql, crypto);

  const repo: VaultRepository = {
    lockScopeKey: rawRepo.lockScopeKey,
    initialize: () => runFencedMutation(() => rawRepo.initialize()),
    recordBlob: (blob, createdAtMs) =>
      runFencedMutation(() => rawRepo.recordBlob(blob, createdAtMs)),
    recordQuarantinedBlob: (blob, byteLength, createdAtMs) =>
      runFencedMutation(() =>
        rawRepo.recordQuarantinedBlob(blob, byteLength, createdAtMs),
      ),
    recordBlobQuarantineEvent: (blob, byteLength, recordedAtMs) =>
      runFencedMutation(() =>
        rawRepo.recordBlobQuarantineEvent(blob, byteLength, recordedAtMs),
      ),
    listBlobQuarantineEvents: () => rawRepo.listBlobQuarantineEvents(),
    invalidateCorruptBlob: (blob, byteLength, recordedAtMs) =>
      runFencedMutation(() =>
        rawRepo.invalidateCorruptBlob(blob, byteLength, recordedAtMs),
      ),
    listBlobs: () => rawRepo.listBlobs(),
    createRecording: (input) =>
      runFencedMutation(() => rawRepo.createRecording(input)),
    getRecording: (recordingId) => rawRepo.getRecording(recordingId),
    listRecordings: () => rawRepo.listRecordings(),
    deleteRecording: (recordingId, deleteOptions) =>
      runFencedMutation(() =>
        rawRepo.deleteRecording(recordingId, deleteOptions),
      ),
    updateRecordingPolicy: (recordingId, policy, updateOptions) =>
      runFencedMutation(() =>
        rawRepo.updateRecordingPolicy(recordingId, policy, updateOptions),
      ),
    attachTrack: (input) => runFencedMutation(() => rawRepo.attachTrack(input)),
    upsertTranscriptSegments: (recordingId, segments) =>
      runFencedMutation(() =>
        rawRepo.upsertTranscriptSegments(recordingId, segments),
      ),
    listTranscriptSegments: (recordingId) =>
      rawRepo.listTranscriptSegments(recordingId),
    searchTranscripts: (input) => rawRepo.searchTranscripts(input),
    registerDevice: (device) =>
      runFencedMutation(() => rawRepo.registerDevice(device)),
    revokeDevice: (device) =>
      runFencedMutation(() => rawRepo.revokeDevice(device)),
    restoreDeviceRecord: (device) =>
      runFencedMutation(() => rawRepo.restoreDeviceRecord(device)),
    listDevices: () => rawRepo.listDevices(),
    appendSyncOp: (op) => runFencedMutation(() => rawRepo.appendSyncOp(op)),
    appendSyncOps: (ops) => runFencedMutation(() => rawRepo.appendSyncOps(ops)),
    listSyncOps: () => rawRepo.listSyncOps(),
    readVaultSnapshot: () => rawRepo.readVaultSnapshot(),
    restoreVaultSnapshot: (input) =>
      runFencedMutation(() => rawRepo.restoreVaultSnapshot(input)),
    runRestoreTransaction<A, E>(
      fn: (ctx: VaultRestoreContext) => Promise<Result<A, E>>,
    ): Promise<Result<A, RestoreTransactionError<E>>> {
      const captured = captureMutationActivation();
      if (!captured.ok) {
        return Promise.resolve(
          err({ kind: "sql-error", error: captured.error }),
        );
      }
      return activationStorage.run(
        { kind: "active", activation: captured.value },
        () => rawRepo.runRestoreTransaction(fn),
      );
    },
    getOrCreateLocalActorId: () =>
      runFencedMutation(() => rawRepo.getOrCreateLocalActorId()),
    importPlaudRecording: (input) =>
      runFencedMutation(() => rawRepo.importPlaudRecording(input)),
  };

  const queue: SqliteQueueCoordinator = {
    initialize: (initialEpoch) =>
      runFencedMutation(() => rawQueue.initialize(initialEpoch)),
    enqueue: (input, stageInput) =>
      runFencedMutation(() => rawQueue.enqueue(input, stageInput)),
    leaseNext: (worker, atMs) =>
      runFencedMutation(() => rawQueue.leaseNext(worker, atMs)),
    heartbeat: (jobId, workerId, epoch, fencingToken, atMs) =>
      runFencedMutation(() =>
        rawQueue.heartbeat(jobId, workerId, epoch, fencingToken, atMs),
      ),
    assertLeaseAuthorized: (jobId, workerId, epoch, fencingToken, atMs) =>
      runFencedMutation(() =>
        rawQueue.assertLeaseAuthorized(
          jobId,
          workerId,
          epoch,
          fencingToken,
          atMs,
        ),
      ),
    getAuthorizedJobInput: (jobId, workerId, epoch, fencingToken, atMs) =>
      runFencedMutation(() =>
        rawQueue.getAuthorizedJobInput(
          jobId,
          workerId,
          epoch,
          fencingToken,
          atMs,
        ),
      ),
    getJobInputModelId: (jobId) => rawQueue.getJobInputModelId(jobId),
    getMinutesHistory: (recordingId) => rawQueue.getMinutesHistory(recordingId),
    commit: (jobId, workerId, epoch, fencingToken, payload, artifact, atMs) =>
      runFencedMutation(() =>
        rawQueue.commit(
          jobId,
          workerId,
          epoch,
          fencingToken,
          payload,
          artifact,
          atMs,
        ),
      ),
    fail: (jobId, workerId, epoch, fencingToken, reason, atMs) =>
      runFencedMutation(() =>
        rawQueue.fail(jobId, workerId, epoch, fencingToken, reason, atMs),
      ),
    requeueForNewRevision: (jobId, enqueuedAtMs) =>
      runFencedMutation(() =>
        rawQueue.requeueForNewRevision(jobId, enqueuedAtMs),
      ),
    advanceEpoch: () => runFencedMutation(() => rawQueue.advanceEpoch()),
    applyRecordingPolicy: (recordingId, policy) =>
      runFencedMutation(() =>
        rawQueue.applyRecordingPolicy(recordingId, policy),
      ),
    getArtifact: (jobId) => rawQueue.getArtifact(jobId),
    getState: () => rawQueue.getState(),
  };

  const peers: PeerRegistry = {
    initialize: () => runFencedMutation(() => rawPeers.initialize()),
    registerPairedPeer: (input) =>
      runFencedMutation(() => rawPeers.registerPairedPeer(input)),
    getPeer: (deviceId) => rawPeers.getPeer(deviceId),
    listPeers: () => rawPeers.listPeers(),
    revokePeer: (deviceId, reason, revokedAtMs) =>
      runFencedMutation(() =>
        rawPeers.revokePeer(deviceId, reason, revokedAtMs),
      ),
  };

  const pairing = createPairingService({
    sql: fencedSql,
    peers,
    crypto,
    hubIdentity: options.hubIdentity,
    maxFailedAttempts: options.maxPairingAttempts,
  });

  const startupRepo = createVaultRepository(options.sql, {
    hash: crypto,
    actorDeviceId: options.hubIdentity.deviceId,
  });
  const startupQueue = createSqliteQueueCoordinator(options.sql);
  const startupPeers = createPeerRegistry(options.sql, crypto);

  const effectiveMaxClockSkewMs =
    options.maxClockSkewMs !== undefined &&
    Number.isSafeInteger(options.maxClockSkewMs) &&
    options.maxClockSkewMs >= 0
      ? options.maxClockSkewMs
      : DEFAULT_MAX_CLOCK_SKEW_MS;
  const minimumReplayWindowMs = Math.max(1, 2 * effectiveMaxClockSkewMs);
  const configuredReplayWindowMs =
    options.replayWindowMs !== undefined &&
    Number.isSafeInteger(options.replayWindowMs) &&
    options.replayWindowMs > 0
      ? options.replayWindowMs
      : minimumReplayWindowMs;
  const replayCache = createReplayNonceCache({
    windowMs: Math.max(configuredReplayWindowMs, minimumReplayWindowMs),
    maxEntries: options.maxReplayEntries,
    maxEntriesPerDevice: options.maxReplayEntriesPerDevice,
  });
  let lastDeactivatedByLeaseLoss = false;
  let boundListeners: BoundListener[] = [];
  let pendingStartFailure: HubStartFailure | undefined;
  let pendingDrainTimedOut = false;
  let lifecycleBusy = false;
  const lifecycleWaiters: Array<() => void> = [];
  let drainIdleWaiters: Array<() => void> = [];
  const activeSessions = new Map<DeviceId, Set<AbortController>>();
  let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
  let consecutiveHeartbeatFailures = 0;
  let autoDeactivationRetryTimer: ReturnType<typeof setTimeout> | undefined;

  function clearAutoDeactivationRetryTimer(): void {
    if (autoDeactivationRetryTimer !== undefined) {
      clearTimeout(autoDeactivationRetryTimer);
      autoDeactivationRetryTimer = undefined;
    }
  }

  function scheduleAutoDeactivationRetry(
    activation: ActivationContext,
    reason: string,
    attempt: number,
  ): void {
    clearAutoDeactivationRetryTimer();
    if (
      activeActivation !== activation ||
      state.status !== "HubDraining" ||
      attempt >= MAX_AUTO_DEACTIVATION_RETRIES
    ) {
      return;
    }
    const nextAttempt = attempt + 1;
    const delayMs = Math.min(
      MAX_AUTO_DEACTIVATION_RETRY_DELAY_MS,
      INITIAL_AUTO_DEACTIVATION_RETRY_DELAY_MS * 2 ** (nextAttempt - 1),
    );
    const timer = setTimeout(() => {
      if (autoDeactivationRetryTimer !== timer) {
        return;
      }
      autoDeactivationRetryTimer = undefined;
      if (activeActivation !== activation) {
        return;
      }
      void deactivateOnLeaseLost(activation, reason, nextAttempt);
    }, delayMs);
    unrefTimerHandle(timer);
    autoDeactivationRetryTimer = timer;
  }

  function stopLeaseHeartbeat(): void {
    if (heartbeatTimer !== undefined) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = undefined;
    }
    consecutiveHeartbeatFailures = 0;
  }

  async function deactivateOnLeaseLost(
    activation: ActivationContext,
    reason: string,
    attempt = 0,
  ): Promise<void> {
    if (activeActivation !== activation) {
      return;
    }
    await serializeLifecycle(async () => {
      if (activeActivation !== activation) {
        return;
      }
      clearAutoDeactivationRetryTimer();
      if (state.status === "ClientOnly" || state.status === "HubStarting") {
        return;
      }

      if (state.status === "HubActive") {
        const drainStartedAtMs = nowMs();
        const beginDrain = transitionHubState(state, {
          kind: "begin-drain",
          drainStartedAtMs,
          drainTimeoutMs: 0,
          reason,
        });
        if (!beginDrain.ok || beginDrain.value.status !== "HubDraining") {
          return;
        }
        pendingDrainTimedOut = false;
        state = beginDrain.value;
      }

      const previousEpoch = state.epoch;
      const drainDeadlineMs = state.drainDeadlineMs;

      if (
        !pendingDrainTimedOut &&
        (state.inFlightRequests > 0 || activation.inFlight.size > 0)
      ) {
        await new Promise<void>((resolve) => {
          let settled = false;
          const onIdle = (): void => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve();
          };
          const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            drainIdleWaiters = drainIdleWaiters.filter((fn) => fn !== onIdle);
            resolve();
          }, 50);
          unrefTimerHandle(timer);
          drainIdleWaiters.push(onIdle);
        });
      }

      abortAllSessions("hub-lease-lost");

      const effectiveTimedOut =
        pendingDrainTimedOut ||
        state.inFlightRequests > 0 ||
        activation.inFlight.size > 0;
      const listenersToClose = [...boundListeners];
      const closeOutcome = await closeAllListeners(
        listenersToClose,
        effectiveTimedOut,
      );
      boundListeners = [...closeOutcome.remainingListeners];
      for (const closedId of closeOutcome.closedIds) {
        const closedState = transitionHubState(state, {
          kind: "listener-closed",
          listenerId: closedId,
        });
        if (closedState.ok) {
          state = closedState.value;
        }
      }
      if (closeOutcome.failures.length > 0 || boundListeners.length > 0) {
        pendingDrainTimedOut = effectiveTimedOut;
        scheduleAutoDeactivationRetry(activation, reason, attempt);
        return;
      }

      const finishedAtMs = effectiveTimedOut
        ? Math.max(nowMs(), drainDeadlineMs)
        : nowMs();
      const finishRes = transitionHubState(state, {
        kind: "finish-drain",
        finishedAtMs,
        closedListeners: [],
        timedOut: effectiveTimedOut,
      });
      if (!finishRes.ok) {
        return;
      }
      stopLeaseHeartbeat();
      const releaseRes = await releaseHubLease(
        options.sql,
        controllerId,
        previousEpoch,
      );
      if (!releaseRes.ok) {
        pendingDrainTimedOut = effectiveTimedOut;
        scheduleAutoDeactivationRetry(activation, reason, attempt);
        return;
      }
      clearAutoDeactivationRetryTimer();
      pendingDrainTimedOut = false;
      if (activeActivation === activation) {
        activeActivation = undefined;
      }
      state = finishRes.value;
    });
  }

  function triggerLeaseLostDeactivation(
    activation: ActivationContext,
    reason: string,
  ): void {
    if (activeActivation !== activation) {
      return;
    }
    stopLeaseHeartbeat();
    activation.leaseLost = true;
    lastDeactivatedByLeaseLoss = true;
    abortAllSessions("hub-lease-lost");
    if (activation.deactivationStarted) {
      return;
    }
    activation.deactivationStarted = true;
    void deactivateOnLeaseLost(activation, reason);
  }

  function startLeaseHeartbeat(
    activation: ActivationContext | undefined,
  ): void {
    stopLeaseHeartbeat();
    const expectedEpoch = activation?.epoch;
    let inFlight = false;
    const timer = setInterval(() => {
      if (
        heartbeatTimer !== timer ||
        inFlight ||
        state.status === "ClientOnly"
      ) {
        return;
      }
      if (activation !== undefined && activeActivation !== activation) {
        return;
      }
      if (activation === undefined && state.status !== "HubStarting") {
        return;
      }
      if (activation !== undefined && activation.leaseLost) {
        stopLeaseHeartbeat();
        return;
      }
      const tickMs = nowMs();
      const nextExpiryMs = computeLeaseExpiryMs(tickMs, effectiveLeaseTtlMs);
      if (nextExpiryMs === undefined) {
        return;
      }
      inFlight = true;
      void renewHubLease(
        options.sql,
        controllerId,
        expectedEpoch,
        tickMs,
        nextExpiryMs,
      ).then((renewed) => {
        inFlight = false;
        if (heartbeatTimer !== timer) {
          return;
        }
        if (activation !== undefined && activeActivation !== activation) {
          return;
        }
        if (activation === undefined && state.status !== "HubStarting") {
          return;
        }
        if (activation !== undefined && activation.leaseLost) {
          stopLeaseHeartbeat();
          return;
        }
        if (!renewed.ok) {
          consecutiveHeartbeatFailures += 1;
          if (
            consecutiveHeartbeatFailures >= MAX_CONSECUTIVE_HEARTBEAT_FAILURES
          ) {
            if (activation !== undefined) {
              triggerLeaseLostDeactivation(
                activation,
                "lease-heartbeat-failed",
              );
            } else {
              stopLeaseHeartbeat();
            }
          }
          return;
        }
        consecutiveHeartbeatFailures = 0;
        if (!renewed.value) {
          if (activation !== undefined) {
            triggerLeaseLostDeactivation(activation, "lease-lost");
          } else {
            stopLeaseHeartbeat();
          }
        }
      });
    }, effectiveHeartbeatIntervalMs);
    unrefTimerHandle(timer);
    heartbeatTimer = timer;
  }

  async function verifyActiveHubLease(): Promise<
    Result<void, HubLeaseFenceError>
  > {
    const originating = activationStorage.getStore();
    let activation: ActivationContext | undefined;
    if (originating !== undefined) {
      switch (originating.kind) {
        case "active":
          activation = originating.activation;
          break;
        case "rejected":
          return err({ kind: "hub-lease-lost" });
        default: {
          const exhaustive: never = originating;
          return exhaustive;
        }
      }
    } else {
      activation = activeActivation;
    }
    if (
      activation === undefined ||
      activeActivation !== activation ||
      state.status !== "HubActive" ||
      activation.leaseLost
    ) {
      return err({ kind: "hub-lease-lost" });
    }
    const ownedRes = await checkHubLeaseOwned(
      options.sql,
      controllerId,
      activation.epoch,
      nowMs(),
    );
    if (
      activeActivation !== activation ||
      state.status !== "HubActive" ||
      activation.leaseLost
    ) {
      return err({ kind: "hub-lease-lost" });
    }
    if (!ownedRes.ok) {
      return err({ kind: "hub-lease-unverified", message: ownedRes.error });
    }
    if (!ownedRes.value) {
      triggerLeaseLostDeactivation(activation, "lease-lost");
      return err({ kind: "hub-lease-lost" });
    }
    return ok(undefined);
  }

  function releaseLifecycleLock(): void {
    const next = lifecycleWaiters.shift();
    if (next !== undefined) {
      next();
    } else {
      lifecycleBusy = false;
    }
  }

  function serializeLifecycle<T>(task: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const execute = (): void => {
        let promise: Promise<T>;
        try {
          promise = task();
        } catch (cause) {
          releaseLifecycleLock();
          reject(cause);
          return;
        }
        promise.then(
          (value) => {
            releaseLifecycleLock();
            resolve(value);
          },
          (cause) => {
            releaseLifecycleLock();
            reject(cause);
          },
        );
      };

      if (!lifecycleBusy) {
        lifecycleBusy = true;
        execute();
      } else {
        lifecycleWaiters.push(execute);
      }
    });
  }

  function notifyDrainIfIdle(): void {
    if (
      (state.status === "HubDraining" || state.status === "HubActive") &&
      state.inFlightRequests === 0 &&
      (activeActivation === undefined ||
        activeActivation.inFlight.size === 0) &&
      drainIdleWaiters.length > 0
    ) {
      const waiters = drainIdleWaiters;
      drainIdleWaiters = [];
      for (const resolve of waiters) {
        resolve();
      }
    }
  }

  function registerActiveSession(
    deviceId: DeviceId,
    controller: AbortController,
  ): () => void {
    let bucket = activeSessions.get(deviceId);
    if (bucket === undefined) {
      bucket = new Set<AbortController>();
      activeSessions.set(deviceId, bucket);
    }
    bucket.add(controller);
    return () => {
      const current = activeSessions.get(deviceId);
      if (current === undefined) return;
      current.delete(controller);
      if (current.size === 0) {
        activeSessions.delete(deviceId);
      }
    };
  }

  function abortDeviceSessions(deviceId: DeviceId): void {
    const controllers = activeSessions.get(deviceId);
    if (controllers === undefined) return;
    activeSessions.delete(deviceId);
    for (const controller of controllers) {
      controller.abort("peer-revoked");
    }
  }

  function abortAllSessions(reason = "hub-draining"): void {
    for (const [deviceId, controllers] of activeSessions) {
      activeSessions.delete(deviceId);
      for (const controller of controllers) {
        controller.abort(reason);
      }
    }
  }

  function requireActiveHubForMutation(): Result<
    ActivationContext,
    NotActiveHubError | { readonly kind: "hub-lease-lost" }
  > {
    if (state.status !== "HubActive") {
      return err({ kind: "not-active-hub", status: state.status });
    }
    const activation = activeActivation;
    if (activation === undefined) {
      return err({ kind: "not-active-hub", status: state.status });
    }
    if (activation.leaseLost) {
      return err({ kind: "hub-lease-lost" });
    }
    return ok(activation);
  }

  function resolveActivationForMutation(): Result<
    ActivationContext,
    NotActiveHubError | { readonly kind: "hub-lease-lost" }
  > {
    const originating = activationStorage.getStore();
    if (originating !== undefined) {
      switch (originating.kind) {
        case "rejected": {
          const notActive = extractHubNotActiveSqlError(originating.error);
          if (notActive !== undefined) {
            return err(notActive);
          }
          return err({ kind: "hub-lease-lost" });
        }
        case "active":
          if (
            activeActivation !== originating.activation ||
            originating.activation.leaseLost
          ) {
            return err({ kind: "hub-lease-lost" });
          }
          if (state.status !== "HubActive") {
            return err({ kind: "not-active-hub", status: state.status });
          }
          return ok(originating.activation);
        default: {
          const exhaustive: never = originating;
          return exhaustive;
        }
      }
    }
    return requireActiveHubForMutation();
  }

  async function completePairing(
    request: unknown,
  ): Promise<Result<PairedDevice, VaultHubPairingError>> {
    const active = resolveActivationForMutation();
    if (!active.ok) {
      return active;
    }
    return activationStorage.run(
      { kind: "active", activation: active.value },
      async () => {
        const leaseRes = await verifyActiveHubLease();
        if (!leaseRes.ok) {
          return err({ kind: "hub-lease-lost" });
        }
        const completed = await pairing.completeSession(request, nowMs());
        if (!completed.ok) {
          if (extractHubLeaseFenceError(completed.error) !== undefined) {
            return err({ kind: "hub-lease-lost" });
          }
          const notActive = extractHubNotActiveSqlError(completed.error);
          if (notActive !== undefined) {
            return err(notActive);
          }
        }
        return completed;
      },
    );
  }

  async function revokePeer(
    deviceId: DeviceId,
    reason: string,
  ): Promise<Result<RevokePeerResult, VaultHubRevokeError>> {
    const active = resolveActivationForMutation();
    if (!active.ok) {
      return active;
    }
    if (deviceId === options.hubIdentity.deviceId) {
      return err({ kind: "cannot-revoke-active-hub", deviceId });
    }
    const activation = active.value;
    return activationStorage.run({ kind: "active", activation }, async () => {
      const leaseRes = await verifyActiveHubLease();
      if (!leaseRes.ok) {
        return err({ kind: "hub-lease-lost" });
      }
      const revoked = await peers.revokePeer(deviceId, reason, nowMs());
      if (!revoked.ok) {
        if (extractHubLeaseFenceError(revoked.error) !== undefined) {
          return err({ kind: "hub-lease-lost" });
        }
        const notActive = extractHubNotActiveSqlError(revoked.error);
        if (notActive !== undefined) {
          return err(notActive);
        }
        return revoked;
      }
      if (activeActivation === activation) {
        abortDeviceSessions(deviceId);
      }
      return revoked;
    });
  }

  const innerRouter = createVaultHubServer({
    getState: () => state,
    nowMs,
    crypto,
    peers,
    replayCache,
    repo,
    queue,
    blobStore: options.blobStore,
    maxClockSkewMs: options.maxClockSkewMs,
    ownerDeviceIds,
    verifyHubLease: verifyActiveHubLease,
    completePairing,
    revokePeer,
    registerActiveSession,
  });

  function hubNotActiveResponse(
    status: HubLifecycleState["status"],
  ): HubHttpResponse {
    return {
      status: 503,
      headers: { "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify({
        error: {
          code: "hub-not-active",
          message: `Hub is currently ${status}`,
        },
      }),
    };
  }

  function hubLeaseLostResponse(): HubHttpResponse {
    return {
      status: 503,
      headers: { "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify({
        error: {
          code: "hub-lease-lost",
          message: "Hub lease lost; controller fenced",
        },
      }),
    };
  }

  async function handleRequest(
    request: HubHttpRequest,
  ): Promise<HubHttpResponse> {
    const activation = activeActivation;
    if (activation === undefined) {
      return lastDeactivatedByLeaseLoss
        ? hubLeaseLostResponse()
        : hubNotActiveResponse(state.status);
    }
    if (activation.leaseLost) {
      return hubLeaseLostResponse();
    }
    const started = transitionHubState(state, { kind: "request-started" });
    if (!started.ok) {
      return hubNotActiveResponse(state.status);
    }
    const requestToken = Symbol("hub-request");
    activation.inFlight.add(requestToken);
    state = started.value;
    try {
      return await activationStorage.run({ kind: "active", activation }, () =>
        innerRouter(request),
      );
    } finally {
      const removed = activation.inFlight.delete(requestToken);
      if (removed && activeActivation === activation) {
        const finished = transitionHubState(state, {
          kind: "request-finished",
        });
        if (finished.ok) {
          state = finished.value;
        }
        notifyDrainIfIdle();
      }
    }
  }

  function mapTransitionError(
    error: HubTransitionError,
    failures: readonly ListenerCloseFailure[] = [],
    triggerFailure?: HubStartFailure,
  ): VaultHubDrainError {
    if (error.kind === "partial-listeners-open") {
      return {
        kind: "partial-listeners-open",
        openListeners: error.openListeners,
        failures,
        ...(triggerFailure !== undefined ? { triggerFailure } : {}),
      };
    }
    return error;
  }

  async function rollbackStart(
    opened: readonly BoundListener[],
    failure: HubStartFailure,
  ): Promise<Result<never, VaultHubStartError>> {
    const closeOutcome = await closeAllListeners(opened, true);
    boundListeners = [...closeOutcome.remainingListeners];
    for (const closedId of closeOutcome.closedIds) {
      const closedState = transitionHubState(state, {
        kind: "listener-closed",
        listenerId: closedId,
      });
      if (closedState.ok) {
        state = closedState.value;
      }
    }
    if (closeOutcome.failures.length > 0) {
      pendingStartFailure = failure;
      return err({
        kind: "partial-listeners-open",
        openListeners: closeOutcome.remainingListeners.map((l) => l.id),
        failures: closeOutcome.failures,
        triggerFailure: failure,
      });
    }
    const failedState = transitionHubState(state, {
      kind: "activation-failed",
      failure,
      closedListeners: closeOutcome.closedIds,
    });
    if (!failedState.ok) {
      return err(
        mapTransitionError(failedState.error, closeOutcome.failures, failure),
      );
    }
    stopLeaseHeartbeat();
    const releaseRes = await releaseHubLease(
      options.sql,
      controllerId,
      undefined,
    );
    if (!releaseRes.ok) {
      pendingStartFailure = failure;
      return err({
        kind: "storage-error",
        message: releaseRes.error,
        triggerFailure: failure,
      });
    }
    pendingStartFailure = undefined;
    state = failedState.value;
    return err(failure);
  }

  return {
    getState(): HubLifecycleState {
      return state;
    },

    getBoundListeners(): readonly BoundListener[] {
      return [...boundListeners];
    },

    getRepository(): VaultRepository {
      return repo;
    },

    getQueue(): SqliteQueueCoordinator {
      return queue;
    },

    getPeerRegistry(): PeerRegistry {
      return peers;
    },

    start(): Promise<Result<HubActiveState, VaultHubStartError>> {
      return serializeLifecycle(async () => {
        if (state.status !== "ClientOnly") {
          return err({
            kind: "invalid-transition",
            from: state.status,
            event: "begin-start",
          });
        }
        if (options.listeners.length === 0) {
          return err({ kind: "no-listeners-configured" });
        }

        let schemaRes: Result<void, string>;
        try {
          schemaRes = await ensureHubMetaSchema(options.sql);
        } catch (cause) {
          return err({
            kind: "storage-init-failed",
            message: errorMessage(cause),
          });
        }
        if (!schemaRes.ok) {
          return err({
            kind: "storage-init-failed",
            message: schemaRes.error,
          });
        }

        const startedAtMs = nowMs();
        let reservedRes: Result<HubEpoch, VaultHubStartError>;
        try {
          reservedRes = await acquireHubStartReservation({
            sql: options.sql,
            hubDeviceId: options.hubIdentity.deviceId,
            controllerId,
            inMemoryLast: state.lastEpoch,
            reserveNowMs: startedAtMs,
            leaseTtlMs: effectiveLeaseTtlMs,
            owner: ownerProcess,
            isProcessAlive,
          });
        } catch (cause) {
          return err({
            kind: "storage-init-failed",
            message: errorMessage(cause),
          });
        }
        if (!reservedRes.ok) {
          return err(reservedRes.error);
        }
        const targetEpoch = reservedRes.value;

        const beginRes = transitionHubState(state, {
          kind: "begin-start",
          hubDeviceId: options.hubIdentity.deviceId,
          epoch: targetEpoch,
          startedAtMs,
        });
        if (!beginRes.ok) {
          stopLeaseHeartbeat();
          const releaseRes = await releaseHubLease(
            options.sql,
            controllerId,
            undefined,
          );
          if (!releaseRes.ok) {
            return err({
              kind: "storage-error",
              message: releaseRes.error,
            });
          }
          return err(mapTransitionError(beginRes.error));
        }
        state = beginRes.value;
        startLeaseHeartbeat(undefined);

        const opened: BoundListener[] = [];

        try {
          for (const factory of options.listeners) {
            let boundRes: Awaited<ReturnType<HubListenerFactory["start"]>>;
            try {
              boundRes = await factory.start(handleRequest);
            } catch (cause) {
              return rollbackStart(opened, {
                kind: "listener-bind-failed",
                listenerId: factory.id,
                message: errorMessage(cause),
              });
            }
            if (!boundRes.ok) {
              return rollbackStart(opened, {
                kind: "listener-bind-failed",
                listenerId: factory.id,
                message: boundRes.error.message,
              });
            }
            opened.push(boundRes.value);
            const openedTransition = transitionHubState(state, {
              kind: "listener-opened",
              listenerId: boundRes.value.id,
            });
            if (!openedTransition.ok) {
              return rollbackStart(opened, {
                kind: "listener-bind-failed",
                listenerId: factory.id,
                message: `Duplicate listener handle ${factory.id}`,
              });
            }
            state = openedTransition.value;
          }

          if (options.verifyVaultState !== undefined) {
            let verified: Result<void, string>;
            try {
              verified = await options.verifyVaultState();
            } catch (cause) {
              return rollbackStart(opened, {
                kind: "vault-verification-failed",
                message: errorMessage(cause),
              });
            }
            if (!verified.ok) {
              return rollbackStart(opened, {
                kind: "vault-verification-failed",
                message: verified.error,
              });
            }
          }

          const activatedAtMs = nowMs();
          const activatedRes = transitionHubState(state, {
            kind: "activation-succeeded",
            activatedAtMs,
          });
          if (!activatedRes.ok || activatedRes.value.status !== "HubActive") {
            return rollbackStart(opened, {
              kind: "storage-init-failed",
              message: "Failed to transition hub to HubActive",
            });
          }

          const repoInit = await startupRepo.initialize();
          if (!repoInit.ok) {
            return rollbackStart(opened, {
              kind: "storage-init-failed",
              message: `VaultRepository init failed: ${repoInit.error.kind}`,
            });
          }

          const peersInit = await startupPeers.initialize();
          if (!peersInit.ok) {
            return rollbackStart(opened, {
              kind: "storage-init-failed",
              message: `PeerRegistry init failed: ${peersInit.error.kind}`,
            });
          }

          const selfReg = await startupPeers.registerPairedPeer({
            deviceId: options.hubIdentity.deviceId,
            label: hubLabel,
            publicKeyHex: options.hubIdentity.publicKeyHex,
            createdAtMs: activatedAtMs,
          });
          if (!selfReg.ok) {
            return rollbackStart(opened, {
              kind: "storage-init-failed",
              message: `Failed to register hub identity: ${selfReg.error.kind}`,
            });
          }

          const queueInit = await startupQueue.initialize(1);
          if (!queueInit.ok) {
            return rollbackStart(opened, {
              kind: "storage-init-failed",
              message: `QueueCoordinator init failed: ${queueInit.error.kind}`,
            });
          }

          const activatedExpiryMs = computeLeaseExpiryMs(
            activatedAtMs,
            effectiveLeaseTtlMs,
          );
          if (activatedExpiryMs === undefined) {
            return rollbackStart(opened, {
              kind: "storage-init-failed",
              message: "Activation lease expiry overflowed safe integer range",
            });
          }

          const commitRes = await commitHubActiveAndAdvanceQueueEpoch(
            options.sql,
            options.hubIdentity.deviceId,
            controllerId,
            targetEpoch,
            activatedAtMs,
            activatedExpiryMs,
          );
          if (!commitRes.ok) {
            return rollbackStart(opened, {
              kind: "storage-init-failed",
              message: commitRes.error,
            });
          }

          const activation: ActivationContext = {
            token: Symbol("hub-activation"),
            epoch: activatedRes.value.epoch,
            inFlight: new Set<symbol>(),
            leaseLost: false,
            deactivationStarted: false,
            leaseFence: {
              controllerId,
              epoch: activatedRes.value.epoch,
              isLeaseLost: () => activation.leaseLost,
              markLeaseLost: () => {
                if (activeActivation === activation) {
                  activation.leaseLost = true;
                }
              },
              onLeaseLost: () => {
                if (activeActivation !== activation) {
                  return;
                }
                triggerLeaseLostDeactivation(activation, "lease-lost");
              },
              runWithActivation: <T>(fn: () => T): T =>
                activationStorage.run({ kind: "active", activation }, fn),
            },
          };
          clearAutoDeactivationRetryTimer();
          boundListeners = [...opened];
          activeActivation = activation;
          lastDeactivatedByLeaseLoss = false;
          state = activatedRes.value;
          startLeaseHeartbeat(activation);
          return ok(activatedRes.value);
        } catch (cause) {
          return rollbackStart(opened, {
            kind: "storage-init-failed",
            message: errorMessage(cause),
          });
        }
      });
    },

    drain(
      reason = "shutdown",
      timeoutMs = defaultDrainTimeoutMs,
    ): Promise<Result<HubDrainResult, VaultHubDrainError>> {
      return serializeLifecycle(async () => {
        if (state.status === "ClientOnly") {
          return err({
            kind: "invalid-transition",
            from: state.status,
            event: "begin-drain",
          });
        }

        clearAutoDeactivationRetryTimer();

        if (state.status === "HubStarting") {
          if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0) {
            return err({ kind: "invalid-timestamp", value: timeoutMs });
          }
          const previousEpoch = state.epoch;
          const closeOutcome = await closeAllListeners(
            [...boundListeners],
            true,
          );
          boundListeners = [...closeOutcome.remainingListeners];
          for (const closedId of closeOutcome.closedIds) {
            const closedState = transitionHubState(state, {
              kind: "listener-closed",
              listenerId: closedId,
            });
            if (closedState.ok) {
              state = closedState.value;
            }
          }
          if (closeOutcome.failures.length > 0) {
            return err({
              kind: "partial-listeners-open",
              openListeners: closeOutcome.remainingListeners.map((l) => l.id),
              failures: closeOutcome.failures,
              ...(pendingStartFailure !== undefined
                ? { triggerFailure: pendingStartFailure }
                : {}),
            });
          }

          const failure: HubStartFailure = pendingStartFailure ?? {
            kind: "storage-init-failed",
            message: "Hub start cleanup retried via drain",
          };
          const failedState = transitionHubState(state, {
            kind: "activation-failed",
            failure,
            closedListeners: [],
          });
          if (!failedState.ok) {
            return err(
              mapTransitionError(
                failedState.error,
                closeOutcome.failures,
                failure,
              ),
            );
          }
          stopLeaseHeartbeat();
          const releaseRes = await releaseHubLease(
            options.sql,
            controllerId,
            undefined,
          );
          if (!releaseRes.ok) {
            return err({
              kind: "storage-error",
              message: releaseRes.error,
              ...(pendingStartFailure !== undefined
                ? { triggerFailure: pendingStartFailure }
                : {}),
            });
          }
          pendingStartFailure = undefined;
          pendingDrainTimedOut = false;
          activeActivation = undefined;
          lastDeactivatedByLeaseLoss = false;
          state = failedState.value;
          return ok({
            previousEpoch,
            timedOut: false,
            closedListenerCount: closeOutcome.closedIds.length,
          });
        }

        if (state.status === "HubActive") {
          const drainStartedAtMs = nowMs();
          const beginDrain = transitionHubState(state, {
            kind: "begin-drain",
            drainStartedAtMs,
            drainTimeoutMs: timeoutMs,
            reason,
          });
          if (!beginDrain.ok || beginDrain.value.status !== "HubDraining") {
            return err(
              beginDrain.ok
                ? {
                    kind: "invalid-transition",
                    from: state.status,
                    event: "begin-drain",
                  }
                : mapTransitionError(beginDrain.error),
            );
          }
          pendingDrainTimedOut = false;
          state = beginDrain.value;
        } else if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 0) {
          return err({ kind: "invalid-timestamp", value: timeoutMs });
        }

        const previousEpoch = state.epoch;
        const drainDeadlineMs = state.drainDeadlineMs;
        const drainActivation = activeActivation;
        let timedOut = false;
        if (
          !pendingDrainTimedOut &&
          drainActivation !== undefined &&
          (state.inFlightRequests > 0 || drainActivation.inFlight.size > 0)
        ) {
          await new Promise<void>((resolve) => {
            let settled = false;
            const onIdle = (): void => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              resolve();
            };
            const timer = setTimeout(() => {
              if (settled) return;
              settled = true;
              timedOut = true;
              drainIdleWaiters = drainIdleWaiters.filter((fn) => fn !== onIdle);
              resolve();
            }, timeoutMs);
            drainIdleWaiters.push(onIdle);
          });
        }

        if (timedOut) {
          abortAllSessions();
        }

        const effectiveTimedOut =
          timedOut || pendingDrainTimedOut || state.inFlightRequests > 0;
        const listenersToClose = [...boundListeners];
        const closeOutcome = await closeAllListeners(
          listenersToClose,
          effectiveTimedOut,
        );
        boundListeners = [...closeOutcome.remainingListeners];
        for (const closedId of closeOutcome.closedIds) {
          const closedState = transitionHubState(state, {
            kind: "listener-closed",
            listenerId: closedId,
          });
          if (closedState.ok) {
            state = closedState.value;
          }
        }
        if (closeOutcome.failures.length > 0 || boundListeners.length > 0) {
          pendingDrainTimedOut = effectiveTimedOut;
          if (effectiveTimedOut) {
            activeActivation = undefined;
          }
          return err({
            kind: "partial-listeners-open",
            openListeners: closeOutcome.remainingListeners.map((l) => l.id),
            failures: closeOutcome.failures,
          });
        }

        const finishedAtMs = effectiveTimedOut
          ? Math.max(nowMs(), drainDeadlineMs)
          : nowMs();
        const finishRes = transitionHubState(state, {
          kind: "finish-drain",
          finishedAtMs,
          closedListeners: [],
          timedOut: effectiveTimedOut,
        });
        if (!finishRes.ok) {
          return err(
            mapTransitionError(finishRes.error, closeOutcome.failures),
          );
        }
        stopLeaseHeartbeat();
        const releaseRes = await releaseHubLease(
          options.sql,
          controllerId,
          previousEpoch,
        );
        if (!releaseRes.ok) {
          pendingDrainTimedOut = effectiveTimedOut;
          if (effectiveTimedOut) {
            activeActivation = undefined;
          }
          return err({
            kind: "storage-error",
            message: releaseRes.error,
          });
        }
        clearAutoDeactivationRetryTimer();
        pendingDrainTimedOut = false;
        const wasLeaseLost =
          drainActivation?.leaseLost === true || lastDeactivatedByLeaseLoss;
        activeActivation = undefined;
        lastDeactivatedByLeaseLoss = wasLeaseLost;
        state = finishRes.value;
        return ok({
          previousEpoch,
          timedOut: effectiveTimedOut,
          closedListenerCount: closeOutcome.closedIds.length,
        });
      });
    },

    async createPairingSession(
      ttlMs?: number,
    ): Promise<Result<PairingSession, VaultHubPairingError>> {
      const active = resolveActivationForMutation();
      if (!active.ok) {
        return active;
      }
      return activationStorage.run(
        { kind: "active", activation: active.value },
        async () => {
          const leaseRes = await verifyActiveHubLease();
          if (!leaseRes.ok) {
            return err({ kind: "hub-lease-lost" });
          }
          const created = await pairing.createSession({
            nowMs: nowMs(),
            ttlMs,
          });
          if (!created.ok) {
            if (extractHubLeaseFenceError(created.error) !== undefined) {
              return err({ kind: "hub-lease-lost" });
            }
            const notActive = extractHubNotActiveSqlError(created.error);
            if (notActive !== undefined) {
              return err(notActive);
            }
          }
          return created;
        },
      );
    },

    completePairing,
    revokePeer,

    listPeers(): Promise<Result<readonly DeviceRecord[], PeerRegistryError>> {
      return peers.listPeers();
    },

    handleRequest,
    registerActiveSession,
  };
}
