import { describe, expect, it } from 'vitest'

import { buildSessionComparison, findSession, renderSessionComparisonText, sessionMetrics, type ComparedSession } from '../src/compare-sessions.js'
import type { ParsedApiCall, ProjectSummary, SessionSummary } from '../src/types.js'

type Spec = {
  sessionId: string
  agentId?: string
  costUSD: number
  calls: number
  tools?: Record<string, number>
  mcp?: Record<string, number>
  outputTokens?: number
  cacheReadTokens?: number
  start?: string
  end?: string
  categories?: SessionSummary['categoryBreakdown']
  provider?: string
  call?: Partial<ParsedApiCall>
  extra?: Partial<SessionSummary>
}

const counts = (m: Record<string, number> = {}): Record<string, { calls: number }> =>
  Object.fromEntries(Object.entries(m).map(([k, calls]) => [k, { calls }]))

function makeSession(spec: Spec): SessionSummary {
  return {
    sessionId: spec.sessionId,
    ...(spec.agentId ? { agentId: spec.agentId } : {}),
    project: 'proj',
    firstTimestamp: spec.start ?? '2026-09-11T04:56:00.000Z',
    lastTimestamp: spec.end ?? '2026-09-11T05:06:00.000Z',
    totalCostUSD: spec.costUSD,
    totalSavingsUSD: 0,
    totalInputTokens: 0,
    totalOutputTokens: spec.outputTokens ?? 0,
    totalReasoningTokens: 0,
    totalCacheReadTokens: spec.cacheReadTokens ?? 0,
    totalCacheWriteTokens: 0,
    apiCalls: spec.calls,
    turns: [{
      userMessage: '', timestamp: '', sessionId: spec.sessionId, category: 'coding', retries: 0, hasEdits: false,
      assistantCalls: [{ provider: spec.provider ?? 'claude', model: 'claude-opus-4-6', tools: [], costUSD: spec.costUSD, deduplicationKey: 'k', ...spec.call }],
    }] as unknown as SessionSummary['turns'],
    modelBreakdown: {
      'claude-opus-4-6': {
        calls: spec.calls,
        costUSD: spec.costUSD,
        savingsUSD: 0,
        tokens: { inputTokens: 0, outputTokens: spec.outputTokens ?? 0, cacheCreationInputTokens: 0, cacheReadInputTokens: spec.cacheReadTokens ?? 0, cachedInputTokens: 0, reasoningTokens: 0, webSearchRequests: 0 },
      },
    },
    toolBreakdown: counts(spec.tools),
    mcpBreakdown: counts(spec.mcp),
    bashBreakdown: {},
    categoryBreakdown: spec.categories ?? ({} as SessionSummary['categoryBreakdown']),
    skillBreakdown: {},
    subagentBreakdown: {},
    ...spec.extra,
  } as SessionSummary
}

function makeProject(project: string, sessions: SessionSummary[]): ProjectSummary {
  return {
    project,
    projectPath: `/work/${project}`,
    sessions,
    totalCostUSD: sessions.reduce((s, x) => s + x.totalCostUSD, 0),
    totalSavingsUSD: 0,
    totalApiCalls: sessions.reduce((s, x) => s + x.apiCalls, 0),
    totalProxiedCostUSD: 0,
  }
}

const category = (turns: number, costUSD: number, retries: number, editTurns: number, oneShotTurns: number) =>
  ({ turns, costUSD, savingsUSD: 0, retries, editTurns, oneShotTurns })

// Two sessions to compare, plus noise.
const before = makeSession({
  sessionId: 'agent-ad205e1a86b0ce1bd', agentId: 'ad205e1a86b0ce1bd', costUSD: 2.36, calls: 19,
  tools: { Bash: 25, Read: 6, Edit: 4 }, outputTokens: 11_000, cacheReadTokens: 2_180_000,
  start: '2026-09-11T04:56:00.000Z', end: '2026-09-11T05:07:30.000Z',
  categories: { feature: category(1, 2.36, 2, 1, 0) } as SessionSummary['categoryBreakdown'],
})
const after = makeSession({
  sessionId: 'agent-a69ddd261f9e5e504', agentId: 'a69ddd261f9e5e504', costUSD: 1.9, calls: 15,
  tools: { Bash: 3, Read: 8 }, mcp: { playwright: 2 }, outputTokens: 19_600, cacheReadTokens: 1_470_000,
  start: '2026-09-11T04:56:00.000Z', end: '2026-09-11T05:05:48.000Z',
  categories: { coding: category(1, 1.9, 0, 1, 1) } as SessionSummary['categoryBreakdown'],
})
const projects = [
  makeProject('jobsift', [before, after, makeSession({ sessionId: 'agent-a6aa', costUSD: 1, calls: 1 })]),
  makeProject('other', [makeSession({ sessionId: '7f3c9e10-0000-4000-8000-000000000000', costUSD: 3, calls: 4 })]),
]

function pick(source: ProjectSummary[], ref: string): ComparedSession {
  const match = findSession(source, ref)
  if (!match.ok) throw new Error(match.error)
  return match
}

const metricsOf = (spec: Partial<Spec>) =>
  sessionMetrics(pick([makeProject('p', [makeSession({ sessionId: 's', costUSD: 1, calls: 3, ...spec })])], 's'))

describe('findSession', () => {
  it('matches a full id, a unique prefix, and a subagent id without its agent- prefix', () => {
    const full = findSession(projects, 'agent-ad205e1a86b0ce1bd')
    const prefix = findSession(projects, '7f3c9e10')
    const agent = findSession(projects, 'a69ddd261f')
    expect(full.ok && full.sessions).toEqual([before])
    expect(prefix.ok && prefix.row.project).toBe('proj')
    expect(prefix.ok && prefix.row.cost).toBe(3)
    expect(agent.ok && agent.sessions).toEqual([after])
  })

  it('refuses a prefix shared by two sessions instead of guessing', () => {
    const match = findSession(projects, 'agent-a6')
    expect(match.ok).toBe(false)
    expect(!match.ok && match.error).toMatch(/matches 2 sessions/)
  })

  it('reports an id that matches nothing', () => {
    const match = findSession(projects, 'nope')
    expect(match).toEqual({ ok: false, error: 'no session matches "nope" in this period' })
  })
})

describe('buildSessionComparison', () => {
  const cmp = buildSessionComparison(pick(projects, before.sessionId), pick(projects, after.sessionId))

  it('reports every metric as B minus A with a percentage of A', () => {
    expect(cmp.metrics.calls).toEqual({ a: 19, b: 15, diff: -4, pct: expect.closeTo(-21.05, 1) })
    expect(cmp.metrics.toolCalls).toMatchObject({ a: 35, b: 13, diff: -22 })
    expect(cmp.metrics.outputTokens.diff).toBe(8_600)
    expect(cmp.metrics.cacheReadTokens.pct).toBeCloseTo(-32.57, 1)
    expect(cmp.metrics.durationMs).toMatchObject({ a: 690_000, b: 588_000, diff: -102_000 })
    expect(cmp.metrics.retries).toMatchObject({ a: 2, b: 0 })
    expect(cmp.metrics.oneShotTurns).toEqual({ a: 0, b: 1, diff: 1, pct: null })
  })

  it('orders tools by the size of the change and keeps tools only one side used', () => {
    expect(cmp.tools.map(t => [t.key, t.diff])).toEqual([['Bash', -22], ['Edit', -4], ['Read', 2]])
    expect(cmp.mcpServers).toEqual([{ key: 'playwright', a: 0, b: 2, diff: 2, pct: null }])
  })

  it('lists each activity either side spent turns on', () => {
    expect(cmp.categories.map(c => [c.key, c.turns.a, c.turns.b])).toEqual([['feature', 1, 0], ['coding', 0, 1]])
  })

  it('counts MCP calls in the tool-call total', () => {
    expect(sessionMetrics(pick(projects, after.sessionId)).toolCalls).toBe(13)
  })

  it('renders a plain-text report that names both sessions', () => {
    const text = renderSessionComparisonText(cmp, { color: false })
    expect(text).toContain('A  agent-ad205e1a86b0ce1bd')
    expect(text).toContain('B  agent-a69ddd261f9e5e504')
    expect(text).toMatch(/Tool calls\s+│\s+35\s+│\s+13\s+│\s+-22\s+│\s+-63%/)
    expect(text).toMatch(/Wall clock\s+│\s+11m 30s\s+│\s+9m 48s\s+│\s+-1m 42s/)
    expect(text).toContain('MCP calls by server')
  })
})

describe('values a tool does not record', () => {
  const kiro = { provider: 'kiro', cacheReadTokens: 0 }

  it('keeps a zero the log is known to record', () => {
    expect(metricsOf({ provider: 'claude' })).toMatchObject({ toolCalls: 0, cacheReadTokens: 0, cacheWriteTokens: 0, retries: 0, editTurns: 0, oneShotTurns: 0 })
    expect(metricsOf({ provider: 'codex' })).toMatchObject({ toolCalls: 0, retries: 0, editTurns: 0 })
  })

  it('does not trust a token zero when the model may not have reported it', () => {
    // Codex logs 0 cached tokens for a backend that reports none, and Claude Code does the same.
    expect(metricsOf({ provider: 'codex', call: { model: 'some-bridge/high' } })).toMatchObject({ toolCalls: 0, cacheReadTokens: null, cacheWriteTokens: null })
    expect(metricsOf({ cacheReadTokens: 900, call: { model: 'glm-5.3' } })).toMatchObject({ toolCalls: 0, cacheReadTokens: 900, cacheWriteTokens: null })
  })

  it('reads a zero from any other log as not recorded', () => {
    expect(metricsOf(kiro)).toMatchObject({
      cost: 1, calls: 3, toolCalls: null, inputTokens: null, outputTokens: null, cacheReadTokens: null, cacheWriteTokens: null, retries: null, editTurns: null, oneShotTurns: null,
    })
    expect(metricsOf({ ...kiro, tools: { Edit: 2 }, outputTokens: 40 })).toMatchObject({ toolCalls: 2, outputTokens: 40 })
  })

  it('does not trust a tool zero from Claude ledger rows or background usage', () => {
    const ledger = { id: 'x', label: 'x', path: 'x', kind: 'claude-desktop-ledger' as const }
    expect(metricsOf({ extra: { source: ledger } }).toolCalls).toBeNull()
    expect(metricsOf({ call: { deduplicationKey: 'claude-background:s' } }).toolCalls).toBeNull()
  })

  it('does not call an edit one-shot where retries cannot be seen', () => {
    const edits = { feature: category(1, 1, 0, 1, 1) } as SessionSummary['categoryBreakdown']
    expect(metricsOf({ ...kiro, tools: { Edit: 1 }, categories: edits })).toMatchObject({ editTurns: 1, retries: null, oneShotTurns: null })
    expect(metricsOf({ tools: { Edit: 1 }, categories: edits })).toMatchObject({ editTurns: 1, retries: 0, oneShotTurns: 1 })
  })

  it('reports no wall clock for a single timestamp and no cost for a model without a price', () => {
    const at = '2026-09-11T05:00:00.000Z'
    expect(metricsOf({ start: at, end: at }).durationMs).toBeNull()
    expect(metricsOf({ costUSD: 0, call: { costBasis: 'unpriced' } }).cost).toBeNull()
    expect(metricsOf({ costUSD: 0, call: { costBasis: 'estimated', model: 'no-such-model-x1' } }).cost).toBeNull()
    expect(metricsOf({ costUSD: 0, call: { costBasis: 'included' } }).cost).toBe(0)
    expect(metricsOf({ costUSD: 0, call: { costBasis: 'calculated', model: 'qwen3.8:27b' } }).cost).toBe(0)
  })

  it('subtracts nothing from a missing value and never prints it as zero', () => {
    const mixed = [makeProject('p', [
      makeSession({ sessionId: 'a', costUSD: 1, calls: 3, tools: { Bash: 4 }, cacheReadTokens: 900 }),
      makeSession({ sessionId: 'b', costUSD: 2, calls: 3, ...kiro }),
    ])]
    const cmp = buildSessionComparison(pick(mixed, 'a'), pick(mixed, 'b'))
    expect(cmp.metrics.cacheReadTokens).toEqual({ a: 900, b: null, diff: null, pct: null })
    expect(cmp.tools).toEqual([{ key: 'Bash', a: 4, b: null, diff: null, pct: null }])
    const text = renderSessionComparisonText(cmp, { color: false })
    expect(text).toMatch(/Cache reads\s+│\s+900\s+│\s+not recorded\s+│\s+-\s+│/)
    expect(text).toMatch(/Bash\s+│\s+4\s+│\s+not recorded\s+│\s+-\s+│/)
  })

  it('marks a cost priced from estimated tokens', () => {
    const guessed = [makeProject('p', [
      makeSession({ sessionId: 'a', costUSD: 1, calls: 1 }),
      makeSession({
        sessionId: 'b', costUSD: 2, calls: 1, ...kiro, extra: { totalEstimatedCostUSD: 2 },
        categories: { feature: category(1, 2, 0, 0, 0), general: category(1, 0, 0, 0, 0) } as SessionSummary['categoryBreakdown'],
      }),
    ])]
    const cmp = buildSessionComparison(pick(guessed, 'a'), pick(guessed, 'b'))
    expect([cmp.a.isEstimated, cmp.b.isEstimated]).toEqual([false, true])
    const text = renderSessionComparisonText(cmp, { color: false })
    expect(text).toMatch(/Cost\s+│\s+\$1\.00\s+│\s+~\$2\.00/)
    expect(text).not.toContain('~$0.00')
  })
})

describe('subagents', () => {
  const child = (sessionId: string, parentSessionId: string): SessionSummary => makeSession({
    sessionId, agentId: sessionId.replace('agent-', ''), costUSD: 0.5, calls: 2, tools: { Bash: 3 }, end: '2026-09-11T05:20:00.000Z',
    extra: { lineage: { role: 'child', parentSessionId, evidence: 'provider-recorded' } },
  })
  const tree = [makeProject('p', [
    makeSession({ sessionId: 'root', costUSD: 1, calls: 4, tools: { Bash: 1, Read: 2 }, extra: { lineage: { role: 'root', evidence: 'provider-recorded' } } }),
    child('agent-one', 'root'), child('agent-two', 'root'),
  ])]

  it('counts them with their parent, as codeburn sessions does', () => {
    const cmp = buildSessionComparison(pick(tree, 'root'), pick(tree, 'root'))
    expect(cmp.a.subagents).toBe(2)
    expect(cmp.metrics.cost.a).toBe(2)
    expect(cmp.metrics.calls.a).toBe(8)
    expect(cmp.metrics.toolCalls.a).toBe(9)
    expect(cmp.metrics.durationMs.a).toBe(24 * 60_000)
    expect(cmp.tools.map(t => [t.key, t.a])).toEqual([['Bash', 7], ['Read', 2]])
    expect(renderSessionComparisonText(cmp, { color: false })).toContain('with 2 subagents')
  })

  it('counts one alone when it is named by its own id', () => {
    const { row, sessions } = pick(tree, 'one')
    expect([row.sessionId, row.cost, sessions.length]).toEqual(['agent-one', 0.5, 1])
  })
})
