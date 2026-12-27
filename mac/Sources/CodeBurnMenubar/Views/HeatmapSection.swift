import AppKit
import SwiftUI

// Cached formatters and a calendar to avoid allocating fresh ones on every
// SwiftUI body re-eval. Hover scrubbing on the trend bars triggers many
// re-evals per second; a fresh DateFormatter / Calendar each time was a
// measurable hot spot.
private let yyyymmdd: DateFormatter = {
    let f = DateFormatter()
    f.dateFormat = "yyyy-MM-dd"
    f.locale = Locale(identifier: "en_US_POSIX")
    f.timeZone = .autoupdatingCurrent
    return f
}()

// Display-only, so they follow the user's locale (a template, not a fixed
// pattern). `yyyymmdd` above stays en_US_POSIX: it parses and builds data keys.
private let prettyDayFormat: DateFormatter = {
    let f = DateFormatter()
    f.setLocalizedDateFormatFromTemplate("EEE MMM d")
    return f
}()

private let mmmDayFormat: DateFormatter = {
    let f = DateFormatter()
    f.setLocalizedDateFormatFromTemplate("MMM d")
    f.timeZone = .autoupdatingCurrent
    return f
}()

private let monthFormat: DateFormatter = {
    let f = DateFormatter()
    f.setLocalizedDateFormatFromTemplate("MMM")
    f.timeZone = .autoupdatingCurrent
    return f
}()

private let gregorianCalendar: Calendar = {
    var c = Calendar(identifier: .gregorian)
    c.timeZone = .autoupdatingCurrent
    return c
}()

private func prettyDate(_ ymd: String) -> String {
    yyyymmdd.date(from: ymd).map(prettyDayFormat.string(from:)) ?? ymd
}

private func shortDate(_ ymd: String) -> String {
    yyyymmdd.date(from: ymd).map(mmmDayFormat.string(from:)) ?? ymd
}

private func signedPercent(_ value: Double) -> String {
    (value >= 0 ? "+" : "") + String(format: "%.0f%%", value)
}

extension AppStore {
    /// The chosen period or days, in the words the window uses.
    var selectionName: String {
        let days = selectedDays.sorted()
        guard let first = days.first, let last = days.last else { return selectedPeriod.displayLabel }
        guard days.count > 1 else { return shortDate(first) }
        return L("%lld days", days.count) + " · " + L("%1$@ to %2$@", shortDate(first), shortDate(last))
    }
}

extension Int {
    /// "15.5M", "980K", "742".
    @MainActor func asShortTokens() -> String { Double(self).asCompactTokens() }
}

// MARK: - Trend

func trendUsesTokens(showTokens: Bool, totalTokens: Double) -> Bool {
    showTokens && totalTokens > 0
}

struct TrendBar: Identifiable, Equatable {
    var id: String { date }
    /// The day, or the first day of a week.
    let date: String
    let cost: Double
    let tokens: Double
    /// Part of the period or the days that are chosen.
    let isChosen: Bool
    let models: [Model]

    struct Model: Equatable {
        let name: String
        let cost: Double
        let tokens: Int
    }
}

/// The days the trend chart draws: at least 19 of them, so one day is never
/// alone, and weeks once days would be too thin to point at.
struct TrendWindow {
    enum Unit { case day, week }

    let bars: [TrendBar]
    let unit: Unit
    /// Nil when the bars do not end today.
    let countToToday: Int?
    /// The same stretch of time before the bars. Nil for weeks, and when the
    /// recorded days do not reach back that far.
    let before: (cost: Double, tokens: Double)?
    let lastDay: String
    /// The bars since the first recorded day, which an average is over.
    let recordedCount: Int

    static let shortest = 19
    static let longestInDays = 45

    init(days: [DailyHistoryEntry], period: Period, chosenDays: Set<String>, now: Date = Date()) {
        let calendar = gregorianCalendar
        let today = calendar.startOfDay(for: now)
        let byDate = Dictionary(days.map { ($0.date, $0) }, uniquingKeysWith: { _, new in new })
        func key(_ daysAgo: Int) -> String {
            yyyymmdd.string(from: calendar.date(byAdding: .day, value: -daysAgo, to: today) ?? today)
        }
        func daysAgo(_ key: String) -> Int? {
            yyyymmdd.date(from: key).flatMap { calendar.dateComponents([.day], from: $0, to: today).day }
        }
        func bar(_ keys: [String], isChosen: Bool) -> TrendBar {
            let entries = keys.compactMap { byDate[$0] }
            var models: [String: TrendBar.Model] = [:]
            for model in entries.flatMap(\.topModels) {
                let known = models[model.name]
                models[model.name] = .init(
                    name: model.name,
                    cost: (known?.cost ?? 0) + model.cost,
                    tokens: (known?.tokens ?? 0) + model.totalTokens
                )
            }
            return TrendBar(
                date: keys[0],
                cost: entries.reduce(0) { $0 + $1.cost },
                tokens: entries.reduce(0) { $0 + Double($1.inputTokens + $1.outputTokens) },
                isChosen: isChosen,
                models: models.values.sorted { ($0.cost, $0.tokens, $1.name) > ($1.cost, $1.tokens, $0.name) }
            )
        }

        let firstRecorded = days.map(\.date).min().flatMap(daysAgo)
        func recorded(of count: Int, daysEach: Int, from newest: Int = 0) -> Int {
            min(count, max(1, ((firstRecorded ?? newest) - newest) / daysEach + 1))
        }

        if chosenDays.isEmpty, period == .all || period == .lifetime {
            let reach = period == .all ? 26 * 7 : (firstRecorded ?? 0) + 1
            let weeks = min(max((reach + 6) / 7, 2), 52)
            bars = (0..<weeks).reversed().map { week in
                bar((0..<7).reversed().map { key(week * 7 + $0) }, isChosen: true)
            }
            unit = .week
            countToToday = weeks
            before = nil
            lastDay = key(0)
            recordedCount = recorded(of: weeks, daysEach: 7)
            return
        }

        let ages = chosenDays.compactMap(daysAgo)
        if let oldest = ages.max(), let newest = ages.min(), oldest >= Self.longestInDays {
            // Days from long ago: the stretch around them, not everything since.
            let first = oldest + 9
            let last = max(0, min(newest - 3, first - Self.shortest + 1))
            let count = first - last + 1
            if count > 2 * Self.longestInDays {
                unit = .week
                bars = (0..<(count + 6) / 7).reversed().map { week in
                    let keys = (0..<7).reversed().map { key(last + week * 7 + $0) }
                    return bar(keys, isChosen: !chosenDays.isDisjoint(with: keys))
                }
            } else {
                unit = .day
                bars = (last...first).reversed().map { bar([key($0)], isChosen: chosenDays.contains(key($0))) }
            }
            countToToday = nil
            before = nil
            lastDay = key(last)
            recordedCount = recorded(of: bars.count, daysEach: unit == .week ? 7 : 1, from: last)
            return
        }

        unit = .day
        lastDay = key(0)
        let chosenCount: Int = if !ages.isEmpty {
            0
        } else {
            switch period {
            case .today: 1
            // As the command line tool counts them: today and the days before it.
            case .sevenDays: 8
            case .thirtyDays: 31
            case .month: calendar.component(.day, from: today)
            case .all, .lifetime: Self.longestInDays
            }
        }
        let count = max(Self.shortest, chosenCount, (ages.max() ?? 0) + 1)
        bars = (0..<count).reversed().map { age in
            bar([key(age)], isChosen: ages.isEmpty ? age < chosenCount : chosenDays.contains(key(age)))
        }
        recordedCount = recorded(of: count, daysEach: 1)
        countToToday = ages.isEmpty && count == chosenCount && period == .thirtyDays ? 30 : count
        guard let firstDay = firstRecorded, firstDay >= 2 * count - 1 else {
            before = nil
            return
        }
        let earlier = (count..<2 * count).compactMap { byDate[key($0)] }
        before = (
            earlier.reduce(0) { $0 + $1.cost },
            earlier.reduce(0) { $0 + Double($1.inputTokens + $1.outputTokens) }
        )
    }
}

struct TrendSection: View {
    @Environment(AppStore.self) private var store
    @AppStorage("codeburn.trendShowsTokens") private var showTokens = false

    var body: some View {
        let days = store.payload.history.daily
        let window = TrendWindow(
            days: days,
            period: store.trendPeriod,
            chosenDays: store.isDayMode ? store.selectedDays : []
        )
        let totalTokens = window.bars.reduce(0) { $0 + $1.tokens }
        // Per-provider history doesn't carry a token breakdown yet, so tokens mode falls back to $.
        let useTokens = trendUsesTokens(showTokens: showTokens, totalTokens: totalTokens)
        let value: (TrendBar) -> Double = useTokens ? { $0.tokens } : { $0.cost }
        let format: (Double) -> String = useTokens ? { $0.asCompactTokens() } : { $0.asShortCurrency() }
        let total = window.bars.reduce(0) { $0 + value($1) }
        let average = total / Double(window.recordedCount)
        let peak = window.bars.filter { value($0) > 0 }.max { value($0) < value($1) }
        let yesterday = yesterdayBar(days)
        let before = window.before.map { useTokens ? $0.tokens : $0.cost } ?? 0

        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .top, spacing: 10) {
                LeadFigure(
                    label: title(window),
                    value: useTokens ? L("%@ tokens", total.asCompactTokens()) : total.asCurrency(),
                    note: before > 0
                        ? L("%1$@ vs the %2$lld days before", signedPercent((total / before - 1) * 100), window.countToToday ?? window.bars.count)
                        : nil
                )
                Spacer(minLength: 0)
                if totalTokens > 0 {
                    PopoverSegments(
                        choices: [(false, L("Cost")), (true, L("Tokens"))],
                        selected: showTokens,
                        isSmall: true
                    ) { showTokens = $0 }
                }
            }
            TrendChart(window: window, value: value, modelValue: { useTokens ? Double($0.tokens) : $0.cost }, format: format, average: average)
            FigureTriple(figures: [
                Figure(label: L("Average"), value: format(average), note: window.unit == .day ? L("per day") : L("per week")),
                Figure(label: L("Peak"), value: format(peak.map(value) ?? 0), note: peak.map { shortDate($0.date) } ?? ""),
                Figure(label: L("Yesterday"), value: format(value(yesterday)), note: shortDate(yesterday.date)),
            ])
        }
    }

    private func title(_ window: TrendWindow) -> String {
        guard let count = window.countToToday else {
            return L("%1$@ to %2$@", shortDate(window.bars.first?.date ?? ""), shortDate(window.lastDay))
        }
        return window.unit == .day ? L("Last %lld days", count) : L("Last %lld weeks", count)
    }

    private func yesterdayBar(_ days: [DailyHistoryEntry]) -> TrendBar {
        let calendar = gregorianCalendar
        let date = calendar.date(byAdding: .day, value: -1, to: calendar.startOfDay(for: Date())) ?? Date()
        let key = yyyymmdd.string(from: date)
        let entry = days.last { $0.date == key }
        return TrendBar(
            date: key,
            cost: entry?.cost ?? 0,
            tokens: Double((entry?.inputTokens ?? 0) + (entry?.outputTokens ?? 0)),
            isChosen: false,
            models: []
        )
    }
}

private struct TrendChart: View {
    let window: TrendWindow
    let value: (TrendBar) -> Double
    let modelValue: (TrendBar.Model) -> Double
    let format: (Double) -> String
    let average: Double

    @State private var pointed: Int?

    private static let height: CGFloat = 96

    var body: some View {
        let bars = window.bars
        let highest = max(bars.map(value).max() ?? 0, 0.01)
        GeometryReader { geo in
            let step = geo.size.width / CGFloat(max(1, bars.count))
            let gap = min(5, step * 0.28)
            ZStack(alignment: .bottomLeading) {
                ForEach(Array(bars.enumerated()), id: \.element.id) { index, bar in
                    let amount = value(bar)
                    if amount > 0 {
                        RoundedRectangle(cornerRadius: 1.5)
                            .fill(color(bar, isPointed: index == pointed))
                            .frame(width: step - gap, height: max(2, amount / highest * (Self.height - 6)))
                            .offset(x: CGFloat(index) * step + gap / 2, y: -1)
                    }
                }
                Rectangle()
                    .fill(PopoverColor.edge)
                    .frame(height: 1)
                Line()
                    .stroke(PopoverColor.sub, style: StrokeStyle(lineWidth: 1, dash: [3, 3]))
                    .frame(height: 1)
                    .offset(y: -1 - average / highest * (Self.height - 6))
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .bottomLeading)
            .contentShape(Rectangle())
            .onContinuousHover { phase in
                if case .active(let point) = phase {
                    pointed = min(max(Int(point.x / step), 0), bars.count - 1)
                } else {
                    pointed = nil
                }
            }
        }
        .frame(height: Self.height)
        .dayCard(isShown: pointed != nil, onLeft: (pointed ?? 0) >= bars.count / 2) {
            if let pointed, bars.indices.contains(pointed) {
                DayCard(
                    title: window.unit == .day ? prettyDate(bars[pointed].date) : L("Week of %@", shortDate(bars[pointed].date)),
                    value: value(bars[pointed]) > 0 ? format(value(bars[pointed])) : L("no usage"),
                    models: bars[pointed].models.map { ($0.name, modelValue($0)) },
                    total: value(bars[pointed]),
                    format: format
                )
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(L("Trend"))
        .accessibilityChildren {
            ForEach(bars) { bar in
                Text(verbatim: "\(prettyDate(bar.date)): \(format(value(bar)))")
            }
        }
    }

    private func color(_ bar: TrendBar, isPointed: Bool) -> Color {
        if bar.isChosen { return Theme.brandAccent }
        return isPointed ? PopoverColor.sub : PopoverColor.rest
    }
}

/// What one bar or one day stands for, next to it while the pointer is there.
private struct DayCard: View {
    let title: String
    let value: String
    var note: String?
    var models: [(name: String, value: Double)] = []
    var total = 0.0
    var format: (Double) -> String = { $0.asShortCurrency() }

    /// The command line tool sends no more than five for each day.
    private static let modelLimit = 5

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 14) {
                Text(title)
                Spacer(minLength: 0)
                Text(value).monospacedDigit()
            }
            .font(.system(size: 12, weight: .semibold))
            .foregroundStyle(PopoverColor.ink)
            if let note {
                Text(note).foregroundStyle(PopoverColor.sub)
            }
            ForEach(rows, id: \.name) { row in
                HStack(spacing: 14) {
                    Text(row.name).truncationMode(.middle)
                    Spacer(minLength: 0)
                    Text(format(row.value))
                        .monospacedDigit()
                        .layoutPriority(1)
                }
                .foregroundStyle(PopoverColor.sub)
            }
        }
        .font(.system(size: 11))
        .lineLimit(1)
        .padding(.horizontal, 9)
        .padding(.vertical, 7)
        .frame(width: 176, alignment: .leading)
        .background(RoundedRectangle(cornerRadius: 7).fill(PopoverColor.tile).shadow(color: .black.opacity(0.22), radius: 7, y: 3))
        .overlay(RoundedRectangle(cornerRadius: 7).strokeBorder(PopoverColor.edge, lineWidth: 1))
    }

    /// The largest ones, and what is left of the total.
    private var rows: [(name: String, value: Double)] {
        let largest = models.sorted { $0.value > $1.value }.prefix(Self.modelLimit)
        let rest = total - largest.reduce(0) { $0 + $1.value }
        return largest + (!largest.isEmpty && rest > max(0.005, total * 0.001) ? [(L("Others"), rest)] : [])
    }
}

private extension View {
    /// Over the half of the chart the pointer is not in. It starts above the
    /// chart, because below it the window ends.
    func dayCard<Card: View>(isShown: Bool, onLeft: Bool, @ViewBuilder card: () -> Card) -> some View {
        overlay(alignment: onLeft ? .topLeading : .topTrailing) {
            if isShown {
                card()
                    .fixedSize(horizontal: false, vertical: true)
                    .offset(y: -34)
                    .allowsHitTesting(false)
            }
        }
        .zIndex(1)
    }
}

// MARK: - Calendar

struct CalendarSection: View {
    @Environment(AppStore.self) private var store

    var body: some View {
        let weeks = buildContributionWeeks(from: store.payload.history.daily, weekCount: DayMap.weekCount)
        let stats = computeContributionStats(weeks: weeks)
        let dayCount = weeks.reduce(0) { $0 + $1.days.filter { !$0.isFuture }.count }

        VStack(alignment: .leading, spacing: 10) {
            DayMap(weeks: weeks)
            FigureTriple(figures: [
                Figure(
                    label: L("Peak"),
                    value: (stats.peak?.cost ?? 0).asShortCurrency(),
                    note: stats.peak.map { shortDate($0.date) } ?? ""
                ),
                Figure(label: L("Average"), value: stats.avgActive.asShortCurrency(), note: L("per active day")),
                Figure(label: L("Active days"), value: "\(stats.activeDays)", note: L("of %lld", dayCount)),
            ])
        }
    }
}

/// One square a day, a column a week, darker where a day cost more.
private struct DayMap: View {
    static let weekCount = 43

    let weeks: [ContributionWeek]
    @State private var pointed: ContributionDay?

    private static let step: CGFloat = 7.6
    private static let square: CGFloat = 6.4
    private static let top: CGFloat = 14

    var body: some View {
        Canvas { context, _ in
            var month = ""
            for (column, week) in weeks.enumerated() {
                let x = CGFloat(column) * Self.step
                for (row, day) in week.days.enumerated() where !day.isFuture {
                    let frame = CGRect(x: x, y: Self.top + CGFloat(row) * Self.step, width: Self.square, height: Self.square)
                    let square = Path(roundedRect: frame, cornerRadius: 1.4)
                    context.fill(square, with: .color(day.level == 0 ? PopoverColor.track : Theme.brandAccent.opacity(0.1 + 0.225 * Double(day.level))))
                    if day == pointed {
                        context.stroke(square, with: .color(PopoverColor.ink), lineWidth: 1.2)
                    }
                    // A month is named where its first day is, unless the name
                    // would run over the right edge.
                    if day.date.hasSuffix("-01"), column < weeks.count - 2, let date = yyyymmdd.date(from: day.date) {
                        month = monthFormat.string(from: date)
                        context.draw(
                            Text(month).font(.system(size: 10)).foregroundStyle(PopoverColor.sub),
                            at: CGPoint(x: x, y: 0), anchor: .topLeading
                        )
                    }
                }
            }
        }
        .frame(width: CGFloat(weeks.count) * Self.step, height: Self.top + 7 * Self.step)
        .contentShape(Rectangle())
        .onContinuousHover { phase in
            guard case .active(let point) = phase, point.y >= Self.top else { return pointed = nil }
            let column = Int(point.x / Self.step)
            let row = Int((point.y - Self.top) / Self.step)
            guard weeks.indices.contains(column), weeks[column].days.indices.contains(row),
                  !weeks[column].days[row].isFuture else { return pointed = nil }
            pointed = weeks[column].days[row]
        }
        .frame(maxWidth: .infinity, alignment: .center)
        .dayCard(isShown: pointed != nil, onLeft: isInRightHalf(pointed)) {
            if let pointed {
                DayCard(
                    title: prettyDate(pointed.date),
                    value: pointed.cost > 0 || pointed.calls > 0 ? pointed.cost.asShortCurrency() : L("no usage"),
                    note: pointed.calls > 0
                        ? callCount(pointed.calls) + " · " + L("%@ tokens", pointed.totalTokens.asShortTokens())
                        : nil
                )
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(L("Calendar"))
        .accessibilityChildren {
            ForEach(weeks.flatMap(\.days).filter { !$0.isFuture && $0.calls > 0 }) { day in
                Text(day.helpText)
            }
        }
    }

    private func isInRightHalf(_ day: ContributionDay?) -> Bool {
        guard let day, let column = weeks.firstIndex(where: { $0.days.contains(day) }) else { return false }
        return column >= weeks.count / 2
    }
}

struct ContributionWeek: Identifiable, Equatable {
    let startDate: String
    let days: [ContributionDay]

    var id: String { startDate }
}

struct ContributionDay: Identifiable, Equatable {
    let date: String
    let cost: Double
    let calls: Int
    let inputTokens: Int
    let outputTokens: Int
    let level: Int
    let isToday: Bool
    let isFuture: Bool

    var id: String { date }
    var totalTokens: Int { inputTokens + outputTokens }

    @MainActor var helpText: String {
        if isFuture { return L("%@: future day", prettyDate(date)) }
        if cost <= 0 && calls == 0 { return L("%@: no tracked usage", prettyDate(date)) }
        return L(
            "%1$@: %2$@, %3$lld calls, %4$@ tokens",
            prettyDate(date),
            cost.asCompactCurrency(),
            calls,
            totalTokens.asShortTokens()
        )
    }
}

struct ContributionStats: Equatable {
    let total: Double
    let activeDays: Int
    let avgActive: Double
    let peak: ContributionDay?
}

func contributionLevel(value: Double, maxValue: Double) -> Int {
    guard value > 0, maxValue > 0 else { return 0 }
    let ratio = min(max(value / maxValue, 0), 1)
    if ratio < 0.25 { return 1 }
    if ratio < 0.50 { return 2 }
    if ratio < 0.75 { return 3 }
    return 4
}

func buildContributionWeeks(
    from days: [DailyHistoryEntry],
    weekCount: Int,
    now: Date = Date(),
    calendar: Calendar = gregorianCalendar,
    formatter: DateFormatter = yyyymmdd
) -> [ContributionWeek] {
    let today = calendar.startOfDay(for: now)
    let todayKey = formatter.string(from: today)
    let visibleWeekCount = min(max(weekCount, 1), 52)
    let entryByDate = Dictionary(days.map { ($0.date, $0) }, uniquingKeysWith: { _, new in new })
    guard
        let thisWeekStart = startOfContributionWeek(containing: today, calendar: calendar),
        let firstWeekStart = calendar.date(byAdding: .weekOfYear, value: -(visibleWeekCount - 1), to: thisWeekStart)
    else {
        return []
    }

    var visibleKeys: [String] = []
    for offset in 0..<(visibleWeekCount * 7) {
        guard let date = calendar.date(byAdding: .day, value: offset, to: firstWeekStart) else { continue }
        if date <= today { visibleKeys.append(formatter.string(from: date)) }
    }
    let maxCost = visibleKeys.compactMap { entryByDate[$0]?.cost }.max() ?? 0

    var weeks: [ContributionWeek] = []
    for weekOffset in 0..<visibleWeekCount {
        guard let weekStart = calendar.date(byAdding: .weekOfYear, value: weekOffset, to: firstWeekStart) else { continue }
        let weekStartKey = formatter.string(from: weekStart)
        var contributionDays: [ContributionDay] = []

        for dayOffset in 0..<7 {
            guard let date = calendar.date(byAdding: .day, value: dayOffset, to: weekStart) else { continue }
            let key = formatter.string(from: date)
            let entry = entryByDate[key]
            let isFuture = date > today
            let cost = isFuture ? 0 : (entry?.cost ?? 0)
            contributionDays.append(ContributionDay(
                date: key,
                cost: cost,
                calls: isFuture ? 0 : (entry?.calls ?? 0),
                inputTokens: isFuture ? 0 : (entry?.inputTokens ?? 0),
                outputTokens: isFuture ? 0 : (entry?.outputTokens ?? 0),
                level: isFuture ? 0 : contributionLevel(value: cost, maxValue: maxCost),
                isToday: key == todayKey,
                isFuture: isFuture
            ))
        }

        weeks.append(ContributionWeek(startDate: weekStartKey, days: contributionDays))
    }

    return weeks
}

func computeContributionStats(weeks: [ContributionWeek]) -> ContributionStats {
    let days = weeks.flatMap(\.days).filter { !$0.isFuture }
    let active = days.filter { $0.cost > 0 }
    let total = active.reduce(0.0) { $0 + $1.cost }
    let avg = active.isEmpty ? 0 : total / Double(active.count)
    let peak = active.max(by: { $0.cost < $1.cost })
    return ContributionStats(
        total: total,
        activeDays: active.count,
        avgActive: avg,
        peak: peak
    )
}

private func startOfContributionWeek(containing date: Date, calendar: Calendar) -> Date? {
    let start = calendar.startOfDay(for: date)
    let weekday = calendar.component(.weekday, from: start)
    let daysFromMonday = (weekday + 5) % 7
    return calendar.date(byAdding: .day, value: -daysFromMonday, to: start)
}

// MARK: - Forecast

struct ForecastSection: View {
    @Environment(AppStore.self) private var store

    var body: some View {
        let stats = computeForecast(days: store.payload.history.daily)
        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .top, spacing: 10) {
                LeadFigure(
                    label: L("On pace for"),
                    value: stats.projection.asCurrency(),
                    note: stats.lastDay.map { L("by %@", mmmDayFormat.string(from: $0)) }
                )
                Spacer(minLength: 0)
                LeadFigure(label: L("So far"), value: stats.mtd.asCurrency(), note: L("Month to date"), alignment: .trailing)
            }
            ForecastChart(stats: stats)
            FigureTriple(figures: [
                Figure(label: L("Average"), value: stats.dailyAverage.asShortCurrency(), note: L("per day")),
                Figure(label: L("Last 7 days"), value: stats.weekTotal.asShortCurrency()),
                Figure(
                    label: L("Last month"),
                    value: stats.previousMonthTotal.map { $0.asShortCurrency() } ?? L("not known"),
                    note: stats.previousMonthTotal.flatMap { $0 > 0 && stats.isPreviousMonthWhole ? signedPercent((stats.projection / $0 - 1) * 100) : nil } ?? ""
                ),
            ])
        }
    }
}

private struct ForecastChart: View {
    let stats: ForecastStats

    private static let height: CGFloat = 84

    var body: some View {
        let highest = max(stats.projection, stats.previousMonthTotal ?? 0, 0.01) * 1.04
        VStack(alignment: .leading, spacing: 4) {
            GeometryReader { geo in
                let point = { (day: Int, amount: Double) in
                    CGPoint(
                        x: CGFloat(day) / CGFloat(stats.daysInMonth) * geo.size.width,
                        y: Self.height - 1 - amount / highest * (Self.height - 8)
                    )
                }
                let points = [point(0, 0)] + stats.running.enumerated().map { point($0.offset + 1, $0.element) }
                let now = points[points.count - 1]

                if let last = stats.previousMonthTotal {
                    Path { path in
                        path.move(to: point(0, last))
                        path.addLine(to: point(stats.daysInMonth, last))
                    }
                    .stroke(PopoverColor.sub, style: StrokeStyle(lineWidth: 1, dash: [3, 3]))
                }
                Path { path in
                    path.addLines(points)
                    path.addLine(to: CGPoint(x: now.x, y: Self.height - 1))
                    path.closeSubpath()
                }
                .fill(Theme.brandAccent.opacity(0.12))
                Path { $0.addLines(points) }
                    .stroke(Theme.brandAccent, style: StrokeStyle(lineWidth: 2, lineCap: .round, lineJoin: .round))
                Path { path in
                    path.move(to: now)
                    path.addLine(to: point(stats.daysInMonth, stats.projection))
                }
                .stroke(Theme.brandAccent, style: StrokeStyle(lineWidth: 1.5, dash: [2, 3]))
                Circle()
                    .fill(Theme.brandAccent)
                    .frame(width: 6, height: 6)
                    .position(now)
                Rectangle()
                    .fill(PopoverColor.edge)
                    .frame(height: 1)
                    .offset(y: Self.height - 1)
            }
            .frame(height: Self.height)
            HStack(spacing: 5) {
                key(Theme.brandAccent, width: 2, dash: [], L("so far"))
                key(Theme.brandAccent, width: 1.5, dash: [2, 3], L("on pace"))
                if stats.previousMonthTotal != nil {
                    key(PopoverColor.sub, width: 1, dash: [3, 3], L("last month"))
                }
            }
        }
        .accessibilityHidden(true)
    }

    private func key(_ color: Color, width: CGFloat, dash: [CGFloat], _ label: String) -> some View {
        HStack(spacing: 5) {
            Line()
                .stroke(color, style: StrokeStyle(lineWidth: width, dash: dash))
                .frame(width: 14, height: 3)
            Text(label)
                .font(.system(size: 11))
                .foregroundStyle(PopoverColor.sub)
        }
        .padding(.trailing, 7)
    }
}

private struct ForecastStats {
    let mtd: Double
    let dailyAverage: Double
    let projection: Double
    let weekTotal: Double
    let previousMonthTotal: Double?
    /// False when the first recorded day is later than that month's first.
    let isPreviousMonthWhole: Bool
    /// Running total after each day of the month so far.
    let running: [Double]
    let daysInMonth: Int
    let lastDay: Date?
}

private func computeForecast(days: [DailyHistoryEntry]) -> ForecastStats {
    let calendar = gregorianCalendar
    let formatter = yyyymmdd
    let now = Date()
    let comps = calendar.dateComponents([.year, .month, .day], from: now)
    guard
        let firstOfMonth = calendar.date(from: DateComponents(year: comps.year, month: comps.month, day: 1)),
        let rangeOfMonth = calendar.range(of: .day, in: .month, for: firstOfMonth)
    else {
        return ForecastStats(mtd: 0, dailyAverage: 0, projection: 0, weekTotal: 0, previousMonthTotal: nil, isPreviousMonthWhole: false, running: [], daysInMonth: 30, lastDay: nil)
    }

    let firstStr = formatter.string(from: firstOfMonth)
    let totalDays = rangeOfMonth.count
    let dayOfMonth = comps.day ?? 1

    let mtdEntries = days.filter { $0.date >= firstStr }
    let mtd = mtdEntries.reduce(0.0) { $0 + $1.cost }
    let avgPerElapsedDay = dayOfMonth > 0 ? mtd / Double(dayOfMonth) : 0
    let projection = avgPerElapsedDay * Double(totalDays)

    let weekStart = calendar.date(byAdding: .day, value: -7, to: calendar.startOfDay(for: now))
    let weekStartStr = weekStart.map { formatter.string(from: $0) } ?? ""
    let weekEntries = days.filter { $0.date >= weekStartStr }
    let weekTotal = weekEntries.reduce(0.0) { $0 + $1.cost }

    let costByDate = Dictionary(mtdEntries.map { ($0.date, $0.cost) }, uniquingKeysWith: +)
    var sum = 0.0
    let running = (0..<dayOfMonth).map { offset in
        sum += calendar.date(byAdding: .day, value: offset, to: firstOfMonth)
            .flatMap { costByDate[formatter.string(from: $0)] } ?? 0
        return sum
    }

    var previousMonthTotal: Double? = nil
    var isPreviousMonthWhole = false
    if
        let prevMonthDate = calendar.date(byAdding: .month, value: -1, to: firstOfMonth),
        let prevRange = calendar.range(of: .day, in: .month, for: prevMonthDate),
        let prevFirst = calendar.date(from: DateComponents(year: calendar.component(.year, from: prevMonthDate), month: calendar.component(.month, from: prevMonthDate), day: 1)),
        let prevLast = calendar.date(byAdding: .day, value: prevRange.count - 1, to: prevFirst)
    {
        let prevFirstStr = formatter.string(from: prevFirst)
        let prevLastStr = formatter.string(from: prevLast)
        let prevEntries = days.filter { $0.date >= prevFirstStr && $0.date <= prevLastStr }
        if !prevEntries.isEmpty {
            previousMonthTotal = prevEntries.reduce(0.0) { $0 + $1.cost }
            isPreviousMonthWhole = days.contains { $0.date <= prevFirstStr }
        }
    }

    return ForecastStats(
        mtd: mtd,
        dailyAverage: avgPerElapsedDay,
        projection: projection,
        weekTotal: weekTotal,
        previousMonthTotal: previousMonthTotal,
        isPreviousMonthWhole: isPreviousMonthWhole,
        running: running,
        daysInMonth: totalDays,
        lastDay: calendar.date(byAdding: .day, value: totalDays - 1, to: firstOfMonth)
    )
}

// MARK: - Pulse

struct PulseSection: View {
    @Environment(AppStore.self) private var store

    var body: some View {
        let current = store.payload.current
        let perEdit = current.modelEfficiency
            .compactMap { model in model.costPerEdit.flatMap { $0 > 0 ? (name: model.name, cost: $0) : nil } }
            .sorted { $0.cost < $1.cost }

        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 12) {
                ShareRing(share: current.cacheHitPercent > 0 ? current.cacheHitPercent / 100 : nil, label: L("Read from cache"))
                ShareRing(share: current.oneShotRate, label: L("Right first time"))
            }
            .padding(.bottom, 8)
            FigureRow(name: L("Cost per session"), value: costPerSession(current))
            if let best = perEdit.first {
                FigureRow(name: L("Cost per edit, best"), value: price(best.cost), note: best.name)
                if let worst = perEdit.last, worst.name != best.name {
                    FigureRow(name: L("Cost per edit, worst"), value: price(worst.cost), note: worst.name)
                }
            }
        }
    }

    private func costPerSession(_ current: CurrentBlock) -> String {
        guard SessionCountLabel.isExact(current.sessionCountBasis), current.shownSessions > 0 else { return L("not known") }
        return (current.cost / Double(current.shownSessions)).asShortCurrency()
    }

    private func price(_ cost: Double) -> String {
        let state = CurrencyState.shared
        let converted = cost * state.rate
        return converted < 0.01 ? String(format: "\(state.symbol)%.3f", converted) : cost.asShortCurrency()
    }
}

private struct ShareRing: View {
    /// Nil when it is not known.
    let share: Double?
    let label: String

    var body: some View {
        HStack(spacing: 10) {
            ZStack {
                Circle().stroke(PopoverColor.rest, lineWidth: 5)
                if let share, share > 0 {
                    Circle()
                        .trim(from: 0, to: min(share, 1))
                        .stroke(Theme.brandAccent, style: StrokeStyle(lineWidth: 5, lineCap: .round))
                        .rotationEffect(.degrees(-90))
                }
            }
            .frame(width: 36, height: 36)
            .padding(3)
            VStack(alignment: .leading, spacing: 0) {
                Text(share.map { String(format: "%.0f%%", $0 * 100) } ?? L("not known"))
                    .font(.system(size: 15, weight: .semibold))
                    .monospacedDigit()
                    .foregroundStyle(PopoverColor.ink)
                Text(label)
                    .font(.system(size: 11))
                    .foregroundStyle(PopoverColor.sub)
                    .lineLimit(2)
                    .fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: 0)
        }
        .frame(maxWidth: .infinity)
        .accessibilityElement(children: .combine)
    }
}

// MARK: - Stats

struct StatsSection: View {
    @Environment(AppStore.self) private var store

    var body: some View {
        let payload = store.payload
        let stats = computeAllStats(payload: payload)
        let unknown = L("nothing yet")

        VStack(alignment: .leading, spacing: 0) {
            FigureRow(name: L("Favorite model"), value: stats.favoriteModel ?? unknown, isValueName: true)
            FigureRow(name: L("Active days this month"), value: L("%1$lld of %2$lld", stats.activeDaysThisMonth, stats.daysSoFarThisMonth))
            FigureRow(name: L("Most active day"), value: stats.peakDay.map { prettyDate($0.date) } ?? unknown)
            if let peak = stats.peakDay {
                FigureRow(name: L("Cost on that day"), value: peak.cost.asCurrency())
            }
            FigureRow(name: L("Sessions"), value: sessionCount(payload.current))
            FigureRow(name: L("Calls"), value: payload.current.calls.asThousandsSeparated())
            if let tracked = stats.trackedSpend {
                FigureRow(
                    name: L("Tracked spend"),
                    value: tracked.asCurrency(),
                    note: stats.historyDayCount == 1 ? L("1 day") : L("%lld days", stats.historyDayCount)
                )
            }
            if !payload.current.topProjects.isEmpty {
                SmallHeading(text: L("Projects"))
                ForEach(Array(payload.current.topProjects.prefix(3).enumerated()), id: \.offset) { _, project in
                    projectRow(project)
                }
            }
            if let top = payload.current.topSessions.first, top.cost > 0 {
                FigureRow(name: L("Most expensive session"), value: top.cost.asShortCurrency(), note: projectDisplayName(top.project))
            }
        }
    }

    private func sessionCount(_ current: CurrentBlock) -> String {
        if SessionCountLabel.isExact(current.sessionCountBasis) { return current.shownSessions.asThousandsSeparated() }
        return SessionCountLabel.text(sessions: current.shownSessions, basis: current.sessionCountBasis)
    }

    @ViewBuilder
    private func projectRow(_ project: ProjectEntry) -> some View {
        let sessions = SessionCountLabel.compact(sessions: project.shownSessions, basis: project.sessionCountBasis)
        if project.sessionDetails.isEmpty {
            FigureRow(name: projectDisplayName(project.name), value: project.cost.asShortCurrency(), note: sessions)
        } else {
            FoldRow(name: projectDisplayName(project.name), value: project.cost.asShortCurrency(), note: sessions) {
                ForEach(Array(project.sessionDetails.prefix(5).enumerated()), id: \.offset) { _, session in
                    FigureRow(
                        name: session.models.prefix(3).map(\.name).joined(separator: ", "),
                        value: session.cost.asShortCurrency(),
                        note: [
                            callCount(session.calls),
                            L("%@ in", session.inputTokens.asShortTokens()),
                            L("%@ out", session.outputTokens.asShortTokens()),
                        ].joined(separator: " · ")
                    )
                }
            }
        }
    }
}

private func projectDisplayName(_ path: String) -> String {
    path.split(separator: "/").last.map(String.init) ?? path
}

struct AllStats {
    let favoriteModel: String?
    let activeDaysThisMonth: Int
    let daysSoFarThisMonth: Int
    let peakDay: (date: String, cost: Double)?
    let trackedSpend: Double?
    let historyDayCount: Int
}

func computeAllStats(payload: MenubarPayload, now: Date = Date()) -> AllStats {
    let history = payload.history.daily
    let comps = gregorianCalendar.dateComponents([.year, .month, .day], from: now)
    let firstOfMonth = gregorianCalendar.date(from: DateComponents(year: comps.year, month: comps.month, day: 1))
        .map(yyyymmdd.string(from:)) ?? ""
    let peak = history.max { $0.cost < $1.cost }
    return AllStats(
        favoriteModel: payload.current.topModels.first?.name,
        activeDaysThisMonth: history.filter { $0.date >= firstOfMonth && $0.cost > 0 }.count,
        daysSoFarThisMonth: comps.day ?? 1,
        peakDay: peak.flatMap { $0.cost > 0 ? ($0.date, $0.cost) : nil },
        trackedSpend: history.isEmpty ? nil : history.reduce(0) { $0 + $1.cost },
        historyDayCount: history.count
    )
}
