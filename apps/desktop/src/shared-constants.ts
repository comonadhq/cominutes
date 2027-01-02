import type { BlobId } from "@cominutes/core";

export const MEDIA_PROTOCOL_SCHEME = "cominutes-media" as const;

export function buildMediaBlobUrl(blobId: BlobId): string {
  return `${MEDIA_PROTOCOL_SCHEME}://blob/${blobId}`;
}

export const CLOUD_PROVIDER_IDS = [
  "cloud:openai",
  "cloud:anthropic",
  "cloud:xai",
  "cloud:google",
  "cloud:openrouter",
  "cloud:vercel-ai-gateway",
  "cloud:openai-compatible",
  "cloud:openai-stt",
  "cloud:deepgram",
  "cloud:groq",
] as const;

export type CloudProviderId = (typeof CLOUD_PROVIDER_IDS)[number];

export const BUILT_IN_DESKTOP_PROVIDER_IDS = [
  "local:whisper-cpp",
  "local:whisperkit",
  "local:sherpa-onnx",
  "local:ollama",
  "local:mlx",
  "local:llama-cpp",
  ...CLOUD_PROVIDER_IDS,
] as const;

export type BuiltInDesktopProviderId =
  (typeof BUILT_IN_DESKTOP_PROVIDER_IDS)[number];

export const AUDIO_PROVIDER_IDS: ReadonlySet<string> = new Set([
  "local:whisper-cpp",
  "local:whisperkit",
  "local:sherpa-onnx",
  "cloud:openai-stt",
  "cloud:deepgram",
  "cloud:groq",
]);

export const TEXT_PROVIDER_IDS: ReadonlySet<string> = new Set([
  "local:ollama",
  "local:mlx",
  "local:llama-cpp",
  "cloud:openai",
  "cloud:anthropic",
  "cloud:xai",
  "cloud:google",
  "cloud:openrouter",
  "cloud:vercel-ai-gateway",
  "cloud:openai-compatible",
]);

export function parseBuiltInProviderId(
  value: unknown,
): BuiltInDesktopProviderId | undefined {
  if (typeof value !== "string") return undefined;
  for (const id of BUILT_IN_DESKTOP_PROVIDER_IDS) {
    if (id === value) return id;
  }
  return undefined;
}

export function isAudioProviderId(
  value: unknown,
): value is BuiltInDesktopProviderId {
  const parsed = parseBuiltInProviderId(value);
  return parsed !== undefined && AUDIO_PROVIDER_IDS.has(parsed);
}

export function isTextProviderId(
  value: unknown,
): value is BuiltInDesktopProviderId {
  const parsed = parseBuiltInProviderId(value);
  return parsed !== undefined && TEXT_PROVIDER_IDS.has(parsed);
}

export type DesktopProviderRouting = {
  readonly audioProviderId: BuiltInDesktopProviderId;
  readonly audioModelId: string;
  readonly textProviderId: BuiltInDesktopProviderId;
  readonly textModelId: string;
  readonly ollamaEndpoint: string;
  readonly mlxEndpoint: string;
  readonly llamaCppEndpoint: string;
  readonly openAiCompatibleBaseUrl: string;
  readonly updatedAtMs: number;
};

export type DesktopProviderRoutingInput = Omit<
  DesktopProviderRouting,
  "updatedAtMs"
>;

export const DEFAULT_DESKTOP_PROVIDER_ROUTING: DesktopProviderRouting = {
  audioProviderId: "local:whisper-cpp",
  audioModelId: "ggml-large-v3-turbo",
  textProviderId: "local:ollama",
  textModelId: "qwen2.5:14b",
  ollamaEndpoint: "http://127.0.0.1:11434",
  mlxEndpoint: "http://127.0.0.1:8080",
  llamaCppEndpoint: "http://127.0.0.1:8081",
  openAiCompatibleBaseUrl: "https://api.openai.com/v1",
  updatedAtMs: 0,
};

export const TERMINAL_CAPTURE_ERROR_CODES: ReadonlySet<string> = new Set([
  "io_error",
  "writer_overrun",
  "overrun",
  "unexpected_exit",
]);

export function isTerminalCaptureError(
  code: string,
  recoverable: boolean,
): boolean {
  return !recoverable || TERMINAL_CAPTURE_ERROR_CODES.has(code);
}

export function momentImageUrl(id: string): string {
  return `${MEDIA_PROTOCOL_SCHEME}://moment/${id}.png`;
}
