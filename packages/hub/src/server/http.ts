import {
  JobCommitPayloadSchema,
  WorkerJobArtifactSchema,
  WorkerRegistrationDataSchema,
  canonicalizeSyncOpForJson,
  isFailureReasonCode,
  parseBlobId,
  parseDeviceId,
  parseSyncOp,
  parseWorkerId,
  serializeStageJobInput,
  type BlobStore,
  type DeviceId,
  type DeviceRecord,
  type FailureReasonCode,
  type JobCommitPayload,
  type JobLease,
  type PairedDevice,
  type QueueCoordinator,
  type QueueCoordinatorError,
  type Result,
  type SqlError,
  type SyncOp,
  type VaultRepository,
  type WorkerId,
  type WorkerJobArtifact,
  type WorkerRegistration,
} from "@cominutes/core";
import { Schema } from "effect";
import {
  authenticateRequest,
  type AuthError,
  type Ed25519CryptoAdapter,
  type PeerRegistry,
  type PeerRegistryError,
  type ReplayNonceCache,
  type RevokePeerResult,
} from "../auth/index";
import type { HubLifecycleState } from "../lifecycle/index";
import type { PairingError } from "../pairing/index";
import {
  HUB_ROUTE_HEADER,
  parseHubHttpMethod,
  parseHubRoute,
  type HubHttpRequest,
  type HubHttpResponse,
  type HubRequestHandler,
  type HubRoute,
} from "../transport/index";

export type HubLeaseFenceError =
  | { readonly kind: "hub-lease-lost" }
  | { readonly kind: "hub-lease-unverified"; readonly message: string };

type HubNotActiveStatus = Exclude<HubLifecycleState["status"], "HubActive">;

export type HubNotActiveFenceError = {
  readonly kind: "not-active-hub";
  readonly status: HubNotActiveStatus;
};

const hubLeaseFenceErrors = new WeakMap<object, HubLeaseFenceError>();
const hubNotActiveSqlErrors = new WeakMap<object, HubNotActiveFenceError>();

export function tagHubLeaseFenceSqlError(
  fenceError: HubLeaseFenceError,
): SqlError {
  const sqlError: SqlError = Object.freeze({
    kind: "sql-error",
    message:
      fenceError.kind === "hub-lease-lost"
        ? "Hub lease lost; controller fenced"
        : `Unable to verify hub lease: ${fenceError.message}`,
  });
  hubLeaseFenceErrors.set(sqlError, fenceError);
  return sqlError;
}

export function extractHubLeaseFenceError(
  error: unknown,
): HubLeaseFenceError | undefined {
  if (typeof error !== "object" || error === null) {
    return undefined;
  }
  return hubLeaseFenceErrors.get(error);
}

export function tagHubNotActiveSqlError(status: HubNotActiveStatus): SqlError {
  const sqlError: SqlError = Object.freeze({
    kind: "sql-error",
    message: `Hub is currently ${status}; write rejected`,
  });
  hubNotActiveSqlErrors.set(sqlError, { kind: "not-active-hub", status });
  return sqlError;
}

export function extractHubNotActiveSqlError(
  error: unknown,
): HubNotActiveFenceError | undefined {
  if (typeof error !== "object" || error === null) {
    return undefined;
  }
  return hubNotActiveSqlErrors.get(error);
}

export type VaultHubServerDeps = {
  readonly getState: () => HubLifecycleState;
  readonly nowMs: () => number;
  readonly crypto: Ed25519CryptoAdapter;
  readonly peers: PeerRegistry;
  readonly replayCache: ReplayNonceCache;
  readonly repo: VaultRepository;
  readonly queue: QueueCoordinator;
  readonly blobStore?: BlobStore | undefined;
  readonly maxClockSkewMs?: number | undefined;
  readonly ownerDeviceIds: ReadonlySet<DeviceId>;
  readonly verifyHubLease?:
    (() => Promise<Result<void, HubLeaseFenceError>>) | undefined;
  readonly completePairing: (request: unknown) => Promise<
    Result<
      PairedDevice,
      | PairingError
      | {
          readonly kind: "not-active-hub";
          readonly status: HubLifecycleState["status"];
        }
      | { readonly kind: "hub-lease-lost" }
    >
  >;
  readonly revokePeer: (
    deviceId: DeviceId,
    reason: string,
  ) => Promise<
    Result<
      RevokePeerResult,
      | PeerRegistryError
      | {
          readonly kind: "not-active-hub";
          readonly status: HubLifecycleState["status"];
        }
      | {
          readonly kind: "cannot-revoke-active-hub";
          readonly deviceId: DeviceId;
        }
      | { readonly kind: "hub-lease-lost" }
    >
  >;
  readonly registerActiveSession: (
    deviceId: DeviceId,
    controller: AbortController,
  ) => () => void;
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function jsonResponse(status: number, body: unknown): HubHttpResponse {
  return {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify(body),
  };
}

function errorResponse(
  status: number,
  code: string,
  message: string,
): HubHttpResponse {
  return jsonResponse(status, { error: { code, message } });
}

function readHeaderCaseInsensitive(
  headers: Readonly<Record<string, string>>,
  name: string,
): string | undefined {
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) {
      return value;
    }
  }
  return undefined;
}

function decodeJsonBody(
  body: Uint8Array,
): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  if (body.byteLength === 0) {
    return { ok: true, value: {} };
  }
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(body);
    const parsed: unknown = JSON.parse(text);
    return { ok: true, value: parsed };
  } catch {
    return { ok: false };
  }
}

function mapAuthError(error: AuthError): HubHttpResponse {
  switch (error.kind) {
    case "peer-revoked":
      return errorResponse(403, "peer-revoked", "Device peer has been revoked");
    case "unknown-peer":
      return errorResponse(401, "unknown-peer", "Unknown device identity");
    case "invalid-signature":
      return errorResponse(
        401,
        "invalid-signature",
        "Ed25519 signature invalid",
      );
    case "replay-detected":
      return errorResponse(401, "replay-detected", "Request nonce replayed");
    case "clock-skew-exceeded":
      return errorResponse(
        401,
        "clock-skew-exceeded",
        "Request timestamp outside permitted clock skew",
      );
    case "body-digest-mismatch":
      return errorResponse(
        401,
        "body-digest-mismatch",
        "Signed body digest does not match request body",
      );
    case "missing-auth-header":
      return errorResponse(
        401,
        "missing-auth-header",
        `Missing auth header ${error.header}`,
      );
    case "invalid-auth-header":
      return errorResponse(401, "invalid-auth-header", error.message);
    case "invalid-method":
      return errorResponse(405, "invalid-method", "Unsupported HTTP method");
    case "invalid-path":
      return errorResponse(400, "invalid-path", "Malformed request path");
    case "invalid-route":
      return errorResponse(400, "invalid-route", "Unsupported hub route");
    case "replay-cache-full":
      return errorResponse(
        503,
        "replay-cache-full",
        "Replay guard capacity reached",
      );
    case "peer-registry-error":
      return errorResponse(500, "peer-registry-error", "Peer lookup failed");
    default: {
      const exhaustive: never = error;
      return exhaustive;
    }
  }
}

function mapHubLeaseFenceError(
  fenceError: HubLeaseFenceError,
): HubHttpResponse {
  switch (fenceError.kind) {
    case "hub-lease-lost":
      return errorResponse(
        503,
        "hub-lease-lost",
        "Hub lease lost; controller fenced",
      );
    case "hub-lease-unverified":
      return errorResponse(
        503,
        "hub-lease-lost",
        `Unable to verify hub lease: ${fenceError.message}`,
      );
    default: {
      const exhaustive: never = fenceError;
      return exhaustive;
    }
  }
}

function mapHubNotActiveError(
  notActive: HubNotActiveFenceError,
): HubHttpResponse {
  return errorResponse(
    503,
    "hub-not-active",
    `Hub is currently ${notActive.status}`,
  );
}

function mapFencedSqlError(error: unknown): HubHttpResponse | undefined {
  const fenceErr = extractHubLeaseFenceError(error);
  if (fenceErr !== undefined) {
    return mapHubLeaseFenceError(fenceErr);
  }
  const notActiveErr = extractHubNotActiveSqlError(error);
  if (notActiveErr !== undefined) {
    return mapHubNotActiveError(notActiveErr);
  }
  return undefined;
}

function mapPairingError(
  error:
    | PairingError
    | {
        readonly kind: "not-active-hub";
        readonly status: HubLifecycleState["status"];
      }
    | { readonly kind: "hub-lease-lost" },
): HubHttpResponse {
  const fencedResponse = mapFencedSqlError(error);
  if (fencedResponse !== undefined) {
    return fencedResponse;
  }
  switch (error.kind) {
    case "hub-lease-lost":
      return errorResponse(
        503,
        "hub-lease-lost",
        "Hub lease lost; controller fenced",
      );
    case "not-active-hub":
      return errorResponse(
        503,
        "hub-not-active",
        `Hub is currently ${error.status}`,
      );
    case "invalid-pairing-request":
    case "invalid-ttl":
    case "invalid-timestamp":
    case "device-id-mismatch":
    case "challenge-mismatch":
      return errorResponse(400, error.kind, "Invalid pairing request");
    case "unknown-session":
      return errorResponse(404, error.kind, "Unknown pairing session");
    case "session-expired":
      return errorResponse(410, error.kind, "Pairing session expired");
    case "session-replayed":
    case "session-locked":
    case "peer-conflict":
      return errorResponse(409, error.kind, "Pairing session unavailable");
    case "invalid-verification-code":
    case "invalid-signature":
      return errorResponse(401, error.kind, "Pairing verification failed");
    case "peer-revoked":
      return errorResponse(403, error.kind, "Revoked device cannot re-pair");
    case "sql-error":
    case "corrupt-session-row":
      return errorResponse(500, error.kind, "Pairing persistence failure");
    default: {
      const exhaustive: never = error;
      return exhaustive;
    }
  }
}

function mapQueueError(error: QueueCoordinatorError): HubHttpResponse {
  const fencedResponse = mapFencedSqlError(error);
  if (fencedResponse !== undefined) {
    return fencedResponse;
  }
  switch (error.kind) {
    case "job-not-found":
      return errorResponse(404, error.kind, `Job ${error.jobId} not found`);
    case "stale-token":
      return errorResponse(
        409,
        error.kind,
        `Stale lease token: ${error.reason}`,
      );
    case "revision-mismatch":
    case "stale-policy":
    case "duplicate-job-id":
      return errorResponse(409, error.kind, `Queue conflict: ${error.kind}`);
    case "policy-violation":
      return errorResponse(403, error.kind, error.reason);
    case "invalid-worker-id":
    case "invalid-job-input":
    case "invalid-timestamp":
      return errorResponse(400, error.kind, "Invalid worker queue payload");
    case "sql-error":
    case "corrupt-queue-row":
      return errorResponse(500, error.kind, "Queue storage error");
    default: {
      const exhaustive: never = error;
      return exhaustive;
    }
  }
}

function parsePositiveSafeInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1
    ? value
    : undefined;
}

function parseWorkerRegistrationBody(
  raw: unknown,
):
  | { readonly ok: true; readonly worker: WorkerRegistration }
  | { readonly ok: false; readonly message: string } {
  if (!isPlainRecord(raw)) {
    return { ok: false, message: "Body must be a JSON object" };
  }
  const rawWorker = raw["worker"];
  if (!isPlainRecord(rawWorker)) {
    return { ok: false, message: "Missing worker object" };
  }
  const workerIdRes = parseWorkerId(rawWorker["workerId"]);
  if (!workerIdRes.ok) {
    return { ok: false, message: "Invalid workerId" };
  }
  try {
    const data = Schema.decodeUnknownSync(WorkerRegistrationDataSchema)(
      rawWorker,
    );
    return {
      ok: true,
      worker: {
        ...data,
        workerId: workerIdRes.value,
      },
    };
  } catch {
    return { ok: false, message: "Invalid worker registration schema" };
  }
}

type LeaseTokenPayload = {
  readonly jobId: string;
  readonly workerId: WorkerId;
  readonly epoch: number;
  readonly fencingToken: number;
};

function parseLeaseTokenBody(raw: unknown):
  | {
      readonly ok: true;
      readonly value: LeaseTokenPayload;
      readonly raw: Record<string, unknown>;
    }
  | { readonly ok: false; readonly message: string } {
  if (!isPlainRecord(raw)) {
    return { ok: false, message: "Body must be a JSON object" };
  }
  const jobId = raw["jobId"];
  if (typeof jobId !== "string" || jobId.trim().length === 0) {
    return { ok: false, message: "Invalid jobId" };
  }
  const workerIdRes = parseWorkerId(raw["workerId"]);
  if (!workerIdRes.ok) {
    return { ok: false, message: "Invalid workerId" };
  }
  const epoch = parsePositiveSafeInt(raw["epoch"]);
  const fencingToken = parsePositiveSafeInt(raw["fencingToken"]);
  if (epoch === undefined || fencingToken === undefined) {
    return { ok: false, message: "Invalid epoch or fencingToken" };
  }
  return {
    ok: true,
    value: {
      jobId,
      workerId: workerIdRes.value,
      epoch,
      fencingToken,
    },
    raw,
  };
}

function parseCommitPayload(raw: unknown): JobCommitPayload | undefined {
  try {
    return Schema.decodeUnknownSync(JobCommitPayloadSchema)(raw);
  } catch {
    return undefined;
  }
}

function parseArtifactPayload(raw: unknown): WorkerJobArtifact | undefined {
  try {
    return Schema.decodeUnknownSync(WorkerJobArtifactSchema)(raw);
  } catch {
    return undefined;
  }
}

function serializePeerRecord(peer: DeviceRecord): Record<string, unknown> {
  switch (peer.status) {
    case "Paired":
      return {
        status: peer.status,
        deviceId: peer.deviceId,
        label: peer.label,
        publicKeyHex: peer.publicKeyHex,
        createdAtMs: peer.createdAtMs,
      };
    case "Revoked":
      return {
        status: peer.status,
        deviceId: peer.deviceId,
        label: peer.label,
        publicKeyHex: peer.publicKeyHex,
        createdAtMs: peer.createdAtMs,
        revokedAtMs: peer.revokedAtMs,
        revokedReason: peer.revokedReason,
      };
    default: {
      const exhaustive: never = peer;
      return exhaustive;
    }
  }
}

function serializeLease(
  lease: JobLease | undefined,
): Record<string, unknown> | null {
  if (lease === undefined) return null;
  return {
    job: lease.job,
    workerId: lease.workerId,
    boundProviderId: lease.boundProviderId,
    effectiveLocality: lease.effectiveLocality,
    fencingToken: lease.fencingToken,
    epoch: lease.epoch,
    leasedAtMs: lease.leasedAtMs,
    expiresAtMs: lease.expiresAtMs,
  };
}

async function verifyLeaseOwnedByDevice(
  queue: QueueCoordinator,
  jobId: string,
  deviceId: DeviceId,
): Promise<HubHttpResponse | undefined> {
  const stateRes = await queue.getState();
  if (!stateRes.ok) {
    return mapQueueError(stateRes.error);
  }
  const job = Object.hasOwn(stateRes.value.jobs, jobId)
    ? stateRes.value.jobs[jobId]
    : undefined;
  if (
    job !== undefined &&
    job.state.status === "Leased" &&
    job.state.deviceId !== deviceId
  ) {
    return errorResponse(
      403,
      "lease-device-mismatch",
      "Lease belongs to a different device",
    );
  }
  return undefined;
}

function splitPath(fullPath: string): { readonly pathname: string } {
  const qIndex = fullPath.indexOf("?");
  const pathname = qIndex === -1 ? fullPath : fullPath.slice(0, qIndex);
  return { pathname };
}

export function createVaultHubServer(
  deps: VaultHubServerDeps,
): HubRequestHandler {
  async function assertHubLease(): Promise<HubHttpResponse | undefined> {
    if (deps.verifyHubLease === undefined) {
      return undefined;
    }
    const leaseRes = await deps.verifyHubLease();
    if (!leaseRes.ok) {
      return mapHubLeaseFenceError(leaseRes.error);
    }
    return undefined;
  }

  async function mapWorkerQueueError(
    error: QueueCoordinatorError,
  ): Promise<HubHttpResponse> {
    const fencedResponse = mapFencedSqlError(error);
    if (fencedResponse !== undefined) {
      return fencedResponse;
    }
    if (error.kind === "stale-token") {
      const leaseErr = await assertHubLease();
      if (leaseErr !== undefined) {
        return leaseErr;
      }
    }
    return mapQueueError(error);
  }

  return async (request: HubHttpRequest): Promise<HubHttpResponse> => {
    const state = deps.getState();
    if (state.status !== "HubActive") {
      return errorResponse(
        503,
        "hub-not-active",
        `Hub is currently ${state.status}`,
      );
    }

    const method = parseHubHttpMethod(request.method);
    if (method === undefined) {
      return errorResponse(405, "invalid-method", "Unsupported HTTP method");
    }

    const routeHeader = readHeaderCaseInsensitive(
      request.headers,
      HUB_ROUTE_HEADER,
    );
    let effectiveRoute: HubRoute = request.route;
    if (routeHeader !== undefined) {
      const parsedRoute = parseHubRoute(routeHeader.trim());
      if (!parsedRoute.ok) {
        return errorResponse(400, "invalid-route", "Invalid hub route header");
      }
      effectiveRoute = parsedRoute.value;
    }

    const { pathname } = splitPath(request.path);

    if (method === "POST" && pathname === "/v1/pair/complete") {
      const decoded = decodeJsonBody(request.body);
      if (!decoded.ok) {
        return errorResponse(400, "invalid-json", "Malformed JSON body");
      }
      const leaseErr = await assertHubLease();
      if (leaseErr !== undefined) return leaseErr;
      const paired = await deps.completePairing(decoded.value);
      if (!paired.ok) {
        return mapPairingError(paired.error);
      }
      return jsonResponse(200, {
        paired: serializePeerRecord(paired.value),
        hubDeviceId: state.hubDeviceId,
        epoch: state.epoch,
      });
    }

    const authRes = await authenticateRequest({
      headers: request.headers,
      method,
      path: request.path,
      body: request.body,
      route: effectiveRoute,
      nowMs: deps.nowMs(),
      maxClockSkewMs: deps.maxClockSkewMs,
      peers: deps.peers,
      replayCache: deps.replayCache,
      crypto: deps.crypto,
    });
    if (!authRes.ok) {
      return mapAuthError(authRes.error);
    }

    const authenticated = authRes.value;
    const sessionController = new AbortController();
    const unregister = deps.registerActiveSession(
      authenticated.peer.deviceId,
      sessionController,
    );

    const checkNotRevokedInFlight = (): HubHttpResponse | undefined => {
      if (!sessionController.signal.aborted) {
        return undefined;
      }
      if (sessionController.signal.reason === "peer-revoked") {
        return errorResponse(
          403,
          "peer-revoked",
          "Device peer revoked during request",
        );
      }
      if (sessionController.signal.reason === "hub-lease-lost") {
        return errorResponse(
          503,
          "hub-lease-lost",
          "Hub lease lost during request",
        );
      }
      return errorResponse(503, "hub-not-active", "Hub is draining");
    };

    try {
      if (method === "GET" && pathname === "/v1/health") {
        const current = deps.getState();
        return jsonResponse(200, {
          status: current.status,
          hubDeviceId: state.hubDeviceId,
          epoch: state.epoch,
          route: authenticated.route,
        });
      }

      if (method === "GET" && pathname === "/v1/peers") {
        if (!deps.ownerDeviceIds.has(authenticated.peer.deviceId)) {
          return errorResponse(
            403,
            "owner-only",
            "Peer listing requires vault owner device",
          );
        }
        const listRes = await deps.peers.listPeers();
        if (!listRes.ok) {
          return errorResponse(500, listRes.error.kind, "Failed to list peers");
        }
        return jsonResponse(200, {
          hubDeviceId: state.hubDeviceId,
          epoch: state.epoch,
          peers: listRes.value.map(serializePeerRecord),
        });
      }

      if (
        method === "POST" &&
        pathname.startsWith("/v1/peers/") &&
        pathname.endsWith("/revoke")
      ) {
        if (!deps.ownerDeviceIds.has(authenticated.peer.deviceId)) {
          return errorResponse(
            403,
            "owner-only",
            "Peer revocation requires vault owner device",
          );
        }
        const rawTarget = pathname.slice(
          "/v1/peers/".length,
          pathname.length - "/revoke".length,
        );
        const targetRes = parseDeviceId(rawTarget);
        if (!targetRes.ok) {
          return errorResponse(
            400,
            "invalid-device-id",
            "Invalid target DeviceId",
          );
        }
        const decoded = decodeJsonBody(request.body);
        if (!decoded.ok || !isPlainRecord(decoded.value)) {
          return errorResponse(400, "invalid-json", "Malformed JSON body");
        }
        const rawReason = decoded.value["reason"];
        const reason =
          typeof rawReason === "string" && rawReason.trim().length > 0
            ? rawReason.trim()
            : "revoked";
        const abortedBeforeRevoke = checkNotRevokedInFlight();
        if (abortedBeforeRevoke !== undefined) return abortedBeforeRevoke;
        const leaseErr = await assertHubLease();
        if (leaseErr !== undefined) return leaseErr;
        const revoked = await deps.revokePeer(targetRes.value, reason);
        if (!revoked.ok) {
          const fencedResponse = mapFencedSqlError(revoked.error);
          if (fencedResponse !== undefined) return fencedResponse;
          switch (revoked.error.kind) {
            case "hub-lease-lost":
              return errorResponse(
                503,
                "hub-lease-lost",
                "Hub lease lost; controller fenced",
              );
            case "not-active-hub":
              return errorResponse(
                503,
                "hub-not-active",
                `Hub is currently ${revoked.error.status}`,
              );
            case "peer-not-found":
              return errorResponse(
                404,
                "peer-not-found",
                "Target peer not found",
              );
            case "cannot-revoke-active-hub":
              return errorResponse(
                409,
                "cannot-revoke-active-hub",
                "Cannot revoke the active hub device",
              );
            default:
              return errorResponse(
                500,
                revoked.error.kind,
                "Failed to revoke peer",
              );
          }
        }
        return jsonResponse(200, {
          peer: serializePeerRecord(revoked.value.peer),
          releasedLeases: revoked.value.releasedLeases,
        });
      }

      if (pathname === "/v1/sync/ops") {
        if (method === "GET") {
          const opsRes = await deps.repo.listSyncOps();
          if (!opsRes.ok) {
            return errorResponse(
              500,
              opsRes.error.kind,
              "Failed to read sync ops",
            );
          }
          const aborted = checkNotRevokedInFlight();
          if (aborted !== undefined) return aborted;
          return jsonResponse(200, {
            hubDeviceId: state.hubDeviceId,
            epoch: state.epoch,
            ops: opsRes.value.map(canonicalizeSyncOpForJson),
          });
        }
        if (method === "POST") {
          const decoded = decodeJsonBody(request.body);
          if (!decoded.ok || !isPlainRecord(decoded.value)) {
            return errorResponse(400, "invalid-json", "Malformed JSON body");
          }
          const rawOps = decoded.value["ops"];
          if (!Array.isArray(rawOps)) {
            return errorResponse(
              400,
              "invalid-sync-op",
              "ops must be an array",
            );
          }
          const parsedOps: SyncOp[] = [];
          for (const rawOp of rawOps) {
            const parsed = parseSyncOp(rawOp);
            if (!parsed.ok) {
              return errorResponse(
                400,
                "invalid-sync-op",
                `Invalid sync op: ${parsed.error.kind}`,
              );
            }
            parsedOps.push(parsed.value);
          }
          const abortedBeforeWrite = checkNotRevokedInFlight();
          if (abortedBeforeWrite !== undefined) return abortedBeforeWrite;
          const leaseErr = await assertHubLease();
          if (leaseErr !== undefined) return leaseErr;

          const appended = await deps.repo.appendSyncOps(parsedOps);
          if (!appended.ok) {
            const fencedResponse = mapFencedSqlError(appended.error);
            if (fencedResponse !== undefined) return fencedResponse;
            const status =
              appended.error.kind === "sync-op-conflict" ? 409 : 500;
            return errorResponse(
              status,
              appended.error.kind,
              "Failed to append sync ops",
            );
          }
          const allOps = await deps.repo.listSyncOps();
          if (!allOps.ok) {
            return errorResponse(
              500,
              allOps.error.kind,
              "Failed to list sync ops",
            );
          }
          return jsonResponse(200, {
            hubDeviceId: state.hubDeviceId,
            epoch: state.epoch,
            insertedCount: appended.value.insertedCount,
            ops: allOps.value.map(canonicalizeSyncOpForJson),
          });
        }
        return errorResponse(405, "method-not-allowed", "Method not allowed");
      }

      if (pathname.startsWith("/v1/blobs/")) {
        const rawBlobId = pathname.slice("/v1/blobs/".length);
        const blobIdRes = parseBlobId(rawBlobId);
        if (!blobIdRes.ok) {
          return errorResponse(400, "invalid-blob-id", "Invalid BlobId");
        }
        if (deps.blobStore === undefined) {
          return errorResponse(
            503,
            "blob-store-unavailable",
            "Blob store is not configured",
          );
        }
        if (method === "PUT") {
          const abortedBeforePut = checkNotRevokedInFlight();
          if (abortedBeforePut !== undefined) return abortedBeforePut;
          const leaseBeforePut = await assertHubLease();
          if (leaseBeforePut !== undefined) return leaseBeforePut;
          const putRes = await deps.blobStore.putBlob({
            chunks: [request.body],
            expectedBlobId: blobIdRes.value,
          });
          if (!putRes.ok) {
            if (putRes.error.kind === "quarantined") {
              const leaseBeforeQuarantine = await assertHubLease();
              if (leaseBeforeQuarantine !== undefined) {
                return leaseBeforeQuarantine;
              }
              const quarantineRes = await deps.repo.recordBlobQuarantineEvent(
                putRes.error.state,
                request.body.byteLength,
                deps.nowMs(),
              );
              if (!quarantineRes.ok) {
                const fencedResponse = mapFencedSqlError(quarantineRes.error);
                if (fencedResponse !== undefined) {
                  return fencedResponse;
                }
              }
              return errorResponse(
                422,
                "blob-quarantined",
                "Blob SHA-256 digest mismatch",
              );
            }
            if (putRes.error.kind === "empty-payload") {
              return errorResponse(
                400,
                "empty-payload",
                "Blob payload is empty",
              );
            }
            return errorResponse(500, putRes.error.kind, "Blob write failed");
          }
          const abortedBeforeRecord = checkNotRevokedInFlight();
          if (abortedBeforeRecord !== undefined) return abortedBeforeRecord;
          const leaseBeforeRecord = await assertHubLease();
          if (leaseBeforeRecord !== undefined) return leaseBeforeRecord;
          const recRes = await deps.repo.recordBlob(putRes.value, deps.nowMs());
          if (!recRes.ok) {
            const fencedResponse = mapFencedSqlError(recRes.error);
            if (fencedResponse !== undefined) return fencedResponse;
            return errorResponse(
              500,
              recRes.error.kind,
              "Failed to record verified blob",
            );
          }
          return jsonResponse(200, {
            blobId: putRes.value.blobId,
            byteLength: putRes.value.byteLength,
            status: putRes.value.status,
          });
        }
        if (method === "GET") {
          const readRes = await deps.blobStore.getVerifiedBlob(blobIdRes.value);
          if (!readRes.ok) {
            if (
              readRes.error.kind === "io" &&
              readRes.error.error.kind === "not-found"
            ) {
              return errorResponse(404, "blob-not-found", "Blob not found");
            }
            if (readRes.error.kind === "quarantined") {
              return errorResponse(
                422,
                "blob-quarantined",
                "Blob failed integrity verification",
              );
            }
            return errorResponse(500, readRes.error.kind, "Blob read failed");
          }
          const aborted = checkNotRevokedInFlight();
          if (aborted !== undefined) return aborted;
          return {
            status: 200,
            headers: {
              "content-type": "application/octet-stream",
              "x-cominutes-blob-id": blobIdRes.value,
            },
            body: readRes.value,
          };
        }
        return errorResponse(405, "method-not-allowed", "Method not allowed");
      }

      if (method === "POST" && pathname === "/v1/worker/lease") {
        const decoded = decodeJsonBody(request.body);
        if (!decoded.ok) {
          return errorResponse(400, "invalid-json", "Malformed JSON body");
        }
        const parsedWorker = parseWorkerRegistrationBody(decoded.value);
        if (!parsedWorker.ok) {
          return errorResponse(400, "invalid-worker", parsedWorker.message);
        }
        if (parsedWorker.worker.deviceId !== authenticated.peer.deviceId) {
          return errorResponse(
            403,
            "device-id-mismatch",
            "Worker registration deviceId must match authenticated peer DeviceId",
          );
        }
        const abortedBeforeLease = checkNotRevokedInFlight();
        if (abortedBeforeLease !== undefined) return abortedBeforeLease;
        const leaseErr = await assertHubLease();
        if (leaseErr !== undefined) return leaseErr;

        const leased = await deps.queue.leaseNext(
          parsedWorker.worker,
          deps.nowMs(),
        );
        if (!leased.ok) {
          return mapWorkerQueueError(leased.error);
        }
        const abortedAfterLease = checkNotRevokedInFlight();
        if (abortedAfterLease !== undefined) {
          if (
            leased.value !== undefined &&
            sessionController.signal.reason === "peer-revoked"
          ) {
            await deps.revokePeer(authenticated.peer.deviceId, "revoked");
          }
          return abortedAfterLease;
        }
        return jsonResponse(200, {
          hubDeviceId: state.hubDeviceId,
          epoch: state.epoch,
          lease: serializeLease(leased.value),
        });
      }

      if (method === "POST" && pathname === "/v1/worker/heartbeat") {
        const decoded = decodeJsonBody(request.body);
        if (!decoded.ok) {
          return errorResponse(400, "invalid-json", "Malformed JSON body");
        }
        const parsed = parseLeaseTokenBody(decoded.value);
        if (!parsed.ok) {
          return errorResponse(400, "invalid-worker-request", parsed.message);
        }
        const ownerErr = await verifyLeaseOwnedByDevice(
          deps.queue,
          parsed.value.jobId,
          authenticated.peer.deviceId,
        );
        if (ownerErr !== undefined) return ownerErr;
        const abortedBeforeHb = checkNotRevokedInFlight();
        if (abortedBeforeHb !== undefined) return abortedBeforeHb;
        const leaseErr = await assertHubLease();
        if (leaseErr !== undefined) return leaseErr;

        const hb = await deps.queue.heartbeat(
          parsed.value.jobId,
          parsed.value.workerId,
          parsed.value.epoch,
          parsed.value.fencingToken,
          deps.nowMs(),
        );
        if (!hb.ok) {
          return mapWorkerQueueError(hb.error);
        }
        return jsonResponse(200, {
          ok: true,
          jobId: parsed.value.jobId,
          epoch: parsed.value.epoch,
          fencingToken: parsed.value.fencingToken,
        });
      }

      if (method === "POST" && pathname === "/v1/worker/input") {
        const decoded = decodeJsonBody(request.body);
        if (!decoded.ok) {
          return errorResponse(400, "invalid-json", "Malformed JSON body");
        }
        const parsed = parseLeaseTokenBody(decoded.value);
        if (!parsed.ok) {
          return errorResponse(400, "invalid-worker-request", parsed.message);
        }
        const ownerErr = await verifyLeaseOwnedByDevice(
          deps.queue,
          parsed.value.jobId,
          authenticated.peer.deviceId,
        );
        if (ownerErr !== undefined) return ownerErr;
        const abortedBeforeInput = checkNotRevokedInFlight();
        if (abortedBeforeInput !== undefined) return abortedBeforeInput;
        const leaseErr = await assertHubLease();
        if (leaseErr !== undefined) return leaseErr;

        const inputRes = await deps.queue.getAuthorizedJobInput(
          parsed.value.jobId,
          parsed.value.workerId,
          parsed.value.epoch,
          parsed.value.fencingToken,
          deps.nowMs(),
        );
        if (!inputRes.ok) {
          return mapWorkerQueueError(inputRes.error);
        }
        const aborted = checkNotRevokedInFlight();
        if (aborted !== undefined) return aborted;

        const serialized: unknown = JSON.parse(
          serializeStageJobInput(inputRes.value),
        );
        return jsonResponse(200, {
          jobId: parsed.value.jobId,
          stageInput: serialized,
        });
      }

      if (method === "POST" && pathname === "/v1/worker/commit") {
        const decoded = decodeJsonBody(request.body);
        if (!decoded.ok) {
          return errorResponse(400, "invalid-json", "Malformed JSON body");
        }
        const parsed = parseLeaseTokenBody(decoded.value);
        if (!parsed.ok) {
          return errorResponse(400, "invalid-worker-request", parsed.message);
        }
        const payload = parseCommitPayload(parsed.raw["payload"]);
        const artifact = parseArtifactPayload(parsed.raw["artifact"]);
        if (payload === undefined || artifact === undefined) {
          return errorResponse(
            400,
            "invalid-commit-payload",
            "Invalid worker commit payload or artifact",
          );
        }
        const ownerErr = await verifyLeaseOwnedByDevice(
          deps.queue,
          parsed.value.jobId,
          authenticated.peer.deviceId,
        );
        if (ownerErr !== undefined) return ownerErr;
        const abortedBeforeCommit = checkNotRevokedInFlight();
        if (abortedBeforeCommit !== undefined) return abortedBeforeCommit;
        const leaseErr = await assertHubLease();
        if (leaseErr !== undefined) return leaseErr;

        const committed = await deps.queue.commit(
          parsed.value.jobId,
          parsed.value.workerId,
          parsed.value.epoch,
          parsed.value.fencingToken,
          payload,
          artifact,
          deps.nowMs(),
        );
        if (!committed.ok) {
          return mapWorkerQueueError(committed.error);
        }
        return jsonResponse(200, {
          ok: true,
          jobId: parsed.value.jobId,
          artefactRevision: committed.value.artefactRevision,
        });
      }

      if (method === "POST" && pathname === "/v1/worker/fail") {
        const decoded = decodeJsonBody(request.body);
        if (!decoded.ok) {
          return errorResponse(400, "invalid-json", "Malformed JSON body");
        }
        const parsed = parseLeaseTokenBody(decoded.value);
        if (!parsed.ok) {
          return errorResponse(400, "invalid-worker-request", parsed.message);
        }
        const rawReason = parsed.raw["reason"];
        if (typeof rawReason !== "string" || !isFailureReasonCode(rawReason)) {
          return errorResponse(
            400,
            "invalid-failure-reason",
            "Failure reason is not an allowlisted FailureReasonCode",
          );
        }
        const reason: FailureReasonCode = rawReason;
        const ownerErr = await verifyLeaseOwnedByDevice(
          deps.queue,
          parsed.value.jobId,
          authenticated.peer.deviceId,
        );
        if (ownerErr !== undefined) return ownerErr;
        const abortedBeforeFail = checkNotRevokedInFlight();
        if (abortedBeforeFail !== undefined) return abortedBeforeFail;
        const leaseErr = await assertHubLease();
        if (leaseErr !== undefined) return leaseErr;

        const failed = await deps.queue.fail(
          parsed.value.jobId,
          parsed.value.workerId,
          parsed.value.epoch,
          parsed.value.fencingToken,
          reason,
          deps.nowMs(),
        );
        if (!failed.ok) {
          return mapWorkerQueueError(failed.error);
        }
        return jsonResponse(200, {
          ok: true,
          jobId: parsed.value.jobId,
          reason,
        });
      }

      return errorResponse(
        404,
        "not-found",
        `No route for ${method} ${pathname}`,
      );
    } finally {
      unregister();
    }
  };
}
