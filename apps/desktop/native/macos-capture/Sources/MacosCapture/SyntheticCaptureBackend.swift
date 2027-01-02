import CaptureCore
import Foundation

final class SyntheticCaptureBackend: @unchecked Sendable {
  private let recorder: SessionRecorder
  private let writer: TelemetryWriter
  private let stopFlag: StopSignalFlag
  private let durationMs: Int?

  init(
    recorder: SessionRecorder,
    writer: TelemetryWriter,
    stopFlag: StopSignalFlag,
    durationMs: Int?
  ) {
    self.recorder = recorder
    self.writer = writer
    self.stopFlag = stopFlag
    self.durationMs = durationMs
  }

  func run() -> Result<SealedSessionResult, CaptureError> {
    let startTs = currentTimestampMs()
    switch recorder.start(timestampMs: startTs) {
    case .failure(let error):
      return .failure(error)
    case .success(let statusMessage):
      writer.emit(statusMessage)
    }

    writer.emit(
      .ready(
        sessionId: recorder.config.sessionId,
        mode: .synthetic,
        flushIntervalMs: recorder.config.flushIntervalMs,
        timestampMs: currentTimestampMs()
      )
    )

    let stepMs = 100
    let framesPerStep = (CaptureConfig.canonicalSampleRate * stepMs) / 1_000
    var elapsedMs = 0
    var frameOffset = 0

    while !stopFlag.isStopRequested {
      if let targetMs = durationMs, elapsedMs >= targetMs {
        break
      }

      let micSamples = generateSyntheticWave(
        frameCount: framesPerStep,
        channelCount: 1,
        offset: frameOffset,
        frequencyHz: 440.0,
        amplitude: 0.45
      )
      let sysSamples = generateSyntheticWave(
        frameCount: framesPerStep,
        channelCount: 2,
        offset: frameOffset,
        frequencyHz: 330.0,
        amplitude: 0.30
      )
      let now = currentTimestampMs()

      switch recorder.appendFrames(
        track: .localMic,
        interleavedSamples: micSamples,
        inputChannelCount: 1,
        inputSampleRate: CaptureConfig.canonicalSampleRate,
        timestampMs: now
      ) {
      case .failure(let error):
        return .failure(error)
      case .success(let messages):
        for msg in messages {
          writer.emit(msg)
        }
      }

      switch recorder.appendFrames(
        track: .systemAudio,
        interleavedSamples: sysSamples,
        inputChannelCount: 2,
        inputSampleRate: CaptureConfig.canonicalSampleRate,
        timestampMs: now
      ) {
      case .failure(let error):
        return .failure(error)
      case .success(let messages):
        for msg in messages {
          writer.emit(msg)
        }
      }

      frameOffset += framesPerStep
      elapsedMs += stepMs

      if durationMs == nil {
        Thread.sleep(forTimeInterval: 0.02)
      }
    }

    return recorder.seal(timestampMs: currentTimestampMs())
  }

  private func generateSyntheticWave(
    frameCount: Int,
    channelCount: Int,
    offset: Int,
    frequencyHz: Double,
    amplitude: Double
  ) -> [Float] {
    let sampleRate = Double(CaptureConfig.canonicalSampleRate)
    var samples: [Float] = []
    samples.reserveCapacity(frameCount * channelCount)
    for idx in 0..<frameCount {
      let time = Double(offset + idx) / sampleRate
      let value = Float(sin(2.0 * Double.pi * frequencyHz * time) * amplitude)
      for _ in 0..<channelCount {
        samples.append(value)
      }
    }
    return samples
  }
}
