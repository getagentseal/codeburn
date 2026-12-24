import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { clearSessionCache, parseAllSessions, refreshDbSessions, withColdFirstPaintFloor } from '../src/parser.js'
import { closeDbWriter, database } from '../src/db/connection.js'
import { mirrorStoredCheckpoints, syncDailyHistory, writeParsedProjects } from '../src/db-writer.js'
import { codexCacheFileName, CODEX_CACHE_VERSION } from '../src/codex-cache.js'
import { cursorCacheFileName, CURSOR_CACHE_VERSION } from '../src/cursor-cache.js'
import { cursorImportPath, removeCursorImport } from '../src/cursor-import.js'
import { emptyCache, emptyModelStats } from '../src/daily-cache.js'
import { loadCache } from '../src/session-cache.js'
import { CALL_FLAGS } from '../src/db-schema.js'
import { amp as ampProvider, createAmpProvider } from '../src/providers/amp.js'
import { write, jsonl } from './fixtures/served/index.js'
import { identityLogPath } from '../src/claude-identity.js'
import amp from './fixtures/served/amp.js'

let home: string
const day = { start: new Date('2026-09-21T00:00:00Z'), end: new Date('2026-09-21T23:59:59Z') }
const countCalls = () => database().prepare('SELECT count(*) AS n FROM calls').get()!.n
const markReady = () => database().exec("INSERT INTO state(key, value) VALUES ('snapshot:ready', 'yes')")
const ready = () => database().prepare("SELECT value FROM state WHERE key = 'snapshot:ready'").get()?.value

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'db-writer-'))
  Object.assign(process.env, {
    HOME: home, CODEBURN_CACHE_DIR: join(home, 'cache'), CODEBURN_DB_PATH: join(home, 'usage.sqlite'),
    CODEBURN_ARCHIVE: 'off', CODEBURN_PRICING_SNAPSHOT_ONLY: '1', ...await amp(home),
  })
  // The registry captures Amp's data roots at module initialization.
  vi.spyOn(ampProvider, 'discoverSessions').mockImplementation(createAmpProvider().discoverSessions)
  clearSessionCache()
})

afterEach(() => {
  vi.restoreAllMocks()
  closeDbWriter()
  clearSessionCache()
  rmSync(home, { recursive: true, force: true })
})

describe('SQLite session publication', () => {
  it('seeds warm provider checkpoints once and drops coverage on import removal', async () => {
    const cache = join(home, 'cache')
    const resumeState = {
      sessionId: 'native', forkedFromId: '', prevInput: 0, prevCached: 0, prevCacheWrite: 0, prevOutput: 0,
      prevReasoning: 0, pendingUserMessage: '', pendingOutputChars: 0, pendingLocAdded: 0, pendingLocRemoved: 0,
      pendingEditFailed: 0, estCounter: 0, turnCounter: 0, currentTurnId: '', pendingTools: ['Read'],
    }
    write(join(cache, codexCacheFileName()), JSON.stringify({
      version: CODEX_CACHE_VERSION, files: { [join(home, 'rollout')]: { resumeOffset: 55, resumeState } },
    }))
    write(join(cache, cursorCacheFileName()), JSON.stringify({
      version: CURSOR_CACHE_VERSION, dbPath: join(home, 'cursor'), dbMtimeMs: 42, dbSizeBytes: 16,
      lookbackFloor: day.start.toISOString(), calls: [],
    }))
    write(cursorImportPath(), JSON.stringify({ version: 1, ranges: [day], events: [] }))
    await mirrorStoredCheckpoints()
    const db = database()
    expect(db.prepare('SELECT resume_offset FROM source_resume').get()?.resume_offset).toBe(55)
    expect(db.prepare('SELECT value FROM source_resume_items').get()?.value).toBe('Read')
    expect(db.prepare("SELECT covered_from FROM sources WHERE kind = 'results-db'").get()?.covered_from).toBe(+day.start)
    expect(db.prepare('SELECT start_ms FROM import_coverage').get()?.start_ms).toBe(+day.start)
    markReady()
    await mirrorStoredCheckpoints()
    expect(ready()).toBe('yes')
    await removeCursorImport()
    expect(ready()).toBeUndefined()
    expect(db.prepare('SELECT * FROM import_coverage').all()).toEqual([])
  })

  it('does not delete data for an old report that starts at epoch', async () => {
    await refreshDbSessions('amp')
    expect(countCalls()).toBe(3)
    markReady()
    expect(await parseAllSessions({ start: new Date(0), end: new Date('2000-01-01') }, 'amp')).toEqual([])
    expect(countCalls()).toBe(3)
    expect(ready()).toBe('yes')
  })

  it('stores the complete spanning session while preserving the original report slice', async () => {
    const projects = await parseAllSessions(day, 'amp')
    expect(projects.flatMap(p => p.sessions).reduce((n, s) => n + s.apiCalls, 0)).toBe(2)
    expect(countCalls()).toBe(3)
    expect(database().prepare('SELECT sum(calls) AS n FROM day_totals').get()!.n).toBe(3)
    expect(database().prepare('PRAGMA foreign_key_check').all()).toEqual([])
  })

  it('replays appends on a date-window refresh without dropping the other day', async () => {
    await refreshDbSessions('amp')
    markReady()
    const source = join(home, 'amp', 'threads', 'T-a.json')
    const thread = JSON.parse(readFileSync(source, 'utf8'))
    const last = thread.messages.at(-1)
    thread.messages.push(thread.messages[0], { ...last, messageId: 3, usage: { ...last.usage, timestamp: '2026-09-21T16:00:00Z' } })
    writeFileSync(source, JSON.stringify(thread))
    await parseAllSessions(day, 'amp')
    expect(countCalls()).toBe(4)
    expect(ready()).toBeUndefined()
    expect(database().prepare('SELECT sum(calls) AS n FROM day_totals').get()!.n).toBe(4)
  })

  it('keeps the session of a deleted log, marked only after a successful unbounded scan, and bypasses a hot report memo', async () => {
    await refreshDbSessions('amp')
    markReady()
    await refreshDbSessions('amp')
    expect(ready()).toBe('yes')
    unlinkSync(join(home, 'amp', 'threads', 'T-b.json'))
    const kept = () => database().prepare('SELECT native_id AS id FROM sessions WHERE retained_since IS NOT NULL').all()
    await parseAllSessions(day, 'amp')
    expect(countCalls()).toBe(3)
    expect(kept()).toEqual([])
    await refreshDbSessions('amp')
    expect(countCalls()).toBe(3)
    expect(kept()).toEqual([{ id: 'T-b' }])
    expect(ready()).toBeUndefined()
    expect(database().prepare('PRAGMA foreign_key_check').all()).toEqual([])
  })

  it('resolves a session root and clears it when the parent disappears', async () => {
    const projects = await refreshDbSessions('amp')
    const cache = await loadCache(undefined, true, 'amp')
    const [child, parent] = projects.flatMap(p => p.sessions)
    const publish = () => writeParsedProjects(projects, {
      allTime: true, walked: ['amp'], failed: [], sections: cache.providers, discovered: [],
    }, true)
    child!.parentSessionId = parent!.sessionId
    await publish()
    const root = database().prepare(`SELECT root.native_id AS name FROM sessions child
      LEFT JOIN sessions root ON child.root_session_id = root.id WHERE child.native_id = ?`)
    expect(root.get(child!.sessionId)?.name).toBe(parent!.sessionId)
    delete child!.parentSessionId
    await publish()
    expect(root.get(child!.sessionId)?.name).toBeNull()
  })

  it('allows a source correction to transfer a request to a renamed session', async () => {
    const projects = await refreshDbSessions('amp')
    const cache = await loadCache(undefined, true, 'amp')
    projects[0]!.sessions[0]!.sessionId = 'corrected-id'
    await writeParsedProjects(projects, {
      allTime: true, walked: ['amp'], failed: [], sections: cache.providers, discovered: [],
    }, true)
    expect(database().prepare('SELECT count(*) AS n FROM sessions').get()!.n).toBe(2)
    expect(database().prepare("SELECT 1 FROM sessions WHERE native_id = 'corrected-id'").get()).toBeTruthy()
    expect(countCalls()).toBe(3)
  })

  it('refuses to publish a deliberately partial first paint', async () => {
    await refreshDbSessions('amp')
    await expect(withColdFirstPaintFloor(new Date('2099-01-01'), () => refreshDbSessions('amp'), true))
      .rejects.toThrow('Incomplete')
    expect(countCalls()).toBe(3)
  })

  it('allows an explicit refresh when the provider has no sources', async () => {
    unlinkSync(join(home, 'amp', 'threads', 'T-b.json'))
    unlinkSync(join(home, 'amp', 'threads', 'T-a.json'))
    expect(await refreshDbSessions('amp')).toEqual([])
    expect(countCalls()).toBe(0)
  })

  it('backfills corrections from a warm cache and resolves an account switch between calls', async () => {
    const configDir = join(home, '.claude')
    process.env.CLAUDE_CONFIG_DIR = configDir
    const source = join(configDir, 'projects', '-work-app', 'session.jsonl')
    const assistant = (id: string, timestamp: string, text: string) => ({
      type: 'assistant', sessionId: 'session', timestamp, cwd: '/work/app',
      message: { id, role: 'assistant', type: 'message', model: 'claude-sonnet-4-5',
        content: [{ type: 'text', text }], usage: { input_tokens: 100, output_tokens: 20 } },
    })
    write(source, jsonl(
      { type: 'user', sessionId: 'session', timestamp: '2026-09-20T10:00:00Z', cwd: '/work/app', message: { role: 'user', content: 'hello' } },
      assistant('first', '2026-09-20T10:01:00Z', 'I was wrong.'),
      assistant('second', '2026-09-21T11:01:00Z', 'Okay.'),
    ))
    write(identityLogPath(), JSON.stringify({ version: 1, entries: [
      { configDir, accountHash: 'first', label: 'One', observedAt: '2026-09-19T00:00:00Z' },
      { configDir, accountHash: 'second', label: 'Two', observedAt: '2026-09-21T00:00:00Z' },
    ] }))
    delete process.env.CODEBURN_DB_PATH
    await parseAllSessions(undefined, 'claude')
    process.env.CODEBURN_DB_PATH = join(home, 'warm.sqlite')
    await refreshDbSessions('claude')
    expect(countCalls()).toBe(2)
    expect(database().prepare('SELECT count(*) AS n FROM self_corrections').get()!.n).toBe(1)
    expect(database().prepare('SELECT account_key FROM calls JOIN accounts ON accounts.id=calls.account_id ORDER BY calls.ts').all())
      .toEqual([{ account_key: 'first' }, { account_key: 'second' }])
    markReady()
    await refreshDbSessions('claude')
    expect(ready()).toBe('yes')
    await parseAllSessions({ start: new Date(0), end: new Date('2000-01-01') }, 'claude')
    expect(countCalls()).toBe(2)
  })

  it('keeps rows on discovery failure and rejects an incomplete explicit sync', async () => {
    await refreshDbSessions('amp')
    const context = { allTime: true, walked: ['amp'], failed: ['amp'], sections: {}, discovered: [] }
    await writeParsedProjects([], context, false)
    await expect(writeParsedProjects([], context, true)).rejects.toThrow('Incomplete')
    expect(countCalls()).toBe(3)
  })

  it('rolls back a failed mark and propagates the error on explicit sync', async () => {
    await refreshDbSessions('amp')
    database().exec("CREATE TEMP TRIGGER fail_mark AFTER UPDATE OF retained_since ON sessions BEGIN SELECT RAISE(ABORT, 'disk full'); END")
    const kept = () => database().prepare('SELECT count(*) AS n FROM sessions WHERE retained_since IS NOT NULL').get()!.n
    unlinkSync(join(home, 'amp', 'threads', 'T-b.json'))
    await expect(refreshDbSessions('amp')).rejects.toThrow('disk full')
    expect([countCalls(), kept()]).toEqual([3, 0])
    database().exec('DROP TRIGGER fail_mark')
    await refreshDbSessions('amp')
    expect([countCalls(), kept()]).toEqual([3, 1])
  })
})

it('persists zero estimates and distinguishes explicit values from defaults', async () => {
  const projects = await refreshDbSessions('amp')
  const call = projects[0]!.sessions[0]!.turns[0]!.assistantCalls[0]!
  Object.assign(call, {
    costBasis: undefined, isEstimated: true, isLocalSavings: true, costUSD: 0, cwd: '/work',
    estimatedCostUSD: 0, savingsUSD: 0, requestCount: 1, cacheCreationOneHourTokens: 0,
  })
  const context = { allTime: true, walked: ['amp'], failed: [], sections: {}, discovered: [] }
  await writeParsedProjects(projects, context, true)
  const row = database().prepare('SELECT report_flags, estimated_cost_usd FROM calls WHERE dedup_key=?').get(call.deduplicationKey)!
  expect(row.estimated_cost_usd).toBe(0)
  expect(row.report_flags).toBe(CALL_FLAGS.estimated | CALL_FLAGS.localSavings | CALL_FLAGS.cwd |
    CALL_FLAGS.estimatedCost | CALL_FLAGS.savings | CALL_FLAGS.requestCount | CALL_FLAGS.oneHour)
})

it('never discards prior days on a partial daily-cache save', async () => {
  const entry = {
    ...emptyModelStats(), date: '2026-09-20', cost: 5, calls: 5, sessions: 1,
    editTurns: 0, oneShotTurns: 0, models: {}, categories: {},
    providers: { amp: { calls: 5, cost: 5, savingsUSD: 0 } },
  }
  const full = { ...emptyCache(), complete: true, days: [entry, { ...entry, date: '2026-09-21' }] }
  await syncDailyHistory(full, 'test')
  await syncDailyHistory({ ...full, complete: false, days: [
    { ...entry, calls: 1, providers: { amp: { calls: 1, cost: 1, savingsUSD: 0 } } },
  ] }, 'test')
  for (const table of ['saved_days', 'saved_whole_days']) {
    expect(database().prepare(`SELECT sum(calls) AS n FROM ${table}`).get()!.n).toBe(10)
  }
})
