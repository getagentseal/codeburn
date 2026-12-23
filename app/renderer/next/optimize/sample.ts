import type { ActReportJson, MenubarPayload, OptimizeJsonReport, SessionDrillRow, SessionYieldJson, YieldJsonReport } from '../../lib/types'
import type { Finding } from './story'

// Invented numbers for the tests of this folder.

export const findingOf = (id: string, over: Partial<Finding> = {}): Finding => ({
  id, title: `Title of ${id}`, explanation: `What ${id} saw.`, severity: 'medium', trend: null, tokensSaved: 1000, estimatedSavingsUSD: 1, class: 'nudge', basis: 'estimated',
  fix: { type: 'paste', label: 'Do this:', text: `Text of ${id}`, destination: 'manual' }, ...over,
})

export function reportSample(over: Partial<OptimizeJsonReport> = {}): OptimizeJsonReport {
  return {
    period: { label: 'Last 7 days', start: '2026-12-15', end: '2026-12-22' },
    summary: {
      healthScore: 70, healthGrade: 'C', findingCount: 4, periodCostUSD: 100, sessions: 6, calls: 200, potentialSavingsTokens: 9000, potentialSavingsCostUSD: 16, potentialSavingsPercent: 16, costRateUSD: 0.001, measuredSavingsUSD: 10,
      byClass: { fix: { tokensSaved: 1, savingsUSD: 1, count: 2 }, nudge: { tokensSaved: 1, savingsUSD: 5, count: 1 }, keep: { tokensSaved: 1, savingsUSD: 10, count: 1 } },
    },
    findings: [
      findingOf('unused-mcp', { class: 'fix', estimatedSavingsUSD: 1, fix: { type: 'command', label: 'Remove unused servers:', text: 'claude mcp remove linear' } }),
      findingOf('unused-skills', { class: 'fix', estimatedSavingsUSD: 0.001, tokensSaved: 900 }),
      findingOf('low-cache-hit-sessions', { estimatedSavingsUSD: 5, trend: 'improving', sessions: [{ project: '-w-api', sessionId: 's2', savingsUSD: 2 }, { project: '-w-api', sessionId: 's1', savingsUSD: 1 }, { project: '-w-api', sessionId: 'helper', savingsUSD: 1.5 }], sessionCount: 5 }),
      findingOf('long-context-premium', { class: 'keep', basis: 'measured', estimatedSavingsUSD: 10, sessions: [{ project: '-w-api', sessionId: 's1', savingsUSD: 10 }], sessionCount: 1 }),
    ],
    topReworkedFiles: [{ path: 'src/lib/retry.ts', sessions: 6, edits: 16 }, { path: 'README.md', sessions: 3, edits: 4 }, { path: 'once.ts', sessions: 1, edits: 1 }],
    appliedFixes: [
      { id: 'aaa', kind: 'mcp-remove', findingId: 'unused-mcp', appliedAt: '2026-12-10T08:00:00.000Z', verdict: 'worked', estimatedTokens: 540_000, realizedTokens: 540_000, undoCommand: 'codeburn act undo aaa' },
      { id: 'bbb', kind: 'archive-skill', findingId: 'unused-skills', appliedAt: '2026-12-21T08:00:00.000Z', verdict: 'pending', estimatedTokens: 86_000, realizedTokens: 0, undoCommand: 'codeburn act undo bbb' },
    ],
    ...over,
  }
}

export const actSample = (over: Partial<ActReportJson> = {}): ActReportJson => ({
  totals: { realizedCostUSD: 1.728, measuredActions: 1 },
  actions: [{ id: 'aaa', date: '2026-12-10', kind: 'mcp-remove', description: 'Removed unused MCP server puppeteer', status: 'measured', confidence: 'normal' }], ...over,
})

export const sessionOf = (sessionId: string, day: string, cost: number, over: Partial<SessionDrillRow> = {}): SessionDrillRow => ({
  sessionId, title: `Session ${sessionId}`, project: '-w-api', place: { key: '/w/api', name: 'api' }, provider: 'claude', models: ['Opus 5.5'], cost, savingsUSD: 0, calls: 10, turns: 4,
  inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, startedAt: `${day}T09:00:00`, endedAt: `${day}T10:00:00`, durationMs: 3_600_000, ...over,
})
export const sessionsSample = (): SessionDrillRow[] => [
  sessionOf('s1', '2026-12-16', 40, { subagents: [sessionOf('helper', '2026-12-16', 5)] }), sessionOf('s2', '2026-12-18', 30), sessionOf('s3', '2026-12-14', 10, { title: undefined, opening: 'Look into the queue' }), sessionOf('s4', '2026-12-22', 8, { title: undefined }),
]

const bucket = (costUSD: number, sessions: number) => ({ costUSD, sessions, costPercent: costUSD, sessionPercent: 0 })
const detail = (sessionId: string, category: SessionYieldJson['category'], costUSD: number, over: Partial<SessionYieldJson> = {}): SessionYieldJson => ({ sessionId, project: '-w-api', category, costUSD, commitCount: 0, ...over })
export function yieldSample(over: Partial<YieldJsonReport> = {}): YieldJsonReport {
  return {
    period: { label: 'Last 7 days', start: '2026-12-15T00:00:00', end: '2026-12-22T12:00:00' },
    summary: { productive: bucket(40, 1), abandoned: bucket(30, 1), reverted: bucket(10, 1), untracked: bucket(8, 1), ambiguous: bucket(2, 1), total: { costUSD: 90, sessions: 5 }, productiveToRevertedCostRatio: 4 },
    details: [
      detail('s4', 'untracked', 8, { reason: 'no-edits' }), detail('s1', 'productive', 40, { commitCount: 3, evidence: 'recorded' }), detail('s3', 'reverted', 10, { commitCount: 1, evidence: 'time-window' }),
      detail('s2', 'abandoned', 30, { commitCount: 2, state: 'unmerged', evidence: 'commit-call' }), detail('gone', 'ambiguous', 2),
    ],
    ...over,
  }
}

export const currentSample = (over: Partial<MenubarPayload['current']> = {}): Partial<MenubarPayload['current']> => ({
  workflow: { corrections: 3, correctionRate: 0.06, medianTimeToFirstEditMs: 13_000_000, medianPromptToFirstEditMs: 103_000 },
  retryTax: {
    totalUSD: 12, retries: 9, editTurns: 9,
    byModel: [{ name: 'Opus 5.5', taxUSD: 9, retries: 6, retriesPerEdit: 0.1, editTurns: 30, retriedTurns: 6 }, { name: 'Sonnet 5', taxUSD: 2, retries: 3, retriesPerEdit: 0.3, editTurns: 10, retriedTurns: 3 }],
    byWork: [{ category: 'coding', name: 'Coding', editTurns: 32, retriedTurns: 7, retries: 7, taxUSD: 10 }, { category: 'debugging', name: 'Debugging', editTurns: 8, retriedTurns: 2, retries: 2, taxUSD: 2 }],
  },
  routingWaste: { totalSavingsUSD: 21, baselineModel: 'Sonnet 5', baselineCostPerEdit: 0.5, byModel: [{ name: 'Opus 5.5', costPerEdit: 1.2, editTurns: 30, actualUSD: 36, counterfactualUSD: 15, savingsUSD: 21 }] },
  ...over,
})
