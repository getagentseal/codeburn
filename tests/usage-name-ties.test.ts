import { expect, it } from 'vitest'
import { buildPeriodDataFromDays } from '../src/day-aggregator.js'
import { aggregateModelEfficiency, buildRetryTax, buildRoutingWaste, modelEfficiencyRows } from '../src/model-efficiency.js'
import { aggregateByBranch } from '../src/sessions-report.js'
import type { DailyEntry } from '../src/daily-cache.js'
import type { ClassifiedTurn, ParsedApiCall, ProjectSummary, SessionSummary } from '../src/types.js'

// The database readers meet the same rows in another order than the parse does,
// so equal values must rank by name in both.

function edit(model: string, costUSD: number, retries: number, timestamp: string, file: string): ClassifiedTurn {
  const call = {
    provider: 'claude', model, costUSD, timestamp, tools: ['Edit'], mcpTools: [], skills: [], subagentTypes: [],
    usage: { inputTokens: 1, outputTokens: 1, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, webSearchRequests: 0 },
    toolSequence: [[{ tool: 'Edit', file }]],
  } as unknown as ParsedApiCall
  return { userMessage: 'please', timestamp, sessionId: 's', category: 'coding', hasEdits: true, retries, assistantCalls: [call] } as unknown as ClassifiedTurn
}

const project = (projectPath: string, sessionId: string, turns: ClassifiedTurn[]) => ({
  project: projectPath, projectPath, totalCostUSD: 0, totalApiCalls: turns.length,
  sessions: [{ sessionId, project: projectPath, turns, firstTimestamp: turns[0]!.timestamp, lastTimestamp: turns[0]!.timestamp } as unknown as SessionSummary],
}) as unknown as ProjectSummary

it('orders categories and models of equal cost by name, whichever day held them first', () => {
  const row = { turns: 1, cost: 5, savingsUSD: 0, editTurns: 0, oneShotTurns: 0 }
  const model = { calls: 1, cost: 5, savingsUSD: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
  for (const order of [['testing', 'debugging'], ['debugging', 'testing']]) {
    const day = {
      date: '2026-04-09', cost: 10, savingsUSD: 0, calls: 2, sessions: 1, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0,
      cacheWriteTokens: 0, editTurns: 0, oneShotTurns: 0, providers: {},
      categories: Object.fromEntries(order.map(name => [name, row])), models: Object.fromEntries(order.map(name => [name, model])),
    } as unknown as DailyEntry
    const data = buildPeriodDataFromDays([day], 'Today')
    expect(data.categories.map(c => c.rawCategory)).toEqual(['debugging', 'testing'])
    expect(data.models.map(m => m.name)).toEqual(['debugging', 'testing'])
  }
})

it('ranks branches of equal cost by name, the null row first', () => {
  const on = (gitBranch: string | undefined, costUSD: number) => ({ ...edit('m', costUSD, 0, '2026-06-01T10:01:00Z', '/w/a.ts'), gitBranch })
  const one = project('/w', 'one', [on('b', 1)])
  const two = project('/w', 'two', [on(undefined, 1), on('a', 1), on('z', 2)])
  for (const projects of [[one, two], [two, one]]) {
    expect(aggregateByBranch(projects).map(r => r.branch)).toEqual(['z', null, 'a', 'b'])
  }
})

it('gives the same efficiency fields from a walk in either order', () => {
  const at = (minute: number) => `2026-06-01T10:0${minute}:00Z`
  const cheap = Array.from({ length: 5 }, (_, i) => edit('claude-haiku-4-5', 0.125, 0, at(i), '/z/a.ts'))
  const projects = [
    project('/z', 'one', [edit('model-b', 1, 1, at(1), '/z/a.ts'), ...cheap]),
    project('/a', 'two', [edit('model-a', 1, 1, at(1), '/a/a.ts')]),
  ]
  const expected = (walk: ProjectSummary[]) => {
    const models = [...aggregateModelEfficiency(walk).values()]
    return { modelEfficiency: modelEfficiencyRows(models), retryTax: buildRetryTax(models), routingWaste: buildRoutingWaste(models) }
  }
  const forward = expected(projects)
  expect(forward.retryTax.byModel).toHaveLength(2)
  expect(forward.routingWaste.byModel).toHaveLength(2)
  expect(expected([...projects].reverse())).toEqual(forward)
})
