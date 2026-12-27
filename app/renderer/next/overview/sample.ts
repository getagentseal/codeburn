import type { MenubarPayload, OverviewBlock, OverviewRow, OverviewTotals } from '../../lib/types'

// Invented numbers for the tests of this folder.

export const totals = (over: Partial<OverviewTotals> = {}): OverviewTotals => ({
  from: '2026-12-15', to: '2026-12-22', cost: 100, tokens: 1_000_000, calls: 200, sessions: 6, everySession: true,
  inputTokens: 100_000, cacheReadTokens: 700_000, cacheWriteTokens: 100_000, outputTokens: 100_000, editTurns: 40, oneShotTurns: 30, ...over,
})

const row = (name: string | null, cost: number, before: number, over: Partial<OverviewRow> = {}): OverviewRow => ({ name, cost, before: { cost: before }, ...over })
const DAYS = ['2026-12-15', '2026-12-16', '2026-12-17', '2026-12-18', '2026-12-19', '2026-12-20', '2026-12-21', '2026-12-22']
const start = (day: string, hour: number) => Math.round(new Date(`${day}T${String(hour).padStart(2, '0')}:00:00`).getTime() / 60_000)

export function sampleBlock(over: Partial<OverviewBlock> = {}): OverviewBlock {
  return {
    bucket: 'day', buckets: DAYS, firstDay: '2026-06-01', total: totals(), before: totals({ from: '2026-12-07', to: '2026-12-14', cost: 80, tokens: 800_000, calls: 160, sessions: 5, editTurns: 20, oneShotTurns: 14 }),
    splits: {
      model: {
        rows: [row('Opus 5.5', 60, 30, { tokens: 600_000 }), row('Sonnet 5', 30, 45, { tokens: 300_000 }), row('Haiku 4.5', 10, 5, { tokens: 100_000 })],
        cells: [[1, 0, 40, 400_000], [1, 1, 10, 100_000], [3, 0, 20, 200_000], [5, 1, 20, 200_000], [7, 2, 10, 100_000]],
      },
      project: {
        rows: [row('api', 70, 40, { key: '/w/api' }), row('site', 25, 37, { key: '/w/site' }), row(null, 5, 3)],
        cells: [[1, 0, 50, 0], [3, 0, 20, 0], [5, 1, 20, 0], [7, 1, 5, 0], [7, 2, 5, 0]],
      },
      tool: { rows: [row('Claude', 90, 80, { key: 'claude', tokens: 900_000 }), row('Codex', 10, 0, { key: 'codex', tokens: 100_000, isNew: true })], cells: [[1, 0, 50, 500_000], [3, 0, 20, 200_000], [5, 0, 20, 200_000], [7, 1, 10, 100_000]] },
      work: { rows: [row('Coding', 80, 60, { key: 'coding' }), row('Debugging', 20, 20, { key: 'debugging' })], cells: [[1, 0, 50, 0], [3, 0, 20, 0], [5, 0, 10, 0], [5, 1, 10, 0], [7, 1, 10, 0]] },
      branch: {
        rows: [{ name: 'main', project: 'api', folders: ['/w/api', '/w/api-2'], cost: 70, tokens: 700_000 }, { name: 'main', project: 'site', folders: ['/w/site'], cost: 25, tokens: 250_000 }, { name: null, cost: 5, tokens: 50_000 }],
        cells: [[1, 0, 50, 500_000], [3, 0, 20, 200_000], [5, 1, 20, 200_000], [7, 1, 5, 50_000], [7, 2, 5, 50_000]],
      },
    },
    models: [
      { name: 'Opus 5.5', prompts: 50, promptCost: 50, editTurns: 30, oneShotTurns: 24, work: { name: 'Coding', share: 0.8 } },
      { name: 'Sonnet 5', prompts: 60, promptCost: 30, editTurns: 10, oneShotTurns: 6, work: { name: 'Debugging', share: 0.6 } },
      { name: 'Haiku 4.5', prompts: 0, promptCost: 0, editTurns: 0, oneShotTurns: 0, work: null },
    ],
    flow: { models: ['Opus 5.5', 'Sonnet 5', 'Haiku 4.5'], projects: ['api', 'site'], work: ['Coding', 'Debugging'], cells: [[0, 0, 0, 60], [1, 0, 1, 10], [1, 1, 0, 20], [2, 1, 1, 5], [2, -1, 1, 5]], missing: 0 },
    hours: { from: '2026-12-15', to: '2026-12-22', days: DAYS, cells: [[1, 9, 30], [1, 10, 20], [3, 10, 20], [5, 15, 20], [7, 11, 10]], missing: 0 },
    sessions: {
      count: 6, cost: 100, half: 2, helpers: 0, tools: ['claude', 'codex'], projects: ['api', 'site'], models: ['Opus 5.5', 'Sonnet 5', 'Haiku 4.5'], folders: ['-w-api', '-w-site'],
      list: [['s1', 0, 0, 0, start('2026-12-16', 9), 30, 12, 0, 0, 'Fix the login'], ['s2', 0, 0, 0, start('2026-12-16', 10), 20, 9, 0, 0], ['s3', 0, 0, 0, start('2026-12-18', 10), 20, 8, 0, 0], ['s4', 0, 1, 1, start('2026-12-20', 15), 20, 20, 0, 1], ['s5', 1, 1, 2, start('2026-12-22', 11), 5, 3, 1, 1], ['s6', 1, -1, 2, start('2026-12-22', 11), 5, 2, 1, 1]],
    },
    ...over,
  }
}

export function samplePayload(overview: OverviewBlock | undefined, current: Partial<MenubarPayload['current']> = {}): MenubarPayload {
  return {
    generated: '2026-12-22T12:00:00.000Z', ...(overview ? { overview } : {}),
    current: {
      label: 'Last 7 days', cost: 100, calls: 200, sessions: 6, sessionCountBasis: 'identity', oneShotRate: 0.75, inputTokens: 100_000, outputTokens: 100_000, cacheReadTokens: 700_000, cacheWriteTokens: 100_000, cacheHitPercent: 77.8,
      codexCredits: 0, topActivities: [], topModels: [], topProjects: [], topSessions: [], localModelSavings: { totalUSD: 0, calls: 0, byModel: [], byProvider: [] }, providers: { claude: 90, codex: 10 }, retryTax: { totalUSD: 4 }, routingWaste: { totalSavingsUSD: 0 },
      ...current,
    },
    history: { daily: Array.from({ length: 52 }, (_, i) => { const day = new Date(2026, 10, 1 + i, 12); return { date: `2026-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`, cost: 4 } }) },
    optimize: { findingCount: 0, savingsUSD: 0, topFindings: [] },
  } as unknown as MenubarPayload
}
