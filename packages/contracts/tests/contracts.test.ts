import { describe, expect, test } from "bun:test";
import {
  CAPABILITY_CONTRACT,
  DEFAULT_WIRE_RECORDING_POLICY,
  WIRE_DOORS,
  isCapabilityAllowedOnDoor,
  parseSearchQuery,
  parseWireDeleteRecordingResponse,
  parseWireDoor,
  parseWireExportVaultResponse,
  parseWireGetRecordingResponse,
  parseWireGetWaveformPeaksResponse,
  parseWireImportPlaudResponse,
  parseWireListRecordingsResponse,
  parseWireRecordingPolicy,
  parseWireRecordingSource,
  parseWireSearchTranscriptsResponse,
  parseWireTrackRole,
  parseWireUpdateRecordingMetadataResponse,
  parseWireUpdateRecordingPolicyResponse,
} from "../src/index";

describe("@cominutes/contracts CapabilityContract [control:contracts-capability-parsers]", () => {
  test("default wire recording policy is LocalOnly across audio, text and visibility", () => {
    expect(DEFAULT_WIRE_RECORDING_POLICY).toEqual({
      inference: { audio: "LocalOnly", text: "LocalOnly" },
      visibility: "LocalOnly",
    });
  });

  test("owner-only capabilities are restricted to desktop, mobile and cli and absent from http and mcp", () => {
    for (const op of [
      "updateRecordingPolicy",
      "exportVault",
      "importPlaudRecording",
      "deleteRecording",
    ] as const) {
      expect(isCapabilityAllowedOnDoor(op, "desktop")).toBe(true);
      expect(isCapabilityAllowedOnDoor(op, "mobile")).toBe(true);
      expect(isCapabilityAllowedOnDoor(op, "cli")).toBe(true);
      expect(isCapabilityAllowedOnDoor(op, "http")).toBe(false);
      expect(isCapabilityAllowedOnDoor(op, "mcp")).toBe(false);
    }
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

  test("parses wire enums and rejects unknown tokens", () => {
    expect(parseWireDoor("cli")).toBe("cli");
    expect(parseWireDoor("unknown")).toBeUndefined();
    expect(parseWireTrackRole("plaud_mixed")).toBe("plaud_mixed");
    expect(parseWireTrackRole("other")).toBeUndefined();
    expect(parseWireRecordingSource("plaud_note")).toBe("plaud_note");
    expect(parseWireRecordingSource("other")).toBeUndefined();
  });

  test("shared response parsers validate door boundaries and reject malformed payloads", () => {
    const sha = "a".repeat(64);
    expect(
      parseWireListRecordingsResponse({
        contractVersion: "v1",
        door: "cli",
        operation: "listRecordings",
        recordings: [],
      }).ok,
    ).toBe(true);
    expect(
      parseWireListRecordingsResponse({
        contractVersion: "v2",
        door: "cli",
        operation: "listRecordings",
        recordings: [],
      }).ok,
    ).toBe(false);

    expect(
      parseWireSearchTranscriptsResponse({
        contractVersion: "v1",
        door: "mcp",
        operation: "searchTranscripts",
        query: { text: "roadmap", limit: 10 },
        hits: [
          {
            recordingId: "rec-1",
            segmentId: "seg-1",
            trackRole: "local_mic",
            startMs: 0,
            endMs: 1000,
            snippet: "roadmap",
            score: -1.2,
          },
        ],
      }).ok,
    ).toBe(true);

    expect(
      parseWireGetRecordingResponse({
        contractVersion: "v1",
        door: "cli",
        operation: "getRecording",
        recording: {
          recordingId: "rec-1",
          title: "Design Sync",
          source: "desktop_macos",
          policy: DEFAULT_WIRE_RECORDING_POLICY,
          durationMs: 1200,
          createdAtMs: 100,
          updatedAtMs: 100,
          tracks: [
            {
              trackRole: "local_mic",
              blobId: sha,
              hasWaveformPeaks: true,
            },
          ],
        },
        segments: [
          {
            segmentId: "seg-1",
            trackRole: "local_mic",
            speakerLabel: null,
            startMs: 0,
            endMs: 500,
            text: "Hello",
            revision: 1,
          },
        ],
      }).ok,
    ).toBe(true);

    expect(
      parseWireUpdateRecordingPolicyResponse({
        contractVersion: "v1",
        door: "cli",
        operation: "updateRecordingPolicy",
        recordingId: "rec-1",
        policy: DEFAULT_WIRE_RECORDING_POLICY,
        updatedAtMs: 200,
      }).ok,
    ).toBe(true);
    expect(
      parseWireUpdateRecordingPolicyResponse({
        contractVersion: "v1",
        door: "mcp",
        operation: "updateRecordingPolicy",
        recordingId: "rec-1",
        policy: DEFAULT_WIRE_RECORDING_POLICY,
        updatedAtMs: 200,
      }).ok,
    ).toBe(false);

    expect(
      parseWireDeleteRecordingResponse({
        contractVersion: "v1",
        door: "cli",
        operation: "deleteRecording",
        recordingId: "rec-1",
        deleted: true,
      }).ok,
    ).toBe(true);
    expect(
      parseWireDeleteRecordingResponse({
        contractVersion: "v1",
        door: "mcp",
        operation: "deleteRecording",
        recordingId: "rec-1",
        deleted: true,
      }).ok,
    ).toBe(false);

    expect(
      parseWireExportVaultResponse({
        contractVersion: "v1",
        door: "cli",
        operation: "exportVault",
        hostedServicesEnabled: false,
        outDir: "/tmp/out",
        manifestPath: "/tmp/out/manifest.json",
        manifestSha256: sha,
        recordingCount: 1,
        blobCount: 1,
        transcriptSegmentCount: 2,
        deviceCount: 0,
      }).ok,
    ).toBe(true);
    expect(
      parseWireExportVaultResponse({
        contractVersion: "v1",
        door: "cli",
        operation: "exportVault",
        hostedServicesEnabled: true,
        outDir: "/tmp/out",
        manifestPath: "/tmp/out/manifest.json",
        manifestSha256: sha,
        recordingCount: 1,
        blobCount: 1,
        transcriptSegmentCount: 2,
        deviceCount: 0,
      }).ok,
    ).toBe(false);

    expect(
      parseWireImportPlaudResponse({
        contractVersion: "v1",
        door: "cli",
        operation: "importPlaudRecording",
        recordingId: "plaud_1",
        title: "Field Note",
        source: "plaud_note",
        blobId: sha,
        trackRole: "plaud_mixed",
        byteLength: 42,
        policy: DEFAULT_WIRE_RECORDING_POLICY,
      }).ok,
    ).toBe(true);
    expect(
      parseWireImportPlaudResponse({
        contractVersion: "v1",
        door: "http",
        operation: "importPlaudRecording",
        recordingId: "plaud_1",
        title: "Field Note",
        source: "plaud_note",
        blobId: sha,
        trackRole: "plaud_mixed",
        byteLength: 42,
        policy: DEFAULT_WIRE_RECORDING_POLICY,
      }).ok,
    ).toBe(false);

    expect(
      parseWireGetWaveformPeaksResponse({
        contractVersion: "v1",
        door: "cli",
        operation: "getWaveformPeaks",
        recordingId: "rec-1",
        tracks: [
          {
            trackRole: "local_mic",
            blobId: sha,
            waveformPeaks: { version: 1, bucketCount: 2, peaks: [10, 200] },
          },
          {
            trackRole: "plaud_mixed",
            blobId: sha,
            waveformPeaks: null,
          },
        ],
      }).ok,
    ).toBe(true);
    expect(
      parseWireGetWaveformPeaksResponse({
        contractVersion: "v1",
        door: "cli",
        operation: "getWaveformPeaks",
        recordingId: "rec-1",
        tracks: [
          {
            trackRole: "local_mic",
            blobId: sha,
            waveformPeaks: { version: 1, bucketCount: 2, peaks: [300] },
          },
        ],
      }).ok,
    ).toBe(false);

    expect(
      parseWireUpdateRecordingMetadataResponse({
        contractVersion: "v1",
        door: "cli",
        operation: "updateRecordingMetadata",
        recordingId: "rec-1",
        title: "Renamed Meeting",
        updatedAtMs: 500,
      }).ok,
    ).toBe(true);
    expect(
      parseWireUpdateRecordingMetadataResponse({
        contractVersion: "v1",
        door: "cli",
        operation: "updateRecordingMetadata",
        recordingId: "rec-1",
        title: "   ",
        updatedAtMs: 500,
      }).ok,
    ).toBe(false);
  });

  test("id-right law: f(id(x)) equals f(x) for parseWireRecordingPolicy, parseSearchQuery, and parseWireDoor", () => {
    const id = <T>(value: T): T => value;

    const policyInputs: readonly unknown[] = [
      DEFAULT_WIRE_RECORDING_POLICY,
      {
        inference: { audio: "CloudAllowed", text: "LocalOnly" },
        visibility: "HubMcpOnly",
      },
      { visibility: "InvalidTier" },
      null,
    ];
    for (const input of policyInputs) {
      expect(parseWireRecordingPolicy(id(input))).toEqual(
        parseWireRecordingPolicy(input),
      );
    }

    const queryInputs: readonly unknown[] = [
      { text: "  quarterly   roadmap ", limit: 25 },
      { text: "se\u0301paration" },
      { text: "   " },
      { text: "roadmap", limit: 0 },
    ];
    for (const input of queryInputs) {
      expect(parseSearchQuery(id(input))).toEqual(parseSearchQuery(input));
    }

    for (const input of [...WIRE_DOORS, "unknown", 42, null]) {
      expect(parseWireDoor(id(input))).toBe(parseWireDoor(input));
      expect(parseWireDoor(parseWireDoor(input))).toBe(parseWireDoor(input));
    }
  });
});
