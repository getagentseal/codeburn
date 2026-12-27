import Foundation
import Testing
@testable import CodeBurnMenubar

private func window(
    _ label: String,
    _ percent: Double,
    resetsAt: Date? = nil,
    fetchedAt: Date? = nil,
    storageLabel: String? = nil
) -> QuotaSummary.Window {
    QuotaSummary.Window(
        label: label, percent: percent, resetsAt: resetsAt, fetchedAt: fetchedAt, storageLabel: storageLabel
    )
}

private func quota(
    _ details: [QuotaSummary.Window],
    primary: QuotaSummary.Window? = nil,
    filter: ProviderFilter = .claude
) -> QuotaSummary {
    QuotaSummary(
        providerFilter: filter,
        connection: .connected,
        primary: primary,
        details: details,
        planLabel: "Max 20x",
        footerLines: []
    )
}

/// Claude's shape: a 5-hour window, the weekly window that is also `primary`,
/// and the per-model weekly rows that must never be read as a short window.
private func claudeQuota() -> QuotaSummary {
    let weekly = window("Weekly", 0.21)
    return quota(
        [window("5-hour", 0.64), weekly, window("Weekly · Opus", 0.08)],
        primary: weekly
    )
}

@Suite("Capacity Dock glance window")
struct CapacityDockGlanceWindowTests {
    // MARK: - Which window a kind names

    @Test("the billing horizon is the weekly window and the burst horizon is the 5-hour one")
    func resolvesBothHorizons() {
        let claude = claudeQuota()

        #expect(CapacityDockGlanceWindow.window(.billing, quota: claude)?.label == "Weekly")
        #expect(CapacityDockGlanceWindow.window(.burst, quota: claude)?.label == "5-hour")
        #expect(CapacityDockGlanceWindow.isSwitchable(quota: claude))
    }

    @Test("the billing horizon stays the app-wide headline definition")
    func billingMatchesHeadline() {
        let claude = claudeQuota()

        #expect(CapacityDockGlanceWindow.window(.billing, quota: claude) == claude.headlineWindow)
    }

    @Test("a per-model weekly row is never mistaken for a short window")
    func perModelWeeklyIsNotBurst() {
        // "Weekly · Opus" contains "Opus", not an hour or a session, but a
        // naive "first window that is not the headline" rule would pick it.
        let weekly = window("Weekly", 0.3)
        let summary = quota([weekly, window("Weekly · Opus", 0.9)], primary: weekly)

        #expect(CapacityDockGlanceWindow.window(.burst, quota: summary) == nil)
        #expect(!CapacityDockGlanceWindow.isSwitchable(quota: summary))
    }

    @Test("session, hourly and daily labels all count as the burst horizon")
    func burstLabelVariants() {
        for label in ["5-hour", "Hourly", "Hour", "Daily", "Current session", "Today"] {
            let monthly = window("Monthly", 0.4)
            let summary = quota([window(label, 0.7), monthly], primary: monthly)
            #expect(CapacityDockGlanceWindow.window(.burst, quota: summary)?.label == label)
            #expect(CapacityDockGlanceWindow.window(.billing, quota: summary)?.label == "Monthly")
        }
    }

    @Test("a window reported only as primary is still a candidate")
    func primaryOnlyIsACandidate() {
        let summary = quota([], primary: window("5-hour", 0.5))

        #expect(CapacityDockGlanceWindow.window(.burst, quota: summary)?.label == "5-hour")
    }

    // MARK: - Fallbacks

    @Test("a provider with one window shows it whichever horizon is stored")
    func singleWindowFallsBack() {
        // Cursor-shaped: one monthly window and nothing shorter.
        let monthly = window("Monthly", 0.55)
        let summary = quota([monthly], primary: monthly, filter: .grok)

        #expect(CapacityDockGlanceWindow.resolvedKind(preferred: .burst, quota: summary) == .billing)
        #expect(
            CapacityDockGlanceWindow.resolvedWindow(preferred: .burst, quota: summary) == monthly
        )
        #expect(
            CapacityDockGlanceWindow.resolvedWindow(preferred: .billing, quota: summary) == monthly
        )
        #expect(!CapacityDockGlanceWindow.isSwitchable(quota: summary))
    }

    @Test("a provider that only reports a short window resolves to it from either preference")
    func burstOnlyFallsBack() {
        // With no weekly or monthly row the headline rule picks the busiest
        // window, which here is the 5-hour one: both horizons agree, so there
        // is nothing to switch.
        let summary = quota([window("5-hour", 0.42)])

        #expect(CapacityDockGlanceWindow.resolvedWindow(preferred: .billing, quota: summary)?.label == "5-hour")
        #expect(CapacityDockGlanceWindow.resolvedWindow(preferred: .burst, quota: summary)?.label == "5-hour")
        #expect(!CapacityDockGlanceWindow.isSwitchable(quota: summary))
    }

    @Test("no quota at all stays unknown instead of inventing a window")
    func missingQuotaStaysUnknown() {
        #expect(CapacityDockGlanceWindow.resolvedWindow(preferred: .billing, quota: nil) == nil)
        #expect(CapacityDockGlanceWindow.resolvedWindow(preferred: .burst, quota: nil) == nil)
        #expect(!CapacityDockGlanceWindow.isSwitchable(quota: nil))
        // A disconnected provider has no windows yet; the click must not store
        // a horizon the user cannot see the effect of.
        let empty = QuotaSummary(
            providerFilter: .claude,
            connection: .disconnected,
            primary: nil,
            details: [],
            planLabel: nil,
            footerLines: []
        )
        #expect(CapacityDockGlanceWindow.next(after: .billing, quota: empty) == .billing)
    }

    // MARK: - Toggle policy

    @Test("the click alternates the two horizons for a provider that has both")
    func clickAlternates() {
        let claude = claudeQuota()

        let first = CapacityDockGlanceWindow.next(after: .billing, quota: claude)
        #expect(first == .burst)
        #expect(CapacityDockGlanceWindow.window(first, quota: claude)?.label == "5-hour")

        let second = CapacityDockGlanceWindow.next(after: first, quota: claude)
        #expect(second == .billing)
        #expect(CapacityDockGlanceWindow.window(second, quota: claude)?.label == "Weekly")
    }

    @Test("the click is a no-op when the provider has a single window")
    func clickIsNoOpWithOneWindow() {
        let monthly = window("Monthly", 0.55)
        let summary = quota([monthly], primary: monthly, filter: .grok)

        #expect(CapacityDockGlanceWindow.next(after: .billing, quota: summary) == .billing)
        // A stored burst preference this provider cannot honour normalizes to
        // what is actually drawn rather than flipping to a blank gauge.
        #expect(CapacityDockGlanceWindow.next(after: .burst, quota: summary) == .billing)
    }

    @Test("a stored horizon the provider stopped reporting switches back to a real one")
    func staleStoredHorizonRecovers() {
        // The user chose the 5-hour window, then moved to a plan that reports
        // only the weekly limit and a new 5-hour row later returns.
        let weeklyOnly = quota([window("Weekly", 0.3)])
        #expect(CapacityDockGlanceWindow.resolvedKind(preferred: .burst, quota: weeklyOnly) == .billing)
        #expect(CapacityDockGlanceWindow.next(after: .burst, quota: weeklyOnly) == .billing)

        let restored = claudeQuota()
        #expect(CapacityDockGlanceWindow.resolvedKind(preferred: .burst, quota: restored) == .burst)
    }

    // MARK: - Persistence

    private func defaults(_ testName: String = #function) -> (UserDefaults, String) {
        TestDefaults.make("CodeBurnMenubarTests.CapacityDockGlance.\(testName)")
    }

    // MARK: - A used-up limit

    private static let now = Date(timeIntervalSince1970: 1_800_000_000)

    private func label(
        _ details: [QuotaSummary.Window],
        preferred: CapacityDockGlanceWindowKind = .billing
    ) -> String {
        CapacityDockGlanceWindow.gauge(preferred: preferred, quota: quota(details), now: Self.now)
            .label(now: Self.now)
    }

    private func minutes(_ value: Double) -> Date { Self.now.addingTimeInterval(value * 60) }

    @Test("a full 5-hour limit is not hidden behind a week at 42%")
    func fullLimitWins() {
        let week = window("Weekly", 0.42, resetsAt: minutes(4000))
        let full = window("5-hour", 1, resetsAt: minutes(48))
        let gauge = CapacityDockGlanceWindow.gauge(preferred: .billing, quota: quota([full, week]), now: Self.now)

        #expect(gauge == .full(full, until: minutes(48)))
        #expect(gauge.percent == 1)
        #expect(label([full, week]) == "48m")
        #expect(label([window("5-hour", 0.996, resetsAt: minutes(48)), week]) == "42%")
        #expect(label([window("5-hour", 0.2), window("Weekly", 1, resetsAt: minutes(48))], preferred: .burst) == "48m")
    }

    @Test("the wait is one unit", arguments: [
        (0.2, "1m"), (48.9, "48m"), (59.5, "59m"), (60.0, "1h"), (61.0, "2h"), (134.0, "3h"), (1380.0, "23h"), (1381.0, "1d"),
        (1500.0, "2d"),
    ] as [(Double, String)])
    func waitIsOneUnit(wait: Double, expected: String) {
        #expect(label([window("5-hour", 1, resetsAt: minutes(wait))]) == expected)
    }

    @Test("with several full limits work resumes at the last reset")
    func lastResetCounts() {
        #expect(label([
            window("5-hour", 1, resetsAt: minutes(48)), window("Weekly", 1, resetsAt: minutes(3 * 24 * 60)),
        ]) == "3d")
    }

    @Test("a full limit without a usable reset time says Full")
    func fullWithoutReset() {
        let week = window("Weekly", 0.42)
        #expect(label([window("5-hour", 1), week]) == "Full")
        #expect(label([window("5-hour", 1), window("Weekly", 1, resetsAt: minutes(48))]) == "Full")
        #expect(label([window("5-hour", 1, resetsAt: minutes(-5), fetchedAt: minutes(-1)), week]) == "Full")
    }

    @Test("a full reading from before the reset is unknown, never fine")
    func elapsedResetIsUnknown() {
        let old = window("5-hour", 1, resetsAt: minutes(-1), fetchedAt: minutes(-3))
        let gauge = CapacityDockGlanceWindow.gauge(preferred: .billing, quota: quota([old, window("Weekly", 0.42)]), now: Self.now)

        #expect(gauge == .unknown)
        #expect(gauge.percent == nil)
        #expect(gauge.label(now: Self.now) == "--")
        #expect(label([old, window("Weekly", 1, resetsAt: minutes(48))]) == "48m")
    }

    @Test("one full model does not stop the whole tool")
    func fullModelAlone() {
        let week = window("Weekly", 0.42)
        #expect(label([week, window("Weekly · Opus", 1, resetsAt: minutes(48))]) == "42%")
        #expect(label([week, window("Auto", 1, resetsAt: minutes(48))]) == "42%")
        #expect(label([window("5-hour", 1, resetsAt: minutes(48)), window("Weekly · Opus", 0)]) == "48m")
    }

    @Test("a model group's own short limit counts for the group on the gauge")
    func fullGroupLimit() {
        let week = window("Gemini Models · Weekly limit", 0.42)
        #expect(label([week, window("Gemini Models · Five hour limit", 1, resetsAt: minutes(48))]) == "48m")
        #expect(label([week, window("Claude and GPT models · Five hour limit", 1, resetsAt: minutes(48))]) == "42%")
    }

    @Test("a full limit of the whole tool is not stretched by a model that resets later")
    func fullModelDoesNotStretchTheWait() {
        let day = 24.0 * 60
        let week = window("Weekly", 1, resetsAt: minutes(day))
        #expect(label([week, window("Weekly · Opus", 1, resetsAt: minutes(5 * day))]) == "1d")
        #expect(label([week, window("Weekly · Opus", 1)]) == "1d")
    }

    @Test("with every model full, work resumes with the first model to reset")
    func firstModelToResetCounts() {
        #expect(label([window("large", 1, resetsAt: minutes(1200)), window("small", 1, resetsAt: minutes(120))]) == "2h")
        #expect(label([window("large", 1), window("small", 1, resetsAt: minutes(120))]) == "2h")
        #expect(label([window("large", 1, resetsAt: minutes(1200)), window("small", 0.1)]) == "20h")
        #expect(label([
            window("large", 1, resetsAt: minutes(1200)),
            window("small", 1, resetsAt: minutes(-1), fetchedAt: minutes(-3)),
        ]) == "--")
        #expect(label([window("Premium requests", 1), window("Chat", 0)]) == "Full")
    }

    @Test("a pool with room keeps work going past a full month")
    func poolWithRoom() {
        let month = window("Monthly", 1, resetsAt: minutes(600))
        let auto = window("Auto", 1, resetsAt: minutes(600))
        #expect(label([month, auto, window("On-demand", 0.2)]) == "100%")
        #expect(label([month, auto, window("On-demand", 1, resetsAt: minutes(600))]) == "10h")
        #expect(label([month, window("Something new", 0.1)]) == "10h")

        let ended = window("Monthly", 1, resetsAt: minutes(-1), fetchedAt: minutes(-3))
        #expect(label([ended, window("On-demand", 0.2)]) == "--")
    }

    @Test("a full model gives no wait while the tool itself has room")
    func fullModelWithoutAWeek() {
        #expect(label([window("5-hour", 0.2), window("Model · Weekly", 1, resetsAt: minutes(600))]) == "100%")
    }

    @Test("short limits without a familiar name count too")
    func unusualShortLimits() {
        let week = window("Weekly", 0.42)
        #expect(label([week, window("90-min", 1, resetsAt: minutes(48))]) == "48m")
        #expect(label([week, window("30-day", 1, resetsAt: minutes(48))]) == "48m")
        #expect(label([week, window("Rate Limit", 1, resetsAt: minutes(48))]) == "48m")
        #expect(label([week, window("Model-mini · Weekly", 1, resetsAt: minutes(48))]) == "42%")
    }

    @Test("a full allowance counts in every language")
    func fullAllowanceIsLanguageFree() {
        let allowance = window(
            "Limite d'usage mensuelle · limite atteinte", 1, resetsAt: minutes(48), storageLabel: "Monthly usage limit"
        )
        #expect(label([window("Weekly", 0.42), allowance]) == "48m")
    }

    @Test("a click still leaves the short horizon when only the other group's week is full")
    func otherGroupFullStaysSwitchable() {
        let summary = quota([
            window("Large · Weekly limit", 1, resetsAt: minutes(4000)), window("Small · Five hour limit", 0.6),
            window("Small · Weekly limit", 0.4), window("Large · Five hour limit", 0.2),
        ])

        #expect(CapacityDockGlanceWindow.isSwitchable(quota: summary, now: Self.now))
        #expect(CapacityDockGlanceWindow.next(after: .burst, quota: summary) == .billing)
    }

    @Test("a gauge held by a full limit has nothing to switch to")
    func fullLimitIsNotSwitchable() {
        let summary = quota([window("5-hour", 1, resetsAt: minutes(48)), window("Weekly", 0.42)])

        #expect(!CapacityDockGlanceWindow.isSwitchable(quota: summary, now: Self.now))
        #expect(CapacityDockGlanceWindow.isSwitchable(quota: claudeQuota(), now: Self.now))
    }

    // MARK: - The reset line

    private func resetLine(
        _ details: [QuotaSummary.Window],
        runsOutIn: TimeInterval? = nil,
        now: Date = Date()
    ) -> CapacityDockResetLine? {
        CapacityDockGlanceWindow.gauge(preferred: .billing, quota: quota(details), now: now)
            .resetLine(runsOutAt: runsOutIn.map { now.addingTimeInterval($0) }, now: now)
    }

    @Test("the line counts down to the reset of the window on the gauge")
    func resetLineShowsTheWait() {
        let now = Date()
        let week = window("Weekly", 0.42, resetsAt: now.addingTimeInterval(2 * 3600 + 14 * 60 + 30))
        let short = window("5-hour", 0.2, resetsAt: now.addingTimeInterval(600))

        #expect(resetLine([short, week], now: now) == CapacityDockResetLine(text: "2h 14m", runsOut: false))
    }

    @Test("running out before the reset replaces the wait")
    func resetLineShowsTheRunOut() {
        let noon = Calendar.current.startOfDay(for: Date()).addingTimeInterval(12 * 3600)
        let week = window("Weekly", 0.8, resetsAt: noon.addingTimeInterval(3 * 86400))
        let clock = QuotaPace.clockLabel(noon.addingTimeInterval(3600), now: noon)
        let weekday = DateFormatter()
        weekday.dateFormat = "EEE"
        let tomorrow = weekday.string(from: noon.addingTimeInterval(86400))

        #expect(resetLine([week], runsOutIn: 3600, now: noon) == CapacityDockResetLine(text: "out \(clock)", runsOut: true))
        #expect(resetLine([week], runsOutIn: 86400, now: noon) == CapacityDockResetLine(text: "out \(tomorrow)", runsOut: true))
        #expect(resetLine([week], runsOutIn: 4 * 86400, now: noon)?.runsOut == false)
        #expect(resetLine([week], runsOutIn: -60, now: noon) == nil)

        let month = window("30-day", 0.8, resetsAt: noon.addingTimeInterval(20 * 86400))
        #expect(resetLine([month], runsOutIn: 5 * 86400, now: noon)?.runsOut == true)
        #expect(resetLine([month], runsOutIn: 7 * 86400, now: noon)?.runsOut == false)
    }

    @Test("no line for an unknown or past reset, or beside a full limit")
    func resetLineStaysEmpty() {
        let now = Date()
        #expect(resetLine([]) == nil)
        #expect(resetLine([window("Weekly", 0.42)], runsOutIn: 60) == nil)
        #expect(resetLine([window("Weekly", 0.42, resetsAt: now.addingTimeInterval(-60))]) == nil)
        #expect(resetLine([window("Weekly", 1, resetsAt: now.addingTimeInterval(600))]) == nil)
    }

    @Test("the reset line is off until chosen, and needs the 80% size")
    func resetLinePreference() {
        let (defaults, suiteName) = defaults()
        defer { TestDefaults.forget(suiteName) }
        func hasLine(atScale scale: Double) -> Bool {
            CapacityDockPreferences.setScale(scale, defaults: defaults)
            return CapacityDockPreferences.load(defaults: defaults).hasResetLine
        }

        #expect(!hasLine(atScale: 1.2))
        CapacityDockPreferences.setShowsResetTime(true, defaults: defaults)
        #expect(hasLine(atScale: 1.2))
        #expect(hasLine(atScale: 0.6 + 4 * 0.05))
        #expect(!hasLine(atScale: 0.75))
        #expect(!hasLine(atScale: 0.6))
    }

    // MARK: - Preferences

    @Test("the glance window defaults to the billing horizon for every provider")
    func defaultsToBilling() {
        let (defaults, suiteName) = defaults()
        defer { TestDefaults.forget(suiteName) }

        let snapshot = CapacityDockPreferences.load(defaults: defaults)
        #expect(snapshot.glanceWindows.isEmpty)
        #expect(snapshot.glanceWindow(for: .claude) == .billing)
        #expect(snapshot.glanceWindow(for: .codex) == .billing)
    }

    @Test("the glance window round-trips per provider")
    func roundTripsPerProvider() {
        let (defaults, suiteName) = defaults()
        defer { TestDefaults.forget(suiteName) }

        CapacityDockPreferences.setGlanceWindow(.burst, for: .claude, defaults: defaults)
        var snapshot = CapacityDockPreferences.load(defaults: defaults)
        #expect(snapshot.glanceWindow(for: .claude) == .burst)
        // One provider's choice must not move another's.
        #expect(snapshot.glanceWindow(for: .codex) == .billing)

        CapacityDockPreferences.setGlanceWindow(.burst, for: .codex, defaults: defaults)
        CapacityDockPreferences.setGlanceWindow(.billing, for: .claude, defaults: defaults)
        snapshot = CapacityDockPreferences.load(defaults: defaults)
        #expect(snapshot.glanceWindow(for: .claude) == .billing)
        #expect(snapshot.glanceWindow(for: .codex) == .burst)
    }

    @Test("the glance window persists independently of the other dock preferences")
    func persistsIndependently() {
        let (defaults, suiteName) = defaults()
        defer { TestDefaults.forget(suiteName) }

        CapacityDockPreferences.setGlanceWindow(.burst, for: .claude, defaults: defaults)
        CapacityDockPreferences.setGaugeShape(.circle, defaults: defaults)
        CapacityDockPreferences.setPreferredProvider(.claude, defaults: defaults)

        let snapshot = CapacityDockPreferences.load(defaults: defaults)
        #expect(snapshot.glanceWindow(for: .claude) == .burst)
        #expect(snapshot.gaugeShape == .circle)
        #expect(snapshot.theme == .graphite)
    }

    @Test("stored entries for unknown providers and unknown horizons are dropped")
    func ignoresForeignStoredValues() {
        let (defaults, suiteName) = defaults()
        defer { TestDefaults.forget(suiteName) }

        let stored: [String: Any] = [
            "claude": "burst",
            "not-a-provider": "burst",
            "codex": "fortnightly",
            "gemini": 7,
        ]
        defaults.set(stored, forKey: CapacityDockPreferences.glanceWindowsKey)

        let snapshot = CapacityDockPreferences.load(defaults: defaults)
        #expect(snapshot.glanceWindows == ["claude": .burst])
        #expect(snapshot.glanceWindow(for: .codex) == .billing)
        #expect(snapshot.glanceWindow(for: .gemini) == .billing)
    }
}
