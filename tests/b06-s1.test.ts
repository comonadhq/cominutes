import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  canCloudWorkerReceive,
  canMirrorReceive,
  DEFAULT_INFERENCE_POLICY,
} from "../packages/core/src/policy";
import { DesignTokens } from "../packages/ui/src/tokens";
import { mobileTheme } from "../apps/mobile/src/theme";
import { waveformBars } from "../apps/mobile/src/screens/view-models";
import { MobileHubPairingStateMachine as step } from "../apps/mobile/src/pairing";
import { inspectOpus } from "../apps/mobile/src/recording/opus";
import { createMobileCaptureSupervisor } from "../apps/mobile/src/recording/supervisor";
import { fixtureAt } from "../apps/mobile/tests/capture-fixture";
import { opusHead, silence, stream } from "../apps/mobile/tests/synthetic-opus";

test("[control:b06-s1-mobile-capture] the mobile theme uses the correct DesignTokens palette and local defaults", () => {
  const light = mobileTheme("light");
  const dark = mobileTheme("dark");
  expect(light.palette).toBe(DesignTokens.palettes.light);
  expect(dark.palette).toBe(DesignTokens.palettes.dark);
  expect(light.body.color).toBe("#09090B");
  expect(dark.body.color).toBe("#FAFAFA");
  for (const theme of [light, dark]) {
    expect(theme.visibility().value).toBe("LocalOnly");
    expect(theme.inference().value).toBe("LocalOnly");
    expect(theme.timer.fontVariant).toEqual(["tabular-nums"]);
  }
});

test("[control:b06-waveform] identity and composition preserve the last 32 bounded levels", () => {
  const identity = (xs: readonly number[]) => xs;
  const compose =
    (g: typeof identity, f: typeof identity) => (xs: readonly number[]) =>
      g(f(xs));
  const levels = [-1, 0, 0.25, 0.25, 2, NaN, Infinity];
  const bars = waveformBars;
  const expected = [0, 0, 0.25, 0.25, 1, 0, 0];
  expect(compose(identity, bars)(levels)).toEqual(expected);
  expect(compose(bars, identity)(levels)).toEqual(expected);
  expect(compose(compose(bars, bars), bars)(levels)).toEqual(expected);
  expect(compose(bars, compose(bars, bars))(levels)).toEqual(expected);
  expect(bars([1, ...Array.from({ length: 32 }, () => 0)])).toEqual(
    Array.from({ length: 32 }, () => 0),
  );
});

test("[control:b06-opus] RFC 7845 headers and granules and RFC 6716 frame lengths constrain valid streams", () => {
  const packet = [0xf8, 0xff, 0xfe];
  expect(inspectOpus(stream([packet]))).toEqual({ serial: 1, durationMs: 20 });
  expect(inspectOpus(stream([packet], opusHead(0, 3)))).toBe("invalid-head");
  expect(inspectOpus(stream([packet], opusHead(), undefined, 961))).toBe(
    "invalid-packet",
  );
  expect(inspectOpus(stream([[0xf2, 4, 0xff, 0xfe]]))).toBe("invalid-packet");
  expect(inspectOpus(stream([[0xfb, 7, 1, 2, 3, 4, 5, 6, 7]]))).toBe(
    "invalid-packet",
  );
});

test("[control:b06-pairing] QR pairing requires confirmation before expiry and discards the code", () => {
  const hubUrl = "https://hub.example.test";
  const hubPublicKeyHex = "ab".repeat(32);
  const invitation = {
    hubUrl,
    hubPublicKeyHex,
    pairingCode: "123456",
    expiresAtMs: 10,
  };
  const scanning = step({ kind: "Unpaired" }, { kind: "Scan" });
  expect(step(scanning, { kind: "Confirmed", nowMs: 1 }).kind).toBe(
    "PairingError",
  );
  const read = step(scanning, {
    kind: "Read",
    raw: JSON.stringify(invitation),
    nowMs: 2,
  });
  expect(read).toEqual({ kind: "Confirming", invitation });
  expect(step(read, { kind: "Cancel" })).toEqual({ kind: "Unpaired" });
  expect(step(read, { kind: "Confirmed", nowMs: 10 })).toEqual({
    kind: "PairingError",
    reason: "Invitation expired",
  });
  expect(step(read, { kind: "Confirmed", nowMs: 9 })).toEqual({
    kind: "Paired",
    hubUrl,
    hubPublicKeyHex,
  });
});

test("[control:b06-recovery] I4.3 recovers each sealed chunk once and drops the unfinished tail", async () => {
  const root = await mkdtemp(join(tmpdir(), "b06-capture-"));
  const deps = fixtureAt(root);
  try {
    const capture = createMobileCaptureSupervisor(deps);
    expect(await capture.start("session", 2001)).toEqual({
      ok: false,
      error: "invalid-interval",
    });
    expect((await capture.start("session", 2000)).ok).toBe(true);
    const first = silence(1);
    const second = silence(2, 50);
    expect((await deps.flush(first)).ok).toBe(true);
    expect((await deps.flush(second)).ok).toBe(true);
    await deps.storage.writeExclusive(
      "session/tail.ogg.tmp",
      silence(3).bytes.subarray(0, 40),
    );
    deps.terminate();
    const fresh = createMobileCaptureSupervisor(deps);
    const report = await fresh.recoverInterruptedSessions();
    expect(report.failures).toEqual([]);
    expect(report.recordings).toHaveLength(1);
    const recording = report.recordings[0];
    if (!recording) throw Error("Missing recovered recording");
    expect(recording).toMatchObject({
      sessionId: "session",
      chunkCount: 2,
      durationMs: 3000,
      recovered: true,
      discardedTempFiles: 1,
      visibility: "LocalOnly",
      inferencePolicy: "LocalOnly",
    });
    expect(
      canCloudWorkerReceive(
        { ...DEFAULT_INFERENCE_POLICY, audio: recording.inferencePolicy },
        "audio",
      ),
    ).toBe(false);
    expect(canMirrorReceive(recording.visibility)).toBe(false);
    expect(await deps.blobs.getVerifiedBlob(recording.blobId)).toEqual({
      ok: true,
      value: Buffer.concat([first.bytes, second.bytes]),
    });
    expect(await fresh.recoverInterruptedSessions()).toEqual({
      recordings: [],
      failures: [],
    });
    expect(deps.records.size).toBe(1);
  } finally {
    deps.terminate();
    await rm(root, { recursive: true, force: true });
  }
});
