import type {
  WireStageInferencePolicy,
  WireVisibility,
} from "@cominutes/contracts";
import {
  DesignTokens,
  resolvePalette,
  accentForInferencePolicy,
  accentForVisibility,
  accentTextForVisibility,
  accentTextForInferencePolicy,
  type ColorMode,
  type TypographyStep,
} from "@cominutes/ui/tokens";
import type { TextStyle } from "react-native";

const { typography, spacing, radii } = DesignTokens;

function text(step: TypographyStep, color: string): TextStyle {
  return {
    color,
    fontFamily: typography.fontFamily.nativeSans,
    fontSize: step.sizePx,
    lineHeight: step.lineHeightPx,
    letterSpacing: step.letterSpacingEm * step.sizePx,
  };
}

export function mobileTheme(mode: ColorMode) {
  const palette = resolvePalette(mode);
  const body = text(typography.scale.md, palette.textPrimary);
  const timer: TextStyle = {
    ...text(typography.scale["2xl"], palette.textPrimary),
    fontFamily: typography.fontFamily.nativeMono,
    fontVariant: [typography.fontVariantNumeric.tabular],
  };
  return {
    palette,
    spacing,
    radii,
    timer,
    body,
    title: {
      ...text(typography.scale.xl, palette.textPrimary),
      fontWeight: typography.weights.semibold,
    },
    caption: text(typography.scale.sm, palette.textSecondary),
    visibility(value: WireVisibility = "LocalOnly") {
      return {
        value,
        accent: accentForVisibility(value),
        color: accentTextForVisibility(value, mode),
      };
    },
    inference(value: WireStageInferencePolicy = "LocalOnly") {
      return {
        value,
        accent: accentForInferencePolicy(value),
        color: accentTextForInferencePolicy(value, mode),
      };
    },
  };
}

export type MobileTheme = ReturnType<typeof mobileTheme>;
