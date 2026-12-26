import type { Canvas2D, FactName, Format, PartName, Recap, Timetable } from '../types.js'
import { TAU, clamp, css, easeInOut, easeOut, mix, number, plural, pop, ramp } from './math.js'
import { bands, box, dot, fitSize, logo, say, tag } from './paint.js'

interface Area {
  x: number
  y: number
  w: number
  h: number
}
/** A picture fills its area `p` seconds after the poster came. */
type Picture = (c: Canvas2D, f: Recap, area: Area, p: number) => void
interface Poster {
  ground: string
  ink: string
  /** The sentence, line by line. */
  lines: (f: Recap) => string[]
  /** The same on a small poster. */
  short: (f: Recap) => [big: string, label: string]
  picture?: Picture
}

/** Every day is a square: the more work, the darker. The last days in a row are lit. */
const calendar: Picture = (c, f, { x, y, w, h }, p) => {
  const n = f.all.length
  const columns = Math.max(1, Math.round(Math.sqrt((n * w) / h)))
  const cell = Math.min(w / columns, h / Math.ceil(n / columns))
  f.all.forEach(([, steps], i) => {
    const e = pop((p - (i / n) * 1.1) / 0.35)
    if (e <= 0) return
    const side = cell * 0.84 * e
    const lit = f.streak >= 5 && i >= n - f.streak
    const color = lit && p > 1.5 + ((i - n + f.streak) / f.streak) * 0.7 ? '#ff4d12' : `rgba(28,16,56,${steps ? 0.25 + 0.75 * f.rank[i] : 0.07})`
    c.fillStyle = color
    box(c, x + (i % columns) * cell + (cell - side) / 2, y + Math.floor(i / columns) * cell + (cell - side) / 2, side, side, side * 0.22)
    c.fill()
  })
}

/** The logos fall into a pile. The more days with a tool, the larger. */
const pile: Picture = (c, f, area, p) => {
  const { x, y, w, h } = area
  const balls = f.once(`pile ${Math.round(w)} ${Math.round(h)}`, () => {
    const most = f.tools.top[0]?.[2] || 1
    const raw = f.tools.top.map(([id, , days]) => ({ id, r: 0.34 + 0.66 * Math.sqrt(days / most) }))
    const scale = Math.sqrt((0.62 * w * h) / raw.reduce((sum, { r }) => sum + Math.PI * r * r, 0))
    const list = raw.map(({ id, r }, i) => ({ id, r: Math.min(r * scale, w * 0.3, h * 0.3), x: w * (0.5 + 0.2 * Math.sin(i * 2.4)), y: -h * 0.3 * i }))
    for (let round = 0; round < 900; round++) {
      for (const a of list) {
        a.y += h / 260
        a.x += (w / 2 - a.x) * 0.004
        for (const b of list) {
          if (a === b) continue
          const [dx, dy] = [a.x - b.x, a.y - b.y]
          const distance = Math.hypot(dx, dy) || 1
          const deep = a.r + b.r - distance
          if (deep <= 0) continue
          a.x += (dx / distance) * deep * 0.5
          a.y += (dy / distance) * deep * 0.5
          b.x -= (dx / distance) * deep * 0.5
          b.y -= (dy / distance) * deep * 0.5
        }
      }
      for (const a of list) {
        a.x = clamp(a.x, a.r, w - a.r)
        a.y = Math.min(a.y, h - a.r)
      }
    }
    return list
  })
  balls.forEach((ball, i) => {
    const u = clamp((p - i * 0.14) / 0.55)
    if (u <= 0) return
    const drop = 1 - u * u
    const size = ball.r * 1.72
    logo(c, f, ball.id, x + ball.x - size / 2, y + ball.y - size / 2 - drop * (y + ball.y + size), size, 'light')
  })
}

/** One line for each helper, all from one point and at the same time. */
const fan: Picture = (c, f, { x, y, w, h }, p) => {
  const n = f.helpers
  const gap = h / n
  const radius = Math.min(gap * 0.36, w * 0.06)
  const from = { x: x + radius * 1.6, y: y + h / 2 }
  const reach = easeInOut((p - 0.2) / 1.1)
  c.lineWidth = Math.max(2, radius * 0.34)
  c.lineCap = 'round'
  c.strokeStyle = '#ffffff'
  c.save()
  c.beginPath()
  c.rect(x, y - h, (w + radius) * reach, 3 * h)
  c.clip()
  c.beginPath()
  for (let i = 0; i < n; i++) {
    const to = y + gap * (i + 0.5)
    c.moveTo(from.x, from.y)
    c.bezierCurveTo(from.x + w * 0.42, from.y, from.x + w * 0.3, to, x + w - radius * 2.4, to)
  }
  c.stroke()
  c.restore()
  c.fillStyle = '#ffd02e'
  dot(c, from.x, from.y, radius * 1.5 * pop(p / 0.4))
  for (let i = 0; i < n; i++) dot(c, x + w - radius * 1.4, y + gap * (i + 0.5), radius * pop((p - 1.05 - i * 0.02) / 0.35))
}

/** One dot for every step, as far as anybody can see single dots. */
const steps: Picture = (c, f, { x, y, w, h }, p) => {
  const n = Math.min(f.oneWord, 8000)
  const columns = Math.max(1, Math.round(Math.sqrt((n * w) / h)))
  const cell = Math.min(w / columns, h / Math.ceil(n / columns))
  const shown = Math.floor(n * easeInOut((p - 0.5) / 2))
  c.fillStyle = '#1a1410'
  c.beginPath()
  for (let i = 0; i < shown; i++) {
    const [cx, cy] = [x + ((i % columns) + 0.5) * cell, y + (Math.floor(i / columns) + 0.5) * cell]
    c.moveTo(cx + cell * 0.32, cy)
    c.arc(cx, cy, cell * 0.32, 0, TAU)
  }
  c.fill()
}

/** Every pull request is a line, and all of them end in one. */
const merge: Picture = (c, f, { x, y, w, h }, p) => {
  const n = Math.min(f.merged, 260)
  const at = { x: x + w * 0.74, y: y + h * 0.5 }
  const grow = easeInOut((p - 0.1) / 1.5)
  c.save()
  c.beginPath()
  c.rect(x, y - h, w * 0.74 * grow, 3 * h)
  c.clip()
  c.lineWidth = Math.max(1.2, Math.min(9, (h / n) * 0.55))
  for (let i = 0; i < n; i++) {
    const share = n > 1 ? i / (n - 1) : 0.5
    c.strokeStyle = css(ramp(['#ffd02e', '#7df0b8', '#21c98a', '#7df0b8', '#ffd02e'], share))
    const from = y + h * (0.03 + share * 0.94)
    c.beginPath()
    c.moveTo(x, from)
    c.bezierCurveTo(x + w * 0.4, from, x + w * 0.4, at.y, at.x, at.y)
    c.stroke()
  }
  c.restore()
  const trunk = easeOut((p - 1.4) / 0.5)
  c.fillStyle = '#ffffff'
  if (trunk > 0) c.fillRect(at.x, at.y - w * 0.018, w * 0.3 * trunk, w * 0.036)
  dot(c, at.x, at.y, w * 0.06 * pop((p - 1.3) / 0.4))
}

/** The 24 hours of a day as petals. The more work in an hour, the longer. */
const clock: Picture = (c, f, { x, y, w, h }, p) => {
  const [cx, cy] = [x + w / 2, y + h / 2]
  const full = Math.min(w, h) * 0.55
  const inner = full * 0.26
  const most = Math.max(1, ...f.hours)
  f.hours.forEach((n, hour) => {
    const e = pop((p - 0.1 - hour * 0.05) / 0.4)
    if (e <= 0) return
    const reach = inner + (full - inner) * (0.18 + 0.82 * Math.pow(n / most, 0.7)) * e
    const [from, to] = [hour, hour + 0.84].map(at => -Math.PI / 2 + (at / 24) * TAU)
    c.fillStyle = css(ramp(['#5b3df5', '#ff5fa2', '#ffd02e', '#ff5fa2', '#5b3df5'], (hour + 0.5) / 24))
    c.beginPath()
    c.arc(cx, cy, reach, from, to)
    c.arc(cx, cy, inner, to, from, true)
    c.fill()
  })
}

const weeks: Picture = (c, f, { x, y, w, h }, p) => bands(c, f, x, y, w, h, p, h * 0.075)

const POSTERS: Record<FactName | 'intro', Poster> = {
  intro: { ground: '#ff5316', ink: '#fff6ea', lines: f => [f.title, 'with AI.'], short: f => [f.title, 'with AI'] },
  days: {
    ground: '#cdbcff',
    ink: '#1c1038',
    lines: f => ['I built on', `${f.days} ${plural(f.days, 'day')}.`, ...(f.streak >= 5 ? [`${f.streak} in a row.`] : [])],
    short: f => (f.streak >= 5 ? [String(f.streak), 'days in a row'] : [String(f.days), plural(f.days, 'day')]),
    picture: calendar,
  },
  tools: { ground: '#fff1d6', ink: '#1a1410', lines: f => [`${f.tools.n} AI tools.`, 'One of me.'], short: f => [String(f.tools.n), 'AI tools'], picture: pile },
  helpers: { ground: '#2b50ff', ink: '#ffffff', lines: f => ['I ran', `${f.helpers} helpers`, 'at once.'], short: f => [String(f.helpers), 'helpers at once'], picture: fan },
  word: {
    ground: '#ffc91f',
    ink: '#1a1410',
    lines: f => ['One word', 'from me.', `${number(f.oneWord)} steps`, 'from my AI.'],
    short: f => [number(f.oneWord), 'steps from 1 word'],
    picture: steps,
  },
  merged: { ground: '#075c3c', ink: '#ffffff', lines: f => [`${number(f.merged)} pull`, 'requests', 'merged.'], short: f => [number(f.merged), 'PRs merged'], picture: merge },
  round: { ground: '#140f2e', ink: '#ffffff', lines: f => [`${f.round} days,`, 'all 24 hours.'], short: f => [String(f.round), 'days, 24 hours'], picture: clock },
  model: { ground: '#ffc4dc', ink: '#2a1230', lines: f => ['Mostly with', `${f.model}.`], short: f => [f.model, 'most of the time'], picture: weeks },
}

/** Seconds in which one poster pushes the other away. */
const PUSH = 0.6

/** Where the picture stands: right of the words when there is room, otherwise below them. */
function areaOf(name: string, w: number, h: number, below: number, foot: number): Area {
  if (name === 'model') return { x: 0, y: below, w, h: h - below }
  if (w > h) return { x: w * 0.5, y: h * 0.07, w: w * 0.45, h: h * 0.86 }
  return { x: w * 0.07, y: below, w: w * 0.86, h: h - foot - below - w * 0.07 }
}

/** `head` and `foot` stay free of words and pictures: there a story shows the account name and the reply line. */
function paintPoster(c: Canvas2D, f: Recap, name: FactName | 'intro', w: number, h: number, p: number, head: number, foot: number) {
  const { ground, ink, lines, picture } = POSTERS[name]
  c.fillStyle = ground
  c.fillRect(0, 0, w, h)
  const isWide = w > h
  const isIntro = name === 'intro'
  const left = w * (isWide ? 0.05 : 0.07)
  const text = lines(f)
  const room = isIntro || name === 'model' || !isWide ? w - 2 * left : w * 0.41
  const most = isWide ? h * (isIntro ? 0.42 : 0.17) : w * (isIntro ? 0.4 : 0.135)
  const size = Math.min(...text.map(line => fitSize(c, line, most, room, 800)))
  const step = size * 0.96
  const y = isIntro ? (h - step * text.length) / 2 : head + (isWide ? h * 0.1 : w * 0.08)
  picture?.(c, f, areaOf(name, w, h, y + step * text.length + w * 0.03, foot), p - 0.45)
  text.forEach((line, i) => say(c, line, left, y + size * 0.76 + i * step, size, { weight: 800, ink, p: p - 0.1 - i * 0.2 }))
}

function paintSmall(c: Canvas2D, f: Recap, name: FactName, w: number, h: number) {
  const { ground, ink, short, picture } = POSTERS[name]
  c.fillStyle = ground
  c.fillRect(0, 0, w, h)
  const left = w * 0.08
  const [big, label] = short(f)
  const size = fitSize(c, big, h * 0.24, w - 2 * left, 800)
  const small = fitSize(c, label, h * 0.066, w - 2 * left, 650, -0.02)
  const y = h * 0.05 + size * 0.8
  say(c, big, left, y, size, { weight: 800, ink })
  say(c, label, left, y + small * 1.5, small, { weight: 650, spacing: -0.02, ink })
  picture?.(c, f, name === 'model' ? { x: 0, y: h * 0.44, w, h: h * 0.56 } : { x: left, y: h * 0.4, w: w - 2 * left, h: h * 0.54 }, 9)
}

/** How the wall is hung: a small poster for each fact, in rows that are all full. */
function hang({ W, H, tall, top }: Format, n: number): Area[] {
  const left = tall ? 54 : 70
  const gap = 16
  const [y, height] = tall ? [top + 396, 660] : [424, 392]
  const rows = tall && n > 3 ? [Math.floor(n / 2), Math.ceil(n / 2)] : [n]
  const h = (height - gap * (rows.length - 1)) / rows.length
  return rows.flatMap((columns, row) => {
    const w = Math.min((W - 2 * left - gap * (columns - 1)) / columns, H * 0.55)
    return Array.from({ length: columns }, (_, i) => ({ x: left + i * (w + gap), y: y + row * (h + gap), w, h }))
  })
}

/** Each fact is a poster that fills the picture, and pushes the one before away. At the end all of them hang on one wall. */
export function posters(c: Canvas2D, f: Recap, T: Timetable, t: number, format: Format) {
  const { W, H, tall, top } = format
  const names = T.parts.filter((name): name is Exclude<PartName, 'end'> => name !== 'end')
  const startOf = (name: PartName) => T[name]![0]
  const within = ({ x, y, w, h }: Area, radius: number, paint: () => void) => {
    c.save()
    c.translate(x, y)
    box(c, 0, 0, w, h, radius)
    c.clip()
    paint()
    c.restore()
  }
  const show = (name: FactName | 'intro', x: number) =>
    within({ x, y: 0, w: W, h: H }, 0, () => paintPoster(c, f, name, W, H, t - startOf(name), top, top))
  const end = startOf('end')
  if (t < end) {
    const i = Math.max(0, names.findLastIndex(name => t >= startOf(name) - PUSH / 2))
    const pushed = i ? easeInOut((t - startOf(names[i]) + PUSH / 2) / PUSH) : 1
    if (pushed < 1) show(names[i - 1], -W * pushed)
    show(names[i], W * (1 - pushed))
    return
  }

  const p = t - end
  const ink = '#1c1038'
  const left = tall ? 54 : 70
  c.fillStyle = '#f4ecff'
  c.fillRect(0, 0, W, H)
  const facts = names.filter((name): name is FactName => name !== 'intro')
  const places = hang(format, facts.length)
  const back = easeInOut(p / 0.9)
  facts.forEach((name, i) => {
    const isLast = i === facts.length - 1
    const e = isLast ? 1 : easeOut((p - 0.45 - (facts.length - i) * 0.06) / 0.6)
    const { w, h, y } = places[i]
    if (e > 0) within({ ...places[i], y: y + (1 - e) * (H - y) }, 10, () => paintSmall(c, f, name, w, h))
  })
  const last = facts[facts.length - 1]
  if (back < 1) {
    const to = places[facts.length - 1]
    const [w, h] = [mix(W, to.w, back), mix(H, to.h, back)]
    c.globalAlpha = clamp((1 - back) * 3)
    within({ x: to.x * back, y: to.y * back, w, h }, 10 * back, () => paintPoster(c, f, last, w, h, 9, top * (1 - back), top * (1 - back)))
    c.globalAlpha = 1
  }
  const who = `The ${f.who.name}`
  const size = fitSize(c, who, tall ? 190 : 210, W - 2 * left, 800)
  const why = fitSize(c, f.who.why, tall ? 38 : 42, W - 2 * left, 600, -0.03)
  say(c, `${f.title} with AI`, left, tall ? top + 44 : 82, tall ? 31 : 32, { weight: 600, spacing: -0.01, ink, p: p - 0.7 })
  say(c, who, left - size * 0.03, tall ? top + 230 : 270, size, { weight: 800, ink, p: p - 0.8 })
  say(c, f.who.why, left, tall ? top + 310 : 346, why, { weight: 600, spacing: -0.03, ink: '#ff4d12', p: p - 1.05 })
  tag(c, f, left, tall ? top + 1102 : 866, ink, p - 1.4, { size: tall ? 26 : 21 })
}
