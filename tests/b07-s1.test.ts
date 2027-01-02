import { expect, test } from "bun:test";
import {
  applyVoiceprintOp,
  createPeopleDirectoryRepository,
  matchVoiceprintCluster,
  mergeVoiceprintStates,
  parseHlcStamp,
  serializeCloudSafePayload,
  toCloudSafePersonPayload,
  toMirrorSafePayload,
  type VoiceprintEmbedding,
  type VoiceprintReplicaState,
  normalizeAlias,
  ok,
  parsePersonId,
  type PersonRecord,
} from "../packages/core/src/index";
import { createBunSqliteAdapter } from "../packages/runtime/src/bun";

const id = parsePersonId("speaker");
if (!id.ok) throw new Error(id.error.field);
const personId = id.value;
const publicPerson = {
  personId,
  displayName: "Speaker One",
  status: "Active",
  createdAtMs: 1,
  updatedAtMs: 1,
} as const;
const person: PersonRecord = { ...publicPerson, voiceprintTombstone: null };
const alias = {
  personId,
  aliasId: "alias",
  aliasName: "One",
  normalizedAlias: "one",
  createdAtMs: 1,
};

test("[control:b07-s1-people-voiceprints] the directory stores a person and checks the alias", async () => {
  const sql = createBunSqliteAdapter(":memory:");
  try {
    const directory = createPeopleDirectoryRepository(sql);
    expect(await directory.initialize()).toEqual(ok(undefined));
    expect(
      await directory.createPerson({
        personId,
        displayName: person.displayName,
        createdAtMs: 1,
      }),
    ).toEqual(ok(undefined));
    expect(await directory.getPerson(personId)).toEqual(ok(person));
    expect(
      (await directory.saveAlias({ ...alias, normalizedAlias: "two" })).ok,
    ).toBe(false);
    expect(await directory.saveAlias(alias)).toEqual(ok(undefined));
    expect(await directory.listAliases(personId)).toEqual(ok([alias]));
  } finally {
    sql.close();
  }
});

test("[control:b07-alias] identity and composition preserve the normalised alias", () => {
  const identity = (text: string) => text;
  const compose = (g: typeof identity, f: typeof identity) => (text: string) =>
    g(f(text));
  const input = "  CAFE\u0301  ";
  const normalise = normalizeAlias;
  expect(compose(identity, normalise)(input)).toBe("café");
  expect(compose(normalise, identity)(input)).toBe("café");
  expect(compose(compose(normalise, normalise), normalise)(input)).toBe("café");
  expect(compose(normalise, compose(normalise, normalise))(input)).toBe("café");
});

function stamp(wallMs: number, device: "a" | "b") {
  const result = parseHlcStamp({
    wallMs,
    counter: 0,
    deviceId: "dev_" + device.repeat(32),
  });
  if (!result.ok) throw new Error(result.error.kind);
  return result.value;
}

const sample: VoiceprintEmbedding = {
  personId,
  embeddingId: "first",
  recordingId: "recording",
  segmentId: "one",
  modelId: "model",
  dimension: 2,
  vector: [1, 0],
  confirmed: true,
  createdAtMs: 1,
  hlc: stamp(1, "a"),
};

test("[control:b07-match] a perfect match needs two distinct confirmed samples for an automatic label", () => {
  const second = { ...sample, embeddingId: "second", segmentId: "two" };
  const match = (...embeddings: VoiceprintEmbedding[]) =>
    matchVoiceprintCluster({
      people: [person],
      embeddings,
      vector: [1, 0],
      modelId: "model",
      dimension: 2,
    });
  for (const embeddings of [
    [sample],
    [sample, { ...second, confirmed: false }],
    [sample, { ...second, segmentId: "one" }],
  ]) {
    expect(match(...embeddings)).toMatchObject({
      kind: "suggest",
      personId,
      confirmedSampleCount: 1,
      reason: "insufficient-confirmed-samples",
    });
  }
  expect(match(sample, second)).toMatchObject({
    kind: "auto_label",
    personId,
    confirmedSampleCount: 2,
  });
});

test("[control:b07-delete] both devices converge after DeleteVoiceprints in either mode", () => {
  const original: VoiceprintReplicaState = {
    people: [person],
    aliases: [alias],
    embeddings: [],
    speakerAssignments: [
      {
        personId,
        recordingId: "recording",
        trackRole: "local_mic",
        speakerClusterId: "cluster",
        displayLabel: person.displayName,
        source: "confirmed",
        confidence: 1,
        assignedAtMs: 1,
      },
    ],
  };
  const add = { kind: "AddVoiceprintEmbedding", embedding: sample } as const;
  const offline = applyVoiceprintOp(original, add);
  for (const mode of ["keep_names", "anonymise"] as const) {
    const hlc = stamp(2, "b");
    const remove = { kind: "DeleteVoiceprints", personId, hlc, mode } as const;
    const deleted = applyVoiceprintOp(original, remove);
    const merged = mergeVoiceprintStates(offline, deleted);
    expect(mergeVoiceprintStates(deleted, offline)).toEqual(merged);
    expect(applyVoiceprintOp(offline, remove)).toEqual(merged);
    expect(applyVoiceprintOp(deleted, add)).toEqual(merged);
    expect(mergeVoiceprintStates(merged, offline)).toEqual(merged);
    const keep = mode === "keep_names";
    const expected: PersonRecord = keep
      ? { ...person, voiceprintTombstone: { hlc, mode } }
      : {
          ...person,
          displayName: "Anonymous Speaker",
          status: "Anonymised",
          voiceprintTombstone: { hlc, mode },
        };
    expect(merged.embeddings).toEqual([]);
    expect(merged.people).toEqual([expected]);
    expect(merged.aliases).toEqual(keep ? [alias] : []);
    expect(merged.speakerAssignments).toMatchObject([
      { displayLabel: expected.displayName },
    ]);
  }
});

test("[control:b07-barrier] I4.2 blocks raw fields and nested, malformed or truncated JSON before export", () => {
  expect(toCloudSafePersonPayload(publicPerson)).toMatchObject({
    ok: true,
    value: publicPerson,
  });
  expect(toMirrorSafePayload(publicPerson)).toMatchObject({
    ok: true,
    value: publicPerson,
  });
  expect(serializeCloudSafePayload(publicPerson)).toBe(
    JSON.stringify(publicPerson),
  );
  const raw = { voiceprint: [1, 0] };
  const nested = JSON.stringify({ data: JSON.stringify(raw) });
  const truncated = nested.slice(0, nested.indexOf("[") + 1);
  for (const fields of [
    raw,
    { rows: [{ speakerEmbedding: [1, 0] }] },
    { note: nested },
    { note: '{"voiceprint":invalid}' },
    { note: truncated },
    { note: truncated + "\\u00xz" },
  ]) {
    const payload = { ...publicPerson, ...fields };
    expect(toCloudSafePersonPayload(payload)).toEqual({
      ok: false,
      error: { kind: "unsafe-cloud-person" },
    });
    expect(toMirrorSafePayload(payload)).toEqual({
      ok: false,
      error: { kind: "unsafe-mirror-payload" },
    });
    expect(() => serializeCloudSafePayload(payload)).toThrow(
      "Local-only voiceprint field",
    );
  }
});
