import AppKit
import SwiftUI

/// The limits of every connected tool, or all details of the chosen one.
struct LimitsSection: View {
    @Environment(AppStore.self) private var store

    static let tools: [ProviderFilter] = [.claude, .codex, .kimiCode, .gemini, .copilot, .antigravity]

    var body: some View {
        if store.selectedProvider == .all {
            overview
        } else if Self.tools.contains(store.selectedProvider) {
            ToolLimits(tool: store.selectedProvider)
        } else {
            QuietNote(text: L("%@ does not report any limits.", store.selectedProvider.displayLabel))
        }
    }

    private var connected: [QuotaSummary] {
        Self.tools.compactMap { store.settledQuotaSummary(for: $0) }.filter { $0.connection != .disconnected }
    }

    @ViewBuilder
    private var overview: some View {
        if connected.isEmpty {
            HStack(spacing: 8) {
                QuietNote(text: L("No limits connected yet."))
                Button(L("Settings…")) { AppDelegate.current?.openSettings() }
                    .buttonStyle(PopoverButtonStyle(isSmall: true))
            }
        } else {
            VStack(alignment: .leading, spacing: 12) {
                ForEach(connected, id: \.providerFilter) { quota in
                    VStack(alignment: .leading, spacing: 4) {
                        LimitsHeading(quota: quota)
                        if quota.showsWindows {
                            LimitWindowRows(quota: quota, showsProjection: false)
                        } else {
                            HStack(alignment: .top, spacing: 8) {
                                QuietNote(text: quota.missingReason)
                                if case .terminalFailure = quota.connection {
                                    TryingButton(tool: quota.providerFilter, title: L("Reconnect"), style: PopoverButtonStyle(isSmall: true)) {
                                        await store.connectQuotaProvider(quota.providerFilter)
                                    }
                                } else if quota.connection == .transientFailure {
                                    TryingButton(tool: quota.providerFilter, title: L("Retry"), style: PopoverButtonStyle(isSmall: true)) {
                                        await store.readLimitsAgain(quota.providerFilter)
                                    }
                                }
                            }
                        }
                    }
                }
                LimitsFootnote(quotas: connected.filter(\.showsWindows))
            }
        }
    }
}

extension AppStore {
    /// When a tool's limits were last read.
    func limitsReadAt(_ tool: ProviderFilter) -> Date? {
        switch tool {
        case .claude: subscription?.fetchedAt
        case .codex: codexUsage?.fetchedAt
        case .kimiCode: kimiUsage?.fetchedAt
        case .gemini: geminiUsage?.fetchedAt
        case .copilot: copilotUsage?.fetchedAt
        case .antigravity: antigravityUsage?.fetchedAt
        default: nil
        }
    }

    func readLimitsAgain(_ tool: ProviderFilter) async {
        switch tool {
        case .claude:
            ClaudeSubscriptionService.clearUsageBlock()
            await refreshSubscription()
        case .codex: await refreshCodex()
        case .kimiCode: await refreshKimi()
        case .gemini: await refreshGemini()
        case .copilot: await refreshCopilot()
        default: await refreshAntigravity()
        }
    }

    /// The limits that are nearly used up, one for each tool and the fullest
    /// first, without those the open sections show anyway.
    func tightLimits(besides open: [PopoverSection]) -> [QuotaWarning] {
        let tools = LimitsSection.tools.filter {
            !open.contains(.limits) || (selectedProvider != .all && selectedProvider != $0)
        }
        return tools.compactMap { settledQuotaSummary(for: $0) }.filter(\.isTight).compactMap { quota in
            quota.worstWindow.map {
                QuotaWarning(
                    name: quota.providerFilter.displayLabel, percent: $0.percent * 100,
                    windowLabel: $0.periodName, resetsAt: $0.resetsAt
                )
            }
        }
        .sorted { $0.percent > $1.percent }
    }

    /// What to know about a reading before trusting it. Nil when it is fresh.
    func limitsNote(_ quota: QuotaSummary) -> String? {
        guard quota.showsWindows else { return nil }
        let readAt = limitsReadAt(quota.providerFilter)
        let notes = [
            quota.connection == .transientFailure ? L("retrying") : nil,
            readAt.flatMap { QuotaSummary.isFresh(fetchedAt: $0) ? nil : L("as of %@", readingTime($0)) },
        ].compactMap { $0 }
        return notes.isEmpty ? nil : notes.joined(separator: " · ")
    }
}

private struct LimitsHeading: View {
    @Environment(AppStore.self) private var store
    let quota: QuotaSummary

    var body: some View {
        HStack(spacing: 7) {
            ToolLogo(filter: quota.providerFilter)
            Text(quota.providerFilter.displayLabel)
                .font(.system(size: 13, weight: .semibold))
            if let plan = quota.planLabel, !plan.isEmpty, plan != quota.providerFilter.displayLabel {
                Text(plan)
                    .font(.system(size: 11))
                    .foregroundStyle(PopoverColor.sub)
                    .truncationMode(.tail)
            }
            Spacer(minLength: 0)
            if let note = store.limitsNote(quota) {
                Text(note)
                    .font(.system(size: 11))
                    .foregroundStyle(PopoverColor.sub)
            }
        }
        .lineLimit(1)
        .foregroundStyle(PopoverColor.ink)
    }
}

/// Says that it is trying, for a moment even when the answer is there at once.
/// Without that a second failure looks as if the click did nothing.
private struct TryingButton: View {
    @Environment(AppStore.self) private var store
    let tool: ProviderFilter
    let title: String
    let style: PopoverButtonStyle
    let action: () async -> Void
    @State private var wasClicked = false

    /// A connect can take a minute, and the window may have been closed meanwhile.
    private var isTrying: Bool { wasClicked || store.limitsLoadState(tool) == .bootstrapping }

    var body: some View {
        Button {
            guard !isTrying else { return }
            wasClicked = true
            Task {
                async let pause: Void? = try? Task.sleep(for: .milliseconds(700))
                await action()
                _ = await pause
                wasClicked = false
            }
        } label: {
            Text(title)
                .opacity(isTrying ? 0 : 1)
                .overlay {
                    if isTrying {
                        if style.isMain {
                            ProgressView().controlSize(.mini).environment(\.colorScheme, .dark)
                        } else {
                            ProgressView().controlSize(.mini)
                        }
                    }
                }
        }
        .buttonStyle(style)
        .accessibilityLabel(title)
        .accessibilityValue(isTrying ? L("Loading…") : "")
    }
}

/// Explains the mark on the bars.
private struct LimitsFootnote: View {
    let quotas: [QuotaSummary]
    @AppStorage(LimitWindowRows.showsClockKey) private var showsClock = false

    var body: some View {
        if quotas.contains(where: { $0.allWindows.contains { $0.evenPace() != nil } }) {
            QuietNote(text: showsClock
                ? L("The mark on a bar is an even pace. Times are when it resets.")
                : L("The mark on a bar is an even pace. Times are until the reset."))
        }
    }
}

extension QuotaSummary.Window {
    func hasReset(now: Date = Date()) -> Bool {
        QuotaSummary.hasReset(resetsAt, since: fetchedAt, now: now)
    }

    /// Where an even pace would be by now, 0...1. Nil when the length of the
    /// window is not known or the reading is too old to compare with it.
    func evenPace(now: Date = Date()) -> Double? {
        guard isFresh(at: now), let resetsAt, let windowSeconds, windowSeconds > 0 else { return nil }
        let remaining = resetsAt.timeIntervalSince(now)
        guard remaining > 0, remaining <= Double(windowSeconds) else { return nil }
        return 1 - remaining / Double(windowSeconds)
    }

    /// The adapters' own names stay as they are; only the periods in them are
    /// translated.
    @MainActor var periodName: String {
        label.components(separatedBy: " · ").map { part in
            switch part {
            case "5-hour": L("5-hour")
            case "Weekly": L("Weekly")
            case "Monthly": L("Monthly")
            case "Daily": L("Daily")
            default: part
            }
        }
        .joined(separator: " · ")
    }
}

/// One line per limit window: name, bar, how full, when it resets.
struct LimitWindowRows: View {
    static let showsLeftKey = "codeburn.popover.limitsShowLeft"
    static let showsClockKey = "codeburn.popover.limitsShowClock"

    let quota: QuotaSummary
    /// The chosen tool says where every window ends up; elsewhere only a window
    /// that runs out before its reset says so.
    let showsProjection: Bool

    @Environment(AppStore.self) private var store
    @AppStorage(showsLeftKey) private var showsLeft = false
    @AppStorage(showsClockKey) private var showsClock = false
    @State private var lastCycle: [String: Double] = [:]

    var body: some View {
        VStack(alignment: .leading, spacing: 5) {
            ForEach(Array(quota.allWindows.enumerated()), id: \.offset) { _, window in
                row(window)
            }
        }
        .task(id: quota.allWindows.first?.fetchedAt) { await readLastCycle() }
    }

    private func row(_ window: QuotaSummary.Window) -> some View {
        let hasReset = window.hasReset()
        return VStack(alignment: .leading, spacing: 1) {
            HStack(spacing: 8) {
                Text(window.periodName)
                    .foregroundStyle(PopoverColor.ink)
                    .lineLimit(2)
                    .truncationMode(.middle)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(width: 92, alignment: .leading)
                    .help(window.periodName)
                FillBar(fraction: hasReset ? nil : window.percent, mark: window.evenPace())
                Button { showsLeft.toggle() } label: {
                    Text(hasReset ? "?" : percentText(window))
                        .fontWeight(.medium)
                        .foregroundStyle(hasReset ? PopoverColor.sub : FillLevel(fraction: window.percent).text)
                        .frame(width: showsLeft ? 60 : 36, alignment: .trailing)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .help(L("Used or left"))
                Button { showsClock.toggle() } label: {
                    Text(hasReset ? "" : timeText(window))
                        .font(.system(size: 11))
                        .foregroundStyle(PopoverColor.sub)
                        .frame(width: showsClock ? 66 : 54, alignment: .trailing)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .help(L("Time left or time of day"))
            }
            .font(.system(size: 12))
            .monospacedDigit()
            .lineLimit(1)
            .minimumScaleFactor(0.8)
            if let note = note(window) {
                Text(note.text)
                    .font(.system(size: 11))
                    .foregroundStyle(note.isWarning ? PopoverColor.warn : PopoverColor.sub)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    private func percentText(_ window: QuotaSummary.Window) -> String {
        guard showsLeft else { return window.percentLabel }
        return L("%lld%% left", max(0, 100 - Int((window.percent * 100).rounded())))
    }

    private func timeText(_ window: QuotaSummary.Window) -> String {
        guard showsClock, let resetsAt = window.resetsAt, resetsAt > Date() else { return window.resetsInLabel }
        return QuotaPace.clockLabel(resetsAt)
    }

    private func note(_ window: QuotaSummary.Window) -> (text: String, isWarning: Bool)? {
        if window.hasReset() { return (L("Reset since it was last read."), false) }
        guard QuotaSummary.isFresh(fetchedAt: store.limitsReadAt(quota.providerFilter)) else { return nil }
        let forecast = store.quotaForecast(
            provider: quota.providerFilter.rawValue, label: window.label, resetsAt: window.resetsAt
        )
        if showsProjection, let projection = projection(window, forecast: forecast) {
            let runsOut = if case .runsOut = forecast { true } else { false }
            return (projection.caption, projection.willOverflow || runsOut)
        }
        guard case .runsOut(let date) = forecast, date > Date() else { return nil }
        return (L("Full in %@ at this pace", QuotaPacePresentation.countdownLabel(from: Date(), to: date)), true)
    }

    private func projection(_ window: QuotaSummary.Window, forecast: QuotaPace.Forecast?) -> WindowProjection? {
        switch quota.providerFilter {
        case .claude:
            // A window that has only just begun says nothing about its end; the
            // cycle before it does.
            if let elapsed = window.evenPace(), elapsed > 0.05, window.percent > 0 {
                let percent = window.percent * 100 / elapsed
                return WindowProjection(percent: percent, willOverflow: percent > 100, forecast: forecast, source: .linear)
            }
            return lastCycle[window.label].map {
                WindowProjection(percent: $0, willOverflow: $0 > 100, forecast: forecast, source: .historicalBaseline)
            }
        case .codex:
            guard let seconds = window.windowSeconds, let result = QuotaPace.evaluate(
                usedPercent: window.percent * 100, resetsAt: window.resetsAt, windowSeconds: seconds
            ) else { return nil }
            return WindowProjection(
                percent: result.projectedPercent,
                willOverflow: result.willOverflow,
                forecast: forecast,
                source: .linear,
                deltaPercent: result.deltaPercent,
                compact: TimeInterval(seconds) <= QuotaPace.etaSuppressionMaxSeconds
            )
        default:
            return nil
        }
    }

    private func readLastCycle() async {
        guard showsProjection, quota.providerFilter == .claude else { return }
        var result: [String: Double] = [:]
        for window in quota.allWindows {
            guard let resetsAt = window.resetsAt else { continue }
            let key = switch window.label {
            case "5-hour": "five_hour"
            case "Weekly": "seven_day"
            case "Weekly · Opus": "seven_day_opus"
            case "Weekly · Sonnet": "seven_day_sonnet"
            default: "scoped_" + window.label.replacingOccurrences(of: "Weekly · ", with: "")
            }
            result[window.label] = await SubscriptionSnapshotStore.previousWindowFinal(windowKey: key, currentResetsAt: resetsAt)
        }
        lastCycle = result
    }
}

/// Everything about one tool's limits, and the way to connect it.
private struct ToolLimits: View {
    @Environment(AppStore.self) private var store
    let tool: ProviderFilter

    var body: some View {
        switch state {
        case .usage(let idleNote):
            usage(idleNote: idleNote)
        case .loading(let message):
            HStack(spacing: 8) {
                ProgressView().controlSize(.small)
                Text(message)
                    .font(.system(size: 12))
                    .foregroundStyle(PopoverColor.sub)
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 14)
        case .connect(let title, let message):
            card(icon: "link", title: title, message: own(message), button: L("Connect"), action: connect)
        case .missing(let title, let message):
            card(icon: "key.slash", title: title, message: own(message), button: L("Try Again"), action: connect)
        case .failed(let error):
            card(icon: "exclamationmark.triangle", title: L("Couldn't load plan data"), message: error.map { Text(verbatim: $0) }, button: L("Retry"), action: refresh)
        case .reconnect(let title, let reason, let advice):
            card(
                icon: "arrow.triangle.2.circlepath", title: title,
                message: reason.map { Text(verbatim: $0) } ?? own(advice),
                button: L("Reconnect"), action: connect
            )
        }
    }

    /// The app's own texts mark commands with backticks. What a service answers
    /// is shown as it is.
    private func own(_ message: String) -> Text { Text(.init(message)) }

    private enum LimitsState {
        case usage(idleNote: String?)
        case loading(String)
        case connect(title: String, message: String)
        case missing(title: String, message: String)
        case failed(String?)
        case reconnect(title: String, reason: String?, advice: String)
    }

    private var state: LimitsState {
        switch tool {
        case .claude: claudeState
        case .codex: codexState
        case .kimiCode: kimiState
        case .gemini: geminiState
        case .copilot: copilotState
        default: antigravityState
        }
    }

    /// What was known before a read that is running now, so the window stays as
    /// it is until the answer is there.
    private func settled(_ current: SubscriptionLoadState) -> SubscriptionLoadState {
        store.settledLimitsStates[tool] ?? current
    }

    private var claudeState: LimitsState {
        let reading = L("Reading Claude credentials...")
        let hasUsage = store.subscription != nil
        switch settled(store.subscriptionLoadState) {
        case .notBootstrapped, .dormant:
            return .connect(
                title: L("Connect Claude subscription"),
                message: L("CodeBurn will read your Claude Code credentials once. macOS will ask permission. After that, the live quota bar shows next to the Claude tab and updates automatically.")
            )
        case .bootstrapping:
            return .loading(reading)
        case .loading, .loaded:
            return hasUsage ? .usage(idleNote: nil) : .loading(reading)
        case .noCredentials:
            return .missing(
                title: L("No Claude credentials found"),
                message: L("Sign in with Claude Code first: open `claude` in your terminal and type `/login`. Then click Try Again.")
            )
        case .failed:
            return .failed(store.subscriptionError)
        case .transientFailure:
            return hasUsage ? .usage(idleNote: nil) : .failed(store.subscriptionError ?? L("Anthropic temporarily unreachable. Retrying."))
        case .terminalFailure(let reason):
            return .reconnect(
                title: L("Reconnect Claude"),
                reason: reason, advice: L("Your Claude session has expired. Open Claude Code in your terminal and type `/login`, then click Reconnect.")
            )
        }
    }

    private var codexState: LimitsState {
        let reading = L("Reading Codex CLI credentials...")
        let hasUsage = store.codexUsage != nil
        switch settled(store.codexLoadState) {
        case .notBootstrapped, .dormant:
            return .connect(
                title: L("Connect ChatGPT subscription"),
                message: L("CodeBurn will read your Codex CLI credentials once. After that, the live quota bar shows next to the Codex tab and updates automatically.")
            )
        case .bootstrapping:
            return .loading(reading)
        case .loading, .loaded:
            return hasUsage ? .usage(idleNote: nil) : .loading(reading)
        case .noCredentials:
            return .missing(
                title: L("No Codex credentials found"),
                message: L("Sign in with Codex first: run `codex login` in your terminal. Then click Try Again.")
            )
        case .failed:
            return .failed(store.codexError)
        case .transientFailure:
            return hasUsage ? .usage(idleNote: nil) : .failed(store.codexError ?? L("ChatGPT temporarily unreachable. Retrying."))
        case .terminalFailure(let reason):
            return .reconnect(
                title: L("Reconnect Codex"),
                reason: reason, advice: L("Your ChatGPT session has expired. Run `codex login` in your terminal, then click Reconnect.")
            )
        }
    }

    private var kimiState: LimitsState {
        switch KimiQuotaPresentation.planContent(loadState: settled(store.kimiLoadState), hasUsage: store.kimiUsage != nil) {
        case .noCredentials:
            .missing(
                title: L("No Kimi Code credentials found"),
                message: L("Sign in with the Kimi CLI first. Then click Try Again.")
            )
        case .loading: .loading(L("Reading Kimi Code credentials..."))
        case .failed: .failed(store.kimiError)
        case .transientFailed: .failed(store.kimiError ?? L("Kimi temporarily unreachable. Retrying."))
        case .reconnect(let reason):
            .reconnect(
                title: L("Refresh Kimi Code login"),
                reason: reason, advice: L("Kimi Code tokens are short-lived. Run the Kimi CLI once to refresh your login, then click Reconnect.")
            )
        case .usage(let idle): .usage(idleNote: idle ? L("Login idle. Run the Kimi CLI to refresh.") : nil)
        }
    }

    private var geminiState: LimitsState {
        switch GeminiQuotaPresentation.planContent(loadState: settled(store.geminiLoadState), hasUsage: store.geminiUsage != nil) {
        case .noCredentials:
            .missing(
                title: L("No Gemini credentials found"),
                message: L("Sign in with the Gemini CLI first. Then click Try Again.")
            )
        case .loading: .loading(L("Reading Gemini credentials..."))
        case .failed: .failed(store.geminiError)
        case .transientFailed: .failed(store.geminiError ?? L("Gemini temporarily unreachable. Retrying."))
        case .reconnect(let reason):
            .reconnect(
                title: L("Refresh Gemini login"),
                reason: reason, advice: L("Your Gemini login has expired. Run the Gemini CLI once to refresh it, then click Reconnect.")
            )
        case .usage(let idle): .usage(idleNote: idle ? L("Login idle. Run the Gemini CLI to refresh.") : nil)
        }
    }

    private var copilotState: LimitsState {
        switch CopilotQuotaPresentation.planContent(
            loadState: settled(store.copilotLoadState),
            hasUsage: store.copilotUsage != nil,
            explicitlyDisconnected: CopilotExplicitDisconnect.isSet(defaults: store.copilotQuotaRuntime.defaults)
        ) {
        case .noCredentials:
            .missing(
                title: CopilotQuotaPresentation.noCredentialsPlanTitle,
                message: CopilotQuotaPresentation.noCredentialsPlanMessage
            )
        case .disconnected:
            .connect(
                title: CopilotQuotaPresentation.disconnectedPlanTitle,
                message: CopilotQuotaPresentation.disconnectedPlanMessage
            )
        case .loading: .loading(L("Reading Copilot credentials..."))
        case .failed: .failed(store.copilotError)
        case .transientFailed: .failed(store.copilotError ?? L("GitHub temporarily unreachable. Retrying."))
        case .reconnect(let reason):
            .reconnect(
                title: L("Refresh Copilot login"),
                reason: reason, advice: L("Your Copilot sign-in has expired. Sign in via an editor's Copilot plugin again, then click Reconnect.")
            )
        case .usage(let idle): .usage(idleNote: idle ? L("Login idle. Sign in via an editor's Copilot plugin to refresh.") : nil)
        }
    }

    private var antigravityState: LimitsState {
        switch AntigravityQuotaPresentation.planContent(loadState: settled(store.antigravityLoadState), hasUsage: store.antigravityUsage != nil) {
        case .noCredentials:
            .missing(
                title: L("No local Antigravity server found"),
                message: L("Start the Antigravity app, then click Try Again.")
            )
        case .loading: .loading(L("Probing the local Antigravity server..."))
        case .failed: .failed(store.antigravityError)
        case .transientFailed: .failed(store.antigravityError ?? L("Local Antigravity server unreachable. Retrying."))
        case .reconnect(let reason):
            .reconnect(
                title: L("Reconnect Antigravity"),
                reason: reason, advice: L("Start the Antigravity app, then click Reconnect.")
            )
        case .usage(let idle): .usage(idleNote: idle ? L("Server disconnected. Start the Antigravity app to refresh.") : nil)
        }
    }

    @ViewBuilder
    private func usage(idleNote: String?) -> some View {
        if let quota = store.settledQuotaSummary(for: tool) {
            VStack(alignment: .leading, spacing: 6) {
                LimitsHeading(quota: quota)
                if quota.allWindows.isEmpty {
                    QuietNote(text: L("No limits reported."))
                } else {
                    LimitWindowRows(quota: quota, showsProjection: true)
                }
                ForEach(Array(quota.footerLines.enumerated()), id: \.offset) { _, line in
                    QuietNote(text: line)
                }
                if tool == .kimiCode, let parallel = store.kimiUsage?.parallelLimit, parallel > 0 {
                    FigureRow(name: L("Parallel sessions"), value: "\(parallel)")
                }
                if let idleNote { QuietNote(text: idleNote) }
                LimitsFootnote(quotas: [quota])
            }
        }
    }

    private func card(icon: String, title: String, message: Text?, button: String, action: @escaping () async -> Void) -> some View {
        VStack(spacing: 6) {
            Image(systemName: icon)
                .font(.system(size: 17))
                .foregroundStyle(PopoverColor.sub)
            Text(title)
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(PopoverColor.ink)
            if let message {
                message
                    .font(.system(size: 12))
                    .foregroundStyle(PopoverColor.sub)
                    .lineLimit(6)
            }
            TryingButton(tool: tool, title: button, style: PopoverButtonStyle(isMain: true), action: action)
                .padding(.top, 4)
        }
        .multilineTextAlignment(.center)
        .frame(maxWidth: .infinity)
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
    }

    private func connect() async {
        await store.connectQuotaProvider(tool)
    }

    private func refresh() async {
        await store.readLimitsAgain(tool)
    }
}

struct WindowProjection {
    enum Source { case linear, historicalBaseline }
    let percent: Double
    let willOverflow: Bool
    /// The recent-pace run-out, which the caption reports instead of the
    /// whole-window projection's.
    var forecast: QuotaPace.Forecast? = nil
    let source: Source
    /// used% − expected%; set by pace-aware callers (#726) to get the
    /// deficit/reserve caption. Nil keeps the original caption wording.
    var deltaPercent: Double? = nil
    /// Stage-only caption: deficit/reserve without projection. Used on short
    /// windows where a linear extrapolation isn't defensible.
    var compact: Bool = false

    var caption: String {
        // Deficit-first wording (#726): pace state up front, projection or
        // ETA after it, and no projection on windows flagged compact.
        if let delta = deltaPercent {
            if abs(delta) <= 2 {
                return withForecast(compact ? L("On pace") : atReset)
            }
            let stage = delta > 0
                ? L("%@%% in deficit", String(format: "%.0f", delta))
                : L("%@%% in reserve", String(format: "%.0f", -delta))
            if compact || runsOut || pacesDisagree { return withForecast(stage) }
            return withForecast(L("%1$@ · %2$@ at reset", stage, projected))
        }
        switch source {
        case .linear: return withForecast(atReset)
        case .historicalBaseline: return L("Based on last cycle: %@", projected)
        }
    }

    private var projected: String { String(format: "%.0f%%", percent) }

    private var runsOut: Bool {
        if case .runsOut = forecast { true } else { false }
    }

    /// `percent` averages the whole window and `forecast` follows the last few
    /// hours. Where one says the quota runs out and the other says it lasts, the
    /// caption names both paces (#2113).
    private var pacesDisagree: Bool {
        guard !compact, forecast != nil else { return false }
        return runsOut != (percent > 100)
    }

    private var atReset: String {
        pacesDisagree ? L("On average: %@ at reset", projected) : L("On pace: %@ at reset", projected)
    }

    private func withForecast(_ caption: String) -> String {
        switch forecast {
        case let .runsOut(hit) where pacesDisagree: L("%1$@ · at recent pace, 100%% %2$@", caption, relativeReset(hit))
        case let .runsOut(hit): L("%1$@ · hits 100%% %2$@", caption, relativeReset(hit))
        case .lastsUntilReset where pacesDisagree: L("%@ · at recent pace, lasts until reset", caption)
        case .lastsUntilReset: L("%@ · lasts until reset", caption)
        case nil: caption
        }
    }
}

private func relativeReset(_ date: Date) -> String {
    let interval = date.timeIntervalSinceNow
    if interval <= 0 { return L("now") }
    let hours = interval / 3600
    if hours < 1 {
        let minutes = Int(ceil(interval / 60))
        return L("in %lldm", minutes)
    }
    if hours < 24 { return L("in %lldh", Int(ceil(hours))) }
    let days = Int(ceil(hours / 24))
    return L("in %lldd", days)
}
