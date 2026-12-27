// One picked color becomes the set the new pages draw with, light and dark, and
// stays readable. `system/` in the design folder does the same for its previews.

export type Pair = [light: string, dark: string]

export const PRESETS = [
  ['blue', '#2b62c4'], ['indigo', '#5255bb'], ['purple', '#7a4ba6'], ['pink', '#b33a70'], ['red', '#b93a34'], ['ember', '#b4501f'],
  ['gold', '#8f6a10'], ['green', '#2b7848'], ['teal', '#1c727e'], ['sky', '#2a769f'], ['graphite', '#1a1b1e'],
] as const satisfies ReadonlyArray<readonly [string, string]>

/** Named like the design tokens they set. */
export type Picked = Record<'accent' | 'accent-soft' | 'fill' | 'accent-text' | 'on-fill' | 'alert' | 'series-2' | 'series-4' | 'series-5', Pair>

const TILE: Pair = ['#ffffff', '#1b1c1f']
const HOVER = '#f1f2f4'
const INK: Pair = ['#1a1b1e', '#ececef']
const RED: Pair = ['#c4262e', '#f07178']
const GRAY: Picked = {
  accent: INK, 'accent-soft': ['#d0d0d6', '#4a4a51'], fill: INK, 'accent-text': INK, 'on-fill': ['#ffffff', '#101012'], alert: RED,
  'series-2': ['#8a8a91', '#85858d'], 'series-4': ['#55555c', '#b4b4bb'], 'series-5': ['#a9a9b0', '#66666d'],
}
const ALARMS: Pair[] = [RED, ['#a8145a', '#f27db0'], ['#9a5600', '#eab04d'], ['#850d18', '#ffb3ab'], ['#6b0a4a', '#ffd84d'], INK]

const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v))
const rgb = (h: string) => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16) / 255)
const hex = (c: number[]) => '#' + c.map(v => Math.round(clamp(v, 0, 1) * 255).toString(16).padStart(2, '0')).join('')
const lin = (v: number) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)
const gam = (v: number) => (v <= 0.0031308 ? v * 12.92 : 1.055 * v ** (1 / 2.4) - 0.055)

function lab(h: string): number[] {
  const [r, g, b] = rgb(h).map(lin)
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b)
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b)
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b)
  return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s]
}

function lch(h: string): number[] {
  const [L, a, b] = lab(h)
  return [L, Math.hypot(a, b), Math.atan2(b, a)]
}

function raw(L: number, C: number, h: number): number[] {
  const a = C * Math.cos(h), b = C * Math.sin(h)
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3
  return [4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s, -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s, -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s]
}

// the strongest version of the color a screen can show
function make(L: number, C: number, h: number): string {
  let lo = 0, hi = C
  const fits = (c: number) => raw(L, c, h).every(v => v >= -0.0005 && v <= 1.0005)
  if (!fits(C)) {
    for (let i = 0; i < 18; i++) {
      const c = (lo + hi) / 2
      if (fits(c)) lo = c
      else hi = c
    }
    hi = lo
  }
  return hex(raw(L, hi, h).map(v => gam(Math.max(0, v))))
}

const lum = (h: string) => { const [r, g, b] = rgb(h).map(lin); return 0.2126 * r + 0.7152 * g + 0.0722 * b }

export function contrast(a: string, b: string): number {
  const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p)
  return (x + 0.05) / (y + 0.05)
}

function apart(a: string, b: string): number {
  const [x, y] = [lab(a), lab(b)]
  return Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2])
}

// how red-green color blind readers see a color (Machado 2009)
const EYES = [
  [0.152286, 1.052583, -0.204868, 0.114503, 0.786281, 0.099216, -0.003882, -0.048116, 1.051998],
  [0.367322, 0.860646, -0.227968, 0.280085, 0.672501, 0.047413, -0.01182, 0.04294, 0.968881],
]

function seen(h: string, e: number[]): string {
  const c = rgb(h).map(lin)
  return hex([0, 3, 6].map(i => gam(clamp(e[i] * c[0] + e[i + 1] * c[1] + e[i + 2] * c[2], 0, 1))))
}

const clear = (a: string, b: string) => apart(a, b) >= 0.155 && EYES.every(e => apart(seen(a, e), seen(b, e)) >= 0.1)

function until(L: number, C: number, h: number, step: number, ok: (c: string) => boolean): [string, number] {
  let c = make(L, C, h)
  while (!ok(c) && L > 0.1 && L < 0.97) c = make((L += step), C, h)
  return [c, L]
}

/** `moved` is true when the light color had to change to stay readable. */
export function derive(pick: string): { colors: Picked; moved: boolean } {
  const [L, C0, h] = lch(pick)
  if (C0 < 0.025) return { colors: GRAY, moved: !(INK as string[]).includes(pick.toLowerCase()) }
  const C = Math.max(C0, 0.07)
  const L0 = clamp(L, 0.5, 0.7)
  const readable = C === C0 && L0 === L && contrast(pick, TILE[0]) >= 3.1
  const [light, Ll] = readable ? [pick.toLowerCase(), L] : until(L0, C, h, -0.01, c => contrast(c, TILE[0]) >= 3.1)
  const [fill] = contrast(light, '#ffffff') >= 4.5 ? [light] : until(Ll, C, h, -0.01, c => contrast(c, '#ffffff') >= 4.5)
  const [text] = contrast(fill, HOVER) >= 4.5 ? [fill] : until(lch(fill)[0], C, h, -0.01, c => contrast(c, HOVER) >= 4.5)
  const [dark, Ld] = until(clamp(Ll + 0.16, 0.68, 0.75), Math.min(C, 0.14), h, 0.01, c => contrast(c, TILE[1]) >= 4.6)
  const [darkFill] = until(Math.min(Ld, 0.57), C, h, -0.01, c => contrast(c, '#ffffff') >= 4.5)
  const alarm = (mode: 0 | 1, accent: string) => (ALARMS.find(x => clear(x[mode], accent)) ?? INK)[mode]
  return {
    colors: {
      accent: [light, dark],
      'accent-soft': [make(0.7, clamp(C * 0.5, 0.04, 0.1), h), make(0.52, clamp(C * 0.6, 0.04, 0.1), h)],
      fill: [fill, darkFill],
      'accent-text': [text, dark],
      'on-fill': ['#ffffff', '#ffffff'],
      alert: [alarm(0, light), alarm(1, dark)],
      'series-2': [make(0.32, clamp(C * 0.5, 0.03, 0.08), h), make(0.87, 0.05, h)],
      'series-4': ['#7d8089', '#9a9ca5'],
      'series-5': ['#c4c6cc', '#54565e'],
    },
    moved: light !== pick.toLowerCase(),
  }
}

// The picker works in hue, strength and brightness, which is what people expect to drag.

export type Hsv = [hue: number, strength: number, brightness: number]

export function toHsv(color: string): Hsv {
  const [r, g, b] = rgb(color)
  const v = Math.max(r, g, b), d = v - Math.min(r, g, b)
  const hue = !d ? 0 : 60 * ((v === r ? (g - b) / d + 6 : v === g ? (b - r) / d + 2 : (r - g) / d + 4) % 6)
  return [hue, v ? d / v : 0, v]
}

export function fromHsv([h, s, v]: Hsv): string {
  return hex([5, 3, 1].map(n => {
    const k = (n + h / 60) % 6
    return v - v * s * Math.max(0, Math.min(k, 4 - k, 1))
  }))
}

/** "#2b62c4", "2b62c4" or "26c", else null. */
export function readHex(text: string): string | null {
  const m = text.trim().replace(/^#/, '').toLowerCase()
  if (/^[0-9a-f]{6}$/.test(m)) return `#${m}`
  return /^[0-9a-f]{3}$/.test(m) ? `#${[...m].map(c => c + c).join('')}` : null
}
