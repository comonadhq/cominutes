import { duration, position } from "./meeting";

export const sampleCount = 256;
export type Track = "mic" | "system";

function grain(n: number) {
  const x = Math.sin(n * 12.9898 + 4.1414) * 43758.5453;
  return x - Math.floor(x);
}

function syllables(word: string) {
  return Math.max(1, word.toLowerCase().match(/[aeiouy]+/g)?.length ?? 1);
}

function speech(seconds: number, track: Track) {
  const { line, end, words, offsets, index } = position(seconds);
  const owner: Track = line.speaker === "You" ? "mic" : "system";
  if (owner !== track) return 0;
  const word = words[index] ?? "";
  const start = offsets[index] ?? line.start;
  const stop = offsets[index + 1] ?? end;
  const along = (seconds - start) / (stop - start);
  const voiced = /[.?]$/.test(word) ? 0.6 : 0.9;
  if (along > voiced) return 0.1;
  const phase = along / voiced;
  const beat =
    0.3 + 0.7 * Math.abs(Math.sin(phase * Math.PI * syllables(word)));
  const stress = 0.45 + 0.55 * grain(start * 7.1);
  const arc = 1 - 0.3 * ((seconds - line.start) / (end - line.start));
  const edge = Math.min(1, (seconds - line.start) * 6, (end - seconds) * 6);
  return Math.min(1, (0.2 + 1.15 * beat * stress * arc) * Math.max(0.3, edge));
}

export function envelope(track: Track, count = sampleCount) {
  return Array.from({ length: count }, (_, i) => {
    const seconds = ((i + 0.5) / count) * duration;
    const floor = 0.02 + 0.02 * grain(i + (track === "mic" ? 0 : 500));
    const level = speech(seconds, track) * (0.7 + 0.3 * grain(i * 3.7));
    return Math.max(floor, level);
  });
}

export const meetingLevels = {
  mic: envelope("mic"),
  system: envelope("system"),
};

export function liveLevels(track: Track, count = 96) {
  const shift = track === "mic" ? 0 : 2.6;
  return Array.from({ length: count }, (_, i) => {
    const t = i / count;
    const turn = Math.max(0, Math.sin(t * Math.PI * 2.4 + shift));
    const beat = 0.6 + 0.4 * Math.abs(Math.sin(t * 38 + shift));
    return 0.04 + 0.9 * turn * beat * (0.75 + 0.25 * grain(i + shift));
  });
}

export function outline(
  levels: readonly number[],
  width: number,
  height: number,
) {
  const mid = height / 2;
  const step = width / levels.length;
  return levels
    .map((level, i) => {
      const half = Math.max(0.6, level * mid * 0.9);
      return `M${(i * step + step / 2).toFixed(1)} ${(mid - half).toFixed(1)}v${(half * 2).toFixed(1)}`;
    })
    .join("");
}
