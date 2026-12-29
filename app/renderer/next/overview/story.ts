import { estimatedPortion, isEstimatedCost } from '../../lib/format'
import { localDateKey } from '../../lib/period'
import type { CombinedUsage, DailyHistoryEntry, DateRange, JointChart, OverviewAmount, OverviewBlock, OverviewSplit, OverviewTotals, MenubarPayload, Period, YieldJsonReport } from '../../lib/types'
import { dayOf, lastDayOf, shiftDays, shiftMonths } from '../frame/dates'
import { kindOfWork } from '../names'
import { ahead, changeText } from '../text'

export type SplitBy = keyof OverviewBlock['splits']
export type Measure = 'cost' | 'tokens'
export const SPLITS: readonly SplitBy[] = ['model', 'project', 'tool', 'branch', 'work']

/** What is estimated of the cost a page is about. An older command line tool knows it only of this computer. */
export const estimatedOf = (data: MenubarPayload, usage?: CombinedUsage) => Math.max(estimatedPortion(data.current), (usage?.perDevice ?? []).reduce((sum, device) => sum + (device.estimatedCostUSD ?? 0), 0))

/** Two amounts closer than this are called about the same. */
const SAME = 0.03
/** With more than this missing, nothing is said about the whole. */
const MISSING = 0.1
export const mostlyKnown = (missing: number, total: number) => missing <= total * MISSING
/** What the sessions whose files are gone cost. One that is still here can cost more today than on its day, so their sum alone leaves too little. */
export const goneCost = (block: OverviewBlock, known: number) => Math.max(0, block.flow.missing, block.total.cost - known)
const COLORS = 5

// --- what is compared with what ---

export type Than =
  | { kind: 'yesterday'; time: string }
  | { kind: 'dayBefore' }
  | { kind: 'daysBefore'; days: number }
  | { kind: 'month'; month: string }
  | { kind: 'wholeMonth'; month: string }
  | { kind: 'halves' }

export type Compared = { now: OverviewTotals; before: OverviewTotals; than: Than }

// These periods reach back so many days from today, and so touch one more.
const PRESET_DAYS: Partial<Record<Period, number>> = { week: 7, '30days': 30 }

const daysFrom = (from: string, to: string) => Math.round((dayOf(to).getTime() - dayOf(from).getTime()) / 86_400_000) + 1

/** Null when next to nothing was used in the time before, or nobody knows. */
export function comparedOf(block: OverviewBlock, period: Period, range: DateRange | null): Compared | null {
  const { total, recent, before } = block
  if (!before || before.cost < Math.max(0.005, (recent ?? total).cost / 100)) return null
  if (recent) return { now: recent, before, than: { kind: 'halves' } }
  const days = daysFrom(total.from, total.to)
  const than: Than = !range && period === 'month' && days > 1
    ? { kind: Number(before.to.slice(8)) < Number(total.to.slice(8)) ? 'wholeMonth' : 'month', month: before.from }
    : days === 1
      ? before.until ? { kind: 'yesterday', time: before.until } : { kind: 'dayBefore' }
      : { kind: 'daysBefore', days: range ? days : PRESET_DAYS[period] ?? days }
  return { now: total, before, than }
}

/** How two amounts relate, for a sentence: `by` is a share, or the factor for `times`. */
export function trendOf(now: number, before: number): { kind: 'more' | 'less' | 'same' | 'times'; by: number } {
  const change = now / before - 1
  if (change >= 9) return { kind: 'times', by: now / before }
  if (Math.abs(change) < SAME) return { kind: 'same', by: 0 }
  return { kind: change > 0 ? 'more' : 'less', by: Math.abs(change) }
}

// --- the parts of a split ---

export type Part = {
  id: string
  /** Null for all others, undefined for what nobody recorded. */
  name: string | null | undefined
  color: string
  /** Where it stands in the rows of the split. */
  row?: number
}

export const rowId = (split: SplitBy, row: { name: string | null; key?: string; project?: string }) => split === 'branch' ? `${row.project ?? ''}\u0000${row.name}` : row.key ?? row.name ?? ''

/** The five costliest get a color, after them those without a price, and keep it when a filter leaves fewer of them:
 *  `whole` is the same split without the filter. */
export function colorsOf(by: SplitBy, split: OverviewSplit, whole?: OverviewSplit): Map<string, string> {
  const colors = new Map<string, string>()
  const top = (from: OverviewSplit) => from.rows.filter(row => row.name !== null && (row.cost > 0 || row.tokens)).map(row => rowId(by, row))
  const here = new Set(top(split))
  const free = new Set(Array.from({ length: COLORS }, (_, i) => `var(--series-${i + 1})`))
  top(whole ?? split).slice(0, COLORS).forEach((id, i) => {
    const color = `var(--series-${i + 1})`
    if (here.has(id)) { colors.set(id, color); free.delete(color) }
  })
  for (const id of here) {
    const [color] = free
    if (!colors.has(id) && color) { colors.set(id, color); free.delete(color) }
  }
  return colors
}

/** What a chart of this split shows, and which of them each row belongs to. */
export function partsOf(by: SplitBy, split: OverviewSplit, colors: Map<string, string>): { parts: Part[]; partOf: (row: number) => number } {
  const several = by === 'branch' && new Set(split.rows.filter(row => row.name !== null).map(row => row.project)).size > 1
  const parts: Part[] = []
  const places = new Map<number, number>()
  let unknown = -1
  split.rows.forEach((row, i) => {
    if (row.name === null) { unknown = i; return }
    const id = rowId(by, row)
    const color = colors.get(id)
    if (!color) return
    places.set(i, parts.push({ id, name: by === 'work' ? kindOfWork(row.name) : several && row.project ? `${row.project}/${row.name}` : row.name, color, row: i }) - 1)
  })
  const others = parts.push({ id: '\u0000others', name: null, color: 'var(--series-rest)' }) - 1
  const missing = parts.push({ id: '\u0000unknown', name: undefined, color: 'var(--series-rest)' }) - 1
  return { parts, partOf: row => row === unknown && row >= 0 ? missing : places.get(row) ?? others }
}

export const hasTokens = (split: OverviewSplit) => split.rows.some(row => row.tokens !== undefined)

// --- the chart ---

export type Column = {
  at: string | number
  values: number[]
  sum: number
  /** Before anything was recorded. */
  unknown?: boolean
  /** Something was used, even if it has no price. */
  used: boolean
  /** The part of its cost that is an estimate. */
  estimated?: number
}

/** One column for each hour, day or week. Hours without use at the ends are left out. */
export function columnsOf(block: OverviewBlock, by: SplitBy, measure: Measure, parts: ReturnType<typeof partsOf>): Column[] {
  const { bucket, buckets, firstDay } = block
  const columns = buckets.map((at): Column => ({
    at, values: parts.parts.map(() => 0), sum: 0, used: false,
    ...(typeof at === 'string' && firstDay && (bucket === 'week' ? shiftDays(at, 6) : at) < firstDay ? { unknown: true } : {}),
  }))
  for (const [index, row, cost, tokens] of block.splits[by].cells) {
    const column = columns[index]
    if (!column) continue
    const value = measure === 'cost' ? cost : tokens
    column.values[parts.partOf(row)] += value
    column.sum += value
  }
  for (const [index, , cost, tokens] of block.splits.model.cells) if (columns[index] && (cost > 0 || tokens > 0)) columns[index].used = true
  for (const [index, cost] of block.estimated ?? []) if (columns[index]) columns[index].estimated = cost
  if (bucket !== 'hour') return columns
  const used = columns.filter(column => column.sum > 0).map(column => Number(column.at))
  return columns.filter(column => Number(column.at) >= Math.min(8, ...used) && Number(column.at) <= Math.max(18, ...used))
}

/** What the chart of all computers is drawn from: the computers stand where the models do. */
export const jointBlock = (block: OverviewBlock, { bucket, buckets, firstDay, unplaced, estimated, total, split }: JointChart): OverviewBlock =>
  ({ ...block, bucket, buckets, firstDay, unplaced, estimated, total: { ...block.total, cost: total.cost, tokens: total.tokens ?? 0 }, splits: { ...block.splits, model: split } })

export function peakOf(columns: Column[]): { column: Column; alone: boolean } | null {
  const used = columns.filter(column => column.sum > 0)
  if (!used.length) return null
  return { column: used.reduce((best, column) => column.sum > best.sum ? column : best), alone: used.length === 1 }
}

/** The average of a day, over the days there can be data for. Null for a few days. */
export function averageOf(block: OverviewBlock, columns: Column[]): number | null {
  if (block.bucket !== 'day') return null
  const known = columns.filter(column => !column.unknown)
  const sum = known.reduce((a, column) => a + column.sum, 0)
  return known.length > 2 && sum > 0 ? sum / known.length : null
}

// --- what changed ---

export type Move = { id: string; name: string | undefined; before: number; now: number; by: number; guess: boolean; isNew?: true }
export type Moves = {
  rows: Move[]
  /** The rest, summed. */
  others: { count: number; before: number; now: number; by: number } | null
  /** So much has no name that no name can be called the reason. */
  unsure: boolean
}

const MOVES = 5

export function movesOf(block: OverviewBlock, by: SplitBy, compared: Compared): Moves {
  const split = block.splits[by]
  const long = compared.than.kind === 'halves'
  const now = (row: { cost: number; recent?: OverviewAmount }) => long ? row.recent?.cost ?? 0 : row.cost
  const all = split.rows.map((row): Move => {
    const before = row.before?.cost ?? 0
    return { id: rowId(by, row), name: row.name === null ? undefined : by === 'work' ? kindOfWork(row.name) : row.name, before, now: now(row), by: now(row) - before, guess: isEstimatedCost(row.cost, row.estimated), ...(row.isNew ? { isNew: true } : {}) }
  })
  const tail = split.others
  const moved = all.filter(move => Math.abs(move.by) >= 0.005).sort((a, b) => Math.abs(b.by) - Math.abs(a.by))
  // One more row is shorter than "1 other".
  const shown = moved.slice(0, moved.length + (tail ? 1 : 0) > MOVES + 1 ? MOVES : moved.length)
  const rest = moved.slice(shown.length)
  const sum = (pick: (move: Move) => number) => rest.reduce((a, move) => a + pick(move), 0)
  const others = rest.length || (tail && Math.abs(now(tail) - (tail.before?.cost ?? 0)) >= 0.005)
    ? { count: rest.length + (tail?.count ?? 0), before: sum(m => m.before) + (tail?.before?.cost ?? 0), now: sum(m => m.now) + (tail ? now(tail) : 0), by: 0 }
    : null
  if (others) others.by = others.now - others.before
  const ways = [...moved.map(move => move.by), tail ? now(tail) - (tail.before?.cost ?? 0) : 0]
  const nameless = all.find(move => move.name === undefined)
  const up = ways.reduce((a, by) => a + Math.max(0, by), 0), down = ways.reduce((a, by) => a + Math.max(0, -by), 0)
  return {
    rows: shown, others,
    unsure: !!nameless && !(mostlyKnown(nameless.before, compared.before.cost) && mostlyKnown(nameless.now, compared.now.cost) && mostlyKnown(Math.abs(nameless.by), Math.max(up, down))),
  }
}

// --- from model to project to kind of work ---

export type Stop = { id: string; column: number; index: number; name: string | null; cost: number; top: number; height: number; color?: string }
export type Band = { id: string; from: Stop; to: Stop; model: number; color: string; cost: number; path: string; trips: number[] }
export type Stream = { stops: Stop[]; bands: Band[]; height: number; trips: Array<{ at: [number, number, number]; cost: number }>; bandPath: (band: Band, share: number) => string }

const STREAM_HEIGHT = 262
const STREAM_GAP = 16

/** Places every name and band. Across, the picture is 100 wide and gets stretched. */
export function streamOf(flow: OverviewBlock['flow'], colorOf: (model: string) => string | undefined): Stream {
  const trips = flow.cells.filter(cell => cell[3] > 0).map(([model, project, work, cost]) => ({ at: [model, project, work] as [number, number, number], cost }))
  const names = [flow.models, flow.projects, flow.work]
  const total = trips.reduce((a, trip) => a + trip.cost, 0)
  const columns = names.map((list, column) => {
    const sums = new Map<number, number>()
    for (const trip of trips) sums.set(trip.at[column], (sums.get(trip.at[column]) ?? 0) + trip.cost)
    return [...sums].sort((a, b) => Number(a[0] < 0) - Number(b[0] < 0) || b[1] - a[1])
      .map(([index, cost]): Stop => ({ id: `${column}:${index}`, column, index, name: list[index] ?? null, cost, top: 0, height: 0 }))
  })
  const scale = total ? (STREAM_HEIGHT - STREAM_GAP * (Math.max(...columns.map(column => column.length)) - 1)) / total : 0
  const ends = new Map<Stop, { out: number; in: number }>()
  for (const column of columns) {
    let top = (STREAM_HEIGHT - column.reduce((a, stop) => a + stop.cost * scale, 0) - STREAM_GAP * (column.length - 1)) / 2
    for (const stop of column) {
      stop.top = top
      stop.height = stop.cost * scale
      if (stop.column === 0) stop.color = (stop.name !== null && colorOf(stop.name)) || 'var(--series-rest)'
      ends.set(stop, { out: top, in: top })
      top += stop.height + STREAM_GAP
    }
  }
  const stopAt = (column: number, index: number) => columns[column].find(stop => stop.index === index)!
  const joined = new Map<string, Omit<Band, 'path'>>()
  trips.forEach((trip, i) => {
    for (const column of [0, 1]) {
      const id = [column, trip.at[column], trip.at[column + 1], trip.at[0]].join(':')
      let band = joined.get(id)
      if (!band) joined.set(id, band = { id, from: stopAt(column, trip.at[column]), to: stopAt(column + 1, trip.at[column + 1]), model: trip.at[0], color: stopAt(0, trip.at[0]).color!, cost: 0, trips: [] })
      band.cost += trip.cost
      band.trips.push(i)
    }
  })
  const bands = [...joined.values()]
  const order = (stop: Stop) => columns[stop.column].indexOf(stop)
  const byModel = (a: { model: number }, b: { model: number }) => order(stopAt(0, a.model)) - order(stopAt(0, b.model))
  const starts = new Map<string, number>()
  const stops = new Map<string, number>()
  for (const band of [...bands].sort((a, b) => order(a.from) - order(b.from) || order(a.to) - order(b.to) || byModel(a, b))) {
    const end = ends.get(band.from)!
    starts.set(band.id, end.out)
    end.out += band.cost * scale
  }
  for (const band of [...bands].sort((a, b) => order(a.to) - order(b.to) || order(a.from) - order(b.from) || byModel(a, b))) {
    const end = ends.get(band.to)!
    stops.set(band.id, end.in)
    end.in += band.cost * scale
  }
  const bandPath = (band: Omit<Band, 'path'>, share: number) => {
    const left = band.from.column * 50, right = left + 50, middle = left + 25
    const height = Math.max(0.75, band.cost * scale * share)
    const y0 = starts.get(band.id)!, y1 = stops.get(band.id)!
    const at = (value: number) => value.toFixed(1)
    return `M${left} ${at(y0)}C${middle} ${at(y0)} ${middle} ${at(y1)} ${right} ${at(y1)}V${at(y1 + height)}C${middle} ${at(y1 + height)} ${middle} ${at(y0 + height)} ${left} ${at(y0 + height)}Z`
  }
  return { stops: columns.flat(), bands: bands.map(band => ({ ...band, path: bandPath(band, 1) })), height: STREAM_HEIGHT, trips, bandPath }
}

// --- models side by side ---

export type ModelRow = {
  name: string
  cost: number
  estimated?: number
  /** Null for a model that only worked for helpers. */
  perPrompt: number | null
  /** Null without a single edit. */
  firstTry: number | null
  work: { name: string; share: number } | null
}

export function modelRows(block: OverviewBlock): ModelRow[] {
  const known = new Map(block.models.map(model => [model.name, model]))
  return block.splits.model.rows.filter(row => row.name !== null && row.cost > 0).map(row => {
    const model = known.get(row.name!)
    return {
      name: row.name!, cost: row.cost, ...(row.estimated ? { estimated: row.estimated } : {}),
      perPrompt: model?.prompts ? model.promptCost / model.prompts : null,
      firstTry: model?.editTurns ? model.oneShotTurns / model.editTurns : null,
      work: model?.work ?? null,
    }
  })
}

/** Only models with a fair part of the cost and enough prompts are held against each other. */
export function promptPrices(block: OverviewBlock): { kind: 'none' } | { kind: 'one'; name: string; cost: number } | { kind: 'same' } | { kind: 'sameTwo'; high: string; low: string } | { kind: 'apart'; high: string; low: string; times: number } {
  const total = block.total.cost
  const prompts = new Map(block.models.map(model => [model.name, model.prompts]))
  const rows = modelRows(block)
  const fair = rows.filter(row => row.perPrompt && row.cost > total * 0.08 && prompts.get(row.name)! >= 5).sort((a, b) => b.perPrompt! - a.perPrompt!)
  const high = fair[0], low = fair.at(-1)
  if (!high || !low) return { kind: 'none' }
  if (high === low) return { kind: 'one', name: high.name, cost: high.perPrompt! }
  const times = high.perPrompt! / low.perPrompt!
  const close = (a: number, b: number) => a / b < 1.15 && b / a < 1.15
  if (close(times, 1)) {
    if (rows.every(row => row.perPrompt === null || (close(row.perPrompt, high.perPrompt!) && close(row.perPrompt, low.perPrompt!)))) return { kind: 'same' }
    return fair.length === 2 ? { kind: 'sameTwo', high: high.name, low: low.name } : { kind: 'none' }
  }
  return { kind: 'apart', high: high.name, low: low.name, times }
}

// --- when ---

export type HourGrid = { hours: number[]; rows: Array<{ day?: string; weekday?: number; cells: number[]; sum: number; /** What of it is an estimate. Null when only the whole is known to hold some. */ guessed: number[] | null }>; max: number; best: { from: number; share: number }; missing: boolean }

/** One row for each day, or the average of each weekday when there are many days. */
export function hourGrid(block: OverviewBlock): HourGrid | null {
  const { hours, firstDay } = block
  const all = new Array<number>(24).fill(0)
  for (const [, hour, cost] of hours.cells) all[hour] += cost
  const total = all.reduce((a, cost) => a + cost, 0)
  if (!(total > 0)) return null
  const used = all.flatMap((cost, hour) => cost > 0 ? [hour] : [])
  const first = Math.min(8, ...used), last = Math.max(19, ...used)
  const span = Array.from({ length: last - first + 1 }, (_, i) => first + i)
  const times = new Array<number>(7).fill(0)
  if (!hours.days) {
    const start = firstDay && firstDay > hours.from ? firstDay : hours.from
    for (let day = start; day <= hours.to; day = shiftDays(day, 1)) times[(dayOf(day).getDay() + 6) % 7]++
  }
  const marked = Boolean(block.estimated) || hours.cells.some(cell => cell[3])
  const rows = Array.from({ length: hours.days?.length ?? 7 }, (_, i) => ({ ...(hours.days ? { day: hours.days[i] } : { weekday: i }), cells: span.map(() => 0), sum: 0, guessed: marked ? span.map(() => 0) : null }))
  for (const [row, hour, cost, estimated = 0] of hours.cells) {
    const value = cost / (hours.days ? 1 : Math.max(1, times[row]))
    rows[row].cells[hour - first] += value
    rows[row].sum += value
    if (rows[row].guessed) rows[row].guessed[hour - first] += estimated * value / cost
  }
  const whole = total + hours.missing
  let best = { from: first, share: 0 }
  for (const hour of span.slice(0, -2)) {
    const share = (all[hour] + all[hour + 1] + all[hour + 2]) / whole
    if (share > best.share) best = { from: hour, share }
  }
  return { hours: span, rows, max: Math.max(...rows.flatMap(row => row.cells)), best, missing: !mostlyKnown(hours.missing, whole) }
}

// --- this month ---

export type MonthCourse = { month: string; days: number; now: number[]; before: number[] | null; soFar: number; end: number; beforeByNow: number | null; /** How many days the forecast rests on. Too few make none, and neither do uneven ones. */ basis: number; /** The last days differ so much that the end could be anything. */ uneven: boolean }

const PACE_DAYS = 7
const FEWEST_PACE_DAYS = 3
const MISS = 1 / 3

/** Where this month ends if its remaining days cost the average of the last seven. */
export function monthCourse(daily: Array<Pick<DailyHistoryEntry, 'date' | 'cost'>>, firstDay: string | null, now: Date): MonthCourse {
  const today = localDateKey(now), month = today.slice(0, 7), before = shiftMonths(month, -1)
  const costs = new Map(daily.map(day => [day.date, day.cost]))
  const running = (of: string, until: string) => {
    const sums: number[] = []
    let sum = 0
    for (let day = `${of}-01`; day <= until; day = shiftDays(day, 1)) sums.push(sum += costs.get(day) ?? 0)
    return sums
  }
  const days = Number(lastDayOf(month).slice(8)), own = running(month, today), soFar = own.at(-1) ?? 0
  // A month recorded only in part is no measure.
  const other = firstDay && firstDay <= `${before}-01` ? running(before, lastDayOf(before)) : null
  const known = other && other.at(-1)! > 0 ? other : null
  const first = firstDay ?? daily[0]?.date ?? today, left = days - now.getDate()
  const recent = Array.from({ length: PACE_DAYS }, (_, i) => shiftDays(today, -i)).filter(day => day >= first).map(day => costs.get(day) ?? 0)
  const count = recent.length, enough = count >= FEWEST_PACE_DAYS, average = recent.reduce((a, cost) => a + cost, 0) / count
  const end = soFar + average * left
  // How far the days left usually end up from that average, by how much the last ones differ.
  const spread = Math.sqrt(recent.reduce((a, cost) => a + (cost - average) ** 2, 0) / (count - 1))
  const uneven = enough && spread * Math.sqrt(left * (1 + left / count)) > end * MISS
  const basis = enough && !uneven ? count : 0
  return {
    month, days, now: own, before: known, soFar, end: basis ? end : soFar, basis, uneven,
    beforeByNow: known ? known[Math.min(own.length, known.length) - 1] : null,
  }
}

// --- did it ship ---

export type Shipped = { commits: number; perCommit: number | null; parts: Array<{ id: 'committed' | 'notShipped' | 'reverted' | 'unclear'; share: number; cost: number }>; known: number }

export function shippedOf(report: YieldJsonReport): Shipped | null {
  const { summary } = report
  const total = summary.total.costUSD
  if (!(total > 0)) return null
  const commits = report.details.reduce((sum, detail) => sum + detail.commitCount, 0)
  const unclear = (summary.ambiguous?.costUSD ?? 0) + (summary.untracked?.costUSD ?? 0)
  const part = (id: Shipped['parts'][number]['id'], cost: number) => ({ id, cost, share: cost / total })
  return {
    commits, perCommit: commits ? total / commits : null, known: 1 - unclear / total,
    parts: [part('committed', summary.productive.costUSD), part('notShipped', summary.abandoned.costUSD), part('reverted', summary.reverted.costUSD), part('unclear', unclear)].filter(entry => entry.cost > 0),
  }
}
