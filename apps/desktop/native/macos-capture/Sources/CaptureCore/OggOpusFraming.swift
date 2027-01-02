import Foundation

public enum OggCRC32 {
  private static let rfc3533DirectPolynomial: UInt32 = 0x04C1_1DB7
  private static let table: [UInt32] = {
    var entries = [UInt32](repeating: 0, count: 256)
    for idx in 0..<256 {
      var remainder = UInt32(idx) << 24
      for _ in 0..<8 {
        if (remainder & 0x8000_0000) != 0 {
          remainder = (remainder << 1) ^ rfc3533DirectPolynomial
        } else {
          remainder <<= 1
        }
      }
      entries[idx] = remainder
    }
    return entries
  }()

  public static func compute(_ data: Data) -> UInt32 {
    var crc: UInt32 = 0
    for byte in data {
      let tableIndex = Int(((crc >> 24) ^ UInt32(byte)) & 0xFF)
      crc = (crc << 8) ^ table[tableIndex]
    }
    return crc
  }
}

public struct OpusHeadInfo: Equatable, Sendable {
  public let version: UInt8
  public let channelCount: UInt8
  public let preSkip: UInt16
  public let inputSampleRate: UInt32
  public let outputGain: Int16
  public let channelMappingFamily: UInt8
}

public struct OpusTagsInfo: Equatable, Sendable {
  public let vendor: String
  public let comments: [String]

  public var trackRole: CaptureTrackRole? {
    for comment in comments {
      if comment.hasPrefix("TRACK_ROLE=") {
        let value = String(comment.dropFirst("TRACK_ROLE=".count))
        return CaptureTrackRole(rawValue: value)
      }
    }
    return nil
  }
}

public struct OggOpusStreamSummary: Equatable, Sendable {
  public let bitstreamSerial: UInt32
  public let channelCount: UInt8
  public let inputSampleRate: UInt32
  public let preSkip: UInt16
  public let trackRole: CaptureTrackRole?
  public let pageCount: Int
  public let audioPacketCount: Int
  public let totalGranuleSamples: UInt64
  public let hasEndOfStream: Bool
  public let vendor: String
}

public enum OggHeaderFlag {
  public static let continuation: UInt8 = 0x01
  public static let beginningOfStream: UInt8 = 0x02
  public static let endOfStream: UInt8 = 0x04
}

public struct OggPage: Equatable, Sendable {
  public static let capturePattern = Data([0x4F, 0x67, 0x67, 0x53])
  public static let minimumHeaderLength = 27

  public let headerType: UInt8
  public let granulePosition: UInt64
  public let bitstreamSerial: UInt32
  public let pageSequence: UInt32
  public let packets: [Data]

  public init(
    headerType: UInt8,
    granulePosition: UInt64,
    bitstreamSerial: UInt32,
    pageSequence: UInt32,
    packets: [Data]
  ) {
    self.headerType = headerType
    self.granulePosition = granulePosition
    self.bitstreamSerial = bitstreamSerial
    self.pageSequence = pageSequence
    self.packets = packets
  }

  public func serialize() -> Result<Data, CaptureError> {
    var segmentTable: [UInt8] = []
    var body = Data()

    for packet in packets {
      var remaining = packet.count
      while remaining >= 255 {
        segmentTable.append(255)
        remaining -= 255
      }
      segmentTable.append(UInt8(remaining))
      body.append(packet)
    }

    if segmentTable.count > 255 {
      return .failure(.corruptOggStream("Ogg page exceeds 255 lacing segments"))
    }

    var page = Data()
    page.reserveCapacity(Self.minimumHeaderLength + segmentTable.count + body.count)
    page.append(Self.capturePattern)
    page.append(0x00)
    page.append(headerType)
    appendUInt64LE(granulePosition, to: &page)
    appendUInt32LE(bitstreamSerial, to: &page)
    appendUInt32LE(pageSequence, to: &page)
    appendUInt32LE(0, to: &page)
    page.append(UInt8(segmentTable.count))
    page.append(contentsOf: segmentTable)
    page.append(body)

    let crc = OggCRC32.compute(page)
    page[22] = UInt8(crc & 0xFF)
    page[23] = UInt8((crc >> 8) & 0xFF)
    page[24] = UInt8((crc >> 16) & 0xFF)
    page[25] = UInt8((crc >> 24) & 0xFF)
    return .success(page)
  }

  public static func parsePages(from data: Data) -> Result<[OggPage], CaptureError> {
    let bytes = [UInt8](data)
    if bytes.isEmpty {
      return .failure(.corruptOggStream("Ogg stream is empty"))
    }

    var offset = 0
    var pages: [OggPage] = []

    while offset < bytes.count {
      if bytes.count - offset < minimumHeaderLength {
        return .failure(.corruptOggStream("Truncated Ogg page header at byte \(offset)"))
      }
      if bytes[offset] != 0x4F
        || bytes[offset + 1] != 0x67
        || bytes[offset + 2] != 0x67
        || bytes[offset + 3] != 0x53
      {
        return .failure(.corruptOggStream("Missing OggS capture pattern at byte \(offset)"))
      }
      if bytes[offset + 4] != 0x00 {
        return .failure(.corruptOggStream("Unsupported Ogg version \(bytes[offset + 4])"))
      }

      let headerType = bytes[offset + 5]
      let granule = readUInt64LE(bytes, at: offset + 6)
      let serial = readUInt32LE(bytes, at: offset + 14)
      let sequence = readUInt32LE(bytes, at: offset + 18)
      let storedCrc = readUInt32LE(bytes, at: offset + 22)
      let segmentCount = Int(bytes[offset + 26])

      let segmentTableStart = offset + minimumHeaderLength
      let bodyStart = segmentTableStart + segmentCount
      if bodyStart > bytes.count {
        return .failure(.corruptOggStream("Truncated Ogg segment table at byte \(offset)"))
      }

      var bodyLength = 0
      for idx in 0..<segmentCount {
        bodyLength += Int(bytes[segmentTableStart + idx])
      }
      let pageEnd = bodyStart + bodyLength
      if pageEnd > bytes.count {
        return .failure(.corruptOggStream("Truncated Ogg page payload at byte \(offset)"))
      }

      var crcInput = Data(bytes[offset..<pageEnd])
      crcInput[22] = 0
      crcInput[23] = 0
      crcInput[24] = 0
      crcInput[25] = 0
      let computedCrc = OggCRC32.compute(crcInput)
      if computedCrc != storedCrc {
        return .failure(
          .corruptOggStream(
            "CRC-32 mismatch on page \(sequence): expected \(storedCrc), got \(computedCrc)"
          )
        )
      }

      var packets: [Data] = []
      var currentPacket = Data()
      var bodyCursor = bodyStart
      for idx in 0..<segmentCount {
        let segLen = Int(bytes[segmentTableStart + idx])
        currentPacket.append(contentsOf: bytes[bodyCursor..<(bodyCursor + segLen)])
        bodyCursor += segLen
        if segLen < 255 {
          packets.append(currentPacket)
          currentPacket = Data()
        }
      }
      if !currentPacket.isEmpty {
        packets.append(currentPacket)
      }

      pages.append(
        OggPage(
          headerType: headerType,
          granulePosition: granule,
          bitstreamSerial: serial,
          pageSequence: sequence,
          packets: packets
        )
      )
      offset = pageEnd
    }

    return .success(pages)
  }
}

public enum OggOpusFraming {
  public static let defaultPreSkip: UInt16 = 312
  public static let opusHeadMagic = Data("OpusHead".utf8)
  public static let opusTagsMagic = Data("OpusTags".utf8)

  public static func makeOpusHead(
    channelCount: UInt8,
    preSkip: UInt16 = defaultPreSkip,
    inputSampleRate: UInt32 = UInt32(CaptureConfig.canonicalSampleRate),
    outputGain: Int16 = 0
  ) -> Result<Data, CaptureError> {
    if channelCount < 1 || channelCount > 2 {
      return .failure(.invalidChannelCount(channelCount))
    }
    var packet = Data()
    packet.reserveCapacity(19)
    packet.append(opusHeadMagic)
    packet.append(1)
    packet.append(channelCount)
    appendUInt16LE(preSkip, to: &packet)
    appendUInt32LE(inputSampleRate, to: &packet)
    appendUInt16LE(UInt16(bitPattern: outputGain), to: &packet)
    packet.append(0)
    return .success(packet)
  }

  public static func makeOpusTags(
    vendor: String = "CoMinutes macos-capture",
    comments: [String]
  ) -> Data {
    var packet = Data()
    packet.append(opusTagsMagic)
    let vendorData = Data(vendor.utf8)
    appendUInt32LE(UInt32(vendorData.count), to: &packet)
    packet.append(vendorData)
    appendUInt32LE(UInt32(comments.count), to: &packet)
    for comment in comments {
      let commentData = Data(comment.utf8)
      appendUInt32LE(UInt32(commentData.count), to: &packet)
      packet.append(commentData)
    }
    return packet
  }

  public static func parseOpusHead(_ packet: Data) -> Result<OpusHeadInfo, CaptureError> {
    let bytes = [UInt8](packet)
    if bytes.count < 19 {
      return .failure(.corruptOggStream("OpusHead packet shorter than 19 bytes"))
    }
    if Data(bytes[0..<8]) != opusHeadMagic {
      return .failure(.corruptOggStream("Missing OpusHead magic"))
    }
    let version = bytes[8]
    if version != 1 {
      return .failure(.corruptOggStream("Unsupported OpusHead version \(version)"))
    }
    let channels = bytes[9]
    if channels == 0 {
      return .failure(.corruptOggStream("OpusHead channel count must be positive"))
    }
    let preSkip = readUInt16LE(bytes, at: 10)
    let inputSampleRate = readUInt32LE(bytes, at: 12)
    let outputGain = Int16(bitPattern: readUInt16LE(bytes, at: 16))
    let mappingFamily = bytes[18]
    return .success(
      OpusHeadInfo(
        version: version,
        channelCount: channels,
        preSkip: preSkip,
        inputSampleRate: inputSampleRate,
        outputGain: outputGain,
        channelMappingFamily: mappingFamily
      )
    )
  }

  public static func parseOpusTags(_ packet: Data) -> Result<OpusTagsInfo, CaptureError> {
    let bytes = [UInt8](packet)
    if bytes.count < 16 {
      return .failure(.corruptOggStream("OpusTags packet shorter than 16 bytes"))
    }
    if Data(bytes[0..<8]) != opusTagsMagic {
      return .failure(.corruptOggStream("Missing OpusTags magic"))
    }
    let vendorLength = Int(readUInt32LE(bytes, at: 8))
    let vendorEnd = 12 + vendorLength
    if vendorEnd + 4 > bytes.count {
      return .failure(.corruptOggStream("OpusTags vendor string out of bounds"))
    }
    let vendor = String(decoding: bytes[12..<vendorEnd], as: UTF8.self)
    let commentCount = Int(readUInt32LE(bytes, at: vendorEnd))
    var cursor = vendorEnd + 4
    var comments: [String] = []
    comments.reserveCapacity(commentCount)
    for _ in 0..<commentCount {
      if cursor + 4 > bytes.count {
        return .failure(.corruptOggStream("OpusTags comment length out of bounds"))
      }
      let len = Int(readUInt32LE(bytes, at: cursor))
      cursor += 4
      if cursor + len > bytes.count {
        return .failure(.corruptOggStream("OpusTags comment payload out of bounds"))
      }
      comments.append(String(decoding: bytes[cursor..<(cursor + len)], as: UTF8.self))
      cursor += len
    }
    return .success(OpusTagsInfo(vendor: vendor, comments: comments))
  }

  public static func encodeOpusFrames(
    samples: [Float],
    channelCount: UInt8
  ) -> Result<[Data], CaptureError> {
    #if canImport(AVFoundation) && canImport(AudioToolbox)
    return OpusCodec.encodeInterleavedFrames(samples, channelCount: channelCount)
    #else
    return .failure(.unsupportedPlatform("AVFoundation Opus encoding requires macOS"))
    #endif
  }

  public static func buildTrackStream(
    trackRole: CaptureTrackRole,
    packets: [Data],
    framesPerPacket: UInt64 = UInt64(CaptureConfig.framesPerOpusPacket),
    totalAudioFrames: UInt64? = nil,
    preSkip: UInt16 = defaultPreSkip
  ) -> Result<Data, CaptureError> {
    if packets.isEmpty {
      return .failure(.corruptOggStream("Cannot seal an Ogg Opus track with zero audio packets"))
    }
    let headResult = makeOpusHead(
      channelCount: trackRole.channelCount,
      preSkip: preSkip,
      inputSampleRate: UInt32(CaptureConfig.canonicalSampleRate)
    )
    let headPacket: Data
    switch headResult {
    case .success(let data):
      headPacket = data
    case .failure(let error):
      return .failure(error)
    }

    let tagsPacket = makeOpusTags(
      comments: [
        "TRACK_ROLE=\(trackRole.rawValue)",
        "SAMPLE_RATE=\(CaptureConfig.canonicalSampleRate)",
        "CHANNELS=\(trackRole.channelCount)",
        "ENCODER=CoMinutes",
      ]
    )

    let serial = trackRole.bitstreamSerial
    var output = Data()

    let page0 = OggPage(
      headerType: OggHeaderFlag.beginningOfStream,
      granulePosition: 0,
      bitstreamSerial: serial,
      pageSequence: 0,
      packets: [headPacket]
    )
    switch page0.serialize() {
    case .success(let bytes):
      output.append(bytes)
    case .failure(let error):
      return .failure(error)
    }

    let page1 = OggPage(
      headerType: 0x00,
      granulePosition: 0,
      bitstreamSerial: serial,
      pageSequence: 1,
      packets: [tagsPacket]
    )
    switch page1.serialize() {
    case .success(let bytes):
      output.append(bytes)
    case .failure(let error):
      return .failure(error)
    }

    let maxSegmentsPerPage = 240
    var sequence: UInt32 = 2
    var granule: UInt64 = 0
    var cursor = 0
    let targetTotalGranule = totalAudioFrames.map { UInt64(preSkip) + $0 }

    while cursor < packets.count {
      var batch: [Data] = []
      var segmentCost = 0
      while cursor < packets.count && batch.count < 50 {
        let packet = packets[cursor]
        let packetSegs = (packet.count / 255) + 1
        if !batch.isEmpty && segmentCost + packetSegs > maxSegmentsPerPage {
          break
        }
        batch.append(packet)
        segmentCost += packetSegs
        cursor += 1
      }
      let isLast = cursor == packets.count
      let prevGranule = granule
      granule += UInt64(batch.count) * framesPerPacket
      if isLast,
        let exactTarget = targetTotalGranule,
        exactTarget > prevGranule,
        exactTarget <= granule
      {
        granule = exactTarget
      }
      let page = OggPage(
        headerType: isLast ? OggHeaderFlag.endOfStream : 0x00,
        granulePosition: granule,
        bitstreamSerial: serial,
        pageSequence: sequence,
        packets: batch
      )
      switch page.serialize() {
      case .success(let bytes):
        output.append(bytes)
      case .failure(let error):
        return .failure(error)
      }
      sequence += 1
    }

    return .success(output)
  }

  public static func extractAudioPackets(from data: Data) -> Result<[Data], CaptureError> {
    let parsedPages: [OggPage]
    switch OggPage.parsePages(from: data) {
    case .success(let pages):
      parsedPages = pages
    case .failure(let error):
      return .failure(error)
    }
    if parsedPages.count < 3 {
      return .failure(.corruptOggStream("Ogg Opus stream contains no audio pages"))
    }
    var audioPackets: [Data] = []
    for index in 2..<parsedPages.count {
      audioPackets.append(contentsOf: parsedPages[index].packets)
    }
    return .success(audioPackets)
  }

  public static func verifyOggOpusStream(_ data: Data) -> Result<OggOpusStreamSummary, CaptureError> {
    let parsedPages: [OggPage]
    switch OggPage.parsePages(from: data) {
    case .success(let pages):
      parsedPages = pages
    case .failure(let error):
      return .failure(error)
    }

    if parsedPages.count < 3 {
      return .failure(.corruptOggStream("Ogg Opus stream requires OpusHead, OpusTags, and audio pages"))
    }

    let firstPage = parsedPages[0]
    if (firstPage.headerType & OggHeaderFlag.beginningOfStream) == 0 {
      return .failure(.corruptOggStream("First Ogg page must set BOS flag"))
    }
    guard let headPacket = firstPage.packets.first else {
      return .failure(.corruptOggStream("First Ogg page has no OpusHead packet"))
    }
    let headInfo: OpusHeadInfo
    switch parseOpusHead(headPacket) {
    case .success(let info):
      headInfo = info
    case .failure(let error):
      return .failure(error)
    }

    let secondPage = parsedPages[1]
    guard let tagsPacket = secondPage.packets.first else {
      return .failure(.corruptOggStream("Second Ogg page has no OpusTags packet"))
    }
    let tagsInfo: OpusTagsInfo
    switch parseOpusTags(tagsPacket) {
    case .success(let info):
      tagsInfo = info
    case .failure(let error):
      return .failure(error)
    }

    let expectedSerial = firstPage.bitstreamSerial
    var lastGranule: UInt64 = 0
    var audioPacketCount = 0
    for (index, page) in parsedPages.enumerated() {
      if page.bitstreamSerial != expectedSerial {
        return .failure(.corruptOggStream("Bitstream serial mismatch on page \(index)"))
      }
      if page.pageSequence != UInt32(index) {
        return .failure(.corruptOggStream("Non-sequential Ogg page number on page \(index)"))
      }
      if index >= 2 {
        if page.granulePosition < lastGranule {
          return .failure(.corruptOggStream("Non-monotonic granule position on page \(index)"))
        }
        let nonEmpty = page.packets.filter { !$0.isEmpty }
        let pageSamples = UInt64(nonEmpty.count) * UInt64(CaptureConfig.framesPerOpusPacket)
        let pageAdvance = page.granulePosition - lastGranule
        let isEosPage = (page.headerType & OggHeaderFlag.endOfStream) != 0
        if isEosPage {
          if pageAdvance > pageSamples {
            return .failure(.corruptOggStream("EOS granule advance exceeds packet samples on page \(index)"))
          }
        } else if pageAdvance != pageSamples {
          return .failure(.corruptOggStream("Non-EOS granule advance \(pageAdvance) does not match \(pageSamples) on page \(index)"))
        }
        audioPacketCount += nonEmpty.count
      }
      lastGranule = page.granulePosition
    }

    if audioPacketCount == 0 {
      return .failure(.corruptOggStream("Ogg Opus stream contains zero audio packets"))
    }

    let lastPage = parsedPages[parsedPages.count - 1]
    let hasEos = (lastPage.headerType & OggHeaderFlag.endOfStream) != 0
    if !hasEos {
      return .failure(.corruptOggStream("Ogg Opus stream is missing EOS flag"))
    }
    let audioSamples = lastGranule > UInt64(headInfo.preSkip)
      ? lastGranule - UInt64(headInfo.preSkip)
      : 0

    if audioSamples == 0 {
      return .failure(.corruptOggStream("Ogg Opus stream has zero decoded audio samples"))
    }

    return .success(
      OggOpusStreamSummary(
        bitstreamSerial: expectedSerial,
        channelCount: headInfo.channelCount,
        inputSampleRate: headInfo.inputSampleRate,
        preSkip: headInfo.preSkip,
        trackRole: tagsInfo.trackRole,
        pageCount: parsedPages.count,
        audioPacketCount: audioPacketCount,
        totalGranuleSamples: audioSamples,
        hasEndOfStream: hasEos,
        vendor: tagsInfo.vendor
      )
    )
  }
}

private func appendUInt16LE(_ value: UInt16, to data: inout Data) {
  data.append(UInt8(value & 0xFF))
  data.append(UInt8((value >> 8) & 0xFF))
}

private func appendUInt32LE(_ value: UInt32, to data: inout Data) {
  data.append(UInt8(value & 0xFF))
  data.append(UInt8((value >> 8) & 0xFF))
  data.append(UInt8((value >> 16) & 0xFF))
  data.append(UInt8((value >> 24) & 0xFF))
}

private func appendUInt64LE(_ value: UInt64, to data: inout Data) {
  for shift in stride(from: 0, to: 64, by: 8) {
    data.append(UInt8((value >> UInt64(shift)) & 0xFF))
  }
}

private func readUInt16LE(_ bytes: [UInt8], at offset: Int) -> UInt16 {
  UInt16(bytes[offset]) | (UInt16(bytes[offset + 1]) << 8)
}

private func readUInt32LE(_ bytes: [UInt8], at offset: Int) -> UInt32 {
  UInt32(bytes[offset])
    | (UInt32(bytes[offset + 1]) << 8)
    | (UInt32(bytes[offset + 2]) << 16)
    | (UInt32(bytes[offset + 3]) << 24)
}

private func readUInt64LE(_ bytes: [UInt8], at offset: Int) -> UInt64 {
  var value: UInt64 = 0
  for index in 0..<8 {
    value |= UInt64(bytes[offset + index]) << UInt64(index * 8)
  }
  return value
}
