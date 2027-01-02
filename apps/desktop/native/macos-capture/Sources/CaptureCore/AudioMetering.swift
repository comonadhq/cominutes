import Foundation

public struct TrackMeterSnapshot: Codable, Equatable, Sendable {
  public let track: CaptureTrackRole
  public let rms: Double
  public let peak: Double
  public let clipping: Bool

  public init(track: CaptureTrackRole, rms: Double, peak: Double, clipping: Bool) {
    self.track = track
    self.rms = rms
    self.peak = peak
    self.clipping = clipping
  }
}

public enum AudioMetering {
  public static let maxWaveformBuckets = 4_096

  public static func computeMeterSnapshot(
    track: CaptureTrackRole,
    samples: [Float]
  ) -> TrackMeterSnapshot {
    if samples.isEmpty {
      return TrackMeterSnapshot(track: track, rms: 0.0, peak: 0.0, clipping: false)
    }
    var sumSquares: Double = 0.0
    var maxAmplitude: Double = 0.0
    var finiteCount = 0

    for sample in samples {
      if !sample.isFinite { continue }
      let absValue = min(1.0, abs(Double(sample)))
      if absValue > maxAmplitude {
        maxAmplitude = absValue
      }
      sumSquares += absValue * absValue
      finiteCount += 1
    }

    if finiteCount == 0 {
      return TrackMeterSnapshot(track: track, rms: 0.0, peak: 0.0, clipping: false)
    }

    let rms = min(1.0, sqrt(sumSquares / Double(finiteCount)))
    return TrackMeterSnapshot(
      track: track,
      rms: rms,
      peak: maxAmplitude,
      clipping: maxAmplitude >= 0.99
    )
  }

  public static func computeNormalizedWaveformPeaks(
    samples: [Float],
    bucketCount: Int
  ) -> Result<[Double], CaptureError> {
    if samples.isEmpty {
      return .failure(.emptySamples)
    }
    if bucketCount < 1 || bucketCount > maxWaveformBuckets {
      return .failure(.invalidBucketCount(bucketCount))
    }

    var peaks: [Double] = []
    peaks.reserveCapacity(bucketCount)
    for bucket in 0..<bucketCount {
      let start = (bucket * samples.count) / bucketCount
      let rawEnd = ((bucket + 1) * samples.count) / bucketCount
      let end = max(start + 1, min(rawEnd, samples.count))
      var maxAmp: Double = 0.0
      for idx in start..<end {
        let sample = samples[idx]
        if !sample.isFinite { continue }
        let clamped = min(1.0, abs(Double(sample)))
        if clamped > maxAmp {
          maxAmp = clamped
        }
      }
      peaks.append(maxAmp)
    }
    return .success(peaks)
  }

  public static func quantizeWaveformPeaks(_ normalizedPeaks: [Double]) -> [Int] {
    normalizedPeaks.map { value in
      if !value.isFinite { return 0 }
      let clamped = min(1.0, max(0.0, value))
      return Int((clamped * 255.0).rounded())
    }
  }
}
