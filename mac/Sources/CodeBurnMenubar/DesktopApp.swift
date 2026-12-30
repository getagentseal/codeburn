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
        // The installed copy first: Launch Services can name one left in Downloads or on a disk image.
        let candidates = applicationDirectories.map { $0.appendingPathComponent("CodeBurn.app", isDirectory: true) }
            + [registeredURL].compactMap { $0 }
        return candidates.first { Bundle(url: $0)?.bundleIdentifier == bundleIdentifier }
    }
}
