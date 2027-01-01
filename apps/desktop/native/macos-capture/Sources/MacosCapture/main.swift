import Foundation

@main
struct MacosCapture {
  static func main() {
    FileHandle.standardError.write(Data("macos-capture shell\n".utf8))
  }
}
