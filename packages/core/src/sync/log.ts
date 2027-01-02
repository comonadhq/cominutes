import type { BlobId, WaveformPeaks } from "../blobs/index";
import type { RecordingSource, TrackRole } from "../db/schema";
import {
  DEFAULT_RECORDING_POLICY,
  type RecordingPolicy,
} from "../policy/index";
import type { HlcStamp } from "./hlc";
import {
  canonicalizeOpIdSet,
  compareOpId,
  compareSyncOpOrder,
  serializeSyncOp,
  type OpId,
  type SyncOp,
} from "./op";

type LwwRegister<A> = {
  readonly value: A;
  readonly hlc: HlcStamp;
  readonly opId: OpId;
};

type OrSetState = {
  readonly added: ReadonlyMap<string, ReadonlySet<OpId>>;
  readonly removed: ReadonlyMap<string, ReadonlySet<OpId>>;
};

type CreationMetadata = {
  readonly source: RecordingSource;
  readonly durationMs: number;
  readonly createdAtMs: number;
};

type TrackPayload = {
  readonly blobId: BlobId;
  readonly waveformPeaks: WaveformPeaks | undefined;
};

type RecordingAccumulator = {
  readonly recordingId: string;
  readonly creation: LwwRegister<CreationMetadata> | undefined;
  readonly title: LwwRegister<string> | undefined;
  readonly policy: LwwRegister<RecordingPolicy> | undefined;
  readonly tracks: ReadonlyMap<TrackRole, LwwRegister<TrackPayload>>;
  readonly tags: OrSetState;
  readonly tombstone: LwwRegister<true> | undefined;
  readonly maxWallMs: number;
};

export type MaterializedTrack = {
  readonly recordingId: string;
  readonly trackRole: TrackRole;
  readonly blobId: BlobId;
  readonly waveformPeaks: WaveformPeaks | undefined;
};

export type MaterializedRecording = {
  readonly recordingId: string;
  readonly title: string;
  readonly source: RecordingSource;
  readonly policy: RecordingPolicy;
  readonly durationMs: number;
  readonly createdAtMs: number;
  readonly updatedAtMs: number;
  readonly tracks: readonly MaterializedTrack[];
  readonly tags: readonly string[];
};

export type RecordingTombstone = {
  readonly recordingId: string;
  readonly deletedBy: OpId;
  readonly deletedAt: HlcStamp;
};

export type MaterializedVaultState = {
  readonly recordings: Readonly<Record<string, MaterializedRecording>>;
  readonly tombstones: Readonly<Record<string, RecordingTombstone>>;
};

export type SyncOpConflict = {
  readonly opId: OpId;
  readonly variants: readonly SyncOp[];
};

export type SyncLogState = {
  readonly observed: ReadonlyMap<OpId, ReadonlyMap<string, SyncOp>>;
  readonly appliedOps: ReadonlyMap<OpId, SyncOp>;
  readonly pendingOps: ReadonlyMap<OpId, SyncOp>;
  readonly conflicts: ReadonlyMap<OpId, readonly SyncOp[]>;
  readonly accumulators: ReadonlyMap<string, RecordingAccumulator>;
};

export type ApplyOpOutcome = "applied" | "buffered" | "duplicate" | "conflict";

export type ApplyOpResult = {
  readonly state: SyncLogState;
  readonly outcome: ApplyOpOutcome;
  readonly appliedOpIds: readonly OpId[];
};

function compareLex(left: string, right: string): -1 | 0 | 1 {
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

function normalizeOp(op: SyncOp): SyncOp {
  const deps = canonicalizeOpIdSet(op.deps);
  switch (op.kind) {
    case "RemoveTag":
      return {
        ...op,
        deps,
        observedAddOpIds: canonicalizeOpIdSet(op.observedAddOpIds),
      };
    case "CreateRecording":
    case "SetRecordingTitle":
    case "SetRecordingPolicy":
    case "AddTag":
    case "AttachTrack":
    case "DeleteRecording":
      return { ...op, deps };
    default: {
      const exhaustive: never = op;
      return exhaustive;
    }
  }
}

function emptyOrSet(): OrSetState {
  return {
    added: new Map<string, ReadonlySet<OpId>>(),
    removed: new Map<string, ReadonlySet<OpId>>(),
  };
}

function emptyRecordingAccumulator(recordingId: string): RecordingAccumulator {
  return {
    recordingId,
    creation: undefined,
    title: undefined,
    policy: undefined,
    tracks: new Map<TrackRole, LwwRegister<TrackPayload>>(),
    tags: emptyOrSet(),
    tombstone: undefined,
    maxWallMs: 0,
  };
}

function pickLww<A>(
  current: LwwRegister<A> | undefined,
  candidate: LwwRegister<A>,
): LwwRegister<A> {
  if (current === undefined) return candidate;
  return compareSyncOpOrder(candidate, current) > 0 ? candidate : current;
}

function addOrSetTag(state: OrSetState, tag: string, opId: OpId): OrSetState {
  const nextAdded = new Map(state.added);
  const existing = nextAdded.get(tag);
  const nextIds = new Set(existing);
  nextIds.add(opId);
  nextAdded.set(tag, nextIds);
  return { added: nextAdded, removed: state.removed };
}

function removeOrSetTag(
  state: OrSetState,
  tag: string,
  observedAddOpIds: readonly OpId[],
): OrSetState {
  if (observedAddOpIds.length === 0) return state;
  const nextRemoved = new Map(state.removed);
  const existing = nextRemoved.get(tag);
  const nextIds = new Set(existing);
  for (const id of observedAddOpIds) {
    nextIds.add(id);
  }
  nextRemoved.set(tag, nextIds);
  return { added: state.added, removed: nextRemoved };
}

function activeOrSetTags(state: OrSetState): readonly string[] {
  const active: string[] = [];
  for (const [tag, addedIds] of state.added.entries()) {
    const removedIds = state.removed.get(tag);
    let present = false;
    for (const id of addedIds) {
      if (removedIds === undefined || !removedIds.has(id)) {
        present = true;
        break;
      }
    }
    if (present) {
      active.push(tag);
    }
  }
  active.sort(compareLex);
  return active;
}

function reduceOpIntoAccumulator(
  acc: RecordingAccumulator,
  op: SyncOp,
): RecordingAccumulator {
  const nextWallMs = Math.max(acc.maxWallMs, op.hlc.wallMs);

  switch (op.kind) {
    case "CreateRecording": {
      const creation = pickLww(acc.creation, {
        value: {
          source: op.source,
          durationMs: op.durationMs,
          createdAtMs: op.createdAtMs,
        },
        hlc: op.hlc,
        opId: op.opId,
      });
      const title = pickLww(acc.title, {
        value: op.title,
        hlc: op.hlc,
        opId: op.opId,
      });
      const policy = pickLww(acc.policy, {
        value: op.policy,
        hlc: op.hlc,
        opId: op.opId,
      });
      return {
        ...acc,
        creation,
        title,
        policy,
        maxWallMs: Math.max(nextWallMs, op.createdAtMs),
      };
    }

    case "SetRecordingTitle": {
      const title = pickLww(acc.title, {
        value: op.title,
        hlc: op.hlc,
        opId: op.opId,
      });
      return { ...acc, title, maxWallMs: nextWallMs };
    }

    case "SetRecordingPolicy": {
      const policy = pickLww(acc.policy, {
        value: op.policy,
        hlc: op.hlc,
        opId: op.opId,
      });
      return { ...acc, policy, maxWallMs: nextWallMs };
    }

    case "AddTag":
      return {
        ...acc,
        tags: addOrSetTag(acc.tags, op.tag, op.opId),
        maxWallMs: nextWallMs,
      };

    case "RemoveTag":
      return {
        ...acc,
        tags: removeOrSetTag(acc.tags, op.tag, op.observedAddOpIds),
        maxWallMs: nextWallMs,
      };

    case "AttachTrack": {
      const nextTracks = new Map(acc.tracks);
      const current = nextTracks.get(op.trackRole);
      nextTracks.set(
        op.trackRole,
        pickLww(current, {
          value: { blobId: op.blobId, waveformPeaks: op.waveformPeaks },
          hlc: op.hlc,
          opId: op.opId,
        }),
      );
      return { ...acc, tracks: nextTracks, maxWallMs: nextWallMs };
    }

    case "DeleteRecording": {
      const tombstone = pickLww(acc.tombstone, {
        value: true as const,
        hlc: op.hlc,
        opId: op.opId,
      });
      return { ...acc, tombstone, maxWallMs: nextWallMs };
    }

    default: {
      const exhaustive: never = op;
      return exhaustive;
    }
  }
}

function drainPending(
  appliedOps: Map<OpId, SyncOp>,
  pendingOps: Map<OpId, SyncOp>,
  accumulators: Map<string, RecordingAccumulator>,
): OpId[] {
  const newlyApplied: OpId[] = [];
  if (pendingOps.size === 0) return newlyApplied;

  const missingCount = new Map<OpId, number>();
  const dependents = new Map<OpId, OpId[]>();
  let readyWave: SyncOp[] = [];

  for (const candidate of pendingOps.values()) {
    let missing = 0;
    for (const dep of candidate.deps) {
      if (!appliedOps.has(dep)) {
        missing++;
        const list = dependents.get(dep);
        if (list !== undefined) {
          list.push(candidate.opId);
        } else {
          dependents.set(dep, [candidate.opId]);
        }
      }
    }
    missingCount.set(candidate.opId, missing);
    if (missing === 0) {
      readyWave.push(candidate);
    }
  }

  while (readyWave.length > 0) {
    readyWave.sort(compareSyncOpOrder);
    const nextWave: SyncOp[] = [];
    for (const readyOp of readyWave) {
      pendingOps.delete(readyOp.opId);
      if (appliedOps.has(readyOp.opId)) continue;
      appliedOps.set(readyOp.opId, readyOp);
      const currentAcc =
        accumulators.get(readyOp.recordingId) ??
        emptyRecordingAccumulator(readyOp.recordingId);
      accumulators.set(
        readyOp.recordingId,
        reduceOpIntoAccumulator(currentAcc, readyOp),
      );
      newlyApplied.push(readyOp.opId);

      const waiting = dependents.get(readyOp.opId);
      if (waiting !== undefined) {
        for (const depId of waiting) {
          const left = (missingCount.get(depId) ?? 1) - 1;
          missingCount.set(depId, left);
          if (left === 0) {
            const unblocked = pendingOps.get(depId);
            if (unblocked !== undefined) {
              nextWave.push(unblocked);
            }
          }
        }
      }
    }
    readyWave = nextWave;
  }

  return newlyApplied;
}

function rebuildFromObserved(
  observed: ReadonlyMap<OpId, ReadonlyMap<string, SyncOp>>,
): SyncLogState {
  const appliedOps = new Map<OpId, SyncOp>();
  const pendingOps = new Map<OpId, SyncOp>();
  const conflicts = new Map<OpId, readonly SyncOp[]>();
  const accumulators = new Map<string, RecordingAccumulator>();

  const sortedIds = Array.from(observed.keys()).sort(compareOpId);
  for (const opId of sortedIds) {
    const variants = observed.get(opId);
    if (variants === undefined || variants.size === 0) continue;
    if (variants.size > 1) {
      const sortedVariants = Array.from(variants.entries())
        .sort((a, b) => compareLex(a[0], b[0]))
        .map((entry) => entry[1]);
      conflicts.set(opId, sortedVariants);
      continue;
    }
    const single = variants.values().next().value;
    if (single !== undefined) {
      pendingOps.set(opId, single);
    }
  }

  drainPending(appliedOps, pendingOps, accumulators);

  return {
    observed,
    appliedOps,
    pendingOps,
    conflicts,
    accumulators,
  };
}

export function emptySyncLogState(): SyncLogState {
  return {
    observed: new Map<OpId, ReadonlyMap<string, SyncOp>>(),
    appliedOps: new Map<OpId, SyncOp>(),
    pendingOps: new Map<OpId, SyncOp>(),
    conflicts: new Map<OpId, readonly SyncOp[]>(),
    accumulators: new Map<string, RecordingAccumulator>(),
  };
}

export function applySyncOp(state: SyncLogState, rawOp: SyncOp): ApplyOpResult {
  const op = normalizeOp(rawOp);
  const canonicalKey = serializeSyncOp(op);
  const existingVariants = state.observed.get(op.opId);

  if (existingVariants !== undefined) {
    if (existingVariants.has(canonicalKey)) {
      return { state, outcome: "duplicate", appliedOpIds: [] };
    }
    const nextObserved = new Map(state.observed);
    const nextVariants = new Map(existingVariants);
    nextVariants.set(canonicalKey, op);
    nextObserved.set(op.opId, nextVariants);
    return {
      state: rebuildFromObserved(nextObserved),
      outcome: "conflict",
      appliedOpIds: [],
    };
  }

  const nextObserved = new Map(state.observed);
  nextObserved.set(op.opId, new Map<string, SyncOp>([[canonicalKey, op]]));

  const readyNow = op.deps.every((dep) => state.appliedOps.has(dep));
  if (!readyNow) {
    const nextPending = new Map(state.pendingOps);
    nextPending.set(op.opId, op);
    return {
      state: {
        observed: nextObserved,
        appliedOps: state.appliedOps,
        pendingOps: nextPending,
        conflicts: state.conflicts,
        accumulators: state.accumulators,
      },
      outcome: "buffered",
      appliedOpIds: [],
    };
  }

  const nextApplied = new Map(state.appliedOps);
  const nextPending = new Map(state.pendingOps);
  const nextAccumulators = new Map(state.accumulators);

  nextApplied.set(op.opId, op);
  const initialAcc =
    nextAccumulators.get(op.recordingId) ??
    emptyRecordingAccumulator(op.recordingId);
  nextAccumulators.set(op.recordingId, reduceOpIntoAccumulator(initialAcc, op));

  const drained = drainPending(nextApplied, nextPending, nextAccumulators);

  return {
    state: {
      observed: nextObserved,
      appliedOps: nextApplied,
      pendingOps: nextPending,
      conflicts: state.conflicts,
      accumulators: nextAccumulators,
    },
    outcome: "applied",
    appliedOpIds: [op.opId, ...drained],
  };
}

export function applySyncOps(
  state: SyncLogState,
  ops: readonly SyncOp[],
): SyncLogState {
  if (ops.length === 0) return state;

  const nextObserved = new Map<OpId, ReadonlyMap<string, SyncOp>>(
    state.observed,
  );
  const nextApplied = new Map<OpId, SyncOp>(state.appliedOps);
  const nextPending = new Map<OpId, SyncOp>(state.pendingOps);
  const nextAccumulators = new Map<string, RecordingAccumulator>(
    state.accumulators,
  );

  let needsConflictRebuild = false;
  let hasNewOps = false;

  for (const rawOp of ops) {
    const op = normalizeOp(rawOp);
    const canonicalKey = serializeSyncOp(op);
    const existing = nextObserved.get(op.opId);
    if (existing !== undefined) {
      if (existing.has(canonicalKey)) continue;
      const updated = new Map(existing);
      updated.set(canonicalKey, op);
      nextObserved.set(op.opId, updated);
      needsConflictRebuild = true;
      continue;
    }
    nextObserved.set(op.opId, new Map<string, SyncOp>([[canonicalKey, op]]));
    nextPending.set(op.opId, op);
    hasNewOps = true;
  }

  if (needsConflictRebuild) {
    return rebuildFromObserved(nextObserved);
  }
  if (!hasNewOps) {
    return state;
  }

  drainPending(nextApplied, nextPending, nextAccumulators);
  return {
    observed: nextObserved,
    appliedOps: nextApplied,
    pendingOps: nextPending,
    conflicts: state.conflicts,
    accumulators: nextAccumulators,
  };
}

export function mergeSyncLogStates(
  left: SyncLogState,
  right: SyncLogState,
): SyncLogState {
  const mergedObserved = new Map<OpId, Map<string, SyncOp>>();
  for (const [opId, variants] of left.observed.entries()) {
    mergedObserved.set(opId, new Map(variants));
  }
  for (const [opId, variants] of right.observed.entries()) {
    const existing = mergedObserved.get(opId);
    if (existing === undefined) {
      mergedObserved.set(opId, new Map(variants));
    } else {
      for (const [key, op] of variants.entries()) {
        if (!existing.has(key)) {
          existing.set(key, op);
        }
      }
    }
  }
  return rebuildFromObserved(mergedObserved);
}

export const SyncLogSemilattice = {
  empty: emptySyncLogState,
  combine: mergeSyncLogStates,
} as const;

export function listAppliedOps(state: SyncLogState): readonly SyncOp[] {
  const ops = Array.from(state.appliedOps.values());
  ops.sort(compareSyncOpOrder);
  return ops;
}

export function listPendingOps(state: SyncLogState): readonly SyncOp[] {
  const ops = Array.from(state.pendingOps.values());
  ops.sort(compareSyncOpOrder);
  return ops;
}

export function listSyncOpConflicts(
  state: SyncLogState,
): readonly SyncOpConflict[] {
  const ids = Array.from(state.conflicts.keys()).sort(compareOpId);
  const result: SyncOpConflict[] = [];
  for (const opId of ids) {
    const variants = state.conflicts.get(opId);
    if (variants !== undefined && variants.length > 1) {
      result.push({ opId, variants });
    }
  }
  return result;
}

type TarjanFrame = {
  readonly node: OpId;
  readonly neighbors: readonly OpId[];
  nextNeighborIdx: number;
};

export function detectPendingCycles(
  state: SyncLogState,
): readonly (readonly OpId[])[] {
  const nodes = Array.from(state.pendingOps.keys()).sort(compareOpId);
  const indexByNode = new Map<OpId, number>();
  const lowLink = new Map<OpId, number>();
  const onStack = new Set<OpId>();
  const tarjanStack: OpId[] = [];
  const workStack: TarjanFrame[] = [];
  const cycles: (readonly OpId[])[] = [];
  let nextIndex = 0;

  const pendingNeighbors = (node: OpId): readonly OpId[] => {
    const op = state.pendingOps.get(node);
    if (op === undefined) return [];
    const deps: OpId[] = [];
    for (const dep of op.deps) {
      if (state.pendingOps.has(dep)) {
        deps.push(dep);
      }
    }
    return deps;
  };

  const pushNode = (node: OpId): void => {
    indexByNode.set(node, nextIndex);
    lowLink.set(node, nextIndex);
    nextIndex++;
    tarjanStack.push(node);
    onStack.add(node);
    workStack.push({
      node,
      neighbors: pendingNeighbors(node),
      nextNeighborIdx: 0,
    });
  };

  for (const startNode of nodes) {
    if (indexByNode.has(startNode)) continue;
    pushNode(startNode);

    while (workStack.length > 0) {
      const frame = workStack[workStack.length - 1];
      if (frame === undefined) break;

      if (frame.nextNeighborIdx < frame.neighbors.length) {
        const dep = frame.neighbors[frame.nextNeighborIdx];
        frame.nextNeighborIdx++;
        if (dep === undefined) continue;
        if (!indexByNode.has(dep)) {
          pushNode(dep);
        } else if (onStack.has(dep)) {
          const currentLow = lowLink.get(frame.node) ?? 0;
          const depIndex = indexByNode.get(dep) ?? 0;
          lowLink.set(frame.node, Math.min(currentLow, depIndex));
        }
        continue;
      }

      workStack.pop();
      const finishedNode = frame.node;
      const finishedLow = lowLink.get(finishedNode) ?? 0;
      const parent = workStack[workStack.length - 1];
      if (parent !== undefined) {
        const parentLow = lowLink.get(parent.node) ?? 0;
        lowLink.set(parent.node, Math.min(parentLow, finishedLow));
      }

      if (finishedLow === indexByNode.get(finishedNode)) {
        const component: OpId[] = [];
        let popped = tarjanStack.pop();
        while (popped !== undefined) {
          onStack.delete(popped);
          component.push(popped);
          if (popped === finishedNode) break;
          popped = tarjanStack.pop();
        }
        if (component.length > 1) {
          component.sort(compareOpId);
          cycles.push(component);
        } else if (component.length === 1) {
          const only = component[0];
          const onlyOp =
            only !== undefined ? state.pendingOps.get(only) : undefined;
          if (
            only !== undefined &&
            onlyOp !== undefined &&
            onlyOp.deps.includes(only)
          ) {
            cycles.push([only]);
          }
        }
      }
    }
  }

  cycles.sort((a, b) => {
    const firstA = a[0];
    const firstB = b[0];
    if (firstA === undefined || firstB === undefined) return 0;
    return compareOpId(firstA, firstB);
  });
  return cycles;
}

export function observedTagOpIds(
  state: SyncLogState,
  recordingId: string,
  tag: string,
): readonly OpId[] {
  const acc = state.accumulators.get(recordingId);
  if (acc === undefined) return [];
  const added = acc.tags.added.get(tag);
  if (added === undefined) return [];
  const removed = acc.tags.removed.get(tag);
  const activeIds: OpId[] = [];
  for (const id of added) {
    if (removed === undefined || !removed.has(id)) {
      activeIds.push(id);
    }
  }
  activeIds.sort(compareOpId);
  return activeIds;
}

export function getCausalHeads(state: SyncLogState): readonly OpId[] {
  const referenced = new Set<OpId>();
  for (const op of state.appliedOps.values()) {
    for (const dep of op.deps) {
      referenced.add(dep);
    }
  }
  const heads: OpId[] = [];
  for (const opId of state.appliedOps.keys()) {
    if (!referenced.has(opId)) {
      heads.push(opId);
    }
  }
  heads.sort(compareOpId);
  return heads;
}

export function materializeVaultState(
  state: SyncLogState,
): MaterializedVaultState {
  const recordingIds = Array.from(state.accumulators.keys()).sort(compareLex);
  const recordingEntries: Array<readonly [string, MaterializedRecording]> = [];
  const tombstoneEntries: Array<readonly [string, RecordingTombstone]> = [];

  for (const recordingId of recordingIds) {
    const acc = state.accumulators.get(recordingId);
    if (acc === undefined) continue;

    if (acc.tombstone !== undefined) {
      tombstoneEntries.push([
        recordingId,
        {
          recordingId,
          deletedBy: acc.tombstone.opId,
          deletedAt: acc.tombstone.hlc,
        },
      ]);
      continue;
    }

    if (acc.creation === undefined) continue;

    const trackRoles = Array.from(acc.tracks.keys()).sort(compareLex);
    const tracks: MaterializedTrack[] = [];
    for (const role of trackRoles) {
      const reg = acc.tracks.get(role);
      if (reg === undefined) continue;
      tracks.push({
        recordingId,
        trackRole: role,
        blobId: reg.value.blobId,
        waveformPeaks: reg.value.waveformPeaks,
      });
    }

    const createdAtMs = acc.creation.value.createdAtMs;
    recordingEntries.push([
      recordingId,
      {
        recordingId,
        title: acc.title !== undefined ? acc.title.value : "",
        source: acc.creation.value.source,
        policy:
          acc.policy !== undefined
            ? acc.policy.value
            : DEFAULT_RECORDING_POLICY,
        durationMs: acc.creation.value.durationMs,
        createdAtMs,
        updatedAtMs: Math.max(createdAtMs, acc.maxWallMs),
        tracks,
        tags: activeOrSetTags(acc.tags),
      },
    ]);
  }

  return {
    recordings: Object.fromEntries(recordingEntries),
    tombstones: Object.fromEntries(tombstoneEntries),
  };
}
