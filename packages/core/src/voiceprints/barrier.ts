import { Schema } from "effect";
import {
  ANONYMOUS_SPEAKER,
  PersonIdSchema,
  parsePersonStatus,
  type PersonStatus,
} from "../people/types";
import {
  NonEmptyTrimmedStringSchema,
  NonNegativeSafeIntSchema,
} from "../queue/types";
import { err, ok, type Result } from "../result";

type Casings<S extends string> = S extends `${infer Head}${infer Rest}`
  ? `${Head | Uppercase<Head>}${Casings<Rest>}`
  : "";
type LocalWord = "voiceprint" | "embedding";
type VectorKey = "vector" | "vectorjson" | "vector_json";
type LocalKey = `${string}${LocalWord}${string}` | VectorKey;
type Forbidden = {
  readonly [K in Casings<VectorKey>]?: never;
} & {
  readonly [key: `${string}${Casings<LocalWord>}${string}`]: never;
};

export type ForbidVoiceprintFields<T> = T extends readonly unknown[]
  ? { [K in keyof T]: ForbidVoiceprintFields<T[K]> }
  : T extends object
    ? Forbidden & {
        [K in keyof T]: K extends string
          ? Lowercase<K> extends LocalKey
            ? never
            : ForbidVoiceprintFields<T[K]>
          : ForbidVoiceprintFields<T[K]>;
      }
    : T;

declare const CLOUD_SAFE_BRAND: unique symbol;
declare const MIRROR_SAFE_BRAND: unique symbol;

const PublicPerson = Schema.Struct({
  personId: PersonIdSchema,
  displayName: NonEmptyTrimmedStringSchema,
  status: Schema.declare(
    (value): value is PersonStatus => parsePersonStatus(value).ok,
  ),
  createdAtMs: NonNegativeSafeIntSchema,
  updatedAtMs: NonNegativeSafeIntSchema,
});
const projectPerson = Schema.decodeUnknownOption(PublicPerson);
const isJsonObject = Schema.is(Schema.JsonObject);

type MirrorValue =
  string | number | boolean | null | readonly MirrorValue[] | MirrorObject;
type MirrorObject = Forbidden & {
  readonly [key: string]: MirrorValue;
};

export type CloudSafePersonPayload = MirrorObject &
  typeof PublicPerson.Type & {
    readonly [CLOUD_SAFE_BRAND]: true;
  };
export type MirrorSafePayload = MirrorObject & {
  readonly [MIRROR_SAFE_BRAND]: true;
};

function isCloudSafePerson(
  person: typeof PublicPerson.Type,
): person is CloudSafePersonPayload {
  assertNoVoiceprintFields(person);
  return (
    person.createdAtMs <= person.updatedAtMs &&
    (person.status === "Active" || person.displayName === ANONYMOUS_SPEAKER)
  );
}

export function toCloudSafePersonPayload(
  person: unknown,
): Result<CloudSafePersonPayload, { readonly kind: "unsafe-cloud-person" }> {
  try {
    assertNoVoiceprintFields(person);
    const projected = projectPerson(person);
    if (projected._tag === "Some" && isCloudSafePerson(projected.value))
      return ok(projected.value);
  } catch {
    return err({ kind: "unsafe-cloud-person" });
  }
  return err({ kind: "unsafe-cloud-person" });
}

function isMirrorSafePayload(value: unknown): value is MirrorSafePayload {
  assertNoVoiceprintFields(value);
  return isJsonObject(value);
}

export function toMirrorSafePayload(
  payload: unknown,
): Result<MirrorSafePayload, { readonly kind: "unsafe-mirror-payload" }> {
  try {
    if (isMirrorSafePayload(payload)) {
      const snapshot: unknown = JSON.parse(JSON.stringify(payload));
      if (isMirrorSafePayload(snapshot)) return ok(snapshot);
    }
  } catch {
    return err({ kind: "unsafe-mirror-payload" });
  }
  return err({ kind: "unsafe-mirror-payload" });
}

function checkName(name: string): void {
  const normalized = name.toLowerCase().replace(/[_\s-]/g, "");
  if (
    normalized.includes("voiceprint") ||
    normalized.includes("embedding") ||
    normalized === "vector" ||
    normalized === "vectorjson"
  )
    throw new TypeError("Local-only voiceprint field");
}

function inspectFragments(
  text: string,
  visit: (decoded: string) => void,
): void {
  function inspectPrefix(prefix: string, isKey: boolean): void {
    const decoded: unknown = JSON.parse(prefix + '"');
    if (typeof decoded !== "string") return;
    if (isKey) checkName(decoded);
    visit(decoded);
  }

  let opening: number | undefined;
  const tokens =
    /\\(?:["\\/bfnrt]|u[\da-fA-F]{4})|\\|"(?=(\s*:)?)|[^\x20-\uffff]/g;
  for (const token of text.matchAll(tokens)) {
    if (token[0].length > 1) continue;
    if (opening !== undefined)
      inspectPrefix(text.slice(opening, token.index), Boolean(token[1]));
    opening = token[0] === '"' ? token.index : undefined;
  }
  if (opening !== undefined && opening + 1 < text.length)
    inspectPrefix(text.slice(opening), false);
}

export function assertNoVoiceprintFields(payload: unknown): void {
  const path = new Set<object>();
  function visit(value: unknown, depth: number): void {
    if (depth > 128) throw new TypeError("Payload exceeds inspection depth");
    if (typeof value === "string") {
      const first = value.trimStart()[0];
      if (first !== "{" && first !== "[" && value.includes('"') === false)
        return;
      try {
        JSON.parse(value);
      } catch {
        inspectFragments(value, (decoded) => visit(decoded, depth + 1));
        return;
      }
      let level = depth + 1;
      for (const match of value.matchAll(
        /"(?:\\.|[^"\\])*"(\s*:)?|[{}[\]]/gs,
      )) {
        const token = match[0];
        if (level > 128)
          throw new TypeError("Payload exceeds inspection depth");
        if (token === "{" || token === "[") level++;
        else if (token === "}" || token === "]") level--;
        else {
          const key = match[1];
          const decoded: unknown = JSON.parse(
            key ? token.slice(0, -key.length) : token,
          );
          if (typeof decoded === "string" && key) checkName(decoded);
          visit(decoded, level);
        }
      }
      return;
    }
    if (value === null || typeof value !== "object") return;
    if (path.has(value)) throw new TypeError("Cyclic payload");
    path.add(value);
    if (value instanceof Map) {
      for (const [key, item] of value) {
        if (typeof key === "string") checkName(key);
        visit(key, depth + 1);
        visit(item, depth + 1);
      }
    }
    if (value instanceof Set) for (const item of value) visit(item, depth + 1);
    for (const key of Reflect.ownKeys(value)) {
      checkName(typeof key === "symbol" ? (key.description ?? "") : key);
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor || !("value" in descriptor))
        throw new TypeError("Cannot inspect dynamic field");
      visit(descriptor.value, depth + 1);
    }
    path.delete(value);
  }
  visit(payload, 0);
}

export function serializeCloudSafePayload(payload: unknown): string {
  assertNoVoiceprintFields(payload);
  const json = JSON.stringify(payload);
  if (json === undefined) throw new TypeError("Payload is not JSON");
  assertNoVoiceprintFields(json);
  return json;
}
