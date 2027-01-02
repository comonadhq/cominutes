import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement } from "react";
import { createSyntheticTestCaptureRunner } from "../apps/desktop/src/capture";
import {
  momentImageId,
  validPng,
} from "../apps/desktop/src/capture/screen-snapshot";
import { createInProcessPreloadApi } from "../apps/desktop/src/in-process-api";
import { recordingWindows } from "../apps/desktop/src/recording-windows";
import { createDesktopServices } from "../apps/desktop/src/runtime-services";
import { momentImageUrl } from "../apps/desktop/src/shared-constants";
import { RecordingHudView } from "../apps/desktop/src/renderer/components/RecordingHudView";
import { ScreenDrawOverlay } from "../apps/desktop/src/renderer/components/ScreenDrawOverlay";
import { createDemoPreloadApi } from "../apps/desktop/src/renderer/demo-bridge";
import { withRendererDom } from "../apps/desktop/tests/renderer-dom";
import {
  formatMomentsForMinutesContext,
  interleaveTranscriptAndMoments,
  type RecordingMoment,
} from "../packages/core/src/index";

type Moments = readonly RecordingMoment[];
function orderedMoments(moments: Moments): Moments {
  return interleaveTranscriptAndMoments([], moments).flatMap((item) =>
    item.kind === "moment" ? [item.moment] : [],
  );
}

test("[control:b04-s3-timeline] segments precede moments at equal offsets and order survives composition", () => {
  const note = (
    momentId: string,
    createdAtMs: number,
    offsetMs = 1000,
  ): RecordingMoment => ({
    kind: "quick_note",
    momentId,
    noteText: momentId,
    createdAtMs,
    offsetMs,
    recordingId: "capture:proof",
  });
  const moments = [
    note("b", 2),
    note("a", 2),
    note("c", 1),
    note("start", 0, 0),
  ];
  const segments = [
    { segmentId: "end", startMs: 2000 },
    { segmentId: "tie", startMs: 1000 },
  ];
  const identity = (xs: Moments) => xs;
  const compose = (g: typeof identity, f: typeof identity) => (xs: Moments) =>
    g(f(xs));
  const order = orderedMoments;
  for (const xs of [moments, moments.toReversed()]) {
    expect(
      interleaveTranscriptAndMoments(segments, xs).map((item) =>
        item.kind === "segment" ? item.segment.segmentId : item.moment.momentId,
      ),
    ).toEqual(["start", "tie", "c", "a", "b", "end"]);
    expect(formatMomentsForMinutesContext(xs)).toBe(
      "[00:00] start\n[00:01] c\n[00:01] a\n[00:01] b",
    );
  }
  for (const xs of [[], moments, [...moments, ...moments]]) {
    expect(compose(order, identity)(xs)).toEqual(order(xs));
    expect(compose(identity, order)(xs)).toEqual(order(xs));
    expect(compose(compose(order, order), order)(xs)).toEqual(
      compose(order, compose(order, order))(xs),
    );
    expect(order(order(xs))).toEqual(order(xs));
    expect(order(xs)).toHaveLength(xs.length);
  }
});

const pngBase64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const red =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGN47+ICAAOdAXjp4MHSAAAAAElFTkSuQmCC";
const png = Buffer.from(pngBase64, "base64");
const shot = { png, width: 1, height: 1, sourceLabel: "Synthetic" };
const start = { sessionId: "proof", title: "Synthetic", flushIntervalMs: 500 };
const recordingId = "capture:proof";

async function withVault(
  run: (
    services: Awaited<ReturnType<typeof createDesktopServices>>,
    dir: string,
  ) => Promise<void>,
  snapshot = async () => shot,
) {
  const dir = await mkdtemp(join(tmpdir(), "b04-s3-"));
  try {
    const services = await createDesktopServices({
      userDataDir: dir,
      safeStorage: {
        isEncryptionAvailable: () => false,
        encryptString: () => Buffer.alloc(0),
        decryptString: () => "",
      },
      nowMs: () => 1000,
      captureRunner: createSyntheticTestCaptureRunner(() => 1000),
      screenSnapshotProvider: snapshot,
    });
    try {
      await run(services, dir);
    } finally {
      await services.capture.simulateCrashForTest();
      await services.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("[control:b04-s3-live-hud] Hide from Share starts on before the floating HUD appears", async () => {
  const calls: string[] = [];
  const windows = recordingWindows(
    (view) => ({
      isDestroyed: () => false,
      isMinimized: () => false,
      restore() {},
      focus() {},
      destroy() {},
      setSize() {},
      setAlwaysOnTop(on, level) {
        if (on) calls.push(level);
      },
      setVisibleOnAllWorkspaces(all, opts) {
        if (all && opts.visibleOnFullScreen) calls.push("all");
      },
      setContentProtection(enabled) {
        calls.push(view + ":" + enabled);
      },
      showInactive() {
        calls.push("shown");
      },
      async loadFile() {},
      async loadURL() {},
      webContents: { isDestroyed: () => false, on() {}, send() {} },
    }),
    "index.html",
    (message) => calls.push(message),
  );
  windows.telemetry({
    type: "ready",
    sessionId: start.sessionId,
    mode: "synthetic",
    flushIntervalMs: 500,
    timestampMs: 1000,
  });
  await withRendererDom("http://localhost", async (dom) => {
    const hud = dom.createSlot("hud");
    const demo = createDemoPreloadApi();
    const api = {
      ...demo,
      hud: {
        ...demo.hud,
        async setHudContentProtection(enabled: boolean) {
          windows.controls.protect(enabled);
          return { ok: true, value: undefined } as const;
        },
      },
    };
    await hud.render(createElement(RecordingHudView, { api }));
    const toggle = Array.from(hud.container.querySelectorAll("button")).find(
      (b) => b.textContent === "Hide from Share",
    );
    if (!toggle) throw Error("Missing protection toggle");
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(calls).toEqual(["floating", "all", "hud:true", "shown"]);
    await dom.flush(() => toggle.click());
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(calls.at(-1)).toBe("hud:false");
  });
  windows.dispose();
});

test("[control:b04-s3-token] reuse of the session ID and start time cannot transfer an old screenshot", async () => {
  const gate = Promise.withResolvers<void>();
  await withVault(
    async (services) => {
      const { api } = createInProcessPreloadApi(services);
      expect((await api.capture.start(start)).ok).toBe(true);
      const old = api.moments.captureScreenshot({});
      expect((await api.capture.stop()).ok).toBe(true);
      expect(
        (await services.workspace.deleteRecording(recordingId, true)).ok,
      ).toBe(true);
      expect((await api.capture.start(start)).ok).toBe(true);
      gate.resolve();
      expect(await old).toMatchObject({
        ok: false,
        error: { kind: "unavailable" },
      });
      expect(
        (await api.moments.captureScreenshot({ caption: "Current" })).ok,
      ).toBe(true);
      expect((await api.capture.stop()).ok).toBe(true);
      expect(await api.moments.listMoments(recordingId)).toMatchObject({
        ok: true,
        value: [{ kind: "screenshot", caption: "Current", offsetMs: 0 }],
      });
    },
    async () => {
      await gate.promise;
      return shot;
    },
  );
});

test("[control:b04-s3-png] RFC 2083 chunk checks reject damaged images and inconsistent dimensions", () => {
  expect(validPng(png, 1, 1)).toBe(true);
  expect(validPng(png, 2, 1)).toBe(false);
  for (const length of [0, 8, 33, png.length - 1])
    expect(validPng(png.subarray(0, length))).toBe(false);
  for (const offset of [0, 29, 41, png.length - 1]) {
    const corrupt = Buffer.from(png);
    corrupt.writeUInt8(corrupt.readUInt8(offset) ^ 1, offset);
    expect(validPng(corrupt)).toBe(false);
  }
});

test("[control:b04-s3-image] identity and composition preserve the local PNG address", () => {
  const identity = <T>(x: T) => x;
  const compose =
    <A, B, C>(g: (b: B) => C, f: (a: A) => B) =>
    (a: A) =>
      g(f(a));
  const copy = (bytes: Uint8Array) => Uint8Array.from(bytes);
  const address = compose(momentImageUrl, momentImageId);
  const expected =
    "cominutes-media://moment/431ced6916a2a21a156e38701afe55bbd7f88969fbbfc56d7fe099d47f265460.png";
  expect(compose(identity, address)(png)).toBe(expected);
  expect(compose(address, identity<Uint8Array>)(png)).toBe(expected);
  expect(compose(address, copy)(png)).toBe(expected);
  expect(compose(momentImageUrl, compose(momentImageId, copy))(png)).toBe(
    expected,
  );
});

test("[control:b04-s3-pins] a dead writer releases its pin and only the last reference releases the PNG", async () => {
  await withVault(async (services, dir) => {
    const { api } = createInProcessPreloadApi(services);
    expect((await api.capture.start(start)).ok).toBe(true);
    expect((await api.moments.captureScreenshot({})).ok).toBe(true);
    expect((await api.capture.stop()).ok).toBe(true);
    const orphan = momentImageId(Buffer.from(red, "base64"));
    const child = Bun.spawn(
      [
        process.execPath,
        join(
          import.meta.dir,
          "../apps/desktop/tests/fixtures/crash-moment-writer.ts",
        ),
        dir,
        red,
        "kill",
      ],
      { stderr: "inherit" },
    );
    await child.exited;
    expect(child.signalCode).toBe("SIGKILL");
    expect(await services.images.read(orphan)).toEqual({
      ok: true,
      value: Buffer.from(red, "base64"),
    });
    const id = momentImageId(png);
    expect((await services.metadata.reclaimAbandonedPins()).ok).toBe(true);
    expect(await services.images.read(orphan)).toEqual({
      ok: false,
      error: "not-found",
    });
    expect(await services.images.read(id)).toEqual({ ok: true, value: png });
    expect(
      (await services.workspace.deleteRecording(recordingId, true)).ok,
    ).toBe(true);
    expect(await services.images.read(id)).toEqual({
      ok: false,
      error: "not-found",
    });
  });
});

test("[control:b04-s3-draw] undo and clear remove strokes from the PNG export and the saved moment", async () => {
  await withVault(async (services) => {
    const { api } = createInProcessPreloadApi(services);
    expect((await api.capture.start(start)).ok).toBe(true);
    await withRendererDom("http://localhost", async (dom) => {
      const overlay = dom.createSlot("overlay");
      await overlay.render(createElement(ScreenDrawOverlay, { api }));
      const image = overlay.container.querySelector("img");
      const canvas = overlay.container.querySelector("canvas");
      if (!image || !canvas) throw Error("Missing captured frame");
      await dom.flush(() => {
        image.dispatchEvent(new dom.window.Event("load"));
      });
      const button = (label: string) => {
        const b = Array.from(overlay.container.querySelectorAll("button")).find(
          (item) => item.textContent.startsWith(label),
        );
        if (!b) throw Error("Missing " + label);
        return b;
      };
      const click = (label: string) => dom.flush(() => button(label).click());
      canvas.getBoundingClientRect = () =>
        new dom.window.DOMRect(0, 0, 100, 100);
      canvas.setPointerCapture = () => {};
      const draw = async (x: number) => {
        for (const type of ["pointerdown", "pointerup"]) {
          await dom.flush(() => {
            canvas.dispatchEvent(
              new dom.window.PointerEvent(type, {
                bubbles: true,
                button: 0,
                isPrimary: true,
                pointerId: 1,
                clientX: x,
                clientY: 50,
              }),
            );
          });
        }
      };
      await draw(10);
      await click("Undo");
      expect(button("Save").disabled).toBe(true);
      await click("Redo");
      expect(button("Save").disabled).toBe(false);
      await click("Clear");
      expect(button("Save").disabled).toBe(true);
      expect(button("Redo").disabled).toBe(true);
      await draw(25);
      await draw(75);
      await click("Undo");
      const doc = dom.window.document;
      const output = doc.createElement("canvas");
      const operations: string[] = [];
      Object.defineProperty(output, "getContext", {
        value: () => ({
          canvas: output,
          drawImage(source: unknown) {
            if (source === image) operations.push("frame");
          },
          beginPath() {},
          moveTo() {},
          lineTo() {},
          stroke() {
            operations.push("stroke");
          },
        }),
      });
      output.toDataURL = (type) => {
        operations.push(String(type));
        return "data:image/png;base64," + red;
      };
      const create = doc.createElement.bind(doc);
      Object.defineProperty(doc, "createElement", {
        configurable: true,
        value: (name: string) => (name === "canvas" ? output : create(name)),
      });
      try {
        await click("Save");
        await dom.waitFor(() => !button("Save").disabled, "PNG export");
      } finally {
        Reflect.deleteProperty(doc, "createElement");
      }
      expect(operations).toEqual(["frame", "stroke", "image/png"]);
      expect(overlay.container.querySelector("[role=alert]")).toBeNull();
    });
    expect((await api.capture.stop()).ok).toBe(true);
    const result = await api.moments.listMoments(recordingId);
    if (!result.ok) throw Error(result.error.message);
    expect(result.value).toHaveLength(1);
    expect(result.value[0]).toMatchObject({
      kind: "annotated_screenshot",
      imageBlobId: momentImageId(Buffer.from(red, "base64")),
      offsetMs: 0,
      strokes: [
        {
          tool: "pen",
          points: [
            { x: 0.25, y: 0.5 },
            { x: 0.25, y: 0.5 },
          ],
        },
      ],
    });
  });
});
