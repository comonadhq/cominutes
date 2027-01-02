import type {
  WireStageInferencePolicy,
  WireVisibility,
} from "@cominutes/contracts";

export {
  DITTO_APP_ICON_COLORS,
  DITTO_MARK_PATHS,
  DITTO_VIEW_BOX,
} from "./brand";

export type ColorMode = "dark" | "light";

export type SemanticAccents = {
  readonly recording: string;
  readonly localOnly: string;
  readonly hubMcpOnly: string;
  readonly cloudMirror: string;
  readonly citation: string;
};

export type InteractiveTokens = {
  readonly primaryBg: string;
  readonly primaryFg: string;
  readonly activeRowBg: string;
  readonly activeWordBg: string;
  readonly activeWordFg: string;
};

export type SurfacePalette = {
  readonly canvas: string;
  readonly surface: string;
  readonly elevated: string;
  readonly border: string;
  readonly borderStrong: string;
  readonly textPrimary: string;
  readonly textSecondary: string;
  readonly textMuted: string;
  readonly scrim: string;
  readonly accentText: SemanticAccents;
  readonly interactive: InteractiveTokens;
};

export type TypographyStep = {
  readonly sizePx: number;
  readonly lineHeightPx: number;
  readonly letterSpacingEm: number;
};

export type TypographyTokens = {
  readonly fontFamily: {
    readonly sans: string;
    readonly mono: string;
    readonly nativeSans: string;
    readonly nativeMono: string;
  };
  readonly fontVariantNumeric: {
    readonly tabular: "tabular-nums";
  };
  readonly weights: {
    readonly regular: 400;
    readonly medium: 500;
    readonly semibold: 600;
  };
  readonly scale: {
    readonly xs: TypographyStep;
    readonly sm: TypographyStep;
    readonly base: TypographyStep;
    readonly md: TypographyStep;
    readonly lg: TypographyStep;
    readonly xl: TypographyStep;
    readonly "2xl": TypographyStep;
  };
};

export type SpacingTokens = {
  readonly 0: 0;
  readonly 1: 4;
  readonly 2: 8;
  readonly 3: 12;
  readonly 4: 16;
  readonly 5: 20;
  readonly 6: 24;
  readonly 8: 32;
  readonly 10: 40;
  readonly 12: 48;
  readonly 16: 64;
};

export type RadiusTokens = {
  readonly sm: 6;
  readonly md: 8;
  readonly lg: 12;
  readonly full: 9999;
};

export type MotionTokens = {
  readonly fastMs: 120;
  readonly normalMs: 180;
  readonly slowMs: 260;
  readonly easing: string;
};

export type DesignTokensSchema = {
  readonly palettes: {
    readonly dark: SurfacePalette;
    readonly light: SurfacePalette;
  };
  readonly accents: SemanticAccents;
  readonly typography: TypographyTokens;
  readonly spacing: SpacingTokens;
  readonly radii: RadiusTokens;
  readonly motion: MotionTokens;
};

const DARK_ACCENT_TEXT: SemanticAccents = Object.freeze({
  recording: "#F87171",
  localOnly: "#34D399",
  hubMcpOnly: "#38BDF8",
  cloudMirror: "#FBBF24",
  citation: "#818CF8",
});

const LIGHT_ACCENT_TEXT: SemanticAccents = Object.freeze({
  recording: "#B91C1C",
  localOnly: "#047857",
  hubMcpOnly: "#0369A1",
  cloudMirror: "#92400E",
  citation: "#4338CA",
});

const DARK_INTERACTIVE: InteractiveTokens = Object.freeze({
  primaryBg: "#4F46E5",
  primaryFg: "#FFFFFF",
  activeRowBg: "rgba(99,102,241,0.10)",
  activeWordBg: "rgba(99,102,241,0.22)",
  activeWordFg: "#FAFAFA",
});

const LIGHT_INTERACTIVE: InteractiveTokens = Object.freeze({
  primaryBg: "#4F46E5",
  primaryFg: "#FFFFFF",
  activeRowBg: "rgba(99,102,241,0.10)",
  activeWordBg: "rgba(99,102,241,0.22)",
  activeWordFg: "#1E1B4B",
});

const DARK_PALETTE: SurfacePalette = Object.freeze({
  canvas: "#0A0A0B",
  surface: "#111113",
  elevated: "#18181B",
  border: "rgba(255,255,255,0.08)",
  borderStrong: "rgba(255,255,255,0.14)",
  textPrimary: "#FAFAFA",
  textSecondary: "#A1A1AA",
  textMuted: "#8E8E98",
  scrim: "rgba(0,0,0,0.68)",
  accentText: DARK_ACCENT_TEXT,
  interactive: DARK_INTERACTIVE,
});

const LIGHT_PALETTE: SurfacePalette = Object.freeze({
  canvas: "#FFFFFF",
  surface: "#FAFAFA",
  elevated: "#F4F4F5",
  border: "rgba(0,0,0,0.08)",
  borderStrong: "rgba(0,0,0,0.14)",
  textPrimary: "#09090B",
  textSecondary: "#52525B",
  textMuted: "#575760",
  scrim: "rgba(9,9,11,0.36)",
  accentText: LIGHT_ACCENT_TEXT,
  interactive: LIGHT_INTERACTIVE,
});

const SEMANTIC_ACCENTS: SemanticAccents = Object.freeze({
  recording: "#EF4444",
  localOnly: "#10B981",
  hubMcpOnly: "#38BDF8",
  cloudMirror: "#F59E0B",
  citation: "#6366F1",
});

export const DesignTokens: DesignTokensSchema = Object.freeze({
  palettes: Object.freeze({
    dark: DARK_PALETTE,
    light: LIGHT_PALETTE,
  }),
  accents: SEMANTIC_ACCENTS,
  typography: Object.freeze({
    fontFamily: Object.freeze({
      sans: '"Inter", "Geist", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif',
      mono: '"Geist Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
      nativeSans: "Inter",
      nativeMono: "GeistMono",
    }),
    fontVariantNumeric: Object.freeze({
      tabular: "tabular-nums" as const,
    }),
    weights: Object.freeze({
      regular: 400 as const,
      medium: 500 as const,
      semibold: 600 as const,
    }),
    scale: Object.freeze({
      xs: Object.freeze({
        sizePx: 11,
        lineHeightPx: 16,
        letterSpacingEm: 0.01,
      }),
      sm: Object.freeze({ sizePx: 12, lineHeightPx: 18, letterSpacingEm: 0 }),
      base: Object.freeze({
        sizePx: 14,
        lineHeightPx: 20,
        letterSpacingEm: -0.005,
      }),
      md: Object.freeze({
        sizePx: 15,
        lineHeightPx: 22,
        letterSpacingEm: -0.01,
      }),
      lg: Object.freeze({
        sizePx: 18,
        lineHeightPx: 26,
        letterSpacingEm: -0.015,
      }),
      xl: Object.freeze({
        sizePx: 22,
        lineHeightPx: 30,
        letterSpacingEm: -0.02,
      }),
      "2xl": Object.freeze({
        sizePx: 28,
        lineHeightPx: 36,
        letterSpacingEm: -0.025,
      }),
    }),
  }),
  spacing: Object.freeze({
    0: 0 as const,
    1: 4 as const,
    2: 8 as const,
    3: 12 as const,
    4: 16 as const,
    5: 20 as const,
    6: 24 as const,
    8: 32 as const,
    10: 40 as const,
    12: 48 as const,
    16: 64 as const,
  }),
  radii: Object.freeze({
    sm: 6 as const,
    md: 8 as const,
    lg: 12 as const,
    full: 9999 as const,
  }),
  motion: Object.freeze({
    fastMs: 120 as const,
    normalMs: 180 as const,
    slowMs: 260 as const,
    easing: "cubic-bezier(0.2, 0.8, 0.2, 1)",
  }),
});

export function resolvePalette(mode: ColorMode): SurfacePalette {
  switch (mode) {
    case "dark":
      return DesignTokens.palettes.dark;
    case "light":
      return DesignTokens.palettes.light;
    default: {
      const exhaustive: never = mode;
      return exhaustive;
    }
  }
}

export function accentForVisibility(visibility: WireVisibility): string {
  switch (visibility) {
    case "LocalOnly":
      return DesignTokens.accents.localOnly;
    case "HubMcpOnly":
      return DesignTokens.accents.hubMcpOnly;
    case "CloudMirrorEncrypted":
    case "CloudMirrorPlaintext":
      return DesignTokens.accents.cloudMirror;
    default: {
      const exhaustive: never = visibility;
      return exhaustive;
    }
  }
}

export function accentForInferencePolicy(
  policy: WireStageInferencePolicy,
): string {
  switch (policy) {
    case "LocalOnly":
      return DesignTokens.accents.localOnly;
    case "CloudAllowed":
      return DesignTokens.accents.cloudMirror;
    default: {
      const exhaustive: never = policy;
      return exhaustive;
    }
  }
}

export function accentTextForVisibility(
  visibility: WireVisibility,
  mode: ColorMode,
): string {
  const palette = resolvePalette(mode);
  switch (visibility) {
    case "LocalOnly":
      return palette.accentText.localOnly;
    case "HubMcpOnly":
      return palette.accentText.hubMcpOnly;
    case "CloudMirrorEncrypted":
    case "CloudMirrorPlaintext":
      return palette.accentText.cloudMirror;
    default: {
      const exhaustive: never = visibility;
      return exhaustive;
    }
  }
}

export function accentTextForInferencePolicy(
  policy: WireStageInferencePolicy,
  mode: ColorMode,
): string {
  const palette = resolvePalette(mode);
  switch (policy) {
    case "LocalOnly":
      return palette.accentText.localOnly;
    case "CloudAllowed":
      return palette.accentText.cloudMirror;
    default: {
      const exhaustive: never = policy;
      return exhaustive;
    }
  }
}

function paletteCssLines(palette: SurfacePalette): readonly string[] {
  return [
    `  --cm-canvas: ${palette.canvas};`,
    `  --cm-surface: ${palette.surface};`,
    `  --cm-elevated: ${palette.elevated};`,
    `  --cm-border: ${palette.border};`,
    `  --cm-border-strong: ${palette.borderStrong};`,
    `  --cm-text-primary: ${palette.textPrimary};`,
    `  --cm-text-secondary: ${palette.textSecondary};`,
    `  --cm-text-muted: ${palette.textMuted};`,
    `  --cm-scrim: ${palette.scrim};`,
    `  --cm-accent-text-recording: ${palette.accentText.recording};`,
    `  --cm-accent-text-local-only: ${palette.accentText.localOnly};`,
    `  --cm-accent-text-hub-mcp-only: ${palette.accentText.hubMcpOnly};`,
    `  --cm-accent-text-cloud-mirror: ${palette.accentText.cloudMirror};`,
    `  --cm-accent-text-citation: ${palette.accentText.citation};`,
    `  --cm-primary-bg: ${palette.interactive.primaryBg};`,
    `  --cm-primary-fg: ${palette.interactive.primaryFg};`,
    `  --cm-active-row-bg: ${palette.interactive.activeRowBg};`,
    `  --cm-active-word-bg: ${palette.interactive.activeWordBg};`,
    `  --cm-active-word-fg: ${palette.interactive.activeWordFg};`,
  ];
}

export function generateThemeCss(defaultMode: ColorMode = "dark"): string {
  const basePalette = resolvePalette(defaultMode);
  const darkLines = paletteCssLines(DesignTokens.palettes.dark);
  const lightLines = paletteCssLines(DesignTokens.palettes.light);
  const baseLines = paletteCssLines(basePalette);
  const { accents, typography, radii, motion } = DesignTokens;

  return [
    '@import "tailwindcss";',
    "",
    "@theme {",
    "  --color-canvas: var(--cm-canvas);",
    "  --color-surface: var(--cm-surface);",
    "  --color-elevated: var(--cm-elevated);",
    "  --color-border: var(--cm-border);",
    "  --color-border-strong: var(--cm-border-strong);",
    "  --color-text-primary: var(--cm-text-primary);",
    "  --color-text-secondary: var(--cm-text-secondary);",
    "  --color-text-muted: var(--cm-text-muted);",
    "  --color-scrim: var(--cm-scrim);",
    "  --color-accent-text-recording: var(--cm-accent-text-recording);",
    "  --color-accent-text-local-only: var(--cm-accent-text-local-only);",
    "  --color-accent-text-hub-mcp-only: var(--cm-accent-text-hub-mcp-only);",
    "  --color-accent-text-cloud-mirror: var(--cm-accent-text-cloud-mirror);",
    "  --color-accent-text-citation: var(--cm-accent-text-citation);",
    `  --color-accent-recording: ${accents.recording};`,
    `  --color-accent-local-only: ${accents.localOnly};`,
    `  --color-accent-hub-mcp-only: ${accents.hubMcpOnly};`,
    `  --color-accent-cloud-mirror: ${accents.cloudMirror};`,
    `  --color-accent-citation: ${accents.citation};`,
    `  --font-sans: ${typography.fontFamily.sans};`,
    `  --font-mono: ${typography.fontFamily.mono};`,
    `  --radius-sm: ${radii.sm}px;`,
    `  --radius-md: ${radii.md}px;`,
    `  --radius-lg: ${radii.lg}px;`,
    `  --radius-full: ${radii.full}px;`,
    `  --duration-fast: ${motion.fastMs}ms;`,
    `  --duration-normal: ${motion.normalMs}ms;`,
    `  --duration-slow: ${motion.slowMs}ms;`,
    `  --ease-standard: ${motion.easing};`,
    "}",
    "",
    ":root {",
    ...baseLines,
    "}",
    "",
    '[data-theme="dark"] {',
    ...darkLines,
    "}",
    "",
    '[data-theme="light"] {',
    ...lightLines,
    "}",
    "",
    ".cm-tabular-nums {",
    `  font-variant-numeric: ${typography.fontVariantNumeric.tabular};`,
    "}",
    "",
  ].join("\n");
}
