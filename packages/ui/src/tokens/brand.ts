export const DITTO_VIEW_BOX = "0 0 64 64" as const;

export const DITTO_MARK_PATHS = Object.freeze([
  "M8 32 A20 20 0 0 1 28 12 V32 A20 20 0 0 1 8 52 V44 L20 32Z",
  "M36 32 A20 20 0 0 1 56 12 V32 A20 20 0 0 1 36 52 V44 L48 32Z",
] as const);

export const DITTO_APP_ICON_COLORS = Object.freeze({
  obsidianTop: "#1E1E22",
  obsidianBottom: "#09090B",
  obsidianBorder: "rgba(255,255,255,0.12)",
  markDark: "#FAFAFA",
  markLight: "#09090B",
  recordingDot: "#EF4444",
} as const);
