import { expect, test } from "bun:test";
import { act } from "react";
import { Recorder } from "../src/Recorder";
import { button, click, mount, page } from "./dom";

async function press(canvas: HTMLCanvasElement, key: string) {
  const event = new window.KeyboardEvent("keydown", {
    key,
    bubbles: true,
    cancelable: true,
  });
  await act(() => {
    canvas.dispatchEvent(event);
  });
  expect(event.defaultPrevented).toBe(true);
}

test("draw mode lets a keyboard user aim, draw, undo, clear and save a slide", async () => {
  await mount(<Recorder />);
  await click("Draw on Screen");
  const canvas = document.querySelector("canvas");
  if (canvas === null) throw new Error("Missing drawing canvas");
  expect(canvas.tabIndex).toBe(0);
  expect(canvas.getAttribute("role")).toBe("application");
  expect(canvas.getAttribute("aria-label")).toContain("Draw");
  expect(page()).toContain("Enter or Space");
  canvas.focus();
  await press(canvas, "ArrowRight");
  await press(canvas, "ArrowUp");
  expect(page()).toContain("55% across, 45% down");
  await press(canvas, "Enter");
  expect(button("Undo").disabled).toBe(false);
  await click("Undo");
  expect(button("Undo").disabled).toBe(true);
  await click("Add sample annotation");
  expect(button("Clear").disabled).toBe(false);
  await click("Clear");
  expect(button("Clear").disabled).toBe(true);
  await click("Rectangle");
  canvas.focus();
  await press(canvas, " ");
  await click("Save to Transcript");
  expect(document.querySelector("ol li")?.textContent).toContain(
    "Annotated slide",
  );
  const saved = document.querySelector("ol")?.querySelector("canvas");
  expect(saved?.getAttribute("aria-label")).toContain("Rectangle");
  expect(saved?.tabIndex).toBe(-1);
});

test("Save to Transcript requires a stroke even after undo or clear", async () => {
  await mount(<Recorder />);
  await click("Draw on Screen");
  const save = button("Save to Transcript");
  const hint = "Draw at least one stroke to save an annotated slide";
  expect(save.disabled).toBe(true);
  expect(page()).toContain(hint);
  await click("Save to Transcript");
  expect(page()).not.toContain("Annotated slide");
  for (const action of ["Undo", "Clear"]) {
    await click("Add sample annotation");
    expect(save.disabled).toBe(false);
    expect(page()).not.toContain(hint);
    await click(action);
    expect(save.disabled).toBe(true);
    expect(page()).toContain(hint);
  }
  await click("Capture Screenshot");
  expect(document.querySelector("ol li")?.textContent).toContain("Screenshot");
});
