// swift-tools-version: 6.0
import PackageDescription

let package = Package(
  name: "MacosCapture",
  platforms: [.macOS(.v14)],
  products: [
    .library(name: "CaptureCore", targets: ["CaptureCore"]),
    .executable(name: "macos-capture", targets: ["MacosCapture"]),
  ],
  targets: [
    .target(name: "CaptureCore"),
    .executableTarget(name: "MacosCapture", dependencies: ["CaptureCore"]),
    .testTarget(name: "CaptureCoreTests", dependencies: ["CaptureCore"]),
  ]
)
