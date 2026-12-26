import SwiftUI

/// Eight colors, or an own one, with what each looks like in light and in dark,
/// and what the window is drawn on.
struct ColorPanel: View {
    @State private var hue: Double
    @State private var saturation: Double
    @State private var brightness: Double
    @State private var code: String
    @FocusState private var isTyping: Bool

    private static let width: CGFloat = 292

    init() {
        let own = ThemeState.shared.ownColor
        _hue = State(initialValue: own.hsb.hue)
        _saturation = State(initialValue: own.hsb.saturation)
        _brightness = State(initialValue: own.hsb.brightness)
        _code = State(initialValue: own.description.lowercased())
    }

    var body: some View {
        let theme = ThemeState.shared
        VStack(alignment: .leading, spacing: 0) {
            Text(L("Color"))
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(PopoverColor.ink)
                .padding(.bottom, 8)
            LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 0), count: 4), spacing: 4) {
                ForEach(AccentPreset.allCases) { preset in
                    Swatch(preset: preset, isOn: theme.preset == preset) { theme.preset = preset }
                }
            }
            if theme.preset == .own {
                own.padding(.top, 10)
            }
            HStack(spacing: 8) {
                Sample(label: L("In light"), ground: AccentTones.window.light, mark: theme.tones.mark.light, text: theme.tones.text.light, quiet: AccentTones.RGB(0x5E, 0x60, 0x68))
                Sample(label: L("In dark"), ground: AccentTones.window.dark, mark: theme.tones.mark.dark, text: theme.tones.text.dark, quiet: AccentTones.RGB(0xA6, 0xA8, 0xB0))
            }
            .padding(.top, 12)
            if theme.preset == .own {
                // Always takes its room, so the panel does not jump while a color is dragged.
                QuietNote(text: L("Adjusted, so it stays easy to read. The samples show the result."))
                    .padding(.top, 8)
                    .opacity(theme.tones.isAdjusted ? 1 : 0)
                    .accessibilityHidden(!theme.tones.isAdjusted)
            }
            HStack {
                Text(L("Window"))
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(PopoverColor.ink)
                Spacer(minLength: 12)
                PopoverSegments(
                    choices: PopoverLook.allCases.map { ($0, $0.displayLabel) },
                    selected: theme.look,
                    isSmall: true
                ) { theme.look = $0 }
            }
            .padding(.top, 14)
        }
        .frame(width: Self.width)
        .padding(12)
        .popoverGround()
    }

    private var own: some View {
        VStack(spacing: 10) {
            GeometryReader { geo in
                ZStack {
                    LinearGradient(colors: [.white, Color(AccentTones.RGB(hue: hue, saturation: 1, brightness: 1))], startPoint: .leading, endPoint: .trailing)
                    LinearGradient(colors: [.clear, .black], startPoint: .top, endPoint: .bottom)
                }
                .clipShape(RoundedRectangle(cornerRadius: 7))
                Knob(color: ThemeState.shared.ownColor)
                    .position(x: saturation * geo.size.width, y: (1 - brightness) * geo.size.height)
                Color.clear
                    .contentShape(Rectangle())
                    .gesture(DragGesture(minimumDistance: 0).onChanged { value in
                        pick(hue, value.location.x / geo.size.width, 1 - Double(value.location.y / geo.size.height))
                    })
            }
            .frame(height: 104)
            .modifier(ArrowSteps(label: L("Strength and brightness"), value: code) { x, y in
                pick(hue, saturation + x * 0.02, brightness + y * 0.02)
            })

            GeometryReader { geo in
                Capsule()
                    .fill(LinearGradient(
                        colors: stride(from: 0.0, through: 360, by: 60).map { Color(AccentTones.RGB(hue: $0.truncatingRemainder(dividingBy: 360), saturation: 1, brightness: 1)) },
                        startPoint: .leading, endPoint: .trailing
                    ))
                Knob(color: AccentTones.RGB(hue: hue, saturation: 1, brightness: 1))
                    .position(x: hue / 360 * geo.size.width, y: geo.size.height / 2)
                Color.clear
                    .contentShape(Rectangle())
                    .gesture(DragGesture(minimumDistance: 0).onChanged { value in
                        pick(Double(value.location.x / geo.size.width) * 360, saturation, brightness)
                    })
            }
            .frame(height: 12)
            .modifier(ArrowSteps(label: L("Hue"), value: "\(Int(hue.rounded()))") { x, y in
                pick(hue + (x + y) * 4, saturation, brightness)
            })

            HStack {
                Text(L("Color code"))
                    .font(.system(size: 12))
                    .foregroundStyle(PopoverColor.sub)
                Spacer()
                TextField(text: $code) { Text(verbatim: "#3a7d8c") }
                    .textFieldStyle(.roundedBorder)
                    .font(.system(size: 12, design: .monospaced))
                    .frame(width: 92)
                    .focused($isTyping)
                    .onSubmit(readCode)
                    .onChange(of: isTyping) { _, typing in
                        if !typing { readCode() }
                    }
                    .accessibilityLabel(L("Color code"))
            }
        }
    }

    private func pick(_ hue: Double, _ saturation: Double, _ brightness: Double) {
        self.hue = min(max(hue, 0), 359.9)
        self.saturation = min(max(saturation, 0), 1)
        self.brightness = min(max(brightness, 0), 1)
        let color = AccentTones.RGB(hue: self.hue, saturation: self.saturation, brightness: self.brightness)
        ThemeState.shared.ownColor = color
        code = color.description.lowercased()
    }

    /// A code nobody can read as a color goes back to the one in use.
    private func readCode() {
        if let color = AccentTones.RGB(hex: code), color != ThemeState.shared.ownColor {
            ThemeState.shared.ownColor = color
            (hue, saturation, brightness) = color.hsb
        }
        code = ThemeState.shared.ownColor.description.lowercased()
    }
}

private struct Swatch: View {
    let preset: AccentPreset
    let isOn: Bool
    let choose: () -> Void
    @State private var isHovered = false

    private static let wheel = Gradient(colors: [
        Color(AccentTones.RGB(0xD2, 0x57, 0x4F)), Color(AccentTones.RGB(0xC7, 0x9A, 0x32)), Color(AccentTones.RGB(0x4F, 0x9D, 0x62)),
        Color(AccentTones.RGB(0x3A, 0x8F, 0xA8)), Color(AccentTones.RGB(0x5B, 0x63, 0xC9)), Color(AccentTones.RGB(0xB1, 0x50, 0x8F)),
        Color(AccentTones.RGB(0xD2, 0x57, 0x4F)),
    ])

    var body: some View {
        Button(action: choose) {
            VStack(spacing: 4) {
                square
                    .frame(width: 26, height: 26)
                    .overlay {
                        if isOn {
                            Image(systemName: "checkmark")
                                .font(.system(size: 12, weight: .bold))
                                .foregroundStyle(PopoverColor.tile)
                        }
                    }
                    .padding(3.5)
                    .overlay {
                        if isOn {
                            RoundedRectangle(cornerRadius: 11).strokeBorder(PopoverColor.ink, lineWidth: 1.5)
                        }
                    }
                Text(preset.displayLabel)
                    .font(.system(size: 11, weight: isOn ? .semibold : .regular))
                    .foregroundStyle(isOn || isHovered ? PopoverColor.ink : PopoverColor.sub)
                    .lineLimit(1)
                    .minimumScaleFactor(0.8)
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 4)
            .background(RoundedRectangle(cornerRadius: 7).fill(isHovered ? PopoverColor.track : .clear))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { isHovered = $0 }
        .accessibilityAddTraits(isOn ? .isSelected : [])
    }

    @ViewBuilder
    private var square: some View {
        let shape = RoundedRectangle(cornerRadius: 8)
        if let color = preset.color {
            shape.fill(Color(AccentTones(color).mark))
        } else if isOn {
            shape.fill(Color(ThemeState.shared.tones.mark))
        } else {
            shape.fill(AngularGradient(gradient: Self.wheel, center: .center))
        }
    }
}

private struct Knob: View {
    let color: AccentTones.RGB

    var body: some View {
        Circle()
            .fill(Color(color))
            .overlay(Circle().strokeBorder(.white, lineWidth: 2))
            .frame(width: 16, height: 16)
            .shadow(color: .black.opacity(0.45), radius: 1)
    }
}

/// Arrow keys and VoiceOver for something that is otherwise dragged.
private struct ArrowSteps: ViewModifier {
    let label: String
    let value: String
    let step: (_ x: Double, _ y: Double) -> Void
    @FocusState private var isFocused: Bool

    func body(content: Content) -> some View {
        content
            .focusable()
            .focused($isFocused)
            .onKeyPress(phases: [.down, .repeat]) { press in
                switch press.key {
                case .leftArrow: step(-1, 0)
                case .rightArrow: step(1, 0)
                case .upArrow: step(0, 1)
                case .downArrow: step(0, -1)
                default: return .ignored
                }
                return .handled
            }
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(label)
            .accessibilityValue(value)
            .accessibilityAdjustableAction { step($0 == .increment ? 1 : -1, 0) }
    }
}

/// Bars and text in the color, on the ground of one appearance.
private struct Sample: View {
    let label: String
    let ground: AccentTones.RGB
    let mark: AccentTones.RGB
    let text: AccentTones.RGB
    let quiet: AccentTones.RGB

    var body: some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(label)
                .font(.system(size: 11))
                .foregroundStyle(Color(quiet))
            HStack(alignment: .bottom, spacing: 3) {
                ForEach(Array([5, 9, 7, 12, 10].enumerated()), id: \.offset) { _, height in
                    RoundedRectangle(cornerRadius: 1.5)
                        .fill(Color(mark))
                        .frame(width: 7, height: CGFloat(height) * 1.6)
                }
                Spacer(minLength: 0)
                Text(verbatim: "Aa")
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(Color(text))
            }
        }
        .padding(.horizontal, 9)
        .padding(.vertical, 7)
        .background(RoundedRectangle(cornerRadius: 8).fill(Color(ground)))
        .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(PopoverColor.edge, lineWidth: 1))
        .accessibilityHidden(true)
    }
}
