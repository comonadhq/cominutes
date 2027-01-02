import { expect, test } from "bun:test";
import { createBunSqliteAdapter } from "../../runtime/src/bun-sqlite";
import {
  PEOPLE_VOICEPRINTS_SCHEMA_STATEMENTS,
  applyVoiceprintOp,
  cosineSimilarity,
  createPeopleDirectoryRepository,
  matchVoiceprintCluster,
  mergeVoiceprintStates,
  parseHlcStamp,
  parsePersonAlias,
  parsePersonId,
  parsePersonRecord,
  parseSpeakerAssignment,
  parseVoiceprintEmbedding,
  serializeCloudSafePayload,
  type PersonRecord,
  type Result,
  type SpeakerAssignment,
  type VoiceprintEmbedding,
  type VoiceprintReplicaState,
  type VoiceprintSyncOp,
  validateVoiceprintVector,
} from "../src/index";

function valid<T>(result: Result<T, unknown>): T {
  if (result.ok) return result.value;
  throw new Error(JSON.stringify(result.error));
}

const nested = JSON.stringify({
  outer: JSON.stringify({ voiceprint: [1, 0], note: "hi" }),
});
test.each([
  nested,
  JSON.stringify({ outer: nested }),
  JSON.stringify({ outer: '{"\\u0076oiceprint":[1,0],"note":"hi"}' }),
  JSON.stringify({ outer: JSON.stringify({ voiceprint: "sample" }) }),
])("I4.2 blocks every truncation after the nested key in %s", (full) => {
  const start = full.indexOf(":", full.indexOf("oiceprint")) + 1;
  for (let end = start; end <= full.length; end++) {
    const field = full.slice(0, end);
    expect(() => serializeCloudSafePayload({ field }), "offset " + end).toThrow(
      "Local-only voiceprint field",
    );
  }
});

test("I4.2 inspects nested keys before broken escapes", () => {
  for (const suffix of ["\\u00", "\\u00xz", "\\q"]) {
    const field = nested.slice(0, nested.indexOf("]") + 1) + suffix;
    expect(() => serializeCloudSafePayload({ field })).toThrow(
      "Local-only voiceprint field",
    );
  }
});

test("I4.2 permits truncated prose without a forbidden key", () => {
  for (const suffix of ["", "\\", "\\u00", "\\u00xz", "\\q"]) {
    const prose = {
      field: '{"outer"\n: "A \\"voiceprint\\" stays local' + suffix,
    };
    expect(serializeCloudSafePayload(prose)).toBe(JSON.stringify(prose));
  }
});

const personId = valid(parsePersonId("person-1"));
const person: PersonRecord = {
  personId,
  displayName: "Speaker One",
  status: "Active",
  createdAtMs: 1,
  updatedAtMs: 1,
  voiceprintTombstone: null,
};
const alias = {
  personId,
  aliasId: "alias-1",
  aliasName: "One",
  normalizedAlias: "one",
  createdAtMs: 1,
};
const assignment: SpeakerAssignment = {
  personId,
  recordingId: "recording",
  trackRole: "local_mic",
  speakerClusterId: "cluster",
  displayLabel: "Speaker One",
  source: "confirmed",
  confidence: 1,
  assignedAtMs: 2,
};
const blank =
  "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";

test("directory parsers reject blank fields, extra keys and inconsistent states", () => {
  expect(valid(parsePersonRecord(person))).toEqual(person);
  expect(valid(parsePersonAlias(alias))).toEqual(alias);
  expect(valid(parseSpeakerAssignment(assignment))).toEqual(assignment);
  expect(parsePersonId(blank).ok).toBe(false);
  expect(parsePersonRecord({ ...person, displayName: blank }).ok).toBe(false);
  expect(parsePersonRecord({ ...person, status: "Anonymised" }).ok).toBe(false);
  expect(parsePersonRecord({ ...person, updatedAtMs: 0 }).ok).toBe(false);
  expect(parsePersonAlias({ ...alias, aliasName: blank }).ok).toBe(false);
  expect(parsePersonAlias({ ...alias, normalizedAlias: "two" }).ok).toBe(false);
  expect(
    parseSpeakerAssignment({ ...assignment, speakerClusterId: blank }).ok,
  ).toBe(false);
  expect(parseSpeakerAssignment({ ...assignment, confidence: NaN }).ok).toBe(
    false,
  );
  expect(parseSpeakerAssignment({ ...assignment, extra: true }).ok).toBe(false);
});

function stamp(wallMs: number, counter = 0, device = "a") {
  return valid(
    parseHlcStamp({ wallMs, counter, deviceId: "dev_" + device.repeat(32) }),
  );
}
function sample(id: string, wallMs = 1): VoiceprintEmbedding {
  return {
    embeddingId: id,
    personId,
    recordingId: "recording",
    segmentId: id,
    modelId: "model",
    dimension: 2,
    vector: [1, 0],
    confirmed: true,
    hlc: stamp(wallMs),
    createdAtMs: wallMs,
  };
}
function add(embedding: VoiceprintEmbedding): VoiceprintSyncOp {
  return { kind: "AddVoiceprintEmbedding", embedding };
}
function forget(
  wallMs: number,
  mode: "keep_names" | "anonymise" = "keep_names",
): VoiceprintSyncOp {
  return { kind: "DeleteVoiceprints", personId, hlc: stamp(wallMs), mode };
}
const initial: VoiceprintReplicaState = {
  people: [person],
  aliases: [alias],
  speakerAssignments: [assignment],
  embeddings: [],
};
function replay(...ops: readonly VoiceprintSyncOp[]) {
  return ops.reduce(applyVoiceprintOp, initial);
}
function* permutations<T>(items: readonly T[]): Generator<T[]> {
  if (items.length === 0) yield [];
  for (const [index, item] of items.entries()) {
    for (const rest of permutations(items.filter((_, i) => i !== index)))
      yield [item, ...rest];
  }
}

test("replica merge is associative, commutative and idempotent across tied and duplicated operations", () => {
  const ops = [
    add(sample("a")),
    add(sample("a", 3)),
    add({ ...sample("a", 3), vector: [0, 1] }),
    forget(1),
    forget(1, "anonymise"),
    forget(2),
    add(sample("b", 2)),
  ];
  const merge = mergeVoiceprintStates;
  const replicas = [initial, ...ops.map((op) => replay(op)), replay(...ops)];
  for (const a of replicas) {
    expect(merge(a, a)).toEqual(a);
    for (const b of replicas) {
      expect(merge(a, b)).toEqual(merge(b, a));
      for (const c of replicas)
        expect(merge(merge(a, b), c)).toEqual(merge(a, merge(b, c)));
    }
  }
});
test("keep_names absorbs earlier and equal additions and permits only later re-enrolment", () => {
  const first = add(sample("a"));
  const fresh = sample("b", 3);
  for (const ops of permutations([
    first,
    first,
    add(sample("c", 2)),
    forget(2),
    add(fresh),
  ])) {
    const state = replay(...ops);
    expect(state.embeddings).toEqual([fresh]);
    expect(state.aliases).toEqual([alias]);
    expect(state.speakerAssignments).toEqual([assignment]);
    expect(state.people[0]?.displayName).toBe("Speaker One");
  }
  expect(parseVoiceprintEmbedding({ ...fresh, vector: [0, 0] }).ok).toBe(false);
  expect(
    parseVoiceprintEmbedding({ ...fresh, hlc: { ...stamp(1), counter: -1 } })
      .ok,
  ).toBe(false);
});
test("anonymisation is permanent for that person even after a later keep_names delete", () => {
  for (const ops of permutations([
    add(sample("a")),
    forget(1),
    forget(1, "anonymise"),
    forget(2),
    add(sample("b", 3)),
  ])) {
    expect(replay(...ops)).toEqual({
      people: [
        {
          ...person,
          status: "Anonymised",
          displayName: "Anonymous Speaker",
          voiceprintTombstone: { hlc: stamp(2), mode: "anonymise" },
        },
      ],
      aliases: [],
      speakerAssignments: [
        { ...assignment, displayLabel: "Anonymous Speaker" },
      ],
      embeddings: [],
    });
  }
});

test("vector checks reject malformed samples and keep cosine finite at extreme scales", () => {
  for (const vector of [
    [],
    [NaN],
    [Infinity],
    [-Infinity],
    [0, 0],
    Array<number>(2),
  ]) {
    expect(validateVoiceprintVector(vector).ok).toBe(false);
  }
  expect(validateVoiceprintVector([1, 0], 3).ok).toBe(false);
  expect(cosineSimilarity([1, 0], [1])).toBeUndefined();
  expect(cosineSimilarity([1, 0], [-1, 0])).toBe(-1);
  expect(cosineSimilarity([1, 0], [0, 1])).toBe(0);
  expect(cosineSimilarity([Number.MAX_VALUE, 0], [Number.MIN_VALUE, 0])).toBe(
    1,
  );
});

const candidate = sample("first");
const second = sample("second");
const query = {
  vector: [1, 0],
  modelId: "model",
  dimension: 2,
  people: [person],
  embeddings: [candidate, second],
};
test("only distinct confirmed samples count, zero and one at 1.0 require confirmation", () => {
  const unconfirmed = { ...candidate, confirmed: false };
  const reference = {
    personId,
    modelId: "model",
    dimension: 2,
    hlc: stamp(1),
    vector: [1, 0],
  };
  expect(
    matchVoiceprintCluster({ ...query, embeddings: [unconfirmed] }).kind,
  ).toBe("no_match");
  for (const embeddings of [
    [],
    [candidate, candidate, { ...second, confirmed: false }],
    [candidate, { ...second, segmentId: "first" }],
  ]) {
    expect(
      matchVoiceprintCluster({ ...query, embeddings, references: [reference] }),
    ).toEqual({
      kind: "suggest",
      personId,
      score: 1,
      confirmedSampleCount: embeddings.length === 0 ? 0 : 1,
      reason: "insufficient-confirmed-samples",
    });
  }
  expect(matchVoiceprintCluster(query)).toEqual({
    kind: "auto_label",
    personId,
    score: 1,
    confirmedSampleCount: 2,
  });
  expect(
    matchVoiceprintCluster({
      ...query,
      people: replay(forget(1)).people,
      references: [reference],
    }).kind,
  ).toBe("no_match");
  expect(
    matchVoiceprintCluster({
      ...query,
      people: replay(forget(1, "anonymise")).people,
      embeddings: [sample("a", 3)],
    }).kind,
  ).toBe("no_match");
});
test("matching enforces thresholds, centroid, model, dimension and margin", () => {
  function unit(score: number) {
    return [score, Math.sqrt(1 - score * score)];
  }
  for (const [score, kind] of [
    [0.71, "no_match"],
    [0.72, "suggest"],
    [0.849, "suggest"],
    [0.85, "auto_label"],
  ] as const) {
    expect(matchVoiceprintCluster({ ...query, vector: unit(score) }).kind).toBe(
      kind,
    );
  }
  const other = valid(parsePersonId("person-2"));
  for (const score of [1, 0.96, 0.95, 0.94]) {
    const competitor = {
      ...sample("third"),
      personId: other,
      vector: unit(score),
    };
    const result = matchVoiceprintCluster({
      ...query,
      people: [person, { ...person, personId: other }],
      embeddings: [competitor, ...query.embeddings],
    });
    expect(result.kind).toBe(score > 0.95 ? "suggest" : "auto_label");
  }
  expect(
    matchVoiceprintCluster({
      ...query,
      embeddings: [
        { ...candidate, vector: [1, 1] },
        { ...second, vector: [1, -1] },
      ],
    }).kind,
  ).toBe("auto_label");
  expect(
    matchVoiceprintCluster({
      ...query,
      embeddings: [
        { ...candidate, modelId: "foreign" },
        { ...second, dimension: 3, vector: [1, 0, 0] },
      ],
    }).kind,
  ).toBe("no_match");
  for (const thresholds of [
    { minConfirmedSamplesForAutoLabel: 1 },
    { minConfirmedSamplesForAutoLabel: 2.1 },
    { suggestThreshold: 0 },
    { suggestThreshold: 0.9 },
    { autoLabelThreshold: Infinity },
    { minMargin: NaN },
    { minMargin: 0 },
  ]) {
    expect(matchVoiceprintCluster({ ...query, thresholds }).kind).toBe(
      "invalid_input",
    );
  }
  expect(matchVoiceprintCluster({ ...query, dimension: 1 }).kind).toBe(
    "invalid_input",
  );
});

test("SQLite refuses partial tombstones, blank strings, invalid vectors and obsolete writes", async () => {
  const sql = createBunSqliteAdapter(":memory:");
  try {
    for (const s of PEOPLE_VOICEPRINTS_SCHEMA_STATEMENTS)
      valid(await sql.exec(s));
    const insert =
      "INSERT INTO people(person_id,display_name,status,created_at_ms,updated_at_ms) VALUES (?,?,'Active',1,1)";
    expect((await sql.run(insert, [personId, blank])).ok).toBe(false);
    expect((await sql.run(insert, [blank, "Name"])).ok).toBe(false);
    valid(await sql.run(insert, [personId, "Name"]));
    expect(
      (await sql.run("UPDATE people SET voiceprint_tombstone_hlc_counter=1"))
        .ok,
    ).toBe(false);
    expect((await sql.run("UPDATE people SET status='Anonymised'")).ok).toBe(
      false,
    );
    expect(
      (
        await sql.run("INSERT INTO person_aliases VALUES ('a',?,?,'one',1)", [
          personId,
          blank,
        ])
      ).ok,
    ).toBe(false);
    const clock = stamp(4, 1, "b");
    valid(
      await sql.run(
        "UPDATE people SET voiceprint_tombstone_hlc_wall_ms=4,voiceprint_tombstone_hlc_counter=1,voiceprint_tombstone_hlc_device_id=?,voiceprint_tombstone_mode='keep_names'",
        [clock.deviceId],
      ),
    );
    const write = (id: string, hlc = clock, json = "[1,0]") =>
      sql.run(
        "INSERT INTO voiceprint_embeddings VALUES (?,?,'r','s','m',2,?,1,?,?,?,1)",
        [id, personId, json, hlc.wallMs, hlc.counter, hlc.deviceId],
      );
    for (const hlc of [clock, stamp(3, 9), stamp(4, 0, "c"), stamp(4, 1, "a")])
      expect((await write("stale", hlc)).ok).toBe(false);
    for (const json of ["{", "{}", "[1]", "[0,0]", '[1,"x"]'])
      expect((await write("bad", stamp(5), json)).ok).toBe(false);
    valid(await write("next", stamp(4, 1, "c")));
    expect(
      (await sql.run("UPDATE voiceprint_embeddings SET hlc_counter=0")).ok,
    ).toBe(false);
    valid(
      await sql.run("UPDATE people SET voiceprint_tombstone_hlc_counter=2"),
    );
    expect(
      valid(await sql.all("SELECT embedding_id FROM voiceprint_embeddings")),
    ).toEqual([]);
    valid(await write("newer", stamp(5)));
    valid(
      await sql.run(
        "UPDATE people SET status='Anonymised',display_name='Anonymous Speaker',voiceprint_tombstone_mode='anonymise'",
      ),
    );
    expect((await write("later", stamp(9))).ok).toBe(false);
    expect(
      valid(await sql.all("SELECT embedding_id FROM voiceprint_embeddings")),
    ).toEqual([]);
  } finally {
    sql.close();
  }
});

async function openDirectory() {
  const sql = createBunSqliteAdapter(":memory:");
  const repo = createPeopleDirectoryRepository(sql);
  valid(await repo.initialize());
  valid(
    await repo.createPerson({
      personId,
      displayName: "Speaker One",
      createdAtMs: 1,
    }),
  );
  valid(await repo.saveAlias(alias));
  valid(await repo.saveSpeakerAssignment(assignment));
  return { repo, sql };
}

test("repository creates, updates and removes directory entries and rejects malformed reads", async () => {
  const { repo, sql } = await openDirectory();
  try {
    expect(valid(await repo.getPerson(personId))).toEqual(person);
    valid(await repo.renamePerson(personId, "New", 5));
    expect(valid(await repo.listPeople())).toEqual([
      { ...person, displayName: "New", updatedAtMs: 5 },
    ]);
    expect((await repo.renamePerson(personId, blank, 6)).ok).toBe(false);
    expect(
      (await repo.saveAlias({ ...alias, aliasId: "a2", aliasName: "ONE" })).ok,
    ).toBe(false);
    valid(
      await repo.saveAlias({
        ...alias,
        aliasName: "One!",
        normalizedAlias: "one!",
      }),
    );
    expect(valid(await repo.listAliases(personId))[0]?.aliasName).toBe("One!");
    valid(await repo.deleteAlias(alias.aliasId));
    expect(valid(await repo.listAliases(personId))).toEqual([]);
    valid(await repo.saveSpeakerAssignment({ ...assignment, confidence: 0.5 }));
    expect(valid(await repo.listSpeakerAssignments("recording"))).toEqual([
      { ...assignment, confidence: 0.5 },
    ]);
    valid(await repo.deleteSpeakerAssignment(assignment));
    expect(valid(await repo.listSpeakerAssignments("recording"))).toEqual([]);
    valid(await sql.exec("ALTER TABLE people ADD COLUMN unexpected TEXT"));
    expect((await repo.getPerson(personId)).ok).toBe(false);
    expect((await repo.listPeople()).ok).toBe(false);
  } finally {
    sql.close();
  }
});

test("SQLite and replicas converge for stale, re-enrolled, repeated and concurrent operations", async () => {
  const old = add(sample("old", 1)),
    fresh = add(sample("new", 4));
  for (const mode of ["keep_names", "anonymise"] as const) {
    for (const ops of permutations([old, forget(2), forget(2, mode), fresh])) {
      const { repo, sql } = await openDirectory();
      try {
        for (const op of [...ops, old, fresh])
          valid(await repo.applyVoiceprintSyncOp(op));
        expect({
          people: valid(await repo.listPeople()),
          aliases: valid(await repo.listAliases(personId)),
          speakerAssignments: valid(
            await repo.listSpeakerAssignments("recording"),
          ),
          embeddings: valid(await repo.listEmbeddings(personId)),
        }).toEqual(replay(...ops));
      } finally {
        sql.close();
      }
    }
  }
});

test("failed label scrubbing rolls back the tombstone, aliases and embeddings atomically", async () => {
  const { repo, sql } = await openDirectory();
  try {
    valid(await repo.applyVoiceprintSyncOp(add(candidate)));
    valid(
      await sql.exec(
        "CREATE TRIGGER stop_label BEFORE UPDATE ON speaker_assignments BEGIN SELECT RAISE(ABORT,'stop'); END;",
      ),
    );
    expect((await repo.deletePerson(personId, stamp(2))).ok).toBe(false);
    expect(valid(await repo.getPerson(personId))).toEqual(person);
    expect(valid(await repo.listEmbeddings(personId))).toEqual([candidate]);
    expect(valid(await repo.listAliases(personId))).toEqual([alias]);
    valid(await sql.exec("DROP TRIGGER stop_label"));
    valid(await repo.deletePerson(personId, stamp(2)));
    expect((await repo.saveAlias(alias)).ok).toBe(false);
    expect((await repo.saveSpeakerAssignment(assignment)).ok).toBe(false);
    expect((await repo.renamePerson(personId, "New", 4)).ok).toBe(false);
    expect(
      (
        await repo.createPerson({
          personId,
          displayName: "New",
          createdAtMs: 3,
        })
      ).ok,
    ).toBe(false);
    const next = valid(parsePersonId("new-id"));
    valid(
      await repo.createPerson({
        personId: next,
        displayName: "New",
        createdAtMs: 3,
      }),
    );
    valid(
      await repo.applyVoiceprintSyncOp(add({ ...candidate, personId: next })),
    );
    expect(valid(await repo.listEmbeddings(next))).toEqual([
      { ...candidate, personId: next },
    ]);
  } finally {
    sql.close();
  }
});

test("HLC counter and device order decide re-enrolment independently for each person", async () => {
  const { repo, sql } = await openDirectory();
  try {
    const other = valid(parsePersonId("person-2"));
    const otherPerson = { ...person, personId: other };
    const unrelated = { ...sample("remote"), personId: other };
    const later = { ...sample("local"), hlc: stamp(1, 2, "c") };
    valid(
      await repo.createPerson({
        personId: other,
        displayName: otherPerson.displayName,
        createdAtMs: 1,
      }),
    );
    const ops: VoiceprintSyncOp[] = [
      add(unrelated),
      add({ ...sample("old"), hlc: stamp(1, 1, "f") }),
      {
        kind: "DeleteVoiceprints",
        personId,
        mode: "keep_names",
        hlc: stamp(1, 2, "b"),
      },
      add(later),
      add({ ...sample("local"), confirmed: false }),
      add({ ...sample("late-delivery"), hlc: stamp(1, 2, "a") }),
    ];
    const state = ops.reduce<VoiceprintReplicaState>(applyVoiceprintOp, {
      ...initial,
      people: [person, otherPerson],
    });
    for (const op of ops) valid(await repo.applyVoiceprintSyncOp(op));
    expect(state.embeddings).toEqual([later, unrelated]);
    expect(valid(await repo.listEmbeddings(personId))).toEqual([later]);
    expect(valid(await repo.listEmbeddings(other))).toEqual([unrelated]);
    valid(await repo.applyVoiceprintSyncOp(forget(3, "anonymise")));
    expect(valid(await repo.listEmbeddings(other))).toEqual([unrelated]);
    expect(valid(await repo.listEmbeddings(personId))).toEqual([]);
    expect(
      (await repo.applyVoiceprintSyncOp(add({ ...candidate, dimension: 3 })))
        .ok,
    ).toBe(false);
  } finally {
    sql.close();
  }
});

test("keep_names leaves zero embeddings after replay and keeps names across repository reopens", async () => {
  const { repo, sql } = await openDirectory();
  try {
    const ops = [
      add(candidate),
      add({ ...second, confirmed: false }),
      forget(1),
      add(candidate),
      forget(1),
    ];
    for (const op of ops) valid(await repo.applyVoiceprintSyncOp(op));
    const reopened = createPeopleDirectoryRepository(sql);
    valid(await reopened.initialize());
    expect(valid(await reopened.listEmbeddings(personId))).toEqual([]);
    expect(valid(await reopened.listAliases(personId))).toEqual([alias]);
    expect(valid(await reopened.listSpeakerAssignments("recording"))).toEqual([
      assignment,
    ]);
    expect(valid(await reopened.getPerson(personId))).toEqual({
      ...person,
      voiceprintTombstone: { mode: "keep_names", hlc: stamp(1) },
    });
    expect(replay(...ops).embeddings).toEqual([]);
  } finally {
    sql.close();
  }
});

test("early deletes survive all person and sample arrival orders in replicas and SQLite", async () => {
  const empty: VoiceprintReplicaState = {
    people: [],
    aliases: [],
    speakerAssignments: [],
    embeddings: [],
  };
  for (const mode of ["anonymise", "keep_names"] as const) {
    const deletion = forget(4, mode);
    const early = applyVoiceprintOp(empty, deletion);
    const expected = applyVoiceprintOp(
      { ...empty, people: [person] },
      deletion,
    );
    expect(
      mergeVoiceprintStates(early, {
        ...empty,
        people: [person],
        embeddings: [candidate],
      }),
    ).toEqual(expected);
    const fresh = sample("fresh", 5);
    for (const events of permutations([
      "create" as const,
      deletion,
      add(candidate),
      add(fresh),
    ])) {
      const sql = createBunSqliteAdapter(":memory:");
      try {
        let state = empty;
        const repo = createPeopleDirectoryRepository(sql);
        valid(await repo.initialize());
        for (const event of events) {
          if (event === "create") {
            state = mergeVoiceprintStates(state, {
              ...empty,
              people: [person],
            });
            const reopened = createPeopleDirectoryRepository(sql);
            valid(await reopened.initialize());
            expect(valid(await reopened.listPeople())).toEqual([]);
            valid(
              await reopened.createPerson({
                personId,
                displayName: person.displayName,
                createdAtMs: 1,
              }),
            );
          } else {
            state = applyVoiceprintOp(state, event);
            valid(await repo.applyVoiceprintSyncOp(event));
          }
        }
        const embeddings = mode === "anonymise" ? [] : [fresh];
        expect(state).toEqual({ ...expected, embeddings });
        expect(valid(await repo.listPeople())).toEqual(expected.people);
        expect(valid(await repo.listEmbeddings(personId))).toEqual(embeddings);
      } finally {
        sql.close();
      }
    }
  }
});

test("queued operations capture clocks and vectors before the transaction", async () => {
  const { repo, sql } = await openDirectory();
  try {
    const hlc = { ...stamp(3) };
    const vector = [1, 0];
    const embedding = { ...sample("queued", 3), hlc, vector };
    const queued = repo.applyVoiceprintSyncOp(add(embedding));
    hlc.wallMs = 9;
    vector[0] = 42;
    embedding.confirmed = false;
    valid(await queued);
    const saved = valid(await repo.listEmbeddings(personId));
    const clock = { ...stamp(5) };
    const deletion = repo.applyVoiceprintSyncOp({
      kind: "DeleteVoiceprints",
      personId,
      mode: "keep_names",
      hlc: clock,
    });
    clock.wallMs = 1;
    valid(await deletion);
    expect(
      valid(await repo.getPerson(personId))?.voiceprintTombstone?.hlc,
    ).toEqual(stamp(5));
    expect(saved).toEqual([sample("queued", 3)]);
    expect(valid(await repo.listEmbeddings(personId))).toEqual([]);
  } finally {
    sql.close();
  }
});

test("replica snapshots and parsed samples own all nested values", () => {
  const hlc = { ...stamp(3) };
  const vector = [1, 0];
  const embedding = { ...sample("owned", 3), hlc, vector };
  const p = { ...person },
    a = { ...alias },
    label = { ...assignment };
  const snapshot = applyVoiceprintOp(
    { people: [p], aliases: [a], speakerAssignments: [label], embeddings: [] },
    add(embedding),
  );
  const parsed = valid(parseVoiceprintEmbedding(embedding));
  const validated = valid(validateVoiceprintVector(vector));
  const deletion = { ...stamp(2) };
  const next = applyVoiceprintOp(snapshot, {
    kind: "DeleteVoiceprints",
    hlc: deletion,
    mode: "keep_names",
    personId,
  });
  p.displayName = "Changed";
  a.aliasName = "Changed";
  label.displayLabel = "Changed";
  embedding.confirmed = false;
  vector[0] = 42;
  hlc.wallMs = 0;
  deletion.wallMs = 9;
  expect(snapshot).toEqual({ ...initial, embeddings: [sample("owned", 3)] });
  expect(parsed).toEqual(sample("owned", 3));
  expect(validated).toEqual([1, 0]);
  expect(next.people[0]?.voiceprintTombstone?.hlc).toEqual(stamp(2));
  expect(next.embeddings[0]?.vector).not.toBe(snapshot.embeddings[0]?.vector);
});

test("a newer unconfirmed revision removes the old sample from matching", () => {
  const revised = { ...candidate, hlc: stamp(2), confirmed: false };
  for (const embeddings of permutations([candidate, second, revised])) {
    expect(matchVoiceprintCluster({ ...query, embeddings })).toEqual({
      kind: "suggest",
      personId,
      score: 1,
      confirmedSampleCount: 1,
      reason: "insufficient-confirmed-samples",
    });
  }
});

test("global embedding IDs converge across owners, clock ties and owner deletions", async () => {
  const other = valid(parsePersonId("person-2"));
  const people = [person, { ...person, personId: other }];
  const base = { ...initial, people };
  const tied = { ...candidate, personId: other, confirmed: false };
  const later = sample("first", 3);
  const deletion: VoiceprintSyncOp = {
    kind: "DeleteVoiceprints",
    personId: other,
    hlc: stamp(2),
    mode: "anonymise",
  };
  for (const [ops, winner] of [
    [[add(candidate), add(tied)], tied],
    [[add(candidate), add(tied), add(later)], later],
    [[add(candidate), add(tied), deletion], candidate],
  ] as const) {
    for (const order of permutations<VoiceprintSyncOp>(ops)) {
      const { repo, sql } = await openDirectory();
      try {
        valid(
          await repo.createPerson({
            personId: other,
            displayName: "Speaker One",
            createdAtMs: 1,
          }),
        );
        const state = order.reduce<VoiceprintReplicaState>(
          applyVoiceprintOp,
          base,
        );
        expect(state.embeddings).toEqual([winner]);
        const replicas = order.map((op) => applyVoiceprintOp(base, op));
        expect(
          replicas.reduceRight((a, b) => mergeVoiceprintStates(a, b)),
        ).toEqual(state);
        expect(mergeVoiceprintStates(state, state)).toEqual(state);
        for (const op of [...order, ...order])
          valid(await repo.applyVoiceprintSyncOp(op));
        expect([
          ...valid(await repo.listEmbeddings(personId)),
          ...valid(await repo.listEmbeddings(other)),
        ]).toEqual([winner]);
      } finally {
        sql.close();
      }
    }
  }
});

test("matching the same embedding ID ignores an owner removed by a tombstone", () => {
  const other = valid(parsePersonId("person-2"));
  const survivor = { ...candidate, personId: other };
  const people = [...replay(forget(4)).people, { ...person, personId: other }];
  const embeddings = [survivor, sample("first", 3)];
  expect(matchVoiceprintCluster({ ...query, people, embeddings })).toEqual({
    kind: "suggest",
    personId: other,
    score: 1,
    confirmedSampleCount: 1,
    reason: "insufficient-confirmed-samples",
  });
});

test("SQLite rejects NUL suffixes in JSON, device IDs and directory text", async () => {
  const { repo, sql } = await openDirectory();
  try {
    valid(await repo.applyVoiceprintSyncOp(add(sample("valid", 3))));
    valid(await repo.applyVoiceprintSyncOp(forget(1)));
    for (const [table, columns] of [
      [
        "voiceprint_embeddings",
        [
          "hlc_device_id",
          "vector_json",
          "embedding_id",
          "model_id",
          "recording_id",
          "segment_id",
        ],
      ],
      ["people", ["display_name", "voiceprint_tombstone_hlc_device_id"]],
      ["person_aliases", ["alias_id", "alias_name", "normalized_alias"]],
      [
        "speaker_assignments",
        ["speaker_cluster_id", "recording_id", "display_label"],
      ],
    ] as const) {
      for (const column of columns) {
        const result = await sql.run(
          "UPDATE " +
            table +
            " SET " +
            column +
            "=" +
            column +
            "||char(0)||'junk'",
        );
        expect(result.ok, column).toBe(false);
      }
    }
    expect(
      (
        await sql.run(
          "INSERT INTO people(person_id,display_name,status,created_at_ms,updated_at_ms) VALUES ('p'||char(0)||'x','Name','Active',1,1)",
        )
      ).ok,
    ).toBe(false);
    expect(valid(await repo.listEmbeddings(personId))).toEqual([
      sample("valid", 3),
    ]);
  } finally {
    sql.close();
  }
});

test("alias renames and normalized name collisions converge across replica groupings", async () => {
  const renamed = {
    ...alias,
    aliasName: "Two",
    normalizedAlias: "two",
    createdAtMs: 2,
  };
  const collision = { ...renamed, aliasId: "alias-2", createdAtMs: 3 };
  const moved = {
    ...collision,
    aliasName: "Three",
    normalizedAlias: "three",
    createdAtMs: 4,
  };
  const tie = { ...alias, aliasName: "Zero", normalizedAlias: "zero" };
  const snapshot = (value: typeof alias) => ({ ...initial, aliases: [value] });
  const merge = mergeVoiceprintStates;
  expect(merge(initial, snapshot(renamed)).aliases).toEqual([renamed]);
  expect(merge(initial, snapshot(tie)).aliases).toEqual([tie]);
  expect(merge(snapshot(renamed), snapshot(collision)).aliases).toEqual([
    collision,
  ]);
  const replicas = [
    initial,
    snapshot(renamed),
    snapshot(collision),
    snapshot(moved),
    snapshot(tie),
    replay(forget(1, "anonymise")),
  ];
  for (const a of replicas) {
    expect(merge(a, a)).toEqual(a);
    for (const b of replicas) {
      expect(merge(a, b)).toEqual(merge(b, a));
      for (const c of replicas)
        expect(merge(merge(a, b), c)).toEqual(merge(a, merge(b, c)));
    }
  }
  for (const order of permutations([
    initial,
    snapshot(renamed),
    snapshot(collision),
    snapshot(moved),
  ])) {
    const merged = order.reduce<VoiceprintReplicaState>(merge, {
      ...initial,
      aliases: [],
    });
    expect(merged.aliases).toEqual([moved, renamed]);
    const { repo, sql } = await openDirectory();
    try {
      for (const value of merged.aliases) valid(await repo.saveAlias(value));
      expect(valid(await repo.listAliases(personId))).toEqual(merged.aliases);
    } finally {
      sql.close();
    }
  }
});
