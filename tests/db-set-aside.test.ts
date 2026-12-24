import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { closeDbWriter, database } from '../src/db/connection.js'
import { setAsideSessions, writeParsedProjects } from '../src/db-writer.js'
import { refreshUsageDatabase, type WorkerBaseline } from '../src/db/refresh.js'
import { clearSessionCache, parseAllSessions, parsedTurnsToCachedTurns, refreshDbSessions } from '../src/parser.js'
import { amp, createAmpProvider } from '../src/providers/amp.js'
import { RetryableSourceError } from '../src/providers/types.js'
import seed from './fixtures/served/amp.js'
import { jsonl, write } from './fixtures/served/index.js'

let home: string

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'db-set-aside-'))
  const env = {
    HOME: home, CODEBURN_CACHE_DIR: join(home, 'cache'), CODEBURN_DB_PATH: join(home, 'usage.sqlite'),
    CLAUDE_CONFIG_DIR: join(home, '.claude'), CODEBURN_ARCHIVE: 'off', CODEBURN_PRICING_SNAPSHOT_ONLY: '1', ...await seed(home),
  }
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v)
  vi.spyOn(amp, 'discoverSessions').mockImplementation(createAmpProvider().discoverSessions)
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
  clearSessionCache()
})

afterEach(() => {
  clearSessionCache()
  closeDbWriter()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  rmSync(home, { recursive: true, force: true })
})

type Change = { time?: (iso: string) => unknown; usage?: Record<string, unknown>; content?: unknown[]; text?: string }

/// One Claude session of two calls. `change` damages it the way a tool update could.
function claude(id: string, change: Change = {}) {
  const time = change.time ?? ((iso: string) => iso)
  const stamp = (iso: string) => { const value = time(iso); return value === undefined ? {} : { timestamp: value } }
  const call = (message: string, iso: string) => ({
    type: 'assistant', sessionId: id, cwd: '/work/app', ...stamp(iso),
    message: {
      id: `${id}-${message}`, role: 'assistant', type: 'message', model: 'claude-sonnet-4-5',
      content: change.content ?? [{ type: 'text', text: change.text ?? 'done' }],
      usage: { input_tokens: 100, output_tokens: 20, ...change.usage },
    },
  })
  write(join(home, '.claude', 'projects', '-work-app', `${id}.jsonl`), jsonl(
    { type: 'user', sessionId: id, cwd: '/work/app', ...stamp('2026-09-20T10:00:00Z'), message: { role: 'user', content: 'hello' } },
    call('a', '2026-09-20T10:01:00Z'),
    call('b', '2026-09-20T10:02:00Z'),
  ))
}

function stored() {
  const db = database()
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  const calls = Object.fromEntries(db.prepare(`SELECT s.native_id id, count(c.id) n FROM sessions s JOIN providers p ON p.id=s.provider_id
    LEFT JOIN calls c ON c.session_id=s.id WHERE p.name='claude' GROUP BY s.id`).all().map(row => [row.id, row.n]))
  return {
    claude: calls,
    amp: db.prepare(`SELECT count(*) n FROM calls c JOIN providers p ON p.id=c.provider_id WHERE p.name='amp'`).get()!.n,
    ready: !!db.prepare("SELECT 1 FROM state WHERE key='snapshot:ready'").get(),
    aside: [...setAsideSessions(db)].map(([key, note]) => [key.split('\0')[1], note.reason]),
    unread: db.prepare("SELECT count(*) n FROM sources WHERE state='failed'").get()!.n,
    // Summary rows must describe the same sessions as the detail rows.
    rollup: db.prepare('SELECT sum(calls) n FROM day_totals').get()!.n,
    slices: db.prepare('SELECT count(DISTINCT session_id) n FROM report_slices').get()!.n,
  }
}

const state = (key: string) => database().prepare('SELECT value FROM state WHERE key = ?').get(key)?.value
const savedCalls = () => database().prepare(`SELECT sum(d.calls) n FROM saved_days d JOIN providers p ON p.id=d.provider_id
  WHERE p.name='claude'`).get()!.n
/// A count the table refuses and no repair covers: only token counts are repaired.
const BROKEN: Change = { usage: { server_tool_use: { web_search_requests: 0.5 } } }
const LONG = 'a first answer that is long enough that a later, shorter file is never read as an append. '.repeat(3)

describe('a session the database cannot hold', () => {
  it('names nothing when every session is stored', async () => {
    claude('good')
    const result = await refreshUsageDatabase()
    expect(result).not.toHaveProperty('setAside')
    expect(result).not.toHaveProperty('unreadFiles')
    expect(stored()).toEqual({ claude: { good: 2 }, amp: 3, ready: true, aside: [], unread: 0, rollup: 5, slices: 3 })
    expect(database().prepare("SELECT count(*) n FROM state WHERE key LIKE 'setaside:%'").get()!.n).toBe(0)
  })

  it.each([
    ['no time on any record', { time: () => undefined }, /NOT NULL constraint failed: calls\./],
    ['half a web search', BROKEN, /cannot store REAL value in INTEGER column calls\.web_search_requests/],
    ['an impossible token count', { usage: { input_tokens: 1e20 } }, /calls\.input_tokens is out of range/],
    ['a token count written as words', { usage: { input_tokens: 'many' } }, /calls\.input_tokens is text where a number belongs/],
    ['a token count written as text that is no plain number', { usage: { input_tokens: '1e3' } }, /calls\.input_tokens is text where a number belongs/],
    ['a token count written as text past any real count', { usage: { input_tokens: '9000000000000000' } }, /calls\.input_tokens is text where a number belongs/],
    ['a token count no sum could hold', { usage: { input_tokens: 9e15 } }, /calls\.input_tokens is out of range/],
  ] as Array<[string, Change, RegExp]>)('leaves out only the session with %s', async (_name, change, reason) => {
    claude('good')
    claude('bad', change)
    const result = await refreshUsageDatabase()
    expect(result).toMatchObject({ setAside: 1 })
    const first = stored()
    expect(first).toMatchObject({ claude: { good: 2 }, amp: 3, ready: true, unread: 0, rollup: 5, slices: 3 })
    expect(first.aside).toEqual([['bad', expect.stringMatching(reason)]])
    // A second pass over the same files does not offer the refused rows again: no insert is tried, the note is untouched.
    const note = state('setaside:claude\0bad')
    database().exec("CREATE TEMP TRIGGER untried BEFORE INSERT ON sessions WHEN new.native_id = 'bad' BEGIN SELECT RAISE(ABORT, 'offered again'); END")
    clearSessionCache()
    await expect(refreshUsageDatabase()).resolves.toMatchObject({ setAside: 1 })
    expect(stored()).toEqual(first)
    expect(state('setaside:claude\0bad')).toBe(note)
    database().exec('DROP TRIGGER untried')
    // A day later they are offered once more, refused again, and the note is renewed.
    const later = Date.now() + 25 * 60 * 60 * 1000
    vi.spyOn(Date, 'now').mockReturnValue(later)
    clearSessionCache()
    await expect(refreshUsageDatabase()).resolves.toMatchObject({ setAside: 1 })
    expect(JSON.parse(String(state('setaside:claude\0bad')))).toMatchObject({ at: later, reason: JSON.parse(String(note)).reason })
    expect(database().prepare("SELECT count(*) n FROM sessions WHERE native_id='bad'").get()!.n).toBe(0)
  })

  it('publishes the rest when one file cannot be read at all', async () => {
    claude('good')
    claude('bad', { content: [{ type: 'tool_use', id: 'toolu_1', input: {} }] })
    const result = await refreshUsageDatabase()
    expect(result).toMatchObject({ unreadFiles: 1 })
    expect(result).not.toHaveProperty('setAside')
    expect(stored()).toEqual({ claude: { good: 2 }, amp: 3, ready: true, aside: [], unread: 1, rollup: 5, slices: 3 })
  })

  it('keeps a stored session as it is when its log goes bad and reads it again when the log is whole', async () => {
    claude('good')
    claude('bad', { text: LONG })
    await refreshUsageDatabase()
    expect(stored()).toMatchObject({ claude: { good: 2, bad: 2 }, aside: [], rollup: 7, slices: 4 })
    expect(savedCalls()).toBe(4)
    clearSessionCache()
    claude('bad', { ...BROKEN, text: 'a shorter answer with half a search' })
    await expect(refreshUsageDatabase()).resolves.toMatchObject({ setAside: 1 })
    expect(stored()).toMatchObject({ claude: { good: 2, bad: 2 }, amp: 3, ready: true, rollup: 7, slices: 4 })
    expect(stored().aside).toHaveLength(1)
    expect(savedCalls()).toBe(4)
    clearSessionCache()
    claude('bad', { text: 'whole again' })
    const result = await refreshUsageDatabase()
    expect(result).not.toHaveProperty('setAside')
    expect(stored()).toEqual({ claude: { good: 2, bad: 2 }, amp: 3, ready: true, aside: [], unread: 0, rollup: 7, slices: 4 })
  })

  it('keeps publishing other tools from a worker', async () => {
    const worker: WorkerBaseline = {}
    claude('good')
    await refreshUsageDatabase(undefined, worker)
    claude('bad', BROKEN)
    await expect(refreshUsageDatabase(undefined, worker)).resolves.toMatchObject({ setAside: 1 })
    await expect(refreshUsageDatabase(undefined, worker)).resolves.toMatchObject({ setAside: 1 })
    expect(stored()).toMatchObject({ claude: { good: 2 }, amp: 3, ready: true, rollup: 5, slices: 3 })
  })

  it('still fails the whole refresh when the database itself refuses a write', async () => {
    claude('good')
    await refreshUsageDatabase()
    const before = { generation: state('snapshot:generation'), ...stored() }
    database().exec("CREATE TEMP TRIGGER full BEFORE INSERT ON calls BEGIN SELECT RAISE(ABORT, 'disk full'); END")
    clearSessionCache()
    claude('other')
    await expect(refreshUsageDatabase()).rejects.toThrow('disk full')
    database().exec('DROP TRIGGER full')
    expect({ generation: state('snapshot:generation'), ...stored() }).toEqual(before)
  })

  it('keeps a stored session as it is when its file can no longer be read', async () => {
    claude('good')
    claude('bad', { text: LONG })
    await refreshUsageDatabase()
    expect(stored()).toMatchObject({ claude: { good: 2, bad: 2 }, unread: 0, rollup: 7 })
    clearSessionCache()
    claude('bad', { content: [{ type: 'tool_use', id: 'toolu_1', input: {} }] })
    await expect(refreshUsageDatabase()).resolves.toMatchObject({ unreadFiles: 1 })
    expect(stored()).toMatchObject({ claude: { good: 2, bad: 2 }, amp: 3, ready: true, aside: [], unread: 1, rollup: 7, slices: 4 })
    expect(savedCalls()).toBe(4)
  })

  it('stops, and keeps the last generation, when most of a tool is refused at once', async () => {
    const ids = Array.from({ length: 24 }, (_, i) => `s${i}`)
    // Each rewrite is shorter than the one before, so none is read as an append.
    for (const id of ids) claude(id, { text: LONG + LONG + LONG })
    await refreshUsageDatabase()
    const before = { generation: state('snapshot:generation'), ...stored() }
    expect(Object.keys(before.claude)).toHaveLength(24)
    clearSessionCache()
    for (const id of ids.slice(0, 22)) claude(id, { ...BROKEN, text: LONG + LONG })
    await expect(refreshUsageDatabase()).rejects.toThrow(/21 of 24 claude sessions were refused in one pass/)
    expect({ generation: state('snapshot:generation'), ...stored() }).toEqual(before)
    // A few bad sessions among many are only noted, and stay as they are stored.
    clearSessionCache()
    for (const id of ids.slice(3, 22)) claude(id, { text: LONG })
    await expect(refreshUsageDatabase()).resolves.toMatchObject({ setAside: 3 })
    expect(Object.keys(stored().claude)).toHaveLength(24)
    expect(stored().rollup).toBe(before.rollup)
  })

  it('stops when most of a tool cannot be read at once', async () => {
    const ids = Array.from({ length: 24 }, (_, i) => `s${i}`)
    for (const id of ids) claude(id, { text: LONG })
    await refreshUsageDatabase()
    const before = { generation: state('snapshot:generation'), ...stored() }
    clearSessionCache()
    for (const id of ids.slice(0, 22)) claude(id, { content: [{ type: 'tool_use', id: 'toolu_1', input: {} }] })
    // A partial scan in between records nothing about them, so the complete scan still sees them fail for the first time.
    await parseAllSessions({ start: new Date('2026-09-19T00:00:00Z'), end: new Date('2026-09-22T00:00:00Z') }, 'claude')
    expect({ generation: state('snapshot:generation'), ...stored() }).toEqual(before)
    clearSessionCache()
    await expect(refreshUsageDatabase()).rejects.toThrow(/22 of 24 claude files could not be read in one pass/)
    expect({ generation: state('snapshot:generation'), ...stored() }).toEqual(before)
  })

  it('writes nothing about unreadable files when a full scan turns out partial', async () => {
    const ids = Array.from({ length: 24 }, (_, i) => `s${i}`)
    for (const id of ids) claude(id, { text: LONG })
    await refreshUsageDatabase()
    const before = { generation: state('snapshot:generation'), ...stored() }
    clearSessionCache()
    for (const id of ids.slice(0, 22)) claude(id, { content: [{ type: 'tool_use', id: 'toolu_1', input: {} }] })
    // A transcript that is gone by the time it is read makes an ordinary full scan partial.
    const gone = join(home, '.claude', 'projects', '-work-app', 'gone.jsonl')
    symlinkSync(join(home, 'nowhere'), gone)
    await parseAllSessions(undefined, 'all')
    expect({ generation: state('snapshot:generation'), ...stored() }).toEqual(before)
    rmSync(gone)
    clearSessionCache()
    await expect(refreshUsageDatabase()).rejects.toThrow(/22 of 24 claude files could not be read in one pass/)
    expect({ generation: state('snapshot:generation'), ...stored() }).toEqual(before)
  })

  it('stops on a first load when most of a tool cannot be read', async () => {
    const ids = Array.from({ length: 24 }, (_, i) => `s${i}`)
    for (const id of ids.slice(0, 22)) claude(id, { content: [{ type: 'tool_use', id: 'toolu_1', input: {} }] })
    for (const id of ids.slice(22)) claude(id)
    await expect(refreshUsageDatabase()).rejects.toThrow(/22 of 24 claude files could not be read in one pass/)
    expect(state('snapshot:ready')).toBeUndefined()
  })

  it('sets aside many bad sessions when they are less than half of a tool', async () => {
    const ids = Array.from({ length: 46 }, (_, i) => `s${i}`)
    for (const id of ids.slice(0, 25)) claude(id)
    for (const id of ids.slice(25)) claude(id, BROKEN)
    await expect(refreshUsageDatabase()).resolves.toMatchObject({ setAside: 21 })
    expect(Object.keys(stored().claude)).toHaveLength(25)
  })

  it('does not count a session it already knows when it is offered again', async () => {
    const ids = Array.from({ length: 30 }, (_, i) => `s${i}`)
    for (const id of ids.slice(22)) claude(id)
    for (const id of ids.slice(0, 11)) claude(id, BROKEN)
    await expect(refreshUsageDatabase()).resolves.toMatchObject({ setAside: 11 })
    clearSessionCache()
    for (const id of ids.slice(11, 22)) claude(id, BROKEN)
    await expect(refreshUsageDatabase()).resolves.toMatchObject({ setAside: 22 })
    // A day later all 22 are offered at once, which is more than 20 and more than half of the 30.
    const later = Date.now() + 25 * 60 * 60 * 1000
    vi.spyOn(Date, 'now').mockReturnValue(later)
    clearSessionCache()
    await expect(refreshUsageDatabase()).resolves.toMatchObject({ setAside: 22 })
    expect([...setAsideSessions(database()).values()].every(note => note.at === later)).toBe(true)
    expect(Object.keys(stored().claude)).toHaveLength(8)
  })

  it('offers a refused session again after a day in a worker', async () => {
    const worker: WorkerBaseline = {}
    claude('good')
    await refreshUsageDatabase(undefined, worker)
    claude('bad', BROKEN)
    await expect(refreshUsageDatabase(undefined, worker)).resolves.toMatchObject({ setAside: 1 })
    const note = state('setaside:claude\0bad')
    await expect(refreshUsageDatabase(undefined, worker)).resolves.toMatchObject({ setAside: 1 })
    expect(state('setaside:claude\0bad')).toBe(note)
    const later = Date.now() + 25 * 60 * 60 * 1000
    vi.spyOn(Date, 'now').mockReturnValue(later)
    await expect(refreshUsageDatabase(undefined, worker)).resolves.toMatchObject({ setAside: 1 })
    expect(JSON.parse(String(state('setaside:claude\0bad')))).toMatchObject({ at: later })
  })

  it('goes on without a tool whose read is put off, keeps what is stored of it and reads it with the next update', async () => {
    claude('good')
    await refreshUsageDatabase()
    const amps = stored().amp
    const thread = join(home, 'amp', 'threads', 'T-a.json')
    writeFileSync(thread, readFileSync(thread, 'utf8') + '\n')
    claude('new')
    const parse = vi.spyOn(amp, 'createSessionParser').mockImplementation(() => { throw new RetryableSourceError('try again') })
    clearSessionCache()
    await expect(refreshUsageDatabase()).resolves.toMatchObject({ pass: 'all', waitMs: 1000 })
    expect(stored().amp).toEqual(amps)
    expect(Object.keys(stored().claude)).toEqual(['good', 'new'])
    // Nothing has changed since, and the tool is asked once more all the same.
    parse.mockRestore()
    clearSessionCache()
    const again = await refreshUsageDatabase()
    expect(again).toMatchObject({ pass: 'all' })
    expect(again).not.toHaveProperty('waitMs')
    expect(stored().amp).toEqual(amps)
    clearSessionCache()
    await expect(refreshUsageDatabase()).resolves.toMatchObject({ pass: 'none' })
  })

  it('leaves a partial scan to fail as a whole, with the snapshot untouched', async () => {
    claude('good')
    await refreshUsageDatabase()
    const before = { generation: state('snapshot:generation'), ...stored() }
    claude('bad', BROKEN)
    clearSessionCache()
    await parseAllSessions({ start: new Date('2026-09-19T00:00:00Z'), end: new Date('2026-09-22T00:00:00Z') }, 'claude')
    expect({ generation: state('snapshot:generation'), ...stored() }).toEqual(before)
  })

  it('writes nothing about an unreadable file in a partial scan', async () => {
    claude('good')
    await refreshUsageDatabase()
    const before = { generation: state('snapshot:generation'), ...stored() }
    claude('worse', { content: [{ type: 'tool_use', id: 'toolu_1', input: {} }] })
    clearSessionCache()
    await parseAllSessions({ start: new Date('2026-09-19T00:00:00Z'), end: new Date('2026-09-22T00:00:00Z') }, 'claude')
    expect(stored().unread).toBe(0)
    expect({ generation: state('snapshot:generation'), ...stored() }).toEqual(before)
  })

  it('reports a stored turn that went missing as a fault in the database', async () => {
    const file = join(home, '.claude', 'projects', '-work-app', 'two.jsonl')
    const line = (type: string, iso: string, message: unknown) => ({ type, sessionId: 'two', cwd: '/work/app', timestamp: iso, message })
    const answer = (id: string) => ({ id, role: 'assistant', type: 'message', model: 'claude-sonnet-4-5',
      content: [{ type: 'text', text: 'done' }], usage: { input_tokens: 100, output_tokens: 20 } })
    const lines = [
      line('user', '2026-09-20T10:00:00Z', { role: 'user', content: 'first' }), line('assistant', '2026-09-20T10:01:00Z', answer('a')),
      line('user', '2026-09-20T10:02:00Z', { role: 'user', content: 'second' }), line('assistant', '2026-09-20T10:03:00Z', answer('b')),
    ]
    write(file, jsonl(...lines))
    await refreshUsageDatabase()
    expect(database().prepare("SELECT count(*) n FROM turns t JOIN sessions s ON s.id=t.session_id WHERE s.native_id='two'").get()!.n).toBe(2)
    database().exec("DELETE FROM turns WHERE ordinal = 1 AND session_id = (SELECT id FROM sessions WHERE native_id='two')")
    clearSessionCache()
    write(file, jsonl(...lines, line('assistant', '2026-09-20T10:04:00Z', answer('c'))))
    await expect(refreshUsageDatabase()).rejects.toThrow(/Stored turn 1 of claude session two is missing/)
    expect(setAsideSessions(database()).size).toBe(0)
  })
})

describe('a call two sessions claim', () => {
  async function fixture() {
    const [project] = await refreshDbSessions('amp')
    const source = project!.sessions[0]!
    const turns = project!.sessions.flatMap(s => s.turns)
    for (const turn of turns) for (const call of turn.assistantCalls) call.provider = 'codex'
    const file = { fingerprint: { dev: 1, ino: 1, sizeBytes: 120, mtimeMs: 100 }, turns: parsedTurnsToCachedTurns(turns), mcpInventory: [] }
    const calls = turns.flatMap(turn => turn.assistantCalls.map(call => ({ ...turn, assistantCalls: [call] })))
    expect(calls).toHaveLength(3)
    const session = (id: string, turns: typeof calls) => ({ ...source, sessionId: id, turns })
    const store = (sessions: ReturnType<typeof session>[]) => writeParsedProjects([{ ...project!, sessions }], {
      allTime: true, walked: ['codex'], failed: [], sections: { codex: { envFingerprint: '', files: { f: file } } },
      discovered: [{ path: 'f', project: 'app', provider: 'codex' }],
    }, true)
    const owners = () => database().prepare(`SELECT s.native_id id, count(*) n FROM calls c JOIN sessions s ON s.id=c.session_id
      JOIN providers p ON p.id=c.provider_id WHERE p.name='codex' GROUP BY s.id ORDER BY 1`).all()
    return { calls, session, store, owners }
  }

  it('moves to its new owner even when the new owner is written first', async () => {
    const { calls, session, store, owners } = await fixture()
    await store([session('A', calls.slice(0, 2))])
    expect(owners()).toEqual([{ id: 'A', n: 2 }])
    await store([session('B', [calls[0]!]), session('A', [calls[1]!])])
    expect(owners()).toEqual([{ id: 'A', n: 1 }, { id: 'B', n: 1 }])
    expect(setAsideSessions(database()).size).toBe(0)
    expect(database().prepare('PRAGMA foreign_key_check').all()).toEqual([])
  })

  it('follows a chain of moves through three sessions', async () => {
    const { calls, session, store, owners } = await fixture()
    const [x, y, z] = calls
    await store([session('B', [x!]), session('A', [y!])])
    expect(owners()).toEqual([{ id: 'A', n: 1 }, { id: 'B', n: 1 }])
    // C waits for B, and B waits for A.
    await store([session('C', [x!]), session('B', [y!]), session('A', [z!])])
    expect(owners()).toEqual([{ id: 'A', n: 1 }, { id: 'B', n: 1 }, { id: 'C', n: 1 }])
    expect(database().prepare(`SELECT s.native_id id, c.dedup_key k FROM calls c JOIN sessions s ON s.id=c.session_id
      WHERE s.native_id IN ('A','B','C') ORDER BY 1`).all().map(row => [row.id, row.k]))
      .toEqual([['A', z!.assistantCalls[0]!.deduplicationKey], ['B', y!.assistantCalls[0]!.deduplicationKey], ['C', x!.assistantCalls[0]!.deduplicationKey]])
    expect(setAsideSessions(database()).size).toBe(0)
    expect(database().prepare('PRAGMA foreign_key_check').all()).toEqual([])
  })

  it('leaves those that wait for a refused session as they are stored', async () => {
    const { calls, session, store, owners } = await fixture()
    const [x, y] = calls
    await store([session('B', [x!]), session('A', [y!])])
    const bad = { ...y!, assistantCalls: [{ ...y!.assistantCalls[0]!, usage: { ...y!.assistantCalls[0]!.usage, webSearchRequests: 0.5 } }] }
    // C waits for B, B waits for A, and A is refused for a value of its own.
    await store([session('C', [x!]), session('B', [y!]), session('A', [bad])])
    expect(owners()).toEqual([{ id: 'A', n: 1 }, { id: 'B', n: 1 }])
    expect([...setAsideSessions(database()).keys()]).toEqual(['codex\0A', 'codex\0B', 'codex\0C'])
    // A is whole again, and a day later so are the others.
    await store([session('C', [x!]), session('B', [y!]), session('A', [calls[2]!])])
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 25 * 60 * 60 * 1000)
    await store([session('C', [x!]), session('B', [y!]), session('A', [calls[2]!])])
    expect(owners()).toEqual([{ id: 'A', n: 1 }, { id: 'B', n: 1 }, { id: 'C', n: 1 }])
    expect(setAsideSessions(database()).size).toBe(0)
    expect(database().prepare('PRAGMA foreign_key_check').all()).toEqual([])
  })

  it('counts each call once when the one holding a call is refused later in line', async () => {
    const { calls, session, store, owners } = await fixture()
    const [x, y] = calls
    await store([session('H', [x!]), session('G', [y!])])
    // W waits for H. H wants a call G keeps, so H is refused and stays as it is stored, with W's call.
    await store([session('W', [x!]), session('H', [y!]), session('G', [y!])])
    expect(owners()).toEqual([{ id: 'G', n: 1 }, { id: 'H', n: 1 }])
    expect([...setAsideSessions(database()).keys()]).toEqual(['codex\0H', 'codex\0W'])
    expect(database().prepare('PRAGMA foreign_key_check').all()).toEqual([])
  })

  it('leaves two sessions that swap calls as they are stored, until one of them has another call', async () => {
    const { calls, session, store, owners } = await fixture()
    const [x, y] = calls
    await store([session('A', [x!]), session('B', [y!])])
    await store([session('A', [y!]), session('B', [x!])])
    expect(owners()).toEqual([{ id: 'A', n: 1 }, { id: 'B', n: 1 }])
    expect([...setAsideSessions(database()).keys()]).toEqual(['codex\0A', 'codex\0B'])
    await store([session('A', [calls[2]!]), session('B', [x!])])
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 25 * 60 * 60 * 1000)
    await store([session('A', [calls[2]!]), session('B', [x!])])
    expect(owners()).toEqual([{ id: 'A', n: 1 }, { id: 'B', n: 1 }])
    expect(setAsideSessions(database()).size).toBe(0)
    expect(database().prepare('PRAGMA foreign_key_check').all()).toEqual([])
  })

  /// Counts every attempt to write a call row, including the ones undone afterwards.
  function callWrites() {
    let n = 0
    database().function('tick', () => { n++; return 0 })
    database().exec('CREATE TEMP TRIGGER tick_calls BEFORE INSERT ON calls BEGIN SELECT tick(); END')
    return () => n
  }

  it.each([
    [15, 30, undefined],
    [40, 61, /21 of 41 codex sessions were refused in one pass/],
  ])('tries each of %i sessions waiting for one holder twice at most', async (n, most, stop) => {
    const { calls, session, store, owners } = await fixture()
    const [x, y] = calls
    const own = (i: number) => ({ ...y!, assistantCalls: [{ ...y!.assistantCalls[0]!, deduplicationKey: `own-${i}` }] })
    const ids = Array.from({ length: n }, (_, i) => `W${String(i).padStart(2, '0')}`)
    await store([...ids.map((id, i) => session(id, [own(i)])), session('H', [x!])])
    expect(owners()).toHaveLength(n + 1)
    const writes = callWrites()
    const again = store([...ids.map(id => session(id, [x!])), session('H', [x!])])
    if (stop) {
      await expect(again).rejects.toThrow(stop)
      expect(owners()).toHaveLength(n + 1)
    } else {
      await again
      // Each stays with the call it is stored with.
      expect(owners()).toHaveLength(n + 1)
      expect(setAsideSessions(database()).size).toBe(n)
    }
    expect(writes()).toBe(most)
  })

  it('sets the later session aside when both still claim it', async () => {
    const { calls, session, store, owners } = await fixture()
    await store([session('A', calls.slice(0, 2))])
    await store([session('B', [calls[0]!]), session('A', calls.slice(0, 2))])
    expect(owners()).toEqual([{ id: 'A', n: 2 }])
    expect([...setAsideSessions(database())].map(([key, note]) => [key, note.reason]))
      .toEqual([['codex\0B', expect.stringMatching(/UNIQUE constraint failed: calls\.source_id, calls\.dedup_hash/)]])
  })
})
