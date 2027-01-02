import CaptureCore
import Foundation

final class TelemetryWriter: @unchecked Sendable {
  private let lock = NSLock()

  func emit(_ message: TelemetryMessage) {
    lock.lock()
    defer { lock.unlock() }
    if case .success(let line) = TelemetryProtocol.encodeNDJSONLine(message) {
      FileHandle.standardOutput.write(Data("\(line)\n".utf8))
      fflush(stdout)
    }
  }
}

final class StopSignalFlag: @unchecked Sendable {
  private let lock = NSLock()
  private var requested = false

  var isStopRequested: Bool {
    lock.lock()
    defer { lock.unlock() }
    return requested
  }

  func requestStop() {
    lock.lock()
    requested = true
    lock.unlock()
  }
}

func currentTimestampMs() -> Int64 {
  Int64(Date().timeIntervalSince1970 * 1_000)
}
