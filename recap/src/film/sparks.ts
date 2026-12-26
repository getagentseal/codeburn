import type { Canvas2D, FactName, Format, PartName, Recap, Timetable } from '../types.js'
import { TAU, chance, clamp, css, easeInOut, easeOut, mix, ramp } from './math.js'
import type { Area } from './charts.js'
import { fitSize, say, tag } from './paint.js'
import { onCard } from './timetable.js'
import { brief, heading, joined, pair, sentence, under } from './words.js'

interface Spark {
  x: number
  y: number
  r: number
  color: string
}
/** Where spark `i` is `p` seconds after the scene began. A spark without a place drifts as dust. */
type Place = (i: number, p: number) => Spark | undefined
interface Scene {
  at: number
  place: Place
  /** Everything flies apart at once instead of one after the other. */
  bursts?: boolean
}
interface Words {
  from: number
  to: number
  lines: [text: string, delay: number][]
}

const COUNT = 3000
const GROUND = '#0b090d'
const SILVER = ['#ffffff', '#d3cce0']
const FIRE = ['#fff0b8', '#ffc02e', '#ff7a1f', '#ff4418']
/** Seconds that a spark needs from one place to the next, and by how much the last one starts later. */
const FLIGHT = 0.6
const SPREAD = 0.35

/** Even dots, as far apart as needed to fill a shape with at most `most` of them, from left to right. */
function fill({ x, y, w, h }: Area, most: number, colorAt: (x: number, y: number) => string | undefined): Spark[] {
  const at = (gap: number) => {
    const list: Spark[] = []
    for (let row = 0; row * gap * 0.87 < h; row++) {
      for (let column = 0; column * gap < w; column++) {
        const [dx, dy] = [(column + (row % 2) / 2) * gap, row * gap * 0.87]
        const color = colorAt(dx, dy)
        if (color) list.push({ x: x + dx, y: y + dy, r: gap * 0.45, color })
      }
    }
    return list
  }
  let [low, high] = [2, 60]
  for (let round = 0; round < 11; round++) {
    const gap = (low + high) / 2
    if (at(gap).length > most) low = gap
    else high = gap
  }
  return at(high).sort((a, b) => a.x - b.x + (chance(a.y, a.x) - 0.5) * w * 0.12)
}

function pixels(w: number, h: number, paint: (c: Canvas2D) => void) {
  const canvas = Object.assign(document.createElement('canvas'), { width: Math.ceil(w), height: Math.ceil(h) })
  const c = canvas.getContext('2d', { willReadFrequently: true })!
  paint(c)
  const { data } = c.getImageData(0, 0, canvas.width, canvas.height)
  return (x: number, y: number) => {
    const i = 4 * (Math.min(canvas.height - 1, Math.floor(y)) * canvas.width + Math.min(canvas.width - 1, Math.floor(x)))
    return data[i + 3] > 127 ? ([data[i], data[i + 1], data[i + 2]] as [number, number, number]) : undefined
  }
}

/** Sparks that write a word or a number as large as it fits. */
function spell(text: string, area: Area, colors: string[], most = COUNT): Place {
  const isInk = pixels(area.w, area.h, c => {
    const size = fitSize(c, text, area.h * 1.3, area.w * 0.98, 800)
    say(c, text, 0, area.h / 2 + size * 0.36, size, { weight: 800 })
  })
  const list = fill(area, most, (x, y) => (isInk(x, y) ? css(ramp(colors, y / area.h)) : undefined))
  return i => list[i]
}

/** Tools as their logos, all together one swarm. */
function logos(f: Recap, tools: string[], { x, y, w, h }: Area): Place {
  const cellIn = (rows: number) => Math.min(w / Math.ceil(tools.length / rows), h / rows)
  const rows = [1, 2, 3].reduce((best, rows) => (cellIn(rows) > cellIn(best) ? rows : best))
  const columns = Math.ceil(tools.length / rows)
  const cell = cellIn(rows)
  const side = cell * 0.7
  const list = tools.flatMap((id, i) => {
    const image = f.logos[id]?.dark
    const colorAt = pixels(side, side, c => {
      if (image?.naturalWidth) c.drawImage(image, 0, 0, side, side)
      else say(c, id[0].toUpperCase(), side / 2, side * 0.8, side, { ink: '#fff', align: 'center' })
    })
    const area = { x: x + (tools.length > 1 ? (i % columns) * cell : (w - side) / 2), y: y + (h - rows * cell) / 2 + Math.floor(i / columns) * cell, w: side, h: side }
    return fill(area, Math.floor(COUNT / tools.length), (dx, dy) => {
      const color = colorAt(dx, dy)
      return color && css(color)
    })
  })
  return i => list[i]
}

/** One comet for each helper, all on their way at the same time. */
function comets(f: Recap, { x, y, w, h }: Area): Place {
  const n = Math.min(f.helpers, COUNT / 10) // with more, a tail would be too short to see
  const rings = Math.ceil(n / 14)
  const each = Math.floor(COUNT / n)
  return (i, p) => {
    const comet = i % n
    const back = Math.floor(i / n) / each // 0 at the head, 1 at the end of the tail
    const ring = comet % rings
    const size = 1 - ring / (rings + 1)
    const onRing = Math.ceil((n - ring) / rings)
    const angle = (Math.floor(comet / rings) / onRing) * TAU + p * 0.9 - back * Math.min(1.2, 5 / onRing) + ring
    const wide = (chance(i) - 0.5) * 26 * (1 - back) * (0.3 + back * 2)
    const [cx, cy] = [Math.cos(angle) * ((w / 2) * size + wide), Math.sin(angle) * ((h / 2) * size + wide)]
    return { x: x + w / 2 + cx, y: y + h / 2 + cy, r: mix(6.5, 1.4, Math.pow(back, 0.4)), color: css(ramp(['#ffffff', ...FIRE.slice(1)], back)) }
  }
}

/** Exactly as many sparks as steps, as far as there are enough of them. */
function burst(n: number, { x, y, w, h }: Area): Place {
  const full = Math.min(w, h) / 2
  const shown = Math.min(n, COUNT)
  return (i, p) => {
    if (i >= shown) return
    const share = Math.sqrt((i + 0.5) / shown)
    const angle = i * 2.39996 + p * 0.06
    return { x: x + w / 2 + Math.cos(angle) * full * share, y: y + h / 2 + Math.sin(angle) * full * share, r: (full / Math.sqrt(shown)) * 0.5, color: css(ramp(FIRE, share)) }
  }
}

/** Every one of them is a small ball of sparks. */
function balls(n: number, { x, y, w, h }: Area, colorOf: (ball: number) => string): Place {
  const shown = Math.min(n, COUNT / 3)
  const columns = Math.ceil(Math.sqrt((shown * w) / h))
  const cell = Math.min(w / columns, h / Math.ceil(shown / columns))
  return i => {
    const ball = i % shown
    const [angle, reach] = [chance(i) * TAU, Math.sqrt(chance(i, 1)) * cell * 0.27]
    return { x: x + ((ball % columns) + 0.5) * cell + Math.cos(angle) * reach, y: y + (Math.floor(ball / columns) + 0.5) * cell + Math.sin(angle) * reach, r: 2.6, color: colorOf(ball) }
  }
}

/** The 24 hours of a day around a clock. The more work in an hour, the further out. */
function clock(f: Recap, { x, y, w, h }: Area): Place {
  const full = Math.min(w, h) / 2
  const most = Math.max(1, ...f.hours)
  const list = fill({ x: x + w / 2 - full, y: y + h / 2 - full, w: 2 * full, h: 2 * full }, COUNT, (dx, dy) => {
    const [cx, cy] = [dx - full, dy - full]
    const hour = ((Math.atan2(cy, cx) + TAU * 1.25) % TAU) / (TAU / 24)
    const reach = full * (0.34 + 0.66 * Math.pow(f.hours[Math.floor(hour) % 24] / most, 0.7))
    const distance = Math.hypot(cx, cy)
    return hour % 1 < 0.86 && distance > full * 0.26 && distance < reach ? css(ramp(['#8f7bff', '#ff6fae', '#ffd02e', '#ff6fae', '#8f7bff'], hour / 24)) : undefined
  })
  return i => list[i]
}

/** The whole year: a column of sparks for each day, or for a few days together. Never more than `most` sparks, the title needs the others. */
function skyline(f: Recap, { x, y, w, h }: Area, most: number): Spark[] {
  const columns = Math.min(f.all.length, Math.floor(w / 9))
  const gap = Math.min(w / columns, 26)
  const sums = Array.from({ length: columns }, () => 0)
  f.all.forEach(([, steps], i) => (sums[Math.floor((i / f.all.length) * columns)] += steps))
  const highest = Math.max(1, ...sums)
  const full = sums.reduce((a, b) => a + b, 0) / highest // that many columns of full height
  const rows = Math.floor(Math.min(h / gap, (most - columns) / Math.max(1, full)))
  return sums.flatMap((sum, i) =>
    Array.from({ length: sum ? Math.max(1, Math.round((sum / highest) * rows)) : 0 }, (_, row) => ({ x: x + (i + 0.5) * gap, y: y + h - ((row + 0.5) * h) / rows, r: gap * 0.3, color: css(ramp([...FIRE].reverse(), row / rows)) })),
  )
}

interface Plan {
  scenes: Scene[]
  words: Words[]
}
const layoutOf = ({ W, H, tall, top }: Format) => ({
  left: tall ? 54 : 70,
  /** Baseline of the lowest line. */
  bottom: H - top - (tall ? 64 : 66),
  size: tall ? 92 : 104,
  /** For what is wide, above the words, and for what is round. */
  wide: tall ? { x: 54, y: top + 60, w: W - 108, h: H - 2 * top - 420 } : { x: 70, y: 70, w: W - 140, h: 520 },
  round: tall ? { x: 54, y: top + 50, w: W - 108, h: H - 2 * top - 520 } : { x: 760, y: 50, w: 790, h: 800 },
})

function plan(f: Recap, T: Timetable, format: Format): Plan {
  const { wide, round } = layoutOf(format)
  const scenes: Scene[] = []
  const words: Words[] = []
  const show = (at: number, place: Place, bursts = false) => scenes.push({ at: bursts ? at : at - 0.45, place, bursts })
  const half = ([start, length]: [number, number]) => start + length / 2
  const { stop } = f.language
  const valueOf = (name: FactName) => brief(f, name)[0]
  const labelOf = (name: FactName) => brief(f, name)[1] + stop
  const inPair = (name: FactName, later: number): Words['lines'] => pair(f, name).map((line, i) => [line, i ? later : 0.1])
  const underIt = (name: FactName, later: number, value = ''): Words['lines'] => {
    const [first, second] = under(f, name)
    const start = joined(f, [value, first])
    return second ? [[start, 0.1], [second + stop, later]] : [[start + stop, 0.1]]
  }
  const make: Record<PartName, (start: number) => Words['lines']> = {
    intro: start => {
      show(start + 0.4, spell(f.title, wide, SILVER))
      return [[pair(f, 'intro')[1], 0.7]]
    },
    days: start => {
      const first: Words['lines'] = [[under(f, 'days')[0] + stop, 0.1]]
      show(start, spell(f.language.number(f.days), wide, SILVER))
      if (!f.streak) return first
      const turn = half(T.days)
      show(turn, spell(valueOf('days'), wide, FIRE))
      words.push({ from: start, to: turn, lines: first })
      return [[labelOf('days'), turn - start + 0.1]]
    },
    growth: start => {
      show(start, spell(valueOf('growth'), wide, FIRE))
      return underIt('growth', 0.4)
    },
    tools: start => {
      show(start, logos(f, f.tools.top.map(([id]) => id), wide))
      return inPair('tools', 0.9)
    },
    main: start => {
      const turn = half(T.main!)
      const [mine, name, since, other] = sentence(f, 'main')
      const first: Words['lines'] = [[mine, 0.1], [name, 0.3]]
      show(start, logos(f, [f.main!.id], wide))
      if (!f.other) return first
      show(turn, logos(f, [f.other.tool], wide))
      words.push({ from: start, to: turn, lines: first })
      return [[since, turn - start + 0.1], [other, turn - start + 0.3]]
    },
    helpers: start => {
      show(start, comets(f, { ...wide, x: wide.x + wide.w * 0.06, w: wide.w * 0.88 }))
      return inPair('helpers', 0.4)
    },
    word: start => {
      const beat = T.sixteenth * 4
      show(start - 0.2, () => ({ x: round.x + round.w / 2, y: round.y + round.h / 2, r: 5, color: '#ffffff' }))
      show(start + beat, burst(f.oneWord, round), true)
      return sentence(f, 'word').map((line, i) => [line, [0, 0.1, beat, beat + 0.1][i]])
    },
    merged: start => {
      show(start, balls(f.merged, wide, () => SILVER[0]))
      show(half(T.merged!), spell(valueOf('merged'), wide, ['#d6ffe9', '#2fd391']))
      return underIt('merged', T.merged![1] / 2)
    },
    first: start => {
      show(start, balls(100, wide, ball => (ball < f.right ? '#c8f35a' : '#4a4552')))
      return underIt('first', 0.4, valueOf('first'))
    },
    round: start => {
      show(start, clock(f, round))
      return inPair('round', 0.4)
    },
    boss: start => {
      const [mine, , , does] = sentence(f, 'boss')
      const turn = half(T.boss!)
      show(start, spell(f.boss!.talk, wide, FIRE))
      show(turn, spell(f.language.and(f.boss!.work), wide, SILVER))
      words.push({ from: start, to: turn, lines: [[mine, 0.1]] })
      return [[does, turn - start + 0.1]]
    },
    model: start => {
      show(start, spell(f.model, wide, SILVER))
      return [[labelOf('model'), 0.2]]
    },
    end: start => {
      const { title, year } = cardOf(format)
      const days = skyline(f, year, COUNT * 0.6)
      const name = spell(joined(f, heading(f).head), title, FIRE, COUNT - days.length)
      show(start, i => (i < days.length ? days[i] : name(i - days.length, 0)))
      return []
    },
  }
  for (const name of T.parts) {
    const [from, length] = T[name] ?? T.end
    words.push({ from, to: from + length, lines: make[name](from) })
  }
  return { scenes, words }
}

const cardOf = ({ W, tall, top }: Format) =>
  tall
    ? { title: { x: 54, y: top + 70, w: W - 108, h: 170 }, year: { x: 54, y: top + 340, w: W - 108, h: 250 }, why: top + 296, facts: top + 700, size: 38 }
    : { title: { x: 70, y: 110, w: W - 140, h: 250 }, year: { x: 70, y: 470, w: W - 140, h: 210 }, why: 420, facts: 776, size: 42 }

function sparkAt({ scenes }: Plan, i: number, t: number, { W, H }: Format): Spark {
  const k = scenes.findLastIndex(scene => t >= scene.at)
  const dust = (): Spark => ({ x: (chance(i, 2) * W + t * (6 + 14 * chance(i, 3))) % W, y: (((chance(i, 4) * H - t * (8 + 20 * chance(i, 5))) % H) + H) % H, r: 0.8 + 1.1 * chance(i, 6), color: '#6b5a4c' })
  const place = (scene?: Scene) => scene?.place(i, t - scene.at) ?? dust()
  if (k < 0) return dust()
  const { at, bursts } = scenes[k]
  const to = place(scenes[k])
  const e = bursts ? easeOut((t - at) / (1 + chance(i, 7))) : easeInOut((t - at - chance(i, 7) * SPREAD) / FLIGHT)
  if (e >= 1) return to
  const from = place(scenes[k - 1])
  const [dx, dy] = [to.x - from.x, to.y - from.y]
  const bend = bursts ? 0 : Math.sin(e * Math.PI) * (chance(i, 8) - 0.5) * 0.7
  return { x: from.x + dx * e - dy * bend, y: from.y + dy * e + dx * bend, r: mix(from.r, to.r, e), color: bursts || e > 0.5 ? to.color : from.color }
}

/** Thousands of sparks fly from one number to the next. What moves leaves a streak. */
export function sparks(c: Canvas2D, f: Recap, T: Timetable, t: number, format: Format) {
  const { W, H, tall, top } = format
  const all = f.once(`sparks ${format.key} ${T.total} ${f.who?.name}`, () => plan(f, T, format))
  c.fillStyle = GROUND
  c.fillRect(0, 0, W, H)

  const strokes = new Map<string, { path: Path2D; width: number; color: string }>()
  for (let i = 0; i < COUNT; i++) {
    const { x, y, r, color } = sparkAt(all, i, t, format)
    const was = sparkAt(all, i, t - 0.02, format)
    const isJump = Math.hypot(x - was.x, y - was.y) > 400
    const width = Math.max(1, Math.round(4 * r * (0.86 + 0.14 * Math.sin(t * 3 + i))) / 2)
    const key = color + width
    if (!strokes.has(key)) strokes.set(key, { path: new Path2D(), width, color })
    const { path } = strokes.get(key)!
    path.moveTo(isJump ? x : was.x, isJump ? y : was.y)
    path.lineTo(x + 0.01, y)
  }
  c.save()
  c.lineCap = 'round'
  c.globalCompositeOperation = 'lighter'
  for (const [wide, opacity] of [[3.2, 0.13], [1, 1]]) {
    c.globalAlpha = opacity
    for (const { path, width, color } of strokes.values()) {
      c.strokeStyle = color
      c.lineWidth = width * wide
      c.stroke(path)
    }
  }
  c.restore()

  const { left, bottom, size } = layoutOf(format)
  for (const { from, to, lines } of all.words) {
    if (t < from - 0.05 || t >= to) continue
    const leave = clamp((t - to + 0.3) / 0.3)
    lines.forEach(([text, delay], i) => say(c, text, left, bottom - (lines.length - 1 - i) * size, fitSize(c, text, size, W - 2 * left, 800), { weight: 800, ink: '#fff', p: t - from - delay, leave }))
  }
  const p = t - T.end[0]
  if (p > 0) card(c, f, T, p, format, { left, tall, top })
}

function card(c: Canvas2D, f: Recap, T: Timetable, p: number, format: Format, { left, tall, top }: { left: number; tall: boolean; top: number }) {
  const { why: line, facts, size } = cardOf(format)
  const { W } = format
  const { over, why } = heading(f)
  say(c, over, left, tall ? top + 44 : 82, tall ? 31 : 32, { weight: 600, spacing: -0.01, ink: '#b9b4c4', p: p - 0.4 })
  say(c, why, left, line, fitSize(c, why, size, W - 2 * left, 600, -0.03), { weight: 600, spacing: -0.03, ink: '#fff', p: p - 0.5 })
  const shown = onCard(T)
  const columns = tall ? 2 : shown.length
  const step = (W - 2 * left + 30) / columns
  shown.forEach((name, i) => {
    const [value, label] = brief(f, name)
    const [x, y] = [left + (i % columns) * step, facts + Math.floor(i / columns) * 104]
    say(c, value, x, y, fitSize(c, value, tall ? 58 : 56, step - 30, 800), { weight: 800, ink: '#fff', p: p - 0.6 - i * 0.06 })
    say(c, label, x + 2, y + 34, fitSize(c, label, tall ? 26 : 22, step - 30, 600, -0.02), { weight: 600, spacing: -0.02, ink: '#b9b4c4', p: p - 0.7 - i * 0.06 })
  })
  tag(c, f, tall ? left : W - left, tall ? top + 1102 : 80, '#b9b4c4', p - 1.2, { right: !tall, size: tall ? 26 : 21 })
}
