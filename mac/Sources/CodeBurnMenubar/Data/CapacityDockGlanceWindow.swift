import Foundation

/// Which usage horizon one Capacity Dock gauge reports. Several providers
/// publish both a short rolling window and a longer billing window — Claude's
/// 5-hour and weekly limits, Codex's primary and secondary rate windows — and
/// the resting rail has room for exactly one number. The kinds are deliberately
/// provider-agnostic: the dock's collapsed row is one control for every
/// provider, so the preference is "which horizon" rather than "which label".
enum CapacityDockGlanceWindowKind: String, CaseIterable, Sendable {
    /// The weekly (else monthly) billing horizon. The dock's original glance,
    /// and the default for every provider.
    case billing
    /// The provider's short rolling window: 5-hour, session, hourly, daily.
    case burst

    var other: Self {
        switch self {
        case .billing: .burst
        case .burst: .billing
        }
    }

    /// Generic name for the horizon, used where no concrete window label is at
    /// hand. Prefer the resolved window's own label when one exists.
    var displayName: String {
        switch self {
        case .billing: "weekly"
        case .burst: "5-hour"
        }
    }
}

/// What one Capacity Dock gauge draws.
enum CapacityDockGauge: Equatable {
    case window(QuotaSummary.Window)
    /// A limit that stops work is used up. `until` is nil when its reset time
    /// is not known.
    case full(QuotaSummary.Window, until: Date?)
    case unknown

    var percent: Double? {
        switch self {
        case .window(let window), .full(let window, _): window.percent
        case .unknown: nil
        }
    }

    var until: Date? {
        guard case .full(_, let until) = self else { return nil }
        return until
    }

    func label(now: Date = Date()) -> String {
        switch self {
        case .window(let window): window.percentLabel
        case .full(_, let until?): Self.waitLabel(until: until, now: now)
        case .full(_, nil): L("Full")
        case .unknown: "--"
        }
    }

    /// "48m", "3h" or "2d": one unit fits the smallest rail in every language.
    /// Minutes match the hover card; hours and days round up, so the wait is
    /// never shown shorter than it is.
    private static func waitLabel(until: Date, now: Date) -> String {
        let minutes = max(1, Int(until.timeIntervalSince(now) / 60))
        if minutes < 60 { return L("%lldm", minutes) }
        let hours = (minutes + 59) / 60
        if hours < 24 { return L("%lldh", hours) }
        return L("%lldd", (hours + 23) / 24)
    }
}

/// The line under the number of one Capacity Dock gauge.
struct CapacityDockResetLine: Equatable {
    let text: String
    let runsOut: Bool
}

extension CapacityDockGauge {
    /// Beyond six days a weekday could be read as the one this week.
    private static let weekdayHorizon: TimeInterval = 6 * 86400

    /// The time until the reset, or when the recent pace runs out before it. A
    /// full limit already shows its wait as the number.
    func resetLine(runsOutAt: Date?, now: Date = Date()) -> CapacityDockResetLine? {
        guard case .window(let window) = self, let resetsAt = window.resetsAt, resetsAt > now else { return nil }
        guard let runsOutAt, runsOutAt < min(resetsAt, now.addingTimeInterval(Self.weekdayHorizon)) else {
            return CapacityDockResetLine(text: window.resetsInLabel, runsOut: false)
        }
        // Overdue since the last reading: neither the old warning nor a calm wait is true.
        guard runsOutAt > now else { return nil }
        return CapacityDockResetLine(text: L("out %@", Self.runOutLabel(runsOutAt, now: now)), runsOut: true)
    }

    /// "15:40" today, "Tue" otherwise: a weekday and a clock do not fit the rail.
    private static func runOutLabel(_ date: Date, now: Date) -> String {
        guard !Calendar.current.isDate(date, inSameDayAs: now) else { return QuotaPace.clockLabel(date, now: now) }
        let formatter = DateFormatter()
        formatter.dateFormat = "EEE"
        return formatter.string(from: date)
    }
}

/// Pure policy for the Capacity Dock glance: which of a provider's quota
/// windows its gauge reports, given the stored preference and the windows the
/// provider actually publishes, and what a click on the gauge switches to.
///
/// Kept out of the views so the fallbacks are testable: a stored preference can
/// outlive the window it named (a plan change, a provider that stops reporting
/// its 5-hour limit), and the gauge must never go blank because of it.
enum CapacityDockGlanceWindow {
    /// Labels that mark a billing horizon. Checked first, so Claude's
    /// "Weekly · Opus" is never mistaken for a short window.
    private static let billingNeedles = ["week", "month"]
    /// Labels that mark a short rolling window across the provider adapters:
    /// "5-hour", "Hourly", "Daily", "Current session".
    private static let burstNeedles = ["hour", "session", "daily", "today", "minute"]
    private static let periodNeedles = billingNeedles + burstNeedles + ["rate limit"]
    private static let periodSuffixes = ["-day", "-min"]
    /// Pools that pay for work past a full "Monthly".
    private static let poolNames = ["Auto", "API", "On-demand", "Team pool", "Team on-demand"]

    /// Every window the provider published, `primary` included once.
    static func candidates(_ quota: QuotaSummary?) -> [QuotaSummary.Window] {
        guard let quota else { return [] }
        var candidates = quota.details
        if let primary = quota.primary, !candidates.contains(primary) {
            candidates.append(primary)
        }
        return candidates
    }

    /// The window a kind names, or nil when the provider publishes nothing for
    /// that horizon.
    static func window(
        _ kind: CapacityDockGlanceWindowKind,
        quota: QuotaSummary?
    ) -> QuotaSummary.Window? {
        switch kind {
        // The billing horizon has one definition for the whole app; reuse it
        // rather than teaching the dock a second idea of "the headline".
        case .billing: quota?.headlineWindow
        case .burst: burstWindow(quota)
        }
    }

    /// The kind the gauge actually draws. The stored choice wins when the
    /// provider reports that horizon; otherwise the other one does, so a
    /// provider with a single window still shows a number instead of `--`.
    static func resolvedKind(
        preferred: CapacityDockGlanceWindowKind,
        quota: QuotaSummary?
    ) -> CapacityDockGlanceWindowKind {
        if window(preferred, quota: quota) != nil { return preferred }
        if window(preferred.other, quota: quota) != nil { return preferred.other }
        return preferred
    }

    static func resolvedWindow(
        preferred: CapacityDockGlanceWindowKind,
        quota: QuotaSummary?
    ) -> QuotaSummary.Window? {
        window(resolvedKind(preferred: preferred, quota: quota), quota: quota)
    }

    /// What the gauge draws now. A used-up limit wins over the preferred window:
    /// a week at 42% must not hide 5 hours that are full.
    static func gauge(
        preferred: CapacityDockGlanceWindowKind,
        quota: QuotaSummary?,
        now: Date = Date()
    ) -> CapacityDockGauge {
        guard let shown = resolvedWindow(preferred: preferred, quota: quota) else { return .unknown }
        let waits = usedUpGroups(quota, shown: shown).map { wait(for: $0, now: now) }
        guard !waits.isEmpty else {
            return shown.percent >= 1 && hasResetSinceReading(shown, now: now) ? .unknown : .window(shown)
        }
        guard !waits.contains(.unknown) else { return .unknown }
        return waits.min { ($0.until ?? .distantFuture) < ($1.until ?? .distantFuture) } ?? .unknown
    }

    /// The full windows that stop work. Several groups are alternatives: work
    /// resumes with the first of them.
    private static func usedUpGroups(
        _ quota: QuotaSummary?,
        shown: QuotaSummary.Window
    ) -> [[QuotaSummary.Window]] {
        let all = candidates(quota)
        let groups = Dictionary(grouping: all.filter { $0.percent >= 1 }, by: scope(of:))
        if let wholeTool = groups[""] {
            return all.contains { poolNames.contains(name(of: $0)) && $0.percent < 1 } ? [] : [wholeTool]
        }
        if all.contains(where: { scope(of: $0).isEmpty }) { return [] }
        if all.allSatisfy({ groups[scope(of: $0)] != nil }) { return Array(groups.values) }
        return groups[scope(of: shown)].map { [$0] } ?? []
    }

    /// Within one group, work resumes with the last full window to reset.
    private static func wait(for group: [QuotaSummary.Window], now: Date) -> CapacityDockGauge {
        let waiting = group.filter { !hasResetSinceReading($0, now: now) }
        if let undated = waiting.first(where: { ($0.resetsAt ?? now) <= now }) {
            return .full(undated, until: nil)
        }
        let last = waiting.max { ($0.resetsAt ?? now) < ($1.resetsAt ?? now) }
        return last.map { .full($0, until: $0.resetsAt) } ?? .unknown
    }

    /// The model, model group or pool a window covers: "Opus" for
    /// "Weekly · Opus", empty for "Weekly".
    private static func scope(of window: QuotaSummary.Window) -> String {
        name(of: window)
            .components(separatedBy: " · ")
            .filter { part in
                !matches(part, periodNeedles) && !periodSuffixes.contains { part.lowercased().hasSuffix($0) }
            }
            .joined(separator: " · ")
    }

    private static func name(of window: QuotaSummary.Window) -> String {
        window.storageLabel ?? window.label
    }

    /// The reading is older than the window's reset, so nothing is known about
    /// the new cycle yet.
    private static func hasResetSinceReading(_ window: QuotaSummary.Window, now: Date) -> Bool {
        guard let resetsAt = window.resetsAt, resetsAt <= now else { return false }
        return (window.fetchedAt ?? .distantPast) < resetsAt
    }

    /// Whether this provider has two distinct horizons to switch between. A
    /// provider that reports one window — or whose short window *is* its
    /// billing window — offers nothing to switch, so the gauge keeps its
    /// existing click behaviour there. The same goes for a full limit that holds
    /// the gauge on both horizons.
    static func isSwitchable(quota: QuotaSummary?, now: Date = Date()) -> Bool {
        guard gauge(preferred: .billing, quota: quota, now: now) != gauge(preferred: .burst, quota: quota, now: now),
              let billing = window(.billing, quota: quota),
              let burst = window(.burst, quota: quota) else { return false }
        return billing != burst
    }

    /// What a click on the gauge selects. A provider with one usable horizon
    /// keeps the kind it is already drawing, so the click is a no-op rather
    /// than a stored change that redraws nothing.
    static func next(
        after preferred: CapacityDockGlanceWindowKind,
        quota: QuotaSummary?
    ) -> CapacityDockGlanceWindowKind {
        let resolved = resolvedKind(preferred: preferred, quota: quota)
        guard isSwitchable(quota: quota) else { return resolved }
        return resolved.other
    }

    private static func burstWindow(_ quota: QuotaSummary?) -> QuotaSummary.Window? {
        candidates(quota).first { window in
            guard !matches(window.label, billingNeedles) else { return false }
            return matches(window.label, burstNeedles)
        }
    }

    private static func matches(_ label: String, _ needles: [String]) -> Bool {
        needles.contains { label.range(of: $0, options: .caseInsensitive) != nil }
    }
}
