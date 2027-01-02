import { expect, test } from "bun:test";
import { mount, click, page, button } from "./dom";
import { App } from "../src/App";
import { Workspace } from "../src/Workspace";
import { act, useState } from "react";
import { Recorder } from "../src/Recorder";
import { Privacy } from "../src/Privacy";
import { Doors } from "../src/Doors";
import { ImportDemo, verify } from "../src/ImportDemo";
import { Hub } from "../src/Hub";
import { Assistant } from "../src/Assistant";
import { People } from "../src/People";

function Player() {
  const [cloud, toggle] = useState(false);
  return <Workspace index={[]} cloud={cloud} onToggle={() => toggle(!cloud)} />;
}
test("[control:web-citation] Minutes citations seek the player and local inference is opt-in for cloud", async () => {
  await mount(<Player />);
  await click("Play citation at 00:10");
  expect(
    document.querySelector("input[type=range]")?.getAttribute("value"),
  ).toBe("10");
  expect(document.querySelector("mark")?.textContent).toBe("I’ll");
  await click("Pause");
  await click("Text inference: LocalOnly");
  expect(button("Text inference: CloudAllowed").title).toContain("Text");
});

test("[control:web-hud] the HUD pins the slide, logs share changes and offers drawing controls", async () => {
  await mount(<Recorder />);
  await click("Capture Screenshot");
  expect(
    document.querySelector("ol li svg")?.getAttribute("aria-label"),
  ).toContain("2,480");
  await click("Hide from Screen Share");
  await click("Bookmark");
  await click("Decision");
  expect(page()).toContain("HUD hidden");
  expect(document.querySelector("ol li")?.textContent).toContain("Decision");
  await click("Draw on Screen");
  await click("Rectangle");
  expect(button("Rectangle").getAttribute("aria-pressed")).toBe("true");
  expect(button("Undo").disabled).toBe(true);
});

function Simulator() {
  const [cloud, toggle] = useState(false);
  return <Privacy models={[]} cloud={cloud} onToggle={() => toggle(!cloud)} />;
}
test("[control:web-policy] mirroring and text never grant audio egress", async () => {
  await mount(<Simulator />);
  await click("MCP Visibility");
  expect(page()).toContain("HubMcpOnly");
  await click("MCP Visibility");
  expect(page()).toContain("ciphertext");
  await click("MCP Visibility");
  expect(page()).toContain("mirrored as plaintext");
  await click("MCP Visibility");
  expect(page()).toContain("0 B mirrored");
  await click("Text Inference");
  expect(page()).toContain("8 KB text");
  expect(page()).toContain("0 B audio uploaded");
  await click("Audio Inference");
  expect(page()).toContain("12 MB audio uploaded");
  await click("Audio Inference");
  expect(page()).toContain("0 B audio uploaded");
  expect(page()).toContain("8 KB text");
});

test("[control:web-doors] owner operations stay off scoped Doors", async () => {
  await mount(<Doors />);
  for (const owner of ["Desktop", "Mobile", "CLI"]) {
    await click(owner);
    expect(page()).toContain("Owner controls available");
  }
  expect(page()).toContain("cominutes search");
  for (const scoped of ["HTTP /v1", "OAuth 2.1 MCP"]) {
    await click(scoped);
    expect(page()).toContain("Owner controls blocked");
  }
  expect(document.querySelector("pre")?.textContent).toContain(
    '"method": "tools/call"',
  );
});

test("[control:web-import] only a verified BLE pull permits confirmed delete", async () => {
  await mount(<ImportDemo />);
  expect(button("Delete from device").disabled).toBe(true);
  await click("Pull recording");
  expect(page()).toContain("Receipt matched");
  await click("Delete from device");
  await click("Confirm delete");
  expect(page()).toContain("Vault copy kept");
  await click("Export ZIP");
  await click("Import archive");
  expect(page()).toContain("SHA-256 verified");
  expect(button("Delete from device").disabled).toBe(true);
  expect(await verify("damaged")).toBe(false);
});

test("[control:web-hub] handover advances the hub epoch without reauthorising a revoked device", async () => {
  await mount(<Hub />);
  await click("Revoke Stolen Device");
  await click("Handover Hub");
  expect(page()).toContain("Linux workstationHub · Epoch 2");
  expect(page()).toContain("iPhoneAuth rejected");
  await click("Handover Hub");
  expect(page()).toContain("MacBookHub · Epoch 3");
});

test("[control:web-approval] each external write needs a new warning and decision", async () => {
  await mount(<Assistant />);
  await click("Draft in Gmail");
  expect(page()).toContain("LocalOnly taint warning");
  await click("Reject");
  expect(page()).toContain("Gmail · rejected");
  await click("Create Linear issue");
  expect(page()).toContain("LocalOnly taint warning");
  await click("Approve");
  expect(page()).toContain("Linear · dispatched");
  expect(page()).toContain("Gmail · rejected");
});

test.each([
  ["Keep names", "Maya"],
  ["Anonymise", "Speaker 2"],
])("[control:web-forget] forget embeddings with %s", async (mode, name) => {
  await mount(<People />);
  expect(page()).toContain("Suggest only");
  await click("Confirm (2nd sample)");
  expect(page()).toContain("Auto-label enabled");
  await click(mode);
  await click("Delete Voiceprints");
  expect(page()).toContain(name + "0 embeddings");
  expect(page()).toContain("Mac · 0");
  expect(page()).toContain("iPhone · 0");
});
test("a GitHub request shows the proposed content before dispatch", async () => {
  await mount(<Assistant />);
  await click("Open GitHub issue");
  expect(page()).toContain("Dashboard rollout");
  expect(button("Draft in Gmail").disabled).toBe(true);
  await click("Reject");
  expect(page()).toContain("GitHub · rejected");
});

test("[control:web-badge] the visible workspace badge identifies text inference when audio and mirroring use the cloud", async () => {
  await mount(<App index={[]} models={[]} />);
  await click("Audio Inference");
  for (let i = 0; i < 3; i++) await click("MCP Visibility");
  expect(page()).toContain("12 MB audio uploaded");
  expect(page()).toContain("8 KB mirrored as plaintext");
  const badge = document.querySelector("#workspace .badge");
  expect(badge?.textContent).toBe("Text inference: LocalOnly");
  await click("Text Inference");
  expect(badge?.textContent).toBe("Text inference: CloudAllowed");
  await click("Text inference: CloudAllowed");
  expect(button("Text Inference").getAttribute("aria-pressed")).toBe("false");
});

test.each(["Navigation", "Product"])(
  "Escape returns focus to the %s button that opened the menu",
  async (name) => {
    await mount(<App index={[]} models={[]} />);
    const trigger = button(name);
    trigger.focus();
    await click(name);
    const workspace = document.querySelector('nav a[href="#workspace"]');
    if (workspace instanceof HTMLElement === false)
      throw new Error("Missing workspace link");
    workspace.focus();
    expect(document.activeElement === workspace).toBe(true);
    await act(() => {
      workspace.dispatchEvent(
        new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      );
    });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement === trigger).toBe(true);
  },
);

test("desktop playback shortcuts clamp at the beginning and the scratchpad stays local", async () => {
  await mount(<Player />);
  await click("Back 5 seconds");
  expect(document.querySelector(".transport time")?.textContent).toBe("00:00");
  await click("Forward 5 seconds");
  expect(document.querySelector(".transport time")?.textContent).toBe("00:05");
  const scratch = document.querySelector(
    'textarea[aria-label="Owner scratchpad"]',
  );
  if (!scratch) throw new Error("Missing scratchpad");
  expect(scratch.closest("form")).toBeNull();
});
