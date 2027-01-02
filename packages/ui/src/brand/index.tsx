import { useId } from "react";
import {
  DITTO_APP_ICON_COLORS,
  DITTO_MARK_PATHS,
  DITTO_VIEW_BOX,
  DesignTokens,
} from "../tokens/index";

export { DITTO_APP_ICON_COLORS, DITTO_MARK_PATHS, DITTO_VIEW_BOX };

export type BrandTheme = "current" | "dark" | "light";

export type CoMinutesLogoVariant = "mark" | "app-icon";

export type CoMinutesLogoProps = {
  readonly size?: number;
  readonly variant?: CoMinutesLogoVariant;
  readonly theme?: BrandTheme;
  readonly className?: string;
  readonly title?: string;
};

export type CoMinutesWordmarkProps = {
  readonly size?: number;
  readonly theme?: BrandTheme;
  readonly className?: string;
};

export type CoMinutesTrayIconProps = {
  readonly size?: number;
  readonly recording?: boolean;
  readonly theme?: BrandTheme;
  readonly className?: string;
};

function resolveMarkFill(theme: BrandTheme): string {
  switch (theme) {
    case "current":
      return "currentColor";
    case "dark":
      return DITTO_APP_ICON_COLORS.markDark;
    case "light":
      return DITTO_APP_ICON_COLORS.markLight;
    default: {
      const exhaustive: never = theme;
      return exhaustive;
    }
  }
}

export function CoMinutesLogo({
  size = 32,
  variant = "mark",
  theme = "current",
  className,
  title = "CoMinutes",
}: CoMinutesLogoProps) {
  const gradientId = useId();
  const markFill = resolveMarkFill(theme);

  switch (variant) {
    case "mark":
      return (
        <svg
          xmlns="http://www.w3.org/2000/svg"
          viewBox={DITTO_VIEW_BOX}
          width={size}
          height={size}
          fill={markFill}
          role="img"
          aria-label={title}
          data-component="cominutes-logo"
          data-variant="mark"
          data-theme={theme}
          className={className}
        >
          {DITTO_MARK_PATHS.map((d, index) => (
            <path key={index} d={d} />
          ))}
        </svg>
      );

    case "app-icon": {
      const iconMarkFill =
        theme === "light"
          ? DITTO_APP_ICON_COLORS.markLight
          : DITTO_APP_ICON_COLORS.markDark;
      const topStop =
        theme === "light"
          ? DesignTokens.palettes.light.canvas
          : DITTO_APP_ICON_COLORS.obsidianTop;
      const bottomStop =
        theme === "light"
          ? DesignTokens.palettes.light.elevated
          : DITTO_APP_ICON_COLORS.obsidianBottom;
      const strokeColor =
        theme === "light"
          ? DesignTokens.palettes.light.borderStrong
          : DITTO_APP_ICON_COLORS.obsidianBorder;

      return (
        <svg
          xmlns="http://www.w3.org/2000/svg"
          viewBox={DITTO_VIEW_BOX}
          width={size}
          height={size}
          role="img"
          aria-label={title}
          data-component="cominutes-logo"
          data-variant="app-icon"
          data-theme={theme}
          className={className}
        >
          <defs>
            <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={topStop} />
              <stop offset="100%" stopColor={bottomStop} />
            </linearGradient>
          </defs>
          <rect
            x="1"
            y="1"
            width="62"
            height="62"
            rx="14"
            fill={`url(#${gradientId})`}
            stroke={strokeColor}
            strokeWidth="1.5"
          />
          <g transform="translate(11.52 11.52) scale(0.64)" fill={iconMarkFill}>
            {DITTO_MARK_PATHS.map((d, index) => (
              <path key={index} d={d} />
            ))}
          </g>
        </svg>
      );
    }

    default: {
      const exhaustive: never = variant;
      return exhaustive;
    }
  }
}

export function CoMinutesWordmark({
  size = 24,
  theme = "current",
  className,
}: CoMinutesWordmarkProps) {
  const color = resolveMarkFill(theme);
  const fontSizePx = Math.round(size * 0.85);

  return (
    <span
      data-component="cominutes-wordmark"
      data-theme={theme}
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: `${Math.max(6, Math.round(size * 0.35))}px`,
        color,
        fontFamily: DesignTokens.typography.fontFamily.sans,
        fontWeight: DesignTokens.typography.weights.semibold,
        fontSize: `${fontSizePx}px`,
        lineHeight: 1,
        letterSpacing: "-0.025em",
      }}
      className={className}
    >
      <CoMinutesLogo size={size} variant="mark" theme={theme} />
      <span>CoMinutes</span>
    </span>
  );
}

export function CoMinutesTrayIcon({
  size = 18,
  recording = false,
  theme = "current",
  className,
}: CoMinutesTrayIconProps) {
  const fill = resolveMarkFill(theme);

  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox={DITTO_VIEW_BOX}
      width={size}
      height={size}
      fill={fill}
      role="img"
      aria-label={recording ? "CoMinutes recording" : "CoMinutes"}
      data-component="cominutes-tray-icon"
      data-recording={recording ? "true" : "false"}
      data-theme={theme}
      className={className}
    >
      {DITTO_MARK_PATHS.map((d, index) => (
        <path key={index} d={d} />
      ))}
      {recording && (
        <circle
          data-slot="recording-dot"
          cx="55"
          cy="54"
          r="7"
          fill={DITTO_APP_ICON_COLORS.recordingDot}
        />
      )}
    </svg>
  );
}
