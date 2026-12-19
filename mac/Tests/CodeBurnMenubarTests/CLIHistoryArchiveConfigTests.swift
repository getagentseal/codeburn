import Foundation
import Testing
@testable import CodeBurnMenubar

@Suite("History archive switch")
struct CLIHistoryArchiveConfigTests {
    private static func tempDir() throws -> String {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("cb-history-archive-\(UUID().uuidString)").path
        try FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
        return dir
    }

    @Test("off by default; on writes the key, off clears it and keeps every other key")
    func persistsOnlyItsKey() throws {
        let dir = try Self.tempDir()
        defer { try? FileManager.default.removeItem(atPath: dir) }
        #expect(CLIHistoryArchiveConfig.load(configDir: dir) == false)
        let config = (dir as NSString).appendingPathComponent("config.json")
        try Data(#"{"cursorSync":false}"#.utf8).write(to: URL(fileURLWithPath: config))

        try CLIHistoryArchiveConfig.persist(enabled: true, configDir: dir)
        #expect(CLIHistoryArchiveConfig.load(configDir: dir) == true)
        var json = try JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: config))) as? [String: Any]
        #expect(json?["experimentalArchiveRead"] as? Bool == true)
        #expect(json?["cursorSync"] as? Bool == false)

        try CLIHistoryArchiveConfig.persist(enabled: false, configDir: dir)
        #expect(CLIHistoryArchiveConfig.load(configDir: dir) == false)
        json = try JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: config))) as? [String: Any]
        #expect(json?["experimentalArchiveRead"] == nil)
        #expect(json?["cursorSync"] as? Bool == false)
    }

    @Test("a config that does not parse is left alone")
    func keepsInvalidConfig() throws {
        let dir = try Self.tempDir()
        defer { try? FileManager.default.removeItem(atPath: dir) }
        let config = (dir as NSString).appendingPathComponent("config.json")
        try Data("{ not json".utf8).write(to: URL(fileURLWithPath: config))
        #expect(throws: (any Error).self) { try CLIHistoryArchiveConfig.persist(enabled: true, configDir: dir) }
        #expect(try String(contentsOfFile: config, encoding: .utf8) == "{ not json")
    }

    @Test("sizes the archive folder in plain units")
    func sizesArchive() throws {
        let cache = try Self.tempDir()
        defer { try? FileManager.default.removeItem(atPath: cache) }
        #expect(CLIHistoryArchiveConfig.archiveBytes(cacheDir: cache) == 0)
        let archive = (cache as NSString).appendingPathComponent("archive")
        try FileManager.default.createDirectory(atPath: archive, withIntermediateDirectories: true)
        try Data(count: 3000).write(to: URL(fileURLWithPath: (archive as NSString).appendingPathComponent("archive.sqlite")))
        try Data(count: 72).write(to: URL(fileURLWithPath: (archive as NSString).appendingPathComponent("archive.sqlite-wal")))
        #expect(CLIHistoryArchiveConfig.archiveBytes(cacheDir: cache) == 3072)
        #expect(CLIHistoryArchiveConfig.formatBytes(0) == "0 B")
        #expect(CLIHistoryArchiveConfig.formatBytes(3072) == "3.0 KB")
        #expect(CLIHistoryArchiveConfig.formatBytes(432_013_312) == "412 MB")
    }
}
