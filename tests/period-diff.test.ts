import { describe, expect, it } from 'vitest'

import {
  buildPeriodDiffReport,
  countLocalDays,
  defaultSevenDayRanges,
  diffSessions,
  firstKnownDay,
  historyBasis,
  localRangeInfo,
  overlapDays,
  rangeInfo,
} from '../src/period-diff.js'
import type { DailyCache, DailyEntry } from '../src/daily-cache.js'
import type { ClassifiedTurn, ParsedApiCall, ProjectSummary, SessionSummary } from '../src/types.js'

// Minimal but arithmetically consistent session/project fixtures: the same
// fields buildPeriodData, the session-count key, and the model lens read.

type SessionSpec = {
  sessionId: string
  provider?: string
  model?: string
  modelCosts?: Record<string, { costUSD: number; calls: number }>
  costUSD: number
  calls: number
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  cacheWriteTokens?: number
  title?: string
  firstTimestamp?: string
  agentType?: string
  totalEstimatedCostUSD?: number
}

function makeSession(spec: SessionSpec): SessionSummary {
  const modelBreakdown: SessionSummary['modelBreakdown'] = {}
  const models = spec.modelCosts ?? { [spec.model ?? 'test-model']: { costUSD: spec.costUSD, calls: spec.calls } }
  let totalCost = 0
  let totalCalls = 0
  for (const [model, d] of Object.entries(models)) {
    modelBreakdown[model] = {
      calls: d.calls,
      costUSD: d.costUSD,
      savingsUSD: 0,
      tokens: { inputTokens: 0, outputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, webSearchRequests: 0 },
    }
    totalCost += d.costUSD
    totalCalls += d.calls
  }
  const costUSD = spec.modelCosts ? totalCost : spec.costUSD
  const calls = spec.modelCosts ? totalCalls : spec.calls
  return {
    sessionId: spec.sessionId,
    project: 'proj',
    firstTimestamp: spec.firstTimestamp ?? '2026-03-10T10:00:00.000Z',
    lastTimestamp: spec.firstTimestamp ?? '2026-03-10T11:00:00.000Z',
    totalCostUSD: costUSD,
    totalSavingsUSD: 0,
    totalInputTokens: spec.inputTokens ?? 0,
    totalOutputTokens: spec.outputTokens ?? 0,
    totalReasoningTokens: 0,
    totalCacheReadTokens: spec.cacheReadTokens ?? 0,
    totalCacheWriteTokens: spec.cacheWriteTokens ?? 0,
    apiCalls: calls,
    turns: [],
    modelBreakdown,
    toolBreakdown: {},
    mcpBreakdown: {},
    bashBreakdown: {},
    categoryBreakdown: {} as SessionSummary['categoryBreakdown'],
    skillBreakdown: {},
    subagentBreakdown: {},
    ...(spec.agentType !== undefined ? { agentType: spec.agentType } : {}),
    ...(spec.totalEstimatedCostUSD !== undefined ? { totalEstimatedCostUSD: spec.totalEstimatedCostUSD } : {}),
  } as SessionSummary
}

function makeProject(project: string, sessions: SessionSummary[]): ProjectSummary {
  const totalCostUSD = sessions.reduce((s, sess) => s + sess.totalCostUSD, 0)
  return {
    project,
    projectPath: project,
    sessions,
    totalCostUSD,
    totalSavingsUSD: 0,
    totalApiCalls: sessions.reduce((s, sess) => s + sess.apiCalls, 0),
    totalProxiedCostUSD: 0,
  }
}

const RANGE_A = { from: '2026-03-02', to: '2026-03-08' }
const RANGE_B = { from: '2026-03-09', to: '2026-03-15' }

// The acceptance fixture: A: X=70, Y=30 → 100. B: X=90, Z=70 → 160.
// Differences X=+20, Y=−30, Z=+70, total=+60. Every complete lens must
// reconcile the global difference before display rounding.
function acceptanceFixture(): { projectsA: ProjectSummary[]; projectsB: ProjectSummary[] } {
  return {
    projectsA: [
      makeProject('/work/x', [makeSession({ sessionId: 'x1', model: 'model-x', costUSD: 70, calls: 7 })]),
      makeProject('/work/y', [makeSession({ sessionId: 'y1', model: 'model-y', costUSD: 30, calls: 3 })]),
    ],
    projectsB: [
      makeProject('/work/x', [makeSession({ sessionId: 'x1', model: 'model-x', costUSD: 90, calls: 9 })]),
      makeProject('/work/z', [makeSession({ sessionId: 'z1', model: 'model-z', costUSD: 70, calls: 7 })]),
    ],
  }
}

function lensSum(rows: Array<{ diff: number }>): number {
  return rows.reduce((s, row) => s + row.diff, 0)
}

describe('buildPeriodDiffReport — acceptance fixture', () => {
  it('keeps same-label projects separate by canonical path through drill-down', () => {
    const one = { ...makeProject('app', [makeSession({ sessionId: 'shared', costUSD: 3, calls: 1 })]), projectPath: '/work/a/app' }
    const two = { ...makeProject('app', [makeSession({ sessionId: 'shared', costUSD: 5, calls: 1 })]), projectPath: '/work/b/app' }
    const report = buildPeriodDiffReport({ provider: 'all', rangeA: RANGE_A, rangeB: RANGE_B, projectsA: [], projectsB: [one, two] })
    expect(report.projects.map(p => [p.key, p.costB])).toEqual([['/work/b/app', 5], ['/work/a/app', 3]])
    expect(lensSum(report.projects)).toBe(report.totals.diff.cost)
    expect(diffSessions([], [one, two], 'project', '/work/a/app')).toMatchObject([{ costB: 3 }])
    expect(diffSessions([], [one, two], 'project', '/work/b/app')).toMatchObject([{ costB: 5 }])
    expect(diffSessions([], [one, two], 'project', 'app')).toEqual([])
  })

  it('counts and lists sessions as the session list does, with what helpers did in the session that started them', () => {
    const helper = (sessionId: string, model: string, costUSD: number, firstTimestamp: string) => ({ ...makeSession({ sessionId, model, costUSD, calls: 2, firstTimestamp }), lineage: { role: 'child', evidence: 'provider-recorded', parentSessionId: 'main' } } as SessionSummary)
    const main = (costUSD: number) => ({ ...makeSession({ sessionId: 'main', model: 'model-x', costUSD, calls: 1, firstTimestamp: '2026-03-03T10:00:00.000Z' }), title: 'The search' })
    const projectsA = [makeProject('/work/app', [main(10), helper('h1', 'model-y', 4, '2026-03-03T10:05:00.000Z')])]
    const projectsB = [makeProject('/work/app', [helper('h2', 'model-y', 5, '2026-03-09T10:05:00.000Z'), main(20), helper('h3', 'model-y', 6, '2026-03-09T10:06:00.000Z')]), makeProject('/work/site', [makeSession({ sessionId: 'other', costUSD: 1, calls: 1 })])]
    const report = buildPeriodDiffReport({ provider: 'all', rangeA: RANGE_A, rangeB: RANGE_B, projectsA, projectsB })
    expect(report.totals).toMatchObject({ A: { sessions: 2 }, B: { sessions: 4 } })
    expect(report.listedSessions).toEqual({ A: 1, B: 2 })
    expect(diffSessions(projectsA, projectsB, 'project', '/work/app')).toHaveLength(4)
    expect(diffSessions(projectsA, projectsB, 'project', '/work/app', true)).toMatchObject([{ sessionId: 'main', title: 'The search', costA: 14, costB: 31, callsA: 3, callsB: 5, startedAt: '2026-03-03T10:00:00.000Z' }])
    // Also where only its helpers used the model.
    expect(diffSessions(projectsA, projectsB, 'model', 'model-y', true)).toMatchObject([{ sessionId: 'main', name: 'The search', costA: 4, costB: 11 }])
  })

  it('lists one session of each account where two have the same id, as the session list does', () => {
    const of = (id: string, costUSD: number) => ({ ...makeSession({ sessionId: 'shared', costUSD, calls: 1 }), source: { id, label: id, path: id, kind: 'claude-config' as const } })
    const projectsA = [makeProject('/work/app', [of('one', 3)])], projectsB = [makeProject('/work/app', [of('one', 4), of('two', 5)])]
    expect(buildPeriodDiffReport({ provider: 'all', rangeA: RANGE_A, rangeB: RANGE_B, projectsA, projectsB }).listedSessions).toEqual({ A: 1, B: 2 })
    const rows = diffSessions(projectsA, projectsB, 'project', '/work/app', true)
    expect(rows).toMatchObject([{ costA: 0, costB: 5 }, { costA: 3, costB: 4 }])
    expect(new Set(rows.map(row => row.identity)).size).toBe(2)
  })

  it('adds multiple summaries of the same canonical project instead of overwriting', () => {
    const one = makeProject('/work/app', [makeSession({ sessionId: 'one', costUSD: 3, calls: 1 })])
    const two = makeProject('/work/app', [makeSession({ sessionId: 'two', costUSD: 5, calls: 1 })])
    const report = buildPeriodDiffReport({ provider: 'all', rangeA: RANGE_A, rangeB: RANGE_B, projectsA: [], projectsB: [one, two] })
    expect(report.projects).toMatchObject([{ key: '/work/app', costB: 8, callsB: 2 }])
  })

  const { projectsA, projectsB } = acceptanceFixture()
  const report = buildPeriodDiffReport({ provider: 'all', rangeA: RANGE_A, rangeB: RANGE_B, projectsA, projectsB })

  it('reports the global difference B − A', () => {
    expect(report.totals.A.cost).toBe(100)
    expect(report.totals.B.cost).toBe(160)
    expect(report.totals.diff.cost).toBe(60)
    expect(report.totals.pct.cost).toBeCloseTo(60, 10)
  })

  it('reconciles the project lens with the global difference', () => {
    const x = report.projects.find(row => row.key === '/work/x')
    const y = report.projects.find(row => row.key === '/work/y')
    const z = report.projects.find(row => row.key === '/work/z')
    expect(x).toMatchObject({ costA: 70, costB: 90, diff: 20, status: 'up' })
    expect(y).toMatchObject({ costA: 30, costB: 0, diff: -30, status: 'gone' })
    expect(z).toMatchObject({ costA: 0, costB: 70, diff: 70, status: 'new' })
    expect(y!.pct).toBeCloseTo(-100, 10)
    expect(z!.pct).toBeNull() // New: no infinite percentage.
    expect(lensSum(report.projects)).toBeCloseTo(report.totals.diff.cost, 10)
  })

  it('reconciles the separate model lens with the same global difference', () => {
    const byKey = new Map(report.models.map(row => [row.key, row]))
    expect(byKey.get('model-x')!.diff).toBe(20)
    expect(byKey.get('model-y')!.diff).toBe(-30)
    expect(byKey.get('model-z')!.diff).toBe(70)
    expect(lensSum(report.models)).toBeCloseTo(report.totals.diff.cost, 10)
    // Lenses are perspectives, not partitions to be summed together — the
    // report carries them separately and nothing adds projects + models.
  })

  it('shows both ranges, their duration, and disjointness', () => {
    expect(report.rangeA).toMatchObject({ from: '2026-03-02', to: '2026-03-08', days: 7 })
    expect(report.rangeB).toMatchObject({ from: '2026-03-09', to: '2026-03-15', days: 7 })
    expect(report.durationDeltaDays).toBe(0)
    expect(report.overlapDays).toBe(0)
  })

  it('normalizes per day and per 100 calls with explicit denominators', () => {
    // A: $100 over 10 calls → $10/call → $1000 per 100 calls; B: $160/16 calls.
    expect(report.normalized.perDay).toMatchObject({ a: 100 / 7, b: 160 / 7 })
    expect(report.normalized.per100Calls).toMatchObject({ a: 1000, b: 1000, diff: 0 })
    expect(report.normalized.denominators.perDay).toContain('A: 7')
    expect(report.normalized.denominators.per100Calls).toContain('calls × 100')
  })
})

describe('edge cases', () => {
  it('A = 0: every row is New, no percentage is invented, per-100-calls is unavailable', () => {
    const report = buildPeriodDiffReport({
      provider: 'all',
      rangeA: RANGE_A,
      rangeB: RANGE_B,
      projectsA: [],
      projectsB: [makeProject('/work/z', [makeSession({ sessionId: 'z1', model: 'model-z', costUSD: 70, calls: 7 })])],
    })
    expect(report.totals.A.cost).toBe(0)
    expect(report.totals.diff.cost).toBe(70)
    expect(report.projects).toHaveLength(1)
    expect(report.projects[0]).toMatchObject({ status: 'new', pct: null, diff: 70 })
    expect(report.models[0]).toMatchObject({ status: 'new', pct: null })
    // No calls in A → cost per 100 calls is unavailable, not zero and not ∞.
    expect(report.normalized.per100Calls.a).toBeNull()
    expect(report.normalized.per100Calls.diff).toBeNull()
    // Per-day still works: 0 days with data is a zero denominator too.
    expect(report.normalized.perDay.a).toBe(0)
  })

  it('B = 0: every row is Gone, the difference is −A', () => {
    const report = buildPeriodDiffReport({
      provider: 'all',
      rangeA: RANGE_A,
      rangeB: RANGE_B,
      projectsA: [makeProject('/work/y', [makeSession({ sessionId: 'y1', model: 'model-y', costUSD: 30, calls: 3 })])],
      projectsB: [],
    })
    expect(report.totals.diff.cost).toBe(-30)
    expect(report.projects[0]).toMatchObject({ status: 'gone', diff: -30 })
    expect(report.projects[0]!.pct).toBeCloseTo(-100, 10)
    expect(report.normalized.per100Calls.b).toBeNull()
  })

  it('ranges of different lengths normalize honestly and report the duration delta', () => {
    const report = buildPeriodDiffReport({
      provider: 'all',
      rangeA: { from: '2026-03-02', to: '2026-03-08' }, // 7 days
      rangeB: { from: '2026-03-09', to: '2026-03-22' }, // 14 days
      projectsA: [makeProject('/w', [makeSession({ sessionId: 'a', costUSD: 70, calls: 7 })])],
      projectsB: [makeProject('/w', [makeSession({ sessionId: 'b', costUSD: 140, calls: 14 })])],
    })
    expect(report.durationDeltaDays).toBe(7)
    expect(report.normalized.perDay).toMatchObject({ a: 10, b: 10, diff: 0 })
    // Raw totals doubled, normalized per day did not — the view must show both.
    expect(report.totals.diff.cost).toBe(70)
  })

  it('overlapping ranges report their overlap in days', () => {
    const report = buildPeriodDiffReport({
      provider: 'all',
      rangeA: { from: '2026-03-05', to: '2026-03-11' },
      rangeB: { from: '2026-03-09', to: '2026-03-15' },
      projectsA: [makeProject('/w', [makeSession({ sessionId: 'a', costUSD: 1, calls: 1 })])],
      projectsB: [makeProject('/w', [makeSession({ sessionId: 'b', costUSD: 2, calls: 1 })])],
    })
    expect(report.overlapDays).toBe(3) // Mar 9, 10, 11.
  })

  it('unpriced models and estimated cost are surfaced as coverage, not hidden', () => {
    // 'mystery-model' has calls but no price → cost 0 and it lands in
    // unpricedModels via the shared buildPeriodData rules.
    const report = buildPeriodDiffReport({
      provider: 'all',
      rangeA: RANGE_A,
      rangeB: RANGE_B,
      projectsA: [makeProject('/w', [makeSession({ sessionId: 'a', model: 'mystery-model', costUSD: 0, calls: 4 })])],
      projectsB: [makeProject('/w', [makeSession({ sessionId: 'b', model: 'claude-sonnet-4-5', costUSD: 5, calls: 4 })])],
    })
    expect(report.coverage.unpricedModelsA.map(m => m.model)).toContain('mystery-model')
    expect(report.coverage.pricingCoverageA).toBeLessThan(1)
  })
})

describe('calendar arithmetic', () => {
  it('counts days across a month boundary by walking local midnights', () => {
    expect(countLocalDays('2026-02-27', '2026-03-03')).toBe(5)
    expect(countLocalDays('2026-01-31', '2026-02-01')).toBe(2)
  })

  it('counts days across DST transitions without millisecond math', () => {
    // US DST starts 2026-03-08; EU DST starts 2026-10-25 and ends 2026-03-29.
    // Whatever the runner's timezone, a calendar walk counts calendar days.
    expect(countLocalDays('2026-03-07', '2026-03-09')).toBe(3)
    expect(countLocalDays('2026-10-24', '2026-10-26')).toBe(3)
    expect(countLocalDays('2026-03-28', '2026-03-30')).toBe(3)
  })

  it('defaults to the last seven complete days vs the seven before', () => {
    const ranges = defaultSevenDayRanges(new Date(2026, 2, 15, 12, 0, 0)) // Mar 15 2026, noon local
    expect(ranges.B).toEqual({ from: '2026-03-08', to: '2026-03-14' })
    expect(ranges.A).toEqual({ from: '2026-03-01', to: '2026-03-07' })
    expect(rangeInfo(ranges.A).days).toBe(7)
    expect(rangeInfo(ranges.B).days).toBe(7)
    // Today (Mar 15) is deliberately outside both ranges: it is not complete.
  })

  it('rejects inverted ranges as zero days', () => {
    expect(countLocalDays('2026-03-10', '2026-03-01')).toBe(0)
  })

  it('round-trips a DateRange through localRangeInfo', () => {
    const info = localRangeInfo({ start: new Date(2026, 2, 9), end: new Date(2026, 2, 15, 23, 59, 59, 999) })
    expect(info).toEqual({ from: '2026-03-09', to: '2026-03-15', days: 7 })
  })
})

describe('sessions spanning the A/B boundary', () => {
  // The parser hands each range a post-slice tree: the same session carries
  // only its in-range calls on each side. The drill-down must join the two
  // halves into ONE row keyed by the canonical identity — never two sessions.
  it('joins both halves of a boundary-straddling session', () => {
    const session = (cost: number, calls: number): SessionSummary =>
      makeSession({ sessionId: 'straddle-1', model: 'model-x', costUSD: cost, calls, title: 'long run' })
    const report = buildPeriodDiffReport({
      provider: 'all',
      rangeA: RANGE_A,
      rangeB: RANGE_B,
      projectsA: [makeProject('/work/x', [session(30, 3)])],
      projectsB: [makeProject('/work/x', [session(40, 4)])],
    })
    expect(report.projects).toHaveLength(1)
    expect(report.projects[0]).toMatchObject({ costA: 30, costB: 40, diff: 10 })

    const rows = diffSessions(
      [makeProject('/work/x', [session(30, 3)])],
      [makeProject('/work/x', [session(40, 4)])],
      'project',
      '/work/x',
    )
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ sessionId: 'straddle-1', costA: 30, costB: 40, diff: 10, callsA: 3, callsB: 4 })
    expect(rows[0]!.identity).toContain('straddle-1')
  })

  it('joins a split session whose primary project differs between the ranges', () => {
    const slice = (cost: number, primaryProjectPath: string, primary: boolean): SessionSummary =>
      ({ ...makeSession({ sessionId: 'moved-1', model: 'model-x', costUSD: cost, calls: 1 }), projectSplit: { primaryProject: primaryProjectPath, primaryProjectPath, primary } })
    const projectsA = [makeProject('/home', [slice(30, '/home', true)]), makeProject('/app', [slice(10, '/home', false)])]
    const projectsB = [makeProject('/home', [slice(5, '/app', false)]), makeProject('/app', [slice(50, '/app', true)])]
    expect(diffSessions(projectsA, projectsB, 'model', 'model-x')).toMatchObject([{ sessionId: 'moved-1', costA: 40, costB: 55 }])
    expect(diffSessions(projectsA, projectsB, 'project', '/home')).toMatchObject([{ sessionId: 'moved-1', costA: 30, costB: 5 }])
    const unsplitA = [makeProject('/home', [makeSession({ sessionId: 'moved-1', model: 'model-x', costUSD: 30, calls: 1 })])]
    expect(diffSessions(unsplitA, projectsB, 'project', '/home')).toMatchObject([{ sessionId: 'moved-1', costA: 30, costB: 5 }])
    expect(diffSessions(projectsA, projectsB, 'model', 'model-x', true)).toMatchObject([{ sessionId: 'moved-1', costA: 40, costB: 55 }])
    expect(buildPeriodDiffReport({ provider: 'all', rangeA: RANGE_A, rangeB: RANGE_B, projectsA, projectsB }).listedSessions).toEqual({ A: 1, B: 1 })
  })

  it('drills by model across projects and by project across models', () => {
    const a = [makeProject('/w1', [makeSession({ sessionId: 's1', modelCosts: { 'm-a': { costUSD: 10, calls: 1 }, 'm-b': { costUSD: 5, calls: 1 } } })])]
    const b = [makeProject('/w2', [makeSession({ sessionId: 's2', modelCosts: { 'm-a': { costUSD: 25, calls: 2 } } })])]
    // Two DIFFERENT sessions (a bare sessionId is not globally unique — the
    // identity includes the project path), so the model lens yields two rows.
    const byModel = diffSessions(a, b, 'model', 'm-a')
    expect(byModel).toHaveLength(2)
    const pairA = byModel.find(row => row.costA === 10)
    const pairB = byModel.find(row => row.costB === 25)
    expect(pairA).toMatchObject({ costB: 0, diff: -10 })
    expect(pairB).toMatchObject({ costA: 0, diff: 25 })
    expect(lensSum(byModel)).toBe(15)
    // m-b exists only in A → its own row, status via negative diff.
    const goneModel = diffSessions(a, b, 'model', 'm-b')
    expect(goneModel).toHaveLength(1)
    expect(goneModel[0]).toMatchObject({ costA: 5, costB: 0, diff: -5 })
    const byProject = diffSessions(a, b, 'project', '/w2')
    expect(byProject).toHaveLength(1)
    expect(byProject[0]).toMatchObject({ costA: 0, costB: 25 })
  })
})

function day(date: string, cost: number, carried?: true): DailyEntry {
  return {
    date,
    cost,
    savingsUSD: 0,
    calls: 1,
    sessions: 1,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    editTurns: 0,
    oneShotTurns: 0,
    models: {},
    categories: {},
    providers: {},
    ...(carried ? { carried: true as const } : {}),
  }
}

describe('history basis (aggregate-only carried history)', () => {
  const cache: DailyCache = {
    version: 21,
    savingsConfigHash: '',
    lastComputedDate: '2026-03-15',
    days: [
      day('2026-03-03', 10),          // fully explained by detail
      day('2026-03-05', 12, true),    // sources gone: 12 in history, 0 in detail
      day('2026-03-11', 4),           // explained
      day('2026-03-13', 9, true),     // sources gone on the B side
    ],
  }

  it('lists only the days history holds that session detail cannot explain', () => {
    const freshA = [day('2026-03-03', 10)]
    const freshB = [day('2026-03-11', 4)]
    const basis = historyBasis(cache, RANGE_A, RANGE_B, 'all', freshA, freshB)
    expect(basis.aggregateOnly.A).toBeCloseTo(12, 10)
    expect(basis.aggregateOnly.B).toBeCloseTo(9, 10)
    expect(basis.days.A.map(row => row.date)).toEqual(['2026-03-05'])
    expect(basis.days.B.map(row => row.date)).toEqual(['2026-03-13'])
    // The totals NEVER include the aggregate-only amount: the detail basis
    // stays reconciled with its own lenses.
    expect(basis.detailCost.A).toBe(10)
    expect(basis.historyCost.A).toBe(22)
  })

  it('never reports a negative unexplained remainder when detail leads history', () => {
    const plainCache: DailyCache = { ...cache, days: [day('2026-03-03', 10)] }
    const basis = historyBasis(plainCache, RANGE_A, RANGE_B, 'all', [day('2026-03-03', 15)], [])
    expect(basis.aggregateOnly.A).toBe(0)
    expect(basis.days.A).toHaveLength(0)
  })

  it('holds the sessions of some projects against those projects alone', () => {
    const stats = (cost: number) => ({ cost, calls: 1, savingsUSD: 0, sessions: 1 })
    const mixed: DailyCache = { ...cache, days: [{ ...day('2026-03-03', 100), projects: { app: stats(10), other: stats(90) } }] }
    const missing = (only: { project?: string[]; exclude?: string[] }, detail: number) =>
      historyBasis(mixed, RANGE_A, RANGE_B, 'all', [day('2026-03-03', detail)], [], only).aggregateOnly.A
    expect(missing({ project: ['app'] }, 10)).toBe(0)
    expect(missing({ exclude: ['other'] }, 10)).toBe(0)
    expect(missing({ project: ['app'] }, 4)).toBe(6)
  })

  it('does not call the gateway cost missing, which is in no total', () => {
    const slice = { cost: 40, calls: 1, savingsUSD: 0, sessions: 1 }
    const gateway: DailyCache = { ...cache, days: [{ ...day('2026-03-03', 50), providers: { 'vercel-gateway': slice } }] }
    expect(historyBasis(gateway, RANGE_A, RANGE_B, 'all', [day('2026-03-03', 10)], []).aggregateOnly.A).toBe(0)
  })
})

describe('overlap helper', () => {
  it('handles disjoint and identical ranges', () => {
    expect(overlapDays({ from: '2026-03-01', to: '2026-03-07' }, { from: '2026-03-09', to: '2026-03-15' })).toBe(0)
    expect(overlapDays(RANGE_A, RANGE_A)).toBe(7)
  })
})

describe('lenses from the single calls', () => {
  const call = (costUSD: number, extra: Partial<ParsedApiCall> = {}): ParsedApiCall => ({ provider: 'claude', model: 'test-model', costUSD, timestamp: '2026-03-03T10:00:00Z', deduplicationKey: '', usage: {}, tools: [], bashCommands: [], skills: [], mcpTools: [], ...extra } as unknown as ParsedApiCall)
  const turn = (category: string, calls: ParsedApiCall[], gitBranch?: string): ClassifiedTurn => ({ timestamp: '2026-03-03T10:00:00Z', category, userMessage: '', assistantCalls: calls, ...(gitBranch ? { gitBranch } : {}) } as ClassifiedTurn)
  const withTurns = (spec: SessionSpec, ...turns: ClassifiedTurn[]): SessionSummary => ({ ...makeSession(spec), turns })
  const projectsA = [makeProject('/work/x', [withTurns({ sessionId: 'x1', costUSD: 10, calls: 4 },
    turn('coding', [call(1)]), turn('coding', [call(2), call(1, { supplementaryAccounting: true })], 'main'), turn('testing', [call(3)]), turn('testing', [call(2)], 'fix/a'))])]
  const projectsB = [
    makeProject('/work/x', [withTurns({ sessionId: 'x1', costUSD: 5, calls: 1 }, turn('coding', [call(5)], 'main'))]),
    makeProject('/work/y', [withTurns({ sessionId: 'y1', provider: 'cursor', costUSD: 6, calls: 1 }, turn('feature', [call(6, { provider: 'cursor' })], 'main'))]),
  ]
  const report = buildPeriodDiffReport({ provider: 'all', rangeA: RANGE_A, rangeB: RANGE_B, projectsA, projectsB, toolNames: new Map([['claude', 'Claude']]), firstDay: '2026-03-01' })
  const short = (rows: typeof report.tools) => rows.map(({ key, name, costA, costB, callsA, callsB }) => [key, name, costA, costB, callsA, callsB])

  it('adds up to the totals of both periods, with what no call says in a row of its own', () => {
    for (const rows of [report.projects, report.models, report.tools, report.branches, report.work]) {
      expect(rows.reduce((sum, row) => sum + row.costA, 0)).toBeCloseTo(report.totals.A.cost, 9)
      expect(rows.reduce((sum, row) => sum + row.costB, 0)).toBeCloseTo(report.totals.B.cost, 9)
      expect(rows.reduce((sum, row) => sum + row.callsA, 0)).toBe(report.totals.A.calls)
    }
    // The session holds $10.00, its calls $9.00.
    expect(short(report.work)).toEqual([['feature', 'Feature Dev', 0, 6, 0, 1], ['testing', 'Testing', 5, 0, 2, 0], ['coding', 'Coding', 4, 5, 2, 1], ['', undefined, 1, 0, 0, 0]])
    expect(short(report.tools)).toEqual([['grok', 'grok', 0, 6, 0, 1], ['claude', 'Claude', 9, 5, 4, 1], ['', undefined, 1, 0, 0, 0]])
  })

  it('carries a branch on until a turn names another, and keeps the same name in two projects apart', () => {
    expect(short(report.branches)).toEqual([
      ['main /work/y', 'main', 0, 6, 0, 1], ['', undefined, 2, 0, 1, 0], ['fix/a /work/x', 'fix/a', 2, 0, 1, 0], ['main /work/x', 'main', 6, 5, 2, 1],
    ])
    expect(report.branches.map(row => row.project)).toEqual(['/work/y', undefined, '/work/x', '/work/x'])
  })

  it('finds the sessions behind each, with only the part that counts there', () => {
    const drill = (dimension: 'tool' | 'branch' | 'work', key: string) => diffSessions(projectsA, projectsB, dimension, key).map(row => [row.sessionId, row.costA, row.costB, row.callsA, row.callsB])
    expect(drill('work', 'testing')).toEqual([['x1', 5, 0, 2, 0]])
    expect(drill('branch', 'main /work/x')).toEqual([['x1', 6, 5, 2, 1]])
    expect(drill('tool', 'grok')).toEqual([['y1', 0, 6, 0, 1]])
    expect(drill('tool', 'codex')).toEqual([])
  })

  it('says which part of a cost is an estimate, in every lens', () => {
    const guess = (costUSD: number) => call(costUSD, { isEstimated: true })
    const session = { ...withTurns({ sessionId: 'x1', costUSD: 4, calls: 2 }, turn('coding', [guess(3), call(1, { isEstimated: true, estimatedCostUSD: 0.25 })], 'main')), totalEstimatedCostUSD: 3.25 }
    session.modelBreakdown = { M: { ...session.modelBreakdown['test-model'], calls: 2, costUSD: 4, estimatedCostUSD: 3.25 } } as unknown as SessionSummary['modelBreakdown']
    const guessed = { ...makeProject('/work/x', [session]), totalEstimatedCostUSD: 3.25 }
    const report = buildPeriodDiffReport({ provider: 'all', rangeA: RANGE_A, rangeB: RANGE_B, projectsA: [], projectsB: [guessed] })
    for (const rows of [report.projects, report.models, report.tools, report.branches, report.work]) {
      expect(rows).toMatchObject([{ costB: 4, estimatedB: 3.25 }])
      expect(rows[0]).not.toHaveProperty('estimatedA')
    }
    for (const [dimension, key] of [['project', '/work/x'], ['model', 'M'], ['work', 'coding']] as const) expect(diffSessions([], [guessed], dimension, key)).toMatchObject([{ costB: 4, estimatedB: 3.25 }])
  })

  it('names a session without its secrets, and says where and when it began', () => {
    const rows = diffSessions([makeProject('/work/x', [{ ...makeSession({ sessionId: 'x1', costUSD: 1, calls: 1, firstTimestamp: '2026-03-04T10:00:00.000Z' }), title: 'Rotate password=hunter2hunter2' }])],
      [makeProject('/work/x', [makeSession({ sessionId: 'x1', costUSD: 1, calls: 1, firstTimestamp: '2026-03-10T10:00:00.000Z' })])], 'project', '/work/x')
    expect(rows).toMatchObject([{ name: 'Rotate password=••••', place: 'x', startedAt: '2026-03-04T10:00:00.000Z' }])
  })

  it('knows the first day of use, also when it is today', () => {
    expect(report.firstDay).toBe('2026-03-01')
    const day = (date: string, cost: number, calls = 0) => ({ date, cost, calls }) as DailyEntry
    expect(firstKnownDay({ days: [day('1970-01-01', 5), day('2026-02-01', 0), day('2026-02-03', 0, 2), day('2026-02-04', 1)], complete: true })).toBe('2026-02-03')
    expect(firstKnownDay({ days: [], complete: true }, [], projectsA)).toBe('2026-03-03')
    expect(firstKnownDay({ days: [], complete: true }, [])).toBeUndefined()
    // Files are still being read.
    expect(firstKnownDay({ days: [day('2026-02-04', 1)], complete: false }, projectsA)).toBeUndefined()
  })
})

describe('buildPeriodDiffReport — costComparable', () => {
  const withTokens = (sessionId: string, modelCosts: Record<string, { costUSD: number; calls: number; tokens?: number }>): ProjectSummary => {
    const sess = makeSession({ sessionId, costUSD: 0, calls: 0, modelCosts })
    for (const [model, d] of Object.entries(modelCosts)) {
      sess.modelBreakdown[model]!.tokens.inputTokens = d.tokens ?? 100
    }
    return makeProject('/work/p', [sess])
  }

  it('flags costComparable false once either period exceeds 10% unpriced calls, matching the 90% boundary', () => {
    const fullyPriced = [withTokens('a', { 'priced-model': { costUSD: 10, calls: 10 } })]
    const atBoundary = [withTokens('b', { 'priced-model': { costUSD: 9, calls: 9 }, 'example-new-model': { costUSD: 0, calls: 1 } })]
    const belowBoundary = [withTokens('c', { 'priced-model': { costUSD: 89, calls: 89 }, 'example-new-model': { costUSD: 0, calls: 11 } })]
    const allUnpriced = [withTokens('d', { 'example-new-model': { costUSD: 0, calls: 5 } })]

    const full = buildPeriodDiffReport({ provider: 'all', rangeA: RANGE_A, rangeB: RANGE_B, projectsA: fullyPriced, projectsB: fullyPriced })
    expect(full.coverage.costComparable).toBe(true)

    const empty = buildPeriodDiffReport({ provider: 'all', rangeA: RANGE_A, rangeB: RANGE_B, projectsA: [], projectsB: fullyPriced })
    expect(empty.coverage.pricingCoverageA).toBe(1)
    expect(empty.coverage.costComparable).toBe(true)

    const edge = buildPeriodDiffReport({ provider: 'all', rangeA: RANGE_A, rangeB: RANGE_B, projectsA: fullyPriced, projectsB: atBoundary })
    expect(edge.coverage.pricingCoverageB).toBeCloseTo(0.9, 10)
    expect(edge.coverage.costComparable).toBe(true)

    const over = buildPeriodDiffReport({ provider: 'all', rangeA: RANGE_A, rangeB: RANGE_B, projectsA: fullyPriced, projectsB: belowBoundary })
    expect(over.coverage.pricingCoverageB).toBeCloseTo(0.89, 10)
    expect(over.coverage.costComparable).toBe(false)

    const reversed = buildPeriodDiffReport({ provider: 'all', rangeA: RANGE_A, rangeB: RANGE_B, projectsA: belowBoundary, projectsB: fullyPriced })
    expect(reversed.coverage.costComparable).toBe(false)

    const none = buildPeriodDiffReport({ provider: 'all', rangeA: RANGE_A, rangeB: RANGE_B, projectsA: [], projectsB: allUnpriced })
    expect(none.coverage.pricingCoverageB).toBe(0)
    expect(none.coverage.costComparable).toBe(false)
  })

  it('flags costComparable false once over 10% of the cost of a period is known only from the daily history', () => {
    const projects = [withTokens('a', { 'priced-model': { costUSD: 90, calls: 10 } })]
    const comparable = (A: number, B: number) => buildPeriodDiffReport({
      provider: 'all', rangeA: RANGE_A, rangeB: RANGE_B, projectsA: projects, projectsB: projects,
      history: { historyCost: { A: 90 + A, B: 90 + B }, detailCost: { A: 90, B: 90 }, days: { A: [], B: [] }, aggregateOnly: { A, B }, basis: '' },
    }).coverage.costComparable
    expect(comparable(10, 10)).toBe(true)
    expect(comparable(11, 0)).toBe(false)
    expect(comparable(0, 11)).toBe(false)
  })
})

describe('buildPeriodDiffReport — agent lens', () => {
  it('reconciles agent spend, calls, and estimates with totals and separates real "main" from "(main)"', () => {
    const projectsA = [
      makeProject('/work/app', [
        makeSession({ sessionId: 'm1', model: 'model-x', costUSD: 20, calls: 2, totalEstimatedCostUSD: 5 }),
        makeSession({ sessionId: 'e1', agentType: 'Explore', model: 'model-x', costUSD: 10, calls: 1, totalEstimatedCostUSD: 2 }),
        makeSession({ sessionId: 'r1', agentType: 'reviewer', model: 'model-y', costUSD: 6, calls: 3 }),
      ]),
    ]
    const projectsB = [
      makeProject('/work/app', [
        makeSession({ sessionId: 'm1', model: 'model-x', costUSD: 25, calls: 3, totalEstimatedCostUSD: 4 }),
        makeSession({ sessionId: 'e1', agentType: 'Explore', model: 'model-x', costUSD: 30, calls: 4, totalEstimatedCostUSD: 6 }),
        makeSession({ sessionId: 'rm', agentType: 'main', model: 'model-x', costUSD: 8, calls: 1 }),
        makeSession({ sessionId: 'p1', agentType: 'Plan', model: 'model-z', costUSD: 12, calls: 2 }),
      ]),
      makeProject('/work/other', [
        makeSession({ sessionId: 'c1', provider: 'codex', model: 'model-c', costUSD: 5, calls: 1 }),
      ]),
    ]

    const report = buildPeriodDiffReport({ provider: 'all', rangeA: RANGE_A, rangeB: RANGE_B, projectsA, projectsB })
    expect(report.agents.reduce((s, r) => s + r.costA, 0)).toBeCloseTo(report.totals.A.cost, 10)
    expect(report.agents.reduce((s, r) => s + r.costB, 0)).toBeCloseTo(report.totals.B.cost, 10)
    expect(report.agents.reduce((s, r) => s + r.diff, 0)).toBeCloseTo(report.totals.diff.cost, 10)
    expect(report.agents.reduce((s, r) => s + r.callsA, 0)).toBe(report.totals.A.calls)
    expect(report.agents.reduce((s, r) => s + r.callsB, 0)).toBe(report.totals.B.calls)

    const byKey = new Map(report.agents.map(r => [r.key, r]))
    expect(byKey.get('(main)')).toMatchObject({ costA: 20, costB: 30, diff: 10, callsA: 2, callsB: 4, status: 'up', estimatedA: 5, estimatedB: 4 })
    expect(byKey.get('main')).toMatchObject({ costA: 0, costB: 8, diff: 8, callsA: 0, callsB: 1, status: 'new', pct: null })
    expect(byKey.get('Explore')).toMatchObject({ costA: 10, costB: 30, diff: 20, callsA: 1, callsB: 4, status: 'up', estimatedA: 2, estimatedB: 6 })
    expect(byKey.get('Plan')).toMatchObject({ costA: 0, costB: 12, diff: 12, callsA: 0, callsB: 2, status: 'new', pct: null })
    expect(byKey.get('reviewer')).toMatchObject({ costA: 6, costB: 0, diff: -6, callsA: 3, callsB: 0, status: 'gone' })
    expect(byKey.get('reviewer')!.pct).toBeCloseTo(-100, 10)
    // Sorted by |diff| desc: Explore (20), Plan (12), (main) (10), main (8), reviewer (-6).
    expect(report.agents.map(r => r.key)).toEqual(['Explore', 'Plan', '(main)', 'main', 'reviewer'])
  })

  it('drills into agent sessions including boundary straddlers and helper folding when listed', () => {
    const parent = (costUSD: number, calls: number): SessionSummary =>
      ({ ...makeSession({ sessionId: 'main-s', model: 'model-x', costUSD, calls, firstTimestamp: '2026-03-03T10:00:00.000Z' }), title: 'Main work' })
    const helper = (sessionId: string, agentType: string, costUSD: number, calls: number, firstTimestamp: string): SessionSummary =>
      ({ ...makeSession({ sessionId, agentType, model: 'model-y', costUSD, calls, firstTimestamp }), lineage: { role: 'child', evidence: 'provider-recorded', parentSessionId: 'main-s' } })
    const realMainAgent = (costUSD: number): SessionSummary =>
      makeSession({ sessionId: 'real-main', agentType: 'main', model: 'model-y', costUSD, calls: 1 })

    const projectsA = [makeProject('/work/app', [
      parent(10, 1),
      helper('h-straddle', 'Explore', 4, 2, '2026-03-03T10:05:00.000Z'),
    ])]
    const projectsB = [makeProject('/work/app', [
      parent(15, 2),
      helper('h-straddle', 'Explore', 6, 3, '2026-03-09T10:05:00.000Z'),
      helper('h-b2', 'Explore', 5, 1, '2026-03-09T10:10:00.000Z'),
      realMainAgent(7),
    ])]

    // Unlisted: each subagent session is its own row; the straddler joins across A and B.
    const exploreRaw = diffSessions(projectsA, projectsB, 'agent', 'Explore')
    expect(exploreRaw).toHaveLength(2)
    expect(exploreRaw.find(r => r.sessionId === 'h-straddle')).toMatchObject({ costA: 4, costB: 6, diff: 2, callsA: 2, callsB: 3 })
    expect(exploreRaw.find(r => r.sessionId === 'h-b2')).toMatchObject({ costA: 0, costB: 5, diff: 5, callsA: 0, callsB: 1 })

    // Listed: helper spend folds onto the parent session while keeping only the matching agent slice.
    const exploreListed = diffSessions(projectsA, projectsB, 'agent', 'Explore', true)
    expect(exploreListed).toMatchObject([{ sessionId: 'main-s', title: 'Main work', costA: 4, costB: 11, diff: 7, callsA: 2, callsB: 4 }])

    // '(main)' excludes subagent children and the real agent literally named 'main'.
    expect(diffSessions(projectsA, projectsB, 'agent', '(main)', true)).toMatchObject([{ sessionId: 'main-s', costA: 10, costB: 15, diff: 5, callsA: 1, callsB: 2 }])
    expect(diffSessions(projectsA, projectsB, 'agent', 'main')).toMatchObject([{ sessionId: 'real-main', costA: 0, costB: 7, diff: 7, callsA: 0, callsB: 1 }])
  })
})
