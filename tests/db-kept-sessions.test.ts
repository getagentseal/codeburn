// A session whose log is gone stays as it was stored, and every request is counted once.
import { spawnSync } from 'node:child_process'
import { appendFileSync, mkdtempSync, readFileSync, renameSync, rmSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CURSOR_CSV_HEADER, importCursorCsv, removeCursorImport } from '../src/cursor-import.js'
import { currentTzKey } from '../src/daily-cache.js'
import { closeDbWriter, database } from '../src/db/connection.js'
import { readHistory } from '../src/db/history.js'
import { readProjects } from '../src/db/projects.js'
import { refreshUsageDatabase } from '../src/db/refresh.js'
import { fillStore, loadStoreNames } from '../src/db/store.js'
import { setPriceOverrides } from '../src/models.js'
import { clearSessionCache, parseAllSessions } from '../src/parser.js'
import { amp, createAmpProvider } from '../src/providers/amp.js'
import { codex, createCodexProvider } from '../src/providers/codex.js'
import { clearLoadCacheMemo, PROVIDER_PARSE_VERSIONS } from '../src/session-cache.js'
import { report } from './db-provider-roundtrip.js'
import { buildHome } from './db-provider-samples.js'
import seed from './fixtures/served/amp.js'
import { isolated, jsonl, write } from './fixtures/served/index.js'

const AMP_VERSION = PROVIDER_PARSE_VERSIONS.amp!
const CLAUDE_VERSION = PROVIDER_PARSE_VERSIONS.claude!
let home: string

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'db-kept-'))
  const env = {
    HOME: home, USERPROFILE: home, CODEBURN_CACHE_DIR: join(home, 'cache'), CODEBURN_DB_PATH: join(home, 'usage.sqlite'),
    CLAUDE_CONFIG_DIR: join(home, '.claude'), CODEBURN_DESKTOP_SESSIONS_DIR: join(home, 'desktop'), CODEBURN_ARCHIVE: 'off',
    CODEBURN_PRICING_SNAPSHOT_ONLY: '1', TZ: 'UTC', ...await seed(home),
  }
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v)
  // Amp reads its data folder when it is loaded.
  vi.spyOn(amp, 'discoverSessions').mockImplementation(createAmpProvider().discoverSessions)
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-09-22T13:00:00Z') })
  restart()
})

afterEach(() => {
  PROVIDER_PARSE_VERSIONS.amp = AMP_VERSION
  PROVIDER_PARSE_VERSIONS.claude = CLAUDE_VERSION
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
/// Every update runs as a new process would.
async function update() {
  restart()
  return refreshUsageDatabase()
}

const thread = (id: string) => join(home, 'amp', 'threads', `${id}.json`)
const log = (id: string) => join(home, '.claude', 'projects', '-work-app', `${id}.jsonl`)
const all = (sql: string, ...args: Array<string | number>) => database().prepare(sql).all(...args)
const one = (sql: string) => Number(Object.values(database().prepare(sql).get()!)[0])

type Line = Record<string, unknown>
/// A prompt and its answers, a minute apart. Every answer is one request.
function exchange(session: string, text: string, iso: string, replies: Record<string, number>, extra: Line = {}): Line[] {
  const meta = { sessionId: session, cwd: '/work/app', gitBranch: 'main', ...extra }
  const at = (minutes: number) => new Date(Date.parse(iso) + minutes * 60_000).toISOString()
  return [
    { ...meta, type: 'user', timestamp: iso, message: { role: 'user', content: text } },
    ...Object.entries(replies).map(([id, output], n) => ({ ...meta, type: 'assistant', timestamp: at(n + 1), message: {
      id, type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [{ type: 'tool_use', id: `tool-${id}`, name: 'Bash', input: { command: `run ${id}` } }],
      usage: { input_tokens: 1000, output_tokens: output, cache_read_input_tokens: 5000 },
    } })),
  ]
}
/// The lines of another session as a resumed or forked log repeats them.
const copyInto = (session: string, lines: Line[]): Line[] => lines.map(line => ({ ...line, sessionId: session }))

const counted = () => database().prepare('SELECT count(*) AS calls, sum(cost_usd) AS cost, sum(output_tokens) AS output FROM calls WHERE counted = 1').get()!
const callRows = () => all(`SELECT id, session_id, turn_id, source_id, parser_id, model_id, ts, day, dedup_key, counted, output_tokens, cost_usd
  FROM calls ORDER BY id`)
/// Requests that are counted more than once.
const doubles = () => one('SELECT count(*) FROM (SELECT 1 FROM calls WHERE counted = 1 GROUP BY provider_id, dedup_hash HAVING count(*) > 1)')
const kept = () => all('SELECT native_id FROM sessions WHERE retained_since IS NOT NULL ORDER BY native_id').map(row => row['native_id'])
const perSession = () => Object.fromEntries(all(`SELECT s.native_id AS id, count(*) AS stored, sum(c.counted) AS counted FROM sessions s
  JOIN calls c ON c.session_id = s.id GROUP BY s.id`).map(row => [row['id'], [row['stored'], row['counted']]]))
const sums = () => database().prepare('SELECT sum(calls) AS calls, round(sum(cost_usd), 9) AS cost FROM day_totals').get()!
const STORED = ['session_day', 'turn_parts', 'day_totals']
const storedSums = () => Object.fromEntries(STORED.map(table => [table, all(`SELECT * FROM ${table} ORDER BY 1, 2, 3, 4, 5, 6, 7`)]))
/// The same without the row numbers, which are new for a session that was stored again.
const figures = () => Object.fromEntries(Object.entries(storedSums()).map(([table, rows]) => [table, rows
  .map(({ first_call_id: _call, first_ordinal: _ordinal, turn_id: _turn, ...rest }) => JSON.stringify(rest)).sort()]))

const LISTS = [
  'SELECT * FROM report_projects ORDER BY position', 'SELECT * FROM report_installed ORDER BY position', 'SELECT * FROM report_configs ORDER BY rowid',
  'SELECT * FROM report_branch_origins ORDER BY 1', 'SELECT * FROM self_corrections ORDER BY 1, 3', 'SELECT native_id, first_ts, last_ts FROM sessions ORDER BY 1',
]
/// Every report over every range, tool by tool, built from the rows.
function reads(tools = ['all', 'claude', 'amp']) {
  const db = database()
  const history = readHistory(db)
  const day = (date: string) => ({ start: new Date(`${date}T00:00:00`), end: new Date(`${date}T23:59:59.999`) })
  const ranges = [undefined, day('2026-09-19'), day('2026-09-20'), day('2026-09-21'), { start: day('2026-09-16').start, end: day('2026-09-22').end }]
  return JSON.parse(JSON.stringify({
    history, sums: figures(), lists: LISTS.map(sql => all(sql)),
    reports: tools.map(tool => ranges.map(range => report(readProjects(db, range, tool, true), history))),
  }))
}

/// The stored sums must be the ones a fill from nothing gives, and no row may point nowhere.
async function expectSound() {
  const db = database()
  expect(all('PRAGMA foreign_key_check')).toEqual([])
  const names = await loadStoreNames(db)
  const left = storedSums()
  db.exec('BEGIN')
  try {
    fillStore(db, names)
    expect(left).toEqual(storedSums())
  } finally {
    db.exec('ROLLBACK')
  }
}

const prompts = ['fix the failing test', 'add the export command', 'explain the reader', 'refactor the cache', 'review the change']

describe('a deleted log', () => {
  it('keeps every session and every read when all logs of one tool are gone', async () => {
    write(log('mine'), jsonl(...exchange('mine', prompts[0]!, '2026-09-20T10:00:00Z', { m1: 100, m2: 200 })))
    await update()
    const before = reads()
    const rows = callRows()
    rmSync(join(home, 'amp'), { recursive: true })
    const at = Date.now()
    const result = await update()
    expect(kept()).toEqual(['T-a', 'T-b'])
    expect(one('SELECT min(retained_since) FROM sessions')).toBe(at)
    expect(reads()).toEqual(before)
    expect(callRows()).toEqual(rows)
    expect(result).toMatchObject({ sessions: 3, calls: 5 })
    await expectSound()

    // The next update has nothing left to do, a day later either.
    vi.setSystemTime(new Date('2026-09-23T13:00:00Z'))
    await update()
    expect(one('SELECT min(retained_since) FROM sessions')).toBe(at)
    expect(callRows()).toEqual(rows)
    expect(reads().reports).toEqual(before.reports)
  })

  it('keeps every session when the last log of all is gone', async () => {
    for (const [n, id] of ['one', 'two', 'three'].entries()) {
      write(log(id), jsonl(...exchange(id, prompts[n]!, `2026-09-${19 + n}T10:00:00Z`, { [`${id}-1`]: 100 + n, [`${id}-2`]: 200 + n })))
    }
    const wrong = exchange('two', prompts[3]!, '2026-09-20T12:00:00Z', { 'two-3': 300 })
    Object.assign(wrong[1]!['message'] as Line, { content: [{ type: 'text', text: 'I was wrong.' }] })
    appendFileSync(log('two'), jsonl(...wrong))
    await update()
    expect(one('SELECT count(*) FROM self_corrections')).toBe(1)
    const before = reads()
    unlinkSync(log('two'))
    await update()
    expect(reads()).toEqual(before)
    rmSync(join(home, '.claude'), { recursive: true })
    rmSync(join(home, 'amp'), { recursive: true })
    await update()
    expect(kept()).toEqual(['T-a', 'T-b', 'one', 'three', 'two'])
    expect(reads()).toEqual(before)
    await expectSound()
  })

  it('still names a folder that several logs name', async () => {
    // Four logs of one folder, each with another name for it. The one read first names it, in every range.
    const ids = ['n1', 'n2', 'n3', 'n4']
    const place = (id: string) => join(home, '.claude', 'projects', `-name-${id}`, `${id}.jsonl`)
    const fill = (order: string[]) => order.forEach((id, n) => write(place(id), jsonl(...exchange(id, prompts[n]!, `2026-09-${n < 2 ? 20 : 21}T1${n}:00:00Z`, { [id]: 100 + n }))))
    const order = () => all(`SELECT s.native_id AS id FROM session_records r JOIN sessions s ON s.id = r.session_id JOIN providers p ON p.id = s.provider_id
      WHERE p.name = 'claude' ORDER BY r.file_rank`).map(row => String(row['id']))
    fill(ids)
    await update()
    const first = order()
    restart()
    for (const path of ['.claude', 'cache', 'usage.sqlite', 'usage.sqlite-wal', 'usage.sqlite-shm']) rmSync(join(home, path), { recursive: true, force: true })
    // The last one read is stored first, so the order of the rows says nothing.
    fill(first)
    const texts = first.map(id => readFileSync(place(id), 'utf8'))
    for (const id of first) unlinkSync(place(id))
    for (const n of [3, 2, 1, 0]) {
      write(place(first[n]!), texts[n]!)
      await update()
    }
    expect(order()).toEqual(first)
    const before = reads()
    // The third names the second day. Then every log before it goes too.
    for (const n of [2, 0, 1]) {
      unlinkSync(place(first[n]!))
      await update()
      expect(reads(), first[n]).toEqual(before)
    }
  })

  it('keeps a Claude folder in the list when the whole folder is gone', async () => {
    const other = join(home, '.claude-work')
    vi.stubEnv('CLAUDE_CONFIG_DIRS', [join(home, '.claude'), other].join(delimiter))
    write(log('one'), jsonl(...exchange('one', prompts[0]!, '2026-09-20T10:00:00Z', { one: 100 })))
    write(join(other, 'projects', '-work-app', 'two.jsonl'), jsonl(...exchange('two', prompts[1]!, '2026-09-20T12:00:00Z', { two: 200 })))
    await update()
    expect(one('SELECT count(*) FROM report_configs')).toBe(2)
    const before = reads()
    rmSync(other, { recursive: true })
    await update()
    expect(kept()).toEqual(['two'])
    expect(reads()).toEqual(before)
  })

  it('keeps a session whose log is gone together with the cache folder', async () => {
    write(log('mine'), jsonl(...exchange('mine', prompts[0]!, '2026-09-20T10:00:00Z', { m1: 100 })))
    await update()
    const before = perSession()
    rmSync(join(home, 'cache'), { recursive: true })
    rmSync(join(home, 'amp'), { recursive: true })
    await update()
    expect(kept()).toEqual(['T-a', 'T-b'])
    expect(perSession()).toEqual(before)
    // And once more with the kept sessions already marked.
    rmSync(join(home, 'cache'), { recursive: true })
    await update()
    expect(perSession()).toEqual(before)
  })

  it('keeps a session whose log is deleted while an update runs, after the logs were listed', async () => {
    write(log('mine'), jsonl(...exchange('mine', prompts[0]!, '2026-09-20T10:00:00Z', { m1: 100 })))
    await update()
    const before = perSession()
    // As after an update of CodeBurn with a new reader: it knows none of the logs yet.
    rmSync(join(home, 'cache'), { recursive: true })
    const { discoverSessions } = createAmpProvider()
    let lists = 0
    vi.spyOn(amp, 'discoverSessions').mockImplementation(async () => {
      const found = await discoverSessions()
      // The first list is the one of the look for changes.
      if (++lists === 2) unlinkSync(thread('T-a'))
      return found
    })
    await update()
    expect(kept()).toEqual(['T-a'])
    expect(perSession()).toEqual(before)
    await update()
    expect(perSession()).toEqual(before)
  })

  it('replaces a session whose log is still there and now says another id', async () => {
    await update()
    const content = readFileSync(thread('T-b'), 'utf8')
    write(thread('T-b'), content.replace('"T-b"', '"T-new"'))
    await update()
    expect(kept()).toEqual([])
    expect(perSession()).toEqual({ 'T-a': [2, 2], 'T-new': [1, 1] })
    expect(doubles()).toBe(0)
  })

  it('takes a session up again when its log is back', async () => {
    await update()
    const before = reads()
    renameSync(thread('T-b'), join(home, 'aside.json'))
    await update()
    expect(kept()).toEqual(['T-b'])
    renameSync(join(home, 'aside.json'), thread('T-b'))
    await update()
    expect(kept()).toEqual([])
    expect(reads()).toEqual(before)

    const back = JSON.parse(readFileSync(thread('T-b'), 'utf8'))
    back.messages[1].usage.inputTokens += 5
    write(thread('T-b'), JSON.stringify(back))
    await update()
    expect(one("SELECT sum(input_tokens) FROM calls JOIN sessions s ON s.id = session_id WHERE s.native_id = 'T-b'")).toBe(12)
    await expectSound()
  })

  it('drops an import that was taken out', async () => {
    const row = ['2026-09-20T10:00:00.000Z', '', '', 'On-Demand', 'claude-opus-4-6', 'No', 10, 100, 5000, 50, 5160, '$1.25']
    write(join(home, 'usage.csv'), [CURSOR_CSV_HEADER, row].map(cells => cells.map(cell => `"${cell}"`).join(',') + '\n').join(''))
    await importCursorCsv(join(home, 'usage.csv'))
    await update()
    const imported = () => one("SELECT count(*) FROM sessions s JOIN providers p ON p.id = s.provider_id WHERE p.name = 'cursor'")
    expect(imported()).toBe(1)
    await removeCursorImport()
    unlinkSync(thread('T-b'))
    await update()
    expect(imported()).toBe(0)
    expect(kept()).toEqual(['T-b'])
  })

  it('leaves the stamp of the reader that read it', async () => {
    const stamps = () => Object.fromEntries(all(`SELECT DISTINCT s.native_id AS id, r.version FROM calls c JOIN sessions s ON s.id = c.session_id
      JOIN parsers r ON r.id = c.parser_id AND r.provider_id = c.provider_id`).map(row => [row['id'], row['version']]))
    await update()
    unlinkSync(thread('T-b'))
    PROVIDER_PARSE_VERSIONS.amp = `${AMP_VERSION}-next-v1`
    await update()
    expect(stamps()).toEqual({ 'T-a': `${AMP_VERSION}-next-v1`, 'T-b': AMP_VERSION })
  })
})

describe('a session with one log gone and another still read', () => {
  const rollout = (name: string) => join(home, 'codex', 'sessions', '2026', '09', '20', `rollout-${name}.jsonl`)
  /// Codex goes on with a session in a new log, which names the same session and counts from where the old one ended.
  function codexLog(name: string, session: string, from: number, answers: Array<[iso: string, output: number]>): Line[] {
    let total = from
    return [
      { type: 'session_meta', timestamp: answers[0]![0], payload: { cwd: '/work/app', originator: 'codex-cli', session_id: session, model: 'gpt-5.3-codex' } },
      ...answers.flatMap(([timestamp, output], n) => {
        total += output
        const of = (all: number) => ({ input_tokens: 1000, cached_input_tokens: 0, output_tokens: all, reasoning_output_tokens: 0, total_tokens: 1000 + all })
        return [
          { type: 'event_msg', timestamp, payload: { type: 'task_started', turn_id: `${name}-${n}` } },
          { type: 'response_item', timestamp, payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: `${prompts[n % prompts.length]} in ${name}` }] } },
          { type: 'response_item', timestamp, payload: { type: 'function_call', name: 'shell', arguments: JSON.stringify({ command: ['ls', name] }) } },
          { type: 'event_msg', timestamp, payload: { type: 'token_count', info: { last_token_usage: of(output), total_token_usage: of(total) } } },
        ]
      }),
    ]
  }
  const readCodex = () => {
    vi.stubEnv('CODEX_HOME', join(home, 'codex'))
    vi.spyOn(codex, 'discoverSessions').mockImplementation(createCodexProvider(join(home, 'codex')).discoverSessions)
  }
  const TOOLS = ['all', 'claude', 'codex']

  it('keeps the requests of the deleted log, and goes on in the other', async () => {
    readCodex()
    write(rollout('a'), jsonl(...codexLog('a', 'long', 0, [['2026-09-19T10:00:00Z', 100], ['2026-09-20T10:00:00Z', 200]])))
    write(rollout('b'), jsonl(...codexLog('b', 'long', 300, [['2026-09-20T12:00:00Z', 400]])))
    write(rollout('c'), jsonl(...codexLog('c', 'other', 0, [['2026-09-20T11:00:00Z', 800]])))
    await update()
    expect(perSession()).toMatchObject({ long: [3, 3], other: [1, 1] })
    const before = reads(TOOLS)
    const rows = callRows()

    unlinkSync(rollout('a'))
    const result = await update()
    expect(callRows()).toEqual(rows)
    expect(reads(TOOLS)).toEqual(before)
    expect(result).toMatchObject({ calls: rows.length })
    await expectSound()
    await update()
    expect(callRows()).toEqual(rows)

    // Two more answers in the log that is left. The rows of the deleted one stay beside them, at their place.
    const more = codexLog('b', 'long', 300, [['2026-09-20T12:00:00Z', 400], ['2026-09-21T09:00:00Z', 1600], ['2026-09-22T09:00:00Z', 3200]])
    appendFileSync(rollout('b'), jsonl(...more.slice(5)))
    await update()
    expect(all(`SELECT c.output_tokens AS n FROM calls c JOIN turns t ON t.id = c.turn_id JOIN sessions s ON s.id = c.session_id
      WHERE s.native_id = 'long' ORDER BY t.ordinal`).map(row => row['n'])).toEqual([100, 200, 400, 1600, 3200])
    const now = reads(TOOLS)
    await expectSound()

    // As if the first log had never been deleted.
    const kept = figures()
    write(rollout('a'), jsonl(...codexLog('a', 'long', 0, [['2026-09-19T10:00:00Z', 100], ['2026-09-20T10:00:00Z', 200]])))
    await update()
    expect(figures()).toEqual(kept)
    expect(reads(TOOLS)).toEqual(now)
    expect(one('SELECT count(*) FROM sessions WHERE retained_since IS NOT NULL')).toBe(0)

    // And both gone.
    rmSync(join(home, 'codex'), { recursive: true })
    await update()
    expect(reads(TOOLS)).toEqual(now)
    await expectSound()
  })

  it('stays as it is stored when what is new in it cannot be stored', async () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    readCodex()
    write(rollout('a'), jsonl(...codexLog('a', 'long', 0, [['2026-09-19T10:00:00Z', 100]])))
    write(rollout('b'), jsonl(...codexLog('b', 'long', 100, [['2026-09-20T12:00:00Z', 400]])))
    await update()
    const before = reads(TOOLS)
    const rows = callRows()
    unlinkSync(rollout('a'))
    appendFileSync(rollout('b'), jsonl(...codexLog('b', 'long', 100, [['2026-09-20T12:00:00Z', 400], ['2026-09-22T09:00:00Z', 1e20]]).slice(5)))
    await update()
    expect(callRows()).toEqual(rows)
    expect(reads(TOOLS).reports).toEqual(before.reports)
    await expectSound()
  })

  it('keeps the type, the task and the place of a subagent when the copy in a resumed session tells less', async () => {
    const agent = (session: string, name = 'a1') => join(home, '.claude', 'projects', '-work-app', session, 'subagents', `agent-${name}.jsonl`)
    // The copy still names the first session, and has no file beside it with the type and the task.
    const lines = exchange('one', prompts[0]!, '2026-09-20T10:02:00Z', { s1: 100, s2: 200 }, { isSidechain: true, agentId: 'a1' })
    write(log('one'), jsonl(...exchange('one', prompts[1]!, '2026-09-20T10:00:00Z', { m1: 100 })))
    write(agent('one'), jsonl(...lines))
    write(agent('one').replace('.jsonl', '.meta.json'), JSON.stringify({ agentType: 'Explore', description: 'Look at the parser' }))
    write(agent('one', 'a2'), jsonl(...exchange('one', prompts[2]!, '2026-09-20T10:04:00Z', { s3: 300 }, { isSidechain: true, agentId: 'a2' })))
    write(log('two'), jsonl(...exchange('two', prompts[2]!, '2026-09-21T10:00:00Z', { m2: 400 })))
    write(agent('two'), jsonl(...lines))
    await update()
    const before = reads()
    const rows = callRows()
    const told = () => all(`SELECT s.agent_type, s.agent_description, r.agent_type AS of_log, r.file_rank FROM sessions s JOIN session_records r ON r.session_id = s.id
      WHERE s.native_id = 'agent-a1'`)
    const facts = told()
    expect(facts).toMatchObject([{ agent_type: 'Explore', agent_description: 'Look at the parser', of_log: 'Explore' }])
    unlinkSync(agent('one'))
    unlinkSync(agent('one').replace('.jsonl', '.meta.json'))
    await update()
    expect(told()).toEqual(facts)
    expect(callRows()).toEqual(rows)
    expect(reads()).toEqual(before)
    expect(kept()).toEqual(['agent-a1'])
    await expectSound()
    // The first log is back: the session is read from it again.
    write(agent('one'), jsonl(...lines))
    write(agent('one').replace('.jsonl', '.meta.json'), JSON.stringify({ agentType: 'Explore', description: 'Look at the parser' }))
    await update()
    expect(told()).toEqual(facts)
    expect(reads()).toEqual(before)
    expect(kept()).toEqual([])
  })

  it('stays with the first log of a subagent when a resumed session holds a copy of it', async () => {
    const agent = (session: string) => join(home, '.claude', 'projects', '-work-app', session, 'subagents', 'agent-a1.jsonl')
    const lines = exchange('one', prompts[0]!, '2026-09-20T10:02:00Z', { s1: 100, s2: 200 }, { isSidechain: true, agentId: 'a1' })
    write(log('one'), jsonl(...exchange('one', prompts[1]!, '2026-09-20T10:00:00Z', { m1: 100 })))
    write(agent('one'), jsonl(...lines))
    write(log('two'), jsonl(...exchange('two', prompts[2]!, '2026-09-21T10:00:00Z', { m2: 400 })))
    write(agent('two'), jsonl(...copyInto('two', lines)))
    await update()
    const before = reads()
    const rows = callRows()
    unlinkSync(agent('one'))
    await update()
    expect(callRows()).toEqual(rows)
    expect(reads()).toEqual(before)
    await expectSound()
    await update()
    expect(callRows()).toEqual(rows)
  })

  it('shows a deleted session with a pull request as it was, at its place', async () => {
    write(log('one'), jsonl(...exchange('one', prompts[0]!, '2026-09-20T10:00:00Z', { m1: 100, m2: 200 }),
      { type: 'pr-link', sessionId: 'one', timestamp: '2026-09-20T10:05:00Z', prNumber: 4, prUrl: 'https://github.com/acme/app/pull/4', prRepository: 'acme/app' }))
    write(log('two'), jsonl(...exchange('two', prompts[1]!, '2026-09-20T12:00:00Z', { m3: 100 })))
    await update()
    const before = reads()
    const rows = callRows()
    unlinkSync(log('one'))
    await update()
    expect(callRows()).toEqual(rows)
    expect(reads()).toEqual(before)
    expect(kept()).toEqual(['one'])
    await expectSound()
  })

  it('takes a new price for the calls the logs still give, and keeps the rest', async () => {
    readCodex()
    const link = { type: 'pr-link', sessionId: 'one', timestamp: '2026-09-20T10:05:00Z', prNumber: 4, prUrl: 'https://github.com/acme/app/pull/4', prRepository: 'acme/app' }
    write(log('one'), jsonl(...exchange('one', prompts[0]!, '2026-09-20T10:00:00Z', { m1: 100, m2: 200 }), link))
    write(log('two'), jsonl(...exchange('two', prompts[1]!, '2026-09-20T12:00:00Z', { m3: 100 })))
    write(rollout('a'), jsonl(...codexLog('a', 'long', 0, [['2026-09-19T10:00:00Z', 100]])))
    write(rollout('b'), jsonl(...codexLog('b', 'long', 100, [['2026-09-20T12:00:00Z', 400]])))
    await update()
    // The parser remembers a deleted session with a pull request, and the second log of the other one is there.
    unlinkSync(log('one'))
    unlinkSync(rollout('a'))
    await update()
    expect(kept()).toEqual(['long', 'one'])
    const costs = () => Object.fromEntries(all('SELECT CAST(dedup_key AS BLOB) AS key, output_tokens, cost_usd FROM calls').map(row =>
      [`${Buffer.from(row['key'] as Uint8Array).toString().slice(0, 5)} ${row['output_tokens']}`, Number(row['cost_usd'])]))
    const before = costs()
    try {
      setPriceOverrides({ 'claude-sonnet-4-5': { input: 1, output: 1_000_000 }, 'gpt-5.3-codex': { input: 1, output: 1_000_000 } })
      await update()
      const now = costs()
      expect(Object.keys(now).filter(call => now[call] === before[call] && !call.startsWith('amp'))).toEqual(['codex 100'])
      expect(now['m1 100']).toBeGreaterThan(100)
      await expectSound()
      const rows = callRows()
      await update()
      expect(callRows()).toEqual(rows)
      // Also once the parser has forgotten the session.
      rmSync(join(home, 'cache'), { recursive: true })
      await update()
      expect(costs()).toEqual(now)
      // The same call with another time, as a corrected reader gives it.
      write(rollout('b'), jsonl(...codexLog('b', 'long', 100, [['2026-09-21T12:00:00Z', 400]])))
      await update()
      expect(all("SELECT c.day FROM calls c JOIN sessions s ON s.id = c.session_id WHERE s.native_id = 'long' ORDER BY c.ts").map(row => row['day'])).toEqual([20260919, 20260921])
      await expectSound()
    } finally { setPriceOverrides({}) }
  })

  it('stays when it is filed under the log of its subagent and its own is deleted', async () => {
    const agent = join(home, '.claude', 'projects', '-work-app', 'one', 'subagents', 'agent-a1.jsonl')
    write(agent, jsonl(...exchange('one', prompts[0]!, '2026-09-20T10:02:00Z', { s1: 100 }, { isSidechain: true, agentId: 'a1' })))
    await update()
    write(log('one'), jsonl(...exchange('one', prompts[1]!, '2026-09-20T10:00:00Z', { m1: 100, m2: 200 })))
    await update()
    const before = reads()
    const rows = callRows()
    unlinkSync(log('one'))
    await update()
    expect(kept()).toEqual(['one'])
    expect(callRows()).toEqual(rows)
    expect(reads()).toEqual(before)
    await expectSound()
  })
})

describe('a request that a kept session counts', () => {
  const first = exchange('A', prompts[0]!, '2026-09-20T10:00:00Z', { a1: 110 })
  const second = exchange('A', prompts[1]!, '2026-09-20T11:00:00Z', { a2: 220, a3: 330 })
  const own = exchange('B', prompts[2]!, '2026-09-21T10:00:00Z', { b1: 440, b2: 550 })

  /// A report of a few days reads the logs of those days and stores what it finds.
  async function fewDays() {
    restart()
    await parseAllSessions({ start: new Date('2026-09-20T00:00:00Z'), end: new Date('2026-09-22T12:00:00Z') }, 'claude')
  }

  /// Fill, delete A, update: nothing a report says changes, and B holds copies that count nowhere.
  async function afterDelete(copies: number, sessions: Record<string, [number, number]>) {
    await update()
    expect(perSession()).toEqual(sessions)
    const before = { reads: reads(), counted: counted(), doubles: doubles(), sums: sums() }
    unlinkSync(log('A'))
    await update()
    expect({ counted: counted(), doubles: doubles(), sums: sums() }).toEqual({ counted: before.counted, doubles: before.doubles, sums: before.sums })
    expect(kept()).toEqual(['A'])
    const [stored, counts] = sessions['B']!
    expect(perSession()['B']).toEqual([stored + copies, counts])
    expect(reads()).toEqual(before.reads)
    await expectSound()
    // The copies stay out in the updates after it, and in one that reads every log again.
    await update()
    rmSync(join(home, 'cache'), { recursive: true })
    await update()
    expect(counted()).toEqual(before.counted)
    expect(perSession()['B']).toEqual([stored + copies, counts])
    await expectSound()
  }

  it('is not counted again in a resumed session', async () => {
    write(log('A'), jsonl(...first, ...second))
    write(log('B'), jsonl(...copyInto('B', [...first, ...second]), ...own))
    await afterDelete(3, { 'T-a': [2, 2], 'T-b': [1, 1], A: [3, 3], B: [2, 2] })
  })

  it('is not counted again when the resumed log names the old session', async () => {
    write(log('A'), jsonl(...first, ...second))
    write(log('B'), jsonl(...first, ...second, ...own))
    await afterDelete(3, { 'T-a': [2, 2], 'T-b': [1, 1], A: [3, 3], B: [2, 2] })
  })

  it('is not counted again in a fork whose original went on', async () => {
    write(log('A'), jsonl(...first, ...second, ...exchange('A', prompts[3]!, '2026-09-21T09:00:00Z', { a4: 660, a5: 770 })))
    write(log('B'), jsonl(...copyInto('B', [...first, ...second]), ...own))
    await afterDelete(3, { 'T-a': [2, 2], 'T-b': [1, 1], A: [5, 5], B: [2, 2] })
  })

  it('is not counted again once the cache no longer gives back a session with a pull request', async () => {
    const link = { type: 'pr-link', sessionId: 'A', timestamp: '2026-09-20T10:05:00Z', cwd: '/work/app', prUrl: 'https://github.com/acme/app/pull/12' }
    write(log('A'), jsonl(...first, ...second, link))
    write(log('B'), jsonl(...copyInto('B', [...first, ...second]), ...own))
    await update()
    const before = counted()
    unlinkSync(log('A'))
    // The parser keeps such a session itself, as long as its cache is there.
    await update()
    expect(perSession()).toMatchObject({ A: [3, 3], B: [2, 2] })
    rmSync(join(home, 'cache'), { recursive: true })
    await update()
    expect(kept()).toEqual(['A'])
    expect(perSession()).toMatchObject({ A: [3, 3], B: [5, 2] })
    expect(counted()).toEqual(before)
    await expectSound()
  })

  it('is left out of a turn that goes on with a request of its own', async () => {
    const [ask, ...answers] = second
    write(log('A'), jsonl(...first, ask, answers[0]))
    write(log('B'), jsonl(...copyInto('B', [...first, ask!, answers[0]!]), { ...answers[1], sessionId: 'B' }, ...own))
    await afterDelete(2, { 'T-a': [2, 2], 'T-b': [1, 1], A: [2, 2], B: [3, 3] })
  })

  it('counts in the live session again once the log of the kept one is back', async () => {
    write(log('A'), jsonl(...first, ...second))
    write(log('B'), jsonl(...copyInto('B', [...first, ...second]), ...own))
    await update()
    const before = { reads: reads(), counted: counted(), sessions: perSession() }
    renameSync(log('A'), join(home, 'aside.jsonl'))
    await update()
    renameSync(join(home, 'aside.jsonl'), log('A'))
    await update()
    expect(kept()).toEqual([])
    expect({ reads: reads(), counted: counted(), sessions: perSession() }).toEqual(before)
    await expectSound()
  })

  it('counts in the live session once the old log is back with other messages', async () => {
    write(log('A'), jsonl(...first, ...second))
    write(log('B'), jsonl(...copyInto('B', [...first, ...second]), ...own))
    await update()
    const before = counted()
    unlinkSync(log('A'))
    await update()
    write(log('A'), jsonl(...exchange('A', prompts[3]!, '2026-09-21T09:00:00Z', { a4: 660 })))
    // A report of a few days leaves both to the next update.
    const stored = callRows()
    await fewDays()
    expect(callRows()).toEqual(stored)
    await update()
    expect(kept()).toEqual([])
    expect(perSession()).toMatchObject({ A: [1, 1], B: [5, 5] })
    expect(counted()).toMatchObject({ calls: Number(before['calls']) + 1, output: Number(before['output']) + 660 })
    expect(doubles()).toBe(0)
    await expectSound()
  })

  it('goes on counting where it was counted before', async () => {
    write(log('A'), jsonl(...first))
    write(log('B'), jsonl(...own))
    await update()
    // One request that both sessions count already, as two scans of parts of the history can leave it.
    database().exec("UPDATE calls SET dedup_key = 'b1', dedup_hash = (SELECT dedup_hash FROM calls WHERE dedup_key = 'b1') WHERE dedup_key = 'a1'")
    expect(doubles()).toBe(1)
    unlinkSync(log('A'))
    await update()
    const before = counted()
    // The exchange is stored again, with another count for its second answer.
    write(log('B'), jsonl(...exchange('B', prompts[2]!, '2026-09-21T10:00:00Z', { b1: 440, b2: 551 })))
    await update()
    expect(counted()).toMatchObject({ calls: before['calls'], output: Number(before['output']) + 1 })
    expect(doubles()).toBe(1)
  })

  it('is counted by the live session when its own log goes on', async () => {
    write(log('A'), jsonl(...first, ...second))
    write(log('B'), jsonl(...copyInto('B', [...first, ...second]), ...own))
    await update()
    unlinkSync(log('A'))
    await update()
    const before = counted()
    write(log('B'), jsonl(...copyInto('B', [...first, ...second]), ...own, ...exchange('B', prompts[4]!, '2026-09-21T12:00:00Z', { b3: 880 })))
    await update()
    expect(counted()).toMatchObject({ calls: Number(before['calls']) + 1, output: Number(before['output']) + 880 })
    expect(perSession()['B']).toEqual([6, 3])
    expect(doubles()).toBe(0)
    await expectSound()
  })

  it('stays with the kept session through a report of a few days that sees the delete first', async () => {
    write(log('A'), jsonl(...first, ...second))
    write(log('B'), jsonl(...copyInto('B', [...first, ...second]), ...own))
    await update()
    const before = { reads: reads(), counted: counted() }
    unlinkSync(log('A'))
    await fewDays()
    expect(counted()).toEqual(before.counted)
    await update()
    expect(kept()).toEqual(['A'])
    expect({ reads: reads(), counted: counted() }).toEqual(before)
  })

  it('counts in the live session when the old log was gone for such a report alone', async () => {
    write(log('A'), jsonl(...first, ...second))
    write(log('B'), jsonl(...copyInto('B', [...first, ...second]), ...own))
    await update()
    unlinkSync(log('A'))
    await fewDays()
    write(log('A'), jsonl(...exchange('A', prompts[3]!, '2026-09-21T09:00:00Z', { a4: 660 })))
    await update()
    expect(kept()).toEqual([])
    expect(perSession()).toMatchObject({ A: [1, 1], B: [5, 5] })
    await expectSound()
  })

  it('stays counted once in a week of seven logs that copy each other', async () => {
    // Five resumed in turn, each with the whole history before it, and two of their own.
    let history: Line[] = []
    const chain = ['s1', 's2', 's3', 's4', 's5']
    for (const [n, id] of chain.entries()) {
      history = [...copyInto(id, history), ...exchange(id, prompts[n]!, `2026-09-${17 + n}T10:00:00Z`, { [`${id}-1`]: 100 * n + 11, [`${id}-2`]: 100 * n + 22 })]
      write(log(id), jsonl(...history))
    }
    for (const id of ['x', 'y']) write(log(id), jsonl(...exchange(id, prompts[0]!, '2026-09-19T15:00:00Z', { [`${id}-1`]: 900 })))
    await update()
    const before = { reads: reads(), counted: counted(), doubles: doubles() }
    expect(one("SELECT count(*) FROM sessions s JOIN providers p ON p.id = s.provider_id WHERE p.name = 'claude'")).toBe(7)
    // The logs that own copied messages, one by one, and the middle of the chain first.
    for (const [n, id] of ['s2', 's1', 's4', 's3'].entries()) {
      unlinkSync(log(id))
      await update()
      expect(kept()).toHaveLength(n + 1)
      expect({ reads: reads(), counted: counted(), doubles: doubles() }, id).toEqual(before)
    }
    await expectSound()
  })

  describe('and the usage list of the desktop app names too', () => {
    const list = (day: number) => join(home, 'desktop', 'app', 'workspace', 'usage-ledger', `2026-09-${day}.ndjson`)
    /// One row of the list, `late` milliseconds after the minute of an answer of `exchange`.
    const entry = (iso: string, late: number, output: number, sessionId = 'local-1') => ({ ts: Date.parse(iso) + late, surface: 'code', sessionId, isError: false,
      models: { 'claude-sonnet-4-5': { inputTokens: 1000, outputTokens: output, cacheReadTokens: 5000, cacheWriteTokens: 0, webSearchRequests: 0 } } })
    const listed = () => Object.fromEntries(Object.entries(perSession()).filter(([id]) => !id.startsWith('T-')))
    const inAll = () => ({ counted: counted(), sums: sums(), saved: all('SELECT day, calls, round(cost_usd, 9) AS cost FROM saved_whole_days ORDER BY day') })

    it('is not counted again when its transcript is deleted', async () => {
      write(log('A'), jsonl(...first, ...second))
      // The three answers, and a request that has no transcript.
      const rows = [entry('2026-09-20T10:01:00Z', 120, 110), entry('2026-09-20T11:01:00Z', 900, 220), entry('2026-09-20T11:02:00Z', 29_000, 330), entry('2026-09-20T12:00:00Z', 0, 999)]
      write(list(20), jsonl(...rows))
      await update()
      const before = inAll()
      const [[local]] = Object.entries(listed()).filter(([id]) => id !== 'A') as [[string, number[]]]
      expect(listed()).toEqual({ A: [3, 3], [local]: [1, 1] })
      unlinkSync(log('A'))
      for (const again of [false, true]) {
        if (again) rmSync(join(home, 'cache'), { recursive: true })
        await update()
        expect(listed()).toEqual({ A: [3, 3], [local]: [4, 1] })
        expect(inAll()).toEqual(before)
        await expectSound()
      }
      // The list goes on. The transcript is back.
      appendFileSync(list(20), jsonl(entry('2026-09-20T13:00:00Z', 0, 110)))
      await update()
      expect(listed()).toEqual({ A: [3, 3], [local]: [5, 2] })
      write(log('A'), jsonl(...first, ...second))
      await update()
      expect(listed()).toEqual({ A: [3, 3], [local]: [2, 2] })
      expect(kept()).toEqual([])
      await expectSound()
    })

    it('takes one row of the list for each request, over sessions and updates', async () => {
      write(log('A'), jsonl(...first))
      // Three rows alike within half a minute: one of them is the answer.
      const alike = (late: number, id: string) => entry('2026-09-20T10:01:00Z', late, 110, id)
      write(list(20), jsonl(alike(100, 'local-1'), alike(5000, 'local-1'), alike(9000, 'local-2')))
      await update()
      const before = inAll()
      expect(Object.values(listed()).reduce((n, [, counts]) => n + counts!, 0)).toBe(3)
      unlinkSync(log('A'))
      await update()
      expect(inAll()).toEqual(before)
      // The second session of the list alone is stored again.
      appendFileSync(list(20), jsonl(entry('2026-09-20T15:00:00Z', 0, 77, 'local-2')))
      await update()
      expect(counted()).toMatchObject({ calls: Number(before.counted['calls']) + 1 })
      await expectSound()
    })

    it('counts what only looks alike', async () => {
      write(log('A'), jsonl(...first))
      write(list(20), jsonl(entry('2026-09-20T10:01:00Z', 31_000, 110), entry('2026-09-20T10:01:00Z', 0, 111)))
      await update()
      const before = inAll()
      expect(counted()).toMatchObject({ calls: 6 })
      unlinkSync(log('A'))
      await update()
      expect(inAll()).toEqual(before)
      await expectSound()
    })
  })

  it('keeps the stamp of the old reader where it counts, beside a copy with the stamp of the new one', async () => {
    write(log('A'), jsonl(...first, ...second))
    write(log('B'), jsonl(...copyInto('B', [...first, ...second]), ...own))
    await update()
    const before = { counted: counted(), doubles: doubles() }
    const stamps = () => Object.fromEntries(all(`SELECT s.native_id AS id, group_concat(DISTINCT r.version) AS versions FROM calls c
      JOIN sessions s ON s.id = c.session_id LEFT JOIN parsers r ON r.id = c.parser_id WHERE s.native_id IN ('A', 'B') GROUP BY s.id`)
      .map(row => [row['id'], row['versions']]))
    const next = `${CLAUDE_VERSION}-next-v1`
    unlinkSync(log('A'))
    PROVIDER_PARSE_VERSIONS.claude = next
    await update()
    expect(kept()).toEqual(['A'])
    expect(stamps()).toEqual({ A: CLAUDE_VERSION, B: next })
    expect(perSession()).toMatchObject({ A: [3, 3], B: [5, 2] })
    expect({ counted: counted(), doubles: doubles() }).toEqual(before)
    expect(one('SELECT count(*) FROM calls WHERE parser_id IS NULL')).toBe(0)
    await expectSound()
    // The log is back and read by the new reader.
    write(log('A'), jsonl(...first, ...second))
    await update()
    expect(stamps()).toEqual({ A: next, B: next })
    expect(perSession()).toMatchObject({ A: [3, 3], B: [2, 2] })
    expect(one('SELECT count(*) FROM calls WHERE parser_id IS NULL')).toBe(0)
    await expectSound()
  })

  it('gives its place back when it was stored under the log that now copies it', async () => {
    write(log('A'), jsonl(...first, ...second))
    write(log('B'), jsonl(...copyInto('B', [...first, ...second]), ...own))
    await update()
    // As a pass that listed B first stores it.
    database().exec(`UPDATE calls SET source_id = (SELECT source_id FROM sessions WHERE native_id = 'B')
      WHERE session_id = (SELECT id FROM sessions WHERE native_id = 'A')`)
    const before = counted()
    unlinkSync(log('A'))
    await update()
    expect(counted()).toEqual(before)
    expect(perSession()['B']).toEqual([5, 2])
    expect(all(`SELECT DISTINCT f.path FROM calls c JOIN sessions s ON s.id = c.session_id JOIN sources f ON f.id = c.source_id WHERE s.native_id = 'A'`))
      .toEqual([{ path: log('A') }])
  })
})

describe('another time zone', () => {
  /// Calls and turns whose day is not the local day of their time.
  const misplaced = () => ['calls', 'turns'].flatMap(table => all(`SELECT ts, day FROM ${table} WHERE ts <> 0`)).filter(row => {
    const at = new Date(Number(row['ts']))
    return row['day'] !== at.getFullYear() * 10000 + (at.getMonth() + 1) * 100 + at.getDate()
  }).length

  it('puts the calls and turns of three kept sessions on the day of the new zone', async () => {
    // By the clock of Greenwich late in the evening: the next day in Tokyo.
    for (const [n, id] of ['one', 'two', 'live'].entries()) {
      write(log(id), jsonl(...exchange(id, prompts[n]!, `2026-09-${18 + n}T20:00:00Z`, { [`${id}-1`]: 100 + n, [`${id}-2`]: 200 + n })))
    }
    await update()
    for (const path of [log('one'), log('two'), thread('T-b')]) unlinkSync(path)
    await update()
    expect(kept()).toEqual(['T-b', 'one', 'two'])
    expect(misplaced()).toBe(0)
    const before = counted()
    const days = () => all(`SELECT DISTINCT c.day FROM calls c JOIN sessions s ON s.id = c.session_id WHERE s.native_id IN ('one', 'two', 'T-b') ORDER BY 1`).map(row => row['day'])
    expect(days()).toEqual([20260918, 20260919, 20260921])

    vi.stubEnv('TZ', 'Asia/Tokyo')
    expect(currentTzKey()).toBe('Asia/Tokyo')
    await update()
    expect(misplaced()).toBe(0)
    expect(days()).toEqual([20260919, 20260920, 20260921])
    expect(counted()).toEqual(before)
    expect(sums()['calls']).toBe(before['calls'])
    expect(all('SELECT day, sum(calls) AS calls FROM day_totals GROUP BY day')).toEqual(all('SELECT day, count(*) AS calls FROM calls WHERE counted = 1 GROUP BY day'))
    await expectSound()
  })

  it('moves the copies of a request with it, and counts it once on its new day', async () => {
    const lines = exchange('A', prompts[0]!, '2026-09-18T20:00:00Z', { a1: 110, a2: 220 })
    write(log('A'), jsonl(...lines))
    // The first of its own answers belongs to the turn that is a copy until then.
    write(log('B'), jsonl(...copyInto('B', lines), ...exchange('B', prompts[1]!, '2026-09-19T20:00:00Z', { b1: 330 }).slice(1),
      ...exchange('B', prompts[2]!, '2026-09-20T20:00:00Z', { b2: 440 })))
    await update()
    unlinkSync(log('A'))
    await update()
    expect(perSession()).toMatchObject({ A: [2, 2], B: [4, 2] })
    const before = { counted: counted(), sessions: perSession(), sums: sums() }
    const days = (where: string) => all(`SELECT DISTINCT day FROM calls WHERE dedup_key LIKE '%${where}%' ORDER BY 1`).map(row => row['day'])
    expect([days('a1'), days('b1'), days('b2')]).toEqual([[20260918], [20260919], [20260920]])

    for (const [zone, expected] of [['Asia/Tokyo', [[20260919], [20260920], [20260921]]], ['UTC', [[20260918], [20260919], [20260920]]]] as const) {
      vi.stubEnv('TZ', zone)
      await update()
      expect(misplaced(), zone).toBe(0)
      expect([days('a1'), days('b1'), days('b2')], zone).toEqual(expected)
      expect({ counted: counted(), sessions: perSession(), sums: sums() }, zone).toEqual(before)
      expect(doubles(), zone).toBe(0)
      await expectSound()
    }
  })
})

describe('every command', () => {
  const run = (env: Record<string, string>, args: string[], input = '') => {
    const result = spawnSync(process.execPath, ['--import', 'tsx', '--import', './scripts/db-parity-clock.mjs', 'src/cli.ts', ...args], {
      env, input, encoding: 'utf8', timeout: 120_000, maxBuffer: 64 * 1024 * 1024,
    })
    if (result.error) throw result.error
    expect(result.status, result.stderr).toBe(0)
    return result.stdout
  }
  const ranges = [['--period', 'week'], ['--period', '30days'], ['--period', 'all'], ['--from', '2026-09-20', '--to', '2026-09-21']]
  const tools = [[], ['--provider', 'claude'], ['--provider', 'codex'], ['--provider', 'amp']]
  const pair = ['--model-a', 'claude-opus-4-6', '--model-b', 'claude-sonnet-4-5']
  const requests = [
    ...tools.map(tool => ['status', '--format', 'json', ...tool]),
    ['today', '--format', 'json'], ['month', '--format', 'json'],
    ['compare-periods', '--from-a', '2026-09-20', '--to-a', '2026-09-20', '--from-b', '2026-09-21', '--to-b', '2026-09-22', '--format', 'json'],
    ...ranges.flatMap(range => tools.flatMap(tool => [
      ['report', '--format', 'json'], ['status', '--format', 'menubar-json', '--no-optimize'], ['overview', '--no-color'],
      ['models', '--format', 'json', '--min-cost', '0'], ['models', '--format', 'json', '--min-cost', '0', '--by-task'],
      ['models', '--format', 'json', '--min-cost', '0', '--by-agent'], ['audit', '--format', 'json'],
      ['sessions', '--format', 'json'], ['sessions', '--format', 'json', '--by-pr'], ['sessions', '--format', 'json', '--contributions'],
      ['sessions', '--format', 'json', '--by-work-unit'], ['compare', '--format', 'json'], ['compare', '--format', 'json', ...pair],
      ['spend', '--format', 'flow-json'], ['spend', '--format', 'branch-json'],
    ].map(command => [...command, ...range, ...tool]))),
  ]

  it('answers as before when every log of a tool is gone', async () => {
    const root = join(home, 'cli')
    const db = join(root, 'usage.sqlite')
    const env = {
      PATH: root, TMPDIR: home, TMP: home, TEMP: home, CODEBURN_ARCHIVE: 'off', CODEBURN_TELEMETRY: '0', CODEBURN_FX_NO_FETCH: '1',
      CODEBURN_PARITY_CLOCK: '2026-09-22T13:00:00Z', CODEBURN_DB_PATH: db, CODEBURN_DB_BACKGROUND: '0',
      ...isolated(root, { ...await buildHome('claude', root), ...await buildHome('codex', root), ...await buildHome('amp', root) }),
    }
    const lines = exchange('A', prompts[0]!, '2026-09-20T10:00:00Z', { a1: 110, a2: 220 })
    write(join(root, '.claude', 'projects', '-work-app', 'A.jsonl'), jsonl(...lines))
    write(join(root, '.claude', 'projects', '-work-app', 'B.jsonl'), jsonl(...copyInto('B', lines), ...exchange('B', prompts[1]!, '2026-09-21T10:00:00Z', { b1: 330 })))
    const input = jsonl(...requests.map((args, id) => ({ id, args })))
    const ask = () => new Map(run(env, ['db', 'serve', '--stdio'], input).trim().split('\n').map(line => {
      const { id, ok, reader, output, error } = JSON.parse(line)
      const args = requests[id]!
      // Two things may change: which logs are in use right now, and the mark the parser itself puts on a deleted
      // session with a pull request.
      const report = ok && args[0] !== 'overview' ? JSON.parse(output, (key, value) => key === 'liveSessions' || key === 'retained' ? undefined : value) : output
      return [args.join(' '), { ok, reader, report, error }]
    }))
    run(env, ['db', 'refresh'])
    const before = ask()
    expect(before.size).toBe(requests.length)
    expect([...before.values()].filter(frame => frame.ok).length).toBeGreaterThan(200)
    for (const path of ['codex', '.claude/projects/-work-app/A.jsonl', 'amp', '.claude/projects']) {
      rmSync(join(root, path), { recursive: true })
      run(env, ['db', 'refresh'])
      const after = ask()
      for (const [request, frame] of before) expect(after.get(request), `${path}: ${request}`).toEqual(frame)
    }
  }, 300_000)
})
