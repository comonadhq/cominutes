#!/usr/bin/env bun
import { constants, existsSync, mkdirSync, readFileSync } from "node:fs";
import { link, open, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  createBlobStore,
  deriveDeviceId,
  err,
  ok,
  parseDeviceId,
  parseEd25519PublicKeyHex,
  type BlobFsAdapter,
  type Result,
  type SqlAdapter,
} from "@cominutes/core";
import {
  createBunBlobFsAdapter,
  createBunSqliteAdapter,
} from "@cominutes/runtime/bun";
import {
  createNodeEd25519CryptoAdapter,
  generateDeviceIdentity,
  type DeviceIdentity,
  type Ed25519CryptoAdapter,
} from "../auth/index";
import { parseListenerHandleId } from "../lifecycle/index";
import {
  DEFAULT_DRAIN_TIMEOUT_MS,
  createVaultHub,
  type HubDrainResult,
  type VaultHub,
  type VaultHubDrainError,
  type VaultHubStartError,
} from "../server/index";
import {
  parseHubRoute,
  type HubListenerFactory,
  type HubRoute,
} from "../transport/index";
import {
  createBunHttpListenerFactory,
  type BunHttpTlsConfig,
} from "./bun-http-listener";

export {
  createBunBlobFsAdapter,
  createBunSqliteAdapter,
} from "@cominutes/runtime/bun";
export {
  createBunHttpListenerFactory,
  type BunHttpListenerOptions,
  type BunHttpTlsConfig,
} from "./bun-http-listener";

export const HUBD_VERSION = "0.1.0" as const;
export const DEFAULT_HUBD_HOST = "127.0.0.1" as const;
export const DEFAULT_HUBD_PORT = 8742 as const;
export const MIN_DRAIN_TIMEOUT_MS = 1 as const;
export const MAX_DRAIN_TIMEOUT_MS = 300_000 as const;

export type HubdCliAction =
  | { readonly kind: "help" }
  | { readonly kind: "version" }
  | {
      readonly kind: "run";
      readonly vaultDir: string;
      readonly hostname: string;
      readonly port: number;
      readonly route: HubRoute;
      readonly drainTimeoutMs: number;
      readonly tlsCertPath: string | undefined;
      readonly tlsKeyPath: string | undefined;
    };

export type HubdArgsError = {
  readonly kind: "invalid-args";
  readonly message: string;
};

export type HubDaemonConfig = {
  readonly vaultDir: string;
  readonly hostname?: string | undefined;
  readonly port?: number | undefined;
  readonly route?: HubRoute | undefined;
  readonly drainTimeoutMs?: number | undefined;
  readonly tls?: BunHttpTlsConfig | undefined;
  readonly hubLabel?: string | undefined;
  readonly listeners?: readonly HubListenerFactory[] | undefined;
};

export type HubDaemonStartCleanup = () => Promise<
  Result<void, HubDaemonStopError>
>;

export type HubDaemonError =
  | { readonly kind: "invalid-config"; readonly message: string }
  | { readonly kind: "identity-error"; readonly message: string }
  | { readonly kind: "fs-error"; readonly message: string }
  | { readonly kind: "storage-error"; readonly message: string }
  | {
      readonly kind: "start-failed";
      readonly error: VaultHubStartError;
      readonly cleanup?: HubDaemonStartCleanup | undefined;
    };

export type HubDaemonStopError =
  | VaultHubDrainError
  | { readonly kind: "invalid-config"; readonly message: string };

export type RunningHubDaemon = {
  readonly hub: VaultHub;
  readonly identity: DeviceIdentity;
  readonly address: string;
  readonly port: number;
  readonly route: HubRoute;
  readonly baseUrl: string;
  readonly stop: (
    reason?: string,
    timeoutMs?: number,
  ) => Promise<Result<HubDrainResult, HubDaemonStopError>>;
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

export function validateDrainTimeoutMs(
  value: number,
): Result<
  number,
  { readonly kind: "invalid-config"; readonly message: string }
> {
  if (
    !Number.isSafeInteger(value) ||
    value < MIN_DRAIN_TIMEOUT_MS ||
    value > MAX_DRAIN_TIMEOUT_MS
  ) {
    return err({
      kind: "invalid-config",
      message: `drainTimeoutMs must be an integer between ${MIN_DRAIN_TIMEOUT_MS} and ${MAX_DRAIN_TIMEOUT_MS}`,
    });
  }
  return ok(value);
}

export function formatHubdHelp(): string {
  return [
    `cominutes-hubd ${HUBD_VERSION}`,
    "",
    "Usage: cominutes-hubd [options]",
    "",
    "Options:",
    "  --vault <dir>             Vault directory (default: ~/.cominutes/vault)",
    `  --host <hostname>         Listen address (default: ${DEFAULT_HUBD_HOST})`,
    `  --port <port>             Listen port, 0 for ephemeral (default: ${DEFAULT_HUBD_PORT})`,
    "  --route <route>           Bound route tag (default: loopback)",
    `  --drain-timeout-ms <ms>   Graceful drain timeout (default: ${DEFAULT_DRAIN_TIMEOUT_MS})`,
    "  --tls-cert <path>         Optional TLS certificate path",
    "  --tls-key <path>          Optional TLS key path",
    "  --version                 Print version",
    "  --help                    Print help",
  ].join("\n");
}

export function parseHubdArgs(
  argv: readonly string[],
): Result<HubdCliAction, HubdArgsError> {
  let vaultDir =
    process.env["COMINUTES_VAULT_DIR"] ??
    join(homedir(), ".cominutes", "vault");
  let hostname: string = DEFAULT_HUBD_HOST;
  let port: number = DEFAULT_HUBD_PORT;
  let route: HubRoute = "loopback";
  let drainTimeoutMs: number = DEFAULT_DRAIN_TIMEOUT_MS;
  let tlsCertPath: string | undefined;
  let tlsKeyPath: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === undefined) continue;
    if (token === "--help" || token === "-h") {
      return ok({ kind: "help" });
    }
    if (token === "--version" || token === "-v") {
      return ok({ kind: "version" });
    }

    const next = argv[i + 1];
    if (next === undefined || next.startsWith("--")) {
      return err({
        kind: "invalid-args",
        message: `Missing value for ${token}`,
      });
    }

    switch (token) {
      case "--vault":
        vaultDir = next;
        i += 1;
        break;
      case "--host":
        if (next.trim().length === 0) {
          return err({ kind: "invalid-args", message: "Host cannot be empty" });
        }
        hostname = next.trim();
        i += 1;
        break;
      case "--port": {
        if (!/^\d+$/.test(next)) {
          return err({
            kind: "invalid-args",
            message: `Invalid port: ${next}`,
          });
        }
        const parsedPort = Number(next);
        if (
          !Number.isSafeInteger(parsedPort) ||
          parsedPort < 0 ||
          parsedPort > 65_535
        ) {
          return err({
            kind: "invalid-args",
            message: `Port out of range: ${next}`,
          });
        }
        port = parsedPort;
        i += 1;
        break;
      }
      case "--route": {
        const parsedRoute = parseHubRoute(next);
        if (!parsedRoute.ok) {
          return err({
            kind: "invalid-args",
            message: `Invalid route: ${next}`,
          });
        }
        route = parsedRoute.value;
        i += 1;
        break;
      }
      case "--drain-timeout-ms": {
        if (!/^\d+$/.test(next)) {
          return err({
            kind: "invalid-args",
            message: `Invalid drain-timeout-ms: ${next}`,
          });
        }
        const validated = validateDrainTimeoutMs(Number(next));
        if (!validated.ok) {
          return err({
            kind: "invalid-args",
            message: `drain-timeout-ms must be between ${MIN_DRAIN_TIMEOUT_MS} and ${MAX_DRAIN_TIMEOUT_MS}: ${next}`,
          });
        }
        drainTimeoutMs = validated.value;
        i += 1;
        break;
      }
      case "--tls-cert":
        tlsCertPath = next;
        i += 1;
        break;
      case "--tls-key":
        tlsKeyPath = next;
        i += 1;
        break;
      default:
        return err({
          kind: "invalid-args",
          message: `Unknown option: ${token}`,
        });
    }
  }

  if ((tlsCertPath !== undefined) !== (tlsKeyPath !== undefined)) {
    return err({
      kind: "invalid-args",
      message: "--tls-cert and --tls-key must be supplied together",
    });
  }

  return ok({
    kind: "run",
    vaultDir,
    hostname,
    port,
    route,
    drainTimeoutMs,
    tlsCertPath,
    tlsKeyPath,
  });
}

async function loadHubIdentity(
  identityPath: string,
  crypto: Ed25519CryptoAdapter,
): Promise<Result<DeviceIdentity, HubDaemonError>> {
  try {
    const file = await open(
      identityPath,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      if ((await file.stat()).isFile() === false) {
        return err({
          kind: "storage-error",
          message: "hub-identity.json must be a regular file",
        });
      }
      const raw: unknown = JSON.parse(await file.readFile("utf8"));
      if (isPlainRecord(raw) === false) {
        return err({
          kind: "storage-error",
          message: "hub-identity.json must contain a JSON object",
        });
      }
      const idRes = parseDeviceId(raw["deviceId"]);
      const keyRes = parseEd25519PublicKeyHex(raw["publicKeyHex"]);
      const pkcs8Base64 = raw["privateKeyDerBase64"];
      if (
        idRes.ok === false ||
        keyRes.ok === false ||
        typeof pkcs8Base64 !== "string" ||
        pkcs8Base64.length === 0
      ) {
        return err({
          kind: "storage-error",
          message: "hub-identity.json fields are invalid",
        });
      }
      const derived = await deriveDeviceId(keyRes.value, crypto);
      if (derived.ok === false || derived.value !== idRes.value) {
        return err({
          kind: "storage-error",
          message: "hub-identity.json DeviceId does not match public key",
        });
      }
      const privateKeyDer = Buffer.from(pkcs8Base64, "base64");
      if (privateKeyDer.toString("base64") !== pkcs8Base64) {
        return err({
          kind: "storage-error",
          message: "hub-identity.json private key must use canonical base64",
        });
      }
      const probe = Buffer.from("cominutes-hubd identity check");
      const signature = crypto.signEd25519(probe, privateKeyDer);
      if (!crypto.verifyEd25519(probe, signature, keyRes.value)) {
        return err({
          kind: "storage-error",
          message: "hub-identity.json private key does not match public key",
        });
      }
      return ok({
        deviceId: idRes.value,
        publicKeyHex: keyRes.value,
        privateKeyDer: new Uint8Array(privateKeyDer),
      });
    } finally {
      await file.close();
    }
  } catch {
    return err({
      kind: "storage-error",
      message: "Failed to load hub-identity.json",
    });
  }
}

async function loadOrCreateHubIdentity(
  vaultDir: string,
  crypto: Ed25519CryptoAdapter,
): Promise<Result<DeviceIdentity, HubDaemonError>> {
  const identityPath = join(vaultDir, "hub-identity.json");
  if (existsSync(identityPath)) {
    return loadHubIdentity(identityPath, crypto);
  }

  const created = await generateDeviceIdentity(crypto);
  if (!created.ok) {
    return err({
      kind: "identity-error",
      message: `Failed to generate Ed25519 identity: ${created.error.kind}`,
    });
  }
  const identity = created.value;
  const serialized = JSON.stringify(
    {
      version: 1,
      deviceId: identity.deviceId,
      publicKeyHex: identity.publicKeyHex,
      privateKeyDerBase64: Buffer.from(identity.privateKeyDer).toString(
        "base64",
      ),
    },
    null,
    2,
  );
  const tmpPath = join(
    vaultDir,
    `.hub-identity.${globalThis.crypto.randomUUID()}.tmp`,
  );
  try {
    const file = await open(tmpPath, "wx", 0o600);
    try {
      try {
        await file.writeFile(serialized);
      } finally {
        await file.close();
      }
      try {
        await link(tmpPath, identityPath);
      } catch (cause) {
        if (
          cause instanceof Error &&
          "code" in cause &&
          cause.code === "EEXIST"
        ) {
          return loadHubIdentity(identityPath, crypto);
        }
        throw cause;
      }
    } finally {
      await unlink(tmpPath);
    }
  } catch (cause) {
    return err({
      kind: "fs-error",
      message: `Failed to persist hub-identity.json: ${errorMessage(cause)}`,
    });
  }
  return ok(identity);
}

function formatUrlHost(host: string): string {
  return host.includes(":") && host.startsWith("[") === false
    ? `[${host}]`
    : host;
}

export async function startHubDaemon(
  config: HubDaemonConfig,
): Promise<Result<RunningHubDaemon, HubDaemonError>> {
  const vaultDir = config.vaultDir.trim();
  if (vaultDir.length === 0) {
    return err({
      kind: "invalid-config",
      message: "vaultDir cannot be empty",
    });
  }
  const host = (config.hostname ?? DEFAULT_HUBD_HOST).trim();
  const hostname =
    host.startsWith("[") && host.endsWith("]") && host.includes(":")
      ? host.slice(1, -1)
      : host;
  if (hostname.length === 0) {
    return err({
      kind: "invalid-config",
      message: "hostname cannot be empty",
    });
  }
  const port = config.port ?? DEFAULT_HUBD_PORT;
  if (!Number.isSafeInteger(port) || port < 0 || port > 65_535) {
    return err({
      kind: "invalid-config",
      message: `Port out of range: ${port}`,
    });
  }
  const routeRes = parseHubRoute(config.route ?? "loopback");
  if (!routeRes.ok) {
    return err({
      kind: "invalid-config",
      message: `Invalid route: ${String(config.route)}`,
    });
  }
  const route = routeRes.value;
  const drainTimeoutRes = validateDrainTimeoutMs(
    config.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS,
  );
  if (!drainTimeoutRes.ok) {
    return drainTimeoutRes;
  }
  const drainTimeoutMs = drainTimeoutRes.value;
  if (config.listeners !== undefined && config.listeners.length === 0) {
    return err({
      kind: "invalid-config",
      message: "listeners cannot be empty",
    });
  }

  try {
    mkdirSync(vaultDir, { recursive: true });
  } catch (cause) {
    return err({
      kind: "fs-error",
      message: `Failed to create vault directory: ${errorMessage(cause)}`,
    });
  }

  const crypto = createNodeEd25519CryptoAdapter();
  const identityRes = await loadOrCreateHubIdentity(vaultDir, crypto);
  if (!identityRes.ok) {
    return identityRes;
  }
  const identity = identityRes.value;

  const listenerIdRes = parseListenerHandleId(`hubd-${route}`);
  if (!listenerIdRes.ok) {
    return err({
      kind: "identity-error",
      message: "Failed to build daemon listener id",
    });
  }

  let sql: SqlAdapter | undefined;
  let blobFs: BlobFsAdapter;
  try {
    sql = createBunSqliteAdapter(join(vaultDir, "vault.sqlite"));
    blobFs = createBunBlobFsAdapter(vaultDir);
  } catch (cause) {
    if (sql !== undefined) {
      sql.close();
    }
    return err({
      kind: "storage-error",
      message: `Failed to open vault storage: ${errorMessage(cause)}`,
    });
  }
  const openedSql = sql;
  let tempSeq = 0;
  const blobStore = createBlobStore({
    fs: blobFs,
    hash: crypto,
    nextTempName: () => `hubd-${process.pid}-${Date.now()}-${++tempSeq}`,
  });

  const listeners: readonly HubListenerFactory[] = config.listeners ?? [
    createBunHttpListenerFactory({
      id: listenerIdRes.value,
      route,
      hostname,
      port,
      tls: config.tls,
    }),
  ];

  const hub = createVaultHub({
    sql: openedSql,
    hubIdentity: identity,
    hubLabel: config.hubLabel ?? "cominutes-hubd",
    listeners,
    crypto,
    blobStore,
    defaultDrainTimeoutMs: drainTimeoutMs,
  });

  const started = await hub.start();
  if (!started.ok) {
    const needsCleanup =
      hub.getBoundListeners().length > 0 ||
      hub.getState().status !== "ClientOnly" ||
      started.error.kind === "partial-listeners-open" ||
      started.error.kind === "storage-error";
    if (!needsCleanup) {
      openedSql.close();
      return err({ kind: "start-failed", error: started.error });
    }

    let cleanedUp = false;
    const cleanup: HubDaemonStartCleanup = async () => {
      if (cleanedUp) {
        return ok(undefined);
      }
      if (
        hub.getBoundListeners().length === 0 &&
        hub.getState().status === "ClientOnly"
      ) {
        cleanedUp = true;
        openedSql.close();
        return ok(undefined);
      }
      const drainRes = await hub.drain(
        "startup-rollback-cleanup",
        drainTimeoutMs,
      );
      if (!drainRes.ok) {
        if (
          !cleanedUp &&
          hub.getBoundListeners().length === 0 &&
          hub.getState().status === "ClientOnly"
        ) {
          cleanedUp = true;
          openedSql.close();
          return ok(undefined);
        }
        return err(drainRes.error);
      }
      if (!cleanedUp) {
        cleanedUp = true;
        openedSql.close();
      }
      return ok(undefined);
    };

    return err({
      kind: "start-failed",
      error: started.error,
      cleanup,
    });
  }

  const bound = hub.getBoundListeners()[0];
  const boundAddress = bound?.address ?? hostname;
  const boundPort = bound?.port ?? port;
  const scheme = config.tls !== undefined ? "https" : "http";
  let stopped = false;

  return ok({
    hub,
    identity,
    address: boundAddress,
    port: boundPort,
    route,
    baseUrl: `${scheme}://${formatUrlHost(boundAddress)}:${boundPort}`,
    async stop(
      reason = "shutdown",
      timeoutMs = drainTimeoutMs,
    ): Promise<Result<HubDrainResult, HubDaemonStopError>> {
      const validatedTimeout = validateDrainTimeoutMs(timeoutMs);
      if (!validatedTimeout.ok) {
        return validatedTimeout;
      }
      if (stopped) {
        return err({
          kind: "invalid-transition",
          from: hub.getState().status,
          event: "begin-drain",
        });
      }
      const drainRes = await hub.drain(reason, validatedTimeout.value);
      if (
        !stopped &&
        (drainRes.ok ||
          (hub.getBoundListeners().length === 0 &&
            hub.getState().status === "ClientOnly"))
      ) {
        stopped = true;
        openedSql.close();
      }
      return drainRes;
    },
  });
}

export type HubDaemonSignal = "SIGINT" | "SIGTERM";

export type HubDaemonCliDeps = {
  readonly startDaemon?: typeof startHubDaemon | undefined;
  readonly writeStdout?: ((chunk: string) => void) | undefined;
  readonly writeStderr?: ((chunk: string) => void) | undefined;
  readonly onSignal?:
    ((signal: HubDaemonSignal, listener: () => void) => void) | undefined;
  readonly offSignal?:
    ((signal: HubDaemonSignal, listener: () => void) => void) | undefined;
  readonly readFile?: ((path: string) => string) | undefined;
};

export async function runHubDaemonCli(
  argv: readonly string[],
  deps: HubDaemonCliDeps = {},
): Promise<number> {
  const startDaemon = deps.startDaemon ?? startHubDaemon;
  const writeStdout =
    deps.writeStdout ??
    ((chunk: string) => {
      process.stdout.write(chunk);
    });
  const writeStderr =
    deps.writeStderr ??
    ((chunk: string) => {
      process.stderr.write(chunk);
    });
  const onSignal =
    deps.onSignal ??
    ((signal: HubDaemonSignal, listener: () => void) => {
      process.on(signal, listener);
    });
  const offSignal =
    deps.offSignal ??
    ((signal: HubDaemonSignal, listener: () => void) => {
      process.off(signal, listener);
    });
  const readTextFile =
    deps.readFile ?? ((path: string) => readFileSync(path, "utf8"));

  const parsed = parseHubdArgs(argv);
  if (!parsed.ok) {
    writeStderr(`${parsed.error.message}\n`);
    return 1;
  }
  if (parsed.value.kind === "help") {
    writeStdout(`${formatHubdHelp()}\n`);
    return 0;
  }
  if (parsed.value.kind === "version") {
    writeStdout(`cominutes-hubd ${HUBD_VERSION}\n`);
    return 0;
  }

  let tls: BunHttpTlsConfig | undefined;
  if (
    parsed.value.tlsCertPath !== undefined &&
    parsed.value.tlsKeyPath !== undefined
  ) {
    try {
      tls = {
        cert: readTextFile(parsed.value.tlsCertPath),
        key: readTextFile(parsed.value.tlsKeyPath),
      };
    } catch (cause) {
      writeStderr(
        `Failed to load TLS certificate/key: ${errorMessage(cause)}\n`,
      );
      return 1;
    }
  }

  let pendingSignal: HubDaemonSignal | undefined;
  let daemon: RunningHubDaemon | undefined;
  let shuttingDown = false;
  let handlersInstalled = false;
  let resolveExit: ((code: number) => void) | undefined;
  const exitPromise = new Promise<number>((resolve) => {
    resolveExit = resolve;
  });

  const removeSignalHandlers = (): void => {
    if (!handlersInstalled) return;
    handlersInstalled = false;
    offSignal("SIGINT", onSigInt);
    offSignal("SIGTERM", onSigTerm);
  };

  const beginShutdown = (
    activeDaemon: RunningHubDaemon,
    signal: HubDaemonSignal,
  ): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    removeSignalHandlers();
    void activeDaemon.stop(signal).then(
      (drainRes) => {
        const finalState = activeDaemon.hub.getState();
        writeStdout(
          `${JSON.stringify({
            event: "hub_stopped",
            status: finalState.status,
            reason: signal,
            ok: drainRes.ok,
          })}\n`,
        );
        resolveExit?.(drainRes.ok ? 0 : 1);
      },
      () => {
        const finalState = activeDaemon.hub.getState();
        writeStdout(
          `${JSON.stringify({
            event: "hub_stopped",
            status: finalState.status,
            reason: signal,
            ok: false,
          })}\n`,
        );
        resolveExit?.(1);
      },
    );
  };

  const onSignalReceived = (signal: HubDaemonSignal): void => {
    if (shuttingDown) return;
    if (daemon === undefined) {
      if (pendingSignal === undefined) {
        pendingSignal = signal;
      }
      return;
    }
    beginShutdown(daemon, signal);
  };

  const onSigInt = (): void => onSignalReceived("SIGINT");
  const onSigTerm = (): void => onSignalReceived("SIGTERM");
  onSignal("SIGINT", onSigInt);
  onSignal("SIGTERM", onSigTerm);
  handlersInstalled = true;

  let started: Result<RunningHubDaemon, HubDaemonError>;
  try {
    started = await startDaemon({
      vaultDir: parsed.value.vaultDir,
      hostname: parsed.value.hostname,
      port: parsed.value.port,
      route: parsed.value.route,
      drainTimeoutMs: parsed.value.drainTimeoutMs,
      tls,
    });
  } catch (cause) {
    removeSignalHandlers();
    writeStderr(`cominutes-hubd failed to start: ${errorMessage(cause)}\n`);
    return 1;
  }

  if (!started.ok) {
    try {
      if (
        started.error.kind === "start-failed" &&
        started.error.cleanup !== undefined
      ) {
        await started.error.cleanup();
      }
    } finally {
      removeSignalHandlers();
    }
    writeStderr(
      `cominutes-hubd failed to start: ${JSON.stringify(started.error)}\n`,
    );
    return 1;
  }

  daemon = started.value;
  if (pendingSignal !== undefined) {
    beginShutdown(daemon, pendingSignal);
    return exitPromise;
  }

  const activeState = daemon.hub.getState();
  try {
    writeStdout(
      `${JSON.stringify({
        event: "hub_started",
        status: activeState.status,
        hubDeviceId: daemon.identity.deviceId,
        epoch: activeState.status === "HubActive" ? activeState.epoch : 0,
        address: daemon.address,
        port: daemon.port,
        route: daemon.route,
      })}\n`,
    );
  } catch (cause) {
    if (!shuttingDown) {
      beginShutdown(daemon, "SIGTERM");
      await exitPromise;
    }
    throw cause;
  }

  return exitPromise;
}

async function main(): Promise<number> {
  return runHubDaemonCli(process.argv.slice(2));
}

if (import.meta.main) {
  const code = await main();
  process.exit(code);
}
