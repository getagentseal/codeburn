// Logs with a field gone or written in another way. The database must give the numbers the log reader gives.
import { appendFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { emptyCache } from '../src/daily-cache.js'
import { closeDbWriter, database, openReadDatabase } from '../src/db/connection.js'
import { fastPlans } from '../src/db/fast/plans.js'
import { readProjects } from '../src/db/projects.js'
import { refreshUsageDatabase } from '../src/db/refresh.js'
import { setAsideSessions } from '../src/db-writer.js'
import { clearSessionCache, parseAllSessions } from '../src/parser.js'
import { clearLoadCacheMemo } from '../src/session-cache.js'
import { report } from './db-provider-roundtrip.js'
import { jsonl, write } from './fixtures/served/index.js'

let home: string

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'db-odd-logs-'))
  const env = {
    HOME: home, USERPROFILE: home, CODEBURN_CACHE_DIR: join(home, 'cache'), CODEBURN_DB_PATH: join(home, 'usage.sqlite'),
    CLAUDE_CONFIG_DIR: join(home, '.claude'), CODEBURN_DESKTOP_SESSIONS_DIR: join(home, 'desktop'), CODEBURN_ARCHIVE: 'off',
    CODEBURN_PRICING_SNAPSHOT_ONLY: '1', TZ: 'UTC',
  }
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v)
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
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

type Line = Record<string, unknown>
const folder = () => join(home, '.claude', 'projects', '-work-app')
/// A new file each time: the reader takes one that only grew for the same log with lines added.
function log(id: string, lines: Line[]) {
  rmSync(join(folder(), `${id}.jsonl`), { force: true })
  write(join(folder(), `${id}.jsonl`), jsonl(...lines))
}
const ask = (session: string, timestamp: unknown, text = 'fix the failing test'): Line =>
  ({ type: 'user', sessionId: session, cwd: '/work/app', timestamp, message: { role: 'user', content: text } })
const answer = (session: string, timestamp: unknown, id: string | undefined, output: number): Line =>
  ({ type: 'assistant', sessionId: session, cwd: '/work/app', timestamp, message: {
    id, type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [{ type: 'text', text: 'done' }],
    usage: { input_tokens: 1000, output_tokens: output, cache_read_input_tokens: 5000 },
  } })

const day = (from: string, to = from) => ({ start: new Date(`${from}T00:00:00`), end: new Date(`${to}T23:59:59.999`) })
const RANGES = [day('2026-04-01', '2026-09-22'), day('2026-09-19'), day('2026-09-20'), day('2026-09-21')]
const plain = (value: unknown) => JSON.parse(JSON.stringify(value))

/// Every range from the database against the same range from the logs. Returns the calls of the longest range.
async function expectReaderNumbers(): Promise<number> {
  await refreshUsageDatabase()
  const path = process.env.CODEBURN_DB_PATH!
  const db = openReadDatabase(path)
  delete process.env.CODEBURN_DB_PATH
  try {
    const calls: number[] = []
    for (const range of RANGES) {
      clearSessionCache()
      const read = await parseAllSessions(range, 'claude', { includeAggregateOnly: true })
      expect(plain(report(readProjects(db, range, 'claude', true), emptyCache()))).toEqual(plain(report(read, emptyCache())))
      calls.push(read.reduce((sum, project) => sum + project.totalApiCalls, 0))
    }
    return calls[0]!
  } finally {
    process.env.CODEBURN_DB_PATH = path
    db.close()
  }
}
const aside = () => [...setAsideSessions(database()).keys()].map(key => key.split('\0')[1])

it('leaves out a call without a readable time and keeps the rest of its session', async () => {
  log('mixed', [
    ask('mixed', '2026-09-20T10:00:00Z'), answer('mixed', '', 'a', 100), answer('mixed', '2026-09-20T10:02:00Z', 'b', 200),
    ask('mixed', '2026-09-21T10:00:00Z', 'add the export command'), answer('mixed', 'no time', 'c', 300),
    ask('mixed', '2026-09-21T11:00:00Z', 'explain the reader'), answer('mixed', '2026-09-21T11:01:00Z', 'd', 400),
  ])
  log('sound', [ask('sound', '2026-09-19T10:00:00Z'), answer('sound', '2026-09-19T10:01:00Z', 'e', 500)])
  expect(await expectReaderNumbers()).toBe(3)
  expect(aside()).toEqual([])
})

it('publishes when no log has a readable time, and refuses a pass in which stored sessions lost theirs', async () => {
  const sessions = Array.from({ length: 24 }, (_, n) => `session-${n + 10}`)
  for (const id of sessions) log(id, [ask(id, ''), answer(id, '', id, 100)])
  expect(await expectReaderNumbers()).toBe(0)
  expect(aside().sort()).toEqual(sessions)

  for (const id of sessions) log(id, [ask(id, '2026-09-20T10:00:00Z'), answer(id, '2026-09-20T10:01:00Z', id, 100)])
  restart()
  expect(await expectReaderNumbers()).toBe(24)
  for (const id of sessions) log(id, [ask(id, ''), answer(id, '', id, 100), answer(id, '', id + '-b', 100)])
  restart()
  await expect(refreshUsageDatabase()).rejects.toThrow(/21 of 24 claude sessions were refused in one pass/)
  expect(database().prepare('SELECT count(*) AS n FROM calls').get()?.n).toBe(24)
})

it('stores every call of a log without request ids, two of the same millisecond as well', async () => {
  log('no-ids', [
    ask('no-ids', '2026-09-20T10:00:00Z'), answer('no-ids', '2026-09-20T10:01:00Z', undefined, 100), answer('no-ids', '2026-09-20T10:01:00Z', undefined, 200),
    ask('no-ids', '2026-09-21T10:00:00Z', 'add the export command'), answer('no-ids', '2026-09-21T10:01:00Z', undefined, 300),
  ])
  expect(await expectReaderNumbers()).toBe(3)
  // A line added to the log leaves the stored rows of the turns before it alone.
  const rows = () => database().prepare('SELECT id, output_tokens FROM calls ORDER BY id').all()
  const before = rows()
  appendFileSync(join(folder(), 'no-ids.jsonl'), jsonl(ask('no-ids', '2026-09-21T11:00:00Z', 'explain the reader'),
    answer('no-ids', '2026-09-21T10:01:00Z', undefined, 400), answer('no-ids', '2026-09-20T10:01:00Z', undefined, 500)))
  restart()
  expect(await expectReaderNumbers()).toBe(5)
  expect(rows().slice(0, 2)).toEqual(before.slice(0, 2))
  expect(aside()).toEqual([])
})

it('reads times written as numbers', async () => {
  const at = (iso: string) => Date.parse(iso)
  log('numbers', [ask('numbers', at('2026-09-20T10:00:00Z')), answer('numbers', at('2026-09-20T10:01:00Z'), 'a', 100)])
  await refreshUsageDatabase()
  const row = database().prepare(`SELECT c.ts, c.day, t.ts AS turn_ts, s.first_ts, s.last_ts FROM calls c JOIN turns t ON t.id = c.turn_id
    JOIN sessions s ON s.id = c.session_id`).get()
  expect(row).toEqual({ ts: at('2026-09-20T10:01:00Z'), day: 20260920, turn_ts: at('2026-09-20T10:00:00Z'),
    first_ts: at('2026-09-20T10:01:00Z'), last_ts: at('2026-09-20T10:01:00Z') })
  expect(readProjects(database(), day('2026-09-20'), 'claude', true).flatMap(project => project.sessions)).toHaveLength(1)
})

/// The log of a sub-agent beside the log of its parent.
function agentLog(parent: string, lines: Line[], meta?: Line) {
  const file = join(folder(), parent, 'subagents', 'agent-a1')
  write(file + '.jsonl', jsonl(...lines.map(line => ({ ...line, sessionId: parent, agentId: 'a1', isSidechain: true }))))
  if (meta) write(file + '.meta.json', JSON.stringify(meta))
}

it('keeps the agent type of each copy of a sub-agent log', async () => {
  const work = [ask('', '2026-09-20T10:00:30Z', 'look around'), answer('', '2026-09-20T10:01:00Z', 'a', 100)]
  log('parent', [ask('parent', '2026-09-20T10:00:00Z'), answer('parent', '2026-09-20T10:05:00Z', 'p', 100)])
  log('resumed', [ask('resumed', '2026-09-21T10:00:00Z'), answer('resumed', '2026-09-21T10:05:00Z', 'r', 100)])
  agentLog('parent', work, { agentType: 'Explore', description: 'look around' })
  agentLog('resumed', [...work, ask('', '2026-09-21T10:01:00Z', 'go on'), answer('', '2026-09-21T10:02:00Z', 'b', 200)])
  expect(await expectReaderNumbers()).toBe(4)
  const agents = () => database().prepare('SELECT day, agent, sum(calls) AS calls FROM day_totals GROUP BY day, agent ORDER BY day, agent').all()
  expect(agents()).toEqual([
    { day: 20260920, agent: '', calls: 1 }, { day: 20260920, agent: 'Explore', calls: 1 }, { day: 20260921, agent: '', calls: 2 },
  ])
  // The type of the copy comes later: only the sums of its days change.
  rmSync(join(folder(), 'resumed', 'subagents', 'agent-a1.jsonl'))
  agentLog('resumed', [...work, ask('', '2026-09-21T10:01:00Z', 'go on'), answer('', '2026-09-21T10:02:00Z', 'b', 200)], { agentType: 'Plan', description: 'go on' })
  restart()
  expect(await expectReaderNumbers()).toBe(4)
  expect(agents()).toEqual([
    { day: 20260920, agent: '', calls: 1 }, { day: 20260920, agent: 'Explore', calls: 1 },
    { day: 20260921, agent: '', calls: 1 }, { day: 20260921, agent: 'Plan', calls: 1 },
  ])
})

it('answers the plans for a tool nothing is stored of', async () => {
  log('one', [ask('one', '2026-09-20T10:00:00Z'), answer('one', '2026-09-20T10:01:00Z', 'a', 100)])
  await refreshUsageDatabase()
  const none = { cost: 0, savings: 0, calls: 0 }
  expect(fastPlans(database(), { provider: 'cursor' }, [])).toEqual({ currency: 'USD', today: none, month: none })
  expect(fastPlans(database(), { provider: 'claude' }, [])!.month.calls).toBe(1)
  expect(fastPlans(database(), { provider: 'grok' }, [])).toEqual({ currency: 'USD', today: none, month: none })
})

/// Every range from the database against the old way, which keeps a cache of its own from one update to the next.
async function expectOldWay(): Promise<Record<string, number>> {
  restart()
  await refreshUsageDatabase()
  const { CODEBURN_CACHE_DIR: cache, CODEBURN_DB_PATH: path } = process.env
  const db = openReadDatabase(path!)
  vi.stubEnv('CODEBURN_CACHE_DIR', join(home, 'old-way'))
  vi.stubEnv('CODEBURN_DB_PATH', undefined)
  try {
    clearLoadCacheMemo()
    for (const range of [undefined, ...RANGES]) {
      clearSessionCache()
      const read = await parseAllSessions(range, 'claude', { includeAggregateOnly: true })
      expect(plain(report(readProjects(db, range, 'claude', true), emptyCache()))).toEqual(plain(report(read, emptyCache())))
    }
  } finally {
    vi.stubEnv('CODEBURN_CACHE_DIR', cache)
    vi.stubEnv('CODEBURN_DB_PATH', path)
    db.close()
  }
  return Object.fromEntries(database().prepare(`SELECT s.native_id AS id, count(*) AS n FROM calls c JOIN sessions s ON s.id = c.session_id
    WHERE c.counted = 1 GROUP BY s.id ORDER BY 1`).all().map(row => [String(row['id']), Number(row['n'])]))
}
const grow = (id: string, ...lines: Line[]) => appendFileSync(join(folder(), `${id}.jsonl`), jsonl(...lines))
/// A tool call without a name stops the parse of the whole log.
const broken = (session: string, timestamp: string): Line => {
  const line = answer(session, timestamp, 'broken', 1)
  Object.assign(line['message'] as Line, { content: [{ type: 'tool_use', id: 't' }] })
  return line
}

it.each(['grows', 'is rewritten'])('keeps what a log had when it can no longer be parsed, also while another log %s', async change => {
  const good = [ask('good', '2026-09-20T11:00:00Z'), answer('good', '2026-09-20T11:01:00Z', 'b', 200)]
  const fork = (line: Line): Line => ({ ...line, sessionId: 'bad', forkedFrom: { sessionId: 'good', messageUuid: 'b' } })
  log('bad', [...good.map(fork), ask('bad', '2026-09-20T12:00:00Z'), answer('bad', '2026-09-20T12:01:00Z', 'a', 100)])
  log('good', good)
  expect(await expectOldWay()).toEqual({ bad: 1, good: 1 })
  grow('bad', broken('bad', '2026-09-21T10:01:00Z'))
  if (change === 'grows') grow('good', ask('good', '2026-09-21T11:00:00Z'), answer('good', '2026-09-21T11:01:00Z', 'c', 300))
  else log('good', [...good.slice(0, 1), answer('good', '2026-09-20T11:01:00Z', 'c', 300)])
  expect(await expectOldWay()).toEqual({ bad: 1, good: change === 'grows' ? 2 : 1 })
  // Another log changes while the bad one stays as it is.
  log('good', [...good.slice(0, 1), answer('good', '2026-09-20T11:01:00Z', 'd', 400)])
  expect(await expectOldWay()).toEqual({ bad: 1, good: 1 })
  // The line is gone: the log is read as any other.
  log('bad', [ask('bad', '2026-09-20T10:00:00Z'), answer('bad', '2026-09-20T10:01:00Z', 'a', 100), answer('bad', '2026-09-20T10:02:00Z', 'e', 500)])
  expect(await expectOldWay()).toEqual({ bad: 2, good: 1 })
})

/// Claude Code saves what a session used so far by model. What no message accounts for is a background call.
const savedTotal = (session: string, models: Record<string, [input: number, output: number, cacheRead?: number]>): Line => ({
  type: 'cost-state', sessionId: session, startTime: 1,
  modelUsage: Object.fromEntries(Object.entries(models).map(([model, [inputTokens, outputTokens, cacheReadInputTokens]]) =>
    [model, { inputTokens, outputTokens, cacheReadInputTokens }])),
})

it('stores a session of which only background calls are left, and its days', async () => {
  const work = (session: string, output: number) => [ask(session, '2026-09-20T10:00:00Z'), answer(session, '2026-09-20T10:01:00Z', 'a', output)]
  log('older', [...work('older', 100), savedTotal('older', { 'claude-sonnet-4-5': [1000, 100, 5000], 'claude-haiku-4-5': [900, 9] })])
  expect(await expectOldWay()).toEqual({ older: 2 })
  // A second log holds the message with more output, so it counts there.
  log('newer', work('newer', 110))
  expect(await expectOldWay()).toEqual({ newer: 1, older: 1 })
  // The stored sums have the cost and no request.
  expect(database().prepare('SELECT s.native_id AS id, sum(d.calls) AS calls, sum(d.cost_usd) > 0 AS cost FROM session_day d JOIN sessions s ON s.id = d.session_id GROUP BY 1').all()
    .map(row => ({ ...row }))).toEqual([{ id: 'newer', calls: 1, cost: 1 }, { id: 'older', calls: 0, cost: 1 }])
  // It goes on with a message of its own.
  grow('older', ask('older', '2026-09-21T10:00:00Z', 'go on'), answer('older', '2026-09-21T10:01:00Z', 'b', 200))
  expect(await expectOldWay()).toEqual({ newer: 1, older: 2 })
})

it('files a reply under its prompt when the last update saw the reply half written', async () => {
  log('half', [ask('half', '2026-09-20T10:00:00Z'), answer('half', '2026-09-20T10:01:00Z', 'a', 100), ask('half', '2026-09-21T10:00:00Z', 'add the export command')])
  const next = jsonl(answer('half', '2026-09-21T10:01:00Z', 'b', 200))
  const file = join(folder(), 'half.jsonl')
  appendFileSync(file, next.slice(0, 80))
  expect(await expectOldWay()).toEqual({ half: 1 })
  appendFileSync(file, next.slice(80))
  expect(await expectOldWay()).toEqual({ half: 2 })
  expect(database().prepare('SELECT user_message AS text, calls FROM turns ORDER BY ordinal').all().map(row => ({ ...row })))
    .toEqual([{ text: 'fix the failing test', calls: 1 }, { text: 'add the export command', calls: 1 }])
})
