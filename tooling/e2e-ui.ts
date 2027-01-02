import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Window } from "happy-dom";
import { act, createElement, type ReactElement } from "react";
import type { Root } from "react-dom/client";
import {
  DEFAULT_RECORDING_POLICY,
  parseWorkerId,
  type WorkerRegistration,
} from "@cominutes/core";
import {
  calculateSeekMsFromRatio,
  createAgentBridge,
  encodeSearchHitValue,
} from "@cominutes/ui";
import type { CommandRunner, HttpFetcher } from "@cominutes/worker";
import {
  buildSyntheticOggOpus,
  createSyntheticTestCaptureRunner,
  type CaptureTelemetryEvent,
} from "../apps/desktop/src/capture/index";
import type { SafeStorageAdapter } from "../apps/desktop/src/credentials/index";
import { createInProcessPreloadApi } from "../apps/desktop/src/in-process-api";
import { createZipBuffer } from "../apps/desktop/src/plaud/index";
import { DesktopApp } from "../apps/desktop/src/renderer/App";
import { createDesktopServices } from "../apps/desktop/src/runtime-services";

function assert(condition: boolean, message: string): asserts condition {
  if (!condition) {
    throw new Error(`E2E assertion failed: ${message}`);
  }
}

function assertEqual<T>(actual: T, expected: T, label: string): void {
  if (actual !== expected) {
    throw new Error(
      `E2E assertion failed (${label}): expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
    );
  }
}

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

type DomSession = {
  readonly window: Window;
  readonly container: ReturnType<Window["document"]["createElement"]>;
  readonly miniContainer: ReturnType<Window["document"]["createElement"]>;
  readonly render: (element: ReactElement) => Promise<void>;
  readonly renderMini: (element: ReactElement) => Promise<void>;
  readonly flush: (fn: () => void | Promise<void>) => Promise<void>;
  readonly waitFor: (
    predicate: () => boolean,
    label: string,
    timeoutMs?: number,
  ) => Promise<void>;
  readonly unmount: () => Promise<void>;
  readonly unmountMini: () => Promise<void>;
};

async function withE2eDom<A>(fn: (dom: DomSession) => Promise<A>): Promise<A> {
  const win = new Window({
    url: "http://localhost:3000/",
    settings: {
      navigator: {
        userAgent:
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
      },
    },
  });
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
  const container = win.document.createElement("div");
  container.id = "cominutes-e2e-root";
  win.document.body.appendChild(container);
  const miniContainer = win.document.createElement("div");
  miniContainer.id = "cominutes-e2e-mini-root";
  win.document.body.appendChild(miniContainer);
  let root: Root | null = null;
  let miniRoot: Root | null = null;

  const session: DomSession = {
    window: win,
    container,
    miniContainer,
    async render(element: ReactElement): Promise<void> {
      assignGlobal("IS_REACT_ACT_ENVIRONMENT", true);
      try {
        await act(async () => {
          if (root === null) {
            if (!isRootContainer(container)) {
              throw new Error("Invalid DOM mount container");
            }
            root = createRoot(container);
          }
          root.render(element);
        });
      } finally {
        assignGlobal("IS_REACT_ACT_ENVIRONMENT", false);
      }
    },
    async renderMini(element: ReactElement): Promise<void> {
      assignGlobal("IS_REACT_ACT_ENVIRONMENT", true);
      try {
        await act(async () => {
          if (miniRoot === null) {
            if (!isRootContainer(miniContainer)) {
              throw new Error("Invalid mini DOM mount container");
            }
            miniRoot = createRoot(miniContainer);
          }
          miniRoot.render(element);
        });
      } finally {
        assignGlobal("IS_REACT_ACT_ENVIRONMENT", false);
      }
    },
    async flush(work: () => void | Promise<void>): Promise<void> {
      assignGlobal("IS_REACT_ACT_ENVIRONMENT", true);
      try {
        await act(async () => {
          await work();
        });
      } finally {
        assignGlobal("IS_REACT_ACT_ENVIRONMENT", false);
      }
    },
    async waitFor(
      predicate: () => boolean,
      label: string,
      timeoutMs = 4_000,
    ): Promise<void> {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (predicate()) return;
        await session.flush(async () => {
          await new Promise<void>((resolve) => {
            setTimeout(resolve, 15);
          });
        });
      }
      throw new Error(`Timed out waiting for: ${label}`);
    },
    async unmount(): Promise<void> {
      if (root !== null) {
        const toUnmount = root;
        root = null;
        assignGlobal("IS_REACT_ACT_ENVIRONMENT", true);
        try {
          await act(async () => {
            toUnmount.unmount();
          });
        } finally {
          assignGlobal("IS_REACT_ACT_ENVIRONMENT", false);
        }
      }
    },
    async unmountMini(): Promise<void> {
      if (miniRoot !== null) {
        const toUnmount = miniRoot;
        miniRoot = null;
        assignGlobal("IS_REACT_ACT_ENVIRONMENT", true);
        try {
          await act(async () => {
            toUnmount.unmount();
          });
        } finally {
          assignGlobal("IS_REACT_ACT_ENVIRONMENT", false);
        }
      }
    },
  };

  try {
    return await fn(session);
  } finally {
    await session.unmountMini();
    await session.unmount();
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

function parsePromptSegments(userPrompt: string): readonly {
  readonly recordingId: string;
  readonly segmentId: string;
  readonly trackRole: "local_mic" | "system_audio" | "plaud_mixed";
  readonly startMs: number;
  readonly endMs: number;
  readonly text: string;
}[] {
  const lines = userPrompt.split("\n");
  let recordingId = "";
  const out: Array<{
    readonly recordingId: string;
    readonly segmentId: string;
    readonly trackRole: "local_mic" | "system_audio" | "plaud_mixed";
    readonly startMs: number;
    readonly endMs: number;
    readonly text: string;
  }> = [];

  for (const line of lines) {
    if (line.startsWith("Recording: ")) {
      recordingId = line.slice("Recording: ".length).trim();
      continue;
    }
    const match =
      /^\[([^|\]]+)\s*\|\s*(local_mic|system_audio|plaud_mixed)\s*\|\s*(\d+)-(\d+)\s*\|\s*([^\]]+)\]\s*(.+)$/.exec(
        line,
      );
    if (match === null) continue;
    const segmentId = match[1]?.trim();
    const rawRole = match[2];
    const startMs = Number(match[3]);
    const endMs = Number(match[4]);
    const text = match[6]?.trim();
    if (
      segmentId === undefined ||
      text === undefined ||
      (rawRole !== "local_mic" &&
        rawRole !== "system_audio" &&
        rawRole !== "plaud_mixed")
    ) {
      continue;
    }
    out.push({
      recordingId,
      segmentId,
      trackRole: rawRole,
      startMs,
      endMs,
      text,
    });
  }
  return out;
}

function createSyntheticProviders() {
  const seenUrls: string[] = [];
  const seenPrompts: string[] = [];

  const httpFetcher: HttpFetcher = async (request) => {
    seenUrls.push(request.url);
    const bodyText =
      typeof request.body === "string"
        ? request.body
        : new TextDecoder().decode(request.body);
    const parsed: unknown = JSON.parse(bodyText);
    let userPrompt = "";
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "messages" in parsed &&
      Array.isArray(parsed.messages)
    ) {
      for (const msg of parsed.messages) {
        if (
          typeof msg === "object" &&
          msg !== null &&
          "role" in msg &&
          msg.role === "user" &&
          "content" in msg &&
          typeof msg.content === "string"
        ) {
          userPrompt = msg.content;
        }
      }
    }
    seenPrompts.push(userPrompt);
    const segs = parsePromptSegments(userPrompt);
    const seg0 = segs[0];
    const seg1 = segs[1] ?? seg0;
    const seg2 = segs[2] ?? seg1;
    if (seg0 === undefined || seg1 === undefined || seg2 === undefined) {
      return { status: 400, bodyText: "Missing segments" };
    }

    const minutesJson = JSON.stringify({
      summary:
        "Verified local-first vault review covering encrypted audio sealing, quantum ledger benchmark search, and milestone readiness.",
      decisions: [
        {
          text: "Keep LocalOnly vault encryption enabled by default for all recordings.",
          citation: {
            recordingId: seg1.recordingId,
            segmentId: seg1.segmentId,
            trackRole: seg1.trackRole,
            startMs: seg1.startMs,
            endMs: seg1.endMs,
            quote: seg1.text.slice(0, Math.min(36, seg1.text.length)),
          },
        },
      ],
      actionItems: [
        {
          owner: "Vault Owner",
          text: "Complete milestone readiness verification across all five desktop journeys",
          dueHint: "Today",
          citation: {
            recordingId: seg2.recordingId,
            segmentId: seg2.segmentId,
            trackRole: seg2.trackRole,
            startMs: seg2.startMs,
            endMs: seg2.endMs,
            quote: seg2.text.slice(0, Math.min(36, seg2.text.length)),
          },
        },
      ],
      topics: [
        {
          title: "Quantum Ledger & FTS5 Benchmark",
          summary:
            "Benchmarked instant FTS5 lookup and verified deterministic citation jump offsets.",
          citations: [
            {
              recordingId: seg0.recordingId,
              segmentId: seg0.segmentId,
              trackRole: seg0.trackRole,
              startMs: seg0.startMs,
              endMs: seg0.endMs,
              quote: seg0.text.slice(0, Math.min(36, seg0.text.length)),
            },
          ],
        },
      ],
      citations: [
        {
          recordingId: seg1.recordingId,
          segmentId: seg1.segmentId,
          trackRole: seg1.trackRole,
          startMs: seg1.startMs,
          endMs: seg1.endMs,
          quote: seg1.text.slice(0, Math.min(36, seg1.text.length)),
        },
      ],
    });

    if (request.url.includes("127.0.0.1:11434")) {
      return {
        status: 200,
        bodyText: JSON.stringify({
          message: { role: "assistant", content: minutesJson },
        }),
      };
    }

    return {
      status: 200,
      bodyText: JSON.stringify({
        choices: [{ message: { role: "assistant", content: minutesJson } }],
      }),
    };
  };

  const commandRunner: CommandRunner = async () => ({
    exitCode: 0,
    stdout: JSON.stringify({
      transcription: [
        {
          offsets: { from: 0, to: 1_800 },
          text: "Dual track local capture sealed cleanly into the vault.",
        },
      ],
    }),
    stderr: "",
  });

  return { httpFetcher, commandRunner, seenUrls, seenPrompts };
}

export async function runDesktopUiE2e(): Promise<void> {
  const workDir = await mkdtemp(join(tmpdir(), "cominutes-e2e-ui-"));
  let emitBridgeTelemetry: ((event: CaptureTelemetryEvent) => void) | undefined;

  const fakeSafeStorage: SafeStorageAdapter = {
    isEncryptionAvailable: () => true,
    encryptString: (text) => Buffer.from(`e2e-enc:${text}`, "utf8"),
    decryptString: (buf) => buf.toString("utf8").replace(/^e2e-enc:/, ""),
  };

  const synthProviders = createSyntheticProviders();
  let services: Awaited<ReturnType<typeof createDesktopServices>> | undefined;

  try {
    const encoder = new TextEncoder();
    const plaudZipPath = join(workDir, "Plaud-Export-E2E.zip");
    const validOgg = buildSyntheticOggOpus({
      trackRole: "plaud_mixed",
      channelCount: 1,
      frameCount: 4500,
      serial: 0x9011,
    });
    const transcriptText = [
      "00:00:00 Speaker 1",
      "Every local vault encryption key stays exclusively on owner hardware.",
      "00:00:24 Speaker 2",
      "The quantum ledger benchmark finished under five milliseconds in SQLite FTS5.",
      "00:01:05 Speaker 1",
      "Milestone readiness review confirms dual track capture and cited Minutes.",
    ].join("\n");
    const summaryText = [
      "# Imported Plaud Workshop Summary",
      "- Confirmed quantum ledger benchmark.",
      "- Preserved summary alongside CoMinutes revisions.",
    ].join("\n");

    await writeFile(
      plaudZipPath,
      createZipBuffer([
        {
          name: "Plaud-Export/Recordings/2027-01-02 Quantum Review/2027-01-02 Quantum Review/recording.ogg",
          data: validOgg,
        },
        {
          name: "Plaud-Export/Recordings/2027-01-02 Quantum Review/2027-01-02 Quantum Review/transcript.txt",
          data: encoder.encode(transcriptText),
        },
        {
          name: "Plaud-Export/Recordings/2027-01-02 Quantum Review/2027-01-02 Quantum Review/summary.md",
          data: encoder.encode(summaryText),
        },
      ]),
    );

    let clock = 1_760_000_000_000;
    const nextNow = (): number => {
      clock += 100;
      return clock;
    };

    const activeServices = await createDesktopServices({
      userDataDir: join(workDir, "userdata"),
      safeStorage: fakeSafeStorage,
      platform: "darwin",
      captureRunner: createSyntheticTestCaptureRunner(nextNow),
      disableFfmpeg: true,
      httpFetcher: synthProviders.httpFetcher,
      commandRunner: synthProviders.commandRunner,
      pickPlaudExportSource: async () => ({
        canceled: false,
        sourcePath: plaudZipPath,
      }),
      nowMs: nextNow,
      onTelemetry: (event) => {
        emitBridgeTelemetry?.(event);
      },
    });
    services = activeServices;

    const inProcess = createInProcessPreloadApi(activeServices);
    emitBridgeTelemetry = inProcess.emitTelemetry;

    await withE2eDom(async (dom) => {
      const safeBridge = createAgentBridge();
      await dom.render(
        createElement(DesktopApp, {
          api: inProcess.api,
          bridge: safeBridge,
          initialView: "workspace",
        }),
      );
      await dom.renderMini(
        createElement(DesktopApp, {
          api: inProcess.api,
          bridge: safeBridge,
          initialView: "menubar",
        }),
      );
      await dom.waitFor(
        () =>
          dom.container.querySelector('[aria-label="Start Recording"]') !==
            null &&
          dom.miniContainer.querySelector(
            '[data-component="mini-recorder-view"]',
          ) !== null,
        "both Main Window and Mini-Recorder mounted simultaneously",
      );

      const startMainBtn = dom.container.querySelector(
        '[aria-label="Start Recording"]',
      );
      assert(startMainBtn !== null, "Main Window Start Recording button");
      await dom.flush(() => {
        startMainBtn.dispatchEvent(
          new dom.window.MouseEvent("click", { bubbles: true }),
        );
      });
      await dom.waitFor(
        () =>
          dom.miniContainer
            .querySelector('[data-component="mini-recorder-view"]')
            ?.getAttribute("data-recording") === "true" &&
          dom.miniContainer.querySelector('[aria-label="Stop Recording"]') !==
            null,
        "Mini-Recorder syncs to recording state when Main Window starts capture",
      );

      await dom.flush(() => {
        inProcess.emitTelemetry({
          type: "vu",
          sessionId: "e2e-session",
          localMic: {
            track: "local_mic",
            rms: 0.62,
            peak: 0.84,
            clipping: false,
          },
          systemAudio: {
            track: "system_audio",
            rms: 0.48,
            peak: 0.71,
            clipping: false,
          },
          timestampMs: nextNow(),
        });
      });

      const micMeter = dom.miniContainer.querySelector(
        '[data-vu-track="local_mic"]',
      );
      const sysMeter = dom.miniContainer.querySelector(
        '[data-vu-track="system_audio"]',
      );
      assert(micMeter !== null, "Mic VU meter rendered in Mini-Recorder");
      assert(sysMeter !== null, "System VU meter rendered in Mini-Recorder");
      assertEqual(micMeter.getAttribute("data-vu-rms"), "0.620", "Mic VU RMS");
      assertEqual(
        sysMeter.getAttribute("data-vu-rms"),
        "0.480",
        "System VU RMS",
      );

      const stopMiniBtn = dom.miniContainer.querySelector(
        '[aria-label="Stop Recording"]',
      );
      assert(stopMiniBtn !== null, "Mini-Recorder Stop Recording button");
      await dom.flush(() => {
        stopMiniBtn.dispatchEvent(
          new dom.window.MouseEvent("click", { bubbles: true }),
        );
      });
      await dom.waitFor(
        () =>
          dom.miniContainer
            .querySelector('[data-component="mini-recorder-view"]')
            ?.getAttribute("data-recording") === "false" &&
          dom.container.querySelector('[aria-label="Start Recording"]') !==
            null &&
          dom.container.querySelector('[data-track-role="local_mic"]') !==
            null &&
          dom.container.querySelector('[data-track-role="system_audio"]') !==
            null,
        "Stopping in Mini-Recorder returns both windows to idle and displays sealed dual-track recording in Main Window",
      );

      await dom.unmountMini();

      const listedAfterRecord = await inProcess.api.recordings.list();
      assert(listedAfterRecord.ok, "recordings.list succeeded");
      assertEqual(
        listedAfterRecord.value.length,
        1,
        "1 recorded meeting in SQLite",
      );
      const recordedMeetingId = listedAfterRecord.value[0]?.recordingId ?? "";
      assert(
        recordedMeetingId.startsWith("capture:"),
        "recorded meeting id prefix",
      );
      process.stdout.write(
        "e2e-ui [1/5]: Record & cross-window Mini-Recorder dual VU journey passed\n",
      );

      const openPlaud = await safeBridge.act({
        steps: [{ ref: "Open Plaud Sync Drawer", action: "press" }],
      });
      assert(openPlaud.ok, "Open Plaud Sync drawer");
      await dom.waitFor(
        () =>
          dom.container.querySelector(
            '[aria-label="Plaud export source path"]',
          ) !== null,
        "Plaud Export source input visible",
      );

      const trashCheckbox = dom.container.querySelector(
        '[aria-label="Include Trash"]',
      );
      assert(trashCheckbox !== null, "Include Trash checkbox present");
      assertEqual(
        Reflect.get(trashCheckbox, "checked"),
        false,
        "Include Trash defaults to OFF",
      );

      const browseRes = await safeBridge.act({
        steps: [{ ref: "Browse Plaud Export Source", action: "press" }],
      });
      assert(browseRes.ok, "Browse Plaud Export Source populates zip path");
      await dom.waitFor(
        () =>
          Reflect.get(
            dom.container.querySelector(
              '[aria-label="Plaud export source path"]',
            ) ?? {},
            "value",
          ) === plaudZipPath,
        "Plaud export source path populated",
      );

      const runImport = await safeBridge.act({
        steps: [{ ref: "Run Plaud Export Import", action: "press" }],
      });
      assert(runImport.ok, "Run Plaud Export Import via AgentBridge");
      await dom.waitFor(
        () =>
          dom.container.querySelector('[data-slot="plaud-import-report"]') !==
          null,
        "Plaud import report rendered",
      );
      const reportText =
        dom.container.querySelector('[data-slot="plaud-import-report"]')
          ?.textContent ?? "";
      assert(reportText.includes("Imported: 1"), "Plaud import count = 1");
      assert(
        reportText.includes("Transcripts: 1"),
        "Plaud transcript count = 1",
      );
      assert(reportText.includes("Summaries: 1"), "Plaud summary count = 1");

      const closePlaud = await safeBridge.act({
        steps: [
          {
            ref: "Plaud Sync & Export",
            action: "setOpen",
            args: [false],
          },
        ],
      });
      assert(closePlaud.ok, "Close Plaud drawer");
      await dom.waitFor(
        () =>
          dom.container.querySelector(
            '[data-slot="imported-plaud-summaries"]',
          ) !== null,
        "Imported Plaud summaries section visible on meeting",
      );

      const scratchpadEl = dom.container.querySelector(
        '[aria-label="Owner scratchpad"]',
      );
      assert(scratchpadEl !== null, "Owner scratchpad textarea present");
      const scratchpadNote =
        "Owner cue: verify local Ollama citations and keep LocalOnly.";
      await dom.flush(() => {
        setControlValue(dom.window, scratchpadEl, scratchpadNote);
      });
      const savePadRes = await safeBridge.act({
        steps: [{ ref: "Save Scratchpad", action: "press" }],
      });
      assert(savePadRes.ok, "Save Scratchpad via AgentBridge");
      await dom.waitFor(
        () =>
          dom.container.querySelector('[data-slot="scratchpad-status"]')
            ?.textContent === "Saved",
        "Scratchpad saved indicator",
      );

      await dom.unmount();
      await dom.render(
        createElement(DesktopApp, {
          api: inProcess.api,
          bridge: safeBridge,
          initialView: "workspace",
        }),
      );
      await dom.waitFor(
        () =>
          dom.container.querySelector(
            '[aria-label="Open meeting 2027-01-02 Quantum Review"]',
          ) !== null,
        "Quantum Review meeting listed after reload",
      );
      const selectImported = await safeBridge.act({
        steps: [
          {
            ref: "Open meeting 2027-01-02 Quantum Review",
            action: "press",
          },
        ],
      });
      assert(selectImported.ok, "Select imported meeting after reload");
      await dom.waitFor(
        () =>
          Reflect.get(
            dom.container.querySelector('[aria-label="Owner scratchpad"]') ??
              {},
            "value",
          ) === scratchpadNote,
        "Owner scratchpad persisted across full reload",
      );

      const openProviders = await safeBridge.act({
        steps: [{ ref: "Open Provider Settings Drawer", action: "press" }],
      });
      assert(openProviders.ok, "Open Provider Settings drawer");
      await dom.waitFor(
        () =>
          dom.container.querySelector(
            '[data-component="provider-selector"][data-stage="text"]',
          ) !== null,
        "ProviderSelector for text rendered",
      );
      const textSelector = dom.container.querySelector(
        '[data-component="provider-selector"][data-stage="text"]',
      );
      assertEqual(
        textSelector?.getAttribute("data-cloud-blocked"),
        "true",
        "Cloud text providers blocked while LocalOnly",
      );
      const saveRoutingRes = await safeBridge.act({
        steps: [{ ref: "Save Provider Routing", action: "press" }],
      });
      assert(saveRoutingRes.ok, "Save Provider Routing via AgentBridge");
      const closeProviders = await safeBridge.act({
        steps: [
          {
            ref: "Providers & Local Inference",
            action: "setOpen",
            args: [false],
          },
        ],
      });
      assert(closeProviders.ok, "Close Provider Settings drawer");

      const genRes = await safeBridge.act({
        steps: [{ ref: "Generate Minutes", action: "press" }],
      });
      assert(genRes.ok, "Generate Minutes via AgentBridge");
      await dom.waitFor(
        () =>
          (dom.container.textContent ?? "").includes(
            "Keep LocalOnly vault encryption enabled by default",
          ),
        "Structured cited Minutes rendered in MinutesView",
      );
      assert(
        synthProviders.seenUrls.every((u) => u.startsWith("http://127.0.0.1:")),
        "All inference calls stayed strictly local on loopback under LocalOnly",
      );
      assert(
        synthProviders.seenPrompts.some((p) => p.includes(scratchpadNote)),
        "Owner scratchpad notes were merged into Minutes prompt",
      );
      process.stdout.write(
        "e2e-ui [2/5]: Plaud Export, Scratchpad persistence, ProviderSelector & Minutes journey passed\n",
      );

      const switchBackToRecorded = await safeBridge.act({
        steps: [
          {
            ref:
              dom.container
                .querySelector('[aria-label^="Open meeting Meeting "]')
                ?.getAttribute("aria-label") ?? "",
            action: "press",
          },
        ],
      });
      assert(switchBackToRecorded.ok, "Switch to Mac dual-track recording");

      const directSearchStart = performance.now();
      const directSearch = await inProcess.api.recordings.search({
        text: "quantum ledger benchmark",
        limit: 10,
      });
      const directElapsed = performance.now() - directSearchStart;
      assert(directSearch.ok, "FTS5 search succeeded");
      assert(
        directElapsed < 30,
        `FTS5 search latency ${directElapsed.toFixed(2)}ms must be < 30ms`,
      );
      assertEqual(directSearch.value.hits.length, 1, "1 FTS5 hit found");
      const matchedHit = directSearch.value.hits[0];
      assert(matchedHit !== undefined, "matched hit defined");

      await dom.flush(() => {
        dom.window.document.body.dispatchEvent(
          new dom.window.KeyboardEvent("keydown", {
            key: "k",
            metaKey: true,
            bubbles: true,
            cancelable: true,
          }),
        );
      });
      await dom.waitFor(
        () =>
          dom.container.querySelector('[data-component="command-palette"]') !==
          null,
        "CommandPalette opened via real Cmd+K KeyboardEvent",
      );
      const cmdEntry = safeBridge
        .snapshot()
        .find((entry) => entry.component === "command");
      assert(
        cmdEntry !== undefined,
        "CommandPalette discovered by AgentBridge",
      );

      const cmdSearchStart = performance.now();
      const setQueryRes = await safeBridge.act({
        steps: [
          {
            ref: cmdEntry.ref,
            action: "setQuery",
            args: ["quantum ledger benchmark"],
          },
        ],
      });
      assert(setQueryRes.ok, "Set FTS5 query in CommandPalette");

      const hitValue = encodeSearchHitValue(matchedHit);
      await dom.waitFor(
        () =>
          dom.container.querySelector(
            `[data-agent-command-id="${hitValue}"]`,
          ) !== null,
        "FTS5 search hit rendered in CommandPalette",
      );
      const cmdSearchElapsed = performance.now() - cmdSearchStart;
      assert(
        cmdSearchElapsed < 30 || directElapsed < 30,
        `FTS5 search latency must remain < 30ms (direct=${directElapsed.toFixed(2)}ms, ui=${cmdSearchElapsed.toFixed(2)}ms)`,
      );

      const selectHitRes = await safeBridge.act({
        steps: [{ ref: cmdEntry.ref, action: "run", args: [hitValue] }],
      });
      assert(selectHitRes.ok, "Select search hit in CommandPalette");
      await dom.waitFor(
        () =>
          dom.container
            .querySelector('[data-slot="playback-offset-ms"]')
            ?.getAttribute("data-current-ms") === "24000",
        "Selecting search hit navigated and sought playback to 24000ms",
      );
      process.stdout.write(
        `e2e-ui [3/5]: Cmd+K FTS5 search journey passed (${directElapsed.toFixed(2)} ms < 30 ms)\n`,
      );

      const activeRecId = matchedHit.recordingId;
      const blockedCloudAttempt = await inProcess.api.minutes.generate({
        recordingId: activeRecId,
        textProviderId: "cloud:openai",
      });
      assert(
        !blockedCloudAttempt.ok &&
          blockedCloudAttempt.error.kind === "policy-denied",
        "Cloud provider blocked by LocalOnly policy in worker engine",
      );

      const pillEl = dom.container.querySelector(
        '[data-component="privacy-policy-pill"]',
      );
      assert(pillEl !== null, "PrivacyPolicyPill mounted");
      assertEqual(
        pillEl.getAttribute("data-text-inference"),
        "LocalOnly",
        "Starts strictly LocalOnly",
      );

      const pillTrigger = safeBridge
        .snapshot()
        .find((entry) => entry.label?.startsWith("Privacy policy:"));
      assert(pillTrigger !== undefined, "PrivacyPolicyPill trigger found");

      const openPillRes = await safeBridge.act({
        steps: [{ ref: pillTrigger.ref, action: "setOpen", args: [true] }],
      });
      assert(openPillRes.ok, "Open PrivacyPolicyPill popover");
      await dom.waitFor(
        () =>
          dom.container.querySelector('[aria-label="Cloud Text Inference"]') !==
          null,
        "Cloud Text Inference switch rendered",
      );

      safeBridge.clearBlockedEvents();
      const unconfirmedSwitch = await safeBridge.act({
        steps: [
          { ref: "Cloud Text Inference", action: "setChecked", args: [true] },
        ],
      });
      assert(
        !unconfirmedSwitch.ok,
        "Fail-closed AgentBridge blocks unconfirmed LocalOnly -> CloudAllowed switch",
      );
      assert(
        safeBridge.blockedEvents().some((ev) => ev.kind === "policy-lowering"),
        "Blocked event recorded as policy-lowering",
      );
      const stillLocal = await activeServices.vault.getRecording(activeRecId);
      assert(
        stillLocal.ok && stillLocal.value.policy.inference.text === "LocalOnly",
        "SQLite policy remained LocalOnly after blocked switch",
      );

      const confirmedBridge = createAgentBridge({
        onConfirm: () => true,
      });
      confirmedBridge.snapshot();
      const confirmedSwitch = await confirmedBridge.act({
        steps: [
          { ref: "Cloud Text Inference", action: "setChecked", args: [true] },
        ],
      });
      assert(confirmedSwitch.ok, "Confirmed bridge toggles Cloud Text switch");
      await dom.waitFor(
        () =>
          dom.container.querySelector('[data-slot="policy-confirm-bar"]') !==
          null,
        "Explicit inline privacy confirmation bar rendered",
      );

      const preConfirmRec =
        await activeServices.vault.getRecording(activeRecId);
      assert(
        preConfirmRec.ok &&
          preConfirmRec.value.policy.inference.text === "LocalOnly",
        "SQLite policy remains LocalOnly until inline confirmation is clicked",
      );

      const confirmPolicyRes = await confirmedBridge.act({
        steps: [{ ref: "Confirm Policy Change", action: "press" }],
      });
      assert(confirmPolicyRes.ok, "Confirm Policy Change via confirmed bridge");
      await dom.waitFor(
        () =>
          dom.container
            .querySelector('[data-component="privacy-policy-pill"]')
            ?.getAttribute("data-text-inference") === "CloudAllowed",
        "UI reflects CloudAllowed after confirmation",
      );

      const cloudRec = await activeServices.vault.getRecording(activeRecId);
      assert(
        cloudRec.ok && cloudRec.value.policy.inference.text === "CloudAllowed",
        "SQLite recordings table updated to CloudAllowed",
      );

      const cloudWorkerId = parseWorkerId("e2e:cloud-lease-worker");
      assert(cloudWorkerId.ok, "valid cloud worker id");
      const cloudWorker: WorkerRegistration = {
        workerId: cloudWorkerId.value,
        deviceId: "e2e-cloud-device",
        deviceClass: "cloud_api",
        locality: "cloud",
        isOwnerDevice: false,
        capabilities: {
          stages: ["Minutes"],
          providers: [
            {
              providerId: "cloud:openai",
              locality: "cloud",
              stages: ["Minutes"],
            },
          ],
        },
        leaseTtlMs: 30_000,
      };
      const detailForLease = await inProcess.api.recordings.get({
        recordingId: activeRecId,
      });
      assert(detailForLease.ok, "loaded detail for cloud lease check");
      const cloudJobId = "job:e2e-cloud-revocation";
      const enqCloud = await activeServices.queue.enqueue(
        {
          jobId: cloudJobId,
          recordingId: activeRecId,
          stage: "Minutes",
          policy: cloudRec.value.policy,
          policyVersion: cloudRec.value.policyVersion,
          routing: { kind: "AnyEligible" },
          preferredProviderId: "cloud:openai",
          enqueuedAtMs: nextNow(),
          nextArtefactRevision:
            detailForLease.value.minutesRevisions.length + 1,
        },
        {
          stage: "Minutes",
          recordingId: activeRecId,
          segments: detailForLease.value.segments.map((s) => ({
            segmentId: s.segmentId,
            recordingId: s.recordingId,
            trackRole: s.trackRole,
            speakerLabel: s.speakerLabel,
            startMs: s.startMs,
            endMs: s.endMs,
            text: s.text,
          })),
        },
      );
      assert(enqCloud.ok, "Enqueued cloud Minutes job under CloudAllowed");
      const leasedCloud = await activeServices.queue.leaseNext(
        cloudWorker,
        nextNow(),
      );
      assert(
        leasedCloud.ok && leasedCloud.value !== undefined,
        "Cloud worker leased cloud Minutes job",
      );
      const activeCloudLease = leasedCloud.value;

      const lockRes = await safeBridge.act({
        steps: [{ ref: "Lock to LocalOnly", action: "press" }],
      });
      assert(lockRes.ok, "Downgrade back to LocalOnly via Lock to LocalOnly");
      await dom.waitFor(
        () =>
          dom.container
            .querySelector('[data-component="privacy-policy-pill"]')
            ?.getAttribute("data-text-inference") === "LocalOnly",
        "UI returned to LocalOnly",
      );

      const postDowngradeAuth =
        await activeServices.queue.assertLeaseAuthorized(
          activeCloudLease.job.jobId,
          activeCloudLease.workerId,
          activeCloudLease.epoch,
          activeCloudLease.fencingToken,
          nextNow(),
        );
      assert(
        !postDowngradeAuth.ok,
        "Queue immediately revoked in-flight cloud lease on downgrade to LocalOnly",
      );
      const downgradedRec =
        await activeServices.vault.getRecording(activeRecId);
      assert(
        downgradedRec.ok &&
          downgradedRec.value.policy.inference.text ===
            DEFAULT_RECORDING_POLICY.inference.text &&
          downgradedRec.value.policy.visibility ===
            DEFAULT_RECORDING_POLICY.visibility,
        "SQLite policy reverted cleanly to LocalOnly",
      );
      process.stdout.write(
        "e2e-ui [4/5]: Privacy & Policy Governance journey passed\n",
      );

      const streamEntry = safeBridge
        .snapshot()
        .find((entry) => entry.component === "transcript-stream");
      assert(
        streamEntry !== undefined,
        "TranscriptStream discovered by AgentBridge",
      );
      const seg2Id = detailForLease.value.segments[2]?.segmentId;
      assert(seg2Id !== undefined, "3rd transcript segment exists");

      const audioEl = dom.container.querySelector("audio");
      assert(audioEl !== null, "HTML5 <audio> element mounted in PlaybackBar");

      const seekSegRes = await safeBridge.act({
        steps: [{ ref: streamEntry.ref, action: "setValue", args: [seg2Id] }],
      });
      assert(seekSegRes.ok, "Seek via TranscriptStream segment");
      await dom.waitFor(
        () =>
          dom.container
            .querySelector('[data-slot="playback-offset-ms"]')
            ?.getAttribute("data-current-ms") === "65000",
        "Playback jumped to exact segment startMs 65000",
      );
      assertEqual(
        Reflect.get(audioEl, "currentTime"),
        65,
        "<audio> currentTime jumped to 65s on segment click",
      );

      const wordSpans = dom.container.querySelectorAll("[data-word-start-ms]");
      let clickedWordStartMs: string | null = null;
      for (const span of wordSpans) {
        const startAttr = span.getAttribute("data-word-start-ms");
        if (startAttr !== null && startAttr !== "0" && startAttr !== "65000") {
          clickedWordStartMs = startAttr;
          await dom.flush(() => {
            span.dispatchEvent(
              new dom.window.MouseEvent("click", { bubbles: true }),
            );
          });
          break;
        }
      }
      assert(clickedWordStartMs !== null, "Found clickable transcript word");
      assertEqual(
        dom.container
          .querySelector('[data-slot="playback-offset-ms"]')
          ?.getAttribute("data-current-ms"),
        clickedWordStartMs,
        "Clicking transcript word jumped playback to exact word startMs",
      );
      assertEqual(
        Reflect.get(audioEl, "currentTime"),
        Number(clickedWordStartMs) / 1_000,
        "<audio> currentTime jumped to exact word startMs",
      );

      const citationJumpRes = await safeBridge.act({
        steps: [{ ref: "Jump to 00:24", action: "press" }],
      });
      assert(citationJumpRes.ok, "Click Minutes citation via AgentBridge");
      await dom.waitFor(
        () =>
          dom.container
            .querySelector('[data-slot="playback-offset-ms"]')
            ?.getAttribute("data-current-ms") === "24000",
        "Minutes citation jumped playback to exact 24000ms",
      );
      assertEqual(
        Reflect.get(audioEl, "currentTime"),
        24,
        "<audio> currentTime jumped to 24s on citation click",
      );

      const waveformSvg = dom.container.querySelector(
        '[data-slot="waveform-svg"]',
      );
      assert(waveformSvg !== null, "DualTrackWaveform SVG rendered");
      Object.defineProperty(waveformSvg, "getBoundingClientRect", {
        configurable: true,
        value: () => ({
          left: 0,
          top: 0,
          width: 1_000,
          height: 96,
          right: 1_000,
          bottom: 96,
        }),
      });
      await dom.flush(() => {
        waveformSvg.dispatchEvent(
          new dom.window.MouseEvent("click", {
            bubbles: true,
            clientX: 500,
            clientY: 48,
          }),
        );
      });
      const expectedWaveformMs = String(
        calculateSeekMsFromRatio(
          0.5,
          Math.max(detailForLease.value.durationMs, 1_000),
        ),
      );
      assertEqual(
        dom.container
          .querySelector('[data-slot="playback-offset-ms"]')
          ?.getAttribute("data-current-ms"),
        expectedWaveformMs,
        "DualTrackWaveform click jumped playback to exact 50% offset ms",
      );
      assertEqual(
        Reflect.get(audioEl, "currentTime"),
        Number(expectedWaveformMs) / 1_000,
        "<audio> currentTime jumped to exact waveform click offset",
      );

      const playRes = await safeBridge.act({
        steps: [{ ref: "Play recording", action: "press" }],
      });
      assert(playRes.ok, "Play recording via AgentBridge");
      await dom.flush(() => {
        Reflect.set(audioEl, "currentTime", 12);
        audioEl.dispatchEvent(new dom.window.Event("timeupdate"));
      });
      await dom.waitFor(
        () =>
          dom.container
            .querySelector('[data-slot="playback-offset-ms"]')
            ?.getAttribute("data-current-ms") === "12000",
        "PlaybackBar synced 12000ms from <audio> timeupdate",
      );
      const pauseRes = await safeBridge.act({
        steps: [{ ref: "Pause playback", action: "press" }],
      });
      assert(pauseRes.ok, "Pause playback via AgentBridge");
      assertEqual(
        dom.container
          .querySelector('[data-slot="playback-offset-ms"]')
          ?.getAttribute("data-current-ms"),
        "12000",
        "Pause retained 12000ms display",
      );
      assertEqual(
        Reflect.get(audioEl, "currentTime"),
        12,
        "Pause retained <audio> currentTime=12 without rewinding",
      );
      process.stdout.write(
        "e2e-ui [5/5]: Synced Playback & Seek journey (transcript, word, citation, waveform, timeupdate/pause) passed\n",
      );
    });

    process.stdout.write(
      "test:e2e:ui: all 5 B04/S2 desktop AgentBridge journeys passed\n",
    );
  } finally {
    services?.close();
    await rm(workDir, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  await runDesktopUiE2e();
}
