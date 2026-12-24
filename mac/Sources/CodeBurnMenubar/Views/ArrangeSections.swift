import SwiftUI

/// Order, visibility and the sections that are always open.
struct ArrangeSections: View {
    @Environment(AppStore.self) private var store
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    /// Set while a line is held, so that Esc puts it back.
    @Binding var isDragging: Bool
    let done: () -> Void

    @GestureState private var held: Held?
    @State private var isCancelled = false
    @FocusState private var focused: PopoverSection?
    @State private var said = ""

    private struct Held: Equatable {
        let section: PopoverSection
        let distance: CGFloat
    }

    private static let step: CGFloat = 34
    private static let lineHeight: CGFloat = 32

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Text(L("Arrange sections"))
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(PopoverColor.ink)
                Spacer()
                Button(L("Done"), action: done)
                    .buttonStyle(PopoverButtonStyle(isMain: true))
            }
            .padding(.leading, 16)
            .padding(.trailing, 12)
            .frame(height: 44)

            VStack(alignment: .leading, spacing: 4) {
                QuietNote(text: L("Drag a line, or choose it and press the arrow keys. Sections with a pin are always open, in this order."))
                    .padding(.horizontal, 4)
                list
            }
            .padding(.horizontal, 12)
            .padding(.bottom, 10)

            HStack(spacing: 10) {
                Button {
                    PopoverLayoutStore.shared.layout = .original
                    say(L("Original order"))
                } label: {
                    HStack(spacing: 6) {
                        PopoverIconView(icon: .undo, size: 14)
                        Text(L("Original order"))
                    }
                }
                .buttonStyle(PopoverButtonStyle())
                .disabled(PopoverLayoutStore.shared.layout == .original)
                Spacer(minLength: 0)
                Text(said)
                    .font(.system(size: 11))
                    .foregroundStyle(PopoverColor.sub)
                    .lineLimit(1)
                    .truncationMode(.middle)
            }
            .padding(.horizontal, 12)
            .frame(height: 45)
            .overlay(alignment: .top) { Rectangle().fill(PopoverColor.rule).frame(height: 1) }
        }
        .onChange(of: isDragging) { _, isDragging in
            if !isDragging, held != nil { isCancelled = true }
        }
        .onChange(of: held == nil) { _, isFree in
            guard isFree else { return }
            isDragging = false
            isCancelled = false
        }
    }

    private var list: some View {
        let layout = PopoverLayoutStore.shared.layout
        let resting = layout.lines
        let held = isDragging ? held : nil
        let order = held.map { held in
            layout.lines(moving: held.section, to: target(held, in: resting))
        } ?? resting

        return ZStack(alignment: .top) {
            ForEach(resting, id: \.self) { line in
                let isHeld = held.map { line == .section($0.section) } ?? false
                let slot = order.firstIndex(of: line) ?? 0
                row(line, in: layout, isHeld: isHeld)
                    .offset(y: isHeld ? heldTop(held, in: resting) : CGFloat(slot) * Self.step)
                    .animation(isHeld || reduceMotion ? nil : .easeOut(duration: 0.16), value: slot)
                    .zIndex(isHeld ? 1 : 0)
            }
        }
        .frame(height: CGFloat(resting.count) * Self.step, alignment: .top)
    }

    @ViewBuilder
    private func row(_ line: PopoverLayout.Line, in layout: PopoverLayout, isHeld: Bool) -> some View {
        switch line {
        case .heading(let group):
            HStack {
                Text(name(of: group))
                    .font(.system(size: 12, weight: .semibold))
                    .accessibilityAddTraits(.isHeader)
                Spacer()
                Text(verbatim: "\(layout.sections(in: group).count)")
                    .font(.system(size: 11))
                    .monospacedDigit()
                    .accessibilityHidden(true)
            }
            .foregroundStyle(PopoverColor.sub)
            .padding(.leading, 4)
            .padding(.trailing, 9)
            .padding(.bottom, 5)
            .frame(height: Self.lineHeight, alignment: .bottom)
        case .section(let section):
            sectionRow(section, in: layout, isHeld: isHeld)
        }
    }

    private func sectionRow(_ section: PopoverSection, in layout: PopoverLayout, isHeld: Bool) -> some View {
        let isShown = layout.shown.contains(section)
        let isPinned = layout.pinned.contains(section)
        let siblings = layout.sections(in: isShown ? .shown : .hidden)
        let place = (siblings.firstIndex(of: section) ?? 0) + 1

        return HStack(spacing: 0) {
            HStack(spacing: 9) {
                Dots()
                PopoverIconView(icon: section.icon)
                    .foregroundStyle(PopoverColor.sub)
                Text(section.displayLabel)
                    .font(.system(size: 13, weight: .medium))
                    .foregroundStyle(isShown ? PopoverColor.ink : PopoverColor.sub)
                    .layoutPriority(1)
                if isShown, store.hasCachedData, !section.hasContent(store.payload) {
                    Text(L("nothing to show now"))
                        .font(.system(size: 11))
                        .foregroundStyle(PopoverColor.sub)
                        .truncationMode(.tail)
                }
                Spacer(minLength: 0)
            }
            .lineLimit(1)
            .padding(.leading, 9)
            .frame(maxHeight: .infinity)
            .contentShape(Rectangle())
            .onTapGesture { focused = section }
            .gesture(drag(section))
            .focusable()
            .focusEffectDisabled()
            .focused($focused, equals: section)
            .onKeyPress(phases: [.down, .repeat]) { press(key: $0.key, on: section) }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(L("%1$@, %2$@, place %3$lld of %4$lld", section.displayLabel, name(of: isShown ? .shown : .hidden), place, siblings.count))
            .accessibilityHint(L("Arrow keys move it, Delete hides it."))
            .accessibilityAdjustableAction { direction in
                move(section, by: direction == .increment ? -1 : 1)
            }

            if isShown {
                Button {
                    PopoverLayoutStore.shared.layout.togglePin(section)
                    say(isPinned ? L("%@ no longer stays open", section.displayLabel) : L("%@ stays open", section.displayLabel))
                } label: {
                    Image(systemName: isPinned ? "pin.fill" : "pin")
                        .font(.system(size: 12))
                }
                .buttonStyle(SquareButtonStyle(tint: isPinned ? Theme.brandAccent : nil, size: 26))
                .help(isPinned ? L("Stop keeping it open") : L("Keep open"))
                .accessibilityLabel(L("Keep %@ open", section.displayLabel))
                .accessibilityAddTraits(isPinned ? .isSelected : [])
            }
            Button { isShown ? hide(section) : show(section) } label: {
                Image(systemName: isShown ? "xmark" : "plus")
                    .font(.system(size: 10.5, weight: .semibold))
            }
            .buttonStyle(SquareButtonStyle(size: 26))
            .help(isShown ? L("Hide %@", section.displayLabel) : L("Show %@", section.displayLabel))
            .accessibilityLabel(isShown ? L("Hide %@", section.displayLabel) : L("Show %@", section.displayLabel))
            .padding(.trailing, 4)
        }
        .frame(height: Self.lineHeight)
        .background {
            if isHeld {
                RoundedRectangle(cornerRadius: 8)
                    .fill(PopoverColor.tile)
                    .shadow(color: .black.opacity(0.22), radius: 8, y: 4)
            } else if isShown {
                RoundedRectangle(cornerRadius: 8).fill(PopoverColor.lift)
            }
        }
        .overlay {
            RoundedRectangle(cornerRadius: 8)
                .strokeBorder(
                    isHeld ? Theme.brandAccent : focused == section ? Theme.brandAccent : isShown ? .clear : PopoverColor.rule,
                    lineWidth: focused == section && !isHeld ? 1.5 : 1
                )
        }
    }

    // MARK: - Moving

    private func drag(_ section: PopoverSection) -> some Gesture {
        DragGesture(minimumDistance: 3, coordinateSpace: .global)
            .updating($held) { value, held, _ in held = Held(section: section, distance: value.translation.height) }
            .onChanged { _ in
                if !isCancelled { isDragging = true }
            }
            .onEnded { value in
                guard isDragging else { return }
                let lines = PopoverLayoutStore.shared.layout.lines
                move(section, toLine: target(Held(section: section, distance: value.translation.height), in: lines))
                isDragging = false
            }
    }

    private func heldTop(_ held: Held?, in lines: [PopoverLayout.Line]) -> CGFloat {
        guard let held, let from = lines.firstIndex(of: .section(held.section)) else { return 0 }
        return min(max(CGFloat(from) * Self.step + held.distance, Self.step), CGFloat(lines.count - 1) * Self.step)
    }

    private func target(_ held: Held, in lines: [PopoverLayout.Line]) -> Int {
        Int((heldTop(held, in: lines) / Self.step).rounded())
    }

    private func press(key: KeyEquivalent, on section: PopoverSection) -> KeyPress.Result {
        let layout = PopoverLayoutStore.shared.layout
        let isShown = layout.shown.contains(section)
        switch key {
        case .upArrow: move(section, by: -1)
        case .downArrow: move(section, by: 1)
        case .home: move(section, toLine: isShown ? 1 : layout.shown.count + 2)
        case .end: move(section, toLine: isShown ? layout.shown.count : layout.lines.count - 1)
        // The Delete key arrives as U+007F, which SwiftUI has no name for.
        case .delete, .deleteForward, "\u{7F}":
            guard isShown else { return .ignored }
            hide(section)
        default: return .ignored
        }
        return .handled
    }

    private func move(_ section: PopoverSection, by step: Int) {
        guard let from = PopoverLayoutStore.shared.layout.lines.firstIndex(of: .section(section)) else { return }
        move(section, toLine: from + step)
    }

    private func move(_ section: PopoverSection, toLine line: Int) {
        PopoverLayoutStore.shared.layout.move(section, toLine: line)
        focused = section
        let layout = PopoverLayoutStore.shared.layout
        if let place = layout.shown.firstIndex(of: section) {
            say(L("%1$@, place %2$lld of %3$lld", section.displayLabel, place + 1, layout.shown.count))
        } else {
            say(L("%@ hidden", section.displayLabel))
        }
    }

    private func hide(_ section: PopoverSection) {
        let shown = PopoverLayoutStore.shared.layout.shown
        let next = shown.firstIndex(of: section).flatMap { place in
            shown.indices.contains(place + 1) ? shown[place + 1] : shown.dropLast().last
        }
        PopoverLayoutStore.shared.layout.hide(section)
        focused = next
        say(L("%@ hidden", section.displayLabel))
    }

    private func show(_ section: PopoverSection) {
        PopoverLayoutStore.shared.layout.show(section)
        focused = section
        say(L("%@ is back", section.displayLabel))
    }

    private func say(_ text: String) {
        said = text
        AccessibilityNotification.Announcement(text).post()
    }

    private func name(of group: PopoverLayout.Group) -> String {
        group == .shown ? L("Icons") : L("Hidden")
    }
}

/// The grip: this line can be dragged.
private struct Dots: View {
    var body: some View {
        Canvas { context, _ in
            for column in 0..<2 {
                for row in 0..<3 {
                    let dot = CGRect(x: CGFloat(column) * 4 + 1, y: CGFloat(row) * 4.6 + 1, width: 2.2, height: 2.2)
                    context.fill(Path(ellipseIn: dot), with: .color(PopoverColor.mute))
                }
            }
        }
        .frame(width: 8, height: 13)
        .accessibilityHidden(true)
    }
}
