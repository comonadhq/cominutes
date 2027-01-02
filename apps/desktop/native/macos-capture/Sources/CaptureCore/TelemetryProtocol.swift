import Foundation

public struct SealedTrackTelemetry: Codable, Equatable, Sendable {
  public let trackRole: CaptureTrackRole
  public let filePath: String
  public let byteLength: Int
  public let durationMs: Int
  public let sampleRate: Int
  public let channelCount: UInt8
  public let waveformPeaks: [Double]

  public init(
    trackRole: CaptureTrackRole,
    filePath: String,
    byteLength: Int,
    durationMs: Int,
    sampleRate: Int,
    channelCount: UInt8,
    waveformPeaks: [Double]
  ) {
    self.trackRole = trackRole
    self.filePath = filePath
    self.byteLength = byteLength
    self.durationMs = durationMs
    self.sampleRate = sampleRate
    self.channelCount = channelCount
    self.waveformPeaks = waveformPeaks
  }
}

public enum TelemetryMessage: Equatable, Sendable {
  case ready(
    sessionId: String,
    mode: CaptureBackendMode,
    flushIntervalMs: Int,
    timestampMs: Int64
  )
  case status(
    state: String,
    sessionId: String,
    mode: CaptureBackendMode,
    flushIntervalMs: Int,
    timestampMs: Int64
  )
  case vu(
    sessionId: String,
    localMic: TrackMeterSnapshot,
    systemAudio: TrackMeterSnapshot,
    timestampMs: Int64
  )
  case chunkFlushed(
    sessionId: String,
    track: CaptureTrackRole,
    sequence: UInt32,
    granulePosition: UInt64,
    durationMs: Int,
    byteLength: Int,
    timestampMs: Int64
  )
  case sealed(
    sessionId: String,
    durationMs: Int,
    tracks: [SealedTrackTelemetry],
    recovered: Bool,
    discardedTempFiles: Int,
    discardedCorruptSegments: Int,
    timestampMs: Int64
  )
  case error(
    code: String,
    message: String,
    recoverable: Bool,
    timestampMs: Int64
  )
}

private struct TelemetryEnvelope: Codable {
  let type: String
  let state: String?
  let sessionId: String?
  let mode: CaptureBackendMode?
  let flushIntervalMs: Int?
  let localMic: TrackMeterSnapshot?
  let systemAudio: TrackMeterSnapshot?
  let track: CaptureTrackRole?
  let sequence: UInt32?
  let granulePosition: UInt64?
  let durationMs: Int?
  let byteLength: Int?
  let tracks: [SealedTrackTelemetry]?
  let recovered: Bool?
  let discardedTempFiles: Int?
  let discardedCorruptSegments: Int?
  let code: String?
  let message: String?
  let recoverable: Bool?
  let timestampMs: Int64
}

public enum TelemetryProtocol {
  private static func makeEncoder() -> JSONEncoder {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
    return encoder
  }

  public static func encodeNDJSONLine(_ message: TelemetryMessage) -> Result<String, CaptureError> {
    let envelope: TelemetryEnvelope
    switch message {
    case .ready(let sessionId, let mode, let flushIntervalMs, let timestampMs):
      envelope = TelemetryEnvelope(
        type: "ready",
        state: nil,
        sessionId: sessionId,
        mode: mode,
        flushIntervalMs: flushIntervalMs,
        localMic: nil,
        systemAudio: nil,
        track: nil,
        sequence: nil,
        granulePosition: nil,
        durationMs: nil,
        byteLength: nil,
        tracks: nil,
        recovered: nil,
        discardedTempFiles: nil,
        discardedCorruptSegments: nil,
        code: nil,
        message: nil,
        recoverable: nil,
        timestampMs: timestampMs
      )
    case .status(let state, let sessionId, let mode, let flushIntervalMs, let timestampMs):
      envelope = TelemetryEnvelope(
        type: "status",
        state: state,
        sessionId: sessionId,
        mode: mode,
        flushIntervalMs: flushIntervalMs,
        localMic: nil,
        systemAudio: nil,
        track: nil,
        sequence: nil,
        granulePosition: nil,
        durationMs: nil,
        byteLength: nil,
        tracks: nil,
        recovered: nil,
        discardedTempFiles: nil,
        discardedCorruptSegments: nil,
        code: nil,
        message: nil,
        recoverable: nil,
        timestampMs: timestampMs
      )
    case .vu(let sessionId, let localMic, let systemAudio, let timestampMs):
      envelope = TelemetryEnvelope(
        type: "vu",
        state: nil,
        sessionId: sessionId,
        mode: nil,
        flushIntervalMs: nil,
        localMic: localMic,
        systemAudio: systemAudio,
        track: nil,
        sequence: nil,
        granulePosition: nil,
        durationMs: nil,
        byteLength: nil,
        tracks: nil,
        recovered: nil,
        discardedTempFiles: nil,
        discardedCorruptSegments: nil,
        code: nil,
        message: nil,
        recoverable: nil,
        timestampMs: timestampMs
      )
    case .chunkFlushed(
      let sessionId,
      let track,
      let sequence,
      let granulePosition,
      let durationMs,
      let byteLength,
      let timestampMs
    ):
      envelope = TelemetryEnvelope(
        type: "chunk_flushed",
        state: nil,
        sessionId: sessionId,
        mode: nil,
        flushIntervalMs: nil,
        localMic: nil,
        systemAudio: nil,
        track: track,
        sequence: sequence,
        granulePosition: granulePosition,
        durationMs: durationMs,
        byteLength: byteLength,
        tracks: nil,
        recovered: nil,
        discardedTempFiles: nil,
        discardedCorruptSegments: nil,
        code: nil,
        message: nil,
        recoverable: nil,
        timestampMs: timestampMs
      )
    case .sealed(
      let sessionId,
      let durationMs,
      let tracks,
      let recovered,
      let discardedTempFiles,
      let discardedCorruptSegments,
      let timestampMs
    ):
      envelope = TelemetryEnvelope(
        type: "sealed",
        state: nil,
        sessionId: sessionId,
        mode: nil,
        flushIntervalMs: nil,
        localMic: nil,
        systemAudio: nil,
        track: nil,
        sequence: nil,
        granulePosition: nil,
        durationMs: durationMs,
        byteLength: nil,
        tracks: tracks,
        recovered: recovered,
        discardedTempFiles: discardedTempFiles,
        discardedCorruptSegments: discardedCorruptSegments,
        code: nil,
        message: nil,
        recoverable: nil,
        timestampMs: timestampMs
      )
    case .error(let code, let text, let recoverable, let timestampMs):
      envelope = TelemetryEnvelope(
        type: "error",
        state: nil,
        sessionId: nil,
        mode: nil,
        flushIntervalMs: nil,
        localMic: nil,
        systemAudio: nil,
        track: nil,
        sequence: nil,
        granulePosition: nil,
        durationMs: nil,
        byteLength: nil,
        tracks: nil,
        recovered: nil,
        discardedTempFiles: nil,
        discardedCorruptSegments: nil,
        code: code,
        message: text,
        recoverable: recoverable,
        timestampMs: timestampMs
      )
    }

    do {
      let encoded = try makeEncoder().encode(envelope)
      return .success(String(decoding: encoded, as: UTF8.self))
    } catch {
      return .failure(.ioError("Failed to encode telemetry message: \(error)"))
    }
  }

  public static func decodeNDJSONLine(_ line: String) -> Result<TelemetryMessage, CaptureError> {
    let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else {
      return .failure(.invalidArguments("Telemetry line is empty"))
    }
    let envelope: TelemetryEnvelope
    do {
      envelope = try JSONDecoder().decode(TelemetryEnvelope.self, from: Data(trimmed.utf8))
    } catch {
      return .failure(.invalidArguments("Invalid telemetry JSON: \(error)"))
    }

    switch envelope.type {
    case "ready":
      guard
        let sessionId = envelope.sessionId,
        let mode = envelope.mode,
        let flushIntervalMs = envelope.flushIntervalMs
      else {
        return .failure(.invalidArguments("Incomplete ready telemetry payload"))
      }
      return .success(
        .ready(
          sessionId: sessionId,
          mode: mode,
          flushIntervalMs: flushIntervalMs,
          timestampMs: envelope.timestampMs
        )
      )
    case "status":
      guard
        let state = envelope.state,
        let sessionId = envelope.sessionId,
        let mode = envelope.mode,
        let flushIntervalMs = envelope.flushIntervalMs
      else {
        return .failure(.invalidArguments("Incomplete status telemetry payload"))
      }
      return .success(
        .status(
          state: state,
          sessionId: sessionId,
          mode: mode,
          flushIntervalMs: flushIntervalMs,
          timestampMs: envelope.timestampMs
        )
      )
    case "vu":
      guard
        let sessionId = envelope.sessionId,
        let localMic = envelope.localMic,
        let systemAudio = envelope.systemAudio
      else {
        return .failure(.invalidArguments("Incomplete vu telemetry payload"))
      }
      return .success(
        .vu(
          sessionId: sessionId,
          localMic: localMic,
          systemAudio: systemAudio,
          timestampMs: envelope.timestampMs
        )
      )
    case "chunk_flushed":
      guard
        let sessionId = envelope.sessionId,
        let track = envelope.track,
        let sequence = envelope.sequence,
        let granulePosition = envelope.granulePosition,
        let durationMs = envelope.durationMs,
        let byteLength = envelope.byteLength
      else {
        return .failure(.invalidArguments("Incomplete chunk_flushed telemetry payload"))
      }
      return .success(
        .chunkFlushed(
          sessionId: sessionId,
          track: track,
          sequence: sequence,
          granulePosition: granulePosition,
          durationMs: durationMs,
          byteLength: byteLength,
          timestampMs: envelope.timestampMs
        )
      )
    case "sealed":
      guard
        let sessionId = envelope.sessionId,
        let durationMs = envelope.durationMs,
        let tracks = envelope.tracks,
        let recovered = envelope.recovered
      else {
        return .failure(.invalidArguments("Incomplete sealed telemetry payload"))
      }
      return .success(
        .sealed(
          sessionId: sessionId,
          durationMs: durationMs,
          tracks: tracks,
          recovered: recovered,
          discardedTempFiles: envelope.discardedTempFiles ?? 0,
          discardedCorruptSegments: envelope.discardedCorruptSegments ?? 0,
          timestampMs: envelope.timestampMs
        )
      )
    case "error":
      guard
        let code = envelope.code,
        let message = envelope.message,
        let recoverable = envelope.recoverable
      else {
        return .failure(.invalidArguments("Incomplete error telemetry payload"))
      }
      return .success(
        .error(
          code: code,
          message: message,
          recoverable: recoverable,
          timestampMs: envelope.timestampMs
        )
      )
    default:
      return .failure(.invalidArguments("Unknown telemetry type \(envelope.type)"))
    }
  }
}
