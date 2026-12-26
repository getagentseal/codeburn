/// Colors as numbers: mixing them, telling them apart, and the nearest one that a terminal with 256 has.

export type Hex = `#${string}`

const channels = (hex: string): number[] => [1, 3, 5].map(at => parseInt(hex.slice(at, at + 2), 16))
const toHex = (values: number[]): Hex => `#${values.map(value => Math.round(value).toString(16).padStart(2, '0')).join('')}`

export function mix(from: string, to: string, share: number): Hex {
  const other = channels(to)
  return toHex(channels(from).map((value, i) => value + (other[i]! - value) * share))
}

export function isDark(hex: string): boolean {
  const [r, g, b] = channels(hex)
  return (0.299 * r! + 0.587 * g! + 0.114 * b!) / 255 < 0.5
}

const CUBE = [0, 95, 135, 175, 215, 255]

/// The nearest of the 256 colors: from the color cube, or from the finer row of grays.
export function to256(hex: string): number {
  const own = channels(hex)
  const cube = own.map(value => CUBE.reduce((best, step, i) => Math.abs(step - value) < Math.abs(CUBE[best]! - value) ? i : best, 0))
  const gray = Math.max(0, Math.min(23, Math.round((own.reduce((sum, value) => sum + value, 0) / 3 - 8) / 10)))
  const distance = (parts: number[]): number => parts.reduce((sum, value, i) => sum + (value - own[i]!) ** 2, 0)
  return distance(cube.map(i => CUBE[i]!)) <= distance(own.map(() => 8 + gray * 10)) ? 16 + 36 * cube[0]! + 6 * cube[1]! + cube[2]! : 232 + gray
}

/// How that nearest color looks.
export function as256(hex: string): Hex {
  const index = to256(hex)
  if (index >= 232) return toHex(Array<number>(3).fill(8 + (index - 232) * 10))
  return toHex([Math.floor((index - 16) / 36), Math.floor((index - 16) / 6) % 6, (index - 16) % 6].map(i => CUBE[i]!))
}

/// From 1, the same, to 21, black on white. Counted as the accessibility guidelines of the web do.
export function contrast(a: string, b: string): number {
  const [one, other] = [a, b].map(hex => {
    const [red, green, blue] = channels(hex).map(value => value / 255 <= 0.03928 ? value / 255 / 12.92 : ((value / 255 + 0.055) / 1.055) ** 2.4)
    return 0.2126 * red! + 0.7152 * green! + 0.0722 * blue! + 0.05
  })
  return Math.max(one! / other!, other! / one!)
}

/// What the same guidelines ask of small text.
export const READABLE = 4.5
const STEP = 0.04

/// The color itself, or as little lighter or darker as it takes to be read on every one of these grounds.
export function readableOn(grounds: string[], color: Hex, shown: (hex: Hex) => string = hex => hex): Hex {
  const end = isDark(grounds[0]!) ? '#ffffff' : '#000000'
  for (let share = 0; share < 1; share += STEP) {
    const own = mix(color, end, share)
    if (grounds.every(ground => contrast(shown(own), ground) >= READABLE)) return own
  }
  return end
}
