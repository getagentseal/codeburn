import AppKit
import SwiftUI

/// Shared state read by the NSEvent local monitor closure. The closure
/// snapshots its captured environment at install time, so SwiftUI @State
/// can't be used directly — a reference-type holder keeps the latest hover
/// status visible to the monitor across SwiftUI updates.
@MainActor
final class AgentTabStripScrollState {
    static let shared = AgentTabStripScrollState()
    var isStripHovered: Bool = false
}

struct AgentTabStrip: View {
    @Environment(AppStore.self) private var store
    @State private var stripViewportWidth: CGFloat = 0
    @State private var stripContentWidth: CGFloat = 0
    @State private var scrollWheelMonitor: Any?
    @State private var viewportAnchor: ProviderFilter?
    @State private var chipFrames: [ProviderFilter: CGRect] = [:]
    @State private var lastPeriodAll: MenubarPayload?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private static let stripSpace = "agentTabStrip"

    var body: some View {
        GeometryReader { viewportGeo in
            ScrollViewReader { proxy in
                HStack(spacing: 0) {
                    if isOverflowing {
                        arrow("chevron.left", label: L("Show previous tools"), isEnabled: canMoveBackward, isTight: hasTightTool(before: true)) {
                            pageProviderStrip(direction: .backward, proxy: proxy)
                        }
                    }

                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 2) {
                            ForEach(visibleFilters) { filter in
                                AgentTab(
                                    filter: filter,
                                    cost: cost(for: filter),
                                    isCostKnown: store.hasCachedData || store.periodAllPayload != nil,
                                    isEstimated: isEstimated(filter),
                                    isActive: store.selectedProvider == filter,
                                    quota: store.settledQuotaSummary(for: filter)
                                ) {
                                    viewportAnchor = filter
                                    store.switchTo(provider: filter)
                                    withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.18)) {
                                        proxy.scrollTo(filter.id, anchor: .center)
                                    }
                                }
                                .background(
                                    GeometryReader { chip in
                                        Color.clear.preference(
                                            key: ChipFramesKey.self,
                                            value: [filter: chip.frame(in: .named(Self.stripSpace))]
                                        )
                                    }
                                )
                                .id(filter.id)
                            }
                        }
                        .background(
                            GeometryReader { contentGeo in
                                Color.clear
                                    .onAppear {
                                        stripContentWidth = contentGeo.size.width
                                    }
                                    .onChange(of: contentGeo.size.width) { _, newWidth in
                                        stripContentWidth = newWidth
                                    }
                            }
                        )
                    }
                    .coordinateSpace(name: Self.stripSpace)
                    .onPreferenceChange(ChipFramesKey.self) { frames in
                        MainActor.assumeIsolated { chipFrames = frames }
                    }
                    .onHover { hovering in
                        AgentTabStripScrollState.shared.isStripHovered = hovering
                    }

                    if isOverflowing {
                        arrow("chevron.right", label: L("Show next tools"), isEnabled: canMoveForward, isTight: hasTightTool(before: false)) {
                            pageProviderStrip(direction: .forward, proxy: proxy)
                        }
                    }
                }
                .onAppear {
                    stripViewportWidth = viewportGeo.size.width
                    installScrollWheelMonitorIfNeeded()
                    viewportAnchor = pagingState.viewportAnchor
                    scrollToViewportAnchor(proxy: proxy)
                }
                .onChange(of: viewportGeo.size.width) { _, newWidth in
                    stripViewportWidth = newWidth
                }
                .onChange(of: store.selectedProvider) { _, newProvider in
                    viewportAnchor = visibleFilters.contains(newProvider) ? newProvider : pagingState.viewportAnchor
                    scrollToViewportAnchor(proxy: proxy)
                }
                .onChange(of: store.periodAllPayload?.generated, initial: true) {
                    if let current = store.periodAllPayload { lastPeriodAll = current }
                }
                .onChange(of: visibleFilters) { _, _ in
                    viewportAnchor = pagingState.viewportAnchor
                    scrollToViewportAnchor(proxy: proxy)
                }
                .onDisappear {
                    removeScrollWheelMonitorIfNeeded()
                }
            }
        }
        .frame(height: AgentTab.height)
        .padding(.horizontal, 8)
        .padding(.bottom, 8)
    }

    private func arrow(
        _ symbol: String, label: String, isEnabled: Bool, isTight: Bool, action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            Image(systemName: symbol)
                .font(.system(size: 10, weight: .semibold))
                .foregroundStyle(isTight ? PopoverColor.warn : PopoverColor.sub)
                .frame(width: Self.arrowWidth, height: AgentTab.height)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .opacity(isEnabled ? 1 : 0.3)
        .disabled(!isEnabled)
        .help(label)
        .accessibilityLabel(label)
    }

    /// A tool with a nearly used-up limit that is scrolled out of sight.
    private func hasTightTool(before: Bool) -> Bool {
        let visibleWidth = stripViewportWidth - 2 * Self.arrowWidth
        return visibleFilters.contains { filter in
            guard let frame = chipFrames[filter],
                  before ? frame.maxX < 20 : frame.minX > visibleWidth - 20 else { return false }
            return isTight(filter)
        }
    }

    private func isTight(_ filter: ProviderFilter) -> Bool {
        store.settledQuotaSummary(for: filter)?.isTight ?? false
    }

    private static let arrowWidth: CGFloat = 18

    private var periodAll: MenubarPayload {
        // `store.payload` is the SCOPED selection. Falling back to it while the
        // selection has no cached data of its own used to surface the previous
        // provider's totals here; the same hasCachedData gate the popover body
        // uses keeps that out of the tab strip.
        // While a period loads, the tools of the one before stay in place, without
        // their amounts.
        store.periodAllPayload ?? (store.hasCachedData ? store.payload : lastPeriodAll ?? .empty)
    }

    private var visibleFilters: [ProviderFilter] {
        // Tabs reflect the selected range. The payload's activity signal keeps
        // token-only and subscription/flat-rate providers visible while hiding
        // providers merely discovered on disk. Older payloads lack the activity
        // signal, so their zero-cost discovery rows fail closed. A tool near a
        // limit is always there: it is what colors the flame in the menu bar.
        let activeKeys = ProviderVisibility.activeKeys(
            providerDetails: periodAll.current.providerDetails,
            legacyProviders: periodAll.current.providers
        )
        let costs = Dictionary(uniqueKeysWithValues: ProviderFilter.allCases.map { ($0, cost(for: $0)) })
        let detected = ProviderFilter.allCases.filter { filter in
            filter == .all
                || filter == store.selectedProvider
                || activeKeys.contains(filter.cliArg)
                || filter.providerKeys.contains(where: activeKeys.contains)
                || isTight(filter)
        }
        return detected.sorted { a, b in
            if a == .all { return true }
            if b == .all { return false }
            let ca = costs[a, default: 0]
            let cb = costs[b, default: 0]
            if ca != cb { return ca > cb }
            return a.rawValue < b.rawValue
        }
    }

    private func isEstimated(_ filter: ProviderFilter) -> Bool {
        guard filter != .all else { return false }
        let estimated = periodAll.current.providerDetails
            .filter { filter.providerKeys.contains($0.id.lowercased()) || filter.providerKeys.contains($0.label.lowercased()) }
            .reduce(0.0) { $0 + ($1.estimatedCostUSD ?? 0) }
        return isEstimatedCost(cost(for: filter), estimated, shown: cost(for: filter).asShortCurrency())
    }

    private func cost(for filter: ProviderFilter) -> Double {
        let data = periodAll
        if filter == .all { return data.current.cost }
        let providers = Dictionary(
            data.current.providers.map { ($0.key.lowercased(), $0.value) },
            uniquingKeysWith: +
        )
        return filter.providerKeys.reduce(0.0) { sum, key in
            sum + (providers[key] ?? 0)
        }
    }

    private var pagingState: ProviderStripPagingState {
        ProviderStripPagingState(
            filters: visibleFilters,
            selectedProvider: store.selectedProvider,
            viewportAnchor: viewportAnchor
        )
    }

    private var canMoveBackward: Bool { pagingState.canMoveBackward }
    private var canMoveForward: Bool { pagingState.canMoveForward }
    private var isOverflowing: Bool { stripContentWidth > stripViewportWidth }

    private func pageProviderStrip(direction: ProviderStripPagingDirection, proxy: ScrollViewProxy) {
        var state = pagingState
        guard let target = state.move(direction: direction) else { return }
        viewportAnchor = target
        scrollToViewportAnchor(proxy: proxy)
    }

    private func scrollToViewportAnchor(proxy: ScrollViewProxy) {
        guard let viewportAnchor else { return }
        withAnimation(reduceMotion ? nil : .easeInOut(duration: 0.18)) {
            proxy.scrollTo(viewportAnchor.id, anchor: .center)
        }
    }

    /// Standard mouse wheels emit vertical-only scroll deltas, which a horizontal
    /// `ScrollView` ignores. While the cursor is over the strip we transpose
    /// vertical-axis scroll fields onto the horizontal axis so the underlying
    /// NSScrollView receives a real horizontal delta. Trackpad events (precise
    /// deltas, with native horizontal component) are passed through untouched
    /// so vertical scrolling elsewhere in the popover is unaffected.
    private func installScrollWheelMonitorIfNeeded() {
        guard scrollWheelMonitor == nil else { return }
        scrollWheelMonitor = NSEvent.addLocalMonitorForEvents(matching: .scrollWheel) { event in
            guard AgentTabStripScrollState.shared.isStripHovered,
                  !event.hasPreciseScrollingDeltas,
                  abs(event.scrollingDeltaX) < 0.001,
                  abs(event.scrollingDeltaY) > 0,
                  let cg = event.cgEvent?.copy() else {
                return event
            }
            let lineDeltaY = cg.getIntegerValueField(.scrollWheelEventDeltaAxis1)
            let pointDeltaY = cg.getDoubleValueField(.scrollWheelEventPointDeltaAxis1)
            let fixedDeltaY = cg.getDoubleValueField(.scrollWheelEventFixedPtDeltaAxis1)
            cg.setIntegerValueField(.scrollWheelEventDeltaAxis1, value: 0)
            cg.setDoubleValueField(.scrollWheelEventPointDeltaAxis1, value: 0)
            cg.setDoubleValueField(.scrollWheelEventFixedPtDeltaAxis1, value: 0)
            cg.setIntegerValueField(.scrollWheelEventDeltaAxis2, value: lineDeltaY)
            cg.setDoubleValueField(.scrollWheelEventPointDeltaAxis2, value: pointDeltaY)
            cg.setDoubleValueField(.scrollWheelEventFixedPtDeltaAxis2, value: fixedDeltaY)
            return NSEvent(cgEvent: cg) ?? event
        }
    }

    private func removeScrollWheelMonitorIfNeeded() {
        if let monitor = scrollWheelMonitor {
            NSEvent.removeMonitor(monitor)
            scrollWheelMonitor = nil
        }
    }
}

private struct ChipFramesKey: PreferenceKey {
    static let defaultValue: [ProviderFilter: CGRect] = [:]
    static func reduce(value: inout [ProviderFilter: CGRect], nextValue: () -> [ProviderFilter: CGRect]) {
        value.merge(nextValue()) { $1 }
    }
}

private struct AgentTab: View {
    static let height: CGFloat = 49

    let filter: ProviderFilter
    let cost: Double
    /// False while this period is still being read: the amount keeps its place,
    /// so the tools do not move.
    let isCostKnown: Bool
    var isEstimated = false
    let isActive: Bool
    let quota: QuotaSummary?
    let onTap: () -> Void

    @State private var isHovered = false
    @State private var hoverPopoverShown = false
    @State private var hoverEnterTask: DispatchWorkItem?
    @State private var hoverExitTask: DispatchWorkItem?
    @State private var clickDismissed = false

    private var worst: QuotaSummary.Window? {
        guard let quota, quota.showsWindows else { return nil }
        return quota.worstWindow
    }

    private var mark: String? {
        guard let quota else { return nil }
        if case .terminalFailure = quota.connection { return "arrow.triangle.2.circlepath" }
        return quota.isTight ? "exclamationmark.triangle.fill" : nil
    }

    var body: some View {
        Button {
            hoverPopoverShown = false
            hoverEnterTask?.cancel()
            clickDismissed = true
            onTap()
        } label: {
            VStack(spacing: 0) {
                HStack(spacing: 5) {
                    if filter != .all { ToolLogo(filter: filter) }
                    Text(filter.displayLabel)
                        .font(.system(size: 12, weight: isActive ? .semibold : .regular))
                    if let mark {
                        Image(systemName: mark)
                            .font(.system(size: 9.5))
                            .foregroundStyle(PopoverColor.warn)
                    }
                }
                .foregroundStyle(isActive ? PopoverColor.ink : PopoverColor.sub)
                .frame(height: 17)
                Text((isEstimated ? "~" : "") + cost.asShortCurrency())
                    .font(.system(size: 13, weight: .medium))
                    .monospacedDigit()
                    .foregroundStyle(PopoverColor.ink)
                    .opacity(isCostKnown ? 1 : 0)
                    .accessibilityHidden(!isCostKnown)
                    .frame(height: 18)
                Spacer(minLength: 0)
                if quota != nil {
                    FillBar(fraction: worst?.percent, height: 3)
                }
            }
            .fixedSize(horizontal: true, vertical: false)
            .padding(.horizontal, 8)
            .padding(.top, 5)
            .padding(.bottom, 4)
            .frame(minWidth: 56)
            .frame(height: Self.height)
            .background(
                RoundedRectangle(cornerRadius: 8)
                    .fill(isActive ? PopoverColor.lift : (isHovered ? PopoverColor.track : .clear))
            )
            .overlay(
                RoundedRectangle(cornerRadius: 8)
                    .strokeBorder(isActive ? PopoverColor.edge : .clear, lineWidth: 1)
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(isActive ? .isSelected : [])
        .accessibilityHint(worst.map { "\($0.periodName) \($0.percentLabel)" } ?? "")
        .onHover { hovering in
            isHovered = hovering
            hoverEnterTask?.cancel()
            hoverExitTask?.cancel()
            if !hovering {
                clickDismissed = false
                let task = DispatchWorkItem { hoverPopoverShown = false }
                hoverExitTask = task
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.15, execute: task)
            } else if !clickDismissed, quota != nil {
                let task = DispatchWorkItem { hoverPopoverShown = true }
                hoverEnterTask = task
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.25, execute: task)
            }
        }
        .popover(isPresented: $hoverPopoverShown) {
            if let quota {
                QuotaDetailPopover(quota: quota)
            }
        }
    }
}

private struct QuotaDetailPopover: View {
    @Environment(AppStore.self) private var store
    let quota: QuotaSummary

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                Text(quota.providerFilter.displayLabel)
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(PopoverColor.ink)
                if let state = store.limitsNote(quota) {
                    Text(state)
                        .font(.system(size: 11))
                        .foregroundStyle(PopoverColor.sub)
                }
                Spacer(minLength: 8)
                if quota.showsWindows, let plan = quota.planLabel, !plan.isEmpty {
                    Text(plan)
                        .font(.system(size: 11))
                        .foregroundStyle(PopoverColor.sub)
                        .lineLimit(1)
                }
            }
            if quota.showsWindows {
                LimitWindowRows(quota: quota, showsProjection: false)
                ForEach(Array(quota.footerLines.enumerated()), id: \.offset) { _, line in
                    QuietNote(text: line)
                }
            } else {
                QuietNote(text: quota.missingReason)
            }
        }
        .padding(12)
        .frame(width: 270)
        .popoverGround()
    }
}

extension QuotaSummary {
    var allWindows: [Window] {
        guard let primary, !details.contains(primary) else { return details }
        return [primary] + details
    }

    /// Whether there is a reading to show, even an older one.
    var showsWindows: Bool {
        switch connection {
        case .disconnected, .terminalFailure: false
        case .connected, .loading, .stale, .transientFailure: !allWindows.isEmpty
        }
    }

    /// The window nearest its limit. One that was reset since it was read does
    /// not count.
    var worstWindow: Window? {
        allWindows.filter { !$0.hasReset() }.max { $0.percent < $1.percent }
    }

    var isTight: Bool {
        guard connection != .disconnected, let worstWindow else { return false }
        return FillLevel(fraction: worstWindow.percent) != .calm
    }

    /// Said where the windows would be.
    @MainActor var missingReason: String {
        switch connection {
        case .terminalFailure(let reason):
            let reconnect = ProviderReconnectPresentation(provider: providerFilter)
            // What these say in more than one sentence ends with what to do.
            if let reason, [.kimiCode, .gemini, .copilot].contains(providerFilter), reason.contains(". ") { return reason }
            return "\(reason ?? reconnect.defaultReason) \(reconnect.instruction)"
        case .disconnected:
            switch providerFilter {
            case .codex: return L("Sign in with `codex` (ChatGPT mode) to track quota.")
            case .claude: return L("Sign in to Claude Code to track quota.")
            default: return L("Sign in to track quota.")
            }
        case .loading: return L("Loading…")
        case .transientFailure: return L("Couldn't load plan data")
        case .connected, .stale: return L("No limits reported.")
        }
    }
}

extension ProviderFilter {
    @MainActor var color: Color {
        switch self {
        case .all: return Theme.brandAccent
        case .claude: return Theme.categoricalClaude
        case .cline: return Color(red: 0x23/255.0, green: 0x8A/255.0, blue: 0x7E/255.0)
        case .codewhale: return Color(red: 0x38/255.0, green: 0xBD/255.0, blue: 0xF8/255.0)
        case .codex: return Theme.categoricalCodex
        case .copilot: return Color(red: 0x6D/255.0, green: 0x8F/255.0, blue: 0xA6/255.0)
        case .devin: return Color(red: 0x25/255.0, green: 0xA0/255.0, blue: 0x8D/255.0)
        case .droid: return Color(red: 0x7C/255.0, green: 0x3A/255.0, blue: 0xED/255.0)
        case .gemini: return Color(red: 0x44/255.0, green: 0x85/255.0, blue: 0xF4/255.0)
        case .ibmBob: return Color(red: 0x0F/255.0, green: 0x62/255.0, blue: 0xFE/255.0)
        case .kiloCode: return Color(red: 0x00/255.0, green: 0x96/255.0, blue: 0x88/255.0)
        case .kiro: return Color(red: 0x4A/255.0, green: 0x9E/255.0, blue: 0xC4/255.0)
        case .kimi: return Color(red: 0xA4/255.0, green: 0xC6/255.0, blue: 0x39/255.0)
        case .kimiCode: return Color(red: 0xA3/255.0, green: 0xE6/255.0, blue: 0x35/255.0)
        case .lingtaiTui: return Color(red: 0x22/255.0, green: 0xA7/255.0, blue: 0xA0/255.0)
        case .openclaw: return Color(red: 0xDA/255.0, green: 0x70/255.0, blue: 0x56/255.0)
        case .openclaude: return Color(red: 0xC2/255.0, green: 0x41/255.0, blue: 0x6B/255.0)
        case .opencode: return Color(red: 0x5B/255.0, green: 0x83/255.0, blue: 0x5B/255.0)
        case .pi: return Color(red: 0xB2/255.0, green: 0x6B/255.0, blue: 0x3D/255.0)
        case .qwen: return Color(red: 0x61/255.0, green: 0x5E/255.0, blue: 0xEB/255.0)
        case .qwenpaw: return Color(red: 0x7C/255.0, green: 0x6E/255.0, blue: 0xF6/255.0)
        case .omp: return Color(red: 0x8B/255.0, green: 0x5C/255.0, blue: 0xB0/255.0)
        case .crush: return Color(red: 0xE0/255.0, green: 0x6C/255.0, blue: 0x9F/255.0)
        case .antigravity: return Color(red: 0xFF/255.0, green: 0x7A/255.0, blue: 0x45/255.0)
        case .goose: return Color(red: 0xB7/255.0, green: 0x8D/255.0, blue: 0x52/255.0)
        case .grok: return Color(red: 0x8E/255.0, green: 0x8E/255.0, blue: 0x93/255.0)
        case .hermes: return Color(red: 0xC7/255.0, green: 0x52/255.0, blue: 0x3E/255.0)
        case .zcode: return Color(red: 0x52/255.0, green: 0x6E/255.0, blue: 0xD6/255.0)
        }
    }
}
