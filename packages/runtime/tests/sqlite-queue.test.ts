import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_RECORDING_POLICY,
  createSqliteQueueCoordinator,
  ok,
  parseWorkerId,
  type RecordingPolicy,
  type SqlExecutor,
  type TranscriptSegment,
  type WorkerRegistration,
} from "@cominutes/core";
import { Effect } from "effect";
import {
  SecretResolutionError,
  createDefaultProviderRegistry,
  createPullWorkerRunner,
  type SecretKeyRef,
  type SecretResolver,
} from "../../worker/src/index";
import { createBunSqliteAdapter } from "../src/bun";
import { createNodeCommandRunner } from "../src/command-runner";

const SEGMENTS_SQL: readonly TranscriptSegment[] = [
  {
    segmentId: "seg-sql-0",
    recordingId: "rec-sql-1",
    trackRole: "local_mic",
    speakerLabel: "Owner",
    startMs: 0,
    endMs: 2_000,
    text: "SQLite queue persists minutes revisions across restart.",
  },
];

const MINUTES_JSON_SQL = JSON.stringify({
  summary: "Verified durable SQLite queue execution.",
  decisions: [
    {
      text: "Persist minutes revisions in SQLite.",
      citation: {
        segmentId: "seg-sql-0",
        quote: "SQLite queue persists minutes revisions across restart.",
      },
    },
  ],
  actionItems: [],
  topics: [],
  citations: [],
});

function makeLocalWorker(
  id: string,
  deviceId = "mac-studio",
): WorkerRegistration {
  const parsed = parseWorkerId(id);
  if (!parsed.ok) throw new Error("invalid worker id");
  return {
    workerId: parsed.value,
    deviceId,
    deviceClass: "desktop_apple_silicon",
    locality: "local",
    isOwnerDevice: true,
    capabilities: {
      stages: ["Transcribe", "Minutes"],
      providers: [
        {
          providerId: "local:whisper-cpp",
          locality: "local",
          stages: ["Transcribe"],
        },
        {
          providerId: "local:ollama",
          locality: "local",
          stages: ["Minutes"],
        },
      ],
    },
    leaseTtlMs: 5_000,
  };
}

function emptySecrets(): SecretResolver {
  return {
    resolveSecret(ref: SecretKeyRef) {
      return Effect.fail(
        new SecretResolutionError({
          providerId: ref.providerId,
          reason: "not-found",
        }),
      );
    },
  };
}

describe("durable SQLite QueueCoordinator E2E, concurrent polling, policy governance and SIGKILL", () => {
  test("runs PullWorkerRunner directly against SqliteQueueCoordinator with concurrent leaseNext polls, restart recovery and policy governance", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cominutes-queue-e2e-"));
    try {
      const dbPath = join(dir, "queue.sqlite");
      const w1 = makeLocalWorker("worker-mac-1", "mac-1");
      const w2 = makeLocalWorker("worker-mac-2", "mac-2");

      const sql1 = createBunSqliteAdapter(dbPath);
      const coord1 = createSqliteQueueCoordinator(sql1);
      expect((await coord1.initialize(1)).ok).toBe(true);
      expect(sql1.journalMode()).toBe("wal");

      const crossRecReject = await coord1.enqueue(
        {
          jobId: "job-bad-rec",
          recordingId: "rec-A",
          stage: "Minutes",
          policy: DEFAULT_RECORDING_POLICY,
          routing: { kind: "AnyEligible" },
          enqueuedAtMs: 1_000,
        },
        {
          stage: "Minutes",
          recordingId: "rec-B",
          segments: SEGMENTS_SQL,
        },
      );
      expect(crossRecReject.ok).toBe(false);

      const cloudPolicy: RecordingPolicy = {
        inference: { audio: "CloudAllowed", text: "CloudAllowed" },
        visibility: "LocalOnly",
      };
      expect(
        (
          await coord1.enqueue(
            {
              jobId: "job-min-sql",
              recordingId: "rec-sql-1",
              stage: "Minutes",
              policy: cloudPolicy,
              routing: { kind: "AnyEligible" },
              enqueuedAtMs: 1_000,
            },
            {
              stage: "Minutes",
              recordingId: "rec-sql-1",
              segments: SEGMENTS_SQL,
            },
          )
        ).ok,
      ).toBe(true);

      const [pollA, pollB] = await Promise.all([
        coord1.leaseNext(w1, 1_000),
        coord1.leaseNext(w2, 1_000),
      ]);
      expect(pollA.ok).toBe(true);
      expect(pollB.ok).toBe(true);
      const winners = [
        pollA.ok ? pollA.value : undefined,
        pollB.ok ? pollB.value : undefined,
      ].filter((v) => v !== undefined);
      expect(winners.length).toBe(1);
      const winner = winners[0];
      if (winner === undefined) throw new Error("expected 1 concurrent winner");

      const wrongStageCommit = await coord1.commit(
        "job-min-sql",
        winner.workerId,
        winner.epoch,
        winner.fencingToken,
        {
          providerId: "local:ollama",
          artefactLocality: "local",
          artefactRevision: 1,
        },
        {
          kind: "embed",
          stage: "Embed",
          recordingId: "rec-sql-1",
          providerId: "local:ollama",
          modelId: "nomic",
          effectiveLocality: "local",
          vectors: [{ segmentId: "seg-sql-0", vector: [0.1, 0.2] }],
        },
        1_050,
      );
      expect(wrongStageCommit.ok).toBe(false);

      const badRev5Commit = await coord1.commit(
        "job-min-sql",
        winner.workerId,
        winner.epoch,
        winner.fencingToken,
        {
          providerId: "local:ollama",
          artefactLocality: "local",
          artefactRevision: 5,
        },
        {
          kind: "minutes",
          stage: "Minutes",
          recordingId: "rec-sql-1",
          providerId: "local:ollama",
          effectiveLocality: "local",
          artefact: {
            recordingId: "rec-sql-1",
            revision: 5,
            providerId: "local:ollama",
            modelId: "qwen",
            locality: "local",
            generatedAtMs: 1_050,
            summary: "Bad rev 5",
            decisions: [],
            actionItems: [],
            topics: [],
            citations: [],
            scratchpadIncluded: false,
          },
          history: [],
        },
        1_050,
      );
      expect(badRev5Commit.ok).toBe(false);

      const badRecCommit = await coord1.commit(
        "job-min-sql",
        winner.workerId,
        winner.epoch,
        winner.fencingToken,
        {
          providerId: "local:ollama",
          artefactLocality: "local",
          artefactRevision: 1,
        },
        {
          kind: "minutes",
          stage: "Minutes",
          recordingId: "rec-sql-1",
          providerId: "local:ollama",
          effectiveLocality: "local",
          artefact: {
            recordingId: "rec-OTHER",
            revision: 1,
            providerId: "local:ollama",
            modelId: "qwen",
            locality: "local",
            generatedAtMs: 1_050,
            summary: "Bad rec",
            decisions: [],
            actionItems: [],
            topics: [],
            citations: [],
            scratchpadIncluded: false,
          },
          history: [],
        },
        1_050,
      );
      expect(badRecCommit.ok).toBe(false);

      expect(
        (
          await coord1.applyRecordingPolicy(
            "rec-sql-1",
            DEFAULT_RECORDING_POLICY,
          )
        ).ok,
      ).toBe(true);

      const cloudOnLocalOnlyCommit = await coord1.commit(
        "job-min-sql",
        winner.workerId,
        winner.epoch,
        winner.fencingToken,
        {
          providerId: "cloud:openai",
          artefactLocality: "cloud",
          artefactRevision: 1,
        },
        {
          kind: "minutes",
          stage: "Minutes",
          recordingId: "rec-sql-1",
          providerId: "cloud:openai",
          effectiveLocality: "cloud",
          artefact: {
            recordingId: "rec-sql-1",
            revision: 1,
            providerId: "cloud:openai",
            modelId: "gpt-4.1",
            locality: "cloud",
            generatedAtMs: 1_060,
            summary: "Cloud on local only",
            decisions: [],
            actionItems: [],
            topics: [],
            citations: [],
            scratchpadIncluded: false,
          },
          history: [],
        },
        1_060,
      );
      expect(cloudOnLocalOnlyCommit.ok).toBe(false);
      if (!cloudOnLocalOnlyCommit.ok) {
        expect(cloudOnLocalOnlyCommit.error.kind).toBe("policy-violation");
      }

      sql1.close();

      const sql2 = createBunSqliteAdapter(dbPath);
      const coord2 = createSqliteQueueCoordinator(sql2);
      expect((await coord2.initialize(1)).ok).toBe(true);

      const stalePolicyAfterRestart = await coord2.enqueue(
        {
          jobId: "job-stale-cloud",
          recordingId: "rec-sql-1",
          stage: "Transcribe",
          policy: cloudPolicy,
          routing: { kind: "AnyEligible" },
          enqueuedAtMs: 1_500,
        },
        {
          stage: "Transcribe",
          recordingId: "rec-sql-1",
          tracks: [{ trackRole: "local_mic", audioPath: "/vault/a.opus" }],
        },
      );
      expect(stalePolicyAfterRestart.ok).toBe(false);
      if (!stalePolicyAfterRestart.ok) {
        expect(stalePolicyAfterRestart.error.kind).toBe("stale-policy");
      }

      const advanced = await coord2.advanceEpoch();
      expect(advanced.ok && advanced.value.hubEpoch === 2).toBe(true);

      const staleEpochInput = await coord2.getAuthorizedJobInput(
        "job-min-sql",
        winner.workerId,
        1,
        1,
        1_500,
      );
      expect(staleEpochInput.ok).toBe(false);

      const registry = createDefaultProviderRegistry({
        commandRunner: async () => ({ exitCode: 0, stdout: "{}", stderr: "" }),
        httpFetcher: async () => ({
          status: 200,
          bodyText: JSON.stringify({
            message: { role: "assistant", content: MINUTES_JSON_SQL },
          }),
        }),
        secretResolver: emptySecrets(),
      });

      const runner = createPullWorkerRunner({
        worker: w1,
        coordinator: coord2,
        registry,
        nowMs: () => 2_000,
      });

      const runOutcome = await Effect.runPromise(runner.pollOnce());
      expect(runOutcome.status).toBe("committed");
      if (runOutcome.status === "committed") {
        expect(runOutcome.epoch).toBe(2);
        expect(runOutcome.artefactRevision).toBe(1);
      }

      sql2.close();

      const sql3 = createBunSqliteAdapter(dbPath);
      const coord3 = createSqliteQueueCoordinator(sql3);
      expect((await coord3.initialize(1)).ok).toBe(true);

      const history = await coord3.getMinutesHistory("rec-sql-1");
      expect(history.ok).toBe(true);
      if (history.ok) {
        expect(history.value.length).toBe(1);
        expect(history.value[0]?.revision).toBe(1);
        expect(history.value[0]?.summary).toBe(
          "Verified durable SQLite queue execution.",
        );
      }

      const persistedArt = await coord3.getArtifact("job-min-sql");
      expect(persistedArt.ok && persistedArt.value?.stage === "Minutes").toBe(
        true,
      );

      sql3.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("SQLite atomic downgrade races getAuthorizedJobInput without leaking payload after LocalOnly", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cominutes-queue-race-"));
    try {
      const dbPath = join(dir, "race.sqlite");
      const sql = createBunSqliteAdapter(dbPath);
      const coord = createSqliteQueueCoordinator(sql);
      await coord.initialize(1);

      const cloudWorkerId = parseWorkerId("worker-cloud-race");
      if (!cloudWorkerId.ok) throw new Error("bad id");
      const cloudWorker: WorkerRegistration = {
        workerId: cloudWorkerId.value,
        deviceId: "cloud-1",
        deviceClass: "cloud_api",
        locality: "cloud",
        isOwnerDevice: false,
        capabilities: {
          stages: ["Minutes"],
          providers: [
            {
              providerId: "cloud:openai",
              locality: "cloud",
              stages: ["Minutes"],
            },
          ],
        },
        leaseTtlMs: 5_000,
      };

      await coord.enqueue(
        {
          jobId: "job-race-auth",
          recordingId: "rec-sql-1",
          stage: "Minutes",
          policy: {
            inference: { audio: "LocalOnly", text: "CloudAllowed" },
            visibility: "LocalOnly",
          },
          routing: { kind: "AnyEligible" },
          enqueuedAtMs: 0,
        },
        {
          stage: "Minutes",
          recordingId: "rec-sql-1",
          segments: SEGMENTS_SQL,
        },
      );

      const lease = await coord.leaseNext(cloudWorker, 100);
      if (!lease.ok || lease.value === undefined)
        throw new Error("lease failed");

      const [downgradeRes, inputAfterRes] = await Promise.all([
        coord.applyRecordingPolicy("rec-sql-1", DEFAULT_RECORDING_POLICY),
        coord.getAuthorizedJobInput(
          "job-race-auth",
          cloudWorker.workerId,
          1,
          1,
          150,
        ),
      ]);
      expect(downgradeRes.ok).toBe(true);
      expect(inputAfterRes.ok).toBe(false);

      sql.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Node command runner escalates SIGTERM to SIGKILL when a subprocess traps SIGTERM", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cominutes-sigkill-"));
    try {
      const stateFile = join(dir, "child-state.txt");
      const runner = createNodeCommandRunner({
        defaultTimeoutMs: 5_000,
        killGraceMs: 40,
        maxOutputBytes: 64_000,
      });

      const okRes = await runner({
        executable: process.execPath,
        args: ["-e", "process.stdout.write(process.argv[1])", "$(echo safe)"],
      });
      expect(okRes.exitCode).toBe(0);
      expect(okRes.stdout).toBe("$(echo safe)");

      const script = [
        "const fs = require('node:fs');",
        "const target = process.argv[1];",
        "fs.writeFileSync(target, String(process.pid) + '\\n');",
        "process.on('SIGTERM', () => { fs.appendFileSync(target, 'trapped\\n'); });",
        "setInterval(() => {}, 1000);",
      ].join(" ");

      let timedOut = false;
      try {
        await runner({
          executable: process.execPath,
          args: ["-e", script, stateFile],
          timeoutMs: 120,
        });
      } catch {
        timedOut = true;
      }
      expect(timedOut).toBe(true);

      await new Promise((resolve) => setTimeout(resolve, 150));

      const recorded = readFileSync(stateFile, "utf8").trim().split("\n");
      const pid = Number(recorded[0]);
      expect(Number.isSafeInteger(pid) && pid > 0).toBe(true);
      expect(recorded).toContain("trapped");

      let alive = true;
      try {
        process.kill(pid, 0);
      } catch {
        alive = false;
      }
      expect(alive).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Node command runner handles subprocess stdin EPIPE without crashing the host", async () => {
    const runner = createNodeCommandRunner({
      defaultTimeoutMs: 5_000,
      killGraceMs: 40,
      maxOutputBytes: 64_000,
    });

    const largeStdin = "x".repeat(8 * 1024 * 1024);
    let caughtMessage: string | undefined;
    try {
      await runner({
        executable: process.execPath,
        args: ["-e", "process.exit(0)"],
        stdin: largeStdin,
      });
    } catch (error) {
      caughtMessage = error instanceof Error ? error.message : String(error);
    }
    expect(caughtMessage).toBe("Command stdin write failure");

    const echoRes = await runner({
      executable: process.execPath,
      args: [
        "-e",
        "let data = ''; process.stdin.on('data', (c) => { data += c; }); process.stdin.on('end', () => { process.stdout.write(data); });",
      ],
      stdin: "hello-stdin-roundtrip",
    });
    expect(echoRes).toEqual({
      exitCode: 0,
      stdout: "hello-stdin-roundtrip",
      stderr: "",
    });
  });

  test("round-trips unlabeled transcripts and unmatched voiceprints through SQLite getArtifact", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cominutes-json-roundtrip-"));
    try {
      const dbPath = join(dir, "roundtrip.sqlite");
      const sql = createBunSqliteAdapter(dbPath);
      const coord = createSqliteQueueCoordinator(sql);
      expect((await coord.initialize(1)).ok).toBe(true);

      const workerId = parseWorkerId("worker-roundtrip");
      if (!workerId.ok) throw new Error("bad id");
      const ownerWorker: WorkerRegistration = {
        workerId: workerId.value,
        deviceId: "mac-owner",
        deviceClass: "desktop_apple_silicon",
        locality: "local",
        isOwnerDevice: true,
        capabilities: {
          stages: ["Transcribe", "MatchVoiceprints"],
          providers: [
            {
              providerId: "local:whisper-cpp",
              locality: "local",
              stages: ["Transcribe"],
            },
            {
              providerId: "local:sherpa-onnx",
              locality: "local",
              stages: ["MatchVoiceprints"],
            },
          ],
        },
        leaseTtlMs: 5_000,
      };

      expect(
        (
          await coord.enqueue(
            {
              jobId: "job-unlabeled-stt",
              recordingId: "rec-rt-1",
              stage: "Transcribe",
              policy: DEFAULT_RECORDING_POLICY,
              routing: { kind: "AnyEligible" },
              enqueuedAtMs: 0,
            },
            {
              stage: "Transcribe",
              recordingId: "rec-rt-1",
              tracks: [
                { trackRole: "local_mic", audioPath: "/vault/mic.opus" },
              ],
            },
          )
        ).ok,
      ).toBe(true);

      const sttLease = await coord.leaseNext(ownerWorker, 100);
      if (!sttLease.ok || sttLease.value === undefined) {
        throw new Error("stt lease failed");
      }
      const sttCommitted = await coord.commit(
        "job-unlabeled-stt",
        ownerWorker.workerId,
        sttLease.value.epoch,
        sttLease.value.fencingToken,
        {
          providerId: "local:whisper-cpp",
          artefactLocality: "local",
          artefactRevision: 1,
        },
        {
          kind: "transcribe",
          stage: "Transcribe",
          recordingId: "rec-rt-1",
          providerId: "local:whisper-cpp",
          effectiveLocality: "local",
          output: {
            providerId: "local:whisper-cpp",
            modelId: "ggml-large-v3-turbo",
            locality: "local",
            segments: [
              {
                segmentId: "seg-unlabeled-0",
                recordingId: "rec-rt-1",
                trackRole: "local_mic",
                speakerLabel: undefined,
                startMs: 0,
                endMs: 1_500,
                text: "Unlabeled local whisper transcript.",
              },
            ],
          },
        },
        200,
      );
      expect(sttCommitted.ok).toBe(true);

      const readBackStt = await coord.getArtifact("job-unlabeled-stt");
      expect(readBackStt.ok).toBe(true);
      if (readBackStt.ok && readBackStt.value?.kind === "transcribe") {
        expect(readBackStt.value.output.segments[0]?.text).toBe(
          "Unlabeled local whisper transcript.",
        );
        expect(
          readBackStt.value.output.segments[0]?.speakerLabel,
        ).toBeUndefined();
      }

      expect(
        (
          await coord.enqueue(
            {
              jobId: "job-unmatched-vp",
              recordingId: "rec-rt-1",
              stage: "MatchVoiceprints",
              policy: DEFAULT_RECORDING_POLICY,
              routing: { kind: "AnyEligible" },
              enqueuedAtMs: 250,
            },
            {
              stage: "MatchVoiceprints",
              recordingId: "rec-rt-1",
              speakerEmbeddings: [
                {
                  speakerLabel: "speaker_0",
                  trackRole: "system_audio",
                  vector: [1, 0, 0],
                },
              ],
              enrolledVoiceprints: [
                {
                  personId: "person-owner",
                  displayName: "Owner",
                  vector: [0, 1, 0],
                },
              ],
            },
          )
        ).ok,
      ).toBe(true);

      const vpLease = await coord.leaseNext(ownerWorker, 300);
      if (!vpLease.ok || vpLease.value === undefined) {
        throw new Error("vp lease failed");
      }
      const vpCommitted = await coord.commit(
        "job-unmatched-vp",
        ownerWorker.workerId,
        vpLease.value.epoch,
        vpLease.value.fencingToken,
        {
          providerId: "local:sherpa-onnx",
          artefactLocality: "local",
          artefactRevision: 1,
        },
        {
          kind: "match_voiceprints",
          stage: "MatchVoiceprints",
          recordingId: "rec-rt-1",
          providerId: "local:sherpa-onnx",
          effectiveLocality: "local",
          matches: [
            {
              speakerLabel: "speaker_0",
              trackRole: "system_audio",
              matchedPersonId: undefined,
              score: 0,
            },
          ],
        },
        350,
      );
      expect(vpCommitted.ok).toBe(true);

      const readBackVp = await coord.getArtifact("job-unmatched-vp");
      expect(readBackVp.ok).toBe(true);
      if (readBackVp.ok && readBackVp.value?.kind === "match_voiceprints") {
        expect(readBackVp.value.matches[0]?.speakerLabel).toBe("speaker_0");
        expect(readBackVp.value.matches[0]?.matchedPersonId).toBeUndefined();
      }

      sql.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("expires transaction-scoped SqlExecutor after commit so retained tx cannot read later uncommitted rows", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cominutes-tx-expire-"));
    try {
      const dbPath = join(dir, "tx.sqlite");
      const sql = createBunSqliteAdapter(dbPath);
      expect(
        (
          await sql.exec(
            "CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);",
          )
        ).ok,
      ).toBe(true);

      let retainedTx: SqlExecutor | undefined;
      const firstTx = await sql.transaction(async (tx) => {
        retainedTx = tx;
        await tx.run("INSERT INTO kv (k, v) VALUES (?, ?)", [
          "k1",
          "committed",
        ]);
        return ok(undefined);
      });
      expect(firstTx.ok).toBe(true);
      if (retainedTx === undefined) {
        throw new Error("expected retained tx");
      }

      const afterCommit = await retainedTx.get("SELECT v FROM kv WHERE k = ?", [
        "k1",
      ]);
      expect(afterCommit.ok).toBe(false);
      if (!afterCommit.ok) {
        expect(afterCommit.error.message).toBe(
          "Transaction executor is no longer active",
        );
      }

      let markInserted: () => void = () => {};
      const inserted = new Promise<void>((resolve) => {
        markInserted = resolve;
      });
      let releaseSecondTx: () => void = () => {};
      const waitRelease = new Promise<void>((resolve) => {
        releaseSecondTx = resolve;
      });

      const secondTxPromise = sql.transaction(async (tx) => {
        await tx.run("INSERT INTO kv (k, v) VALUES (?, ?)", [
          "k2",
          "uncommitted-secret",
        ]);
        markInserted();
        await waitRelease;
        return ok(undefined);
      });

      await inserted;
      const dirtyReadAttempt = await retainedTx.all("SELECT k, v FROM kv");
      expect(dirtyReadAttempt.ok).toBe(false);
      if (!dirtyReadAttempt.ok) {
        expect(dirtyReadAttempt.error.message).toBe(
          "Transaction executor is no longer active",
        );
      }

      releaseSecondTx();
      expect((await secondTxPromise).ok).toBe(true);
      sql.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("SQLite commit rejects forged Minutes citation quotes, empty Transcribe embeddings and sparse Diarise vectors", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cominutes-sql-commit-guards-"));
    try {
      const dbPath = join(dir, "guards.sqlite");
      const sql = createBunSqliteAdapter(dbPath);
      const coord = createSqliteQueueCoordinator(sql);
      expect((await coord.initialize(1)).ok).toBe(true);

      const workerId = parseWorkerId("worker-sql-guards");
      if (!workerId.ok) throw new Error("bad id");
      const worker: WorkerRegistration = {
        workerId: workerId.value,
        deviceId: "mac-sql",
        deviceClass: "desktop_apple_silicon",
        locality: "local",
        isOwnerDevice: true,
        capabilities: {
          stages: ["Transcribe", "Diarise", "Embed", "Minutes"],
          providers: [
            {
              providerId: "local:sherpa-onnx",
              locality: "local",
              stages: ["Transcribe", "Diarise"],
            },
            {
              providerId: "local:ollama",
              locality: "local",
              stages: ["Embed", "Minutes"],
            },
          ],
        },
        leaseTtlMs: 5_000,
      };

      expect(
        (
          await coord.enqueue(
            {
              jobId: "job-sql-quote",
              recordingId: "rec-sql-quote",
              stage: "Minutes",
              policy: DEFAULT_RECORDING_POLICY,
              routing: { kind: "AnyEligible" },
              enqueuedAtMs: 0,
            },
            {
              stage: "Minutes",
              recordingId: "rec-sql-quote",
              segments: [
                {
                  segmentId: "seg-review",
                  recordingId: "rec-sql-quote",
                  trackRole: "local_mic",
                  speakerLabel: "Owner",
                  startMs: 0,
                  endMs: 2_000,
                  text: "Review postponed.",
                },
              ],
            },
          )
        ).ok,
      ).toBe(true);
      const minLease = await coord.leaseNext(worker, 100);
      if (!minLease.ok || minLease.value === undefined) {
        throw new Error("min lease failed");
      }
      const forgedQuoteSql = await coord.commit(
        "job-sql-quote",
        worker.workerId,
        minLease.value.epoch,
        minLease.value.fencingToken,
        {
          providerId: "local:ollama",
          artefactLocality: "local",
          artefactRevision: 1,
        },
        {
          kind: "minutes",
          stage: "Minutes",
          recordingId: "rec-sql-quote",
          providerId: "local:ollama",
          effectiveLocality: "local",
          artefact: {
            recordingId: "rec-sql-quote",
            revision: 1,
            providerId: "local:ollama",
            modelId: "qwen",
            locality: "local",
            generatedAtMs: 200,
            summary: "Forged quote in SQLite",
            decisions: [],
            actionItems: [],
            topics: [],
            citations: [
              {
                recordingId: "rec-sql-quote",
                segmentId: "seg-review",
                trackRole: "local_mic",
                startMs: 0,
                endMs: 2_000,
                quote: "Budget approved.",
              },
            ],
            scratchpadIncluded: false,
          },
          history: [],
        },
        200,
      );
      expect(forgedQuoteSql.ok).toBe(false);

      expect(
        (
          await coord.enqueue(
            {
              jobId: "job-sql-stt-empty-emb",
              recordingId: "rec-sql-emb",
              stage: "Transcribe",
              policy: DEFAULT_RECORDING_POLICY,
              routing: { kind: "AnyEligible" },
              enqueuedAtMs: 0,
            },
            {
              stage: "Transcribe",
              recordingId: "rec-sql-emb",
              tracks: [{ trackRole: "local_mic", audioPath: "/vault/a.opus" }],
            },
          )
        ).ok,
      ).toBe(true);
      const sttLease = await coord.leaseNext(worker, 100);
      if (!sttLease.ok || sttLease.value === undefined) {
        throw new Error("stt lease failed");
      }
      const emptySttEmbSql = await coord.commit(
        "job-sql-stt-empty-emb",
        worker.workerId,
        sttLease.value.epoch,
        sttLease.value.fencingToken,
        {
          providerId: "local:sherpa-onnx",
          artefactLocality: "local",
          artefactRevision: 1,
        },
        {
          kind: "transcribe",
          stage: "Transcribe",
          recordingId: "rec-sql-emb",
          providerId: "local:sherpa-onnx",
          effectiveLocality: "local",
          output: {
            providerId: "local:sherpa-onnx",
            modelId: "sherpa",
            locality: "local",
            segments: [
              {
                segmentId: "seg-stt-sql",
                recordingId: "rec-sql-emb",
                trackRole: "local_mic",
                speakerLabel: "speaker_0",
                startMs: 0,
                endMs: 1_000,
                text: "Hello.",
              },
            ],
            speakerEmbeddings: [
              {
                speakerLabel: "speaker_0",
                trackRole: "local_mic",
                vector: [],
              },
            ],
          },
        },
        200,
      );
      expect(emptySttEmbSql.ok).toBe(false);

      expect(
        (
          await coord.enqueue(
            {
              jobId: "job-sql-diarise-sparse",
              recordingId: "rec-sql-emb",
              stage: "Diarise",
              policy: DEFAULT_RECORDING_POLICY,
              routing: { kind: "AnyEligible" },
              enqueuedAtMs: 0,
            },
            {
              stage: "Diarise",
              recordingId: "rec-sql-emb",
              tracks: [{ trackRole: "local_mic", audioPath: "/vault/a.opus" }],
            },
          )
        ).ok,
      ).toBe(true);
      const diarLease = await coord.leaseNext(worker, 100);
      if (!diarLease.ok || diarLease.value === undefined) {
        throw new Error("diarise lease failed");
      }
      const sparseVec: number[] = [1, 2, 3];
      delete sparseVec[1];
      const sparseDiarSql = await coord.commit(
        "job-sql-diarise-sparse",
        worker.workerId,
        diarLease.value.epoch,
        diarLease.value.fencingToken,
        {
          providerId: "local:sherpa-onnx",
          artefactLocality: "local",
          artefactRevision: 1,
        },
        {
          kind: "diarise",
          stage: "Diarise",
          recordingId: "rec-sql-emb",
          providerId: "local:sherpa-onnx",
          effectiveLocality: "local",
          output: {
            providerId: "local:sherpa-onnx",
            modelId: "sherpa",
            locality: "local",
            segments: [
              {
                segmentId: "seg-diar-sql",
                recordingId: "rec-sql-emb",
                trackRole: "local_mic",
                speakerLabel: "speaker_0",
                startMs: 0,
                endMs: 1_000,
                text: "Hello.",
              },
            ],
            speakerEmbeddings: [
              {
                speakerLabel: "speaker_0",
                trackRole: "local_mic",
                vector: sparseVec,
              },
            ],
          },
        },
        200,
      );
      expect(sparseDiarSql.ok).toBe(false);

      expect(
        (
          await coord.enqueue(
            {
              jobId: "job-sql-embed-sparse",
              recordingId: "rec-sql-emb",
              stage: "Embed",
              policy: DEFAULT_RECORDING_POLICY,
              routing: { kind: "AnyEligible" },
              enqueuedAtMs: 0,
            },
            {
              stage: "Embed",
              recordingId: "rec-sql-emb",
              segments: [
                {
                  segmentId: "seg-emb-sql",
                  recordingId: "rec-sql-emb",
                  trackRole: "local_mic",
                  speakerLabel: "Owner",
                  startMs: 0,
                  endMs: 1_000,
                  text: "Embed me.",
                },
              ],
            },
          )
        ).ok,
      ).toBe(true);
      const embedLease = await coord.leaseNext(worker, 100);
      if (!embedLease.ok || embedLease.value === undefined) {
        throw new Error("embed lease failed");
      }
      const sparseEmbedSql = await coord.commit(
        "job-sql-embed-sparse",
        worker.workerId,
        embedLease.value.epoch,
        embedLease.value.fencingToken,
        {
          providerId: "local:ollama",
          artefactLocality: "local",
          artefactRevision: 1,
        },
        {
          kind: "embed",
          stage: "Embed",
          recordingId: "rec-sql-emb",
          providerId: "local:ollama",
          modelId: "nomic",
          effectiveLocality: "local",
          vectors: [{ segmentId: "seg-emb-sql", vector: sparseVec }],
        },
        200,
      );
      expect(sparseEmbedSql.ok).toBe(false);

      expect(
        (
          await sql.run(
            `UPDATE queue_jobs SET input_payload_json = ? WHERE job_id = ?`,
            [new Uint8Array([0x01, 0x02, 0x03]), "job-sql-quote"],
          )
        ).ok,
      ).toBe(true);
      const nonTextInputCommit = await coord.commit(
        "job-sql-quote",
        worker.workerId,
        minLease.value.epoch,
        minLease.value.fencingToken,
        {
          providerId: "local:ollama",
          artefactLocality: "local",
          artefactRevision: 1,
        },
        {
          kind: "minutes",
          stage: "Minutes",
          recordingId: "rec-sql-quote",
          providerId: "local:ollama",
          effectiveLocality: "local",
          artefact: {
            recordingId: "rec-sql-quote",
            revision: 1,
            providerId: "local:ollama",
            modelId: "qwen",
            locality: "local",
            generatedAtMs: 200,
            summary: "Attempt commit with non-text input row",
            decisions: [],
            actionItems: [],
            topics: [],
            citations: [
              {
                recordingId: "rec-sql-quote",
                segmentId: "seg-review",
                trackRole: "local_mic",
                startMs: 0,
                endMs: 2_000,
                quote: "Budget approved.",
              },
            ],
            scratchpadIncluded: false,
          },
          history: [],
        },
        200,
      );
      expect(nonTextInputCommit.ok).toBe(false);
      if (!nonTextInputCommit.ok) {
        expect(nonTextInputCommit.error.kind).toBe("corrupt-queue-row");
      }

      sql.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
