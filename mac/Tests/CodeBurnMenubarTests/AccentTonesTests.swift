import Foundation
import Testing
@testable import CodeBurnMenubar

@Suite("Accent colors")
struct AccentTonesTests {
    private static let hover = AccentTones.RGB(241, 242, 244)
    private static let white = AccentTones.RGB(255, 255, 255)

    private func expectReadable(_ pick: AccentTones.RGB) {
        let tones = AccentTones(pick)
        let contrast = QuotaWarningPalette.contrastRatio
        #expect(contrast(tones.mark.light, AccentTones.window.light) >= 3, "mark on white for \(pick)")
        #expect(contrast(tones.mark.dark, AccentTones.window.dark) >= 3, "mark on dark for \(pick)")
        #expect(contrast(tones.text.light, Self.hover) >= 4.5, "text on a light row for \(pick)")
        #expect(contrast(tones.text.dark, AccentTones.window.dark) >= 4.5, "text on dark for \(pick)")
        #expect(contrast(tones.fill.light, Self.white) >= 4.5, "white on the light fill for \(pick)")
        #expect(contrast(tones.fill.dark, Self.white) >= 4.5, "white on the dark fill for \(pick)")
    }

    @Test("every preset is readable and shown as it is", arguments: AccentPreset.allCases)
    func presets(preset: AccentPreset) {
        guard let color = preset.color else { return }
        expectReadable(color)
        #expect(!AccentTones(color).isAdjusted)
        #expect(AccentTones(color).mark.light == color)
    }

    @Test("any own color stays readable")
    func ownColors() {
        for hue in stride(from: 0.0, to: 360, by: 24) {
            for saturation in [0, 0.1, 0.5, 1] {
                for brightness in [0, 0.3, 0.7, 1] {
                    expectReadable(.init(hue: hue, saturation: saturation, brightness: brightness))
                }
            }
        }
    }

    @Test("a color that is too light to read says that it was adjusted")
    func adjusted() {
        #expect(AccentTones(.init(0xFF, 0xD6, 0x0A)).isAdjusted)
        #expect(AccentTones(.init(255, 255, 255)).isAdjusted)
    }

    @Test("color codes are read in the usual forms and nothing else")
    func codes() {
        #expect(AccentTones.RGB(hex: "#2B62C4") == .init(0x2B, 0x62, 0xC4))
        #expect(AccentTones.RGB(hex: " 2b62c4 ") == .init(0x2B, 0x62, 0xC4))
        #expect(AccentTones.RGB(hex: "#26c") == .init(0x22, 0x66, 0xCC))
        for text in ["", "#", "#12345", "blue", "#12345g", "+12345"] {
            #expect(AccentTones.RGB(hex: text) == nil, "\(text)")
        }
        let color = AccentTones.RGB(0x3A, 0x7D, 0x8C)
        #expect(AccentTones.RGB(hex: color.description) == color)
    }

    @Test("dragging a color and reading it back gives the same color")
    func hsb() {
        for color in [AccentTones.RGB(0x3A, 0x7D, 0x8C), .init(0xB4, 0x50, 0x1F), .init(0, 0, 0), .init(255, 0, 128), .init(90, 90, 90)] {
            let parts = color.hsb
            #expect(AccentTones.RGB(hue: parts.hue, saturation: parts.saturation, brightness: parts.brightness) == color)
        }
    }

    @MainActor
    @Test("whoever used Orange or Yellow keeps the color as their own", arguments: [("Orange", "#FF9F0A"), ("Yellow", "#FFD60A")])
    func retiredPresets(name: String, code: String) {
        let (defaults, suite) = TestDefaults.make("codeburn-accent-\(name)")
        defer { TestDefaults.forget(suite) }
        defaults.set(name, forKey: ThemeState.presetKey)
        let state = ThemeState(defaults: defaults)
        #expect(state.preset == .own)
        #expect(state.ownColor.description == code)

        state.preset = .blue
        let again = ThemeState(defaults: defaults)
        #expect(again.preset == .blue)
        #expect(again.tones == AccentTones(.init(0x2B, 0x62, 0xC4)))
        #expect(again.ownColor.description == code)
    }

    @MainActor
    @Test("an own color is kept while a preset is chosen")
    func ownColorIsKept() {
        let (defaults, suite) = TestDefaults.make("codeburn-accent-own")
        defer { TestDefaults.forget(suite) }
        let state = ThemeState(defaults: defaults)
        #expect(state.preset == .ember)
        state.preset = .own
        state.ownColor = .init(0x10, 0x60, 0xA0)
        #expect(state.tones == AccentTones(.init(0x10, 0x60, 0xA0)))
        state.preset = .red
        let again = ThemeState(defaults: defaults)
        #expect(again.ownColor == .init(0x10, 0x60, 0xA0))
        #expect(again.preset == .red)
    }
}
