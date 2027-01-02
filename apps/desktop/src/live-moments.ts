import { randomUUID } from "node:crypto";
import { Schema } from "effect";
import {
  AnnotationStrokesSchema,
  BookmarkCategorySchema,
  MomentTextInputSchema,
  MomentTextSchema,
  NonNegativeSafeIntSchema,
  PositiveSafeIntSchema,
  err,
  ok,
  type RecordingMoment,
} from "@cominutes/core";
import type { DesktopCaptureSupervisor } from "./capture";
import {
  MAX_PNG_BYTES,
  momentImageId,
  validPng,
  type MomentBlobStore,
  type ScreenSnapshotProvider,
} from "./capture/screen-snapshot";
import type { DesktopMetadataStore } from "./db";
import {
  liveUnavailable,
  type DrawFrame,
  type LiveHandlers,
  type LiveResult,
  type MomentEvent,
} from "./moment-contract";

function canonicalPngBase64(value: string) {
  if (value.length === 0 || value.length % 4 !== 0) return false;
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  if ((value.length / 4) * 3 - padding > MAX_PNG_BYTES) return false;
  const end = value.length - padding;
  if (/[^A-Za-z0-9+/]/.test(value.slice(0, end))) return false;
  const last =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/".indexOf(
      value.charAt(end - 1),
    );
  const unusedBits = padding * 2;
  return (last & ((1 << unusedBits) - 1)) === 0;
}
const offsetMs = Schema.optionalKey(NonNegativeSafeIntSchema);
const caption = Schema.optionalKey(MomentTextSchema);
const inputs = {
  captureScreenshot: Schema.Struct({
    caption,
    includeDisplayId: Schema.optionalKey(MomentTextSchema),
  }),
  captureScreenForDraw: Schema.Undefined,
  saveAnnotatedScreenshot: Schema.Struct({
    pngBase64: Schema.String.check(Schema.makeFilter(canonicalPngBase64)),
    width: PositiveSafeIntSchema,
    height: PositiveSafeIntSchema,
    strokes: AnnotationStrokesSchema,
    caption,
    offsetMs,
    frameId: Schema.optionalKey(MomentTextSchema),
  }),
  addQuickNote: Schema.Struct({
    text: MomentTextInputSchema,
    offsetMs,
  }),
  addBookmark: Schema.Struct({
    category: BookmarkCategorySchema,
    label: MomentTextSchema,
    offsetMs,
  }),
  addActionMarker: Schema.Struct({
    actionText: MomentTextSchema,
    assigneeHint: Schema.optionalKey(MomentTextSchema),
    offsetMs,
  }),
  listMoments: MomentTextSchema,
  deleteMoment: MomentTextSchema,
  copyMomentImage: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
  setHudContentProtection: Schema.Boolean,
  resizeHud: Schema.Literals([
    "pill",
    "toolbar",
    "expanded",
    "panelWithStatus",
  ]),
  openDrawOverlay: Schema.Undefined,
  closeDrawOverlay: Schema.Undefined,
};
export type MomentInputs = {
  [K in keyof typeof inputs]: (typeof inputs)[K]["Type"];
};
export interface HudControls {
  protect(enabled: boolean): void;
  resize(size: MomentInputs["resizeHud"]): void;
  showDraw(): Promise<void>;
  hideDraw(): void;
  hideHud?(): void;
}
function invalid(message = "Invalid moment input"): LiveResult<never> {
  return err({ kind: "invalid-input", message });
}
function storage(): LiveResult<never> {
  return err({
    kind: "storage-error",
    message: "Could not access local moment storage",
  });
}

export function createLiveMoments(deps: {
  capture: DesktopCaptureSupervisor;
  metadata: DesktopMetadataStore;
  images: MomentBlobStore;
  nowMs: () => number;
  snapshot?: ScreenSnapshotProvider | undefined;
  hud?: HudControls | undefined;
  copyImage?: ((png: Uint8Array) => Promise<void>) | undefined;
}) {
  const pending = new Set<Promise<unknown>>();
  const signal = deps.metadata.momentSignal;
  let quitting = false;
  function track<A>(work: Promise<A>): Promise<A> {
    pending.add(work);
    return work.finally(() => pending.delete(work));
  }
  async function shutdownForQuit(timeoutMs = 10000) {
    quitting = true;
    const images = deps.metadata.pendingImageWrites();
    if (!pending.size && !images) {
      await deps.metadata.releaseImagePins();
      return;
    }
    const deadline = Promise.withResolvers<void>();
    const timer = setTimeout(
      () => {
        deps.metadata.cancelMomentWork();
        deadline.resolve();
      },
      Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 10000,
    );
    try {
      await Promise.race([
        Promise.allSettled([...pending, images]),
        deadline.promise,
      ]);
    } finally {
      clearTimeout(timer);
      await deps.metadata.releaseImagePins();
    }
  }
  async function untilQuit<A>(work: Promise<A>): Promise<A> {
    const cancelled = Promise.withResolvers<never>();
    const abort = () => cancelled.reject(new Error("Moment shutdown timeout"));
    signal.addEventListener("abort", abort, { once: true });
    try {
      if (signal.aborted) abort();
      return await Promise.race([work, cancelled.promise]);
    } finally {
      signal.removeEventListener("abort", abort);
    }
  }
  function checked<S extends Schema.ConstraintDecoder<unknown>, A>(
    schema: S,
    run: (payload: S["Type"]) => Promise<LiveResult<A>>,
  ) {
    const parse = Schema.decodeUnknownOption(schema, {
      onExcessProperty: "error",
    });
    return async (payload: unknown): Promise<LiveResult<A>> => {
      if (quitting) return liveUnavailable();
      const parsed = parse(payload);
      if (parsed._tag === "None") return invalid();
      try {
        return await track(run(parsed.value));
      } catch {
        return liveUnavailable("Unable to complete this recording action");
      }
    };
  }

  const listeners = new Set<(event: MomentEvent) => void>();
  let frame: DrawFrame | undefined;
  let generation = 0;
  let capturing = false;
  function closeDraw() {
    generation++;
    frame = undefined;
    deps.hud?.hideDraw();
  }
  function stamp(offset?: number) {
    const state = deps.capture.getState();
    if (state.status !== "Recording") return undefined;
    const token = deps.capture.activeTokenFor(state.sessionId);
    if (token === undefined) return undefined;
    const createdAtMs = deps.nowMs();
    const elapsed = Math.max(0, createdAtMs - state.startedAtMs);
    if (offset !== undefined && offset > elapsed) return undefined;
    return {
      active: () =>
        !signal.aborted &&
        deps.capture.activeTokenFor(state.sessionId) === token,
      fields: {
        momentId: randomUUID(),
        recordingId: `capture:${state.sessionId}`,
        offsetMs: offset ?? elapsed,
        createdAtMs,
      },
    };
  }
  const inactive = () =>
    liveUnavailable("Choose a time in the active recording");
  async function save(
    active: () => boolean,
    moment: RecordingMoment,
  ): Promise<LiveResult<RecordingMoment>> {
    if (!active()) return inactive();
    const stored = await deps.metadata.saveMoment(moment, active);
    if (!stored.ok) return storage();
    if (signal.aborted) return ok(moment);
    for (const listener of listeners)
      listener({ type: "moment_added", moment });
    return ok(moment);
  }
  function saveImage(
    active: () => boolean,
    png: Uint8Array,
    build: (id: string) => RecordingMoment,
  ) {
    return deps.metadata.withImageWrite(async () => {
      if (!active()) return inactive();
      const id = momentImageId(png);
      const moment = build(id);
      const pinned = await deps.metadata.pinImage(
        id,
        moment.momentId,
        moment.createdAtMs,
      );
      if (!pinned.ok) return storage();
      let saved = false;
      try {
        if (!active()) return inactive();
        const image = await deps.images.put(png, signal);
        if (!image.ok || image.value !== id) return storage();
        const result = await save(active, moment);
        saved = result.ok;
        return result;
      } finally {
        if (!saved && !signal.aborted)
          await deps.metadata.collectImage(id, moment.momentId);
      }
    });
  }
  async function snapshot(displayId?: string) {
    if (!deps.snapshot || capturing || frame) return undefined;
    capturing = true;
    try {
      const shot = await untilQuit(deps.snapshot(displayId));
      return validPng(shot.png, shot.width, shot.height) ? shot : undefined;
    } catch {
      return undefined;
    } finally {
      capturing = false;
    }
  }
  async function drawFrame(): Promise<LiveResult<DrawFrame>> {
    const start = stamp();
    if (!start) return inactive();
    if (frame) return ok(frame);
    const token = generation;
    const shot = await snapshot();
    if (!shot)
      return liveUnavailable("Check Screen Recording permission and try again");
    if (generation !== token || !start.active()) return inactive();
    frame = {
      frameId: start.fields.momentId,
      offsetMs: start.fields.offsetMs,
      pngBase64: Buffer.from(shot.png).toString("base64"),
      width: shot.width,
      height: shot.height,
      sourceLabel: shot.sourceLabel,
    };
    return ok(frame);
  }
  const handlers: LiveHandlers = {
    captureScreenshot: checked(inputs.captureScreenshot, async (input) => {
      const start = stamp();
      if (!start) return inactive();
      const shot = await snapshot(input.includeDisplayId);
      if (!shot)
        return liveUnavailable(
          "Check Screen Recording permission and try again",
        );
      return saveImage(start.active, shot.png, (imageBlobId) => ({
        ...start.fields,
        kind: "screenshot",
        imageBlobId,
        imageWidth: shot.width,
        imageHeight: shot.height,
        sourceLabel: shot.sourceLabel,
        ...(input.caption ? { caption: input.caption } : {}),
      }));
    }),
    captureScreenForDraw: checked(inputs.captureScreenForDraw, drawFrame),
    saveAnnotatedScreenshot: checked(
      inputs.saveAnnotatedScreenshot,
      async (input) => {
        const original = frame;
        if (
          (input.frameId !== undefined &&
            input.frameId !== original?.frameId) ||
          (original &&
            (input.width !== original.width ||
              input.height !== original.height))
        )
          return invalid("Drawing frame changed");
        const start = stamp(original?.offsetMs ?? input.offsetMs);
        if (!start) return inactive();
        const bytes = Buffer.from(input.pngBase64, "base64");
        if (!validPng(bytes, input.width, input.height))
          return invalid("Invalid PNG");
        const result = await saveImage(start.active, bytes, (imageBlobId) => ({
          ...start.fields,
          kind: "annotated_screenshot",
          imageBlobId,
          imageWidth: input.width,
          imageHeight: input.height,
          strokes: input.strokes,
          ...(original ? { sourceLabel: original.sourceLabel } : {}),
          ...(input.caption ? { caption: input.caption } : {}),
        }));
        if (result.ok && frame === original) closeDraw();
        return result;
      },
    ),
    addQuickNote: checked(inputs.addQuickNote, async (input) => {
      const noteText = input.text.trim();
      if (!Schema.is(MomentTextSchema)(noteText))
        return invalid("Enter a note");
      const start = stamp(input.offsetMs);
      return start
        ? save(start.active, { ...start.fields, kind: "quick_note", noteText })
        : inactive();
    }),
    addBookmark: checked(inputs.addBookmark, async (input) => {
      const start = stamp(input.offsetMs);
      return start
        ? save(start.active, {
            ...start.fields,
            kind: "bookmark",
            category: input.category,
            label: input.label,
          })
        : inactive();
    }),
    addActionMarker: checked(inputs.addActionMarker, async (input) => {
      const start = stamp(input.offsetMs);
      return start
        ? save(start.active, {
            ...input,
            ...start.fields,
            kind: "action_marker",
          })
        : inactive();
    }),
    listMoments: checked(inputs.listMoments, async (id) => {
      const result = await deps.metadata.listMoments(id);
      return result.ok ? result : storage();
    }),
    deleteMoment: checked(inputs.deleteMoment, async (id) => {
      const result = await deps.metadata.deleteMoment(id);
      return result.ok ? result : storage();
    }),
    copyMomentImage: checked(inputs.copyMomentImage, async (id) => {
      if (!deps.copyImage) return liveUnavailable();
      const used = await deps.metadata.hasImage(id);
      if (!used.ok || !used.value) return storage();
      const image = await deps.images.read(id);
      if (!image.ok) return storage();
      await untilQuit(deps.copyImage(image.value));
      return ok(undefined);
    }),
    setHudContentProtection: checked(
      inputs.setHudContentProtection,
      async (enabled) => {
        if (!deps.hud) return liveUnavailable();
        deps.hud.protect(enabled);
        return ok(undefined);
      },
    ),
    resizeHud: checked(inputs.resizeHud, async (size) => {
      if (!deps.hud) return liveUnavailable();
      deps.hud.resize(size);
      return ok(undefined);
    }),
    openDrawOverlay: checked(inputs.openDrawOverlay, async () => {
      if (!deps.hud) return liveUnavailable();
      const captured = await drawFrame();
      if (!captured.ok) return captured;
      if (frame !== captured.value) return inactive();
      try {
        await untilQuit(deps.hud.showDraw());
        return frame === captured.value ? ok(undefined) : inactive();
      } catch {
        if (frame === captured.value) closeDraw();
        return liveUnavailable("Could not open drawing");
      }
    }),
    closeDrawOverlay: checked(inputs.closeDrawOverlay, async () => {
      closeDraw();
      return ok(undefined);
    }),
  };
  return {
    handlers,
    hasPendingMomentWork: () =>
      pending.size > 0 ||
      deps.metadata.pendingImageWrites() !== undefined ||
      deps.metadata.hasImageOwner(),
    shutdownForQuit,
    clearSessionMoments: (recordingId: string) =>
      track(deps.metadata.clearSessionMoments(recordingId)),
    closeDraw,
    dismiss() {
      closeDraw();
      deps.hud?.hideHud?.();
    },
    onMomentAdded(listener: (event: MomentEvent) => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
