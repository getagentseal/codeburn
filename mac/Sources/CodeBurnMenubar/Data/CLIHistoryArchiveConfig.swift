import Foundation

/// The CLI's `experimentalArchiveRead` switch in `~/.config/codeburn/config.json`
/// (absent means off), written under the same flock as `CLICursorSyncConfig`.
enum CLIHistoryArchiveConfig {
    static let key = "experimentalArchiveRead"

    static func load(configDir: String = CLICursorSyncConfig.defaultDir) -> Bool {
        guard
            let data = try? SafeFile.read(from: (configDir as NSString).appendingPathComponent("config.json")),
            let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any]
        else {
            return false
        }
        return (json[key] as? Bool) == true
    }

    /// Off clears the key, matching the CLI default; the archive stays on disk.
    /// A config that exists but does not parse is left alone rather than replaced.
    static func persist(enabled: Bool, configDir: String = CLICursorSyncConfig.defaultDir) throws {
        let configPath = (configDir as NSString).appendingPathComponent("config.json")
        try SafeFile.withExclusiveLock(at: (configDir as NSString).appendingPathComponent(".config.lock")) {
            var config: [String: Any] = [:]
            if FileManager.default.fileExists(atPath: configPath) {
                guard let parsed = try JSONSerialization.jsonObject(with: SafeFile.read(from: configPath)) as? [String: Any] else {
                    throw CocoaError(.fileReadCorruptFile)
                }
                config = parsed
            }
            if enabled {
                config[key] = true
            } else {
                config.removeValue(forKey: key)
            }
            let data = try JSONSerialization.data(withJSONObject: config, options: [.prettyPrinted, .sortedKeys])
            try SafeFile.write(data, to: configPath, mode: 0o600)
        }
    }

    /// Bytes in the archive folder: the database, its journal and anything beside them.
    static func archiveBytes(cacheDir: String = CodeBurnCacheDirectory.resolve()) -> Int64 {
        let dir = (cacheDir as NSString).appendingPathComponent("archive")
        guard let names = try? FileManager.default.contentsOfDirectory(atPath: dir) else { return 0 }
        var total: Int64 = 0
        for name in names {
            let path = (dir as NSString).appendingPathComponent(name)
            guard let attributes = try? FileManager.default.attributesOfItem(atPath: path),
                  attributes[.type] as? FileAttributeType == .typeRegular,
                  let size = attributes[.size] as? NSNumber else { continue }
            total += size.int64Value
        }
        return total
    }

    static func formatBytes(_ bytes: Int64) -> String {
        if bytes < 1024 { return "\(bytes) B" }
        let units = ["KB", "MB", "GB", "TB"]
        var value = Double(bytes) / 1024
        var unit = 0
        while value >= 1024 && unit < units.count - 1 {
            value /= 1024
            unit += 1
        }
        let number = value < 10 ? String(format: "%.1f", value) : String(Int(value.rounded()))
        return "\(number) \(units[unit])"
    }
}
