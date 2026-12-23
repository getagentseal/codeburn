import type { CategoryComparison, CompareJsonReport, ComparePrompts, ModelStats, PeriodContribution, PeriodDiffReport, PromptCosts, PromptSession } from '../../lib/types'

/** As the list of models has it. */
export const modelOf = (name: string, over: Partial<ModelStats> = {}): ModelStats => ({
  model: `claude-${name.toLowerCase()}`, name, calls: 1000, cost: 100, outputTokens: 2_000_000, inputTokens: 1_000_000, cacheReadTokens: 8_000_000, cacheWriteTokens: 1_000_000, totalTurns: 200, editTurns: 100, oneShotTurns: 80, retries: 20, selfCorrections: 4, editCost: 60,
  firstSeen: '2026-12-01T09:00:00', lastSeen: '2026-12-22T09:00:00', ...over,
})

export const costsOf = (typical: number | null, over: Partial<PromptCosts> = {}): PromptCosts => ({ prompts: 100, sessions: 10, cost: (typical ?? 0) * 100, estimated: 0, low: typical && typical * 0.8, typical, high: typical && typical * 1.4, unpriced: 0, ...over })
export const kindOf = (category: string, a: PromptCosts, b: PromptCosts): ComparePrompts['kinds'][number] => ({ category, name: category[0]!.toUpperCase() + category.slice(1), a, b })

export const sessionOf = (id: string, cost: number, over: Partial<PromptSession> = {}): PromptSession => ({ sessionId: id, provider: 'claude', project: '/work/api', place: 'api', name: `Session ${id}`, startedAt: '2026-12-15T09:00:00', prompts: 10, cost, estimated: 0, ...over })
export const editsOf = (category: string, a: [edits: number, clean: number | null], b: [edits: number, clean: number | null]): CategoryComparison => ({ category, turnsA: a[0], editTurnsA: a[0], oneShotRateA: a[1], turnsB: b[0], editTurnsB: b[0], oneShotRateB: b[1], winner: 'none' })

/** Opus costs less in coding, more in testing, and both did too little docs. */
export function compareSample(over: Partial<CompareJsonReport> = {}): CompareJsonReport {
  // The comparison itself sends only the ids.
  const idOnly = ({ name: _name, ...model }: ModelStats) => model
  const list = (side: string, cost: number) => Array.from({ length: 6 }, (_, i) => sessionOf(`${side}${i}`, cost * (i + 1)))
  return {
    period: { label: 'Month', provider: 'all' }, modelA: idOnly(modelOf('Opus')), modelB: idOnly(modelOf('Sonnet', { cost: 50, calls: 400 })),
    metrics: [
      { section: 'Performance', label: 'One-shot rate', valueA: 80, valueB: 90, formatFn: 'percent', winner: 'b' }, { section: 'Performance', label: 'Retry rate', valueA: 0.2, valueB: 0.1, formatFn: 'decimal', winner: 'b' },
      { section: 'Efficiency', label: 'Cost / call', valueA: 0.1, valueB: 0.125, formatFn: 'cost', winner: 'a' }, { section: 'Efficiency', label: 'Cost / edit', valueA: 0.6, valueB: 0.3, formatFn: 'cost', winner: 'b' },
      { section: 'Efficiency', label: 'Output tok / call', valueA: 2000, valueB: 1000, formatFn: 'number', winner: 'b' }, { section: 'Efficiency', label: 'Cache hit rate', valueA: 80, valueB: 60, formatFn: 'percent', winner: 'a' },
    ],
    categories: [editsOf('coding', [60, 80], [50, 92]), editsOf('testing', [30, 70], [25, 90]), editsOf('docs', [3, 100], [2, 0])],
    workingStyle: [{ label: 'Avg tools / turn', valueA: 4, valueB: 3, formatFn: 'decimal' }, { label: 'Planning rate', valueA: 5, valueB: 0, formatFn: 'percent' }],
    prompts: {
      kinds: [kindOf('coding', costsOf(0.4), costsOf(0.8)), kindOf('testing', costsOf(0.6, { prompts: 50 }), costsOf(0.3, { prompts: 50 })), kindOf('docs', costsOf(0.1, { prompts: 4, sessions: 4 }), costsOf(0.2, { prompts: 6, sessions: 2 }))],
      sessions: { a: { count: 6, list: list('a', 1) }, b: { count: 6, list: list('b', 2) } },
      unplaced: 0,
    },
    ...over,
  }
}

export const partOf = (key: string, costA: number, costB: number, over: Partial<PeriodContribution> = {}): PeriodContribution => ({ key, costA, costB, diff: costB - costA, pct: costA ? (costB - costA) / costA * 100 : null, status: 'up', callsA: costA > 0 ? 10 : 0, callsB: costB > 0 ? 10 : 0, ...over })

/** Every day of the range, the cost spread evenly unless `costs` says otherwise. */
export function daysOf(from: string, to: string, cost: number, costs?: number[]): Array<{ date: string; cost: number }> {
  const days: string[] = []
  for (const day = new Date(`${from}T12:00:00`); ; day.setDate(day.getDate() + 1)) { const key = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`; days.push(key); if (key >= to) break }
  return days.map((date, i) => ({ date, cost: costs ? costs[i] ?? 0 : cost / days.length }))
}

type Side = { range: [from: string, to: string]; cost?: number; sessions?: number; calls?: number; days?: number[]; estimated?: number }

/** Seven days for $100 against the seven after them for $160. */
export function periodSample(a: Partial<Side> = {}, b: Partial<Side> = {}, over: Partial<PeriodDiffReport> = {}): PeriodDiffReport {
  const side = ({ range = ['2026-12-08', '2026-12-14'], cost = 100, sessions = 10, calls = 1000, days, estimated = 0 }: Partial<Side>) => ({
    range: { from: range[0], to: range[1], days: daysOf(...range, 0).length }, daily: daysOf(...range, cost, days),
    totals: { cost, calls, sessions, inputTokens: calls * 100, outputTokens: calls * 50, cacheReadTokens: calls * 800, cacheWriteTokens: calls * 100, savingsUSD: 0, estimatedCostUSD: estimated }, per100: calls ? cost / calls * 100 : null,
  })
  const A = side(a), B = side({ range: ['2026-12-15', '2026-12-21'], cost: 160, sessions: 20, calls: 2500, ...b }), nothing = { ...A.totals }
  return {
    schema: 1, provider: 'all', rangeA: A.range, rangeB: B.range, overlapDays: 0, durationDeltaDays: 0, totals: { A: A.totals, B: B.totals, diff: nothing, pct: nothing },
    projects: [partOf('/work/api', A.totals.cost * 0.4, B.totals.cost * 0.75, { callsA: 400, callsB: 2000 }), partOf('/work/web', A.totals.cost * 0.6, B.totals.cost * 0.25, { callsA: 600, callsB: 500 })],
    models: [partOf('Opus', A.totals.cost, B.totals.cost)], tools: [partOf('claude', A.totals.cost, B.totals.cost)], work: [partOf('coding', A.totals.cost, B.totals.cost, { name: 'Coding' })],
    branches: [partOf('/work/api main', A.totals.cost * 0.95, B.totals.cost * 0.5, { name: 'main', project: '/work/api' }), partOf('/work/api feat', 0, B.totals.cost * 0.45, { name: 'feat', project: '/work/api' }), partOf('', A.totals.cost * 0.05, B.totals.cost * 0.05)],
    normalized: { perDay: { a: null, b: null, diff: null, pct: null }, per100Calls: { a: A.per100, b: B.per100, diff: null, pct: null }, denominators: { perDay: '', per100Calls: '' } },
    daily: { A: A.daily, B: B.daily }, coverage: { unpricedModelsA: [], unpricedModelsB: [], pricingCoverageA: 1, pricingCoverageB: 1 }, firstDay: '2026-05-18', ...over,
  }
}
