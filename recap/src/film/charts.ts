import type { Canvas2D, Recap } from '../types.js'
import { clamp, easeInOut, easeOut, pop } from './math.js'
import { addBox, box, fitSize, logo, say } from './paint.js'

export interface Area {
  x: number
  y: number
  w: number
  h: number
}

/** A logo for each month: the tool that was used most. All cells have the same size, as large as they fit. */
export function months(c: Canvas2D, f: Recap, { x, y, w, h }: Area, p: number, ink: string, most = 260) {
  const n = f.months.length
  const cellIn = (columns: number) => Math.min(w / columns, h / Math.ceil(n / columns) / 1.12)
  const columns = f.months.reduce((best, _, i) => (cellIn(i + 1) > cellIn(best) ? i + 1 : best), 1)
  const cell = Math.min(most, cellIn(columns))
  const named = cell * 0.17 >= 12 // smaller names cannot be read, so the logos get their room
  const side = cell * (named ? 0.64 : 0.8)
  const left = x + (w - columns * cell) / 2
  const above = y + (h - Math.ceil(n / columns) * cell * 1.12) / 2
  f.months.forEach(({ name, tool }, i) => {
    const q = p - i * 0.09
    const [cx, top] = [left + ((i % columns) + 0.5) * cell, above + Math.floor(i / columns) * cell * 1.12]
    logo(c, f, tool, cx - side / 2, top + cell * 0.08, side, 'light', pop(q / 0.4))
    if (named) say(c, name.slice(0, 3), cx, top + cell * 0.98, cell * 0.17, { weight: 650, spacing: -0.02, ink, align: 'center', opacity: easeOut((q - 0.15) / 0.4) })
  })
}

/** The steps on a usual day, month by month. The two that are compared stand out. */
export function rise(c: Canvas2D, f: Recap, { x, y, w, h }: Area, p: number, [soft, strong]: [soft: string, strong: string], names = '') {
  const { months } = f.growth!
  const highest = Math.max(...months.map(({ steps }) => steps))
  const step = w / months.length
  const size = names ? Math.min(step * 0.3, h * 0.07) : 0
  const room = h - size * 1.6
  months.forEach(({ name, steps }, i) => {
    const up = room * (steps / highest) * easeOut((p - i * 0.09) / 0.6)
    c.fillStyle = i && i < months.length - 1 ? soft : strong
    box(c, x + (i + 0.09) * step, y + room - up, step * 0.82, up, step * 0.1)
    c.fill()
    if (names) say(c, name.slice(0, 3), x + (i + 0.5) * step, y + h - size * 0.2, size, { weight: 650, spacing: -0.02, ink: names, align: 'center', opacity: easeOut((p - i * 0.09) / 0.4) })
  })
}

/** Of 100 squares, as many are lit as edits were right. */
export function hundred(c: Canvas2D, f: Recap, { x, y, w, h }: Area, p: number, [off, on]: [off: string, on: string], columns = 10) {
  const rows = 100 / columns
  const cell = Math.min(w / columns, h / rows)
  const [left, top] = [x + (w - columns * cell) / 2, y + (h - rows * cell) / 2]
  const lit = Math.round(f.right * easeInOut(p / 1.3))
  for (const [color, from, to] of [[on, 0, lit], [off, lit, 100]] as const) {
    c.fillStyle = color
    c.beginPath()
    for (let i = from; i < to; i++) addBox(c, left + (i % columns) * cell + cell * 0.08, top + Math.floor(i / columns) * cell + cell * 0.08, cell * 0.84, cell * 0.84, cell * 0.2)
    c.fill()
  }
}

/** The boss above, and a line down to each one who does the work. */
export function team(c: Canvas2D, f: Recap, { x, y, w, h }: Area, p: number, [line, paper, ink]: [line: string, paper: string, ink: string]) {
  const { talk, work } = f.boss!
  const names = work.split(' and ')
  const gap = w * 0.06
  const wide = Math.min((w - gap * (names.length - 1)) / names.length, w * 0.62)
  const high = Math.min(h * 0.3, wide * 0.5)
  const middle = x + w / 2
  const below = y + h - high
  const at = (i: number) => middle + (i - (names.length - 1) / 2) * (wide + gap)
  const down = easeInOut((p - 0.35) / 0.6)
  c.strokeStyle = line
  c.lineWidth = Math.max(2, high * 0.07)
  c.lineCap = 'round'
  if (down > 0) {
    c.beginPath()
    names.forEach((_, i) => {
      const [from, half] = [y + high, (below - y - high) / 2]
      c.moveTo(middle, from)
      c.bezierCurveTo(middle, from + half * down, at(i), from + half * down, middle + (at(i) - middle) * down, from + 2 * half * down)
    })
    c.stroke()
  }
  const plate = (name: string, cx: number, top: number, scale: number, ground: string, color: string) => {
    if (scale <= 0) return
    c.fillStyle = ground
    box(c, cx - (wide / 2) * scale, top + (high / 2) * (1 - scale), wide * scale, high * scale, high * 0.26)
    c.fill()
    const size = fitSize(c, name, high * 0.52, wide * 0.84, 750) * clamp(scale)
    say(c, name, cx, top + high / 2 + size * 0.35, size, { weight: 750, ink: color, align: 'center' })
  }
  plate(talk, middle, y, pop(p / 0.4), line, ink)
  names.forEach((name, i) => plate(name, at(i), below, pop((p - 0.8 - i * 0.12) / 0.4), paper, ink))
}
