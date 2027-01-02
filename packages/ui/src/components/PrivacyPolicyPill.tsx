import {
  WIRE_MCP_VISIBILITIES,
  type WireRecordingPolicy,
  type WireStageInferencePolicy,
  type WireVisibility,
} from "@cominutes/contracts";
import { AGENT_RISK_ATTR, agentRiskProps } from "../agent/index";
import {
  Popover,
  PopoverContent,
  PopoverDescription,
  PopoverTitle,
  PopoverTrigger,
  Radio,
  RadioGroup,
  RadioIndicator,
  Switch,
  SwitchThumb,
} from "../primitives/index";
import {
  accentForInferencePolicy,
  accentForVisibility,
  DesignTokens,
  resolvePalette,
  type ColorMode,
} from "../tokens/index";

export type VisibilityTierInfo = {
  readonly tier: WireVisibility;
  readonly shortLabel: string;
  readonly summary: string;
};

export function describeVisibilityTier(
  visibility: WireVisibility,
): VisibilityTierInfo {
  switch (visibility) {
    case "LocalOnly":
      return {
        tier: "LocalOnly",
        shortLabel: "LocalOnly",
        summary:
          "Stays strictly on owner devices and the self-hosted Vault Hub. Never served to MCP or mirrored.",
      };
    case "HubMcpOnly":
      return {
        tier: "HubMcpOnly",
        shortLabel: "HubMcpOnly",
        summary:
          "Served over local Hub MCP and Mode 1 tunnel under scoped tokens. Never enters a Mode 2 cloud mirror.",
      };
    case "CloudMirrorEncrypted":
      return {
        tier: "CloudMirrorEncrypted",
        shortLabel: "CloudMirrorEncrypted",
        summary:
          "Client-side encrypted Mode 2 copy for owner devices and a local-decrypting MCP proxy.",
      };
    case "CloudMirrorPlaintext":
      return {
        tier: "CloudMirrorPlaintext",
        shortLabel: "CloudMirrorPlaintext",
        summary:
          "Explicit plaintext Mode 2 copy so remote AI clients can read derived text while the Vault Hub sleeps.",
      };
    default: {
      const exhaustive: never = visibility;
      return exhaustive;
    }
  }
}

function visibilityRank(visibility: WireVisibility): number {
  switch (visibility) {
    case "LocalOnly":
      return 0;
    case "HubMcpOnly":
      return 1;
    case "CloudMirrorEncrypted":
      return 2;
    case "CloudMirrorPlaintext":
      return 3;
    default: {
      const exhaustive: never = visibility;
      return exhaustive;
    }
  }
}

function stageRank(policy: WireStageInferencePolicy): number {
  switch (policy) {
    case "LocalOnly":
      return 0;
    case "CloudAllowed":
      return 1;
    default: {
      const exhaustive: never = policy;
      return exhaustive;
    }
  }
}

export function isPolicyLoweringTransition(
  previous: WireRecordingPolicy,
  next: WireRecordingPolicy,
): boolean {
  return (
    stageRank(next.inference.audio) > stageRank(previous.inference.audio) ||
    stageRank(next.inference.text) > stageRank(previous.inference.text) ||
    visibilityRank(next.visibility) > visibilityRank(previous.visibility)
  );
}

export type PolicySummaryDisplay = {
  readonly visibleLabel: string;
  readonly ariaLabel: string;
  readonly accentColor: string;
};

export function formatPolicySummary(
  policy: WireRecordingPolicy,
): PolicySummaryDisplay {
  const hasCloudInference =
    policy.inference.audio === "CloudAllowed" ||
    policy.inference.text === "CloudAllowed";
  const accentColor = hasCloudInference
    ? DesignTokens.accents.cloudMirror
    : accentForVisibility(policy.visibility);
  return {
    visibleLabel: `Visibility: ${policy.visibility} · Audio: ${policy.inference.audio} · Text: ${policy.inference.text}`,
    ariaLabel: `Privacy policy: Visibility: ${policy.visibility}, Audio: ${policy.inference.audio}, Text: ${policy.inference.text}`,
    accentColor,
  };
}

export type PrivacyPolicyPillProps = {
  readonly policy: WireRecordingPolicy;
  readonly onPolicyChange: (next: WireRecordingPolicy) => void;
  readonly defaultOpen?: boolean;
  readonly inlinePopover?: boolean;
  readonly mode?: ColorMode;
};

export function PrivacyPolicyPill({
  policy,
  onPolicyChange,
  defaultOpen = false,
  inlinePopover = true,
  mode = "dark",
}: PrivacyPolicyPillProps) {
  const palette = resolvePalette(mode);
  const policySummary = formatPolicySummary(policy);

  const handleAudioToggle = (checked: boolean) => {
    const nextAudio: WireStageInferencePolicy = checked
      ? "CloudAllowed"
      : "LocalOnly";
    onPolicyChange({
      inference: {
        audio: nextAudio,
        text: policy.inference.text,
      },
      visibility: policy.visibility,
    });
  };

  const handleTextToggle = (checked: boolean) => {
    const nextText: WireStageInferencePolicy = checked
      ? "CloudAllowed"
      : "LocalOnly";
    onPolicyChange({
      inference: {
        audio: policy.inference.audio,
        text: nextText,
      },
      visibility: policy.visibility,
    });
  };

  const handleVisibilityChange = (next: WireVisibility | null) => {
    if (next === null) return;
    onPolicyChange({
      inference: {
        audio: policy.inference.audio,
        text: policy.inference.text,
      },
      visibility: next,
    });
  };

  return (
    <div
      data-component="privacy-policy-pill"
      data-theme={mode}
      data-visibility={policy.visibility}
      data-audio-inference={policy.inference.audio}
      data-text-inference={policy.inference.text}
      style={{ fontFamily: DesignTokens.typography.fontFamily.sans }}
      className="relative inline-block"
    >
      <Popover defaultOpen={defaultOpen}>
        <PopoverTrigger
          aria-label={policySummary.ariaLabel}
          {...{ [AGENT_RISK_ATTR]: "safe" }}
          style={{
            backgroundColor: palette.elevated,
            border: `1px solid ${palette.borderStrong}`,
            color: palette.textPrimary,
          }}
          className="inline-flex cursor-pointer items-center gap-2 rounded-full px-3 py-1 text-xs font-medium"
        >
          <span
            style={{ backgroundColor: policySummary.accentColor }}
            className="inline-block h-2 w-2 rounded-full"
          />
          <span
            style={{
              fontFamily: DesignTokens.typography.fontFamily.mono,
            }}
            className="text-[11px]"
          >
            {policySummary.visibleLabel}
          </span>
        </PopoverTrigger>

        <PopoverContent
          inline={inlinePopover}
          style={{
            backgroundColor: palette.elevated,
            border: `1px solid ${palette.borderStrong}`,
            borderRadius: `${DesignTokens.radii.lg}px`,
            color: palette.textPrimary,
          }}
          className="mt-2 w-96 p-4 shadow-2xl"
        >
          <PopoverTitle className="text-sm font-semibold">
            Recording Privacy &amp; Inference Policy
          </PopoverTitle>
          <PopoverDescription
            style={{ color: palette.textSecondary }}
            className="mt-1 text-xs leading-relaxed"
          >
            InferencePolicy and McpVisibility are orthogonal: changing one never
            silently alters the other.
          </PopoverDescription>

          <div
            style={{ borderTop: `1px solid ${palette.border}` }}
            className="mt-3 pt-3"
          >
            <div
              style={{ color: palette.textMuted }}
              className="mb-2 text-[11px] font-medium uppercase tracking-wider"
            >
              InferencePolicy (Where AI runs)
            </div>

            <div className="flex flex-col gap-2.5">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <div className="text-xs font-medium">
                    Cloud Audio Inference
                  </div>
                  <div
                    style={{ color: palette.textMuted }}
                    className="text-[11px]"
                  >
                    {policy.inference.audio === "LocalOnly"
                      ? "Audio stays strictly local (whisper.cpp / WhisperKit)"
                      : "Audio may be sent to an opt-in cloud speech provider"}
                  </div>
                </div>
                <Switch
                  aria-label="Cloud Audio Inference"
                  checked={policy.inference.audio === "CloudAllowed"}
                  onCheckedChange={handleAudioToggle}
                  {...agentRiskProps(
                    "policy-lowering",
                    "Allow raw audio to leave local devices for cloud transcription",
                  )}
                  style={{
                    backgroundColor: accentForInferencePolicy(
                      policy.inference.audio,
                    ),
                  }}
                  className="relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full p-0.5"
                >
                  <SwitchThumb className="block h-4 w-4 rounded-full bg-white transition-transform data-[checked]:translate-x-4" />
                </Switch>
              </div>

              <div className="flex items-center justify-between gap-3">
                <div>
                  <div className="text-xs font-medium">
                    Cloud Text Inference
                  </div>
                  <div
                    style={{ color: palette.textMuted }}
                    className="text-[11px]"
                  >
                    {policy.inference.text === "LocalOnly"
                      ? "Transcript text stays local (Ollama / MLX)"
                      : "Derived text may run on an opt-in cloud LLM for Minutes"}
                  </div>
                </div>
                <Switch
                  aria-label="Cloud Text Inference"
                  checked={policy.inference.text === "CloudAllowed"}
                  onCheckedChange={handleTextToggle}
                  {...agentRiskProps(
                    "policy-lowering",
                    "Allow derived transcript text to run on cloud LLM providers",
                  )}
                  style={{
                    backgroundColor: accentForInferencePolicy(
                      policy.inference.text,
                    ),
                  }}
                  className="relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full p-0.5"
                >
                  <SwitchThumb className="block h-4 w-4 rounded-full bg-white transition-transform data-[checked]:translate-x-4" />
                </Switch>
              </div>
            </div>
          </div>

          <div
            style={{ borderTop: `1px solid ${palette.border}` }}
            className="mt-3 pt-3"
          >
            <div
              style={{ color: palette.textMuted }}
              className="mb-2 text-[11px] font-medium uppercase tracking-wider"
            >
              McpVisibility (Who may read derived content)
            </div>

            <RadioGroup<WireVisibility>
              aria-label="McpVisibility"
              value={policy.visibility}
              onValueChange={handleVisibilityChange}
              {...agentRiskProps(
                "policy-lowering",
                "Change McpVisibility tier for this recording",
              )}
              className="flex flex-col gap-1.5"
            >
              {WIRE_MCP_VISIBILITIES.map((tier) => {
                const info = describeVisibilityTier(tier);
                const tierColor = accentForVisibility(tier);
                return (
                  <Radio
                    key={tier}
                    value={tier}
                    style={{
                      backgroundColor:
                        policy.visibility === tier
                          ? palette.surface
                          : "transparent",
                      border: `1px solid ${
                        policy.visibility === tier
                          ? palette.borderStrong
                          : palette.border
                      }`,
                      borderRadius: `${DesignTokens.radii.sm}px`,
                    }}
                    className="flex cursor-pointer items-start gap-2.5 p-2 text-left"
                  >
                    <RadioIndicator
                      keepMounted
                      style={{
                        borderColor: tierColor,
                        backgroundColor:
                          policy.visibility === tier
                            ? tierColor
                            : "transparent",
                      }}
                      className="mt-0.5 inline-block h-3 w-3 shrink-0 rounded-full border"
                    />
                    <span className="flex-1">
                      <span className="block text-xs font-medium">
                        {info.shortLabel}
                      </span>
                      <span
                        style={{ color: palette.textMuted }}
                        className="block text-[11px] leading-snug"
                      >
                        {info.summary}
                      </span>
                    </span>
                  </Radio>
                );
              })}
            </RadioGroup>
          </div>
        </PopoverContent>
      </Popover>
    </div>
  );
}
