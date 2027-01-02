import { describe, expect, it } from 'vitest'

import { correlateCrossProviderPrSessions, cutOut, extractPrUrlsFromText } from '../src/parser.js'
import type { ClassifiedTurn, ParsedApiCall, ProjectSummary, SessionSummary } from '../src/types.js'

const A = 'https://github.com/getagentseal/codeburn/pull/790'
const B = 'https://github.com/getagentseal/codeburn/pull/791'

function call(provider: string, timestamp: string, command?: string): ParsedApiCall {
  return {
    provider, model: provider === 'claude' ? 'claude-opus-4-8' : 'gpt-5.6-terra',
    usage: { inputTokens: 1, outputTokens: 1, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, webSearchRequests: 0 },
    costUSD: 1, tools: command ? ['Bash'] : [], mcpTools: [], skills: [], subagentTypes: [],
    hasAgentSpawn: false, hasPlanMode: false, speed: 'standard', timestamp,
    bashCommands: command ? ['codex'] : [], deduplicationKey: `${provider}:${timestamp}`,
    ...(command ? { toolSequence: [[{ tool: 'Bash', command }]] } : {}),
  }
}

function turn(provider: string, timestamp: string, userMessage: string, refs?: string[], command?: string): ClassifiedTurn {
  return {
    userMessage, timestamp, sessionId: `${provider}-${timestamp}`,
    assistantCalls: [call(provider, timestamp, command)], category: 'coding', retries: 0, hasEdits: false,
    ...(refs ? { prRefs: refs } : {}),
  }
}

function session(opts: { id: string; provider: string; timestamp: string; message: string; refs?: string[]; cwd?: string; command?: string; parentId?: string; agentId?: string }): SessionSummary {
  const turns = [turn(opts.provider, opts.timestamp, opts.message, opts.refs, opts.command)]
  return {
    sessionId: opts.id, project: 'codeburn', firstTimestamp: opts.timestamp, lastTimestamp: opts.timestamp,
    totalCostUSD: 1, totalSavingsUSD: 0, totalInputTokens: 1, totalOutputTokens: 1,
    totalReasoningTokens: 0, totalCacheReadTokens: 0, totalCacheWriteTokens: 0, apiCalls: 1, turns,
    modelBreakdown: {}, toolBreakdown: {}, mcpBreakdown: {}, bashBreakdown: {}, categoryBreakdown: {}, skillBreakdown: {}, subagentBreakdown: {},
    ...(opts.refs ? { prLinks: opts.refs, prAttributionSource: 'transcript' as const } : {}),
    ...(opts.cwd ? { workingDirectory: opts.cwd } : {}),
    ...(opts.parentId ? { parentSessionId: opts.parentId } : {}),
    ...(opts.agentId ? { agentId: opts.agentId } : {}),
  }
}

function project(sessions: SessionSummary[]): ProjectSummary {
  return { project: 'codeburn', projectPath: '/repo/codeburn', sessions, totalCostUSD: sessions.length, totalSavingsUSD: 0, totalApiCalls: sessions.length, totalProxiedCostUSD: 0 }
}

describe('provider-neutral PR references', () => {
  it('extracts distinct GitHub and GitLab URLs through the request number', () => {
    const hosted = 'https://gitlab.com/group/project/-/merge_requests/42'
    const nested = 'https://gitlab.example.com:8443/group/subgroup/project/-/merge_requests/42'
    expect(extractPrUrlsFromText(`See (${nested}), ${hosted}?view=diff and ${A}; again ${nested}#notes.`))
      .toEqual([A, hosted, nested])
    expect(extractPrUrlsFromText('Review !42')).toEqual([])
  })

  it('extracts and deduplicates full GitHub PR URLs from any provider text', () => {
    expect(extractPrUrlsFromText(`review ${A}, then ${B}; duplicate ${A}`)).toEqual([A, B])
  })
})

describe('cross-provider PR correlation', () => {
  const prompt = 'Adversarial review of the cross-provider pull-request attribution implementation with concrete failure scenarios.'

  it('links an externally launched saved session by exact prompt evidence', () => {
    const parent = session({ id: 'claude', provider: 'claude', timestamp: '2026-07-21T00:00:00Z', message: 'launch review', refs: [B], command: `codex exec '${prompt}'` })
    const child = session({ id: 'codex', provider: 'codex', timestamp: '2026-07-21T00:00:05Z', message: prompt })
    correlateCrossProviderPrSessions([project([parent, child])])
    expect(child.prLinks).toEqual([B])
    expect(child.turns[0]!.prRefs).toEqual([B])
    expect(child.prAttributionSource).toBe('launcher-prompt')
  })

  it('does not use timestamp overlap without exact prompt evidence', () => {
    const parent = session({ id: 'claude', provider: 'claude', timestamp: '2026-07-21T00:00:00Z', message: 'launch review', refs: [B], command: `codex exec '${prompt}'` })
    const unrelated = session({ id: 'codex', provider: 'codex', timestamp: '2026-07-21T00:00:05Z', message: 'Investigate a completely unrelated production database incident and prepare a detailed report.' })
    correlateCrossProviderPrSessions([project([parent, unrelated])])
    expect(unrelated.prLinks).toBeUndefined()
  })

  it('does not treat a session-level PR union as active before its first turn ref', () => {
    const parent = session({ id: 'claude', provider: 'claude', timestamp: '2026-07-21T00:00:00Z', message: 'launch', refs: [A, B], command: `codex exec '${prompt}'` })
    delete parent.turns[0]!.prRefs
    const child = session({ id: 'codex', provider: 'codex', timestamp: '2026-07-21T00:00:05Z', message: prompt })
    correlateCrossProviderPrSessions([project([parent, child])])
    expect(child.prLinks).toBeUndefined()
  })

  it('links an exact shared cwd only when it resolves to one PR set', () => {
    const cwd = '/repo/.claude/worktrees/agent-123'
    const parent = session({ id: 'claude', provider: 'claude', timestamp: '2026-07-21T00:00:00Z', message: 'work', refs: [B], cwd })
    const child = session({ id: 'gemini', provider: 'gemini', timestamp: '2026-07-21T01:00:00Z', message: 'short', cwd })
    correlateCrossProviderPrSessions([project([parent, child])])
    expect(child.prLinks).toEqual([B])
    expect(child.prAttributionSource).toBe('working-directory')
  })

  it('leaves a shared cwd unattributed when two PRs used it', () => {
    const cwd = '/repo/codeburn'
    const a = session({ id: 'a', provider: 'claude', timestamp: '2026-07-21T00:00:00Z', message: 'a', refs: [A], cwd })
    const b = session({ id: 'b', provider: 'claude', timestamp: '2026-07-21T01:00:00Z', message: 'b', refs: [B], cwd })
    const candidate = session({ id: 'c', provider: 'codex', timestamp: '2026-07-21T02:00:00Z', message: 'short', cwd })
    correlateCrossProviderPrSessions([project([a, b, candidate])])
    expect(candidate.prLinks).toBeUndefined()
  })

  it('uses Claude sidechain linkage as evidence without breaking its fold semantics', () => {
    const parent = session({ id: 'parent', provider: 'claude', timestamp: '2026-07-21T00:00:00Z', message: 'spawn', refs: [B] })
    parent.agentSpawnLinks = { child: 'spawn-1' }
    parent.spawnPrSets = { 'spawn-1': [B] }
    const child = session({ id: 'agent-child', provider: 'claude', timestamp: '2026-07-21T00:01:00Z', message: 'launch', command: `codex exec '${prompt}'`, parentId: 'parent', agentId: 'child' })
    const codex = session({ id: 'codex', provider: 'codex', timestamp: '2026-07-21T00:01:05Z', message: prompt })
    correlateCrossProviderPrSessions([project([parent, child, codex])])
    expect(child.prLinks).toBeUndefined()
    expect(codex.prLinks).toEqual([B])
    expect(codex.prAttributionSource).toBe('launcher-prompt')
  })
})

describe('working-directory correlation is time-bounded (eywa#160 regression)', () => {
  it('attributes a same-cwd session inside the evidence window, never one weeks later', () => {
    // One session in the repo genuinely produced the PR link. A tool session
    // an hour later in the same checkout is PR work; a session three weeks
    // later in the same checkout is just... work. Before the bound, the
    // later session (and 128 real siblings) inherited the PR, attributing a
    // month of unrelated spend ($7.4K observed) to a single PR row.
    const linked = session({ id: 'anchor', provider: 'claude', timestamp: '2026-07-11T10:00:00Z', message: 'open the PR', refs: [A], cwd: '/repo/eywa' })
    const nearby = session({ id: 'nearby', provider: 'codex', timestamp: '2026-07-11T11:30:00Z', message: 'run the review suite for the change', cwd: '/repo/eywa' })
    const weeksLater = session({ id: 'later', provider: 'codex', timestamp: '2026-08-02T09:00:00Z', message: 'completely unrelated feature work', cwd: '/repo/eywa' })
    correlateCrossProviderPrSessions([project([linked, nearby, weeksLater])])
    expect(nearby.prLinks).toEqual([A])
    expect(nearby.prAttributionSource).toBe('working-directory')
    expect(weeksLater.prLinks).toBeUndefined()
  })

  it('widens the window across multiple evidence sessions for the same PR', () => {
    const early = session({ id: 'e1', provider: 'claude', timestamp: '2026-07-11T10:00:00Z', message: 'open', refs: [A], cwd: '/repo/eywa' })
    const late = session({ id: 'e2', provider: 'claude', timestamp: '2026-07-14T10:00:00Z', message: 'follow-up', refs: [A], cwd: '/repo/eywa' })
    const between = session({ id: 'mid', provider: 'codex', timestamp: '2026-07-12T12:00:00Z', message: 'work in between the two linked sessions', cwd: '/repo/eywa' })
    correlateCrossProviderPrSessions([project([early, late, between])])
    expect(between.prLinks).toEqual([A])
  })
})

describe('a period cut out of a wider read', () => {
  const cwd = '/repo/eywa', july = { start: new Date('2026-07-01T00:00:00Z'), end: new Date('2026-07-31T23:59:59Z') }
  const inMay = () => session({ id: 'may', provider: 'claude', timestamp: '2026-05-04T10:00:00Z', message: 'open', refs: [B], cwd })
  const inJuly = () => [
    session({ id: 'opened', provider: 'claude', timestamp: '2026-07-11T10:00:00Z', message: 'open', refs: [A], cwd }),
    session({ id: 'beside', provider: 'codex', timestamp: '2026-07-11T11:00:00Z', message: 'short', cwd }),
  ]
  const links = (projects: ProjectSummary[]) => projects.flatMap(p => p.sessions).map(s => [s.sessionId, s.prLinks, s.prAttributionSource, s.prRefsAtRangeStart, s.turns.map(t => t.prRefs)])

  it('decides by its own sessions, like a read of that period alone', () => {
    const whole = [project([inMay(), ...inJuly()])], alone = [project(inJuly())]
    correlateCrossProviderPrSessions(whole)
    correlateCrossProviderPrSessions(alone)
    const before = links(whole), july1 = links(cutOut(whole, july))
    expect(july1).toEqual(links(alone))
    expect(july1[1]).toEqual(['beside', [A], 'working-directory', undefined, [[A]]])
    // What is held stays as it was read.
    expect(links(whole)).toEqual(before)
    expect(before[2]).toEqual(['beside', undefined, undefined, undefined, [undefined]])
  })

  it('takes back a pull request that only a session before it proved', () => {
    const night = { start: new Date('2026-07-12T00:00:00Z'), end: july.end }
    const whole = [project([
      session({ id: 'opened', provider: 'claude', timestamp: '2026-07-11T22:00:00Z', message: 'open', refs: [A], cwd }),
      session({ id: 'after', provider: 'codex', timestamp: '2026-07-12T01:00:00Z', message: 'short', cwd }),
    ])]
    correlateCrossProviderPrSessions(whole)
    expect(links(whole)[1]![1]).toEqual([A])
    expect(links(cutOut(whole, night))).toEqual([['after', undefined, undefined, undefined, [undefined]]])
    expect(links(whole)[1]![1]).toEqual([A])
  })

  it('counts a pull request that was only mentioned in the days that mention it', () => {
    const mentioned = { ...session({ id: 'asked', provider: 'claude', timestamp: '2026-07-10T10:00:00Z', message: 'look at it', refs: [A], cwd }), prAttributionSource: 'explicit-reference' as const }
    mentioned.turns.push(turn('claude', '2026-07-11T10:00:00Z', 'go on'))
    const beside = session({ id: 'beside', provider: 'codex', timestamp: '2026-07-11T11:00:00Z', message: 'short', cwd })
    const day = { start: new Date('2026-07-11T00:00:00Z'), end: july.end }
    expect(links(cutOut([project([mentioned, beside])], day))).toEqual([
      ['asked', undefined, undefined, [A], [undefined]],
      ['beside', undefined, undefined, undefined, [undefined]],
    ])
  })

  it('keeps the pull request a session came with into the read', () => {
    const resumed = { ...session({ id: 'resumed', provider: 'claude', timestamp: '2026-07-11T23:00:00Z', message: 'short', cwd }), prRefsAtRangeStart: [B] }
    resumed.turns.push(turn('claude', '2026-07-12T10:00:00Z', 'go on'))
    const whole = [project([inJuly()[0]!, resumed])], day = { start: new Date('2026-07-12T00:00:00Z'), end: july.end }
    whole[0]!.sessions[0]!.lastTimestamp = '2026-07-11T22:00:00Z'
    correlateCrossProviderPrSessions(whole)
    expect(whole[0]!.sessions[1]!.prLinks).toEqual([A])
    expect(links(cutOut(whole, day))).toEqual([['resumed', undefined, undefined, [B], [undefined]]])
  })

  it('leaves out what only another tool proved', () => {
    const whole = [project(inJuly())]
    correlateCrossProviderPrSessions(whole)
    expect(whole[0]!.sessions[1]!.prLinks).toEqual([A])
    expect(links(cutOut([project([whole[0]!.sessions[1]!])]))).toEqual([['beside', undefined, undefined, undefined, [undefined]]])
    expect(whole[0]!.sessions[1]!.prLinks).toEqual([A])
  })
})
