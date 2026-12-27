import Foundation

/// Turns one picked color into the colors the popover draws with, for light and
/// for dark, and keeps each of them readable where it is used.
struct AccentTones: Equatable, Sendable {
    typealias RGB = QuotaWarningPalette.RGB

    struct Pair: Equatable, Sendable {
        let light: RGB
        let dark: RGB
    }

    /// Bars, lines and icons.
    let mark: Pair
    /// Behind white text.
    let fill: Pair
    /// Text on the window or on a row under the pointer.
    let text: Pair
    /// Quieter steps for the second and third part of a split.
    let second: Pair
    let third: Pair
    /// The picked color was not readable as it is.
    let isAdjusted: Bool

    static let window = Pair(light: RGB(255, 255, 255), dark: RGB(27, 28, 31))
    private static let hover = RGB(241, 242, 244)
    private static let white = RGB(255, 255, 255)
    static let ink = Pair(light: RGB(26, 27, 30), dark: RGB(236, 236, 239))

    init(_ pick: RGB) {
        let picked = OKLCH(pick)
        guard picked.chroma >= 0.025 else {
            mark = Self.ink
            fill = Pair(light: Self.ink.light, dark: RGB(92, 94, 102))
            text = Self.ink
            second = Pair(light: RGB(138, 138, 145), dark: RGB(133, 133, 141))
            third = Pair(light: RGB(208, 208, 214), dark: RGB(74, 74, 81))
            isAdjusted = pick != Self.ink.light && pick != Self.ink.dark
            return
        }

        let hue = picked.hue
        let chroma = max(picked.chroma, 0.07)
        let start = min(max(picked.lightness, 0.5), 0.7)
        let untouched = chroma == picked.chroma && start == picked.lightness

        let light: RGB
        let lightness: Double
        if untouched, Self.contrast(pick, Self.window.light) >= 3.1 {
            (light, lightness) = (pick, picked.lightness)
        } else {
            (light, lightness) = Self.step(start, chroma, hue, by: -0.01) { Self.contrast($0, Self.window.light) >= 3.1 }
        }
        let lightFill = Self.contrast(light, Self.white) >= 4.5
            ? light
            : Self.step(lightness, chroma, hue, by: -0.01) { Self.contrast($0, Self.white) >= 4.5 }.0
        let lightText = Self.contrast(lightFill, Self.hover) >= 4.5
            ? lightFill
            : Self.step(OKLCH(lightFill).lightness, chroma, hue, by: -0.01) { Self.contrast($0, Self.hover) >= 4.5 }.0
        let (dark, darkLightness) = Self.step(min(max(lightness + 0.16, 0.68), 0.75), min(chroma, 0.14), hue, by: 0.01) {
            Self.contrast($0, Self.window.dark) >= 4.6
        }
        let darkFill = Self.step(min(darkLightness, 0.57), chroma, hue, by: -0.01) { Self.contrast($0, Self.white) >= 4.5 }.0

        mark = Pair(light: light, dark: dark)
        fill = Pair(light: lightFill, dark: darkFill)
        text = Pair(light: lightText, dark: dark)
        second = Pair(
            light: OKLCH(lightness: 0.32, chroma: min(max(chroma * 0.5, 0.03), 0.08), hue: hue).rgb,
            dark: OKLCH(lightness: 0.87, chroma: 0.05, hue: hue).rgb
        )
        third = Pair(
            light: OKLCH(lightness: 0.7, chroma: min(max(chroma * 0.5, 0.04), 0.1), hue: hue).rgb,
            dark: OKLCH(lightness: 0.52, chroma: min(max(chroma * 0.6, 0.04), 0.1), hue: hue).rgb
        )
        isAdjusted = light != pick
    }

    private static func contrast(_ a: RGB, _ b: RGB) -> Double {
        QuotaWarningPalette.contrastRatio(a, b)
    }

    private static func step(
        _ start: Double, _ chroma: Double, _ hue: Double, by step: Double, until passes: (RGB) -> Bool
    ) -> (RGB, Double) {
        var lightness = start
        var color = OKLCH(lightness: lightness, chroma: chroma, hue: hue).rgb
        while !passes(color), lightness > 0.1, lightness < 0.97 {
            lightness += step
            color = OKLCH(lightness: lightness, chroma: chroma, hue: hue).rgb
        }
        return (color, lightness)
    }
}

/// Lightness, strength and hue the way the eye orders them, so one step darker
/// looks the same for a blue as for a yellow.
struct OKLCH: Equatable, Sendable {
    var lightness: Double
    var chroma: Double
    var hue: Double

    init(lightness: Double, chroma: Double, hue: Double) {
        self.lightness = lightness
        self.chroma = chroma
        self.hue = hue
    }

    init(_ color: QuotaWarningPalette.RGB) {
        func linear(_ v: Double) -> Double { v <= 0.04045 ? v / 12.92 : pow((v + 0.055) / 1.055, 2.4) }
        let (r, g, b) = (linear(color.red), linear(color.green), linear(color.blue))
        let l = cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b)
        let m = cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b)
        let s = cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b)
        let x = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s
        let y = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s
        lightness = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s
        chroma = hypot(x, y)
        hue = atan2(y, x)
    }

    /// The strongest version of this color a screen can show.
    var rgb: QuotaWarningPalette.RGB {
        var strength = chroma
        if !Self.fits(channels(strength)) {
            var low = 0.0
            var high = chroma
            for _ in 0..<18 {
                let middle = (low + high) / 2
                if Self.fits(channels(middle)) { low = middle } else { high = middle }
            }
            strength = low
        }
        let v = channels(strength).map { channel -> Double in
            let c = min(max(channel, 0), 1)
            let gamma = c <= 0.0031308 ? c * 12.92 : 1.055 * pow(c, 1 / 2.4) - 0.055
            return (gamma * 255).rounded() / 255
        }
        return .init(red: v[0], green: v[1], blue: v[2])
    }

    private static func fits(_ channels: [Double]) -> Bool {
        channels.allSatisfy { $0 >= -0.0005 && $0 <= 1.0005 }
    }

    private func channels(_ strength: Double) -> [Double] {
        let a = strength * cos(hue)
        let b = strength * sin(hue)
        let l = pow(lightness + 0.3963377774 * a + 0.2158037573 * b, 3)
        let m = pow(lightness - 0.1055613458 * a - 0.0638541728 * b, 3)
        let s = pow(lightness - 0.0894841775 * a - 1.291485548 * b, 3)
        return [
            4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
            -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
            -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
        ]
    }
}

extension QuotaWarningPalette.RGB {
    /// "#2b62c4", "2b62c4" and "#26c" are colors; anything else is not.
    init?(hex text: String) {
        var digits = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if digits.hasPrefix("#") { digits.removeFirst() }
        if digits.count == 3 { digits = digits.map { "\($0)\($0)" }.joined() }
        guard digits.count == 6, digits.allSatisfy(\.isHexDigit), let value = Int(digits, radix: 16) else { return nil }
        self.init(value >> 16 & 0xFF, value >> 8 & 0xFF, value & 0xFF)
    }

    /// Hue 0..<360, strength and brightness 0...1: what the picker is dragged in.
    var hsb: (hue: Double, saturation: Double, brightness: Double) {
        let top = max(red, green, blue)
        let spread = top - min(red, green, blue)
        guard spread > 0 else { return (0, 0, top) }
        let sixth: Double = if top == red {
            (green - blue) / spread + 6
        } else if top == green {
            (blue - red) / spread + 2
        } else {
            (red - green) / spread + 4
        }
        return ((sixth * 60).truncatingRemainder(dividingBy: 360), spread / top, top)
    }

    init(hue: Double, saturation: Double, brightness: Double) {
        func channel(_ n: Double) -> Double {
            let k = (n + hue / 60).truncatingRemainder(dividingBy: 6)
            let value = brightness - brightness * saturation * max(0, min(k, 4 - k, 1))
            return (min(max(value, 0), 1) * 255).rounded() / 255
        }
        self.init(red: channel(5), green: channel(3), blue: channel(1))
    }
}
