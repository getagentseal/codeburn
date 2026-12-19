import { describe, expect, it } from 'vitest'

import {
  accumulateBranches, aggregateByBranch, compactSessionRows, finishBranches, foldCompactRows, foldedSessionRows, mergeBranchPartials,
} from '../src/sessions-report.js'
import type { ClassifiedTurn, ParsedApiCall, ProjectSummary, SessionFacts, SessionLineage, SessionSummary, TokenUsage } from '../src/types.js'
import { alignNumbers } from './helpers/menubar-equality.js'

const ZERO: TokenUsage = {
  inputTokens: 0, outputTokens: 0, cacheCreationInputTokens: 0,
  cacheReadInputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, webSearchRequests: 0,
}

// Seeded, so a failing partition can be replayed.
function random(seed: number) {
  let s = seed >>> 0
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32)
}

let seq = 0
function call(cost: number, ts: string, supplementary = false): ParsedApiCall {
  return {
    provider: 'claude', model: 'claude-sonnet-4-6', usage: { ...ZERO, inputTokens: 10, outputTokens: 5 }, costUSD: cost,
    tools: [], mcpTools: [], skills: [], subagentTypes: [], hasAgentSpawn: false, hasPlanMode: false, speed: 'standard',
    timestamp: ts, bashCommands: [], deduplicationKey: `k${seq++}`, ...(supplementary ? { supplementaryAccounting: true } : {}),
  }
}

function turn(calls: ParsedApiCall[], ts: string, gitBranch?: string): ClassifiedTurn {
  return { userMessage: 'do it', assistantCalls: calls, timestamp: ts, sessionId: 's', category: 'coding', retries: 0, hasEdits: false, ...(gitBranch ? { gitBranch } : {}) }
}

function session(id: string, turns: ClassifiedTurn[], extra: Partial<SessionSummary> = {}): SessionSummary {
  const calls = turns.flatMap(t => t.assistantCalls)
  return {
    sessionId: id, project: 'p', firstTimestamp: turns[0]?.timestamp ?? '2026-07-02T08:00:00Z', lastTimestamp: turns.at(-1)?.timestamp ?? '2026-07-02T08:00:00Z',
    totalCostUSD: calls.reduce((n, c) => n + c.costUSD, 0), totalSavingsUSD: 0, totalEstimatedCostUSD: 0,
    totalInputTokens: calls.length * 10, totalOutputTokens: calls.length * 5, totalReasoningTokens: 0, totalCacheReadTokens: 0, totalCacheWriteTokens: 0,
    apiCalls: calls.length, turns, modelBreakdown: calls.length ? { 'claude-sonnet-4-6': {} as never } : {}, toolBreakdown: {}, mcpBreakdown: {}, bashBreakdown: {},
    categoryBreakdown: {} as SessionSummary['categoryBreakdown'], skillBreakdown: {} as SessionSummary['skillBreakdown'], subagentBreakdown: {} as SessionSummary['subagentBreakdown'],
    ...extra,
  }
}

function project(name: string, sessions: SessionSummary[]): ProjectSummary {
  return { project: name, projectPath: `/${name}`, sessions, totalCostUSD: 0, totalSavingsUSD: 0, totalApiCalls: 0, totalProxiedCostUSD: 0 }
}

const BRANCHES = ['main', 'feat/a', 'feat/b', 'fix/x', 'tie-x', 'tie-y']

/// Turn sessions and summed (archive) sessions over a few projects: carried
/// branches with no branch on the first turn (T-branch), supplementary-only turns,
/// sessions that never saw a branch, equal-cost branches, and one id split
/// across two projects.
function fixture(): ProjectSummary[] {
  const next = random(7)
  const projects = ['p1', 'p2', 'p3'].map(name => project(name, []))
  for (let i = 0; i < 40; i++) {
    const ts = (h: number) => `2026-07-02T${String(8 + h).padStart(2, '0')}:00:00Z`
    const turns: ClassifiedTurn[] = []
    for (let t = 0; t < 1 + Math.floor(next() * 5); t++) {
      const branch = next() < 0.5 ? BRANCHES[Math.floor(next() * BRANCHES.length)] : undefined
      const supplementary = next() < 0.15
      turns.push(turn(next() < 0.1 ? [] : [call(supplementary ? 0.25 : 1 + Math.floor(next() * 4), ts(t), supplementary)], ts(t), branch))
    }
    const everHadBranch = next() < 0.6
    const target = projects[i % 3]!
    if (i % 4 === 0) {
      // Summed from stored runs: the branch facts the archive keeps.
      const branches: SessionFacts['branches'] = []
      let current: string | null = everHadBranch ? 'carried' : null
      for (const t of turns) {
        if (t.gitBranch) current = t.gitBranch
        if (!t.assistantCalls.length) continue
        const row = branches.find(b => b.branch === current) ?? branches[branches.push({ branch: current, cost: 0, calls: 0 }) - 1]!
        row.cost += t.assistantCalls.reduce((n, c) => n + c.costUSD, 0)
        row.calls += t.assistantCalls.filter(c => !c.supplementaryAccounting).length
      }
      const facts: SessionFacts = { output: { total: 0, byModel: {} }, basis: { shares: {}, total: 0 }, prompts: 0, corrections: 0, firstEditMs: null, files: {}, days: {}, branches }
      target.sessions.push(session(`s${i}`, [], { everHadBranch, archive: facts }))
    } else target.sessions.push(session(`s${i}`, turns, everHadBranch ? { everHadBranch } : {}))
  }
  // Two equal-cost branches and one session id in two projects.
  projects[1]!.sessions.push(session('tie', [turn([call(7, '2026-07-02T09:00:00Z')], '2026-07-02T09:00:00Z', 'tie-y'), turn([call(7, '2026-07-02T10:00:00Z')], '2026-07-02T10:00:00Z', 'tie-x')]))
  projects[2]!.sessions.push(session('s1', [turn([call(3, '2026-07-02T12:00:00Z')], '2026-07-02T12:00:00Z', 'main')]))
  return projects
}

describe('byBranch partials', () => {
  it('finish(merge(accumulate(parts))) equals aggregateByBranch for 60 random source partitions', () => {
    const projects = fixture()
    const expected = aggregateByBranch(projects)
    expect(expected.length).toBeGreaterThan(4)
    for (let seed = 1; seed <= 60; seed++) {
      const next = random(seed)
      const k = 1 + Math.floor(next() * 6)
      const parts = Array.from({ length: k }, () => projects.map(p => project(p.project, [])))
      for (const [pi, p] of projects.entries()) for (const s of p.sessions) parts[Math.floor(next() * k)]![pi]!.sessions.push(s)
      const partials = parts.map(part => accumulateBranches(part))
      // Merge in a shuffled order.
      partials.sort(() => next() - 0.5)
      const merged = partials.reduce((into, from) => mergeBranchPartials(into, from), accumulateBranches([]))
      const actual = finishBranches(merged)
      expect(alignNumbers(expected, actual), `seed ${seed}`).toEqual(expected)
    }
  })

  it('orders equal-cost branches by name whatever order the sessions are walked', () => {
    const a = session('a', [turn([call(2, '2026-07-02T09:00:00Z')], '2026-07-02T09:00:00Z', 'tie-y')])
    const b = session('b', [turn([call(2, '2026-07-02T09:00:00Z')], '2026-07-02T09:00:00Z', 'tie-x')])
    const forward = aggregateByBranch([project('p', [a, b])])
    expect(aggregateByBranch([project('p', [b, a])])).toEqual(forward)
    expect(forward.map(row => row.branch)).toEqual(['tie-x', 'tie-y'])
  })
})

describe('subagent fold over compact rows', () => {
  const child = (id: string, parent: string, ts: string): SessionSummary =>
    session(id, [turn([call(2, ts)], ts)], { lineage: { evidence: 'provider-recorded', role: 'child', parentSessionId: parent } as SessionLineage })

  it('equals foldedSessionRows', () => {
    const projects = fixture()
    projects[0]!.sessions.push(
      session('root', [turn([call(5, '2026-07-02T08:00:00Z')], '2026-07-02T08:00:00Z')], { lineage: { evidence: 'provider-recorded', role: 'root' } as SessionLineage }),
      child('kid1', 'root', '2026-07-02T08:30:00Z'),
    )
    projects[1]!.sessions.push(child('kid2', 'root', '2026-07-02T09:30:00Z'))
    expect(foldCompactRows(compactSessionRows(projects))).toEqual(foldedSessionRows(projects))
  })

  it('folds a child appended today under a parent whose row was kept from an earlier day (T-fold-cross-day)', () => {
    const parent = session('root', [turn([call(5, '2026-07-01T20:00:00Z')], '2026-07-01T20:00:00Z')])
    const settled = compactSessionRows([project('p', [parent])])
    const today = project('p', [parent, child('kid', 'root', '2026-07-02T09:00:00Z')])
    const hot = compactSessionRows([project('p', [today.sessions[1]!])])
    const folded = foldCompactRows([...settled, ...hot])
    const expected = foldedSessionRows([today])
    // Rows name their project summary; the kept row and the new one hold different summary objects of one project.
    const plain = (rows: unknown): unknown => JSON.parse(JSON.stringify(rows, (key, value) => key === 'summary' ? value.project : value))
    expect(plain(folded)).toEqual(plain(expected))
    expect(folded).toHaveLength(1)
    expect(folded[0]!.cost).toBe(7)
  })
})
