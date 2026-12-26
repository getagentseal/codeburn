/// One sentence: what it cost, and how that compares.

import { shownPeriodId } from '../data/data.js'
import { percent } from '../draw/numbers.js'
import { chip } from '../draw/parts.js'
import type { Area } from '../draw/screen.js'
import { textWidth } from '../draw/text.js'
import type { Tone } from '../draw/theme.js'
import { dayOf, type PeriodId, showTool } from '../state.js'
import { atLeast, type Context, nameOfPeriod, scopeWords } from './context.js'

type Part = [text: string, tone: Tone]
/// Less than this much more or less is the same.
const ALIKE = 0.05

function inPeriod(ctx: Context, id: PeriodId): string {
  if (id === 'today') return ' today'
  if (id === 'lifetime') return ' in all'
  const { custom } = ctx.data.periods, word = dayOf(id) !== null ? 'on' : id !== 'custom' ? 'in' : custom && custom.from === custom.to ? 'on' : 'from'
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

/// The figures of a page say what the sentence would, except that they are only a part, or why there are none.
export function needsHeadline(ctx: Context): boolean {
  const { data, state } = ctx, period = data.periods[state.period]
  return data.empty || !period?.calls || scopeWords(ctx) !== ''
}

export function headline(ctx: Context, area: Area): void {
  const { screen } = ctx, width = (parts: Part[]): number => parts.reduce((sum, [text]) => sum + textWidth(text), 0)
  const full = costParts(ctx, false), parts = width(full) <= area.w - 2 ? full : costParts(ctx, true)
  let x = area.x + 1
  for (const [text, tone] of parts) {
    if (x >= area.x + area.w - 1) return
    x = screen.put(x, area.y, screen.cut(text, area.x + area.w - 1 - x), tone, { bold: tone !== 'ink' })
  }
  const all = 'Show all tools'
  if (ctx.data.scope.provider !== 'all' && x + textWidth(all) + 5 <= area.x + area.w) chip(screen, x + 2, area.y, all, { action: showTool('all'), tip: all })
}
