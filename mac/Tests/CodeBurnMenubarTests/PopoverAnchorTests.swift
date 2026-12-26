import AppKit
import Testing
@testable import CodeBurnMenubar

/// Every window here is fully transparent.
@Suite("Popover anchor", .serialized, .enabled(if: NSScreen.main != nil))
@MainActor
struct PopoverAnchorTests {
    @MainActor private final class Stage {
        let screen = NSScreen.main?.frame ?? .zero
        let flame: NSWindow
        let popover = NSPopover()
        var home: CGPoint { CGPoint(x: screen.midX + 200, y: screen.maxY - 24) }
        /// Where macOS keeps the flame while the menu bar is hidden.
        var hidden: CGPoint { CGPoint(x: screen.minX, y: screen.maxY + 36) }

        init() throws {
            flame = NSWindow(contentRect: CGRect(x: 0, y: 0, width: 76, height: 24), styleMask: .borderless, backing: .buffered, defer: false)
            flame.isReleasedWhenClosed = false
            flame.alphaValue = 0
            flame.ignoresMouseEvents = true
            flame.setFrameOrigin(home)
            flame.orderFrontRegardless()
            let content = NSViewController()
            content.view = NSView(frame: CGRect(x: 0, y: 0, width: 360, height: 500))
            popover.behavior = .applicationDefined
            popover.animates = false
            popover.contentViewController = content
            let view = try #require(flame.contentView)
            popover.show(relativeTo: view.bounds, of: view, preferredEdge: .minY)
            window?.alphaValue = 0
            window?.level = .statusBar
            window?.collectionBehavior.insert([.fullScreenAuxiliary, .canJoinAllSpaces])
        }

        var window: NSWindow? { popover.contentViewController?.view.window }
        var top: CGPoint? { window.map { CGPoint(x: $0.frame.midX, y: $0.frame.maxY) } }

        func resize(to height: CGFloat) {
            popover.contentSize = CGSize(width: 360, height: height)
            RunLoop.main.run(until: Date().addingTimeInterval(0.05))
        }

        func close() {
            popover.close()
            flame.close()
        }
    }

    @Test("stays in place while the menu bar is hidden, and after it is back")
    func hiddenMenuBar() throws {
        let stage = try Stage()
        defer { stage.close() }
        let view = try #require(stage.flame.contentView)
        let anchor = try #require(PopoverAnchor(popover: stage.popover, flame: view))
        defer { anchor.stop() }
        let top = try #require(stage.top)

        stage.flame.setFrameOrigin(stage.hidden)
        for height in [300.0, 520, 410] {
            stage.resize(to: height)
            #expect(stage.top == top)
            #expect(stage.window?.level == .statusBar)
            #expect(stage.window?.collectionBehavior.contains([.fullScreenAuxiliary, .canJoinAllSpaces]) == true)
        }
        stage.flame.setFrameOrigin(stage.home)
        stage.resize(to: 350)
        #expect(stage.top == top)
        #expect(stage.window?.isVisible == true)
        #expect(stage.window?.level == .statusBar)
    }

    @Test("follows a flame that moves along the menu bar")
    func movedFlame() throws {
        let stage = try Stage()
        defer { stage.close() }
        let view = try #require(stage.flame.contentView)
        let anchor = try #require(PopoverAnchor(popover: stage.popover, flame: view))
        defer { anchor.stop() }
        let top = try #require(stage.top)

        stage.flame.setFrameOrigin(CGPoint(x: stage.home.x - 60, y: stage.home.y))
        stage.resize(to: 300)
        #expect(stage.top == CGPoint(x: top.x - 60, y: top.y))
        stage.flame.setFrameOrigin(stage.hidden)
        stage.resize(to: 420)
        #expect(stage.top == CGPoint(x: top.x - 60, y: top.y))
    }

    @Test("without a flame on a screen the popover is left to AppKit")
    func noFlame() throws {
        let stage = try Stage()
        defer { stage.close() }
        let view = try #require(stage.flame.contentView)
        #expect(PopoverAnchor(popover: stage.popover, flame: view, screens: []) == nil)
    }
}
