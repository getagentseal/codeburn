export const TAU = Math.PI * 2
export const clamp = (x: number, lo = 0, hi = 1) => Math.min(hi, Math.max(lo, x))
export const mix = (a: number, b: number, share: number) => a + (b - a) * share
export const between = (t: number, from: number, to: number) => clamp((t - from) / (to - from))

export const easeOut = (x: number) => 1 - Math.pow(1 - clamp(x), 4)
export const easeInOut = (x: number) => {
  x = clamp(x)
  return x * x * x * (x * (6 * x - 15) + 10)
}
/** Shoots a little over its goal. */
export const pop = (x: number) => {
  x = clamp(x)
  return 1 + 2.2 * Math.pow(x - 1, 3) + 1.2 * Math.pow(x - 1, 2)
}

type Rgb = [red: number, green: number, blue: number]
export const rgb = (hex: string) => [1, 3, 5].map(i => parseInt(hex.slice(i, i + 2), 16)) as Rgb
export const css = (color: Rgb) => `rgb(${Math.round(color[0])},${Math.round(color[1])},${Math.round(color[2])})`
export const blend = (a: Rgb, b: Rgb, share: number): Rgb => [mix(a[0], b[0], share), mix(a[1], b[1], share), mix(a[2], b[2], share)]
export const ramp = (hexes: string[], share: number) => {
  const at = clamp(share, 0, 0.9999) * (hexes.length - 1)
  const i = Math.floor(at)
  return blend(rgb(hexes[i]), rgb(hexes[i + 1]), at - i)
}

const grouped = new Intl.NumberFormat('en-US')
export const number = (n: number) => grouped.format(n)
export const short = (text: string, most: number) => ([...text].length > most ? [...text].slice(0, most - 1).join('').trimEnd() + '…' : text)
/** 0 to 1, always the same for the same numbers. */
export const chance = (i: number, salt = 0) => {
  const x = Math.sin(i * 127.1 + salt * 311.7) * 43758.5453
  return x - Math.floor(x)
}
export const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']
/** Up to this many calendar days a recap is called "My 30 days", after that "My 2026". */
export const MONTH = 30
export const plural = (n: number, word: string) => (n === 1 ? word : word + 's')
