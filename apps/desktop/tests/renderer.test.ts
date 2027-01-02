import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Window } from "happy-dom";
import { StrictMode, act, createElement, type ReactElement } from "react";
import type { Root } from "react-dom/client";
import { parseBlobId } from "@cominutes/core";
import { TranscriptStream } from "@cominutes/ui";
import {
  buildSyntheticOggOpus,
  createSyntheticTestCaptureRunner,
  type CaptureProcessRunner,
  type CaptureTelemetryEvent,
} from "../src/capture/index";
import type { SafeStorageAdapter } from "../src/credentials/index";
import { createInProcessPreloadApi } from "../src/in-process-api";
import {
  createBeforeQuitFlushLifecycle,
  IPC_CHANNELS,
} from "../src/ipc-contract";
import { DesktopApp } from "../src/renderer/App";
import { resolveRendererPreloadApi } from "../src/renderer/bootstrap";
import { PlaudDrawer } from "../src/renderer/components/PlaudDrawer";
import { createDemoPreloadApi } from "../src/renderer/demo-bridge";
import { buildTranscriptLines } from "../src/renderer/view-models";
import { createDesktopServices } from "../src/runtime-services";
import { trayVariantForTelemetry } from "../src/tray";

const WINDOW_GLOBAL_KEYS = [
  "document",
  "navigator",
  "location",
  "history",
  "HTMLElement",
  "HTMLDivElement",
  "HTMLSpanElement",
  "HTMLButtonElement",
  "HTMLInputElement",
  "HTMLTextAreaElement",
  "HTMLFieldSetElement",
  "HTMLFormElement",
  "HTMLLabelElement",
  "HTMLSelectElement",
  "HTMLOptionElement",
  "HTMLAnchorElement",
  "HTMLDialogElement",
  "HTMLSlotElement",
  "HTMLAudioElement",
  "HTMLMediaElement",
  "SVGElement",
  "SVGSVGElement",
  "Element",
  "Node",
  "NodeFilter",
  "Text",
  "Comment",
  "DocumentFragment",
  "ShadowRoot",
  "Event",
  "UIEvent",
  "CustomEvent",
  "KeyboardEvent",
  "MouseEvent",
  "PointerEvent",
  "FocusEvent",
  "InputEvent",
  "MutationObserver",
  "ResizeObserver",
  "IntersectionObserver",
  "DOMRect",
  "CSS",
] as const;

const EXTRA_GLOBAL_KEYS = [
  "window",
  "getComputedStyle",
  "matchMedia",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "IS_REACT_ACT_ENVIRONMENT",
] as const;

function makeFakeSafeStorage(): SafeStorageAdapter {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (plain) => Buffer.from(`enc:${plain}`, "utf8"),
    decryptString: (buf) => buf.toString("utf8").replace(/^enc:/, ""),
  };
}

function isRootContainer(
  value: unknown,
): value is Parameters<typeof import("react-dom/client").createRoot>[0] {
  return (
    typeof value === "object" &&
    value !== null &&
    "nodeType" in value &&
    (value.nodeType === 1 || value.nodeType === 11)
  );
}

type MountedSlot = {
  readonly container: ReturnType<Window["document"]["createElement"]>;
  readonly render: (element: ReactElement) => Promise<void>;
  readonly unmount: () => Promise<void>;
};

type TestDom = {
  readonly window: Window;
  readonly createSlot: (id: string) => MountedSlot;
  readonly flush: (work: () => void | Promise<void>) => Promise<void>;
  readonly waitFor: (
    predicate: () => boolean,
    label: string,
    timeoutMs?: number,
  ) => Promise<void>;
};

async function withRendererDom<A>(
  url: string,
  fn: (dom: TestDom) => Promise<A>,
): Promise<A> {
  const win = new Window({ url });
  const saved = new Map<string, PropertyDescriptor | undefined>();
  const globalRecord: Record<string, unknown> = globalThis;

  for (const key of [...WINDOW_GLOBAL_KEYS, ...EXTRA_GLOBAL_KEYS]) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  }

  const assignGlobal = (key: string, value: unknown): void => {
    if (value === undefined) return;
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value,
    });
  };

  assignGlobal("window", win);
  for (const key of WINDOW_GLOBAL_KEYS) {
    assignGlobal(key, Reflect.get(win, key));
  }
  assignGlobal("getComputedStyle", win.getComputedStyle.bind(win));
  assignGlobal("matchMedia", win.matchMedia.bind(win));
  assignGlobal("requestAnimationFrame", (cb: (time: number) => void) =>
    setTimeout(() => cb(Date.now()), 0),
  );
  assignGlobal("cancelAnimationFrame", (id: ReturnType<typeof setTimeout>) =>
    clearTimeout(id),
  );
  assignGlobal("IS_REACT_ACT_ENVIRONMENT", false);

  const { createRoot } = await import("react-dom/client");
  const slots: MountedSlot[] = [];

  const flush = async (work: () => void | Promise<void>): Promise<void> => {
    assignGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    try {
      await act(async () => {
        await work();
      });
    } finally {
      assignGlobal("IS_REACT_ACT_ENVIRONMENT", false);
    }
  };

  const dom: TestDom = {
    window: win,
    createSlot(id: string): MountedSlot {
      const container = win.document.createElement("div");
      container.id = id;
      win.document.body.appendChild(container);
      let root: Root | null = null;
      const slot: MountedSlot = {
        container,
        async render(element: ReactElement): Promise<void> {
          await flush(() => {
            if (root === null) {
              if (!isRootContainer(container)) {
                throw new Error("Invalid mount container");
              }
              root = createRoot(container);
            }
            root.render(element);
          });
        },
        async unmount(): Promise<void> {
          if (root !== null) {
            const toUnmount = root;
            root = null;
            await flush(() => {
              toUnmount.unmount();
            });
          }
        },
      };
      slots.push(slot);
      return slot;
    },
    flush,
    async waitFor(
      predicate: () => boolean,
      label: string,
      timeoutMs = 3_000,
    ): Promise<void> {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (predicate()) return;
        await flush(async () => {
          await new Promise<void>((resolve) => setTimeout(resolve, 15));
        });
      }
      throw new Error(`Timed out waiting for: ${label}`);
    },
  };

  try {
    return await fn(dom);
  } finally {
    for (const slot of slots) {
      await slot.unmount();
    }
    await win.happyDOM.close();
    for (const key of [...WINDOW_GLOBAL_KEYS, ...EXTRA_GLOBAL_KEYS]) {
      const desc = saved.get(key);
      if (desc === undefined) {
        delete globalRecord[key];
      } else {
        Object.defineProperty(globalThis, key, desc);
      }
    }
  }
}

function spyAudioPlay(audio: unknown): { readonly count: () => number } {
  if (typeof audio !== "object" || audio === null) {
    throw new Error("Expected audio element");
  }
  const origPlay: unknown = Reflect.get(audio, "play");
  if (typeof origPlay !== "function") {
    throw new Error("Expected audio.play function");
  }
  let calls = 0;
  Object.defineProperty(audio, "play", {
    configurable: true,
    writable: true,
    value: () => {
      calls += 1;
      return Reflect.apply(origPlay, audio, []);
    },
  });
  return { count: () => calls };
}

function callAudioPause(audio: unknown): void {
  if (typeof audio !== "object" || audio === null) {
    throw new Error("Expected audio element");
  }
  const pauseFn: unknown = Reflect.get(audio, "pause");
  if (typeof pauseFn !== "function") {
    throw new Error("Expected audio.pause function");
  }
  Reflect.apply(pauseFn, audio, []);
}

function configurePlaybackMedia(
  win: Window,
  audio: unknown,
  durationSec: number,
): {
  readonly playCount: () => number;
  readonly finishAtEnd: () => void;
} {
  if (typeof audio !== "object" || audio === null) {
    throw new Error("Expected audio element");
  }
  const origPlay: unknown = Reflect.get(audio, "play");
  if (typeof origPlay !== "function") {
    throw new Error("Expected audio.play function");
  }
  const dispatchEvent: unknown = Reflect.get(audio, "dispatchEvent");
  if (typeof dispatchEvent !== "function") {
    throw new Error("Expected audio.dispatchEvent function");
  }
  let currentTime = 0;
  let ended = false;
  let playCalls = 0;
  Object.defineProperty(audio, "duration", {
    configurable: true,
    get: () => durationSec,
  });
  Object.defineProperty(audio, "currentTime", {
    configurable: true,
    get: () => currentTime,
    set: (next: number) => {
      currentTime = Math.min(durationSec, Math.max(0, next));
      if (currentTime < durationSec) {
        ended = false;
      }
    },
  });
  Object.defineProperty(audio, "ended", {
    configurable: true,
    get: () => ended,
  });
  Object.defineProperty(audio, "play", {
    configurable: true,
    writable: true,
    value: () => {
      playCalls += 1;
      if (ended) {
        currentTime = 0;
        ended = false;
      }
      return Reflect.apply(origPlay, audio, []);
    },
  });
  return {
    playCount: () => playCalls,
    finishAtEnd: () => {
      currentTime = durationSec;
      ended = true;
      callAudioPause(audio);
      Reflect.apply(dispatchEvent, audio, [new win.Event("ended")]);
    },
  };
}

function setControlValue(win: Window, element: unknown, value: string): void {
  if (
    element === null ||
    typeof element !== "object" ||
    !("dispatchEvent" in element) ||
    typeof element.dispatchEvent !== "function"
  ) {
    throw new Error("Expected DOM form control");
  }
  const proto = Object.getPrototypeOf(element);
  const descriptor = Object.getOwnPropertyDescriptor(proto, "value");
  if (descriptor?.set !== undefined) {
    descriptor.set.call(element, value);
  } else {
    Reflect.set(element, "value", value);
  }
  element.dispatchEvent(new win.Event("input", { bubbles: true }));
  element.dispatchEvent(new win.Event("change", { bubbles: true }));
}

describe("B04/S2 Renderer playback sync, word timings, scratchpad debounce, cross-window capture, and preload priority", () => {
  test("PlaybackBar syncs audio timeupdate without rewinding on Pause, honors <250ms explicit seeks, and view-models preserve real word timings", async () => {
    const segWithWords = {
      segmentId: "seg-words-1",
      recordingId: "rec-words",
      trackRole: "local_mic" as const,
      speakerLabel: "Vault Owner",
      startMs: 0,
      endMs: 4_000,
      text: "alpha beta",
      revision: 1,
      words: [
        { word: "alpha", startMs: 0, endMs: 450 },
        { word: "beta", startMs: 3_800, endMs: 4_000 },
      ],
    };
    const lines = buildTranscriptLines([segWithWords]);
    expect(lines[0]?.words?.[1]?.startMs).toBe(3_800);
    expect(lines[0]?.words?.[1]?.endMs).toBe(4_000);

    const workDir = await mkdtemp(join(tmpdir(), "cominutes-playback-"));
    const services = await createDesktopServices({
      userDataDir: workDir,
      safeStorage: makeFakeSafeStorage(),
      platform: "darwin",
      disableFfmpeg: true,
    });

    try {
      const ogg = buildSyntheticOggOpus({
        trackRole: "local_mic",
        channelCount: 1,
        frameCount: 25,
        serial: 0x5110,
      });
      const stored = await services.blobStore.putBlob({ chunks: [ogg] });
      expect(stored.ok).toBe(true);
      if (!stored.ok) return;
      const blobCheck = parseBlobId(stored.value.blobId);
      expect(blobCheck.ok).toBe(true);

      await services.vault.recordBlob(stored.value, 1_760_000_000_000);
      await services.vault.createRecording({
        recordingId: "rec-playback-1",
        title: "Playback Sync Check",
        source: "desktop_macos",
        durationMs: 30_000,
        createdAtMs: 1_760_000_000_000,
      });
      await services.vault.attachTrack({
        recordingId: "rec-playback-1",
        trackRole: "local_mic",
        blobId: stored.value.blobId,
      });
      await services.vault.upsertTranscriptSegments("rec-playback-1", [
        {
          segmentId: "seg-small-seek",
          trackRole: "local_mic",
          speakerLabel: "Vault Owner",
          startMs: 100,
          endMs: 2_000,
          text: "Small seek offset segment",
          revision: 1,
        },
      ]);

      const inProcess = createInProcessPreloadApi(services);
      await withRendererDom("http://localhost:3000/", async (dom) => {
        const slot = dom.createSlot("playback-root");
        await slot.render(
          createElement(DesktopApp, {
            api: inProcess.api,
            initialView: "workspace",
          }),
        );
        await dom.waitFor(
          () => slot.container.querySelector("audio") !== null,
          "audio element mounted",
        );

        const audio = slot.container.querySelector("audio");
        expect(audio).not.toBeNull();
        if (audio === null) return;

        const playBtn = slot.container.querySelector(
          '[aria-label="Play recording"]',
        );
        expect(playBtn).not.toBeNull();
        await dom.flush(() => {
          playBtn?.dispatchEvent(
            new dom.window.MouseEvent("click", { bubbles: true }),
          );
        });
        await dom.waitFor(
          () =>
            slot.container.querySelector('[aria-label="Pause playback"]') !==
            null,
          "playing state entered",
        );

        await dom.flush(() => {
          Reflect.set(audio, "currentTime", 12);
          audio.dispatchEvent(new dom.window.Event("timeupdate"));
        });
        await dom.waitFor(
          () =>
            slot.container
              .querySelector('[data-slot="playback-offset-ms"]')
              ?.getAttribute("data-current-ms") === "12000",
          "displayed time synced to 12000ms from audio timeupdate",
        );

        const pauseBtn = slot.container.querySelector(
          '[aria-label="Pause playback"]',
        );
        await dom.flush(() => {
          pauseBtn?.dispatchEvent(
            new dom.window.MouseEvent("click", { bubbles: true }),
          );
        });
        expect(
          slot.container
            .querySelector('[data-slot="playback-offset-ms"]')
            ?.getAttribute("data-current-ms"),
        ).toBe("12000");
        expect(Reflect.get(audio, "currentTime")).toBe(12);

        const segWord = slot.container.querySelector(
          '[data-word-start-ms="100"]',
        );
        expect(segWord).not.toBeNull();
        await dom.flush(() => {
          Reflect.set(audio, "currentTime", 0);
          audio.dispatchEvent(new dom.window.Event("timeupdate"));
        });
        await dom.flush(() => {
          segWord?.dispatchEvent(
            new dom.window.MouseEvent("click", { bubbles: true }),
          );
        });
        expect(
          slot.container
            .querySelector('[data-slot="playback-offset-ms"]')
            ?.getAttribute("data-current-ms"),
        ).toBe("100");
        expect(Reflect.get(audio, "currentTime")).toBe(0.1);
      });
    } finally {
      services.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("PlaybackBar resets isPlaying when single-track or unequal-length dual-track audio ends and resumes cleanly after seeking backward", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-playback-end-"));
    const services = await createDesktopServices({
      userDataDir: workDir,
      safeStorage: makeFakeSafeStorage(),
      platform: "darwin",
      disableFfmpeg: true,
    });

    try {
      const singleOgg = buildSyntheticOggOpus({
        trackRole: "local_mic",
        channelCount: 1,
        frameCount: 20,
        serial: 0x5120,
      });
      const singleBlob = await services.blobStore.putBlob({
        chunks: [singleOgg],
      });
      expect(singleBlob.ok).toBe(true);
      if (!singleBlob.ok) return;

      const dualMicOgg = buildSyntheticOggOpus({
        trackRole: "local_mic",
        channelCount: 1,
        frameCount: 15,
        serial: 0x5121,
      });
      const dualMicBlob = await services.blobStore.putBlob({
        chunks: [dualMicOgg],
      });
      expect(dualMicBlob.ok).toBe(true);
      if (!dualMicBlob.ok) return;

      const dualSysOgg = buildSyntheticOggOpus({
        trackRole: "system_audio",
        channelCount: 1,
        frameCount: 30,
        serial: 0x5122,
      });
      const dualSysBlob = await services.blobStore.putBlob({
        chunks: [dualSysOgg],
      });
      expect(dualSysBlob.ok).toBe(true);
      if (!dualSysBlob.ok) return;

      await services.vault.recordBlob(singleBlob.value, 1_760_000_002_000);
      await services.vault.recordBlob(dualMicBlob.value, 1_760_000_001_000);
      await services.vault.recordBlob(dualSysBlob.value, 1_760_000_001_000);

      await services.vault.createRecording({
        recordingId: "rec-playback-end-single",
        title: "Playback End Single",
        source: "desktop_macos",
        durationMs: 10_000,
        createdAtMs: 1_760_000_002_000,
      });
      await services.vault.attachTrack({
        recordingId: "rec-playback-end-single",
        trackRole: "local_mic",
        blobId: singleBlob.value.blobId,
      });
      await services.vault.upsertTranscriptSegments("rec-playback-end-single", [
        {
          segmentId: "seg-end-single",
          trackRole: "local_mic",
          speakerLabel: "Vault Owner",
          startMs: 500,
          endMs: 2_000,
          text: "Intro segment",
          revision: 1,
        },
      ]);

      await services.vault.createRecording({
        recordingId: "rec-playback-end-dual",
        title: "Playback End Dual",
        source: "desktop_macos",
        durationMs: 10_000,
        createdAtMs: 1_760_000_001_000,
      });
      await services.vault.attachTrack({
        recordingId: "rec-playback-end-dual",
        trackRole: "local_mic",
        blobId: dualMicBlob.value.blobId,
      });
      await services.vault.attachTrack({
        recordingId: "rec-playback-end-dual",
        trackRole: "system_audio",
        blobId: dualSysBlob.value.blobId,
      });
      await services.vault.upsertTranscriptSegments("rec-playback-end-dual", [
        {
          segmentId: "seg-end-dual",
          trackRole: "local_mic",
          speakerLabel: "Vault Owner",
          startMs: 1_000,
          endMs: 4_000,
          text: "Dual track segment",
          revision: 1,
        },
      ]);

      const inProcess = createInProcessPreloadApi(services);
      await withRendererDom("http://localhost:3000/", async (dom) => {
        const slot = dom.createSlot("playback-end-root");
        await slot.render(
          createElement(DesktopApp, {
            api: inProcess.api,
            initialView: "workspace",
          }),
        );
        await dom.waitFor(
          () =>
            Reflect.get(
              slot.container.querySelector('[aria-label="Meeting title"]') ??
                {},
              "value",
            ) === "Playback End Single" &&
            slot.container.querySelector("audio") !== null,
          "single-track recording and audio element mounted",
        );

        const singleAudio = slot.container.querySelector("audio");
        expect(singleAudio).not.toBeNull();
        if (singleAudio === null) return;
        const singlePlaySpy = spyAudioPlay(singleAudio);

        await dom.flush(() => {
          slot.container
            .querySelector('[aria-label="Play recording"]')
            ?.dispatchEvent(
              new dom.window.MouseEvent("click", { bubbles: true }),
            );
        });
        await dom.waitFor(
          () =>
            slot.container.querySelector('[aria-label="Pause playback"]') !==
            null,
          "single-track playback started",
        );
        expect(singlePlaySpy.count()).toBe(1);
        expect(Reflect.get(singleAudio, "paused")).toBe(false);

        await dom.flush(() => {
          Reflect.set(singleAudio, "currentTime", 10);
          singleAudio.dispatchEvent(new dom.window.Event("ended"));
        });
        expect(
          slot.container.querySelector('[aria-label="Play recording"]'),
        ).not.toBeNull();
        expect(
          slot.container.querySelector('[aria-label="Pause playback"]'),
        ).toBeNull();
        expect(
          slot.container
            .querySelector('[data-component="playback-bar"]')
            ?.getAttribute("data-playing"),
        ).toBe("false");
        expect(
          slot.container
            .querySelector('[data-slot="playback-offset-ms"]')
            ?.getAttribute("data-current-ms"),
        ).toBe("10000");

        const singleWord = slot.container.querySelector(
          '[data-word-start-ms="500"]',
        );
        expect(singleWord).not.toBeNull();
        await dom.flush(() => {
          singleWord?.dispatchEvent(
            new dom.window.MouseEvent("click", { bubbles: true }),
          );
        });
        expect(
          slot.container
            .querySelector('[data-slot="playback-offset-ms"]')
            ?.getAttribute("data-current-ms"),
        ).toBe("500");
        expect(Reflect.get(singleAudio, "currentTime")).toBe(0.5);
        expect(singlePlaySpy.count()).toBe(1);

        await dom.flush(() => {
          slot.container
            .querySelector('[aria-label="Play recording"]')
            ?.dispatchEvent(
              new dom.window.MouseEvent("click", { bubbles: true }),
            );
        });
        expect(
          slot.container.querySelector('[aria-label="Pause playback"]'),
        ).not.toBeNull();
        expect(singlePlaySpy.count()).toBe(2);
        expect(Reflect.get(singleAudio, "paused")).toBe(false);

        await dom.flush(() => {
          slot.container
            .querySelector('[aria-label="Open meeting Playback End Dual"]')
            ?.dispatchEvent(
              new dom.window.MouseEvent("click", { bubbles: true }),
            );
        });
        await dom.waitFor(
          () =>
            Reflect.get(
              slot.container.querySelector('[aria-label="Meeting title"]') ??
                {},
              "value",
            ) === "Playback End Dual" &&
            slot.container.querySelectorAll("audio").length === 2,
          "dual-track recording and both audio elements mounted",
        );

        const dualAudios = Array.from(slot.container.querySelectorAll("audio"));
        const micAudio = dualAudios[0];
        const sysAudio = dualAudios[1];
        expect(micAudio).toBeDefined();
        expect(sysAudio).toBeDefined();
        if (micAudio === undefined || sysAudio === undefined) return;

        const micPlaySpy = spyAudioPlay(micAudio);
        const sysPlaySpy = spyAudioPlay(sysAudio);

        await dom.flush(() => {
          slot.container
            .querySelector('[aria-label="Play recording"]')
            ?.dispatchEvent(
              new dom.window.MouseEvent("click", { bubbles: true }),
            );
        });
        await dom.waitFor(
          () =>
            slot.container.querySelector('[aria-label="Pause playback"]') !==
            null,
          "dual-track playback started",
        );
        expect(micPlaySpy.count()).toBe(1);
        expect(sysPlaySpy.count()).toBe(1);
        expect(Reflect.get(micAudio, "paused")).toBe(false);
        expect(Reflect.get(sysAudio, "paused")).toBe(false);

        await dom.flush(() => {
          Reflect.set(micAudio, "currentTime", 5);
          Object.defineProperty(micAudio, "ended", {
            configurable: true,
            value: true,
          });
          callAudioPause(micAudio);
          micAudio.dispatchEvent(new dom.window.Event("ended"));
        });
        expect(
          slot.container.querySelector('[aria-label="Pause playback"]'),
        ).not.toBeNull();
        expect(
          slot.container.querySelector('[aria-label="Play recording"]'),
        ).toBeNull();
        expect(
          slot.container
            .querySelector('[data-component="playback-bar"]')
            ?.getAttribute("data-playing"),
        ).toBe("true");
        expect(Reflect.get(sysAudio, "paused")).toBe(false);

        await dom.flush(() => {
          slot.container
            .querySelector('[aria-label="Playback speed 1x"]')
            ?.dispatchEvent(
              new dom.window.MouseEvent("click", { bubbles: true }),
            );
        });
        expect(micPlaySpy.count()).toBe(1);
        expect(Reflect.get(sysAudio, "playbackRate")).toBe(1.25);

        await dom.flush(() => {
          Reflect.set(sysAudio, "currentTime", 7);
          sysAudio.dispatchEvent(new dom.window.Event("timeupdate"));
        });
        expect(
          slot.container
            .querySelector('[data-slot="playback-offset-ms"]')
            ?.getAttribute("data-current-ms"),
        ).toBe("7000");

        await dom.flush(() => {
          Reflect.set(sysAudio, "currentTime", 10);
          Object.defineProperty(sysAudio, "ended", {
            configurable: true,
            value: true,
          });
          callAudioPause(sysAudio);
          sysAudio.dispatchEvent(new dom.window.Event("ended"));
        });
        expect(
          slot.container.querySelector('[aria-label="Play recording"]'),
        ).not.toBeNull();
        expect(
          slot.container.querySelector('[aria-label="Pause playback"]'),
        ).toBeNull();
        expect(
          slot.container
            .querySelector('[data-component="playback-bar"]')
            ?.getAttribute("data-playing"),
        ).toBe("false");
        expect(
          slot.container
            .querySelector('[data-slot="playback-offset-ms"]')
            ?.getAttribute("data-current-ms"),
        ).toBe("10000");

        const dualWord = slot.container.querySelector(
          '[data-word-start-ms="1000"]',
        );
        expect(dualWord).not.toBeNull();
        await dom.flush(() => {
          Reflect.deleteProperty(micAudio, "ended");
          Reflect.deleteProperty(sysAudio, "ended");
          dualWord?.dispatchEvent(
            new dom.window.MouseEvent("click", { bubbles: true }),
          );
        });
        expect(Reflect.get(micAudio, "currentTime")).toBe(1);
        expect(Reflect.get(sysAudio, "currentTime")).toBe(1);
        expect(micPlaySpy.count()).toBe(1);
        expect(sysPlaySpy.count()).toBe(1);

        await dom.flush(() => {
          slot.container
            .querySelector('[aria-label="Play recording"]')
            ?.dispatchEvent(
              new dom.window.MouseEvent("click", { bubbles: true }),
            );
        });
        expect(
          slot.container.querySelector('[aria-label="Pause playback"]'),
        ).not.toBeNull();
        expect(micPlaySpy.count()).toBe(2);
        expect(sysPlaySpy.count()).toBe(2);
        expect(Reflect.get(micAudio, "paused")).toBe(false);
        expect(Reflect.get(sysAudio, "paused")).toBe(false);

        await dom.flush(() => {
          micAudio.dispatchEvent(new dom.window.Event("ended"));
        });
        expect(
          slot.container.querySelector('[aria-label="Pause playback"]'),
        ).not.toBeNull();

        await dom.flush(() => {
          sysAudio.dispatchEvent(new dom.window.Event("ended"));
        });
        expect(
          slot.container.querySelector('[aria-label="Play recording"]'),
        ).not.toBeNull();
      });
    } finally {
      services.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("PlaybackBar resumes unequal-length dual-track playback without restarting finished shorter track and replays both from end", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-playback-resume-"));
    const services = await createDesktopServices({
      userDataDir: workDir,
      safeStorage: makeFakeSafeStorage(),
      platform: "darwin",
      disableFfmpeg: true,
    });

    try {
      const micOgg = buildSyntheticOggOpus({
        trackRole: "local_mic",
        channelCount: 1,
        frameCount: 15,
        serial: 0x5131,
      });
      const micBlob = await services.blobStore.putBlob({ chunks: [micOgg] });
      expect(micBlob.ok).toBe(true);
      if (!micBlob.ok) return;

      const sysOgg = buildSyntheticOggOpus({
        trackRole: "system_audio",
        channelCount: 1,
        frameCount: 30,
        serial: 0x5132,
      });
      const sysBlob = await services.blobStore.putBlob({ chunks: [sysOgg] });
      expect(sysBlob.ok).toBe(true);
      if (!sysBlob.ok) return;

      await services.vault.recordBlob(micBlob.value, 1_760_000_003_000);
      await services.vault.recordBlob(sysBlob.value, 1_760_000_003_000);

      await services.vault.createRecording({
        recordingId: "rec-playback-resume-dual",
        title: "Unequal Dual Resume",
        source: "desktop_macos",
        durationMs: 10_000,
        createdAtMs: 1_760_000_003_000,
      });
      await services.vault.attachTrack({
        recordingId: "rec-playback-resume-dual",
        trackRole: "local_mic",
        blobId: micBlob.value.blobId,
      });
      await services.vault.attachTrack({
        recordingId: "rec-playback-resume-dual",
        trackRole: "system_audio",
        blobId: sysBlob.value.blobId,
      });

      const inProcess = createInProcessPreloadApi(services);
      await withRendererDom("http://localhost:3000/", async (dom) => {
        const slot = dom.createSlot("playback-resume-root");
        await slot.render(
          createElement(DesktopApp, {
            api: inProcess.api,
            initialView: "workspace",
          }),
        );
        await dom.waitFor(
          () => slot.container.querySelectorAll("audio").length === 2,
          "dual-track audio elements mounted",
        );

        const dualAudios = Array.from(slot.container.querySelectorAll("audio"));
        const micAudio = dualAudios[0];
        const sysAudio = dualAudios[1];
        expect(micAudio).toBeDefined();
        expect(sysAudio).toBeDefined();
        if (micAudio === undefined || sysAudio === undefined) return;

        const configureMedia = (
          audio: typeof micAudio,
          durationSec: number,
        ) => {
          let currentTime = 0;
          let ended = false;
          let playCalls = 0;
          const origPlay: unknown = Reflect.get(audio, "play");
          if (typeof origPlay !== "function") {
            throw new Error("Expected audio.play function");
          }
          Object.defineProperty(audio, "duration", {
            configurable: true,
            get: () => durationSec,
          });
          Object.defineProperty(audio, "currentTime", {
            configurable: true,
            get: () => currentTime,
            set: (next: number) => {
              currentTime = Math.min(durationSec, Math.max(0, next));
              if (currentTime < durationSec) {
                ended = false;
              }
            },
          });
          Object.defineProperty(audio, "ended", {
            configurable: true,
            get: () => ended,
          });
          Object.defineProperty(audio, "play", {
            configurable: true,
            writable: true,
            value: () => {
              playCalls += 1;
              if (ended) {
                currentTime = 0;
                ended = false;
              }
              return Reflect.apply(origPlay, audio, []);
            },
          });
          return {
            playCount: () => playCalls,
            finishAtEnd: () => {
              currentTime = durationSec;
              ended = true;
              callAudioPause(audio);
              audio.dispatchEvent(new dom.window.Event("ended"));
            },
          };
        };

        const micCtl = configureMedia(micAudio, 5);
        const sysCtl = configureMedia(sysAudio, 10);

        await dom.flush(() => {
          slot.container
            .querySelector('[aria-label="Play recording"]')
            ?.dispatchEvent(
              new dom.window.MouseEvent("click", { bubbles: true }),
            );
        });
        expect(micCtl.playCount()).toBe(1);
        expect(sysCtl.playCount()).toBe(1);

        await dom.flush(() => {
          micCtl.finishAtEnd();
        });
        await dom.flush(() => {
          Reflect.set(sysAudio, "currentTime", 5.71);
          sysAudio.dispatchEvent(new dom.window.Event("timeupdate"));
        });
        expect(
          slot.container
            .querySelector('[data-slot="playback-offset-ms"]')
            ?.getAttribute("data-current-ms"),
        ).toBe("5710");

        await dom.flush(() => {
          slot.container
            .querySelector('[aria-label="Pause playback"]')
            ?.dispatchEvent(
              new dom.window.MouseEvent("click", { bubbles: true }),
            );
        });
        expect(Reflect.get(sysAudio, "paused")).toBe(true);
        expect(Reflect.get(sysAudio, "currentTime")).toBe(5.71);

        await dom.flush(() => {
          slot.container
            .querySelector('[aria-label="Play recording"]')
            ?.dispatchEvent(
              new dom.window.MouseEvent("click", { bubbles: true }),
            );
        });
        expect(micCtl.playCount()).toBe(1);
        expect(Reflect.get(micAudio, "paused")).toBe(true);
        expect(Reflect.get(micAudio, "ended")).toBe(true);
        expect(Reflect.get(micAudio, "currentTime")).toBe(5);
        expect(sysCtl.playCount()).toBe(2);
        expect(Reflect.get(sysAudio, "paused")).toBe(false);
        expect(Reflect.get(sysAudio, "currentTime")).toBe(5.71);

        await dom.flush(() => {
          Reflect.set(sysAudio, "currentTime", 7.5);
          sysAudio.dispatchEvent(new dom.window.Event("timeupdate"));
        });
        expect(
          slot.container
            .querySelector('[data-slot="playback-offset-ms"]')
            ?.getAttribute("data-current-ms"),
        ).toBe("7500");

        await dom.flush(() => {
          sysCtl.finishAtEnd();
        });
        expect(
          slot.container
            .querySelector('[data-component="playback-bar"]')
            ?.getAttribute("data-playing"),
        ).toBe("false");
        expect(
          slot.container
            .querySelector('[data-slot="playback-offset-ms"]')
            ?.getAttribute("data-current-ms"),
        ).toBe("10000");

        await dom.flush(() => {
          slot.container
            .querySelector('[aria-label="Play recording"]')
            ?.dispatchEvent(
              new dom.window.MouseEvent("click", { bubbles: true }),
            );
        });
        expect(
          slot.container
            .querySelector('[data-component="playback-bar"]')
            ?.getAttribute("data-playing"),
        ).toBe("true");
        expect(
          slot.container
            .querySelector('[data-slot="playback-offset-ms"]')
            ?.getAttribute("data-current-ms"),
        ).toBe("0");
        expect(micCtl.playCount()).toBe(2);
        expect(sysCtl.playCount()).toBe(3);
        expect(Reflect.get(micAudio, "currentTime")).toBe(0);
        expect(Reflect.get(sysAudio, "currentTime")).toBe(0);
        expect(Reflect.get(micAudio, "paused")).toBe(false);
        expect(Reflect.get(sysAudio, "paused")).toBe(false);
      });
    } finally {
      services.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("PlaybackBar preserves paused seek past shorter track duration when shorter track emits clamped timeupdate", async () => {
    const workDir = await mkdtemp(
      join(tmpdir(), "cominutes-playback-clamped-seek-"),
    );
    const services = await createDesktopServices({
      userDataDir: workDir,
      safeStorage: makeFakeSafeStorage(),
      platform: "darwin",
      disableFfmpeg: true,
    });

    try {
      const micOgg = buildSyntheticOggOpus({
        trackRole: "local_mic",
        channelCount: 1,
        frameCount: 15,
        serial: 0x5141,
      });
      const micBlob = await services.blobStore.putBlob({ chunks: [micOgg] });
      expect(micBlob.ok).toBe(true);
      if (!micBlob.ok) return;

      const sysOgg = buildSyntheticOggOpus({
        trackRole: "system_audio",
        channelCount: 1,
        frameCount: 30,
        serial: 0x5142,
      });
      const sysBlob = await services.blobStore.putBlob({ chunks: [sysOgg] });
      expect(sysBlob.ok).toBe(true);
      if (!sysBlob.ok) return;

      await services.vault.recordBlob(micBlob.value, 1_760_000_004_000);
      await services.vault.recordBlob(sysBlob.value, 1_760_000_004_000);

      await services.vault.createRecording({
        recordingId: "rec-playback-clamped-seek",
        title: "Clamped Seek Dual Track",
        source: "desktop_macos",
        durationMs: 10_000,
        createdAtMs: 1_760_000_004_000,
      });
      await services.vault.attachTrack({
        recordingId: "rec-playback-clamped-seek",
        trackRole: "local_mic",
        blobId: micBlob.value.blobId,
      });
      await services.vault.attachTrack({
        recordingId: "rec-playback-clamped-seek",
        trackRole: "system_audio",
        blobId: sysBlob.value.blobId,
      });
      await services.vault.upsertTranscriptSegments(
        "rec-playback-clamped-seek",
        [
          {
            segmentId: "seg-clamped-2s",
            trackRole: "local_mic",
            speakerLabel: "Vault Owner",
            startMs: 2_000,
            endMs: 3_000,
            text: "Early mic line",
            revision: 1,
          },
          {
            segmentId: "seg-clamped-7s",
            trackRole: "system_audio",
            speakerLabel: "Remote Speaker",
            startMs: 7_000,
            endMs: 9_000,
            text: "Later system line",
            revision: 1,
          },
        ],
      );

      const inProcess = createInProcessPreloadApi(services);
      await withRendererDom("http://localhost:3000/", async (dom) => {
        const slot = dom.createSlot("playback-clamped-seek-root");
        await slot.render(
          createElement(DesktopApp, {
            api: inProcess.api,
            initialView: "workspace",
          }),
        );
        await dom.waitFor(
          () => slot.container.querySelectorAll("audio").length === 2,
          "dual-track audio elements mounted",
        );

        const dualAudios = Array.from(slot.container.querySelectorAll("audio"));
        const micAudio = dualAudios[0];
        const sysAudio = dualAudios[1];
        expect(micAudio).toBeDefined();
        expect(sysAudio).toBeDefined();
        if (micAudio === undefined || sysAudio === undefined) return;

        const configureClampedMedia = (
          audio: typeof micAudio,
          durationSec: number,
        ) => {
          let currentTime = 0;
          let playCalls = 0;
          const origPlay: unknown = Reflect.get(audio, "play");
          if (typeof origPlay !== "function") {
            throw new Error("Expected audio.play function");
          }
          Object.defineProperty(audio, "duration", {
            configurable: true,
            get: () => durationSec,
          });
          Object.defineProperty(audio, "currentTime", {
            configurable: true,
            get: () => currentTime,
            set: (next: number) => {
              currentTime = Math.min(durationSec, Math.max(0, next));
            },
          });
          Object.defineProperty(audio, "play", {
            configurable: true,
            writable: true,
            value: () => {
              playCalls += 1;
              return Reflect.apply(origPlay, audio, []);
            },
          });
          return {
            playCount: () => playCalls,
          };
        };

        const micCtl = configureClampedMedia(micAudio, 5);
        const sysCtl = configureClampedMedia(sysAudio, 10);

        const seg2s = slot.container.querySelector(
          '[data-word-start-ms="2000"]',
        );
        expect(seg2s).not.toBeNull();
        await dom.flush(() => {
          seg2s?.dispatchEvent(
            new dom.window.MouseEvent("click", { bubbles: true }),
          );
        });
        expect(
          slot.container
            .querySelector('[data-slot="playback-offset-ms"]')
            ?.getAttribute("data-current-ms"),
        ).toBe("2000");
        expect(Reflect.get(micAudio, "currentTime")).toBe(2);
        expect(Reflect.get(sysAudio, "currentTime")).toBe(2);

        const seg7s = slot.container.querySelector(
          '[data-word-start-ms="7000"]',
        );
        expect(seg7s).not.toBeNull();
        await dom.flush(() => {
          seg7s?.dispatchEvent(
            new dom.window.MouseEvent("click", { bubbles: true }),
          );
        });
        expect(Reflect.get(micAudio, "currentTime")).toBe(5);
        expect(Reflect.get(sysAudio, "currentTime")).toBe(7);

        await dom.flush(() => {
          micAudio.dispatchEvent(new dom.window.Event("timeupdate"));
        });
        expect(
          slot.container
            .querySelector('[data-slot="playback-offset-ms"]')
            ?.getAttribute("data-current-ms"),
        ).toBe("7000");
        expect(
          slot.container.querySelector('[data-slot="playback-offset-ms"]')
            ?.textContent,
        ).toContain("00:07");

        await dom.flush(() => {
          slot.container
            .querySelector('[aria-label="Play recording"]')
            ?.dispatchEvent(
              new dom.window.MouseEvent("click", { bubbles: true }),
            );
        });
        expect(micCtl.playCount()).toBe(0);
        expect(Reflect.get(micAudio, "paused")).toBe(true);
        expect(sysCtl.playCount()).toBe(1);
        expect(Reflect.get(sysAudio, "paused")).toBe(false);
        expect(Reflect.get(sysAudio, "currentTime")).toBe(7);

        await dom.flush(() => {
          micAudio.dispatchEvent(new dom.window.Event("timeupdate"));
        });
        expect(
          slot.container
            .querySelector('[data-slot="playback-offset-ms"]')
            ?.getAttribute("data-current-ms"),
        ).toBe("7000");

        await dom.flush(() => {
          Reflect.set(sysAudio, "currentTime", 8.25);
          sysAudio.dispatchEvent(new dom.window.Event("timeupdate"));
        });
        expect(
          slot.container
            .querySelector('[data-slot="playback-offset-ms"]')
            ?.getAttribute("data-current-ms"),
        ).toBe("8250");
      });
    } finally {
      services.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("PlaybackBar replays both tracks from zero after end despite Ogg Opus duration discrepancy", async () => {
    const workDir = await mkdtemp(
      join(tmpdir(), "cominutes-playback-opus-replay-"),
    );
    const services = await createDesktopServices({
      userDataDir: workDir,
      safeStorage: makeFakeSafeStorage(),
      platform: "darwin",
      disableFfmpeg: true,
    });

    try {
      const micOgg = buildSyntheticOggOpus({
        trackRole: "local_mic",
        channelCount: 1,
        frameCount: 15,
        serial: 0x5151,
      });
      const micBlob = await services.blobStore.putBlob({ chunks: [micOgg] });
      expect(micBlob.ok).toBe(true);
      if (!micBlob.ok) return;

      const sysOgg = buildSyntheticOggOpus({
        trackRole: "system_audio",
        channelCount: 1,
        frameCount: 30,
        serial: 0x5152,
      });
      const sysBlob = await services.blobStore.putBlob({ chunks: [sysOgg] });
      expect(sysBlob.ok).toBe(true);
      if (!sysBlob.ok) return;

      await services.vault.recordBlob(micBlob.value, 1_760_000_005_000);
      await services.vault.recordBlob(sysBlob.value, 1_760_000_005_000);

      await services.vault.createRecording({
        recordingId: "rec-playback-opus-replay",
        title: "Opus Discrepancy Replay",
        source: "desktop_macos",
        durationMs: 10_000,
        createdAtMs: 1_760_000_005_000,
      });
      await services.vault.attachTrack({
        recordingId: "rec-playback-opus-replay",
        trackRole: "local_mic",
        blobId: micBlob.value.blobId,
      });
      await services.vault.attachTrack({
        recordingId: "rec-playback-opus-replay",
        trackRole: "system_audio",
        blobId: sysBlob.value.blobId,
      });

      const inProcess = createInProcessPreloadApi(services);
      await withRendererDom("http://localhost:3000/", async (dom) => {
        const slot = dom.createSlot("playback-opus-replay-root");
        await slot.render(
          createElement(DesktopApp, {
            api: inProcess.api,
            initialView: "workspace",
          }),
        );
        await dom.waitFor(
          () => slot.container.querySelectorAll("audio").length === 2,
          "dual-track audio elements mounted",
        );

        const dualAudios = Array.from(slot.container.querySelectorAll("audio"));
        const micAudio = dualAudios[0];
        const sysAudio = dualAudios[1];
        expect(micAudio).toBeDefined();
        expect(sysAudio).toBeDefined();
        if (micAudio === undefined || sysAudio === undefined) return;

        const micCtl = configurePlaybackMedia(dom.window, micAudio, 5.0065);
        const sysCtl = configurePlaybackMedia(dom.window, sysAudio, 10.0065);

        await dom.flush(() => {
          slot.container
            .querySelector('[aria-label="Play recording"]')
            ?.dispatchEvent(
              new dom.window.MouseEvent("click", { bubbles: true }),
            );
        });
        expect(micCtl.playCount()).toBe(1);
        expect(sysCtl.playCount()).toBe(1);

        await dom.flush(() => {
          micCtl.finishAtEnd();
        });
        await dom.flush(() => {
          sysCtl.finishAtEnd();
        });
        expect(
          slot.container
            .querySelector('[data-component="playback-bar"]')
            ?.getAttribute("data-playing"),
        ).toBe("false");
        expect(
          slot.container
            .querySelector('[data-slot="playback-offset-ms"]')
            ?.getAttribute("data-current-ms"),
        ).toBe("10000");

        await dom.flush(() => {
          slot.container
            .querySelector('[aria-label="Play recording"]')
            ?.dispatchEvent(
              new dom.window.MouseEvent("click", { bubbles: true }),
            );
        });
        expect(
          slot.container
            .querySelector('[data-component="playback-bar"]')
            ?.getAttribute("data-playing"),
        ).toBe("true");
        expect(
          slot.container
            .querySelector('[data-slot="playback-offset-ms"]')
            ?.getAttribute("data-current-ms"),
        ).toBe("0");
        expect(Reflect.get(micAudio, "currentTime")).toBe(0);
        expect(Reflect.get(sysAudio, "currentTime")).toBe(0);
        expect(micCtl.playCount()).toBe(2);
        expect(sysCtl.playCount()).toBe(2);
        expect(Reflect.get(micAudio, "paused")).toBe(false);
        expect(Reflect.get(sysAudio, "paused")).toBe(false);
      });
    } finally {
      services.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("PlaybackBar syncs live clock on pause after mic end with stale timeupdate and does not restart finished mic on resume", async () => {
    const workDir = await mkdtemp(
      join(tmpdir(), "cominutes-playback-stale-pause-"),
    );
    const services = await createDesktopServices({
      userDataDir: workDir,
      safeStorage: makeFakeSafeStorage(),
      platform: "darwin",
      disableFfmpeg: true,
    });

    try {
      const micOgg = buildSyntheticOggOpus({
        trackRole: "local_mic",
        channelCount: 1,
        frameCount: 15,
        serial: 0x5161,
      });
      const micBlob = await services.blobStore.putBlob({ chunks: [micOgg] });
      expect(micBlob.ok).toBe(true);
      if (!micBlob.ok) return;

      const sysOgg = buildSyntheticOggOpus({
        trackRole: "system_audio",
        channelCount: 1,
        frameCount: 30,
        serial: 0x5162,
      });
      const sysBlob = await services.blobStore.putBlob({ chunks: [sysOgg] });
      expect(sysBlob.ok).toBe(true);
      if (!sysBlob.ok) return;

      await services.vault.recordBlob(micBlob.value, 1_760_000_006_000);
      await services.vault.recordBlob(sysBlob.value, 1_760_000_006_000);

      await services.vault.createRecording({
        recordingId: "rec-playback-stale-pause",
        title: "Stale Timeupdate Pause",
        source: "desktop_macos",
        durationMs: 10_000,
        createdAtMs: 1_760_000_006_000,
      });
      await services.vault.attachTrack({
        recordingId: "rec-playback-stale-pause",
        trackRole: "local_mic",
        blobId: micBlob.value.blobId,
      });
      await services.vault.attachTrack({
        recordingId: "rec-playback-stale-pause",
        trackRole: "system_audio",
        blobId: sysBlob.value.blobId,
      });

      const inProcess = createInProcessPreloadApi(services);
      await withRendererDom("http://localhost:3000/", async (dom) => {
        const slot = dom.createSlot("playback-stale-pause-root");
        await slot.render(
          createElement(DesktopApp, {
            api: inProcess.api,
            initialView: "workspace",
          }),
        );
        await dom.waitFor(
          () => slot.container.querySelectorAll("audio").length === 2,
          "dual-track audio elements mounted",
        );

        const dualAudios = Array.from(slot.container.querySelectorAll("audio"));
        const micAudio = dualAudios[0];
        const sysAudio = dualAudios[1];
        expect(micAudio).toBeDefined();
        expect(sysAudio).toBeDefined();
        if (micAudio === undefined || sysAudio === undefined) return;

        const micCtl = configurePlaybackMedia(dom.window, micAudio, 5.0065);
        const sysCtl = configurePlaybackMedia(dom.window, sysAudio, 10.0065);

        await dom.flush(() => {
          slot.container
            .querySelector('[aria-label="Play recording"]')
            ?.dispatchEvent(
              new dom.window.MouseEvent("click", { bubbles: true }),
            );
        });
        expect(micCtl.playCount()).toBe(1);
        expect(sysCtl.playCount()).toBe(1);

        await dom.flush(() => {
          Reflect.set(micAudio, "currentTime", 4.855);
          Reflect.set(sysAudio, "currentTime", 4.855);
          micAudio.dispatchEvent(new dom.window.Event("timeupdate"));
        });
        expect(
          slot.container
            .querySelector('[data-slot="playback-offset-ms"]')
            ?.getAttribute("data-current-ms"),
        ).toBe("4855");

        await dom.flush(() => {
          micCtl.finishAtEnd();
          Reflect.set(sysAudio, "currentTime", 5.044);
        });
        expect(
          slot.container
            .querySelector('[data-component="playback-bar"]')
            ?.getAttribute("data-playing"),
        ).toBe("true");
        expect(
          slot.container
            .querySelector('[data-slot="playback-offset-ms"]')
            ?.getAttribute("data-current-ms"),
        ).toBe("4855");

        await dom.flush(() => {
          slot.container
            .querySelector('[aria-label="Pause playback"]')
            ?.dispatchEvent(
              new dom.window.MouseEvent("click", { bubbles: true }),
            );
        });
        expect(
          slot.container
            .querySelector('[data-component="playback-bar"]')
            ?.getAttribute("data-playing"),
        ).toBe("false");
        expect(
          slot.container
            .querySelector('[data-slot="playback-offset-ms"]')
            ?.getAttribute("data-current-ms"),
        ).toBe("5044");
        expect(Reflect.get(sysAudio, "paused")).toBe(true);
        expect(Reflect.get(sysAudio, "currentTime")).toBe(5.044);
        expect(Reflect.get(micAudio, "paused")).toBe(true);
        expect(Reflect.get(micAudio, "ended")).toBe(true);
        expect(Reflect.get(micAudio, "currentTime")).toBe(5.0065);

        await dom.flush(() => {
          slot.container
            .querySelector('[aria-label="Play recording"]')
            ?.dispatchEvent(
              new dom.window.MouseEvent("click", { bubbles: true }),
            );
        });
        expect(micCtl.playCount()).toBe(1);
        expect(Reflect.get(micAudio, "paused")).toBe(true);
        expect(Reflect.get(micAudio, "ended")).toBe(true);
        expect(Reflect.get(micAudio, "currentTime")).toBe(5.0065);
        expect(sysCtl.playCount()).toBe(2);
        expect(Reflect.get(sysAudio, "paused")).toBe(false);
        expect(Reflect.get(sysAudio, "currentTime")).toBe(5.044);
      });
    } finally {
      services.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("PlaybackBar seeks backward onto an ended shorter track while paused and resumes both tracks", async () => {
    const workDir = await mkdtemp(
      join(tmpdir(), "cominutes-playback-seek-back-ended-"),
    );
    const services = await createDesktopServices({
      userDataDir: workDir,
      safeStorage: makeFakeSafeStorage(),
      platform: "darwin",
      disableFfmpeg: true,
    });

    try {
      const micOgg = buildSyntheticOggOpus({
        trackRole: "local_mic",
        channelCount: 1,
        frameCount: 15,
        serial: 0x5171,
      });
      const micBlob = await services.blobStore.putBlob({ chunks: [micOgg] });
      expect(micBlob.ok).toBe(true);
      if (!micBlob.ok) return;

      const sysOgg = buildSyntheticOggOpus({
        trackRole: "system_audio",
        channelCount: 1,
        frameCount: 30,
        serial: 0x5172,
      });
      const sysBlob = await services.blobStore.putBlob({ chunks: [sysOgg] });
      expect(sysBlob.ok).toBe(true);
      if (!sysBlob.ok) return;

      await services.vault.recordBlob(micBlob.value, 1_760_000_007_000);
      await services.vault.recordBlob(sysBlob.value, 1_760_000_007_000);

      await services.vault.createRecording({
        recordingId: "rec-playback-seek-back-ended",
        title: "Seek Backward After Mic End",
        source: "desktop_macos",
        durationMs: 10_000,
        createdAtMs: 1_760_000_007_000,
      });
      await services.vault.attachTrack({
        recordingId: "rec-playback-seek-back-ended",
        trackRole: "local_mic",
        blobId: micBlob.value.blobId,
      });
      await services.vault.attachTrack({
        recordingId: "rec-playback-seek-back-ended",
        trackRole: "system_audio",
        blobId: sysBlob.value.blobId,
      });
      await services.vault.upsertTranscriptSegments(
        "rec-playback-seek-back-ended",
        [
          {
            segmentId: "seg-back-2s",
            trackRole: "local_mic",
            speakerLabel: "Vault Owner",
            startMs: 2_000,
            endMs: 3_000,
            text: "Earlier mic line",
            revision: 1,
          },
        ],
      );

      const inProcess = createInProcessPreloadApi(services);
      await withRendererDom("http://localhost:3000/", async (dom) => {
        const slot = dom.createSlot("playback-seek-back-ended-root");
        await slot.render(
          createElement(DesktopApp, {
            api: inProcess.api,
            initialView: "workspace",
          }),
        );
        await dom.waitFor(
          () => slot.container.querySelectorAll("audio").length === 2,
          "dual-track audio elements mounted",
        );

        const dualAudios = Array.from(slot.container.querySelectorAll("audio"));
        const micAudio = dualAudios[0];
        const sysAudio = dualAudios[1];
        expect(micAudio).toBeDefined();
        expect(sysAudio).toBeDefined();
        if (micAudio === undefined || sysAudio === undefined) return;

        const micCtl = configurePlaybackMedia(dom.window, micAudio, 5.0065);
        const sysCtl = configurePlaybackMedia(dom.window, sysAudio, 10.0065);

        await dom.flush(() => {
          slot.container
            .querySelector('[aria-label="Play recording"]')
            ?.dispatchEvent(
              new dom.window.MouseEvent("click", { bubbles: true }),
            );
        });
        await dom.flush(() => {
          Reflect.set(micAudio, "currentTime", 4.855);
          Reflect.set(sysAudio, "currentTime", 4.855);
          micAudio.dispatchEvent(new dom.window.Event("timeupdate"));
        });
        await dom.flush(() => {
          micCtl.finishAtEnd();
          Reflect.set(sysAudio, "currentTime", 5.044);
        });
        await dom.flush(() => {
          slot.container
            .querySelector('[aria-label="Pause playback"]')
            ?.dispatchEvent(
              new dom.window.MouseEvent("click", { bubbles: true }),
            );
        });
        expect(
          slot.container
            .querySelector('[data-slot="playback-offset-ms"]')
            ?.getAttribute("data-current-ms"),
        ).toBe("5044");

        const seg2s = slot.container.querySelector(
          '[data-word-start-ms="2000"]',
        );
        expect(seg2s).not.toBeNull();
        await dom.flush(() => {
          seg2s?.dispatchEvent(
            new dom.window.MouseEvent("click", { bubbles: true }),
          );
        });
        expect(
          slot.container
            .querySelector('[data-slot="playback-offset-ms"]')
            ?.getAttribute("data-current-ms"),
        ).toBe("2000");
        expect(Reflect.get(micAudio, "currentTime")).toBe(2);
        expect(Reflect.get(sysAudio, "currentTime")).toBe(2);
        expect(Reflect.get(micAudio, "ended")).toBe(false);
        expect(micCtl.playCount()).toBe(1);
        expect(sysCtl.playCount()).toBe(1);

        await dom.flush(() => {
          slot.container
            .querySelector('[aria-label="Play recording"]')
            ?.dispatchEvent(
              new dom.window.MouseEvent("click", { bubbles: true }),
            );
        });
        expect(
          slot.container
            .querySelector('[data-component="playback-bar"]')
            ?.getAttribute("data-playing"),
        ).toBe("true");
        expect(micCtl.playCount()).toBe(2);
        expect(sysCtl.playCount()).toBe(2);
        expect(Reflect.get(micAudio, "paused")).toBe(false);
        expect(Reflect.get(sysAudio, "paused")).toBe(false);
        expect(Reflect.get(micAudio, "currentTime")).toBe(2);
        expect(Reflect.get(sysAudio, "currentTime")).toBe(2);
      });
    } finally {
      services.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("Owner Scratchpad tracks debounce timers per recording and flushes departing recording on switch", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-scratchpad-"));
    const services = await createDesktopServices({
      userDataDir: workDir,
      safeStorage: makeFakeSafeStorage(),
      platform: "darwin",
      disableFfmpeg: true,
    });

    try {
      await services.vault.createRecording({
        recordingId: "rec-pad-a",
        title: "Meeting Alpha",
        source: "desktop_macos",
        durationMs: 10_000,
        createdAtMs: 1_760_100_002_000,
      });
      await services.vault.createRecording({
        recordingId: "rec-pad-b",
        title: "Meeting Beta",
        source: "desktop_macos",
        durationMs: 10_000,
        createdAtMs: 1_760_100_001_000,
      });

      const inProcess = createInProcessPreloadApi(services);
      await withRendererDom("http://localhost:3000/", async (dom) => {
        const slot = dom.createSlot("scratchpad-root");
        await slot.render(
          createElement(DesktopApp, {
            api: inProcess.api,
            initialView: "workspace",
          }),
        );
        await dom.waitFor(
          () =>
            Reflect.get(
              slot.container.querySelector('[aria-label="Meeting title"]') ??
                {},
              "value",
            ) === "Meeting Alpha",
          "Meeting Alpha selected",
        );

        const padA = slot.container.querySelector(
          '[aria-label="Owner scratchpad"]',
        );
        expect(padA).not.toBeNull();
        await dom.flush(() => {
          setControlValue(dom.window, padA, "Draft note for Alpha");
        });

        const betaBtn = slot.container.querySelector(
          '[aria-label="Open meeting Meeting Beta"]',
        );
        expect(betaBtn).not.toBeNull();
        await dom.flush(() => {
          betaBtn?.dispatchEvent(
            new dom.window.MouseEvent("click", { bubbles: true }),
          );
        });
        await dom.waitFor(
          () =>
            Reflect.get(
              slot.container.querySelector('[aria-label="Meeting title"]') ??
                {},
              "value",
            ) === "Meeting Beta",
          "switched to Meeting Beta",
        );

        const padB = slot.container.querySelector(
          '[aria-label="Owner scratchpad"]',
        );
        expect(padB).not.toBeNull();
        await dom.flush(() => {
          setControlValue(dom.window, padB, "Draft note for Beta");
        });

        await dom.flush(async () => {
          await new Promise<void>((resolve) => setTimeout(resolve, 420));
        });

        const savedA = await services.metadata.getScratchpad("rec-pad-a");
        const savedB = await services.metadata.getScratchpad("rec-pad-b");
        expect(savedA.ok).toBe(true);
        expect(savedB.ok).toBe(true);
        if (savedA.ok) {
          expect(savedA.value?.markdownText).toBe("Draft note for Alpha");
        }
        if (savedB.ok) {
          expect(savedB.value?.markdownText).toBe("Draft note for Beta");
        }
      });
    } finally {
      services.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("Main Window and Mini-Recorder synchronize capture recording state and VU telemetry across windows", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-cross-win-"));
    let clock = 1_760_400_000_000;
    const tick = (): number => {
      clock += 100;
      return clock;
    };
    let emitBridgeTelemetry:
      ((event: CaptureTelemetryEvent) => void) | undefined;

    const services = await createDesktopServices({
      userDataDir: workDir,
      safeStorage: makeFakeSafeStorage(),
      platform: "darwin",
      captureRunner: createSyntheticTestCaptureRunner(tick),
      disableFfmpeg: true,
      nowMs: tick,
      onTelemetry: (event) => {
        emitBridgeTelemetry?.(event);
      },
    });

    try {
      const inProcess = createInProcessPreloadApi(services);
      emitBridgeTelemetry = inProcess.emitTelemetry;

      await withRendererDom("http://localhost:3000/", async (dom) => {
        const mainSlot = dom.createSlot("main-window-root");
        const miniSlot = dom.createSlot("mini-recorder-root");

        await mainSlot.render(
          createElement(DesktopApp, {
            api: inProcess.api,
            initialView: "workspace",
          }),
        );
        await miniSlot.render(
          createElement(DesktopApp, {
            api: inProcess.api,
            initialView: "menubar",
          }),
        );
        await dom.waitFor(
          () =>
            mainSlot.container.querySelector(
              '[aria-label="Start Recording"]',
            ) !== null &&
            miniSlot.container.querySelector(
              '[data-component="mini-recorder-view"]',
            ) !== null,
          "both Main Window and Mini-Recorder mounted",
        );

        const startInMain = mainSlot.container.querySelector(
          '[aria-label="Start Recording"]',
        );
        await dom.flush(() => {
          startInMain?.dispatchEvent(
            new dom.window.MouseEvent("click", { bubbles: true }),
          );
        });

        await dom.waitFor(
          () =>
            miniSlot.container
              .querySelector('[data-component="mini-recorder-view"]')
              ?.getAttribute("data-recording") === "true",
          "Mini-Recorder transitions to data-recording=true when Main Window starts capture",
          1_500,
        );
        expect(
          miniSlot.container.querySelector('[aria-label="Stop Recording"]'),
        ).not.toBeNull();

        const liveCaptureState = services.capture.getState();
        expect(liveCaptureState.status).toBe("Recording");
        if (liveCaptureState.status !== "Recording") return;

        await dom.flush(() => {
          inProcess.emitTelemetry({
            type: "vu",
            sessionId: liveCaptureState.sessionId,
            localMic: {
              track: "local_mic",
              rms: 0.71,
              peak: 0.89,
              clipping: false,
            },
            systemAudio: {
              track: "system_audio",
              rms: 0.44,
              peak: 0.65,
              clipping: false,
            },
            timestampMs: tick(),
          });
        });
        expect(
          miniSlot.container
            .querySelector('[data-vu-track="local_mic"]')
            ?.getAttribute("data-vu-rms"),
        ).toBe("0.710");
        expect(
          miniSlot.container
            .querySelector('[data-vu-track="system_audio"]')
            ?.getAttribute("data-vu-rms"),
        ).toBe("0.440");

        const stopInMini = miniSlot.container.querySelector(
          '[aria-label="Stop Recording"]',
        );
        await dom.flush(() => {
          stopInMini?.dispatchEvent(
            new dom.window.MouseEvent("click", { bubbles: true }),
          );
        });

        await dom.waitFor(
          () =>
            miniSlot.container
              .querySelector('[data-component="mini-recorder-view"]')
              ?.getAttribute("data-recording") === "false" &&
            mainSlot.container.querySelector(
              '[aria-label="Start Recording"]',
            ) !== null &&
            mainSlot.container.querySelector(
              '[data-track-role="local_mic"]',
            ) !== null,
          "Stopping in Mini-Recorder returns Main Window to idle and displays sealed recording",
        );
      });
    } finally {
      services.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("Mini-Recorder Stop Recording succeeds immediately on ready even when runner.start() resolves 50 ms after emitting ready", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-start-race-"));
    let clock = 1_760_410_000_000;
    const tick = (): number => {
      clock += 100;
      return clock;
    };
    let emitBridgeTelemetry:
      ((event: CaptureTelemetryEvent) => void) | undefined;

    const baseRunner = createSyntheticTestCaptureRunner(tick);
    const delayedStartRunner: CaptureProcessRunner = {
      async start(req) {
        const started = await baseRunner.start(req);
        await new Promise<void>((resolve) => setTimeout(resolve, 50));
        return started;
      },
      recover(sessionDir) {
        return baseRunner.recover(sessionDir);
      },
    };

    const services = await createDesktopServices({
      userDataDir: workDir,
      safeStorage: makeFakeSafeStorage(),
      platform: "darwin",
      captureRunner: delayedStartRunner,
      disableFfmpeg: true,
      nowMs: tick,
      onTelemetry: (event) => {
        emitBridgeTelemetry?.(event);
      },
    });

    try {
      const inProcess = createInProcessPreloadApi(services);
      emitBridgeTelemetry = inProcess.emitTelemetry;

      await withRendererDom("http://localhost:3000/", async (dom) => {
        const mainSlot = dom.createSlot("main-window-delayed-start");
        const miniSlot = dom.createSlot("mini-recorder-delayed-start");

        await mainSlot.render(
          createElement(DesktopApp, {
            api: inProcess.api,
            initialView: "workspace",
          }),
        );
        await miniSlot.render(
          createElement(DesktopApp, {
            api: inProcess.api,
            initialView: "menubar",
          }),
        );
        await dom.waitFor(
          () =>
            mainSlot.container.querySelector(
              '[aria-label="Start Recording"]',
            ) !== null &&
            miniSlot.container.querySelector(
              '[data-component="mini-recorder-view"]',
            ) !== null,
          "both windows mounted for delayed-start race test",
        );

        const startInMain = mainSlot.container.querySelector(
          '[aria-label="Start Recording"]',
        );
        await dom.flush(() => {
          startInMain?.dispatchEvent(
            new dom.window.MouseEvent("click", { bubbles: true }),
          );
        });

        await dom.waitFor(
          () =>
            miniSlot.container
              .querySelector('[data-component="mini-recorder-view"]')
              ?.getAttribute("data-recording") === "true",
          "Mini-Recorder enters data-recording=true after delayed runner.start() commits",
          1_500,
        );

        const stateOnMiniRecording = services.capture.getState();
        const stopInMini = miniSlot.container.querySelector(
          '[aria-label="Stop Recording"]',
        );
        expect(stopInMini).not.toBeNull();
        await dom.flush(() => {
          stopInMini?.dispatchEvent(
            new dom.window.MouseEvent("click", { bubbles: true }),
          );
        });

        await dom.waitFor(
          () =>
            services.capture.getState().status === "Sealed" &&
            miniSlot.container
              .querySelector('[data-component="mini-recorder-view"]')
              ?.getAttribute("data-recording") === "false" &&
            mainSlot.container.querySelector(
              '[aria-label="Start Recording"]',
            ) !== null &&
            mainSlot.container.querySelector(
              '[data-track-role="local_mic"]',
            ) !== null,
          "Immediate Stop Recording upon Mini-Recorder ready seals cleanly",
          1_500,
        );
        expect(stateOnMiniRecording.status).toBe("Recording");
      });
    } finally {
      if (services.capture.hasActiveOrPendingCapture()) {
        await services.capture.simulateCrashForTest();
      }
      services.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("main.tsx prefers live Electron preload over ?demo=1 and never loads demo bridge when preload is present", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-preload-prio-"));
    const services = await createDesktopServices({
      userDataDir: workDir,
      safeStorage: makeFakeSafeStorage(),
      platform: "darwin",
      disableFfmpeg: true,
    });

    try {
      await services.vault.createRecording({
        recordingId: "rec-live-preload-1",
        title: "Live Vault Recording Only",
        source: "desktop_macos",
        durationMs: 8_000,
        createdAtMs: 1_760_500_000_000,
      });
      const inProcess = createInProcessPreloadApi(services);

      await withRendererDom("http://localhost:3000/?demo=1", async (dom) => {
        const rootEl = dom.window.document.createElement("div");
        rootEl.id = "root";
        dom.window.document.body.appendChild(rootEl);
        Reflect.set(dom.window, "cominutesDesktop", inProcess.api);
        Reflect.set(dom.window, "cominutes", inProcess.api);

        const { mountDesktopRenderer } = await import("../src/renderer/main");
        let mountedRoot: Root | undefined;
        await dom.flush(async () => {
          mountedRoot = await mountDesktopRenderer();
        });
        try {
          await dom.waitFor(
            () =>
              (rootEl.textContent ?? "").includes(
                "Live Vault Recording Only",
              ) ||
              (rootEl.textContent ?? "").includes(
                "Q1 Vault Architecture Review",
              ),
            "renderer mounted into #root",
          );

          expect(rootEl.textContent ?? "").toContain(
            "Live Vault Recording Only",
          );
          expect(rootEl.textContent ?? "").not.toContain(
            "Q1 Vault Architecture Review",
          );
        } finally {
          if (mountedRoot !== undefined) {
            const toUnmount = mountedRoot;
            await dom.flush(() => {
              toUnmount.unmount();
            });
          }
        }

        let demoLoaderCalls = 0;
        const resolved = await resolveRendererPreloadApi(
          { cominutesDesktop: inProcess.api },
          { demo: true, demoRecording: true },
          async () => {
            demoLoaderCalls += 1;
            return inProcess.api;
          },
        );
        expect(resolved).toBe(inProcess.api);
        expect(demoLoaderCalls).toBe(0);

        const resolvedDemoOnly = await resolveRendererPreloadApi(
          {},
          { demo: true, demoRecording: false },
          async () => {
            demoLoaderCalls += 1;
            return inProcess.api;
          },
        );
        expect(resolvedDemoOnly).toBe(inProcess.api);
        expect(demoLoaderCalls).toBe(1);

        const resolvedNone = await resolveRendererPreloadApi(
          {},
          { demo: false, demoRecording: false },
          async () => {
            demoLoaderCalls += 1;
            return inProcess.api;
          },
        );
        expect(resolvedNone).toBeUndefined();
        expect(demoLoaderCalls).toBe(1);
      });
    } finally {
      services.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("Owner Scratchpad serializes per-recording saves across switches and unmount, and discards stale getRecordingDetail responses", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-scratchpad-seq-"));
    const services = await createDesktopServices({
      userDataDir: workDir,
      safeStorage: makeFakeSafeStorage(),
      platform: "darwin",
      disableFfmpeg: true,
    });

    try {
      await services.vault.createRecording({
        recordingId: "rec-seq-a",
        title: "Meeting Alpha",
        source: "desktop_macos",
        durationMs: 10_000,
        createdAtMs: 1_760_100_002_000,
      });
      await services.vault.createRecording({
        recordingId: "rec-seq-b",
        title: "Meeting Beta",
        source: "desktop_macos",
        durationMs: 10_000,
        createdAtMs: 1_760_100_001_000,
      });

      const inProcess = createInProcessPreloadApi(services);
      const origSaveScratchpad = inProcess.api.recordings.saveScratchpad;
      const origGetRecording = inProcess.api.recordings.get;
      let releaseAlphaSave: (() => void) | undefined;
      const alphaSaveGate = new Promise<void>((resolve) => {
        releaseAlphaSave = resolve;
      });
      let alphaSaveStarted = false;
      const alphaSaveEvents: string[] = [];

      const wrappedApi = {
        ...inProcess.api,
        recordings: {
          ...inProcess.api.recordings,
          saveScratchpad: async (
            req: Parameters<typeof origSaveScratchpad>[0],
          ) => {
            if (req.recordingId === "rec-seq-a") {
              alphaSaveEvents.push(`start:${req.markdownText}`);
              if (req.markdownText === "Draft note for Alpha") {
                alphaSaveStarted = true;
                await alphaSaveGate;
              }
              const res = await origSaveScratchpad(req);
              alphaSaveEvents.push(`end:${req.markdownText}`);
              return res;
            }
            return origSaveScratchpad(req);
          },
        },
      };

      await withRendererDom("http://localhost:3000/", async (dom) => {
        const slot = dom.createSlot("scratchpad-seq-root");
        const getTitle = (): unknown =>
          Reflect.get(
            slot.container.querySelector('[aria-label="Meeting title"]') ?? {},
            "value",
          );
        const getPad = () =>
          slot.container.querySelector('[aria-label="Owner scratchpad"]');
        const openMeeting = async (title: string): Promise<void> => {
          const btn = slot.container.querySelector(
            `[aria-label="Open meeting ${title}"]`,
          );
          expect(btn).not.toBeNull();
          await dom.flush(() => {
            btn?.dispatchEvent(
              new dom.window.MouseEvent("click", { bubbles: true }),
            );
          });
        };

        await slot.render(
          createElement(DesktopApp, {
            api: wrappedApi,
            initialView: "workspace",
          }),
        );
        await dom.waitFor(
          () => getTitle() === "Meeting Alpha",
          "Meeting Alpha selected",
        );

        await dom.flush(() => {
          setControlValue(dom.window, getPad(), "Draft note for Alpha");
        });
        await dom.waitFor(
          () => alphaSaveStarted,
          "first Alpha save entered IPC",
          1_500,
        );

        await openMeeting("Meeting Beta");
        await dom.waitFor(
          () => getTitle() === "Meeting Beta",
          "Meeting Beta selected while Alpha save is in flight",
        );
        await dom.flush(() => {
          setControlValue(dom.window, getPad(), "Draft note for Beta");
        });

        await openMeeting("Meeting Alpha");
        await dom.waitFor(
          () => getTitle() === "Meeting Alpha",
          "returned to Meeting Alpha",
        );
        await dom.flush(() => {
          setControlValue(dom.window, getPad(), "Newest Alpha");
        });

        await slot.unmount();
        await new Promise<void>((resolve) => setTimeout(resolve, 30));
        releaseAlphaSave?.();
        await new Promise<void>((resolve) => setTimeout(resolve, 50));

        const savedA = await services.metadata.getScratchpad("rec-seq-a");
        const savedB = await services.metadata.getScratchpad("rec-seq-b");
        expect(savedA.ok).toBe(true);
        expect(savedB.ok).toBe(true);
        if (savedA.ok) {
          expect(savedA.value?.markdownText).toBe("Newest Alpha");
        }
        if (savedB.ok) {
          expect(savedB.value?.markdownText).toBe("Draft note for Beta");
        }
        expect(alphaSaveEvents).toEqual([
          "start:Draft note for Alpha",
          "end:Draft note for Alpha",
          "start:Newest Alpha",
          "end:Newest Alpha",
        ]);
      });

      let releaseDelayedBetaGet: (() => void) | undefined;
      const delayedBetaGetGate = new Promise<void>((resolve) => {
        releaseDelayedBetaGet = resolve;
      });
      let betaGetInFlight = false;

      const raceApi = {
        ...inProcess.api,
        recordings: {
          ...inProcess.api.recordings,
          get: async (req: Parameters<typeof origGetRecording>[0]) => {
            const res = await origGetRecording(req);
            if (req.recordingId === "rec-seq-b") {
              betaGetInFlight = true;
              await delayedBetaGetGate;
            }
            return res;
          },
        },
      };

      await withRendererDom("http://localhost:3000/", async (dom) => {
        const slot = dom.createSlot("nav-race-root");
        const getTitle = (): unknown =>
          Reflect.get(
            slot.container.querySelector('[aria-label="Meeting title"]') ?? {},
            "value",
          );
        const getPadValue = (): unknown =>
          Reflect.get(
            slot.container.querySelector('[aria-label="Owner scratchpad"]') ??
              {},
            "value",
          );
        const openMeeting = async (title: string): Promise<void> => {
          const btn = slot.container.querySelector(
            `[aria-label="Open meeting ${title}"]`,
          );
          expect(btn).not.toBeNull();
          await dom.flush(() => {
            btn?.dispatchEvent(
              new dom.window.MouseEvent("click", { bubbles: true }),
            );
          });
        };

        await slot.render(
          createElement(DesktopApp, {
            api: raceApi,
            initialView: "workspace",
          }),
        );
        await dom.waitFor(
          () => getTitle() === "Meeting Alpha",
          "Meeting Alpha initially mounted",
        );

        await openMeeting("Meeting Beta");
        await dom.waitFor(
          () => betaGetInFlight,
          "Meeting Beta getRecordingDetail in flight",
        );

        await openMeeting("Meeting Alpha");
        await dom.flush(() => {
          setControlValue(
            dom.window,
            slot.container.querySelector('[aria-label="Owner scratchpad"]'),
            "Fresh Alpha After Race",
          );
        });

        await dom.flush(async () => {
          releaseDelayedBetaGet?.();
          await new Promise<void>((resolve) => setTimeout(resolve, 30));
        });

        expect(getTitle()).toBe("Meeting Alpha");
        expect(getPadValue()).toBe("Fresh Alpha After Race");
      });
    } finally {
      services.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("Main Window exits recording immediately on sealed telemetry and stays synchronized across an 800ms delayed seal", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-slow-seal-"));
    let clock = 1_760_410_000_000;
    const tick = (): number => {
      clock += 100;
      return clock;
    };
    let emitBridgeTelemetry:
      ((event: CaptureTelemetryEvent) => void) | undefined;

    const baseRunner = createSyntheticTestCaptureRunner(tick);
    const delayedSealRunner = {
      ...baseRunner,
      async start(req: Parameters<typeof baseRunner.start>[0]) {
        const started = await baseRunner.start(req);
        if (!started.ok) return started;
        return {
          ok: true as const,
          value: {
            ...started.value,
            async stopAndSeal() {
              const res = await started.value.stopAndSeal();
              await new Promise<void>((resolve) => setTimeout(resolve, 800));
              return res;
            },
          },
        };
      },
    };

    const services = await createDesktopServices({
      userDataDir: workDir,
      safeStorage: makeFakeSafeStorage(),
      platform: "darwin",
      captureRunner: delayedSealRunner,
      disableFfmpeg: true,
      nowMs: tick,
      onTelemetry: (event) => {
        emitBridgeTelemetry?.(event);
      },
    });

    try {
      const inProcess = createInProcessPreloadApi(services);
      emitBridgeTelemetry = inProcess.emitTelemetry;

      await withRendererDom("http://localhost:3000/", async (dom) => {
        const mainSlot = dom.createSlot("slow-seal-main");
        const miniSlot = dom.createSlot("slow-seal-mini");

        await mainSlot.render(
          createElement(DesktopApp, {
            api: inProcess.api,
            initialView: "workspace",
          }),
        );
        await miniSlot.render(
          createElement(DesktopApp, {
            api: inProcess.api,
            initialView: "menubar",
          }),
        );
        await dom.waitFor(
          () =>
            mainSlot.container.querySelector(
              '[aria-label="Start Recording"]',
            ) !== null &&
            miniSlot.container.querySelector(
              '[data-component="mini-recorder-view"]',
            ) !== null,
          "Main Window and Mini-Recorder mounted",
        );

        await dom.flush(() => {
          mainSlot.container
            .querySelector('[aria-label="Start Recording"]')
            ?.dispatchEvent(
              new dom.window.MouseEvent("click", { bubbles: true }),
            );
        });
        await dom.waitFor(
          () =>
            miniSlot.container
              .querySelector('[data-component="mini-recorder-view"]')
              ?.getAttribute("data-recording") === "true",
          "Mini-Recorder entered recording state",
          1_500,
        );

        await dom.flush(() => {
          miniSlot.container
            .querySelector('[aria-label="Stop Recording"]')
            ?.dispatchEvent(
              new dom.window.MouseEvent("click", { bubbles: true }),
            );
        });

        await dom.waitFor(
          () =>
            mainSlot.container.querySelector(
              '[aria-label="Stop Recording"]',
            ) === null &&
            miniSlot.container
              .querySelector('[data-component="mini-recorder-view"]')
              ?.getAttribute("data-recording") === "false",
          "both windows exit active recording immediately on sealed telemetry",
          300,
        );

        await dom.flush(async () => {
          await new Promise<void>((resolve) => setTimeout(resolve, 600));
        });
        expect(
          mainSlot.container.querySelector('[aria-label="Stop Recording"]'),
        ).toBeNull();

        await dom.waitFor(
          () =>
            mainSlot.container.querySelector(
              '[data-track-role="local_mic"]',
            ) !== null,
          "Main Window refreshes sealed recording once 800ms seal completes",
          2_500,
        );
        const state = await inProcess.api.capture.getState();
        expect(state.status).toBe("Sealed");
        expect(
          mainSlot.container.querySelector('[aria-label="Stop Recording"]'),
        ).toBeNull();
        expect(
          miniSlot.container
            .querySelector('[data-component="mini-recorder-view"]')
            ?.getAttribute("data-recording"),
        ).toBe("false");
      });
    } finally {
      services.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("terminal capture errors such as io_error with recoverable:true transition supervisor, tray, Main Window, and Mini-Recorder out of recording", async () => {
    expect(
      trayVariantForTelemetry(
        {
          type: "error",
          code: "io_error",
          message: "Disk failed",
          recoverable: true,
          timestampMs: 500,
        },
        "recording",
      ),
    ).toBe("idle");
    expect(
      trayVariantForTelemetry(
        {
          type: "error",
          code: "dropped_frame",
          message: "Transient glitch",
          recoverable: true,
          timestampMs: 501,
        },
        "recording",
      ),
    ).toBe("recording");

    const workDir = await mkdtemp(join(tmpdir(), "cominutes-term-err-"));
    let clock = 1_760_420_000_000;
    const tick = (): number => {
      clock += 100;
      return clock;
    };
    let emitBridgeTelemetry:
      ((event: CaptureTelemetryEvent) => void) | undefined;
    let injectHelperEvent: ((event: CaptureTelemetryEvent) => void) | undefined;

    const baseRunner = createSyntheticTestCaptureRunner(tick);
    const injectableRunner = {
      ...baseRunner,
      start(req: Parameters<typeof baseRunner.start>[0]) {
        injectHelperEvent = req.onEvent;
        return baseRunner.start(req);
      },
    };

    const services = await createDesktopServices({
      userDataDir: workDir,
      safeStorage: makeFakeSafeStorage(),
      platform: "darwin",
      captureRunner: injectableRunner,
      disableFfmpeg: true,
      nowMs: tick,
      onTelemetry: (event) => {
        emitBridgeTelemetry?.(event);
      },
    });

    try {
      const inProcess = createInProcessPreloadApi(services);
      emitBridgeTelemetry = inProcess.emitTelemetry;

      await withRendererDom("http://localhost:3000/", async (dom) => {
        const mainSlot = dom.createSlot("term-err-main");
        const miniSlot = dom.createSlot("term-err-mini");

        await mainSlot.render(
          createElement(DesktopApp, {
            api: inProcess.api,
            initialView: "workspace",
          }),
        );
        await miniSlot.render(
          createElement(DesktopApp, {
            api: inProcess.api,
            initialView: "menubar",
          }),
        );
        await dom.waitFor(
          () =>
            mainSlot.container.querySelector(
              '[aria-label="Start Recording"]',
            ) !== null &&
            miniSlot.container.querySelector(
              '[data-component="mini-recorder-view"]',
            ) !== null,
          "Main Window and Mini-Recorder mounted",
        );

        await dom.flush(() => {
          mainSlot.container
            .querySelector('[aria-label="Start Recording"]')
            ?.dispatchEvent(
              new dom.window.MouseEvent("click", { bubbles: true }),
            );
        });
        await dom.waitFor(
          () =>
            miniSlot.container
              .querySelector('[data-component="mini-recorder-view"]')
              ?.getAttribute("data-recording") === "true" &&
            mainSlot.container.querySelector(
              '[aria-label="Stop Recording"]',
            ) !== null,
          "both windows entered recording state",
          1_500,
        );

        await dom.flush(() => {
          injectHelperEvent?.({
            type: "error",
            code: "io_error",
            recoverable: true,
            message: "Disk failed",
            timestampMs: tick(),
          });
        });

        const state = await inProcess.api.capture.getState();
        expect(state.status).toBe("Failed");
        expect(
          mainSlot.container.querySelector('[aria-label="Stop Recording"]'),
        ).toBeNull();
        expect(
          miniSlot.container
            .querySelector('[data-component="mini-recorder-view"]')
            ?.getAttribute("data-recording"),
        ).toBe("false");
        expect(
          miniSlot.container.querySelector('[aria-label="Stop Recording"]'),
        ).toBeNull();
        expect(
          mainSlot.container.querySelector('[data-slot="workspace-banner"]')
            ?.textContent,
        ).toContain("Disk failed");
      });
    } finally {
      services.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("recording elapsed clock keeps advancing during frequent 100ms VU telemetry updates", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-clock-vu-"));
    let clock = 1_760_430_000_000;
    const tick = (): number => {
      clock += 100;
      return clock;
    };
    let emitBridgeTelemetry:
      ((event: CaptureTelemetryEvent) => void) | undefined;

    const services = await createDesktopServices({
      userDataDir: workDir,
      safeStorage: makeFakeSafeStorage(),
      platform: "darwin",
      captureRunner: createSyntheticTestCaptureRunner(tick),
      disableFfmpeg: true,
      nowMs: tick,
      onTelemetry: (event) => {
        emitBridgeTelemetry?.(event);
      },
    });

    try {
      const inProcess = createInProcessPreloadApi(services);
      emitBridgeTelemetry = inProcess.emitTelemetry;

      await withRendererDom("http://localhost:3000/", async (dom) => {
        const mainSlot = dom.createSlot("clock-vu-main");
        const miniSlot = dom.createSlot("clock-vu-mini");

        await mainSlot.render(
          createElement(DesktopApp, {
            api: inProcess.api,
            initialView: "workspace",
          }),
        );
        await miniSlot.render(
          createElement(DesktopApp, {
            api: inProcess.api,
            initialView: "menubar",
          }),
        );
        await dom.waitFor(
          () =>
            mainSlot.container.querySelector(
              '[aria-label="Start Recording"]',
            ) !== null &&
            miniSlot.container.querySelector(
              '[data-component="mini-recorder-view"]',
            ) !== null,
          "Main Window and Mini-Recorder mounted",
        );

        const startedAt = Date.now();
        await dom.flush(() => {
          inProcess.emitTelemetry({
            type: "status",
            state: "recording",
            sessionId: "vu-clock-session",
            mode: "synthetic",
            flushIntervalMs: 2_000,
            timestampMs: startedAt,
          });
        });

        for (let i = 0; i < 13; i++) {
          await dom.flush(async () => {
            await new Promise<void>((resolve) => setTimeout(resolve, 100));
            inProcess.emitTelemetry({
              type: "vu",
              sessionId: "vu-clock-session",
              localMic: {
                track: "local_mic",
                rms: 0.25,
                peak: 0.4,
                clipping: false,
              },
              systemAudio: {
                track: "system_audio",
                rms: 0.15,
                peak: 0.3,
                clipping: false,
              },
              timestampMs: Date.now(),
            });
          });
        }

        const stopBtnText =
          mainSlot.container.querySelector('[aria-label="Stop Recording"]')
            ?.textContent ?? "";
        expect(stopBtnText).toContain("00:01");
        expect(miniSlot.container.textContent ?? "").toContain("REC 00:01");
      });
    } finally {
      services.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("late same-session telemetry after Sealed or terminal Failed never resurrects recording in Main Window or Mini-Recorder", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-late-telem-"));
    let clock = 1_760_440_000_000;
    const tick = (): number => {
      clock += 100;
      return clock;
    };
    let emitBridgeTelemetry:
      ((event: CaptureTelemetryEvent) => void) | undefined;
    let injectHelperEvent: ((event: CaptureTelemetryEvent) => void) | undefined;

    const baseRunner = createSyntheticTestCaptureRunner(tick);
    const injectableRunner = {
      ...baseRunner,
      start(req: Parameters<typeof baseRunner.start>[0]) {
        injectHelperEvent = req.onEvent;
        return baseRunner.start(req);
      },
    };

    const services = await createDesktopServices({
      userDataDir: workDir,
      safeStorage: makeFakeSafeStorage(),
      platform: "darwin",
      captureRunner: injectableRunner,
      disableFfmpeg: true,
      nowMs: tick,
      onTelemetry: (event) => {
        emitBridgeTelemetry?.(event);
      },
    });

    try {
      const inProcess = createInProcessPreloadApi(services);
      emitBridgeTelemetry = inProcess.emitTelemetry;

      await withRendererDom("http://localhost:3000/", async (dom) => {
        const mainSlot = dom.createSlot("late-telem-main");
        const miniSlot = dom.createSlot("late-telem-mini");

        await mainSlot.render(
          createElement(DesktopApp, {
            api: inProcess.api,
            initialView: "workspace",
          }),
        );
        await miniSlot.render(
          createElement(DesktopApp, {
            api: inProcess.api,
            initialView: "menubar",
          }),
        );
        await dom.waitFor(
          () =>
            mainSlot.container.querySelector(
              '[aria-label="Start Recording"]',
            ) !== null &&
            miniSlot.container.querySelector(
              '[data-component="mini-recorder-view"]',
            ) !== null,
          "Main Window and Mini-Recorder mounted",
        );

        await dom.flush(() => {
          mainSlot.container
            .querySelector('[aria-label="Start Recording"]')
            ?.dispatchEvent(
              new dom.window.MouseEvent("click", { bubbles: true }),
            );
        });
        await dom.waitFor(
          () =>
            mainSlot.container.querySelector(
              '[aria-label="Stop Recording"]',
            ) !== null &&
            miniSlot.container
              .querySelector('[data-component="mini-recorder-view"]')
              ?.getAttribute("data-recording") === "true",
          "both windows active for session 1",
          1_500,
        );
        const activeState1 = await inProcess.api.capture.getState();
        expect(activeState1.status).toBe("Recording");
        if (activeState1.status !== "Recording") return;
        const sealedSessionId = activeState1.sessionId;

        await dom.flush(() => {
          miniSlot.container
            .querySelector('[aria-label="Stop Recording"]')
            ?.dispatchEvent(
              new dom.window.MouseEvent("click", { bubbles: true }),
            );
        });
        await dom.waitFor(
          () => services.capture.getState().status === "Sealed",
          "session 1 sealed",
          1_500,
        );

        const lateEvents: readonly CaptureTelemetryEvent[] = [
          {
            type: "vu",
            sessionId: sealedSessionId,
            localMic: {
              track: "local_mic",
              rms: 0.4,
              peak: 0.6,
              clipping: false,
            },
            systemAudio: {
              track: "system_audio",
              rms: 0.2,
              peak: 0.3,
              clipping: false,
            },
            timestampMs: tick(),
          },
          {
            type: "chunk_flushed",
            sessionId: sealedSessionId,
            track: "local_mic",
            sequence: 9,
            granulePosition: 96_000,
            durationMs: 2_000,
            byteLength: 2_048,
            timestampMs: tick(),
          },
          {
            type: "ready",
            sessionId: sealedSessionId,
            mode: "synthetic",
            flushIntervalMs: 2_000,
            timestampMs: tick(),
          },
        ];

        for (const lateEvent of lateEvents) {
          await dom.flush(() => {
            injectHelperEvent?.(lateEvent);
            inProcess.emitTelemetry(lateEvent);
          });
        }

        expect(
          mainSlot.container.querySelector('[aria-label="Stop Recording"]') !==
            null,
        ).toBe(false);
        expect(
          miniSlot.container
            .querySelector('[data-component="mini-recorder-view"]')
            ?.getAttribute("data-recording"),
        ).toBe("false");

        await dom.flush(() => {
          mainSlot.container
            .querySelector('[aria-label="Start Recording"]')
            ?.dispatchEvent(
              new dom.window.MouseEvent("click", { bubbles: true }),
            );
        });
        await dom.waitFor(
          () =>
            mainSlot.container.querySelector(
              '[aria-label="Stop Recording"]',
            ) !== null &&
            miniSlot.container
              .querySelector('[data-component="mini-recorder-view"]')
              ?.getAttribute("data-recording") === "true",
          "both windows active for session 2",
          1_500,
        );
        const activeState2 = await inProcess.api.capture.getState();
        expect(activeState2.status).toBe("Recording");
        if (activeState2.status !== "Recording") return;
        const failedSessionId = activeState2.sessionId;

        await dom.flush(() => {
          injectHelperEvent?.({
            type: "error",
            code: "io_error",
            recoverable: true,
            message: "Disk failed",
            timestampMs: tick(),
          });
        });
        expect((await inProcess.api.capture.getState()).status).toBe("Failed");

        await dom.flush(() => {
          const lateFailVu: CaptureTelemetryEvent = {
            type: "vu",
            sessionId: failedSessionId,
            localMic: {
              track: "local_mic",
              rms: 0.35,
              peak: 0.5,
              clipping: false,
            },
            systemAudio: {
              track: "system_audio",
              rms: 0.15,
              peak: 0.25,
              clipping: false,
            },
            timestampMs: tick(),
          };
          injectHelperEvent?.(lateFailVu);
          inProcess.emitTelemetry(lateFailVu);
        });

        expect(
          mainSlot.container.querySelector('[aria-label="Stop Recording"]') !==
            null,
        ).toBe(false);
        expect(
          miniSlot.container
            .querySelector('[data-component="mini-recorder-view"]')
            ?.getAttribute("data-recording"),
        ).toBe("false");
      });
    } finally {
      services.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("delayed getCaptureState response from before Sealed never resurrects active recording", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-delayed-state-"));
    let clock = 1_760_445_000_000;
    const tick = (): number => {
      clock += 100;
      return clock;
    };
    let emitBridgeTelemetry:
      ((event: CaptureTelemetryEvent) => void) | undefined;

    const services = await createDesktopServices({
      userDataDir: workDir,
      safeStorage: makeFakeSafeStorage(),
      platform: "darwin",
      captureRunner: createSyntheticTestCaptureRunner(tick),
      disableFfmpeg: true,
      nowMs: tick,
      onTelemetry: (event) => {
        emitBridgeTelemetry?.(event);
      },
    });

    try {
      const inProcess = createInProcessPreloadApi(services);
      emitBridgeTelemetry = inProcess.emitTelemetry;

      const origGetState = inProcess.api.capture.getState;
      let releaseDelayedRecordingGetState: (() => void) | undefined;
      const delayedRecordingGate = new Promise<void>((resolve) => {
        releaseDelayedRecordingGetState = resolve;
      });
      let heldCount = 0;

      const wrappedApi = {
        ...inProcess.api,
        capture: {
          ...inProcess.api.capture,
          getState: async () => {
            const snapshot = await origGetState();
            if (snapshot.status === "Recording" && heldCount < 2) {
              heldCount += 1;
              await delayedRecordingGate;
            }
            return snapshot;
          },
        },
      };

      await withRendererDom("http://localhost:3000/", async (dom) => {
        const mainSlot = dom.createSlot("delayed-state-main");
        const miniSlot = dom.createSlot("delayed-state-mini");

        await mainSlot.render(
          createElement(DesktopApp, {
            api: wrappedApi,
            initialView: "workspace",
          }),
        );
        await miniSlot.render(
          createElement(DesktopApp, {
            api: wrappedApi,
            initialView: "menubar",
          }),
        );
        await dom.waitFor(
          () =>
            mainSlot.container.querySelector(
              '[aria-label="Start Recording"]',
            ) !== null &&
            miniSlot.container.querySelector(
              '[data-component="mini-recorder-view"]',
            ) !== null,
          "Main Window and Mini-Recorder mounted",
        );

        await dom.flush(() => {
          mainSlot.container
            .querySelector('[aria-label="Start Recording"]')
            ?.dispatchEvent(
              new dom.window.MouseEvent("click", { bubbles: true }),
            );
        });
        await dom.waitFor(
          () =>
            services.capture.getState().status === "Recording" &&
            mainSlot.container.querySelector(
              '[aria-label="Stop Recording"]',
            ) !== null &&
            miniSlot.container
              .querySelector('[data-component="mini-recorder-view"]')
              ?.getAttribute("data-recording") === "true",
          "both windows started recording",
          1_500,
        );
        const recState = services.capture.getState();
        expect(recState.status).toBe("Recording");
        if (recState.status !== "Recording") return;

        await dom.flush(() => {
          inProcess.emitTelemetry({
            type: "ready",
            sessionId: recState.sessionId,
            mode: "synthetic",
            flushIntervalMs: 2_000,
            timestampMs: tick(),
          });
        });
        await dom.waitFor(
          () => heldCount >= 2,
          "both windows queued pre-seal getState calls",
          1_000,
        );

        await dom.flush(() => {
          miniSlot.container
            .querySelector('[aria-label="Stop Recording"]')
            ?.dispatchEvent(
              new dom.window.MouseEvent("click", { bubbles: true }),
            );
        });
        await dom.waitFor(
          () =>
            services.capture.getState().status === "Sealed" &&
            mainSlot.container.querySelector(
              '[data-track-role="local_mic"]',
            ) !== null,
          "recording sealed and refreshed in Main Window",
          2_000,
        );

        await dom.flush(async () => {
          releaseDelayedRecordingGetState?.();
          await new Promise<void>((resolve) => setTimeout(resolve, 30));
        });

        expect((await origGetState()).status).toBe("Sealed");
        expect(
          mainSlot.container.querySelector('[aria-label="Stop Recording"]') !==
            null,
        ).toBe(false);
        expect(
          miniSlot.container
            .querySelector('[data-component="mini-recorder-view"]')
            ?.getAttribute("data-recording"),
        ).toBe("false");
      });
    } finally {
      services.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("clicking Start Recording during delayed sealing keeps the post-seal recordings refresh alive", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-start-sealing-"));
    let clock = 1_760_450_000_000;
    const tick = (): number => {
      clock += 100;
      return clock;
    };
    let emitBridgeTelemetry:
      ((event: CaptureTelemetryEvent) => void) | undefined;

    const baseRunner = createSyntheticTestCaptureRunner(tick);
    const delayedSealRunner = {
      ...baseRunner,
      async start(req: Parameters<typeof baseRunner.start>[0]) {
        const started = await baseRunner.start(req);
        if (!started.ok) return started;
        return {
          ok: true as const,
          value: {
            ...started.value,
            async stopAndSeal() {
              const res = await started.value.stopAndSeal();
              await new Promise<void>((resolve) => setTimeout(resolve, 800));
              return res;
            },
          },
        };
      },
    };

    const services = await createDesktopServices({
      userDataDir: workDir,
      safeStorage: makeFakeSafeStorage(),
      platform: "darwin",
      captureRunner: delayedSealRunner,
      disableFfmpeg: true,
      nowMs: tick,
      onTelemetry: (event) => {
        emitBridgeTelemetry?.(event);
      },
    });

    try {
      const inProcess = createInProcessPreloadApi(services);
      emitBridgeTelemetry = inProcess.emitTelemetry;

      await withRendererDom("http://localhost:3000/", async (dom) => {
        const mainSlot = dom.createSlot("start-sealing-main");
        const miniSlot = dom.createSlot("start-sealing-mini");

        await mainSlot.render(
          createElement(DesktopApp, {
            api: inProcess.api,
            initialView: "workspace",
          }),
        );
        await miniSlot.render(
          createElement(DesktopApp, {
            api: inProcess.api,
            initialView: "menubar",
          }),
        );
        await dom.waitFor(
          () =>
            mainSlot.container.querySelector(
              '[aria-label="Start Recording"]',
            ) !== null &&
            miniSlot.container.querySelector(
              '[data-component="mini-recorder-view"]',
            ) !== null,
          "Main Window and Mini-Recorder mounted",
        );

        await dom.flush(() => {
          mainSlot.container
            .querySelector('[aria-label="Start Recording"]')
            ?.dispatchEvent(
              new dom.window.MouseEvent("click", { bubbles: true }),
            );
        });
        await dom.waitFor(
          () =>
            miniSlot.container
              .querySelector('[data-component="mini-recorder-view"]')
              ?.getAttribute("data-recording") === "true",
          "Mini-Recorder entered recording state",
          1_500,
        );

        await dom.flush(() => {
          miniSlot.container
            .querySelector('[aria-label="Stop Recording"]')
            ?.dispatchEvent(
              new dom.window.MouseEvent("click", { bubbles: true }),
            );
        });
        await dom.waitFor(
          () =>
            mainSlot.container.querySelector(
              '[aria-label="Start Recording"]',
            ) !== null,
          "Main Window exited recording immediately on sealed telemetry",
          300,
        );

        await dom.flush(() => {
          mainSlot.container
            .querySelector('[aria-label="Start Recording"]')
            ?.dispatchEvent(
              new dom.window.MouseEvent("click", { bubbles: true }),
            );
        });

        await dom.waitFor(
          () =>
            mainSlot.container.querySelector(
              '[data-track-role="local_mic"]',
            ) !== null,
          "Main Window still refreshes sealed recording after Start clicked during sealing",
          2_500,
        );
        expect((await inProcess.api.capture.getState()).status).toBe("Sealed");
        expect(
          mainSlot.container.querySelector('[data-track-role="local_mic"]'),
        ).not.toBeNull();
      });
    } finally {
      services.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("delayed same-recording getRecordingDetail preserves newer saved scratchpad while updating non-scratchpad fields", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-same-detail-"));
    let clock = 1_760_460_000_000;
    const tick = (): number => {
      clock += 100;
      return clock;
    };

    const services = await createDesktopServices({
      userDataDir: workDir,
      safeStorage: makeFakeSafeStorage(),
      platform: "darwin",
      disableFfmpeg: true,
      nowMs: tick,
    });

    try {
      await services.vault.createRecording({
        recordingId: "rec-same-detail",
        title: "Meeting Alpha",
        source: "desktop_macos",
        durationMs: 4_000,
        createdAtMs: tick(),
      });
      await services.metadata.saveScratchpad(
        "rec-same-detail",
        "Newest Alpha",
        tick(),
      );

      const inProcess = createInProcessPreloadApi(services);
      const origGetRecording = inProcess.api.recordings.get;
      let getCallCount = 0;
      let secondGetInFlight = false;
      let releaseSecondGet: (() => void) | undefined;
      const secondGetGate = new Promise<void>((resolve) => {
        releaseSecondGet = resolve;
      });

      const wrappedApi = {
        ...inProcess.api,
        recordings: {
          ...inProcess.api.recordings,
          get: async (req: Parameters<typeof origGetRecording>[0]) => {
            const res = await origGetRecording(req);
            if (req.recordingId === "rec-same-detail") {
              getCallCount += 1;
              if (getCallCount === 2) {
                secondGetInFlight = true;
                await secondGetGate;
                if (res.ok) {
                  return {
                    ok: true as const,
                    value: {
                      ...res.value,
                      title: "Meeting Alpha Refreshed",
                    },
                  };
                }
              }
            }
            return res;
          },
        },
      };

      await withRendererDom("http://localhost:3000/", async (dom) => {
        const slot = dom.createSlot("same-detail-root");
        const getTitle = (): unknown =>
          Reflect.get(
            slot.container.querySelector('[aria-label="Meeting title"]') ?? {},
            "value",
          );
        const getPadValue = (): unknown =>
          Reflect.get(
            slot.container.querySelector('[aria-label="Owner scratchpad"]') ??
              {},
            "value",
          );

        await slot.render(
          createElement(DesktopApp, {
            api: wrappedApi,
            initialView: "workspace",
          }),
        );
        await dom.waitFor(
          () =>
            getTitle() === "Meeting Alpha" && getPadValue() === "Newest Alpha",
          "Meeting Alpha initial detail loaded",
        );

        const openAlphaBtn = slot.container.querySelector(
          '[aria-label="Open meeting Meeting Alpha"]',
        );
        expect(openAlphaBtn).not.toBeNull();
        await dom.flush(() => {
          openAlphaBtn?.dispatchEvent(
            new dom.window.MouseEvent("click", { bubbles: true }),
          );
        });
        await dom.waitFor(
          () => secondGetInFlight,
          "second same-recording getRecordingDetail in flight",
        );

        await dom.flush(() => {
          setControlValue(
            dom.window,
            slot.container.querySelector('[aria-label="Owner scratchpad"]'),
            "Saved During Read",
          );
        });
        await dom.flush(async () => {
          await new Promise<void>((resolve) => setTimeout(resolve, 500));
        });

        const persisted =
          await services.metadata.getScratchpad("rec-same-detail");
        expect(persisted.ok).toBe(true);
        if (!persisted.ok) return;
        expect(persisted.value?.markdownText).toBe("Saved During Read");

        await dom.flush(async () => {
          releaseSecondGet?.();
          await new Promise<void>((resolve) => setTimeout(resolve, 30));
        });

        expect(getPadValue()).toBe("Saved During Read");
        expect(getTitle()).toBe("Meeting Alpha Refreshed");
      });
    } finally {
      services.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("late io_error from a sealed previous session never hides or terminates the active recording in Main Window or Mini-Recorder", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-late-err-active-"));
    let clock = 1_760_475_000_000;
    const tick = (): number => {
      clock += 100;
      return clock;
    };
    let emitBridgeTelemetry:
      ((event: CaptureTelemetryEvent) => void) | undefined;
    const retainedCallbacks = new Map<
      string,
      (event: CaptureTelemetryEvent) => void
    >();

    const baseRunner = createSyntheticTestCaptureRunner(tick);
    const trackingRunner = {
      ...baseRunner,
      start(req: Parameters<typeof baseRunner.start>[0]) {
        retainedCallbacks.set(req.sessionId, req.onEvent);
        return baseRunner.start(req);
      },
    };

    const services = await createDesktopServices({
      userDataDir: workDir,
      safeStorage: makeFakeSafeStorage(),
      platform: "darwin",
      captureRunner: trackingRunner,
      disableFfmpeg: true,
      nowMs: tick,
      onTelemetry: (event) => {
        emitBridgeTelemetry?.(event);
      },
    });

    try {
      const inProcess = createInProcessPreloadApi(services);
      emitBridgeTelemetry = inProcess.emitTelemetry;

      await withRendererDom("http://localhost:3000/", async (dom) => {
        const mainSlot = dom.createSlot("late-err-main");
        const miniSlot = dom.createSlot("late-err-mini");

        await mainSlot.render(
          createElement(DesktopApp, {
            api: inProcess.api,
            initialView: "workspace",
          }),
        );
        await miniSlot.render(
          createElement(DesktopApp, {
            api: inProcess.api,
            initialView: "menubar",
          }),
        );
        await dom.waitFor(
          () =>
            mainSlot.container.querySelector(
              '[aria-label="Start Recording"]',
            ) !== null &&
            miniSlot.container.querySelector(
              '[data-component="mini-recorder-view"]',
            ) !== null,
          "Main Window and Mini-Recorder mounted",
        );

        await dom.flush(() => {
          mainSlot.container
            .querySelector('[aria-label="Start Recording"]')
            ?.dispatchEvent(
              new dom.window.MouseEvent("click", { bubbles: true }),
            );
        });
        await dom.waitFor(
          () =>
            mainSlot.container.querySelector(
              '[aria-label="Stop Recording"]',
            ) !== null &&
            miniSlot.container
              .querySelector('[data-component="mini-recorder-view"]')
              ?.getAttribute("data-recording") === "true",
          "both windows active for session A",
          1_500,
        );
        const stateA = await inProcess.api.capture.getState();
        expect(stateA.status).toBe("Recording");
        if (stateA.status !== "Recording") return;
        const sessionAId = stateA.sessionId;
        const callbackA = retainedCallbacks.get(sessionAId);
        expect(callbackA).toBeDefined();

        await dom.flush(() => {
          miniSlot.container
            .querySelector('[aria-label="Stop Recording"]')
            ?.dispatchEvent(
              new dom.window.MouseEvent("click", { bubbles: true }),
            );
        });
        await dom.waitFor(
          () =>
            services.capture.getState().status === "Sealed" &&
            mainSlot.container.querySelector(
              '[aria-label="Start Recording"]',
            ) !== null,
          "session A sealed and windows idle",
          2_000,
        );

        await dom.flush(() => {
          mainSlot.container
            .querySelector('[aria-label="Start Recording"]')
            ?.dispatchEvent(
              new dom.window.MouseEvent("click", { bubbles: true }),
            );
        });
        await dom.waitFor(
          () =>
            mainSlot.container.querySelector(
              '[aria-label="Stop Recording"]',
            ) !== null &&
            miniSlot.container
              .querySelector('[data-component="mini-recorder-view"]')
              ?.getAttribute("data-recording") === "true",
          "both windows active for session B",
          1_500,
        );
        const stateB = await inProcess.api.capture.getState();
        expect(stateB.status).toBe("Recording");
        if (stateB.status !== "Recording") return;
        const sessionBId = stateB.sessionId;
        const callbackB = retainedCallbacks.get(sessionBId);
        expect(callbackB).toBeDefined();

        await dom.flush(() => {
          callbackA?.({
            type: "error",
            code: "io_error",
            recoverable: true,
            message: "Stale disk error from session A",
            timestampMs: tick(),
          });
        });

        await dom.flush(async () => {
          inProcess.emitTelemetry({
            type: "error",
            sessionId: sessionAId,
            code: "io_error",
            recoverable: false,
            message: "Explicit stale session A error via IPC",
            timestampMs: tick(),
          });
          inProcess.emitTelemetry({
            type: "error",
            code: "io_error",
            recoverable: true,
            message: "Sessionless stale error while B active",
            timestampMs: tick(),
          });
          await new Promise<void>((resolve) => setTimeout(resolve, 25));
        });

        const stateAfterLateErrors = await inProcess.api.capture.getState();
        expect(stateAfterLateErrors.status).toBe("Recording");
        if (stateAfterLateErrors.status === "Recording") {
          expect(stateAfterLateErrors.sessionId).toBe(sessionBId);
        }
        expect(
          mainSlot.container.querySelector('[aria-label="Stop Recording"]'),
        ).not.toBeNull();
        expect(
          miniSlot.container
            .querySelector('[data-component="mini-recorder-view"]')
            ?.getAttribute("data-recording"),
        ).toBe("true");
        expect(
          miniSlot.container.querySelector('[aria-label="Stop Recording"]'),
        ).not.toBeNull();

        await dom.flush(() => {
          callbackB?.({
            type: "vu",
            sessionId: sessionBId,
            localMic: {
              track: "local_mic",
              rms: 0.64,
              peak: 0.85,
              clipping: false,
            },
            systemAudio: {
              track: "system_audio",
              rms: 0.32,
              peak: 0.51,
              clipping: false,
            },
            timestampMs: tick(),
          });
          callbackB?.({
            type: "ready",
            sessionId: sessionBId,
            mode: "synthetic",
            flushIntervalMs: 2_000,
            timestampMs: tick(),
          });
        });

        expect(
          miniSlot.container
            .querySelector('[data-vu-track="local_mic"]')
            ?.getAttribute("data-vu-rms"),
        ).toBe("0.640");
        expect(
          mainSlot.container.querySelector('[aria-label="Stop Recording"]'),
        ).not.toBeNull();
        expect(
          miniSlot.container
            .querySelector('[data-component="mini-recorder-view"]')
            ?.getAttribute("data-recording"),
        ).toBe("true");

        await dom.flush(() => {
          miniSlot.container
            .querySelector('[aria-label="Stop Recording"]')
            ?.dispatchEvent(
              new dom.window.MouseEvent("click", { bubbles: true }),
            );
        });
        await dom.waitFor(
          () => {
            const st = services.capture.getState();
            return (
              st.status === "Sealed" &&
              st.sessionId === sessionBId &&
              miniSlot.container
                .querySelector('[data-component="mini-recorder-view"]')
                ?.getAttribute("data-recording") === "false" &&
              mainSlot.container.querySelector(
                '[aria-label="Start Recording"]',
              ) !== null
            );
          },
          "session B stops and seals cleanly",
          2_000,
        );
      });
    } finally {
      services.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("TranscriptStream with buildTranscriptLines never dual-highlights or jumps backwards on overlapping stored word timings", async () => {
    const lines = buildTranscriptLines([
      {
        segmentId: "seg-overlap-ui",
        recordingId: "rec-overlap-ui",
        trackRole: "local_mic",
        speakerLabel: "Vault Owner",
        startMs: 1_000,
        endMs: 2_000,
        text: "now here",
        revision: 1,
        words: [
          { word: "now", startMs: 1_050, endMs: 1_950 },
          { word: "here", startMs: 1_150, endMs: 1_250 },
        ],
      },
    ]);

    await withRendererDom("http://localhost:3000/", async (dom) => {
      const slot = dom.createSlot("overlap-transcript-root");

      const activeTextsAt = async (timeMs: number): Promise<string[]> => {
        await slot.render(
          createElement(TranscriptStream, {
            lines,
            currentTimeMs: timeMs,
            heightPx: 240,
            estimatedRowHeightPx: 64,
            overscan: 2,
            onSeek: () => undefined,
          }),
        );
        const grid = slot.container.querySelector('[role="grid"]');
        if (grid !== null) {
          Object.defineProperty(grid, "clientHeight", {
            configurable: true,
            value: 240,
          });
          await dom.flush(() => {
            grid.dispatchEvent(new dom.window.Event("scroll"));
          });
        }
        return Array.from(
          slot.container.querySelectorAll('[data-active-word="true"]'),
        ).map((el) => (el.textContent ?? "").trim());
      };

      expect(await activeTextsAt(1_200)).toEqual(["now"]);
      expect(await activeTextsAt(1_300)).toEqual(["now"]);
      expect(await activeTextsAt(1_700)).toEqual(["here"]);
    });
  });

  test("TranscriptStream uses half-open word intervals at shared boundaries and keeps the final word inclusive", async () => {
    const lines = buildTranscriptLines([
      {
        segmentId: "seg-boundary-ui",
        recordingId: "rec-boundary-ui",
        trackRole: "local_mic",
        speakerLabel: "Vault Owner",
        startMs: 1_000,
        endMs: 2_000,
        text: "now here",
        revision: 1,
        words: [
          { word: "now", startMs: 1_000, endMs: 1_500 },
          { word: "here", startMs: 1_500, endMs: 2_000 },
        ],
      },
    ]);

    await withRendererDom("http://localhost:3000/", async (dom) => {
      const slot = dom.createSlot("boundary-transcript-root");

      const activeTextsAt = async (
        targetLines: typeof lines,
        timeMs: number,
      ): Promise<string[]> => {
        await slot.render(
          createElement(TranscriptStream, {
            lines: targetLines,
            currentTimeMs: timeMs,
            heightPx: 240,
            estimatedRowHeightPx: 64,
            overscan: 2,
            onSeek: () => undefined,
          }),
        );
        const grid = slot.container.querySelector('[role="grid"]');
        if (grid !== null) {
          Object.defineProperty(grid, "clientHeight", {
            configurable: true,
            value: 240,
          });
          await dom.flush(() => {
            grid.dispatchEvent(new dom.window.Event("scroll"));
          });
        }
        return Array.from(
          slot.container.querySelectorAll('[data-active-word="true"]'),
        ).map((el) => (el.textContent ?? "").trim());
      };

      expect(await activeTextsAt(lines, 1_499)).toEqual(["now"]);
      expect(await activeTextsAt(lines, 1_500)).toEqual(["here"]);
      expect(await activeTextsAt(lines, 1_501)).toEqual(["here"]);
      expect(await activeTextsAt(lines, 2_000)).toEqual(["here"]);
      expect(await activeTextsAt(lines, 2_001)).toEqual([]);

      const zeroDurationSeparated = buildTranscriptLines([
        {
          segmentId: "seg-zero-sep",
          recordingId: "rec-boundary-ui",
          trackRole: "local_mic",
          speakerLabel: "Vault Owner",
          startMs: 1_000,
          endMs: 1_500,
          text: "tap next",
          revision: 1,
          words: [
            { word: "tap", startMs: 1_000, endMs: 1_000 },
            { word: "next", startMs: 1_200, endMs: 1_500 },
          ],
        },
      ]);
      expect(await activeTextsAt(zeroDurationSeparated, 1_000)).toEqual([
        "tap",
      ]);

      const zeroDurationImmediate = buildTranscriptLines([
        {
          segmentId: "seg-zero-imm",
          recordingId: "rec-boundary-ui",
          trackRole: "local_mic",
          speakerLabel: "Vault Owner",
          startMs: 1_000,
          endMs: 1_500,
          text: "zero immediate",
          revision: 1,
          words: [
            { word: "zero", startMs: 1_000, endMs: 1_000 },
            { word: "immediate", startMs: 1_000, endMs: 1_500 },
          ],
        },
      ]);
      expect(await activeTextsAt(zeroDurationImmediate, 1_000)).toEqual([
        "immediate",
      ]);

      const crossRowSharedBoundary = buildTranscriptLines([
        {
          segmentId: "seg-cross-row-1",
          recordingId: "rec-boundary-ui",
          trackRole: "local_mic",
          speakerLabel: "Vault Owner",
          startMs: 1_000,
          endMs: 1_500,
          text: "now",
          revision: 1,
          words: [{ word: "now", startMs: 1_000, endMs: 1_500 }],
        },
        {
          segmentId: "seg-cross-row-2",
          recordingId: "rec-boundary-ui",
          trackRole: "local_mic",
          speakerLabel: "Vault Owner",
          startMs: 1_500,
          endMs: 2_000,
          text: "here",
          revision: 1,
          words: [{ word: "here", startMs: 1_500, endMs: 2_000 }],
        },
      ]);
      expect(await activeTextsAt(crossRowSharedBoundary, 1_499)).toEqual([
        "now",
      ]);
      expect(await activeTextsAt(crossRowSharedBoundary, 1_500)).toEqual([
        "here",
      ]);
      expect(await activeTextsAt(crossRowSharedBoundary, 1_501)).toEqual([
        "here",
      ]);
      expect(await activeTextsAt(crossRowSharedBoundary, 2_000)).toEqual([
        "here",
      ]);
      expect(await activeTextsAt(crossRowSharedBoundary, 2_001)).toEqual([]);
    });
  });

  test("preserves dirty owner scratchpad across reload and recording switch after a failed save until retry succeeds", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-dirty-pad-"));
    let clock = 1_760_510_000_000;
    const tick = (): number => {
      clock += 100;
      return clock;
    };

    const services = await createDesktopServices({
      userDataDir: workDir,
      safeStorage: makeFakeSafeStorage(),
      platform: "darwin",
      disableFfmpeg: true,
      nowMs: tick,
    });

    try {
      await services.vault.createRecording({
        recordingId: "rec-dirty-a",
        title: "Meeting Alpha",
        source: "desktop_macos",
        durationMs: 10_000,
        createdAtMs: 1_760_510_002_000,
      });
      await services.vault.createRecording({
        recordingId: "rec-dirty-b",
        title: "Meeting Beta",
        source: "desktop_macos",
        durationMs: 10_000,
        createdAtMs: 1_760_510_001_000,
      });
      await services.metadata.saveScratchpad(
        "rec-dirty-a",
        "Persisted Alpha Notes",
        tick(),
      );
      await services.metadata.saveScratchpad(
        "rec-dirty-b",
        "Persisted Beta Notes",
        tick(),
      );

      const inProcess = createInProcessPreloadApi(services);
      const origSave = inProcess.api.recordings.saveScratchpad;
      const origGet = inProcess.api.recordings.get;
      let shouldFailAlphaSave = true;
      let alphaSaveAttempts = 0;
      let alphaGetCount = 0;

      const wrappedApi = {
        ...inProcess.api,
        recordings: {
          ...inProcess.api.recordings,
          get: async (req: Parameters<typeof origGet>[0]) => {
            const res = await origGet(req);
            if (req.recordingId === "rec-dirty-a") {
              alphaGetCount += 1;
            }
            return res;
          },
          saveScratchpad: async (req: Parameters<typeof origSave>[0]) => {
            if (req.recordingId === "rec-dirty-a") {
              alphaSaveAttempts += 1;
              if (shouldFailAlphaSave) {
                return {
                  ok: false as const,
                  error: {
                    kind: "storage-error" as const,
                    message: "Simulated SQLite disk full on scratchpad save",
                  },
                };
              }
            }
            return origSave(req);
          },
        },
      };

      await withRendererDom("http://localhost:3000/", async (dom) => {
        const slot = dom.createSlot("dirty-scratchpad-root");
        const getTitle = (): unknown =>
          Reflect.get(
            slot.container.querySelector('[aria-label="Meeting title"]') ?? {},
            "value",
          );
        const getPadValue = (): unknown =>
          Reflect.get(
            slot.container.querySelector('[aria-label="Owner scratchpad"]') ??
              {},
            "value",
          );
        const getPadStatus = (): string =>
          (
            slot.container.querySelector('[data-slot="scratchpad-status"]')
              ?.textContent ?? ""
          ).trim();
        const openMeeting = async (title: string): Promise<void> => {
          const btn = slot.container.querySelector(
            `[aria-label="Open meeting ${title}"]`,
          );
          expect(btn).not.toBeNull();
          await dom.flush(() => {
            btn?.dispatchEvent(
              new dom.window.MouseEvent("click", { bubbles: true }),
            );
          });
        };

        await slot.render(
          createElement(DesktopApp, {
            api: wrappedApi,
            initialView: "workspace",
          }),
        );
        await dom.waitFor(
          () =>
            getTitle() === "Meeting Alpha" &&
            getPadValue() === "Persisted Alpha Notes",
          "Meeting Alpha initial persisted scratchpad loaded",
        );

        await dom.flush(() => {
          setControlValue(
            dom.window,
            slot.container.querySelector('[aria-label="Owner scratchpad"]'),
            "Unsaved Alpha Draft",
          );
        });
        await dom.waitFor(
          () => alphaSaveAttempts === 1 && getPadStatus() === "Unsaved",
          "first Alpha scratchpad save failed and stayed dirty",
          1_500,
        );
        expect(
          slot.container.querySelector('[data-slot="workspace-banner"]')
            ?.textContent,
        ).toContain("Simulated SQLite disk full on scratchpad save");

        const getsBeforeReload = alphaGetCount;
        await openMeeting("Meeting Alpha");
        await dom.waitFor(
          () => alphaGetCount > getsBeforeReload,
          "reloaded Meeting Alpha detail",
        );
        expect(getPadValue()).toBe("Unsaved Alpha Draft");
        expect(getPadStatus()).toBe("Unsaved");

        await openMeeting("Meeting Beta");
        await dom.waitFor(
          () =>
            getTitle() === "Meeting Beta" &&
            getPadValue() === "Persisted Beta Notes",
          "switched to Meeting Beta",
        );

        const getsBeforeReturn = alphaGetCount;
        await openMeeting("Meeting Alpha");
        await dom.waitFor(
          () =>
            alphaGetCount > getsBeforeReturn && getTitle() === "Meeting Alpha",
          "returned to Meeting Alpha",
        );
        expect(getPadValue()).toBe("Unsaved Alpha Draft");
        expect(getPadStatus()).toBe("Unsaved");

        shouldFailAlphaSave = false;
        const saveBtn = slot.container.querySelector(
          '[aria-label="Save Scratchpad"]',
        );
        expect(saveBtn).not.toBeNull();
        await dom.flush(() => {
          saveBtn?.dispatchEvent(
            new dom.window.MouseEvent("click", { bubbles: true }),
          );
        });
        await dom.waitFor(
          () => getPadStatus() === "Saved",
          "retry save succeeded and returned to Saved",
        );

        const savedInDb = await services.metadata.getScratchpad("rec-dirty-a");
        expect(savedInDb.ok).toBe(true);
        if (savedInDb.ok) {
          expect(savedInDb.value?.markdownText).toBe("Unsaved Alpha Draft");
        }

        await services.metadata.saveScratchpad(
          "rec-dirty-a",
          "Persisted Alpha Updated",
          tick(),
        );
        const getsBeforeFinalReload = alphaGetCount;
        await openMeeting("Meeting Alpha");
        await dom.waitFor(
          () =>
            alphaGetCount > getsBeforeFinalReload &&
            getPadValue() === "Persisted Alpha Updated",
          "reloading after Saved shows freshly persisted notes",
        );
        expect(getPadStatus()).toBe("Saved");
      });
    } finally {
      services.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("completing a Minutes action item stays scoped to its recording and revision when switching meetings", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-action-scope-"));
    let clock = 1_760_520_000_000;
    const tick = (): number => {
      clock += 100;
      return clock;
    };

    const services = await createDesktopServices({
      userDataDir: workDir,
      safeStorage: makeFakeSafeStorage(),
      platform: "darwin",
      disableFfmpeg: true,
      nowMs: tick,
      httpFetcher: async (request) => {
        const bodyText =
          typeof request.body === "string"
            ? request.body
            : new TextDecoder().decode(request.body);
        const isBeta = bodyText.includes("Beta transcript line");
        const recId = isBeta ? "rec-act-b" : "rec-act-a";
        const segId = isBeta ? "seg-act-b" : "seg-act-a";
        const quote = isBeta ? "Beta transcript line" : "Alpha transcript line";
        const payload = JSON.stringify({
          summary: isBeta ? "Beta summary" : "Alpha summary",
          decisions: [],
          actionItems: [
            {
              owner: "Vault Owner",
              text: isBeta ? "Follow up on Beta" : "Follow up on Alpha",
              citation: {
                recordingId: recId,
                segmentId: segId,
                trackRole: "local_mic",
                startMs: 0,
                endMs: 2_000,
                quote,
              },
            },
          ],
          topics: [],
          citations: [
            {
              recordingId: recId,
              segmentId: segId,
              trackRole: "local_mic",
              startMs: 0,
              endMs: 2_000,
              quote,
            },
          ],
        });
        return {
          status: 200,
          bodyText: JSON.stringify({
            message: { role: "assistant", content: payload },
          }),
        };
      },
    });

    try {
      await services.vault.createRecording({
        recordingId: "rec-act-a",
        title: "Meeting Alpha",
        source: "desktop_macos",
        durationMs: 10_000,
        createdAtMs: 1_760_520_002_000,
      });
      await services.vault.upsertTranscriptSegments("rec-act-a", [
        {
          segmentId: "seg-act-a",
          trackRole: "local_mic",
          speakerLabel: "Vault Owner",
          startMs: 0,
          endMs: 2_000,
          text: "Alpha transcript line",
          revision: 1,
        },
      ]);
      await services.vault.createRecording({
        recordingId: "rec-act-b",
        title: "Meeting Beta",
        source: "desktop_macos",
        durationMs: 10_000,
        createdAtMs: 1_760_520_001_000,
      });
      await services.vault.upsertTranscriptSegments("rec-act-b", [
        {
          segmentId: "seg-act-b",
          trackRole: "local_mic",
          speakerLabel: "Vault Owner",
          startMs: 0,
          endMs: 2_000,
          text: "Beta transcript line",
          revision: 1,
        },
      ]);

      const genA = await services.worker.generateMinutes({
        recordingId: "rec-act-a",
        textProviderId: "local:ollama",
      });
      const genB = await services.worker.generateMinutes({
        recordingId: "rec-act-b",
        textProviderId: "local:ollama",
      });
      expect(genA.ok).toBe(true);
      expect(genB.ok).toBe(true);

      const inProcess = createInProcessPreloadApi(services);
      await withRendererDom("http://localhost:3000/", async (dom) => {
        const slot = dom.createSlot("action-scope-root");
        const getTitle = (): unknown =>
          Reflect.get(
            slot.container.querySelector('[aria-label="Meeting title"]') ?? {},
            "value",
          );
        const getFirstActionCheckbox = () =>
          slot.container.querySelector(
            'section[aria-label="Action items"] input[type="checkbox"]',
          );
        const openMeeting = async (title: string): Promise<void> => {
          const btn = slot.container.querySelector(
            `[aria-label="Open meeting ${title}"]`,
          );
          expect(btn).not.toBeNull();
          await dom.flush(() => {
            btn?.dispatchEvent(
              new dom.window.MouseEvent("click", { bubbles: true }),
            );
          });
        };

        await slot.render(
          createElement(DesktopApp, {
            api: inProcess.api,
            initialView: "workspace",
          }),
        );
        await dom.waitFor(
          () =>
            getTitle() === "Meeting Alpha" && getFirstActionCheckbox() !== null,
          "Meeting Alpha rev 1 action item rendered",
        );

        const alphaCheckbox = getFirstActionCheckbox();
        expect(Reflect.get(alphaCheckbox ?? {}, "checked")).toBe(false);
        await dom.flush(() => {
          alphaCheckbox?.dispatchEvent(
            new dom.window.MouseEvent("click", { bubbles: true }),
          );
        });
        expect(Reflect.get(getFirstActionCheckbox() ?? {}, "checked")).toBe(
          true,
        );

        await openMeeting("Meeting Beta");
        await dom.waitFor(
          () =>
            getTitle() === "Meeting Beta" &&
            (slot.container.textContent ?? "").includes("Follow up on Beta"),
          "switched to Meeting Beta rev 1",
        );
        expect(Reflect.get(getFirstActionCheckbox() ?? {}, "checked")).toBe(
          false,
        );

        await openMeeting("Meeting Alpha");
        await dom.waitFor(
          () =>
            getTitle() === "Meeting Alpha" &&
            (slot.container.textContent ?? "").includes("Follow up on Alpha"),
          "returned to Meeting Alpha rev 1",
        );
        expect(Reflect.get(getFirstActionCheckbox() ?? {}, "checked")).toBe(
          true,
        );
      });
    } finally {
      services.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("renaming fallback Vault Owner updates unlabeled local_mic segments while leaving unlabeled system_audio untouched", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-fallback-spk-"));
    let clock = 1_760_530_000_000;
    const tick = (): number => {
      clock += 100;
      return clock;
    };

    const services = await createDesktopServices({
      userDataDir: workDir,
      safeStorage: makeFakeSafeStorage(),
      platform: "darwin",
      disableFfmpeg: true,
      nowMs: tick,
    });

    try {
      await services.vault.createRecording({
        recordingId: "rec-unlabeled-ui",
        title: "Unlabeled Dual Track",
        source: "desktop_macos",
        durationMs: 10_000,
        createdAtMs: tick(),
      });
      await services.vault.upsertTranscriptSegments("rec-unlabeled-ui", [
        {
          segmentId: "seg-ui-mic-1",
          trackRole: "local_mic",
          startMs: 0,
          endMs: 3_000,
          text: "First local microphone statement",
          revision: 1,
        },
        {
          segmentId: "seg-ui-mic-2",
          trackRole: "local_mic",
          startMs: 3_000,
          endMs: 6_000,
          text: "Second local microphone statement",
          revision: 1,
        },
        {
          segmentId: "seg-ui-sys-1",
          trackRole: "system_audio",
          startMs: 6_000,
          endMs: 9_000,
          text: "Remote participant statement",
          revision: 1,
        },
      ]);

      const inProcess = createInProcessPreloadApi(services);
      await withRendererDom("http://localhost:3000/", async (dom) => {
        const slot = dom.createSlot("fallback-speaker-root");
        await slot.render(
          createElement(DesktopApp, {
            api: inProcess.api,
            initialView: "workspace",
          }),
        );
        await dom.waitFor(
          () =>
            slot.container.querySelector(
              '[aria-label="Identify speaker Vault Owner"]',
            ) !== null &&
            slot.container.querySelector(
              '[aria-label="Identify speaker Remote Speaker"]',
            ) !== null,
          "fallback speaker chips rendered for unlabeled tracks",
        );

        const ownerTrigger = slot.container.querySelector(
          '[aria-label="Identify speaker Vault Owner"]',
        );
        expect(ownerTrigger).not.toBeNull();
        const ownerPopover = ownerTrigger?.closest(
          '[data-component="speaker-chip-popover"]',
        );
        expect(ownerPopover).not.toBeNull();

        await dom.flush(() => {
          ownerTrigger?.dispatchEvent(
            new dom.window.MouseEvent("click", { bubbles: true }),
          );
        });
        await dom.waitFor(
          () =>
            ownerPopover?.querySelector(
              'input[aria-label="Speaker display name"]',
            ) !== null,
          "speaker rename popover opened",
        );

        const nameInput = ownerPopover?.querySelector(
          'input[aria-label="Speaker display name"]',
        );
        expect(nameInput).not.toBeNull();
        await dom.flush(() => {
          setControlValue(dom.window, nameInput, "Alice");
        });

        const saveBtn = Array.from(
          ownerPopover?.querySelectorAll("button") ?? [],
        ).find((btn) => (btn.textContent ?? "").trim() === "Save");
        expect(saveBtn).toBeDefined();
        await dom.flush(() => {
          saveBtn?.dispatchEvent(
            new dom.window.MouseEvent("click", { bubbles: true }),
          );
        });

        await dom.waitFor(
          () =>
            slot.container.querySelector(
              '[aria-label="Identify speaker Alice"]',
            ) !== null,
          "UI displays renamed speaker Alice",
          1_500,
        );
        expect(
          slot.container.querySelector(
            '[aria-label="Identify speaker Remote Speaker"]',
          ),
        ).not.toBeNull();
        expect(
          slot.container.querySelector(
            '[aria-label="Identify speaker Vault Owner"]',
          ),
        ).toBeNull();

        const persisted =
          await services.vault.listTranscriptSegments("rec-unlabeled-ui");
        expect(persisted.ok).toBe(true);
        if (persisted.ok) {
          const byId = new Map(
            persisted.value.map((seg) => [seg.segmentId, seg]),
          );
          expect(byId.get("seg-ui-mic-1")?.speakerLabel).toBe("Alice");
          expect(byId.get("seg-ui-mic-2")?.speakerLabel).toBe("Alice");
          expect(byId.get("seg-ui-sys-1")?.speakerLabel).toBeUndefined();
        }
      });
    } finally {
      services.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("Generate Minutes flushes and awaits pending or dirty scratchpad saves before invoking generation and aborts on save failure", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-flush-minutes-"));
    let clock = 1_760_540_000_000;
    const tick = (): number => {
      clock += 100;
      return clock;
    };
    const observedPrompts: string[] = [];

    const services = await createDesktopServices({
      userDataDir: workDir,
      safeStorage: makeFakeSafeStorage(),
      platform: "darwin",
      disableFfmpeg: true,
      nowMs: tick,
      httpFetcher: async (request) => {
        const bodyText =
          typeof request.body === "string"
            ? request.body
            : new TextDecoder().decode(request.body);
        observedPrompts.push(bodyText);
        const payload = JSON.stringify({
          summary: `Minutes generated with prompt #${observedPrompts.length}`,
          decisions: [],
          actionItems: [],
          topics: [],
          citations: [
            {
              recordingId: "rec-flush-min",
              segmentId: "seg-flush-1",
              trackRole: "local_mic",
              startMs: 0,
              endMs: 2_000,
              quote: "Already transcribed meeting line",
            },
          ],
        });
        return {
          status: 200,
          bodyText: JSON.stringify({
            message: { role: "assistant", content: payload },
          }),
        };
      },
    });

    try {
      await services.vault.createRecording({
        recordingId: "rec-flush-min",
        title: "Minutes Flush Check",
        source: "desktop_macos",
        durationMs: 10_000,
        createdAtMs: tick(),
      });
      await services.vault.upsertTranscriptSegments("rec-flush-min", [
        {
          segmentId: "seg-flush-1",
          trackRole: "local_mic",
          speakerLabel: "Vault Owner",
          startMs: 0,
          endMs: 2_000,
          text: "Already transcribed meeting line",
          revision: 1,
        },
      ]);
      await services.metadata.saveScratchpad(
        "rec-flush-min",
        "Stale old notes",
        tick(),
      );

      const inProcess = createInProcessPreloadApi(services);
      const origSave = inProcess.api.recordings.saveScratchpad;
      const origGenerate = inProcess.api.minutes.generate;
      const events: string[] = [];
      let failNextSave = false;
      let generateCalls = 0;

      const wrappedApi = {
        ...inProcess.api,
        recordings: {
          ...inProcess.api.recordings,
          saveScratchpad: async (req: Parameters<typeof origSave>[0]) => {
            events.push(`save:start:${req.markdownText}`);
            await new Promise<void>((resolve) => setTimeout(resolve, 40));
            if (failNextSave) {
              events.push(`save:fail:${req.markdownText}`);
              return {
                ok: false as const,
                error: {
                  kind: "storage-error" as const,
                  message: "Scratchpad write rejected",
                },
              };
            }
            const res = await origSave(req);
            events.push(`save:end:${req.markdownText}`);
            return res;
          },
        },
        minutes: {
          ...inProcess.api.minutes,
          generate: async (req: Parameters<typeof origGenerate>[0]) => {
            generateCalls += 1;
            events.push(`generate:start:${generateCalls}`);
            return origGenerate(req);
          },
        },
      };

      await withRendererDom("http://localhost:3000/", async (dom) => {
        const slot = dom.createSlot("flush-minutes-root");
        const getPadValue = (): unknown =>
          Reflect.get(
            slot.container.querySelector('[aria-label="Owner scratchpad"]') ??
              {},
            "value",
          );
        const getGenerateButton = () =>
          slot.container.querySelector('[aria-label="Generate Minutes"]');

        await slot.render(
          createElement(DesktopApp, {
            api: wrappedApi,
            initialView: "workspace",
          }),
        );
        await dom.waitFor(
          () => getPadValue() === "Stale old notes",
          "initial persisted scratchpad loaded",
        );

        await dom.flush(() => {
          setControlValue(
            dom.window,
            slot.container.querySelector('[aria-label="Owner scratchpad"]'),
            "Urgent fresh cue before debounce",
          );
        });
        await dom.flush(() => {
          getGenerateButton()?.dispatchEvent(
            new dom.window.MouseEvent("click", { bubbles: true }),
          );
        });

        await dom.waitFor(
          () =>
            (
              slot.container.querySelector('[data-slot="workspace-banner"]')
                ?.textContent ?? ""
            ).includes("Generated Minutes Rev 1"),
          "Minutes Rev 1 generated after scratchpad flush",
          2_000,
        );

        expect(events).toEqual([
          "save:start:Urgent fresh cue before debounce",
          "save:end:Urgent fresh cue before debounce",
          "generate:start:1",
        ]);
        expect(observedPrompts[0]).toContain(
          "Urgent fresh cue before debounce",
        );
        expect(observedPrompts[0]).not.toContain("Stale old notes");

        failNextSave = true;
        await dom.flush(() => {
          setControlValue(
            dom.window,
            slot.container.querySelector('[aria-label="Owner scratchpad"]'),
            "Draft whose save fails",
          );
        });
        await dom.flush(() => {
          getGenerateButton()?.dispatchEvent(
            new dom.window.MouseEvent("click", { bubbles: true }),
          );
        });

        await dom.waitFor(
          () =>
            (
              slot.container.querySelector('[data-slot="workspace-banner"]')
                ?.textContent ?? ""
            ).includes("Scratchpad write rejected"),
          "failed scratchpad save aborted Generate Minutes with error banner",
          1_500,
        );
        expect(generateCalls).toBe(1);
        expect(Reflect.get(getGenerateButton() ?? {}, "disabled")).toBe(false);

        failNextSave = false;
        await dom.flush(() => {
          getGenerateButton()?.dispatchEvent(
            new dom.window.MouseEvent("click", { bubbles: true }),
          );
        });
        await dom.waitFor(
          () =>
            (
              slot.container.querySelector('[data-slot="workspace-banner"]')
                ?.textContent ?? ""
            ).includes("Generated Minutes Rev 2"),
          "retrying Generate Minutes flushed dirty scratchpad and generated Rev 2",
          2_000,
        );
        expect(generateCalls).toBe(2);
        expect(observedPrompts[1]).toContain("Draft whose save fails");
      });
    } finally {
      services.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("failed recording deletion preserves dirty owner scratchpad and completed Minutes actions across reload and Generate Minutes", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-delete-fail-pad-"));
    let clock = 1_760_550_000_000;
    const tick = (): number => {
      clock += 100;
      return clock;
    };
    const observedPrompts: string[] = [];

    const services = await createDesktopServices({
      userDataDir: workDir,
      safeStorage: makeFakeSafeStorage(),
      platform: "darwin",
      disableFfmpeg: true,
      nowMs: tick,
      httpFetcher: async (request) => {
        const bodyText =
          typeof request.body === "string"
            ? request.body
            : new TextDecoder().decode(request.body);
        observedPrompts.push(bodyText);
        const payload = JSON.stringify({
          summary: `Delete recovery Minutes #${observedPrompts.length}`,
          decisions: [],
          actionItems: [
            {
              owner: "Vault Owner",
              text: "Verify draft survives failed delete",
              citation: {
                recordingId: "rec-del-fail",
                segmentId: "seg-del-1",
                trackRole: "local_mic",
                startMs: 0,
                endMs: 2_000,
                quote: "Meeting line for deletion recovery",
              },
            },
          ],
          topics: [],
          citations: [
            {
              recordingId: "rec-del-fail",
              segmentId: "seg-del-1",
              trackRole: "local_mic",
              startMs: 0,
              endMs: 2_000,
              quote: "Meeting line for deletion recovery",
            },
          ],
        });
        return {
          status: 200,
          bodyText: JSON.stringify({
            message: { role: "assistant", content: payload },
          }),
        };
      },
    });

    try {
      await services.vault.createRecording({
        recordingId: "rec-del-fail",
        title: "Delete Recovery Meeting",
        source: "desktop_macos",
        durationMs: 10_000,
        createdAtMs: tick(),
      });
      await services.vault.upsertTranscriptSegments("rec-del-fail", [
        {
          segmentId: "seg-del-1",
          trackRole: "local_mic",
          speakerLabel: "Vault Owner",
          startMs: 0,
          endMs: 2_000,
          text: "Meeting line for deletion recovery",
          revision: 1,
        },
      ]);
      await services.metadata.saveScratchpad(
        "rec-del-fail",
        "Persisted Original Notes",
        tick(),
      );
      const rev1 = await services.worker.generateMinutes({
        recordingId: "rec-del-fail",
        textProviderId: "local:ollama",
      });
      expect(rev1.ok).toBe(true);

      const inProcess = createInProcessPreloadApi(services);
      const origGet = inProcess.api.recordings.get;
      const origSave = inProcess.api.recordings.saveScratchpad;
      const origDelete = inProcess.api.recordings.deleteRecording;
      const origGenerate = inProcess.api.minutes.generate;
      let failSave = true;
      let failDelete = true;
      let getCount = 0;
      let saveAttempts = 0;
      let deleteAttempts = 0;
      let generateCalls = 0;
      const savedDrafts: string[] = [];

      const wrappedApi = {
        ...inProcess.api,
        recordings: {
          ...inProcess.api.recordings,
          get: async (req: Parameters<typeof origGet>[0]) => {
            const res = await origGet(req);
            if (req.recordingId === "rec-del-fail") {
              getCount += 1;
            }
            return res;
          },
          saveScratchpad: async (req: Parameters<typeof origSave>[0]) => {
            if (req.recordingId === "rec-del-fail") {
              saveAttempts += 1;
              savedDrafts.push(req.markdownText);
              if (failSave) {
                return {
                  ok: false as const,
                  error: {
                    kind: "storage-error" as const,
                    message: "Scratchpad disk full",
                  },
                };
              }
            }
            return origSave(req);
          },
          deleteRecording: async (req: Parameters<typeof origDelete>[0]) => {
            if (req.recordingId === "rec-del-fail") {
              deleteAttempts += 1;
              if (failDelete) {
                return {
                  ok: false as const,
                  error: {
                    kind: "storage-error" as const,
                    message: "Delete blocked by vault lock",
                  },
                };
              }
            }
            return origDelete(req);
          },
        },
        minutes: {
          ...inProcess.api.minutes,
          generate: async (req: Parameters<typeof origGenerate>[0]) => {
            generateCalls += 1;
            return origGenerate(req);
          },
        },
      };

      await withRendererDom("http://localhost:3000/", async (dom) => {
        const slot = dom.createSlot("delete-fail-pad-root");
        const getPadValue = (): unknown =>
          Reflect.get(
            slot.container.querySelector('[aria-label="Owner scratchpad"]') ??
              {},
            "value",
          );
        const getPadStatus = (): string =>
          (
            slot.container.querySelector('[data-slot="scratchpad-status"]')
              ?.textContent ?? ""
          ).trim();
        const getActionCheckbox = () =>
          slot.container.querySelector(
            'section[aria-label="Action items"] input[type="checkbox"]',
          );
        const getBannerText = (): string =>
          (
            slot.container.querySelector('[data-slot="workspace-banner"]')
              ?.textContent ?? ""
          ).trim();

        await slot.render(
          createElement(DesktopApp, {
            api: wrappedApi,
            initialView: "workspace",
          }),
        );
        await dom.waitFor(
          () =>
            getPadValue() === "Persisted Original Notes" &&
            getActionCheckbox() !== null,
          "initial recording detail and action item loaded",
        );

        await dom.flush(() => {
          getActionCheckbox()?.dispatchEvent(
            new dom.window.MouseEvent("click", { bubbles: true }),
          );
        });
        expect(Reflect.get(getActionCheckbox() ?? {}, "checked")).toBe(true);

        await dom.flush(() => {
          setControlValue(
            dom.window,
            slot.container.querySelector('[aria-label="Owner scratchpad"]'),
            "Unsaved Draft After Save Failure",
          );
        });
        await dom.waitFor(
          () => saveAttempts === 1 && getPadStatus() === "Unsaved",
          "initial scratchpad save failed and stayed Unsaved",
          1_500,
        );

        await dom.flush(() => {
          slot.container
            .querySelector('[aria-label="Delete recording"]')
            ?.dispatchEvent(
              new dom.window.MouseEvent("click", { bubbles: true }),
            );
        });
        await dom.waitFor(
          () =>
            slot.container.querySelector(
              '[aria-label="Confirm Delete Recording"]',
            ) !== null,
          "delete confirmation bar visible",
        );
        await dom.flush(() => {
          slot.container
            .querySelector('[aria-label="Confirm Delete Recording"]')
            ?.dispatchEvent(
              new dom.window.MouseEvent("click", { bubbles: true }),
            );
        });
        await dom.waitFor(
          () =>
            deleteAttempts === 1 &&
            getBannerText().includes("Delete blocked by vault lock"),
          "failed delete reported error banner",
        );

        const saveAttemptsBeforeAbort = saveAttempts;
        await dom.flush(() => {
          slot.container
            .querySelector('[aria-label="Generate Minutes"]')
            ?.dispatchEvent(
              new dom.window.MouseEvent("click", { bubbles: true }),
            );
        });
        await dom.waitFor(
          () =>
            (saveAttempts > saveAttemptsBeforeAbort &&
              getBannerText().includes("Scratchpad disk full")) ||
            generateCalls > 0,
          "Generate Minutes completed or aborted after failed delete",
          1_500,
        );
        expect(saveAttempts).toBe(saveAttemptsBeforeAbort + 1);
        expect(generateCalls).toBe(0);

        const getsBeforeReload = getCount;
        await dom.flush(() => {
          slot.container
            .querySelector(
              '[aria-label="Open meeting Delete Recovery Meeting"]',
            )
            ?.dispatchEvent(
              new dom.window.MouseEvent("click", { bubbles: true }),
            );
        });
        await dom.waitFor(
          () => getCount > getsBeforeReload,
          "reloaded recording after failed delete",
        );
        expect(getPadValue()).toBe("Unsaved Draft After Save Failure");
        expect(getPadStatus()).toBe("Unsaved");
        expect(Reflect.get(getActionCheckbox() ?? {}, "checked")).toBe(true);

        failSave = false;
        await dom.flush(() => {
          slot.container
            .querySelector('[aria-label="Generate Minutes"]')
            ?.dispatchEvent(
              new dom.window.MouseEvent("click", { bubbles: true }),
            );
        });
        await dom.waitFor(
          () => getBannerText().includes("Generated Minutes Rev 2"),
          "Generate Minutes flushed recovered draft and generated Rev 2",
          2_000,
        );
        expect(generateCalls).toBe(1);
        expect(observedPrompts[1]).toContain(
          "Unsaved Draft After Save Failure",
        );
        expect(observedPrompts[1]).not.toContain("Persisted Original Notes");

        const persistedPad =
          await services.metadata.getScratchpad("rec-del-fail");
        expect(persistedPad.ok).toBe(true);
        if (persistedPad.ok) {
          expect(persistedPad.value?.markdownText).toBe(
            "Unsaved Draft After Save Failure",
          );
        }

        await dom.flush(() => {
          setControlValue(
            dom.window,
            slot.container.querySelector('[aria-label="Owner scratchpad"]'),
            "Draft Discarded On Successful Delete",
          );
        });
        failDelete = false;
        await dom.flush(() => {
          slot.container
            .querySelector('[aria-label="Delete recording"]')
            ?.dispatchEvent(
              new dom.window.MouseEvent("click", { bubbles: true }),
            );
        });
        await dom.waitFor(
          () =>
            slot.container.querySelector(
              '[aria-label="Confirm Delete Recording"]',
            ) !== null,
          "delete confirmation bar reopened",
        );
        await dom.flush(() => {
          slot.container
            .querySelector('[aria-label="Confirm Delete Recording"]')
            ?.dispatchEvent(
              new dom.window.MouseEvent("click", { bubbles: true }),
            );
        });
        await dom.waitFor(
          () =>
            deleteAttempts === 2 &&
            getBannerText().includes('Deleted "Delete Recovery Meeting"'),
          "second delete succeeded",
          1_500,
        );
        await new Promise<void>((resolve) => setTimeout(resolve, 450));
        expect(savedDrafts).not.toContain(
          "Draft Discarded On Successful Delete",
        );
      });
    } finally {
      services.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("renaming fallback Vault Owner in UI scopes updates to local_mic and leaves explicit Vault Owner on system_audio untouched", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-ui-cross-track-"));
    let clock = 1_760_560_000_000;
    const tick = (): number => {
      clock += 100;
      return clock;
    };

    const services = await createDesktopServices({
      userDataDir: workDir,
      safeStorage: makeFakeSafeStorage(),
      platform: "darwin",
      disableFfmpeg: true,
      nowMs: tick,
    });

    try {
      await services.vault.createRecording({
        recordingId: "rec-ui-ct-a",
        title: "Cross-Track Isolated UI",
        source: "desktop_macos",
        durationMs: 8_000,
        createdAtMs: 1_760_560_002_000,
      });
      await services.vault.upsertTranscriptSegments("rec-ui-ct-a", [
        {
          segmentId: "seg-ui-cta-mic",
          trackRole: "local_mic",
          startMs: 0,
          endMs: 4_000,
          text: "Unlabeled local mic line.",
          revision: 1,
        },
        {
          segmentId: "seg-ui-cta-sys",
          trackRole: "system_audio",
          speakerLabel: "Vault Owner",
          startMs: 4_000,
          endMs: 8_000,
          text: "Explicit Vault Owner line on system audio.",
          revision: 1,
        },
      ]);

      await services.vault.createRecording({
        recordingId: "rec-ui-ct-b",
        title: "Cross-Track Mixed Same Track UI",
        source: "desktop_macos",
        durationMs: 12_000,
        createdAtMs: 1_760_560_001_000,
      });
      await services.vault.upsertTranscriptSegments("rec-ui-ct-b", [
        {
          segmentId: "seg-ui-ctb-mic-unlabeled",
          trackRole: "local_mic",
          startMs: 0,
          endMs: 4_000,
          text: "Unlabeled local mic line.",
          revision: 1,
        },
        {
          segmentId: "seg-ui-ctb-mic-explicit",
          trackRole: "local_mic",
          speakerLabel: "Vault Owner",
          startMs: 4_000,
          endMs: 8_000,
          text: "Explicit Vault Owner line on local mic.",
          revision: 1,
        },
        {
          segmentId: "seg-ui-ctb-sys-explicit",
          trackRole: "system_audio",
          speakerLabel: "Vault Owner",
          startMs: 8_000,
          endMs: 12_000,
          text: "Explicit Vault Owner line on system audio.",
          revision: 1,
        },
      ]);

      const inProcess = createInProcessPreloadApi(services);
      const origRename = inProcess.api.recordings.renameSpeaker;
      const observedCounts: number[] = [];
      const wrappedApi = {
        ...inProcess.api,
        recordings: {
          ...inProcess.api.recordings,
          renameSpeaker: async (req: Parameters<typeof origRename>[0]) => {
            const res = await origRename(req);
            if (res.ok) {
              observedCounts.push(res.value.updatedSegments);
            }
            return res;
          },
        },
      };

      await withRendererDom("http://localhost:3000/", async (dom) => {
        const slot = dom.createSlot("ui-cross-track-root");
        const renameFallbackOwnerTo = async (
          nextName: string,
        ): Promise<void> => {
          const trigger = slot.container.querySelector(
            '[aria-label="Identify speaker Vault Owner"]',
          );
          expect(trigger).not.toBeNull();
          const popover = trigger?.closest(
            '[data-component="speaker-chip-popover"]',
          );
          expect(popover).not.toBeNull();
          await dom.flush(() => {
            trigger?.dispatchEvent(
              new dom.window.MouseEvent("click", { bubbles: true }),
            );
          });
          await dom.waitFor(
            () =>
              popover?.querySelector(
                'input[aria-label="Speaker display name"]',
              ) !== null,
            "speaker rename popover opened",
          );
          const input = popover?.querySelector(
            'input[aria-label="Speaker display name"]',
          );
          await dom.flush(() => {
            setControlValue(dom.window, input, nextName);
          });
          const saveBtn = Array.from(
            popover?.querySelectorAll("button") ?? [],
          ).find((btn) => (btn.textContent ?? "").trim() === "Save");
          expect(saveBtn).toBeDefined();
          await dom.flush(() => {
            saveBtn?.dispatchEvent(
              new dom.window.MouseEvent("click", { bubbles: true }),
            );
          });
        };

        await slot.render(
          createElement(DesktopApp, {
            api: wrappedApi,
            initialView: "workspace",
          }),
        );
        await dom.waitFor(
          () =>
            slot.container.querySelector(
              '[aria-label="Identify speaker Vault Owner"]',
            ) !== null,
          "Cross-Track Isolated UI loaded",
        );

        await renameFallbackOwnerTo("Alice");
        await dom.waitFor(
          () =>
            observedCounts.length === 1 &&
            slot.container.querySelector(
              '[aria-label="Identify speaker Alice"]',
            ) !== null,
          "Alice chip rendered for rec-ui-ct-a",
          1_500,
        );
        expect(observedCounts[0]).toBe(1);
        expect(
          slot.container.querySelector(
            '[aria-label="Identify speaker Vault Owner"]',
          ),
        ).not.toBeNull();

        const segsA =
          await services.vault.listTranscriptSegments("rec-ui-ct-a");
        expect(segsA.ok).toBe(true);
        if (segsA.ok) {
          const byId = new Map(segsA.value.map((seg) => [seg.segmentId, seg]));
          expect(byId.get("seg-ui-cta-mic")?.speakerLabel).toBe("Alice");
          expect(byId.get("seg-ui-cta-sys")?.speakerLabel).toBe("Vault Owner");
        }

        await dom.flush(() => {
          slot.container
            .querySelector(
              '[aria-label="Open meeting Cross-Track Mixed Same Track UI"]',
            )
            ?.dispatchEvent(
              new dom.window.MouseEvent("click", { bubbles: true }),
            );
        });
        await dom.waitFor(
          () =>
            Reflect.get(
              slot.container.querySelector('[aria-label="Meeting title"]') ??
                {},
              "value",
            ) === "Cross-Track Mixed Same Track UI",
          "switched to Cross-Track Mixed Same Track UI",
        );

        await renameFallbackOwnerTo("Alice");
        await dom.waitFor(
          () =>
            observedCounts.length === 2 &&
            slot.container.querySelector(
              '[aria-label="Identify speaker Alice"]',
            ) !== null,
          "Alice chip rendered for rec-ui-ct-b",
          1_500,
        );
        expect(observedCounts[1]).toBe(2);
        expect(
          slot.container.querySelector(
            '[aria-label="Identify speaker Vault Owner"]',
          ),
        ).not.toBeNull();

        const segsB =
          await services.vault.listTranscriptSegments("rec-ui-ct-b");
        expect(segsB.ok).toBe(true);
        if (segsB.ok) {
          const byId = new Map(segsB.value.map((seg) => [seg.segmentId, seg]));
          expect(byId.get("seg-ui-ctb-mic-unlabeled")?.speakerLabel).toBe(
            "Alice",
          );
          expect(byId.get("seg-ui-ctb-mic-explicit")?.speakerLabel).toBe(
            "Alice",
          );
          expect(byId.get("seg-ui-ctb-sys-explicit")?.speakerLabel).toBe(
            "Vault Owner",
          );
        }
      });
    } finally {
      services.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("rejected deleteRecording catches IPC transport errors into error banner without unhandled rejection and preserves unsaved scratchpad across reload, switch, and Generate Minutes", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-del-reject-"));
    let clock = 1_760_570_000_000;
    const tick = (): number => {
      clock += 100;
      return clock;
    };
    const observedPrompts: string[] = [];
    const unhandledRejections: unknown[] = [];
    const onUnhandledRejection = (reason: unknown): void => {
      unhandledRejections.push(reason);
    };
    process.on("unhandledRejection", onUnhandledRejection);

    const services = await createDesktopServices({
      userDataDir: workDir,
      safeStorage: makeFakeSafeStorage(),
      platform: "darwin",
      disableFfmpeg: true,
      nowMs: tick,
      httpFetcher: async (request) => {
        const bodyText =
          typeof request.body === "string"
            ? request.body
            : new TextDecoder().decode(request.body);
        observedPrompts.push(bodyText);
        const payload = JSON.stringify({
          summary: `Delete reject recovery Minutes #${observedPrompts.length}`,
          decisions: [],
          actionItems: [
            {
              owner: "Vault Owner",
              text: "Verify action survives rejected delete",
              citation: {
                recordingId: "rec-del-rej-a",
                segmentId: "seg-del-rej-a",
                trackRole: "local_mic",
                startMs: 0,
                endMs: 2_000,
                quote: "Alpha line for rejected delete check",
              },
            },
          ],
          topics: [],
          citations: [
            {
              recordingId: "rec-del-rej-a",
              segmentId: "seg-del-rej-a",
              trackRole: "local_mic",
              startMs: 0,
              endMs: 2_000,
              quote: "Alpha line for rejected delete check",
            },
          ],
        });
        return {
          status: 200,
          bodyText: JSON.stringify({
            message: { role: "assistant", content: payload },
          }),
        };
      },
    });

    try {
      await services.vault.createRecording({
        recordingId: "rec-del-rej-a",
        title: "Reject Delete Alpha",
        source: "desktop_macos",
        durationMs: 10_000,
        createdAtMs: 1_760_570_002_000,
      });
      await services.vault.upsertTranscriptSegments("rec-del-rej-a", [
        {
          segmentId: "seg-del-rej-a",
          trackRole: "local_mic",
          speakerLabel: "Vault Owner",
          startMs: 0,
          endMs: 2_000,
          text: "Alpha line for rejected delete check",
          revision: 1,
        },
      ]);
      await services.metadata.saveScratchpad(
        "rec-del-rej-a",
        "Persisted Alpha Notes",
        tick(),
      );
      const rev1 = await services.worker.generateMinutes({
        recordingId: "rec-del-rej-a",
        textProviderId: "local:ollama",
      });
      expect(rev1.ok).toBe(true);

      await services.vault.createRecording({
        recordingId: "rec-del-rej-b",
        title: "Reject Delete Beta",
        source: "desktop_macos",
        durationMs: 10_000,
        createdAtMs: 1_760_570_001_000,
      });

      const inProcess = createInProcessPreloadApi(services);
      const origGet = inProcess.api.recordings.get;
      const origSave = inProcess.api.recordings.saveScratchpad;
      const origDelete = inProcess.api.recordings.deleteRecording;
      let failSave = true;
      let alphaGets = 0;
      let saveAttempts = 0;
      let deleteAttempts = 0;

      const wrappedApi = {
        ...inProcess.api,
        recordings: {
          ...inProcess.api.recordings,
          get: async (req: Parameters<typeof origGet>[0]) => {
            const res = await origGet(req);
            if (req.recordingId === "rec-del-rej-a") {
              alphaGets += 1;
            }
            return res;
          },
          saveScratchpad: async (req: Parameters<typeof origSave>[0]) => {
            if (req.recordingId === "rec-del-rej-a") {
              saveAttempts += 1;
              if (failSave) {
                return {
                  ok: false as const,
                  error: {
                    kind: "storage-error" as const,
                    message: "Scratchpad temporarily offline",
                  },
                };
              }
            }
            return origSave(req);
          },
          deleteRecording: async (req: Parameters<typeof origDelete>[0]) => {
            if (req.recordingId === "rec-del-rej-a") {
              deleteAttempts += 1;
              throw new Error("IPC transport failed");
            }
            return origDelete(req);
          },
        },
      };

      await withRendererDom("http://localhost:3000/", async (dom) => {
        const slot = dom.createSlot("delete-reject-root");
        const getTitle = (): unknown =>
          Reflect.get(
            slot.container.querySelector('[aria-label="Meeting title"]') ?? {},
            "value",
          );
        const getPadValue = (): unknown =>
          Reflect.get(
            slot.container.querySelector('[aria-label="Owner scratchpad"]') ??
              {},
            "value",
          );
        const getPadStatus = (): string =>
          (
            slot.container.querySelector('[data-slot="scratchpad-status"]')
              ?.textContent ?? ""
          ).trim();
        const getActionCheckbox = () =>
          slot.container.querySelector(
            'section[aria-label="Action items"] input[type="checkbox"]',
          );
        const getBannerText = (): string =>
          (
            slot.container.querySelector('[data-slot="workspace-banner"]')
              ?.textContent ?? ""
          ).trim();

        await slot.render(
          createElement(DesktopApp, {
            api: wrappedApi,
            initialView: "workspace",
          }),
        );
        await dom.waitFor(
          () =>
            getTitle() === "Reject Delete Alpha" &&
            getPadValue() === "Persisted Alpha Notes" &&
            getActionCheckbox() !== null,
          "Reject Delete Alpha loaded",
        );

        await dom.flush(() => {
          getActionCheckbox()?.dispatchEvent(
            new dom.window.MouseEvent("click", { bubbles: true }),
          );
        });
        expect(Reflect.get(getActionCheckbox() ?? {}, "checked")).toBe(true);

        await dom.flush(() => {
          setControlValue(
            dom.window,
            slot.container.querySelector('[aria-label="Owner scratchpad"]'),
            "Unsaved Draft Surviving IPC Rejection",
          );
        });
        await dom.waitFor(
          () => saveAttempts === 1 && getPadStatus() === "Unsaved",
          "unsaved draft recorded after save failure",
          1_500,
        );

        await dom.flush(() => {
          slot.container
            .querySelector('[aria-label="Delete recording"]')
            ?.dispatchEvent(
              new dom.window.MouseEvent("click", { bubbles: true }),
            );
        });
        await dom.waitFor(
          () =>
            slot.container.querySelector(
              '[aria-label="Confirm Delete Recording"]',
            ) !== null,
          "delete confirmation bar shown",
        );
        await dom.flush(() => {
          slot.container
            .querySelector('[aria-label="Confirm Delete Recording"]')
            ?.dispatchEvent(
              new dom.window.MouseEvent("click", { bubbles: true }),
            );
        });

        await dom.waitFor(
          () =>
            deleteAttempts === 1 &&
            getBannerText().includes("IPC transport failed"),
          "rejected deleteRecording rendered IPC transport failed banner",
          1_000,
        );
        await new Promise<void>((resolve) => setTimeout(resolve, 25));
        expect(unhandledRejections).toEqual([]);
        expect(
          slot.container.querySelector('[data-slot="delete-confirm-bar"]'),
        ).toBeNull();

        const getsBeforeReload = alphaGets;
        await dom.flush(() => {
          slot.container
            .querySelector('[aria-label="Open meeting Reject Delete Alpha"]')
            ?.dispatchEvent(
              new dom.window.MouseEvent("click", { bubbles: true }),
            );
        });
        await dom.waitFor(
          () => alphaGets > getsBeforeReload,
          "reloaded Reject Delete Alpha",
        );
        expect(getPadValue()).toBe("Unsaved Draft Surviving IPC Rejection");
        expect(getPadStatus()).toBe("Unsaved");
        expect(Reflect.get(getActionCheckbox() ?? {}, "checked")).toBe(true);

        await dom.flush(() => {
          slot.container
            .querySelector('[aria-label="Open meeting Reject Delete Beta"]')
            ?.dispatchEvent(
              new dom.window.MouseEvent("click", { bubbles: true }),
            );
        });
        await dom.waitFor(
          () => getTitle() === "Reject Delete Beta",
          "switched to Reject Delete Beta",
        );

        const getsBeforeReturn = alphaGets;
        await dom.flush(() => {
          slot.container
            .querySelector('[aria-label="Open meeting Reject Delete Alpha"]')
            ?.dispatchEvent(
              new dom.window.MouseEvent("click", { bubbles: true }),
            );
        });
        await dom.waitFor(
          () =>
            alphaGets > getsBeforeReturn &&
            getTitle() === "Reject Delete Alpha",
          "switched back to Reject Delete Alpha",
        );
        expect(getPadValue()).toBe("Unsaved Draft Surviving IPC Rejection");
        expect(getPadStatus()).toBe("Unsaved");
        expect(Reflect.get(getActionCheckbox() ?? {}, "checked")).toBe(true);

        failSave = false;
        await dom.flush(() => {
          slot.container
            .querySelector('[aria-label="Generate Minutes"]')
            ?.dispatchEvent(
              new dom.window.MouseEvent("click", { bubbles: true }),
            );
        });
        await dom.waitFor(
          () => getBannerText().includes("Generated Minutes Rev 2"),
          "Generate Minutes flushed surviving draft into Rev 2",
          2_000,
        );
        expect(observedPrompts[1]).toContain(
          "Unsaved Draft Surviving IPC Rejection",
        );
        expect(observedPrompts[1]).not.toContain("Persisted Alpha Notes");

        const persistedPad =
          await services.metadata.getScratchpad("rec-del-rej-a");
        expect(persistedPad.ok).toBe(true);
        if (persistedPad.ok) {
          expect(persistedPad.value?.markdownText).toBe(
            "Unsaved Draft Surviving IPC Rejection",
          );
        }
        expect(unhandledRejections).toEqual([]);
      });
    } finally {
      process.off("unhandledRejection", onUnhandledRejection);
      services.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("PlaudDrawer Confirm checkbox captures checked synchronously before queued functional state updater runs", async () => {
    const baseApi = createDemoPreloadApi();
    const deleteCalls: Array<
      Parameters<typeof baseApi.plaud.deleteFromDevice>[0]
    > = [];
    const wrappedApi = {
      ...baseApi,
      plaud: {
        ...baseApi.plaud,
        deleteFromDevice: async (
          payload: Parameters<typeof baseApi.plaud.deleteFromDevice>[0],
        ) => {
          deleteCalls.push(payload);
          return baseApi.plaud.deleteFromDevice(payload);
        },
      },
    };

    await withRendererDom("http://localhost:3000/", async (dom) => {
      const slot = dom.createSlot("plaud-drawer-confirm-root");
      const getDeleteButton = (sessionId: number) =>
        dom.window.document.querySelector(
          `[aria-label="Delete Plaud session ${sessionId}"]`,
        );
      const getConfirmCheckbox = (sessionId: number) =>
        getDeleteButton(sessionId)
          ?.closest("li")
          ?.querySelector('input[type="checkbox"]') ?? null;

      await slot.render(
        createElement(
          StrictMode,
          null,
          createElement(PlaudDrawer, {
            open: true,
            onOpenChange: () => {},
            api: wrappedApi,
            onVaultUpdated: async () => {},
            mode: "dark",
          }),
        ),
      );

      await dom.waitFor(
        () =>
          dom.window.document.querySelector(
            '[aria-label="Plaud BLE Hardware Tab"]',
          ) !== null,
        "Plaud BLE Hardware tab mounted",
      );

      await dom.flush(() => {
        dom.window.document
          .querySelector('[aria-label="Plaud BLE Hardware Tab"]')
          ?.dispatchEvent(
            new dom.window.MouseEvent("click", { bubbles: true }),
          );
      });

      await dom.flush(() => {
        dom.window.document
          .querySelector('[aria-label="Scan Plaud BLE Devices"]')
          ?.dispatchEvent(
            new dom.window.MouseEvent("click", { bubbles: true }),
          );
      });
      await dom.waitFor(
        () =>
          Reflect.get(
            dom.window.document.querySelector(
              '[aria-label="Plaud BLE device ID"]',
            ) ?? {},
            "value",
          ) === "PLAUD-NOTE-DEMO",
        "Plaud BLE device discovered and selected",
      );

      await dom.flush(() => {
        dom.window.document
          .querySelector('[aria-label="List Plaud Device Recordings"]')
          ?.dispatchEvent(
            new dom.window.MouseEvent("click", { bubbles: true }),
          );
      });
      await dom.waitFor(
        () =>
          dom.window.document.querySelector(
            '[aria-label="Pull Plaud session 4091"]',
          ) !== null &&
          dom.window.document.querySelector(
            '[aria-label="Pull Plaud session 4092"]',
          ) !== null,
        "Plaud device sessions listed",
      );

      await dom.flush(() => {
        dom.window.document
          .querySelector('[aria-label="Pull Plaud session 4091"]')
          ?.dispatchEvent(
            new dom.window.MouseEvent("click", { bubbles: true }),
          );
      });
      await dom.waitFor(
        () => Reflect.get(getConfirmCheckbox(4091) ?? {}, "disabled") === false,
        "Confirm checkbox enabled after session 4091 backup receipt",
      );

      await dom.flush(() => {
        dom.window.document
          .querySelector('[aria-label="Pull Plaud session 4092"]')
          ?.dispatchEvent(
            new dom.window.MouseEvent("click", { bubbles: true }),
          );
      });
      await dom.waitFor(
        () => Reflect.get(getConfirmCheckbox(4092) ?? {}, "disabled") === false,
        "Confirm checkbox enabled after session 4092 backup receipt",
      );

      expect(Reflect.get(getDeleteButton(4091) ?? {}, "disabled")).toBe(true);
      expect(Reflect.get(getDeleteButton(4092) ?? {}, "disabled")).toBe(true);

      await dom.flush(() => {
        getConfirmCheckbox(4091)?.dispatchEvent(
          new dom.window.MouseEvent("click", { bubbles: true }),
        );
      });
      expect(Reflect.get(getConfirmCheckbox(4091) ?? {}, "checked")).toBe(true);
      expect(Reflect.get(getDeleteButton(4091) ?? {}, "disabled")).toBe(false);
      expect(Reflect.get(getDeleteButton(4092) ?? {}, "disabled")).toBe(true);

      await dom.flush(() => {
        getConfirmCheckbox(4091)?.dispatchEvent(
          new dom.window.MouseEvent("click", { bubbles: true }),
        );
        getConfirmCheckbox(4092)?.dispatchEvent(
          new dom.window.MouseEvent("click", { bubbles: true }),
        );
      });
      expect(Reflect.get(getConfirmCheckbox(4091) ?? {}, "checked")).toBe(
        false,
      );
      expect(Reflect.get(getDeleteButton(4091) ?? {}, "disabled")).toBe(true);
      expect(Reflect.get(getConfirmCheckbox(4092) ?? {}, "checked")).toBe(true);
      expect(Reflect.get(getDeleteButton(4092) ?? {}, "disabled")).toBe(false);

      await dom.flush(() => {
        getDeleteButton(4092)?.dispatchEvent(
          new dom.window.MouseEvent("click", { bubbles: true }),
        );
      });
      await dom.waitFor(
        () => deleteCalls.length === 1 && getDeleteButton(4092) === null,
        "session 4092 deleted after confirmation",
      );
      expect(deleteCalls[0]).toEqual({
        deviceId: "PLAUD-NOTE-DEMO",
        sessionId: 4092,
        confirmed: true,
        verifiedBackupPath: "/demo/plaud-pulls/4092.ogg",
      });
    });
  });

  test("beforeunload starts the pending save and quit waits for the edit queued behind it", async () => {
    const userDataDir = await mkdtemp(join(tmpdir(), "cominutes-unload-"));
    const services = await createDesktopServices({
      userDataDir,
      safeStorage: makeFakeSafeStorage(),
      platform: "darwin",
      disableFfmpeg: true,
    });
    const gate = Promise.withResolvers<void>();
    try {
      const recordingId = "rec-unload";
      await services.vault.createRecording({
        recordingId,
        title: "Unload Meeting",
        source: "desktop_macos",
        durationMs: 10_000,
        createdAtMs: 1_760_200_000_000,
      });
      const bridge = createInProcessPreloadApi(services);
      const saves: string[] = [];
      await withRendererDom("http://localhost:3000/", async (dom) => {
        const slot = dom.createSlot("unload-root");
        await slot.render(
          createElement(DesktopApp, {
            api: {
              ...bridge.api,
              recordings: {
                ...bridge.api.recordings,
                async saveScratchpad(payload) {
                  saves.push(payload.markdownText);
                  await gate.promise;
                  return bridge.api.recordings.saveScratchpad(payload);
                },
              },
            },
          }),
        );
        const pad = () =>
          slot.container.querySelector('[aria-label="Owner scratchpad"]');
        await dom.waitFor(() => pad() !== null, "scratchpad loaded");
        await dom.flush(() => {
          setControlValue(dom.window, pad(), "First draft");
          dom.window.dispatchEvent(new dom.window.Event("beforeunload"));
        });
        expect(saves).toEqual(["First draft"]);
        await dom.flush(() =>
          setControlValue(dom.window, pad(), "Latest draft"),
        );
        await dom.flush(async () => {
          const pending = bridge.flushBeforeQuit();
          gate.resolve();
          await pending;
          expect(saves).toEqual(["First draft", "Latest draft"]);
          const saved = await services.metadata.getScratchpad(recordingId);
          expect(saved.ok && saved.value?.markdownText).toBe("Latest draft");
        });
      });
    } finally {
      gate.resolve();
      services.close();
      await rm(userDataDir, { recursive: true, force: true });
    }
  });

  test("preload validates quit requests and acknowledges only after the handler settles", async () => {
    const sent: unknown[] = [];
    const renderer = Object.assign(new EventEmitter(), {
      send(channel: string, payload?: unknown) {
        sent.push([channel, payload]);
      },
    });
    const lifecycle = createBeforeQuitFlushLifecycle(renderer);
    const gate = Promise.withResolvers<void>();
    let calls = 0;
    const unsubscribe = lifecycle.onBeforeQuitFlush(async () => {
      calls += 1;
      await gate.promise;
    });
    const request = (payload: unknown) =>
      renderer.emit(IPC_CHANNELS.beforeQuitFlushRequest, {}, payload);
    for (const invalid of [
      null,
      {},
      { requestId: 1 },
      { requestId: "" },
      { requestId: "  " },
    ]) {
      request(invalid);
    }
    expect(calls).toBe(0);
    request({ requestId: "quit-1" });
    expect(calls).toBe(1);
    expect(sent).toEqual([[IPC_CHANNELS.beforeQuitFlushReady, undefined]]);
    gate.resolve();
    await gate.promise;
    await Promise.resolve();
    unsubscribe();
    expect(request({ requestId: "quit-2" })).toBe(false);
    expect(sent).toEqual([
      [IPC_CHANNELS.beforeQuitFlushReady, undefined],
      [IPC_CHANNELS.beforeQuitFlushAck, { requestId: "quit-1" }],
      [IPC_CHANNELS.beforeQuitFlushUnready, undefined],
    ]);
  });

  test.each([
    "idle",
    "hidden",
    "two recordings",
    "edit Beta during Alpha save",
    "edit after ack during capture seal",
    "transient autosave failure",
    "persistent autosave failure",
  ])(
    "bootDesktopApp flushes debounced scratchpad edits from DesktopApp before closing SQLite on before-quit (%s)",
    async (scenario) => {
      const userDataDir = await mkdtemp(
        join(tmpdir(), "cominutes-quit-scratchpad-e2e-"),
      );
      const { bootDesktopApp } = await import("../src/boot");
      const appEvents = new EventEmitter();
      const windowEvents = new EventEmitter();
      const ipcMain = Object.assign(new EventEmitter(), { handle() {} });
      const renderer = new EventEmitter();
      const events: string[] = [];
      const quitDone = Promise.withResolvers<void>();
      const editBeta = scenario === "edit Beta during Alpha save";
      const editAfterAck = scenario === "edit after ack during capture seal";
      const holdAlpha = scenario === "two recordings" || editBeta;
      const persistentFailure = scenario === "persistent autosave failure";
      const autosaveFails =
        persistentFailure || scenario === "transient autosave failure";
      let failWrites = autosaveFails;
      const unhandledRejections: unknown[] = [];
      const onUnhandledRejection = (reason: unknown) => {
        unhandledRejections.push(reason);
      };
      const alphaStarted = Promise.withResolvers<void>();
      const resumeQuit = Promise.withResolvers<void>();
      const sealStarted = Promise.withResolvers<void>();
      const acknowledged = Promise.withResolvers<void>();
      const secondSaved = Promise.withResolvers<void>();
      const dispatch = (target: EventEmitter, event: string) => {
        let prevented = false;
        target.emit(event, {
          preventDefault() {
            prevented = true;
          },
        });
        return { prevented };
      };
      let visible = true;
      const webContents = Object.assign(new EventEmitter(), {
        isDestroyed: () => false,
        send(channel: string, payload: unknown) {
          renderer.emit(channel, {}, payload);
        },
      });
      const lifecycle = createBeforeQuitFlushLifecycle(
        Object.assign(renderer, {
          send(channel: string, payload?: unknown) {
            if (channel === IPC_CHANNELS.beforeQuitFlushAck) {
              events.push("ack");
              acknowledged.resolve();
            }
            ipcMain.emit(channel, { sender: webContents }, payload);
          },
        }),
      );
      const windowMethods = {
        isDestroyed: () => false,
        isMinimized: () => false,
        restore() {},
        focus() {},
        async loadFile() {},
        async loadURL() {},
      };
      const runner = createSyntheticTestCaptureRunner();
      const serviceOptions = {
        userDataDir,
        safeStorage: makeFakeSafeStorage(),
        platform: "darwin",
        disableFfmpeg: true,
      } satisfies Parameters<typeof createDesktopServices>[0];
      process.on("unhandledRejection", onUnhandledRejection);
      try {
        const booted = await bootDesktopApp({
          app: Object.assign(appEvents, {
            requestSingleInstanceLock: () => true,
            quit() {
              events.push("app:quit");
              dispatch(appEvents, "before-quit");
              quitDone.resolve();
            },
            async whenReady() {},
            getPath: () => userDataDir,
          }),
          ipcMain,
          safeStorage: serviceOptions.safeStorage,
          resourcesPath: join(userDataDir, "empty-resources"),
          rendererHtmlPath: join(userDataDir, "index.html"),
          createMainWindow: () =>
            Object.assign(windowEvents, {
              ...windowMethods,
              isVisible: () => visible,
              hide() {
                visible = false;
              },
              webContents,
            }),
          createMiniRecorderWindow: () =>
            Object.assign(new EventEmitter(), {
              ...windowMethods,
              webContents: { isDestroyed: () => false, send() {}, on() {} },
            }),
          async createServices(options) {
            const inner = await createDesktopServices({
              ...options,
              ...serviceOptions,
              captureRunner: {
                ...runner,
                async start(request) {
                  const started = await runner.start(request);
                  if (!started.ok) return started;
                  return {
                    ok: true,
                    value: {
                      ...started.value,
                      async stopAndSeal() {
                        sealStarted.resolve();
                        await resumeQuit.promise;
                        const sealed = await started.value.stopAndSeal();
                        if (sealed.ok) events.push("sealed");
                        return sealed;
                      },
                    },
                  };
                },
              },
            });
            return {
              ...inner,
              close() {
                events.push("vault:close");
                inner.close();
              },
            };
          },
        });
        if (booted.status !== "started")
          throw new Error("Expected desktop boot to start");
        if (editAfterAck) {
          const started = await booted.services.capture.startRecording({
            sessionId: "sess-quit-pad",
            title: "Active capture",
            flushIntervalMs: 1_000,
          });
          expect(started.ok).toBe(true);
        }
        const recordings = [
          {
            recordingId: "rec-quit-pad-1",
            title: "Meeting Alpha",
            notes: "Unsaved debounced notes before idle quit",
            persisted: false,
          },
          {
            recordingId: "rec-quit-pad-2",
            title: "Meeting Beta",
            notes: "Second meeting notes",
            persisted: editBeta,
          },
        ].slice(0, holdAlpha ? 2 : 1);
        for (const [index, recording] of recordings.entries()) {
          const created = await booted.services.vault.createRecording({
            recordingId: recording.recordingId,
            title: recording.title,
            source: "desktop_macos",
            durationMs: 10_000,
            createdAtMs: 1_760_200_000_000 - index,
          });
          expect(created.ok).toBe(true);
          if (recording.persisted) {
            const persisted = await booted.services.metadata.saveScratchpad(
              recording.recordingId,
              recording.notes,
              1_760_200_000_001,
            );
            expect(persisted.ok).toBe(true);
          }
        }
        const { api } = createInProcessPreloadApi(booted.services);
        await withRendererDom("http://localhost:3000/", async (dom) => {
          const slot = dom.createSlot("quit-scratchpad-root");
          await slot.render(
            createElement(DesktopApp, {
              api: {
                ...api,
                lifecycle,
                recordings: {
                  ...api.recordings,
                  async saveScratchpad(payload) {
                    if (failWrites) {
                      events.push("save:failed");
                      throw new Error("Scratchpad write failed");
                    }
                    if (holdAlpha && payload.recordingId === "rec-quit-pad-1") {
                      alphaStarted.resolve();
                      await resumeQuit.promise;
                    }
                    const result = await api.recordings.saveScratchpad(payload);
                    events.push(payload.recordingId);
                    if (payload.recordingId === "rec-quit-pad-2")
                      secondSaved.resolve();
                    return result;
                  },
                },
              },
              initialView: "workspace",
            }),
          );
          const pad = () =>
            slot.container.querySelector('[aria-label="Owner scratchpad"]');
          for (const [index, recording] of recordings.entries()) {
            if (index > 0) {
              await dom.flush(() => {
                slot.container
                  .querySelector('[aria-label="Open meeting Meeting Beta"]')
                  ?.dispatchEvent(
                    new dom.window.MouseEvent("click", { bubbles: true }),
                  );
              });
            }
            await dom.waitFor(
              () =>
                Reflect.get(
                  slot.container.querySelector(
                    '[aria-label="Meeting title"]',
                  ) ?? {},
                  "value",
                ) === recording.title,
              recording.title,
            );
            if (recording.persisted) {
              expect(Reflect.get(pad() ?? {}, "value")).toBe(recording.notes);
              continue;
            }
            await dom.flush(() => {
              setControlValue(dom.window, pad(), recording.notes);
            });
          }
          if (scenario === "hidden") {
            expect(dispatch(windowEvents, "close").prevented).toBe(true);
            expect(visible).toBe(false);
          }
          const padStatus = () =>
            slot.container.querySelector('[data-slot="scratchpad-status"]')
              ?.textContent;
          if (autosaveFails) {
            await dom.waitFor(
              () => events.length === 1 && padStatus() === "Unsaved",
              "autosave failed and left the draft unsaved",
            );
            failWrites = persistentFailure;
          }
          for (const recording of recordings) {
            if (recording.persisted) continue;
            expect(
              await booted.services.metadata.getScratchpad(
                recording.recordingId,
              ),
            ).toEqual({ ok: true, value: undefined });
          }
          expect(events).toEqual(autosaveFails ? ["save:failed"] : []);
          await dom.flush(() => {
            const firstQuit = dispatch(appEvents, "before-quit");
            expect(firstQuit.prevented).toBe(true);
          });
          if (scenario === "two recordings") {
            await secondSaved.promise;
            await new Promise<void>((resolve) => setImmediate(resolve));
            expect(events).toEqual(["rec-quit-pad-2"]);
          } else if (editBeta) {
            await alphaStarted.promise;
            expect(events).toEqual([]);
          } else if (editAfterAck) {
            await Promise.all([sealStarted.promise, acknowledged.promise]);
            expect(events).toEqual(["rec-quit-pad-1", "ack"]);
          }
          if (editBeta || editAfterAck) {
            await dom.flush(() => {
              setControlValue(dom.window, pad(), "Late edit during quit");
            });
          }
          const displayed = Reflect.get(pad() ?? {}, "value");
          await dom.flush(async () => {
            resumeQuit.resolve();
            await quitDone.promise;
          });
          expect(displayed).toBe(recordings.at(-1)?.notes);
          if (autosaveFails) {
            expect(padStatus()).toBe(persistentFailure ? "Unsaved" : "Saved");
            dom.window.dispatchEvent(new dom.window.Event("beforeunload"));
          }
        });
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(unhandledRejections).toEqual([]);
        expect(events).toEqual([
          ...(autosaveFails ? ["save:failed"] : []),
          ...(scenario === "two recordings" ? ["rec-quit-pad-2"] : []),
          persistentFailure ? "save:failed" : "rec-quit-pad-1",
          "ack",
          ...(editAfterAck ? ["sealed"] : []),
          "vault:close",
          "app:quit",
        ]);
        expect(ipcMain.eventNames()).toEqual([]);
        expect(renderer.eventNames()).toEqual([]);
        const reopened = await createDesktopServices(serviceOptions);
        try {
          for (const recording of recordings) {
            const saved = await reopened.metadata.getScratchpad(
              recording.recordingId,
            );
            expect(saved.ok).toBe(true);
            if (saved.ok)
              expect(saved.value?.markdownText).toBe(
                persistentFailure ? undefined : recording.notes,
              );
          }
        } finally {
          reopened.close();
        }
      } finally {
        process.off("unhandledRejection", onUnhandledRejection);
        resumeQuit.resolve();
        await rm(userDataDir, { recursive: true, force: true });
      }
    },
  );
});
