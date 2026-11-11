// lab/bench/stub.swift — minimal compiled hook: read stdin, append one line, exit 0.
import Foundation

let data = FileHandle.standardInput.readDataToEndOfFile()
let path = CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "/dev/null"
if let handle = FileHandle(forWritingAtPath: path) {
    handle.seekToEndOfFile()
    handle.write("\(data.count)\n".data(using: .utf8)!)
    handle.closeFile()
}
