import { memo } from "react";

const round = (n: number) => Math.round(n * 100) / 100;

function filament(i: number, right: boolean) {
  const t = i / 60;
  const y = right ? 1 - t : t;
  const bend = Math.sin(t * 3.14);
  return `M-30 ${round(184 + y * 165)} C100 ${round(65 + 295 * y)} 175 ${round(420 - 115 * y - 90 * bend)} 300 ${round(286 - 18 * y)} S505 ${round(188 + 178 * t)} 662 298`;
}
export const Ribbon = memo(function Ribbon() {
  return (
    <div className="ribbon" aria-hidden="true">
      <svg viewBox="0 0 1440 480" preserveAspectRatio="none">
        <defs>
          <linearGradient id="strand">
            <stop stopColor="#6163fa" stopOpacity=".85" />
            <stop offset=".28" stopColor="#9294ff" />
            <stop offset=".52" stopColor="#8284ff" stopOpacity=".8" />
            <stop offset=".84" stopColor="#5751ef" stopOpacity=".12" />
            <stop offset="1" stopColor="#6366f1" stopOpacity="0" />
          </linearGradient>
        </defs>
        {[false, true].map((right) => (
          <g
            key={String(right)}
            transform={right ? "translate(1440 565) scale(-1 -1)" : undefined}
          >
            {Array.from({ length: 61 }, (_, i) => (
              <path
                key={i}
                d={filament(i, right)}
                stroke="url(#strand)"
                fill="none"
                strokeWidth={i % 10 === 0 ? 1 : 0.65}
                opacity={round(0.34 + Math.sin(i * 1.6) * 0.15)}
              />
            ))}
          </g>
        ))}
        {Array.from({ length: 190 }, (_, i) => (
          <circle
            key={i}
            cx={round(720 + Math.cos(i * 12.36) * (340 + i * 2.4))}
            cy={round(250 + Math.sin(i * 3.33) * i * 1.1)}
            r={i % 11 === 0 ? 1.3 : 0.7}
            fill="#a5b4fc"
            opacity={round(0.18 + (i % 6) / 12)}
          />
        ))}
      </svg>
    </div>
  );
});
