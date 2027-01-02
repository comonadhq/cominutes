import { liveUnavailable } from "../moment-contract";
import {
  DEFAULT_RECORDING_POLICY,
  err,
  ok,
  parseBlobId,
  type BlobId,
  type MinutesArtefact,
  type RecordingPolicy,
  type RecordingRecord,
  type TranscriptSegmentRecord,
} from "@cominutes/core";
import type {
  CaptureLifecycleState,
  CaptureTelemetryEvent,
} from "../capture/types";
import type { CredentialSummary } from "../credentials/store";
import type {
  DesktopScratchpad,
  PersistedPlaudSummary,
} from "../db/desktop-store";
import type {
  DesktopPreloadApi,
  DesktopRecordingDetail,
} from "../ipc-contract";
import {
  CLOUD_PROVIDER_IDS,
  DEFAULT_DESKTOP_PROVIDER_ROUTING,
  buildMediaBlobUrl,
  type CloudProviderId,
  type DesktopProviderRouting,
} from "../shared-constants";
import type { DesktopProviderInfo } from "../worker-engine";

function syntheticBlobId(hexDigit: string): BlobId {
  const parsed = parseBlobId(hexDigit.repeat(64));
  if (!parsed.ok) {
    throw new Error("Invalid synthetic demo BlobId");
  }
  return parsed.value;
}

function wavePeaks(seed: number, count = 64): readonly number[] {
  const out: number[] = [];
  for (let i = 0; i < count; i++) {
    const envelope =
      0.35 +
      0.45 * Math.abs(Math.sin((i + seed) * 0.28)) +
      0.2 * Math.abs(Math.cos((i * 1.7 + seed) * 0.55));
    out.push(Math.min(250, Math.max(18, Math.round(envelope * 235))));
  }
  return out;
}

const DEMO_PROVIDERS: readonly DesktopProviderInfo[] = [
  {
    id: "local:whisper-cpp",
    displayName: "whisper.cpp",
    kind: "stt",
    locality: "local",
    zeroRetention: true,
    supportsDiarisation: false,
    supportsStreaming: true,
    supportsSpeakerEmbeddings: false,
    stages: ["Transcribe"],
    defaultModel: "ggml-large-v3-turbo",
    credentialConfigured: null,
    retentionNote:
      "Runs offline via whisper.cpp; audio never leaves your device.",
  },
  {
    id: "local:whisperkit",
    displayName: "WhisperKit",
    kind: "stt",
    locality: "local",
    zeroRetention: true,
    supportsDiarisation: false,
    supportsStreaming: true,
    supportsSpeakerEmbeddings: false,
    stages: ["Transcribe"],
    defaultModel: "openai_whisper-large-v3_turbo",
    credentialConfigured: null,
    retentionNote:
      "Runs offline on Apple Silicon via Core ML; zero external retention.",
  },
  {
    id: "local:sherpa-onnx",
    displayName: "sherpa-onnx",
    kind: "stt",
    locality: "local",
    zeroRetention: true,
    supportsDiarisation: true,
    supportsStreaming: true,
    supportsSpeakerEmbeddings: true,
    stages: ["Transcribe", "Diarise", "MatchVoiceprints"],
    defaultModel: "sherpa-onnx-parakeet-v2",
    credentialConfigured: null,
    retentionNote:
      "Runs offline via ONNX Runtime; supports local diarization and embeddings.",
  },
  {
    id: "local:ollama",
    displayName: "Ollama",
    kind: "llm",
    locality: "local",
    zeroRetention: true,
    supportsDiarisation: false,
    supportsStreaming: true,
    supportsSpeakerEmbeddings: false,
    stages: ["Minutes", "Embed"],
    defaultModel: "qwen2.5:14b",
    credentialConfigured: null,
    retentionNote:
      "Runs locally on loopback; transcript text never leaves your device.",
  },
  {
    id: "local:mlx",
    displayName: "MLX",
    kind: "llm",
    locality: "local",
    zeroRetention: true,
    supportsDiarisation: false,
    supportsStreaming: true,
    supportsSpeakerEmbeddings: false,
    stages: ["Minutes", "Embed"],
    defaultModel: "mlx-community/Qwen2.5-14B-Instruct-4bit",
    credentialConfigured: null,
    retentionNote:
      "Runs locally on Apple Silicon MLX; zero external data retention.",
  },
  {
    id: "local:llama-cpp",
    displayName: "llama.cpp",
    kind: "llm",
    locality: "local",
    zeroRetention: true,
    supportsDiarisation: false,
    supportsStreaming: true,
    supportsSpeakerEmbeddings: false,
    stages: ["Minutes", "Embed"],
    defaultModel: "local-gguf",
    credentialConfigured: null,
    retentionNote:
      "Runs locally via llama.cpp loopback server; zero external retention.",
  },
  {
    id: "cloud:openai",
    displayName: "OpenAI",
    kind: "llm",
    locality: "cloud",
    zeroRetention: false,
    supportsDiarisation: false,
    supportsStreaming: true,
    supportsSpeakerEmbeddings: false,
    stages: ["Minutes", "Embed"],
    defaultModel: "gpt-4.1",
    credentialConfigured: false,
    retentionNote:
      "Opt-in cloud API; requires CloudAllowed text policy and safeStorage key.",
  },
  {
    id: "cloud:anthropic",
    displayName: "Anthropic",
    kind: "llm",
    locality: "cloud",
    zeroRetention: false,
    supportsDiarisation: false,
    supportsStreaming: true,
    supportsSpeakerEmbeddings: false,
    stages: ["Minutes"],
    defaultModel: "claude-sonnet-4-20250514",
    credentialConfigured: false,
    retentionNote:
      "Opt-in cloud API; requires CloudAllowed text policy and safeStorage key.",
  },
  {
    id: "cloud:xai",
    displayName: "xAI",
    kind: "llm",
    locality: "cloud",
    zeroRetention: false,
    supportsDiarisation: false,
    supportsStreaming: true,
    supportsSpeakerEmbeddings: false,
    stages: ["Minutes", "Embed"],
    defaultModel: "grok-3",
    credentialConfigured: false,
    retentionNote:
      "Opt-in cloud API; requires CloudAllowed text policy and safeStorage key.",
  },
  {
    id: "cloud:google",
    displayName: "Google Gemini",
    kind: "llm",
    locality: "cloud",
    zeroRetention: false,
    supportsDiarisation: false,
    supportsStreaming: true,
    supportsSpeakerEmbeddings: false,
    stages: ["Minutes"],
    defaultModel: "gemini-2.5-pro",
    credentialConfigured: false,
    retentionNote:
      "Opt-in cloud API; requires CloudAllowed text policy and safeStorage key.",
  },
  {
    id: "cloud:openrouter",
    displayName: "OpenRouter",
    kind: "llm",
    locality: "cloud",
    zeroRetention: false,
    supportsDiarisation: false,
    supportsStreaming: true,
    supportsSpeakerEmbeddings: false,
    stages: ["Minutes", "Embed"],
    defaultModel: "anthropic/claude-sonnet-4",
    credentialConfigured: false,
    retentionNote:
      "Opt-in routed cloud API; requires CloudAllowed text policy and safeStorage key.",
  },
  {
    id: "cloud:vercel-ai-gateway",
    displayName: "Vercel AI Gateway",
    kind: "llm",
    locality: "cloud",
    zeroRetention: false,
    supportsDiarisation: false,
    supportsStreaming: true,
    supportsSpeakerEmbeddings: false,
    stages: ["Minutes", "Embed"],
    defaultModel: "openai/gpt-4.1",
    credentialConfigured: false,
    retentionNote:
      "Opt-in cloud gateway; requires CloudAllowed text policy and safeStorage key.",
  },
  {
    id: "cloud:openai-compatible",
    displayName: "OpenAI-Compatible",
    kind: "llm",
    locality: "cloud",
    zeroRetention: false,
    supportsDiarisation: false,
    supportsStreaming: true,
    supportsSpeakerEmbeddings: false,
    stages: ["Minutes", "Embed"],
    defaultModel: "default",
    credentialConfigured: false,
    retentionNote:
      "Opt-in custom remote endpoint; requires CloudAllowed text policy.",
  },
  {
    id: "cloud:openai-stt",
    displayName: "OpenAI STT",
    kind: "stt",
    locality: "cloud",
    zeroRetention: false,
    supportsDiarisation: false,
    supportsStreaming: false,
    supportsSpeakerEmbeddings: false,
    stages: ["Transcribe"],
    defaultModel: "gpt-4o-transcribe",
    credentialConfigured: false,
    retentionNote:
      "Opt-in cloud speech API; requires CloudAllowed audio policy and safeStorage key.",
  },
  {
    id: "cloud:deepgram",
    displayName: "Deepgram",
    kind: "stt",
    locality: "cloud",
    zeroRetention: false,
    supportsDiarisation: true,
    supportsStreaming: true,
    supportsSpeakerEmbeddings: false,
    stages: ["Transcribe", "Diarise"],
    defaultModel: "nova-3",
    credentialConfigured: false,
    retentionNote:
      "Opt-in cloud speech API; requires CloudAllowed audio policy and safeStorage key.",
  },
  {
    id: "cloud:groq",
    displayName: "Groq STT",
    kind: "stt",
    locality: "cloud",
    zeroRetention: false,
    supportsDiarisation: false,
    supportsStreaming: false,
    supportsSpeakerEmbeddings: false,
    stages: ["Transcribe"],
    defaultModel: "whisper-large-v3-turbo",
    credentialConfigured: false,
    retentionNote:
      "Opt-in cloud speech API; requires CloudAllowed audio policy and safeStorage key.",
  },
];

type MutableDemoMeeting = {
  record: RecordingRecord;
  segments: TranscriptSegmentRecord[];
  scratchpad: DesktopScratchpad;
  minutesRevisions: MinutesArtefact[];
  plaudSummaries: PersistedPlaudSummary[];
};

export function createDemoPreloadApi(options?: {
  readonly initialRecording?: boolean;
}): DesktopPreloadApi {
  const micBlob = syntheticBlobId("a");
  const sysBlob = syntheticBlobId("b");
  const plaudBleBlob = syntheticBlobId("c");
  const plaudExpBlob = syntheticBlobId("d");

  const baseNow = Date.UTC(2027, 0, 2, 9, 30, 0);
  const meetings = new Map<string, MutableDemoMeeting>();

  const archRecId = "capture:demo-arch-sync";
  const archSegments: TranscriptSegmentRecord[] = [
    {
      segmentId: "seg-arch-0",
      recordingId: archRecId,
      trackRole: "local_mic",
      speakerLabel: "Vault Owner",
      startMs: 0,
      endMs: 14_200,
      text: "Welcome to the Q1 Local-First Vault Architecture review. Every audio track stays sealed on local storage as 48 kHz Ogg Opus.",
      revision: 1,
    },
    {
      segmentId: "seg-arch-1",
      recordingId: archRecId,
      trackRole: "system_audio",
      speakerLabel: "Speaker A",
      startMs: 14_600,
      endMs: 31_400,
      text: "Confirmed. Core Audio Process Taps keep local mic and system audio on separate tracks with two-second crash-safe flush intervals.",
      revision: 1,
    },
    {
      segmentId: "seg-arch-2",
      recordingId: archRecId,
      trackRole: "local_mic",
      speakerLabel: "Vault Owner",
      startMs: 32_000,
      endMs: 49_500,
      text: "Let us keep LocalOnly as the default across both InferencePolicy and McpVisibility, and require explicit owner confirmation before any cloud transition.",
      revision: 1,
    },
    {
      segmentId: "seg-arch-3",
      recordingId: archRecId,
      trackRole: "system_audio",
      speakerLabel: "Speaker B",
      startMs: 50_200,
      endMs: 68_000,
      text: "SQLite FTS5 indexing now completes under five milliseconds across ten thousand segments, and every Minutes citation links back to its exact audio offset.",
      revision: 1,
    },
  ];

  meetings.set(archRecId, {
    record: {
      recordingId: archRecId,
      title: "Q1 Vault Architecture Review",
      source: "desktop_macos",
      policy: DEFAULT_RECORDING_POLICY,
      policyVersion: 1,
      durationMs: 72_000,
      createdAtMs: baseNow - 1_800_000,
      updatedAtMs: baseNow - 600_000,
      tracks: [
        {
          recordingId: archRecId,
          trackRole: "local_mic",
          blobId: micBlob,
          waveformPeaks: {
            version: 1,
            bucketCount: 64,
            peaks: wavePeaks(1),
          },
        },
        {
          recordingId: archRecId,
          trackRole: "system_audio",
          blobId: sysBlob,
          waveformPeaks: {
            version: 1,
            bucketCount: 64,
            peaks: wavePeaks(9),
          },
        },
      ],
    },
    segments: archSegments,
    scratchpad: {
      recordingId: archRecId,
      markdownText: [
        "- Verify Core Audio Process Taps 2s flush recovery",
        "- Keep LocalOnly default for Audio, Text, and McpVisibility",
        "- Confirm sub-30ms SQLite FTS5 search in Command Palette",
      ].join("\n"),
      updatedAtMs: baseNow - 300_000,
    },
    minutesRevisions: [
      {
        recordingId: archRecId,
        revision: 1,
        providerId: "local:ollama",
        modelId: "qwen2.5:14b",
        locality: "local",
        generatedAtMs: baseNow - 240_000,
        summary:
          "Reviewed Milestone 1 desktop vault architecture covering dual-track Core Audio Process Taps, strict LocalOnly defaults, and sub-5ms FTS5 search with audio-cited Minutes.",
        decisions: [
          {
            text: "Keep LocalOnly as the strict default for both InferencePolicy and McpVisibility with explicit confirmation before any cloud transition.",
            citation: {
              recordingId: archRecId,
              segmentId: "seg-arch-2",
              trackRole: "local_mic",
              startMs: 32_000,
              endMs: 49_500,
              quote:
                "keep LocalOnly as the default across both InferencePolicy and McpVisibility",
            },
          },
          {
            text: "Retain separate local_mic and system_audio 48 kHz Ogg Opus tracks flushed every two seconds.",
            citation: {
              recordingId: archRecId,
              segmentId: "seg-arch-1",
              trackRole: "system_audio",
              startMs: 14_600,
              endMs: 31_400,
              quote:
                "Core Audio Process Taps keep local mic and system audio on separate tracks",
            },
          },
        ],
        actionItems: [
          {
            owner: "Vault Owner",
            text: "Ship M1 desktop release verification with AgentBridge E2E coverage",
            dueHint: "This sprint",
            citation: {
              recordingId: archRecId,
              segmentId: "seg-arch-0",
              trackRole: "local_mic",
              startMs: 0,
              endMs: 14_200,
              quote: "Every audio track stays sealed on local storage",
            },
          },
          {
            owner: "Core Engineering",
            text: "Benchmark SQLite FTS5 latency under 30 ms across full export corpus",
            dueHint: "Before tag",
            citation: {
              recordingId: archRecId,
              segmentId: "seg-arch-3",
              trackRole: "system_audio",
              startMs: 50_200,
              endMs: 68_000,
              quote:
                "SQLite FTS5 indexing now completes under five milliseconds",
            },
          },
        ],
        topics: [
          {
            title: "Dual-Track Capture & Crash Recovery",
            summary:
              "Process Taps capture microphone and system audio independently with crash-safe 2s sealing.",
            citations: [
              {
                recordingId: archRecId,
                segmentId: "seg-arch-1",
                trackRole: "system_audio",
                startMs: 14_600,
                endMs: 31_400,
                quote: "two-second crash-safe flush intervals",
              },
            ],
          },
          {
            title: "Cited Minutes & Local FTS5 Search",
            summary:
              "Local Ollama synthesizes structured Minutes where every citation seeks directly to its exact audio offset.",
            citations: [
              {
                recordingId: archRecId,
                segmentId: "seg-arch-3",
                trackRole: "system_audio",
                startMs: 50_200,
                endMs: 68_000,
                quote:
                  "every Minutes citation links back to its exact audio offset",
              },
            ],
          },
        ],
        citations: [
          {
            recordingId: archRecId,
            segmentId: "seg-arch-0",
            trackRole: "local_mic",
            startMs: 0,
            endMs: 14_200,
            quote: "Every audio track stays sealed on local storage",
          },
          {
            recordingId: archRecId,
            segmentId: "seg-arch-1",
            trackRole: "system_audio",
            startMs: 14_600,
            endMs: 31_400,
            quote:
              "Core Audio Process Taps keep local mic and system audio on separate tracks",
          },
          {
            recordingId: archRecId,
            segmentId: "seg-arch-2",
            trackRole: "local_mic",
            startMs: 32_000,
            endMs: 49_500,
            quote:
              "keep LocalOnly as the default across both InferencePolicy and McpVisibility",
          },
          {
            recordingId: archRecId,
            segmentId: "seg-arch-3",
            trackRole: "system_audio",
            startMs: 50_200,
            endMs: 68_000,
            quote: "SQLite FTS5 indexing now completes under five milliseconds",
          },
        ],
        scratchpadIncluded: true,
      },
    ],
    plaudSummaries: [],
  });

  const bleRecId = "plaud:ble-note-4091";
  meetings.set(bleRecId, {
    record: {
      recordingId: bleRecId,
      title: "Field Note — Hardware Acoustic Bench",
      source: "plaud_note",
      policy: {
        inference: { audio: "LocalOnly", text: "LocalOnly" },
        visibility: "HubMcpOnly",
      },
      policyVersion: 2,
      durationMs: 42_000,
      createdAtMs: baseNow - 7_200_000,
      updatedAtMs: baseNow - 7_000_000,
      tracks: [
        {
          recordingId: bleRecId,
          trackRole: "plaud_mixed",
          blobId: plaudBleBlob,
          waveformPeaks: {
            version: 1,
            bucketCount: 64,
            peaks: wavePeaks(17),
          },
        },
      ],
    },
    segments: [
      {
        segmentId: "seg-ble-0",
        recordingId: bleRecId,
        trackRole: "plaud_mixed",
        speakerLabel: "Vault Owner",
        startMs: 0,
        endMs: 19_000,
        text: "Pulled directly from Plaud Note over ProtocolV20 BLE link with verified Ogg Opus stream framing.",
        revision: 1,
      },
      {
        segmentId: "seg-ble-1",
        recordingId: bleRecId,
        trackRole: "plaud_mixed",
        speakerLabel: "Speaker A",
        startMs: 19_500,
        endMs: 42_000,
        text: "Device storage stays untouched until the owner explicitly confirms deletion with a verified backup receipt.",
        revision: 1,
      },
    ],
    scratchpad: {
      recordingId: bleRecId,
      markdownText: "- Plaud BLE pull verified with SHA-256 BlobId.",
      updatedAtMs: baseNow - 7_000_000,
    },
    minutesRevisions: [],
    plaudSummaries: [],
  });

  const expRecId = "plaud:export:demo-design-workshop";
  meetings.set(expRecId, {
    record: {
      recordingId: expRecId,
      title: "Product Design System Workshop",
      source: "plaud_note",
      policy: DEFAULT_RECORDING_POLICY,
      policyVersion: 1,
      durationMs: 54_000,
      createdAtMs: baseNow - 86_400_000,
      updatedAtMs: baseNow - 86_000_000,
      tracks: [
        {
          recordingId: expRecId,
          trackRole: "plaud_mixed",
          blobId: plaudExpBlob,
          waveformPeaks: {
            version: 1,
            bucketCount: 64,
            peaks: wavePeaks(29),
          },
        },
      ],
    },
    segments: [
      {
        segmentId: "seg-exp-0",
        recordingId: expRecId,
        trackRole: "plaud_mixed",
        speakerLabel: "Speaker 1",
        startMs: 0,
        endMs: 25_000,
        text: "Imported from multi-part Plaud Export ZIP with split audio reassembly and preserved markdown summary.",
        revision: 1,
      },
      {
        segmentId: "seg-exp-1",
        recordingId: expRecId,
        trackRole: "plaud_mixed",
        speakerLabel: "Speaker 2",
        startMs: 26_000,
        endMs: 54_000,
        text: "Design tokens unify dark obsidian surfaces and semantic privacy accents across desktop and mobile.",
        revision: 1,
      },
    ],
    scratchpad: {
      recordingId: expRecId,
      markdownText: "- Contrast verified across dark and light modes.",
      updatedAtMs: baseNow - 86_000_000,
    },
    minutesRevisions: [],
    plaudSummaries: [
      {
        summaryId: "sum-demo-1",
        recordingId: expRecId,
        category: "Workshops",
        meetingFolder: "2027-01-01 Product Design System Workshop",
        title: "Product Design System Workshop",
        fileName: "summary.md",
        format: "markdown",
        content:
          "## Imported Plaud Summary\n- Unified DesignTokens across desktop and mobile shells.\n- Kept Ditto mark strictly vector-sourced with zero tracked binaries.",
        importedAtMs: baseNow - 86_000_000,
      },
    ],
  });

  let routing: DesktopProviderRouting = {
    ...DEFAULT_DESKTOP_PROVIDER_ROUTING,
    updatedAtMs: baseNow,
  };
  const configuredSecrets = new Map<CloudProviderId, number>();
  let vuTimer: ReturnType<typeof setInterval> | undefined;
  const telemetryListeners = new Set<(event: CaptureTelemetryEvent) => void>();

  function emit(event: CaptureTelemetryEvent): void {
    for (const listener of telemetryListeners) {
      listener(event);
    }
  }

  function startVuTicker(sessionId: string): void {
    if (vuTimer !== undefined) {
      clearInterval(vuTimer);
    }
    let tick = 0;
    vuTimer = setInterval(() => {
      tick += 1;
      const micRms = 0.28 + 0.34 * Math.abs(Math.sin(tick * 0.7));
      const sysRms = 0.22 + 0.3 * Math.abs(Math.cos(tick * 0.5));
      emit({
        type: "vu",
        sessionId,
        localMic: {
          track: "local_mic",
          rms: micRms,
          peak: Math.min(0.95, micRms + 0.22),
          clipping: false,
        },
        systemAudio: {
          track: "system_audio",
          rms: sysRms,
          peak: Math.min(0.92, sysRms + 0.18),
          clipping: false,
        },
        timestampMs: Date.now(),
      });
    }, 250);
  }

  let captureState: CaptureLifecycleState =
    options?.initialRecording === true
      ? {
          status: "Recording",
          sessionId: "demo-live-menubar",
          sessionDir: "/demo/staging",
          title: "Weekly Design Crit — Local Capture",
          mode: "process-tap",
          startedAtMs: Date.now() - 8_000,
          flushIntervalMs: 2_000,
          platform: "darwin",
          latestVu: {
            localMic: {
              track: "local_mic",
              rms: 0.54,
              peak: 0.78,
              clipping: false,
            },
            systemAudio: {
              track: "system_audio",
              rms: 0.38,
              peak: 0.64,
              clipping: false,
            },
            timestampMs: Date.now(),
          },
          flushedChunks: 4,
        }
      : { status: "Idle" };

  if (options?.initialRecording === true) {
    startVuTicker("demo-live-menubar");
  }

  function toDetail(item: MutableDemoMeeting): DesktopRecordingDetail {
    return {
      recordingId: item.record.recordingId,
      title: item.record.title,
      source: item.record.source,
      policy: item.record.policy,
      policyVersion: item.record.policyVersion,
      durationMs: item.record.durationMs,
      createdAtMs: item.record.createdAtMs,
      updatedAtMs: item.record.updatedAtMs,
      tracks: item.record.tracks.map((track) => ({
        trackRole: track.trackRole,
        blobId: track.blobId,
        mediaUrl: buildMediaBlobUrl(track.blobId),
        waveformPeaks: track.waveformPeaks,
      })),
      segments: [...item.segments],
      scratchpad: { ...item.scratchpad },
      minutesRevisions: [...item.minutesRevisions],
      plaudSummaries: [...item.plaudSummaries],
    };
  }

  return {
    moments: {
      captureScreenshot: async () => liveUnavailable(),
      captureScreenForDraw: async () => liveUnavailable(),
      saveAnnotatedScreenshot: async () => liveUnavailable(),
      addQuickNote: async () => liveUnavailable(),
      addBookmark: async () => liveUnavailable(),
      addActionMarker: async () => liveUnavailable(),
      listMoments: async () => liveUnavailable(),
      deleteMoment: async () => liveUnavailable(),
      copyMomentImage: async () => liveUnavailable(),
      onMomentAdded: () => () => {},
    },
    hud: {
      setHudContentProtection: async () => liveUnavailable(),
      resizeHud: async () => liveUnavailable(),
      openDrawOverlay: async () => liveUnavailable(),
      closeDrawOverlay: async () => liveUnavailable(),
    },
    version: "0.1.0-demo",
    capture: {
      async getState() {
        return captureState;
      },
      async getStartupRecovery() {
        return {
          status: "completed",
          summary: { recovered: [], failed: [] },
        };
      },
      async start(payload) {
        const startedAtMs = Date.now();
        captureState = {
          status: "Recording",
          sessionId: payload.sessionId,
          sessionDir: "/demo/staging",
          title: payload.title,
          mode: payload.mode ?? "process-tap",
          startedAtMs,
          flushIntervalMs: payload.flushIntervalMs ?? 2_000,
          platform: "darwin",
          latestVu: {
            localMic: {
              track: "local_mic",
              rms: 0.42,
              peak: 0.68,
              clipping: false,
            },
            systemAudio: {
              track: "system_audio",
              rms: 0.31,
              peak: 0.54,
              clipping: false,
            },
            timestampMs: startedAtMs,
          },
          flushedChunks: 1,
        };
        emit({
          type: "ready",
          sessionId: payload.sessionId,
          mode: "process-tap",
          flushIntervalMs: 2_000,
          timestampMs: startedAtMs,
        });
        startVuTicker(payload.sessionId);
        return ok(captureState);
      },
      async stop() {
        if (vuTimer !== undefined) {
          clearInterval(vuTimer);
          vuTimer = undefined;
        }
        const sessionId =
          captureState.status === "Recording"
            ? captureState.sessionId
            : "demo-capture";
        const title =
          captureState.status === "Recording"
            ? captureState.title
            : "New Dual-Track Recording";
        const recordingId = `capture:${sessionId}`;
        const now = Date.now();
        meetings.set(recordingId, {
          record: {
            recordingId,
            title,
            source: "desktop_macos",
            policy: DEFAULT_RECORDING_POLICY,
            policyVersion: 1,
            durationMs: 12_000,
            createdAtMs: now,
            updatedAtMs: now,
            tracks: [
              {
                recordingId,
                trackRole: "local_mic",
                blobId: micBlob,
                waveformPeaks: {
                  version: 1,
                  bucketCount: 64,
                  peaks: wavePeaks(4),
                },
              },
              {
                recordingId,
                trackRole: "system_audio",
                blobId: sysBlob,
                waveformPeaks: {
                  version: 1,
                  bucketCount: 64,
                  peaks: wavePeaks(12),
                },
              },
            ],
          },
          segments: [
            {
              segmentId: `${recordingId}:seg:0`,
              recordingId,
              trackRole: "local_mic",
              speakerLabel: "Vault Owner",
              startMs: 0,
              endMs: 6_000,
              text: "Captured dual-track demo session ready for local transcription.",
              revision: 1,
            },
          ],
          scratchpad: { recordingId, markdownText: "", updatedAtMs: now },
          minutesRevisions: [],
          plaudSummaries: [],
        });
        captureState = { status: "Idle" };
        emit({
          type: "sealed",
          sessionId,
          durationMs: 12_000,
          tracks: [],
          recovered: false,
          discardedTempFiles: 0,
          discardedCorruptSegments: 0,
          timestampMs: now,
        });
        return ok({
          sessionId,
          recordingId,
          durationMs: 12_000,
          tracks: [
            {
              trackRole: "local_mic",
              blobId: micBlob,
              byteLength: 4096,
              durationMs: 12_000,
              waveformPeaks: {
                version: 1,
                bucketCount: 64,
                peaks: wavePeaks(4),
              },
            },
            {
              trackRole: "system_audio",
              blobId: sysBlob,
              byteLength: 4096,
              durationMs: 12_000,
              waveformPeaks: {
                version: 1,
                bucketCount: 64,
                peaks: wavePeaks(12),
              },
            },
          ],
          recovered: false,
          discardedTempFiles: 0,
          discardedCorruptSegments: 0,
        });
      },
      async recover() {
        return ok({ recovered: [], failed: [] });
      },
      onTelemetry(listener) {
        telemetryListeners.add(listener);
        return () => {
          telemetryListeners.delete(listener);
        };
      },
    },
    recordings: {
      async list() {
        const list = [...meetings.values()]
          .map((m) => m.record)
          .sort((a, b) => b.createdAtMs - a.createdAtMs);
        return ok(list);
      },
      async get(payload) {
        const found = meetings.get(payload.recordingId);
        if (found === undefined) {
          return err({
            kind: "not-found",
            entity: "recording",
            id: payload.recordingId,
          });
        }
        return ok(toDetail(found));
      },
      async search(payload) {
        const needle = payload.text.trim().toLowerCase();
        const hits = [];
        for (const item of meetings.values()) {
          for (const seg of item.segments) {
            if (
              seg.text.toLowerCase().includes(needle) ||
              item.record.title.toLowerCase().includes(needle)
            ) {
              hits.push({
                recordingId: seg.recordingId,
                segmentId: seg.segmentId,
                trackRole: seg.trackRole,
                startMs: seg.startMs,
                endMs: seg.endMs,
                snippet: seg.text,
                score: -1,
              });
            }
          }
        }
        return ok({
          query: { text: payload.text, limit: payload.limit ?? 20 },
          hits: hits.slice(0, payload.limit ?? 20),
          elapsedMs: 1.4,
        });
      },
      async updateTitle(payload) {
        const found = meetings.get(payload.recordingId);
        if (found === undefined) {
          return err({
            kind: "not-found",
            entity: "recording",
            id: payload.recordingId,
          });
        }
        const now = Date.now();
        found.record = {
          ...found.record,
          title: payload.title.trim(),
          updatedAtMs: now,
        };
        return ok({
          recordingId: payload.recordingId,
          title: found.record.title,
          updatedAtMs: now,
        });
      },
      async saveScratchpad(payload) {
        const found = meetings.get(payload.recordingId);
        if (found === undefined) {
          return err({
            kind: "not-found",
            entity: "recording",
            id: payload.recordingId,
          });
        }
        const now = Date.now();
        found.scratchpad = {
          recordingId: payload.recordingId,
          markdownText: payload.markdownText,
          updatedAtMs: now,
        };
        return ok(found.scratchpad);
      },
      async setPolicy(payload) {
        const found = meetings.get(payload.recordingId);
        if (found === undefined) {
          return err({
            kind: "not-found",
            entity: "recording",
            id: payload.recordingId,
          });
        }
        const now = Date.now();
        const nextVersion = found.record.policyVersion + 1;
        const nextPolicy: RecordingPolicy = payload.policy;
        found.record = {
          ...found.record,
          policy: nextPolicy,
          policyVersion: nextVersion,
          updatedAtMs: now,
        };
        return ok({
          recordingId: payload.recordingId,
          policy: nextPolicy,
          policyVersion: nextVersion,
          updatedAtMs: now,
        });
      },
      async deleteRecording(payload) {
        if (!payload.confirmed) {
          return err({
            kind: "delete-not-confirmed",
            message: "Delete requires explicit confirmation",
          });
        }
        meetings.delete(payload.recordingId);
        return ok({ recordingId: payload.recordingId, deleted: true as const });
      },
      async renameSpeaker(payload) {
        const found = meetings.get(payload.recordingId);
        if (found === undefined) {
          return err({
            kind: "not-found",
            entity: "recording",
            id: payload.recordingId,
          });
        }
        let updated = 0;
        found.segments = found.segments.map((seg) => {
          const isUnlabeled =
            seg.speakerLabel === undefined ||
            seg.speakerLabel.trim().length === 0;
          const matchesTrack =
            payload.unlabeledTrackRole === undefined ||
            seg.trackRole === payload.unlabeledTrackRole;
          const matchesPrevious =
            payload.previousSpeakerLabel !== undefined &&
            matchesTrack &&
            seg.speakerLabel === payload.previousSpeakerLabel;
          const matchesUnlabeledRole =
            payload.unlabeledTrackRole !== undefined &&
            isUnlabeled &&
            seg.trackRole === payload.unlabeledTrackRole;
          const matchesSegment =
            payload.previousSpeakerLabel === undefined &&
            payload.unlabeledTrackRole === undefined &&
            payload.segmentId !== undefined &&
            seg.segmentId === payload.segmentId;
          if (!matchesPrevious && !matchesUnlabeledRole && !matchesSegment) {
            return seg;
          }
          updated += 1;
          return { ...seg, speakerLabel: payload.newSpeakerLabel };
        });
        return ok({
          recordingId: payload.recordingId,
          updatedSegments: updated,
        });
      },
      async readAudioBlob(payload) {
        return ok({
          blobId: payload.blobId,
          mimeType: "audio/ogg" as const,
          totalBytes: 0,
          startByte: 0,
          endByte: 0,
          bytes: new Uint8Array(0),
        });
      },
    },
    providers: {
      async list() {
        return ok(
          DEMO_PROVIDERS.map((provider) => ({
            ...provider,
            credentialConfigured:
              provider.locality === "cloud"
                ? CLOUD_PROVIDER_IDS.some(
                    (id) => id === provider.id && configuredSecrets.has(id),
                  )
                : null,
          })),
        );
      },
      async getRouting() {
        return ok(routing);
      },
      async setRouting(payload) {
        routing = { ...payload, updatedAtMs: Date.now() };
        return ok(routing);
      },
    },
    minutes: {
      async generate(payload) {
        const found = meetings.get(payload.recordingId);
        if (found === undefined) {
          return err({ kind: "not-found", recordingId: payload.recordingId });
        }
        const providerId = payload.textProviderId ?? routing.textProviderId;
        if (
          providerId.startsWith("cloud:") &&
          found.record.policy.inference.text === "LocalOnly"
        ) {
          return err({
            kind: "policy-denied",
            stage: "Minutes",
            providerId,
            reason: `Provider ${providerId} is blocked because text inference policy is LocalOnly`,
          });
        }
        const firstSeg = found.segments[0];
        if (firstSeg === undefined) {
          return err({
            kind: "no-transcript",
            recordingId: payload.recordingId,
            message: "No transcript segments available.",
          });
        }
        const revision = found.minutesRevisions.length + 1;
        const artefact: MinutesArtefact = {
          recordingId: payload.recordingId,
          revision,
          providerId,
          modelId: payload.modelId ?? routing.textModelId,
          locality: providerId.startsWith("cloud:") ? "cloud" : "local",
          generatedAtMs: Date.now(),
          summary: `Synthesized revision ${revision} for ${found.record.title} using ${providerId}.`,
          decisions: [
            {
              text: "Confirmed LocalOnly vault defaults and cited audio traceability.",
              citation: {
                recordingId: payload.recordingId,
                segmentId: firstSeg.segmentId,
                trackRole: firstSeg.trackRole,
                startMs: firstSeg.startMs,
                endMs: firstSeg.endMs,
                quote: firstSeg.text.slice(0, 40),
              },
            },
          ],
          actionItems: [],
          topics: [],
          citations: [
            {
              recordingId: payload.recordingId,
              segmentId: firstSeg.segmentId,
              trackRole: firstSeg.trackRole,
              startMs: firstSeg.startMs,
              endMs: firstSeg.endMs,
              quote: firstSeg.text.slice(0, 40),
            },
          ],
          scratchpadIncluded: found.scratchpad.markdownText.trim().length > 0,
        };
        found.minutesRevisions = [...found.minutesRevisions, artefact];
        return ok({
          recordingId: payload.recordingId,
          transcribedSegmentsCount: 0,
          artefact,
          history: found.minutesRevisions,
        });
      },
    },
    queue: {
      async status() {
        return ok({
          hubEpoch: 1,
          pendingCount: 0,
          leasedCount: 0,
          doneCount: 1,
          failedCount: 0,
          totalCount: 1,
          jobs: [],
        });
      },
    },
    plaud: {
      async scan() {
        return ok({
          peripheralsCount: 1,
          devices: [{ id: "PLAUD-NOTE-DEMO", model: "Note", portVersion: 2 }],
        });
      },
      async probe() {
        return ok({
          id: "PLAUD-NOTE-DEMO",
          model: "Note",
          portVersion: 2,
          branch: "ProtocolV20",
        });
      },
      async bootstrapKeys(payload) {
        return ok({ deviceId: payload.deviceId, provisioned: true as const });
      },
      async pair(payload) {
        return ok({ deviceId: payload.deviceId, paired: true as const });
      },
      async status() {
        return ok({ state: "idle", recording: false });
      },
      async list() {
        return ok([
          { sessionId: 4091, fileSize: 284_112 },
          { sessionId: 4092, fileSize: 512_900 },
        ]);
      },
      async sync(payload) {
        return ok({
          recordingId: `plaud:${payload.deviceId}:${payload.sessionId}`,
          deviceId: payload.deviceId,
          sessionId: payload.sessionId,
          blobId: plaudBleBlob,
          byteLength: payload.fileSize ?? 284_112,
          durationMs: 42_000,
          deduplicated: false,
          verifiedBackupPath: `/demo/plaud-pulls/${payload.sessionId}.ogg`,
        });
      },
      async syncAll(payload) {
        return ok({
          deviceId: payload.deviceId,
          synced: [],
          skippedSessionIds: [4091],
          failed: [],
        });
      },
      async deleteFromDevice(payload) {
        return ok({
          deviceId: payload.deviceId,
          sessionId: payload.sessionId,
          deleted: true as const,
        });
      },
      async importFile() {
        return ok({
          recordingId: expRecId,
          blobId: plaudExpBlob,
          byteLength: 102_400,
          durationMs: 54_000,
          deduplicated: false,
        });
      },
      async importExport(payload) {
        return ok({
          sourcePath: payload.sourcePath,
          layout: "single-zip",
          imported: 1,
          skipped: 0,
          transcriptsImported: 1,
          summariesImported: 1,
          splitAudioReassembled: 0,
          summaries: [],
          meetings: [
            {
              meetingKey: "Workshops/2027-01-01 Product Design System Workshop",
              recordingId: expRecId,
              category: "Workshops",
              meetingFolder: "2027-01-01 Product Design System Workshop",
              title: "Product Design System Workshop",
              audioStatus: "attached",
              blobId: plaudExpBlob,
              durationMs: 54_000,
              transcriptSegmentCount: 2,
              summaryCount: 1,
              reassembledSplitAudio: false,
            },
          ],
          errors: [],
        });
      },
      async pickExportSource() {
        return ok({
          canceled: false,
          sourcePath: "/demo/Plaud-Export-2027-01.zip",
        });
      },
    },
    credentials: {
      async listStatuses() {
        const items: CredentialSummary[] = CLOUD_PROVIDER_IDS.map(
          (providerId) => {
            const updatedAtMs = configuredSecrets.get(providerId);
            return {
              providerId,
              configured: updatedAtMs !== undefined,
              updatedAtMs,
            };
          },
        );
        return ok(items);
      },
      async set(payload) {
        const updatedAtMs = Date.now();
        configuredSecrets.set(payload.providerId, updatedAtMs);
        return ok({
          providerId: payload.providerId,
          configured: true,
          updatedAtMs,
        });
      },
      async clear(payload) {
        configuredSecrets.delete(payload.providerId);
        return ok({
          providerId: payload.providerId,
          configured: false,
          updatedAtMs: undefined,
        });
      },
    },
    window: {
      async openWorkspace() {
        return ok({ opened: true as const });
      },
    },
  };
}
