import Foundation
import Observation

/// How much of the session files is read, in bytes.
struct ReadAmount: Equatable, Sendable {
    var done: Int64 = 0
    var total: Int64 = 0

    var share: Double { total > 0 ? min(1, Double(done) / Double(total)) : 0 }
}

/// Adds up the progress lines of the command line tool over all AI tools.
struct ReadingMeter: Sendable {
    private struct Event: Decodable {
        let kind: String
        let cold: Bool?
        let provider: String?
        let state: String?
        /// Of each tool for `providers`, `done` and `total` for `tick`.
        let bytes: [String: Int64]?
    }

    private var tools: [String: ReadAmount] = [:]
    private var isFirst = false

    /// Nil unless everything is read because nothing was saved before. Older
    /// command line tools do not say how much there is.
    var amount: ReadAmount? {
        let sum = tools.values.reduce(into: ReadAmount()) { $0.done += $1.done; $0.total += $1.total }
        return isFirst && sum.total > 0 ? sum : nil
    }

    mutating func hear(_ text: String) {
        for line in text.split(separator: "\n") where line.hasPrefix(CLIWatchdog.progressLinePrefix) {
            let json = Data(line.dropFirst(CLIWatchdog.progressLinePrefix.count).utf8)
            if let event = try? JSONDecoder().decode(Event.self, from: json) { hear(event) }
        }
    }

    private mutating func hear(_ event: Event) {
        switch event.kind {
        case "providers":
            isFirst = event.cold == true
            tools = (event.bytes ?? [:]).mapValues { ReadAmount(total: $0) }
        case "tick":
            guard let tool = event.provider, let done = event.bytes?["done"], let total = event.bytes?["total"] else { return }
            tools[tool] = ReadAmount(done: done, total: total)
        case "provider" where event.state != "start":
            guard let tool = event.provider, let total = tools[tool]?.total else { return }
            tools[tool] = ReadAmount(done: total, total: total)
        default:
            return
        }
    }
}

/// What the window knows about a reading that is still going on.
@MainActor
@Observable
final class SessionReading {
    nonisolated static let shared = SessionReading()

    private(set) var amount: ReadAmount?
    @ObservationIgnored private var heardAt: Date?

    nonisolated init() {}

    func hear(_ amount: ReadAmount?, at time: Date = Date()) {
        heardAt = time
        if self.amount != amount { self.amount = amount }
    }

    func end() {
        heardAt = nil
        if amount != nil { amount = nil }
    }

    /// The command line tool writes a line every ten seconds while it works,
    /// so a long reading is not a stuck one.
    func isAlive(at time: Date = Date()) -> Bool {
        heardAt.map { time.timeIntervalSince($0) < CLIWatchdog.silenceSeconds } ?? false
    }
}
