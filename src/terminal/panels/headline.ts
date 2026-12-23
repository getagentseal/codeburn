/// One sentence: what it cost, how that compares, and whether the plans last.

import { isShort, type PlanView } from '../data/plans.js'
import { shownPeriodId } from '../data/data.js'
import { moment, percent } from '../draw/numbers.js'
import type { Area } from '../draw/screen.js'
import { textWidth } from '../draw/text.js'
import type { Tone } from '../draw/theme.js'
import type { PeriodId } from '../state.js'
import { atLeast, type Context, nameOfPeriod, scopeWords } from './context.js'
import { planVerdict } from './plans.js'

type Part = [text: string, tone: Tone]
/// Less than this much more or less is the same.
const ALIKE = 0.05
/// A forecast from an older reading says when it was read.
const OLD_READING = 3_600_000

function inPeriod(ctx: Context, id: PeriodId): string {
  if (id === 'today') return ' today'
  if (id === 'lifetime') return ' in all'
  const { custom } = ctx.data.periods, word = id !== 'custom' ? 'in' : custom && custom.from === custom.to ? 'on' : 'from'
  return ` ${word} ${nameOfPeriod(ctx, id)}`
}

function costParts(ctx: Context, brief: boolean): Part[] {
  const { data, state } = ctx, period = data.periods[state.period], scope = scopeWords(ctx), part = scope && ` (${scope})`
  if (data.empty) return [['No AI coding tool found on this computer yet.', 'ink']]
  if (!period) return [[data.failures[`period:${state.period}`] ? 'CodeBurn could not read this time.' : 'Reading your sessions...', 'ink']]
  if (!period.calls) {
    const nothing = state.period === 'today' ? 'Nothing used yet today' : `Nothing used${inPeriod(ctx, state.period)}`
    return [[`${nothing}${part}${shownPeriodId(ctx) === state.period ? '' : ', these are the last 7 days'}.`, 'ink']]
  }
  const { change } = period, share = change && change.from > 0 ? change.to / change.from - 1 : null
  const than = share === null ? '.' : Math.abs(share) < ALIKE ? `, about like ${change!.than}` : brief ? `, ${share > 0 ? 'up' : 'down'} ${percent(Math.abs(share))}` : `, ${percent(Math.abs(share))} ${share > 0 ? 'more' : 'less'} than ${change!.than}`
  return [[atLeast(ctx, period.atLeast) + data.money.full(period.cost), 'gold'], [inPeriod(ctx, state.period) + part, 'ink'], [share === null ? than : `${change!.since ? `; ${change!.since}${than.slice(1)}` : than}.`, 'ink']]
}

function planParts({ plans, now, screen }: Context): Part[] {
  const short = plans.filter(plan => isShort(plan.limits[0])), first = short[0]
  if (first) {
    const verdict = planVerdict(first, now), old = first.limits[0]!.outlook === 'usedUp' ? '' : readBefore([first], now)
    return [[` ${first.name} ${verdict.startsWith('used up') ? 'is ' : verdict.startsWith('likely') ? 'is ' : ''}${verdict}${old}`, 'red'], [short.length > 1 && screen.width >= 100 ? `, ${short.length - 1} more won't last.` : '.', 'ink']]
  }
  const all = plans.length > 0 && plans.every(plan => plan.limits.length > 0 && plan.limits.every(limit => limit.outlook === 'lasts'))
  return all ? [[` All your plans last${readBefore(plans, now)}.`, 'ink']] : []
}

function readBefore(plans: PlanView[], now: Date): string {
  const read = new Date(Math.min(...plans.map(plan => (plan.readAt ?? now).getTime())))
  return now.getTime() - read.getTime() > OLD_READING ? ` (read ${moment(read, now)})` : ''
}

export function headline(ctx: Context, area: Area): void {
  const { screen } = ctx, width = (parts: Part[]): number => parts.reduce((sum, [text]) => sum + textWidth(text), 0), plans = planParts(ctx)
  const full = [...costParts(ctx, false), ...plans], parts = width(full) <= area.w - 2 ? full : [...costParts(ctx, true), ...plans]
  let x = area.x + 1
  for (const [text, tone] of parts) {
    if (x >= area.x + area.w - 1) return
    x = screen.put(x, area.y, screen.cut(text, area.x + area.w - 1 - x), tone, { bold: tone !== 'ink' })
  }
}
