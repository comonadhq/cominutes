import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CLOUD_PROVIDER_IDS,
  createDesktopCredentialStore,
  type SafeStorageAdapter,
} from "../src/credentials/index";

function createFakeSafeStorage(options?: {
  readonly available?: boolean;
  readonly failEncryptWithSecret?: boolean;
}): SafeStorageAdapter {
  const available = options?.available ?? true;
  const xorKey = 0x5a;
  return {
    isEncryptionAvailable(): boolean {
      return available;
    },
    encryptString(plainText: string): Uint8Array {
      if (options?.failEncryptWithSecret) {
        throw new Error(`keychain locked while saving ${plainText}`);
      }
      const raw = Buffer.from(plainText, "utf8");
      const out = Buffer.alloc(raw.byteLength);
      for (let i = 0; i < raw.byteLength; i++) {
        out[i] = (raw[i] ?? 0) ^ xorKey;
      }
      return out;
    },
    decryptString(encrypted: Buffer): string {
      const out = Buffer.alloc(encrypted.byteLength);
      for (let i = 0; i < encrypted.byteLength; i++) {
        out[i] = (encrypted[i] ?? 0) ^ xorKey;
      }
      return out.toString("utf8");
    },
  };
}

describe("DesktopCredentialStore over Electron safeStorage [control:desktop-credentials-safe-storage]", () => {
  test("encrypts all 10 provider credentials with 0600 file permissions and never stores plaintext", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-creds-"));
    const filePath = join(workDir, "vault", "credentials.enc.json");
    try {
      let clock = 1_000;
      const store = createDesktopCredentialStore({
        filePath,
        safeStorage: createFakeSafeStorage(),
        nowMs: () => ++clock,
      });

      const initialStatuses = await store.listStatuses();
      expect(initialStatuses.ok).toBe(true);
      if (!initialStatuses.ok) return;
      expect(initialStatuses.value).toHaveLength(CLOUD_PROVIDER_IDS.length);
      expect(initialStatuses.value.every((s) => !s.configured)).toBe(true);

      for (const providerId of CLOUD_PROVIDER_IDS) {
        const syntheticKey = `synthetic-key-for-${providerId}-0001`;
        const saved = await store.setCredential(providerId, syntheticKey);
        expect(saved.ok).toBe(true);
        if (!saved.ok) return;
        expect(saved.value.providerId).toBe(providerId);
        expect(saved.value.configured).toBe(true);
        expect(saved.value.updatedAtMs).toBeGreaterThan(1_000);
        expect(JSON.stringify(saved.value)).not.toContain(syntheticKey);

        const decrypted = await store.getCredential(providerId);
        expect(decrypted).toEqual({ ok: true, value: syntheticKey });
      }

      const fileStat = await stat(filePath);
      expect(fileStat.mode & 0o777).toBe(0o600);

      const rawOnDisk = await readFile(filePath, "utf8");
      for (const providerId of CLOUD_PROVIDER_IDS) {
        expect(rawOnDisk).not.toContain(`synthetic-key-for-${providerId}-0001`);
      }

      const cleared = await store.clearCredential("cloud:openai");
      expect(cleared).toEqual({
        ok: true,
        value: {
          providerId: "cloud:openai",
          configured: false,
          updatedAtMs: undefined,
        },
      });
      const missing = await store.getCredential("cloud:openai");
      expect(missing).toEqual({
        ok: false,
        error: { kind: "not-configured", providerId: "cloud:openai" },
      });
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("fails closed when OS encryption is unavailable and redacts secrets from crypto errors", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-creds-closed-"));
    const filePath = join(workDir, "credentials.enc.json");
    try {
      const closedStore = createDesktopCredentialStore({
        filePath,
        safeStorage: createFakeSafeStorage({ available: false }),
      });

      const writeRes = await closedStore.setCredential(
        "cloud:anthropic",
        "synthetic-anthropic-secret-0001",
      );
      expect(writeRes.ok).toBe(false);
      if (!writeRes.ok) {
        expect(writeRes.error.kind).toBe("encryption-unavailable");
      }

      const readRes = await closedStore.getCredential("cloud:anthropic");
      expect(readRes.ok).toBe(false);
      if (!readRes.ok) {
        expect(readRes.error.kind).toBe("encryption-unavailable");
      }

      const leakyErrorStore = createDesktopCredentialStore({
        filePath,
        safeStorage: createFakeSafeStorage({ failEncryptWithSecret: true }),
      });
      const fixtureInput = "test-placeholder-value-0000";
      const errRes = await leakyErrorStore.setCredential(
        "cloud:groq",
        fixtureInput,
      );
      expect(errRes.ok).toBe(false);
      if (!errRes.ok) {
        expect(errRes.error.kind).toBe("crypto-error");
        if (errRes.error.kind === "crypto-error") {
          expect(errRes.error.message).not.toContain(fixtureInput);
          expect(errRes.error.message).toContain("[redacted-secret]");
        }
      }

      const emptySecret = await leakyErrorStore.setCredential(
        "cloud:groq",
        "   ",
      );
      expect(emptySecret.ok).toBe(false);
      if (!emptySecret.ok) {
        expect(emptySecret.error.kind).toBe("invalid-secret");
      }
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("serializes concurrent writes from two independent store instances targeting the same file", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-creds-race-"));
    const filePath = join(workDir, "shared-credentials.enc.json");
    try {
      const storeA = createDesktopCredentialStore({
        filePath,
        safeStorage: createFakeSafeStorage(),
        nowMs: () => 2_000,
      });
      const storeB = createDesktopCredentialStore({
        filePath,
        safeStorage: createFakeSafeStorage(),
        nowMs: () => 3_000,
      });

      const results = await Promise.all(
        CLOUD_PROVIDER_IDS.map((providerId, idx) => {
          const target = idx % 2 === 0 ? storeA : storeB;
          return target.setCredential(
            providerId,
            `synthetic-concurrent-${providerId}-${idx}`,
          );
        }),
      );
      expect(results.every((r) => r.ok)).toBe(true);

      for (let i = 0; i < CLOUD_PROVIDER_IDS.length; i++) {
        const providerId = CLOUD_PROVIDER_IDS[i];
        if (providerId === undefined) continue;
        const read = await storeA.getCredential(providerId);
        expect(read).toEqual({
          ok: true,
          value: `synthetic-concurrent-${providerId}-${i}`,
        });
      }
    } finally {
      await rm(workDir, { recursive: true, force: true });
    }
  });
});
