import { localDateKey } from '../../lib/period'
import type { DateRange, PeriodContribution, PeriodDiffReport, PeriodDimension } from '../../lib/types'
import { defaultSevenRanges, persist, readPersisted, STORAGE_KEY } from '../../sections/PeriodCompare'
import { dayOf, lastDayOf, shiftDays, shiftMonths } from '../frame/dates'

const DAY = 86_400_000
export const daysIn = ({ from, to }: DateRange) => from > to ? 0 : Math.round((dayOf(to).getTime() - dayOf(from).getTime()) / DAY) + 1
export const sameDays = (x: DateRange, y: DateRange) => x.from === y.from && x.to === y.to

// --- which days, and what was looked at last ---

export type Lens = 'projects' | 'models' | 'tools' | 'branches' | 'work'
export type View = 'raw' | 'perDay' | 'per100Calls'
export const LENSES: ReadonlyArray<{ lens: Lens; by: PeriodDimension }> = [{ lens: 'projects', by: 'project' }, { lens: 'models', by: 'model' }, { lens: 'tools', by: 'tool' }, { lens: 'branches', by: 'branch' }, { lens: 'work', by: 'work' }]
export type Choice = { last7: boolean; before: DateRange; now: DateRange; lens: Lens; view: View }

/** What the page of today saved, which knows two of the lenses. The last 7 days move on with the date. */
export function readChoice(): Choice {
  const saved = readPersisted(), fresh = defaultSevenRanges()
  let lens: unknown
  try { lens = (JSON.parse(globalThis.localStorage?.getItem(STORAGE_KEY) ?? 'null') as { lens?: unknown } | null)?.lens } catch { /* nothing saved */ }
  const own = saved?.preset === 'custom'
  return {
    last7: !own, before: own ? saved.rangeA : fresh.rangeA, now: own ? saved.rangeB : fresh.rangeB,
    lens: LENSES.find(entry => entry.lens === lens)?.lens ?? 'projects', view: saved?.view ?? 'raw',
  }
}

export function keepChoice({ last7, before, now, lens, view }: Choice): void {
  persist({ preset: last7 ? 'last7' : 'custom', rangeA: before, rangeB: now, lens: lens as 'projects', view })
}

/** As many days, ending where `range` begins. */
export const justBefore = (range: DateRange): DateRange => ({ from: shiftDays(range.from, -daysIn(range)), to: shiftDays(range.from, -1) })

/** The same days of the month before. Whole months stay whole. */
export function monthEarlier({ from, to }: DateRange): DateRange {
  const back = (day: string, last: boolean) => {
    const month = shiftMonths(day.slice(0, 7), -1), end = lastDayOf(month)
    return last || `${month}${day.slice(7)}` > end ? end : `${month}${day.slice(7)}`
  }
  return { from: back(from, false), to: back(to, from.endsWith('-01') && to === lastDayOf(to.slice(0, 7))) }
}

export type Against = 'before' | 'month'
export function againstOf(before: DateRange, now: DateRange): Against | null {
  return sameDays(before, justBefore(now)) ? 'before' : sameDays(before, monthEarlier(now)) ? 'month' : null
}

// --- what can be held against what ---

/** Past this part of a period, what is missing could turn the answer around. */
const TOO_MUCH = 0.1

export type Half = {
  range: DateRange
  /** Days CodeBurn can know about: none before its first one. */
  known: number
  /** Today is one of them, and not over. */
  running: boolean
  cost: number
  sessions: number
  calls: number
  /** Cost of a whole day on average, today left out. */
  perDay: number | null
  /** Known only as a day's total: the sessions are gone. In none of the numbers. */
  gone: number
  /** Part of the calls with a known price. */
  priced: number | null
}

export type Basis = {
  before: Half
  now: Half
  /** Days in both. */
  overlap: DateRange | null
  /** Both have as many whole days, so their totals can be compared. Else it takes the average day. */
  even: boolean
  /** Why no difference is named: a period has no record, cost without its sessions, or calls without a price. */
  unsure: 'unknown' | 'gone' | 'unpriced' | null
  /** The day the numbers were read. */
  today: string
}

export function basisOf(report: PeriodDiffReport, today = localDateKey(new Date())): Basis {
  const half = (side: 'A' | 'B'): Half => {
    const range = { from: report[`range${side}`].from, to: report[`range${side}`].to }, { cost, calls } = report.totals[side], sessions = report.listedSessions?.[side] ?? report.totals[side].sessions
    const known = daysIn({ from: report.firstDay && report.firstDay > range.from ? report.firstDay : range.from, to: range.to < today ? range.to : today })
    const running = known > 0 && range.to >= today, whole = running ? known - 1 : known
    const now = running ? report.daily[side].find(day => day.date === today)?.cost ?? 0 : 0
    return { range, known, running, cost, sessions, calls, perDay: whole > 0 ? (cost - now) / whole : null, gone: report.history?.aggregateOnly[side] ?? 0, priced: known > 0 ? report.coverage[`pricingCoverage${side}`] : null }
  }
  const before = half('A'), now = half('B'), both = [before, now]
  const from = before.range.from > now.range.from ? before.range.from : now.range.from, to = before.range.to < now.range.to ? before.range.to : now.range.to
  return {
    today, before, now, overlap: from <= to ? { from, to } : null,
    even: before.known === now.known && !before.running && !now.running,
    unsure: both.some(({ known }) => known === 0) ? 'unknown'
      : both.some(({ gone, cost }) => gone > TOO_MUCH * (gone + cost)) ? 'gone'
        : both.some(({ priced }) => priced !== null && priced < 1 - TOO_MUCH) ? 'unpriced' : null,
  }
}

/** Whether a change in this direction can be named. What is not over can still grow. */
export const holds = ({ before, now, unsure }: Basis, by: number) => !unsure && !(by > 0 ? before : now).running

// --- one reason at a time ---

export type Reason = 'sessions' | 'length' | 'price'
export type Step = { reason: Reason; from: number; to: number; by: number }

/** Cost is sessions × calls in each × cost of a call. Each of the three gets the part of the difference it stands
 *  for, by its share of the growth, so the parts add up to all of it (logarithmic mean split). */
export function stepsOf({ before, now }: Basis): { was: number; is: number; steps: Step[] } | null {
  if (![before.cost, before.sessions, before.calls, now.cost, now.sessions, now.calls].every(value => value > 0)) return null
  const daily = before.known !== now.known
  // How many sessions the whole days alone had is not known.
  if (daily && (before.running || now.running)) return null
  const was = before.cost / (daily ? before.known : 1), is = now.cost / (daily ? now.known : 1)
  const size = Math.abs(is / was - 1) < 1e-9 ? was : (is - was) / Math.log(is / was)
  const step = (reason: Reason, from: number, to: number): Step => ({ reason, from, to, by: size * Math.log(to / from) })
  return {
    was, is, steps: [
      step('sessions', before.sessions / (daily ? before.known : 1), now.sessions / (daily ? now.known : 1)),
      step('length', before.calls / before.sessions, now.calls / now.sessions),
      step('price', before.cost / before.calls, now.cost / now.calls),
    ],
  }
}

/** The step that did the most in the direction the cost went. Under a hundredth it went nowhere. */
export function mainReason({ was, is, steps }: { was: number; is: number; steps: Step[] }): Step | null {
  if (Math.abs(is - was) < 0.01 * Math.max(is, was)) return null
  return steps.filter(step => step.by * (is - was) > 0).sort((x, y) => Math.abs(y.by) - Math.abs(x.by))[0] ?? null
}

// --- day by day ---

/** Running totals. Days before the first known one, and days still to come, have none. */
export function runningTotal(days: Array<{ date: string; cost: number }>, firstDay: string | undefined, today = localDateKey(new Date())): Array<number | null> {
  let total = 0
  return days.map(({ date, cost }) => { total += cost; return date > today || (firstDay !== undefined && date < firstDay) ? null : total })
}

export type Course = { kind: 'above' | 'below'; /** Since this day of the period; from the start without it. */ since?: number } | null

/** On which side of the other running total this one is, and since when. */
export function courseOf(before: Array<number | null>, now: Array<number | null>): Course {
  const by = now.slice(0, before.length).map((total, i) => total === null || before[i] === null ? null : total - before[i]!)
  let last = by.length - 1
  while (last >= 0 && by[last] === null) last--
  if (last < 0 || Math.abs(by[last]!) < 0.005) return null
  const up = by[last]! > 0
  let since = last
  while (since > 0 && by[since - 1] !== null && (up ? by[since - 1]! > 0 : by[since - 1]! < 0)) since--
  // One of them starts later than the other.
  if (since > 0 && by[since - 1] === null) return null
  return { kind: up ? 'above' : 'below', ...(since > 0 ? { since } : {}) }
}

// --- who is behind it ---

export type Mover = { key: string; row: PeriodContribution; was: number | null; is: number | null; by: number }

/** Each row by the chosen measure, the biggest change first and what no call says at the end. A side without calls
 *  has no cost for 100 of them. */
export function moversOf(rows: PeriodContribution[], view: View, { before, now }: Basis): Mover[] {
  const on = (half: Half, cost: number, calls: number) => half.known === 0 ? null : view === 'per100Calls' ? (calls > 0 ? cost / calls * 100 : null) : view === 'perDay' ? cost / half.known : cost
  return rows.map(row => {
    const was = on(before, row.costA, row.callsA), is = on(now, row.costB, row.callsB)
    return { key: row.key, row, was, is, by: view === 'per100Calls' && (was === null || is === null) ? 0 : (is ?? 0) - (was ?? 0) }
  }).sort((x, y) => Number(!x.key) - Number(!y.key) || Math.abs(y.by) - Math.abs(x.by))
}

/** Folder names, longer where two projects share one. */
export function placeNames(keys: string[], short: (key: string, parts: number) => string): Map<string, string> {
  const names = new Map(keys.map(key => [key, short(key, 1)]))
  for (let parts = 2; parts <= 4; parts++) {
    const used = new Map<string, number>()
    for (const name of names.values()) used.set(name, (used.get(name) ?? 0) + 1)
    for (const [key, name] of names) if (used.get(name)! > 1) names.set(key, short(key, parts))
  }
  return names
}
