import type { Input, Scene } from "../lifecycle";
import { duration } from "../meeting";

export type Motion = {
  time: number;
  energy: number;
  x: number;
  y: number;
  focus: number;
  progress: number;
};

const jump = 1.5 / duration;

function goal(scene: Scene) {
  switch (scene.kind) {
    case "ambient":
      return {
        energy: scene.motion === "lively" ? 1 : 0.35,
        runs: scene.motion !== "still",
        follows: scene.motion !== "still",
        progress: 0,
      };
    case "tracks":
      return {
        energy: scene.isPlaying ? 1 : 0,
        runs: scene.isPlaying,
        follows: true,
        progress: scene.progress,
      };
    case "live":
      return {
        energy: scene.isRecording ? 1 : 0,
        runs: scene.isRecording,
        follows: true,
        progress: 0,
      };
    default: {
      const unhandled: never = scene;
      return unhandled;
    }
  }
}

function ease(from: number, to: number, rate: number, dt: number) {
  const next = from + (to - from) * (1 - Math.exp(-rate * dt));
  return Math.abs(to - next) < 0.002 ? to : next;
}

function aim({ scene, pointer }: Input) {
  const target = goal(scene);
  return {
    ...target,
    pointer: target.follows ? pointer : ({ kind: "away" } as const),
  };
}

export function rest(input: Input): Motion {
  const { energy, progress } = goal(input.scene);
  return {
    time: 0,
    energy,
    x: 0.5,
    y: 0.5,
    focus: 0,
    progress,
  };
}

export function advance(motion: Motion, input: Input, dt: number): Motion {
  const { energy, runs, progress, pointer } = aim(input);
  const over = pointer.kind === "over";
  const entering = motion.focus === 0;
  return {
    time: runs ? motion.time + dt : motion.time,
    energy: ease(motion.energy, energy, 5, dt),
    x: !over
      ? motion.x
      : entering
        ? pointer.x
        : ease(motion.x, pointer.x, 10, dt),
    y: !over
      ? motion.y
      : entering
        ? pointer.y
        : ease(motion.y, pointer.y, 10, dt),
    focus: ease(motion.focus, over ? 1 : 0, 6, dt),
    progress:
      Math.abs(progress - motion.progress) > jump
        ? progress
        : ease(motion.progress, progress, 14, dt),
  };
}

export function isSettled(motion: Motion, input: Input) {
  const { energy, runs, progress, pointer } = aim(input);
  if (runs || motion.energy !== energy || motion.progress !== progress)
    return false;
  return pointer.kind === "over"
    ? motion.focus === 1 && motion.x === pointer.x && motion.y === pointer.y
    : motion.focus === 0;
}
