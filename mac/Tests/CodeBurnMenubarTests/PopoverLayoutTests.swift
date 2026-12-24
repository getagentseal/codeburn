import CoreGraphics
import Foundation
import Testing
@testable import CodeBurnMenubar

@Suite("Popover layout")
struct PopoverLayoutTests {
    private func saved(
        _ shown: [PopoverSection], hidden: [PopoverSection] = [], pinned: [PopoverSection] = [], unseen: [PopoverSection] = []
    ) -> PopoverLayout {
        PopoverLayout(
            savedShown: shown.map(\.rawValue), savedHidden: hidden.map(\.rawValue),
            savedPinned: pinned.map(\.rawValue), savedUnseen: unseen.map(\.rawValue)
        )
    }

    @Test("a first launch shows every section and opens Trend")
    func original() {
        #expect(PopoverLayout.original.shown == PopoverSection.allCases)
        #expect(PopoverLayout.original.hidden.isEmpty)
        #expect(PopoverLayout.original.pinned == [.trend])
        #expect(PopoverLayout.original.unseen.isEmpty)
    }

    @Test("a section the save does not know goes behind its neighbor and counts as unseen")
    func newSection() {
        let old = PopoverSection.allCases.filter { $0 != .models }
        var layout = saved(old.reversed(), pinned: [.trend])
        #expect(layout.shown.count == PopoverSection.allCases.count)
        let activity = layout.shown.firstIndex(of: .activity)
        #expect(layout.shown.firstIndex(of: .models) == activity.map { $0 + 1 })
        #expect(layout.unseen == [.models])
        layout.togglePin(.models)
        #expect(layout.unseen.isEmpty)
    }

    @Test("a save with unknown and repeated names still shows every section once")
    func damagedSave() {
        let layout = PopoverLayout(
            savedShown: ["trend", "trend", "receipts", "models"], savedHidden: ["models", "pulse"],
            savedPinned: ["receipts", "pulse", "models", "models"], savedUnseen: ["nonsense"]
        )
        #expect(Set(layout.shown + layout.hidden) == Set(PopoverSection.allCases))
        #expect(layout.shown.count + layout.hidden.count == PopoverSection.allCases.count)
        #expect(layout.hidden == [.pulse])
        #expect(layout.pinned == [.models])
    }

    @Test("a hidden section is never open by itself")
    func hidingUnpins() {
        var layout = PopoverLayout.original
        layout.togglePin(.models)
        layout.hide(.trend)
        #expect(layout.pinned == [.models])
        #expect(layout.hidden == [.trend])
        layout.togglePin(.trend)
        #expect(layout.pinned == [.models])
        #expect(layout.open(with: .trend) == [.models])
        #expect(saved([.models], hidden: [.trend], pinned: [.trend]).pinned.isEmpty)
    }

    @Test("pinned sections are open in the order of the icons, whichever was pinned first")
    func pins() {
        var layout = PopoverLayout.original
        layout.togglePin(.pulse)
        layout.togglePin(.limits)
        #expect(layout.open(with: nil) == [.limits, .trend, .pulse])
        layout.move(.pulse, toLine: 1)
        #expect(layout.open(with: nil) == [.pulse, .limits, .trend])
        layout.togglePin(.limits)
        #expect(layout.open(with: nil) == [.pulse, .trend])
    }

    @Test("an icon opens its section above the pinned ones, which stay open")
    func clicks() {
        var layout = PopoverLayout.original
        #expect(layout.visited(after: .models, from: nil) == .models)
        #expect(layout.open(with: .models) == [.models, .trend])
        #expect(layout.visited(after: .stats, from: .models) == .stats)
        #expect(layout.visited(after: .models, from: .models) == nil)
        #expect(layout.visited(after: .trend, from: .models) == .models)
        #expect(layout.visited(after: .trend, from: nil) == nil)
        layout.togglePin(.models)
        #expect(layout.open(with: .models) == [.trend, .models])
    }

    @Test("a line goes to the place it is dropped at, in either group")
    func moveLines() {
        var layout = PopoverLayout.original
        layout.move(.tooling, toLine: 1)
        #expect(layout.shown.first == .tooling)
        layout.move(.tooling, toLine: 0)
        #expect(layout.shown.first == .tooling)
        layout.move(.tooling, toLine: layout.shown.count)
        #expect(layout.shown.last == .tooling)

        // One further down is past the Hidden heading, one up is back again.
        layout.move(.tooling, toLine: layout.shown.count + 1)
        #expect(layout.hidden == [.tooling])
        #expect(layout.shown.count == PopoverSection.allCases.count - 1)
        layout.move(.stats, toLine: 99)
        #expect(layout.hidden == [.tooling, .stats])
        let line = layout.lines.firstIndex(of: .section(.tooling))
        layout.move(.tooling, toLine: (line ?? 0) - 1)
        #expect(layout.hidden == [.stats])
        #expect(layout.shown.last == .tooling)
    }

    @Test("every line can be moved to every place without losing one")
    func moveEverywhere() {
        var start = PopoverLayout.original
        start.hide(.pulse)
        start.hide(.limits)
        for section in PopoverSection.allCases {
            for line in 1..<start.lines.count {
                var layout = start
                layout.move(section, toLine: line)
                #expect(layout.lines == start.lines(moving: section, to: line))
                #expect(Set(layout.shown + layout.hidden).count == PopoverSection.allCases.count)
            }
        }
    }

    @MainActor
    @Test("the arrangement survives a restart, also with nothing pinned")
    func persistence() {
        let (defaults, name) = TestDefaults.make("codeburn-popover-layout")
        defer { TestDefaults.forget(name) }

        let store = PopoverLayoutStore(defaults: defaults)
        #expect(store.layout == .original)
        store.layout.place(.models, in: .shown, at: 0)
        store.layout.hide(.pulse)
        store.layout.togglePin(.models)
        #expect(store.layout.pinned == [.models, .trend])
        #expect(PopoverLayoutStore(defaults: defaults).layout == store.layout)

        store.layout.togglePin(.models)
        store.layout.togglePin(.trend)
        #expect(PopoverLayoutStore(defaults: defaults).layout.pinned.isEmpty)
        #expect(PopoverLayoutStore(defaults: defaults).layout.unseen.isEmpty)
    }

    @MainActor
    @Test("a pin saved when there could be only one is kept", arguments: ["models", ""])
    func onePinSaved(name: String) {
        let pinned: Set<PopoverSection> = name.isEmpty ? [] : [.models]
        let (defaults, suite) = TestDefaults.make("codeburn-popover-one-pin-\(name)")
        defer { TestDefaults.forget(suite) }
        defaults.set(PopoverSection.allCases.map(\.rawValue), forKey: PopoverLayoutStore.shownKey)
        defaults.set(name, forKey: PopoverLayoutStore.pinnedKey)
        let store = PopoverLayoutStore(defaults: defaults)
        #expect(store.layout.pinned == pinned)
        store.layout.togglePin(.stats)
        #expect(PopoverLayoutStore(defaults: defaults).layout.pinned == pinned.union([.stats]))
    }

    @Test("icons sit in one row up to six and in two rows above that")
    func grid() {
        #expect(PopoverIconGrid(count: 3, width: 344).columns == 5)
        #expect(PopoverIconGrid(count: 6, width: 344).rows == 1)
        #expect(PopoverIconGrid(count: 7, width: 344).rows == 2)
        #expect(PopoverIconGrid(count: 11, width: 344).columns == 6)
        #expect(PopoverIconGrid(count: 0, width: 344).height == 0)
    }

    @Test("a dragged icon lands where it is let go, and past the end it is the last one")
    func slots() {
        let grid = PopoverIconGrid(count: 11, width: 344)
        for index in 0..<11 {
            #expect(grid.slot(at: grid.center(of: index)) == index)
        }
        #expect(grid.slot(at: CGPoint(x: 330, y: grid.center(of: 10).y)) == 10)
        #expect(grid.slot(at: CGPoint(x: -50, y: -50)) == 0)
    }
}
