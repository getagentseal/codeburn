/// What every panel and page gets to draw with, and the questions several of them ask.

import { type Data, isPart, readPeriods, shownPeriodId } from '../data/data.js'
import { foldRuns, inBucket, periodName, type PeriodView, type SessionView, type Tokens } from '../data/period.js'
import type { PlanView } from '../data/plans.js'
import type { ReportView } from '../data/report.js'
import { clock, compact, count, dateOf, dayKey, dayMonth, hourLabel, weekday } from '../draw/numbers.js'
import type { Area, Screen } from '../draw/screen.js'
import type { BucketId, PeriodId, SessionFilter, State } from '../state.js'

export type Context = { screen: Screen; state: State; data: Data; plans: PlanView[]; now: Date }

/// Null until the full report of the time on screen is there.
export const shownReport = (ctx: Context): ReportView | null => ctx.data.reports[shownPeriodId(ctx)] ?? null

/// Window widths at which the layout changes.
export const WIDTH = { wide: 150, roomy: 112, paired: 76, small: 56, least: 36 } as const
export const HEIGHT = { small: 14, strip: 7, slim: 12 } as const
/// A narrow or low window gets a view of its own, made for a split beside a coding agent.
export const isSmall = (width: number, height: number): boolean => width < WIDTH.small || height < HEIGHT.small

export const nameOfPeriod = (ctx: Context, id: PeriodId): string => id === 'custom' && ctx.data.scope.custom?.name || periodName(id, ctx.now)

/// The tool given on the command line, by its own name once a session of it is read.
export function onlyTool({ data }: Pick<Context, 'data'>): string | null {
  const { provider } = data.scope
  return provider === 'all' ? null : readPeriods(data).flatMap(period => period.rows.tool).find(row => row.key === provider)?.name ?? provider
}

/// What the command line leaves out, in words: a part must never look like the whole.
export function scopeWords(ctx: Pick<Context, 'data'>): string {
  const { scope } = ctx.data, names = (paths: string[]): string => paths.map(path => path.split(/[\\/]/).filter(Boolean).at(-1) ?? path).join(', ')
  if (!isPart(scope)) return ''
  const only = [onlyTool(ctx) ?? '', scope.project.length ? `in ${names(scope.project)}` : ''].filter(Boolean).join(' ')
  return [only && `only ${only}`, scope.exclude.length ? `without ${names(scope.exclude)}` : ''].filter(Boolean).join(', ')
}

export const shownPeriod = (ctx: Pick<Context, 'state' | 'data'>): PeriodView | null => ctx.data.periods[shownPeriodId(ctx)] ?? null

export const atLeast = (ctx: Context, yes: boolean): string => yes ? `${ctx.screen.chars.atLeast} ` : ''

/// An amount as a list shows it: marked when only a part or else when estimated, in words when there is no price.
export function amount(ctx: Context, row: { cost: number | null; estimated?: boolean; atLeast?: boolean }, room = Infinity): string {
  if (row.cost === null) return 'no price'
  return (row.atLeast ? atLeast(ctx, true) : row.estimated ? '~' : '') + (room < 44 ? ctx.data.money.short(row.cost) : ctx.data.money.full(row.cost))
}

/// The full amount for the bottom line, where a narrow list shows a short one.
export const fullAmount = (ctx: Context, cost: number | null): string => cost !== null && ctx.data.money.short(cost) !== ctx.data.money.full(cost) ? `, ${ctx.data.money.full(cost)}` : ''

type Sized = { cost: number | null; tokens: Tokens | null; estimated?: boolean; atLeast?: boolean }
type Counting = { state: Pick<State, 'unit'> }

export const byTokens = ({ state }: Counting): boolean => state.unit === 'tokens'
export const inCost = (ctx: Context): Context => ({ ...ctx, state: { ...ctx.state, unit: 'cost' } })
/// What a list is about, dollars or tokens: for its bars, its order and its last column. Null when not known.
export const sizeOf = (ctx: Counting, row: Sized): number | null => byTokens(ctx) ? row.tokens?.sum ?? null : row.cost
export function sizeText(ctx: Context, row: Sized, room = Infinity): string {
  if (!byTokens(ctx)) return amount(ctx, row, room)
  return row.tokens ? (row.estimated ? '~' : '') + compact(row.tokens.sum) : '?'
}
export const sizeTone = (ctx: Context, row: Sized): 'sub' | 'ink' | 'gold' => sizeOf(ctx, row) === null ? 'sub' : byTokens(ctx) ? 'ink' : 'gold'
export const fullSize = (ctx: Context, row: Sized): string => !byTokens(ctx) ? fullAmount(ctx, row.cost) : row.tokens ? `, ${count(row.tokens.sum)} tokens` : ''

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

/// How many sessions a folded list stands for, and how many of them another one started.
export function countSessions(rows: SessionView[]): { all: number; started: number } {
  const started = rows.reduce((sum, { runs }) => sum + (runs?.length ?? 0), 0)
  return { all: rows.length + started, started }
}

export const sessionName = (session: SessionView, now: Date): string => session.title ?? `${sessionTime(session, now)}, ${session.project ?? session.tool}`
export function sessionTime({ start }: SessionView, now: Date): string {
  return dayKey(start) === dayKey(now) ? clock(start) : `${dayMonth(start)} ${clock(start)}`
}

/// Until the session report is read, only the model that cost the most is known of each session.
export const knowsModels = ({ data }: Pick<Context, 'data'>, period: PeriodView): boolean => data.details[period.id] !== undefined

export const worksWith = ({ model, models }: SessionView, name: string): boolean => model === name || models?.includes(name) === true

const matches = (session: SessionView, filter: SessionFilter): boolean =>
  (filter.project === undefined || session.project === filter.project) && (filter.model === undefined || worksWith(session, filter.model)) && (filter.tool === undefined || session.tool === filter.tool)

export function searchMatcher(search: string): (session: SessionView) => boolean {
  const words = search.toLowerCase().split(/\s+/).filter(Boolean)
  return session => {
    const text = [session.title, session.project, session.tool, session.model].join(' ').toLowerCase()
    return words.every(word => text.includes(word))
  }
}

/// The sessions of the period on screen, as filtered, searched and sorted right now. One that another one of them started is part of that one.
export function listedSessions(ctx: Pick<Context, 'state' | 'data'>): SessionView[] {
  const { state } = ctx, period = shownPeriod(ctx)
  if (!period) return []
  const found = searchMatcher(state.search)
  const rows = foldRuns(period.sessionList.filter(session => matches(session, state.filter) && (state.bucket === null || inBucket(session, state.bucket, period.to)) && found(session)))
  const text = (key: 'title' | 'project' | 'model') => (a: SessionView, b: SessionView): number => Number(a[key] === null) - Number(b[key] === null) || (a[key] ?? '').localeCompare(b[key] ?? '')
  const order: Record<State['sort'], (a: SessionView, b: SessionView) => number> = {
    time: (a, b) => b.start.getTime() - a.start.getTime(), cost: (a, b) => (sizeOf(ctx, b) ?? -1) - (sizeOf(ctx, a) ?? -1), prompts: (a, b) => b.prompts - a.prompts,
    title: text('title'), project: text('project'), model: text('model'),
  }
  rows.sort(order[state.sort])
  return state.reversed ? rows.reverse() : rows
}

/// As the period on screen knows it: a session that ran over midnight costs less in each of its days than in all.
export function sessionByKey(ctx: Pick<Context, 'state' | 'data'>, key: string): SessionView | null {
  for (const period of [shownPeriod(ctx), ...Object.values(ctx.data.periods).reverse()]) {
    const found = period?.sessionList.find(session => session.key === key)
    if (found) return foldRuns(period!.sessionList).find(session => session.key === key) ?? found
  }
  return null
}
