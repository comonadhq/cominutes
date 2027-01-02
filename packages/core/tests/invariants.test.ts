import { describe, expect, test } from "bun:test";
import {
  DEFAULT_INFERENCE_POLICY,
  DEFAULT_MCP_VISIBILITY,
  canCloudWorkerReceive,
  canLocalHubMcpServe,
  canMirrorReceive,
  canMode1McpServe,
  commitWithFencingToken,
  designateHub,
  emptyHubState,
  evaluateCloudWorkerEligibility,
} from "../src/index";

describe("core bootstrap invariants", () => {
  test("default MCP visibility and inference policy are LocalOnly [control:default-local-only]", () => {
    expect(DEFAULT_MCP_VISIBILITY).toBe("LocalOnly");
    expect(DEFAULT_INFERENCE_POLICY).toEqual({
      audio: "LocalOnly",
      text: "LocalOnly",
    });
  });

  test("LocalOnly data never reaches a cloud worker or the mirror [control:local-only-barrier]", () => {
    expect(canCloudWorkerReceive(DEFAULT_INFERENCE_POLICY, "audio")).toBe(
      false,
    );
    expect(canCloudWorkerReceive(DEFAULT_INFERENCE_POLICY, "text")).toBe(false);
    expect(
      evaluateCloudWorkerEligibility(
        {
          inference: DEFAULT_INFERENCE_POLICY,
          visibility: "CloudMirrorPlaintext",
        },
        "audio",
      ),
    ).toBe(false);
    expect(canMirrorReceive("LocalOnly")).toBe(false);
    expect(canLocalHubMcpServe("HubMcpOnly")).toBe(true);
    expect(canMode1McpServe("HubMcpOnly")).toBe(true);
    expect(canMirrorReceive("HubMcpOnly")).toBe(false);
    expect(canMirrorReceive("CloudMirrorEncrypted")).toBe(true);
    expect(canMirrorReceive("CloudMirrorPlaintext")).toBe(true);
  });

  test("a stale fencing token never commits [control:fencing-stale-reject]", () => {
    const first = commitWithFencingToken({
      currentToken: 2,
      presentedToken: 1,
      payload: "late-write",
    });
    expect(first.ok).toBe(false);
    const fresh = commitWithFencingToken({
      currentToken: 2,
      presentedToken: 2,
      payload: "fresh-write",
    });
    expect(fresh).toEqual({ ok: true, value: "fresh-write" });
  });

  test("at most one designated hub exists [control:single-hub]", () => {
    const none = emptyHubState();
    const first = designateHub(none, "device-a");
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const second = designateHub(first.value, "device-b");
    expect(second.ok).toBe(false);
    expect(first.value.designatedHub).toBe("device-a");
  });
});
