import { useEffect, useState } from "react";
import {
  momentTimestamp,
  type BookmarkCategory,
  type RecordingMoment,
} from "@cominutes/core";
import type { DesktopPreloadApi } from "../../ipc-contract";
import type { LiveResult } from "../../moment-contract";
import type { DualTrackVu } from "../../capture/types";
import { momentImageUrl } from "../../shared-constants";

const icons = {
  Snap: "M3 6h4l2-3h6l2 3h4v14H3z M16 13a4 4 0 1 1-8 0 4 4 0 1 1 8 0",
  Draw: "M4 16 16 4l4 4L8 20l-5 1z M13 7l4 4",
  Note: "M4 3h16v12l-5 6H4z M8 8h8 M8 12h6 M14 20v-5h6",
  Bookmark: "M6 3h12v18l-6-5-6 5z",
  Action: "M20 12a8 8 0 1 1-8-8 M9 11l4 4 8-11",
  Shield: "M12 2 3 6v5q0 7 9 11 9-4 9-11V6z M8 11l3 3 5-6",
};
function Icon({ name }: { name: keyof typeof icons }) {
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
    >
      <path d={icons[name]} />
    </svg>
  );
}
type Panel = "Note" | "Action" | "Bookmark";
const categories: readonly BookmarkCategory[] = [
  "decision",
  "action",
  "question",
  "important",
];
export function RecordingHudView({ api }: { api: DesktopPreloadApi }) {
  const [started, setStarted] = useState(Date.now);
  const [now, setNow] = useState(Date.now);
  const [vu, setVu] = useState<DualTrackVu>();
  const [pill, setPill] = useState(false);
  const [panel, setPanel] = useState<Panel>();
  const [protectedHud, setProtected] = useState(true);
  const [resizeFailed, setResizeFailed] = useState(false);
  const [notice, setNotice] = useState<
    | { kind: "error"; message: string }
    | { kind: "saved"; moment: RecordingMoment }
  >();
  function showError(message: string) {
    setNotice({ kind: "error", message });
  }
  const [busy, setBusy] = useState(false);
  const [text, setText] = useState("");
  const [owner, setOwner] = useState("");
  useEffect(() => {
    let mounted = true;
    void api.capture
      .getState()
      .then((state) => {
        if (mounted && state.status === "Recording") {
          setStarted(state.startedAtMs);
          setVu(state.latestVu);
        }
      })
      .catch(() => {
        if (mounted) showError("Could not load recording state");
      });
    const timer = setInterval(() => setNow(Date.now()), 250);
    const off = api.capture.onTelemetry((e) => {
      if (e.type === "vu") setVu(e);
    });
    const unsubscribe = api.moments.onMomentAdded((e) => {
      setNotice({ kind: "saved", moment: e.moment });
    });
    return () => {
      mounted = false;
      clearInterval(timer);
      off();
      unsubscribe();
    };
  }, [api]);
  useEffect(() => {
    if (notice?.kind !== "saved") return;
    const id = setTimeout(() => setNotice(undefined), 3000);
    return () => clearTimeout(id);
  }, [notice]);
  const size = pill
    ? "pill"
    : panel && notice
      ? "panelWithStatus"
      : panel || notice
        ? "expanded"
        : "toolbar";
  useEffect(() => {
    let mounted = true;
    void api.hud
      .resizeHud(size)
      .then((result) => {
        if (mounted) setResizeFailed(!result.ok);
      })
      .catch(() => {
        if (mounted) setResizeFailed(true);
      });
    return () => {
      mounted = false;
    };
  }, [api, size]);
  async function run(
    promise: Promise<LiveResult<unknown>> | ReturnType<typeof api.capture.stop>,
    done?: () => void,
  ) {
    setBusy(true);
    try {
      const result = await promise;
      if (!result.ok)
        showError(
          "message" in result.error
            ? result.error.message
            : "Failed to seal recording",
        );
      else done?.();
    } catch {
      showError("Recording action failed");
    } finally {
      setBusy(false);
    }
  }
  function dismiss() {
    setText("");
    setOwner("");
    setPanel(undefined);
  }
  const tools: readonly Panel[] = ["Note", "Bookmark", "Action"];
  return (
    <div className="cm-float cm-hud" data-component="recording-hud">
      <div className="flex h-8 items-center gap-3">
        <div className="cm-drag flex flex-1 items-center gap-2">
          <span className="h-2 w-2 animate-pulse rounded-full bg-red-500" />
          <strong className="font-mono text-sm tabular-nums">
            {momentTimestamp(Math.max(0, now - started))}
          </strong>
          <div className="grid gap-1">
            {[vu?.localMic, vu?.systemAudio].map((level, i) => (
              <div
                key={i}
                role="meter"
                aria-label={i === 0 ? "Microphone" : "System audio"}
                aria-valuenow={Math.round((level?.rms ?? 0) * 100)}
                className="h-1 w-11 overflow-hidden rounded bg-zinc-700"
              >
                <div
                  className={
                    i === 0 ? "h-full bg-emerald-400" : "h-full bg-cyan-400"
                  }
                  style={{ width: (level?.rms ?? 0) * 100 + "%" }}
                />
              </div>
            ))}
          </div>
          {!pill && (
            <span className="ml-1 inline-flex items-center gap-1 text-emerald-400">
              <Icon name="Shield" />
              LocalOnly
            </span>
          )}
        </div>
        {!pill && (
          <>
            <button
              aria-pressed={protectedHud}
              title="Request screen share protection. Some macOS capture apps can still show this HUD."
              disabled={busy}
              onClick={() =>
                void run(api.hud.setHudContentProtection(!protectedHud), () =>
                  setProtected(!protectedHud),
                )
              }
            >
              Hide from Share
            </button>
            <button
              aria-label="Open Workspace"
              onClick={async () => {
                try {
                  const result = await api.window.openWorkspace();
                  if (!result.ok || !result.value.opened)
                    showError("Could not open workspace");
                  else setNotice(undefined);
                } catch {
                  showError("Could not open workspace");
                }
              }}
            >
              Workspace ↗
            </button>
          </>
        )}
        <button
          title="Toggle HUD · ⌘⌥⇧H"
          aria-label={pill ? "Expand" : "Collapse"}
          onClick={() => setPill(!pill)}
        >
          {pill ? "⌄" : "⌃"}
        </button>
      </div>
      {resizeFailed && (
        <span role="alert">Could not resize recording controls</span>
      )}
      {!pill && (
        <>
          <div className="mt-2 flex items-center justify-between">
            <button
              aria-label="Snap"
              title="Capture screen · ⌘⌥⇧S"
              disabled={busy}
              onClick={() => void run(api.moments.captureScreenshot({}))}
            >
              <Icon name="Snap" />
              Snap
            </button>
            <button
              disabled={busy}
              title="Draw on screen · ⌘⌥⇧D"
              onClick={() => void run(api.hud.openDrawOverlay())}
            >
              <Icon name="Draw" />
              Draw
            </button>
            {tools.map((tool) => (
              <button
                key={tool}
                title={
                  tool === "Bookmark" ? "Quick bookmark · ⌘⌥⇧B" : undefined
                }
                aria-pressed={panel === tool}
                onClick={() => {
                  dismiss();
                  if (panel !== tool) setPanel(tool);
                }}
              >
                <Icon name={tool} />
                {tool === "Action" ? "Action Item" : tool}
              </button>
            ))}
            <button
              className="cm-stop"
              disabled={busy}
              onClick={() => void run(api.capture.stop())}
            >
              Stop &amp; Seal
            </button>
          </div>
          {panel === "Bookmark" ? (
            <div className="mt-3 flex justify-evenly">
              {categories.map((category) => (
                <button
                  className="capitalize"
                  disabled={busy}
                  key={category}
                  onClick={() =>
                    void run(
                      api.moments.addBookmark({
                        category,
                        label: "Marked moment",
                      }),
                      dismiss,
                    )
                  }
                >
                  {category}
                </button>
              ))}
            </div>
          ) : panel ? (
            <form
              className="mt-3 flex gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                if (text.trim())
                  void run(
                    panel === "Note"
                      ? api.moments.addQuickNote({ text })
                      : api.moments.addActionMarker({
                          actionText: text.trim(),
                          ...(owner.trim()
                            ? { assigneeHint: owner.trim() }
                            : {}),
                        }),
                    dismiss,
                  );
              }}
            >
              <input
                key={panel}
                autoFocus
                aria-label={panel}
                placeholder={
                  panel === "Note"
                    ? "Add to owner scratchpad…"
                    : "Follow-up action…"
                }
                className="min-w-0 flex-1"
                value={text}
                onChange={(e) => setText(e.currentTarget.value)}
                onKeyDown={(e) => {
                  if (e.key === "Escape") dismiss();
                }}
              />
              {panel === "Action" && (
                <input
                  className="w-28"
                  aria-label="Assignee"
                  placeholder="Assignee"
                  value={owner}
                  onChange={(e) => setOwner(e.currentTarget.value)}
                />
              )}
              <button className="cm-primary" disabled={!text.trim() || busy}>
                Pin
              </button>
            </form>
          ) : null}
          {notice?.kind === "error" ? (
            <div className="mt-2 flex items-center gap-2 px-2">
              <span
                role="alert"
                className="max-h-10 flex-1 overflow-auto break-words text-red-200"
              >
                {notice.message}
              </span>
              <button
                aria-label="Dismiss error"
                onClick={() => setNotice(undefined)}
              >
                Dismiss
              </button>
            </div>
          ) : (
            notice && (
              <div
                role="status"
                className="mt-2 flex items-center gap-2 px-2 text-zinc-300"
              >
                {"imageBlobId" in notice.moment && (
                  <img
                    className="h-9 w-14 rounded object-cover"
                    alt="Saved screenshot"
                    src={momentImageUrl(notice.moment.imageBlobId)}
                  />
                )}
                Pinned to transcript · {momentTimestamp(notice.moment.offsetMs)}
              </div>
            )
          )}
        </>
      )}
    </div>
  );
}
