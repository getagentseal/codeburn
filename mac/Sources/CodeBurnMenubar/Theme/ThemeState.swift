import AppKit
import SwiftUI
import Observation

enum AccentPreset: String, CaseIterable, Identifiable {
    case ember    = "Ember"
    case blue     = "Blue"
    case purple   = "Purple"
    case pink     = "Pink"
    case red      = "Red"
    case green    = "Green"
    case graphite = "Graphite"
    case own      = "Own"

    var id: String { rawValue }

    /// Accessibility / picker label. `rawValue` stays the persisted identity.
    var displayLabel: String {
        switch self {
        case .ember:    L("Ember")
        case .blue:     L("Blue")
        case .purple:   L("Purple")
        case .pink:     L("Pink")
        case .red:      L("Red")
        case .green:    L("Green")
        case .graphite: L("Graphite")
        case .own:      L("Your own")
        }
    }

    /// Nil for `.own`, whose color is `ThemeState.ownColor`.
    var color: AccentTones.RGB? {
        switch self {
        case .ember:    .init(0xB4, 0x50, 0x1F)
        case .blue:     .init(0x2B, 0x62, 0xC4)
        case .purple:   .init(0x7A, 0x4B, 0xA6)
        case .pink:     .init(0xB3, 0x3A, 0x70)
        case .red:      .init(0xB9, 0x3A, 0x34)
        case .green:    .init(0x2B, 0x78, 0x48)
        case .graphite: .init(0x1A, 0x1B, 0x1E)
        case .own:      nil
        }
    }
}

/// What the menu bar window is drawn on. macOS makes it see-through by itself.
enum PopoverLook: String, CaseIterable, Identifiable {
    case solid
    case glass

    var id: String { rawValue }

    var displayLabel: String {
        switch self {
        case .solid: L("Solid")
        case .glass: if #available(macOS 26, *) { L("Liquid Glass") } else { L("See-through") }
        }
    }
}

@MainActor
@Observable
final class ThemeState {
    static let shared = ThemeState()

    static let presetKey = "CodeBurnAccentPreset"
    static let ownColorKey = "CodeBurnAccentOwnColor"
    static let lookKey = "CodeBurnPopoverLook"

    @ObservationIgnored private let defaults: UserDefaults

    var preset: AccentPreset {
        didSet {
            defaults.set(preset.rawValue, forKey: Self.presetKey)
            tones = AccentTones(preset.color ?? ownColor)
        }
    }

    /// Kept while a preset is chosen, so going back to it finds it again.
    var ownColor: AccentTones.RGB {
        didSet {
            defaults.set(ownColor.description, forKey: Self.ownColorKey)
            if preset == .own { tones = AccentTones(ownColor) }
        }
    }

    private(set) var tones: AccentTones

    var look: PopoverLook {
        didSet { defaults.set(look.rawValue, forKey: Self.lookKey) }
    }

    init(defaults: UserDefaults = .standard) {
        self.defaults = defaults
        let saved = defaults.string(forKey: Self.presetKey) ?? ""
        // Orange and Yellow were presets up to 0.9.31. Whoever chose one keeps
        // that color as their own.
        let retired: [String: AccentTones.RGB] = ["Orange": .init(0xFF, 0x9F, 0x0A), "Yellow": .init(0xFF, 0xD6, 0x0A)]
        let chosen = AccentPreset(rawValue: saved) ?? (retired[saved] == nil ? .ember : .own)
        let own = defaults.string(forKey: Self.ownColorKey).flatMap(AccentTones.RGB.init(hex:))
            ?? retired[saved] ?? .init(0x3A, 0x7D, 0x8C)
        ownColor = own
        preset = chosen
        tones = AccentTones(chosen.color ?? own)
        look = defaults.string(forKey: Self.lookKey).flatMap(PopoverLook.init(rawValue:)) ?? .solid
        if retired[saved] != nil { defaults.set(own.description, forKey: Self.ownColorKey) }
    }
}

extension Color {
    init(_ rgb: AccentTones.RGB) {
        self.init(.sRGB, red: rgb.red, green: rgb.green, blue: rgb.blue)
    }

    /// Follows the appearance of the window it is drawn in.
    init(_ pair: AccentTones.Pair) {
        self.init(nsColor: NSColor(name: nil) { appearance in
            let rgb = appearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua ? pair.dark : pair.light
            return NSColor(srgbRed: rgb.red, green: rgb.green, blue: rgb.blue, alpha: 1)
        })
    }
}
