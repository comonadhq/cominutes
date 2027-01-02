import {
  decodeWaveformPeaks,
  parseBlobId,
  type BlobId,
  type WaveformPeaks,
} from "../blobs/index";
import {
  parseRecordingSource,
  parseTrackRole,
  type RecordingSource,
  type TrackRole,
} from "../db/schema";
import { parseDeviceId, type DeviceId } from "../identity/index";
import { parseRecordingPolicy, type RecordingPolicy } from "../policy/index";
import { err, ok, type Result } from "../result";
import { compareHlc, parseHlcStamp, type HlcStamp, type Order } from "./hlc";

declare const OpIdBrand: unique symbol;
export type OpId = string & { readonly [OpIdBrand]: "OpId" };

export type OpIdParts = {
  readonly deviceId: DeviceId;
  readonly seq: number;
};

const OP_ID_RE = /^(dev_[0-9a-f]{32}):([1-9]\d*)$/;

function isOpId(value: string): value is OpId {
  const match = OP_ID_RE.exec(value);
  if (match === null) return false;
  const rawSeq = match[2];
  if (rawSeq === undefined) return false;
  const seq = Number(rawSeq);
  return Number.isSafeInteger(seq) && seq >= 1 && String(seq) === rawSeq;
}

export type OpError =
  | { readonly kind: "invalid-op-id"; readonly value: unknown }
  | { readonly kind: "invalid-seq"; readonly value: unknown }
  | { readonly kind: "invalid-op"; readonly message: string }
  | { readonly kind: "self-dependency"; readonly opId: OpId }
  | {
      readonly kind: "hlc-device-mismatch";
      readonly opId: OpId;
      readonly hlcDeviceId: DeviceId;
    };

export function makeOpId(
  deviceId: DeviceId,
  seq: number,
): Result<OpId, OpError> {
  if (!Number.isSafeInteger(seq) || seq < 1) {
    return err({ kind: "invalid-seq", value: seq });
  }
  const candidate = `${deviceId}:${seq}`;
  if (!isOpId(candidate)) {
    return err({ kind: "invalid-op-id", value: candidate });
  }
  return ok(candidate);
}

export function parseOpId(input: unknown): Result<OpId, OpError> {
  if (typeof input !== "string" || !isOpId(input)) {
    return err({ kind: "invalid-op-id", value: input });
  }
  return ok(input);
}

export function splitOpId(opId: OpId): OpIdParts {
  const sep = opId.indexOf(":");
  const deviceRes = parseDeviceId(opId.slice(0, sep));
  const seq = Number(opId.slice(sep + 1));
  if (!deviceRes.ok || !Number.isSafeInteger(seq) || seq < 1) {
    throw new Error("Branded OpId invariant violated");
  }
  return { deviceId: deviceRes.value, seq };
}

export function compareOpId(left: OpId, right: OpId): Order {
  if (left === right) return 0;
  const a = splitOpId(left);
  const b = splitOpId(right);
  if (a.deviceId < b.deviceId) return -1;
  if (a.deviceId > b.deviceId) return 1;
  if (a.seq < b.seq) return -1;
  if (a.seq > b.seq) return 1;
  return 0;
}

export function canonicalizeOpIdSet(ids: readonly OpId[]): readonly OpId[] {
  const unique = Array.from(new Set(ids));
  unique.sort(compareOpId);
  return unique;
}

export const SYNC_OP_KINDS = [
  "CreateRecording",
  "SetRecordingTitle",
  "SetRecordingPolicy",
  "AddTag",
  "RemoveTag",
  "AttachTrack",
  "DeleteRecording",
] as const;

export type SyncOpKind = (typeof SYNC_OP_KINDS)[number];

type SyncOpBase = {
  readonly opId: OpId;
  readonly hlc: HlcStamp;
  readonly deps: readonly OpId[];
  readonly recordingId: string;
};

export type CreateRecordingOp = SyncOpBase & {
  readonly kind: "CreateRecording";
  readonly title: string;
  readonly source: RecordingSource;
  readonly policy: RecordingPolicy;
  readonly durationMs: number;
  readonly createdAtMs: number;
};

export type SetRecordingTitleOp = SyncOpBase & {
  readonly kind: "SetRecordingTitle";
  readonly title: string;
};

export type SetRecordingPolicyOp = SyncOpBase & {
  readonly kind: "SetRecordingPolicy";
  readonly policy: RecordingPolicy;
};

export type AddTagOp = SyncOpBase & {
  readonly kind: "AddTag";
  readonly tag: string;
};

export type RemoveTagOp = SyncOpBase & {
  readonly kind: "RemoveTag";
  readonly tag: string;
  readonly observedAddOpIds: readonly OpId[];
};

export type AttachTrackOp = SyncOpBase & {
  readonly kind: "AttachTrack";
  readonly trackRole: TrackRole;
  readonly blobId: BlobId;
  readonly waveformPeaks: WaveformPeaks | undefined;
};

export type DeleteRecordingOp = SyncOpBase & {
  readonly kind: "DeleteRecording";
};

export type SyncOp =
  | CreateRecordingOp
  | SetRecordingTitleOp
  | SetRecordingPolicyOp
  | AddTagOp
  | RemoveTagOp
  | AttachTrackOp
  | DeleteRecordingOp;

export function compareSyncOpOrder(
  left: Pick<SyncOp, "hlc" | "opId">,
  right: Pick<SyncOp, "hlc" | "opId">,
): Order {
  const hlcOrder = compareHlc(left.hlc, right.hlc);
  if (hlcOrder !== 0) return hlcOrder;
  return compareOpId(left.opId, right.opId);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readOwn(record: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function parseOpIdList(
  value: unknown,
  field: string,
): Result<readonly OpId[], OpError> {
  if (
    !Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Array.prototype
  ) {
    return err({ kind: "invalid-op", message: `${field} must be an array` });
  }
  const parsed: OpId[] = [];
  for (let i = 0; i < value.length; i++) {
    if (!Object.hasOwn(value, i)) {
      return err({
        kind: "invalid-op",
        message: `${field} must not be sparse`,
      });
    }
    const idRes = parseOpId(value[i]);
    if (!idRes.ok) {
      return idRes;
    }
    parsed.push(idRes.value);
  }
  return ok(canonicalizeOpIdSet(parsed));
}

export function parseSyncOp(input: unknown): Result<SyncOp, OpError> {
  if (!isRecord(input)) {
    return err({ kind: "invalid-op", message: "SyncOp must be an object" });
  }
  const opIdRes = parseOpId(readOwn(input, "opId"));
  if (!opIdRes.ok) return opIdRes;

  const hlcRes = parseHlcStamp(readOwn(input, "hlc"));
  if (!hlcRes.ok) {
    return err({ kind: "invalid-op", message: "Invalid HLC stamp" });
  }

  const opParts = splitOpId(opIdRes.value);
  if (hlcRes.value.deviceId !== opParts.deviceId) {
    return err({
      kind: "hlc-device-mismatch",
      opId: opIdRes.value,
      hlcDeviceId: hlcRes.value.deviceId,
    });
  }

  const depsRes = parseOpIdList(readOwn(input, "deps"), "deps");
  if (!depsRes.ok) return depsRes;
  if (depsRes.value.includes(opIdRes.value)) {
    return err({ kind: "self-dependency", opId: opIdRes.value });
  }

  const recordingId = readOwn(input, "recordingId");
  if (typeof recordingId !== "string" || recordingId.length === 0) {
    return err({
      kind: "invalid-op",
      message: "recordingId must be a non-empty string",
    });
  }

  const base: SyncOpBase = {
    opId: opIdRes.value,
    hlc: hlcRes.value,
    deps: depsRes.value,
    recordingId,
  };

  const kind = readOwn(input, "kind");
  switch (kind) {
    case "CreateRecording": {
      const title = readOwn(input, "title");
      const source = parseRecordingSource(readOwn(input, "source"));
      const policyRes = parseRecordingPolicy(readOwn(input, "policy"));
      const durationMs = readOwn(input, "durationMs");
      const createdAtMs = readOwn(input, "createdAtMs");
      if (
        typeof title !== "string" ||
        source === undefined ||
        !policyRes.ok ||
        !isNonNegativeSafeInt(durationMs) ||
        !isNonNegativeSafeInt(createdAtMs)
      ) {
        return err({
          kind: "invalid-op",
          message: "Invalid CreateRecording payload",
        });
      }
      return ok({
        ...base,
        kind: "CreateRecording",
        title,
        source,
        policy: policyRes.value,
        durationMs,
        createdAtMs,
      });
    }

    case "SetRecordingTitle": {
      const title = readOwn(input, "title");
      if (typeof title !== "string") {
        return err({
          kind: "invalid-op",
          message: "SetRecordingTitle title must be a string",
        });
      }
      return ok({ ...base, kind: "SetRecordingTitle", title });
    }

    case "SetRecordingPolicy": {
      const policyRes = parseRecordingPolicy(readOwn(input, "policy"));
      if (!policyRes.ok) {
        return err({
          kind: "invalid-op",
          message: "Invalid SetRecordingPolicy payload",
        });
      }
      return ok({
        ...base,
        kind: "SetRecordingPolicy",
        policy: policyRes.value,
      });
    }

    case "AddTag": {
      const tag = readOwn(input, "tag");
      if (typeof tag !== "string" || tag.trim().length === 0) {
        return err({
          kind: "invalid-op",
          message: "AddTag tag must be a non-empty string",
        });
      }
      return ok({ ...base, kind: "AddTag", tag });
    }

    case "RemoveTag": {
      const tag = readOwn(input, "tag");
      if (typeof tag !== "string" || tag.trim().length === 0) {
        return err({
          kind: "invalid-op",
          message: "RemoveTag tag must be a non-empty string",
        });
      }
      const observedRes = parseOpIdList(
        readOwn(input, "observedAddOpIds"),
        "observedAddOpIds",
      );
      if (!observedRes.ok) return observedRes;
      return ok({
        ...base,
        kind: "RemoveTag",
        tag,
        observedAddOpIds: observedRes.value,
      });
    }

    case "AttachTrack": {
      const trackRole = parseTrackRole(readOwn(input, "trackRole"));
      const blobIdRes = parseBlobId(readOwn(input, "blobId"));
      if (trackRole === undefined || !blobIdRes.ok) {
        return err({
          kind: "invalid-op",
          message: "Invalid AttachTrack trackRole or blobId",
        });
      }
      const rawPeaks = readOwn(input, "waveformPeaks");
      let waveformPeaks: WaveformPeaks | undefined;
      if (rawPeaks !== undefined && rawPeaks !== null) {
        const peaksRes = decodeWaveformPeaks(rawPeaks);
        if (!peaksRes.ok) {
          return err({
            kind: "invalid-op",
            message: "Invalid AttachTrack waveformPeaks",
          });
        }
        waveformPeaks = peaksRes.value;
      }
      return ok({
        ...base,
        kind: "AttachTrack",
        trackRole,
        blobId: blobIdRes.value,
        waveformPeaks,
      });
    }

    case "DeleteRecording":
      return ok({ ...base, kind: "DeleteRecording" });

    default:
      return err({ kind: "invalid-op", message: "Unknown SyncOp kind" });
  }
}

export function canonicalizeSyncOpForJson(op: SyncOp): Record<string, unknown> {
  const base = {
    kind: op.kind,
    opId: op.opId,
    hlc: {
      wallMs: op.hlc.wallMs,
      counter: op.hlc.counter,
      deviceId: op.hlc.deviceId,
    },
    deps: [...canonicalizeOpIdSet(op.deps)],
    recordingId: op.recordingId,
  };

  switch (op.kind) {
    case "CreateRecording":
      return {
        ...base,
        title: op.title,
        source: op.source,
        policy: {
          inference: {
            audio: op.policy.inference.audio,
            text: op.policy.inference.text,
          },
          visibility: op.policy.visibility,
        },
        durationMs: op.durationMs,
        createdAtMs: op.createdAtMs,
      };
    case "SetRecordingTitle":
      return { ...base, title: op.title };
    case "SetRecordingPolicy":
      return {
        ...base,
        policy: {
          inference: {
            audio: op.policy.inference.audio,
            text: op.policy.inference.text,
          },
          visibility: op.policy.visibility,
        },
      };
    case "AddTag":
      return { ...base, tag: op.tag };
    case "RemoveTag":
      return {
        ...base,
        tag: op.tag,
        observedAddOpIds: [...canonicalizeOpIdSet(op.observedAddOpIds)],
      };
    case "AttachTrack":
      return {
        ...base,
        trackRole: op.trackRole,
        blobId: op.blobId,
        waveformPeaks:
          op.waveformPeaks !== undefined
            ? {
                version: op.waveformPeaks.version,
                bucketCount: op.waveformPeaks.bucketCount,
                peaks: [...op.waveformPeaks.peaks],
              }
            : null,
      };
    case "DeleteRecording":
      return base;
    default: {
      const exhaustive: never = op;
      return exhaustive;
    }
  }
}

export function serializeSyncOp(op: SyncOp): string {
  return JSON.stringify(canonicalizeSyncOpForJson(op));
}

export function parseSyncOpJson(raw: string): Result<SyncOp, OpError> {
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch {
    return err({ kind: "invalid-op", message: "Malformed SyncOp JSON" });
  }
  return parseSyncOp(decoded);
}
