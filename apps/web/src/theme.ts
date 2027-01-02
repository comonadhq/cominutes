import { useSyncExternalStore } from "react";
import {
  DesignTokens,
  resolvePalette,
  type ColorMode,
} from "@cominutes/ui/tokens";
import { savePreference } from "./storage";

const themeKey = "cominutes-theme";
const lightQuery = "(prefers-color-scheme: light)";

function palette(mode: ColorMode) {
  const p = resolvePalette(mode);
  const dark = mode === "dark";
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
    "--glow": dark ? "#6565ff" : "#8786ff",
    "--shadow": dark ? "#0007" : "#25224812",
    "--wave2": dark ? "#60bdf8" : "#0284c7",
    "--wave1": dark ? "#9795ff" : "#6366f1",
    "--ribbon-filter": dark ? "drop-shadow(0 0 9px #5656ffaa)" : "none",
    "--ribbon-opacity": dark ? "1" : "0.8",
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
