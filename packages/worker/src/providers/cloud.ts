import type { TrackRole } from "@cominutes/core";
import { Effect } from "effect";
import { validateCloudEndpoint } from "./endpoints";
import {
  ProviderExecutionError,
  isRecord,
  parseJsonUnknown,
  parseStrictIndexedEmbeddings,
  readFiniteNumber,
  readString,
  sortTranscriptSegments,
  type DispatchAuthorizer,
  type EmbedInput,
  type EmbedOutput,
  type HttpFetcher,
  type LlmGenerateInput,
  type LlmGenerateOutput,
  type LlmProvider,
  type SecretKeyRef,
  type SecretResolver,
  type SttProvider,
  type SttTranscribeInput,
  type SttTranscribeOutput,
  type TranscriptSegment,
  type WordTiming,
} from "./types";

export const OPENAI_STT_MODELS = [
  "whisper-1",
  "gpt-4o-transcribe",
  "gpt-4o-mini-transcribe",
] as const;

export const GROQ_STT_MODELS = [
  "whisper-large-v3-turbo",
  "whisper-large-v3",
  "distil-whisper-large-v3-en",
] as const;

export const DEEPGRAM_STT_MODELS = [
  "nova-3",
  "nova-2",
  "nova-2-general",
  "nova-2-meeting",
  "enhanced",
  "base",
  "whisper-large",
] as const;

const OPENAI_STT_MODEL_SET: ReadonlySet<string> = new Set(OPENAI_STT_MODELS);
const GROQ_STT_MODEL_SET: ReadonlySet<string> = new Set(GROQ_STT_MODELS);
const DEEPGRAM_STT_MODEL_SET: ReadonlySet<string> = new Set(
  DEEPGRAM_STT_MODELS,
);

export type CloudProviderBaseConfig = {
  readonly httpFetcher: HttpFetcher;
  readonly secretResolver: SecretResolver;
  readonly secretRef?: SecretKeyRef | undefined;
  readonly defaultModel?: string | undefined;
  readonly defaultEmbedModel?: string | undefined;
  readonly zeroRetention?: boolean | undefined;
};

export type OpenAiCompatibleCloudConfig = CloudProviderBaseConfig & {
  readonly baseUrl: string;
  readonly displayName?: string | undefined;
};

function resolveCloudSecret(
  providerId: string,
  secretResolver: SecretResolver,
  secretRef: SecretKeyRef | undefined,
  signal: AbortSignal | undefined,
): Effect.Effect<string, ProviderExecutionError> {
  if (signal?.aborted === true) {
    return Effect.fail(
      new ProviderExecutionError({
        providerId,
        code: "aborted",
        message: `Cloud request aborted before secret lookup for ${providerId}`,
      }),
    );
  }
  const ref: SecretKeyRef = secretRef ?? {
    providerId,
    keychainAccount: `${providerId}:api-key`,
  };
  return secretResolver.resolveSecret(ref, signal).pipe(
    Effect.flatMap((secret) => {
      if (signal?.aborted === true) {
        return Effect.fail(
          new ProviderExecutionError({
            providerId,
            code: "aborted",
            message: `Cloud request aborted after secret lookup for ${providerId}`,
          }),
        );
      }
      if (secret.trim().length === 0) {
        return Effect.fail(
          new ProviderExecutionError({
            providerId,
            code: "secret-missing",
            message: `Empty API key for ${providerId}`,
          }),
        );
      }
      return Effect.succeed(secret);
    }),
    Effect.mapError((error) => {
      if (error instanceof ProviderExecutionError) {
        return error;
      }
      if (error.reason === "aborted" || signal?.aborted === true) {
        return new ProviderExecutionError({
          providerId,
          code: "aborted",
          message: `Secret resolution aborted for ${providerId}`,
        });
      }
      return new ProviderExecutionError({
        providerId,
        code: "secret-missing",
        message: `Secret resolution failed for ${providerId}: ${error.reason}`,
      });
    }),
  );
}

function checkDispatchAllowed(
  providerId: string,
  signal: AbortSignal | undefined,
  authorizeBeforeDispatch: DispatchAuthorizer | undefined,
): Effect.Effect<void, ProviderExecutionError> {
  return Effect.gen(function* () {
    if (signal?.aborted === true) {
      return yield* Effect.fail(
        new ProviderExecutionError({
          providerId,
          code: "aborted",
          message: `Cloud dispatch aborted for ${providerId}`,
        }),
      );
    }
    if (authorizeBeforeDispatch !== undefined) {
      yield* authorizeBeforeDispatch();
    }
  });
}

function requireValidCloudEndpoint(
  rawUrl: string,
  providerId: string,
): Effect.Effect<string, ProviderExecutionError> {
  const validated = validateCloudEndpoint(rawUrl);
  if (!validated.ok) {
    return Effect.fail(
      new ProviderExecutionError({
        providerId,
        code: "invalid-endpoint",
        message: `Cloud provider ${providerId} rejected endpoint (${validated.error.reason})`,
      }),
    );
  }
  return Effect.succeed(validated.value);
}

function parseOpenAiChoiceText(
  payload: unknown,
  providerId: string,
): Effect.Effect<string, ProviderExecutionError> {
  if (!isRecord(payload)) {
    return Effect.fail(
      new ProviderExecutionError({
        providerId,
        code: "invalid-response",
        message: `Expected JSON object from ${providerId}`,
      }),
    );
  }
  const choices = payload["choices"];
  if (!Array.isArray(choices) || choices.length === 0) {
    return Effect.fail(
      new ProviderExecutionError({
        providerId,
        code: "invalid-response",
        message: `Missing choices in response from ${providerId}`,
      }),
    );
  }
  const first = choices[0];
  if (!isRecord(first) || !isRecord(first["message"])) {
    return Effect.fail(
      new ProviderExecutionError({
        providerId,
        code: "invalid-response",
        message: `Missing message object in response from ${providerId}`,
      }),
    );
  }
  const content = readString(first["message"], "content");
  if (content === undefined || content.trim().length === 0) {
    return Effect.fail(
      new ProviderExecutionError({
        providerId,
        code: "invalid-response",
        message: `Empty content in response from ${providerId}`,
      }),
    );
  }
  return Effect.succeed(content);
}

function createOpenAiStyleCloudLlm(options: {
  readonly id: string;
  readonly displayName: string;
  readonly baseUrl: string;
  readonly defaultModel: string;
  readonly defaultEmbedModel: string;
  readonly zeroRetention: boolean;
  readonly extraHeaders?: Readonly<Record<string, string>> | undefined;
  readonly config: CloudProviderBaseConfig;
}): LlmProvider {
  return {
    id: options.id,
    displayName: options.displayName,
    locality: "cloud",
    zeroRetention: options.config.zeroRetention ?? options.zeroRetention,
    supportsDiarisation: false,
    supportsStreaming: true,
    supportsSpeakerEmbeddings: false,
    stages: ["Minutes", "Embed"],
    defaultModel: options.config.defaultModel ?? options.defaultModel,
    generateText(
      input: LlmGenerateInput,
    ): Effect.Effect<LlmGenerateOutput, ProviderExecutionError> {
      return Effect.gen(function* () {
        const validBase = yield* requireValidCloudEndpoint(
          options.baseUrl,
          options.id,
        );
        const secret = yield* resolveCloudSecret(
          options.id,
          options.config.secretResolver,
          options.config.secretRef,
          input.signal,
        );
        yield* checkDispatchAllowed(
          options.id,
          input.signal,
          input.authorizeBeforeDispatch,
        );
        const modelId =
          input.modelId ?? options.config.defaultModel ?? options.defaultModel;
        const body = JSON.stringify({
          model: modelId,
          messages: [
            { role: "system", content: input.systemPrompt },
            { role: "user", content: input.userPrompt },
          ],
          max_tokens: input.maxTokens,
          temperature: input.temperature,
          response_format:
            input.responseFormat === "json"
              ? { type: "json_object" }
              : undefined,
        });
        const response = yield* Effect.tryPromise({
          try: () =>
            options.config.httpFetcher({
              url: `${validBase}/chat/completions`,
              method: "POST",
              headers: {
                "content-type": "application/json",
                authorization: `Bearer ${secret}`,
                ...options.extraHeaders,
              },
              body,
              signal: input.signal,
              timeoutMs: input.timeoutMs,
            }),
          catch: () =>
            new ProviderExecutionError({
              providerId: options.id,
              code: input.signal?.aborted === true ? "aborted" : "http-failed",
              message:
                input.signal?.aborted === true
                  ? `Cloud request aborted for ${options.id}`
                  : `Transport failure from ${options.id}`,
            }),
        });
        if (response.status < 200 || response.status >= 300) {
          return yield* Effect.fail(
            new ProviderExecutionError({
              providerId: options.id,
              code: "http-failed",
              message: `HTTP ${response.status} from ${options.id}`,
            }),
          );
        }
        const parsed = yield* parseJsonUnknown(response.bodyText, options.id);
        const text = yield* parseOpenAiChoiceText(parsed, options.id);
        return {
          providerId: options.id,
          modelId,
          locality: "cloud",
          text,
        };
      });
    },
    embed(
      input: EmbedInput,
    ): Effect.Effect<EmbedOutput, ProviderExecutionError> {
      return Effect.gen(function* () {
        if (input.texts.length === 0) {
          return yield* Effect.fail(
            new ProviderExecutionError({
              providerId: options.id,
              code: "invalid-input",
              message: "At least one text is required for embeddings",
            }),
          );
        }
        const validBase = yield* requireValidCloudEndpoint(
          options.baseUrl,
          options.id,
        );
        const secret = yield* resolveCloudSecret(
          options.id,
          options.config.secretResolver,
          options.config.secretRef,
          input.signal,
        );
        yield* checkDispatchAllowed(
          options.id,
          input.signal,
          input.authorizeBeforeDispatch,
        );
        const modelId =
          input.modelId ??
          options.config.defaultEmbedModel ??
          options.defaultEmbedModel;
        const response = yield* Effect.tryPromise({
          try: () =>
            options.config.httpFetcher({
              url: `${validBase}/embeddings`,
              method: "POST",
              headers: {
                "content-type": "application/json",
                authorization: `Bearer ${secret}`,
                ...options.extraHeaders,
              },
              body: JSON.stringify({ model: modelId, input: input.texts }),
              signal: input.signal,
              timeoutMs: input.timeoutMs,
            }),
          catch: () =>
            new ProviderExecutionError({
              providerId: options.id,
              code: input.signal?.aborted === true ? "aborted" : "http-failed",
              message: `Transport failure from ${options.id}`,
            }),
        });
        if (response.status < 200 || response.status >= 300) {
          return yield* Effect.fail(
            new ProviderExecutionError({
              providerId: options.id,
              code: "http-failed",
              message: `HTTP ${response.status} from ${options.id}`,
            }),
          );
        }
        const parsed = yield* parseJsonUnknown(response.bodyText, options.id);
        const vectors = yield* parseStrictIndexedEmbeddings(
          parsed,
          input.texts.length,
          options.id,
        );
        return {
          providerId: options.id,
          modelId,
          locality: "cloud",
          vectors,
        };
      });
    },
  };
}

export function createOpenAiLlmProvider(
  config: CloudProviderBaseConfig,
): LlmProvider {
  return createOpenAiStyleCloudLlm({
    id: "cloud:openai",
    displayName: "OpenAI",
    baseUrl: "https://api.openai.com/v1",
    defaultModel: "gpt-4.1",
    defaultEmbedModel: "text-embedding-3-small",
    zeroRetention: false,
    config,
  });
}

export function createXaiLlmProvider(
  config: CloudProviderBaseConfig,
): LlmProvider {
  return createOpenAiStyleCloudLlm({
    id: "cloud:xai",
    displayName: "xAI",
    baseUrl: "https://api.x.ai/v1",
    defaultModel: "grok-3",
    defaultEmbedModel: "grok-embedding",
    zeroRetention: false,
    config,
  });
}

export function createOpenRouterLlmProvider(
  config: CloudProviderBaseConfig,
): LlmProvider {
  return createOpenAiStyleCloudLlm({
    id: "cloud:openrouter",
    displayName: "OpenRouter",
    baseUrl: "https://openrouter.ai/api/v1",
    defaultModel: "anthropic/claude-sonnet-4",
    defaultEmbedModel: "openai/text-embedding-3-small",
    zeroRetention: false,
    extraHeaders: {
      "x-title": "CoMinutes",
    },
    config,
  });
}

export function createVercelAiGatewayLlmProvider(
  config: CloudProviderBaseConfig,
): LlmProvider {
  return createOpenAiStyleCloudLlm({
    id: "cloud:vercel-ai-gateway",
    displayName: "Vercel AI Gateway",
    baseUrl: "https://ai-gateway.vercel.sh/v1",
    defaultModel: "openai/gpt-4.1",
    defaultEmbedModel: "openai/text-embedding-3-small",
    zeroRetention: false,
    config,
  });
}

export function createOpenAiCompatibleLlmProvider(
  config: OpenAiCompatibleCloudConfig,
): LlmProvider {
  return createOpenAiStyleCloudLlm({
    id: "cloud:openai-compatible",
    displayName: config.displayName ?? "OpenAI-Compatible",
    baseUrl: config.baseUrl,
    defaultModel: config.defaultModel ?? "default",
    defaultEmbedModel: config.defaultEmbedModel ?? "text-embedding-3-small",
    zeroRetention: false,
    config,
  });
}

export function createAnthropicLlmProvider(
  config: CloudProviderBaseConfig,
): LlmProvider {
  const defaultModel = config.defaultModel ?? "claude-sonnet-4-20250514";

  return {
    id: "cloud:anthropic",
    displayName: "Anthropic",
    locality: "cloud",
    zeroRetention: config.zeroRetention ?? false,
    supportsDiarisation: false,
    supportsStreaming: true,
    supportsSpeakerEmbeddings: false,
    stages: ["Minutes"],
    defaultModel,
    generateText(
      input: LlmGenerateInput,
    ): Effect.Effect<LlmGenerateOutput, ProviderExecutionError> {
      return Effect.gen(function* () {
        const secret = yield* resolveCloudSecret(
          "cloud:anthropic",
          config.secretResolver,
          config.secretRef,
          input.signal,
        );
        yield* checkDispatchAllowed(
          "cloud:anthropic",
          input.signal,
          input.authorizeBeforeDispatch,
        );
        const modelId = input.modelId ?? defaultModel;
        const body = JSON.stringify({
          model: modelId,
          max_tokens: input.maxTokens ?? 4_096,
          system: input.systemPrompt,
          temperature: input.temperature,
          messages: [{ role: "user", content: input.userPrompt }],
        });
        const response = yield* Effect.tryPromise({
          try: () =>
            config.httpFetcher({
              url: "https://api.anthropic.com/v1/messages",
              method: "POST",
              headers: {
                "content-type": "application/json",
                "x-api-key": secret,
                "anthropic-version": "2023-06-01",
              },
              body,
              signal: input.signal,
              timeoutMs: input.timeoutMs,
            }),
          catch: () =>
            new ProviderExecutionError({
              providerId: "cloud:anthropic",
              code: input.signal?.aborted === true ? "aborted" : "http-failed",
              message:
                input.signal?.aborted === true
                  ? "Cloud request aborted for cloud:anthropic"
                  : "Transport failure from cloud:anthropic",
            }),
        });
        if (response.status < 200 || response.status >= 300) {
          return yield* Effect.fail(
            new ProviderExecutionError({
              providerId: "cloud:anthropic",
              code: "http-failed",
              message: `HTTP ${response.status} from cloud:anthropic`,
            }),
          );
        }
        const parsed = yield* parseJsonUnknown(
          response.bodyText,
          "cloud:anthropic",
        );
        if (!isRecord(parsed) || !Array.isArray(parsed["content"])) {
          return yield* Effect.fail(
            new ProviderExecutionError({
              providerId: "cloud:anthropic",
              code: "invalid-response",
              message: "Missing content array from cloud:anthropic",
            }),
          );
        }
        const parts: string[] = [];
        for (const block of parsed["content"]) {
          if (isRecord(block) && block["type"] === "text") {
            const text = readString(block, "text");
            if (text !== undefined) {
              parts.push(text);
            }
          }
        }
        const combined = parts.join("");
        if (combined.trim().length === 0) {
          return yield* Effect.fail(
            new ProviderExecutionError({
              providerId: "cloud:anthropic",
              code: "invalid-response",
              message: "Empty text blocks from cloud:anthropic",
            }),
          );
        }
        return {
          providerId: "cloud:anthropic",
          modelId,
          locality: "cloud",
          text: combined,
        };
      });
    },
  };
}

export function createGoogleLlmProvider(
  config: CloudProviderBaseConfig,
): LlmProvider {
  const defaultModel = config.defaultModel ?? "gemini-2.5-pro";

  return {
    id: "cloud:google",
    displayName: "Google Gemini",
    locality: "cloud",
    zeroRetention: config.zeroRetention ?? false,
    supportsDiarisation: false,
    supportsStreaming: true,
    supportsSpeakerEmbeddings: false,
    stages: ["Minutes"],
    defaultModel,
    generateText(
      input: LlmGenerateInput,
    ): Effect.Effect<LlmGenerateOutput, ProviderExecutionError> {
      return Effect.gen(function* () {
        const secret = yield* resolveCloudSecret(
          "cloud:google",
          config.secretResolver,
          config.secretRef,
          input.signal,
        );
        yield* checkDispatchAllowed(
          "cloud:google",
          input.signal,
          input.authorizeBeforeDispatch,
        );
        const modelId = input.modelId ?? defaultModel;
        const body = JSON.stringify({
          systemInstruction: {
            parts: [{ text: input.systemPrompt }],
          },
          contents: [
            {
              role: "user",
              parts: [{ text: input.userPrompt }],
            },
          ],
          generationConfig: {
            maxOutputTokens: input.maxTokens,
            temperature: input.temperature,
            responseMimeType:
              input.responseFormat === "json" ? "application/json" : undefined,
          },
        });
        const response = yield* Effect.tryPromise({
          try: () =>
            config.httpFetcher({
              url: `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(modelId)}:generateContent`,
              method: "POST",
              headers: {
                "content-type": "application/json",
                "x-goog-api-key": secret,
              },
              body,
              signal: input.signal,
              timeoutMs: input.timeoutMs,
            }),
          catch: () =>
            new ProviderExecutionError({
              providerId: "cloud:google",
              code: input.signal?.aborted === true ? "aborted" : "http-failed",
              message:
                input.signal?.aborted === true
                  ? "Cloud request aborted for cloud:google"
                  : "Transport failure from cloud:google",
            }),
        });
        if (response.status < 200 || response.status >= 300) {
          return yield* Effect.fail(
            new ProviderExecutionError({
              providerId: "cloud:google",
              code: "http-failed",
              message: `HTTP ${response.status} from cloud:google`,
            }),
          );
        }
        const parsed = yield* parseJsonUnknown(
          response.bodyText,
          "cloud:google",
        );
        if (!isRecord(parsed) || !Array.isArray(parsed["candidates"])) {
          return yield* Effect.fail(
            new ProviderExecutionError({
              providerId: "cloud:google",
              code: "invalid-response",
              message: "Missing candidates array from cloud:google",
            }),
          );
        }
        const firstCandidate = parsed["candidates"][0];
        if (
          !isRecord(firstCandidate) ||
          !isRecord(firstCandidate["content"]) ||
          !Array.isArray(firstCandidate["content"]["parts"])
        ) {
          return yield* Effect.fail(
            new ProviderExecutionError({
              providerId: "cloud:google",
              code: "invalid-response",
              message: "Missing content parts from cloud:google",
            }),
          );
        }
        const parts: string[] = [];
        for (const part of firstCandidate["content"]["parts"]) {
          if (isRecord(part)) {
            const text = readString(part, "text");
            if (text !== undefined) {
              parts.push(text);
            }
          }
        }
        const combined = parts.join("");
        if (combined.trim().length === 0) {
          return yield* Effect.fail(
            new ProviderExecutionError({
              providerId: "cloud:google",
              code: "invalid-response",
              message: "Empty text from cloud:google",
            }),
          );
        }
        return {
          providerId: "cloud:google",
          modelId,
          locality: "cloud",
          text: combined,
        };
      });
    },
  };
}

function extensionForAudioMimeType(mimeType: string | undefined): string {
  const normalized = (mimeType ?? "audio/ogg")
    .split(";")[0]
    ?.trim()
    .toLowerCase();
  switch (normalized) {
    case "audio/wav":
    case "audio/x-wav":
    case "audio/wave":
      return "wav";
    case "audio/mpeg":
    case "audio/mp3":
      return "mp3";
    case "audio/mp4":
    case "audio/m4a":
    case "audio/x-m4a":
      return "m4a";
    case "audio/flac":
      return "flac";
    case "audio/webm":
      return "webm";
    case "audio/ogg":
    case "audio/opus":
    default:
      return "ogg";
  }
}

function parseOpenAiSttResponse(
  payload: unknown,
  providerId: string,
  recordingId: string,
  trackRole: TrackRole,
): Effect.Effect<readonly TranscriptSegment[], ProviderExecutionError> {
  if (!isRecord(payload)) {
    return Effect.fail(
      new ProviderExecutionError({
        providerId,
        code: "invalid-response",
        message: `Expected JSON object from ${providerId}`,
      }),
    );
  }
  if (Array.isArray(payload["segments"])) {
    const segments: TranscriptSegment[] = [];
    for (let index = 0; index < payload["segments"].length; index++) {
      const item = payload["segments"][index];
      if (!isRecord(item)) {
        return Effect.fail(
          new ProviderExecutionError({
            providerId,
            code: "invalid-response",
            message: `Malformed segment entry from ${providerId}`,
          }),
        );
      }
      const text = readString(item, "text")?.trim();
      const startSec = readFiniteNumber(item, "start");
      const endSec = readFiniteNumber(item, "end");
      if (
        text === undefined ||
        text.length === 0 ||
        startSec === undefined ||
        endSec === undefined ||
        startSec < 0 ||
        endSec < startSec
      ) {
        return Effect.fail(
          new ProviderExecutionError({
            providerId,
            code: "invalid-response",
            message: `Invalid segment timing or text from ${providerId}`,
          }),
        );
      }
      const segStartMs = Math.round(startSec * 1_000);
      const segEndMs = Math.round(endSec * 1_000);
      const words: WordTiming[] = [];
      if (Array.isArray(item["words"])) {
        for (const rawWord of item["words"]) {
          if (!isRecord(rawWord)) continue;
          const word = readString(rawWord, "word");
          const wStart = readFiniteNumber(rawWord, "start");
          const wEnd = readFiniteNumber(rawWord, "end");
          if (
            word === undefined ||
            wStart === undefined ||
            wEnd === undefined
          ) {
            continue;
          }
          const wordStartMs = Math.round(wStart * 1_000);
          const wordEndMs = Math.round(wEnd * 1_000);
          if (
            wordStartMs < segStartMs ||
            wordEndMs < wordStartMs ||
            wordEndMs > segEndMs
          ) {
            return Effect.fail(
              new ProviderExecutionError({
                providerId,
                code: "invalid-response",
                message: `Word timing out of segment bounds from ${providerId}`,
              }),
            );
          }
          words.push({ word, startMs: wordStartMs, endMs: wordEndMs });
        }
      }
      segments.push(
        words.length > 0
          ? {
              segmentId: `${recordingId}:${trackRole}:${index}`,
              recordingId,
              trackRole,
              speakerLabel: readString(item, "speaker"),
              startMs: segStartMs,
              endMs: segEndMs,
              text,
              words,
            }
          : {
              segmentId: `${recordingId}:${trackRole}:${index}`,
              recordingId,
              trackRole,
              speakerLabel: readString(item, "speaker"),
              startMs: segStartMs,
              endMs: segEndMs,
              text,
            },
      );
    }
    if (segments.length === 0) {
      return Effect.fail(
        new ProviderExecutionError({
          providerId,
          code: "invalid-response",
          message: `Empty segments array from ${providerId}`,
        }),
      );
    }
    return Effect.succeed(segments);
  }
  const text = readString(payload, "text")?.trim();
  if (text !== undefined && text.length > 0) {
    return Effect.succeed([
      {
        segmentId: `${recordingId}:${trackRole}:0`,
        recordingId,
        trackRole,
        speakerLabel: undefined,
        startMs: 0,
        endMs: 0,
        text,
      },
    ]);
  }
  return Effect.fail(
    new ProviderExecutionError({
      providerId,
      code: "invalid-response",
      message: `Missing segments or text from ${providerId}`,
    }),
  );
}

function validateAndSelectSttResponseFormat(
  providerId: "cloud:openai-stt" | "cloud:groq",
  modelId: string,
): Effect.Effect<"verbose_json" | "json", ProviderExecutionError> {
  if (providerId === "cloud:openai-stt") {
    if (!OPENAI_STT_MODEL_SET.has(modelId)) {
      return Effect.fail(
        new ProviderExecutionError({
          providerId,
          code: "invalid-input",
          message: "Unsupported OpenAI STT model",
        }),
      );
    }
    return Effect.succeed(modelId === "whisper-1" ? "verbose_json" : "json");
  }
  if (!GROQ_STT_MODEL_SET.has(modelId)) {
    return Effect.fail(
      new ProviderExecutionError({
        providerId,
        code: "invalid-input",
        message: "Unsupported Groq STT model",
      }),
    );
  }
  return Effect.succeed("verbose_json");
}

function encodeMultipartAudioBody(input: {
  readonly fields: readonly (readonly [string, string])[];
  readonly fileFieldName: string;
  readonly filename: string;
  readonly mimeType: string;
  readonly audioBytes: Uint8Array;
}): { readonly contentType: string; readonly body: Uint8Array } {
  const boundary = "----CoMinutesMultipartBoundary7e4f2a9c";
  const encoder = new TextEncoder();
  const chunks: Uint8Array[] = [];

  for (const [name, value] of input.fields) {
    chunks.push(
      encoder.encode(
        `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`,
      ),
    );
  }
  chunks.push(
    encoder.encode(
      `--${boundary}\r\nContent-Disposition: form-data; name="${input.fileFieldName}"; filename="${input.filename}"\r\nContent-Type: ${input.mimeType}\r\n\r\n`,
    ),
  );
  chunks.push(input.audioBytes);
  chunks.push(encoder.encode(`\r\n--${boundary}--\r\n`));

  let totalLength = 0;
  for (const chunk of chunks) {
    totalLength += chunk.byteLength;
  }
  const merged = new Uint8Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    body: merged,
  };
}

function createMultipartCloudStt(options: {
  readonly id: "cloud:openai-stt" | "cloud:groq";
  readonly displayName: string;
  readonly endpointUrl: string;
  readonly defaultModel: string;
  readonly config: CloudProviderBaseConfig;
}): SttProvider {
  return {
    id: options.id,
    displayName: options.displayName,
    locality: "cloud",
    zeroRetention: options.config.zeroRetention ?? false,
    supportsDiarisation: false,
    supportsStreaming: false,
    supportsSpeakerEmbeddings: false,
    stages: ["Transcribe"],
    defaultModel: options.config.defaultModel ?? options.defaultModel,
    transcribe(
      input: SttTranscribeInput,
    ): Effect.Effect<SttTranscribeOutput, ProviderExecutionError> {
      return Effect.gen(function* () {
        if (input.tracks.length === 0) {
          return yield* Effect.fail(
            new ProviderExecutionError({
              providerId: options.id,
              code: "invalid-input",
              message: "At least one audio track is required",
            }),
          );
        }
        const modelId =
          input.modelId ?? options.config.defaultModel ?? options.defaultModel;
        const responseFormat = yield* validateAndSelectSttResponseFormat(
          options.id,
          modelId,
        );
        for (const track of input.tracks) {
          if (
            track.audioBytes === undefined ||
            track.audioBytes.byteLength === 0
          ) {
            return yield* Effect.fail(
              new ProviderExecutionError({
                providerId: options.id,
                code: "invalid-input",
                message: "Non-empty audio bytes are required for cloud STT",
              }),
            );
          }
        }
        const secret = yield* resolveCloudSecret(
          options.id,
          options.config.secretResolver,
          options.config.secretRef,
          input.signal,
        );
        const segments: TranscriptSegment[] = [];

        for (const track of input.tracks) {
          yield* checkDispatchAllowed(
            options.id,
            input.signal,
            input.authorizeBeforeDispatch,
          );
          const audioBytes = track.audioBytes;
          if (audioBytes === undefined || audioBytes.byteLength === 0) {
            return yield* Effect.fail(
              new ProviderExecutionError({
                providerId: options.id,
                code: "invalid-input",
                message: "Non-empty audio bytes are required for cloud STT",
              }),
            );
          }
          const fields: Array<readonly [string, string]> = [
            ["model", modelId],
            ["response_format", responseFormat],
          ];
          if (input.language !== undefined) {
            fields.push(["language", input.language]);
          }
          const mimeType = track.mimeType ?? "audio/ogg";
          const ext = extensionForAudioMimeType(mimeType);
          const multipart = encodeMultipartAudioBody({
            fields,
            fileFieldName: "file",
            filename: `${track.trackRole}.${ext}`,
            mimeType,
            audioBytes,
          });

          const response = yield* Effect.tryPromise({
            try: () =>
              options.config.httpFetcher({
                url: options.endpointUrl,
                method: "POST",
                headers: {
                  "content-type": multipart.contentType,
                  authorization: `Bearer ${secret}`,
                },
                body: multipart.body,
                signal: input.signal,
                timeoutMs: input.timeoutMs,
              }),
            catch: () =>
              new ProviderExecutionError({
                providerId: options.id,
                code:
                  input.signal?.aborted === true ? "aborted" : "http-failed",
                message:
                  input.signal?.aborted === true
                    ? `Cloud STT aborted for ${options.id}`
                    : `Transport failure from ${options.id}`,
              }),
          });
          if (response.status < 200 || response.status >= 300) {
            return yield* Effect.fail(
              new ProviderExecutionError({
                providerId: options.id,
                code: "http-failed",
                message: `HTTP ${response.status} from ${options.id}`,
              }),
            );
          }
          const parsed = yield* parseJsonUnknown(response.bodyText, options.id);
          const trackSegments = yield* parseOpenAiSttResponse(
            parsed,
            options.id,
            input.recordingId,
            track.trackRole,
          );
          segments.push(...trackSegments);
        }

        return {
          providerId: options.id,
          modelId,
          locality: "cloud",
          segments: sortTranscriptSegments(segments),
        };
      });
    },
  };
}

export function createOpenAiSttProvider(
  config: CloudProviderBaseConfig,
): SttProvider {
  return createMultipartCloudStt({
    id: "cloud:openai-stt",
    displayName: "OpenAI STT",
    endpointUrl: "https://api.openai.com/v1/audio/transcriptions",
    defaultModel: "whisper-1",
    config,
  });
}

export function createGroqSttProvider(
  config: CloudProviderBaseConfig,
): SttProvider {
  return createMultipartCloudStt({
    id: "cloud:groq",
    displayName: "Groq Whisper",
    endpointUrl: "https://api.groq.com/openai/v1/audio/transcriptions",
    defaultModel: "whisper-large-v3-turbo",
    config,
  });
}

export function createDeepgramSttProvider(
  config: CloudProviderBaseConfig,
): SttProvider {
  const defaultModel = config.defaultModel ?? "nova-3";

  return {
    id: "cloud:deepgram",
    displayName: "Deepgram",
    locality: "cloud",
    zeroRetention: config.zeroRetention ?? false,
    supportsDiarisation: true,
    supportsStreaming: true,
    supportsSpeakerEmbeddings: false,
    stages: ["Transcribe", "Diarise"],
    defaultModel,
    transcribe(
      input: SttTranscribeInput,
    ): Effect.Effect<SttTranscribeOutput, ProviderExecutionError> {
      return Effect.gen(function* () {
        if (input.tracks.length === 0) {
          return yield* Effect.fail(
            new ProviderExecutionError({
              providerId: "cloud:deepgram",
              code: "invalid-input",
              message: "At least one audio track is required",
            }),
          );
        }
        const modelId = input.modelId ?? defaultModel;
        if (!DEEPGRAM_STT_MODEL_SET.has(modelId)) {
          return yield* Effect.fail(
            new ProviderExecutionError({
              providerId: "cloud:deepgram",
              code: "invalid-input",
              message: "Unsupported Deepgram STT model",
            }),
          );
        }
        for (const track of input.tracks) {
          if (
            track.audioBytes === undefined ||
            track.audioBytes.byteLength === 0
          ) {
            return yield* Effect.fail(
              new ProviderExecutionError({
                providerId: "cloud:deepgram",
                code: "invalid-input",
                message: "Non-empty audio bytes are required for Deepgram STT",
              }),
            );
          }
        }
        const secret = yield* resolveCloudSecret(
          "cloud:deepgram",
          config.secretResolver,
          config.secretRef,
          input.signal,
        );
        const diarize = input.enableDiarisation === true ? "true" : "false";
        const languageParam =
          input.language !== undefined
            ? `&language=${encodeURIComponent(input.language)}`
            : "";
        const url = `https://api.deepgram.com/v1/listen?model=${encodeURIComponent(modelId)}&diarize=${diarize}&utterances=true&smart_format=true${languageParam}`;
        const segments: TranscriptSegment[] = [];

        for (const track of input.tracks) {
          yield* checkDispatchAllowed(
            "cloud:deepgram",
            input.signal,
            input.authorizeBeforeDispatch,
          );
          const audioBytes = track.audioBytes;
          if (audioBytes === undefined || audioBytes.byteLength === 0) {
            return yield* Effect.fail(
              new ProviderExecutionError({
                providerId: "cloud:deepgram",
                code: "invalid-input",
                message: "Non-empty audio bytes are required for Deepgram STT",
              }),
            );
          }
          const response = yield* Effect.tryPromise({
            try: () =>
              config.httpFetcher({
                url,
                method: "POST",
                headers: {
                  "content-type": track.mimeType ?? "audio/ogg",
                  authorization: `Token ${secret}`,
                },
                body: audioBytes,
                signal: input.signal,
                timeoutMs: input.timeoutMs,
              }),
            catch: () =>
              new ProviderExecutionError({
                providerId: "cloud:deepgram",
                code:
                  input.signal?.aborted === true ? "aborted" : "http-failed",
                message:
                  input.signal?.aborted === true
                    ? "Cloud STT aborted for cloud:deepgram"
                    : "Transport failure from cloud:deepgram",
              }),
          });
          if (response.status < 200 || response.status >= 300) {
            return yield* Effect.fail(
              new ProviderExecutionError({
                providerId: "cloud:deepgram",
                code: "http-failed",
                message: `HTTP ${response.status} from cloud:deepgram`,
              }),
            );
          }
          const parsed = yield* parseJsonUnknown(
            response.bodyText,
            "cloud:deepgram",
          );
          if (!isRecord(parsed) || !isRecord(parsed["results"])) {
            return yield* Effect.fail(
              new ProviderExecutionError({
                providerId: "cloud:deepgram",
                code: "invalid-response",
                message: "Missing results object from cloud:deepgram",
              }),
            );
          }
          const utterances = parsed["results"]["utterances"];
          if (!Array.isArray(utterances)) {
            return yield* Effect.fail(
              new ProviderExecutionError({
                providerId: "cloud:deepgram",
                code: "invalid-response",
                message: "Missing utterances array from cloud:deepgram",
              }),
            );
          }
          for (let index = 0; index < utterances.length; index++) {
            const utterance = utterances[index];
            if (!isRecord(utterance)) {
              return yield* Effect.fail(
                new ProviderExecutionError({
                  providerId: "cloud:deepgram",
                  code: "invalid-response",
                  message: "Malformed utterance entry from cloud:deepgram",
                }),
              );
            }
            const transcript = readString(utterance, "transcript")?.trim();
            const startSec = readFiniteNumber(utterance, "start");
            const endSec = readFiniteNumber(utterance, "end");
            if (
              transcript === undefined ||
              transcript.length === 0 ||
              startSec === undefined ||
              endSec === undefined ||
              startSec < 0 ||
              endSec < startSec
            ) {
              return yield* Effect.fail(
                new ProviderExecutionError({
                  providerId: "cloud:deepgram",
                  code: "invalid-response",
                  message:
                    "Invalid utterance timing or text from cloud:deepgram",
                }),
              );
            }
            const segStartMs = Math.round(startSec * 1_000);
            const segEndMs = Math.round(endSec * 1_000);
            const speakerNum = readFiniteNumber(utterance, "speaker");
            const speakerLabel =
              speakerNum !== undefined ? `speaker_${speakerNum}` : undefined;
            const rawWords = utterance["words"];
            const words: WordTiming[] = [];
            if (Array.isArray(rawWords)) {
              for (const item of rawWords) {
                if (!isRecord(item)) continue;
                const word = readString(item, "word");
                const wStart = readFiniteNumber(item, "start");
                const wEnd = readFiniteNumber(item, "end");
                if (
                  word === undefined ||
                  wStart === undefined ||
                  wEnd === undefined
                ) {
                  continue;
                }
                const wordStartMs = Math.round(wStart * 1_000);
                const wordEndMs = Math.round(wEnd * 1_000);
                if (
                  wordStartMs < segStartMs ||
                  wordEndMs < wordStartMs ||
                  wordEndMs > segEndMs
                ) {
                  return yield* Effect.fail(
                    new ProviderExecutionError({
                      providerId: "cloud:deepgram",
                      code: "invalid-response",
                      message: "Deepgram word timing out of utterance bounds",
                    }),
                  );
                }
                words.push({
                  word,
                  startMs: wordStartMs,
                  endMs: wordEndMs,
                });
              }
            }
            segments.push(
              words.length > 0
                ? {
                    segmentId: `${input.recordingId}:${track.trackRole}:${index}`,
                    recordingId: input.recordingId,
                    trackRole: track.trackRole,
                    speakerLabel,
                    startMs: segStartMs,
                    endMs: segEndMs,
                    text: transcript,
                    words,
                  }
                : {
                    segmentId: `${input.recordingId}:${track.trackRole}:${index}`,
                    recordingId: input.recordingId,
                    trackRole: track.trackRole,
                    speakerLabel,
                    startMs: segStartMs,
                    endMs: segEndMs,
                    text: transcript,
                  },
            );
          }
        }

        return {
          providerId: "cloud:deepgram",
          modelId,
          locality: "cloud",
          segments: sortTranscriptSegments(segments),
        };
      });
    },
  };
}
