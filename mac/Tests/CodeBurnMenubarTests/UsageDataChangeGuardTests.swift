import Foundation
import Testing
@testable import CodeBurnMenubar

@Suite("Usage data change guard")
struct UsageDataChangeGuardTests {
    private let now = Date(timeIntervalSince1970: 1_000_000)

    @Test("fresh snapshot skips")
    func freshSnapshotSkips() {
        let snapshot = makeSnapshot(10)
        #expect(UsageDataChangeGuard.shouldSkip(
            current: snapshot,
            lastSuccessful: snapshot,
            lastSuccessAt: now,
            now: now,
            force: false
        ))
    }

    @Test("stale snapshot does not skip")
    func staleSnapshotDoesNotSkip() {
        #expect(!UsageDataChangeGuard.shouldSkip(
            current: makeSnapshot(20),
            lastSuccessful: makeSnapshot(10),
            lastSuccessAt: now,
            now: now,
            force: false
        ))
    }

    @Test("first run does not skip")
    func firstRunDoesNotSkip() {
        #expect(!UsageDataChangeGuard.shouldSkip(
            current: makeSnapshot(10),
            lastSuccessful: nil,
            lastSuccessAt: nil,
            now: now,
            force: false
        ))
    }

    @Test("force refresh bypasses fresh snapshot")
    func forceRefreshBypassesFreshSnapshot() {
        let snapshot = makeSnapshot(10)
        #expect(!UsageDataChangeGuard.shouldSkip(
            current: snapshot,
            lastSuccessful: snapshot,
            lastSuccessAt: now,
            now: now,
            force: true
        ))
    }

    @Test("unchanged snapshot stops skipping after the backstop interval")
    func backstopForcesRefreshAfterMaxSkipInterval() {
        let snapshot = makeSnapshot(10)
        let justInside = now.addingTimeInterval(UsageDataChangeGuard.maxSkipIntervalSeconds - 1)
        let atBoundary = now.addingTimeInterval(UsageDataChangeGuard.maxSkipIntervalSeconds)
        #expect(UsageDataChangeGuard.shouldSkip(
            current: snapshot,
            lastSuccessful: snapshot,
            lastSuccessAt: now,
            now: justInside,
            force: false
        ))
        #expect(!UsageDataChangeGuard.shouldSkip(
            current: snapshot,
            lastSuccessful: snapshot,
            lastSuccessAt: now,
            now: atBoundary,
            force: false
        ))
    }

    /// Warp's own database sits in a group container behind the "access data from
    /// other apps" consent, where a stat blocks rather than fails, so the default
    /// location is never watched. A path the person named themselves is.
    @Test("WARP_DB_PATH is watched when set, and nothing Warp-shaped when it is not")
    func warpIsWatchedOnlyWhenExplicitlyConfigured() throws {
        let home = URL(fileURLWithPath: NSTemporaryDirectory())
            .appendingPathComponent("CodeBurnMenubarTests.\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: home, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: home) }
        let database = home.appendingPathComponent("warp.sqlite")
        try Data().write(to: database)

        // Named so the guard never falls through to the real config on this Mac.
        let environment = ["CLAUDE_CONFIG_DIR": home.path]

        let unset = UsageDataChangeGuard.snapshot(environment: environment, homeDirectory: home.path)
        #expect(!unset.modificationDates.keys.contains { $0.contains("Group Containers") })
        #expect(unset.modificationDates[database.path] == nil)

        let set = UsageDataChangeGuard.snapshot(
            environment: environment.merging(["WARP_DB_PATH": database.path]) { _, new in new },
            homeDirectory: home.path
        )
        #expect(set.modificationDates[database.path] != nil)
        #expect(!set.modificationDates.keys.contains { $0.contains("Group Containers") })
    }

    @Test("Amp watches the default root and comma-separated overrides")
    func ampDataRootsAreWatched() throws {
        let home = URL(fileURLWithPath: NSTemporaryDirectory())
            .appendingPathComponent("CodeBurnMenubarTests.\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: home) }
        let defaultRoot = home.appendingPathComponent(".local/share/amp")
        let first = home.appendingPathComponent("amp-a")
        let second = home.appendingPathComponent("amp-b")
        for root in [defaultRoot, first, second] {
            try FileManager.default.createDirectory(
                at: root.appendingPathComponent("threads"), withIntermediateDirectories: true
            )
        }
        let environment = ["CLAUDE_CONFIG_DIR": home.path]
        let unset = UsageDataChangeGuard.snapshot(environment: environment, homeDirectory: home.path)
        #expect(unset.modificationDates[defaultRoot.path] != nil)
        #expect(unset.modificationDates[defaultRoot.appendingPathComponent("threads").path] != nil)

        let set = UsageDataChangeGuard.snapshot(
            environment: environment.merging(["AMP_DATA_DIR": " \(first.path), ,\(second.path), "]) { _, new in new },
            homeDirectory: home.path
        )
        for root in [first, second] {
            #expect(set.modificationDates[root.path] != nil)
            #expect(set.modificationDates[root.appendingPathComponent("threads").path] != nil)
        }
        #expect(set.modificationDates[defaultRoot.path] == nil)

        let empty = UsageDataChangeGuard.snapshot(
            environment: environment.merging(["AMP_DATA_DIR": " , , "]) { _, new in new },
            homeDirectory: home.path
        )
        #expect(empty.modificationDates[defaultRoot.path] != nil)
    }

    @Test("Grok Build's chat folders are watched, one entry per chat")
    func grokBuildChatsAreWatched() throws {
        let home = URL(fileURLWithPath: NSTemporaryDirectory())
            .appendingPathComponent("CodeBurnMenubarTests.\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: home) }
        let chats = [".grok/agent-host-daemon", ".cursor-agents", ".molten-glass"].map {
            home.appendingPathComponent("\($0)/sessions/chat-1")
        }
        for chat in chats {
            try FileManager.default.createDirectory(at: chat, withIntermediateDirectories: true)
        }
        let snapshot = UsageDataChangeGuard.snapshot(environment: ["CLAUDE_CONFIG_DIR": home.path], homeDirectory: home.path)
        for chat in chats {
            #expect(snapshot.modificationDates[chat.path] != nil)
        }
    }

    @Test("QwenPaw watches default roots, working-dir overrides, and custom usage filenames")
    func qwenPawUsageFileIsWatched() throws {
        let home = URL(fileURLWithPath: NSTemporaryDirectory())
            .appendingPathComponent("CodeBurnMenubarTests.\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: home) }
        let qwenpawFile = home.appendingPathComponent(".qwenpaw/token_usage.json")
        let copawFile = home.appendingPathComponent(".copaw/token_usage.json")
        let copawOverrideFile = home.appendingPathComponent("legacy-copaw/token_usage.json")
        let overrideFile = home.appendingPathComponent("custom-qp/nested/usage.json")
        let absFile = home.appendingPathComponent("shared-usage.json")
        let tildeFile = home.appendingPathComponent("tilde-usage.json")
        for file in [qwenpawFile, copawFile, copawOverrideFile, overrideFile, absFile, tildeFile] {
            try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
            try Data("{}".utf8).write(to: file)
        }
        let baseEnv = ["CLAUDE_CONFIG_DIR": home.path]

        let defaults = UsageDataChangeGuard.snapshot(environment: baseEnv, homeDirectory: home.path)
        #expect(defaults.modificationDates[qwenpawFile.path] != nil)
        #expect(defaults.modificationDates[copawFile.path] != nil)
        #expect(defaults.modificationDates[overrideFile.path] == nil)

        // Blank QWENPAW_WORKING_DIR falls back to COPAW_WORKING_DIR.
        let withBlankPrimary = UsageDataChangeGuard.snapshot(
            environment: baseEnv.merging([
                "QWENPAW_WORKING_DIR": "   ",
                "COPAW_WORKING_DIR": "~/legacy-copaw",
            ]) { _, new in new },
            homeDirectory: home.path
        )
        #expect(withBlankPrimary.modificationDates[copawOverrideFile.path] != nil)
        #expect(withBlankPrimary.modificationDates[qwenpawFile.path] == nil)

        // Relative QWENPAW_TOKEN_USAGE_FILE resolves under the working dir.
        let withRelative = UsageDataChangeGuard.snapshot(
            environment: baseEnv.merging([
                "QWENPAW_WORKING_DIR": "~/custom-qp",
                "QWENPAW_TOKEN_USAGE_FILE": "nested/usage.json",
            ]) { _, new in new },
            homeDirectory: home.path
        )
        #expect(withRelative.modificationDates[overrideFile.path] != nil)
        #expect(withRelative.modificationDates[qwenpawFile.path] == nil)

        // Absolute and tilde-expanded QWENPAW_TOKEN_USAGE_FILE replace the working dir.
        let withAbsFile = UsageDataChangeGuard.snapshot(
            environment: baseEnv.merging(["QWENPAW_TOKEN_USAGE_FILE": absFile.path]) { _, new in new },
            homeDirectory: home.path
        )
        #expect(withAbsFile.modificationDates[absFile.path] != nil)
        #expect(withAbsFile.modificationDates[qwenpawFile.path] == nil)

        let withTildeFile = UsageDataChangeGuard.snapshot(
            environment: baseEnv.merging(["QWENPAW_TOKEN_USAGE_FILE": "~/tilde-usage.json"]) { _, new in new },
            homeDirectory: home.path
        )
        #expect(withTildeFile.modificationDates[tildeFile.path] != nil)
        #expect(withTildeFile.modificationDates[qwenpawFile.path] == nil)

        // Atomic `.tmp` -> `token_usage.json` replacement updates the watched stamp.
        let beforeReplace = UsageDataChangeGuard.snapshot(environment: baseEnv, homeDirectory: home.path)
        let tmpFile = qwenpawFile.deletingLastPathComponent().appendingPathComponent("token_usage.tmp")
        try Data("{\"2026-12-29\":{}}".utf8).write(to: tmpFile)
        let futureDate = Date().addingTimeInterval(5)
        try FileManager.default.setAttributes([.modificationDate: futureDate], ofItemAtPath: tmpFile.path)
        _ = try FileManager.default.replaceItemAt(qwenpawFile, withItemAt: tmpFile)
        let afterReplace = UsageDataChangeGuard.snapshot(environment: baseEnv, homeDirectory: home.path)
        #expect(afterReplace != beforeReplace)
    }

    private func makeSnapshot(_ seconds: TimeInterval) -> UsageDataSnapshot {
        UsageDataSnapshot(modificationDates: ["provider-root": Date(timeIntervalSince1970: seconds)])
    }
}
