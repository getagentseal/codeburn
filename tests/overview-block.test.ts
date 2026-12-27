import { describe, expect, it } from 'vitest'

import { shiftDay } from '../src/cli-date.js'
import { CARRIED_MODEL_NAME, type DailyEntry } from '../src/daily-cache.js'
import { apart, buildOverviewBlock, daysBefore, rangeOfDays, type OverviewBlock, type OverviewInput, type OverviewPeriod, type OverviewSplit } from '../src/overview-block.js'
import { foldedSessionRows } from '../src/sessions-report.js'
import type { ClassifiedTurn, ProjectSummary, SessionSummary, TaskCategory } from '../src/types.js'

type Part = { cost: number; tokens?: number }
function day(date: string, cost: number, o: { tokens?: number; models?: Record<string, Part>; work?: Record<string, number>; tools?: Record<string, Part>; projects?: Record<string, number> | null } = {}): DailyEntry {
  const tokens = o.tokens ?? 0
  const entry: DailyEntry = {
    date, cost, savingsUSD: 0, calls: 1, sessions: 1, inputTokens: tokens, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, editTurns: 2, oneShotTurns: 1,
    models: Object.fromEntries(Object.entries(o.models ?? { 'Opus 4.8': { cost, tokens } }).map(([k, v]) => [k, { calls: 1, cost: v.cost, savingsUSD: 0, inputTokens: v.tokens ?? 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }])),
    categories: Object.fromEntries(Object.entries(o.work ?? { coding: cost }).map(([k, v]) => [k, { turns: 1, cost: v, savingsUSD: 0, editTurns: 2, oneShotTurns: 1 }])),
    providers: Object.fromEntries(Object.entries(o.tools ?? { claude: { cost, tokens } }).map(([k, v]) => [k, { calls: 1, cost: v.cost, savingsUSD: 0, ...(v.tokens === undefined ? {} : { inputTokens: v.tokens }) }])),
  }
  if (o.projects !== null) entry.projects = Object.fromEntries(Object.entries(o.projects ?? { app: cost }).map(([k, v]) => [k, { cost: v, calls: 1, savingsUSD: 0, sessions: 1, path: `/w/${k}` }]))
  return entry
}

type CallSpec = { at: string; cost: number; tokens?: number; written?: number; model?: string; tool?: string; estimated?: boolean }
type TurnSpec = { calls: CallSpec[]; prompt?: string; work?: TaskCategory; branch?: string; edits?: boolean; retries?: number }
let made = 0
function session(turns: TurnSpec[], o: { id?: string; title?: string; helper?: boolean } = {}): SessionSummary {
  const id = o.id ?? `s${++made}`, calls = turns.flatMap(t => t.calls), breakdown: SessionSummary['modelBreakdown'] = {}
  for (const c of calls) {
    const m = breakdown[c.model ?? 'Opus 4.8'] ??= { calls: 0, costUSD: 0, savingsUSD: 0, tokens: { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, webSearchRequests: 0 } }
    m.costUSD += c.cost
  }
  return {
    sessionId: id, project: 'app', title: o.title, firstTimestamp: calls[0]!.at, lastTimestamp: calls.at(-1)!.at, isSidechain: o.helper,
    totalCostUSD: calls.reduce((a, c) => a + c.cost, 0), totalSavingsUSD: 0, totalInputTokens: 0, totalOutputTokens: 0, totalCacheReadTokens: 0, totalCacheWriteTokens: 0, apiCalls: calls.length,
    modelBreakdown: breakdown, toolBreakdown: {}, mcpBreakdown: {}, bashBreakdown: {}, categoryBreakdown: {} as SessionSummary['categoryBreakdown'], skillBreakdown: {}, subagentBreakdown: {},
    turns: turns.map((t): ClassifiedTurn => ({
      userMessage: t.prompt ?? '', timestamp: t.calls[0]!.at, sessionId: id, category: t.work ?? 'coding', retries: t.retries ?? 0, hasEdits: t.edits ?? false, ...(t.branch ? { gitBranch: t.branch } : {}),
      assistantCalls: t.calls.map(c => ({ provider: c.tool ?? 'claude', deduplicationKey: c.at, model: c.model ?? 'Opus 4.8', costUSD: c.cost, ...(c.estimated ? { isEstimated: true } : {}), timestamp: c.at, usage: { inputTokens: c.tokens ?? 0, outputTokens: c.written ?? 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, webSearchRequests: 0 } })) as ClassifiedTurn['assistantCalls'],
    })),
  } as unknown as SessionSummary
}
const project = (name: string, sessions: SessionSummary[]): ProjectSummary => ({ project: name, projectPath: `/w/${name}`, sessions, totalCostUSD: 0, totalSavingsUSD: 0, totalApiCalls: 0 }) as unknown as ProjectSummary
const period = (from: string, to: string, days: DailyEntry[], projects: ProjectSummary[] = []): OverviewPeriod => ({ range: rangeOfDays(from, to), days, projects, sessions: projects.reduce((a, p) => a + p.sessions.length, 0),
  dayProject: (_, stats) => stats.path ? { key: stats.path, name: stats.path.slice(3) } : undefined,
  liveProject: p => ({ key: p.projectPath, name: p.project }),
})
const build = (now: OverviewPeriod, before: OverviewPeriod | null = null, o: Partial<OverviewInput> = {}): OverviewBlock => buildOverviewBlock({
  period: now, before, sessions: foldedSessionRows(now.projects), firstDay: '2026-01-01', firstUse: { model: new Map(), project: new Map(), tool: new Map(), work: new Map() }, projectFilter: false, excludedTool: null, untraced: new Map(), toolNames: new Map([['claude', 'Claude Code'], ['codex', 'Codex']]),
  ...o,
})
const local = (date: string, time: string): string => new Date(`${date}T${time}`).toISOString()
const sum = (split: OverviewSplit, field: 'cost' | 'tokens' = 'cost', side?: 'before' | 'recent'): number => [...split.rows, ...(split.others ? [split.others] : [])].reduce((a, row) => a + ((side ? row[side] : row)?.[field] ?? 0), 0)
const cost = (split: OverviewSplit, name: string | null): number | undefined => split.rows.find(row => row.name === name)?.cost
function expectWhole(block: OverviewBlock): void {
  for (const [name, split] of Object.entries(block.splits)) {
    expect(sum(split), name).toBeCloseTo(block.total.cost, 2)
    if (block.before) expect(sum(split, 'cost', 'before'), `${name} before`).toBeCloseTo(block.before.cost, 2)
    if (block.recent) expect(sum(split, 'cost', 'recent'), `${name} recent`).toBeCloseTo(block.recent.cost, 2)
    expect(split.cells.reduce((a, cell) => a + cell[2], 0) + (block.unplaced?.cost ?? 0), `${name} over time`).toBeCloseTo(block.total.cost, 2)
  }
  for (const name of ['model', 'tool', 'branch'] as const) if (block.splits[name].rows[0]?.tokens !== undefined) expect(sum(block.splits[name], 'tokens'), `${name} tokens`).toBeCloseTo(block.total.tokens, -1)
  expect(block.flow.cells.reduce((a, cell) => a + cell[3], 0) + block.flow.missing).toBeCloseTo(block.total.cost, 2)
}

describe('the period a period is held against', () => {
  it.each([
    ['2026-12-15', '2026-12-22', { from: '2026-12-07', to: '2026-12-14' }],
    ['2026-12-22', '2026-12-22', { from: '2026-12-21', to: '2026-12-21' }],
    ['2026-12-01', '2026-12-22', { from: '2026-11-09', to: '2026-11-30' }],
    ['2026-12-01', '2026-12-08', { from: '2026-11-23', to: '2026-11-30' }],
    ['2026-06-01', '2026-12-22', null],
    ['2026-06-24', '2026-12-22', null],
    ['2026-06-26', '2026-12-22', { from: '2025-12-28', to: '2026-06-25' }],
  ])('%s to %s', (from, to, expected) => {
    expect(daysBefore(from, to)).toEqual(expected)
  })
  it.each([
    ['2026-12-01', '2026-12-22', { from: '2026-11-01', to: '2026-11-22' }],
    ['2026-12-01', '2026-12-08', { from: '2026-11-01', to: '2026-11-08' }],
    ['2027-01-01', '2027-01-01', { from: '2026-12-31', to: '2026-12-31' }],
  ])('this month, %s to %s', (from, to, expected) => {
    expect(daysBefore(from, to, true)).toEqual(expected)
  })
  it('stops at the end of a shorter month', () => {
    expect(daysBefore('2026-03-01', '2026-03-31', true)).toEqual({ from: '2026-02-01', to: '2026-02-28' })
  })
  it('reads a whole past month as a plain run of days', () => {
    expect(daysBefore('2026-11-01', '2026-11-30')).toEqual({ from: '2026-10-02', to: '2026-10-31' })
  })
})

describe('projects with one name', () => {
  it('get as many folders in front as tell them apart', () => {
    expect([...apart(new Map([['/w/one/app', 'app'], ['/v/one/app', 'app'], ['/w/site', 'site'], ['C:\\x\\app', 'app']]))]).toEqual([['/w/one/app', 'w/one/app'], ['/v/one/app', 'v/one/app'], ['/w/site', 'site'], ['C:\\x\\app', 'x/app']])
  })
  it('are called by their key where no folder helps', () => {
    expect([...apart(new Map([['app', 'app'], ['/app', 'app']])).values()]).toEqual(['app', '/app'])
  })
})

describe('the Overview block', () => {
  it('compares with nothing when too much of either time could belong elsewhere', () => {
    const now = period('2026-12-20', '2026-12-21', [day('2026-12-20', 10), day('2026-12-21', 6)]), then = period('2026-12-18', '2026-12-19', [day('2026-12-18', 3), day('2026-12-19', 1)])
    const before = (...untraced: Array<[string, number]>) => build(now, then, { untraced: new Map(untraced) }).before?.cost
    expect(before()).toBe(4)
    expect(before(['2026-12-18', 0.04], ['2026-12-17', 50])).toBe(4)
    expect(before(['2026-12-18', 0.05])).toBeUndefined()
    expect(before(['2026-12-20', 1])).toBeUndefined()
    const long = period('2026-06-01', '2026-12-22', [day('2026-06-23', 5), day('2026-12-20', 9)])
    expect(build(long).before).toMatchObject({ cost: 5 })
    expect(build(long, null, { untraced: new Map([['2026-07-01', 1]]) })).toMatchObject({ before: null })
    expect(build(long, null, { untraced: new Map([['2026-07-01', 1]]) }).recent).toBeUndefined()
  })

  it('calls nothing new when nobody knows what was used before', () => {
    const now = period('2026-12-20', '2026-12-20', [day('2026-12-20', 10)]), then = period('2026-12-19', '2026-12-19', [day('2026-12-19', 3, { models: { 'GPT-5.5': { cost: 3 } } })])
    expect(build(now, then).splits.model.rows.some(row => row.isNew)).toBe(false)
    const firstUse = { model: new Map([['Opus 4.8', '2026-12-20']]), project: new Map(), tool: new Map(), work: new Map() }
    expect(build(now, then, { firstUse }).splits.model.rows[0]).toMatchObject({ name: 'Opus 4.8', isNew: true })
    expect(build(now, then, { firstUse: null }).splits.model.rows[0]).not.toHaveProperty('isNew')
  })

  it('names what nobody recorded instead of leaving a split short', () => {
    const block = build(
      period('2026-12-20', '2026-12-21', [day('2026-12-20', 10, { tokens: 100, projects: null, work: { coding: 4 }, tools: { claude: { cost: 10 } } }), day('2026-12-21', 6, { tokens: 50, projects: { app: 6 } })]),
      period('2026-12-18', '2026-12-19', [day('2026-12-18', 3, { projects: null }), day('2026-12-19', 1)]),
    )
    expectWhole(block)
    expect(cost(block.splits.project, null)).toBe(10)
    expect(cost(block.splits.work, null)).toBe(6)
    expect(cost(block.splits.branch, null)).toBe(16)
    expect(cost(block.splits.model, null)).toBeUndefined()
    expect(block.splits.tool.rows.find(row => row.name === null)).toMatchObject({ cost: 0, tokens: 100 })
    expect(block.splits.project.rows.some(row => row.tokens !== undefined)).toBe(false)
    expect(block.total).toMatchObject({ cost: 16, tokens: 150, editTurns: 4, oneShotTurns: 2 })
  })

  it('files a prompt that ran past midnight by call, and under its kind of work once its sessions are gone', () => {
    const days = [day('2026-12-20', 2, { work: { debugging: 9 } }), day('2026-12-21', 7, { work: {} })]
    const live = [project('app', [session([{ work: 'debugging', calls: [{ at: local('2026-12-20', '23:50'), cost: 2 }, { at: local('2026-12-21', '00:20'), cost: 7 }] }])])]
    for (const block of [build(period('2026-12-20', '2026-12-21', days, live)), build(period('2026-12-20', '2026-12-21', days))]) {
      expectWhole(block)
      expect(block.splits.work.rows).toEqual([{ name: 'Debugging', key: 'debugging', cost: 9 }])
      expect(block.splits.work.cells).toEqual([[0, 0, 2, 0], [1, 0, 7, 0]])
    }
  })

  it('takes nothing from other kinds of work for a prompt that ran past midnight', () => {
    const work = (...days: DailyEntry[]) => Object.fromEntries(build(period('2026-12-18', '2026-12-22', days)).splits.work.rows.map(row => [row.name, row.cost]))
    // Morning work of 4, a prompt of 6 of which 5 came after midnight, and a day of its own with 1 nobody knows.
    expect(work(day('2026-12-20', 5, { work: { coding: 4, debugging: 6 } }), day('2026-12-21', 9, { work: { testing: 3 } }))).toEqual({ Coding: 4, Debugging: 6, Testing: 3, null: 1 })
    // Two nights in a row.
    expect(work(day('2026-12-19', 1, { work: { coding: 3 } }), day('2026-12-20', 3, { work: { debugging: 4 } }), day('2026-12-21', 3, { work: {} }))).toEqual({ Coding: 3, Debugging: 4 })
    // Not over a day in between, and not past the end.
    expect(work(day('2026-12-19', 1, { work: { coding: 3 } }), day('2026-12-21', 3, { work: {} }))).toEqual({ Coding: 1, null: 3 })
    expect(work(day('2026-12-22', 1, { work: { coding: 3 } }))).toEqual({ Coding: 1 })
  })

  it('knows the kind of work after midnight from sessions of the evening before', () => {
    const evening = [project('app', [session([{ work: 'debugging', calls: [{ at: local('2026-12-20', '23:50'), cost: 2 }, { at: local('2026-12-21', '00:20'), cost: 5 }] }])])]
    const block = build(period('2026-12-20', '2026-12-21', [day('2026-12-20', 2, { work: { debugging: 7 } }), day('2026-12-21', 9, { work: { coding: 3 } })], evening))
    expectWhole(block)
    expect(Object.fromEntries(block.splits.work.rows.map(row => [row.name, row.cost]))).toEqual({ Debugging: 7, Coding: 3, null: 1 })
  })

  it('keeps branches within a day whose sessions were priced again since', () => {
    const live = [project('app', [session([{ branch: 'main', calls: [{ at: local('2026-12-20', '10:00'), cost: 30 }] }, { branch: 'fix', calls: [{ at: local('2026-12-20', '11:00'), cost: 10 }] }])])]
    const block = build(period('2026-12-20', '2026-12-21', [day('2026-12-20', 20), day('2026-12-21', 5)], live))
    expectWhole(block)
    expect(cost(block.splits.branch, 'main')).toBe(15)
    expect(cost(block.splits.branch, null)).toBe(5)
  })

  it('carries a branch from turn to turn and tells the same name in two projects apart', () => {
    const at = (h: string): string => local('2026-12-20', h)
    const live = [
      project('app', [session([{ calls: [{ at: at('09:00'), cost: 1 }] }, { branch: 'main', calls: [{ at: at('10:00'), cost: 2 }] }, { calls: [{ at: at('11:00'), cost: 4 }] }])]),
      project('site', [session([{ branch: 'main', calls: [{ at: at('12:00'), cost: 8 }] }])]),
    ]
    const block = build(period('2026-12-20', '2026-12-21', [day('2026-12-20', 15), day('2026-12-21', 0)], live))
    expect(block.splits.branch.rows).toEqual([
      { name: 'main', project: 'site', folders: ['/w/site'], cost: 8, tokens: 0 },
      { name: 'main', project: 'app', folders: ['/w/app'], cost: 6, tokens: 0 },
      { name: null, cost: 1, tokens: 0 },
    ])
  })

  it('puts a single day in hours and says what has none', () => {
    const live = [project('app', [session([{ calls: [{ at: local('2026-12-20', '09:10'), cost: 3, tokens: 30 }, { at: local('2026-12-20', '14:59'), cost: 1, tokens: 10 }, { at: local('2026-12-21', '00:01'), cost: 50 }] }])])]
    const today = period('2026-12-20', '2026-12-20', [day('2026-12-20', 10, { tokens: 100 })], live)
    const block = build(today, null, { week: period('2026-12-14', '2026-12-20', [day('2026-12-18', 2), day('2026-12-20', 10)], live) })
    expectWhole(block)
    expect(block.bucket).toBe('hour')
    expect(block.splits.model.cells).toEqual([[9, 0, 3, 30], [14, 0, 1, 10]])
    expect(block.unplaced).toEqual({ cost: 6, tokens: 60 })
    expect(cost(block.splits.model, 'Opus 4.8')).toBe(10)
    expect(block.hours).toEqual({ from: '2026-12-14', to: '2026-12-20', days: ['2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18', '2026-12-19', '2026-12-20'], cells: [[6, 9, 3], [6, 14, 1]], missing: 8 })
  })

  it('uses weeks from Monday above 60 days, across a clock change', () => {
    const days = Array.from({ length: 90 }, (_, i) => { const d = new Date(2026, 9, 1 + i); return day(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`, 1) })
    const block = build(period('2026-10-01', '2026-12-29', days))
    expectWhole(block)
    expect(block.bucket).toBe('week')
    expect(block.buckets.slice(0, 2)).toEqual(['2026-09-28', '2026-10-05'])
    expect(block.buckets.at(-1)).toBe('2026-12-28')
    expect(block.splits.model.cells.map(cell => cell[2])).toEqual([4, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 2])
  })

  it('adds the tools up by calendar month where the weeks cut months apart', () => {
    const days = [day('2026-10-31', 3, { tools: { claude: { cost: 2 }, codex: { cost: 1 } } }), day('2026-11-01', 5), day('2026-11-30', 7, { tools: { claude: { cost: 7 } } }), day('2026-12-01', 4)]
    const guess = session([{ calls: [{ at: local('2026-11-01', '10:00'), cost: 5, estimated: true }] }])
    const block = build(period('2026-10-01', '2026-12-22', days, [project('app', [guess])]))
    expect(block.months).toEqual([['2026-10', 'claude', 2, 0], ['2026-10', 'codex', 1, 0], ['2026-11', 'claude', 12, 5], ['2026-12', 'claude', 4, 0]])
    expect(build(period('2026-12-01', '2026-12-22', days.slice(3))).months).toBeUndefined()
  })

  it('holds a long period against its own earlier months, and starts its chart where the data does', () => {
    const days = [day('2026-07-10', 5, { models: { Old: { cost: 5 } } }), day('2026-08-01', 1), day('2026-12-01', 8)]
    const block = build(period('1970-01-01', '2026-12-22', days), null, { firstDay: '2026-06-01' })
    expectWhole(block)
    expect(block.buckets[0]).toBe('2026-07-06')
    expect(block.before).toMatchObject({ from: '2026-06-22', to: '2026-09-21', cost: 6 })
    expect(block.recent).toMatchObject({ from: '2026-09-22', to: '2026-12-22', cost: 8 })
    expect(block.splits.model.rows.find(row => row.name === 'Old')).toEqual({ name: 'Old', cost: 5, tokens: 0, before: { cost: 5, tokens: 0 } })
    expect(build(period('1970-01-01', '2026-12-22', days), null, { firstDay: '2026-07-10' }).before).toBeNull()
  })

  it('does not start its chart at a day from a broken clock', () => {
    const block = build(period('1970-01-01', '2026-12-22', [day('1970-01-02', 1), day('2026-12-08', 5), day('2026-12-20', 2)]))
    expectWhole(block)
    expect(block.buckets[0]).toBe('2026-12-08')
    expect(block.total.cost).toBe(8)
  })

  it('compares only with a period it has seen in full', () => {
    const now = period('2026-12-20', '2026-12-21', [day('2026-12-20', 1)]), old = period('2026-12-18', '2026-12-19', [day('2026-12-19', 1)])
    expect(build(now, old, { firstDay: '2026-12-18' }).before?.cost).toBe(1)
    expect(build(now, old, { firstDay: '2026-12-19' }).before).toBeNull()
    expect(build(now, period('2026-12-18', '2026-12-19', [])).before).toMatchObject({ cost: 0 })
  })

  it('keeps what is gone now in the comparison', () => {
    const block = build(period('2026-12-20', '2026-12-21', [day('2026-12-20', 4)]), period('2026-12-18', '2026-12-19', [day('2026-12-19', 9, { models: { 'Opus 4.8': { cost: 2 }, 'GPT-5.5': { cost: 7 } } })]))
    expectWhole(block)
    expect(block.splits.model.rows.map(row => [row.name, row.cost, row.before?.cost])).toEqual([['Opus 4.8', 4, 2], ['GPT-5.5', 0, 7]])
  })

  it('has no model of that name for what a stored day holds without one', () => {
    const block = build(period('2026-12-20', '2026-12-21', [day('2026-12-20', 9, { tokens: 90, models: { 'Opus 4.8': { cost: 2, tokens: 20 }, [CARRIED_MODEL_NAME]: { cost: 7, tokens: 70 } } })]))
    expectWhole(block)
    expect(block.splits.model.rows.map(row => [row.name, row.cost, row.tokens])).toEqual([['Opus 4.8', 2, 20], [null, 7, 70]])
  })

  it('folds a long tail, in the rows and in the chart', () => {
    const projects = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`p${String(i).padStart(3, '0')}`, 100 - i])), total = 5050
    const block = build(period('2026-12-20', '2026-12-21', [day('2026-12-20', total + 5, { projects })]), period('2026-12-18', '2026-12-19', [day('2026-12-18', total, { projects })]))
    expectWhole(block)
    expect(block.splits.project.rows).toHaveLength(81)
    expect(block.splits.project.others).toEqual({ count: 20, cost: 210, before: { cost: 210 } })
    expect(block.splits.project.cells).toEqual([[0, -1, 5050 - 772, 0], ...Array.from({ length: 8 }, (_, i) => [0, i, 100 - i, 0]), [0, 80, 5, 0]])
  })

  it('leaves a tool that is not in the total out of the tools', () => {
    const block = build(period('2026-12-20', '2026-12-21', [day('2026-12-20', 5, { tools: { claude: { cost: 5 }, 'vercel-gateway': { cost: 40 } } })]), null, { excludedTool: 'vercel-gateway' })
    expectWhole(block)
    expect(block.splits.tool.rows).toEqual([{ name: 'Claude Code', key: 'claude', cost: 5, tokens: 0 }])
  })

  it('shows readers of one tool as that tool', () => {
    const block = build(period('2026-12-20', '2026-12-21', [day('2026-12-20', 5, { tools: { cursor: { cost: 2 }, grok: { cost: 3 } } })]), null, { toolNames: new Map([['grok', 'Grok Build']]) })
    expect(block.splits.tool.rows).toEqual([{ name: 'Grok Build', key: 'grok', cost: 5, tokens: 0 }])
  })

  it('takes models, work and tokens from sessions under a project filter', () => {
    const live = [project('app', [session([{ work: 'testing', calls: [{ at: local('2026-12-20', '09:00'), cost: 3, tokens: 30, model: 'Sonnet 5' }] }])])]
    const sliced = { ...day('2026-12-20', 10), models: {}, categories: {}, inputTokens: 0 }
    const block = build(period('2026-12-20', '2026-12-21', [sliced], live), null, { projectFilter: true })
    expectWhole(block)
    expect(block.splits.model.rows).toEqual([{ name: 'Sonnet 5', cost: 3, tokens: 30 }, { name: null, cost: 7, tokens: 0 }])
    expect(cost(block.splits.work, 'Testing')).toBe(3)
    expect(block.splits.tool).toEqual({ rows: [{ name: 'Claude Code', key: 'claude', cost: 10 }], cells: [[0, 0, 10, 0]] })
    expect(block.total).toMatchObject({ cost: 10, tokens: 30 })
  })

  it('says what a prompt costs on each model, without the prompts of helpers', () => {
    const at = local('2026-12-20', '09:00')
    const live = [project('app', [
      session([
        { work: 'coding', edits: true, calls: [{ at, cost: 4 }, { at, cost: 2, model: 'Haiku 5.5' }] },
        { work: 'coding', edits: true, retries: 2, calls: [{ at, cost: 1 }] },
        { work: 'testing', calls: [{ at, cost: 1 }] },
      ]),
      session([{ work: 'exploration', calls: [{ at, cost: 5, model: 'Haiku 5.5' }] }], { helper: true }),
    ])]
    const [opus, haiku] = build(period('2026-12-20', '2026-12-21', [day('2026-12-20', 13)], live)).models.sort((a, b) => b.prompts - a.prompts)
    expect(opus).toEqual({ name: 'Opus 4.8', prompts: 3, promptCost: 8, editTurns: 2, oneShotTurns: 1, work: { name: 'Coding', share: 0.833333 } })
    expect(haiku).toEqual({ name: 'Haiku 5.5', prompts: 0, promptCost: 0, editTurns: 0, oneShotTurns: 0, work: { name: 'Exploration', share: 0.714286 } })
  })

  it('sends the costliest sessions, titles for the first of them, and how many make up half', () => {
    const at = local('2026-12-20', '09:00')
    const live = [project('app', Array.from({ length: 700 }, (_, i) => session([{ calls: [{ at, cost: i === 0 ? 700 : 1 }] }], { id: `id${i}`, title: `Fix\n the  ${i}` })))]
    const { sessions } = build(period('2026-12-20', '2026-12-21', [day('2026-12-20', 1399)], live))
    expect(sessions).toMatchObject({ count: 700, cost: 1399, half: 1, helpers: 0, tools: ['claude'], projects: ['app'], models: ['Opus 4.8'] })
    expect(sessions.list).toHaveLength(600)
    expect(sessions.list[0]).toEqual(['id0', 0, 0, 0, Math.floor(Date.parse(at) / 60_000), 700, 1, 0, 0, 'Fix the 0'])
    expect(sessions.list.filter(row => row[9])).toHaveLength(120)
  })

  it('says how many sessions others started, because those are part of their parent here', () => {
    const at = local('2026-12-20', '09:00'), child = (id: string) => Object.assign(session([{ calls: [{ at, cost: 1 }] }], { id, helper: true }), { lineage: { role: 'child', evidence: 'provider-recorded', parentSessionId: 'main' } as const })
    const { sessions, total } = build(period('2026-12-20', '2026-12-20', [day('2026-12-20', 7)], [project('app', [session([{ calls: [{ at, cost: 5 }] }], { id: 'main' }), child('a'), child('b')])]))
    expect(sessions).toMatchObject({ count: 1, cost: 7, half: 1, helpers: 2 })
    expect(total.sessions).toBe(3)
  })

  it('knows when the number of sessions is exact, because those that are still there hold every call of every day', () => {
    const at = local('2026-12-16', '09:00'), calls = [{ at, cost: 2 }, { at, cost: 1 }]
    const all = (days: DailyEntry[], over: Partial<OverviewPeriod> = {}) => build({ ...period('2026-12-15', '2026-12-17', days, [project('app', [session([{ calls }])])]), ...over }).total.everySession
    const of = (date: string, count: number) => ({ ...day(date, 3), calls: count })
    expect(all([of('2026-12-16', 2)])).toBe(true)
    expect(all([of('2026-12-16', 3)])).toBeUndefined()
    expect(all([of('2026-12-15', 1), of('2026-12-16', 1)])).toBeUndefined()
    expect(all([of('2026-12-16', 2)], { sessions: 2 })).toBeUndefined()
    const now = period('2026-12-16', '2026-12-16', [day('2026-12-16', 3)]), before = (count: number) => build(now, period('2026-12-15', '2026-12-15', [{ ...day('2026-12-15', 3), calls: count }], [project('app', [session([{ calls: [{ at: local('2026-12-15', '09:00'), cost: 3 }] }])])])).before!.everySession
    expect([before(1), before(2)]).toEqual([true, undefined])
  })

  describe('when the sessions of one day were at work', () => {
    const at = (time: string, on = '2026-12-20') => local(on, time), minute = (time: string, on = '2026-12-20') => Math.floor(Date.parse(at(time, on)) / 60_000)
    const calls = (...times: string[]): TurnSpec => ({ calls: times.map(time => ({ at: at(time), cost: 1 })) })
    const course = (sessions: SessionSummary[], from = '2026-12-20', to = from) => build(period(from, to, [day('2026-12-20', 9)], [project('app', sessions)])).sessions.course

    it('leaves out silence of more than a quarter of an hour', () => {
      expect(course([session([calls('09:00', '09:15', '09:30'), calls('09:46:00', '09:50')])])).toEqual([{ at: ['09:00', '09:30', '09:46', '09:50'].map(time => minute(time)) }])
      expect(course([session([calls('09:00', '09:15:01')])])).toEqual([{ at: ['09:00', '09:00', '09:15', '09:15'].map(time => minute(time)) }])
    })

    it('counts what its helpers did, however they are ordered, and keeps the order of the list', () => {
      const helper = Object.assign(session([calls('09:40', '09:55')], { id: 'a', helper: true }), { lineage: { role: 'child', evidence: 'provider-recorded', parentSessionId: 'main' } as const })
      const block = build(period('2026-12-20', '2026-12-20', [day('2026-12-20', 9)], [project('app', [session([calls('12:00')], { id: 'small' }), helper, session([calls('09:00', '09:10'), calls('09:25', '10:05')], { id: 'main' })])]))
      expect(block.sessions.list.map(([id]) => id)).toEqual(['main', 'small'])
      expect(block.sessions.course).toEqual([{ at: ['09:00', '10:05'].map(time => minute(time)) }, { at: [minute('12:00'), minute('12:00')] }])
    })

    it('stays inside the day for a prompt that ran past midnight', () => {
      const late: TurnSpec = { calls: [{ at: at('23:55', '2026-12-19'), cost: 1 }, { at: at('00:06'), cost: 1 }] }
      expect(course([session([late])])).toEqual([{ at: [minute('00:00'), minute('00:06')] }])
      const early: TurnSpec = { calls: [{ at: at('23:55'), cost: 1 }, { at: at('00:06', '2026-12-21'), cost: 1 }] }
      expect(course([session([early])])).toEqual([{ at: [minute('23:55'), minute('23:59')] }])
      expect(course([session([{ calls: [{ at: at('12:00', '2026-12-19'), cost: 1 }] }, calls('08:00')])])).toEqual([{ at: [minute('08:00'), minute('08:00')] }])
    })

    it('knows no time for a tool that only knows its days, and says nothing about several days', () => {
      expect(course([session([{ calls: [{ at: at('00:00'), cost: 1, tool: 'vercel-gateway' }] }])])).toEqual([{ at: [] }])
      expect(course([session([calls('09:00')])], '2026-12-19', '2026-12-20')).toBeUndefined()
    })

    it('compares what the reading of a call of its last model cost at first and lately', () => {
      const run = (costs: number[], model = 'claude-opus-4-8'): TurnSpec => ({ calls: costs.map(cost => ({ at: at('09:00'), cost, tokens: 1000, model })) })
      const early = [9, 0.1, 0.2, 0.3, 0.1], middle = Array.from({ length: 10 }, () => 5), late = [0.6, 0.7, 0.5, 0, 0.9, 0.6]
      expect(course([session([run(early), run(middle), run(late)])])![0]!.call).toEqual([0.2, 0.6])
      expect(course([session([run([9, 9, 9, 9, 9], 'claude-fable-5'), run(early), run(middle), run(late)])])![0]!.call).toEqual([0.2, 0.6])
      expect(course([session([run(early), run(middle.slice(1)), run(late)])])![0]).not.toHaveProperty('call')
    })

    it('does not take more writing for a longer conversation', () => {
      // An Opus 4.8 token written costs five times one read.
      const run = (count: number, written: number): TurnSpec => ({ calls: Array.from({ length: count }, () => ({ at: at('09:00'), cost: (1000 + 5 * written) / 1000, tokens: 1000, written, model: 'claude-opus-4-8' })) })
      expect(course([session([run(10, 0), run(10, 1000)])])![0]!.call).toEqual([1, 1])
    })
  })

  it('marks an estimate, counts the prompts of a person and names the costliest model', () => {
    const at = local('2026-12-20', '09:00')
    const main = { ...session([{ calls: [{ at, cost: 1 }, { at, cost: 3, model: 'Haiku 5.5' }] }, { calls: [{ at, cost: 1 }] }], { id: 'main' }), totalEstimatedCostUSD: 5 }
    const helper = { ...session([{ calls: [{ at, cost: 2 }] }], { id: 'main/helper', helper: true }), lineage: { parentSessionId: 'main', role: 'child', evidence: 'provider-recorded' } } as SessionSummary
    const { sessions } = build(period('2026-12-20', '2026-12-21', [day('2026-12-20', 14)], [project('app', [main, helper, session([{ calls: [{ at, cost: 7 }] }], { id: 'other' })])]))
    const row = sessions.list.find(([id]) => id === 'main')!
    expect(sessions.models[row[3]]).toBe('Haiku 5.5')
    const unanswered = session([{ calls: [{ at: local('2026-12-10', '09:00'), cost: 0, model: '<synthetic>' }] }])
    const list = build(period('2026-12-10', '2026-12-10', [day('2026-12-10', 1)], [project('app', [unanswered])])).sessions
    expect([list.models, list.list[0]![3]]).toEqual([[], -1])
    expect([row[5], row[6], row[7]]).toEqual([7, 2, 1])
    expect(sessions.half).toBe(1)
  })

  it('says what was never used before, and only when there is something to compare with', () => {
    const days = [day('2026-12-15', 6, { models: { 'Opus 5': { cost: 4, tokens: 1 }, 'Sonnet 5': { cost: 2, tokens: 1 } }, projects: { app: 6 } })]
    const earlier = period('2026-12-14', '2026-12-14', [day('2026-12-14', 1, { models: { 'Opus 5': { cost: 1, tokens: 1 } }, projects: { app: 1 } })])
    const firstUse = { model: new Map([['Opus 5', '2026-12-01'], ['Sonnet 5', '2026-12-15']]), project: new Map([['/w/app', '2026-12-15']]), tool: new Map<string, string>(), work: new Map<string, string>() }
    const now = build(period('2026-12-15', '2026-12-15', days), earlier, { firstUse })
    expect(now.splits.model.rows.map(row => [row.name, row.isNew])).toEqual([['Opus 5', undefined], ['Sonnet 5', true]])
    expect(now.splits.project.rows[0]!.isNew).toBe(true)
    expect(build(period('2026-12-15', '2026-12-15', days), null, { firstUse }).splits.model.rows.some(row => row.isNew)).toBe(false)
  })

  it('says how much of each name is an estimate, by call', () => {
    const at = local('2026-12-15', '10:00:00')
    const work = session([{ calls: [{ at, cost: 3, model: 'Opus 5' }, { at, cost: 1, estimated: true, model: 'Kimi K3' }] }])
    const { splits, estimated } = build(period('2026-12-15', '2026-12-15', [day('2026-12-15', 4, { models: { 'Opus 5': { cost: 3, tokens: 1 }, 'Kimi K3': { cost: 1, tokens: 1 } }, projects: { app: 4 } })], [project('app', [work])]))
    expect(splits.model.rows.map(row => [row.name, row.estimated])).toEqual([['Opus 5', undefined], ['Kimi K3', 1]])
    expect(splits.project.rows[0]).toMatchObject({ name: 'app', cost: 4, estimated: 1 })
    expect(estimated).toEqual([[10, 1]])
  })

  it('says which days hold estimates, and nothing when none does', () => {
    const guess = local('2026-12-16', '10:00:00'), sure = local('2026-12-15', '10:00:00')
    const over = (estimated: boolean) => build(period('2026-12-15', '2026-12-17', [day('2026-12-15', 3), day('2026-12-16', 2)], [project('app', [session([{ calls: [{ at: sure, cost: 3 }, { at: guess, cost: 2, estimated }] }])])]))
    expect(over(true)).toMatchObject({ estimated: [[1, 2]], hours: { cells: [[0, 10, 3], [1, 10, 2, 2]] } })
    expect(over(false)).not.toHaveProperty('estimated')
  })

  it('names a session without a title by the first prompt somebody typed', () => {
    const at = local('2026-12-10', '10:00:00'), prompts = (...texts: string[]) => session(texts.map(prompt => ({ prompt, calls: [{ at, cost: 1 }] })))
    const title = (s: SessionSummary) => build(period('2026-12-10', '2026-12-10', [day('2026-12-10', 1)], [project('app', [s])])).sessions.list[0]![9]
    expect(title(prompts('', '<system-reminder>rules</system-reminder>', 'This session is being continued from a previous conversation that ran out of context.', '[Image: original 1440x900, displayed at 1152x720.]', ' Fix the\n retry <b>test</b> ', 'and push'))).toBe('Fix the retry <b>test</b>')
    expect(title(prompts('<pasted_content id="1">Traceback</pasted_content> why?'))).toBe('why?')
    expect(title(prompts('<pasted_content id="1">Traceback</pasted_content>'))).toBe('Traceback')
    expect(title(prompts('Base directory for this skill: /w/x', 'Stop hook feedback: run the tests', '<div> is off center'))).toBe('<div> is off center')
    expect(title(prompts('use password=hunter2hunter2 for the test'))).toBe('use password=•••• for the test')
    const token = `sk-ant-\u001b[0mapi03-${'FAKE'.repeat(8)}`
    expect(title(prompts(`use ${token} please`))).toBe('use sk-•••• please')
    expect(title(session([{ calls: [{ at, cost: 1 }] }], { title: `Use ${token}` }))).toBe('Use sk-••••')
    expect(title({ ...prompts('yes'), openingPrompt: 'Build the login page' })).toBe('Build the login page')
    expect(title(prompts('', '<command-name>/clear</command-name>'))).toBeUndefined()
  })

  it('holds six months against their own halves, however long the calendar makes them', () => {
    const days = Array.from({ length: 220 }, (_, i) => day(shiftDay('2026-05-17', i), 10))
    const long = (from: string) => build({ ...period(from, '2026-12-22', days.filter(d => d.date >= from)), listedSessions: 7 }, null, { firstDay: from })
    expect(long('2026-06-01')).toMatchObject({ before: { from: '2026-06-22', to: '2026-09-21', cost: 920 }, recent: { from: '2026-09-22', to: '2026-12-22', cost: 920 } })
    expect(long('2026-06-24')).toMatchObject({ before: { from: '2026-06-24', to: '2026-09-22', cost: 910 }, recent: { from: '2026-09-23', cost: 910 } })
    expect(long('2026-06-01').before).not.toHaveProperty('sessions')
    // The sessions list was counted for the whole, not for either half.
    expect([long('2026-06-01').total, long('2026-06-01').before, long('2026-06-01').recent].map(part => part?.listedSessions)).toEqual([7, undefined, undefined])
    expect(long('2026-06-26')).toMatchObject({ before: null })
    expect(long('2026-06-26')).not.toHaveProperty('recent')
  })

  it('keeps what nobody recorded however little it is, and nothing below that', () => {
    const block = build(period('2026-12-20', '2026-12-21', [day('2026-12-20', 0.0149, { projects: { app: 0.0109 } }), day('2026-12-21', 1, { projects: { app: 1 - 1e-8 } })]))
    expect(cost(block.splits.project, null)).toBe(0.004)
    expect(sum(block.splits.project)).toBeCloseTo(block.total.cost, 6)
    expect(cost(build(period('2026-12-21', '2026-12-22', [day('2026-12-21', 1, { projects: { app: 1 - 1e-8 } })])).splits.project, null)).toBeUndefined()
  })

  it('scales names that say more than their day', () => {
    const block = build(period('2026-12-20', '2026-12-21', [day('2026-12-20', 6, { models: { A: { cost: 8 }, B: { cost: 4 } } })]))
    expect([cost(block.splits.model, 'A'), cost(block.splits.model, 'B')]).toEqual([4, 2])
    expectWhole(block)
  })

  it('leaves out the hour of a tool that only knows its days, and tokens nobody can place', () => {
    const at = local('2026-12-20', '12:00:00')
    const now = period('2026-12-20', '2026-12-20', [day('2026-12-20', 9, { tokens: 500, tools: { claude: { cost: 0, tokens: 500 }, 'vercel-gateway': { cost: 9 } } })], [project('app', [session([{ calls: [{ at, cost: 9, tool: 'vercel-gateway' }] }])])])
    const block = build(now)
    expect(block.unplaced).toEqual({ cost: 9, tokens: 500 })
    expect(block.hours).toMatchObject({ cells: [], missing: 9 })
    expect(build(period('2026-12-20', '2026-12-20', [day('2026-12-20', 0, { tokens: 500 })])).unplaced).toEqual({ cost: 0, tokens: 500 })
  })

  it('keeps the kind of work of a day that cost next to nothing', () => {
    expect(cost(build(period('2026-12-20', '2026-12-21', [day('2026-12-20', 0.004), day('2026-12-21', 0.004)])).splits.work, 'Coding')).toBe(0.008)
  })

  it('never lists the model of messages no model wrote', () => {
    const at = local('2026-12-20', '09:00:00')
    const now = period('2026-12-20', '2026-12-21', [day('2026-12-20', 1)], [project('app', [session([{ calls: [{ at, cost: 1 }, { at, cost: 0, model: '<synthetic>' }] }])])])
    expect(build(now).models.map(model => model.name)).toEqual(['Opus 4.8'])
  })

  it('answers an empty period without inventing anything', () => {
    expect(build(period('1970-01-01', '2026-12-22', []), null, { firstDay: null }).buckets).toHaveLength(8)
    const block = build(period('2026-12-20', '2026-12-21', []), null, { firstDay: null })
    expect(block).toMatchObject({ total: { cost: 0, tokens: 0 }, before: null, firstDay: null, models: [], sessions: { count: 0, half: 0, list: [] }, flow: { cells: [], missing: 0 } })
    for (const split of Object.values(block.splits)) expect(split).toEqual({ rows: [], cells: [] })
  })
})

describe('what is in every name', () => {
  const reports = { models: [], work: [], audit: [] }
  const down = (projects: ProjectSummary[], o: Partial<OverviewInput> = {}) => build(period('2026-12-21', '2026-12-21', [day('2026-12-21', 5)], projects), null, { breakdown: reports, ...o }).breakdown!

  it('has no name for calls without cost and tokens', () => {
    const idle = project('idle', [session([{ calls: [{ at: local('2026-12-21', '10:00'), cost: 0 }] }])])
    const { splits } = down([project('app', [session([{ calls: [{ at: local('2026-12-21', '10:00'), cost: 5, tokens: 10 }] }])]), idle])
    expect(splits.project!.rows.map(row => row.name)).toEqual(['app'])
  })

  it('leaves out the tool that is not in the total', () => {
    const calls = [{ at: local('2026-12-21', '10:00'), cost: 5, tokens: 10 }, { at: local('2026-12-21', '11:00'), cost: 40, tokens: 10, tool: 'vercel-gateway', model: 'Gateway' }]
    const row = (provider: string) => ({ provider, providerDisplayName: provider, modelDisplayName: provider, category: 'coding', rawModels: ['m'], costUSD: 5, estimatedCostUSD: 0, savingsUSD: 0, totalTokens: 1, calls: 1 })
    const rows = [row('claude'), row('vercel-gateway')] as never
    const { splits, models, work } = down([project('app', [session([{ calls }])])], { excludedTool: 'vercel-gateway', breakdown: { models: rows, work: rows, audit: [] } })
    expect(splits.model!.rows.map(({ name }) => name)).toEqual(['Opus 4.8'])
    expect([models, work].map(list => list.map(({ tool }) => tool))).toEqual([['claude'], ['claude']])
  })

  it('counts a helper that is only known by its own session once', () => {
    const own = session([{ calls: [{ at: local('2026-12-21', '10:00'), cost: 1, tool: 'omp' }, { at: local('2026-12-21', '10:01'), cost: 2, tool: 'omp' }] }])
    own.agentName = 'scout'
    expect(down([project('app', [own])]).uses.helper.rows).toMatchObject([{ name: 'scout', uses: 1, cost: 3 }])
  })

  it('says what the tokens of a model cost only where its rates are its own', () => {
    const row = (name: string, raw: string) => ({ provider: 'claude', providerDisplayName: 'Claude', modelDisplayName: name, rawModels: [raw], costUSD: 5, estimatedCostUSD: 0, savingsUSD: 0, totalTokens: 1, calls: 1 })
    const audit = (model: string) => ({ provider: 'claude', model, raw: { reasoningTokens: 0 }, rates: {}, cost: { input: 5, cacheWrite: 0, cacheRead: 0, output: 0, webSearch: 0 } })
    const { models } = down([], { breakdown: { models: [row('One', 'one'), row('Two', 'two'), row('Two (Bedrock)', 'two')] as never, work: [], audit: [audit('one'), audit('two')] as never } })
    expect(models.map(({ name, parts }) => [name, parts])).toEqual([['One', [5, 0, 0, 0, 0]], ['Two', undefined], ['Two (Bedrock)', undefined]])
  })
})
