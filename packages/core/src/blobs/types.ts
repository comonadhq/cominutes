import { err, ok, type Result } from "../result";

declare const BlobIdBrand: unique symbol;
export type BlobId = string & { readonly [BlobIdBrand]: "BlobId" };

const BLOB_ID_RE = /^[0-9a-f]{64}$/;

function isBlobId(value: string): value is BlobId {
  return BLOB_ID_RE.test(value);
}

export type BlobIdError = {
  readonly kind: "invalid-blob-id";
  readonly value: unknown;
};

export function parseBlobId(input: unknown): Result<BlobId, BlobIdError> {
  if (typeof input !== "string" || !isBlobId(input)) {
    return err({ kind: "invalid-blob-id", value: input });
  }
  return ok(input);
}

export function blobRelativePath(blobId: BlobId): string {
  return `blobs/sha256/${blobId.slice(0, 2)}/${blobId}`;
}

export function quarantineRelativePath(blobId: BlobId): string {
  return `quarantine/sha256/${blobId.slice(0, 2)}/${blobId}`;
}

export type QuarantineReason =
  "digest-mismatch" | "corrupt-chunk" | "empty-payload";

export type BlobAbsent = { readonly status: "Absent" };
export type BlobPartial = {
  readonly status: "Partial";
  readonly receivedBytes: number;
  readonly tempPath: string;
};
export type BlobComplete = {
  readonly status: "Complete";
  readonly byteLength: number;
  readonly tempPath: string;
};
export type BlobVerified = {
  readonly status: "Verified";
  readonly blobId: BlobId;
  readonly byteLength: number;
  readonly relativePath: string;
};
export type BlobReferenced = {
  readonly status: "Referenced";
  readonly blobId: BlobId;
  readonly byteLength: number;
  readonly relativePath: string;
  readonly refCount: number;
};
export type BlobQuarantined = {
  readonly status: "Quarantined";
  readonly expectedBlobId: BlobId | undefined;
  readonly actualBlobId: BlobId;
  readonly quarantinePath: string;
  readonly reason: QuarantineReason;
};

export type BlobLifecycle =
  | BlobAbsent
  | BlobPartial
  | BlobComplete
  | BlobVerified
  | BlobReferenced
  | BlobQuarantined;

export type BlobTransitionEvent =
  | {
      readonly kind: "append-chunk";
      readonly byteLength: number;
      readonly tempPath: string;
    }
  | { readonly kind: "complete" }
  | {
      readonly kind: "verify";
      readonly blobId: BlobId;
      readonly relativePath: string;
    }
  | { readonly kind: "reference" }
  | {
      readonly kind: "quarantine";
      readonly expectedBlobId: BlobId | undefined;
      readonly actualBlobId: BlobId;
      readonly quarantinePath: string;
      readonly reason: QuarantineReason;
    };

export type BlobTransitionError = {
  readonly kind: "invalid-blob-transition";
  readonly from: BlobLifecycle["status"];
  readonly event: BlobTransitionEvent["kind"];
};

export function transitionBlob(
  state: BlobLifecycle,
  event: BlobTransitionEvent,
): Result<BlobLifecycle, BlobTransitionError> {
  switch (state.status) {
    case "Absent":
      if (event.kind === "append-chunk" && event.byteLength > 0) {
        return ok({
          status: "Partial",
          receivedBytes: event.byteLength,
          tempPath: event.tempPath,
        });
      }
      return err({
        kind: "invalid-blob-transition",
        from: state.status,
        event: event.kind,
      });
    case "Partial":
      if (event.kind === "append-chunk" && event.byteLength > 0) {
        return ok({
          status: "Partial",
          receivedBytes: state.receivedBytes + event.byteLength,
          tempPath: state.tempPath,
        });
      }
      if (event.kind === "complete") {
        return ok({
          status: "Complete",
          byteLength: state.receivedBytes,
          tempPath: state.tempPath,
        });
      }
      if (event.kind === "quarantine") {
        return ok({
          status: "Quarantined",
          expectedBlobId: event.expectedBlobId,
          actualBlobId: event.actualBlobId,
          quarantinePath: event.quarantinePath,
          reason: event.reason,
        });
      }
      return err({
        kind: "invalid-blob-transition",
        from: state.status,
        event: event.kind,
      });
    case "Complete":
      if (event.kind === "verify") {
        return ok({
          status: "Verified",
          blobId: event.blobId,
          byteLength: state.byteLength,
          relativePath: event.relativePath,
        });
      }
      if (event.kind === "quarantine") {
        return ok({
          status: "Quarantined",
          expectedBlobId: event.expectedBlobId,
          actualBlobId: event.actualBlobId,
          quarantinePath: event.quarantinePath,
          reason: event.reason,
        });
      }
      return err({
        kind: "invalid-blob-transition",
        from: state.status,
        event: event.kind,
      });
    case "Verified":
      if (event.kind === "reference") {
        return ok({
          status: "Referenced",
          blobId: state.blobId,
          byteLength: state.byteLength,
          relativePath: state.relativePath,
          refCount: 1,
        });
      }
      if (event.kind === "quarantine") {
        return ok({
          status: "Quarantined",
          expectedBlobId: event.expectedBlobId,
          actualBlobId: event.actualBlobId,
          quarantinePath: event.quarantinePath,
          reason: event.reason,
        });
      }
      return err({
        kind: "invalid-blob-transition",
        from: state.status,
        event: event.kind,
      });
    case "Referenced":
      if (event.kind === "reference") {
        return ok({
          status: "Referenced",
          blobId: state.blobId,
          byteLength: state.byteLength,
          relativePath: state.relativePath,
          refCount: state.refCount + 1,
        });
      }
      return err({
        kind: "invalid-blob-transition",
        from: state.status,
        event: event.kind,
      });
    case "Quarantined":
      return err({
        kind: "invalid-blob-transition",
        from: state.status,
        event: event.kind,
      });
    default: {
      const exhaustive: never = state;
      return exhaustive;
    }
  }
}

export type BlobIoError =
  | { readonly kind: "not-found"; readonly path: string }
  | { readonly kind: "already-exists"; readonly path: string }
  | { readonly kind: "unsupported"; readonly operation: string }
  | {
      readonly kind: "io-error";
      readonly path: string;
      readonly message: string;
    };

export type BlobFsAdapter = {
  readonly lockScopeKey?: string;
  readonly writeTemp: (
    tempName: string,
    chunks: readonly Uint8Array[],
  ) => Promise<Result<string, BlobIoError>>;
  readonly renameAtomic: (
    from: string,
    to: string,
  ) => Promise<Result<void, BlobIoError>>;
  readonly promoteExclusive: (
    from: string,
    to: string,
  ) => Promise<Result<void, BlobIoError>>;
  readonly syncParentDir?: (
    relativePath: string,
  ) => Promise<Result<void, BlobIoError>>;
  readonly readFile: (
    relativePath: string,
  ) => Promise<Result<Uint8Array, BlobIoError>>;
  readonly exists: (
    relativePath: string,
  ) => Promise<Result<boolean, BlobIoError>>;
  readonly remove: (relativePath: string) => Promise<Result<void, BlobIoError>>;
  readonly hasAnyFiles: (
    prefix: string,
  ) => Promise<Result<boolean, BlobIoError>>;
};

export type CryptoHashAdapter = {
  readonly sha256Hex: (chunks: readonly Uint8Array[]) => Promise<string>;
};
