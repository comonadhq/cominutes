export const HUB_META_TABLE_SQL = `CREATE TABLE IF NOT EXISTS hub_meta (
    singleton INTEGER PRIMARY KEY CHECK(singleton = 1),
    hub_device_id TEXT NOT NULL CHECK(typeof(hub_device_id) = 'text' AND length(hub_device_id) = 36),
    last_epoch INTEGER NOT NULL CHECK(typeof(last_epoch) = 'integer' AND last_epoch >= 0 AND last_epoch <= 9007199254740991),
    active_controller_id TEXT,
    active_state TEXT NOT NULL DEFAULT 'ClientOnly' CHECK(active_state IN ('ClientOnly', 'HubStarting', 'HubActive', 'HubDraining')),
    active_epoch INTEGER,
    lease_heartbeat_ms INTEGER,
    lease_expires_at_ms INTEGER,
    owner_pid INTEGER,
    owner_host_id TEXT,
    CHECK(
      (active_state = 'ClientOnly'
        AND active_controller_id IS NULL
        AND active_epoch IS NULL
        AND lease_heartbeat_ms IS NULL
        AND lease_expires_at_ms IS NULL
        AND owner_pid IS NULL
        AND owner_host_id IS NULL)
      OR
      (active_state = 'HubStarting'
        AND typeof(active_controller_id) = 'text' AND length(active_controller_id) > 0
        AND active_epoch IS NULL
        AND typeof(lease_heartbeat_ms) = 'integer' AND lease_heartbeat_ms >= 0 AND lease_heartbeat_ms <= 9007199254740991
        AND typeof(lease_expires_at_ms) = 'integer' AND lease_expires_at_ms >= lease_heartbeat_ms AND lease_expires_at_ms <= 9007199254740991
        AND (
          (owner_pid IS NULL AND owner_host_id IS NULL)
          OR
          (typeof(owner_pid) = 'integer' AND owner_pid >= 1 AND owner_pid <= 9007199254740991 AND typeof(owner_host_id) = 'text' AND length(owner_host_id) > 0)
        ))
      OR
      (active_state IN ('HubActive', 'HubDraining')
        AND typeof(active_controller_id) = 'text' AND length(active_controller_id) > 0
        AND typeof(active_epoch) = 'integer' AND active_epoch >= 1 AND active_epoch <= 9007199254740991 AND active_epoch <= last_epoch
        AND typeof(lease_heartbeat_ms) = 'integer' AND lease_heartbeat_ms >= 0 AND lease_heartbeat_ms <= 9007199254740991
        AND typeof(lease_expires_at_ms) = 'integer' AND lease_expires_at_ms >= lease_heartbeat_ms AND lease_expires_at_ms <= 9007199254740991
        AND (
          (owner_pid IS NULL AND owner_host_id IS NULL)
          OR
          (typeof(owner_pid) = 'integer' AND owner_pid >= 1 AND owner_pid <= 9007199254740991 AND typeof(owner_host_id) = 'text' AND length(owner_host_id) > 0)
        ))
    )
  );`;

export const HUB_META_SCHEMA_STATEMENTS: readonly string[] = [
  "PRAGMA journal_mode = WAL;",
  "PRAGMA synchronous = FULL;",
  "PRAGMA foreign_keys = ON;",
  HUB_META_TABLE_SQL,
];

export const HUB_SCHEMA_STATEMENTS: readonly string[] = [
  "PRAGMA journal_mode = WAL;",
  "PRAGMA synchronous = FULL;",
  "PRAGMA foreign_keys = ON;",
  `CREATE TABLE IF NOT EXISTS devices (
    device_id TEXT PRIMARY KEY NOT NULL CHECK(length(device_id) = 36),
    label TEXT NOT NULL CHECK(length(label) > 0),
    public_key_hex TEXT NOT NULL UNIQUE CHECK(length(public_key_hex) = 64),
    status TEXT NOT NULL CHECK(status IN ('Paired', 'Revoked')),
    created_at_ms INTEGER NOT NULL CHECK(typeof(created_at_ms) = 'integer' AND created_at_ms >= 0 AND created_at_ms <= 9007199254740991),
    revoked_at_ms INTEGER,
    revoked_reason TEXT,
    CHECK(
      (status = 'Paired' AND revoked_at_ms IS NULL AND revoked_reason IS NULL)
      OR
      (status = 'Revoked' AND typeof(revoked_at_ms) = 'integer' AND revoked_at_ms >= 0 AND revoked_at_ms <= 9007199254740991 AND revoked_reason IS NOT NULL)
    )
  );`,
  HUB_META_TABLE_SQL,
  `CREATE TABLE IF NOT EXISTS hub_pairing_sessions (
    session_id TEXT PRIMARY KEY NOT NULL CHECK(typeof(session_id) = 'text' AND length(session_id) >= 16),
    hub_device_id TEXT NOT NULL CHECK(typeof(hub_device_id) = 'text' AND length(hub_device_id) = 36),
    hub_public_key_hex TEXT NOT NULL CHECK(typeof(hub_public_key_hex) = 'text' AND length(hub_public_key_hex) = 64),
    challenge_hex TEXT NOT NULL UNIQUE CHECK(typeof(challenge_hex) = 'text' AND length(challenge_hex) = 64),
    verification_code TEXT NOT NULL CHECK(typeof(verification_code) = 'text' AND length(verification_code) >= 6),
    created_at_ms INTEGER NOT NULL CHECK(typeof(created_at_ms) = 'integer' AND created_at_ms >= 0 AND created_at_ms <= 9007199254740991),
    expires_at_ms INTEGER NOT NULL CHECK(typeof(expires_at_ms) = 'integer' AND expires_at_ms >= created_at_ms AND expires_at_ms <= 9007199254740991),
    failed_attempts INTEGER NOT NULL DEFAULT 0 CHECK(typeof(failed_attempts) = 'integer' AND failed_attempts >= 0),
    status TEXT NOT NULL CHECK(status IN ('Pending', 'Consumed', 'Expired', 'Locked')),
    consumed_at_ms INTEGER,
    consumed_by_device_id TEXT,
    CHECK(
      (status = 'Pending' AND consumed_at_ms IS NULL AND consumed_by_device_id IS NULL)
      OR (status = 'Consumed' AND typeof(consumed_at_ms) = 'integer' AND consumed_at_ms >= 0 AND typeof(consumed_by_device_id) = 'text' AND length(consumed_by_device_id) = 36)
      OR (status = 'Expired' AND consumed_at_ms IS NULL AND consumed_by_device_id IS NULL)
      OR (status = 'Locked' AND consumed_at_ms IS NULL AND consumed_by_device_id IS NULL)
    )
  );`,
];
