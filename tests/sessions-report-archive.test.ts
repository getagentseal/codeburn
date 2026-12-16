import { describe, expect, it } from 'vitest'

import { aggregateByBranch, resolveSubagentAttribution } from '../src/sessions-report.js'
import type { ClassifiedTurn, ParsedApiCall, ProjectSummary, SessionFacts, SessionSummary, TokenUsage } from '../src/types.js'

const ZERO_USAGE: TokenUsage = {
  inputTokens: 0, outputTokens: 0, cacheCreationInputTokens: 0,
  cacheReadInputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, webSearchRequests: 0,
}

let keySeq = 0
function call(cost: number, supplementary = false): ParsedApiCall {
  return {
    provider: 'claude', model: 'claude-sonnet-4-6', usage: ZERO_USAGE, costUSD: cost,
    tools: [], mcpTools: [], skills: [], subagentTypes: [],
    hasAgentSpawn: false, hasPlanMode: false, speed: 'standard',
    timestamp: '2026-07-02T10:00:00Z', bashCommands: [], deduplicationKey: `k${keySeq++}`,
    ...(supplementary ? { supplementaryAccounting: true } : {}),
  }
}

function turn(calls: ParsedApiCall[], gitBranch?: string): ClassifiedTurn {
  return {
    userMessage: '', assistantCalls: calls, timestamp: '2026-07-02T10:00:00Z', sessionId: 's',
    category: 'coding', retries: 0, hasEdits: false,
    ...(gitBranch ? { gitBranch } : {}),
  }
}

function session(id: string, turns: ClassifiedTurn[], extra: Partial<SessionSummary> = {}): SessionSummary {
  return {
    sessionId: id, project: 'p',
    firstTimestamp: '2026-07-02T10:00:00Z', lastTimestamp: '2026-07-02T11:00:00Z',
    totalCostUSD: 0, totalSavingsUSD: 0, totalEstimatedCostUSD: 0,
    totalInputTokens: 0, totalOutputTokens: 0, totalReasoningTokens: 0,
    totalCacheReadTokens: 0, totalCacheWriteTokens: 0,
    apiCalls: 0, turns,
    modelBreakdown: {}, toolBreakdown: {}, mcpBreakdown: {}, bashBreakdown: {},
    categoryBreakdown: {} as SessionSummary['categoryBreakdown'],
    skillBreakdown: {} as SessionSummary['skillBreakdown'],
    subagentBreakdown: {} as SessionSummary['subagentBreakdown'],
    ...extra,
  }
}

type Branches = { branch: string | null; cost: number; calls: number }[]
function archived(id: string, branches: Branches, extra: Partial<SessionSummary> = {}): SessionSummary {
  const facts: SessionFacts & { branches: Branches } = {
    output: { total: 0, byModel: {} }, basis: { shares: {}, total: 0 }, prompts: 0, corrections: 0,
    firstEditMs: null, files: {}, days: {}, branches,
  }
  return session(id, [], { ...extra, archive: facts })
}

function project(sessions: SessionSummary[]): ProjectSummary {
  return { project: 'p', projectPath: '/p', sessions, totalCostUSD: 0, totalSavingsUSD: 0, totalApiCalls: 0, totalProxiedCostUSD: 0 }
}

describe('aggregateByBranch on archive sessions (T-branch)', () => {
  // Range starts on 2 Jul. Session `a` switched to `feat` on 1 Jul, so its first
  // in-range turn carries `feat` from before the range; it later moves to `main`
  // and ends with a supplementary-only turn (cost, no request) and an empty turn.
  const turnSessions = [
    session('a', [
      turn([call(3), call(1)], 'feat'),
      turn([call(2)]),
      turn([call(4)], 'main'),
      turn([call(0.5, true)]),
      turn([]),
    ], { everHadBranch: true }),
    session('b', [turn([call(5)])], { everHadBranch: true }),
    session('c', [turn([call(2)], 'tie-x'), turn([call(2)], 'tie-y')]),
    session('codex', [turn([call(99), call(99)])]),
  ]
  const archiveSessions = [
    archived('a', [{ branch: 'feat', cost: 6, calls: 3 }, { branch: 'main', cost: 4.5, calls: 1 }], { everHadBranch: true }),
    archived('b', [{ branch: null, cost: 5, calls: 1 }], { everHadBranch: true }),
    archived('c', [{ branch: 'tie-x', cost: 2, calls: 1 }, { branch: 'tie-y', cost: 2, calls: 1 }]),
    archived('codex', [{ branch: null, cost: 198, calls: 2 }]),
  ]

  it('equals the turn version', () => {
    const fromTurns = aggregateByBranch([project(turnSessions)])
    expect(fromTurns).toEqual([
      { branch: 'feat', cost: 6, calls: 3, sessions: 1 },
      { branch: null, cost: 5, calls: 1, sessions: 1 },
      { branch: 'main', cost: 4.5, calls: 1, sessions: 1 },
      { branch: 'tie-x', cost: 2, calls: 1, sessions: 1 },
      { branch: 'tie-y', cost: 2, calls: 1, sessions: 1 },
    ])
    expect(aggregateByBranch([project(archiveSessions)])).toEqual(fromTurns)
  })

  it('equals the turn version on a mixed list', () => {
    const mixed = [archiveSessions[0]!, turnSessions[1]!, archiveSessions[2]!, turnSessions[3]!]
    expect(aggregateByBranch([project(mixed)])).toEqual(aggregateByBranch([project(turnSessions)]))
  })
})

describe('resolveSubagentAttribution fingerprints', () => {
  it('fingerprints only provider+session keys held by more than one record', () => {
    let reads = 0
    const lone = session('lone', [turn([call(1)])])
    Object.defineProperty(lone, 'ambiguousSpawnAgentIds', { get: () => { reads++; return undefined } })
    resolveSubagentAttribution([project([lone, session('other', [turn([call(2)])])])])
    expect(reads).toBe(0)
  })

  it('still folds nothing under a key two different records share', () => {
    const child = session('kid', [turn([call(1)])], { parentSessionId: 'dup' })
    const parentA = session('dup', [turn([call(1)])], { prLinks: ['https://github.com/o/r/pull/1'] })
    const parentB = session('dup', [turn([call(7)])], { prLinks: ['https://github.com/o/r/pull/2'] })
    const resolved = resolveSubagentAttribution([project([parentA, parentB, child])])
    expect([...resolved.values()].flat()).toEqual([])
  })
})
