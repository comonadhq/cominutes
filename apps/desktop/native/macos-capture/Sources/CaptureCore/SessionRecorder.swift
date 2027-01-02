import Darwin
import Foundation

public struct FlushedSegmentEnvelope: Codable, Equatable, Sendable {
  public let version: Int
  public let trackRole: CaptureTrackRole
  public let sequence: UInt32
  public let sampleRate: Int
  public let channelCount: UInt8
  public let sampleCount: Int
  public let durationMs: Int
  public let granuleEnd: UInt64
  public let packetsBase64: [String]
  public let peakBuckets: [Double]
  public let payloadCrc32: UInt32

  public static func computeChecksum(
    trackRole: CaptureTrackRole,
    sequence: UInt32,
    sampleCount: Int,
    packets: [Data]
  ) -> UInt32 {
    var payload = Data("\(trackRole.rawValue):\(sequence):\(sampleCount):".utf8)
    for packet in packets {
      payload.append(packet)
    }
    return OggCRC32.compute(payload)
  }
}

public struct SessionManifest: Codable, Equatable, Sendable {
  public let version: Int
  public let sessionId: String
  public let mode: CaptureBackendMode
  public let sampleRate: Int
  public let flushIntervalMs: Int
  public let state: String
  public let startedAtMs: Int64
  public let updatedAtMs: Int64
  public let flushedCounts: [String: UInt32]
}

public struct SealedSessionResult: Equatable, Sendable {
  public let sessionId: String
  public let durationMs: Int
  public let tracks: [SealedTrackTelemetry]
  public let recovered: Bool
  public let discardedTempFiles: Int
  public let discardedCorruptSegments: Int
}

public enum AtomicFileIO {
  public static func writeAtomically(_ data: Data, to destinationURL: URL) -> Result<Void, CaptureError> {
    let fm = FileManager.default
    let parentDir = destinationURL.deletingLastPathComponent()
    do {
      try fm.createDirectory(at: parentDir, withIntermediateDirectories: true)
    } catch {
      return .failure(.ioError("Failed to create directory \(parentDir.path): \(error)"))
    }

    let tempName = "\(destinationURL.lastPathComponent).tmp.\(UUID().uuidString)"
    let tempURL = parentDir.appendingPathComponent(tempName)

    let fd = open(tempURL.path, O_WRONLY | O_CREAT | O_EXCL, S_IRUSR | S_IWUSR)
    if fd < 0 {
      return .failure(.ioError("Failed to open temp file \(tempURL.path): errno \(errno)"))
    }

    let writeResult: Result<Void, CaptureError> = data.withUnsafeBytes { rawBuffer in
      guard let base = rawBuffer.baseAddress else {
        return .success(())
      }
      var written = 0
      while written < rawBuffer.count {
        let chunk = write(fd, base.advanced(by: written), rawBuffer.count - written)
        if chunk <= 0 {
          return .failure(.ioError("Short write to \(tempURL.path): errno \(errno)"))
        }
        written += chunk
      }
      if fsync(fd) != 0 {
        return .failure(.ioError("fsync failed on \(tempURL.path): errno \(errno)"))
      }
      return .success(())
    }

    let closeStatus = close(fd)
    if case .failure(let error) = writeResult {
      _ = unlink(tempURL.path)
      return .failure(error)
    }
    if closeStatus != 0 {
      _ = unlink(tempURL.path)
      return .failure(.ioError("close failed on \(tempURL.path): errno \(errno)"))
    }

    if Darwin.rename(tempURL.path, destinationURL.path) != 0 {
      let errCode = errno
      _ = unlink(tempURL.path)
      return .failure(.ioError("Atomic rename to \(destinationURL.path) failed: errno \(errCode)"))
    }

    let dirFd = open(parentDir.path, O_RDONLY)
    if dirFd >= 0 {
      _ = fsync(dirFd)
      _ = close(dirFd)
    }
    return .success(())
  }
}

public final class SessionRecorder: @unchecked Sendable {
  private let lock = NSLock()
  public let config: CaptureConfig
  private var state: CaptureState = .idle
  private var startedAtMs: Int64 = 0
  private var pendingInterleaved: [CaptureTrackRole: [Float]] = [
    .localMic: [],
    .systemAudio: [],
  ]
  private var nextSequence: [CaptureTrackRole: UInt32] = [
    .localMic: 1,
    .systemAudio: 1,
  ]
  private var cumulativeFrames: [CaptureTrackRole: UInt64] = [
    .localMic: 0,
    .systemAudio: 0,
  ]
  private var latestMeter: [CaptureTrackRole: TrackMeterSnapshot] = [
    .localMic: TrackMeterSnapshot(track: .localMic, rms: 0, peak: 0, clipping: false),
    .systemAudio: TrackMeterSnapshot(track: .systemAudio, rms: 0, peak: 0, clipping: false),
  ]
  #if canImport(AVFoundation) && canImport(AudioToolbox)
  private var encoders: [CaptureTrackRole: OpusStreamEncoder] = [:]
  #endif

  public init(config: CaptureConfig) {
    self.config = config
  }

  public var currentState: CaptureState {
    lock.lock()
    defer { lock.unlock() }
    return state
  }

  public func start(timestampMs: Int64) -> Result<TelemetryMessage, CaptureError> {
    lock.lock()
    defer { lock.unlock() }

    switch CaptureStateMachine.step(
      state,
      event: .start(sessionId: config.sessionId, timestampMs: timestampMs)
    ) {
    case .failure(let error):
      return .failure(error)
    case .success(let nextState):
      #if canImport(AVFoundation) && canImport(AudioToolbox)
      for role in CaptureTrackRole.allCases {
        do {
          encoders[role] = try OpusStreamEncoder(channelCount: role.channelCount)
        } catch let err as CaptureError {
          return .failure(err)
        } catch {
          return .failure(.codecError(error.localizedDescription))
        }
      }
      #endif

      let fm = FileManager.default
      let sessionURL = URL(fileURLWithPath: config.sessionDir, isDirectory: true)
      for role in CaptureTrackRole.allCases {
        let trackSegDir = sessionURL
          .appendingPathComponent("segments", isDirectory: true)
          .appendingPathComponent(role.rawValue, isDirectory: true)
        do {
          try fm.createDirectory(at: trackSegDir, withIntermediateDirectories: true)
        } catch {
          return .failure(.ioError("Failed to prepare staging dir \(trackSegDir.path): \(error)"))
        }
      }
      state = nextState
      startedAtMs = timestampMs
      if case .failure(let err) = writeManifestLocked(stateLabel: "recording", timestampMs: timestampMs) {
        return .failure(err)
      }
      return .success(
        .status(
          state: state.label,
          sessionId: config.sessionId,
          mode: config.mode,
          flushIntervalMs: config.flushIntervalMs,
          timestampMs: timestampMs
        )
      )
    }
  }

  public func appendSamples(
    track: CaptureTrackRole,
    samples: [Float],
    timestampMs: Int64
  ) -> Result<[TelemetryMessage], CaptureError> {
    appendFrames(
      track: track,
      interleavedSamples: samples,
      inputChannelCount: track.channelCount,
      inputSampleRate: CaptureConfig.canonicalSampleRate,
      timestampMs: timestampMs
    )
  }

  public func appendFrames(
    track: CaptureTrackRole,
    interleavedSamples: [Float],
    inputChannelCount: UInt8,
    inputSampleRate: Int,
    timestampMs: Int64
  ) -> Result<[TelemetryMessage], CaptureError> {
    lock.lock()
    defer { lock.unlock() }

    guard case .recording = state else {
      return .failure(.invalidStateTransition(from: state.label, event: "append_samples"))
    }
    if interleavedSamples.isEmpty {
      return .success([])
    }

    let normalizedInterleaved: [Float]
    #if canImport(AVFoundation) && canImport(AudioToolbox)
    switch OpusCodec.normalizeAndResampleTo48k(
      interleavedSamples: interleavedSamples,
      inputChannelCount: inputChannelCount,
      inputSampleRate: inputSampleRate,
      targetChannelCount: track.channelCount
    ) {
    case .success(let resampled):
      normalizedInterleaved = resampled
    case .failure(let error):
      return .failure(error)
    }
    #else
    if inputSampleRate != CaptureConfig.canonicalSampleRate {
      return .failure(.invalidSampleRate(inputSampleRate))
    }
    normalizedInterleaved = interleavedSamples
    #endif

    if normalizedInterleaved.isEmpty {
      return .success([])
    }

    latestMeter[track] = AudioMetering.computeMeterSnapshot(
      track: track,
      samples: normalizedInterleaved
    )

    var buffer = pendingInterleaved[track] ?? []
    buffer.append(contentsOf: normalizedInterleaved)

    var emitted: [TelemetryMessage] = []
    let chCount = Int(track.channelCount)
    let thresholdScalars = config.flushFrameThreshold * chCount
    let packetFrames = CaptureConfig.framesPerOpusPacket

    while buffer.count >= thresholdScalars {
      let chunkTargetFrames = min(buffer.count / chCount, config.flushFrameThreshold)
      let flushFrames = (chunkTargetFrames / packetFrames) * packetFrames
      if flushFrames < packetFrames {
        break
      }
      let flushScalars = flushFrames * chCount
      let chunk = Array(buffer.prefix(flushScalars))
      switch flushChunkLocked(
        track: track,
        interleavedChunk: chunk,
        isFinalSeal: false,
        timestampMs: timestampMs
      ) {
      case .success(let message):
        buffer.removeFirst(flushScalars)
        emitted.append(message)
      case .failure(let error):
        pendingInterleaved[track] = buffer
        return .failure(error)
      }
    }

    pendingInterleaved[track] = buffer
    emitted.append(
      .vu(
        sessionId: config.sessionId,
        localMic: latestMeter[.localMic]
          ?? TrackMeterSnapshot(track: .localMic, rms: 0, peak: 0, clipping: false),
        systemAudio: latestMeter[.systemAudio]
          ?? TrackMeterSnapshot(track: .systemAudio, rms: 0, peak: 0, clipping: false),
        timestampMs: timestampMs
      )
    )
    return .success(emitted)
  }

  public func flushPending(timestampMs: Int64) -> Result<[TelemetryMessage], CaptureError> {
    lock.lock()
    defer { lock.unlock() }

    guard case .recording = state else {
      return .failure(.invalidStateTransition(from: state.label, event: "flush_pending"))
    }

    var emitted: [TelemetryMessage] = []
    let packetFrames = CaptureConfig.framesPerOpusPacket
    for role in CaptureTrackRole.allCases {
      var buffered = pendingInterleaved[role] ?? []
      let chCount = Int(role.channelCount)
      let flushFrames = ((buffered.count / chCount) / packetFrames) * packetFrames
      if flushFrames < packetFrames { continue }
      let flushScalars = flushFrames * chCount
      let chunk = Array(buffered.prefix(flushScalars))
      switch flushChunkLocked(
        track: role,
        interleavedChunk: chunk,
        isFinalSeal: false,
        timestampMs: timestampMs
      ) {
      case .success(let message):
        buffered.removeFirst(flushScalars)
        pendingInterleaved[role] = buffered
        emitted.append(message)
      case .failure(let error):
        return .failure(error)
      }
    }
    return .success(emitted)
  }

  public func seal(timestampMs: Int64) -> Result<SealedSessionResult, CaptureError> {
    lock.lock()
    defer { lock.unlock() }

    guard case .recording = state else {
      return .failure(.invalidStateTransition(from: state.label, event: "seal"))
    }

    for role in CaptureTrackRole.allCases {
      let buffered = pendingInterleaved[role] ?? []
      let priorFrames = cumulativeFrames[role] ?? 0
      if buffered.isEmpty && priorFrames == 0 { continue }
      if case .failure(let err) = flushChunkLocked(
        track: role,
        interleavedChunk: buffered,
        isFinalSeal: true,
        timestampMs: timestampMs
      ) {
        return .failure(err)
      }
      pendingInterleaved[role] = []
    }

    let assembled = SessionRecovery.assembleSession(
      sessionDir: config.sessionDir,
      sessionIdOverride: config.sessionId,
      modeOverride: config.mode,
      flushIntervalOverride: config.flushIntervalMs,
      recovered: false,
      nowMs: timestampMs
    )
    switch assembled {
    case .failure(let error):
      return .failure(error)
    case .success(let result):
      var trackMap: [CaptureTrackRole: String] = [:]
      for track in result.tracks {
        trackMap[track.trackRole] = track.filePath
      }
      switch CaptureStateMachine.step(
        state,
        event: .seal(timestampMs: timestampMs, trackFiles: trackMap)
      ) {
      case .failure(let error):
        return .failure(error)
      case .success(let sealedState):
        state = sealedState
        return .success(result)
      }
    }
  }

  private func flushChunkLocked(
    track: CaptureTrackRole,
    interleavedChunk: [Float],
    isFinalSeal: Bool,
    timestampMs: Int64
  ) -> Result<TelemetryMessage, CaptureError> {
    let chCount = Int(track.channelCount)
    let frameCount = interleavedChunk.count / chCount
    if frameCount <= 0 && !isFinalSeal {
      return .failure(.emptySamples)
    }

    let sequence = nextSequence[track] ?? 1
    let preSkipInt: Int
    let encodedPackets: [Data]
    #if canImport(AVFoundation) && canImport(AudioToolbox)
    let streamEncoder = encoders[track]
    preSkipInt = Int(streamEncoder?.preSkip ?? OggOpusFraming.defaultPreSkip)
    if let encoder = streamEncoder {
      if isFinalSeal {
        switch encoder.encodeFinalWithPadding(
          interleavedChunk,
          trailingZeroFrames: preSkipInt
        ) {
        case .success(let packets):
          encodedPackets = packets
        case .failure(let error):
          return .failure(error)
        }
      } else {
        switch encoder.encodeWholePackets(interleavedChunk) {
        case .success(let whole):
          if whole.packets.isEmpty {
            return .failure(.emptySamples)
          }
          encodedPackets = whole.packets
        case .failure(let error):
          return .failure(error)
        }
      }
    } else {
      switch OpusCodec.encodeInterleavedFrames(
        interleavedChunk,
        channelCount: track.channelCount
      ) {
      case .success(let packets):
        encodedPackets = packets
      case .failure(let error):
        return .failure(error)
      }
    }
    #else
    return .failure(.unsupportedPlatform("AVFoundation Opus encoding requires macOS"))
    #endif

    let peakBuckets: [Double]
    if frameCount > 0 {
      let bucketCount = min(64, max(1, frameCount / CaptureConfig.framesPerOpusPacket))
      switch AudioMetering.computeNormalizedWaveformPeaks(
        samples: interleavedChunk,
        bucketCount: bucketCount
      ) {
      case .success(let peaks):
        peakBuckets = peaks
      case .failure(let error):
        return .failure(error)
      }
    } else {
      peakBuckets = []
    }

    let prevFrames = cumulativeFrames[track] ?? 0
    let newTotalFrames = prevFrames + UInt64(frameCount)
    let preSkipValue = UInt64(preSkipInt)
    let granuleEnd = preSkipValue + newTotalFrames
    let durationMs = frameCount > 0 ? max(1, (frameCount * 1_000) / config.sampleRate) : 0
    let checksum = FlushedSegmentEnvelope.computeChecksum(
      trackRole: track,
      sequence: sequence,
      sampleCount: frameCount,
      packets: encodedPackets
    )

    let envelope = FlushedSegmentEnvelope(
      version: 1,
      trackRole: track,
      sequence: sequence,
      sampleRate: config.sampleRate,
      channelCount: track.channelCount,
      sampleCount: frameCount,
      durationMs: durationMs,
      granuleEnd: granuleEnd,
      packetsBase64: encodedPackets.map { $0.base64EncodedString() },
      peakBuckets: peakBuckets,
      payloadCrc32: checksum
    )

    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys]
    let encodedEnvelope: Data
    do {
      encodedEnvelope = try encoder.encode(envelope)
    } catch {
      return .failure(.ioError("Failed to encode segment \(sequence): \(error)"))
    }

    let segmentURL = URL(fileURLWithPath: config.sessionDir, isDirectory: true)
      .appendingPathComponent("segments", isDirectory: true)
      .appendingPathComponent(track.rawValue, isDirectory: true)
      .appendingPathComponent(String(format: "seg-%06u.seg", sequence))

    if case .failure(let err) = AtomicFileIO.writeAtomically(encodedEnvelope, to: segmentURL) {
      return .failure(err)
    }

    nextSequence[track] = sequence + 1
    cumulativeFrames[track] = newTotalFrames
    if case .failure(let err) = writeManifestLocked(stateLabel: "recording", timestampMs: timestampMs) {
      return .failure(err)
    }

    return .success(
      .chunkFlushed(
        sessionId: config.sessionId,
        track: track,
        sequence: sequence,
        granulePosition: granuleEnd,
        durationMs: durationMs,
        byteLength: encodedEnvelope.count,
        timestampMs: timestampMs
      )
    )
  }

  private func writeManifestLocked(stateLabel: String, timestampMs: Int64) -> Result<Void, CaptureError> {
    var counts: [String: UInt32] = [:]
    for role in CaptureTrackRole.allCases {
      let nextSeq = nextSequence[role] ?? 1
      counts[role.rawValue] = nextSeq > 0 ? nextSeq - 1 : 0
    }
    let manifest = SessionManifest(
      version: 1,
      sessionId: config.sessionId,
      mode: config.mode,
      sampleRate: config.sampleRate,
      flushIntervalMs: config.flushIntervalMs,
      state: stateLabel,
      startedAtMs: startedAtMs,
      updatedAtMs: timestampMs,
      flushedCounts: counts
    )
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys]
    let data: Data
    do {
      data = try encoder.encode(manifest)
    } catch {
      return .failure(.ioError("Failed to encode session manifest: \(error)"))
    }
    let manifestURL = URL(fileURLWithPath: config.sessionDir, isDirectory: true)
      .appendingPathComponent("manifest.json")
    return AtomicFileIO.writeAtomically(data, to: manifestURL)
  }
}

public final class AsyncCapturePipeline: @unchecked Sendable {
  private let recorder: SessionRecorder
  private let writerQueue = DispatchQueue(
    label: "org.comonadhq.cominutes.capture.writer",
    qos: .userInitiated
  )
  private let stateLock = NSLock()
  private let maxQueuedBlocks: Int
  private var queuedBlocks = 0
  private var terminalError: CaptureError?
  private let onTelemetry: @Sendable (TelemetryMessage) -> Void
  private let onTerminalError: @Sendable (CaptureError) -> Void

  public init(
    recorder: SessionRecorder,
    maxQueuedBlocks: Int = 64,
    onTelemetry: @escaping @Sendable (TelemetryMessage) -> Void,
    onTerminalError: @escaping @Sendable (CaptureError) -> Void
  ) {
    self.recorder = recorder
    self.maxQueuedBlocks = maxQueuedBlocks
    self.onTelemetry = onTelemetry
    self.onTerminalError = onTerminalError
  }

  public var currentError: CaptureError? {
    stateLock.lock()
    defer { stateLock.unlock() }
    return terminalError
  }

  public func enqueueFromAudioCallback(
    track: CaptureTrackRole,
    interleavedSamples: [Float],
    inputChannelCount: UInt8,
    inputSampleRate: Int,
    timestampMs: Int64
  ) {
    stateLock.lock()
    if terminalError != nil {
      stateLock.unlock()
      return
    }
    if queuedBlocks >= maxQueuedBlocks {
      let overrun = CaptureError.writerOverrun(
        "Audio writer queue reached capacity \(maxQueuedBlocks) for \(track.rawValue)"
      )
      terminalError = overrun
      stateLock.unlock()
      onTelemetry(
        .error(
          code: overrun.code,
          message: overrun.description,
          recoverable: false,
          timestampMs: timestampMs
        )
      )
      onTerminalError(overrun)
      return
    }
    queuedBlocks += 1
    stateLock.unlock()

    writerQueue.async { [weak self] in
      guard let self else { return }
      let result = self.recorder.appendFrames(
        track: track,
        interleavedSamples: interleavedSamples,
        inputChannelCount: inputChannelCount,
        inputSampleRate: inputSampleRate,
        timestampMs: timestampMs
      )

      self.stateLock.lock()
      self.queuedBlocks = max(0, self.queuedBlocks - 1)
      let hadPriorError = self.terminalError != nil
      if case .failure(let error) = result, !hadPriorError {
        self.terminalError = error
      }
      self.stateLock.unlock()

      switch result {
      case .success(let messages):
        for msg in messages {
          self.onTelemetry(msg)
        }
      case .failure(let error):
        if !hadPriorError {
          self.onTerminalError(error)
        }
      }
    }
  }

  public func drainAndSeal(timestampMs: Int64) -> Result<SealedSessionResult, CaptureError> {
    var drainedError: CaptureError?
    writerQueue.sync {
      self.stateLock.lock()
      drainedError = self.terminalError
      self.stateLock.unlock()
    }
    if let error = drainedError {
      return .failure(error)
    }
    return writerQueue.sync {
      self.recorder.seal(timestampMs: timestampMs)
    }
  }
}

public enum SessionRecovery {
  public static func recoverInterruptedSession(
    sessionDir: String,
    nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1_000)
  ) -> Result<SealedSessionResult, CaptureError> {
    assembleSession(
      sessionDir: sessionDir,
      sessionIdOverride: nil,
      modeOverride: nil,
      flushIntervalOverride: nil,
      recovered: true,
      nowMs: nowMs
    )
  }

  internal static func assembleSession(
    sessionDir: String,
    sessionIdOverride: String?,
    modeOverride: CaptureBackendMode?,
    flushIntervalOverride: Int?,
    recovered: Bool,
    nowMs: Int64
  ) -> Result<SealedSessionResult, CaptureError> {
    let fm = FileManager.default
    let sessionURL = URL(fileURLWithPath: sessionDir, isDirectory: true)
    let manifestURL = sessionURL.appendingPathComponent("manifest.json")
    let existingManifest = readManifestIfValid(at: manifestURL)

    let sessionId = sessionIdOverride
      ?? existingManifest?.sessionId
      ?? sessionURL.lastPathComponent
    let mode = modeOverride ?? existingManifest?.mode ?? .auto
    let flushIntervalMs = flushIntervalOverride
      ?? existingManifest?.flushIntervalMs
      ?? CaptureConfig.maxFlushIntervalMs

    var discardedTempFiles = 0
    var discardedCorruptSegments = 0
    var sealedTracks: [SealedTrackTelemetry] = []
    var maxDurationMs = 0
    var flushedCounts: [String: UInt32] = [:]

    if let topEntries = try? fm.contentsOfDirectory(atPath: sessionURL.path) {
      for entry in topEntries where entry.contains(".tmp.") || entry.hasSuffix(".tmp") {
        let tmpURL = sessionURL.appendingPathComponent(entry)
        try? fm.removeItem(at: tmpURL)
        discardedTempFiles += 1
      }
    }

    for role in CaptureTrackRole.allCases {
      let trackDir = sessionURL
        .appendingPathComponent("segments", isDirectory: true)
        .appendingPathComponent(role.rawValue, isDirectory: true)

      guard let entries = try? fm.contentsOfDirectory(atPath: trackDir.path) else {
        continue
      }

      var validPackets: [Data] = []
      var combinedPeaks: [Double] = []
      var totalFrames = 0
      var lastSequence: UInt32 = 0
      var validSegmentCount: UInt32 = 0

      for entry in entries.sorted() {
        let fileURL = trackDir.appendingPathComponent(entry)
        if entry.contains(".tmp.") || entry.hasSuffix(".tmp") {
          try? fm.removeItem(at: fileURL)
          discardedTempFiles += 1
          continue
        }
        guard entry.hasSuffix(".seg") else {
          continue
        }
        guard
          let rawData = try? Data(contentsOf: fileURL),
          let envelope = try? JSONDecoder().decode(FlushedSegmentEnvelope.self, from: rawData),
          envelope.version == 1,
          envelope.trackRole == role,
          envelope.sampleRate == CaptureConfig.canonicalSampleRate,
          envelope.sampleCount >= 0,
          envelope.sequence > lastSequence
        else {
          discardedCorruptSegments += 1
          continue
        }

        var decodedPackets: [Data] = []
        var packetsValid = !envelope.packetsBase64.isEmpty
        for encoded in envelope.packetsBase64 {
          guard let bytes = Data(base64Encoded: encoded), !bytes.isEmpty else {
            packetsValid = false
            break
          }
          decodedPackets.append(bytes)
        }
        if !packetsValid {
          discardedCorruptSegments += 1
          continue
        }

        let expectedCrc = FlushedSegmentEnvelope.computeChecksum(
          trackRole: envelope.trackRole,
          sequence: envelope.sequence,
          sampleCount: envelope.sampleCount,
          packets: decodedPackets
        )
        if expectedCrc != envelope.payloadCrc32 {
          discardedCorruptSegments += 1
          continue
        }

        validPackets.append(contentsOf: decodedPackets)
        combinedPeaks.append(contentsOf: envelope.peakBuckets)
        totalFrames += envelope.sampleCount
        lastSequence = envelope.sequence
        validSegmentCount += 1
      }

      flushedCounts[role.rawValue] = validSegmentCount
      if validPackets.isEmpty || totalFrames <= 0 {
        continue
      }

      let oggBytes: Data
      switch OggOpusFraming.buildTrackStream(
        trackRole: role,
        packets: validPackets,
        totalAudioFrames: UInt64(totalFrames)
      ) {
      case .success(let built):
        oggBytes = built
      case .failure(let error):
        return .failure(error)
      }

      if case .failure(let verifyError) = OggOpusFraming.verifyOggOpusStream(oggBytes) {
        return .failure(verifyError)
      }

      let oggURL = sessionURL.appendingPathComponent(role.oggFileName)
      if case .failure(let writeErr) = AtomicFileIO.writeAtomically(oggBytes, to: oggURL) {
        return .failure(writeErr)
      }

      let durationMs = max(1, (totalFrames * 1_000) / CaptureConfig.canonicalSampleRate)
      if durationMs > maxDurationMs {
        maxDurationMs = durationMs
      }

      let downsampledPeaks = downsamplePeaks(combinedPeaks, maxBuckets: 256)
      sealedTracks.append(
        SealedTrackTelemetry(
          trackRole: role,
          filePath: oggURL.path,
          byteLength: oggBytes.count,
          durationMs: durationMs,
          sampleRate: CaptureConfig.canonicalSampleRate,
          channelCount: role.channelCount,
          waveformPeaks: downsampledPeaks
        )
      )
    }

    if sealedTracks.isEmpty {
      return .failure(.noRecoverableSegments(sessionDir))
    }

    let finalManifest = SessionManifest(
      version: 1,
      sessionId: sessionId,
      mode: mode,
      sampleRate: CaptureConfig.canonicalSampleRate,
      flushIntervalMs: flushIntervalMs,
      state: recovered ? "recovered" : "sealed",
      startedAtMs: existingManifest?.startedAtMs ?? nowMs,
      updatedAtMs: nowMs,
      flushedCounts: flushedCounts
    )
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys]
    if let encodedManifest = try? encoder.encode(finalManifest) {
      _ = AtomicFileIO.writeAtomically(encodedManifest, to: manifestURL)
    }

    return .success(
      SealedSessionResult(
        sessionId: sessionId,
        durationMs: maxDurationMs,
        tracks: sealedTracks,
        recovered: recovered,
        discardedTempFiles: discardedTempFiles,
        discardedCorruptSegments: discardedCorruptSegments
      )
    )
  }

  private static func readManifestIfValid(at url: URL) -> SessionManifest? {
    guard let data = try? Data(contentsOf: url) else {
      return nil
    }
    return try? JSONDecoder().decode(SessionManifest.self, from: data)
  }

  private static func downsamplePeaks(_ peaks: [Double], maxBuckets: Int) -> [Double] {
    if peaks.isEmpty {
      return [0.0]
    }
    if peaks.count <= maxBuckets {
      return peaks.map { value in
        value.isFinite ? min(1.0, max(0.0, value)) : 0.0
      }
    }
    var result: [Double] = []
    result.reserveCapacity(maxBuckets)
    for bucket in 0..<maxBuckets {
      let start = (bucket * peaks.count) / maxBuckets
      let rawEnd = ((bucket + 1) * peaks.count) / maxBuckets
      let end = max(start + 1, min(rawEnd, peaks.count))
      var maxVal = 0.0
      for idx in start..<end {
        let value = peaks[idx]
        if value.isFinite {
          let clamped = min(1.0, max(0.0, value))
          if clamped > maxVal { maxVal = clamped }
        }
      }
      result.append(maxVal)
    }
    return result
  }
}
