import { describe, expect, it } from 'vitest'

import { comparePrompts, withNames } from '../src/compare-prompts.js'
import type { ClassifiedTurn, ParsedApiCall, ProjectSummary, SessionSummary } from '../src/types.js'

const call = (model: string, costUSD: number, extra: Partial<ParsedApiCall> = {}): ParsedApiCall => ({
  provider: 'claude', model, costUSD, tools: [], mcpTools: [], skills: [], bashCommands: [], hasAgentSpawn: false, hasPlanMode: false, speed: 'standard',
  timestamp: '2026-04-15T10:00:00Z', deduplicationKey: `${model}-${costUSD}`,
  usage: { inputTokens: 100, outputTokens: 10, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, webSearchRequests: 0 },
  ...extra,
} as ParsedApiCall)

const turn = (category: string, ...calls: ParsedApiCall[]): ClassifiedTurn => ({ timestamp: '2026-04-15T10:00:00Z', category, retries: 0, hasEdits: false, userMessage: '', assistantCalls: calls } as ClassifiedTurn)

const session = (sessionId: string, turns: ClassifiedTurn[], extra: Partial<SessionSummary> = {}): SessionSummary => ({
  sessionId, project: '-w-api', firstTimestamp: '2026-04-15T10:00:00Z', lastTimestamp: '2026-04-15T11:00:00Z', turns, modelBreakdown: {}, ...extra,
} as SessionSummary)

const project = (...sessions: SessionSummary[]): ProjectSummary => ({ project: '-w-api', projectPath: '/w/api', sessions, totalCostUSD: 0, totalApiCalls: 0 } as unknown as ProjectSummary)

const kind = (result: ReturnType<typeof comparePrompts>, category: string) => result.kinds.find(row => row.category === category)!

describe('comparePrompts', () => {
  it('gives the prompts of each model by kind of work, with the middle half of what they cost', () => {
    const result = comparePrompts([project(
      session('one', [turn('coding', call('claude-opus-4-8', 1)), turn('coding', call('claude-opus-4-8', 2)), turn('coding', call('claude-sonnet-5', 0.5))]),
      session('two', [turn('coding', call('claude-opus-4-8', 4)), turn('coding', call('claude-opus-4-8', 8)), turn('debugging', call('claude-sonnet-5', 3))]),
    )], 'claude-opus-4-8', 'claude-sonnet-5')
    expect(kind(result, 'coding')).toEqual({
      category: 'coding', name: 'Coding',
      a: { prompts: 4, sessions: 2, cost: 15, estimated: 0, low: 1.75, typical: 3, high: 5, unpriced: 0 },
      b: { prompts: 1, sessions: 1, cost: 0.5, estimated: 0, low: 0.5, typical: 0.5, high: 0.5, unpriced: 0 },
    })
    expect(kind(result, 'debugging').a).toEqual({ prompts: 0, sessions: 0, cost: 0, estimated: 0, low: null, typical: null, high: null, unpriced: 0 })
    expect(result.kinds.map(row => row.category)).toEqual(['coding', 'debugging'])
  })

  it('counts a prompt for the model that answered first, with all that was spent in it', () => {
    const result = comparePrompts([project(session('one', [
      turn('coding', call('<synthetic>', 0), call('claude-opus-4-8', 1), call('claude-sonnet-5', 0.25)),
      turn('coding', call('gpt-5.5', 9), call('claude-sonnet-5', 1)),
    ]))], 'claude-opus-4-8', 'claude-sonnet-5')
    expect(kind(result, 'coding')).toMatchObject({ a: { prompts: 1, cost: 1.25 }, b: { prompts: 0 } })
    expect(result.sessions.a.list).toMatchObject([{ sessionId: 'one', prompts: 1, cost: 1.25 }])
    expect(result.sessions.b).toEqual({ count: 0, list: [] })
  })

  it('keeps apart what is only an estimate', () => {
    const result = comparePrompts([project(session('one', [
      turn('coding', call('claude-opus-4-8', 2, { isEstimated: true }), call('claude-opus-4-8', 3, { isEstimated: true, estimatedCostUSD: 0.5 }), call('claude-opus-4-8', 1)),
    ]))], 'claude-opus-4-8', 'claude-sonnet-5')
    expect(kind(result, 'coding').a).toMatchObject({ cost: 6, estimated: 2.5 })
    expect(result.sessions.a.list).toMatchObject([{ cost: 6, estimated: 2.5 }])
  })

  it('leaves out what is no prompt of a person: helpers and accounting without a request', () => {
    const result = comparePrompts([project(
      session('helper', [turn('coding', call('claude-opus-4-8', 1))], { isSidechain: true }),
      session('named', [turn('coding', call('claude-opus-4-8', 1))], { agentName: 'review' }),
      session('own', [turn('coding', call('claude-opus-4-8', 2, { supplementaryAccounting: true }))]),
    )], 'claude-opus-4-8', 'claude-sonnet-5')
    expect(result).toEqual({ kinds: [], sessions: { a: { count: 0, list: [] }, b: { count: 0, list: [] } } })
  })

  it('tells a prompt without a known price from a free one', () => {
    const result = comparePrompts([project(session('one', [
      turn('coding', call('acme-gateway-large', 0)), turn('coding', call('llama3.2:3b', 0)),
    ]))], 'acme-gateway-large', 'llama3.2:3b')
    expect(kind(result, 'coding')).toMatchObject({ a: { prompts: 0, sessions: 0, typical: null, unpriced: 1 }, b: { prompts: 1, typical: 0, unpriced: 0 } })
    expect(result.sessions).toMatchObject({ a: { count: 0 }, b: { count: 1 } })
  })

  it('lists the newest 600 sessions by a name without secrets, and says how many there are', () => {
    const many = Array.from({ length: 601 }, (_, i) => session(`s${i}`, [turn('coding', call('claude-opus-4-8', 1))], { firstTimestamp: new Date(Date.UTC(2026, 0, 1) + i * 60_000).toISOString(), title: `Rotate password=hunter2hunter2 ${i}` }))
    const { a } = comparePrompts([project(...many)], 'claude-opus-4-8', 'claude-sonnet-5').sessions
    expect([a.count, a.list.length, a.list[0]!.sessionId, a.list.at(-1)!.sessionId]).toEqual([601, 600, 's600', 's1'])
    expect(a.list[0]).toMatchObject({ provider: 'claude', project: '-w-api', place: 'api', prompts: 1, cost: 1 })
    expect(a.list[0]!.name).toContain('Rotate password=••••')
    expect(a.list[0]!.name).not.toContain('hunter2')
  })

  it('names models as every other report does', () => {
    expect(withNames([{ model: 'claude-opus-4-8' }])).toEqual([{ model: 'claude-opus-4-8', name: 'Opus 4.8' }])
  })
})
