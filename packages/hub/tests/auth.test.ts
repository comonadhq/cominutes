import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createVaultRepository,
  deriveDeviceId,
  parseDeviceId,
} from "@cominutes/core";
import {
  AUTH_HEADERS,
  authenticateRequest,
  canonicalEnvelopeTranscript,
  createNodeEd25519CryptoAdapter,
  createPeerRegistry,
  createReplayNonceCache,
  encodeAuthHeaders,
  generateDeviceIdentity,
  parseRequestEnvelopeFromHeaders,
  signRequestEnvelope,
} from "../src/auth/index";
import { createBunSqliteAdapter } from "@cominutes/runtime/bun";
import { HUB_ROUTES } from "../src/transport/index";

describe("Ed25519 device identity, request envelopes, replay guard and peer registry [I2.10, A4]", () => {
  test("generates Ed25519 keypairs with deterministic DeviceId derivation and fail-closed verification", async () => {
    const crypto = createNodeEd25519CryptoAdapter();
    const idA = await generateDeviceIdentity(crypto);
    const idB = await generateDeviceIdentity(crypto);
    expect(idA.ok).toBe(true);
    expect(idB.ok).toBe(true);
    if (!idA.ok || !idB.ok) return;

    const derived = await deriveDeviceId(idA.value.publicKeyHex, crypto);
    expect(derived).toEqual({ ok: true, value: idA.value.deviceId });
    expect(idA.value.deviceId).not.toBe(idB.value.deviceId);

    const payload = new TextEncoder().encode("cominutes-ed25519-test");
    const sig = crypto.signEd25519(payload, idA.value.privateKeyDer);
    expect(sig.byteLength).toBe(64);
    expect(crypto.verifyEd25519(payload, sig, idA.value.publicKeyHex)).toBe(
      true,
    );
    expect(crypto.verifyEd25519(payload, sig, idB.value.publicKeyHex)).toBe(
      false,
    );
    expect(
      crypto.verifyEd25519(
        new TextEncoder().encode("tampered"),
        sig,
        idA.value.publicKeyHex,
      ),
    ).toBe(false);
    expect(
      crypto.verifyEd25519(
        payload,
        new Uint8Array([1, 2, 3]),
        idA.value.publicKeyHex,
      ),
    ).toBe(false);
  });

  test("signs and verifies request envelopes and rejects tampering, clock skew and replay nonces [A4]", async () => {
    const crypto = createNodeEd25519CryptoAdapter();
    const sql = createBunSqliteAdapter(":memory:");
    try {
      const repo = createVaultRepository(sql, { hash: crypto });
      expect((await repo.initialize()).ok).toBe(true);
      const peers = createPeerRegistry(sql, crypto);
      expect((await peers.initialize()).ok).toBe(true);

      const identityRes = await generateDeviceIdentity(crypto);
      if (!identityRes.ok) throw new Error("keygen failed");
      const identity = identityRes.value;

      const regRes = await peers.registerPairedPeer({
        deviceId: identity.deviceId,
        label: "MacBook Pro",
        publicKeyHex: identity.publicKeyHex,
        createdAtMs: 1_700_000_000_000,
      });
      expect(regRes.ok).toBe(true);

      const body = new TextEncoder().encode(JSON.stringify({ ops: [] }));
      const bodySha256 = await crypto.sha256Hex([body]);
      const nowMs = 1_700_000_100_000;
      const replayCache = createReplayNonceCache({
        windowMs: 120_000,
        maxEntries: 100,
      });

      const signed = await signRequestEnvelope(
        {
          identity,
          timestampMs: nowMs,
          nonce: "nonce_0123456789abcdef",
          method: "POST",
          path: "/v1/sync/ops",
          body,
        },
        crypto,
      );
      expect(signed.ok).toBe(true);
      if (!signed.ok) return;

      const headers = encodeAuthHeaders(signed.value, "tailscale");
      const parsed = parseRequestEnvelopeFromHeaders(
        headers,
        "POST",
        "/v1/sync/ops",
        bodySha256,
      );
      expect(parsed).toEqual(signed);

      const tamperedSigHeaders: Record<string, string> = {
        ...headers,
        [AUTH_HEADERS.signature]: "00".repeat(64),
      };
      const forgedAuth = await authenticateRequest({
        headers: tamperedSigHeaders,
        method: "POST",
        path: "/v1/sync/ops",
        body,
        route: "tailscale",
        nowMs,
        maxClockSkewMs: 60_000,
        peers,
        replayCache,
        crypto,
      });
      expect(forgedAuth).toEqual({
        ok: false,
        error: { kind: "invalid-signature", deviceId: identity.deviceId },
      });

      const firstAuth = await authenticateRequest({
        headers,
        method: "POST",
        path: "/v1/sync/ops",
        body,
        route: "tailscale",
        nowMs,
        maxClockSkewMs: 60_000,
        peers,
        replayCache,
        crypto,
      });
      expect(firstAuth.ok).toBe(true);

      const replayedAuth = await authenticateRequest({
        headers,
        method: "POST",
        path: "/v1/sync/ops",
        body,
        route: "tailscale",
        nowMs: nowMs + 1_000,
        maxClockSkewMs: 60_000,
        peers,
        replayCache,
        crypto,
      });
      expect(replayedAuth).toEqual({
        ok: false,
        error: {
          kind: "replay-detected",
          deviceId: identity.deviceId,
          nonce: "nonce_0123456789abcdef",
        },
      });

      const bodyTampered = await authenticateRequest({
        headers,
        method: "POST",
        path: "/v1/sync/ops",
        body: new TextEncoder().encode('{"ops":["evil"]}'),
        route: "tailscale",
        nowMs,
        maxClockSkewMs: 60_000,
        peers,
        replayCache,
        crypto,
      });
      expect(bodyTampered.ok).toBe(false);
      if (!bodyTampered.ok) {
        expect(bodyTampered.error.kind).toBe("body-digest-mismatch");
      }

      const staleSigned = await signRequestEnvelope(
        {
          identity,
          timestampMs: nowMs - 60_001,
          nonce: "nonce_stale_timestamp_1",
          method: "GET",
          path: "/v1/health",
          body: new Uint8Array(),
        },
        crypto,
      );
      if (!staleSigned.ok) throw new Error("sign failed");
      const staleAuth = await authenticateRequest({
        headers: encodeAuthHeaders(staleSigned.value, "loopback"),
        method: "GET",
        path: "/v1/health",
        body: new Uint8Array(),
        route: "loopback",
        nowMs,
        maxClockSkewMs: 60_000,
        peers,
        replayCache,
        crypto,
      });
      expect(staleAuth.ok).toBe(false);
      if (!staleAuth.ok) {
        expect(staleAuth.error.kind).toBe("clock-skew-exceeded");
      }

      const futureSigned = await signRequestEnvelope(
        {
          identity,
          timestampMs: nowMs + 60_001,
          nonce: "nonce_future_timestamp_1",
          method: "GET",
          path: "/v1/health",
          body: new Uint8Array(),
        },
        crypto,
      );
      if (!futureSigned.ok) throw new Error("sign failed");
      const futureAuth = await authenticateRequest({
        headers: encodeAuthHeaders(futureSigned.value, "loopback"),
        method: "GET",
        path: "/v1/health",
        body: new Uint8Array(),
        route: "loopback",
        nowMs,
        maxClockSkewMs: 60_000,
        peers,
        replayCache,
        crypto,
      });
      expect(futureAuth.ok).toBe(false);
      if (!futureAuth.ok) {
        expect(futureAuth.error.kind).toBe("clock-skew-exceeded");
      }
    } finally {
      sql.close();
    }
  });

  test("peer revocation persists across SQLite reopen, is idempotent, non-resurrectable and blocks every route [I2.10, A4]", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cominutes-hub-peers-"));
    const dbPath = join(dir, "vault.sqlite");
    const crypto = createNodeEd25519CryptoAdapter();

    try {
      const peerIdRes = await generateDeviceIdentity(crypto);
      if (!peerIdRes.ok) throw new Error("keygen failed");
      const peerIdentity = peerIdRes.value;

      const sql1 = createBunSqliteAdapter(dbPath);
      try {
        const repo1 = createVaultRepository(sql1, { hash: crypto });
        expect((await repo1.initialize()).ok).toBe(true);
        const peers1 = createPeerRegistry(sql1, crypto);
        expect((await peers1.initialize()).ok).toBe(true);

        const reg = await peers1.registerPairedPeer({
          deviceId: peerIdentity.deviceId,
          label: "Stolen Phone",
          publicKeyHex: peerIdentity.publicKeyHex,
          createdAtMs: 1_700_000_000_000,
        });
        expect(reg.ok).toBe(true);

        const rev1 = await peers1.revokePeer(
          peerIdentity.deviceId,
          "device-lost",
          1_700_000_050_000,
        );
        expect(rev1.ok).toBe(true);
        if (!rev1.ok) return;
        expect(rev1.value.peer.status).toBe("Revoked");
        expect(rev1.value.peer.revokedReason).toBe("device-lost");

        const rev2 = await peers1.revokePeer(
          peerIdentity.deviceId,
          "duplicate-call",
          1_700_000_060_000,
        );
        expect(rev2.ok).toBe(true);
        if (!rev2.ok) return;
        expect(rev2.value.peer).toEqual(rev1.value.peer);

        const resurrect = await peers1.registerPairedPeer({
          deviceId: peerIdentity.deviceId,
          label: "Resurrected Phone",
          publicKeyHex: peerIdentity.publicKeyHex,
          createdAtMs: 1_700_000_070_000,
        });
        expect(resurrect).toEqual({
          ok: false,
          error: { kind: "peer-revoked", deviceId: peerIdentity.deviceId },
        });
      } finally {
        sql1.close();
      }

      const sql2 = createBunSqliteAdapter(dbPath);
      try {
        const peers2 = createPeerRegistry(sql2, crypto);
        expect((await peers2.initialize()).ok).toBe(true);
        const replayCache = createReplayNonceCache();
        const nowMs = 1_700_000_200_000;

        for (const [index, route] of HUB_ROUTES.entries()) {
          const signed = await signRequestEnvelope(
            {
              identity: peerIdentity,
              timestampMs: nowMs,
              nonce: `nonce_revoked_route_${index}_abcdef`,
              method: "GET",
              path: "/v1/health",
              body: new Uint8Array(),
            },
            crypto,
          );
          if (!signed.ok) throw new Error("sign failed");
          const auth = await authenticateRequest({
            headers: encodeAuthHeaders(signed.value, route),
            method: "GET",
            path: "/v1/health",
            body: new Uint8Array(),
            route,
            nowMs,
            maxClockSkewMs: 60_000,
            peers: peers2,
            replayCache,
            crypto,
          });
          expect(auth).toEqual({
            ok: false,
            error: { kind: "peer-revoked", deviceId: peerIdentity.deviceId },
          });
        }

        const unknownId = parseDeviceId(`dev_${"ff".repeat(16)}`);
        if (!unknownId.ok) throw new Error("parse failed");
        const unknownRevoke = await peers2.revokePeer(
          unknownId.value,
          "missing",
          nowMs,
        );
        expect(unknownRevoke).toEqual({
          ok: false,
          error: { kind: "peer-not-found", deviceId: unknownId.value },
        });
      } finally {
        sql2.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("replay guard enforces exact 2x clock-skew boundary and isolates per-device floods without evicting unexpired nonces", async () => {
    const crypto = createNodeEd25519CryptoAdapter();
    const sql = createBunSqliteAdapter(":memory:");
    try {
      const peers = createPeerRegistry(sql, crypto);
      expect((await peers.initialize()).ok).toBe(true);

      const attackerRes = await generateDeviceIdentity(crypto);
      const ownerRes = await generateDeviceIdentity(crypto);
      if (!attackerRes.ok || !ownerRes.ok) throw new Error("keygen failed");

      expect(
        (
          await peers.registerPairedPeer({
            deviceId: attackerRes.value.deviceId,
            label: "Flooding Peer",
            publicKeyHex: attackerRes.value.publicKeyHex,
            createdAtMs: 1_000,
          })
        ).ok,
      ).toBe(true);
      expect(
        (
          await peers.registerPairedPeer({
            deviceId: ownerRes.value.deviceId,
            label: "Vault Owner",
            publicKeyHex: ownerRes.value.publicKeyHex,
            createdAtMs: 1_000,
          })
        ).ok,
      ).toBe(true);

      const maxClockSkewMs = 60_000;
      const replayCache = createReplayNonceCache({
        windowMs: 2 * maxClockSkewMs,
        maxEntries: 10,
        maxEntriesPerDevice: 3,
      });

      const t0 = 1_700_000_000_000;
      const futureEdgeSigned = await signRequestEnvelope(
        {
          identity: attackerRes.value,
          timestampMs: t0 + maxClockSkewMs,
          nonce: "nonce_boundary_replay_01",
          method: "GET",
          path: "/v1/health",
          body: new Uint8Array(),
        },
        crypto,
      );
      if (!futureEdgeSigned.ok) throw new Error("sign failed");
      const futureEdgeHeaders = encodeAuthHeaders(
        futureEdgeSigned.value,
        "loopback",
      );

      const accepted = await authenticateRequest({
        headers: futureEdgeHeaders,
        method: "GET",
        path: "/v1/health",
        body: new Uint8Array(),
        route: "loopback",
        nowMs: t0,
        maxClockSkewMs,
        peers,
        replayCache,
        crypto,
      });
      expect(accepted.ok).toBe(true);

      const replayAtExactBoundary = await authenticateRequest({
        headers: futureEdgeHeaders,
        method: "GET",
        path: "/v1/health",
        body: new Uint8Array(),
        route: "loopback",
        nowMs: t0 + 2 * maxClockSkewMs,
        maxClockSkewMs,
        peers,
        replayCache,
        crypto,
      });
      expect(replayAtExactBoundary).toEqual({
        ok: false,
        error: {
          kind: "replay-detected",
          deviceId: attackerRes.value.deviceId,
          nonce: "nonce_boundary_replay_01",
        },
      });

      const floodBase = t0 + 3 * maxClockSkewMs;
      const floodNonces = [
        "nonce_flood_item_0001",
        "nonce_flood_item_0002",
        "nonce_flood_item_0003",
      ];
      for (const nonce of floodNonces) {
        const res = replayCache.checkAndRecord(
          attackerRes.value.deviceId,
          nonce,
          floodBase,
        );
        expect(res.ok).toBe(true);
      }

      const floodRejected = replayCache.checkAndRecord(
        attackerRes.value.deviceId,
        "nonce_flood_item_0004",
        floodBase,
      );
      expect(floodRejected).toEqual({
        ok: false,
        error: { kind: "replay-cache-full", maxEntries: 3 },
      });

      const firstNotEvicted = replayCache.checkAndRecord(
        attackerRes.value.deviceId,
        "nonce_flood_item_0001",
        floodBase + 1_000,
      );
      expect(firstNotEvicted).toEqual({
        ok: false,
        error: {
          kind: "replay-detected",
          deviceId: attackerRes.value.deviceId,
          nonce: "nonce_flood_item_0001",
        },
      });

      const ownerStillAllowed = replayCache.checkAndRecord(
        ownerRes.value.deviceId,
        "nonce_owner_revoke_0001",
        floodBase + 1_000,
      );
      expect(ownerStillAllowed.ok).toBe(true);
    } finally {
      sql.close();
    }
  });

  test("canonicalEnvelopeTranscript uses unambiguous length-prefixed framing that prevents cross-field delimiter collisions", async () => {
    const crypto = createNodeEd25519CryptoAdapter();
    const idRes = await generateDeviceIdentity(crypto);
    if (!idRes.ok) throw new Error("keygen failed");

    const transcriptA = canonicalEnvelopeTranscript({
      deviceId: idRes.value.deviceId,
      timestampMs: 1_700_000_000_000,
      nonce: "nonce_0123456789abcdef",
      method: "GET",
      path: "/v1/health\naa",
      bodySha256: "bb",
    });
    const transcriptB = canonicalEnvelopeTranscript({
      deviceId: idRes.value.deviceId,
      timestampMs: 1_700_000_000_000,
      nonce: "nonce_0123456789abcdef",
      method: "GET",
      path: "/v1/health",
      bodySha256: "aa\nbb",
    });

    expect(Buffer.from(transcriptA).equals(Buffer.from(transcriptB))).toBe(
      false,
    );
    const view = new DataView(
      transcriptA.buffer,
      transcriptA.byteOffset,
      transcriptA.byteLength,
    );
    expect(view.getUint32(0, false)).toBe(7);
    expect(view.getUint32(4, false)).toBe("cominutes-hub-auth-v1".length);
  });
});
