import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  createPairedDevice,
  deriveDeviceId,
  isDeviceAuthorized,
  parseDeviceId,
  parseEd25519PublicKeyHex,
  revokeDevice,
  type CryptoHashAdapter,
} from "../src/index";

const nodeSha256: CryptoHashAdapter = {
  async sha256Hex(chunks: readonly Uint8Array[]): Promise<string> {
    const hasher = createHash("sha256");
    for (const chunk of chunks) {
      hasher.update(chunk);
    }
    return hasher.digest("hex");
  },
};

describe("Ed25519 DeviceId identity and revocation", () => {
  test("deriveDeviceId deterministically derives a branded DeviceId from a 32-byte public key", async () => {
    const keyRes = parseEd25519PublicKeyHex("a1".repeat(32));
    expect(keyRes.ok).toBe(true);
    if (!keyRes.ok) return;

    const first = await deriveDeviceId(keyRes.value, nodeSha256);
    const second = await deriveDeviceId(keyRes.value, nodeSha256);
    expect(first).toEqual(second);
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(String(first.value).startsWith("dev_")).toBe(true);
    expect(String(first.value).length).toBe(36);
    expect(parseDeviceId(String(first.value))).toEqual(first);

    expect(parseEd25519PublicKeyHex("short").ok).toBe(false);
    expect(parseDeviceId("bad-id").ok).toBe(false);
  });

  test("createPairedDevice derives DeviceId from public key and rejects mismatched DeviceId", async () => {
    const keyRes = parseEd25519PublicKeyHex("b2".repeat(32));
    const wrongIdRes = parseDeviceId(`dev_${"0".repeat(32)}`);
    expect(keyRes.ok).toBe(true);
    expect(wrongIdRes.ok).toBe(true);
    if (!keyRes.ok || !wrongIdRes.ok) return;

    const mismatch = await createPairedDevice({
      deviceId: wrongIdRes.value,
      label: "MacBook Pro",
      publicKeyHex: keyRes.value,
      createdAtMs: 1_700_000_000_000,
      hash: nodeSha256,
    });
    expect(mismatch.ok).toBe(false);
    if (mismatch.ok) return;
    expect(mismatch.error.kind).toBe("device-id-mismatch");

    const paired = await createPairedDevice({
      label: "MacBook Pro",
      publicKeyHex: keyRes.value,
      createdAtMs: 1_700_000_000_000,
      hash: nodeSha256,
    });
    expect(paired.ok).toBe(true);
    if (!paired.ok) return;
    expect(isDeviceAuthorized(paired.value)).toBe(true);

    const revoked = revokeDevice(
      paired.value,
      1_700_000_010_000,
      "device-stolen",
    );
    expect(revoked.status).toBe("Revoked");
    expect(isDeviceAuthorized(revoked)).toBe(false);

    const revokedAgain = revokeDevice(
      revoked,
      1_700_000_020_000,
      "duplicate-revoke",
    );
    expect(revokedAgain).toEqual(revoked);
  });

  test("createPairedDevice snapshots caller input before awaiting hash derivation", async () => {
    const key1Res = parseEd25519PublicKeyHex("c3".repeat(32));
    const key2Res = parseEd25519PublicKeyHex("d4".repeat(32));
    expect(key1Res.ok).toBe(true);
    expect(key2Res.ok).toBe(true);
    if (!key1Res.ok || !key2Res.ok) return;

    const mutableInput = {
      label: "Mutable Device",
      publicKeyHex: key1Res.value,
      createdAtMs: 1_700_000_000_000,
      hash: {
        async sha256Hex(chunks: readonly Uint8Array[]): Promise<string> {
          mutableInput.publicKeyHex = key2Res.value;
          return nodeSha256.sha256Hex(chunks);
        },
      },
    };

    const paired = await createPairedDevice(mutableInput);
    expect(paired.ok).toBe(true);
    if (!paired.ok) return;
    expect(paired.value.publicKeyHex).toBe(key1Res.value);
    const expectedId = await deriveDeviceId(key1Res.value, nodeSha256);
    expect(expectedId).toEqual({ ok: true, value: paired.value.deviceId });
  });
});
