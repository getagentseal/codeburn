import type { Canvas2D, FactName, Format, Recap, Timetable } from '../types.js'
import { TAU, between, blend, clamp, css, easeInOut, easeOut, mix, number, plural, pop, ramp, rgb } from './math.js'
import { fitSize, logo, say, tag, textWidth, tint, titleSize } from './paint.js'

type Rgb = ReturnType<typeof rgb>
type Place = [x: number, y: number, size: number]
interface Layout {
  /** Middle of the ring and its size: close up, as a whole, and on the card. */
  near: Place
  far: Place
  card: Place
  title: [x: number, y: number, size: number, step: number]
  big: { x: number; y: number; size: number; room: number; labelY: number; label: number }
  list: { x: number; y: number; height: number; columns: number; room: number; label: number }
  year: Place
  who: [text: string, x: number, y: number, size: number][]
  tag: Place
}

const QUIET: Rgb = [43, 37, 64]
const DIMMED: Rgb = [38, 32, 58]
const HEAT = ['#4a2590', '#8a1f7a', '#e0305a', '#ff6b1a', '#ffb02e', '#fff0a8']
const INKS: Record<FactName | 'who', string> = {
  tools: '#ffffff',
  word: '#ff9a4d',
  days: '#c08bff',
  helpers: '#ffd23d',
  merged: '#ff5d86',
  round: '#5fe3d0',
  model: '#ff8a3d',
  who: '#ffffff',
}
const START = -Math.PI / 2 + 0.02

const LAYOUT: Record<'wide' | 'tall', (format: Format) => Layout> = {
  wide: () => ({
    near: [770, 985, 2.45],
    far: [1130, 450, 1],
    card: [1130, 450, 1],
    title: [57, 226, 170, 164],
    big: { x: 57, y: 268, size: 250, room: 600, labelY: 336, label: 46 },
    list: { x: 62, y: 446, height: 372, columns: 1, room: 600, label: 0.5 },
    year: [64, 90, 32],
    who: [['The', 57, 218, 132], ['', 57, 332, 132]],
    tag: [64, 866, 21],
  }),
  tall: ({ top }) => ({
    near: [230, top + 1130, 2.5],
    far: [450, top + 742, 0.9],
    card: [450, top + 520, 0.78],
    title: [54, top + 190, 172, 168],
    big: { x: 54, y: top + 176, size: 190, room: 790, labelY: top + 238, label: 46 },
    list: { x: 58, y: top + 906, height: 0, columns: 2, room: 385, label: 0.6 },
    year: [58, top + 44, 31],
    who: [['', 54, top + 152, 104]],
    tag: [58, top + 1106, 26],
  }),
}
const shortDate = (day: string, options: Intl.DateTimeFormatOptions) => new Date(day + 'T12:00').toLocaleDateString('en-US', options)

/** The place, colour and length of every day, and which days each sentence lights up. */
function prepareDays(f: Recap) {
  const n = f.all.length
  const most = Math.max(1, ...f.all.map(day => day[1]))
  const heat = f.all.map((_, i) => ramp(HEAT, 0.1 + 0.9 * f.rank[i]))
  const reach = f.all.map(([, steps]) => (steps ? 14 + 216 * Math.pow(steps / most, 0.8) : 5))
  const angle = (i: number) => START + (i / n) * TAU * 0.985

  const lights: Record<FactName, (day: Recap['all'][number], i: number) => boolean | string> = {
    tools: ([day]) => !!f.tools.main[day] && tint(f.tools.main[day]),
    word: ([day]) => day === f.word?.date,
    helpers: ([day]) => day === f.helperDay,
    merged: ([day]) => f.mergeSet.has(day),
    round: ([day]) => f.roundSet.has(day),
    model: ([, , main]) => main === f.modelId,
    days: (_, i) => i >= n - f.streak,
  }
  const colorsOf = (name: FactName) =>
    f.all.map((day, i) => {
      const hit = lights[name](day, i)
      return hit ? rgb(hit === true ? INKS[name] : hit) : null
    })
  const lit = Object.fromEntries(Object.keys(lights).map(name => [name, colorsOf(name as FactName)])) as Record<FactName, (Rgb | null)[]>

  const months: { i: number; angle: number; name: string }[] = []
  f.all.forEach(([day], i) => {
    if (i && f.all[i - 1][0].slice(5, 7) === day.slice(5, 7)) return
    const next = f.all.findIndex((other, j) => j > i && other[0].slice(5, 7) !== day.slice(5, 7))
    const length = (next < 0 ? n : next) - i
    if (length >= 8) months.push({ i, angle: angle(i + Math.min(14, length / 2)), name: shortDate(day, { month: 'short' }) })
  })

  const single: Partial<Record<FactName, { angle: number; reach: number; date: string }>> = {}
  for (const [name, day] of [['helpers', f.helperDay], ['word', f.word?.date]] as const) {
    const i = f.all.findIndex(other => other[0] === day)
    if (day && i >= 0) single[name] = { angle: angle(i), reach: reach[i], date: shortDate(day, { month: 'short', day: 'numeric' }) }
  }
  return { n, heat, reach, angle, lit, months, single }
}

/** Every day is a ray: the more work, the longer and brighter. Each sentence lights up its own days. */
export function ring(c: Canvas2D, f: Recap, T: Timetable, t: number, format: Format) {
  const { W, H, tall } = format
  const layout = LAYOUT[tall ? 'tall' : 'wide'](format)
  const { n, heat, reach, angle, lit, months, single } = f.once('ring', () => prepareDays(f))
  const end = T.end[0]
  const [daysAt, daysFor] = T.days
  c.fillStyle = '#120d20'
  c.fillRect(0, 0, W, H)

  // first the ring turns close to the camera while the days grow, then it steps back
  const grownAt = daysAt + daysFor - 2.6
  const u = between(t, daysAt - 0.5, grownAt)
  const reached = (n + 6) * (u * 0.45 + easeInOut(u) * 0.55)
  const back = easeInOut((t - grownAt + 0.25) / 1.5)
  const settle = easeInOut((t - end + 0.1) / 1.2)
  const [cx, cy, zoom] = layout.near.map((v, i) => mix(mix(v, layout.far[i], back), layout.card[i], settle))
  const sway = 0.035 * Math.sin((t - end) * 0.5) * between(t, grownAt + 1.3, grownAt + 3) * (1 - between(t, end - 1, end + 0.4))
  const turn = mix(-0.86 - angle(Math.min(n, reached)), -TAU + sway, back)
  const inner = 196 * zoom

  const glow = (from: number, to: number) => between(t, from - 0.05, from + 0.4) * (1 - between(t, to - 0.25, to + 0.15))
  const on: [name: FactName, strength: number][] = T.parts
    .filter(name => name !== 'intro' && name !== 'days' && name !== 'end')
    .map(name => {
      const [start, length] = T[name] ?? T.end
      return [name, glow(start, start + length)]
    })
  const streakGlow = between(t, grownAt + 1, grownAt + 1.3) * (1 - between(t, daysAt + daysFor - 0.2, daysAt + daysFor + 0.15))
  if (f.streak >= 5) on.push(['days', streakGlow])
  const active = on.filter(([, strength]) => strength > 0)
  const dim = Math.max(0, ...active.map(([, strength]) => strength))

  const seen = easeOut((t - 0.5) / 1.2)
  const lineWidth = zoom * (n > 200 ? 1 : Math.min(2.4, 230 / n))
  c.lineCap = 'round'
  for (let i = 0; i < n; i++) {
    const cos = Math.cos(angle(i) + turn)
    const sin = Math.sin(angle(i) + turn)
    if (zoom > 1.5 && cy + sin * inner > H + 60) continue
    const e = f.all[i][1] ? pop((reached - i) / 7) : 0
    let color = e > 0 ? blend(QUIET, heat[i], clamp(e * 2)) : QUIET
    let hit = 0
    for (const [name, strength] of active) {
      const light = lit[name][i]
      if (!light) continue
      hit = Math.max(hit, strength)
      color = blend(color, light, strength)
    }
    if (dim > 0) color = blend(color, DIMMED, 0.78 * dim * (1 - hit))
    const outer = inner + Math.max(5 * zoom * seen, reach[i] * zoom * e)
    c.strokeStyle = css(color)
    c.lineWidth = (3.7 + 1.3 * hit) * lineWidth
    c.beginPath()
    c.moveTo(cx + cos * inner, cy + sin * inner)
    c.lineTo(cx + cos * outer, cy + sin * outer)
    c.stroke()
  }

  for (const month of months) {
    const [x, r] = [month.angle + turn, inner - 28 * zoom]
    const look = { weight: 600, spacing: -0.01, ink: '#8f86b8', opacity: 0.25 * seen + 0.75 * easeOut((reached - month.i) / 10) }
    say(c, month.name, cx + Math.cos(x) * r, cy + Math.sin(x) * r + 6 * zoom, 18 * zoom, { ...look, align: 'center' })
  }
  for (const [name, strength] of active) {
    const day = single[name]
    if (!day) continue
    const [x, r] = [day.angle + turn, inner + day.reach * zoom + 30]
    const look = { weight: 650, spacing: -0.02, ink: INKS[name], opacity: strength }
    say(c, day.date, cx + Math.cos(x) * r, cy + Math.sin(x) * r + 8, 28, { ...look, align: Math.cos(x) < -0.3 ? 'right' : 'center' })
  }

  const leave = between(t, daysAt - 0.5, daysAt - 0.1)
  const [titleX, titleY, big, titleStep] = layout.title
  say(c, f.title, titleX, titleY, titleSize(c, f, big), { weight: 800, ink: '#fff', p: t - 0.1, leave })
  say(c, 'with AI', titleX, titleY + titleStep, big, { weight: 800, ink: '#ffb02e', p: t - 0.3, leave })
  const inside = t - grownAt - 0.95
  const label = { weight: 600, spacing: -0.025, ink: '#cfc6ea', p: inside - 0.15 }
  say(c, String(f.days), cx, cy + 34 * zoom, 128 * zoom, { weight: 800, ink: '#fff', align: 'center', p: inside })
  say(c, plural(f.days, 'day') + ' with AI', cx, cy + 82 * zoom, 30 * zoom, { ...label, align: 'center' })

  if (T.tools) toolList(c, f, T, t, tall ? layout.big.labelY : 0)
  sentences(c, f, T, t, grownAt + 0.75, layout, tall)

  const p = t - end - 0.1
  say(c, `${f.title} with AI`, ...layout.year, { weight: 500, spacing: -0.01, ink: '#9d93c9', p })
  layout.who.forEach(([start, x, y, size], i) => {
    const text = start || (tall ? `The ${f.who.name}` : f.who.name)
    const fits = fitSize(c, text, size, tall ? W - 2 * x : 640, 800, -0.06)
    say(c, text, x, y, fits, { weight: 800, spacing: -0.06, ink: '#fff', p: p - 0.15 - i * 0.13 })
  })
  const [tagX, tagY, tagSize] = layout.tag
  tag(c, f, tagX, tagY, '#9d93c9', p - 0.8, { size: tagSize })
}

/** The tools with their days. `below` is the height for one row without names, 0 for a list with names. */
function toolList(c: Canvas2D, f: Recap, T: Timetable, t: number, below: number) {
  const [start, length] = T.tools ?? T.end
  const leave = easeInOut((t - start - length + 0.45) / 0.4)
  if (t <= start || leave >= 1) return
  const look = { weight: 550, spacing: -0.015, ink: '#cfc6ea' }
  f.tools.top.forEach(([id, name, days], i) => {
    const e = pop((t - start - 0.4 - i * T.sixteenth) / 0.4) * (1 - leave)
    if (below) {
      const step = Math.min(100, 790 / f.tools.top.length)
      const x = 58 + i * step
      logo(c, f, id, x, below + 28, step * 0.8, 'dark', e)
      say(c, String(days), x + step * 0.4, below + 30 + step * 1.15, 26, { spacing: -0.03, ink: tint(id), align: 'center', opacity: clamp(e) })
      return
    }
    const x = [62, 304, 508][i % 3]
    const y = 512 + Math.floor(i / 3) * 108
    logo(c, f, id, x, y, 72, 'dark', e)
    say(c, String(days), x + 88, y + 37, 42, { weight: 800, spacing: -0.04, ink: tint(id), opacity: clamp(e) })
    say(c, name, x + 88, y + 66, fitSize(c, name, 21, i % 3 ? 110 : 144, 550, -0.015), { ...look, opacity: clamp(e) })
  })
}

/** Each sentence is big while its days are lit, then it moves into the list: beside the ring at once, below it at the end. */
function sentences(c: Canvas2D, f: Recap, T: Timetable, t: number, streakAt: number, { big, list }: Layout, tall: boolean) {
  const rows: [name: FactName | 'who', value: string, label: string][] = []
  if (f.streak >= 5) rows.push(['days', String(f.streak), 'days in a row'])
  if (T.tools) rows.push(['tools', String(f.tools.n), 'AI tools'])
  if (T.helpers) rows.push(['helpers', String(f.helpers), 'helpers at once'])
  if (T.word) rows.push(['word', '1 word', `${number(f.oneWord)} steps followed`])
  if (T.merged) rows.push(['merged', number(f.merged), 'pull requests merged'])
  if (T.round) rows.push(['round', String(f.round), 'days around the clock'])
  if (T.model) rows.push(['model', f.model, 'my main model'])
  if (f.who.row) rows.push(['who', ...f.who.row])
  const step = tall ? 48 : Math.min(78, list.height / Math.max(1, rows.length - 1))
  const pale = { weight: 600, ink: '#e9e4fa' }
  rows.forEach(([name, value, label], i) => {
    const scene = name === 'who' ? undefined : T[name] // the reason for the title has no scene, only a line on the card
    const [from, length] = scene ?? T.end
    const start = name === 'days' ? streakAt : from + 0.1
    const moveAt = scene ? from + length - 0.12 : from + 0.5
    const leave = between(t, moveAt - 0.25, moveAt + 0.15)
    if (scene && t > start && leave < 1) {
      say(c, value, big.x, big.y, fitSize(c, value, big.size, big.room, 800), { weight: 800, ink: INKS[name], p: t - start, leave })
      say(c, label, big.x + 7, big.labelY, big.label, { ...pale, spacing: -0.03, p: t - start - 0.12, leave })
    }
    const p = tall ? t - T.end[0] - 0.7 - i * 0.07 : t - moveAt
    if (p <= 0) return
    const left = list.x + (i % list.columns) * 410
    const y = list.y + Math.floor(i / list.columns) * step
    const valueWidth = (size: number) => textWidth(c, value, size, 800, -0.055)
    const labelWidth = (size: number) => textWidth(c, label, size * list.label, 600, -0.025)
    const most = step * 0.82
    const size = Math.min(1, list.room / (valueWidth(most) + labelWidth(most) + most * 0.28)) * most
    const x = left + 2 + valueWidth(size) + size * 0.28
    say(c, value, left, y, size, { weight: 800, ink: INKS[name], p })
    say(c, label, x, y, size * list.label, { ...pale, spacing: -0.025, p: p - 0.12 })
    if (name !== 'tools' || tall) return
    const after = x + labelWidth(size) + 18
    f.tools.top.forEach(([id], j) => logo(c, f, id, after + j * size * 0.88, y - size * 0.62, size * 0.72, 'dark', pop((p - 0.2 - j * 0.04) / 0.4)))
  })
}
