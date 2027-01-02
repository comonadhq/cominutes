import type { WireRecordingPolicy } from "@cominutes/contracts";
import { AGENT_RISK_ATTR } from "../agent/index";
import { formatAudioOffsetMs } from "../format";
import { Button } from "../primitives/index";
import { DesignTokens, resolvePalette, type ColorMode } from "../tokens/index";
import { formatPolicySummary } from "./PrivacyPolicyPill";

export type HubConnectionState = "online" | "sleeping" | "offline";

export type CaptureState =
  | { readonly kind: "idle" }
  | { readonly kind: "recording"; readonly elapsedMs: number }
  | { readonly kind: "transcribing"; readonly progressPercent: number };

export type SystemStatusStripProps = {
  readonly hubState: HubConnectionState;
  readonly hubLabel?: string;
  readonly capture: CaptureState;
  readonly policy: WireRecordingPolicy;
  readonly pendingJobs: number;
  readonly onOpenCommandPalette?: () => void;
  readonly mode?: ColorMode;
};

function hubDotColor(state: HubConnectionState): string {
  switch (state) {
    case "online":
      return DesignTokens.accents.localOnly;
    case "sleeping":
      return DesignTokens.accents.hubMcpOnly;
    case "offline":
      return DesignTokens.accents.cloudMirror;
    default: {
      const exhaustive: never = state;
      return exhaustive;
    }
  }
}

function hubStatusLabel(state: HubConnectionState): string {
  switch (state) {
    case "online":
      return "Vault Hub Online";
    case "sleeping":
      return "Vault Hub Sleeping";
    case "offline":
      return "Vault Hub Offline";
    default: {
      const exhaustive: never = state;
      return exhaustive;
    }
  }
}

function renderCaptureBadge(
  capture: CaptureState,
  textMuted: string,
  recordingText: string,
  citationText: string,
) {
  switch (capture.kind) {
    case "idle":
      return (
        <span style={{ color: textMuted }} className="text-xs">
          Idle
        </span>
      );
    case "recording":
      return (
        <span
          style={{
            color: recordingText,
            fontFamily: DesignTokens.typography.fontFamily.mono,
            fontVariantNumeric:
              DesignTokens.typography.fontVariantNumeric.tabular,
          }}
          className="inline-flex items-center gap-1.5 text-xs font-medium"
        >
          <span
            style={{ backgroundColor: DesignTokens.accents.recording }}
            className="inline-block h-2 w-2 rounded-full"
          />
          REC {formatAudioOffsetMs(capture.elapsedMs)}
        </span>
      );
    case "transcribing":
      return (
        <span
          style={{
            color: citationText,
            fontFamily: DesignTokens.typography.fontFamily.mono,
            fontVariantNumeric:
              DesignTokens.typography.fontVariantNumeric.tabular,
          }}
          className="inline-flex items-center gap-1.5 text-xs font-medium"
        >
          Transcribing{" "}
          {Math.min(100, Math.max(0, Math.round(capture.progressPercent)))}%
        </span>
      );
    default: {
      const exhaustive: never = capture;
      return exhaustive;
    }
  }
}

export function SystemStatusStrip({
  hubState,
  hubLabel,
  capture,
  policy,
  pendingJobs,
  onOpenCommandPalette,
  mode = "dark",
}: SystemStatusStripProps) {
  const palette = resolvePalette(mode);
  const policySummary = formatPolicySummary(policy);

  return (
    <div
      data-component="system-status-strip"
      data-hub-state={hubState}
      data-capture-state={capture.kind}
      data-theme={mode}
      role="status"
      aria-label="CoMinutes system status"
      style={{
        backgroundColor: palette.canvas,
        borderTop: `1px solid ${palette.border}`,
        color: palette.textSecondary,
        fontFamily: DesignTokens.typography.fontFamily.sans,
      }}
      className="flex flex-wrap items-center justify-between gap-3 px-4 py-2 text-xs"
    >
      <div className="flex items-center gap-4">
        <span className="inline-flex items-center gap-1.5">
          <span
            style={{ backgroundColor: hubDotColor(hubState) }}
            className="inline-block h-2 w-2 rounded-full"
          />
          <span>{hubLabel ?? hubStatusLabel(hubState)}</span>
        </span>

        <span
          style={{ backgroundColor: palette.border }}
          className="h-3 w-px"
        />

        {renderCaptureBadge(
          capture,
          palette.textMuted,
          palette.accentText.recording,
          palette.accentText.citation,
        )}

        <span
          style={{ backgroundColor: palette.border }}
          className="h-3 w-px"
        />

        <span
          style={{
            fontFamily: DesignTokens.typography.fontFamily.mono,
            fontVariantNumeric:
              DesignTokens.typography.fontVariantNumeric.tabular,
          }}
        >
          Queue: {Math.max(0, pendingJobs)}
        </span>
      </div>

      <div className="flex items-center gap-3">
        <span
          data-slot="policy-summary"
          aria-label={policySummary.ariaLabel}
          className="inline-flex items-center gap-1.5"
        >
          <span
            style={{ backgroundColor: policySummary.accentColor }}
            className="inline-block h-2 w-2 rounded-full"
          />
          <span>{policySummary.visibleLabel}</span>
        </span>

        {onOpenCommandPalette !== undefined && (
          <Button
            aria-label="Open command palette"
            {...{ [AGENT_RISK_ATTR]: "safe" }}
            onClick={onOpenCommandPalette}
            style={{
              backgroundColor: palette.elevated,
              border: `1px solid ${palette.border}`,
              color: palette.textSecondary,
              fontFamily: DesignTokens.typography.fontFamily.mono,
            }}
            className="cursor-pointer rounded px-2 py-0.5 text-[11px]"
          >
            ⌘K
          </Button>
        )}
      </div>
    </div>
  );
}
