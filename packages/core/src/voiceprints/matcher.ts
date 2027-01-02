import { copyPerson, type PersonId, type PersonRecord } from "../people/types";
import { isValidDenseEmbeddingVector } from "../queue/contracts";
import { err, ok, type Result } from "../result";
import {
  canEnrol,
  copyEmbedding,
  latestEmbedding,
  type VoiceprintEmbedding,
} from "./tombstone";

export function validateVoiceprintVector(
  vector: unknown,
  expectedDimension?: number,
): Result<readonly number[], "invalid-vector"> {
  if (
    !isValidDenseEmbeddingVector(vector) ||
    (expectedDimension !== undefined && expectedDimension !== vector.length) ||
    !vector.some((v) => v !== 0)
  )
    return err("invalid-vector");
  return ok([...vector]);
}

function scaleFor(vectors: readonly (readonly number[])[]): number {
  let largest = 0;
  for (const vector of vectors)
    for (const n of vector) largest = Math.max(largest, Math.abs(n));
  return largest > 1e140 || (largest > 0 && largest < 1e-140) ? largest : 1;
}

export function cosineSimilarity(
  left: readonly number[],
  right: readonly number[],
): number | undefined {
  const first = validateVoiceprintVector(left);
  if (!first.ok) return undefined;
  const a = first.value;
  const second = validateVoiceprintVector(right, a.length);
  if (!second.ok) return undefined;
  const b = second.value;
  const scaleA = scaleFor([a]);
  const scaleB = scaleFor([b]);
  let dot = 0,
    normA = 0,
    normB = 0;
  for (const [i, value] of a.entries()) {
    const other = b[i];
    if (other === undefined) return undefined;
    const x = value / scaleA,
      y = other / scaleB;
    dot += x * y;
    normA += x * x;
    normB += y * y;
  }
  return Math.max(-1, Math.min(1, dot / (Math.sqrt(normA) * Math.sqrt(normB))));
}

export const DEFAULT_VOICEPRINT_THRESHOLDS = Object.freeze({
  suggestThreshold: 0.72,
  autoLabelThreshold: 0.85,
  minConfirmedSamplesForAutoLabel: 2,
  minMargin: 0.05,
});
type Thresholds = Readonly<
  Record<keyof typeof DEFAULT_VOICEPRINT_THRESHOLDS, number>
>;
type Reference = Pick<
  VoiceprintEmbedding,
  "personId" | "vector" | "modelId" | "dimension" | "hlc"
>;
export type VoiceprintClusterInput = {
  readonly vector: readonly number[];
  readonly dimension: number;
  readonly modelId: string;
  readonly people: readonly PersonRecord[];
  readonly embeddings: readonly VoiceprintEmbedding[];
  readonly references?: readonly Reference[];
  readonly thresholds?: Partial<Thresholds>;
};

type Candidate = {
  readonly personId: PersonId;
  readonly score: number;
  readonly confirmedSampleCount: number;
};
export type VoiceprintClusterMatch =
  | { readonly kind: "invalid_input" }
  | { readonly kind: "no_match"; readonly bestScore: number | undefined }
  | (Candidate & {
      readonly kind: "suggest";
      readonly reason:
        | "insufficient-confirmed-samples"
        | "below-auto-label-threshold"
        | "ambiguous";
    })
  | (Candidate & { readonly kind: "auto_label" });

function validThresholds(t: Thresholds): boolean {
  return (
    [t.suggestThreshold, t.autoLabelThreshold, t.minMargin].every(
      (n) => Number.isFinite(n) && n > 0 && n <= 1,
    ) &&
    t.suggestThreshold <= t.autoLabelThreshold &&
    Number.isSafeInteger(t.minConfirmedSamplesForAutoLabel) &&
    t.minConfirmedSamplesForAutoLabel >= 2
  );
}

function centroidDirection(
  samples: readonly VoiceprintEmbedding[],
  dimension: number,
): number[] {
  const scale = scaleFor(samples.map((e) => e.vector));
  const sums = Array<number>(dimension).fill(0);
  for (const e of samples) {
    for (const [i, n] of e.vector.entries())
      sums[i] = (sums[i] ?? 0) + n / scale;
  }
  return sums;
}

export function matchVoiceprintCluster(
  source: VoiceprintClusterInput,
): VoiceprintClusterMatch {
  const vector = validateVoiceprintVector(source.vector, source.dimension);
  if (!vector.ok) return { kind: "invalid_input" };
  const input = {
    ...source,
    vector: vector.value,
    people: source.people.map(copyPerson),
    embeddings: source.embeddings.map(copyEmbedding),
    references: source.references?.map((r) => ({
      ...r,
      hlc: { ...r.hlc },
      vector: [...r.vector],
    })),
  };
  const thresholds = { ...DEFAULT_VOICEPRINT_THRESHOLDS, ...input.thresholds };
  if (!validThresholds(thresholds) || !input.modelId.trim())
    return { kind: "invalid_input" };
  const people = new Map(input.people.map((p) => [p.personId, p]));
  function active(e: Reference): boolean {
    const person = people.get(e.personId);
    return person !== undefined && canEnrol(person, e.hlc);
  }
  function compatible(e: Reference): boolean {
    return e.modelId === input.modelId && e.dimension === input.dimension;
  }
  const samples = new Map<PersonId, Map<string, VoiceprintEmbedding>>();
  const unique = new Map<string, VoiceprintEmbedding>();
  for (const e of input.embeddings) {
    if (!active(e)) continue;
    const prior = unique.get(e.embeddingId);
    unique.set(e.embeddingId, prior ? latestEmbedding(prior, e) : e);
  }
  for (const e of unique.values()) {
    if (!e.confirmed || !compatible(e)) continue;
    if (!validateVoiceprintVector(e.vector, e.dimension).ok)
      return { kind: "invalid_input" };
    const group =
      samples.get(e.personId) ?? new Map<string, VoiceprintEmbedding>();
    const key = JSON.stringify([e.recordingId, e.segmentId]);
    const previous = group.get(key);
    group.set(key, previous ? latestEmbedding(previous, e) : e);
    samples.set(e.personId, group);
  }
  const ranked: Candidate[] = [];
  for (const [personId, group] of samples) {
    const centroid = centroidDirection(
      Array.from(group.values()),
      input.dimension,
    );
    const score = cosineSimilarity(input.vector, centroid);
    if (score !== undefined)
      ranked.push({ personId, score, confirmedSampleCount: group.size });
  }
  for (const ref of input.references ?? []) {
    if (!active(ref) || !compatible(ref) || samples.has(ref.personId)) continue;
    const score = cosineSimilarity(input.vector, ref.vector);
    if (score === undefined) return { kind: "invalid_input" };
    ranked.push({ personId: ref.personId, score, confirmedSampleCount: 0 });
  }
  ranked.sort(
    (a, b) =>
      b.score - a.score ||
      (a.personId < b.personId ? -1 : a.personId > b.personId ? 1 : 0),
  );
  const [top, second] = ranked;
  if (!top || top.score < thresholds.suggestThreshold)
    return { kind: "no_match", bestScore: top?.score };
  if (top.confirmedSampleCount < thresholds.minConfirmedSamplesForAutoLabel)
    return {
      kind: "suggest",
      ...top,
      reason: "insufficient-confirmed-samples",
    };
  if (top.score < thresholds.autoLabelThreshold)
    return { kind: "suggest", ...top, reason: "below-auto-label-threshold" };
  if (second && top.score - second.score < thresholds.minMargin)
    return { kind: "suggest", ...top, reason: "ambiguous" };
  return { kind: "auto_label", ...top };
}
