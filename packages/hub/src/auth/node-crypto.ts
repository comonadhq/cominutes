import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign,
  timingSafeEqual,
  verify,
} from "node:crypto";
import {
  parseEd25519PublicKeyHex,
  type Ed25519PublicKeyHex,
} from "@cominutes/core";
import type { Ed25519CryptoAdapter, Ed25519KeyPair } from "./crypto";

const RFC8410_ED25519_SPKI_DER_PREFIX = Buffer.from(
  "302a300506032b6570032100",
  "hex",
);

export function createNodeEd25519CryptoAdapter(): Ed25519CryptoAdapter {
  return {
    async sha256Hex(chunks: readonly Uint8Array[]): Promise<string> {
      const hasher = createHash("sha256");
      for (const chunk of chunks) {
        hasher.update(chunk);
      }
      return hasher.digest("hex");
    },

    generateEd25519KeyPair(): Ed25519KeyPair {
      const { publicKey, privateKey } = generateKeyPairSync("ed25519");
      const spki = publicKey.export({ format: "der", type: "spki" });
      const rawKeyHex = spki.subarray(spki.length - 32).toString("hex");
      const parsed = parseEd25519PublicKeyHex(rawKeyHex);
      if (!parsed.ok) {
        throw new Error("Ed25519 key generation produced invalid public key");
      }
      const pkcs8 = privateKey.export({ format: "der", type: "pkcs8" });
      return {
        publicKeyHex: parsed.value,
        privateKeyDer: new Uint8Array(pkcs8),
      };
    },

    signEd25519(message: Uint8Array, privateKeyDer: Uint8Array): Uint8Array {
      const key = createPrivateKey({
        key: Buffer.from(privateKeyDer),
        format: "der",
        type: "pkcs8",
      });
      return new Uint8Array(sign(null, Buffer.from(message), key));
    },

    verifyEd25519(
      message: Uint8Array,
      signature: Uint8Array,
      publicKeyHex: Ed25519PublicKeyHex,
    ): boolean {
      if (signature.byteLength !== 64) {
        return false;
      }
      try {
        const rawPub = Buffer.from(publicKeyHex, "hex");
        if (rawPub.byteLength !== 32) {
          return false;
        }
        const spki = Buffer.concat([RFC8410_ED25519_SPKI_DER_PREFIX, rawPub]);
        const key = createPublicKey({
          key: spki,
          format: "der",
          type: "spki",
        });
        return verify(null, Buffer.from(message), key, Buffer.from(signature));
      } catch {
        return false;
      }
    },

    randomBytes(length: number): Uint8Array {
      return new Uint8Array(randomBytes(length));
    },

    constantTimeEqualStrings(left: string, right: string): boolean {
      const a = Buffer.from(left, "utf8");
      const b = Buffer.from(right, "utf8");
      if (a.byteLength !== b.byteLength) {
        return false;
      }
      return timingSafeEqual(a, b);
    },
  };
}
