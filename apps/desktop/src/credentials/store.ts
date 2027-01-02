import { randomUUID } from "node:crypto";
import { chmod, mkdir, open, readFile, rename, unlink } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { err, ok, type Result } from "@cominutes/core";

export const CLOUD_PROVIDER_IDS = [
  "cloud:openai",
  "cloud:anthropic",
  "cloud:xai",
  "cloud:google",
  "cloud:openrouter",
  "cloud:vercel-ai-gateway",
  "cloud:openai-compatible",
  "cloud:openai-stt",
  "cloud:deepgram",
  "cloud:groq",
] as const;

export type CloudProviderId = (typeof CLOUD_PROVIDER_IDS)[number];

const CLOUD_PROVIDER_SET: ReadonlySet<string> = new Set(CLOUD_PROVIDER_IDS);
const sharedPathLockTails = new Map<string, Promise<void>>();

export function parseCloudProviderId(
  input: unknown,
): Result<CloudProviderId, CredentialStoreError> {
  if (typeof input !== "string" || !CLOUD_PROVIDER_SET.has(input)) {
    return err({
      kind: "invalid-provider",
      message: "Unknown cloud provider identifier",
    });
  }
  for (const id of CLOUD_PROVIDER_IDS) {
    if (id === input) {
      return ok(id);
    }
  }
  return err({
    kind: "invalid-provider",
    message: "Unknown cloud provider identifier",
  });
}

export type SafeStorageAdapter = {
  readonly isEncryptionAvailable: () => boolean;
  readonly encryptString: (plainText: string) => Uint8Array;
  readonly decryptString: (encrypted: Buffer) => string;
};

export type CredentialSummary = {
  readonly providerId: CloudProviderId;
  readonly configured: boolean;
  readonly updatedAtMs: number | undefined;
};

export type CredentialStoreError =
  | { readonly kind: "encryption-unavailable"; readonly message: string }
  | { readonly kind: "invalid-provider"; readonly message: string }
  | { readonly kind: "invalid-secret"; readonly message: string }
  | { readonly kind: "not-configured"; readonly providerId: CloudProviderId }
  | { readonly kind: "crypto-error"; readonly message: string }
  | { readonly kind: "corrupt-store"; readonly message: string }
  | { readonly kind: "io-error"; readonly message: string };

type EncryptedEntry = {
  readonly ciphertextBase64: string;
  readonly updatedAtMs: number;
};

type CredentialFileEnvelope = {
  readonly version: 1;
  readonly entries: Partial<Record<CloudProviderId, EncryptedEntry>>;
};

export type DesktopCredentialStoreDeps = {
  readonly filePath: string;
  readonly safeStorage: SafeStorageAdapter;
  readonly nowMs?: () => number;
};

export type DesktopCredentialStore = {
  readonly listStatuses: () => Promise<
    Result<readonly CredentialSummary[], CredentialStoreError>
  >;
  readonly getStatus: (
    providerId: CloudProviderId,
  ) => Promise<Result<CredentialSummary, CredentialStoreError>>;
  readonly setCredential: (
    providerId: CloudProviderId,
    secret: string,
  ) => Promise<Result<CredentialSummary, CredentialStoreError>>;
  readonly getCredential: (
    providerId: CloudProviderId,
  ) => Promise<Result<string, CredentialStoreError>>;
  readonly clearCredential: (
    providerId: CloudProviderId,
  ) => Promise<Result<CredentialSummary, CredentialStoreError>>;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorCode(cause: unknown): string | undefined {
  if (typeof cause === "object" && cause !== null && "code" in cause) {
    const code = Reflect.get(cause, "code");
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function redactSecret(text: string, secret?: string): string {
  if (secret === undefined || secret.length === 0) return text;
  return text.split(secret).join("[redacted-secret]");
}

function parseEnvelope(
  raw: string,
): Result<CredentialFileEnvelope, CredentialStoreError> {
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch {
    return err({
      kind: "corrupt-store",
      message: "Credential vault file is not valid JSON",
    });
  }
  if (!isRecord(decoded) || decoded["version"] !== 1) {
    return err({
      kind: "corrupt-store",
      message: "Credential vault version must be 1",
    });
  }
  const rawEntries = decoded["entries"];
  if (!isRecord(rawEntries)) {
    return err({
      kind: "corrupt-store",
      message: "Credential vault entries must be an object",
    });
  }

  const entries: Partial<Record<CloudProviderId, EncryptedEntry>> = {};
  for (const [key, value] of Object.entries(rawEntries)) {
    const parsedId = parseCloudProviderId(key);
    if (!parsedId.ok) {
      return err({
        kind: "corrupt-store",
        message: "Credential vault contains an unsupported provider entry",
      });
    }
    if (!isRecord(value)) {
      return err({
        kind: "corrupt-store",
        message: "Credential vault entry must be an object",
      });
    }
    const ciphertextBase64 = value["ciphertextBase64"];
    const updatedAtMs = value["updatedAtMs"];
    if (
      typeof ciphertextBase64 !== "string" ||
      ciphertextBase64.length === 0 ||
      typeof updatedAtMs !== "number" ||
      !Number.isFinite(updatedAtMs)
    ) {
      return err({
        kind: "corrupt-store",
        message: "Credential vault entry is malformed",
      });
    }
    entries[parsedId.value] = { ciphertextBase64, updatedAtMs };
  }

  return ok({ version: 1, entries });
}

export function createDesktopCredentialStore(
  deps: DesktopCredentialStoreDeps,
): DesktopCredentialStore {
  const nowMs = deps.nowMs ?? (() => Date.now());
  const canonicalPath = resolve(deps.filePath);

  function serialize<T>(work: () => Promise<T>): Promise<T> {
    const prev = sharedPathLockTails.get(canonicalPath) ?? Promise.resolve();
    const run = prev.then(work, work);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    sharedPathLockTails.set(canonicalPath, tail);
    void tail.finally(() => {
      if (sharedPathLockTails.get(canonicalPath) === tail) {
        sharedPathLockTails.delete(canonicalPath);
      }
    });
    return run;
  }

  async function readEnvelope(): Promise<
    Result<CredentialFileEnvelope, CredentialStoreError>
  > {
    let raw: string;
    try {
      raw = await readFile(canonicalPath, "utf8");
    } catch (cause) {
      if (errorCode(cause) === "ENOENT") {
        return ok({ version: 1, entries: {} });
      }
      return err({
        kind: "io-error",
        message: cause instanceof Error ? cause.message : String(cause),
      });
    }
    return parseEnvelope(raw);
  }

  async function writeEnvelopeAtomic(
    envelope: CredentialFileEnvelope,
  ): Promise<Result<void, CredentialStoreError>> {
    const parent = dirname(canonicalPath);
    const tempPath = `${canonicalPath}.tmp.${process.pid}.${randomUUID()}`;
    try {
      await mkdir(parent, { recursive: true, mode: 0o700 });
      const payload = Buffer.from(
        `${JSON.stringify(envelope, null, 2)}\n`,
        "utf8",
      );
      const handle = await open(tempPath, "wx", 0o600);
      try {
        let offset = 0;
        while (offset < payload.byteLength) {
          const { bytesWritten } = await handle.write(
            payload,
            offset,
            payload.byteLength - offset,
          );
          if (bytesWritten <= 0) {
            throw new Error("Short write to encrypted credential store");
          }
          offset += bytesWritten;
        }
        await handle.sync();
      } finally {
        await handle.close();
      }
      await chmod(tempPath, 0o600);
      await rename(tempPath, canonicalPath);
      await chmod(canonicalPath, 0o600);
      return ok(undefined);
    } catch (cause) {
      try {
        await unlink(tempPath);
      } catch {
        return err({
          kind: "io-error",
          message: cause instanceof Error ? cause.message : String(cause),
        });
      }
      return err({
        kind: "io-error",
        message: cause instanceof Error ? cause.message : String(cause),
      });
    }
  }

  function requireEncryption(): Result<void, CredentialStoreError> {
    if (!deps.safeStorage.isEncryptionAvailable()) {
      return err({
        kind: "encryption-unavailable",
        message:
          "OS credential encryption is unavailable; plaintext credential fallback is forbidden",
      });
    }
    return ok(undefined);
  }

  function summarize(
    providerId: CloudProviderId,
    envelope: CredentialFileEnvelope,
  ): CredentialSummary {
    const entry = envelope.entries[providerId];
    return {
      providerId,
      configured: entry !== undefined,
      updatedAtMs: entry?.updatedAtMs,
    };
  }

  return {
    listStatuses(): Promise<
      Result<readonly CredentialSummary[], CredentialStoreError>
    > {
      return serialize(async () => {
        const envelopeRes = await readEnvelope();
        if (!envelopeRes.ok) return envelopeRes;
        return ok(
          CLOUD_PROVIDER_IDS.map((id) => summarize(id, envelopeRes.value)),
        );
      });
    },

    getStatus(
      providerId: CloudProviderId,
    ): Promise<Result<CredentialSummary, CredentialStoreError>> {
      return serialize(async () => {
        const valid = parseCloudProviderId(providerId);
        if (!valid.ok) return valid;
        const envelopeRes = await readEnvelope();
        if (!envelopeRes.ok) return envelopeRes;
        return ok(summarize(valid.value, envelopeRes.value));
      });
    },

    setCredential(
      providerId: CloudProviderId,
      secret: string,
    ): Promise<Result<CredentialSummary, CredentialStoreError>> {
      return serialize(async () => {
        const valid = parseCloudProviderId(providerId);
        if (!valid.ok) return valid;

        const trimmed = secret.trim();
        if (trimmed.length === 0) {
          return err({
            kind: "invalid-secret",
            message: "Credential secret must not be empty",
          });
        }

        const encReady = requireEncryption();
        if (!encReady.ok) return encReady;

        let encrypted: Uint8Array;
        try {
          encrypted = deps.safeStorage.encryptString(trimmed);
        } catch (cause) {
          const msg = cause instanceof Error ? cause.message : String(cause);
          return err({
            kind: "crypto-error",
            message: redactSecret(
              redactSecret(`Failed to encrypt credential: ${msg}`, trimmed),
              secret,
            ),
          });
        }
        if (encrypted.byteLength === 0) {
          return err({
            kind: "crypto-error",
            message: "Encrypted credential buffer was empty",
          });
        }

        const envelopeRes = await readEnvelope();
        if (!envelopeRes.ok) return envelopeRes;

        const updatedAtMs = nowMs();
        const nextEnvelope: CredentialFileEnvelope = {
          version: 1,
          entries: {
            ...envelopeRes.value.entries,
            [valid.value]: {
              ciphertextBase64: Buffer.from(encrypted).toString("base64"),
              updatedAtMs,
            },
          },
        };

        const written = await writeEnvelopeAtomic(nextEnvelope);
        if (!written.ok) return written;

        return ok({
          providerId: valid.value,
          configured: true,
          updatedAtMs,
        });
      });
    },

    getCredential(
      providerId: CloudProviderId,
    ): Promise<Result<string, CredentialStoreError>> {
      return serialize(async () => {
        const valid = parseCloudProviderId(providerId);
        if (!valid.ok) return valid;

        const encReady = requireEncryption();
        if (!encReady.ok) return encReady;

        const envelopeRes = await readEnvelope();
        if (!envelopeRes.ok) return envelopeRes;

        const entry = envelopeRes.value.entries[valid.value];
        if (entry === undefined) {
          return err({ kind: "not-configured", providerId: valid.value });
        }

        try {
          const decrypted = deps.safeStorage.decryptString(
            Buffer.from(entry.ciphertextBase64, "base64"),
          );
          if (decrypted.length === 0) {
            return err({
              kind: "crypto-error",
              message: "Decrypted credential was empty",
            });
          }
          return ok(decrypted);
        } catch (cause) {
          const msg = cause instanceof Error ? cause.message : String(cause);
          return err({
            kind: "crypto-error",
            message: `Failed to decrypt credential for ${valid.value}: ${msg}`,
          });
        }
      });
    },

    clearCredential(
      providerId: CloudProviderId,
    ): Promise<Result<CredentialSummary, CredentialStoreError>> {
      return serialize(async () => {
        const valid = parseCloudProviderId(providerId);
        if (!valid.ok) return valid;

        const envelopeRes = await readEnvelope();
        if (!envelopeRes.ok) return envelopeRes;

        const nextEntries: Partial<Record<CloudProviderId, EncryptedEntry>> = {
          ...envelopeRes.value.entries,
        };
        delete nextEntries[valid.value];

        const written = await writeEnvelopeAtomic({
          version: 1,
          entries: nextEntries,
        });
        if (!written.ok) return written;

        return ok({
          providerId: valid.value,
          configured: false,
          updatedAtMs: undefined,
        });
      });
    },
  };
}
