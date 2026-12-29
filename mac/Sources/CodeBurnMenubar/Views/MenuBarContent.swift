import AppKit
import SwiftUI

/// Popover root.
struct MenuBarContent: View {
    @Environment(AppStore.self) private var store
    /// The section opened by its icon, beside the pinned ones.
    @State private var visited: PopoverSection?
    @State private var isArranging = false
    @State private var isDragging = false
    @State private var showsNumbers = false
    @State private var jump: Part?
    @State private var marked: Part?
    @State private var settled = Settled()
    @State private var heights: [Part: CGFloat] = [:]
    @AppStorage(RecapOffer.key) private var recapOffer = RecapOffer.new
    @AppStorage(News.closedKey) private var closedNews = ""
    @State private var heard = News.heard
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private enum Part: Hashable {
        case icons
        case section(PopoverSection)
        case unusedNote
        case loadFailure
        case reading

        var isSection: Bool { if case .section = self { true } else { false } }
    }

    /// What was shown when the figures were last complete.
    private struct Settled: Equatable {
        var open: [PopoverSection] = []
        var parts: [Part] = []
    }

    /// Several sections get more room, so that a pinned one is seen without
    /// scrolling, as far as every screen has it.
    private var maxHeight: CGFloat {
        guard isStacked else { return 660 }
        // A menu bar that hides itself is not left out of the visible frame.
        let screen = NSScreen.screens.map { min($0.visibleFrame.height, $0.frame.height - 36) }.min() ?? 0
        return max(660, min(900, screen - 24))
    }

    var body: some View {
        Group {
            if isArranging {
                ArrangeSections(isDragging: $isDragging, done: { isArranging = false })
            } else {
                CappedColumn(limit: maxHeight) {
                    Header(arrange: arrange)
                    Notices(open: open, choose: choose)
                    let told = heard.flatMap { $0.news.isIn(closedNews) ? nil : $0 }
                    if let told, told.picture == nil { NewsView(news: told.news, picture: nil) }
                    if showAgentTabs {
                        AgentTabStrip()
                    }
                    ScrollViewReader { proxy in
                        ScrollView(.vertical, showsIndicators: false) {
                            content
                        }
                        .onChange(of: jump) { _, part in
                            guard let part else { return }
                            withAnimation(reduceMotion ? nil : .easeOut(duration: 0.2)) { proxy.scrollTo(part) }
                            jump = nil
                        }
                    }
                    .layoutValue(key: CappedColumn.Scrolls.self, value: true)
                    VStack(spacing: 0) {
                        let recap = recapOffer == .done ? nil : store.recap
                        if let recap {
                            RecapStrip(year: recap.year)
                        } else if let told, told.picture != nil {
                            NewsView(news: told.news, picture: told.picture)
                        }
                        FooterBar()
                        if recap == nil, told?.picture == nil { StarBanner() }
                    }
                }
            }
        }
        .background(KeyWatch(onEvent: handle))
        .popoverGround()
        .task(id: marked) {
            guard marked != nil, (try? await Task.sleep(for: .milliseconds(400))) != nil else { return }
            withAnimation(.easeOut(duration: 0.4)) { marked = nil }
        }
        .onChange(of: PopoverLayoutStore.shared.layout) { _, layout in
            if let visited, layout.pinned.contains(visited) || !layout.shown.contains(visited) { self.visited = nil }
        }
        .task(id: isWaiting) { await recoverFromStuckLoading() }
        .task { heard = await News.latest() }
    }

    @ViewBuilder
    private var content: some View {
        let parts = parts, isStacked = isStacked
        VStack(spacing: 0) {
            HeroSection()
            PeriodSegmentedControl()
            if hasNoTool {
                EmptyState(
                    title: L("No tool found on this Mac yet"),
                    detail: L("CodeBurn reads what your AI tools save on this Mac. Use one of them once and it appears here."),
                    button: L("Look again"),
                    action: refreshNow
                )
            } else {
                PopoverRule()
                SectionIcons(open: open, choose: choose, showsNumbers: showsNumbers, isDragging: $isDragging, arrange: arrange)
                    .id(Part.icons)
                if PopoverLayoutStore.shared.layout.shown.isEmpty {
                    QuietNote(text: L("Every section is hidden."))
                        .padding(.horizontal, 16)
                        .padding(.vertical, 14)
                }
                ForEach(parts, id: \.self) { part in
                    VStack(spacing: 0) {
                        PopoverRule()
                        switch part {
                        case .icons: EmptyView()
                        case .section(let section):
                            VStack(alignment: .leading, spacing: 8) {
                                if isStacked {
                                    Text(section.displayLabel)
                                        .font(.system(size: 12, weight: .semibold))
                                        .foregroundStyle(PopoverColor.sub)
                                        .accessibilityAddTraits(.isHeader)
                                }
                                measured(part) { self.section(section) }
                            }
                            .padding(.horizontal, 16)
                            .padding(.top, 12)
                            .padding(.bottom, 14)
                        case .unusedNote:
                            measured(part) {
                                if store.hasCachedData { unusedNote } else { placeholder(for: part) }
                            }
                        case .loadFailure:
                            LoadFailure(error: store.lastError ?? "", periodLabel: store.selectionName) {
                                Task { await store.refresh(includeOptimize: false, force: true, showLoading: true) }
                            }
                            .padding(.horizontal, 16)
                        case .reading:
                            ReadingProgress(amount: store.reading.amount ?? ReadAmount(), hasToday: store.todayPayload != nil)
                        }
                    }
                    .background(marked == part ? PopoverColor.track : .clear)
                }
                .onChange(of: store.hasCachedData ? Settled(open: open, parts: parts) : nil, initial: true) { _, now in
                    if let now { settled = now }
                }
            }
        }
    }

    private var open: [PopoverSection] { PopoverLayoutStore.shared.layout.open(with: visited) }

    private var isStacked: Bool { parts.filter(\.isSection).count > 1 }

    /// What is below the icons. While a period loads, what was there before.
    private var parts: [Part] {
        let open = open
        var sections = open
        var showsNote = false
        if store.hasCachedData {
            showsNote = isUnused
            if isUnused { sections = open.filter { $0.hasContent(store.payload) } }
        } else if store.isReadingForFirstTime {
            return [.reading] + open.filter { $0 == .limits }.map(Part.section)
        } else if store.lastError == nil {
            showsNote = settled.parts.contains(.unusedNote)
            sections = open.filter { !settled.open.contains($0) || settled.parts.contains(.section($0)) }
        } else {
            return [.loadFailure] + open.filter { $0 == .limits }.map(Part.section)
        }
        return sections.map(Part.section) + (showsNote && open != [.limits] ? [.unusedNote] : [])
    }

    private func measured(_ part: Part, @ViewBuilder content: () -> some View) -> some View {
        content().background {
            GeometryReader { geo in
                Color.clear.onChange(of: geo.size.height, initial: true) { _, height in
                    if store.hasCachedData { heights[part] = height }
                }
            }
        }
    }

    /// As high as what was there before, so the window does not shrink and grow.
    private func placeholder(for part: Part) -> some View {
        let height = heights[part]
        return VStack(spacing: 14) {
            ForEach(0..<max(0, Int(((height ?? 190) + 2) / 32)), id: \.self) { _ in Placeholder(height: 18) }
        }
        .padding(.vertical, 6)
        .padding(.horizontal, part == .unusedNote ? 16 : 0)
        .frame(height: height, alignment: .top)
    }

    @ViewBuilder
    private func section(_ section: PopoverSection) -> some View {
        if section == .limits {
            LimitsSection()
        } else if !store.hasCachedData {
            placeholder(for: .section(section))
        } else if section.hasContent(store.payload) {
            switch section {
            case .limits: EmptyView()
            case .trend: TrendSection()
            case .forecast: ForecastSection()
            case .calendar: CalendarSection()
            case .activity: ActivitySection()
            case .models: ModelsSection()
            case .savings: SavingsSection()
            case .pulls: PullRequestsSection()
            case .stats: StatsSection()
            case .pulse: PulseSection()
            case .tooling: ToolingSection()
            }
        } else {
            QuietNote(text: section == .pulls && store.countsOneSource
                ? L("Pull requests are counted for all tools together.")
                : L("Nothing to show for %@", store.selectionName))
        }
    }

    /// A pinned section is open anyway, so its icon shows where it is.
    private func choose(_ section: PopoverSection) {
        let layout = PopoverLayoutStore.shared.layout
        visited = layout.visited(after: section, from: visited)
        if layout.pinned.contains(section) {
            // Without figures a note stands where the section would be.
            let part = parts.contains(.section(section)) ? .section(section) : parts.first { !$0.isSection }
            jump = part
            marked = part
        } else {
            jump = .icons
        }
        PopoverLayoutStore.shared.layout.markSeen(section)
    }

    private var unusedNote: some View {
        let isToday = !store.isDayMode && store.selectedPeriod == .today
        let title = if store.selectedProvider != .all {
            L("No %1$@ data for %2$@", store.selectedProvider.displayLabel, store.selectionName)
        } else if isToday {
            L("Nothing used yet today")
        } else {
            L("No data for %@", store.selectionName)
        }
        return EmptyState(
            title: title,
            detail: isToday ? L("Details appear with the first call.") : nil,
            button: isToday || store.isDayMode ? L("Show the last 7 days") : nil
        ) { store.switchTo(period: .sevenDays) }
    }

    // MARK: - What there is to show

    private var isUnused: Bool {
        let totals = HeroTotals(payload: store.payload, activeScope: store.activeScope)
        return totals.cost <= 0 && totals.calls == 0 && totals.sessions == 0 && totals.totalTokens == 0 && !isToolActive
    }

    /// Some tools report that they were used, but not how much.
    private var isToolActive: Bool {
        guard let current = store.selectedProvider == .all ? store.payload.current : store.periodAllPayload?.current else { return false }
        let activeKeys = ProviderVisibility.activeKeys(providerDetails: current.providerDetails, legacyProviders: current.providers)
        if store.selectedProvider == .all { return !activeKeys.isEmpty }
        return activeKeys.contains(store.selectedProvider.cliArg)
            || store.selectedProvider.providerKeys.contains(where: activeKeys.contains)
    }

    /// Show the tab row whenever the CLI detected at least one AI coding tool installed
    /// on this machine. Hidden only when nothing is detected, which means there's
    /// nothing to filter by anyway.
    private var showAgentTabs: Bool {
        // Sticky: once any cached payload has reported providers, keep the tab strip
        // visible. Without this, the strip disappears for one frame on a period
        // switch when the new key's payload is still empty.
        if store.hasAnyProvidersInCache || !store.aggregateQuotaStatus.warnings.isEmpty { return true }
        let payload = store.todayPayload ?? (store.hasCachedData ? store.payload : .empty)
        return !payload.current.providers.isEmpty
    }

    private var hasNoTool: Bool {
        !showAgentTabs && store.hasCachedData && store.lastError == nil && isUnused
            && store.payload.history.daily.isEmpty
            && LimitsSection.tools.allSatisfy { (store.settledQuotaSummary(for: $0)?.connection ?? .disconnected) == .disconnected }
    }

    private var isWaiting: Bool { !store.hasCachedData && store.lastError == nil }

    // MARK: - Arranging and keys

    private func arrange() {
        showsNumbers = false
        isArranging = true
    }

    /// Number keys open the icons in order, wherever the digits are on the
    /// keyboard: 1 to 9, then 0 for the tenth.
    private static let digitKeys: [UInt16] = [18, 19, 20, 21, 23, 22, 26, 28, 25, 29]
    private static let escapeKey: UInt16 = 53

    private func handle(_ event: NSEvent) -> Bool {
        let modifiers = event.modifierFlags.intersection([.command, .control, .option, .shift])
        guard event.type == .keyDown else {
            let shows = modifiers == .option && !isArranging
            if shows != showsNumbers { showsNumbers = shows }
            return false
        }
        if event.keyCode == Self.escapeKey {
            if isDragging { isDragging = false } else if isArranging { isArranging = false } else { return false }
            return true
        }
        guard !isArranging, modifiers.isEmpty || modifiers == .option,
              !(event.window?.firstResponder is NSText),
              let index = Self.digitKeys.firstIndex(of: event.keyCode) else { return false }
        let shown = PopoverLayoutStore.shared.layout.shown
        guard shown.indices.contains(index) else { return false }
        choose(shown[index])
        return true
    }

    /// The first fetch for a tool and period can hang on a slow command line
    /// tool. Try again a few times, then say so instead of loading forever.
    private func recoverFromStuckLoading() async {
        guard isWaiting else { return }
        var delay: Duration = .seconds(8)
        let maxDelay: Duration = .seconds(60)
        let maxAttempts = 6
        var attempt = 1
        while attempt <= maxAttempts {
            try? await Task.sleep(for: delay)
            guard !Task.isCancelled, !store.hasCachedData else { return }
            if store.reading.isAlive() { continue }
            await store.recoverFromStuckLoading()
            if attempt < maxAttempts { delay = min(delay * 2, maxDelay) }
            attempt += 1
        }
        guard !Task.isCancelled, !store.hasCachedData else { return }
        store.setRecoveryExhausted(for: store.selectionLabel)
    }

    private func refreshNow() { store.refreshFromPopover() }
}

private extension AppStore {
    func refreshFromPopover() {
        if let delegate = AppDelegate.current {
            delegate.refreshSubscriptionNow(keepingFigures: true)
        } else {
            Task { await refresh(includeOptimize: false, force: true, showLoading: true) }
        }
    }
}

/// Stacks its views at their own height. When they are higher than `limit`
/// together, the one marked `Scrolls` gets what the others leave.
struct CappedColumn: Layout {
    struct Scrolls: LayoutValueKey {
        static let defaultValue = false
    }

    let limit: CGFloat

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let width = proposal.width ?? subviews.map { $0.sizeThatFits(.unspecified).width }.max() ?? 0
        return CGSize(width: width, height: heights(width: width, subviews: subviews).reduce(0, +))
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var y = bounds.minY
        for (subview, height) in zip(subviews, heights(width: bounds.width, subviews: subviews)) {
            subview.place(at: CGPoint(x: bounds.minX, y: y), proposal: ProposedViewSize(width: bounds.width, height: height))
            y += height
        }
    }

    private func heights(width: CGFloat, subviews: Subviews) -> [CGFloat] {
        var heights = subviews.map { $0.sizeThatFits(ProposedViewSize(width: width, height: nil)).height.rounded(.up) }
        let excess = heights.reduce(0, +) - limit
        if excess > 0, let scrolling = subviews.firstIndex(where: { $0[Scrolls.self] }) {
            heights[scrolling] = max(0, heights[scrolling] - excess)
        }
        return heights
    }
}

private struct PopoverRule: View {
    var body: some View {
        Rectangle().fill(PopoverColor.rule).frame(height: 1)
    }
}

private struct EmptyState: View {
    let title: String
    let detail: String?
    let button: String?
    let action: () -> Void

    var body: some View {
        VStack(spacing: 6) {
            Text(title)
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(PopoverColor.ink)
            if let detail {
                Text(detail)
                    .font(.system(size: 13))
                    .foregroundStyle(PopoverColor.sub)
            }
            if let button {
                Button(button, action: action)
                    .buttonStyle(PopoverButtonStyle())
                    .padding(.top, 4)
            }
        }
        .multilineTextAlignment(.center)
        .fixedSize(horizontal: false, vertical: true)
        .frame(maxWidth: .infinity)
        .padding(.horizontal, 28)
        .padding(.vertical, 22)
    }
}

/// The first reading of a large history takes a while, so it says how far it is.
private struct ReadingProgress: View {
    let amount: ReadAmount
    let hasToday: Bool

    var body: some View {
        VStack(spacing: 8) {
            Text(hasToday ? L("Reading older days") : L("Reading your sessions"))
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(PopoverColor.ink)
            GeometryReader { geo in
                Capsule().fill(PopoverColor.track)
                    .overlay(alignment: .leading) {
                        Capsule().fill(Theme.brandAccent).frame(width: max(6, geo.size.width * amount.share))
                    }
            }
            .frame(height: 6)
            Text(L("%1$@ of %2$@", size(amount.done), size(amount.total)))
                .font(.system(size: 12))
                .monospacedDigit()
                .foregroundStyle(PopoverColor.ink)
            Text(hasToday ? L("Today works meanwhile.") : L("This happens only once. Next time CodeBurn opens in seconds."))
                .font(.system(size: 12))
                .foregroundStyle(PopoverColor.sub)
        }
        .multilineTextAlignment(.center)
        .fixedSize(horizontal: false, vertical: true)
        .frame(maxWidth: .infinity)
        .padding(.horizontal, 28)
        .padding(.vertical, 22)
        .accessibilityElement(children: .combine)
    }

    private func size(_ bytes: Int64) -> String {
        let gigabyte = 1_073_741_824.0, megabyte = 1_048_576.0
        return Double(amount.total) >= gigabyte
            ? String(format: "%.1f GB", Double(bytes) / gigabyte)
            : String(format: "%.0f MB", Double(bytes) / megabyte)
    }
}

/// Shown when a fetch failed and there is nothing older to show for this tool
/// and period.
private struct LoadFailure: View {
    let error: String
    let periodLabel: String
    let retry: () -> Void

    var body: some View {
        VStack(spacing: 6) {
            Text(L("Couldn't load %@", periodLabel))
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(PopoverColor.ink)
            Text(displayError)
                .font(.system(size: 12))
                .foregroundStyle(PopoverColor.sub)
                .lineLimit(4)
                .textSelection(.enabled)
            Button(L("Retry"), action: retry)
                .buttonStyle(PopoverButtonStyle())
                .padding(.top, 4)
        }
        .multilineTextAlignment(.center)
        .frame(maxWidth: .infinity)
        .padding(.vertical, 14)
    }

    private var displayError: String {
        let trimmed = error.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.count <= 240 { return trimmed }
        return String(trimmed.prefix(240)) + "…"
    }
}

// MARK: - Header

private struct Header: View {
    @Environment(UpdateChecker.self) private var updateChecker
    let arrange: () -> Void
    @State private var isChoosingColor = false

    var body: some View {
        HStack(spacing: 6) {
            if let flame = AboutFlameImage.load() {
                Image(nsImage: flame)
                    .resizable()
                    .interpolation(.high)
                    .scaledToFit()
                    .frame(width: 17, height: 17)
                    .accessibilityHidden(true)
            }
            Text(verbatim: "CodeBurn")
                .font(.system(size: 14, weight: .semibold))
                .foregroundStyle(PopoverColor.ink)
                .accessibilityAddTraits(.isHeader)
            if updateChecker.anyUpdateAvailable || updateChecker.updateError != nil {
                UpdateBadge()
                    .padding(.leading, 4)
            }
            Spacer(minLength: 0)
            Button(action: arrange) { PopoverIconView(icon: .arrange) }
                .help(L("Arrange sections"))
                .accessibilityLabel(L("Arrange sections"))
                .buttonStyle(SquareButtonStyle())
            Button { isChoosingColor.toggle() } label: { PopoverIconView(icon: .color) }
                .help(L("Appearance"))
                .accessibilityLabel(L("Appearance"))
                .buttonStyle(SquareButtonStyle(tint: Theme.brandAccent, isOn: isChoosingColor))
                .popover(isPresented: $isChoosingColor, arrowEdge: .bottom) { ColorPanel() }
            SettingsMenu(arrange: arrange)
        }
        .padding(.leading, 16)
        .padding(.trailing, 10)
        .frame(height: 44)
    }
}

private struct SettingsMenu: View {
    @Environment(AppStore.self) private var store
    let arrange: () -> Void

    var body: some View {
        Menu {
            Button(L("Arrange sections"), action: arrange)
            Menu(L("Currency")) {
                ForEach(SupportedCurrency.allCases) { currency in
                    CheckedItem(label: currency.pickerLabel, isOn: currency.rawValue == store.currency) {
                        store.applyCurrency(code: currency.rawValue)
                    }
                }
            }
            Divider()
            Button(L("Settings…")) { AppDelegate.current?.openSettings() }
            Button(L("Check for Updates")) { AppDelegate.current?.checkForUpdates() }
            Text(L("Version %@", AppVersion.displayBundleShortVersion))
            Divider()
            Button(L("Quit CodeBurn")) { AppDelegate.current?.quitApp() }
        } label: {
            PopoverIconView(icon: .settings)
        }
        .menuStyle(.button)
        .buttonStyle(SquareButtonStyle())
        .menuIndicator(.hidden)
        .fixedSize()
        .help(L("Settings"))
        .accessibilityLabel(L("Settings"))
    }
}

private struct UpdateBadge: View {
    @Environment(UpdateChecker.self) private var updateChecker

    var body: some View {
        Button {
            if updateChecker.updateFailureStage == .check {
                Task { await updateChecker.check() }
            } else if updateChecker.anyUpdateAvailable {
                updateChecker.performFullUpdate()
            } else {
                Task { await updateChecker.check() }
            }
        } label: {
            HStack(spacing: 5) {
                if updateChecker.isUpdating {
                    ProgressView()
                        .controlSize(.mini)
                } else if updateChecker.updateError != nil {
                    Image(systemName: "exclamationmark.triangle.fill")
                        .font(.system(size: 10))
                        .foregroundStyle(PopoverColor.warn)
                } else {
                    Image(systemName: "arrow.down")
                        .font(.system(size: 10, weight: .semibold))
                }
                Text(updateChecker.updateBadgeLabel)
                    .truncationMode(.tail)
            }
        }
        .buttonStyle(PopoverButtonStyle(isSmall: true))
        .disabled(updateChecker.isUpdating)
        .help(updateChecker.updateHelpText)
        .accessibilityLabel(updateChecker.updateBadgeLabel)
        .accessibilityHint(updateChecker.updateHelpText)
    }
}

// MARK: - Notices

private struct Notices: View {
    @Environment(AppStore.self) private var store
    @Environment(UpdateChecker.self) private var updateChecker
    let open: [PopoverSection]
    let choose: (PopoverSection) -> Void

    var body: some View {
        let tightLimits = store.tightLimits(besides: open)
        let sync = store.selectedProvider == .grok ? store.payload.cursorSync?.line() : nil
        let isOverBudget = !store.isDayMode && store.selectedPeriod == .today && store.shouldShowDailyBudgetWarning
        let lacksDevices = store.activeScope == .combined && store.payload.combined == nil && store.lastError != nil
        let updateError = updateChecker.updateFailureStage == .check ? nil : updateChecker.updateError
        let oldFigures = store.lastError == nil || !store.hasCachedData || lacksDevices ? nil : store.figuresReadAt

        if !tightLimits.isEmpty || isOverBudget || oldFigures != nil || store.selectedPayloadMayBeIncomplete || sync != nil || lacksDevices || updateError != nil {
            VStack(spacing: 5) {
                if !tightLimits.isEmpty { limitsLine(QuotaWarningPresentation.message(for: tightLimits)) }
                if isOverBudget {
                    NoticeLine(text: L("Daily budget of %@ exceeded", store.dailyBudgetLabel), isWarning: true)
                }
                if let oldFigures {
                    NoticeLine(text: L("Couldn't refresh. These figures are from %@.", readingTime(oldFigures)))
                }
                if store.selectedPayloadMayBeIncomplete {
                    NoticeLine(text: L("This total may be incomplete."))
                }
                if let sync {
                    NoticeLine(text: sync.text, isWarning: sync.warn)
                }
                if lacksDevices {
                    NoticeLine(text: L("Other devices can't be reached. Showing this Mac."))
                }
                if let updateError {
                    UpdateFailure(error: updateError)
                }
            }
            .padding(.horizontal, 12)
            .padding(.bottom, 8)
        }
    }

    /// Opens the limits, unless their icon is hidden.
    @ViewBuilder
    private func limitsLine(_ text: String) -> some View {
        if PopoverLayoutStore.shared.layout.shown.contains(.limits), !open.contains(.limits) {
            Button { choose(.limits) } label: {
                NoticeLine(text: text, isWarning: true) {
                    Image(systemName: "chevron.right").font(.system(size: 9, weight: .semibold))
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .help(L("Limits"))
        } else {
            NoticeLine(text: text, isWarning: true)
        }
    }
}

private struct UpdateFailure: View {
    @Environment(UpdateChecker.self) private var updateChecker
    let error: String

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(error)
                .font(.system(size: 12))
                .lineLimit(3)
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
            if let command = updateChecker.manualUpdateCommand {
                HStack(spacing: 6) {
                    Text(command)
                        .font(.system(size: 11, design: .monospaced))
                        .foregroundStyle(PopoverColor.sub)
                        .lineLimit(1)
                        .truncationMode(.middle)
                        .help(command)
                    Spacer(minLength: 0)
                    Button(L("Copy")) {
                        NSPasteboard.general.clearContents()
                        NSPasteboard.general.setString(command, forType: .string)
                    }
                    .buttonStyle(PopoverButtonStyle(isSmall: true))
                    .help(L("Copy update command to clipboard"))
                }
            }
        }
        .foregroundStyle(PopoverColor.ink)
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(RoundedRectangle(cornerRadius: 7).fill(PopoverColor.lift))
    }
}

private let starBannerGitHubURL = URL(string: "https://github.com/getagentseal/codeburn")!

enum StarNudge {
    static let opensKey = "codeburn.starNudgeOpens"
    static let doneKey = "codeburn.starNudgeDone"

    static func countOpen(in defaults: UserDefaults = .standard) {
        defaults.set(defaults.integer(forKey: opensKey) + 1, forKey: opensKey)
    }

    static func shows(opens: Int, done: Bool) -> Bool {
        !done && opens >= 3
    }
}

struct StarBanner: View {
    @AppStorage(StarNudge.opensKey) private var opens: Int = 0
    @AppStorage(StarNudge.doneKey) private var done: Bool = false
    @AppStorage("codeburn.starBannerDismissed") private var dismissed: Bool = false

    var body: some View {
        if StarNudge.shows(opens: opens, done: done || dismissed) {
            VStack(alignment: .leading, spacing: 4) {
                Text(L("Enjoying CodeBurn?"))
                    .font(.system(size: 12, weight: .semibold))
                Text(L("If it has been helping you, a star on GitHub would mean a lot. It keeps the project free and open."))
                    .font(.system(size: 11))
                    .foregroundStyle(.secondary)
                    .fixedSize(horizontal: false, vertical: true)
                HStack(spacing: 6) {
                    Spacer()
                    Button(L("Not now")) { done = true }
                        .buttonStyle(.bordered)
                    Button(L("Star on GitHub")) {
                        NSWorkspace.shared.open(starBannerGitHubURL)
                        done = true
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(Theme.brandAccentFill)
                    .keyboardShortcut(.defaultAction)
                }
                .controlSize(.small)
                .padding(.top, 2)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .background(PopoverColor.lift)
            .overlay(alignment: .top) {
                Rectangle()
                    .fill(Color.secondary.opacity(0.18))
                    .frame(height: 0.5)
            }
        }
    }
}

// MARK: - Footer

struct FooterBar: View {
    @Environment(AppStore.self) private var store

    var body: some View {
        HStack(spacing: 4) {
            Button { TerminalLauncher.open(subcommand: ["report"]) } label: {
                HStack(spacing: 6) {
                    PopoverIconView(icon: .command, size: 14)
                    Text(L("Full Report"))
                }
            }
            .buttonStyle(PopoverButtonStyle())
            Spacer()
            Button { store.refreshFromPopover() } label: { PopoverIconView(icon: .refresh) }
                .buttonStyle(SquareButtonStyle())
                .disabled(store.isLoading)
                .help(L("Refresh"))
                .accessibilityLabel(L("Refresh"))
            Menu {
                Button(L("Tables (CSV)")) { runExport(format: .csv) }
                Button(L("One file (JSON)")) { runExport(format: .json) }
            } label: {
                PopoverIconView(icon: .export)
            }
            .menuStyle(.button)
            .buttonStyle(SquareButtonStyle())
            .menuIndicator(.hidden)
            .fixedSize()
            .help(L("Export"))
            .accessibilityLabel(L("Export"))
        }
        .padding(.leading, 12)
        .padding(.trailing, 10)
        .frame(height: 45)
        .overlay(alignment: .top) { PopoverRule() }
    }

    private enum ExportFormat {
        case csv, json
        var cliName: String { self == .csv ? "csv" : "json" }
        var suffix: String { self == .csv ? "" : ".json" }
    }

    /// Runs `codeburn export` directly into ~/Downloads and reveals the result in Finder. CSV
    /// produces a folder of clean one-table-per-file CSVs; JSON produces a single structured
    /// file. The CLI is spawned with argv (no shell interpretation), so the output path cannot
    /// be abused to inject shell commands even if a pathological value slips through.
    private func runExport(format: ExportFormat) {
        Task {
            let downloads = (NSHomeDirectory() as NSString).appendingPathComponent("Downloads")
            let formatter = DateFormatter()
            formatter.dateFormat = "yyyy-MM-dd-HHmmss"
            let base = "codeburn-\(formatter.string(from: Date()))"
            let outputPath = (downloads as NSString).appendingPathComponent(base + format.suffix)

            let process = CodeburnCLI.makeProcess(subcommand: [
                "export", "-f", format.cliName, "-o", outputPath
            ])

            do {
                let fmt = format
                process.terminationHandler = { proc in
                    Task { @MainActor in
                        if proc.terminationStatus == 0 {
                            NSWorkspace.shared.activateFileViewerSelecting([URL(fileURLWithPath: outputPath)])
                        } else {
                            NSLog("CodeBurn: \(fmt.cliName.uppercased()) export exited with status \(proc.terminationStatus)")
                        }
                    }
                }
                try process.run()
            } catch {
                NSLog("CodeBurn: \(format.cliName.uppercased()) export failed: \(error)")
            }
        }
    }
}
