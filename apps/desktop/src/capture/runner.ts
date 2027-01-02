import { spawn } from "node:child_process";
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { err, ok, type Result } from "@cominutes/core";
import {
  buildOggOpusFromPackets,
  buildSyntheticOggOpus,
  computeOggCrc32,
  verifyOggOpusBytes,
} from "./ogg";
import {
  CANONICAL_CAPTURE_SAMPLE_RATE,
  parseCaptureTelemetryLine,
  type ActiveCaptureHandle,
  type CaptureProcessRunner,
  type CaptureProcessStartRequest,
  type CaptureSupervisorError,
  type CaptureTelemetryEvent,
  type DualTrackRole,
  type SealedTrackTelemetry,
} from "./types";

export type MacosCaptureRunnerOptions = {
  readonly binaryPath: string;
  readonly readyTimeoutMs?: number;
  readonly stopTimeoutMs?: number;
  readonly recoverTimeoutMs?: number;
};

type SealedEvent = Extract<CaptureTelemetryEvent, { readonly type: "sealed" }>;

function readErrorCode(cause: unknown): string | undefined {
  if (typeof cause !== "object" || cause === null || !("code" in cause)) {
    return undefined;
  }
  return typeof cause.code === "string" ? cause.code : undefined;
}

function isExpectedStdinCloseError(cause: unknown): boolean {
  const code = readErrorCode(cause);
  return (
    code === "EPIPE" || code === "ERR_STREAM_DESTROYED" || code === "ECONNRESET"
  );
}

export function createMacosCaptureProcessRunner(
  options: MacosCaptureRunnerOptions,
): CaptureProcessRunner {
  const readyTimeoutMs = options.readyTimeoutMs ?? 5_000;
  const stopTimeoutMs = options.stopTimeoutMs ?? 10_000;
  const recoverTimeoutMs = options.recoverTimeoutMs ?? 15_000;

  return {
    async start(
      request: CaptureProcessStartRequest,
    ): Promise<Result<ActiveCaptureHandle, CaptureSupervisorError>> {
      const args = [
        "--session-dir",
        request.sessionDir,
        "--session-id",
        request.sessionId,
        "--mode",
        request.mode,
        "--flush-interval-ms",
        String(request.flushIntervalMs),
      ];
      if (request.durationMs !== undefined) {
        args.push("--duration-ms", String(request.durationMs));
      }

      const child = spawn(options.binaryPath, args, {
        shell: false,
        stdio: ["pipe", "pipe", "pipe"],
      });

      let stdoutBuffer = "";
      let stderrText = "";
      let sealedEvent: SealedEvent | undefined;
      let lastHelperError:
        { readonly code: string; readonly message: string } | undefined;
      let terminalErrorNotified = false;
      let stopping = false;
      let killedAbruptly = false;
      let exited = false;
      let exitCode: number | null = null;
      const exitWaiters: Array<() => void> = [];

      let resolveReadyWait:
        ((result: Result<void, CaptureSupervisorError>) => void) | undefined;
      let readySettled = false;

      function settleReady(result: Result<void, CaptureSupervisorError>): void {
        if (readySettled) return;
        readySettled = true;
        resolveReadyWait?.(result);
      }

      function notifyExit(): void {
        exited = true;
        while (exitWaiters.length > 0) {
          const waiter = exitWaiters.shift();
          waiter?.();
        }
      }

      function processLine(line: string): void {
        if (line.trim().length === 0) return;
        const parsed = parseCaptureTelemetryLine(line);
        if (!parsed.ok) return;
        const event = parsed.value;
        if (event.type === "ready") {
          settleReady(ok(undefined));
        } else if (event.type === "sealed") {
          sealedEvent = event;
          settleReady(ok(undefined));
        } else if (event.type === "error") {
          lastHelperError = { code: event.code, message: event.message };
          if (!event.recoverable) {
            terminalErrorNotified = true;
            settleReady(
              err({
                kind: "helper-error",
                code: event.code,
                message: event.message,
              }),
            );
          }
        }
        request.onEvent(event);
      }

      const readyPromise = new Promise<Result<void, CaptureSupervisorError>>(
        (resolve) => {
          resolveReadyWait = resolve;
        },
      );

      const readyTimer = setTimeout(() => {
        if (readySettled) return;
        child.kill("SIGKILL");
        settleReady(
          err({
            kind: "helper-error",
            code: "ready_timeout",
            message: `Capture helper did not report ready within ${readyTimeoutMs} ms`,
          }),
        );
      }, readyTimeoutMs);

      const handleProcessError = (
        cause: Error,
        isChildProcessError: boolean,
      ): void => {
        const wasReady = readySettled;
        settleReady(
          err({
            kind: "helper-error",
            code: "spawn_failed",
            message: cause.message,
          }),
        );
        if (
          wasReady &&
          !stopping &&
          !killedAbruptly &&
          sealedEvent === undefined &&
          !terminalErrorNotified
        ) {
          terminalErrorNotified = true;
          request.onEvent({
            type: "error",
            sessionId: request.sessionId,
            code: "helper_process_error",
            message: cause.message,
            recoverable: false,
            timestampMs: Date.now(),
          });
        }
        if (isChildProcessError) {
          notifyExit();
        } else if (!exited) {
          try {
            child.kill("SIGKILL");
          } catch {
            void 0;
          }
        }
      };

      child.stdin.on("error", (cause) => {
        if (isExpectedStdinCloseError(cause) || stopping || killedAbruptly) {
          return;
        }
        handleProcessError(cause, false);
      });
      child.stdout.on("error", (cause) => {
        handleProcessError(cause, false);
      });
      child.stderr.on("error", (cause) => {
        handleProcessError(cause, false);
      });

      child.stdout.on("data", (chunk: Buffer) => {
        stdoutBuffer += chunk.toString("utf8");
        let nl = stdoutBuffer.indexOf("\n");
        while (nl >= 0) {
          const line = stdoutBuffer.slice(0, nl);
          stdoutBuffer = stdoutBuffer.slice(nl + 1);
          processLine(line);
          nl = stdoutBuffer.indexOf("\n");
        }
      });

      child.stderr.on("data", (chunk: Buffer) => {
        stderrText += chunk.toString("utf8");
      });

      child.on("error", (cause) => {
        handleProcessError(cause, true);
      });

      child.on("close", (code, signal) => {
        if (stdoutBuffer.trim().length > 0) {
          processLine(stdoutBuffer);
          stdoutBuffer = "";
        }
        exitCode = code;
        if (!readySettled) {
          if (lastHelperError !== undefined) {
            settleReady(
              err({
                kind: "helper-error",
                code: lastHelperError.code,
                message: lastHelperError.message,
              }),
            );
          } else {
            settleReady(
              err({
                kind: "helper-error",
                code: "early_exit",
                message: `Capture helper exited (${String(code)}) before becoming ready${stderrText.trim().length > 0 ? `: ${stderrText.trim()}` : ""}`,
              }),
            );
          }
        } else if (
          !stopping &&
          !killedAbruptly &&
          sealedEvent === undefined &&
          !terminalErrorNotified
        ) {
          terminalErrorNotified = true;
          const detail = stderrText.trim();
          request.onEvent({
            type: "error",
            sessionId: request.sessionId,
            code: lastHelperError?.code ?? "unexpected_exit",
            message:
              lastHelperError?.message ??
              `Capture helper exited unexpectedly (code=${String(code)}, signal=${String(signal)})${detail.length > 0 ? `: ${detail}` : ""}`,
            recoverable: false,
            timestampMs: Date.now(),
          });
        }
        notifyExit();
      });

      const readyResult = await readyPromise;
      clearTimeout(readyTimer);
      if (!readyResult.ok) {
        if (!exited) {
          child.kill("SIGKILL");
        }
        return readyResult;
      }

      const handle: ActiveCaptureHandle = {
        async stopAndSeal(): Promise<
          Result<SealedEvent, CaptureSupervisorError>
        > {
          stopping = true;
          if (!exited) {
            if (!child.stdin.destroyed && child.stdin.writable) {
              try {
                child.stdin.end("stop\n");
              } catch {
                void 0;
              }
            }
            try {
              child.kill("SIGTERM");
            } catch {
              void 0;
            }
            await new Promise<void>((resolve) => {
              if (exited) {
                resolve();
                return;
              }
              const timer = setTimeout(() => {
                if (!exited) child.kill("SIGKILL");
                resolve();
              }, stopTimeoutMs);
              exitWaiters.push(() => {
                clearTimeout(timer);
                resolve();
              });
            });
          }
          if (sealedEvent !== undefined) {
            return ok(sealedEvent);
          }
          if (lastHelperError !== undefined) {
            return err({
              kind: "helper-error",
              code: lastHelperError.code,
              message: lastHelperError.message,
            });
          }
          return err({
            kind: "helper-error",
            code: "missing_sealed_event",
            message: `Capture helper exited (${String(exitCode)}) without sealed telemetry${stderrText.length > 0 ? `: ${stderrText.trim()}` : ""}`,
          });
        },

        async killAbruptly(): Promise<void> {
          killedAbruptly = true;
          if (exited) return;
          child.kill("SIGKILL");
          await new Promise<void>((resolve) => {
            if (exited) {
              resolve();
              return;
            }
            exitWaiters.push(resolve);
          });
        },
      };

      return ok(handle);
    },

    async recover(
      sessionDir: string,
    ): Promise<Result<SealedEvent, CaptureSupervisorError>> {
      const args = ["--session-dir", sessionDir, "--recover"];
      return new Promise<Result<SealedEvent, CaptureSupervisorError>>(
        (resolve) => {
          const child = spawn(options.binaryPath, args, {
            shell: false,
            stdio: ["ignore", "pipe", "pipe"],
          });

          let stdout = "";
          let stderr = "";
          let settled = false;

          const failRecover = (cause: Error): void => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            try {
              child.kill("SIGKILL");
            } catch {
              void 0;
            }
            resolve(
              err({
                kind: "helper-error",
                code: "spawn_failed",
                message: cause.message,
              }),
            );
          };

          const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            try {
              child.kill("SIGKILL");
            } catch {
              void 0;
            }
            resolve(
              err({
                kind: "helper-error",
                code: "recover_timeout",
                message: `Capture recovery timed out after ${recoverTimeoutMs} ms`,
              }),
            );
          }, recoverTimeoutMs);

          child.stdout.on("error", failRecover);
          child.stderr.on("error", failRecover);
          child.stdout.on("data", (chunk: Buffer) => {
            stdout += chunk.toString("utf8");
          });
          child.stderr.on("data", (chunk: Buffer) => {
            stderr += chunk.toString("utf8");
          });
          child.on("error", failRecover);
          child.on("close", (code) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            let sealed: SealedEvent | undefined;
            let helperErr:
              { readonly code: string; readonly message: string } | undefined;
            for (const line of stdout.split("\n")) {
              const trimmed = line.trim();
              if (trimmed.length === 0) continue;
              const parsed = parseCaptureTelemetryLine(trimmed);
              if (!parsed.ok) continue;
              if (parsed.value.type === "sealed") {
                sealed = parsed.value;
              } else if (parsed.value.type === "error") {
                helperErr = {
                  code: parsed.value.code,
                  message: parsed.value.message,
                };
              }
            }
            if (sealed !== undefined) {
              resolve(ok(sealed));
              return;
            }
            if (helperErr !== undefined) {
              resolve(
                err({
                  kind: "helper-error",
                  code: helperErr.code,
                  message: helperErr.message,
                }),
              );
              return;
            }
            resolve(
              err({
                kind: "helper-error",
                code: "recover_failed",
                message: `Capture recovery exited ${String(code)}${stderr.trim().length > 0 ? `: ${stderr.trim()}` : ""}`,
              }),
            );
          });
        },
      );
    },
  };
}

type NativeSegEnvelope = {
  readonly version: 1;
  readonly trackRole: DualTrackRole;
  readonly sequence: number;
  readonly sampleRate: number;
  readonly channelCount: 1 | 2;
  readonly sampleCount: number;
  readonly packets: readonly Uint8Array[];
  readonly peakBuckets: readonly number[];
  readonly payloadCrc32: number;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseNativeSegEnvelope(
  raw: string,
  expectedRole: DualTrackRole,
): NativeSegEnvelope | undefined {
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isRecord(decoded)) return undefined;
  const version = decoded["version"];
  const trackRole = decoded["trackRole"];
  const sequence = decoded["sequence"];
  const sampleRate = decoded["sampleRate"];
  const channelCount = decoded["channelCount"];
  const sampleCount = decoded["sampleCount"];
  const packetsBase64 = decoded["packetsBase64"];
  const peakBuckets = decoded["peakBuckets"];
  const payloadCrc32 = decoded["payloadCrc32"];
  if (
    version !== 1 ||
    trackRole !== expectedRole ||
    typeof sequence !== "number" ||
    !Number.isInteger(sequence) ||
    sequence < 1 ||
    sampleRate !== CANONICAL_CAPTURE_SAMPLE_RATE ||
    (channelCount !== 1 && channelCount !== 2) ||
    typeof sampleCount !== "number" ||
    !Number.isInteger(sampleCount) ||
    sampleCount < 0 ||
    !Array.isArray(packetsBase64) ||
    packetsBase64.length === 0 ||
    !Array.isArray(peakBuckets) ||
    typeof payloadCrc32 !== "number"
  ) {
    return undefined;
  }

  const packets: Uint8Array[] = [];
  for (const item of packetsBase64) {
    if (typeof item !== "string" || item.length === 0) return undefined;
    const buf = Buffer.from(item, "base64");
    if (buf.byteLength === 0) return undefined;
    packets.push(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
  }

  const peaks: number[] = [];
  for (const item of peakBuckets) {
    if (typeof item !== "number" || !Number.isFinite(item)) return undefined;
    peaks.push(Math.min(1, Math.max(0, item)));
  }

  const prefix = new TextEncoder().encode(
    `${expectedRole}:${sequence}:${sampleCount}:`,
  );
  const totalLen =
    prefix.byteLength + packets.reduce((sum, p) => sum + p.byteLength, 0);
  const crcPayload = new Uint8Array(totalLen);
  crcPayload.set(prefix, 0);
  let cursor = prefix.byteLength;
  for (const pkt of packets) {
    crcPayload.set(pkt, cursor);
    cursor += pkt.byteLength;
  }
  const actualCrc = computeOggCrc32(crcPayload);
  if (actualCrc !== payloadCrc32 >>> 0) {
    return undefined;
  }

  return {
    version: 1,
    trackRole: expectedRole,
    sequence,
    sampleRate,
    channelCount,
    sampleCount,
    packets,
    peakBuckets: peaks,
    payloadCrc32: payloadCrc32 >>> 0,
  };
}

export async function recoverNativeSegSessionDir(
  sessionDir: string,
  nowMs: () => number = () => Date.now(),
): Promise<Result<SealedEvent, CaptureSupervisorError>> {
  let sessionId = basename(sessionDir);
  try {
    const manifestRaw = await readFile(
      join(sessionDir, "manifest.json"),
      "utf8",
    );
    const parsed: unknown = JSON.parse(manifestRaw);
    if (isRecord(parsed) && typeof parsed["sessionId"] === "string") {
      sessionId = parsed["sessionId"];
    }
  } catch {
    sessionId = basename(sessionDir);
  }

  const roles: readonly DualTrackRole[] = ["local_mic", "system_audio"];
  const tracks: SealedTrackTelemetry[] = [];
  let maxDurationMs = 0;
  let discardedTempFiles = 0;
  let discardedCorruptSegments = 0;

  for (const role of roles) {
    const segDir = join(sessionDir, "segments", role);
    let entries: string[];
    try {
      entries = (await readdir(segDir)).sort();
    } catch {
      continue;
    }

    const allPackets: Uint8Array[] = [];
    const allPeaks: number[] = [];
    let totalFrames = 0;
    let lastSeq = 0;
    let channelCount: 1 | 2 = role === "system_audio" ? 2 : 1;

    for (const entry of entries) {
      if (entry.endsWith(".tmp") || entry.includes(".tmp.")) {
        discardedTempFiles += 1;
        continue;
      }
      if (!entry.endsWith(".seg")) continue;
      let rawText: string;
      try {
        rawText = await readFile(join(segDir, entry), "utf8");
      } catch {
        discardedCorruptSegments += 1;
        continue;
      }
      const env = parseNativeSegEnvelope(rawText, role);
      if (env === undefined || env.sequence <= lastSeq) {
        discardedCorruptSegments += 1;
        continue;
      }
      allPackets.push(...env.packets);
      allPeaks.push(...env.peakBuckets);
      totalFrames += env.sampleCount;
      channelCount = env.channelCount;
      lastSeq = env.sequence;
    }

    if (allPackets.length === 0 || totalFrames <= 0) continue;

    const oggBytes = buildOggOpusFromPackets({
      trackRole: role,
      channelCount,
      packets: allPackets,
      totalAudioFrames: totalFrames,
    });
    const verified = verifyOggOpusBytes(oggBytes);
    if (!verified.ok) {
      return err({
        kind: "invalid-audio",
        message: `Native .seg recovery produced invalid Ogg Opus: ${verified.error.message}`,
      });
    }

    const oggPath = join(sessionDir, `${role}.ogg`);
    await writeFile(oggPath, oggBytes, { mode: 0o600 });
    const durationMs = Math.max(
      1,
      Math.round((totalFrames * 1_000) / CANONICAL_CAPTURE_SAMPLE_RATE),
    );
    if (durationMs > maxDurationMs) maxDurationMs = durationMs;

    tracks.push({
      trackRole: role,
      filePath: oggPath,
      byteLength: oggBytes.byteLength,
      durationMs,
      sampleRate: CANONICAL_CAPTURE_SAMPLE_RATE,
      channelCount,
      waveformPeaks: allPeaks.length > 0 ? allPeaks : [0],
    });
  }

  if (tracks.length === 0) {
    return err({
      kind: "helper-error",
      code: "no_recoverable_segments",
      message: `No valid native .seg segments found in ${sessionDir}`,
    });
  }

  return ok({
    type: "sealed",
    sessionId,
    durationMs: maxDurationMs,
    tracks,
    recovered: true,
    discardedTempFiles,
    discardedCorruptSegments,
    timestampMs: nowMs(),
  });
}

type SyntheticTestSegment = {
  readonly trackRole: DualTrackRole;
  readonly sequence: number;
  readonly frameCount: number;
  readonly peaks: readonly number[];
};

function parseSyntheticTestSegment(
  raw: string,
): SyntheticTestSegment | undefined {
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isRecord(decoded)) return undefined;
  const trackRole = decoded["trackRole"];
  const sequence = decoded["sequence"];
  const frameCount = decoded["frameCount"];
  const rawPeaks = decoded["peaks"];
  if (
    (trackRole !== "local_mic" && trackRole !== "system_audio") ||
    typeof sequence !== "number" ||
    !Number.isInteger(sequence) ||
    sequence < 1 ||
    typeof frameCount !== "number" ||
    !Number.isInteger(frameCount) ||
    frameCount < 1 ||
    !Array.isArray(rawPeaks)
  ) {
    return undefined;
  }
  const peaks: number[] = [];
  for (const item of rawPeaks) {
    if (typeof item !== "number" || !Number.isFinite(item)) return undefined;
    peaks.push(Math.min(1, Math.max(0, item)));
  }
  return { trackRole, sequence, frameCount, peaks };
}

export function createSyntheticTestCaptureRunner(
  nowMs: () => number = () => Date.now(),
): CaptureProcessRunner {
  async function writeSegmentAtomic(
    sessionDir: string,
    segment: SyntheticTestSegment,
  ): Promise<number> {
    const segDir = join(sessionDir, "segments", segment.trackRole);
    await mkdir(segDir, { recursive: true, mode: 0o700 });
    const name = `seg-${String(segment.sequence).padStart(6, "0")}.json`;
    const tmpPath = join(segDir, `${name}.tmp`);
    const finalPath = join(segDir, name);
    const payload = JSON.stringify(segment);
    await writeFile(tmpPath, payload, { mode: 0o600 });
    await rename(tmpPath, finalPath);
    return Buffer.byteLength(payload, "utf8");
  }

  async function assembleFromSegments(
    sessionDir: string,
    sessionId: string,
    recovered: boolean,
  ): Promise<Result<SealedEvent, CaptureSupervisorError>> {
    const nativeAttempt = await recoverNativeSegSessionDir(sessionDir, nowMs);
    if (nativeAttempt.ok) {
      return nativeAttempt;
    }

    const roles: readonly DualTrackRole[] = ["local_mic", "system_audio"];
    const tracks: SealedTrackTelemetry[] = [];
    let maxDurationMs = 0;
    let discardedTempFiles = 0;
    let discardedCorruptSegments = 0;

    for (const role of roles) {
      const segDir = join(sessionDir, "segments", role);
      let entries: string[];
      try {
        entries = (await readdir(segDir)).sort();
      } catch {
        continue;
      }
      let totalFrames = 0;
      const peaks: number[] = [];
      for (const entry of entries) {
        if (entry.endsWith(".tmp") || entry.includes(".tmp.")) {
          discardedTempFiles += 1;
          continue;
        }
        if (!entry.endsWith(".json")) continue;
        let text: string;
        try {
          text = await readFile(join(segDir, entry), "utf8");
        } catch {
          discardedCorruptSegments += 1;
          continue;
        }
        const parsed = parseSyntheticTestSegment(text);
        if (parsed === undefined || parsed.trackRole !== role) {
          discardedCorruptSegments += 1;
          continue;
        }
        totalFrames += parsed.frameCount;
        peaks.push(...parsed.peaks);
      }
      if (totalFrames === 0) continue;
      const channelCount: 1 | 2 = role === "system_audio" ? 2 : 1;
      const oggBytes = buildSyntheticOggOpus({
        trackRole: role,
        channelCount,
        frameCount: totalFrames,
      });
      const oggPath = join(sessionDir, `${role}.ogg`);
      await writeFile(oggPath, oggBytes, { mode: 0o600 });
      const durationMs = totalFrames * 20;
      if (durationMs > maxDurationMs) maxDurationMs = durationMs;
      tracks.push({
        trackRole: role,
        filePath: oggPath,
        byteLength: oggBytes.byteLength,
        durationMs,
        sampleRate: CANONICAL_CAPTURE_SAMPLE_RATE,
        channelCount,
        waveformPeaks: peaks.length > 0 ? peaks : [0.25],
      });
    }

    if (tracks.length === 0) {
      return err({
        kind: "helper-error",
        code: "no_recoverable_segments",
        message: `No flushed segments available in ${sessionDir}`,
      });
    }

    return ok({
      type: "sealed",
      sessionId,
      durationMs: maxDurationMs,
      tracks,
      recovered,
      discardedTempFiles,
      discardedCorruptSegments,
      timestampMs: nowMs(),
    });
  }

  return {
    async start(
      request: CaptureProcessStartRequest,
    ): Promise<Result<ActiveCaptureHandle, CaptureSupervisorError>> {
      await mkdir(join(request.sessionDir, "segments", "local_mic"), {
        recursive: true,
        mode: 0o700,
      });
      await mkdir(join(request.sessionDir, "segments", "system_audio"), {
        recursive: true,
        mode: 0o700,
      });
      await writeFile(
        join(request.sessionDir, "manifest.json"),
        JSON.stringify({
          version: 1,
          sessionId: request.sessionId,
          flushIntervalMs: request.flushIntervalMs,
          state: "recording",
        }),
        { mode: 0o600 },
      );

      request.onEvent({
        type: "ready",
        sessionId: request.sessionId,
        mode: request.mode,
        flushIntervalMs: request.flushIntervalMs,
        timestampMs: nowMs(),
      });

      const framesPerFlush = Math.max(
        1,
        Math.round(request.flushIntervalMs / 20),
      );
      let sequence = 1;
      let stopped = false;

      async function flushOnce(): Promise<void> {
        if (stopped) return;
        const seq = sequence++;
        const micBytes = await writeSegmentAtomic(request.sessionDir, {
          trackRole: "local_mic",
          sequence: seq,
          frameCount: framesPerFlush,
          peaks: [0.35, 0.55],
        });
        const sysBytes = await writeSegmentAtomic(request.sessionDir, {
          trackRole: "system_audio",
          sequence: seq,
          frameCount: framesPerFlush,
          peaks: [0.2, 0.4],
        });
        const ts = nowMs();
        request.onEvent({
          type: "chunk_flushed",
          sessionId: request.sessionId,
          track: "local_mic",
          sequence: seq,
          granulePosition: 312 + seq * framesPerFlush * 960,
          durationMs: framesPerFlush * 20,
          byteLength: micBytes,
          timestampMs: ts,
        });
        request.onEvent({
          type: "chunk_flushed",
          sessionId: request.sessionId,
          track: "system_audio",
          sequence: seq,
          granulePosition: 312 + seq * framesPerFlush * 960,
          durationMs: framesPerFlush * 20,
          byteLength: sysBytes,
          timestampMs: ts,
        });
        request.onEvent({
          type: "vu",
          sessionId: request.sessionId,
          localMic: {
            track: "local_mic",
            rms: 0.35,
            peak: 0.55,
            clipping: false,
          },
          systemAudio: {
            track: "system_audio",
            rms: 0.2,
            peak: 0.4,
            clipping: false,
          },
          timestampMs: ts,
        });
      }

      await flushOnce();
      const timer = setInterval(() => {
        void flushOnce();
      }, request.flushIntervalMs);

      return ok({
        async stopAndSeal(): Promise<
          Result<SealedEvent, CaptureSupervisorError>
        > {
          stopped = true;
          clearInterval(timer);
          const assembled = await assembleFromSegments(
            request.sessionDir,
            request.sessionId,
            false,
          );
          if (assembled.ok) {
            request.onEvent(assembled.value);
          }
          return assembled;
        },
        async killAbruptly(): Promise<void> {
          stopped = true;
          clearInterval(timer);
        },
      });
    },

    async recover(
      sessionDir: string,
    ): Promise<Result<SealedEvent, CaptureSupervisorError>> {
      let sessionId = basename(sessionDir);
      try {
        const manifestRaw = await readFile(
          join(sessionDir, "manifest.json"),
          "utf8",
        );
        const parsed: unknown = JSON.parse(manifestRaw);
        if (isRecord(parsed) && typeof parsed["sessionId"] === "string") {
          sessionId = parsed["sessionId"];
        }
      } catch {
        return assembleFromSegments(sessionDir, sessionId, true);
      }
      return assembleFromSegments(sessionDir, sessionId, true);
    },
  };
}
