import { createHash } from 'crypto'
import { describe, expect, it } from 'vitest'

import { correlateCrossProviderPrSessions, extractPrUrlsFromText } from '../src/parser.js'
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

describe('correlation cost', () => {
  const prompts = [
    'Adversarial review of the cross-provider pull-request attribution implementation with concrete failure scenarios.',
    'Summarize the failing integration tests in the billing module and propose the smallest safe fix for each one.',
    'Write a migration plan for the cache layout change, covering rollback, disk use and the first cold read after it.',
    'short note',
  ]
  const providers = ['claude', 'codex', 'gemini']
  const urls = [A, B, 'https://github.com/getagentseal/codeburn/pull/792']

  function seeded(seed: number): () => number {
    let x = seed
    return () => ((x = (x * 1103515245 + 12345) % 2147483648) / 2147483648)
  }

  function fixture(seed: number): ProjectSummary[] {
    const rand = seeded(seed)
    const pick = <T,>(list: readonly T[]): T => list[Math.floor(rand() * list.length)]!
    const sessions: SessionSummary[] = []
    for (let i = 0; i < 240; i++) {
      const at = new Date(Date.UTC(2026, 6, 21) + Math.floor(rand() * 36) * 10 * 60 * 1000).toISOString()
      const provider = pick(providers)
      const prompt = pick(prompts)
      const linked = rand() < 0.3
      const spaced = prompt.replace(/ /g, () => (rand() < 0.1 ? '  \n ' : ' '))
      const command = linked && rand() < 0.7 ? `${pick(providers)} exec '${rand() < 0.5 ? spaced : pick(prompts)}'` : rand() < 0.1 ? '   ' : undefined
      sessions.push(session({
        id: `s${i}`, provider, timestamp: at, message: rand() < 0.5 ? spaced : prompt,
        ...(linked ? { refs: rand() < 0.8 ? [pick(urls)] : [A, B] } : {}),
        ...(rand() < 0.6 ? { cwd: (rand() < 0.3 ? pick(['/repo/a', '/repo/b', '/repo/c/']) : `/repo/w${Math.floor(rand() * 40)}`) } : {}),
        ...(command ? { command } : {}),
      }))
    }
    return [project(sessions.slice(0, 120)), project(sessions.slice(120))]
  }

  function digest(projects: ProjectSummary[]): string {
    const rows = projects.flatMap(p => p.sessions).map(s => [s.sessionId, s.prLinks ?? null, s.prAttributionSource ?? null, s.turns[0]?.prRefs ?? null])
    return createHash('sha256').update(JSON.stringify(rows)).digest('hex')
  }

  it('assigns the same PRs on seeded fixtures', () => {
    const sources = new Set<string>()
    const out = [1, 2, 3].map(seed => {
      const projects = fixture(seed)
      correlateCrossProviderPrSessions(projects)
      for (const s of projects.flatMap(p => p.sessions)) if (s.prAttributionSource) sources.add(s.prAttributionSource)
      return digest(projects)
    })
    expect([...sources].sort()).toEqual(['launcher-prompt', 'transcript', 'working-directory'])
    // Recorded on the build before this change.
    expect(out).toEqual([
      '64f3c7f697efb36c306ed82af2e578533262f027ae3cfbf6e645c64f33be4137',
      'f612e7106de3c9cedac7d356f127f097070ba07d58ea9a111d1b7316a809a0d5',
      '4e8e0a41a50cb595aafdf043571d5310c2461cf173379c265319e2725685631b',
    ])
  })

  it('does not read the prompt of a session no launch is near', () => {
    const parent = session({ id: 'claude', provider: 'claude', timestamp: '2026-07-21T00:00:00Z', message: 'launch review', refs: [B], command: "codex exec 'review'" })
    const far = session({ id: 'codex', provider: 'codex', timestamp: '2026-07-21T05:00:00Z', message: 'x' })
    let reads = 0
    const message = 'A long prompt that would qualify for prompt matching if a launch were anywhere near this session start.'
    Object.defineProperty(far.turns[0]!, 'userMessage', { get: () => { reads++; return message } })
    correlateCrossProviderPrSessions([project([parent, far])])
    expect(far.prLinks).toBeUndefined()
    expect(reads).toBe(0)
  })
})
