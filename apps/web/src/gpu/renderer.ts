import { init, surface, type Gpu } from "vgpu";
import type { Attach } from "../lifecycle";
import ambient from "./ambient.wgsl";
import { createPainter, type Layout } from "./engine";
import live from "./live.wgsl";
import particles from "./particles.wgsl";
import tracks from "./tracks.wgsl";

const failures = new Set<() => void>();
let shared: Promise<Gpu> | undefined;

async function connect() {
  const gpu = await init({ powerPreference: "low-power", label: "cominutes" });
  const fail = () => {
    for (const notify of failures) notify();
    gpu.dispose();
  };
  gpu.onError(() => queueMicrotask(fail));
  void gpu.lost.then(fail);
  return gpu;
}

function textBounds(root: Element) {
  const range = document.createRange();
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const rects = [...root.querySelectorAll("a, button")].map((el) =>
    el.getBoundingClientRect(),
  );
  while (walker.nextNode()) {
    range.selectNodeContents(walker.currentNode);
    rects.push(...range.getClientRects());
  }
  return rects.filter((r) => r.width > 0);
}

function measure(canvas: HTMLCanvasElement): Layout["clear"] {
  const root = canvas.closest("[data-pointer]")?.querySelector("[data-clear]");
  const rects = root ? textBounds(root) : [];
  if (rects.length === 0) return [0, 0, 0, 0];
  const origin = canvas.getBoundingClientRect();
  const left = Math.min(...rects.map((r) => r.left));
  const right = Math.max(...rects.map((r) => r.right));
  const top = Math.min(...rects.map((r) => r.top));
  const bottom = Math.max(...rects.map((r) => r.bottom));
  return [
    (left + right) / 2 - origin.left,
    (top + bottom) / 2 - origin.top,
    (right - left) / 2,
    (bottom - top) / 2,
  ];
}

function layoutOf(canvas: HTMLCanvasElement, scale: () => number) {
  let key = "";
  let clear: Layout["clear"] = [0, 0, 0, 0];
  return (): Layout => {
    const next = canvas.width + "x" + canvas.height;
    if (next !== key) {
      key = next;
      clear = measure(canvas);
    }
    return { scale: scale(), clear };
  };
}

export const attach: Attach = async (canvas, kind, fail) => {
  shared ??= connect();
  const gpu = await shared;
  const output = surface(gpu, canvas, {
    dpr: [1, kind === "ambient" ? 1.5 : 2],
    alphaMode: "premultiplied",
    clearColor: [0, 0, 0, 0],
    label: kind,
  });
  try {
    const painter = await createPainter(
      gpu,
      output,
      kind,
      { ambient, particles, tracks, live },
      layoutOf(canvas, () => output.dpr),
    );
    failures.add(fail);
    return {
      paint: painter.paint,
      dispose() {
        failures.delete(fail);
        painter.dispose();
        output.dispose();
      },
    };
  } catch (error) {
    output.dispose();
    throw error;
  }
};
