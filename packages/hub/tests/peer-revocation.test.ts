import { describe, expect, test } from "bun:test";
import {
  DEFAULT_RECORDING_POLICY,
  createBlobStore,
  createHlc,
  err,
  makeOpId,
  ok,
  parseWorkerId,
  type BlobFsAdapter,
  type SyncOp,
  type WorkerRegistration,
} from "@cominutes/core";
import {
  createNodeEd25519CryptoAdapter,
  generateDeviceIdentity,
} from "../src/auth/index";
import { createBunSqliteAdapter } from "@cominutes/runtime/bun";
import { parseListenerHandleId } from "../src/lifecycle/index";
import { decodePairingQrPayload, signPairingProof } from "../src/pairing/index";
import {
  createHubHttpClient,
  createNodeHttpListenerFactory,
  createVaultHub,
} from "../src/server/index";
import { HUB_ROUTES } from "../src/transport/index";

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

describe("Peer revocation property across all 5 routes [I2.10, prop peer-revocation, A4]", () => {
  test("paired peer succeeds on every route and fails immediately on every route after revokePeer [I2.10]", async () => {
    const crypto = createNodeEd25519CryptoAdapter();
    const hubIdRes = await generateDeviceIdentity(crypto);
    const peerIdRes = await generateDeviceIdentity(crypto);
    if (!hubIdRes.ok || !peerIdRes.ok) throw new Error("keygen failed");

    const sql = createBunSqliteAdapter(":memory:");
    let tempSeq = 0;
    const blobStore = createBlobStore({
      fs: createInMemoryBlobFs(),
      hash: crypto,
      nextTempName: () => `revoke-prop-${++tempSeq}`,
    });

    const listenerIdRes = parseListenerHandleId("prop-revocation-http");
    if (!listenerIdRes.ok) throw new Error("invalid listener id");

    const hub = createVaultHub({
      sql,
      hubIdentity: hubIdRes.value,
      listeners: [
        createNodeHttpListenerFactory({
          id: listenerIdRes.value,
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
      const bound = hub.getBoundListeners()[0];
      if (bound === undefined) throw new Error("missing bound listener");
      const baseUrl = `http://${bound.address}:${bound.port}`;

      const session = await hub.createPairingSession(60_000);
      if (!session.ok) throw new Error("session creation failed");
      const qr = decodePairingQrPayload(session.value.qrPayload);
      if (!qr.ok) throw new Error("qr decode failed");
      const proof = signPairingProof(
        {
          qr: qr.value,
          verificationCode: session.value.verificationCode,
          candidateIdentity: peerIdRes.value,
          candidateLabel: "Mobile Field Unit",
        },
        crypto,
      );
      if (!proof.ok) throw new Error("sign proof failed");

      const bootstrapClient = createHubHttpClient({
        baseUrl,
        identity: peerIdRes.value,
        route: "loopback",
        crypto,
      });
      expect((await bootstrapClient.completePairing(proof.value)).ok).toBe(
        true,
      );

      const repo = hub.getRepository();
      const queue = hub.getQueue();
      expect(
        (
          await repo.createRecording({
            recordingId: "rec-revoke-prop",
            title: "Active Lease Recording",
            source: "desktop_macos",
            policy: DEFAULT_RECORDING_POLICY,
            durationMs: 3_000,
            createdAtMs: 1_700_000_000_000,
          })
        ).ok,
      ).toBe(true);

      const workerIdRes = parseWorkerId("worker-mobile-1");
      if (!workerIdRes.ok) throw new Error("worker id parse failed");
      const workerReg: WorkerRegistration = {
        workerId: workerIdRes.value,
        deviceId: peerIdRes.value.deviceId,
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

      const blobBytes = new TextEncoder().encode("verified-blob-prop-payload");
      const blobIdHex = await crypto.sha256Hex([blobBytes]);

      for (const [index, route] of HUB_ROUTES.entries()) {
        const client = createHubHttpClient({
          baseUrl,
          identity: peerIdRes.value,
          route,
          crypto,
        });

        const health = await client.health();
        expect(health.ok).toBe(true);
        if (health.ok) {
          expect(health.value.route).toBe(route);
        }

        const opId = makeOpId(peerIdRes.value.deviceId, index + 1);
        const hlc = createHlc(
          peerIdRes.value.deviceId,
          1_700_000_000_000 + index,
          0,
        );
        if (!opId.ok || !hlc.ok) throw new Error("op build failed");
        const op: SyncOp = {
          kind: "CreateRecording",
          opId: opId.value,
          hlc: hlc.value,
          deps: [],
          recordingId: `rec-route-${route}`,
          title: `Route ${route}`,
          source: "desktop_macos",
          policy: DEFAULT_RECORDING_POLICY,
          durationMs: 1_000,
          createdAtMs: 1_700_000_000_000 + index,
        };
        expect((await client.exchangeSyncOps([op])).ok).toBe(true);
        expect((await client.putBlob(blobIdHex, blobBytes)).ok).toBe(true);
        expect((await client.getBlob(blobIdHex)).ok).toBe(true);
        expect((await client.workerLease(workerReg)).ok).toBe(true);
      }

      expect(
        (
          await queue.enqueue(
            {
              jobId: "job-held-at-revoke",
              recordingId: "rec-revoke-prop",
              stage: "Transcribe",
              policy: DEFAULT_RECORDING_POLICY,
              routing: { kind: "AnyEligible" },
              enqueuedAtMs: Date.now() - 1_000,
            },
            {
              stage: "Transcribe",
              recordingId: "rec-revoke-prop",
              tracks: [
                {
                  trackRole: "local_mic",
                  audioPath: "/tmp/synthetic-revoke.opus",
                },
              ],
            },
          )
        ).ok,
      ).toBe(true);

      const activeLeaseRes = await bootstrapClient.workerLease(workerReg);
      expect(activeLeaseRes.ok).toBe(true);
      if (!activeLeaseRes.ok || activeLeaseRes.value.lease === null) {
        throw new Error("expected active lease before revocation");
      }
      const heldLease = activeLeaseRes.value.lease;

      const ownerClient = createHubHttpClient({
        baseUrl,
        identity: hubIdRes.value,
        route: "loopback",
        crypto,
      });
      const revokeHttpRes = await ownerClient.revokePeer(
        peerIdRes.value.deviceId,
        "stolen-device",
      );
      expect(revokeHttpRes.ok).toBe(true);
      if (revokeHttpRes.ok) {
        expect(revokeHttpRes.value.peer.status).toBe("Revoked");
        expect(revokeHttpRes.value.releasedLeases).toBe(1);
      }

      const queueAfterRevoke = await queue.getState();
      expect(queueAfterRevoke.ok).toBe(true);
      if (queueAfterRevoke.ok) {
        expect(
          queueAfterRevoke.value.jobs["job-held-at-revoke"]?.state.status,
        ).toBe("Queued");
      }

      for (const route of HUB_ROUTES) {
        const revokedClient = createHubHttpClient({
          baseUrl,
          identity: peerIdRes.value,
          route,
          crypto,
        });

        const healthDenied = await revokedClient.health();
        expect(healthDenied.ok).toBe(false);
        if (!healthDenied.ok) {
          expect(healthDenied.error.status).toBe(403);
          expect(healthDenied.error.code).toBe("peer-revoked");
        }

        const syncDenied = await revokedClient.exchangeSyncOps([]);
        expect(syncDenied.ok).toBe(false);
        if (!syncDenied.ok) {
          expect(syncDenied.error.status).toBe(403);
          expect(syncDenied.error.code).toBe("peer-revoked");
        }

        const blobGetDenied = await revokedClient.getBlob(blobIdHex);
        expect(blobGetDenied.ok).toBe(false);
        if (!blobGetDenied.ok) {
          expect(blobGetDenied.error.status).toBe(403);
          expect(blobGetDenied.error.code).toBe("peer-revoked");
        }

        const blobPutDenied = await revokedClient.putBlob(blobIdHex, blobBytes);
        expect(blobPutDenied.ok).toBe(false);
        if (!blobPutDenied.ok) {
          expect(blobPutDenied.error.status).toBe(403);
          expect(blobPutDenied.error.code).toBe("peer-revoked");
        }

        const leaseDenied = await revokedClient.workerLease(workerReg);
        expect(leaseDenied.ok).toBe(false);
        if (!leaseDenied.ok) {
          expect(leaseDenied.error.status).toBe(403);
          expect(leaseDenied.error.code).toBe("peer-revoked");
        }

        const hbDenied = await revokedClient.workerHeartbeat({
          jobId: heldLease.job.jobId,
          workerId: workerIdRes.value,
          epoch: heldLease.epoch,
          fencingToken: heldLease.fencingToken,
        });
        expect(hbDenied.ok).toBe(false);
        if (!hbDenied.ok) {
          expect(hbDenied.error.status).toBe(403);
          expect(hbDenied.error.code).toBe("peer-revoked");
        }

        const inputDenied = await revokedClient.workerInput({
          jobId: heldLease.job.jobId,
          workerId: workerIdRes.value,
          epoch: heldLease.epoch,
          fencingToken: heldLease.fencingToken,
        });
        expect(inputDenied.ok).toBe(false);
        if (!inputDenied.ok) {
          expect(inputDenied.error.status).toBe(403);
          expect(inputDenied.error.code).toBe("peer-revoked");
        }

        const commitDenied = await revokedClient.workerCommit({
          jobId: heldLease.job.jobId,
          workerId: workerIdRes.value,
          epoch: heldLease.epoch,
          fencingToken: heldLease.fencingToken,
          payload: {
            providerId: "local:whisper-cpp",
            artefactLocality: "local",
          },
          artifact: {
            kind: "transcribe",
            stage: "Transcribe",
            recordingId: "rec-revoke-prop",
            providerId: "local:whisper-cpp",
            effectiveLocality: "local",
            output: {
              providerId: "local:whisper-cpp",
              modelId: "whisper-base",
              locality: "local",
              segments: [
                {
                  segmentId: "seg-revoked-1",
                  recordingId: "rec-revoke-prop",
                  trackRole: "local_mic",
                  speakerLabel: "Owner",
                  startMs: 0,
                  endMs: 1_000,
                  text: "Must never commit after revocation.",
                },
              ],
            },
          },
        });
        expect(commitDenied.ok).toBe(false);
        if (!commitDenied.ok) {
          expect(commitDenied.error.status).toBe(403);
          expect(commitDenied.error.code).toBe("peer-revoked");
        }

        const failDenied = await revokedClient.workerFail({
          jobId: heldLease.job.jobId,
          workerId: workerIdRes.value,
          epoch: heldLease.epoch,
          fencingToken: heldLease.fencingToken,
          reason: "stage-failed:timeout",
        });
        expect(failDenied.ok).toBe(false);
        if (!failDenied.ok) {
          expect(failDenied.error.status).toBe(403);
          expect(failDenied.error.code).toBe("peer-revoked");
        }
      }

      await hub.drain("done", 2_000);
    } finally {
      sql.close();
    }
  });
});
