import CoreGraphics
import Foundation
import Observation

/// One icon in the popover, and the section it opens. The case order is the
/// order a first launch shows.
enum PopoverSection: String, CaseIterable, Identifiable, Sendable {
    case limits, trend, forecast, calendar, activity, models, savings, pulls, stats, pulse, tooling

    var id: String { rawValue }

    @MainActor var displayLabel: String {
        switch self {
        case .limits: L("Limits")
        case .trend: L("Trend")
        case .forecast: L("Forecast")
        case .calendar: L("Calendar")
        case .activity: L("Activity")
        case .models: L("Models")
        case .savings: L("Savings")
        case .pulls: L("Pull requests")
        case .stats: L("Stats")
        case .pulse: L("Pulse")
        case .tooling: L("Tooling")
        }
    }

    /// The word under the icon, where "Pull requests" does not fit.
    @MainActor var iconLabel: String {
        self == .pulls ? L("Pulls") : displayLabel
    }
}

/// Which icons the popover shows, in which order, and which section is open
/// when the window opens.
struct PopoverLayout: Equatable, Sendable {
    enum Group: Sendable { case shown, hidden }

    private(set) var shown: [PopoverSection]
    private(set) var hidden: [PopoverSection]
    private(set) var pinned: PopoverSection?
    /// Came with an update and has not been opened yet.
    private(set) var unseen: Set<PopoverSection>

    static let original = PopoverLayout(shown: PopoverSection.allCases, hidden: [], pinned: .trend, unseen: [])

    private init(shown: [PopoverSection], hidden: [PopoverSection], pinned: PopoverSection?, unseen: Set<PopoverSection>) {
        self.shown = shown
        self.hidden = hidden
        self.pinned = pinned
        self.unseen = unseen
    }

    /// Rebuilds a saved arrangement. Names this version does not know are
    /// dropped; a section the save does not mention goes behind the neighbor it
    /// has in the original order and counts as unseen.
    init(savedShown: [String], savedHidden: [String], savedPinned: String?, savedUnseen: [String]) {
        var seen: Set<PopoverSection> = []
        func known(_ names: [String]) -> [PopoverSection] {
            names.compactMap(PopoverSection.init(rawValue:)).filter { seen.insert($0).inserted }
        }
        var shown = known(savedShown)
        let hidden = known(savedHidden)
        var unseen = Set(savedUnseen.compactMap(PopoverSection.init(rawValue:)))
        let order = PopoverSection.allCases
        for (place, section) in order.enumerated() where !seen.contains(section) {
            let neighbor = order[..<place].reversed().compactMap { shown.firstIndex(of: $0) }.first
            shown.insert(section, at: neighbor.map { $0 + 1 } ?? 0)
            unseen.insert(section)
        }
        let pinned = savedPinned.flatMap(PopoverSection.init(rawValue:))
        self.init(
            shown: shown,
            hidden: hidden,
            pinned: pinned.flatMap { shown.contains($0) ? $0 : nil },
            unseen: unseen.intersection(shown)
        )
    }

    func sections(in group: Group) -> [PopoverSection] {
        group == .shown ? shown : hidden
    }

    /// Puts a section at `index` of a group, counted without the section
    /// itself. Hiding the pinned section also unpins it: a section nobody can
    /// see must not open by itself.
    mutating func place(_ section: PopoverSection, in group: Group, at index: Int) {
        shown.removeAll { $0 == section }
        hidden.removeAll { $0 == section }
        switch group {
        case .shown:
            shown.insert(section, at: min(max(index, 0), shown.count))
        case .hidden:
            hidden.insert(section, at: min(max(index, 0), hidden.count))
            if pinned == section { pinned = nil }
            unseen.remove(section)
        }
    }

    /// The Arrange list: both groups under their headings in one list, so a line
    /// can go from one group to the other.
    enum Line: Hashable, Sendable {
        case heading(Group)
        case section(PopoverSection)
    }

    var lines: [Line] {
        [.heading(.shown)] + shown.map(Line.section) + [.heading(.hidden)] + hidden.map(Line.section)
    }

    /// The same list with one section moved to `index`; the first heading stays first.
    func lines(moving section: PopoverSection, to index: Int) -> [Line] {
        var lines = lines.filter { $0 != .section(section) }
        lines.insert(.section(section), at: min(max(index, 1), lines.count))
        return lines
    }

    mutating func move(_ section: PopoverSection, toLine index: Int) {
        let above = lines(moving: section, to: index).prefix { $0 != .section(section) }
        let start = above.lastIndex { $0 == .heading(.hidden) } ?? 0
        place(section, in: start == 0 ? .shown : .hidden, at: above.count - start - 1)
    }

    mutating func hide(_ section: PopoverSection) {
        place(section, in: .hidden, at: hidden.count)
    }

    mutating func show(_ section: PopoverSection) {
        place(section, in: .shown, at: shown.count)
    }

    mutating func togglePin(_ section: PopoverSection) {
        guard shown.contains(section) else { return }
        pinned = pinned == section ? nil : section
    }

    /// What is open after a click on an icon. Another icon takes over for this
    /// visit; a second click goes back to the pinned section, or closes it.
    func opened(after click: PopoverSection, from open: PopoverSection?) -> PopoverSection? {
        guard click == open else { return click }
        return click == pinned ? nil : pinned
    }

    mutating func markSeen(_ section: PopoverSection) {
        unseen.remove(section)
    }
}

@MainActor
@Observable
final class PopoverLayoutStore {
    static let shared = PopoverLayoutStore()

    static let shownKey = "codeburn.popover.sections"
    static let hiddenKey = "codeburn.popover.hiddenSections"
    static let pinnedKey = "codeburn.popover.pinnedSection"
    static let unseenKey = "codeburn.popover.unseenSections"

    @ObservationIgnored private let defaults: UserDefaults

    var layout: PopoverLayout {
        didSet {
            guard layout != oldValue else { return }
            defaults.set(layout.shown.map(\.rawValue), forKey: Self.shownKey)
            defaults.set(layout.hidden.map(\.rawValue), forKey: Self.hiddenKey)
            // An empty string is "nothing pinned"; a missing value is a first launch.
            defaults.set(layout.pinned?.rawValue ?? "", forKey: Self.pinnedKey)
            defaults.set(layout.unseen.map(\.rawValue).sorted(), forKey: Self.unseenKey)
        }
    }

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        guard let shown = defaults.stringArray(forKey: Self.shownKey) else {
            layout = .original
            return
        }
        layout = PopoverLayout(
            savedShown: shown,
            savedHidden: defaults.stringArray(forKey: Self.hiddenKey) ?? [],
            savedPinned: defaults.string(forKey: Self.pinnedKey),
            savedUnseen: defaults.stringArray(forKey: Self.unseenKey) ?? []
        )
    }
}

/// Where the icons sit: one row up to six, two rows above that.
struct PopoverIconGrid: Equatable, Sendable {
    static let cellHeight: CGFloat = 43
    static let rowGap: CGFloat = 2

    let count: Int
    let width: CGFloat

    var columns: Int { count > 6 ? (count + 1) / 2 : max(5, count) }
    var rows: Int { count == 0 ? 0 : (count + columns - 1) / columns }
    var cellWidth: CGFloat { width / CGFloat(columns) }
    var height: CGFloat { CGFloat(rows) * Self.cellHeight + CGFloat(max(0, rows - 1)) * Self.rowGap }

    func center(of index: Int) -> CGPoint {
        CGPoint(
            x: (CGFloat(index % columns) + 0.5) * cellWidth,
            y: CGFloat(index / columns) * (Self.cellHeight + Self.rowGap) + Self.cellHeight / 2
        )
    }

    /// The place nearest to a dragged icon. Height counts three times: past the
    /// end of the second row the last icon there is meant, not the one above.
    func slot(at point: CGPoint) -> Int {
        (0..<count).min { distance(from: point, to: $0) < distance(from: point, to: $1) } ?? 0
    }

    private func distance(from point: CGPoint, to index: Int) -> CGFloat {
        let center = center(of: index)
        let dx = center.x - point.x
        let dy = (center.y - point.y) * 3
        return dx * dx + dy * dy
    }
}
