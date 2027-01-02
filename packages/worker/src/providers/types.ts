import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import type {
  InferenceStage,
  JobStage,
  SpeakerEmbedding,
  SttTrackInput,
  SttTranscribeOutput,
  TrackRole,
  TranscriptSegment,
  WordTiming,
  WorkerLocality,
} from "@cominutes/core";
import { Data, Effect } from "effect";

export type {
  SpeakerEmbedding,
  SttTrackInput,
  SttTranscribeOutput,
  TranscriptSegment,
  WordTiming,
};

export type ProviderLocality = WorkerLocality;

export const BUILT_IN_PROVIDER_IDS = [
  "local:whisper-cpp",
  "local:whisperkit",
  "local:sherpa-onnx",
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
  "cloud:openai-stt",
  "cloud:deepgram",
  "cloud:groq",
] as const;

export type BuiltInProviderId = (typeof BUILT_IN_PROVIDER_IDS)[number];

export type SecretKeyRef = {
  readonly providerId: string;
  readonly keychainAccount: string;
};

export class SecretResolutionError extends Data.TaggedError(
  "SecretResolutionError",
)<{
  readonly providerId: string;
  readonly reason:
    "not-found" | "keychain-unavailable" | "empty-secret" | "aborted";
}> {}

export type SecretResolver = {
  readonly resolveSecret: (
    ref: SecretKeyRef,
    signal?: AbortSignal | undefined,
  ) => Effect.Effect<string, SecretResolutionError>;
};

const CREDENTIAL_PATTERNS: readonly RegExp[] = [
  /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi,
  /\bToken\s+[A-Za-z0-9._~+/=-]+/gi,
  /\b(?:sk|gsk|xai|dg|or|vgw)-[A-Za-z0-9._~+/=-]{6,}/gi,
  /\b(?:x-api-key|x-goog-api-key|api[_-]?key)\s*[:=]\s*[^\s,;]+/gi,
];

function encodeBase64Utf8(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary);
}

export function redactSecrets(
  text: string,
  secrets: readonly string[],
): string {
  let sanitized = text;
  for (const secret of secrets) {
    if (secret.length === 0) {
      continue;
    }
    const variants = [
      secret,
      encodeURIComponent(secret),
      encodeBase64Utf8(secret),
    ];
    for (const variant of variants) {
      if (variant.length > 0) {
        sanitized = sanitized.split(variant).join("[REDACTED]");
      }
    }
  }
  for (const pattern of CREDENTIAL_PATTERNS) {
    sanitized = sanitized.replace(pattern, "[REDACTED]");
  }
  return sanitized;
}

export type CommandRequest = {
  readonly executable: string;
  readonly args: readonly string[];
  readonly stdin?: string | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly timeoutMs?: number | undefined;
};

export type CommandResponse = {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
};

export type CommandRunner = (
  request: CommandRequest,
) => Promise<CommandResponse>;

export type HttpRequest = {
  readonly url: string;
  readonly method: "POST" | "GET";
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string | Uint8Array;
  readonly signal?: AbortSignal | undefined;
  readonly timeoutMs?: number | undefined;
};

export type HttpResponse = {
  readonly status: number;
  readonly bodyText: string;
};

export type HttpFetcher = (request: HttpRequest) => Promise<HttpResponse>;

export function createDefaultHttpFetcher(
  defaultTimeoutMs = 60_000,
): HttpFetcher {
  return async (request: HttpRequest): Promise<HttpResponse> => {
    if (request.signal?.aborted === true) {
      throw new Error("HTTP request aborted");
    }
    const url = new URL(request.url);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new Error("Unsupported HTTP protocol");
    }
    const timeoutMs = Math.max(100, request.timeoutMs ?? defaultTimeoutMs);
    const transport = url.protocol === "https:" ? httpsRequest : httpRequest;

    return new Promise<HttpResponse>((resolve, reject) => {
      let settled = false;
      const req = transport(
        request.url,
        {
          method: request.method,
          headers: { ...request.headers },
          timeout: timeoutMs,
        },
        (res) => {
          const status = res.statusCode ?? 0;
          if (status >= 300 && status < 400) {
            res.resume();
            if (!settled) {
              settled = true;
              cleanup();
              reject(new Error("HTTP redirects are forbidden"));
            }
            return;
          }
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => {
            chunks.push(chunk);
          });
          res.on("end", () => {
            if (settled) return;
            settled = true;
            cleanup();
            resolve({
              status,
              bodyText: Buffer.concat(chunks).toString("utf8"),
            });
          });
          res.on("error", (error) => {
            if (settled) return;
            settled = true;
            cleanup();
            reject(error);
          });
        },
      );

      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        req.destroy(new Error("HTTP request aborted"));
        reject(new Error("HTTP request aborted"));
      };

      const cleanup = (): void => {
        if (request.signal !== undefined) {
          request.signal.removeEventListener("abort", onAbort);
        }
      };

      if (request.signal !== undefined) {
        request.signal.addEventListener("abort", onAbort, { once: true });
      }

      req.on("timeout", () => {
        if (settled) return;
        settled = true;
        cleanup();
        req.destroy(new Error("HTTP request timed out"));
        reject(new Error("HTTP request timed out"));
      });

      req.on("error", (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      });

      if (typeof request.body === "string") {
        req.end(request.body, "utf8");
      } else {
        req.end(Buffer.from(request.body));
      }
    });
  };
}

export type DispatchAuthorizer = () => Effect.Effect<
  void,
  ProviderExecutionError
>;

export type SttTranscribeInput = {
  readonly recordingId: string;
  readonly tracks: readonly SttTrackInput[];
  readonly language?: string | undefined;
  readonly modelId?: string | undefined;
  readonly enableDiarisation?: boolean | undefined;
  readonly extractSpeakerEmbeddings?: boolean | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly timeoutMs?: number | undefined;
  readonly authorizeBeforeDispatch?: DispatchAuthorizer | undefined;
};

export type LlmGenerateInput = {
  readonly systemPrompt: string;
  readonly userPrompt: string;
  readonly modelId?: string | undefined;
  readonly maxTokens?: number | undefined;
  readonly temperature?: number | undefined;
  readonly responseFormat?: "json" | "text" | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly timeoutMs?: number | undefined;
  readonly authorizeBeforeDispatch?: DispatchAuthorizer | undefined;
};

export type LlmGenerateOutput = {
  readonly providerId: string;
  readonly modelId: string;
  readonly locality: ProviderLocality;
  readonly text: string;
};

export type EmbedInput = {
  readonly texts: readonly string[];
  readonly modelId?: string | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly timeoutMs?: number | undefined;
  readonly authorizeBeforeDispatch?: DispatchAuthorizer | undefined;
};

export type EmbedOutput = {
  readonly providerId: string;
  readonly modelId: string;
  readonly locality: ProviderLocality;
  readonly vectors: readonly (readonly number[])[];
};

export class ProviderExecutionError extends Data.TaggedError(
  "ProviderExecutionError",
)<{
  readonly providerId: string;
  readonly code:
    | "command-failed"
    | "http-failed"
    | "invalid-response"
    | "secret-missing"
    | "invalid-input"
    | "invalid-endpoint"
    | "policy-revoked"
    | "aborted"
    | "timeout"
    | "unsupported-operation";
  readonly message: string;
}> {}

export class ProviderPolicyViolationError extends Data.TaggedError(
  "ProviderPolicyViolationError",
)<{
  readonly providerId: string;
  readonly stage: JobStage;
  readonly inferenceStage: InferenceStage;
  readonly reason: string;
}> {}

export class ProviderNotFoundError extends Data.TaggedError(
  "ProviderNotFoundError",
)<{
  readonly stage: JobStage;
  readonly preferredProviderId: string | undefined;
}> {}

export type ProviderDescriptor = {
  readonly id: string;
  readonly displayName: string;
  readonly kind: "stt" | "llm";
  readonly locality: ProviderLocality;
  readonly zeroRetention: boolean;
  readonly supportsDiarisation: boolean;
  readonly supportsStreaming: boolean;
  readonly supportsSpeakerEmbeddings: boolean;
  readonly stages: readonly JobStage[];
  readonly defaultModel: string;
};

export interface SttProvider {
  readonly id: string;
  readonly displayName: string;
  readonly locality: ProviderLocality;
  readonly zeroRetention: boolean;
  readonly supportsDiarisation: boolean;
  readonly supportsStreaming: boolean;
  readonly supportsSpeakerEmbeddings: boolean;
  readonly stages: readonly JobStage[];
  readonly defaultModel: string;
  readonly transcribe: (
    input: SttTranscribeInput,
  ) => Effect.Effect<SttTranscribeOutput, ProviderExecutionError>;
}

export interface LlmProvider {
  readonly id: string;
  readonly displayName: string;
  readonly locality: ProviderLocality;
  readonly zeroRetention: boolean;
  readonly supportsDiarisation: false;
  readonly supportsStreaming: boolean;
  readonly supportsSpeakerEmbeddings: false;
  readonly stages: readonly JobStage[];
  readonly defaultModel: string;
  readonly generateText: (
    input: LlmGenerateInput,
  ) => Effect.Effect<LlmGenerateOutput, ProviderExecutionError>;
  readonly embed?: (
    input: EmbedInput,
  ) => Effect.Effect<EmbedOutput, ProviderExecutionError>;
}

export type RegisteredProvider =
  | { readonly kind: "stt"; readonly provider: SttProvider }
  | { readonly kind: "llm"; readonly provider: LlmProvider };

const TRACK_ROLE_ORDER: Readonly<Record<TrackRole, number>> = {
  local_mic: 0,
  system_audio: 1,
  plaud_mixed: 2,
};

export function sortTranscriptSegments(
  segments: readonly TranscriptSegment[],
): readonly TranscriptSegment[] {
  return [...segments].sort((left, right) => {
    if (left.startMs !== right.startMs) {
      return left.startMs - right.startMs;
    }
    if (left.endMs !== right.endMs) {
      return left.endMs - right.endMs;
    }
    const roleDelta =
      TRACK_ROLE_ORDER[left.trackRole] - TRACK_ROLE_ORDER[right.trackRole];
    if (roleDelta !== 0) {
      return roleDelta;
    }
    return left.segmentId.localeCompare(right.segmentId);
  });
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function readString(
  record: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = record[key];
  return typeof value === "string" ? value : undefined;
}

export function readFiniteNumber(
  record: Record<string, unknown>,
  key: string,
): number | undefined {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

export function parseJsonUnknown(
  raw: string,
  providerId: string,
): Effect.Effect<unknown, ProviderExecutionError> {
  return Effect.try({
    try: (): unknown => JSON.parse(raw),
    catch: () =>
      new ProviderExecutionError({
        providerId,
        code: "invalid-response",
        message: `Malformed JSON response from ${providerId}`,
      }),
  });
}

export function validateFloatVectors(
  rawVectors: readonly unknown[],
  expectedCount: number,
  providerId: string,
): Effect.Effect<readonly (readonly number[])[], ProviderExecutionError> {
  if (rawVectors.length !== expectedCount || expectedCount === 0) {
    return Effect.fail(
      new ProviderExecutionError({
        providerId,
        code: "invalid-response",
        message: `Embedding vector count mismatch from ${providerId}`,
      }),
    );
  }
  const vectors: number[][] = [];
  let expectedDimension: number | undefined;
  for (const rawVec of rawVectors) {
    if (!Array.isArray(rawVec) || rawVec.length === 0) {
      return Effect.fail(
        new ProviderExecutionError({
          providerId,
          code: "invalid-response",
          message: `Empty embedding vector from ${providerId}`,
        }),
      );
    }
    if (expectedDimension === undefined) {
      expectedDimension = rawVec.length;
    } else if (rawVec.length !== expectedDimension) {
      return Effect.fail(
        new ProviderExecutionError({
          providerId,
          code: "invalid-response",
          message: `Inconsistent embedding dimension from ${providerId}`,
        }),
      );
    }
    const vec: number[] = [];
    for (const num of rawVec) {
      if (typeof num !== "number" || !Number.isFinite(num)) {
        return Effect.fail(
          new ProviderExecutionError({
            providerId,
            code: "invalid-response",
            message: `Non-finite embedding value from ${providerId}`,
          }),
        );
      }
      vec.push(num);
    }
    vectors.push(vec);
  }
  return Effect.succeed(vectors);
}

export function parseStrictIndexedEmbeddings(
  payload: unknown,
  expectedCount: number,
  providerId: string,
): Effect.Effect<readonly (readonly number[])[], ProviderExecutionError> {
  if (!isRecord(payload) || !Array.isArray(payload["data"])) {
    return Effect.fail(
      new ProviderExecutionError({
        providerId,
        code: "invalid-response",
        message: `Missing embeddings data from ${providerId}`,
      }),
    );
  }
  const rawData = payload["data"];
  if (rawData.length !== expectedCount || expectedCount === 0) {
    return Effect.fail(
      new ProviderExecutionError({
        providerId,
        code: "invalid-response",
        message: `Embedding data length mismatch from ${providerId}`,
      }),
    );
  }
  const byIndex = new Map<number, unknown>();
  for (const item of rawData) {
    if (!isRecord(item)) {
      return Effect.fail(
        new ProviderExecutionError({
          providerId,
          code: "invalid-response",
          message: `Malformed embedding item from ${providerId}`,
        }),
      );
    }
    const index = readFiniteNumber(item, "index");
    if (
      index === undefined ||
      !Number.isSafeInteger(index) ||
      index < 0 ||
      index >= expectedCount ||
      byIndex.has(index)
    ) {
      return Effect.fail(
        new ProviderExecutionError({
          providerId,
          code: "invalid-response",
          message: `Invalid or duplicate embedding index from ${providerId}`,
        }),
      );
    }
    byIndex.set(index, item["embedding"]);
  }
  const ordered: unknown[] = [];
  for (let i = 0; i < expectedCount; i++) {
    if (!byIndex.has(i)) {
      return Effect.fail(
        new ProviderExecutionError({
          providerId,
          code: "invalid-response",
          message: `Missing embedding index from ${providerId}`,
        }),
      );
    }
    ordered.push(byIndex.get(i));
  }
  return validateFloatVectors(ordered, expectedCount, providerId);
}
