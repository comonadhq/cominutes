import Foundation

public enum CaptureTrackRole: String, Codable, Sendable, CaseIterable, Hashable {
  case localMic = "local_mic"
  case systemAudio = "system_audio"

  public var channelCount: UInt8 {
    switch self {
    case .localMic:
      return 1
    case .systemAudio:
      return 2
    }
  }

  public var bitstreamSerial: UInt32 {
    switch self {
    case .localMic:
      return 0x434D_0001
    case .systemAudio:
      return 0x434D_0002
    }
  }

  public var oggFileName: String {
    "\(rawValue).ogg"
  }
}

public enum CaptureBackendMode: String, Codable, Sendable, CaseIterable {
  case auto = "auto"
  case processTap = "process-tap"
  case screenCaptureKit = "screen-capture-kit"
  case synthetic = "synthetic"
}

public enum CaptureState: Equatable, Sendable {
  case idle
  case recording(sessionId: String, startedAtMs: Int64)
  case sealed(sessionId: String, sealedAtMs: Int64, trackFiles: [CaptureTrackRole: String])

  public var label: String {
    switch self {
    case .idle:
      return "idle"
    case .recording:
      return "recording"
    case .sealed:
      return "sealed"
    }
  }
}

public enum CaptureEvent: Sendable {
  case start(sessionId: String, timestampMs: Int64)
  case flushChunk(track: CaptureTrackRole, sequence: UInt32, frameCount: Int, timestampMs: Int64)
  case seal(timestampMs: Int64, trackFiles: [CaptureTrackRole: String])
  case reset
}

public enum CaptureError: Error, Equatable, Sendable, CustomStringConvertible {
  case invalidStateTransition(from: String, event: String)
  case invalidFlushInterval(Int)
  case invalidSampleRate(Int)
  case invalidChannelCount(UInt8)
  case invalidBucketCount(Int)
  case emptySamples
  case invalidSessionId
  case invalidArguments(String)
  case codecError(String)
  case ioError(String)
  case writerOverrun(String)
  case corruptOggStream(String)
  case permissionDenied(String)
  case unsupportedPlatform(String)
  case noRecoverableSegments(String)

  public var code: String {
    switch self {
    case .invalidStateTransition:
      return "invalid_state_transition"
    case .invalidFlushInterval:
      return "invalid_flush_interval"
    case .invalidSampleRate:
      return "invalid_sample_rate"
    case .invalidChannelCount:
      return "invalid_channel_count"
    case .invalidBucketCount:
      return "invalid_bucket_count"
    case .emptySamples:
      return "empty_samples"
    case .invalidSessionId:
      return "invalid_session_id"
    case .invalidArguments:
      return "invalid_arguments"
    case .codecError:
      return "codec_error"
    case .ioError:
      return "io_error"
    case .writerOverrun:
      return "writer_overrun"
    case .corruptOggStream:
      return "corrupt_ogg_stream"
    case .permissionDenied:
      return "permission_denied"
    case .unsupportedPlatform:
      return "unsupported_platform"
    case .noRecoverableSegments:
      return "no_recoverable_segments"
    }
  }

  public var description: String {
    switch self {
    case .invalidStateTransition(let from, let event):
      return "Invalid capture transition from \(from) on \(event)"
    case .invalidFlushInterval(let ms):
      return "Flush interval \(ms) ms must be between 1 and \(CaptureConfig.maxFlushIntervalMs) ms"
    case .invalidSampleRate(let hz):
      return "Sample rate \(hz) Hz must equal \(CaptureConfig.canonicalSampleRate) Hz"
    case .invalidChannelCount(let count):
      return "Channel count \(count) must be 1 or 2"
    case .invalidBucketCount(let count):
      return "Waveform bucket count \(count) must be between 1 and 4096"
    case .emptySamples:
      return "Audio sample buffer must not be empty"
    case .invalidSessionId:
      return "Session ID must be non-empty"
    case .invalidArguments(let detail):
      return "Invalid arguments: \(detail)"
    case .codecError(let detail):
      return "Opus codec error: \(detail)"
    case .ioError(let detail):
      return "I/O error: \(detail)"
    case .writerOverrun(let detail):
      return "Capture writer queue overrun: \(detail)"
    case .corruptOggStream(let detail):
      return "Corrupt Ogg Opus stream: \(detail)"
    case .permissionDenied(let detail):
      return "Permission denied: \(detail)"
    case .unsupportedPlatform(let detail):
      return "Unsupported platform: \(detail)"
    case .noRecoverableSegments(let dir):
      return "No valid flushed segments found in \(dir)"
    }
  }
}

public struct CaptureConfig: Codable, Equatable, Sendable {
  public static let maxFlushIntervalMs: Int = 2_000
  public static let canonicalSampleRate: Int = 48_000
  public static let frameDurationMs: Int = 20
  public static let framesPerOpusPacket: Int = 960
  public static let defaultOpusBitRate: Int = 64_000

  public let sessionId: String
  public let sessionDir: String
  public let mode: CaptureBackendMode
  public let flushIntervalMs: Int
  public let sampleRate: Int

  private init(
    sessionId: String,
    sessionDir: String,
    mode: CaptureBackendMode,
    flushIntervalMs: Int,
    sampleRate: Int
  ) {
    self.sessionId = sessionId
    self.sessionDir = sessionDir
    self.mode = mode
    self.flushIntervalMs = flushIntervalMs
    self.sampleRate = sampleRate
  }

  public static func validated(
    sessionId: String,
    sessionDir: String,
    mode: CaptureBackendMode = .auto,
    flushIntervalMs: Int = maxFlushIntervalMs,
    sampleRate: Int = canonicalSampleRate
  ) -> Result<CaptureConfig, CaptureError> {
    let trimmedId = sessionId.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmedId.isEmpty {
      return .failure(.invalidSessionId)
    }
    let trimmedDir = sessionDir.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmedDir.isEmpty {
      return .failure(.invalidArguments("sessionDir must not be empty"))
    }
    if flushIntervalMs < 1 || flushIntervalMs > maxFlushIntervalMs {
      return .failure(.invalidFlushInterval(flushIntervalMs))
    }
    if sampleRate != canonicalSampleRate {
      return .failure(.invalidSampleRate(sampleRate))
    }
    return .success(
      CaptureConfig(
        sessionId: trimmedId,
        sessionDir: trimmedDir,
        mode: mode,
        flushIntervalMs: flushIntervalMs,
        sampleRate: sampleRate
      )
    )
  }

  public var flushFrameThreshold: Int {
    max(Self.framesPerOpusPacket, (sampleRate * flushIntervalMs) / 1_000)
  }
}

public enum CaptureStateMachine {
  public static func step(
    _ state: CaptureState,
    event: CaptureEvent
  ) -> Result<CaptureState, CaptureError> {
    switch (state, event) {
    case (.idle, .start(let sessionId, let timestampMs)):
      if sessionId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        return .failure(.invalidSessionId)
      }
      return .success(.recording(sessionId: sessionId, startedAtMs: timestampMs))

    case (.recording(let sessionId, let startedAtMs), .flushChunk):
      return .success(.recording(sessionId: sessionId, startedAtMs: startedAtMs))

    case (.recording(let sessionId, _), .seal(let timestampMs, let trackFiles)):
      return .success(
        .sealed(sessionId: sessionId, sealedAtMs: timestampMs, trackFiles: trackFiles)
      )

    case (.sealed, .reset):
      return .success(.idle)

    case (.idle, .flushChunk):
      return .failure(.invalidStateTransition(from: state.label, event: "flush_chunk"))
    case (.idle, .seal):
      return .failure(.invalidStateTransition(from: state.label, event: "seal"))
    case (.idle, .reset):
      return .success(.idle)

    case (.recording, .start):
      return .failure(.invalidStateTransition(from: state.label, event: "start"))
    case (.recording, .reset):
      return .failure(.invalidStateTransition(from: state.label, event: "reset"))

    case (.sealed, .start):
      return .failure(.invalidStateTransition(from: state.label, event: "start"))
    case (.sealed, .flushChunk):
      return .failure(.invalidStateTransition(from: state.label, event: "flush_chunk"))
    case (.sealed, .seal):
      return .failure(.invalidStateTransition(from: state.label, event: "seal"))
    }
  }
}
