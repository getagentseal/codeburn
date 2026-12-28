import SwiftUI

/// The total of the chosen tool, period and devices.
struct HeroSection: View {
    @Environment(AppStore.self) private var store

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: 12) {
                Text(caption)
                    .font(.system(size: 13))
                    .foregroundStyle(PopoverColor.sub)
                    .lineLimit(1)
                Spacer(minLength: 0)
                ScopeMenu()
            }
            if store.hasCachedData {
                // The largest size that leaves room for the calls and sessions.
                ViewThatFits(in: .horizontal) {
                    figures(size: 34)
                    figures(size: 28)
                    figures(size: 23)
                    figures(size: 23).minimumScaleFactor(0.6)
                }
                .lineLimit(1)
                .frame(height: 44, alignment: .bottom)
                if let usage = combinedUsage {
                    DeviceRows(usage: usage)
                }
                if !accountRows.isEmpty {
                    AccountRows(rows: accountRows, sessionCountBasis: totals.sessionCountBasis)
                }
                if let savingsCaption {
                    QuietNote(text: savingsCaption)
                        .padding(.top, 4)
                }
            } else if store.lastError != nil {
                Text(L("Not available"))
                    .font(.system(size: 20, weight: .medium))
                    .foregroundStyle(PopoverColor.sub)
                    .frame(height: 44)
            } else if store.isReadingForFirstTime {
                Text(L("Reading…"))
                    .font(.system(size: 20, weight: .medium))
                    .foregroundStyle(PopoverColor.sub)
                    .frame(height: 44)
            } else {
                HStack {
                    Placeholder(width: 150, height: 26)
                    Spacer()
                    ProgressView()
                        .controlSize(.small)
                    Text(L("Loading…"))
                        .font(.system(size: 12))
                        .foregroundStyle(PopoverColor.sub)
                        .lineLimit(1)
                }
                .frame(height: 44)
            }
        }
        .padding(.horizontal, 16)
        .padding(.top, 12)
        .padding(.bottom, 10)
    }

    private func figures(size: CGFloat) -> some View {
        HStack(alignment: .bottom, spacing: 10) {
            Text(heroText)
                .font(.system(size: size, weight: .semibold))
                .tracking(-0.025 * size)
                .monospacedDigit()
                .foregroundStyle(PopoverColor.ink)
            Spacer(minLength: 0)
            VStack(alignment: .trailing, spacing: 1) {
                if store.displayMetric == .tokens {
                    Text(L("%@ in", totals.inputTokens.asShortTokens()))
                    Text(L("%@ out", totals.outputTokens.asShortTokens()))
                } else {
                    Text(callCount(totals.calls, short: false))
                    Text(combinedUsage != nil
                         ? SessionCountLabel.combinedText
                         : SessionCountLabel.text(sessions: totals.sessions, basis: totals.sessionCountBasis))
                        .help(SessionCountLabel.helpText(combined: combinedUsage != nil, basis: totals.sessionCountBasis))
                }
            }
            .font(.system(size: 12))
            .monospacedDigit()
            .foregroundStyle(PopoverColor.sub)
            .padding(.bottom, 4)
        }
    }

    private var heroText: String {
        if store.displayMetric == .tokens || store.displayMetric == .totalTokens {
            let synced = combinedUsage?.synced
            let inclusive = synced?.aligned == true ? synced?.tokens : combinedUsage?.combined.totalTokens
            let total = Double(store.displayMetric == .totalTokens ? inclusive ?? totals.totalTokens : totals.totalTokens)
            if total >= 1_000_000_000 { return String(format: "%.2fB tok", total / 1_000_000_000) }
            if total >= 1_000_000 { return String(format: "%.1fM tok", total / 1_000_000) }
            if total >= 1_000 { return String(format: "%.0fK tok", total / 1_000) }
            return String(format: "%.0f tok", total)
        }
        let shown = totals.cost.asCurrency()
        // The combined aggregate carries no estimated split, so it is never marked.
        guard combinedUsage == nil else { return shown }
        let estimated = store.payload.current.providerDetails.reduce(0.0) { $0 + ($1.estimatedCostUSD ?? 0) }
        return (isEstimatedCost(totals.cost, estimated, shown: shown) ? "~" : "") + shown
    }

    private var combinedUsage: CombinedUsage? {
        guard store.activeScope == .combined else { return nil }
        return store.payload.combined
    }

    private var totals: HeroTotals {
        HeroTotals(payload: store.payload, activeScope: store.activeScope)
    }

    private var accountRows: [ClaudeAccountRow] {
        guard store.selectedProvider == .claude else { return [] }
        return ClaudeAccountRow.rows(store.payload.current.identities)
    }

    /// The command line tool names the period too, but only in English.
    private var caption: String {
        guard !store.isDayMode else { return store.selectionName }
        return switch store.selectedPeriod {
        case .today: L("Today") + " · " + date("EEE MMM d")
        case .sevenDays: L("Last %lld days", 7)
        case .thirtyDays: L("Last %lld days", 30)
        case .month: date("MMMM yyyy")
        case .all: L("6 Months")
        case .lifetime: L("Lifetime")
        }
    }

    /// Local-model savings caption shown beneath the hero amount when the
    /// user has mapped any local model to a paid baseline via
    /// `codeburn model-savings`. Kept as a separate line so actual spend
    /// (above) and hypothetical avoided spend (below) never get summed
    /// into a misleading "real cost" by the reader.
    private var savingsCaption: String? {
        guard combinedUsage == nil else { return nil }
        let savings = store.payload.current.localModelSavings.totalUSD
        guard savings > 0 else { return nil }
        return L("Saved %@ with local models", savings.asCurrency())
    }

    private func date(_ template: String) -> String {
        let formatter = DateFormatter()
        // Localized template, not a fixed pattern: zh-Hans wants "9月11日周五",
        // not "Fri Sep 11".
        formatter.setLocalizedDateFormatFromTemplate(template)
        return formatter.string(from: Date())
    }
}

/// Where a figure will be once it is loaded.
struct Placeholder: View {
    var width: CGFloat?
    let height: CGFloat

    var body: some View {
        RoundedRectangle(cornerRadius: 5)
            .fill(PopoverColor.track)
            .frame(width: width, height: height)
            .accessibilityHidden(true)
    }
}

/// Which devices and which Claude account the figures count.
private struct ScopeMenu: View {
    @Environment(AppStore.self) private var store

    var body: some View {
        Menu {
            ForEach(MenubarScope.allCases) { scope in
                CheckedItem(label: scope.displayLabel, isOn: store.activeScope == scope) {
                    store.switchTo(scope: scope)
                }
                // Several chosen days are only counted on this Mac.
                .disabled(scope == .combined && store.selectedDays.count > 1)
            }
            if store.shouldShowClaudeConfigSelector {
                Section(L("Claude accounts")) {
                    CheckedItem(label: L("All accounts"), isOn: account == nil) {
                        store.switchTo(claudeConfigSourceId: nil)
                    }
                    ForEach(store.claudeConfigOptions) { option in
                        CheckedItem(label: option.label, isOn: account?.id == option.id) {
                            store.switchTo(claudeConfigSourceId: option.id)
                        }
                    }
                }
            }
        } label: {
            HStack(spacing: 5) {
                PopoverIconView(icon: account == nil ? .device : .account, size: 14)
                Text(account?.label ?? store.activeScope.displayLabel)
                    .lineLimit(1)
                    .truncationMode(.middle)
                Image(systemName: "chevron.down")
                    .font(.system(size: 8, weight: .bold))
            }
            .font(.system(size: 12, weight: .medium))
            .frame(maxWidth: 190, alignment: .trailing)
            .fixedSize(horizontal: false, vertical: true)
        }
        .menuStyle(.button)
        .buttonStyle(TextButtonStyle())
        .menuIndicator(.hidden)
        .accessibilityLabel(L("Which usage to count"))
        .accessibilityValue(account?.label ?? store.activeScope.displayLabel)
    }

    private var account: ClaudeConfigOption? {
        guard store.shouldShowClaudeConfigSelector, let id = store.selectedClaudeConfigSourceId else { return nil }
        return store.claudeConfigOptions.first { $0.id == id }
    }
}

struct CheckedItem: View {
    let label: String
    let isOn: Bool
    let choose: () -> Void

    var body: some View {
        Toggle(isOn: Binding(get: { isOn }, set: { _ in choose() })) { Text(verbatim: label) }
    }
}

struct HeroTotals: Equatable {
    let cost: Double
    let calls: Int
    let sessions: Int
    let sessionCountBasis: String?
    let inputTokens: Int
    let outputTokens: Int
    let totalTokens: Int

    init(cost: Double, calls: Int, sessions: Int, inputTokens: Int, outputTokens: Int, totalTokens: Int, sessionCountBasis: String? = nil) {
        self.cost = cost
        self.calls = calls
        self.sessions = sessions
        self.sessionCountBasis = sessionCountBasis
        self.inputTokens = inputTokens
        self.outputTokens = outputTokens
        self.totalTokens = totalTokens
    }

    init(payload: MenubarPayload, activeScope: MenubarScope) {
        if activeScope == .combined, let saved = payload.combined?.synced, saved.aligned == true,
           let input = saved.inputTokens, let output = saved.outputTokens {
            self.init(cost: saved.cost, calls: saved.calls, sessions: saved.sessions, inputTokens: input,
                      outputTokens: output, totalTokens: input + output)
            return
        }
        if activeScope == .combined, let combined = payload.combined?.combined {
            // Keep the numeric wire sum for compatibility. Combined-scope UI
            // must not present it as a unique or lower-bound count.
            self.init(
                cost: combined.cost,
                calls: combined.calls,
                sessions: combined.sessions,
                inputTokens: combined.inputTokens,
                outputTokens: combined.outputTokens,
                totalTokens: combined.inputTokens + combined.outputTokens
            )
            return
        }

        let current = payload.current
        self.init(
            cost: current.cost,
            calls: current.calls,
            sessions: current.shownSessions,
            inputTokens: current.inputTokens,
            outputTokens: current.outputTokens,
            totalTokens: current.inputTokens + current.outputTokens,
            sessionCountBasis: current.sessionCountBasis
        )
    }
}

struct ClaudeAccountRow: Equatable, Identifiable {
    let id: String
    let title: String
    let cost: Double
    let calls: Int
    let sessions: Int

    static func rows(_ identities: [IdentitySplitRow]) -> [ClaudeAccountRow] {
        guard identities.count >= 2 else { return [] }
        return identities.sorted { $0.cost > $1.cost }.map { identity in
            let label = identity.hash == "unattributed" ? L("Unattributed") : identity.label
            return ClaudeAccountRow(
                id: identity.hash,
                title: identity.plan.map { "\(label) · \($0)" } ?? label,
                cost: identity.cost,
                calls: identity.calls,
                sessions: identity.sessions
            )
        }
    }
}

private struct AccountRows: View {
    let rows: [ClaudeAccountRow]
    let sessionCountBasis: String?

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach(rows) { row in
                let calls = callCount(row.calls, short: false)
                SourceRow(
                    icon: .account,
                    name: row.title,
                    note: "\(calls) · \(SessionCountLabel.compact(sessions: row.sessions, basis: sessionCountBasis))",
                    value: row.cost.asShortCurrency()
                )
            }
        }
        .listedBelowTotal()
    }
}

private struct DeviceRows: View {
    let usage: CombinedUsage

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if let synced = usage.synced {
                SourceRow(icon: .device, name: L("Synced incl. cache") + " · " + Date(timeIntervalSince1970: synced.oldest / 1000).formatted(date: .numeric, time: .shortened), note: synced.tokens.asShortTokens(), value: synced.cost.asShortCurrency())
            }
            ForEach(usage.perDevice, id: \.id) { device in
                SourceRow(
                    icon: .device,
                    name: device.local ? L("%@ · local", device.name) : device.name,
                    note: device.error == nil ? device.totalTokens.asShortTokens() : nil,
                    value: device.error == nil ? device.cost.asShortCurrency() : nil
                )
            }
            QuietNote(text: L("%1$lld of %2$lld devices", usage.combined.reachableCount, usage.combined.deviceCount)
                + " · " + L("the sections below count this Mac only"))
                .padding(.top, 2)
        }
        .listedBelowTotal()
    }
}

private struct SourceRow: View {
    let icon: PopoverIcon
    let name: String
    let note: String?
    /// Nil when the device did not answer.
    let value: String?

    var body: some View {
        HStack(spacing: 7) {
            PopoverIconView(icon: icon, size: 14)
                .foregroundStyle(PopoverColor.sub)
            Text(name)
                .truncationMode(.middle)
                .help(name)
            Spacer(minLength: 4)
            if let note {
                Text(note)
                    .font(.system(size: 11))
                    .foregroundStyle(PopoverColor.sub)
                    .layoutPriority(1)
            }
            Text(value ?? L("Unavailable"))
                .fontWeight(value == nil ? .regular : .medium)
                .foregroundStyle(value == nil ? PopoverColor.sub : PopoverColor.ink)
                .layoutPriority(1)
        }
        .font(.system(size: 13))
        .monospacedDigit()
        .foregroundStyle(PopoverColor.ink)
        .lineLimit(1)
        .padding(.vertical, 3)
        .accessibilityElement(children: .combine)
    }
}

private extension View {
    @MainActor func listedBelowTotal() -> some View {
        padding(.top, 6)
            .overlay(alignment: .top) { Rectangle().fill(PopoverColor.rule).frame(height: 1) }
            .padding(.top, 8)
    }
}
