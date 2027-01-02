import { expect, onTestFinished, test } from "bun:test";
import { join } from "node:path";
import { prepareShader } from "@vgpu/wgsl/prepare";
import { resolveShader } from "@vgpu/wgsl/runtime";
import {
  getMockGPUDeviceInstrumentation,
  init,
  target,
  type Gpu,
} from "vgpu/mock";
import { resolvePalette } from "@cominutes/ui/tokens";
import { createPainter, type Shaders } from "../src/gpu/engine";
import { advance, isSettled, rest, type Motion } from "../src/gpu/motion";
import type { Input, Scene } from "../src/lifecycle";
import { sceneColors } from "../src/theme";
import { envelope, meetingLevels, sampleCount } from "../src/signal";

async function shader(name: string) {
  const entry = join(import.meta.dir, "../src/gpu", name + ".wgsl");
  return prepareShader(await resolveShader({ entry, validate: "off" }), entry);
}
const shaders: Shaders = {
  ambient: await shader("ambient"),
  particles: await shader("particles"),
  tracks: await shader("tracks"),
  live: await shader("live"),
};

const input = (scene: Scene): Input => ({
  scene,
  pointer: { kind: "away" },
  mode: "dark",
});

function play(from: Motion, to: Input, frames: number) {
  let motion = from;
  for (let i = 0; i < frames; i++) motion = advance(motion, to, 1 / 60);
  return motion;
}

async function device() {
  const gpu = await init();
  onTestFinished(() => gpu.dispose());
  return gpu;
}
function calls(gpu: Gpu) {
  const found = getMockGPUDeviceInstrumentation(gpu.gpu);
  if (!found) throw new Error("Missing mock instrumentation");
  return found.calls;
}

const mean = (values: readonly number[]) =>
  values.reduce((sum, v) => sum + v, 0) / values.length;

test("each track is loud only while its speaker talks", () => {
  const quarter = sampleCount / 4;
  const turn = (levels: readonly number[], n: number) =>
    mean(levels.slice(n * quarter, (n + 1) * quarter));
  expect(turn(meetingLevels.mic, 0)).toBeGreaterThan(0.3);
  expect(turn(meetingLevels.system, 0)).toBeLessThan(0.1);
  expect(turn(meetingLevels.system, 1)).toBeGreaterThan(0.3);
  expect(turn(meetingLevels.mic, 1)).toBeLessThan(0.1);
  expect(envelope("mic", 64).every((v) => v > 0 && v <= 1)).toBe(true);
});

test("[control:web-gpu-motion] energy eases toward the demo state and then settles", () => {
  const held = input({ kind: "live", isRecording: false });
  const live = input({ kind: "live", isRecording: true });
  const start = rest(held);
  expect(isSettled(start, held)).toBe(true);
  expect(isSettled(start, live)).toBe(false);
  const soon = play(start, live, 6);
  expect(soon.energy).toBeGreaterThan(0.2);
  expect(soon.energy).toBeLessThan(0.8);
  const later = play(soon, live, 240);
  expect(later.energy).toBe(1);
  expect(isSettled(later, live)).toBe(false);
  const stopped = play(later, held, 240);
  expect(stopped.energy).toBe(0);
  expect(isSettled(stopped, held)).toBe(true);
});

test("the pointer pulls focus in smoothly and lets go", () => {
  const idle = input({ kind: "tracks", isPlaying: false, progress: 0.25 });
  const over: Input = { ...idle, pointer: { kind: "over", x: 0.8, y: 0.5 } };
  const focused = play(rest(idle), over, 240);
  expect([focused.x, focused.y, focused.focus]).toEqual([0.8, 0.5, 1]);
  expect(isSettled(focused, over)).toBe(true);
  const moved: Input = { ...idle, pointer: { kind: "over", x: 0.2, y: 0.5 } };
  const step = advance(focused, moved, 1 / 60);
  expect(step.x).toBeLessThan(0.8);
  expect(step.x).toBeGreaterThan(0.6);
  const released = play(focused, idle, 240);
  expect([released.focus, released.x]).toEqual([0, 0.8]);
});

test("the playhead eases between nearby words and cuts on a long jump", () => {
  const at = (progress: number) =>
    input({ kind: "tracks", isPlaying: true, progress });
  const start = rest(at(0.25));
  const step = advance(start, at(0.28), 1 / 60);
  expect(step.progress).toBeGreaterThan(0.25);
  expect(step.progress).toBeLessThan(0.28);
  expect(play(step, at(0.28), 120).progress).toBe(0.28);
  expect(advance(start, at(0.75), 1 / 60).progress).toBe(0.75);
});

type Rgb = readonly [number, number, number];
function rgb(hex: string): Rgb {
  const n = Number.parseInt(hex.slice(1), 16);
  return [n >> 16, (n >> 8) & 255, n & 255];
}
function luminance([r, g, b]: Rgb) {
  const linear = (v: number) =>
    v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4;
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b);
}
function contrast(a: Rgb, b: Rgb) {
  const [x, y] = [luminance(a), luminance(b)];
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

test.each(["dark", "light"] as const)(
  "[control:web-gpu-contrast] muted hero text keeps AA contrast over the %s backdrop",
  (mode) => {
    const { mic, system, glow, ceiling } = sceneColors[mode];
    const palette = resolvePalette(mode);
    const [r, g, b] = rgb(mode === "dark" ? "#09090B" : palette.surface);
    for (const [cr, cg, cb] of [mic, system, glow].map(rgb)) {
      const under: Rgb = [
        r + (cr - r) * ceiling,
        g + (cg - g) * ceiling,
        b + (cb - b) * ceiling,
      ];
      expect(contrast(under, rgb(palette.textMuted))).toBeGreaterThan(4.5);
      expect(contrast(under, rgb(palette.textSecondary))).toBeGreaterThan(4.5);
    }
  },
);

test("stopping background motion freezes the clock and ignores the pointer", () => {
  const calm = input({ kind: "ambient", motion: "calm" });
  const still: Input = {
    ...input({ kind: "ambient", motion: "still" }),
    pointer: { kind: "over", x: 0.1, y: 0.1 },
  };
  const running = play(rest(calm), calm, 60);
  expect(running.time).toBeCloseTo(1, 5);
  const frozen = play(running, still, 240);
  expect(frozen.time).toBe(running.time);
  expect(frozen.focus).toBe(0);
  expect(isSettled(frozen, still)).toBe(true);
});

test.each<Scene>([
  { kind: "ambient", motion: "calm" },
  { kind: "tracks", isPlaying: true, progress: 0.5 },
  { kind: "live", isRecording: true },
])(
  "[control:web-gpu-render] the $kind scene compiles its shaders and submits one frame per paint",
  async (scene) => {
    const gpu = await device();
    const errors: unknown[] = [];
    gpu.onError((error) => errors.push(error));
    const painter = await createPainter(
      gpu,
      target(gpu, { size: [320, 120] }),
      scene.kind,
      shaders,
      () => ({ scale: 2, clear: [80, 30, 40, 20] }),
    );
    const compiled =
      calls(gpu).createRenderPipelineAsync + calls(gpu).createRenderPipeline;
    expect(compiled).toBe(scene.kind === "ambient" ? 2 : 1);
    const before = calls(gpu).createCommandEncoder;
    expect(painter.paint(input(scene), 0)).toBe("moving");
    expect(painter.paint({ ...input(scene), mode: "light" }, 0.016)).toBe(
      "moving",
    );
    await gpu.settled();
    expect(calls(gpu).createCommandEncoder - before).toBe(2);
    expect(errors).toEqual([]);
    painter.dispose();
  },
);
