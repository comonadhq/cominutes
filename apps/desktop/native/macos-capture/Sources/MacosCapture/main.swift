import CaptureCore
import Darwin
import Foundation

private let globalStopFlag = StopSignalFlag()

@main
struct MacosCapture {
  static func main() {
    let writer = TelemetryWriter()
    let args = Array(CommandLine.arguments.dropFirst())

    let command: CLICommand
    switch CLIParser.parse(arguments: args) {
    case .success(let parsed):
      command = parsed
    case .failure(let error):
      writer.emit(
        .error(
          code: error.code,
          message: error.description,
          recoverable: false,
          timestampMs: currentTimestampMs()
        )
      )
      exit(2)
    }

    switch command {
    case .recover(let sessionDir):
      switch SessionRecovery.recoverInterruptedSession(
        sessionDir: sessionDir,
        nowMs: currentTimestampMs()
      ) {
      case .success(let recovered):
        writer.emit(
          .sealed(
            sessionId: recovered.sessionId,
            durationMs: recovered.durationMs,
            tracks: recovered.tracks,
            recovered: true,
            discardedTempFiles: recovered.discardedTempFiles,
            discardedCorruptSegments: recovered.discardedCorruptSegments,
            timestampMs: currentTimestampMs()
          )
        )
        exit(0)
      case .failure(let error):
        writer.emit(
          .error(
            code: error.code,
            message: error.description,
            recoverable: false,
            timestampMs: currentTimestampMs()
          )
        )
        exit(1)
      }

    case .capture(let options):
      installSignalHandlers()
      startStdinStopWatcher()
      let recorder = SessionRecorder(config: options.config)
      let result = runBackend(options: options, recorder: recorder, writer: writer)
      switch result {
      case .success(let sealed):
        writer.emit(
          .sealed(
            sessionId: sealed.sessionId,
            durationMs: sealed.durationMs,
            tracks: sealed.tracks,
            recovered: sealed.recovered,
            discardedTempFiles: sealed.discardedTempFiles,
            discardedCorruptSegments: sealed.discardedCorruptSegments,
            timestampMs: currentTimestampMs()
          )
        )
        exit(0)
      case .failure(let error):
        writer.emit(
          .error(
            code: error.code,
            message: error.description,
            recoverable: false,
            timestampMs: currentTimestampMs()
          )
        )
        exit(1)
      }
    }
  }

  private static func runBackend(
    options: CaptureRunOptions,
    recorder: SessionRecorder,
    writer: TelemetryWriter
  ) -> Result<SealedSessionResult, CaptureError> {
    switch options.config.mode {
    case .synthetic:
      let backend = SyntheticCaptureBackend(
        recorder: recorder,
        writer: writer,
        stopFlag: globalStopFlag,
        durationMs: options.durationMs
      )
      return backend.run()

    case .auto:
      #if canImport(AVFoundation) && canImport(CoreAudio)
      if #available(macOS 14.2, *) {
        let tapBackend = CoreAudioProcessTapBackend(
          recorder: recorder,
          writer: writer,
          stopFlag: globalStopFlag
        )
        let tapResult = tapBackend.run(recorderAlreadyStarted: false)
        if case .success = tapResult {
          return tapResult
        }
        #if canImport(ScreenCaptureKit) && canImport(CoreGraphics)
        let alreadyStarted = recorder.currentState.label == "recording"
        let sckBackend = ScreenCaptureKitBackend(
          recorder: recorder,
          writer: writer,
          stopFlag: globalStopFlag
        )
        return sckBackend.run(recorderAlreadyStarted: alreadyStarted)
        #else
        return tapResult
        #endif
      }
      #endif
      #if canImport(ScreenCaptureKit) && canImport(AVFoundation) && canImport(CoreGraphics)
      let sckBackend = ScreenCaptureKitBackend(
        recorder: recorder,
        writer: writer,
        stopFlag: globalStopFlag
      )
      return sckBackend.run(recorderAlreadyStarted: false)
      #else
      return .failure(.unsupportedPlatform("macOS capture backend unavailable"))
      #endif

    case .processTap:
      #if canImport(AVFoundation) && canImport(CoreAudio)
      if #available(macOS 14.2, *) {
        let backend = CoreAudioProcessTapBackend(
          recorder: recorder,
          writer: writer,
          stopFlag: globalStopFlag
        )
        return backend.run()
      } else {
        return .failure(
          .unsupportedPlatform(
            "Core Audio Process Tap requires macOS 14.2+; use --mode screen-capture-kit"
          )
        )
      }
      #else
      return .failure(.unsupportedPlatform("Core Audio Process Tap requires macOS"))
      #endif

    case .screenCaptureKit:
      #if canImport(ScreenCaptureKit) && canImport(AVFoundation) && canImport(CoreGraphics)
      let backend = ScreenCaptureKitBackend(
        recorder: recorder,
        writer: writer,
        stopFlag: globalStopFlag
      )
      return backend.run()
      #else
      return .failure(.unsupportedPlatform("ScreenCaptureKit requires macOS"))
      #endif
    }
  }

  private static func installSignalHandlers() {
    signal(SIGTERM, SIG_IGN)
    signal(SIGINT, SIG_IGN)
    let termSource = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .global())
    termSource.setEventHandler {
      globalStopFlag.requestStop()
    }
    termSource.resume()
    let intSource = DispatchSource.makeSignalSource(signal: SIGINT, queue: .global())
    intSource.setEventHandler {
      globalStopFlag.requestStop()
    }
    intSource.resume()
    signalSources.store([termSource, intSource])
  }

  private static func startStdinStopWatcher() {
    let thread = Thread {
      while let line = readLine(strippingNewline: true) {
        if line.trimmingCharacters(in: .whitespacesAndNewlines) == "stop" {
          globalStopFlag.requestStop()
          break
        }
      }
    }
    thread.qualityOfService = .utility
    thread.start()
  }
}

private final class SignalSourceRetention: @unchecked Sendable {
  private let lock = NSLock()
  private var sources: [any DispatchSourceSignal] = []

  func store(_ newSources: [any DispatchSourceSignal]) {
    lock.lock()
    sources = newSources
    lock.unlock()
  }
}

private let signalSources = SignalSourceRetention()
