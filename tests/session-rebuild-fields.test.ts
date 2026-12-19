import { describe, expect, it } from 'vitest'
import { readFileSync } from 'fs'
import { join } from 'path'
import ts from 'typescript'

import { filterProjectsByCall, filterProjectsByDateRange, filterProjectsByDays, mergeProjectSplits } from '../src/parser.js'
import type { ClassifiedTurn, ProjectSummary, SessionSummary, TokenUsage } from '../src/types.js'

const TYPES_SOURCE = readFileSync(join(__dirname, '..', 'src', 'types.ts'), 'utf8')

// Every field the type declares, read by the compiler, so a field added later
// is checked without anyone remembering to list it here.
function sessionSummaryFields(source: string): string[] {
  const file = ts.createSourceFile('types.ts', source, ts.ScriptTarget.Latest)
  const alias = file.statements.find((s): s is ts.TypeAliasDeclaration => ts.isTypeAliasDeclaration(s) && s.name.text === 'SessionSummary')
  if (!alias || !ts.isTypeLiteralNode(alias.type)) throw new Error('SessionSummary is not an object type in src/types.ts')
  return alias.type.members.map(m => m.name!.getText(file))
}

const USAGE: TokenUsage = { inputTokens: 10, outputTokens: 5, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, cachedInputTokens: 0, reasoningTokens: 0, webSearchRequests: 0 }
const TS = '2026-07-01T10:00:00.000Z'
const turn: ClassifiedTurn = {
  userMessage: 'go', timestamp: TS, sessionId: 's', category: 'coding', retries: 0, hasEdits: false,
  assistantCalls: [{
    provider: 'claude', model: 'claude-sonnet-4-5', usage: USAGE, costUSD: 1,
    tools: [], mcpTools: [], skills: [], subagentTypes: [], hasAgentSpawn: false, hasPlanMode: false,
    speed: 'standard', timestamp: TS, bashCommands: [], deduplicationKey: 'k1',
  }],
}

function fullSession(primary: boolean): SessionSummary {
  return {
    sessionId: 's', project: primary ? 'p' : 'q', workingDirectory: '/tmp/p', prAttributionSource: 'transcript',
    source: { id: 'c', label: 'Claude', path: '/c', kind: 'claude-config' },
    isSidechain: true, agentType: 'general-purpose', agentMetaPath: '/c/agent-x.meta.json', agentName: 'n', agentStartedAt: TS,
    parentSessionId: 'parent', agentId: 'x', agentSpawnLinks: { y: 'toolu_1' }, spawnPrSets: { toolu_1: ['https://github.com/o/r/pull/1'] },
    ambiguousSpawnAgentIds: ['z'], firstTimestamp: TS, lastTimestamp: TS, totalCostUSD: 1, totalSavingsUSD: 0, totalEstimatedCostUSD: 0,
    totalInputTokens: 10, totalOutputTokens: 5, totalReasoningTokens: 0, totalCacheReadTokens: 0, totalCacheWriteTokens: 0,
    apiCalls: 1, turns: [{ ...turn }], prLinks: ['https://github.com/o/r/pull/1'], prRefsAtRangeStart: ['https://github.com/o/r/pull/1'],
    title: 't', everHadBranch: true, projectSplit: { primaryProject: 'p', primaryProjectPath: '/tmp/p', primary },
    modelBreakdown: {}, toolBreakdown: {}, mcpBreakdown: {}, bashBreakdown: {},
    categoryBreakdown: {} as SessionSummary['categoryBreakdown'], skillBreakdown: {}, subagentBreakdown: {},
    mcpInventory: ['mcp__a__b'], lineage: { role: 'child', parentSessionId: 'parent', evidence: 'provider-recorded' },
    retained: { since: TS }, identity: { hash: 'h', label: 'Work' },
  }
}

const project = (name: string, session: SessionSummary): ProjectSummary =>
  ({ project: name, projectPath: `/tmp/${name}`, sessions: [session] }) as unknown as ProjectSummary

// Set only on a session the archive summed from day facts, which has no turns to rebuild from.
const TURNLESS_ONLY = ['archive']

describe('a rebuilt session keeps every field of the original', () => {
  const declared = sessionSummaryFields(TYPES_SOURCE)
  const fields = declared.filter(f => !TURNLESS_ONLY.includes(f))

  it('the fixture sets every field the type declares', () => {
    expect(fields.length).toBeGreaterThan(40)
    expect(declared).toEqual(expect.arrayContaining(TURNLESS_ONLY))
    expect(sessionSummaryFields(TYPES_SOURCE.replace(/\r?\n/g, '\r\n'))).toEqual(declared)
    expect(fields.filter(f => !(f in fullSession(true)))).toEqual([])
  })

  const rebuilds: Array<[string, () => SessionSummary, string[]]> = [
    ['date range', () => filterProjectsByDateRange([project('p', fullSession(true))], { start: new Date('2026-07-01T00:00:00Z'), end: new Date('2026-07-02T00:00:00Z') })[0]!.sessions[0]!, []],
    ['day selection', () => filterProjectsByDays([project('p', fullSession(true))], new Set(['2026-07-01']))[0]!.sessions[0]!, []],
    ['call filter', () => filterProjectsByCall([project('p', fullSession(true))], () => true)[0]!.sessions[0]!, []],
    // A rejoined session is one record again, so it is no longer a split.
    ['project split rejoin', () => mergeProjectSplits([project('p', fullSession(true)), project('q', fullSession(false))]).flatMap(p => p.sessions)[0]!, ['projectSplit']],
  ]

  it.each(rebuilds)('%s', (_name, rebuild, dropped) => {
    const rebuilt = rebuild()
    expect(fields.filter(f => !dropped.includes(f) && !(f in rebuilt))).toEqual([])
  })
})
