// swift-tools-version: 6.0
import PackageDescription

let package = Package(
  name: "MacosCapture",
  platforms: [.macOS(.v14)],
  products: [
    .executable(name: "macos-capture", targets: ["MacosCapture"])
  ],
  targets: [
    .executableTarget(name: "MacosCapture"),
    .testTarget(name: "MacosCaptureTests", dependencies: ["MacosCapture"]),
  ]
)
