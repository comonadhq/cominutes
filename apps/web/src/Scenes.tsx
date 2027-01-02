"use client";

import { memo, useState } from "react";
import { Icon } from "./Icon";
import type { Rendering } from "./lifecycle";
import { liveLevels, meetingLevels, outline } from "./signal";
import { Stage } from "./Stage";

const round = (n: number) => Math.round(n * 10) / 10;

function strand(i: number, count: number, side: number) {
  const t = i / (count - 1) - 0.5;
  const points = Array.from({ length: 41 }, (_, k) => {
    const u = k / 40;
    const x = side * u * 420 + (side < 0 ? 1440 : 0);
    const swell = (0.35 + 0.65 * Math.sin(u * Math.PI)) * (1 - u * 0.6);
    const centre = 340 - side * 60 + 40 * Math.sin(u * 4.2 + side) * (1 - u);
    const spread = t * 210 * swell * Math.cos(u * 3.2 + side * 0.6 + t * 1.6);
    return `${round(x)} ${round(centre + spread)}`;
  });
  return "M" + points.join("L");
}

const strands = [1, -1].map((side) =>
  Array.from({ length: 18 }, (_, i) => strand(i, 18, side)),
);

const motes = Array.from({ length: 90 }, (_, i) => {
  const reach = 0.3 + ((i * 0.618) % 1) * 0.2;
  return {
    x: round(720 + (i % 2 ? 1 : -1) * reach * 1440),
    y: round(((i * 0.754877) % 1) * 560),
    r: i % 9 === 0 ? 1.8 : 1,
    o: round(0.2 + (i % 5) * 0.12),
  };
});

const StillAmbient = memo(function StillAmbient() {
  return (
    <svg viewBox="0 0 1440 640" preserveAspectRatio="xMidYMin slice">
      {strands.map((group, g) => (
        <g key={g} className={g === 0 ? "mic" : "system"} fill="none">
          {group.map((d, i) => (
            <path
              key={i}
              d={d}
              stroke="currentColor"
              strokeWidth={i % 6 === 0 ? 1.2 : 0.7}
              opacity={round(0.22 + (i % 4) * 0.1)}
            />
          ))}
        </g>
      ))}
      {motes.map(({ x, y, r, o }, i) => (
        <circle key={i} cx={x} cy={y} r={r} fill="currentColor" opacity={o} />
      ))}
    </svg>
  );
});

export function Ambient({ isPlaying }: { isPlaying: boolean }) {
  const [rendering, setRendering] = useState<Rendering>("static");
  const [isStill, setStill] = useState(false);
  const label = isStill ? "Start background motion" : "Stop background motion";
  return (
    <>
      <Stage
        scene={{
          kind: "ambient",
          motion: isStill ? "still" : isPlaying ? "lively" : "calm",
        }}
        onRender={setRendering}
      >
        <StillAmbient />
      </Stage>
      {rendering === "gpu" && (
        <button
          className="motion"
          aria-label={label}
          title={label}
          onClick={() => setStill(!isStill)}
        >
          <Icon name={isStill ? "play" : "pause"} size={12} />
        </button>
      )}
    </>
  );
}

function Lanes({
  mic,
  system,
  width,
}: {
  mic: string;
  system: string;
  width: number;
}) {
  return (
    <svg viewBox={`0 0 ${width} 100`} preserveAspectRatio="none">
      <path className="mic" d={mic} transform="translate(0 3)" />
      <path className="system" d={system} transform="translate(0 53)" />
    </svg>
  );
}

const meeting = {
  mic: outline(meetingLevels.mic, 1024, 44),
  system: outline(meetingLevels.system, 1024, 44),
};
const live = {
  mic: outline(liveLevels("mic"), 384, 44),
  system: outline(liveLevels("system"), 384, 44),
};

const StillTracks = memo(() => <Lanes {...meeting} width={1024} />);
const StillLive = memo(() => <Lanes {...live} width={384} />);

export function TrackWave({
  isPlaying,
  progress,
}: {
  isPlaying: boolean;
  progress: number;
}) {
  return (
    <Stage scene={{ kind: "tracks", isPlaying, progress }}>
      <StillTracks />
    </Stage>
  );
}

export function LiveWave({ isRecording }: { isRecording: boolean }) {
  return (
    <Stage scene={{ kind: "live", isRecording }}>
      <StillLive />
    </Stage>
  );
}
