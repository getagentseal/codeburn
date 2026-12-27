import AppKit

/// Keeps the open popover under the flame.
///
/// Over a full-screen app the menu bar hides itself, and macOS then keeps the
/// flame's window above the screen, at its left edge. A popover looks for the
/// view it hangs on again whenever its size changes, so opening a section sent
/// it to that corner. While the flame is away, the popover hangs on an
/// invisible window in the flame's place instead. Moving the popover's own
/// window back would not do: its arrow would still point to the corner.
@MainActor
final class PopoverAnchor {
    private let popover: NSPopover
    private let flame: NSView
    private let screen: CGRect
    /// Where the flame was last seen.
    private var place: CGRect
    private var stand: NSWindow?
    private var observers: [NSObjectProtocol] = []

    /// Nil when the flame cannot be found on a screen; the popover is then left to AppKit.
    init?(popover: NSPopover, flame: NSView, screens: [CGRect] = NSScreen.screens.map(\.frame)) {
        guard let flameWindow = flame.window,
              let popoverWindow = popover.contentViewController?.view.window,
              let screen = screens.first(where: { $0.contains(Self.frame(of: flame, in: flameWindow)) }) else { return nil }
        self.popover = popover
        self.flame = flame
        self.screen = screen
        place = Self.frame(of: flame, in: flameWindow)
        observers = [flameWindow, popoverWindow].map { window in
            NotificationCenter.default.addObserver(
                forName: NSWindow.didMoveNotification, object: window, queue: nil
            ) { [weak self] _ in
                MainActor.assumeIsolated { self?.follow() }
            }
        }
    }

    /// The left button is down on the flame's place while the popover hangs on the stand.
    /// Such a press can close the popover before the flame gets the click.
    var isPressed: Bool {
        stand != nil && NSEvent.pressedMouseButtons & 1 == 1 && place.contains(NSEvent.mouseLocation)
    }

    func stop() {
        observers.forEach(NotificationCenter.default.removeObserver)
        observers = []
        stand?.close()
        stand = nil
    }

    private func follow() {
        guard popover.isShown, let window = flame.window else { return }
        let now = Self.frame(of: flame, in: window)
        if screen.contains(now) {
            place = now
            guard let stand else { return }
            // Cleared first: showing the popover moves its window, which calls this again.
            self.stand = nil
            hang(on: flame)
            stand.close()
        } else if stand == nil {
            let stand = Self.makeStand(at: place)
            self.stand = stand
            guard let view = stand.contentView else { return }
            stand.orderFrontRegardless()
            hang(on: view)
        }
    }

    /// Showing it again takes the level of the window it hangs on.
    private func hang(on view: NSView) {
        let window = popover.contentViewController?.view.window
        let level = window?.level, behavior = window?.collectionBehavior
        popover.show(relativeTo: view.bounds, of: view, preferredEdge: .minY)
        if let window, let level, let behavior {
            window.level = level
            window.collectionBehavior = behavior
        }
    }

    private static func frame(of view: NSView, in window: NSWindow) -> CGRect {
        window.convertToScreen(view.convert(view.bounds, to: nil))
    }

    private static func makeStand(at place: CGRect) -> NSWindow {
        let window = NSWindow(contentRect: place, styleMask: .borderless, backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.alphaValue = 0
        window.ignoresMouseEvents = true
        window.level = .statusBar
        window.collectionBehavior = [.fullScreenAuxiliary, .canJoinAllSpaces]
        return window
    }
}
