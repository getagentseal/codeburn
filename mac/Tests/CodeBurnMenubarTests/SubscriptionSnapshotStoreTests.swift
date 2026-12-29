import Foundation
import Testing
@testable import CodeBurnMenubar

@Suite("Subscription snapshot store")
struct SubscriptionSnapshotStoreTests {
    private let now = Date(timeIntervalSince1970: 1_800_000_000)

    /// How the menubar reads `resets_at`: with its microseconds.
    private func reset(_ text: String) -> Date {
        ClaudeSubscriptionService.parseDate(text)!
    }

    /// What the file gives back: `.iso8601` keeps whole seconds.
    private func roundTripped(_ all: [SubscriptionSnapshot]) throws -> [SubscriptionSnapshot] {
        let encoder = JSONEncoder()
        encoder.dateEncodingStrategy = .iso8601
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        return try decoder.decode([SubscriptionSnapshot].self, from: encoder.encode(all))
    }

    private func snapshot(_ key: String, _ percent: Double, _ resetsAt: Date) -> SubscriptionSnapshot {
        SubscriptionSnapshot(windowKey: key, percent: percent, resetsAt: resetsAt, capturedAt: now, effectiveTokens: nil)
    }

    private func record(_ readings: [(String, Double, String)]) throws -> [SubscriptionSnapshot] {
        try readings.reduce([]) { stored, reading in
            try roundTripped(SubscriptionSnapshotStore.merging(
                snapshot(reading.0, reading.1, reset(reading.2)), into: stored, now: now
            ))
        }
    }

    @Test("readings of one cycle share an entry although resets_at jitters")
    func oneEntryPerCycle() throws {
        let stored = try record([
            ("seven_day", 40, "2026-07-03T06:59:59.599658+00:00"),
            ("seven_day", 88, "2026-07-03T06:59:59.457220+00:00"),
            ("seven_day", 2, "2026-07-10T06:59:59.912345+00:00"),
            ("seven_day", 3, "2026-07-10T07:00:00.104512+00:00"),
            ("seven_day", 1, "2026-07-10T07:00:00.231877+00:00"),
        ])
        #expect(stored.map(\.percent) == [88, 3])
    }

    @Test("the prior cycle is last cycle, not an earlier reading of this one")
    func priorCycleSkipsTheCurrentCycle() throws {
        let stored = try record([
            ("seven_day", 88, "2026-07-03T06:59:59.457220+00:00"),
            ("seven_day", 2, "2026-07-10T06:59:59.912345+00:00"),
        ])
        let final = SubscriptionSnapshotStore.priorCycleFinal(
            in: stored, windowKey: "seven_day", currentResetsAt: reset("2026-07-10T06:59:59.912345+00:00")
        )
        #expect(final == 88)
        let acrossASecond = SubscriptionSnapshotStore.priorCycleFinal(
            in: stored, windowKey: "seven_day", currentResetsAt: reset("2026-07-10T07:00:00.104512+00:00")
        )
        #expect(acrossASecond == 88)
    }

    @Test("back-to-back five-hour cycles stay apart")
    func shortCyclesStayApart() throws {
        let stored = try record([
            ("five_hour", 70, "2026-07-10T02:00:00.500000+00:00"),
            ("five_hour", 1, "2026-07-10T07:00:00.500000+00:00"),
        ])
        #expect(stored.map(\.percent) == [70, 1])
        let final = SubscriptionSnapshotStore.priorCycleFinal(
            in: stored, windowKey: "five_hour", currentResetsAt: reset("2026-07-10T07:00:00.500000+00:00")
        )
        #expect(final == 70)
    }

    @Test("no earlier cycle means no prior final")
    func noPriorCycle() throws {
        let stored = try record([("seven_day", 5, "2026-07-10T06:59:59.912345+00:00")])
        let final = SubscriptionSnapshotStore.priorCycleFinal(
            in: stored, windowKey: "seven_day", currentResetsAt: reset("2026-07-10T07:00:00.104512+00:00")
        )
        #expect(final == nil)
    }
}
