import SwiftUI

/// What could have cost less, and what already goes well.
struct SavingsSection: View {
    @Environment(AppStore.self) private var store

    /// Rough price of a million tokens, weighted towards the mid-size models.
    private static let usdPerMillionTokens = 9.0

    static func hasContent(_ payload: MenubarPayload) -> Bool {
        let signals = computeSignals(payload: payload)
        return !payload.optimize.topFindings.isEmpty
            || payload.optimize.savingsUSD > 0
            || payload.current.retryTax.totalUSD > 0
            || payload.current.routingWaste.totalSavingsUSD > 0
            || !signals.wins.isEmpty
            || !signals.risks.isEmpty
    }

    var body: some View {
        let payload = store.payload
        let optimize = payload.optimize
        let retry = payload.current.retryTax
        let routing = payload.current.routingWaste
        let hasFindings = !optimize.topFindings.isEmpty || optimize.savingsUSD > 0
        let seen = retry.totalUSD + routing.totalSavingsUSD
        let signals = computeSignals(payload: payload)

        VStack(alignment: .leading, spacing: 0) {
            if optimize.savingsUSD > 0 {
                LeadFigure(
                    label: L("Possible savings"),
                    value: optimize.savingsUSD.asCurrency(),
                    note: L("about %@ tokens", (optimize.savingsUSD / Self.usdPerMillionTokens * 1_000_000).asCompactTokens())
                )
                .padding(.bottom, 4)
            } else if !hasFindings, seen > 0 {
                LeadFigure(
                    label: L("Possible savings"),
                    value: seen.asCurrency(),
                    note: share(seen).map { L("%@ of spend", $0) }
                )
                .padding(.bottom, 4)
            }
            ForEach(Array(optimize.topFindings.sorted { $0.savingsUSD > $1.savingsUSD }.prefix(3).enumerated()), id: \.offset) { _, finding in
                FigureRow(name: finding.title, value: finding.savingsUSD >= 0.005 ? finding.savingsUSD.asShortCurrency() : "")
            }
            if seen > 0 {
                if hasFindings {
                    SmallHeading(text: optimize.savingsUSD > 0 ? L("Also seen, not counted above") : L("Seen in this period"))
                }
                if retry.totalUSD > 0 {
                    FoldRow(name: L("Paid twice for retries"), value: retry.totalUSD.asShortCurrency(), note: share(retry.totalUSD)) {
                        QuietNote(text: L("Retries: %1$lld · edits retried: %2$lld", retry.retries, retry.editTurns))
                        ForEach(Array(retry.byModel.enumerated()), id: \.offset) { _, model in
                            FigureRow(
                                name: model.name,
                                value: model.taxUSD.asShortCurrency(),
                                note: model.retriesPerEdit.map { L("%@ retries per edit", String(format: "%.1f", $0)) }
                            )
                        }
                    }
                }
                if routing.totalSavingsUSD > 0 {
                    FoldRow(name: L("A cheaper model would do"), value: routing.totalSavingsUSD.asShortCurrency(), note: share(routing.totalSavingsUSD)) {
                        if !routing.baselineModel.isEmpty {
                            QuietNote(text: L("compared with %1$@ at %2$@ per edit", routing.baselineModel, routing.baselineCostPerEdit.asCompactCurrency()))
                        }
                        ForEach(Array(routing.byModel.enumerated()), id: \.offset) { _, model in
                            FigureRow(
                                name: model.name,
                                value: model.savingsUSD.asShortCurrency(),
                                note: L("%@ per edit", model.costPerEdit.asCompactCurrency())
                            )
                        }
                    }
                }
            }
            if !signals.risks.isEmpty {
                SmallHeading(text: L("Worth a look"))
                ForEach(signals.risks, id: \.self) { SignalLine(text: $0, isGood: false) }
            }
            if !signals.wins.isEmpty {
                SmallHeading(text: L("Going well"))
                ForEach(signals.wins, id: \.self) { SignalLine(text: $0, isGood: true) }
            }
            Button { TerminalLauncher.open(subcommand: ["optimize"]) } label: {
                HStack(spacing: 5) {
                    Text(L("All findings"))
                    PopoverIconView(icon: .outside, size: 13)
                }
                .font(.system(size: 13, weight: .medium))
                .foregroundStyle(Theme.brandAccentText)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .padding(.top, 10)
        }
    }

    private func share(_ amount: Double) -> String? {
        let cost = store.payload.current.cost
        guard cost > 0 else { return nil }
        return "\(Int((amount / cost * 100).rounded()))%"
    }
}

private struct SignalLine: View {
    let text: String
    let isGood: Bool

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 7) {
            Image(systemName: isGood ? "checkmark.circle" : "exclamationmark.triangle")
                .font(.system(size: 11))
                .foregroundStyle(isGood ? PopoverColor.sub : PopoverColor.warn)
            Text(text)
                .font(.system(size: 13))
                .foregroundStyle(PopoverColor.ink)
                .fixedSize(horizontal: false, vertical: true)
        }
        .padding(.vertical, 2)
        .accessibilityElement(children: .combine)
    }
}

@MainActor private func computeSignals(payload: MenubarPayload) -> (wins: [String], risks: [String]) {
    let stats = computeHistoryStats(history: payload.history.daily)
    let cacheHit = payload.current.cacheHitPercent
    var wins: [String] = []
    var risks: [String] = []

    if cacheHit >= 80 {
        wins.append(L("%lld%% of what was sent came from cache", Int(cacheHit.rounded())))
    } else if cacheHit > 0, cacheHit < 50 {
        risks.append(L("Only %lld%% of what was sent came from cache", Int(cacheHit.rounded())))
    }
    if let oneShot = payload.current.oneShotRate {
        if oneShot >= 0.75 {
            wins.append(L("%lld%% of edits were right the first time", Int((oneShot * 100).rounded())))
        } else if oneShot < 0.5 {
            risks.append(L("Only %lld%% of edits were right the first time", Int((oneShot * 100).rounded())))
        }
    }
    if let delta = stats.weekDeltaPercent {
        if delta < -10 {
            wins.append(L("Spend down %lld%% vs the 7 days before", Int(abs(delta).rounded())))
        } else if delta > 25 {
            risks.append(L("Spend up %lld%% vs the 7 days before", Int(delta.rounded())))
        }
    }
    if let projected = stats.projectedMonth, let previous = stats.previousMonthTotal, projected > previous * 1.3 {
        risks.append(L(
            "On pace for %1$@ this month (+%2$lld%% vs last)",
            projected.asShortCurrency(), Int(((projected - previous) / previous * 100).rounded())
        ))
    }
    return (wins, risks)
}

private struct HistoryStats {
    let weekDeltaPercent: Double?
    let projectedMonth: Double?
    let previousMonthTotal: Double?
}

private func computeHistoryStats(history: [DailyHistoryEntry]) -> HistoryStats {
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = .current
    let formatter: DateFormatter = {
        let f = DateFormatter()
        f.dateFormat = "yyyy-MM-dd"
        f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = .current
        return f
    }()
    let now = Date()
    let today = calendar.startOfDay(for: now)

    let lastWeekStart = calendar.date(byAdding: .day, value: -6, to: today)
    let priorWeekStart = calendar.date(byAdding: .day, value: -13, to: today)
    let priorWeekEnd = calendar.date(byAdding: .day, value: -7, to: today)
    var weekDeltaPercent: Double? = nil
    if let lws = lastWeekStart, let pws = priorWeekStart, let pwe = priorWeekEnd {
        let lwsStr = formatter.string(from: lws)
        let pwsStr = formatter.string(from: pws)
        let pweStr = formatter.string(from: pwe)
        let thisWeek = history.filter { $0.date >= lwsStr }.reduce(0.0) { $0 + $1.cost }
        let prior = history.filter { $0.date >= pwsStr && $0.date <= pweStr }.reduce(0.0) { $0 + $1.cost }
        if prior > 0, let firstDay = history.map(\.date).min(), firstDay <= pwsStr {
            weekDeltaPercent = ((thisWeek - prior) / prior) * 100
        }
    }

    var projectedMonth: Double? = nil
    var previousMonthTotal: Double? = nil
    let comps = calendar.dateComponents([.year, .month, .day], from: now)
    if
        let firstOfMonth = calendar.date(from: DateComponents(year: comps.year, month: comps.month, day: 1)),
        let rangeOfMonth = calendar.range(of: .day, in: .month, for: firstOfMonth)
    {
        let firstStr = formatter.string(from: firstOfMonth)
        let mtd = history.filter { $0.date >= firstStr }.reduce(0.0) { $0 + $1.cost }
        let dayOfMonth = comps.day ?? 1
        if dayOfMonth > 0 {
            projectedMonth = (mtd / Double(dayOfMonth)) * Double(rangeOfMonth.count)
        }

        if
            let prevMonth = calendar.date(byAdding: .month, value: -1, to: firstOfMonth),
            let prevRange = calendar.range(of: .day, in: .month, for: prevMonth),
            let prevFirst = calendar.date(from: DateComponents(
                year: calendar.component(.year, from: prevMonth),
                month: calendar.component(.month, from: prevMonth),
                day: 1
            )),
            let prevLast = calendar.date(byAdding: .day, value: prevRange.count - 1, to: prevFirst)
        {
            let prevFirstStr = formatter.string(from: prevFirst)
            let prevLastStr = formatter.string(from: prevLast)
            let prevTotal = history.filter { $0.date >= prevFirstStr && $0.date <= prevLastStr }
                .reduce(0.0) { $0 + $1.cost }
            // A month that was only partly recorded is nothing to compare with.
            if prevTotal > 0, history.contains(where: { $0.date <= prevFirstStr }) { previousMonthTotal = prevTotal }
        }
    }

    return HistoryStats(
        weekDeltaPercent: weekDeltaPercent,
        projectedMonth: projectedMonth,
        previousMonthTotal: previousMonthTotal
    )
}
