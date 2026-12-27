import AppKit
import Foundation
import SwiftUI
import Testing
@testable import CodeBurnMenubar

/// Stands in for the `codeburn` CLI: records what was asked and gives invented answers.
private final class MemoryDefaults: UserDefaults, @unchecked Sendable {
    private var values: [String: Any] = [:]
    override func object(forKey key: String) -> Any? { values[key] }
    override func set(_ value: Any?, forKey key: String) { values[key] = value }
    override func removeObject(forKey key: String) { values[key] = nil }
}

private actor FakeCLI {
    private(set) var calls: [[String]] = []
    private var answers: [String: Result<String, ClaudeAccountsError>]
    private var held: [CheckedContinuation<Void, Never>] = []
    private var holdsQuota = false

    init(list: String, quota: String = "{}") {
        answers = ["list": .success(list), "quota": .success(quota), "add": .success(""), "rename": .success("")]
    }

    func answer(_ command: String, _ result: Result<String, ClaudeAccountsError>) { answers[command] = result }
    func holdQuota() { holdsQuota = true }
    func releaseQuota() {
        holdsQuota = false
        held.forEach { $0.resume() }
        held = []
    }
    var isHolding: Bool { !held.isEmpty }

    func run(_ arguments: [String]) async throws -> Data {
        calls.append(arguments)
        let command = arguments[0] == "quota" ? "quota" : arguments[1]
        if command == "quota", holdsQuota { await withCheckedContinuation { held.append($0) } }
        let answer = answers[command] ?? .success("{}")
        if command == "list", holdsLists { await withCheckedContinuation { listsHeld.append($0) } }
        return try Data(answer.get().utf8)
    }

    private var listsHeld: [CheckedContinuation<Void, Never>] = []
    private var holdsLists = false
    func holdLists() { holdsLists = true }
    var heldLists: Int { listsHeld.count }
    func releaseList(_ index: Int) { listsHeld[index].resume() }

    func count(_ command: String) -> Int { calls.filter { $0[0] == command || $0.dropFirst().first == command }.count }
}

private let home = (NSHomeDirectory() as NSString).appendingPathComponent(".claude")

private func iso(_ offset: TimeInterval) -> String {
    ISO8601DateFormatter().string(from: Date().addingTimeInterval(offset))
}

private func windows(_ five: Double, _ week: Double, fiveResetsIn: TimeInterval = 2 * 3600 + 700, _ more: String = "") -> String {
    """
    [{"label":"5-hour","usedPct":\(five),"resetsAt":"\(iso(fiveResetsIn))"},
     {"label":"Weekly","usedPct":\(week),"resetsAt":"\(iso(3 * 86400 + 11 * 3600 + 700))"}\(more)]
    """
}

private let list = """
{"claudeProfiles":[
  {"id":"claude-config:01","label":"Private","path":"\(home)"},
  {"id":"claude-config:02","label":"claude-work","path":"/invented/.claude-work","account":{"id":"aaaa11112222","label":"Work","named":true}},
  {"id":"claude-config:03","label":"Client","path":"/invented/.claude-client"},
  {"id":"claude-config:04","label":"Trial","path":"/invented/.claude-trial"}],
 "claudeAccounts":[
  {"id":"bbbb33334444","label":"Old team","lastReading":{"at":"\(iso(-3 * 86400))","plan":"Team","windows":\(windows(8, 12, fiveResetsIn: -3600))}}]}
"""

private func quota(work: String, client: String, trial: String = #""available":false,"windows":[],"state":"noLogin""#) -> String {
    """
    {"providers":[{"id":"claude","available":true,"windows":[]}],"claudeProfiles":[
      {"id":"claude-config:01","label":"Private","path":"\(home)","available":true,"plan":"Pro","windows":\(windows(22, 34))},
      {"id":"claude-config:02","label":"claude-work","path":"/invented/.claude-work","account":{"id":"aaaa11112222","label":"Work","named":true},\(work)},
      {"id":"claude-config:03","label":"Client","path":"/invented/.claude-client",\(client)},
      {"id":"claude-config:04","label":"Trial","path":"/invented/.claude-trial",\(trial)}]}
    """
}

private let fullWork = """
"available":true,"plan":"Max 20x","windows":\(windows(100, 63, #",{"label":"Weekly · Sonnet","usedPct":20},{"label":"Weekly · Opus","usedPct":97}"#))
"""
private let expiredClient = """
"available":false,"windows":[],"state":"loginExpired","lastReading":{"at":"\(iso(-3 * 3600))","plan":"Team","windows":\(windows(8, 12))}
"""
private let liveClient = #""available":true,"plan":"Team","windows":[]"#

@Suite("Claude accounts in the Capacity Dock")
@MainActor
struct ClaudeAccountsTests {
    private let defaults = MemoryDefaults()

    private func makeStore(_ cli: FakeCLI) -> AppStore {
        let store = AppStore()
        store.suppressRefreshesForTesting()
        store.claudeAccountsCommand = { try await cli.run($0) }
        store.subscriptionLoadState = .loaded
        store.claudeAccountsDefaults = defaults
        return store
    }

    private func dock(enabled: Bool = true, providers: [CapacityDockProvider] = [.claude]) -> CapacityDockPreferences.Snapshot {
        let (defaults, suite) = TestDefaults.make("CodeBurnMenubarTests.ClaudeAccounts")
        defer { TestDefaults.forget(suite) }
        defaults.set(enabled, forKey: CapacityDockPreferences.enabledKey)
        defaults.set(providers.map(\.rawValue), forKey: CapacityDockPreferences.selectedProvidersKey)
        return CapacityDockPreferences.load(defaults: defaults)
    }

    @Test("The card lists the folders in stored order, then the remembered accounts, each under its name")
    func order() async throws {
        let cli = FakeCLI(list: list, quota: quota(work: fullWork, client: expiredClient))
        let store = makeStore(cli)
        await store.refreshClaudeAccounts(dock: dock())
        let accounts = store.capacityDockAccounts(for: .claude)
        #expect(accounts.map(\.name) == ["Private", "Work", "Client", "Trial", "Old team"])
        #expect(accounts.map(\.reading?.plan) == ["Pro", "Max 20x", "Team", nil, "Team"])
        #expect(accounts.map { CapacityDockGlance.accountWindow("5-hour", in: $0)?.percent } == [0.22, 1, 0.08, nil, nil])
        #expect(accounts.map { CapacityDockGlance.accountWindow("Weekly", in: $0)?.percent } == [0.34, 0.63, 0.12, nil, 0.12])
        #expect(store.capacityDockAccounts(for: .codex).isEmpty)
    }

    @Test("Only a reading made just now counts as current; anything else says how old it is or that there is none")
    func honestStates() async throws {
        let cli = FakeCLI(list: list, quota: quota(work: fullWork, client: expiredClient))
        let store = makeStore(cli)
        try await store.loadClaudeAccounts()
        #expect(store.claudeAccounts.prefix(4).allSatisfy { $0.reading == nil && !$0.isSignedOut })
        await store.refreshClaudeAccounts(dock: dock())
        let accounts = store.capacityDockAccounts(for: .claude)
        #expect(accounts.map { $0.reading?.isCurrent() } == [true, true, false, nil, false])
        #expect(accounts.map(\.isSignedOut) == [false, false, false, true, false])
        let client = try #require(accounts[2].reading)
        #expect(abs(client.at.timeIntervalSinceNow + 3 * 3600) < 60)
        #expect(accounts[1].reading?.isCurrent(at: Date().addingTimeInterval(16 * 60)) == false)

        let old = accounts[4]
        #expect(CapacityDockGlance.accountWindow("5-hour", in: old) == nil)
        #expect(CapacityDockGlance.accountWindow("Weekly", in: old) != nil)
    }

    @Test("A failed read keeps the last answer as an old one and waits an hour")
    func failedReadKeepsTheLastAnswer() async throws {
        let cli = FakeCLI(list: list, quota: quota(work: fullWork, client: liveClient))
        let store = makeStore(cli)
        let start = Date()
        await store.refreshClaudeAccounts(dock: dock(), now: start)
        await cli.answer("quota", .failure(ClaudeAccountsError(exitCode: 1, stderr: "no answer")))
        let second = start.addingTimeInterval(11 * 60)
        await store.refreshClaudeAccounts(dock: dock(), now: second)
        let work = store.capacityDockAccounts(for: .claude)[1]
        #expect(CapacityDockGlance.accountWindow("Weekly", in: work)?.percent == 0.63)
        #expect(work.reading?.isCurrent() == false)
        await store.refreshClaudeAccounts(dock: dock(), now: second.addingTimeInterval(59 * 60))
        #expect(await cli.count("quota") == 2)
        await store.refreshClaudeAccounts(dock: dock(), now: second.addingTimeInterval(61 * 60))
        #expect(await cli.count("quota") == 3)
    }

    @Test("One run reads every account, at most every ten minutes, and never two at once")
    func readsSeldom() async throws {
        let cli = FakeCLI(list: list, quota: quota(work: fullWork, client: liveClient))
        let store = makeStore(cli)
        let start = Date()
        await cli.holdQuota()
        let dock = dock()
        let first = Task { await store.refreshClaudeAccounts(dock: dock, now: start) }
        while await !cli.isHolding { await Task.yield() }
        let second = Task { await store.refreshClaudeAccounts(dock: dock, now: start.addingTimeInterval(48 * 3600)) }
        for _ in 0..<200 { await Task.yield() }
        #expect(await cli.count("quota") == 1)
        await cli.releaseQuota()
        await first.value
        await second.value
        await store.refreshClaudeAccounts(dock: dock, now: start.addingTimeInterval(9 * 60))
        #expect(await cli.count("quota") == 1)
        await store.refreshClaudeAccounts(dock: dock, now: start.addingTimeInterval(11 * 60))
        #expect(await cli.count("quota") == 2)
        #expect(await cli.calls.filter { $0[0] == "quota" }.allSatisfy { $0 == ["quota", "--provider", "claude", "--claude-profiles", "--format", "json"] })
    }

    @Test("A refused read waits an hour and a refused Keychain a day; an expired login holds nobody up", arguments: [
        ("loginExpired", 10.0), ("unavailable", 60.0), ("rejected", 60.0), ("accessDenied", 24 * 60.0),
    ])
    func refusalsWaitLonger(state: String, minutes: Double) async throws {
        let refused = #""available":false,"windows":[],"state":"\#(state)""#
        let cli = FakeCLI(list: list, quota: quota(work: fullWork, client: refused))
        let store = makeStore(cli)
        let start = Date()
        await store.refreshClaudeAccounts(dock: dock(), now: start)
        await store.refreshClaudeAccounts(dock: dock(), now: start.addingTimeInterval((minutes - 1) * 60))
        #expect(await cli.count("quota") == 1)
        await store.refreshClaudeAccounts(dock: dock(), now: start.addingTimeInterval((minutes + 1) * 60))
        #expect(await cli.count("quota") == 2)
    }

    @Test("Nothing is read while the dock is off, shows no Claude, or the app itself may not ask")
    func readsOnlyWhenNeeded() async throws {
        let cli = FakeCLI(list: list, quota: quota(work: fullWork, client: liveClient))
        let store = makeStore(cli)
        await store.refreshClaudeAccounts(dock: dock(enabled: false))
        await store.refreshClaudeAccounts(dock: dock(providers: [.codex]))
        for state in [SubscriptionLoadState.notBootstrapped, .dormant, .noCredentials, .transientFailure(retryAt: nil)] {
            store.subscriptionLoadState = state
            await store.refreshClaudeAccounts(dock: dock())
        }
        #expect(await cli.calls.isEmpty)
    }

    @Test("One account, or a CLI without the list, reads no login and leaves the card as it is")
    func oneAccountOrOldCLI() async throws {
        let one = FakeCLI(list: #"{"claudeProfiles":[{"id":"claude-config:01","label":"Default Claude","path":"\#(home)"}],"claudeAccounts":[]}"#)
        let old = FakeCLI(list: "")
        await old.answer("list", .failure(ClaudeAccountsError(exitCode: 1, stderr: "error: unknown option '--format'")))
        for cli in [one, old] {
            let store = makeStore(cli)
            await store.refreshClaudeAccounts(dock: dock())
            #expect(store.capacityDockAccounts(for: .claude).isEmpty)
            #expect(await cli.count("quota") == 0)
        }
    }

    private static let work = #""account":{"id":"aaaa11112222","label":"Work","named":true}"#
    private static let personal = #""account":{"id":"bbbb33334444","label":"Personal","named":true}"#

    private func ownFolder(signedInTo account: String) -> String {
        """
        {"claudeProfiles":[{"id":"claude-config:01","label":"Default Claude","path":"\(home)",\(account)},
          {"id":"claude-config:02","label":"Client","path":"/invented/.claude-client"}],"claudeAccounts":[]}
        """
    }

    private func weeks(_ store: AppStore) -> [String] {
        store.capacityDockAccounts(for: .claude).map {
            "\($0.name) \(CapacityDockGlance.accountWindow("Weekly", in: $0)?.percentLabel ?? "none")"
        }
    }

    @Test("The app's own newer reading reaches its row only once the lists around it name the same login")
    func ownReading() async throws {
        let cli = FakeCLI(list: ownFolder(signedInTo: Self.work), quota: """
        {"claudeProfiles":[{"id":"claude-config:01","available":true,"windows":\(windows(1, 30)),\(Self.work)},
          {"id":"claude-config:02","available":true,"windows":\(windows(1, 6))}]}
        """)
        let store = makeStore(cli)
        await store.refreshClaudeAccounts(dock: dock())
        store.subscription = usage(week: 41, fetchedAt: Date().addingTimeInterval(5))
        try await store.loadClaudeAccounts()
        #expect(weeks(store) == ["Work 30%", "Client 6%"])

        store.ownClaudeLogin?.since = .distantPast
        try await store.loadClaudeAccounts()
        #expect(weeks(store) == ["Work 41%", "Client 6%"])

        store.subscription = usage(week: 88, fetchedAt: Date().addingTimeInterval(6))
        #expect(weeks(store) == ["Work 41%", "Client 6%"])
        await cli.answer("list", .success(ownFolder(signedInTo: Self.personal)))
        try await store.loadClaudeAccounts()
        #expect(weeks(store) == ["Personal none", "Client 6%"])
    }

    @Test("Another login is listed at the next refresh, whatever the wait, and read at once the first time")
    func anotherLogin() async throws {
        let cli = FakeCLI(list: ownFolder(signedInTo: Self.work), quota: """
        {"claudeProfiles":[{"id":"claude-config:01","available":false,"windows":[],"state":"unavailable",\(Self.work)}]}
        """)
        let store = makeStore(cli)
        let start = Date()
        await store.refreshClaudeAccounts(dock: dock(), now: start)
        await store.refreshClaudeAccounts(dock: dock(), now: start.addingTimeInterval(60))
        #expect(await cli.count("quota") == 1)
        await cli.answer("list", .success(ownFolder(signedInTo: Self.personal)))
        await store.refreshClaudeAccounts(dock: dock(), now: start.addingTimeInterval(120))
        #expect(store.claudeAccounts[0].name == "Personal")
        #expect(await cli.count("quota") == 2)
        for (minute, account) in [(3, Self.work), (4, Self.personal), (5, Self.work)] {
            await cli.answer("list", .success(ownFolder(signedInTo: account)))
            await store.refreshClaudeAccounts(dock: dock(), now: start.addingTimeInterval(Double(minute) * 60))
        }
        #expect(await cli.count("quota") == 2)
    }

    @Test("Back to an earlier login, its row shows the last numbers of that login")
    func backToAnEarlierLogin() async throws {
        let cli = FakeCLI(list: ownFolder(signedInTo: Self.personal).replacingOccurrences(of: #""claudeAccounts":[]"#, with: """
        "claudeAccounts":[{"id":"aaaa11112222","label":"Work","lastReading":{"at":"2026-12-20T10:00:00Z","windows":\(windows(1, 30))}}]
        """))
        let store = makeStore(cli)
        try await store.loadClaudeAccounts()
        #expect(weeks(store) == ["Personal none", "Client none", "Work 30%"])
        await cli.answer("list", .success(ownFolder(signedInTo: Self.work)))
        try await store.loadClaudeAccounts()
        #expect(weeks(store) == ["Work 30%", "Client none"])
        #expect(store.claudeAccounts[0].reading?.isCurrent() == false)
    }

    @Test("Another login in one folder does not ask a refused Keychain again")
    func anotherLoginAfterARefusedKeychain() async throws {
        let cli = FakeCLI(list: ownFolder(signedInTo: Self.work), quota: """
        {"claudeProfiles":[{"id":"claude-config:02","available":false,"windows":[],"state":"accessDenied"}]}
        """)
        let store = makeStore(cli)
        let start = Date()
        await store.refreshClaudeAccounts(dock: dock(), now: start)
        await cli.answer("list", .success(ownFolder(signedInTo: Self.personal)))
        await store.refreshClaudeAccounts(dock: dock(), now: start.addingTimeInterval(3600))
        #expect(store.claudeAccounts[0].name == "Personal")
        #expect(await cli.count("quota") == 1)
    }

    @Test("The app's own reading waits again after a time nobody watched the login")
    func unwatchedLogin() async throws {
        let cli = FakeCLI(list: ownFolder(signedInTo: Self.work))
        let store = makeStore(cli)
        try await store.loadClaudeAccounts()
        #expect(store.ownClaudeLogin != nil)
        await store.refreshClaudeAccounts(dock: dock(enabled: false))
        #expect(store.ownClaudeLogin == nil)
        try await store.loadClaudeAccounts()
        #expect(store.ownClaudeLogin != nil)
        await cli.answer("list", .success(ownFolder(signedInTo: Self.work).replacingOccurrences(of: home, with: "/invented/.claude")))
        try await store.loadClaudeAccounts()
        #expect(store.ownClaudeLogin == nil)
    }

    @Test("A remembered account hides only while its folder is read live without a known login")
    func rememberedInAnUnknownFolder() async throws {
        let folders = """
        {"claudeProfiles":[{"id":"claude-config:01","label":"Private","path":"\(home)"},
          {"id":"claude-config:02","label":"Client","path":"/invented/.claude-client"}],
         "claudeAccounts":[{"id":"bbbb33334444","label":"Old team","lastReading":{"at":"2026-12-20T10:00:00Z","windows":[],"folder":"claude-config:01"}}]}
        """
        func names(_ row: String) async -> [String] {
            let store = makeStore(FakeCLI(list: folders, quota: #"{"claudeProfiles":[{"id":"claude-config:01",\#(row)}]}"#))
            await store.refreshClaudeAccounts(dock: dock())
            return store.capacityDockAccounts(for: .claude).map(\.name)
        }
        #expect(await names(#""available":false,"windows":[],"state":"noLogin""#) == ["Private", "Client", "Old team"])
        #expect(await names(#""available":true,"windows":\#(windows(1, 2))"#) == ["Private", "Client"])
    }

    @Test("A login that changed between the list and the answer never shows under the old name")
    func loginChangesDuringTheRead() async throws {
        let cli = FakeCLI(list: ownFolder(signedInTo: Self.work), quota: """
        {"claudeProfiles":[{"id":"claude-config:01","available":true,"windows":\(windows(1, 88)),\(Self.personal)},
          {"id":"claude-config:02","available":true,"windows":\(windows(1, 6))}]}
        """)
        let store = makeStore(cli)
        await store.refreshClaudeAccounts(dock: dock())
        #expect(weeks(store) == ["Work none", "Client 6%"])
    }

    @Test("A refused Keychain is left alone after a restart too, until an account is added")
    func keychainPauseSurvivesARestart() async throws {
        let cli = FakeCLI(list: list, quota: quota(work: fullWork, client: #""available":false,"windows":[],"state":"accessDenied""#))
        let start = Date()
        await makeStore(cli).refreshClaudeAccounts(dock: dock(), now: start)
        let store = makeStore(cli)
        await store.refreshClaudeAccounts(dock: dock(), now: start.addingTimeInterval(23 * 3600))
        #expect(await cli.count("quota") == 1)
        try await store.addClaudeAccount(folder: "/invented/.claude-work")
        await store.refreshClaudeAccounts(dock: dock(), now: start.addingTimeInterval(23 * 3600))
        #expect(await cli.count("quota") == 1)
        await cli.answer("list", .success(list.replacingOccurrences(of: "claude-config:04", with: "claude-config:05")))
        try await store.addClaudeAccount(folder: "/invented/.claude-new")
        await store.refreshClaudeAccounts(dock: dock(), now: start.addingTimeInterval(23 * 3600))
        #expect(await cli.count("quota") == 2)
    }

    @Test("An account added during a read is read at the next chance")
    func addedDuringARead() async throws {
        let cli = FakeCLI(list: list, quota: quota(work: fullWork, client: liveClient))
        let store = makeStore(cli)
        await cli.holdQuota()
        let dock = dock()
        let start = Date()
        let first = Task { await store.refreshClaudeAccounts(dock: dock, now: start) }
        while await !cli.isHolding { await Task.yield() }
        await cli.answer("list", .success(list.replacingOccurrences(of: "claude-config:04", with: "claude-config:05")))
        try await store.addClaudeAccount(folder: "/invented/.claude-new")
        await cli.releaseQuota()
        await first.value
        await store.refreshClaudeAccounts(dock: dock, now: start.addingTimeInterval(60))
        #expect(await cli.count("quota") == 2)
    }

    @Test("An older list that answers last does not undo a newer one")
    func newestListWins() async throws {
        let cli = FakeCLI(list: list)
        let store = makeStore(cli)
        await cli.holdLists()
        let older = Task { try await store.loadClaudeAccounts() }
        while await cli.heldLists < 1 { await Task.yield() }
        await cli.answer("list", .success(list.replacingOccurrences(of: "\"Client\"", with: "\"Studio\"")))
        let newer = Task { try await store.loadClaudeAccounts() }
        while await cli.heldLists < 2 { await Task.yield() }
        await cli.releaseList(1)
        try await newer.value
        await cli.releaseList(0)
        try await older.value
        #expect(store.claudeAccounts[2].name == "Studio")
    }

    @Test("An old share without a reset time is unknown, a current one is not")
    func oldShareWithoutReset() {
        func account(_ minutesAgo: Double) -> ClaudeAccount {
            let at = Date().addingTimeInterval(-minutesAgo * 60)
            return ClaudeAccount(id: "1", name: "Idle", folder: "/invented", accountID: nil,
                reading: .init(plan: nil, windows: [.init(label: "5-hour", percent: 0, resetsAt: nil, fetchedAt: at)], at: at, isLive: true))
        }
        #expect(CapacityDockGlance.accountWindow("5-hour", in: account(5)) != nil)
        #expect(CapacityDockGlance.accountWindow("5-hour", in: account(5 * 24 * 60)) == nil)
    }

    @Test("One account signed in through two folders is one row, the live one")
    func sameAccountTwice() async throws {
        let account = #""account":{"id":"aaaa11112222","label":"account aaaa"}"#
        let twice = """
        {"claudeProfiles":[{"id":"claude-config:01","label":"Private","path":"\(home)"},
          {"id":"claude-config:02","label":"Old copy","path":"/invented/a",\(account)},
          {"id":"claude-config:03","label":"Work","path":"/invented/b",\(account)}],"claudeAccounts":[]}
        """
        let cli = FakeCLI(list: twice, quota: """
        {"claudeProfiles":[{"id":"claude-config:01","available":true,"windows":[]},
          {"id":"claude-config:02","available":false,"windows":[],"state":"loginExpired",\(account)},
          {"id":"claude-config:03","available":true,"windows":\(windows(1, 2)),\(account)}]}
        """)
        let store = makeStore(cli)
        await store.refreshClaudeAccounts(dock: dock())
        #expect(store.capacityDockAccounts(for: .claude).map(\.name) == ["Private", "Work"])
        #expect(store.claudeAccounts.count == 3)
        store.claudeAccounts[1].reading = store.claudeAccounts[2].reading
        store.claudeAccounts[1].reading?.at = Date().addingTimeInterval(-40 * 60)
        #expect(store.capacityDockAccounts(for: .claude).map(\.name) == ["Private", "Work"])
        store.claudeAccounts[2].reading?.at = Date().addingTimeInterval(-20 * 60)
        #expect(store.capacityDockAccounts(for: .claude).map(\.name) == ["Private", "Work"])
    }

    @Test("Another account in the same folder never shows the readings of the one before it")
    func accountChange() async throws {
        let cli = FakeCLI(list: list, quota: quota(work: fullWork, client: liveClient))
        let store = makeStore(cli)
        await store.refreshClaudeAccounts(dock: dock())
        await cli.answer("list", .success(list.replacingOccurrences(of: "aaaa11112222", with: "cccc55556666")))
        try await store.loadClaudeAccounts()
        #expect(store.claudeAccounts[1].reading == nil)
        #expect(store.claudeAccounts[0].reading != nil)
    }

    @Test("Adding and renaming go through the CLI, whose own words reach the person")
    func settingsGoThroughTheCLI() async throws {
        let cli = FakeCLI(list: list)
        let store = makeStore(cli)
        try await store.loadClaudeAccounts()
        try await store.renameClaudeAccount(store.claudeAccounts[0], to: "-Home")
        try await store.renameClaudeAccount(store.claudeAccounts[1], to: "Day job")
        try await store.addClaudeAccount(folder: "/invented/.claude-new")
        #expect(await cli.calls.filter { $0[1] != "list" } == [
            ["claude-accounts", "rename", "--", home, "-Home"],
            ["claude-accounts", "rename", "--", "aaaa11112222", "Day job"],
            ["claude-accounts", "add", "--", "/invented/.claude-new"],
        ])
        await cli.answer("add", .failure(ClaudeAccountsError(exitCode: 1, stderr: "\n  No such folder: /invented/x\n\n")))
        await #expect { try await store.addClaudeAccount(folder: "/invented/x") } throws: {
            $0.localizedDescription == "No such folder: /invented/x"
        }
        #expect(ClaudeAccountsError(exitCode: 1, stderr: "error: unknown option '--format'").errorDescription
            == L("Update the CodeBurn CLI to add and name accounts."))
    }

    @Test("The panel reserves exactly the rows the list draws, and scrolls past four")
    func height() async throws {
        let cli = FakeCLI(list: list, quota: quota(work: fullWork, client: expiredClient))
        let store = makeStore(cli)
        await store.refreshClaudeAccounts(dock: dock())
        store.subscription = usage(week: 41, fetchedAt: Date())
        let accounts = store.capacityDockAccounts(for: .claude)
        #expect(CapacityDockGlance.otherLimits(accounts[1]).map(\.percentLabel) == ["97%", "20%"])
        #expect(accounts.map(CapacityDockGlance.accountHeight) == [31, 44, 31, 31, 31])
        #expect(CapacityDockGlance.accountListHeight(accounts) == 161)
        #expect(CapacityDockGlance.accountListHeight(Array(accounts.prefix(2))) == 83)

        let summary = store.capacityDockQuotaSummary(for: .claude)
        func height(_ accounts: [ClaudeAccount], _ scale: CGFloat) -> CGFloat {
            CapacityDockMetrics.detailHeight(
                quota: summary, provider: .claude, sessionCount: nil, hasToday: false,
                accounts: accounts, tailEdge: .right, scale: scale
            )
        }
        #expect(height(accounts, 1) == CapacityDockGlance.headerHeight + CapacityDockGlance.accountsHeight(accounts))
        #expect(height([], 1) == CapacityDockGlance.headerHeight + CapacityDockGlance.windowsHeight)
        for scale in [0.9, 1, 1.05, 1.2] { #expect(height(accounts, scale) == height(accounts, scale).rounded()) }
    }

    /// With `CODEBURN_LAYOUT_PROOF_DIR` set, writes the card and the settings part as pictures.
    @Test("The card and the settings part draw with a name of forty characters", arguments: [0.9, 1.2])
    func draws(scale: Double) async throws {
        let long = list.replacingOccurrences(of: "\"Private\"", with: "\"\(String(repeating: "Wide name ", count: 4))\"")
        let cli = FakeCLI(list: long, quota: quota(work: fullWork, client: expiredClient))
        let store = makeStore(cli)
        await store.refreshClaudeAccounts(dock: dock())
        store.subscription = usage(week: 41, fetchedAt: Date())

        let (defaults, suite) = TestDefaults.make("CodeBurnMenubarTests.ClaudeAccounts.drawing")
        defer { TestDefaults.forget(suite) }
        defaults.set(scale, forKey: CapacityDockPreferences.scaleKey)
        let model = CapacityDockViewModel(preferences: CapacityDockPreferences.load(defaults: defaults))
        model.hoveredProvider = .claude
        model.detailHeight = CapacityDockMetrics.detailHeight(
            quota: store.capacityDockQuotaSummary(for: .claude), provider: .claude, sessionCount: nil, hasToday: false,
            accounts: store.capacityDockAccounts(for: .claude), tailEdge: .right, scale: model.detailScale
        )
        let card = CapacityDockDetailView(model: model, quota: store.capacityDockQuotaSummary, onConnect: { _ in }).environment(store)
        try draw(card, size: CGSize(width: model.detailWidth, height: model.detailHeight), name: "claude-card-\(scale)")
        let settings = Form { Section(L("Capacity Dock")) { ClaudeAccountsSettings() } }.formStyle(.grouped).environment(store)
        try draw(settings, size: CGSize(width: 520, height: 420), name: "claude-accounts-settings")
    }

    private func draw(_ view: some View, size: CGSize, name: String) throws {
        let hosting = NSHostingView(rootView: view)
        hosting.frame = CGRect(origin: .zero, size: size)
        let window = NSWindow(contentRect: hosting.frame, styleMask: [.borderless], backing: .buffered, defer: false)
        window.contentView = hosting
        hosting.layoutSubtreeIfNeeded()
        let bitmap = try #require(hosting.bitmapImageRepForCachingDisplay(in: hosting.bounds))
        hosting.cacheDisplay(in: hosting.bounds, to: bitmap)
        guard let directory = ProcessInfo.processInfo.environment["CODEBURN_LAYOUT_PROOF_DIR"] else { return }
        let png = try #require(bitmap.representation(using: .png, properties: [:]))
        try png.write(to: URL(fileURLWithPath: directory).appendingPathComponent("\(name).png"))
    }

    private func usage(week: Double, fetchedAt: Date) -> SubscriptionUsage {
        SubscriptionUsage(
            tier: .pro, rawTier: "pro",
            fiveHourPercent: 23, fiveHourResetsAt: fetchedAt.addingTimeInterval(7200),
            sevenDayPercent: week, sevenDayResetsAt: fetchedAt.addingTimeInterval(3 * 86400),
            sevenDayOpusPercent: nil, sevenDayOpusResetsAt: nil,
            sevenDaySonnetPercent: nil, sevenDaySonnetResetsAt: nil, scopedWeekly: [],
            fetchedAt: fetchedAt
        )
    }
}
