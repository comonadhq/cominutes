import { useEffect, useState } from "react";
import type { WireRecordingPolicy } from "@cominutes/contracts";
import {
  ActionButton,
  DesignTokens,
  ProviderSelector,
  SlideOverDrawer,
  agentSecretProps,
  resolvePalette,
  type ColorMode,
} from "@cominutes/ui";
import type { CredentialSummary } from "../../credentials/store";
import {
  CLOUD_PROVIDER_IDS,
  parseBuiltInProviderId,
  type CloudProviderId,
  type DesktopProviderRouting,
  type DesktopProviderRoutingInput,
} from "../../shared-constants";
import type { DesktopProviderInfo } from "../../worker-engine";
import { toProviderOptions } from "../view-models";

export type ProviderSettingsDrawerProps = {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly activePolicy: WireRecordingPolicy;
  readonly providers: readonly DesktopProviderInfo[];
  readonly routing: DesktopProviderRouting;
  readonly credentialStatuses: readonly CredentialSummary[];
  readonly onSaveRouting: (
    next: DesktopProviderRoutingInput,
  ) => Promise<string | undefined>;
  readonly onSetCredential: (
    providerId: CloudProviderId,
    secret: string,
  ) => Promise<string | undefined>;
  readonly onClearCredential: (
    providerId: CloudProviderId,
  ) => Promise<string | undefined>;
  readonly mode: ColorMode;
};

export function ProviderSettingsDrawer({
  open,
  onOpenChange,
  activePolicy,
  providers,
  routing,
  credentialStatuses,
  onSaveRouting,
  onSetCredential,
  onClearCredential,
  mode,
}: ProviderSettingsDrawerProps) {
  const palette = resolvePalette(mode);
  const [draft, setDraft] = useState<DesktopProviderRoutingInput>({
    audioProviderId: routing.audioProviderId,
    audioModelId: routing.audioModelId,
    textProviderId: routing.textProviderId,
    textModelId: routing.textModelId,
    ollamaEndpoint: routing.ollamaEndpoint,
    mlxEndpoint: routing.mlxEndpoint,
    llamaCppEndpoint: routing.llamaCppEndpoint,
    openAiCompatibleBaseUrl: routing.openAiCompatibleBaseUrl,
  });
  const [selectedCredProvider, setSelectedCredProvider] =
    useState<CloudProviderId>("cloud:openai");
  const [secretInput, setSecretInput] = useState("");
  const [feedback, setFeedback] = useState<string | undefined>(undefined);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setDraft({
      audioProviderId: routing.audioProviderId,
      audioModelId: routing.audioModelId,
      textProviderId: routing.textProviderId,
      textModelId: routing.textModelId,
      ollamaEndpoint: routing.ollamaEndpoint,
      mlxEndpoint: routing.mlxEndpoint,
      llamaCppEndpoint: routing.llamaCppEndpoint,
      openAiCompatibleBaseUrl: routing.openAiCompatibleBaseUrl,
    });
  }, [routing]);

  const providerOptions = toProviderOptions(providers);
  const statusByProvider = new Map<CloudProviderId, CredentialSummary>();
  for (const item of credentialStatuses) {
    statusByProvider.set(item.providerId, item);
  }

  const commitRouting = async (
    next: DesktopProviderRoutingInput,
  ): Promise<void> => {
    setSaving(true);
    const errorMsg = await onSaveRouting(next);
    setSaving(false);
    setFeedback(
      errorMsg !== undefined ? errorMsg : "Provider routing saved to vault.",
    );
  };

  const handleAudioProviderSelect = (providerId: string): void => {
    const parsed = parseBuiltInProviderId(providerId);
    if (parsed === undefined) return;
    const descriptor = providers.find((item) => item.id === parsed);
    const next: DesktopProviderRoutingInput = {
      ...draft,
      audioProviderId: parsed,
      audioModelId: descriptor?.defaultModel ?? draft.audioModelId,
    };
    setDraft(next);
    void commitRouting(next);
  };

  const handleTextProviderSelect = (providerId: string): void => {
    const parsed = parseBuiltInProviderId(providerId);
    if (parsed === undefined) return;
    const descriptor = providers.find((item) => item.id === parsed);
    const next: DesktopProviderRoutingInput = {
      ...draft,
      textProviderId: parsed,
      textModelId: descriptor?.defaultModel ?? draft.textModelId,
    };
    setDraft(next);
    void commitRouting(next);
  };

  const handleStoreSecret = async (): Promise<void> => {
    const trimmed = secretInput.trim();
    if (trimmed.length === 0) {
      setFeedback("Enter an API key before saving to OS safeStorage.");
      return;
    }
    setSaving(true);
    const errorMsg = await onSetCredential(selectedCredProvider, trimmed);
    setSaving(false);
    setSecretInput("");
    setFeedback(
      errorMsg !== undefined
        ? errorMsg
        : `Encrypted key saved in safeStorage for ${selectedCredProvider}.`,
    );
  };

  const handleClearSecret = async (
    providerId: CloudProviderId,
  ): Promise<void> => {
    setSaving(true);
    const errorMsg = await onClearCredential(providerId);
    setSaving(false);
    setFeedback(
      errorMsg !== undefined
        ? errorMsg
        : `Cleared stored key for ${providerId}.`,
    );
  };

  return (
    <SlideOverDrawer
      open={open}
      onOpenChange={onOpenChange}
      title="Providers & Local Inference"
      description="Local zero-Python engines run offline by default. Opt-in cloud providers require CloudAllowed policy and OS safeStorage keys."
      side="right"
      mode={mode}
      footer={
        <div className="flex w-full items-center justify-between gap-2">
          <span
            data-slot="provider-feedback"
            style={{ color: palette.textSecondary }}
            className="truncate text-xs"
          >
            {feedback ?? "Secrets stay encrypted in main process."}
          </span>
          <ActionButton
            risk="safe"
            aria-label="Save Provider Routing"
            disabled={saving}
            onClick={() => {
              void commitRouting(draft);
            }}
            style={{
              backgroundColor: palette.interactive.primaryBg,
              color: palette.interactive.primaryFg,
              borderRadius: `${DesignTokens.radii.sm}px`,
            }}
            className="shrink-0 cursor-pointer px-3 py-1.5 text-xs font-medium disabled:opacity-50"
          >
            {saving ? "Saving..." : "Save Routing"}
          </ActionButton>
        </div>
      }
    >
      <div className="flex flex-col gap-5">
        <section className="flex flex-col gap-3">
          <ProviderSelector
            stage="audio"
            label="Speech Engine (Audio)"
            stagePolicy={activePolicy.inference.audio}
            selectedProviderId={draft.audioProviderId}
            onSelectProvider={handleAudioProviderSelect}
            providers={providerOptions}
            mode={mode}
          />
          <label className="flex flex-col gap-1">
            <span
              style={{ color: palette.textMuted }}
              className="text-[11px] font-medium"
            >
              Audio Model ID
            </span>
            <input
              aria-label="Audio model identifier"
              value={draft.audioModelId}
              onChange={(event) =>
                setDraft({ ...draft, audioModelId: event.currentTarget.value })
              }
              style={{
                backgroundColor: palette.canvas,
                border: `1px solid ${palette.border}`,
                borderRadius: `${DesignTokens.radii.sm}px`,
                color: palette.textPrimary,
                fontFamily: DesignTokens.typography.fontFamily.mono,
              }}
              className="w-full px-2.5 py-1.5 text-xs outline-none focus:border-indigo-500"
            />
          </label>
        </section>

        <section
          style={{ borderTop: `1px solid ${palette.border}` }}
          className="flex flex-col gap-3 pt-4"
        >
          <ProviderSelector
            stage="text"
            label="Minutes LLM Provider (Text)"
            stagePolicy={activePolicy.inference.text}
            selectedProviderId={draft.textProviderId}
            onSelectProvider={handleTextProviderSelect}
            providers={providerOptions}
            mode={mode}
          />
          <label className="flex flex-col gap-1">
            <span
              style={{ color: palette.textMuted }}
              className="text-[11px] font-medium"
            >
              Text Model ID
            </span>
            <input
              aria-label="Text model identifier"
              value={draft.textModelId}
              onChange={(event) =>
                setDraft({ ...draft, textModelId: event.currentTarget.value })
              }
              style={{
                backgroundColor: palette.canvas,
                border: `1px solid ${palette.border}`,
                borderRadius: `${DesignTokens.radii.sm}px`,
                color: palette.textPrimary,
                fontFamily: DesignTokens.typography.fontFamily.mono,
              }}
              className="w-full px-2.5 py-1.5 text-xs outline-none focus:border-indigo-500"
            />
          </label>
        </section>

        <section
          style={{ borderTop: `1px solid ${palette.border}` }}
          className="flex flex-col gap-2.5 pt-4"
        >
          <h3
            style={{ color: palette.textMuted }}
            className="text-[11px] font-medium uppercase tracking-wider"
          >
            Local Loopback &amp; Custom Endpoints
          </h3>

          <label className="flex flex-col gap-1">
            <span style={{ color: palette.textSecondary }} className="text-xs">
              Ollama Loopback URL
            </span>
            <input
              aria-label="Ollama loopback endpoint"
              value={draft.ollamaEndpoint}
              onChange={(event) =>
                setDraft({
                  ...draft,
                  ollamaEndpoint: event.currentTarget.value,
                })
              }
              style={{
                backgroundColor: palette.canvas,
                border: `1px solid ${palette.border}`,
                borderRadius: `${DesignTokens.radii.sm}px`,
                color: palette.textPrimary,
                fontFamily: DesignTokens.typography.fontFamily.mono,
              }}
              className="w-full px-2.5 py-1.5 text-xs outline-none"
            />
          </label>

          <label className="flex flex-col gap-1">
            <span style={{ color: palette.textSecondary }} className="text-xs">
              MLX Loopback URL
            </span>
            <input
              aria-label="MLX loopback endpoint"
              value={draft.mlxEndpoint}
              onChange={(event) =>
                setDraft({ ...draft, mlxEndpoint: event.currentTarget.value })
              }
              style={{
                backgroundColor: palette.canvas,
                border: `1px solid ${palette.border}`,
                borderRadius: `${DesignTokens.radii.sm}px`,
                color: palette.textPrimary,
                fontFamily: DesignTokens.typography.fontFamily.mono,
              }}
              className="w-full px-2.5 py-1.5 text-xs outline-none"
            />
          </label>

          <label className="flex flex-col gap-1">
            <span style={{ color: palette.textSecondary }} className="text-xs">
              Custom OpenAI-Compatible Base URL (HTTPS)
            </span>
            <input
              aria-label="Custom OpenAI compatible endpoint"
              value={draft.openAiCompatibleBaseUrl}
              onChange={(event) =>
                setDraft({
                  ...draft,
                  openAiCompatibleBaseUrl: event.currentTarget.value,
                })
              }
              style={{
                backgroundColor: palette.canvas,
                border: `1px solid ${palette.border}`,
                borderRadius: `${DesignTokens.radii.sm}px`,
                color: palette.textPrimary,
                fontFamily: DesignTokens.typography.fontFamily.mono,
              }}
              className="w-full px-2.5 py-1.5 text-xs outline-none"
            />
          </label>
        </section>

        <section
          style={{ borderTop: `1px solid ${palette.border}` }}
          className="flex flex-col gap-3 pt-4"
        >
          <div>
            <h3
              style={{ color: palette.textMuted }}
              className="text-[11px] font-medium uppercase tracking-wider"
            >
              Write-Only OS safeStorage API Keys
            </h3>
            <p
              style={{ color: palette.textMuted }}
              className="mt-0.5 text-[11px]"
            >
              Keys are encrypted by macOS Keychain via Electron safeStorage and
              are never readable from the renderer.
            </p>
          </div>

          <div className="flex flex-col gap-2">
            <select
              aria-label="Credential cloud provider"
              value={selectedCredProvider}
              onChange={(event) => {
                const candidate = event.currentTarget.value;
                for (const id of CLOUD_PROVIDER_IDS) {
                  if (id === candidate) {
                    setSelectedCredProvider(id);
                    break;
                  }
                }
              }}
              style={{
                backgroundColor: palette.canvas,
                border: `1px solid ${palette.border}`,
                borderRadius: `${DesignTokens.radii.sm}px`,
                color: palette.textPrimary,
              }}
              className="w-full px-2.5 py-1.5 text-xs outline-none"
            >
              {CLOUD_PROVIDER_IDS.map((id) => (
                <option key={id} value={id}>
                  {id}
                </option>
              ))}
            </select>

            <div className="flex items-center gap-2">
              <input
                type="password"
                aria-label="Cloud provider API key"
                autoComplete="off"
                placeholder="Paste write-only API key..."
                value={secretInput}
                onChange={(event) => setSecretInput(event.currentTarget.value)}
                {...agentSecretProps()}
                style={{
                  backgroundColor: palette.canvas,
                  border: `1px solid ${palette.border}`,
                  borderRadius: `${DesignTokens.radii.sm}px`,
                  color: palette.textPrimary,
                  fontFamily: DesignTokens.typography.fontFamily.mono,
                }}
                className="flex-1 px-2.5 py-1.5 text-xs outline-none focus:border-indigo-500"
              />
              <ActionButton
                risk="safe"
                aria-label="Store API Key"
                disabled={saving}
                onClick={() => {
                  void handleStoreSecret();
                }}
                style={{
                  backgroundColor: palette.elevated,
                  border: `1px solid ${palette.borderStrong}`,
                  color: palette.textPrimary,
                  borderRadius: `${DesignTokens.radii.sm}px`,
                }}
                className="cursor-pointer px-2.5 py-1.5 text-xs font-medium"
              >
                Store Key
              </ActionButton>
            </div>
          </div>

          <ul className="flex flex-col gap-1.5">
            {CLOUD_PROVIDER_IDS.map((id) => {
              const summary = statusByProvider.get(id);
              const configured = summary?.configured === true;
              return (
                <li
                  key={id}
                  style={{
                    backgroundColor: palette.elevated,
                    border: `1px solid ${palette.border}`,
                    borderRadius: `${DesignTokens.radii.sm}px`,
                  }}
                  className="flex items-center justify-between gap-2 px-2.5 py-1.5 text-xs"
                >
                  <span
                    style={{
                      fontFamily: DesignTokens.typography.fontFamily.mono,
                    }}
                    className="truncate text-[11px]"
                  >
                    {id}
                  </span>
                  <div className="flex items-center gap-2">
                    <span
                      style={{
                        color: configured
                          ? palette.accentText.localOnly
                          : palette.textMuted,
                      }}
                      className="text-[11px]"
                    >
                      {configured ? "Configured" : "Not set"}
                    </span>
                    {configured && (
                      <ActionButton
                        risk="destructive"
                        confirmMessage={`Clear encrypted API key for ${id}`}
                        aria-label={`Clear key for ${id}`}
                        onClick={() => {
                          void handleClearSecret(id);
                        }}
                        style={{
                          border: `1px solid ${palette.border}`,
                          color: palette.accentText.recording,
                          borderRadius: `${DesignTokens.radii.sm}px`,
                        }}
                        className="cursor-pointer px-2 py-0.5 text-[10px]"
                      >
                        Clear
                      </ActionButton>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </section>
      </div>
    </SlideOverDrawer>
  );
}
