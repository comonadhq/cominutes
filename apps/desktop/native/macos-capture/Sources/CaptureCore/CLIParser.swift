import Foundation

public struct CaptureRunOptions: Equatable, Sendable {
  public let config: CaptureConfig
  public let durationMs: Int?

  public init(config: CaptureConfig, durationMs: Int?) {
    self.config = config
    self.durationMs = durationMs
  }
}

public enum CLICommand: Equatable, Sendable {
  case capture(CaptureRunOptions)
  case recover(sessionDir: String)
}

public enum CLIParser {
  public static func parse(arguments: [String]) -> Result<CLICommand, CaptureError> {
    var sessionDir: String?
    var sessionId: String?
    var mode: CaptureBackendMode = .auto
    var flushIntervalMs: Int = CaptureConfig.maxFlushIntervalMs
    var durationMs: Int?
    var recover = false

    var index = 0
    while index < arguments.count {
      let arg = arguments[index]
      switch arg {
      case "--session-dir":
        index += 1
        guard index < arguments.count else {
          return .failure(.invalidArguments("Missing value for --session-dir"))
        }
        sessionDir = arguments[index]

      case "--session-id":
        index += 1
        guard index < arguments.count else {
          return .failure(.invalidArguments("Missing value for --session-id"))
        }
        sessionId = arguments[index]

      case "--mode":
        index += 1
        guard index < arguments.count else {
          return .failure(.invalidArguments("Missing value for --mode"))
        }
        guard let parsedMode = CaptureBackendMode(rawValue: arguments[index]) else {
          return .failure(.invalidArguments("Unsupported --mode \(arguments[index])"))
        }
        mode = parsedMode

      case "--flush-interval-ms":
        index += 1
        guard index < arguments.count, let parsedMs = Int(arguments[index]) else {
          return .failure(.invalidArguments("Invalid integer for --flush-interval-ms"))
        }
        flushIntervalMs = parsedMs

      case "--duration-ms":
        index += 1
        guard index < arguments.count, let parsedDuration = Int(arguments[index]), parsedDuration > 0 else {
          return .failure(.invalidArguments("Invalid positive integer for --duration-ms"))
        }
        durationMs = parsedDuration

      case "--recover":
        recover = true

      default:
        return .failure(.invalidArguments("Unknown flag \(arg)"))
      }
      index += 1
    }

    guard let resolvedSessionDir = sessionDir, !resolvedSessionDir.isEmpty else {
      return .failure(.invalidArguments("Missing required --session-dir flag"))
    }

    if recover {
      return .success(.recover(sessionDir: resolvedSessionDir))
    }

    let resolvedSessionId = sessionId
      ?? URL(fileURLWithPath: resolvedSessionDir).lastPathComponent
    switch CaptureConfig.validated(
      sessionId: resolvedSessionId,
      sessionDir: resolvedSessionDir,
      mode: mode,
      flushIntervalMs: flushIntervalMs
    ) {
    case .success(let config):
      return .success(.capture(CaptureRunOptions(config: config, durationMs: durationMs)))
    case .failure(let error):
      return .failure(error)
    }
  }
}
