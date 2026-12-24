// A forked session starts with the calls of the session it came from. A tool that gives every copy a key of its own
// tells copies apart by what else they share. Each call counts once, in the session that made it, also when the log
// of that session is gone.
import { appendFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { emptyCache } from '../src/daily-cache.js'
import { closeDbWriter, database } from '../src/db/connection.js'
import { readProjects } from '../src/db/projects.js'
import { refreshUsageDatabase } from '../src/db/refresh.js'
import { clearSessionCache, parseAllSessions } from '../src/parser.js'
import { copilotCreditSpend } from '../src/plan-usage.js'
import { createOmpProvider, createPiProvider, omp, pi } from '../src/providers/pi.js'
import { clearLoadCacheMemo } from '../src/session-cache.js'
import { report } from './db-provider-roundtrip.js'
import { jsonl, write } from './fixtures/served/index.js'

let home: string

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'db-copied-'))
  const env = {
    HOME: home, USERPROFILE: home, CODEBURN_CACHE_DIR: join(home, 'cache'), CODEBURN_DB_PATH: join(home, 'usage.sqlite'),
    CODEBURN_ARCHIVE: 'off', CODEBURN_PRICING_SNAPSHOT_ONLY: '1', TZ: 'UTC',
    CODEBURN_COPILOT_SESSION_STATE_DIR: join(home, 'copilot'), CODEBURN_COPILOT_SESSION_STORE_DB: join(home, 'none.db'),
    CODEBURN_COPILOT_DISABLE_OTEL: '1', CODEBURN_COPILOT_WS_STORAGE_DIR: join(home, 'none'),
    CODEBURN_COPILOT_GLOBAL_STORAGE_DIR: join(home, 'none'), CODEBURN_COPILOT_JETBRAINS_DIR: join(home, 'none'),
  }
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v)
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-09-22T13:00:00Z') })
  restart()
})

afterEach(() => {
  restart()
  vi.restoreAllMocks()
  vi.useRealTimers()
  vi.unstubAllEnvs()
  rmSync(home, { recursive: true, force: true })
})

function restart() {
  clearSessionCache()
  clearLoadCacheMemo()
  closeDbWriter()
}

const plain = (value: unknown) => JSON.parse(JSON.stringify(value))
/// The calls the database counts, by session, after an update that runs as a new process would.
async function update() {
  restart()
  await refreshUsageDatabase()
  return counted()
}
const counted = () => Object.fromEntries(database().prepare(`SELECT s.native_id AS id, count(*) AS n FROM calls c JOIN sessions s ON s.id = c.session_id
  WHERE c.counted = 1 GROUP BY s.id ORDER BY 1`).all().map(row => [row['id'], row['n']]))
const stored = (tool: string) => plain(report(readProjects(database(), undefined, tool, true), emptyCache()))
/// What a report says from a first read of the logs, without a usage database.
async function firstRead(tool: string) {
  const { CODEBURN_CACHE_DIR: cache, CODEBURN_DB_PATH: path } = process.env
  vi.stubEnv('CODEBURN_CACHE_DIR', mkdtempSync(join(home, 'first-')))
  vi.stubEnv('CODEBURN_DB_PATH', undefined)
  clearSessionCache()
  clearLoadCacheMemo()
  try {
    return plain(report(await parseAllSessions(undefined, tool, { includeAggregateOnly: true }), emptyCache()))
  } finally {
    vi.stubEnv('CODEBURN_CACHE_DIR', cache)
    vi.stubEnv('CODEBURN_DB_PATH', path)
    clearSessionCache()
    clearLoadCacheMemo()
  }
}

const say = (id: string, minute: number, output = 50) => [
  { type: 'message', id: `${id}-u`, timestamp: `2026-09-20T10:0${minute}:00Z`, message: { role: 'user', content: `task ${id}` } },
  { type: 'message', id, timestamp: `2026-09-20T10:0${minute}:30Z`, message: { role: 'assistant', model: 'claude-sonnet-4-5', content: [], usage: { input: 100, output, cacheRead: 0, cacheWrite: 0 } } },
]

it.each(['pi', 'omp'])('%s: counts a copied call once after the first session is deleted', async tool => {
  const folder = join(home, tool, '--work-app--')
  // The registry takes the folders when it is loaded.
  vi.spyOn(tool === 'pi' ? pi : omp, 'discoverSessions').mockImplementation(() => (tool === 'pi' ? createPiProvider : createOmpProvider)(join(home, tool)).discoverSessions())
  const file = (id: string) => join(folder, `2026-09-20T10-00-00_${id}.jsonl`)
  const session = (id: string, minute: number, parent?: string) =>
    ({ type: 'session', id, timestamp: `2026-09-20T10:0${minute}:00Z`, cwd: '/work/app', ...(parent ? { parentSession: tool === 'pi' ? file(parent) : parent } : {}) })
  const first = [...say('e1', 1), ...say('e2', 2)]
  write(file('first'), jsonl(session('first', 0), ...first))
  write(file('fork'), jsonl(session('fork', 3, 'first'), ...first, ...say('f1', 4)))
  expect(await update()).toEqual({ first: 2, fork: 1 })
  expect(stored(tool)).toEqual(await firstRead(tool))

  // The fork holds the only log of the two calls now. They stay where they were counted.
  const before = stored(tool)
  rmSync(file('first'))
  // A report of one day sees it first.
  restart()
  await parseAllSessions({ start: new Date('2026-09-20T00:00:00'), end: new Date('2026-09-20T23:59:59.999') }, tool)
  expect(counted()).toEqual({ first: 2, fork: 1 })
  expect(await update()).toEqual({ first: 2, fork: 1 })
  expect(stored(tool)).toEqual(before)
  appendFileSync(file('fork'), jsonl(...say('f2', 5)))
  // A second fork of the deleted session, with nothing of its own yet.
  write(file('second'), jsonl(session('second', 6, 'first'), ...first))
  // Another session with an entry of the same id, which is unique within one session alone.
  write(file('other'), jsonl(session('other', 7), ...say('e1', 8)))
  expect(await update()).toEqual({ first: 2, fork: 2, other: 1 })

  // The log is back, as it was and then with another call. Only the forks have the two old ones now.
  write(file('first'), jsonl(session('first', 0), ...first))
  expect(await update()).toEqual({ first: 2, fork: 2, other: 1 })
  expect(stored(tool)).toEqual(await firstRead(tool))
  rmSync(file('first'))
  expect(await update()).toEqual({ first: 2, fork: 2, other: 1 })
  write(file('first'), jsonl(session('first', 0), ...say('e9', 9)))
  expect(await update()).toEqual({ first: 1, fork: 4, other: 1 })
  expect(stored(tool)).toEqual(await firstRead(tool))
})

/// A Copilot CLI session: every call has its message and its usage record, which names the session that made it.
const copilot = (id: string, minute: number, calls: Array<[source: string, n: number]>) => {
  const at = (n: number, second = 0) => `2026-09-20T10:${String(n).padStart(2, '0')}:${String(second).padStart(2, '0')}Z`
  return jsonl(
    { type: 'session.start', timestamp: at(minute), id: `start-${id}`, data: { sessionId: id, selectedModel: 'claude-sonnet-4-5', context: { cwd: '/work/app' } } },
    ...calls.flatMap(([source, n]) => [
      { type: 'user.message', timestamp: at(n), id: `${source}-u${n}`, data: { content: `task ${n}`, interactionId: `${source}-i${n}` } },
      { type: 'session.usage_record', timestamp: at(n, 10), id: `${source}-r${n}`, data: { usage: { model: 'claude-sonnet-4-5', inputTokens: 1000 * n, outputTokens: 10 * n,
        cacheReadTokens: 0, cacheWriteTokens: 0, apiCallId: `${source}-a${n}`, copilotUsage: { totalNanoAiu: 1e9 * n }, accounting: { sourceSessionId: source, sequence: n, usageId: `use-${n}` } } } },
      { type: 'assistant.message', timestamp: at(n, 11), id: `${source}-m${n}`, data: { messageId: `${source}-m${n}`, apiCallId: `${source}-a${n}`, interactionId: `${source}-i${n}`,
        model: 'claude-sonnet-4-5', content: 'x', outputTokens: 10 * n, toolRequests: [] } },
    ]),
  )
}

it('copilot: counts a recorded call once after the reader forgot the deleted first session', async () => {
  const file = (id: string) => join(home, 'copilot', id, 'events.jsonl')
  write(file('first'), copilot('first', 0, [['first', 1], ['first', 2]]))
  write(file('fork'), copilot('fork', 3, [['first', 1], ['first', 2], ['fork', 4]]))
  expect(await update()).toEqual({ first: 2, fork: 1 })
  expect(stored('copilot')).toEqual(await firstRead('copilot'))
  // Each recorded call has its own bill.
  const credits = () => copilotCreditSpend(readProjects(database(), undefined, 'copilot', true)).spentCredits
  expect(credits()).toBe(7)
  rmSync(join(home, 'copilot', 'first'), { recursive: true })
  expect(await update()).toEqual({ first: 2, fork: 1 })
  const before = stored('copilot')
  // The reader keeps what a deleted session used for 90 days.
  vi.setSystemTime(new Date('2027-01-10T13:00:00Z'))
  expect(await update()).toEqual({ first: 2, fork: 1 })
  expect(stored('copilot')).toEqual(before)
  expect(credits()).toBe(7)
})
