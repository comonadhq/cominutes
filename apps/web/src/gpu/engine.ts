import { resolvePalette, type ColorMode } from "@cominutes/ui/tokens";
import {
  draw,
  effect,
  frame,
  storage,
  uniforms,
  type Draw,
  type Effect,
  type Gpu,
  type ShaderSource,
  type Target,
} from "vgpu";
import type { Painter, Scene } from "../lifecycle";
import { meetingLevels, sampleCount } from "../signal";
import { sceneColors } from "../theme";
import { advance, isSettled, rest, type Motion } from "./motion";

export type Shaders = Record<Scene["kind"] | "particles", ShaderSource>;

export type Layout = {
  scale: number;
  clear: readonly [number, number, number, number];
};

const particleCount = 900;

function rgba(hex: string, alpha = 1) {
  const n = Number.parseInt(hex.slice(1), 16);
  return [(n >> 16) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255, alpha];
}

function colors(mode: ColorMode) {
  const { mic, system, glow, ceiling } = sceneColors[mode];
  return {
    mic: rgba(mic),
    system: rgba(system),
    glow: rgba(glow, ceiling),
    ink: rgba(resolvePalette(mode).textPrimary),
    light: mode === "light" ? 1 : 0,
  };
}
const palettes = { dark: colors("dark"), light: colors("light") };

function params(
  motion: Motion,
  mode: ColorMode,
  target: Target,
  { scale, clear }: Layout,
) {
  return {
    size: [target.size[0], target.size[1]],
    pointer: [motion.x, motion.y],
    time: motion.time,
    energy: motion.energy,
    focus: motion.focus,
    progress: motion.progress,
    scale,
    clear: [...clear],
    ...palettes[mode],
  };
}

function levels(gpu: Gpu) {
  const data = new Float32Array(sampleCount * 2);
  meetingLevels.mic.forEach((v, i) => (data[i * 2] = v));
  meetingLevels.system.forEach((v, i) => (data[i * 2 + 1] = v));
  const buffer = storage(gpu, data.byteLength, "read");
  buffer.write(data);
  return buffer;
}

export async function createPainter(
  gpu: Gpu,
  target: Target,
  kind: Scene["kind"],
  shaders: Shaders,
  layout: () => Layout,
): Promise<Painter> {
  let motion: Motion | undefined;
  const shared = uniforms(
    gpu,
    params(
      rest({
        scene: { kind: "live", isRecording: false },
        pointer: { kind: "away" },
        mode: "dark",
      }),
      "dark",
      target,
      layout(),
    ),
  );
  const layers = ((): (Effect | Draw)[] => {
    switch (kind) {
      case "ambient":
        return [
          effect(gpu, shaders.ambient, { set: { params: shared } }),
          draw(gpu, {
            shader: shaders.particles,
            vertices: 6,
            instances: particleCount,
            blend: "premultiplied",
            set: { params: shared },
          }),
        ];
      case "tracks":
        return [
          effect(gpu, shaders.tracks, {
            set: { params: shared, levels: levels(gpu) },
          }),
        ];
      case "live":
        return [effect(gpu, shaders.live, { set: { params: shared } })];
      default: {
        const unhandled: never = kind;
        return unhandled;
      }
    }
  })();
  const dispose = () => {
    for (const layer of layers) layer.dispose();
  };
  try {
    await Promise.all(layers.map((layer) => layer.compile(target)));
  } catch (error) {
    dispose();
    throw error;
  }
  return {
    paint(input, dt) {
      const next = motion ? advance(motion, input, dt) : rest(input);
      motion = next;
      frame(gpu, (current) => {
        shared.set(params(next, input.mode, target, layout()));
        current.pass({ target, clear: [0, 0, 0, 0] }, (pass) => {
          for (const layer of layers) pass.draw(layer);
        });
      });
      return isSettled(next, input) ? "settled" : "moving";
    },
    dispose,
  };
}
