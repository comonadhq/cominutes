import CaptureCore
import Foundation

#if canImport(AVFoundation) && canImport(CoreAudio)
import AVFoundation
import CoreAudio

@available(macOS 14.2, *)
final class CoreAudioProcessTapBackend: @unchecked Sendable {
  private let recorder: SessionRecorder
  private let writer: TelemetryWriter
  private let stopFlag: StopSignalFlag
  private var tapId: AudioObjectID = kAudioObjectUnknown
  private var aggregateDeviceId: AudioObjectID = kAudioObjectUnknown
  private var ioProcId: AudioDeviceIOProcID?
  private let micEngine = AVAudioEngine()

  init(recorder: SessionRecorder, writer: TelemetryWriter, stopFlag: StopSignalFlag) {
    self.recorder = recorder
    self.writer = writer
    self.stopFlag = stopFlag
  }

  func run(recorderAlreadyStarted: Bool = false) -> Result<SealedSessionResult, CaptureError> {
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

    if case .failure(let tapErr) = startProcessTap(pipeline: pipeline) {
      teardown()
      return .failure(tapErr)
    }

    if case .failure(let micErr) = startMicrophoneTap(pipeline: pipeline) {
      teardown()
      return .failure(micErr)
    }

    writer.emit(
      .ready(
        sessionId: recorder.config.sessionId,
        mode: .processTap,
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

  private func queryDeviceSampleRate(_ deviceId: AudioObjectID) -> Int {
    var rate: Float64 = Double(CaptureConfig.canonicalSampleRate)
    var size = UInt32(MemoryLayout<Float64>.size)
    var address = AudioObjectPropertyAddress(
      mSelector: kAudioDevicePropertyNominalSampleRate,
      mScope: kAudioObjectPropertyScopeGlobal,
      mElement: kAudioObjectPropertyElementMain
    )
    let status = AudioObjectGetPropertyData(deviceId, &address, 0, nil, &size, &rate)
    if status == noErr && rate > 0 {
      return Int(rate.rounded())
    }
    return CaptureConfig.canonicalSampleRate
  }

  private func startProcessTap(pipeline: AsyncCapturePipeline) -> Result<Void, CaptureError> {
    let tapDescription = CATapDescription(stereoGlobalTapButExcludeProcesses: [])
    tapDescription.uuid = UUID()
    tapDescription.isPrivate = true
    tapDescription.muteBehavior = .unmuted

    var createdTapId: AudioObjectID = kAudioObjectUnknown
    let tapStatus = AudioHardwareCreateProcessTap(tapDescription, &createdTapId)
    if tapStatus != noErr {
      return .failure(
        .permissionDenied(
          "Core Audio Process Tap failed (OSStatus \(tapStatus)); grant System Audio Recording permission or use --mode screen-capture-kit"
        )
      )
    }
    tapId = createdTapId

    let aggregateUID = "org.comonadhq.cominutes.tap.\(UUID().uuidString)"
    let tapEntry: [String: Any] = [
      kAudioSubTapUIDKey as String: tapDescription.uuid.uuidString,
      kAudioSubTapDriftCompensationKey as String: true,
    ]
    let aggregateDesc: [String: Any] = [
      kAudioAggregateDeviceNameKey as String: "CoMinutes System Audio Tap",
      kAudioAggregateDeviceUIDKey as String: aggregateUID,
      kAudioAggregateDeviceIsPrivateKey as String: true,
      kAudioAggregateDeviceTapAutoStartKey as String: true,
      kAudioAggregateDeviceTapListKey as String: [tapEntry],
    ]

    var createdDeviceId: AudioObjectID = kAudioObjectUnknown
    let aggStatus = AudioHardwareCreateAggregateDevice(
      aggregateDesc as CFDictionary,
      &createdDeviceId
    )
    if aggStatus != noErr {
      return .failure(.ioError("Failed to create Core Audio aggregate tap device (OSStatus \(aggStatus))"))
    }
    aggregateDeviceId = createdDeviceId
    let sampleRate = queryDeviceSampleRate(aggregateDeviceId)

    var createdProcId: AudioDeviceIOProcID?
    let procStatus = AudioDeviceCreateIOProcIDWithBlock(
      &createdProcId,
      aggregateDeviceId,
      nil
    ) { _, inInputData, _, _, _ in
      let bufferList = UnsafeMutableAudioBufferListPointer(
        UnsafeMutablePointer(mutating: inInputData)
      )
      guard let firstBuffer = bufferList.first, let firstData = firstBuffer.mData else {
        return
      }
      let floatSize = MemoryLayout<Float>.size
      let interleavedSamples: [Float]
      let channelCount: UInt8

      if bufferList.count == 1 {
        let count = Int(firstBuffer.mDataByteSize) / floatSize
        guard count > 0 else { return }
        let ptr = firstData.assumingMemoryBound(to: Float.self)
        interleavedSamples = Array(UnsafeBufferPointer(start: ptr, count: count))
        channelCount = UInt8(max(1, min(2, Int(firstBuffer.mNumberChannels))))
      } else {
        let chCount = min(2, bufferList.count)
        let frameCount = Int(firstBuffer.mDataByteSize) / floatSize
        guard frameCount > 0 else { return }
        var interleaved = [Float](repeating: 0, count: frameCount * chCount)
        for ch in 0..<chCount {
          guard let chData = bufferList[ch].mData else { continue }
          let ptr = chData.assumingMemoryBound(to: Float.self)
          let available = min(frameCount, Int(bufferList[ch].mDataByteSize) / floatSize)
          for frame in 0..<available {
            interleaved[frame * chCount + ch] = ptr[frame]
          }
        }
        interleavedSamples = interleaved
        channelCount = UInt8(chCount)
      }

      if !interleavedSamples.isEmpty {
        pipeline.enqueueFromAudioCallback(
          track: .systemAudio,
          interleavedSamples: interleavedSamples,
          inputChannelCount: channelCount,
          inputSampleRate: sampleRate,
          timestampMs: currentTimestampMs()
        )
      }
    }
    if procStatus != noErr {
      return .failure(.ioError("Failed to attach Core Audio IOProc (OSStatus \(procStatus))"))
    }
    ioProcId = createdProcId

    let startStatus = AudioDeviceStart(aggregateDeviceId, ioProcId)
    if startStatus != noErr {
      return .failure(.ioError("Failed to start Core Audio tap device (OSStatus \(startStatus))"))
    }
    return .success(())
  }

  private func startMicrophoneTap(pipeline: AsyncCapturePipeline) -> Result<Void, CaptureError> {
    let inputNode = micEngine.inputNode
    let format = inputNode.outputFormat(forBus: 0)
    guard format.sampleRate > 0 && format.channelCount > 0 else {
      return .failure(.ioError("No active microphone input format available"))
    }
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
      return .success(())
    } catch {
      return .failure(.ioError("Failed to start AVAudioEngine microphone capture: \(error)"))
    }
  }

  private func teardown() {
    micEngine.inputNode.removeTap(onBus: 0)
    micEngine.stop()
    if aggregateDeviceId != kAudioObjectUnknown {
      if let proc = ioProcId {
        _ = AudioDeviceStop(aggregateDeviceId, proc)
        _ = AudioDeviceDestroyIOProcID(aggregateDeviceId, proc)
        ioProcId = nil
      }
      _ = AudioHardwareDestroyAggregateDevice(aggregateDeviceId)
      aggregateDeviceId = kAudioObjectUnknown
    }
    if tapId != kAudioObjectUnknown {
      _ = AudioHardwareDestroyProcessTap(tapId)
      tapId = kAudioObjectUnknown
    }
  }
}
#endif
