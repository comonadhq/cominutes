import { useMemo } from "react";
import type { WireStageInferencePolicy } from "@cominutes/contracts";
import { AGENT_RISK_ATTR, agentRiskProps } from "../agent/index";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectGroupLabel,
  SelectItem,
  SelectItemIndicator,
  SelectItemText,
  SelectLabel,
  SelectList,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "../primitives/index";
import {
  accentTextForInferencePolicy,
  DesignTokens,
  resolvePalette,
  type ColorMode,
} from "../tokens/index";

export type ProviderLocality = "local" | "cloud";

export type ProviderStage = "audio" | "text";

export type ProviderOption = {
  readonly id: string;
  readonly name: string;
  readonly locality: ProviderLocality;
  readonly stages: readonly ProviderStage[];
  readonly retentionNote: string;
};

export const DEFAULT_PROVIDER_CATALOG: readonly ProviderOption[] =
  Object.freeze([
    Object.freeze({
      id: "local:whisper.cpp",
      name: "whisper.cpp (Zero-Python Local)",
      locality: "local" as const,
      stages: ["audio"] as const,
      retentionNote:
        "Runs offline on your device; audio never leaves the vault.",
    }),
    Object.freeze({
      id: "local:whisperkit",
      name: "WhisperKit (Apple Silicon Local)",
      locality: "local" as const,
      stages: ["audio"] as const,
      retentionNote: "Runs offline via Core ML; zero external retention.",
    }),
    Object.freeze({
      id: "local:sherpa-onnx",
      name: "sherpa-onnx (Local Diarization / ASR)",
      locality: "local" as const,
      stages: ["audio"] as const,
      retentionNote: "Runs offline via ONNX Runtime; zero external retention.",
    }),
    Object.freeze({
      id: "local:ollama",
      name: "Ollama (Local LLM)",
      locality: "local" as const,
      stages: ["text"] as const,
      retentionNote:
        "Runs locally on loopback; transcript text stays on device.",
    }),
    Object.freeze({
      id: "local:mlx",
      name: "MLX (Apple Silicon Local LLM)",
      locality: "local" as const,
      stages: ["text"] as const,
      retentionNote: "Runs locally on Apple Silicon; zero external retention.",
    }),
    Object.freeze({
      id: "cloud:openai",
      name: "OpenAI",
      locality: "cloud" as const,
      stages: ["audio", "text"] as const,
      retentionNote:
        "Opt-in cloud API; subject to OpenAI API retention settings.",
    }),
    Object.freeze({
      id: "cloud:anthropic",
      name: "Anthropic",
      locality: "cloud" as const,
      stages: ["text"] as const,
      retentionNote:
        "Opt-in cloud API; subject to Anthropic API retention policy.",
    }),
    Object.freeze({
      id: "cloud:xai",
      name: "xAI",
      locality: "cloud" as const,
      stages: ["text"] as const,
      retentionNote: "Opt-in cloud API; requires CloudAllowed text policy.",
    }),
    Object.freeze({
      id: "cloud:google",
      name: "Google Gemini",
      locality: "cloud" as const,
      stages: ["audio", "text"] as const,
      retentionNote: "Opt-in cloud API; requires CloudAllowed stage policy.",
    }),
    Object.freeze({
      id: "cloud:openrouter",
      name: "OpenRouter",
      locality: "cloud" as const,
      stages: ["text"] as const,
      retentionNote:
        "Opt-in routed cloud API; inspect provider retention flags.",
    }),
    Object.freeze({
      id: "cloud:vercel-ai-gateway",
      name: "Vercel AI Gateway",
      locality: "cloud" as const,
      stages: ["text"] as const,
      retentionNote:
        "Opt-in gateway routing; requires CloudAllowed text policy.",
    }),
    Object.freeze({
      id: "cloud:custom-openai-compatible",
      name: "Custom OpenAI-Compatible Endpoint",
      locality: "cloud" as const,
      stages: ["audio", "text"] as const,
      retentionNote:
        "User-configured remote endpoint; verify endpoint retention.",
    }),
  ]);

export function isProviderBlockedByPolicy(
  provider: ProviderOption,
  stagePolicy: WireStageInferencePolicy,
): boolean {
  if (provider.locality === "local") return false;
  switch (stagePolicy) {
    case "LocalOnly":
      return true;
    case "CloudAllowed":
      return false;
    default: {
      const exhaustive: never = stagePolicy;
      return exhaustive;
    }
  }
}

export type ProviderSelectorProps = {
  readonly stage: ProviderStage;
  readonly stagePolicy: WireStageInferencePolicy;
  readonly selectedProviderId: string | null;
  readonly onSelectProvider: (providerId: string) => void;
  readonly providers?: readonly ProviderOption[];
  readonly label?: string;
  readonly mode?: ColorMode;
};

export function ProviderSelector({
  stage,
  stagePolicy,
  selectedProviderId,
  onSelectProvider,
  providers = DEFAULT_PROVIDER_CATALOG,
  label,
  mode = "dark",
}: ProviderSelectorProps) {
  const palette = resolvePalette(mode);
  const stageProviders = useMemo(
    () => providers.filter((provider) => provider.stages.includes(stage)),
    [providers, stage],
  );
  const localProviders = useMemo(
    () => stageProviders.filter((provider) => provider.locality === "local"),
    [stageProviders],
  );
  const cloudProviders = useMemo(
    () => stageProviders.filter((provider) => provider.locality === "cloud"),
    [stageProviders],
  );

  const selectedProvider = useMemo(
    () =>
      stageProviders.find((provider) => provider.id === selectedProviderId) ??
      null,
    [selectedProviderId, stageProviders],
  );

  const isCloudBlocked = stagePolicy === "LocalOnly";
  const resolvedLabel =
    label ?? (stage === "audio" ? "Speech Engine" : "Minutes LLM Provider");

  return (
    <div
      data-component="provider-selector"
      data-stage={stage}
      data-stage-policy={stagePolicy}
      data-cloud-blocked={isCloudBlocked ? "true" : "false"}
      data-theme={mode}
      style={{
        color: palette.textPrimary,
        fontFamily: DesignTokens.typography.fontFamily.sans,
      }}
      className="flex flex-col gap-1.5"
    >
      <Select<string>
        value={selectedProviderId}
        onValueChange={(next) => {
          if (next === null) return;
          const matched = stageProviders.find((item) => item.id === next);
          if (
            matched !== undefined &&
            !isProviderBlockedByPolicy(matched, stagePolicy)
          ) {
            onSelectProvider(next);
          }
        }}
      >
        <div className="flex items-center justify-between gap-2">
          <SelectLabel
            style={{ color: palette.textSecondary }}
            className="text-xs font-medium"
          >
            {resolvedLabel}
          </SelectLabel>
          <span
            style={{
              color: accentTextForInferencePolicy(stagePolicy, mode),
              fontFamily: DesignTokens.typography.fontFamily.mono,
            }}
            className="text-[11px]"
          >
            {stagePolicy}
          </span>
        </div>

        <SelectTrigger
          aria-label={resolvedLabel}
          style={{
            backgroundColor: palette.surface,
            border: `1px solid ${palette.borderStrong}`,
            borderRadius: `${DesignTokens.radii.sm}px`,
            color: palette.textPrimary,
          }}
          className="flex w-full cursor-pointer items-center justify-between px-3 py-2 text-left text-sm"
        >
          <SelectValue placeholder="Choose provider..." />
          <span style={{ color: palette.textMuted }} className="text-xs">
            ▾
          </span>
        </SelectTrigger>

        <SelectContent
          style={{
            backgroundColor: palette.elevated,
            border: `1px solid ${palette.borderStrong}`,
            borderRadius: `${DesignTokens.radii.md}px`,
            color: palette.textPrimary,
          }}
          className="mt-1 max-h-80 w-full min-w-72 overflow-y-auto p-1.5 shadow-2xl"
        >
          <SelectList>
            <SelectGroup>
              <SelectGroupLabel
                style={{ color: palette.accentText.localOnly }}
                className="px-2 py-1 text-[11px] font-medium uppercase tracking-wider"
              >
                Local Zero-Python Engines
              </SelectGroupLabel>
              {localProviders.map((provider) => (
                <SelectItem
                  key={provider.id}
                  value={provider.id}
                  label={provider.name}
                  {...{ [AGENT_RISK_ATTR]: "safe" }}
                  className="flex cursor-pointer items-center justify-between rounded px-2.5 py-1.5 text-sm data-[highlighted]:bg-white/5"
                >
                  <div>
                    <SelectItemText className="block font-medium">
                      {provider.name}
                    </SelectItemText>
                    <span
                      style={{ color: palette.textMuted }}
                      className="block text-[11px]"
                    >
                      {provider.retentionNote}
                    </span>
                  </div>
                  <SelectItemIndicator className="text-xs">
                    ✓
                  </SelectItemIndicator>
                </SelectItem>
              ))}
            </SelectGroup>

            <SelectSeparator
              style={{ backgroundColor: palette.border }}
              className="my-1.5 h-px"
            />

            <SelectGroup>
              <SelectGroupLabel
                style={{
                  color: isCloudBlocked
                    ? palette.textMuted
                    : palette.accentText.cloudMirror,
                }}
                className="px-2 py-1 text-[11px] font-medium uppercase tracking-wider"
              >
                {isCloudBlocked
                  ? "Opt-in Cloud Providers (Blocked by LocalOnly)"
                  : "Opt-in Cloud Providers"}
              </SelectGroupLabel>
              {cloudProviders.map((provider) => {
                const blocked = isProviderBlockedByPolicy(
                  provider,
                  stagePolicy,
                );
                return (
                  <SelectItem
                    key={provider.id}
                    value={provider.id}
                    label={provider.name}
                    disabled={blocked}
                    {...agentRiskProps(
                      "policy-lowering",
                      `Route ${stage} inference to opt-in cloud provider ${provider.name}`,
                    )}
                    className="flex cursor-pointer items-center justify-between rounded px-2.5 py-1.5 text-sm data-[disabled]:cursor-not-allowed data-[disabled]:opacity-40 data-[highlighted]:bg-white/5"
                  >
                    <div>
                      <SelectItemText className="block font-medium">
                        {provider.name}
                      </SelectItemText>
                      <span
                        style={{ color: palette.textMuted }}
                        className="block text-[11px]"
                      >
                        {blocked
                          ? `Blocked by LocalOnly policy for ${stage} inference.`
                          : provider.retentionNote}
                      </span>
                    </div>
                    <SelectItemIndicator className="text-xs">
                      ✓
                    </SelectItemIndicator>
                  </SelectItem>
                );
              })}
            </SelectGroup>
          </SelectList>
        </SelectContent>
      </Select>

      {isCloudBlocked && (
        <p
          data-slot="local-only-notice"
          style={{ color: palette.textMuted }}
          className="text-xs"
        >
          Cloud {stage} providers are blocked while {stage} inference policy is{" "}
          <span style={{ color: palette.accentText.localOnly }}>LocalOnly</span>
          . Switch the recording policy to CloudAllowed to opt in.
        </p>
      )}

      {selectedProvider !== null && (
        <p style={{ color: palette.textMuted }} className="text-[11px]">
          {selectedProvider.retentionNote}
        </p>
      )}
    </div>
  );
}
