import { toUsd, isEstimatedCost } from '../../lib/format'
import { localDateKey } from '../../lib/period'
import { PROVIDER_NAMES } from '../../lib/providers'
import type { JsonPlanSummary, LimitCourse, LimitReading, PlanProvider, StatusJson } from '../../lib/types'
import { PLAN_NAMES, planSummaries } from '../../sections/Plans'
import { dayOf, shiftDays } from '../frame/dates'
import { courseOf, planCounts, sameReset, type Look, type PlanLook } from '../overview/plans'
import { priceOf, type Price, type Typed } from './prices'

const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR
/** The app reads every 30 minutes. Two readings further apart than this say nothing about the time between them. */
const STILL_READING = 75 * MINUTE

// --- the limits ---

export type Limit = { key: string; plan: PlanLook; look: Look; first: boolean; course?: LimitCourse }

/** Names that come twice get a number, so that each stays one thing. */
function counted() {
  const seen = new Map<string, number>()
  return (name: string) => {
    const n = (seen.get(name) ?? 0) + 1
    seen.set(name, n)
    return n > 1 ? `${name}#${n}` : name
  }
}

/** The plans with what tells them apart, also two of one tool. */
export function keyed(plans: PlanLook[]): Array<{ key: string; plan: PlanLook }> {
  const once = counted()
  return plans.map(plan => ({ key: once(plan.id), plan }))
}

/** Every limit of every plan, in the order of `planLooks`. */
export function limitsOf(plans: PlanLook[], history: LimitCourse[] | null): Limit[] {
  return keyed(plans).flatMap(({ key, plan }) => {
    const once = counted()
    return plan.looks.map((look, i) => ({ key: `${key}|${once(look.name)}`, plan, look, first: i === 0, course: history ? courseOf(history, plan.row, look.name) : undefined }))
  })
}

export type Short = { counts: ReturnType<typeof planCounts>; short: PlanLook[]; first: Limit | undefined; next: Limit | undefined }

/** `first` is the limit in the worst shape, when one is used up or runs out early. `next` starts again before the others that are in use. */
export function shortOf(plans: PlanLook[], limits: Limit[]): Short {
  const next = limits.filter(({ look }) => look.resets && !look.passed && look.used > 0).sort((a, b) => a.look.resets! - b.look.resets!)[0]
  return { counts: planCounts(plans), short: plans.filter(plan => plan.looks[0]?.rank < 2), first: limits[0]?.look.rank < 2 ? limits[0] : undefined, next }
}

// --- the time ahead ---

/** Parts of the width. `good` ends where the limit does, `gone` lasts until it starts again. */
export type Lane = { good?: number; rest?: number; /** Nobody knows where it ends. */ open?: true; gone?: [number, number]; out?: number; reset?: number }

export function laneOf(look: Look, now: number, span: number): Lane {
  if (look.passed) return {}
  const at = (time: number) => Math.min(1, Math.max(0, (time - now) / span))
  const resets = look.resets === undefined ? 1 : at(look.resets)
  const reset = look.resets !== undefined && look.resets - now < span ? { reset: resets } : {}
  if (look.rank === 0) return { gone: [0, resets], ...reset }
  if (look.rank === 1) return { good: at(look.at!), ...(at(look.at!) < 1 ? { out: at(look.at!), gone: [at(look.at!), resets] as [number, number] } : {}), ...reset }
  if (look.rank === 2) return { good: resets, ...reset }
  return { rest: resets, ...(look.resets === undefined ? { open: true as const } : {}), ...reset }
}

/** Full hours for a day, midnights for a week. */
export function marksOf(now: number, span: number): Array<{ at: number; time: number }> {
  const days = span > 2 * DAY, when = new Date(now), marks = []
  when.setMinutes(0, 0, 0)
  when.setHours(days ? 24 : Math.floor(when.getHours() / 4) * 4 + 4)
  for (; when.getTime() < now + span; when.setHours(when.getHours() + (days ? 24 : 4))) marks.push({ at: (when.getTime() - now) / span, time: when.getTime() })
  return marks
}

// --- one limit ---

export type Slot = { from: number; to: number; used: number | null; /** What came on top, when the reading before is known. */ rise: number | null; ahead?: number; even?: number; when: 'past' | 'now' | 'later' }
export type Course = {
  from: number
  to: number
  /** Points as part of the time and part of the limit. Faint where nothing was read in between. */
  lines: Array<{ points: Array<[number, number]>; faint?: true }>
  now: [number, number]
  ahead?: Array<[number, number]>
  even: boolean
  slots: Slot[]
}

const SPAN_WITHOUT_RESET = 30 * DAY

/** How a limit filled up since it last started again, and where it goes at this pace. */
export function currentCourse({ plan, look, course }: Limit, now: number): Course | null {
  const { resets, length } = look
  if (look.passed) return null
  const placed = resets !== undefined && length !== undefined && resets - length < now
  const readAt = Math.min(now, plan.readAt ?? now)
  const kept = (course?.readings ?? []).filter(reading => reading.at <= now && (placed ? sameReset(reading.resetsAt, resets) : reading.resetsAt === null && reading.until > now - SPAN_WITHOUT_RESET))
  if (!placed && !kept.length) return null
  const last = kept.at(-1)
  const readings: LimitReading[] = last && last.until >= readAt ? kept : [...kept, { at: readAt, until: readAt, usedFraction: look.used, resetsAt: resets ?? null }]
  const from = placed ? resets - length : Math.min(readings[0].at, now - DAY), to = placed ? resets : now
  const x = (time: number) => Math.min(1, Math.max(0, (time - from) / (to - from)))

  const lines: Course['lines'] = []
  let end: [number, number] | null = placed ? [0, 0] : null, until = from
  for (const reading of readings) {
    const start: [number, number] = [x(reading.at), reading.usedFraction], stop: [number, number] = [x(reading.until), reading.usedFraction]
    const known = end !== null && (reading.at - until <= STILL_READING || end[1] === start[1])
    if (end && !known) lines.push({ points: [end, start], faint: true })
    if (known && lines.length && !lines.at(-1)!.faint) lines.at(-1)!.points.push(start, stop)
    else lines.push({ points: known ? [end!, start, stop] : [start, stop] })
    end = stop
    until = reading.until
  }

  const ahead = look.rank === 1 || look.rank === 2 ? (time: number) => look.rank === 1 ? Math.min(1, look.used + (1 - look.used) * (time - now) / (look.at! - now)) : look.used + (look.end - look.used) * (time - now) / (to - now) : null
  let before: number | null = placed ? 0 : null
  const slots = stepsOf(from, to).map(([start, stop]): Slot => {
    const when = start > now ? 'later' : stop > now ? 'now' : 'past'
    const used = when === 'later' ? null : readings.findLast(reading => reading.at < stop && reading.until >= start)?.usedFraction ?? null
    const rise = used !== null && before !== null ? Math.max(0, used - before) : null
    if (when !== 'later') before = used
    return { from: start, to: stop, used, rise, when, ...(ahead && when !== 'past' ? { ahead: ahead(stop) } : {}), ...(placed ? { even: x(stop) } : {}) }
  })
  return { from, to, lines, now: [x(now), look.used], even: placed, slots, ...(ahead ? { ahead: [[x(now), look.used], ...(look.rank === 1 ? [[x(look.at!), 1] as [number, number]] : []), [1, ahead(to)]] } : {}) }
}

/** Half hours, two hours or days, whichever leaves enough of them. */
function stepsOf(from: number, to: number): Array<[number, number]> {
  const length = to - from, steps: Array<[number, number]> = []
  if (length > 1.5 * DAY) {
    for (let start = from; start < to;) {
      const stop = Math.min(to, dayOf(shiftDays(localDateKey(new Date(start)), 1)).getTime())
      steps.push([start, stop])
      start = stop
    }
    return steps
  }
  const step = length > 12 * HOUR ? 2 * HOUR : HOUR / 2
  for (let start = from; start < to; start += step) steps.push([start, Math.min(to, start + step)])
  return steps
}

export type Earlier = { from: number; to: number; used: number | null; /** It can have risen after it was read last. */ least?: true; plan?: string }

const EARLIER = 12, EARLIER_DAYS = 14

/** Where a limit stood each time it started again. A limit shorter than a day is shown by its highest reading of each day. */
export function earlierOf({ course, look }: Limit, now: number): { by: 'reset' | 'day'; list: Earlier[] } | null {
  const readings = (course?.readings ?? []).filter(reading => reading.at <= now)
  if (!readings.length || !look.length) return null
  if (look.length < DAY) {
    const list: Earlier[] = []
    for (let i = EARLIER_DAYS - 1; i >= 0; i--) {
      const day = shiftDays(localDateKey(new Date(now)), -i), from = dayOf(day).getTime(), to = dayOf(shiftDays(day, 1)).getTime()
      const own = readings.filter(reading => reading.at < to && reading.until >= from)
      if (own.length || list.length) list.push({ from, to, used: own.length ? Math.max(...own.map(reading => reading.usedFraction)) : null, ...(own.length ? { plan: own.at(-1)!.plan } : {}) })
    }
    return list.length > 1 ? { by: 'day', list } : null
  }
  const list: Earlier[] = []
  for (const reading of readings) {
    const to = reading.resetsAt
    if (to === null || to > now || sameReset(to, look.resets ?? null)) continue
    const last = list.at(-1)
    if (last && sameReset(last.to, to)) {
      last.used = Math.max(last.used!, reading.usedFraction)
      last.plan = reading.plan
      if (to - reading.until <= STILL_READING) delete last.least
      continue
    }
    // Resets nobody was there for.
    const missed = last ? Math.min(EARLIER, Math.round((to - last.to) / look.length) - 1) : 0
    for (let i = missed; i > 0; i--) list.push({ from: to - (i + 1) * look.length, to: to - i * look.length, used: null })
    list.push({ from: to - look.length, to, used: reading.usedFraction, plan: reading.plan, ...(to - reading.until > STILL_READING ? { least: true as const } : {}) })
  }
  for (const one of list) if (one.used !== null && one.used >= 1) delete one.least
  const shown = list.slice(-EARLIER)
  while (shown[0]?.used === null) shown.shift()
  return shown.length ? { by: 'reset', list: shown } : null
}

/** How many of the resets with a full record were reached with nothing left. */
export function usedUpBefore(list: Earlier[]): { gone: number; all: number } {
  const known = list.filter(one => one.used !== null && !one.least)
  return { gone: known.filter(one => one.used! >= 1).length, all: known.length }
}

// --- what they cost and what they did ---

export type Work = { cost: number; estimated: boolean; /** The first day that is counted. */ since: string }
export type Worth = { key: string; id: string; name: string; label: string | null; price: Price | null; work: Work | null; /** The person set it by hand. */ added?: JsonPlanSummary; /** No limits are read for it. */ silent?: true; /** `shared` work is that of every plan of the tool. */ missing?: 'price' | 'work' | 'shared' | 'joined'; /** Plans of other tools that are the same subscription: its price and work are here, and they are `joined`. */ also?: string[] }

/** Where a tool's work is recorded, when that is not under its own name. */
export const RECORDED: Record<string, string[]> = { kimi: ['kimi', 'kimicode'] }

/** Copilot's plans are counted in credits. */
const inMoney = (plan: JsonPlanSummary) => (plan.provider as string) !== 'copilot'
const isPreset = (plan: JsonPlanSummary | undefined): plan is JsonPlanSummary => !!plan && plan.id !== 'custom' && plan.id !== 'none' && inMoney(plan) && plan.budget > 0

/** The subscriptions, then those that were added by hand and report no limits. */
export function worthOf(plans: PlanLook[], status: StatusJson | null, typed: Typed, now: number): Worth[] {
  const summaries = status ? planSummaries(status) : []
  const presets = new Map(summaries.filter(isPreset).map(plan => [plan.provider as string, plan]))
  const month = localDateKey(new Date(now)).slice(0, 8) + '01'
  const tools = status?.month.tools
  const workOf = (id: string, preset: JsonPlanSummary | undefined): Work | null => {
    const parts = (RECORDED[id] ?? [id]).flatMap(tool => tools?.[tool] ?? [])
    const estimated = parts.reduce((sum, part) => sum + (part.estimated ?? 0), 0), cost = parts.reduce((sum, part) => sum + part.cost, 0)
    const guess = isEstimatedCost(toUsd(cost), toUsd(estimated))
    if (preset) return preset.spent > 0 ? { cost: preset.spent, estimated: guess, since: localDateKey(new Date(preset.periodStart)) } : null
    return parts.some(part => part.calls > 0) ? { cost, estimated: guess, since: month } : null
  }
  const row = (key: string, id: string, name: string, label: string | null, preset: JsonPlanSummary | undefined, shared: boolean, silent?: true): Worth => {
    const price = priceOf(id, label, preset, typed, status?.currency), work = workOf(id, preset)
    const missing = shared ? 'shared' : !work ? 'work' : !price ? 'price' : undefined
    return { key, id, name, label, price, work, ...(preset ? { added: preset } : {}), ...(silent ? { silent } : {}), ...(missing ? { missing } : {}) }
  }
  const ids = plans.map(plan => plan.id as string)
  return joined([
    ...keyed(plans).map(({ key, plan }) => row(key, plan.id, plan.name, plan.row.planLabel, presets.get(plan.id), ids.filter(id => id === plan.id).length > 1)),
    ...[...presets.values()].filter(preset => !ids.includes(preset.provider)).map(preset => row(`added|${preset.provider}`, preset.provider, PLAN_NAMES[preset.id], preset.id, preset, false, true)),
  ])
}

/** One subscription can open two tools, as Google's do. It is paid once and does the work of both. */
function joined(rows: Worth[]): Worth[] {
  rows.forEach((row, i) => {
    const first = rows.slice(0, i).find(other => other.price?.plan !== undefined && other.price.plan === row.price?.plan && other.missing !== 'shared')
    if (!first || row.missing === 'shared' || (first.work && row.work && first.work.since !== row.work.since)) return
    first.also = [...(first.also ?? []), row.name]
    if (row.work) first.work = first.work ? { ...first.work, cost: first.work.cost + row.work.cost, estimated: first.work.estimated || row.work.estimated } : row.work
    if (first.work) delete first.missing
    row.missing = 'joined'
  })
  return rows
}

/** The rows with work of their own. */
export const drawnOf = (rows: Worth[]) => rows.filter(row => row.work && row.missing !== 'shared' && row.missing !== 'joined')

/** Plans whose work and price are both known, and how many of those did at least their price. */
export function wonOf(rows: Worth[]): { all: Worth[]; won: number } {
  const all = rows.filter(row => !row.missing && !row.price!.free)
  return { all, won: all.filter(row => row.work!.cost >= row.price!.amount).length }
}

/** "1.8", and never "1.0" for something below one. */
export function timesOf(work: number, price: number): number {
  const times = work / price
  return times < 1 ? Math.min(0.9, Math.round(times * 10) / 10) : Math.round(times * 10) / 10
}

// --- budgets ---

export type Budget = { plan: JsonPlanSummary; state: 'over' | 'early' | 'near' | 'fine'; /** The last day it counts. */ last: string }

/** A cap somebody set for a tool. A plan with a price is no cap. */
export function budgetsOf(status: StatusJson | null): Budget[] {
  return (status ? planSummaries(status) : []).filter(plan => plan.id === 'custom' && inMoney(plan) && plan.budget > 0).map(plan => ({
    plan, last: shiftDays(localDateKey(new Date(plan.periodEnd)), -1),
    state: plan.spent > plan.budget ? 'over' : plan.projectedMonthEnd > plan.budget ? 'early' : plan.status === 'near' ? 'near' : 'fine',
  }))
}

const BUDGET_TOOLS: PlanProvider[] = ['claude', 'codex', 'grok', 'antigravity']

/** What a budget can still be set for. The command line tool keeps one plan or budget for each tool, and one for all tools takes the place of every other. */
export function freeTools(status: StatusJson): PlanProvider[] {
  const taken = Object.values(status.plans ?? (status.plan ? { one: status.plan } : {})).map(plan => plan.provider)
  if (!taken.length) return ['all', ...BUDGET_TOOLS]
  return taken.includes('all') ? [] : BUDGET_TOOLS.filter(tool => !taken.includes(tool) && !(tool === 'grok' && taken.includes('cursor')))
}

/** The tools that can report limits but don't, for the person to sign in to. */
export const restOf = (plans: PlanLook[]) => (Object.keys(PROVIDER_NAMES) as Array<keyof typeof PROVIDER_NAMES>).filter(id => !plans.some(plan => plan.id === id))
