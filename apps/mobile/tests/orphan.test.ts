import { expect, test } from "bun:test";
import { mkdtemp, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMobileCaptureSupervisor } from "../src/recording/supervisor";
import { fixtureAt } from "./capture-fixture";
import { silence } from "./synthetic-opus";

test("recovery ignores a stale owner PID reused by a live unrelated process", async () => {
  const root = await mkdtemp(join(tmpdir(), "mobile-test-"));
  const deps = fixtureAt(root);
  const child = Bun.spawn(["sleep", "30"]);
  try {
    const capture = createMobileCaptureSupervisor(deps);
    await capture.start("stale");
    await deps.flush(silence(1));
    deps.terminate();
    const file = join(root, "stale/mobile-session.json");
    const meta: unknown = await Bun.file(file).json();
    if (typeof meta !== "object" || !meta) throw Error("invalid metadata");
    await writeFile(file, JSON.stringify({ ...meta, ownerPid: child.pid }));
    const recovered = await capture.recoverInterruptedSessions();
    expect(child.exitCode).toBeNull();
    expect(recovered.recordings).toMatchObject([
      { sessionId: "stale", chunkCount: 1 },
    ]);
  } finally {
    child.kill();
    await child.exited;
    await rm(root, { recursive: true, force: true });
  }
});

test.each([true, false])(
  "abandoned markers without a session permit retry after recovery %s",
  async (recoverFirst) => {
    const root = await mkdtemp(join(tmpdir(), "mobile-test-"));
    const deps = fixtureAt(root);
    try {
      const capture = createMobileCaptureSupervisor(deps);
      await writeFile(join(root, ".mobile-start.retry." + process.pid), "");
      await writeFile(
        join(root, ".mobile-owner.retry.lock"),
        JSON.stringify({
          pid: process.pid,
          ownerToken: crypto.randomUUID(),
          socketPath: "/tmp/missing-" + crypto.randomUUID(),
        }),
      );
      if (recoverFirst) {
        expect(await capture.recoverInterruptedSessions()).toEqual({
          recordings: [],
          failures: [],
        });
        expect(await readdir(root)).toEqual([]);
      }
      expect(await capture.start("retry")).toEqual({
        ok: true,
        value: undefined,
      });
      await deps.flush(silence(1));
      expect((await capture.stopAndSeal()).ok).toBe(true);
      expect(await readdir(root)).toEqual([]);
    } finally {
      deps.terminate();
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("a matching live token protects a lease even under another session spelling", async () => {
  const root = await mkdtemp(join(tmpdir(), "mobile-test-"));
  const owner = fixtureAt(root);
  const rival = fixtureAt(root);
  try {
    const release = await rival.storage.tryClaim("meeting");
    if (!release) throw Error("missing claim");
    const [lower] = await readdir(root);
    release();
    await owner.storage.tryClaim("Meeting");
    const [upper] = await readdir(root);
    if (!upper || !lower) throw Error("missing lease");
    expect(upper).toMatch(/^\.mobile-lease\.[a-f0-9]{64}$/);
    expect(upper).not.toBe(lower);
    await rename(join(root, upper), join(root, lower));
    const tokens = await readdir(join(root, lower));
    expect(await rival.storage.tryClaim("meeting")).toBeUndefined();
    expect(await readdir(join(root, lower))).toEqual(tokens);
  } finally {
    owner.terminate();
    rival.terminate();
    await rm(root, { recursive: true, force: true });
  }
});

test.each([true, false])(
  "a process exits before mkdir and releases its socket and lock on recovery or retry %s",
  async (recoverFirst) => {
    const root = await mkdtemp(join(tmpdir(), "mobile-test-"));
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        `
    import {createNodeStorage} from "../src/recording/node-storage";
    const {storage} = createNodeStorage(process.env.STAGING_ROOT);
    const release = await storage.tryClaim("retry");
    if (!release) throw Error("missing claim");
  `,
      ],
      {
        cwd: import.meta.dir,
        env: { ...process.env, STAGING_ROOT: root },
        timeout: 2000,
      },
    );
    try {
      expect(await child.exited).toBe(0);
      const [lease] = await readdir(root);
      if (!lease) throw Error("missing lease");
      const [token] = await readdir(join(root, lease));
      if (!token) throw Error("missing lock");
      const lock: unknown = await Bun.file(join(root, lease, token)).json();
      if (
        typeof lock !== "object" ||
        !lock ||
        !("socketPath" in lock) ||
        typeof lock.socketPath !== "string"
      )
        throw Error("missing socket");
      const deps = fixtureAt(root);
      const capture = createMobileCaptureSupervisor(deps);
      if (recoverFirst) {
        expect(await capture.recoverInterruptedSessions()).toEqual({
          recordings: [],
          failures: [],
        });
      } else {
        expect((await capture.start("retry")).ok).toBe(true);
        expect((await deps.flush(silence(1))).ok).toBe(true);
        expect((await capture.stopAndSeal()).ok).toBe(true);
      }
      expect(await readdir(root)).toEqual([]);
      const { lstat } = await import("node:fs/promises");
      await expect(lstat(lock.socketPath)).rejects.toMatchObject({
        code: "ENOENT",
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
