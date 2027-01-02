import { describe, expect, test } from "bun:test";
import { createElement, useState } from "react";
import {
  DEFAULT_WIRE_RECORDING_POLICY,
  type WireRecordingPolicy,
} from "@cominutes/contracts";
import {
  ActionButton,
  AgentBridgeProvider,
  CommandPalette,
  PrivacyPolicyPill,
  TranscriptStream,
  classifyGuardedAction,
  createAgentBridge,
  useAgentBridge,
  type AgentGuardRequest,
  type CommandPaletteEntry,
  type TranscriptLine,
} from "../src/index";
import { withDomEnv } from "./dom-env";

describe("AgentBridge snapshot, act, query and confirmation gate [control:agent-confirm-gate]", () => {
  test("blocks unconfirmed policy-lowering and destructive UI actions and leaves state unchanged", async () => {
    await withDomEnv(async (dom) => {
      const bridge = createAgentBridge();
      let latestPolicy: WireRecordingPolicy = DEFAULT_WIRE_RECORDING_POLICY;
      let deleteCount = 0;

      function PolicyHarness() {
        const [policy, setPolicy] = useState<WireRecordingPolicy>(
          DEFAULT_WIRE_RECORDING_POLICY,
        );
        return createElement(
          "div",
          null,
          createElement(PrivacyPolicyPill, {
            policy,
            defaultOpen: true,
            inlinePopover: true,
            onPolicyChange: (next) => {
              latestPolicy = next;
              setPolicy(next);
            },
          }),
          createElement(
            ActionButton,
            {
              risk: "destructive",
              onClick: () => {
                deleteCount += 1;
              },
            },
            "Delete recording",
          ),
        );
      }

      await dom.render(createElement(PolicyHarness));

      const snap = bridge.snapshot();
      const audioSwitch = snap.find(
        (item) => item.label === "Cloud Audio Inference",
      );
      expect(audioSwitch).toBeDefined();
      expect(audioSwitch?.confirm).toBe(
        "Allow raw audio to leave local devices for cloud transcription",
      );

      const queryMatches = await bridge.query({ text: "McpVisibility" });
      expect(Array.isArray(queryMatches)).toBe(true);
      if (Array.isArray(queryMatches)) {
        expect(queryMatches.length).toBeGreaterThan(0);
      }

      const audioAttempt = await bridge.act({
        steps: [
          {
            ref: "Cloud Audio Inference",
            action: "setChecked",
            args: [true],
          },
        ],
      });
      expect(audioAttempt.ok).toBe(false);
      expect(latestPolicy).toEqual(DEFAULT_WIRE_RECORDING_POLICY);

      const visibilityAttempt = await bridge.act({
        steps: [
          {
            ref: "McpVisibility",
            action: "setValue",
            args: ["CloudMirrorPlaintext"],
          },
        ],
      });
      expect(visibilityAttempt.ok).toBe(false);
      expect(latestPolicy.visibility).toBe("LocalOnly");

      const deleteAttempt = await bridge.act({
        steps: [{ ref: "Delete recording", action: "press" }],
      });
      expect(deleteAttempt.ok).toBe(false);
      expect(deleteCount).toBe(0);

      const blocked = bridge.blockedEvents();
      expect(blocked.length).toBe(3);
      expect(blocked[0]?.kind).toBe("policy-lowering");
      expect(blocked[1]?.kind).toBe("policy-lowering");
      expect(blocked[2]?.kind).toBe("destructive-action");
    });
  });

  test("allows policy-lowering actions only after explicit confirmation and preserves orthogonality", async () => {
    await withDomEnv(async (dom) => {
      const seenRequests: AgentGuardRequest[] = [];
      const bridge = createAgentBridge({
        onConfirm: (request) => {
          seenRequests.push(request);
          return true;
        },
      });

      let latestPolicy: WireRecordingPolicy = DEFAULT_WIRE_RECORDING_POLICY;

      function OrthogonalHarness() {
        const [policy, setPolicy] = useState<WireRecordingPolicy>(
          DEFAULT_WIRE_RECORDING_POLICY,
        );
        return createElement(PrivacyPolicyPill, {
          policy,
          defaultOpen: true,
          inlinePopover: true,
          onPolicyChange: (next) => {
            latestPolicy = next;
            setPolicy(next);
          },
        });
      }

      await dom.render(createElement(OrthogonalHarness));

      const enableTextCloud = await bridge.act({
        steps: [
          {
            ref: "Cloud Text Inference",
            action: "setChecked",
            args: [true],
          },
        ],
      });
      expect(enableTextCloud.ok).toBe(true);
      expect(latestPolicy).toEqual({
        inference: { audio: "LocalOnly", text: "CloudAllowed" },
        visibility: "LocalOnly",
      });

      const raiseVisibility = await bridge.act({
        steps: [
          {
            ref: "McpVisibility",
            action: "setValue",
            args: ["HubMcpOnly"],
          },
        ],
      });
      expect(raiseVisibility.ok).toBe(true);
      expect(latestPolicy).toEqual({
        inference: { audio: "LocalOnly", text: "CloudAllowed" },
        visibility: "HubMcpOnly",
      });
      expect(seenRequests.length).toBe(2);
    });
  });

  test("classifies policy-lowering values and fails closed when risk is omitted", () => {
    const lowering = classifyGuardedAction(
      {
        ref: "c1",
        component: "select",
        label: "Visibility",
        action: "setValue",
        args: ["CloudMirrorEncrypted"],
      },
      "safe",
    );
    expect(lowering?.kind).toBe("policy-lowering");

    const unclassified = classifyGuardedAction({
      ref: "c1",
      component: "select",
      label: "Visibility",
      action: "setValue",
      args: ["LocalOnly"],
    });
    expect(unclassified?.kind).toBe("unclassified-action");

    const safeLocal = classifyGuardedAction(
      {
        ref: "c1",
        component: "select",
        label: "Visibility",
        action: "setValue",
        args: ["LocalOnly"],
      },
      "safe",
    );
    expect(safeLocal).toBeUndefined();
  });

  test("drives CommandPalette search and safe command execution through AgentBridge", async () => {
    await withDomEnv(async (dom) => {
      const bridge = createAgentBridge();
      const executed: string[] = [];
      const commands: readonly CommandPaletteEntry[] = [
        {
          id: "start-recording",
          label: "Start Dual-Track Recording",
          group: "Capture",
          risk: "safe",
          shortcut: "mod+r",
        },
        {
          id: "export-minutes",
          label: "Export Minutes as Markdown",
          group: "Minutes",
          risk: "safe",
        },
      ];

      await dom.render(
        createElement(CommandPalette, {
          inline: true,
          commands,
          onSelectCommand: (commandId) => {
            executed.push(commandId);
          },
        }),
      );

      const snap = bridge.snapshot();
      const cmd = snap.find((entry) => entry.component === "command");
      expect(cmd).toBeDefined();

      const res = await bridge.act({
        steps: [
          {
            ref: cmd?.ref ?? "Command palette",
            action: "run",
            args: ["export-minutes"],
          },
        ],
      });
      expect(res.ok).toBe(true);
      expect(executed).toEqual(["export-minutes"]);
    });
  });

  test("H1: confirmation cannot be bypassed via allow or neutral-label destructive/policy-lowering commands", async () => {
    await withDomEnv(async (dom) => {
      const bridge = createAgentBridge({
        allow: () => true,
      });
      const executed: string[] = [];
      let latestPolicy: WireRecordingPolicy = DEFAULT_WIRE_RECORDING_POLICY;

      function GuardBypassHarness() {
        const [policy, setPolicy] = useState<WireRecordingPolicy>(
          DEFAULT_WIRE_RECORDING_POLICY,
        );
        return createElement(
          "div",
          null,
          createElement(PrivacyPolicyPill, {
            policy,
            defaultOpen: true,
            inlinePopover: true,
            onPolicyChange: (next) => {
              latestPolicy = next;
              setPolicy(next);
            },
          }),
          createElement(CommandPalette, {
            inline: true,
            commands: [
              {
                id: "clear-old-takes",
                label: "Clear old takes",
                group: "Vault",
                risk: "destructive",
              },
              {
                id: "share-remote-copy",
                label: "Share remote copy",
                group: "Vault",
                risk: "policy-lowering",
              },
            ],
            onSelectCommand: (commandId) => {
              executed.push(commandId);
            },
          }),
        );
      }

      await dom.render(createElement(GuardBypassHarness));

      const policyBypass = await bridge.act({
        steps: [
          {
            ref: "Cloud Audio Inference",
            action: "setChecked",
            args: [true],
          },
        ],
      });
      expect(policyBypass.ok).toBe(false);
      expect(latestPolicy).toEqual(DEFAULT_WIRE_RECORDING_POLICY);

      const mirrorBypass = await bridge.act({
        steps: [
          {
            ref: "McpVisibility",
            action: "setValue",
            args: ["CloudMirrorPlaintext"],
          },
        ],
      });
      expect(mirrorBypass.ok).toBe(false);
      expect(latestPolicy.visibility).toBe("LocalOnly");

      const cmdRef = bridge
        .snapshot()
        .find((entry) => entry.component === "command")?.ref;
      expect(cmdRef).toBeDefined();
      if (cmdRef === undefined) return;

      const destructiveBypass = await bridge.act({
        steps: [
          {
            ref: cmdRef,
            action: "run",
            args: ["clear-old-takes"],
          },
        ],
      });
      expect(destructiveBypass.ok).toBe(false);

      const policyCmdBypass = await bridge.act({
        steps: [
          {
            ref: cmdRef,
            action: "run",
            args: ["share-remote-copy"],
          },
        ],
      });
      expect(policyCmdBypass.ok).toBe(false);

      const highlightedBypass = await bridge.act({
        steps: [
          {
            ref: cmdRef,
            action: "run",
            args: [],
          },
        ],
      });
      expect(highlightedBypass.ok).toBe(false);
      expect(executed).toEqual([]);
    });

    await withDomEnv(async (dom) => {
      const confirmedKinds: string[] = [];
      const confirmedBridge = createAgentBridge({
        onConfirm: (request) => {
          confirmedKinds.push(request.kind);
          return true;
        },
      });
      const executed: string[] = [];

      await dom.render(
        createElement(CommandPalette, {
          inline: true,
          commands: [
            {
              id: "clear-old-takes",
              label: "Clear old takes",
              group: "Vault",
              risk: "destructive",
            },
            {
              id: "share-remote-copy",
              label: "Share remote copy",
              group: "Vault",
              risk: "policy-lowering",
            },
          ],
          onSelectCommand: (commandId) => {
            executed.push(commandId);
          },
        }),
      );

      const cmdRef = confirmedBridge
        .snapshot()
        .find((entry) => entry.component === "command")?.ref;
      expect(cmdRef).toBeDefined();
      if (cmdRef === undefined) return;

      const first = await confirmedBridge.act({
        steps: [{ ref: cmdRef, action: "run", args: ["clear-old-takes"] }],
      });
      const second = await confirmedBridge.act({
        steps: [{ ref: cmdRef, action: "run", args: ["share-remote-copy"] }],
      });
      expect(first.ok).toBe(true);
      expect(second.ok).toBe(true);
      expect(executed).toEqual(["clear-old-takes", "share-remote-copy"]);
      expect(confirmedKinds).toEqual(["destructive-action", "policy-lowering"]);
    });
  });

  test("M6: WebMCP triggers onConfirm exactly once for one protected action", async () => {
    await withDomEnv(async (dom) => {
      type RegisteredTool = {
        readonly name: string;
        readonly execute: (
          input: unknown,
          context?: { readonly signal?: AbortSignal },
        ) => Promise<unknown>;
      };
      const registered: RegisteredTool[] = [];
      Object.defineProperty(dom.document, "modelContext", {
        configurable: true,
        value: {
          registerTool: async (tool: RegisteredTool) => {
            registered.push(tool);
          },
          unregisterTool: () => undefined,
        },
      });

      let confirmCount = 0;
      const bridge = createAgentBridge({
        onConfirm: () => {
          confirmCount += 1;
          return true;
        },
      });

      const unregister = bridge.registerWebMcp();
      try {
        function WebMcpHarness() {
          const [policy, setPolicy] = useState<WireRecordingPolicy>(
            DEFAULT_WIRE_RECORDING_POLICY,
          );
          return createElement(PrivacyPolicyPill, {
            policy,
            defaultOpen: true,
            inlinePopover: true,
            onPolicyChange: setPolicy,
          });
        }

        await dom.render(createElement(WebMcpHarness));

        const actTool = registered.find((tool) => tool.name === "act");
        expect(actTool).toBeDefined();
        if (actTool === undefined) return;

        await actTool.execute({
          steps: [
            {
              ref: "Cloud Audio Inference",
              action: "setChecked",
              args: [true],
            },
          ],
        });

        expect(confirmCount).toBe(1);
      } finally {
        unregister();
      }
    });
  });

  test("M1: AgentBridge discovers TranscriptStream via snapshot, queries segments, and seeks via act", async () => {
    await withDomEnv(async (dom) => {
      const bridge = createAgentBridge();
      const seeks: Array<{
        readonly offsetMs: number;
        readonly segmentId: string;
      }> = [];
      const lines: readonly TranscriptLine[] = [
        {
          segmentId: "seg-0",
          trackRole: "local_mic",
          speakerLabel: "Owner",
          startMs: 0,
          endMs: 1_000,
          text: "Opening agenda check.",
        },
        {
          segmentId: "seg-1",
          trackRole: "system_audio",
          speakerLabel: "Jordan",
          startMs: 2_000,
          endMs: 4_000,
          text: "We confirmed Milestone One local vault specs.",
        },
      ];

      await dom.render(
        createElement(TranscriptStream, {
          lines,
          currentTimeMs: 500,
          onSeek: (offsetMs, segmentId) => seeks.push({ offsetMs, segmentId }),
        }),
      );

      const snap = bridge.snapshot();
      const stream = snap.find(
        (entry) => entry.component === "transcript-stream",
      );
      expect(stream).toBeDefined();
      expect(stream?.label).toBe("Transcript stream");

      const queried = await bridge.query({
        within: stream?.ref ?? "Transcript stream",
        text: "Milestone",
      });
      expect(Array.isArray(queried)).toBe(true);
      if (Array.isArray(queried)) {
        const items = queried[0]?.items ?? [];
        expect(items.some((item) => item.value === "seg-1")).toBe(true);
      }

      const seekRes = await bridge.act({
        steps: [
          {
            ref: stream?.ref ?? "Transcript stream",
            action: "setValue",
            args: ["seg-1"],
          },
        ],
      });
      expect(seekRes.ok).toBe(true);
      expect(seeks).toEqual([{ offsetMs: 2_000, segmentId: "seg-1" }]);
    });
  });

  test("M1: TranscriptStream invokes onSeek for initial-segment and repeated seeks via AgentBridge", async () => {
    await withDomEnv(async (dom) => {
      const bridge = createAgentBridge();
      const seeks: Array<{
        readonly offsetMs: number;
        readonly segmentId: string;
      }> = [];
      const lines: readonly TranscriptLine[] = [
        {
          segmentId: "seg-0",
          trackRole: "local_mic",
          speakerLabel: "Owner",
          startMs: 0,
          endMs: 1_000,
          text: "Opening agenda check.",
        },
        {
          segmentId: "seg-1",
          trackRole: "system_audio",
          speakerLabel: "Jordan",
          startMs: 2_000,
          endMs: 4_000,
          text: "Follow-up milestone details.",
        },
      ];

      await dom.render(
        createElement(TranscriptStream, {
          lines,
          currentTimeMs: 0,
          onSeek: (offsetMs, segmentId) => seeks.push({ offsetMs, segmentId }),
        }),
      );

      const stream = bridge
        .snapshot()
        .find((entry) => entry.component === "transcript-stream");
      expect(stream).toBeDefined();
      if (stream === undefined) return;

      const seekInitial = await bridge.act({
        steps: [{ ref: stream.ref, action: "setValue", args: ["seg-0"] }],
      });
      expect(seekInitial.ok).toBe(true);

      const seekSecond1 = await bridge.act({
        steps: [{ ref: stream.ref, action: "setValue", args: ["seg-1"] }],
      });
      const seekSecond2 = await bridge.act({
        steps: [{ ref: stream.ref, action: "setValue", args: ["seg-1"] }],
      });
      expect(seekSecond1.ok).toBe(true);
      expect(seekSecond2.ok).toBe(true);

      expect(seeks).toEqual([
        { offsetMs: 0, segmentId: "seg-0" },
        { offsetMs: 2_000, segmentId: "seg-1" },
        { offsetMs: 2_000, segmentId: "seg-1" },
      ]);
    });
  });

  test("H1: fails closed for unclassified ActionButton labelled 'Clear old takes' without confirmation", async () => {
    await withDomEnv(async (dom) => {
      const bridge = createAgentBridge({ allow: () => true });
      let cleared = 0;
      let copied = 0;

      await dom.render(
        createElement(
          "div",
          null,
          createElement(
            ActionButton,
            {
              onClick: () => {
                cleared += 1;
              },
            },
            "Clear old takes",
          ),
          createElement(
            ActionButton,
            {
              risk: "safe",
              onClick: () => {
                copied += 1;
              },
            },
            "Copy summary",
          ),
        ),
      );

      const attempt = await bridge.act({
        steps: [{ ref: "Clear old takes", action: "press" }],
      });
      expect(attempt.ok).toBe(false);
      expect(cleared).toBe(0);
      expect(bridge.blockedEvents().length).toBe(1);
      expect(bridge.blockedEvents()[0]?.kind).toBe("unclassified-action");

      const safeAttempt = await bridge.act({
        steps: [{ ref: "Copy summary", action: "press" }],
      });
      expect(safeAttempt.ok).toBe(true);
      expect(copied).toBe(1);
    });
  });

  test("AgentBridgeProvider provides bridge context and guards confirm-privacy risk", async () => {
    await withDomEnv(async (dom) => {
      const provided = createAgentBridge();
      let seenInTree: ReturnType<typeof useAgentBridge>;
      let confirmedClicks = 0;

      function Consumer() {
        seenInTree = useAgentBridge();
        return createElement(
          ActionButton,
          {
            risk: "confirm-privacy",
            confirmMessage: "Confirm privacy policy relaxation",
            onClick: () => {
              confirmedClicks += 1;
            },
          },
          "Allow Cloud Text",
        );
      }

      await dom.render(
        createElement(
          AgentBridgeProvider,
          { bridge: provided },
          createElement(Consumer),
        ),
      );

      expect(seenInTree).toBe(provided);
      const blockedRes = await provided.act({
        steps: [{ ref: "Allow Cloud Text", action: "press" }],
      });
      expect(blockedRes.ok).toBe(false);
      expect(confirmedClicks).toBe(0);
      expect(provided.blockedEvents()[0]?.kind).toBe("policy-lowering");
    });
  });
});
