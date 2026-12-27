/// Turns one picked colour into the colours the popover draws with, for light and for dark, and
/// keeps each of them readable where it is used. Port of mac/.../Theme/AccentTones.swift.

/// Whole numbers 0 to 255.
export type RGB = readonly [red: number, green: number, blue: number]
type Pair = { light: RGB; dark: RGB }

export type Tones = {
  /// Bars, lines and icons.
  mark: Pair
  /// Behind white text.
  fill: Pair
  /// Text on the window or on a row under the pointer.
  text: Pair
  /// Quieter steps for the second and third part of a split.
  second: Pair
  third: Pair
  /// The picked colour was not readable as it is.
  isAdjusted: boolean
}

const WINDOW: Pair = { light: [255, 255, 255], dark: [27, 28, 31] }
const HOVER: RGB = [241, 242, 244]
const WHITE: RGB = [255, 255, 255]
const INK: Pair = { light: [26, 27, 30], dark: [236, 236, 239] }

/// Lightness, strength and hue the way the eye orders them, so one step darker looks the same for
/// a blue as for a yellow.
type OKLCH = { lightness: number; chroma: number; hue: number }

const clamp = (value: number, low: number, high: number) => Math.min(Math.max(value, low), high)
export const sameColor = (a: RGB, b: RGB) => a.every((channel, index) => channel === b[index])

const linear = (channel: number) => {
  const value = channel / 255
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4
}

const luminance = ([red, green, blue]: RGB) =>
  0.2126 * linear(red) + 0.7152 * linear(green) + 0.0722 * linear(blue)

export function contrast(a: RGB, b: RGB): number {
  const [low, high] = [luminance(a), luminance(b)].sort((x, y) => x - y)
  return (high + 0.05) / (low + 0.05)
}

function toOKLCH(color: RGB): OKLCH {
  const [r, g, b] = color.map(linear)
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b)
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b)
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b)
  const x = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s
  const y = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s
  return {
    lightness: 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    chroma: Math.hypot(x, y),
    hue: Math.atan2(y, x),
  }
}

/// The strongest version of this colour a screen can show.
function fromOKLCH({ lightness, chroma, hue }: OKLCH): RGB {
  const channels = (strength: number) => {
    const a = strength * Math.cos(hue)
    const b = strength * Math.sin(hue)
    const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3
    const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3
    const s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3
    return [
      4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
      -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
      -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
    ]
  }
  const fits = (strength: number) => channels(strength).every(value => value >= -0.0005 && value <= 1.0005)
  let strength = chroma
  if (!fits(chroma)) {
    let low = 0
    let high = chroma
    for (let round = 0; round < 18; round++) {
      const middle = (low + high) / 2
      if (fits(middle)) low = middle
      else high = middle
    }
    strength = low
  }
  const [red, green, blue] = channels(strength).map(channel => {
    const value = clamp(channel, 0, 1)
    return Math.round((value <= 0.0031308 ? value * 12.92 : 1.055 * value ** (1 / 2.4) - 0.055) * 255)
  })
  return [red, green, blue]
}

export function tonesOf(pick: RGB): Tones {
  const picked = toOKLCH(pick)
  if (picked.chroma < 0.025) {
    return {
      mark: INK,
      fill: { light: INK.light, dark: [92, 94, 102] },
      text: INK,
      second: { light: [138, 138, 145], dark: [133, 133, 141] },
      third: { light: [208, 208, 214], dark: [74, 74, 81] },
      isAdjusted: !sameColor(pick, INK.light) && !sameColor(pick, INK.dark),
    }
  }

  const { hue } = picked
  const chroma = Math.max(picked.chroma, 0.07)
  const start = clamp(picked.lightness, 0.5, 0.7)
  const untouched = chroma === picked.chroma && start === picked.lightness
  const tone = (lightness: number, strength: number) => fromOKLCH({ lightness, chroma: strength, hue })
  /// Moves the lightness until the colour has `needed` contrast to `ground`.
  const step = (from: number, strength: number, by: number, ground: RGB, needed: number): [RGB, number] => {
    let lightness = from
    let color = tone(lightness, strength)
    while (contrast(color, ground) < needed && lightness > 0.1 && lightness < 0.97) {
      lightness += by
      color = tone(lightness, strength)
    }
    return [color, lightness]
  }

  const [light, lightness] = untouched && contrast(pick, WINDOW.light) >= 3.1
    ? [pick, picked.lightness]
    : step(start, chroma, -0.01, WINDOW.light, 3.1)
  const lightFill = contrast(light, WHITE) >= 4.5 ? light : step(lightness, chroma, -0.01, WHITE, 4.5)[0]
  const lightText = contrast(lightFill, HOVER) >= 4.5
    ? lightFill
    : step(toOKLCH(lightFill).lightness, chroma, -0.01, HOVER, 4.5)[0]
  const [dark, darkLightness] = step(clamp(lightness + 0.16, 0.68, 0.75), Math.min(chroma, 0.14), 0.01, WINDOW.dark, 4.6)

  return {
    mark: { light, dark },
    fill: { light: lightFill, dark: step(Math.min(darkLightness, 0.57), chroma, -0.01, WHITE, 4.5)[0] },
    text: { light: lightText, dark },
    second: { light: tone(0.32, clamp(chroma * 0.5, 0.03, 0.08)), dark: tone(0.87, 0.05) },
    third: { light: tone(0.7, clamp(chroma * 0.5, 0.04, 0.1)), dark: tone(0.52, clamp(chroma * 0.6, 0.04, 0.1)) },
    isAdjusted: !sameColor(light, pick),
  }
}

/// "#2b62c4", "2b62c4" and "#26c" are colours; anything else is not.
export function parseHex(text: string): RGB | null {
  let digits = text.trim().replace(/^#/, '')
  if (/^[0-9a-f]{3}$/i.test(digits)) digits = digits.replace(/./g, '$&$&')
  if (!/^[0-9a-f]{6}$/i.test(digits)) return null
  const value = parseInt(digits, 16)
  return [value >> 16, (value >> 8) & 0xff, value & 0xff]
}

export const toHex = (color: RGB): string =>
  `#${color.map(channel => channel.toString(16).padStart(2, '0')).join('').toUpperCase()}`

/// Hue 0 to 360, strength and brightness 0 to 1: what the picker is dragged in.
export type HSB = { hue: number; saturation: number; brightness: number }

export function toHSB([red, green, blue]: RGB): HSB {
  const top = Math.max(red, green, blue)
  const spread = top - Math.min(red, green, blue)
  if (spread === 0) return { hue: 0, saturation: 0, brightness: top / 255 }
  const sixth = top === red ? (green - blue) / spread + 6 : top === green ? (blue - red) / spread + 2 : (red - green) / spread + 4
  return { hue: (sixth * 60) % 360, saturation: spread / top, brightness: top / 255 }
}

export function fromHSB({ hue, saturation, brightness }: HSB): RGB {
  const channel = (n: number) => {
    const k = (n + hue / 60) % 6
    return Math.round(clamp(brightness - brightness * saturation * Math.max(0, Math.min(k, 4 - k, 1)), 0, 1) * 255)
  }
  return [channel(5), channel(3), channel(1)]
}
