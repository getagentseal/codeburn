import { appendFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { closeDbWriter, database } from '../src/db/connection.js'
import { setAsideSessions } from '../src/db-writer.js'
import { refreshUsageDatabase, type WorkerBaseline } from '../src/db/refresh.js'
import { clearSessionCache, parseAllSessions } from '../src/parser.js'
import { amp, createAmpProvider } from '../src/providers/amp.js'
import { clearLoadCacheMemo } from '../src/session-cache.js'
import * as aggregator from '../src/usage-aggregator.js'
import * as models from '../src/models.js'
import * as dayAggregator from '../src/day-aggregator.js'
import * as gitOrigin from '../src/git-origin.js'
import { DAILY_CACHE_VERSION, currentTzKey } from '../src/daily-cache.js'
import { forgetInputs } from './db-forget-inputs.js'
import seed from './fixtures/served/amp.js'
import { jsonl, write } from './fixtures/served/index.js'

let home: string
/// The days each update handed to the day history for a rebuild. A first load hands over none at all.
let marked: Array<number[] | undefined>
/// Set to make the next rebuild of the day history fail, as a full disk or a kill would.
let stop: Error | undefined

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'db-day-memory-'))
  const env = {
    HOME: home, CODEBURN_CACHE_DIR: join(home, 'cache'), CODEBURN_DB_PATH: join(home, 'usage.sqlite'),
    CLAUDE_CONFIG_DIR: join(home, '.claude'), CODEBURN_ARCHIVE: 'off', CODEBURN_PRICING_SNAPSHOT_ONLY: '1', ...await seed(home),
  }
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v)
  vi.spyOn(amp, 'discoverSessions').mockImplementation(createAmpProvider().discoverSessions)
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
  // One clock for every update, a day after the newest log here.
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-21T12:00:00Z'))
  marked = []
  stop = undefined
  clearLoadCacheMemo()
  const hydrate = aggregator.hydrateDailyCacheFromNormalizedProjects
  vi.spyOn(aggregator, 'hydrateDailyCacheFromNormalizedProjects').mockImplementation(async (projects, complete, days) => {
    marked.push(days ? [...days].sort((a, b) => a - b) : undefined)
    if (stop) {
      const error = stop
      stop = undefined
      throw error
    }
    return hydrate(projects, complete, days)
  })
  clearSessionCache()
})

afterEach(() => {
  clearSessionCache()
  clearLoadCacheMemo()
  closeDbWriter()
  vi.restoreAllMocks()
  vi.useRealTimers()
  vi.unstubAllEnvs()
  rmSync(home, { recursive: true, force: true })
})

const FOLDER = '-work-app'
const root = (folder = FOLDER) => join(home, '.claude', 'projects', folder)
const mainFile = (id: string, folder = FOLDER) => join(root(folder), `${id}.jsonl`)
const agentFile = (parent: string, agent: string) => join(root(), parent, 'subagents', `agent-${agent}.jsonl`)

/// One exchange: a prompt and one answer a minute later. `stem` keeps the answer's id apart from every other file's.
function exchange(session: string, stem: string, n: number, iso: string, extra: Record<string, unknown> = {}, usage: Record<string, unknown> = {}) {
  const later = new Date(Date.parse(iso) + 60_000).toISOString()
  return [
    { type: 'user', sessionId: session, cwd: '/work/app', timestamp: iso, message: { role: 'user', content: `ask ${n}` }, ...extra },
    { type: 'assistant', sessionId: session, cwd: '/work/app', timestamp: later, ...extra, message: {
      id: `${stem}-${n}`, role: 'assistant', type: 'message', model: 'claude-sonnet-4-5',
      content: [{ type: 'text', text: 'done' }], usage: { input_tokens: 100, output_tokens: 20, ...usage },
    } },
  ]
}

/// A session's own log: one exchange per time given.
function session(id: string, times: string[], usage: Record<string, unknown> = {}, folder = FOLDER) {
  write(mainFile(id, folder), jsonl(...times.flatMap((iso, n) => exchange(id, id, n, iso, {}, usage))))
}

/// A helper's log. Its lines carry the parent's session id, as the tool writes them.
function helper(parent: string, agent: string, times: string[]) {
  write(agentFile(parent, agent), jsonl(...times.flatMap((iso, n) => exchange(parent, `agent-${agent}`, n, iso, { isSidechain: true, agentId: agent }))))
}

/// The local day a time falls on, as the writer numbers days.
function day(iso: string) {
  const d = new Date(iso)
  return d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate()
}

/// What a new process starts with: nothing but what is on disk.
function restart() {
  clearSessionCache()
  clearLoadCacheMemo()
  closeDbWriter()
}

/// A later update runs in a new process, unless a worker is kept. It goes through every log, changed or not: these cases
/// are about what the writer does with rows it already holds. A finished update leaves no day waiting.
async function update(worker?: WorkerBaseline) {
  if (!worker) restart()
  forgetInputs()
  const result = await refreshUsageDatabase(undefined, worker)
  expect(state('days-pending')).toBeUndefined()
  return result
}

const state = (key: string) => database().prepare('SELECT value FROM state WHERE key = ?').get(key)?.['value']

/// The kept days a database built from nothing holds for the logs as they are now. Ends the test's own database.
async function fromNothing() {
  restart()
  for (const file of ['usage.sqlite', 'usage.sqlite-wal', 'usage.sqlite-shm']) rmSync(join(home, file), { force: true })
  rmSync(join(home, 'cache'), { recursive: true, force: true })
  await refreshUsageDatabase()
  return stateRows('days:claude')
}

/// The kept days must be the ones a database built from nothing holds. They are read first: the build ends this database.
/// Such a build knows nothing of a session whose log is gone.
async function expectFreshBuildAgrees() {
  const gone = new Set(database().prepare('SELECT native_id id FROM sessions WHERE retained_since IS NOT NULL').all().map(row => row['id']))
  const kept = Object.fromEntries(Object.entries(stateRows('days:claude')).filter(([id]) => !gone.has(id)))
  expect(Object.keys(kept).length).toBeGreaterThan(0)
  expect(await fromNothing()).toEqual(kept)
}

/// State rows under a prefix, by session id. Keys hold a NUL, so they are read as bytes.
function stateRows(prefix: string) {
  const rows = database().prepare('SELECT CAST(key AS BLOB) AS k, value FROM state WHERE key >= ? AND key < ?').all(prefix, `${prefix}￿`)
  return Object.fromEntries(rows.map(row => [Buffer.from(row['k'] as Uint8Array).toString('utf8').split('\0')[1]!, String(row['value'])]))
}
const digests = () => stateRows('session:claude')
const dayMaps = () => Object.fromEntries(Object.entries(stateRows('days:claude')).map(([id, text]) => [id, Object.keys(JSON.parse(text.slice(text.indexOf(':') + 1))).map(Number).sort()]))
const sourceFiles = () => Object.fromEntries(database().prepare(`SELECT s.native_id id, f.path FROM sessions s JOIN providers p ON p.id = s.provider_id
  LEFT JOIN sources f ON f.id = s.source_id WHERE p.name = 'claude'`).all().map(row => [row['id'], row['path']]))
const sourceRows = () => database().prepare(`SELECT f.path, f.kind, f.label, f.root_key, f.root_path FROM sources f JOIN providers p ON p.id = f.provider_id
  WHERE p.name = 'claude' ORDER BY f.path`).all()
const ranks = () => database().prepare(`SELECT s.native_id id, r.file_rank rank FROM session_records r JOIN sessions s ON s.id = r.session_id
  JOIN providers p ON p.id = s.provider_id WHERE p.name = 'claude' AND r.record = 0 ORDER BY r.file_rank`).all() as Array<{ id: string; rank: number }>
const callCount = (id: string) => database().prepare(`SELECT count(*) n FROM calls c JOIN sessions s ON s.id = c.session_id WHERE s.native_id = ?`).get(id)!['n']

/// A local time in November 2026, so a test can sit on either side of midnight in any time zone.
const local = (date: number, hour: number, minute: number) => new Date(2026, 10, date, hour, minute).toISOString()
const nov = (date: number) => 20261100 + date
const ask = (id: string, text: string, iso: string, extra: Record<string, unknown> = {}) =>
  ({ type: 'user', sessionId: id, cwd: '/work/app', timestamp: iso, message: { role: 'user', content: text }, ...extra })
const answer = (id: string, call: string, iso: string, extra: Record<string, unknown> = {}, usage: Record<string, unknown> = {}) => ({ type: 'assistant', sessionId: id, cwd: '/work/app', timestamp: iso, ...extra, message: {
  id: call, role: 'assistant', type: 'message', model: 'claude-sonnet-4-5', content: [{ type: 'text', text: 'done' }], usage: { input_tokens: 100, output_tokens: 20, ...usage },
} })
/// Makes the database one from before days were kept.
const forgetKeptDays = () => database().prepare("DELETE FROM state WHERE key >= 'days:' AND key < 'days;'").run()
/// One saved day of the history file.
const savedDay = (date: string) => (JSON.parse(dayFile()) as { days: Array<{ date: string; categories: Record<string, { turns: number }>; projects: Record<string, { sessions: number; path: string }> }> })
  .days.find(entry => entry.date === date)!

/// The saved day history file, wherever the cache keeps it.
function dayFile() {
  const found: string[] = []
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) walk(join(dir, entry.name))
      else if (entry.name.startsWith('daily-cache.v') && entry.name.endsWith('.json')) found.push(join(dir, entry.name))
    }
  }
  walk(join(home, 'cache'))
  expect(found.length).toBe(1)
  return readFileSync(found[0]!, 'utf8')
}

describe('a session\'s days, kept across updates', () => {
  it('writes down every session\'s days on a first load', async () => {
    session('one', ['2026-11-01T12:00:00Z'])
    session('long', ['2026-11-02T12:00:00Z', '2026-11-03T12:00:00Z', '2026-11-05T12:00:00Z'])
    await update()
    expect(marked).toEqual([undefined])
    expect(dayMaps()).toEqual({
      one: [day('2026-11-01T12:00:00Z')],
      long: [day('2026-11-02T12:00:00Z'), day('2026-11-03T12:00:00Z'), day('2026-11-05T12:00:00Z')],
    })
  })

  it('reopens no day on a second update of the same logs', async () => {
    // Two sessions, each with a helper in the other's month. Whichever log the folder lists first, the saved
    // reading order puts one helper ahead of its parent's own log on the next start.
    session('m1', ['2026-10-10T12:00:00Z'])
    helper('m1', 's1', ['2026-11-10T12:00:00Z'])
    session('m2', ['2026-11-12T12:00:00Z'])
    helper('m2', 's2', ['2026-10-12T12:00:00Z'])
    await update()
    const first = { digests: digests(), files: sourceFiles(), rows: sourceRows(), days: dayMaps(), history: dayFile() }
    expect(Object.keys(first.digests).sort()).toEqual(['agent-s1', 'agent-s2', 'm1', 'm2'])
    expect(first.files['m1']).toBe(mainFile('m1'))
    expect(first.files['m2']).toBe(mainFile('m2'))
    await update()
    expect(marked).toEqual([undefined, []])
    expect({ digests: digests(), files: sourceFiles(), rows: sourceRows(), days: dayMaps(), history: dayFile() }).toEqual(first)
    await update()
    expect(marked).toEqual([undefined, [], []])
    expect({ digests: digests(), files: sourceFiles(), rows: sourceRows(), days: dayMaps(), history: dayFile() }).toEqual(first)
  })

  it('reopens no day when a log vanishes and every later file moves up', async () => {
    const times: Record<string, string> = { a: '2026-10-05T12:00:00Z', b: '2026-10-06T12:00:00Z', c: '2026-10-07T12:00:00Z', d: '2026-10-08T12:00:00Z' }
    for (const [id, iso] of Object.entries(times)) session(id, [iso])
    await update()
    const before = digests()
    // The log read first: without it, every other file stands one place earlier.
    const lead = ranks()[0]!.id
    const rest = Object.keys(times).filter(id => id !== lead)
    unlinkSync(mainFile(lead))
    await update()
    expect(ranks().filter(({ id }) => id !== lead).map(({ rank }) => rank)).toEqual([0, 1, 2])
    // The place of a log among the others is not part of what its session holds.
    for (const id of rest) expect([id, digests()[id]]).toEqual([id, before[id]])
    // Its session and its day stay as they were.
    expect(marked[1]).toEqual([])
    expect(Object.keys(dayMaps()).sort()).toEqual(Object.keys(times))
    // The same log comes back: the others move down again, and no day changed.
    session(lead, [times[lead]!])
    await update()
    expect(digests()).toEqual(before)
    expect(marked[2]).toEqual([])
    expect(Object.keys(dayMaps()).sort()).toEqual(Object.keys(times))
  })

  it('reopens no day after a running worker noted the move and a new process takes over', async () => {
    const times: Record<string, string> = { a: '2026-10-05T12:00:00Z', b: '2026-10-06T12:00:00Z', c: '2026-10-07T12:00:00Z', d: '2026-10-08T12:00:00Z' }
    for (const [id, iso] of Object.entries(times)) session(id, [iso])
    const worker: WorkerBaseline = {}
    await update(worker)
    const lead = ranks()[0]!.id
    const rest = Object.keys(times).filter(id => id !== lead)
    const before = digests()
    unlinkSync(mainFile(lead))
    await update(worker)
    expect(marked[1]).toEqual([])
    const places = () => ranks().filter(({ id }) => id !== lead).map(({ rank }) => rank)
    expect(places()).toEqual([0, 1, 2])
    const callRows = () => database().prepare('SELECT c.id, s.native_id FROM calls c JOIN sessions s ON s.id = c.session_id ORDER BY c.id').all()
    const calls = callRows()
    await update()
    expect(marked[2]).toEqual([])
    // The moved sessions kept their calls.
    expect(callRows()).toEqual(calls)
    expect(places()).toEqual([0, 1, 2])
    for (const id of rest) {
      expect(digests()[id]).toBe(before[id])
      expect([id, callCount(id)]).toEqual([id, 1])
    }
    await expectFreshBuildAgrees()
  })

  it('reopens only the day that grew when a long session gets one more exchange', async () => {
    const times = ['2026-11-01T12:00:00Z', '2026-11-02T12:00:00Z', '2026-11-03T12:00:00Z']
    session('long', times)
    session('other', ['2026-11-02T13:00:00Z'])
    await update()
    appendFileSync(mainFile('long'), jsonl(...exchange('long', 'long', 3, '2026-11-03T15:00:00Z')))
    await update()
    expect(marked[1]).toEqual([day('2026-11-03T15:00:00Z')])
    expect(callCount('long')).toBe(4)
    // A new day joins the session: that day alone.
    appendFileSync(mainFile('long'), jsonl(...exchange('long', 'long', 4, '2026-11-08T12:00:00Z')))
    await update()
    expect(marked[2]).toEqual([day('2026-11-08T12:00:00Z')])
    expect(dayMaps()['long']).toEqual([...times, '2026-11-08T12:00:00Z'].map(day))
    await expectFreshBuildAgrees()
  })

  it.each<[string, Record<string, unknown>, 'cost' | 'models' | 'categories', string[]]>([
    ['its tokens and cost', { usage: { input_tokens: 100, output_tokens: 21 } }, 'cost', []],
    ['its model, at the same price', { model: 'claude-sonnet-4-20250514' }, 'models', ['cost']],
    ['its kind of work', { content: [{ type: 'tool_use', id: 'r1', name: 'Read', input: { file_path: '/work/app/a.ts' } }] }, 'categories', ['cost', 'models', 'editTurns']],
  ])('reopens a day whose call count stands when only %s changed', async (_what, change, part, same) => {
    const day3 = () => (JSON.parse(dayFile()) as { days: Array<Record<string, unknown>> }).days.find(d => d['date'] === '2026-11-03')!
    const log = (message: Record<string, unknown>) => {
      const middle = answer('long', 'b1', local(3, 12, 1))
      write(mainFile('long'), jsonl(ask('long', 'a', local(1, 12, 0)), answer('long', 'a1', local(1, 12, 1)),
        ask('long', 'b', local(3, 12, 0)), { ...middle, message: { ...middle.message, ...message } },
        ask('long', 'c', local(5, 12, 0)), answer('long', 'c1', local(5, 12, 1))))
    }
    log({})
    await update()
    const before = day3()
    unlinkSync(mainFile('long'))
    log(change)
    await update()
    const after = day3()
    expect(marked[1]).toEqual([nov(3)])
    expect(after['calls']).toBe(before['calls'])
    for (const name of same) expect(after[name]).toEqual(before[name])
    expect(after[part]).not.toEqual(before[part])
  })

  it('reopens the old and the new first day of a session with kept days when an earlier exchange is added late', async () => {
    session('long', [local(5, 12, 0), local(6, 12, 0)])
    await update()
    appendFileSync(mainFile('long'), jsonl(ask('long', 'late', local(2, 12, 0)), answer('long', 'late-1', local(2, 12, 2))))
    await update()
    // The session is counted once, on its first day. That day moved.
    expect(marked[1]).toEqual([nov(2), nov(5)])
    expect((savedDay('2026-11-05') as unknown as { sessions: number }).sessions).toBe(0)
    expect((savedDay('2026-11-02') as unknown as { sessions: number }).sessions).toBe(1)
  })

  it('does not reopen the last day when its exchange only gains a tool result and a later day begins', async () => {
    const plain = answer('long', 'b1', local(3, 12, 1))
    const waiting = { ...plain, message: { ...plain.message, content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/work/app/a.ts' } }] } }
    write(mainFile('long'), jsonl(ask('long', 'a', local(1, 12, 0)), answer('long', 'a1', local(1, 12, 1)), ask('long', 'b', local(3, 12, 0)), waiting))
    await update()
    const errors = () => database().prepare("SELECT max(c.tool_errors) n FROM calls c JOIN sessions s ON s.id = c.session_id WHERE s.native_id = 'long'").get()!['n']
    expect(errors()).toBe(0)
    appendFileSync(mainFile('long'), jsonl(
      { type: 'user', sessionId: 'long', cwd: '/work/app', timestamp: local(3, 12, 2), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', is_error: true, content: 'no such file' }] } },
      ask('long', 'c', local(6, 12, 0)), answer('long', 'c1', local(6, 12, 1))))
    await update()
    // The stored exchange was written again with its result, and the new one after it. Its day's usage did not move.
    expect(errors()).toBe(1)
    expect(callCount('long')).toBe(3)
    expect(marked[1]).toEqual([nov(6)])
  })

  it('reopens no day when only a helper\'s description changes', async () => {
    session('m1', ['2026-10-10T12:00:00Z'])
    helper('m1', 's1', ['2026-10-11T12:00:00Z'])
    const meta = join(root(), 'm1', 'subagents', 'agent-s1.meta.json')
    write(meta, JSON.stringify({ agentType: 'Explore', description: 'look around' }))
    await update()
    const before = digests()
    write(meta, JSON.stringify({ agentType: 'Explore', description: 'look around again, more slowly' }))
    await update()
    expect(digests()['agent-s1']).not.toBe(before['agent-s1'])
    expect(database().prepare("SELECT agent_description d FROM sessions WHERE native_id = 'agent-s1'").get()!['d']).toBe('look around again, more slowly')
    expect(marked[1]).toEqual([])
  })

  it('fills in the days of a database made before they were kept, and reopens nothing', async () => {
    session('one', ['2026-11-01T12:00:00Z'])
    session('long', ['2026-11-02T12:00:00Z', '2026-11-03T12:00:00Z'])
    await update()
    const kept = dayMaps()
    expect(Object.keys(kept).sort()).toEqual(['long', 'one'])
    database().prepare("DELETE FROM state WHERE key >= 'days:' AND key < 'days;'").run()
    expect(dayMaps()).toEqual({})
    await update()
    expect(marked[1]).toEqual([])
    expect(dayMaps()).toEqual(kept)
  })

  it('reopens nothing for a session that stays set aside, and its day once it is stored', async () => {
    session('good', ['2026-11-01T12:00:00Z'])
    // A count the table refuses and no repair covers.
    session('bad', ['2026-11-04T12:00:00Z'], { server_tool_use: { web_search_requests: 0.5 } })
    await expect(update()).resolves.toMatchObject({ setAside: 1 })
    expect(Object.keys(dayMaps())).toEqual(['good'])
    await expect(update()).resolves.toMatchObject({ setAside: 1 })
    await expect(update()).resolves.toMatchObject({ setAside: 1 })
    expect(marked.slice(1)).toEqual([[], []])
    expect(Object.keys(dayMaps())).toEqual(['good'])
    unlinkSync(mainFile('bad'))
    session('bad', ['2026-11-04T12:00:00Z', '2026-11-04T13:00:00Z'])
    await expect(update()).resolves.not.toHaveProperty('setAside')
    expect(marked[3]).toEqual([day('2026-11-04T12:00:00Z')])
    expect(Object.keys(dayMaps()).sort()).toEqual(['bad', 'good'])
  })

  it('reopens no day of a stored session whose log holds a refused value later, and keeps what it remembered', async () => {
    session('good', ['2026-11-01T12:00:00Z'])
    session('turns', ['2026-11-04T12:00:00Z', '2026-11-06T12:00:00Z'])
    await update()
    const before = dayMaps()
    expect(Object.keys(before).sort()).toEqual(['good', 'turns'])
    unlinkSync(mainFile('turns'))
    session('turns', ['2026-11-04T12:00:00Z', '2026-11-06T12:00:00Z', '2026-11-06T14:00:00Z'], { server_tool_use: { web_search_requests: 0.5 } })
    await expect(update()).resolves.toMatchObject({ setAside: 1 })
    expect(marked[1]).toEqual([])
    expect(dayMaps()).toEqual(before)
    // The log is whole again and has one exchange more.
    unlinkSync(mainFile('turns'))
    session('turns', ['2026-11-04T12:00:00Z', '2026-11-06T12:00:00Z', '2026-11-06T14:00:00Z'])
    await expect(update()).resolves.not.toHaveProperty('setAside')
    expect(marked[2]).toEqual([day('2026-11-06T12:00:00Z')])
  })

  it('reopens a returning session\'s days even when days were left behind for it', async () => {
    session('one', ['2026-11-01T12:00:00Z'])
    session('long', ['2026-11-02T12:00:00Z', '2026-11-03T12:00:00Z'])
    await update()
    const left = stateRows('days:claude')['long']!
    // Its log is whole and names no request: the session goes.
    write(mainFile('long'), jsonl(ask('long', 'a', '2026-11-02T12:00:00Z')))
    await update()
    expect(Object.keys(stateRows('days:claude'))).toEqual(['one'])
    // As a build from before the days were kept leaves a session it took out: its rows gone, its kept days still there.
    database().prepare('INSERT INTO state (key, value) VALUES (?, ?)').run('days:claude\0long', left)
    session('long', ['2026-11-02T12:00:00Z', '2026-11-03T12:00:00Z'])
    await update()
    expect(marked[2]).toEqual([day('2026-11-02T12:00:00Z'), day('2026-11-03T12:00:00Z')])
    expect(stateRows('days:claude')['long']).toBe(left)
  })

  it('reopens no day of a session refused later in a database that kept no days', async () => {
    session('good', ['2026-11-01T12:00:00Z'])
    session('turns', ['2026-11-04T12:00:00Z', '2026-11-06T12:00:00Z'])
    await update()
    database().prepare("DELETE FROM state WHERE key >= 'days:' AND key < 'days;'").run()
    unlinkSync(mainFile('turns'))
    session('turns', ['2026-11-04T12:00:00Z', '2026-11-06T12:00:00Z', '2026-11-06T14:00:00Z'], { server_tool_use: { web_search_requests: 0.5 } })
    await expect(update()).resolves.toMatchObject({ setAside: 1 })
    expect(marked[1]).toEqual([])
  })

  it('reopens the day a session no longer touches', async () => {
    session('one', ['2026-11-01T12:00:00Z'])
    session('long', ['2026-11-02T12:00:00Z', '2026-11-03T12:00:00Z'])
    await update()
    // The log is written again without its last exchange.
    unlinkSync(mainFile('long'))
    session('long', ['2026-11-02T12:00:00Z'])
    await update()
    expect(callCount('long')).toBe(1)
    expect(marked[1]).toEqual([day('2026-11-03T12:00:00Z')])
    expect(dayMaps()['long']).toEqual([day('2026-11-02T12:00:00Z')])
    await expectFreshBuildAgrees()
  })

  it('leaves a database that kept no days alone when an ordinary command reads it', async () => {
    session('one', ['2026-11-01T12:00:00Z'])
    session('long', ['2026-11-02T12:00:00Z', '2026-11-03T12:00:00Z'])
    await update()
    database().prepare("DELETE FROM state WHERE key >= 'days:' AND key < 'days;'").run()
    const ready = state('snapshot:ready')
    expect(ready).toBeDefined()
    restart()
    await parseAllSessions(undefined, 'claude')
    // Filling the days in is an update's job. An ordinary command that did so would take the finished reports down.
    expect(stateRows('days:claude')).toEqual({})
    expect(state('snapshot:ready')).toBe(ready)
    await update()
    expect(marked.at(-1)).toEqual([])
    expect(Object.keys(stateRows('days:claude')).sort()).toEqual(['long', 'one'])
  })

  it('reopens a day whose rows a scan of part of the history stored first', async () => {
    session('long', ['2026-11-01T12:00:00Z', '2026-11-02T12:00:00Z', '2026-11-03T12:00:00Z'])
    await update()
    const before = { digest: digests()['long'], days: stateRows('days:claude')['long'] }
    appendFileSync(mainFile('long'), jsonl(...exchange('long', 'long', 3, '2026-11-03T15:00:00Z')))
    restart()
    await parseAllSessions({ start: new Date('2026-11-02T00:00:00Z'), end: new Date('2026-11-02T23:59:59Z') }, 'claude')
    // The scan of one day stored the whole session, with the new exchange of another day, and its days with it.
    expect(callCount('long')).toBe(4)
    expect(digests()['long']).not.toBe(before.digest)
    expect(stateRows('days:claude')['long']).not.toBe(before.days)
    await update()
    expect(marked.at(-1)).toEqual([day('2026-11-03T15:00:00Z')])
    await expectFreshBuildAgrees()
  })

  it('reopens a day that an ordinary command stored first', async () => {
    session('long', ['2026-11-01T12:00:00Z', '2026-11-02T12:00:00Z', '2026-11-03T12:00:00Z'])
    session('late', ['2026-11-09T12:00:00Z'])
    await update()
    appendFileSync(mainFile('long'), jsonl(...exchange('long', 'long', 3, '2026-11-02T15:00:00Z')))
    session('new', ['2026-11-05T12:00:00Z'])
    restart()
    // A scan of everything that is not an update: it stores the rows and rebuilds no history.
    await parseAllSessions(undefined, 'claude')
    expect(callCount('long')).toBe(4)
    await update()
    expect(marked.at(-1)).toEqual([day('2026-11-02T15:00:00Z'), day('2026-11-05T12:00:00Z')])
  })

  it('reopens a day again when the update stopped before the history was rebuilt', async () => {
    session('long', ['2026-11-01T12:00:00Z', '2026-11-02T12:00:00Z', '2026-11-03T12:00:00Z'])
    await update()
    appendFileSync(mainFile('long'), jsonl(...exchange('long', 'long', 3, '2026-11-02T15:00:00Z')))
    stop = new Error('disk full')
    restart()
    await expect(refreshUsageDatabase()).rejects.toThrow('disk full')
    expect(callCount('long')).toBe(4)
    await update()
    expect(marked.slice(1)).toEqual([[day('2026-11-02T15:00:00Z')], [day('2026-11-02T15:00:00Z')]])
    await update()
    expect(marked.at(-1)).toEqual([])
  })

  it('keeps the days of a stopped update when the next update reopens others', async () => {
    session('one', ['2026-11-01T12:00:00Z'])
    session('two', ['2026-11-05T12:00:00Z'])
    await update()
    appendFileSync(mainFile('one'), jsonl(...exchange('one', 'one', 1, '2026-11-01T15:00:00Z')))
    stop = new Error('disk full')
    restart()
    await expect(refreshUsageDatabase()).rejects.toThrow('disk full')
    appendFileSync(mainFile('two'), jsonl(...exchange('two', 'two', 1, '2026-11-05T15:00:00Z')))
    await update()
    expect(marked.at(-1)).toEqual([day('2026-11-01T15:00:00Z'), day('2026-11-05T15:00:00Z')])
  })

  it('reopens nothing for a refused session when another log goes away', async () => {
    session('p', ['2026-10-05T12:00:00Z'], {}, '-work-one')
    session('q', ['2026-10-06T12:00:00Z'], {}, '-work-two')
    await update()
    // The folder read first: a log leaving it moves every log of the other folder up.
    const [early, late] = ranks()[0]!.id === 'p' ? ['p', 'q'] : ['q', 'p']
    const folder = (id: string) => id === 'p' ? '-work-one' : '-work-two'
    session('bad', ['2026-10-01T12:00:00Z', '2026-10-02T12:00:00Z'], { server_tool_use: { web_search_requests: 0.5 } }, folder(late!))
    await expect(update()).resolves.toMatchObject({ setAside: 1 })
    const note = () => setAsideSessions(database()).get('claude\0bad')!.digest
    const refused = note()
    unlinkSync(mainFile(early!, folder(early!)))
    await expect(update()).resolves.toMatchObject({ setAside: 1 })
    // It was offered again in its new place, refused again, and no day of it was touched.
    expect(note()).not.toBe(refused)
    expect(marked.slice(1)).toEqual([[], []])
  })

  it('reopens only real changes on the first update of a database that kept no days', async () => {
    const times: Record<string, string> = { a: '2026-10-05T12:00:00Z', b: '2026-10-06T12:00:00Z', c: '2026-10-07T12:00:00Z', d: '2026-10-08T12:00:00Z' }
    for (const [id, iso] of Object.entries(times)) session(id, [iso])
    session('long', ['2026-11-01T12:00:00Z', '2026-11-02T12:00:00Z', '2026-11-03T12:00:00Z'])
    await update()
    const before = ranks()
    database().prepare("DELETE FROM state WHERE key >= 'days:' AND key < 'days;'").run()
    // One log goes, so the logs after it stand elsewhere, and one session grows by a day.
    const gone = before.find(row => row.id !== 'long')!.id
    unlinkSync(mainFile(gone))
    appendFileSync(mainFile('long'), jsonl(...exchange('long', 'long', 3, '2026-11-08T12:00:00Z')))
    await update()
    const placeOf = (list: ReturnType<typeof ranks>, id: string) => list.find(row => row.id === id)!.rank
    expect(Object.keys(times).filter(id => id !== gone && placeOf(ranks(), id) !== placeOf(before, id)).length).toBeGreaterThan(0)
    expect(marked[1]).toEqual([day('2026-11-08T12:00:00Z')])
    await expectFreshBuildAgrees()
  })

  it('reopens no day when the two folders of one session change places', async () => {
    const other = { cwd: '/work/other' }
    write(mainFile('split'), jsonl(
      ...exchange('split', 'split', 0, '2026-10-10T12:00:00Z', {}, { output_tokens: 5000 }),
      ...exchange('split', 'split', 1, '2026-10-10T13:00:00Z', other, { output_tokens: 70 }),
      ...exchange('split', 'split', 2, '2026-10-10T14:00:00Z', {}, { output_tokens: 31 }),
      ...exchange('split', 'split', 3, '2026-10-10T15:00:00Z', other, { output_tokens: 13 }),
    ))
    await update()
    const before = { digest: digests()['split'], days: stateRows('days:claude')['split'] }
    expect(database().prepare("SELECT count(*) n FROM session_slices r JOIN sessions s ON s.id = r.session_id WHERE s.native_id = 'split'").get()!['n']).toBe(2)
    // A new session makes the second folder the dearer one, so the reports list the session's two parts the other way round. They are stored in the order the folders are read.
    write(mainFile('grow', '-work-other'), jsonl(...exchange('grow', 'grow', 0, '2026-10-20T12:00:00Z', other, { output_tokens: 900000 })))
    await update()
    expect(digests()['split']).toBe(before.digest)
    expect(stateRows('days:claude')['split']).toBe(before.days)
    expect(marked[1]).toEqual([day('2026-10-20T12:00:00Z')])
  })

  it('reopens no day when the three folders of one session come in another order', async () => {
    const [other, third] = [{ cwd: '/work/other' }, { cwd: '/work/third' }]
    // Three costs that add up to a slightly different number when added in another order.
    write(mainFile('split'), jsonl(
      ...exchange('split', 'split', 0, '2026-10-10T12:00:00Z', {}, { output_tokens: 9000 }),
      ...exchange('split', 'split', 1, '2026-10-10T13:00:00Z', other, { output_tokens: 697 }),
      ...exchange('split', 'split', 2, '2026-10-10T14:00:00Z', third, { output_tokens: 35 }),
    ))
    await update()
    const before = { digest: digests()['split'], days: stateRows('days:claude')['split'] }
    const costs = database().prepare("SELECT c.cost_usd cost FROM calls c JOIN sessions s ON s.id = c.session_id WHERE s.native_id = 'split' ORDER BY c.ts").all().map(row => row['cost'] as number)
    expect(costs).toHaveLength(3)
    expect((costs[0]! + costs[1]!) + costs[2]!).not.toBe((costs[2]! + costs[0]!) + costs[1]!)
    // A new session makes the cheapest folder the dearest, so it now comes first.
    write(mainFile('grow', '-work-third'), jsonl(...exchange('grow', 'grow', 0, '2026-10-20T12:00:00Z', third, { output_tokens: 900000 })))
    await update()
    expect(digests()['split']).toBe(before.digest)
    expect(stateRows('days:claude')['split']).toBe(before.days)
    expect(marked[1]).toEqual([day('2026-10-20T12:00:00Z')])
  })

  it('reopens no day when the same totals are listed in another order', async () => {
    const times: Record<string, string> = { a: '2026-10-05T12:00:00Z', b: '2026-10-06T12:00:00Z', c: '2026-10-07T12:00:00Z' }
    for (const [id, iso] of Object.entries(times)) session(id, [iso])
    await update()
    const kept = stateRows('days:claude')
    const flip = (value: unknown): unknown => Array.isArray(value) ? value.map(flip)
      : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).reverse().map(([k, v]) => [k, flip(v)])) : value
    const real = dayAggregator.aggregateProjectsIntoDays
    vi.spyOn(dayAggregator, 'aggregateProjectsIntoDays').mockImplementation(projects => flip(real(projects)) as ReturnType<typeof real>)
    // The log read first goes away: every other session is compared again, with its totals listed backwards.
    const lead = ranks()[0]!.id
    unlinkSync(mainFile(lead))
    await update()
    for (const id of Object.keys(times)) if (id !== lead) {
      expect(stateRows('days:claude')[id]).toBe(kept[id])
    }
    expect(marked[1]).toEqual([])
  })

  describe('in a database that kept no days', () => {
    it('reopens both days of a new exchange asked before midnight and answered after', async () => {
      session('long', [local(1, 12, 0)])
      await update()
      forgetKeptDays()
      appendFileSync(mainFile('long'), jsonl(ask('long', 'late', local(5, 23, 58)), answer('long', 'late-1', local(6, 0, 2))))
      await update()
      expect(marked[1]).toEqual([nov(5), nov(6)])
    })

    it('reopens the day a replaced last exchange was asked on, not only the day of its answer', async () => {
      const early = [ask('long', 'a', local(1, 12, 0)), answer('long', 'a1', local(1, 12, 1)), ask('long', 'b', local(3, 12, 0)), answer('long', 'b1', local(3, 12, 1))]
      // Asked at 23:58, answered at 00:02: the exchange counts on the 3rd, its call on the 4th.
      write(mainFile('long'), jsonl(...early, ask('long', 'c', local(3, 23, 58)), answer('long', 'c1', local(4, 0, 2))))
      await update()
      expect(savedDay('2026-11-03').categories['conversation']!.turns).toBe(2)
      forgetKeptDays()
      unlinkSync(mainFile('long'))
      write(mainFile('long'), jsonl(...early, ask('long', 'd', local(6, 12, 0)), answer('long', 'd1', local(6, 12, 1))))
      await update()
      expect(marked[1]).toEqual([nov(3), nov(4), nov(6)])
      expect(savedDay('2026-11-03').categories['conversation']!.turns).toBe(1)
    })

    it('reopens the days a last exchange gives up when it loses its late answer', async () => {
      const early = [ask('long', 'a', local(1, 12, 0)), answer('long', 'a1', local(1, 12, 1)), ask('long', 'b', local(3, 23, 58)), answer('long', 'b1', local(3, 23, 59))]
      write(mainFile('long'), jsonl(...early, answer('long', 'b2', local(4, 0, 2))))
      await update()
      forgetKeptDays()
      unlinkSync(mainFile('long'))
      write(mainFile('long'), jsonl(...early, ask('long', 'c', local(6, 12, 0)), answer('long', 'c1', local(6, 12, 1))))
      await update()
      expect(marked[1]).toEqual([nov(3), nov(4), nov(6)])
    })

    it('reopens every day the old rows touched when a log is written again without its last exchange', async () => {
      session('long', [local(1, 12, 0), local(3, 12, 0)])
      await update()
      forgetKeptDays()
      unlinkSync(mainFile('long'))
      session('long', [local(1, 12, 0)])
      await update()
      expect(marked[1]).toEqual([nov(1), nov(3)])
    })

    it('reopens the day a rewritten log\'s exchange was asked on when only its answer fell on the next day', async () => {
      write(mainFile('long'), jsonl(ask('long', 'a', local(1, 12, 0)), answer('long', 'a1', local(1, 12, 1)), ask('long', 'b', local(3, 23, 58)), answer('long', 'b1', local(4, 0, 2))))
      await update()
      forgetKeptDays()
      unlinkSync(mainFile('long'))
      // Another model's answer in the first exchange: no stored turn is proven the same, so every row goes.
      write(mainFile('long'), jsonl(ask('long', 'a', local(1, 12, 0)), answer('long', 'a9', local(1, 12, 1))))
      await update()
      expect(marked[1]).toEqual([nov(1), nov(3), nov(4)])
    })

    it('reopens the day the exchange of a log that lost its request was asked on when only its answer fell on the next day', async () => {
      session('stays', [local(1, 12, 0)])
      write(mainFile('gone'), jsonl(ask('gone', 'b', local(3, 23, 58)), answer('gone', 'b1', local(4, 0, 2))))
      await update()
      forgetKeptDays()
      write(mainFile('gone'), jsonl(ask('gone', 'b', local(3, 23, 58))))
      await update()
      expect(marked[1]).toEqual([nov(3), nov(4)])
    })

    it('reopens the old and the new first day when an earlier exchange is added late', async () => {
      session('long', [local(5, 12, 0), local(6, 12, 0)])
      await update()
      forgetKeptDays()
      appendFileSync(mainFile('long'), jsonl(ask('long', 'late', local(2, 12, 0)), answer('long', 'late-1', local(2, 12, 2))))
      await update()
      expect(marked[1]).toEqual([nov(2), nov(5)])
    })

    it('reopens the days of a folder that is now listed under another name', async () => {
      const other = { cwd: '/work/other' }
      // The first folder stays the dearer one throughout, so the session's parts keep their order.
      write(mainFile('split', '-z-app'), jsonl(
        ask('split', 'a', local(1, 12, 0)), answer('split', 'a1', local(1, 12, 1), {}, { output_tokens: 9000 }),
        ask('split', 'b', local(5, 12, 0), other), answer('split', 'b1', local(5, 12, 1), other),
      ))
      await update()
      expect(Object.keys(savedDay('2026-11-05').projects)).toEqual(['-work-other\0/work/other'])
      forgetKeptDays()
      // A log read earlier now names that folder. No turn of the split session changed.
      write(mainFile('grow', '-a-other'), jsonl(ask('grow', 'g', local(20, 12, 0), other), answer('grow', 'g1', local(20, 12, 1), other)))
      await update()
      expect(marked[1]).toEqual([nov(1), nov(5), nov(20)])
      expect(Object.keys(savedDay('2026-11-05').projects)).toEqual(['-a-other\0/work/other'])
    })

    it('reopens the day a second folder used to start on when an earlier exchange lands in it', async () => {
      const other = { cwd: '/work/other' }
      write(mainFile('split'), jsonl(
        ask('split', 'a', local(1, 12, 0)), answer('split', 'a1', local(1, 12, 1)),
        ask('split', 'b', local(5, 12, 0), other), answer('split', 'b1', local(5, 12, 1), other),
        ask('split', 'c', local(8, 12, 0)), answer('split', 'c1', local(8, 12, 1)),
      ))
      await update()
      forgetKeptDays()
      appendFileSync(mainFile('split'), jsonl(ask('split', 'd', local(3, 12, 0), other), answer('split', 'd1', local(3, 12, 1), other)))
      await update()
      expect(marked[1]).toEqual([nov(1), nov(3), nov(5), nov(8)])
      const perFolder = () => Object.fromEntries(['2026-11-03', '2026-11-05'].map(date => [date, Object.fromEntries(Object.values(savedDay(date).projects).map(p => [p.path, p.sessions]))]))
      const saved = perFolder()
      await fromNothing()
      expect(saved).toEqual(perFolder())
    })

    it('reopens nothing for a session in two folders when only its place in the file list changes', async () => {
      const other = { cwd: '/work/other' }
      session('lead', [local(2, 12, 0)], {}, '-a-first')
      write(mainFile('split'), jsonl(
        ask('split', 'a', local(1, 12, 0)), answer('split', 'a1', local(1, 12, 1)),
        ask('split', 'b', local(5, 12, 0), other), answer('split', 'b1', local(5, 12, 1), other),
      ))
      await update()
      const before = digests()['split']
      forgetKeptDays()
      unlinkSync(mainFile('lead', '-a-first'))
      await update()
      expect(digests()['split']).not.toBe(before)
      expect(marked[1]).toEqual([])
    })
  })

  it('reopens the day a session\'s exchange was asked on when it is taken back after a refusal, and only its answer fell on the next day', async () => {
    session('good', [local(1, 12, 0)])
    write(mainFile('turns'), jsonl(ask('turns', 'b', local(3, 23, 58)), answer('turns', 'b1', local(4, 0, 2))))
    await update()
    forgetKeptDays()
    unlinkSync(mainFile('turns'))
    session('turns', [local(7, 12, 0)], { server_tool_use: { web_search_requests: 0.5 } })
    await expect(update()).resolves.toMatchObject({ setAside: 1 })
    expect(marked[1]).toEqual([])
    unlinkSync(mainFile('turns'))
    session('turns', [local(7, 12, 0)])
    await update()
    expect(marked[2]).toEqual([nov(3), nov(4), nov(7)])
  })

  it('reopens every day kept for a session whose log lost its requests, even one its rows no longer show, and none of a refused one', async () => {
    session('good', [local(1, 12, 0)])
    session('turns', [local(4, 12, 0)])
    session('gone', [local(8, 12, 0)])
    await update()
    // Kept days that name one day more than the stored rows do, as a build from before this one can leave them.
    for (const id of ['turns', 'gone']) {
      const kept = stateRows('days:claude')[id]!
      database().prepare('UPDATE state SET value = ? WHERE key = ?').run(kept.replace('}', `,"${nov(id === 'turns' ? 20 : 21)}":"feedfacefeedface"}`), `days:claude\0${id}`)
    }
    unlinkSync(mainFile('turns'))
    session('turns', [local(4, 12, 0), local(4, 14, 0)], { server_tool_use: { web_search_requests: 0.5 } })
    write(mainFile('gone'), jsonl(ask('gone', 'b', local(8, 12, 0))))
    await expect(update()).resolves.toMatchObject({ setAside: 1 })
    expect(marked[1]).toEqual([nov(8), nov(21)])
    expect(Object.keys(stateRows('days:claude')).sort()).toEqual(['good', 'turns'])
  })

  it('stamps the kept days with the version, the time zone and the settings of the day history', async () => {
    // Late in the evening by the clock of Greenwich: already the next day in Tokyo.
    const iso = '2026-11-01T20:00:00Z'
    session('long', [iso])
    await update()
    const stamp = () => createHash('sha1').update(JSON.stringify([2, DAILY_CACHE_VERSION, currentTzKey(), aggregator.getDailyCacheConfigHash()])).digest('hex')
    const first = { stamp: state('days-stamp'), days: dayMaps()['long'] }
    expect(first).toEqual({ stamp: stamp(), days: [day(iso)] })
    vi.stubEnv('TZ', currentTzKey() === 'Asia/Tokyo' ? 'America/Los_Angeles' : 'Asia/Tokyo')
    restart()
    await refreshUsageDatabase()
    expect(state('days-stamp')).not.toBe(first.stamp)
    expect({ stamp: state('days-stamp'), days: dayMaps()['long'] }).toEqual({ stamp: stamp(), days: [day(iso)] })
    expect(dayMaps()['long']).not.toEqual(first.days)
  })

  it('stamps the kept days with every kind of price setting in use', async () => {
    session('one', ['2026-11-01T12:00:00Z'])
    try {
      models.setModelAliases({ mine: 'claude-sonnet-4-5' })
      models.setPriceOverrides({ priced: { input: 1, output: 2 } })
      models.setLocalModelSavings({ local: 'claude-opus-4-6' })
      models.setFlatRateModels(['flat'])
      const text = aggregator.getDailyCacheConfigHash()
      for (const name of ['mine', 'priced', 'local', 'flat']) expect(text).toContain(name)
      await update()
      expect(aggregator.getDailyCacheConfigHash()).toBe(text)
      expect(state('days-stamp')).toBe(createHash('sha1').update(JSON.stringify([2, DAILY_CACHE_VERSION, currentTzKey(), text])).digest('hex'))
    } finally { models.applyPricingConfig({}) }
  })

  it('reopens no day when a folder gains a git origin', async () => {
    const times: Record<string, string> = { a: '2026-11-05T12:00:00Z', b: '2026-11-06T12:00:00Z', c: '2026-11-07T12:00:00Z' }
    for (const [id, iso] of Object.entries(times)) session(id, [iso])
    await update()
    const kept = stateRows('days:claude')
    vi.spyOn(gitOrigin, 'projectOriginKey').mockImplementation(() => 'github.com/acme/app')
    // The log read first goes away: every other session is compared again, now with an origin on its folder.
    const lead = ranks()[0]!.id
    unlinkSync(mainFile(lead))
    await update()
    for (const id of Object.keys(times)) if (id !== lead) expect(stateRows('days:claude')[id]).toBe(kept[id])
    expect(marked[1]).toEqual([])
  })

  it('keeps the days waiting when the publish step itself fails', async () => {
    session('long', [local(1, 12, 0), local(5, 12, 0)])
    await update()
    appendFileSync(mainFile('long'), jsonl(ask('long', 'late', local(5, 15, 0)), answer('long', 'late-1', local(5, 15, 1))))
    restart()
    database().exec("CREATE TEMP TRIGGER fail BEFORE INSERT ON state WHEN new.key = 'snapshot:asOf' BEGIN SELECT RAISE(ABORT, 'blocked publish'); END")
    await expect(refreshUsageDatabase()).rejects.toThrow('blocked publish')
    expect(state('days-pending')).toBe(`[${nov(5)}]`)
    await update()
    expect(marked.at(-1)).toEqual([nov(5)])
  })

  it.each(['m1', 'm2'])('keeps refused session %s on the file its note names when two files carry its id', async bad => {
    // As in the second-update test: each session has a helper in the other's month, so one of the two has its
    // helper read ahead of its own log on the next start. Whichever it is, the refused one stays where it was.
    const broken = { server_tool_use: { web_search_requests: 0.5 } }
    session('m1', ['2026-10-10T12:00:00Z'], bad === 'm1' ? broken : {})
    helper('m1', 's1', ['2026-11-10T12:00:00Z'])
    session('m2', ['2026-11-12T12:00:00Z'], bad === 'm2' ? broken : {})
    helper('m2', 's2', ['2026-10-12T12:00:00Z'])
    await expect(update()).resolves.toMatchObject({ setAside: 1 })
    const note = () => JSON.stringify(setAsideSessions(database()).get(`claude\0${bad}`))
    const first = note()
    expect(JSON.parse(first).source).toBe(mainFile(bad))
    await expect(update()).resolves.toMatchObject({ setAside: 1 })
    expect(note()).toBe(first)
    expect(marked[1]).toEqual([])
  })

  it('starts the kept days afresh when they were made under other settings', async () => {
    session('one', ['2026-11-01T12:00:00Z'])
    session('long', ['2026-11-02T12:00:00Z', '2026-11-03T12:00:00Z'])
    await update()
    const kept = stateRows('days:claude')
    // As another time zone or day-history version would leave them: a stamp that is not ours, and days that mean nothing here.
    database().prepare("UPDATE state SET value = 'other' WHERE key = 'days-stamp'").run()
    database().prepare(`UPDATE state SET value = '{"20200101":"0000000000000000"}' WHERE key >= 'days:' AND key < 'days;'`).run()
    appendFileSync(mainFile('long'), jsonl(...exchange('long', 'long', 2, '2026-11-03T15:00:00Z')))
    await update()
    expect(marked[1]).toEqual([day('2026-11-03T15:00:00Z')])
    expect(stateRows('days:claude')['one']).toBe(kept['one'])
    expect(state('days-stamp')).not.toBe('other')
    await expectFreshBuildAgrees()
  })

  it('leaves the kept days unused when an ordinary command runs under other settings', async () => {
    session('one', ['2026-11-01T12:00:00Z'])
    session('long', ['2026-11-02T12:00:00Z', '2026-11-03T12:00:00Z'])
    await update()
    const kept = stateRows('days:claude')
    database().prepare("UPDATE state SET value = 'other' WHERE key = 'days-stamp'").run()
    appendFileSync(mainFile('long'), jsonl(...exchange('long', 'long', 2, '2026-11-03T15:00:00Z')))
    restart()
    await parseAllSessions(undefined, 'claude')
    // It stored the new rows. The days kept for them said nothing under its settings, so they are gone,
    // and the days of the session it did not touch stay for whoever made them.
    expect(callCount('long')).toBe(3)
    expect(stateRows('days:claude')).toEqual({ one: kept['one'] })
    expect(state('days-stamp')).toBe('other')
    await update()
    expect(marked.at(-1)).toEqual([day('2026-11-03T15:00:00Z')])
    await expectFreshBuildAgrees()
  })

  it('does not take a stored file that no longer holds the session', async () => {
    session('m1', ['2026-10-10T12:00:00Z'])
    helper('m1', 's1', ['2026-10-11T12:00:00Z'])
    session('far', ['2026-10-20T12:00:00Z'])
    await update()
    const before = { digests: digests(), files: sourceFiles() }
    // The row now points at a log that never held this session.
    database().prepare(`UPDATE sessions SET source_id = (SELECT id FROM sources WHERE path = ?) WHERE native_id = 'm1'`).run(mainFile('far'))
    await update()
    expect(digests()).toEqual(before.digests)
    expect(marked[1]).toEqual([])
    expect(callCount('m1')).toBe(1)
  })
})
