import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { emptyCache } from '../src/daily-cache.js'
import { closeDbWriter, database } from '../src/db/connection.js'
import { readProjects } from '../src/db/projects.js'
import { publishSnapshot } from '../src/db/refresh.js'
import { writeParsedProjects } from '../src/db-writer.js'
import { buildSessionSummary, summarizeProject } from '../src/parser.js'
import type { ClassifiedTurn, ParsedApiCall } from '../src/types.js'

let home: string
afterEach(() => {
  vi.restoreAllMocks()
  closeDbWriter()
  vi.unstubAllEnvs()
  rmSync(home, { recursive: true, force: true })
})

// Use distinct values in adjacent columns to detect swapped tuple positions.
// Include NUL-delimited keys, explicit zeroes, nested tool steps and a partial
// turn so the tests cover more than the displayed session totals.
const call: ParsedApiCall = {
  provider: 'amp',
  model: 'test-model',
  speed: 'fast',
  timestamp: '2026-09-21T00:00:00.123456Z',
  deduplicationKey: 'key\0with\0separators',
  costUSD: 0.125,
  costBasis: 'estimated',
  isEstimated: true,
  estimatedCostUSD: 0.03125,
  listCostUSD: 0.25,
  savingsUSD: 0,
  savingsBaselineModel: 'test-baseline',
  cacheCreationOneHourTokens: 7,
  usage: {
    inputTokens: 123,
    outputTokens: 45,
    reasoningTokens: 15,
    cacheCreationInputTokens: 20,
    cacheReadInputTokens: 21,
    cachedInputTokens: 22,
    webSearchRequests: 2,
  },
  tools: ['Bash', 'mcp__test__fetch', 'Read'],
  mcpTools: ['mcp__test__fetch'],
  skills: ['review'],
  subagentTypes: ['research', 'code'],
  bashCommands: ['git', 'echo'],
  toolSteps: [{ at: 1234, ms: 56, chars: 0, exitCode: 1, cause: 'non-zero exit' }, { ms: 0 }],
  toolSequence: [
    [{ tool: 'Bash', cwd: '/work', command: 'git status', commits: ['abcd123'], printed: ['123abcd'] }],
    [{ tool: 'Read', file: '/work/example' }, { tool: 'Bash', command: 'echo ok' }],
  ],
  hasAgentSpawn: true,
  hasPlanMode: false,
  requestCount: 3,
  locAdded: 4,
  locRemoved: 5,
  toolErrors: 6,
  interrupted: true,
  generationMs: 17.5,
  activeDurationMs: 8,
  activeGeneratedTokens: 9,
  toolWaitMs: 10,
  nanoAiu: 11,
  billing: 'metered',
  effort: 'high',
  route: 'bedrock',
  helperRun: 'child',
  usageRecord: 'parent:1:use-1',
  cwd: '/work',
}

it.each(['native', 'named'])('preserves call and tool fields with %s SQLite rows', async mode => {
  home = mkdtempSync(join(tmpdir(), 'db-project-hydration-'))
  vi.stubEnv('HOME', home)
  vi.stubEnv('CODEBURN_CACHE_DIR', join(home, 'cache'))
  vi.stubEnv('CODEBURN_DB_PATH', join(home, 'usage.sqlite'))
  const timestamp = '2026-09-20T23:59:59.999Z'
  const first = { ...call, timestamp, deduplicationKey: 'previous', costUSD: 0.5 }
  const turn: ClassifiedTurn = {
    sessionId: 'spanning',
    category: 'coding',
    hasEdits: true,
    retries: 1,
    userMessage: 'test',
    timestamp,
    assistantCalls: [first, call],
  }
  const session = buildSessionSummary(turn.sessionId, 'work', [turn])
  const projects = [summarizeProject('work', '/work', [session])]
  await writeParsedProjects(projects, { allTime: true, walked: ['amp'], failed: [], sections: {}, discovered: [] }, true)
  const db = database()
  publishSnapshot(db, projects, emptyCache())
  if (mode === 'named') {
    // Simulate the minimum supported runtime (Node 22.15) on current Node.
    const prepare = db.prepare.bind(db)
    vi.spyOn(db, 'prepare').mockImplementation(sql => Object.defineProperty(prepare(sql), 'setReturnArrays', { value: undefined }))
  }
  const all = readProjects(db, undefined, 'amp')[0]!.sessions[0]!
  expect(all.turns).toEqual([turn])
  const instant = new Date(call.timestamp)
  const scoped = readProjects(db, { start: instant, end: instant }, 'amp')[0]!.sessions[0]!
  expect(scoped.turns).toEqual([{ ...turn, timestamp: call.timestamp, assistantCalls: [call] }])
  expect(scoped.totalCostUSD).toBe(call.costUSD)

  const updated = { ...turn, assistantCalls: [first, { ...call, costUSD: 1.5 }] }
  const changed = [summarizeProject('work', '/work', [buildSessionSummary(turn.sessionId, 'work', [updated])])]
  await writeParsedProjects(changed, { allTime: true, walked: ['amp'], failed: [], sections: {}, discovered: [] }, true)
  publishSnapshot(db, changed, emptyCache())
  expect(readProjects(db, undefined, 'amp')[0]!.sessions[0]!.turns).toEqual([updated])
})
