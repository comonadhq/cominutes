import { describe, expect, test } from "bun:test";
import {
  DEFAULT_RECORDING_POLICY,
  SyncLogSemilattice,
  applySyncOp,
  applySyncOps,
  compareHlc,
  compareOpId,
  compareSyncOpOrder,
  createHlc,
  detectPendingCycles,
  emptySyncLogState,
  getCausalHeads,
  listAppliedOps,
  listPendingOps,
  listSyncOpConflicts,
  makeOpId,
  materializeVaultState,
  mergeSyncLogStates,
  observedTagOpIds,
  parseBlobId,
  parseDeviceId,
  parseHlc,
  parseOpId,
  parseSyncOp,
  parseSyncOpJson,
  receiveHlc,
  serializeHlc,
  serializeSyncOp,
  splitOpId,
  tickHlc,
  type BlobId,
  type DeviceId,
  type HlcStamp,
  type OpId,
  type RecordingPolicy,
  type SyncOp,
} from "../src/index";

function mustDeviceId(hexFill: string): DeviceId {
  const res = parseDeviceId(`dev_${hexFill.repeat(16)}`);
  if (!res.ok) throw new Error(`Invalid test device id: ${hexFill}`);
  return res.value;
}

function mustBlobId(hexFill: string): BlobId {
  const res = parseBlobId(hexFill.repeat(32));
  if (!res.ok) throw new Error(`Invalid test blob id: ${hexFill}`);
  return res.value;
}

function mustOpId(deviceId: DeviceId, seq: number): OpId {
  const res = makeOpId(deviceId, seq);
  if (!res.ok) throw new Error(`Invalid test op id: ${deviceId}:${seq}`);
  return res.value;
}

function mustHlc(
  deviceId: DeviceId,
  wallMs: number,
  counter: number,
): HlcStamp {
  const res = createHlc(deviceId, wallMs, counter);
  if (!res.ok) throw new Error("Invalid test HLC");
  return res.value;
}

function createMulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function shuffle<A>(items: readonly A[], nextRand: () => number): A[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(nextRand() * (i + 1));
    const left = copy[i];
    const right = copy[j];
    if (left !== undefined && right !== undefined) {
      copy[i] = right;
      copy[j] = left;
    }
  }
  return copy;
}

const DEV_A = mustDeviceId("0a");
const DEV_B = mustDeviceId("0b");
const DEV_C = mustDeviceId("0c");
const BLOB_1 = mustBlobId("11");
const BLOB_2 = mustBlobId("22");
const BLOB_3 = mustBlobId("33");

describe("Hybrid Logical Clock (HLC) total order and codec", () => {
  test("compareHlc defines a strict total order breaking ties by wallMs, counter, then deviceId", () => {
    const stamps: readonly HlcStamp[] = [
      mustHlc(DEV_A, 0, 0),
      mustHlc(DEV_B, 0, 0),
      mustHlc(DEV_A, 1000, 0),
      mustHlc(DEV_B, 1000, 0),
      mustHlc(DEV_C, 1000, 0),
      mustHlc(DEV_A, 1000, 1),
      mustHlc(DEV_B, 1000, 1),
      mustHlc(DEV_A, 1001, 0),
    ];

    for (let i = 0; i < stamps.length; i++) {
      const a = stamps[i];
      if (a === undefined) continue;
      expect(compareHlc(a, a)).toBe(0);
      for (let j = i + 1; j < stamps.length; j++) {
        const b = stamps[j];
        if (b === undefined) continue;
        expect(compareHlc(a, b)).toBe(-1);
        expect(compareHlc(b, a)).toBe(1);
        expect(serializeHlc(a) < serializeHlc(b)).toBe(true);
      }
    }
  });

  test("tickHlc and receiveHlc advance monotonically even under clock regression", () => {
    const initial = mustHlc(DEV_A, 5000, 2);

    const regressed = tickHlc(initial, 4000);
    expect(regressed).toEqual({
      ok: true,
      value: { wallMs: 5000, counter: 3, deviceId: DEV_A },
    });

    const advanced = tickHlc(initial, 6000);
    expect(advanced).toEqual({
      ok: true,
      value: { wallMs: 6000, counter: 0, deviceId: DEV_A },
    });

    const sameWallRemote = mustHlc(DEV_B, 5000, 7);
    const mergedSame = receiveHlc(initial, sameWallRemote, 4500);
    expect(mergedSame).toEqual({
      ok: true,
      value: { wallMs: 5000, counter: 8, deviceId: DEV_A },
    });

    const aheadRemote = mustHlc(DEV_B, 9000, 4);
    const mergedAhead = receiveHlc(initial, aheadRemote, 5500);
    expect(mergedAhead).toEqual({
      ok: true,
      value: { wallMs: 9000, counter: 5, deviceId: DEV_A },
    });

    const localAhead = receiveHlc(initial, mustHlc(DEV_B, 3000, 9), 4000);
    expect(localAhead).toEqual({
      ok: true,
      value: { wallMs: 5000, counter: 3, deviceId: DEV_A },
    });

    const physicalAhead = receiveHlc(initial, mustHlc(DEV_B, 5000, 1), 10000);
    expect(physicalAhead).toEqual({
      ok: true,
      value: { wallMs: 10000, counter: 0, deviceId: DEV_A },
    });

    expect(tickHlc(initial, -1).ok).toBe(false);
    expect(tickHlc(initial, 1.5).ok).toBe(false);
    expect(receiveHlc(initial, sameWallRemote, Number.NaN).ok).toBe(false);
  });

  test("parseHlc and serializeHlc satisfy the retract law and reject bad classes", () => {
    const samples: readonly HlcStamp[] = [
      mustHlc(DEV_A, 0, 0),
      mustHlc(DEV_B, 1_700_000_000_000, 42),
      mustHlc(DEV_C, Number.MAX_SAFE_INTEGER, 999999),
    ];
    for (const stamp of samples) {
      const encoded = serializeHlc(stamp);
      expect(parseHlc(encoded)).toEqual({ ok: true, value: stamp });
    }

    expect(parseHlc("not-an-hlc").ok).toBe(false);
    expect(parseHlc(`-1:0:${DEV_A}`).ok).toBe(false);
    expect(parseHlc(`10:-1:${DEV_A}`).ok).toBe(false);
    expect(parseHlc(`10:0:bad-device`).ok).toBe(false);
    expect(parseHlc(`9999999999999999:0:${DEV_A}`).ok).toBe(false);
    expect(parseHlc(12345).ok).toBe(false);
  });
});

describe("OpId and SyncOp codec", () => {
  test("OpId validates monotonic seq >= 1, splits cleanly, and orders numerically by seq", () => {
    const op2 = mustOpId(DEV_A, 2);
    const op10 = mustOpId(DEV_A, 10);
    const opB1 = mustOpId(DEV_B, 1);

    expect(parseOpId(String(op2))).toEqual({ ok: true, value: op2 });
    expect(splitOpId(op10)).toEqual({ deviceId: DEV_A, seq: 10 });
    expect(compareOpId(op2, op10)).toBe(-1);
    expect(compareOpId(op10, op2)).toBe(1);
    expect(compareOpId(op10, opB1)).toBe(-1);

    expect(makeOpId(DEV_A, 0).ok).toBe(false);
    expect(makeOpId(DEV_A, -3).ok).toBe(false);
    expect(makeOpId(DEV_A, 1.5).ok).toBe(false);
    expect(parseOpId(`${DEV_A}:0`).ok).toBe(false);
    expect(parseOpId(`${DEV_A}:01`).ok).toBe(false);
    expect(parseOpId("bad:1").ok).toBe(false);
  });

  test("serializeSyncOp and parseSyncOpJson round-trip every SyncOp variant and reject self-deps", () => {
    const op1Id = mustOpId(DEV_A, 1);
    const op2Id = mustOpId(DEV_A, 2);
    const cloudTextPolicy: RecordingPolicy = {
      inference: { audio: "LocalOnly", text: "CloudAllowed" },
      visibility: "HubMcpOnly",
    };

    const ops: readonly SyncOp[] = [
      {
        kind: "CreateRecording",
        opId: op1Id,
        hlc: mustHlc(DEV_A, 1000, 0),
        deps: [],
        recordingId: "rec-1",
        title: "Design sync",
        source: "desktop_macos",
        policy: DEFAULT_RECORDING_POLICY,
        durationMs: 60_000,
        createdAtMs: 1000,
      },
      {
        kind: "SetRecordingTitle",
        opId: op2Id,
        hlc: mustHlc(DEV_A, 1010, 0),
        deps: [op1Id],
        recordingId: "rec-1",
        title: "Design sync final",
      },
      {
        kind: "SetRecordingPolicy",
        opId: mustOpId(DEV_A, 3),
        hlc: mustHlc(DEV_A, 1020, 0),
        deps: [op2Id],
        recordingId: "rec-1",
        policy: cloudTextPolicy,
      },
      {
        kind: "AddTag",
        opId: mustOpId(DEV_A, 4),
        hlc: mustHlc(DEV_A, 1030, 0),
        deps: [op1Id],
        recordingId: "rec-1",
        tag: "architecture",
      },
      {
        kind: "RemoveTag",
        opId: mustOpId(DEV_A, 5),
        hlc: mustHlc(DEV_A, 1040, 0),
        deps: [mustOpId(DEV_A, 4)],
        recordingId: "rec-1",
        tag: "architecture",
        observedAddOpIds: [mustOpId(DEV_A, 4)],
      },
      {
        kind: "AttachTrack",
        opId: mustOpId(DEV_A, 6),
        hlc: mustHlc(DEV_A, 1050, 0),
        deps: [op1Id],
        recordingId: "rec-1",
        trackRole: "local_mic",
        blobId: BLOB_1,
        waveformPeaks: { version: 1, bucketCount: 3, peaks: [10, 128, 255] },
      },
      {
        kind: "DeleteRecording",
        opId: mustOpId(DEV_A, 7),
        hlc: mustHlc(DEV_A, 1060, 0),
        deps: [op1Id],
        recordingId: "rec-1",
      },
    ];

    for (const op of ops) {
      const parsed = parseSyncOpJson(serializeSyncOp(op));
      expect(parsed).toEqual({ ok: true, value: op });
    }

    const selfDepJson = JSON.stringify({
      kind: "DeleteRecording",
      opId: op1Id,
      hlc: mustHlc(DEV_A, 1000, 0),
      deps: [op1Id],
      recordingId: "rec-1",
    });
    expect(parseSyncOpJson(selfDepJson).ok).toBe(false);
    expect(parseSyncOpJson("{not-json").ok).toBe(false);
  });
});

describe("Causal CRDT sync log convergence (I2.4, I2.9, A2) [control:sync-convergence]", () => {
  test("LWW registers break ties strictly by HLC deviceId and exact-HLC OpId tie-breaker", () => {
    const create: SyncOp = {
      kind: "CreateRecording",
      opId: mustOpId(DEV_A, 1),
      hlc: mustHlc(DEV_A, 1000, 0),
      deps: [],
      recordingId: "rec-tie",
      title: "Base",
      source: "desktop_macos",
      policy: DEFAULT_RECORDING_POLICY,
      durationMs: 1000,
      createdAtMs: 1000,
    };

    const titleFromA: SyncOp = {
      kind: "SetRecordingTitle",
      opId: mustOpId(DEV_A, 2),
      hlc: mustHlc(DEV_A, 2000, 0),
      deps: [create.opId],
      recordingId: "rec-tie",
      title: "Title from A",
    };

    const titleFromB: SyncOp = {
      kind: "SetRecordingTitle",
      opId: mustOpId(DEV_B, 1),
      hlc: mustHlc(DEV_B, 2000, 0),
      deps: [create.opId],
      recordingId: "rec-tie",
      title: "Title from B",
    };

    const policyExactTie1: SyncOp = {
      kind: "SetRecordingPolicy",
      opId: mustOpId(DEV_C, 1),
      hlc: mustHlc(DEV_C, 3000, 5),
      deps: [create.opId],
      recordingId: "rec-tie",
      policy: {
        inference: { audio: "LocalOnly", text: "CloudAllowed" },
        visibility: "HubMcpOnly",
      },
    };

    const policyExactTie2: SyncOp = {
      kind: "SetRecordingPolicy",
      opId: mustOpId(DEV_C, 2),
      hlc: mustHlc(DEV_C, 3000, 5),
      deps: [create.opId],
      recordingId: "rec-tie",
      policy: {
        inference: { audio: "LocalOnly", text: "LocalOnly" },
        visibility: "CloudMirrorEncrypted",
      },
    };

    expect(compareHlc(policyExactTie1.hlc, policyExactTie2.hlc)).toBe(0);
    expect(compareSyncOpOrder(policyExactTie1, policyExactTie2)).toBe(-1);

    const forward = applySyncOps(emptySyncLogState(), [
      create,
      titleFromA,
      titleFromB,
      policyExactTie1,
      policyExactTie2,
    ]);
    const reverse = applySyncOps(emptySyncLogState(), [
      policyExactTie2,
      titleFromB,
      policyExactTie1,
      titleFromA,
      create,
    ]);

    const matForward = materializeVaultState(forward);
    const matReverse = materializeVaultState(reverse);
    expect(matForward).toEqual(matReverse);
    expect(JSON.stringify(matForward)).toBe(JSON.stringify(matReverse));

    const rec = matForward.recordings["rec-tie"];
    expect(rec?.title).toBe("Title from B");
    expect(rec?.policy).toEqual(policyExactTie2.policy);
  });

  test("OR-Set tags keep concurrent adds over concurrent removes and allow subsequent removal", () => {
    const create: SyncOp = {
      kind: "CreateRecording",
      opId: mustOpId(DEV_A, 1),
      hlc: mustHlc(DEV_A, 1000, 0),
      deps: [],
      recordingId: "rec-tags",
      title: "Tag sync",
      source: "desktop_macos",
      policy: DEFAULT_RECORDING_POLICY,
      durationMs: 5000,
      createdAtMs: 1000,
    };

    const addA: SyncOp = {
      kind: "AddTag",
      opId: mustOpId(DEV_A, 2),
      hlc: mustHlc(DEV_A, 1100, 0),
      deps: [create.opId],
      recordingId: "rec-tags",
      tag: "roadmap",
    };

    const addB: SyncOp = {
      kind: "AddTag",
      opId: mustOpId(DEV_B, 1),
      hlc: mustHlc(DEV_B, 1100, 0),
      deps: [create.opId],
      recordingId: "rec-tags",
      tag: "roadmap",
    };

    const stateAfterAddA = applySyncOps(emptySyncLogState(), [create, addA]);
    const observedByA = observedTagOpIds(stateAfterAddA, "rec-tags", "roadmap");
    expect(observedByA).toEqual([addA.opId]);

    const removeByA: SyncOp = {
      kind: "RemoveTag",
      opId: mustOpId(DEV_A, 3),
      hlc: mustHlc(DEV_A, 1200, 0),
      deps: [addA.opId],
      recordingId: "rec-tags",
      tag: "roadmap",
      observedAddOpIds: observedByA,
    };

    const order1 = applySyncOps(emptySyncLogState(), [
      create,
      addA,
      removeByA,
      addB,
    ]);
    const order2 = applySyncOps(emptySyncLogState(), [
      addB,
      removeByA,
      addA,
      create,
    ]);

    expect(materializeVaultState(order1)).toEqual(
      materializeVaultState(order2),
    );
    expect(materializeVaultState(order1).recordings["rec-tags"]?.tags).toEqual([
      "roadmap",
    ]);

    const observedBoth = observedTagOpIds(order1, "rec-tags", "roadmap");
    expect(observedBoth).toEqual([addB.opId]);

    const removeRemaining: SyncOp = {
      kind: "RemoveTag",
      opId: mustOpId(DEV_B, 2),
      hlc: mustHlc(DEV_B, 1300, 0),
      deps: [addB.opId, removeByA.opId],
      recordingId: "rec-tags",
      tag: "roadmap",
      observedAddOpIds: observedBoth,
    };

    const cleared = applySyncOp(order1, removeRemaining).state;
    expect(materializeVaultState(cleared).recordings["rec-tags"]?.tags).toEqual(
      [],
    );
  });

  test("DeleteRecording tombstone dominates concurrent metadata updates regardless of order", () => {
    const create: SyncOp = {
      kind: "CreateRecording",
      opId: mustOpId(DEV_A, 1),
      hlc: mustHlc(DEV_A, 1000, 0),
      deps: [],
      recordingId: "rec-del",
      title: "Temporary",
      source: "import",
      policy: DEFAULT_RECORDING_POLICY,
      durationMs: 1000,
      createdAtMs: 1000,
    };

    const deleteOp: SyncOp = {
      kind: "DeleteRecording",
      opId: mustOpId(DEV_A, 2),
      hlc: mustHlc(DEV_A, 2000, 0),
      deps: [create.opId],
      recordingId: "rec-del",
    };

    const lateConcurrentEdit: SyncOp = {
      kind: "SetRecordingTitle",
      opId: mustOpId(DEV_B, 1),
      hlc: mustHlc(DEV_B, 9000, 0),
      deps: [create.opId],
      recordingId: "rec-del",
      title: "Late rename after delete",
    };

    const s1 = applySyncOps(emptySyncLogState(), [
      create,
      deleteOp,
      lateConcurrentEdit,
    ]);
    const s2 = applySyncOps(emptySyncLogState(), [
      lateConcurrentEdit,
      deleteOp,
      create,
    ]);

    const m1 = materializeVaultState(s1);
    const m2 = materializeVaultState(s2);
    expect(m1).toEqual(m2);
    expect(m1.recordings["rec-del"]).toBeUndefined();
    expect(m1.tombstones["rec-del"]).toEqual({
      recordingId: "rec-del",
      deletedBy: deleteOp.opId,
      deletedAt: deleteOp.hlc,
    });
  });

  test("idempotent replay of applied and pending OpIds has zero effect and preserves immutability", () => {
    const op1: SyncOp = {
      kind: "CreateRecording",
      opId: mustOpId(DEV_A, 1),
      hlc: mustHlc(DEV_A, 1000, 0),
      deps: [],
      recordingId: "rec-idem",
      title: "Initial",
      source: "desktop_macos",
      policy: DEFAULT_RECORDING_POLICY,
      durationMs: 1000,
      createdAtMs: 1000,
    };
    const op2: SyncOp = {
      kind: "SetRecordingTitle",
      opId: mustOpId(DEV_A, 2),
      hlc: mustHlc(DEV_A, 1100, 0),
      deps: [op1.opId],
      recordingId: "rec-idem",
      title: "Updated",
    };

    const s0 = emptySyncLogState();
    const resPending = applySyncOp(s0, op2);
    expect(resPending.outcome).toBe("buffered");
    expect(listPendingOps(resPending.state)).toEqual([op2]);
    expect(listPendingOps(s0)).toEqual([]);

    const resPendingDup = applySyncOp(resPending.state, op2);
    expect(resPendingDup.outcome).toBe("duplicate");
    expect(resPendingDup.state).toBe(resPending.state);

    const resApplied = applySyncOp(resPending.state, op1);
    expect(resApplied.outcome).toBe("applied");
    expect(resApplied.appliedOpIds).toEqual([op1.opId, op2.opId]);
    expect(listPendingOps(resApplied.state)).toEqual([]);
    expect(listPendingOps(resPending.state)).toEqual([op2]);

    const snapshotBefore = JSON.stringify(
      materializeVaultState(resApplied.state),
    );
    const replay1 = applySyncOp(resApplied.state, op1);
    const replay2 = applySyncOp(resApplied.state, op2);
    expect(replay1.outcome).toBe("duplicate");
    expect(replay2.outcome).toBe("duplicate");
    expect(replay1.state).toBe(resApplied.state);
    expect(JSON.stringify(materializeVaultState(replay1.state))).toBe(
      snapshotBefore,
    );
  });

  test("causal buffering holds 100% of out-of-order ops and drains transitively in deterministic order", () => {
    const op1: SyncOp = {
      kind: "CreateRecording",
      opId: mustOpId(DEV_A, 1),
      hlc: mustHlc(DEV_A, 1000, 0),
      deps: [],
      recordingId: "rec-chain",
      title: "Step 1",
      source: "desktop_macos",
      policy: DEFAULT_RECORDING_POLICY,
      durationMs: 10_000,
      createdAtMs: 1000,
    };
    const op2: SyncOp = {
      kind: "SetRecordingTitle",
      opId: mustOpId(DEV_A, 2),
      hlc: mustHlc(DEV_A, 1010, 0),
      deps: [op1.opId],
      recordingId: "rec-chain",
      title: "Step 2",
    };
    const op3: SyncOp = {
      kind: "AddTag",
      opId: mustOpId(DEV_B, 1),
      hlc: mustHlc(DEV_B, 1020, 0),
      deps: [op2.opId],
      recordingId: "rec-chain",
      tag: "beta",
    };
    const op4: SyncOp = {
      kind: "AttachTrack",
      opId: mustOpId(DEV_C, 1),
      hlc: mustHlc(DEV_C, 1030, 0),
      deps: [op2.opId],
      recordingId: "rec-chain",
      trackRole: "local_mic",
      blobId: BLOB_1,
      waveformPeaks: undefined,
    };
    const op5: SyncOp = {
      kind: "AddTag",
      opId: mustOpId(DEV_C, 2),
      hlc: mustHlc(DEV_C, 1040, 0),
      deps: [op3.opId, op4.opId],
      recordingId: "rec-chain",
      tag: "gamma",
    };

    let state = emptySyncLogState();
    for (const outOfOrder of [op5, op4, op3, op2]) {
      const r = applySyncOp(state, outOfOrder);
      expect(r.outcome).toBe("buffered");
      state = r.state;
      expect(listAppliedOps(state)).toEqual([]);
    }
    expect(listPendingOps(state).length).toBe(4);
    expect(materializeVaultState(state).recordings).toEqual({});

    const release = applySyncOp(state, op1);
    expect(release.outcome).toBe("applied");
    expect(release.appliedOpIds).toEqual([
      op1.opId,
      op2.opId,
      op3.opId,
      op4.opId,
      op5.opId,
    ]);
    expect(listPendingOps(release.state)).toEqual([]);
    expect(getCausalHeads(release.state)).toEqual([op5.opId]);
    expect(
      materializeVaultState(release.state).recordings["rec-chain"]?.tags,
    ).toEqual(["beta", "gamma"]);
  });

  test("60 randomized shuffled, duplicated, and chunked permutations converge bit-for-bit including exact HLC ties", () => {
    const create1: SyncOp = {
      kind: "CreateRecording",
      opId: mustOpId(DEV_A, 1),
      hlc: mustHlc(DEV_A, 1000, 0),
      deps: [],
      recordingId: "rec-alpha",
      title: "Alpha initial",
      source: "desktop_macos",
      policy: DEFAULT_RECORDING_POLICY,
      durationMs: 120_000,
      createdAtMs: 1000,
    };
    const create2: SyncOp = {
      kind: "CreateRecording",
      opId: mustOpId(DEV_B, 1),
      hlc: mustHlc(DEV_B, 1000, 0),
      deps: [],
      recordingId: "rec-beta",
      title: "Beta initial",
      source: "plaud_note",
      policy: DEFAULT_RECORDING_POLICY,
      durationMs: 45_000,
      createdAtMs: 1000,
    };
    const titleTieA: SyncOp = {
      kind: "SetRecordingTitle",
      opId: mustOpId(DEV_A, 2),
      hlc: mustHlc(DEV_A, 2000, 1),
      deps: [create1.opId],
      recordingId: "rec-alpha",
      title: "Alpha from A",
    };
    const titleTieB: SyncOp = {
      kind: "SetRecordingTitle",
      opId: mustOpId(DEV_B, 2),
      hlc: mustHlc(DEV_B, 2000, 1),
      deps: [create1.opId],
      recordingId: "rec-alpha",
      title: "Alpha from B",
    };
    const exactTiePolicy1: SyncOp = {
      kind: "SetRecordingPolicy",
      opId: mustOpId(DEV_C, 1),
      hlc: mustHlc(DEV_C, 2500, 0),
      deps: [create1.opId],
      recordingId: "rec-alpha",
      policy: {
        inference: { audio: "LocalOnly", text: "CloudAllowed" },
        visibility: "HubMcpOnly",
      },
    };
    const exactTiePolicy2: SyncOp = {
      kind: "SetRecordingPolicy",
      opId: mustOpId(DEV_C, 2),
      hlc: mustHlc(DEV_C, 2500, 0),
      deps: [create1.opId],
      recordingId: "rec-alpha",
      policy: {
        inference: { audio: "LocalOnly", text: "LocalOnly" },
        visibility: "CloudMirrorEncrypted",
      },
    };
    const addTagA1: SyncOp = {
      kind: "AddTag",
      opId: mustOpId(DEV_A, 3),
      hlc: mustHlc(DEV_A, 2100, 0),
      deps: [create1.opId],
      recordingId: "rec-alpha",
      tag: "q1",
    };
    const addTagB1: SyncOp = {
      kind: "AddTag",
      opId: mustOpId(DEV_B, 3),
      hlc: mustHlc(DEV_B, 2100, 0),
      deps: [create1.opId],
      recordingId: "rec-alpha",
      tag: "q1",
    };
    const removeTagA1: SyncOp = {
      kind: "RemoveTag",
      opId: mustOpId(DEV_A, 4),
      hlc: mustHlc(DEV_A, 2200, 0),
      deps: [addTagA1.opId],
      recordingId: "rec-alpha",
      tag: "q1",
      observedAddOpIds: [addTagA1.opId],
    };
    const addTagC: SyncOp = {
      kind: "AddTag",
      opId: mustOpId(DEV_C, 3),
      hlc: mustHlc(DEV_C, 2300, 0),
      deps: [titleTieA.opId, titleTieB.opId],
      recordingId: "rec-alpha",
      tag: "planning",
    };
    const trackMicA: SyncOp = {
      kind: "AttachTrack",
      opId: mustOpId(DEV_A, 5),
      hlc: mustHlc(DEV_A, 2400, 0),
      deps: [create1.opId],
      recordingId: "rec-alpha",
      trackRole: "local_mic",
      blobId: BLOB_1,
      waveformPeaks: { version: 1, bucketCount: 2, peaks: [20, 200] },
    };
    const trackMicB: SyncOp = {
      kind: "AttachTrack",
      opId: mustOpId(DEV_B, 4),
      hlc: mustHlc(DEV_B, 2400, 0),
      deps: [create1.opId],
      recordingId: "rec-alpha",
      trackRole: "local_mic",
      blobId: BLOB_2,
      waveformPeaks: { version: 1, bucketCount: 2, peaks: [30, 220] },
    };
    const trackSysC: SyncOp = {
      kind: "AttachTrack",
      opId: mustOpId(DEV_C, 4),
      hlc: mustHlc(DEV_C, 2450, 0),
      deps: [create1.opId],
      recordingId: "rec-alpha",
      trackRole: "system_audio",
      blobId: BLOB_3,
      waveformPeaks: undefined,
    };
    const betaRename: SyncOp = {
      kind: "SetRecordingTitle",
      opId: mustOpId(DEV_B, 5),
      hlc: mustHlc(DEV_B, 3000, 0),
      deps: [create2.opId],
      recordingId: "rec-beta",
      title: "Beta renamed",
    };
    const betaDelete: SyncOp = {
      kind: "DeleteRecording",
      opId: mustOpId(DEV_A, 6),
      hlc: mustHlc(DEV_A, 2800, 0),
      deps: [create2.opId],
      recordingId: "rec-beta",
    };

    const canonicalOps: readonly SyncOp[] = [
      create1,
      create2,
      titleTieA,
      titleTieB,
      exactTiePolicy1,
      exactTiePolicy2,
      addTagA1,
      addTagB1,
      removeTagA1,
      addTagC,
      trackMicA,
      trackMicB,
      trackSysC,
      betaRename,
      betaDelete,
    ];

    const referenceState = applySyncOps(emptySyncLogState(), canonicalOps);
    const referenceJson = JSON.stringify(materializeVaultState(referenceState));
    const referenceAppliedIds = listAppliedOps(referenceState).map(
      (op) => op.opId,
    );

    const alpha = materializeVaultState(referenceState).recordings["rec-alpha"];
    expect(alpha?.title).toBe("Alpha from B");
    expect(alpha?.policy).toEqual(exactTiePolicy2.policy);
    expect(alpha?.tags).toEqual(["planning", "q1"]);
    expect(alpha?.tracks.map((t) => [t.trackRole, t.blobId])).toEqual([
      ["local_mic", BLOB_2],
      ["system_audio", BLOB_3],
    ]);
    expect(
      materializeVaultState(referenceState).recordings["rec-beta"],
    ).toBeUndefined();
    expect(
      materializeVaultState(referenceState).tombstones["rec-beta"]?.deletedBy,
    ).toBe(betaDelete.opId);

    const rand = createMulberry32(0x20270102);
    for (let trial = 0; trial < 60; trial++) {
      const withDuplicates: SyncOp[] = [...canonicalOps];
      for (const op of canonicalOps) {
        if (rand() < 0.45) {
          withDuplicates.push(op);
        }
      }
      const permuted = shuffle(withDuplicates, rand);

      let chunked = SyncLogSemilattice.empty();
      let cursor = 0;
      while (cursor < permuted.length) {
        const chunkSize = 1 + Math.floor(rand() * 5);
        const slice = permuted.slice(cursor, cursor + chunkSize);
        const partial = applySyncOps(SyncLogSemilattice.empty(), slice);
        chunked = SyncLogSemilattice.combine(chunked, partial);
        cursor += chunkSize;
      }

      expect(listPendingOps(chunked)).toEqual([]);
      expect(listAppliedOps(chunked).map((op) => op.opId)).toEqual(
        referenceAppliedIds,
      );
      expect(JSON.stringify(materializeVaultState(chunked))).toBe(
        referenceJson,
      );
    }

    const partA = applySyncOps(emptySyncLogState(), canonicalOps.slice(0, 5));
    const partB = applySyncOps(emptySyncLogState(), canonicalOps.slice(5, 10));
    const partC = applySyncOps(emptySyncLogState(), canonicalOps.slice(10));

    const assocLeft = mergeSyncLogStates(
      mergeSyncLogStates(partA, partB),
      partC,
    );
    const assocRight = mergeSyncLogStates(
      partA,
      mergeSyncLogStates(partB, partC),
    );
    const commAB = mergeSyncLogStates(partA, partB);
    const commBA = mergeSyncLogStates(partB, partA);
    const idemA = mergeSyncLogStates(partA, partA);

    expect(JSON.stringify(materializeVaultState(assocLeft))).toBe(
      JSON.stringify(materializeVaultState(assocRight)),
    );
    expect(JSON.stringify(materializeVaultState(commAB))).toBe(
      JSON.stringify(materializeVaultState(commBA)),
    );
    expect(JSON.stringify(materializeVaultState(idemA))).toBe(
      JSON.stringify(materializeVaultState(partA)),
    );
    expect(listPendingOps(commAB).map((op) => op.opId)).toEqual(
      listPendingOps(commBA).map((op) => op.opId),
    );
  });

  test("conflicting same-OpId payloads stay commutative, associative, and idempotent across applied and pending states", () => {
    const root: SyncOp = {
      kind: "CreateRecording",
      opId: mustOpId(DEV_A, 1),
      hlc: mustHlc(DEV_A, 1000, 0),
      deps: [],
      recordingId: "rec-conflict",
      title: "Base",
      source: "desktop_macos",
      policy: DEFAULT_RECORDING_POLICY,
      durationMs: 1000,
      createdAtMs: 1000,
    };
    const conflictA: SyncOp = {
      kind: "SetRecordingTitle",
      opId: mustOpId(DEV_A, 2),
      hlc: mustHlc(DEV_A, 2000, 0),
      deps: [root.opId],
      recordingId: "rec-conflict",
      title: "Variant A",
    };
    const conflictB: SyncOp = {
      kind: "SetRecordingTitle",
      opId: mustOpId(DEV_A, 2),
      hlc: mustHlc(DEV_A, 2000, 0),
      deps: [root.opId],
      recordingId: "rec-conflict",
      title: "Variant B",
    };
    const dependent: SyncOp = {
      kind: "AddTag",
      opId: mustOpId(DEV_B, 1),
      hlc: mustHlc(DEV_B, 2100, 0),
      deps: [conflictA.opId],
      recordingId: "rec-conflict",
      tag: "downstream",
    };

    const missingDep = mustOpId(DEV_C, 99);
    const pendingConflict1: SyncOp = {
      kind: "SetRecordingTitle",
      opId: mustOpId(DEV_B, 2),
      hlc: mustHlc(DEV_B, 3000, 0),
      deps: [missingDep],
      recordingId: "rec-conflict",
      title: "Pending 1",
    };
    const pendingConflict2: SyncOp = {
      kind: "SetRecordingTitle",
      opId: mustOpId(DEV_B, 2),
      hlc: mustHlc(DEV_B, 3000, 0),
      deps: [],
      recordingId: "rec-conflict",
      title: "Pending 2",
    };

    const step1 = applySyncOp(emptySyncLogState(), root);
    const step2 = applySyncOp(step1.state, conflictA);
    const step3 = applySyncOp(step2.state, conflictB);
    expect(step3.outcome).toBe("conflict");
    expect(listSyncOpConflicts(step3.state).length).toBe(1);

    const replayB = applySyncOp(step3.state, conflictB);
    expect(replayB.outcome).toBe("duplicate");
    expect(replayB.state).toBe(step3.state);

    const allOps = [
      root,
      conflictA,
      conflictB,
      dependent,
      pendingConflict1,
      pendingConflict2,
    ];
    const orders: readonly (readonly SyncOp[])[] = [
      [
        root,
        conflictA,
        dependent,
        conflictB,
        pendingConflict1,
        pendingConflict2,
      ],
      [
        pendingConflict2,
        conflictB,
        dependent,
        conflictA,
        pendingConflict1,
        root,
      ],
      [
        conflictA,
        pendingConflict1,
        root,
        conflictB,
        pendingConflict2,
        dependent,
      ],
    ];

    const snapshot = (s: ReturnType<typeof emptySyncLogState>) =>
      JSON.stringify({
        materialized: materializeVaultState(s),
        applied: listAppliedOps(s).map((o) => serializeSyncOp(o)),
        pending: listPendingOps(s).map((o) => serializeSyncOp(o)),
        conflicts: listSyncOpConflicts(s).map((c) => ({
          opId: c.opId,
          variants: c.variants.map((v) => serializeSyncOp(v)),
        })),
      });

    const baseline = snapshot(applySyncOps(emptySyncLogState(), allOps));
    for (const order of orders) {
      expect(snapshot(applySyncOps(emptySyncLogState(), order))).toBe(baseline);
    }

    const sA = applySyncOps(emptySyncLogState(), [
      root,
      conflictA,
      pendingConflict1,
    ]);
    const sB = applySyncOps(emptySyncLogState(), [conflictB, dependent]);
    const sC = applySyncOps(emptySyncLogState(), [pendingConflict2]);

    expect(snapshot(mergeSyncLogStates(mergeSyncLogStates(sA, sB), sC))).toBe(
      snapshot(mergeSyncLogStates(sA, mergeSyncLogStates(sB, sC))),
    );
    expect(snapshot(mergeSyncLogStates(sA, sB))).toBe(
      snapshot(mergeSyncLogStates(sB, sA)),
    );
    expect(snapshot(mergeSyncLogStates(sA, sA))).toBe(snapshot(sA));
  });

  test("materialization preserves prototype-named recording IDs like __proto__ and constructor", () => {
    const createProto: SyncOp = {
      kind: "CreateRecording",
      opId: mustOpId(DEV_A, 1),
      hlc: mustHlc(DEV_A, 1000, 0),
      deps: [],
      recordingId: "__proto__",
      title: "Proto meeting",
      source: "desktop_macos",
      policy: DEFAULT_RECORDING_POLICY,
      durationMs: 1000,
      createdAtMs: 1000,
    };
    const createCtor: SyncOp = {
      kind: "CreateRecording",
      opId: mustOpId(DEV_A, 2),
      hlc: mustHlc(DEV_A, 1100, 0),
      deps: [],
      recordingId: "constructor",
      title: "Ctor meeting",
      source: "desktop_macos",
      policy: DEFAULT_RECORDING_POLICY,
      durationMs: 1000,
      createdAtMs: 1100,
    };
    const deleteCtor: SyncOp = {
      kind: "DeleteRecording",
      opId: mustOpId(DEV_A, 3),
      hlc: mustHlc(DEV_A, 1200, 0),
      deps: [createCtor.opId],
      recordingId: "constructor",
    };

    const state = applySyncOps(emptySyncLogState(), [
      createProto,
      createCtor,
      deleteCtor,
    ]);
    const mat = materializeVaultState(state);
    expect(Object.hasOwn(mat.recordings, "__proto__")).toBe(true);
    expect(mat.recordings["__proto__"]?.title).toBe("Proto meeting");
    expect(Object.hasOwn(mat.tombstones, "constructor")).toBe(true);
    expect(mat.tombstones["constructor"]?.deletedBy).toBe(deleteCtor.opId);
  });

  test("detectPendingCycles distinguishes cyclic pending dependencies from missing causal predecessors", () => {
    const idA = mustOpId(DEV_A, 1);
    const idB = mustOpId(DEV_B, 1);
    const missing = mustOpId(DEV_C, 1);

    const cyclicA: SyncOp = {
      kind: "SetRecordingTitle",
      opId: idA,
      hlc: mustHlc(DEV_A, 1000, 0),
      deps: [idB],
      recordingId: "rec-cyc",
      title: "A",
    };
    const cyclicB: SyncOp = {
      kind: "SetRecordingTitle",
      opId: idB,
      hlc: mustHlc(DEV_B, 1000, 0),
      deps: [idA],
      recordingId: "rec-cyc",
      title: "B",
    };
    const waitingOnMissing: SyncOp = {
      kind: "SetRecordingTitle",
      opId: mustOpId(DEV_C, 2),
      hlc: mustHlc(DEV_C, 1100, 0),
      deps: [missing],
      recordingId: "rec-cyc",
      title: "Waiting",
    };

    const missingOnly = applySyncOps(emptySyncLogState(), [waitingOnMissing]);
    expect(detectPendingCycles(missingOnly)).toEqual([]);

    const withCycle = applySyncOps(emptySyncLogState(), [
      cyclicA,
      cyclicB,
      waitingOnMissing,
    ]);
    expect(detectPendingCycles(withCycle)).toEqual([[idA, idB]]);
  });

  test("detectPendingCycles handles a 70,000-node pending chain iteratively without stack overflow", () => {
    const chainLength = 70_000;
    const missingRoot = mustOpId(DEV_C, 1);
    const ops: SyncOp[] = [];
    for (let seq = 1; seq <= chainLength; seq++) {
      const opId = mustOpId(DEV_A, seq);
      const dep = seq === 1 ? missingRoot : mustOpId(DEV_A, seq - 1);
      ops.push({
        kind: "SetRecordingTitle",
        opId,
        hlc: mustHlc(DEV_A, 1000 + seq, 0),
        deps: [dep],
        recordingId: "rec-deep",
        title: `Title ${seq}`,
      });
    }
    const state = applySyncOps(emptySyncLogState(), ops);
    expect(listPendingOps(state).length).toBe(chainLength);
    expect(detectPendingCycles(state)).toEqual([]);
  });

  test("parseSyncOp canonicalizes dep sets, rejects mismatched HLC deviceId, and never throws on BigInt", () => {
    const dep1 = mustOpId(DEV_A, 1);
    const dep2 = mustOpId(DEV_B, 1);
    const opA: SyncOp = {
      kind: "RemoveTag",
      opId: mustOpId(DEV_A, 2),
      hlc: mustHlc(DEV_A, 2000, 0),
      deps: [dep2, dep1, dep2],
      recordingId: "rec-canon",
      tag: "focus",
      observedAddOpIds: [dep2, dep1, dep1],
    };
    const opB: SyncOp = {
      kind: "RemoveTag",
      opId: mustOpId(DEV_A, 2),
      hlc: mustHlc(DEV_A, 2000, 0),
      deps: [dep1, dep2],
      recordingId: "rec-canon",
      tag: "focus",
      observedAddOpIds: [dep1, dep2],
    };
    expect(serializeSyncOp(opA)).toBe(serializeSyncOp(opB));
    const parsedA = parseSyncOp(opA);
    expect(parsedA.ok).toBe(true);
    if (!parsedA.ok) return;
    expect(parsedA.value.deps).toEqual([dep1, dep2]);
    if (parsedA.value.kind !== "RemoveTag") return;
    expect(parsedA.value.observedAddOpIds).toEqual([dep1, dep2]);

    const mismatchedHlc = parseSyncOp({
      kind: "DeleteRecording",
      opId: mustOpId(DEV_A, 3),
      hlc: mustHlc(DEV_B, 2100, 0),
      deps: [],
      recordingId: "rec-canon",
    });
    expect(mismatchedHlc.ok).toBe(false);

    const bigIntWaveform = parseSyncOp({
      kind: "AttachTrack",
      opId: mustOpId(DEV_A, 4),
      hlc: mustHlc(DEV_A, 2200, 0),
      deps: [],
      recordingId: "rec-canon",
      trackRole: "local_mic",
      blobId: BLOB_1,
      waveformPeaks: 1n,
    });
    expect(bigIntWaveform.ok).toBe(false);
  });
});
