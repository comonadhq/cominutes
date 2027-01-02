import { Schema } from "effect";
import {
  NonNegativeSafeIntSchema,
  PositiveSafeIntSchema,
} from "../queue/types";

export const AnnotationToolSchema = Schema.Literals([
  "pen",
  "highlighter",
  "arrow",
  "rect",
  "ellipse",
  "text",
]);
export type AnnotationTool = typeof AnnotationToolSchema.Type;
export const BookmarkCategorySchema = Schema.Literals([
  "decision",
  "action",
  "question",
  "important",
]);
export type BookmarkCategory = typeof BookmarkCategorySchema.Type;
export const MAX_MOMENT_TEXT_CODE_POINTS = 8192;
export const MomentTextInputSchema = Schema.String.check(
  Schema.makeFilter(
    (value) =>
      value.length <= MAX_MOMENT_TEXT_CODE_POINTS ||
      (value.length <= 2 * MAX_MOMENT_TEXT_CODE_POINTS &&
        Array.from(value).length <= MAX_MOMENT_TEXT_CODE_POINTS),
  ),
);
export const MomentTextSchema = MomentTextInputSchema.check(
  Schema.makeFilter(
    (value) =>
      value.length > 0 && value.trim() === value && !value.includes("\0"),
  ),
);
const unit = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }));
export const AnnotationStrokeSchema = Schema.Struct({
  strokeId: MomentTextSchema,
  tool: AnnotationToolSchema,
  colorHex: Schema.String.check(Schema.isPattern(/^#[0-9a-fA-F]{6}$/)),
  strokeWidth: Schema.Finite.check(
    Schema.isGreaterThan(0),
    Schema.isLessThanOrEqualTo(128),
  ),
  opacity: unit,
  points: Schema.Array(Schema.Struct({ x: unit, y: unit })).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(16384),
  ),
  text: Schema.optionalKey(MomentTextSchema),
}).check(Schema.makeFilter((s) => s.tool !== "text" || s.text !== undefined));
export type AnnotationStroke = typeof AnnotationStrokeSchema.Type;
export const AnnotationStrokesSchema = Schema.Array(
  AnnotationStrokeSchema,
).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(512),
  Schema.makeFilter(
    (strokes) => strokes.reduce((n, s) => n + s.points.length, 0) <= 100000,
  ),
);
const base = {
  momentId: MomentTextSchema,
  recordingId: MomentTextSchema,
  offsetMs: NonNegativeSafeIntSchema,
  createdAtMs: NonNegativeSafeIntSchema,
};
const image = {
  ...base,
  imageBlobId: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)),
  imageWidth: PositiveSafeIntSchema,
  imageHeight: PositiveSafeIntSchema,
  caption: Schema.optionalKey(MomentTextSchema),
  sourceLabel: Schema.optionalKey(MomentTextSchema),
};
export const RecordingMomentSchema = Schema.Union([
  Schema.Struct({ ...image, kind: Schema.Literal("screenshot") }),
  Schema.Struct({
    ...image,
    kind: Schema.Literal("annotated_screenshot"),
    strokes: AnnotationStrokesSchema,
  }),
  Schema.Struct({
    ...base,
    kind: Schema.Literal("quick_note"),
    noteText: MomentTextSchema,
  }),
  Schema.Struct({
    ...base,
    kind: Schema.Literal("bookmark"),
    category: BookmarkCategorySchema,
    label: MomentTextSchema,
  }),
  Schema.Struct({
    ...base,
    kind: Schema.Literal("action_marker"),
    actionText: MomentTextSchema,
    assigneeHint: Schema.optionalKey(MomentTextSchema),
  }),
]);
export type RecordingMoment = typeof RecordingMomentSchema.Type;
