// A tool can write a value this build does not know. The session is stored with the value as written, the value is
// counted once, and the reports equal the ones made without a database.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { emptyCache } from '../src/daily-cache.js'
import { closeDbWriter, database } from '../src/db/connection.js'
import { refreshUsageDatabase } from '../src/db/refresh.js'
import { previewReport } from '../src/db/snapshot.js'
import { setAsideSessions, unknownValues } from '../src/db-writer.js'
import { clearSessionCache, parseAllSessions } from '../src/parser.js'
import { report } from './db-provider-roundtrip.js'
import { jsonl, write } from './fixtures/served/index.js'

let home: string

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'db-unknown-values-'))
  const env = {
    HOME: home, CODEBURN_CACHE_DIR: join(home, 'cache'), CODEBURN_DB_PATH: join(home, 'usage.sqlite'),
    CLAUDE_CONFIG_DIR: join(home, '.claude'), CODEBURN_PRICING_SNAPSHOT_ONLY: '1',
  }
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v)
  clearSessionCache()
})

afterEach(() => {
  clearSessionCache()
  closeDbWriter()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  rmSync(home, { recursive: true, force: true })
})

const MODEL = 'claude-sonnet-4-5'

/// One Claude session of two calls, the second one at the given speed.
function claude(id: string, speed = 'standard', ...more: unknown[]) {
  const entry = (type: string, minute: number, message: unknown) =>
    ({ type, sessionId: id, cwd: '/work/app', timestamp: `2026-09-20T10:0${minute}:00Z`, message })
  const call = (name: string, minute: number, usage: Record<string, unknown>) => entry('assistant', minute, {
    id: `${id}-${name}`, role: 'assistant', type: 'message', model: MODEL, content: [{ type: 'text', text: 'done' }],
    usage: { input_tokens: 1000, output_tokens: 200, ...usage },
  })
  write(join(home, '.claude', 'projects', '-work-app', `${id}.jsonl`), jsonl(
    entry('user', 0, { role: 'user', content: 'hello' }), call('a', 1, {}), call('b', 2, { speed }), ...more,
  ))
}

async function update() {
  clearSessionCache()
  return refreshUsageDatabase()
}

/// The report of the stored rows, after comparing it with the one the logs give without a database.
async function sameAsWithout() {
  const now = async () => JSON.parse(JSON.stringify(report(await parseAllSessions(undefined, 'claude'), emptyCache()))) as ReturnType<typeof report>
  const stored = await previewReport(now)
  vi.stubEnv('CODEBURN_DB_PATH', undefined)
  vi.stubEnv('CODEBURN_CACHE_DIR', join(home, 'plain'))
  clearSessionCache()
  const plain = await now()
  vi.stubEnv('CODEBURN_DB_PATH', join(home, 'usage.sqlite'))
  vi.stubEnv('CODEBURN_CACHE_DIR', join(home, 'cache'))
  clearSessionCache()
  expect(stored).toEqual(plain)
  return stored
}

const speeds = () => database().prepare(`SELECT s.native_id AS id, c.speed FROM calls c JOIN sessions s ON s.id = c.session_id ORDER BY s.native_id, c.ts`)
  .all().map(row => `${row.id} ${row.speed}`)
const count = (table: string) => database().prepare(`SELECT count(*) AS n FROM ${table}`).get()!.n

it('stores a session that gets an unknown speed, counts the value once and forgets it with the value', async () => {
  claude('good')
  claude('s1')
  await update()
  expect(unknownValues(database())).toEqual([])

  claude('s1', 'warp')
  expect(await update()).not.toHaveProperty('setAside')
  expect(speeds()).toEqual(['good standard', 'good standard', 's1 standard', 's1 warp'])
  const warp = [{ tool: 'claude', column: 'calls.speed', value: 'warp', rows: 1 }]
  expect(unknownValues(database())).toEqual(warp)
  await update()
  expect(unknownValues(database())).toEqual(warp)
  expect((await sameAsWithout()).period).toMatchObject({ calls: 4 })

  claude('s1', 'fast')
  await update()
  expect(speeds()).toContain('s1 fast')
  expect(unknownValues(database())).toEqual([])
})

it('goes on naming the value of a session that is refused later, as its rows are kept', async () => {
  claude('good')
  claude('s1', 'warp')
  await update()
  expect(unknownValues(database())).toHaveLength(1)
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
  claude('s1', 'warp', {
    type: 'assistant', sessionId: 's1', cwd: '/work/app', timestamp: '2026-09-20T10:03:00Z',
    message: { id: 's1-c', role: 'assistant', type: 'message', model: MODEL, content: [], usage: { input_tokens: 1, output_tokens: 1, server_tool_use: { web_search_requests: 0.5 } } },
  })
  expect(await update()).toMatchObject({ setAside: 1 })
  expect(unknownValues(database())).toHaveLength(1)
  claude('s1')
  expect(await update()).not.toHaveProperty('setAside')
  expect(unknownValues(database())).toEqual([])
})

it('updates when most stored sessions get an unknown speed', async () => {
  for (let i = 0; i < 24; i++) claude(`s${i}`)
  await update()
  for (let i = 0; i < 22; i++) claude(`s${i}`, 'warp')
  claude('new')
  await update()
  expect(count('sessions')).toBe(25)
  expect(setAsideSessions(database()).size).toBe(0)
  expect(unknownValues(database())).toEqual([{ tool: 'claude', column: 'calls.speed', value: 'warp', rows: 22 }])
  await sameAsWithout()
})

it('fills an empty database when most sessions hold an unknown speed', async () => {
  for (let i = 0; i < 24; i++) claude(`s${i}`, 'warp')
  claude('good')
  await update()
  expect(count('sessions')).toBe(25)
  expect(setAsideSessions(database()).size).toBe(0)
  await sameAsWithout()
})

it('stores a turn of background calls as a kind of work it knows', async () => {
  claude('s1', 'standard', { type: 'cost-state', sessionId: 's1', totalCostUSD: 1, startTime: Date.parse('2026-09-20T09:59:59Z'), modelUsage: {
    [MODEL]: { inputTokens: 2000, outputTokens: 400 }, 'claude-haiku-4-5-20251001': { inputTokens: 50000, outputTokens: 9000 },
  } })
  await update()
  expect(database().prepare("SELECT calls, cost_usd > 0 AS paid FROM turns WHERE category = 'background'").all()).toEqual([{ calls: 1, paid: 1 }])
  expect(unknownValues(database())).toEqual([])
  await sameAsWithout()
})
