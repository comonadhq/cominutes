import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_RECORDING_POLICY,
  blobRelativePath,
  err,
  parseBlobId,
  parseWorkerId,
  type WorkerRegistration,
} from "@cominutes/core";
import type { CommandRunner, HttpFetcher } from "@cominutes/worker";
import { buildSyntheticOggOpus } from "../src/capture/index";
import type { SafeStorageAdapter } from "../src/credentials/index";
import {
  DEFAULT_DESKTOP_PROVIDER_ROUTING,
  parseDesktopProviderRoutingInput,
} from "../src/db/index";
import {
  IPC_CHANNELS,
  createDesktopIpcHandlerTable,
  parseDeleteRecordingPayload,
  parseGenerateMinutesPayload,
  parseReadAudioBlobPayload,
  parseRecordingIdPayload,
  parseRenameSpeakerPayload,
  parseSaveScratchpadPayload,
  parseSearchRecordingsPayload,
  parseSetProviderRoutingPayload,
  parseSetRecordingPolicyPayload,
  parseUpdateRecordingTitlePayload,
} from "../src/ipc";
import {
  buildMediaBlobUrl,
  handleMediaProtocolRequest,
  parseHttpByteRange,
  parseMediaBlobUrl,
} from "../src/media-protocol";
import {
  buildTranscriptLines,
  minutesArtefactToDocument,
} from "../src/renderer/view-models";
import { createDesktopServices } from "../src/runtime-services";
import {
  createDesktopTrayController,
  createMiniRecorderWindowOptions,
  resolveTrayIconFileName,
  trayVariantForTelemetry,
} from "../src/tray";
import { createDesktopWorkerEngine } from "../src/worker-engine";

function makeFakeSafeStorage(): SafeStorageAdapter {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (plain) => Buffer.from(`sealed:${plain}`, "utf8"),
    decryptString: (buf) => buf.toString("utf8").replace(/^sealed:/, ""),
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    !(value instanceof Uint8Array)
  );
}

function assertExactOwnKeys(actual: unknown, expected: unknown): void {
  if (Array.isArray(expected)) {
    expect(Array.isArray(actual)).toBe(true);
    if (!Array.isArray(actual)) return;
    expect(actual.length).toBe(expected.length);
    for (let i = 0; i < expected.length; i++) {
      assertExactOwnKeys(actual[i], expected[i]);
    }
    return;
  }
  if (isPlainObject(expected)) {
    expect(isPlainObject(actual)).toBe(true);
    if (!isPlainObject(actual)) return;
    expect(Object.keys(actual).sort()).toStrictEqual(
      Object.keys(expected).sort(),
    );
    expect(Object.getOwnPropertyNames(actual).sort()).toStrictEqual(
      Object.getOwnPropertyNames(expected).sort(),
    );
    for (const key of Object.keys(expected)) {
      assertExactOwnKeys(actual[key], expected[key]);
    }
  }
}

function assertExactStructuralEquality<T>(actual: T, expected: T): void {
  expect(actual).toStrictEqual(expected);
  assertExactOwnKeys(actual, expected);
}

describe("B04/S2 Desktop workspace IPC, scratchpad, media protocol, worker engine, and tray", () => {
  test("media protocol URL roundtrip, range parser, and HTTP 200/206/400/404/416 serving [control:desktop-media-protocol]", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-media-"));
    const services = await createDesktopServices({
      userDataDir: workDir,
      safeStorage: makeFakeSafeStorage(),
      platform: "darwin",
      disableFfmpeg: true,
    });

    try {
      const oggBytes = buildSyntheticOggOpus({
        trackRole: "local_mic",
        channelCount: 1,
        frameCount: 40,
        serial: 0x3311,
      });
      const stored = await services.blobStore.putBlob({ chunks: [oggBytes] });
      expect(stored.ok).toBe(true);
      if (!stored.ok) return;

      const blobId = stored.value.blobId;
      const url = buildMediaBlobUrl(blobId);
      expect(url).toBe(`cominutes-media://blob/${blobId}`);
      assertExactStructuralEquality(parseMediaBlobUrl(url), {
        ok: true,
        value: blobId,
      });

      const compose =
        <A, B, C>(g: (b: B) => C, f: (a: A) => B) =>
        (a: A): C =>
          g(f(a));
      const id = <T>(x: T): T => x;
      expect(id(buildMediaBlobUrl(blobId))).toBe(buildMediaBlobUrl(blobId));
      expect(buildMediaBlobUrl(id(blobId))).toBe(buildMediaBlobUrl(blobId));
      assertExactStructuralEquality(
        id(parseMediaBlobUrl(url)),
        parseMediaBlobUrl(url),
      );
      assertExactStructuralEquality(
        parseMediaBlobUrl(id(url)),
        parseMediaBlobUrl(url),
      );
      assertExactStructuralEquality(
        compose(parseMediaBlobUrl, buildMediaBlobUrl)(blobId),
        {
          ok: true,
          value: blobId,
        },
      );
      const unwrapBlobId = (
        res: ReturnType<typeof parseMediaBlobUrl>,
      ): string => (res.ok ? res.value : "");
      expect(
        compose(
          compose(unwrapBlobId, parseMediaBlobUrl),
          buildMediaBlobUrl,
        )(blobId),
      ).toBe(
        compose(
          unwrapBlobId,
          compose(parseMediaBlobUrl, buildMediaBlobUrl),
        )(blobId),
      );

      assertExactStructuralEquality(
        parseMediaBlobUrl("https://example.com/blob/" + blobId),
        {
          ok: false,
          error: {
            kind: "invalid-url",
            message: "Media URL scheme must be cominutes-media:",
          },
        },
      );
      assertExactStructuralEquality(
        parseMediaBlobUrl(`cominutes-media://blob/${blobId}?download=1`),
        {
          ok: false,
          error: {
            kind: "invalid-url",
            message: "Media URL must not include query parameters or fragments",
          },
        },
      );
      expect(
        parseMediaBlobUrl(`cominutes-media://blob/dir/../${blobId}`).ok,
      ).toBe(false);
      expect(
        parseMediaBlobUrl(`cominutes-media://blob/%2e%2e/${blobId}`).ok,
      ).toBe(false);
      expect(parseMediaBlobUrl(`cominutes-media://blob\\${blobId}`).ok).toBe(
        false,
      );
      expect(parseMediaBlobUrl("cominutes-media://blob/../etc/passwd").ok).toBe(
        false,
      );

      assertExactStructuralEquality(parseHttpByteRange(undefined, 100), {
        ok: true,
        value: undefined,
      });
      assertExactStructuralEquality(parseHttpByteRange("bytes=0-3", 100), {
        ok: true,
        value: { start: 0, end: 3 },
      });
      assertExactStructuralEquality(parseHttpByteRange("bytes=90-", 100), {
        ok: true,
        value: { start: 90, end: 99 },
      });
      expect(parseHttpByteRange("bytes=-2", 100).ok).toBe(false);
      expect(parseHttpByteRange("bytes=-12", 100).ok).toBe(false);
      expect(parseHttpByteRange("   ", 100).ok).toBe(false);
      expect(parseHttpByteRange("", 100).ok).toBe(false);
      expect(parseHttpByteRange("bytes=0-1,2-3", 100).ok).toBe(false);
      expect(parseHttpByteRange("bytes=0-100", 100).ok).toBe(false);
      expect(parseHttpByteRange("bytes=200-300", 100).ok).toBe(false);
      expect(parseHttpByteRange("bytes=50-10", 100).ok).toBe(false);

      const fullRes = await handleMediaProtocolRequest(
        { url },
        services.blobStore,
      );
      expect(fullRes.status).toBe(200);
      expect(fullRes.headers["Content-Type"]).toBe("audio/ogg");
      expect(fullRes.headers["Accept-Ranges"]).toBe("bytes");
      expect(fullRes.body).toEqual(oggBytes);

      const partialRes = await handleMediaProtocolRequest(
        { url, rangeHeader: "bytes=0-3" },
        services.blobStore,
      );
      expect(partialRes.status).toBe(206);
      expect(partialRes.headers["Content-Range"]).toBe(
        `bytes 0-3/${oggBytes.byteLength}`,
      );
      expect(partialRes.body).toEqual(oggBytes.subarray(0, 4));

      for (const badRange of [
        "bytes=-2",
        "bytes=-12",
        "   ",
        "",
        "bytes=0-1,2-3",
        `bytes=0-${oggBytes.byteLength}`,
        `bytes=${oggBytes.byteLength + 10}-`,
      ]) {
        const res416 = await handleMediaProtocolRequest(
          { url, rangeHeader: badRange },
          services.blobStore,
        );
        expect(res416.status).toBe(416);
        expect(res416.headers["Content-Range"]).toBe(
          `bytes */${oggBytes.byteLength}`,
        );
      }

      for (const badUrl of [
        `cominutes-media://blob/dir/../${blobId}`,
        `cominutes-media://blob/%2e%2e/${blobId}`,
        `cominutes-media://blob\\${blobId}`,
        "cominutes-media://blob/not-a-sha",
      ]) {
        const badUrlRes = await handleMediaProtocolRequest(
          { url: badUrl },
          services.blobStore,
        );
        expect(badUrlRes.status).toBe(400);
      }

      const missingBlob = parseBlobId("0".repeat(64));
      expect(missingBlob.ok).toBe(true);
      if (missingBlob.ok) {
        const missingRes = await handleMediaProtocolRequest(
          { url: buildMediaBlobUrl(missingBlob.value) },
          services.blobStore,
        );
        expect(missingRes.status).toBe(404);
      }

      const blobDiskPath = join(workDir, "vault", blobRelativePath(blobId));
      const tampered = new Uint8Array(oggBytes);
      tampered[0] = (tampered[0] ?? 0) ^ 0xff;
      await writeFile(blobDiskPath, tampered);
      const tamperedRes = await handleMediaProtocolRequest(
        { url },
        services.blobStore,
      );
      expect(tamperedRes.status).toBe(409);
    } finally {
      services.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("workspace IPC parsers satisfy exact structural equality, id-left and id-right laws [control:desktop-workspace-ipc]", () => {
    const id = <T>(x: T): T => x;
    const assertIdentityLaws = <A, B>(
      arrow: (input: A) => B,
      sample: A,
      expected: B,
    ): void => {
      const actual = arrow(sample);
      assertExactStructuralEquality(actual, expected);
      assertExactStructuralEquality(id(arrow(sample)), expected);
      assertExactStructuralEquality(arrow(id(sample)), expected);
    };

    expect(() =>
      assertExactStructuralEquality(
        {
          ok: true,
          value: { recordingId: "rec-1", extra: undefined },
        },
        { ok: true, value: { recordingId: "rec-1" } },
      ),
    ).toThrow();

    const validSha = "a".repeat(64);
    const parsedSha = parseBlobId(validSha);
    expect(parsedSha.ok).toBe(true);
    if (!parsedSha.ok) return;

    assertIdentityLaws(
      parseRecordingIdPayload,
      { recordingId: "rec-1" },
      { ok: true, value: { recordingId: "rec-1" } },
    );
    expect(parseRecordingIdPayload({ recordingId: "  " }).ok).toBe(false);

    assertIdentityLaws(
      parseUpdateRecordingTitlePayload,
      { recordingId: "rec-1", title: "  Sprint Review  " },
      { ok: true, value: { recordingId: "rec-1", title: "Sprint Review" } },
    );

    assertIdentityLaws(
      parseSaveScratchpadPayload,
      { recordingId: "rec-1", markdownText: "- cue 1" },
      { ok: true, value: { recordingId: "rec-1", markdownText: "- cue 1" } },
    );

    assertIdentityLaws(
      parseSetRecordingPolicyPayload,
      { recordingId: "rec-1", policy: DEFAULT_RECORDING_POLICY },
      {
        ok: true,
        value: {
          recordingId: "rec-1",
          policy: DEFAULT_RECORDING_POLICY,
        },
      },
    );

    assertIdentityLaws(
      parseSearchRecordingsPayload,
      { text: "  LocalOnly  ", limit: 10 },
      { ok: true, value: { text: "LocalOnly", limit: 10 } },
    );

    assertIdentityLaws(
      parseDeleteRecordingPayload,
      { recordingId: "rec-1", confirmed: false },
      { ok: true, value: { recordingId: "rec-1", confirmed: false } },
    );

    assertIdentityLaws(
      parseRenameSpeakerPayload,
      {
        recordingId: "rec-1",
        previousSpeakerLabel: "Speaker 1",
        newSpeakerLabel: "  Vault Owner  ",
      },
      {
        ok: true,
        value: {
          recordingId: "rec-1",
          previousSpeakerLabel: "Speaker 1",
          newSpeakerLabel: "Vault Owner",
        },
      },
    );

    assertIdentityLaws(
      parseReadAudioBlobPayload,
      { blobId: validSha, startByte: 0, endByte: 64 },
      {
        ok: true,
        value: {
          blobId: parsedSha.value,
          startByte: 0,
          endByte: 64,
        },
      },
    );
    expect(
      parseReadAudioBlobPayload({
        blobId: validSha,
        startByte: 50,
        endByte: 10,
      }).ok,
    ).toBe(false);

    const routingInput = {
      audioProviderId: DEFAULT_DESKTOP_PROVIDER_ROUTING.audioProviderId,
      audioModelId: DEFAULT_DESKTOP_PROVIDER_ROUTING.audioModelId,
      textProviderId: DEFAULT_DESKTOP_PROVIDER_ROUTING.textProviderId,
      textModelId: DEFAULT_DESKTOP_PROVIDER_ROUTING.textModelId,
      ollamaEndpoint: DEFAULT_DESKTOP_PROVIDER_ROUTING.ollamaEndpoint,
      mlxEndpoint: DEFAULT_DESKTOP_PROVIDER_ROUTING.mlxEndpoint,
      llamaCppEndpoint: DEFAULT_DESKTOP_PROVIDER_ROUTING.llamaCppEndpoint,
      openAiCompatibleBaseUrl:
        DEFAULT_DESKTOP_PROVIDER_ROUTING.openAiCompatibleBaseUrl,
    };
    assertIdentityLaws(parseDesktopProviderRoutingInput, routingInput, {
      ok: true,
      value: routingInput,
    });
    assertIdentityLaws(parseSetProviderRoutingPayload, routingInput, {
      ok: true,
      value: routingInput,
    });
    expect(
      parseSetProviderRoutingPayload({
        ...routingInput,
        ollamaEndpoint: "https://remote.example.com",
      }).ok,
    ).toBe(false);

    assertIdentityLaws(
      parseGenerateMinutesPayload,
      {
        recordingId: "rec-1",
        textProviderId: "local:ollama",
        transcribeFirst: false,
      },
      {
        ok: true,
        value: {
          recordingId: "rec-1",
          textProviderId: "local:ollama",
          transcribeFirst: false,
        },
      },
    );
  });

  test("scratchpad, provider routing, speaker rename, LocalOnly policy gate, cloud lease revocation, and safeStorage isolation [control:desktop-worker-minutes]", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-worker-desk-"));
    const observedAuthHeaders: string[] = [];
    const observedUrls: string[] = [];

    const httpFetcher: HttpFetcher = async (request) => {
      observedUrls.push(request.url);
      if (request.headers["authorization"] !== undefined) {
        observedAuthHeaders.push(request.headers["authorization"]);
      }
      const minutesPayload = JSON.stringify({
        summary: "Local and opt-in Minutes synthesis succeeded.",
        decisions: [
          {
            text: "Keep recordings LocalOnly by default.",
            citation: {
              recordingId: "rec-work-1",
              segmentId: "seg-1",
              trackRole: "local_mic",
              startMs: 0,
              endMs: 4_000,
              quote: "Keep recordings LocalOnly by default",
            },
          },
        ],
        actionItems: [],
        topics: [],
        citations: [
          {
            recordingId: "rec-work-1",
            segmentId: "seg-1",
            trackRole: "local_mic",
            startMs: 0,
            endMs: 4_000,
            quote: "Keep recordings LocalOnly by default",
          },
        ],
      });
      if (request.url.includes("127.0.0.1:11434")) {
        return {
          status: 200,
          bodyText: JSON.stringify({
            message: { role: "assistant", content: minutesPayload },
          }),
        };
      }
      return {
        status: 200,
        bodyText: JSON.stringify({
          choices: [
            { message: { role: "assistant", content: minutesPayload } },
          ],
        }),
      };
    };

    let now = 1_760_100_000_000;
    const tick = (): number => {
      now += 100;
      return now;
    };

    const services = await createDesktopServices({
      userDataDir: workDir,
      safeStorage: makeFakeSafeStorage(),
      platform: "darwin",
      disableFfmpeg: true,
      httpFetcher,
      nowMs: tick,
    });

    try {
      const table = createDesktopIpcHandlerTable(services);

      const created = await services.vault.createRecording({
        recordingId: "rec-work-1",
        title: "Initial Title",
        source: "desktop_macos",
        durationMs: 10_000,
        createdAtMs: tick(),
      });
      expect(created.ok).toBe(true);

      const segs = await services.vault.upsertTranscriptSegments("rec-work-1", [
        {
          segmentId: "seg-1",
          trackRole: "local_mic",
          speakerLabel: "Speaker 1",
          startMs: 0,
          endMs: 4_000,
          text: "Keep recordings LocalOnly by default and cite exact offsets.",
          revision: 1,
        },
      ]);
      expect(segs.ok).toBe(true);

      const padSaved = await table[IPC_CHANNELS.recordingsSaveScratchpad]({
        recordingId: "rec-work-1",
        markdownText: "- Scratchpad line one",
      });
      expect(padSaved.ok).toBe(true);

      const renamed = await table[IPC_CHANNELS.recordingsRenameSpeaker]({
        recordingId: "rec-work-1",
        previousSpeakerLabel: "Speaker 1",
        newSpeakerLabel: "Vault Owner",
      });
      expect(renamed.ok).toBe(true);
      if (renamed.ok) {
        expect(renamed.value.updatedSegments).toBe(1);
      }

      const secret = "synthetic-cloud-secret-9988";
      const setCred = await table[IPC_CHANNELS.credentialsSet]({
        providerId: "cloud:openai",
        secret,
      });
      expect(setCred.ok).toBe(true);

      const providersList = await table[IPC_CHANNELS.providersList](undefined);
      expect(providersList.ok).toBe(true);
      expect(JSON.stringify(providersList)).not.toContain(secret);
      if (providersList.ok) {
        const openai = providersList.value.find((p) => p.id === "cloud:openai");
        expect(openai?.credentialConfigured).toBe(true);
      }

      const deniedCloud = await table[IPC_CHANNELS.minutesGenerate]({
        recordingId: "rec-work-1",
        textProviderId: "cloud:openai",
      });
      expect(deniedCloud.ok).toBe(false);
      if (!deniedCloud.ok) {
        expect(deniedCloud.error.kind).toBe("policy-denied");
      }
      expect(observedUrls).toEqual([]);

      const localMinutes = await table[IPC_CHANNELS.minutesGenerate]({
        recordingId: "rec-work-1",
        textProviderId: "local:ollama",
      });
      expect(localMinutes.ok).toBe(true);
      if (localMinutes.ok) {
        expect(localMinutes.value.artefact.revision).toBe(1);
        expect(localMinutes.value.artefact.locality).toBe("local");
        expect(localMinutes.value.artefact.scratchpadIncluded).toBe(true);
      }

      const optIn = await table[IPC_CHANNELS.recordingsSetPolicy]({
        recordingId: "rec-work-1",
        policy: {
          inference: { audio: "LocalOnly", text: "CloudAllowed" },
          visibility: "LocalOnly",
        },
      });
      expect(optIn.ok).toBe(true);

      const cloudMinutes = await table[IPC_CHANNELS.minutesGenerate]({
        recordingId: "rec-work-1",
        textProviderId: "cloud:openai",
      });
      expect(cloudMinutes.ok).toBe(true);
      if (cloudMinutes.ok) {
        expect(cloudMinutes.value.artefact.revision).toBe(2);
        expect(cloudMinutes.value.artefact.locality).toBe("cloud");
      }
      expect(observedAuthHeaders).toEqual([`Bearer ${secret}`]);
      expect(JSON.stringify(cloudMinutes)).not.toContain(secret);

      const recNow = await services.vault.getRecording("rec-work-1");
      expect(recNow.ok).toBe(true);
      if (!recNow.ok) return;

      const workerId = parseWorkerId("test:cloud-worker");
      expect(workerId.ok).toBe(true);
      if (!workerId.ok) return;
      const cloudWorker: WorkerRegistration = {
        workerId: workerId.value,
        deviceId: "cloud-dev-1",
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
        leaseTtlMs: 30_000,
      };
      const enq = await services.queue.enqueue(
        {
          jobId: "job:cloud-downgrade-check",
          recordingId: "rec-work-1",
          stage: "Minutes",
          policy: recNow.value.policy,
          policyVersion: recNow.value.policyVersion,
          routing: { kind: "AnyEligible" },
          preferredProviderId: "cloud:openai",
          enqueuedAtMs: tick(),
          nextArtefactRevision: 3,
        },
        {
          stage: "Minutes",
          recordingId: "rec-work-1",
          segments: [
            {
              segmentId: "seg-1",
              recordingId: "rec-work-1",
              trackRole: "local_mic",
              speakerLabel: "Vault Owner",
              startMs: 0,
              endMs: 4_000,
              text: "Keep recordings LocalOnly by default and cite exact offsets.",
            },
          ],
        },
      );
      expect(enq.ok).toBe(true);
      const lease = await services.queue.leaseNext(cloudWorker, tick());
      expect(lease.ok).toBe(true);
      if (!lease.ok || lease.value === undefined) return;

      const downgraded = await table[IPC_CHANNELS.recordingsSetPolicy]({
        recordingId: "rec-work-1",
        policy: DEFAULT_RECORDING_POLICY,
      });
      expect(downgraded.ok).toBe(true);

      const authAfter = await services.queue.assertLeaseAuthorized(
        lease.value.job.jobId,
        lease.value.workerId,
        lease.value.epoch,
        lease.value.fencingToken,
        tick(),
      );
      expect(authAfter.ok).toBe(false);

      const unconfirmedDel = await table[IPC_CHANNELS.recordingsDelete]({
        recordingId: "rec-work-1",
        confirmed: false,
      });
      expect(unconfirmedDel.ok).toBe(false);

      const confirmedDel = await table[IPC_CHANNELS.recordingsDelete]({
        recordingId: "rec-work-1",
        confirmed: true,
      });
      expect(confirmedDel.ok).toBe(true);
      const padAfterDel = await services.metadata.getScratchpad("rec-work-1");
      expect(padAfterDel).toEqual({ ok: true, value: undefined });
    } finally {
      services.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("tray icon file resolution, telemetry state transitions, and mini-recorder sandbox options [control:desktop-tray-menubar]", () => {
    const id = <T>(x: T): T => x;
    expect(resolveTrayIconFileName("idle")).toBe("trayTemplate.png");
    expect(id(resolveTrayIconFileName("idle"))).toBe("trayTemplate.png");
    expect(resolveTrayIconFileName(id("idle"))).toBe("trayTemplate.png");
    expect(resolveTrayIconFileName("recording")).toBe("trayRecording.png");
    expect(id(resolveTrayIconFileName("recording"))).toBe("trayRecording.png");
    expect(resolveTrayIconFileName(id("recording"))).toBe("trayRecording.png");

    expect(
      trayVariantForTelemetry(
        {
          type: "ready",
          sessionId: "s1",
          mode: "process-tap",
          flushIntervalMs: 2_000,
          timestampMs: 100,
        },
        "idle",
      ),
    ).toBe("recording");
    expect(
      trayVariantForTelemetry(
        {
          type: "sealed",
          sessionId: "s1",
          durationMs: 2_000,
          tracks: [],
          recovered: false,
          discardedTempFiles: 0,
          discardedCorruptSegments: 0,
          timestampMs: 200,
        },
        "recording",
      ),
    ).toBe("idle");

    const preloadPath = "/app/dist/preload.js";
    const expectedMiniOpts = {
      width: 344,
      height: 268,
      resizable: false,
      maximizable: false,
      minimizable: false,
      fullscreenable: false,
      alwaysOnTop: true,
      show: false,
      title: "CoMinutes Mini-Recorder",
      webPreferences: {
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        webSecurity: true,
        allowRunningInsecureContent: false,
        webviewTag: false,
        preload: preloadPath,
      },
    } as const;
    assertExactStructuralEquality(
      createMiniRecorderWindowOptions(preloadPath),
      expectedMiniOpts,
    );
    assertExactStructuralEquality(
      id(createMiniRecorderWindowOptions(preloadPath)),
      expectedMiniOpts,
    );
    assertExactStructuralEquality(
      createMiniRecorderWindowOptions(id(preloadPath)),
      expectedMiniOpts,
    );

    const templateFlags: boolean[] = [];
    let toggleClicks = 0;
    let clickCb: (() => void) | undefined;
    const ctrl = createDesktopTrayController({
      brandDir: "/nonexistent-brand-dir",
      isMacOs: true,
      createImageFromPath: () => ({
        setTemplateImage: (flag) => {
          templateFlags.push(flag);
        },
      }),
      createEmptyImage: () => ({
        setTemplateImage: (flag) => {
          templateFlags.push(flag);
        },
      }),
      createTray: () => ({
        setImage: () => undefined,
        setToolTip: () => undefined,
        on: (_ev, listener) => {
          clickCb = listener;
        },
        destroy: () => undefined,
      }),
      onToggleMiniRecorder: () => {
        toggleClicks += 1;
      },
    });
    expect(ctrl).toBeDefined();
    ctrl?.setVariant("recording");
    expect(ctrl?.getVariant()).toBe("recording");
    expect(templateFlags).toEqual([true, false]);
    clickCb?.();
    expect(toggleClicks).toBe(1);
    ctrl?.dispose();
  });

  test("worker engine drains older queued Transcribe and Minutes jobs and returns exact target jobId artefact", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-worker-fifo-"));
    let clock = 1_760_200_000_000;
    const tick = (): number => {
      clock += 100;
      return clock;
    };

    const commandRunner: CommandRunner = async (request) => {
      const joined = request.args.join(" ");
      const isRecB = joined.includes("rec-b") || joined.includes("local_mic");
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          transcription: [
            {
              offsets: { from: 0, to: 2_000 },
              text: isRecB
                ? "Recording B transcription output."
                : "Recording A transcription output.",
            },
          ],
        }),
        stderr: "",
      };
    };

    const httpFetcher: HttpFetcher = async (request) => {
      const bodyText =
        typeof request.body === "string"
          ? request.body
          : new TextDecoder().decode(request.body);
      const parsed: unknown = JSON.parse(bodyText);
      let userPrompt = "";
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        "messages" in parsed &&
        Array.isArray(parsed.messages)
      ) {
        for (const msg of parsed.messages) {
          if (
            typeof msg === "object" &&
            msg !== null &&
            "role" in msg &&
            msg.role === "user" &&
            "content" in msg &&
            typeof msg.content === "string"
          ) {
            userPrompt = msg.content;
          }
        }
      }
      const recMatch = /^Recording:\s*(\S+)/m.exec(userPrompt);
      const recId = recMatch?.[1] ?? "unknown";
      const segMatch =
        /^\[([^|\]]+)\s*\|\s*(local_mic|system_audio|plaud_mixed)\s*\|\s*(\d+)-(\d+)\s*\|\s*[^\]]+\]\s*(.+)$/m.exec(
          userPrompt,
        );
      const segmentId = segMatch?.[1]?.trim() ?? "seg-0";
      const trackRole = segMatch?.[2] ?? "local_mic";
      const startMs = Number(segMatch?.[3] ?? "0");
      const endMs = Number(segMatch?.[4] ?? "2000");
      const text = segMatch?.[5]?.trim() ?? "Transcript";

      const payload = JSON.stringify({
        summary: `Minutes summary strictly for ${recId}`,
        decisions: [
          {
            text: `Decision for ${recId}`,
            citation: {
              recordingId: recId,
              segmentId,
              trackRole,
              startMs,
              endMs,
              quote: text.slice(0, Math.min(24, text.length)),
            },
          },
        ],
        actionItems: [],
        topics: [],
        citations: [
          {
            recordingId: recId,
            segmentId,
            trackRole,
            startMs,
            endMs,
            quote: text.slice(0, Math.min(24, text.length)),
          },
        ],
      });

      return {
        status: 200,
        bodyText: JSON.stringify({
          message: { role: "assistant", content: payload },
        }),
      };
    };

    const services = await createDesktopServices({
      userDataDir: workDir,
      safeStorage: makeFakeSafeStorage(),
      platform: "darwin",
      disableFfmpeg: true,
      commandRunner,
      httpFetcher,
      nowMs: tick,
    });

    try {
      const oggA = buildSyntheticOggOpus({
        trackRole: "local_mic",
        channelCount: 1,
        frameCount: 20,
        serial: 0x4101,
      });
      const oggB = buildSyntheticOggOpus({
        trackRole: "local_mic",
        channelCount: 1,
        frameCount: 20,
        serial: 0x4202,
      });
      const storedA = await services.blobStore.putBlob({ chunks: [oggA] });
      const storedB = await services.blobStore.putBlob({ chunks: [oggB] });
      expect(storedA.ok && storedB.ok).toBe(true);
      if (!storedA.ok || !storedB.ok) return;

      const createdA = await services.vault.createRecording({
        recordingId: "rec-a",
        title: "Recording A",
        source: "desktop_macos",
        durationMs: 4_000,
        createdAtMs: tick(),
      });
      const createdB = await services.vault.createRecording({
        recordingId: "rec-b",
        title: "Recording B",
        source: "desktop_macos",
        durationMs: 4_000,
        createdAtMs: tick(),
      });
      expect(createdA.ok && createdB.ok).toBe(true);

      const regA = await services.vault.recordBlob(storedA.value, tick());
      const regB = await services.vault.recordBlob(storedB.value, tick());
      expect(regA.ok && regB.ok).toBe(true);

      const attA = await services.vault.attachTrack({
        recordingId: "rec-a",
        trackRole: "local_mic",
        blobId: storedA.value.blobId,
      });
      const attB = await services.vault.attachTrack({
        recordingId: "rec-b",
        trackRole: "local_mic",
        blobId: storedB.value.blobId,
      });
      expect(attA.ok && attB.ok).toBe(true);
      await services.vault.upsertTranscriptSegments("rec-a", [
        {
          segmentId: "seg-a-1",
          trackRole: "local_mic",
          speakerLabel: "Vault Owner",
          startMs: 0,
          endMs: 2_000,
          text: "Older queued recording A segment.",
          revision: 1,
        },
      ]);

      const olderStt = await services.queue.enqueue(
        {
          jobId: "job:older-stt-a",
          recordingId: "rec-a",
          stage: "Transcribe",
          policy: DEFAULT_RECORDING_POLICY,
          policyVersion: 1,
          routing: { kind: "AnyEligible" },
          preferredProviderId: "local:whisper-cpp",
          enqueuedAtMs: tick(),
        },
        {
          stage: "Transcribe",
          recordingId: "rec-a",
          tracks: [
            {
              trackRole: "local_mic",
              audioPath: join(workDir, "older-a.ogg"),
              audioBytes: oggA,
              mimeType: "audio/ogg",
            },
          ],
        },
      );
      expect(olderStt.ok).toBe(true);

      const olderMinutes = await services.queue.enqueue(
        {
          jobId: "job:older-minutes-a",
          recordingId: "rec-a",
          stage: "Minutes",
          policy: DEFAULT_RECORDING_POLICY,
          policyVersion: 1,
          routing: { kind: "AnyEligible" },
          preferredProviderId: "local:ollama",
          enqueuedAtMs: tick(),
          nextArtefactRevision: 1,
        },
        {
          stage: "Minutes",
          recordingId: "rec-a",
          segments: [
            {
              segmentId: "seg-a-1",
              recordingId: "rec-a",
              trackRole: "local_mic",
              speakerLabel: "Vault Owner",
              startMs: 0,
              endMs: 2_000,
              text: "Older queued recording A segment.",
            },
          ],
        },
      );
      expect(olderMinutes.ok).toBe(true);

      const outcomeB = await services.worker.generateMinutes({
        recordingId: "rec-b",
        transcribeFirst: true,
        audioProviderId: "local:whisper-cpp",
        textProviderId: "local:ollama",
      });
      expect(outcomeB.ok ? "ok" : outcomeB.error).toBe("ok");
      if (!outcomeB.ok) return;
      expect(outcomeB.value.recordingId).toBe("rec-b");
      expect(outcomeB.value.transcribedSegmentsCount).toBe(1);
      expect(outcomeB.value.artefact.recordingId).toBe("rec-b");
      expect(outcomeB.value.artefact.summary).toBe(
        "Minutes summary strictly for rec-b",
      );

      const historyA = await services.worker.getMinutesHistory("rec-a");
      expect(historyA.ok).toBe(true);
      if (historyA.ok) {
        expect(historyA.value.length).toBe(1);
        expect(historyA.value[0]?.summary).toBe(
          "Minutes summary strictly for rec-a",
        );
      }

      const queueState = await services.worker.getQueueStatus();
      expect(queueState.ok).toBe(true);
      if (queueState.ok) {
        expect(queueState.value.pendingCount).toBe(0);
        expect(queueState.value.doneCount).toBe(4);
      }
    } finally {
      services.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("IPC strictly rejects malformed provider routing endpoints, whitespace speaker segmentIds, and unknown/wrong-stage Minutes providers", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-ipc-strict-"));
    const services = await createDesktopServices({
      userDataDir: workDir,
      safeStorage: makeFakeSafeStorage(),
      platform: "darwin",
      disableFfmpeg: true,
    });

    try {
      const table = createDesktopIpcHandlerTable(services);

      const customRouting = {
        audioProviderId: "local:whisper-cpp" as const,
        audioModelId: "ggml-large-v3-turbo",
        textProviderId: "local:ollama" as const,
        textModelId: "qwen2.5:14b",
        ollamaEndpoint: "http://127.0.0.1:11435",
        mlxEndpoint: "http://127.0.0.1:8082",
        llamaCppEndpoint: "http://127.0.0.1:8083",
        openAiCompatibleBaseUrl: "https://gateway.example.com/v1",
      };
      const savedCustom =
        await table[IPC_CHANNELS.providersSetRouting](customRouting);
      expect(savedCustom.ok).toBe(true);

      const badRoutingRes = await table[IPC_CHANNELS.providersSetRouting]({
        ...customRouting,
        ollamaEndpoint: false,
        openAiCompatibleBaseUrl: [],
      });
      expect(badRoutingRes.ok).toBe(false);
      if (!badRoutingRes.ok) {
        expect(badRoutingRes.error.kind).toBe("ipc-invalid-input");
      }

      const afterBadRouting =
        await table[IPC_CHANNELS.providersGetRouting](undefined);
      expect(afterBadRouting.ok).toBe(true);
      if (afterBadRouting.ok) {
        expect(afterBadRouting.value.ollamaEndpoint).toBe(
          "http://127.0.0.1:11435",
        );
        expect(afterBadRouting.value.openAiCompatibleBaseUrl).toBe(
          "https://gateway.example.com/v1",
        );
      }

      const created = await services.vault.createRecording({
        recordingId: "rec-speaker-strict",
        title: "Speaker Validation",
        source: "desktop_macos",
        durationMs: 6_000,
        createdAtMs: 1_760_300_000_000,
      });
      expect(created.ok).toBe(true);
      await services.vault.upsertTranscriptSegments("rec-speaker-strict", [
        {
          segmentId: "seg-unnamed-1",
          trackRole: "local_mic",
          startMs: 0,
          endMs: 2_000,
          text: "First unnamed segment.",
          revision: 1,
        },
        {
          segmentId: "seg-unnamed-2",
          trackRole: "system_audio",
          startMs: 2_500,
          endMs: 5_000,
          text: "Second unnamed segment.",
          revision: 1,
        },
      ]);

      const wsSegRes = await table[IPC_CHANNELS.recordingsRenameSpeaker]({
        recordingId: "rec-speaker-strict",
        segmentId: "   ",
        newSpeakerLabel: "Unexpected Owner",
      });
      expect(wsSegRes.ok).toBe(false);
      if (!wsSegRes.ok) {
        expect(wsSegRes.error.kind).toBe("ipc-invalid-input");
        if (wsSegRes.error.kind === "ipc-invalid-input") {
          expect(wsSegRes.error.field).toBe("segmentId");
        }
      }

      const segsAfter =
        await services.vault.listTranscriptSegments("rec-speaker-strict");
      expect(segsAfter.ok).toBe(true);
      if (segsAfter.ok) {
        expect(segsAfter.value[0]?.speakerLabel).toBeUndefined();
        expect(segsAfter.value[1]?.speakerLabel).toBeUndefined();
      }

      const unknownTextProvider = await table[IPC_CHANNELS.minutesGenerate]({
        recordingId: "rec-speaker-strict",
        textProviderId: "cloud:unknown-provider",
      });
      expect(unknownTextProvider.ok).toBe(false);
      if (!unknownTextProvider.ok) {
        expect(unknownTextProvider.error.kind).toBe("ipc-invalid-input");
      }

      const wrongStageTextProvider = await table[IPC_CHANNELS.minutesGenerate]({
        recordingId: "rec-speaker-strict",
        textProviderId: "local:whisper-cpp",
      });
      expect(wrongStageTextProvider.ok).toBe(false);
      if (!wrongStageTextProvider.ok) {
        expect(wrongStageTextProvider.error.kind).toBe("ipc-invalid-input");
      }

      const wrongStageAudioProvider = await table[IPC_CHANNELS.minutesGenerate](
        {
          recordingId: "rec-speaker-strict",
          audioProviderId: "local:ollama",
          transcribeFirst: true,
        },
      );
      expect(wrongStageAudioProvider.ok).toBe(false);
      if (!wrongStageAudioProvider.ok) {
        expect(wrongStageAudioProvider.error.kind).toBe("ipc-invalid-input");
      }

      const directWorkerWrongStage = await services.worker.generateMinutes({
        recordingId: "rec-speaker-strict",
        textProviderId: "local:whisper-cpp",
      });
      expect(directWorkerWrongStage.ok).toBe(false);
      if (!directWorkerWrongStage.ok) {
        expect(directWorkerWrongStage.error.kind).toBe("invalid-input");
      }
    } finally {
      services.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("worker allocates monotonic Minutes revisions dynamically when multiple Minutes jobs are queued for the same recording", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-worker-rev-"));
    let clock = 1_760_210_000_000;
    const tick = (): number => {
      clock += 100;
      return clock;
    };
    let llmCalls = 0;
    let failFirstForRecFail = true;

    const httpFetcher: HttpFetcher = async (request) => {
      llmCalls += 1;
      const bodyText =
        typeof request.body === "string"
          ? request.body
          : new TextDecoder().decode(request.body);
      const parsed: unknown = JSON.parse(bodyText);
      let userPrompt = "";
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        "messages" in parsed &&
        Array.isArray(parsed.messages)
      ) {
        for (const msg of parsed.messages) {
          if (
            typeof msg === "object" &&
            msg !== null &&
            "role" in msg &&
            msg.role === "user" &&
            "content" in msg &&
            typeof msg.content === "string"
          ) {
            userPrompt = msg.content;
          }
        }
      }
      const recMatch = /^Recording:\s*(\S+)/m.exec(userPrompt);
      const recId = recMatch?.[1] ?? "unknown";
      if (recId === "rec-fail-first" && failFirstForRecFail) {
        failFirstForRecFail = false;
        return { status: 500, bodyText: "transient provider error" };
      }
      const segMatch =
        /^\[([^|\]]+)\s*\|\s*(local_mic|system_audio|plaud_mixed)\s*\|\s*(\d+)-(\d+)\s*\|\s*[^\]]+\]\s*(.+)$/m.exec(
          userPrompt,
        );
      const segmentId = segMatch?.[1]?.trim() ?? "seg-0";
      const trackRole = segMatch?.[2] ?? "local_mic";
      const startMs = Number(segMatch?.[3] ?? "0");
      const endMs = Number(segMatch?.[4] ?? "2000");
      const text = segMatch?.[5]?.trim() ?? "Transcript";
      const payload = JSON.stringify({
        summary: `Minutes call #${llmCalls} for ${recId}`,
        decisions: [
          {
            text: `Decision #${llmCalls} for ${recId}`,
            citation: {
              recordingId: recId,
              segmentId,
              trackRole,
              startMs,
              endMs,
              quote: text.slice(0, Math.min(24, text.length)),
            },
          },
        ],
        actionItems: [],
        topics: [],
        citations: [
          {
            recordingId: recId,
            segmentId,
            trackRole,
            startMs,
            endMs,
            quote: text.slice(0, Math.min(24, text.length)),
          },
        ],
      });
      return {
        status: 200,
        bodyText: JSON.stringify({
          message: { role: "assistant", content: payload },
        }),
      };
    };

    const services = await createDesktopServices({
      userDataDir: workDir,
      safeStorage: makeFakeSafeStorage(),
      platform: "darwin",
      disableFfmpeg: true,
      httpFetcher,
      nowMs: tick,
    });

    try {
      await services.vault.createRecording({
        recordingId: "rec-same",
        title: "Same Recording Sequential Revisions",
        source: "desktop_macos",
        durationMs: 4_000,
        createdAtMs: tick(),
      });
      await services.vault.upsertTranscriptSegments("rec-same", [
        {
          segmentId: "seg-same-1",
          trackRole: "local_mic",
          speakerLabel: "Vault Owner",
          startMs: 0,
          endMs: 2_000,
          text: "Segment for sequential Minutes revisions.",
          revision: 1,
        },
      ]);

      const olderMinutes = await services.queue.enqueue(
        {
          jobId: "job:older-minutes-same",
          recordingId: "rec-same",
          stage: "Minutes",
          policy: DEFAULT_RECORDING_POLICY,
          policyVersion: 1,
          routing: { kind: "AnyEligible" },
          preferredProviderId: "local:ollama",
          enqueuedAtMs: tick(),
          nextArtefactRevision: 1,
        },
        {
          stage: "Minutes",
          recordingId: "rec-same",
          segments: [
            {
              segmentId: "seg-same-1",
              recordingId: "rec-same",
              trackRole: "local_mic",
              speakerLabel: "Vault Owner",
              startMs: 0,
              endMs: 2_000,
              text: "Segment for sequential Minutes revisions.",
            },
          ],
        },
      );
      expect(olderMinutes.ok).toBe(true);

      const secondOutcome = await services.worker.generateMinutes({
        recordingId: "rec-same",
        textProviderId: "local:ollama",
      });
      expect(secondOutcome.ok ? "ok" : secondOutcome.error).toBe("ok");
      if (!secondOutcome.ok) return;
      expect(secondOutcome.value.artefact.revision).toBe(2);
      expect(secondOutcome.value.history.map((h) => h.revision)).toEqual([
        1, 2,
      ]);

      await services.vault.createRecording({
        recordingId: "rec-fail-first",
        title: "Older Minutes Fails First",
        source: "desktop_macos",
        durationMs: 4_000,
        createdAtMs: tick(),
      });
      await services.vault.upsertTranscriptSegments("rec-fail-first", [
        {
          segmentId: "seg-fail-1",
          trackRole: "local_mic",
          speakerLabel: "Vault Owner",
          startMs: 0,
          endMs: 2_000,
          text: "Segment where older queued Minutes job fails.",
          revision: 1,
        },
      ]);
      const olderFailed = await services.queue.enqueue(
        {
          jobId: "job:older-minutes-fail",
          recordingId: "rec-fail-first",
          stage: "Minutes",
          policy: DEFAULT_RECORDING_POLICY,
          policyVersion: 1,
          routing: { kind: "AnyEligible" },
          preferredProviderId: "local:ollama",
          enqueuedAtMs: tick(),
          nextArtefactRevision: 1,
        },
        {
          stage: "Minutes",
          recordingId: "rec-fail-first",
          segments: [
            {
              segmentId: "seg-fail-1",
              recordingId: "rec-fail-first",
              trackRole: "local_mic",
              speakerLabel: "Vault Owner",
              startMs: 0,
              endMs: 2_000,
              text: "Segment where older queued Minutes job fails.",
            },
          ],
        },
      );
      expect(olderFailed.ok).toBe(true);

      const recoveredOutcome = await services.worker.generateMinutes({
        recordingId: "rec-fail-first",
        textProviderId: "local:ollama",
      });
      expect(recoveredOutcome.ok ? "ok" : recoveredOutcome.error).toBe("ok");
      if (!recoveredOutcome.ok) return;
      expect(recoveredOutcome.value.artefact.revision).toBe(1);
      expect(recoveredOutcome.value.history.map((h) => h.revision)).toEqual([
        1,
      ]);
    } finally {
      services.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("worker engine serializes concurrent generateMinutes requests and drains more than 64 queued jobs without false policy-denied or stuck transcription status", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-worker-conc-"));
    let clock = 1_760_220_000_000;
    const tick = (): number => {
      clock += 100;
      return clock;
    };

    let signalOlderStarted: (() => void) | undefined;
    const olderStarted = new Promise<void>((resolve) => {
      signalOlderStarted = resolve;
    });
    let reuseSttRuns = 0;

    const commandRunner: CommandRunner = async (request) => {
      const joined = request.args.join(" ");
      if (joined.includes("older-conc-a.ogg")) {
        signalOlderStarted?.();
        await new Promise<void>((resolve) => setTimeout(resolve, 100));
      }
      if (joined.includes("reuse-existing.ogg")) {
        reuseSttRuns += 1;
      }
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          transcription: [
            {
              offsets: { from: 0, to: 2_000 },
              text: "Transcribed audio segment text.",
            },
          ],
        }),
        stderr: "",
      };
    };

    const httpFetcher: HttpFetcher = async (request) => {
      const bodyText =
        typeof request.body === "string"
          ? request.body
          : new TextDecoder().decode(request.body);
      const parsed: unknown = JSON.parse(bodyText);
      let userPrompt = "";
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        "messages" in parsed &&
        Array.isArray(parsed.messages)
      ) {
        for (const msg of parsed.messages) {
          if (
            typeof msg === "object" &&
            msg !== null &&
            "role" in msg &&
            msg.role === "user" &&
            "content" in msg &&
            typeof msg.content === "string"
          ) {
            userPrompt = msg.content;
          }
        }
      }
      const recMatch = /^Recording:\s*(\S+)/m.exec(userPrompt);
      const recId = recMatch?.[1] ?? "unknown";
      if (recId === "rec-conc-a") {
        await new Promise<void>((resolve) => setTimeout(resolve, 220));
      }
      const segMatch =
        /^\[([^|\]]+)\s*\|\s*(local_mic|system_audio|plaud_mixed)\s*\|\s*(\d+)-(\d+)\s*\|\s*[^\]]+\]\s*(.+)$/m.exec(
          userPrompt,
        );
      const segmentId = segMatch?.[1]?.trim() ?? "seg-0";
      const trackRole = segMatch?.[2] ?? "local_mic";
      const startMs = Number(segMatch?.[3] ?? "0");
      const endMs = Number(segMatch?.[4] ?? "2000");
      const text = segMatch?.[5]?.trim() ?? "Transcript";
      const payload = JSON.stringify({
        summary: `Concurrent summary for ${recId}`,
        decisions: [
          {
            text: `Decision for ${recId}`,
            citation: {
              recordingId: recId,
              segmentId,
              trackRole,
              startMs,
              endMs,
              quote: text.slice(0, Math.min(24, text.length)),
            },
          },
        ],
        actionItems: [],
        topics: [],
        citations: [
          {
            recordingId: recId,
            segmentId,
            trackRole,
            startMs,
            endMs,
            quote: text.slice(0, Math.min(24, text.length)),
          },
        ],
      });
      return {
        status: 200,
        bodyText: JSON.stringify({
          message: { role: "assistant", content: payload },
        }),
      };
    };

    const services = await createDesktopServices({
      userDataDir: workDir,
      safeStorage: makeFakeSafeStorage(),
      platform: "darwin",
      disableFfmpeg: true,
      commandRunner,
      httpFetcher,
      nowMs: tick,
    });

    try {
      const ogg = buildSyntheticOggOpus({
        trackRole: "local_mic",
        channelCount: 1,
        frameCount: 20,
        serial: 0x6101,
      });
      const stored = await services.blobStore.putBlob({ chunks: [ogg] });
      expect(stored.ok).toBe(true);
      if (!stored.ok) return;
      await services.vault.recordBlob(stored.value, tick());

      for (const recId of [
        "rec-conc-a",
        "rec-conc-b",
        "rec-backlog-target",
        "rec-reuse-target",
      ]) {
        await services.vault.createRecording({
          recordingId: recId,
          title: `Recording ${recId}`,
          source: "desktop_macos",
          durationMs: 4_000,
          createdAtMs: tick(),
        });
        await services.vault.attachTrack({
          recordingId: recId,
          trackRole: "local_mic",
          blobId: stored.value.blobId,
        });
      }

      await services.vault.upsertTranscriptSegments("rec-conc-a", [
        {
          segmentId: "seg-conc-a",
          trackRole: "local_mic",
          speakerLabel: "Vault Owner",
          startMs: 0,
          endMs: 2_000,
          text: "Concurrent recording A segment.",
          revision: 1,
        },
      ]);
      await services.vault.upsertTranscriptSegments("rec-conc-b", [
        {
          segmentId: "seg-conc-b",
          trackRole: "local_mic",
          speakerLabel: "Vault Owner",
          startMs: 0,
          endMs: 2_000,
          text: "Concurrent recording B segment.",
          revision: 1,
        },
      ]);

      await services.queue.enqueue(
        {
          jobId: "job:older-conc-stt",
          recordingId: "rec-conc-a",
          stage: "Transcribe",
          policy: DEFAULT_RECORDING_POLICY,
          policyVersion: 1,
          routing: { kind: "AnyEligible" },
          preferredProviderId: "local:whisper-cpp",
          enqueuedAtMs: tick(),
        },
        {
          stage: "Transcribe",
          recordingId: "rec-conc-a",
          tracks: [
            {
              trackRole: "local_mic",
              audioPath: join(workDir, "older-conc-a.ogg"),
              audioBytes: ogg,
              mimeType: "audio/ogg",
            },
          ],
        },
      );

      const reqA = services.worker.generateMinutes({
        recordingId: "rec-conc-a",
        textProviderId: "local:ollama",
      });
      await olderStarted;
      const reqB = services.worker.generateMinutes({
        recordingId: "rec-conc-b",
        textProviderId: "local:ollama",
      });
      const [resA, resB] = await Promise.all([reqA, reqB]);
      expect(resA.ok ? "ok" : resA.error).toBe("ok");
      expect(resB.ok ? "ok" : resB.error).toBe("ok");
      if (resA.ok && resB.ok) {
        expect(resA.value.artefact.summary).toBe(
          "Concurrent summary for rec-conc-a",
        );
        expect(resB.value.artefact.summary).toBe(
          "Concurrent summary for rec-conc-b",
        );
      }

      await services.metadata.enqueueTranscription(
        "rec-backlog-target",
        tick(),
      );
      for (let i = 0; i < 68; i++) {
        const queued = await services.queue.enqueue(
          {
            jobId: `job:backlog-stt-${i}`,
            recordingId: "rec-conc-a",
            stage: "Transcribe",
            policy: DEFAULT_RECORDING_POLICY,
            policyVersion: 1,
            routing: { kind: "AnyEligible" },
            preferredProviderId: "local:whisper-cpp",
            enqueuedAtMs: tick(),
          },
          {
            stage: "Transcribe",
            recordingId: "rec-conc-a",
            tracks: [
              {
                trackRole: "local_mic",
                audioPath: join(workDir, `backlog-${i}.ogg`),
                audioBytes: ogg,
                mimeType: "audio/ogg",
              },
            ],
          },
        );
        expect(queued.ok).toBe(true);
      }

      const backlogRes = await services.worker.generateMinutes({
        recordingId: "rec-backlog-target",
        transcribeFirst: true,
        audioProviderId: "local:whisper-cpp",
        textProviderId: "local:ollama",
      });
      expect(backlogRes.ok ? "ok" : backlogRes.error).toBe("ok");
      const metaAfterBacklog =
        await services.metadata.listQueuedTranscriptions();
      expect(metaAfterBacklog.ok).toBe(true);
      if (metaAfterBacklog.ok) {
        const targetMeta = metaAfterBacklog.value.find(
          (item) => item.recordingId === "rec-backlog-target",
        );
        expect(targetMeta?.status).toBe("completed");
      }

      await services.metadata.enqueueTranscription("rec-reuse-target", tick());
      const preQueuedStt = await services.queue.enqueue(
        {
          jobId: "job:prequeued-reuse-stt",
          recordingId: "rec-reuse-target",
          stage: "Transcribe",
          policy: DEFAULT_RECORDING_POLICY,
          policyVersion: 1,
          routing: { kind: "AnyEligible" },
          preferredProviderId: "local:whisper-cpp",
          enqueuedAtMs: tick(),
        },
        {
          stage: "Transcribe",
          recordingId: "rec-reuse-target",
          tracks: [
            {
              trackRole: "local_mic",
              audioPath: join(workDir, "reuse-existing.ogg"),
              audioBytes: ogg,
              mimeType: "audio/ogg",
            },
          ],
        },
      );
      expect(preQueuedStt.ok).toBe(true);

      const reuseRes = await services.worker.generateMinutes({
        recordingId: "rec-reuse-target",
        transcribeFirst: true,
        audioProviderId: "local:whisper-cpp",
        textProviderId: "local:ollama",
      });
      expect(reuseRes.ok ? "ok" : reuseRes.error).toBe("ok");
      expect(reuseSttRuns).toBe(1);
      const queueAfterReuse = await services.worker.getQueueStatus();
      expect(queueAfterReuse.ok).toBe(true);
      if (queueAfterReuse.ok) {
        const reuseJobs = queueAfterReuse.value.jobs.filter(
          (job) =>
            job.recordingId === "rec-reuse-target" &&
            job.stage === "Transcribe",
        );
        expect(reuseJobs.length).toBe(1);
      }

      await services.vault.createRecording({
        recordingId: "rec-leased-stall",
        title: "Externally Leased Stall",
        source: "desktop_macos",
        durationMs: 4_000,
        createdAtMs: tick(),
      });
      await services.vault.attachTrack({
        recordingId: "rec-leased-stall",
        trackRole: "local_mic",
        blobId: stored.value.blobId,
      });
      await services.metadata.enqueueTranscription("rec-leased-stall", tick());
      const extSttEnq = await services.queue.enqueue(
        {
          jobId: "job:ext-leased-stt",
          recordingId: "rec-leased-stall",
          stage: "Transcribe",
          policy: DEFAULT_RECORDING_POLICY,
          policyVersion: 1,
          routing: { kind: "AnyEligible" },
          preferredProviderId: "local:whisper-cpp",
          enqueuedAtMs: tick(),
        },
        {
          stage: "Transcribe",
          recordingId: "rec-leased-stall",
          tracks: [
            {
              trackRole: "local_mic",
              audioPath: join(workDir, "ext-leased.ogg"),
              audioBytes: ogg,
              mimeType: "audio/ogg",
            },
          ],
        },
      );
      expect(extSttEnq.ok).toBe(true);
      const extWorkerId = parseWorkerId("external:peer-worker");
      expect(extWorkerId.ok).toBe(true);
      if (!extWorkerId.ok) return;
      const extLease = await services.queue.leaseNext(
        {
          workerId: extWorkerId.value,
          deviceId: "peer-device",
          deviceClass: "desktop_cpu",
          locality: "local",
          isOwnerDevice: true,
          capabilities: {
            stages: ["Transcribe"],
            providers: [
              {
                providerId: "local:whisper-cpp",
                locality: "local",
                stages: ["Transcribe"],
              },
            ],
          },
          leaseTtlMs: 60_000,
        },
        tick(),
      );
      expect(extLease.ok && extLease.value !== undefined).toBe(true);

      const stalledRes = await services.worker.generateMinutes({
        recordingId: "rec-leased-stall",
        transcribeFirst: true,
        audioProviderId: "local:whisper-cpp",
        textProviderId: "local:ollama",
      });
      expect(stalledRes.ok).toBe(false);
      if (!stalledRes.ok) {
        expect(stalledRes.error.kind).toBe("storage-error");
      }
      const queueAfterStall = await services.queue.getState();
      expect(queueAfterStall.ok).toBe(true);
      if (queueAfterStall.ok) {
        expect(
          queueAfterStall.value.jobs["job:ext-leased-stt"]?.state.status,
        ).toBe("Leased");
      }
      const metaAfterStall = await services.metadata.listQueuedTranscriptions();
      expect(metaAfterStall.ok).toBe(true);
      if (metaAfterStall.ok) {
        const stalledMeta = metaAfterStall.value.find(
          (item) => item.recordingId === "rec-leased-stall",
        );
        expect(stalledMeta?.status).toBe("running");
      }
    } finally {
      services.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("retranscribing without word timings clears stale desktop_segment_words and buildTranscriptLines rejects mismatched stale words", async () => {
    const staleViewLines = buildTranscriptLines([
      {
        segmentId: "seg-stale-direct",
        recordingId: "rec-stale-direct",
        trackRole: "local_mic",
        speakerLabel: "Vault Owner",
        startMs: 0,
        endMs: 2_000,
        text: "new wording",
        revision: 2,
        words: [
          { word: "old", startMs: 30, endMs: 90 },
          { word: "timings", startMs: 1_830, endMs: 1_940 },
        ],
      },
    ]);
    expect(staleViewLines[0]?.words?.map((w) => w.text)).toEqual([
      "new",
      "wording",
    ]);

    const workDir = await mkdtemp(join(tmpdir(), "cominutes-retranscribe-"));
    let clock = 1_760_230_000_000;
    const tick = (): number => {
      clock += 100;
      return clock;
    };
    let includeTimings = true;

    const commandRunner: CommandRunner = async () => ({
      exitCode: 0,
      stdout: JSON.stringify({
        transcription: [
          {
            offsets: { from: 0, to: 2_000 },
            ...(includeTimings
              ? {
                  tokens: [
                    { text: "old", offsets: { from: 30, to: 90 } },
                    { text: "timings", offsets: { from: 1_830, to: 1_940 } },
                  ],
                }
              : {}),
            text: includeTimings ? "old timings" : "new wording",
          },
        ],
      }),
      stderr: "",
    });

    const httpFetcher: HttpFetcher = async (request) => {
      const bodyText =
        typeof request.body === "string"
          ? request.body
          : new TextDecoder().decode(request.body);
      const parsed: unknown = JSON.parse(bodyText);
      let userPrompt = "";
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        "messages" in parsed &&
        Array.isArray(parsed.messages)
      ) {
        for (const msg of parsed.messages) {
          if (
            typeof msg === "object" &&
            msg !== null &&
            "role" in msg &&
            msg.role === "user" &&
            "content" in msg &&
            typeof msg.content === "string"
          ) {
            userPrompt = msg.content;
          }
        }
      }
      const segMatch =
        /^\[([^|\]]+)\s*\|\s*(local_mic|system_audio|plaud_mixed)\s*\|\s*(\d+)-(\d+)\s*\|\s*[^\]]+\]\s*(.+)$/m.exec(
          userPrompt,
        );
      const segmentId = segMatch?.[1]?.trim() ?? "seg-0";
      const trackRole = segMatch?.[2] ?? "local_mic";
      const startMs = Number(segMatch?.[3] ?? "0");
      const endMs = Number(segMatch?.[4] ?? "2000");
      const text = segMatch?.[5]?.trim() ?? "Transcript";
      const payload = JSON.stringify({
        summary: `Summary for ${text}`,
        decisions: [
          {
            text: `Decision from ${text}`,
            citation: {
              recordingId: "rec-words-clear",
              segmentId,
              trackRole,
              startMs,
              endMs,
              quote: text,
            },
          },
        ],
        actionItems: [],
        topics: [],
        citations: [
          {
            recordingId: "rec-words-clear",
            segmentId,
            trackRole,
            startMs,
            endMs,
            quote: text,
          },
        ],
      });
      return {
        status: 200,
        bodyText: JSON.stringify({
          message: { role: "assistant", content: payload },
        }),
      };
    };

    const services = await createDesktopServices({
      userDataDir: workDir,
      safeStorage: makeFakeSafeStorage(),
      platform: "darwin",
      disableFfmpeg: true,
      commandRunner,
      httpFetcher,
      nowMs: tick,
    });

    try {
      const ogg = buildSyntheticOggOpus({
        trackRole: "local_mic",
        channelCount: 1,
        frameCount: 20,
        serial: 0x6202,
      });
      const stored = await services.blobStore.putBlob({ chunks: [ogg] });
      expect(stored.ok).toBe(true);
      if (!stored.ok) return;
      await services.vault.recordBlob(stored.value, tick());
      await services.vault.createRecording({
        recordingId: "rec-words-clear",
        title: "Retranscribe Word Timings",
        source: "desktop_macos",
        durationMs: 4_000,
        createdAtMs: tick(),
      });
      await services.vault.attachTrack({
        recordingId: "rec-words-clear",
        trackRole: "local_mic",
        blobId: stored.value.blobId,
      });

      includeTimings = true;
      const firstRun = await services.worker.generateMinutes({
        recordingId: "rec-words-clear",
        transcribeFirst: true,
        audioProviderId: "local:whisper-cpp",
        textProviderId: "local:ollama",
      });
      expect(firstRun.ok ? "ok" : firstRun.error).toBe("ok");
      const firstDetail =
        await services.workspace.getRecording("rec-words-clear");
      expect(firstDetail.ok).toBe(true);
      if (!firstDetail.ok) return;
      const firstLines = buildTranscriptLines(firstDetail.value.segments);
      expect(firstLines[0]?.words?.[1]?.startMs).toBe(1_830);
      expect(firstLines[0]?.words?.map((w) => w.text).join(" ")).toBe(
        "old timings",
      );

      includeTimings = false;
      const secondRun = await services.worker.generateMinutes({
        recordingId: "rec-words-clear",
        transcribeFirst: true,
        audioProviderId: "local:whisper-cpp",
        textProviderId: "local:ollama",
      });
      expect(secondRun.ok ? "ok" : secondRun.error).toBe("ok");

      const storedWordsAfter =
        await services.metadata.listSegmentWords("rec-words-clear");
      expect(storedWordsAfter.ok).toBe(true);
      if (storedWordsAfter.ok) {
        expect(storedWordsAfter.value.size).toBe(0);
      }
      const secondDetail =
        await services.workspace.getRecording("rec-words-clear");
      expect(secondDetail.ok).toBe(true);
      if (!secondDetail.ok) return;
      const secondLines = buildTranscriptLines(secondDetail.value.segments);
      expect(secondLines[0]?.text).toBe("new wording");
      expect(secondLines[0]?.words?.map((w) => w.text).join(" ")).toBe(
        "new wording",
      );
    } finally {
      services.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("worker ignores stale cached outcomes after requeueForNewRevision", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-requeue-model-"));
    let clock = 1_760_240_000_000;
    const tick = (): number => {
      clock += 100;
      return clock;
    };
    let transcriptText = "old timings";
    const observedModels: string[] = [];

    const commandRunner: CommandRunner = async (request) => {
      const modelFlagIndex = request.args.indexOf("-m");
      if (modelFlagIndex >= 0) {
        const modelArg = request.args[modelFlagIndex + 1];
        if (modelArg !== undefined) {
          observedModels.push(modelArg);
        }
      }
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          transcription: [
            {
              offsets: { from: 0, to: 2_000 },
              text: transcriptText,
            },
          ],
        }),
        stderr: "",
      };
    };

    const httpFetcher: HttpFetcher = async (request) => {
      const bodyText =
        typeof request.body === "string"
          ? request.body
          : new TextDecoder().decode(request.body);
      const parsed: unknown = JSON.parse(bodyText);
      let userPrompt = "";
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        "messages" in parsed &&
        Array.isArray(parsed.messages)
      ) {
        for (const msg of parsed.messages) {
          if (
            typeof msg === "object" &&
            msg !== null &&
            "role" in msg &&
            msg.role === "user" &&
            "content" in msg &&
            typeof msg.content === "string"
          ) {
            userPrompt = msg.content;
          }
        }
      }
      const recMatch = /^Recording:\s*(\S+)/m.exec(userPrompt);
      const recId = recMatch?.[1] ?? "unknown";
      const segMatch =
        /^\[([^|\]]+)\s*\|\s*(local_mic|system_audio|plaud_mixed)\s*\|\s*(\d+)-(\d+)\s*\|\s*[^\]]+\]\s*(.+)$/m.exec(
          userPrompt,
        );
      const segmentId = segMatch?.[1]?.trim() ?? "seg-0";
      const trackRole = segMatch?.[2] ?? "local_mic";
      const startMs = Number(segMatch?.[3] ?? "0");
      const endMs = Number(segMatch?.[4] ?? "2000");
      const text = segMatch?.[5]?.trim() ?? "Transcript";
      const payload = JSON.stringify({
        summary: `Summary for ${text}`,
        decisions: [
          {
            text: `Decision for ${text}`,
            citation: {
              recordingId: recId,
              segmentId,
              trackRole,
              startMs,
              endMs,
              quote: text,
            },
          },
        ],
        actionItems: [],
        topics: [],
        citations: [
          {
            recordingId: recId,
            segmentId,
            trackRole,
            startMs,
            endMs,
            quote: text,
          },
        ],
      });
      return {
        status: 200,
        bodyText: JSON.stringify({
          message: { role: "assistant", content: payload },
        }),
      };
    };

    const services = await createDesktopServices({
      userDataDir: workDir,
      safeStorage: makeFakeSafeStorage(),
      platform: "darwin",
      disableFfmpeg: true,
      commandRunner,
      httpFetcher,
      nowMs: tick,
    });

    try {
      const ogg = buildSyntheticOggOpus({
        trackRole: "local_mic",
        channelCount: 1,
        frameCount: 20,
        serial: 0x6303,
      });
      const stored = await services.blobStore.putBlob({ chunks: [ogg] });
      expect(stored.ok).toBe(true);
      if (!stored.ok) return;
      await services.vault.recordBlob(stored.value, tick());
      await services.vault.createRecording({
        recordingId: "rec-requeue-fresh",
        title: "Requeue Fresh Transcript",
        source: "desktop_macos",
        durationMs: 4_000,
        createdAtMs: tick(),
      });
      await services.vault.attachTrack({
        recordingId: "rec-requeue-fresh",
        trackRole: "local_mic",
        blobId: stored.value.blobId,
      });

      const firstRun = await services.worker.generateMinutes({
        recordingId: "rec-requeue-fresh",
        transcribeFirst: true,
        audioProviderId: "local:whisper-cpp",
        textProviderId: "local:ollama",
      });
      expect(firstRun.ok ? "ok" : firstRun.error).toBe("ok");
      if (!firstRun.ok) return;
      expect(firstRun.value.artefact.summary).toBe("Summary for old timings");

      const queueAfterFirst = await services.queue.getState();
      expect(queueAfterFirst.ok).toBe(true);
      if (!queueAfterFirst.ok) return;
      const sttJobId = queueAfterFirst.value.jobOrder.find((id) => {
        const job = queueAfterFirst.value.jobs[id];
        return (
          job !== undefined &&
          job.recordingId === "rec-requeue-fresh" &&
          job.stage === "Transcribe"
        );
      });
      expect(sttJobId).toBeDefined();
      if (sttJobId === undefined) return;

      transcriptText = "new wording";
      const requeued = await services.queue.requeueForNewRevision(
        sttJobId,
        tick(),
      );
      expect(requeued.ok).toBe(true);

      const secondRun = await services.worker.generateMinutes({
        recordingId: "rec-requeue-fresh",
        transcribeFirst: true,
        audioProviderId: "local:whisper-cpp",
        textProviderId: "local:ollama",
      });
      expect(secondRun.ok ? "ok" : secondRun.error).toBe("ok");
      if (!secondRun.ok) return;
      expect(secondRun.value.artefact.summary).toBe("Summary for new wording");
    } finally {
      services.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("worker enqueues a fresh Transcribe job when configured audio model changes instead of reusing prior-model job", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-model-change-"));
    let clock = 1_760_245_000_000;
    const tick = (): number => {
      clock += 100;
      return clock;
    };
    const observedModels: string[] = [];

    const commandRunner: CommandRunner = async (request) => {
      const modelFlagIndex = request.args.indexOf("-m");
      const modelArg =
        modelFlagIndex >= 0 ? request.args[modelFlagIndex + 1] : undefined;
      if (modelArg !== undefined) {
        observedModels.push(modelArg);
      }
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          transcription: [
            {
              offsets: { from: 0, to: 2_000 },
              text: `Transcript from ${modelArg ?? "default"}`,
            },
          ],
        }),
        stderr: "",
      };
    };

    const httpFetcher: HttpFetcher = async (request) => {
      const bodyText =
        typeof request.body === "string"
          ? request.body
          : new TextDecoder().decode(request.body);
      const parsed: unknown = JSON.parse(bodyText);
      let userPrompt = "";
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        "messages" in parsed &&
        Array.isArray(parsed.messages)
      ) {
        for (const msg of parsed.messages) {
          if (
            typeof msg === "object" &&
            msg !== null &&
            "role" in msg &&
            msg.role === "user" &&
            "content" in msg &&
            typeof msg.content === "string"
          ) {
            userPrompt = msg.content;
          }
        }
      }
      const segMatch =
        /^\[([^|\]]+)\s*\|\s*(local_mic|system_audio|plaud_mixed)\s*\|\s*(\d+)-(\d+)\s*\|\s*[^\]]+\]\s*(.+)$/m.exec(
          userPrompt,
        );
      const segmentId = segMatch?.[1]?.trim() ?? "seg-0";
      const trackRole = segMatch?.[2] ?? "local_mic";
      const startMs = Number(segMatch?.[3] ?? "0");
      const endMs = Number(segMatch?.[4] ?? "2000");
      const text = segMatch?.[5]?.trim() ?? "Transcript";
      const payload = JSON.stringify({
        summary: `Summary for ${text}`,
        decisions: [
          {
            text: `Decision for ${text}`,
            citation: {
              recordingId: "rec-model-change",
              segmentId,
              trackRole,
              startMs,
              endMs,
              quote: text,
            },
          },
        ],
        actionItems: [],
        topics: [],
        citations: [
          {
            recordingId: "rec-model-change",
            segmentId,
            trackRole,
            startMs,
            endMs,
            quote: text,
          },
        ],
      });
      return {
        status: 200,
        bodyText: JSON.stringify({
          message: { role: "assistant", content: payload },
        }),
      };
    };

    const services = await createDesktopServices({
      userDataDir: workDir,
      safeStorage: makeFakeSafeStorage(),
      platform: "darwin",
      disableFfmpeg: true,
      commandRunner,
      httpFetcher,
      nowMs: tick,
    });

    try {
      const ogg = buildSyntheticOggOpus({
        trackRole: "local_mic",
        channelCount: 1,
        frameCount: 20,
        serial: 0x6304,
      });
      const stored = await services.blobStore.putBlob({ chunks: [ogg] });
      expect(stored.ok).toBe(true);
      if (!stored.ok) return;
      await services.vault.recordBlob(stored.value, tick());
      await services.vault.createRecording({
        recordingId: "rec-model-change",
        title: "Audio Model Change",
        source: "desktop_macos",
        durationMs: 4_000,
        createdAtMs: tick(),
      });
      await services.vault.attachTrack({
        recordingId: "rec-model-change",
        trackRole: "local_mic",
        blobId: stored.value.blobId,
      });

      const priorQueued = await services.queue.enqueue(
        {
          jobId: "job:prior-model-stt",
          recordingId: "rec-model-change",
          stage: "Transcribe",
          policy: DEFAULT_RECORDING_POLICY,
          policyVersion: 1,
          routing: { kind: "AnyEligible" },
          preferredProviderId: "local:whisper-cpp",
          enqueuedAtMs: tick(),
        },
        {
          stage: "Transcribe",
          recordingId: "rec-model-change",
          tracks: [
            {
              trackRole: "local_mic",
              audioPath: join(workDir, "prior-model.ogg"),
              audioBytes: ogg,
              mimeType: "audio/ogg",
            },
          ],
          modelId: "prior-model",
        },
      );
      expect(priorQueued.ok).toBe(true);

      const currentRouting = await services.metadata.getProviderRouting();
      expect(currentRouting.ok).toBe(true);
      if (!currentRouting.ok) return;
      const savedRouting = await services.metadata.saveProviderRouting(
        {
          audioProviderId: currentRouting.value.audioProviderId,
          audioModelId: "updated-model",
          textProviderId: currentRouting.value.textProviderId,
          textModelId: currentRouting.value.textModelId,
          ollamaEndpoint: currentRouting.value.ollamaEndpoint,
          mlxEndpoint: currentRouting.value.mlxEndpoint,
          llamaCppEndpoint: currentRouting.value.llamaCppEndpoint,
          openAiCompatibleBaseUrl: currentRouting.value.openAiCompatibleBaseUrl,
        },
        tick(),
      );
      expect(savedRouting.ok).toBe(true);

      const modelChangeRun = await services.worker.generateMinutes({
        recordingId: "rec-model-change",
        transcribeFirst: true,
        audioProviderId: "local:whisper-cpp",
        textProviderId: "local:ollama",
      });
      expect(modelChangeRun.ok ? "ok" : modelChangeRun.error).toBe("ok");
      if (!modelChangeRun.ok) return;
      expect(observedModels[observedModels.length - 1]).toBe("updated-model");
      expect(modelChangeRun.value.artefact.summary).toBe(
        "Summary for Transcript from updated-model",
      );
    } finally {
      services.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("retranscription from two segments down to one atomically deletes obsolete segments, FTS5 entries, and word timings before Minutes generation", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-retrans-shrink-"));
    let clock = 1_760_250_000_000;
    const tick = (): number => {
      clock += 100;
      return clock;
    };
    let pass = 1;
    const observedMinutesPrompts: string[] = [];

    const commandRunner: CommandRunner = async () => ({
      exitCode: 0,
      stdout: JSON.stringify({
        transcription:
          pass === 1
            ? [
                {
                  offsets: { from: 0, to: 1_500 },
                  tokens: [
                    { text: "Opening", offsets: { from: 50, to: 600 } },
                    { text: "line.", offsets: { from: 700, to: 1_400 } },
                  ],
                  text: "Opening line.",
                },
                {
                  offsets: { from: 1_600, to: 3_000 },
                  tokens: [
                    { text: "Obsolete", offsets: { from: 1_650, to: 2_200 } },
                    { text: "ending.", offsets: { from: 2_300, to: 2_900 } },
                  ],
                  text: "Obsolete ending.",
                },
              ]
            : [
                {
                  offsets: { from: 0, to: 1_800 },
                  tokens: [
                    { text: "Fresh", offsets: { from: 100, to: 500 } },
                    { text: "single", offsets: { from: 600, to: 1_100 } },
                    { text: "line.", offsets: { from: 1_200, to: 1_700 } },
                  ],
                  text: "Fresh single line.",
                },
              ],
      }),
      stderr: "",
    });

    const httpFetcher: HttpFetcher = async (request) => {
      const bodyText =
        typeof request.body === "string"
          ? request.body
          : new TextDecoder().decode(request.body);
      const parsed: unknown = JSON.parse(bodyText);
      let userPrompt = "";
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        "messages" in parsed &&
        Array.isArray(parsed.messages)
      ) {
        for (const msg of parsed.messages) {
          if (
            typeof msg === "object" &&
            msg !== null &&
            "role" in msg &&
            msg.role === "user" &&
            "content" in msg &&
            typeof msg.content === "string"
          ) {
            userPrompt = msg.content;
          }
        }
      }
      observedMinutesPrompts.push(userPrompt);
      const segMatch =
        /^\[([^|\]]+)\s*\|\s*(local_mic|system_audio|plaud_mixed)\s*\|\s*(\d+)-(\d+)\s*\|\s*[^\]]+\]\s*(.+)$/m.exec(
          userPrompt,
        );
      const segmentId = segMatch?.[1]?.trim() ?? "seg-0";
      const trackRole = segMatch?.[2] ?? "local_mic";
      const startMs = Number(segMatch?.[3] ?? "0");
      const endMs = Number(segMatch?.[4] ?? "1800");
      const text = segMatch?.[5]?.trim() ?? "Transcript";
      const payload = JSON.stringify({
        summary: `Summary for ${text}`,
        decisions: [
          {
            text: `Decision from ${text}`,
            citation: {
              recordingId: "rec-shrink-transcript",
              segmentId,
              trackRole,
              startMs,
              endMs,
              quote: text,
            },
          },
        ],
        actionItems: [],
        topics: [],
        citations: [
          {
            recordingId: "rec-shrink-transcript",
            segmentId,
            trackRole,
            startMs,
            endMs,
            quote: text,
          },
        ],
      });
      return {
        status: 200,
        bodyText: JSON.stringify({
          message: { role: "assistant", content: payload },
        }),
      };
    };

    const services = await createDesktopServices({
      userDataDir: workDir,
      safeStorage: makeFakeSafeStorage(),
      platform: "darwin",
      disableFfmpeg: true,
      commandRunner,
      httpFetcher,
      nowMs: tick,
    });

    try {
      const ogg = buildSyntheticOggOpus({
        trackRole: "local_mic",
        channelCount: 1,
        frameCount: 20,
        serial: 0x6405,
      });
      const stored = await services.blobStore.putBlob({ chunks: [ogg] });
      expect(stored.ok).toBe(true);
      if (!stored.ok) return;
      await services.vault.recordBlob(stored.value, tick());
      await services.vault.createRecording({
        recordingId: "rec-shrink-transcript",
        title: "Retranscribe Fewer Segments",
        source: "desktop_macos",
        durationMs: 4_000,
        createdAtMs: tick(),
      });
      await services.vault.attachTrack({
        recordingId: "rec-shrink-transcript",
        trackRole: "local_mic",
        blobId: stored.value.blobId,
      });

      pass = 1;
      const firstRun = await services.worker.generateMinutes({
        recordingId: "rec-shrink-transcript",
        transcribeFirst: true,
        audioProviderId: "local:whisper-cpp",
        textProviderId: "local:ollama",
      });
      expect(firstRun.ok ? "ok" : firstRun.error).toBe("ok");

      const obsoleteBefore = await services.vault.searchTranscripts({
        text: "Obsolete",
        limit: 10,
      });
      expect(obsoleteBefore.ok).toBe(true);
      if (obsoleteBefore.ok) {
        expect(obsoleteBefore.value).toHaveLength(1);
      }

      pass = 2;
      const secondRun = await services.worker.generateMinutes({
        recordingId: "rec-shrink-transcript",
        transcribeFirst: true,
        audioProviderId: "local:whisper-cpp",
        textProviderId: "local:ollama",
      });
      expect(secondRun.ok ? "ok" : secondRun.error).toBe("ok");

      const secondDetail = await services.workspace.getRecording(
        "rec-shrink-transcript",
      );
      expect(secondDetail.ok).toBe(true);
      if (!secondDetail.ok) return;
      expect(secondDetail.value.segments.map((s) => s.text)).toEqual([
        "Fresh single line.",
      ]);

      const secondPrompt = observedMinutesPrompts[1] ?? "";
      expect(secondPrompt).toContain("Fresh single line.");
      expect(secondPrompt).not.toContain("Obsolete ending.");

      const obsoleteAfter = await services.vault.searchTranscripts({
        text: "Obsolete",
        limit: 10,
      });
      expect(obsoleteAfter.ok).toBe(true);
      if (obsoleteAfter.ok) {
        expect(obsoleteAfter.value).toHaveLength(0);
      }

      const freshSearch = await services.vault.searchTranscripts({
        text: "Fresh single",
        limit: 10,
      });
      expect(freshSearch.ok).toBe(true);
      if (freshSearch.ok) {
        expect(freshSearch.value).toHaveLength(1);
      }

      const wordsAfter = await services.metadata.listSegmentWords(
        "rec-shrink-transcript",
      );
      expect(wordsAfter.ok).toBe(true);
      if (wordsAfter.ok) {
        expect(wordsAfter.value.size).toBe(1);
      }

      const ftsIntegrity = await services.sql.exec(
        "INSERT INTO transcript_fts(transcript_fts) VALUES ('integrity-check');",
      );
      expect(ftsIntegrity.ok).toBe(true);
    } finally {
      services.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("worker engine checks every desktop_transcription_queue status write on running, completed, and provider-failure paths", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-status-write-"));
    let clock = 1_760_260_000_000;
    const tick = (): number => {
      clock += 100;
      return clock;
    };
    let failStt = false;

    const commandRunner: CommandRunner = async () => {
      if (failStt) {
        return { exitCode: 1, stdout: "", stderr: "whisper crashed" };
      }
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          transcription: [
            {
              offsets: { from: 0, to: 1_500 },
              text: "Status persistence check.",
            },
          ],
        }),
        stderr: "",
      };
    };

    const httpFetcher: HttpFetcher = async (request) => {
      const bodyText =
        typeof request.body === "string"
          ? request.body
          : new TextDecoder().decode(request.body);
      const parsed: unknown = JSON.parse(bodyText);
      let userPrompt = "";
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        "messages" in parsed &&
        Array.isArray(parsed.messages)
      ) {
        for (const msg of parsed.messages) {
          if (
            typeof msg === "object" &&
            msg !== null &&
            "role" in msg &&
            msg.role === "user" &&
            "content" in msg &&
            typeof msg.content === "string"
          ) {
            userPrompt = msg.content;
          }
        }
      }
      const segMatch =
        /^\[([^|\]]+)\s*\|\s*(local_mic|system_audio|plaud_mixed)\s*\|\s*(\d+)-(\d+)\s*\|\s*[^\]]+\]\s*(.+)$/m.exec(
          userPrompt,
        );
      const segmentId = segMatch?.[1]?.trim() ?? "seg-0";
      const trackRole = segMatch?.[2] ?? "local_mic";
      const startMs = Number(segMatch?.[3] ?? "0");
      const endMs = Number(segMatch?.[4] ?? "1500");
      const text = segMatch?.[5]?.trim() ?? "Transcript";
      const payload = JSON.stringify({
        summary: `Summary for ${text}`,
        decisions: [
          {
            text: `Decision from ${text}`,
            citation: {
              recordingId: "rec-status-err",
              segmentId,
              trackRole,
              startMs,
              endMs,
              quote: text,
            },
          },
        ],
        actionItems: [],
        topics: [],
        citations: [
          {
            recordingId: "rec-status-err",
            segmentId,
            trackRole,
            startMs,
            endMs,
            quote: text,
          },
        ],
      });
      return {
        status: 200,
        bodyText: JSON.stringify({
          message: { role: "assistant", content: payload },
        }),
      };
    };

    const services = await createDesktopServices({
      userDataDir: workDir,
      safeStorage: makeFakeSafeStorage(),
      platform: "darwin",
      disableFfmpeg: true,
      commandRunner,
      httpFetcher,
      nowMs: tick,
    });

    try {
      const ogg = buildSyntheticOggOpus({
        trackRole: "local_mic",
        channelCount: 1,
        frameCount: 20,
        serial: 0x6506,
      });
      const stored = await services.blobStore.putBlob({ chunks: [ogg] });
      expect(stored.ok).toBe(true);
      if (!stored.ok) return;
      await services.vault.recordBlob(stored.value, tick());
      await services.vault.createRecording({
        recordingId: "rec-status-err",
        title: "Status Write Failure Propagation",
        source: "desktop_macos",
        durationMs: 4_000,
        createdAtMs: tick(),
      });
      await services.vault.attachTrack({
        recordingId: "rec-status-err",
        trackRole: "local_mic",
        blobId: stored.value.blobId,
      });
      await services.metadata.enqueueTranscription("rec-status-err", tick());

      const blockRunning = await services.sql.exec(`
        CREATE TRIGGER block_running_status
        BEFORE UPDATE ON desktop_transcription_queue
        WHEN NEW.status = 'running'
        BEGIN
          SELECT RAISE(ABORT, 'blocked-running-status');
        END;
      `);
      expect(blockRunning.ok).toBe(true);

      const runningFailRes = await services.worker.generateMinutes({
        recordingId: "rec-status-err",
        transcribeFirst: true,
        audioProviderId: "local:whisper-cpp",
        textProviderId: "local:ollama",
      });
      expect(runningFailRes.ok).toBe(false);
      if (!runningFailRes.ok) {
        expect(runningFailRes.error.kind).toBe("storage-error");
        if (runningFailRes.error.kind === "storage-error") {
          expect(runningFailRes.error.message).toContain(
            "blocked-running-status",
          );
        }
      }
      await services.sql.exec("DROP TRIGGER block_running_status;");

      const blockCompleted = await services.sql.exec(`
        CREATE TRIGGER block_completed_status
        BEFORE UPDATE ON desktop_transcription_queue
        WHEN NEW.status = 'completed'
        BEGIN
          SELECT RAISE(ABORT, 'blocked-completed-status');
        END;
      `);
      expect(blockCompleted.ok).toBe(true);

      const completedFailRes = await services.worker.generateMinutes({
        recordingId: "rec-status-err",
        transcribeFirst: true,
        audioProviderId: "local:whisper-cpp",
        textProviderId: "local:ollama",
      });
      expect(completedFailRes.ok).toBe(false);
      if (!completedFailRes.ok) {
        expect(completedFailRes.error.kind).toBe("storage-error");
        if (completedFailRes.error.kind === "storage-error") {
          expect(completedFailRes.error.message).toContain(
            "blocked-completed-status",
          );
        }
      }
      const queuedAfterCompletedFail =
        await services.metadata.listQueuedTranscriptions();
      expect(queuedAfterCompletedFail.ok).toBe(true);
      if (queuedAfterCompletedFail.ok) {
        expect(queuedAfterCompletedFail.value[0]?.status).toBe("failed");
      }
      await services.sql.exec("DROP TRIGGER block_completed_status;");

      const blockFailed = await services.sql.exec(`
        CREATE TRIGGER block_failed_status
        BEFORE UPDATE ON desktop_transcription_queue
        WHEN NEW.status = 'failed'
        BEGIN
          SELECT RAISE(ABORT, 'blocked-failed-status');
        END;
      `);
      expect(blockFailed.ok).toBe(true);

      failStt = true;
      const providerAndStatusFailRes = await services.worker.generateMinutes({
        recordingId: "rec-status-err",
        transcribeFirst: true,
        audioProviderId: "local:whisper-cpp",
        textProviderId: "local:ollama",
      });
      expect(providerAndStatusFailRes.ok).toBe(false);
      if (!providerAndStatusFailRes.ok) {
        const errorText =
          "message" in providerAndStatusFailRes.error
            ? providerAndStatusFailRes.error.message
            : providerAndStatusFailRes.error.kind;
        expect(errorText).toContain("command-failed");
        expect(errorText).toContain("blocked-failed-status");
      }
    } finally {
      services.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("buildTranscriptLines enforces exact per-word token equality and valid monotonic in-range timings", () => {
    const boundaryMismatch = buildTranscriptLines([
      {
        segmentId: "seg-boundary",
        recordingId: "rec-words",
        trackRole: "local_mic",
        speakerLabel: "Vault Owner",
        startMs: 1_000,
        endMs: 2_000,
        text: "now here",
        revision: 2,
        words: [{ word: "nowhere", startMs: 1_050, endMs: 1_150 }],
      },
    ]);
    expect(boundaryMismatch[0]?.words).toEqual([
      { text: "now", startMs: 1_000, endMs: 1_500 },
      { text: "here", startMs: 1_500, endMs: 2_000 },
    ]);

    const mergedWhitespaceToken = buildTranscriptLines([
      {
        segmentId: "seg-space-token",
        recordingId: "rec-words",
        trackRole: "local_mic",
        speakerLabel: "Vault Owner",
        startMs: 1_000,
        endMs: 2_000,
        text: "now here",
        revision: 2,
        words: [{ word: "now here", startMs: 1_050, endMs: 1_950 }],
      },
    ]);
    expect(mergedWhitespaceToken[0]?.words).toEqual([
      { text: "now", startMs: 1_000, endMs: 1_500 },
      { text: "here", startMs: 1_500, endMs: 2_000 },
    ]);

    const outOfRangeEarly = buildTranscriptLines([
      {
        segmentId: "seg-early",
        recordingId: "rec-words",
        trackRole: "local_mic",
        speakerLabel: "Vault Owner",
        startMs: 1_000,
        endMs: 2_000,
        text: "nowhere",
        revision: 2,
        words: [{ word: "nowhere", startMs: 10, endMs: 80 }],
      },
    ]);
    expect(outOfRangeEarly[0]?.words).toEqual([
      { text: "nowhere", startMs: 1_000, endMs: 2_000 },
    ]);

    const outOfRangeLate = buildTranscriptLines([
      {
        segmentId: "seg-late",
        recordingId: "rec-words",
        trackRole: "local_mic",
        speakerLabel: "Vault Owner",
        startMs: 1_000,
        endMs: 2_000,
        text: "alpha beta",
        revision: 2,
        words: [
          { word: "alpha", startMs: 1_000, endMs: 1_400 },
          { word: "beta", startMs: 1_500, endMs: 2_050 },
        ],
      },
    ]);
    expect(outOfRangeLate[0]?.words).toEqual([
      { text: "alpha", startMs: 1_000, endMs: 1_500 },
      { text: "beta", startMs: 1_500, endMs: 2_000 },
    ]);

    const nonMonotonic = buildTranscriptLines([
      {
        segmentId: "seg-non-mono",
        recordingId: "rec-words",
        trackRole: "local_mic",
        speakerLabel: "Vault Owner",
        startMs: 1_000,
        endMs: 2_000,
        text: "alpha beta",
        revision: 2,
        words: [
          { word: "alpha", startMs: 1_600, endMs: 1_900 },
          { word: "beta", startMs: 1_200, endMs: 1_500 },
        ],
      },
    ]);
    expect(nonMonotonic[0]?.words).toEqual([
      { text: "alpha", startMs: 1_000, endMs: 1_500 },
      { text: "beta", startMs: 1_500, endMs: 2_000 },
    ]);

    const invertedWord = buildTranscriptLines([
      {
        segmentId: "seg-inverted",
        recordingId: "rec-words",
        trackRole: "local_mic",
        speakerLabel: "Vault Owner",
        startMs: 1_000,
        endMs: 2_000,
        text: "alpha beta",
        revision: 2,
        words: [
          { word: "alpha", startMs: 1_400, endMs: 1_300 },
          { word: "beta", startMs: 1_500, endMs: 1_900 },
        ],
      },
    ]);
    expect(invertedWord[0]?.words).toEqual([
      { text: "alpha", startMs: 1_000, endMs: 1_500 },
      { text: "beta", startMs: 1_500, endMs: 2_000 },
    ]);

    const nonFinite = buildTranscriptLines([
      {
        segmentId: "seg-nan",
        recordingId: "rec-words",
        trackRole: "local_mic",
        speakerLabel: "Vault Owner",
        startMs: 1_000,
        endMs: 2_000,
        text: "alpha beta",
        revision: 2,
        words: [
          { word: "alpha", startMs: Number.NaN, endMs: 1_400 },
          { word: "beta", startMs: 1_500, endMs: 1_900 },
        ],
      },
    ]);
    expect(nonFinite[0]?.words).toEqual([
      { text: "alpha", startMs: 1_000, endMs: 1_500 },
      { text: "beta", startMs: 1_500, endMs: 2_000 },
    ]);

    const validInRange = buildTranscriptLines([
      {
        segmentId: "seg-valid",
        recordingId: "rec-words",
        trackRole: "local_mic",
        speakerLabel: "Vault Owner",
        startMs: 1_000,
        endMs: 2_000,
        text: "alpha beta",
        revision: 2,
        words: [
          { word: "alpha", startMs: 1_050, endMs: 1_350 },
          { word: "beta", startMs: 1_550, endMs: 1_950 },
        ],
      },
    ]);
    expect(validInRange[0]?.words).toEqual([
      { text: "alpha", startMs: 1_050, endMs: 1_350 },
      { text: "beta", startMs: 1_550, endMs: 1_950 },
    ]);
  });

  test("worker engine surfaces failed-status persistence errors on exceptional aborts without unhandled rejections", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-status-abort-"));
    let clock = 1_760_270_000_000;
    const tick = (): number => {
      clock += 100;
      return clock;
    };

    const commandRunner: CommandRunner = async () => ({
      exitCode: 0,
      stdout: JSON.stringify({
        transcription: [
          {
            offsets: { from: 0, to: 1_500 },
            text: "Exceptional abort test.",
          },
        ],
      }),
      stderr: "",
    });

    const httpFetcher: HttpFetcher = async () => ({
      status: 200,
      bodyText: JSON.stringify({
        message: { role: "assistant", content: "{}" },
      }),
    });

    const services = await createDesktopServices({
      userDataDir: workDir,
      safeStorage: makeFakeSafeStorage(),
      platform: "darwin",
      disableFfmpeg: true,
      commandRunner,
      httpFetcher,
      nowMs: tick,
    });

    const unhandledRejections: unknown[] = [];
    const onUnhandledRejection = (reason: unknown): void => {
      unhandledRejections.push(reason);
    };
    process.on("unhandledRejection", onUnhandledRejection);

    try {
      const ogg = buildSyntheticOggOpus({
        trackRole: "local_mic",
        channelCount: 1,
        frameCount: 20,
        serial: 0x6607,
      });
      const stored = await services.blobStore.putBlob({ chunks: [ogg] });
      expect(stored.ok).toBe(true);
      if (!stored.ok) return;
      await services.vault.recordBlob(stored.value, tick());

      await services.vault.createRecording({
        recordingId: "rec-throw-abort",
        title: "Recording rec-throw-abort",
        source: "desktop_macos",
        durationMs: 4_000,
        createdAtMs: tick(),
      });
      await services.vault.attachTrack({
        recordingId: "rec-throw-abort",
        trackRole: "local_mic",
        blobId: stored.value.blobId,
      });
      await services.metadata.enqueueTranscription("rec-throw-abort", tick());

      const blockFailed = await services.sql.exec(`
        CREATE TRIGGER block_failed_status_abort
        BEFORE UPDATE ON desktop_transcription_queue
        WHEN NEW.status = 'failed'
        BEGIN
          SELECT RAISE(ABORT, 'blocked-failed-status');
        END;
      `);
      expect(blockFailed.ok).toBe(true);

      const throwingWorker = createDesktopWorkerEngine({
        vault: services.vault,
        blobStore: services.blobStore,
        metadata: services.metadata,
        queue: {
          ...services.queue,
          async getArtifact() {
            throw new Error("artifact read threw");
          },
        },
        credentials: services.credentials,
        vaultRootDir: join(workDir, "vault"),
        tempRootDir: join(workDir, "worker-tmp-throw"),
        platform: "darwin",
        nowMs: tick,
        commandRunner,
        httpFetcher,
      });

      const thrownOutcome = await throwingWorker.generateMinutes({
        recordingId: "rec-throw-abort",
        transcribeFirst: true,
        audioProviderId: "local:whisper-cpp",
        textProviderId: "local:ollama",
      });
      await new Promise<void>((resolve) => setTimeout(resolve, 25));

      expect(unhandledRejections).toEqual([]);
      expect(thrownOutcome.ok).toBe(false);
      if (!thrownOutcome.ok) {
        expect(thrownOutcome.error.kind).toBe("storage-error");
        if (thrownOutcome.error.kind === "storage-error") {
          expect(thrownOutcome.error.message).toContain("artifact read threw");
          expect(thrownOutcome.error.message).toContain(
            "blocked-failed-status",
          );
        }
      }

      await services.sql.exec("DROP TRIGGER block_failed_status_abort;");

      const thrownCleanOutcome = await throwingWorker.generateMinutes({
        recordingId: "rec-throw-abort",
        transcribeFirst: true,
        audioProviderId: "local:whisper-cpp",
        textProviderId: "local:ollama",
      });
      await new Promise<void>((resolve) => setTimeout(resolve, 25));
      expect(unhandledRejections).toEqual([]);
      expect(thrownCleanOutcome.ok).toBe(false);
      if (!thrownCleanOutcome.ok) {
        expect(thrownCleanOutcome.error.kind).toBe("storage-error");
        if (thrownCleanOutcome.error.kind === "storage-error") {
          expect(thrownCleanOutcome.error.message).toContain(
            "artifact read threw",
          );
        }
      }
      const queuedAfterCleanThrow =
        await services.metadata.listQueuedTranscriptions();
      expect(queuedAfterCleanThrow.ok).toBe(true);
      if (queuedAfterCleanThrow.ok) {
        const row = queuedAfterCleanThrow.value.find(
          (item) => item.recordingId === "rec-throw-abort",
        );
        expect(row?.status).toBe("failed");
      }
    } finally {
      process.off("unhandledRejection", onUnhandledRejection);
      services.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("exceptional abort reconciliation preserves authoritative queued and leased queue states and combines status persistence errors", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-reconcile-abort-"));
    let clock = 1_760_272_000_000;
    const tick = (): number => {
      clock += 100;
      return clock;
    };

    const commandRunner: CommandRunner = async () => ({
      exitCode: 0,
      stdout: JSON.stringify({
        transcription: [
          {
            offsets: { from: 0, to: 1_500 },
            text: "Reconciled transcript line.",
          },
        ],
      }),
      stderr: "",
    });

    const httpFetcher: HttpFetcher = async (request) => {
      const bodyText =
        typeof request.body === "string"
          ? request.body
          : new TextDecoder().decode(request.body);
      const parsed: unknown = JSON.parse(bodyText);
      let userPrompt = "";
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        "messages" in parsed &&
        Array.isArray(parsed.messages)
      ) {
        for (const msg of parsed.messages) {
          if (
            typeof msg === "object" &&
            msg !== null &&
            "role" in msg &&
            msg.role === "user" &&
            "content" in msg &&
            typeof msg.content === "string"
          ) {
            userPrompt = msg.content;
          }
        }
      }
      const segMatch =
        /^\[([^|\]]+)\s*\|\s*(local_mic|system_audio|plaud_mixed)\s*\|\s*(\d+)-(\d+)\s*\|\s*[^\]]+\]\s*(.+)$/m.exec(
          userPrompt,
        );
      const segmentId = segMatch?.[1]?.trim() ?? "seg-0";
      const trackRole = segMatch?.[2] ?? "local_mic";
      const startMs = Number(segMatch?.[3] ?? "0");
      const endMs = Number(segMatch?.[4] ?? "1500");
      const text = segMatch?.[5]?.trim() ?? "Transcript";
      const payload = JSON.stringify({
        summary: `Summary for ${text}`,
        decisions: [
          {
            text: `Decision from ${text}`,
            citation: {
              recordingId: "rec-transient-getstate",
              segmentId,
              trackRole,
              startMs,
              endMs,
              quote: text,
            },
          },
        ],
        actionItems: [],
        topics: [],
        citations: [
          {
            recordingId: "rec-transient-getstate",
            segmentId,
            trackRole,
            startMs,
            endMs,
            quote: text,
          },
        ],
      });
      return {
        status: 200,
        bodyText: JSON.stringify({
          message: { role: "assistant", content: payload },
        }),
      };
    };

    const services = await createDesktopServices({
      userDataDir: workDir,
      safeStorage: makeFakeSafeStorage(),
      platform: "darwin",
      disableFfmpeg: true,
      commandRunner,
      httpFetcher,
      nowMs: tick,
    });

    const unhandledRejections: unknown[] = [];
    const onUnhandledRejection = (reason: unknown): void => {
      unhandledRejections.push(reason);
    };
    process.on("unhandledRejection", onUnhandledRejection);

    try {
      const ogg = buildSyntheticOggOpus({
        trackRole: "local_mic",
        channelCount: 1,
        frameCount: 20,
        serial: 0x6611,
      });
      const stored = await services.blobStore.putBlob({ chunks: [ogg] });
      expect(stored.ok).toBe(true);
      if (!stored.ok) return;
      await services.vault.recordBlob(stored.value, tick());

      await services.vault.createRecording({
        recordingId: "rec-transient-getstate",
        title: "Transient Queue GetState Rejection",
        source: "desktop_macos",
        durationMs: 4_000,
        createdAtMs: tick(),
      });
      await services.vault.attachTrack({
        recordingId: "rec-transient-getstate",
        trackRole: "local_mic",
        blobId: stored.value.blobId,
      });
      await services.metadata.enqueueTranscription(
        "rec-transient-getstate",
        tick(),
      );

      let getStateCalls = 0;
      const transientWorker = createDesktopWorkerEngine({
        vault: services.vault,
        blobStore: services.blobStore,
        metadata: services.metadata,
        queue: {
          ...services.queue,
          async getState() {
            getStateCalls += 1;
            if (getStateCalls === 2) {
              throw new Error("transient queue getState failure");
            }
            return services.queue.getState();
          },
        },
        credentials: services.credentials,
        vaultRootDir: join(workDir, "vault"),
        tempRootDir: join(workDir, "worker-tmp-reconcile"),
        platform: "darwin",
        nowMs: tick,
        commandRunner,
        httpFetcher,
      });

      const transientRes = await transientWorker.generateMinutes({
        recordingId: "rec-transient-getstate",
        transcribeFirst: true,
        audioProviderId: "local:whisper-cpp",
        textProviderId: "local:ollama",
      });
      await new Promise<void>((resolve) => setTimeout(resolve, 25));

      expect(unhandledRejections).toEqual([]);
      expect(transientRes.ok).toBe(false);
      if (!transientRes.ok) {
        expect(transientRes.error.kind).toBe("storage-error");
        if (transientRes.error.kind === "storage-error") {
          expect(transientRes.error.message).toContain(
            "transient queue getState failure",
          );
        }
      }

      const queueRowsAfterTransient =
        await services.metadata.listQueuedTranscriptions();
      expect(queueRowsAfterTransient.ok).toBe(true);
      if (queueRowsAfterTransient.ok) {
        const row = queueRowsAfterTransient.value.find(
          (item) => item.recordingId === "rec-transient-getstate",
        );
        expect(row?.status).toBe("queued");
      }

      const blockQueued = await services.sql.exec(`
        CREATE TRIGGER block_queued_status_abort
        BEFORE UPDATE ON desktop_transcription_queue
        WHEN NEW.status = 'queued'
        BEGIN
          SELECT RAISE(ABORT, 'blocked-queued-status');
        END;
      `);
      expect(blockQueued.ok).toBe(true);

      getStateCalls = 0;
      const blockedQueuedRes = await transientWorker.generateMinutes({
        recordingId: "rec-transient-getstate",
        transcribeFirst: true,
        audioProviderId: "local:whisper-cpp",
        textProviderId: "local:ollama",
      });
      await new Promise<void>((resolve) => setTimeout(resolve, 25));

      expect(unhandledRejections).toEqual([]);
      expect(blockedQueuedRes.ok).toBe(false);
      if (!blockedQueuedRes.ok) {
        expect(blockedQueuedRes.error.kind).toBe("storage-error");
        if (blockedQueuedRes.error.kind === "storage-error") {
          expect(blockedQueuedRes.error.message).toContain(
            "transient queue getState failure",
          );
          expect(blockedQueuedRes.error.message).toContain(
            "blocked-queued-status",
          );
        }
      }

      await services.sql.exec("DROP TRIGGER block_queued_status_abort;");

      const recoveredRes = await services.worker.generateMinutes({
        recordingId: "rec-transient-getstate",
        transcribeFirst: true,
        audioProviderId: "local:whisper-cpp",
        textProviderId: "local:ollama",
      });
      expect(recoveredRes.ok ? "ok" : recoveredRes.error).toBe("ok");
      const rowsAfterRecover =
        await services.metadata.listQueuedTranscriptions();
      expect(rowsAfterRecover.ok).toBe(true);
      if (rowsAfterRecover.ok) {
        const row = rowsAfterRecover.value.find(
          (item) => item.recordingId === "rec-transient-getstate",
        );
        expect(row?.status).toBe("completed");
      }

      await services.vault.createRecording({
        recordingId: "rec-transient-leased",
        title: "Transient Leased Rejection",
        source: "desktop_macos",
        durationMs: 4_000,
        createdAtMs: tick(),
      });
      await services.vault.attachTrack({
        recordingId: "rec-transient-leased",
        trackRole: "local_mic",
        blobId: stored.value.blobId,
      });
      await services.metadata.enqueueTranscription(
        "rec-transient-leased",
        tick(),
      );
      const enqLeased = await services.queue.enqueue(
        {
          jobId: "job:transient-leased-stt",
          recordingId: "rec-transient-leased",
          stage: "Transcribe",
          policy: DEFAULT_RECORDING_POLICY,
          policyVersion: 1,
          routing: { kind: "AnyEligible" },
          preferredProviderId: "local:whisper-cpp",
          enqueuedAtMs: tick(),
        },
        {
          stage: "Transcribe",
          recordingId: "rec-transient-leased",
          tracks: [
            {
              trackRole: "local_mic",
              audioPath: join(workDir, "leased.ogg"),
              audioBytes: ogg,
              mimeType: "audio/ogg",
            },
          ],
        },
      );
      expect(enqLeased.ok).toBe(true);
      const extWorkerId = parseWorkerId("external:reconcile-peer");
      expect(extWorkerId.ok).toBe(true);
      if (!extWorkerId.ok) return;
      const leaseRes = await services.queue.leaseNext(
        {
          workerId: extWorkerId.value,
          deviceId: "peer-device",
          deviceClass: "desktop_cpu",
          locality: "local",
          isOwnerDevice: true,
          capabilities: {
            stages: ["Transcribe"],
            providers: [
              {
                providerId: "local:whisper-cpp",
                locality: "local",
                stages: ["Transcribe"],
              },
            ],
          },
          leaseTtlMs: 60_000,
        },
        tick(),
      );
      expect(leaseRes.ok && leaseRes.value !== undefined).toBe(true);

      getStateCalls = 0;
      const leasedRes = await transientWorker.generateMinutes({
        recordingId: "rec-transient-leased",
        transcribeFirst: true,
        audioProviderId: "local:whisper-cpp",
        textProviderId: "local:ollama",
      });
      await new Promise<void>((resolve) => setTimeout(resolve, 25));

      expect(unhandledRejections).toEqual([]);
      expect(leasedRes.ok).toBe(false);
      const rowsAfterLeased =
        await services.metadata.listQueuedTranscriptions();
      expect(rowsAfterLeased.ok).toBe(true);
      if (rowsAfterLeased.ok) {
        const row = rowsAfterLeased.value.find(
          (item) => item.recordingId === "rec-transient-leased",
        );
        expect(row?.status).toBe("running");
      }
    } finally {
      process.off("unhandledRejection", onUnhandledRejection);
      services.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("worker engine and metadata store reject RAISE(IGNORE) transcription status updates", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-raise-ignore-"));
    let clock = 1_760_275_000_000;
    const tick = (): number => {
      clock += 100;
      return clock;
    };

    const commandRunner: CommandRunner = async () => ({
      exitCode: 0,
      stdout: JSON.stringify({
        transcription: [
          {
            offsets: { from: 0, to: 1_500 },
            text: "Raise ignore completed status test.",
          },
        ],
      }),
      stderr: "",
    });

    const httpFetcher: HttpFetcher = async (request) => {
      const bodyText =
        typeof request.body === "string"
          ? request.body
          : new TextDecoder().decode(request.body);
      const parsed: unknown = JSON.parse(bodyText);
      let userPrompt = "";
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        "messages" in parsed &&
        Array.isArray(parsed.messages)
      ) {
        for (const msg of parsed.messages) {
          if (
            typeof msg === "object" &&
            msg !== null &&
            "role" in msg &&
            msg.role === "user" &&
            "content" in msg &&
            typeof msg.content === "string"
          ) {
            userPrompt = msg.content;
          }
        }
      }
      const segMatch =
        /^\[([^|\]]+)\s*\|\s*(local_mic|system_audio|plaud_mixed)\s*\|\s*(\d+)-(\d+)\s*\|\s*[^\]]+\]\s*(.+)$/m.exec(
          userPrompt,
        );
      const segmentId = segMatch?.[1]?.trim() ?? "seg-0";
      const trackRole = segMatch?.[2] ?? "local_mic";
      const startMs = Number(segMatch?.[3] ?? "0");
      const endMs = Number(segMatch?.[4] ?? "1500");
      const text = segMatch?.[5]?.trim() ?? "Transcript";
      const payload = JSON.stringify({
        summary: `Summary for ${text}`,
        decisions: [
          {
            text: `Decision from ${text}`,
            citation: {
              recordingId: "rec-ignore-completed",
              segmentId,
              trackRole,
              startMs,
              endMs,
              quote: text,
            },
          },
        ],
        actionItems: [],
        topics: [],
        citations: [
          {
            recordingId: "rec-ignore-completed",
            segmentId,
            trackRole,
            startMs,
            endMs,
            quote: text,
          },
        ],
      });
      return {
        status: 200,
        bodyText: JSON.stringify({
          message: { role: "assistant", content: payload },
        }),
      };
    };

    const services = await createDesktopServices({
      userDataDir: workDir,
      safeStorage: makeFakeSafeStorage(),
      platform: "darwin",
      disableFfmpeg: true,
      commandRunner,
      httpFetcher,
      nowMs: tick,
    });

    try {
      const ogg = buildSyntheticOggOpus({
        trackRole: "local_mic",
        channelCount: 1,
        frameCount: 20,
        serial: 0x6608,
      });
      const stored = await services.blobStore.putBlob({ chunks: [ogg] });
      expect(stored.ok).toBe(true);
      if (!stored.ok) return;
      await services.vault.recordBlob(stored.value, tick());

      await services.vault.createRecording({
        recordingId: "rec-ignore-completed",
        title: "Recording rec-ignore-completed",
        source: "desktop_macos",
        durationMs: 4_000,
        createdAtMs: tick(),
      });
      await services.vault.attachTrack({
        recordingId: "rec-ignore-completed",
        trackRole: "local_mic",
        blobId: stored.value.blobId,
      });
      await services.metadata.enqueueTranscription(
        "rec-ignore-completed",
        tick(),
      );

      const ignoreCompleted = await services.sql.exec(`
        CREATE TRIGGER ignore_completed_status
        BEFORE UPDATE ON desktop_transcription_queue
        WHEN NEW.status = 'completed'
        BEGIN
          SELECT RAISE(IGNORE);
        END;
      `);
      expect(ignoreCompleted.ok).toBe(true);

      const ignoredOutcome = await services.worker.generateMinutes({
        recordingId: "rec-ignore-completed",
        transcribeFirst: true,
        audioProviderId: "local:whisper-cpp",
        textProviderId: "local:ollama",
      });
      expect(ignoredOutcome.ok).toBe(false);
      if (!ignoredOutcome.ok) {
        expect(ignoredOutcome.error.kind).toBe("storage-error");
      }

      const queuedAfterIgnore =
        await services.metadata.listQueuedTranscriptions();
      expect(queuedAfterIgnore.ok).toBe(true);
      if (queuedAfterIgnore.ok) {
        const row = queuedAfterIgnore.value.find(
          (item) => item.recordingId === "rec-ignore-completed",
        );
        expect(row?.status).toBe("failed");
      }
    } finally {
      services.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("buildTranscriptLines rejects overlapping and decreasing word end times and falls back to non-overlapping synthesized spans", () => {
    const nestedOverlap = buildTranscriptLines([
      {
        segmentId: "seg-nested-overlap",
        recordingId: "rec-words",
        trackRole: "local_mic",
        speakerLabel: "Vault Owner",
        startMs: 1_000,
        endMs: 2_000,
        text: "now here",
        revision: 2,
        words: [
          { word: "now", startMs: 1_050, endMs: 1_950 },
          { word: "here", startMs: 1_150, endMs: 1_250 },
        ],
      },
    ]);
    expect(nestedOverlap[0]?.words).toEqual([
      { text: "now", startMs: 1_000, endMs: 1_500 },
      { text: "here", startMs: 1_500, endMs: 2_000 },
    ]);

    const partialOverlap = buildTranscriptLines([
      {
        segmentId: "seg-partial-overlap",
        recordingId: "rec-words",
        trackRole: "local_mic",
        speakerLabel: "Vault Owner",
        startMs: 1_000,
        endMs: 2_000,
        text: "now here",
        revision: 2,
        words: [
          { word: "now", startMs: 1_050, endMs: 1_600 },
          { word: "here", startMs: 1_400, endMs: 1_950 },
        ],
      },
    ]);
    expect(partialOverlap[0]?.words).toEqual([
      { text: "now", startMs: 1_000, endMs: 1_500 },
      { text: "here", startMs: 1_500, endMs: 2_000 },
    ]);

    const adjacentBoundary = buildTranscriptLines([
      {
        segmentId: "seg-adjacent",
        recordingId: "rec-words",
        trackRole: "local_mic",
        speakerLabel: "Vault Owner",
        startMs: 1_000,
        endMs: 2_000,
        text: "now here",
        revision: 2,
        words: [
          { word: "now", startMs: 1_050, endMs: 1_450 },
          { word: "here", startMs: 1_450, endMs: 1_950 },
        ],
      },
    ]);
    expect(adjacentBoundary[0]?.words).toEqual([
      { text: "now", startMs: 1_050, endMs: 1_450 },
      { text: "here", startMs: 1_450, endMs: 1_950 },
    ]);
  });

  test("worker engine reconciles authoritative queued and leased status across drain-loop rejections and returned sql-error paths", async () => {
    const workDir = await mkdtemp(join(tmpdir(), "cominutes-reconcile-all-"));
    let clock = 1_760_278_000_000;
    const tick = (): number => {
      clock += 100;
      return clock;
    };

    const commandRunner: CommandRunner = async () => ({
      exitCode: 0,
      stdout: JSON.stringify({
        transcription: [
          {
            offsets: { from: 0, to: 1_500 },
            text: "Shared reconciliation line.",
          },
        ],
      }),
      stderr: "",
    });

    const httpFetcher: HttpFetcher = async () => ({
      status: 200,
      bodyText: JSON.stringify({
        message: { role: "assistant", content: "{}" },
      }),
    });

    const services = await createDesktopServices({
      userDataDir: workDir,
      safeStorage: makeFakeSafeStorage(),
      platform: "darwin",
      disableFfmpeg: true,
      commandRunner,
      httpFetcher,
      nowMs: tick,
    });

    const unhandledRejections: unknown[] = [];
    const onUnhandledRejection = (reason: unknown): void => {
      unhandledRejections.push(reason);
    };
    process.on("unhandledRejection", onUnhandledRejection);

    try {
      const ogg = buildSyntheticOggOpus({
        trackRole: "local_mic",
        channelCount: 1,
        frameCount: 20,
        serial: 0x6622,
      });
      const stored = await services.blobStore.putBlob({ chunks: [ogg] });
      expect(stored.ok).toBe(true);
      if (!stored.ok) return;
      await services.vault.recordBlob(stored.value, tick());

      const createRecordingWithSttJob = async (
        recordingId: string,
        jobId: string,
      ): Promise<void> => {
        await services.vault.createRecording({
          recordingId,
          title: `Recording ${recordingId}`,
          source: "desktop_macos",
          durationMs: 4_000,
          createdAtMs: tick(),
        });
        await services.vault.attachTrack({
          recordingId,
          trackRole: "local_mic",
          blobId: stored.value.blobId,
        });
        await services.metadata.enqueueTranscription(recordingId, tick());
        const enq = await services.queue.enqueue(
          {
            jobId,
            recordingId,
            stage: "Transcribe",
            policy: DEFAULT_RECORDING_POLICY,
            policyVersion: 1,
            routing: { kind: "AnyEligible" },
            preferredProviderId: "local:whisper-cpp",
            enqueuedAtMs: tick(),
          },
          {
            stage: "Transcribe",
            recordingId,
            tracks: [
              {
                trackRole: "local_mic",
                audioPath: join(workDir, `${recordingId}.ogg`),
                audioBytes: ogg,
                mimeType: "audio/ogg",
              },
            ],
          },
        );
        expect(enq.ok).toBe(true);
      };

      const readTranscriptionStatus = async (
        recordingId: string,
      ): Promise<string | undefined> => {
        const rows = await services.metadata.listQueuedTranscriptions();
        expect(rows.ok).toBe(true);
        if (!rows.ok) return undefined;
        return rows.value.find((item) => item.recordingId === recordingId)
          ?.status;
      };

      await createRecordingWithSttJob(
        "rec-leased-reconcile",
        "job:leased-reconcile",
      );
      const extWorkerId = parseWorkerId("external:shared-reconcile-peer");
      expect(extWorkerId.ok).toBe(true);
      if (!extWorkerId.ok) return;
      const leaseRes = await services.queue.leaseNext(
        {
          workerId: extWorkerId.value,
          deviceId: "peer-device",
          deviceClass: "desktop_cpu",
          locality: "local",
          isOwnerDevice: true,
          capabilities: {
            stages: ["Transcribe"],
            providers: [
              {
                providerId: "local:whisper-cpp",
                locality: "local",
                stages: ["Transcribe"],
              },
            ],
          },
          leaseTtlMs: 60_000,
        },
        tick(),
      );
      expect(leaseRes.ok && leaseRes.value !== undefined).toBe(true);

      await createRecordingWithSttJob(
        "rec-queued-reconcile",
        "job:queued-reconcile",
      );

      let failureMode: "throw-call-3" | "sql-error-call-2" = "throw-call-3";
      let getStateCalls = 0;
      const faultWorker = createDesktopWorkerEngine({
        vault: services.vault,
        blobStore: services.blobStore,
        metadata: services.metadata,
        queue: {
          ...services.queue,
          async getState() {
            getStateCalls += 1;
            if (failureMode === "throw-call-3" && getStateCalls === 3) {
              throw new Error("drain-loop getState failure");
            }
            if (failureMode === "sql-error-call-2" && getStateCalls === 2) {
              return err({
                kind: "sql-error",
                message: "sqlite busy on queue read",
              });
            }
            return services.queue.getState();
          },
        },
        credentials: services.credentials,
        vaultRootDir: join(workDir, "vault"),
        tempRootDir: join(workDir, "worker-tmp-shared-reconcile"),
        platform: "darwin",
        nowMs: tick,
        commandRunner,
        httpFetcher,
      });

      failureMode = "throw-call-3";
      getStateCalls = 0;
      const leasedDrainThrow = await faultWorker.generateMinutes({
        recordingId: "rec-leased-reconcile",
        transcribeFirst: true,
        audioProviderId: "local:whisper-cpp",
        textProviderId: "local:ollama",
      });
      await new Promise<void>((resolve) => setTimeout(resolve, 25));
      expect(unhandledRejections).toEqual([]);
      expect(leasedDrainThrow.ok).toBe(false);
      if (!leasedDrainThrow.ok) {
        expect(leasedDrainThrow.error.kind).toBe("storage-error");
        if (leasedDrainThrow.error.kind === "storage-error") {
          expect(leasedDrainThrow.error.message).toContain(
            "drain-loop getState failure",
          );
        }
      }
      expect(await readTranscriptionStatus("rec-leased-reconcile")).toBe(
        "running",
      );

      failureMode = "sql-error-call-2";
      getStateCalls = 0;
      const leasedSqlErr = await faultWorker.generateMinutes({
        recordingId: "rec-leased-reconcile",
        transcribeFirst: true,
        audioProviderId: "local:whisper-cpp",
        textProviderId: "local:ollama",
      });
      await new Promise<void>((resolve) => setTimeout(resolve, 25));
      expect(unhandledRejections).toEqual([]);
      expect(leasedSqlErr.ok).toBe(false);
      if (!leasedSqlErr.ok) {
        expect(leasedSqlErr.error.kind).toBe("storage-error");
        if (leasedSqlErr.error.kind === "storage-error") {
          expect(leasedSqlErr.error.message).toContain("sql-error");
        }
      }
      expect(await readTranscriptionStatus("rec-leased-reconcile")).toBe(
        "running",
      );

      failureMode = "throw-call-3";
      getStateCalls = 0;
      const queuedDrainThrow = await faultWorker.generateMinutes({
        recordingId: "rec-queued-reconcile",
        transcribeFirst: true,
        audioProviderId: "local:whisper-cpp",
        textProviderId: "local:ollama",
      });
      await new Promise<void>((resolve) => setTimeout(resolve, 25));
      expect(unhandledRejections).toEqual([]);
      expect(queuedDrainThrow.ok).toBe(false);
      if (!queuedDrainThrow.ok) {
        expect(queuedDrainThrow.error.kind).toBe("storage-error");
        if (queuedDrainThrow.error.kind === "storage-error") {
          expect(queuedDrainThrow.error.message).toContain(
            "drain-loop getState failure",
          );
        }
      }
      expect(await readTranscriptionStatus("rec-queued-reconcile")).toBe(
        "queued",
      );

      failureMode = "sql-error-call-2";
      getStateCalls = 0;
      const queuedSqlErr = await faultWorker.generateMinutes({
        recordingId: "rec-queued-reconcile",
        transcribeFirst: true,
        audioProviderId: "local:whisper-cpp",
        textProviderId: "local:ollama",
      });
      await new Promise<void>((resolve) => setTimeout(resolve, 25));
      expect(unhandledRejections).toEqual([]);
      expect(queuedSqlErr.ok).toBe(false);
      if (!queuedSqlErr.ok) {
        expect(queuedSqlErr.error.kind).toBe("storage-error");
        if (queuedSqlErr.error.kind === "storage-error") {
          expect(queuedSqlErr.error.message).toContain("sql-error");
        }
      }
      expect(await readTranscriptionStatus("rec-queued-reconcile")).toBe(
        "queued",
      );

      const blockQueued = await services.sql.exec(`
        CREATE TRIGGER block_queued_sql_err_reconcile
        BEFORE UPDATE ON desktop_transcription_queue
        WHEN NEW.status = 'queued'
        BEGIN
          SELECT RAISE(ABORT, 'blocked-queued-reconcile');
        END;
      `);
      expect(blockQueued.ok).toBe(true);

      failureMode = "sql-error-call-2";
      getStateCalls = 0;
      const queuedSqlErrCombined = await faultWorker.generateMinutes({
        recordingId: "rec-queued-reconcile",
        transcribeFirst: true,
        audioProviderId: "local:whisper-cpp",
        textProviderId: "local:ollama",
      });
      await new Promise<void>((resolve) => setTimeout(resolve, 25));
      expect(unhandledRejections).toEqual([]);
      expect(queuedSqlErrCombined.ok).toBe(false);
      if (!queuedSqlErrCombined.ok) {
        expect(queuedSqlErrCombined.error.kind).toBe("storage-error");
        if (queuedSqlErrCombined.error.kind === "storage-error") {
          expect(queuedSqlErrCombined.error.message).toContain("sql-error");
          expect(queuedSqlErrCombined.error.message).toContain(
            "blocked-queued-reconcile",
          );
        }
      }

      failureMode = "throw-call-3";
      getStateCalls = 0;
      const queuedDrainThrowCombined = await faultWorker.generateMinutes({
        recordingId: "rec-queued-reconcile",
        transcribeFirst: true,
        audioProviderId: "local:whisper-cpp",
        textProviderId: "local:ollama",
      });
      await new Promise<void>((resolve) => setTimeout(resolve, 25));
      expect(unhandledRejections).toEqual([]);
      expect(queuedDrainThrowCombined.ok).toBe(false);
      if (!queuedDrainThrowCombined.ok) {
        expect(queuedDrainThrowCombined.error.kind).toBe("storage-error");
        if (queuedDrainThrowCombined.error.kind === "storage-error") {
          expect(queuedDrainThrowCombined.error.message).toContain(
            "drain-loop getState failure",
          );
          expect(queuedDrainThrowCombined.error.message).toContain(
            "blocked-queued-reconcile",
          );
        }
      }
      await services.sql.exec("DROP TRIGGER block_queued_sql_err_reconcile;");
    } finally {
      process.off("unhandledRejection", onUnhandledRejection);
      services.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("minutesArtefactToDocument scopes action item completion IDs per recording and revision", () => {
    const artefactA = {
      recordingId: "capture:meeting-a",
      revision: 1,
      providerId: "local:ollama",
      modelId: "qwen2.5:14b",
      locality: "local" as const,
      generatedAtMs: 1_760_600_000_000,
      summary: "Meeting A summary",
      decisions: [
        {
          text: "Decision A",
          citation: {
            recordingId: "capture:meeting-a",
            segmentId: "seg-a-0",
            trackRole: "local_mic" as const,
            startMs: 0,
            endMs: 1_000,
            quote: "Decision A",
          },
        },
      ],
      actionItems: [
        {
          owner: "Vault Owner",
          text: "Ship A",
          citation: {
            recordingId: "capture:meeting-a",
            segmentId: "seg-a-0",
            trackRole: "local_mic" as const,
            startMs: 0,
            endMs: 1_000,
            quote: "Ship A",
          },
        },
      ],
      topics: [
        {
          title: "Topic A",
          summary: "Summary A",
          citations: [
            {
              recordingId: "capture:meeting-a",
              segmentId: "seg-a-0",
              trackRole: "local_mic" as const,
              startMs: 0,
              endMs: 1_000,
              quote: "Topic A",
            },
          ],
        },
      ],
      citations: [],
      scratchpadIncluded: false,
    };
    const artefactB = {
      ...artefactA,
      recordingId: "capture:meeting-b",
      summary: "Meeting B summary",
    };
    const artefactARev2 = {
      ...artefactA,
      revision: 2,
    };

    const completed = new Set<string>(["capture%3Ameeting-a:act-1-0"]);
    const docA = minutesArtefactToDocument(artefactA, "Meeting A", completed);
    const docB = minutesArtefactToDocument(artefactB, "Meeting B", completed);
    const docARev2 = minutesArtefactToDocument(
      artefactARev2,
      "Meeting A",
      completed,
    );

    expect(docA.actionItems[0]?.id).toBe("capture%3Ameeting-a:act-1-0");
    expect(docB.actionItems[0]?.id).toBe("capture%3Ameeting-b:act-1-0");
    expect(docARev2.actionItems[0]?.id).toBe("capture%3Ameeting-a:act-2-0");
    expect(docA.actionItems[0]?.completed).toBe(true);
    expect(docB.actionItems[0]?.completed).toBe(false);
    expect(docARev2.actionItems[0]?.completed).toBe(false);
  });

  test("renameSpeaker supports validated unlabeledTrackRole and segmentId targeting without altering other tracks", async () => {
    const id = <T>(x: T): T => x;
    const validUnlabeled = {
      recordingId: "rec-unlabeled-1",
      unlabeledTrackRole: "local_mic",
      newSpeakerLabel: "  Alice  ",
    };
    const expectedUnlabeled = {
      ok: true as const,
      value: {
        recordingId: "rec-unlabeled-1",
        unlabeledTrackRole: "local_mic" as const,
        newSpeakerLabel: "Alice",
      },
    };
    assertExactStructuralEquality(
      parseRenameSpeakerPayload(validUnlabeled),
      expectedUnlabeled,
    );
    assertExactStructuralEquality(
      id(parseRenameSpeakerPayload(validUnlabeled)),
      expectedUnlabeled,
    );
    assertExactStructuralEquality(
      parseRenameSpeakerPayload(id(validUnlabeled)),
      expectedUnlabeled,
    );

    expect(
      parseRenameSpeakerPayload({
        recordingId: "rec-unlabeled-1",
        unlabeledTrackRole: "invalid_track",
        newSpeakerLabel: "Alice",
      }).ok,
    ).toBe(false);
    expect(
      parseRenameSpeakerPayload({
        recordingId: "rec-unlabeled-1",
        unlabeledTrackRole: 42,
        newSpeakerLabel: "Alice",
      }).ok,
    ).toBe(false);
    expect(
      parseRenameSpeakerPayload({
        recordingId: "rec-unlabeled-1",
        newSpeakerLabel: "Alice",
      }).ok,
    ).toBe(false);

    const workDir = await mkdtemp(
      join(tmpdir(), "cominutes-rename-unlabeled-"),
    );
    let clock = 1_760_610_000_000;
    const tick = (): number => {
      clock += 100;
      return clock;
    };

    const services = await createDesktopServices({
      userDataDir: workDir,
      safeStorage: makeFakeSafeStorage(),
      platform: "darwin",
      disableFfmpeg: true,
      nowMs: tick,
    });

    try {
      const table = createDesktopIpcHandlerTable(services);
      await services.vault.createRecording({
        recordingId: "rec-unlabeled-1",
        title: "Whisper Unlabeled Meeting",
        source: "desktop_macos",
        durationMs: 12_000,
        createdAtMs: tick(),
      });
      await services.vault.upsertTranscriptSegments("rec-unlabeled-1", [
        {
          segmentId: "seg-mic-null-1",
          trackRole: "local_mic",
          startMs: 0,
          endMs: 2_000,
          text: "First mic line without stored speaker label.",
          revision: 1,
        },
        {
          segmentId: "seg-mic-blank-2",
          trackRole: "local_mic",
          speakerLabel: "   ",
          startMs: 2_000,
          endMs: 4_000,
          text: "Second mic line with whitespace speaker label.",
          revision: 1,
        },
        {
          segmentId: "seg-mic-named-3",
          trackRole: "local_mic",
          speakerLabel: "Existing Named",
          startMs: 4_000,
          endMs: 6_000,
          text: "Third mic line with explicit speaker label.",
          revision: 1,
        },
        {
          segmentId: "seg-sys-null-4",
          trackRole: "system_audio",
          startMs: 6_000,
          endMs: 8_000,
          text: "Remote system audio line without stored speaker label.",
          revision: 1,
        },
      ]);

      const renamedMic = await table[IPC_CHANNELS.recordingsRenameSpeaker]({
        recordingId: "rec-unlabeled-1",
        unlabeledTrackRole: "local_mic",
        newSpeakerLabel: "Alice",
      });
      expect(renamedMic).toEqual({
        ok: true,
        value: {
          recordingId: "rec-unlabeled-1",
          updatedSegments: 2,
        },
      });

      const segsAfterMic =
        await services.vault.listTranscriptSegments("rec-unlabeled-1");
      expect(segsAfterMic.ok).toBe(true);
      if (!segsAfterMic.ok) return;
      const byId = new Map(
        segsAfterMic.value.map((seg) => [seg.segmentId, seg]),
      );
      expect(byId.get("seg-mic-null-1")?.speakerLabel).toBe("Alice");
      expect(byId.get("seg-mic-blank-2")?.speakerLabel).toBe("Alice");
      expect(byId.get("seg-mic-named-3")?.speakerLabel).toBe("Existing Named");
      expect(byId.get("seg-sys-null-4")?.speakerLabel).toBeUndefined();

      const renamedSingle = await table[IPC_CHANNELS.recordingsRenameSpeaker]({
        recordingId: "rec-unlabeled-1",
        segmentId: "seg-sys-null-4",
        newSpeakerLabel: "Bob",
      });
      expect(renamedSingle).toEqual({
        ok: true,
        value: {
          recordingId: "rec-unlabeled-1",
          updatedSegments: 1,
        },
      });
      const segsAfterSingle =
        await services.vault.listTranscriptSegments("rec-unlabeled-1");
      expect(segsAfterSingle.ok).toBe(true);
      if (segsAfterSingle.ok) {
        const sysSeg = segsAfterSingle.value.find(
          (seg) => seg.segmentId === "seg-sys-null-4",
        );
        expect(sysSeg?.speakerLabel).toBe("Bob");
      }
    } finally {
      services.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("renameSpeaker scopes fallback previousSpeakerLabel with unlabeledTrackRole strictly to that track", async () => {
    const workDir = await mkdtemp(
      join(tmpdir(), "cominutes-rename-cross-track-"),
    );
    let clock = 1_760_620_000_000;
    const tick = (): number => {
      clock += 100;
      return clock;
    };

    const services = await createDesktopServices({
      userDataDir: workDir,
      safeStorage: makeFakeSafeStorage(),
      platform: "darwin",
      disableFfmpeg: true,
      nowMs: tick,
    });

    try {
      const table = createDesktopIpcHandlerTable(services);

      await services.vault.createRecording({
        recordingId: "rec-cross-track-1",
        title: "Cross-Track Explicit Label Isolation",
        source: "desktop_macos",
        durationMs: 8_000,
        createdAtMs: tick(),
      });
      await services.vault.upsertTranscriptSegments("rec-cross-track-1", [
        {
          segmentId: "seg-ct1-mic-unlabeled",
          trackRole: "local_mic",
          startMs: 0,
          endMs: 3_000,
          text: "Unlabeled local mic line.",
          revision: 1,
        },
        {
          segmentId: "seg-ct1-sys-owner",
          trackRole: "system_audio",
          speakerLabel: "Vault Owner",
          startMs: 3_000,
          endMs: 6_000,
          text: "Explicit Vault Owner line on system audio.",
          revision: 1,
        },
      ]);

      const renamedIsolated = await table[IPC_CHANNELS.recordingsRenameSpeaker](
        {
          recordingId: "rec-cross-track-1",
          previousSpeakerLabel: "Vault Owner",
          unlabeledTrackRole: "local_mic",
          newSpeakerLabel: "Alice",
        },
      );
      expect(renamedIsolated).toEqual({
        ok: true,
        value: {
          recordingId: "rec-cross-track-1",
          updatedSegments: 1,
        },
      });

      const segs1 =
        await services.vault.listTranscriptSegments("rec-cross-track-1");
      expect(segs1.ok).toBe(true);
      if (segs1.ok) {
        const byId = new Map(segs1.value.map((seg) => [seg.segmentId, seg]));
        expect(byId.get("seg-ct1-mic-unlabeled")?.speakerLabel).toBe("Alice");
        expect(byId.get("seg-ct1-sys-owner")?.speakerLabel).toBe("Vault Owner");
      }

      await services.vault.createRecording({
        recordingId: "rec-cross-track-2",
        title: "Same-Track Mixed Unlabeled and Explicit Fallback",
        source: "desktop_macos",
        durationMs: 12_000,
        createdAtMs: tick(),
      });
      await services.vault.upsertTranscriptSegments("rec-cross-track-2", [
        {
          segmentId: "seg-ct2-mic-unlabeled",
          trackRole: "local_mic",
          startMs: 0,
          endMs: 3_000,
          text: "Unlabeled local mic line.",
          revision: 1,
        },
        {
          segmentId: "seg-ct2-mic-owner",
          trackRole: "local_mic",
          speakerLabel: "Vault Owner",
          startMs: 3_000,
          endMs: 6_000,
          text: "Explicit Vault Owner line on local mic.",
          revision: 1,
        },
        {
          segmentId: "seg-ct2-mic-bob",
          trackRole: "local_mic",
          speakerLabel: "Bob",
          startMs: 6_000,
          endMs: 9_000,
          text: "Explicit Bob line on local mic.",
          revision: 1,
        },
        {
          segmentId: "seg-ct2-sys-owner",
          trackRole: "system_audio",
          speakerLabel: "Vault Owner",
          startMs: 9_000,
          endMs: 12_000,
          text: "Explicit Vault Owner line on system audio.",
          revision: 1,
        },
      ]);

      const renamedMixed = await table[IPC_CHANNELS.recordingsRenameSpeaker]({
        recordingId: "rec-cross-track-2",
        previousSpeakerLabel: "Vault Owner",
        unlabeledTrackRole: "local_mic",
        newSpeakerLabel: "Alice",
      });
      expect(renamedMixed).toEqual({
        ok: true,
        value: {
          recordingId: "rec-cross-track-2",
          updatedSegments: 2,
        },
      });

      const segs2 =
        await services.vault.listTranscriptSegments("rec-cross-track-2");
      expect(segs2.ok).toBe(true);
      if (segs2.ok) {
        const byId = new Map(segs2.value.map((seg) => [seg.segmentId, seg]));
        expect(byId.get("seg-ct2-mic-unlabeled")?.speakerLabel).toBe("Alice");
        expect(byId.get("seg-ct2-mic-owner")?.speakerLabel).toBe("Alice");
        expect(byId.get("seg-ct2-mic-bob")?.speakerLabel).toBe("Bob");
        expect(byId.get("seg-ct2-sys-owner")?.speakerLabel).toBe("Vault Owner");
      }
    } finally {
      services.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });

  test("renameSpeaker matches JS trim whitespace-only speaker labels inside a transaction", async () => {
    const workDir = await mkdtemp(
      join(tmpdir(), "cominutes-rename-whitespace-"),
    );
    let clock = 1_760_630_000_000;
    const tick = (): number => {
      clock += 100;
      return clock;
    };

    const services = await createDesktopServices({
      userDataDir: workDir,
      safeStorage: makeFakeSafeStorage(),
      platform: "darwin",
      disableFfmpeg: true,
      nowMs: tick,
    });

    try {
      const table = createDesktopIpcHandlerTable(services);

      await services.vault.createRecording({
        recordingId: "rec-ws-speakers-1",
        title: "Whitespace Speaker Labels",
        source: "desktop_macos",
        durationMs: 10_000,
        createdAtMs: tick(),
      });
      await services.vault.upsertTranscriptSegments("rec-ws-speakers-1", [
        {
          segmentId: "seg-ws-tab",
          trackRole: "local_mic",
          speakerLabel: "\t",
          startMs: 0,
          endMs: 2_500,
          text: "Tab-labeled local mic line.",
          revision: 1,
        },
        {
          segmentId: "seg-ws-nbsp",
          trackRole: "local_mic",
          speakerLabel: "\u00a0",
          startMs: 2_500,
          endMs: 5_000,
          text: "Non-breaking-space-labeled local mic line.",
          revision: 1,
        },
        {
          segmentId: "seg-ws-named",
          trackRole: "local_mic",
          speakerLabel: "Existing Named",
          startMs: 5_000,
          endMs: 7_500,
          text: "Explicitly named local mic line.",
          revision: 1,
        },
        {
          segmentId: "seg-ws-sys-newline",
          trackRole: "system_audio",
          speakerLabel: "\n",
          startMs: 7_500,
          endMs: 10_000,
          text: "Newline-labeled system audio line.",
          revision: 1,
        },
      ]);

      const beforeSegs =
        await services.vault.listTranscriptSegments("rec-ws-speakers-1");
      expect(beforeSegs.ok).toBe(true);
      if (beforeSegs.ok) {
        const rendered = buildTranscriptLines(beforeSegs.value);
        expect(
          rendered.find((line) => line.segmentId === "seg-ws-tab")
            ?.speakerLabel,
        ).toBe("Vault Owner");
        expect(
          rendered.find((line) => line.segmentId === "seg-ws-nbsp")
            ?.speakerLabel,
        ).toBe("Vault Owner");
      }

      const renamedWs = await table[IPC_CHANNELS.recordingsRenameSpeaker]({
        recordingId: "rec-ws-speakers-1",
        unlabeledTrackRole: "local_mic",
        newSpeakerLabel: "Alice",
      });
      expect(renamedWs).toEqual({
        ok: true,
        value: {
          recordingId: "rec-ws-speakers-1",
          updatedSegments: 2,
        },
      });

      const afterSegs =
        await services.vault.listTranscriptSegments("rec-ws-speakers-1");
      expect(afterSegs.ok).toBe(true);
      if (afterSegs.ok) {
        const byId = new Map(
          afterSegs.value.map((seg) => [seg.segmentId, seg]),
        );
        expect(byId.get("seg-ws-tab")?.speakerLabel).toBe("Alice");
        expect(byId.get("seg-ws-nbsp")?.speakerLabel).toBe("Alice");
        expect(byId.get("seg-ws-named")?.speakerLabel).toBe("Existing Named");
        expect(byId.get("seg-ws-sys-newline")?.speakerLabel).toBe("\n");
      }

      await services.vault.createRecording({
        recordingId: "rec-ws-speakers-2",
        title: "Whitespace Combined Fallback Rename",
        source: "desktop_macos",
        durationMs: 9_000,
        createdAtMs: tick(),
      });
      await services.vault.upsertTranscriptSegments("rec-ws-speakers-2", [
        {
          segmentId: "seg-ws2-mic-crlf",
          trackRole: "local_mic",
          speakerLabel: "\r\n",
          startMs: 0,
          endMs: 3_000,
          text: "CRLF-labeled local mic line.",
          revision: 1,
        },
        {
          segmentId: "seg-ws2-mic-explicit",
          trackRole: "local_mic",
          speakerLabel: "Vault Owner",
          startMs: 3_000,
          endMs: 6_000,
          text: "Explicit Vault Owner on local mic.",
          revision: 1,
        },
        {
          segmentId: "seg-ws2-sys-explicit",
          trackRole: "system_audio",
          speakerLabel: "Vault Owner",
          startMs: 6_000,
          endMs: 9_000,
          text: "Explicit Vault Owner on system audio.",
          revision: 1,
        },
      ]);

      const renamedCombined = await table[IPC_CHANNELS.recordingsRenameSpeaker](
        {
          recordingId: "rec-ws-speakers-2",
          previousSpeakerLabel: "Vault Owner",
          unlabeledTrackRole: "local_mic",
          newSpeakerLabel: "Alice",
        },
      );
      expect(renamedCombined).toEqual({
        ok: true,
        value: {
          recordingId: "rec-ws-speakers-2",
          updatedSegments: 2,
        },
      });

      const afterCombined =
        await services.vault.listTranscriptSegments("rec-ws-speakers-2");
      expect(afterCombined.ok).toBe(true);
      if (afterCombined.ok) {
        const byId = new Map(
          afterCombined.value.map((seg) => [seg.segmentId, seg]),
        );
        expect(byId.get("seg-ws2-mic-crlf")?.speakerLabel).toBe("Alice");
        expect(byId.get("seg-ws2-mic-explicit")?.speakerLabel).toBe("Alice");
        expect(byId.get("seg-ws2-sys-explicit")?.speakerLabel).toBe(
          "Vault Owner",
        );
      }
    } finally {
      services.close();
      await rm(workDir, { recursive: true, force: true });
    }
  });
});
