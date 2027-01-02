import {
  canonicalizeSyncOpForJson,
  err,
  ok,
  parseAndSanitizeStageJobInput,
  parseDeviceId,
  parseEd25519PublicKeyHex,
  parseSyncOp,
  parseWorkerId,
  type DeviceId,
  type DeviceRecord,
  type FailureReasonCode,
  type JobCommitPayload,
  type JobStage,
  type PairedDevice,
  type Result,
  type RevokedDevice,
  type StageJobInput,
  type SyncOp,
  type WorkerId,
  type WorkerJobArtifact,
  type WorkerRegistration,
} from "@cominutes/core";
import {
  bytesToHex,
  encodeAuthHeaders,
  signRequestEnvelope,
  type DeviceIdentity,
  type Ed25519CryptoAdapter,
} from "../auth/index";
import type { CompletePairingRequest } from "../pairing/index";
import {
  HUB_ROUTE_HEADER,
  parseHubRoute,
  type HubHttpMethod,
  type HubRoute,
} from "../transport/index";

export type HubHttpClientError =
  | {
      readonly kind: "transport-error";
      readonly status: 0;
      readonly code: "transport-error";
      readonly message: string;
    }
  | {
      readonly kind: "signing-error";
      readonly status: 0;
      readonly code: string;
      readonly message: string;
    }
  | {
      readonly kind: "response-error";
      readonly status: number;
      readonly code: string;
      readonly message: string;
    };

type HubResponse = {
  readonly status: number;
  readonly bytes: Uint8Array;
};

export type HubHealthResponse = {
  readonly status: string;
  readonly hubDeviceId: DeviceId;
  readonly epoch: number;
  readonly route: HubRoute;
};

export type HubWorkerLeaseView = {
  readonly job: {
    readonly jobId: string;
    readonly recordingId: string;
    readonly stage: JobStage;
  };
  readonly workerId: WorkerId;
  readonly boundProviderId: string;
  readonly effectiveLocality: "local" | "cloud";
  readonly fencingToken: number;
  readonly epoch: number;
  readonly leasedAtMs: number;
  readonly expiresAtMs: number;
};

export type HubHttpClientOptions = {
  readonly baseUrl: string;
  readonly identity: DeviceIdentity;
  readonly route: HubRoute;
  readonly crypto: Ed25519CryptoAdapter;
  readonly nowMs?: (() => number) | undefined;
  readonly fetchFn?: typeof fetch | undefined;
};

export type HubHttpClient = {
  readonly health: () => Promise<Result<HubHealthResponse, HubHttpClientError>>;
  readonly completePairing: (request: CompletePairingRequest) => Promise<
    Result<
      {
        readonly paired: PairedDevice;
        readonly hubDeviceId: DeviceId;
        readonly epoch: number;
      },
      HubHttpClientError
    >
  >;
  readonly listPeers: () => Promise<
    Result<
      {
        readonly hubDeviceId: DeviceId;
        readonly epoch: number;
        readonly peers: readonly DeviceRecord[];
      },
      HubHttpClientError
    >
  >;
  readonly revokePeer: (
    deviceId: DeviceId,
    reason: string,
  ) => Promise<
    Result<
      { readonly peer: RevokedDevice; readonly releasedLeases: number },
      HubHttpClientError
    >
  >;
  readonly exchangeSyncOps: (ops: readonly SyncOp[]) => Promise<
    Result<
      {
        readonly hubDeviceId: DeviceId;
        readonly epoch: number;
        readonly insertedCount: number;
        readonly ops: readonly SyncOp[];
      },
      HubHttpClientError
    >
  >;
  readonly putBlob: (
    blobIdHex: string,
    bytes: Uint8Array,
  ) => Promise<
    Result<
      {
        readonly blobId: string;
        readonly byteLength: number;
        readonly status: string;
      },
      HubHttpClientError
    >
  >;
  readonly getBlob: (
    blobIdHex: string,
  ) => Promise<Result<Uint8Array, HubHttpClientError>>;
  readonly workerLease: (worker: WorkerRegistration) => Promise<
    Result<
      {
        readonly hubDeviceId: DeviceId;
        readonly epoch: number;
        readonly lease: HubWorkerLeaseView | null;
      },
      HubHttpClientError
    >
  >;
  readonly workerHeartbeat: (input: {
    readonly jobId: string;
    readonly workerId: WorkerId;
    readonly epoch: number;
    readonly fencingToken: number;
  }) => Promise<Result<{ readonly ok: true }, HubHttpClientError>>;
  readonly workerInput: (input: {
    readonly jobId: string;
    readonly workerId: WorkerId;
    readonly epoch: number;
    readonly fencingToken: number;
  }) => Promise<Result<StageJobInput, HubHttpClientError>>;
  readonly workerCommit: (input: {
    readonly jobId: string;
    readonly workerId: WorkerId;
    readonly epoch: number;
    readonly fencingToken: number;
    readonly payload: JobCommitPayload;
    readonly artifact: WorkerJobArtifact;
  }) => Promise<
    Result<{ readonly artefactRevision: number }, HubHttpClientError>
  >;
  readonly workerFail: (input: {
    readonly jobId: string;
    readonly workerId: WorkerId;
    readonly epoch: number;
    readonly fencingToken: number;
    readonly reason: FailureReasonCode;
  }) => Promise<Result<{ readonly ok: true }, HubHttpClientError>>;
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseErrorPayload(status: number, raw: unknown): HubHttpClientError {
  if (isPlainRecord(raw) && isPlainRecord(raw["error"])) {
    const code = raw["error"]["code"];
    const message = raw["error"]["message"];
    if (typeof code === "string" && typeof message === "string") {
      return { kind: "response-error", status, code, message };
    }
  }
  return {
    kind: "response-error",
    status,
    code: "http-error",
    message: `HTTP ${status}`,
  };
}

function parseDeviceRecordJson(raw: unknown): DeviceRecord | undefined {
  if (!isPlainRecord(raw)) return undefined;
  const idRes = parseDeviceId(raw["deviceId"]);
  const keyRes = parseEd25519PublicKeyHex(raw["publicKeyHex"]);
  const label = raw["label"];
  const createdAtMs = raw["createdAtMs"];
  const status = raw["status"];
  if (
    !idRes.ok ||
    !keyRes.ok ||
    typeof label !== "string" ||
    typeof createdAtMs !== "number"
  ) {
    return undefined;
  }
  if (status === "Paired") {
    return {
      status: "Paired",
      deviceId: idRes.value,
      label,
      publicKeyHex: keyRes.value,
      createdAtMs,
    };
  }
  if (status === "Revoked") {
    const revokedAtMs = raw["revokedAtMs"];
    const revokedReason = raw["revokedReason"];
    if (typeof revokedAtMs !== "number" || typeof revokedReason !== "string") {
      return undefined;
    }
    return {
      status: "Revoked",
      deviceId: idRes.value,
      label,
      publicKeyHex: keyRes.value,
      createdAtMs,
      revokedAtMs,
      revokedReason,
    };
  }
  return undefined;
}

function parseJobStage(value: unknown): JobStage | undefined {
  switch (value) {
    case "Transcribe":
    case "Diarise":
    case "MatchVoiceprints":
    case "Embed":
    case "Minutes":
      return value;
    default:
      return undefined;
  }
}

function parseLeaseJson(raw: unknown): HubWorkerLeaseView | null | undefined {
  if (raw === null) return null;
  if (!isPlainRecord(raw)) return undefined;
  const rawJob = raw["job"];
  if (!isPlainRecord(rawJob)) return undefined;
  const jobId = rawJob["jobId"];
  const recordingId = rawJob["recordingId"];
  const stage = parseJobStage(rawJob["stage"]);
  const workerIdRes = parseWorkerId(raw["workerId"]);
  const boundProviderId = raw["boundProviderId"];
  const effectiveLocality = raw["effectiveLocality"];
  const fencingToken = raw["fencingToken"];
  const epoch = raw["epoch"];
  const leasedAtMs = raw["leasedAtMs"];
  const expiresAtMs = raw["expiresAtMs"];
  if (
    typeof jobId !== "string" ||
    typeof recordingId !== "string" ||
    stage === undefined ||
    !workerIdRes.ok ||
    typeof boundProviderId !== "string" ||
    (effectiveLocality !== "local" && effectiveLocality !== "cloud") ||
    typeof fencingToken !== "number" ||
    typeof epoch !== "number" ||
    typeof leasedAtMs !== "number" ||
    typeof expiresAtMs !== "number"
  ) {
    return undefined;
  }
  return {
    job: { jobId, recordingId, stage },
    workerId: workerIdRes.value,
    boundProviderId,
    effectiveLocality,
    fencingToken,
    epoch,
    leasedAtMs,
    expiresAtMs,
  };
}

export function createHubHttpClient(
  options: HubHttpClientOptions,
): HubHttpClient {
  const baseUrl = options.baseUrl.replace(/\/+$/, "");
  const nowMs = options.nowMs ?? (() => Date.now());
  const fetchFn = options.fetchFn ?? fetch;

  async function request(
    path: string,
    init: RequestInit,
  ): Promise<Result<HubResponse, HubHttpClientError>> {
    let response: Response;
    try {
      response = await fetchFn(`${baseUrl}${path}`, init);
    } catch {
      return err({
        kind: "transport-error",
        status: 0,
        code: "transport-error",
        message: "Hub request failed",
      });
    }
    try {
      const bytes = new Uint8Array(await response.arrayBuffer());
      return ok({ status: response.status, bytes });
    } catch {
      return err({
        kind: "transport-error",
        status: 0,
        code: "transport-error",
        message: "Failed to read the hub response",
      });
    }
  }

  async function sendSigned(
    method: HubHttpMethod,
    path: string,
    body: Uint8Array,
    contentType?: string,
  ): Promise<Result<HubResponse, HubHttpClientError>> {
    const nonce = bytesToHex(options.crypto.randomBytes(16));
    const envelopeRes = await signRequestEnvelope(
      {
        identity: options.identity,
        timestampMs: nowMs(),
        nonce,
        method,
        path,
        body,
      },
      options.crypto,
    );
    if (!envelopeRes.ok) {
      return err({
        kind: "signing-error",
        status: 0,
        code: envelopeRes.error.kind,
        message: "Failed to sign request envelope",
      });
    }
    const headers: Record<string, string> = encodeAuthHeaders(
      envelopeRes.value,
      options.route,
    );
    if (contentType !== undefined) {
      headers["content-type"] = contentType;
    }
    return request(path, {
      method,
      headers,
      ...(method === "GET" ? {} : { body: Buffer.from(body) }),
    });
  }

  async function sendSignedJson(
    method: HubHttpMethod,
    path: string,
    payload?: unknown,
  ): Promise<Result<Record<string, unknown>, HubHttpClientError>> {
    const body =
      payload === undefined
        ? new Uint8Array()
        : new TextEncoder().encode(JSON.stringify(payload));
    const res = await sendSigned(
      method,
      path,
      body,
      payload === undefined ? undefined : "application/json; charset=utf-8",
    );
    if (!res.ok) return res;
    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder().decode(res.value.bytes));
    } catch {
      return err({
        kind: "response-error",
        status: res.value.status,
        code: "invalid-json-response",
        message: "Response was not valid JSON",
      });
    }
    if (res.value.status < 200 || res.value.status >= 300) {
      return err(parseErrorPayload(res.value.status, parsed));
    }
    if (!isPlainRecord(parsed)) {
      return err({
        kind: "response-error",
        status: res.value.status,
        code: "invalid-response",
        message: "Expected JSON object response",
      });
    }
    return ok(parsed);
  }

  return {
    async health() {
      const res = await sendSignedJson("GET", "/v1/health");
      if (!res.ok) return res;
      const status = res.value["status"];
      const hubDeviceIdRes = parseDeviceId(res.value["hubDeviceId"]);
      const epoch = res.value["epoch"];
      const routeRes = parseHubRoute(res.value["route"]);
      if (
        typeof status !== "string" ||
        !hubDeviceIdRes.ok ||
        typeof epoch !== "number" ||
        !routeRes.ok
      ) {
        return err({
          kind: "response-error",
          status: 200,
          code: "invalid-response",
          message: "Malformed health payload",
        });
      }
      return ok({
        status,
        hubDeviceId: hubDeviceIdRes.value,
        epoch,
        route: routeRes.value,
      });
    },

    async completePairing(proof) {
      const body = new TextEncoder().encode(JSON.stringify(proof));
      const res = await request("/v1/pair/complete", {
        method: "POST",
        headers: {
          "content-type": "application/json; charset=utf-8",
          [HUB_ROUTE_HEADER]: options.route,
        },
        body: Buffer.from(body),
      });
      if (res.ok === false) return res;
      const response = res.value;
      let parsed: unknown;
      try {
        parsed = JSON.parse(new TextDecoder().decode(response.bytes));
      } catch {
        return err({
          kind: "response-error",
          status: response.status,
          code: "invalid-json-response",
          message: "Pairing response was not valid JSON",
        });
      }
      if (response.status < 200 || response.status >= 300) {
        return err(parseErrorPayload(response.status, parsed));
      }
      if (!isPlainRecord(parsed)) {
        return err({
          kind: "response-error",
          status: response.status,
          code: "invalid-response",
          message: "Malformed pairing response",
        });
      }
      const paired = parseDeviceRecordJson(parsed["paired"]);
      const hubDeviceIdRes = parseDeviceId(parsed["hubDeviceId"]);
      const epoch = parsed["epoch"];
      if (
        paired === undefined ||
        paired.status !== "Paired" ||
        !hubDeviceIdRes.ok ||
        typeof epoch !== "number"
      ) {
        return err({
          kind: "response-error",
          status: response.status,
          code: "invalid-response",
          message: "Invalid paired device response",
        });
      }
      return ok({ paired, hubDeviceId: hubDeviceIdRes.value, epoch });
    },

    async listPeers() {
      const res = await sendSignedJson("GET", "/v1/peers");
      if (!res.ok) return res;
      const hubDeviceIdRes = parseDeviceId(res.value["hubDeviceId"]);
      const epoch = res.value["epoch"];
      const rawPeers = res.value["peers"];
      if (
        !hubDeviceIdRes.ok ||
        typeof epoch !== "number" ||
        !Array.isArray(rawPeers)
      ) {
        return err({
          kind: "response-error",
          status: 200,
          code: "invalid-response",
          message: "Malformed peers response",
        });
      }
      const peers: DeviceRecord[] = [];
      for (const item of rawPeers) {
        const parsed = parseDeviceRecordJson(item);
        if (parsed === undefined) {
          return err({
            kind: "response-error",
            status: 200,
            code: "invalid-response",
            message: "Invalid peer record in list",
          });
        }
        peers.push(parsed);
      }
      return ok({ hubDeviceId: hubDeviceIdRes.value, epoch, peers });
    },

    async revokePeer(deviceId, reason) {
      const res = await sendSignedJson("POST", `/v1/peers/${deviceId}/revoke`, {
        reason,
      });
      if (!res.ok) return res;
      const peer = parseDeviceRecordJson(res.value["peer"]);
      const releasedLeases = res.value["releasedLeases"];
      if (
        peer === undefined ||
        peer.status !== "Revoked" ||
        typeof releasedLeases !== "number"
      ) {
        return err({
          kind: "response-error",
          status: 200,
          code: "invalid-response",
          message: "Malformed revoke peer response",
        });
      }
      return ok({ peer, releasedLeases });
    },

    async exchangeSyncOps(ops) {
      const res = await sendSignedJson("POST", "/v1/sync/ops", {
        ops: ops.map(canonicalizeSyncOpForJson),
      });
      if (!res.ok) return res;
      const hubDeviceIdRes = parseDeviceId(res.value["hubDeviceId"]);
      const epoch = res.value["epoch"];
      const insertedCount = res.value["insertedCount"];
      const rawOps = res.value["ops"];
      if (
        !hubDeviceIdRes.ok ||
        typeof epoch !== "number" ||
        typeof insertedCount !== "number" ||
        !Array.isArray(rawOps)
      ) {
        return err({
          kind: "response-error",
          status: 200,
          code: "invalid-response",
          message: "Malformed sync ops response",
        });
      }
      const parsedOps: SyncOp[] = [];
      for (const rawOp of rawOps) {
        const parsed = parseSyncOp(rawOp);
        if (!parsed.ok) {
          return err({
            kind: "response-error",
            status: 200,
            code: "invalid-response",
            message: "Invalid SyncOp in response",
          });
        }
        parsedOps.push(parsed.value);
      }
      return ok({
        hubDeviceId: hubDeviceIdRes.value,
        epoch,
        insertedCount,
        ops: parsedOps,
      });
    },

    async putBlob(blobIdHex, bytes) {
      const res = await sendSigned(
        "PUT",
        `/v1/blobs/${blobIdHex}`,
        bytes,
        "application/octet-stream",
      );
      if (!res.ok) return res;
      let parsed: unknown;
      try {
        parsed = JSON.parse(new TextDecoder().decode(res.value.bytes));
      } catch {
        return err({
          kind: "response-error",
          status: res.value.status,
          code: "invalid-json-response",
          message: "Invalid putBlob JSON response",
        });
      }
      if (res.value.status < 200 || res.value.status >= 300) {
        return err(parseErrorPayload(res.value.status, parsed));
      }
      if (!isPlainRecord(parsed)) {
        return err({
          kind: "response-error",
          status: res.value.status,
          code: "invalid-response",
          message: "Malformed putBlob response",
        });
      }
      const blobId = parsed["blobId"];
      const byteLength = parsed["byteLength"];
      const status = parsed["status"];
      if (
        typeof blobId !== "string" ||
        typeof byteLength !== "number" ||
        typeof status !== "string"
      ) {
        return err({
          kind: "response-error",
          status: res.value.status,
          code: "invalid-response",
          message: "Invalid putBlob fields",
        });
      }
      return ok({ blobId, byteLength, status });
    },

    async getBlob(blobIdHex) {
      const res = await sendSigned(
        "GET",
        `/v1/blobs/${blobIdHex}`,
        new Uint8Array(),
      );
      if (!res.ok) return res;
      if (res.value.status < 200 || res.value.status >= 300) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(new TextDecoder().decode(res.value.bytes));
        } catch {
          parsed = undefined;
        }
        return err(parseErrorPayload(res.value.status, parsed));
      }
      return ok(res.value.bytes);
    },

    async workerLease(worker) {
      const res = await sendSignedJson("POST", "/v1/worker/lease", { worker });
      if (!res.ok) return res;
      const hubDeviceIdRes = parseDeviceId(res.value["hubDeviceId"]);
      const epoch = res.value["epoch"];
      const lease = parseLeaseJson(res.value["lease"]);
      if (
        !hubDeviceIdRes.ok ||
        typeof epoch !== "number" ||
        lease === undefined
      ) {
        return err({
          kind: "response-error",
          status: 200,
          code: "invalid-response",
          message: "Malformed worker lease response",
        });
      }
      return ok({ hubDeviceId: hubDeviceIdRes.value, epoch, lease });
    },

    async workerHeartbeat(input) {
      const res = await sendSignedJson("POST", "/v1/worker/heartbeat", input);
      if (!res.ok) return res;
      return ok({ ok: true as const });
    },

    async workerInput(input) {
      const res = await sendSignedJson("POST", "/v1/worker/input", input);
      if (!res.ok) return res;
      const rawStageInput = res.value["stageInput"];
      if (!isPlainRecord(rawStageInput)) {
        return err({
          kind: "response-error",
          status: 200,
          code: "invalid-response",
          message: "Missing stageInput",
        });
      }
      const stage = parseJobStage(rawStageInput["stage"]);
      const recordingId = rawStageInput["recordingId"];
      if (stage === undefined || typeof recordingId !== "string") {
        return err({
          kind: "response-error",
          status: 200,
          code: "invalid-response",
          message: "Invalid stageInput metadata",
        });
      }
      const sanitized = parseAndSanitizeStageJobInput(
        stage,
        recordingId,
        rawStageInput,
      );
      if (!sanitized.ok) {
        return err({
          kind: "response-error",
          status: 200,
          code: "invalid-response",
          message: `Invalid stageInput: ${sanitized.error.kind}`,
        });
      }
      return ok(sanitized.value);
    },

    async workerCommit(input) {
      const res = await sendSignedJson("POST", "/v1/worker/commit", input);
      if (!res.ok) return res;
      const artefactRevision = res.value["artefactRevision"];
      if (typeof artefactRevision !== "number") {
        return err({
          kind: "response-error",
          status: 200,
          code: "invalid-response",
          message: "Missing artefactRevision",
        });
      }
      return ok({ artefactRevision });
    },

    async workerFail(input) {
      const res = await sendSignedJson("POST", "/v1/worker/fail", input);
      if (!res.ok) return res;
      return ok({ ok: true as const });
    },
  };
}
