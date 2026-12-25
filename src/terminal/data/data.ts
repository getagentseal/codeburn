/// Everything the screens draw from, and which questions to CodeBurn bring it in.

import type { CompareJsonReport, ModelStats } from '../../compare-stats.js'
import { getFractionDigits } from '../../currency.js'
import type { HistoryState } from '../../held-history.js'
import type { LiveSession } from '../../live-sessions.js'
import type { MenubarPayload } from '../../menubar-json.js'
import type { OptimizeJsonReport } from '../../optimize.js'
import type { SessionRow } from '../../sessions-report.js'
import type { SessionWhy } from '../../session-why.js'
import { createMoney, dateOf, dayKey, type Money } from '../draw/numbers.js'
import { dayOf, dayPeriod, type PeriodId, type State } from '../state.js'
import type { ComputerView } from './computer.js'
import { isRead } from './history.js'
import { type Insight, insightOf } from './insight.js'
import { type PeriodView, periodView, type SessionDetailRow, type SessionView, type Tokens, type Usage, withSessionDetails } from './period.js'
import type { PlanReading } from './plans.js'

export type DayUse = {
  cost: number
  /// Null when nobody kept them: past days know the tokens of all projects together only.
  tokens: Tokens | null
  calls: number
}
function dayUse({ cost, calls, inputTokens: input, outputTokens: output, cacheReadTokens: read, cacheWriteTokens: written }: MenubarPayload['history']['daily'][number]): DayUse {
  const sum = input + output + read + written
  return { cost, calls, tokens: sum || !calls ? { sum, kinds: { input, output, read, written } } : null }
}

export type Data = {
  money: Money
  periods: Partial<Record<PeriodId, PeriodView>>
  details: Partial<Record<PeriodId, SessionDetailRow[]>>
  shell: Partial<Record<PeriodId, Usage[]>>
  /// Each stored day, whatever period is on screen.
  daily: ReadonlyMap<string, DayUse>
  /// Cost of each hour of the day before `today`.
  yesterday: { day: string; costs: number[] } | null
  /// Null until CodeBurn has looked for running sessions.
  live: LiveSession[] | null
  /// The first day anything was used. Null until it is known.
  firstDay: string | null
  /// Every tool known when one of them was chosen. Null while all are shown.
  tools: Array<{ key: string; name: string }> | null
  /// When each period on hand was read.
  readAt: Partial<Record<PeriodId, Date>>
  plans: PlanReading[]
  computer: ComputerView | null
  findings: OptimizeJsonReport | null
  models: ModelStats[] | null
  comparisons: Record<string, CompareJsonReport>
  insights: Record<string, Insight>
  /// How far back CodeBurn has read. Null until it says so.
  history: HistoryState | null
  /// No tool has ever been used on this computer.
  empty: boolean
  scope: Scope
  failures: Record<string, string>
}

export type Scope = {
  provider: string
  project: string[]
  exclude: string[]
  exactProject: boolean
  /// A day or range from the command line, for the period `custom`.
  custom: { from: string; to: string; name: string } | null
  /// 0 turns reading again off.
  refreshSeconds: number
}
export const EVERYTHING: Scope = { provider: 'all', project: [], exclude: [], exactProject: false, custom: null, refreshSeconds: 60 }

export const isPartOfProjects = ({ project, exclude }: Scope): boolean => project.length + exclude.length > 0
export const isPart = (scope: Scope): boolean => scope.provider !== 'all' || isPartOfProjects(scope)

export function emptyData(scope: Scope = EVERYTHING): Data {
  return {
    money: createMoney({ symbol: '$', rate: 1, digits: 2 }), periods: {}, details: {}, shell: {}, daily: new Map(), yesterday: null, live: null, firstDay: null, tools: null, readAt: {}, plans: [], computer: null,
    findings: null, models: null, comparisons: {}, insights: {}, history: null, empty: false, scope, failures: {},
  }
}

export const readPeriods = (data: Data): PeriodView[] => Object.values(data.periods).filter(period => period !== undefined)

/// Every tool any time read so far has, used or only found on this computer.
export function toolsOf(data: Data): Array<{ key: string; name: string }> {
  const names = new Map(readPeriods(data).flatMap(({ rows, toolsFound }) => [...toolsFound, ...rows.tool].flatMap(({ key, name }): Array<[string, string]> => key && name ? [[key, name]] : [])))
  return [...names].map(([key, name]) => ({ key, name })).sort((a, b) => a.name.localeCompare(b.name))
}

/// The day so many days after another one, which is `today` when it is that. Null before anything was used, and after today.
export function dayBeside({ periods, firstDay }: Data, day: string, step: number): PeriodId | null {
  const date = dateOf(day), today = periods.today?.to
  const next = dayKey(new Date(date.getFullYear(), date.getMonth(), date.getDate() + step))
  if (!today || next > today || (firstDay !== null && next < firstDay)) return null
  return next === today ? 'today' : dayPeriod(next)
}

/// A question, and how its answer changes the data.
export type Need = {
  key: string
  args: string[]
  /// Not answered by `serve`: runs as a command of its own.
  alone?: true
  /// How long an answer is good, in milliseconds.
  maxAge: number
  /// The reading its answer is made from. A newer one makes it old at once.
  version?: number
  take: (data: Data, answer: unknown, now: Date) => Partial<Data>
}

const BUSY_AGE = 5000, LIVE_AGE = 5000, FINDINGS_AGE = 600_000, INSIGHT_AGE = 60_000, STILL_AT_WORK = 900_000
/// Read ahead, so that choosing a period shows it at once. Lifetime is long and rarely asked for.
const AHEAD: PeriodId[] = ['week', 'month', '30days', 'all']

export const scopeArgs = (scope: Scope): string[] => [
  '--provider', scope.provider, ...scope.project.flatMap(name => ['--project', name]), ...scope.exclude.flatMap(name => ['--exclude', name]), ...(scope.exactProject ? ['--exact-project'] : []),
]

function periodArgs(period: PeriodId, scope: Scope): string[] {
  const day = dayOf(period)
  return day !== null ? ['--from', day, '--to', day] : period === 'custom' ? ['--from', scope.custom!.from, '--to', scope.custom!.to] : ['--period', period]
}

function takePeriod(period: PeriodId, data: Data, answer: unknown, now: Date): Partial<Data> {
  const payload = answer as MenubarPayload, view = periodView(period, payload)
  if (!view) throw new Error('this CodeBurn does not send the overview')
  const details = data.details[period], { currency, hydration } = payload
  return {
    money: createMoney({ symbol: currency.symbol, rate: currency.rate, digits: getFractionDigits(currency.code) }),
    periods: { ...data.periods, [period]: details ? withSessionDetails(view, details) : view },
    daily: new Map(payload.history.daily.map(day => [day.date, dayUse(day)])),
    firstDay: payload.overview!.firstDay ?? data.firstDay,
    readAt: { ...data.readAt, [period]: now },
    // Older days may still have something.
    empty: payload.overview!.firstDay === null && view.calls === 0 && hydration?.complete !== false && !isPart(data.scope),
    ...(period === 'today' ? { live: payload.liveSessions?.sessions ?? null } : {}),
  }
}

export function periodNeed(period: PeriodId, scope: Scope, maxAge: number): Need {
  return {
    key: `period:${period}`, maxAge, take: (data, answer, now) => takePeriod(period, data, answer, now),
    args: ['status', '--format', 'menubar-json', ...periodArgs(period, scope), '--overview', '--no-optimize', '--no-pull-requests', '--no-timeline', ...scopeArgs(scope)],
  }
}

export const dayBefore = (date: Date): string => dayKey(new Date(date.getFullYear(), date.getMonth(), date.getDate() - 1))

function yesterdayNeed(scope: Scope, now: Date): Need {
  const day = dayBefore(now)
  return {
    key: `yesterday:${day}`, maxAge: Infinity,
    args: ['status', '--format', 'menubar-json', '--from', day, '--to', day, '--overview', '--no-optimize', '--no-pull-requests', '--no-timeline', ...scopeArgs(scope)],
    take: (_, answer) => ({ yesterday: { day, costs: periodView('custom', answer as MenubarPayload)?.buckets.map(bucket => bucket.cost) ?? [] } }),
  }
}

function detailsNeed(period: PeriodId, scope: Scope, maxAge: number): Need {
  return {
    key: `details:${period}`, maxAge, args: ['sessions', '--format', 'json', ...periodArgs(period, scope), ...scopeArgs(scope)],
    take: (data, answer) => {
      const details = answer as SessionRow[], view = data.periods[period]
      return { details: { ...data.details, [period]: details }, ...(view ? { periods: { ...data.periods, [period]: withSessionDetails(view, details) } } : {}) }
    },
  }
}

function shellNeed(period: PeriodId, scope: Scope, maxAge: number): Need {
  return {
    key: `shell:${period}`, maxAge, args: ['report', '--format', 'json', ...periodArgs(period, scope), ...scopeArgs(scope)],
    take: (data, answer) => ({ shell: { ...data.shell, [period]: (answer as { shellCommands: Usage[] }).shellCommands } }),
  }
}

export const FINDINGS_KEY = 'findings', MODELS_KEY = 'models'
const findingsNeed = (scope: Scope): Need => ({
  key: FINDINGS_KEY, maxAge: FINDINGS_AGE, args: ['optimize', '--format', 'json', '--period', '30days', ...scopeArgs(scope)],
  take: (_, answer) => {
    const report = answer as OptimizeJsonReport
    return { findings: { ...report, findings: [...report.findings].sort((a, b) => b.estimatedSavingsUSD - a.estimatedSavingsUSD) } }
  },
})
const modelsNeed = (scope: Scope): Need => ({
  key: MODELS_KEY, maxAge: FINDINGS_AGE, args: ['compare', '--format', 'json', '--period', 'all', ...scopeArgs(scope)],
  take: (_, answer) => ({ models: answer as ModelStats[] }),
})

export const pairKey = (left: string, right: string): string => `pair:${left}:${right}`
const pairNeed = (left: string, right: string, scope: Scope): Need => ({
  key: pairKey(left, right), maxAge: FINDINGS_AGE, args: ['compare', '--format', 'json', '--period', 'all', '--model-a', left, '--model-b', right, ...scopeArgs(scope)],
  take: (data, answer) => ({ comparisons: { ...data.comparisons, [pairKey(left, right)]: answer as CompareJsonReport } }),
})

/// A session that just had an answer will have another one soon.
const insightNeed = ({ id, start, end }: SessionView, now: Date): Need => ({
  key: `insight:${id}`, maxAge: now.getTime() - (end ?? start).getTime() < STILL_AT_WORK ? INSIGHT_AGE : Infinity, alone: true, args: ['sessions', '--id', id, '--why', '--format', 'json'],
  take: (data, answer) => ({ insights: { ...data.insights, [id]: insightOf(answer as SessionWhy) } }),
})

/// The two models with the most edits say the most about each other.
export function comparedModels(state: State, data: Data): [ModelStats, ModelStats] | null {
  const byEdits = [...data.models ?? []].sort((a, b) => b.editTurns - a.editTurns)
  const find = (name: string | null): ModelStats | undefined => byEdits.find(model => model.model === name)
  const left = find(state.left) ?? byEdits.find(model => model.model !== state.right)
  const right = find(state.right) ?? byEdits.find(model => model !== left)
  return left && right ? [left, right] : null
}

/// Tools whose sessions `sessions --why` can explain.
const EXPLAINED = new Set(['claude', 'cursor', 'grok', 'copilot', 'antigravity'])
export const isExplained = (session: SessionView): boolean => EXPLAINED.has(session.toolKey)

/// The first page shows the last 7 days while today is still empty.
export function shownPeriodId({ state, data }: { state: State; data: Data }): PeriodId {
  const { today, week } = data.periods
  return state.page === 'overview' && state.period === 'today' && today && !today.calls && week?.calls ? 'week' : state.period
}

/// What is on screen, in the order it is needed. What is only read ahead comes last.
export function needs(state: State, data: Data, view: { small: boolean; session: SessionView | null; now: Date }): Need[] {
  // `state` is the one the window shows, so a small view already asks for today only.
  const { scope } = data, again = scope.refreshSeconds > 0 ? scope.refreshSeconds * 1000 : Infinity
  const watching = again < Infinity && (view.small || state.page === 'live')
  // A day that is over stays as it is.
  const { page } = state, period = shownPeriodId({ state, data }), usual = dayOf(period) === null ? again : Infinity
  // Another CodeBurn may be busy with a file.
  const read = (id: PeriodId, maxAge: number): Need => fresh(periodNeed(id, scope, data.periods[id]?.isPartial ? Math.min(maxAge, BUSY_AGE) : maxAge))
  const fresh = (need: Need): Need => need.maxAge < Infinity ? { ...need, version: data.history?.version } : need
  const itsLists = data.periods[period]?.isPartial ? Math.min(usual, BUSY_AGE) : usual
  // The first question also starts the reading.
  const list: Need[] = [read('today', watching ? LIVE_AGE : again)]
  if (data.history?.from == null && !data.history?.hasFailed) return list
  if (period !== 'today' && isRead(period, data)) list.push(read(period, usual))
  if ((page === 'plans' || page === 'overview') && isRead('month', data)) list.push(read('month', again))
  if (view.session && isExplained(view.session)) list.push(insightNeed(view.session, view.now))
  if (page === 'optimize') list.push(findingsNeed(scope))
  if (page === 'compare' && isRead('all', data)) {
    list.push(modelsNeed(scope))
    const pair = comparedModels(state, data)
    if (pair) list.push(pairNeed(pair[0].model, pair[1].model, scope))
  }
  // Its menu lists the tools used at any time.
  if (state.overlay?.kind === 'menu' && state.overlay.menu === 'tool' && scope.provider === 'all' && !scope.custom && isRead('lifetime', data)) list.push(read('lifetime', Infinity))
  if (state.chart === 'total' && period === 'today') list.push(yesterdayNeed(scope, view.now))
  if (isRead(period, data)) {
    if (page === 'sessions' || page === 'overview' || page === 'live' || page === 'breakdown') list.push(fresh(detailsNeed(period, scope, itsLists)))
    if ((page === 'overview' && !state.hidden.includes('shell')) || (page === 'breakdown' && state.tab === 'actions')) list.push(fresh(shellNeed(period, scope, itsLists)))
  }
  list.push(...AHEAD.filter(id => isRead(id, data)).map(id => read(id, Infinity)))
  // They take longest, and whatever a person opens meanwhile has to wait for them.
  if (isRead('lifetime', data)) list.push(findingsNeed(scope))
  return list.filter((need, i) => list.findIndex(other => other.key === need.key) === i)
}
