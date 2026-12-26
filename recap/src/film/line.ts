import type { Canvas2D, FactName, Format, PartName, Recap, Timetable } from '../types.js'
import { TAU, clamp, easeInOut, mix, pop } from './math.js'
import { fitSize, logo, say, tag } from './paint.js'
import { startOf } from './timetable.js'
import { heading, joined, sentence } from './words.js'

type Point = [x: number, y: number]
interface Area {
  w: number
  h: number
  /** The line comes in on the left and leaves on the right at this height. */
  y: number
}
interface Drawing {
  /** What the line does between its way in and its way out. */
  path: Point[]
  /** Lines that leave the main one or join it. */
  others?: Point[][]
  /** What stands beside the line, when this share of it is drawn. */
  more?: (c: Canvas2D, share: number, back: boolean) => void
}
/** One field of the map. The line crosses it from left to right, or back, but its picture is never mirrored. */
interface Field {
  name: Exclude<PartName, 'end'>
  x: number
  y: number
  back: boolean
  drawing: Drawing
  /** The line in this field and its length up to each point. */
  path: Point[]
  lengths: number[]
}
interface Map {
  fields: Field[]
  columns: number
  rows: number
}

const PAPER = '#f6f0e4'
const INK = '#1b1712'
const LINE = '#ff4d12'
const THICK = 15
/** Seconds that the camera needs to get to the next field. */
const MOVE = 0.75

const arc = (x: number, y: number, rx: number, ry: number, from: number, to: number, steps = 40): Point[] =>
  Array.from({ length: steps + 1 }, (_, i) => {
    const angle = mix(from, to, i / steps)
    return [x + Math.cos(angle) * rx, y + Math.sin(angle) * ry]
  })
const curve = ([x1, y1]: Point, [x2, y2]: Point, steps = 24): Point[] =>
  Array.from({ length: steps + 1 }, (_, i) => [mix(x1, x2, i / steps), mix(y1, y2, easeInOut(i / steps))])

/** The heartbeat of the year: every day, or a few days together, is a beat as high as its work. */
function beats(f: Recap, { w, h, y }: Area): Drawing {
  const n = Math.min(f.all.length, Math.floor(w / 28))
  const sums = Array.from({ length: n }, () => 0)
  f.all.forEach(([, steps], i) => (sums[Math.floor((i / f.all.length) * n)] += steps))
  const most = Math.max(1, ...sums)
  const [left, step] = [w * 0.06, (w * 0.88) / n]
  return {
    path: sums.flatMap((sum, i): Point[] => {
      const [x, up] = [left + i * step, (sum / most) * h * 0.52]
      return [[x, y], [x + step * 0.3, y - up], [x + step * 0.65, y + up * 0.36], [x + step, y]]
    }),
  }
}

/** Once around every logo, by turns above and below. */
function loops(f: Recap, logos: { id: string; name?: string }[], { w, h, y }: Area): Drawing {
  const step = (w * 0.9) / Math.max(4, logos.length)
  const r = Math.min(step * 0.84, h * 0.215)
  const at = (i: number): Point => [w / 2 + (i - (logos.length - 1) / 2) * step, y + (i % 2 ? r : -r)]
  return {
    path: logos.flatMap((_, i) => {
      const [x, middle] = at(i)
      return i % 2 ? arc(x, middle, r, r, -TAU / 4, TAU * 0.75, 48) : arc(x, middle, r, r, TAU / 4, -TAU * 0.75, 48)
    }),
    more: (c, share, back) =>
      logos.forEach(({ id, name }, i) => {
        const [x, middle] = at(i)
        const seen = (share - ((back ? logos.length - 1 - i : i) + 0.6) / (logos.length + 0.6)) * 9
        logo(c, f, id, x - r * 0.56, middle - r * (name ? 0.7 : 0.56), r * 1.12, 'light', pop(seen))
        if (name) say(c, name, x, middle + r * 0.74, r * 0.26, { ink: INK, align: 'center', opacity: clamp(seen) })
      }),
  }
}

/** From month to month, as high as the steps on a usual day. */
function climb(f: Recap, { w, h, y }: Area): Drawing {
  const { months } = f.growth!
  const most = Math.max(...months.map(({ steps }) => steps))
  const points = months.map(({ steps }, i): Point => [w * (0.12 + (0.76 * i) / (months.length - 1)), y + h * (0.32 - 0.76 * (steps / most))])
  const stops: Point[] = [[w * 0.03, y], ...points, [w * 0.97, y]]
  return {
    path: stops.slice(1).flatMap((to, i) => curve(stops[i], to)),
    more: (c, share) =>
      points.forEach(([x, up], i) => say(c, f.language.shortMonth(months[i].month), x, up + (i ? -34 : 70), Math.min(40, (w * 0.4) / months.length), { ink: INK, align: 'center', opacity: clamp(share * (points.length + 2) - i - 1) })),
  }
}

/** One line becomes many, and then one again: the helpers, or those who do the work. */
function strands(n: number, { w, h, y }: Area, names: string[] = []): Drawing {
  const lane = (i: number): Point[] => {
    const to = y + ((i + 0.5) / n - 0.5) * h * 0.86
    return [...curve([w * 0.06, y], [w * 0.34, to]), ...curve([w * 0.66, to], [w * 0.94, y])]
  }
  const middle = Math.floor(n / 2)
  return {
    path: lane(middle),
    others: Array.from({ length: n }, (_, i) => i).filter(i => i !== middle).map(lane),
    more: (c, share) => names.forEach((name, i) => say(c, name, w / 2, y + ((i + 0.5) / n - 0.5) * h * 0.86 - 30, 76, { weight: 750, ink: INK, align: 'center', opacity: clamp((share - 0.5) * 4) })),
  }
}

/** Up the stairs: how many steps the AI had made after each half hour. */
function stairs(f: Recap, { w, h, y }: Area): Drawing {
  const half = f.word!.half
  const n = Math.min(half.length, 26)
  const sums = Array.from({ length: n }, () => 0)
  half.forEach((steps, i) => (sums[Math.floor((i / half.length) * n)] += steps))
  const all = sums.reduce((a, b) => a + b, 0) || 1
  const [low, high] = [y + h * 0.36, y - h * 0.46]
  const [left, step] = [w * 0.12, (w * 0.74) / n]
  let done = 0
  const path: Point[] = [[w * 0.04, y], [w * 0.05, low], [left, low]]
  sums.forEach((steps, i) => {
    done += steps
    const up = mix(low, high, done / all)
    path.push([left + i * step, up], [left + (i + 1) * step, up])
  })
  return { path: [...path, ...curve([w * 0.9, high], [w * 0.98, y])] }
}

/** A large tick. */
const tick = (_: Recap, { w, h, y }: Area): Drawing => ({
  path: [...curve([w * 0.04, y], [w * 0.34, y]), [w * 0.46, y + h * 0.36], [w * 0.68, y - h * 0.42], ...curve([w * 0.72, y - h * 0.42], [w * 0.97, y])],
})

/** Every merged pull request is a line that joins mine. */
function rivers(f: Recap, { w, h, y }: Area): Drawing {
  const n = Math.min(f.merged, 170)
  return {
    path: [[w * 0.05, y], [w * 0.95, y]],
    others: Array.from({ length: n }, (_, i) => {
      const side = i % 2 ? 1 : -1
      const share = (Math.floor(i / 2) + 0.5) / Math.ceil(n / 2)
      const start = w * (0.02 + 0.5 * share)
      return curve([start, y + side * h * 0.46], [start + w * 0.38, y])
    }),
  }
}

/** Around the clock: the more work in an hour, the further out. */
function rounds(f: Recap, { w, h, y }: Area): Drawing {
  const most = Math.max(1, ...f.hours)
  const full = Math.min(w * 0.4, h * 0.47)
  const reach = (hour: number) => {
    const [a, b] = [f.hours[Math.floor(hour) % 24], f.hours[Math.ceil(hour) % 24]]
    return full * (0.5 + 0.3 * Math.pow(mix(a, b, easeInOut(hour % 1)) / most, 0.7))
  }
  const turns = Math.min(f.round, 5)
  // it comes in at 18 o'clock, on the left
  const path = Array.from({ length: turns * 96 + 49 }, (_, i): Point => {
    const hour = 18 + i / 4
    const r = reach(hour % 24) + (i / 96 - turns / 2) * (full * 0.42) / turns
    const angle = (hour / 24) * TAU - TAU / 4
    return [w / 2 + Math.cos(angle) * r, y + Math.sin(angle) * r]
  })
  return {
    path,
    more: (c, share) =>
      [0, 6, 12, 18].forEach((hour, i) => {
        const angle = (hour / 24) * TAU - TAU / 4
        say(c, String(hour), w / 2 + Math.cos(angle) * full * 0.2, y + Math.sin(angle) * full * 0.2 + full * 0.045, full * 0.12, { align: 'center', ink: INK, opacity: clamp(share * 6 - i) })
      }),
  }
}

/** The line is as thick as the share of the main model in each week. */
function swell(f: Recap, { w, h, y }: Area): Drawing {
  const shares = f.weeks.map(([, models]) => {
    const all = Object.values(models).reduce((a, b) => a + b, 0)
    return all ? Math.max(0, ...Object.entries(models).filter(([name]) => name === f.modelId || name === f.model).map(([, n]) => n)) / all : 0
  })
  const at = (i: number): Point => [w * (0.08 + (0.84 * i) / (shares.length - 1)), shares[i]]
  return {
    path: [[w * 0.04, y], [w * 0.96, y]],
    more: (c, share, back) => {
      c.save()
      c.beginPath()
      c.rect(back ? w * (1 - share) : 0, y - h, w * share, 2 * h)
      c.clip()
      c.beginPath()
      c.moveTo(w * 0.04, y)
      const edge = (side: number, list: number[]) => {
        let [px, py]: Point = side < 0 ? [w * 0.04, y] : [w * 0.96, y]
        for (const i of list) {
          const [x, part] = at(i)
          const to = y + side * Math.max(THICK / 2, part * h * 0.46)
          c.bezierCurveTo((px + x) / 2, py, (px + x) / 2, to, x, to)
          ;[px, py] = [x, to]
        }
        const last = side < 0 ? w * 0.96 : w * 0.04
        c.bezierCurveTo((px + last) / 2, py, (px + last) / 2, y, last, y)
      }
      const order = shares.map((_, i) => i)
      edge(-1, order)
      edge(1, order.reverse())
      c.fillStyle = LINE
      c.fill()
      c.restore()
    },
  }
}

const DRAWINGS: Record<FactName | 'intro', (f: Recap, area: Area) => Drawing> = {
  intro: (_, { w, h, y }) => ({ path: [...curve([w * 0.05, y - h * 0.42], [w * 0.36, y + h * 0.2]), ...arc(w * 0.6, y - h * 0.1, h * 0.3, h * 0.3, TAU / 4, TAU / 4 - TAU, 60), ...curve([w * 0.7, y + h * 0.2], [w * 0.97, y])] }),
  days: beats,
  growth: climb,
  tools: (f, area) => loops(f, f.tools.top.map(([id]) => ({ id })), area),
  main: (f, area) => loops(f, f.switches.map(({ tool, month }) => ({ id: tool, name: f.language.shortMonth(month) })), area),
  helpers: (f, area) => strands(Math.min(f.helpers, 60), area),
  word: stairs,
  merged: rivers,
  first: tick,
  round: rounds,
  boss: (f, area) => strands(f.boss!.work.length, area, f.boss!.work),
  model: swell,
}

const lengthsOf = (path: Point[]) => {
  let sum = 0
  return path.map(([x, y], i) => (sum += i ? Math.hypot(x - path[i - 1][0], y - path[i - 1][1]) : 0))
}

/** A field is as wide as the picture. `y` is where the camera shows it, `room` is for the whole map on the card. */
const frameOf = ({ W, H, tall, top }: Format) =>
  tall
    ? { left: 54, size: 104, words: 116, from: 280, W, H: 1000, y: top + (H - 2 * top - 1000) / 2, room: { x: 34, y: top + 330, w: W - 68, h: 760 } }
    : { left: 80, size: 108, words: 142, from: 310, W, H, y: 0, room: { x: 60, y: 404, w: W - 120, h: 470 } }

/** The line goes to and fro over the map, so that all of it fits into one picture at the end. */
function mapOf(f: Recap, T: Timetable, format: Format): Map {
  const { W, H, from, room } = frameOf(format)
  const names = T.parts.filter((name): name is Exclude<PartName, 'end'> => name !== 'end')
  const wholeIn = (columns: number) => Math.min(room.w / (columns * W), room.h / (Math.ceil(names.length / columns) * H))
  const columns = names.reduce((best, _, i) => (wholeIn(i + 1) > wholeIn(best) ? i + 1 : best), 1)
  const h = H - from - 30
  const y = from + h / 2
  const fields = names.map((name, i): Field => {
    const row = Math.floor(i / columns)
    const back = row % 2 === 1
    const column = back ? columns - 1 - (i % columns) : i % columns
    const drawing = DRAWINGS[name](f, { w: W, h, y })
    const along = <T>(list: T[]) => (back ? list.toReversed() : list)
    const [enter, leave] = along<Point>([[0, y], [W, y]])
    const path = [...(i ? [enter] : []), ...along(drawing.path)]
    if (i === names.length - 1) path.push([back ? W * 0.03 : W * 0.97, y])
    else path.push(leave)
    const turns = i % columns === columns - 1 && i < names.length - 1
    if (turns) path.push(...arc(leave[0], y + H / 2, (back ? -1 : 1) * W * 0.035, H / 2, -TAU / 4, TAU / 4, 30))
    drawing.others = drawing.others && along(drawing.others.map(along))
    return { name, x: column * W, y: row * H, back, drawing, path, lengths: lengthsOf(path) }
  })
  return { fields, columns, rows: Math.ceil(names.length / columns) }
}

function trace(c: Canvas2D, path: Point[], lengths: number[], share: number) {
  const until = share * lengths[lengths.length - 1]
  c.moveTo(...path[0])
  for (let i = 1; i < path.length; i++) {
    if (lengths[i] <= until) c.lineTo(...path[i])
    else {
      const part = (until - lengths[i - 1]) / (lengths[i] - lengths[i - 1])
      if (part > 0) c.lineTo(mix(path[i - 1][0], path[i][0], part), mix(path[i - 1][1], path[i][1], part))
      return
    }
  }
}

function paintField(c: Canvas2D, f: Recap, field: Field, p: number, length: number, format: Format, thick: number) {
  const { left, size, words, W } = frameOf(format)
  const { drawing, path, lengths, back, name } = field
  c.save()
  c.translate(field.x, field.y)
  // two rows of words, so the line keeps its room
  const all = sentence(f, name)
  const half = Math.ceil(all.length / 2)
  const rows = [all.slice(0, half), all.slice(half)].map(part => joined(f, part))
  const fits = Math.min(...rows.map(text => fitSize(c, text, size, W - 2 * left, 800)))
  rows.forEach((text, i) => say(c, text, left, words + i * size, fits, { weight: 800, ink: INK, p: p - 0.35 - i * 0.2 }))
  const share = easeInOut(p / Math.max(1.6, length * 0.72))
  c.strokeStyle = LINE
  c.lineCap = c.lineJoin = 'round'
  if (share > 0) {
    if (drawing.others) {
      const n = drawing.others.length
      c.lineWidth = Math.max(1.5, Math.min(thick, 300 / n))
      c.beginPath()
      drawing.others.forEach((other, i) => {
        const own = name === 'merged' ? easeInOut(share * 2.4 - 0.2 - (i / n) * 1.2) : share
        if (own > 0) trace(c, other, lengthsOf(other), own)
      })
      c.stroke()
    }
    c.lineWidth = thick
    c.beginPath()
    trace(c, path, lengths, share)
    c.stroke()
  }
  drawing.more?.(c, share, back)
  c.restore()
}

/** One line draws everything without a break. The camera follows it, and at the end steps back until the whole line is in the picture. */
export function line(c: Canvas2D, f: Recap, T: Timetable, t: number, format: Format) {
  const { W, H, tall, top } = format
  const frame = frameOf(format)
  const { fields, columns, rows } = f.once(`line ${format.key} ${T.parts}`, () => mapOf(f, T, format))
  c.fillStyle = PAPER
  c.fillRect(0, 0, W, H)

  const end = startOf(T, 'end')
  const k = Math.max(0, fields.findLastIndex(({ name }) => t >= startOf(T, name) - MOVE / 2))
  const e = k ? easeInOut((t - startOf(T, fields[k].name) + MOVE / 2) / MOVE) : 1
  const [from, to] = [fields[Math.max(0, k - 1)], fields[k]]
  // the card: the map under the title
  const { room } = frame
  const whole = Math.min(room.w / (columns * W), room.h / (rows * frame.H))
  const out = easeInOut((t - end + 0.2) / 1.3)
  const zoom = Math.exp(mix(0, Math.log(whole), out))
  const near = out > 0 ? (zoom - whole) / (1 - whole) : 1
  const goal: Point = [room.x + (room.w - columns * W * whole) / 2, room.y + (room.h - rows * frame.H * whole) / 2]
  const x = mix(goal[0], -mix(from.x, to.x, e), near)
  const y = mix(goal[1], frame.y - mix(from.y, to.y, e), near)
  c.save()
  c.translate(x, y)
  c.scale(zoom, zoom)
  for (const field of fields) {
    const p = t - startOf(T, field.name) + (field === fields[0] ? 0 : MOVE / 2)
    // what lies in another row does not stand in the picture until the end
    c.globalAlpha = Math.max(out, clamp(1 - Math.abs(field.y - mix(from.y, to.y, e)) / (frame.H * 0.8)))
    if (p > 0) paintField(c, f, field, p, T[field.name]![1], format, Math.min(THICK / zoom, THICK * 1.5))
  }
  c.restore()

  const p = t - end - 0.7
  if (p <= 0) return
  const left = tall ? 54 : 70
  const { over, head, why } = heading(f)
  const who = joined(f, head)
  const size = fitSize(c, who, tall ? 190 : 225, W - 2 * left, 800)
  say(c, over, left, tall ? top + 44 : 78, tall ? 31 : 30, { weight: 600, spacing: -0.01, ink: INK, p })
  say(c, who, left - size * 0.03, tall ? top + 218 : 272, size, { weight: 800, ink: INK, p: p - 0.1 })
  say(c, why, left, tall ? top + 290 : 350, fitSize(c, why, tall ? 38 : 40, W - 2 * left, 600, -0.03), { weight: 600, spacing: -0.03, ink: LINE, p: p - 0.3 })
  tag(c, f, tall ? left : W - left, tall ? top + 1112 : 76, INK, p - 0.8, { right: !tall, size: tall ? 26 : 21 })
}
