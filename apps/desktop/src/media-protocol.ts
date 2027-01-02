import type { DesktopMetadataStore } from "./db";
import type { MomentBlobStore } from "./capture/screen-snapshot";
import {
  err,
  ok,
  parseBlobId,
  type BlobId,
  type BlobStore,
  type Result,
} from "@cominutes/core";
import { MEDIA_PROTOCOL_SCHEME, buildMediaBlobUrl } from "./shared-constants";

export { MEDIA_PROTOCOL_SCHEME, buildMediaBlobUrl };

export type MediaProtocolError =
  | { readonly kind: "invalid-url"; readonly message: string }
  | { readonly kind: "invalid-blob-id"; readonly message: string }
  | { readonly kind: "invalid-range"; readonly message: string };

export type ByteRange = {
  readonly start: number;
  readonly end: number;
};

export type MediaProtocolResponse = {
  readonly status: 200 | 206 | 400 | 404 | 409 | 416 | 500;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array;
};

const STRICT_MEDIA_BLOB_URL_RE = /^cominutes-media:\/\/blob\/([0-9a-f]{64})$/;
const FORBIDDEN_RAW_URL_TOKEN_RE = /\.\.|%2e|%5c|\\/i;
const STRICT_BYTE_RANGE_RE = /^bytes=(\d+)-(\d*)$/;

export function parseMediaBlobUrl(
  rawUrl: string,
): Result<BlobId, MediaProtocolError> {
  if (typeof rawUrl !== "string" || rawUrl.length === 0) {
    return err({
      kind: "invalid-url",
      message: "Media URL must be a non-empty string",
    });
  }
  if (!rawUrl.startsWith(`${MEDIA_PROTOCOL_SCHEME}://`)) {
    return err({
      kind: "invalid-url",
      message: `Media URL scheme must be ${MEDIA_PROTOCOL_SCHEME}:`,
    });
  }
  if (rawUrl.includes("?") || rawUrl.includes("#")) {
    return err({
      kind: "invalid-url",
      message: "Media URL must not include query parameters or fragments",
    });
  }
  if (FORBIDDEN_RAW_URL_TOKEN_RE.test(rawUrl)) {
    return err({
      kind: "invalid-url",
      message: "Media URL must not contain path traversal tokens",
    });
  }
  if (!rawUrl.startsWith(`${MEDIA_PROTOCOL_SCHEME}://blob/`)) {
    return err({
      kind: "invalid-url",
      message: "Media URL host must be blob",
    });
  }
  const match = STRICT_MEDIA_BLOB_URL_RE.exec(rawUrl);
  const candidate = match?.[1];
  if (candidate === undefined) {
    return err({
      kind: "invalid-blob-id",
      message: "Media URL path must contain a 64-character SHA-256 BlobId",
    });
  }
  const blobIdRes = parseBlobId(candidate);
  if (!blobIdRes.ok) {
    return err({
      kind: "invalid-blob-id",
      message: "Invalid BlobId in media URL",
    });
  }
  return ok(blobIdRes.value);
}

export function parseHttpByteRange(
  rangeHeader: string | null | undefined,
  totalLength: number,
): Result<ByteRange | undefined, MediaProtocolError> {
  if (rangeHeader === null || rangeHeader === undefined) {
    return ok(undefined);
  }
  if (!Number.isSafeInteger(totalLength) || totalLength <= 0) {
    return err({
      kind: "invalid-range",
      message: "Byte range cannot be satisfied for empty payload",
    });
  }
  const match = STRICT_BYTE_RANGE_RE.exec(rangeHeader);
  if (match === null) {
    return err({
      kind: "invalid-range",
      message: "Unsupported Range header format",
    });
  }
  const rawStart = match[1] ?? "";
  const rawEnd = match[2] ?? "";

  const start = Number(rawStart);
  if (!Number.isSafeInteger(start) || start < 0 || start >= totalLength) {
    return err({
      kind: "invalid-range",
      message: "Byte range start offset is out of bounds",
    });
  }

  if (rawEnd.length === 0) {
    return ok({ start, end: totalLength - 1 });
  }

  const end = Number(rawEnd);
  if (!Number.isSafeInteger(end) || end < start || end >= totalLength) {
    return err({
      kind: "invalid-range",
      message: "Byte range end offset must satisfy start <= end < totalBytes",
    });
  }
  return ok({ start, end });
}

export async function handleMediaProtocolRequest(
  request: {
    readonly url: string;
    readonly rangeHeader?: string | null;
  },
  blobStore: BlobStore,
  images?: MomentBlobStore & Partial<Pick<DesktopMetadataStore, "hasImage">>,
): Promise<MediaProtocolResponse> {
  const imageId = /^cominutes-media:\/\/moment\/([a-f0-9]{64})\.png$/.exec(
    request.url,
  )?.[1];
  if (imageId !== undefined && images !== undefined) {
    const used = await images.hasImage?.(imageId);
    const result =
      used?.ok && used.value ? await images.read(imageId) : err("not-found");
    return {
      status: result.ok ? 200 : result.error === "io" ? 500 : 404,
      headers: {
        "Content-Type": "image/png",
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
      },
      body: result.ok ? result.value : new Uint8Array(),
    };
  }
  const blobIdRes = parseMediaBlobUrl(request.url);
  if (!blobIdRes.ok) {
    return {
      status: 400,
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "private, no-store",
      },
      body: new TextEncoder().encode(blobIdRes.error.message),
    };
  }

  const verified = await blobStore.getVerifiedBlob(blobIdRes.value);
  if (!verified.ok) {
    switch (verified.error.kind) {
      case "quarantined":
        return {
          status: 409,
          headers: {
            "Content-Type": "text/plain; charset=utf-8",
            "Cache-Control": "private, no-store",
          },
          body: new TextEncoder().encode("Blob integrity check failed"),
        };
      case "io":
        if (verified.error.error.kind === "not-found") {
          return {
            status: 404,
            headers: {
              "Content-Type": "text/plain; charset=utf-8",
              "Cache-Control": "private, no-store",
            },
            body: new TextEncoder().encode("Audio blob not found"),
          };
        }
        return {
          status: 500,
          headers: {
            "Content-Type": "text/plain; charset=utf-8",
            "Cache-Control": "private, no-store",
          },
          body: new TextEncoder().encode("Failed to read audio blob"),
        };
      default:
        return {
          status: 500,
          headers: {
            "Content-Type": "text/plain; charset=utf-8",
            "Cache-Control": "private, no-store",
          },
          body: new TextEncoder().encode("Audio blob unavailable"),
        };
    }
  }

  const bytes = verified.value;
  const totalLength = bytes.byteLength;
  const rangeRes = parseHttpByteRange(request.rangeHeader, totalLength);
  if (!rangeRes.ok) {
    return {
      status: 416,
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Content-Range": `bytes */${totalLength}`,
        "Accept-Ranges": "bytes",
        "Cache-Control": "private, no-store",
      },
      body: new Uint8Array(0),
    };
  }

  if (rangeRes.value === undefined) {
    return {
      status: 200,
      headers: {
        "Content-Type": "audio/ogg",
        "Content-Length": String(totalLength),
        "Accept-Ranges": "bytes",
        "Cache-Control": "private, no-store",
      },
      body: bytes,
    };
  }

  const slice = bytes.subarray(rangeRes.value.start, rangeRes.value.end + 1);
  return {
    status: 206,
    headers: {
      "Content-Type": "audio/ogg",
      "Content-Length": String(slice.byteLength),
      "Content-Range": `bytes ${rangeRes.value.start}-${rangeRes.value.end}/${totalLength}`,
      "Accept-Ranges": "bytes",
      "Cache-Control": "private, no-store",
    },
    body: slice,
  };
}
