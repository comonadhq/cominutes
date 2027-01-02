import { useEffect, useMemo, useRef, useState } from "react";
import {
  describeMoment,
  interleaveTranscriptAndMoments,
  momentTimestamp,
  type RecordingMoment,
} from "@cominutes/core";
import { useVirtualList, type TranscriptLine } from "@cominutes/ui";
import type { DesktopPreloadApi } from "../../ipc-contract";
import { momentImageUrl } from "../../shared-constants";

type Shot = Extract<RecordingMoment, { imageBlobId: string }>;

function Lightbox({
  shot,
  close,
  api,
}: {
  shot: Shot;
  close: () => void;
  api: DesktopPreloadApi;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [notice, setNotice] = useState("");
  const [zoom, setZoom] = useState(false);
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  return (
    <dialog
      ref={dialog}
      onClose={close}
      aria-label="Moment lightbox"
      className="cm-lightbox m-auto max-h-[94vh] max-w-[94vw] overflow-hidden rounded-xl border border-white/15 bg-zinc-950 text-white shadow-xl backdrop:bg-black/80"
    >
      <div className="flex items-center gap-3 p-3 text-xs">
        <strong className="font-mono text-emerald-400">
          {momentTimestamp(shot.offsetMs)}
        </strong>
        {shot.kind === "annotated_screenshot" && (
          <span className="rounded-full bg-violet-500/25 px-2 py-1">
            {shot.strokes.length} strokes
          </span>
        )}
        <span className="mr-auto max-w-lg truncate">
          {shot.caption ?? shot.sourceLabel ?? "Screenshot"}
        </span>
        <span role="status">{notice}</span>
        <button onClick={() => setZoom(!zoom)}>{zoom ? "Fit" : "100%"}</button>
        <button
          onClick={async () => {
            try {
              const res = await api.moments.copyMomentImage(shot.imageBlobId);
              setNotice(res.ok ? "Copied" : "Copy failed");
            } catch {
              setNotice("Copy failed");
            }
          }}
        >
          Copy image
        </button>
        <button onClick={close}>Close</button>
      </div>
      <div className="max-h-[80vh] max-w-[92vw] overflow-auto">
        <img
          src={momentImageUrl(shot.imageBlobId)}
          alt={shot.caption ?? "Captured screen"}
          className={
            zoom ? "max-w-none" : "max-h-[80vh] max-w-[92vw] object-contain"
          }
        />
      </div>
    </dialog>
  );
}

export function MomentTimeline({
  lines,
  moments,
  api,
  currentTimeMs,
  onSeek,
  onSpeaker,
}: {
  lines: readonly TranscriptLine[];
  moments: readonly RecordingMoment[];
  api: DesktopPreloadApi;
  currentTimeMs: number;
  onSeek: (ms: number) => void;
  onSpeaker: (label: string) => void;
}) {
  const [shot, setShot] = useState<Shot>();
  const timeline = useMemo(
    () => interleaveTranscriptAndMoments(lines, moments),
    [lines, moments],
  );
  const { items, measure, totalSize, scrollerRef } = useVirtualList({
    count: timeline.length,
    estimateSize: (index) => (timeline[index]?.kind === "moment" ? 100 : 76),
    getKey: (index) => {
      const item = timeline[index];
      if (!item) return String(index);
      return item.kind === "moment"
        ? "moment:" + item.moment.momentId
        : "segment:" + item.segment.segmentId;
    },
  });
  return (
    <>
      <div
        data-component="transcript-stream"
        aria-label="Transcript with recording moments"
        ref={scrollerRef}
        className="h-[460px] overflow-y-auto rounded-xl border border-border bg-surface"
      >
        <div className="relative" style={{ height: totalSize }}>
          {items.map((row) => {
            const item = timeline[row.index];
            if (!item) return null;
            const time = momentTimestamp(item.offsetMs);
            const pin = item.kind === "moment" ? item.moment : undefined;
            const line = item.kind === "segment" ? item.segment : undefined;
            const active = line
              ? currentTimeMs >= line.startMs && currentTimeMs <= line.endMs
              : currentTimeMs === item.offsetMs;
            return (
              <div
                key={row.key}
                ref={(el) => measure(row.index, el)}
                className="absolute inset-x-0 border-b border-border p-2 text-sm"
                style={{ top: row.start }}
              >
                {pin && (
                  <button
                    data-moment-id={pin.momentId}
                    data-moment-kind={pin.kind}
                    aria-current={active ? "time" : undefined}
                    className="flex w-full cursor-pointer items-start gap-3 rounded-lg border border-indigo-400/20 bg-indigo-400/5 p-2 text-left hover:bg-indigo-400/10 aria-current:ring-1 aria-current:ring-indigo-400"
                    onClick={() => {
                      onSeek(pin.offsetMs);
                      if ("imageBlobId" in pin) setShot(pin);
                    }}
                  >
                    <span className="font-mono text-xs text-indigo-400">
                      {time}
                    </span>
                    <span className="grid min-w-0 flex-1 gap-1 break-words">
                      {pin.kind === "quick_note" && (
                        <strong className="text-xs text-emerald-500">
                          Quick note
                        </strong>
                      )}
                      {"imageBlobId" in pin && (
                        <img
                          className="max-h-40 rounded object-contain object-left"
                          width={pin.imageWidth}
                          height={pin.imageHeight}
                          alt={pin.caption ?? "Screen capture"}
                          src={momentImageUrl(pin.imageBlobId)}
                        />
                      )}
                      {describeMoment(pin)}
                    </span>
                  </button>
                )}
                {line && (
                  <div
                    data-segment-id={line.segmentId}
                    data-active={active}
                    className="flex items-start gap-3 rounded-lg p-2 data-[active=true]:bg-indigo-400/10"
                  >
                    <button
                      className="cursor-pointer font-mono text-xs text-text-muted"
                      onClick={() => onSeek(line.startMs)}
                    >
                      {time}
                    </button>
                    <div>
                      <button
                        className="mb-1 cursor-pointer rounded-full bg-elevated px-2 py-1 text-xs"
                        onClick={() => onSpeaker(line.speakerLabel)}
                      >
                        {line.speakerLabel}
                      </button>
                      <p className="leading-relaxed">
                        {line.words?.length ? (
                          line.words.map((word, i) => (
                            <button
                              key={i}
                              data-word-start-ms={word.startMs}
                              className="mr-1 cursor-pointer hover:underline aria-current:bg-indigo-500/30"
                              aria-current={
                                word.startMs <= currentTimeMs &&
                                currentTimeMs < word.endMs
                                  ? "time"
                                  : undefined
                              }
                              onClick={() => onSeek(word.startMs)}
                            >
                              {word.text}
                            </button>
                          ))
                        ) : (
                          <button onClick={() => onSeek(line.startMs)}>
                            {line.text}
                          </button>
                        )}
                      </p>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>
      {shot && (
        <Lightbox shot={shot} api={api} close={() => setShot(undefined)} />
      )}
    </>
  );
}
