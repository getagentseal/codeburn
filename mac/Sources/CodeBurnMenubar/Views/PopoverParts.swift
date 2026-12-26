import AppKit
import SwiftUI

/// The popover's greys and warning colors, light and dark.
@MainActor
enum PopoverColor {
    static let tile = dynamic(0xFFFFFF, 0x1B1C1F)
    static let lift = dynamic(0x000000, 0xFFFFFF, light: 0.055, dark: 0.075)
    static let knob = dynamic(0xFFFFFF, 0x53545C)
    static let ink = dynamic(0x1A1B1E, 0xECECEF)
    static let sub = dynamic(0x5E6068, 0xA6A8B0)
    static let mute = dynamic(0xA0A2AA, 0x6D6F78)
    static let rest = dynamic(0xDCDEE3, 0x45474E)
    static let rule = dynamic(0x000000, 0xFFFFFF, light: 0.09, dark: 0.10)
    static let edge = dynamic(0x000000, 0xFFFFFF, light: 0.13, dark: 0.14)
    static let track = dynamic(0x000000, 0xFFFFFF, light: 0.065, dark: 0.085)
    static let warn = dynamic(0x8A5200, 0xF0BD6A)
    static let warnBar = dynamic(0xCF8A1C, 0xE0A243)
    static let warnGround = dynamic(0xFDF3E0, 0x3A2F1D)
    static let bad = dynamic(0xB3242C, 0xF58A90)
    static let badBar = dynamic(0xCF3A42, 0xEE6B72)

    private static func dynamic(_ light: Int, _ dark: Int, light lightAlpha: Double = 1, dark darkAlpha: Double = 1) -> Color {
        Color(nsColor: NSColor(name: nil) { appearance in
            let isDark = appearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua
            let hex = isDark ? dark : light
            return NSColor(
                srgbRed: Double(hex >> 16 & 0xFF) / 255,
                green: Double(hex >> 8 & 0xFF) / 255,
                blue: Double(hex & 0xFF) / 255,
                alpha: isDark ? darkAlpha : lightAlpha
            )
        })
    }
}

extension View {
    /// Paints the popover this is the content of, as chosen under Appearance.
    @MainActor func popoverGround() -> some View {
        background(PopoverGround(isSolid: ThemeState.shared.look == .solid))
    }
}

/// A background of the content alone would leave the arrow and the edge
/// see-through, so this lies behind it, in the popover's own frame.
private struct PopoverGround: NSViewRepresentable {
    let isSolid: Bool

    func makeNSView(context: Context) -> Anchor { Anchor() }

    func updateNSView(_ view: Anchor, context: Context) {
        view.isSolid = isSolid
    }

    final class Anchor: NSView {
        private let ground = Ground()

        var isSolid = false {
            didSet { if isSolid != oldValue { place() } }
        }

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            place()
        }

        override func hitTest(_ point: NSPoint) -> NSView? { nil }

        private func place() {
            ground.removeFromSuperview()
            guard isSolid, let content = window?.contentView, let frame = content.superview else { return }
            ground.frame = frame.bounds
            ground.autoresizingMask = [.width, .height]
            frame.addSubview(ground, positioned: .below, relativeTo: content)
        }
    }

    final class Ground: NSView {
        override var wantsUpdateLayer: Bool { true }

        override init(frame: NSRect) {
            super.init(frame: frame)
            wantsLayer = true
        }

        required init?(coder: NSCoder) { nil }

        override func updateLayer() {
            layer?.backgroundColor = NSColor(PopoverColor.tile).cgColor
        }
    }
}

/// The popover's own line icons: 20 pt grid, 1.5 pt line, one solid part.
enum PopoverIcon: String, CaseIterable, Sendable {
    case limits, trend, forecast, calendar, activity, models, savings, pulls, stats, pulse, tooling
    case arrange, color, settings, command, refresh, export, device, account, undo, outside, lock

    @MainActor private static var images: [PopoverIcon: NSImage] = [:]

    @MainActor var image: NSImage? {
        if let cached = Self.images[self] { return cached }
        for subdirectory in ["Resources/PopoverIcons", "PopoverIcons", nil] {
            guard let url = Bundle.module.url(forResource: "popover-\(rawValue)", withExtension: "svg", subdirectory: subdirectory),
                  let image = NSImage(contentsOf: url) else { continue }
            image.isTemplate = true
            Self.images[self] = image
            return image
        }
        return nil
    }
}

extension PopoverSection {
    var icon: PopoverIcon {
        switch self {
        case .limits: .limits
        case .trend: .trend
        case .forecast: .forecast
        case .calendar: .calendar
        case .activity: .activity
        case .models: .models
        case .savings: .savings
        case .pulls: .pulls
        case .stats: .stats
        case .pulse: .pulse
        case .tooling: .tooling
        }
    }
}

struct PopoverIconView: View {
    let icon: PopoverIcon
    var size: CGFloat = 16

    var body: some View {
        Image(nsImage: icon.image ?? NSImage())
            .renderingMode(.template)
            .resizable()
            .interpolation(.high)
            .scaledToFit()
            .frame(width: size, height: size)
            .accessibilityHidden(true)
    }
}

struct ToolLogo: View {
    let filter: ProviderFilter
    var size: CGFloat = 13

    var body: some View {
        if let image = ProviderIconCache.image(named: filter.cliArg) {
            Image(nsImage: image)
                .renderingMode(.template)
                .resizable()
                .interpolation(.high)
                .scaledToFit()
                .frame(width: size, height: size)
                .accessibilityHidden(true)
        }
    }
}

/// A 28 pt icon button that shows its ground only under the pointer.
struct SquareButtonStyle: ButtonStyle {
    var tint: Color?
    var isOn = false
    var size: CGFloat = 28

    func makeBody(configuration: Configuration) -> some View {
        configuration.label.modifier(SquareButtonBody(isPressed: configuration.isPressed, tint: tint, isOn: isOn, size: size))
    }
}

private struct SquareButtonBody: ViewModifier {
    let isPressed: Bool
    let tint: Color?
    let isOn: Bool
    let size: CGFloat
    @Environment(\.isEnabled) private var isEnabled
    @State private var isHovered = false

    func body(content: Content) -> some View {
        content
            .foregroundStyle(tint ?? (isHovered || isOn ? PopoverColor.ink : PopoverColor.sub))
            .frame(width: size, height: size)
            .background(
                RoundedRectangle(cornerRadius: 7)
                    .fill(isEnabled && (isHovered || isOn || isPressed) ? PopoverColor.track : .clear)
            )
            .opacity(isEnabled ? 1 : 0.35)
            .contentShape(Rectangle())
            .onHover { isHovered = $0 }
    }
}

/// Text that shows it can be pressed only under the pointer.
struct TextButtonStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label.modifier(TextButtonBody(isPressed: configuration.isPressed))
    }
}

private struct TextButtonBody: ViewModifier {
    let isPressed: Bool
    @State private var isHovered = false

    func body(content: Content) -> some View {
        content
            .foregroundStyle(isHovered ? PopoverColor.ink : PopoverColor.sub)
            .padding(.horizontal, 6)
            .frame(minHeight: 22)
            .background(
                RoundedRectangle(cornerRadius: 6)
                    .fill(isHovered || isPressed ? PopoverColor.track : .clear)
            )
            .padding(.trailing, -6)
            .contentShape(Rectangle())
            .onHover { isHovered = $0 }
    }
}

/// A labelled button with a thin edge; `isMain` fills it with the accent.
struct PopoverButtonStyle: ButtonStyle {
    var isMain = false
    var isSmall = false

    func makeBody(configuration: Configuration) -> some View {
        configuration.label.modifier(PopoverButtonBody(isPressed: configuration.isPressed, isMain: isMain, isSmall: isSmall))
    }
}

private struct PopoverButtonBody: ViewModifier {
    let isPressed: Bool
    let isMain: Bool
    let isSmall: Bool
    @Environment(\.isEnabled) private var isEnabled
    @State private var isHovered = false

    func body(content: Content) -> some View {
        content
            .font(.system(size: isSmall ? 12 : 13, weight: isMain ? .semibold : .medium))
            .lineLimit(1)
            .foregroundStyle(isMain ? .white : PopoverColor.ink)
            .padding(.horizontal, isSmall ? 9 : 11)
            .frame(minHeight: isSmall ? 24 : 28)
            .background(
                RoundedRectangle(cornerRadius: 7)
                    .fill(isMain ? Theme.brandAccentFill : (isHovered || isPressed ? PopoverColor.lift : .clear))
            )
            .overlay(
                RoundedRectangle(cornerRadius: 7)
                    .strokeBorder(isMain ? .clear : PopoverColor.edge, lineWidth: 1)
            )
            .opacity(isEnabled ? (isPressed && isMain ? 0.85 : 1) : 0.45)
            .contentShape(Rectangle())
            .onHover { isHovered = $0 }
    }
}

/// Two or more choices in one track, the chosen one raised.
struct PopoverSegments<Value: Hashable>: View {
    let choices: [(value: Value, label: String)]
    /// Nil when none of them is the current choice.
    let selected: Value?
    var isSmall = false
    let choose: (Value) -> Void

    var body: some View {
        EqualShares {
            ForEach(choices, id: \.value) { choice in
                let isOn = choice.value == selected
                Button { choose(choice.value) } label: {
                    Text(choice.label)
                        .font(.system(size: isSmall ? 11 : 12, weight: isOn ? .semibold : .regular))
                        .lineLimit(1)
                        .minimumScaleFactor(0.8)
                        .foregroundStyle(isOn ? PopoverColor.ink : PopoverColor.sub)
                        .padding(.horizontal, isSmall ? 8 : 4)
                        .frame(maxWidth: .infinity, minHeight: isSmall ? 18 : 24)
                        .background(
                            RoundedRectangle(cornerRadius: 6)
                                .fill(isOn ? PopoverColor.knob : .clear)
                                .shadow(color: .black.opacity(isOn ? 0.12 : 0), radius: 1, y: 0.5)
                        )
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityAddTraits(isOn ? .isSelected : [])
            }
        }
        .padding(2)
        .background(RoundedRectangle(cornerRadius: 8).fill(PopoverColor.track))
        .fixedSize(horizontal: isSmall, vertical: false)
    }
}

/// Side by side in equal widths. One that needs more takes it from the others.
struct EqualShares: Layout {
    static func widths(needed: [CGFloat], total: CGFloat) -> [CGFloat] {
        let sum = needed.reduce(0, +)
        guard sum < total else { return sum > 0 ? needed.map { $0 * total / sum } : needed }
        var wide: Set<Int> = []
        while true {
            let rest = total - wide.reduce(0) { $0 + needed[$1] }
            let share = rest / CGFloat(needed.count - wide.count)
            let more = needed.indices.filter { !wide.contains($0) && needed[$0] > share }
            if more.isEmpty { return needed.indices.map { wide.contains($0) ? needed[$0] : share } }
            wide.formUnion(more)
        }
    }

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let sizes = subviews.map { $0.sizeThatFits(.unspecified) }
        return CGSize(width: proposal.width ?? sizes.reduce(0) { $0 + $1.width }, height: sizes.map(\.height).max() ?? 0)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var x = bounds.minX
        for (subview, width) in zip(subviews, Self.widths(needed: subviews.map { $0.sizeThatFits(.unspecified).width }, total: bounds.width)) {
            subview.place(at: CGPoint(x: x, y: bounds.minY), proposal: ProposedViewSize(width: width, height: bounds.height))
            x += width
        }
    }
}

/// How full something is: grey, amber from where the flame in the menu bar turns
/// orange or from the person's own warning level if that is lower, red from 95%.
enum FillLevel: Equatable {
    case calm, tight, full

    init(fraction: Double, warnAt: Int = QuotaCrossingPreference.warningPercent()) {
        let percent = (fraction * 100).rounded()
        if percent >= 95 { self = .full }
        else if percent >= min(Double(warnAt), QuotaWarningPresentation.warningThreshold) { self = .tight }
        else { self = .calm }
    }

    @MainActor var bar: Color {
        switch self {
        case .calm: PopoverColor.sub
        case .tight: PopoverColor.warnBar
        case .full: PopoverColor.badBar
        }
    }

    @MainActor var text: Color {
        switch self {
        case .calm: PopoverColor.ink
        case .tight: PopoverColor.warn
        case .full: PopoverColor.bad
        }
    }
}

struct FillBar: View {
    /// Nil draws a dashed bar: not known.
    let fraction: Double?
    /// Where an even pace would be by now.
    var mark: Double?
    var height: CGFloat = 5

    var body: some View {
        GeometryReader { geo in
            ZStack(alignment: .leading) {
                if let fraction {
                    let filled = min(max(fraction, 0), 1)
                    Capsule().fill(PopoverColor.rest)
                    if filled > 0 {
                        Capsule()
                            .fill(FillLevel(fraction: fraction).bar)
                            .frame(width: max(height, geo.size.width * filled))
                    }
                    if let mark {
                        Rectangle()
                            .fill(PopoverColor.ink)
                            .frame(width: 1.5, height: height + 4)
                            .background(Rectangle().fill(PopoverColor.tile).padding(.horizontal, -1))
                            .offset(x: min(max(mark, 0), 1) * geo.size.width - 0.75)
                    }
                } else {
                    Line()
                        .stroke(PopoverColor.mute, style: StrokeStyle(lineWidth: height * 0.7, dash: [3, 3]))
                }
            }
            .frame(height: geo.size.height)
        }
        .frame(height: height)
        .accessibilityHidden(true)
    }
}

struct Line: Shape {
    func path(in rect: CGRect) -> Path {
        Path { path in
            path.move(to: CGPoint(x: rect.minX, y: rect.midY))
            path.addLine(to: CGPoint(x: rect.maxX, y: rect.midY))
        }
    }
}

/// A name on the left, its figure on the right, and a quiet line below.
struct FigureRow: View {
    let name: String
    let value: String
    var note: String?
    /// A value that is itself a name is shortened before the row's own name is.
    var isValueName = false

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .firstTextBaseline, spacing: 10) {
                Text(name)
                    .lineLimit(1)
                    .truncationMode(.middle)
                    .help(name)
                    .layoutPriority(isValueName ? 1 : 0)
                Spacer(minLength: 0)
                Text(value)
                    .fontWeight(.medium)
                    .monospacedDigit()
                    .lineLimit(1)
                    .truncationMode(.middle)
                    .help(isValueName ? value : "")
                    .layoutPriority(isValueName ? 0 : 1)
            }
            .font(.system(size: 13))
            .foregroundStyle(PopoverColor.ink)
            if let note {
                Text(note)
                    .font(.system(size: 11))
                    .foregroundStyle(PopoverColor.sub)
                    .lineLimit(1)
                    .truncationMode(.middle)
                    .help(note)
            }
        }
        .padding(.vertical, 3)
        .accessibilityElement(children: .combine)
    }
}

struct Figure {
    let label: String
    let value: String
    var note = ""
}

/// Three figures side by side with a thin rule between them.
struct FigureTriple: View {
    let figures: [Figure]

    var body: some View {
        HStack(alignment: .top, spacing: 0) {
            ForEach(Array(figures.enumerated()), id: \.offset) { index, figure in
                VStack(alignment: .leading, spacing: 1) {
                    Text(figure.label)
                        .font(.system(size: 11))
                        .foregroundStyle(PopoverColor.sub)
                    Text(figure.value)
                        .font(.system(size: 13, weight: .medium))
                        .monospacedDigit()
                        .foregroundStyle(PopoverColor.ink)
                    Text(figure.note.isEmpty ? " " : figure.note)
                        .font(.system(size: 11))
                        .foregroundStyle(PopoverColor.sub)
                }
                .lineLimit(1)
                .minimumScaleFactor(0.75)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.leading, index == 0 ? 0 : 12)
                .overlay(alignment: .leading) {
                    if index > 0 { Rectangle().fill(PopoverColor.rule).frame(width: 1) }
                }
                .accessibilityElement(children: .combine)
            }
        }
    }
}

/// The figure a section opens with.
struct LeadFigure: View {
    let label: String
    let value: String
    var note: String?
    var alignment: HorizontalAlignment = .leading

    var body: some View {
        VStack(alignment: alignment, spacing: 1) {
            Text(label)
                .font(.system(size: 12))
                .foregroundStyle(PopoverColor.sub)
            Text(value)
                .font(.system(size: 19, weight: .semibold))
                .monospacedDigit()
                .foregroundStyle(PopoverColor.ink)
                .minimumScaleFactor(0.7)
            if let note {
                Text(note)
                    .font(.system(size: 11))
                    .foregroundStyle(PopoverColor.sub)
                    .minimumScaleFactor(0.8)
            }
        }
        .lineLimit(1)
        .accessibilityElement(children: .combine)
    }
}

/// "1 call", "1,204 calls".
@MainActor func callCount(_ calls: Int, short: Bool = true) -> String {
    let count = short ? calls.asShortCount() : calls.asThousandsSeparated()
    return calls == 1 ? L("%@ call", count) : L("%@ calls", count)
}

/// When something was read: the time, with the date unless it was today.
func readingTime(_ date: Date) -> String {
    let format = Date.FormatStyle.dateTime.hour().minute()
    return date.formatted(Calendar.current.isDateInToday(date) ? format : format.month(.abbreviated).day())
}

struct SmallHeading: View {
    let text: String

    var body: some View {
        Text(text)
            .font(.system(size: 12, weight: .semibold))
            .foregroundStyle(PopoverColor.sub)
            .padding(.top, 10)
            .padding(.bottom, 2)
            .accessibilityAddTraits(.isHeader)
    }
}

struct QuietNote: View {
    let text: String

    var body: some View {
        Text(text)
            .font(.system(size: 11))
            .foregroundStyle(PopoverColor.sub)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// A row that opens to show what it is made of.
struct FoldRow<Content: View>: View {
    let name: String
    let value: String
    var note: String?
    @ViewBuilder let content: () -> Content
    @State private var isOpen = false
    @State private var isHovered = false

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Button { isOpen.toggle() } label: {
                HStack(alignment: .firstTextBaseline, spacing: 7) {
                    Image(systemName: isOpen ? "chevron.down" : "chevron.right")
                        .font(.system(size: 8.5, weight: .bold))
                        .foregroundStyle(PopoverColor.sub)
                        .frame(width: 10)
                    Text(name)
                        .lineLimit(1)
                        .truncationMode(.middle)
                        .help(name)
                    Spacer(minLength: 0)
                    if let note {
                        Text(note)
                            .font(.system(size: 11))
                            .foregroundStyle(PopoverColor.sub)
                            .lineLimit(1)
                    }
                    Text(value)
                        .fontWeight(.medium)
                        .monospacedDigit()
                        .lineLimit(1)
                        .layoutPriority(1)
                }
                .font(.system(size: 13))
                .foregroundStyle(PopoverColor.ink)
                .padding(.vertical, 3)
                .background(RoundedRectangle(cornerRadius: 5).fill(isHovered ? PopoverColor.track : .clear))
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .onHover { isHovered = $0 }
            .accessibilityValue(isOpen ? L("Expanded") : L("Collapsed"))
            if isOpen {
                VStack(alignment: .leading, spacing: 0) { content() }
                    .padding(.leading, 17)
                    .padding(.bottom, 4)
            }
        }
    }
}

/// A line of news under the header: amber when it needs attention.
struct NoticeLine<Accessory: View>: View {
    let text: String
    var isWarning = false
    @ViewBuilder let accessory: () -> Accessory

    var body: some View {
        HStack(spacing: 8) {
            Image(systemName: isWarning ? "exclamationmark.triangle.fill" : "info.circle")
                .font(.system(size: 11))
            Text(text)
                .font(.system(size: 12, weight: isWarning ? .medium : .regular))
                .fixedSize(horizontal: false, vertical: true)
                .frame(maxWidth: .infinity, alignment: .leading)
            accessory()
        }
        .foregroundStyle(isWarning ? PopoverColor.warn : PopoverColor.ink)
        .padding(.horizontal, 10)
        .padding(.vertical, 6)
        .background(RoundedRectangle(cornerRadius: 7).fill(isWarning ? PopoverColor.warnGround : PopoverColor.lift))
    }
}

extension NoticeLine where Accessory == EmptyView {
    init(text: String, isWarning: Bool = false) {
        self.init(text: text, isWarning: isWarning) { EmptyView() }
    }
}
