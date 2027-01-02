import type { SqlAdapter, SqlExecutor } from "@cominutes/core";
import { createNodeSqliteAdapter } from "../src/db";
import { momentStorage, probeOwner } from "../src/db/moments";
import { crc32, deflateSync } from "node:zlib";
import { lstatSync, readdirSync } from "node:fs";
import {
  createMomentBlobStore,
  validPng,
} from "../src/capture/screen-snapshot";
import { createHash } from "node:crypto";
import { test, expect, spyOn, jest } from "bun:test";
import { mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createDesktopServices,
  type DesktopRuntimeServices,
} from "../src/runtime-services";
import { handleMediaProtocolRequest } from "../src/media-protocol";
import { createSyntheticTestCaptureRunner } from "../src/capture";
import { createInProcessPreloadApi } from "../src/in-process-api";
import { bootDesktopApp } from "../src/boot";
import type { RecordingWindow } from "../src/recording-windows";
import { withRendererDom } from "./renderer-dom";
import { createElement } from "react";
import { RecordingHudView } from "../src/renderer/components/RecordingHudView";
import { ScreenDrawOverlay } from "../src/renderer/components/ScreenDrawOverlay";
import { MomentTimeline } from "../src/renderer/components/MomentTimeline";
import { createDemoPreloadApi } from "../src/renderer/demo-bridge";
import { DesktopApp } from "../src/renderer/App";
import { parseRendererQueryOptions } from "../src/renderer/bootstrap";

const pngBase64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const png = Buffer.from(pngBase64, "base64");
const safeStorage = {
  isEncryptionAvailable: () => false,
  encryptString: () => Buffer.alloc(0),
  decryptString: () => "",
};
test("PNG publication is exclusive, bounded, private and reverified on every media request", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cm-images-"));
  const services = await createDesktopServices({
    userDataDir: dir,
    safeStorage,
  });
  try {
    const images = services.images;
    for (const invalid of [
      png.subarray(1),
      Buffer.concat([png, Buffer.alloc(16 * 1024 * 1024)]),
    ])
      expect((await images.put(invalid)).ok).toBe(false);
    const [a, b] = await Promise.all([images.put(png), images.put(png)]);
    expect(a.ok).toBe(true);
    expect(b).toEqual(a);
    if (!a.ok) return;
    const path = join(dir, "vault", "moments", a.value + ".png");
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    const url = "cominutes-media://moment/" + a.value + ".png";
    const read = (url: string) =>
      handleMediaProtocolRequest({ url }, services.blobStore, images);
    expect((await read(url)).status).toBe(404);
    expect(
      (
        await services.sql.run(
          "INSERT INTO session_moments(moment_id,recording_id,kind,offset_ms,created_at_ms,image_blob_id,image_width,image_height) VALUES ('img','capture:test','screenshot',0,0,?,1,1)",
          [a.value],
        )
      ).ok,
    ).toBe(true);
    const res = await read(url);
    expect(res.status).toBe(200);
    expect(res.headers["Content-Type"]).toBe("image/png");
    expect(res.headers["X-Content-Type-Options"]).toBe("nosniff");
    expect(Buffer.from(res.body)).toEqual(png);
    expect((await read(url + "?x")).status).toBe(400);
    await writeFile(path, Buffer.concat([png, png]));
    expect((await read(url)).status).toBe(404);
    expect((await images.put(png)).ok).toBe(false);
    await rm(path);
    expect((await read(url)).status).toBe(404);
  } finally {
    await services.close();
    await rm(dir, { recursive: true, force: true });
  }
});

const recordingId = "capture:moments";
const start = {
  sessionId: "moments",
  title: "Synthetic review",
  flushIntervalMs: 500,
};
const strokes = [
  {
    strokeId: "line",
    tool: "pen",
    colorHex: "#EF4444",
    strokeWidth: 2,
    opacity: 1,
    points: [
      { x: 0, y: 0 },
      { x: 1, y: 1 },
    ],
  },
] satisfies readonly import("@cominutes/core").AnnotationStroke[];
test("live moments attach on seal with frame timestamps, events and owner notes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cm-live-"));
  let now = 1000;
  const prompts: string[] = [];
  const services = await createDesktopServices({
    userDataDir: dir,
    safeStorage,
    nowMs: () => now,
    httpFetcher: async (request) => {
      if (typeof request.body === "string") prompts.push(request.body);
      const content = JSON.stringify({
        summary: "Synthetic Minutes",
        decisions: [],
        actionItems: [],
        topics: [],
        citations: [],
      });
      return {
        status: 200,
        bodyText: JSON.stringify({ message: { role: "assistant", content } }),
      };
    },
    captureRunner: createSyntheticTestCaptureRunner(() => now),
    screenSnapshotProvider: async () => ({
      png,
      width: 1,
      height: 1,
      sourceLabel: "Display 1",
    }),
  });
  const { api } = createInProcessPreloadApi(services);
  const events: string[] = [];
  try {
    const unsubscribe = api.moments.onMomentAdded((event) =>
      events.push(event.moment.kind),
    );
    expect((await api.moments.captureScreenshot({})).ok).toBe(false);
    expect((await api.capture.start(start)).ok).toBe(true);
    now = 1050;
    expect((await api.moments.captureScreenshot({ caption: "Draft" })).ok).toBe(
      true,
    );
    now = 1100;
    const frame = await api.moments.captureScreenForDraw();
    expect(frame.ok && frame.value.offsetMs).toBe(100);
    now = 1420;
    const drawing = {
      pngBase64,
      width: 1,
      height: 1,
      strokes,
      offsetMs: 100,
      caption: "Diagram",
    };
    expect(
      (await api.moments.saveAnnotatedScreenshot({ ...drawing, strokes: [] }))
        .ok,
    ).toBe(false);
    expect(
      (
        await api.moments.saveAnnotatedScreenshot({
          ...drawing,
          pngBase64: "QUJD",
        })
      ).ok,
    ).toBe(false);
    expect((await api.moments.saveAnnotatedScreenshot(drawing)).ok).toBe(true);
    expect((await api.moments.addQuickNote({ text: "   " })).ok).toBe(false);
    expect(
      (await api.moments.addQuickNote({ text: "  Review  ", offsetMs: 201 }))
        .ok,
    ).toBe(true);
    expect(
      (
        await api.moments.addBookmark({
          category: "decision",
          label: "Ship",
          offsetMs: 175,
        })
      ).ok,
    ).toBe(true);
    expect(
      (
        await api.moments.addActionMarker({
          actionText: "Follow up",
          assigneeHint: "Team",
        })
      ).ok,
    ).toBe(true);
    unsubscribe();
    expect(events).toEqual([
      "screenshot",
      "annotated_screenshot",
      "quick_note",
      "bookmark",
      "action_marker",
    ]);
    const live = await api.moments.listMoments(recordingId);
    expect(live.ok && live.value.map((m) => m.offsetMs)).toEqual([
      50, 100, 175, 201, 420,
    ]);
    expect((await services.vault.getRecording(recordingId)).ok).toBe(false);
    const sealed = await api.capture.stop();
    expect(sealed.ok).toBe(true);
    expect(await api.moments.listMoments(recordingId)).toEqual(live);
    const detail = await api.recordings.get({ recordingId });
    expect(detail.ok && detail.value.scratchpad?.markdownText).toBe(
      "[00:00] Review",
    );
    expect(detail.ok && detail.value.moments).toEqual(live.ok && live.value);
    expect(
      (
        await services.vault.upsertTranscriptSegments(recordingId, [
          {
            segmentId: "test",
            trackRole: "local_mic",
            startMs: 0,
            endMs: 400,
            text: "Synthetic segment",
            revision: 1,
          },
        ])
      ).ok,
    ).toBe(true);
    const generated = await api.minutes.generate({
      recordingId,
      textProviderId: "local:ollama",
    });
    expect(generated.ok).toBe(true);
    expect(prompts).toHaveLength(1);
    const prompt = prompts[0] ?? "";
    for (const phrase of [
      "Screenshot: Draft",
      "Annotated screenshot: Diagram",
      "Decision: Ship",
      "Review",
      "Action: Follow up (Team)",
    ])
      expect(prompt.split("[00:00] " + phrase)).toHaveLength(2);
    expect(prompt).not.toContain(pngBase64);
    if (!live.ok || !live.value[0]) throw new Error("Missing screenshot");
    expect((await api.moments.deleteMoment(live.value[0].momentId)).ok).toBe(
      true,
    );
    const left = await api.moments.listMoments(recordingId);
    expect(left.ok && left.value.length).toBe(4);
  } finally {
    await services.capture.simulateCrashForTest();
    await services.close();
    await rm(dir, { recursive: true, force: true });
  }
});

function runnerWithMissingSeal(): import("../src/capture").CaptureProcessRunner {
  const runner = createSyntheticTestCaptureRunner();
  return {
    ...runner,
    async start(request) {
      const started = await runner.start(request);
      if (!started.ok || request.sessionId !== "silent") return started;
      return {
        ok: true,
        value: {
          ...started.value,
          async stopAndSeal() {
            await started.value.killAbruptly();
            return {
              ok: false,
              error: {
                kind: "helper-error",
                code: "missing_sealed_event",
                message: "Missing seal",
              },
            };
          },
        },
      };
    },
  };
}

test.each(["crash", "attachment error", "missing_sealed_event"])(
  "interrupted recording restores staged moments and appends a note exactly once (%s)",
  async (failure) => {
    const sessionId =
      failure === "missing_sealed_event" ? "silent" : start.sessionId;
    const recordingId = "capture:" + sessionId;
    const dir = await mkdtemp(join(tmpdir(), "cm-restart-"));
    const open = () =>
      createDesktopServices({
        userDataDir: dir,
        safeStorage,
        captureRunner: runnerWithMissingSeal(),
        screenSnapshotProvider: async () => ({
          png,
          width: 1,
          height: 1,
          sourceLabel: "Display",
        }),
      });
    let services = await open();
    try {
      const { api } = createInProcessPreloadApi(services);
      expect((await api.capture.start({ ...start, sessionId })).ok).toBe(true);
      expect(
        (await api.moments.addQuickNote({ text: "Recovered", offsetMs: 0 })).ok,
      ).toBe(true);
      const shot = await api.moments.captureScreenshot({});
      if (!shot.ok || shot.value.kind !== "screenshot")
        throw new Error("Missing screenshot");
      if (failure === "crash") await services.capture.simulateCrashForTest();
      else {
        if (failure === "attachment error")
          expect(
            (
              await services.sql.run(
                "CREATE TEMP TRIGGER reject_attachment BEFORE INSERT ON recording_moments BEGIN SELECT RAISE(ABORT,'full'); END",
              )
            ).ok,
          ).toBe(true);
        expect((await api.capture.stop()).ok).toBe(false);
        expect(services.capture.getState().status).toBe("Failed");
        expect(services.capture.activeTokenFor(sessionId)).toBeUndefined();
      }
      await services.close();
      services = await open();
      const recovered = await services.capture.recoverInterruptedSessions();
      expect(
        recovered.ok && recovered.value.recovered.map((r) => r.recordingId),
      ).toEqual([recordingId]);
      expect(recovered.ok && recovered.value.recovered[0]?.tracks.length).toBe(
        2,
      );
      await services.capture.recoverInterruptedSessions();
      const detail = await services.workspace.getRecording(recordingId);
      expect(detail.ok && detail.value.scratchpad?.markdownText).toBe(
        "[00:00] Recovered",
      );
      expect(detail.ok && detail.value.moments?.length).toBe(2);
      expect(detail.ok && detail.value.moments).toContainEqual(shot.value);
      expect(await services.images.read(shot.value.imageBlobId)).toEqual({
        ok: true,
        value: png,
      });
      expect(await services.sql.all("SELECT * FROM session_moments")).toEqual({
        ok: true,
        value: [],
      });
      expect(await services.sql.all("PRAGMA foreign_key_check")).toEqual({
        ok: true,
        value: [],
      });
    } finally {
      await services.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test("boot protects floating HUD across Spaces, hides it for snapshots and disposes drawing and shortcuts", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cm-windows-"));
  const calls: string[] = [];
  const keys = new Map<string, () => void>();
  const quitDone = Promise.withResolvers<void>();
  const quit: Array<(event: { preventDefault(): void }) => void> = [];
  function windowFor(view: string): RecordingWindow {
    let visible = false,
      destroyed = false;
    return {
      isDestroyed: () => destroyed,
      isMinimized: () => false,
      restore() {},
      focus() {},
      setVisibleOnAllWorkspaces(all, opts) {
        calls.push(view + ":spaces:" + all + ":" + opts.visibleOnFullScreen);
      },
      setAlwaysOnTop(on, level) {
        calls.push(view + ":top:" + on + ":" + level);
      },
      setContentProtection(enabled) {
        calls.push(view + ":protect:" + enabled);
      },
      setSize(width, height) {
        calls.push(view + ":size:" + width + ":" + height);
      },
      showInactive() {
        visible = true;
        calls.push(view + ":show");
      },
      show() {
        visible = true;
        calls.push(view + ":show");
      },
      hide() {
        visible = false;
        calls.push(view + ":hide");
      },
      isVisible: () => visible,
      destroy() {
        destroyed = true;
        calls.push(view + ":destroy");
      },
      on() {},
      async loadFile(_path, opts) {
        calls.push(view + ":load:" + opts?.query?.["view"]);
      },
      async loadURL() {},
      webContents: {
        isDestroyed: () => destroyed,
        on() {},
        send(_channel, payload) {
          if ("type" in payload) calls.push(view + ":" + payload.type);
        },
      },
    };
  }
  const boot = await bootDesktopApp({
    app: {
      requestSingleInstanceLock: () => true,
      quit: () => quitDone.resolve(),
      async whenReady() {},
      getPath: () => dir,
      on(
        event: "second-instance" | "before-quit",
        listener: (e: { preventDefault(): void }) => void,
      ) {
        if (event === "before-quit") quit.push(listener);
      },
    },
    ipcMain: { handle() {} },
    safeStorage,
    resourcesPath: dir,
    rendererHtmlPath: "index.html",
    rendererHtmlExists: () => true,
    createMainWindow: () => windowFor("main"),
    createRecordingWindow: windowFor,
    globalShortcut: {
      register(key, fn) {
        keys.set(key, fn);
        return true;
      },
      unregisterAll() {
        keys.clear();
      },
    },
    screenSnapshotProvider: async () => {
      calls.push("capture");
      return { png, width: 1, height: 1, sourceLabel: "Synthetic" };
    },
    createServices: (opts) =>
      createDesktopServices({
        ...opts,
        captureRunner: runnerWithMissingSeal(),
      }),
  });
  if (boot.status !== "started") throw new Error("Boot failed");
  const { api } = createInProcessPreloadApi(boot.services);
  try {
    expect((await api.capture.start(start)).ok).toBe(true);
    expect(keys.size).toBe(5);
    for (const expected of [
      "hud:top:true:floating",
      "hud:spaces:true:true",
      "hud:protect:true",
      "hud:load:hud",
      "hud:show",
    ])
      expect(calls).toContain(expected);
    expect((await api.hud.setHudContentProtection(false)).ok).toBe(true);
    expect(calls).toContain("hud:protect:false");
    expect((await api.hud.resizeHud("panelWithStatus")).ok).toBe(true);
    expect(calls).toContain("hud:size:540:208");
    expect((await api.hud.openDrawOverlay()).ok).toBe(true);
    expect(calls.join(",")).toContain("hud:hide,capture,hud:show");
    expect(calls).toContain("draw-overlay:spaces:true:true");
    expect(calls).toContain("draw-overlay:show");
    expect(
      (
        await api.moments.saveAnnotatedScreenshot({
          pngBase64,
          width: 1,
          height: 1,
          strokes,
        })
      ).ok,
    ).toBe(true);
    expect(calls).toContain("draw-overlay:destroy");
    for (const view of ["main", "hud", "draw-overlay"])
      expect(calls).toContain(view + ":moment_added");
    expect((await api.capture.stop()).ok).toBe(true);
    expect(calls).toContain("hud:destroy");
    expect(
      (await api.capture.start({ ...start, sessionId: "silent" })).ok,
    ).toBe(true);
    expect((await api.hud.openDrawOverlay()).ok).toBe(true);
    const original = await api.moments.captureScreenForDraw();
    if (!original.ok) throw new Error("Missing frame");
    const note = await api.moments.addQuickNote({ text: "Keep" });
    if (!note.ok) throw new Error("Missing note");
    calls.length = 0;
    expect((await api.capture.stop()).ok).toBe(false);
    expect(boot.services.capture.getState().status).toBe("Failed");
    expect(calls).toContain("hud:destroy");
    expect(calls).toContain("draw-overlay:destroy");
    expect(await api.moments.listMoments("capture:silent")).toEqual({
      ok: true,
      value: [note.value],
    });
    expect((await api.capture.start({ ...start, sessionId: "next" })).ok).toBe(
      true,
    );
    const next = await api.moments.captureScreenForDraw();
    if (!next.ok) throw new Error("Missing fresh frame");
    expect(next.value.frameId).not.toBe(original.value.frameId);
  } finally {
    await boot.services.capture.simulateCrashForTest();
    for (const listener of quit) listener({ preventDefault() {} });
    await quitDone.promise;
    await rm(dir, { recursive: true, force: true });
  }
  expect(keys.size).toBe(0);
});

test("HUD Snap, draw cancel and transcript cards seek both audio tracks and open the local lightbox", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cm-ui-"));
  let now = Date.now();
  let cancelled = false;
  const pending = Promise.withResolvers<void>();
  const services = await createDesktopServices({
    userDataDir: dir,
    safeStorage,
    nowMs: () => now,
    captureRunner: createSyntheticTestCaptureRunner(),
    screenSnapshotProvider: async (displayId) => {
      if (displayId === "delayed") await pending.promise;
      return { png, width: 1, height: 1, sourceLabel: "Synthetic" };
    },
    hud: {
      protect() {},
      resize() {},
      async showDraw() {},
      hideDraw() {
        cancelled = true;
      },
    },
  });
  const { api } = createInProcessPreloadApi(services);
  try {
    expect((await api.capture.start(start)).ok).toBe(true);
    await withRendererDom("http://localhost", async (dom) => {
      const hud = dom.createSlot("hud");
      await hud.render(
        createElement(DesktopApp, {
          api,
          initialView: parseRendererQueryOptions("?view=hud").view,
        }),
      );
      now += 125;
      const snap = hud.container.querySelector("button[aria-label=Snap]");
      if (!snap) throw new Error("Missing Snap");
      await dom.flush(() => {
        snap.dispatchEvent(
          new dom.window.MouseEvent("click", { bubbles: true }),
        );
      });
      await dom.waitFor(
        () => !!hud.container.querySelector("img"),
        "thumbnail",
      );
      await hud.unmount();
      const overlay = dom.createSlot("draw");
      await overlay.render(
        createElement(DesktopApp, {
          api,
          initialView: parseRendererQueryOptions("?view=draw-overlay").view,
        }),
      );
      await dom.flush(() => {
        dom.window.dispatchEvent(
          new dom.window.KeyboardEvent("keydown", { key: "Escape" }),
        );
      });
      expect(cancelled).toBe(true);
      await overlay.unmount();
      now += 100;
      expect(
        (
          await api.moments.addBookmark({
            category: "important",
            label: "Bookmark",
            offsetMs: 155,
          })
        ).ok,
      ).toBe(true);
      expect(
        (
          await api.moments.addActionMarker({
            actionText: "Follow up",
            offsetMs: 165,
          })
        ).ok,
      ).toBe(true);
      expect(
        (
          await api.moments.saveAnnotatedScreenshot({
            pngBase64,
            width: 1,
            height: 1,
            strokes,
            caption: "ABC",
            offsetMs: 175,
          })
        ).ok,
      ).toBe(true);
      const delayed = api.moments.captureScreenshot({
        includeDisplayId: "delayed",
        caption: "Just before seal",
      });
      expect(
        (await api.moments.addQuickNote({ text: "After", offsetMs: 110 })).ok,
      ).toBe(true);
      expect((await api.capture.stop()).ok).toBe(true);
      expect(
        (
          await services.metadata.replaceRecordingTranscript(
            recordingId,
            [
              {
                segmentId: "s",
                trackRole: "local_mic",
                startMs: 100,
                endMs: 120,
                text: "Synthetic segment",
                speakerLabel: "Speaker",
              },
            ],
            [],
          )
        ).ok,
      ).toBe(true);
      const app = dom.createSlot("workspace");
      await app.render(createElement(DesktopApp, { api }));
      await dom.waitFor(
        () => !!app.container.querySelector("[data-moment-id]"),
        "moment timeline",
      );
      const rows = Array.from(
        app.container.querySelectorAll("[data-moment-id],[data-segment-id]"),
      );
      expect(
        rows.map((row) => row.getAttribute("data-moment-kind") ?? "segment"),
      ).toEqual([
        "segment",
        "quick_note",
        "screenshot",
        "bookmark",
        "action_marker",
        "annotated_screenshot",
      ]);
      await dom.flush(async () => {
        pending.resolve();
        expect((await delayed).ok).toBe(false);
      });
      expect(app.container.textContent).not.toContain("Just before seal");
      await dom.flush(() => {
        rows[1]?.dispatchEvent(
          new dom.window.MouseEvent("click", { bubbles: true }),
        );
      });
      expect(
        app.container
          .querySelector("[data-component=playback-bar]")
          ?.getAttribute("data-current-ms"),
      ).toBe("110");
      await dom.flush(() => {
        rows[2]?.dispatchEvent(
          new dom.window.MouseEvent("click", { bubbles: true }),
        );
      });
      expect(
        Array.from(app.container.querySelectorAll("audio")).map(
          (a) => a.currentTime,
        ),
      ).toEqual([0.125, 0.125]);
      expect(
        app.container.querySelector("dialog img")?.getAttribute("src"),
      ).toMatch(/^cominutes-media:\/\/moment\/[a-f0-9]{64}\.png$/);
    });
  } finally {
    await services.capture.simulateCrashForTest();
    await services.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("an unsaved frame cannot be reused by a later session", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cm-frames-"));
  let shots = 0;
  const services = await createDesktopServices({
    userDataDir: dir,
    safeStorage,
    captureRunner: createSyntheticTestCaptureRunner(),
    screenSnapshotProvider: async () => ({
      png,
      width: 1,
      height: 1,
      sourceLabel: "Frame " + ++shots,
    }),
  });
  const { api } = createInProcessPreloadApi(services);
  try {
    expect((await api.capture.start(start)).ok).toBe(true);
    const first = await api.moments.captureScreenForDraw();
    if (!first.ok) throw new Error("Missing first frame");
    expect((await api.capture.stop()).ok).toBe(true);
    expect((await api.capture.start({ ...start, sessionId: "next" })).ok).toBe(
      true,
    );
    const next = await api.moments.captureScreenForDraw();
    expect(next.ok && next.value.sourceLabel).toBe("Frame 2");
    expect(
      (
        await api.moments.saveAnnotatedScreenshot({
          frameId: first.value.frameId,
          width: 1,
          height: 1,
          pngBase64,
          strokes,
        })
      ).ok,
    ).toBe(false);
  } finally {
    await services.capture.simulateCrashForTest();
    await services.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("PNG cleanup preserves shared moments and denies unreferenced media", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cm-cleanup-"));
  const services = await createDesktopServices({
    userDataDir: dir,
    safeStorage,
    captureRunner: createSyntheticTestCaptureRunner(),
    screenSnapshotProvider: async () => ({
      png,
      width: 1,
      height: 1,
      sourceLabel: "Display",
    }),
  });
  const { api } = createInProcessPreloadApi(services);
  try {
    expect((await api.capture.start(start)).ok).toBe(true);
    const id = createHash("sha256").update(png).digest("hex");
    const path = join(dir, "vault", "moments", id + ".png");
    const read = () =>
      handleMediaProtocolRequest(
        { url: "cominutes-media://moment/" + id + ".png" },
        services.blobStore,
        services.images,
      );
    const rejectInsert = async () => {
      expect(
        (
          await services.sql.exec(
            "CREATE TRIGGER reject_image BEFORE INSERT ON session_moments BEGIN SELECT RAISE(ABORT,'full'); END",
          )
        ).ok,
      ).toBe(true);
      expect((await api.moments.captureScreenshot({})).ok).toBe(false);
      expect((await services.sql.exec("DROP TRIGGER reject_image")).ok).toBe(
        true,
      );
    };
    await rejectInsert();
    expect(await Bun.file(path).exists()).toBe(false);
    const first = await api.moments.captureScreenshot({});
    if (!first.ok) throw new Error("Missing screenshot");
    await rejectInsert();
    expect((await read()).status).toBe(200);
    expect((await api.moments.deleteMoment(first.value.momentId)).ok).toBe(
      true,
    );
    expect(await Bun.file(path).exists()).toBe(false);
    expect((await services.images.put(png)).ok).toBe(true);
    expect((await read()).status).toBe(404);
    expect((await api.moments.captureScreenshot({})).ok).toBe(true);
    expect((await api.capture.stop()).ok).toBe(true);
    expect(
      (await api.capture.start({ ...start, sessionId: "shared" })).ok,
    ).toBe(true);
    expect((await api.moments.captureScreenshot({})).ok).toBe(true);
    expect(
      (await services.workspace.deleteRecording(recordingId, true)).ok,
    ).toBe(true);
    expect((await read()).status).toBe(200);
    expect((await api.capture.stop()).ok).toBe(true);
    expect(
      (await services.workspace.deleteRecording("capture:shared", true)).ok,
    ).toBe(true);
    expect(await Bun.file(path).exists()).toBe(false);
    expect((await read()).status).toBe(404);
  } finally {
    await services.capture.simulateCrashForTest();
    await services.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("late snapshots cannot follow a reused session ID even at the same timestamp", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cm-reuse-"));
  const pending = Promise.withResolvers<void>();
  const services = await createDesktopServices({
    userDataDir: dir,
    safeStorage,
    nowMs: () => 1000,
    captureRunner: createSyntheticTestCaptureRunner(() => 1000),
    screenSnapshotProvider: async () => {
      await pending.promise;
      return { png, width: 1, height: 1, sourceLabel: "Old display" };
    },
  });
  const { api } = createInProcessPreloadApi(services);
  try {
    expect((await api.capture.start(start)).ok).toBe(true);
    const late = api.moments.captureScreenshot({});
    expect((await api.capture.stop()).ok).toBe(true);
    expect(
      (await services.workspace.deleteRecording(recordingId, true)).ok,
    ).toBe(true);
    expect((await api.capture.start(start)).ok).toBe(true);
    pending.resolve();
    expect((await late).ok).toBe(false);
    expect(await api.moments.listMoments(recordingId)).toEqual({
      ok: true,
      value: [],
    });
    const id = createHash("sha256").update(png).digest("hex");
    expect(
      await Bun.file(join(dir, "vault", "moments", id + ".png")).exists(),
    ).toBe(false);
    expect((await api.capture.stop()).ok).toBe(true);
    expect(await api.moments.listMoments(recordingId)).toEqual({
      ok: true,
      value: [],
    });
  } finally {
    pending.resolve();
    await services.capture.simulateCrashForTest();
    await services.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("SQLite notes with 4097 emoji remain readable after sealing", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cm-note-unicode-"));
  const services = await createDesktopServices({
    userDataDir: dir,
    safeStorage,
    captureRunner: createSyntheticTestCaptureRunner(),
  });
  const { api } = createInProcessPreloadApi(services);
  try {
    const noteText = "😀".repeat(4097);
    expect((await api.capture.start(start)).ok).toBe(true);
    expect(
      (
        await services.sql.run(
          "INSERT INTO session_moments(moment_id,recording_id,offset_ms,created_at_ms,kind,note_text) VALUES ('note',?,0,0,'quick_note',?)",
          [recordingId, noteText],
        )
      ).ok,
    ).toBe(true);
    expect((await api.capture.stop()).ok).toBe(true);
    const moments = await services.metadata.listMoments(recordingId);
    if (!moments.ok) throw new Error(moments.error.message);
    expect(moments.value).toMatchObject([{ kind: "quick_note", noteText }]);
  } finally {
    await services.capture.simulateCrashForTest();
    await services.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("live notes count Unicode code points at the SQLite limit", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cm-note-limit-"));
  const services = await createDesktopServices({
    userDataDir: dir,
    safeStorage,
    captureRunner: createSyntheticTestCaptureRunner(),
  });
  const { api } = createInProcessPreloadApi(services);
  try {
    const text = "😀".repeat(8192);
    expect((await api.capture.start(start)).ok).toBe(true);
    expect((await api.moments.addQuickNote({ text })).ok).toBe(true);
    expect((await api.moments.addQuickNote({ text: text + "x" })).ok).toBe(
      false,
    );
    expect((await api.capture.stop()).ok).toBe(true);
    expect(
      (
        await services.sql.run("UPDATE recording_moments SET note_text=?", [
          text + "x",
        ])
      ).ok,
    ).toBe(false);
    expect(await services.metadata.listMoments(recordingId)).toMatchObject({
      ok: true,
      value: [{ noteText: text }],
    });
  } finally {
    await services.capture.simulateCrashForTest();
    await services.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("deletion and a fresh start remove stale staged moments", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cm-stale-"));
  const services = await createDesktopServices({
    userDataDir: dir,
    safeStorage,
    captureRunner: createSyntheticTestCaptureRunner(),
  });
  const { api } = createInProcessPreloadApi(services);
  const stage = () =>
    services.sql.run(
      "INSERT INTO session_moments(moment_id,recording_id,offset_ms,created_at_ms,kind,note_text) VALUES ('old',?,0,0,'quick_note','Old')",
      [recordingId],
    );
  try {
    expect((await stage()).ok).toBe(true);
    expect((await api.capture.start(start)).ok).toBe(true);
    expect(await api.moments.listMoments(recordingId)).toEqual({
      ok: true,
      value: [],
    });
    expect((await api.capture.stop()).ok).toBe(true);
    expect((await stage()).ok).toBe(true);
    expect(
      (await services.workspace.deleteRecording(recordingId, true)).ok,
    ).toBe(true);
    expect(await api.moments.listMoments(recordingId)).toEqual({
      ok: true,
      value: [],
    });
  } finally {
    await services.capture.simulateCrashForTest();
    await services.close();
    await rm(dir, { recursive: true, force: true });
  }
});

function launchForQuit(
  dir: string,
  timeoutMs: number,
  snapshot: Promise<void> = Promise.resolve(),
  onError: (message: string) => void = console.error,
  createServices: typeof createDesktopServices = (opts) =>
    createDesktopServices({
      ...opts,
      captureRunner: createSyntheticTestCaptureRunner(),
    }),
) {
  const quit = Promise.withResolvers<void>();
  const appQuit = jest.fn(() => quit.resolve());
  const listeners: Array<(e: { preventDefault(): void }) => void> = [];
  const boot = bootDesktopApp({
    app: {
      requestSingleInstanceLock: () => true,
      quit: appQuit,
      async whenReady() {},
      getPath: () => dir,
      on(
        event: "second-instance" | "before-quit",
        listener: (e: { preventDefault(): void }) => void,
      ) {
        if (event === "before-quit") listeners.push(listener);
      },
    },
    ipcMain: { handle() {} },
    safeStorage,
    resourcesPath: dir,
    rendererHtmlPath: "index.html",
    createMainWindow: () => ({
      isDestroyed: () => false,
      isMinimized: () => false,
      restore() {},
      focus() {},
      async loadFile() {},
      async loadURL() {},
      webContents: { isDestroyed: () => false, on() {}, send() {} },
    }),
    screenSnapshotProvider: async () => {
      await snapshot;
      return { png, width: 1, height: 1, sourceLabel: "Display" };
    },
    quitShutdownTimeoutMs: timeoutMs,
    onError,
    createServices,
  });
  return {
    boot,
    appQuit,
    quit: quit.promise,
    requestQuit() {
      let prevented = false;
      for (const listener of listeners)
        listener({
          preventDefault() {
            prevented = true;
          },
        });
      return prevented;
    },
  };
}

async function bootForQuit(
  dir: string,
  timeoutMs: number,
  snapshot?: Promise<void>,
  onError?: (message: string) => void,
) {
  const launch = launchForQuit(dir, timeoutMs, snapshot, onError);
  const boot = await launch.boot;
  if (boot.status !== "started") throw new Error("Boot failed");
  return { ...launch, services: boot.services };
}

async function expectNoUnhandledRejections(run: () => Promise<void>) {
  const rejections: unknown[] = [];
  const record = (cause: unknown) => rejections.push(cause);
  process.on("unhandledRejection", record);
  try {
    await run();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(rejections).toEqual([]);
  } finally {
    process.off("unhandledRejection", record);
  }
}

test.each(["active", "pending"])(
  "before-quit seals capture when moment pin cleanup fails (%s services)",
  async (phase) => {
    const dir = await mkdtemp(join(tmpdir(), "cm-quit-pins-"));
    const services = await createDesktopServices({
      userDataDir: dir,
      safeStorage,
      captureRunner: createSyntheticTestCaptureRunner(),
      screenSnapshotProvider: async () => ({
        png,
        width: 1,
        height: 1,
        sourceLabel: "Display",
      }),
    });
    const { api } = createInProcessPreloadApi(services);
    const errors: string[] = [];
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    try {
      expect((await api.capture.start(start)).ok).toBe(true);
      expect((await api.moments.captureScreenshot({})).ok).toBe(true);
      expect(
        (
          await services.sql.run(
            "CREATE TRIGGER fail_pin_cleanup BEFORE DELETE ON moment_pin_owners BEGIN SELECT RAISE(ABORT, 'synthetic pin failure'); END",
          )
        ).ok,
      ).toBe(true);
      const launch = launchForQuit(
        dir,
        2000,
        undefined,
        (message) => errors.push(message),
        async () => {
          entered.resolve();
          await release.promise;
          return services;
        },
      );
      await entered.promise;
      if (phase === "active") {
        release.resolve();
        expect((await launch.boot).status).toBe("started");
      }
      await expectNoUnhandledRejections(async () => {
        expect(launch.requestQuit()).toBe(true);
        release.resolve();
        await launch.quit;
        if (phase === "pending")
          expect((await launch.boot).status).toBe("quitting");
        expect(services.capture.getState().status).toBe("Sealed");
        expect(errors).toEqual([
          "[cominutes:desktop] moment shutdown on quit failed: synthetic pin failure",
        ]);
        expect(services.sql.journalMode()).toBe("closed");
        expect(launch.appQuit).toHaveBeenCalledTimes(1);
      });
    } finally {
      release.resolve();
      await services.capture.simulateCrashForTest();
      await services.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test.each(["resolve", "reject"])(
  "idle before-quit waits for a delayed vault close (%s)",
  async (outcome) => {
    const dir = await mkdtemp(join(tmpdir(), "cm-idle-close-"));
    const errors: string[] = [];
    const boot = await bootForQuit(dir, 2000, undefined, (message) =>
      errors.push(message),
    );
    const close = boot.services.close;
    const closed = Promise.withResolvers<void>();
    const delayed = spyOn(boot.services, "close").mockImplementation(
      async () => {
        await Bun.sleep(50);
        await close();
        closed.resolve();
        if (outcome === "reject") throw new Error("synthetic close failure");
      },
    );
    try {
      await expectNoUnhandledRejections(async () => {
        const prevented = boot.requestQuit();
        const repeated = boot.requestQuit();
        await closed.promise;
        expect(boot.appQuit).toHaveBeenCalledTimes(0);
        expect(prevented).toBe(true);
        expect(repeated).toBe(true);
        await boot.quit;
        expect(boot.services.sql.journalMode()).toBe("closed");
        expect(boot.appQuit).toHaveBeenCalledTimes(1);
        expect(boot.requestQuit()).toBe(false);
        expect(delayed).toHaveBeenCalledTimes(1);
        expect(errors).toEqual(
          outcome === "reject"
            ? [
                "[cominutes:desktop] vault close on quit failed: synthetic close failure",
              ]
            : [],
        );
      });
    } finally {
      delayed.mockRestore();
      await close();
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test("idle before-quit permits immediate native exit and logs shutdown rejections", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cm-idle-sync-"));
  const errors: string[] = [];
  const boot = await bootForQuit(dir, 2000, undefined, (message) =>
    errors.push(message),
  );
  const moments = spyOn(
    boot.services.moments,
    "shutdownForQuit",
  ).mockRejectedValue(new Error("moment failure"));
  const capture = spyOn(
    boot.services.capture,
    "shutdownForQuit",
  ).mockRejectedValue(new Error("capture failure"));
  try {
    await expectNoUnhandledRejections(async () => {
      expect(boot.requestQuit()).toBe(false);
      expect(boot.services.sql.journalMode()).toBe("closed");
      expect(boot.requestQuit()).toBe(false);
    });
    expect(boot.appQuit).toHaveBeenCalledTimes(0);
    expect(errors).toEqual([
      "[cominutes:desktop] moment shutdown on quit failed: moment failure",
      "[cominutes:desktop] capture shutdown on quit failed: capture failure",
    ]);
  } finally {
    moments.mockRestore();
    capture.mockRestore();
    await boot.services.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test.each(["resolve", "reject"])(
  "before-quit waits for async vault close and reports failures (%s)",
  async (outcome) => {
    const dir = await mkdtemp(join(tmpdir(), "cm-quit-close-"));
    const events: string[] = [];
    const boot = await bootForQuit(dir, 2000, undefined, (message) =>
      events.push(message),
    );
    const quit = boot.quit.then(() => events.push("quit"));
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const close = boot.services.close;
    const delayed = spyOn(boot.services, "close").mockImplementation(
      async () => {
        started.resolve();
        await release.promise;
        await close();
        events.push("closed");
        if (outcome === "reject") throw new Error("synthetic close failure");
      },
    );
    try {
      const { api } = createInProcessPreloadApi(boot.services);
      expect((await api.capture.start(start)).ok).toBe(true);
      expect(boot.requestQuit()).toBe(true);
      await started.promise;
      release.resolve();
      await quit;
      expect(events).toEqual(
        outcome === "reject"
          ? [
              "closed",
              "[cominutes:desktop] vault close on quit failed: synthetic close failure",
              "quit",
            ]
          : ["closed", "quit"],
      );
      expect(delayed).toHaveBeenCalledTimes(1);
    } finally {
      release.resolve();
      delayed.mockRestore();
      await boot.services.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
);

function pngChunk(type: string, payload: Buffer) {
  const chunk = Buffer.alloc(12 + payload.length);
  chunk.writeUInt32BE(payload.length);
  chunk.write(type, 4);
  payload.copy(chunk, 8);
  chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
  return chunk;
}
function taggedPng(index: number) {
  return Buffer.concat([
    png.subarray(0, 33),
    pngChunk("tEXt", Buffer.from("Tag\0" + index)),
    png.subarray(33),
  ]);
}

test("a paused startup sweep cannot remove a concurrent recording's PNG", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cm-sweep-"));
  const options = { userDataDir: dir, safeStorage };
  const writer = await createDesktopServices({
    ...options,
    captureRunner: createSyntheticTestCaptureRunner(),
  });
  const { api } = createInProcessPreloadApi(writer);
  const sql = createNodeSqliteAdapter(join(dir, "vault", "vault.sqlite"));
  const orphan = Promise.withResolvers<boolean>();
  const release = Promise.withResolvers<void>();
  const pause =
    (db: SqlExecutor, locked: boolean): SqlExecutor["get"] =>
    async (...args) => {
      const row = await db.get(...args);
      if (
        args[0].includes("image_blob_id") &&
        row.ok &&
        row.value === undefined
      ) {
        orphan.resolve(locked);
        await release.promise;
      }
      return row;
    };
  const reader: SqlAdapter = {
    ...sql,
    get: pause(sql, false),
    transaction: (fn) =>
      sql.transaction((tx) => fn({ ...tx, get: pause(tx, true) })),
  };
  try {
    const image = await writer.images.put(png);
    if (!image.ok) throw new Error(image.error);
    const opening = createDesktopServices({ ...options, sql: reader });
    const locked = await orphan.promise;
    const saving = (async () => {
      expect((await api.capture.start(start)).ok).toBe(true);
      return api.moments.saveAnnotatedScreenshot({
        pngBase64,
        width: 1,
        height: 1,
        strokes,
      });
    })();
    if (!locked) await saving;
    release.resolve();
    const second = await opening;
    await second.close();
    expect((await saving).ok).toBe(true);
    expect((await api.capture.stop()).ok).toBe(true);
    expect(await writer.metadata.listMoments(recordingId)).toMatchObject({
      ok: true,
      value: [{ imageBlobId: image.value }],
    });
    expect(await writer.images.read(image.value)).toEqual({
      ok: true,
      value: png,
    });
    expect(locked).toBe(true);
  } finally {
    release.resolve();
    sql.close();
    await writer.capture.simulateCrashForTest();
    await writer.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("opening a vault clears legacy image pins without an owner", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cm-legacy-pin-"));
  const options = { userDataDir: dir, safeStorage };
  let services = await createDesktopServices(options);
  try {
    const stored = await services.images.put(png);
    if (!stored.ok) throw new Error(stored.error);
    expect(
      await services.sql.run(
        "INSERT INTO moment_image_pins VALUES (?, 'pending', 'legacy', 1)",
        [stored.value],
      ),
    ).toEqual({ ok: true, value: { changes: 1 } });
    await services.close();
    services = await createDesktopServices(options);
    expect(await services.sql.all("SELECT * FROM moment_image_pins")).toEqual({
      ok: true,
      value: [],
    });
    expect(readdirSync(join(dir, "vault", "moments"))).toEqual([]);
  } finally {
    await services.close();
    await rm(dir, { recursive: true, force: true });
  }
});

function openScreenshotVault(dir: string) {
  return createDesktopServices({
    userDataDir: dir,
    safeStorage,
    captureRunner: createSyntheticTestCaptureRunner(),
    screenSnapshotProvider: async () => ({
      png,
      width: 1,
      height: 1,
      sourceLabel: "Display",
    }),
  });
}

async function sealScreenshot(services: DesktopRuntimeServices) {
  const { api } = createInProcessPreloadApi(services);
  expect((await api.capture.start(start)).ok).toBe(true);
  expect((await api.moments.captureScreenshot({})).ok).toBe(true);
  expect((await api.capture.stop()).ok).toBe(true);
}

function spawnMomentWriter(dir: string, mode: "block" | "kill") {
  return Bun.spawn(
    [
      process.execPath,
      join(import.meta.dir, "fixtures", "crash-moment-writer.ts"),
      dir,
      pngBase64,
      mode,
    ],
    { stdout: "pipe", stderr: "inherit" },
  );
}

async function pinnedSocket(sql: SqlExecutor) {
  const owner = await sql.get(
    "SELECT socket_path FROM moment_pin_owners JOIN moment_image_pins USING(owner_token)",
  );
  const path = owner.ok && owner.value?.["socket_path"];
  if (typeof path !== "string") throw new Error("Missing writer socket");
  return path;
}

test("deletion preserves the pin, PNG and socket of a blocked writer in another process", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cm-blocked-pin-"));
  const services = await openScreenshotVault(dir);
  try {
    await sealScreenshot(services);
    const id = createHash("sha256").update(png).digest("hex");
    const child = spawnMomentWriter(dir, "block");
    try {
      const signal = await child.stdout.getReader().read();
      expect(new TextDecoder().decode(signal.value)).toBe("published");
      const path = await pinnedSocket(services.sql);
      const deleted = await services.workspace.deleteRecording(
        recordingId,
        true,
      );
      const pins = await services.sql.all(
        "SELECT image_blob_id FROM moment_image_pins",
      );
      const socket = lstatSync(path, { throwIfNoEntry: false })?.isSocket();
      const image = await services.images.read(id);
      expect({
        deleted,
        pins,
        socket,
        image,
        exit: await child.exited,
      }).toEqual({
        deleted: { ok: true, value: { recordingId, deleted: true } },
        pins: { ok: true, value: [{ image_blob_id: id }] },
        socket: true,
        image: { ok: true, value: png },
        exit: 0,
      });
      expect(
        await services.metadata.listMoments("capture:interrupted"),
      ).toMatchObject({
        ok: true,
        value: [{ kind: "screenshot", imageBlobId: id }],
      });
    } finally {
      await child.exited;
    }
  } finally {
    await services.close();
    await rm(dir, { recursive: true, force: true });
  }
});

async function replaceWriterSocket(dir: string, sql: SqlExecutor) {
  const child = spawnMomentWriter(dir, "kill");
  await child.exited;
  expect(child.signalCode).toBe("SIGKILL");
  const path = await pinnedSocket(sql);
  await rm(path);
  return path;
}

test("an unexpected socket path cannot establish writer death", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cm-pin-path-"));
  const services = await openScreenshotVault(dir);
  try {
    const path = await replaceWriterSocket(dir, services.sql);
    const other = path + ".other";
    expect(
      (
        await services.sql.run("UPDATE moment_pin_owners SET socket_path=?", [
          other,
        ])
      ).ok,
    ).toBe(true);
    expect((await services.metadata.reclaimAbandonedPins()).ok).toBe(true);
    expect(await pinnedSocket(services.sql)).toBe(other);
  } finally {
    await services.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a symlink at the writer socket path preserves the pin until the path is gone", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cm-pin-link-"));
  const services = await openScreenshotVault(dir);
  try {
    const path = await replaceWriterSocket(dir, services.sql);
    await symlink(join(dir, "missing"), path);
    try {
      expect((await services.metadata.reclaimAbandonedPins()).ok).toBe(true);
      expect(lstatSync(path).isSymbolicLink()).toBe(true);
      expect(await pinnedSocket(services.sql)).toBe(path);
    } finally {
      await rm(path, { force: true });
    }
    expect((await services.metadata.reclaimAbandonedPins()).ok).toBe(true);
    expect(await services.sql.all("SELECT * FROM moment_image_pins")).toEqual({
      ok: true,
      value: [],
    });
  } finally {
    await services.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test.each([
  ["truncated", '{"ownerToken":"abc'],
  ["malformed", "not-json\n"],
  ["empty", ""],
  ["non-object", "null"],
  ["missing token", "{}"],
  ["wrong token type", '{"ownerToken":42}'],
  ["empty token", '{"ownerToken":""}'],
  ["blank token", '{"ownerToken":" "}'],
  ["duplicate token", '{"ownerToken":"expected","ownerToken":"other"}'],
  ["extra field", '{"ownerToken":"other-owner","extra":1}'],
  ["corrupt token", '{"ownerToken":"abc\uFFFD"}'],
  ["trailing data", '{"ownerToken":"other-owner"}\ninvalid'],
])(
  "writer reply at EOF (%s) is indeterminate and preserves the pending screenshot",
  async (_, reply) => {
    const dir = await mkdtemp(join(tmpdir(), "cm-pin-eof-"));
    const writer = await openScreenshotVault(dir);
    const server = createServer((socket) => socket.end(reply));
    try {
      const image = await writer.images.put(png);
      if (!image.ok) throw new Error(image.error);
      const id = image.value;
      expect((await writer.metadata.pinImage(id, "pending", 1)).ok).toBe(true);
      const path = await pinnedSocket(writer.sql);
      await rm(path);
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(path, resolve);
      });
      const status = await probeOwner(path, "expected");
      const collector = momentStorage(writer.sql, writer.images);
      expect((await collector.reclaimAbandonedPins()).ok).toBe(true);
      const pins = await writer.sql.all(
        "SELECT image_blob_id FROM moment_image_pins",
      );
      const socket = lstatSync(path, { throwIfNoEntry: false })?.isSocket();
      const stored = await writer.images.read(id);
      const saved = await writer.metadata.saveMoment(
        {
          kind: "screenshot",
          recordingId,
          momentId: "pending",
          imageBlobId: id,
          imageWidth: 1,
          imageHeight: 1,
          offsetMs: 0,
          createdAtMs: 1,
        },
        () => true,
      );
      expect({ status, pins, socket, stored, saved: saved.ok }).toEqual({
        status: "indeterminate",
        pins: { ok: true, value: [{ image_blob_id: id }] },
        socket: true,
        stored: { ok: true, value: png },
        saved: true,
      });
    } finally {
      server.close();
      await writer.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test("only a complete mismatched reply releases a writer pin", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cm-pin-reply-"));
  const services = await openScreenshotVault(dir);
  let complete = false;
  const server = createServer((socket) => {
    socket.on("error", () => socket.destroy());
    if (complete) socket.end('{"ownerToken":"other-owner"}\n');
    else socket.write('{"ownerToken":"diff');
  });
  try {
    const path = await replaceWriterSocket(dir, services.sql);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(path, resolve);
    });
    expect((await services.metadata.reclaimAbandonedPins()).ok).toBe(true);
    expect(await pinnedSocket(services.sql)).toBe(path);
    complete = true;
    expect(await probeOwner(path, "other-owner")).toBe("alive");
    expect(await probeOwner(path, "expected")).toBe("dead");
    expect((await services.metadata.reclaimAbandonedPins()).ok).toBe(true);
    expect(readdirSync(join(dir, "vault", "moments"))).toEqual([]);
    expect(await services.sql.all("SELECT * FROM moment_image_pins")).toEqual({
      ok: true,
      value: [],
    });
    expect(lstatSync(path, { throwIfNoEntry: false })).toBeUndefined();
  } finally {
    server.close();
    await services.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test.each(["reopen", "delete"])(
  "%s reclaims the pin of a killed writer that published an identical PNG",
  async (cleanup) => {
    const dir = await mkdtemp(join(tmpdir(), "cm-crash-pin-"));
    const open = () => openScreenshotVault(dir);
    let services = await open();
    try {
      await sealScreenshot(services);
      const id = createHash("sha256").update(png).digest("hex");
      const child = spawnMomentWriter(dir, "kill");
      await child.exited;
      expect(child.signalCode).toBe("SIGKILL");
      expect(
        await services.sql.all("SELECT image_blob_id FROM moment_image_pins"),
      ).toEqual({ ok: true, value: [{ image_blob_id: id }] });
      const path = await pinnedSocket(services.sql);
      expect(lstatSync(path).mode & 0o777).toBe(0o600);
      if (cleanup === "reopen") {
        await services.close();
        services = await open();
        expect(await services.images.read(id)).toEqual({
          ok: true,
          value: png,
        });
        expect(
          await services.sql.all("SELECT * FROM moment_image_pins"),
        ).toEqual({ ok: true, value: [] });
      }
      expect(
        await services.workspace.deleteRecording(recordingId, true),
      ).toEqual({ ok: true, value: { recordingId, deleted: true } });
      expect(await services.metadata.hasImage(id)).toEqual({
        ok: true,
        value: false,
      });
      expect({
        pins: await services.sql.all("SELECT * FROM moment_image_pins"),
        files: readdirSync(join(dir, "vault", "moments")),
      }).toEqual({ pins: { ok: true, value: [] }, files: [] });
      expect(lstatSync(path, { throwIfNoEntry: false })).toBeUndefined();
      await services.close();
      services = await open();
      expect(await services.sql.all("SELECT * FROM moment_pin_owners")).toEqual(
        { ok: true, value: [] },
      );
    } finally {
      await services.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test("deleting another recording keeps the PNG pinned by a pending save", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cm-pin-"));
  const options = { userDataDir: dir, safeStorage };
  const writer = await createDesktopServices({
    ...options,
    captureRunner: createSyntheticTestCaptureRunner(),
  });
  const { api } = createInProcessPreloadApi(writer);
  const second = await createDesktopServices(options);
  const drawing = { pngBase64, width: 1, height: 1, strokes };
  const published = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  try {
    expect((await api.capture.start(start)).ok).toBe(true);
    expect((await api.moments.saveAnnotatedScreenshot(drawing)).ok).toBe(true);
    expect((await api.capture.stop()).ok).toBe(true);
    expect((await api.capture.start({ ...start, sessionId: "new" })).ok).toBe(
      true,
    );
    const put = writer.images.put;
    const delayed = spyOn(writer.images, "put").mockImplementation(
      async (...args) => {
        const result = await put(...args);
        published.resolve();
        await release.promise;
        return result;
      },
    );
    const saving = api.moments.saveAnnotatedScreenshot(drawing);
    await published.promise;
    expect((await second.workspace.deleteRecording(recordingId, true)).ok).toBe(
      true,
    );
    const id = createHash("sha256").update(png).digest("hex");
    expect(await second.metadata.hasImage(id)).toEqual({
      ok: true,
      value: false,
    });
    expect(
      await second.sql.all("SELECT image_blob_id FROM moment_image_pins"),
    ).toEqual({
      ok: true,
      value: [{ image_blob_id: id }],
    });
    expect(await second.images.read(id)).toEqual({ ok: true, value: png });
    await second.close();
    release.resolve();
    expect((await saving).ok).toBe(true);
    delayed.mockRestore();
    expect((await api.capture.stop()).ok).toBe(true);
    expect(await writer.images.read(id)).toEqual({ ok: true, value: png });
    expect(await writer.sql.all("SELECT * FROM moment_image_pins")).toEqual({
      ok: true,
      value: [],
    });
  } finally {
    release.resolve();
    await second.close();
    await writer.capture.simulateCrashForTest();
    await writer.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("quit after the first unlink drains all 24 recording images before SQLite closes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cm-quit-delete-"));
  const folder = join(dir, "vault", "moments");
  const boot = await bootForQuit(dir, 2000);
  const { services } = boot;
  const { api } = createInProcessPreloadApi(services);
  try {
    expect((await api.capture.start(start)).ok).toBe(true);
    for (let index = 0; index < 24; index++)
      expect(
        (
          await api.moments.saveAnnotatedScreenshot({
            pngBase64: taggedPng(index).toString("base64"),
            width: 1,
            height: 1,
            strokes,
          })
        ).ok,
      ).toBe(true);
    expect((await api.capture.stop()).ok).toBe(true);
    expect(readdirSync(folder)).toHaveLength(24);
    let prevented = false;
    const transaction = services.sql.transaction;
    const trigger = spyOn(services.sql, "transaction").mockImplementation(
      (fn) => {
        if (readdirSync(folder).length === 23) prevented = boot.requestQuit();
        return transaction(fn);
      },
    );
    const deleted = await services.vault.deleteRecording(recordingId, {
      deletedAtMs: Date.now(),
    });
    trigger.mockRestore();
    expect(deleted).toMatchObject({ ok: true });
    expect(prevented).toBe(true);
    await boot.quit;
    expect(services.sql.journalMode()).toBe("closed");
    expect(readdirSync(folder)).toEqual([]);
    const reopened = await createDesktopServices({
      userDataDir: dir,
      safeStorage,
    });
    try {
      expect(await reopened.metadata.listMoments(recordingId)).toEqual({
        ok: true,
        value: [],
      });
      expect(readdirSync(folder)).toEqual([]);
    } finally {
      await reopened.close();
    }
  } finally {
    await services.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("open removes orphan PNGs and keeps staged and sealed images", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cm-open-images-"));
  const open = () =>
    createDesktopServices({
      userDataDir: dir,
      safeStorage,
      captureRunner: createSyntheticTestCaptureRunner(),
    });
  let services = await open();
  try {
    const { api } = createInProcessPreloadApi(services);
    const save = async (index: number) => {
      const bytes = taggedPng(index);
      expect(
        (
          await api.moments.saveAnnotatedScreenshot({
            pngBase64: bytes.toString("base64"),
            width: 1,
            height: 1,
            strokes,
          })
        ).ok,
      ).toBe(true);
      return createHash("sha256").update(bytes).digest("hex") + ".png";
    };
    expect((await api.capture.start(start)).ok).toBe(true);
    const sealed = await save(1);
    expect((await api.capture.stop()).ok).toBe(true);
    expect(
      (await api.capture.start({ ...start, sessionId: "staged" })).ok,
    ).toBe(true);
    const staged = await save(2);
    expect((await services.images.put(taggedPng(3))).ok).toBe(true);
    const concurrent = await open();
    await concurrent.close();
    expect(readdirSync(join(dir, "vault", "moments"))).toHaveLength(3);
    await services.capture.simulateCrashForTest();
    await services.close();
    services = await open();
    expect(readdirSync(join(dir, "vault", "moments")).sort()).toEqual(
      [sealed, staged].sort(),
    );
  } finally {
    await services.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("closing the vault cancels publication before it can write to closed SQLite", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cm-close-png-"));
  const { services } = await bootForQuit(dir, 25);
  const { api } = createInProcessPreloadApi(services);
  const published = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const put = services.images.put;
  const delayed = spyOn(services.images, "put").mockImplementation(
    async (...args) => {
      const image = await put(...args);
      published.resolve();
      await release.promise;
      return image;
    },
  );
  try {
    expect((await api.capture.start(start)).ok).toBe(true);
    const old = api.moments.captureScreenshot({});
    await published.promise;
    await services.close();
    const transaction = spyOn(services.sql, "transaction");
    const get = spyOn(services.sql, "get");
    release.resolve();
    expect((await old).ok).toBe(false);
    expect(transaction).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
  } finally {
    release.resolve();
    delayed.mockRestore();
    await services.capture.simulateCrashForTest();
    await services.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("a late publication cannot remove an identical PNG sealed after quit", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cm-late-png-"));
  const boot = await bootForQuit(dir, 25);
  const { services } = boot;
  const { api } = createInProcessPreloadApi(services);
  const published = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const put = services.images.put;
  const delayed = spyOn(services.images, "put").mockImplementation(
    async (...args) => {
      const image = await put(...args);
      published.resolve();
      await Promise.all([Bun.sleep(250), release.promise]);
      return image;
    },
  );
  const drawing = { pngBase64, width: 1, height: 1, strokes };
  try {
    expect((await api.capture.start(start)).ok).toBe(true);
    const old = api.moments.saveAnnotatedScreenshot(drawing);
    await published.promise;
    expect((await api.capture.stop()).ok).toBe(true);
    expect(boot.requestQuit()).toBe(true);
    await boot.quit;
    expect(services.sql.journalMode()).toBe("closed");
    const get = spyOn(services.sql, "get");
    const run = spyOn(services.sql, "run");
    const transaction = spyOn(services.sql, "transaction");
    const reopened = await createDesktopServices({
      userDataDir: dir,
      safeStorage,
      captureRunner: createSyntheticTestCaptureRunner(),
    });
    try {
      const next = createInProcessPreloadApi(reopened).api;
      expect(
        (await next.capture.start({ ...start, sessionId: "next" })).ok,
      ).toBe(true);
      expect((await next.moments.saveAnnotatedScreenshot(drawing)).ok).toBe(
        true,
      );
      expect((await next.capture.stop()).ok).toBe(true);
      release.resolve();
      expect((await old).ok).toBe(false);
      expect(get).not.toHaveBeenCalled();
      expect(run).not.toHaveBeenCalled();
      expect(transaction).not.toHaveBeenCalled();
      const id = createHash("sha256").update(png).digest("hex");
      expect(await reopened.metadata.listMoments("capture:next")).toMatchObject(
        {
          ok: true,
          value: [{ imageBlobId: id }],
        },
      );
      expect(await reopened.images.read(id)).toEqual({ ok: true, value: png });
    } finally {
      await reopened.close();
    }
  } finally {
    release.resolve();
    delayed.mockRestore();
    await services.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test.each(["new", "shared", "persistence"])(
  "quit limits a slow annotated image save to 25 ms (%s)",
  async (mode) => {
    const dir = await mkdtemp(join(tmpdir(), "cm-quit-save-"));
    const boot = await bootForQuit(dir, 25);
    const { services } = boot;
    const { api } = createInProcessPreloadApi(services);
    const published = Promise.withResolvers<void>();
    const put = services.images.put;
    const drawing = { pngBase64, width: 1, height: 1, strokes };
    try {
      expect((await api.capture.start(start)).ok).toBe(true);
      if (mode === "shared")
        expect((await api.moments.saveAnnotatedScreenshot(drawing)).ok).toBe(
          true,
        );
      const saveMoment = services.metadata.saveMoment;
      const slow =
        mode === "persistence"
          ? spyOn(services.metadata, "saveMoment").mockImplementation(
              async (...args) => {
                published.resolve();
                await Bun.sleep(250);
                return saveMoment(...args);
              },
            )
          : spyOn(services.images, "put").mockImplementation(
              async (...args) => {
                const image = await put(...args);
                published.resolve();
                await Bun.sleep(250);
                return image;
              },
            );
      const saving = api.moments.saveAnnotatedScreenshot(drawing);
      await published.promise;
      expect((await api.capture.stop()).ok).toBe(true);
      const started = performance.now();
      expect(boot.requestQuit()).toBe(true);
      await boot.quit;
      const elapsed = performance.now() - started;
      expect(services.sql.journalMode()).toBe("closed");
      const get = spyOn(services.sql, "get");
      const transaction = spyOn(services.sql, "transaction");
      expect((await saving).ok).toBe(false);
      slow.mockRestore();
      expect(elapsed).toBeLessThan(150);
      expect(get).not.toHaveBeenCalled();
      expect(transaction).not.toHaveBeenCalled();
      const count = mode === "shared" ? 1 : 0;
      expect(readdirSync(join(dir, "vault", "moments"))).toHaveLength(1);
      const reopened = await createDesktopServices({
        userDataDir: dir,
        safeStorage,
      });
      try {
        const moments = await reopened.metadata.listMoments(recordingId);
        expect(moments.ok && moments.value.length).toBe(count);
        expect(
          await reopened.sql.all("SELECT * FROM moment_image_pins"),
        ).toEqual({ ok: true, value: [] });
        expect(readdirSync(join(dir, "vault", "moments"))).toHaveLength(count);
      } finally {
        await reopened.close();
      }
    } finally {
      await services.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test.each(["finish", "timeout"])(
  "quit drains a pending snapshot before SQLite closes (%s)",
  async (mode) => {
    const dir = await mkdtemp(join(tmpdir(), "cm-quit-image-"));
    const pending = Promise.withResolvers<void>();
    const boot = await bootForQuit(
      dir,
      mode === "timeout" ? 25 : 2000,
      pending.promise,
    );
    const { api } = createInProcessPreloadApi(boot.services);
    try {
      expect((await api.capture.start(start)).ok).toBe(true);
      const shot = api.moments.captureScreenshot({});
      if (mode === "timeout") expect((await api.capture.stop()).ok).toBe(true);
      const prevented = boot.requestQuit();
      expect(prevented).toBe(true);
      if (mode === "finish") pending.resolve();
      await boot.quit;
      expect(boot.services.sql.journalMode()).toBe("closed");
      expect((await shot).ok).toBe(mode === "finish");
      pending.resolve();
      const reopened = await createDesktopServices({
        userDataDir: dir,
        safeStorage,
      });
      try {
        const moments = await reopened.metadata.listMoments(recordingId);
        expect(moments.ok && moments.value.length).toBe(
          mode === "finish" ? 1 : 0,
        );
        const id = createHash("sha256").update(png).digest("hex");
        expect(
          await Bun.file(join(dir, "vault", "moments", id + ".png")).exists(),
        ).toBe(mode === "finish");
      } finally {
        await reopened.close();
      }
    } finally {
      pending.resolve();
      await boot.services.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
);

function pngHeader(color: number, depth: number, interlace = 0, size = 1) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size);
  header.writeUInt32BE(size, 4);
  header.set([depth, color, 0, 0, interlace], 8);
  return pngChunk("IHDR", header);
}
function syntheticPng(...chunks: Buffer[]) {
  return Buffer.concat([
    png.subarray(0, 8),
    ...chunks,
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}
const rgba = pngHeader(6, 8);
const compressed = deflateSync(Buffer.from([0, 10, 20, 30, 255]));
const pixels = pngChunk("IDAT", compressed);
const firstData = pngChunk("IDAT", compressed.subarray(0, 2));
const lastData = pngChunk("IDAT", compressed.subarray(2));
const palette = pngChunk("PLTE", Buffer.from([10, 20, 30]));
const rowData = (length: number) =>
  pngChunk("IDAT", deflateSync(Buffer.alloc(length)));

const compressedText = deflateSync(Buffer.from("sample"));
const grayscale = pngHeader(0, 1);

test("PNG text and samples accept valid values at the format limits", () => {
  expect(
    validPng(
      syntheticPng(
        grayscale,
        pngChunk("tRNS", Buffer.from([0, 1])),
        pngChunk("bKGD", Buffer.from([0, 1])),
        pngChunk("tEXt", Buffer.from("A\0")),
        rowData(2),
        pngChunk("tEXt", Buffer.from("ÿ".repeat(79) + "\0Text", "latin1")),
        pngChunk(
          "zTXt",
          Buffer.concat([Buffer.from("Note\0\0"), compressedText]),
        ),
        pngChunk("iTXt", Buffer.from("Title\0\0\0en-GB\0Title\0Text")),
        pngChunk(
          "iTXt",
          Buffer.concat([Buffer.from("Note\0\x01\0\0\0"), compressedText]),
        ),
      ),
    ),
  ).toBe(true);
  expect(
    validPng(
      syntheticPng(
        pngHeader(2, 16),
        pngChunk("tRNS", Buffer.alloc(6, 255)),
        rowData(7),
      ),
    ),
  ).toBe(true);
});

test.each([
  ["tEXt", "Bad  key\0value"],
  ["tEXt", "A".repeat(80) + "\0value"],
  ["tEXt", "No separator"],
  ["tEXt", "Key\0value\0"],
  ["zTXt", "Key\0\0broken"],
  ["iTXt", "Key\0\x02\0\0\0text"],
  ["iTXt", "Key\0\0\x01\0\0text"],
  ["iTXt", "Key\0\0\0en"],
  ["iTXt", "Key\0\0\0en\0Title"],
  ["iTXt", "Key\0\x01\0en\0Title\0broken"],
] satisfies [string, string][])(
  "PNG rejects malformed %s text %j",
  (type, data) => {
    expect(
      validPng(syntheticPng(rgba, pngChunk(type, Buffer.from(data)), pixels)),
    ).toBe(false);
  },
);

test.each([
  [
    "1-bit tRNS sample 2",
    syntheticPng(grayscale, pngChunk("tRNS", Buffer.from([0, 2])), rowData(2)),
  ],
  [
    "1-bit bKGD sample 2",
    syntheticPng(grayscale, pngChunk("bKGD", Buffer.from([0, 2])), rowData(2)),
  ],
  ["empty tEXt", syntheticPng(rgba, pngChunk("tEXt", Buffer.alloc(0)), pixels)],
  [
    "zTXt method 1",
    syntheticPng(
      rgba,
      pngChunk(
        "zTXt",
        Buffer.concat([Buffer.from("Key\0\x01"), compressedText]),
      ),
      pixels,
    ),
  ],
  [
    "RGB tRNS blue sample 256",
    syntheticPng(
      pngHeader(2, 8),
      pngChunk("tRNS", Buffer.from([0, 0, 0, 0, 1, 0])),
      rowData(4),
    ),
  ],
  [
    "RGBA bKGD green sample 256",
    syntheticPng(
      rgba,
      pngChunk("bKGD", Buffer.from([0, 0, 1, 0, 0, 0])),
      pixels,
    ),
  ],
  [
    "gray alpha bKGD sample 256",
    syntheticPng(
      pngHeader(4, 8),
      pngChunk("bKGD", Buffer.from([1, 0])),
      rowData(3),
    ),
  ],
  [
    "out-of-range palette index",
    syntheticPng(
      pngHeader(3, 1),
      palette,
      pngChunk("IDAT", deflateSync(Buffer.from([0, 128]))),
    ),
  ],
  [
    "tRNS on RGBA",
    syntheticPng(rgba, pngChunk("tRNS", Buffer.alloc(6)), pixels),
  ],
  [
    "tRNS on grayscale with alpha",
    syntheticPng(
      pngHeader(4, 8),
      pngChunk("tRNS", Buffer.alloc(2)),
      rowData(3),
    ),
  ],
  ["empty gAMA", syntheticPng(rgba, pngChunk("gAMA", Buffer.alloc(0)), pixels)],
  [
    "gAMA after IDAT",
    syntheticPng(rgba, pixels, pngChunk("gAMA", Buffer.from([0, 0, 0, 1]))),
  ],
  [
    "bKGD after IDAT",
    syntheticPng(rgba, pixels, pngChunk("bKGD", Buffer.alloc(6))),
  ],
  ["invalid depth", syntheticPng(pngHeader(6, 3), pixels)],
  [
    "corrupt compressed data",
    syntheticPng(rgba, pngChunk("IDAT", Buffer.from([1, 2, 3]))),
  ],
  [
    "unknown critical chunk",
    syntheticPng(rgba, pngChunk("ABCD", Buffer.alloc(0)), pixels),
  ],
  [
    "split data stream",
    syntheticPng(
      rgba,
      firstData,
      pngChunk("tEXt", Buffer.from("Tag\0abc")),
      lastData,
    ),
  ],
] satisfies [string, Buffer][])(
  "reject %s with valid CRCs before storage",
  async (_, bytes) => {
    const dir = await mkdtemp(join(tmpdir(), "cm-structure-"));
    try {
      expect(await createMomentBlobStore(dir).put(bytes)).toEqual({
        ok: false,
        error: "invalid-png",
      });
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);

test("PNG validation checks palettes, scanline lengths and filters for each Adam7 pass", () => {
  const indexed = pngHeader(3, 1);
  const interlaced = pngHeader(6, 8, 1, 8);
  const passes = Buffer.concat(
    [1, 1, 2, 2, 2, 4, 4, 4, 4, 4, 4, 8, 8, 8, 8].map((width) =>
      Buffer.concat([Buffer.from([4]), Buffer.alloc(width * 4, 255)]),
    ),
  );
  const adam = pngChunk("IDAT", deflateSync(passes));
  for (const bytes of [
    syntheticPng(indexed, palette, rowData(2)),
    syntheticPng(pngHeader(2, 8), rowData(4)),
    syntheticPng(rgba, firstData, lastData),
    syntheticPng(interlaced, adam),
    syntheticPng(pngHeader(0, 1, 1), rowData(2)),
    syntheticPng(pngHeader(4, 16), rowData(5)),
  ])
    expect(validPng(bytes)).toBe(true);
  passes[passes.length - 33] = 5;
  for (const bytes of [
    syntheticPng(indexed, rowData(2)),
    syntheticPng(indexed, pngChunk("PLTE", Buffer.alloc(9)), rowData(2)),
    syntheticPng(rgba, palette, palette, pixels),
    syntheticPng(rgba, pixels, palette),
    syntheticPng(pngHeader(0, 8), palette, rowData(2)),
    syntheticPng(rgba, rowData(4)),
    syntheticPng(rgba, rowData(6)),
    syntheticPng(rgba, rowData(1024 * 1024)),
    syntheticPng(interlaced, pngChunk("IDAT", deflateSync(passes))),
    syntheticPng(
      rgba,
      pngChunk("IDAT", Buffer.concat([compressed, compressed])),
    ),
    syntheticPng(pngHeader(6, 8, 2), pixels),
    syntheticPng(pngHeader(6, 16, 0, 4096), pixels),
  ])
    expect(validPng(bytes)).toBe(false);
});

test("indexed PNGs check all packed samples and ignore padding in each Adam7 pass", () => {
  const data = (...bytes: number[]) =>
    pngChunk("IDAT", deflateSync(Buffer.from(bytes)));
  const alpha = pngChunk("tRNS", Buffer.from([255]));
  for (const depth of [1, 2, 4, 8]) {
    const indexed = pngHeader(3, depth, 0, 2);
    const padding = 255 >> (depth * 2);
    const bad = 1 << Math.max(0, 8 - depth * 2);
    const rows = (last: number) =>
      depth === 8 ? data(0, 0, 0, 0, 0, last) : data(0, 0, 0, last);
    expect(validPng(syntheticPng(indexed, palette, alpha, rows(padding)))).toBe(
      true,
    );
    expect(validPng(syntheticPng(indexed, palette, alpha, rows(bad)))).toBe(
      false,
    );
  }
  const adam = pngHeader(3, 8, 1, 2);
  const two = pngChunk("PLTE", Buffer.alloc(6));
  expect(validPng(syntheticPng(adam, two, data(0, 1, 2, 1, 4, 1, 255)))).toBe(
    true,
  );
  expect(validPng(syntheticPng(adam, two, data(0, 1, 2, 1, 4, 1, 1)))).toBe(
    false,
  );
});

test.each([
  [0, 1, 1],
  [1, 1, 0],
  [2, 0, 0],
  [3, 1, 0],
  [4, 0, 0],
] satisfies [number, number, number][])(
  "indexed PNGs validate reconstructed filter %d samples",
  (filter, first, validLast) => {
    const indexed = pngHeader(3, 8, 0, 2);
    const two = pngChunk("PLTE", Buffer.alloc(6));
    const check = (last: number) => {
      const data = deflateSync(Buffer.from([0, 1, 1, filter, first, last]));
      return validPng(syntheticPng(indexed, two, pngChunk("IDAT", data)));
    };
    expect(check(validLast)).toBe(true);
    expect(check(validLast + 1)).toBe(false);
  },
);

test.each([
  ["B", true],
  ["A", false],
] satisfies [string, boolean][])(
  "RGBA PNG accepts a second sPLT after palette A only for a distinct name (%s)",
  (name, accepted) => {
    const first = pngChunk("sPLT", Buffer.from([65, 0, 8, 0, 0, 0, 255, 0, 1]));
    const second = pngChunk(
      "sPLT",
      Buffer.from([name.charCodeAt(0), 0, 8, 255, 0, 0, 255, 0, 1]),
    );
    expect(validPng(syntheticPng(rgba, first, second, pixels))).toBe(accepted);
    expect(validPng(syntheticPng(rgba, first, pixels, second))).toBe(false);
  },
);

test("PNG ancillary chunks follow their position, size and value rules", () => {
  const chunk = (type: string, ...bytes: number[]) =>
    pngChunk(type, Buffer.from(bytes));
  const rgb = pngHeader(2, 8);
  const indexed = pngHeader(3, 2);
  const profile = pngChunk(
    "iCCP",
    Buffer.concat([
      Buffer.from("Profile\0\0"),
      deflateSync(Buffer.from("sample")),
    ]),
  );
  const time = chunk("tIME", 7, 235, 12, 31, 23, 59, 60);
  const gamma = chunk("gAMA", 0, 0, 0, 1);
  const background = pngChunk("bKGD", Buffer.alloc(6));
  const alpha = chunk("tRNS", 0);
  const hist = chunk("hIST", 0, 1);
  const significant = chunk("sBIT", 8, 8, 8);
  const suggested = chunk("sPLT", 65, 0, 8, 0, 0, 0, 0, 0, 0);
  const density = pngChunk("pHYs", Buffer.alloc(9));
  const chroma = pngChunk("cHRM", Buffer.alloc(32));
  const intent = chunk("sRGB", 3);
  for (const bytes of [
    syntheticPng(
      indexed,
      chroma,
      gamma,
      significant,
      intent,
      palette,
      alpha,
      hist,
      chunk("bKGD", 0),
      density,
      suggested,
      rowData(2),
      time,
    ),
    syntheticPng(
      rgb,
      profile,
      background,
      pngChunk("tRNS", Buffer.alloc(6)),
      rowData(4),
    ),
    syntheticPng(
      pngHeader(0, 8),
      chunk("sBIT", 8),
      chunk("tRNS", 0, 1),
      chunk("bKGD", 0, 2),
      rowData(2),
    ),
    syntheticPng(rgba, chunk("sBIT", 8, 8, 8, 8), pixels, time),
  ])
    expect(validPng(bytes)).toBe(true);
  for (const metadata of [
    chroma,
    gamma,
    significant,
    profile,
    intent,
    density,
    suggested,
    time,
  ]) {
    expect(
      validPng(syntheticPng(indexed, metadata, metadata, palette, rowData(2))),
    ).toBe(false);
  }
  for (const metadata of [chunk("bKGD", 0), hist, alpha])
    expect(
      validPng(syntheticPng(indexed, palette, metadata, metadata, rowData(2))),
    ).toBe(false);
  for (const metadata of [
    chunk("cHRM", 1),
    chunk("gAMA", 0, 0, 0, 0),
    chunk("iCCP", 0, 0, 1),
    chunk("iCCP", 65, 0, 0, 1),
    chunk("sBIT", 0, 1, 1),
    chunk("sBIT", 1, 9, 1),
    chunk("sBIT", 8),
    chunk("sRGB", 4),
    chunk("pHYs", 0, 0, 0, 0, 0, 0, 0, 0, 2),
    chunk("sPLT", 65, 0, 8, 1),
    chunk("sPLT", 32, 0, 8, 0, 0, 0, 0, 0, 0),
    chunk("tIME", 7, 235, 13, 1, 0, 0, 0),
    chunk("tIME", 7, 235, 1, 1, 24, 0, 0),
    chunk("tIME", 7, 235, 1, 1, 0, 0, 61),
    alpha,
    hist,
    chunk("bKGD", 0),
  ])
    expect(validPng(syntheticPng(indexed, metadata, palette, rowData(2)))).toBe(
      false,
    );
  for (const metadata of [
    chroma,
    gamma,
    profile,
    significant,
    intent,
    chunk("bKGD", 1),
    chunk("tRNS"),
    chunk("tRNS", 0, 1),
    chunk("hIST", 0),
  ])
    expect(validPng(syntheticPng(indexed, palette, metadata, rowData(2)))).toBe(
      false,
    );
  for (const metadata of [density, suggested, hist, alpha])
    expect(validPng(syntheticPng(indexed, palette, rowData(2), metadata))).toBe(
      false,
    );
});

test("PNG storage rejects truncated or corrupt chunks on publication and verified reads", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cm-png-"));
  const images = createMomentBlobStore(dir);
  try {
    expect((await images.put(png)).ok).toBe(true);
    const header = png.subarray(0, 33);
    const end = png.subarray(-12);
    const badLength = Buffer.from(png);
    badLength.writeUInt32BE(0xffffffff, 33);
    const badCrc = Buffer.from(png);
    badCrc.writeUInt32BE(0, 29);
    const badData = Buffer.from(png);
    badData.writeUInt32BE(0, 41);
    for (const bytes of [
      header,
      png.subarray(0, -1),
      png.subarray(0, -12),
      Buffer.concat([header, end]),
      Buffer.concat([
        header,
        Buffer.from("000000004944415435af061e", "hex"),
        end,
      ]),
      Buffer.concat([header, png.subarray(8)]),
      Buffer.concat([png, end]),
      badLength,
      badCrc,
      badData,
    ]) {
      expect(await images.put(bytes)).toEqual({
        ok: false,
        error: "invalid-png",
      });
      const id = createHash("sha256").update(bytes).digest("hex");
      await writeFile(join(dir, "moments", id + ".png"), bytes);
      expect(await images.read(id)).toEqual({ ok: false, error: "integrity" });
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the HUD keeps workspace errors visible beside an open Note until dismissed", async () => {
  const demo = createDemoPreloadApi();
  const sizes: string[] = [];
  const api: typeof demo = {
    ...demo,
    window: {
      ...demo.window,
      async openWorkspace() {
        throw new Error("IPC disconnected");
      },
    },
    hud: {
      ...demo.hud,
      async resizeHud(size) {
        sizes.push(size);
        return { ok: true, value: undefined };
      },
    },
  };
  await withRendererDom("http://localhost", async (dom) => {
    const hud = dom.createSlot("hud");
    await hud.render(createElement(RecordingHudView, { api }));
    const click = async (label: string) =>
      dom.flush(() => {
        const button = Array.from(
          hud.container.querySelectorAll("button"),
        ).find(
          (b) =>
            b.getAttribute("aria-label") === label || b.textContent === label,
        );
        if (!button) throw new Error("Missing " + label);
        button.click();
      });
    await click("Note");
    const editor = hud.container.querySelector('input[aria-label="Note"]');
    if (!editor) throw new Error("Missing editor");
    jest.useFakeTimers();
    try {
      await click("Open Workspace");
      const alert = () =>
        hud.container.querySelector('[role="alert"]')?.textContent;
      expect(hud.container.textContent).toContain("Could not open workspace");
      expect(alert()).toContain("Could not open workspace");
      expect(sizes.at(-1)).toBe("panelWithStatus");
      await dom.flush(() => {
        jest.advanceTimersByTime(3100);
      });
      expect(alert()).toContain("Could not open workspace");
      await click("Dismiss error");
      expect(alert()).toBeUndefined();
      expect(sizes.at(-1)).toBe("expanded");
      expect(hud.container.querySelector('input[aria-label="Note"]')).toBe(
        editor,
      );
    } finally {
      jest.useRealTimers();
    }
  });
});

test("renderer reports rejected IPC calls in the HUD, drawing overlay and lightbox", async () => {
  const demo = createDemoPreloadApi();
  const reject = async (): Promise<never> => {
    throw new Error("IPC disconnected");
  };
  const api = {
    ...demo,
    capture: { ...demo.capture, getState: reject },
    window: { ...demo.window, openWorkspace: reject },
    hud: { ...demo.hud, resizeHud: reject, closeDrawOverlay: reject },
    moments: {
      ...demo.moments,
      captureScreenForDraw: reject,
      copyMomentImage: reject,
    },
  };
  await withRendererDom("http://localhost", async (dom) => {
    const hud = dom.createSlot("hud");
    await hud.render(createElement(RecordingHudView, { api }));
    const initial = hud.container.textContent;
    await dom.flush(() => {
      hud.container
        .querySelector('button[aria-label="Open Workspace"]')
        ?.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
    });
    const afterOpen = hud.container.textContent;
    const draw = dom.createSlot("draw");
    await draw.render(createElement(ScreenDrawOverlay, { api }));
    const afterCapture = draw.container.textContent;
    await dom.flush(() => {
      dom.window.dispatchEvent(
        new dom.window.KeyboardEvent("keydown", { key: "Escape" }),
      );
    });
    const timeline = dom.createSlot("timeline");
    await timeline.render(
      createElement(MomentTimeline, {
        api,
        lines: [],
        moments: [
          {
            kind: "screenshot",
            momentId: "m",
            recordingId,
            offsetMs: 1,
            createdAtMs: 2,
            imageBlobId: "a".repeat(64),
            imageWidth: 1,
            imageHeight: 1,
          },
        ],
        currentTimeMs: 0,
        onSeek() {},
        onSpeaker() {},
      }),
    );
    await dom.flush(() => {
      timeline.container
        .querySelector("[data-moment-id]")
        ?.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
    });
    await dom.flush(() => {
      Array.from(timeline.container.querySelectorAll("dialog button"))
        .find((b) => b.textContent === "Copy image")
        ?.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
    });
    expect(initial).toContain("Could not load recording state");
    expect(initial).toContain("Could not resize recording controls");
    expect(afterOpen).toContain("Could not open workspace");
    expect(afterCapture).toContain("Could not capture screen");
    expect(draw.container.textContent).toContain("Could not close drawing");
    expect(timeline.container.textContent).toContain("Copy failed");
  });
});

test("annotations reject oversized and noncanonical base64 before decoding", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cm-size-"));
  const services = await createDesktopServices({
    userDataDir: dir,
    safeStorage,
    captureRunner: createSyntheticTestCaptureRunner(),
  });
  const { api } = createInProcessPreloadApi(services);
  try {
    expect((await api.capture.start(start)).ok).toBe(true);
    const block = "A".repeat(22369620);
    const probe = spyOn(Buffer, "from");
    const save = (pngBase64: string) =>
      api.moments.saveAnnotatedScreenshot({
        pngBase64,
        width: 1,
        height: 1,
        strokes,
      });
    try {
      for (const payload of [
        block + "AAAA",
        block + "AAA=",
        "AB==",
        "AAB=",
        "AAA\n",
        "AA==AA==",
        "AAA",
        "_AAA",
      ]) {
        probe.mockClear();
        expect((await save(payload)).ok).toBe(false);
        expect(probe.mock.calls.some(([value]) => value === payload)).toBe(
          false,
        );
      }
      probe.mockClear();
      const limit = block + "AA==";
      expect((await save(limit)).ok).toBe(false);
      expect(probe.mock.calls.some(([value]) => value === limit)).toBe(true);
    } finally {
      probe.mockRestore();
    }
  } finally {
    await services.capture.simulateCrashForTest();
    await services.close();
    await rm(dir, { recursive: true, force: true });
  }
});
