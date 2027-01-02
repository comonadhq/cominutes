import { describe, expect, test } from "bun:test";
import {
  CAPABILITY_CONTRACT,
  DEFAULT_WIRE_RECORDING_POLICY,
  WIRE_DOORS,
  isCapabilityAllowedOnDoor,
  parseSearchQuery,
  parseWireRecordingPolicy,
} from "../src/index";

describe("@cominutes/contracts CapabilityContract", () => {
  test("default wire recording policy is LocalOnly across audio, text and visibility", () => {
    expect(DEFAULT_WIRE_RECORDING_POLICY).toEqual({
      inference: { audio: "LocalOnly", text: "LocalOnly" },
      visibility: "LocalOnly",
    });
  });

  test("deleteRecording is restricted to owner doors and absent from http and mcp", () => {
    expect(isCapabilityAllowedOnDoor("deleteRecording", "desktop")).toBe(true);
    expect(isCapabilityAllowedOnDoor("deleteRecording", "mobile")).toBe(true);
    expect(isCapabilityAllowedOnDoor("deleteRecording", "cli")).toBe(true);
    expect(isCapabilityAllowedOnDoor("deleteRecording", "http")).toBe(false);
    expect(isCapabilityAllowedOnDoor("deleteRecording", "mcp")).toBe(false);
  });

  test("read capabilities are shared across all five doors", () => {
    for (const door of WIRE_DOORS) {
      expect(isCapabilityAllowedOnDoor("listRecordings", door)).toBe(true);
      expect(isCapabilityAllowedOnDoor("getRecording", door)).toBe(true);
      expect(isCapabilityAllowedOnDoor("searchTranscripts", door)).toBe(true);
    }
    expect(CAPABILITY_CONTRACT.version).toBe("v1");
  });

  test("parseWireRecordingPolicy validates boundary input without throwing", () => {
    expect(
      parseWireRecordingPolicy({
        inference: { audio: "LocalOnly", text: "CloudAllowed" },
        visibility: "HubMcpOnly",
      }),
    ).toEqual({
      ok: true,
      value: {
        inference: { audio: "LocalOnly", text: "CloudAllowed" },
        visibility: "HubMcpOnly",
      },
    });
    expect(parseWireRecordingPolicy({ visibility: "Unknown" }).ok).toBe(false);
  });

  test("parseSearchQuery normalizes whitespace, NFC Unicode and rejects punctuation-only text", () => {
    expect(
      parseSearchQuery({ text: "  quarterly   roadmap ", limit: 25 }),
    ).toEqual({
      ok: true,
      value: { text: "quarterly roadmap", limit: 25 },
    });
    expect(parseSearchQuery({ text: "se\u0301paration" })).toEqual({
      ok: true,
      value: { text: "séparation", limit: 20 },
    });
    expect(parseSearchQuery({ text: "   " }).ok).toBe(false);
    expect(parseSearchQuery({ text: '"" --- !!!' }).ok).toBe(false);
    expect(parseSearchQuery({ text: "roadmap", limit: 0 }).ok).toBe(false);
    expect(parseSearchQuery({ text: "roadmap", limit: 500 }).ok).toBe(false);
  });
});
