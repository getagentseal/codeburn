import Foundation
import Security
import SQLite3
import XCTest
@testable import CodeBurnMenubar

/// Fixture-driven coverage for CodeBurn's native Cursor quota adapter. Tests
/// use a synthetic JWT and temporary SQLite database; they never inspect the
/// operator's Cursor session or Keychain.
@MainActor
final class CursorQuotaTests: XCTestCase {
    private final class RequestRecorder: @unchecked Sendable {
        private(set) var requests: [URLRequest] = []
        func record(_ request: URLRequest) { requests.append(request) }
    }

    /// Counts keychain reads through the `read` seam from a @Sendable dep.
    private final class KeychainReadRecorder: @unchecked Sendable {
        private let lock = NSLock()
        private var stored: String?
        private var readCount = 0

        init(token: String?) { stored = token }

        var calls: Int { lock.withLock { readCount } }

        func read() -> String? {
            lock.withLock {
                readCount += 1
                return stored
            }
        }
    }

    /// Lets a @Sendable seam carry a test UserDefaults suite into the
    /// detached store read.
    private struct DefaultsBox: @unchecked Sendable {
        let defaults: UserDefaults
    }

    nonisolated private static let successBody = """
    {
      "billingCycleStart": "2026-08-01T00:00:00Z",
      "billingCycleEnd": "2026-09-01T00:00:00Z",
      "membershipType": "pro",
      "individualUsage": {
        "plan": {
          "enabled": true,
          "used": 850,
          "limit": 2000,
          "remaining": 1150,
          "autoPercentUsed": 20,
          "apiPercentUsed": 65,
          "totalPercentUsed": 42.5
        }
      }
    }
    """

    func testSafeStorageOnlyTriesLegacyAccountAfterAMiss() {
        let missing = Int32(UInt8(truncatingIfNeeded: errSecItemNotFound))
        let refusals = [errSecUserCanceled, errSecAuthFailed, errSecInteractionNotAllowed, errSecInteractionRequired]
        var cases: [(Int32, String, String?, [String])] = [
            (0, "current", "current", ["Cursor Key"]),
            (0, "", "legacy", ["Cursor Key", "Cursor"]),
            (missing, "", "legacy", ["Cursor Key", "Cursor"]),
            (1, "", nil, ["Cursor Key"]),
        ]
        for refusal in refusals {
            cases.append((Int32(UInt8(truncatingIfNeeded: refusal)), "", nil, ["Cursor Key"]))
        }
        for (status, output, expected, accounts) in cases {
            var reads: [String] = []
            let password = CursorSafeStorage.readPassword { account in
                reads.append(account)
                return account == "Cursor Key" ? .init(status: status, output: output) : .password("legacy")
            }
            XCTAssertEqual(password, expected)
            XCTAssertEqual(reads, accounts)
        }
        XCTAssertNil(CursorSafeStorage.readPassword { _ in .missing })
    }

    func testLocalCursorDatabaseIsReadWithoutWritingACodeBurnCredential() throws {
        let root = FileManager.default.temporaryDirectory
            .appendingPathComponent("codeburn-cursor-auth-\(UUID().uuidString)", isDirectory: true)
        let databaseURL = root.appendingPathComponent("state.vscdb")
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }

        let token = Self.syntheticJWT()
        try Self.writeCursorDatabase(at: databaseURL, token: token)
        try FileManager.default.setAttributes([.posixPermissions: 0o444], ofItemAtPath: databaseURL.path)

        let loaded = try CursorAppSessionStore(databaseURL: databaseURL).loadAccessToken()

        XCTAssertEqual(loaded, token)
    }

    func testExistingCursorAppSessionConnectsAndMapsMonthlyQuota() async throws {
        let recorder = RequestRecorder()
        let token = Self.syntheticJWT()
        let deps = CursorSubscriptionService.Deps(
            loadAccessToken: { token },
            loadCLIAccessToken: { _, _ in nil },
            fetch: { request in
                recorder.record(request)
                return (
                    Data(Self.successBody.utf8),
                    Self.httpResponse(request, status: 200)
                )
            }
        )

        let summary = try await CursorSubscriptionService.refresh(deps: deps)

        XCTAssertEqual(summary.connection, .connected)
        XCTAssertEqual(summary.providerFilter, .cursor)
        XCTAssertEqual(summary.primary?.label, "Monthly")
        XCTAssertEqual(summary.primary?.percent ?? -1, 0.425, accuracy: 0.0001)
        XCTAssertEqual(summary.details.map(\.label), ["Monthly", "Auto", "API"])
        XCTAssertEqual(summary.details.map(\.percent), [0.425, 0.2, 0.65])
        XCTAssertEqual(summary.planLabel, "Pro")
        XCTAssertEqual(summary.footerLines, ["Source: Cursor app"])
        XCTAssertEqual(recorder.requests.count, 1)
        XCTAssertEqual(recorder.requests[0].url?.absoluteString, "https://cursor.com/api/usage-summary")
        XCTAssertEqual(recorder.requests[0].httpMethod, "GET")
        XCTAssertNil(recorder.requests[0].value(forHTTPHeaderField: "Authorization"))
        XCTAssertTrue(
            recorder.requests[0].value(forHTTPHeaderField: "Cookie")?
                .hasPrefix("WorkosCursorSessionToken=user_123%3A%3A") == true
        )
    }

    func testMissingOrExpiredCursorSessionIsTerminal() async throws {
        let missing = CursorSubscriptionService.Deps(
            loadAccessToken: { nil },
            loadCLIAccessToken: { _, _ in nil },
            fetch: { request in
                XCTFail("Network must not run without a Cursor app session")
                return (Data(), Self.httpResponse(request, status: 500))
            }
        )
        await assertFetchError(.noCredentials, deps: missing)

        let expired = CursorSubscriptionService.Deps(
            loadAccessToken: { Self.syntheticJWT(expiresAt: Date(timeIntervalSinceNow: -60)) },
            loadCLIAccessToken: { _, _ in nil },
            fetch: { request in
                XCTFail("Network must not run with an expired Cursor app session")
                return (Data(), Self.httpResponse(request, status: 500))
            }
        )
        await assertFetchError(.expiredSession, deps: expired)
    }

    func testCursorSafeStorageV10UnlocksToTheJWT() throws {
        let stored = "cursor-safe-storage:v1:djEwaLx01xXA5BrTaEen3asJGsszpUzl3kjapkdjjClgeE4="
        XCTAssertEqual(
            CursorSafeStorage.decrypt(stored, password: "cursor-key-not-a-secret"),
            "header.payload.signature"
        )
        XCTAssertNil(CursorSafeStorage.decrypt(stored, password: "wrong-password"))
        XCTAssertEqual(try CursorSafeStorage.unlock("plain.jwt.token", allowPrompt: false), "plain.jwt.token")
    }

    func testBackgroundRefreshNeverAsksTheKeychainWithoutConsent() {
        let (defaults, suiteName) = TestDefaults.make("CodeBurnMenubarTests.CursorQuota.\(#function)")
        defer { TestDefaults.forget(suiteName) }
        let stored = "cursor-safe-storage:v1:djEwaLx01xXA5BrTaEen3asJGsszpUzl3kjapkdjjClgeE4="
        XCTAssertThrowsError(try CursorSafeStorage.unlock(stored, allowPrompt: false, defaults: defaults)) { error in
            XCTAssertEqual(error as? CursorSubscriptionService.FetchError, .safeStorageLocked)
        }
    }

    /// The gate never reaches the keychain read without consent; one granted
    /// user-initiated read is remembered, and its token is reused by every
    /// background refresh until it expires.
    func testCLIKeychainReadNeedsAUserGestureAndKeepsTheGrantedToken() throws {
        let (defaults, suiteName) = TestDefaults.make("CodeBurnMenubarTests.CursorQuota.\(#function)")
        defer { TestDefaults.forget(suiteName) }
        CursorCLISession.forget(defaults: defaults)

        var stored: String? = Self.syntheticJWT()
        var readCalls = 0
        let read: () -> String? = {
            readCalls += 1
            return stored
        }

        // No consent: not connected, and the keychain is never touched.
        XCTAssertNil(CursorCLISession.loadToken(allowPrompt: false, defaults: defaults, read: read))
        XCTAssertEqual(readCalls, 0)
        XCTAssertFalse(defaults.bool(forKey: CursorCLISession.consentKey))

        // A user-initiated read primes the gate and remembers the consent.
        let granted = try XCTUnwrap(CursorCLISession.loadToken(allowPrompt: true, defaults: defaults, read: read))
        XCTAssertEqual(readCalls, 1)
        XCTAssertTrue(defaults.bool(forKey: CursorCLISession.consentKey))

        // Every background refresh reuses the granted token: one keychain call.
        for _ in 0..<5 {
            XCTAssertEqual(CursorCLISession.loadToken(allowPrompt: false, defaults: defaults, read: read), granted)
        }
        XCTAssertEqual(readCalls, 1)

        // The quota request needs more than a minute of lifetime, so a token
        // inside that margin counts as spent and is read again.
        let insideMargin = Date(timeIntervalSinceNow: 3_600 - 30)
        XCTAssertEqual(CursorCLISession.loadToken(allowPrompt: false, defaults: defaults, now: insideMargin, read: read), granted)
        XCTAssertEqual(readCalls, 2)

        let afterExpiry = Date(timeIntervalSinceNow: 3_600 + 61)
        XCTAssertEqual(CursorCLISession.loadToken(allowPrompt: false, defaults: defaults, now: afterExpiry, read: read), granted)
        XCTAssertEqual(readCalls, 3)

        // A refused or empty read drops the consent and the cached token.
        stored = nil
        XCTAssertNil(CursorCLISession.loadToken(allowPrompt: false, defaults: defaults, now: afterExpiry, read: read))
        XCTAssertFalse(defaults.bool(forKey: CursorCLISession.consentKey))
        XCTAssertNil(CursorCLISession.loadToken(allowPrompt: false, defaults: defaults, now: afterExpiry, read: read))
        XCTAssertEqual(readCalls, 4)

        // An explicit disconnect forgets the token as well as the consent.
        stored = Self.syntheticJWT()
        _ = CursorCLISession.loadToken(allowPrompt: true, defaults: defaults, read: read)
        XCTAssertEqual(readCalls, 5)
        CursorCLISession.forget(defaults: defaults)
        XCTAssertNil(CursorCLISession.loadToken(allowPrompt: false, defaults: defaults, read: read))
        XCTAssertEqual(readCalls, 5)
    }

    /// The lookup names the service, not just the account: cursor-agent keeps
    /// a refresh token under the same account `cursor-user`.
    func testKeychainLookupNamesTheAccessTokenService() {
        XCTAssertEqual(CursorCLISession.keychainArguments, [
            "find-generic-password", "-s", "cursor-access-token", "-a", "cursor-user", "-w"
        ])
    }

    /// A keychain read that stays open until the test releases it.
    private final class HeldRead: @unchecked Sendable {
        let entered = DispatchSemaphore(value: 0)
        let release = DispatchSemaphore(value: 0)
        let answer: String?

        init(answer: String?) { self.answer = answer }

        func read() -> String? {
            entered.signal()
            release.wait()
            return answer
        }
    }

    private final class Box<Value>: @unchecked Sendable {
        var value: Value
        init(_ value: Value) { self.value = value }
    }

    /// Starts a user-initiated CLI read on a background thread and returns
    /// once it is inside the keychain call. The returned closure releases the
    /// read and hands back what it returned.
    private func startHeldCLIRead(_ held: HeldRead, defaults: UserDefaults) -> () -> String? {
        let box = DefaultsBox(defaults: defaults)
        let result = Box<String?>(nil)
        let done = DispatchSemaphore(value: 0)
        DispatchQueue.global().async {
            result.value = CursorCLISession.loadToken(allowPrompt: true, defaults: box.defaults, read: held.read)
            done.signal()
        }
        XCTAssertEqual(held.entered.wait(timeout: .now() + 5), .success)
        return {
            held.release.signal()
            XCTAssertEqual(done.wait(timeout: .now() + 5), .success)
            return result.value
        }
    }

    nonisolated private static func waitOffMain(_ semaphore: DispatchSemaphore) async -> Bool {
        await withCheckedContinuation { continuation in
            DispatchQueue.global().async {
                continuation.resume(returning: semaphore.wait(timeout: .now() + 5) == .success)
            }
        }
    }

    private func assertNothingHeld(_ defaults: UserDefaults, file: StaticString = #filePath, line: UInt = #line) {
        XCTAssertFalse(defaults.bool(forKey: CursorCLISession.consentKey), file: file, line: line)
        XCTAssertNil(CursorCLISession.loadToken(allowPrompt: false, defaults: defaults) {
            XCTFail("no keychain read without consent", file: file, line: line)
            return nil
        }, file: file, line: line)
    }

    func testCLIReadThatFinishesAfterDisconnectStoresNothing() {
        let (defaults, suiteName) = TestDefaults.make("CodeBurnMenubarTests.CursorQuota.\(#function)")
        defer { TestDefaults.forget(suiteName) }
        CursorCLISession.forget(defaults: defaults)

        let granted = startHeldCLIRead(HeldRead(answer: Self.syntheticJWT()), defaults: defaults)
        CursorCLISession.forget(defaults: defaults)
        XCTAssertNil(granted())
        assertNothingHeld(defaults)

        let refused = startHeldCLIRead(HeldRead(answer: nil), defaults: defaults)
        CursorCLISession.forget(defaults: defaults)
        XCTAssertNil(refused())
        assertNothingHeld(defaults)
    }

    func testEveryCLIReadPendingAtDisconnectStoresNothing() {
        let (defaults, suiteName) = TestDefaults.make("CodeBurnMenubarTests.CursorQuota.\(#function)")
        defer { TestDefaults.forget(suiteName) }
        CursorCLISession.forget(defaults: defaults)

        let first = startHeldCLIRead(HeldRead(answer: Self.syntheticJWT()), defaults: defaults)
        let second = startHeldCLIRead(HeldRead(answer: Self.syntheticJWT(expiresAt: Date(timeIntervalSinceNow: 7_200))), defaults: defaults)
        CursorCLISession.forget(defaults: defaults)
        XCTAssertNil(second())
        XCTAssertNil(first())
        assertNothingHeld(defaults)
    }

    /// Disconnect then connect again while a read from before the disconnect
    /// is still open: the old read neither replaces nor drops the new grant.
    func testCLIReadFromBeforeADisconnectNeverAnswersForTheNextConnect() throws {
        let (defaults, suiteName) = TestDefaults.make("CodeBurnMenubarTests.CursorQuota.\(#function)")
        defer { TestDefaults.forget(suiteName) }
        CursorCLISession.forget(defaults: defaults)
        let newToken = Self.syntheticJWT(expiresAt: Date(timeIntervalSinceNow: 7_200))

        for oldAnswer in [Self.syntheticJWT(), nil] {
            let old = startHeldCLIRead(HeldRead(answer: oldAnswer), defaults: defaults)
            CursorCLISession.forget(defaults: defaults)
            XCTAssertEqual(CursorCLISession.loadToken(allowPrompt: true, defaults: defaults) { newToken }, newToken)

            XCTAssertNil(old())
            XCTAssertTrue(defaults.bool(forKey: CursorCLISession.consentKey))
            XCTAssertEqual(CursorCLISession.loadToken(allowPrompt: false, defaults: defaults) {
                XCTFail("the new grant is still cached")
                return nil
            }, newToken)
            CursorCLISession.forget(defaults: defaults)
        }
    }

    func testCLIRefreshPendingAtDisconnectSendsNoRequest() async throws {
        let (defaults, suiteName) = TestDefaults.make("CodeBurnMenubarTests.CursorQuota.\(#function)")
        defer { TestDefaults.forget(suiteName) }
        CursorCLISession.forget(defaults: defaults)
        let box = DefaultsBox(defaults: defaults)
        let held = HeldRead(answer: Self.syntheticJWT())
        let recorder = RequestRecorder()
        let deps = CursorSubscriptionService.Deps(
            loadAccessToken: { nil },
            loadCLIAccessToken: { allowPrompt, since in
                CursorCLISession.loadToken(allowPrompt: allowPrompt, since: since, defaults: box.defaults, read: held.read)
            },
            fetch: { request in
                recorder.record(request)
                return (Data(Self.successBody.utf8), Self.httpResponse(request, status: 200))
            }
        )

        let refresh = Task { @MainActor in
            try await CapacityDockProviderRefreshInteraction.userInitiated {
                try await CursorSubscriptionService.refresh(deps: deps)
            }
        }
        let entered = await Self.waitOffMain(held.entered)
        XCTAssertTrue(entered)
        CursorCLISession.forget(defaults: defaults)
        held.release.signal()

        do {
            _ = try await refresh.value
            XCTFail("a read from before the disconnect must not connect")
        } catch {
            XCTAssertEqual(error as? CursorSubscriptionService.FetchError, .noCredentials)
        }
        XCTAssertTrue(recorder.requests.isEmpty)
        assertNothingHeld(defaults)
    }

    /// The read finished before the disconnect, but the refresh resumes on the
    /// main actor after it: the token still never reaches a request.
    func testCLIRefreshResumingAfterDisconnectSendsNoRequest() async throws {
        let (defaults, suiteName) = TestDefaults.make("CodeBurnMenubarTests.CursorQuota.\(#function)")
        defer { TestDefaults.forget(suiteName) }
        CursorCLISession.forget(defaults: defaults)
        let box = DefaultsBox(defaults: defaults)
        let token = Self.syntheticJWT()
        let returned = DispatchSemaphore(value: 0)
        let proceed = DispatchSemaphore(value: 0)
        let recorder = RequestRecorder()
        let deps = CursorSubscriptionService.Deps(
            loadAccessToken: { nil },
            loadCLIAccessToken: { allowPrompt, since in
                let loaded = CursorCLISession.loadToken(allowPrompt: allowPrompt, since: since, defaults: box.defaults) { token }
                returned.signal()
                proceed.wait()
                return loaded
            },
            fetch: { request in
                recorder.record(request)
                return (Data(Self.successBody.utf8), Self.httpResponse(request, status: 200))
            }
        )

        let refresh = Task { @MainActor in
            try await CapacityDockProviderRefreshInteraction.userInitiated {
                try await CursorSubscriptionService.refresh(deps: deps)
            }
        }
        let didReturn = await Self.waitOffMain(returned)
        XCTAssertTrue(didReturn)
        CursorCLISession.forget(defaults: defaults)
        proceed.signal()

        do {
            _ = try await refresh.value
            XCTFail("a token read before the disconnect must not be used after it")
        } catch {
            XCTAssertEqual(error as? CursorSubscriptionService.FetchError, .noCredentials)
        }
        XCTAssertTrue(recorder.requests.isEmpty)
        assertNothingHeld(defaults)
    }

    /// A Retry that is still reading the app database when the user
    /// disconnects never goes on to read the CLI keychain item.
    func testCLIRefreshStartedBeforeDisconnectNeverReadsAfterIt() async throws {
        let (defaults, suiteName) = TestDefaults.make("CodeBurnMenubarTests.CursorQuota.\(#function)")
        defer { TestDefaults.forget(suiteName) }
        CursorCLISession.forget(defaults: defaults)
        let box = DefaultsBox(defaults: defaults)
        let appDatabase = HeldRead(answer: nil)
        let recorder = RequestRecorder()
        let deps = CursorSubscriptionService.Deps(
            loadAccessToken: { appDatabase.read() },
            loadCLIAccessToken: { allowPrompt, since in
                CursorCLISession.loadToken(allowPrompt: allowPrompt, since: since, defaults: box.defaults) {
                    XCTFail("no keychain read after the disconnect")
                    return Self.syntheticJWT()
                }
            },
            fetch: { request in
                recorder.record(request)
                return (Data(Self.successBody.utf8), Self.httpResponse(request, status: 200))
            }
        )

        let refresh = Task { @MainActor in
            try await CapacityDockProviderRefreshInteraction.userInitiated {
                try await CursorSubscriptionService.refresh(deps: deps)
            }
        }
        let entered = await Self.waitOffMain(appDatabase.entered)
        XCTAssertTrue(entered)
        CursorCLISession.forget(defaults: defaults)
        appDatabase.release.signal()

        do {
            _ = try await refresh.value
            XCTFail("a refresh from before the disconnect must not connect")
        } catch {
            XCTAssertEqual(error as? CursorSubscriptionService.FetchError, .noCredentials)
        }
        XCTAssertTrue(recorder.requests.isEmpty)
        assertNothingHeld(defaults)
    }

    func testSafeStorageReadThatFinishesAfterDisconnectStoresNothing() {
        let (defaults, suiteName) = TestDefaults.make("CodeBurnMenubarTests.CursorQuota.\(#function)")
        defer { TestDefaults.forget(suiteName) }
        CursorSafeStorage.forget(defaults: defaults)
        defaults.set(true, forKey: CursorSafeStorage.consentKey)
        let stored = "cursor-safe-storage:v1:djEwaLx01xXA5BrTaEen3asJGsszpUzl3kjapkdjjClgeE4="
        let held = HeldRead(answer: "cursor-key-not-a-secret")
        let box = DefaultsBox(defaults: defaults)
        let opened = Box<String?>(nil)
        let done = DispatchSemaphore(value: 0)
        DispatchQueue.global().async {
            opened.value = try? CursorSafeStorage.unlock(stored, allowPrompt: false, defaults: box.defaults, keychain: held.read)
            done.signal()
        }
        XCTAssertEqual(held.entered.wait(timeout: .now() + 5), .success)
        CursorSafeStorage.forget(defaults: defaults)
        held.release.signal()
        XCTAssertEqual(done.wait(timeout: .now() + 5), .success)

        XCTAssertNil(opened.value)
        XCTAssertFalse(defaults.bool(forKey: CursorSafeStorage.consentKey))
        XCTAssertThrowsError(try CursorSafeStorage.unlock(stored, allowPrompt: false, defaults: defaults) {
            XCTFail("no keychain read without consent")
            return nil
        })
    }

    nonisolated private static func pause() {
        _ = DispatchSemaphore(value: 0).wait(timeout: .now() + 0.2)
    }

    /// Two user-started Safe Storage reads overlap and Disconnect lands while
    /// the second waits for the first: the second opens no dialog and nothing
    /// either read returned is reused afterwards.
    func testSafeStoragePromptWaitingBehindDisconnectOpensNoDialog() {
        let (defaults, suiteName) = TestDefaults.make("CodeBurnMenubarTests.CursorQuota.\(#function)")
        defer { TestDefaults.forget(suiteName) }
        CursorSafeStorage.forget(defaults: defaults)
        let first = "cursor-safe-storage:v1:djEwaLx01xXA5BrTaEen3asJGsszpUzl3kjapkdjjClgeE4="
        let second = "cursor-safe-storage:v1:djEwWOtCQ9RSqI/bp3Cb+ehqZNzuvUmlpYA4EqgJuLmz/UY="
        let held = HeldRead(answer: "cursor-key-not-a-secret")
        let secondReads = KeychainReadRecorder(token: "cursor-key-not-a-secret")
        let box = DefaultsBox(defaults: defaults)
        let group = DispatchGroup()

        DispatchQueue.global().async(group: group) {
            _ = try? CursorSafeStorage.unlock(first, allowPrompt: true, defaults: box.defaults, keychain: held.read)
        }
        XCTAssertEqual(held.entered.wait(timeout: .now() + 5), .success)
        DispatchQueue.global().async(group: group) {
            _ = try? CursorSafeStorage.unlock(second, allowPrompt: true, defaults: box.defaults, keychain: secondReads.read)
        }
        Self.pause()
        DispatchQueue.global().async(group: group) {
            CursorSafeStorage.forget(defaults: box.defaults)
        }
        Self.pause()
        held.release.signal()
        XCTAssertEqual(group.wait(timeout: .now() + 5), .success)

        XCTAssertEqual(secondReads.calls, 0)
        XCTAssertFalse(defaults.bool(forKey: CursorSafeStorage.consentKey))
        let later = KeychainReadRecorder(token: nil)
        XCTAssertThrowsError(try CursorSafeStorage.unlock(second, allowPrompt: true, defaults: defaults, keychain: later.read))
        XCTAssertEqual(later.calls, 1)
    }

    private func makeDockStore(
        defaults: UserDefaults,
        cursor: @escaping @Sendable () async throws -> QuotaSummary = { throw CancellationError() },
        grokBot: @escaping @Sendable () async throws -> QuotaSummary = { throw CancellationError() }
    ) -> AppStore {
        let store = AppStore(copilotQuotaRuntime: CopilotQuotaRuntime(
            hasCredential: { false },
            refresh: { throw CancellationError() },
            disconnectService: {},
            defaults: defaults
        ))
        store.capacityDockDefaults = defaults
        store.capacityDockCredentialLoader = { _ in CapacityDockProviderCredential() }
        store.capacityDockCredentialRemover = { _ in }
        store.capacityDockProviderDeselector = { _ in }
        store.capacityDockProviderQuotaService = CapacityDockProviderQuotaService(dependencies: .init(
            refreshClinePass: { _ in throw CancellationError() },
            refreshCommandCode: { throw CancellationError() },
            refreshCursor: cursor,
            refreshDevin: { throw CancellationError() },
            refreshGrok: { throw CancellationError() },
            refreshGrokBot: grokBot,
            refreshZai: { _ in throw CancellationError() },
            refreshZcode: { throw CancellationError() }
        ))
        return store
    }

    private func cliOnlyDeps(_ box: DefaultsBox, recorder: RequestRecorder) -> CursorSubscriptionService.Deps {
        CursorSubscriptionService.Deps(
            loadAccessToken: { nil },
            loadCLIAccessToken: { allowPrompt, since in
                CursorCLISession.loadToken(allowPrompt: allowPrompt, since: since, defaults: box.defaults) {
                    XCTFail("no keychain read expected")
                    return nil
                }
            },
            fetch: { request in
                recorder.record(request)
                return (Data(Self.successBody.utf8), Self.httpResponse(request, status: 200))
            }
        )
    }

    /// A timer refresh that starts while Disconnect is still deleting the
    /// stored item sends nothing: the sign-in is forgotten before that wait.
    func testCursorDisconnectStopsATimerRefreshThatStartsDuringIt() async throws {
        let cursor = try XCTUnwrap(CapacityDockProvider(rawValue: "cursor"))
        let (defaults, suiteName) = TestDefaults.make("CodeBurnMenubarTests.CursorQuota.\(#function)")
        defer { TestDefaults.forget(suiteName) }
        CursorCLISession.forget(defaults: defaults)
        CursorSafeStorage.forget(defaults: defaults)
        let token = Self.syntheticJWT()
        XCTAssertEqual(CursorCLISession.loadToken(allowPrompt: true, defaults: defaults) { token }, token)
        let recorder = RequestRecorder()
        let deps = cliOnlyDeps(DefaultsBox(defaults: defaults), recorder: recorder)
        let store = makeDockStore(defaults: defaults) { try await CursorSubscriptionService.refresh(deps: deps) }
        let removerEntered = DispatchSemaphore(value: 0)
        let removerRelease = DispatchSemaphore(value: 0)
        store.capacityDockCredentialRemover = { _ in
            removerEntered.signal()
            _ = await Self.waitOffMain(removerRelease)
        }

        let disconnect = Task { @MainActor in
            try await store.disconnectCapacityDockProvider(cursor, explicit: true)
        }
        let inRemover = await Self.waitOffMain(removerEntered)
        XCTAssertTrue(inRemover)
        await store.refreshCapacityDockProvider(cursor)
        removerRelease.signal()
        try await disconnect.value

        XCTAssertTrue(recorder.requests.isEmpty)
        XCTAssertNil(store.capacityDockProviderSummaries["cursor"])
        XCTAssertNil(store.capacityDockProviderErrors["cursor"])
        assertNothingHeld(defaults)
    }

    func testCursorDisconnectForgetsTheSignInEvenWhenTheDeleteFails() async throws {
        struct DeleteFailed: Error {}
        let cursor = try XCTUnwrap(CapacityDockProvider(rawValue: "cursor"))
        let (defaults, suiteName) = TestDefaults.make("CodeBurnMenubarTests.CursorQuota.\(#function)")
        defer { TestDefaults.forget(suiteName) }
        CursorCLISession.forget(defaults: defaults)
        CursorSafeStorage.forget(defaults: defaults)
        _ = CursorCLISession.loadToken(allowPrompt: true, defaults: defaults) { Self.syntheticJWT() }
        defaults.set(true, forKey: CursorSafeStorage.consentKey)
        let store = makeDockStore(defaults: defaults)
        store.capacityDockCredentialRemover = { _ in throw DeleteFailed() }

        do {
            try await store.disconnectCapacityDockProvider(cursor, explicit: true)
            XCTFail("the delete failure is still reported")
        } catch {}

        assertNothingHeld(defaults)
        XCTAssertFalse(defaults.bool(forKey: CursorSafeStorage.consentKey))
        XCTAssertTrue(ProviderExplicitDisconnect.isSet("cursor", defaults: defaults))
    }

    /// A Disconnect whose delete fails still leaves the row empty and not
    /// connected, and the delete can be run again.
    func testCursorDisconnectClearsTheRowEvenWhenTheDeleteFails() async throws {
        struct DeleteFailed: Error {}
        let cursor = try XCTUnwrap(CapacityDockProvider(rawValue: "cursor"))
        let (defaults, suiteName) = TestDefaults.make("CodeBurnMenubarTests.CursorQuota.\(#function)")
        defer { TestDefaults.forget(suiteName) }
        let store = makeDockStore(defaults: defaults)
        store.capacityDockProviderSummaries["cursor"] = try CursorSubscriptionService.decode(Data(Self.successBody.utf8))
        let deletes = Box(0)
        let deleteFails = Box(true)
        store.capacityDockCredentialRemover = { _ in
            deletes.value += 1
            if deleteFails.value { throw DeleteFailed() }
        }
        let deselected = Box(false)
        store.capacityDockProviderDeselector = { _ in deselected.value = true }

        do {
            try await store.disconnectCapacityDockProvider(cursor, explicit: true)
            XCTFail("the delete failure is still reported")
        } catch {}

        XCTAssertNil(store.capacityDockQuotaSummary(for: cursor))
        XCTAssertFalse(store.capacityDockProviderIsConnected(cursor))
        XCTAssertTrue(deselected.value)

        deleteFails.value = false
        try await store.disconnectCapacityDockProvider(cursor)
        XCTAssertEqual(deletes.value, 2)
    }

    /// A Cursor Disconnect whose delete failed still counts as disconnected,
    /// so a later Grok Bot Disconnect forgets the shared Safe Storage grant.
    func testGrokBotDisconnectForgetsSharedConsentAfterAFailedCursorDisconnect() async throws {
        struct DeleteFailed: Error {}
        let cursor = try XCTUnwrap(CapacityDockProvider(rawValue: "cursor"))
        let grokBot = try XCTUnwrap(CapacityDockProvider(rawValue: "grokbot"))
        let (defaults, suiteName) = TestDefaults.make("CodeBurnMenubarTests.CursorQuota.\(#function)")
        defer { TestDefaults.forget(suiteName) }
        CursorSafeStorage.forget(defaults: defaults)
        let store = makeDockStore(defaults: defaults)
        store.capacityDockProviderSummaries["cursor"] = try CursorSubscriptionService.decode(Data(Self.successBody.utf8))
        store.capacityDockCredentialRemover = { id in
            if id == "cursor" { throw DeleteFailed() }
        }
        do {
            try await store.disconnectCapacityDockProvider(cursor, explicit: true)
        } catch {}

        XCTAssertEqual(
            try CursorSafeStorage.unlock(Self.grokBotStored, allowPrompt: true, defaults: defaults) { "cursor-key-not-a-secret" },
            "grokbot.unlock.signature"
        )
        try await store.disconnectCapacityDockProvider(grokBot, explicit: true)

        XCTAssertFalse(defaults.bool(forKey: CursorSafeStorage.consentKey))
        XCTAssertThrowsError(try CursorSafeStorage.unlock(Self.grokBotStored, allowPrompt: false, defaults: defaults) {
            XCTFail("no keychain read without consent")
            return nil
        })
    }

    /// A timer tick that still lists Cursor after Disconnect neither sends a
    /// request (even with a plain app token) nor writes an error row.
    func testTimerRefreshSkipsAnExplicitlyDisconnectedCursor() async throws {
        let cursor = try XCTUnwrap(CapacityDockProvider(rawValue: "cursor"))
        let (defaults, suiteName) = TestDefaults.make("CodeBurnMenubarTests.CursorQuota.\(#function)")
        defer { TestDefaults.forget(suiteName) }
        CursorCLISession.forget(defaults: defaults)
        CursorSafeStorage.forget(defaults: defaults)
        let appToken = Box<String?>(Self.syntheticJWT())
        let recorder = RequestRecorder()
        let deps = CursorSubscriptionService.Deps(
            loadAccessToken: { appToken.value },
            loadCLIAccessToken: { _, _ in nil },
            fetch: { request in
                recorder.record(request)
                return (Data(Self.successBody.utf8), Self.httpResponse(request, status: 200))
            }
        )
        let store = makeDockStore(defaults: defaults) { try await CursorSubscriptionService.refresh(deps: deps) }
        try await store.disconnectCapacityDockProvider(cursor, explicit: true)

        await store.refreshCapacityDockProvider(cursor)
        appToken.value = nil
        await store.refreshCapacityDockProvider(cursor)

        XCTAssertTrue(recorder.requests.isEmpty)
        XCTAssertNil(store.capacityDockProviderSummaries["cursor"])
        XCTAssertNil(store.capacityDockProviderErrors["cursor"])
        XCTAssertNil(store.capacityDockProviderStatusTitles["cursor"])
    }

    private func grokBotDeps(
        _ box: DefaultsBox,
        appSession: HeldRead,
        recorder: RequestRecorder
    ) -> GrokBotSubscriptionService.Deps {
        GrokBotSubscriptionService.Deps(
            isInstalled: { true },
            loadAccessToken: { appSession.read() },
            fetch: { request in
                recorder.record(request)
                return (Data(#"{"usagePercent":30,"hasNonZeroIncludedLimit":true}"#.utf8), Self.httpResponse(request, status: 200))
            },
            unlock: { token, allowPrompt, since in
                try CursorSafeStorage.unlock(token, allowPrompt: allowPrompt, for: .grokBot, since: since, defaults: box.defaults) {
                    "cursor-key-not-a-secret"
                }
            }
        )
    }

    nonisolated private static let grokBotStored = "cursor-safe-storage:v1:djEwWOtCQ9RSqI/bp3Cb+ehqZNzuvUmlpYA4EqgJuLmz/UY="

    /// Grok Bot shares Cursor's Safe Storage consent. With Cursor not
    /// connected, Grok Bot's Disconnect forgets it, and its own read that was
    /// open at the time sends nothing.
    func testGrokBotDisconnectStopsItsReadAndForgetsSharedConsentWhenCursorIsNotConnected() async throws {
        let grokBot = try XCTUnwrap(CapacityDockProvider(rawValue: "grokbot"))
        let (defaults, suiteName) = TestDefaults.make("CodeBurnMenubarTests.CursorQuota.\(#function)")
        defer { TestDefaults.forget(suiteName) }
        CursorSafeStorage.forget(defaults: defaults)
        defaults.set(true, forKey: CursorSafeStorage.consentKey)
        let appSession = HeldRead(answer: Self.grokBotStored)
        let recorder = RequestRecorder()
        let deps = grokBotDeps(DefaultsBox(defaults: defaults), appSession: appSession, recorder: recorder)
        let store = makeDockStore(defaults: defaults, grokBot: { try await GrokBotSubscriptionService.refresh(deps: deps) })

        let tick = Task { @MainActor in await store.refreshCapacityDockProvider(grokBot) }
        let entered = await Self.waitOffMain(appSession.entered)
        XCTAssertTrue(entered)
        try await store.disconnectCapacityDockProvider(grokBot, explicit: true)
        appSession.release.signal()
        await tick.value

        XCTAssertTrue(recorder.requests.isEmpty)
        XCTAssertNil(store.capacityDockProviderSummaries["grokbot"])
        XCTAssertFalse(defaults.bool(forKey: CursorSafeStorage.consentKey))
        XCTAssertThrowsError(try CursorSafeStorage.unlock(Self.grokBotStored, allowPrompt: false, defaults: defaults) {
            XCTFail("no keychain read without consent")
            return nil
        })
    }

    /// While Cursor stays connected, Grok Bot's Disconnect leaves the shared
    /// consent in place but still stops its own open read before the request.
    func testGrokBotDisconnectKeepsSharedConsentWhileCursorIsConnected() async throws {
        let grokBot = try XCTUnwrap(CapacityDockProvider(rawValue: "grokbot"))
        let (defaults, suiteName) = TestDefaults.make("CodeBurnMenubarTests.CursorQuota.\(#function)")
        defer { TestDefaults.forget(suiteName) }
        CursorSafeStorage.forget(defaults: defaults)
        defaults.set(true, forKey: CursorSafeStorage.consentKey)
        let appSession = HeldRead(answer: Self.grokBotStored)
        let recorder = RequestRecorder()
        let deps = grokBotDeps(DefaultsBox(defaults: defaults), appSession: appSession, recorder: recorder)
        let store = makeDockStore(defaults: defaults, grokBot: { try await GrokBotSubscriptionService.refresh(deps: deps) })
        let cursorSummary = try CursorSubscriptionService.decode(Data(Self.successBody.utf8))
        store.capacityDockProviderSummaries["cursor"] = cursorSummary

        let tick = Task { @MainActor in await store.refreshCapacityDockProvider(grokBot) }
        let entered = await Self.waitOffMain(appSession.entered)
        XCTAssertTrue(entered)
        try await store.disconnectCapacityDockProvider(grokBot, explicit: true)
        appSession.release.signal()
        await tick.value

        XCTAssertTrue(recorder.requests.isEmpty)
        XCTAssertNil(store.capacityDockProviderSummaries["grokbot"])
        XCTAssertTrue(defaults.bool(forKey: CursorSafeStorage.consentKey))
        XCTAssertNotNil(store.capacityDockProviderSummaries["cursor"])
        CursorSafeStorage.forget(defaults: defaults)
    }

    private func holdCredentialLoad(_ store: AppStore, _ held: HeldRead) {
        store.capacityDockCredentialLoader = { _ in
            held.entered.signal()
            _ = await Self.waitOffMain(held.release)
            return CapacityDockProviderCredential()
        }
    }

    private func plainAppTokenDeps(recorder: RequestRecorder) -> CursorSubscriptionService.Deps {
        let token = Self.syntheticJWT()
        return CursorSubscriptionService.Deps(
            loadAccessToken: { token },
            loadCLIAccessToken: { _, _ in nil },
            fetch: { request in
                recorder.record(request)
                return (Data(Self.successBody.utf8), Self.httpResponse(request, status: 200))
            }
        )
    }

    /// A timer refresh still loading its stored override when Disconnect
    /// completes never reaches the adapter, even with a plain app token.
    func testRefreshResumingFromItsCredentialLoadAfterDisconnectSendsNothing() async throws {
        let cursor = try XCTUnwrap(CapacityDockProvider(rawValue: "cursor"))
        let (defaults, suiteName) = TestDefaults.make("CodeBurnMenubarTests.CursorQuota.\(#function)")
        defer { TestDefaults.forget(suiteName) }
        let recorder = RequestRecorder()
        let deps = plainAppTokenDeps(recorder: recorder)
        let store = makeDockStore(defaults: defaults) { try await CursorSubscriptionService.refresh(deps: deps) }
        let load = HeldRead(answer: nil)
        holdCredentialLoad(store, load)

        let tick = Task { @MainActor in await store.refreshCapacityDockProvider(cursor) }
        let entered = await Self.waitOffMain(load.entered)
        XCTAssertTrue(entered)
        try await store.disconnectCapacityDockProvider(cursor, explicit: true)
        load.release.signal()
        await tick.value

        XCTAssertTrue(recorder.requests.isEmpty)
        XCTAssertNil(store.capacityDockQuotaSummary(for: cursor))
    }

    /// A Connect still loading its stored override when Disconnect completes
    /// opens no keychain read and stores no consent.
    func testConnectResumingFromItsCredentialLoadAfterDisconnectReadsNothing() async throws {
        let cursor = try XCTUnwrap(CapacityDockProvider(rawValue: "cursor"))
        let (defaults, suiteName) = TestDefaults.make("CodeBurnMenubarTests.CursorQuota.\(#function)")
        defer { TestDefaults.forget(suiteName) }
        CursorCLISession.forget(defaults: defaults)
        let box = DefaultsBox(defaults: defaults)
        let keychain = KeychainReadRecorder(token: Self.syntheticJWT())
        let recorder = RequestRecorder()
        let deps = CursorSubscriptionService.Deps(
            loadAccessToken: { nil },
            loadCLIAccessToken: { allowPrompt, since in
                CursorCLISession.loadToken(allowPrompt: allowPrompt, since: since, defaults: box.defaults) { keychain.read() }
            },
            fetch: { request in
                recorder.record(request)
                return (Data(Self.successBody.utf8), Self.httpResponse(request, status: 200))
            }
        )
        let store = makeDockStore(defaults: defaults) { try await CursorSubscriptionService.refresh(deps: deps) }
        let load = HeldRead(answer: nil)
        holdCredentialLoad(store, load)

        let connect = Task { @MainActor in await store.connectCapacityDockProvider(cursor) }
        let entered = await Self.waitOffMain(load.entered)
        XCTAssertTrue(entered)
        try await store.disconnectCapacityDockProvider(cursor, explicit: true)
        load.release.signal()
        await connect.value

        XCTAssertEqual(keychain.calls, 0)
        XCTAssertTrue(recorder.requests.isEmpty)
        assertNothingHeld(defaults)
    }

    /// Disconnect landing between the store and the adapter's first line:
    /// the adapter answers for the generation the refresh started with.
    func testAdapterEnteredAfterDisconnectSendsNothing() async throws {
        let cursor = try XCTUnwrap(CapacityDockProvider(rawValue: "cursor"))
        let (defaults, suiteName) = TestDefaults.make("CodeBurnMenubarTests.CursorQuota.\(#function)")
        defer { TestDefaults.forget(suiteName) }
        let recorder = RequestRecorder()
        let deps = plainAppTokenDeps(recorder: recorder)
        let storeBox = Box<AppStore?>(nil)
        let store = makeDockStore(defaults: defaults) {
            try await storeBox.value?.disconnectCapacityDockProvider(cursor, explicit: true)
            return try await CursorSubscriptionService.refresh(deps: deps)
        }
        storeBox.value = store

        await store.refreshCapacityDockProvider(cursor)

        XCTAssertTrue(recorder.requests.isEmpty)
        XCTAssertNil(store.capacityDockQuotaSummary(for: cursor))
    }

    /// With Cursor connected, Grok Bot's Disconnect still stops its own open
    /// Connect before any Safe Storage read, prompt or shared write.
    func testGrokBotDisconnectStopsItsOpenConnectBeforeTheKeychain() async throws {
        let grokBot = try XCTUnwrap(CapacityDockProvider(rawValue: "grokbot"))
        let (defaults, suiteName) = TestDefaults.make("CodeBurnMenubarTests.CursorQuota.\(#function)")
        defer { TestDefaults.forget(suiteName) }
        CursorSafeStorage.forget(defaults: defaults)
        defaults.set(true, forKey: CursorSafeStorage.consentKey)
        let box = DefaultsBox(defaults: defaults)
        let appSession = HeldRead(answer: Self.grokBotStored)
        let keychain = KeychainReadRecorder(token: "cursor-key-not-a-secret")
        let recorder = RequestRecorder()
        let deps = GrokBotSubscriptionService.Deps(
            isInstalled: { true },
            loadAccessToken: { appSession.read() },
            fetch: { request in
                recorder.record(request)
                return (Data(#"{"usagePercent":30,"hasNonZeroIncludedLimit":true}"#.utf8), Self.httpResponse(request, status: 200))
            },
            unlock: { token, allowPrompt, since in
                try CursorSafeStorage.unlock(token, allowPrompt: allowPrompt, for: .grokBot, since: since, defaults: box.defaults) { keychain.read() }
            }
        )
        let store = makeDockStore(defaults: defaults, grokBot: { try await GrokBotSubscriptionService.refresh(deps: deps) })
        store.capacityDockProviderSummaries["cursor"] = try CursorSubscriptionService.decode(Data(Self.successBody.utf8))

        let connect = Task { @MainActor in await store.connectCapacityDockProvider(grokBot) }
        let entered = await Self.waitOffMain(appSession.entered)
        XCTAssertTrue(entered)
        try await store.disconnectCapacityDockProvider(grokBot, explicit: true)
        appSession.release.signal()
        await connect.value

        XCTAssertEqual(keychain.calls, 0)
        XCTAssertTrue(recorder.requests.isEmpty)
        XCTAssertTrue(defaults.bool(forKey: CursorSafeStorage.consentKey))
        let probe = KeychainReadRecorder(token: nil)
        _ = try? CursorSafeStorage.unlock(Self.grokBotStored, allowPrompt: false, defaults: defaults, keychain: probe.read)
        XCTAssertEqual(probe.calls, 1)
        CursorSafeStorage.forget(defaults: defaults)
    }

    /// A Connect that lands while Disconnect is still deleting the stored
    /// item keeps its connection when that delete finishes.
    func testConnectDuringDisconnectDeleteKeepsTheNewConnection() async throws {
        let cursor = try XCTUnwrap(CapacityDockProvider(rawValue: "cursor"))
        let (defaults, suiteName) = TestDefaults.make("CodeBurnMenubarTests.CursorQuota.\(#function)")
        defer { TestDefaults.forget(suiteName) }
        let summary = try CursorSubscriptionService.decode(Data(Self.successBody.utf8))
        let store = makeDockStore(defaults: defaults) { summary }
        store.capacityDockCredentialSaver = { _, _ in }
        let removal = HeldRead(answer: nil)
        store.capacityDockCredentialRemover = { _ in
            removal.entered.signal()
            _ = await Self.waitOffMain(removal.release)
        }
        let deselected = Box(0)
        store.capacityDockProviderDeselector = { _ in deselected.value += 1 }

        for saveFirst in [false, true] {
            let disconnect = Task { @MainActor in
                try await store.disconnectCapacityDockProvider(cursor, explicit: true)
            }
            let inRemoval = await Self.waitOffMain(removal.entered)
            XCTAssertTrue(inRemoval)
            if saveFirst {
                try await store.saveCapacityDockCredential(CapacityDockProviderCredential(), for: cursor)
            }
            await store.connectCapacityDockProvider(cursor)
            XCTAssertTrue(store.capacityDockProviderIsConnected(cursor))
            removal.release.signal()
            try await disconnect.value

            XCTAssertTrue(store.capacityDockProviderIsConnected(cursor), "save first: \(saveFirst)")
            XCTAssertEqual(deselected.value, 0)
            XCTAssertFalse(ProviderExplicitDisconnect.isSet("cursor", defaults: defaults))
        }
    }

    /// Grok Bot's Disconnect while Cursor's first Connect is still reading a
    /// CLI session does not fail that Connect.
    func testGrokBotDisconnectDoesNotFailACursorCLIConnect() async throws {
        let cursor = try XCTUnwrap(CapacityDockProvider(rawValue: "cursor"))
        let grokBot = try XCTUnwrap(CapacityDockProvider(rawValue: "grokbot"))
        let (defaults, suiteName) = TestDefaults.make("CodeBurnMenubarTests.CursorQuota.\(#function)")
        defer { TestDefaults.forget(suiteName) }
        CursorCLISession.forget(defaults: defaults)
        CursorSafeStorage.forget(defaults: defaults)
        let box = DefaultsBox(defaults: defaults)
        let keychain = HeldRead(answer: Self.syntheticJWT())
        let recorder = RequestRecorder()
        let deps = CursorSubscriptionService.Deps(
            loadAccessToken: { nil },
            loadCLIAccessToken: { allowPrompt, since in
                CursorCLISession.loadToken(allowPrompt: allowPrompt, since: since, defaults: box.defaults, read: keychain.read)
            },
            fetch: { request in
                recorder.record(request)
                return (Data(Self.successBody.utf8), Self.httpResponse(request, status: 200))
            }
        )
        let store = makeDockStore(defaults: defaults) { try await CursorSubscriptionService.refresh(deps: deps) }

        let connect = Task { @MainActor in await store.connectCapacityDockProvider(cursor) }
        let entered = await Self.waitOffMain(keychain.entered)
        XCTAssertTrue(entered)
        try await store.disconnectCapacityDockProvider(grokBot, explicit: true)
        keychain.release.signal()
        await connect.value

        XCTAssertEqual(recorder.requests.count, 1)
        XCTAssertTrue(store.capacityDockProviderIsConnected(cursor))
        XCTAssertTrue(defaults.bool(forKey: CursorCLISession.consentKey))
        CursorCLISession.forget(defaults: defaults)
    }

    /// Cursor selected, no app database and no consent: a background refresh
    /// reports "not connected" instead of a keychain prompt, and never reads
    /// the keychain to find out whether cursor-agent is installed.
    func testBackgroundRefreshWithoutConsentOrAppSessionIsNotConnected() async throws {
        let (defaults, suiteName) = TestDefaults.make("CodeBurnMenubarTests.CursorQuota.\(#function)")
        defer { TestDefaults.forget(suiteName) }
        CursorCLISession.forget(defaults: defaults)
        let box = DefaultsBox(defaults: defaults)
        let deps = CursorSubscriptionService.Deps(
            loadAccessToken: { nil },
            loadCLIAccessToken: { allowPrompt, since in
                CursorCLISession.loadToken(allowPrompt: allowPrompt, since: since, defaults: box.defaults) {
                    XCTFail("a background refresh must not reach the keychain without consent")
                    return nil
                }
            },
            fetch: { request in
                XCTFail("Network must not run without a session")
                return (Data(), Self.httpResponse(request, status: 500))
            }
        )

        await assertFetchError(.noCredentials, deps: deps)
    }

    /// A CLI-only install connects through the consent-gated keychain item,
    /// and the footer says the session came from the CLI, not the app. Later
    /// background refreshes reuse the granted token: one keychain call.
    func testCLIOnlyInstallConnectsThroughTheKeychainAfterAUserGesture() async throws {
        let (defaults, suiteName) = TestDefaults.make("CodeBurnMenubarTests.CursorQuota.\(#function)")
        defer { TestDefaults.forget(suiteName) }
        CursorCLISession.forget(defaults: defaults)
        let token = Self.syntheticJWT()
        let box = DefaultsBox(defaults: defaults)
        let keychain = KeychainReadRecorder(token: token)
        let deps = CursorSubscriptionService.Deps(
            loadAccessToken: { nil },
            loadCLIAccessToken: { allowPrompt, since in
                CursorCLISession.loadToken(allowPrompt: allowPrompt, since: since, defaults: box.defaults) { keychain.read() }
            },
            fetch: { request in
                (Data(Self.successBody.utf8), Self.httpResponse(request, status: 200))
            }
        )

        await assertFetchError(.noCredentials, deps: deps)
        XCTAssertEqual(keychain.calls, 0)

        let summary = try await CapacityDockProviderRefreshInteraction.userInitiated {
            try await CursorSubscriptionService.refresh(deps: deps)
        }
        XCTAssertEqual(summary.connection, .connected)
        XCTAssertEqual(summary.footerLines, ["Source: cursor-agent CLI"])
        XCTAssertTrue(defaults.bool(forKey: CursorCLISession.consentKey))
        XCTAssertEqual(keychain.calls, 1)

        for _ in 0..<3 {
            let background = try await CursorSubscriptionService.refresh(deps: deps)
            XCTAssertEqual(background.connection, .connected)
        }
        XCTAssertEqual(keychain.calls, 1)
    }

    func testTheAppSessionStillSkipsTheCLIKeychainEntirely() async throws {
        let deps = CursorSubscriptionService.Deps(
            loadAccessToken: { Self.syntheticJWT() },
            loadCLIAccessToken: { _, _ in
                XCTFail("the CLI keychain must not be read while the app session exists")
                return nil
            },
            fetch: { request in
                (Data(Self.successBody.utf8), Self.httpResponse(request, status: 200))
            }
        )
        let summary = try await CursorSubscriptionService.refresh(deps: deps)
        XCTAssertEqual(summary.footerLines, ["Source: Cursor app"])
    }

    func testUnreadableLocalStoreIsReportedHonestlyWithoutNetwork() async throws {
        struct SyntheticStoreFailure: Error {}
        let deps = CursorSubscriptionService.Deps(
            loadAccessToken: { throw SyntheticStoreFailure() },
            loadCLIAccessToken: { _, _ in nil },
            fetch: { request in
                XCTFail("Network must not run when the local store is unreadable")
                return (Data(), Self.httpResponse(request, status: 500))
            }
        )
        await assertFetchError(.appDataUnreadable, deps: deps)
    }

    func testMonthlyFallbackSurfacesTheTighterPool() throws {
        let body = """
        {
          "membershipType": "pro",
          "individualUsage": {
            "plan": { "autoPercentUsed": 20, "apiPercentUsed": 65 }
          }
        }
        """

        let summary = try CursorSubscriptionService.decode(Data(body.utf8))

        XCTAssertEqual(summary.primary?.percent ?? -1, 0.65, accuracy: 0.0001)
    }

    func testEnterpriseTeamSeatConnectsOnTeamOnDemandMeter() throws {
        // Key-for-key the Enterprise payload reported in #1546; amounts are synthetic.
        let body = """
        {
          "billingCycleStart": "2026-09-01T00:00:00.000Z",
          "billingCycleEnd": "2026-10-01T00:00:00.000Z",
          "membershipType": "enterprise",
          "limitType": "team",
          "isUnlimited": false,
          "autoModelSelectedDisplayMessage": "You've used 0% of your included total usage",
          "namedModelSelectedDisplayMessage": "You've used 0% of your included API usage",
          "individualUsage": {
            "overall": { "enabled": false, "used": 0, "limit": null, "remaining": null }
          },
          "teamUsage": {
            "onDemand": { "enabled": true, "used": 2500.5, "limit": 10000, "remaining": 7499.5 }
          }
        }
        """

        let summary = try CursorSubscriptionService.decode(Data(body.utf8))

        XCTAssertEqual(summary.connection, .connected)
        XCTAssertEqual(summary.planLabel, "Enterprise")
        XCTAssertEqual(summary.primary?.label, "Team on-demand")
        XCTAssertEqual(summary.primary?.percent ?? -1, 0.25005, accuracy: 0.0001)
        XCTAssertEqual(summary.details.map(\.label), ["Team on-demand"])
    }

    func testTeamOnDemandMeterSitsBesideTheMonthlyWindow() throws {
        let body = """
        {
          "individualUsage": { "plan": { "totalPercentUsed": 10 } },
          "teamUsage": { "onDemand": { "enabled": true, "used": 1, "limit": 4 } }
        }
        """

        let summary = try CursorSubscriptionService.decode(Data(body.utf8))

        XCTAssertEqual(summary.primary?.label, "Monthly")
        XCTAssertEqual(summary.details.map(\.label), ["Monthly", "Team on-demand"])
        XCTAssertEqual(summary.details.map(\.percent), [0.1, 0.25])
    }

    func testCursorAuthenticationResponsesAreTerminal() async throws {
        for status in [401, 403] {
            let deps = CursorSubscriptionService.Deps(
                loadAccessToken: { Self.syntheticJWT() },
                loadCLIAccessToken: { _, _ in nil },
                fetch: { request in (Data(), Self.httpResponse(request, status: status)) }
            )
            await assertFetchError(.authenticationRejected, deps: deps)
        }
    }

    func testCursorRateLimitAndMalformedPayloadRemainRetryable() async throws {
        let rateLimited = CursorSubscriptionService.Deps(
            loadAccessToken: { Self.syntheticJWT() },
            loadCLIAccessToken: { _, _ in nil },
            fetch: { request in (Data(), Self.httpResponse(request, status: 429)) }
        )
        await assertFetchError(.rateLimited, deps: rateLimited)

        let malformed = CursorSubscriptionService.Deps(
            loadAccessToken: { Self.syntheticJWT() },
            loadCLIAccessToken: { _, _ in nil },
            fetch: { request in (Data("not-json".utf8), Self.httpResponse(request, status: 200)) }
        )
        await assertFetchError(.parseFailure, deps: malformed)
    }

    private func assertFetchError(
        _ expected: CursorSubscriptionService.FetchError,
        deps: CursorSubscriptionService.Deps
    ) async {
        do {
            _ = try await CursorSubscriptionService.refresh(deps: deps)
            XCTFail("Expected Cursor refresh to fail with \(expected)")
        } catch let error as CursorSubscriptionService.FetchError {
            XCTAssertEqual(error, expected)
        } catch {
            XCTFail("Unexpected error type: \(type(of: error))")
        }
    }

    nonisolated private static func syntheticJWT(
        expiresAt: Date = Date(timeIntervalSinceNow: 3_600)
    ) -> String {
        let header = base64URL(Data(#"{"alg":"none","typ":"JWT"}"#.utf8))
        let expiration = Int(expiresAt.timeIntervalSince1970)
        let payload = base64URL(Data(#"{"sub":"auth0|user_123","exp":\#(expiration)}"#.utf8))
        return "\(header).\(payload).synthetic-signature"
    }

    nonisolated private static func base64URL(_ data: Data) -> String {
        data.base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }

    nonisolated private static func httpResponse(
        _ request: URLRequest,
        status: Int
    ) -> HTTPURLResponse {
        HTTPURLResponse(
            url: request.url ?? URL(string: "https://cursor.com/api/usage-summary")!,
            statusCode: status,
            httpVersion: nil,
            headerFields: nil
        )!
    }

    nonisolated private static func writeCursorDatabase(at url: URL, token: String) throws {
        var database: OpaquePointer?
        guard sqlite3_open(url.path, &database) == SQLITE_OK else {
            sqlite3_close(database)
            throw SQLiteFixtureError.open
        }
        defer { sqlite3_close(database) }
        guard sqlite3_exec(
            database,
            "CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT NOT NULL);",
            nil,
            nil,
            nil
        ) == SQLITE_OK else { throw SQLiteFixtureError.create }

        var statement: OpaquePointer?
        guard sqlite3_prepare_v2(
            database,
            "INSERT INTO ItemTable(key, value) VALUES (?, ?);",
            -1,
            &statement,
            nil
        ) == SQLITE_OK else { throw SQLiteFixtureError.prepare }
        defer { sqlite3_finalize(statement) }
        sqlite3_bind_text(statement, 1, "cursorAuth/accessToken", -1, sqliteTransientForTests)
        sqlite3_bind_text(statement, 2, token, -1, sqliteTransientForTests)
        guard sqlite3_step(statement) == SQLITE_DONE else { throw SQLiteFixtureError.insert }
    }

    private enum SQLiteFixtureError: Error {
        case open
        case create
        case prepare
        case insert
    }
}

private let sqliteTransientForTests = unsafeBitCast(-1, to: sqlite3_destructor_type.self)
