import { useEffect, useRef, useState, type PointerEvent } from "react";
import {
  momentTimestamp,
  type AnnotationStroke,
  type AnnotationTool,
} from "@cominutes/core";
import type { DesktopPreloadApi } from "../../ipc-contract";
import type { DrawFrame } from "../../moment-contract";

const colors = [
  "#EF4444",
  "#F59E0B",
  "#10B981",
  "#06B6D4",
  "#8B5CF6",
  "#FAFAFA",
];
const tools: readonly [AnnotationTool, string][] = [
  ["pen", "Pen"],
  ["highlighter", "Highlighter"],
  ["arrow", "Arrow"],
  ["rect", "Rectangle"],
  ["ellipse", "Ellipse"],
  ["text", "Text Callout"],
];
function point(event: PointerEvent<HTMLCanvasElement>) {
  const bounds = event.currentTarget.getBoundingClientRect();
  const unit = (n: number) => Math.max(0, Math.min(1, n));
  return {
    x: unit((event.clientX - bounds.left) / bounds.width),
    y: unit((event.clientY - bounds.top) / bounds.height),
  };
}
function paintStroke(ctx: CanvasRenderingContext2D, stroke: AnnotationStroke) {
  const first = stroke.points[0],
    last = stroke.points.at(-1);
  if (!first || !last) return;
  const { width, height } = ctx.canvas;
  const x = first.x * width,
    y = first.y * height;
  const endX = last.x * width,
    endY = last.y * height;
  const dx = endX - x,
    dy = endY - y;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.lineWidth = stroke.strokeWidth;
  ctx.globalAlpha = stroke.opacity;
  ctx.strokeStyle = ctx.fillStyle = stroke.colorHex;
  ctx.beginPath();
  switch (stroke.tool) {
    case "pen":
    case "highlighter":
      ctx.moveTo(x, y);
      for (const p of stroke.points) ctx.lineTo(p.x * width, p.y * height);
      break;
    case "arrow": {
      const angle = Math.atan2(dy, dx);
      const head = Math.max(14, stroke.strokeWidth * 3);
      ctx.moveTo(x, y);
      ctx.lineTo(endX, endY);
      for (const side of [-0.52, 0.52]) {
        ctx.moveTo(endX, endY);
        ctx.lineTo(
          endX - head * Math.cos(angle + side),
          endY - head * Math.sin(angle + side),
        );
      }
      break;
    }
    case "rect":
      ctx.rect(x, y, dx, dy);
      break;
    case "ellipse":
      ctx.ellipse(
        x + dx / 2,
        y + dy / 2,
        Math.abs(dx / 2),
        Math.abs(dy / 2),
        0,
        0,
        Math.PI * 2,
      );
      break;
    case "text":
      ctx.font = `600 ${Math.max(18, stroke.strokeWidth * 5)}px system-ui`;
      ctx.textBaseline = "top";
      ctx.fillText(stroke.text ?? "", x, y);
      return;
    default: {
      const exhaustive: never = stroke.tool;
      return exhaustive;
    }
  }
  ctx.stroke();
}

export function ScreenDrawOverlay({ api }: { api: DesktopPreloadApi }) {
  const [frame, setFrame] = useState<DrawFrame>();
  const [error, setError] = useState("");
  const [ready, setReady] = useState(false);
  const [saving, setSaving] = useState(false);
  const [tool, setTool] = useState<AnnotationTool>("pen");
  const [color, setColor] = useState("#EF4444");
  const [size, setSize] = useState(4);
  const [label, setLabel] = useState("");
  const [caption, setCaption] = useState("");
  const [strokes, setStrokes] = useState<readonly AnnotationStroke[]>([]);
  const [redo, setRedo] = useState<readonly AnnotationStroke[]>([]);
  const [draft, setDraft] = useState<AnnotationStroke>();
  const canvas = useRef<HTMLCanvasElement>(null);
  const background = useRef<HTMLImageElement>(null);
  useEffect(() => {
    let mounted = true;
    void api.moments
      .captureScreenForDraw()
      .then((result) => {
        if (!mounted) return;
        if (result.ok) setFrame(result.value);
        else setError(result.error.message);
      })
      .catch(() => {
        if (mounted) setError("Could not capture screen");
      });
    return () => {
      mounted = false;
    };
  }, [api]);
  useEffect(() => {
    const ctx = canvas.current?.getContext("2d");
    if (!ctx) return;
    ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
    for (const stroke of strokes) paintStroke(ctx, stroke);
    if (draft) paintStroke(ctx, draft);
  }, [draft, strokes]);
  const canSave = ready && !saving && !draft && strokes.length > 0;
  async function closeDrawing() {
    try {
      const result = await api.hud.closeDrawOverlay();
      if (!result.ok) setError(result.error.message);
    } catch {
      setError("Could not close drawing");
    }
  }
  async function save() {
    const image = background.current;
    if (!canSave || !frame || !image) return;
    setSaving(true);
    try {
      const output = document.createElement("canvas");
      output.width = frame.width;
      output.height = frame.height;
      const ctx = output.getContext("2d");
      if (!ctx) throw new Error("Canvas unavailable");
      ctx.drawImage(image, 0, 0);
      for (const stroke of strokes) paintStroke(ctx, stroke);
      const pngBase64 = output
        .toDataURL("image/png")
        .slice("data:image/png;base64,".length);
      const result = await api.moments.saveAnnotatedScreenshot({
        pngBase64,
        width: frame.width,
        height: frame.height,
        frameId: frame.frameId,
        offsetMs: frame.offsetMs,
        strokes,
        ...(caption.trim() ? { caption: caption.trim() } : {}),
      });
      if (!result.ok) setError(result.error.message);
    } catch {
      setError("Could not save drawing");
    } finally {
      setSaving(false);
    }
  }
  useEffect(() => {
    function keydown(event: KeyboardEvent) {
      if (event.key === "Escape" && !saving) void closeDrawing();
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
        event.preventDefault();
        void save();
      }
    }
    window.addEventListener("keydown", keydown);
    return () => window.removeEventListener("keydown", keydown);
  });
  function begin(event: PointerEvent<HTMLCanvasElement>) {
    if (!ready || saving || event.button !== 0 || !event.isPrimary) return;
    if (tool === "text" && !label.trim()) {
      setError("Enter callout text first");
      return;
    }
    setError("");
    event.currentTarget.setPointerCapture(event.pointerId);
    setDraft({
      strokeId: crypto.randomUUID(),
      tool,
      colorHex: color,
      strokeWidth: tool === "highlighter" ? size * 4 : size,
      opacity: tool === "highlighter" ? 0.36 : 1,
      points: [point(event)],
      ...(tool === "text" ? { text: label.trim() } : {}),
    });
  }
  function extend(
    event: PointerEvent<HTMLCanvasElement>,
    stroke: AnnotationStroke,
  ) {
    const first = stroke.points[0];
    if (!first || stroke.tool === "text") return stroke;
    const next = point(event);
    return {
      ...stroke,
      points:
        stroke.tool === "pen" || stroke.tool === "highlighter"
          ? [...stroke.points, next]
          : [first, next],
    };
  }
  function end(event: PointerEvent<HTMLCanvasElement>) {
    if (!draft || !event.isPrimary) return;
    setStrokes([...strokes, extend(event, draft)]);
    setDraft(undefined);
    setRedo([]);
  }
  return (
    <div
      className="fixed inset-0 select-none"
      data-component="screen-draw-overlay"
    >
      {frame && (
        <>
          <img
            alt=""
            draggable={false}
            ref={background}
            className="absolute inset-0 h-full w-full"
            src={"data:image/png;base64," + frame.pngBase64}
            onLoad={() => setReady(true)}
            onError={() => setError("Could not decode captured frame")}
          />
          <canvas
            ref={canvas}
            aria-label="Draw on screenshot"
            className="absolute inset-0 h-full w-full touch-none cursor-crosshair"
            width={frame.width}
            height={frame.height}
            onPointerDown={begin}
            onPointerMove={(e) => {
              if (draft && e.isPrimary) setDraft(extend(e, draft));
            }}
            onPointerUp={end}
            onPointerCancel={() => setDraft(undefined)}
          />
        </>
      )}
      <div className="cm-float absolute top-5 left-1/2 grid w-max max-w-[96vw] -translate-x-1/2 gap-2 p-2 shadow-2xl">
        <div className="flex flex-wrap items-center justify-center gap-1">
          {tools.map(([key, title]) => (
            <button
              key={key}
              aria-pressed={key === tool}
              onClick={() => setTool(key)}
            >
              {title}
            </button>
          ))}
          {colors.map((hex) => (
            <button
              key={hex}
              aria-label={hex}
              aria-pressed={color === hex}
              onClick={() => setColor(hex)}
              style={{
                background: hex,
                padding: 0,
                borderRadius: "100%",
                width: 20,
                height: 20,
                marginInline: 3,
                outline: hex === color ? "2px solid white" : "none",
                outlineOffset: 2,
              }}
            />
          ))}
          <input
            aria-label="Stroke width"
            className="ml-2 w-20 accent-emerald-400"
            type="range"
            min="1"
            max="18"
            value={size}
            onChange={(e) => setSize(e.currentTarget.valueAsNumber)}
          />
        </div>
        <div className="flex flex-wrap items-center gap-1">
          <span className="mx-2 font-mono text-emerald-400">
            {frame ? momentTimestamp(frame.offsetMs) : "…"}
          </span>
          <button
            disabled={!strokes.length}
            onClick={() => {
              const last = strokes.at(-1);
              if (last) {
                setRedo([...redo, last]);
                setStrokes(strokes.slice(0, -1));
              }
            }}
          >
            Undo
          </button>
          <button
            disabled={!redo.length}
            onClick={() => {
              const last = redo.at(-1);
              if (last) {
                setStrokes([...strokes, last]);
                setRedo(redo.slice(0, -1));
              }
            }}
          >
            Redo
          </button>
          <button
            disabled={!strokes.length}
            onClick={() => {
              setStrokes([]);
              setRedo([]);
            }}
          >
            Clear
          </button>
          {tool === "text" && (
            <input
              autoFocus
              className="w-32"
              aria-label="Callout text"
              placeholder="Text to place"
              value={label}
              onChange={(e) => setLabel(e.currentTarget.value)}
            />
          )}
          <input
            className="min-w-24 flex-1"
            aria-label="Caption"
            placeholder="Add a caption…"
            value={caption}
            onChange={(e) => setCaption(e.currentTarget.value)}
          />
          <button disabled={saving} onClick={() => void closeDrawing()}>
            Cancel · Esc
          </button>
          <button
            className="cm-primary"
            disabled={!canSave}
            onClick={() => void save()}
          >
            Save to Transcript · ⌘S
          </button>
        </div>
        {error && (
          <span role="alert" className="px-2 text-red-300">
            {error}
          </span>
        )}
      </div>
    </div>
  );
}
