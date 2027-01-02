import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { Server as HttpServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_RECORDING_POLICY,
  createBlobStore,
  createHlc,
  createVaultRepository,
  err,
  makeOpId,
  ok,
  parseWorkerId,
  type BlobFsAdapter,
  type RecordingPolicy,
  type SyncOp,
  type WorkerJobArtifact,
  type WorkerRegistration,
} from "@cominutes/core";
import {
  createNodeEd25519CryptoAdapter,
  encodeAuthHeaders,
  generateDeviceIdentity,
  signRequestEnvelope,
  type Ed25519CryptoAdapter,
} from "../src/auth/index";
import { createBunHttpListenerFactory } from "../src/daemon/bun-http-listener";
import { createBunSqliteAdapter } from "@cominutes/runtime/bun";
import { parseListenerHandleId } from "../src/lifecycle/index";
import { decodePairingQrPayload, signPairingProof } from "../src/pairing/index";
import {
  extractHubLeaseFenceError,
  extractHubNotActiveSqlError,
} from "../src/server/http";
import {
  createHubHttpClient,
  createNodeHttpListenerFactory,
  createVaultHub,
} from "../src/server/index";
import type {
  BoundListener,
  HubListenerFactory,
  HubRequestHandler,
} from "../src/transport/index";

function createInMemoryBlobFs(): BlobFsAdapter {
  const files = new Map<string, Uint8Array>();
  return {
    async writeTemp(tempName, chunks) {
      const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
      const buf = new Uint8Array(total);
      let pos = 0;
      for (const chunk of chunks) {
        buf.set(chunk, pos);
        pos += chunk.byteLength;
      }
      const rel = `.tmp/${tempName}`;
      files.set(rel, buf);
      return ok(rel);
    },
    async renameAtomic(from, to) {
      const data = files.get(from);
      if (data === undefined) return err({ kind: "not-found", path: from });
      files.delete(from);
      files.set(to, data);
      return ok(undefined);
    },
    async promoteExclusive(from, to) {
      const data = files.get(from);
      if (data === undefined) return err({ kind: "not-found", path: from });
      if (files.has(to)) return err({ kind: "already-exists", path: to });
      files.delete(from);
      files.set(to, data);
      return ok(undefined);
    },
    async readFile(relativePath) {
      const data = files.get(relativePath);
      if (data === undefined) {
        return err({ kind: "not-found", path: relativePath });
      }
      return ok(new Uint8Array(data));
    },
    async exists(relativePath) {
      return ok(files.has(relativePath));
    },
    async remove(relativePath) {
      files.delete(relativePath);
      return ok(undefined);
    },
    async hasAnyFiles(prefix) {
      const normalized = prefix.endsWith("/") ? prefix : `${prefix}/`;
      for (const key of files.keys()) {
        if (key === prefix || key.startsWith(normalized)) return ok(true);
      }
      return ok(false);
    },
  };
}

function mustListenerId(raw: string) {
  const res = parseListenerHandleId(raw);
  if (!res.ok) throw new Error(`Invalid listener id ${raw}`);
  return res.value;
}

describe("Hub HTTP client transport errors", () => {
  for (const failure of ["fetch", "body"]) {
    test.each(["health", "sync", "blob", "worker", "pairing"])(
      `returns a Result for a ${failure} rejection during %s`,
      async (operation) => {
        const crypto = createNodeEd25519CryptoAdapter();
        const generated = await generateDeviceIdentity(crypto);
        if (generated.ok === false)
          throw new Error("Identity generation failed");
        const identity = generated.value;
        const worker = parseWorkerId("worker-transport");
        if (worker.ok === false) throw new Error("Invalid worker ID");
        const fetchFn = Object.assign(
          async () => {
            if (failure === "fetch") throw new Error("Hub offline");
            return new Response(
              new ReadableStream({
                start(controller) {
                  controller.error(new Error("Disconnected"));
                },
              }),
            );
          },
          { preconnect: fetch.preconnect },
        );
        const client = createHubHttpClient({
          baseUrl: "http://127.0.0.1:8742",
          identity,
          route: "loopback",
          crypto,
          fetchFn,
        });
        const calls = {
          health: () => client.health(),
          sync: () => client.exchangeSyncOps([]),
          blob: () => client.getBlob("ab".repeat(32)),
          worker: () =>
            client.workerHeartbeat({
              jobId: "job-transport",
              workerId: worker.value,
              epoch: 1,
              fencingToken: 1,
            }),
          pairing: () =>
            client.completePairing({
              sessionId: `pair_${"01".repeat(16)}`,
              hubDeviceId: identity.deviceId,
              challengeHex: "cd".repeat(32),
              verificationCode: "123456",
              candidateDeviceId: identity.deviceId,
              candidatePublicKeyHex: identity.publicKeyHex,
              candidateLabel: "Test device",
              signatureHex: "ef".repeat(64),
            }),
        };
        expect(await calls[operation]()).toEqual({
          ok: false,
          error: {
            kind: "transport-error",
            status: 0,
            code: "transport-error",
            message:
              failure === "fetch"
                ? "Hub request failed"
                : "Failed to read the hub response",
          },
        });
      },
    );
  }
});

describe("VaultHub activation rollback, drain, sync ops and LocalOnly worker barrier [I2.2, I2.5, A4, A5, A6]", () => {
  test("rolls back failed activation cleanly to ClientOnly with 0 partial listeners leaked [I2.2]", async () => {
    const crypto = createNodeEd25519CryptoAdapter();
    const hubIdRes = await generateDeviceIdentity(crypto);
    if (!hubIdRes.ok) throw new Error("keygen failed");

    const sql = createBunSqliteAdapter(":memory:");
    let openListenerCount = 0;

    const firstId = mustListenerId("listener-1");
    const secondId = mustListenerId("listener-2");

    const listener1: HubListenerFactory = {
      id: firstId,
      route: "loopback",
      async start(_handler: HubRequestHandler) {
        openListenerCount += 1;
        let closed = false;
        const bound: BoundListener = {
          id: firstId,
          route: "loopback",
          address: "127.0.0.1",
          port: 41001,
          async close() {
            if (!closed) {
              closed = true;
              openListenerCount -= 1;
            }
          },
        };
        return ok(bound);
      },
    };

    const failingListener2: HubListenerFactory = {
      id: secondId,
      route: "lan_mdns",
      async start() {
        return err({
          kind: "bind-failed",
          listenerId: secondId,
          address: "0.0.0.0",
          port: 8742,
          message: "EADDRINUSE: address already in use",
        });
      },
    };

    try {
      const hub = createVaultHub({
        sql,
        hubIdentity: hubIdRes.value,
        listeners: [listener1, failingListener2],
        crypto,
      });

      const startRes = await hub.start();
      expect(startRes.ok).toBe(false);
      if (!startRes.ok) {
        expect(startRes.error.kind).toBe("listener-bind-failed");
      }
      expect(openListenerCount).toBe(0);
      expect(hub.getBoundListeners().length).toBe(0);
      expect(hub.getState().status).toBe("ClientOnly");

      const realConflictHub1 = createVaultHub({
        sql: createBunSqliteAdapter(":memory:"),
        hubIdentity: hubIdRes.value,
        listeners: [
          createNodeHttpListenerFactory({
            id: mustListenerId("real-1"),
            route: "loopback",
            hostname: "127.0.0.1",
            port: 0,
          }),
        ],
        crypto,
      });
      const startedReal1 = await realConflictHub1.start();
      expect(startedReal1.ok).toBe(true);
      const occupiedPort = realConflictHub1.getBoundListeners()[0]?.port;
      expect(occupiedPort).toBeDefined();

      try {
        let probeOpen = 0;
        const probeFactory: HubListenerFactory = {
          id: mustListenerId("probe-open"),
          route: "loopback",
          async start() {
            probeOpen += 1;
            return ok({
              id: mustListenerId("probe-open"),
              route: "loopback",
              address: "127.0.0.1",
              port: 49999,
              async close() {
                probeOpen -= 1;
              },
            });
          },
        };
        const conflictHub = createVaultHub({
          sql: createBunSqliteAdapter(":memory:"),
          hubIdentity: hubIdRes.value,
          listeners: [
            probeFactory,
            createNodeHttpListenerFactory({
              id: mustListenerId("conflict-node"),
              route: "loopback",
              hostname: "127.0.0.1",
              port: occupiedPort ?? 0,
            }),
          ],
          crypto,
        });
        const conflictRes = await conflictHub.start();
        expect(conflictRes.ok).toBe(false);
        expect(probeOpen).toBe(0);
        expect(conflictHub.getState().status).toBe("ClientOnly");
        expect(conflictHub.getBoundListeners().length).toBe(0);
      } finally {
        await realConflictHub1.drain("cleanup");
      }

      let verifyRollbackOpen = 0;
      const hubFailVerify = createVaultHub({
        sql: createBunSqliteAdapter(":memory:"),
        hubIdentity: hubIdRes.value,
        listeners: [
          {
            id: mustListenerId("verify-open"),
            route: "loopback",
            async start() {
              verifyRollbackOpen += 1;
              return ok({
                id: mustListenerId("verify-open"),
                route: "loopback",
                address: "127.0.0.1",
                port: 49998,
                async close() {
                  verifyRollbackOpen -= 1;
                },
              });
            },
          },
        ],
        crypto,
        async verifyVaultState() {
          return err("corrupt-vault-manifest");
        },
      });
      const verifyFailRes = await hubFailVerify.start();
      expect(verifyFailRes.ok).toBe(false);
      if (!verifyFailRes.ok) {
        expect(verifyFailRes.error.kind).toBe("vault-verification-failed");
      }
      expect(verifyRollbackOpen).toBe(0);
      expect(hubFailVerify.getState().status).toBe("ClientOnly");
    } finally {
      sql.close();
    }
  });

  test("serves paired sync ops, blobs, LocalOnly worker barrier and monotonic drain on Node HTTP adapter [I2.5, A4, A5, A6]", async () => {
    const crypto = createNodeEd25519CryptoAdapter();
    const hubIdRes = await generateDeviceIdentity(crypto);
    const localWorkerIdRes = await generateDeviceIdentity(crypto);
    const cloudWorkerIdRes = await generateDeviceIdentity(crypto);
    if (!hubIdRes.ok || !localWorkerIdRes.ok || !cloudWorkerIdRes.ok) {
      throw new Error("keygen failed");
    }

    const sql = createBunSqliteAdapter(":memory:");
    let tempSeq = 0;
    const blobStore = createBlobStore({
      fs: createInMemoryBlobFs(),
      hash: crypto,
      nextTempName: () => `hub-test-${++tempSeq}`,
    });

    const hub = createVaultHub({
      sql,
      hubIdentity: hubIdRes.value,
      listeners: [
        createNodeHttpListenerFactory({
          id: mustListenerId("embedded-node"),
          route: "loopback",
          hostname: "127.0.0.1",
          port: 0,
        }),
      ],
      crypto,
      blobStore,
    });

    try {
      const started = await hub.start();
      expect(started.ok).toBe(true);
      if (!started.ok) return;
      expect(Number(started.value.epoch)).toBe(1);

      const bound = hub.getBoundListeners()[0];
      expect(bound).toBeDefined();
      if (bound === undefined) return;
      const baseUrl = `http://${bound.address}:${bound.port}`;

      const ownerClient = createHubHttpClient({
        baseUrl,
        identity: hubIdRes.value,
        route: "loopback",
        crypto,
      });

      const healthRes = await ownerClient.health();
      expect(healthRes.ok).toBe(true);
      if (!healthRes.ok) return;
      expect(healthRes.value).toEqual({
        status: "HubActive",
        hubDeviceId: hubIdRes.value.deviceId,
        epoch: 1,
        route: "loopback",
      });

      const localSession = await hub.createPairingSession(60_000);
      expect(localSession.ok).toBe(true);
      if (!localSession.ok) return;
      const localQr = decodePairingQrPayload(localSession.value.qrPayload);
      if (!localQr.ok) throw new Error("qr decode failed");
      const localProof = signPairingProof(
        {
          qr: localQr.value,
          verificationCode: localSession.value.verificationCode,
          candidateIdentity: localWorkerIdRes.value,
          candidateLabel: "Owner Mac Worker",
        },
        crypto,
      );
      if (!localProof.ok) throw new Error("sign failed");

      const localClient = createHubHttpClient({
        baseUrl,
        identity: localWorkerIdRes.value,
        route: "lan_mdns",
        crypto,
      });
      const localPairRes = await localClient.completePairing(localProof.value);
      expect(localPairRes.ok).toBe(true);

      const cloudSession = await hub.createPairingSession(60_000);
      if (!cloudSession.ok) throw new Error("cloud session failed");
      const cloudQr = decodePairingQrPayload(cloudSession.value.qrPayload);
      if (!cloudQr.ok) throw new Error("qr decode failed");
      const cloudProof = signPairingProof(
        {
          qr: cloudQr.value,
          verificationCode: cloudSession.value.verificationCode,
          candidateIdentity: cloudWorkerIdRes.value,
          candidateLabel: "Cloud Worker",
        },
        crypto,
      );
      if (!cloudProof.ok) throw new Error("sign failed");
      const cloudClient = createHubHttpClient({
        baseUrl,
        identity: cloudWorkerIdRes.value,
        route: "cloudflare_tunnel",
        crypto,
      });
      expect((await cloudClient.completePairing(cloudProof.value)).ok).toBe(
        true,
      );

      const opIdRes = makeOpId(localWorkerIdRes.value.deviceId, 1);
      const hlcRes = createHlc(
        localWorkerIdRes.value.deviceId,
        1_700_000_000_000,
        0,
      );
      if (!opIdRes.ok || !hlcRes.ok) throw new Error("op setup failed");
      const createOp: SyncOp = {
        kind: "CreateRecording",
        opId: opIdRes.value,
        hlc: hlcRes.value,
        deps: [],
        recordingId: "rec-hub-1",
        title: "Board Review",
        source: "desktop_macos",
        policy: DEFAULT_RECORDING_POLICY,
        durationMs: 12_000,
        createdAtMs: 1_700_000_000_000,
      };

      const syncRes = await localClient.exchangeSyncOps([createOp]);
      expect(syncRes.ok).toBe(true);
      if (!syncRes.ok) return;
      expect(syncRes.value.insertedCount).toBe(1);
      expect(syncRes.value.ops.length).toBe(1);

      const blobPayload = new TextEncoder().encode(
        "synthetic-opus-audio-bytes",
      );
      const expectedBlobIdHex = await crypto.sha256Hex([blobPayload]);
      const putBlobRes = await localClient.putBlob(
        expectedBlobIdHex,
        blobPayload,
      );
      expect(putBlobRes.ok).toBe(true);
      const getBlobRes = await localClient.getBlob(expectedBlobIdHex);
      expect(getBlobRes.ok).toBe(true);
      if (getBlobRes.ok) {
        expect(getBlobRes.value).toEqual(blobPayload);
      }

      const repo = hub.getRepository();
      expect(
        (
          await repo.createRecording({
            recordingId: "rec-local-only",
            title: "Confidential LocalOnly Meeting",
            source: "desktop_macos",
            policy: DEFAULT_RECORDING_POLICY,
            durationMs: 5_000,
            createdAtMs: 1_700_000_000_000,
          })
        ).ok,
      ).toBe(true);

      const queue = hub.getQueue();
      expect(
        (
          await queue.enqueue(
            {
              jobId: "job-local-only-1",
              recordingId: "rec-local-only",
              stage: "Transcribe",
              policy: DEFAULT_RECORDING_POLICY,
              routing: { kind: "AnyEligible" },
              enqueuedAtMs: Date.now() - 1_000,
            },
            {
              stage: "Transcribe",
              recordingId: "rec-local-only",
              tracks: [
                {
                  trackRole: "local_mic",
                  audioPath: "/tmp/synthetic-local.opus",
                },
              ],
            },
          )
        ).ok,
      ).toBe(true);

      const cloudWorkerId = parseWorkerId("worker-cloud-1");
      const localWorkerId = parseWorkerId("worker-mac-1");
      if (!cloudWorkerId.ok || !localWorkerId.ok) {
        throw new Error("worker id parse failed");
      }

      const cloudWorkerReg: WorkerRegistration = {
        workerId: cloudWorkerId.value,
        deviceId: cloudWorkerIdRes.value.deviceId,
        deviceClass: "cloud_api",
        locality: "cloud",
        isOwnerDevice: false,
        capabilities: {
          stages: ["Transcribe", "Minutes"],
          providers: [
            {
              providerId: "cloud:openai",
              locality: "cloud",
              stages: ["Transcribe", "Minutes"],
            },
          ],
        },
        leaseTtlMs: 30_000,
      };

      const cloudDeniedLease = await cloudClient.workerLease(cloudWorkerReg);
      expect(cloudDeniedLease.ok).toBe(true);
      if (cloudDeniedLease.ok) {
        expect(cloudDeniedLease.value.lease).toBeNull();
      }

      const localWorkerReg: WorkerRegistration = {
        workerId: localWorkerId.value,
        deviceId: localWorkerIdRes.value.deviceId,
        deviceClass: "desktop_apple_silicon",
        locality: "local",
        isOwnerDevice: true,
        capabilities: {
          stages: ["Transcribe"],
          providers: [
            {
              providerId: "local:whisper-cpp",
              locality: "local",
              stages: ["Transcribe"],
            },
          ],
        },
        leaseTtlMs: 30_000,
      };

      const leasedRes = await localClient.workerLease(localWorkerReg);
      expect(leasedRes.ok).toBe(true);
      if (!leasedRes.ok || leasedRes.value.lease === null) {
        throw new Error("expected local worker to lease LocalOnly job");
      }
      const lease = leasedRes.value.lease;
      expect(lease.job.jobId).toBe("job-local-only-1");
      expect(lease.epoch).toBe(1);
      expect(lease.fencingToken).toBe(1);

      const inputRes = await localClient.workerInput({
        jobId: lease.job.jobId,
        workerId: localWorkerId.value,
        epoch: lease.epoch,
        fencingToken: lease.fencingToken,
      });
      expect(inputRes.ok).toBe(true);
      if (inputRes.ok) {
        expect(inputRes.value.stage).toBe("Transcribe");
      }

      const hbRes = await localClient.workerHeartbeat({
        jobId: lease.job.jobId,
        workerId: localWorkerId.value,
        epoch: lease.epoch,
        fencingToken: lease.fencingToken,
      });
      expect(hbRes.ok).toBe(true);

      const artifact: WorkerJobArtifact = {
        kind: "transcribe",
        stage: "Transcribe",
        recordingId: "rec-local-only",
        providerId: "local:whisper-cpp",
        effectiveLocality: "local",
        output: {
          providerId: "local:whisper-cpp",
          modelId: "whisper-large-v3",
          locality: "local",
          segments: [
            {
              segmentId: "seg-1",
              recordingId: "rec-local-only",
              trackRole: "local_mic",
              speakerLabel: "Owner",
              startMs: 0,
              endMs: 1_500,
              text: "Local transcript completed cleanly.",
            },
          ],
        },
      };

      const staleCommit = await localClient.workerCommit({
        jobId: lease.job.jobId,
        workerId: localWorkerId.value,
        epoch: lease.epoch,
        fencingToken: lease.fencingToken + 99,
        payload: {
          providerId: "local:whisper-cpp",
          artefactLocality: "local",
        },
        artifact,
      });
      expect(staleCommit.ok).toBe(false);
      if (!staleCommit.ok) {
        expect(staleCommit.error.status).toBe(409);
      }

      const goodCommit = await localClient.workerCommit({
        jobId: lease.job.jobId,
        workerId: localWorkerId.value,
        epoch: lease.epoch,
        fencingToken: lease.fencingToken,
        payload: {
          providerId: "local:whisper-cpp",
          artefactLocality: "local",
        },
        artifact,
      });
      expect(goodCommit.ok).toBe(true);
      if (goodCommit.ok) {
        expect(goodCommit.value.artefactRevision).toBe(1);
      }

      const cloudTextPolicy: RecordingPolicy = {
        inference: { audio: "LocalOnly", text: "CloudAllowed" },
        visibility: "LocalOnly",
      };
      expect(
        (
          await repo.createRecording({
            recordingId: "rec-downgrade",
            title: "Downgrade Guard",
            source: "desktop_macos",
            policy: cloudTextPolicy,
            durationMs: 2_000,
            createdAtMs: 1_700_000_000_000,
          })
        ).ok,
      ).toBe(true);
      expect(
        (
          await queue.enqueue(
            {
              jobId: "job-cloud-text-1",
              recordingId: "rec-downgrade",
              stage: "Minutes",
              policy: cloudTextPolicy,
              routing: { kind: "AnyEligible" },
              enqueuedAtMs: Date.now() - 1_000,
            },
            {
              stage: "Minutes",
              recordingId: "rec-downgrade",
              segments: [
                {
                  segmentId: "seg-d-1",
                  recordingId: "rec-downgrade",
                  trackRole: "local_mic",
                  speakerLabel: "Owner",
                  startMs: 0,
                  endMs: 1_000,
                  text: "Downgraded before commit.",
                },
              ],
            },
          )
        ).ok,
      ).toBe(true);

      const cloudLeased = await cloudClient.workerLease(cloudWorkerReg);
      expect(cloudLeased.ok).toBe(true);
      if (!cloudLeased.ok || cloudLeased.value.lease === null) {
        throw new Error("expected cloud worker to lease CloudAllowed text job");
      }

      expect(
        (
          await repo.updateRecordingPolicy(
            "rec-downgrade",
            DEFAULT_RECORDING_POLICY,
            {
              expectedPolicyVersion: 1,
              updatedAtMs: 1_700_000_010_000,
            },
          )
        ).ok,
      ).toBe(true);

      const downgradedInput = await cloudClient.workerInput({
        jobId: cloudLeased.value.lease.job.jobId,
        workerId: cloudWorkerId.value,
        epoch: cloudLeased.value.lease.epoch,
        fencingToken: cloudLeased.value.lease.fencingToken,
      });
      expect(downgradedInput.ok).toBe(false);

      const drainRes = await hub.drain("graceful-stop", 2_000);
      expect(drainRes.ok).toBe(true);
      if (!drainRes.ok) return;
      expect(drainRes.value.timedOut).toBe(false);
      expect(hub.getState().status).toBe("ClientOnly");
      expect(hub.getBoundListeners().length).toBe(0);

      const restartRes = await hub.start();
      expect(restartRes.ok).toBe(true);
      if (restartRes.ok) {
        expect(Number(restartRes.value.epoch)).toBe(2);
      }
      await hub.drain("done", 2_000);
    } finally {
      sql.close();
    }
  });

  test("rejects non-owner peer admin calls, active hub self-revocation, worker device spoofing, and new requests during HubDraining [I2.2, I2.10, A4]", async () => {
    const crypto = createNodeEd25519CryptoAdapter();
    const hubIdRes = await generateDeviceIdentity(crypto);
    const peerIdRes = await generateDeviceIdentity(crypto);
    if (!hubIdRes.ok || !peerIdRes.ok) throw new Error("keygen failed");

    const sql = createBunSqliteAdapter(":memory:");
    let releaseSlowQuery: (() => void) | undefined;
    let slowQueryStarted: (() => void) | undefined;
    const slowQueryGate = new Promise<void>((resolve) => {
      slowQueryStarted = resolve;
    });
    const slowSql: typeof sql = {
      ...sql,
      async all(query, params) {
        if (query.includes("FROM sync_ops")) {
          slowQueryStarted?.();
          await new Promise<void>((resolve) => {
            releaseSlowQuery = resolve;
          });
        }
        return sql.all(query, params);
      },
    };

    const hub = createVaultHub({
      sql: slowSql,
      hubIdentity: hubIdRes.value,
      listeners: [
        createNodeHttpListenerFactory({
          id: mustListenerId("drain-guard-node"),
          route: "loopback",
          hostname: "127.0.0.1",
          port: 0,
        }),
      ],
      crypto,
    });

    try {
      expect((await hub.start()).ok).toBe(true);
      const bound = hub.getBoundListeners()[0];
      if (bound === undefined) throw new Error("missing bound listener");
      const baseUrl = `http://${bound.address}:${bound.port}`;

      const session = await hub.createPairingSession(60_000);
      if (!session.ok) throw new Error("session failed");
      const qr = decodePairingQrPayload(session.value.qrPayload);
      if (!qr.ok) throw new Error("qr decode failed");
      const proof = signPairingProof(
        {
          qr: qr.value,
          verificationCode: session.value.verificationCode,
          candidateIdentity: peerIdRes.value,
          candidateLabel: "Non-Owner Peer",
        },
        crypto,
      );
      if (!proof.ok) throw new Error("proof failed");

      const peerClient = createHubHttpClient({
        baseUrl,
        identity: peerIdRes.value,
        route: "loopback",
        crypto,
      });
      expect((await peerClient.completePairing(proof.value)).ok).toBe(true);

      const nonOwnerPeers = await peerClient.listPeers();
      expect(nonOwnerPeers.ok).toBe(false);
      if (!nonOwnerPeers.ok) {
        expect(nonOwnerPeers.error.status).toBe(403);
        expect(nonOwnerPeers.error.code).toBe("owner-only");
      }

      const ownerClient = createHubHttpClient({
        baseUrl,
        identity: hubIdRes.value,
        route: "loopback",
        crypto,
      });
      const selfRevoke = await ownerClient.revokePeer(
        hubIdRes.value.deviceId,
        "self",
      );
      expect(selfRevoke.ok).toBe(false);
      if (!selfRevoke.ok) {
        expect(selfRevoke.error.status).toBe(409);
        expect(selfRevoke.error.code).toBe("cannot-revoke-active-hub");
      }

      const spoofWorkerId = parseWorkerId("worker-spoof-1");
      if (!spoofWorkerId.ok) throw new Error("worker id failed");
      const spoofedLease = await peerClient.workerLease({
        workerId: spoofWorkerId.value,
        deviceId: hubIdRes.value.deviceId,
        deviceClass: "desktop_apple_silicon",
        locality: "local",
        isOwnerDevice: true,
        capabilities: {
          stages: ["Transcribe"],
          providers: [
            {
              providerId: "local:whisper-cpp",
              locality: "local",
              stages: ["Transcribe"],
            },
          ],
        },
        leaseTtlMs: 30_000,
      });
      expect(spoofedLease.ok).toBe(false);
      if (!spoofedLease.ok) {
        expect(spoofedLease.error.status).toBe(403);
        expect(spoofedLease.error.code).toBe("device-id-mismatch");
      }

      const inFlightPromise = ownerClient.exchangeSyncOps([]);
      await slowQueryGate;

      const drainPromise = hub.drain("in-flight-drain-test", 2_000);
      expect(hub.getState().status).toBe("HubDraining");

      const rejectedDuringDrain = await ownerClient.health();
      expect(rejectedDuringDrain.ok).toBe(false);
      if (!rejectedDuringDrain.ok) {
        expect(rejectedDuringDrain.error.status).toBe(503);
        expect(rejectedDuringDrain.error.code).toBe("hub-not-active");
      }

      releaseSlowQuery?.();
      const [inFlightRes, drainRes] = await Promise.all([
        inFlightPromise,
        drainPromise,
      ]);
      expect(inFlightRes.ok).toBe(true);
      expect(drainRes.ok).toBe(true);
      if (drainRes.ok) {
        expect(drainRes.value.timedOut).toBe(false);
        expect(drainRes.value.closedListenerCount).toBe(1);
      }
      expect(hub.getState().status).toBe("ClientOnly");
      expect(hub.getBoundListeners().length).toBe(0);
    } finally {
      releaseSlowQuery?.();
      sql.close();
    }
  });

  test("enforces single-hub mutual exclusion across concurrent controllers sharing one SQLite DB and preserves queue epoch on failed activation [I2.5]", async () => {
    const crypto = createNodeEd25519CryptoAdapter();
    const id1Res = await generateDeviceIdentity(crypto);
    const id2Res = await generateDeviceIdentity(crypto);
    if (!id1Res.ok || !id2Res.ok) throw new Error("keygen failed");

    const sql = createBunSqliteAdapter(":memory:");
    try {
      const h1 = createVaultHub({
        sql,
        hubIdentity: id1Res.value,
        listeners: [
          createNodeHttpListenerFactory({
            id: mustListenerId("concurrent-1"),
            route: "loopback",
            hostname: "127.0.0.1",
            port: 0,
          }),
        ],
        crypto,
      });
      const h2 = createVaultHub({
        sql,
        hubIdentity: id2Res.value,
        listeners: [
          createNodeHttpListenerFactory({
            id: mustListenerId("concurrent-2"),
            route: "loopback",
            hostname: "127.0.0.1",
            port: 0,
          }),
        ],
        crypto,
      });

      const [r1, r2] = await Promise.all([h1.start(), h2.start()]);
      const winners = [
        { hub: h1, res: r1 },
        { hub: h2, res: r2 },
      ].filter((item) => item.res.ok);
      const losers = [
        { hub: h1, res: r1 },
        { hub: h2, res: r2 },
      ].filter((item) => !item.res.ok);

      expect(winners.length).toBe(1);
      expect(losers.length).toBe(1);

      const winner = winners[0];
      const loser = losers[0];
      expect(winner).toBeDefined();
      expect(loser).toBeDefined();
      if (winner === undefined || loser === undefined) return;

      expect(winner.hub.getState().status).toBe("HubActive");
      expect(winner.hub.getBoundListeners().length).toBe(1);
      expect(loser.hub.getState().status).toBe("ClientOnly");
      expect(loser.hub.getBoundListeners().length).toBe(0);
      if (!loser.res.ok) {
        expect(loser.res.error.kind).toBe("hub-already-active");
      }

      const drainWinner = await winner.hub.drain("handover", 2_000);
      expect(drainWinner.ok).toBe(true);

      const qBeforeFail = await winner.hub.getQueue().getState();
      expect(qBeforeFail.ok).toBe(true);
      if (qBeforeFail.ok) {
        expect(qBeforeFail.value.hubEpoch).toBe(1);
      }

      const failingAfterDrain = createVaultHub({
        sql,
        hubIdentity: id2Res.value,
        listeners: [
          {
            id: mustListenerId("fail-after-drain"),
            route: "loopback",
            async start() {
              return err({
                kind: "bind-failed",
                listenerId: mustListenerId("fail-after-drain"),
                address: "127.0.0.1",
                port: 8742,
                message: "EADDRINUSE",
              });
            },
          },
        ],
        crypto,
      });
      const failedStart = await failingAfterDrain.start();
      expect(failedStart.ok).toBe(false);
      if (!failedStart.ok) {
        expect(failedStart.error.kind).toBe("listener-bind-failed");
      }

      const qAfterFail = await winner.hub.getQueue().getState();
      expect(qAfterFail.ok).toBe(true);
      if (qAfterFail.ok) {
        expect(qAfterFail.value.hubEpoch).toBe(1);
      }

      const secondStart = await loser.hub.start();
      expect(secondStart.ok).toBe(true);
      if (secondStart.ok) {
        expect(Number(secondStart.value.epoch)).toBe(2);
      }
      await loser.hub.drain("cleanup", 2_000);
    } finally {
      sql.close();
    }
  });

  test("rolls back bound listeners and returns structured error when verifyVaultState rejects [I2.2]", async () => {
    const crypto = createNodeEd25519CryptoAdapter();
    const hubIdRes = await generateDeviceIdentity(crypto);
    if (!hubIdRes.ok) throw new Error("keygen failed");

    const sql = createBunSqliteAdapter(":memory:");
    const openedHandles: BoundListener[] = [];
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    const wrapFactory = (rawId: string): HubListenerFactory => {
      const inner = createBunHttpListenerFactory({
        id: mustListenerId(rawId),
        route: "loopback",
        hostname: "127.0.0.1",
        port: 0,
      });
      return {
        id: inner.id,
        route: inner.route,
        async start(handler) {
          const bound = await inner.start(handler);
          if (bound.ok) {
            openedHandles.push(bound.value);
          }
          return bound;
        },
      };
    };

    try {
      const hub = createVaultHub({
        sql,
        hubIdentity: hubIdRes.value,
        listeners: [wrapFactory("reject-one"), wrapFactory("reject-two")],
        crypto,
        async verifyVaultState() {
          throw new Error("vault read failure");
        },
      });

      const startRes = await hub.start();
      expect(startRes.ok).toBe(false);
      if (!startRes.ok) {
        expect(startRes.error.kind).toBe("vault-verification-failed");
      }
      expect(hub.getState().status).toBe("ClientOnly");
      expect(hub.getBoundListeners().length).toBe(0);
      expect(openedHandles.length).toBe(2);

      for (const handle of openedHandles) {
        const probe = Bun.serve({
          hostname: "127.0.0.1",
          port: handle.port,
          fetch() {
            return new Response("ok");
          },
        });
        await probe.stop(true);
      }

      const recoveryHub = createVaultHub({
        sql,
        hubIdentity: hubIdRes.value,
        listeners: [
          createBunHttpListenerFactory({
            id: mustListenerId("after-reject"),
            route: "loopback",
            hostname: "127.0.0.1",
            port: 0,
          }),
        ],
        crypto,
      });
      const recovered = await recoveryHub.start();
      expect(recovered.ok).toBe(true);
      if (recovered.ok) {
        await recoveryHub.drain("cleanup", 2_000);
      }

      await Bun.sleep(10);
      expect(unhandled.length).toBe(0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      for (const handle of openedHandles) {
        await handle.close(true);
      }
      sql.close();
    }
  });

  test("surfaces partial-listeners-open with failed IDs and causes when listener.close() rejects during rollback or drain [I2.2]", async () => {
    const crypto = createNodeEd25519CryptoAdapter();
    const hubIdRes = await generateDeviceIdentity(crypto);
    if (!hubIdRes.ok) throw new Error("keygen failed");

    const sqlRollback = createBunSqliteAdapter(":memory:");
    const realHandles: BoundListener[] = [];
    const oneId = mustListenerId("close-one");
    const twoId = mustListenerId("close-two");

    const makeListener = (
      id: typeof oneId,
      rejectClose: boolean,
    ): HubListenerFactory => {
      const inner = createBunHttpListenerFactory({
        id,
        route: "loopback",
        hostname: "127.0.0.1",
        port: 0,
      });
      return {
        id: inner.id,
        route: inner.route,
        async start(handler) {
          const bound = await inner.start(handler);
          if (!bound.ok) return bound;
          realHandles.push(bound.value);
          if (!rejectClose) return bound;
          return ok({
            ...bound.value,
            async close() {
              throw new Error("close failure");
            },
          });
        },
      };
    };

    try {
      const rollbackHub = createVaultHub({
        sql: sqlRollback,
        hubIdentity: hubIdRes.value,
        listeners: [makeListener(oneId, false), makeListener(twoId, true)],
        crypto,
        async verifyVaultState() {
          return err("invalid-vault");
        },
      });

      const startRes = await rollbackHub.start();
      expect(startRes.ok).toBe(false);
      if (!startRes.ok) {
        expect(startRes.error.kind).toBe("partial-listeners-open");
        if (startRes.error.kind === "partial-listeners-open") {
          expect(startRes.error.openListeners).toEqual([twoId]);
          expect(startRes.error.failures).toEqual([
            { listenerId: twoId, message: "close failure" },
          ]);
        }
      }
      expect(rollbackHub.getState().status).toBe("HubStarting");
      expect(rollbackHub.getBoundListeners().map((l) => l.id)).toEqual([twoId]);

      const sqlDrain = createBunSqliteAdapter(":memory:");
      const drainId = mustListenerId("drain-close-fail");
      try {
        const drainHub = createVaultHub({
          sql: sqlDrain,
          hubIdentity: hubIdRes.value,
          listeners: [makeListener(drainId, true)],
          crypto,
        });
        const started = await drainHub.start();
        expect(started.ok).toBe(true);

        const drained = await drainHub.drain("shutdown", 1_000);
        expect(drained.ok).toBe(false);
        if (!drained.ok) {
          expect(drained.error.kind).toBe("partial-listeners-open");
          if (drained.error.kind === "partial-listeners-open") {
            expect(drained.error.openListeners).toEqual([drainId]);
            expect(drained.error.failures).toEqual([
              { listenerId: drainId, message: "close failure" },
            ]);
          }
        }
        expect(drainHub.getState().status).toBe("HubDraining");
        expect(drainHub.getBoundListeners().map((l) => l.id)).toEqual([
          drainId,
        ]);
      } finally {
        sqlDrain.close();
      }
    } finally {
      for (const handle of realHandles) {
        await handle.close(true);
      }
      sqlRollback.close();
    }
  });

  test("isolates timed-out epoch-1 requests from epoch-2 in-flight drain accounting [I2.2, I2.5]", async () => {
    const crypto = createNodeEd25519CryptoAdapter();
    const hubIdRes = await generateDeviceIdentity(crypto);
    if (!hubIdRes.ok) throw new Error("keygen failed");

    const sql = createBunSqliteAdapter(":memory:");
    let resolveStarted1: (() => void) | undefined;
    let resolveStarted2: (() => void) | undefined;
    let releaseGate1: (() => void) | undefined;
    let releaseGate2: (() => void) | undefined;
    const started1 = new Promise<void>((resolve) => {
      resolveStarted1 = resolve;
    });
    const started2 = new Promise<void>((resolve) => {
      resolveStarted2 = resolve;
    });
    const gate1 = new Promise<void>((resolve) => {
      releaseGate1 = resolve;
    });
    const gate2 = new Promise<void>((resolve) => {
      releaseGate2 = resolve;
    });

    let syncQueryCount = 0;
    const slowSql: typeof sql = {
      ...sql,
      async all(query, params) {
        if (query.includes("FROM sync_ops")) {
          const callIndex = syncQueryCount++;
          if (callIndex === 0) {
            resolveStarted1?.();
            await gate1;
          } else if (callIndex === 1) {
            resolveStarted2?.();
            await gate2;
          }
        }
        return sql.all(query, params);
      },
    };

    const hub = createVaultHub({
      sql: slowSql,
      hubIdentity: hubIdRes.value,
      listeners: [
        createBunHttpListenerFactory({
          id: mustListenerId("activation-scope"),
          route: "loopback",
          hostname: "127.0.0.1",
          port: 0,
        }),
      ],
      crypto,
    });

    try {
      const start1 = await hub.start();
      expect(start1.ok).toBe(true);
      const bound1 = hub.getBoundListeners()[0];
      if (bound1 === undefined) throw new Error("missing epoch-1 listener");

      const client1 = createHubHttpClient({
        baseUrl: `http://127.0.0.1:${bound1.port}`,
        identity: hubIdRes.value,
        route: "loopback",
        crypto,
      });

      const req1 = client1.exchangeSyncOps([]).catch(() => undefined);
      await started1;

      const drain1 = await hub.drain("timeout", 10);
      expect(drain1.ok).toBe(true);
      if (drain1.ok) {
        expect(drain1.value.timedOut).toBe(true);
      }

      const start2 = await hub.start();
      expect(start2.ok).toBe(true);
      if (start2.ok) {
        expect(Number(start2.value.epoch)).toBe(2);
      }
      const bound2 = hub.getBoundListeners()[0];
      if (bound2 === undefined) throw new Error("missing epoch-2 listener");

      const client2 = createHubHttpClient({
        baseUrl: `http://127.0.0.1:${bound2.port}`,
        identity: hubIdRes.value,
        route: "loopback",
        crypto,
      });

      const req2 = client2.exchangeSyncOps([]);
      await started2;

      const stateBeforeOldSettle = hub.getState();
      expect(stateBeforeOldSettle.status).toBe("HubActive");
      if (stateBeforeOldSettle.status === "HubActive") {
        expect(stateBeforeOldSettle.inFlightRequests).toBe(1);
      }

      releaseGate1?.();
      await req1;
      await Bun.sleep(20);

      const stateAfterOldSettle = hub.getState();
      expect(stateAfterOldSettle.status).toBe("HubActive");
      if (stateAfterOldSettle.status === "HubActive") {
        expect(stateAfterOldSettle.inFlightRequests).toBe(1);
      }

      const drain2Promise = hub.drain("graceful", 2_000);
      await Bun.sleep(60);
      expect(hub.getState().status).toBe("HubDraining");
      releaseGate2?.();

      const [res2, drain2] = await Promise.all([req2, drain2Promise]);
      expect(res2.ok).toBe(true);
      expect(drain2.ok).toBe(true);
      if (drain2.ok) {
        expect(drain2.value.timedOut).toBe(false);
      }
    } finally {
      releaseGate1?.();
      releaseGate2?.();
      sql.close();
    }
  });

  test("enforces owner-only revocation, multi-worker device binding, atomic single-winner concurrent pairing, and does not revoke honest workers on drain timeout [I2.10, A4]", async () => {
    const crypto = createNodeEd25519CryptoAdapter();
    const hubIdRes = await generateDeviceIdentity(crypto);
    const peerARes = await generateDeviceIdentity(crypto);
    const peerBRes = await generateDeviceIdentity(crypto);
    const race1Res = await generateDeviceIdentity(crypto);
    const race2Res = await generateDeviceIdentity(crypto);
    const race3Res = await generateDeviceIdentity(crypto);
    if (
      !hubIdRes.ok ||
      !peerARes.ok ||
      !peerBRes.ok ||
      !race1Res.ok ||
      !race2Res.ok ||
      !race3Res.ok
    ) {
      throw new Error("keygen failed");
    }

    const sql = createBunSqliteAdapter(":memory:");
    let gateSlowLease = false;
    let resolveLeaseStarted: (() => void) | undefined;
    let releaseLeaseGate: (() => void) | undefined;
    const leaseStarted = new Promise<void>((resolve) => {
      resolveLeaseStarted = resolve;
    });
    const leaseGate = new Promise<void>((resolve) => {
      releaseLeaseGate = resolve;
    });

    const wrappedSql: typeof sql = {
      ...sql,
      async transaction(fn) {
        return sql.transaction(async (tx) => {
          const wrappedTx: typeof tx = {
            ...tx,
            async all(query, params) {
              if (gateSlowLease && query.includes("FROM queue_jobs")) {
                gateSlowLease = false;
                resolveLeaseStarted?.();
                await leaseGate;
              }
              return tx.all(query, params);
            },
          };
          return fn(wrappedTx);
        });
      },
    };

    const hub = createVaultHub({
      sql: wrappedSql,
      hubIdentity: hubIdRes.value,
      listeners: [
        createBunHttpListenerFactory({
          id: mustListenerId("sec-audit-http"),
          route: "loopback",
          hostname: "127.0.0.1",
          port: 0,
        }),
      ],
      crypto,
    });

    try {
      expect((await hub.start()).ok).toBe(true);
      const bound = hub.getBoundListeners()[0];
      if (bound === undefined) throw new Error("missing listener");
      const baseUrl = `http://127.0.0.1:${bound.port}`;

      const pairDevice = async (
        identity: typeof peerARes.value,
        label: string,
      ) => {
        const session = await hub.createPairingSession(60_000);
        if (!session.ok) throw new Error("session failed");
        const qr = decodePairingQrPayload(session.value.qrPayload);
        if (!qr.ok) throw new Error("qr failed");
        const proof = signPairingProof(
          {
            qr: qr.value,
            verificationCode: session.value.verificationCode,
            candidateIdentity: identity,
            candidateLabel: label,
          },
          crypto,
        );
        if (!proof.ok) throw new Error("sign failed");
        const client = createHubHttpClient({
          baseUrl,
          identity,
          route: "loopback",
          crypto,
        });
        expect((await client.completePairing(proof.value)).ok).toBe(true);
        return client;
      };

      const ownerClient = createHubHttpClient({
        baseUrl,
        identity: hubIdRes.value,
        route: "loopback",
        crypto,
      });
      const clientA = await pairDevice(peerARes.value, "Peer A");
      const clientB = await pairDevice(peerBRes.value, "Peer B");

      const nonOwnerRevoke = await clientA.revokePeer(
        peerBRes.value.deviceId,
        "unauthorized",
      );
      expect(nonOwnerRevoke.ok).toBe(false);
      if (!nonOwnerRevoke.ok) {
        expect(nonOwnerRevoke.error.status).toBe(403);
        expect(nonOwnerRevoke.error.code).toBe("owner-only");
      }
      expect((await clientB.health()).ok).toBe(true);

      const raceSession = await hub.createPairingSession(60_000);
      if (!raceSession.ok) throw new Error("race session failed");
      const raceQr = decodePairingQrPayload(raceSession.value.qrPayload);
      if (!raceQr.ok) throw new Error("race qr failed");
      const racers = [
        { identity: race1Res.value, label: "Racer 1" },
        { identity: race2Res.value, label: "Racer 2" },
        { identity: race3Res.value, label: "Racer 3" },
      ];
      const raceResults = await Promise.all(
        racers.map(async (racer) => {
          const proof = signPairingProof(
            {
              qr: raceQr.value,
              verificationCode: raceSession.value.verificationCode,
              candidateIdentity: racer.identity,
              candidateLabel: racer.label,
            },
            crypto,
          );
          if (!proof.ok) throw new Error("race sign failed");
          const c = createHubHttpClient({
            baseUrl,
            identity: racer.identity,
            route: "loopback",
            crypto,
          });
          return c.completePairing(proof.value);
        }),
      );
      expect(raceResults.filter((r) => r.ok).length).toBe(1);
      expect(
        raceResults.filter(
          (r) =>
            !r.ok &&
            r.error.status === 409 &&
            r.error.code === "session-replayed",
        ).length,
      ).toBe(2);

      const repo = hub.getRepository();
      const queue = hub.getQueue();
      expect(
        (
          await repo.createRecording({
            recordingId: "rec-sec-1",
            title: "Multi Worker Sec",
            source: "desktop_macos",
            policy: DEFAULT_RECORDING_POLICY,
            durationMs: 3_000,
            createdAtMs: 1_700_000_000_000,
          })
        ).ok,
      ).toBe(true);
      for (const jobId of ["job-sec-1", "job-sec-2", "job-sec-3"]) {
        expect(
          (
            await queue.enqueue(
              {
                jobId,
                recordingId: "rec-sec-1",
                stage: "Transcribe",
                policy: DEFAULT_RECORDING_POLICY,
                routing: { kind: "AnyEligible" },
                enqueuedAtMs: Date.now() - 1_000,
              },
              {
                stage: "Transcribe",
                recordingId: "rec-sec-1",
                tracks: [
                  {
                    trackRole: "local_mic",
                    audioPath: `/tmp/${jobId}.opus`,
                  },
                ],
              },
            )
          ).ok,
        ).toBe(true);
      }

      const w1Res = parseWorkerId("worker-a-1");
      const w2Res = parseWorkerId("worker-a-2");
      const wBRes = parseWorkerId("worker-b-1");
      if (!w1Res.ok || !w2Res.ok || !wBRes.ok) throw new Error("worker id");

      const makeReg = (
        workerId: typeof w1Res.value,
        deviceId: typeof peerARes.value.deviceId,
      ): WorkerRegistration => ({
        workerId,
        deviceId,
        deviceClass: "desktop_apple_silicon",
        locality: "local",
        isOwnerDevice: true,
        capabilities: {
          stages: ["Transcribe"],
          providers: [
            {
              providerId: "local:whisper-cpp",
              locality: "local",
              stages: ["Transcribe"],
            },
          ],
        },
        leaseTtlMs: 30_000,
      });

      const lease1 = await clientA.workerLease(
        makeReg(w1Res.value, peerARes.value.deviceId),
      );
      const lease2 = await clientA.workerLease(
        makeReg(w2Res.value, peerARes.value.deviceId),
      );
      if (
        !lease1.ok ||
        lease1.value.lease === null ||
        !lease2.ok ||
        lease2.value.lease === null
      ) {
        throw new Error("expected two leases for Peer A workers");
      }

      const hijackHb = await clientB.workerHeartbeat({
        jobId: lease1.value.lease.job.jobId,
        workerId: w1Res.value,
        epoch: lease1.value.lease.epoch,
        fencingToken: lease1.value.lease.fencingToken,
      });
      expect(hijackHb.ok).toBe(false);
      if (!hijackHb.ok) {
        expect(hijackHb.error.status).toBe(403);
        expect(hijackHb.error.code).toBe("lease-device-mismatch");
      }

      const revokeA = await ownerClient.revokePeer(
        peerARes.value.deviceId,
        "compromised",
      );
      expect(revokeA.ok).toBe(true);
      if (revokeA.ok) {
        expect(revokeA.value.releasedLeases).toBe(2);
      }

      for (const [wid, leased] of [
        [w1Res.value, lease1.value.lease],
        [w2Res.value, lease2.value.lease],
      ] as const) {
        const hb = await clientA.workerHeartbeat({
          jobId: leased.job.jobId,
          workerId: wid,
          epoch: leased.epoch,
          fencingToken: leased.fencingToken,
        });
        expect(hb.ok).toBe(false);
        if (!hb.ok) expect(hb.error.code).toBe("peer-revoked");

        const fail = await clientA.workerFail({
          jobId: leased.job.jobId,
          workerId: wid,
          epoch: leased.epoch,
          fencingToken: leased.fencingToken,
          reason: "stage-failed:timeout",
        });
        expect(fail.ok).toBe(false);
        if (!fail.ok) expect(fail.error.code).toBe("peer-revoked");
      }

      gateSlowLease = true;
      const slowLeasePromise = clientB
        .workerLease(makeReg(wBRes.value, peerBRes.value.deviceId))
        .catch(() => undefined);
      await leaseStarted;

      const drainTimedOutPromise = hub.drain("timeout-during-lease", 10);
      await Bun.sleep(30);
      releaseLeaseGate?.();
      const drainTimedOut = await drainTimedOutPromise;
      expect(drainTimedOut.ok).toBe(true);
      if (drainTimedOut.ok) {
        expect(drainTimedOut.value.timedOut).toBe(true);
      }
      await slowLeasePromise;
      await Bun.sleep(20);

      const restarted = await hub.start();
      expect(restarted.ok).toBe(true);
      const bound2 = hub.getBoundListeners()[0];
      if (bound2 === undefined) throw new Error("missing restarted listener");
      const clientB2 = createHubHttpClient({
        baseUrl: `http://127.0.0.1:${bound2.port}`,
        identity: peerBRes.value,
        route: "loopback",
        crypto,
      });
      const peerBStillPaired = await clientB2.health();
      expect(peerBStillPaired.ok).toBe(true);

      await hub.drain("done", 2_000);
    } finally {
      releaseLeaseGate?.();
      sql.close();
    }
  });

  test("allows atomic takeover on expired lease or dead same-host PID, renews lease heartbeat while active, and blocks live rivals [I2.5]", async () => {
    const crypto = createNodeEd25519CryptoAdapter();
    const id1Res = await generateDeviceIdentity(crypto);
    const id2Res = await generateDeviceIdentity(crypto);
    if (!id1Res.ok || !id2Res.ok) throw new Error("keygen failed");

    const sqlExpiry = createBunSqliteAdapter(":memory:");
    let clock = 10_000;
    const hub1 = createVaultHub({
      sql: sqlExpiry,
      hubIdentity: id1Res.value,
      listeners: [
        createBunHttpListenerFactory({
          id: mustListenerId("lease-exp-1"),
          route: "loopback",
          hostname: "127.0.0.1",
          port: 0,
        }),
      ],
      crypto,
      nowMs: () => clock,
      leaseTtlMs: 5_000,
      heartbeatIntervalMs: 60_000,
      ownerPid: 11_111,
      ownerHostId: "host-alpha",
      isProcessAlive: () => true,
    });
    const hub2 = createVaultHub({
      sql: sqlExpiry,
      hubIdentity: id2Res.value,
      listeners: [
        createBunHttpListenerFactory({
          id: mustListenerId("lease-exp-2"),
          route: "loopback",
          hostname: "127.0.0.1",
          port: 0,
        }),
      ],
      crypto,
      nowMs: () => clock,
      leaseTtlMs: 5_000,
      heartbeatIntervalMs: 60_000,
      ownerPid: 22_222,
      ownerHostId: "host-beta",
      isProcessAlive: () => true,
    });

    try {
      const s1 = await hub1.start();
      expect(s1.ok).toBe(true);

      const meta1 = await sqlExpiry.get(
        `SELECT active_state, lease_expires_at_ms, owner_pid, owner_host_id FROM hub_meta WHERE singleton = 1`,
      );
      expect(meta1.ok).toBe(true);
      if (meta1.ok) {
        expect(meta1.value).toEqual({
          active_state: "HubActive",
          lease_expires_at_ms: 15_000,
          owner_pid: 11_111,
          owner_host_id: "host-alpha",
        });
      }

      clock = 14_999;
      const liveBlocked = await hub2.start();
      expect(liveBlocked.ok).toBe(false);
      if (!liveBlocked.ok) {
        expect(liveBlocked.error.kind).toBe("hub-already-active");
      }

      clock = 15_000;
      const expiredTakeover = await hub2.start();
      expect(expiredTakeover.ok).toBe(true);
      if (expiredTakeover.ok) {
        expect(Number(expiredTakeover.value.epoch)).toBe(2);
      }
      expect((await hub2.drain("done", 2_000)).ok).toBe(true);
    } finally {
      for (const listener of hub1.getBoundListeners()) {
        await listener.close(true);
      }
      for (const listener of hub2.getBoundListeners()) {
        await listener.close(true);
      }
      sqlExpiry.close();
    }

    const sqlPid = createBunSqliteAdapter(":memory:");
    const pidClock = 20_000;
    const hubA = createVaultHub({
      sql: sqlPid,
      hubIdentity: id1Res.value,
      listeners: [
        createBunHttpListenerFactory({
          id: mustListenerId("lease-pid-a"),
          route: "loopback",
          hostname: "127.0.0.1",
          port: 0,
        }),
      ],
      crypto,
      nowMs: () => pidClock,
      leaseTtlMs: 60_000,
      heartbeatIntervalMs: 60_000,
      ownerPid: 33_333,
      ownerHostId: "host-same",
      isProcessAlive: () => true,
    });
    const hubOtherHost = createVaultHub({
      sql: sqlPid,
      hubIdentity: id2Res.value,
      listeners: [
        createBunHttpListenerFactory({
          id: mustListenerId("lease-pid-other"),
          route: "loopback",
          hostname: "127.0.0.1",
          port: 0,
        }),
      ],
      crypto,
      nowMs: () => pidClock + 1_000,
      leaseTtlMs: 60_000,
      heartbeatIntervalMs: 60_000,
      ownerPid: 44_444,
      ownerHostId: "host-different",
      isProcessAlive: () => false,
    });
    const hubSameHost = createVaultHub({
      sql: sqlPid,
      hubIdentity: id2Res.value,
      listeners: [
        createBunHttpListenerFactory({
          id: mustListenerId("lease-pid-same"),
          route: "loopback",
          hostname: "127.0.0.1",
          port: 0,
        }),
      ],
      crypto,
      nowMs: () => pidClock + 1_000,
      leaseTtlMs: 60_000,
      heartbeatIntervalMs: 60_000,
      ownerPid: 44_444,
      ownerHostId: "host-same",
      isProcessAlive: (pid) => pid !== 33_333,
    });

    try {
      expect((await hubA.start()).ok).toBe(true);

      const otherHostRes = await hubOtherHost.start();
      expect(otherHostRes.ok).toBe(false);
      if (!otherHostRes.ok) {
        expect(otherHostRes.error.kind).toBe("hub-already-active");
      }

      const sameHostRes = await hubSameHost.start();
      expect(sameHostRes.ok).toBe(true);
      if (sameHostRes.ok) {
        expect(Number(sameHostRes.value.epoch)).toBe(2);
      }
      expect((await hubSameHost.drain("done", 2_000)).ok).toBe(true);
    } finally {
      for (const listener of hubA.getBoundListeners()) {
        await listener.close(true);
      }
      for (const listener of hubSameHost.getBoundListeners()) {
        await listener.close(true);
      }
      sqlPid.close();
    }

    const sqlHb = createBunSqliteAdapter(":memory:");
    const hubHb = createVaultHub({
      sql: sqlHb,
      hubIdentity: id1Res.value,
      listeners: [
        createBunHttpListenerFactory({
          id: mustListenerId("lease-hb"),
          route: "loopback",
          hostname: "127.0.0.1",
          port: 0,
        }),
      ],
      crypto,
      leaseTtlMs: 250,
      heartbeatIntervalMs: 30,
    });
    try {
      expect((await hubHb.start()).ok).toBe(true);
      const beforeRow = await sqlHb.get(
        `SELECT lease_expires_at_ms FROM hub_meta WHERE singleton = 1`,
      );
      expect(beforeRow.ok).toBe(true);
      const initialExpiry =
        beforeRow.ok &&
        typeof beforeRow.value?.["lease_expires_at_ms"] === "number"
          ? beforeRow.value["lease_expires_at_ms"]
          : 0;
      expect(initialExpiry).toBeGreaterThan(0);

      await Bun.sleep(100);

      const afterRow = await sqlHb.get(
        `SELECT lease_expires_at_ms FROM hub_meta WHERE singleton = 1`,
      );
      expect(afterRow.ok).toBe(true);
      const renewedExpiry =
        afterRow.ok &&
        typeof afterRow.value?.["lease_expires_at_ms"] === "number"
          ? afterRow.value["lease_expires_at_ms"]
          : 0;
      expect(renewedExpiry).toBeGreaterThan(initialExpiry);

      expect((await hubHb.drain("stop-hb", 2_000)).ok).toBe(true);
      await Bun.sleep(80);
      const clearedRow = await sqlHb.get(
        `SELECT active_state, lease_expires_at_ms, owner_pid, owner_host_id FROM hub_meta WHERE singleton = 1`,
      );
      expect(clearedRow).toEqual({
        ok: true,
        value: {
          active_state: "ClientOnly",
          lease_expires_at_ms: null,
          owner_pid: null,
          owner_host_id: null,
        },
      });
    } finally {
      for (const listener of hubHb.getBoundListeners()) {
        await listener.close(true);
      }
      sqlHb.close();
    }
  });

  test("commits HubActive and advances queue fencing epoch atomically inside one SQLite transaction [I2.2, I2.5]", async () => {
    const crypto = createNodeEd25519CryptoAdapter();
    const idRes = await generateDeviceIdentity(crypto);
    const workerIdRes = parseWorkerId("worker-atomic-1");
    if (!idRes.ok || !workerIdRes.ok) throw new Error("setup failed");

    const sql = createBunSqliteAdapter(":memory:");
    const makeHub = (listenerName: string) =>
      createVaultHub({
        sql,
        hubIdentity: idRes.value,
        listeners: [
          createBunHttpListenerFactory({
            id: mustListenerId(listenerName),
            route: "loopback",
            hostname: "127.0.0.1",
            port: 0,
          }),
        ],
        crypto,
      });

    try {
      const hub1 = makeHub("atomic-1");
      expect((await hub1.start()).ok).toBe(true);

      expect(
        (
          await hub1.getRepository().createRecording({
            recordingId: "rec-atomic-1",
            title: "Atomic Epoch Commit",
            source: "desktop_macos",
            policy: DEFAULT_RECORDING_POLICY,
            durationMs: 3_000,
            createdAtMs: 1_700_000_000_000,
          })
        ).ok,
      ).toBe(true);

      expect(
        (
          await hub1.getQueue().enqueue(
            {
              jobId: "job-atomic-1",
              recordingId: "rec-atomic-1",
              stage: "Transcribe",
              policy: DEFAULT_RECORDING_POLICY,
              routing: { kind: "AnyEligible" },
              enqueuedAtMs: 1_700_000_000_000,
            },
            {
              stage: "Transcribe",
              recordingId: "rec-atomic-1",
              tracks: [
                {
                  trackRole: "local_mic",
                  audioPath: "/tmp/atomic-1.opus",
                },
              ],
            },
          )
        ).ok,
      ).toBe(true);

      const leased = await hub1.getQueue().leaseNext(
        {
          workerId: workerIdRes.value,
          deviceId: idRes.value.deviceId,
          deviceClass: "desktop_apple_silicon",
          locality: "local",
          isOwnerDevice: true,
          capabilities: {
            stages: ["Transcribe"],
            providers: [
              {
                providerId: "local:whisper-cpp",
                locality: "local",
                stages: ["Transcribe"],
              },
            ],
          },
          leaseTtlMs: 30_000,
        },
        1_700_000_001_000,
      );
      expect(leased.ok).toBe(true);
      if (!leased.ok || leased.value === undefined) {
        throw new Error("expected lease");
      }
      expect(leased.value.epoch).toBe(1);
      expect(leased.value.fencingToken).toBe(1);

      expect((await hub1.drain("handover", 2_000)).ok).toBe(true);

      expect(
        (
          await sql.exec(`
            CREATE TRIGGER abort_hub_active_commit
            BEFORE UPDATE ON hub_meta
            WHEN NEW.active_state = 'HubActive'
            BEGIN
              SELECT RAISE(ABORT, 'injected hub_meta HubActive commit failure');
            END;
          `)
        ).ok,
      ).toBe(true);

      const hub2 = makeHub("atomic-2");
      const failedHubCommit = await hub2.start();
      expect(failedHubCommit.ok).toBe(false);
      if (!failedHubCommit.ok) {
        expect(failedHubCommit.error.kind).toBe("storage-init-failed");
      }
      expect(hub2.getState().status).toBe("ClientOnly");
      expect(hub2.getBoundListeners().length).toBe(0);

      const queueAfterHubAbort = await hub2.getQueue().getState();
      expect(queueAfterHubAbort.ok).toBe(true);
      if (queueAfterHubAbort.ok) {
        expect(queueAfterHubAbort.value.hubEpoch).toBe(1);
        expect(
          queueAfterHubAbort.value.jobs["job-atomic-1"]?.state.status,
        ).toBe("Leased");
      }

      expect((await sql.exec(`DROP TRIGGER abort_hub_active_commit;`)).ok).toBe(
        true,
      );
      expect(
        (
          await sql.exec(`
            CREATE TRIGGER abort_queue_epoch_commit
            BEFORE UPDATE ON queue_meta
            WHEN NEW.hub_epoch > OLD.hub_epoch
            BEGIN
              SELECT RAISE(ABORT, 'injected queue_meta epoch advance failure');
            END;
          `)
        ).ok,
      ).toBe(true);

      const hub3 = makeHub("atomic-3");
      const failedQueueCommit = await hub3.start();
      expect(failedQueueCommit.ok).toBe(false);
      if (!failedQueueCommit.ok) {
        expect(failedQueueCommit.error.kind).toBe("storage-init-failed");
      }
      expect(hub3.getState().status).toBe("ClientOnly");
      expect(hub3.getBoundListeners().length).toBe(0);

      const metaAfterQueueAbort = await sql.get(
        `SELECT active_state, last_epoch FROM hub_meta WHERE singleton = 1`,
      );
      expect(metaAfterQueueAbort).toEqual({
        ok: true,
        value: { active_state: "ClientOnly", last_epoch: 1 },
      });

      const queueAfterQueueAbort = await hub3.getQueue().getState();
      expect(queueAfterQueueAbort.ok).toBe(true);
      if (queueAfterQueueAbort.ok) {
        expect(queueAfterQueueAbort.value.hubEpoch).toBe(1);
        expect(
          queueAfterQueueAbort.value.jobs["job-atomic-1"]?.state.status,
        ).toBe("Leased");
      }

      expect(
        (await sql.exec(`DROP TRIGGER abort_queue_epoch_commit;`)).ok,
      ).toBe(true);

      const hub4 = makeHub("atomic-4");
      const recovered = await hub4.start();
      expect(recovered.ok).toBe(true);
      if (recovered.ok) {
        expect(Number(recovered.value.epoch)).toBe(2);
      }

      const queueAfterCommit = await hub4.getQueue().getState();
      expect(queueAfterCommit.ok).toBe(true);
      if (queueAfterCommit.ok) {
        expect(queueAfterCommit.value.hubEpoch).toBe(2);
        expect(queueAfterCommit.value.jobs["job-atomic-1"]?.state).toEqual({
          status: "Queued",
          lastFencingToken: 1,
        });
      }

      expect((await hub4.drain("cleanup", 2_000)).ok).toBe(true);
    } finally {
      sql.close();
    }
  });

  test("surfaces SQLite storage-error when releasing hub_meta lease fails on drain or rollback and recovers on retry [I2.2, I2.5]", async () => {
    const crypto = createNodeEd25519CryptoAdapter();
    const idRes = await generateDeviceIdentity(crypto);
    if (!idRes.ok) throw new Error("keygen failed");

    const sqlDrain = createBunSqliteAdapter(":memory:");
    try {
      const hub = createVaultHub({
        sql: sqlDrain,
        hubIdentity: idRes.value,
        listeners: [
          createBunHttpListenerFactory({
            id: mustListenerId("release-err-drain"),
            route: "loopback",
            hostname: "127.0.0.1",
            port: 0,
          }),
        ],
        crypto,
      });

      expect((await hub.start()).ok).toBe(true);

      expect(
        (
          await sqlDrain.exec(`
            CREATE TRIGGER abort_client_only_release
            BEFORE UPDATE ON hub_meta
            WHEN NEW.active_state = 'ClientOnly'
            BEGIN
              SELECT RAISE(ABORT, 'injected hub_meta ClientOnly release failure');
            END;
          `)
        ).ok,
      ).toBe(true);

      const failedDrain = await hub.drain("shutdown", 2_000);
      expect(failedDrain.ok).toBe(false);
      if (!failedDrain.ok) {
        expect(failedDrain.error.kind).toBe("storage-error");
        if (failedDrain.error.kind === "storage-error") {
          expect(failedDrain.error.message).toContain(
            "injected hub_meta ClientOnly release failure",
          );
        }
      }
      expect(hub.getState().status).toBe("HubDraining");
      expect(hub.getBoundListeners().length).toBe(0);

      expect(
        (await sqlDrain.exec(`DROP TRIGGER abort_client_only_release;`)).ok,
      ).toBe(true);

      const retriedDrain = await hub.drain("retry-release", 2_000);
      expect(retriedDrain.ok).toBe(true);
      expect(hub.getState().status).toBe("ClientOnly");

      const metaAfterRetry = await sqlDrain.get(
        `SELECT active_state, active_controller_id FROM hub_meta WHERE singleton = 1`,
      );
      expect(metaAfterRetry).toEqual({
        ok: true,
        value: { active_state: "ClientOnly", active_controller_id: null },
      });

      const restarted = await hub.start();
      expect(restarted.ok).toBe(true);
      if (restarted.ok) {
        expect(Number(restarted.value.epoch)).toBe(2);
      }
      expect((await hub.drain("done", 2_000)).ok).toBe(true);
    } finally {
      sqlDrain.close();
    }

    const sqlRollback = createBunSqliteAdapter(":memory:");
    try {
      const hubRb = createVaultHub({
        sql: sqlRollback,
        hubIdentity: idRes.value,
        listeners: [
          createBunHttpListenerFactory({
            id: mustListenerId("release-err-rb"),
            route: "loopback",
            hostname: "127.0.0.1",
            port: 0,
          }),
        ],
        crypto,
        async verifyVaultState() {
          const trig = await sqlRollback.exec(`
            CREATE TRIGGER abort_rb_release
            BEFORE UPDATE ON hub_meta
            WHEN NEW.active_state = 'ClientOnly'
            BEGIN
              SELECT RAISE(ABORT, 'injected rollback release failure');
            END;
          `);
          if (!trig.ok) throw new Error(trig.error.message);
          return err("vault-check-failed");
        },
      });

      const failedStart = await hubRb.start();
      expect(failedStart.ok).toBe(false);
      if (!failedStart.ok) {
        expect(failedStart.error.kind).toBe("storage-error");
        if (failedStart.error.kind === "storage-error") {
          expect(failedStart.error.message).toContain(
            "injected rollback release failure",
          );
          expect(failedStart.error.triggerFailure).toEqual({
            kind: "vault-verification-failed",
            message: "vault-check-failed",
          });
        }
      }
      expect(hubRb.getState().status).toBe("HubStarting");
      expect(hubRb.getBoundListeners().length).toBe(0);

      expect(
        (await sqlRollback.exec(`DROP TRIGGER abort_rb_release;`)).ok,
      ).toBe(true);

      const retriedRbCleanup = await hubRb.drain("retry-rb-release", 2_000);
      expect(retriedRbCleanup.ok).toBe(true);
      expect(hubRb.getState().status).toBe("ClientOnly");

      const freshHub = createVaultHub({
        sql: sqlRollback,
        hubIdentity: idRes.value,
        listeners: [
          createBunHttpListenerFactory({
            id: mustListenerId("release-err-rb-next"),
            route: "loopback",
            hostname: "127.0.0.1",
            port: 0,
          }),
        ],
        crypto,
      });
      const recoveredStart = await freshHub.start();
      expect(recoveredStart.ok).toBe(true);
      if (recoveredStart.ok) {
        expect((await freshHub.drain("cleanup", 2_000)).ok).toBe(true);
      }
    } finally {
      sqlRollback.close();
    }
  });

  test("retries closing remaining open listeners via drain() after rollback or drain close failure and allows clean restart [I2.2]", async () => {
    const crypto = createNodeEd25519CryptoAdapter();
    const idRes = await generateDeviceIdentity(crypto);
    if (!idRes.ok) throw new Error("keygen failed");

    const realHandles: BoundListener[] = [];
    const makeFlakyCloseListener = (
      id: ReturnType<typeof mustListenerId>,
      failAttempts: number,
    ): {
      readonly factory: HubListenerFactory;
      readonly getCloseCalls: () => number;
      readonly getBoundPort: () => number;
    } => {
      const inner = createBunHttpListenerFactory({
        id,
        route: "loopback",
        hostname: "127.0.0.1",
        port: 0,
      });
      let closeCalls = 0;
      let boundPort = 0;
      return {
        getCloseCalls: () => closeCalls,
        getBoundPort: () => boundPort,
        factory: {
          id: inner.id,
          route: inner.route,
          async start(handler) {
            const bound = await inner.start(handler);
            if (!bound.ok) return bound;
            realHandles.push(bound.value);
            boundPort = bound.value.port;
            let failuresRemaining = failAttempts;
            return ok({
              ...bound.value,
              async close(force) {
                closeCalls += 1;
                if (failuresRemaining > 0) {
                  failuresRemaining -= 1;
                  throw new Error(`transient close error ${closeCalls}`);
                }
                await bound.value.close(force);
              },
            });
          },
        },
      };
    };

    const sqlRollback = createBunSqliteAdapter(":memory:");
    try {
      const oneId = mustListenerId("retry-rb-one");
      const twoId = mustListenerId("retry-rb-two");
      const listenerOne = makeFlakyCloseListener(oneId, 0);
      const listenerTwo = makeFlakyCloseListener(twoId, 1);
      let failVerify = true;

      const hubRb = createVaultHub({
        sql: sqlRollback,
        hubIdentity: idRes.value,
        listeners: [listenerOne.factory, listenerTwo.factory],
        crypto,
        async verifyVaultState() {
          if (failVerify) {
            failVerify = false;
            return err("transient-vault-error");
          }
          return ok(undefined);
        },
      });

      const failedStart = await hubRb.start();
      expect(failedStart.ok).toBe(false);
      if (!failedStart.ok) {
        expect(failedStart.error.kind).toBe("partial-listeners-open");
        if (failedStart.error.kind === "partial-listeners-open") {
          expect(failedStart.error.openListeners).toEqual([twoId]);
        }
      }
      expect(hubRb.getState().status).toBe("HubStarting");
      expect(hubRb.getBoundListeners().map((l) => l.id)).toEqual([twoId]);
      expect(listenerTwo.getCloseCalls()).toBe(1);

      const retriedRb = await hubRb.drain("retry-rollback", 2_000);
      expect(retriedRb.ok).toBe(true);
      if (retriedRb.ok) {
        expect(retriedRb.value.closedListenerCount).toBe(1);
        expect(retriedRb.value.timedOut).toBe(false);
      }
      expect(listenerTwo.getCloseCalls()).toBe(2);
      expect(hubRb.getState().status).toBe("ClientOnly");
      expect(hubRb.getBoundListeners().length).toBe(0);

      let rbPortClosed = false;
      try {
        await fetch(`http://127.0.0.1:${listenerTwo.getBoundPort()}/v1/health`);
      } catch {
        rbPortClosed = true;
      }
      expect(rbPortClosed).toBe(true);

      const restartedAfterRb = await hubRb.start();
      expect(restartedAfterRb.ok).toBe(true);
      if (restartedAfterRb.ok) {
        expect(Number(restartedAfterRb.value.epoch)).toBe(2);
      }
      const cleanDrainAfterRb = await hubRb.drain("finish", 2_000);
      expect(cleanDrainAfterRb.ok).toBe(false);
      const cleanDrainAfterRbRetry = await hubRb.drain("finish-retry", 2_000);
      expect(cleanDrainAfterRbRetry.ok).toBe(true);
      expect(hubRb.getState().status).toBe("ClientOnly");
    } finally {
      sqlRollback.close();
    }

    const sqlDrain = createBunSqliteAdapter(":memory:");
    try {
      const drainId = mustListenerId("retry-drain-one");
      const listenerDrain = makeFlakyCloseListener(drainId, 1);
      const hubDrain = createVaultHub({
        sql: sqlDrain,
        hubIdentity: idRes.value,
        listeners: [listenerDrain.factory],
        crypto,
      });

      expect((await hubDrain.start()).ok).toBe(true);

      const firstDrain = await hubDrain.drain("attempt-1", 2_000);
      expect(firstDrain.ok).toBe(false);
      if (!firstDrain.ok) {
        expect(firstDrain.error.kind).toBe("partial-listeners-open");
        if (firstDrain.error.kind === "partial-listeners-open") {
          expect(firstDrain.error.openListeners).toEqual([drainId]);
        }
      }
      expect(hubDrain.getState().status).toBe("HubDraining");
      expect(hubDrain.getBoundListeners().map((l) => l.id)).toEqual([drainId]);
      expect(listenerDrain.getCloseCalls()).toBe(1);

      const portBeforeRetry = listenerDrain.getBoundPort();
      const stillOpenRes = await fetch(
        `http://127.0.0.1:${portBeforeRetry}/v1/health`,
      );
      expect(stillOpenRes.status).toBe(503);

      const secondDrain = await hubDrain.drain("attempt-2", 2_000);
      expect(secondDrain.ok).toBe(true);
      if (secondDrain.ok) {
        expect(secondDrain.value.closedListenerCount).toBe(1);
        expect(secondDrain.value.timedOut).toBe(false);
      }
      expect(listenerDrain.getCloseCalls()).toBe(2);
      expect(hubDrain.getState().status).toBe("ClientOnly");
      expect(hubDrain.getBoundListeners().length).toBe(0);

      let drainPortClosed = false;
      try {
        await fetch(`http://127.0.0.1:${portBeforeRetry}/v1/health`);
      } catch {
        drainPortClosed = true;
      }
      expect(drainPortClosed).toBe(true);

      const restarted = await hubDrain.start();
      expect(restarted.ok).toBe(true);
      if (restarted.ok) {
        expect(Number(restarted.value.epoch)).toBe(2);
      }
      expect((await hubDrain.drain("cleanup-1", 2_000)).ok).toBe(false);
      expect((await hubDrain.drain("cleanup-2", 2_000)).ok).toBe(true);
    } finally {
      for (const handle of realHandles) {
        await handle.close(true);
      }
      sqlDrain.close();
    }
  });

  test("fences stale epoch-1 controller immediately when epoch 2 takes over, rejects /v1/sync/ops and mutating routes with 503, closes listener and preserves epoch 2 hub_meta [I2.5]", async () => {
    const crypto = createNodeEd25519CryptoAdapter();
    const id1Res = await generateDeviceIdentity(crypto);
    const id2Res = await generateDeviceIdentity(crypto);
    const peerRes = await generateDeviceIdentity(crypto);
    const candidateRes = await generateDeviceIdentity(crypto);
    if (!id1Res.ok || !id2Res.ok || !peerRes.ok || !candidateRes.ok) {
      throw new Error("keygen failed");
    }

    const waitUntil = async (
      predicate: () => boolean,
      timeoutMs = 1_500,
    ): Promise<boolean> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (predicate()) return true;
        await Bun.sleep(10);
      }
      return predicate();
    };

    const sql = createBunSqliteAdapter(":memory:");
    let clock = 10_000;
    let tempSeq = 0;
    const blobStore = createBlobStore({
      fs: createInMemoryBlobFs(),
      hash: crypto,
      nextTempName: () => `fence-blob-${++tempSeq}`,
    });

    const hub1 = createVaultHub({
      sql,
      hubIdentity: id1Res.value,
      listeners: [
        createBunHttpListenerFactory({
          id: mustListenerId("fence-epoch1-sync"),
          route: "loopback",
          hostname: "127.0.0.1",
          port: 0,
        }),
      ],
      crypto,
      blobStore,
      nowMs: () => clock,
      leaseTtlMs: 5_000,
      heartbeatIntervalMs: 60_000,
      ownerPid: 11_111,
      ownerHostId: "host-alpha",
      isProcessAlive: () => true,
    });
    const hub2 = createVaultHub({
      sql,
      hubIdentity: id2Res.value,
      listeners: [
        createBunHttpListenerFactory({
          id: mustListenerId("fence-epoch2-sync"),
          route: "loopback",
          hostname: "127.0.0.1",
          port: 0,
        }),
      ],
      crypto,
      blobStore,
      nowMs: () => clock,
      leaseTtlMs: 5_000,
      heartbeatIntervalMs: 60_000,
      ownerPid: 22_222,
      ownerHostId: "host-beta",
      isProcessAlive: () => true,
    });

    try {
      const start1 = await hub1.start();
      expect(start1.ok).toBe(true);
      const bound1 = hub1.getBoundListeners()[0];
      if (bound1 === undefined) throw new Error("missing hub1 listener");
      const hub1Url = `http://127.0.0.1:${bound1.port}`;

      clock = 15_000;
      const start2 = await hub2.start();
      expect(start2.ok).toBe(true);
      if (start2.ok) {
        expect(Number(start2.value.epoch)).toBe(2);
      }

      const epoch2MetaBefore = await sql.get(
        `SELECT hub_device_id, active_controller_id, active_state, active_epoch, lease_expires_at_ms
         FROM hub_meta WHERE singleton = 1`,
      );
      expect(epoch2MetaBefore.ok).toBe(true);
      if (!epoch2MetaBefore.ok || epoch2MetaBefore.value === undefined) {
        throw new Error("missing epoch2 hub_meta");
      }

      const opIdRes = makeOpId(id1Res.value.deviceId, 1);
      const hlcRes = createHlc(id1Res.value.deviceId, clock, 0);
      if (!opIdRes.ok || !hlcRes.ok) throw new Error("op build failed");
      const staleOp: SyncOp = {
        kind: "CreateRecording",
        opId: opIdRes.value,
        hlc: hlcRes.value,
        deps: [],
        recordingId: "rec-stale-epoch1",
        title: "Stale Write Must Fail",
        source: "desktop_macos",
        policy: DEFAULT_RECORDING_POLICY,
        durationMs: 1_000,
        createdAtMs: clock,
      };

      const staleClient = createHubHttpClient({
        baseUrl: hub1Url,
        identity: id1Res.value,
        route: "loopback",
        crypto,
        nowMs: () => clock,
      });

      const staleSyncRes = await staleClient.exchangeSyncOps([staleOp]);
      expect(staleSyncRes.ok).toBe(false);
      if (!staleSyncRes.ok) {
        expect(staleSyncRes.error.status).toBe(503);
        expect(staleSyncRes.error.code).toBe("hub-lease-lost");
      }

      const syncCount = await sql.get(`SELECT COUNT(*) AS count FROM sync_ops`);
      expect(syncCount).toEqual({ ok: true, value: { count: 0 } });

      const deactivated = await waitUntil(
        () =>
          hub1.getState().status === "ClientOnly" &&
          hub1.getBoundListeners().length === 0,
      );
      expect(deactivated).toBe(true);
      expect(hub1.getState().status).toBe("ClientOnly");
      expect(hub1.getBoundListeners().length).toBe(0);

      let hub1PortClosed = false;
      try {
        await fetch(`${hub1Url}/v1/health`);
      } catch {
        hub1PortClosed = true;
      }
      expect(hub1PortClosed).toBe(true);

      const epoch2MetaAfter = await sql.get(
        `SELECT hub_device_id, active_controller_id, active_state, active_epoch, lease_expires_at_ms
         FROM hub_meta WHERE singleton = 1`,
      );
      expect(epoch2MetaAfter).toEqual(epoch2MetaBefore);
      expect((await hub2.drain("cleanup-epoch2", 2_000)).ok).toBe(true);
    } finally {
      for (const l of hub1.getBoundListeners()) await l.close(true);
      for (const l of hub2.getBoundListeners()) await l.close(true);
      sql.close();
    }

    const mutClock = 20_000;
    const blobBytes = new TextEncoder().encode("stale-blob-bytes");
    const blobIdHex = await crypto.sha256Hex([blobBytes]);
    const workerIdRes = parseWorkerId("worker-stale-fence");
    if (!workerIdRes.ok) throw new Error("worker id parse failed");

    const runMutationCase = async (
      name: string,
      action: (ctx: {
        readonly hub: ReturnType<typeof createVaultHub>;
        readonly sql: ReturnType<typeof createBunSqliteAdapter>;
        readonly baseUrl: string;
        readonly ownerClient: ReturnType<typeof createHubHttpClient>;
        readonly pairProof: ReturnType<typeof signPairingProof>;
      }) => Promise<void>,
    ): Promise<void> => {
      const mutSql = createBunSqliteAdapter(":memory:");
      let localClock = mutClock;
      const mutBlobStore = createBlobStore({
        fs: createInMemoryBlobFs(),
        hash: crypto,
        nextTempName: () => `mut-${name}-${++tempSeq}`,
      });
      const h = createVaultHub({
        sql: mutSql,
        hubIdentity: id1Res.value,
        listeners: [
          createBunHttpListenerFactory({
            id: mustListenerId(`mut-${name}`),
            route: "loopback",
            hostname: "127.0.0.1",
            port: 0,
          }),
        ],
        crypto,
        blobStore: mutBlobStore,
        nowMs: () => localClock,
        leaseTtlMs: 5_000,
        heartbeatIntervalMs: 60_000,
        ownerPid: 11_111,
        ownerHostId: "host-alpha",
        isProcessAlive: () => true,
      });
      try {
        expect((await h.start()).ok).toBe(true);
        const bound = h.getBoundListeners()[0];
        if (bound === undefined) throw new Error("missing mut listener");
        const baseUrl = `http://127.0.0.1:${bound.port}`;

        const pairSession = await h.createPairingSession(60_000);
        if (!pairSession.ok) throw new Error("session failed");
        const qr = decodePairingQrPayload(pairSession.value.qrPayload);
        if (!qr.ok) throw new Error("qr failed");
        const pairProof = signPairingProof(
          {
            qr: qr.value,
            verificationCode: pairSession.value.verificationCode,
            candidateIdentity: candidateRes.value,
            candidateLabel: "Candidate Peer",
          },
          crypto,
        );

        const regPeer = await h.getPeerRegistry().registerPairedPeer({
          deviceId: peerRes.value.deviceId,
          label: "Existing Peer",
          publicKeyHex: peerRes.value.publicKeyHex,
          createdAtMs: localClock,
        });
        expect(regPeer.ok).toBe(true);

        expect(
          (
            await h.getRepository().createRecording({
              recordingId: "rec-mut-1",
              title: "Mut Fence",
              source: "desktop_macos",
              policy: DEFAULT_RECORDING_POLICY,
              durationMs: 2_000,
              createdAtMs: localClock,
            })
          ).ok,
        ).toBe(true);
        expect(
          (
            await h.getQueue().enqueue(
              {
                jobId: "job-mut-1",
                recordingId: "rec-mut-1",
                stage: "Transcribe",
                policy: DEFAULT_RECORDING_POLICY,
                routing: { kind: "AnyEligible" },
                enqueuedAtMs: localClock,
              },
              {
                stage: "Transcribe",
                recordingId: "rec-mut-1",
                tracks: [{ trackRole: "local_mic", audioPath: "/tmp/m.opus" }],
              },
            )
          ).ok,
        ).toBe(true);

        localClock += 5_000;
        const ownerClient = createHubHttpClient({
          baseUrl,
          identity: id1Res.value,
          route: "loopback",
          crypto,
          nowMs: () => localClock,
        });

        await action({ hub: h, sql: mutSql, baseUrl, ownerClient, pairProof });

        const done = await waitUntil(
          () =>
            h.getState().status === "ClientOnly" &&
            h.getBoundListeners().length === 0,
        );
        expect(done).toBe(true);
      } finally {
        for (const l of h.getBoundListeners()) await l.close(true);
        mutSql.close();
      }
    };

    await runMutationCase("blob-put", async ({ sql: caseSql, ownerClient }) => {
      const res = await ownerClient.putBlob(blobIdHex, blobBytes);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error.status).toBe(503);
        expect(res.error.code).toBe("hub-lease-lost");
      }
      const blobCount = await caseSql.get(
        `SELECT COUNT(*) AS count FROM blobs`,
      );
      expect(blobCount).toEqual({ ok: true, value: { count: 0 } });
    });

    await runMutationCase(
      "pair-complete",
      async ({ hub, baseUrl, pairProof }) => {
        if (!pairProof.ok) throw new Error("proof failed");
        const client = createHubHttpClient({
          baseUrl,
          identity: candidateRes.value,
          route: "loopback",
          crypto,
          nowMs: () => mutClock + 5_000,
        });
        const res = await client.completePairing(pairProof.value);
        expect(res.ok).toBe(false);
        if (!res.ok) {
          expect(res.error.status).toBe(503);
          expect(res.error.code).toBe("hub-lease-lost");
        }
        const stored = await hub
          .getPeerRegistry()
          .getPeer(candidateRes.value.deviceId);
        expect(stored).toEqual({ ok: true, value: undefined });
      },
    );

    await runMutationCase("peer-revoke", async ({ hub, ownerClient }) => {
      const res = await ownerClient.revokePeer(
        peerRes.value.deviceId,
        "stale-revoke",
      );
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error.status).toBe(503);
        expect(res.error.code).toBe("hub-lease-lost");
      }
      const stored = await hub
        .getPeerRegistry()
        .getPeer(peerRes.value.deviceId);
      expect(stored.ok).toBe(true);
      if (stored.ok) {
        expect(stored.value?.status).toBe("Paired");
      }
    });

    await runMutationCase("worker-lease", async ({ hub, ownerClient }) => {
      const res = await ownerClient.workerLease({
        workerId: workerIdRes.value,
        deviceId: id1Res.value.deviceId,
        deviceClass: "desktop_apple_silicon",
        locality: "local",
        isOwnerDevice: true,
        capabilities: {
          stages: ["Transcribe"],
          providers: [
            {
              providerId: "local:whisper-cpp",
              locality: "local",
              stages: ["Transcribe"],
            },
          ],
        },
        leaseTtlMs: 30_000,
      });
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.error.status).toBe(503);
        expect(res.error.code).toBe("hub-lease-lost");
      }
      const qState = await hub.getQueue().getState();
      expect(qState.ok).toBe(true);
      if (qState.ok) {
        expect(qState.value.jobs["job-mut-1"]?.state.status).toBe("Queued");
      }
    });

    const sqlHbTakeover = createBunSqliteAdapter(":memory:");
    let hbClock = 30_000;
    const hbHub1 = createVaultHub({
      sql: sqlHbTakeover,
      hubIdentity: id1Res.value,
      listeners: [
        createBunHttpListenerFactory({
          id: mustListenerId("hb-takeover-1"),
          route: "loopback",
          hostname: "127.0.0.1",
          port: 0,
        }),
      ],
      crypto,
      nowMs: () => hbClock,
      leaseTtlMs: 5_000,
      heartbeatIntervalMs: 20,
      ownerPid: 11_111,
      ownerHostId: "host-alpha",
      isProcessAlive: () => true,
    });
    const hbHub2 = createVaultHub({
      sql: sqlHbTakeover,
      hubIdentity: id2Res.value,
      listeners: [
        createBunHttpListenerFactory({
          id: mustListenerId("hb-takeover-2"),
          route: "loopback",
          hostname: "127.0.0.1",
          port: 0,
        }),
      ],
      crypto,
      nowMs: () => hbClock,
      leaseTtlMs: 5_000,
      heartbeatIntervalMs: 60_000,
      ownerPid: 22_222,
      ownerHostId: "host-beta",
      isProcessAlive: () => true,
    });

    try {
      expect((await hbHub1.start()).ok).toBe(true);
      const boundHb1 = hbHub1.getBoundListeners()[0];
      if (boundHb1 === undefined) throw new Error("missing hbHub1 listener");

      hbClock = 35_000;
      expect((await hbHub2.start()).ok).toBe(true);
      const hbMetaBefore = await sqlHbTakeover.get(
        `SELECT hub_device_id, active_controller_id, active_state, active_epoch
         FROM hub_meta WHERE singleton = 1`,
      );
      expect(hbMetaBefore.ok).toBe(true);

      const hbDeactivated = await waitUntil(
        () =>
          hbHub1.getState().status === "ClientOnly" &&
          hbHub1.getBoundListeners().length === 0,
      );
      expect(hbDeactivated).toBe(true);

      let hbPortClosed = false;
      try {
        await fetch(`http://127.0.0.1:${boundHb1.port}/v1/health`);
      } catch {
        hbPortClosed = true;
      }
      expect(hbPortClosed).toBe(true);

      const hbMetaAfter = await sqlHbTakeover.get(
        `SELECT hub_device_id, active_controller_id, active_state, active_epoch
         FROM hub_meta WHERE singleton = 1`,
      );
      expect(hbMetaAfter).toEqual(hbMetaBefore);
      expect((await hbHub2.drain("cleanup-hb2", 2_000)).ok).toBe(true);
    } finally {
      for (const l of hbHub1.getBoundListeners()) await l.close(true);
      for (const l of hbHub2.getBoundListeners()) await l.close(true);
      sqlHbTakeover.close();
    }
  });

  test("deactivates epoch-1 controller after 3 consecutive heartbeat failures, closes listener and rejects /v1/sync/ops with 503 and 0 persisted rows [I2.5]", async () => {
    const crypto = createNodeEd25519CryptoAdapter();
    const id1Res = await generateDeviceIdentity(crypto);
    if (!id1Res.ok) throw new Error("keygen failed");

    const waitUntil = async (
      predicate: () => boolean,
      timeoutMs = 1_500,
    ): Promise<boolean> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (predicate()) return true;
        await Bun.sleep(10);
      }
      return predicate();
    };

    const sql = createBunSqliteAdapter(":memory:");
    let failHeartbeats = false;
    let heartbeatFailureCount = 0;
    const flakySql: typeof sql = {
      ...sql,
      async run(query, params) {
        if (
          failHeartbeats &&
          query.includes("UPDATE hub_meta") &&
          query.includes("lease_heartbeat_ms = ?") &&
          !query.includes("active_state = 'ClientOnly'")
        ) {
          heartbeatFailureCount += 1;
          return err({
            kind: "sql-error",
            message: `injected heartbeat error #${heartbeatFailureCount}`,
          });
        }
        return sql.run(query, params);
      },
    };

    let releaseCloseGate: (() => void) | undefined;
    let closeStarted = false;
    const closeGate = new Promise<void>((resolve) => {
      releaseCloseGate = resolve;
    });
    const realHandles: BoundListener[] = [];
    const innerFactory = createBunHttpListenerFactory({
      id: mustListenerId("hb-fail-3x"),
      route: "loopback",
      hostname: "127.0.0.1",
      port: 0,
    });
    const gatedFactory: HubListenerFactory = {
      id: innerFactory.id,
      route: innerFactory.route,
      async start(handler) {
        const bound = await innerFactory.start(handler);
        if (!bound.ok) return bound;
        realHandles.push(bound.value);
        return ok({
          ...bound.value,
          async close(force) {
            closeStarted = true;
            await closeGate;
            await bound.value.close(force);
          },
        });
      },
    };

    const hub = createVaultHub({
      sql: flakySql,
      hubIdentity: id1Res.value,
      listeners: [gatedFactory],
      crypto,
      leaseTtlMs: 30_000,
      heartbeatIntervalMs: 20,
    });

    try {
      expect((await hub.start()).ok).toBe(true);
      const bound = hub.getBoundListeners()[0];
      if (bound === undefined) throw new Error("missing listener");
      const baseUrl = `http://127.0.0.1:${bound.port}`;

      failHeartbeats = true;

      const hitThreeFailures = await waitUntil(
        () => heartbeatFailureCount >= 3 && closeStarted,
      );
      expect(hitThreeFailures).toBe(true);
      expect(heartbeatFailureCount).toBe(3);

      const opIdRes = makeOpId(id1Res.value.deviceId, 1);
      const hlcRes = createHlc(id1Res.value.deviceId, Date.now(), 0);
      if (!opIdRes.ok || !hlcRes.ok) throw new Error("op build failed");
      const op: SyncOp = {
        kind: "CreateRecording",
        opId: opIdRes.value,
        hlc: hlcRes.value,
        deps: [],
        recordingId: "rec-hb-fail-1",
        title: "Must Reject After 3 HB Failures",
        source: "desktop_macos",
        policy: DEFAULT_RECORDING_POLICY,
        durationMs: 1_000,
        createdAtMs: Date.now(),
      };

      const client = createHubHttpClient({
        baseUrl,
        identity: id1Res.value,
        route: "loopback",
        crypto,
      });
      const rejectedOverHttp = await client.exchangeSyncOps([op]);
      expect(rejectedOverHttp.ok).toBe(false);
      if (!rejectedOverHttp.ok) {
        expect(rejectedOverHttp.error.status).toBe(503);
        expect(rejectedOverHttp.error.code).toBe("hub-lease-lost");
      }

      releaseCloseGate?.();

      const deactivated = await waitUntil(
        () =>
          hub.getState().status === "ClientOnly" &&
          hub.getBoundListeners().length === 0,
      );
      expect(deactivated).toBe(true);
      expect(hub.getState().status).toBe("ClientOnly");
      expect(hub.getBoundListeners().length).toBe(0);

      let portClosed = false;
      try {
        await fetch(`${baseUrl}/v1/health`);
      } catch {
        portClosed = true;
      }
      expect(portClosed).toBe(true);

      const directBody = new TextEncoder().encode(
        JSON.stringify({ ops: [op] }),
      );
      const envelope = await signRequestEnvelope(
        {
          identity: id1Res.value,
          timestampMs: Date.now(),
          nonce: "11223344556677889900aabbccddeeff",
          method: "POST",
          path: "/v1/sync/ops",
          body: directBody,
        },
        crypto,
      );
      if (!envelope.ok) throw new Error("sign failed");
      const directRes = await hub.handleRequest({
        method: "POST",
        path: "/v1/sync/ops",
        headers: {
          ...encodeAuthHeaders(envelope.value, "loopback"),
          "content-type": "application/json; charset=utf-8",
        },
        body: directBody,
        route: "loopback",
      });
      expect(directRes.status).toBe(503);

      const syncCount = await sql.get(`SELECT COUNT(*) AS count FROM sync_ops`);
      expect(syncCount).toEqual({ ok: true, value: { count: 0 } });
    } finally {
      releaseCloseGate?.();
      for (const handle of realHandles) {
        await handle.close(true);
      }
      sql.close();
    }
  });

  test("retries Node HTTP server close() after one-time throw or callback error without short-circuiting closed flag, frees port and reaches ClientOnly [I2.2]", async () => {
    const crypto = createNodeEd25519CryptoAdapter();
    const idRes = await generateDeviceIdentity(crypto);
    if (!idRes.ok) throw new Error("keygen failed");

    const runNodeCloseCase = async (
      mode: "throw" | "callback-error",
    ): Promise<void> => {
      const sql = createBunSqliteAdapter(":memory:");
      const originalClose = HttpServer.prototype.close;
      const openServers: HttpServer[] = [];
      let closeCalls = 0;

      HttpServer.prototype.close = function (callback?: (err?: Error) => void) {
        if (!openServers.includes(this)) {
          openServers.push(this);
        }
        closeCalls += 1;
        if (closeCalls === 1) {
          if (mode === "throw") {
            throw new Error("injected Node server synchronous close failure");
          }
          if (callback !== undefined) {
            queueMicrotask(() => {
              callback(new Error("injected Node server callback close error"));
            });
          }
          return this;
        }
        return originalClose.call(this, callback);
      };

      const hub = createVaultHub({
        sql,
        hubIdentity: idRes.value,
        listeners: [
          createNodeHttpListenerFactory({
            id: mustListenerId(`node-close-${mode}`),
            route: "loopback",
            hostname: "127.0.0.1",
            port: 0,
          }),
        ],
        crypto,
      });

      try {
        expect((await hub.start()).ok).toBe(true);
        const bound = hub.getBoundListeners()[0];
        if (bound === undefined) throw new Error("missing node listener");
        const boundPort = bound.port;

        const attempt1 = await hub.drain("attempt-1", 2_000);
        expect(attempt1.ok).toBe(false);
        if (!attempt1.ok) {
          expect(attempt1.error.kind).toBe("partial-listeners-open");
        }
        expect(closeCalls).toBe(1);
        expect(hub.getState().status).toBe("HubDraining");
        expect(hub.getBoundListeners().length).toBe(1);

        const stillOpen = await fetch(
          `http://127.0.0.1:${boundPort}/v1/health`,
        );
        expect(stillOpen.status).toBe(503);

        const attempt2 = await hub.drain("attempt-2", 2_000);
        expect(attempt2.ok).toBe(true);
        expect(closeCalls).toBe(2);
        expect(hub.getState().status).toBe("ClientOnly");
        expect(hub.getBoundListeners().length).toBe(0);

        let connectionFailed = false;
        try {
          await fetch(`http://127.0.0.1:${boundPort}/v1/health`);
        } catch {
          connectionFailed = true;
        }
        expect(connectionFailed).toBe(true);
      } finally {
        HttpServer.prototype.close = originalClose;
        for (const srv of openServers) {
          try {
            if (typeof srv.closeAllConnections === "function") {
              srv.closeAllConnections();
            }
            originalClose.call(srv);
          } catch {
            continue;
          }
        }
        sql.close();
      }
    };

    await runNodeCloseCase("throw");
    await runNodeCloseCase("callback-error");
  });

  test("fences epoch-1 /v1/sync/ops atomically inside SQLite write transaction when epoch 2 takes over on a second connection or 3 heartbeat failures occur after pre-check [I2.5]", async () => {
    const crypto = createNodeEd25519CryptoAdapter();
    const id1Res = await generateDeviceIdentity(crypto);
    const id2Res = await generateDeviceIdentity(crypto);
    if (!id1Res.ok || !id2Res.ok) throw new Error("keygen failed");

    const waitUntil = async (
      predicate: () => boolean,
      timeoutMs = 1_500,
    ): Promise<boolean> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (predicate()) return true;
        await Bun.sleep(10);
      }
      return predicate();
    };

    const tempDir = mkdtempSync(join(tmpdir(), "cominutes-hub-tx-fence-"));
    const dbPath = join(tempDir, "vault.sqlite");
    const sql1 = createBunSqliteAdapter(dbPath);
    const sql2 = createBunSqliteAdapter(dbPath);
    let clock = 50_000;

    let pauseNextTx1 = false;
    let resolveTx1Paused: (() => void) | undefined;
    let releaseTx1Gate: (() => void) | undefined;
    const tx1Paused = new Promise<void>((resolve) => {
      resolveTx1Paused = resolve;
    });
    const tx1Gate = new Promise<void>((resolve) => {
      releaseTx1Gate = resolve;
    });

    const wrappedSql1: typeof sql1 = {
      ...sql1,
      async transaction(fn) {
        if (pauseNextTx1) {
          pauseNextTx1 = false;
          resolveTx1Paused?.();
          await tx1Gate;
        }
        return sql1.transaction(fn);
      },
    };

    const hub1 = createVaultHub({
      sql: wrappedSql1,
      hubIdentity: id1Res.value,
      listeners: [
        createBunHttpListenerFactory({
          id: mustListenerId("tx-fence-epoch1"),
          route: "loopback",
          hostname: "127.0.0.1",
          port: 0,
        }),
      ],
      crypto,
      nowMs: () => clock,
      leaseTtlMs: 5_000,
      heartbeatIntervalMs: 60_000,
      ownerPid: 11_111,
      ownerHostId: "host-alpha",
      isProcessAlive: () => true,
    });
    const hub2 = createVaultHub({
      sql: sql2,
      hubIdentity: id2Res.value,
      listeners: [
        createBunHttpListenerFactory({
          id: mustListenerId("tx-fence-epoch2"),
          route: "loopback",
          hostname: "127.0.0.1",
          port: 0,
        }),
      ],
      crypto,
      nowMs: () => clock,
      leaseTtlMs: 5_000,
      heartbeatIntervalMs: 60_000,
      ownerPid: 22_222,
      ownerHostId: "host-beta",
      isProcessAlive: () => true,
    });

    try {
      const start1 = await hub1.start();
      expect(start1.ok).toBe(true);
      const bound1 = hub1.getBoundListeners()[0];
      if (bound1 === undefined) throw new Error("missing hub1 listener");

      const op1Id = makeOpId(id1Res.value.deviceId, 1);
      const hlc1 = createHlc(id1Res.value.deviceId, clock, 0);
      if (!op1Id.ok || !hlc1.ok) throw new Error("op1 build failed");
      const staleOp1: SyncOp = {
        kind: "CreateRecording",
        opId: op1Id.value,
        hlc: hlc1.value,
        deps: [],
        recordingId: "rec-toctou-second-conn",
        title: "Must Rollback On Epoch 2 Takeover",
        source: "desktop_macos",
        policy: DEFAULT_RECORDING_POLICY,
        durationMs: 1_000,
        createdAtMs: clock,
      };

      const client1 = createHubHttpClient({
        baseUrl: `http://127.0.0.1:${bound1.port}`,
        identity: id1Res.value,
        route: "loopback",
        crypto,
        nowMs: () => clock,
      });

      pauseNextTx1 = true;
      const staleWritePromise = client1.exchangeSyncOps([staleOp1]);
      await tx1Paused;

      clock = 55_000;
      const start2 = await hub2.start();
      expect(start2.ok).toBe(true);
      if (start2.ok) {
        expect(Number(start2.value.epoch)).toBe(2);
      }

      releaseTx1Gate?.();
      const staleWriteRes = await staleWritePromise;
      expect(staleWriteRes.ok).toBe(false);
      if (!staleWriteRes.ok) {
        expect(staleWriteRes.error.status).toBe(503);
        expect(staleWriteRes.error.code).toBe("hub-lease-lost");
      }

      const persistedCount = await sql2.get(
        `SELECT COUNT(*) AS count FROM sync_ops`,
      );
      expect(persistedCount).toEqual({ ok: true, value: { count: 0 } });

      const hub1Deactivated = await waitUntil(
        () =>
          hub1.getState().status === "ClientOnly" &&
          hub1.getBoundListeners().length === 0,
      );
      expect(hub1Deactivated).toBe(true);

      const metaAfter = await sql2.get(
        `SELECT active_state, active_epoch FROM hub_meta WHERE singleton = 1`,
      );
      expect(metaAfter).toEqual({
        ok: true,
        value: { active_state: "HubActive", active_epoch: 2 },
      });
      expect((await hub2.drain("cleanup-tx-fence-2", 2_000)).ok).toBe(true);
    } finally {
      releaseTx1Gate?.();
      for (const l of hub1.getBoundListeners()) await l.close(true);
      for (const l of hub2.getBoundListeners()) await l.close(true);
      sql1.close();
      sql2.close();
      rmSync(tempDir, { recursive: true, force: true });
    }

    const sqlHb = createBunSqliteAdapter(":memory:");
    let failHeartbeats = false;
    let heartbeatFailureCount = 0;
    let pauseNextHbTx = false;
    let resolveHbTxPaused: (() => void) | undefined;
    let releaseHbTxGate: (() => void) | undefined;
    const hbTxPaused = new Promise<void>((resolve) => {
      resolveHbTxPaused = resolve;
    });
    const hbTxGate = new Promise<void>((resolve) => {
      releaseHbTxGate = resolve;
    });

    const wrappedSqlHb: typeof sqlHb = {
      ...sqlHb,
      async run(query, params) {
        if (
          failHeartbeats &&
          query.includes("UPDATE hub_meta") &&
          query.includes("lease_heartbeat_ms = ?") &&
          !query.includes("active_state = 'ClientOnly'")
        ) {
          heartbeatFailureCount += 1;
          return err({
            kind: "sql-error",
            message: `injected pre-tx heartbeat error #${heartbeatFailureCount}`,
          });
        }
        return sqlHb.run(query, params);
      },
      async transaction(fn) {
        if (pauseNextHbTx) {
          pauseNextHbTx = false;
          resolveHbTxPaused?.();
          await hbTxGate;
        }
        return sqlHb.transaction(fn);
      },
    };

    const hubHb = createVaultHub({
      sql: wrappedSqlHb,
      hubIdentity: id1Res.value,
      listeners: [
        createBunHttpListenerFactory({
          id: mustListenerId("tx-fence-hb3"),
          route: "loopback",
          hostname: "127.0.0.1",
          port: 0,
        }),
      ],
      crypto,
      leaseTtlMs: 30_000,
      heartbeatIntervalMs: 15,
    });

    try {
      expect((await hubHb.start()).ok).toBe(true);
      const boundHb = hubHb.getBoundListeners()[0];
      if (boundHb === undefined) throw new Error("missing hubHb listener");

      const opHbId = makeOpId(id1Res.value.deviceId, 2);
      const hlcHb = createHlc(id1Res.value.deviceId, Date.now(), 0);
      if (!opHbId.ok || !hlcHb.ok) throw new Error("opHb build failed");
      const staleOpHb: SyncOp = {
        kind: "CreateRecording",
        opId: opHbId.value,
        hlc: hlcHb.value,
        deps: [],
        recordingId: "rec-toctou-hb3",
        title: "Must Rollback After 3 HB Failures",
        source: "desktop_macos",
        policy: DEFAULT_RECORDING_POLICY,
        durationMs: 1_000,
        createdAtMs: Date.now(),
      };

      const clientHb = createHubHttpClient({
        baseUrl: `http://127.0.0.1:${boundHb.port}`,
        identity: id1Res.value,
        route: "loopback",
        crypto,
      });

      pauseNextHbTx = true;
      const hbWritePromise = clientHb.exchangeSyncOps([staleOpHb]);
      await hbTxPaused;

      failHeartbeats = true;
      const tripped = await waitUntil(
        () =>
          heartbeatFailureCount >= 3 && hubHb.getState().status !== "HubActive",
      );
      expect(tripped).toBe(true);
      expect(heartbeatFailureCount).toBe(3);

      releaseHbTxGate?.();
      const hbWriteRes = await hbWritePromise;
      expect(hbWriteRes.ok).toBe(false);
      if (!hbWriteRes.ok) {
        expect(hbWriteRes.error.status).toBe(503);
        expect(hbWriteRes.error.code).toBe("hub-lease-lost");
      }

      const hbPersistedCount = await sqlHb.get(
        `SELECT COUNT(*) AS count FROM sync_ops`,
      );
      expect(hbPersistedCount).toEqual({ ok: true, value: { count: 0 } });

      const hbDeactivated = await waitUntil(
        () =>
          hubHb.getState().status === "ClientOnly" &&
          hubHb.getBoundListeners().length === 0,
      );
      expect(hbDeactivated).toBe(true);
    } finally {
      releaseHbTxGate?.();
      for (const l of hubHb.getBoundListeners()) await l.close(true);
      sqlHb.close();
    }
  });

  test("retries transient listener close failure during automatic deactivation and keeps HubDraining on SQLite releaseHubLease failure until recovery [I2.2, I2.5]", async () => {
    const crypto = createNodeEd25519CryptoAdapter();
    const id1Res = await generateDeviceIdentity(crypto);
    const id2Res = await generateDeviceIdentity(crypto);
    if (!id1Res.ok || !id2Res.ok) throw new Error("keygen failed");

    const waitUntil = async (
      predicate: () => boolean,
      timeoutMs = 1_500,
    ): Promise<boolean> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (predicate()) return true;
        await Bun.sleep(10);
      }
      return predicate();
    };

    const sqlClose = createBunSqliteAdapter(":memory:");
    let clock = 60_000;
    const realHandles: BoundListener[] = [];
    let closeCalls = 0;
    let boundPort = 0;

    const innerFactory = createBunHttpListenerFactory({
      id: mustListenerId("auto-deact-close-retry"),
      route: "loopback",
      hostname: "127.0.0.1",
      port: 0,
    });
    const flakyCloseFactory: HubListenerFactory = {
      id: innerFactory.id,
      route: innerFactory.route,
      async start(handler) {
        const bound = await innerFactory.start(handler);
        if (!bound.ok) return bound;
        realHandles.push(bound.value);
        boundPort = bound.value.port;
        return ok({
          ...bound.value,
          async close(force) {
            closeCalls += 1;
            if (closeCalls === 1) {
              throw new Error("transient auto-deactivation close failure");
            }
            await bound.value.close(force);
          },
        });
      },
    };

    const hub1 = createVaultHub({
      sql: sqlClose,
      hubIdentity: id1Res.value,
      listeners: [flakyCloseFactory],
      crypto,
      nowMs: () => clock,
      leaseTtlMs: 5_000,
      heartbeatIntervalMs: 15,
      ownerPid: 11_111,
      ownerHostId: "host-alpha",
      isProcessAlive: () => true,
    });
    const hub2 = createVaultHub({
      sql: sqlClose,
      hubIdentity: id2Res.value,
      listeners: [
        createBunHttpListenerFactory({
          id: mustListenerId("auto-deact-epoch2"),
          route: "loopback",
          hostname: "127.0.0.1",
          port: 0,
        }),
      ],
      crypto,
      nowMs: () => clock,
      leaseTtlMs: 5_000,
      heartbeatIntervalMs: 60_000,
      ownerPid: 22_222,
      ownerHostId: "host-beta",
      isProcessAlive: () => true,
    });

    try {
      expect((await hub1.start()).ok).toBe(true);

      clock = 65_000;
      expect((await hub2.start()).ok).toBe(true);

      const autoRecovered = await waitUntil(
        () =>
          hub1.getState().status === "ClientOnly" &&
          hub1.getBoundListeners().length === 0,
        1_000,
      );
      expect(autoRecovered).toBe(true);
      expect(closeCalls).toBe(2);
      expect(hub1.getState().status).toBe("ClientOnly");
      expect(hub1.getBoundListeners().length).toBe(0);

      let portClosed = false;
      try {
        await fetch(`http://127.0.0.1:${boundPort}/v1/health`);
      } catch {
        portClosed = true;
      }
      expect(portClosed).toBe(true);

      const epoch2Meta = await sqlClose.get(
        `SELECT active_state, active_epoch FROM hub_meta WHERE singleton = 1`,
      );
      expect(epoch2Meta).toEqual({
        ok: true,
        value: { active_state: "HubActive", active_epoch: 2 },
      });
      expect((await hub2.drain("cleanup-auto-close", 2_000)).ok).toBe(true);
    } finally {
      for (const h of realHandles) await h.close(true);
      for (const l of hub2.getBoundListeners()) await l.close(true);
      sqlClose.close();
    }

    const sqlRelease = createBunSqliteAdapter(":memory:");
    let failHeartbeats = false;
    let heartbeatFailures = 0;
    let releaseAttempts = 0;

    const flakyReleaseSql: typeof sqlRelease = {
      ...sqlRelease,
      async run(query, params) {
        if (
          query.includes("UPDATE hub_meta") &&
          query.includes("active_state = 'ClientOnly'")
        ) {
          releaseAttempts += 1;
        }
        if (
          failHeartbeats &&
          query.includes("UPDATE hub_meta") &&
          query.includes("lease_heartbeat_ms = ?") &&
          !query.includes("active_state = 'ClientOnly'")
        ) {
          heartbeatFailures += 1;
          return err({
            kind: "sql-error",
            message: `injected heartbeat failure #${heartbeatFailures}`,
          });
        }
        return sqlRelease.run(query, params);
      },
    };

    const hubRelease = createVaultHub({
      sql: flakyReleaseSql,
      hubIdentity: id1Res.value,
      listeners: [
        createBunHttpListenerFactory({
          id: mustListenerId("auto-deact-release-fail"),
          route: "loopback",
          hostname: "127.0.0.1",
          port: 0,
        }),
      ],
      crypto,
      leaseTtlMs: 30_000,
      heartbeatIntervalMs: 15,
    });

    try {
      expect((await hubRelease.start()).ok).toBe(true);

      expect(
        (
          await sqlRelease.exec(`
            CREATE TRIGGER abort_auto_release
            BEFORE UPDATE ON hub_meta
            WHEN NEW.active_state = 'ClientOnly'
            BEGIN
              SELECT RAISE(ABORT, 'injected auto release SQLite failure');
            END;
          `)
        ).ok,
      ).toBe(true);

      failHeartbeats = true;

      const exhaustedRetries = await waitUntil(
        () =>
          heartbeatFailures >= 3 &&
          hubRelease.getBoundListeners().length === 0 &&
          releaseAttempts >= 5,
        1_500,
      );
      expect(exhaustedRetries).toBe(true);
      expect(hubRelease.getState().status).toBe("HubDraining");
      expect(hubRelease.getBoundListeners().length).toBe(0);

      const metaWhileBlocked = await sqlRelease.get(
        `SELECT active_state, active_epoch FROM hub_meta WHERE singleton = 1`,
      );
      expect(metaWhileBlocked).toEqual({
        ok: true,
        value: { active_state: "HubActive", active_epoch: 1 },
      });

      expect(
        (await sqlRelease.exec(`DROP TRIGGER abort_auto_release;`)).ok,
      ).toBe(true);
      failHeartbeats = false;

      const retriedDrain = await hubRelease.drain(
        "manual-retry-release",
        2_000,
      );
      expect(retriedDrain.ok).toBe(true);
      expect(hubRelease.getState().status).toBe("ClientOnly");

      const metaAfterDrain = await sqlRelease.get(
        `SELECT active_state, active_controller_id FROM hub_meta WHERE singleton = 1`,
      );
      expect(metaAfterDrain).toEqual({
        ok: true,
        value: { active_state: "ClientOnly", active_controller_id: null },
      });

      const restarted = await hubRelease.start();
      expect(restarted.ok).toBe(true);
      if (restarted.ok) {
        expect(Number(restarted.value.epoch)).toBe(2);
      }
      expect((await hubRelease.drain("cleanup-release", 2_000)).ok).toBe(true);
    } finally {
      for (const l of hubRelease.getBoundListeners()) await l.close(true);
      sqlRelease.close();
    }
  });

  test("ignores delayed epoch-1 lease-loss resolution after drain and restart to epoch 2 so epoch 2 keeps heartbeating and serving requests [I2.5]", async () => {
    const crypto = createNodeEd25519CryptoAdapter();
    const idRes = await generateDeviceIdentity(crypto);
    if (!idRes.ok) throw new Error("keygen failed");

    const sql = createBunSqliteAdapter(":memory:");
    let delayEpoch1LeaseQuery = false;
    let resolveLeaseQueryStarted: (() => void) | undefined;
    let releaseLeaseQueryGate: (() => void) | undefined;
    const leaseQueryStarted = new Promise<void>((resolve) => {
      resolveLeaseQueryStarted = resolve;
    });
    const leaseQueryGate = new Promise<void>((resolve) => {
      releaseLeaseQueryGate = resolve;
    });

    const wrappedSql: typeof sql = {
      ...sql,
      async get(query, params) {
        if (
          delayEpoch1LeaseQuery &&
          query.includes("FROM hub_meta") &&
          query.includes("active_epoch = ?")
        ) {
          delayEpoch1LeaseQuery = false;
          resolveLeaseQueryStarted?.();
          await leaseQueryGate;
        }
        return sql.get(query, params);
      },
    };

    const hub = createVaultHub({
      sql: wrappedSql,
      hubIdentity: idRes.value,
      listeners: [
        createBunHttpListenerFactory({
          id: mustListenerId("stale-lease-query-epoch-guard"),
          route: "loopback",
          hostname: "127.0.0.1",
          port: 0,
        }),
      ],
      crypto,
      leaseTtlMs: 2_000,
      heartbeatIntervalMs: 20,
    });

    const epoch2Session = new AbortController();
    let unregisterSession: (() => void) | undefined;

    try {
      const start1 = await hub.start();
      expect(start1.ok).toBe(true);
      if (start1.ok) {
        expect(Number(start1.value.epoch)).toBe(1);
      }

      delayEpoch1LeaseQuery = true;
      const delayedEpoch1Call = hub.createPairingSession(60_000);
      await leaseQueryStarted;

      expect((await hub.drain("restart-to-epoch2", 2_000)).ok).toBe(true);
      expect(hub.getState().status).toBe("ClientOnly");

      const start2 = await hub.start();
      expect(start2.ok).toBe(true);
      if (!start2.ok) return;
      expect(Number(start2.value.epoch)).toBe(2);

      const bound2 = hub.getBoundListeners()[0];
      if (bound2 === undefined) throw new Error("missing epoch-2 listener");

      unregisterSession = hub.registerActiveSession(
        idRes.value.deviceId,
        epoch2Session,
      );

      const readExpiry = async (): Promise<number> => {
        const row = await sql.get(
          `SELECT lease_expires_at_ms FROM hub_meta WHERE singleton = 1`,
        );
        return row.ok && typeof row.value?.["lease_expires_at_ms"] === "number"
          ? row.value["lease_expires_at_ms"]
          : 0;
      };

      const expiryInitial = await readExpiry();
      await Bun.sleep(60);
      const expiryBeforeStaleResolve = await readExpiry();
      expect(expiryBeforeStaleResolve).toBeGreaterThan(expiryInitial);

      releaseLeaseQueryGate?.();
      const delayedResult = await delayedEpoch1Call;
      expect(delayedResult.ok).toBe(false);
      if (!delayedResult.ok) {
        expect(delayedResult.error.kind).toBe("hub-lease-lost");
      }

      expect(epoch2Session.signal.aborted).toBe(false);
      expect(hub.getState().status).toBe("HubActive");

      const expiryRightAfterStale = await readExpiry();
      await Bun.sleep(70);
      const expiryAfterContinuedHb = await readExpiry();
      expect(expiryAfterContinuedHb).toBeGreaterThan(expiryRightAfterStale);

      const client2 = createHubHttpClient({
        baseUrl: `http://127.0.0.1:${bound2.port}`,
        identity: idRes.value,
        route: "loopback",
        crypto,
      });

      const healthRes = await client2.health();
      expect(healthRes.ok).toBe(true);
      if (healthRes.ok) {
        expect(healthRes.value.epoch).toBe(2);
      }

      const opIdRes = makeOpId(idRes.value.deviceId, 1);
      const hlcRes = createHlc(idRes.value.deviceId, Date.now(), 0);
      if (!opIdRes.ok || !hlcRes.ok) throw new Error("op build failed");
      const epoch2Op: SyncOp = {
        kind: "CreateRecording",
        opId: opIdRes.value,
        hlc: hlcRes.value,
        deps: [],
        recordingId: "rec-epoch2-unaffected",
        title: "Epoch 2 Keeps Working",
        source: "desktop_macos",
        policy: DEFAULT_RECORDING_POLICY,
        durationMs: 1_000,
        createdAtMs: Date.now(),
      };

      const syncRes = await client2.exchangeSyncOps([epoch2Op]);
      expect(syncRes.ok).toBe(true);
      if (syncRes.ok) {
        expect(syncRes.value.epoch).toBe(2);
        expect(syncRes.value.insertedCount).toBe(1);
      }

      expect((await hub.drain("cleanup-epoch2", 2_000)).ok).toBe(true);
    } finally {
      releaseLeaseQueryGate?.();
      unregisterSession?.();
      for (const l of hub.getBoundListeners()) await l.close(true);
      sql.close();
    }
  });

  test("rejects direct mutating VaultHub methods with not-active-hub without touching SQLite when ClientOnly, HubStarting, or HubDraining [I2.5]", async () => {
    const crypto = createNodeEd25519CryptoAdapter();
    const id1Res = await generateDeviceIdentity(crypto);
    const id2Res = await generateDeviceIdentity(crypto);
    const peerRes = await generateDeviceIdentity(crypto);
    if (!id1Res.ok || !id2Res.ok || !peerRes.ok) {
      throw new Error("keygen failed");
    }

    const sql = createBunSqliteAdapter(":memory:");
    let countHub1Sql = false;
    let hub1SqlCalls = 0;

    const trackedSql1: typeof sql = {
      ...sql,
      exec(statement) {
        if (countHub1Sql) hub1SqlCalls += 1;
        return sql.exec(statement);
      },
      run(query, params) {
        if (countHub1Sql) hub1SqlCalls += 1;
        return sql.run(query, params);
      },
      get(query, params) {
        if (countHub1Sql) hub1SqlCalls += 1;
        return sql.get(query, params);
      },
      all(query, params) {
        if (countHub1Sql) hub1SqlCalls += 1;
        return sql.all(query, params);
      },
      transaction(fn) {
        if (countHub1Sql) hub1SqlCalls += 1;
        return sql.transaction(fn);
      },
    };

    const hub1 = createVaultHub({
      sql: trackedSql1,
      hubIdentity: id1Res.value,
      listeners: [
        createBunHttpListenerFactory({
          id: mustListenerId("demoted-direct-1"),
          route: "loopback",
          hostname: "127.0.0.1",
          port: 0,
        }),
      ],
      crypto,
    });
    const hub2 = createVaultHub({
      sql,
      hubIdentity: id2Res.value,
      listeners: [
        createBunHttpListenerFactory({
          id: mustListenerId("demoted-direct-2"),
          route: "loopback",
          hostname: "127.0.0.1",
          port: 0,
        }),
      ],
      crypto,
    });

    try {
      expect((await hub1.start()).ok).toBe(true);
      const regPeer = await hub1.getPeerRegistry().registerPairedPeer({
        deviceId: peerRes.value.deviceId,
        label: "Epoch 2 Paired Peer",
        publicKeyHex: peerRes.value.publicKeyHex,
        createdAtMs: Date.now(),
      });
      expect(regPeer.ok).toBe(true);

      expect((await hub1.drain("demote-epoch1", 2_000)).ok).toBe(true);
      expect(hub1.getState().status).toBe("ClientOnly");

      const start2 = await hub2.start();
      expect(start2.ok).toBe(true);
      if (start2.ok) {
        expect(Number(start2.value.epoch)).toBe(2);
      }

      hub1SqlCalls = 0;
      countHub1Sql = true;

      const revokedWhenDemoted = await hub1.revokePeer(
        peerRes.value.deviceId,
        "stale-direct-revoke",
      );
      expect(revokedWhenDemoted.ok).toBe(false);
      if (!revokedWhenDemoted.ok) {
        expect(revokedWhenDemoted.error).toEqual({
          kind: "not-active-hub",
          status: "ClientOnly",
        });
      }

      const pairingWhenDemoted = await hub1.createPairingSession(60_000);
      expect(pairingWhenDemoted.ok).toBe(false);
      if (!pairingWhenDemoted.ok) {
        expect(pairingWhenDemoted.error).toEqual({
          kind: "not-active-hub",
          status: "ClientOnly",
        });
      }

      const completeWhenDemoted = await hub1.completePairing({});
      expect(completeWhenDemoted.ok).toBe(false);
      if (!completeWhenDemoted.ok) {
        expect(completeWhenDemoted.error).toEqual({
          kind: "not-active-hub",
          status: "ClientOnly",
        });
      }

      expect(hub1SqlCalls).toBe(0);
      countHub1Sql = false;

      const peerInEpoch2 = await hub2
        .getPeerRegistry()
        .getPeer(peerRes.value.deviceId);
      expect(peerInEpoch2.ok).toBe(true);
      if (peerInEpoch2.ok) {
        expect(peerInEpoch2.value?.status).toBe("Paired");
      }

      expect((await hub2.drain("cleanup-demoted-2", 2_000)).ok).toBe(true);
    } finally {
      for (const l of hub1.getBoundListeners()) await l.close(true);
      for (const l of hub2.getBoundListeners()) await l.close(true);
      sql.close();
    }

    const sqlStates = createBunSqliteAdapter(":memory:");
    let countStateSql = false;
    let stateSqlCalls = 0;
    const trackedStateSql: typeof sqlStates = {
      ...sqlStates,
      exec(statement) {
        if (countStateSql) stateSqlCalls += 1;
        return sqlStates.exec(statement);
      },
      run(query, params) {
        if (countStateSql) stateSqlCalls += 1;
        return sqlStates.run(query, params);
      },
      get(query, params) {
        if (countStateSql) stateSqlCalls += 1;
        return sqlStates.get(query, params);
      },
      all(query, params) {
        if (countStateSql) stateSqlCalls += 1;
        return sqlStates.all(query, params);
      },
      transaction(fn) {
        if (countStateSql) stateSqlCalls += 1;
        return sqlStates.transaction(fn);
      },
    };

    let resolveStartingEntered: (() => void) | undefined;
    let releaseStartingGate: (() => void) | undefined;
    const startingEntered = new Promise<void>((resolve) => {
      resolveStartingEntered = resolve;
    });
    const startingGate = new Promise<void>((resolve) => {
      releaseStartingGate = resolve;
    });

    let resolveCloseEntered: (() => void) | undefined;
    let releaseCloseGate: (() => void) | undefined;
    const closeEntered = new Promise<void>((resolve) => {
      resolveCloseEntered = resolve;
    });
    const closeGate = new Promise<void>((resolve) => {
      releaseCloseGate = resolve;
    });
    const realHandles: BoundListener[] = [];
    const innerStateFactory = createBunHttpListenerFactory({
      id: mustListenerId("state-guard-listener"),
      route: "loopback",
      hostname: "127.0.0.1",
      port: 0,
    });

    const hubStates = createVaultHub({
      sql: trackedStateSql,
      hubIdentity: id1Res.value,
      listeners: [
        {
          id: innerStateFactory.id,
          route: innerStateFactory.route,
          async start(handler) {
            const bound = await innerStateFactory.start(handler);
            if (!bound.ok) return bound;
            realHandles.push(bound.value);
            return ok({
              ...bound.value,
              async close(force) {
                resolveCloseEntered?.();
                await closeGate;
                await bound.value.close(force);
              },
            });
          },
        },
      ],
      crypto,
      async verifyVaultState() {
        resolveStartingEntered?.();
        await startingGate;
        return ok(undefined);
      },
    });

    try {
      const startPromise = hubStates.start();
      await startingEntered;
      expect(hubStates.getState().status).toBe("HubStarting");

      stateSqlCalls = 0;
      countStateSql = true;
      const revStarting = await hubStates.revokePeer(
        peerRes.value.deviceId,
        "during-starting",
      );
      const pairStarting = await hubStates.createPairingSession(60_000);
      const compStarting = await hubStates.completePairing({});
      expect(stateSqlCalls).toBe(0);
      countStateSql = false;

      expect(revStarting).toEqual(
        err({ kind: "not-active-hub", status: "HubStarting" }),
      );
      expect(pairStarting).toEqual(
        err({ kind: "not-active-hub", status: "HubStarting" }),
      );
      expect(compStarting).toEqual(
        err({ kind: "not-active-hub", status: "HubStarting" }),
      );

      releaseStartingGate?.();
      expect((await startPromise).ok).toBe(true);

      const drainPromise = hubStates.drain("draining-guard", 2_000);
      await closeEntered;
      expect(hubStates.getState().status).toBe("HubDraining");

      stateSqlCalls = 0;
      countStateSql = true;
      const revDraining = await hubStates.revokePeer(
        peerRes.value.deviceId,
        "during-draining",
      );
      const pairDraining = await hubStates.createPairingSession(60_000);
      const compDraining = await hubStates.completePairing({});
      expect(stateSqlCalls).toBe(0);
      countStateSql = false;

      expect(revDraining).toEqual(
        err({ kind: "not-active-hub", status: "HubDraining" }),
      );
      expect(pairDraining).toEqual(
        err({ kind: "not-active-hub", status: "HubDraining" }),
      );
      expect(compDraining).toEqual(
        err({ kind: "not-active-hub", status: "HubDraining" }),
      );

      releaseCloseGate?.();
      expect((await drainPromise).ok).toBe(true);
    } finally {
      releaseStartingGate?.();
      releaseCloseGate?.();
      for (const h of realHandles) await h.close(true);
      sqlStates.close();
    }
  });

  test("rejects paused epoch-1 sync, direct pairing/revocation, and worker lease writes after 3 heartbeat failures and same-controller restart to epoch 2 [I2.5]", async () => {
    const crypto = createNodeEd25519CryptoAdapter();
    const hubIdRes = await generateDeviceIdentity(crypto);
    const peerIdRes = await generateDeviceIdentity(crypto);
    const workerIdRes = parseWorkerId("worker-stale-restart-1");
    if (!hubIdRes.ok || !peerIdRes.ok || !workerIdRes.ok) {
      throw new Error("test setup failed");
    }

    const waitUntil = async (
      predicate: () => boolean,
      timeoutMs = 1_500,
    ): Promise<boolean> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (predicate()) return true;
        await Bun.sleep(10);
      }
      return predicate();
    };

    const createRestartHarness = () => {
      const baseSql = createBunSqliteAdapter(":memory:");
      let failHeartbeats = false;
      let heartbeatFailures = 0;
      let pauseNextTx = false;
      let resolvePaused: (() => void) | undefined;
      let releaseGate: (() => void) | undefined;
      let pausedPromise = new Promise<void>((resolve) => {
        resolvePaused = resolve;
      });
      let gatePromise = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });

      const resetPause = (): void => {
        pausedPromise = new Promise<void>((resolve) => {
          resolvePaused = resolve;
        });
        gatePromise = new Promise<void>((resolve) => {
          releaseGate = resolve;
        });
        pauseNextTx = true;
      };

      const wrappedSql: typeof baseSql = {
        ...baseSql,
        async run(query, params) {
          if (
            failHeartbeats &&
            query.includes("UPDATE hub_meta") &&
            query.includes("lease_heartbeat_ms = ?") &&
            !query.includes("active_state = 'ClientOnly'")
          ) {
            heartbeatFailures += 1;
            return err({
              kind: "sql-error",
              message: `injected restart heartbeat failure #${heartbeatFailures}`,
            });
          }
          return baseSql.run(query, params);
        },
        async transaction(fn) {
          if (pauseNextTx) {
            pauseNextTx = false;
            resolvePaused?.();
            await gatePromise;
          }
          return baseSql.transaction(fn);
        },
      };

      const hub = createVaultHub({
        sql: wrappedSql,
        hubIdentity: hubIdRes.value,
        listeners: [
          createBunHttpListenerFactory({
            id: mustListenerId("stale-restart-listener"),
            route: "loopback",
            hostname: "127.0.0.1",
            port: 0,
          }),
        ],
        crypto,
        leaseTtlMs: 30_000,
        heartbeatIntervalMs: 15,
      });

      const failHeartbeatsAndRestart = async (): Promise<void> => {
        heartbeatFailures = 0;
        failHeartbeats = true;
        const deactivated = await waitUntil(
          () =>
            heartbeatFailures >= 3 &&
            hub.getState().status === "ClientOnly" &&
            hub.getBoundListeners().length === 0,
        );
        expect(deactivated).toBe(true);
        failHeartbeats = false;
        const restarted = await hub.start();
        expect(restarted.ok).toBe(true);
        if (restarted.ok) {
          expect(Number(restarted.value.epoch)).toBe(2);
        }
      };

      return {
        baseSql,
        hub,
        resetPause,
        waitPaused: () => pausedPromise,
        releasePause: () => releaseGate?.(),
        failHeartbeatsAndRestart,
      };
    };

    const makeSignedRequest = async (
      identity: typeof hubIdRes.value,
      method: "POST",
      path: string,
      payload: unknown,
    ) => {
      const body = new TextEncoder().encode(JSON.stringify(payload));
      const nonce = Buffer.from(crypto.randomBytes(16)).toString("hex");
      const envRes = await signRequestEnvelope(
        {
          identity,
          timestampMs: Date.now(),
          nonce,
          method,
          path,
          body,
        },
        crypto,
      );
      if (!envRes.ok) throw new Error("signRequestEnvelope failed");
      return {
        method,
        path,
        headers: {
          ...encodeAuthHeaders(envRes.value, "loopback"),
          "content-type": "application/json; charset=utf-8",
        },
        body,
        route: "loopback" as const,
      };
    };

    const syncHarness = createRestartHarness();
    try {
      expect((await syncHarness.hub.start()).ok).toBe(true);

      const opIdRes = makeOpId(hubIdRes.value.deviceId, 1);
      const hlcRes = createHlc(hubIdRes.value.deviceId, Date.now(), 0);
      if (!opIdRes.ok || !hlcRes.ok) throw new Error("op build failed");
      const staleOp: SyncOp = {
        kind: "CreateRecording",
        opId: opIdRes.value,
        hlc: hlcRes.value,
        deps: [],
        recordingId: "rec-stale-restart-sync",
        title: "Must Not Commit On Restarted Epoch 2",
        source: "desktop_macos",
        policy: DEFAULT_RECORDING_POLICY,
        durationMs: 1_000,
        createdAtMs: Date.now(),
      };

      const syncReq = await makeSignedRequest(
        hubIdRes.value,
        "POST",
        "/v1/sync/ops",
        {
          ops: [
            {
              ...staleOp,
              hlc: {
                wallMs: staleOp.hlc.wallMs,
                counter: staleOp.hlc.counter,
                deviceId: staleOp.hlc.deviceId,
              },
            },
          ],
        },
      );

      syncHarness.resetPause();
      const staleSyncPromise = syncHarness.hub.handleRequest(syncReq);
      await syncHarness.waitPaused();

      await syncHarness.failHeartbeatsAndRestart();

      syncHarness.releasePause();
      const staleSyncRes = await staleSyncPromise;
      expect(staleSyncRes.status).toBe(503);
      expect(JSON.parse(String(staleSyncRes.body))).toMatchObject({
        error: { code: "hub-lease-lost" },
      });

      const syncCount = await syncHarness.baseSql.get(
        `SELECT COUNT(*) AS count FROM sync_ops`,
      );
      expect(syncCount).toEqual({ ok: true, value: { count: 0 } });
      expect(syncHarness.hub.getState().status).toBe("HubActive");
      expect((await syncHarness.hub.drain("cleanup-sync", 2_000)).ok).toBe(
        true,
      );
    } finally {
      syncHarness.releasePause();
      for (const l of syncHarness.hub.getBoundListeners()) await l.close(true);
      syncHarness.baseSql.close();
    }

    const pairHarness = createRestartHarness();
    try {
      expect((await pairHarness.hub.start()).ok).toBe(true);

      pairHarness.resetPause();
      const stalePairPromise = pairHarness.hub.createPairingSession(60_000);
      await pairHarness.waitPaused();

      await pairHarness.failHeartbeatsAndRestart();

      pairHarness.releasePause();
      const stalePairRes = await stalePairPromise;
      expect(stalePairRes).toEqual(err({ kind: "hub-lease-lost" }));

      const sessionCount = await pairHarness.baseSql.get(
        `SELECT COUNT(*) AS count FROM hub_pairing_sessions`,
      );
      expect(sessionCount).toEqual({ ok: true, value: { count: 0 } });
      expect(pairHarness.hub.getState().status).toBe("HubActive");
      expect((await pairHarness.hub.drain("cleanup-pair", 2_000)).ok).toBe(
        true,
      );
    } finally {
      pairHarness.releasePause();
      for (const l of pairHarness.hub.getBoundListeners()) await l.close(true);
      pairHarness.baseSql.close();
    }

    const completePairHarness = createRestartHarness();
    try {
      expect((await completePairHarness.hub.start()).ok).toBe(true);
      const createdSession =
        await completePairHarness.hub.createPairingSession(60_000);
      if (!createdSession.ok) throw new Error("session failed");
      const qr = decodePairingQrPayload(createdSession.value.qrPayload);
      if (!qr.ok) throw new Error("qr decode failed");
      const proof = signPairingProof(
        {
          qr: qr.value,
          verificationCode: createdSession.value.verificationCode,
          candidateIdentity: peerIdRes.value,
          candidateLabel: "Stale Complete Pair Peer",
        },
        crypto,
      );
      if (!proof.ok) throw new Error("sign proof failed");

      completePairHarness.resetPause();
      const staleCompletePromise = completePairHarness.hub.completePairing(
        proof.value,
      );
      await completePairHarness.waitPaused();

      await completePairHarness.failHeartbeatsAndRestart();

      completePairHarness.releasePause();
      const staleCompleteRes = await staleCompletePromise;
      expect(staleCompleteRes).toEqual(err({ kind: "hub-lease-lost" }));

      const peerRow = await completePairHarness.baseSql.get(
        `SELECT status FROM devices WHERE device_id = ?`,
        [peerIdRes.value.deviceId],
      );
      expect(peerRow).toEqual({ ok: true, value: undefined });
      const sessRow = await completePairHarness.baseSql.get(
        `SELECT status FROM hub_pairing_sessions WHERE session_id = ?`,
        [createdSession.value.sessionId],
      );
      expect(sessRow).toEqual({ ok: true, value: { status: "Pending" } });
      expect(completePairHarness.hub.getState().status).toBe("HubActive");
      expect(
        (await completePairHarness.hub.drain("cleanup-complete-pair", 2_000))
          .ok,
      ).toBe(true);
    } finally {
      completePairHarness.releasePause();
      for (const l of completePairHarness.hub.getBoundListeners()) {
        await l.close(true);
      }
      completePairHarness.baseSql.close();
    }

    const revokeHarness = createRestartHarness();
    try {
      expect((await revokeHarness.hub.start()).ok).toBe(true);
      expect(
        (
          await revokeHarness.hub.getPeerRegistry().registerPairedPeer({
            deviceId: peerIdRes.value.deviceId,
            label: "Peer Before Restart",
            publicKeyHex: peerIdRes.value.publicKeyHex,
            createdAtMs: Date.now(),
          })
        ).ok,
      ).toBe(true);

      revokeHarness.resetPause();
      const staleRevokePromise = revokeHarness.hub.revokePeer(
        peerIdRes.value.deviceId,
        "stale-epoch1-revoke",
      );
      await revokeHarness.waitPaused();

      await revokeHarness.failHeartbeatsAndRestart();

      revokeHarness.releasePause();
      const staleRevokeRes = await staleRevokePromise;
      expect(staleRevokeRes).toEqual(err({ kind: "hub-lease-lost" }));

      const peerAfter = await revokeHarness.hub
        .getPeerRegistry()
        .getPeer(peerIdRes.value.deviceId);
      expect(peerAfter.ok).toBe(true);
      if (peerAfter.ok) {
        expect(peerAfter.value?.status).toBe("Paired");
      }
      expect(revokeHarness.hub.getState().status).toBe("HubActive");
      expect((await revokeHarness.hub.drain("cleanup-revoke", 2_000)).ok).toBe(
        true,
      );
    } finally {
      revokeHarness.releasePause();
      for (const l of revokeHarness.hub.getBoundListeners()) {
        await l.close(true);
      }
      revokeHarness.baseSql.close();
    }

    const leaseHarness = createRestartHarness();
    try {
      expect((await leaseHarness.hub.start()).ok).toBe(true);

      expect(
        (
          await leaseHarness.hub.getRepository().createRecording({
            recordingId: "rec-stale-restart-lease",
            title: "Stale Restart Worker Lease",
            source: "desktop_macos",
            policy: DEFAULT_RECORDING_POLICY,
            durationMs: 2_000,
            createdAtMs: Date.now(),
          })
        ).ok,
      ).toBe(true);

      expect(
        (
          await leaseHarness.hub.getQueue().enqueue(
            {
              jobId: "job-stale-restart-1",
              recordingId: "rec-stale-restart-lease",
              stage: "Transcribe",
              policy: DEFAULT_RECORDING_POLICY,
              routing: { kind: "AnyEligible" },
              enqueuedAtMs: Date.now() - 1_000,
            },
            {
              stage: "Transcribe",
              recordingId: "rec-stale-restart-lease",
              tracks: [
                {
                  trackRole: "local_mic",
                  audioPath: "/tmp/stale-restart.opus",
                },
              ],
            },
          )
        ).ok,
      ).toBe(true);

      const workerReg: WorkerRegistration = {
        workerId: workerIdRes.value,
        deviceId: hubIdRes.value.deviceId,
        deviceClass: "desktop_apple_silicon",
        locality: "local",
        isOwnerDevice: true,
        capabilities: {
          stages: ["Transcribe"],
          providers: [
            {
              providerId: "local:whisper-cpp",
              locality: "local",
              stages: ["Transcribe"],
            },
          ],
        },
        leaseTtlMs: 30_000,
      };

      const leaseReq = await makeSignedRequest(
        hubIdRes.value,
        "POST",
        "/v1/worker/lease",
        { worker: workerReg },
      );

      leaseHarness.resetPause();
      const staleLeasePromise = leaseHarness.hub.handleRequest(leaseReq);
      await leaseHarness.waitPaused();

      await leaseHarness.failHeartbeatsAndRestart();

      const metaBeforeResume = await leaseHarness.baseSql.get(
        `SELECT hub_epoch, next_fencing_token FROM queue_meta WHERE id = 1`,
      );
      expect(metaBeforeResume).toEqual({
        ok: true,
        value: { hub_epoch: 2, next_fencing_token: 1 },
      });

      leaseHarness.releasePause();
      const staleLeaseRes = await staleLeasePromise;
      expect(staleLeaseRes.status).toBe(503);
      expect(JSON.parse(String(staleLeaseRes.body))).toMatchObject({
        error: { code: "hub-lease-lost" },
      });

      const metaAfterResume = await leaseHarness.baseSql.get(
        `SELECT hub_epoch, next_fencing_token FROM queue_meta WHERE id = 1`,
      );
      expect(metaAfterResume).toEqual({
        ok: true,
        value: { hub_epoch: 2, next_fencing_token: 1 },
      });

      const jobAfterResume = await leaseHarness.baseSql.get(
        `SELECT status, lease_worker_id, lease_fencing_token, lease_epoch FROM queue_jobs WHERE job_id = 'job-stale-restart-1'`,
      );
      expect(jobAfterResume).toEqual({
        ok: true,
        value: {
          status: "Queued",
          lease_worker_id: null,
          lease_fencing_token: null,
          lease_epoch: null,
        },
      });

      expect(leaseHarness.hub.getState().status).toBe("HubActive");
      expect((await leaseHarness.hub.drain("cleanup-lease", 2_000)).ok).toBe(
        true,
      );
    } finally {
      leaseHarness.releasePause();
      for (const l of leaseHarness.hub.getBoundListeners()) await l.close(true);
      leaseHarness.baseSql.close();
    }
  });

  test("returns 503 hub-lease-lost and deactivates stale controller on worker heartbeat, input, commit, and fail after epoch-2 takeover while preserving 409 stale-token when lease is still owned [I2.5]", async () => {
    const crypto = createNodeEd25519CryptoAdapter();
    const id1Res = await generateDeviceIdentity(crypto);
    const id2Res = await generateDeviceIdentity(crypto);
    const workerIdRes = parseWorkerId("worker-takeover-503-1");
    if (!id1Res.ok || !id2Res.ok || !workerIdRes.ok) {
      throw new Error("worker takeover test setup failed");
    }

    const waitUntil = async (
      predicate: () => boolean,
      timeoutMs = 1_500,
    ): Promise<boolean> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (predicate()) return true;
        await Bun.sleep(10);
      }
      return predicate();
    };

    const workerReg: WorkerRegistration = {
      workerId: workerIdRes.value,
      deviceId: id1Res.value.deviceId,
      deviceClass: "desktop_apple_silicon",
      locality: "local",
      isOwnerDevice: true,
      capabilities: {
        stages: ["Transcribe"],
        providers: [
          {
            providerId: "local:whisper-cpp",
            locality: "local",
            stages: ["Transcribe"],
          },
        ],
      },
      leaseTtlMs: 30_000,
    };

    const sampleArtifact: WorkerJobArtifact = {
      kind: "transcribe",
      stage: "Transcribe",
      recordingId: "rec-worker-takeover",
      providerId: "local:whisper-cpp",
      effectiveLocality: "local",
      output: {
        providerId: "local:whisper-cpp",
        modelId: "whisper-base",
        locality: "local",
        segments: [
          {
            segmentId: "seg-takeover-1",
            recordingId: "rec-worker-takeover",
            trackRole: "local_mic",
            speakerLabel: "Owner",
            startMs: 0,
            endMs: 1_000,
            text: "Must not commit after epoch-2 takeover.",
          },
        ],
      },
    };

    const endpoints = ["heartbeat", "input", "commit", "fail"] as const;

    for (const endpoint of endpoints) {
      const tempDir = mkdtempSync(
        join(tmpdir(), `cominutes-worker-takeover-${endpoint}-`),
      );
      const dbPath = join(tempDir, "vault.sqlite");
      const sql1 = createBunSqliteAdapter(dbPath);
      const sql2 = createBunSqliteAdapter(dbPath);
      let clock = 70_000;
      let armPauseAfterPrecheck = false;
      let pauseNextTx = false;
      let resolvePaused: (() => void) | undefined;
      let releaseGate: (() => void) | undefined;
      const pausedPromise = new Promise<void>((resolve) => {
        resolvePaused = resolve;
      });
      const gatePromise = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });

      const wrappedSql1: typeof sql1 = {
        ...sql1,
        async get(query, params) {
          const result = await sql1.get(query, params);
          if (
            armPauseAfterPrecheck &&
            query.includes("FROM hub_meta") &&
            query.includes("active_epoch = ?")
          ) {
            armPauseAfterPrecheck = false;
            pauseNextTx = true;
          }
          return result;
        },
        async transaction(fn) {
          if (pauseNextTx) {
            pauseNextTx = false;
            resolvePaused?.();
            await gatePromise;
          }
          return sql1.transaction(fn);
        },
      };

      const hub1 = createVaultHub({
        sql: wrappedSql1,
        hubIdentity: id1Res.value,
        listeners: [
          createBunHttpListenerFactory({
            id: mustListenerId(`worker-takeover-${endpoint}-1`),
            route: "loopback",
            hostname: "127.0.0.1",
            port: 0,
          }),
        ],
        crypto,
        nowMs: () => clock,
        leaseTtlMs: 5_000,
        heartbeatIntervalMs: 60_000,
        ownerPid: 31_001,
        ownerHostId: "host-takeover-a",
        isProcessAlive: () => true,
      });

      const hub2 = createVaultHub({
        sql: sql2,
        hubIdentity: id2Res.value,
        listeners: [
          createBunHttpListenerFactory({
            id: mustListenerId(`worker-takeover-${endpoint}-2`),
            route: "loopback",
            hostname: "127.0.0.1",
            port: 0,
          }),
        ],
        crypto,
        nowMs: () => clock,
        leaseTtlMs: 5_000,
        heartbeatIntervalMs: 60_000,
        ownerPid: 32_002,
        ownerHostId: "host-takeover-b",
        isProcessAlive: () => true,
      });

      try {
        expect((await hub1.start()).ok).toBe(true);
        const bound1 = hub1.getBoundListeners()[0];
        if (bound1 === undefined) throw new Error("missing hub1 listener");

        expect(
          (
            await hub1.getRepository().createRecording({
              recordingId: "rec-worker-takeover",
              title: "Worker Takeover Recording",
              source: "desktop_macos",
              policy: DEFAULT_RECORDING_POLICY,
              durationMs: 2_000,
              createdAtMs: clock,
            })
          ).ok,
        ).toBe(true);

        expect(
          (
            await hub1.getQueue().enqueue(
              {
                jobId: "job-worker-takeover-1",
                recordingId: "rec-worker-takeover",
                stage: "Transcribe",
                policy: DEFAULT_RECORDING_POLICY,
                routing: { kind: "AnyEligible" },
                enqueuedAtMs: clock,
              },
              {
                stage: "Transcribe",
                recordingId: "rec-worker-takeover",
                tracks: [
                  {
                    trackRole: "local_mic",
                    audioPath: "/tmp/worker-takeover.opus",
                  },
                ],
              },
            )
          ).ok,
        ).toBe(true);

        const client1 = createHubHttpClient({
          baseUrl: `http://127.0.0.1:${bound1.port}`,
          identity: id1Res.value,
          route: "loopback",
          crypto,
          nowMs: () => clock,
        });

        const leased = await client1.workerLease(workerReg);
        expect(leased.ok).toBe(true);
        if (!leased.ok || leased.value.lease === null) {
          throw new Error("expected initial epoch-1 lease");
        }
        const lease = leased.value.lease;

        const bogusToken = lease.fencingToken + 99;
        let genuineStaleRes:
          | Awaited<ReturnType<typeof client1.workerHeartbeat>>
          | Awaited<ReturnType<typeof client1.workerInput>>
          | Awaited<ReturnType<typeof client1.workerCommit>>
          | Awaited<ReturnType<typeof client1.workerFail>>;
        switch (endpoint) {
          case "heartbeat":
            genuineStaleRes = await client1.workerHeartbeat({
              jobId: lease.job.jobId,
              workerId: workerIdRes.value,
              epoch: lease.epoch,
              fencingToken: bogusToken,
            });
            break;
          case "input":
            genuineStaleRes = await client1.workerInput({
              jobId: lease.job.jobId,
              workerId: workerIdRes.value,
              epoch: lease.epoch,
              fencingToken: bogusToken,
            });
            break;
          case "commit":
            genuineStaleRes = await client1.workerCommit({
              jobId: lease.job.jobId,
              workerId: workerIdRes.value,
              epoch: lease.epoch,
              fencingToken: bogusToken,
              payload: {
                providerId: "local:whisper-cpp",
                artefactLocality: "local",
              },
              artifact: sampleArtifact,
            });
            break;
          case "fail":
            genuineStaleRes = await client1.workerFail({
              jobId: lease.job.jobId,
              workerId: workerIdRes.value,
              epoch: lease.epoch,
              fencingToken: bogusToken,
              reason: "stage-failed:timeout",
            });
            break;
          default: {
            const exhaustive: never = endpoint;
            return exhaustive;
          }
        }
        expect(genuineStaleRes.ok).toBe(false);
        if (!genuineStaleRes.ok) {
          expect(genuineStaleRes.error.status).toBe(409);
          expect(genuineStaleRes.error.code).toBe("stale-token");
        }
        expect(hub1.getState().status).toBe("HubActive");

        armPauseAfterPrecheck = true;
        let callPromise: Promise<
          | Awaited<ReturnType<typeof client1.workerHeartbeat>>
          | Awaited<ReturnType<typeof client1.workerInput>>
          | Awaited<ReturnType<typeof client1.workerCommit>>
          | Awaited<ReturnType<typeof client1.workerFail>>
        >;
        switch (endpoint) {
          case "heartbeat":
            callPromise = client1.workerHeartbeat({
              jobId: lease.job.jobId,
              workerId: workerIdRes.value,
              epoch: lease.epoch,
              fencingToken: lease.fencingToken,
            });
            break;
          case "input":
            callPromise = client1.workerInput({
              jobId: lease.job.jobId,
              workerId: workerIdRes.value,
              epoch: lease.epoch,
              fencingToken: lease.fencingToken,
            });
            break;
          case "commit":
            callPromise = client1.workerCommit({
              jobId: lease.job.jobId,
              workerId: workerIdRes.value,
              epoch: lease.epoch,
              fencingToken: lease.fencingToken,
              payload: {
                providerId: "local:whisper-cpp",
                artefactLocality: "local",
              },
              artifact: sampleArtifact,
            });
            break;
          case "fail":
            callPromise = client1.workerFail({
              jobId: lease.job.jobId,
              workerId: workerIdRes.value,
              epoch: lease.epoch,
              fencingToken: lease.fencingToken,
              reason: "stage-failed:timeout",
            });
            break;
          default: {
            const exhaustive: never = endpoint;
            return exhaustive;
          }
        }

        await pausedPromise;

        clock = 76_000;
        const start2 = await hub2.start();
        expect(start2.ok).toBe(true);
        if (start2.ok) {
          expect(Number(start2.value.epoch)).toBe(2);
        }

        releaseGate?.();
        const takeoverRes = await callPromise;
        expect(takeoverRes.ok).toBe(false);
        if (!takeoverRes.ok) {
          expect(takeoverRes.error.status).toBe(503);
          expect(takeoverRes.error.code).toBe("hub-lease-lost");
        }

        const hub1Deactivated = await waitUntil(
          () =>
            hub1.getState().status === "ClientOnly" &&
            hub1.getBoundListeners().length === 0,
        );
        expect(hub1Deactivated).toBe(true);

        const jobRow = await sql2.get(
          `SELECT status FROM queue_jobs WHERE job_id = 'job-worker-takeover-1'`,
        );
        expect(jobRow).toEqual({ ok: true, value: { status: "Queued" } });

        const metaRow = await sql2.get(
          `SELECT active_state, active_epoch FROM hub_meta WHERE singleton = 1`,
        );
        expect(metaRow).toEqual({
          ok: true,
          value: { active_state: "HubActive", active_epoch: 2 },
        });

        expect((await hub2.drain(`cleanup-${endpoint}`, 2_000)).ok).toBe(true);
      } finally {
        releaseGate?.();
        for (const l of hub1.getBoundListeners()) await l.close(true);
        for (const l of hub2.getBoundListeners()) await l.close(true);
        sql1.close();
        sql2.close();
        rmSync(tempDir, { recursive: true, force: true });
      }
    }
  });

  test("[control:hub-model-id] reads the queued model while active and after drain", async () => {
    const identity = await generateDeviceIdentity(
      createNodeEd25519CryptoAdapter(),
    );
    if (!identity.ok) throw new Error(identity.error.kind);
    const sql = createBunSqliteAdapter(":memory:");
    const hub = createVaultHub({
      sql,
      hubIdentity: identity.value,
      listeners: [
        createBunHttpListenerFactory({
          id: mustListenerId("model-id"),
          route: "loopback",
          hostname: "127.0.0.1",
          port: 0,
        }),
      ],
    });
    try {
      expect((await hub.start()).ok).toBe(true);
      const recordingId = "rec-model-id";
      const jobId = "job-model-id";
      const recording = await hub.getRepository().createRecording({
        recordingId,
        title: "Model lookup",
        source: "desktop_macos",
        policy: DEFAULT_RECORDING_POLICY,
        durationMs: 1_000,
        createdAtMs: 1_700_000_000_000,
      });
      expect(recording.ok).toBe(true);
      const queue = hub.getQueue();
      const job = await queue.enqueue(
        {
          jobId,
          recordingId,
          stage: "Transcribe",
          policy: DEFAULT_RECORDING_POLICY,
          routing: { kind: "AnyEligible" },
          enqueuedAtMs: 1_700_000_001_000,
        },
        {
          stage: "Transcribe",
          recordingId,
          tracks: [
            { trackRole: "local_mic", audioPath: "/tmp/synthetic.opus" },
          ],
          modelId: "whisper-base",
        },
      );
      expect(job.ok).toBe(true);
      expect(hub.getState().status).toBe("HubActive");
      expect(await queue.getJobInputModelId(jobId)).toEqual(ok("whisper-base"));
      expect((await hub.drain()).ok).toBe(true);
      expect(hub.getState().status).toBe("ClientOnly");
      expect(await queue.getJobInputModelId(jobId)).toEqual(ok("whisper-base"));
      expect(await queue.getJobInputModelId("missing")).toEqual(
        err({ kind: "job-not-found", jobId: "missing" }),
      );
    } finally {
      if (hub.getState().status !== "ClientOnly") await hub.drain();
      sql.close();
    }
  });

  test("rejects direct repository, queue, and peer writes during HubDraining, HubStarting, and ClientOnly while keeping read-only queries working [I2.5]", async () => {
    const crypto = createNodeEd25519CryptoAdapter();
    const hubIdRes = await generateDeviceIdentity(crypto);
    const peerIdRes = await generateDeviceIdentity(crypto);
    if (!hubIdRes.ok || !peerIdRes.ok) {
      throw new Error("keygen failed");
    }

    const sql = createBunSqliteAdapter(":memory:");
    const realHandles: BoundListener[] = [];
    let failFirstClose = true;
    let pauseNextVerify = false;
    let resolveVerifyPaused: (() => void) | undefined;
    let releaseVerifyGate: (() => void) | undefined;
    const verifyPaused = new Promise<void>((resolve) => {
      resolveVerifyPaused = resolve;
    });
    const verifyGate = new Promise<void>((resolve) => {
      releaseVerifyGate = resolve;
    });

    const innerFactory = createBunHttpListenerFactory({
      id: mustListenerId("draining-repo-fence"),
      route: "loopback",
      hostname: "127.0.0.1",
      port: 0,
    });
    const flakyFactory: HubListenerFactory = {
      id: innerFactory.id,
      route: innerFactory.route,
      async start(handler) {
        const bound = await innerFactory.start(handler);
        if (!bound.ok) return bound;
        realHandles.push(bound.value);
        return ok({
          ...bound.value,
          async close(force) {
            if (failFirstClose) {
              failFirstClose = false;
              throw new Error("injected close failure leaving HubDraining");
            }
            await bound.value.close(force);
          },
        });
      },
    };

    const hub = createVaultHub({
      sql,
      hubIdentity: hubIdRes.value,
      listeners: [flakyFactory],
      crypto,
      async verifyVaultState() {
        if (pauseNextVerify) {
          pauseNextVerify = false;
          resolveVerifyPaused?.();
          await verifyGate;
        }
        return ok(undefined);
      },
    });

    try {
      expect((await hub.start()).ok).toBe(true);
      expect(
        (
          await hub.getRepository().createRecording({
            recordingId: "rec-before-drain",
            title: "Seeded While Active",
            source: "desktop_macos",
            policy: DEFAULT_RECORDING_POLICY,
            durationMs: 2_000,
            createdAtMs: 1_700_000_000_000,
          })
        ).ok,
      ).toBe(true);

      const failedDrain = await hub.drain("leave-draining", 2_000);
      expect(failedDrain.ok).toBe(false);
      if (!failedDrain.ok) {
        expect(failedDrain.error.kind).toBe("partial-listeners-open");
      }
      expect(hub.getState().status).toBe("HubDraining");

      const pairDuringDrain = await hub.createPairingSession(60_000);
      expect(pairDuringDrain).toEqual(
        err({ kind: "not-active-hub", status: "HubDraining" }),
      );

      const createDuringDrain = await hub.getRepository().createRecording({
        recordingId: "rec-during-drain",
        title: "Must Not Persist While Draining",
        source: "desktop_macos",
        policy: DEFAULT_RECORDING_POLICY,
        durationMs: 1_500,
        createdAtMs: 1_700_000_001_000,
      });
      expect(createDuringDrain.ok).toBe(false);

      const policyDuringDrain = await hub.getRepository().updateRecordingPolicy(
        "rec-before-drain",
        {
          inference: { audio: "LocalOnly", text: "CloudAllowed" },
          visibility: "LocalOnly",
        },
        { expectedPolicyVersion: 1, updatedAtMs: 1_700_000_002_000 },
      );
      expect(policyDuringDrain.ok).toBe(false);

      const enqueueDuringDrain = await hub.getQueue().enqueue(
        {
          jobId: "job-during-drain",
          recordingId: "rec-before-drain",
          stage: "Transcribe",
          policy: DEFAULT_RECORDING_POLICY,
          routing: { kind: "AnyEligible" },
          enqueuedAtMs: 1_700_000_003_000,
        },
        {
          stage: "Transcribe",
          recordingId: "rec-before-drain",
          tracks: [{ trackRole: "local_mic", audioPath: "/tmp/drain.opus" }],
        },
      );
      expect(enqueueDuringDrain.ok).toBe(false);

      const peerDuringDrain = await hub.getPeerRegistry().registerPairedPeer({
        deviceId: peerIdRes.value.deviceId,
        label: "Must Not Register While Draining",
        publicKeyHex: peerIdRes.value.publicKeyHex,
        createdAtMs: 1_700_000_004_000,
      });
      expect(peerDuringDrain.ok).toBe(false);

      const recCountDrain = await sql.get(
        `SELECT COUNT(*) AS count FROM recordings WHERE recording_id = 'rec-during-drain'`,
      );
      expect(recCountDrain).toEqual({ ok: true, value: { count: 0 } });
      const jobCountDrain = await sql.get(
        `SELECT COUNT(*) AS count FROM queue_jobs`,
      );
      expect(jobCountDrain).toEqual({ ok: true, value: { count: 0 } });
      const peerRowDrain = await sql.get(
        `SELECT device_id FROM devices WHERE device_id = ?`,
        [peerIdRes.value.deviceId],
      );
      expect(peerRowDrain).toEqual({ ok: true, value: undefined });

      const readOneDuringDrain = await hub
        .getRepository()
        .getRecording("rec-before-drain");
      expect(readOneDuringDrain.ok).toBe(true);
      const readAllDuringDrain = await hub.getRepository().listRecordings();
      expect(readAllDuringDrain.ok).toBe(true);
      if (readAllDuringDrain.ok) {
        expect(readAllDuringDrain.value.length).toBe(1);
      }
      expect((await hub.getQueue().getState()).ok).toBe(true);

      expect((await hub.drain("finish-drain", 2_000)).ok).toBe(true);
      expect(hub.getState().status).toBe("ClientOnly");

      const createDuringClientOnly = await hub.getRepository().createRecording({
        recordingId: "rec-during-client-only",
        title: "Must Not Persist While ClientOnly",
        source: "desktop_macos",
        policy: DEFAULT_RECORDING_POLICY,
        durationMs: 1_500,
        createdAtMs: 1_700_000_005_000,
      });
      expect(createDuringClientOnly.ok).toBe(false);
      expect((await hub.getRepository().listRecordings()).ok).toBe(true);
      expect((await hub.getQueue().getState()).ok).toBe(true);

      pauseNextVerify = true;
      const start2Promise = hub.start();
      await verifyPaused;
      expect(hub.getState().status).toBe("HubStarting");

      const createDuringStarting = await hub.getRepository().createRecording({
        recordingId: "rec-during-starting",
        title: "Must Not Persist While HubStarting",
        source: "desktop_macos",
        policy: DEFAULT_RECORDING_POLICY,
        durationMs: 1_500,
        createdAtMs: 1_700_000_006_000,
      });
      expect(createDuringStarting.ok).toBe(false);

      const recCountAll = await sql.get(
        `SELECT COUNT(*) AS count FROM recordings`,
      );
      expect(recCountAll).toEqual({ ok: true, value: { count: 1 } });

      releaseVerifyGate?.();
      expect((await start2Promise).ok).toBe(true);
      expect((await hub.drain("cleanup-draining-fence", 2_000)).ok).toBe(true);
    } finally {
      releaseVerifyGate?.();
      for (const h of realHandles) await h.close(true);
      sql.close();
    }
  });

  test("rejects paused direct repository, queue, and peer writes (including delayed peer hashing) after 3 heartbeat failures and same-controller restart to epoch 2 [I2.5]", async () => {
    const baseCrypto = createNodeEd25519CryptoAdapter();
    const hubIdRes = await generateDeviceIdentity(baseCrypto);
    const peerHashIdRes = await generateDeviceIdentity(baseCrypto);
    const peerTxIdRes = await generateDeviceIdentity(baseCrypto);
    const deviceHashIdRes = await generateDeviceIdentity(baseCrypto);
    if (
      !hubIdRes.ok ||
      !peerHashIdRes.ok ||
      !peerTxIdRes.ok ||
      !deviceHashIdRes.ok
    ) {
      throw new Error("keygen failed");
    }

    const waitUntil = async (
      predicate: () => boolean,
      timeoutMs = 1_500,
    ): Promise<boolean> => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (predicate()) return true;
        await Bun.sleep(10);
      }
      return predicate();
    };

    const createDirectRestartHarness = () => {
      const baseSql = createBunSqliteAdapter(":memory:");
      let failHeartbeats = false;
      let heartbeatFailures = 0;

      let pauseNextTx = false;
      let resolveTxPaused: (() => void) | undefined;
      let releaseTxGate: (() => void) | undefined;
      let txPausedPromise = new Promise<void>((resolve) => {
        resolveTxPaused = resolve;
      });
      let txGatePromise = new Promise<void>((resolve) => {
        releaseTxGate = resolve;
      });

      let pauseNextHash = false;
      let resolveHashPaused: (() => void) | undefined;
      let releaseHashGate: (() => void) | undefined;
      let hashPausedPromise = new Promise<void>((resolve) => {
        resolveHashPaused = resolve;
      });
      let hashGatePromise = new Promise<void>((resolve) => {
        releaseHashGate = resolve;
      });

      const armTxPause = (): void => {
        txPausedPromise = new Promise<void>((resolve) => {
          resolveTxPaused = resolve;
        });
        txGatePromise = new Promise<void>((resolve) => {
          releaseTxGate = resolve;
        });
        pauseNextTx = true;
      };

      const armHashPause = (): void => {
        hashPausedPromise = new Promise<void>((resolve) => {
          resolveHashPaused = resolve;
        });
        hashGatePromise = new Promise<void>((resolve) => {
          releaseHashGate = resolve;
        });
        pauseNextHash = true;
      };

      const wrappedSql: typeof baseSql = {
        ...baseSql,
        async run(query, params) {
          if (
            failHeartbeats &&
            query.includes("UPDATE hub_meta") &&
            query.includes("lease_heartbeat_ms = ?") &&
            !query.includes("active_state = 'ClientOnly'")
          ) {
            heartbeatFailures += 1;
            return err({
              kind: "sql-error",
              message: `injected direct restart heartbeat failure #${heartbeatFailures}`,
            });
          }
          return baseSql.run(query, params);
        },
        async transaction(fn) {
          if (pauseNextTx) {
            pauseNextTx = false;
            resolveTxPaused?.();
            await txGatePromise;
          }
          return baseSql.transaction(fn);
        },
      };

      const wrappedCrypto: Ed25519CryptoAdapter = {
        ...baseCrypto,
        async sha256Hex(chunks) {
          if (pauseNextHash) {
            pauseNextHash = false;
            resolveHashPaused?.();
            await hashGatePromise;
          }
          return baseCrypto.sha256Hex(chunks);
        },
      };

      const hub = createVaultHub({
        sql: wrappedSql,
        hubIdentity: hubIdRes.value,
        listeners: [
          createBunHttpListenerFactory({
            id: mustListenerId("direct-stale-restart-listener"),
            route: "loopback",
            hostname: "127.0.0.1",
            port: 0,
          }),
        ],
        crypto: wrappedCrypto,
        leaseTtlMs: 30_000,
        heartbeatIntervalMs: 15,
      });

      const failHeartbeatsAndRestart = async (): Promise<void> => {
        heartbeatFailures = 0;
        failHeartbeats = true;
        const deactivated = await waitUntil(
          () =>
            heartbeatFailures >= 3 &&
            hub.getState().status === "ClientOnly" &&
            hub.getBoundListeners().length === 0,
        );
        expect(deactivated).toBe(true);
        failHeartbeats = false;
        const restarted = await hub.start();
        expect(restarted.ok).toBe(true);
        if (restarted.ok) {
          expect(Number(restarted.value.epoch)).toBe(2);
        }
      };

      return {
        baseSql,
        hub,
        armTxPause,
        waitTxPaused: () => txPausedPromise,
        releaseTxPause: () => releaseTxGate?.(),
        armHashPause,
        waitHashPaused: () => hashPausedPromise,
        releaseHashPause: () => releaseHashGate?.(),
        failHeartbeatsAndRestart,
      };
    };

    const recHarness = createDirectRestartHarness();
    try {
      expect((await recHarness.hub.start()).ok).toBe(true);
      recHarness.armTxPause();
      const staleCreatePromise = recHarness.hub
        .getRepository()
        .createRecording({
          recordingId: "rec-direct-stale-restart",
          title: "Must Not Persist Across Epoch 2 Restart",
          source: "desktop_macos",
          policy: DEFAULT_RECORDING_POLICY,
          durationMs: 2_000,
          createdAtMs: Date.now(),
        });
      await recHarness.waitTxPaused();

      await recHarness.failHeartbeatsAndRestart();

      recHarness.releaseTxPause();
      const staleCreateRes = await staleCreatePromise;
      expect(staleCreateRes.ok).toBe(false);
      if (!staleCreateRes.ok) {
        expect(extractHubLeaseFenceError(staleCreateRes.error)).toEqual({
          kind: "hub-lease-lost",
        });
      }
      const recCount = await recHarness.baseSql.get(
        `SELECT COUNT(*) AS count FROM recordings WHERE recording_id = 'rec-direct-stale-restart'`,
      );
      expect(recCount).toEqual({ ok: true, value: { count: 0 } });
      expect(recHarness.hub.getState().status).toBe("HubActive");
      expect((await recHarness.hub.drain("cleanup-direct-rec", 2_000)).ok).toBe(
        true,
      );
    } finally {
      recHarness.releaseTxPause();
      recHarness.releaseHashPause();
      for (const l of recHarness.hub.getBoundListeners()) await l.close(true);
      recHarness.baseSql.close();
    }

    const queueHarness = createDirectRestartHarness();
    try {
      expect((await queueHarness.hub.start()).ok).toBe(true);
      expect(
        (
          await queueHarness.hub.getRepository().createRecording({
            recordingId: "rec-direct-queue-seed",
            title: "Seed For Direct Enqueue Restart",
            source: "desktop_macos",
            policy: DEFAULT_RECORDING_POLICY,
            durationMs: 2_000,
            createdAtMs: Date.now(),
          })
        ).ok,
      ).toBe(true);

      queueHarness.armTxPause();
      const staleEnqueuePromise = queueHarness.hub.getQueue().enqueue(
        {
          jobId: "job-direct-stale-restart",
          recordingId: "rec-direct-queue-seed",
          stage: "Transcribe",
          policy: DEFAULT_RECORDING_POLICY,
          routing: { kind: "AnyEligible" },
          enqueuedAtMs: Date.now(),
        },
        {
          stage: "Transcribe",
          recordingId: "rec-direct-queue-seed",
          tracks: [
            { trackRole: "local_mic", audioPath: "/tmp/direct-stale.opus" },
          ],
        },
      );
      await queueHarness.waitTxPaused();

      await queueHarness.failHeartbeatsAndRestart();

      queueHarness.releaseTxPause();
      const staleEnqueueRes = await staleEnqueuePromise;
      expect(staleEnqueueRes.ok).toBe(false);
      if (!staleEnqueueRes.ok) {
        expect(extractHubLeaseFenceError(staleEnqueueRes.error)).toEqual({
          kind: "hub-lease-lost",
        });
      }
      const jobCount = await queueHarness.baseSql.get(
        `SELECT COUNT(*) AS count FROM queue_jobs WHERE job_id = 'job-direct-stale-restart'`,
      );
      expect(jobCount).toEqual({ ok: true, value: { count: 0 } });
      expect(queueHarness.hub.getState().status).toBe("HubActive");
      expect(
        (await queueHarness.hub.drain("cleanup-direct-queue", 2_000)).ok,
      ).toBe(true);
    } finally {
      queueHarness.releaseTxPause();
      queueHarness.releaseHashPause();
      for (const l of queueHarness.hub.getBoundListeners()) await l.close(true);
      queueHarness.baseSql.close();
    }

    const peerHashHarness = createDirectRestartHarness();
    try {
      expect((await peerHashHarness.hub.start()).ok).toBe(true);
      peerHashHarness.armHashPause();
      const stalePeerHashPromise = peerHashHarness.hub
        .getPeerRegistry()
        .registerPairedPeer({
          deviceId: peerHashIdRes.value.deviceId,
          label: "Paused During Peer Identity Hash",
          publicKeyHex: peerHashIdRes.value.publicKeyHex,
          createdAtMs: Date.now(),
        });
      await peerHashHarness.waitHashPaused();

      await peerHashHarness.failHeartbeatsAndRestart();

      peerHashHarness.releaseHashPause();
      const stalePeerHashRes = await stalePeerHashPromise;
      expect(stalePeerHashRes.ok).toBe(false);
      if (!stalePeerHashRes.ok) {
        expect(extractHubLeaseFenceError(stalePeerHashRes.error)).toEqual({
          kind: "hub-lease-lost",
        });
      }
      const peerRow = await peerHashHarness.baseSql.get(
        `SELECT device_id FROM devices WHERE device_id = ?`,
        [peerHashIdRes.value.deviceId],
      );
      expect(peerRow).toEqual({ ok: true, value: undefined });
      expect(peerHashHarness.hub.getState().status).toBe("HubActive");
      expect(
        (await peerHashHarness.hub.drain("cleanup-direct-peer-hash", 2_000)).ok,
      ).toBe(true);
    } finally {
      peerHashHarness.releaseTxPause();
      peerHashHarness.releaseHashPause();
      for (const l of peerHashHarness.hub.getBoundListeners()) {
        await l.close(true);
      }
      peerHashHarness.baseSql.close();
    }

    const peerTxHarness = createDirectRestartHarness();
    try {
      expect((await peerTxHarness.hub.start()).ok).toBe(true);
      peerTxHarness.armTxPause();
      const stalePeerTxPromise = peerTxHarness.hub
        .getPeerRegistry()
        .registerPairedPeer({
          deviceId: peerTxIdRes.value.deviceId,
          label: "Paused During Peer Sql Transaction",
          publicKeyHex: peerTxIdRes.value.publicKeyHex,
          createdAtMs: Date.now(),
        });
      await peerTxHarness.waitTxPaused();

      await peerTxHarness.failHeartbeatsAndRestart();

      peerTxHarness.releaseTxPause();
      const stalePeerTxRes = await stalePeerTxPromise;
      expect(stalePeerTxRes.ok).toBe(false);
      if (!stalePeerTxRes.ok) {
        expect(extractHubLeaseFenceError(stalePeerTxRes.error)).toEqual({
          kind: "hub-lease-lost",
        });
      }
      const peerRow = await peerTxHarness.baseSql.get(
        `SELECT device_id FROM devices WHERE device_id = ?`,
        [peerTxIdRes.value.deviceId],
      );
      expect(peerRow).toEqual({ ok: true, value: undefined });
      expect(peerTxHarness.hub.getState().status).toBe("HubActive");
      expect(
        (await peerTxHarness.hub.drain("cleanup-direct-peer-tx", 2_000)).ok,
      ).toBe(true);
    } finally {
      peerTxHarness.releaseTxPause();
      peerTxHarness.releaseHashPause();
      for (const l of peerTxHarness.hub.getBoundListeners()) {
        await l.close(true);
      }
      peerTxHarness.baseSql.close();
    }

    const deviceHashHarness = createDirectRestartHarness();
    try {
      expect((await deviceHashHarness.hub.start()).ok).toBe(true);
      deviceHashHarness.armHashPause();
      const staleDeviceHashPromise = deviceHashHarness.hub
        .getRepository()
        .registerDevice({
          status: "Paired",
          deviceId: deviceHashIdRes.value.deviceId,
          label: "Paused During Repo Device Hash",
          publicKeyHex: deviceHashIdRes.value.publicKeyHex,
          createdAtMs: Date.now(),
        });
      await deviceHashHarness.waitHashPaused();

      await deviceHashHarness.failHeartbeatsAndRestart();

      deviceHashHarness.releaseHashPause();
      const staleDeviceHashRes = await staleDeviceHashPromise;
      expect(staleDeviceHashRes.ok).toBe(false);
      if (!staleDeviceHashRes.ok) {
        expect(extractHubLeaseFenceError(staleDeviceHashRes.error)).toEqual({
          kind: "hub-lease-lost",
        });
      }
      const deviceRow = await deviceHashHarness.baseSql.get(
        `SELECT device_id FROM devices WHERE device_id = ?`,
        [deviceHashIdRes.value.deviceId],
      );
      expect(deviceRow).toEqual({ ok: true, value: undefined });
      expect(deviceHashHarness.hub.getState().status).toBe("HubActive");
      expect(
        (await deviceHashHarness.hub.drain("cleanup-direct-device-hash", 2_000))
          .ok,
      ).toBe(true);
    } finally {
      deviceHashHarness.releaseTxPause();
      deviceHashHarness.releaseHashPause();
      for (const l of deviceHashHarness.hub.getBoundListeners()) {
        await l.close(true);
      }
      deviceHashHarness.baseSql.close();
    }
  });

  test("rejects direct repository, queue, and peer writes initiated during ClientOnly, HubDraining, or HubStarting even when paused until after hub activation [I2.5]", async () => {
    const baseCrypto = createNodeEd25519CryptoAdapter();
    const hubIdRes = await generateDeviceIdentity(baseCrypto);
    const clientOnlyPeerRes = await generateDeviceIdentity(baseCrypto);
    const clientOnlyDeviceRes = await generateDeviceIdentity(baseCrypto);
    const drainingPeerRes = await generateDeviceIdentity(baseCrypto);
    const drainingDeviceRes = await generateDeviceIdentity(baseCrypto);
    const startingPeerRes = await generateDeviceIdentity(baseCrypto);
    const startingDeviceRes = await generateDeviceIdentity(baseCrypto);
    if (
      !hubIdRes.ok ||
      !clientOnlyPeerRes.ok ||
      !clientOnlyDeviceRes.ok ||
      !drainingPeerRes.ok ||
      !drainingDeviceRes.ok ||
      !startingPeerRes.ok ||
      !startingDeviceRes.ok
    ) {
      throw new Error("keygen failed");
    }

    const createSharedGate = () => {
      let armed = false;
      let enteredCount = 0;
      let releaseFn: (() => void) | undefined;
      let gatePromise = Promise.resolve();
      const countWaiters: Array<{
        readonly target: number;
        readonly resolve: () => void;
      }> = [];

      const notifyWaiters = (): void => {
        for (let i = countWaiters.length - 1; i >= 0; i--) {
          const waiter = countWaiters[i];
          if (waiter !== undefined && enteredCount >= waiter.target) {
            countWaiters.splice(i, 1);
            waiter.resolve();
          }
        }
      };

      return {
        arm(): void {
          enteredCount = 0;
          gatePromise = new Promise<void>((resolve) => {
            releaseFn = resolve;
          });
          armed = true;
        },
        disarm(): void {
          armed = false;
        },
        release(): void {
          armed = false;
          releaseFn?.();
        },
        async maybePause(): Promise<void> {
          if (!armed) return;
          enteredCount += 1;
          notifyWaiters();
          await gatePromise;
        },
        waitForEnteredCount(target: number): Promise<void> {
          if (enteredCount >= target) {
            return Promise.resolve();
          }
          return new Promise<void>((resolve) => {
            countWaiters.push({ target, resolve });
          });
        },
      };
    };

    const baseSql = createBunSqliteAdapter(":memory:");
    const seedRepo = createVaultRepository(baseSql, {
      hash: baseCrypto,
      actorDeviceId: hubIdRes.value.deviceId,
    });
    expect((await seedRepo.initialize()).ok).toBe(true);
    expect(
      (
        await seedRepo.createRecording({
          recordingId: "rec-pre-activation-seed",
          title: "Seeded Before Initial Activation",
          source: "desktop_macos",
          policy: DEFAULT_RECORDING_POLICY,
          durationMs: 2_000,
          createdAtMs: 1_700_000_000_000,
        })
      ).ok,
    ).toBe(true);

    const txGate = createSharedGate();
    const hashGate = createSharedGate();
    const realHandles: BoundListener[] = [];
    let failFirstClose = true;
    let pauseNextVerify = false;
    let resolveVerifyPaused: (() => void) | undefined;
    let releaseVerifyGate: (() => void) | undefined;
    const verifyPaused = new Promise<void>((resolve) => {
      resolveVerifyPaused = resolve;
    });
    const verifyGate = new Promise<void>((resolve) => {
      releaseVerifyGate = resolve;
    });

    const wrappedSql: typeof baseSql = {
      ...baseSql,
      async transaction(fn) {
        await txGate.maybePause();
        return baseSql.transaction(fn);
      },
    };

    const wrappedCrypto: Ed25519CryptoAdapter = {
      ...baseCrypto,
      async sha256Hex(chunks) {
        await hashGate.maybePause();
        return baseCrypto.sha256Hex(chunks);
      },
    };

    const innerFactory = createBunHttpListenerFactory({
      id: mustListenerId("pre-activation-fence-listener"),
      route: "loopback",
      hostname: "127.0.0.1",
      port: 0,
    });
    const flakyFactory: HubListenerFactory = {
      id: innerFactory.id,
      route: innerFactory.route,
      async start(handler) {
        const bound = await innerFactory.start(handler);
        if (!bound.ok) return bound;
        realHandles.push(bound.value);
        return ok({
          ...bound.value,
          async close(force) {
            if (failFirstClose) {
              failFirstClose = false;
              throw new Error("injected close failure leaving HubDraining");
            }
            await bound.value.close(force);
          },
        });
      },
    };

    const hub = createVaultHub({
      sql: wrappedSql,
      hubIdentity: hubIdRes.value,
      listeners: [flakyFactory],
      crypto: wrappedCrypto,
      async verifyVaultState() {
        if (pauseNextVerify) {
          pauseNextVerify = false;
          resolveVerifyPaused?.();
          await verifyGate;
        }
        return ok(undefined);
      },
    });

    try {
      expect(hub.getState().status).toBe("ClientOnly");

      txGate.arm();
      hashGate.arm();

      const createInClientOnly = hub.getRepository().createRecording({
        recordingId: "rec-paused-client-only",
        title: "Initiated In ClientOnly",
        source: "desktop_macos",
        policy: DEFAULT_RECORDING_POLICY,
        durationMs: 1_500,
        createdAtMs: 1_700_000_001_000,
      });
      const enqueueInClientOnly = hub.getQueue().enqueue(
        {
          jobId: "job-paused-client-only",
          recordingId: "rec-pre-activation-seed",
          stage: "Transcribe",
          policy: DEFAULT_RECORDING_POLICY,
          routing: { kind: "AnyEligible" },
          enqueuedAtMs: 1_700_000_002_000,
        },
        {
          stage: "Transcribe",
          recordingId: "rec-pre-activation-seed",
          tracks: [
            { trackRole: "local_mic", audioPath: "/tmp/client-only.opus" },
          ],
        },
      );
      const peerInClientOnly = hub.getPeerRegistry().registerPairedPeer({
        deviceId: clientOnlyPeerRes.value.deviceId,
        label: "Peer Initiated In ClientOnly",
        publicKeyHex: clientOnlyPeerRes.value.publicKeyHex,
        createdAtMs: 1_700_000_003_000,
      });
      const deviceInClientOnly = hub.getRepository().registerDevice({
        status: "Paired",
        deviceId: clientOnlyDeviceRes.value.deviceId,
        label: "Device Initiated In ClientOnly",
        publicKeyHex: clientOnlyDeviceRes.value.publicKeyHex,
        createdAtMs: 1_700_000_004_000,
      });

      await Promise.all([
        Promise.race([
          txGate.waitForEnteredCount(1),
          enqueueInClientOnly.then(() => undefined),
        ]),
        Promise.race([
          hashGate.waitForEnteredCount(2),
          Promise.all([peerInClientOnly, deviceInClientOnly]).then(
            () => undefined,
          ),
        ]),
      ]);
      txGate.disarm();
      hashGate.disarm();

      const start1 = await hub.start();
      expect(start1.ok).toBe(true);
      if (start1.ok) {
        expect(Number(start1.value.epoch)).toBe(1);
      }

      txGate.release();
      hashGate.release();

      const [
        createClientOnlyRes,
        enqueueClientOnlyRes,
        peerClientOnlyRes,
        deviceClientOnlyRes,
      ] = await Promise.all([
        createInClientOnly,
        enqueueInClientOnly,
        peerInClientOnly,
        deviceInClientOnly,
      ]);
      expect(createClientOnlyRes.ok).toBe(false);
      if (!createClientOnlyRes.ok) {
        expect(extractHubNotActiveSqlError(createClientOnlyRes.error)).toEqual({
          kind: "not-active-hub",
          status: "ClientOnly",
        });
      }
      expect(enqueueClientOnlyRes.ok).toBe(false);
      if (!enqueueClientOnlyRes.ok) {
        expect(extractHubNotActiveSqlError(enqueueClientOnlyRes.error)).toEqual(
          {
            kind: "not-active-hub",
            status: "ClientOnly",
          },
        );
      }
      expect(peerClientOnlyRes.ok).toBe(false);
      if (!peerClientOnlyRes.ok) {
        expect(extractHubNotActiveSqlError(peerClientOnlyRes.error)).toEqual({
          kind: "not-active-hub",
          status: "ClientOnly",
        });
      }
      expect(deviceClientOnlyRes.ok).toBe(false);
      if (!deviceClientOnlyRes.ok) {
        expect(extractHubNotActiveSqlError(deviceClientOnlyRes.error)).toEqual({
          kind: "not-active-hub",
          status: "ClientOnly",
        });
      }

      expect(
        await baseSql.get(
          `SELECT COUNT(*) AS count FROM recordings WHERE recording_id = 'rec-paused-client-only'`,
        ),
      ).toEqual({ ok: true, value: { count: 0 } });
      expect(
        await baseSql.get(`SELECT COUNT(*) AS count FROM queue_jobs`),
      ).toEqual({ ok: true, value: { count: 0 } });
      expect(
        await baseSql.get(
          `SELECT COUNT(*) AS count FROM devices WHERE device_id IN (?, ?)`,
          [
            clientOnlyPeerRes.value.deviceId,
            clientOnlyDeviceRes.value.deviceId,
          ],
        ),
      ).toEqual({ ok: true, value: { count: 0 } });

      const failedDrain = await hub.drain("enter-hub-draining", 2_000);
      expect(failedDrain.ok).toBe(false);
      expect(hub.getState().status).toBe("HubDraining");

      txGate.arm();
      hashGate.arm();

      const createInDraining = hub.getRepository().createRecording({
        recordingId: "rec-paused-draining",
        title: "Initiated In HubDraining",
        source: "desktop_macos",
        policy: DEFAULT_RECORDING_POLICY,
        durationMs: 1_500,
        createdAtMs: 1_700_000_005_000,
      });
      const enqueueInDraining = hub.getQueue().enqueue(
        {
          jobId: "job-paused-draining",
          recordingId: "rec-pre-activation-seed",
          stage: "Transcribe",
          policy: DEFAULT_RECORDING_POLICY,
          routing: { kind: "AnyEligible" },
          enqueuedAtMs: 1_700_000_006_000,
        },
        {
          stage: "Transcribe",
          recordingId: "rec-pre-activation-seed",
          tracks: [{ trackRole: "local_mic", audioPath: "/tmp/draining.opus" }],
        },
      );
      const peerInDraining = hub.getPeerRegistry().registerPairedPeer({
        deviceId: drainingPeerRes.value.deviceId,
        label: "Peer Initiated In HubDraining",
        publicKeyHex: drainingPeerRes.value.publicKeyHex,
        createdAtMs: 1_700_000_007_000,
      });
      const deviceInDraining = hub.getRepository().registerDevice({
        status: "Paired",
        deviceId: drainingDeviceRes.value.deviceId,
        label: "Device Initiated In HubDraining",
        publicKeyHex: drainingDeviceRes.value.publicKeyHex,
        createdAtMs: 1_700_000_008_000,
      });

      await Promise.all([
        Promise.race([
          txGate.waitForEnteredCount(1),
          enqueueInDraining.then(() => undefined),
        ]),
        Promise.race([
          hashGate.waitForEnteredCount(2),
          Promise.all([peerInDraining, deviceInDraining]).then(() => undefined),
        ]),
      ]);
      txGate.disarm();
      hashGate.disarm();

      expect((await hub.drain("finish-draining", 2_000)).ok).toBe(true);
      const start2 = await hub.start();
      expect(start2.ok).toBe(true);
      if (start2.ok) {
        expect(Number(start2.value.epoch)).toBe(2);
      }

      txGate.release();
      hashGate.release();

      const [
        createDrainingRes,
        enqueueDrainingRes,
        peerDrainingRes,
        deviceDrainingRes,
      ] = await Promise.all([
        createInDraining,
        enqueueInDraining,
        peerInDraining,
        deviceInDraining,
      ]);
      expect(createDrainingRes.ok).toBe(false);
      if (!createDrainingRes.ok) {
        expect(extractHubNotActiveSqlError(createDrainingRes.error)).toEqual({
          kind: "not-active-hub",
          status: "HubDraining",
        });
      }
      expect(enqueueDrainingRes.ok).toBe(false);
      if (!enqueueDrainingRes.ok) {
        expect(extractHubNotActiveSqlError(enqueueDrainingRes.error)).toEqual({
          kind: "not-active-hub",
          status: "HubDraining",
        });
      }
      expect(peerDrainingRes.ok).toBe(false);
      if (!peerDrainingRes.ok) {
        expect(extractHubNotActiveSqlError(peerDrainingRes.error)).toEqual({
          kind: "not-active-hub",
          status: "HubDraining",
        });
      }
      expect(deviceDrainingRes.ok).toBe(false);
      if (!deviceDrainingRes.ok) {
        expect(extractHubNotActiveSqlError(deviceDrainingRes.error)).toEqual({
          kind: "not-active-hub",
          status: "HubDraining",
        });
      }

      expect(
        await baseSql.get(
          `SELECT COUNT(*) AS count FROM recordings WHERE recording_id = 'rec-paused-draining'`,
        ),
      ).toEqual({ ok: true, value: { count: 0 } });
      expect(
        await baseSql.get(`SELECT COUNT(*) AS count FROM queue_jobs`),
      ).toEqual({ ok: true, value: { count: 0 } });
      expect(
        await baseSql.get(
          `SELECT COUNT(*) AS count FROM devices WHERE device_id IN (?, ?)`,
          [drainingPeerRes.value.deviceId, drainingDeviceRes.value.deviceId],
        ),
      ).toEqual({ ok: true, value: { count: 0 } });

      expect((await hub.drain("prepare-starting-test", 2_000)).ok).toBe(true);
      pauseNextVerify = true;
      const start3Promise = hub.start();
      await verifyPaused;
      expect(hub.getState().status).toBe("HubStarting");

      txGate.arm();
      hashGate.arm();

      const createInStarting = hub.getRepository().createRecording({
        recordingId: "rec-paused-starting",
        title: "Initiated In HubStarting",
        source: "desktop_macos",
        policy: DEFAULT_RECORDING_POLICY,
        durationMs: 1_500,
        createdAtMs: 1_700_000_009_000,
      });
      const enqueueInStarting = hub.getQueue().enqueue(
        {
          jobId: "job-paused-starting",
          recordingId: "rec-pre-activation-seed",
          stage: "Transcribe",
          policy: DEFAULT_RECORDING_POLICY,
          routing: { kind: "AnyEligible" },
          enqueuedAtMs: 1_700_000_010_000,
        },
        {
          stage: "Transcribe",
          recordingId: "rec-pre-activation-seed",
          tracks: [{ trackRole: "local_mic", audioPath: "/tmp/starting.opus" }],
        },
      );
      const peerInStarting = hub.getPeerRegistry().registerPairedPeer({
        deviceId: startingPeerRes.value.deviceId,
        label: "Peer Initiated In HubStarting",
        publicKeyHex: startingPeerRes.value.publicKeyHex,
        createdAtMs: 1_700_000_011_000,
      });
      const deviceInStarting = hub.getRepository().registerDevice({
        status: "Paired",
        deviceId: startingDeviceRes.value.deviceId,
        label: "Device Initiated In HubStarting",
        publicKeyHex: startingDeviceRes.value.publicKeyHex,
        createdAtMs: 1_700_000_012_000,
      });

      await Promise.all([
        Promise.race([
          txGate.waitForEnteredCount(1),
          enqueueInStarting.then(() => undefined),
        ]),
        Promise.race([
          hashGate.waitForEnteredCount(2),
          Promise.all([peerInStarting, deviceInStarting]).then(() => undefined),
        ]),
      ]);
      txGate.disarm();
      hashGate.disarm();

      releaseVerifyGate?.();
      const start3 = await start3Promise;
      expect(start3.ok).toBe(true);
      if (start3.ok) {
        expect(Number(start3.value.epoch)).toBe(3);
      }

      txGate.release();
      hashGate.release();

      const [
        createStartingRes,
        enqueueStartingRes,
        peerStartingRes,
        deviceStartingRes,
      ] = await Promise.all([
        createInStarting,
        enqueueInStarting,
        peerInStarting,
        deviceInStarting,
      ]);
      expect(createStartingRes.ok).toBe(false);
      if (!createStartingRes.ok) {
        expect(extractHubNotActiveSqlError(createStartingRes.error)).toEqual({
          kind: "not-active-hub",
          status: "HubStarting",
        });
      }
      expect(enqueueStartingRes.ok).toBe(false);
      if (!enqueueStartingRes.ok) {
        expect(extractHubNotActiveSqlError(enqueueStartingRes.error)).toEqual({
          kind: "not-active-hub",
          status: "HubStarting",
        });
      }
      expect(peerStartingRes.ok).toBe(false);
      if (!peerStartingRes.ok) {
        expect(extractHubNotActiveSqlError(peerStartingRes.error)).toEqual({
          kind: "not-active-hub",
          status: "HubStarting",
        });
      }
      expect(deviceStartingRes.ok).toBe(false);
      if (!deviceStartingRes.ok) {
        expect(extractHubNotActiveSqlError(deviceStartingRes.error)).toEqual({
          kind: "not-active-hub",
          status: "HubStarting",
        });
      }

      expect(
        await baseSql.get(
          `SELECT COUNT(*) AS count FROM recordings WHERE recording_id = 'rec-paused-starting'`,
        ),
      ).toEqual({ ok: true, value: { count: 0 } });
      expect(
        await baseSql.get(`SELECT COUNT(*) AS count FROM queue_jobs`),
      ).toEqual({ ok: true, value: { count: 0 } });
      expect(
        await baseSql.get(
          `SELECT COUNT(*) AS count FROM devices WHERE device_id IN (?, ?)`,
          [startingPeerRes.value.deviceId, startingDeviceRes.value.deviceId],
        ),
      ).toEqual({ ok: true, value: { count: 0 } });

      expect((await hub.drain("cleanup-pre-activation", 2_000)).ok).toBe(true);
      expect(hub.getState().status).toBe("ClientOnly");
      expect(
        (await hub.getRepository().getRecording("rec-pre-activation-seed")).ok,
      ).toBe(true);
      expect((await hub.getQueue().getState()).ok).toBe(true);
      expect((await hub.getPeerRegistry().listPeers()).ok).toBe(true);
    } finally {
      releaseVerifyGate?.();
      txGate.release();
      hashGate.release();
      for (const h of realHandles) await h.close(true);
      baseSql.close();
    }
  });
});
