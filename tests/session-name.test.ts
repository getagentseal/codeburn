import { beforeEach, describe, expect, it, vi } from 'vitest'

import { cursorChatNames } from '../src/providers/cursor.js'
import { describeSessions } from '../src/session-name.js'
import { aggregateSessions, foldSubagentRows } from '../src/sessions-report.js'
import type { ProjectSummary, SessionSummary } from '../src/types.js'
import { projectPlaces } from '../src/usage-aggregator.js'
import { type WorkUnit, type WorkUnitResolution, workUnitSessionKey } from '../src/work-units.js'

vi.mock('../src/providers/cursor.js', async original => ({ ...await original<typeof import('../src/providers/cursor.js')>(), cursorChatNames: vi.fn() }))
const chatNames = vi.mocked(cursorChatNames)
beforeEach(() => { chatNames.mockReset().mockReturnValue(new Map()) })

function session(sessionId: string, prompts: string[], o: { title?: string; provider?: string; key?: string; last?: string } = {}): SessionSummary {
  const at = '2026-12-10T10:00:00.000Z', usage = { inputTokens: 1, outputTokens: 1, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, webSearchRequests: 0 }
  return {
    sessionId, project: 'app', title: o.title, firstTimestamp: at, lastTimestamp: o.last ?? at, totalCostUSD: 1, totalSavingsUSD: 0, totalInputTokens: 1, totalOutputTokens: 1, totalCacheReadTokens: 0, totalCacheWriteTokens: 0, apiCalls: 1, modelBreakdown: {},
    turns: prompts.map(userMessage => ({ userMessage, timestamp: at, sessionId, category: 'coding', retries: 0, hasEdits: false, assistantCalls: [{ provider: o.provider ?? 'codex', deduplicationKey: o.key ?? `${sessionId}:1`, model: 'GPT-5.5', costUSD: 1, timestamp: at, usage, tools: [] }] })),
  } as unknown as SessionSummary
}
function names(...sessions: SessionSummary[]): Array<[string, string | undefined]> {
  const projects = [{ project: 'app', projectPath: '/w/app', sessions }] as unknown as ProjectSummary[]
  return describeSessions(aggregateSessions(projects), projects, projectPlaces(projects)).map(row => [row.title, row.opening])
}
const cursor = { provider: 'cursor', key: 'cursor:bubble:1' }

it('says what each model of a session cost, helpers included', () => {
  const tokens = { inputTokens: 5, outputTokens: 10, cacheReadInputTokens: 20, cacheCreationInputTokens: 30, cachedInputTokens: 0, reasoningTokens: 0, webSearchRequests: 0 }
  const one = (id: string, models: Record<string, number>, lineage?: object) => ({ ...session(id, []), totalCostUSD: Object.values(models).reduce((a, b) => a + b), lineage, modelBreakdown: Object.fromEntries(Object.entries(models).map(([name, costUSD]) => [name, { calls: 1, costUSD, savingsUSD: 0, tokens }])) }) as unknown as SessionSummary
  const projects = [{ project: 'app', projectPath: '/w/app', sessions: [one('root', { Opus: 3, Haiku: 1 }), one('helper', { Haiku: 0.5 })] }] as unknown as ProjectSummary[]
  const rows = describeSessions(aggregateSessions(projects), projects, projectPlaces(projects))
  expect(rows.map(row => row.byModel)).toEqual([{ Opus: { cost: 3, tokens: 65 }, Haiku: { cost: 1, tokens: 65 } }, { Haiku: { cost: 0.5, tokens: 65 } }])
  const unit = { workUnitId: 'u', rootSessionId: 'root', childSessionIds: ['helper'] } as unknown as WorkUnit
  const [folded] = foldSubagentRows(rows, { units: [unit], bySession: new Map(rows.map(row => [workUnitSessionKey(row.provider, row.sessionId), 'u'])) } as WorkUnitResolution)
  expect(folded).toMatchObject({ cost: 4.5, byModel: { Opus: { cost: 3, tokens: 65 }, Haiku: { cost: 1.5, tokens: 130 } } })
  // The table has no use for it.
  expect(aggregateSessions(projects)[0]).not.toHaveProperty('byModel')
})

describe('names in the list of sessions', () => {
  it('names every session, however cheap, by its title or else by the first prompt somebody typed', () => {
    expect(names(
      session('a', ['Ignored'], { title: ' Fix\n the login ' }), session('b', ['<system-reminder>rules</system-reminder>', 'Add webhook secret rotation UI']),
      session('c', ['use token hunter2hunter2']), session('d', ['']),
    )).toEqual([['Fix the login', undefined], ['', 'Add webhook secret rotation UI'], ['', 'use token ••••'], ['', undefined]])
    expect(chatNames).not.toHaveBeenCalled()
  })

  it("takes the name Cursor gave a chat, because its records join prompt and answer", () => {
    chatNames.mockReturnValue(new Map([['named', 'Pricing table copy tweaks']]))
    expect(names(session('named', ['Tweak the copy Done, I changed it.'], cursor), session('gone', ['Fix the nav Fixed.'], cursor), session('host', ['Typed alone'], { provider: 'cursor', key: 'cursor:host:1' })))
      .toEqual([['Pricing table copy tweaks', undefined], ['', undefined], ['', 'Typed alone']])
    expect(chatNames.mock.calls).toEqual([[['named', 'gone']]])
  })

  it('looks a chat up again only when it went on, or when Cursor was writing', () => {
    chatNames.mockReturnValue(null)
    expect(names(session('busy', ['Hi Hello'], cursor))).toEqual([['', undefined]])
    chatNames.mockReturnValue(new Map([['busy', 'First name']]))
    expect(names(session('busy', ['Hi Hello'], cursor))).toEqual([['First name', undefined]])
    chatNames.mockReturnValue(new Map([['busy', 'Second name']]))
    expect(names(session('busy', ['Hi Hello'], cursor))).toEqual([['First name', undefined]])
    expect(names(session('busy', ['Hi Hello'], { ...cursor, last: '2026-12-10T11:00:00.000Z' }))).toEqual([['Second name', undefined]])
  })
})
