import Foundation

#if canImport(AVFoundation) && canImport(AudioToolbox)
import AudioToolbox
@preconcurrency import AVFoundation

private final class SingleBufferFeed<Buffer: AVAudioBuffer>: @unchecked Sendable {
  private var supplied = false
  private let buffer: Buffer

  init(_ buffer: Buffer) {
    self.buffer = buffer
  }

  func next(
    endStatus: AVAudioConverterInputStatus,
    outStatus: UnsafeMutablePointer<AVAudioConverterInputStatus>
  ) -> AVAudioBuffer? {
    if supplied {
      outStatus.pointee = endStatus
      return nil
    }
    supplied = true
    outStatus.pointee = .haveData
    return buffer
  }
}

public final class OpusStreamEncoder: @unchecked Sendable {
  public let channelCount: UInt8
  public let preSkip: UInt16
  private let pcmFormat: AVAudioFormat
  private let opusFormat: AVAudioFormat
  private let converter: AVAudioConverter
  private let maxPacketSize: Int

  public init(
    channelCount: UInt8,
    bitRate: Int = CaptureConfig.defaultOpusBitRate
  ) throws {
    guard channelCount == 1 || channelCount == 2 else {
      throw CaptureError.invalidChannelCount(channelCount)
    }
    guard
      let pcmFmt = AVAudioFormat(
        commonFormat: .pcmFormatFloat32,
        sampleRate: Double(CaptureConfig.canonicalSampleRate),
        channels: AVAudioChannelCount(channelCount),
        interleaved: false
      )
    else {
      throw CaptureError.codecError("Unable to create 48 kHz PCM AVAudioFormat")
    }

    var opusAsbd = AudioStreamBasicDescription(
      mSampleRate: Double(CaptureConfig.canonicalSampleRate),
      mFormatID: kAudioFormatOpus,
      mFormatFlags: 0,
      mBytesPerPacket: 0,
      mFramesPerPacket: UInt32(CaptureConfig.framesPerOpusPacket),
      mBytesPerFrame: 0,
      mChannelsPerFrame: UInt32(channelCount),
      mBitsPerChannel: 0,
      mReserved: 0
    )
    guard let opusFmt = AVAudioFormat(streamDescription: &opusAsbd) else {
      throw CaptureError.codecError("Unable to create kAudioFormatOpus AVAudioFormat")
    }

    guard let conv = AVAudioConverter(from: pcmFmt, to: opusFmt) else {
      throw CaptureError.codecError("Unable to create AVAudioConverter for Opus encoding")
    }
    conv.bitRate = bitRate

    self.channelCount = channelCount
    self.pcmFormat = pcmFmt
    self.opusFormat = opusFmt
    self.converter = conv
    self.maxPacketSize = max(conv.maximumOutputPacketSize, 1_275)
    let leading = Int(conv.primeInfo.leadingFrames)
    self.preSkip = leading > 0 ? UInt16(min(leading, Int(UInt16.max))) : OggOpusFraming.defaultPreSkip
  }

  public func encodeWholePackets(
    _ interleavedSamples: [Float]
  ) -> Result<(packets: [Data], consumedFrames: Int), CaptureError> {
    let chCount = Int(channelCount)
    let totalFrames = interleavedSamples.count / chCount
    let packetFrames = CaptureConfig.framesPerOpusPacket
    let fullPackets = totalFrames / packetFrames
    if fullPackets <= 0 {
      return .success((packets: [], consumedFrames: 0))
    }
    let consumedFrames = fullPackets * packetFrames
    let exactSlice = Array(interleavedSamples.prefix(consumedFrames * chCount))
    switch encodePacketLoop(exactSlice, totalFrames: consumedFrames) {
    case .success(let packets):
      return .success((packets: packets, consumedFrames: consumedFrames))
    case .failure(let error):
      return .failure(error)
    }
  }

  public func encodeFinalWithPadding(
    _ interleavedSamples: [Float],
    trailingZeroFrames: Int = 0
  ) -> Result<[Data], CaptureError> {
    let chCount = Int(channelCount)
    let inputFrames = interleavedSamples.count / chCount
    let extraZeros = max(0, trailingZeroFrames)
    let totalFrames = inputFrames + extraZeros
    if totalFrames <= 0 {
      return .failure(.emptySamples)
    }
    var padded = Array(interleavedSamples.prefix(inputFrames * chCount))
    if extraZeros > 0 {
      padded.append(contentsOf: repeatElement(Float(0), count: extraZeros * chCount))
    }
    return encodePacketLoop(padded, totalFrames: totalFrames)
  }

  public func encodeInterleavedFrames(
    _ interleavedSamples: [Float]
  ) -> Result<[Data], CaptureError> {
    encodeFinalWithPadding(interleavedSamples, trailingZeroFrames: 0)
  }

  private func encodePacketLoop(
    _ interleavedSamples: [Float],
    totalFrames: Int
  ) -> Result<[Data], CaptureError> {
    let chCount = Int(channelCount)
    if totalFrames <= 0 {
      return .failure(.emptySamples)
    }

    let packetFrames = CaptureConfig.framesPerOpusPacket
    var packets: [Data] = []
    var frameOffset = 0

    while frameOffset < totalFrames {
      let chunkFrames = min(packetFrames, totalFrames - frameOffset)
      guard
        let pcmBuffer = AVAudioPCMBuffer(
          pcmFormat: pcmFormat,
          frameCapacity: AVAudioFrameCount(packetFrames)
        ),
        let channelData = pcmBuffer.floatChannelData
      else {
        return .failure(.codecError("Failed to allocate PCM buffer for Opus encoding"))
      }
      pcmBuffer.frameLength = AVAudioFrameCount(packetFrames)

      for ch in 0..<chCount {
        let dest = channelData[ch]
        for frame in 0..<chunkFrames {
          let raw = interleavedSamples[(frameOffset + frame) * chCount + ch]
          dest[frame] = raw.isFinite ? max(-1.0, min(1.0, raw)) : 0.0
        }
        if chunkFrames < packetFrames {
          for frame in chunkFrames..<packetFrames {
            dest[frame] = 0.0
          }
        }
      }

      let compressed = AVAudioCompressedBuffer(
        format: opusFormat,
        packetCapacity: 1,
        maximumPacketSize: maxPacketSize
      )

      let feed = SingleBufferFeed(pcmBuffer)
      var convError: NSError?
      let status = converter.convert(to: compressed, error: &convError) { _, outStatus in
        feed.next(endStatus: .noDataNow, outStatus: outStatus)
      }

      if let error = convError {
        return .failure(.codecError("AVAudioConverter Opus encode failed: \(error.localizedDescription)"))
      }
      if status == .error {
        return .failure(.codecError("AVAudioConverter returned error status"))
      }
      if compressed.packetCount > 0 && compressed.byteLength > 0 {
        let packet = Data(bytes: compressed.data, count: Int(compressed.byteLength))
        packets.append(packet)
      }

      frameOffset += chunkFrames
    }

    if packets.isEmpty {
      return .failure(.codecError("Opus encoder emitted zero packets"))
    }
    return .success(packets)
  }
}

public enum OpusCodec {
  public static func encodeInterleavedFrames(
    _ interleavedSamples: [Float],
    channelCount: UInt8,
    bitRate: Int = CaptureConfig.defaultOpusBitRate
  ) -> Result<[Data], CaptureError> {
    do {
      let encoder = try OpusStreamEncoder(channelCount: channelCount, bitRate: bitRate)
      return encoder.encodeInterleavedFrames(interleavedSamples)
    } catch let err as CaptureError {
      return .failure(err)
    } catch {
      return .failure(.codecError(error.localizedDescription))
    }
  }

  public static func decodePacketsToInterleavedPCM(
    _ packets: [Data],
    channelCount: UInt8
  ) -> Result<[Float], CaptureError> {
    guard channelCount == 1 || channelCount == 2 else {
      return .failure(.invalidChannelCount(channelCount))
    }
    if packets.isEmpty {
      return .failure(.emptySamples)
    }

    var opusAsbd = AudioStreamBasicDescription(
      mSampleRate: Double(CaptureConfig.canonicalSampleRate),
      mFormatID: kAudioFormatOpus,
      mFormatFlags: 0,
      mBytesPerPacket: 0,
      mFramesPerPacket: UInt32(CaptureConfig.framesPerOpusPacket),
      mBytesPerFrame: 0,
      mChannelsPerFrame: UInt32(channelCount),
      mBitsPerChannel: 0,
      mReserved: 0
    )
    guard
      let opusFormat = AVAudioFormat(streamDescription: &opusAsbd),
      let pcmFormat = AVAudioFormat(
        commonFormat: .pcmFormatFloat32,
        sampleRate: Double(CaptureConfig.canonicalSampleRate),
        channels: AVAudioChannelCount(channelCount),
        interleaved: false
      ),
      let converter = AVAudioConverter(from: opusFormat, to: pcmFormat)
    else {
      return .failure(.codecError("Unable to create AVAudioConverter for Opus decoding"))
    }

    let chCount = Int(channelCount)
    var decoded: [Float] = []
    decoded.reserveCapacity(packets.count * CaptureConfig.framesPerOpusPacket * chCount)

    for packet in packets {
      let compressed = AVAudioCompressedBuffer(
        format: opusFormat,
        packetCapacity: 1,
        maximumPacketSize: max(packet.count, 1_275)
      )
      packet.withUnsafeBytes { raw in
        if let base = raw.baseAddress {
          memcpy(compressed.data, base, packet.count)
        }
      }
      compressed.byteLength = UInt32(packet.count)
      compressed.packetCount = 1
      if let descs = compressed.packetDescriptions {
        descs[0] = AudioStreamPacketDescription(
          mStartOffset: 0,
          mVariableFramesInPacket: 0,
          mDataByteSize: UInt32(packet.count)
        )
      }

      guard
        let pcmOut = AVAudioPCMBuffer(
          pcmFormat: pcmFormat,
          frameCapacity: AVAudioFrameCount(CaptureConfig.framesPerOpusPacket)
        )
      else {
        return .failure(.codecError("Unable to allocate PCM decode buffer"))
      }

      let feed = SingleBufferFeed(compressed)
      var convError: NSError?
      let status = converter.convert(to: pcmOut, error: &convError) { _, outStatus in
        feed.next(endStatus: .noDataNow, outStatus: outStatus)
      }

      if let error = convError {
        return .failure(.codecError("AVAudioConverter Opus decode failed: \(error.localizedDescription)"))
      }
      if status == .error {
        return .failure(.codecError("AVAudioConverter decode returned error status"))
      }

      let frameCount = Int(pcmOut.frameLength)
      if frameCount > 0, let channelData = pcmOut.floatChannelData {
        for frame in 0..<frameCount {
          for ch in 0..<chCount {
            decoded.append(channelData[ch][frame])
          }
        }
      }
    }

    return .success(decoded)
  }

  public static func normalizeAndResampleTo48k(
    interleavedSamples: [Float],
    inputChannelCount: UInt8,
    inputSampleRate: Int,
    targetChannelCount: UInt8
  ) -> Result<[Float], CaptureError> {
    guard inputChannelCount >= 1 else {
      return .failure(.invalidChannelCount(inputChannelCount))
    }
    guard targetChannelCount == 1 || targetChannelCount == 2 else {
      return .failure(.invalidChannelCount(targetChannelCount))
    }
    guard inputSampleRate > 0 else {
      return .failure(.invalidSampleRate(inputSampleRate))
    }

    let inCh = Int(inputChannelCount)
    let outCh = Int(targetChannelCount)
    let inFrames = interleavedSamples.count / inCh
    if inFrames <= 0 {
      return .success([])
    }

    var channelMatched: [Float] = []
    if inCh == outCh {
      channelMatched = Array(interleavedSamples.prefix(inFrames * inCh))
    } else if outCh == 1 {
      channelMatched.reserveCapacity(inFrames)
      for frame in 0..<inFrames {
        var sum: Float = 0
        for ch in 0..<inCh {
          sum += interleavedSamples[frame * inCh + ch]
        }
        channelMatched.append(sum / Float(inCh))
      }
    } else {
      channelMatched.reserveCapacity(inFrames * 2)
      for frame in 0..<inFrames {
        let s = interleavedSamples[frame * inCh]
        channelMatched.append(s)
        channelMatched.append(s)
      }
    }

    if inputSampleRate == CaptureConfig.canonicalSampleRate {
      return .success(channelMatched)
    }

    guard
      let srcFormat = AVAudioFormat(
        commonFormat: .pcmFormatFloat32,
        sampleRate: Double(inputSampleRate),
        channels: AVAudioChannelCount(targetChannelCount),
        interleaved: false
      ),
      let dstFormat = AVAudioFormat(
        commonFormat: .pcmFormatFloat32,
        sampleRate: Double(CaptureConfig.canonicalSampleRate),
        channels: AVAudioChannelCount(targetChannelCount),
        interleaved: false
      ),
      let converter = AVAudioConverter(from: srcFormat, to: dstFormat),
      let srcBuffer = AVAudioPCMBuffer(
        pcmFormat: srcFormat,
        frameCapacity: AVAudioFrameCount(inFrames)
      ),
      let srcData = srcBuffer.floatChannelData
    else {
      return .failure(.codecError("Unable to initialize 48 kHz resampler from \(inputSampleRate) Hz"))
    }

    srcBuffer.frameLength = AVAudioFrameCount(inFrames)
    for ch in 0..<outCh {
      let dest = srcData[ch]
      for frame in 0..<inFrames {
        let v = channelMatched[frame * outCh + ch]
        dest[frame] = v.isFinite ? v : 0.0
      }
    }

    let ratio = Double(CaptureConfig.canonicalSampleRate) / Double(inputSampleRate)
    let estimatedOutFrames = max(1, Int(ceil(Double(inFrames) * ratio)) + 64)
    guard
      let dstBuffer = AVAudioPCMBuffer(
        pcmFormat: dstFormat,
        frameCapacity: AVAudioFrameCount(estimatedOutFrames)
      )
    else {
      return .failure(.codecError("Unable to allocate 48 kHz resampler output buffer"))
    }

    let feed = SingleBufferFeed(srcBuffer)
    var convError: NSError?
    let status = converter.convert(to: dstBuffer, error: &convError) { _, outStatus in
      feed.next(endStatus: .endOfStream, outStatus: outStatus)
    }

    if let error = convError {
      return .failure(.codecError("Resampling failed: \(error.localizedDescription)"))
    }
    if status == .error {
      return .failure(.codecError("Resampler returned error status"))
    }

    let outFrames = Int(dstBuffer.frameLength)
    guard outFrames > 0, let dstData = dstBuffer.floatChannelData else {
      return .success([])
    }

    var resampled: [Float] = []
    resampled.reserveCapacity(outFrames * outCh)
    for frame in 0..<outFrames {
      for ch in 0..<outCh {
        resampled.append(dstData[ch][frame])
      }
    }
    return .success(resampled)
  }
}
#endif
