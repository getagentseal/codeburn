import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import { comparePrompts, withNames } from '../src/compare-prompts.js'
import type { ClassifiedTurn, ParsedApiCall, ProjectSummary, SessionSummary } from '../src/types.js'

const call = (model: string, costUSD: number, extra: Partial<ParsedApiCall> = {}): ParsedApiCall => ({
  provider: 'claude', model, costUSD, tools: [], mcpTools: [], skills: [], subagentTypes: [], bashCommands: [], hasAgentSpawn: false, hasPlanMode: false, speed: 'standard',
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
    expect(result).toEqual({ kinds: [], sessions: { a: { count: 0, list: [] }, b: { count: 0, list: [] } }, unplaced: 2 })
  })

  it('tells a prompt without a known price from a free one', () => {
    const result = comparePrompts([project(session('one', [
      turn('coding', call('acme-gateway-large', 0)), turn('coding', call('llama3.2:3b', 0)),
    ]))], 'acme-gateway-large', 'llama3.2:3b')
    expect(kind(result, 'coding')).toMatchObject({ a: { prompts: 0, sessions: 0, typical: null, unpriced: 1 }, b: { prompts: 1, typical: 0, unpriced: 0 } })
    expect(result.sessions).toMatchObject({ a: { count: 0 }, b: { count: 1 } })
  })

  it('gives no price to a prompt with a call nobody knows a price for, whichever call came first', () => {
    const known = call('claude-opus-4-8', 1), unknown = call('acme-gateway-large', 0), free = call('llama3.2:3b', 0)
    const result = comparePrompts([project(session('one', [
      turn('coding', known, unknown), turn('coding', unknown, known), turn('coding', known, free), turn('coding', free, known), turn('coding', call('<synthetic>', 0), known, call('<synthetic>', 0)),
    ]))], 'claude-opus-4-8', 'acme-gateway-large')
    expect(kind(result, 'coding')).toMatchObject({ a: { prompts: 2, cost: 2, unpriced: 1 }, b: { prompts: 0, cost: 0, unpriced: 1 } })
    expect(kind(comparePrompts([project(session('one', [turn('coding', free, known)]))], 'llama3.2:3b', 'claude-opus-4-8'), 'coding').a).toMatchObject({ prompts: 1, cost: 1, unpriced: 0 })
  })

  describe('with helpers', () => {
    const starting = (ids: string[], ...calls: ParsedApiCall[]) => ({ ...turn('coding', ...calls), spawnToolUseIds: ids })
    const helper = (agentId: string, calls: ParsedApiCall[], extra: Partial<SessionSummary> = {}) => session(`agent-${agentId}`, [turn('exploration', ...calls)], { isSidechain: true, parentSessionId: 'one', agentId, ...extra })
    const costs = (...sessions: SessionSummary[]) => {
      const { kinds, sessions: { a }, unplaced } = comparePrompts([project(...sessions)], 'claude-opus-4-8', 'claude-sonnet-5')
      return { prompts: kinds.reduce((sum, row) => sum + row.a.prompts, 0), cost: kinds.reduce((sum, row) => sum + row.a.cost, 0), high: kinds[0]?.a.high, unpriced: kinds.reduce((sum, row) => sum + row.a.unpriced, 0), listed: a.list.map(one => one.cost), unplaced }
    }

    it('adds what a helper cost to the prompt that started it, whatever model it ran on', () => {
      const one = session('one', [starting(['t1'], call('claude-opus-4-8', 1)), turn('coding', call('claude-opus-4-8', 2))], { agentSpawnLinks: { h1: 't1' } })
      expect(costs(one, helper('h1', [call('claude-sonnet-5', 4, { isEstimated: true })]))).toEqual({ prompts: 2, cost: 7, high: 4.25, unpriced: 0, listed: [7], unplaced: 0 })
      const { kinds, sessions } = comparePrompts([project(one, helper('h1', [call('claude-sonnet-5', 4, { isEstimated: true })]))], 'claude-opus-4-8', 'claude-sonnet-5')
      expect([kinds[0]!.a.estimated, sessions.a.list[0]!.estimated, sessions.b.count]).toEqual([4, 4, 0])
    })

    it('adds a helper of a helper to the prompt that began it all', () => {
      expect(costs(
        session('one', [starting(['t1'], call('claude-opus-4-8', 1))], { agentSpawnLinks: { h1: 't1' } }),
        { ...helper('h1', []), turns: [starting(['t2'], call('claude-opus-4-8', 2))], agentSpawnLinks: { h2: 't2' } },
        helper('h2', [call('claude-opus-4-8', 4)]),
      )).toMatchObject({ prompts: 1, cost: 7, unplaced: 0 })
    })

    it('finds the prompt in the file beside the helper when its start left no answer', () => {
      const dir = mkdtempSync(join(tmpdir(), 'codeburn-helper-')), agentMetaPath = join(dir, 'agent-h1.meta.json')
      writeFileSync(agentMetaPath, JSON.stringify({ agentType: 'Explore', toolUseId: 't1' }))
      try {
        expect(costs(session('one', [starting(['t1'], call('claude-opus-4-8', 1))]), helper('h1', [call('claude-opus-4-8', 4)], { agentMetaPath }))).toMatchObject({ prompts: 1, cost: 5, unplaced: 0 })
      } finally { rmSync(dir, { recursive: true, force: true }) }
    })

    it('leaves out a helper whose prompt nobody knows, and says how much that is', () => {
      const one = session('one', [turn('coding', call('claude-opus-4-8', 1))])
      expect(costs(one, helper('h1', [call('claude-opus-4-8', 4)]))).toMatchObject({ prompts: 1, cost: 1, listed: [1], unplaced: 4 })
      expect(costs(helper('h1', [call('claude-opus-4-8', 4)], { parentSessionId: 'gone' }))).toMatchObject({ prompts: 0, unplaced: 4 })
    })

    it('says nothing of the helpers of a session neither model answered in', () => {
      const other = session('one', [turn('coding', call('gpt-5.5', 1))])
      expect(costs(other, helper('h1', [call('claude-opus-4-8', 4)]))).toMatchObject({ prompts: 0, unplaced: 0 })
      const known = session('one', [starting(['t1'], call('gpt-5.5', 1)), turn('coding', call('claude-opus-4-8', 2))], { agentSpawnLinks: { h1: 't1' } })
      expect(costs(known, helper('h1', [call('claude-opus-4-8', 4)]))).toMatchObject({ prompts: 1, cost: 2, unplaced: 0 })
    })

    it('gives a prompt no price when nobody knows what its helper cost', () => {
      expect(costs(
        session('one', [starting(['t1'], call('claude-opus-4-8', 1))], { agentSpawnLinks: { h1: 't1' } }),
        helper('h1', [call('acme-gateway-large', 0)]),
      )).toMatchObject({ prompts: 0, unpriced: 1, unplaced: 0 })
    })
  })

  it('takes a session whose folder changed for one, and a prompt that ran in both folders for one prompt', () => {
    const split = (primary: boolean) => ({ projectSplit: { primaryProject: '-w-api', primaryProjectPath: '/w/api', primary } })
    const cut = { ...turn('coding', call('claude-opus-4-8', 2)), timestamp: '2026-04-15T10:30:00Z' }
    const here = session('one', [turn('coding', call('claude-opus-4-8', 4)), cut], split(true))
    const there = session('one', [{ ...cut, assistantCalls: [call('claude-sonnet-5', 1)], projectContinuation: true }, { ...turn('coding', call('claude-opus-4-8', 1)), timestamp: '2026-04-15T10:40:00Z' }], { ...split(false), project: '-w-site' })
    const third = session('one', [{ ...cut, assistantCalls: [call('claude-sonnet-5', 3)], projectContinuation: true }], { ...split(false), project: '-w-docs' })
    const result = comparePrompts([{ ...project(there), project: '-w-site', projectPath: '/w/site' }, project(here), { ...project(third), project: '-w-docs', projectPath: '/w/docs' }], 'claude-opus-4-8', 'claude-sonnet-5')
    expect(result.sessions.a).toMatchObject({ count: 1, list: [{ sessionId: 'one', project: '-w-api', place: 'api', prompts: 3, cost: 11 }] })
    expect(kind(result, 'coding')).toMatchObject({ a: { prompts: 3, sessions: 1, cost: 11, high: 5 }, b: { prompts: 0 } })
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
