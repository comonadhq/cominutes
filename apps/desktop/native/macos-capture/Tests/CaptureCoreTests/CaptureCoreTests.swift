import CaptureCore
import Foundation
import Testing

private func makeTempDir(prefix: String) throws -> URL {
  let dir = FileManager.default.temporaryDirectory
    .appendingPathComponent("\(prefix)-\(UUID().uuidString)", isDirectory: true)
  try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
  return dir
}

private func makeSineFrames(
  frameCount: Int,
  channelCount: Int,
  sampleRate: Int = CaptureConfig.canonicalSampleRate,
  frequencyHz: Double,
  amplitude: Float
) -> [Float] {
  var samples: [Float] = []
  samples.reserveCapacity(frameCount * channelCount)
  let rate = Double(sampleRate)
  for idx in 0..<frameCount {
    let phase = 2.0 * Double.pi * frequencyHz * (Double(idx) / rate)
    let value = Float(sin(phase)) * amplitude
    for _ in 0..<channelCount {
      samples.append(value)
    }
  }
  return samples
}

@Test func captureStateMachineEnforcesIdleRecordingSealedTransitions() {
  let started = CaptureStateMachine.step(
    .idle,
    event: .start(sessionId: "sess-1", timestampMs: 1_000)
  )
  guard case .success(let recordingState) = started else {
    Issue.record("Expected Idle -> Recording transition to succeed")
    return
  }
  #expect(recordingState == .recording(sessionId: "sess-1", startedAtMs: 1_000))

  let illegalSecondStart = CaptureStateMachine.step(
    recordingState,
    event: .start(sessionId: "sess-2", timestampMs: 1_500)
  )
  guard case .failure(.invalidStateTransition) = illegalSecondStart else {
    Issue.record("Expected Recording -> start to fail")
    return
  }

  let illegalIdleSeal = CaptureStateMachine.step(
    .idle,
    event: .seal(timestampMs: 2_000, trackFiles: [:])
  )
  guard case .failure(.invalidStateTransition) = illegalIdleSeal else {
    Issue.record("Expected Idle -> seal to fail")
    return
  }

  let sealed = CaptureStateMachine.step(
    recordingState,
    event: .seal(timestampMs: 5_000, trackFiles: [.localMic: "/tmp/local_mic.ogg"])
  )
  guard case .success(let sealedState) = sealed else {
    Issue.record("Expected Recording -> Sealed transition to succeed")
    return
  }
  #expect(sealedState.label == "sealed")
}

@Test func realOpusEncodingFramesInOggAndIndependentlyDecodes440HzSineWave() {
  let frames48k = 24_000
  let micSamples = makeSineFrames(
    frameCount: frames48k,
    channelCount: 1,
    frequencyHz: 440.0,
    amplitude: 0.6
  )

  guard case .success(let encodedPackets) = OggOpusFraming.encodeOpusFrames(
    samples: micSamples,
    channelCount: 1
  ) else {
    Issue.record("Expected AVAudioConverter Opus encoding to succeed")
    return
  }
  #expect(encodedPackets.count == 25)
  #expect(encodedPackets.allSatisfy { $0.count > 10 })

  guard case .success(let oggBytes) = OggOpusFraming.buildTrackStream(
    trackRole: .localMic,
    packets: encodedPackets,
    totalAudioFrames: UInt64(frames48k)
  ) else {
    Issue.record("Expected Ogg Opus framing to succeed")
    return
  }

  #expect(Array(oggBytes.prefix(4)) == [0x4F, 0x67, 0x67, 0x53])
  #expect(oggBytes.range(of: Data("OpusHead".utf8)) != nil)
  #expect(oggBytes.range(of: Data("OpusTags".utf8)) != nil)

  guard case .success(let summary) = OggOpusFraming.verifyOggOpusStream(oggBytes) else {
    Issue.record("Expected Ogg Opus verification to succeed")
    return
  }
  #expect(summary.channelCount == 1)
  #expect(summary.inputSampleRate == 48_000)
  #expect(summary.trackRole == .localMic)
  #expect(summary.hasEndOfStream)
  #expect(summary.audioPacketCount == 25)
  #expect(summary.totalGranuleSamples == UInt64(frames48k) - UInt64(summary.preSkip))

  var corrupted = oggBytes
  corrupted[corrupted.count - 1] ^= 0xFF
  guard case .failure(.corruptOggStream) = OggOpusFraming.verifyOggOpusStream(corrupted) else {
    Issue.record("Expected CRC-32 mismatch on bit-flipped Ogg page")
    return
  }

  #if canImport(AVFoundation) && canImport(AudioToolbox)
  guard case .success(let extractedPackets) = OggOpusFraming.extractAudioPackets(from: oggBytes) else {
    Issue.record("Expected extracted Opus packets from Ogg container")
    return
  }
  guard case .success(let decodedPCM) = OpusCodec.decodePacketsToInterleavedPCM(
    extractedPackets,
    channelCount: 1
  ) else {
    Issue.record("Expected independent Opus decode to succeed")
    return
  }

  let steadyStart = 4_800
  let steadyEnd = min(decodedPCM.count, 19_200)
  let steadySlice = Array(decodedPCM[steadyStart..<steadyEnd])
  let meter = AudioMetering.computeMeterSnapshot(track: .localMic, samples: steadySlice)
  #expect(meter.rms > 0.25)

  var risingZeroCrossings = 0
  for idx in 1..<steadySlice.count {
    if steadySlice[idx - 1] <= 0.0 && steadySlice[idx] > 0.0 {
      risingZeroCrossings += 1
    }
  }
  let durationSec = Double(steadySlice.count) / Double(CaptureConfig.canonicalSampleRate)
  let measuredHz = Double(risingZeroCrossings) / durationSec
  #expect(abs(measuredHz - 440.0) < 15.0)
  #endif
}

@Test func stereo48kFrameCountingAnd44100ResamplingPreserveAccurateDurationAndFlushCadence() throws {
  let sessionDir = try makeTempDir(prefix: "cominutes-stereo-resample")
  defer { try? FileManager.default.removeItem(at: sessionDir) }

  guard case .success(let config) = CaptureConfig.validated(
    sessionId: "sess-stereo-44k",
    sessionDir: sessionDir.path,
    mode: .synthetic,
    flushIntervalMs: 1_000
  ) else {
    Issue.record("Expected valid capture config")
    return
  }

  let recorder = SessionRecorder(config: config)
  guard case .success = recorder.start(timestampMs: 1_000) else {
    Issue.record("Expected start to succeed")
    return
  }

  let oneSecondStereo = makeSineFrames(
    frameCount: 48_000,
    channelCount: 2,
    sampleRate: 48_000,
    frequencyHz: 330.0,
    amplitude: 0.4
  )
  #expect(oneSecondStereo.count == 96_000)

  guard case .success(let stereoEvents) = recorder.appendFrames(
    track: .systemAudio,
    interleavedSamples: oneSecondStereo,
    inputChannelCount: 2,
    inputSampleRate: 48_000,
    timestampMs: 2_000
  ) else {
    Issue.record("Expected stereo appendFrames to succeed")
    return
  }

  let stereoFlushes = stereoEvents.compactMap { event -> (Int, UInt32)? in
    if case .chunkFlushed(_, .systemAudio, let seq, _, let durMs, _, _) = event {
      return (durMs, seq)
    }
    return nil
  }
  #expect(stereoFlushes.count == 1)
  #expect(stereoFlushes.first?.0 == 1_000)

  let twoSeconds44kMono = makeSineFrames(
    frameCount: 88_200,
    channelCount: 1,
    sampleRate: 44_100,
    frequencyHz: 440.0,
    amplitude: 0.5
  )
  guard case .success(let micEvents) = recorder.appendFrames(
    track: .localMic,
    interleavedSamples: twoSeconds44kMono,
    inputChannelCount: 1,
    inputSampleRate: 44_100,
    timestampMs: 3_000
  ) else {
    Issue.record("Expected 44.1 kHz mic appendFrames to succeed")
    return
  }
  let micFlushes = micEvents.filter {
    if case .chunkFlushed(_, .localMic, _, _, _, _, _) = $0 { return true }
    return false
  }
  #expect(micFlushes.count >= 1)

  guard case .success(let sealed) = recorder.seal(timestampMs: 4_000) else {
    Issue.record("Expected seal to succeed")
    return
  }
  guard let sysTrack = sealed.tracks.first(where: { $0.trackRole == .systemAudio }) else {
    Issue.record("Expected system_audio track")
    return
  }
  #expect(sysTrack.durationMs == 1_000)
  let sysData = try Data(contentsOf: URL(fileURLWithPath: sysTrack.filePath))
  guard case .success(let sysSummary) = OggOpusFraming.verifyOggOpusStream(sysData) else {
    Issue.record("Expected valid stereo Ogg stream")
    return
  }
  #expect(sysSummary.channelCount == 2)
  #expect(sysSummary.audioPacketCount == 51)
  #expect(sysSummary.totalGranuleSamples == 48_000)
}

@Test func configAndCliDefaultToAutoAndRejectFlushIntervalOverTwoSeconds() {
  guard case .failure(.invalidFlushInterval(2_001)) = CaptureConfig.validated(
    sessionId: "sess-bad",
    sessionDir: "/tmp/sess-bad",
    flushIntervalMs: 2_001
  ) else {
    Issue.record("Expected flush interval > 2000 ms to fail")
    return
  }

  guard case .success(.capture(let autoOpts)) = CLIParser.parse(
    arguments: ["--session-dir", "/tmp/sess-auto"]
  ) else {
    Issue.record("Expected default CLI flags to parse")
    return
  }
  #expect(autoOpts.config.mode == .auto)
  #expect(autoOpts.config.flushIntervalMs == 2_000)

  guard case .failure(.invalidFlushInterval(2_500)) = CLIParser.parse(
    arguments: ["--session-dir", "/tmp/sess", "--flush-interval-ms", "2500"]
  ) else {
    Issue.record("Expected CLI parser to reject flush interval > 2000 ms")
    return
  }
}

@Test func vuMeteringAndWaveformPeaksMatchCanonicalBounds() {
  let samples: [Float] = [0.0, 0.25, -0.5, 1.0, -1.2, 0.0, 0.1, -0.8]
  let meter = AudioMetering.computeMeterSnapshot(track: .localMic, samples: samples)
  #expect(meter.track == .localMic)
  #expect(meter.peak == 1.0)
  #expect(meter.clipping)
  #expect(meter.rms > 0.5 && meter.rms <= 1.0)

  guard case .success(let normalized) = AudioMetering.computeNormalizedWaveformPeaks(
    samples: samples,
    bucketCount: 4
  ) else {
    Issue.record("Expected waveform peak computation to succeed")
    return
  }
  #expect(AudioMetering.quantizeWaveformPeaks(normalized) == [64, 255, 255, 204])
}

@Test func telemetryProtocolRoundTripsReadyAndAllMessageVariants() {
  let messages: [TelemetryMessage] = [
    .ready(
      sessionId: "sess-t",
      mode: .processTap,
      flushIntervalMs: 2_000,
      timestampMs: 90
    ),
    .status(
      state: "recording",
      sessionId: "sess-t",
      mode: .synthetic,
      flushIntervalMs: 2_000,
      timestampMs: 100
    ),
    .vu(
      sessionId: "sess-t",
      localMic: TrackMeterSnapshot(track: .localMic, rms: 0.2, peak: 0.5, clipping: false),
      systemAudio: TrackMeterSnapshot(track: .systemAudio, rms: 0.1, peak: 0.3, clipping: false),
      timestampMs: 200
    ),
    .chunkFlushed(
      sessionId: "sess-t",
      track: .localMic,
      sequence: 1,
      granulePosition: 96_312,
      durationMs: 2_000,
      byteLength: 1_024,
      timestampMs: 2_100
    ),
    .sealed(
      sessionId: "sess-t",
      durationMs: 4_000,
      tracks: [
        SealedTrackTelemetry(
          trackRole: .localMic,
          filePath: "/tmp/local_mic.ogg",
          byteLength: 2_048,
          durationMs: 4_000,
          sampleRate: 48_000,
          channelCount: 1,
          waveformPeaks: [0.25, 0.75]
        )
      ],
      recovered: false,
      discardedTempFiles: 0,
      discardedCorruptSegments: 0,
      timestampMs: 4_200
    ),
    .error(
      code: "permission_denied",
      message: "Microphone denied",
      recoverable: false,
      timestampMs: 5_000
    ),
  ]

  for message in messages {
    guard case .success(let encoded) = TelemetryProtocol.encodeNDJSONLine(message) else {
      Issue.record("Failed to encode telemetry message")
      return
    }
    #expect(!encoded.contains("\n"))
    guard case .success(let decoded) = TelemetryProtocol.decodeNDJSONLine(encoded) else {
      Issue.record("Failed to decode telemetry message: \(encoded)")
      return
    }
    #expect(decoded == message)
  }
}

@Test func recorderFlushesWithinTwoSecondsAndRecoversAfterSimulatedSigkill() throws {
  let sessionDir = try makeTempDir(prefix: "cominutes-capture-recovery")
  defer { try? FileManager.default.removeItem(at: sessionDir) }

  guard case .success(let config) = CaptureConfig.validated(
    sessionId: "sess-crash-01",
    sessionDir: sessionDir.path,
    mode: .synthetic,
    flushIntervalMs: 1_000
  ) else {
    Issue.record("Expected valid capture config")
    return
  }

  let recorder = SessionRecorder(config: config)
  guard case .success = recorder.start(timestampMs: 10_000) else {
    Issue.record("Expected recorder.start to succeed")
    return
  }

  let twoSecondsMic = makeSineFrames(
    frameCount: 96_000,
    channelCount: 1,
    frequencyHz: 440.0,
    amplitude: 0.6
  )
  let twoSecondsSys = makeSineFrames(
    frameCount: 96_000,
    channelCount: 2,
    frequencyHz: 330.0,
    amplitude: 0.4
  )

  guard case .success(let micEvents) = recorder.appendFrames(
    track: .localMic,
    interleavedSamples: twoSecondsMic,
    inputChannelCount: 1,
    inputSampleRate: 48_000,
    timestampMs: 12_000
  ) else {
    Issue.record("Expected mic appendFrames to succeed")
    return
  }
  guard case .success(let sysEvents) = recorder.appendFrames(
    track: .systemAudio,
    interleavedSamples: twoSecondsSys,
    inputChannelCount: 2,
    inputSampleRate: 48_000,
    timestampMs: 12_000
  ) else {
    Issue.record("Expected system appendFrames to succeed")
    return
  }

  let micFlushCount = micEvents.filter {
    if case .chunkFlushed = $0 { return true }
    return false
  }.count
  let sysFlushCount = sysEvents.filter {
    if case .chunkFlushed = $0 { return true }
    return false
  }.count
  #expect(micFlushCount == 2)
  #expect(sysFlushCount == 2)

  let micSegDir = sessionDir
    .appendingPathComponent("segments", isDirectory: true)
    .appendingPathComponent("local_mic", isDirectory: true)
  try Data("{truncated-temp".utf8).write(
    to: micSegDir.appendingPathComponent("seg-000003.seg.tmp.killed")
  )
  try Data("{\"version\":1,\"truncated\":".utf8).write(
    to: micSegDir.appendingPathComponent("seg-000003.seg")
  )

  let sysSegDir = sessionDir
    .appendingPathComponent("segments", isDirectory: true)
    .appendingPathComponent("system_audio", isDirectory: true)
  try Data("partial-bytes".utf8).write(
    to: sysSegDir.appendingPathComponent("seg-000003.seg.tmp.killed")
  )

  guard case .success(let recovered) = SessionRecovery.recoverInterruptedSession(
    sessionDir: sessionDir.path,
    nowMs: 15_000
  ) else {
    Issue.record("Expected crash recovery to succeed")
    return
  }

  #expect(recovered.recovered)
  #expect(recovered.sessionId == "sess-crash-01")
  #expect(recovered.durationMs == 2_000)
  #expect(recovered.discardedTempFiles == 2)
  #expect(recovered.discardedCorruptSegments == 1)
  #expect(recovered.tracks.count == 2)

  for track in recovered.tracks {
    let oggData = try Data(contentsOf: URL(fileURLWithPath: track.filePath))
    guard case .success(let summary) = OggOpusFraming.verifyOggOpusStream(oggData) else {
      Issue.record("Recovered Ogg track failed verification: \(track.trackRole.rawValue)")
      return
    }
    #expect(summary.trackRole == track.trackRole)
    #expect(summary.inputSampleRate == 48_000)
    #expect(summary.channelCount == track.trackRole.channelCount)
    #expect(summary.totalGranuleSamples == 96_000 - UInt64(summary.preSkip))
    #expect(summary.hasEndOfStream)
    #expect(!track.waveformPeaks.isEmpty)
    #expect(track.waveformPeaks.allSatisfy { $0 >= 0.0 && $0 <= 1.0 })
  }
}

@Test func residualFramesCarryAcrossThirtyNine41msFlushesWithMonotonicGranules() throws {
  let sessionDir = try makeTempDir(prefix: "cominutes-41ms-carry")
  defer { try? FileManager.default.removeItem(at: sessionDir) }

  guard case .success(let config) = CaptureConfig.validated(
    sessionId: "sess-41ms",
    sessionDir: sessionDir.path,
    mode: .synthetic,
    flushIntervalMs: 41
  ) else {
    Issue.record("Expected valid 41 ms capture config")
    return
  }

  let recorder = SessionRecorder(config: config)
  guard case .success = recorder.start(timestampMs: 1_000) else {
    Issue.record("Expected start to succeed")
    return
  }

  let framesPer41ms = 1_968
  let flushCount = 39
  let chunk = makeSineFrames(
    frameCount: framesPer41ms,
    channelCount: 1,
    sampleRate: 48_000,
    frequencyHz: 440.0,
    amplitude: 0.45
  )

  var intermediateFlushes = 0
  for i in 0..<flushCount {
    guard case .success(let events) = recorder.appendFrames(
      track: .localMic,
      interleavedSamples: chunk,
      inputChannelCount: 1,
      inputSampleRate: 48_000,
      timestampMs: Int64(1_000 + (i + 1) * 41)
    ) else {
      Issue.record("Expected 41 ms appendFrames \(i) to succeed")
      return
    }
    intermediateFlushes += events.filter {
      if case .chunkFlushed(_, .localMic, _, _, _, _, _) = $0 { return true }
      return false
    }.count
  }
  #expect(intermediateFlushes == flushCount)

  guard case .success(let sealed) = recorder.seal(timestampMs: 5_000) else {
    Issue.record("Expected seal after 39x41ms flushes to succeed")
    return
  }
  guard let micTrack = sealed.tracks.first(where: { $0.trackRole == .localMic }) else {
    Issue.record("Expected local_mic track")
    return
  }

  let oggData = try Data(contentsOf: URL(fileURLWithPath: micTrack.filePath))
  guard case .success(let pages) = OggPage.parsePages(from: oggData) else {
    Issue.record("Expected valid Ogg pages")
    return
  }
  #expect(pages.count >= 4)
  var prevGranule: UInt64 = 0
  for idx in 2..<pages.count {
    #expect(pages[idx].granulePosition > prevGranule)
    prevGranule = pages[idx].granulePosition
  }

  guard case .success(let summary) = OggOpusFraming.verifyOggOpusStream(oggData) else {
    Issue.record("Expected 39x41ms Ogg stream to pass strict RFC 7845 verification")
    return
  }
  #expect(summary.hasEndOfStream)
  #expect(summary.totalGranuleSamples == UInt64(framesPer41ms * flushCount))
}

@Test func asyncCapturePipelinePropagatesTerminalErrorsOffAudioThread() throws {
  let sessionDir = try makeTempDir(prefix: "cominutes-async-err")
  defer { try? FileManager.default.removeItem(at: sessionDir) }

  guard case .success(let config) = CaptureConfig.validated(
    sessionId: "sess-async-err",
    sessionDir: sessionDir.path,
    mode: .synthetic,
    flushIntervalMs: 1_000
  ) else {
    Issue.record("Expected valid capture config")
    return
  }

  let recorder = SessionRecorder(config: config)
  let errorSeen = LockedBool()
  let pipeline = AsyncCapturePipeline(
    recorder: recorder,
    onTelemetry: { _ in },
    onTerminalError: { _ in
      errorSeen.setTrue()
    }
  )

  pipeline.enqueueFromAudioCallback(
    track: .localMic,
    interleavedSamples: [0.1, 0.2, 0.3],
    inputChannelCount: 1,
    inputSampleRate: 48_000,
    timestampMs: 1_000
  )

  let sealed = pipeline.drainAndSeal(timestampMs: 2_000)
  guard case .failure(.invalidStateTransition) = sealed else {
    Issue.record("Expected unstarted pipeline to propagate invalidStateTransition error")
    return
  }
  #expect(errorSeen.value)
}

@Test func asyncCapturePipelineEmitsWriterOverrunTelemetryOnCapacityOverflow() throws {
  let sessionDir = try makeTempDir(prefix: "cominutes-async-overrun")
  defer { try? FileManager.default.removeItem(at: sessionDir) }

  guard case .success(let config) = CaptureConfig.validated(
    sessionId: "sess-overrun",
    sessionDir: sessionDir.path,
    mode: .synthetic,
    flushIntervalMs: 1_000
  ) else {
    Issue.record("Expected valid capture config")
    return
  }

  let recorder = SessionRecorder(config: config)
  guard case .success = recorder.start(timestampMs: 1_000) else {
    Issue.record("Expected recorder start to succeed")
    return
  }

  let overrunTelemetrySeen = LockedBool()
  let overrunTerminalSeen = LockedBool()
  let pipeline = AsyncCapturePipeline(
    recorder: recorder,
    maxQueuedBlocks: 1,
    onTelemetry: { msg in
      if case .error(let code, _, let recoverable, _) = msg,
        code == "writer_overrun",
        !recoverable
      {
        overrunTelemetrySeen.setTrue()
      }
    },
    onTerminalError: { err in
      if case .writerOverrun = err {
        overrunTerminalSeen.setTrue()
      }
    }
  )

  let oneSecondChunk = makeSineFrames(
    frameCount: 48_000,
    channelCount: 1,
    sampleRate: 48_000,
    frequencyHz: 440.0,
    amplitude: 0.4
  )

  for idx in 0..<16 {
    pipeline.enqueueFromAudioCallback(
      track: .localMic,
      interleavedSamples: oneSecondChunk,
      inputChannelCount: 1,
      inputSampleRate: 48_000,
      timestampMs: Int64(2_000 + idx * 10)
    )
  }

  let sealed = pipeline.drainAndSeal(timestampMs: 5_000)
  guard case .failure(.writerOverrun) = sealed else {
    Issue.record("Expected writerOverrun failure from drainAndSeal")
    return
  }
  #expect(overrunTelemetrySeen.value)
  #expect(overrunTerminalSeen.value)
}

@Test func alignedTwoSecondCapturePreservesAll96000DecodedFramesAfterPreSkip() throws {
  let sessionDir = try makeTempDir(prefix: "cominutes-aligned-2s")
  defer { try? FileManager.default.removeItem(at: sessionDir) }

  guard case .success(let config) = CaptureConfig.validated(
    sessionId: "sess-aligned-2s",
    sessionDir: sessionDir.path,
    mode: .synthetic,
    flushIntervalMs: 2_000
  ) else {
    Issue.record("Expected valid 2000 ms capture config")
    return
  }

  let recorder = SessionRecorder(config: config)
  guard case .success = recorder.start(timestampMs: 1_000) else {
    Issue.record("Expected start to succeed")
    return
  }

  let twoSecondsMono = makeSineFrames(
    frameCount: 96_000,
    channelCount: 1,
    sampleRate: 48_000,
    frequencyHz: 440.0,
    amplitude: 0.5
  )
  let twoSecondsStereo = makeSineFrames(
    frameCount: 96_000,
    channelCount: 2,
    sampleRate: 48_000,
    frequencyHz: 330.0,
    amplitude: 0.4
  )

  guard case .success = recorder.appendFrames(
    track: .localMic,
    interleavedSamples: twoSecondsMono,
    inputChannelCount: 1,
    inputSampleRate: 48_000,
    timestampMs: 3_000
  ) else {
    Issue.record("Expected mic appendFrames to succeed")
    return
  }
  guard case .success = recorder.appendFrames(
    track: .systemAudio,
    interleavedSamples: twoSecondsStereo,
    inputChannelCount: 2,
    inputSampleRate: 48_000,
    timestampMs: 3_000
  ) else {
    Issue.record("Expected system_audio appendFrames to succeed")
    return
  }

  guard case .success(let sealed) = recorder.seal(timestampMs: 3_010) else {
    Issue.record("Expected seal to succeed")
    return
  }
  #expect(sealed.tracks.count == 2)

  for track in sealed.tracks {
    let oggData = try Data(contentsOf: URL(fileURLWithPath: track.filePath))
    guard case .success(let summary) = OggOpusFraming.verifyOggOpusStream(oggData) else {
      Issue.record("Expected sealed aligned Ogg track to verify")
      return
    }
    #expect(summary.totalGranuleSamples == 96_000)
    #expect(summary.hasEndOfStream)

    #if canImport(AVFoundation) && canImport(AudioToolbox)
    guard case .success(let packets) = OggOpusFraming.extractAudioPackets(from: oggData) else {
      Issue.record("Expected to extract Opus packets")
      return
    }
    guard case .success(let rawDecoded) = OpusCodec.decodePacketsToInterleavedPCM(
      packets,
      channelCount: track.channelCount
    ) else {
      Issue.record("Expected AVAudioConverter decode to succeed")
      return
    }
    let chCount = Int(track.channelCount)
    let rawFrames = rawDecoded.count / chCount
    let trimmedEnd = min(rawFrames, Int(summary.totalGranuleSamples) + Int(summary.preSkip))
    let trimmedFrames = max(0, trimmedEnd - Int(summary.preSkip))
    #expect(trimmedFrames == 96_000)
    #endif
  }
}

private final class LockedBool: @unchecked Sendable {
  private let lock = NSLock()
  private var flag = false

  var value: Bool {
    lock.lock()
    defer { lock.unlock() }
    return flag
  }

  func setTrue() {
    lock.lock()
    flag = true
    lock.unlock()
  }
}
