import Foundation

/// The cursor-agent CLI keeps the same WorkOS session JWT the Cursor app
/// stores in state.vscdb inside a login-keychain generic-password item. A
/// CLI-only install has no state.vscdb at all, so this item is the only
/// session source for users who never installed the Cursor IDE.
///
/// Keychain consent is user-initiated, exactly like CursorSafeStorage:
/// `allowPrompt` is a Retry or Reconnect click, one granted read is
/// remembered until a later read is refused, and a refused read drops that
/// memory again. The granted token then stays in memory, so background
/// refreshes reuse it and run /usr/bin/security again only once it has
/// expired — a user who allowed the prompt once must not get a dialog from
/// a timer.
///
/// The lookup names the service as well as the account: cursor-agent writes
/// `cursor-access-token` and `cursor-refresh-token` under the same account
/// `cursor-user`, and an account-only lookup can return the refresh token.
/// No SecItemCopyMatching: it would raise an interactive prompt a menu-bar
/// agent cannot anchor.
enum CursorCLISession {
    static let consentKey = "codeburn.cursor.cliKeychainConsent"
    private static let service = "cursor-access-token"
    private static let account = "cursor-user"
    /// The exact `security` arguments. The service belongs in the lookup:
    /// cursor-agent stores `cursor-refresh-token` under the same account,
    /// and an account-only lookup can return that one instead.
    static let keychainArguments = ["find-generic-password", "-s", service, "-a", account, "-w"]
    private static let lock = NSLock()
    // The token one granted read returned, so background refreshes do not
    // shell out to /usr/bin/security on every tick.
    private nonisolated(unsafe) static var granted: String?
    // Bumped by forget(): a read that began under an older generation stores
    // and returns nothing, so a disconnect cannot be undone by a late read.
    private nonisolated(unsafe) static var generation: UInt64 = 0

    static var currentGeneration: UInt64 { lock.withLock { generation } }

    /// `read` is the keychain seam; live code shells out to the Apple-signed
    /// /usr/bin/security binary, the same path CursorSafeStorage takes.
    /// `since` is the generation the caller's refresh started under.
    ///
    /// Returns nil — the caller reports "not connected" — whenever no read is
    /// allowed or the item is absent. Without consent a background refresh
    /// cannot tell a locked CLI session from an install that has no
    /// cursor-agent at all, and must not find out by probing the keychain.
    static func loadToken(
        allowPrompt: Bool,
        since: UInt64? = nil,
        defaults: UserDefaults = .standard,
        now: Date = Date(),
        read: () -> String? = readTokenFromKeychain
    ) -> String? {
        let since = since ?? currentGeneration
        guard currentGeneration == since else { return nil }
        if !allowPrompt, let cached = lock.withLock({ granted }), hasLifetime(cached, now: now) {
            return cached
        }
        guard allowPrompt || defaults.bool(forKey: consentKey) else { return nil }
        let token = read()
        return lock.withLock {
            guard generation == since else { return nil }
            guard let token else {
                defaults.removeObject(forKey: consentKey)
                granted = nil
                return nil
            }
            defaults.set(true, forKey: consentKey)
            granted = token
            return token
        }
    }

    static func forget(defaults: UserDefaults) {
        lock.withLock {
            generation &+= 1
            defaults.removeObject(forKey: consentKey)
            granted = nil
        }
    }

    /// Whether the cached token can still carry a quota request.
    /// CursorSubscriptionService.session(from:) needs more than a minute of
    /// remaining lifetime, so a token inside that margin counts as spent. A
    /// token whose expiry cannot be read is kept instead of re-read: a
    /// background re-read can raise a prompt, and a Retry click re-reads.
    private static func hasLifetime(_ token: String, now: Date) -> Bool {
        let components = token.split(separator: ".", omittingEmptySubsequences: false)
        guard components.count == 3,
              let payload = decodeBase64URL(String(components[1])),
              let claims = try? JSONDecoder().decode(Claims.self, from: payload),
              let expiration = claims.exp else { return true }
        return Date(timeIntervalSince1970: expiration).timeIntervalSince(now) > 60
    }

    private struct Claims: Decodable {
        let exp: Double?
    }

    private static func decodeBase64URL(_ value: String) -> Data? {
        var base64 = value
            .replacingOccurrences(of: "-", with: "+")
            .replacingOccurrences(of: "_", with: "/")
        base64 += String(repeating: "=", count: (4 - base64.count % 4) % 4)
        return Data(base64Encoded: base64)
    }

    private static func readTokenFromKeychain() -> String? {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/security")
        process.arguments = keychainArguments
        let pipe = Pipe()
        process.standardOutput = pipe
        process.standardError = FileHandle.nullDevice
        do {
            try process.run()
            process.waitUntilExit()
            guard process.terminationStatus == 0 else { return nil }
            let data = pipe.fileHandleForReading.readDataToEndOfFile()
            let text = String(data: data, encoding: .utf8)?
                .trimmingCharacters(in: .whitespacesAndNewlines)
            guard let text, !text.isEmpty else { return nil }
            return text
        } catch {
            return nil
        }
    }
}
