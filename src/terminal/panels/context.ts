/// What every panel and page gets to draw with, and the questions several of them ask.

import type { Data } from '../data/data.js'
import { inBucket, periodName, type PeriodView, type SessionView } from '../data/period.js'
import type { PlanView } from '../data/plans.js'
import { clock, dateOf, dayKey, dayMonth, hourLabel, weekday } from '../draw/numbers.js'
import type { Area, Screen } from '../draw/screen.js'
import type { BucketId, PeriodId, SessionFilter, State } from '../state.js'

export type Context = { screen: Screen; state: State; data: Data; plans: PlanView[]; now: Date }

/// Window widths at which the layout changes.
export const WIDTH = { wide: 150, roomy: 112, paired: 76, small: 56, least: 36 } as const
export const HEIGHT = { small: 20, strip: 7, slim: 12 } as const
/// A narrow or low window gets a view of its own, made for a split beside a coding agent.
export const isSmall = (width: number, height: number): boolean => width < WIDTH.small || height < HEIGHT.small

export const nameOfPeriod = (ctx: Context, id: PeriodId): string => id === 'custom' && ctx.data.customName || periodName(id, ctx.now)

/// The first page shows the last 7 days while today is still empty.
export function shownPeriodId({ state, data }: Pick<Context, 'state' | 'data'>): PeriodId {
  const today = data.periods.today
  return state.page === 'overview' && state.period === 'today' && today && !today.calls && !data.empty && data.periods.week ? 'week' : state.period
}
export const shownPeriod = (ctx: Pick<Context, 'state' | 'data'>): PeriodView | null => ctx.data.periods[shownPeriodId(ctx)] ?? null

export const atLeast = (ctx: Context, yes: boolean): string => yes ? `${ctx.screen.chars.atLeast} ` : ''

/// An amount as a list shows it: marked when estimated, in words when there is no price.
export function amount(ctx: Context, row: { cost: number | null; estimated?: boolean }, room = Infinity): string {
  if (row.cost === null) return 'no price'
  return (row.estimated ? '~' : '') + (room < 44 ? ctx.data.money.short(row.cost) : ctx.data.money.full(row.cost))
}

/// The full amount for the bottom line, where a narrow list shows a short one.
export const fullAmount = (ctx: Context, cost: number | null): string => cost !== null && ctx.data.money.short(cost) !== ctx.data.money.full(cost) ? `, ${ctx.data.money.full(cost)}` : ''

/// "$200" instead of "$200.00", for prices and the zero of an axis.
export const roundAmount = ({ data }: Context, usd: number): string => data.money.short(usd).replace(/\.0+$/, '')

export function bucketName(period: PeriodView, bucket: BucketId): string {
  if (typeof bucket === 'number') return hourLabel(bucket)
  const date = dateOf(bucket)
  return period.unit === 'week' ? `week of ${dayMonth(date)}` : `${weekday(date)} ${dayMonth(date)}`
}

/// Why there is nothing to see yet, in the place where it will stand.
export function waiting(ctx: Context, area: Area, key: string): void {
  const failure = ctx.data.failures[key]
  if (!failure) { ctx.screen.put(area.x, area.y, 'Reading...', 'sub'); return }
  ctx.screen.put(area.x, area.y, ctx.screen.cut('CodeBurn could not read this:', area.w), 'red')
  if (area.h > 1) ctx.screen.put(area.x, area.y + 1, ctx.screen.cut(failure, area.w), 'sub')
}

export const sessionName = (session: SessionView, now: Date): string => session.title ?? `${sessionTime(session, now)}, ${session.project ?? session.tool}`
export function sessionTime({ start }: SessionView, now: Date): string {
  return dayKey(start) === dayKey(now) ? clock(start) : `${dayMonth(start)} ${clock(start)}`
}

const matches = (session: SessionView, filter: SessionFilter): boolean =>
  (filter.project === undefined || session.project === filter.project) && (filter.model === undefined || session.model === filter.model) && (filter.tool === undefined || session.tool === filter.tool)

export function searchMatcher(search: string): (session: SessionView) => boolean {
  const words = search.toLowerCase().split(/\s+/).filter(Boolean)
  return session => {
    const text = [session.title, session.project, session.tool, session.model].join(' ').toLowerCase()
    return words.every(word => text.includes(word))
  }
}

/// The sessions of the period on screen, as filtered, searched and sorted right now.
export function listedSessions(ctx: Pick<Context, 'state' | 'data'>): SessionView[] {
  const { state } = ctx, period = shownPeriod(ctx)
  if (!period) return []
  const found = searchMatcher(state.search)
  const rows = period.sessionList.filter(session => matches(session, state.filter) && (state.bucket === null || inBucket(session, state.bucket, period.to)) && found(session))
  const text = (key: 'title' | 'project' | 'model') => (a: SessionView, b: SessionView): number => Number(a[key] === null) - Number(b[key] === null) || (a[key] ?? '').localeCompare(b[key] ?? '')
  const order: Record<State['sort'], (a: SessionView, b: SessionView) => number> = {
    time: (a, b) => b.start.getTime() - a.start.getTime(), cost: (a, b) => (b.cost ?? -1) - (a.cost ?? -1), prompts: (a, b) => b.prompts - a.prompts,
    title: text('title'), project: text('project'), model: text('model'),
  }
  rows.sort(order[state.sort])
  return state.reversed ? rows.reverse() : rows
}

/// As the period on screen knows it: a session that ran over midnight costs less in each of its days than in all.
export function sessionById(ctx: Pick<Context, 'state' | 'data'>, id: string): SessionView | null {
  for (const period of [shownPeriod(ctx), ...Object.values(ctx.data.periods).reverse()]) {
    const found = period?.sessionList.find(session => session.id === id)
    if (found) return found
  }
  return null
}
