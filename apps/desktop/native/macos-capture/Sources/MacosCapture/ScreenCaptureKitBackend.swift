import CaptureCore
import Foundation

#if canImport(ScreenCaptureKit) && canImport(AVFoundation) && canImport(CoreGraphics)
import AVFoundation
import CoreGraphics
import CoreMedia
import ScreenCaptureKit

final class ScreenCaptureAudioDelegate: NSObject, SCStreamOutput, @unchecked Sendable {
  private let pipeline: AsyncCapturePipeline

  init(pipeline: AsyncCapturePipeline) {
    self.pipeline = pipeline
  }

  func stream(
    _ stream: SCStream,
    didOutputSampleBuffer sampleBuffer: CMSampleBuffer,
    of type: SCStreamOutputType
  ) {
    guard type == .audio, sampleBuffer.isValid else { return }
    guard let blockBuffer = CMSampleBufferGetDataBuffer(sampleBuffer) else { return }

    var sampleRate = CaptureConfig.canonicalSampleRate
    var channelCount: UInt8 = CaptureTrackRole.systemAudio.channelCount
    if
      let formatDesc = CMSampleBufferGetFormatDescription(sampleBuffer),
      let asbdPtr = CMAudioFormatDescriptionGetStreamBasicDescription(formatDesc)
    {
      let asbd = asbdPtr.pointee
      if asbd.mSampleRate > 0 {
        sampleRate = Int(asbd.mSampleRate.rounded())
      }
      if asbd.mChannelsPerFrame > 0 {
        channelCount = UInt8(min(2, Int(asbd.mChannelsPerFrame)))
      }
    }

    var lengthAtOffset = 0
    var totalLength = 0
    var dataPointer: UnsafeMutablePointer<Int8>?
    let status = CMBlockBufferGetDataPointer(
      blockBuffer,
      atOffset: 0,
      lengthAtOffsetOut: &lengthAtOffset,
      totalLengthOut: &totalLength,
      dataPointerOut: &dataPointer
    )
    guard status == kCMBlockBufferNoErr, let rawPtr = dataPointer, totalLength > 0 else {
      return
    }
    let floatCount = totalLength / MemoryLayout<Float>.size
    let samples = rawPtr.withMemoryRebound(to: Float.self, capacity: floatCount) { ptr in
      Array(UnsafeBufferPointer(start: ptr, count: floatCount))
    }
    if !samples.isEmpty {
      pipeline.enqueueFromAudioCallback(
        track: .systemAudio,
        interleavedSamples: samples,
        inputChannelCount: channelCount,
        inputSampleRate: sampleRate,
        timestampMs: currentTimestampMs()
      )
    }
  }
}

final class ScreenCaptureKitBackend: @unchecked Sendable {
  private let recorder: SessionRecorder
  private let writer: TelemetryWriter
  private let stopFlag: StopSignalFlag
  private let micEngine = AVAudioEngine()
  private var stream: SCStream?
  private var delegate: ScreenCaptureAudioDelegate?

  init(recorder: SessionRecorder, writer: TelemetryWriter, stopFlag: StopSignalFlag) {
    self.recorder = recorder
    self.writer = writer
    self.stopFlag = stopFlag
  }

  func run(recorderAlreadyStarted: Bool = false) -> Result<SealedSessionResult, CaptureError> {
    if !CGPreflightScreenCaptureAccess() {
      return .failure(
        .permissionDenied(
          "Screen Recording permission denied; grant Screen & System Audio Recording permission in System Settings"
        )
      )
    }

    let micStatus = AVCaptureDevice.authorizationStatus(for: .audio)
    if micStatus == .denied || micStatus == .restricted {
      return .failure(
        .permissionDenied("Microphone access denied; grant Microphone permission in System Settings")
      )
    }

    let stopRef = stopFlag
    let writerRef = writer
    let pipeline = AsyncCapturePipeline(
      recorder: recorder,
      onTelemetry: { message in
        writerRef.emit(message)
      },
      onTerminalError: { error in
        writerRef.emit(
          .error(
            code: error.code,
            message: error.description,
            recoverable: false,
            timestampMs: currentTimestampMs()
          )
        )
        stopRef.requestStop()
      }
    )

    if !recorderAlreadyStarted {
      switch recorder.start(timestampMs: currentTimestampMs()) {
      case .failure(let error):
        return .failure(error)
      case .success(let statusMessage):
        writer.emit(statusMessage)
      }
    }

    let startGroup = DispatchGroup()
    let errorBox = LockedCaptureError()
    startGroup.enter()
    Task {
      do {
        let content = try await SCShareableContent.excludingDesktopWindows(
          false,
          onScreenWindowsOnly: false
        )
        guard let display = content.displays.first else {
          errorBox.set(.ioError("No display available for ScreenCaptureKit audio capture"))
          startGroup.leave()
          return
        }
        let filter = SCContentFilter(display: display, excludingWindows: [])
        let streamConfig = SCStreamConfiguration()
        streamConfig.capturesAudio = true
        streamConfig.sampleRate = CaptureConfig.canonicalSampleRate
        streamConfig.channelCount = Int(CaptureTrackRole.systemAudio.channelCount)
        streamConfig.excludesCurrentProcessAudio = true

        let outputDelegate = ScreenCaptureAudioDelegate(pipeline: pipeline)
        let scStream = SCStream(filter: filter, configuration: streamConfig, delegate: nil)
        let queue = DispatchQueue(label: "org.comonadhq.cominutes.sck.audio")
        try scStream.addStreamOutput(outputDelegate, type: .audio, sampleHandlerQueue: queue)
        try await scStream.startCapture()
        self.delegate = outputDelegate
        self.stream = scStream
      } catch {
        errorBox.set(.permissionDenied("ScreenCaptureKit failed to start: \(error)"))
      }
      startGroup.leave()
    }
    startGroup.wait()

    if let startErr = errorBox.get() {
      teardown()
      return .failure(startErr)
    }

    let inputNode = micEngine.inputNode
    let format = inputNode.outputFormat(forBus: 0)
    if format.sampleRate > 0 && format.channelCount > 0 {
      let micSampleRate = Int(format.sampleRate.rounded())
      let micChannels = UInt8(max(1, min(2, Int(format.channelCount))))
      inputNode.installTap(onBus: 0, bufferSize: 1_920, format: format) { buffer, _ in
        guard let channelData = buffer.floatChannelData else { return }
        let frameLength = Int(buffer.frameLength)
        if frameLength <= 0 { return }
        let chCount = Int(micChannels)
        var interleaved: [Float] = []
        interleaved.reserveCapacity(frameLength * chCount)
        for frame in 0..<frameLength {
          for ch in 0..<chCount {
            interleaved.append(channelData[ch][frame])
          }
        }
        pipeline.enqueueFromAudioCallback(
          track: .localMic,
          interleavedSamples: interleaved,
          inputChannelCount: micChannels,
          inputSampleRate: micSampleRate,
          timestampMs: currentTimestampMs()
        )
      }
      do {
        try micEngine.start()
      } catch {
        teardown()
        return .failure(.ioError("Failed to start microphone capture: \(error)"))
      }
    }

    writer.emit(
      .ready(
        sessionId: recorder.config.sessionId,
        mode: .screenCaptureKit,
        flushIntervalMs: recorder.config.flushIntervalMs,
        timestampMs: currentTimestampMs()
      )
    )

    while !stopFlag.isStopRequested && pipeline.currentError == nil {
      Thread.sleep(forTimeInterval: 0.05)
    }

    teardown()
    return pipeline.drainAndSeal(timestampMs: currentTimestampMs())
  }

  private func teardown() {
    micEngine.inputNode.removeTap(onBus: 0)
    micEngine.stop()
    if let activeStream = stream {
      let stopGroup = DispatchGroup()
      stopGroup.enter()
      Task {
        try? await activeStream.stopCapture()
        stopGroup.leave()
      }
      stopGroup.wait()
      stream = nil
      delegate = nil
    }
  }
}

private final class LockedCaptureError: @unchecked Sendable {
  private let lock = NSLock()
  private var value: CaptureError?

  func set(_ error: CaptureError) {
    lock.lock()
    value = error
    lock.unlock()
  }

  func get() -> CaptureError? {
    lock.lock()
    defer { lock.unlock() }
    return value
  }
}
#endif
