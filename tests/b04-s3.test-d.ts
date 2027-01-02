import type { AnnotatedMoment, MomentAnnotation } from "./proof-types";

type AnnotationInput<T extends MomentAnnotation> = T;
type StoredAnnotation<T extends AnnotatedMoment> = T;

// @ts-expect-error An annotation needs strokes.
export type MissingStrokes = AnnotationInput<Omit<MomentAnnotation, "strokes">>;
// @ts-expect-error A saved screenshot needs a recording offset.
export type MissingOffset = StoredAnnotation<Omit<AnnotatedMoment, "offsetMs">>;
