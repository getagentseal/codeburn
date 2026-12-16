import { afterEach, expect, it, vi } from 'vitest'

import { resolveSubagentAttribution } from '../src/sessions-report.js'
import type { ClassifiedTurn, ProjectSummary, SessionSummary, TokenUsage } from '../src/types.js'

const ZERO: TokenUsage = {
  inputTokens: 0, outputTokens: 0, cacheCreationInputTokens: 0,
  cacheReadInputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, webSearchRequests: 0,
}
const BASE = {
  totalSavingsUSD: 0, totalEstimatedCostUSD: 0, totalInputTokens: 0, totalOutputTokens: 0, totalReasoningTokens: 0,
  totalCacheReadTokens: 0, totalCacheWriteTokens: 0, modelBreakdown: {}, toolBreakdown: {}, mcpBreakdown: {}, bashBreakdown: {},
  categoryBreakdown: {} as SessionSummary['categoryBreakdown'],
  skillBreakdown: {} as SessionSummary['skillBreakdown'],
  subagentBreakdown: {} as SessionSummary['subagentBreakdown'],
}
const pr = (n: number) => `https://github.com/o/r/pull/${n}`

function turn(ts: string, prRefs?: string[]): ClassifiedTurn {
  return {
    userMessage: '', timestamp: ts, sessionId: 'P', category: 'coding', retries: 0, hasEdits: false,
    assistantCalls: [{
      provider: 'claude', model: 'claude-sonnet-4-5', usage: ZERO, costUSD: 1, tools: [], mcpTools: [], skills: [], subagentTypes: [],
      hasAgentSpawn: false, hasPlanMode: false, speed: 'standard', timestamp: ts, bashCommands: [], deduplicationKey: ts,
    }],
    ...(prRefs ? { prRefs } : {}),
  }
}

function child(i: number, firstTs: string): SessionSummary {
  return {
    ...BASE, sessionId: `agent-c${i}`, project: 'p', parentSessionId: 'P', agentId: `c${i}`,
    firstTimestamp: firstTs, lastTimestamp: firstTs, totalCostUSD: 1, apiCalls: 1, turns: [turn(firstTs)],
  }
}

// Parent turn times run out of order, skip unparseable stamps and mix UTC offsets,
// so a child's PR set depends on where the in-order walk first passes its start.
function fixture(turns: number, children: number): ProjectSummary[] {
  const parentTurns: ClassifiedTurn[] = []
  for (let i = 0; i < turns; i++) {
    const minute = i % 37 === 5 ? i - 20 : i
    const ts = i % 53 === 7 ? 'not a time' : i % 11 === 3
      ? new Date(Date.UTC(2026, 6, 1, 10, minute) + 2 * 3600_000).toISOString().replace('Z', '+02:00')
      : new Date(Date.UTC(2026, 6, 1, 10, minute)).toISOString()
    parentTurns.push(turn(ts, i % 9 === 0 ? [pr(i)] : undefined))
  }
  const parent: SessionSummary = {
    ...BASE, sessionId: 'P', project: 'p', prLinks: [pr(0)], prRefsAtRangeStart: [pr(1000)],
    firstTimestamp: '2026-07-01T09:00:00Z', lastTimestamp: new Date(Date.UTC(2026, 6, 1, 10, turns + 60)).toISOString(),
    totalCostUSD: turns, apiCalls: turns, turns: parentTurns, ambiguousSpawnAgentIds: ['c1'],
  }
  const kids = Array.from({ length: children }, (_, i) =>
    child(i, i % 97 === 13 ? 'bad' : new Date(Date.UTC(2026, 6, 1, 9, 50) + i * 7919 % ((turns + 120) * 60_000)).toISOString()))
  return [{ project: 'p', projectPath: '/p', sessions: [parent, ...kids], totalCostUSD: 0, totalSavingsUSD: 0, totalApiCalls: 0, totalProxiedCostUSD: 0 }]
}

// The walk resolveChild did before it kept each parent's turn times: one pass per child.
function walked(parent: SessionSummary, ms: number): string[] | null {
  let current: string[] | null = parent.prRefsAtRangeStart?.length ? parent.prRefsAtRangeStart : null
  for (const t of parent.turns) {
    const tMs = Date.parse(t.assistantCalls[0]?.timestamp || t.timestamp || '')
    if (Number.isNaN(tMs)) continue
    if (tMs <= ms) { if (t.prRefs?.length) current = t.prRefs }
    else break
  }
  return current
}

afterEach(() => vi.restoreAllMocks())

it('gives every child the PR set the in-order walk of its parent turns gives', () => {
  const projects = fixture(400, 300)
  const parent = projects[0]!.sessions[0]!
  const resolved = resolveSubagentAttribution(projects, false).get(`claude\0P`)!
  expect(resolved).toHaveLength(300)
  const lastMs = Date.parse(parent.lastTimestamp)
  for (const r of resolved) {
    const ms = r.fold.spawnAtMs
    const expected = Number.isNaN(ms) || ms > lastMs ? null : walked(parent, ms)
    expect(r.prSet, r.fold.agentId).toEqual(expected)
  }
})

it('reads each parent turn time once per parent, not once per child', () => {
  const projects = fixture(400, 300)
  const parse = vi.spyOn(Date, 'parse')
  resolveSubagentAttribution(projects, false)
  // 400 turn times plus a few stamps per child; the per-child walk read up to 120 000.
  expect(parse.mock.calls.length).toBeLessThan(400 + 300 * 4)
})
