// Logs in a state that comes up rarely: copies without ids, a backup put back, a session refused in the middle of an
// update, times and numbers no tool should write. No update may stop, and the database gives what the old way gives.
import { appendFileSync, mkdtempSync, readFileSync, rmSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { emptyCache } from '../src/daily-cache.js'
import { closeDbWriter, database } from '../src/db/connection.js'
import { readProjects } from '../src/db/projects.js'
import { refreshUsageDatabase } from '../src/db/refresh.js'
import { fillStore, loadStoreNames } from '../src/db/store.js'
import { setAsideSessions } from '../src/db-writer.js'
import { setPriceOverrides } from '../src/models.js'
import { clearSessionCache, parseAllSessions } from '../src/parser.js'
import { createGrokProvider, grok } from '../src/providers/grok.js'
import { clearLoadCacheMemo } from '../src/session-cache.js'
import { forgetInputs } from './db-forget-inputs.js'
import { report } from './db-provider-roundtrip.js'
import { jsonl, write } from './fixtures/served/index.js'

let home: string

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'db-rare-logs-'))
  const env = {
    HOME: home, USERPROFILE: home, CODEBURN_CACHE_DIR: join(home, 'cache'), CODEBURN_DB_PATH: join(home, 'usage.sqlite'),
    CLAUDE_CONFIG_DIR: join(home, '.claude'), CODEBURN_DESKTOP_SESSIONS_DIR: join(home, 'desktop'),
    CODEBURN_ARCHIVE: 'off', CODEBURN_PRICING_SNAPSHOT_ONLY: '1', TZ: 'UTC',
  }
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v)
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-09-22T13:00:00Z') })
  restart()
})

afterEach(() => {
  setPriceOverrides({})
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
/** Every update runs as a new process would. */
async function update() {
  restart()
  return refreshUsageDatabase()
}

const all = (sql: string) => database().prepare(sql).all() as Array<Record<string, unknown>>
/** The requests each session counts, and the same added up from the day totals. */
function counted() {
  const sessions = Object.fromEntries(all(`SELECT s.native_id AS id, sum(c.counted) AS n FROM calls c JOIN sessions s ON s.id = c.session_id
    GROUP BY s.id HAVING n > 0 ORDER BY 1`).map(row => [String(row['id']), Number(row['n'])]))
  expect(Number(all('SELECT sum(calls) AS n FROM day_totals')[0]!['n'])).toBe(Object.values(sessions).reduce((sum, n) => sum + n, 0))
  expect(all('PRAGMA foreign_key_check')).toEqual([])
  return sessions
}
const plain = (value: unknown) => JSON.parse(JSON.stringify(value))
const inDatabase = (tool = 'all') => plain(report(readProjects(database(), undefined, tool, true), emptyCache()))

/** The same from the logs. It keeps a cache of its own from one update to the next, as a real install does. */
async function oldWay(tool = 'all') {
  const { CODEBURN_CACHE_DIR: cache, CODEBURN_DB_PATH: path } = process.env
  vi.stubEnv('CODEBURN_CACHE_DIR', join(home, 'old-way'))
  vi.stubEnv('CODEBURN_DB_PATH', undefined)
  clearSessionCache()
  clearLoadCacheMemo()
  try {
    return plain(report(await parseAllSessions(undefined, tool, { includeAggregateOnly: true }), emptyCache()))
  } finally {
    vi.stubEnv('CODEBURN_CACHE_DIR', cache)
    vi.stubEnv('CODEBURN_DB_PATH', path)
  }
}

/** A report without the list of sessions, whose labels differ when a session lies in several logs. */
const figures = ({ projects: _, ...rest }: Record<string, unknown>) => rest

type Line = Record<string, unknown>
const at = (minute: number, day = 18) => `2026-09-${day}T10:${String(minute).padStart(2, '0')}:00.000Z`
const claude = (id: string, folder = '-work-app') => join(home, '.claude', 'projects', folder, `${id}.jsonl`)
const ask = (session: string, timestamp: unknown, text = 'fix the failing test', cwd = '/work/app'): Line =>
  ({ type: 'user', sessionId: session, cwd, timestamp, message: { role: 'user', content: text } })
const reply = (session: string, timestamp: unknown, id: string | undefined, usage: Line = {}, cwd = '/work/app'): Line =>
  ({ type: 'assistant', sessionId: session, cwd, timestamp, message: {
    id, type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [{ type: 'text', text: 'done' }],
    usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 30, cache_creation_input_tokens: 40, ...usage },
  } })
/** No table takes half a web search, so the session is refused. */
const HALF = { server_tool_use: { web_search_requests: 0.5 } }

it.each(['', ', and the price is another'])('goes on when the first of two copies of a log without message ids is deleted%s', async price => {
  const lines = jsonl(ask('one', at(0)), reply('one', at(1), undefined), reply('one', at(2), undefined))
  write(claude('one', '-work-b'), lines)
  await update()
  write(claude('one', '-work-a'), lines)
  await update()
  // As after an update of CodeBurn: every log is read again, in the order of the folders.
  rmSync(join(home, 'cache'), { recursive: true })
  forgetInputs()
  await update()
  // Without ids nothing says that two replies are one, in the old way neither.
  expect(counted()).toEqual({ one: 4 })
  expect(inDatabase()).toEqual(await oldWay())
  unlinkSync(claude('one', '-work-a'))
  if (price) setPriceOverrides({ 'claude-sonnet-4-5': { input: 1, output: 1000 } })
  await update()
  expect(counted()).toEqual({ one: 2 })
  expect(inDatabase()).toEqual(await oldWay())
  write(claude('two', '-work-b'), jsonl(ask('two', at(0)), reply('two', at(1), 't1')))
  await update()
  expect(counted()).toEqual({ one: 2, two: 1 })
  expect(inDatabase()).toEqual(await oldWay())
})

const FORGET = {
  'the cache is gone': () => rmSync(join(home, 'cache'), { recursive: true }),
  'every log is read again': () => forgetInputs(),
  'both': () => { rmSync(join(home, 'cache'), { recursive: true }); forgetInputs() },
}
it.each(Object.keys(FORGET).flatMap(why => [[why, '/work/app'], [why, '/work/b']]))('keeps a session with a pull request, one log of which was deleted, when %s (%s)', async (why, cwd) => {
  write(claude('one'), jsonl(ask('one', at(0)), reply('one', at(1), 'm1'),
    { type: 'pr-link', sessionId: 'one', timestamp: at(2), prUrl: 'https://github.com/o/r/pull/7', prNumber: 7, prRepository: 'o/r' }))
  write(claude('one', '-work-b'), jsonl(ask('one', at(4), 'and now the next one', cwd), reply('one', at(5), 'm3', {}, cwd)))
  await update()
  expect(figures(inDatabase())).toEqual(figures(await oldWay()))
  unlinkSync(claude('one'))
  await update()
  const before = figures(inDatabase())
  expect(before).toEqual(figures(await oldWay()))
  FORGET[why as keyof typeof FORGET]()
  await update()
  expect(figures(inDatabase())).toEqual(before)
  write(claude('two'), jsonl(ask('two', at(20)), reply('two', at(21), 't1')))
  await update()
  expect(counted()).toEqual({ one: 2, two: 1 })
  // The old way remembers what the deleted log had for as long as its own cache is there.
  expect(figures(inDatabase())).toEqual(figures(await oldWay()))
  appendFileSync(claude('one', '-work-b'), jsonl(ask('one', at(30), 'go on', cwd), reply('one', at(31), 'm4', {}, cwd)))
  await update()
  expect(counted()).toEqual({ one: 3, two: 1 })
  expect(figures(inDatabase())).toEqual(figures(await oldWay()))
  expect((await update()).pass).toBe('none')
})

// The desktop app of Claude lists the requests of its sessions once more, in a file of its own.
const listed = (session: string, minute: number, output: number): Line => ({ ts: Date.parse(at(minute)) + 120, surface: 'code', sessionId: session, isError: false,
  models: { 'claude-sonnet-4-5': { inputTokens: 100, outputTokens: output, cacheReadTokens: 30, cacheWriteTokens: 40, webSearchRequests: 0 } } })
const list = (...lines: Line[]) => write(join(home, 'desktop', 'app', 'workspace', 'usage-ledger', '2026-09-18.ndjson'), jsonl(...lines))
const output = (tokens: number): Line => ({ output_tokens: tokens })

/** The figures of a database filled from the logs as they are now. */
async function filledNow() {
  const { CODEBURN_CACHE_DIR: cache, CODEBURN_DB_PATH: path } = process.env
  vi.stubEnv('CODEBURN_CACHE_DIR', mkdtempSync(join(home, 'cache-')))
  vi.stubEnv('CODEBURN_DB_PATH', join(mkdtempSync(join(home, 'filled-')), 'usage.sqlite'))
  try {
    await update()
    return { counted: counted(), all: inDatabase() }
  } finally {
    restart()
    vi.stubEnv('CODEBURN_CACHE_DIR', cache)
    vi.stubEnv('CODEBURN_DB_PATH', path)
  }
}

it('counts what only the usage list still names when an older copy of a deleted transcript comes back', async () => {
  const lines = [ask('desk', at(0)), reply('desk', at(1), 'm1'), reply('desk', at(2), 'm2', output(25)), reply('desk', at(3), 'm3', output(26))]
  write(claude('desk'), jsonl(...lines))
  list(listed('local-1', 3, 26))
  await update()
  expect(counted()).toEqual({ desk: 3 })
  unlinkSync(claude('desk'))
  await update()
  expect(counted()).toEqual({ desk: 3 })
  write(claude('desk'), jsonl(...lines.slice(0, 3)))
  await update()
  expect(counted()).toEqual({ desk: 2, 'local-1': 1 })
  expect(inDatabase()).toEqual((await filledNow()).all)
  appendFileSync(claude('desk'), jsonl(ask('desk', at(30), 'go on'), reply('desk', at(31), 'm4', output(99))))
  await update()
  expect(counted()).toEqual({ desk: 3, 'local-1': 1 })
  expect(inDatabase()).toEqual((await filledNow()).all)
})

it('counts what only the usage list still names when another transcript of the same name comes back', async () => {
  write(claude('desk'), jsonl(ask('desk', at(0)), reply('desk', at(1), 'm1'), reply('desk', at(2), 'm2', output(25))))
  list(listed('local-1', 1, 20), listed('local-1', 2, 25))
  await update()
  const whole = readFileSync(claude('desk'), 'utf8').trim().split('\n')
  unlinkSync(claude('desk'))
  await update()
  expect(counted()).toEqual({ desk: 2 })
  write(claude('desk'), jsonl(ask('desk', at(30)), reply('desk', at(31), 'm3', output(99))))
  await update()
  expect(counted()).toEqual({ desk: 1, 'local-1': 2 })
  expect(inDatabase()).toEqual((await filledNow()).all)
  write(claude('desk'), whole.slice(0, 2).join('\n') + '\n')
  await update()
  expect(counted()).toEqual({ desk: 1, 'local-1': 1 })
  expect(inDatabase()).toEqual((await filledNow()).all)
})

it.each([77, 9_000_000])('counts a request once when its transcript loses it and is refused, and the usage list names it (%i)', async much => {
  // What a session costs says which of the two is stored first.
  write(claude('desk'), jsonl(ask('desk', at(0), 'fix it '.repeat(200)), reply('desk', at(1), 'm1'), reply('desk', at(2), 'm2', output(25))))
  list(listed('local-1', 1, 20), listed('local-1', 2, 25), listed('local-1', 9, much))
  await update()
  const before = { counted: counted(), all: inDatabase() }
  expect(before.counted).toEqual({ desk: 2, 'local-1': 1 })
  const refused = [ask('desk', at(0)), reply('desk', at(2), 'm2', output(25)), reply('desk', at(20), 'half', HALF)]
  for (const lines of [refused, [...refused, reply('desk', at(21), 'half2', HALF)]]) {
    write(claude('desk'), jsonl(...lines))
    expect(await update()).toMatchObject({ setAside: 1 })
    expect({ counted: counted(), all: inDatabase() }).toEqual(before)
  }
})

it('goes on counting a request of the usage list that no transcript has beside a refused one with the same tokens', async () => {
  // Two requests with the same tokens in the same minute. The transcript has one of them. The big one puts the list first.
  const lines = [ask('desk', at(0)), reply('desk', at(1), 'm1')]
  write(claude('desk'), jsonl(...lines))
  list(listed('local-1', 1, 20), { ...listed('local-1', 1, 20), ts: Date.parse(at(1)) + 9000 }, listed('local-1', 9, 9_000_000))
  await update()
  expect(counted()).toEqual({ desk: 1, 'local-1': 2 })
  write(claude('desk'), jsonl(...lines, reply('desk', at(20), 'half', HALF)))
  expect(await update()).toMatchObject({ setAside: 1 })
  expect(counted()).toEqual({ desk: 1, 'local-1': 2 })
})

// Pi copies the replies up to the fork into the log of the new session.
const pi = (id: string) => join(home, '.pi', 'agent', 'sessions', '--work-app--', `${id}.jsonl`)
const piHead = (id: string, more: Line = {}): Line => ({ type: 'session', version: 3, id, timestamp: at(0), cwd: '/work/app', ...more })
const piReply = (id: string, minute: number, input: number): Line => ({ type: 'message', id, timestamp: at(minute), message: {
  role: 'assistant', content: [], provider: 'anthropic', model: 'claude-sonnet-4-5', responseId: `resp-${id}`, usage: { input, output: 20, cacheRead: 0, cacheWrite: 0 }, timestamp: Date.parse(at(minute)),
} })

it.each([['sess-a', 'sess-z'], ['sess-z', 'sess-a']])('pi: counts a request once when %s loses it and is refused, and the fork %s has it', async (first, fork) => {
  const start = [piReply('r1', 2, 100), piReply('r2', 3, 200)]
  write(pi(first), jsonl(piHead(first), ...start))
  await update()
  expect(counted()).toEqual({ [first]: 2 })
  write(pi(first), jsonl(piHead(first), piReply('r9', 9, 1e18)))
  write(pi(fork), jsonl(piHead(fork, { parentSession: pi(first) }), ...start, piReply('own', 6, 300)))
  expect(await update()).toMatchObject({ setAside: 1 })
  expect(counted()).toEqual({ [first]: 2, [fork]: 1 })
  // It is refused for good and the fork goes on.
  appendFileSync(pi(fork), jsonl(piReply('own2', 7, 300)))
  await update()
  expect(counted()).toEqual({ [first]: 2, [fork]: 2 })
})

it.each(['yesterday', '2026-09-32T10:00:00Z', '2026-09-18T10:00:60Z'])('keeps a session with a question asked at "%s"', async time => {
  write(claude('one'), jsonl(ask('one', time), reply('one', at(1), 'm1'), reply('one', at(2), 'm2'), ask('one', at(4)), reply('one', at(5), 'm3')))
  write(claude('late'), jsonl(ask('late', at(5, 19)), reply('late', at(6, 19), 't1'), ask('late', time), reply('late', at(8, 20), 't2')))
  await update()
  expect(counted()).toEqual({ late: 2, one: 3 })
  expect([...setAsideSessions(database())]).toEqual([])
  // The old way puts such a question on a day of its own, without a date. Here it is on the day of its first reply.
  const numbers = (read: ReturnType<typeof inDatabase>) => ({ ...read, daily: read.daily.filter((day: { calls: number }) => day.calls)
    .map(({ date, calls, cost, inputTokens, outputTokens }: Record<string, unknown>) => ({ date, calls, cost, inputTokens, outputTokens })) })
  expect(numbers(inDatabase())).toEqual(numbers(await oldWay()))
})

it('keeps a session whose tool ran for a fraction of a millisecond', async () => {
  // Grok asks for its folder when it is loaded.
  const here = createGrokProvider(join(home, 'grok', 'sessions'))
  vi.spyOn(grok, 'discoverSessions').mockImplementation(here.discoverSessions)
  vi.spyOn(grok, 'createSessionParser').mockImplementation(here.createSessionParser)
  const line = (minute: number, msg: string, ctx: Line): Line => ({ ts: at(minute), src: 'shell', pid: 1, lvl: 'info', sid: '0197aaaa-0000-7000-8000-00000000000b', msg, ctx })
  const done = (minute: number) => line(minute, 'shell.turn.inference_done', { loop_index: 1, model_elapsed_ms: 1000.5, attempts: 1, prompt_tokens: 1000, cached_prompt_tokens: 0, completion_tokens: 100, reasoning_tokens: 0 })
  write(join(home, 'grok', 'logs', 'unified.jsonl'), jsonl(line(0, 'session created', { cwd: '/work/app' }), line(0, 'model changed', { model: 'grok-4' }),
    line(0, 'shell.handle_prompt.start', { prompt_id: 'p1' }), done(1), line(2, 'shell.tool.exec_done', { tool_name: 'read_file', elapsed_ms: 1500.4, success: true }), done(3)))
  await update()
  expect([...setAsideSessions(database())]).toEqual([])
  expect(Object.values(counted())).toEqual([2])
  expect(all("SELECT duration_ms AS ms FROM tool_calls WHERE kind = 'name'")).toEqual([{ ms: 1500 }])
})

it('leaves no stored sum of a turn that is gone when a session is stored twice in one update', async () => {
  const sums = () => ['session_day', 'turn_parts', 'day_totals'].map(table => all(`SELECT * FROM ${table}`).map(row => JSON.stringify(row)).sort())
  async function expectSums() {
    const names = await loadStoreNames(database())
    const kept = sums()
    database().exec('BEGIN')
    fillStore(database(), names)
    expect(kept).toEqual(sums())
    database().exec('ROLLBACK')
  }
  write(claude('grown'), jsonl(ask('grown', at(0, 15)), reply('grown', at(1, 15), 'a1'), ask('grown', at(0, 17)), reply('grown', at(1, 17), 'a2')))
  write(claude('refused'), jsonl(ask('refused', at(0), 'fix it '.repeat(200)), reply('refused', at(1), 'b1'), reply('refused', at(2), 'b2'), reply('refused', at(3), 'b3')))
  await update()
  // What the refused log no longer has is in the other one now, which is stored without it once the first stays as it was.
  write(claude('refused'), jsonl(ask('refused', at(0)), reply('refused', at(3), 'b3'), reply('refused', at(9), 'half', HALF)))
  appendFileSync(claude('grown'), jsonl(ask('grown', at(0)), reply('grown', at(1), 'b1'), reply('grown', at(2), 'b2'), ask('grown', at(0, 20)), reply('grown', at(1, 20), 'a4')))
  await update()
  expect(counted()).toEqual({ grown: 3, refused: 3 })
  await expectSums()
  appendFileSync(claude('grown'), jsonl(ask('grown', at(0, 21)), reply('grown', at(1, 21), 'a5')))
  await update()
  expect(counted()).toEqual({ grown: 4, refused: 3 })
  await expectSums()
})
