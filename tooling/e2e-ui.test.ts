import { describe, expect, test } from "bun:test";
import { runDesktopUiE2e } from "./e2e-ui";

describe("Desktop UI AgentBridge E2E suite", () => {
  test("passes all five desktop UI journeys via AgentBridge [control:desktop-e2e-agent-bridge]", async () => {
    let completed = false;
    await runDesktopUiE2e();
    completed = true;
    expect(completed).toBe(true);
  });
});
