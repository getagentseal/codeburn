import AppKit
import SwiftUI

extension PopoverSection {
    @MainActor func hasContent(_ payload: MenubarPayload) -> Bool {
        let current = payload.current
        return switch self {
        case .limits: true
        case .trend, .forecast, .calendar: payload.history.daily.contains { $0.calls > 0 || $0.cost > 0 }
        case .activity: !current.topActivities.isEmpty
        case .models: !current.topModels.isEmpty || !current.unpricedModels.isEmpty
        case .savings: SavingsSection.hasContent(payload)
        case .pulls: !(current.pullRequests?.rows ?? []).isEmpty
        case .stats: current.calls > 0 || !payload.history.daily.isEmpty
        case .pulse: current.calls > 0
        case .tooling: !current.tools.isEmpty || !current.skills.isEmpty || !current.subagents.isEmpty || !current.mcpServers.isEmpty
        }
    }
}

/// The icons that each open a section. They are dragged into place where they
/// are; hiding and keeping open are in the menu under a right click.
struct SectionIcons: View {
    static let width: CGFloat = 344

    let open: [PopoverSection]
    let choose: (PopoverSection) -> Void
    let showsNumbers: Bool
    /// Set while an icon is held, so that Esc puts it back instead of closing the window.
    @Binding var isDragging: Bool
    let arrange: () -> Void

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @GestureState private var held: Held?
    @State private var isCancelled = false

    private struct Held: Equatable {
        let section: PopoverSection
        let translation: CGSize
    }

    private static let space = "sectionIcons"

    var body: some View {
        let layout = PopoverLayoutStore.shared.layout
        let grid = PopoverIconGrid(count: layout.shown.count, width: Self.width)
        let held = isDragging ? held : nil
        let drop = held.flatMap { place(of: $0, in: layout.shown, grid: grid) }
        let order = drop.map { drop in
            var order = layout.shown.filter { $0 != drop.section }
            order.insert(drop.section, at: drop.slot)
            return order
        } ?? layout.shown

        ZStack(alignment: .topLeading) {
            ForEach(layout.shown) { section in
                let isHeld = section == drop?.section
                let slot = order.firstIndex(of: section) ?? 0
                icon(section, number: layout.shown.firstIndex(of: section) ?? 0, layout: layout, isHeld: isHeld)
                    .frame(width: grid.cellWidth, height: PopoverIconGrid.cellHeight)
                    .position(isHeld ? drop?.center ?? .zero : grid.center(of: slot))
                    .animation(isHeld || reduceMotion ? nil : .easeOut(duration: 0.16), value: slot)
                    .zIndex(isHeld ? 1 : 0)
                    .highPriorityGesture(drag(section, grid: grid))
            }
        }
        .frame(width: Self.width, height: grid.height)
        .coordinateSpace(name: Self.space)
        .padding(.horizontal, 8)
        .padding(.top, 6)
        .padding(.bottom, 8)
        .onChange(of: isDragging) { _, isDragging in
            if !isDragging, self.held != nil { isCancelled = true }
        }
        // A drag the system takes back never ends, it only lets go.
        .onChange(of: self.held == nil) { _, isFree in
            guard isFree else { return }
            isDragging = false
            isCancelled = false
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel(L("Sections"))
    }

    private func drag(_ section: PopoverSection, grid: PopoverIconGrid) -> some Gesture {
        DragGesture(minimumDistance: 4, coordinateSpace: .named(Self.space))
            .updating($held) { value, held, _ in held = Held(section: section, translation: value.translation) }
            .onChanged { _ in
                if !isCancelled { isDragging = true }
            }
            .onEnded { value in
                guard isDragging else { return }
                let shown = PopoverLayoutStore.shared.layout.shown
                if let drop = place(of: Held(section: section, translation: value.translation), in: shown, grid: grid) {
                    PopoverLayoutStore.shared.layout.place(section, in: .shown, at: drop.slot)
                }
                isDragging = false
            }
    }

    private func place(of held: Held, in shown: [PopoverSection], grid: PopoverIconGrid) -> (section: PopoverSection, center: CGPoint, slot: Int)? {
        guard let from = shown.firstIndex(of: held.section) else { return nil }
        let start = grid.center(of: from)
        let center = CGPoint(
            x: min(max(start.x + held.translation.width, grid.cellWidth / 2), grid.width - grid.cellWidth / 2),
            y: min(max(start.y + held.translation.height, PopoverIconGrid.cellHeight / 2), grid.height - PopoverIconGrid.cellHeight / 2)
        )
        return (held.section, center, grid.slot(at: center))
    }

    private func icon(_ section: PopoverSection, number: Int, layout: PopoverLayout, isHeld: Bool) -> some View {
        let isOpen = open.contains(section)
        let isPinned = layout.pinned.contains(section)
        return Button { choose(section) } label: {
            VStack(spacing: 2) {
                PopoverIconView(icon: section.icon, size: 18)
                    .foregroundStyle(isOpen ? Theme.brandAccent : PopoverColor.sub)
                Text(section.iconLabel)
                    .font(.system(size: 11, weight: isOpen ? .medium : .regular))
                    .foregroundStyle(isOpen ? PopoverColor.ink : PopoverColor.sub)
                    .lineLimit(1)
                    .minimumScaleFactor(0.8)
            }
        }
        .buttonStyle(IconCellStyle(isOn: isOpen, isHeld: isHeld))
        .overlay(alignment: .topTrailing) {
            if isPinned {
                Image(systemName: "pin.fill")
                    .font(.system(size: 7))
                    .foregroundStyle(PopoverColor.sub)
                    .padding(5)
                    .accessibilityHidden(true)
            } else if layout.unseen.contains(section) {
                Circle()
                    .fill(Theme.brandAccent)
                    .frame(width: 6, height: 6)
                    .padding(5)
                    .accessibilityHidden(true)
            }
        }
        .overlay(alignment: .topLeading) {
            if showsNumbers, number < 10 {
                Text(verbatim: "\((number + 1) % 10)")
                    .font(.system(size: 10, weight: .semibold))
                    .foregroundStyle(PopoverColor.ink)
                    .frame(width: 15, height: 15)
                    .background(RoundedRectangle(cornerRadius: 4).fill(PopoverColor.rest))
                    .padding(3)
                    .accessibilityHidden(true)
            }
        }
        .help(section.displayLabel)
        .accessibilityLabel(section.displayLabel)
        .accessibilityValue(isPinned ? L("%@ stays open", section.displayLabel) : "")
        .accessibilityAddTraits(isOpen ? .isSelected : [])
        .contextMenu {
            Button(isPinned ? L("Stop keeping it open") : L("Keep open")) {
                PopoverLayoutStore.shared.layout.togglePin(section)
            }
            Button(L("Hide %@", section.displayLabel)) {
                PopoverLayoutStore.shared.layout.hide(section)
            }
            Divider()
            Button(L("Arrange sections"), action: arrange)
        }
    }
}

private struct IconCellStyle: ButtonStyle {
    let isOn: Bool
    let isHeld: Bool

    func makeBody(configuration: Configuration) -> some View {
        configuration.label.modifier(IconCellBody(isPressed: configuration.isPressed, isOn: isOn, isHeld: isHeld))
    }
}

private struct IconCellBody: ViewModifier {
    let isPressed: Bool
    let isOn: Bool
    let isHeld: Bool
    @State private var isHovered = false

    func body(content: Content) -> some View {
        content
            .padding(.horizontal, 2)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(
                RoundedRectangle(cornerRadius: 7)
                    .fill(isOn || isHovered || isPressed ? PopoverColor.track : .clear)
                    .padding(.horizontal, 1)
            )
            .background {
                if isHeld {
                    RoundedRectangle(cornerRadius: 7)
                        .fill(PopoverColor.tile)
                        .shadow(color: .black.opacity(0.22), radius: 8, y: 4)
                        .overlay(RoundedRectangle(cornerRadius: 7).strokeBorder(Theme.brandAccent, lineWidth: 1))
                }
            }
            .contentShape(Rectangle())
            .onHover { isHovered = $0 }
    }
}

/// Sees the key presses of the window it is in before its buttons do. Returning
/// true swallows a key press.
struct KeyWatch: NSViewRepresentable {
    let onEvent: (NSEvent) -> Bool

    func makeNSView(context: Context) -> Watcher { Watcher() }

    func updateNSView(_ view: Watcher, context: Context) { view.onEvent = onEvent }

    final class Watcher: NSView {
        var onEvent: (NSEvent) -> Bool = { _ in false }
        private var monitor: Any?

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            if let monitor { NSEvent.removeMonitor(monitor) }
            monitor = nil
            guard window != nil else { return }
            monitor = NSEvent.addLocalMonitorForEvents(matching: [.keyDown, .flagsChanged]) { [weak self] event in
                guard let self, let window = self.window, event.window === window else { return event }
                return self.onEvent(event) && event.type == .keyDown ? nil : event
            }
        }
    }
}
