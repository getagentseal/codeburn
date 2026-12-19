import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { accModels, aggregateModels, finishModels, mergeModels, sessionOrder } from '../src/models-report.js'
import { buildBreakdowns, buildPayloadProjects, buildPeriodData } from '../src/usage-aggregator.js'
import type { ParsedApiCall, ProjectSummary, SessionSummary, TaskCategory } from '../src/types.js'

const tokens = { inputTokens: 10, outputTokens: 5, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, webSearchRequests: 0 }

function call(model: string, costUSD: number, savingsBaselineModel?: string): ParsedApiCall {
  return {
    provider: 'codex', model, usage: tokens, costUSD, tools: [], mcpTools: [], skills: [],
    hasAgentSpawn: false, hasPlanMode: false, speed: 'standard', timestamp: '2026-05-09T10:00:00.000Z',
    bashCommands: [], deduplicationKey: `${model}-${costUSD}-${savingsBaselineModel}`,
    ...(savingsBaselineModel ? { savingsUSD: 1, savingsBaselineModel } : {}),
  }
}

/// One session whose every breakdown names `tag`, all with the same counts as any other tag.
function session(tag: string, category: TaskCategory, calls: ParsedApiCall[] = []): SessionSummary {
  const cat = { turns: 1, costUSD: 1, savingsUSD: 0, retries: 0, editTurns: 1, oneShotTurns: 1 }
  return {
    sessionId: `s-${tag}`, project: `p-${tag}`, firstTimestamp: '2026-05-09T10:00:00.000Z', lastTimestamp: '2026-05-09T10:05:00.000Z',
    totalCostUSD: 1, totalSavingsUSD: 0, totalInputTokens: 10, totalOutputTokens: 5, totalReasoningTokens: 0,
    totalCacheReadTokens: 0, totalCacheWriteTokens: 0, apiCalls: 1,
    turns: calls.length ? [{ userMessage: 'x', assistantCalls: calls, timestamp: '2026-05-09T10:00:00.000Z', sessionId: `s-${tag}`, category, retries: 0, hasEdits: true }] : [],
    modelBreakdown: { [`model-${tag}`]: { calls: 1, costUSD: 1, savingsUSD: 0, tokens } },
    toolBreakdown: { [`Tool${tag}`]: { calls: 3 } },
    mcpBreakdown: { [`mcp-${tag}`]: { calls: 2 } },
    bashBreakdown: {},
    categoryBreakdown: { [category]: cat } as SessionSummary['categoryBreakdown'],
    skillBreakdown: { [`skill-${tag}`]: { turns: 1, costUSD: 1, savingsUSD: 0, editTurns: 0, oneShotTurns: 0 } },
    subagentBreakdown: { [`agent-${tag}`]: { calls: 1, costUSD: 1, savingsUSD: 0 } },
  } as SessionSummary
}

function project(path: string, sessions: SessionSummary[]): ProjectSummary {
  return {
    project: path.split('/').pop()!, projectPath: path, sessions,
    totalCostUSD: sessions.reduce((s, x) => s + x.totalCostUSD, 0), totalSavingsUSD: 0, totalEstimatedCostUSD: 0,
    totalApiCalls: sessions.reduce((s, x) => s + x.apiCalls, 0),
  }
}

const zeta = () => project('/ties/zeta', [session('z', 'debugging')])
const alpha = () => project('/ties/alpha', [session('a', 'coding')])
const orders = () => [[zeta(), alpha()], [alpha(), zeta()]]

describe('equal values rank by name whatever the walk order', () => {
  beforeEach(() => {
    const home = mkdtempSync(join(tmpdir(), 'codeburn-ties-'))
    vi.stubEnv('HOME', home)
    vi.stubEnv('CODEBURN_CACHE_DIR', join(home, 'cache'))
    return () => { vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }) }
  })

  it('period categories and models', () => {
    const [first, second] = orders().map(projects => buildPeriodData('p', projects))
    expect(first!.categories.map(c => c.rawCategory)).toEqual(['coding', 'debugging'])
    expect(second!.categories).toEqual(first!.categories)
    expect(first!.models.map(m => m.name)).toEqual(['model-a', 'model-z'])
    expect(second!.models).toEqual(first!.models)
  })

  it('tools, skills, subagents and MCP servers', () => {
    const [first, second] = orders().map(projects => buildBreakdowns(projects, undefined))
    expect(first!.tools!.map(t => t.name)).toEqual(['Toola', 'Toolz'])
    expect(first!.skills!.map(t => t.name)).toEqual(['skill-a', 'skill-z'])
    expect(first!.subagents!.map(t => t.name)).toEqual(['agent-a', 'agent-z'])
    expect(first!.mcpServers!.map(t => t.name)).toEqual(['mcp-a', 'mcp-z'])
    expect(second).toEqual(first)
  })

  it('projects and their session details', () => {
    const twin = (order: string[]) => project('/ties/pair', order.map(tag => session(tag, 'coding')))
    const [first, second] = [[zeta(), alpha(), twin(['m', 'n'])], [twin(['n', 'm']), alpha(), zeta()]]
      .map(projects => buildPayloadProjects(projects, null, '/nohome'))
    expect(first!.map(p => p.name)).toEqual(['pair', 'alpha', 'zeta'])
    expect(first![0]!.sessionDetails!.map(d => d.sessionId)).toEqual(['s-m', 's-n'])
    expect(second).toEqual(first)
  })

  it('model rows, their raw ids and top category', async () => {
    const rows = (order: SessionSummary[]) => aggregateModels([project('/ties/models', order)])
    const a = session('a', 'coding', [call('gpt-5', 2), call('gpt-5.5', 2)])
    const b = session('b', 'debugging', [call('gpt-5.5', 2), call('gpt-5', 2)])
    const first = await rows([a, b])
    const second = await rows([b, a])
    expect(first.map(r => r.model)).toEqual(['gpt-5', 'gpt-5.5'])
    expect(first[0]!.topCategory).toBe('coding')
    expect(second).toEqual(first)
  })

  it('a merge in any order keeps the raw id and savings baseline one pass sees first', async () => {
    const a = session('a', 'coding', [call('kimi-k3', 2, 'claude-opus-4-1')])
    const b = session('b', 'coding', [call('k3', 1, 'claude-sonnet-4-5'), call('kimi-k3', 1, 'claude-sonnet-4-5')])
    for (const order of [[a, b], [b, a]]) {
      const projects = [project('/ties/first', order)]
      const merged = mergeModels(accModels([project('/ties/first', [order[1]!])]), accModels([project('/ties/first', [order[0]!])]))
      const rows = await finishModels(merged, sessionOrder(projects))
      expect(rows).toEqual(await aggregateModels(projects))
      expect(rows[0]!.model).toBe(order[0] === a ? 'kimi-k3' : 'k3')
    }
  })
})
