import { isEstimatedCost, toUsd } from '../../lib/format'
import { localDateKey } from '../../lib/period'
import type { LinesLeftOut, LinesReport, ResultsJson, YieldEvidence } from '../../lib/types'
import { dayOf } from '../frame/dates'
import { sureOf, type Sure } from '../optimize/story'
import { RECORDED, wonOf, type Worth } from '../plans/rules'
import { endOf, isGuess, stateOf, sumsOf, type Pull } from '../pulls/rules'

/** The charts go back this many months, the current one included. */
const MONTHS = 12

export const monthOf = (time: number) => localDateKey(new Date(time)).slice(0, 7)

/** The last months up to now, from the first in which `seen` says something happened. */
function monthsTo(now: number, seen: (month: string) => boolean): string[] {
  const { year, month } = { year: new Date(now).getFullYear(), month: new Date(now).getMonth() }
  const all = Array.from({ length: MONTHS }, (_, i) => localDateKey(new Date(year, month - MONTHS + 1 + i, 1)).slice(0, 7))
  const first = all.findIndex(seen)
  return first < 0 ? [] : all.slice(first)
}

// --- the lines that are still there ---

const DAY = 24 * 3_600_000
const daysTo = (from: string, to: string) => Math.round((dayOf(to).getTime() - dayOf(from).getTime()) / DAY)

/** What is left of one month's lines. The edges begin at the start of the month, where the layer has no height yet. */
export type Layer = { month: string; commits: number; added: number; left: number; from: number; low: number[]; high: number[] }
export type Strata = { from: string; days: number; /** Parts of the width: the start, then each day that was counted. */ at: number[]; layers: Layer[]; top: number }

export function strataOf({ months, points }: LinesReport): Strata | null {
  const first = months.findIndex(month => month.added > 0)
  if (first < 0) return null
  const from = `${months[first]!.month}-01`, counted = points.slice(first)
  // Each is counted at the end of its day.
  const days = daysTo(from, counted.at(-1)!) + 1
  const at = [0, ...counted.map(point => (daysTo(from, point) + 1) / days)]
  const sums = at.map(() => 0)
  const layers = months.slice(first).flatMap((month, start): Layer[] => {
    if (!month.added) return []
    const low = sums.slice(start)
    month.present.slice(first).forEach((left, i) => { sums[i + 1]! += left })
    return [{ month: month.month, commits: month.commits, added: month.added, left: month.present.at(-1)!, from: start, low, high: sums.slice(start) }]
  })
  return { from, days, at, layers, top: Math.max(...sums) }
}

/** The month that lost the most, when it stands out. The current one is still being written, and a few lines say little. */
export function mostChanged({ layers }: Strata, now: number): Layer | null {
  const added = layers.reduce((sum, layer) => sum + layer.added, 0), left = layers.reduce((sum, layer) => sum + layer.left, 0)
  const shareOf = (layer: Layer) => layer.left / layer.added
  const lowest = layers.filter(layer => layer.added >= added / 20).sort((a, b) => shareOf(a) - shareOf(b))[0]
  return lowest && lowest.month !== monthOf(now) && left / added - shareOf(lowest) >= 0.03 ? lowest : null
}

/** Names of thin layers move apart, so that none covers another. From the bottom up, `at` as well. */
export function apart(at: number[], gap: number, height: number): number[] {
  const moved = [...at]
  for (let i = 0; i < moved.length; i++) moved[i] = Math.max(moved[i]!, i ? moved[i - 1]! + gap : gap / 2)
  for (let i = moved.length - 1; i >= 0; i--) moved[i] = Math.min(moved[i]!, i === moved.length - 1 ? height - gap / 2 : moved[i + 1]! - gap)
  return moved
}

/** How the commits were tied to their sessions, as shares of the lines. */
export function surenessOf({ byEvidence, added }: LinesReport): Array<{ id: Sure; share: number }> {
  const lines = { proven: 0, matched: 0, inferred: 0 }
  for (const [evidence, count] of Object.entries(byEvidence)) lines[sureOf(evidence as YieldEvidence)] += count.added
  return (['proven', 'matched', 'inferred'] as const).filter(id => lines[id] > 0).map(id => ({ id, share: lines[id] / added }))
}

export type Left = LinesLeftOut | 'lines' | 'sessions'
/** What is in neither number, and why. */
export function leftOutOf({ leftOut: { commits, lines, sessions } }: LinesReport): Array<{ id: Left; count: number }> {
  const all: Array<{ id: Left; count: number }> = [{ id: 'lines', count: lines }, ...Object.entries(commits).map(([id, count]) => ({ id: id as Left, count })), { id: 'sessions', count: sessions }]
  return all.filter(({ count }) => count > 0)
}

/** Why there is no line to show. */
export function noneOf(report: LinesReport): 'waiting' | 'uncounted' | 'bare' | 'others' | 'unnamed' | 'none' {
  const left = new Set(leftOutOf(report).map(({ id }) => id))
  if (report.notOnMain.added > 0) return 'waiting'
  const isBare = left.has('no-lines') || left.has('no-session')
  const known: Left[] = ['no-lines', 'no-session', 'others', 'sessions', ...isBare ? ['lines' as const] : []]
  return [...left].some(id => !known.includes(id)) ? 'uncounted' : isBare ? 'bare' : left.has('others') ? 'others' : left.has('sessions') ? 'unnamed' : 'none'
}

// --- what a merged pull request cost ---

export type Merged = { month: string; count: number; /** Of one, on average. Null where none has a price. */ cost: number | null; guess: boolean; priceless: number }

/** The merged pull requests by the month of their merge. Each has its whole cost, also of work in other months. */
export function mergedOf(rows: readonly Pull[], now: number): { months: Merged[]; /** Merged on a day nobody saw. */ undated: number } {
  const byMonth = new Map<string, Pull[]>()
  let undated = 0
  for (const pull of rows) {
    if (stateOf(pull) !== 'merged') continue
    const end = Date.parse(endOf(pull) ?? '')
    if (Number.isNaN(end)) { undated++; continue }
    byMonth.set(monthOf(end), [...(byMonth.get(monthOf(end)) ?? []), pull])
  }
  const months = monthsTo(now, month => byMonth.has(month)).map(month => {
    const own = byMonth.get(month) ?? [], { cost, priced } = sumsOf(own)
    // A session of two pull requests is split evenly, and the other one can belong to another month.
    const guess = isEstimatedCost(cost, own.filter(isGuess).reduce((sum, pull) => sum + pull.cost, 0))
    return { month, count: own.length, cost: priced ? cost / priced : null, guess, priceless: own.length - priced }
  })
  return { months, undated }
}

// --- what the plans did ---

/** The plans whose work and price are both known. Amounts in the shown currency. */
export type Did = {
  rows: Worth[]
  /** All that cost something or may do so. */
  of: number
  work: number
  price: number
  guess: boolean
  says: 'more' | 'less' | 'same'
  /** A plan is counted from its last renewal, and not all of them renew on the 1st. */
  renewed: boolean
}

export function didOf(worth: Worth[], now: number): Did | null {
  const { all: rows } = wonOf(worth)
  if (!rows.length) return null
  const work = rows.reduce((sum, row) => sum + row.work!.cost, 0), price = rows.reduce((sum, row) => sum + row.price!.amount, 0)
  return {
    rows, work, price,
    of: worth.filter(row => row.missing !== 'joined' && !row.price?.free).length,
    guess: rows.some(row => row.work!.estimated),
    says: Math.abs(work - price) < price / 100 ? 'same' : work > price ? 'more' : 'less',
    renewed: rows.some(row => row.work!.since !== `${monthOf(now)}-01`),
  }
}

/** The tools those plans pay for. One plan can open two. */
export function toolsOf(did: Did, worth: Worth[]): Set<string> {
  const joined = worth.filter(row => row.missing === 'joined' && did.rows.some(first => first.price!.plan === row.price?.plan))
  return new Set([...did.rows, ...joined].flatMap(({ id }) => RECORDED[id] ?? [id]))
}

export type Worked = { month: string; cost: number; estimated: number }

/** Work at API prices by month, in dollars: of `tools`, or of all. */
export function workOf(months: NonNullable<ResultsJson['months']>, tools: ReadonlySet<string> | null, now: number, did?: Did | null): Worked[] {
  const sums = new Map<string, Worked>()
  for (const [month, tool, cost, estimated] of months) {
    if (tools && !tools.has(tool)) continue
    const sum = sums.get(month) ?? { month, cost: 0, estimated: 0 }
    sums.set(month, { month, cost: sum.cost + cost, estimated: sum.estimated + estimated })
  }
  // Read a moment apart, the two could differ by the last prompt.
  if (did && !did.renewed) sums.set(monthOf(now), { month: monthOf(now), cost: toUsd(did.work), estimated: did.guess ? toUsd(did.work) : 0 })
  return monthsTo(now, month => (sums.get(month)?.cost ?? 0) > 0).map(month => sums.get(month) ?? { month, cost: 0, estimated: 0 })
}
