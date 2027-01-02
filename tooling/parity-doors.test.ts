import { describe, expect, test } from "bun:test";
import { verifyDoorParity } from "./parity-doors";

describe("tooling/parity-doors [control:five-doors-parity]", () => {
  test("verifies 9/9 live-executed CLI capabilities, owner-only boundaries, and contract parsers", async () => {
    const report = await verifyDoorParity();
    expect(report.ok).toBe(true);
    expect(report.errors).toEqual([]);
    expect(report.capabilityCount).toBe(9);
    expect(report.cliCommandCount).toBe(9);
    expect(report.parserCount).toBe(9);
    expect(report.liveExecutedCount).toBe(9);
    expect(report.executedCapabilities).toEqual([
      "deleteRecording",
      "exportVault",
      "getRecording",
      "getWaveformPeaks",
      "importPlaudRecording",
      "listRecordings",
      "searchTranscripts",
      "updateRecordingMetadata",
      "updateRecordingPolicy",
    ]);
    expect(report.ownerOnlyCapabilities).toEqual([
      "deleteRecording",
      "exportVault",
      "importPlaudRecording",
      "updateRecordingPolicy",
    ]);
    expect(report.sharedCapabilities).toEqual([
      "getRecording",
      "getWaveformPeaks",
      "listRecordings",
      "searchTranscripts",
      "updateRecordingMetadata",
    ]);
  });
});
