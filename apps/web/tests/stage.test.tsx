import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Window } from "happy-dom";
import { act, useState } from "react";
import { App } from "../src/App";
import { renderPage } from "../src/prerender";
import { PainterSource, Stage } from "../src/Stage";
import type { Input, LoadPainter } from "../src/lifecycle";
import { button, click, mount } from "./dom";

const template = readFileSync(join(import.meta.dir, "../index.html"), "utf8");
const home = { index: [], models: [] };

test("[control:web-gpu-static] pre-rendered pages carry static vector scenes and no canvas", () => {
  const html = renderPage("/", template, home);
  const win = new Window();
  const page = new win.DOMParser().parseFromString(html, "text/html");
  expect(
    [...page.querySelectorAll("[data-scene]")].map((el) => [
      el.getAttribute("data-scene"),
      el.getAttribute("data-render"),
      el.querySelector("svg path") !== null,
    ]),
  ).toEqual([
    ["ambient", "static", true],
    ["tracks", "static", true],
    ["live", "static", true],
  ]);
  expect(html).not.toContain("<canvas");
  expect(renderPage("/", template, home)).toBe(html);
});

type Browser = { gpu: boolean; reduced: boolean };

function browser({ gpu, reduced }: Browser) {
  const frames = new Map<number, (now: number) => void>();
  const observers: ((entries: { isIntersecting: boolean }[]) => void)[] = [];
  const motion = new Set<() => void>();
  let id = 0;
  let now = 0;
  let visibility = "visible";
  let prefersReduced = reduced;
  const prepare = () => {
    if (gpu)
      Object.defineProperty(window.navigator, "gpu", {
        value: {},
        configurable: true,
      });
    const native = window.matchMedia.bind(window);
    Object.defineProperties(window, {
      matchMedia: {
        configurable: true,
        value: (query: string) =>
          query.includes("reduced-motion")
            ? {
                get matches() {
                  return prefersReduced;
                },
                addEventListener: (_: string, f: () => void) => motion.add(f),
                removeEventListener: (_: string, f: () => void) =>
                  motion.delete(f),
              }
            : native(query),
      },
      IntersectionObserver: {
        configurable: true,
        value: class {
          constructor(
            notify: (entries: { isIntersecting: boolean }[]) => void,
          ) {
            observers.push(notify);
          }
          observe() {}
          disconnect() {}
        },
      },
      requestAnimationFrame: {
        configurable: true,
        value: (run: (now: number) => void) => {
          frames.set(++id, run);
          return id;
        },
      },
      cancelAnimationFrame: {
        configurable: true,
        value: (key: number) => frames.delete(key),
      },
    });
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => visibility,
    });
  };
  const settle = () => act(async () => {});
  return {
    prepare,
    pending: () => frames.size,
    async tick(count = 1) {
      for (let i = 0; i < count; i++) {
        now += 50;
        const due = [...frames.values()];
        frames.clear();
        await act(async () => {
          for (const run of due) run(now);
        });
      }
    },
    async see(isIntersecting: boolean) {
      await act(async () => {
        for (const notify of observers) notify([{ isIntersecting }]);
      });
      await settle();
    },
    async show(state: "visible" | "hidden") {
      visibility = state;
      await act(async () => {
        document.dispatchEvent(new window.Event("visibilitychange"));
      });
    },
    async reduce(next: boolean) {
      prefersReduced = next;
      await act(async () => {
        for (const f of motion) f();
      });
    },
  };
}

function painter(outcome: "ok" | "reject" | "throw" = "ok") {
  const painted: Input[] = [];
  let loads = 0;
  let disposed = 0;
  let fail = () => {};
  const load: LoadPainter = async () => {
    loads++;
    return async (_canvas, _kind, onFail) => {
      if (outcome === "reject") throw new Error("no adapter");
      fail = onFail;
      return {
        paint(input) {
          if (outcome === "throw") throw new Error("device lost");
          painted.push(input);
          return input.scene.kind === "live" && !input.scene.isRecording
            ? "settled"
            : "moving";
        },
        dispose() {
          disposed++;
        },
      };
    };
  };
  return {
    load,
    painted,
    loads: () => loads,
    disposed: () => disposed,
    fail: () => act(async () => fail()),
  };
}

function Host({ load }: { load: LoadPainter }) {
  const [isRecording, setRecording] = useState(true);
  return (
    <PainterSource value={load}>
      <section id="host">
        <Stage scene={{ kind: "live", isRecording }}>
          <svg>
            <path d="M0 0" />
          </svg>
        </Stage>
        <button onClick={() => setRecording(!isRecording)}>Toggle</button>
      </section>
    </PainterSource>
  );
}

const render = () =>
  document.querySelector("[data-scene]")?.getAttribute("data-render");

test.each([
  ["without WebGPU", { gpu: false, reduced: false }, 0, "static"],
  ["with reduced motion", { gpu: true, reduced: true }, 0, "static"],
  ["with WebGPU", { gpu: true, reduced: false }, 1, "gpu"],
] as const)(
  "[control:web-gpu-gate] %s the scene picks its renderer",
  async (_name, env, loads, expected) => {
    const b = browser(env);
    const p = painter();
    await mount(<Host load={p.load} />, b.prepare);
    await b.see(true);
    await b.tick();
    expect([p.loads(), render()]).toEqual([loads, expected]);
    expect(document.querySelectorAll("canvas").length).toBe(loads);
  },
);

test("[control:web-gpu-pause] frames stop offscreen, in a hidden tab and once settled", async () => {
  const b = browser({ gpu: true, reduced: false });
  const p = painter();
  const unmount = await mount(<Host load={p.load} />, b.prepare);
  await b.see(false);
  expect(p.loads()).toBe(0);
  await b.see(true);
  await b.tick(2);
  expect(p.painted.length).toBe(2);
  await b.see(false);
  expect(b.pending()).toBe(0);
  await b.see(true);
  expect(b.pending()).toBe(1);
  await b.show("hidden");
  expect(b.pending()).toBe(0);
  await b.show("visible");
  expect(b.pending()).toBe(1);
  await click("Toggle");
  await b.tick();
  expect(p.painted.at(-1)?.scene).toEqual({ kind: "live", isRecording: false });
  expect(b.pending()).toBe(0);
  await click("Toggle");
  expect(b.pending()).toBe(1);
  await unmount();
  expect([b.pending(), p.disposed(), p.loads()]).toEqual([0, 1, 1]);
});

test("pointer movement and theme changes reach the next frame", async () => {
  const b = browser({ gpu: true, reduced: false });
  const p = painter();
  await mount(<Host load={p.load} />, b.prepare);
  await b.see(true);
  await b.tick();
  await click("Toggle");
  await b.tick();
  const host = document.getElementById("host");
  const stage = document.querySelector("[data-scene]");
  if (!host || !stage) throw new Error("Missing stage");
  stage.getBoundingClientRect = () => new window.DOMRect(100, 50, 200, 100);
  await act(async () => {
    host.dispatchEvent(
      new window.PointerEvent("pointermove", { clientX: 150, clientY: 125 }),
    );
  });
  await b.tick();
  expect(p.painted.at(-1)?.pointer).toEqual({ kind: "over", x: 0.25, y: 0.75 });
  await act(async () => {
    host.dispatchEvent(new window.PointerEvent("pointerleave"));
  });
  await b.tick();
  expect(p.painted.at(-1)?.pointer).toEqual({ kind: "away" });
  await act(async () => {
    document.documentElement.dataset.mode = "light";
  });
  await b.tick();
  expect(p.painted.at(-1)?.mode).toBe("light");
});

test.each(["reject", "throw"] as const)(
  "[control:web-gpu-fallback] a renderer that fails with %s leaves the static scene",
  async (outcome) => {
    const b = browser({ gpu: true, reduced: false });
    const p = painter(outcome);
    await mount(<Host load={p.load} />, b.prepare);
    await b.see(true);
    await b.tick();
    await b.see(false);
    await b.see(true);
    expect([p.loads(), render(), b.pending()]).toEqual([1, "static", 0]);
    expect(document.querySelector("canvas")).toBeNull();
  },
);

test("device loss and a later reduced-motion preference return to the static scene", async () => {
  const b = browser({ gpu: true, reduced: false });
  const p = painter();
  await mount(<Host load={p.load} />, b.prepare);
  await b.see(true);
  await b.tick();
  expect(render()).toBe("gpu");
  await b.reduce(true);
  expect([render(), p.disposed(), b.pending()]).toEqual(["static", 1, 0]);
  await b.reduce(false);
  await b.see(true);
  await b.tick();
  expect(render()).toBe("gpu");
  await p.fail();
  expect([render(), p.disposed(), b.pending()]).toEqual(["static", 2, 0]);
});

test("unmounting while the renderer loads disposes the late painter", async () => {
  const b = browser({ gpu: true, reduced: false });
  const p = painter();
  const gate = Promise.withResolvers<void>();
  const unmount = await mount(
    <Host
      load={async () => {
        await gate.promise;
        return p.load();
      }}
    />,
    b.prepare,
  );
  await b.see(true);
  await unmount();
  await act(async () => gate.resolve());
  expect([p.loads(), p.painted.length, b.pending()]).toEqual([1, 0, 0]);
});

test("the demos drive their scenes and visitors can stop the motion", async () => {
  const b = browser({ gpu: true, reduced: false });
  const p = painter();
  await mount(
    <PainterSource value={p.load}>
      <App index={[]} models={[]} />
    </PainterSource>,
    b.prepare,
  );
  await b.see(true);
  await b.tick();
  const latest = (kind: string) =>
    p.painted.findLast((input) => input.scene.kind === kind)?.scene;
  expect(latest("tracks")).toEqual({
    kind: "tracks",
    isPlaying: false,
    progress: 0.25,
  });
  expect(latest("live")).toEqual({ kind: "live", isRecording: true });
  await click("Play citation at 00:10");
  await b.tick();
  expect(latest("tracks")).toEqual({
    kind: "tracks",
    isPlaying: true,
    progress: 0.5,
  });
  expect(latest("ambient")).toEqual({ kind: "ambient", motion: "lively" });
  await click("Hold recording");
  await click("Stop background motion");
  await b.tick();
  expect(latest("live")).toEqual({ kind: "live", isRecording: false });
  expect(latest("ambient")).toEqual({ kind: "ambient", motion: "still" });
  expect(button("Resume recording").disabled).toBe(false);
});
