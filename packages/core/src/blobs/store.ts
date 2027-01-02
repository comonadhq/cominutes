import { err, ok, type Result } from "../result";
import {
  blobRelativePath,
  parseBlobId,
  quarantineRelativePath,
  type BlobFsAdapter,
  type BlobId,
  type BlobIoError,
  type BlobQuarantined,
  type BlobVerified,
  type CryptoHashAdapter,
} from "./types";

export type PutBlobInput = {
  readonly chunks: readonly Uint8Array[];
  readonly expectedBlobId?: BlobId;
};

export type BlobStoreError =
  | { readonly kind: "empty-payload" }
  | { readonly kind: "invalid-digest"; readonly rawDigest: string }
  | { readonly kind: "quarantined"; readonly state: BlobQuarantined }
  | { readonly kind: "io"; readonly error: BlobIoError };

export type BlobStore = {
  readonly putBlob: (
    input: PutBlobInput,
  ) => Promise<Result<BlobVerified, BlobStoreError>>;
  readonly getVerifiedBlob: (
    blobId: BlobId,
  ) => Promise<Result<Uint8Array, BlobStoreError>>;
};

export type BlobStoreDeps = {
  readonly fs: BlobFsAdapter;
  readonly hash: CryptoHashAdapter;
  readonly nextTempName: () => string;
};

export function createBlobStore(deps: BlobStoreDeps): BlobStore {
  return {
    async putBlob(
      input: PutBlobInput,
    ): Promise<Result<BlobVerified, BlobStoreError>> {
      const totalBytes = input.chunks.reduce(
        (sum, chunk) => sum + chunk.byteLength,
        0,
      );
      if (totalBytes === 0) {
        return err({ kind: "empty-payload" });
      }

      const tempResult = await deps.fs.writeTemp(
        deps.nextTempName(),
        input.chunks,
      );
      if (!tempResult.ok) {
        return err({ kind: "io", error: tempResult.error });
      }
      const tempPath = tempResult.value;

      const rawDigest = await deps.hash.sha256Hex(input.chunks);
      const parsedDigest = parseBlobId(rawDigest);
      if (!parsedDigest.ok) {
        await deps.fs.remove(tempPath);
        return err({ kind: "invalid-digest", rawDigest });
      }
      const actualBlobId = parsedDigest.value;

      if (
        input.expectedBlobId !== undefined &&
        actualBlobId !== input.expectedBlobId
      ) {
        const quarantinePath = quarantineRelativePath(actualBlobId);
        const moved = await deps.fs.renameAtomic(tempPath, quarantinePath);
        if (!moved.ok) {
          return err({ kind: "io", error: moved.error });
        }
        return err({
          kind: "quarantined",
          state: {
            status: "Quarantined",
            expectedBlobId: input.expectedBlobId,
            actualBlobId,
            quarantinePath,
            reason: "digest-mismatch",
          },
        });
      }

      const relativePath = blobRelativePath(actualBlobId);
      const alreadyExists = await deps.fs.exists(relativePath);
      if (!alreadyExists.ok) {
        await deps.fs.remove(tempPath);
        return err({ kind: "io", error: alreadyExists.error });
      }

      if (alreadyExists.value) {
        await deps.fs.remove(tempPath);
      } else {
        const renamed = await deps.fs.renameAtomic(tempPath, relativePath);
        if (!renamed.ok) {
          return err({ kind: "io", error: renamed.error });
        }
      }

      return ok({
        status: "Verified",
        blobId: actualBlobId,
        byteLength: totalBytes,
        relativePath,
      });
    },

    async getVerifiedBlob(
      blobId: BlobId,
    ): Promise<Result<Uint8Array, BlobStoreError>> {
      const relativePath = blobRelativePath(blobId);
      const read = await deps.fs.readFile(relativePath);
      if (!read.ok) {
        return err({ kind: "io", error: read.error });
      }
      const actualHex = await deps.hash.sha256Hex([read.value]);
      const parsedActual = parseBlobId(actualHex);
      if (!parsedActual.ok) {
        return err({ kind: "invalid-digest", rawDigest: actualHex });
      }
      if (parsedActual.value !== blobId) {
        return err({
          kind: "quarantined",
          state: {
            status: "Quarantined",
            expectedBlobId: blobId,
            actualBlobId: parsedActual.value,
            quarantinePath: quarantineRelativePath(parsedActual.value),
            reason: "digest-mismatch",
          },
        });
      }
      return ok(read.value);
    },
  };
}
