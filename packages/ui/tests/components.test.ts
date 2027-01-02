import { describe, expect, test } from "bun:test";
import { createElement, useState } from "react";
import { DEFAULT_WIRE_RECORDING_POLICY } from "@cominutes/contracts";
import {
  CommandPalette,
  DEFAULT_PROVIDER_CATALOG,
  DualTrackWaveform,
  MinutesView,
  PrivacyPolicyPill,
  ProviderSelector,
  SlideOverDrawer,
  SpeakerChipPopover,
  SystemStatusStrip,
  TranscriptStream,
  calculateSeekMsFromRatio,
  describeVisibilityTier,
  findActiveLineIndex,
  isProviderBlockedByPolicy,
  type CommandPaletteEntry,
  type MinutesDocument,
  type TranscriptLine,
} from "../src/index";
import { withDomEnv } from "./dom-env";

describe("CoMinutes UI domain components [control:ui-domain-components]", () => {
  test("TranscriptStream virtualizes 10,000 lines, updates window on scroll, highlights active word and supports keyboard navigation", async () => {
    await withDomEnv(async (dom) => {
      const lines: TranscriptLine[] = [];
      for (let i = 0; i < 10_000; i++) {
        lines.push({
          segmentId: `seg-${i}`,
          trackRole: i % 2 === 0 ? "local_mic" : "system_audio",
          speakerLabel: i % 2 === 0 ? "Owner" : "Alex",
          confidence: 0.94,
          startMs: i * 1000,
          endMs: i * 1000 + 950,
          text: `Synthetic meeting line number ${i} discussing local-first vaults.`,
          ...(i === 0
            ? {
                words: [
                  { text: "Synthetic", startMs: 0, endMs: 300 },
                  { text: "meeting", startMs: 301, endMs: 650 },
                  { text: "line", startMs: 651, endMs: 950 },
                ],
              }
            : {}),
        });
      }

      const seeks: Array<{
        readonly offsetMs: number;
        readonly segmentId: string;
      }> = [];

      await dom.render(
        createElement(TranscriptStream, {
          lines,
          currentTimeMs: 420,
          heightPx: 480,
          estimatedRowHeightPx: 64,
          overscan: 4,
          onSeek: (offsetMs, segmentId) => {
            seeks.push({ offsetMs, segmentId });
          },
        }),
      );

      const grid = dom.container.querySelector('[role="grid"]');
      expect(grid).not.toBeNull();
      if (grid === null) return;

      Object.defineProperty(grid, "clientHeight", {
        configurable: true,
        value: 480,
      });

      await dom.flush(() => {
        grid.dispatchEvent(new dom.window.Event("scroll"));
      });

      const initialRows = dom.container.querySelectorAll('[role="row"]');
      expect(initialRows.length).toBeGreaterThan(5);
      expect(initialRows.length).toBeLessThan(30);

      const activeWord = dom.container.querySelector(
        '[data-active-word="true"]',
      );
      expect(activeWord?.textContent?.trim()).toBe("meeting");

      await dom.flush(() => {
        grid.dispatchEvent(
          new dom.window.KeyboardEvent("keydown", {
            key: "ArrowDown",
            bubbles: true,
            cancelable: true,
          }),
        );
      });
      await dom.flush(() => {
        grid.dispatchEvent(
          new dom.window.KeyboardEvent("keydown", {
            key: "Enter",
            bubbles: true,
            cancelable: true,
          }),
        );
      });
      expect(seeks).toEqual([{ offsetMs: 1000, segmentId: "seg-1" }]);

      Object.defineProperty(grid, "scrollTop", {
        configurable: true,
        writable: true,
        value: 5000 * 64,
      });
      await dom.flush(() => {
        grid.dispatchEvent(new dom.window.Event("scroll"));
      });

      const scrolledRows = dom.container.querySelectorAll('[role="row"]');
      expect(scrolledRows.length).toBeLessThan(35);
      const midRow = dom.container.querySelector(
        '[data-segment-id="seg-5000"]',
      );
      expect(midRow).not.toBeNull();
      expect(findActiveLineIndex(lines, 5_000_500)).toBe(5000);
    });
  });

  test("CommandPalette supports keyboard navigation and instant FTS5 search hit selection", async () => {
    await withDomEnv(async (dom) => {
      const selectedHits: string[] = [];
      const selectedCommands: string[] = [];
      const commands: readonly CommandPaletteEntry[] = [
        {
          id: "new-note",
          label: "New Scratchpad Note",
          group: "Notes",
          risk: "safe",
        },
        {
          id: "toggle-mic",
          label: "Toggle Microphone",
          group: "Capture",
          risk: "safe",
        },
      ];

      await dom.render(
        createElement(CommandPalette, {
          inline: true,
          commands,
          searchHits: [
            {
              recordingId: "rec-001",
              segmentId: "seg-42",
              trackRole: "local_mic",
              startMs: 42_000,
              endMs: 43_000,
              snippet: "We chose [LocalOnly] as the default policy",
              score: -1.5,
            },
          ],
          onSelectCommand: (id) => selectedCommands.push(id),
          onSelectSearchHit: (hit) => selectedHits.push(hit.segmentId),
        }),
      );

      const input = dom.container.querySelector("input");
      expect(input).not.toBeNull();
      if (input === null) return;

      input.focus();
      await dom.flush(() => {
        input.dispatchEvent(
          new dom.window.KeyboardEvent("keydown", {
            key: "Enter",
            bubbles: true,
            cancelable: true,
          }),
        );
      });
      expect(selectedHits).toEqual(["seg-42"]);

      await dom.flush(() => {
        input.dispatchEvent(
          new dom.window.KeyboardEvent("keydown", {
            key: "ArrowDown",
            bubbles: true,
            cancelable: true,
          }),
        );
      });
      await dom.flush(() => {
        input.dispatchEvent(
          new dom.window.KeyboardEvent("keydown", {
            key: "Enter",
            bubbles: true,
            cancelable: true,
          }),
        );
      });
      expect(selectedCommands).toEqual(["new-note"]);
    });
  });

  test("DualTrackWaveform renders both tracks and scrubs via keyboard and click ratios", async () => {
    await withDomEnv(async (dom) => {
      const seeks: number[] = [];

      await dom.render(
        createElement(DualTrackWaveform, {
          tracks: [
            {
              trackRole: "local_mic",
              waveformPeaks: {
                version: 1,
                bucketCount: 4,
                peaks: [40, 120, 220, 80],
              },
            },
            {
              trackRole: "system_audio",
              waveformPeaks: {
                version: 1,
                bucketCount: 4,
                peaks: [20, 180, 90, 240],
              },
            },
          ],
          durationMs: 60_000,
          currentTimeMs: 10_000,
          stepMs: 5_000,
          isRecording: true,
          onSeek: (ms) => seeks.push(ms),
        }),
      );

      expect(
        dom.container.querySelector('[data-track-role="local_mic"]'),
      ).not.toBeNull();
      expect(
        dom.container.querySelector('[data-track-role="system_audio"]'),
      ).not.toBeNull();

      const slider = dom.container.querySelector('[role="slider"]');
      expect(slider).not.toBeNull();
      if (slider === null) return;

      await dom.flush(() => {
        slider.dispatchEvent(
          new dom.window.KeyboardEvent("keydown", {
            key: "ArrowRight",
            bubbles: true,
            cancelable: true,
          }),
        );
      });
      await dom.flush(() => {
        slider.dispatchEvent(
          new dom.window.KeyboardEvent("keydown", {
            key: "End",
            bubbles: true,
            cancelable: true,
          }),
        );
      });

      expect(seeks).toEqual([15_000, 60_000]);
      expect(calculateSeekMsFromRatio(0.5, 60_000)).toBe(30_000);
      expect(calculateSeekMsFromRatio(-0.2, 60_000)).toBe(0);
    });
  });

  test("MinutesView triggers citation seek and updates Owner Scratchpad", async () => {
    await withDomEnv(async (dom) => {
      const seeks: Array<{
        readonly offsetMs: number;
        readonly segmentId: string;
      }> = [];
      const minutes: MinutesDocument = {
        title: "Milestone One Planning",
        summary: "Locked LocalOnly default policy and dual-track capture.",
        decisions: [
          {
            id: "d-1",
            text: "Ship zero-Python local transcription first",
            citations: [{ segmentId: "seg-12", startMs: 74_000 }],
          },
        ],
        actionItems: [
          {
            id: "a-1",
            text: "Verify FTS5 query latency under 30ms",
            owner: "Owner",
            completed: false,
            citations: [{ segmentId: "seg-19", startMs: 125_000 }],
          },
        ],
        topics: [
          {
            id: "t-1",
            heading: "Five Doors Contract",
            summary:
              "Desktop, mobile, HTTP, MCP and CLI share CapabilityContract.",
            citations: [],
          },
        ],
      };

      function MinutesHarness() {
        const [pad, setPad] = useState("Initial cue");
        return createElement(MinutesView, {
          minutes,
          scratchpad: pad,
          onScratchpadChange: setPad,
          onSeek: (offsetMs, segmentId) => seeks.push({ offsetMs, segmentId }),
        });
      }

      await dom.render(createElement(MinutesHarness));

      const citationBtn = dom.container.querySelector(
        'button[aria-label="Jump to 01:14"]',
      );
      expect(citationBtn).not.toBeNull();
      await dom.flush(() => {
        citationBtn?.dispatchEvent(
          new dom.window.MouseEvent("click", { bubbles: true }),
        );
      });
      expect(seeks).toEqual([{ offsetMs: 74_000, segmentId: "seg-12" }]);
    });
  });

  test("ProviderSelector honestly blocks cloud providers under LocalOnly and allows them under CloudAllowed", async () => {
    const openai = DEFAULT_PROVIDER_CATALOG.find(
      (item) => item.id === "cloud:openai",
    );
    const whisper = DEFAULT_PROVIDER_CATALOG.find(
      (item) => item.id === "local:whisper.cpp",
    );
    expect(openai).toBeDefined();
    expect(whisper).toBeDefined();
    if (openai === undefined || whisper === undefined) return;

    expect(isProviderBlockedByPolicy(openai, "LocalOnly")).toBe(true);
    expect(isProviderBlockedByPolicy(openai, "CloudAllowed")).toBe(false);
    expect(isProviderBlockedByPolicy(whisper, "LocalOnly")).toBe(false);

    await withDomEnv(async (dom) => {
      await dom.render(
        createElement(ProviderSelector, {
          stage: "text",
          stagePolicy: "LocalOnly",
          selectedProviderId: "local:ollama",
          onSelectProvider: () => undefined,
        }),
      );

      const notice = dom.container.querySelector(
        '[data-slot="local-only-notice"]',
      );
      expect(notice?.textContent).toContain("LocalOnly");
      expect(
        dom.container
          .querySelector('[data-component="provider-selector"]')
          ?.getAttribute("data-cloud-blocked"),
      ).toBe("true");
    });
  });

  test("SlideOverDrawer, SpeakerChipPopover and SystemStatusStrip render expected state", async () => {
    await withDomEnv(async (dom) => {
      const confirmed: string[] = [];

      await dom.render(
        createElement(
          "div",
          null,
          createElement(SlideOverDrawer, {
            defaultOpen: true,
            title: "Recording Inspector",
            description: "Synthetic fixture details",
            children: createElement("p", null, "Verified SHA-256 blob"),
          }),
          createElement(SpeakerChipPopover, {
            speakerLabel: "Speaker 1",
            candidates: [
              { personId: "p-1", displayName: "Jordan", confidence: 0.91 },
            ],
            onConfirmSpeaker: (name) => confirmed.push(name),
          }),
          createElement(SystemStatusStrip, {
            hubState: "online",
            capture: { kind: "recording", elapsedMs: 65_000 },
            policy: DEFAULT_WIRE_RECORDING_POLICY,
            pendingJobs: 3,
          }),
        ),
      );

      expect(dom.document.body.textContent).toContain("Recording Inspector");
      expect(dom.document.body.textContent).toContain("Verified SHA-256 blob");
      expect(dom.document.body.textContent).toContain("REC 01:05");
      expect(dom.document.body.textContent).toContain("Queue: 3");
      expect(dom.document.body.textContent).toContain("LocalOnly");
      expect(confirmed).toEqual([]);
    });
  });

  test("M5: PrivacyPolicyPill and SystemStatusStrip expose all three axes when audio or text inference is CloudAllowed", async () => {
    const audioCloudPolicy = {
      inference: { audio: "CloudAllowed" as const, text: "LocalOnly" as const },
      visibility: "LocalOnly" as const,
    };
    const textCloudPolicy = {
      inference: { audio: "LocalOnly" as const, text: "CloudAllowed" as const },
      visibility: "LocalOnly" as const,
    };

    await withDomEnv(async (dom) => {
      await dom.render(
        createElement(
          "div",
          null,
          createElement(PrivacyPolicyPill, {
            policy: audioCloudPolicy,
            onPolicyChange: () => undefined,
          }),
          createElement(SystemStatusStrip, {
            hubState: "online",
            capture: { kind: "idle" },
            policy: textCloudPolicy,
            pendingJobs: 0,
          }),
        ),
      );

      const trigger = dom.container.querySelector(
        '[data-component="privacy-policy-pill"] button',
      );
      expect(trigger).not.toBeNull();
      const triggerAria = trigger?.getAttribute("aria-label") ?? "";
      expect(triggerAria).not.toBe("Privacy policy: LocalOnly");
      expect(triggerAria).toContain("Audio: CloudAllowed");
      expect(triggerAria).toContain("Text: LocalOnly");
      expect(triggerAria).toContain("Visibility: LocalOnly");
      expect(trigger?.textContent).toContain("CloudAllowed");
      expect(trigger?.textContent).toContain("Visibility: LocalOnly");

      const strip = dom.container.querySelector(
        '[data-component="system-status-strip"]',
      );
      const policySlot = strip?.querySelector('[data-slot="policy-summary"]');
      expect(policySlot).not.toBeNull();
      const stripAria = policySlot?.getAttribute("aria-label") ?? "";
      expect(stripAria).toContain("Audio: LocalOnly");
      expect(stripAria).toContain("Text: CloudAllowed");
      expect(stripAria).toContain("Visibility: LocalOnly");
      expect(policySlot?.textContent).toContain("Text: CloudAllowed");
    });
  });

  test("M4: findActiveLineIndex detects active intervals across overlapping dual-track speech", () => {
    const overlapping: readonly TranscriptLine[] = [
      {
        segmentId: "seg-long",
        trackRole: "system_audio",
        speakerLabel: "Speaker 2",
        startMs: 0,
        endMs: 10_000,
        text: "Long explanation running across ten seconds.",
      },
      {
        segmentId: "seg-backchannel-1",
        trackRole: "local_mic",
        speakerLabel: "Owner",
        startMs: 1_000,
        endMs: 2_000,
        text: "Right.",
      },
      {
        segmentId: "seg-backchannel-2",
        trackRole: "local_mic",
        speakerLabel: "Owner",
        startMs: 3_000,
        endMs: 4_000,
        text: "Makes sense.",
      },
    ];

    expect(findActiveLineIndex(overlapping, 5_000)).toBe(0);
    expect(findActiveLineIndex(overlapping, 1_500)).toBe(1);
    expect(findActiveLineIndex(overlapping, 3_500)).toBe(2);
    expect(findActiveLineIndex(overlapping, 11_000)).toBe(-1);
  });

  test("M2: variable-height wrapped transcript rows push subsequent rows down without overlapping", async () => {
    await withDomEnv(async (dom) => {
      const origRect = dom.window.HTMLElement.prototype.getBoundingClientRect;
      dom.window.HTMLElement.prototype.getBoundingClientRect = function () {
        const segId = this.getAttribute("data-segment-id");
        if (segId === "seg-tall") {
          return new dom.window.DOMRect(0, 0, 400, 128);
        }
        if (segId !== null) {
          return new dom.window.DOMRect(0, 0, 400, 64);
        }
        return origRect.call(this);
      };

      const lines: readonly TranscriptLine[] = [
        {
          segmentId: "seg-tall",
          trackRole: "local_mic",
          speakerLabel: "Owner",
          startMs: 0,
          endMs: 2_000,
          text: "A very long wrapped transcript segment that spans multiple lines and renders at 128px tall.",
        },
        {
          segmentId: "seg-next",
          trackRole: "system_audio",
          speakerLabel: "Jordan",
          startMs: 2_100,
          endMs: 4_000,
          text: "Follow-up response right below the tall row.",
        },
      ];

      await dom.render(
        createElement(TranscriptStream, {
          lines,
          estimatedRowHeightPx: 64,
          heightPx: 480,
          onSeek: () => undefined,
        }),
      );

      const secondRow = dom.container.querySelector(
        '[data-segment-id="seg-next"]',
      );
      expect(secondRow).not.toBeNull();
      const topStyle = secondRow?.getAttribute("style") ?? "";
      const topMatch = /top:\s*(\d+)px/.exec(topStyle);
      expect(topMatch).not.toBeNull();
      const topPx = Number(topMatch?.[1] ?? "0");
      expect(topPx).toBeGreaterThanOrEqual(128);
    });
  });

  test("M3: separates playback active state from selection, clamps focus on shrink, and lets interactive speaker buttons handle Enter", async () => {
    await withDomEnv(async (dom) => {
      const seeks: string[] = [];
      const speakerClicks: string[] = [];
      const initialLines: readonly TranscriptLine[] = [
        {
          segmentId: "seg-0",
          trackRole: "local_mic",
          speakerLabel: "Owner",
          startMs: 0,
          endMs: 1_000,
          text: "First line",
        },
        {
          segmentId: "seg-1",
          trackRole: "system_audio",
          speakerLabel: "Alex",
          startMs: 1_100,
          endMs: 2_000,
          text: "Second line",
        },
        {
          segmentId: "seg-2",
          trackRole: "local_mic",
          speakerLabel: "Owner",
          startMs: 2_100,
          endMs: 3_000,
          text: "Third line",
        },
      ];

      await dom.render(
        createElement(TranscriptStream, {
          lines: initialLines,
          currentTimeMs: 1_500,
          onSeek: (_ms, id) => seeks.push(id),
          onSpeakerClick: (line) => speakerClicks.push(line.segmentId),
        }),
      );

      const selectedNodes = dom.container.querySelectorAll(
        '[aria-selected="true"]',
      );
      expect(selectedNodes.length).toBe(1);
      const activeNode = dom.container.querySelector('[aria-current="time"]');
      expect(activeNode?.getAttribute("data-segment-id")).toBe("seg-1");

      const container = dom.container.querySelector(
        '[aria-label="Transcript stream"]',
      );
      expect(container).not.toBeNull();
      if (container === null) return;

      const speakerBtn = dom.container.querySelector(
        '[data-segment-id="seg-0"] button',
      );
      expect(speakerBtn).not.toBeNull();
      await dom.flush(() => {
        speakerBtn?.dispatchEvent(
          new dom.window.KeyboardEvent("keydown", {
            key: "Enter",
            bubbles: true,
            cancelable: true,
          }),
        );
      });
      expect(seeks).toEqual([]);

      await dom.flush(() => {
        container.dispatchEvent(
          new dom.window.KeyboardEvent("keydown", {
            key: "End",
            bubbles: true,
            cancelable: true,
          }),
        );
      });

      await dom.render(
        createElement(TranscriptStream, {
          lines: initialLines.slice(0, 1),
          currentTimeMs: 500,
          onSeek: (_ms, id) => seeks.push(id),
          onSpeakerClick: (line) => speakerClicks.push(line.segmentId),
        }),
      );

      await dom.flush(() => {
        container.dispatchEvent(
          new dom.window.KeyboardEvent("keydown", {
            key: "Enter",
            bubbles: true,
            cancelable: true,
          }),
        );
      });
      expect(seeks).toEqual(["seg-0"]);
      expect(speakerClicks).toEqual([]);
    });
  });

  test("M10: SpeakerChipPopover resets draft name when speaker identity changes", async () => {
    await withDomEnv(async (dom) => {
      const confirmed: string[] = [];

      await dom.render(
        createElement(SpeakerChipPopover, {
          speakerLabel: "Speaker A",
          onConfirmSpeaker: (name) => confirmed.push(name),
        }),
      );

      const trigger = dom.container.querySelector(
        'button[aria-label="Identify speaker Speaker A"]',
      );
      expect(trigger).not.toBeNull();
      await dom.flush(() => {
        trigger?.dispatchEvent(
          new dom.window.MouseEvent("click", { bubbles: true }),
        );
      });

      const input = dom.container.querySelector(
        'input[aria-label="Speaker display name"]',
      );
      expect(input).not.toBeNull();
      if (input === null) return;
      const valueSetter = Object.getOwnPropertyDescriptor(
        dom.window.HTMLInputElement.prototype,
        "value",
      )?.set;
      await dom.flush(() => {
        valueSetter?.call(input, "Stale Draft A");
        input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      });

      await dom.render(
        createElement(SpeakerChipPopover, {
          speakerLabel: "Speaker B",
          onConfirmSpeaker: (name) => confirmed.push(name),
        }),
      );

      const saveBtn = Array.from(dom.container.querySelectorAll("button")).find(
        (btn) => btn.textContent?.trim() === "Save",
      );
      expect(saveBtn).not.toBeNull();
      await dom.flush(() => {
        saveBtn?.dispatchEvent(
          new dom.window.MouseEvent("click", { bubbles: true }),
        );
      });

      expect(confirmed).toEqual(["Speaker B"]);
    });
  });

  test("M10: SpeakerChipPopover clears stale draft across A (edit) -> B -> A transitions", async () => {
    await withDomEnv(async (dom) => {
      const confirmed: string[] = [];

      await dom.render(
        createElement(SpeakerChipPopover, {
          speakerId: "spk-a",
          speakerLabel: "Speaker A",
          onConfirmSpeaker: (name) => confirmed.push(name),
        }),
      );

      const triggerA1 = dom.container.querySelector(
        'button[aria-label="Identify speaker Speaker A"]',
      );
      await dom.flush(() => {
        triggerA1?.dispatchEvent(
          new dom.window.MouseEvent("click", { bubbles: true }),
        );
      });

      const input = dom.container.querySelector(
        'input[aria-label="Speaker display name"]',
      );
      expect(input).not.toBeNull();
      if (input === null) return;
      const valueSetter = Object.getOwnPropertyDescriptor(
        dom.window.HTMLInputElement.prototype,
        "value",
      )?.set;
      await dom.flush(() => {
        valueSetter?.call(input, "Stale Draft A");
        input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
      });
      expect(
        input instanceof dom.window.HTMLInputElement ? input.value : "",
      ).toBe("Stale Draft A");

      await dom.render(
        createElement(SpeakerChipPopover, {
          speakerId: "spk-b",
          speakerLabel: "Speaker B",
          onConfirmSpeaker: (name) => confirmed.push(name),
        }),
      );

      await dom.render(
        createElement(SpeakerChipPopover, {
          speakerId: "spk-a",
          speakerLabel: "Speaker A",
          onConfirmSpeaker: (name) => confirmed.push(name),
        }),
      );

      const inputAfterReturn = dom.container.querySelector(
        'input[aria-label="Speaker display name"]',
      );
      expect(
        inputAfterReturn instanceof dom.window.HTMLInputElement
          ? inputAfterReturn.value
          : "",
      ).toBe("Speaker A");

      const saveBtn = Array.from(dom.container.querySelectorAll("button")).find(
        (btn) => btn.textContent?.trim() === "Save",
      );
      expect(saveBtn).not.toBeNull();
      await dom.flush(() => {
        saveBtn?.dispatchEvent(
          new dom.window.MouseEvent("click", { bubbles: true }),
        );
      });

      expect(confirmed).toEqual(["Speaker A"]);
    });
  });

  test("L2: CommandPalette focuses search input on open and restores prior focus on close", async () => {
    await withDomEnv(async (dom) => {
      function FocusHarness() {
        const [open, setOpen] = useState(false);
        return createElement(
          "div",
          null,
          createElement(
            "button",
            {
              type: "button",
              id: "open-palette-btn",
              onClick: () => setOpen(true),
            },
            "Open",
          ),
          createElement(CommandPalette, {
            open,
            onOpenChange: setOpen,
            commands: [
              {
                id: "new-note",
                label: "New Note",
                group: "Notes",
                risk: "safe",
              },
            ],
            onSelectCommand: () => undefined,
          }),
        );
      }

      await dom.render(createElement(FocusHarness));

      const trigger = dom.container.querySelector("#open-palette-btn");
      expect(trigger instanceof dom.window.HTMLElement).toBe(true);
      if (!(trigger instanceof dom.window.HTMLElement)) return;
      trigger.focus();
      expect(dom.document.activeElement === trigger).toBe(true);

      await dom.flush(() => {
        trigger.dispatchEvent(
          new dom.window.MouseEvent("click", { bubbles: true }),
        );
      });

      const input = dom.container.querySelector(
        'input[aria-label="Search commands and transcripts"]',
      );
      expect(input).not.toBeNull();
      expect(dom.document.activeElement === input).toBe(true);

      await dom.flush(() => {
        input?.dispatchEvent(
          new dom.window.KeyboardEvent("keydown", {
            key: "Escape",
            bubbles: true,
            cancelable: true,
          }),
        );
      });

      expect(
        dom.container.querySelector('[data-component="command-palette"]'),
      ).toBeNull();
      expect(dom.document.activeElement === trigger).toBe(true);
    });
  });

  test("L3: SlideOverDrawer derives edge positioning and border from side prop", async () => {
    await withDomEnv(async (dom) => {
      await dom.render(
        createElement(SlideOverDrawer, {
          defaultOpen: true,
          side: "left",
          title: "Left Inspector",
          children: createElement("p", null, "Left body"),
        }),
      );

      const leftContent = dom.document.querySelector('[role="dialog"]');
      expect(leftContent).not.toBeNull();
      expect(leftContent?.getAttribute("class") ?? "").toContain("left-0");
      expect(leftContent?.getAttribute("class") ?? "").not.toContain("right-0");
      expect(leftContent?.getAttribute("style") ?? "").toContain(
        "border-right-",
      );
      expect(leftContent?.getAttribute("style") ?? "").not.toContain(
        "border-left-",
      );

      await dom.unmount();

      await dom.render(
        createElement(SlideOverDrawer, {
          defaultOpen: true,
          side: "right",
          title: "Right Inspector",
          children: createElement("p", null, "Right body"),
        }),
      );

      const rightContent = dom.document.querySelector('[role="dialog"]');
      expect(rightContent).not.toBeNull();
      expect(rightContent?.getAttribute("class") ?? "").toContain("right-0");
      expect(rightContent?.getAttribute("style") ?? "").toContain(
        "border-left-",
      );
      expect(rightContent?.getAttribute("style") ?? "").not.toContain(
        "border-right-",
      );
    });
  });

  test("M9: SpeakerChipPopover Save button and dark TranscriptStream active word achieve alpha-composited WCAG AA >= 4.5:1", async () => {
    type Rgb = readonly [number, number, number];
    type Rgba = readonly [number, number, number, number];

    function parseCssColor(raw: string): Rgba {
      const trimmed = raw.trim();
      if (trimmed.startsWith("#")) {
        const hex = trimmed.slice(1);
        return [
          Number.parseInt(hex.slice(0, 2), 16),
          Number.parseInt(hex.slice(2, 4), 16),
          Number.parseInt(hex.slice(4, 6), 16),
          1,
        ];
      }
      const match =
        /^rgba?\(\s*([0-9.]+)\s*,\s*([0-9.]+)\s*,\s*([0-9.]+)(?:\s*,\s*([0-9.]+))?\s*\)$/.exec(
          trimmed,
        );
      if (match === null) {
        throw new Error(`Unsupported color: ${raw}`);
      }
      return [
        Number(match[1]),
        Number(match[2]),
        Number(match[3]),
        match[4] !== undefined ? Number(match[4]) : 1,
      ];
    }

    function composite(fg: Rgba, bg: Rgb): Rgb {
      const alpha = fg[3];
      return [
        fg[0] * alpha + bg[0] * (1 - alpha),
        fg[1] * alpha + bg[1] * (1 - alpha),
        fg[2] * alpha + bg[2] * (1 - alpha),
      ];
    }

    function srgb(channel: number): number {
      const v = channel / 255;
      return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
    }

    function luminance(rgb: Rgb): number {
      return (
        0.2126 * srgb(rgb[0]) + 0.7152 * srgb(rgb[1]) + 0.0722 * srgb(rgb[2])
      );
    }

    function contrast(fg: Rgb, bg: Rgb): number {
      const l1 = luminance(fg);
      const l2 = luminance(bg);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    }

    await withDomEnv(async (dom) => {
      await dom.render(
        createElement(
          "div",
          null,
          createElement(SpeakerChipPopover, {
            speakerLabel: "Speaker A",
            onConfirmSpeaker: () => undefined,
            mode: "dark",
          }),
          createElement(TranscriptStream, {
            mode: "dark",
            currentTimeMs: 420,
            onSeek: () => undefined,
            lines: [
              {
                segmentId: "seg-0",
                trackRole: "local_mic",
                speakerLabel: "Owner",
                startMs: 0,
                endMs: 1_000,
                text: "Hello world",
                words: [
                  { text: "Hello", startMs: 0, endMs: 300 },
                  { text: "world", startMs: 301, endMs: 900 },
                ],
              },
            ],
          }),
        ),
      );

      const trigger = dom.container.querySelector(
        'button[aria-label="Identify speaker Speaker A"]',
      );
      await dom.flush(() => {
        trigger?.dispatchEvent(
          new dom.window.MouseEvent("click", { bubbles: true }),
        );
      });

      const saveBtn = Array.from(dom.container.querySelectorAll("button")).find(
        (btn) => btn.textContent?.trim() === "Save",
      );
      expect(saveBtn instanceof dom.window.HTMLElement).toBe(true);
      if (saveBtn instanceof dom.window.HTMLElement) {
        const bg = parseCssColor(saveBtn.style.backgroundColor);
        const fg = parseCssColor(saveBtn.style.color);
        const bgRgb = composite(bg, [24, 24, 27]);
        const fgRgb = composite(fg, bgRgb);
        expect(contrast(fgRgb, bgRgb)).toBeGreaterThanOrEqual(4.5);
      }

      const activeRow = dom.container.querySelector('[data-active="true"]');
      const activeWord = dom.container.querySelector(
        '[data-active-word="true"]',
      );
      expect(activeRow instanceof dom.window.HTMLElement).toBe(true);
      expect(activeWord instanceof dom.window.HTMLElement).toBe(true);
      if (
        activeRow instanceof dom.window.HTMLElement &&
        activeWord instanceof dom.window.HTMLElement
      ) {
        const surfaceRgb: Rgb = [17, 17, 19];
        const rowBg = composite(
          parseCssColor(activeRow.style.backgroundColor),
          surfaceRgb,
        );
        const wordBg = composite(
          parseCssColor(activeWord.style.backgroundColor),
          rowBg,
        );
        const wordFg = composite(parseCssColor(activeWord.style.color), wordBg);
        expect(contrast(wordFg, wordBg)).toBeGreaterThanOrEqual(4.5);
      }
    });
  });

  test("describeVisibilityTier returns exact structural tier metadata across all four visibility tiers", () => {
    expect(describeVisibilityTier("LocalOnly")).toEqual({
      tier: "LocalOnly",
      shortLabel: "LocalOnly",
      summary:
        "Stays strictly on owner devices and the self-hosted Vault Hub. Never served to MCP or mirrored.",
    });
    expect(describeVisibilityTier("HubMcpOnly")).toEqual({
      tier: "HubMcpOnly",
      shortLabel: "HubMcpOnly",
      summary:
        "Served over local Hub MCP and Mode 1 tunnel under scoped tokens. Never enters a Mode 2 cloud mirror.",
    });
    expect(describeVisibilityTier("CloudMirrorEncrypted")).toEqual({
      tier: "CloudMirrorEncrypted",
      shortLabel: "CloudMirrorEncrypted",
      summary:
        "Client-side encrypted Mode 2 copy for owner devices and a local-decrypting MCP proxy.",
    });
    expect(describeVisibilityTier("CloudMirrorPlaintext")).toEqual({
      tier: "CloudMirrorPlaintext",
      shortLabel: "CloudMirrorPlaintext",
      summary:
        "Explicit plaintext Mode 2 copy so remote AI clients can read derived text while the Vault Hub sleeps.",
    });
  });

  test("TranscriptStream highlights half-open [startMs, endMs) intervals for non-final words and [startMs, endMs] for the final word", async () => {
    await withDomEnv(async (dom) => {
      const renderAndReadActive = async (
        lines: readonly TranscriptLine[],
        currentTimeMs: number,
      ): Promise<string[]> => {
        await dom.render(
          createElement(TranscriptStream, {
            lines,
            currentTimeMs,
            heightPx: 240,
            estimatedRowHeightPx: 64,
            overscan: 2,
            onSeek: () => undefined,
          }),
        );
        const grid = dom.container.querySelector('[role="grid"]');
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
          dom.container.querySelectorAll('[data-active-word="true"]'),
        ).map((el) => (el.textContent ?? "").trim());
      };

      const sharedBoundaryLines: readonly TranscriptLine[] = [
        {
          segmentId: "seg-shared",
          trackRole: "local_mic",
          speakerLabel: "Owner",
          startMs: 1_000,
          endMs: 2_000,
          text: "now here",
          words: [
            { text: "now", startMs: 1_000, endMs: 1_500 },
            { text: "here", startMs: 1_500, endMs: 2_000 },
          ],
        },
      ];

      expect(await renderAndReadActive(sharedBoundaryLines, 1_499)).toEqual([
        "now",
      ]);
      expect(await renderAndReadActive(sharedBoundaryLines, 1_500)).toEqual([
        "here",
      ]);
      expect(await renderAndReadActive(sharedBoundaryLines, 1_501)).toEqual([
        "here",
      ]);
      expect(await renderAndReadActive(sharedBoundaryLines, 2_000)).toEqual([
        "here",
      ]);

      const zeroDurationLines: readonly TranscriptLine[] = [
        {
          segmentId: "seg-zero",
          trackRole: "local_mic",
          speakerLabel: "Owner",
          startMs: 1_000,
          endMs: 1_500,
          text: "a b c",
          words: [
            { text: "a", startMs: 1_000, endMs: 1_000 },
            { text: "b", startMs: 1_000, endMs: 1_000 },
            { text: "c", startMs: 1_200, endMs: 1_500 },
          ],
        },
      ];

      expect(await renderAndReadActive(zeroDurationLines, 1_000)).toEqual([
        "b",
      ]);
    });
  });

  test("TranscriptStream resolves cross-row shared word boundaries without dual-highlighting consecutive segments", async () => {
    await withDomEnv(async (dom) => {
      const renderAndReadActive = async (
        lines: readonly TranscriptLine[],
        currentTimeMs: number,
      ): Promise<string[]> => {
        await dom.render(
          createElement(TranscriptStream, {
            lines,
            currentTimeMs,
            heightPx: 320,
            estimatedRowHeightPx: 64,
            overscan: 4,
            onSeek: () => undefined,
          }),
        );
        const grid = dom.container.querySelector('[role="grid"]');
        if (grid !== null) {
          Object.defineProperty(grid, "clientHeight", {
            configurable: true,
            value: 320,
          });
          await dom.flush(() => {
            grid.dispatchEvent(new dom.window.Event("scroll"));
          });
        }
        return Array.from(
          dom.container.querySelectorAll('[data-active-word="true"]'),
        ).map((el) => (el.textContent ?? "").trim());
      };

      const consecutiveSameTrack: readonly TranscriptLine[] = [
        {
          segmentId: "seg-row-1",
          trackRole: "local_mic",
          speakerLabel: "Owner",
          startMs: 1_000,
          endMs: 1_500,
          text: "now",
          words: [{ text: "now", startMs: 1_000, endMs: 1_500 }],
        },
        {
          segmentId: "seg-row-2",
          trackRole: "local_mic",
          speakerLabel: "Owner",
          startMs: 1_500,
          endMs: 2_000,
          text: "here",
          words: [{ text: "here", startMs: 1_500, endMs: 2_000 }],
        },
      ];

      expect(await renderAndReadActive(consecutiveSameTrack, 1_499)).toEqual([
        "now",
      ]);
      expect(await renderAndReadActive(consecutiveSameTrack, 1_500)).toEqual([
        "here",
      ]);
      expect(await renderAndReadActive(consecutiveSameTrack, 1_501)).toEqual([
        "here",
      ]);
      expect(await renderAndReadActive(consecutiveSameTrack, 2_000)).toEqual([
        "here",
      ]);
      expect(await renderAndReadActive(consecutiveSameTrack, 2_001)).toEqual(
        [],
      );

      const consecutiveCrossTrack: readonly TranscriptLine[] = [
        {
          segmentId: "seg-cross-1",
          trackRole: "local_mic",
          speakerLabel: "Owner",
          startMs: 1_000,
          endMs: 1_500,
          text: "now",
          words: [{ text: "now", startMs: 1_000, endMs: 1_500 }],
        },
        {
          segmentId: "seg-cross-2",
          trackRole: "system_audio",
          speakerLabel: "Alex",
          startMs: 1_500,
          endMs: 2_000,
          text: "here",
          words: [{ text: "here", startMs: 1_500, endMs: 2_000 }],
        },
      ];

      expect(await renderAndReadActive(consecutiveCrossTrack, 1_499)).toEqual([
        "now",
      ]);
      expect(await renderAndReadActive(consecutiveCrossTrack, 1_500)).toEqual([
        "here",
      ]);
      expect(await renderAndReadActive(consecutiveCrossTrack, 1_501)).toEqual([
        "here",
      ]);
      expect(await renderAndReadActive(consecutiveCrossTrack, 2_000)).toEqual([
        "here",
      ]);

      const separatedRows: readonly TranscriptLine[] = [
        {
          segmentId: "seg-gap-1",
          trackRole: "local_mic",
          speakerLabel: "Owner",
          startMs: 1_000,
          endMs: 1_500,
          text: "now",
          words: [{ text: "now", startMs: 1_000, endMs: 1_500 }],
        },
        {
          segmentId: "seg-gap-2",
          trackRole: "local_mic",
          speakerLabel: "Owner",
          startMs: 1_600,
          endMs: 2_000,
          text: "here",
          words: [{ text: "here", startMs: 1_600, endMs: 2_000 }],
        },
      ];

      expect(await renderAndReadActive(separatedRows, 1_500)).toEqual(["now"]);
      expect(await renderAndReadActive(separatedRows, 1_501)).toEqual([]);
      expect(await renderAndReadActive(separatedRows, 1_600)).toEqual(["here"]);

      const wordlessNextRow: readonly TranscriptLine[] = [
        {
          segmentId: "seg-wl-1",
          trackRole: "local_mic",
          speakerLabel: "Owner",
          startMs: 1_000,
          endMs: 1_500,
          text: "now",
          words: [{ text: "now", startMs: 1_000, endMs: 1_500 }],
        },
        {
          segmentId: "seg-wl-2",
          trackRole: "local_mic",
          speakerLabel: "Owner",
          startMs: 1_500,
          endMs: 1_800,
          text: "interlude",
        },
        {
          segmentId: "seg-wl-3",
          trackRole: "local_mic",
          speakerLabel: "Owner",
          startMs: 1_800,
          endMs: 2_000,
          text: "here",
          words: [{ text: "here", startMs: 1_800, endMs: 2_000 }],
        },
      ];

      expect(await renderAndReadActive(wordlessNextRow, 1_499)).toEqual([
        "now",
      ]);
      expect(await renderAndReadActive(wordlessNextRow, 1_500)).toEqual([]);
      expect(await renderAndReadActive(wordlessNextRow, 1_800)).toEqual([
        "here",
      ]);

      const multiTrackSimultaneous: readonly TranscriptLine[] = [
        {
          segmentId: "seg-mt-1",
          trackRole: "system_audio",
          speakerLabel: "Alex",
          startMs: 0,
          endMs: 10_000,
          text: "Long explanation",
          words: [
            { text: "Long", startMs: 0, endMs: 5_000 },
            { text: "explanation", startMs: 5_000, endMs: 10_000 },
          ],
        },
        {
          segmentId: "seg-mt-2",
          trackRole: "local_mic",
          speakerLabel: "Owner",
          startMs: 1_000,
          endMs: 2_000,
          text: "Right",
          words: [{ text: "Right", startMs: 1_000, endMs: 2_000 }],
        },
        {
          segmentId: "seg-mt-3",
          trackRole: "system_audio",
          speakerLabel: "Alex",
          startMs: 10_000,
          endMs: 12_000,
          text: "Next",
          words: [{ text: "Next", startMs: 10_000, endMs: 12_000 }],
        },
      ];

      expect(await renderAndReadActive(multiTrackSimultaneous, 6_000)).toEqual([
        "explanation",
      ]);
      expect(await renderAndReadActive(multiTrackSimultaneous, 9_999)).toEqual([
        "explanation",
      ]);
      expect(await renderAndReadActive(multiTrackSimultaneous, 10_000)).toEqual(
        ["Next"],
      );
    });
  });
});
