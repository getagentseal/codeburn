import AppKit

enum DesktopApp {
    private static let bundleIdentifier = "org.agentseal.codeburn-desktop"

    @MainActor
    static func installedURL() -> URL? {
        resolveURL(
            registeredURL: NSWorkspace.shared.urlForApplication(withBundleIdentifier: bundleIdentifier),
            applicationDirectories: FileManager.default.urls(for: .applicationDirectory, in: [.localDomainMask, .userDomainMask])
        )
    }

    static func resolveURL(registeredURL: URL?, applicationDirectories: [URL]) -> URL? {
        // Check the usual install locations if Launch Services has not registered the bundle yet.
        let candidates = [registeredURL].compactMap { $0 }
            + applicationDirectories.map { $0.appendingPathComponent("CodeBurn.app", isDirectory: true) }
        return candidates.first { Bundle(url: $0)?.bundleIdentifier == bundleIdentifier }
    }
}
