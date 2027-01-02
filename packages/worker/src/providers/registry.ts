import {
  authoritativeProviderLocality,
  evaluateCloudWorkerEligibility,
  isOwnerLocalOnlyStage,
  stageInferenceClass,
  type JobStage,
  type RecordingPolicy,
} from "@cominutes/core";
import { Context, Effect, Layer } from "effect";
import {
  createAnthropicLlmProvider,
  createDeepgramSttProvider,
  createGoogleLlmProvider,
  createGroqSttProvider,
  createOpenAiCompatibleLlmProvider,
  createOpenAiLlmProvider,
  createOpenAiSttProvider,
  createOpenRouterLlmProvider,
  createVercelAiGatewayLlmProvider,
  createXaiLlmProvider,
} from "./cloud";
import {
  createLlamaCppProvider,
  createMlxProvider,
  createOllamaProvider,
  createSherpaOnnxProvider,
  createWhisperCppProvider,
  createWhisperKitProvider,
} from "./local";
import {
  ProviderNotFoundError,
  ProviderPolicyViolationError,
  type CommandRunner,
  type HttpFetcher,
  type LlmProvider,
  type ProviderDescriptor,
  type RegisteredProvider,
  type SecretResolver,
  type SttProvider,
} from "./types";

export type ProviderResolutionOptions = {
  readonly preferredProviderId?: string | undefined;
  readonly allowedProviderIds?: readonly string[] | undefined;
  readonly isOwnerDevice?: boolean | undefined;
};

function normalizeResolutionOptions(
  input: string | ProviderResolutionOptions | undefined,
): ProviderResolutionOptions {
  if (typeof input === "string") {
    return { preferredProviderId: input };
  }
  return input ?? {};
}

export interface ProviderRegistry {
  readonly listDescriptors: () => readonly ProviderDescriptor[];
  readonly getSttProvider: (id: string) => SttProvider | undefined;
  readonly getLlmProvider: (id: string) => LlmProvider | undefined;
  readonly resolveForStage: (
    stage: JobStage,
    recordingPolicy: RecordingPolicy,
    options?: string | ProviderResolutionOptions | undefined,
  ) => Effect.Effect<
    RegisteredProvider,
    ProviderPolicyViolationError | ProviderNotFoundError
  >;
  readonly resolveSttForStage: (
    stage: JobStage,
    recordingPolicy: RecordingPolicy,
    options?: string | ProviderResolutionOptions | undefined,
  ) => Effect.Effect<
    SttProvider,
    ProviderPolicyViolationError | ProviderNotFoundError
  >;
  readonly resolveLlmForStage: (
    stage: JobStage,
    recordingPolicy: RecordingPolicy,
    options?: string | ProviderResolutionOptions | undefined,
  ) => Effect.Effect<
    LlmProvider,
    ProviderPolicyViolationError | ProviderNotFoundError
  >;
}

export class ProviderRegistryService extends Context.Service<
  ProviderRegistryService,
  ProviderRegistry
>()("@cominutes/worker/ProviderRegistryService") {}

export function makeProviderRegistryLayer(
  registry: ProviderRegistry,
): Layer.Layer<ProviderRegistryService> {
  return Layer.succeed(ProviderRegistryService, registry);
}

function descriptorOf(entry: RegisteredProvider): ProviderDescriptor {
  const provider = entry.provider;
  return {
    id: provider.id,
    displayName: provider.displayName,
    kind: entry.kind,
    locality: provider.locality,
    zeroRetention: provider.zeroRetention,
    supportsDiarisation: provider.supportsDiarisation,
    supportsStreaming: provider.supportsStreaming,
    supportsSpeakerEmbeddings: provider.supportsSpeakerEmbeddings,
    stages: provider.stages,
    defaultModel: provider.defaultModel,
  };
}

export function createProviderRegistry(
  providers: readonly RegisteredProvider[],
): ProviderRegistry {
  const byId = new Map<string, RegisteredProvider>();
  for (const entry of providers) {
    byId.set(entry.provider.id, entry);
  }

  function resolveEntry(
    stage: JobStage,
    recordingPolicy: RecordingPolicy,
    rawOptions: string | ProviderResolutionOptions | undefined,
    requiredKind?: "stt" | "llm",
  ): Effect.Effect<
    RegisteredProvider,
    ProviderPolicyViolationError | ProviderNotFoundError
  > {
    const options = normalizeResolutionOptions(rawOptions);
    const inferenceStage = stageInferenceClass(stage);
    const ownerLocalOnly = isOwnerLocalOnlyStage(stage);
    const isOwnerDevice = options.isOwnerDevice ?? false;

    if (ownerLocalOnly && !isOwnerDevice) {
      return Effect.fail(
        new ProviderPolicyViolationError({
          providerId: options.preferredProviderId ?? "none",
          stage,
          inferenceStage,
          reason: `Stage ${stage} requires a local owner device`,
        }),
      );
    }

    const cloudAllowed =
      !ownerLocalOnly &&
      evaluateCloudWorkerEligibility(recordingPolicy, inferenceStage);
    const allowedSet =
      options.allowedProviderIds !== undefined
        ? new Set(options.allowedProviderIds)
        : undefined;

    if (options.preferredProviderId !== undefined) {
      const selected = byId.get(options.preferredProviderId);
      if (
        selected === undefined ||
        (requiredKind !== undefined && selected.kind !== requiredKind) ||
        !selected.provider.stages.includes(stage) ||
        (allowedSet !== undefined && !allowedSet.has(selected.provider.id))
      ) {
        return Effect.fail(
          new ProviderNotFoundError({
            stage,
            preferredProviderId: options.preferredProviderId,
          }),
        );
      }
      const authLocality = authoritativeProviderLocality(selected.provider.id);
      if (
        authLocality === undefined ||
        authLocality !== selected.provider.locality
      ) {
        return Effect.fail(
          new ProviderPolicyViolationError({
            providerId: selected.provider.id,
            stage,
            inferenceStage,
            reason: `Provider ${selected.provider.id} locality disagrees with authoritative prefix`,
          }),
        );
      }
      if (authLocality === "cloud" && !cloudAllowed) {
        return Effect.fail(
          new ProviderPolicyViolationError({
            providerId: selected.provider.id,
            stage,
            inferenceStage,
            reason: `Cloud provider ${selected.provider.id} is forbidden under current policy`,
          }),
        );
      }
      return Effect.succeed(selected);
    }

    const candidates = [...byId.values()].filter((entry) => {
      if (requiredKind !== undefined && entry.kind !== requiredKind) {
        return false;
      }
      if (!entry.provider.stages.includes(stage)) {
        return false;
      }
      if (allowedSet !== undefined && !allowedSet.has(entry.provider.id)) {
        return false;
      }
      const authLocality = authoritativeProviderLocality(entry.provider.id);
      if (
        authLocality === undefined ||
        authLocality !== entry.provider.locality
      ) {
        return false;
      }
      if (authLocality === "cloud" && !cloudAllowed) {
        return false;
      }
      return true;
    });

    const localCandidate = candidates.find(
      (entry) => entry.provider.locality === "local",
    );
    if (localCandidate !== undefined) {
      return Effect.succeed(localCandidate);
    }
    const first = candidates[0];
    if (first !== undefined) {
      return Effect.succeed(first);
    }
    return Effect.fail(
      new ProviderNotFoundError({ stage, preferredProviderId: undefined }),
    );
  }

  return {
    listDescriptors(): readonly ProviderDescriptor[] {
      return [...byId.values()].map(descriptorOf);
    },

    getSttProvider(id: string): SttProvider | undefined {
      const entry = byId.get(id);
      return entry !== undefined && entry.kind === "stt"
        ? entry.provider
        : undefined;
    },

    getLlmProvider(id: string): LlmProvider | undefined {
      const entry = byId.get(id);
      return entry !== undefined && entry.kind === "llm"
        ? entry.provider
        : undefined;
    },

    resolveForStage(
      stage: JobStage,
      recordingPolicy: RecordingPolicy,
      options?: string | ProviderResolutionOptions | undefined,
    ) {
      return resolveEntry(stage, recordingPolicy, options);
    },

    resolveSttForStage(
      stage: JobStage,
      recordingPolicy: RecordingPolicy,
      options?: string | ProviderResolutionOptions | undefined,
    ) {
      return resolveEntry(stage, recordingPolicy, options, "stt").pipe(
        Effect.flatMap((entry) =>
          entry.kind === "stt"
            ? Effect.succeed(entry.provider)
            : Effect.fail(
                new ProviderNotFoundError({
                  stage,
                  preferredProviderId:
                    normalizeResolutionOptions(options).preferredProviderId,
                }),
              ),
        ),
      );
    },

    resolveLlmForStage(
      stage: JobStage,
      recordingPolicy: RecordingPolicy,
      options?: string | ProviderResolutionOptions | undefined,
    ) {
      return resolveEntry(stage, recordingPolicy, options, "llm").pipe(
        Effect.flatMap((entry) =>
          entry.kind === "llm"
            ? Effect.succeed(entry.provider)
            : Effect.fail(
                new ProviderNotFoundError({
                  stage,
                  preferredProviderId:
                    normalizeResolutionOptions(options).preferredProviderId,
                }),
              ),
        ),
      );
    },
  };
}

export type DefaultProviderRegistryOptions = {
  readonly commandRunner: CommandRunner;
  readonly httpFetcher: HttpFetcher;
  readonly secretResolver: SecretResolver;
  readonly openAiCompatibleBaseUrl?: string | undefined;
  readonly ollamaEndpoint?: string | undefined;
  readonly mlxEndpoint?: string | undefined;
  readonly llamaCppEndpoint?: string | undefined;
};

export function createDefaultProviderRegistry(
  options: DefaultProviderRegistryOptions,
): ProviderRegistry {
  const cloudBase = {
    httpFetcher: options.httpFetcher,
    secretResolver: options.secretResolver,
  };

  const providers: readonly RegisteredProvider[] = [
    {
      kind: "stt",
      provider: createWhisperCppProvider({
        commandRunner: options.commandRunner,
      }),
    },
    {
      kind: "stt",
      provider: createWhisperKitProvider({
        commandRunner: options.commandRunner,
      }),
    },
    {
      kind: "stt",
      provider: createSherpaOnnxProvider({
        commandRunner: options.commandRunner,
      }),
    },
    {
      kind: "llm",
      provider: createOllamaProvider({
        httpFetcher: options.httpFetcher,
        endpoint: options.ollamaEndpoint,
      }),
    },
    {
      kind: "llm",
      provider: createMlxProvider({
        httpFetcher: options.httpFetcher,
        endpoint: options.mlxEndpoint,
      }),
    },
    {
      kind: "llm",
      provider: createLlamaCppProvider({
        httpFetcher: options.httpFetcher,
        endpoint: options.llamaCppEndpoint,
      }),
    },
    { kind: "llm", provider: createOpenAiLlmProvider(cloudBase) },
    { kind: "llm", provider: createAnthropicLlmProvider(cloudBase) },
    { kind: "llm", provider: createXaiLlmProvider(cloudBase) },
    { kind: "llm", provider: createGoogleLlmProvider(cloudBase) },
    { kind: "llm", provider: createOpenRouterLlmProvider(cloudBase) },
    { kind: "llm", provider: createVercelAiGatewayLlmProvider(cloudBase) },
    {
      kind: "llm",
      provider: createOpenAiCompatibleLlmProvider({
        ...cloudBase,
        baseUrl: options.openAiCompatibleBaseUrl ?? "https://api.openai.com/v1",
      }),
    },
    { kind: "stt", provider: createOpenAiSttProvider(cloudBase) },
    { kind: "stt", provider: createDeepgramSttProvider(cloudBase) },
    { kind: "stt", provider: createGroqSttProvider(cloudBase) },
  ];

  return createProviderRegistry(providers);
}
