import Foundation
import Testing
@testable import CodeBurnMenubar

/// Other suites build an `AppStore`, which reads these seams, while the
/// credential suites replace them. An unlocked seam crashes the test process.
@Suite("Credential store seams under concurrency", .serialized)
struct CredentialStoreSeamRaceTests {
    private let root = FileManager.default.temporaryDirectory
        .appendingPathComponent("codeburn-seam-race-\(UUID().uuidString)", isDirectory: true)

    private func race(_ write: @escaping @Sendable (URL) -> Void, _ read: @escaping @Sendable () -> Void) {
        let root = root
        write(root)
        DispatchQueue.concurrentPerform(iterations: 8) { worker in
            for step in 0..<2_000 {
                if worker < 2 { write(root.appendingPathComponent("\(step)")) } else { read() }
            }
        }
    }

    @Test("Claude seams can be replaced while other threads read them")
    func claudeSeams() {
        CredentialStoreTestIsolation.lock.lock()
        defer {
            ClaudeCredentialStore.resetTestSeams()
            CredentialStoreTestIsolation.lock.unlock()
        }
        race({ ClaudeCredentialStore.homeDirectoryOverride = $0 }, { _ = ClaudeCredentialStore.homeDirectoryOverride })
        race({ ClaudeCredentialStore.applicationSupportDirectoryOverride = $0 }, { _ = ClaudeCredentialStore.cacheFileURL() })
        race({ _ in ClaudeCredentialStore.userDefaultsOverride = UserDefaults() }, { _ = ClaudeCredentialStore.isBootstrapCompleted })
        race(
            { _ in ClaudeCredentialStore.keychainCache = InMemoryKeychainCredentialCache() },
            { _ = ClaudeCredentialStore.keychainCache }
        )
        race({ url in ClaudeCredentialStore.unlinkLegacyOverride = { _ in _ = url } }, { _ = ClaudeCredentialStore.unlinkLegacyOverride })
        race({ url in ClaudeCredentialStore.tightenLegacyOverride = { _ in _ = url } }, { _ = ClaudeCredentialStore.tightenLegacyOverride })
    }

    @Test("Codex seams can be replaced while other threads read them")
    func codexSeams() {
        CredentialStoreTestIsolation.lock.lock()
        defer {
            CodexCredentialStore.resetTestSeams()
            CredentialStoreTestIsolation.lock.unlock()
        }
        race({ CodexCredentialStore.homeDirectoryOverride = $0 }, { _ = CodexCredentialStore.hasCredentialSource })
        race({ CodexCredentialStore.applicationSupportDirectoryOverride = $0 }, { _ = CodexCredentialStore.cacheFileURL() })
        race({ _ in CodexCredentialStore.userDefaultsOverride = UserDefaults() }, { _ = CodexCredentialStore.isBootstrapCompleted })
        race(
            { _ in CodexCredentialStore.keychainCache = InMemoryKeychainCredentialCache() },
            { _ = CodexCredentialStore.keychainCache }
        )
        race({ url in CodexCredentialStore.unlinkLegacyOverride = { _ in _ = url } }, { _ = CodexCredentialStore.unlinkLegacyOverride })
        race({ url in CodexCredentialStore.tightenLegacyOverride = { _ in _ = url } }, { _ = CodexCredentialStore.tightenLegacyOverride })
    }
}
