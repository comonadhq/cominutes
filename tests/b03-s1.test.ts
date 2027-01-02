import { expect, test } from "bun:test";
import { ok } from "../packages/core/src/index";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createHubHttpClient,
  createNodeEd25519CryptoAdapter,
  decodePairingQrPayload,
  encodePairingQrPayload,
  generateDeviceIdentity,
  signPairingProof,
  type PairingQrPayload,
} from "../packages/hub/src/index";
import { parseHubdArgs, startHubDaemon } from "../packages/hub/src/daemon/hubd";

function compose<A, B, C>(g: (value: B) => C, f: (value: A) => B) {
  return (value: A) => g(f(value));
}

test("[control:hub-pairing-qr] identity and composition preserve all pairing fields", async () => {
  const identity = await generateDeviceIdentity(
    createNodeEd25519CryptoAdapter(),
  );
  if (!identity.ok) throw new Error(identity.error.kind);
  const payload: PairingQrPayload = {
    version: 1,
    sessionId: "pair_0123456789abcdef0123456789abcdef",
    hubDeviceId: identity.value.deviceId,
    hubPublicKeyHex: identity.value.publicKeyHex,
    challengeHex: "ab".repeat(32),
    expiresAtMs: 1_700_000_300_000,
  };
  const id = <T>(value: T) => value;
  const encode = encodePairingQrPayload;
  const decode = decodePairingQrPayload;
  const wire = encode(payload);
  const expected = ok(payload);
  expect(compose(id, encode)(payload)).toBe(wire);
  expect(compose(encode, id<PairingQrPayload>)(payload)).toBe(wire);
  expect(compose(id, decode)(wire)).toEqual(expected);
  expect(compose(decode, id<string>)(wire)).toEqual(expected);
  expect(compose(compose(decode, id<string>), encode)(payload)).toEqual(
    expected,
  );
  expect(compose(decode, compose(id<string>, encode))(payload)).toEqual(
    expected,
  );
});

test("[control:hub-daemon-owner] one daemon owns the vault and rejects a revoked peer's next signed request", async () => {
  const vaultDir = mkdtempSync(join(tmpdir(), "cominutes-proof-"));
  try {
    const args = parseHubdArgs(["--vault", vaultDir, "--port", "0"]);
    if (!args.ok || args.value.kind !== "run") throw new Error("Expected run");
    expect(args.value).toMatchObject({
      vaultDir,
      hostname: "127.0.0.1",
      route: "loopback",
      port: 0,
    });
    const started = await startHubDaemon(args.value);
    if (!started.ok) throw new Error(started.error.kind);
    const { hub, baseUrl, route, stop } = started.value;
    try {
      expect(hub.getState().status).toBe("HubActive");
      const rival = await startHubDaemon(args.value);
      if (rival.ok) await rival.value.stop();
      expect(rival).toMatchObject({
        ok: false,
        error: { kind: "start-failed", error: { kind: "hub-already-active" } },
      });
      const crypto = createNodeEd25519CryptoAdapter();
      const peer = await generateDeviceIdentity(crypto);
      if (!peer.ok) throw new Error(peer.error.kind);
      const session = await hub.createPairingSession();
      if (!session.ok) throw new Error(session.error.kind);
      const qr = decodePairingQrPayload(session.value.qrPayload);
      if (!qr.ok) throw new Error(qr.error.kind);
      const proof = signPairingProof(
        {
          qr: qr.value,
          verificationCode: session.value.verificationCode,
          candidateIdentity: peer.value,
          candidateLabel: "Test peer",
        },
        crypto,
      );
      if (!proof.ok) throw new Error(proof.error.kind);
      const client = createHubHttpClient({
        baseUrl,
        route,
        identity: peer.value,
        crypto,
      });
      expect((await client.completePairing(proof.value)).ok).toBe(true);
      expect(await client.health()).toMatchObject({
        ok: true,
        value: { epoch: 1, status: "HubActive" },
      });
      expect(
        (await hub.revokePeer(peer.value.deviceId, "Test revocation")).ok,
      ).toBe(true);
      expect(await client.health()).toMatchObject({
        ok: false,
        error: { status: 403, code: "peer-revoked" },
      });
    } finally {
      expect((await stop()).ok).toBe(true);
    }
    expect(hub.getState().status).toBe("ClientOnly");
  } finally {
    rmSync(vaultDir, { recursive: true, force: true });
  }
});
