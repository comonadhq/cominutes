import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createNodeEd25519CryptoAdapter,
  createPeerRegistry,
  generateDeviceIdentity,
} from "../src/auth/index";
import { createBunSqliteAdapter } from "@cominutes/runtime/bun";
import {
  canonicalPairingTranscript,
  createPairingService,
  decodePairingQrPayload,
  encodePairingQrPayload,
  normalizeVerificationCode,
  signPairingProof,
  type PairingQrPayload,
} from "../src/pairing/index";

describe("Ed25519 single-use device pairing [I2.10, A4]", () => {
  test("QR payload codec satisfies parse(print(x)) = Right(x) and rejects malformed payloads", async () => {
    const crypto = createNodeEd25519CryptoAdapter();
    const hubIdRes = await generateDeviceIdentity(crypto);
    if (!hubIdRes.ok) throw new Error("keygen failed");

    const payload: PairingQrPayload = {
      version: 1,
      sessionId: "pair_0123456789abcdef0123456789abcdef",
      hubDeviceId: hubIdRes.value.deviceId,
      hubPublicKeyHex: hubIdRes.value.publicKeyHex,
      challengeHex: "ab".repeat(32),
      expiresAtMs: 1_700_000_300_000,
    };

    const encoded = encodePairingQrPayload(payload);
    expect(encoded.startsWith("cominutes-pair://v1?data=")).toBe(true);
    expect(decodePairingQrPayload(encoded)).toEqual({
      ok: true,
      value: payload,
    });

    expect(decodePairingQrPayload("https://example.invalid/pair").ok).toBe(
      false,
    );
    expect(decodePairingQrPayload("cominutes-pair://v1?data=%%%").ok).toBe(
      false,
    );
    expect(decodePairingQrPayload("cominutes-pair://v1").ok).toBe(false);

    const normalizedOnce = normalizeVerificationCode(" k7m2-p9x4 ");
    expect(normalizedOnce).toBe("K7M2-P9X4");
    expect(normalizeVerificationCode(normalizedOnce)).toBe(normalizedOnce);
    expect(normalizeVerificationCode("k7m2p9x4")).toBe("K7M2-P9X4");
  });

  test("completes pairing via QR + short code, persists across restart, and rejects replay [A4]", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cominutes-hub-pairing-"));
    const dbPath = join(dir, "vault.sqlite");
    const crypto = createNodeEd25519CryptoAdapter();

    try {
      const hubIdentityRes = await generateDeviceIdentity(crypto);
      const clientIdentityRes = await generateDeviceIdentity(crypto);
      if (!hubIdentityRes.ok || !clientIdentityRes.ok) {
        throw new Error("keygen failed");
      }
      const hubIdentity = hubIdentityRes.value;
      const clientIdentity = clientIdentityRes.value;

      const sql1 = createBunSqliteAdapter(dbPath);
      let savedRequest: Awaited<ReturnType<typeof signPairingProof>>;
      try {
        const peers = createPeerRegistry(sql1, crypto);
        expect((await peers.initialize()).ok).toBe(true);
        const pairing = createPairingService({
          sql: sql1,
          peers,
          crypto,
          hubIdentity,
        });

        const sessionRes = await pairing.createSession({
          nowMs: 1_700_000_000_000,
          ttlMs: 300_000,
        });
        expect(sessionRes.ok).toBe(true);
        if (!sessionRes.ok) return;
        const session = sessionRes.value;

        const qrDecoded = decodePairingQrPayload(session.qrPayload);
        expect(qrDecoded.ok).toBe(true);
        if (!qrDecoded.ok) return;
        expect(qrDecoded.value.hubDeviceId).toBe(hubIdentity.deviceId);
        expect(qrDecoded.value.hubPublicKeyHex).toBe(hubIdentity.publicKeyHex);
        expect(qrDecoded.value.challengeHex).toBe(session.challengeHex);
        expect(qrDecoded.value.expiresAtMs).toBe(session.expiresAtMs);

        savedRequest = signPairingProof(
          {
            qr: qrDecoded.value,
            verificationCode: session.verificationCode,
            candidateIdentity: clientIdentity,
            candidateLabel: "Field iPhone",
          },
          crypto,
        );
        expect(savedRequest.ok).toBe(true);
        if (!savedRequest.ok) return;

        const completed = await pairing.completeSession(
          savedRequest.value,
          1_700_000_010_000,
        );
        expect(completed.ok).toBe(true);
        if (!completed.ok) return;
        expect(completed.value.status).toBe("Paired");
        expect(completed.value.deviceId).toBe(clientIdentity.deviceId);
        expect(completed.value.label).toBe("Field iPhone");

        const immediateReplay = await pairing.completeSession(
          savedRequest.value,
          1_700_000_020_000,
        );
        expect(immediateReplay).toEqual({
          ok: false,
          error: { kind: "session-replayed", sessionId: session.sessionId },
        });
      } finally {
        sql1.close();
      }

      const sql2 = createBunSqliteAdapter(dbPath);
      try {
        const peers2 = createPeerRegistry(sql2, crypto);
        expect((await peers2.initialize()).ok).toBe(true);
        const pairing2 = createPairingService({
          sql: sql2,
          peers: peers2,
          crypto,
          hubIdentity,
        });

        const persistedPeer = await peers2.getPeer(clientIdentity.deviceId);
        expect(persistedPeer.ok).toBe(true);
        if (!persistedPeer.ok) return;
        expect(persistedPeer.value?.status).toBe("Paired");

        if (savedRequest.ok) {
          const replayAfterRestart = await pairing2.completeSession(
            savedRequest.value,
            1_700_000_030_000,
          );
          expect(replayAfterRestart.ok).toBe(false);
          if (!replayAfterRestart.ok) {
            expect(replayAfterRestart.error.kind).toBe("session-replayed");
          }
        }
      } finally {
        sql2.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("rejects expired sessions, wrong verification codes, tampered signatures, mismatched DeviceIds and revoked peers [I2.10, A4]", async () => {
    const crypto = createNodeEd25519CryptoAdapter();
    const sql = createBunSqliteAdapter(":memory:");
    try {
      const hubIdRes = await generateDeviceIdentity(crypto);
      const clientARes = await generateDeviceIdentity(crypto);
      const clientBRes = await generateDeviceIdentity(crypto);
      if (!hubIdRes.ok || !clientARes.ok || !clientBRes.ok) {
        throw new Error("keygen failed");
      }

      const peers = createPeerRegistry(sql, crypto);
      expect((await peers.initialize()).ok).toBe(true);
      const pairing = createPairingService({
        sql,
        peers,
        crypto,
        hubIdentity: hubIdRes.value,
        maxFailedAttempts: 2,
      });

      const expSessionRes = await pairing.createSession({
        nowMs: 1_000,
        ttlMs: 5_000,
      });
      if (!expSessionRes.ok) throw new Error("session failed");
      const expQr = decodePairingQrPayload(expSessionRes.value.qrPayload);
      if (!expQr.ok) throw new Error("qr decode failed");
      const expReq = signPairingProof(
        {
          qr: expQr.value,
          verificationCode: expSessionRes.value.verificationCode,
          candidateIdentity: clientARes.value,
          candidateLabel: "Late Device",
        },
        crypto,
      );
      if (!expReq.ok) throw new Error("sign failed");
      const expired = await pairing.completeSession(expReq.value, 6_001);
      expect(expired).toEqual({
        ok: false,
        error: {
          kind: "session-expired",
          sessionId: expSessionRes.value.sessionId,
        },
      });

      const codeSessionRes = await pairing.createSession({
        nowMs: 10_000,
        ttlMs: 60_000,
      });
      if (!codeSessionRes.ok) throw new Error("session failed");
      const codeQr = decodePairingQrPayload(codeSessionRes.value.qrPayload);
      if (!codeQr.ok) throw new Error("qr decode failed");

      const wrongCodeReq = signPairingProof(
        {
          qr: codeQr.value,
          verificationCode: "ZZZZ-ZZZZ",
          candidateIdentity: clientARes.value,
          candidateLabel: "Wrong Code",
        },
        crypto,
      );
      if (!wrongCodeReq.ok) throw new Error("sign failed");

      const attempt1 = await pairing.completeSession(
        wrongCodeReq.value,
        11_000,
      );
      expect(attempt1.ok).toBe(false);
      if (!attempt1.ok) {
        expect(attempt1.error.kind).toBe("invalid-verification-code");
      }

      const attempt2 = await pairing.completeSession(
        wrongCodeReq.value,
        12_000,
      );
      expect(attempt2.ok).toBe(false);
      if (!attempt2.ok) {
        expect(attempt2.error.kind).toBe("session-locked");
      }

      const rightCodeAfterLock = signPairingProof(
        {
          qr: codeQr.value,
          verificationCode: codeSessionRes.value.verificationCode,
          candidateIdentity: clientARes.value,
          candidateLabel: "After Lock",
        },
        crypto,
      );
      if (!rightCodeAfterLock.ok) throw new Error("sign failed");
      const lockedOut = await pairing.completeSession(
        rightCodeAfterLock.value,
        13_000,
      );
      expect(lockedOut.ok).toBe(false);
      if (!lockedOut.ok) {
        expect(lockedOut.error.kind).toBe("session-locked");
      }

      const tamperSessionRes = await pairing.createSession({
        nowMs: 20_000,
        ttlMs: 60_000,
      });
      if (!tamperSessionRes.ok) throw new Error("session failed");
      const tamperQr = decodePairingQrPayload(tamperSessionRes.value.qrPayload);
      if (!tamperQr.ok) throw new Error("qr decode failed");

      const validProof = signPairingProof(
        {
          qr: tamperQr.value,
          verificationCode: tamperSessionRes.value.verificationCode,
          candidateIdentity: clientARes.value,
          candidateLabel: "Honest Device",
        },
        crypto,
      );
      if (!validProof.ok) throw new Error("sign failed");

      const tamperedLabelRes = await pairing.completeSession(
        { ...validProof.value, candidateLabel: "Tampered Label" },
        21_000,
      );
      expect(tamperedLabelRes).toEqual({
        ok: false,
        error: { kind: "invalid-signature" },
      });

      const mismatchedIdRes = await pairing.completeSession(
        {
          ...validProof.value,
          candidateDeviceId: clientBRes.value.deviceId,
        },
        21_500,
      );
      expect(mismatchedIdRes.ok).toBe(false);
      if (!mismatchedIdRes.ok) {
        expect(mismatchedIdRes.error.kind).toBe("device-id-mismatch");
      }

      const pairedOk = await pairing.completeSession(validProof.value, 22_000);
      expect(pairedOk.ok).toBe(true);
      const revoked = await peers.revokePeer(
        clientARes.value.deviceId,
        "stolen",
        23_000,
      );
      expect(revoked.ok).toBe(true);

      const retrySessionRes = await pairing.createSession({
        nowMs: 24_000,
        ttlMs: 60_000,
      });
      if (!retrySessionRes.ok) throw new Error("session failed");
      const retryQr = decodePairingQrPayload(retrySessionRes.value.qrPayload);
      if (!retryQr.ok) throw new Error("qr decode failed");
      const retryProof = signPairingProof(
        {
          qr: retryQr.value,
          verificationCode: retrySessionRes.value.verificationCode,
          candidateIdentity: clientARes.value,
          candidateLabel: "Stolen Device Retry",
        },
        crypto,
      );
      if (!retryProof.ok) throw new Error("sign failed");
      const resurrectAttempt = await pairing.completeSession(
        retryProof.value,
        25_000,
      );
      expect(resurrectAttempt).toEqual({
        ok: false,
        error: { kind: "peer-revoked", deviceId: clientARes.value.deviceId },
      });
    } finally {
      sql.close();
    }
  });

  test("canonicalPairingTranscript uses unambiguous length-prefixed framing that prevents cross-field delimiter collisions", async () => {
    const crypto = createNodeEd25519CryptoAdapter();
    const hubIdRes = await generateDeviceIdentity(crypto);
    const candIdRes = await generateDeviceIdentity(crypto);
    if (!hubIdRes.ok || !candIdRes.ok) throw new Error("keygen failed");

    const base = {
      hubDeviceId: hubIdRes.value.deviceId,
      hubPublicKeyHex: hubIdRes.value.publicKeyHex,
      expiresAtMs: 1_700_000_000_000,
      candidateDeviceId: candIdRes.value.deviceId,
      candidatePublicKeyHex: candIdRes.value.publicKeyHex,
      candidateLabel: "Mac",
    };

    const transcriptA = canonicalPairingTranscript({
      ...base,
      sessionId: "pair_01",
      challengeHex: "aa\nABCD-EFGH",
      verificationCode: "1111-2222",
      candidateLabel: "Mac",
    });
    const transcriptB = canonicalPairingTranscript({
      ...base,
      sessionId: "pair_01",
      challengeHex: "aa",
      verificationCode: "ABCD-EFGH\n1111-2222",
      candidateLabel: "Mac",
    });

    expect(Buffer.from(transcriptA).equals(Buffer.from(transcriptB))).toBe(
      false,
    );
    const view = new DataView(
      transcriptA.buffer,
      transcriptA.byteOffset,
      transcriptA.byteLength,
    );
    expect(view.getUint32(0, false)).toBe(10);
    expect(view.getUint32(4, false)).toBe("cominutes-hub-pair-v1".length);
  });
});
