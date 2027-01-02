import { describe, expect, test } from "bun:test";
import {
  DEFAULT_INFERENCE_POLICY,
  DEFAULT_MCP_VISIBILITY,
  DEFAULT_RECORDING_POLICY,
  MCP_VISIBILITIES,
  STAGE_INFERENCE_POLICIES,
  canCloudWorkerReceive,
  canLocalHubMcpServe,
  canMirrorReceive,
  canMirrorServePlaintext,
  canMode1McpServe,
  evaluateCloudWorkerEligibility,
  parseRecordingPolicy,
  recordingVisibility,
  type McpVisibility,
  type RecordingPolicy,
} from "../src/index";

describe("orthogonal InferencePolicy and McpVisibility [control:policy-separation]", () => {
  test("defaults are LocalOnly for audio, text and MCP visibility", () => {
    expect(DEFAULT_INFERENCE_POLICY).toEqual({
      audio: "LocalOnly",
      text: "LocalOnly",
    });
    expect(DEFAULT_MCP_VISIBILITY).toBe("LocalOnly");
    expect(DEFAULT_RECORDING_POLICY).toEqual({
      inference: { audio: "LocalOnly", text: "LocalOnly" },
      visibility: "LocalOnly",
    });
  });

  test("McpVisibility never unlocks cloud audio inference when inference.audio is LocalOnly", () => {
    for (const visibility of MCP_VISIBILITIES) {
      const policy: RecordingPolicy = {
        inference: { audio: "LocalOnly", text: "CloudAllowed" },
        visibility,
      };
      expect(evaluateCloudWorkerEligibility(policy, "audio")).toBe(false);
      expect(evaluateCloudWorkerEligibility(policy, "text")).toBe(true);
    }
  });

  test("cloud audio opt-in stays independent of LocalOnly MCP visibility", () => {
    const policy: RecordingPolicy = {
      inference: { audio: "CloudAllowed", text: "LocalOnly" },
      visibility: "LocalOnly",
    };
    expect(canCloudWorkerReceive(policy.inference, "audio")).toBe(true);
    expect(canCloudWorkerReceive(policy.inference, "text")).toBe(false);
    expect(canLocalHubMcpServe(policy.visibility)).toBe(false);
    expect(canMode1McpServe(policy.visibility)).toBe(false);
    expect(canMirrorReceive(policy.visibility)).toBe(false);
  });

  test("HubMcpOnly serves local hub and Mode 1 MCP only and never mirrors", () => {
    expect(canLocalHubMcpServe("HubMcpOnly")).toBe(true);
    expect(canMode1McpServe("HubMcpOnly")).toBe(true);
    expect(canMirrorReceive("HubMcpOnly")).toBe(false);
    expect(canMirrorServePlaintext("HubMcpOnly")).toBe(false);
  });

  test("CloudMirrorEncrypted mirrors ciphertext only while CloudMirrorPlaintext serves plaintext", () => {
    const matrix: ReadonlyArray<{
      readonly visibility: McpVisibility;
      readonly localHub: boolean;
      readonly mode1: boolean;
      readonly mirror: boolean;
      readonly plaintext: boolean;
    }> = [
      {
        visibility: "LocalOnly",
        localHub: false,
        mode1: false,
        mirror: false,
        plaintext: false,
      },
      {
        visibility: "HubMcpOnly",
        localHub: true,
        mode1: true,
        mirror: false,
        plaintext: false,
      },
      {
        visibility: "CloudMirrorEncrypted",
        localHub: true,
        mode1: true,
        mirror: true,
        plaintext: false,
      },
      {
        visibility: "CloudMirrorPlaintext",
        localHub: true,
        mode1: true,
        mirror: true,
        plaintext: true,
      },
    ];

    for (const row of matrix) {
      expect(canLocalHubMcpServe(row.visibility)).toBe(row.localHub);
      expect(canMode1McpServe(row.visibility)).toBe(row.mode1);
      expect(canMirrorReceive(row.visibility)).toBe(row.mirror);
      expect(canMirrorServePlaintext(row.visibility)).toBe(row.plaintext);
    }
  });

  test("parseRecordingPolicy validates every legal combination and rejects invalid values", () => {
    for (const audio of STAGE_INFERENCE_POLICIES) {
      for (const text of STAGE_INFERENCE_POLICIES) {
        for (const visibility of MCP_VISIBILITIES) {
          const parsed = parseRecordingPolicy({
            inference: { audio, text },
            visibility,
          });
          expect(parsed).toEqual({
            ok: true,
            value: { inference: { audio, text }, visibility },
          });
        }
      }
    }

    expect(
      parseRecordingPolicy({
        inference: { audio: "Private", text: "LocalOnly" },
        visibility: "LocalOnly",
      }).ok,
    ).toBe(false);
    expect(parseRecordingPolicy(null).ok).toBe(false);
  });

  test("recordingVisibility returns exact visibility tier across all four tiers", () => {
    for (const visibility of MCP_VISIBILITIES) {
      for (const audio of STAGE_INFERENCE_POLICIES) {
        for (const text of STAGE_INFERENCE_POLICIES) {
          const policy: RecordingPolicy = {
            inference: { audio, text },
            visibility,
          };
          expect(recordingVisibility(policy)).toBe(visibility);
        }
      }
    }
  });
});
