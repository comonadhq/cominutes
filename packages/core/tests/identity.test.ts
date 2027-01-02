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

  test("revocation is idempotent and immediately de-authorizes a device", async () => {
    const keyRes = parseEd25519PublicKeyHex("b2".repeat(32));
    expect(keyRes.ok).toBe(true);
    if (!keyRes.ok) return;

    const idRes = await deriveDeviceId(keyRes.value, nodeSha256);
    expect(idRes.ok).toBe(true);
    if (!idRes.ok) return;

    const paired = createPairedDevice({
      deviceId: idRes.value,
      label: "MacBook Pro",
      publicKeyHex: keyRes.value,
      createdAtMs: 1_700_000_000_000,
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
});
