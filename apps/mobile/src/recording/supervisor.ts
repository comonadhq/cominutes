import { inspectOpus } from "./opus";
import { chunkName, metadataFile, publish, recover, seal } from "./staging";
import {
  MAX_FLUSH_INTERVAL_MS,
  stepMobileCaptureState as step,
} from "./state-machine";
import type {
  BackgroundEncoder,
  CaptureResult,
  MobileAudioChunk,
  MobileCaptureError,
  MobileCaptureState,
  MobileCaptureStorageAdapter,
  MobileCaptureVault,
  MobileRecoveredRecording,
} from "./types";

type Dependencies = {
  storage: MobileCaptureStorageAdapter;
  vault: MobileCaptureVault;
  encoder: BackgroundEncoder;
};

type Session = {
  release: () => void;
  handle: Awaited<ReturnType<BackgroundEncoder["start"]>>;
  pending: Promise<CaptureResult<void>>;
  encoderPhase: "recording" | "stopping" | "stopped";
  serials: Set<number>;
};

function snapshot(chunk: MobileAudioChunk): MobileAudioChunk {
  return { ...chunk, bytes: Uint8Array.prototype.slice.call(chunk.bytes) };
}

export function createMobileCaptureSupervisor(deps: Dependencies) {
  const { storage, encoder, vault } = deps;
  let current: MobileCaptureState = { kind: "Idle" };
  let active: Session | undefined;
  const listeners = new Set<() => void>();

  function setState(next: MobileCaptureState) {
    current = next;
    for (const notify of listeners) notify();
  }

  function finish(release: () => void, next: MobileCaptureState) {
    active = undefined;
    release();
    setState(next);
  }

  function fail(
    release: () => void,
    error: MobileCaptureError,
  ): CaptureResult<never> {
    finish(release, { kind: "Failed", error });
    return { ok: false, error };
  }

  async function flush(chunk: MobileAudioChunk): Promise<CaptureResult<void>> {
    const owner = active;
    if (!owner || current.kind !== "Recording")
      return { ok: false, error: "invalid-transition" };
    const { sequence, durationMs, bytes } = chunk;
    const next = step(current, { kind: "Flush", sequence, durationMs });
    if (!next.ok) return next;
    const info = inspectOpus(bytes);
    if (typeof info === "string") return { ok: false, error: "corrupt-chunk" };
    if (!info || info.durationMs !== durationMs)
      return { ok: false, error: "corrupt-chunk" };
    if (owner.serials.has(info.serial))
      return { ok: false, error: "invalid-sequence" };
    const path = current.meta.sessionId + "/" + chunkName(sequence);
    try {
      const result = await publish(storage, path, bytes);
      if (!result.ok) return result;
      owner.serials.add(info.serial);
      setState(next.value);
      return result;
    } catch {
      return { ok: false, error: "storage" };
    }
  }

  function enqueue(owner: Session, chunk: MobileAudioChunk) {
    owner.pending = owner.pending.then((previous) =>
      previous.ok ? flush(chunk) : previous,
    );
    return owner.pending;
  }

  async function start(
    sessionId: string,
    flushIntervalMs = MAX_FLUSH_INTERVAL_MS,
  ): Promise<CaptureResult<void>> {
    const starting = step(current, {
      kind: "Start",
      sessionId,
      flushIntervalMs,
    });
    if (!starting.ok) return starting;
    if (starting.value.kind !== "Starting")
      return { ok: false, error: "invalid-transition" };
    setState(starting.value);
    let release: Session["release"] | undefined;
    try {
      release = await storage.tryClaim(sessionId);
    } catch {
      setState({ kind: "Failed", error: "storage" });
      return { ok: false, error: "storage" };
    }
    if (!release) {
      setState({ kind: "Failed", error: "occupied" });
      return { ok: false, error: "occupied" };
    }
    const { meta } = starting.value;
    const path = sessionId + "/" + metadataFile;
    let createdSessionDir = false;
    let published = false;
    try {
      if (await vault.find(sessionId)) return fail(release, "occupied");
      createdSessionDir = await storage.createDirectoryExclusive(sessionId);
      if (!createdSessionDir) return fail(release, "occupied");
      try {
        const bytes = new TextEncoder().encode(JSON.stringify(meta));
        published = (await publish(storage, path, bytes)).ok;
      } finally {
        if (createdSessionDir && !published) {
          await storage.removeEmptySession(sessionId);
        }
      }
      if (!published) return fail(release, "storage");
    } catch {
      return fail(release, "storage");
    }

    const ready = step(current, { kind: "Ready" });
    if (!ready.ok) return fail(release, ready.error);
    const buffered: MobileAudioChunk[] = [];
    let session: Session | undefined;
    try {
      const handle = await encoder.start({ ...meta }, async (chunk) => {
        if (current === starting.value) {
          buffered.push(snapshot(chunk));
          return { ok: true, value: undefined };
        }
        const owner = session;
        if (!owner || owner !== active || owner.encoderPhase === "stopped")
          return { ok: false, error: "invalid-transition" };
        const result = await enqueue(owner, snapshot(chunk));
        if (
          !result.ok &&
          owner.encoderPhase === "recording" &&
          owner === active
        )
          void stopAndSeal();
        return result;
      });
      session = {
        release,
        handle,
        pending: Promise.resolve({ ok: true, value: undefined }),
        encoderPhase: "recording",
        serials: new Set(),
      };
      active = session;
      for (const chunk of buffered.sort((a, b) => a.sequence - b.sequence))
        enqueue(session, chunk);
      const drained = session.pending;
      setState(ready.value);
      const result = await drained;
      if (
        !result.ok &&
        session.encoderPhase === "recording" &&
        session === active
      )
        await stopAndSeal();
      return result;
    } catch {
      return fail(release, "encoder");
    } finally {
      buffered.length = 0;
    }
  }

  async function stopAndSeal(): Promise<
    CaptureResult<MobileRecoveredRecording>
  > {
    const session = active;
    if (
      !session ||
      session.encoderPhase !== "recording" ||
      current.kind !== "Recording"
    )
      return { ok: false, error: "invalid-transition" };
    session.encoderPhase = "stopping";
    const { release } = session;
    const complete = (finalChunk?: MobileAudioChunk) => {
      if (session.encoderPhase !== "stopping") return;
      session.encoderPhase = "stopped";
      if (finalChunk) enqueue(session, snapshot(finalChunk));
    };
    let encoderFailed = false;
    try {
      await session.handle.stop(complete);
    } catch {
      encoderFailed = true;
    }
    session.encoderPhase = "stopped";
    const pending = await session.pending;
    if (encoderFailed) return fail(release, "encoder");
    if (!pending.ok) return fail(release, pending.error);
    try {
      const files = await storage.listFiles(current.meta.sessionId);
      const result = await seal(deps, current.meta, files, {
        kind: "stop",
        expectedCount: current.sequence,
      });
      if (!result.ok) return fail(release, result.error);
      const next = step(current, { kind: "Seal", recording: result.value });
      if (!next.ok) return fail(release, next.error);
      finish(release, next.value);
      return result;
    } catch {
      return fail(release, "storage");
    }
  }

  return {
    start,
    stopAndSeal,
    state: () => current,
    subscribe(notify: () => void) {
      listeners.add(notify);
      return () => {
        listeners.delete(notify);
      };
    },
    recoverInterruptedSessions: () => recover(deps),
  };
}

export type MobileCaptureSupervisor = ReturnType<
  typeof createMobileCaptureSupervisor
>;
