import { DesignTokens, formatAudioOffsetMs } from "@cominutes/ui";
import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
} from "react";
import { Icon } from "./Icon";
import { LiveWave } from "./Scenes";
import { StatusRow } from "./Status";

const tools = ["Pen", "Arrow", "Highlight", "Rectangle"] as const;
type Tool = (typeof tools)[number];
type Point = { x: number; y: number };
type Stroke = { tool: Tool; points: readonly Point[] };
type Draft = {
  stroke: Stroke;
  startClientX: number;
  startClientY: number;
  startRectLeft: number;
  startRectTop: number;
  maxClientDistance: number;
};
const minPixels = 2;
const ink = DesignTokens.palettes.dark.accentText;
const colors = {
  Pen: ink.citation,
  Arrow: ink.recording,
  Highlight: ink.cloudMirror,
  Rectangle: ink.localOnly,
};

function isVisibleStroke({ tool, points }: Stroke) {
  const start = points[0];
  const end = points.at(-1);
  if (!start || !end) return false;
  const moved = (p: Point) =>
    Math.hypot(p.x - start.x, p.y - start.y) >= minPixels;
  switch (tool) {
    case "Pen":
    case "Highlight":
      return points.some(moved);
    case "Rectangle":
      return (
        Math.abs(end.x - start.x) >= minPixels &&
        Math.abs(end.y - start.y) >= minPixels
      );
    case "Arrow":
      return moved(end);
    default: {
      const exhaustive: never = tool;
      return exhaustive;
    }
  }
}

function paint(ctx: CanvasRenderingContext2D, { tool, points }: Stroke) {
  const a = points[0],
    b = points.at(-1);
  if (!a || !b) return;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.strokeStyle = colors[tool];
  ctx.lineWidth = tool === "Highlight" ? 30 : 6;
  ctx.globalAlpha = tool === "Highlight" ? 0.45 : 1;
  ctx.beginPath();
  ctx.moveTo(a.x, a.y);
  switch (tool) {
    case "Rectangle":
      ctx.rect(a.x, a.y, b.x - a.x, b.y - a.y);
      break;
    case "Arrow": {
      ctx.lineTo(b.x, b.y);
      const angle = Math.atan2(b.y - a.y, b.x - a.x);
      for (const delta of [-0.55, 0.55]) {
        ctx.moveTo(b.x, b.y);
        ctx.lineTo(
          b.x - 26 * Math.cos(angle + delta),
          b.y - 26 * Math.sin(angle + delta),
        );
      }
      break;
    }
    case "Pen":
    case "Highlight":
      for (const p of points) ctx.lineTo(p.x, p.y);
      break;
    default: {
      const exhaustive: never = tool;
      return exhaustive;
    }
  }
  ctx.stroke();
}

function point(e: PointerEvent<HTMLCanvasElement>, box: DOMRect) {
  return {
    x: ((e.clientX - box.left) * 960) / box.width,
    y: ((e.clientY - box.top) * 540) / box.height,
  };
}
const center = { x: 50, y: 50 };
function annotation(tool: Tool, target: Point): Stroke {
  const x = (target.x * 960) / 100;
  const y = (target.y * 540) / 100;
  const rise = tool === "Rectangle" || tool === "Arrow" ? 36 : 0;
  return {
    tool,
    points: [
      { x: x - 72, y: y + rise },
      { x: x + 72, y: y - rise },
    ],
  };
}

function Slide({
  strokes,
  draw,
}: {
  strokes: readonly Stroke[];
  draw?: { tool: Tool; save: (s: Stroke) => void } | undefined;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [target, aim] = useState(center);
  const drawing = draw !== undefined;
  useEffect(() => {
    if (drawing) canvas.current?.focus();
  }, [drawing]);
  function drawWithKeys(e: KeyboardEvent<HTMLCanvasElement>) {
    if (draw === undefined) return;
    switch (e.key) {
      case "ArrowLeft":
        aim({ ...target, x: Math.max(10, target.x - 5) });
        break;
      case "ArrowRight":
        aim({ ...target, x: Math.min(90, target.x + 5) });
        break;
      case "ArrowUp":
        aim({ ...target, y: Math.max(10, target.y - 5) });
        break;
      case "ArrowDown":
        aim({ ...target, y: Math.min(90, target.y + 5) });
        break;
      case "Enter":
      case " ":
        if (e.repeat === false) draw.save(annotation(draw.tool, target));
        break;
      default:
        return;
    }
    e.preventDefault();
  }
  const active = useRef<Draft | null>(null);
  const [draft, preview] = useState<Stroke | null>(null);
  function cancelDraft() {
    active.current = null;
    preview(null);
  }
  useEffect(() => {
    if (!drawing) return;
    function onScroll({ target }: Event) {
      if (
        target === window ||
        (target instanceof window.Node && target.contains(canvas.current))
      ) {
        cancelDraft();
      }
    }
    window.addEventListener("scroll", onScroll, true);
    return () => {
      window.removeEventListener("scroll", onScroll, true);
      cancelDraft();
    };
  }, [drawing]);
  function startStroke(e: PointerEvent<HTMLCanvasElement>) {
    if (!draw || !e.isPrimary) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    const box = e.currentTarget.getBoundingClientRect();
    active.current = {
      stroke: { tool: draw.tool, points: [point(e, box)] },
      startClientX: e.clientX,
      startClientY: e.clientY,
      startRectLeft: box.left,
      startRectTop: box.top,
      maxClientDistance: 0,
    };
  }
  function trackStroke(e: PointerEvent<HTMLCanvasElement>) {
    const start = active.current;
    if (!start || !e.isPrimary) return;
    const box = e.currentTarget.getBoundingClientRect();
    if (box.left !== start.startRectLeft || box.top !== start.startRectTop) {
      cancelDraft();
      return;
    }
    const maxClientDistance = Math.max(
      start.maxClientDistance,
      Math.hypot(
        e.clientX - start.startClientX,
        e.clientY - start.startClientY,
      ),
    );
    const stroke = {
      tool: start.stroke.tool,
      points: [...start.stroke.points, point(e, box)],
    };
    if (e.type === "pointerup") {
      cancelDraft();
      if (maxClientDistance >= minPixels) draw?.save(stroke);
      return;
    }
    active.current = { ...start, stroke, maxClientDistance };
    if (maxClientDistance >= minPixels) preview(stroke);
  }
  useEffect(() => {
    const ctx = canvas.current?.getContext("2d");
    if (!ctx) return;
    ctx.clearRect(0, 0, 960, 540);
    for (const s of strokes) paint(ctx, s);
    if (draft && isVisibleStroke(draft)) paint(ctx, draft);
  }, [strokes, draft]);
  return (
    <div className="slide">
      <svg
        viewBox="0 0 960 540"
        role="img"
        aria-label="Slide showing weekly active teams rising to 2,480"
      >
        <g fill="#a1a1aa" fontSize="21">
          <text x="60" y="72">
            Dashboard beta
          </text>
          <text x="846" y="72">
            03 / 08
          </text>
        </g>
        <text
          x="56"
          y="156"
          fill="white"
          fontSize="66"
          fontWeight="500"
          letterSpacing="-3"
        >
          2,480 active teams
        </text>
        {[225, 305, 385].map((y) => (
          <path
            key={y}
            d={`M60 ${y}h840`}
            stroke="#343442"
            strokeDasharray="6 6"
          />
        ))}
        {[25, 39, 32, 65, 52, 79, 94, 70, 104, 122, 151, 168].map((h, i) => (
          <rect
            key={i}
            x={60 + i * 71}
            y={385 - h}
            width="54"
            height={h}
            rx="5"
            fill={i === 11 ? "#b6bdfa" : "#6366f1"}
            opacity={0.4 + i * 0.055}
          />
        ))}
        <g fill="#a1a1aa" fontSize="18">
          <text x="60" y="416">
            Week 1
          </text>
          <text x="828" y="416">
            Week 12
          </text>
        </g>
      </svg>
      {(draw || strokes.length > 0) && (
        <canvas
          width="960"
          height="540"
          ref={canvas}
          tabIndex={draw ? 0 : undefined}
          role={draw ? "application" : "img"}
          aria-label={
            draw
              ? "Draw over the slide with " + draw.tool
              : "Annotations: " + strokes.map((s) => s.tool).join(", ")
          }
          aria-describedby={draw ? "drawing-keys" : undefined}
          onKeyDown={drawWithKeys}
          onPointerDown={startStroke}
          onPointerMove={trackStroke}
          onPointerCancel={cancelDraft}
          onPointerUp={trackStroke}
        />
      )}
      {draw && (
        <>
          <span
            className="reticle"
            aria-hidden="true"
            style={{ left: target.x + "%", top: target.y + "%" }}
          />
          <span className="sr-only" role="status">
            {target.x}% across, {target.y}% down. Annotations: {strokes.length}
          </span>
        </>
      )}
    </div>
  );
}
type Entry = { at: number; label: string; slide?: readonly Stroke[] };
type Panel = "draw" | "note" | "bookmark" | "idle";
export function Recorder() {
  const [panel, open] = useState<Panel>("idle");
  const [tool, select] = useState<Tool>("Arrow");
  const [strokes, edit] = useState<readonly Stroke[]>([]);
  const [hidden, hide] = useState(false);
  const [now, tick] = useState(0);
  const [isRecording, setRecording] = useState(true);
  const elapsed = useRef(0);
  const since = useRef<number | null>(null);
  const [events, log] = useState<Entry[]>([
    { at: 0, label: "You · Let’s look at weekly adoption." },
  ]);
  const recorded = () =>
    elapsed.current + (since.current === null ? 0 : Date.now() - since.current);
  useEffect(() => {
    if (!isRecording) return;
    since.current = Date.now();
    const id = window.setInterval(() => tick(recorded()), 1000);
    return () => {
      window.clearInterval(id);
      elapsed.current = recorded();
      since.current = null;
    };
  }, [isRecording]);
  function pin(label: string, slide?: readonly Stroke[]) {
    const at = recorded();
    const event = slide ? { label, at, slide } : { label, at };
    log((items) => [event, ...items]);
    open("idle");
  }
  const drawing = panel === "draw";
  const hasVisibleAnnotations = strokes.some(isVisibleStroke);
  function addStroke(stroke: Stroke) {
    if (isVisibleStroke(stroke)) edit((items) => [...items, stroke]);
  }
  return (
    <div className="recorder card">
      <div className="stage">
        <div className="status-list">
          <StatusRow release="first">Two-track recording</StatusRow>
          <StatusRow release="planned">
            Screenshots, drawing and bookmarks
          </StatusRow>
        </div>
        <div className="relative">
          <Slide
            strokes={strokes}
            draw={drawing ? { tool, save: addStroke } : undefined}
          />
          <div className={drawing ? "hud parked" : "hud"}>
            <time className={isRecording ? undefined : "held"}>
              <i />
              {formatAudioOffsetMs(now)}
            </time>
            <button
              aria-label="Capture Screenshot"
              title="Capture Screenshot"
              onClick={() => pin("Screenshot", strokes)}
            >
              <Icon name="camera" />
            </button>
            <button
              aria-label="Draw on Screen"
              title="Draw on Screen"
              aria-pressed={drawing}
              onClick={() => open(drawing ? "idle" : "draw")}
            >
              <Icon name="pen" />
            </button>
            <button
              aria-label="Add Note"
              title="Add Note"
              aria-pressed={panel === "note"}
              onClick={() => open(panel === "note" ? "idle" : "note")}
            >
              <Icon name="note" />
            </button>
            <button
              aria-label="Bookmark"
              title="Bookmark"
              aria-pressed={panel === "bookmark"}
              onClick={() => open(panel === "bookmark" ? "idle" : "bookmark")}
            >
              <Icon name="bookmark" />
            </button>
            <button
              aria-label="Hide from Screen Share"
              title="Hide from Screen Share"
              aria-pressed={hidden}
              onClick={() => {
                hide(!hidden);
                pin(
                  hidden
                    ? "HUD visible in screen share"
                    : "HUD hidden from screen share",
                );
              }}
            >
              <Icon name="hide" />
            </button>
          </div>
        </div>
        <div className={isRecording ? "capture" : "capture held"}>
          <div className="tracks">
            <span>
              <Icon name="mic" size={15} />
              Local Mic
            </span>
            <span>
              <Icon name="screen" size={15} />
              System Audio
            </span>
          </div>
          <LiveWave isRecording={isRecording} />
          <button
            aria-label={isRecording ? "Hold recording" : "Resume recording"}
            title={isRecording ? "Hold recording" : "Resume recording"}
            onClick={() => {
              tick(recorded());
              setRecording(!isRecording);
            }}
          >
            <Icon name={isRecording ? "pause" : "play"} size={14} />
          </button>
        </div>
        {drawing ? (
          <div className="controls">
            {tools.map((t) => (
              <button
                key={t}
                style={{ borderBottomColor: colors[t] }}
                aria-pressed={tool === t}
                onClick={() => select(t)}
              >
                {t}
              </button>
            ))}
            <button onClick={() => addStroke(annotation(tool, center))}>
              Add sample annotation
            </button>
            <button
              disabled={!hasVisibleAnnotations}
              onClick={() => edit(strokes.slice(0, -1))}
            >
              Undo
            </button>
            <button disabled={!hasVisibleAnnotations} onClick={() => edit([])}>
              Clear
            </button>
            <button
              className="primary"
              disabled={!hasVisibleAnnotations}
              aria-describedby={
                !hasVisibleAnnotations ? "save-hint" : undefined
              }
              onClick={() => {
                pin("Annotated slide", strokes);
                edit([]);
              }}
            >
              Save to Transcript
            </button>
            <p id="drawing-keys" className="hint w-full">
              On the slide, move with the arrow keys. Press Enter or Space to
              draw with the selected tool.
            </p>
            {!hasVisibleAnnotations && (
              <p className="hint w-full" id="save-hint">
                Draw at least one stroke to save an annotated slide.
              </p>
            )}
          </div>
        ) : panel === "bookmark" ? (
          <div className="controls">
            {["Decision", "Action", "Question"].map((tag) => (
              <button key={tag} onClick={() => pin(tag)}>
                {tag}
              </button>
            ))}
          </div>
        ) : panel === "note" ? (
          <form
            className="controls"
            onSubmit={(e) => {
              e.preventDefault();
              const note = new FormData(e.currentTarget).get("note");
              if (typeof note === "string" && note.trim()) pin(note.trim());
            }}
          >
            <input
              name="note"
              required
              maxLength={180}
              aria-label="Meeting note"
              placeholder="Write a note…"
            />
            <button>Pin note</button>
          </form>
        ) : (
          <p className="hint">
            Try the camera, draw on the slide, add a note or bookmark a moment.
          </p>
        )}
      </div>
      <div className="timeline">
        <h3>
          <Icon name="wave" />
          Live transcript
        </h3>
        <ol aria-live="polite">
          {events.map((item, i) => (
            <li key={events.length - i}>
              <time>{formatAudioOffsetMs(item.at)}</time>
              {item.label}
              {item.slide && <Slide strokes={item.slide} />}
            </li>
          ))}
        </ol>
      </div>
    </div>
  );
}
