import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { emptyCache, emptyModelStats, type DailyCache, type DailyEntry } from '../src/daily-cache.js'
import { closeDbWriter, database } from '../src/db/connection.js'
import { DB_CWD, DB_SLICE, setAsideSessions, syncDailyHistory } from '../src/db-writer.js'
import { refreshUsageDatabase, type WorkerBaseline } from '../src/db/refresh.js'
import * as repair from '../src/db/token-repair.js'
import { repairTokenCounts, wholeTokens } from '../src/db/token-repair.js'
import { collectLiveSessionInputs, LIVE_WINDOW_SECONDS } from '../src/live-sessions.js'
import { clearSessionCache, parseAllSessions } from '../src/parser.js'
import { amp, createAmpProvider } from '../src/providers/amp.js'
import { codex, createCodexProvider } from '../src/providers/codex.js'
import type { ProjectSummary } from '../src/types.js'
import { forgetInputs } from './db-forget-inputs.js'
import seed from './fixtures/served/amp.js'
import { jsonl, write } from './fixtures/served/index.js'

let home: string
const homes: string[] = []

/// A new, empty home with its own database. A test can ask for a second one.
async function fresh() {
  clearSessionCache()
  closeDbWriter()
  home = mkdtempSync(join(tmpdir(), 'db-token-repair-'))
  homes.push(home)
  const env = {
    HOME: home, CODEBURN_CACHE_DIR: join(home, 'cache'), CODEBURN_DB_PATH: join(home, 'usage.sqlite'),
    CLAUDE_CONFIG_DIR: join(home, '.claude'), CODEX_HOME: join(home, 'codex'), KIMI_CODE_HOME: join(home, 'kimi'),
    CODEBURN_ARCHIVE: 'off', CODEBURN_PRICING_SNAPSHOT_ONLY: '1', ...await seed(home),
  }
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v)
}

beforeEach(async () => {
  await fresh()
  // Amp and Codex are made when they are asked, so a second home reads its own files. Claude and Kimi read the
  // env each time. No test here writes a log for any other tool.
  vi.spyOn(amp, 'discoverSessions').mockImplementation(() => createAmpProvider().discoverSessions())
  vi.spyOn(codex, 'discoverSessions').mockImplementation(() => createCodexProvider(join(home, 'codex')).discoverSessions())
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
})

afterEach(() => {
  clearSessionCache()
  closeDbWriter()
  vi.restoreAllMocks()
  vi.useRealTimers()
  vi.unstubAllEnvs()
  for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true })
})

/// One Claude session of two calls, each with the same usage.
function claude(id: string, usage: Record<string, unknown> = {}, text = 'done') {
  const call = (message: string, iso: string) => ({
    type: 'assistant', sessionId: id, cwd: '/work/app', timestamp: iso,
    message: {
      id: `${id}-${message}`, role: 'assistant', type: 'message', model: 'claude-sonnet-4-5',
      content: [{ type: 'text', text }], usage: { input_tokens: 100, output_tokens: 20, ...usage },
    },
  })
  write(join(home, '.claude', 'projects', '-work-app', `${id}.jsonl`), jsonl(
    { type: 'user', sessionId: id, cwd: '/work/app', timestamp: '2026-09-20T10:00:00Z', message: { role: 'user', content: 'hello' } },
    call('a', '2026-09-20T10:01:00Z'),
    call('b', '2026-09-20T10:02:00Z'),
  ))
}

/// One Codex session: a task per entry, with the usage its last count wrote and the running totals after it.
function codexRollout(id: string, tasks: Array<[Record<string, unknown>, [number, number, number]]>) {
  const records: unknown[] = [{ type: 'session_meta', timestamp: '2026-09-20T09:00:00Z', payload: { id, cwd: `/work/${id}`, originator: 'codex-cli', model: 'gpt-5.3-codex' } }]
  tasks.forEach(([last, [input, cached, output]], i) => {
    const event = (type: string, fields = {}) => ({ type: 'event_msg', timestamp: `2026-09-20T10:0${i + 1}:00Z`, payload: { type, ...fields } })
    records.push(event('task_started'), event('user_message', { message: `step ${i}` }), event('token_count', { info: { last_token_usage: last,
      total_token_usage: { input_tokens: input, cached_input_tokens: cached, output_tokens: output, reasoning_output_tokens: 0, total_tokens: input + output } } }),
    event('task_complete'))
  })
  write(join(home, 'codex', 'sessions', '2026', '09', '20', `rollout-${id}.jsonl`), jsonl(...records))
}

/// One running Kimi session with a measured context size.
function kimi(id: string, tokens: number) {
  const dir = join(home, 'kimi', 'sessions', 'wd1', `session_${id}`)
  write(join(dir, 'state.json'), JSON.stringify({ createdAt: Date.now() - 1000, cwd: '/work/app' }))
  write(join(dir, 'agents', 'main', 'wire.jsonl'), jsonl({ type: 'llm.request', model: 'kimi-k2', maxTokens: 200000 }, { type: 'token_counting.measured', tokens }))
}

/// Every token column of every table, with the type SQLite stored it as.
function tokenColumns() {
  const db = database()
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()
  const found: Record<string, string[]> = {}
  for (const { name } of tables as Array<{ name: string }>) {
    const columns = (db.prepare(`SELECT name FROM pragma_table_info('${name}')`).all() as Array<{ name: string }>)
      .map(column => column.name).filter(column => column.endsWith('_tokens'))
    if (!columns.length) continue
    const rows = db.prepare(`SELECT ${columns.map(c => `${c}, typeof(${c}) AS ${c}_type`).join(', ')} FROM ${name}`).all()
    if (rows.length) found[name] = rows.map(row => JSON.stringify(row)).sort()
  }
  return found
}

const sessions = () => Object.fromEntries(database().prepare(`SELECT s.native_id id, count(c.id) n FROM sessions s
  JOIN providers p ON p.id=s.provider_id LEFT JOIN calls c ON c.session_id=s.id WHERE p.name='claude' GROUP BY s.id`).all().map(row => [row.id, row.n]))
const LONG = 'a first answer that is long enough that a later, shorter file is never read as an append. '.repeat(3)

describe('the whole number a token count stands for', () => {
  it.each([
    [100, 100], ['100', 100], [' 100 ', 100], ['100.0', 100], ['0', 0], ['-7', -7],
    [12.5, 13], ['12.5', 13], [12.4, 12], [-12.5, -13], [0.5, 1], [0.4, 0], [1e12, 1e12], ['1000000000000', 1e12],
  ])('reads %j as %j', (written, whole) => {
    expect(wholeTokens(written)).toBe(whole)
  })

  it('never answers a negative zero', () => {
    expect(Object.is(wholeTokens(-0.4), 0)).toBe(true)
  })

  it.each([
    'many', '', ' ', '1e3', '0x10', '0100', '+5', '.5', '5.', 'Infinity', 'NaN', '1,000', '9000000000000000', '1000000000001',
    1e20, 9e15, 1e12 + 0.5, NaN, Infinity, -Infinity, null, undefined, true, false, [100],
  ])('leaves %j as it is', value => {
    expect(Object.is(wholeTokens(value), value)).toBe(true)
  })
})

describe('repairing a parsed list', () => {
  const usage = (change: Record<string, unknown> = {}) => ({
    inputTokens: 100, outputTokens: 20, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, cachedInputTokens: 0,
    reasoningTokens: 0, webSearchRequests: 0, ...change,
  })
  const call = (key: string, change: Record<string, unknown> = {}, more: Record<string, unknown> = {}) =>
    ({ provider: 'claude', model: 'm', costUSD: 1, timestamp: '2026-09-20T10:00:00Z', deduplicationKey: key, usage: usage(change), ...more })
  const project = (name: string, ...lists: unknown[][][]) => ({
    project: name, projectPath: `/${name}`, totalCostUSD: 1,
    sessions: lists.map((turns, i) => ({ sessionId: `${name}-${i}`, totalInputTokens: 'joined', turns: turns.map(assistantCalls => ({ assistantCalls })) })),
  }) as unknown as ProjectSummary

  it('hands a list that needs nothing back as the same list', () => {
    const list = [project('a', [[call('1'), call('2')]]), project('b', [[call('3')]])]
    expect(repairTokenCounts(list)).toBe(list)
  })

  it('copies only the path to a repaired call and changes nothing in place', () => {
    const bad = call('bad', { inputTokens: '100', outputTokens: 12.5 }, { cacheCreationOneHourTokens: '7', activeGeneratedTokens: 2.5 })
    Object.assign(bad, { [DB_CWD]: '/work/app' })
    const list = [project('a', [[call('1')]]), project('b', [[call('2')]], [[call('3')], [call('4'), bad]])]
    Object.assign(list[1]!.sessions[1]!, { [DB_SLICE]: { rank: 3 } })
    const before = JSON.stringify(list)
    const whole = repairTokenCounts(list)
    expect(JSON.stringify(list)).toBe(before)
    expect(whole).not.toBe(list)
    expect(whole[0]).toBe(list[0])
    expect(whole[1]!.sessions[0]).toBe(list[1]!.sessions[0])
    const [from, to] = [list[1]!.sessions[1]!, whole[1]!.sessions[1]!]
    expect(to.turns[0]).toBe(from.turns[0])
    expect(to.turns[1]!.assistantCalls[0]).toBe(from.turns[1]!.assistantCalls[0])
    expect(to.turns[1]!.assistantCalls[1]).toEqual({
      ...bad, usage: usage({ inputTokens: 100, outputTokens: 13 }), cacheCreationOneHourTokens: 7, activeGeneratedTokens: 3,
    })
    // The writer reads its own facts from these keys, and no total is made up.
    expect((to as unknown as Record<symbol, unknown>)[DB_SLICE]).toEqual({ rank: 3 })
    expect((to.turns[1]!.assistantCalls[1] as unknown as Record<symbol, unknown>)[DB_CWD]).toBe('/work/app')
    expect(to.totalInputTokens).toBe('joined')
  })

  it.each(['inputTokens', 'outputTokens', 'reasoningTokens', 'cacheCreationInputTokens', 'cacheReadInputTokens', 'cachedInputTokens'])('repairs %s by itself', field => {
    const [whole] = repairTokenCounts([project('a', [[call('1', { [field]: '7' })]])])
    expect(whole!.sessions[0]!.turns[0]!.assistantCalls[0]!.usage).toEqual(usage({ [field]: 7 }))
  })

  it.each(['cacheCreationOneHourTokens', 'activeGeneratedTokens'])('repairs %s by itself', field => {
    const [whole] = repairTokenCounts([project('a', [[call('1', {}, { [field]: 7.5 })]])])
    expect(whole!.sessions[0]!.turns[0]!.assistantCalls[0]).toEqual(call('1', {}, { [field]: 8 }))
  })

  it('leaves a call alone when a count is no number at all', () => {
    const list = [project('a', [[call('1', { inputTokens: NaN, outputTokens: 'many', reasoningTokens: undefined }, { activeGeneratedTokens: null })]])]
    expect(repairTokenCounts(list)).toBe(list)
  })

  // The only guard for a list whose calls change: the parser makes a new list on every read, so no log can reach it.
  it('answers with the same repaired calls for the same calls, and repairs anew when they change', () => {
    const list = [project('a', [[call('1', { inputTokens: '100' })]])]
    const calls = list[0]!.sessions[0]!.turns[0]!.assistantCalls
    const first = repairTokenCounts(list)[0]!.sessions[0]!.turns[0]!.assistantCalls
    expect(repairTokenCounts(list)[0]!.sessions[0]!.turns[0]!.assistantCalls).toBe(first)
    calls[0] = call('1', { inputTokens: '250' }) as never
    expect(repairTokenCounts(list)[0]!.sessions[0]!.turns[0]!.assistantCalls[0]!.usage.inputTokens).toBe(250)
    calls[0] = call('1') as never
    expect(repairTokenCounts(list)).toBe(list)
  })

  it('passes on a session it cannot walk', () => {
    const list = [project('a', [[{ provider: 'claude', usage: null }]], [[call('2', { inputTokens: '5' })]])]
    const whole = repairTokenCounts(list)
    expect(whole[0]!.sessions[0]).toBe(list[0]!.sessions[0])
    expect(whole[0]!.sessions[1]!.turns[0]!.assistantCalls[0]!.usage.inputTokens).toBe(5)
  })

  it('passes on a project it cannot walk, and still repairs the next one', () => {
    const list = [null, { project: 'no sessions' }, project('a', [[call('1', { inputTokens: '5' })]])] as ProjectSummary[]
    const whole = repairTokenCounts(list)
    expect(whole.slice(0, 2)).toEqual([null, { project: 'no sessions' }])
    expect(whole[2]!.sessions[0]!.turns[0]!.assistantCalls[0]!.usage.inputTokens).toBe(5)
  })
})

describe('a token count the database can repair', () => {
  it.each([
    ['text', { input_tokens: '100' }, { input_tokens: 100 }],
    ['a fraction', { output_tokens: 12.5 }, { output_tokens: 13 }],
    ['a fraction written as text', { output_tokens: '12.5' }, { output_tokens: 13 }],
    ['text in every count', { input_tokens: '100', output_tokens: '20', cache_read_input_tokens: '40' }, { cache_read_input_tokens: 40 }],
  ] as Array<[string, Record<string, unknown>, Record<string, unknown>]>)('stores a session with %s as if the log had the whole number', async (_name, written, meant) => {
    claude('good')
    claude('fixed', meant)
    await refreshUsageDatabase()
    const wanted = { tokens: tokenColumns(), sessions: sessions() }
    expect(wanted.sessions).toEqual({ good: 2, fixed: 2 })
    expect(Object.keys(wanted.tokens)).toEqual(expect.arrayContaining(['calls', 'day_totals', 'report_live', 'saved_days', 'saved_day_models', 'saved_whole_days']))
    expect(JSON.stringify(wanted.tokens)).not.toMatch(/"(real|text)"/)

    await fresh()
    claude('good')
    claude('fixed', written)
    const result = await refreshUsageDatabase()
    expect(result).not.toHaveProperty('setAside')
    expect(setAsideSessions(database()).size).toBe(0)
    expect({ tokens: tokenColumns(), sessions: sessions() }).toEqual(wanted)
    expect(database().prepare('PRAGMA foreign_key_check').all()).toEqual([])
  })

  it('does not write the session again on a later pass', async () => {
    claude('good')
    claude('fixed', { input_tokens: '100', output_tokens: 12.5 })
    await refreshUsageDatabase()
    const before = tokenColumns()
    database().exec("CREATE TEMP TRIGGER rewritten BEFORE INSERT ON calls BEGIN SELECT RAISE(ABORT, 'written again'); END")
    clearSessionCache()
    forgetInputs()
    const result = await refreshUsageDatabase()
    expect(result).not.toHaveProperty('setAside')
    expect(tokenColumns()).toEqual(before)
  })

  it('leaves the session as it is in a worker too', async () => {
    const worker: WorkerBaseline = {}
    claude('good')
    await refreshUsageDatabase(undefined, worker)
    claude('fixed', { input_tokens: '100', output_tokens: 12.5 })
    await refreshUsageDatabase(undefined, worker)
    expect(sessions()).toEqual({ good: 2, fixed: 2 })
    database().exec("CREATE TEMP TRIGGER rewritten BEFORE INSERT ON calls BEGIN SELECT RAISE(ABORT, 'written again'); END")
    forgetInputs()
    const result = await refreshUsageDatabase(undefined, worker)
    expect(result).not.toHaveProperty('setAside')
  })

  it.each([
    ['text', { input_tokens: '100' }],
    ['a fraction', { output_tokens: 12.5 }],
  ] as Array<[string, Record<string, unknown>]>)('stores a session the old rule set aside for %s, from the same file, on the next pass', async (_name, written) => {
    claude('good')
    claude('fixed', written)
    // The rule before the repair: the list goes to the writer and the later steps as the reader made it.
    const off = vi.spyOn(repair, 'repairTokenCounts').mockImplementation(list => list)
    await expect(refreshUsageDatabase()).resolves.toMatchObject({ setAside: 1 })
    expect(sessions()).toEqual({ good: 2 })
    const note = JSON.parse(String(database().prepare('SELECT value FROM state WHERE key = ?').get('setaside:claude\0fixed')!.value))
    expect(Date.now() - note.at).toBeLessThan(60_000)
    off.mockRestore()
    clearSessionCache()
    forgetInputs()
    const result = await refreshUsageDatabase()
    expect(result).not.toHaveProperty('setAside')
    expect(sessions()).toEqual({ good: 2, fixed: 2 })
    expect(setAsideSessions(database()).size).toBe(0)
    expect(database().prepare('PRAGMA foreign_key_check').all()).toEqual([])
  })

  it('keeps every session when most of a tool writes its counts as text', async () => {
    const ids = Array.from({ length: 24 }, (_, i) => `s${i}`)
    for (const id of ids.slice(0, 22)) claude(id, { input_tokens: '100', output_tokens: 12.5 })
    for (const id of ids.slice(22)) claude(id)
    const result = await refreshUsageDatabase()
    expect(result).not.toHaveProperty('setAside')
    expect(Object.keys(sessions())).toHaveLength(24)
  })

  it('repairs a stored session whose log turns to text, without losing it', async () => {
    claude('fixed', {}, LONG)
    await refreshUsageDatabase()
    const before = tokenColumns()
    clearSessionCache()
    claude('fixed', { input_tokens: '100', output_tokens: '20' }, 'a shorter answer')
    const result = await refreshUsageDatabase()
    expect(result).not.toHaveProperty('setAside')
    expect(sessions()).toEqual({ fixed: 2 })
    expect(tokenColumns()).toEqual(before)
  })

  it('follows a damaged file as it grows under a worker, and ends where a first load ends', async () => {
    const file = join(home, '.claude', 'projects', '-work-app', 'grow.jsonl')
    const line = (type: string, iso: string, message: unknown) => ({ type, sessionId: 'grow', cwd: '/work/app', timestamp: iso, message })
    const answer = (id: string, usage: Record<string, unknown>) => ({ id: `grow-${id}`, role: 'assistant', type: 'message', model: 'claude-sonnet-4-5',
      content: [{ type: 'text', text: 'done' }], usage })
    const rows = () => database().prepare(`SELECT c.input_tokens i, c.output_tokens o FROM calls c JOIN sessions s ON s.id=c.session_id
      WHERE s.native_id='grow' ORDER BY c.ts, c.id`).all()
    const worker: WorkerBaseline = {}
    claude('good')
    write(file, jsonl(line('user', '2026-09-20T10:00:00Z', { role: 'user', content: 'hello' }),
      line('assistant', '2026-09-20T10:01:00Z', answer('a', { input_tokens: '100', output_tokens: 12.5 }))))
    await refreshUsageDatabase(undefined, worker)
    expect(rows()).toEqual([{ i: 100, o: 13 }])
    // One more damaged call in the same turn, then a new turn with another.
    appendFileSync(file, jsonl(line('assistant', '2026-09-20T10:02:00Z', answer('b', { input_tokens: '250', output_tokens: 7.5 }))))
    await expect(refreshUsageDatabase(undefined, worker)).resolves.not.toHaveProperty('setAside')
    expect(rows()).toEqual([{ i: 100, o: 13 }, { i: 250, o: 8 }])
    appendFileSync(file, jsonl(line('user', '2026-09-20T10:03:00Z', { role: 'user', content: 'more' }),
      line('assistant', '2026-09-20T10:04:00Z', answer('c', { input_tokens: 33.5, output_tokens: '4' }))))
    await expect(refreshUsageDatabase(undefined, worker)).resolves.not.toHaveProperty('setAside')
    expect(rows()).toEqual([{ i: 100, o: 13 }, { i: 250, o: 8 }, { i: 34, o: 4 }])
    database().exec("CREATE TEMP TRIGGER rewritten BEFORE INSERT ON calls BEGIN SELECT RAISE(ABORT, 'written again'); END")
    forgetInputs()
    await refreshUsageDatabase(undefined, worker)
    database().exec('DROP TRIGGER temp.rewritten')
    const grown = tokenColumns()
    const final = readFileSync(file, 'utf8')
    await fresh()
    claude('good')
    write(join(home, '.claude', 'projects', '-work-app', 'grow.jsonl'), final)
    await refreshUsageDatabase()
    expect(tokenColumns()).toEqual(grown)
  })

  it('keeps a Codex session whose counts are text and fractions, with every sum agreeing', async () => {
    codexRollout('whole', [[{ input_tokens: 1200, cached_input_tokens: 200, output_tokens: 300, reasoning_output_tokens: 0, total_tokens: 1500 }, [1200, 200, 300]]])
    codexRollout('damaged', [
      [{ input_tokens: '1200', cached_input_tokens: 200.5, output_tokens: 12.5, reasoning_output_tokens: '3', total_tokens: 1500 }, [1200, 200, 300]],
      [{ input_tokens: 800, cached_input_tokens: ' 600 ', output_tokens: '90', reasoning_output_tokens: 0, total_tokens: 890 }, [2000, 800, 390]],
    ])
    const result = await refreshUsageDatabase()
    expect(result).not.toHaveProperty('setAside')
    const db = database()
    expect(db.prepare(`SELECT c.input_tokens i, c.output_tokens o, c.cache_read_tokens r, c.reasoning_tokens x FROM calls c
      JOIN sessions s ON s.id=c.session_id WHERE s.native_id LIKE '%damaged%' ORDER BY c.ts`).all()).toEqual([
      { i: 1000, o: 13, r: 201, x: 3 }, { i: 200, o: 90, r: 600, x: 0 },
    ])
    const sums = (table: string) => db.prepare(`SELECT sum(t.calls) n, sum(t.input_tokens) i, sum(t.output_tokens) o, sum(t.cache_read_tokens) r
      FROM ${table} t JOIN providers p ON p.id=t.provider_id WHERE p.name='codex'`).get()
    const calls = db.prepare(`SELECT count(*) n, sum(c.input_tokens) i, sum(c.output_tokens) o, sum(c.cache_read_tokens) r
      FROM calls c JOIN providers p ON p.id=c.provider_id WHERE p.name='codex'`).get()
    expect(calls).toEqual({ n: 3, i: 2200, o: 403, r: 1001 })
    expect([sums('day_totals'), sums('saved_days'), sums('saved_day_models')]).toEqual([calls, calls, calls])
    expect(JSON.stringify(tokenColumns())).not.toMatch(/"(real|text)"/)
    // A second pass reads Codex from its saved results and changes nothing.
    const before = tokenColumns()
    clearSessionCache()
    forgetInputs()
    await expect(refreshUsageDatabase()).resolves.not.toHaveProperty('setAside')
    expect(tokenColumns()).toEqual(before)
  })

  it('stores a one-hour cache write with a fraction as a whole number', async () => {
    claude('good')
    claude('fixed', { cache_creation_input_tokens: 30, cache_creation: { ephemeral_1h_input_tokens: 7.5, ephemeral_5m_input_tokens: 22.5 } })
    await expect(refreshUsageDatabase()).resolves.not.toHaveProperty('setAside')
    expect(database().prepare(`SELECT c.cache_write_tokens w, c.cache_write_1h_tokens h, typeof(c.cache_write_1h_tokens) t FROM calls c
      JOIN sessions s ON s.id=c.session_id WHERE s.native_id='fixed'`).all()).toEqual([{ w: 30, h: 8, t: 'integer' }, { w: 30, h: 8, t: 'integer' }])
    expect(JSON.stringify(tokenColumns())).not.toMatch(/"(real|text)"/)
  })

  it('builds the same database from healthy logs with the repair on and off', async () => {
    // Both builds read one clock, so every column of every table can be compared.
    vi.useFakeTimers({ toFake: ['Date'] })
    claude('good')
    claude('cached', { cache_read_input_tokens: 40, cache_creation_input_tokens: 30, cache_creation: { ephemeral_1h_input_tokens: 10, ephemeral_5m_input_tokens: 20 } })
    codexRollout('whole', [[{ input_tokens: 1200, cached_input_tokens: 200, output_tokens: 300, reasoning_output_tokens: 0, total_tokens: 1500 }, [1200, 200, 300]]])
    kimi('whole', 1200)
    const build = async () => {
      clearSessionCache()
      closeDbWriter()
      for (const file of ['usage.sqlite', 'usage.sqlite-wal', 'usage.sqlite-shm']) rmSync(join(home, file), { force: true })
      rmSync(join(home, 'cache'), { recursive: true, force: true })
      await refreshUsageDatabase()
      const db = database()
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ name: string }>
      return Object.fromEntries(tables.map(({ name }) => {
        const rows = db.prepare(`SELECT * FROM ${name}`)
        rows.setReadBigInts(true)
        // Each build draws a new random name for its snapshot and writes the saved history file anew. Nothing else may differ.
        return [name, rows.all().filter(row => !(name === 'state' && ['snapshot:generation', 'input-fact:history'].includes(String(row['key']))))
          .map(row => JSON.stringify(row, (_key, value) => typeof value === 'bigint' ? String(value) : value)).sort()]
      }))
    }
    const off = [vi.spyOn(repair, 'repairTokenCounts').mockImplementation(list => list), vi.spyOn(repair, 'wholeTokens').mockImplementation(count => count)]
    const before = await build()
    expect(off[0]!.mock.calls.length).toBeGreaterThan(0)
    for (const spy of off) spy.mockRestore()
    const after = await build()
    expect(before['calls']!.length).toBe(8)
    expect(before['report_live']!.length).toBe(3)
    for (const table of Object.keys(after)) expect([table, after[table]]).toEqual([table, before[table]])
  })

  it('keeps a running Kimi session whose measured context has a fraction', async () => {
    const now = Date.now()
    kimi('whole', 1200)
    kimi('half', 1200.5)
    await refreshUsageDatabase()
    expect(database().prepare("SELECT context_tokens n FROM report_live WHERE provider = 'kimicode' ORDER BY n").all()).toEqual([{ n: 1200 }, { n: 1201 }])
    // The reports' own list is read as before.
    const live = await collectLiveSessionInputs(now, LIVE_WINDOW_SECONDS)
    expect(live.filter(row => row.provider === 'kimicode').map(row => row.contextTokens).sort()).toEqual([1200, 1200.5])
  })

  it('leaves the reports their own values', async () => {
    claude('fixed', { input_tokens: '100', output_tokens: 12.5 })
    await refreshUsageDatabase()
    const written = (projects: ProjectSummary[]) => projects.flatMap(p => p.sessions).find(s => s.sessionId === 'fixed')!
      .turns.flatMap(turn => turn.assistantCalls).map(call => [call.usage.inputTokens, call.usage.outputTokens])
    expect(written(await parseAllSessions(undefined, 'claude'))).toEqual([['100', 12.5], ['100', 12.5]])
    clearSessionCache()
    expect(written(await parseAllSessions(undefined, 'claude'))).toEqual([['100', 12.5], ['100', 12.5]])
    // The running-session list of the reports still adds the counts as the file wrote them. The database's own list does not.
    const live = await collectLiveSessionInputs(Date.now(), LIVE_WINDOW_SECONDS)
    expect(live.find(row => row.id === 'fixed')!.contextTokens).toBe('1000012.5')
    expect(database().prepare("SELECT context_tokens n FROM report_live WHERE id = 'fixed'").get()!.n).toBe(113)
  })

  it('repairs a session a dated read has to complete from its whole file', async () => {
    const line = (type: string, iso: string, message: unknown) => ({ type, sessionId: 'split', cwd: '/work/app', timestamp: iso, message })
    const answer = (id: string) => ({ id, role: 'assistant', type: 'message', model: 'claude-sonnet-4-5',
      content: [{ type: 'text', text: 'done' }], usage: { input_tokens: '100', output_tokens: 12.5 } })
    write(join(home, '.claude', 'projects', '-work-app', 'split.jsonl'), jsonl(
      line('user', '2026-09-18T10:00:00Z', { role: 'user', content: 'first' }), line('assistant', '2026-09-18T10:01:00Z', answer('a')),
      line('user', '2026-09-20T10:00:00Z', { role: 'user', content: 'second' }), line('assistant', '2026-09-20T10:01:00Z', answer('b')),
    ))
    await parseAllSessions({ start: new Date('2026-09-19T00:00:00Z'), end: new Date('2026-09-22T00:00:00Z') }, 'claude')
    expect(database().prepare(`SELECT c.input_tokens i, c.output_tokens o FROM calls c JOIN sessions s ON s.id=c.session_id
      WHERE s.native_id='split' ORDER BY c.ts`).all()).toEqual([{ i: 100, o: 13 }, { i: 100, o: 13 }])
  })
})

describe('a saved day summed from damaged counts', () => {
  const day = (date: string): DailyEntry => ({
    ...emptyModelStats(), date, sessions: 0, editTurns: 0, oneShotTurns: 0, models: {}, categories: {}, providers: {},
  })
  const tokens = { inputTokens: 7, outputTokens: 8, cacheReadTokens: 9, cacheWriteTokens: 11 }
  const stored = () => Object.fromEntries(['saved_days', 'saved_day_models', 'saved_whole_days', 'saved_whole_day_models'].map(table =>
    [table, database().prepare(`SELECT input_tokens i, output_tokens o, cache_read_tokens r, cache_write_tokens w, typeof(input_tokens) t FROM ${table}`).all()]))
  const cache = (sums: Record<string, unknown>): DailyCache => {
    const model = { ...emptyModelStats(), calls: 1, cost: 0.002, ...sums }
    const entry = { ...day('2026-03-29'), calls: 1, cost: 0.002, sessions: 1, ...sums, models: { 'claude-sonnet-4-5': model } } as DailyEntry
    entry.providers['claude'] = { calls: 1, cost: 0.002, savingsUSD: 0, sessions: 1, ...sums, models: { 'claude-sonnet-4-5': model }, categories: {}, projects: {} } as never
    return { ...emptyCache('baseline'), tzKey: 'Europe/Berlin', lastComputedDate: entry.date, complete: true, watermarkTrusted: true, days: [entry] }
  }
  const row = (i: unknown, o: unknown, r: unknown, w: unknown) => [{ i, o, r, w, t: 'integer' }]

  it('stores whole numbers as they are', async () => {
    await syncDailyHistory(cache(tokens), 'daily-cache.test')
    const rows = row(7, 8, 9, 11)
    expect(stored()).toEqual({ saved_days: rows, saved_day_models: rows, saved_whole_days: rows, saved_whole_day_models: rows })
  })

  it('rounds a sum with a fraction and stores 0 for a sum that is not a number', async () => {
    await syncDailyHistory(cache({ inputTokens: 7.5, outputTokens: 8.4, cacheReadTokens: '0100250', cacheWriteTokens: 'many' }), 'daily-cache.test')
    const rows = row(8, 8, 0, 0)
    expect(stored()).toEqual({ saved_days: rows, saved_day_models: rows, saved_whole_days: rows, saved_whole_day_models: rows })
  })

  it('rounds a half the way one call is rounded, away from zero', async () => {
    await syncDailyHistory(cache({ inputTokens: -7.5, outputTokens: 8.5, cacheReadTokens: -0.4, cacheWriteTokens: 0.5 }), 'daily-cache.test')
    const rows = row(-8, 9, 0, 1)
    expect(stored()).toEqual({ saved_days: rows, saved_day_models: rows, saved_whole_days: rows, saved_whole_day_models: rows })
  })
})
