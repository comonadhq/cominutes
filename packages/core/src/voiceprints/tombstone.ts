import { Schema } from "effect";
import {
  ANONYMOUS_SPEAKER,
  HlcSchema,
  copyPerson,
  PersonIdSchema,
  parser,
  DeleteVoiceprintsModeSchema,
  type PersonRecord,
  type PersonId,
  type PersonAlias,
  type SpeakerAssignment,
  type VoiceprintTombstone,
} from "../people/types";
import {
  NonEmptyTrimmedStringSchema as Text,
  NonNegativeSafeIntSchema,
  PositiveSafeIntSchema,
} from "../queue/types";
import { FiniteNonEmptyVectorSchema } from "../queue/contracts";
import { compareHlc, type HlcStamp } from "../sync/hlc";

const EmbeddingSchema = Schema.Struct({
  embeddingId: Text,
  personId: PersonIdSchema,
  recordingId: Text,
  segmentId: Text,
  modelId: Text,
  dimension: PositiveSafeIntSchema,
  vector: FiniteNonEmptyVectorSchema,
  confirmed: Schema.Boolean,
  hlc: HlcSchema,
  createdAtMs: NonNegativeSafeIntSchema,
}).pipe(
  Schema.check(
    Schema.makeFilter(
      (e) =>
        e.vector.length === e.dimension &&
        e.vector.some((value) => value !== 0),
    ),
  ),
);
export type VoiceprintEmbedding = typeof EmbeddingSchema.Type;
export function copyEmbedding(e: VoiceprintEmbedding): VoiceprintEmbedding {
  return { ...e, vector: [...e.vector], hlc: { ...e.hlc } };
}
export const parseVoiceprintEmbedding = parser(
  EmbeddingSchema,
  "embedding",
  copyEmbedding,
);

const AddSchema = Schema.Struct({
  kind: Schema.Literal("AddVoiceprintEmbedding"),
  embedding: EmbeddingSchema,
});
const DeleteSchema = Schema.Struct({
  kind: Schema.Literal("DeleteVoiceprints"),
  personId: PersonIdSchema,
  hlc: HlcSchema,
  mode: DeleteVoiceprintsModeSchema,
});
export type AddVoiceprintEmbeddingOp = typeof AddSchema.Type;
export type DeleteVoiceprintsOp = typeof DeleteSchema.Type;
export type VoiceprintSyncOp = AddVoiceprintEmbeddingOp | DeleteVoiceprintsOp;
export const parseVoiceprintSyncOp = parser(
  Schema.Union([AddSchema, DeleteSchema]),
  "voiceprint operation",
  (op) =>
    op.kind === "DeleteVoiceprints"
      ? { ...op, hlc: { ...op.hlc } }
      : { ...op, embedding: copyEmbedding(op.embedding) },
);

export type VoiceprintReplicaState = {
  readonly embeddingConflicts?: readonly VoiceprintEmbedding[];
  readonly pendingPeople?: readonly PersonRecord[];
  readonly pendingEmbeddings?: readonly VoiceprintEmbedding[];
  readonly people: readonly PersonRecord[];
  readonly aliasConflicts?: readonly PersonAlias[];
  readonly aliases: readonly PersonAlias[];
  readonly speakerAssignments: readonly SpeakerAssignment[];
  readonly embeddings: readonly VoiceprintEmbedding[];
};

export function pendingPerson(personId: PersonId): PersonRecord {
  return {
    personId,
    status: "Active",
    displayName: ANONYMOUS_SPEAKER,
    createdAtMs: 0,
    updatedAtMs: 0,
    voiceprintTombstone: null,
  };
}

export function canEnrol(person: PersonRecord, hlc: HlcStamp): boolean {
  return (
    person.status === "Active" &&
    (person.voiceprintTombstone === null ||
      compareHlc(hlc, person.voiceprintTombstone.hlc) > 0)
  );
}

export function withTombstone(
  person: PersonRecord,
  next: VoiceprintTombstone,
): PersonRecord & { readonly voiceprintTombstone: VoiceprintTombstone } {
  const previous = person.voiceprintTombstone;
  const hlc =
    previous && compareHlc(previous.hlc, next.hlc) > 0
      ? { ...previous.hlc }
      : { ...next.hlc };
  if (person.status === "Anonymised" || next.mode === "anonymise") {
    return {
      ...person,
      status: "Anonymised",
      displayName: ANONYMOUS_SPEAKER,
      voiceprintTombstone: { hlc, mode: "anonymise" },
    };
  }
  return { ...person, voiceprintTombstone: { hlc, mode: "keep_names" } };
}

function latestPerson(a: PersonRecord, b: PersonRecord): PersonRecord {
  const aWins =
    a.updatedAtMs !== b.updatedAtMs
      ? a.updatedAtMs > b.updatedAtMs
      : a.createdAtMs !== b.createdAtMs
        ? a.createdAtMs > b.createdAtMs
        : a.displayName > b.displayName;
  const other = aWins ? b : a;
  const winner = aWins ? a : b;
  return other.voiceprintTombstone === null
    ? winner
    : withTombstone(winner, other.voiceprintTombstone);
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function compareEmbeddings(
  a: VoiceprintEmbedding,
  b: VoiceprintEmbedding,
): number {
  return (
    compareHlc(a.hlc, b.hlc) ||
    compareText(a.personId, b.personId) ||
    compareText(a.modelId, b.modelId) ||
    compareText(a.recordingId, b.recordingId) ||
    compareText(a.segmentId, b.segmentId) ||
    Number(a.confirmed) - Number(b.confirmed) ||
    compareText(JSON.stringify(a.vector), JSON.stringify(b.vector)) ||
    a.createdAtMs - b.createdAtMs
  );
}

export function latestEmbedding(
  a: VoiceprintEmbedding,
  b: VoiceprintEmbedding,
): VoiceprintEmbedding {
  return copyEmbedding(compareEmbeddings(a, b) > 0 ? a : b);
}

function joinBy<T>(
  items: readonly T[],
  key: (item: T) => string,
  join: (a: T, b: T) => T,
): T[] {
  const rows = new Map<string, T>();
  for (const item of items) {
    const id = key(item);
    const previous = rows.get(id);
    rows.set(id, previous === undefined ? item : join(previous, item));
  }
  return Array.from(rows.entries())
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, item]) => item);
}

function latestAlias(a: PersonAlias, b: PersonAlias): PersonAlias {
  const order =
    a.createdAtMs - b.createdAtMs ||
    compareText(a.personId, b.personId) ||
    compareText(a.normalizedAlias, b.normalizedAlias) ||
    compareText(a.aliasName, b.aliasName) ||
    compareText(a.aliasId, b.aliasId);
  return order > 0 ? a : b;
}

export function mergeVoiceprintStates(
  a: VoiceprintReplicaState,
  b: VoiceprintReplicaState,
): VoiceprintReplicaState {
  const people = joinBy(
    [...a.people, ...b.people].map(copyPerson),
    (p) => p.personId,
    latestPerson,
  );
  const pending = new Map(
    joinBy(
      [...(a.pendingPeople ?? []), ...(b.pendingPeople ?? [])].map(copyPerson),
      (p) => p.personId,
      latestPerson,
    ).map((p) => [p.personId, p]),
  );
  const directory = new Map(
    people.map((p) => {
      const deletion = pending.get(p.personId)?.voiceprintTombstone;
      pending.delete(p.personId);
      return [p.personId, deletion ? withTombstone(p, deletion) : p];
    }),
  );
  const aliasClaims = joinBy(
    [
      ...a.aliases,
      ...b.aliases,
      ...(a.aliasConflicts ?? []),
      ...(b.aliasConflicts ?? []),
    ]
      .filter((row) => directory.get(row.personId)?.status === "Active")
      .map((row) => ({ ...row })),
    (row) => JSON.stringify([row.aliasId, row.personId]),
    latestAlias,
  );
  const aliases = joinBy(
    joinBy(aliasClaims, (row) => row.aliasId, latestAlias),
    (row) => JSON.stringify([row.personId, row.normalizedAlias]),
    latestAlias,
  );
  const visibleAliases = new Set(aliases);
  const aliasConflicts = aliasClaims.filter((row) => !visibleAliases.has(row));
  const speakerAssignments = joinBy(
    [...a.speakerAssignments, ...b.speakerAssignments].map((row) => ({
      ...row,
    })),
    (r) => JSON.stringify([r.recordingId, r.trackRole, r.speakerClusterId]),
    (x, y) => {
      if (x.assignedAtMs !== y.assignedAtMs)
        return x.assignedAtMs > y.assignedAtMs ? x : y;
      return JSON.stringify([
        x.personId,
        x.source,
        x.confidence,
        x.displayLabel,
      ]) > JSON.stringify([y.personId, y.source, y.confidence, y.displayLabel])
        ? x
        : y;
    },
  ).map((row) =>
    row.personId !== null &&
    directory.get(row.personId)?.status === "Anonymised"
      ? { ...row, displayLabel: ANONYMOUS_SPEAKER }
      : row,
  );
  const embeddings: VoiceprintEmbedding[] = [];
  const pendingEmbeddings: VoiceprintEmbedding[] = [];
  const candidates = joinBy(
    [
      ...a.embeddings,
      ...b.embeddings,
      ...(a.pendingEmbeddings ?? []),
      ...(b.pendingEmbeddings ?? []),
      ...(a.embeddingConflicts ?? []),
      ...(b.embeddingConflicts ?? []),
    ].map(copyEmbedding),
    (e) => JSON.stringify([e.embeddingId, e.personId]),
    latestEmbedding,
  ).filter((e) => {
    const owner = directory.get(e.personId) ?? pending.get(e.personId);
    return owner === undefined || canEnrol(owner, e.hlc);
  });
  const owners = new Map<string, PersonId>();
  for (const e of joinBy(candidates, (e) => e.embeddingId, latestEmbedding)) {
    owners.set(e.embeddingId, e.personId);
    if (directory.has(e.personId)) embeddings.push(e);
    else pendingEmbeddings.push(e);
  }
  const conflicts = candidates.filter(
    (e) => owners.get(e.embeddingId) !== e.personId,
  );
  return {
    people: Array.from(directory.values()),
    aliases,
    speakerAssignments,
    embeddings,
    ...(aliasConflicts.length ? { aliasConflicts } : {}),
    ...(conflicts.length ? { embeddingConflicts: conflicts } : {}),
    ...(pending.size ? { pendingPeople: Array.from(pending.values()) } : {}),
    ...(pendingEmbeddings.length ? { pendingEmbeddings } : {}),
  };
}

export function applyVoiceprintOp(
  state: VoiceprintReplicaState,
  op: VoiceprintSyncOp,
): VoiceprintReplicaState {
  switch (op.kind) {
    case "AddVoiceprintEmbedding":
      return mergeVoiceprintStates(state, {
        people: [],
        aliases: [],
        speakerAssignments: [],
        embeddings: [op.embedding],
      });
    case "DeleteVoiceprints":
      return mergeVoiceprintStates(state, {
        people: [],
        pendingPeople: [withTombstone(pendingPerson(op.personId), op)],
        aliases: [],
        speakerAssignments: [],
        embeddings: [],
      });
    default: {
      const exhaustive: never = op;
      return exhaustive;
    }
  }
}
