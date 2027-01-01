import { describe, expect, test } from "bun:test";
import {
  DEFAULT_MCP_VISIBILITY,
  canCloudWorkerReceive,
  canMirrorReceive,
  commitWithFencingToken,
  designateHub,
  emptyHubState,
} from "../src/index";

describe("core bootstrap invariants", () => {
  test("default MCP visibility is LocalOnly [control:default-local-only]", () => {
    expect(DEFAULT_MCP_VISIBILITY).toBe("LocalOnly");
  });

  test("LocalOnly data never reaches a cloud worker or the mirror [control:local-only-barrier]", () => {
    expect(canCloudWorkerReceive("LocalOnly")).toBe(false);
    expect(canMirrorReceive("LocalOnly")).toBe(false);
    expect(canCloudWorkerReceive("HubMcpOnly")).toBe(false);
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
