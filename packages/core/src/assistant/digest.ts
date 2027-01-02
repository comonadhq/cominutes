import { err, ok, type Result } from "../result";

declare const PayloadDigestBrand: unique symbol;
export type PayloadDigest = string & {
  readonly [PayloadDigestBrand]: "PayloadDigest";
};

const PAYLOAD_DIGEST_RE = /^[0-9a-f]{64}$/;

const SHA256_K: readonly number[] = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1,
  0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786,
  0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147,
  0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b,
  0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a,
  0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
];

function rotr(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits));
}

function toHexWord(word: number): string {
  return (word >>> 0).toString(16).padStart(8, "0");
}

function isPayloadDigest(value: string): value is PayloadDigest {
  return PAYLOAD_DIGEST_RE.test(value);
}

export type PayloadDigestError =
  | { readonly kind: "invalid-payload-digest"; readonly value: unknown }
  | { readonly kind: "non-canonical-json"; readonly message: string };

export function parsePayloadDigest(
  input: unknown,
): Result<PayloadDigest, PayloadDigestError> {
  if (typeof input !== "string" || !isPayloadDigest(input)) {
    return err({ kind: "invalid-payload-digest", value: input });
  }
  return ok(input);
}

export function sha256HexSync(input: string | Uint8Array): string {
  const bytes =
    typeof input === "string" ? new TextEncoder().encode(input) : input;
  const bitLenHi = Math.floor(bytes.byteLength / 0x20000000);
  const bitLenLo = (bytes.byteLength << 3) >>> 0;
  const paddedLength = Math.ceil((bytes.byteLength + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLength);
  padded.set(bytes, 0);
  padded[bytes.byteLength] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLength - 8, bitLenHi, false);
  view.setUint32(paddedLength - 4, bitLenLo, false);

  let h0 = 0x6a09e667;
  let h1 = 0xbb67ae85;
  let h2 = 0x3c6ef372;
  let h3 = 0xa54ff53a;
  let h4 = 0x510e527f;
  let h5 = 0x9b05688c;
  let h6 = 0x1f83d9ab;
  let h7 = 0x5be0cd19;

  const w = new Uint32Array(64);
  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let i = 0; i < 16; i++) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i++) {
      const w15 = w[i - 15] ?? 0;
      const w2 = w[i - 2] ?? 0;
      const w16 = w[i - 16] ?? 0;
      const w7 = w[i - 7] ?? 0;
      const s0 = rotr(w15, 7) ^ rotr(w15, 18) ^ (w15 >>> 3);
      const s1 = rotr(w2, 17) ^ rotr(w2, 19) ^ (w2 >>> 10);
      w[i] = (w16 + s0 + w7 + s1) >>> 0;
    }

    let a = h0;
    let b = h1;
    let c = h2;
    let d = h3;
    let e = h4;
    let f = h5;
    let g = h6;
    let h = h7;

    for (let i = 0; i < 64; i++) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const k = SHA256_K[i] ?? 0;
      const wi = w[i] ?? 0;
      const temp1 = (h + s1 + ch + k + wi) >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    h0 = (h0 + a) >>> 0;
    h1 = (h1 + b) >>> 0;
    h2 = (h2 + c) >>> 0;
    h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0;
    h5 = (h5 + f) >>> 0;
    h6 = (h6 + g) >>> 0;
    h7 = (h7 + h) >>> 0;
  }

  return (
    toHexWord(h0) +
    toHexWord(h1) +
    toHexWord(h2) +
    toHexWord(h3) +
    toHexWord(h4) +
    toHexWord(h5) +
    toHexWord(h6) +
    toHexWord(h7)
  );
}

const MAX_CANONICAL_DEPTH = 64;

function compareCodeUnits(left: string, right: string): -1 | 0 | 1 {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function serializeCanonical(
  value: unknown,
  seen: Set<object>,
  depth: number,
): Result<string, PayloadDigestError> {
  if (depth > MAX_CANONICAL_DEPTH) {
    return err({
      kind: "non-canonical-json",
      message: "Maximum JSON nesting depth exceeded",
    });
  }
  if (value === null) {
    return ok("null");
  }
  if (typeof value === "boolean") {
    return ok(value ? "true" : "false");
  }
  if (typeof value === "string") {
    return ok(JSON.stringify(value));
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      return err({
        kind: "non-canonical-json",
        message: "Non-finite number is not valid canonical JSON",
      });
    }
    const normalized = Object.is(value, -0) ? 0 : value;
    return ok(JSON.stringify(normalized));
  }
  if (typeof value !== "object") {
    return err({
      kind: "non-canonical-json",
      message: `Unsupported JSON value type: ${typeof value}`,
    });
  }
  if (seen.has(value)) {
    return err({
      kind: "non-canonical-json",
      message: "Circular reference is not valid canonical JSON",
    });
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const items: string[] = [];
      for (let i = 0; i < value.length; i++) {
        if (!Object.hasOwn(value, i)) {
          return err({
            kind: "non-canonical-json",
            message: "Sparse array is not valid canonical JSON",
          });
        }
        const itemRes = serializeCanonical(value[i], seen, depth + 1);
        if (!itemRes.ok) return itemRes;
        items.push(itemRes.value);
      }
      return ok(`[${items.join(",")}]`);
    }

    const proto: unknown = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      return err({
        kind: "non-canonical-json",
        message: "Only plain objects are valid canonical JSON",
      });
    }

    const entries = Object.entries(value).sort((a, b) =>
      compareCodeUnits(a[0], b[0]),
    );
    const parts: string[] = [];
    for (const [key, propValue] of entries) {
      if (propValue === undefined) {
        continue;
      }
      const valRes = serializeCanonical(propValue, seen, depth + 1);
      if (!valRes.ok) return valRes;
      parts.push(`${JSON.stringify(key)}:${valRes.value}`);
    }
    return ok(`{${parts.join(",")}}`);
  } finally {
    seen.delete(value);
  }
}

export function canonicalJsonStringify(
  value: unknown,
): Result<string, PayloadDigestError> {
  return serializeCanonical(value, new Set<object>(), 0);
}

export function sha256PayloadDigest(
  input: string | Uint8Array,
): Result<PayloadDigest, PayloadDigestError> {
  return parsePayloadDigest(sha256HexSync(input));
}

function isArgumentObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function snapshotToolArguments(
  args: Readonly<Record<string, unknown>>,
): Result<Readonly<Record<string, unknown>>, PayloadDigestError> {
  const serialized = canonicalJsonStringify(args);
  if (!serialized.ok) return serialized;
  const snapshot: unknown = JSON.parse(
    serialized.value,
    (_key: string, value: unknown) =>
      typeof value === "object" && value !== null
        ? Object.freeze(value)
        : value,
  );
  if (!isArgumentObject(snapshot))
    return err({
      kind: "non-canonical-json",
      message: "Tool arguments must be a JSON object",
    });
  return ok(snapshot);
}

export type ToolCallDigestInput = {
  readonly serverId: string;
  readonly toolName: string;
  readonly arguments: Readonly<Record<string, unknown>>;
  readonly riskLevel: "read" | "write";
  readonly taintedRecordingIds: readonly string[];
};

export function computeToolCallPayloadDigest(
  input: ToolCallDigestInput,
): Result<PayloadDigest, PayloadDigestError> {
  const canonicalTaintedIds = Array.from(
    new Set(
      input.taintedRecordingIds
        .map((id) => id.trim())
        .filter((id) => id.length > 0),
    ),
  ).sort(compareCodeUnits);

  const serialized = canonicalJsonStringify({
    serverId: input.serverId,
    toolName: input.toolName,
    arguments: input.arguments,
    riskLevel: input.riskLevel,
    taintedRecordingIds: canonicalTaintedIds,
    requiresTaintAcknowledgement: canonicalTaintedIds.length > 0,
  });
  if (!serialized.ok) return serialized;
  return parsePayloadDigest(sha256HexSync(serialized.value));
}
