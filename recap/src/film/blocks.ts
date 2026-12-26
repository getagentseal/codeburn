import type { Canvas2D, FactName, Format, Recap, Timetable } from '../types.js'
import { hundred, months, rise, team } from './charts.js'
import { TAU, clamp, css, easeInOut, easeOut, between, mix, pop, ramp } from './math.js'
import { bands, dot, fitSize, logo, say, tag, textWidth, titleSize } from './paint.js'
import { factsOf, onCard, startOf } from './timetable.js'
import { brief, under } from './words.js'

/** Every place is written twice: while the block fills the picture, and in its slot on the card. */
type Places = [full: number[], slot: number[]]
interface BlockLayout {
  /** Where the block comes from when the card is put together. */
  from: [x: number, y: number]
  value: Places
  lines: Places
  chart: Places
  label: Places
  logo: Places
  name: Places
  days: Places
  names: Places
  shape: number
  /** The chart goes from edge to edge. All others stay on the right when the slot is wider than planned. */
  isWhole: boolean
}
interface Layout {
  top: number
  blocks: Record<FactName, Partial<BlockLayout> & Pick<BlockLayout, 'from' | 'chart'>>
  /** The rows of the card from top to bottom, each with the widths of its blocks. */
  grid: [height: number, row: Partial<Record<FactName, number>>][]
  /** A column beside all rows. */
  side: Partial<Record<FactName, number>>
  intro: { title: [x: number, y: number, size: number]; step: number; bars: [left: number, width: number, height: number] }
  tag: [x: number, y: number, size: number, ink: string]
}
type Rect = [x: number, y: number, w: number, h: number]
interface Block {
  c: Canvas2D
  f: Recap
  T: Timetable
  /** Seconds since the block came in. */
  p: number
  w: number
  h: number
  ink: string
  place: BlockLayout
  /** The place between the full picture and the slot. */
  at: (places: Places) => number[]
}

const LAYOUT: Record<'wide' | 'tall', (format: Format) => Layout> = {
  wide: () => ({
    top: 0,
    blocks: {
      model: {
        from: [0, 1],
        logo: [[112, 100, 68], [50, 55, 38]],
        label: [[196, 152, 52], [98, 84, 30]],
        name: [[100, 410, 320, 1400], [46, 218, 150, 410]],
        days: [[116, 530, 76], [50, 288, 38]],
        chart: [[0, 590, 1600], [0, 360, 500]],
        names: [[34], [27]],
      },
      tools: {
        from: [0, -1],
        value: [[104, 470, 470, 560], [38, 176, 160, 220]],
        lines: [[118, 620, 92], [42, 236, 34]],
        chart: [[700, 850, 850, 560, 70, 34], [268, 282, 318, 140, 30, 18]],
      },
      main: {
        from: [0, -1],
        value: [[100, 330, 200, 700], [34, 84, 62, 430]],
        lines: [[110, 450, 80, 720], [36, 126, 29, 440]],
        chart: [[860, 70, 680, 760], [28, 176, 444, 112]],
      },
      growth: {
        from: [1, 0],
        value: [[104, 470, 470, 680], [32, 156, 138, 180]],
        lines: [[118, 620, 84, 700], [36, 212, 24, 196]],
        chart: [[840, 100, 690, 720], [240, 44, 138, 226]],
      },
      first: {
        from: [1, 0],
        value: [[104, 470, 420, 760], [32, 140, 112, 180]],
        lines: [[118, 620, 92], [36, 200, 31]],
        chart: [[920, 130, 620, 640], [204, 48, 108, 108]],
      },
      boss: {
        from: [0, 1],
        value: [[100, 330, 270, 700], [32, 100, 84, 180]],
        lines: [[112, 460, 62, 720], [34, 158, 28, 350]],
        chart: [[860, 190, 660, 520], [216, 44, 164, 80]],
      },
      helpers: {
        from: [0, -1],
        value: [[104, 470, 470, 780], [32, 156, 138, 185]],
        lines: [[118, 620, 92], [36, 216, 34]],
        chart: [[930, 120, 540, 690], [226, 52, 84, 112]],
        shape: 0.72,
      },
      round: {
        from: [1, 0],
        value: [[104, 470, 470, 720], [32, 156, 138, 150]],
        lines: [[118, 620, 92], [36, 216, 34]],
        chart: [[1180, 450, 330], [258, 106, 72]],
      },
      word: {
        from: [1, 0],
        value: [[100, 330, 290, 1400], [30, 104, 88, 320]],
        lines: [[112, 470, 104], [34, 151, 31]],
        chart: [[330], [104]],
        isWhole: true,
      },
      merged: {
        from: [0, 1],
        value: [[104, 470, 470, 760], [34, 156, 138, 245]],
        lines: [[118, 620, 92], [38, 216, 34]],
        chart: [[800, 800, 750], [290, 310, 236]],
        label: [[46], [28]],
      },
      days: {
        from: [0, 1],
        value: [[104, 470, 400, 780], [34, 140, 108, 205]],
        lines: [[118, 620, 92], [38, 198, 33]],
        chart: [[900, 140, 620, 640], [246, 58, 176, 200]],
        shape: 1,
      },
    },
    grid: [
      [300, { tools: 600, main: 500 }],
      [300, { helpers: 330, round: 340, word: 370, first: 330, growth: 400 }],
      [300, { merged: 600, boss: 400, days: 500 }],
    ],
    side: { model: 500 },
    intro: { title: [100, 440, 210], step: 200, bars: [1000, 120, 742] },
    tag: [52, 866, 21, '#3b1400'],
  }),
  tall: ({ H, top }) => {
    const value = [60, top + 330, 330, 780]
    const lines = [66, top + 432, 70]
    const low = H - top - 920 // the last row goes on to the edge of the picture
    return {
      top,
      blocks: {
        model: {
          from: [0, -1],
          logo: [[60, top + 40, 64], [46, top + 36, 40]],
          label: [[142, top + 88, 46], [98, top + 66, 30]],
          name: [[54, top + 300, 230, 790], [42, top + 174, 120, 440]],
          days: [[66, top + 400, 66], [48, top + 228, 32]],
          chart: [[0, top + 520, 900], [510, 0, 390]],
          names: [[32], [25]],
        },
        tools: {
          from: [1, 0],
          value: [value, [34, 116, 110, 120]],
          lines: [lines, [38, 158, 24]],
          chart: [[60, top + 1085, 780, 380, 64, 30], [184, 194, 252, 90, 24, 16]],
        },
        main: {
          from: [1, 0],
          value: [[54, top + 230, 170, 790], [34, 92, 62, 330]],
          lines: [[62, top + 330, 66, 780], [38, 136, 29, 340]],
          chart: [[60, top + 480, 780, 600], [390, 20, 490, 172]],
        },
        growth: {
          from: [1, 0],
          value: [value, [34, 116, 110, 180]],
          lines: [[...lines, 780], [38, 154, 25, 206]],
          chart: [[60, top + 580, 780, 500], [256, 34, 172, 156]],
        },
        first: {
          from: [1, 0],
          value: [value, [34, 112, 96, 200]],
          lines: [lines, [38, 156, 28]],
          chart: [[150, top + 580, 600, 500], [262, 36, 150, 150]],
        },
        boss: {
          from: [1, 0],
          value: [[54, top + 270, 230, 790], [32, 88, 76, 210]],
          lines: [[64, top + 372, 58, 780], [36, 140, 26, 390]],
          chart: [[60, top + 560, 780, 500], [262, 34, 164, 76]],
        },
        helpers: {
          from: [-1, 0],
          value: [value, [34, 116, 110, 180]],
          lines: [lines, [38, 158, 29]],
          chart: [[60, top + 580, 780, 500], [236, 32, 186, 150]],
          shape: 1.5,
        },
        round: {
          from: [1, 0],
          value: [value, [34, 116, 110, 200]],
          lines: [lines, [38, 158, 29]],
          chart: [[450, top + 830, 260], [342, 107, 80]],
        },
        word: {
          from: [-1, 0],
          value: [[54, top + 270, 230, 790], [32, 88, 80, 380]],
          lines: [[64, top + 372, 72], [36, 130, 29]],
          chart: [[H - top - 520], [66]],
          isWhole: true,
        },
        days: {
          from: [1, 0],
          value: [value, [34, 112, 104, 190]],
          lines: [lines, [38, 154, 28]],
          chart: [[60, top + 580, 780, 540], [242, 42, 180, 155]],
          shape: 1.5,
        },
        merged: {
          from: [0, 1],
          value: [value, [34, 112, 104, 180]],
          lines: [lines, [38, 154, 28]],
          chart: [[60, 780, H - top - 610], [234, 190, low - 30]],
          label: [[40], [24]],
        },
      },
      grid: [
        [top + 300, { model: 900 }],
        [210, { main: 900 }],
        [205, { tools: 450, helpers: 450, round: 450 }],
        [205, { word: 450, growth: 450, first: 450 }],
        [205, { days: 450, boss: 450, merged: 450 }],
      ],
      side: {},
      intro: { title: [54, top + 180, 176], step: 170, bars: [0, 180, H - top - 460] },
      tag: [48, top + 274, 25, '#b9aef0'],
    }
  },
}

/** The value of a fact, large, and what it means in two small lines. */
function words(b: Block, name: FactName, value = brief(b.f, name)[0]) {
  const { c, f, p, at, ink, place } = b
  const [line1, line2] = under(f, name)
  const [x, y, size, room] = at(place.value)
  const [lx, ly, planned, width] = at(place.lines)
  const lsize = Math.min(...[line1, line2].map(line => fitSize(c, line, planned, width, 600, -0.025)))
  const line = { weight: 600, spacing: -0.025, ink }
  say(c, value, x, y, fitSize(c, value, size, room, 800), { weight: 800, ink, p: p - 0.1 })
  say(c, line1, lx, ly, lsize, { ...line, p: p - 0.35 })
  if (line2) say(c, line2, lx, ly + lsize * 1.08, lsize, { ...line, p: p - 0.45 })
}

function model({ c, f, p, h, at, place }: Block) {
  const [hx, hy, hsize] = at(place.label)
  const [nx, ny, nsize, room] = at(place.name)
  const [dx, dy, dsize] = at(place.days)
  const [lx, ly, lsize] = at(place.logo)
  const [cx, cy, cw] = at(place.chart)
  bands(c, f, cx, cy, cw, h - cy, p - 0.25, at(place.names)[0])
  if (f.modelLogo) logo(c, f, f.modelLogo, lx, ly, lsize, 'dark', pop(p / 0.4))
  const { mainModel, onDays } = f.language.film
  const left = f.modelLogo ? hx : lx
  say(c, mainModel, left, hy, fitSize(c, mainModel, hsize, nx + room - left, 500, -0.01), { weight: 500, spacing: -0.01, ink: '#b9aef0', p })
  say(c, f.model, nx, ny, fitSize(c, f.model, nsize, room, 800, -0.06), { weight: 800, spacing: -0.06, ink: '#fff', p: p - 0.1 })
  if (f.modelDays) say(c, onDays(f.modelDays), dx, dy, dsize, { weight: 600, spacing: -0.025, ink: '#ff8a42', p: p - 0.4 })
}

function main(b: Block) {
  const { c, f, p, at, place, ink } = b
  const [x, y, w, h] = at(place.chart)
  words(b, 'main')
  months(c, f, { x, y, w, h }, p - 0.4, ink)
}

function growth(b: Block) {
  const { c, f, p, at, place, ink } = b
  const [x, y, w, h] = at(place.chart)
  words(b, 'growth')
  rise(c, f, { x, y, w, h }, p - 0.4, ['#0a7f72', ink], ink)
}

function first(b: Block) {
  const { c, f, p, at, place, ink } = b
  const [x, y, w, h] = at(place.chart)
  words(b, 'first')
  hundred(c, f, { x, y, w, h }, p - 0.4, ['#a5cf3a', ink])
}

function boss(b: Block) {
  const { c, f, p, at, place } = b
  const [x, y, w, h] = at(place.chart)
  words(b, 'boss')
  team(c, f, { x, y, w, h }, p - 0.4, ['#ffd02e', '#ffffff', '#2a0a66'])
}

function tools(b: Block) {
  const { c, f, T, p, at, place } = b
  const [X, bottom, width, height, size, label] = at(place.chart)
  const list = f.tools.top
  const step = width / list.length
  words(b, 'tools')
  list.forEach(([id, , days], i) => {
    const q = p - 0.3 - i * T.sixteenth
    if (q <= 0) return
    const x = X + i * step + (step - size) / 2
    const top = bottom - ((height * days) / list[0][2]) * easeOut(q / 0.7)
    c.fillStyle = '#5b3df5'
    c.fillRect(x, top, size, bottom - top)
    logo(c, f, id, x, top - size - 10, size, 'light', pop(q / 0.4))
    const look = { weight: 650, spacing: -0.02, ink: '#1b1147', opacity: easeOut((q - 0.3) / 0.4) }
    say(c, String(days), x + size / 2, top - size - 22, Math.min(label, step / 2), { ...look, align: 'center' })
  })
}

function helpers(b: Block) {
  const { c, f, p, at, place } = b
  const [X, Y, width, height] = at(place.chart)
  const columns = Math.ceil(Math.sqrt(f.helpers * place.shape))
  const cell = Math.min(width / columns, height / Math.ceil(f.helpers / columns))
  words(b, 'helpers')
  c.fillStyle = '#ffd02e'
  for (let i = 0; i < f.helpers; i++) {
    const e = pop((p - 0.3 - i * Math.min(0.045, 1.2 / f.helpers)) / 0.4)
    if (e > 0) dot(c, X + ((i % columns) + 0.5) * cell, Y + (Math.floor(i / columns) + 0.5) * cell, cell * 0.37 * e)
  }
}

function round(b: Block) {
  const { c, f, p, at, place } = b
  const [X, Y, radius] = at(place.chart)
  const most = Math.max(1, ...f.hours)
  words(b, 'round')
  c.strokeStyle = '#15131a'
  c.lineCap = 'round'
  c.lineWidth = radius * 0.07
  f.hours.forEach((steps, i) => {
    const e = easeOut((p - 0.3 - i * 0.045) / 0.45)
    if (e <= 0) return
    const [sin, cos] = [Math.sin((i / 24) * TAU), Math.cos((i / 24) * TAU)]
    const from = radius * 0.37
    const to = from + radius * (0.16 + 0.47 * clamp((steps / most - 0.5) / 0.5)) * e
    c.beginPath()
    c.moveTo(X + sin * from, Y - cos * from)
    c.lineTo(X + sin * to, Y - cos * to)
    c.stroke()
  })
}

function word({ c, f, p, w, h, T, at, place }: Block) {
  const [height] = at(place.chart)
  const [x, y, size, room] = at(place.value)
  const steps = f.word?.half ?? []
  const most = Math.max(1, ...steps)
  const step = w / steps.length
  c.fillStyle = '#ffd9b0'
  steps.forEach((v, i) => {
    const bar = ((height * v) / most) * easeOut((p - 0.75 - i * T.halfHour) / 0.45)
    if (bar > 0) c.fillRect(i * step, h - bar, step * 0.82, bar + 1)
  })
  const { oneWord, stepsFollowed } = f.language.film
  say(c, oneWord, x, y, fitSize(c, oneWord, size, room, 800), { weight: 800, ink: '#fff', p: p - 0.1 })
  const [lx, ly, lsize] = at(place.lines)
  const followed = stepsFollowed(f.oneWord)
  say(c, followed, lx, ly, fitSize(c, followed, lsize, w - lx - 12, 600, -0.03), { weight: 600, spacing: -0.03, ink: '#fff', p: p - 0.5 })
}

function merged(b: Block) {
  const { c, f, p, h, at, place } = b
  const [X, width, height] = at(place.chart)
  const days = f.mergeDays
  const most = Math.max(...days)
  const step = width / days.length
  days.forEach((v, i) => {
    const e = easeOut((p - 0.25 - (i / days.length) * 1.1) / 0.5)
    if (!v || e <= 0) return
    const bar = ((height * v) / most) * e
    c.fillStyle = v === most ? '#ffd02e' : '#5fe3a4'
    c.fillRect(X + i * step, h - bar, step * 0.8, bar + 1)
  })
  if (most >= 5) {
    const [size] = at(place.label)
    const text = f.language.film.inOneDay(most)
    const wide = textWidth(c, text, size, 600, -0.025)
    const best = days.indexOf(most)
    const [left, right] = [X + best * step, X + (best + 0.8) * step]
    const before = left - X > X + width - right
    const from = before ? left - size * 0.5 - wide : right + size * 0.5
    const fits = from >= X && from + wide <= X + width
    const isInTheWay = (v: number, i: number) =>
      i !== best && X + (i + 1) * step > from && X + i * step < from + wide && (v / most) * height > height - size * 1.2
    const free = !days.some(isInTheWay)
    const x = fits && free ? from : clamp((left + right - wide) / 2, X, X + width - wide - size * 0.5)
    const y = h - height + size * (fits && free ? 0.85 : -0.35)
    say(c, text, x, y, size, { weight: 600, spacing: -0.025, ink: '#ffd02e', p: p - 1.5 })
  }
  words(b, 'merged')
}

function days(b: Block) {
  const { c, f, p, at, place } = b
  const [X, Y, width, height] = at(place.chart)
  const n = f.all.length
  const columns = Math.ceil(Math.sqrt(n * place.shape))
  const cell = Math.min(width / columns, height / Math.ceil(n / columns))
  const reached = between(p, 0.3, 3) * (n + 6)
  const inks = f.once('dayDots', () =>
    f.all.map(([, steps], i) => {
      const inStreak = i - n + f.streak
      if (!steps) return '#ff9dc3'
      return inStreak >= 0 ? css(ramp(['#ff6fa3', '#e0004f'], inStreak / f.streak)) : '#fff'
    }),
  )
  for (let i = 0; i < n; i++) {
    const e = pop((reached - i) / 7)
    if (e <= 0) break
    c.fillStyle = inks[i]
    dot(c, X + ((i % columns) + 0.5) * cell, Y + (Math.floor(i / columns) + 0.5) * cell, cell * 0.4 * e * (f.all[i][1] ? 1 : 0.45))
  }
  words(b, 'days', f.language.number(f.days))
}

const NOWHERE: Omit<BlockLayout, 'from' | 'chart'> = {
  value: [[], []],
  lines: [[], []],
  label: [[], []],
  logo: [[], []],
  name: [[], []],
  days: [[], []],
  names: [[], []],
  shape: 1,
  isWhole: false,
}
const BLOCKS: Record<FactName, { paint: (b: Block) => void; bg: string; ink: string }> = {
  model: { paint: model, bg: '#1c1633', ink: '#fff' },
  tools: { paint: tools, bg: '#cdbfff', ink: '#1b1147' },
  main: { paint: main, bg: '#d5ecff', ink: '#0b2340' },
  growth: { paint: growth, bg: '#12b5a2', ink: '#04211e' },
  first: { paint: first, bg: '#c8f35a', ink: '#1d2b00' },
  boss: { paint: boss, bg: '#6a2be2', ink: '#fff' },
  helpers: { paint: helpers, bg: '#2b50ff', ink: '#fff' },
  round: { paint: round, bg: '#ffd02e', ink: '#15131a' },
  word: { paint: word, bg: '#f4482a', ink: '#fff' },
  merged: { paint: merged, bg: '#0e6b4c', ink: '#c9ffdf' },
  days: { paint: days, bg: '#ffb3d1', ink: '#4d0a28' },
}

function intro(c: Canvas2D, f: Recap, t: number, { title: [x, y, size], step, bars: [left, wide, highest] }: Layout['intro'], H: number) {
  const p = t - 0.15
  ;['#2b50ff', '#ffd02e', '#0e8a5c', '#ffb3d1', '#ff6b1a'].forEach((color, i) => {
    const height = ((230 + 128 * i) / 742) * highest * easeOut((p - 0.1 - i * 0.08) / 0.9)
    c.fillStyle = color
    c.fillRect(left + i * wide, H - height, wide + 0.6, height)
  })
  const { withAI } = f.language.film
  say(c, f.title, x, y, titleSize(c, f.title, size), { weight: 800, ink: '#fff', p })
  say(c, withAI, x, y + step, titleSize(c, withAI, size), { weight: 800, ink: '#ffd02e', p: p - 0.25 })
}

interface Slot {
  slot: Rect
  /** How much bigger than planned the slot became. Its words and chart grow with it. */
  scale: number
  /** The width that is left over after that. */
  free: number
}
type Slots = Partial<Record<FactName, Slot>>

/**
 * The slots of the blocks this person has. Where one is missing the others grow, so there are never holes.
 * The first row starts at `above`, the last one ends at `bottom` and goes on to the edge of the picture.
 */
function fillSlots({ grid, side }: Layout, shown: FactName[], W: number, height: number, above: number, bottom: number) {
  const slots: Slots = {}
  const widthsOf = (row: Partial<Record<FactName, number>>) => (Object.entries(row) as [FactName, number][]).filter(([name]) => shown.includes(name))
  const H = bottom - above
  const put = (name: FactName, slot: Rect, w: number, h: number) => {
    const scale = Math.min(slot[2] / w, slot[3] / h)
    slots[name] = { slot, scale, free: slot[2] - w * scale }
  }
  const rows = grid.map(([height, row]) => ({ height, row: widthsOf(row) })).filter(({ row }) => row.length)
  const sum = (list: number[]) => list.reduce((a, b) => a + b, 0)
  let left = 0
  for (const [name, width] of widthsOf(side)) {
    left = rows.length ? width : W
    put(name, [0, above, left, H], width, H)
  }
  let y = above
  const planned = sum(rows.map(({ height }) => height))
  for (const { height, row } of rows) {
    const h = (H * height) / planned
    let x = left
    for (const [name, width] of row) {
      const w = ((W - left) * width) / sum(row.map(([, width]) => width))
      put(name, [x, y, w, h], width, height)
      x += w
    }
    y += h
  }
  for (const { slot } of Object.values(slots)) if (slot[1] + slot[3] > bottom - 1) slot[3] = height - slot[1]
  return slots
}

/** Each fact fills the picture, then all of them fall into place on the card. */
export function blocks(c: Canvas2D, f: Recap, T: Timetable, t: number, format: Format) {
  const { W, H, tall } = format
  const facts = factsOf(T)
  const shown = onCard(T)
  const last = facts[facts.length - 1]
  const alone = facts.length === 1 // the only fact keeps the whole picture
  // The line about CodeBurn sits on the model. Without a model a strip stays free for it.
  const strip = alone || shown.includes('model') ? 0 : 60
  const { layout, slots } = f.once('blocks ' + format.key, () => {
    const layout = LAYOUT[tall ? 'tall' : 'wide'](format)
    if (!tall) return { layout, slots: fillSlots(layout, shown, W, H - strip, 0, H - strip) }
    const bottom = alone ? H : layout.top + 1125 // nothing to read stands behind the buttons of Instagram
    return { layout, slots: fillSlots(layout, shown, W, H, strip && layout.top + strip, bottom) }
  })
  const slotOf = (name: FactName): Slot => slots[name] ?? { slot: [0, 0, W, H], scale: 1, free: 0 }
  const end = T.end[0]

  // small: 0 = the block fills the picture, 1 = it sits in its slot
  const paint = (name: FactName, [x, y, w, h]: Rect, small: number, p: number) => {
    const { slot, scale, free } = slotOf(name)
    const place = { ...NOWHERE, ...layout.blocks[name] }
    const [full, [x0, ...rest]] = place.chart
    if (!place.isWhole) place.chart = [full, [x0 + free / scale, ...rest]]
    // the small lines end at the chart, or at the edge when the chart is below them
    const [fullLines, slotLines] = place.lines
    if (fullLines.length === 3) {
      const roomAt = ([x]: number[], [chart]: number[], width: number) => (chart > x + 80 ? chart : width) - x - 12
      place.lines = [[...fullLines, tall ? W - 2 * fullLines[0] : roomAt(fullLines, full, W)], [...slotLines, roomAt(slotLines, place.chart[1], slot[2] / scale)]]
    }
    const at = ([full, slot]: Places) => full.map((v, i) => mix(v, slot[i] * scale, small))
    c.save()
    c.beginPath()
    c.rect(x, y, w + 0.6, h + 0.6)
    c.clip()
    c.fillStyle = BLOCKS[name].bg
    c.fillRect(x, y, w + 1, h + 1)
    c.translate(x, y)
    BLOCKS[name].paint({ c, f, T, p, w, h, at, ink: BLOCKS[name].ink, place })
    c.restore()
  }

  c.fillStyle = BLOCKS.model.bg
  c.fillRect(0, 0, W, H)
  if (t < T.days[0] + 0.5) intro(c, f, t, layout.intro, H)
  if (t <= end - 0.15) {
    const side = (i: number) => (i % 2 ? [0, 1] : [1, 0]) // from the right and from below in turn
    facts.forEach((name, i) => {
      const e = easeInOut((t - startOf(T, name) + 0.35) / 0.75)
      const next = facts[i + 1]
      const gone = next ? easeInOut((t - startOf(T, next) + 0.35) / 0.75) : 0
      if (e <= 0 || gone >= 1) return
      const [a, b] = [side(i), side(i + 1)]
      const place: Rect = [a[0] * W * (1 - e) - b[0] * W * 0.3 * gone, a[1] * H * (1 - e) - b[1] * H * 0.3 * gone, W, H]
      paint(name, place, 0, t - startOf(T, name))
    })
    return
  }
  const shrink = easeInOut((t - end + 0.15) / 1.1)
  const [sx, sy, sw, sh] = slotOf(last).slot
  paint(last, [mix(0, sx, shrink), mix(0, sy, shrink), mix(W, sw, shrink), mix(H, sh, shrink)], alone ? 0 : shrink, 9)
  ;(Object.keys(BLOCKS) as FactName[])
    .filter(name => name !== last && shown.includes(name))
    .forEach((name, i) => {
      const { slot } = slotOf(name)
      const { from } = layout.blocks[name]
      const away = 1 - easeInOut(t - end + 0.05 - i * 0.07)
      paint(name, [slot[0] + from[0] * away * W, slot[1] + from[1] * away * H, slot[2], slot[3]], 1, 9)
    })
  const [x, y, size, ink] = layout.tag
  if (alone) return tag(c, f, tall ? 66 : 118, H - 50 - (tall ? H - 1125 - layout.top : 0), BLOCKS[last].ink, t - end - 1.3, { size })
  if (strip) tag(c, f, x, tall ? layout.top + 40 : H - 22, '#b9aef0', t - end - 1.3, { size })
  else tag(c, f, x, y, ink, t - end - 1.3, { size })
}
