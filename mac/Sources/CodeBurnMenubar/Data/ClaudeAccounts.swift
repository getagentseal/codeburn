import Foundation

/// One Claude account as `codeburn claude-accounts` knows it: a config folder,
/// or an account read before that no folder is signed in to now.
struct ClaudeAccount: Identifiable, Equatable, Sendable {
    struct Reading: Equatable, Sendable {
        /// Past the read interval with room for a slow read, so a reading that is due
        /// again any moment does not flicker between current and old.
        static let currentFor: TimeInterval = 15 * 60

        var plan: String?
        var windows: [QuotaSummary.Window]
        var at: Date
        var isLive: Bool

        func isCurrent(at now: Date = Date()) -> Bool {
            isLive && now.timeIntervalSince(at) <= Self.currentFor
        }
    }

    let id: String
    let name: String
    let folder: String?
    /// The login this row stands for: a reading of any other one is never shown in it.
    let accountID: String?
    var reading: Reading?
    var isSignedOut = false
    /// Where a remembered account was last read.
    var lastFolderID: String?

    /// What `codeburn claude-accounts rename` takes for this account.
    var renameTarget: String { accountID ?? folder ?? id }
}

/// The part of the CLI's JSON that `claude-accounts list` and `quota` share.
struct ClaudeAccountsReport: Decodable {
    struct Window: Decodable {
        let label: String
        let usedPct: Double
        let resetsAt: String?
    }

    struct StoredReading: Decodable {
        let at: String
        let plan: String?
        let windows: [Window]
        let folder: String?
    }

    struct Account: Decodable {
        let id: String
        let label: String
        let named: Bool?
    }

    struct Row: Decodable {
        let id: String
        let label: String?
        let path: String?
        let available: Bool?
        let plan: String?
        let windows: [Window]?
        let state: String?
        let lastReading: StoredReading?
        let account: Account?
    }

    let providers: [Row]?
    let claudeProfiles: [Row]?
    let claudeAccounts: [Row]?

    /// The accounts of a `claude-accounts list` answer, in its order, each with the
    /// reading already held for it.
    func accounts(keeping previous: [ClaudeAccount]) -> [ClaudeAccount] {
        let folders = (claudeProfiles ?? []).compactMap { row -> ClaudeAccount? in
            guard let label = row.label, let path = row.path else { return nil }
            let held = previous.first { $0.id == row.id && $0.accountID == row.account?.id }
            let sameLogin = previous.first { $0.accountID != nil && $0.accountID == row.account?.id && $0.reading != nil }
            return ClaudeAccount(
                id: row.id,
                name: row.account?.named == true ? row.account?.label ?? label : label,
                folder: path,
                accountID: row.account?.id,
                reading: held?.reading ?? sameLogin?.reading,
                isSignedOut: held?.isSignedOut ?? false
            )
        }
        let remembered = (claudeAccounts ?? []).compactMap { row -> ClaudeAccount? in
            guard let label = row.label else { return nil }
            return ClaudeAccount(
                id: row.id, name: label, folder: nil, accountID: row.id,
                reading: row.lastReading.flatMap(Self.reading), lastFolderID: row.lastReading?.folder
            )
        }
        return folders + remembered
    }

    /// The accounts with what a `quota --claude-profiles` answer says about them.
    func applied(to accounts: [ClaudeAccount], at now: Date) -> [ClaudeAccount] {
        accounts.map { account in
            guard account.folder != nil else { return account }
            var account = account
            guard let row = row(for: account, first: accounts.first), row.windows != nil else {
                account.reading?.isLive = false
                return account
            }
            // Another login since the list: the next list gives the row its name.
            guard row.account?.id == account.accountID else {
                account.reading = nil
                return account
            }
            account.isSignedOut = row.state == "noLogin"
            if row.available == true {
                account.reading = .init(plan: row.plan, windows: Self.windows(row.windows ?? [], at: now), at: now, isLive: true)
            } else if account.isSignedOut {
                account.reading = nil
            } else if let last = row.lastReading.flatMap(Self.reading) {
                account.reading = last
            } else {
                account.reading?.isLive = false
            }
            return account
        }
    }

    /// How long to leave the accounts alone after this answer.
    var pause: TimeInterval {
        let refused = readRows.filter { $0.available != true && !["noLogin", "loginExpired"].contains($0.state) }
        if refused.contains(where: { $0.state == "accessDenied" }) { return ClaudeAccountsPause.keychainRefused }
        return refused.isEmpty ? ClaudeAccountsPause.betweenReads : ClaudeAccountsPause.refused
    }

    private var claudeRow: Row? { providers?.first { $0.id == "claude" } }

    private var readRows: [Row] { claudeProfiles ?? [claudeRow].compactMap { $0 } }

    /// With one folder on disk the CLI lists no profiles, and its Claude row is the first folder's.
    private func row(for account: ClaudeAccount, first: ClaudeAccount?) -> Row? {
        claudeProfiles?.first { $0.id == account.id } ?? (account.id == first?.id ? claudeRow : nil)
    }

    private static func reading(_ stored: StoredReading) -> ClaudeAccount.Reading? {
        guard let at = ClaudeSubscriptionService.parseDate(stored.at) else { return nil }
        return .init(plan: stored.plan, windows: windows(stored.windows, at: at), at: at, isLive: false)
    }

    private static func windows(_ windows: [Window], at: Date) -> [QuotaSummary.Window] {
        windows.map {
            .init(
                label: $0.label,
                percent: $0.usedPct / 100,
                resetsAt: ClaudeSubscriptionService.parseDate($0.resetsAt),
                fetchedAt: at
            )
        }
    }
}

enum ClaudeAccountsPause {
    static let betweenReads: TimeInterval = 10 * 60
    static let refused: TimeInterval = 60 * 60
    static let keychainRefused: TimeInterval = 24 * 60 * 60
}

struct ClaudeAccountsError: LocalizedError {
    let errorDescription: String?

    init(exitCode: Int32, stderr: String) {
        let message = CodeburnCLI.explainedFailure(code: exitCode, stderr: stderr)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        errorDescription = message.contains("unknown option") || message.contains("unknown command")
            ? L("Update the CodeBurn CLI to add and name accounts.")
            : message
    }
}

enum ClaudeAccountsCLI {
    @Sendable static func run(_ arguments: [String]) async throws -> Data {
        let process = CodeburnCLI.makeProcess(subcommand: arguments, qualityOfService: .utility)
        let result = try await DataClient.runProcess(process, timeoutSeconds: 120, label: "claude accounts")
        guard result.exitCode == 0 else {
            throw ClaudeAccountsError(exitCode: result.exitCode, stderr: result.stderr)
        }
        return result.stdout
    }
}

extension AppStore {
    static let claudeAccountsKeychainPauseKey = "CodeBurnClaudeAccountsKeychainPause"

    /// Lists the accounts without reading a login.
    func loadClaudeAccounts() async throws {
        claudeAccountsLoad += 1
        let load = claudeAccountsLoad
        let own = ownClaudeReading
        let data = try await claudeAccountsCommand(["claude-accounts", "list", "--format", "json"])
        let report = try JSONDecoder().decode(ClaudeAccountsReport.self, from: data)
        guard load == claudeAccountsLoad else { return }

        var accounts = report.accounts(keeping: claudeAccounts)
        if let index = accounts.firstIndex(where: { $0.folder == Self.ownClaudeFolder }) {
            let login = accounts[index].accountID
            if ownClaudeLogin?.accountID != login { ownClaudeLogin = login.map { ($0, Date()) } }
            if let own, let since = ownClaudeLogin?.since,
               own.at > since.addingTimeInterval(ClaudeCredentialStore.inMemoryTTL),
               own.at > accounts[index].reading?.at ?? .distantPast {
                accounts[index].reading = own
            }
        } else {
            ownClaudeLogin = nil
        }
        claudeAccounts = accounts
        noteNewAccounts()
    }

    /// A folder or a login never listed before is due at once. Only a new folder ends the wait after a
    /// refused Keychain, or every other login would ask for it again.
    private func noteNewAccounts() {
        let known = claudeLoginsSeen
        for account in claudeAccounts where account.folder != nil {
            claudeLoginsSeen[account.id, default: []].insert(account.accountID)
        }
        guard !known.isEmpty, claudeLoginsSeen != known else { return }
        nextClaudeAccountsReadAt = .distantPast
        if claudeLoginsSeen.count > known.count {
            claudeAccountsDefaults.removeObject(forKey: Self.claudeAccountsKeychainPauseKey)
        }
    }

    func addClaudeAccount(folder: String) async throws {
        _ = try await claudeAccountsCommand(["claude-accounts", "add", "--", folder])
        try await loadClaudeAccounts()
    }

    func renameClaudeAccount(_ account: ClaudeAccount, to name: String) async throws {
        _ = try await claudeAccountsCommand(["claude-accounts", "rename", "--", account.renameTarget, name])
        try await loadClaudeAccounts()
    }

    /// Lists the accounts, and reads them all in one CLI run, seldom and only while the dock can show them.
    func refreshClaudeAccounts(
        dock: CapacityDockPreferences.Snapshot = CapacityDockPreferences.load(),
        now: Date = Date()
    ) async {
        guard dock.isEnabled, dock.selectedProviders.contains(.claude), claudeAccountsMayBeRead else {
            // Unwatched, the login may change and change back.
            ownClaudeLogin = nil
            return
        }
        guard !claudeAccountsReadInFlight, claudeAccounts.count > 1 || now >= nextClaudeAccountsReadAt else { return }
        claudeAccountsReadInFlight = true
        defer { claudeAccountsReadInFlight = false }

        let isListed = (try? await loadClaudeAccounts()) != nil
        let keychainPause = claudeAccountsDefaults.object(forKey: Self.claudeAccountsKeychainPauseKey) as? Date
        guard now >= max(nextClaudeAccountsReadAt, keychainPause ?? .distantPast) else { return }
        let usualWait = now.addingTimeInterval(ClaudeAccountsPause.betweenReads)
        nextClaudeAccountsReadAt = usualWait
        guard isListed, capacityDockAccounts(for: .claude).count > 1 else { return }

        let data = try? await claudeAccountsCommand(["quota", "--provider", "claude", "--claude-profiles", "--format", "json"])
        let report = data.flatMap { try? JSONDecoder().decode(ClaudeAccountsReport.self, from: $0) }
        if let report {
            claudeAccounts = report.applied(to: claudeAccounts, at: Date())
        } else {
            for index in claudeAccounts.indices { claudeAccounts[index].reading?.isLive = false }
        }
        // An account added during the run was not in it, and is due at once.
        guard nextClaudeAccountsReadAt == usualWait else { return }
        let pause = report?.pause ?? ClaudeAccountsPause.refused
        nextClaudeAccountsReadAt = now.addingTimeInterval(pause)
        if pause == ClaudeAccountsPause.keychainRefused {
            claudeAccountsDefaults.set(nextClaudeAccountsReadAt, forKey: Self.claudeAccountsKeychainPauseKey)
        }
    }

    /// The rows of the Claude card, or none while fewer than two accounts are known.
    func capacityDockAccounts(for provider: CapacityDockProvider) -> [ClaudeAccount] {
        guard provider.legacyFilter == .claude else { return [] }
        var shown: [ClaudeAccount] = []
        for account in claudeAccounts {
            // A folder read without a known login may be showing the account last read there.
            if account.folder == nil, shown.contains(where: {
                $0.id == account.lastFolderID && $0.accountID == nil && $0.reading?.isLive == true
            }) { continue }
            guard let id = account.accountID, let twin = shown.firstIndex(where: { $0.accountID == id }) else {
                shown.append(account)
                continue
            }
            if account.reading?.at ?? .distantPast > shown[twin].reading?.at ?? .distantPast { shown[twin] = account }
        }
        return shown.count > 1 ? shown : []
    }

    private static var ownClaudeFolder: String {
        (NSHomeDirectory() as NSString).appendingPathComponent(".claude")
    }

    /// The app reads `~/.claude` itself and far more often, so its row can agree with the ring. The reading
    /// does not say whose it is, and the app keeps a login for a few minutes after another one replaced it:
    /// it counts only when the lists before and after it name the same login.
    private var ownClaudeReading: ClaudeAccount.Reading? {
        guard let fetchedAt = subscription?.fetchedAt, let quota = quotaSummary(for: .claude) else { return nil }
        return .init(
            plan: quota.planLabel,
            windows: quota.details,
            at: fetchedAt,
            isLive: [.connected, .stale, .loading].contains(quota.connection)
        )
    }

    /// Reading starts once the person connected Claude, and shares the wait after a rate limit.
    private var claudeAccountsMayBeRead: Bool {
        switch subscriptionLoadState {
        case .loaded, .terminalFailure: true
        default: false
        }
    }
}
