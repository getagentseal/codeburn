import type { Canvas2D, FactName, Format, Recap, Timetable } from '../types.js'
import { TAU, between, clamp, easeInOut, easeOut, mix, number, plural, pop } from './math.js'
import { hundred, rise } from './charts.js'
import { addBox, bands, box, fitSize, logo, say, tag, textWidth, titleSize } from './paint.js'
import { factsOf, startOf } from './timetable.js'
import { verb } from './words.js'

const INK = '#1a1410'
const PILL = 92 // height of a chart

/** Paints a chart of width w, p seconds after its pill opened. */
type Chart = (c: Canvas2D, f: Recap, w: number, p: number, T: Timetable) => void
type Text = [before: string, strong: string, after: string]
type Place = [x: number, y: number, size: number]
interface Layout {
  left: number
  right: number
  size: number
  line: number
  pill: number
  field: [top: number, height: number]
  middle: number
  title: [x: number, y: number, size: number, step: number]
  year: Place
  tag: Place
}

const days: Chart = (c, f, w, p) => {
  const n = Math.floor((w - 56) / 6)
  const heights = f.once('streakBars' + n, () => {
    const list = f.all.slice(f.streak >= 5 ? -f.streak : 0).map(day => day[1])
    const k = list.length / n
    const most = Math.max(1, ...list)
    return Array.from({ length: n }, (_, i) => {
      const a = Math.floor(i * k)
      const best = Math.max(...list.slice(a, Math.max(a + 1, Math.floor((i + 1) * k))))
      return Math.max(4, Math.pow(best / most, 0.6) * (PILL - 22))
    })
  })
  c.fillStyle = '#fff'
  c.beginPath()
  heights.forEach((full, i) => {
    const h = full * easeOut((p - i / n) / 0.4)
    addBox(c, 28 + i * 6, PILL / 2 - h / 2, 3.6, h, 1.8)
  })
  c.fill()
}
const tiles = (list: (f: Recap) => [id: string, label: string][]): Chart => (c, f, w, p, T) => {
  const shown = list(f)
  const cell = Math.min(150, (w - 44) / shown.length)
  const size = Math.max(8, Math.min(58, cell - 8))
  shown.forEach(([id, label], i) => {
    const e = (p - i * T.sixteenth) / 0.4
    const x = 24 + i * cell
    logo(c, f, id, x, (PILL - size) / 2, size, 'tile', pop(e))
    if (cell > 110) say(c, label, x + size + 7, PILL / 2 + 9, 25, { weight: 700, spacing: -0.04, ink: '#fff', opacity: clamp(e) })
  })
}
const helpers: Chart = (c, f, w, p) => {
  const gap = Math.max(4, w - 96) / Math.max(1, Math.ceil(f.helpers / 2) - 1)
  c.fillStyle = '#fff'
  c.beginPath()
  for (let i = 0; i < f.helpers; i++) {
    const e = pop((p - i * Math.min(0.035, 1 / f.helpers)) / 0.35)
    if (e <= 0) continue
    const [x, y] = [48 + Math.floor(i / 2) * gap, PILL / 2 + (i % 2 ? 17 : -17)]
    const radius = Math.min(11, gap * 0.4) * e
    c.moveTo(x + radius, y)
    c.arc(x, y, radius, 0, TAU)
  }
  c.fill()
}
const word: Chart = (c, f, w, p, T) => {
  const steps = f.word?.half ?? []
  const most = Math.max(1, ...steps)
  const step = (w - 60) / steps.length
  c.fillStyle = '#fff3d6'
  steps.forEach((v, i) => {
    const h = (((PILL - 18) * v) / most) * easeOut((p - i * T.halfHour) / 0.4)
    if (h > 0) c.fillRect(30 + i * step, PILL - h, step * 0.76, h)
  })
}
const merged: Chart = (c, f, w, p) => {
  const list = f.mergeDays.filter(Boolean).slice(-40)
  const most = Math.max(...list)
  const step = (w - 60) / list.length
  list.forEach((v, i) => {
    const h = (((PILL - 14) * v) / most) * easeOut((p - (i / list.length) * 0.8) / 0.45)
    if (h <= 0) return
    c.fillStyle = v === most ? '#ffd02e' : '#8df0c0'
    c.fillRect(30 + i * step, PILL - h, step * 0.72, h)
  })
}
const round: Chart = (c, f, w, p) => {
  const step = (w - 56) / 24
  const most = Math.max(1, ...f.hours)
  c.fillStyle = '#e3d3ff'
  c.beginPath()
  f.hours.forEach((v, i) => {
    const h = (((PILL - 24) * v) / most) * easeOut((p - i * 0.035) / 0.4)
    addBox(c, 28 + i * step, PILL - 10 - h, step * 0.7, h, step * 0.2)
  })
  c.fill()
}
const model: Chart = (c, f, w, p) => bands(c, f, 0, 0, w, PILL, p)
const growth: Chart = (c, f, w, p) => rise(c, f, { x: 34, y: 14, w: Math.min(w - 68, 900), h: PILL - 14 }, p, ['#ffb8a8', '#fff'])
const first: Chart = (c, f, w, p) => hundred(c, f, { x: 30, y: 12, w: w - 60, h: PILL - 24 }, p, ['#ffffff50', '#fff'], 50)
const boss: Chart = (c, f, w, p) => {
  const text = `${f.boss!.work} ${verb(f.boss!)} the work`
  say(c, text, 36, PILL / 2 + 14, fitSize(c, text, 42, w - 72, 650, -0.02), { weight: 650, spacing: -0.02, ink: '#fff', p })
}

const LINES: Record<FactName, { color: string; chart: Chart; text: (f: Recap) => Text }> = {
  days: {
    color: '#e0307a',
    chart: days,
    text: f => (f.streak >= 5 ? ['Built ', `${f.streak} days in a row`, ''] : ['Built on ', `${f.days} ${plural(f.days, 'day')}`, '']),
  },
  growth: { color: '#d1432b', chart: growth, text: f => ['Made ', `${f.growth!.times}x the daily steps`, ` of ${f.growth!.from}`] },
  tools: { color: '#0a8ea6', chart: tiles(f => f.tools.top.map(([id, , days]) => [id, String(days)])), text: f => ['Used ', `${f.tools.n} AI tools`, ''] },
  main: { color: '#1a6fb5', chart: tiles(f => f.months.map(({ tool, name }) => [tool, name.slice(0, 3)])), text: f => ['Mostly in ', f.main!.name, ''] },
  helpers: { color: '#2b50ff', chart: helpers, text: f => ['Ran ', `${number(f.helpers)} helpers`, ' at once'] },
  word: { color: '#c98200', chart: word, text: f => ['Got ', `${number(f.oneWord)} steps`, ' from one word'] },
  merged: { color: '#0e8a5c', chart: merged, text: f => ['Merged ', `${number(f.merged)} pull requests`, ''] },
  first: { color: '#5f8a00', chart: first, text: f => ['Got ', `${f.right}% of edits`, ' right at once'] },
  round: { color: '#7b3ff2', chart: round, text: f => ['Went ', '24 hours', ` on ${f.round} days`] },
  boss: { color: '#96356f', chart: boss, text: f => ['Talked to ', f.boss!.talk, ''] },
  model: { color: '#f25a0a', chart: model, text: f => ['Mostly with ', f.model, ''] },
}

const LAYOUT: Record<'wide' | 'tall', (format: Format) => Layout> = {
  wide: () => ({
    left: 70,
    right: 1530,
    size: 108,
    line: 134,
    pill: 24,
    field: [101, 716],
    middle: 383,
    title: [90, 420, 230, 220],
    year: [76, 74, 32],
    tag: [76, 866, 21],
  }),
  tall: ({ top }) => ({
    left: 58,
    right: 842,
    size: 84,
    line: 214,
    pill: 100,
    field: [top + 66, 996],
    middle: top + 520,
    title: [54, top + 400, 176, 172],
    year: [58, top + 44, 31],
    tag: [58, top + 1102, 26],
  }),
}

/** The places of all lines, for a scale of 1 or smaller. */
function measure(c: Canvas2D, f: Recap, T: Timetable, layout: Layout, tall: boolean, scale: number) {
  const { left, right, field, line } = layout
  const names = factsOf(T)
  const longest = Math.max(...names.map(name => textWidth(c, LINES[name].text(f).join(''), layout.size)))
  const room = right - left - (tall ? 0 : (2.4 * PILL + 26) * scale)
  const size = Math.min(layout.size * scale, (layout.size * room) / longest)
  const height = line * scale
  const top = field[0] + (field[1] - names.length * height) / 2
  const lines = names.map((name, i) => {
    const text = LINES[name].text(f)
    const [before, strong, after] = text.map(s => textWidth(c, s, size))
    const pill = tall ? left : left + before + strong + after + 26 * scale
    const x3 = left + before + strong + textWidth(c, ' ', size)
    return { name, text, y: top + i * height, x2: left + before, x3, pill }
  })
  return { scale, size, lines }
}

/** One line per fact, and a chart fills the rest of the line. */
export function sentences(c: Canvas2D, f: Recap, T: Timetable, t: number, format: Format) {
  const { W, H, tall } = format
  const layout = LAYOUT[tall ? 'tall' : 'wide'](format)
  const end = T.end[0]
  c.fillStyle = '#f7efdf'
  c.fillRect(0, 0, W, H)
  // large while the film plays; on the card they shrink together until all of them fit
  const [film, card] = f.once('lines ' + format.key, () => [1, Math.min(1, layout.field[1] / factsOf(T).length / layout.line)].map(scale => measure(c, f, T, layout, tall, scale)))
  const settle = easeInOut((t - end + 0.1) / 1.1)
  const scale = mix(film.scale, card.scale, settle)
  const size = mix(film.size, card.size, settle)
  const lines = film.lines.map((line, i) => {
    const to = card.lines[i]
    const [y, x2, x3, pill] = [mix(line.y, to.y, settle), mix(line.x2, to.x2, settle), mix(line.x3, to.x3, settle), mix(line.pill, to.pill, settle)]
    return { ...line, y, x2, x3, pill, free: (layout.right - pill) / scale }
  })

  let shift = 0
  lines.forEach(({ name, y }, i) => (shift = i ? mix(shift, layout.middle - y, easeInOut((t - startOf(T, name) + 0.35) / 0.8)) : layout.middle - y))
  shift = mix(shift, 0, settle)

  lines.forEach((line, i) => {
    const p = t - startOf(T, line.name)
    const y = line.y + shift
    if (p < -0.1 || y < -layout.line - 30) return
    const next = lines[i + 1] && startOf(T, lines[i + 1].name)
    const read = next ? between(t, next - 0.3, next + 0.3) : 0
    const { color, chart } = LINES[line.name]
    const [before, strong, after] = line.text
    const base = tall ? y + 78 * scale : y + 104 * scale
    c.save()
    c.globalAlpha = mix(1 - 0.8 * read, 1, settle)
    say(c, before.trimEnd(), layout.left, base, size, { ink: INK, p })
    say(c, strong, line.x2, base, size, { ink: color, p: p - 0.12 })
    if (after) say(c, after.trimStart(), line.x3, base, size, { ink: INK, p: p - 0.26 })
    const seen = easeOut((p - 0.3) / 0.35)
    if (seen > 0) {
      c.translate(line.pill, y + layout.pill * scale)
      c.scale(scale, scale)
      c.translate(PILL / 2, PILL / 2)
      c.scale(seen, seen)
      c.translate(-PILL / 2, -PILL / 2)
      box(c, 0, 0, mix(PILL, line.free, easeInOut((p - 0.4) / 0.8)), PILL, PILL / 2)
      c.fillStyle = color
      c.fill()
      c.clip()
      chart(c, f, line.free, p - 0.75, T)
    }
    c.restore()
  })

  const leave = between(t, T.days[0] - 0.45, T.days[0] - 0.02)
  const [x, y, big, step] = layout.title
  say(c, f.title, x, y, titleSize(c, f, big), { weight: 800, ink: INK, p: t - 0.1, leave })
  say(c, 'with AI', x, y + step, big, { weight: 800, ink: '#f25a0a', p: t - 0.3, leave })
  const p = t - end - 0.7
  say(c, `${f.title} with AI`, ...layout.year, { weight: 500, spacing: -0.01, ink: '#8a7a66', p })
  const [tagX, tagY, tagSize] = layout.tag
  tag(c, f, tagX, tagY, '#8a7a66', p - 0.3, { size: tagSize })
}
