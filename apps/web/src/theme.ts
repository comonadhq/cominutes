import { useSyncExternalStore } from "react";
import {
  DesignTokens,
  resolvePalette,
  type ColorMode,
} from "@cominutes/ui/tokens";
import { savePreference } from "./storage";

const themeKey = "cominutes-theme";
const lightQuery = "(prefers-color-scheme: light)";

export const sceneColors = {
  dark: { mic: "#9795ff", system: "#60bdf8", glow: "#6565ff", ceiling: 0.18 },
  light: { mic: "#6366f1", system: "#0284c7", glow: "#8786ff", ceiling: 0.24 },
} as const;

function palette(mode: ColorMode) {
  const p = resolvePalette(mode);
  const dark = mode === "dark";
  const scene = sceneColors[mode];
  const vars = {
    "color-scheme": mode,
    "font-family": DesignTokens.typography.fontFamily.sans,
    "--mono": DesignTokens.typography.fontFamily.mono,
    "--canvas": dark ? "#09090B" : p.surface,
    "--surface": dark ? p.surface : p.canvas,
    "--panel": p.elevated,
    "--line": dark ? "#27272A" : p.border,
    "--strong": p.borderStrong,
    "--text": p.textPrimary,
    "--sub": p.textSecondary,
    "--quiet": p.textMuted,
    "--green": p.accentText.localOnly,
    "--red": p.accentText.recording,
    "--amber": p.accentText.cloudMirror,
    "--accent": p.accentText.citation,
    "--sky": p.accentText.hubMcpOnly,
    "--selected": p.interactive.activeRowBg,
    "--word": p.interactive.activeWordBg,
    "--primary": p.interactive.primaryBg,
    "--primary-fg": p.interactive.primaryFg,
    "--active": p.interactive.activeWordFg,
    "--glow": scene.glow,
    "--shadow": dark ? "#0007" : "#25224812",
    "--wave2": scene.system,
    "--wave1": scene.mic,
    "--glass": dark ? "#16161c99" : "#ffffffa6",
    "--glass-edge": dark ? "#ffffff1f" : "#1e1b4b1a",
    "--glass-shine": dark ? "#ffffff1a" : "#ffffffe6",
    "--lift": dark
      ? "0 1px 2px #0006, 0 12px 32px -8px #0009, 0 40px 80px -40px #000c"
      : "0 1px 2px #1e1b4b0f, 0 12px 32px -12px #1e1b4b1f, 0 40px 80px -40px #3730a32e",
    "--stage": dark
      ? "radial-gradient(ellipse 70% 90% at 15% 0%, #6565ff2e, transparent 70%), radial-gradient(ellipse 60% 80% at 90% 100%, #38bdf81f, transparent 70%), #0e0e14"
      : "radial-gradient(ellipse 70% 90% at 15% 0%, #c7c7ff99, transparent 70%), radial-gradient(ellipse 60% 80% at 90% 100%, #bae6fd99, transparent 70%), #f3f3f8",
    "--headline": dark
      ? "linear-gradient(174deg, #fff 35%, #b1b1bf 92%)"
      : "linear-gradient(170deg, #09090b 50%, #464652)",
  };
  return Object.entries(vars)
    .map(([name, value]) => `${name}:${value}`)
    .join(";");
}

export const themeCss =
  `:root{${palette("dark")}}` +
  `@media ${lightQuery}{:root:not([data-mode]){${palette("light")}}}` +
  `:root[data-mode="light"]{${palette("light")}}`;

function parseMode(value: string | null | undefined): ColorMode | undefined {
  return value === "light" || value === "dark" ? value : undefined;
}

function currentMode(): ColorMode {
  return (
    parseMode(document.documentElement.dataset.mode) ??
    (window.matchMedia(lightQuery).matches ? "light" : "dark")
  );
}

function subscribe(notify: () => void) {
  const observer = new window.MutationObserver(notify);
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["data-mode"],
  });
  const media = window.matchMedia(lightQuery);
  media.addEventListener("change", notify);
  return () => {
    observer.disconnect();
    media.removeEventListener("change", notify);
  };
}

export function useTheme() {
  return useSyncExternalStore<ColorMode>(subscribe, currentMode, () => "dark");
}

export function toggleTheme() {
  const next = currentMode() === "dark" ? "light" : "dark";
  document.documentElement.dataset.mode = next;
  savePreference(themeKey, next);
}
