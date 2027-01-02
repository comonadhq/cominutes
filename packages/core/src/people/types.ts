import { Schema } from "effect";
import { TRACK_ROLES } from "../db/schema";
import {
  NonEmptyTrimmedStringSchema as Text,
  NonNegativeSafeIntSchema as Millis,
} from "../queue/types";
import { err, ok, type Result } from "../result";
import { parseHlcStamp, type HlcStamp } from "../sync/hlc";

export type DirectoryParseError = {
  readonly kind: "invalid-directory-value";
  readonly field: string;
};

export function parser<S extends Schema.ConstraintDecoder<unknown>>(
  schema: S,
  field: string,
  snapshot: (value: S["Type"]) => S["Type"] = (value) => value,
) {
  const decode = Schema.decodeUnknownOption(schema, {
    onExcessProperty: "error",
  });
  return (value: unknown): Result<S["Type"], DirectoryParseError> => {
    const parsed = decode(value);
    return parsed._tag === "Some"
      ? ok(snapshot(parsed.value))
      : err({ kind: "invalid-directory-value", field });
  };
}

export const PersonIdSchema = Text.pipe(Schema.brand("PersonId"));
export type PersonId = typeof PersonIdSchema.Type;
export const parsePersonId = parser(PersonIdSchema, "personId");

export const HlcSchema = Schema.declare(
  (value): value is HlcStamp =>
    parseHlcStamp(value).ok &&
    typeof value === "object" &&
    value !== null &&
    Object.keys(value).length === 3,
);
export const ANONYMOUS_SPEAKER = "Anonymous Speaker";
const personFields = {
  personId: PersonIdSchema,
  createdAtMs: Millis,
  updatedAtMs: Millis,
};
const PersonSchema = Schema.Union([
  Schema.Struct({
    ...personFields,
    status: Schema.Literal("Active"),
    displayName: Text,
    voiceprintTombstone: Schema.NullOr(
      Schema.Struct({ hlc: HlcSchema, mode: Schema.Literal("keep_names") }),
    ),
  }),
  Schema.Struct({
    ...personFields,
    status: Schema.Literal("Anonymised"),
    displayName: Schema.Literal(ANONYMOUS_SPEAKER),
    voiceprintTombstone: Schema.Struct({
      hlc: HlcSchema,
      mode: Schema.Literal("anonymise"),
    }),
  }),
]).pipe(Schema.check(Schema.makeFilter((p) => p.updatedAtMs >= p.createdAtMs)));
export type PersonRecord = typeof PersonSchema.Type;
export type PersonStatus = PersonRecord["status"];
export type VoiceprintTombstone = NonNullable<
  PersonRecord["voiceprintTombstone"]
>;
export type DeleteVoiceprintsMode = VoiceprintTombstone["mode"];
export function copyPerson(p: PersonRecord): PersonRecord {
  if (p.status === "Anonymised")
    return {
      ...p,
      voiceprintTombstone: {
        mode: "anonymise",
        hlc: { ...p.voiceprintTombstone.hlc },
      },
    };
  return {
    ...p,
    voiceprintTombstone: p.voiceprintTombstone
      ? { mode: "keep_names", hlc: { ...p.voiceprintTombstone.hlc } }
      : null,
  };
}
export const parsePersonRecord = parser(PersonSchema, "person", copyPerson);
export const parsePersonStatus = parser(
  Schema.Literals(["Active", "Anonymised"]),
  "status",
);
export const DeleteVoiceprintsModeSchema = Schema.Literals([
  "keep_names",
  "anonymise",
]);
export const parseDeleteVoiceprintsMode = parser(
  DeleteVoiceprintsModeSchema,
  "mode",
);

export function normalizeAlias(name: string): string {
  return name.trim().normalize("NFC").toLowerCase();
}

const PersonAliasSchema = Schema.Struct({
  aliasId: Text,
  personId: PersonIdSchema,
  aliasName: Text,
  normalizedAlias: Text,
  createdAtMs: Millis,
}).pipe(
  Schema.check(
    Schema.makeFilter((a) => normalizeAlias(a.aliasName) === a.normalizedAlias),
  ),
);
export type PersonAlias = typeof PersonAliasSchema.Type;
export const parsePersonAlias = parser(PersonAliasSchema, "alias");

const SourceSchema = Schema.Literals([
  "suggested",
  "confirmed",
  "auto_labeled",
]);
export type SpeakerAssignmentSource = typeof SourceSchema.Type;
export const parseSpeakerAssignmentSource = parser(SourceSchema, "source");
const AssignmentSchema = Schema.Struct({
  recordingId: Text,
  trackRole: Schema.Literals(TRACK_ROLES),
  speakerClusterId: Text,
  personId: Schema.NullOr(PersonIdSchema),
  displayLabel: Text,
  source: SourceSchema,
  confidence: Schema.Number.pipe(
    Schema.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
  ),
  assignedAtMs: Millis,
});
export type SpeakerAssignment = typeof AssignmentSchema.Type;
export const parseSpeakerAssignment = parser(AssignmentSchema, "assignment");
