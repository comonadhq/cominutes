import {
  err,
  ok,
  type EnrolledVoiceprint,
  type Result,
  type VoiceprintMatch,
} from "@cominutes/core";
import type { SpeakerEmbedding } from "./types";

export type { EnrolledVoiceprint, VoiceprintMatch };

export type VoiceprintMatchOutput = {
  readonly providerId: string;
  readonly locality: "local";
  readonly matches: readonly VoiceprintMatch[];
};

export type VoiceprintMatchError = {
  readonly code: "empty-embeddings" | "invalid-vector";
  readonly message: string;
};

function vectorNorm(vector: readonly number[]): number | undefined {
  if (vector.length === 0) {
    return undefined;
  }
  let sum = 0;
  for (const value of vector) {
    if (!Number.isFinite(value)) {
      return undefined;
    }
    sum += value * value;
  }
  return sum > 0 ? Math.sqrt(sum) : undefined;
}

function cosineSimilarity(
  left: readonly number[],
  right: readonly number[],
): number | undefined {
  if (left.length === 0 || left.length !== right.length) {
    return undefined;
  }
  const leftNorm = vectorNorm(left);
  const rightNorm = vectorNorm(right);
  if (leftNorm === undefined || rightNorm === undefined) {
    return undefined;
  }
  let dot = 0;
  for (let i = 0; i < left.length; i++) {
    const l = left[i];
    const r = right[i];
    if (l === undefined || r === undefined) {
      return undefined;
    }
    dot += l * r;
  }
  return dot / (leftNorm * rightNorm);
}

export function matchVoiceprintsLocally(input: {
  readonly speakerEmbeddings: readonly SpeakerEmbedding[];
  readonly enrolledVoiceprints: readonly EnrolledVoiceprint[];
  readonly minCosineSimilarity?: number | undefined;
  readonly providerId?: string | undefined;
}): Result<VoiceprintMatchOutput, VoiceprintMatchError> {
  if (input.speakerEmbeddings.length === 0) {
    return err({
      code: "empty-embeddings",
      message: "At least one speaker embedding is required",
    });
  }
  const threshold = input.minCosineSimilarity ?? 0.78;
  const matches: VoiceprintMatch[] = [];

  for (const speaker of input.speakerEmbeddings) {
    if (vectorNorm(speaker.vector) === undefined) {
      return err({
        code: "invalid-vector",
        message: "Speaker embedding vector must be non-zero and finite",
      });
    }
    let bestPersonId: string | undefined;
    let bestScore = -1;

    for (const enrolled of input.enrolledVoiceprints) {
      const score = cosineSimilarity(speaker.vector, enrolled.vector);
      if (score === undefined) {
        return err({
          code: "invalid-vector",
          message: "Voiceprint vector dimensions or values are invalid",
        });
      }
      if (score > bestScore) {
        bestScore = score;
        bestPersonId = score >= threshold ? enrolled.personId : undefined;
      }
    }

    matches.push({
      speakerLabel: speaker.speakerLabel,
      trackRole: speaker.trackRole,
      matchedPersonId: bestPersonId,
      score: bestScore >= 0 ? bestScore : 0,
    });
  }

  return ok({
    providerId: input.providerId ?? "local:sherpa-onnx",
    locality: "local",
    matches,
  });
}
