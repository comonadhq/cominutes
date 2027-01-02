import { once } from "node:events";
import { afterEach, expect, test } from "bun:test";
import { stepMobileCaptureState as step } from "../src/recording/state-machine";
import type {
  CaptureResult,
  MobileAudioChunk,
  MobileCaptureState,
} from "../src/recording/types";
import { existsSync } from "node:fs";
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  rm,
  rename,
  symlink,
  readFile,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { fixtureAt } from "./capture-fixture";
import { silence, stream, opusHead, opusTags } from "./synthetic-opus";
import { createMobileCaptureSupervisor } from "../src/recording/supervisor";

const fixtures: ReturnType<typeof fixtureAt>[] = [];
afterEach(async () => {
  for (const deps of fixtures.splice(0)) {
    deps.terminate();
    await rm(deps.root, { recursive: true, force: true });
  }
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "mobile-test-"));
  const deps = fixtureAt(root);
  fixtures.push(deps);
  return deps;
}

const idle: MobileCaptureState = { kind: "Idle" };
const start = {
  kind: "Start",
  sessionId: "capture",
  flushIntervalMs: 2000,
} satisfies Parameters<typeof step>[1];

test("I4.3 rejects invalid flush intervals before allocating a session", () => {
  for (const flushIntervalMs of [0, -1, 2000.01, NaN, Infinity, -Infinity]) {
    expect(step(idle, { ...start, flushIntervalMs })).toEqual({
      ok: false,
      error: "invalid-interval",
    });
  }
  for (const sessionId of [
    "",
    " ",
    "a b",
    "a/b",
    "a\\b",
    "../b",
    ".",
    "..",
    "a\0b",
    "a..b",
  ]) {
    expect(step(idle, { ...start, sessionId })).toEqual({
      ok: false,
      error: "invalid-session",
    });
  }
});

test("only contiguous chunks fit the local 48 kHz recording budget", () => {
  const starting = step(idle, start);
  if (!starting.ok) throw Error(starting.error);
  expect(starting.value).toMatchObject({
    kind: "Starting",
    meta: {
      visibility: "LocalOnly",
      inferencePolicy: "LocalOnly",
      sampleRate: 48000,
      codec: "ogg-opus",
    },
  });
  const live = step(starting.value, { kind: "Ready" });
  if (!live.ok) throw Error(live.error);
  const flush = {
    kind: "Flush",
    sequence: 1,
    durationMs: 2000,
  } satisfies Parameters<typeof step>[1];
  for (const sequence of [0, 1.5, 2, NaN, Infinity]) {
    expect(step(live.value, { ...flush, sequence }).ok).toBe(false);
  }
  for (const durationMs of [-1, NaN, Infinity, 2001]) {
    expect(step(live.value, { ...flush, durationMs }).ok).toBe(false);
  }
  expect(step(live.value, { ...flush, durationMs: 0 }).ok).toBe(true);
  const next = step(live.value, flush);
  if (!next.ok) throw Error(next.error);
  expect(step(next.value, flush).ok).toBe(false);
  expect(
    step(next.value, { ...flush, sequence: 2, durationMs: 0.25 }),
  ).toMatchObject({ ok: true, value: { sequence: 2, durationMs: 2000.25 } });
  expect(step(idle, flush).ok).toBe(false);
  expect(step(live.value, start).ok).toBe(false);
});

test.each([1, 2, 3, 4, 5, 6])(
  "I4.3 mobile-capture-recovery after %i background flushes",
  async (k) => {
    const deps = await fixture();
    const capture = createMobileCaptureSupervisor(deps);
    const interval = k % 2 ? 1000 : 2000;
    expect((await capture.start("session", interval)).ok).toBe(true);
    const chunks = Array.from({ length: k }, (_, index) =>
      silence(index + 1, interval / 20),
    );
    for (const chunk of chunks) expect((await deps.flush(chunk)).ok).toBe(true);
    deps.terminate();
    const next = silence(k + 1);
    await deps.storage.writeExclusive(
      "session/partial.ogg.tmp",
      next.bytes.subarray(0, 50),
    );
    for (const [i, bytes] of [
      new Uint8Array(),
      Buffer.from("bad"),
      next.bytes.subarray(0, -1),
    ].entries()) {
      await deps.storage.writeExclusive(
        `session/chunk-00000${k + i + 1}.ogg`,
        bytes,
      );
    }
    const fresh = createMobileCaptureSupervisor(deps);
    const report = await fresh.recoverInterruptedSessions();
    const expected = Buffer.concat(chunks.map((chunk) => chunk.bytes));
    expect(report.failures).toEqual([]);
    expect(report.recordings).toHaveLength(1);
    const recording = deps.records.get("session");
    if (!recording) throw Error("lost session");
    expect(recording).toMatchObject({
      recovered: true,
      chunkCount: k,
      durationMs: k * interval,
      discardedTempFiles: 1,
      discardedCorruptChunks: 3,
      blobId: createHash("sha256").update(expected).digest("hex"),
      byteLength: expected.length,
    });
    expect(await deps.blobs.getVerifiedBlob(recording.blobId)).toEqual({
      ok: true,
      value: expected,
    });
    expect(await deps.storage.listSessions()).toEqual([]);
    expect(await fresh.recoverInterruptedSessions()).toEqual({
      recordings: [],
      failures: [],
    });
    expect(deps.records.size).toBe(1);
    expect(await fresh.start("session")).toEqual({
      ok: false,
      error: "occupied",
    });
  },
);

test("stop drains queued and final chunks before publishing Sealed and releasing ownership", async () => {
  const deps = await fixture();
  const capture = createMobileCaptureSupervisor(deps);
  const other = createMobileCaptureSupervisor(deps);
  const begin = capture.start("live");
  expect((await other.start("live")).ok).toBe(false);
  expect((await other.recoverInterruptedSessions()).recordings).toEqual([]);
  expect((await begin).ok).toBe(true);
  const first = deps.flush(silence(1));
  expect((await capture.recoverInterruptedSessions()).recordings).toEqual([]);
  deps.buffer(silence(2, 1));
  const remove = deps.storage.removeSession;
  deps.storage.removeSession = async (id) => {
    expect(capture.state().kind).toBe("Recording");
    expect((await other.recoverInterruptedSessions()).recordings).toEqual([]);
    await remove(id);
  };
  const stopping = capture.stopAndSeal();
  expect((await capture.stopAndSeal()).ok).toBe(false);
  expect((await first).ok).toBe(true);
  expect(await stopping).toMatchObject({
    ok: true,
    value: { durationMs: 2020, chunkCount: 2, recovered: false },
  });
  expect(capture.state().kind).toBe("Sealed");
  expect(await deps.storage.listSessions()).toEqual([]);
  expect((await capture.start("next")).ok).toBe(true);
});

async function blockFirstChunk() {
  const deps = await fixture();
  const stopped = Promise.withResolvers<void>();
  let handoff: ((chunk?: MobileAudioChunk) => void) | undefined;
  const startEncoder = deps.encoder.start;
  deps.encoder.start = async (meta, emit) => {
    await startEncoder(meta, emit);
    return {
      stop(complete) {
        handoff = complete;
        return stopped.promise;
      },
    };
  };
  const capture = createMobileCaptureSupervisor(deps);
  expect((await capture.start("live")).ok).toBe(true);
  const blocked = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const promote = deps.storage.promoteExclusive;
  deps.storage.promoteExclusive = async (temp, path) => {
    blocked.resolve();
    await resume.promise;
    await promote(temp, path);
  };
  const first = deps.flush(silence(1));
  await blocked.promise;
  function beginStop() {
    const stopping = capture.stopAndSeal();
    if (!handoff) throw Error("missing completion callback");
    return { stopping, complete: handoff };
  }
  return { deps, capture, first, beginStop, stopped, release: resume.resolve };
}

test.each(["immediate", "first promise handler", "duplicate completion"])(
  "stop seals the original bytes and rejects late chunks (%s)",
  async (timing) => {
    const { deps, capture, first, beginStop, stopped, release } =
      await blockFirstChunk();
    const sequences: number[] = [];
    capture.subscribe(() => {
      const state = capture.state();
      if (state.kind === "Recording") sequences.push(state.sequence);
    });
    const third = silence(3);
    const reuseAndEmit = () => {
      third.bytes.fill(0);
      return deps.flush(silence(4));
    };
    const early =
      timing === "first promise handler"
        ? stopped.promise.then(reuseAndEmit)
        : undefined;
    const { stopping, complete } = beginStop();
    const second = silence(2);
    const writing = deps.flush(second);
    second.bytes.fill(0);
    complete(third);
    const late = early ?? reuseAndEmit();
    if (timing === "duplicate completion") complete(silence(4));
    stopped.resolve();
    const duplicate = capture.stopAndSeal();
    const restart = capture.start("next");
    for (const attempt of [late, duplicate, restart])
      expect(await attempt).toEqual({ ok: false, error: "invalid-transition" });
    release();
    const result = await stopping;
    expect(await first).toEqual({ ok: true, value: undefined });
    expect(await writing).toEqual({ ok: true, value: undefined });
    expect(sequences).toEqual([1, 2, 3]);
    const bytes = Buffer.concat([
      silence(1).bytes,
      silence(2).bytes,
      silence(3).bytes,
    ]);
    expect(result).toMatchObject({
      ok: true,
      value: {
        chunkCount: 3,
        recovered: false,
        blobId: createHash("sha256").update(bytes).digest("hex"),
      },
    });
    if (!result.ok) throw Error(result.error);
    expect(capture.state()).toEqual({
      kind: "Sealed",
      recording: result.value,
    });
    expect(await deps.blobs.getVerifiedBlob(result.value.blobId)).toEqual({
      ok: true,
      value: bytes,
    });
  },
);

test.each([
  ["encoder", "before", 2],
  ["encoder", "after", 3],
  ["storage", "after", 1],
] satisfies ["encoder" | "storage", "before" | "after", number][])(
  "stop keeps the lease through pending writes on %s failure %s completion",
  async (error, timing, chunkCount) => {
    const { deps, capture, first, beginStop, stopped, release } =
      await blockFirstChunk();
    const { stopping, complete } = beginStop();
    if (error === "storage") {
      deps.storage.promoteExclusive = async () => {
        throw Error("write failed");
      };
    }
    const second = deps.flush(silence(2));
    if (timing === "after") complete(silence(3));
    if (error === "encoder") stopped.reject(Error("stop failed"));
    else stopped.resolve();
    const other = createMobileCaptureSupervisor(deps);
    const during = await other.recoverInterruptedSessions();
    const state = capture.state().kind;
    expect(await deps.flush(silence(4))).toEqual({
      ok: false,
      error: "invalid-transition",
    });
    release();
    expect(await stopping).toEqual({ ok: false, error });
    expect(during).toEqual({ recordings: [], failures: [] });
    expect(state).toBe("Recording");
    expect(await first).toEqual({ ok: true, value: undefined });
    expect(await second).toEqual(
      error === "encoder"
        ? { ok: true, value: undefined }
        : { ok: false, error: "storage" },
    );
    expect(capture.state()).toEqual({ kind: "Failed", error });
    expect(deps.records.size).toBe(0);
    const recovered = await other.recoverInterruptedSessions();
    expect(recovered).toMatchObject({
      failures: [],
      recordings: [
        {
          sessionId: "live",
          recovered: true,
          chunkCount,
        },
      ],
    });
  },
);

test("occupied directories and competing publications never lose the first writer's bytes", async () => {
  const deps = await fixture();
  const capture = createMobileCaptureSupervisor(deps);
  await deps.storage.createDirectoryExclusive("used");
  expect(await capture.start("used")).toEqual({ ok: false, error: "occupied" });
  const promote = deps.storage.promoteExclusive;
  const rival = Buffer.from("existing");
  deps.storage.promoteExclusive = async (temp, final) => {
    await deps.storage.writeExclusive(final, rival);
    await promote(temp, final);
  };
  expect((await capture.start("race")).ok).toBe(false);
  expect(await deps.storage.read("race/mobile-session.json")).toEqual(rival);
  deps.storage.promoteExclusive = promote;
  expect((await capture.start("chunks")).ok).toBe(true);
  const existing = silence(6).bytes;
  await deps.storage.writeExclusive("chunks/chunk-000001.ogg", existing);
  expect((await deps.flush(silence(1))).ok).toBe(false);
  expect(await deps.storage.read("chunks/chunk-000001.ogg")).toEqual(existing);
});

test("failure after vault commit retries cleanup without inserting twice", async () => {
  const deps = await fixture();
  const capture = createMobileCaptureSupervisor(deps);
  await capture.start("persisted");
  await deps.flush(silence(1));
  const remove = deps.storage.removeSession;
  deps.storage.removeSession = async () => {
    throw Error("interrupted");
  };
  expect((await capture.stopAndSeal()).ok).toBe(false);
  expect(capture.state().kind).toBe("Failed");
  deps.storage.removeSession = remove;
  expect(await capture.recoverInterruptedSessions()).toEqual({
    recordings: [],
    failures: [],
  });
  expect(await deps.storage.listSessions()).toEqual([]);
  expect(deps.records.size).toBe(1);
});

test("gaps and interior corruption retain all evidence and do not stop other recoveries", async () => {
  const deps = await fixture();
  for (const session of ["gap", "corrupt", "intact"]) {
    const capture = createMobileCaptureSupervisor(deps);
    await capture.start(session);
    await deps.flush(silence(1));
    if (session === "intact") continue;
    if (session === "corrupt")
      await deps.storage.writeExclusive(
        "corrupt/chunk-000002.ogg",
        Buffer.from("invalid"),
      );
    await deps.storage.writeExclusive(
      session + "/chunk-000003.ogg",
      silence(3).bytes,
    );
    expect((await capture.stopAndSeal()).ok).toBe(false);
  }
  deps.terminate();
  const report =
    await createMobileCaptureSupervisor(deps).recoverInterruptedSessions();
  expect(report.failures.map((item) => item.sessionId).sort()).toEqual([
    "corrupt",
    "gap",
  ]);
  expect(report.recordings.map((item) => item.sessionId)).toEqual(["intact"]);
  expect(await deps.storage.read("gap/chunk-000003.ogg")).toEqual(
    silence(3).bytes,
  );
});

test("invalid input and truncation fail before exclusive chunk publication", async () => {
  const deps = await fixture();
  const capture = createMobileCaptureSupervisor(deps);
  expect((await capture.start("invalid", NaN)).ok).toBe(false);
  expect((await capture.start(".")).ok).toBe(false);
  expect(await deps.storage.listSessions()).toEqual([]);
  await capture.start("short");
  const write = deps.storage.writeExclusive;
  deps.storage.writeExclusive = (path, bytes) =>
    write(path, bytes.subarray(0, 4));
  expect((await deps.flush(silence(1))).ok).toBe(false);
  expect(await deps.storage.listFiles("short")).not.toContain(
    "chunk-000001.ogg",
  );
  expect(deps.records.size).toBe(0);
});

test("a same-length blob substitution leaves staging intact for a verified retry", async () => {
  const deps = await fixture();
  const supervisor = createMobileCaptureSupervisor(deps);
  await supervisor.start("digest");
  await deps.flush(silence(1));
  deps.vault.blobs = {
    putBlob: () => deps.blobs.putBlob({ chunks: [silence(2).bytes] }),
  };
  expect(await supervisor.stopAndSeal()).toEqual({
    ok: false,
    error: "persistence",
  });
  expect(deps.records.size).toBe(0);
  expect(await deps.storage.read("digest/chunk-000001.ogg")).toEqual(
    silence(1).bytes,
  );
  deps.vault.blobs = deps.blobs;
  expect(
    (await supervisor.recoverInterruptedSessions()).recordings,
  ).toHaveLength(1);
});

test("I4.3 recovers files after SIGKILL of a separate background encoder process", async () => {
  const deps = await fixture();
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      `
    import { fixtureAt } from "./capture-fixture";
    import { silence, stream, opusHead, opusTags } from "./synthetic-opus";
    import { createMobileCaptureSupervisor } from "../src/recording/supervisor";
    const deps = fixtureAt(process.env.STAGING_ROOT);
    const supervisor = createMobileCaptureSupervisor(deps);
    const started = await supervisor.start("evicted",40);
    if (!started.ok) throw Error(started.error);
    for (let i=1;i<=3;i++) {
      await Bun.sleep(40);
      const flushed = await deps.flush(silence(i,2));
      if (!flushed.ok) throw Error(flushed.error);
    }
    process.kill(process.pid,"SIGKILL");
  `,
    ],
    { cwd: import.meta.dir, env: { ...process.env, STAGING_ROOT: deps.root } },
  );
  await child.exited;
  expect(child.signalCode).toBe("SIGKILL");
  const report =
    await createMobileCaptureSupervisor(deps).recoverInterruptedSessions();
  expect(report.recordings).toMatchObject([
    { sessionId: "evicted", chunkCount: 3, durationMs: 120, recovered: true },
  ]);
  const saved = deps.records.get("evicted");
  if (!saved) throw Error("lost recording");
  expect(await deps.blobs.getVerifiedBlob(saved.blobId)).toEqual({
    ok: true,
    value: Buffer.concat([
      silence(1, 2).bytes,
      silence(2, 2).bytes,
      silence(3, 2).bytes,
    ]),
  });
});

test("the encoder cannot publish a duplicate Ogg stream serial as a recoverable chunk", async () => {
  const deps = await fixture();
  const supervisor = createMobileCaptureSupervisor(deps);
  await supervisor.start("duplicate");
  await deps.flush(silence(1));
  expect(await deps.flush({ ...silence(1), sequence: 2 })).toEqual({
    ok: false,
    error: "invalid-sequence",
  });
  expect(await deps.storage.listFiles("duplicate")).not.toContain(
    "chunk-000002.ogg",
  );
});

test("recovery retains a session when a different blob already occupies the same vault ID", async () => {
  const deps = await fixture();
  const supervisor = createMobileCaptureSupervisor(deps);
  await supervisor.start("existing");
  await deps.flush(silence(1));
  const saved = await supervisor.stopAndSeal();
  if (!saved.ok) throw Error(saved.error);
  await supervisor.start("collision");
  expect((await deps.flush({ ...silence(2), sequence: 1 })).ok).toBe(true);
  deps.terminate();
  deps.records.set("collision", { ...saved.value, sessionId: "collision" });
  expect((await supervisor.recoverInterruptedSessions()).failures).toEqual([
    { sessionId: "collision", error: "occupied" },
  ]);
  expect(await deps.storage.read("collision/chunk-000001.ogg")).toEqual(
    silence(2).bytes,
  );
});

test("encoder mutations cannot change the local policy or the final bytes", async () => {
  const deps = await fixture();
  const encoderStart = deps.encoder.start;
  deps.encoder.start = (meta, emit) => {
    Object.assign(meta, { visibility: "HubMcpOnly" });
    return encoderStart(meta, emit);
  };
  const capture = createMobileCaptureSupervisor(deps);
  await capture.start("snapshot");
  const first = silence(1);
  const writing = deps.flush(first);
  first.bytes.fill(0);
  expect((await writing).ok).toBe(true);
  const tail = silence(2);
  deps.buffer(tail);
  const write = deps.storage.writeExclusive;
  deps.storage.writeExclusive = (name, bytes) => {
    tail.bytes.set(silence(3).bytes);
    return write(name, bytes);
  };
  expect(await capture.stopAndSeal()).toMatchObject({
    ok: true,
    value: {
      visibility: "LocalOnly",
      blobId: createHash("sha256")
        .update(silence(1).bytes)
        .update(silence(2).bytes)
        .digest("hex"),
    },
  });
});

test("startup drains early chunks in sequence and drops them when the encoder fails", async () => {
  const deps = await fixture();
  const capture = createMobileCaptureSupervisor(deps);
  const results: CaptureResult<void>[] = [];
  deps.encoder.start = async (meta, emit) => {
    const chunk = silence(2);
    const second = emit(chunk);
    chunk.bytes.fill(0);
    results.push(await second, await emit(silence(1)));
    if (meta.sessionId === "failed") throw Error("unavailable");
    return {
      async stop(complete) {
        complete();
      },
    };
  };
  expect(await capture.start("failed")).toEqual({
    ok: false,
    error: "encoder",
  });
  expect(await deps.storage.listFiles("failed")).toEqual([
    "mobile-session.json",
  ]);
  expect((await capture.start("live")).ok).toBe(true);
  expect(await capture.stopAndSeal()).toMatchObject({
    ok: true,
    value: { chunkCount: 2, durationMs: 4000 },
  });
  expect(results).toEqual(Array(4).fill({ ok: true, value: undefined }));
});

test.each([
  [8, 255],
  [9, 3],
  [18, 1],
])(
  "rejects a checksum-valid invalid OpusHead at byte %i during flush and recovery",
  async (offset, value) => {
    const deps = await fixture();
    const capture = createMobileCaptureSupervisor(deps);
    const bad = silence(1, 100, (head) => {
      head[offset] = value;
    });
    await capture.start("staged");
    await deps.storage.writeExclusive("staged/chunk-000001.ogg", bad.bytes);
    deps.terminate();
    const fresh = createMobileCaptureSupervisor(deps);
    const report = await fresh.recoverInterruptedSessions();
    await fresh.start("live");
    const result = await deps.flush(bad);
    expect({ result, report }).toEqual({
      result: { ok: false, error: "corrupt-chunk" },
      report: {
        recordings: [],
        failures: [{ sessionId: "staged", error: "corrupt-chunk" }],
      },
    });
    expect(deps.records.size).toBe(0);
  },
);

test.each(["", "mobile-session.json", "chunk-000001.ogg"])(
  "recovery refuses symbolic links at session/%s",
  async (name) => {
    const deps = await fixture();
    const external = await fixture();
    const capture = createMobileCaptureSupervisor(deps);
    await capture.start("session");
    await deps.flush(silence(1));
    deps.terminate();
    const target = join(external.root, "target");
    const original = join(deps.root, "session", name);
    await rename(original, target);
    const file = name ? target : join(target, "chunk-000001.ogg");
    const before = await readFile(file);
    await symlink(target, original);
    const report = await capture.recoverInterruptedSessions();
    expect(report).toEqual({
      recordings: [],
      failures: [{ sessionId: "session", error: "storage" }],
    });
    expect(deps.records.size).toBe(0);
    expect(await readFile(file)).toEqual(before);
  },
);

async function activeLease(root: string) {
  const name = (await readdir(root)).find((entry) =>
    entry.startsWith(".mobile-lease."),
  );
  if (!name) throw Error("missing lease");
  const directory = join(root, name);
  const [token] = await readdir(directory);
  if (!token) throw Error("missing token");
  const lock: unknown = await Bun.file(join(directory, token)).json();
  if (
    typeof lock !== "object" ||
    !lock ||
    !("socketPath" in lock) ||
    typeof lock.socketPath !== "string"
  )
    throw Error("missing socket");
  return { directory, token, socketPath: lock.socketPath };
}

test.each(["symlink", "directory", "file", "missing"])(
  "stop preserves a moved lease and stays sealed when the original path is %s",
  async (replacement) => {
    const deps = await fixture();
    const capture = createMobileCaptureSupervisor(deps);
    expect((await capture.start("live")).ok).toBe(true);
    expect((await deps.flush(silence(1))).ok).toBe(true);
    const { directory, token, socketPath } = await activeLease(deps.root);
    const moved = join((await fixture()).root, "moved");
    await rename(directory, moved);
    if (replacement === "symlink") await symlink(moved, directory);
    if (replacement === "file") await writeFile(directory, "replacement");
    if (replacement === "directory") {
      await mkdir(directory);
      await writeFile(join(directory, token), "replacement");
    }
    const result = await capture.stopAndSeal();
    expect({
      lockfiles: await readdir(moved),
      result,
      state: capture.state().kind,
      saved: deps.records.get("live"),
    }).toMatchObject({
      lockfiles: [token],
      result: { ok: true, value: { sessionId: "live", chunkCount: 1 } },
      state: "Sealed",
      saved: { sessionId: "live", chunkCount: 1 },
    });
    await expect(lstat(socketPath)).rejects.toMatchObject({ code: "ENOENT" });
    if (replacement === "directory")
      expect(await readFile(join(directory, token), "utf8")).toBe(
        "replacement",
      );
  },
);

test.each(["token", "socket"])(
  "release leaves a symlink in place of a %s",
  async (entry) => {
    const deps = await fixture();
    const release = await deps.storage.tryClaim("live");
    if (!release) throw Error("missing claim");
    const { directory, token, socketPath } = await activeLease(deps.root);
    const original = entry === "token" ? join(directory, token) : socketPath;
    const target = join((await fixture()).root, "moved");
    await rename(original, target);
    await symlink(target, original);
    try {
      release();
      const recovery = createMobileCaptureSupervisor(fixtureAt(deps.root));
      expect(await recovery.recoverInterruptedSessions()).toEqual({
        recordings: [],
        failures: [],
      });
      expect((await lstat(original)).isSymbolicLink()).toBe(true);
    } finally {
      await rm(original, { force: true });
    }
  },
);

test("a case variant cannot expose a live recording to recovery", async () => {
  const deps = await fixture();
  const capture = createMobileCaptureSupervisor(deps);
  const other = fixtureAt(deps.root);
  const rival = createMobileCaptureSupervisor(other);
  const recovery = createMobileCaptureSupervisor(fixtureAt(deps.root));
  try {
    expect((await capture.start("Meeting")).ok).toBe(true);
    expect((await deps.flush(silence(1))).ok).toBe(true);
    const aliases = existsSync(join(deps.root, "meeting"));
    expect(await rival.start("meeting")).toEqual(
      aliases
        ? { ok: false, error: "occupied" }
        : { ok: true, value: undefined },
    );
    const report = await recovery.recoverInterruptedSessions();
    expect([...(await other.storage.listSessions())].sort()).toEqual(
      aliases ? ["Meeting"] : ["Meeting", "meeting"],
    );
    const stopped = await capture.stopAndSeal();
    expect({ report, stopped }).toMatchObject({
      report: { recordings: [], failures: [] },
      stopped: { ok: true, value: { sessionId: "Meeting", chunkCount: 1 } },
    });
  } finally {
    other.terminate();
  }
});

test("independent supervisors share ownership through a root alias during publication and recording", async () => {
  const deps = await fixture();
  const alias = join((await fixture()).root, "alias");
  await symlink(deps.root, alias);
  const other = createMobileCaptureSupervisor(fixtureAt(alias));
  const capture = createMobileCaptureSupervisor(deps);
  const promote = deps.storage.promoteExclusive;
  deps.storage.promoteExclusive = async (temp, final) => {
    await other.recoverInterruptedSessions();
    await promote(temp, final);
  };
  expect(await capture.start("active")).toEqual({ ok: true, value: undefined });
  expect((await deps.flush(silence(1))).ok).toBe(true);
  expect(await other.recoverInterruptedSessions()).toEqual({
    recordings: [],
    failures: [],
  });
  expect((await capture.stopAndSeal()).ok).toBe(true);
});

test("recovery skips an external live owner until its process exits", async () => {
  const deps = await fixture();
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      `
    import { fixtureAt } from "./capture-fixture";
    import { silence, stream, opusHead, opusTags } from "./synthetic-opus";
    import { createMobileCaptureSupervisor } from "../src/recording/supervisor";
    const deps = fixtureAt(process.env.STAGING_ROOT);
    const capture = createMobileCaptureSupervisor(deps);
    await capture.start("external");
    await deps.flush(silence(1));
    console.log("ready");
    setInterval(()=>{},1000);
  `,
    ],
    {
      cwd: import.meta.dir,
      env: { ...process.env, STAGING_ROOT: deps.root },
      stdout: "pipe",
    },
  );
  const capture = createMobileCaptureSupervisor(deps);
  try {
    const ready = await child.stdout.getReader().read();
    expect(new TextDecoder().decode(ready.value)).toBe("ready\n");
    expect(await capture.recoverInterruptedSessions()).toEqual({
      recordings: [],
      failures: [],
    });
  } finally {
    child.kill();
    await child.exited;
  }
  expect((await capture.recoverInterruptedSessions()).recordings).toMatchObject(
    [{ sessionId: "external", chunkCount: 1 }],
  );
});

test("recovery skips a listed session removed by stop before inspection", async () => {
  const deps = await fixture();
  const capture = createMobileCaptureSupervisor(deps);
  await capture.start("finished");
  await deps.flush(silence(1));
  const list = deps.storage.listSessions;
  deps.storage.listSessions = async () => {
    const ids = await list();
    expect((await capture.stopAndSeal()).ok).toBe(true);
    return ids;
  };
  expect(await capture.recoverInterruptedSessions()).toEqual({
    recordings: [],
    failures: [],
  });
  expect(deps.records.size).toBe(1);
});

test.each([false, true])(
  "metadata EFBIG permits immediate retry with partial file %s",
  async (partial) => {
    const deps = await fixture();
    const capture = createMobileCaptureSupervisor(deps);
    const write = deps.storage.writeExclusive;
    deps.storage.writeExclusive = async (path, bytes) => {
      if (partial) await write(path, bytes.subarray(0, 2));
      throw Object.assign(Error("too large"), { code: "EFBIG" });
    };
    expect(await capture.start("retry")).toEqual({
      ok: false,
      error: "storage",
    });
    deps.storage.writeExclusive = write;
    expect(await capture.start("retry")).toEqual({
      ok: true,
      value: undefined,
    });
  },
);

test("recovery removes only abandoned empty directories", async () => {
  const deps = await fixture();
  const capture = createMobileCaptureSupervisor(deps);
  await deps.storage.createDirectoryExclusive("empty");
  await deps.storage.createDirectoryExclusive("orphan");
  await deps.storage.writeExclusive(
    "orphan/chunk-000001.ogg",
    silence(1).bytes,
  );
  expect(await capture.recoverInterruptedSessions()).toEqual({
    recordings: [],
    failures: [],
  });
  expect(await deps.storage.listSessions()).toEqual(["orphan"]);
  expect((await capture.start("empty")).ok).toBe(true);
});

test("a competing temporary file survives a failed metadata write", async () => {
  const deps = await fixture();
  const write = deps.storage.writeExclusive;
  deps.storage.writeExclusive = async (path, bytes) => {
    await write(path, Buffer.from("other"));
    await write(path, bytes);
  };
  const capture = createMobileCaptureSupervisor(deps);
  expect((await capture.start("rival")).ok).toBe(false);
  expect(await deps.storage.read("rival/mobile-session.json.tmp")).toEqual(
    Buffer.from("other"),
  );
});

test.each(["metadata", "chunk", "cleanup"])(
  "recovery skips a stop after listing and before %s",
  async (stage) => {
    const deps = await fixture();
    const capture = createMobileCaptureSupervisor(deps);
    await capture.start("finished");
    await deps.flush(silence(1));
    const other = fixtureAt(deps.root);
    const { storage } = other;
    const { createLocalStorage } = await import("../src/runtime/local-storage");
    const recovery = createMobileCaptureSupervisor({
      ...other,
      storage: {
        ...storage,
        tryClaim: createLocalStorage().tryClaim,
        async listFiles(id) {
          const files = await storage.listFiles(id);
          if (stage === "metadata")
            expect((await capture.stopAndSeal()).ok).toBe(true);
          return files;
        },
        async read(path) {
          if (stage === "chunk" && path.endsWith(".ogg"))
            expect((await capture.stopAndSeal()).ok).toBe(true);
          return storage.read(path);
        },
        async removeSession(id) {
          if (stage === "cleanup")
            expect((await capture.stopAndSeal()).ok).toBe(true);
          await storage.removeSession(id);
        },
      },
    });
    expect(await recovery.recoverInterruptedSessions()).toEqual({
      recordings: [],
      failures: [],
    });
    expect(deps.records.size).toBe(1);
  },
);

test("a listed chunk missing from a present session is a storage failure", async () => {
  const deps = await fixture();
  const capture = createMobileCaptureSupervisor(deps);
  await capture.start("missing");
  await deps.flush(silence(1));
  deps.terminate();
  const list = deps.storage.listFiles;
  deps.storage.listFiles = async (id) => {
    const files = await list(id);
    await rm(join(deps.root, id, "chunk-000001.ogg"), { force: true });
    return files;
  };
  expect(await capture.recoverInterruptedSessions()).toEqual({
    recordings: [],
    failures: [{ sessionId: "missing", error: "storage" }],
  });
});

test.each([
  ["nine Vorbis channels", stream([[0xf8, 255, 254]], opusHead(1, 9))],
  ["unknown mapping", stream([[0xf8, 255, 254]], opusHead(2))],
  ["zero frames", stream([[255, 0, 0]])],
  ["odd CBR pair", stream([[0xf9, 0]])],
  ["short VBR length", stream([[0xfa, 252]])],
  ["long packet", stream([[0xfb, 7]])],
  ["excess padding", stream([[0xfb, 65, 255, 0]])],
  ["truncated VBR", stream([[0xfb, 130, 4, 1]])],
  [
    "invalid second packet",
    stream([
      [0xf8, 255, 254],
      [255, 0, 0],
    ]),
  ],
  ["missing last stream", stream([[0xf8, 2, 255, 254]], opusHead(255, 2, 2))],
  [
    "oversize vendor",
    stream(
      [[0xf8]],
      opusHead(),
      Buffer.concat([Buffer.from("OpusTags"), Buffer.alloc(8, 255)]),
    ),
  ],
  [
    "truncated comment",
    stream(
      [[0xf8]],
      opusHead(),
      Buffer.concat([
        opusTags().subarray(0, 12),
        Buffer.from([1, 0, 0, 0, 2, 0, 0, 0, 1]),
      ]),
    ),
  ],
  ["excess granule", stream([[0xf8]], opusHead(), opusTags(), 1920)],
  ["zero duration", stream([[0xf8]], opusHead(), opusTags(), 0)],
] satisfies [string, Buffer][])(
  "rejects %s on flush and recovery",
  async (_, bytes) => {
    const deps = await fixture();
    const capture = createMobileCaptureSupervisor(deps);
    await capture.start("staged");
    await deps.storage.writeExclusive("staged/chunk-000001.ogg", bytes);
    deps.terminate();
    const fresh = createMobileCaptureSupervisor(deps);
    const report = await fresh.recoverInterruptedSessions();
    await fresh.start("live");
    const result = await deps.flush({
      sequence: 1,
      durationMs: bytes.readUInt32LE(bytes.lastIndexOf("OggS") + 6) / 48,
      bytes,
    });
    expect({ result, report }).toEqual({
      result: { ok: false, error: "corrupt-chunk" },
      report: {
        recordings: [],
        failures: [{ sessionId: "staged", error: "corrupt-chunk" }],
      },
    });
  },
);

test.each(["startup", "recording"])(
  "a Bun worker cannot recover another worker's live %s",
  async (phase) => {
    const { Worker } = await import("node:worker_threads");
    const { root } = await fixture();
    const writer = new Worker(join(import.meta.dir, "capture-worker.ts"), {
      workerData: { root, phase },
    });
    try {
      expect(await once(writer, "message")).toEqual([
        { pid: process.pid, phase },
      ]);
      const reader = new Worker(join(import.meta.dir, "recovery-worker.ts"), {
        workerData: root,
      });
      try {
        expect(await once(reader, "message")).toEqual([
          { pid: process.pid, report: { recordings: [], failures: [] } },
        ]);
      } finally {
        await reader.terminate();
      }
      const sealed = once(writer, "message");
      writer.postMessage("resume");
      expect(await sealed).toMatchObject([
        { ok: true, value: { sessionId: "active", chunkCount: 1 } },
      ]);
    } finally {
      await writer.terminate();
    }
  },
);

test("a copied owner lock cannot protect another root or disconnect the original owner", async () => {
  const { cp } = await import("node:fs/promises");
  const deps = await fixture();
  const other = await fixture();
  const capture = createMobileCaptureSupervisor(deps);
  await capture.start("active");
  await deps.flush(silence(1));
  await cp(deps.root, other.root, { recursive: true });
  const report =
    await createMobileCaptureSupervisor(other).recoverInterruptedSessions();
  expect(report.recordings).toMatchObject([
    { sessionId: "active", chunkCount: 1 },
  ]);
  const observer = createMobileCaptureSupervisor(fixtureAt(deps.root));
  expect(await observer.recoverInterruptedSessions()).toEqual({
    recordings: [],
    failures: [],
  });
  expect((await capture.stopAndSeal()).ok).toBe(true);
});
