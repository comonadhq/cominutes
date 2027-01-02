import { MomentTimeline } from "./components/MomentTimeline";
import { RecordingHudView } from "./components/RecordingHudView";
import { ScreenDrawOverlay } from "./components/ScreenDrawOverlay";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  DEFAULT_WIRE_RECORDING_POLICY,
  type WireRecordingPolicy,
  type WireSearchHit,
} from "@cominutes/contracts";
import type { RecordingRecord, Result } from "@cominutes/core";
import {
  ActionButton,
  AgentBridgeProvider,
  CoMinutesWordmark,
  CommandPalette,
  DesignTokens,
  DualTrackWaveform,
  MinutesView,
  PrivacyPolicyPill,
  SpeakerChipPopover,
  SystemStatusStrip,
  TranscriptStream,
  accentForVisibility,
  formatAudioOffsetMs,
  formatDurationMs,
  isPolicyLoweringTransition,
  resolvePalette,
  useKeyboardShortcut,
  type AgentBridge,
  type CaptureState,
  type ColorMode,
  type CommandPaletteEntry,
  type TranscriptLine,
} from "@cominutes/ui";
import type {
  CaptureLifecycleState,
  CaptureTelemetryEvent,
  DualTrackVu,
} from "../capture/types";
import type { CredentialSummary } from "../credentials/store";
import {
  DEFAULT_DESKTOP_PROVIDER_ROUTING,
  isTerminalCaptureError,
  type CloudProviderId,
  type DesktopProviderRouting,
} from "../shared-constants";
import type {
  DesktopPreloadApi,
  DesktopRecordingDetail,
  RenameSpeakerIpcPayload,
} from "../ipc-contract";
import type { DesktopProviderInfo } from "../worker-engine";
import { MiniRecorderView } from "./components/MiniRecorderView";
import {
  PlaybackBar,
  type PlaybackSeekRequest,
} from "./components/PlaybackBar";
import { PlaudDrawer } from "./components/PlaudDrawer";
import { ProviderSettingsDrawer } from "./components/ProviderSettingsDrawer";
import {
  buildEmptyMinutesDocument,
  buildTranscriptLines,
  buildWaveformTracks,
  describeRecordingSource,
  fallbackTrackRoleForSpeakerLabel,
  formatRelativeTimestamp,
  minutesArtefactToDocument,
} from "./view-models";

export type DesktopAppView = "workspace" | "menubar" | "hud" | "draw-overlay";
export type DesktopInitialDrawer = "none" | "providers" | "plaud";

export type DesktopAppProps = {
  readonly api: DesktopPreloadApi;
  readonly bridge?: AgentBridge;
  readonly initialView?: DesktopAppView;
  readonly initialTheme?: ColorMode;
  readonly initialDrawer?: DesktopInitialDrawer;
  readonly initialPaletteOpen?: boolean;
};

const PLAYBACK_RATES: readonly number[] = [1, 1.25, 1.5, 2];
const SEAL_SYNC_TIMEOUT_MS = 20_000;
const SEAL_SYNC_BASE_BACKOFF_MS = 25;
const SEAL_SYNC_MAX_BACKOFF_MS = 250;

type ScratchpadQueueEntry = {
  debounceTimer: ReturnType<typeof setTimeout> | undefined;
  pendingMarkdown: string | undefined;
  inFlight: Promise<void> | undefined;
  inFlightMarkdown: string | undefined;
};

function ensureRecordingCaptureState(
  prev: CaptureLifecycleState,
  patch: {
    readonly sessionId: string;
    readonly mode?: "auto" | "process-tap" | "screen-capture-kit" | "synthetic";
    readonly flushIntervalMs?: number;
    readonly startedAtMs: number;
    readonly latestVu?: DualTrackVu;
  },
): CaptureLifecycleState {
  if (prev.status === "Recording" && prev.sessionId === patch.sessionId) {
    if (patch.latestVu === undefined) return prev;
    return {
      ...prev,
      latestVu: patch.latestVu,
    };
  }
  return {
    status: "Recording",
    sessionId: patch.sessionId,
    sessionDir: "",
    title: prev.status === "Recording" ? prev.title : "Live Capture",
    mode: patch.mode ?? "auto",
    startedAtMs: patch.startedAtMs,
    flushIntervalMs: patch.flushIntervalMs ?? 2_000,
    platform: "darwin",
    latestVu: patch.latestVu,
    flushedChunks: 0,
  };
}

function isStrictLocalOnly(policy: WireRecordingPolicy): boolean {
  return (
    policy.inference.audio === "LocalOnly" &&
    policy.inference.text === "LocalOnly" &&
    policy.visibility === "LocalOnly"
  );
}

function MiniInlineVu({
  label,
  trackKey,
  rms,
  accent,
  mode,
}: {
  readonly label: string;
  readonly trackKey: "local_mic" | "system_audio";
  readonly rms: number;
  readonly accent: string;
  readonly mode: ColorMode;
}) {
  const palette = resolvePalette(mode);
  const pct = Math.min(100, Math.max(0, Math.round(rms * 100)));
  return (
    <div
      data-vu-track={trackKey}
      data-vu-rms={rms.toFixed(3)}
      className="flex items-center gap-1.5"
    >
      <span
        style={{
          color: palette.textMuted,
          fontFamily: DesignTokens.typography.fontFamily.mono,
        }}
        className="text-[10px] uppercase"
      >
        {label}
      </span>
      <div
        style={{
          backgroundColor: palette.canvas,
          border: `1px solid ${palette.border}`,
        }}
        className="h-2 w-12 overflow-hidden rounded-full"
      >
        <div
          style={{
            width: `${pct}%`,
            backgroundColor: accent,
          }}
          className="h-full transition-all duration-75"
        />
      </div>
    </div>
  );
}

export function DesktopApp(props: DesktopAppProps) {
  if (props.initialView === "hud") return <RecordingHudView api={props.api} />;
  if (props.initialView === "draw-overlay")
    return <ScreenDrawOverlay api={props.api} />;
  return <WorkspaceApp {...props} />;
}
function WorkspaceApp({
  api,
  bridge,
  initialView = "workspace",
  initialTheme = "dark",
  initialDrawer = "none",
  initialPaletteOpen = false,
}: DesktopAppProps) {
  const [theme, setTheme] = useState<ColorMode>(initialTheme);
  const [recordings, setRecordings] = useState<readonly RecordingRecord[]>([]);
  const [selectedId, setSelectedId] = useState<string | undefined>(undefined);
  const selectedIdRef = useRef<string | undefined>(undefined);
  const mountedRef = useRef(true);
  const detailLoadSeqRef = useRef(0);
  const refreshSeqRef = useRef(0);
  const stoppingRef = useRef(false);
  const captureStateSeqRef = useRef(0);
  const captureStartNonceRef = useRef(0);
  const activeCaptureSessionIdRef = useRef<string | undefined>(undefined);
  const terminalSessionIdsRef = useRef<Set<string>>(new Set());
  const pendingSealRefreshesRef = useRef<
    Map<
      string,
      { cancelled: boolean; timer: ReturnType<typeof setTimeout> | undefined }
    >
  >(new Map());
  const [activeDetail, setActiveDetail] = useState<
    DesktopRecordingDetail | undefined
  >(undefined);
  const activeDetailIdRef = useRef<string | undefined>(undefined);
  activeDetailIdRef.current = activeDetail?.recordingId;
  const [titleDraft, setTitleDraft] = useState("");
  const [sourceFilter, setSourceFilter] = useState<"all" | "mac" | "plaud">(
    "all",
  );
  const [listFilter, setListFilter] = useState("");

  const [captureState, setCaptureState] = useState<CaptureLifecycleState>({
    status: "Idle",
  });
  const [liveVu, setLiveVu] = useState<DualTrackVu | undefined>(undefined);
  const [recordingTitle, setRecordingTitle] = useState("");
  const [recordingElapsedMs, setRecordingElapsedMs] = useState(0);
  const [flushedChunks, setFlushedChunks] = useState(0);

  const [currentTimeMs, setCurrentTimeMs] = useState(0);
  const [seekRequest, setSeekRequest] = useState<PlaybackSeekRequest>({
    ms: 0,
    nonce: 0,
  });
  const [isPlaying, setIsPlaying] = useState(false);
  const [playbackRateIdx, setPlaybackRateIdx] = useState(0);
  const [completedActionIds, setCompletedActionIds] = useState<
    ReadonlySet<string>
  >(() => new Set());
  const [selectedRevisionIndex, setSelectedRevisionIndex] = useState<
    number | undefined
  >(undefined);
  const [activeSpeakerLabel, setActiveSpeakerLabel] = useState<
    string | undefined
  >(undefined);

  const quittingRef = useRef(false);
  const [isQuitting, setIsQuitting] = useState(false);
  const [scratchpadDraft, setScratchpadDraft] = useState("");
  const [scratchpadStatus, setScratchpadStatus] = useState<
    "saved" | "dirty" | "saving"
  >("saved");
  const scratchpadQueueRef = useRef<Map<string, ScratchpadQueueEntry>>(
    new Map(),
  );
  const scratchpadEditRevRef = useRef<Map<string, number>>(new Map());
  const latestLocalScratchpadRef = useRef<
    Map<
      string,
      {
        readonly markdownText: string;
        readonly persisted: DesktopRecordingDetail["scratchpad"];
        readonly saveState: "saved" | "dirty" | "saving";
        readonly lastError?: string;
      }
    >
  >(new Map());

  const [pendingPolicy, setPendingPolicy] = useState<
    WireRecordingPolicy | undefined
  >(undefined);
  const [pendingDelete, setPendingDelete] = useState(false);
  const deletingRef = useRef(false);

  const [providers, setProviders] = useState<readonly DesktopProviderInfo[]>(
    [],
  );
  const [routing, setRouting] = useState<DesktopProviderRouting>(
    DEFAULT_DESKTOP_PROVIDER_ROUTING,
  );
  const [credentialStatuses, setCredentialStatuses] = useState<
    readonly CredentialSummary[]
  >([]);
  const [pendingJobs, setPendingJobs] = useState(0);

  const [providersDrawerOpen, setProvidersDrawerOpen] = useState(
    initialDrawer === "providers",
  );
  const [plaudDrawerOpen, setPlaudDrawerOpen] = useState(
    initialDrawer === "plaud",
  );
  const [paletteOpen, setPaletteOpen] = useState(initialPaletteOpen);
  const [paletteQuery, setPaletteQuery] = useState("");
  const [searchHits, setSearchHits] = useState<readonly WireSearchHit[]>([]);
  const [searchStatus, setSearchStatus] = useState<string | undefined>(
    undefined,
  );

  const [generatingMinutes, setGeneratingMinutes] = useState(false);
  const [banner, setBanner] = useState<
    | { readonly tone: "info" | "error" | "success"; readonly text: string }
    | undefined
  >(undefined);

  const palette = resolvePalette(theme);
  const isRecording = captureState.status === "Recording";
  const playbackRate = PLAYBACK_RATES[playbackRateIdx] ?? 1;

  useEffect(() => {
    const doc = globalThis.document;
    if (doc?.documentElement !== undefined) {
      doc.documentElement.setAttribute("data-theme", theme);
    }
  }, [theme]);

  const selectRecordingId = useCallback((nextId: string | undefined): void => {
    selectedIdRef.current = nextId;
    setSelectedId(nextId);
  }, []);

  const getOrCreateScratchpadEntry = useCallback(
    (recordingId: string): ScratchpadQueueEntry => {
      const existing = scratchpadQueueRef.current.get(recordingId);
      if (existing !== undefined) return existing;
      const created: ScratchpadQueueEntry = {
        debounceTimer: undefined,
        pendingMarkdown: undefined,
        inFlight: undefined,
        inFlightMarkdown: undefined,
      };
      scratchpadQueueRef.current.set(recordingId, created);
      return created;
    },
    [],
  );

  const bumpScratchpadEditRev = useCallback((recordingId: string): number => {
    const next = (scratchpadEditRevRef.current.get(recordingId) ?? 0) + 1;
    scratchpadEditRevRef.current.set(recordingId, next);
    return next;
  }, []);

  const drainScratchpadQueue = useCallback(
    (recordingId: string): void => {
      const entry = scratchpadQueueRef.current.get(recordingId);
      if (
        entry === undefined ||
        entry.inFlight !== undefined ||
        entry.pendingMarkdown === undefined
      ) {
        return;
      }
      const markdownToSave = entry.pendingMarkdown;
      entry.pendingMarkdown = undefined;
      entry.inFlightMarkdown = markdownToSave;
      bumpScratchpadEditRev(recordingId);
      const prevLocal = latestLocalScratchpadRef.current.get(recordingId);
      latestLocalScratchpadRef.current.set(recordingId, {
        markdownText: markdownToSave,
        persisted: prevLocal?.persisted,
        saveState: "saving",
      });
      if (mountedRef.current && activeDetailIdRef.current === recordingId) {
        setScratchpadStatus("saving");
      }

      const savePromise = api.recordings
        .saveScratchpad({
          recordingId,
          markdownText: markdownToSave,
        })
        .then((res) => {
          if (!mountedRef.current) return;
          if (!res.ok) {
            bumpScratchpadEditRev(recordingId);
            const message =
              "message" in res.error ? res.error.message : res.error.kind;
            const currentLocal =
              latestLocalScratchpadRef.current.get(recordingId);
            latestLocalScratchpadRef.current.set(recordingId, {
              markdownText: entry.pendingMarkdown ?? markdownToSave,
              persisted: currentLocal?.persisted,
              saveState: "dirty",
              lastError: message,
            });
            if (activeDetailIdRef.current === recordingId) {
              setScratchpadStatus("dirty");
            }
            setBanner({
              tone: "error",
              text: message,
            });
            return;
          }
          bumpScratchpadEditRev(recordingId);
          const hasNewerLocalEdit =
            entry.pendingMarkdown !== undefined ||
            entry.debounceTimer !== undefined;
          latestLocalScratchpadRef.current.set(recordingId, {
            markdownText: hasNewerLocalEdit
              ? (entry.pendingMarkdown ?? res.value.markdownText)
              : res.value.markdownText,
            persisted: res.value,
            saveState: hasNewerLocalEdit ? "dirty" : "saved",
          });
          if (activeDetailIdRef.current === recordingId && !hasNewerLocalEdit) {
            setScratchpadStatus("saved");
          }
          if (!hasNewerLocalEdit) {
            setActiveDetail((prev) =>
              prev !== undefined && prev.recordingId === recordingId
                ? { ...prev, scratchpad: res.value }
                : prev,
            );
          }
        })
        .catch((cause: unknown) => {
          if (!mountedRef.current) return;
          bumpScratchpadEditRev(recordingId);
          const message =
            cause instanceof Error ? cause.message : String(cause);
          const currentLocal =
            latestLocalScratchpadRef.current.get(recordingId);
          latestLocalScratchpadRef.current.set(recordingId, {
            markdownText: entry.pendingMarkdown ?? markdownToSave,
            persisted: currentLocal?.persisted,
            saveState: "dirty",
            lastError: message,
          });
          if (activeDetailIdRef.current === recordingId) {
            setScratchpadStatus("dirty");
          }
          setBanner({
            tone: "error",
            text: message,
          });
        })
        .finally(() => {
          entry.inFlight = undefined;
          entry.inFlightMarkdown = undefined;
          if (
            entry.pendingMarkdown !== undefined &&
            entry.debounceTimer === undefined
          ) {
            drainScratchpadQueue(recordingId);
          } else if (
            entry.pendingMarkdown === undefined &&
            entry.debounceTimer === undefined
          ) {
            scratchpadQueueRef.current.delete(recordingId);
          }
        });

      entry.inFlight = savePromise;
    },
    [api, bumpScratchpadEditRev],
  );

  const flushPendingScratchpad = useCallback(
    (recordingId: string): void => {
      const entry = scratchpadQueueRef.current.get(recordingId);
      if (entry === undefined) return;
      if (entry.debounceTimer !== undefined) {
        clearTimeout(entry.debounceTimer);
        entry.debounceTimer = undefined;
      }
      drainScratchpadQueue(recordingId);
    },
    [drainScratchpadQueue],
  );

  const flushAndAwaitScratchpad = useCallback(
    async (recordingId: string): Promise<Result<void, string>> => {
      const cachedAtStart = latestLocalScratchpadRef.current.get(recordingId);
      const existingEntry = scratchpadQueueRef.current.get(recordingId);
      if (
        cachedAtStart?.saveState === "dirty" &&
        existingEntry?.pendingMarkdown === undefined &&
        existingEntry?.inFlight === undefined
      ) {
        const retryEntry = getOrCreateScratchpadEntry(recordingId);
        if (retryEntry.debounceTimer !== undefined) {
          clearTimeout(retryEntry.debounceTimer);
          retryEntry.debounceTimer = undefined;
        }
        retryEntry.pendingMarkdown = cachedAtStart.markdownText;
        drainScratchpadQueue(recordingId);
      }

      const maxSteps = 64;
      for (let step = 0; step < maxSteps; step += 1) {
        const entry = scratchpadQueueRef.current.get(recordingId);
        if (entry === undefined) {
          break;
        }
        if (entry.debounceTimer !== undefined) {
          clearTimeout(entry.debounceTimer);
          entry.debounceTimer = undefined;
        }
        if (
          entry.inFlight === undefined &&
          entry.pendingMarkdown !== undefined
        ) {
          drainScratchpadQueue(recordingId);
        }
        const activeFlight = entry.inFlight;
        if (activeFlight === undefined) {
          break;
        }
        await activeFlight;
      }

      const finalEntry = scratchpadQueueRef.current.get(recordingId);
      const finalLocal = latestLocalScratchpadRef.current.get(recordingId);
      if (
        finalEntry?.pendingMarkdown !== undefined ||
        finalEntry?.inFlight !== undefined ||
        finalLocal?.saveState === "dirty" ||
        finalLocal?.saveState === "saving"
      ) {
        return {
          ok: false,
          error:
            finalLocal?.lastError ??
            "Failed to save owner scratchpad before generating Minutes.",
        };
      }
      return { ok: true, value: undefined };
    },
    [drainScratchpadQueue, getOrCreateScratchpadEntry],
  );

  const flushAllPendingScratchpads = useCallback(async (): Promise<void> => {
    const attemptedFailedDirtyIds = new Set<string>();
    for (let pass = 0; pass < 32; pass += 1) {
      const pendingIds = new Set<string>();
      for (const [recordingId, entry] of scratchpadQueueRef.current) {
        if (
          entry.debounceTimer !== undefined ||
          entry.inFlight !== undefined ||
          entry.pendingMarkdown !== undefined
        ) {
          pendingIds.add(recordingId);
        }
      }
      for (const [recordingId, local] of latestLocalScratchpadRef.current) {
        if (
          local.saveState === "dirty" &&
          !attemptedFailedDirtyIds.has(recordingId)
        ) {
          pendingIds.add(recordingId);
        }
      }
      if (pendingIds.size === 0) break;
      await Promise.allSettled(
        Array.from(pendingIds, async (recordingId) => {
          await flushAndAwaitScratchpad(recordingId);
          if (
            latestLocalScratchpadRef.current.get(recordingId)?.saveState ===
            "dirty"
          ) {
            attemptedFailedDirtyIds.add(recordingId);
          }
        }),
      );
    }
  }, [flushAndAwaitScratchpad]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (!quittingRef.current) void flushAllPendingScratchpads();
    };
  }, [flushAllPendingScratchpads]);

  useEffect(() => {
    if (initialView !== "workspace") return;
    const unsubscribe = api.lifecycle?.onBeforeQuitFlush(() => {
      quittingRef.current = true;
      setIsQuitting(true);
      return flushAllPendingScratchpads();
    });
    const onBeforeUnload = () => {
      if (!quittingRef.current) void flushAllPendingScratchpads();
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => {
      window.removeEventListener("beforeunload", onBeforeUnload);
      unsubscribe?.();
    };
  }, [api.lifecycle, flushAllPendingScratchpads, initialView]);

  const loadRecordingDetail = useCallback(
    async (recordingId: string, seekMs?: number): Promise<void> => {
      const requestSeq = ++detailLoadSeqRef.current;
      const readStartRev = scratchpadEditRevRef.current.get(recordingId) ?? 0;
      const departingId = activeDetailIdRef.current;
      if (departingId !== undefined) {
        flushPendingScratchpad(departingId);
      }
      if (departingId !== recordingId) {
        flushPendingScratchpad(recordingId);
      }
      const res = await api.recordings.get({ recordingId });
      if (
        !mountedRef.current ||
        requestSeq !== detailLoadSeqRef.current ||
        selectedIdRef.current !== recordingId
      ) {
        return;
      }
      if (!res.ok) {
        setBanner({
          tone: "error",
          text: "message" in res.error ? res.error.message : res.error.kind,
        });
        return;
      }
      const currentRev = scratchpadEditRevRef.current.get(recordingId) ?? 0;
      const pendingEntry = scratchpadQueueRef.current.get(recordingId);
      const localEntry = latestLocalScratchpadRef.current.get(recordingId);
      const hasPendingOrInFlight =
        pendingEntry?.pendingMarkdown !== undefined ||
        pendingEntry?.debounceTimer !== undefined ||
        pendingEntry?.inFlight !== undefined;
      const preserveLocalScratchpad =
        currentRev !== readStartRev ||
        hasPendingOrInFlight ||
        localEntry?.saveState === "dirty";
      if (preserveLocalScratchpad) {
        const preservedDraft =
          pendingEntry?.pendingMarkdown ??
          pendingEntry?.inFlightMarkdown ??
          localEntry?.markdownText ??
          res.value.scratchpad?.markdownText ??
          "";
        const preservedStatus: "saved" | "dirty" | "saving" =
          pendingEntry?.pendingMarkdown !== undefined ||
          pendingEntry?.debounceTimer !== undefined
            ? "dirty"
            : pendingEntry?.inFlight !== undefined
              ? "saving"
              : (localEntry?.saveState ?? "saved");
        const preservedScratchpad =
          localEntry?.persisted ?? res.value.scratchpad;
        setActiveDetail({
          ...res.value,
          scratchpad: preservedScratchpad,
        });
        setScratchpadDraft(preservedDraft);
        setScratchpadStatus(preservedStatus);
      } else {
        setActiveDetail(res.value);
        setScratchpadDraft(res.value.scratchpad?.markdownText ?? "");
        setScratchpadStatus("saved");
      }
      setTitleDraft(res.value.title);
      setPendingPolicy(undefined);
      setPendingDelete(false);
      setSelectedRevisionIndex(
        res.value.minutesRevisions.length > 0
          ? res.value.minutesRevisions.length - 1
          : undefined,
      );
      setActiveSpeakerLabel(undefined);
      setIsPlaying(false);
      const nextOffset = Math.max(0, Math.round(seekMs ?? 0));
      setCurrentTimeMs(nextOffset);
      setSeekRequest((prev) => ({ ms: nextOffset, nonce: prev.nonce + 1 }));
    },
    [api, flushPendingScratchpad],
  );

  const markTerminalSession = useCallback(
    (sessionId: string | undefined): void => {
      if (sessionId !== undefined && sessionId.length > 0) {
        terminalSessionIdsRef.current.add(sessionId);
      }
    },
    [],
  );

  const cancelPendingSealRefresh = useCallback((sessionId: string): void => {
    const task = pendingSealRefreshesRef.current.get(sessionId);
    if (task !== undefined) {
      task.cancelled = true;
      if (task.timer !== undefined) {
        clearTimeout(task.timer);
        task.timer = undefined;
      }
      pendingSealRefreshesRef.current.delete(sessionId);
    }
  }, []);

  const cancelAllPendingSealRefreshes = useCallback((): void => {
    for (const task of pendingSealRefreshesRef.current.values()) {
      task.cancelled = true;
      if (task.timer !== undefined) {
        clearTimeout(task.timer);
        task.timer = undefined;
      }
    }
    pendingSealRefreshesRef.current.clear();
  }, []);

  const applyCaptureStateSnapshot = useCallback(
    (fresh: CaptureLifecycleState, reqSeq: number): void => {
      if (fresh.status === "Sealed" || fresh.status === "Failed") {
        markTerminalSession(fresh.sessionId);
      }
      if (reqSeq !== captureStateSeqRef.current) {
        return;
      }
      if (
        (fresh.status === "Recording" || fresh.status === "Starting") &&
        terminalSessionIdsRef.current.has(fresh.sessionId)
      ) {
        return;
      }
      activeCaptureSessionIdRef.current =
        fresh.status === "Recording" || fresh.status === "Starting"
          ? fresh.sessionId
          : undefined;
      setCaptureState((prev) =>
        fresh.status === "Recording" &&
        prev.status === "Recording" &&
        prev.sessionId === fresh.sessionId
          ? {
              ...fresh,
              latestVu: prev.latestVu ?? fresh.latestVu,
              flushedChunks: Math.max(prev.flushedChunks, fresh.flushedChunks),
            }
          : fresh,
      );
      if (fresh.status === "Recording") {
        setLiveVu((prev) => prev ?? fresh.latestVu);
        setFlushedChunks((prev) => Math.max(prev, fresh.flushedChunks));
      } else {
        setLiveVu(undefined);
      }
    },
    [markTerminalSession],
  );

  const refreshAll = useCallback(
    async (preferredRecordingId?: string): Promise<void> => {
      const refreshSeq = ++refreshSeqRef.current;
      const stateReqSeq = ++captureStateSeqRef.current;
      const [listRes, stateRes, providersRes, routingRes, credsRes, queueRes] =
        await Promise.all([
          api.recordings.list(),
          api.capture.getState(),
          api.providers.list(),
          api.providers.getRouting(),
          api.credentials.listStatuses(),
          api.queue.status(),
        ]);

      if (!mountedRef.current || refreshSeq !== refreshSeqRef.current) {
        if (stateRes.status === "Sealed" || stateRes.status === "Failed") {
          markTerminalSession(stateRes.sessionId);
        }
        return;
      }

      applyCaptureStateSnapshot(stateRes, stateReqSeq);
      if (providersRes.ok) setProviders(providersRes.value);
      if (routingRes.ok) setRouting(routingRes.value);
      if (credsRes.ok) setCredentialStatuses(credsRes.value);
      if (queueRes.ok) {
        setPendingJobs(
          queueRes.value.pendingCount + queueRes.value.leasedCount,
        );
      }

      if (listRes.ok) {
        setRecordings(listRes.value);
        const currentSelected = selectedIdRef.current;
        const preferredPresent =
          preferredRecordingId !== undefined &&
          listRes.value.some(
            (item) => item.recordingId === preferredRecordingId,
          );
        const targetId = preferredPresent
          ? preferredRecordingId
          : currentSelected !== undefined &&
              listRes.value.some((item) => item.recordingId === currentSelected)
            ? currentSelected
            : listRes.value[0]?.recordingId;
        selectRecordingId(targetId);
        if (targetId !== undefined) {
          await loadRecordingDetail(targetId);
        } else {
          detailLoadSeqRef.current += 1;
          setActiveDetail(undefined);
        }
      }
    },
    [
      api,
      applyCaptureStateSnapshot,
      loadRecordingDetail,
      markTerminalSession,
      selectRecordingId,
    ],
  );

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  useEffect(() => {
    let disposed = false;

    const schedulePostSealRefresh = async (
      sealedSessionId: string,
    ): Promise<void> => {
      if (
        sealedSessionId.length === 0 ||
        pendingSealRefreshesRef.current.has(sealedSessionId)
      ) {
        return;
      }
      const task: {
        cancelled: boolean;
        timer: ReturnType<typeof setTimeout> | undefined;
      } = { cancelled: false, timer: undefined };
      pendingSealRefreshesRef.current.set(sealedSessionId, task);

      const waitBackoff = (delayMs: number): Promise<void> =>
        new Promise<void>((resolve) => {
          if (task.timer !== undefined) {
            clearTimeout(task.timer);
          }
          task.timer = setTimeout(() => {
            task.timer = undefined;
            resolve();
          }, delayMs);
        });

      const deadline = Date.now() + SEAL_SYNC_TIMEOUT_MS;
      let delayMs = SEAL_SYNC_BASE_BACKOFF_MS;
      const expectedRecordingId = `capture:${sealedSessionId}`;

      try {
        while (!disposed && !task.cancelled) {
          const stateReqSeq = ++captureStateSeqRef.current;
          const fresh = await api.capture.getState();
          if (fresh.status === "Sealed" || fresh.status === "Failed") {
            markTerminalSession(fresh.sessionId);
          }
          if (disposed || task.cancelled) return;

          if (
            fresh.status === "Sealed" &&
            fresh.sessionId === sealedSessionId
          ) {
            cancelPendingSealRefresh(sealedSessionId);
            if (stateReqSeq === captureStateSeqRef.current) {
              activeCaptureSessionIdRef.current = undefined;
              setCaptureState({ status: "Idle" });
            }
            await refreshAll(fresh.recordingId);
            return;
          }
          if (
            fresh.status === "Failed" &&
            fresh.sessionId === sealedSessionId
          ) {
            cancelPendingSealRefresh(sealedSessionId);
            if (stateReqSeq === captureStateSeqRef.current) {
              activeCaptureSessionIdRef.current = undefined;
              setCaptureState(fresh);
            }
            setBanner({ tone: "error", text: fresh.message });
            await refreshAll();
            return;
          }
          if (fresh.status === "Idle") {
            cancelPendingSealRefresh(sealedSessionId);
            if (stateReqSeq === captureStateSeqRef.current) {
              activeCaptureSessionIdRef.current = undefined;
              setCaptureState(fresh);
            }
            await refreshAll(expectedRecordingId);
            return;
          }
          if (
            (fresh.status === "Recording" ||
              fresh.status === "Starting" ||
              fresh.status === "Sealed" ||
              fresh.status === "Failed") &&
            fresh.sessionId !== sealedSessionId
          ) {
            cancelPendingSealRefresh(sealedSessionId);
            applyCaptureStateSnapshot(fresh, stateReqSeq);
            await refreshAll(expectedRecordingId);
            return;
          }
          if (Date.now() >= deadline) {
            return;
          }
          await waitBackoff(delayMs);
          delayMs = Math.min(
            SEAL_SYNC_MAX_BACKOFF_MS,
            Math.round(delayMs * 1.5),
          );
        }
      } finally {
        if (pendingSealRefreshesRef.current.get(sealedSessionId) === task) {
          if (task.timer !== undefined) {
            clearTimeout(task.timer);
            task.timer = undefined;
          }
          pendingSealRefreshesRef.current.delete(sealedSessionId);
        }
      }
    };

    const unsubscribe = api.capture.onTelemetry(
      (event: CaptureTelemetryEvent) => {
        switch (event.type) {
          case "ready": {
            if (terminalSessionIdsRef.current.has(event.sessionId)) {
              break;
            }
            captureStateSeqRef.current += 1;
            activeCaptureSessionIdRef.current = event.sessionId;
            setFlushedChunks(0);
            setRecordingElapsedMs(0);
            setCaptureState((prev) =>
              ensureRecordingCaptureState(prev, {
                sessionId: event.sessionId,
                mode: event.mode,
                flushIntervalMs: event.flushIntervalMs,
                startedAtMs: event.timestampMs,
              }),
            );
            const readyStateReqSeq = ++captureStateSeqRef.current;
            void api.capture.getState().then((fresh) => {
              if (disposed) return;
              if (fresh.status === "Sealed" || fresh.status === "Failed") {
                markTerminalSession(fresh.sessionId);
              }
              if (
                readyStateReqSeq === captureStateSeqRef.current &&
                fresh.status === "Recording" &&
                !terminalSessionIdsRef.current.has(fresh.sessionId)
              ) {
                applyCaptureStateSnapshot(fresh, readyStateReqSeq);
              }
            });
            break;
          }
          case "vu": {
            if (terminalSessionIdsRef.current.has(event.sessionId)) {
              break;
            }
            if (activeCaptureSessionIdRef.current !== event.sessionId) {
              captureStateSeqRef.current += 1;
              activeCaptureSessionIdRef.current = event.sessionId;
            }
            const nextVu: DualTrackVu = {
              localMic: event.localMic,
              systemAudio: event.systemAudio,
              timestampMs: event.timestampMs,
            };
            setLiveVu(nextVu);
            setCaptureState((prev) =>
              ensureRecordingCaptureState(prev, {
                sessionId: event.sessionId,
                startedAtMs: event.timestampMs,
                latestVu: nextVu,
              }),
            );
            break;
          }
          case "chunk_flushed":
            if (terminalSessionIdsRef.current.has(event.sessionId)) {
              break;
            }
            if (activeCaptureSessionIdRef.current !== event.sessionId) {
              captureStateSeqRef.current += 1;
              activeCaptureSessionIdRef.current = event.sessionId;
            }
            setFlushedChunks((prev) => prev + 1);
            setRecordingElapsedMs((prev) =>
              Math.max(prev, Math.round(event.durationMs)),
            );
            setCaptureState((prev) =>
              ensureRecordingCaptureState(prev, {
                sessionId: event.sessionId,
                startedAtMs: event.timestampMs,
              }),
            );
            break;
          case "sealed":
            markTerminalSession(event.sessionId);
            if (
              activeCaptureSessionIdRef.current === undefined ||
              activeCaptureSessionIdRef.current === event.sessionId
            ) {
              captureStateSeqRef.current += 1;
              activeCaptureSessionIdRef.current = undefined;
              setLiveVu(undefined);
              setCaptureState({ status: "Idle" });
            }
            if (!stoppingRef.current) {
              void schedulePostSealRefresh(event.sessionId);
            }
            break;
          case "error": {
            const eventSessionId =
              event.sessionId !== undefined && event.sessionId.length > 0
                ? event.sessionId
                : undefined;
            const currentActiveSessionId = activeCaptureSessionIdRef.current;
            const isTerminal = isTerminalCaptureError(
              event.code,
              event.recoverable,
            );
            if (eventSessionId !== undefined) {
              if (
                currentActiveSessionId !== undefined &&
                eventSessionId !== currentActiveSessionId
              ) {
                if (isTerminal) {
                  markTerminalSession(eventSessionId);
                }
                break;
              }
              if (terminalSessionIdsRef.current.has(eventSessionId)) {
                break;
              }
              setBanner({ tone: "error", text: event.message });
              if (isTerminal) {
                captureStateSeqRef.current += 1;
                markTerminalSession(eventSessionId);
                activeCaptureSessionIdRef.current = undefined;
                setLiveVu(undefined);
                setCaptureState({
                  status: "Failed",
                  sessionId: eventSessionId,
                  code: event.code,
                  message: event.message,
                  failedAtMs: event.timestampMs,
                });
              }
              break;
            }
            if (!isTerminal) {
              setBanner({ tone: "error", text: event.message });
              break;
            }
            const errStateReqSeq = ++captureStateSeqRef.current;
            void api.capture.getState().then((fresh) => {
              if (disposed) return;
              if (fresh.status === "Failed") {
                markTerminalSession(fresh.sessionId);
                if (errStateReqSeq === captureStateSeqRef.current) {
                  setBanner({ tone: "error", text: event.message });
                }
                applyCaptureStateSnapshot(fresh, errStateReqSeq);
                return;
              }
              if (fresh.status === "Sealed") {
                markTerminalSession(fresh.sessionId);
              }
              applyCaptureStateSnapshot(fresh, errStateReqSeq);
            });
            break;
          }
          case "status":
            if (event.state === "recording") {
              if (terminalSessionIdsRef.current.has(event.sessionId)) {
                break;
              }
              if (activeCaptureSessionIdRef.current !== event.sessionId) {
                captureStateSeqRef.current += 1;
                activeCaptureSessionIdRef.current = event.sessionId;
              }
              setCaptureState((prev) =>
                ensureRecordingCaptureState(prev, {
                  sessionId: event.sessionId,
                  mode: event.mode,
                  flushIntervalMs: event.flushIntervalMs,
                  startedAtMs: event.timestampMs,
                }),
              );
            } else if (event.state === "idle" || event.state === "sealed") {
              markTerminalSession(event.sessionId);
              if (
                activeCaptureSessionIdRef.current === undefined ||
                activeCaptureSessionIdRef.current === event.sessionId
              ) {
                captureStateSeqRef.current += 1;
                activeCaptureSessionIdRef.current = undefined;
                setLiveVu(undefined);
                setCaptureState({ status: "Idle" });
              }
              if (!stoppingRef.current && event.sessionId.length > 0) {
                void schedulePostSealRefresh(event.sessionId);
              }
            }
            break;
          default: {
            const exhaustive: never = event;
            return exhaustive;
          }
        }
      },
    );
    return () => {
      disposed = true;
      cancelAllPendingSealRefreshes();
      unsubscribe();
    };
  }, [
    api,
    applyCaptureStateSnapshot,
    cancelAllPendingSealRefreshes,
    cancelPendingSealRefresh,
    markTerminalSession,
    refreshAll,
  ]);

  const recordingStartedAtMs =
    captureState.status === "Recording" ? captureState.startedAtMs : undefined;

  useEffect(() => {
    if (!isRecording || recordingStartedAtMs === undefined) return;
    const updateElapsed = (): void => {
      setRecordingElapsedMs(Math.max(0, Date.now() - recordingStartedAtMs));
    };
    updateElapsed();
    const timer = setInterval(updateElapsed, 250);
    return () => clearInterval(timer);
  }, [isRecording, recordingStartedAtMs]);

  useEffect(() => {
    if (!paletteOpen) return;
    const trimmed = paletteQuery.trim();
    if (trimmed.length === 0) {
      setSearchHits([]);
      setSearchStatus("Type to search local SQLite FTS5 transcripts...");
      return;
    }
    let cancelled = false;
    void api.recordings.search({ text: trimmed, limit: 15 }).then((res) => {
      if (cancelled) return;
      if (!res.ok) {
        setSearchHits([]);
        setSearchStatus("No searchable terms.");
        return;
      }
      setSearchHits(res.value.hits);
      setSearchStatus(
        `SQLite FTS5 · ${res.value.elapsedMs.toFixed(1)} ms · ${res.value.hits.length} match(es)`,
      );
    });
    return () => {
      cancelled = true;
    };
  }, [api, paletteOpen, paletteQuery]);

  useKeyboardShortcut(
    "mod+k",
    (event) => {
      event.preventDefault();
      setPaletteOpen((prev) => !prev);
    },
    { when: () => initialView === "workspace" },
  );

  const handleStartRecording = useCallback(async (): Promise<void> => {
    const title =
      recordingTitle.trim().length > 0
        ? recordingTitle.trim()
        : `Meeting ${formatRelativeTimestamp(Date.now())}`;
    const sessionId = `rec-${Date.now()}-${++captureStartNonceRef.current}`;
    const hadActiveSession = activeCaptureSessionIdRef.current !== undefined;
    if (!hadActiveSession) {
      activeCaptureSessionIdRef.current = sessionId;
    }
    const res = await api.capture.start({
      sessionId,
      title,
      flushIntervalMs: 2_000,
    });
    if (!mountedRef.current) return;
    if (!res.ok) {
      if (activeCaptureSessionIdRef.current === sessionId) {
        activeCaptureSessionIdRef.current = undefined;
      }
      setBanner({
        tone: "error",
        text: "message" in res.error ? res.error.message : res.error.kind,
      });
      return;
    }
    if (
      (res.value.status === "Recording" || res.value.status === "Starting") &&
      terminalSessionIdsRef.current.has(res.value.sessionId)
    ) {
      return;
    }
    captureStateSeqRef.current += 1;
    activeCaptureSessionIdRef.current =
      res.value.status === "Recording" || res.value.status === "Starting"
        ? res.value.sessionId
        : undefined;
    setCaptureState(res.value);
    setRecordingElapsedMs(0);
    setFlushedChunks(0);
    setBanner({
      tone: "info",
      text: `Recording "${title}" with dual-track 48 kHz Ogg Opus.`,
    });
  }, [api, recordingTitle]);

  const handleStopRecording = useCallback(async (): Promise<void> => {
    stoppingRef.current = true;
    try {
      const res = await api.capture.stop();
      if (!mountedRef.current) return;
      if (!res.ok) {
        setBanner({
          tone: "error",
          text: "message" in res.error ? res.error.message : res.error.kind,
        });
        return;
      }
      markTerminalSession(res.value.sessionId);
      cancelPendingSealRefresh(res.value.sessionId);
      captureStateSeqRef.current += 1;
      activeCaptureSessionIdRef.current = undefined;
      setCaptureState({ status: "Idle" });
      setLiveVu(undefined);
      setRecordingTitle("");
      setBanner({
        tone: "success",
        text: `Sealed recording (${formatDurationMs(res.value.durationMs)}) into LocalOnly vault.`,
      });
      await refreshAll(res.value.recordingId);
    } finally {
      stoppingRef.current = false;
    }
  }, [api, cancelPendingSealRefresh, markTerminalSession, refreshAll]);

  const handleSeek = useCallback((offsetMs: number) => {
    const nextMs = Math.max(0, Math.round(offsetMs));
    setCurrentTimeMs(nextMs);
    setSeekRequest((prev) => ({ ms: nextMs, nonce: prev.nonce + 1 }));
  }, []);

  const handleAudioTimeUpdate = useCallback((offsetMs: number) => {
    setCurrentTimeMs(Math.max(0, Math.round(offsetMs)));
  }, []);

  const handleTitleCommit = useCallback(async (): Promise<void> => {
    if (activeDetail === undefined) return;
    const targetRecordingId = activeDetail.recordingId;
    const trimmed = titleDraft.trim();
    if (trimmed.length === 0 || trimmed === activeDetail.title) {
      setTitleDraft(activeDetail.title);
      return;
    }
    const res = await api.recordings.updateTitle({
      recordingId: targetRecordingId,
      title: trimmed,
    });
    if (!mountedRef.current) return;
    if (!res.ok) {
      setBanner({
        tone: "error",
        text: "message" in res.error ? res.error.message : res.error.kind,
      });
      return;
    }
    setActiveDetail((prev) =>
      prev !== undefined && prev.recordingId === targetRecordingId
        ? {
            ...prev,
            title: res.value.title,
            updatedAtMs: res.value.updatedAtMs,
          }
        : prev,
    );
    setRecordings((prev) =>
      prev.map((rec) =>
        rec.recordingId === res.value.recordingId
          ? {
              ...rec,
              title: res.value.title,
              updatedAtMs: res.value.updatedAtMs,
            }
          : rec,
      ),
    );
  }, [activeDetail, api, titleDraft]);

  const handleScratchpadChange = useCallback(
    (nextText: string) => {
      if (quittingRef.current) return;
      setScratchpadDraft(nextText);
      setScratchpadStatus("dirty");
      const targetId = activeDetail?.recordingId;
      if (targetId === undefined) return;
      bumpScratchpadEditRev(targetId);
      const prevLocal = latestLocalScratchpadRef.current.get(targetId);
      latestLocalScratchpadRef.current.set(targetId, {
        markdownText: nextText,
        persisted: prevLocal?.persisted,
        saveState: "dirty",
      });
      const entry = getOrCreateScratchpadEntry(targetId);
      if (entry.debounceTimer !== undefined) {
        clearTimeout(entry.debounceTimer);
      }
      entry.pendingMarkdown = nextText;
      const timer = setTimeout(() => {
        if (entry.debounceTimer === timer) {
          entry.debounceTimer = undefined;
        }
        drainScratchpadQueue(targetId);
      }, 350);
      entry.debounceTimer = timer;
    },
    [
      activeDetail?.recordingId,
      bumpScratchpadEditRev,
      drainScratchpadQueue,
      getOrCreateScratchpadEntry,
    ],
  );

  const applyRecordingPolicyNow = useCallback(
    async (
      recordingId: string,
      nextPolicy: WireRecordingPolicy,
    ): Promise<void> => {
      const res = await api.recordings.setPolicy({
        recordingId,
        policy: nextPolicy,
      });
      if (!res.ok) {
        setBanner({
          tone: "error",
          text: "message" in res.error ? res.error.message : res.error.kind,
        });
        return;
      }
      setPendingPolicy(undefined);
      setActiveDetail((prev) =>
        prev !== undefined && prev.recordingId === recordingId
          ? {
              ...prev,
              policy: res.value.policy,
              policyVersion: res.value.policyVersion,
              updatedAtMs: res.value.updatedAtMs,
            }
          : prev,
      );
      setRecordings((prev) =>
        prev.map((rec) =>
          rec.recordingId === recordingId
            ? {
                ...rec,
                policy: res.value.policy,
                policyVersion: res.value.policyVersion,
                updatedAtMs: res.value.updatedAtMs,
              }
            : rec,
        ),
      );
      setBanner({
        tone: "success",
        text: isStrictLocalOnly(res.value.policy)
          ? "Recording locked to LocalOnly; any disallowed cloud queue leases were revoked."
          : `Policy updated: Visibility ${res.value.policy.visibility}, Audio ${res.value.policy.inference.audio}, Text ${res.value.policy.inference.text}.`,
      });
    },
    [api],
  );

  const handlePolicyRequest = useCallback(
    (nextPolicy: WireRecordingPolicy) => {
      if (activeDetail === undefined) return;
      if (isPolicyLoweringTransition(activeDetail.policy, nextPolicy)) {
        setPendingPolicy(nextPolicy);
        return;
      }
      void applyRecordingPolicyNow(activeDetail.recordingId, nextPolicy);
    },
    [activeDetail, applyRecordingPolicyNow],
  );

  const handleGenerateMinutes = useCallback(async (): Promise<void> => {
    if (quittingRef.current || activeDetail === undefined) return;
    const targetRecordingId = activeDetail.recordingId;
    setGeneratingMinutes(true);
    setBanner(undefined);
    const flushed = await flushAndAwaitScratchpad(targetRecordingId);
    if (!mountedRef.current) return;
    if (!flushed.ok) {
      setGeneratingMinutes(false);
      setBanner({ tone: "error", text: flushed.error });
      return;
    }
    const res = await api.minutes.generate({
      recordingId: targetRecordingId,
      audioProviderId: routing.audioProviderId,
      textProviderId: routing.textProviderId,
      ...(routing.textModelId.length > 0
        ? { modelId: routing.textModelId }
        : {}),
    });
    if (!mountedRef.current) return;
    setGeneratingMinutes(false);
    if (!res.ok) {
      const errText =
        res.error.kind === "policy-denied"
          ? `Policy denied: ${res.error.reason}`
          : "message" in res.error
            ? res.error.message
            : res.error.kind;
      setBanner({ tone: "error", text: errText });
      return;
    }
    setBanner({
      tone: "success",
      text: `Generated Minutes Rev ${res.value.artefact.revision} via ${res.value.artefact.providerId} (${res.value.artefact.locality}).`,
    });
    if (selectedIdRef.current === targetRecordingId) {
      await loadRecordingDetail(targetRecordingId, currentTimeMs);
    }
    const qRes = await api.queue.status();
    if (mountedRef.current && qRes.ok) {
      setPendingJobs(qRes.value.pendingCount + qRes.value.leasedCount);
    }
  }, [
    activeDetail,
    api,
    currentTimeMs,
    flushAndAwaitScratchpad,
    loadRecordingDetail,
    routing,
  ]);

  const handleConfirmDelete = useCallback(async (): Promise<void> => {
    if (activeDetail === undefined || deletingRef.current) return;
    const deletedId = activeDetail.recordingId;
    const deletedTitle = activeDetail.title;
    deletingRef.current = true;
    try {
      const res = await api.recordings.deleteRecording({
        recordingId: deletedId,
        confirmed: true,
      });
      if (!mountedRef.current) return;
      if (!res.ok) {
        setBanner({
          tone: "error",
          text: "message" in res.error ? res.error.message : res.error.kind,
        });
        return;
      }
      const pendingEntry = scratchpadQueueRef.current.get(deletedId);
      if (pendingEntry !== undefined) {
        if (pendingEntry.debounceTimer !== undefined) {
          clearTimeout(pendingEntry.debounceTimer);
          pendingEntry.debounceTimer = undefined;
        }
        pendingEntry.pendingMarkdown = undefined;
        if (pendingEntry.inFlight === undefined) {
          scratchpadQueueRef.current.delete(deletedId);
        }
      }
      scratchpadEditRevRef.current.delete(deletedId);
      latestLocalScratchpadRef.current.delete(deletedId);
      setPendingDelete(false);
      const deletedPrefix = `${encodeURIComponent(deletedId)}:`;
      setCompletedActionIds((prev) => {
        let changed = false;
        const next = new Set<string>();
        for (const id of prev) {
          if (id.startsWith(deletedPrefix)) {
            changed = true;
          } else {
            next.add(id);
          }
        }
        return changed ? next : prev;
      });
      setBanner({
        tone: "info",
        text: `Deleted "${deletedTitle}" with causal tombstone and queue revocation.`,
      });
      await refreshAll();
    } catch (cause) {
      if (!mountedRef.current) return;
      setPendingDelete(false);
      setBanner({
        tone: "error",
        text: cause instanceof Error ? cause.message : String(cause),
      });
    } finally {
      deletingRef.current = false;
    }
  }, [activeDetail, api, refreshAll]);

  const handleRenameSpeaker = useCallback(
    async (previousLabel: string, nextLabel: string): Promise<void> => {
      if (activeDetail === undefined) return;
      const targetRecordingId = activeDetail.recordingId;
      const hasStoredLabel = activeDetail.segments.some(
        (seg) => seg.speakerLabel === previousLabel,
      );
      const fallbackRole = fallbackTrackRoleForSpeakerLabel(previousLabel);
      const hasUnlabeledFallback =
        fallbackRole !== undefined &&
        activeDetail.segments.some(
          (seg) =>
            seg.trackRole === fallbackRole &&
            (seg.speakerLabel === undefined ||
              seg.speakerLabel.trim().length === 0),
        );
      const payload: RenameSpeakerIpcPayload =
        hasStoredLabel && hasUnlabeledFallback
          ? {
              recordingId: targetRecordingId,
              previousSpeakerLabel: previousLabel,
              unlabeledTrackRole: fallbackRole,
              newSpeakerLabel: nextLabel,
            }
          : hasUnlabeledFallback
            ? {
                recordingId: targetRecordingId,
                unlabeledTrackRole: fallbackRole,
                newSpeakerLabel: nextLabel,
              }
            : {
                recordingId: targetRecordingId,
                previousSpeakerLabel: previousLabel,
                newSpeakerLabel: nextLabel,
              };
      const res = await api.recordings.renameSpeaker(payload);
      if (!mountedRef.current) return;
      if (!res.ok) {
        setBanner({
          tone: "error",
          text: "message" in res.error ? res.error.message : res.error.kind,
        });
        return;
      }
      if (selectedIdRef.current === targetRecordingId) {
        setActiveSpeakerLabel(nextLabel);
        await loadRecordingDetail(targetRecordingId, currentTimeMs);
      }
    },
    [activeDetail, api, currentTimeMs, loadRecordingDetail],
  );

  useEffect(() => {
    if (initialView !== "workspace") return;
    return api.moments.onMomentAdded(({ moment }) => {
      setActiveDetail((detail) => {
        if (!detail || detail.recordingId !== moment.recordingId) return detail;
        const moments = detail.moments ?? [];
        if (moments.some((pin) => pin.momentId === moment.momentId))
          return detail;
        return { ...detail, moments: [...moments, moment] };
      });
    });
  }, [api, initialView]);

  const transcriptLines = useMemo(
    () =>
      activeDetail !== undefined
        ? buildTranscriptLines(activeDetail.segments)
        : [],
    [activeDetail],
  );

  const uniqueSpeakers = useMemo(() => {
    const seen = new Set<string>();
    const list: string[] = [];
    for (const line of transcriptLines) {
      if (!seen.has(line.speakerLabel)) {
        seen.add(line.speakerLabel);
        list.push(line.speakerLabel);
      }
    }
    return list;
  }, [transcriptLines]);

  const waveformTracks = useMemo(
    () => (activeDetail !== undefined ? buildWaveformTracks(activeDetail) : []),
    [activeDetail],
  );

  const activeMinutesArtefact = useMemo(() => {
    if (
      activeDetail === undefined ||
      activeDetail.minutesRevisions.length === 0
    ) {
      return undefined;
    }
    const idx =
      selectedRevisionIndex !== undefined
        ? Math.min(
            activeDetail.minutesRevisions.length - 1,
            Math.max(0, selectedRevisionIndex),
          )
        : activeDetail.minutesRevisions.length - 1;
    return activeDetail.minutesRevisions[idx];
  }, [activeDetail, selectedRevisionIndex]);

  const minutesDocument = useMemo(() => {
    if (activeDetail === undefined) {
      return buildEmptyMinutesDocument("Select a meeting", []);
    }
    if (activeMinutesArtefact !== undefined) {
      return minutesArtefactToDocument(
        activeMinutesArtefact,
        activeDetail.title,
        completedActionIds,
      );
    }
    return buildEmptyMinutesDocument(
      activeDetail.title,
      activeDetail.plaudSummaries,
    );
  }, [activeDetail, activeMinutesArtefact, completedActionIds]);

  const filteredRecordings = useMemo(() => {
    const needle = listFilter.trim().toLowerCase();
    return recordings.filter((rec) => {
      const badge = describeRecordingSource(rec.source, rec.recordingId);
      if (sourceFilter === "mac" && badge.category !== "mac") return false;
      if (sourceFilter === "plaud" && badge.category !== "plaud") return false;
      if (needle.length > 0) {
        return (
          rec.title.toLowerCase().includes(needle) ||
          badge.label.toLowerCase().includes(needle)
        );
      }
      return true;
    });
  }, [listFilter, recordings, sourceFilter]);

  const paletteCommands: readonly CommandPaletteEntry[] = useMemo(
    () => [
      {
        id: isRecording ? "stop-recording" : "start-recording",
        label: isRecording
          ? "Stop Dual-Track Recording"
          : "Start Dual-Track Recording",
        group: "Capture",
        risk: "safe",
        shortcut: "mod+shift+r",
      },
      {
        id: "generate-minutes",
        label: "Generate Cited Minutes",
        group: "Minutes",
        risk: "safe",
        disabled: activeDetail === undefined,
      },
      {
        id: "open-providers",
        label: "Open Provider Settings",
        group: "Settings",
        risk: "safe",
      },
      {
        id: "open-plaud",
        label: "Open Plaud Sync & Export",
        group: "Plaud",
        risk: "safe",
      },
      {
        id: "toggle-theme",
        label:
          theme === "dark" ? "Switch to Light Mode" : "Switch to Dark Mode",
        group: "Appearance",
        risk: "safe",
      },
      {
        id: "delete-recording",
        label: "Delete Active Recording",
        group: "Danger",
        risk: "destructive",
        disabled: activeDetail === undefined,
        confirmMessage:
          "Permanently delete the active recording and revoke cloud leases",
      },
    ],
    [activeDetail, isRecording, theme],
  );

  const handleSelectCommand = useCallback(
    (commandId: string) => {
      switch (commandId) {
        case "start-recording":
          void handleStartRecording();
          break;
        case "stop-recording":
          void handleStopRecording();
          break;
        case "generate-minutes":
          void handleGenerateMinutes();
          break;
        case "open-providers":
          setProvidersDrawerOpen(true);
          break;
        case "open-plaud":
          setPlaudDrawerOpen(true);
          break;
        case "toggle-theme":
          setTheme((prev) => (prev === "dark" ? "light" : "dark"));
          break;
        case "delete-recording":
          setPendingDelete(true);
          break;
        default:
          break;
      }
    },
    [handleGenerateMinutes, handleStartRecording, handleStopRecording],
  );

  const handleSelectSearchHit = useCallback(
    (hit: WireSearchHit) => {
      selectRecordingId(hit.recordingId);
      setPaletteOpen(false);
      void loadRecordingDetail(hit.recordingId, hit.startMs);
    },
    [loadRecordingDetail, selectRecordingId],
  );

  const statusStripCapture: CaptureState = isRecording
    ? { kind: "recording", elapsedMs: recordingElapsedMs }
    : generatingMinutes
      ? { kind: "transcribing", progressPercent: 60 }
      : { kind: "idle" };

  const activePolicy: WireRecordingPolicy =
    activeDetail?.policy ?? DEFAULT_WIRE_RECORDING_POLICY;

  if (initialView === "menubar") {
    return (
      <AgentBridgeProvider {...(bridge !== undefined ? { bridge } : {})}>
        <MiniRecorderView
          isRecording={isRecording}
          elapsedMs={recordingElapsedMs}
          flushedChunks={flushedChunks}
          sessionTitle={
            captureState.status === "Recording" &&
            recordingTitle.trim().length === 0
              ? captureState.title
              : recordingTitle
          }
          onSessionTitleChange={setRecordingTitle}
          vu={liveVu}
          onStartRecording={() => {
            void handleStartRecording();
          }}
          onStopRecording={() => {
            void handleStopRecording();
          }}
          onOpenWorkspace={() => {
            void api.window.openWorkspace();
          }}
          {...(banner !== undefined ? { statusMessage: banner.text } : {})}
          mode={theme}
        />
      </AgentBridgeProvider>
    );
  }

  return (
    <AgentBridgeProvider {...(bridge !== undefined ? { bridge } : {})}>
      <div
        data-component="cominutes-desktop-app"
        inert={isQuitting}
        data-theme={theme}
        style={{
          backgroundColor: palette.canvas,
          color: palette.textPrimary,
        }}
        className="flex h-screen w-screen flex-col overflow-hidden"
      >
        <header
          style={{
            backgroundColor: palette.surface,
            borderBottom: `1px solid ${palette.border}`,
          }}
          className="flex h-12 shrink-0 items-center justify-between gap-3 px-4"
        >
          <div className="flex items-center gap-3">
            <CoMinutesWordmark size={18} theme={theme} />
            <span
              style={{
                backgroundColor: "rgba(16,185,129,0.12)",
                color: palette.accentText.localOnly,
                fontFamily: DesignTokens.typography.fontFamily.mono,
              }}
              className="rounded-full px-2 py-0.5 text-[10px] font-medium"
            >
              Local Vault
            </span>
          </div>

          <div
            style={{
              backgroundColor: palette.elevated,
              border: `1px solid ${palette.border}`,
              borderRadius: `${DesignTokens.radii.full}px`,
            }}
            className="flex items-center gap-2.5 px-2.5 py-1"
          >
            {isRecording ? (
              <>
                <ActionButton
                  risk="safe"
                  aria-label="Stop Recording"
                  onClick={() => {
                    void handleStopRecording();
                  }}
                  style={{
                    backgroundColor: DesignTokens.accents.recording,
                    color: "#FFFFFF",
                    borderRadius: `${DesignTokens.radii.full}px`,
                  }}
                  className="inline-flex cursor-pointer items-center gap-1.5 px-2.5 py-0.5 text-xs font-medium"
                >
                  <span className="inline-block h-1.5 w-1.5 rounded-full bg-white" />
                  Stop {formatAudioOffsetMs(recordingElapsedMs)}
                </ActionButton>
                <MiniInlineVu
                  label="Mic"
                  trackKey="local_mic"
                  rms={liveVu?.localMic.rms ?? 0}
                  accent={DesignTokens.accents.localOnly}
                  mode={theme}
                />
                <MiniInlineVu
                  label="Sys"
                  trackKey="system_audio"
                  rms={liveVu?.systemAudio.rms ?? 0}
                  accent={DesignTokens.accents.hubMcpOnly}
                  mode={theme}
                />
              </>
            ) : (
              <>
                <input
                  aria-label="New recording title"
                  value={recordingTitle}
                  onChange={(event) =>
                    setRecordingTitle(event.currentTarget.value)
                  }
                  placeholder="Quick meeting title..."
                  style={{
                    backgroundColor: "transparent",
                    color: palette.textPrimary,
                  }}
                  className="w-40 text-xs outline-none placeholder:text-zinc-500"
                />
                <ActionButton
                  risk="safe"
                  aria-label="Start Recording"
                  onClick={() => {
                    void handleStartRecording();
                  }}
                  style={{
                    backgroundColor: DesignTokens.accents.recording,
                    color: "#FFFFFF",
                    borderRadius: `${DesignTokens.radii.full}px`,
                  }}
                  className="inline-flex cursor-pointer items-center gap-1.5 px-2.5 py-0.5 text-xs font-medium"
                >
                  <span className="inline-block h-1.5 w-1.5 rounded-full bg-white" />
                  Record
                </ActionButton>
              </>
            )}
          </div>

          <div className="flex items-center gap-1.5">
            <ActionButton
              risk="safe"
              aria-label="Open Search and Command Palette"
              onClick={() => setPaletteOpen(true)}
              style={{
                backgroundColor: palette.elevated,
                border: `1px solid ${palette.border}`,
                color: palette.textSecondary,
                borderRadius: `${DesignTokens.radii.sm}px`,
              }}
              className="inline-flex cursor-pointer items-center gap-2 px-2.5 py-1 text-xs"
            >
              <span>Search</span>
              <kbd
                style={{
                  color: palette.textMuted,
                  fontFamily: DesignTokens.typography.fontFamily.mono,
                }}
                className="text-[10px]"
              >
                ⌘K
              </kbd>
            </ActionButton>

            <ActionButton
              risk="safe"
              aria-label="Open Plaud Sync Drawer"
              onClick={() => setPlaudDrawerOpen(true)}
              style={{
                backgroundColor: palette.elevated,
                border: `1px solid ${palette.border}`,
                color: palette.textPrimary,
                borderRadius: `${DesignTokens.radii.sm}px`,
              }}
              className="cursor-pointer px-2.5 py-1 text-xs font-medium"
            >
              Plaud
            </ActionButton>

            <ActionButton
              risk="safe"
              aria-label="Open Provider Settings Drawer"
              onClick={() => setProvidersDrawerOpen(true)}
              style={{
                backgroundColor: palette.elevated,
                border: `1px solid ${palette.border}`,
                color: palette.textPrimary,
                borderRadius: `${DesignTokens.radii.sm}px`,
              }}
              className="cursor-pointer px-2.5 py-1 text-xs font-medium"
            >
              Providers
            </ActionButton>

            <ActionButton
              risk="safe"
              aria-label={
                theme === "dark"
                  ? "Switch to Light Mode"
                  : "Switch to Dark Mode"
              }
              onClick={() =>
                setTheme((prev) => (prev === "dark" ? "light" : "dark"))
              }
              style={{
                backgroundColor: palette.elevated,
                border: `1px solid ${palette.border}`,
                color: palette.textSecondary,
                borderRadius: `${DesignTokens.radii.sm}px`,
              }}
              className="cursor-pointer px-2 py-1 text-xs"
            >
              {theme === "dark" ? "Light" : "Dark"}
            </ActionButton>
          </div>
        </header>

        <div className="flex min-h-0 flex-1 overflow-hidden">
          <aside
            aria-label="Meetings list"
            style={{
              backgroundColor: palette.surface,
              borderRight: `1px solid ${palette.border}`,
            }}
            className="flex w-72 shrink-0 flex-col overflow-hidden"
          >
            <div
              style={{ borderBottom: `1px solid ${palette.border}` }}
              className="flex flex-col gap-2 p-3"
            >
              <input
                aria-label="Filter meetings"
                value={listFilter}
                onChange={(event) => setListFilter(event.currentTarget.value)}
                placeholder="Filter meetings..."
                style={{
                  backgroundColor: palette.canvas,
                  border: `1px solid ${palette.border}`,
                  borderRadius: `${DesignTokens.radii.sm}px`,
                  color: palette.textPrimary,
                }}
                className="w-full px-2.5 py-1.5 text-xs outline-none focus:border-indigo-500"
              />
              <div className="flex items-center gap-1">
                {(["all", "mac", "plaud"] as const).map((tab) => (
                  <ActionButton
                    key={tab}
                    risk="safe"
                    aria-label={`Filter source ${tab}`}
                    onClick={() => setSourceFilter(tab)}
                    style={{
                      backgroundColor:
                        sourceFilter === tab ? palette.elevated : "transparent",
                      border: `1px solid ${
                        sourceFilter === tab
                          ? palette.borderStrong
                          : "transparent"
                      }`,
                      color:
                        sourceFilter === tab
                          ? palette.textPrimary
                          : palette.textMuted,
                      borderRadius: `${DesignTokens.radii.sm}px`,
                    }}
                    className="cursor-pointer px-2 py-0.5 text-[11px] font-medium capitalize"
                  >
                    {tab === "all"
                      ? `All (${recordings.length})`
                      : tab === "mac"
                        ? "Mac"
                        : "Plaud"}
                  </ActionButton>
                ))}
              </div>
            </div>

            <div className="flex-1 overflow-y-auto p-2">
              {filteredRecordings.length === 0 ? (
                <div
                  style={{ color: palette.textMuted }}
                  className="px-3 py-8 text-center text-xs"
                >
                  No meetings yet. Click Record or open Plaud to import.
                </div>
              ) : (
                <ul className="flex flex-col gap-1">
                  {filteredRecordings.map((rec) => {
                    const isSelected = rec.recordingId === selectedId;
                    const badge = describeRecordingSource(
                      rec.source,
                      rec.recordingId,
                    );
                    const hasCloud =
                      rec.policy.inference.audio === "CloudAllowed" ||
                      rec.policy.inference.text === "CloudAllowed";
                    const policyColor = hasCloud
                      ? DesignTokens.accents.cloudMirror
                      : accentForVisibility(rec.policy.visibility);

                    return (
                      <li key={rec.recordingId}>
                        <ActionButton
                          risk="safe"
                          aria-label={`Open meeting ${rec.title}`}
                          onClick={() => {
                            selectRecordingId(rec.recordingId);
                            void loadRecordingDetail(rec.recordingId);
                          }}
                          style={{
                            backgroundColor: isSelected
                              ? palette.elevated
                              : "transparent",
                            border: `1px solid ${
                              isSelected ? palette.borderStrong : "transparent"
                            }`,
                            borderRadius: `${DesignTokens.radii.md}px`,
                            color: palette.textPrimary,
                          }}
                          className="flex w-full cursor-pointer flex-col gap-1.5 px-2.5 py-2 text-left"
                        >
                          <div className="flex items-start justify-between gap-2">
                            <span className="truncate text-xs font-medium leading-snug">
                              {rec.title}
                            </span>
                            <span
                              style={{
                                color: palette.textMuted,
                                fontFamily:
                                  DesignTokens.typography.fontFamily.mono,
                              }}
                              className="cm-tabular shrink-0 text-[10px]"
                            >
                              {formatDurationMs(rec.durationMs)}
                            </span>
                          </div>
                          <div className="flex items-center justify-between gap-2 text-[10px]">
                            <span
                              style={{
                                backgroundColor: palette.canvas,
                                border: `1px solid ${palette.border}`,
                                color: palette.textSecondary,
                              }}
                              className="rounded px-1.5 py-0.5"
                            >
                              {badge.label}
                            </span>
                            <span
                              style={{ color: palette.textMuted }}
                              className="inline-flex items-center gap-1"
                            >
                              <span
                                style={{ backgroundColor: policyColor }}
                                className="inline-block h-1.5 w-1.5 rounded-full"
                              />
                              {hasCloud
                                ? "CloudAllowed"
                                : rec.policy.visibility}
                            </span>
                          </div>
                        </ActionButton>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </aside>

          <main className="flex min-w-0 flex-1 flex-col overflow-y-auto">
            {banner !== undefined && (
              <div
                data-slot="workspace-banner"
                data-tone={banner.tone}
                style={{
                  backgroundColor:
                    banner.tone === "error"
                      ? "rgba(239,68,68,0.12)"
                      : banner.tone === "success"
                        ? "rgba(16,185,129,0.12)"
                        : palette.elevated,
                  borderBottom: `1px solid ${palette.border}`,
                  color:
                    banner.tone === "error"
                      ? palette.accentText.recording
                      : banner.tone === "success"
                        ? palette.accentText.localOnly
                        : palette.textSecondary,
                }}
                className="flex items-center justify-between gap-2 px-5 py-2 text-xs"
              >
                <span>{banner.text}</span>
                <ActionButton
                  risk="safe"
                  aria-label="Dismiss notification"
                  onClick={() => setBanner(undefined)}
                  style={{ color: palette.textMuted }}
                  className="cursor-pointer px-1.5 py-0.5 text-[11px]"
                >
                  Dismiss
                </ActionButton>
              </div>
            )}

            {activeDetail === undefined ? (
              <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
                <CoMinutesWordmark size={26} theme={theme} />
                <p
                  style={{ color: palette.textSecondary }}
                  className="max-w-md text-sm"
                >
                  Record dual-track audio locally, sync a Plaud recorder over
                  BLE, or import a Plaud Export archive to browse cited Minutes
                  and sub-30ms FTS5 search.
                </p>
              </div>
            ) : (
              <div className="flex flex-col gap-4 p-5">
                <section
                  style={{ borderBottom: `1px solid ${palette.border}` }}
                  className="flex flex-col gap-3 pb-4"
                >
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0 flex-1">
                      <input
                        aria-label="Meeting title"
                        value={titleDraft}
                        onChange={(event) =>
                          setTitleDraft(event.currentTarget.value)
                        }
                        onBlur={() => {
                          void handleTitleCommit();
                        }}
                        onKeyDown={(event) => {
                          if (event.key === "Enter") {
                            void handleTitleCommit();
                          }
                        }}
                        style={{
                          backgroundColor: "transparent",
                          color: palette.textPrimary,
                        }}
                        className="w-full text-lg font-semibold tracking-tight outline-none focus:underline"
                      />
                      <div
                        style={{ color: palette.textMuted }}
                        className="mt-1 flex flex-wrap items-center gap-2 text-xs"
                      >
                        <span>
                          {
                            describeRecordingSource(
                              activeDetail.source,
                              activeDetail.recordingId,
                            ).label
                          }
                        </span>
                        <span>·</span>
                        <span
                          style={{
                            fontFamily: DesignTokens.typography.fontFamily.mono,
                          }}
                          className="cm-tabular"
                        >
                          {formatDurationMs(activeDetail.durationMs)}
                        </span>
                        <span>·</span>
                        <span
                          style={{
                            fontFamily: DesignTokens.typography.fontFamily.mono,
                          }}
                          className="cm-tabular"
                        >
                          {formatRelativeTimestamp(activeDetail.createdAtMs)}
                        </span>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <PrivacyPolicyPill
                        policy={pendingPolicy ?? activeDetail.policy}
                        onPolicyChange={handlePolicyRequest}
                        inlinePopover
                        mode={theme}
                      />

                      {!isStrictLocalOnly(activeDetail.policy) && (
                        <ActionButton
                          risk="safe"
                          aria-label="Lock to LocalOnly"
                          onClick={() => {
                            void applyRecordingPolicyNow(
                              activeDetail.recordingId,
                              DEFAULT_WIRE_RECORDING_POLICY,
                            );
                          }}
                          style={{
                            backgroundColor: "rgba(16,185,129,0.14)",
                            border: `1px solid ${DesignTokens.accents.localOnly}`,
                            color: palette.accentText.localOnly,
                            borderRadius: `${DesignTokens.radii.sm}px`,
                          }}
                          className="cursor-pointer px-2.5 py-1 text-xs font-medium"
                        >
                          Lock LocalOnly
                        </ActionButton>
                      )}

                      <ActionButton
                        risk="safe"
                        aria-label="Generate Minutes"
                        disabled={generatingMinutes}
                        onClick={() => {
                          void handleGenerateMinutes();
                        }}
                        style={{
                          backgroundColor: palette.interactive.primaryBg,
                          color: palette.interactive.primaryFg,
                          borderRadius: `${DesignTokens.radii.sm}px`,
                        }}
                        className="cursor-pointer px-3 py-1.5 text-xs font-medium disabled:opacity-50"
                      >
                        {generatingMinutes
                          ? "Generating..."
                          : "Generate Minutes"}
                      </ActionButton>

                      <ActionButton
                        risk="destructive"
                        confirmMessage="Permanently delete this recording and revoke cloud leases"
                        aria-label="Delete recording"
                        onClick={() => setPendingDelete(true)}
                        style={{
                          backgroundColor: palette.elevated,
                          border: `1px solid ${palette.borderStrong}`,
                          color: palette.accentText.recording,
                          borderRadius: `${DesignTokens.radii.sm}px`,
                        }}
                        className="cursor-pointer px-2.5 py-1.5 text-xs font-medium"
                      >
                        Delete
                      </ActionButton>
                    </div>
                  </div>

                  {pendingPolicy !== undefined && (
                    <div
                      data-slot="policy-confirm-bar"
                      style={{
                        backgroundColor: "rgba(245,158,11,0.12)",
                        border: `1px solid ${DesignTokens.accents.cloudMirror}`,
                        borderRadius: `${DesignTokens.radii.md}px`,
                      }}
                      className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5 text-xs"
                    >
                      <div>
                        <span
                          style={{ color: palette.accentText.cloudMirror }}
                          className="font-semibold"
                        >
                          Confirm Privacy Policy Change:
                        </span>{" "}
                        <span style={{ color: palette.textPrimary }}>
                          Visibility {pendingPolicy.visibility} · Audio{" "}
                          {pendingPolicy.inference.audio} · Text{" "}
                          {pendingPolicy.inference.text}
                        </span>
                      </div>
                      <div className="flex items-center gap-2">
                        <ActionButton
                          risk="safe"
                          aria-label="Cancel Policy Change"
                          onClick={() => setPendingPolicy(undefined)}
                          style={{
                            border: `1px solid ${palette.borderStrong}`,
                            color: palette.textSecondary,
                            borderRadius: `${DesignTokens.radii.sm}px`,
                          }}
                          className="cursor-pointer px-2.5 py-1 text-xs"
                        >
                          Cancel
                        </ActionButton>
                        <ActionButton
                          risk="confirm-privacy"
                          confirmMessage="Confirm lowering recording privacy policy"
                          aria-label="Confirm Policy Change"
                          onClick={() => {
                            void applyRecordingPolicyNow(
                              activeDetail.recordingId,
                              pendingPolicy,
                            );
                          }}
                          style={{
                            backgroundColor: DesignTokens.accents.cloudMirror,
                            color: "#09090B",
                            borderRadius: `${DesignTokens.radii.sm}px`,
                          }}
                          className="cursor-pointer px-3 py-1 text-xs font-semibold"
                        >
                          Confirm Policy Change
                        </ActionButton>
                      </div>
                    </div>
                  )}

                  {pendingDelete && (
                    <div
                      data-slot="delete-confirm-bar"
                      style={{
                        backgroundColor: "rgba(239,68,68,0.12)",
                        border: `1px solid ${DesignTokens.accents.recording}`,
                        borderRadius: `${DesignTokens.radii.md}px`,
                      }}
                      className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5 text-xs"
                    >
                      <span style={{ color: palette.accentText.recording }}>
                        Delete &ldquo;{activeDetail.title}&rdquo;? This writes a
                        causal tombstone and revokes queued jobs.
                      </span>
                      <div className="flex items-center gap-2">
                        <ActionButton
                          risk="safe"
                          aria-label="Cancel Delete"
                          onClick={() => setPendingDelete(false)}
                          style={{
                            border: `1px solid ${palette.borderStrong}`,
                            color: palette.textSecondary,
                            borderRadius: `${DesignTokens.radii.sm}px`,
                          }}
                          className="cursor-pointer px-2.5 py-1 text-xs"
                        >
                          Cancel
                        </ActionButton>
                        <ActionButton
                          risk="destructive"
                          confirmMessage="Permanently delete recording from local vault"
                          aria-label="Confirm Delete Recording"
                          onClick={() => {
                            void handleConfirmDelete();
                          }}
                          style={{
                            backgroundColor: DesignTokens.accents.recording,
                            color: "#FFFFFF",
                            borderRadius: `${DesignTokens.radii.sm}px`,
                          }}
                          className="cursor-pointer px-3 py-1 text-xs font-semibold"
                        >
                          Confirm Delete
                        </ActionButton>
                      </div>
                    </div>
                  )}
                </section>

                <section className="flex flex-col gap-2">
                  <DualTrackWaveform
                    tracks={waveformTracks}
                    durationMs={Math.max(activeDetail.durationMs, 1_000)}
                    currentTimeMs={currentTimeMs}
                    onSeek={handleSeek}
                    isRecording={isRecording}
                    mode={theme}
                  />
                  <PlaybackBar
                    tracks={activeDetail.tracks}
                    durationMs={Math.max(activeDetail.durationMs, 1_000)}
                    currentTimeMs={currentTimeMs}
                    seekRequest={seekRequest}
                    isPlaying={isPlaying}
                    playbackRate={playbackRate}
                    onTogglePlay={() => setIsPlaying((prev) => !prev)}
                    onSeek={handleSeek}
                    onTimeUpdate={handleAudioTimeUpdate}
                    onEnded={() => setIsPlaying(false)}
                    onCycleRate={() =>
                      setPlaybackRateIdx(
                        (prev) => (prev + 1) % PLAYBACK_RATES.length,
                      )
                    }
                    mode={theme}
                  />
                </section>

                <section className="grid grid-cols-1 gap-4 xl:grid-cols-12">
                  <div className="flex flex-col gap-2 xl:col-span-5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <h2
                          style={{ color: palette.textSecondary }}
                          className="text-xs font-semibold uppercase tracking-wider"
                        >
                          Transcript
                        </h2>
                        <span
                          style={{
                            color: palette.textMuted,
                            fontFamily: DesignTokens.typography.fontFamily.mono,
                          }}
                          className="cm-tabular text-[11px]"
                        >
                          {transcriptLines.length} segment(s)
                          {activeDetail.moments?.length
                            ? ` · ${activeDetail.moments.length} pinned`
                            : ""}
                        </span>
                      </div>

                      {uniqueSpeakers.length > 0 && (
                        <div className="flex flex-wrap items-center gap-1.5">
                          {uniqueSpeakers.map((speaker) => (
                            <SpeakerChipPopover
                              key={speaker}
                              speakerId={
                                activeSpeakerLabel === speaker
                                  ? `active-${speaker}`
                                  : speaker
                              }
                              speakerLabel={speaker}
                              onConfirmSpeaker={(nextName) => {
                                void handleRenameSpeaker(speaker, nextName);
                              }}
                              mode={theme}
                            />
                          ))}
                        </div>
                      )}
                    </div>

                    {activeDetail.moments?.length ? (
                      <MomentTimeline
                        key={activeDetail.recordingId}
                        lines={transcriptLines}
                        moments={activeDetail.moments}
                        api={api}
                        currentTimeMs={currentTimeMs}
                        onSeek={handleSeek}
                        onSpeaker={setActiveSpeakerLabel}
                      />
                    ) : (
                      <TranscriptStream
                        lines={transcriptLines}
                        currentTimeMs={currentTimeMs}
                        onSeek={(offsetMs) => handleSeek(offsetMs)}
                        onSpeakerClick={(line: TranscriptLine) => {
                          setActiveSpeakerLabel(line.speakerLabel);
                        }}
                        heightPx={460}
                        mode={theme}
                      />
                    )}
                  </div>

                  <div className="flex flex-col gap-3 xl:col-span-7">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <h2
                          style={{ color: palette.textSecondary }}
                          className="text-xs font-semibold uppercase tracking-wider"
                        >
                          Minutes &amp; Owner Scratchpad
                        </h2>
                        {activeDetail.minutesRevisions.length > 0 && (
                          <div className="flex items-center gap-1">
                            {activeDetail.minutesRevisions.map((rev, idx) => (
                              <ActionButton
                                key={rev.revision}
                                risk="safe"
                                aria-label={`View Minutes revision ${rev.revision}`}
                                onClick={() => setSelectedRevisionIndex(idx)}
                                style={{
                                  backgroundColor:
                                    activeMinutesArtefact?.revision ===
                                    rev.revision
                                      ? palette.elevated
                                      : "transparent",
                                  border: `1px solid ${palette.border}`,
                                  color: palette.textSecondary,
                                  fontFamily:
                                    DesignTokens.typography.fontFamily.mono,
                                  borderRadius: `${DesignTokens.radii.sm}px`,
                                }}
                                className="cursor-pointer px-2 py-0.5 text-[10px]"
                              >
                                Rev {rev.revision} · {rev.providerId}
                              </ActionButton>
                            ))}
                          </div>
                        )}
                      </div>

                      <div className="flex items-center gap-2">
                        <span
                          data-slot="scratchpad-status"
                          style={{
                            color:
                              scratchpadStatus === "saved"
                                ? palette.accentText.localOnly
                                : palette.textMuted,
                            fontFamily: DesignTokens.typography.fontFamily.mono,
                          }}
                          className="text-[11px]"
                        >
                          {scratchpadStatus === "saving"
                            ? "Saving..."
                            : scratchpadStatus === "dirty"
                              ? "Unsaved"
                              : "Saved"}
                        </span>
                        <ActionButton
                          risk="safe"
                          aria-label="Save Scratchpad"
                          onClick={() => {
                            if (quittingRef.current) return;
                            const entry = getOrCreateScratchpadEntry(
                              activeDetail.recordingId,
                            );
                            entry.pendingMarkdown = scratchpadDraft;
                            flushPendingScratchpad(activeDetail.recordingId);
                          }}
                          style={{
                            backgroundColor: palette.elevated,
                            border: `1px solid ${palette.border}`,
                            color: palette.textPrimary,
                            borderRadius: `${DesignTokens.radii.sm}px`,
                          }}
                          className="cursor-pointer px-2 py-0.5 text-[11px] font-medium"
                        >
                          Save Scratchpad
                        </ActionButton>
                      </div>
                    </div>

                    <MinutesView
                      minutes={minutesDocument}
                      scratchpad={scratchpadDraft}
                      onScratchpadChange={handleScratchpadChange}
                      onSeek={(offsetMs) => handleSeek(offsetMs)}
                      onToggleActionItem={(id, completed) => {
                        setCompletedActionIds((prev) => {
                          const next = new Set(prev);
                          if (completed) {
                            next.add(id);
                          } else {
                            next.delete(id);
                          }
                          return next;
                        });
                      }}
                      layout="split"
                      mode={theme}
                    />

                    {activeDetail.plaudSummaries.length > 0 && (
                      <section
                        data-slot="imported-plaud-summaries"
                        style={{
                          backgroundColor: palette.surface,
                          border: `1px solid ${palette.border}`,
                          borderRadius: `${DesignTokens.radii.md}px`,
                        }}
                        className="flex flex-col gap-2 p-4"
                      >
                        <h3
                          style={{ color: palette.textMuted }}
                          className="text-[11px] font-medium uppercase tracking-wider"
                        >
                          Imported Plaud Summaries (
                          {activeDetail.plaudSummaries.length})
                        </h3>
                        {activeDetail.plaudSummaries.map((summary) => (
                          <article
                            key={summary.summaryId}
                            style={{
                              backgroundColor: palette.elevated,
                              border: `1px solid ${palette.border}`,
                              borderRadius: `${DesignTokens.radii.sm}px`,
                            }}
                            className="p-3"
                          >
                            <div className="mb-1.5 flex items-center justify-between text-xs">
                              <span className="font-medium">
                                {summary.fileName}
                              </span>
                              <span
                                style={{ color: palette.textMuted }}
                                className="text-[11px]"
                              >
                                {summary.category} · {summary.format}
                              </span>
                            </div>
                            <pre
                              style={{
                                color: palette.textSecondary,
                                fontFamily:
                                  DesignTokens.typography.fontFamily.sans,
                              }}
                              className="whitespace-pre-wrap text-xs leading-relaxed"
                            >
                              {summary.content}
                            </pre>
                          </article>
                        ))}
                      </section>
                    )}
                  </div>
                </section>
              </div>
            )}
          </main>
        </div>

        <SystemStatusStrip
          hubState="online"
          hubLabel="Local Vault Ready"
          capture={statusStripCapture}
          policy={activePolicy}
          pendingJobs={pendingJobs}
          onOpenCommandPalette={() => setPaletteOpen(true)}
          mode={theme}
        />

        {paletteOpen && (
          <div
            data-slot="command-palette-backdrop"
            style={{ backgroundColor: palette.scrim }}
            onClick={() => setPaletteOpen(false)}
            className="fixed inset-0 z-50 flex items-start justify-center pt-20 px-4"
          >
            <div
              onClick={(event) => event.stopPropagation()}
              className="w-full max-w-xl"
            >
              <CommandPalette
                open={paletteOpen}
                onOpenChange={setPaletteOpen}
                commands={paletteCommands}
                searchHits={searchHits}
                query={paletteQuery}
                onQueryChange={setPaletteQuery}
                onSelectCommand={handleSelectCommand}
                onSelectSearchHit={handleSelectSearchHit}
                {...(searchStatus !== undefined
                  ? { statusText: searchStatus }
                  : {})}
                mode={theme}
              />
            </div>
          </div>
        )}

        <ProviderSettingsDrawer
          open={providersDrawerOpen}
          onOpenChange={setProvidersDrawerOpen}
          activePolicy={activePolicy}
          providers={providers}
          routing={routing}
          credentialStatuses={credentialStatuses}
          onSaveRouting={async (next) => {
            const res = await api.providers.setRouting(next);
            if (!res.ok) {
              return "message" in res.error
                ? res.error.message
                : res.error.kind;
            }
            setRouting(res.value);
            return undefined;
          }}
          onSetCredential={async (providerId: CloudProviderId, secret) => {
            const res = await api.credentials.set({ providerId, secret });
            if (!res.ok) {
              return "message" in res.error
                ? res.error.message
                : res.error.kind;
            }
            const [credsRes, provsRes] = await Promise.all([
              api.credentials.listStatuses(),
              api.providers.list(),
            ]);
            if (credsRes.ok) setCredentialStatuses(credsRes.value);
            if (provsRes.ok) setProviders(provsRes.value);
            return undefined;
          }}
          onClearCredential={async (providerId: CloudProviderId) => {
            const res = await api.credentials.clear({ providerId });
            if (!res.ok) {
              return "message" in res.error
                ? res.error.message
                : res.error.kind;
            }
            const [credsRes, provsRes] = await Promise.all([
              api.credentials.listStatuses(),
              api.providers.list(),
            ]);
            if (credsRes.ok) setCredentialStatuses(credsRes.value);
            if (provsRes.ok) setProviders(provsRes.value);
            return undefined;
          }}
          mode={theme}
        />

        <PlaudDrawer
          open={plaudDrawerOpen}
          onOpenChange={setPlaudDrawerOpen}
          api={api}
          onVaultUpdated={refreshAll}
          mode={theme}
        />
      </div>
    </AgentBridgeProvider>
  );
}

export default DesktopApp;
