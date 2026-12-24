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
        #expect(week.bars.filter(\.isChosen).count == 7)
        let month = TrendWindow(days: days, period: .thirtyDays, chosenDays: [], now: Self.now)
        #expect(month.bars.count == 30)
        #expect(month.bars.filter(\.isChosen).count == 30)
        #expect(month.before?.cost == 30)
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
        #expect(window.before?.cost == 0)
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
}
