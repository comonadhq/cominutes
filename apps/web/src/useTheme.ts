"use client";

import { useSyncExternalStore } from "react";
import type { ColorMode } from "@cominutes/ui/tokens";
import { savePreference } from "./storage";
import { lightQuery, themeKey } from "./theme";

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
