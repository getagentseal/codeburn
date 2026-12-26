import type { Color } from 'three'
import type { Canvas2D, FactName, Format, PartName, Recap, Timetable } from '../types.js'
import { between, clamp, css, easeInOut, easeOut, mix, number, plural, pop, ramp } from './math.js'
import { fitSize, logo, say, tag, textWidth } from './paint.js'
import { heightOf } from './formats.js'
import { color, createCells, type Fit, type View } from './cells.js'
import { startOf } from './timetable.js'
import { brief, sentence } from './words.js'

const HEAT = ['#ffe28a', '#ffc02e', '#ff8a1a', '#ff5a1f', '#e0301e']
const GROUND = '#cdbfff'
const INK = '#1b1147'
const SOFT = '#54498a'
const EMPTY = color('#b9a8f5')
let cells: ReturnType<typeof createCells> | undefined // one WebGL canvas for the whole page

type Range = [from: number, to: number]
interface Follow {
  near: Range
  el: Range
  az: Range
  ox: number
  oy: Range
}
interface Layout {
  view: Fit
  follow: Follow
  headline: { x: number; y: number; step: number; size: number; room: number }
  tools: { right: number; y: number; tile: number; step: number }
  year: [x: number, y: number, size: number]
  tag: [x: number, y: number, size: number, right: boolean]
}
interface Tower {
  x: number
  z: number
  h: number
  color: Color
  appears: number
}

const LAYOUT: Record<'wide' | 'tall', (format: Format, busy: number) => Layout> = {
  wide: ({ W }, busy) => ({
    view: { el: 33, az: -27, area: [0.06, 0.3 + 0.12 * busy, 1.02, 0.83] },
    follow: { near: [0.4, 0.66], el: [31, 26], az: [-34, -18], ox: 0.1 + 0.08 * busy, oy: [0.2 + 0.08 * busy, 0.25 + 0.05 * busy] },
    headline: { x: 57, y: 222, step: 136, size: 150, room: W - 114 },
    tools: { right: W - 64, y: 112, tile: 58, step: 68 },
    year: [64, 84, 32],
    tag: [W - 64, 82, 21, true],
  }),
  tall: ({ W, H, top }) => ({
    view: { el: 36, az: -40, area: [0.03, (top + 500) / H, 0.97, (top + 850) / H] },
    follow: { near: [0.42, 0.72], el: [36, 32], az: [-46, -34], ox: 0.02, oy: [0.15, 0.17] },
    headline: { x: 54, y: top + 178, step: 118, size: 130, room: W - 108 },
    tools: { right: W - 60, y: top + 340, tile: 72, step: 87 },
    year: [58, top + 48, 31],
    tag: [58, top + 1098, 26, false],
  }),
}

/** From 0 to 1: with hard work on most days all towers are high, and would stand in front of the words. */
function busy(f: Recap) {
  const steps = f.all.map(day => day[1]).filter(Boolean)
  const usual = steps.reduce((a, b) => a + b, 0) / Math.max(1, steps.length * Math.max(...steps))
  return f.days > 7 ? between(usual, 0.35, 0.55) : 0
}

function build(f: Recap, { W, H }: Format, view: Fit) {
  const n = f.all.length
  const most = Math.max(1, ...f.all.map(day => day[1]))
  const tallest = 13 - 5 * busy(f)
  const rows = n > 120 ? 14 : 7
  const towers = f.all.map(([, steps], i): Tower => {
    const row = i % rows
    return {
      x: Math.sqrt(3) * (Math.floor(i / rows) + (row % 2) / 2),
      z: 1.5 * row,
      h: 0.5 + (tallest * steps) / most,
      color: steps ? color(css(ramp(HEAT, 0.05 + (0.95 * steps) / most))) : EMPTY,
      appears: 0.15 + (i / n) * 1.1 + ((i * 7) % 5) * 0.05,
    }
  })
  return { rows, towers, whole: cells!.fit(towers, view, W / H) }
}

/** Follows the newest day, then steps back until the whole year is in the picture. */
function cameraAt(t: number, u: number, back: number, tip: number, rows: number, whole: View, follow: Follow): View {
  const near = whole.d * mix(...follow.near, easeInOut(u * 1.1))
  return {
    x: mix(tip - 2 - 5 * u, whole.x, back),
    y: 0,
    z: mix(rows * 0.75, whole.z, back),
    el: mix(mix(...follow.el, u), whole.el, back) + 1.2 * Math.sin(t * 0.5) * (1 - back),
    az: mix(mix(...follow.az, u), whole.az, back),
    d: Math.exp(mix(Math.log(near), Math.log(whole.d), back)),
    ox: mix(follow.ox, whole.ox, back),
    oy: mix(mix(...follow.oy, u), whole.oy, back),
  }
}

/** Every day is a tower: the more work, the higher and hotter. */
export function city(c: Canvas2D, f: Recap, T: Timetable, t: number, format: Format, width: number) {
  cells ??= createCells()
  const { W, H, tall } = format
  const layout = LAYOUT[tall ? 'tall' : 'wide'](format, f.once('busy', () => busy(f)))
  const { rows, towers, whole } = f.once('city ' + format.key, () => build(f, format, layout.view))
  const n = towers.length
  const end = T.end[0]
  const u = between(t, T.days[0] - 0.9, end + 0.1)
  const front = n * (1 - Math.pow(1 - u, 1.45)) * 1.04 + (t >= end + 0.1 ? 40 : 0)
  const back = easeInOut((t - end + 0.5) / 1.7)
  const tip = (Math.min(front, n) / rows) * Math.sqrt(3)
  const list = towers.map((tower, i) => {
    const e = pop((front - i) / 12)
    return {
      x: tower.x,
      z: tower.z,
      color: e >= 1 ? tower.color : EMPTY.clone().lerp(tower.color, clamp(e * 1.6)),
      scale: easeOut((t - tower.appears) / 0.7),
      height: Math.max(0.4, tower.h * Math.max(0, e)),
    }
  })
  const view = cameraAt(t, u, back, tip, rows, whole, layout.follow)
  c.drawImage(cells.shot(width, heightOf(format, width), view, GROUND, list), 0, 0, W, H)

  // on a wide picture the logos stand beside the first line
  const free = !tall && T.tools && t >= T.tools[0] ? leftOf(f, layout.tools) - layout.headline.x - 32 : layout.headline.room
  headline(c, f, T, t, layout.headline, free)
  if (T.tools) toolRow(c, f, T, t, layout.tools)
  if (t > end + 0.9) summary(c, f, t - end - 0.9, format, layout)
}

/** The other facts in two lines. */
function sentenceOf(f: Recap, name: FactName) {
  if (name === 'model') return sentence(f, name)
  const [value, label] = brief(f, name)
  return [value, label + '.']
}

function headline(c: Canvas2D, f: Recap, T: Timetable, t: number, { x, y, step, size, room }: Layout['headline'], free: number) {
  const year: [string, string] = [`${f.days} ${plural(f.days, 'day')}.`, f.streak >= 5 ? `${f.streak} in a row.` : '']
  const lines: Partial<Record<PartName, [first: string, second: string]>> = {
    intro: [f.title, 'with AI.'],
    days: year,
    tools: [`${f.tools.n} AI tools.`, 'One of me.'],
    word: ['One word.', `${number(f.oneWord)} steps.`],
    helpers: [`${number(f.helpers)} helpers`, 'at once.'],
    merged: [`${number(f.merged)} merged.`, f.best >= 5 ? `${f.best} in one day.` : ''],
    round: [`${f.round} days`, 'of 24 hours.'],
    end: year,
  }
  T.parts.forEach((name, i) => {
    const p = t - startOf(T, name) - (i ? 0.12 : -0.05)
    const next = T.parts[i + 1]
    const leave = next ? between(t, startOf(T, next) - 0.28, startOf(T, next) + 0.1) : 0
    if (p < 0 || leave >= 1) return
    const [first, second] = lines[name] ?? sentenceOf(f, name as FactName)
    say(c, first, x, y, fitSize(c, first, size, free, 800), { weight: 800, ink: INK, p, leave })
    if (second) say(c, second, x, y + step, fitSize(c, second, size, room, 800), { weight: 800, ink: '#f0430f', p: p - (name === 'days' ? 1.06 : 0.16), leave })
  })
}

const leftOf = (f: Recap, { right, tile, step }: Layout['tools']) => right + step - tile - f.tools.top.length * step
function toolRow(c: Canvas2D, f: Recap, T: Timetable, t: number, place: Layout['tools']) {
  const { right, y, tile, step } = place
  const list = f.tools.top
  const left = leftOf(f, place)
  const p = t - startOf(T, 'tools') - 0.3
  list.forEach(([id, , days], i) => {
    const e = (p - i * T.sixteenth) / 0.4
    logo(c, f, id, left + i * step, y, tile, 'light', pop(e))
    say(c, String(days), left + i * step + tile / 2, y + tile + 32, 25, { spacing: -0.03, ink: INK, align: 'center', opacity: clamp(e) })
  })
  say(c, 'days with each', right, y + tile + 64, 22, { weight: 500, spacing: -0.01, ink: SOFT, align: 'right', p: p - list.length * T.sixteenth })
}

function summary(c: Canvas2D, f: Recap, p: number, { W, top, tall }: Format, layout: Layout) {
  say(c, `${f.title} with AI`, ...layout.year, { weight: 500, spacing: -0.01, ink: '#3b2a86', p })
  const [tagX, tagY, tagSize, right] = layout.tag
  tag(c, f, tagX, tagY, '#3b2a86', p - 0.2, { right, size: tagSize })
  const facts: [value: string, label: string][] = []
  if (f.model) facts.push([f.model, 'main model'])
  if (f.helpers >= 3) facts.push([number(f.helpers), 'helpers at once'])
  if (f.merged >= 5) facts.push([number(f.merged), 'pull requests merged'])
  if (f.growth) facts.push(brief(f, 'growth'))
  if (f.round >= 2) facts.push([String(f.round), 'days around the clock'])
  if (f.commands >= 1000) facts.push([number(f.commands), 'commands'])
  if (tall) {
    facts.slice(0, 4).forEach(([value, label], i) => {
      const x = i % 2 ? 480 : 58
      const y = top + 912 + Math.floor(i / 2) * 104
      say(c, value, x, y, fitSize(c, value, 62, 370, 800, -0.05), { weight: 800, spacing: -0.05, ink: INK, p: p - i * 0.08 })
      say(c, label, x + 2, y + 36, 27, { weight: 600, spacing: -0.02, ink: SOFT, p: p - 0.1 - i * 0.08 })
    })
    return
  }
  const widths = facts.map(([value, label]) => Math.max(textWidth(c, value, 62, 800, -0.05), textWidth(c, label, 25, 600, -0.02)))
  const all = widths.reduce((a, b) => a + b, 0)
  const gap = facts.length > 1 ? Math.min(150, Math.max(30, (W - 128 - all) / (facts.length - 1))) : 0
  const scale = Math.min(1, (W - 128) / (all + gap * (facts.length - 1)))
  let x = 64
  facts.forEach(([value, label], i) => {
    say(c, value, x, 808, 62 * scale, { weight: 800, spacing: -0.05, ink: INK, p: p - i * 0.08 })
    say(c, label, x + 2, 846, 25 * scale, { weight: 600, spacing: -0.02, ink: SOFT, p: p - 0.1 - i * 0.08 })
    x += (widths[i] + gap) * scale
  })
}
