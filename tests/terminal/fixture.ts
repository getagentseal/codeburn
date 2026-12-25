/// Invented numbers for the terminal screens: a payload as CodeBurn sends it, and everything read from it.

import type { MenubarPayload } from '../../src/menubar-json.js'
import type { OverviewAmount, OverviewBlock, OverviewRow, OverviewSplit } from '../../src/overview-block.js'
import { getDateRange } from '../../src/cli-date.js'
import type { HistoryState } from '../../src/held-history.js'
import { type Data, emptyData } from '../../src/terminal/data/data.js'
import { periodView, withSessionDetails } from '../../src/terminal/data/period.js'
import type { ReportView } from '../../src/terminal/data/report.js'
import type { PlanReading } from '../../src/terminal/data/plans.js'
import type { PeriodId } from '../../src/terminal/state.js'

export const NOW = new Date(2026, 2, 18, 15, 40)
export const at = (day: number, hour: number, minute = 0): Date => new Date(2026, 2, day, hour, minute)

export type Session = { id?: string; title?: string; tool?: string; project?: string; model?: string; start?: Date; cost: number; prompts?: number }
export type Made = {
  buckets?: Array<string | number>
  /// Cost of each model in each bucket.
  models?: Record<string, number[]>
  sessions?: Session[]
  before?: number | null
  unpriced?: string[]
  hydration?: { indexedFiles: number; totalFiles: number }
  projects?: Record<string, number>
  /// Cost that no hour is known for.
  unplaced?: number
  /// Places in `sessions`: one, and the one that started it.
  startedBy?: Array<[number, number]>
}

const sum = (values: number[]): number => values.reduce((total, value) => total + value, 0)
const rows = (costs: Record<string, number>, more: (name: string) => Partial<OverviewRow> = () => ({})): OverviewSplit => ({ rows: Object.entries(costs).map(([name, cost]) => ({ name, cost, ...more(name) })), cells: [] })

export const SESSIONS: Session[] = [
  { id: 'a', title: 'Add a map view to the trip page', project: 'atlas', model: 'Opus 4.8', start: at(18, 9, 12), cost: 6.4, prompts: 12 },
  { id: 'b', title: '行程ページに地図を追加する 🗺️', project: 'harbor-with-a-long-name', model: 'GPT-5.5', tool: 'codex', start: at(18, 11), cost: 2.1, prompts: 3 },
  { id: 'c', project: 'atlas', model: 'Sonnet 5', start: at(18, 13, 30), cost: 1.5, prompts: 1 },
  { id: 'd', title: 'Fix the login redirect', project: 'atlas', model: 'local-model', tool: 'opencode', start: at(18, 14), cost: 0, prompts: 2 },
]

const stored = (date: string, cost: number): MenubarPayload['history']['daily'][number] => ({ date, cost, savingsUSD: 0, calls: Math.round(cost * 30), inputTokens: 1_000, outputTokens: 2_000, cacheReadTokens: 90_000, cacheWriteTokens: 7_000, topModels: [] })

export function payload({ buckets = [...Array(24).keys()], models, sessions = SESSIONS, before = 7, unpriced = [], hydration, projects, unplaced = 0, startedBy }: Made = {}): MenubarPayload {
  const flat = (cost: number, hour: number): number[] => buckets.map((_, i) => i === hour ? cost : 0)
  const byModel = models ?? { 'Opus 4.8': flat(6.4, Math.min(9, buckets.length - 1)), 'GPT-5.5': flat(2.1, Math.min(11, buckets.length - 1)), 'Sonnet 5': flat(1.5, Math.min(13, buckets.length - 1)) }
  const total = sum(Object.values(byModel).map(sum)) + unplaced, names = Object.keys(byModel)
  const own = <K extends keyof Session>(key: K): string[] => [...new Set(sessions.flatMap(session => session[key] === undefined ? [] : [String(session[key])]))]
  const tools = [...new Set(sessions.map(session => session.tool ?? 'claude'))], places = own('project'), used = own('model')
  const totals = { from: '2026-03-18', to: '2026-03-18', cost: total, tokens: 4_000_000, calls: 1_234, sessions: sessions.length, inputTokens: 40_000, cacheReadTokens: 3_600_000, cacheWriteTokens: 300_000, outputTokens: 60_000, editTurns: 40, oneShotTurns: 31 }
  const half = (cost: number): { before: OverviewAmount } => ({ before: { cost: cost / 2 } })
  const block: OverviewBlock = {
    bucket: typeof buckets[0] === 'string' ? 'day' : 'hour', buckets, firstDay: '2025-10-01', total: totals, before: before === null ? null : { ...totals, cost: before },
    ...(unplaced ? { unplaced: { cost: unplaced, tokens: 100 } } : {}),
    splits: {
      model: { rows: names.map(name => ({ name, cost: sum(byModel[name]!), tokens: 1000, ...half(sum(byModel[name]!)) })), cells: names.flatMap((name, row) => byModel[name]!.flatMap((cost, bucket) => cost ? [[bucket, row, cost, 100] as [number, number, number, number]] : [])) },
      project: rows(projects ?? { atlas: total * 0.7, 'harbor-with-a-long-name': total * 0.3 }, name => ({ key: `/w/${name}` })),
      tool: rows(Object.fromEntries(tools.map((tool, i) => [tool === 'claude' ? 'Claude' : tool, i ? 0.5 : total - 0.5 * (tools.length - 1)])), name => ({ key: name.toLowerCase(), tokens: 10 })),
      work: rows({ Coding: total * 0.6, Exploration: total * 0.3, Testing: total * 0.1 }),
      branch: rows({ main: total * 0.8, 'feat/map-view': total * 0.2 }, () => ({ project: 'atlas' })),
    },
    models: names.map(name => ({ name, prompts: 10, promptCost: 0.4, editTurns: 10, oneShotTurns: 7, work: null })),
    flow: { models: [], projects: [], work: [], cells: [], missing: 0 }, hours: { from: '2026-03-12', to: '2026-03-18', cells: [], missing: 0 },
    sessions: {
      count: sessions.length, cost: total, calls: totals.calls, half: 1, helpers: 0, tools, projects: places, models: used, folders: places, ...(startedBy ? { startedBy } : {}),
      list: sessions.map((session, i) => [session.id ?? `s${i}`, tools.indexOf(session.tool ?? 'claude'), places.indexOf(session.project ?? ''), used.indexOf(session.model ?? ''), Math.floor((session.start ?? at(18, 10)).getTime() / 60_000), session.cost, session.prompts ?? 1, 0, places.indexOf(session.project ?? ''), session.title]),
    },
  }
  const usage = (names: string[]): Array<{ name: string; calls: number }> => names.map((name, i) => ({ name, calls: 2_000 - i * 180 }))
  return {
    currency: { code: 'USD', symbol: '$', rate: 1 },
    current: {
      cost: total, calls: totals.calls, sessions: sessions.length, sessionCountBasis: 'identity', oneShotRate: 0.8,
      topModels: names.map(name => ({ name, cost: sum(byModel[name]!), calls: 300, inputTokens: 100, outputTokens: 50, cacheReadTokens: 900, cacheWriteTokens: 0 })),
      topActivities: [{ name: 'Coding', cost: total * 0.6, turns: 20, oneShotRate: 0.8 }], unpricedModels: unpriced.map(model => ({ model, calls: 3, tokens: 5_000 })),
      providerDetails: [...tools.map(tool => ({ id: tool, label: tool === 'claude' ? 'Claude' : tool, cost: 1, calls: 1, hasUsage: true })), { id: 'kimicode', label: 'Kimi Code', cost: 0, calls: 0, hasUsage: false }],
      tools: usage(['Bash', 'Read', 'Edit', 'Write', 'WebSearch']), mcpServers: usage(['browser', 'issue-tracker-with-a-long-name']), skills: [{ name: 'review', turns: 4, cost: 1 }], subagents: [{ name: 'explorer', calls: 9, cost: 1.1 }],
      workflow: { corrections: 3, correctionRate: 0.06, medianTimeToFirstEditMs: 240_000 }, topReworkedFiles: [{ path: 'src/map.ts', edits: 7, sessions: 2 }], identities: [{ label: 'ada', cost: total }], pricingCoverage: 0.98,
    },
    history: { daily: [stored('2026-03-17', 8), stored('2026-03-18', total)] },
    liveSessions: { windowSeconds: 300, sessions: [{ id: 'a', provider: 'claude', project: 'atlas', branch: 'feat/map-view', model: 'Opus 4.8', contextTokens: 120_000, contextWindow: 200_000, startedAt: at(18, 9, 12).toISOString(), lastActivityAt: NOW.toISOString(), idleSeconds: 4 }] },
    overview: block, ...(hydration ? { hydration: { complete: false, ...hydration } } : {}),
  } as unknown as MenubarPayload
}

const DAYS = Array.from({ length: 30 }, (_, i) => { const day = new Date(2026, 1, 17 + i); return `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}` })

export const PLANS: PlanReading[] = [
  { id: 'claude', name: 'Claude Max', tool: 'claude', readAt: at(18, 15, 30), problem: null, price: 200, windows: [{ label: '5-hour', usedPct: 62, resetsAt: at(18, 17).toISOString() }, { label: 'Weekly', usedPct: 81, resetsAt: at(21, 9).toISOString() }] },
  { id: 'codex', name: 'Codex Plus', tool: 'codex', readAt: at(18, 15, 30), problem: null, price: null, windows: [{ label: 'Weekly', usedPct: 100, resetsAt: at(19, 9).toISOString() }] },
  { id: 'kimi', name: 'Kimi', tool: 'kimicode', readAt: null, problem: 'the server did not answer in the time it had', price: null, windows: [] },
]

const model = (name: string, cost: number): NonNullable<Data['models']>[number] => ({ model: name, calls: 900, cost, outputTokens: 1, inputTokens: 1, cacheReadTokens: 1, cacheWriteTokens: 1, totalTurns: 300, editTurns: Math.round(cost), oneShotTurns: 80, retries: 9, selfCorrections: 1, editCost: 2, firstSeen: '2026-01-04T10:00:00Z', lastSeen: '2026-03-18T10:00:00Z' })

export const LONG_AGO = getDateRange('lifetime').range.start.getTime()
/// Every session is read.
export const ALL_READ: HistoryState = { from: LONG_AGO, version: 1, reading: null, isFirstTime: false }

/// What `report --format json` adds to today.
export const REPORT: ReportView = { shell: [{ name: 'npm', calls: 80 }, { name: 'git', calls: 41 }], languages: [{ name: 'typescript', calls: 12 }], tips: ['One-shot rate on Coding is 61% over 40 edit turns. Add the constraints up front or split the work into smaller edits.', 'src/map.ts was reworked across 5 sessions (31 edits).'], speed: new Map([['GPT-5.5', 41.3]]), overhead: new Map([['/w/atlas', 10_400]]) }

/// Everything read: what a window looks like after a minute.
export function fullData(change: Partial<Data> = {}): Data {
  const report = SESSIONS.map(session => ({ sessionId: session.id!, project: session.project!, provider: session.tool ?? 'claude', cost: session.cost, isEstimated: false, turns: session.prompts!, startedAt: session.start!.toISOString(), models: [session.model!], byModel: { [session.model!]: { cost: session.cost, tokens: session.prompts! * 165_000 } }, title: session.title ?? '', endedAt: new Date(session.start!.getTime() + 40 * 60_000).toISOString(), durationMs: 40 * 60_000, cacheHitPercent: 91, inputTokens: session.prompts! * 1_000, outputTokens: session.prompts! * 2_000, cacheReadTokens: session.prompts! * 150_000, cacheWriteTokens: session.prompts! * 12_000 }))
  const view = (id: PeriodId, made?: Made) => withSessionDetails(periodView(id, payload(made))!, report)
  const days = view('30days', { buckets: DAYS, models: { 'Opus 4.8': DAYS.map((_, i) => i % 7 * 31.5), 'GPT-5.5': DAYS.map((_, i) => i % 3) } })
  return {
    ...emptyData(), history: ALL_READ, plans: PLANS, live: payload().liveSessions!.sessions,
    periods: { today: view('today'), week: { ...days, id: 'week' }, '30days': days, month: { ...days, id: 'month' }, all: { ...days, id: 'all' }, lifetime: { ...days, id: 'lifetime' } },
    details: { today: report, week: report, '30days': report, month: report, all: report, lifetime: report },
    reports: { today: REPORT }, daily: new Map(DAYS.map((day, i) => [day, { cost: i % 7 * 31.5 + i % 3, calls: i % 7 * 90, tokens: { sum: i % 7 * 100_000, kinds: { input: i % 7 * 1_000, output: i % 7 * 2_000, read: i % 7 * 90_000, written: i % 7 * 7_000 } } }])), yesterday: { day: '2026-03-17', costs: Array.from({ length: 24 }, (_, hour) => hour / 10) },
    computer: { cores: [0.9, 0.4, 0.2, 0.1, 0, 0, 0.5, 0.3], memory: { used: 11e9, total: 16e9 }, agents: { names: ['claude'], cores: 0.4, memory: 1.2e9 } },
    findings: {
      summary: { healthScore: 64, healthGrade: 'C', findingCount: 2, potentialSavingsCostUSD: 41.2 },
      findings: [
        { id: 'read-edit-ratio', title: 'Claude edits more than it reads', explanation: 'Editing without reading leads to retries. '.repeat(12), class: 'fix', basis: 'estimated', estimatedSavingsUSD: 40, fix: { type: 'paste', label: 'Add to your CLAUDE.md:', text: 'Read before you edit.\nThen edit.' } },
        { id: 'outliers', title: '2 high-cost session outliers', explanation: 'Two sessions cost far more than the others.', class: 'nudge', basis: 'measured', estimatedSavingsUSD: 1.2, fix: { type: 'paste', label: 'Try', text: 'Start a new session for new work.' } },
      ],
      appliedFixes: [{ id: '1', kind: 'read-edit-ratio', description: 'Read before edit', appliedAt: '2026-03-10T10:00:00Z', verdict: 'pending' }],
    } as unknown as Data['findings'],
    models: [model('claude-opus-4-8', 220), model('gpt-5.5', 90)],
    comparisons: { 'pair:claude-opus-4-8:gpt-5.5': {
      period: { label: '6 months', provider: 'all' }, modelA: model('claude-opus-4-8', 220), modelB: model('gpt-5.5', 90),
      metrics: [{ section: '', label: 'One-shot rate', valueA: 81, valueB: 77, formatFn: 'percent', winner: 'a' }, { section: '', label: 'Cost / edit', valueA: 2.4, valueB: null, formatFn: 'cost', winner: 'none' }, { section: '', label: 'Self-correction', valueA: 1, valueB: 2, formatFn: 'percent', winner: 'a' }],
      categories: [{ category: 'coding', turnsA: 9, editTurnsA: 9, oneShotRateA: 80, turnsB: 9, editTurnsB: 9, oneShotRateB: 85, winner: 'b' }], workingStyle: [{ label: 'Delegation rate', valueA: 7, valueB: 3, formatFn: 'percent' }],
    } },
    insights: { a: {
      parts: { input: 0.1, output: 2, read: 1.8, written: 2.5 }, tokens: { input: 12_000, output: 24_000, read: 1_800_000, written: 144_000 }, models: [{ name: 'Opus 4.8', cost: 5.9 }, { name: 'Haiku 4.5', cost: 0.5 }], helpers: { count: 3, cost: 1.75, list: [{ name: 'Check the map tiles', model: 'Haiku 4.5', cost: 1.5 }, { name: 'Read the trip page', model: 'Haiku 4.5', cost: 0.25 }, { name: 'general-purpose', model: '', cost: 0 }] },
      notes: [{ text: 'Prompt 4 cost 6 times a usual one', cost: 2.2, estimated: false }, { text: 'Its first call already held 48.0K tokens', cost: 0.9, estimated: true }, { text: 'Prompt 2 waited 9 min', cost: null, estimated: false }],
      prompts: Array.from({ length: 12 }, (_, i) => ({ at: at(18, 9, 12 + i), text: `Step ${i} of the map view`, cost: 0.5, minutes: i, calls: i + 2, helperCost: i === 3 ? 1.75 : 0 })),
    } },
    ...change,
  }
}
