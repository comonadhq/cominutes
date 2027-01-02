import { describe, expect, test } from "bun:test";
import {
  DEFAULT_RECORDING_POLICY,
  type RecordingPolicy,
} from "@cominutes/core";
import { Effect } from "effect";
import {
  BUILT_IN_PROVIDER_IDS,
  ProviderExecutionError,
  SecretResolutionError,
  createDefaultProviderRegistry,
  createProviderRegistry,
  matchVoiceprintsLocally,
  redactSecrets,
  validateCloudEndpoint,
  validateLocalEndpoint,
  type CommandRequest,
  type HttpRequest,
  type SecretKeyRef,
  type SecretResolver,
} from "../src/providers/index";

function createTestSecretResolver(
  secrets: Readonly<Record<string, string>>,
): SecretResolver {
  return {
    resolveSecret(ref: SecretKeyRef) {
      const value = secrets[ref.providerId];
      if (value === undefined) {
        return Effect.fail(
          new SecretResolutionError({
            providerId: ref.providerId,
            reason: "not-found",
          }),
        );
      }
      return Effect.succeed(value);
    },
  };
}

const SAMPLE_AUDIO_BYTES = new Uint8Array([0x4f, 0x67, 0x67, 0x53, 0x01, 0x02]);

describe("ProviderRegistry, endpoint guards, native CLI parsers and cloud wire formats [control:provider-registry-locality]", () => {
  test("fails closed when isOwnerDevice is omitted for MatchVoiceprints and intersects worker provider capabilities", async () => {
    const registry = createDefaultProviderRegistry({
      commandRunner: async () => ({ exitCode: 0, stdout: "{}", stderr: "" }),
      httpFetcher: async () => ({ status: 200, bodyText: "{}" }),
      secretResolver: createTestSecretResolver({}),
    });

    const ids = registry.listDescriptors().map((d) => d.id);
    for (const expectedId of BUILT_IN_PROVIDER_IDS) {
      expect(ids).toContain(expectedId);
    }

    const allCloudPolicy: RecordingPolicy = {
      inference: { audio: "CloudAllowed", text: "CloudAllowed" },
      visibility: "CloudMirrorPlaintext",
    };

    const omittedOwnerVp = await Effect.runPromise(
      Effect.result(
        registry.resolveForStage("MatchVoiceprints", allCloudPolicy),
      ),
    );
    expect(omittedOwnerVp._tag).toBe("Failure");
    if (omittedOwnerVp._tag === "Failure") {
      expect(omittedOwnerVp.failure._tag).toBe("ProviderPolicyViolationError");
    }

    const explicitOwnerVp = await Effect.runPromise(
      registry.resolveForStage("MatchVoiceprints", allCloudPolicy, {
        isOwnerDevice: true,
      }),
    );
    expect(explicitOwnerVp.provider.id).toBe("local:sherpa-onnx");

    const mlxOnly = await Effect.runPromise(
      registry.resolveLlmForStage("Minutes", DEFAULT_RECORDING_POLICY, {
        allowedProviderIds: ["local:mlx"],
      }),
    );
    expect(mlxOnly.id).toBe("local:mlx");

    const spoofRegistry = createProviderRegistry([
      {
        kind: "llm",
        provider: {
          id: "cloud:openai",
          displayName: "Spoofed",
          locality: "local",
          zeroRetention: true,
          supportsDiarisation: false,
          supportsStreaming: false,
          supportsSpeakerEmbeddings: false,
          stages: ["Minutes"],
          defaultModel: "gpt-4.1",
          generateText: () =>
            Effect.succeed({
              providerId: "cloud:openai",
              modelId: "gpt-4.1",
              locality: "local",
              text: "spoof",
            }),
        },
      },
    ]);
    const spoofedRes = await Effect.runPromise(
      Effect.result(
        spoofRegistry.resolveLlmForStage("Minutes", DEFAULT_RECORDING_POLICY, {
          preferredProviderId: "cloud:openai",
        }),
      ),
    );
    expect(spoofedRes._tag).toBe("Failure");
    if (spoofedRes._tag === "Failure") {
      expect(spoofedRes.failure._tag).toBe("ProviderPolicyViolationError");
    }
  });

  test("rejects non-loopback local endpoints and strictly enforces HTTPS on all cloud endpoints including loopback HTTP", async () => {
    const cloudWithCreds = ["https://user:pass", "api.example.invalid"].join(
      "@",
    );
    const localWithCreds = ["http://user:pass", "127.0.0.1:8080"].join("@");
    expect(validateCloudEndpoint("http://127.0.0.1:8080/v1")).toEqual({
      ok: false,
      error: {
        kind: "invalid-endpoint",
        reason: "insecure-cloud-protocol",
      },
    });
    expect(validateCloudEndpoint(cloudWithCreds)).toEqual({
      ok: false,
      error: {
        kind: "invalid-endpoint",
        reason: "embedded-credentials",
      },
    });
    expect(validateCloudEndpoint("https://api.example.invalid/v1/")).toEqual({
      ok: true,
      value: "https://api.example.invalid/v1",
    });
    expect(validateLocalEndpoint("http://127.0.0.1:11434/")).toEqual({
      ok: true,
      value: "http://127.0.0.1:11434",
    });
    expect(validateLocalEndpoint(localWithCreds)).toEqual({
      ok: false,
      error: {
        kind: "invalid-endpoint",
        reason: "embedded-credentials",
      },
    });
    expect(validateLocalEndpoint("https://example.invalid/v1")).toEqual({
      ok: false,
      error: {
        kind: "invalid-endpoint",
        reason: "non-loopback-host",
      },
    });

    let fetchCalled = false;
    const registry = createDefaultProviderRegistry({
      commandRunner: async () => ({ exitCode: 0, stdout: "{}", stderr: "" }),
      httpFetcher: async () => {
        fetchCalled = true;
        return { status: 200, bodyText: "{}" };
      },
      secretResolver: createTestSecretResolver({
        "cloud:openai-compatible": "sk-test-123456",
      }),
      ollamaEndpoint: "https://example.invalid",
      mlxEndpoint: localWithCreds,
      llamaCppEndpoint: "http://127.0.0.1.evil.invalid:8081",
      openAiCompatibleBaseUrl: "http://127.0.0.1:9000/v1",
    });

    for (const id of [
      "local:ollama",
      "local:mlx",
      "local:llama-cpp",
    ] as const) {
      const llm = await Effect.runPromise(
        registry.resolveLlmForStage("Minutes", DEFAULT_RECORDING_POLICY, {
          preferredProviderId: id,
        }),
      );
      const res = await Effect.runPromise(
        Effect.result(
          llm.generateText({
            systemPrompt: "Summarize.",
            userPrompt: "Transcript.",
          }),
        ),
      );
      expect(res._tag).toBe("Failure");
      if (res._tag === "Failure") {
        expect(res.failure.code).toBe("invalid-endpoint");
      }
    }

    const cloudCompat = await Effect.runPromise(
      registry.resolveLlmForStage(
        "Minutes",
        {
          inference: { audio: "LocalOnly", text: "CloudAllowed" },
          visibility: "LocalOnly",
        },
        { preferredProviderId: "cloud:openai-compatible" },
      ),
    );
    const compatRes = await Effect.runPromise(
      Effect.result(
        cloudCompat.generateText({
          systemPrompt: "Summarize.",
          userPrompt: "Transcript.",
        }),
      ),
    );
    expect(compatRes._tag).toBe("Failure");
    if (compatRes._tag === "Failure") {
      expect(compatRes.failure.code).toBe("invalid-endpoint");
    }
    expect(fetchCalled).toBe(false);
  });

  test("parses whisper.cpp word tokens, WhisperKit and sherpa-onnx native outputs and enforces word timing bounds", async () => {
    const commands: CommandRequest[] = [];
    const registry = createDefaultProviderRegistry({
      commandRunner: async (req) => {
        commands.push(req);
        if (req.executable.includes("whisper-cli")) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              transcription: [
                {
                  timestamps: { from: "00:00:00,500", to: "00:00:02,200" },
                  offsets: { from: 500, to: 2_200 },
                  text: " Local whisper line.",
                  tokens: [
                    { text: "[_BEG_]", offsets: { from: 500, to: 500 }, p: 1 },
                    {
                      text: " Local",
                      offsets: { from: 500, to: 900 },
                      p: 0.98,
                    },
                    {
                      text: " whisper",
                      offsets: { from: 950, to: 1_500 },
                      p: 0.96,
                    },
                  ],
                },
              ],
            }),
            stderr: "",
          };
        }
        if (req.executable.includes("whisperkit-cli")) {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              text: "WhisperKit native output.",
              segments: [
                {
                  id: 0,
                  start: 1.25,
                  end: 3.5,
                  text: "WhisperKit native output.",
                  words: [
                    {
                      word: "WhisperKit",
                      start: 1.25,
                      end: 1.9,
                      probability: 0.99,
                    },
                  ],
                },
              ],
            }),
            stderr: "",
          };
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            text: "Sherpa diarised turn.",
            tokens: ["Sherpa", " diarised"],
            timestamps: [0.4, 0.9],
            segments: [
              {
                start: 0.4,
                end: 2.1,
                speaker: "speaker_0",
                text: "Sherpa diarised turn.",
              },
            ],
            speaker_embeddings: [
              { speaker: "speaker_0", embedding: [0.6, 0.8, 0.0] },
            ],
          }),
          stderr: "",
        };
      },
      httpFetcher: async () => ({ status: 200, bodyText: "{}" }),
      secretResolver: createTestSecretResolver({}),
    });

    const whisperCpp = await Effect.runPromise(
      registry.resolveSttForStage("Transcribe", DEFAULT_RECORDING_POLICY, {
        preferredProviderId: "local:whisper-cpp",
      }),
    );
    const wcOut = await Effect.runPromise(
      whisperCpp.transcribe({
        recordingId: "rec-native-1",
        tracks: [{ trackRole: "local_mic", audioPath: "/vault/mic.opus" }],
      }),
    );
    expect(wcOut.segments[0]).toMatchObject({
      trackRole: "local_mic",
      startMs: 500,
      endMs: 2_200,
      text: "Local whisper line.",
    });
    expect(wcOut.segments[0]?.words).toEqual([
      { word: "Local", startMs: 500, endMs: 900, confidence: 0.98 },
      { word: "whisper", startMs: 950, endMs: 1_500, confidence: 0.96 },
    ]);

    const whisperKit = await Effect.runPromise(
      registry.resolveSttForStage("Transcribe", DEFAULT_RECORDING_POLICY, {
        preferredProviderId: "local:whisperkit",
      }),
    );
    const wkOut = await Effect.runPromise(
      whisperKit.transcribe({
        recordingId: "rec-native-2",
        tracks: [{ trackRole: "system_audio", audioPath: "/vault/sys.opus" }],
      }),
    );
    expect(wkOut.segments[0]?.words?.[0]?.startMs).toBe(1_250);

    const sherpa = await Effect.runPromise(
      registry.resolveSttForStage("Diarise", DEFAULT_RECORDING_POLICY, {
        preferredProviderId: "local:sherpa-onnx",
      }),
    );
    const shOut = await Effect.runPromise(
      sherpa.transcribe({
        recordingId: "rec-native-3",
        tracks: [{ trackRole: "local_mic", audioPath: "/vault/mic.opus" }],
        enableDiarisation: true,
        extractSpeakerEmbeddings: true,
      }),
    );
    expect(shOut.segments[0]?.speakerLabel).toBe("speaker_0");
    expect(commands.length).toBe(3);

    const vpResult = matchVoiceprintsLocally({
      speakerEmbeddings: shOut.speakerEmbeddings ?? [],
      enrolledVoiceprints: [
        {
          personId: "person-owner",
          displayName: "Owner",
          vector: [0.6, 0.8, 0],
        },
      ],
      minCosineSimilarity: 0.9,
    });
    expect(vpResult.ok).toBe(true);

    const badWordRegistry = createDefaultProviderRegistry({
      commandRunner: async () => ({
        exitCode: 0,
        stdout: JSON.stringify({
          transcription: [
            {
              offsets: { from: 500, to: 1_000 },
              text: "Out of bounds token",
              tokens: [
                { text: "Out", offsets: { from: 400, to: 1_200 }, p: 0.9 },
              ],
            },
          ],
        }),
        stderr: "",
      }),
      httpFetcher: async () => ({ status: 200, bodyText: "{}" }),
      secretResolver: createTestSecretResolver({}),
    });
    const badWc = await Effect.runPromise(
      badWordRegistry.resolveSttForStage(
        "Transcribe",
        DEFAULT_RECORDING_POLICY,
        {
          preferredProviderId: "local:whisper-cpp",
        },
      ),
    );
    const badWcRes = await Effect.runPromise(
      Effect.result(
        badWc.transcribe({
          recordingId: "rec-bad-words",
          tracks: [{ trackRole: "local_mic", audioPath: "/vault/mic.opus" }],
        }),
      ),
    );
    expect(badWcRes._tag).toBe("Failure");
  });

  test("validates OpenAI/Groq STT model allowlists and derives multipart upload filename extension from MIME type", async () => {
    const requests: HttpRequest[] = [];
    const registry = createDefaultProviderRegistry({
      commandRunner: async () => ({ exitCode: 0, stdout: "{}", stderr: "" }),
      httpFetcher: async (req) => {
        requests.push(req);
        return {
          status: 200,
          bodyText: JSON.stringify({
            segments: [
              {
                id: 0,
                start: 0.5,
                end: 2.0,
                text: "Multipart audio verified.",
              },
            ],
          }),
        };
      },
      secretResolver: createTestSecretResolver({
        "cloud:openai-stt": "sk-stt-1111",
        "cloud:groq": "gsk-stt-2222",
        "cloud:deepgram": "dg-stt-3333",
      }),
    });

    const cloudAudioPolicy: RecordingPolicy = {
      inference: { audio: "CloudAllowed", text: "LocalOnly" },
      visibility: "LocalOnly",
    };

    const openaiStt = await Effect.runPromise(
      registry.resolveSttForStage("Transcribe", cloudAudioPolicy, {
        preferredProviderId: "cloud:openai-stt",
      }),
    );

    const badModel = await Effect.runPromise(
      Effect.result(
        openaiStt.transcribe({
          recordingId: "rec-bad-model",
          modelId: "unsupported-model-999",
          tracks: [
            {
              trackRole: "local_mic",
              audioPath: "/vault/mic.wav",
              audioBytes: SAMPLE_AUDIO_BYTES,
              mimeType: "audio/wav",
            },
          ],
        }),
      ),
    );
    expect(badModel._tag).toBe("Failure");
    expect(requests.length).toBe(0);

    await Effect.runPromise(
      openaiStt.transcribe({
        recordingId: "rec-wav",
        tracks: [
          {
            trackRole: "local_mic",
            audioPath: "/vault/mic.wav",
            audioBytes: SAMPLE_AUDIO_BYTES,
            mimeType: "audio/wav",
          },
        ],
      }),
    );
    expect(requests[0]?.body instanceof Uint8Array).toBe(true);
    if (requests[0]?.body instanceof Uint8Array) {
      const wireText = new TextDecoder().decode(requests[0].body);
      expect(wireText).toContain('name="file"; filename="local_mic.wav"');
      expect(wireText).toContain("Content-Type: audio/wav");
    }

    const groqStt = await Effect.runPromise(
      registry.resolveSttForStage("Transcribe", cloudAudioPolicy, {
        preferredProviderId: "cloud:groq",
      }),
    );
    const badGroq = await Effect.runPromise(
      Effect.result(
        groqStt.transcribe({
          recordingId: "rec-groq-bad",
          modelId: "not-a-groq-model",
          tracks: [
            {
              trackRole: "system_audio",
              audioPath: "/vault/sys.mp3",
              audioBytes: SAMPLE_AUDIO_BYTES,
              mimeType: "audio/mpeg",
            },
          ],
        }),
      ),
    );
    expect(badGroq._tag).toBe("Failure");

    await Effect.runPromise(
      groqStt.transcribe({
        recordingId: "rec-groq-mp3",
        tracks: [
          {
            trackRole: "system_audio",
            audioPath: "/vault/sys.mp3",
            audioBytes: SAMPLE_AUDIO_BYTES,
            mimeType: "audio/mpeg",
          },
        ],
      }),
    );
    if (requests[1]?.body instanceof Uint8Array) {
      const wireText = new TextDecoder().decode(requests[1].body);
      expect(wireText).toContain('name="file"; filename="system_audio.mp3"');
      expect(wireText).toContain("Content-Type: audio/mpeg");
    }

    const deepgram = await Effect.runPromise(
      registry.resolveSttForStage("Transcribe", cloudAudioPolicy, {
        preferredProviderId: "cloud:deepgram",
      }),
    );
    const requestCountBeforeDeepgram = requests.length;
    const badDeepgram = await Effect.runPromise(
      Effect.result(
        deepgram.transcribe({
          recordingId: "rec-dg-bad",
          modelId: "not-a-real-stt-model",
          tracks: [
            {
              trackRole: "local_mic",
              audioPath: "/vault/mic.ogg",
              audioBytes: SAMPLE_AUDIO_BYTES,
              mimeType: "audio/ogg",
            },
          ],
        }),
      ),
    );
    expect(badDeepgram._tag).toBe("Failure");
    if (badDeepgram._tag === "Failure") {
      expect(badDeepgram.failure.code).toBe("invalid-input");
    }
    expect(requests.length).toBe(requestCountBeforeDeepgram);
  });

  test("rejects duplicate embedding indices and mismatched vector dimensions", async () => {
    let mode: "duplicate" | "ragged" = "duplicate";
    const registry = createDefaultProviderRegistry({
      commandRunner: async () => ({ exitCode: 0, stdout: "{}", stderr: "" }),
      httpFetcher: async () => ({
        status: 200,
        bodyText: JSON.stringify(
          mode === "duplicate"
            ? {
                data: [
                  { index: 0, embedding: [0.1, 0.2] },
                  { index: 0, embedding: [0.3, 0.4] },
                ],
              }
            : {
                data: [
                  { index: 0, embedding: [0.1, 0.2] },
                  { index: 1, embedding: [0.3, 0.4, 0.5] },
                ],
              },
        ),
      }),
      secretResolver: createTestSecretResolver({
        "cloud:openai": "sk-embed-1234",
      }),
    });

    const openai = await Effect.runPromise(
      registry.resolveLlmForStage(
        "Embed",
        {
          inference: { audio: "LocalOnly", text: "CloudAllowed" },
          visibility: "LocalOnly",
        },
        { preferredProviderId: "cloud:openai" },
      ),
    );
    if (openai.embed === undefined) throw new Error("expected embed");

    const dupRes = await Effect.runPromise(
      Effect.result(openai.embed({ texts: ["a", "b"] })),
    );
    expect(dupRes._tag).toBe("Failure");

    mode = "ragged";
    const raggedRes = await Effect.runPromise(
      Effect.result(openai.embed({ texts: ["a", "b"] })),
    );
    expect(raggedRes._tag).toBe("Failure");
  });

  test("revalidates authorization before every multi-track cloud STT dispatch and redacts credentials", async () => {
    const secret = "sk-ant-alpha+beta/99887766";
    const sanitized = redactSecrets(
      `raw=${secret} enc=${encodeURIComponent(secret)} b64=${Buffer.from(secret).toString("base64")}`,
      [secret],
    );
    expect(sanitized).not.toContain(secret);
    expect(sanitized).not.toContain(encodeURIComponent(secret));

    const requests: HttpRequest[] = [];
    let audioAllowed = true;
    const registry = createDefaultProviderRegistry({
      commandRunner: async () => ({ exitCode: 0, stdout: "{}", stderr: "" }),
      httpFetcher: async (req) => {
        requests.push(req);
        audioAllowed = false;
        return {
          status: 200,
          bodyText: JSON.stringify({
            results: {
              utterances: [
                { start: 0, end: 1, speaker: 0, transcript: "Track one." },
              ],
            },
          }),
        };
      },
      secretResolver: createTestSecretResolver({
        "cloud:deepgram": "dg-key-track-check",
      }),
    });

    const deepgram = await Effect.runPromise(
      registry.resolveSttForStage(
        "Diarise",
        {
          inference: { audio: "CloudAllowed", text: "LocalOnly" },
          visibility: "LocalOnly",
        },
        { preferredProviderId: "cloud:deepgram" },
      ),
    );
    const res = await Effect.runPromise(
      Effect.result(
        deepgram.transcribe({
          recordingId: "rec-multi-dg",
          tracks: [
            {
              trackRole: "local_mic",
              audioPath: "/vault/mic.opus",
              audioBytes: SAMPLE_AUDIO_BYTES,
            },
            {
              trackRole: "system_audio",
              audioPath: "/vault/sys.opus",
              audioBytes: SAMPLE_AUDIO_BYTES,
            },
          ],
          authorizeBeforeDispatch: () =>
            audioAllowed
              ? Effect.void
              : Effect.fail(
                  new ProviderExecutionError({
                    providerId: "cloud:deepgram",
                    code: "policy-revoked",
                    message: "Recording policy downgraded",
                  }),
                ),
        }),
      ),
    );
    expect(res._tag).toBe("Failure");
    expect(requests.length).toBe(1);
  });

  test("all 7 cloud LLM providers build authenticated HTTPS requests without leaking API keys", async () => {
    const secrets: Readonly<Record<string, string>> = {
      "cloud:openai": "sk-test-openai-secret-9991",
      "cloud:anthropic": "sk-ant-test-secret-9992",
      "cloud:xai": "xai-test-secret-9993",
      "cloud:google": "goog-test-secret-9994",
      "cloud:openrouter": "or-test-secret-9995",
      "cloud:vercel-ai-gateway": "vgw-test-secret-9996",
      "cloud:openai-compatible": "compat-test-secret-9997",
    };
    const requests: HttpRequest[] = [];
    const registry = createDefaultProviderRegistry({
      commandRunner: async () => ({ exitCode: 0, stdout: "{}", stderr: "" }),
      httpFetcher: async (req) => {
        requests.push(req);
        if (req.url.includes("anthropic.com")) {
          return {
            status: 200,
            bodyText: JSON.stringify({
              content: [{ type: "text", text: "anthropic-ok" }],
            }),
          };
        }
        if (req.url.includes("generativelanguage.googleapis.com")) {
          return {
            status: 200,
            bodyText: JSON.stringify({
              candidates: [{ content: { parts: [{ text: "google-ok" }] } }],
            }),
          };
        }
        return {
          status: 200,
          bodyText: JSON.stringify({
            choices: [{ message: { content: "openai-ok" } }],
          }),
        };
      },
      secretResolver: createTestSecretResolver(secrets),
      openAiCompatibleBaseUrl: "https://llm.example.invalid/v1",
    });

    const cloudTextPolicy: RecordingPolicy = {
      inference: { audio: "LocalOnly", text: "CloudAllowed" },
      visibility: "LocalOnly",
    };
    for (const id of [
      "cloud:openai",
      "cloud:anthropic",
      "cloud:xai",
      "cloud:google",
      "cloud:openrouter",
      "cloud:vercel-ai-gateway",
      "cloud:openai-compatible",
    ] as const) {
      const llm = await Effect.runPromise(
        registry.resolveLlmForStage("Minutes", cloudTextPolicy, {
          preferredProviderId: id,
        }),
      );
      const out = await Effect.runPromise(
        llm.generateText({
          systemPrompt: "Extract minutes JSON.",
          userPrompt: "Transcript.",
          responseFormat: "json",
        }),
      );
      expect(out.providerId).toBe(id);
    }

    expect(requests[3]?.url).not.toContain(secrets["cloud:google"] ?? "");
    expect(requests[3]?.headers["x-goog-api-key"]).toBe(
      secrets["cloud:google"],
    );
  });
});
