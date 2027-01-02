import { describe, expect, spyOn, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_RECORDING_POLICY,
  err,
  ok,
  parseWorkerId,
  type WorkerJobArtifact,
  type WorkerRegistration,
} from "@cominutes/core";
import {
  createNodeEd25519CryptoAdapter,
  generateDeviceIdentity,
} from "../src/auth/index";
import {
  createBunBlobFsAdapter,
  createBunHttpListenerFactory,
  createBunSqliteAdapter,
  parseHubdArgs,
  runHubDaemonCli,
  startHubDaemon,
  type HubDaemonSignal,
} from "../src/daemon/hubd";
import { parseListenerHandleId } from "../src/lifecycle/index";
import { decodePairingQrPayload, signPairingProof } from "../src/pairing/index";
import { createHubHttpClient } from "../src/server/index";
import type { BoundListener, HubListenerFactory } from "../src/transport/index";

describe("Standalone cominutes-hubd Bun daemon [I2.2, I2.5, A4, A5, A6]", () => {
  test("parseHubdArgs parses valid options and rejects malformed flags", () => {
    const parsed = parseHubdArgs([
      "--vault",
      "/tmp/vault-a",
      "--host",
      "127.0.0.1",
      "--port",
      "0",
      "--route",
      "tailscale",
      "--drain-timeout-ms",
      "2500",
    ]);
    expect(parsed).toEqual({
      ok: true,
      value: {
        kind: "run",
        vaultDir: "/tmp/vault-a",
        hostname: "127.0.0.1",
        port: 0,
        route: "tailscale",
        drainTimeoutMs: 2500,
        tlsCertPath: undefined,
        tlsKeyPath: undefined,
      },
    });

    expect(parseHubdArgs(["--help"])).toEqual({
      ok: true,
      value: { kind: "help" },
    });
    expect(parseHubdArgs(["--version"]).ok).toBe(true);
    expect(parseHubdArgs(["--port", "70000"]).ok).toBe(false);
    expect(parseHubdArgs(["--port", "-1"]).ok).toBe(false);
    expect(parseHubdArgs(["--route", "invalid"]).ok).toBe(false);
    expect(parseHubdArgs(["--tls-cert", "/tmp/cert.pem"]).ok).toBe(false);
    expect(parseHubdArgs(["--unknown"]).ok).toBe(false);
  });

  test("concurrent first starts retain one Vault Hub identity across restart", async () => {
    const vaultDir = mkdtempSync(join(tmpdir(), "cominutes-hubd-race-"));
    const config = { vaultDir, port: 0 };
    try {
      const starts = await Promise.all([
        startHubDaemon(config),
        startHubDaemon(config),
      ]);
      const winner = starts.find((start) => start.ok);
      try {
        if (winner === undefined) throw new Error("Neither daemon started");
        const deviceId = winner.value.identity.deviceId;
        const persisted: unknown = await Bun.file(
          join(vaultDir, "hub-identity.json"),
        ).json();
        if (
          typeof persisted === "object" &&
          persisted &&
          "deviceId" in persisted
        ) {
          expect(persisted.deviceId).toBe(deviceId);
        } else {
          throw new Error("Missing persisted device ID");
        }
        expect(starts.find((start) => start.ok === false)).toMatchObject({
          error: {
            kind: "start-failed",
            error: { kind: "hub-already-active", activeHubDeviceId: deviceId },
          },
        });
        expect(statSync(join(vaultDir, "hub-identity.json")).mode & 0o777).toBe(
          0o600,
        );
        expect(
          readdirSync(vaultDir).filter((name) => name.includes("hub-identity")),
        ).toEqual(["hub-identity.json"]);
      } finally {
        for (const start of starts) {
          if (start.ok) await start.value.stop();
          else if (start.error.kind === "start-failed")
            await start.error.cleanup?.();
        }
      }
      const restarted = await startHubDaemon(config);
      if (restarted.ok === false) throw new Error("Daemon restart failed");
      try {
        expect(restarted.value.identity.deviceId).toBe(
          winner.value.identity.deviceId,
        );
      } finally {
        await restarted.value.stop();
      }
    } finally {
      rmSync(vaultDir, { recursive: true, force: true });
    }
  });

  for (const startup of ["restart", "concurrent EEXIST"]) {
    test.each(["corrupt DER", "mismatched key", "noncanonical base64"])(
      `rejects a stored private key with %s on ${startup}`,
      async (defect) => {
        const vaultDir = mkdtempSync(join(tmpdir(), "cominutes-hubd-key-"));
        const path = join(vaultDir, "hub-identity.json");
        try {
          const first = await startHubDaemon({ vaultDir, port: 0 });
          if (!first.ok) throw new Error("Initial daemon start failed");
          const { identity } = first.value;
          expect((await first.value.stop()).ok).toBe(true);
          const privateKeyDerBase64 =
            defect === "corrupt DER"
              ? "AQID"
              : defect === "mismatched key"
                ? Buffer.from(
                    createNodeEd25519CryptoAdapter().generateEd25519KeyPair()
                      .privateKeyDer,
                  ).toString("base64")
                : `${Buffer.from(identity.privateKeyDer).toString("base64")}!`;
          const bytes = Buffer.from(
            JSON.stringify({
              version: 1,
              deviceId: identity.deviceId,
              publicKeyHex: identity.publicKeyHex,
              privateKeyDerBase64,
            }),
          );
          const id = parseListenerHandleId("hubd-key-check");
          if (!id.ok) throw new Error("Invalid listener ID");
          const listener = createBunHttpListenerFactory({
            id: id.value,
            route: "loopback",
            hostname: "127.0.0.1",
            port: 0,
          });
          const bind = spyOn(listener, "start");
          if (startup === "restart") writeFileSync(path, bytes);
          else unlinkSync(path);
          const pending = startHubDaemon({ vaultDir, listeners: [listener] });
          if (startup === "concurrent EEXIST") {
            writeFileSync(path, bytes, { flag: "wx", mode: 0o600 });
          }
          const started = await pending;
          try {
            expect(
              started.ok
                ? started.value.hub.getState().status
                : started.error.kind,
            ).toBe("storage-error");
            expect(bind).toHaveBeenCalledTimes(0);
            expect(readFileSync(path).equals(bytes)).toBe(true);
            const sql = createBunSqliteAdapter(join(vaultDir, "vault.sqlite"));
            try {
              expect(
                await sql.get(
                  "SELECT active_state, active_controller_id FROM hub_meta WHERE singleton = 1",
                ),
              ).toEqual({
                ok: true,
                value: {
                  active_state: "ClientOnly",
                  active_controller_id: null,
                },
              });
            } finally {
              sql.close();
            }
          } finally {
            if (started.ok) await started.value.stop();
          }
        } finally {
          rmSync(vaultDir, { recursive: true, force: true });
        }
      },
    );
  }

  test.each(["directory", "symlink", "invalid JSON"])(
    "rejects a hub identity stored as %s",
    async (kind) => {
      const vaultDir = mkdtempSync(join(tmpdir(), "cominutes-hubd-invalid-"));
      const path = join(vaultDir, "hub-identity.json");
      try {
        if (kind === "directory") mkdirSync(path);
        else if (kind === "symlink")
          symlinkSync(join(vaultDir, "missing"), path);
        else writeFileSync(path, "{");
        const started = await startHubDaemon({ vaultDir, port: 0 });
        if (started.ok) await started.value.stop();
        expect(started.ok ? "started" : started.error.kind).toBe(
          "storage-error",
        );
      } finally {
        rmSync(vaultDir, { recursive: true, force: true });
      }
    },
  );

  test.each([
    ["::1", "::1", "[::1]"],
    ["[::1]", "::1", "[::1]"],
    ["127.0.0.1", "127.0.0.1", "127.0.0.1"],
    ["localhost", "localhost", "localhost"],
  ])(
    "provides a usable daemon URL for %s",
    async (hostname, address, urlHost) => {
      const vaultDir = mkdtempSync(join(tmpdir(), "cominutes-hubd-url-"));
      try {
        const started = await startHubDaemon({ vaultDir, hostname, port: 0 });
        if (started.ok === false)
          throw new Error(JSON.stringify(started.error));
        const daemon = started.value;
        try {
          expect(daemon.address).toBe(address);
          expect(daemon.baseUrl).toBe(`http://${urlHost}:${daemon.port}`);
          expect(new URL(daemon.baseUrl).hostname).toBe(urlHost);
          const client = createHubHttpClient({
            baseUrl: daemon.baseUrl,
            identity: daemon.identity,
            route: "loopback",
            crypto: createNodeEd25519CryptoAdapter(),
          });
          expect(await client.health()).toMatchObject({
            ok: true,
            value: {
              status: "HubActive",
              hubDeviceId: daemon.identity.deviceId,
            },
          });
        } finally {
          await daemon.stop();
        }
      } finally {
        rmSync(vaultDir, { recursive: true, force: true });
      }
    },
  );

  test("starts cominutes-hubd on ephemeral port 0, runs authenticated health + worker queue roundtrip, persists across restart and drains with 0 open listeners [I2.2, I2.5, A4, A5]", async () => {
    const vaultDir = mkdtempSync(join(tmpdir(), "cominutes-hubd-e2e-"));
    const crypto = createNodeEd25519CryptoAdapter();

    try {
      const workerIdRes = parseWorkerId("worker-hubd-1");
      const workerIdentityRes = await generateDeviceIdentity(crypto);
      if (!workerIdRes.ok || !workerIdentityRes.ok) {
        throw new Error("worker setup failed");
      }

      const daemon1 = await startHubDaemon({
        vaultDir,
        hostname: "127.0.0.1",
        port: 0,
        route: "loopback",
        drainTimeoutMs: 2_000,
      });
      expect(daemon1.ok).toBe(true);
      if (!daemon1.ok) return;

      const hub1 = daemon1.value;
      const firstDeviceId = hub1.identity.deviceId;
      const firstPort = hub1.port;
      expect(firstPort).toBeGreaterThan(0);
      expect(hub1.hub.getState().status).toBe("HubActive");

      try {
        const unauthRes = await fetch(`${hub1.baseUrl}/v1/health`);
        expect(unauthRes.status).toBe(401);

        const ownerClient = createHubHttpClient({
          baseUrl: hub1.baseUrl,
          identity: hub1.identity,
          route: "loopback",
          crypto,
        });
        const health1 = await ownerClient.health();
        expect(health1).toEqual({
          ok: true,
          value: {
            status: "HubActive",
            hubDeviceId: firstDeviceId,
            epoch: 1,
            route: "loopback",
          },
        });

        const session = await hub1.hub.createPairingSession(60_000);
        if (!session.ok) throw new Error("session failed");
        const qr = decodePairingQrPayload(session.value.qrPayload);
        if (!qr.ok) throw new Error("qr decode failed");
        const proof = signPairingProof(
          {
            qr: qr.value,
            verificationCode: session.value.verificationCode,
            candidateIdentity: workerIdentityRes.value,
            candidateLabel: "Standalone Worker",
          },
          crypto,
        );
        if (!proof.ok) throw new Error("sign proof failed");

        const workerClient = createHubHttpClient({
          baseUrl: hub1.baseUrl,
          identity: workerIdentityRes.value,
          route: "loopback",
          crypto,
        });
        expect((await workerClient.completePairing(proof.value)).ok).toBe(true);

        const repo = hub1.hub.getRepository();
        const queue = hub1.hub.getQueue();
        expect(
          (
            await repo.createRecording({
              recordingId: "rec-hubd-1",
              title: "Daemon Queue Roundtrip",
              source: "desktop_macos",
              policy: DEFAULT_RECORDING_POLICY,
              durationMs: 4_000,
              createdAtMs: 1_700_000_000_000,
            })
          ).ok,
        ).toBe(true);

        expect(
          (
            await queue.enqueue(
              {
                jobId: "job-hubd-commit",
                recordingId: "rec-hubd-1",
                stage: "Transcribe",
                policy: DEFAULT_RECORDING_POLICY,
                routing: { kind: "AnyEligible" },
                enqueuedAtMs: Date.now() - 1_000,
              },
              {
                stage: "Transcribe",
                recordingId: "rec-hubd-1",
                tracks: [
                  {
                    trackRole: "local_mic",
                    audioPath: "/tmp/hubd-sample.opus",
                  },
                ],
              },
            )
          ).ok,
        ).toBe(true);

        expect(
          (
            await queue.enqueue(
              {
                jobId: "job-hubd-fail",
                recordingId: "rec-hubd-1",
                stage: "Transcribe",
                policy: DEFAULT_RECORDING_POLICY,
                routing: { kind: "AnyEligible" },
                enqueuedAtMs: Date.now() - 500,
              },
              {
                stage: "Transcribe",
                recordingId: "rec-hubd-1",
                tracks: [
                  {
                    trackRole: "local_mic",
                    audioPath: "/tmp/hubd-sample-2.opus",
                  },
                ],
              },
            )
          ).ok,
        ).toBe(true);

        const workerReg: WorkerRegistration = {
          workerId: workerIdRes.value,
          deviceId: workerIdentityRes.value.deviceId,
          deviceClass: "self_hosted_server",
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

        const leased1 = await workerClient.workerLease(workerReg);
        expect(leased1.ok).toBe(true);
        if (!leased1.ok || leased1.value.lease === null) {
          throw new Error("expected first lease");
        }
        expect(leased1.value.lease.job.jobId).toBe("job-hubd-commit");

        const input1 = await workerClient.workerInput({
          jobId: leased1.value.lease.job.jobId,
          workerId: workerIdRes.value,
          epoch: leased1.value.lease.epoch,
          fencingToken: leased1.value.lease.fencingToken,
        });
        expect(input1.ok).toBe(true);

        const artifact: WorkerJobArtifact = {
          kind: "transcribe",
          stage: "Transcribe",
          recordingId: "rec-hubd-1",
          providerId: "local:whisper-cpp",
          effectiveLocality: "local",
          output: {
            providerId: "local:whisper-cpp",
            modelId: "whisper-base",
            locality: "local",
            segments: [
              {
                segmentId: "seg-hubd-1",
                recordingId: "rec-hubd-1",
                trackRole: "local_mic",
                speakerLabel: "Owner",
                startMs: 0,
                endMs: 2_000,
                text: "Daemon queue roundtrip succeeded.",
              },
            ],
          },
        };
        const commit1 = await workerClient.workerCommit({
          jobId: leased1.value.lease.job.jobId,
          workerId: workerIdRes.value,
          epoch: leased1.value.lease.epoch,
          fencingToken: leased1.value.lease.fencingToken,
          payload: {
            providerId: "local:whisper-cpp",
            artefactLocality: "local",
          },
          artifact,
        });
        expect(commit1).toEqual({ ok: true, value: { artefactRevision: 1 } });

        const leased2 = await workerClient.workerLease(workerReg);
        expect(leased2.ok).toBe(true);
        if (!leased2.ok || leased2.value.lease === null) {
          throw new Error("expected second lease");
        }
        const fail2 = await workerClient.workerFail({
          jobId: leased2.value.lease.job.jobId,
          workerId: workerIdRes.value,
          epoch: leased2.value.lease.epoch,
          fencingToken: leased2.value.lease.fencingToken,
          reason: "stage-failed:timeout",
        });
        expect(fail2).toEqual({ ok: true, value: { ok: true } });
      } finally {
        const stopped = await hub1.stop("test-shutdown");
        expect(stopped.ok).toBe(true);
        expect(hub1.hub.getState().status).toBe("ClientOnly");
        expect(hub1.hub.getBoundListeners().length).toBe(0);
      }

      let refusedAfterStop = false;
      try {
        await fetch(`http://127.0.0.1:${firstPort}/v1/health`);
      } catch {
        refusedAfterStop = true;
      }
      expect(refusedAfterStop).toBe(true);

      const daemon2 = await startHubDaemon({
        vaultDir,
        hostname: "127.0.0.1",
        port: 0,
        route: "loopback",
        drainTimeoutMs: 2_000,
      });
      expect(daemon2.ok).toBe(true);
      if (!daemon2.ok) return;
      try {
        expect(daemon2.value.identity.deviceId).toBe(firstDeviceId);
        const workerClient2 = createHubHttpClient({
          baseUrl: daemon2.value.baseUrl,
          identity: workerIdentityRes.value,
          route: "loopback",
          crypto,
        });
        const health2 = await workerClient2.health();
        expect(health2).toEqual({
          ok: true,
          value: {
            status: "HubActive",
            hubDeviceId: firstDeviceId,
            epoch: 2,
            route: "loopback",
          },
        });
      } finally {
        await daemon2.value.stop("test-shutdown-2");
      }
    } finally {
      rmSync(vaultDir, { recursive: true, force: true });
    }
  });

  test("spawns real cominutes-hubd subprocess and shuts down cleanly on SIGTERM [I2.2]", async () => {
    const vaultDir = mkdtempSync(join(tmpdir(), "cominutes-hubd-proc-"));
    const scriptPath = join(import.meta.dir, "..", "src", "daemon", "hubd.ts");

    try {
      const proc = Bun.spawn(
        [
          process.execPath,
          scriptPath,
          "--vault",
          vaultDir,
          "--host",
          "127.0.0.1",
          "--port",
          "0",
        ],
        {
          stdout: "pipe",
          stderr: "pipe",
        },
      );

      const reader = proc.stdout.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let startedLine = "";

      while (!startedLine.includes("\n")) {
        const chunk = await reader.read();
        if (chunk.done) break;
        buffer += decoder.decode(chunk.value, { stream: true });
        const nl = buffer.indexOf("\n");
        if (nl !== -1) {
          startedLine = buffer.slice(0, nl + 1);
          buffer = buffer.slice(nl + 1);
        }
      }

      expect(startedLine.length).toBeGreaterThan(0);
      expect(startedLine.includes("privateKey")).toBe(false);
      const startedJson: unknown = JSON.parse(startedLine.trim());
      expect(
        typeof startedJson === "object" &&
          startedJson !== null &&
          "event" in startedJson &&
          startedJson.event === "hub_started",
      ).toBe(true);

      const port =
        typeof startedJson === "object" &&
        startedJson !== null &&
        "port" in startedJson &&
        typeof startedJson.port === "number"
          ? startedJson.port
          : 0;
      expect(port).toBeGreaterThan(0);

      const liveRes = await fetch(`http://127.0.0.1:${port}/v1/health`);
      expect(liveRes.status).toBe(401);

      proc.kill("SIGTERM");

      let remainingOut = buffer;
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        remainingOut += decoder.decode(chunk.value, { stream: true });
      }
      const exitCode = await proc.exited;
      expect(exitCode).toBe(0);

      const stoppedLine = remainingOut.trim();
      expect(stoppedLine.length).toBeGreaterThan(0);
      const stoppedJson: unknown = JSON.parse(stoppedLine);
      expect(
        typeof stoppedJson === "object" &&
          stoppedJson !== null &&
          "event" in stoppedJson &&
          stoppedJson.event === "hub_stopped" &&
          "status" in stoppedJson &&
          stoppedJson.status === "ClientOnly",
      ).toBe(true);

      let portClosed = false;
      try {
        await fetch(`http://127.0.0.1:${port}/v1/health`);
      } catch {
        portClosed = true;
      }
      expect(portClosed).toBe(true);
    } finally {
      rmSync(vaultDir, { recursive: true, force: true });
    }
  });

  test("recovers cleanly after SIGKILL crash of cominutes-hubd subprocess and activates at epoch 2 while still rejecting live rivals [I2.2, I2.5]", async () => {
    const vaultDir = mkdtempSync(join(tmpdir(), "cominutes-hubd-sigkill-"));
    const scriptPath = join(import.meta.dir, "..", "src", "daemon", "hubd.ts");
    const crypto = createNodeEd25519CryptoAdapter();

    try {
      const proc = Bun.spawn(
        [
          process.execPath,
          scriptPath,
          "--vault",
          vaultDir,
          "--host",
          "127.0.0.1",
          "--port",
          "0",
        ],
        {
          stdout: "pipe",
          stderr: "pipe",
        },
      );

      let killed = false;
      try {
        const reader = proc.stdout.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        let startedLine = "";

        while (!startedLine.includes("\n")) {
          const chunk = await reader.read();
          if (chunk.done) break;
          buffer += decoder.decode(chunk.value, { stream: true });
          const nl = buffer.indexOf("\n");
          if (nl !== -1) {
            startedLine = buffer.slice(0, nl + 1);
            buffer = buffer.slice(nl + 1);
          }
        }

        expect(startedLine.length).toBeGreaterThan(0);
        const startedJson: unknown = JSON.parse(startedLine.trim());
        expect(
          typeof startedJson === "object" &&
            startedJson !== null &&
            "event" in startedJson &&
            startedJson.event === "hub_started" &&
            "status" in startedJson &&
            startedJson.status === "HubActive" &&
            "epoch" in startedJson &&
            startedJson.epoch === 1,
        ).toBe(true);

        const rivalWhileAlive = await startHubDaemon({
          vaultDir,
          hostname: "127.0.0.1",
          port: 0,
          route: "loopback",
          drainTimeoutMs: 2_000,
        });
        expect(rivalWhileAlive.ok).toBe(false);
        if (rivalWhileAlive.ok) {
          await rivalWhileAlive.value.stop("cleanup");
          return;
        }
        expect(rivalWhileAlive.error.kind).toBe("start-failed");
        if (rivalWhileAlive.error.kind === "start-failed") {
          expect(rivalWhileAlive.error.error.kind).toBe("hub-already-active");
        }

        proc.kill("SIGKILL");
        killed = true;
        await proc.exited;
      } finally {
        if (!killed) {
          proc.kill("SIGKILL");
          await proc.exited;
        }
      }

      const recovered = await startHubDaemon({
        vaultDir,
        hostname: "127.0.0.1",
        port: 0,
        route: "loopback",
        drainTimeoutMs: 2_000,
      });
      expect(recovered.ok).toBe(true);
      if (!recovered.ok) return;

      try {
        const state = recovered.value.hub.getState();
        expect(state.status).toBe("HubActive");
        if (state.status === "HubActive") {
          expect(Number(state.epoch)).toBe(2);
        }

        const ownerClient = createHubHttpClient({
          baseUrl: recovered.value.baseUrl,
          identity: recovered.value.identity,
          route: "loopback",
          crypto,
        });
        const health = await ownerClient.health();
        expect(health).toEqual({
          ok: true,
          value: {
            status: "HubActive",
            hubDeviceId: recovered.value.identity.deviceId,
            epoch: 2,
            route: "loopback",
          },
        });
      } finally {
        const stopped = await recovered.value.stop("post-sigkill-cleanup");
        expect(stopped.ok).toBe(true);
      }
    } finally {
      rmSync(vaultDir, { recursive: true, force: true });
    }
  });

  test("daemon blob fs adapter rejects duplicate temp files without overwriting", async () => {
    const root = mkdtempSync(join(tmpdir(), "cominutes-hubd-fs-"));
    try {
      const fsAdapter = createBunBlobFsAdapter(root);
      const firstTemp = await fsAdapter.writeTemp("sample", [Uint8Array.of(1)]);
      expect(firstTemp.ok).toBe(true);
      if (!firstTemp.ok) return;

      const dupTemp = await fsAdapter.writeTemp("sample", [Uint8Array.of(2)]);
      expect(dupTemp.ok).toBe(false);

      const stored = await fsAdapter.readFile(firstTemp.value);
      expect(stored.ok).toBe(true);
      if (stored.ok) {
        expect(stored.value).toEqual(Uint8Array.of(1));
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("daemon SQLite adapter serializes concurrent transactions without database-is-locked errors", async () => {
    const root = mkdtempSync(join(tmpdir(), "cominutes-hubd-sql-"));
    const dbPath = join(root, "concurrent.sqlite");
    const sqlA = createBunSqliteAdapter(dbPath);
    const sqlB = createBunSqliteAdapter(dbPath);
    try {
      const initRes = await sqlA.exec(
        "CREATE TABLE IF NOT EXISTS t (id INTEGER PRIMARY KEY);",
      );
      expect(initRes.ok).toBe(true);

      const [txA, txB] = await Promise.all([
        sqlA.transaction(async (tx) => {
          await Bun.sleep(25);
          return tx.run("INSERT INTO t VALUES (1);");
        }),
        sqlB.transaction((tx) => tx.run("INSERT INTO t VALUES (2);")),
      ]);
      expect(txA.ok).toBe(true);
      expect(txB.ok).toBe(true);
    } finally {
      sqlA.close();
      sqlB.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("startHubDaemon returns a structured storage error when vault.sqlite is a directory", async () => {
    const root = mkdtempSync(join(tmpdir(), "cominutes-hubd-dirdb-"));
    try {
      mkdirSync(join(root, "vault.sqlite"), { recursive: true });
      const dirStart = await startHubDaemon({
        vaultDir: root,
        hostname: "127.0.0.1",
        port: 0,
      });
      expect(dirStart.ok).toBe(false);
      if (!dirStart.ok) {
        expect(dirStart.error.kind).toBe("storage-error");
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("rejects a second daemon on the same vault without advancing queue epoch or invalidating active worker leases [I2.5]", async () => {
    const vaultDir = mkdtempSync(join(tmpdir(), "cominutes-hubd-excl-"));
    const crypto = createNodeEd25519CryptoAdapter();

    try {
      const workerIdRes = parseWorkerId("worker-excl-1");
      const workerIdentityRes = await generateDeviceIdentity(crypto);
      if (!workerIdRes.ok || !workerIdentityRes.ok) {
        throw new Error("worker setup failed");
      }

      const daemon1Res = await startHubDaemon({
        vaultDir,
        hostname: "127.0.0.1",
        port: 0,
        route: "loopback",
        drainTimeoutMs: 2_000,
      });
      expect(daemon1Res.ok).toBe(true);
      if (!daemon1Res.ok) return;
      const daemon1 = daemon1Res.value;

      try {
        const session = await daemon1.hub.createPairingSession(60_000);
        if (!session.ok) throw new Error("session failed");
        const qr = decodePairingQrPayload(session.value.qrPayload);
        if (!qr.ok) throw new Error("qr decode failed");
        const proof = signPairingProof(
          {
            qr: qr.value,
            verificationCode: session.value.verificationCode,
            candidateIdentity: workerIdentityRes.value,
            candidateLabel: "Active Worker",
          },
          crypto,
        );
        if (!proof.ok) throw new Error("sign proof failed");

        const workerClient = createHubHttpClient({
          baseUrl: daemon1.baseUrl,
          identity: workerIdentityRes.value,
          route: "loopback",
          crypto,
        });
        expect((await workerClient.completePairing(proof.value)).ok).toBe(true);

        expect(
          (
            await daemon1.hub.getRepository().createRecording({
              recordingId: "rec-excl-1",
              title: "Exclusion Recording",
              source: "desktop_macos",
              policy: DEFAULT_RECORDING_POLICY,
              durationMs: 3_000,
              createdAtMs: 1_700_000_000_000,
            })
          ).ok,
        ).toBe(true);

        expect(
          (
            await daemon1.hub.getQueue().enqueue(
              {
                jobId: "job-excl-1",
                recordingId: "rec-excl-1",
                stage: "Transcribe",
                policy: DEFAULT_RECORDING_POLICY,
                routing: { kind: "AnyEligible" },
                enqueuedAtMs: Date.now() - 1_000,
              },
              {
                stage: "Transcribe",
                recordingId: "rec-excl-1",
                tracks: [
                  {
                    trackRole: "local_mic",
                    audioPath: "/tmp/excl-sample.opus",
                  },
                ],
              },
            )
          ).ok,
        ).toBe(true);

        const workerReg: WorkerRegistration = {
          workerId: workerIdRes.value,
          deviceId: workerIdentityRes.value.deviceId,
          deviceClass: "self_hosted_server",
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

        const leased = await workerClient.workerLease(workerReg);
        expect(leased.ok).toBe(true);
        if (!leased.ok || leased.value.lease === null) {
          throw new Error("expected lease");
        }
        const lease = leased.value.lease;
        expect(lease.epoch).toBe(1);

        const daemon2Res = await startHubDaemon({
          vaultDir,
          hostname: "127.0.0.1",
          port: daemon1.port,
          route: "loopback",
          drainTimeoutMs: 2_000,
        });
        expect(daemon2Res.ok).toBe(false);
        if (daemon2Res.ok) {
          await daemon2Res.value.stop("cleanup");
          return;
        }
        expect(daemon2Res.error.kind).toBe("start-failed");
        if (daemon2Res.error.kind === "start-failed") {
          expect(daemon2Res.error.error.kind).toBe("hub-already-active");
        }

        const qAfter = await daemon1.hub.getQueue().getState();
        expect(qAfter.ok).toBe(true);
        if (qAfter.ok) {
          expect(qAfter.value.hubEpoch).toBe(1);
          expect(qAfter.value.jobs["job-excl-1"]?.state.status).toBe("Leased");
        }

        const artifact: WorkerJobArtifact = {
          kind: "transcribe",
          stage: "Transcribe",
          recordingId: "rec-excl-1",
          providerId: "local:whisper-cpp",
          effectiveLocality: "local",
          output: {
            providerId: "local:whisper-cpp",
            modelId: "whisper-base",
            locality: "local",
            segments: [
              {
                segmentId: "seg-excl-1",
                recordingId: "rec-excl-1",
                trackRole: "local_mic",
                speakerLabel: "Owner",
                startMs: 0,
                endMs: 1_500,
                text: "Original worker committed after rival daemon failed.",
              },
            ],
          },
        };
        const committed = await workerClient.workerCommit({
          jobId: lease.job.jobId,
          workerId: workerIdRes.value,
          epoch: lease.epoch,
          fencingToken: lease.fencingToken,
          payload: {
            providerId: "local:whisper-cpp",
            artefactLocality: "local",
          },
          artifact,
        });
        expect(committed).toEqual({
          ok: true,
          value: { artefactRevision: 1 },
        });
      } finally {
        await daemon1.stop("cleanup");
      }
    } finally {
      rmSync(vaultDir, { recursive: true, force: true });
    }
  });

  test("rejects out-of-range drainTimeoutMs in parseHubdArgs and startHubDaemon and keeps daemon stop consistent on failed drain", async () => {
    const invalidCliTimeouts = [
      "0",
      "-1",
      "300001",
      String(Number.MAX_SAFE_INTEGER),
      "Infinity",
      "NaN",
      "1.5",
    ];
    for (const raw of invalidCliTimeouts) {
      const parsed = parseHubdArgs(["--drain-timeout-ms", raw]);
      expect(parsed.ok).toBe(false);
    }

    const minCli = parseHubdArgs(["--drain-timeout-ms", "1"]);
    const maxCli = parseHubdArgs(["--drain-timeout-ms", "300000"]);
    expect(minCli.ok).toBe(true);
    expect(maxCli.ok).toBe(true);

    const vaultDir = mkdtempSync(join(tmpdir(), "cominutes-hubd-timeout-"));
    try {
      const invalidConfigTimeouts = [
        0,
        -1,
        300_001,
        Number.MAX_SAFE_INTEGER,
        Number.POSITIVE_INFINITY,
        Number.NaN,
        1.5,
      ];
      for (const badTimeout of invalidConfigTimeouts) {
        const startRes = await startHubDaemon({
          vaultDir,
          hostname: "127.0.0.1",
          port: 0,
          drainTimeoutMs: badTimeout,
        });
        expect(startRes.ok).toBe(false);
        if (startRes.ok) {
          await startRes.value.stop("cleanup");
          return;
        }
        expect(startRes.error.kind).toBe("invalid-config");
      }

      const daemonRes = await startHubDaemon({
        vaultDir,
        hostname: "127.0.0.1",
        port: 0,
        drainTimeoutMs: 2_000,
      });
      expect(daemonRes.ok).toBe(true);
      if (!daemonRes.ok) return;
      const daemon = daemonRes.value;
      const boundPort = daemon.port;

      let stoppedCleanly = false;
      try {
        for (const badOverride of invalidConfigTimeouts) {
          const failedStop = await daemon.stop("override", badOverride);
          expect(failedStop.ok).toBe(false);
          if (!failedStop.ok) {
            expect(failedStop.error.kind).toBe("invalid-config");
          }
          expect(daemon.hub.getState().status).toBe("HubActive");
          expect(daemon.hub.getBoundListeners().length).toBe(1);
        }

        const queueWhileStillRunning = await daemon.hub.getQueue().getState();
        expect(queueWhileStillRunning.ok).toBe(true);

        const cleanStop = await daemon.stop("ok", 1_000);
        expect(cleanStop.ok).toBe(true);
        stoppedCleanly = cleanStop.ok;
        expect(daemon.hub.getState().status).toBe("ClientOnly");
        expect(daemon.hub.getBoundListeners().length).toBe(0);
      } finally {
        if (!stoppedCleanly) {
          await daemon.stop("cleanup", 1_000);
        }
      }

      let closed = false;
      try {
        await fetch(`http://127.0.0.1:${boundPort}/v1/health`);
      } catch {
        closed = true;
      }
      expect(closed).toBe(true);
    } finally {
      rmSync(vaultDir, { recursive: true, force: true });
    }
  });

  test("retries closing retained listener on subsequent daemon.stop() after partial-listeners-open and allows clean restart [I2.2]", async () => {
    const vaultDir = mkdtempSync(join(tmpdir(), "cominutes-hubd-retry-stop-"));
    const listenerIdRes = parseListenerHandleId("hubd-retry-loopback");
    if (!listenerIdRes.ok) throw new Error("listener id failed");
    const listenerId = listenerIdRes.value;

    const realHandles: BoundListener[] = [];
    let closeCalls = 0;
    const innerFactory = createBunHttpListenerFactory({
      id: listenerId,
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
        let failFirst = true;
        return ok({
          ...bound.value,
          async close(force) {
            closeCalls += 1;
            if (failFirst) {
              failFirst = false;
              throw new Error("transient daemon listener close failure");
            }
            await bound.value.close(force);
          },
        });
      },
    };

    try {
      const daemon1Res = await startHubDaemon({
        vaultDir,
        hostname: "127.0.0.1",
        port: 0,
        route: "loopback",
        drainTimeoutMs: 2_000,
        listeners: [flakyFactory],
      });
      expect(daemon1Res.ok).toBe(true);
      if (!daemon1Res.ok) return;
      const daemon1 = daemon1Res.value;
      const firstPort = daemon1.port;

      const stopAttempt1 = await daemon1.stop("attempt-1");
      expect(stopAttempt1.ok).toBe(false);
      if (!stopAttempt1.ok) {
        expect(stopAttempt1.error.kind).toBe("partial-listeners-open");
        if (stopAttempt1.error.kind === "partial-listeners-open") {
          expect(stopAttempt1.error.openListeners).toEqual([listenerId]);
        }
      }
      expect(closeCalls).toBe(1);
      expect(daemon1.hub.getState().status).toBe("HubDraining");
      expect(daemon1.hub.getBoundListeners().length).toBe(1);

      const stillListening = await fetch(
        `http://127.0.0.1:${firstPort}/v1/health`,
      );
      expect(stillListening.status).toBe(503);

      const stopAttempt2 = await daemon1.stop("attempt-2");
      expect(stopAttempt2.ok).toBe(true);
      if (stopAttempt2.ok) {
        expect(stopAttempt2.value.closedListenerCount).toBe(1);
      }
      expect(closeCalls).toBe(2);
      expect(daemon1.hub.getState().status).toBe("ClientOnly");
      expect(daemon1.hub.getBoundListeners().length).toBe(0);

      let closedAfterRetry = false;
      try {
        await fetch(`http://127.0.0.1:${firstPort}/v1/health`);
      } catch {
        closedAfterRetry = true;
      }
      expect(closedAfterRetry).toBe(true);

      const stopAttempt3 = await daemon1.stop("already-stopped");
      expect(stopAttempt3.ok).toBe(false);
      if (!stopAttempt3.ok) {
        expect(stopAttempt3.error.kind).toBe("invalid-transition");
      }

      const daemon2Res = await startHubDaemon({
        vaultDir,
        hostname: "127.0.0.1",
        port: 0,
        route: "loopback",
        drainTimeoutMs: 2_000,
      });
      expect(daemon2Res.ok).toBe(true);
      if (!daemon2Res.ok) return;
      try {
        const state2 = daemon2Res.value.hub.getState();
        expect(state2.status).toBe("HubActive");
        if (state2.status === "HubActive") {
          expect(Number(state2.epoch)).toBe(2);
        }
      } finally {
        expect((await daemon2Res.value.stop("cleanup")).ok).toBe(true);
      }
    } finally {
      for (const handle of realHandles) {
        await handle.close(true);
      }
      rmSync(vaultDir, { recursive: true, force: true });
    }
  });

  test("returns retryable cleanup handle when startHubDaemon rollback leaves partial listeners open and recovers to HubActive on restart [I2.2, I2.5]", async () => {
    const vaultDir = mkdtempSync(join(tmpdir(), "cominutes-hubd-rb-cleanup-"));
    const listener1IdRes = parseListenerHandleId("hubd-rb-listener-1");
    const listener2IdRes = parseListenerHandleId("hubd-rb-listener-2");
    if (!listener1IdRes.ok || !listener2IdRes.ok) {
      throw new Error("listener id failed");
    }
    const listener1Id = listener1IdRes.value;
    const listener2Id = listener2IdRes.value;

    const realHandles: BoundListener[] = [];
    let closeCalls = 0;
    let boundPort = 0;
    let closeFailuresRemaining = 2;

    const inner1 = createBunHttpListenerFactory({
      id: listener1Id,
      route: "loopback",
      hostname: "127.0.0.1",
      port: 0,
    });
    const flakyListener1: HubListenerFactory = {
      id: inner1.id,
      route: inner1.route,
      async start(handler) {
        const bound = await inner1.start(handler);
        if (!bound.ok) return bound;
        realHandles.push(bound.value);
        boundPort = bound.value.port;
        return ok({
          ...bound.value,
          async close(force) {
            closeCalls += 1;
            if (closeFailuresRemaining > 0) {
              closeFailuresRemaining -= 1;
              throw new Error(
                `injected startup rollback close failure ${closeCalls}`,
              );
            }
            await bound.value.close(force);
          },
        });
      },
    };

    const failingListener2: HubListenerFactory = {
      id: listener2Id,
      route: "lan_mdns",
      async start() {
        return err({
          kind: "bind-failed",
          listenerId: listener2Id,
          address: "0.0.0.0",
          port: 8742,
          message: "EADDRINUSE: listener 2 bind failed",
        });
      },
    };

    try {
      const startRes = await startHubDaemon({
        vaultDir,
        hostname: "127.0.0.1",
        port: 0,
        route: "loopback",
        drainTimeoutMs: 2_000,
        listeners: [flakyListener1, failingListener2],
      });
      expect(startRes.ok).toBe(false);
      if (startRes.ok) {
        await startRes.value.stop("unexpected");
        return;
      }
      expect(startRes.error.kind).toBe("start-failed");
      if (startRes.error.kind !== "start-failed") return;
      expect(startRes.error.error.kind).toBe("partial-listeners-open");
      expect(closeCalls).toBe(1);
      expect(boundPort).toBeGreaterThan(0);

      const cleanup = startRes.error.cleanup;
      expect(typeof cleanup).toBe("function");
      if (cleanup === undefined) return;

      const stillOpen = await fetch(`http://127.0.0.1:${boundPort}/v1/health`);
      expect(stillOpen.status).toBe(503);

      const cleanupRetry1 = await cleanup();
      expect(cleanupRetry1.ok).toBe(false);
      if (!cleanupRetry1.ok) {
        expect(cleanupRetry1.error.kind).toBe("partial-listeners-open");
      }
      expect(closeCalls).toBe(2);

      const cleanupRetry2 = await cleanup();
      expect(cleanupRetry2.ok).toBe(true);
      expect(closeCalls).toBe(3);

      const cleanupIdempotent = await cleanup();
      expect(cleanupIdempotent.ok).toBe(true);
      expect(closeCalls).toBe(3);

      let portClosed = false;
      try {
        await fetch(`http://127.0.0.1:${boundPort}/v1/health`);
      } catch {
        portClosed = true;
      }
      expect(portClosed).toBe(true);

      const inspectSql = createBunSqliteAdapter(join(vaultDir, "vault.sqlite"));
      try {
        const metaRow = await inspectSql.get(
          `SELECT active_state, active_controller_id FROM hub_meta WHERE singleton = 1`,
        );
        expect(metaRow).toEqual({
          ok: true,
          value: { active_state: "ClientOnly", active_controller_id: null },
        });
      } finally {
        inspectSql.close();
      }

      const restarted = await startHubDaemon({
        vaultDir,
        hostname: "127.0.0.1",
        port: 0,
        route: "loopback",
        drainTimeoutMs: 2_000,
      });
      expect(restarted.ok).toBe(true);
      if (!restarted.ok) return;
      try {
        expect(restarted.value.hub.getState().status).toBe("HubActive");
      } finally {
        expect((await restarted.value.stop("cleanup")).ok).toBe(true);
      }
    } finally {
      for (const handle of realHandles) {
        await handle.close(true);
      }
      rmSync(vaultDir, { recursive: true, force: true });
    }
  });

  test("retries Bun HTTP server stop() after a one-time rejection without short-circuiting closed flag, frees port and reaches ClientOnly [I2.2]", async () => {
    const vaultDir = mkdtempSync(join(tmpdir(), "cominutes-hubd-bun-stop-"));
    const originalServe = Bun.serve.bind(Bun);
    const cleanupStops: Array<() => Promise<void>> = [];
    let stopCalls = 0;

    const serveSpy = spyOn(Bun, "serve");
    serveSpy.mockImplementation((options) => {
      const realServer = originalServe(options);
      const originalStop = realServer.stop.bind(realServer);
      cleanupStops.push(() => originalStop(true));
      let failOnce = true;
      realServer.stop = async (closeActiveConnections?: boolean) => {
        stopCalls += 1;
        if (failOnce) {
          failOnce = false;
          throw new Error("injected Bun server stop rejection");
        }
        return originalStop(closeActiveConnections);
      };
      return realServer;
    });

    try {
      const daemonRes = await startHubDaemon({
        vaultDir,
        hostname: "127.0.0.1",
        port: 0,
        route: "loopback",
        drainTimeoutMs: 2_000,
      });
      expect(daemonRes.ok).toBe(true);
      if (!daemonRes.ok) return;
      const daemon = daemonRes.value;
      const boundPort = daemon.port;

      const attempt1 = await daemon.stop("attempt-1");
      expect(attempt1.ok).toBe(false);
      if (!attempt1.ok) {
        expect(attempt1.error.kind).toBe("partial-listeners-open");
      }
      expect(stopCalls).toBe(1);
      expect(daemon.hub.getState().status).toBe("HubDraining");
      expect(daemon.hub.getBoundListeners().length).toBe(1);

      const stillServing = await fetch(
        `http://127.0.0.1:${boundPort}/v1/health`,
      );
      expect(stillServing.status).toBe(503);

      const attempt2 = await daemon.stop("attempt-2");
      expect(attempt2.ok).toBe(true);
      expect(stopCalls).toBe(2);
      expect(daemon.hub.getState().status).toBe("ClientOnly");
      expect(daemon.hub.getBoundListeners().length).toBe(0);

      let connectionFailed = false;
      try {
        await fetch(`http://127.0.0.1:${boundPort}/v1/health`);
      } catch {
        connectionFailed = true;
      }
      expect(connectionFailed).toBe(true);
    } finally {
      serveSpy.mockRestore();
      for (const stopFn of cleanupStops) {
        try {
          await stopFn();
        } catch {
          continue;
        }
      }
      rmSync(vaultDir, { recursive: true, force: true });
    }
  });

  test("rejects oversized streamed request bodies in Bun HTTP listener immediately with 413 before EOF", async () => {
    const listenerIdRes = parseListenerHandleId("bun-stream-limit");
    if (!listenerIdRes.ok) throw new Error("listener id failed");

    let handlerCalls = 0;
    const factory = createBunHttpListenerFactory({
      id: listenerIdRes.value,
      route: "loopback",
      hostname: "127.0.0.1",
      port: 0,
      maxBodyBytes: 8,
    });

    const boundRes = await factory.start(async (req) => {
      handlerCalls += 1;
      return {
        status: 200,
        headers: { "content-type": "application/json; charset=utf-8" },
        body: JSON.stringify({
          bytes: req.body.byteLength,
          text: new TextDecoder().decode(req.body),
        }),
      };
    });
    expect(boundRes.ok).toBe(true);
    if (!boundRes.ok) return;
    const bound = boundRes.value;

    const sendStreamingRequest = (options: {
      readonly headers: Readonly<Record<string, string>>;
      readonly writeChunks: (req: ReturnType<typeof httpRequest>) => void;
      readonly timeoutMs: number;
    }): Promise<
      | {
          readonly kind: "response";
          readonly status: number;
          readonly body: string;
        }
      | { readonly kind: "timeout" }
    > =>
      new Promise((resolve, reject) => {
        let settled = false;
        const req = httpRequest(
          {
            hostname: "127.0.0.1",
            port: bound.port,
            method: "POST",
            path: "/v1/health",
            headers: options.headers,
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (chunk: Buffer | string) => {
              chunks.push(
                typeof chunk === "string" ? Buffer.from(chunk) : chunk,
              );
            });
            res.on("end", () => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              req.destroy();
              resolve({
                kind: "response",
                status: res.statusCode ?? 0,
                body: Buffer.concat(chunks).toString("utf8"),
              });
            });
          },
        );

        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          req.destroy();
          resolve({ kind: "timeout" });
        }, options.timeoutMs);

        req.on("error", (cause) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(cause);
        });

        options.writeChunks(req);
      });

    try {
      const exactLimit = await sendStreamingRequest({
        headers: { "transfer-encoding": "chunked" },
        timeoutMs: 500,
        writeChunks(req) {
          req.write("1234");
          req.write("5678");
          req.end();
        },
      });
      expect(exactLimit.kind).toBe("response");
      if (exactLimit.kind === "response") {
        expect(exactLimit.status).toBe(200);
        expect(JSON.parse(exactLimit.body)).toEqual({
          bytes: 8,
          text: "12345678",
        });
      }
      expect(handlerCalls).toBe(1);

      const singleChunkOverflow = await sendStreamingRequest({
        headers: { "transfer-encoding": "chunked" },
        timeoutMs: 150,
        writeChunks(req) {
          req.write("123456789");
        },
      });
      expect(singleChunkOverflow.kind).toBe("response");
      if (singleChunkOverflow.kind === "response") {
        expect(singleChunkOverflow.status).toBe(413);
        expect(JSON.parse(singleChunkOverflow.body)).toMatchObject({
          error: { code: "payload-too-large" },
        });
      }
      expect(handlerCalls).toBe(1);

      const multiChunkOverflow = await sendStreamingRequest({
        headers: { "transfer-encoding": "chunked" },
        timeoutMs: 250,
        writeChunks(req) {
          req.write("1234");
          setTimeout(() => {
            if (!req.destroyed) {
              req.write("56789");
            }
          }, 15);
        },
      });
      expect(multiChunkOverflow.kind).toBe("response");
      if (multiChunkOverflow.kind === "response") {
        expect(multiChunkOverflow.status).toBe(413);
        expect(JSON.parse(multiChunkOverflow.body)).toMatchObject({
          error: { code: "payload-too-large" },
        });
      }
      expect(handlerCalls).toBe(1);

      const oversizedHeader = await sendStreamingRequest({
        headers: { "content-length": "100" },
        timeoutMs: 150,
        writeChunks(req) {
          req.write("x");
        },
      });
      expect(oversizedHeader.kind).toBe("response");
      if (oversizedHeader.kind === "response") {
        expect(oversizedHeader.status).toBe(413);
        expect(JSON.parse(oversizedHeader.body)).toMatchObject({
          error: { code: "payload-too-large" },
        });
      }
      expect(handlerCalls).toBe(1);
    } finally {
      await bound.close(true);
    }
  });

  test("handles SIGTERM and SIGINT sent immediately upon hub_started in real cominutes-hubd subprocess and transitions SQLite to ClientOnly [I2.2]", async () => {
    const scriptPath = join(import.meta.dir, "..", "src", "daemon", "hubd.ts");
    const signals: readonly ("SIGTERM" | "SIGINT")[] = [
      "SIGTERM",
      "SIGINT",
      "SIGTERM",
      "SIGINT",
      "SIGTERM",
      "SIGINT",
    ];

    for (const signal of signals) {
      const vaultDir = mkdtempSync(join(tmpdir(), "cominutes-hubd-imm-sig-"));
      try {
        const proc = Bun.spawn(
          [
            process.execPath,
            scriptPath,
            "--vault",
            vaultDir,
            "--host",
            "127.0.0.1",
            "--port",
            "0",
          ],
          {
            stdout: "pipe",
            stderr: "pipe",
          },
        );

        const reader = proc.stdout.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        let startedLine = "";

        while (!startedLine.includes("\n")) {
          const chunk = await reader.read();
          if (chunk.done) break;
          buffer += decoder.decode(chunk.value, { stream: true });
          const nl = buffer.indexOf("\n");
          if (nl !== -1) {
            startedLine = buffer.slice(0, nl + 1);
            buffer = buffer.slice(nl + 1);
          }
        }

        proc.kill(signal);

        expect(startedLine.length).toBeGreaterThan(0);
        const startedJson: unknown = JSON.parse(startedLine.trim());
        expect(startedJson).toMatchObject({
          event: "hub_started",
          status: "HubActive",
          epoch: 1,
        });

        let remainingOut = buffer;
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) break;
          remainingOut += decoder.decode(chunk.value, { stream: true });
        }
        const exitCode = await proc.exited;
        expect(exitCode).toBe(0);
        expect(remainingOut.trim().length).toBeGreaterThan(0);
        const stoppedJson: unknown = JSON.parse(remainingOut.trim());
        expect(stoppedJson).toMatchObject({
          event: "hub_stopped",
          status: "ClientOnly",
          reason: signal,
          ok: true,
        });

        const inspectSql = createBunSqliteAdapter(
          join(vaultDir, "vault.sqlite"),
        );
        try {
          const metaRow = await inspectSql.get(
            `SELECT active_state, active_controller_id, active_epoch FROM hub_meta WHERE singleton = 1`,
          );
          expect(metaRow).toEqual({
            ok: true,
            value: {
              active_state: "ClientOnly",
              active_controller_id: null,
              active_epoch: null,
            },
          });
        } finally {
          inspectSql.close();
        }
      } finally {
        rmSync(vaultDir, { recursive: true, force: true });
      }
    }
  });

  test("runHubDaemonCli installs SIGINT/SIGTERM handlers before hub_started and drains cleanly on signals during or right after startup [I2.2]", async () => {
    const createSignalHarness = () => {
      const listeners: Record<HubDaemonSignal, Set<() => void>> = {
        SIGINT: new Set(),
        SIGTERM: new Set(),
      };
      return {
        listeners,
        onSignal(signal: HubDaemonSignal, listener: () => void) {
          listeners[signal].add(listener);
        },
        offSignal(signal: HubDaemonSignal, listener: () => void) {
          listeners[signal].delete(listener);
        },
        emit(signal: HubDaemonSignal): number {
          const snapshot = [...listeners[signal]];
          for (const listener of snapshot) {
            listener();
          }
          return snapshot.length;
        },
      };
    };

    const vaultImmediate = mkdtempSync(
      join(tmpdir(), "cominutes-hubd-cli-imm-"),
    );
    try {
      const signals = createSignalHarness();
      const stdoutLines: string[] = [];
      let deliveredOnStarted = 0;

      const exitCode = await runHubDaemonCli(
        ["--vault", vaultImmediate, "--host", "127.0.0.1", "--port", "0"],
        {
          onSignal: signals.onSignal,
          offSignal: signals.offSignal,
          writeStdout(chunk) {
            stdoutLines.push(chunk);
            if (chunk.includes("hub_started")) {
              expect(signals.listeners.SIGINT.size).toBe(1);
              expect(signals.listeners.SIGTERM.size).toBe(1);
              deliveredOnStarted = signals.emit("SIGTERM");
            }
          },
          writeStderr() {
            return;
          },
        },
      );

      expect(exitCode).toBe(0);
      expect(deliveredOnStarted).toBe(1);
      expect(signals.listeners.SIGINT.size).toBe(0);
      expect(signals.listeners.SIGTERM.size).toBe(0);
      expect(stdoutLines.length).toBe(2);
      expect(JSON.parse(stdoutLines[0] ?? "{}")).toMatchObject({
        event: "hub_started",
        status: "HubActive",
        epoch: 1,
      });
      expect(JSON.parse(stdoutLines[1] ?? "{}")).toMatchObject({
        event: "hub_stopped",
        status: "ClientOnly",
        reason: "SIGTERM",
        ok: true,
      });

      const inspectSql = createBunSqliteAdapter(
        join(vaultImmediate, "vault.sqlite"),
      );
      try {
        const metaRow = await inspectSql.get(
          `SELECT active_state, active_controller_id, active_epoch FROM hub_meta WHERE singleton = 1`,
        );
        expect(metaRow).toEqual({
          ok: true,
          value: {
            active_state: "ClientOnly",
            active_controller_id: null,
            active_epoch: null,
          },
        });
      } finally {
        inspectSql.close();
      }
    } finally {
      rmSync(vaultImmediate, { recursive: true, force: true });
    }

    const vaultDuringStart = mkdtempSync(
      join(tmpdir(), "cominutes-hubd-cli-during-"),
    );
    try {
      const signals = createSignalHarness();
      const stdoutLines: string[] = [];
      let deliveredDuringStart = 0;

      const exitCode = await runHubDaemonCli(
        ["--vault", vaultDuringStart, "--host", "127.0.0.1", "--port", "0"],
        {
          onSignal: signals.onSignal,
          offSignal: signals.offSignal,
          async startDaemon(config) {
            expect(signals.listeners.SIGINT.size).toBe(1);
            expect(signals.listeners.SIGTERM.size).toBe(1);
            deliveredDuringStart = signals.emit("SIGINT");
            return startHubDaemon(config);
          },
          writeStdout(chunk) {
            stdoutLines.push(chunk);
          },
          writeStderr() {
            return;
          },
        },
      );

      expect(exitCode).toBe(0);
      expect(deliveredDuringStart).toBe(1);
      expect(signals.listeners.SIGINT.size).toBe(0);
      expect(signals.listeners.SIGTERM.size).toBe(0);
      expect(stdoutLines.length).toBe(1);
      expect(JSON.parse(stdoutLines[0] ?? "{}")).toMatchObject({
        event: "hub_stopped",
        status: "ClientOnly",
        reason: "SIGINT",
        ok: true,
      });

      const inspectSql = createBunSqliteAdapter(
        join(vaultDuringStart, "vault.sqlite"),
      );
      try {
        const metaRow = await inspectSql.get(
          `SELECT active_state, active_controller_id, active_epoch FROM hub_meta WHERE singleton = 1`,
        );
        expect(metaRow).toEqual({
          ok: true,
          value: {
            active_state: "ClientOnly",
            active_controller_id: null,
            active_epoch: null,
          },
        });
      } finally {
        inspectSql.close();
      }
    } finally {
      rmSync(vaultDuringStart, { recursive: true, force: true });
    }

    const vaultStartFail = mkdtempSync(
      join(tmpdir(), "cominutes-hubd-cli-fail-"),
    );
    try {
      const signals = createSignalHarness();
      const stderrLines: string[] = [];
      let cleanupCalled = false;

      const exitCode = await runHubDaemonCli(
        ["--vault", vaultStartFail, "--host", "127.0.0.1", "--port", "0"],
        {
          onSignal: signals.onSignal,
          offSignal: signals.offSignal,
          async startDaemon() {
            signals.emit("SIGTERM");
            return err({
              kind: "start-failed",
              error: { kind: "no-listeners-configured" },
              cleanup: async () => {
                cleanupCalled = true;
                return ok(undefined);
              },
            });
          },
          writeStdout() {
            throw new Error("should not write stdout when start fails");
          },
          writeStderr(chunk) {
            stderrLines.push(chunk);
          },
        },
      );

      expect(exitCode).toBe(1);
      expect(cleanupCalled).toBe(true);
      expect(signals.listeners.SIGINT.size).toBe(0);
      expect(signals.listeners.SIGTERM.size).toBe(0);
      expect(stderrLines.length).toBe(1);
    } finally {
      rmSync(vaultStartFail, { recursive: true, force: true });
    }
  });
});
