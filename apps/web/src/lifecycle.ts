import type { ColorMode } from "@cominutes/ui/tokens";

export type Scene =
  | { kind: "ambient"; motion: "calm" | "lively" | "still" }
  | { kind: "tracks"; isPlaying: boolean; progress: number }
  | { kind: "live"; isRecording: boolean };

export type Pointer = { kind: "away" } | { kind: "over"; x: number; y: number };

export type Input = { scene: Scene; pointer: Pointer; mode: ColorMode };

export interface Painter {
  paint(input: Input, dtSeconds: number): "moving" | "settled";
  dispose(): void;
}
export type Attach = (
  canvas: HTMLCanvasElement,
  kind: Scene["kind"],
  fail: () => void,
) => Promise<Painter>;
export type LoadPainter = () => Promise<Attach>;

export type Rendering = "static" | "gpu";

const reducedMotion = "(prefers-reduced-motion: reduce)";
const longestStep = 0.1;

function hasWebGpu(win: typeof window) {
  const gpu: unknown = Reflect.get(win.navigator, "gpu");
  return (
    typeof gpu === "object" &&
    gpu !== null &&
    typeof win.IntersectionObserver === "function"
  );
}

function frameIntervalMs(kind: Scene["kind"]) {
  switch (kind) {
    case "ambient":
      return 1000 / 30;
    case "tracks":
    case "live":
      return 1000 / 60;
    default: {
      const unhandled: never = kind;
      return unhandled;
    }
  }
}

type Phase =
  | { kind: "idle" }
  | { kind: "loading"; canvas: HTMLCanvasElement }
  | { kind: "ready"; canvas: HTMLCanvasElement; painter: Painter }
  | { kind: "closed" };

type Content = Pick<Input, "scene" | "mode">;

export type StageHandle = {
  update(content: Content): void;
  stop(): void;
};

function run(
  host: HTMLElement,
  load: LoadPainter,
  read: () => Content,
  report: (rendering: Rendering) => void,
): StageHandle {
  const surface =
    host.closest<HTMLElement>("[data-pointer]") ?? host.parentElement ?? host;
  const interval = frameIntervalMs(read().scene.kind);
  let phase: Phase = { kind: "idle" };
  let pointer: Pointer = { kind: "away" };
  let onscreen = false;
  let frame: number | undefined;
  let last: number | undefined;
  let shown = false;

  const visible = () => onscreen && document.visibilityState === "visible";

  function halt() {
    if (frame !== undefined) window.cancelAnimationFrame(frame);
    frame = undefined;
    last = undefined;
  }
  function schedule() {
    if (phase.kind === "ready" && frame === undefined && visible())
      frame = window.requestAnimationFrame(tick);
  }
  function close() {
    halt();
    observer.disconnect();
    sizes?.disconnect();
    document.removeEventListener("visibilitychange", sync);
    surface.removeEventListener("pointermove", move);
    surface.removeEventListener("pointerleave", leave);
    if (phase.kind === "ready") phase.painter.dispose();
    if (phase.kind === "ready" || phase.kind === "loading")
      phase.canvas.remove();
    phase = { kind: "closed" };
    report("static");
  }
  function tick(now: number) {
    frame = undefined;
    if (phase.kind !== "ready") return;
    if (last !== undefined && now - last < interval - 1) {
      schedule();
      return;
    }
    const dt =
      last === undefined ? 0 : Math.min(longestStep, (now - last) / 1000);
    last = now;
    try {
      const next = phase.painter.paint({ ...read(), pointer }, dt);
      if (phase.kind !== "ready") return;
      if (!shown) {
        shown = true;
        report("gpu");
      }
      if (next === "moving") schedule();
      else last = undefined;
    } catch {
      close();
    }
  }
  async function open() {
    const canvas = document.createElement("canvas");
    const loading: Phase = { kind: "loading", canvas };
    phase = loading;
    host.append(canvas);
    try {
      const attach = await load();
      if (phase !== loading) return;
      const painter = await attach(canvas, read().scene.kind, () => {
        if (phase.kind !== "closed") close();
      });
      if (phase !== loading) {
        painter.dispose();
        return;
      }
      phase = { kind: "ready", canvas, painter };
      schedule();
    } catch {
      if (phase === loading) close();
    }
  }
  function sync() {
    if (!visible()) halt();
    else if (phase.kind === "idle") void open();
    else schedule();
  }
  function move(e: PointerEvent) {
    const box = host.getBoundingClientRect();
    if (box.width === 0 || box.height === 0) return;
    pointer = {
      kind: "over",
      x: (e.clientX - box.left) / box.width,
      y: (e.clientY - box.top) / box.height,
    };
    schedule();
  }
  function leave() {
    pointer = { kind: "away" };
    schedule();
  }

  const observer = new window.IntersectionObserver((entries) => {
    const entry = entries.at(-1);
    if (!entry) return;
    onscreen = entry.isIntersecting;
    sync();
  });
  observer.observe(host);
  const sizes =
    typeof window.ResizeObserver === "function"
      ? new window.ResizeObserver(schedule)
      : undefined;
  sizes?.observe(host);
  document.addEventListener("visibilitychange", sync);
  surface.addEventListener("pointermove", move, { passive: true });
  surface.addEventListener("pointerleave", leave);

  return { update: schedule, stop: close };
}

export function mountStage(
  host: HTMLElement,
  load: LoadPainter,
  initial: Content,
  report: (rendering: Rendering) => void,
): StageHandle {
  let content = initial;
  if (!hasWebGpu(window)) return { update() {}, stop() {} };
  const preference = window.matchMedia(reducedMotion);
  let current: StageHandle | undefined;
  function choose() {
    current?.stop();
    current = preference.matches
      ? undefined
      : run(host, load, () => content, report);
  }
  choose();
  preference.addEventListener("change", choose);
  return {
    update(next) {
      content = next;
      current?.update(next);
    },
    stop() {
      preference.removeEventListener("change", choose);
      current?.stop();
    },
  };
}
