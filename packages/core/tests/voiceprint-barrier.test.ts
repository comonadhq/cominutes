import { expect, test } from "bun:test";
import {
  assertNoVoiceprintFields,
  serializeCloudSafePayload,
  toCloudSafePersonPayload,
  toMirrorSafePayload,
  type CloudSafePersonPayload,
  type MirrorSafePayload,
  type ForbidVoiceprintFields,
} from "../src/index";

const forbidden = [
  "voiceprint",
  "voiceprints",
  "voiceprintEmbedding",
  "voiceprintEmbeddings",
  "embedding",
  "embeddings",
  "voiceprintVector",
  "vectorJson",
  "speakerEmbedding",
] as const;
type Field = (typeof forbidden)[number];
type AllowedKeys<T> = {
  [K in Field]: K extends keyof T
    ? Exclude<T[K], undefined> extends never
      ? never
      : K
    : K;
}[Field];
type AssertNever<T extends never> = T;
export type NoCloudLeaks = AssertNever<AllowedKeys<CloudSafePersonPayload>>;
export type NoMirrorLeaks = AssertNever<AllowedKeys<MirrorSafePayload>>;
type Unsafe = { nested: readonly { embedding: number[] }[] };
export type NoNestedMirrorLeaks = AssertNever<
  Unsafe extends MirrorSafePayload[string] ? Unsafe : never
>;
export type NoNestedLeaks = AssertNever<
  Unsafe extends ForbidVoiceprintFields<Unsafe> ? Unsafe : never
>;

test("I4.2 rejects every voiceprint field in objects, maps and encoded JSON", () => {
  for (const field of [
    ...forbidden,
    "VOICEPRINTS",
    "rawEmBeDdInGData",
    "speaker_embedding",
    "vector_json",
    "vector",
    "voiceprintTombstone",
  ]) {
    const value = { [field]: null };
    for (const payload of [
      value,
      { people: [value] },
      new Map([[field, 0]]),
      new Map([["safe", value]]),
      JSON.stringify(JSON.stringify(value)),
      [JSON.stringify(value)],
      Object.defineProperty({}, field, { value: undefined }),
    ]) {
      expect(() => assertNoVoiceprintFields(payload)).toThrow();
      expect(() => serializeCloudSafePayload(payload)).toThrow();
    }
  }
});
test("I4.2 checks actual wire bytes and fails closed on cyclic input", () => {
  const payload = { toJSON: () => ({ embedding: [1] }) };
  expect(() => serializeCloudSafePayload(payload)).toThrow();
  const cycle = new Map<string, unknown>();
  cycle.set("loop", cycle);
  expect(() => assertNoVoiceprintFields(cycle)).toThrow();
  const safe = {
    personId: "person",
    displayName: "Speaker",
    status: "Active",
  } satisfies WidenedPerson;
  const mirror = {
    people: [safe],
    note: "The word voiceprint is text.",
  };
  expect(serializeCloudSafePayload(mirror)).toBe(
    '{"people":[{"personId":"person","displayName":"Speaker","status":"Active"}],"note":"The word voiceprint is text."}',
  );
});

test("I4.2 inspects keys and encoded values discarded by duplicate JSON keys", () => {
  const duplicate = '{"p":{"voiceprint":[1,0]},"p":{}}';
  for (const field of [
    duplicate,
    '{"p":[{"voice\\u0070rint":null}],"p":[]}',
    '{"p":' + JSON.stringify(duplicate) + ',"p":{}}',
    JSON.stringify(JSON.stringify(duplicate)),
  ]) {
    expect(() => serializeCloudSafePayload({ field })).toThrow(
      "Local-only voiceprint field",
    );
  }
  const safe = { field: '{"p":"voiceprint","p":"a\\"b"}' };
  expect(serializeCloudSafePayload(safe)).toBe(JSON.stringify(safe));
});

type LocalKey =
  | "voiceprint_embeddings"
  | "VOICEPRINTS"
  | "speaker_embedding"
  | "rawEmBeDdInGData"
  | "prefixVoiCePrIntSuffix"
  | "VECTOR_JSON"
  | "vEcToRjSoN";
type Nested<K extends string> = {
  rows: readonly [string, { samples: readonly Record<K, number[]>[] }];
};
type WidenedPerson = {
  personId: string;
  displayName: string;
  status: "Active";
};
export type NoCaseLeaks = AssertNever<
  {
    [K in LocalKey]: Nested<K> extends ForbidVoiceprintFields<Nested<K>>
      ? K
      : never;
  }[LocalKey]
>;
type UnsafeTuples = { [K in LocalKey]: Nested<K> }[LocalKey];
export type NoMirrorCaseLeaks = AssertNever<
  Extract<UnsafeTuples, MirrorSafePayload[string]>
>;
export type NoCloudCaseLeaks = AssertNever<
  {
    [K in LocalKey]: WidenedPerson &
      Record<K, number[]> extends CloudSafePersonPayload
      ? K
      : never;
  }[LocalKey]
>;
export type NoCloudNestedLeaks = AssertNever<
  WidenedPerson & Nested<"VOICEPRINTS"> extends CloudSafePersonPayload
    ? "leak"
    : never
>;
type SafeTuple = Nested<"score">;
export type SafeTupleAccepted = AssertNever<
  SafeTuple extends ForbidVoiceprintFields<SafeTuple> &
    MirrorSafePayload[string]
    ? never
    : "rejected"
>;

const truncated = '{"voiceprint":[1,0]';
test.each([
  '{"voiceprint":[1,0],}',
  truncated,
  '{"field":' + JSON.stringify(truncated).slice(0, -1),
  '{"nested":[{"voice\\u0070rint":null},]}',
  '{"\\u0076oiceprint":[1,0],}',
  '{"\\ud83d\\ude00VOICE_print" \n :',
  '{"field":' + JSON.stringify(JSON.stringify(truncated)) + ",}",
  'prefix "raw EmBedDing" : [0] suffix',
  '"unfinished token {"vector_json":',
  '{"bad":"\\q","voiceprint":',
])("I4.2 rejects forbidden keys in incomplete JSON %s", (field) => {
  expect(() => serializeCloudSafePayload({ field })).toThrow(
    "Local-only voiceprint field",
  );
});

test("I4.2 permits prose and malformed text without forbidden keys", () => {
  const payload = {
    note: 'A "voiceprint" is local. Keep "speaker embedding" local too.',
    field: '{"safe":"voiceprint", "path":"C:\\q",}',
  };
  expect(serializeCloudSafePayload(payload)).toBe(JSON.stringify(payload));
});

const person = {
  personId: "person",
  displayName: "Speaker",
  status: "Active",
  createdAtMs: 1,
  updatedAtMs: 2,
} satisfies WidenedPerson & { createdAtMs: number; updatedAtMs: number };

test("I4.2 rejects runtime fields hidden by a widened person type", () => {
  const source = { ...person, VOICEPRINTS: [1, 0] };
  const widened: typeof person = source;
  expect(toCloudSafePersonPayload(widened).ok).toBe(false);
  expect(toMirrorSafePayload(widened).ok).toBe(false);
  expect(toMirrorSafePayload({ people: [widened] }).ok).toBe(false);
  expect(() => serializeCloudSafePayload(widened)).toThrow(
    "Local-only voiceprint field",
  );
});

test("I4.2 projects only validated public person fields and snapshots mirror data", () => {
  const result = toCloudSafePersonPayload({ ...person, privateNote: "local" });
  expect(result.ok).toBe(true);
  if (result.ok === false) return;
  const safe: CloudSafePersonPayload = result.value;
  expect(serializeCloudSafePayload(safe)).toBe(JSON.stringify(person));
  expect(Reflect.ownKeys(safe).sort()).toEqual(Object.keys(person).sort());
  const people = [safe];
  const tuple: SafeTuple = { rows: ["a", { samples: [{ score: [1] }] }] };
  const mirror = toMirrorSafePayload({ people, tuple });
  expect(mirror.ok).toBe(true);
  if (mirror.ok === false) return;
  const snapshot: MirrorSafePayload = mirror.value;
  people.length = 0;
  expect(serializeCloudSafePayload(snapshot)).toBe(
    JSON.stringify({ people: [person], tuple }),
  );
});

test("I4.2 rejects invalid public fields and unsafe mirror input", () => {
  for (const invalid of [
    { ...person, updatedAtMs: 0 },
    { ...person, displayName: " " },
    { ...person, status: "Anonymised" },
    { ...person, displayName: truncated },
    { ...person, extra: { vector: [] } },
  ])
    expect(toCloudSafePersonPayload(invalid).ok).toBe(false);
  for (const invalid of [
    null,
    [],
    { field: truncated },
    { toJSON: () => ({ embedding: [] }) },
  ])
    expect(toMirrorSafePayload(invalid).ok).toBe(false);
});
