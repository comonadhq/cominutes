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

async function drawingCanvas(tool: string) {
  await mount(<Recorder />);
  await click("Draw on Screen");
  await click(tool);
  const canvas = document.querySelector("canvas");
  if (!canvas) throw new Error("Missing drawing canvas");
  canvas.getBoundingClientRect = () => new window.DOMRect(0, 0, 960, 540);
  return canvas;
}

async function sendPointer(
  canvas: HTMLCanvasElement,
  pointerType: "mouse" | "touch",
  type: "pointerdown" | "pointermove" | "pointerup",
  clientX: number,
  clientY: number,
) {
  await act(() => {
    canvas.dispatchEvent(
      new window.PointerEvent(type, {
        bubbles: true,
        isPrimary: true,
        pointerId: 1,
        pointerType,
        clientX,
        clientY,
      }),
    );
  });
}

async function gesture(
  canvas: HTMLCanvasElement,
  pointerType: "mouse" | "touch",
  ...points: [number, number][]
) {
  for (const [i, [clientX, clientY]] of points.entries()) {
    const type =
      i === 0
        ? "pointerdown"
        : i === points.length - 1
          ? "pointerup"
          : "pointermove";
    await sendPointer(canvas, pointerType, type, clientX, clientY);
  }
}

function expectAnnotations(count: number) {
  expect(page()).toContain("Annotations: " + count);
  for (const action of ["Save to Transcript", "Undo", "Clear"]) {
    expect(button(action).disabled).toBe(count === 0);
  }
}

test("a container scroll cancels a drag even when the slide returns to its starting position", async () => {
  const canvas = await drawingCanvas("Pen");
  await sendPointer(canvas, "mouse", "pointerdown", 100, 100);
  await sendPointer(canvas, "mouse", "pointermove", 200, 150);
  await act(() => {
    document.body.dispatchEvent(new window.Event("scroll"));
  });
  await sendPointer(canvas, "mouse", "pointerup", 300, 200);
  expectAnnotations(0);
});

test("a shifted slide invalidates a drag before a scroll event arrives", async () => {
  const canvas = await drawingCanvas("Rectangle");
  await sendPointer(canvas, "touch", "pointerdown", 100, 100);
  canvas.getBoundingClientRect = () => new window.DOMRect(-10, -300, 960, 540);
  await sendPointer(canvas, "touch", "pointerup", 200, 150);
  expectAnnotations(0);
});

test("a scaled slide still requires two pixels of viewport travel", async () => {
  const canvas = await drawingCanvas("Pen");
  canvas.getBoundingClientRect = () => new window.DOMRect(0, 0, 320, 180);
  await gesture(canvas, "touch", [100, 100], [101, 101]);
  expectAnnotations(0);
  await gesture(canvas, "touch", [100, 100], [102, 100]);
  expectAnnotations(1);
});

for (const tool of ["Pen", "Highlight", "Rectangle", "Arrow"]) {
  for (const pointer of ["mouse", "touch"] as const) {
    test(
      tool + " ignores a stationary " + pointer + " during scroll",
      async () => {
        const canvas = await drawingCanvas(tool);
        await sendPointer(canvas, pointer, "pointerdown", 480, 270);
        canvas.getBoundingClientRect = () =>
          new window.DOMRect(0, -300, 960, 540);
        if (pointer === "mouse") {
          await act(() => {
            canvas.dispatchEvent(
              new window.WheelEvent("wheel", { bubbles: true, deltaY: 300 }),
            );
            window.dispatchEvent(new window.Event("scroll"));
          });
        }
        await sendPointer(canvas, pointer, "pointerup", 480, 270);
        expectAnnotations(0);
        await sendPointer(canvas, pointer, "pointerdown", 100, 100);
        canvas.getBoundingClientRect = () =>
          new window.DOMRect(-20, 0, 960, 540);
        await sendPointer(canvas, pointer, "pointerup", 100, 100);
        expectAnnotations(0);
      },
    );

    test(
      tool + " ignores stationary " + pointer + " input and saves a drag",
      async () => {
        const canvas = await drawingCanvas(tool);
        await gesture(canvas, pointer, [100, 100], [100, 100]);
        expectAnnotations(0);
        await gesture(canvas, pointer, [100, 100], [101, 101]);
        expectAnnotations(0);
        await gesture(canvas, pointer, [100, 100], [200, 150], [300, 200]);
        expectAnnotations(1);
        await click("Save to Transcript");
        expect(
          document.querySelector("ol canvas")?.getAttribute("aria-label"),
        ).toBe("Annotations: " + tool);
      },
    );
  }
  test(tool + " saves a keyboard annotation", async () => {
    const canvas = await drawingCanvas(tool);
    await press(canvas, "Enter");
    expectAnnotations(1);
    await click("Save to Transcript");
    expect(
      document.querySelector("ol canvas")?.getAttribute("aria-label"),
    ).toBe("Annotations: " + tool);
  });

  test(
    tool + " validates the visible path when a drag returns to its start",
    async () => {
      const canvas = await drawingCanvas(tool);
      await gesture(canvas, "mouse", [100, 100], [200, 150], [100, 100]);
      expectAnnotations(tool === "Pen" || tool === "Highlight" ? 1 : 0);
    },
  );
}
