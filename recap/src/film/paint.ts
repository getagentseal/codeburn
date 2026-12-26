import type { Canvas2D, Recap } from '../types.js'
import { FLAME } from './flame.js'
import { TAU, easeInOut, easeOut, mix, short } from './math.js'

let families = 'G'
/** The fonts for the letters that our own one does not have. */
export const useFonts = (more = '') => {
  families = more ? `G, ${more}` : 'G'
}
export const fontOf = (size: number, weight = 700) => `${weight} ${size}px ${families}`
/** Chinese, Japanese and Korean letters fill their whole squares: they are a little smaller here, and not as close together. */
const WIDE = /[\u1100-\u11ff\u2e80-\u9fff\uac00-\ud7af\uff00-\uffef]/
export const isWide = (text: string) => WIDE.test(text)
const setFont = (c: Canvas2D, text: string, size: number, weight?: number, spacing = -0.055) => {
  const wide = isWide(text)
  c.font = fontOf(wide ? 0.9 * size : size, weight)
  c.letterSpacing = spacing * size * (wide ? 0.3 : 1) + 'px'
}
export const textWidth = (c: Canvas2D, text: string, size: number, weight?: number, spacing?: number) => {
  setFont(c, text, size, weight, spacing)
  return c.measureText(text).width
}
/** The largest size, up to `size`, at which the text is not wider than `room`. */
export const fitSize = (c: Canvas2D, text: string, size: number, room: number, weight?: number, spacing?: number) =>
  Math.min(size, (size * room) / textWidth(c, text, size, weight, spacing))

/** The places of the first two lines are made for "My 2026"; another one may be a little wider. */
export const titleSize = (c: Canvas2D, line: string, size: number) => fitSize(c, line, size, 1.1 * textWidth(c, 'My 2026', size, 800), 800)

export interface Look {
  weight?: number
  spacing?: number
  ink?: string
  /** Seconds since the words began to rise. */
  p?: number
  /** 0 to 1 while the words go away. */
  leave?: number
  opacity?: number
  align?: 'left' | 'center' | 'right'
}

/** Words rise from behind an invisible line, one after the other. */
export function say(c: Canvas2D, text: string, x: number, y: number, size: number, look: Look = {}) {
  const { weight = 700, spacing = -0.055, ink = '#000', p = 9, leave = 0, opacity = 1, align = 'left' } = look
  if (p <= 0 || leave >= 1 || opacity <= 0) return
  setFont(c, text, size, weight, spacing)
  c.textAlign = 'left'
  c.textBaseline = 'alphabetic'
  const full = c.measureText(text).width
  if (align === 'center') x -= full / 2
  if (align === 'right') x -= full
  const alpha = c.globalAlpha
  c.globalAlpha = alpha * opacity
  c.fillStyle = ink
  if (p >= 1.6 && leave <= 0) c.fillText(text, x, y)
  else {
    const gap = c.measureText(' ').width
    const up = leave > 0 ? -easeInOut(leave) * size * 1.25 : 0
    c.save()
    c.beginPath()
    c.rect(x - size * 0.1, y - size, full + size * 0.3, size * 1.26)
    c.clip()
    text.split(' ').forEach((word, i) => {
      const e = easeOut((p - i * 0.07) / 0.6)
      if (e > 0) c.fillText(word, x, y + (1 - e) * size * 1.1 + up)
      x += c.measureText(word).width + gap
    })
    c.restore()
  }
  c.globalAlpha = alpha
}

/** Adds a box to the current path. Safari paints many small shapes far faster as one path than one by one. */
export function addBox(c: Canvas2D, x: number, y: number, w: number, h: number, radius: number) {
  if (w > 0 && h > 0) c.roundRect(x, y, w, h, Math.min(radius, w / 2, h / 2))
}
export function box(c: Canvas2D, x: number, y: number, w: number, h: number, radius: number) {
  c.beginPath()
  addBox(c, x, y, w, h, radius)
}
export function dot(c: Canvas2D, x: number, y: number, radius: number) {
  if (radius <= 0) return
  c.beginPath()
  c.arc(x, y, radius, 0, TAU)
  c.fill()
}

/** The only line about CodeBurn: the small flame and the command. */
export function tag(c: Canvas2D, f: Recap, x: number, y: number, ink: string, p: number, { right = false, size = 21 } = {}) {
  const opacity = easeOut(p / 0.5)
  if (opacity <= 0) return
  const text = 'npx codeburn recap'
  const scale = size / 21
  if (right) x -= textWidth(c, text, size, 600, -0.01) + 32 * scale
  c.save()
  c.globalAlpha *= opacity
  c.fillStyle = ink
  c.save()
  c.translate(x, y - 20 * scale)
  c.scale(0.0262 * scale, 0.0262 * scale)
  c.translate(-60, -40)
  c.fill(f.once('flame', () => new Path2D(FLAME)), 'evenodd')
  c.restore()
  setFont(c, text, size, 600, -0.01)
  c.textAlign = 'left'
  c.fillText(text, x + 32 * scale, y)
  c.restore()
}

/** A logo for what is behind it: free on a light or a dark ground, on a white tile where colours would clash. A tool without one gets its first letter. */
export function logo(c: Canvas2D, f: Recap, tool: string, x: number, y: number, size: number, ground: 'light' | 'dark' | 'tile', scale = 1) {
  if (scale <= 0) return
  const image = f.logos[tool]?.[ground === 'dark' ? 'dark' : 'light']
  c.save()
  c.translate(x + size / 2, y + size / 2)
  c.scale(scale, scale)
  if (ground === 'tile') {
    box(c, -size / 2, -size / 2, size, size, size * 0.25)
    c.fillStyle = '#fff'
    c.fill()
  }
  if (image?.naturalWidth) {
    const side = ground === 'tile' ? size * 0.74 : size
    c.imageSmoothingQuality = 'high'
    c.drawImage(image, -side / 2, -side / 2, side, side) // every logo file is square
  } else say(c, tool[0].toUpperCase(), 0, size * 0.21, size * 0.6, { ink: ground === 'dark' ? '#fff' : '#1a1b1e', align: 'center' })
  c.restore()
}

const BAND_COLORS = ['#ff6b1a', '#ffd02e', '#ff8fc0', '#ffb27a', '#35c49a', '#6f8dff', '#7fd6e8', '#c8f35a', '#e8845f', '#b58cff']
const OTHERS = 'Others'

/** One band per model, the most used one at the bottom, with its edges in each week (0 to 1). */
function modelBands(f: Recap) {
  const weeks = f.weeks.map(([, models]) => models)
  const totals = weeks.map(models => Object.values(models).reduce((a, b) => a + b, 0) || 1)
  const used = new Map<string, number>()
  for (const models of weeks) for (const [name, steps] of Object.entries(models)) if (steps > 0) used.set(name, (used.get(name) ?? 0) + steps)
  const names = [...used.keys()].filter(name => name !== OTHERS).sort((a, b) => used.get(b)! - used.get(a)!)
  if (used.has(OTHERS)) names.push(OTHERS)
  let upper = weeks.map(() => 0)
  return names.map((name, rank) => {
    const lower = upper
    upper = lower.map((v, i) => v + (weeks[i][name] || 0) / totals[i])
    return { name, color: name === OTHERS ? '#cfc6ff' : BAND_COLORS[rank % BAND_COLORS.length], lower, upper }
  })
}

const STEPS = 8
/** Points on the line that `curve` draws through these values, `x` and `v` from 0 to 1. */
function along(values: number[]) {
  const last = values.length - 1
  return Array.from({ length: last * STEPS + 1 }, (_, k) => {
    const i = Math.min(last - 1, Math.floor(k / STEPS))
    const t = k / STEPS - i
    return { x: (i + 1.5 * t * (1 - t) + t ** 3) / last, v: mix(values[i], values[i + 1], t * t * (3 - 2 * t)) }
  })
}
/** Where a name of this width has the most room inside a band, and how much. */
function roomiest(lower: number[], upper: number[], width: number) {
  const [floor, ceiling] = [along(lower), along(upper)]
  let best = { x: 0, v: 0, room: 0 }
  for (const { x } of floor) {
    if (x < width / 2 || x > 1 - width / 2) continue
    let [low, high] = [0, 1]
    floor.forEach((point, k) => {
      if (Math.abs(point.x - x) > width / 2) return
      low = Math.max(low, point.v)
      high = Math.min(high, ceiling[k].v)
    })
    if (high - low > best.room) best = { x, v: (low + high) / 2, room: high - low }
  }
  return best
}
function curve(c: Canvas2D, points: [x: number, y: number][], first = false) {
  points.forEach(([x, y], i) => {
    if (!i) {
      if (first) c.moveTo(x, y)
      else c.lineTo(x, y)
      return
    }
    const [px, py] = points[i - 1]
    const middle = (px + x) / 2
    c.bezierCurveTo(middle, py, middle, y, x, y)
  })
}
/** The share of each model, week by week. `nameSize` 0 leaves the names out, and so does a band without room for its name. */
export function bands(c: Canvas2D, f: Recap, x: number, y: number, w: number, h: number, p: number, nameSize = 0) {
  const all = f.once('bands', () => modelBands(f))
  const X = (i: number) => x + (w * i) / (f.weeks.length - 1)
  const Y = (v: number) => y + h * (1 - v)
  c.save()
  c.beginPath()
  c.rect(x, y, w * easeInOut(p / 1.5), h)
  c.clip()
  for (const { color, lower, upper } of all) {
    c.beginPath()
    curve(c, upper.map((v, i) => [X(i), Y(v) - 0.5] as [number, number]), true)
    curve(c, lower.map((v, i) => [X(i), Y(v) + 0.5] as [number, number]).reverse())
    c.closePath()
    c.fillStyle = color
    c.fill()
  }
  for (const { name, lower, upper } of nameSize ? all : []) {
    const label = name === OTHERS ? f.language.film.others : short(name, 22)
    const spot = roomiest(lower, upper, (textWidth(c, label, nameSize, 650, -0.02) + nameSize) / w)
    if (spot.room * h < nameSize * 1.4) continue
    say(c, label, x + w * spot.x, Y(spot.v) + nameSize * 0.35, nameSize, { weight: 650, spacing: -0.02, ink: '#2a1230', align: 'center', opacity: easeOut((p - 1.1) / 0.5) })
  }
  c.restore()
}
