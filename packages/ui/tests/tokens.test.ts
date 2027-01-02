import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  DesignTokens,
  accentForInferencePolicy,
  accentForVisibility,
  generateThemeCss,
  resolvePalette,
} from "../src/tokens/index";

type Rgb = readonly [number, number, number];
type Rgba = readonly [number, number, number, number];

function parseColor(raw: string): Rgba {
  const trimmed = raw.trim();
  if (trimmed.startsWith("#")) {
    const clean = trimmed.slice(1);
    return [
      Number.parseInt(clean.slice(0, 2), 16),
      Number.parseInt(clean.slice(2, 4), 16),
      Number.parseInt(clean.slice(4, 6), 16),
      1,
    ];
  }
  const match =
    /^rgba?\(\s*([0-9.]+)\s*,\s*([0-9.]+)\s*,\s*([0-9.]+)(?:\s*,\s*([0-9.]+))?\s*\)$/.exec(
      trimmed,
    );
  if (match === null) {
    throw new Error(`Unsupported color token: ${raw}`);
  }
  return [
    Number(match[1]),
    Number(match[2]),
    Number(match[3]),
    match[4] !== undefined ? Number(match[4]) : 1,
  ];
}

function compositeOver(fg: Rgba, bg: Rgb): Rgb {
  const alpha = fg[3];
  return [
    fg[0] * alpha + bg[0] * (1 - alpha),
    fg[1] * alpha + bg[1] * (1 - alpha),
    fg[2] * alpha + bg[2] * (1 - alpha),
  ];
}

function srgbLinear(channel: number): number {
  const v = channel / 255;
  return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
}

function relativeLuminance(rgb: Rgb): number {
  return (
    0.2126 * srgbLinear(rgb[0]) +
    0.7152 * srgbLinear(rgb[1]) +
    0.0722 * srgbLinear(rgb[2])
  );
}

function contrastRatio(fg: Rgb, bg: Rgb): number {
  const l1 = relativeLuminance(fg);
  const l2 = relativeLuminance(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

describe("DesignTokens zero-DOM contract [control:ui-tokens-zero-dom]", () => {
  test("loads identically without DOM globals and has zero DOM, React, @ui-sdk or Effect imports", () => {
    expect(typeof Reflect.get(globalThis, "document")).toBe("undefined");
    expect(typeof Reflect.get(globalThis, "window")).toBe("undefined");

    const source = readFileSync(
      join(import.meta.dir, "..", "src", "tokens", "index.ts"),
      "utf8",
    );
    expect(source).not.toMatch(/from\s+["'](?:react|react-dom|@ui-sdk|effect)/);
    expect(source).not.toMatch(/\b(?:document|window|HTMLElement)\b/);
  });

  test("exposes exact obsidian dark palette, crisp light palette and purposeful semantic accents", () => {
    expect(DesignTokens.palettes.dark).toEqual({
      canvas: "#0A0A0B",
      surface: "#111113",
      elevated: "#18181B",
      border: "rgba(255,255,255,0.08)",
      borderStrong: "rgba(255,255,255,0.14)",
      textPrimary: "#FAFAFA",
      textSecondary: "#A1A1AA",
      textMuted: "#8E8E98",
      scrim: "rgba(0,0,0,0.68)",
      accentText: {
        recording: "#F87171",
        localOnly: "#34D399",
        hubMcpOnly: "#38BDF8",
        cloudMirror: "#FBBF24",
        citation: "#818CF8",
      },
      interactive: {
        primaryBg: "#4F46E5",
        primaryFg: "#FFFFFF",
        activeRowBg: "rgba(99,102,241,0.10)",
        activeWordBg: "rgba(99,102,241,0.22)",
        activeWordFg: "#FAFAFA",
      },
    });

    expect(DesignTokens.palettes.light).toEqual({
      canvas: "#FFFFFF",
      surface: "#FAFAFA",
      elevated: "#F4F4F5",
      border: "rgba(0,0,0,0.08)",
      borderStrong: "rgba(0,0,0,0.14)",
      textPrimary: "#09090B",
      textSecondary: "#52525B",
      textMuted: "#575760",
      scrim: "rgba(9,9,11,0.36)",
      accentText: {
        recording: "#B91C1C",
        localOnly: "#047857",
        hubMcpOnly: "#0369A1",
        cloudMirror: "#92400E",
        citation: "#4338CA",
      },
      interactive: {
        primaryBg: "#4F46E5",
        primaryFg: "#FFFFFF",
        activeRowBg: "rgba(99,102,241,0.10)",
        activeWordBg: "rgba(99,102,241,0.22)",
        activeWordFg: "#1E1B4B",
      },
    });

    expect(DesignTokens.accents).toEqual({
      recording: "#EF4444",
      localOnly: "#10B981",
      hubMcpOnly: "#38BDF8",
      cloudMirror: "#F59E0B",
      citation: "#6366F1",
    });

    expect(DesignTokens.typography.fontVariantNumeric.tabular).toBe(
      "tabular-nums",
    );
    expect(DesignTokens.radii).toEqual({
      sm: 6,
      md: 8,
      lg: 12,
      full: 9999,
    });
    expect(resolvePalette("dark")).toEqual(DesignTokens.palettes.dark);
    expect(resolvePalette("light")).toEqual(DesignTokens.palettes.light);
  });

  test("maps McpVisibility and InferencePolicy tiers to semantic accents", () => {
    expect(accentForVisibility("LocalOnly")).toBe("#10B981");
    expect(accentForVisibility("HubMcpOnly")).toBe("#38BDF8");
    expect(accentForVisibility("CloudMirrorEncrypted")).toBe("#F59E0B");
    expect(accentForVisibility("CloudMirrorPlaintext")).toBe("#F59E0B");
    expect(accentForInferencePolicy("LocalOnly")).toBe("#10B981");
    expect(accentForInferencePolicy("CloudAllowed")).toBe("#F59E0B");
  });

  test("generates Tailwind CSS v4 @theme custom properties for dark and light modes", () => {
    const css = generateThemeCss("dark");
    expect(css).toContain('@import "tailwindcss";');
    expect(css).toContain("@theme {");
    expect(css).toContain("--cm-canvas: #0A0A0B;");
    expect(css).toContain("--cm-canvas: #FFFFFF;");
    expect(css).toContain("--cm-primary-bg: #4F46E5;");
    expect(css).toContain("--color-accent-recording: #EF4444;");
    expect(css).toContain("--color-accent-local-only: #10B981;");
    expect(css).toContain("--color-accent-hub-mcp-only: #38BDF8;");
    expect(css).toContain("--color-accent-cloud-mirror: #F59E0B;");
    expect(css).toContain("--color-accent-citation: #6366F1;");
    expect(css).toContain("font-variant-numeric: tabular-nums;");
  });

  test("packages/ui manifest declares zero Effect dependencies and exports ./tokens", () => {
    const raw = readFileSync(
      join(import.meta.dir, "..", "package.json"),
      "utf8",
    );
    const parsed: unknown = JSON.parse(raw);
    expect(typeof parsed).toBe("object");
    expect(raw).not.toContain('"effect"');
    expect(raw).toContain('"./tokens": "./src/tokens/index.ts"');
    expect(raw).toContain('"license": "AGPL-3.0-only"');
  });

  test("M9: every foreground/surface pair, Save button, and alpha-composited active transcript word achieves WCAG AA >= 4.5:1", () => {
    for (const mode of ["dark", "light"] as const) {
      const palette = resolvePalette(mode);
      const surfaces = [palette.canvas, palette.surface, palette.elevated];
      const foregrounds = [
        palette.textPrimary,
        palette.textSecondary,
        palette.textMuted,
        palette.accentText.recording,
        palette.accentText.localOnly,
        palette.accentText.hubMcpOnly,
        palette.accentText.cloudMirror,
        palette.accentText.citation,
      ];
      for (const bgHex of surfaces) {
        const bgRgb = compositeOver(parseColor(bgHex), [0, 0, 0]);
        for (const fgHex of foregrounds) {
          const fgRgb = compositeOver(parseColor(fgHex), bgRgb);
          expect(contrastRatio(fgRgb, bgRgb)).toBeGreaterThanOrEqual(4.5);
        }

        const primaryBg = compositeOver(
          parseColor(palette.interactive.primaryBg),
          bgRgb,
        );
        const primaryFg = compositeOver(
          parseColor(palette.interactive.primaryFg),
          primaryBg,
        );
        expect(contrastRatio(primaryFg, primaryBg)).toBeGreaterThanOrEqual(4.5);

        const activeRowBg = compositeOver(
          parseColor(palette.interactive.activeRowBg),
          bgRgb,
        );
        const activeWordBg = compositeOver(
          parseColor(palette.interactive.activeWordBg),
          activeRowBg,
        );
        const activeWordFg = compositeOver(
          parseColor(palette.interactive.activeWordFg),
          activeWordBg,
        );
        expect(
          contrastRatio(activeWordFg, activeWordBg),
        ).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  test("id-left law: id(f(x)) equals f(x) for resolvePalette, accentForVisibility, and accentForInferencePolicy", () => {
    const id = <T>(value: T): T => value;

    for (const mode of ["dark", "light"] as const) {
      expect(id(resolvePalette(mode))).toEqual(resolvePalette(mode));
    }
    for (const visibility of [
      "LocalOnly",
      "HubMcpOnly",
      "CloudMirrorEncrypted",
      "CloudMirrorPlaintext",
    ] as const) {
      expect(id(accentForVisibility(visibility))).toBe(
        accentForVisibility(visibility),
      );
    }
    for (const stagePolicy of ["LocalOnly", "CloudAllowed"] as const) {
      expect(id(accentForInferencePolicy(stagePolicy))).toBe(
        accentForInferencePolicy(stagePolicy),
      );
    }
  });
});
