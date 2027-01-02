import type {
  CloudSafePersonPayload,
  MirrorSafePayload,
  PersonId,
  PersonStatus,
} from "../src/index";

type Person = {
  personId: PersonId;
  displayName: string;
  status: PersonStatus;
  createdAtMs: number;
  updatedAtMs: number;
};

declare const person: Person;
const source = { ...person, VOICEPRINTS: [1, 0] };
const widened: Person = source;

// @ts-expect-error A widened person has no cloud validation.
export const cloud: CloudSafePersonPayload = widened;
// @ts-expect-error A widened person has no mirror validation.
export const mirror: MirrorSafePayload = widened;
