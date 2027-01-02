import type { TrackRole } from "@cominutes/core";
import { Effect } from "effect";
import { validateLocalEndpoint } from "./endpoints";
import {
  ProviderExecutionError,
  isRecord,
  parseJsonUnknown,
  parseStrictIndexedEmbeddings,
  readFiniteNumber,
  readString,
  sortTranscriptSegments,
  validateFloatVectors,
  type CommandRunner,
  type EmbedInput,
  type EmbedOutput,
  type HttpFetcher,
  type LlmGenerateInput,
  type LlmGenerateOutput,
  type LlmProvider,
  type SpeakerEmbedding,
  type SttProvider,
  type SttTranscribeInput,
  type SttTranscribeOutput,
  type TranscriptSegment,
  type WordTiming,
} from "./types";

export type LocalCliSttConfig = {
  readonly executable?: string | undefined;
  readonly modelPath?: string | undefined;
  readonly defaultModel?: string | undefined;
  readonly commandRunner: CommandRunner;
};

export type LocalHttpLlmConfig = {
  readonly endpoint?: string | undefined;
  readonly defaultModel?: string | undefined;
  readonly embedModel?: string | undefined;
  readonly httpFetcher: HttpFetcher;
};

type ParsedTrackStt = {
  readonly segments: readonly TranscriptSegment[];
  readonly speakerEmbeddings: readonly SpeakerEmbedding[];
};

function parseSrtTimestampMs(raw: string): number | undefined {
  const match = /^(\d{2}):(\d{2}):(\d{2})[,.](\d{3})$/.exec(raw.trim());
  if (match === null) {
    return undefined;
  }
  const hh = Number(match[1]);
  const mm = Number(match[2]);
  const ss = Number(match[3]);
  const ms = Number(match[4]);
  if (
    !Number.isSafeInteger(hh) ||
    !Number.isSafeInteger(mm) ||
    !Number.isSafeInteger(ss) ||
    !Number.isSafeInteger(ms)
  ) {
    return undefined;
  }
  return ((hh * 60 + mm) * 60 + ss) * 1_000 + ms;
}

function parseWhisperCppTokens(
  rawTokens: unknown,
  providerId: string,
  segStartMs: number,
  segEndMs: number,
): Effect.Effect<readonly WordTiming[] | undefined, ProviderExecutionError> {
  if (!Array.isArray(rawTokens)) {
    return Effect.succeed(undefined);
  }
  const words: WordTiming[] = [];
  for (const item of rawTokens) {
    if (!isRecord(item)) continue;
    const rawText = readString(item, "text")?.trim();
    if (
      rawText === undefined ||
      rawText.length === 0 ||
      (rawText.startsWith("[_") && rawText.endsWith("]"))
    ) {
      continue;
    }
    const offsets = isRecord(item["offsets"]) ? item["offsets"] : undefined;
    const timestamps = isRecord(item["timestamps"])
      ? item["timestamps"]
      : undefined;
    const rawStart =
      (offsets !== undefined ? readFiniteNumber(offsets, "from") : undefined) ??
      (timestamps !== undefined && typeof timestamps["from"] === "string"
        ? parseSrtTimestampMs(timestamps["from"])
        : undefined);
    const rawEnd =
      (offsets !== undefined ? readFiniteNumber(offsets, "to") : undefined) ??
      (timestamps !== undefined && typeof timestamps["to"] === "string"
        ? parseSrtTimestampMs(timestamps["to"])
        : undefined);
    if (rawStart === undefined || rawEnd === undefined) {
      continue;
    }
    const startMs = Math.round(rawStart);
    const endMs = Math.round(rawEnd);
    if (startMs < segStartMs || endMs < startMs || endMs > segEndMs) {
      return Effect.fail(
        new ProviderExecutionError({
          providerId,
          code: "invalid-response",
          message: "whisper.cpp word timing out of segment bounds",
        }),
      );
    }
    const prob = readFiniteNumber(item, "p");
    words.push(
      prob !== undefined
        ? { word: rawText, startMs, endMs, confidence: prob }
        : { word: rawText, startMs, endMs },
    );
  }
  return Effect.succeed(words.length > 0 ? words : undefined);
}

function parseWhisperCppNativeOutput(
  payload: unknown,
  providerId: string,
  recordingId: string,
  trackRole: TrackRole,
): Effect.Effect<ParsedTrackStt, ProviderExecutionError> {
  return Effect.gen(function* () {
    if (!isRecord(payload)) {
      return yield* Effect.fail(
        new ProviderExecutionError({
          providerId,
          code: "invalid-response",
          message: "Expected JSON object from whisper.cpp",
        }),
      );
    }
    const entries = payload["transcription"];
    if (!Array.isArray(entries)) {
      return yield* Effect.fail(
        new ProviderExecutionError({
          providerId,
          code: "invalid-response",
          message: "Missing transcription array in whisper.cpp JSON output",
        }),
      );
    }
    const segments: TranscriptSegment[] = [];
    for (let index = 0; index < entries.length; index++) {
      const entry = entries[index];
      if (!isRecord(entry)) {
        return yield* Effect.fail(
          new ProviderExecutionError({
            providerId,
            code: "invalid-response",
            message: "Malformed whisper.cpp transcription entry",
          }),
        );
      }
      const text = readString(entry, "text")?.trim();
      if (text === undefined || text.length === 0) {
        continue;
      }
      const offsets = isRecord(entry["offsets"]) ? entry["offsets"] : undefined;
      const timestamps = isRecord(entry["timestamps"])
        ? entry["timestamps"]
        : undefined;
      const rawStart =
        (offsets !== undefined
          ? readFiniteNumber(offsets, "from")
          : undefined) ??
        (timestamps !== undefined && typeof timestamps["from"] === "string"
          ? parseSrtTimestampMs(timestamps["from"])
          : undefined);
      const rawEnd =
        (offsets !== undefined ? readFiniteNumber(offsets, "to") : undefined) ??
        (timestamps !== undefined && typeof timestamps["to"] === "string"
          ? parseSrtTimestampMs(timestamps["to"])
          : undefined);
      if (
        rawStart === undefined ||
        rawEnd === undefined ||
        rawStart < 0 ||
        rawEnd < rawStart
      ) {
        return yield* Effect.fail(
          new ProviderExecutionError({
            providerId,
            code: "invalid-response",
            message: "Invalid timing offsets in whisper.cpp output",
          }),
        );
      }
      const startMs = Math.round(rawStart);
      const endMs = Math.round(rawEnd);
      const segmentId =
        readString(entry, "segmentId") ??
        `${recordingId}:${trackRole}:${index}`;
      const words = yield* parseWhisperCppTokens(
        entry["tokens"],
        providerId,
        startMs,
        endMs,
      );
      segments.push(
        words !== undefined
          ? {
              segmentId,
              recordingId,
              trackRole,
              speakerLabel: undefined,
              startMs,
              endMs,
              text,
              words,
            }
          : {
              segmentId,
              recordingId,
              trackRole,
              speakerLabel: undefined,
              startMs,
              endMs,
              text,
            },
      );
    }
    return { segments, speakerEmbeddings: [] };
  });
}

function parseWhisperKitNativeOutput(
  payload: unknown,
  providerId: string,
  recordingId: string,
  trackRole: TrackRole,
): Effect.Effect<ParsedTrackStt, ProviderExecutionError> {
  if (!isRecord(payload)) {
    return Effect.fail(
      new ProviderExecutionError({
        providerId,
        code: "invalid-response",
        message: "Expected JSON object from WhisperKit",
      }),
    );
  }
  const rawSegments = payload["segments"];
  if (!Array.isArray(rawSegments)) {
    return Effect.fail(
      new ProviderExecutionError({
        providerId,
        code: "invalid-response",
        message: "Missing segments array in WhisperKit report",
      }),
    );
  }
  const segments: TranscriptSegment[] = [];
  for (let index = 0; index < rawSegments.length; index++) {
    const item = rawSegments[index];
    if (!isRecord(item)) {
      return Effect.fail(
        new ProviderExecutionError({
          providerId,
          code: "invalid-response",
          message: "Malformed WhisperKit segment entry",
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
          message: "Invalid timing or text in WhisperKit report",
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
        const prob = readFiniteNumber(rawWord, "probability");
        if (word === undefined || wStart === undefined || wEnd === undefined) {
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
              message: "WhisperKit word timing out of segment bounds",
            }),
          );
        }
        words.push(
          prob !== undefined
            ? { word, startMs: wordStartMs, endMs: wordEndMs, confidence: prob }
            : { word, startMs: wordStartMs, endMs: wordEndMs },
        );
      }
    }
    segments.push(
      words.length > 0
        ? {
            segmentId: `${recordingId}:${trackRole}:${index}`,
            recordingId,
            trackRole,
            speakerLabel: undefined,
            startMs: segStartMs,
            endMs: segEndMs,
            text,
            words,
          }
        : {
            segmentId: `${recordingId}:${trackRole}:${index}`,
            recordingId,
            trackRole,
            speakerLabel: undefined,
            startMs: segStartMs,
            endMs: segEndMs,
            text,
          },
    );
  }
  return Effect.succeed({ segments, speakerEmbeddings: [] });
}

function parseSherpaOnnxNativeOutput(
  payload: unknown,
  providerId: string,
  recordingId: string,
  trackRole: TrackRole,
): Effect.Effect<ParsedTrackStt, ProviderExecutionError> {
  if (!isRecord(payload)) {
    return Effect.fail(
      new ProviderExecutionError({
        providerId,
        code: "invalid-response",
        message: "Expected JSON object from sherpa-onnx",
      }),
    );
  }
  const segments: TranscriptSegment[] = [];
  const rawSegments = payload["segments"];
  if (Array.isArray(rawSegments) && rawSegments.length > 0) {
    for (let index = 0; index < rawSegments.length; index++) {
      const item = rawSegments[index];
      if (!isRecord(item)) {
        return Effect.fail(
          new ProviderExecutionError({
            providerId,
            code: "invalid-response",
            message: "Malformed segment in sherpa-onnx output",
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
            message: "Invalid timing or text in sherpa-onnx segment",
          }),
        );
      }
      segments.push({
        segmentId: `${recordingId}:${trackRole}:${index}`,
        recordingId,
        trackRole,
        speakerLabel: readString(item, "speaker"),
        startMs: Math.round(startSec * 1_000),
        endMs: Math.round(endSec * 1_000),
        text,
      });
    }
  } else {
    const text = readString(payload, "text")?.trim();
    const rawTimestamps = payload["timestamps"];
    const rawTokens = payload["tokens"];
    if (text === undefined || text.length === 0) {
      return Effect.fail(
        new ProviderExecutionError({
          providerId,
          code: "invalid-response",
          message: "Missing segments or text in sherpa-onnx output",
        }),
      );
    }
    const times: number[] = [];
    if (Array.isArray(rawTimestamps)) {
      for (const t of rawTimestamps) {
        if (typeof t === "number" && Number.isFinite(t) && t >= 0) {
          times.push(Math.round(t * 1_000));
        }
      }
    }
    const startMs = times[0] ?? 0;
    const lastTime = times[times.length - 1] ?? startMs;
    const endMs = Math.max(startMs, lastTime);
    const words: WordTiming[] = [];
    if (Array.isArray(rawTokens) && rawTokens.length === times.length) {
      for (let i = 0; i < rawTokens.length; i++) {
        const tok = rawTokens[i];
        const start = times[i];
        const next = times[i + 1] ?? endMs;
        if (typeof tok === "string" && start !== undefined) {
          const clampedEnd = Math.min(endMs, Math.max(start, next));
          if (start >= startMs && clampedEnd <= endMs) {
            words.push({
              word: tok.trim(),
              startMs: start,
              endMs: clampedEnd,
            });
          }
        }
      }
    }
    segments.push(
      words.length > 0
        ? {
            segmentId: `${recordingId}:${trackRole}:0`,
            recordingId,
            trackRole,
            speakerLabel: undefined,
            startMs,
            endMs,
            text,
            words,
          }
        : {
            segmentId: `${recordingId}:${trackRole}:0`,
            recordingId,
            trackRole,
            speakerLabel: undefined,
            startMs,
            endMs,
            text,
          },
    );
  }

  const speakerEmbeddings: SpeakerEmbedding[] = [];
  const rawEmbeddings = payload["speaker_embeddings"];
  if (Array.isArray(rawEmbeddings)) {
    for (const item of rawEmbeddings) {
      if (!isRecord(item)) continue;
      const speakerLabel = readString(item, "speaker");
      const rawVector = item["embedding"];
      if (speakerLabel === undefined || !Array.isArray(rawVector)) continue;
      const vector: number[] = [];
      let valid = true;
      for (const component of rawVector) {
        if (typeof component !== "number" || !Number.isFinite(component)) {
          valid = false;
          break;
        }
        vector.push(component);
      }
      if (valid && vector.length > 0) {
        speakerEmbeddings.push({ speakerLabel, trackRole, vector });
      }
    }
  }

  return Effect.succeed({ segments, speakerEmbeddings });
}

function createCliSttAdapter(options: {
  readonly id: string;
  readonly displayName: string;
  readonly executable: string;
  readonly defaultModel: string;
  readonly supportsDiarisation: boolean;
  readonly supportsSpeakerEmbeddings: boolean;
  readonly stages: readonly ("Transcribe" | "Diarise" | "MatchVoiceprints")[];
  readonly buildArgs: (
    trackPath: string,
    modelId: string,
    input: SttTranscribeInput,
  ) => readonly string[];
  readonly parseOutput: (
    payload: unknown,
    providerId: string,
    recordingId: string,
    trackRole: TrackRole,
  ) => Effect.Effect<ParsedTrackStt, ProviderExecutionError>;
  readonly commandRunner: CommandRunner;
}): SttProvider {
  return {
    id: options.id,
    displayName: options.displayName,
    locality: "local",
    zeroRetention: true,
    supportsDiarisation: options.supportsDiarisation,
    supportsStreaming: true,
    supportsSpeakerEmbeddings: options.supportsSpeakerEmbeddings,
    stages: options.stages,
    defaultModel: options.defaultModel,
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
        const modelId = input.modelId ?? options.defaultModel;
        const allSegments: TranscriptSegment[] = [];
        const allEmbeddings: SpeakerEmbedding[] = [];

        for (const track of input.tracks) {
          if (input.signal?.aborted === true) {
            return yield* Effect.fail(
              new ProviderExecutionError({
                providerId: options.id,
                code: "aborted",
                message: `Local execution aborted for ${options.id}`,
              }),
            );
          }
          if (input.authorizeBeforeDispatch !== undefined) {
            yield* input.authorizeBeforeDispatch();
          }
          const response = yield* Effect.tryPromise({
            try: () =>
              options.commandRunner({
                executable: options.executable,
                args: options.buildArgs(track.audioPath, modelId, input),
                signal: input.signal,
                timeoutMs: input.timeoutMs,
              }),
            catch: () =>
              new ProviderExecutionError({
                providerId: options.id,
                code:
                  input.signal?.aborted === true ? "aborted" : "command-failed",
                message:
                  input.signal?.aborted === true
                    ? `Local execution aborted for ${options.id}`
                    : `Local command execution failed for ${options.id}`,
              }),
          });
          if (response.exitCode !== 0) {
            return yield* Effect.fail(
              new ProviderExecutionError({
                providerId: options.id,
                code: "command-failed",
                message: `Local command exited with code ${response.exitCode} for ${options.id}`,
              }),
            );
          }
          const parsed = yield* parseJsonUnknown(response.stdout, options.id);
          const trackOutput = yield* options.parseOutput(
            parsed,
            options.id,
            input.recordingId,
            track.trackRole,
          );
          allSegments.push(...trackOutput.segments);
          allEmbeddings.push(...trackOutput.speakerEmbeddings);
        }

        const sortedSegments = sortTranscriptSegments(allSegments);
        return allEmbeddings.length > 0
          ? {
              providerId: options.id,
              modelId,
              locality: "local",
              segments: sortedSegments,
              speakerEmbeddings: allEmbeddings,
            }
          : {
              providerId: options.id,
              modelId,
              locality: "local",
              segments: sortedSegments,
            };
      });
    },
  };
}

export function createWhisperCppProvider(
  config: LocalCliSttConfig,
): SttProvider {
  const executable = config.executable ?? "whisper-cli";
  const defaultModel = config.defaultModel ?? "ggml-large-v3-turbo";
  return createCliSttAdapter({
    id: "local:whisper-cpp",
    displayName: "whisper.cpp",
    executable,
    defaultModel,
    supportsDiarisation: false,
    supportsSpeakerEmbeddings: false,
    stages: ["Transcribe"],
    commandRunner: config.commandRunner,
    parseOutput: parseWhisperCppNativeOutput,
    buildArgs: (trackPath, modelId, input) => {
      const args = ["-m", config.modelPath ?? modelId, "-oj", "-f", trackPath];
      if (input.language !== undefined) {
        args.push("-l", input.language);
      }
      return args;
    },
  });
}

export function createWhisperKitProvider(
  config: LocalCliSttConfig,
): SttProvider {
  const executable = config.executable ?? "whisperkit-cli";
  const defaultModel = config.defaultModel ?? "openai_whisper-large-v3_turbo";
  return createCliSttAdapter({
    id: "local:whisperkit",
    displayName: "WhisperKit",
    executable,
    defaultModel,
    supportsDiarisation: false,
    supportsSpeakerEmbeddings: false,
    stages: ["Transcribe"],
    commandRunner: config.commandRunner,
    parseOutput: parseWhisperKitNativeOutput,
    buildArgs: (trackPath, modelId, input) => {
      const args = [
        "transcribe",
        "--model",
        modelId,
        "--word-timestamps",
        "--report",
        "--audio-path",
        trackPath,
      ];
      if (input.language !== undefined) {
        args.push("--language", input.language);
      }
      return args;
    },
  });
}

export function createSherpaOnnxProvider(
  config: LocalCliSttConfig,
): SttProvider {
  const executable = config.executable ?? "sherpa-onnx-offline";
  const defaultModel = config.defaultModel ?? "sherpa-onnx-parakeet-v2";
  return createCliSttAdapter({
    id: "local:sherpa-onnx",
    displayName: "sherpa-onnx",
    executable,
    defaultModel,
    supportsDiarisation: true,
    supportsSpeakerEmbeddings: true,
    stages: ["Transcribe", "Diarise", "MatchVoiceprints"],
    commandRunner: config.commandRunner,
    parseOutput: parseSherpaOnnxNativeOutput,
    buildArgs: (trackPath, modelId, input) => {
      const args = ["--model", modelId, "--audio", trackPath];
      if (input.enableDiarisation === true) {
        args.push("--diarize");
      }
      if (input.extractSpeakerEmbeddings === true) {
        args.push("--speaker-embeddings");
      }
      return args;
    },
  });
}

function parseOpenAiCompatibleText(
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
        message: `Missing choices array from ${providerId}`,
      }),
    );
  }
  const first = choices[0];
  if (!isRecord(first) || !isRecord(first["message"])) {
    return Effect.fail(
      new ProviderExecutionError({
        providerId,
        code: "invalid-response",
        message: `Missing message object from ${providerId}`,
      }),
    );
  }
  const content = readString(first["message"], "content");
  if (content === undefined || content.trim().length === 0) {
    return Effect.fail(
      new ProviderExecutionError({
        providerId,
        code: "invalid-response",
        message: `Empty content from ${providerId}`,
      }),
    );
  }
  return Effect.succeed(content);
}

function requireValidLocalEndpoint(
  rawUrl: string,
  providerId: string,
): Effect.Effect<string, ProviderExecutionError> {
  const validated = validateLocalEndpoint(rawUrl);
  if (!validated.ok) {
    return Effect.fail(
      new ProviderExecutionError({
        providerId,
        code: "invalid-endpoint",
        message: `Local provider ${providerId} rejected endpoint (${validated.error.reason})`,
      }),
    );
  }
  return Effect.succeed(validated.value);
}

export function createOllamaProvider(config: LocalHttpLlmConfig): LlmProvider {
  const rawEndpoint = config.endpoint ?? "http://127.0.0.1:11434";
  const defaultModel = config.defaultModel ?? "qwen2.5:14b";
  const defaultEmbedModel = config.embedModel ?? "nomic-embed-text";

  return {
    id: "local:ollama",
    displayName: "Ollama",
    locality: "local",
    zeroRetention: true,
    supportsDiarisation: false,
    supportsStreaming: true,
    supportsSpeakerEmbeddings: false,
    stages: ["Minutes", "Embed"],
    defaultModel,
    generateText(
      input: LlmGenerateInput,
    ): Effect.Effect<LlmGenerateOutput, ProviderExecutionError> {
      return Effect.gen(function* () {
        const endpoint = yield* requireValidLocalEndpoint(
          rawEndpoint,
          "local:ollama",
        );
        if (input.signal?.aborted === true) {
          return yield* Effect.fail(
            new ProviderExecutionError({
              providerId: "local:ollama",
              code: "aborted",
              message: "Request aborted for local:ollama",
            }),
          );
        }
        if (input.authorizeBeforeDispatch !== undefined) {
          yield* input.authorizeBeforeDispatch();
        }
        const modelId = input.modelId ?? defaultModel;
        const body = JSON.stringify({
          model: modelId,
          stream: false,
          format: input.responseFormat === "json" ? "json" : undefined,
          messages: [
            { role: "system", content: input.systemPrompt },
            { role: "user", content: input.userPrompt },
          ],
          options:
            input.temperature !== undefined
              ? { temperature: input.temperature }
              : undefined,
        });
        const response = yield* Effect.tryPromise({
          try: () =>
            config.httpFetcher({
              url: `${endpoint}/api/chat`,
              method: "POST",
              headers: { "content-type": "application/json" },
              body,
              signal: input.signal,
              timeoutMs: input.timeoutMs,
            }),
          catch: () =>
            new ProviderExecutionError({
              providerId: "local:ollama",
              code: input.signal?.aborted === true ? "aborted" : "http-failed",
              message:
                input.signal?.aborted === true
                  ? "Request aborted for local:ollama"
                  : "Transport failure from local:ollama",
            }),
        });
        if (response.status < 200 || response.status >= 300) {
          return yield* Effect.fail(
            new ProviderExecutionError({
              providerId: "local:ollama",
              code: "http-failed",
              message: `HTTP ${response.status} from local:ollama`,
            }),
          );
        }
        const parsed = yield* parseJsonUnknown(
          response.bodyText,
          "local:ollama",
        );
        if (!isRecord(parsed) || !isRecord(parsed["message"])) {
          return yield* Effect.fail(
            new ProviderExecutionError({
              providerId: "local:ollama",
              code: "invalid-response",
              message: "Missing message in Ollama response",
            }),
          );
        }
        const text = readString(parsed["message"], "content");
        if (text === undefined || text.trim().length === 0) {
          return yield* Effect.fail(
            new ProviderExecutionError({
              providerId: "local:ollama",
              code: "invalid-response",
              message: "Empty content in Ollama response",
            }),
          );
        }
        return {
          providerId: "local:ollama",
          modelId,
          locality: "local",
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
              providerId: "local:ollama",
              code: "invalid-input",
              message: "At least one text is required for embeddings",
            }),
          );
        }
        const endpoint = yield* requireValidLocalEndpoint(
          rawEndpoint,
          "local:ollama",
        );
        if (input.authorizeBeforeDispatch !== undefined) {
          yield* input.authorizeBeforeDispatch();
        }
        const modelId = input.modelId ?? defaultEmbedModel;
        const response = yield* Effect.tryPromise({
          try: () =>
            config.httpFetcher({
              url: `${endpoint}/api/embed`,
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ model: modelId, input: input.texts }),
              signal: input.signal,
              timeoutMs: input.timeoutMs,
            }),
          catch: () =>
            new ProviderExecutionError({
              providerId: "local:ollama",
              code: input.signal?.aborted === true ? "aborted" : "http-failed",
              message: "Transport failure from local:ollama",
            }),
        });
        if (response.status < 200 || response.status >= 300) {
          return yield* Effect.fail(
            new ProviderExecutionError({
              providerId: "local:ollama",
              code: "http-failed",
              message: `HTTP ${response.status} from local:ollama`,
            }),
          );
        }
        const parsed = yield* parseJsonUnknown(
          response.bodyText,
          "local:ollama",
        );
        if (!isRecord(parsed) || !Array.isArray(parsed["embeddings"])) {
          return yield* Effect.fail(
            new ProviderExecutionError({
              providerId: "local:ollama",
              code: "invalid-response",
              message: "Missing embeddings array from local:ollama",
            }),
          );
        }
        const vectors = yield* validateFloatVectors(
          parsed["embeddings"],
          input.texts.length,
          "local:ollama",
        );
        return {
          providerId: "local:ollama",
          modelId,
          locality: "local",
          vectors,
        };
      });
    },
  };
}

function createLocalOpenAiCompatibleLlm(options: {
  readonly id: "local:mlx" | "local:llama-cpp";
  readonly displayName: string;
  readonly rawEndpoint: string;
  readonly defaultModel: string;
  readonly defaultEmbedModel: string;
  readonly stages: readonly ("Minutes" | "Embed")[];
  readonly httpFetcher: HttpFetcher;
}): LlmProvider {
  return {
    id: options.id,
    displayName: options.displayName,
    locality: "local",
    zeroRetention: true,
    supportsDiarisation: false,
    supportsStreaming: true,
    supportsSpeakerEmbeddings: false,
    stages: options.stages,
    defaultModel: options.defaultModel,
    generateText(
      input: LlmGenerateInput,
    ): Effect.Effect<LlmGenerateOutput, ProviderExecutionError> {
      return Effect.gen(function* () {
        const baseUrl = yield* requireValidLocalEndpoint(
          options.rawEndpoint,
          options.id,
        );
        if (input.signal?.aborted === true) {
          return yield* Effect.fail(
            new ProviderExecutionError({
              providerId: options.id,
              code: "aborted",
              message: `Request aborted for ${options.id}`,
            }),
          );
        }
        if (input.authorizeBeforeDispatch !== undefined) {
          yield* input.authorizeBeforeDispatch();
        }
        const modelId = input.modelId ?? options.defaultModel;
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
            options.httpFetcher({
              url: `${baseUrl}/v1/chat/completions`,
              method: "POST",
              headers: { "content-type": "application/json" },
              body,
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
        const text = yield* parseOpenAiCompatibleText(parsed, options.id);
        return {
          providerId: options.id,
          modelId,
          locality: "local",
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
        const baseUrl = yield* requireValidLocalEndpoint(
          options.rawEndpoint,
          options.id,
        );
        if (input.authorizeBeforeDispatch !== undefined) {
          yield* input.authorizeBeforeDispatch();
        }
        const modelId = input.modelId ?? options.defaultEmbedModel;
        const response = yield* Effect.tryPromise({
          try: () =>
            options.httpFetcher({
              url: `${baseUrl}/v1/embeddings`,
              method: "POST",
              headers: { "content-type": "application/json" },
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
          locality: "local",
          vectors,
        };
      });
    },
  };
}

export function createMlxProvider(config: LocalHttpLlmConfig): LlmProvider {
  return createLocalOpenAiCompatibleLlm({
    id: "local:mlx",
    displayName: "MLX LM",
    rawEndpoint: config.endpoint ?? "http://127.0.0.1:8080",
    defaultModel:
      config.defaultModel ?? "mlx-community/Qwen2.5-14B-Instruct-4bit",
    defaultEmbedModel: config.embedModel ?? "mlx-community/bge-small-en-v1.5",
    stages: ["Minutes", "Embed"],
    httpFetcher: config.httpFetcher,
  });
}

export function createLlamaCppProvider(
  config: LocalHttpLlmConfig,
): LlmProvider {
  return createLocalOpenAiCompatibleLlm({
    id: "local:llama-cpp",
    displayName: "llama.cpp",
    rawEndpoint: config.endpoint ?? "http://127.0.0.1:8081",
    defaultModel: config.defaultModel ?? "qwen2.5-14b-instruct",
    defaultEmbedModel: config.embedModel ?? "nomic-embed-text-v1.5",
    stages: ["Minutes", "Embed"],
    httpFetcher: config.httpFetcher,
  });
}
