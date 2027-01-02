import { getDaysInRange, type DailyCache, type DailyEntry } from './daily-cache.js'
import { aggregateProjectsIntoDays } from './day-aggregator.js'
import { CATEGORY_LABELS, type DateRange, type ParsedApiCall, type ProjectSummary, type SessionSummary, type TaskCategory } from './types.js'
import { behavioralCallWeight } from './behavioral-weight.js'
import { FIRST_POSSIBLE_DAY } from './overview-block.js'
import { buildPeriodData, canonicalSessionCountKey, excludeGatewayFromDays, sliceDayToProject } from './usage-aggregator.js'
import { makeProjectFilter, mergeProjectSplits } from './parser.js'
import { sessionName } from './session-name.js'
import { foldedSessionRows, rowFinder } from './sessions-report.js'
import { inferSessionProvider, sessionTool } from './session-output.js'
import { readersOf, toolOf } from './tools.js'
import { spendProjectIdentity } from './spend-flow.js'

/// Period-vs-period difference engine (Compare periods). Pure functions only:
/// no clock reads, no filesystem, no parsing. The caller parses each range with
/// `parseAllSessions(range, provider)` — which slices at CALL granularity
/// (src/parser.ts `callsInRange`, issue #852) — and hands the sliced
/// ProjectSummary[] trees in. A session that straddles the A/B boundary is
/// therefore split across both ranges at the same granularity every other
/// CodeBurn report uses; nothing here re-derives attribution from session start
/// dates. All differences are B − A. A is the reference period, B the analyzed
/// one.

export type PeriodRangeKey = { from: string; to: string }

export type PeriodRangeInfo = {
  from: string
  to: string
  /// Inclusive count of local calendar days, counted by walking local
  /// midnights (never millisecond division, which DST breaks).
  days: number
}

export type ContributionStatus = 'new' | 'gone' | 'up' | 'down' | 'flat'

export type Contribution = {
  /// Canonical project path or canonical model id (the keys every other
  /// report uses — never a display title or short name).
  key: string
  costA: number
  costB: number
  diff: number
  /// diff / |costA| × 100. Null when costA is exactly 0 — the row is labeled
  /// `new` instead of inventing an infinite percentage.
  pct: number | null
  status: ContributionStatus
  callsA: number
  callsB: number
  /// The part of each cost that is an estimate, where there is one.
  estimatedA?: number
  estimatedB?: number
  /// What to call it where the key is no name: a tool, a branch, a kind of work.
  name?: string
  /// Branches only: the project the branch is in.
  project?: string
}

export type PeriodTotals = {
  cost: number
  calls: number
  sessions: number
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  savingsUSD: number
  estimatedCostUSD: number
}

export type TotalsDiff = {
  A: PeriodTotals
  B: PeriodTotals
  /// B − A for every component, unrounded.
  diff: PeriodTotals
  /// Per-component B−A percent, null where the A component is 0.
  pct: Record<Exclude<keyof PeriodTotals, 'sessions'>, number | null> & { sessions: number | null }
}

export type NormalizedMetric = {
  a: number | null
  b: number | null
  diff: number | null
  pct: number | null
}

export type NormalizedView = {
  /// Cost per calendar day of each range.
  perDay: NormalizedMetric
  /// Cost per 100 (behavioral) API calls of each range.
  per100Calls: NormalizedMetric
  /// What each denominator counts, so a normalized number can always be
  /// checked against the raw totals on screen.
  denominators: {
    perDay: string
    per100Calls: string
  }
}

export type CoverageBlock = {
  /// Models with calls but no price data — "unknown", never zero — per range,
  /// straight from the shared buildPeriodData rules.
  unpricedModelsA: Array<{ model: string; calls: number }>
  unpricedModelsB: Array<{ model: string; calls: number }>
  pricingCoverageA: number | null
  pricingCoverageB: number | null
  /// False when over 10% of either period is missing from the cost: calls without
  /// a price, or days whose sessions are gone. The cost difference can then mislead.
  costComparable: boolean
}

export type AggregateDayRow = {
  date: string
  /// Cost the durable daily history holds for that day (all providers, or the
  /// selected provider's slice when a provider filter is active).
  historyCost: number
  /// Cost the session-detail basis explains for that day.
  detailCost: number
  /// historyCost − detailCost when the durable history holds more than the
  /// session detail can explain: usage whose sources aged off disk and survives
  /// only as the aggregate carried history. Shown separately, never folded into
  /// the totals or the contribution lenses.
  aggregateOnly: number
}

export type DayCost = { date: string; cost: number }

export type HistoryBasis = {
  historyCost: { A: number; B: number }
  detailCost: { A: number; B: number }
  /// Days in each range whose durable history exceeds what the session detail
  /// explains, sorted by date. Empty arrays when everything reconciles.
  days: { A: AggregateDayRow[]; B: AggregateDayRow[] }
  aggregateOnly: { A: number; B: number }
  /// One-line explanation of the basis, rendered verbatim in the UI/report.
  basis: string
}

export type PeriodDiffReport = {
  schema: 1
  provider: string
  rangeA: PeriodRangeInfo
  rangeB: PeriodRangeInfo
  /// Inclusive local-day overlap of A and B, 0 when disjoint.
  overlapDays: number
  /// days(B) − days(A); 0 when the ranges are equally long.
  durationDeltaDays: number
  totals: TotalsDiff
  /// The rows of the sessions list in each range. A helper is part of the session that started it.
  listedSessions: { A: number; B: number }
  /// Same global difference seen per project. Lenses are never summed together:
  /// each one alone reconciles the global diff (before display rounding).
  projects: Contribution[]
  /// Separate lens: the same global difference seen per model.
  models: Contribution[]
  /// Three more lenses, from the single calls. The row with an empty key is what no call says: a call without a
  /// branch, or cost a session holds beyond its calls.
  tools: Contribution[]
  branches: Contribution[]
  work: Contribution[]
  /// Separate lens: the same global difference seen per agent (`(main)` for sessions without `agentType`).
  agents: Contribution[]
  normalized: NormalizedView
  /// Cost per local calendar day for each side, in range order and zero-filled
  /// so both series can be drawn day-index against day-index.
  daily: { A: DayCost[]; B: DayCost[] }
  coverage: CoverageBlock
  history?: HistoryBasis
  /// First day CodeBurn knows anything about. Missing when nobody could tell.
  firstDay?: string
}

export type DiffDimension = 'project' | 'model' | 'tool' | 'branch' | 'work' | 'agent'
export const DIFF_DIMENSIONS: readonly DiffDimension[] = ['project', 'model', 'tool', 'branch', 'work', 'agent']

export type SessionDiffRow = {
  /// `provider\0projectPath\0sessionId` — the canonical session identity. A
  /// bare sessionId is not globally unique and is never used as the key.
  identity: string
  provider: string
  sessionId: string
  project: string
  title?: string
  /// Its title, else the first prompt somebody typed, without secrets.
  name?: string
  /// The folder it ran in.
  place?: string
  startedAt?: string
  costA: number
  costB: number
  diff: number
  callsA: number
  callsB: number
  estimatedA?: number
  estimatedB?: number
}

const EPSILON = 1e-9
/// Past this part of a period, what is missing could turn a cost difference
/// around. Matches the desktop Compare page's `TOO_MUCH`.
const TOO_MUCH_MISSING = 0.1

function costIsWhole(cost: number, pricingCoverage: number | null, aggregateOnly: number): boolean {
  return (pricingCoverage === null || pricingCoverage >= 1 - TOO_MUCH_MISSING)
    && aggregateOnly <= TOO_MUCH_MISSING * (aggregateOnly + cost)
}

function localDateKey(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

function localDayStart(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate())
}

/// Count inclusive local calendar days from `from` to `to` by walking local
/// midnights. Millisecond division would miscount across a DST transition; a
/// calendar walk does not, in any timezone.
export function countLocalDays(from: string, to: string): number {
  const [fy, fm, fd] = from.split('-').map(Number) as [number, number, number]
  const [ty, tm, td] = to.split('-').map(Number) as [number, number, number]
  const cursor = localDayStart(new Date(fy, fm - 1, fd))
  const end = localDayStart(new Date(ty, tm - 1, td))
  if (cursor > end) return 0
  let days = 0
  while (cursor <= end) {
    days++
    cursor.setDate(cursor.getDate() + 1)
  }
  return days
}

export function rangeInfo(range: PeriodRangeKey): PeriodRangeInfo {
  return { ...range, days: countLocalDays(range.from, range.to) }
}

/// Key a parser DateRange (local start/end Dates, end inclusive at 23:59:59.999)
/// into from/to strings plus its inclusive local-day count.
export function localRangeInfo(range: DateRange): PeriodRangeInfo {
  return rangeInfo({ from: localDateKey(range.start), to: localDateKey(range.end) })
}

/// Local 'YYYY-MM-DD' day keys (inclusive) back into the parser DateRange
/// shape: [from 00:00:00.000, to 23:59:59.999] in LOCAL time — the same
/// convention `--from/--to` uses everywhere else in the CLI.
export function dayKeyToRange(from: string, to: string): DateRange {
  const [fy, fm, fd] = from.split('-').map(Number) as [number, number, number]
  const [ty, tm, td] = to.split('-').map(Number) as [number, number, number]
  return { start: new Date(fy, fm - 1, fd), end: new Date(ty, tm - 1, td, 23, 59, 59, 999) }
}

/// The default horizon: B = the last seven COMPLETE local calendar days
/// (today is never complete), A = the seven before that. All local time —
/// never UTC.
export function defaultSevenDayRanges(now = new Date()): { A: PeriodRangeKey; B: PeriodRangeKey } {
  const day = (offset: number): string => {
    const d = localDayStart(now)
    d.setDate(d.getDate() + offset)
    return localDateKey(d)
  }
  return {
    A: { from: day(-14), to: day(-8) },
    B: { from: day(-7), to: day(-1) },
  }
}

/// Inclusive local-day overlap between two [from..to] key ranges.
export function overlapDays(a: PeriodRangeKey, b: PeriodRangeKey): number {
  const start = a.from > b.from ? a.from : b.from
  const end = a.to < b.to ? a.to : b.to
  if (start > end) return 0
  return countLocalDays(start, end)
}

function pct(diff: number, base: number): number | null {
  if (Math.abs(base) < EPSILON) return null
  return (diff / Math.abs(base)) * 100
}

function statusOf(costA: number, costB: number): ContributionStatus {
  if (Math.abs(costA) < EPSILON && Math.abs(costB) >= EPSILON) return 'new'
  if (Math.abs(costB) < EPSILON && Math.abs(costA) >= EPSILON) return 'gone'
  if (costB > costA) return 'up'
  if (costB < costA) return 'down'
  return 'flat'
}

/// Deterministic order: largest absolute movement first, then B size, then key.
function byMovement(a: Contribution, b: Contribution): number {
  const delta = Math.abs(b.diff) - Math.abs(a.diff)
  if (delta !== 0) return delta
  if (b.costB !== a.costB) return b.costB - a.costB
  return a.key.localeCompare(b.key)
}

type Sum = { cost: number; calls: number; estimated: number }
type Sums = Map<string, Sum>

function addTo(sums: Sums, key: string, more: Sum): void {
  const sum = sums.get(key) ?? { cost: 0, calls: 0, estimated: 0 }
  sum.cost += more.cost
  sum.calls += more.calls
  sum.estimated += more.estimated
  sums.set(key, sum)
}

function contributions(a: Sums, b: Sums, namesOf?: (key: string) => Pick<Contribution, 'name' | 'project'>): Contribution[] {
  const none: Sum = { cost: 0, calls: 0, estimated: 0 }
  return [...new Set([...a.keys(), ...b.keys()])].flatMap(key => {
    const was = a.get(key) ?? none, is = b.get(key) ?? none
    if (Math.abs(was.cost) < EPSILON && Math.abs(is.cost) < EPSILON) return []
    const diff = is.cost - was.cost
    return [{
      key, costA: was.cost, costB: is.cost, diff, pct: pct(diff, was.cost), status: statusOf(was.cost, is.cost), callsA: was.calls, callsB: is.calls,
      ...(was.estimated > EPSILON ? { estimatedA: was.estimated } : {}), ...(is.estimated > EPSILON ? { estimatedB: is.estimated } : {}), ...namesOf?.(key),
    }]
  }).sort(byMovement)
}

function totalsOf(projects: ProjectSummary[], label: string): { totals: PeriodTotals; unpriced: Array<{ model: string; calls: number }>; pricingCoverage: number | null } {
  const data = buildPeriodData(label, projects)
  return {
    totals: {
      cost: data.cost,
      calls: data.calls,
      sessions: data.sessions,
      inputTokens: data.inputTokens,
      outputTokens: data.outputTokens,
      cacheReadTokens: data.cacheReadTokens,
      cacheWriteTokens: data.cacheWriteTokens,
      savingsUSD: data.savingsUSD,
      estimatedCostUSD: data.estimatedCostUSD ?? 0,
    },
    unpriced: (data.unpricedModels ?? []).map(m => ({ model: m.model, calls: m.calls })),
    pricingCoverage: data.pricingCoverage ?? null,
  }
}

function diffTotals(a: PeriodTotals, b: PeriodTotals): TotalsDiff {
  const diff: PeriodTotals = {
    cost: b.cost - a.cost,
    calls: b.calls - a.calls,
    sessions: b.sessions - a.sessions,
    inputTokens: b.inputTokens - a.inputTokens,
    outputTokens: b.outputTokens - a.outputTokens,
    cacheReadTokens: b.cacheReadTokens - a.cacheReadTokens,
    cacheWriteTokens: b.cacheWriteTokens - a.cacheWriteTokens,
    savingsUSD: b.savingsUSD - a.savingsUSD,
    estimatedCostUSD: b.estimatedCostUSD - a.estimatedCostUSD,
  }
  const pctRow = (fn: (t: PeriodTotals) => number): number | null => {
    const va = fn(a)
    return pct(fn(diff), va)
  }
  return {
    A: a,
    B: b,
    diff,
    pct: {
      cost: pctRow(t => t.cost),
      calls: pctRow(t => t.calls),
      sessions: pctRow(t => t.sessions),
      inputTokens: pctRow(t => t.inputTokens),
      outputTokens: pctRow(t => t.outputTokens),
      cacheReadTokens: pctRow(t => t.cacheReadTokens),
      cacheWriteTokens: pctRow(t => t.cacheWriteTokens),
      savingsUSD: pctRow(t => t.savingsUSD),
      estimatedCostUSD: pctRow(t => t.estimatedCostUSD),
    },
  }
}

function normalize(numeratorA: number, numeratorB: number, denominatorA: number, denominatorB: number): NormalizedMetric {
  // Denominator 0 or unknown → unavailable (null), never an invented value.
  const a = denominatorA > 0 ? numeratorA / denominatorA : null
  const b = denominatorB > 0 ? numeratorB / denominatorB : null
  if (a === null || b === null) return { a, b, diff: null, pct: null }
  const delta = b - a
  return { a, b, diff: delta, pct: pct(delta, a) }
}

const rowsOf = (projects: ProjectSummary[]) => foldedSessionRows(mergeProjectSplits(projects))

function normalizedView(totalsA: PeriodTotals, totalsB: PeriodTotals, rangeA: PeriodRangeInfo, rangeB: PeriodRangeInfo): NormalizedView {
  return {
    perDay: normalize(totalsA.cost, totalsB.cost, rangeA.days, rangeB.days),
    per100Calls: normalize(totalsA.cost * 100, totalsB.cost * 100, totalsA.calls, totalsB.calls),
    denominators: {
      perDay: `calendar days in the range (A: ${rangeA.days}, B: ${rangeB.days})`,
      per100Calls: `API calls × 100 (A: ${totalsA.calls.toLocaleString('en-US')}, B: ${totalsB.calls.toLocaleString('en-US')})`,
    },
  }
}

function projectContributions(projectsA: ProjectSummary[], projectsB: ProjectSummary[]): Contribution[] {
  const fold = (projects: ProjectSummary[]): Sums => {
    const sums: Sums = new Map()
    for (const project of projects) addTo(sums, spendProjectIdentity(project).id, { cost: project.totalCostUSD, calls: project.totalApiCalls, estimated: project.totalEstimatedCostUSD ?? 0 })
    return sums
  }
  return contributions(fold(projectsA), fold(projectsB))
}

function modelContributions(projectsA: ProjectSummary[], projectsB: ProjectSummary[]): Contribution[] {
  const fold = (projects: ProjectSummary[]): Sums => {
    const sums: Sums = new Map()
    for (const project of projects) for (const session of project.sessions) {
      for (const [model, d] of Object.entries(session.modelBreakdown)) addTo(sums, model, { cost: d.costUSD, calls: d.calls, estimated: d.estimatedCostUSD ?? 0 })
    }
    return sums
  }
  return contributions(fold(projectsA), fold(projectsB))
}

const agentOf = (session: SessionSummary): string => session.agentType ?? '(main)'

function agentContributions(projectsA: ProjectSummary[], projectsB: ProjectSummary[]): Contribution[] {
  const fold = (projects: ProjectSummary[]): Sums => {
    const sums: Sums = new Map()
    for (const project of projects) for (const session of project.sessions) {
      addTo(sums, agentOf(session), { cost: session.totalCostUSD, calls: session.apiCalls, estimated: session.totalEstimatedCostUSD ?? 0 })
    }
    return sums
  }
  return contributions(fold(projectsA), fold(projectsB))
}

type CallDimension = Exclude<DiffDimension, 'project' | 'model' | 'agent'>

/// Every call of a session with its key in each lens. A branch stays until a turn names another one, and no
/// branch name holds a space.
function* keyedCalls(session: SessionSummary, projectId: string): Generator<{ call: ParsedApiCall; keys: Record<CallDimension, string> }> {
  let branch = ''
  for (const turn of session.turns) {
    if (turn.gitBranch) branch = `${turn.gitBranch} ${projectId}`
    for (const call of turn.assistantCalls) yield { call, keys: { tool: toolOf(call.provider), branch, work: turn.category } }
  }
}

const sumOf = (call: ParsedApiCall): Sum => ({ cost: call.costUSD, calls: behavioralCallWeight(call), estimated: call.isEstimated ? call.estimatedCostUSD ?? call.costUSD : 0 })

function callContributions(projectsA: ProjectSummary[], projectsB: ProjectSummary[], toolNames?: ReadonlyMap<string, string>): Record<CallDimension, Contribution[]> {
  const fold = (projects: ProjectSummary[]): Record<CallDimension, Sums> => {
    const sums: Record<CallDimension, Sums> = { tool: new Map(), branch: new Map(), work: new Map() }
    const add = (keys: Record<CallDimension, string>, more: Sum): void => { for (const dimension of ['tool', 'branch', 'work'] as const) addTo(sums[dimension], keys[dimension], more) }
    for (const project of projects) {
      const { id } = spendProjectIdentity(project)
      const rest: Sum = { cost: project.totalCostUSD, calls: project.totalApiCalls, estimated: project.totalEstimatedCostUSD ?? 0 }
      for (const session of project.sessions) for (const { call, keys } of keyedCalls(session, id)) {
        const own = sumOf(call)
        add(keys, own)
        rest.cost -= own.cost
        rest.calls -= own.calls
        rest.estimated -= own.estimated
      }
      add({ tool: '', branch: '', work: '' }, rest)
    }
    return sums
  }
  const a = fold(projectsA), b = fold(projectsB)
  return {
    tool: contributions(a.tool, b.tool, key => key ? { name: toolNames?.get(key) ?? key } : {}),
    // Behind the first space is the project.
    branch: contributions(a.branch, b.branch, key => key ? { name: key.slice(0, key.indexOf(' ')), project: key.slice(key.indexOf(' ') + 1) } : {}),
    work: contributions(a.work, b.work, key => key ? { name: CATEGORY_LABELS[key as TaskCategory] ?? key } : {}),
  }
}

/// Cross-check the session-detail totals against the durable daily history
/// (the ONLY record of days whose sources aged off disk, flagged `carried`).
/// Days where the history holds more than the detail explains are listed with
/// their aggregate-only amount so a reader can always see how much of the
/// picture has no session detail behind it. The aggregate-only amount is
/// reported separately and is NEVER folded into totals or lenses.
export function historyBasis(
  cache: DailyCache,
  rangeA: PeriodRangeKey,
  rangeB: PeriodRangeKey,
  provider: string,
  freshDaysA: DailyEntry[],
  freshDaysB: DailyEntry[],
  only: { project?: string[]; exclude?: string[] } = {},
): HistoryBasis {
  // The same part of the history as the sessions it is held against.
  const matches = only.project?.length || only.exclude?.length ? makeProjectFilter(only.project, only.exclude) : null
  const dayCost = (entry: DailyEntry): number => {
    if (provider === 'all' || provider === '') return entry.cost
    return readersOf(provider).reduce((sum, id) => sum + (entry.providers[id]?.cost ?? 0), 0)
  }
  const detailByDay = (days: DailyEntry[]): Map<string, number> =>
    new Map(days.map(day => [day.date, day.cost]))

  const build = (range: PeriodRangeKey, fresh: DailyEntry[]) => {
    const detail = detailByDay(fresh)
    const rows: AggregateDayRow[] = []
    let historyCost = 0
    let detailCost = 0
    let aggregateOnly = 0
    for (const entry of excludeGatewayFromDays(getDaysInRange(cache, range.from, range.to), provider)) {
      const history = dayCost(matches ? sliceDayToProject(entry, matches) : entry)
      const explained = detail.get(entry.date) ?? 0
      historyCost += history
      detailCost += explained
      // Only a POSITIVE unexplained remainder is aggregate history. A negative
      // one (detail exceeds history) means the durable cache is simply behind,
      // not that detail is wrong — never clamp it into a fake carried number.
      if (history > explained + EPSILON) {
        const unexplained = history - explained
        aggregateOnly += unexplained
        rows.push({ date: entry.date, historyCost: history, detailCost: explained, aggregateOnly: unexplained })
      }
    }
    return { rows, historyCost, detailCost, aggregateOnly }
  }

  const a = build(rangeA, freshDaysA)
  const b = build(rangeB, freshDaysB)
  return {
    historyCost: { A: a.historyCost, B: b.historyCost },
    detailCost: { A: a.detailCost, B: b.detailCost },
    days: { A: a.rows, B: b.rows },
    aggregateOnly: { A: a.aggregateOnly, B: b.aggregateOnly },
    basis: 'Totals come from parsed session transcripts. Days whose sources no longer exist survive only as aggregate daily history; their unexplained cost is listed here, not folded into the totals.',
  }
}

/// The first day with any use. The daily history holds whole days only, so today comes from the sessions. While files
/// are still being read, the days before them would look empty, so nobody can tell.
export function firstKnownDay({ days, complete }: Pick<DailyCache, 'days' | 'complete'>, ...read: ProjectSummary[][]): string | undefined {
  if (!complete) return undefined
  const used = [days, ...read.map(projects => aggregateProjectsIntoDays(projects))].flat().filter(day => day.date >= FIRST_POSSIBLE_DAY && (day.cost > 0 || day.calls > 0))
  return used.map(day => day.date).sort()[0]
}

// getDaysInRange is imported at the top of this module.
function emptyHistoryBasis(): HistoryBasis {
  return {
    historyCost: { A: 0, B: 0 },
    detailCost: { A: 0, B: 0 },
    days: { A: [], B: [] },
    aggregateOnly: { A: 0, B: 0 },
    basis: 'Daily history unavailable in this run; totals reflect parsed session detail only.',
  }
}

/// Per-day cost from the same sliced session trees the totals come from, so a
/// straddling session lands on each call's own local day.
function dailySeries(range: PeriodRangeKey, projects: ProjectSummary[]): DayCost[] {
  const byDate = new Map(aggregateProjectsIntoDays(projects).map(day => [day.date, day.cost]))
  const rows: DayCost[] = []
  const [y, m, d] = range.from.split('-').map(Number) as [number, number, number]
  const cursor = new Date(y, m - 1, d)
  for (let key = localDateKey(cursor); key <= range.to; key = localDateKey(cursor)) {
    rows.push({ date: key, cost: byDate.get(key) ?? 0 })
    cursor.setDate(cursor.getDate() + 1)
  }
  return rows
}

export function buildPeriodDiffReport(args: {
  provider: string
  rangeA: PeriodRangeKey
  rangeB: PeriodRangeKey
  projectsA: ProjectSummary[]
  projectsB: ProjectSummary[]
  history?: HistoryBasis
  firstDay?: string
  toolNames?: ReadonlyMap<string, string>
}): PeriodDiffReport {
  const infoA = rangeInfo(args.rangeA)
  const infoB = rangeInfo(args.rangeB)
  const labelA = `${infoA.from} to ${infoA.to}`
  const labelB = `${infoB.from} to ${infoB.to}`
  const sideA = totalsOf(args.projectsA, labelA)
  const sideB = totalsOf(args.projectsB, labelB)
  const totalsA = sideA.totals
  const totalsB = sideB.totals
  const byCall = callContributions(args.projectsA, args.projectsB, args.toolNames)
  const history = args.history ?? emptyHistoryBasis()
  return {
    schema: 1,
    provider: args.provider,
    rangeA: infoA,
    rangeB: infoB,
    overlapDays: overlapDays(args.rangeA, args.rangeB),
    durationDeltaDays: infoB.days - infoA.days,
    totals: diffTotals(totalsA, totalsB),
    listedSessions: { A: rowsOf(args.projectsA).length, B: rowsOf(args.projectsB).length },
    projects: projectContributions(args.projectsA, args.projectsB),
    models: modelContributions(args.projectsA, args.projectsB),
    tools: byCall.tool,
    branches: byCall.branch,
    work: byCall.work,
    agents: agentContributions(args.projectsA, args.projectsB),
    normalized: normalizedView(totalsA, totalsB, infoA, infoB),
    daily: { A: dailySeries(args.rangeA, args.projectsA), B: dailySeries(args.rangeB, args.projectsB) },
    coverage: {
      unpricedModelsA: sideA.unpriced,
      unpricedModelsB: sideB.unpriced,
      pricingCoverageA: sideA.pricingCoverage,
      pricingCoverageB: sideB.pricingCoverage,
      costComparable: costIsWhole(totalsA.cost, sideA.pricingCoverage, history.aggregateOnly.A)
        && costIsWhole(totalsB.cost, sideB.pricingCoverage, history.aggregateOnly.B),
    },
    history,
    ...(args.firstDay ? { firstDay: args.firstDay } : {}),
  }
}

/// Sessions behind one contribution, joined across A and B on the canonical
/// session identity (provider + project path + sessionId). Costs are each
/// range's post-slice session totals, so a session with activity on both sides
/// of the boundary appears once with a cost in each column. `listed` joins what helpers did to the session that
/// started them, as the sessions list does.
export function diffSessions(
  projectsA: ProjectSummary[],
  projectsB: ProjectSummary[],
  dimension: DiffDimension,
  key: string,
  listed = false,
): SessionDiffRow[] {
  type Acc = { provider: string; sessionId: string; project: string; title?: string; name?: string; place: string; startedAt?: string; costA: number; costB: number; callsA: number; callsB: number; estimatedA: number; estimatedB: number }
  const accs = new Map<string, Acc>()
  // A session split across projects names its primary slice per range, so the
  // canonical key can differ between A and B: join those sessions on the id.
  const splitIds = new Set<string>()
  for (const project of [...projectsA, ...projectsB]) {
    for (const session of project.sessions) {
      if (session.projectSplit) splitIds.add(`${inferSessionProvider(session)}\0${session.sessionId}`)
    }
  }

  const fold = (projects: ProjectSummary[], side: 'A' | 'B') => {
    const rows = listed ? rowsOf(projects) : [], find = rowFinder(rows)
    for (const project of projects) {
      for (const session of project.sessions) {
        // Model lens: attribute the MODEL's slice of the session (its
        // modelBreakdown entry), never the whole session cost — a session can
        // use several models and its total belongs to no single one of them.
        const modelEntry = dimension === 'model' ? session.modelBreakdown[key] : undefined
        if (dimension === 'model' && !modelEntry) continue
        if (dimension === 'project' && spendProjectIdentity(project).id !== key) continue
        if (dimension === 'agent' && agentOf(session) !== key) continue
        let own: Sum = modelEntry ? { cost: modelEntry.costUSD, calls: modelEntry.calls, estimated: modelEntry.estimatedCostUSD ?? 0 }
          : { cost: session.totalCostUSD, calls: session.apiCalls, estimated: session.totalEstimatedCostUSD ?? 0 }
        if (dimension !== 'project' && dimension !== 'model' && dimension !== 'agent') {
          const sums: Sums = new Map()
          for (const { call, keys } of keyedCalls(session, spendProjectIdentity(project).id)) addTo(sums, keys[dimension], sumOf(call))
          if (!sums.has(key)) continue
          own = sums.get(key)!
        }
        const row = rows[find(session)], shown = row?.session ?? session, place = row?.summary ?? project
        const splitId = `${inferSessionProvider(shown)}\0${shown.sessionId}`
        const identity = (splitIds.has(splitId) ? `${splitId}\0split` : canonicalSessionCountKey(shown, place.projectPath)) + (listed ? `\0${shown.source?.id ?? ''}` : '')
        const acc = accs.get(identity) ?? {
          provider: sessionTool(shown),
          sessionId: shown.sessionId,
          project: row?.project ?? project.project,
          place: spendProjectIdentity(place).label,
          title: shown.title,
          costA: 0,
          costB: 0,
          callsA: 0,
          callsB: 0,
          estimatedA: 0,
          estimatedB: 0,
        }
        acc[`cost${side}`] += own.cost
        acc[`calls${side}`] += own.calls
        acc[`estimated${side}`] += own.estimated
        if (!acc.title && shown.title) acc.title = shown.title
        acc.name ??= sessionName(shown.title, shown)
        if (shown.firstTimestamp && !(acc.startedAt && acc.startedAt <= shown.firstTimestamp)) acc.startedAt = shown.firstTimestamp
        accs.set(identity, acc)
      }
    }
  }
  fold(projectsA, 'A')
  fold(projectsB, 'B')

  const rows: SessionDiffRow[] = []
  for (const [identity, acc] of accs) {
    if (Math.abs(acc.costA) < EPSILON && Math.abs(acc.costB) < EPSILON) continue
    rows.push({
      identity,
      provider: acc.provider,
      sessionId: acc.sessionId,
      project: acc.project,
      ...(acc.title ? { title: acc.title } : {}),
      ...(acc.name ? { name: acc.name } : {}),
      place: acc.place,
      ...(acc.startedAt ? { startedAt: acc.startedAt } : {}),
      costA: acc.costA,
      costB: acc.costB,
      diff: acc.costB - acc.costA,
      callsA: acc.callsA,
      callsB: acc.callsB,
      ...(acc.estimatedA > EPSILON ? { estimatedA: acc.estimatedA } : {}),
      ...(acc.estimatedB > EPSILON ? { estimatedB: acc.estimatedB } : {}),
    })
  }
  return rows.sort(byMovementLikeSessions)
}

function byMovementLikeSessions(a: SessionDiffRow, b: SessionDiffRow): number {
  const delta = Math.abs(b.diff) - Math.abs(a.diff)
  if (delta !== 0) return delta
  if (b.costB !== a.costB) return b.costB - a.costB
  return a.identity.localeCompare(b.identity)
}
