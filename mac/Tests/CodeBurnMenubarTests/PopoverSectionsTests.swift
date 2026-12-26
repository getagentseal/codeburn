import AppKit
import Foundation
import SwiftUI
import Testing
@testable import CodeBurnMenubar

@Suite("Popover sections")
@MainActor
struct PopoverSectionsTests {
    private static let now = Date(timeIntervalSince1970: 1_798_113_600) // 2026-12-24 12:00 UTC

    private func day(_ daysAgo: Int, cost: Double, tokens: Int = 0) -> DailyHistoryEntry {
        DailyHistoryEntry(
            date: key(daysAgo), cost: cost, savingsUSD: 0, calls: 1,
            inputTokens: tokens, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, topModels: []
        )
    }

    private func key(_ daysAgo: Int) -> String {
        AppStore.dayString(from: Calendar.current.date(byAdding: .day, value: -daysAgo, to: Self.now) ?? Self.now)
    }

    @Test("every icon is in the bundle")
    func icons() {
        for icon in PopoverIcon.allCases {
            #expect(icon.image?.isTemplate == true, "\(icon.rawValue)")
        }
    }

    @Test("today is one bar among the days before it")
    func trendToday() {
        let days = (0..<60).map { day($0, cost: 2) }
        let window = TrendWindow(days: days, period: .today, chosenDays: [], now: Self.now)
        #expect(window.bars.count == 19)
        #expect(window.countToToday == 19)
        #expect(window.bars.filter(\.isChosen).map(\.date) == [key(0)])
        #expect(window.before?.cost == 38)
    }

    @Test("a longer period marks its own days and compares with as many before")
    func trendPeriods() {
        let days = (0..<100).map { day($0, cost: 1) }
        let week = TrendWindow(days: days, period: .sevenDays, chosenDays: [], now: Self.now)
        #expect(week.bars.count == 19)
        #expect(week.bars.filter(\.isChosen).count == 8)
        let month = TrendWindow(days: days, period: .thirtyDays, chosenDays: [], now: Self.now)
        #expect(month.bars.count == 31)
        #expect(month.bars.filter(\.isChosen).count == 31)
        #expect(month.before?.cost == 31)
    }

    @Test("an average is over the time since the first recorded day")
    func recordedTime() {
        let days = (0..<21).map { day($0, cost: 1) }
        func recorded(_ days: [DailyHistoryEntry], _ period: Period) -> Int {
            TrendWindow(days: days, period: period, chosenDays: [], now: Self.now).recordedCount
        }
        #expect(recorded(days, .all) == 3)
        #expect(recorded(days, .lifetime) == 3)
        #expect(recorded(days, .thirtyDays) == 21)
        #expect(recorded(days, .today) == 19)
        #expect(recorded([], .all) == 1)
        // A pause after the first day counts.
        #expect(recorded([day(0, cost: 1), day(20, cost: 1)], .thirtyDays) == 21)
    }

    @Test("six months are drawn in weeks that hold every day once")
    func trendWeeks() {
        let days = (0..<182).map { day($0, cost: 1, tokens: 10) }
        let window = TrendWindow(days: days, period: .all, chosenDays: [], now: Self.now)
        #expect(window.unit == .week)
        #expect(window.bars.count == 26)
        #expect(window.bars.allSatisfy { $0.cost == 7 && $0.tokens == 70 })
        #expect(window.bars.last?.date == key(6))
    }

    @Test("chosen days are marked, and days from long ago are shown with the days around them")
    func trendChosenDays() {
        let days = (0..<200).map { day($0, cost: 1) }
        let recent = TrendWindow(days: days, period: .today, chosenDays: [key(3), key(25)], now: Self.now)
        #expect(recent.bars.count == 26)
        #expect(recent.bars.filter(\.isChosen).map(\.date) == [key(25), key(3)])

        let old = TrendWindow(days: days, period: .today, chosenDays: [key(150)], now: Self.now)
        #expect(old.countToToday == nil)
        #expect(old.bars.count >= TrendWindow.shortest)
        #expect(old.bars.filter(\.isChosen).map(\.date) == [key(150)])
    }

    @Test("a day nobody used is an empty bar, not a missing one")
    func trendGaps() {
        let window = TrendWindow(days: [day(2, cost: 5)], period: .today, chosenDays: [], now: Self.now)
        #expect(window.bars.count == 19)
        #expect(window.bars.reduce(0) { $0 + $1.cost } == 5)
    }

    @Test("the days before are compared only when they were recorded")
    func trendShortHistory() {
        func before(_ count: Int) -> Double? {
            TrendWindow(days: (0..<count).map { day($0, cost: 1) }, period: .today, chosenDays: [], now: Self.now).before?.cost
        }
        #expect(before(25) == nil)
        #expect(before(37) == nil)
        #expect(before(38) == 19)
    }

    @Test("chosen days far apart are all on the chart, in weeks")
    func trendFarApartDays() {
        let days = (0..<300).map { day($0, cost: 1) }
        for oldest in [60, 82, 200] {
            let window = TrendWindow(days: days, period: .today, chosenDays: [key(oldest), key(1)], now: Self.now)
            #expect(window.unit == (oldest == 60 ? .day : .week))
            #expect(window.bars.filter(\.isChosen).count == 2, "\(oldest)")
            #expect(window.lastDay == key(0))
        }
    }

    private func window(_ percent: Double, resetsIn: TimeInterval, readAgo: TimeInterval) -> QuotaSummary.Window {
        .init(
            label: "Weekly", percent: percent, resetsAt: Self.now + resetsIn, windowSeconds: 604_800,
            fetchedAt: Self.now - readAgo
        )
    }

    @Test("a limit is marked from where the flame turns orange, or earlier when asked for")
    func fillLevels() {
        #expect(FillLevel(fraction: 0.69, warnAt: 90) == .calm)
        #expect(FillLevel(fraction: 0.7, warnAt: 90) == .tight)
        #expect(FillLevel(fraction: 0.5, warnAt: 50) == .tight)
        #expect(FillLevel(fraction: 0.95, warnAt: 90) == .full)
    }

    @Test("an old reading has no even pace")
    func evenPace() {
        #expect(window(0.5, resetsIn: 302_400, readAgo: 60).evenPace(now: Self.now) == 0.5)
        #expect(window(0.5, resetsIn: 302_400, readAgo: 86_400).evenPace(now: Self.now) == nil)
    }

    @Test("a window that was reset since it was read is not known any more")
    func resetSinceRead() {
        #expect(window(0.93, resetsIn: -60, readAgo: 3_600).hasReset(now: Self.now))
        #expect(!window(0.93, resetsIn: -60, readAgo: 30).hasReset(now: Self.now))
        #expect(!window(0.93, resetsIn: 60, readAgo: 3_600).hasReset(now: Self.now))

        let past = QuotaSummary.Window(label: "5-hour", percent: 0.97, resetsAt: Date() - 60)
        let running = QuotaSummary.Window(label: "Weekly", percent: 0.4, resetsAt: Date() + 3_600)
        let quota = QuotaSummary(
            providerFilter: .claude, connection: .stale, primary: running, details: [past, running],
            planLabel: nil, footerLines: []
        )
        #expect(quota.worstWindow == running)
        #expect(!quota.isTight)
    }

    @Test("the flame does not warn about a window that was reset since it was read")
    func flameAfterReset() {
        let store = AppStore()
        store.subscriptionLoadState = .loaded
        func usage(resetsAt: Date) -> SubscriptionUsage {
            SubscriptionUsage(
                tier: .pro, rawTier: nil, fiveHourPercent: 97, fiveHourResetsAt: resetsAt,
                sevenDayPercent: 10, sevenDayResetsAt: Date() + 86_400, sevenDayOpusPercent: nil, sevenDayOpusResetsAt: nil,
                sevenDaySonnetPercent: nil, sevenDaySonnetResetsAt: nil, scopedWeekly: [], fetchedAt: Date() - 3_600
            )
        }
        store.subscription = usage(resetsAt: Date() + 60)
        #expect(store.aggregateQuotaStatus.severity == .danger)
        store.subscription = usage(resetsAt: Date() - 60)
        #expect(store.aggregateQuotaStatus.severity == .normal)
    }

    @Test("a nearly used up limit is named above the sections, unless they show it")
    func tightLimitIsNamed() {
        let store = AppStore()
        store.suppressRefreshesForTesting()
        func usage(fiveHours: Double, week: Double, model: Double = 0, resetsAt: Date = Date() + 86_400) -> SubscriptionUsage {
            SubscriptionUsage(
                tier: .pro, rawTier: nil, fiveHourPercent: fiveHours, fiveHourResetsAt: Date() + 3_600,
                sevenDayPercent: week, sevenDayResetsAt: resetsAt, sevenDayOpusPercent: nil, sevenDayOpusResetsAt: nil,
                sevenDaySonnetPercent: nil, sevenDaySonnetResetsAt: nil,
                scopedWeekly: [.init(label: "Fable", percent: model, resetsAt: resetsAt)], fetchedAt: Date() - 60
            )
        }
        store.subscriptionLoadState = .loaded
        store.subscription = usage(fiveHours: 30, week: 40)
        #expect(store.tightLimits(besides: [.trend]).isEmpty)

        store.subscription = usage(fiveHours: 82, week: 91)
        #expect(store.tightLimits(besides: [.trend]).map(\.name) == ["Claude"])
        #expect(store.tightLimits(besides: [.trend]).first?.percent == 91)
        #expect(store.tightLimits(besides: [.limits]).isEmpty)
        store.switchTo(provider: .claude)
        #expect(store.tightLimits(besides: [.limits]).isEmpty)
        store.switchTo(provider: .codex)
        #expect(store.tightLimits(besides: [.limits]).count == 1)

        store.subscription = usage(fiveHours: 10, week: 20, model: 96)
        #expect(store.tightLimits(besides: []).first?.windowLabel?.contains("Fable") == true)
        store.subscription = usage(fiveHours: 10, week: 97, resetsAt: Date() - 30)
        #expect(store.tightLimits(besides: []).isEmpty)
        store.subscriptionLoadState = .notBootstrapped
        #expect(store.tightLimits(besides: []).isEmpty)
    }

    @Test("large amounts drop what does not fit instead of being cut")
    func shortAmounts() {
        #expect(0.42.asShortCurrency() == 0.42.asCompactCurrency())
        #expect(!24_999.45.asShortCurrency().contains(".45"))
        #expect(3_456_789.0.asShortCurrency().contains("M"))
        #expect(24_999.asShortCount() == 24_999.asThousandsSeparated())
        #expect(12_345_678.asShortCount() == "12.3M")
    }

    @Test("choices are equally wide until one needs more")
    func equalShares() {
        #expect(EqualShares.widths(needed: [10, 20, 30], total: 120) == [40, 40, 40])
        #expect(EqualShares.widths(needed: [70, 10, 20], total: 120) == [70, 25, 25])
        #expect(EqualShares.widths(needed: [70, 26, 10], total: 120) == [70, 26, 24])
        #expect(EqualShares.widths(needed: [100, 100], total: 50) == [25, 25])
        #expect(EqualShares.widths(needed: [], total: 50) == [])
    }

    @Test("the window is as high as its content, up to its limit")
    func cappedColumn() {
        func height(_ content: CGFloat) -> CGFloat {
            let view = CappedColumn(limit: 300) {
                Color.red.frame(height: 40)
                ScrollView { Color.blue.frame(height: content) }
                    .layoutValue(key: CappedColumn.Scrolls.self, value: true)
                Color.green.frame(height: 30)
            }
            .frame(width: 200)
            return NSHostingView(rootView: view).fittingSize.height
        }
        #expect(height(100) == 170)
        #expect(height(100.5) == 171)
        #expect(height(900) == 300)
    }

    @Test("limits that are read again stay as they were until the answer is there")
    func settledLimits() {
        let store = AppStore()
        let expired = SubscriptionLoadState.terminalFailure(reason: "expired")
        store.geminiLoadState = expired
        for reading in [SubscriptionLoadState.bootstrapping, .loading] {
            store.geminiLoadState = reading
            #expect(store.settledLimitsStates[.gemini] == expired)
            #expect(store.settledQuotaSummary(for: .gemini)?.connection == .terminalFailure(reason: "expired"))
        }
        #expect(store.quotaSummary(for: .gemini)?.connection == .loading)
        store.geminiLoadState = .noCredentials
        #expect(store.settledQuotaSummary(for: .gemini) == nil)

        store.geminiLoadState = .loading
        #expect(store.settledQuotaSummary(for: .gemini) == nil)
        store.geminiLoadState = expired
        #expect(store.settledQuotaSummary(for: .gemini)?.connection == .terminalFailure(reason: "expired"))
    }

    @Test("the first read of a tool's limits shows as loading")
    func firstRead() {
        let store = AppStore()
        for start in [SubscriptionLoadState.dormant, .notBootstrapped] {
            store.geminiLoadState = start
            store.geminiLoadState = .loading
            #expect(store.settledQuotaSummary(for: .gemini)?.connection == .loading)
            store.geminiLoadState = .loaded
        }
    }

    @Test("limits that could not be read do not say they are loading")
    func failedRead() {
        let store = AppStore()
        store.geminiLoadState = .failed
        let quota = store.settledQuotaSummary(for: .gemini)
        #expect(quota?.connection == .transientFailure)
        #expect(quota?.missingReason == L("Couldn't load plan data"))
        #expect(store.quotaSummary(for: .gemini)?.connection == .loading)
    }

    @Test("a background read that ends late does not write over a new connection")
    func lateRead() async {
        let (defaults, suite) = TestDefaults.make("codeburn-late-read")
        defer { TestDefaults.forget(suite) }
        let reads = LateRead()
        let store = AppStore(copilotQuotaRuntime: CopilotQuotaRuntime(
            hasCredential: { true }, refresh: { try await reads.next() }, disconnectService: {}, defaults: defaults
        ))
        store.copilotLoadState = .terminalFailure(reason: "expired")
        let background = Task { await store.refreshCopilotReportingSuccess() }
        while await !reads.isWaiting { await Task.yield() }
        #expect(store.copilotLoadState == .loading)

        await store.connectQuotaProvider(.copilot)
        #expect(store.copilotLoadState == .loaded)
        await reads.fail()
        #expect(await background.value == false)
        #expect(store.copilotLoadState == .loaded)
    }

    @Test("an expired login says once what to do")
    func missingReason() {
        func text(_ tool: ProviderFilter, _ reason: String?) -> String {
            QuotaSummary(
                providerFilter: tool, connection: .terminalFailure(reason: reason),
                primary: nil, details: [], planLabel: nil, footerLines: []
            ).missingReason
        }
        let gemini = GeminiSubscriptionService.FetchError.tokenExpired.errorDescription
        #expect(text(.gemini, gemini) == gemini)
        for (tool, reason) in [(ProviderFilter.gemini, "Gemini quota fetch failed (HTTP 403)."), (.claude, "No refresh token available; reconnect required."), (.codex, "Token refresh failed. Error 400")] {
            #expect(text(tool, reason) == "\(reason) \(ProviderReconnectPresentation(provider: tool).instruction)")
        }
        #expect(text(.gemini, nil).hasSuffix(ProviderReconnectPresentation(provider: .gemini).instruction))
    }

    @Test("the window is solid until glass is chosen, and keeps the choice")
    func look() {
        let (defaults, suite) = TestDefaults.make("codeburn-look")
        defer { TestDefaults.forget(suite) }
        let state = ThemeState(defaults: defaults)
        #expect(state.look == .solid)
        state.look = .glass
        #expect(ThemeState(defaults: defaults).look == .glass)
        defaults.set("something else", forKey: ThemeState.lookKey)
        #expect(ThemeState(defaults: defaults).look == .solid)
    }

    @Test("a solid ground lies behind the content of its window and goes with it")
    func ground() throws {
        try #require(ThemeState.shared.look == .solid)
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 100, height: 100), styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = NSHostingView(rootView: Color.clear.frame(width: 100, height: 100).popoverGround())
        window.contentView?.layoutSubtreeIfNeeded()
        let content = try #require(window.contentView)
        let frame = try #require(content.superview)
        func grounds() -> [Int] {
            frame.subviews.indices.filter { frame.subviews[$0] !== content && frame.subviews[$0].className.contains("PopoverGround") }
        }
        let index = try #require(frame.subviews.firstIndex(of: content))
        #expect(grounds().count == 1)
        #expect(grounds().allSatisfy { $0 < index })
        window.contentView = nil
        #expect(grounds().isEmpty)
    }
}

/// The first read waits until it is told to fail, the next one works at once.
private actor LateRead {
    private var waiting: CheckedContinuation<Void, Never>?
    var isWaiting: Bool { waiting != nil }

    func next() async throws -> CopilotUsage {
        if waiting == nil {
            await withCheckedContinuation { waiting = $0 }
            throw CopilotSubscriptionService.FetchError.tokenRejected
        }
        return CopilotUsage(
            details: [.init(label: "Premium requests", usedPercent: 30, resetsAt: nil)],
            plan: "pro", fetchedAt: Date()
        )
    }

    func fail() { waiting?.resume() }
}
