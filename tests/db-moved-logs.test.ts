import { appendFileSync, cpSync, mkdtempSync, renameSync, rmSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { closeDbWriter, database } from '../src/db/connection.js'
import { writeParsedProjects } from '../src/db-writer.js'
import { refreshUsageDatabase, type WorkerBaseline } from '../src/db/refresh.js'
import { fillStore, loadStoreNames } from '../src/db/store.js'
import { clearSessionCache, parsedTurnsToCachedTurns, refreshDbSessions } from '../src/parser.js'
import { amp, createAmpProvider } from '../src/providers/amp.js'
import { codebuff, createCodebuffProvider } from '../src/providers/codebuff.js'
import { codex, createCodexProvider } from '../src/providers/codex.js'
import { createOmpProvider, omp } from '../src/providers/pi.js'
import { createZerostackProvider, zerostack } from '../src/providers/zerostack.js'
import { clearLoadCacheMemo } from '../src/session-cache.js'
import seedAmp from './fixtures/served/amp.js'
import seedCodebuff from './fixtures/served/codebuff.js'
import seedCodex from './fixtures/served/codex.js'
import seedCopilot from './fixtures/served/copilot.js'
import { jsonl, write } from './fixtures/served/index.js'
import seedLingTai from './fixtures/served/lingtai-tui.js'
import seedZerostack from './fixtures/served/zerostack.js'

let home: string

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'db-moved-logs-'))
  const env = {
    HOME: home, CODEBURN_CACHE_DIR: join(home, 'cache'), CODEBURN_DB_PATH: join(home, 'usage.sqlite'),
    CODEBURN_ARCHIVE: 'off', CODEBURN_PRICING_SNAPSHOT_ONLY: '1',
  }
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v)
  vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
  // Copilot keeps the usage of a deleted log for 90 days.
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-04-20T12:00:00Z') })
  clearSessionCache()
  clearLoadCacheMemo()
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

const claudeLog = (folder: string, id: string) => join(home, folder, 'projects', '-work-app', `${id}.jsonl`)
const answer = (session: string, id: string, minute: number) => [
  { type: 'user', sessionId: session, cwd: '/work/app', timestamp: `2026-04-15T10:${minute}:00Z`, message: { role: 'user', content: 'ask ' + id } },
  { type: 'assistant', sessionId: session, cwd: '/work/app', timestamp: `2026-04-15T10:${minute + 1}:00Z`, message: {
    id, role: 'assistant', type: 'message', model: 'claude-sonnet-4-5', content: [{ type: 'text', text: 'done' }],
    usage: { input_tokens: 100, output_tokens: 20 },
  } },
]

/// Per tool: how its folder of made-up logs is made, and the variable that names the folder.
const TOOLS: Record<string, { seed: () => unknown; folder: string; root: string }> = {
  claude: {
    root: 'CLAUDE_CONFIG_DIR', folder: '.claude',
    seed: () => {
      write(claudeLog('.claude', 'one'), jsonl(...answer('one', 'm1', 10), ...answer('one', 'm2', 20)))
      write(claudeLog('.claude', 'two'), jsonl(...answer('two', 'm3', 30)))
    },
  },
  codex: {
    root: 'CODEX_HOME', folder: 'codex',
    seed: () => {
      seedCodex(home)
      // A task left open: the reader saves where it goes on, and a tool that no answer has named yet.
      for (const log of ['14/rollout-a', '15/rollout-b']) {
        appendFileSync(join(home, 'codex', 'sessions', '2026', '04', log + '.jsonl'), jsonl(
          { type: 'response_item', timestamp: '2026-04-16T10:00:00Z', payload: { type: 'function_call', name: 'shell', arguments: '{"command":["ls"]}' } },
          { type: 'event_msg', timestamp: '2026-04-16T10:01:00Z', payload: { type: 'task_started' } },
        ))
      }
    },
  },
  amp: { root: 'AMP_DATA_DIR', folder: 'amp', seed: () => seedAmp(home) },
}

function readFrom(tool: string, folder: string) {
  vi.stubEnv(TOOLS[tool]!.root, join(home, folder))
  // The registry captures these folders when it is loaded.
  if (tool === 'amp') vi.spyOn(amp, 'discoverSessions').mockImplementation(createAmpProvider().discoverSessions)
  if (tool === 'codex') vi.spyOn(codex, 'discoverSessions').mockImplementation(createCodexProvider(join(home, folder)).discoverSessions)
}

/// Runs an update in a new process, unless a worker is kept, and counts the rows of calls, turns and sessions it wrote.
async function update(worker?: WorkerBaseline) {
  if (!worker) {
    clearSessionCache()
    clearLoadCacheMemo()
    closeDbWriter()
  }
  const db = database()
  db.exec('DROP TABLE IF EXISTS temp.written; CREATE TEMP TABLE written(tab TEXT)')
  for (const table of ['calls', 'turns', 'sessions', 'session_day']) for (const what of ['INSERT', 'UPDATE', 'DELETE']) {
    db.exec(`CREATE TEMP TRIGGER written_${table}_${what} AFTER ${what} ON main.${table} BEGIN INSERT INTO written VALUES ('${table}'); END`)
  }
  await refreshUsageDatabase(undefined, worker)
  const written = Object.fromEntries(db.prepare('SELECT tab, count(*) AS n FROM written GROUP BY tab').all().map(row => [String(row.tab), Number(row.n)]))
  for (const { name } of db.prepare("SELECT name FROM temp.sqlite_master WHERE type = 'trigger'").all()) db.exec(`DROP TRIGGER temp.${name}`)
  return written
}

const paths = () => database().prepare('SELECT id, path FROM sources ORDER BY id').all().map(row => [row.id, String(row.path)] as const)
function calls() {
  const rows = database().prepare('SELECT c.*, f.path FROM calls c JOIN sources f ON f.id = c.source_id ORDER BY c.id')
  rows.setReadBigInts(true)
  return rows.all()
}

/// Per session: the requests it holds, and those it counts.
const perSession = () => Object.fromEntries(database().prepare(`SELECT s.native_id AS id, count(*) AS stored, sum(c.counted) AS counted FROM sessions s
  JOIN calls c ON c.session_id = s.id GROUP BY s.id ORDER BY 1`).all().map(row => [row.id, [row.stored, row.counted]]))

const sums = () => database().prepare('SELECT day, sum(calls) AS calls, sum(cost_usd) AS cost, sum(input_tokens) AS input FROM day_totals GROUP BY day ORDER BY day').all()

/// Where the reader of Codex goes on in each log, and what it holds back until then.
const resume = () => database().prepare(`SELECT r.*, group_concat(i.list || i.position || i.value) AS items
  FROM source_resume r LEFT JOIN source_resume_items i USING (source_id) GROUP BY r.source_id ORDER BY r.source_id`).all()

async function expectSound() {
  const db = database()
  expect(db.prepare('PRAGMA foreign_key_check').all()).toEqual([])
  const sums = () => db.prepare('SELECT * FROM session_day ORDER BY day, session_id, record, project_id, model_id, git_branch, route, category, skill, billing').all()
  const kept = sums()
  const names = await loadStoreNames(db)
  db.exec('BEGIN')
  fillStore(db, names)
  expect(kept).toEqual(sums())
  db.exec('ROLLBACK')
}

it.each(Object.keys(TOOLS))('writes no call again when the folder with the logs of %s moves', async tool => {
  const { seed, folder } = TOOLS[tool]!
  await seed()
  readFrom(tool, folder)
  expect((await update()).calls).toBeGreaterThan(0)
  const before = { paths: paths(), calls: calls(), resume: resume() }
  if (tool === 'codex') expect(before.resume).toMatchObject([{ items: expect.any(String) }, { items: expect.any(String) }])
  expect(before.calls.length).toBeGreaterThan(1)

  renameSync(join(home, folder), join(home, 'moved-' + folder))
  readFrom(tool, 'moved-' + folder)
  expect(await update()).toEqual({})
  const to = (path: string) => path.replace(join(home, folder), join(home, 'moved-' + folder))
  expect(paths()).toEqual(before.paths.map(([id, path]) => [id, to(path)]))
  expect(calls()).toEqual(before.calls.map(call => ({ ...call, path: to(String(call.path)) })))
  expect(resume()).toEqual(before.resume)
  await expectSound()
  expect(await update()).toEqual({})
})

const ompLog = (cwd: string, ...ids: string[]) => jsonl({ type: 'session', version: 3, id: 'one', timestamp: '2026-04-15T10:00:00.000Z', cwd }, ...ids.flatMap((id, n) => [
  { type: 'message', id: 'ask-' + id, timestamp: `2026-04-15T10:${n + 10}:00.000Z`, message: { role: 'user', content: [{ type: 'text', text: 'ask ' + id }] } },
  { type: 'message', id, timestamp: `2026-04-15T10:${n + 10}:30.000Z`, message: { role: 'assistant', content: [], model: 'claude-sonnet-4-5', responseId: 'resp-' + id, usage: { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0 } } },
]))
/// Tools that put the path of the log into the name of its calls.
const NAMED_BY_PATH: Record<string, { seed: () => unknown; read: (folder: string) => void }> = {
  'LingTai': { seed: () => seedLingTai(home), read: folder => vi.stubEnv('LINGTAI_HOME', join(folder, 'lingtai')) },
  'Codebuff': { seed: () => seedCodebuff(home), read: folder => { vi.spyOn(codebuff, 'discoverSessions').mockImplementation(createCodebuffProvider(join(folder, 'codebuff')).discoverSessions) } },
  'ZeroStack': { seed: () => seedZerostack(home), read: folder => { vi.spyOn(zerostack, 'discoverSessions').mockImplementation(createZerostackProvider(join(folder, 'zs-data', 'sessions')).discoverSessions) } },
  'OMP': {
    seed: () => write(join(home, 'omp', '--work-app--', 'one.jsonl'), ompLog('/work/app', 'a', 'b')),
    read: folder => { vi.spyOn(omp, 'discoverSessions').mockImplementation(createOmpProvider(join(folder, 'omp')).discoverSessions) },
  },
  'the usage list of the Claude desktop app': {
    seed: () => {
      TOOLS['claude']!.seed()
      write(join(home, 'desktop', 'app', 'workspace', 'usage-ledger', '2026-04-15.ndjson'), jsonl(...[1, 2].map(n => ({
        ts: Date.parse(`2026-04-15T10:0${n}:00Z`), surface: 'cowork', sessionId: 'local', models: { 'claude-sonnet-4-5': { inputTokens: n, outputTokens: 5 } } }))))
    },
    read: folder => {
      vi.stubEnv('CLAUDE_CONFIG_DIR', join(folder, '.claude'))
      vi.stubEnv('CODEBURN_DESKTOP_SESSIONS_DIR', join(folder, 'desktop'))
    },
  },
}
it.each(Object.keys(NAMED_BY_PATH))('counts no call twice when the home folder gets another name: %s', async tool => {
  const { seed, read } = NAMED_BY_PATH[tool]!
  await seed()
  read(home)
  await update()
  const before = { sessions: perSession(), sums: sums() }
  expect(Object.keys(before.sessions).length).toBeGreaterThan(0)

  const there = home + '-new'
  renameSync(home, there)
  try {
    vi.stubEnv('CODEBURN_CACHE_DIR', join(there, 'cache'))
    vi.stubEnv('CODEBURN_DB_PATH', join(there, 'usage.sqlite'))
    closeDbWriter()
    read(there)
    await update()
    expect({ sessions: perSession(), sums: sums() }).toEqual(before)
    expect(calls().filter(({ path }) => !String(path).startsWith(there))).toEqual([])
    expect(database().prepare('SELECT count(*) AS n FROM sessions WHERE retained_since IS NOT NULL').get()).toEqual({ n: 0 })
    await expectSound()
    expect(await update()).toEqual({})
  } finally {
    closeDbWriter()
    renameSync(there, home)
  }
})

it('files a session of OMP under the folder it was moved to', async () => {
  NAMED_BY_PATH['OMP']!.seed()
  NAMED_BY_PATH['OMP']!.read(home)
  await update()
  rmSync(join(home, 'omp', '--work-app--'), { recursive: true })
  write(join(home, 'omp', '--work-lib--', 'one.jsonl'), ompLog('/work/lib', 'a', 'b', 'c'))
  await update()
  expect(perSession()).toEqual({ one: [3, 3] })
  expect(database().prepare('SELECT j.path, sum(d.calls) AS calls FROM day_totals d JOIN projects j ON j.id = d.project_id GROUP BY 1').all()).toEqual([{ path: '/work/lib', calls: 3 }])
  await expectSound()
})

it('keeps the calls while a tool still counts the old copy, and moves them without a write once it no longer does', async () => {
  for (const [k, v] of Object.entries(await seedCopilot(home) as Record<string, string>)) vi.stubEnv(k, v)
  await update()
  const before = calls()
  expect(before).toHaveLength(5)
  const [from, to] = ['copilot-state', 'moved'].map(name => join(home, name)) as [string, string]
  renameSync(from, to)
  vi.stubEnv('CODEBURN_COPILOT_SESSION_STATE_DIR', to)
  const touched = new Date('2026-04-20T11:00:00Z')
  for (const id of ['sess-a', 'sess-b']) utimesSync(join(to, id, 'events.jsonl'), touched, touched)
  expect(await update()).toEqual({})
  expect(calls()).toEqual(before)
  // Copilot counts the usage of a deleted log for 90 days.
  vi.setSystemTime(new Date('2026-09-20T12:00:00Z'))
  expect(await update()).toEqual({})
  expect(calls()).toEqual(before.map(call => ({ ...call, path: String(call.path).replace(from, to) })))
  expect(database().prepare('SELECT mtime_ms FROM sources').all()).toEqual([{ mtime_ms: +touched }, { mtime_ms: +touched }])
  await expectSound()
})

it('writes only the new turn of a log that moved and went on, in a worker that stays open too', async () => {
  const worker: WorkerBaseline = {}
  await TOOLS.claude!.seed()
  readFrom('claude', '.claude')
  // A log that names a pull request stays in the results after it is deleted.
  appendFileSync(claudeLog('.claude', 'one'), jsonl({ type: 'pr-link', sessionId: 'one', timestamp: '2026-04-15T10:22:00Z', prNumber: 4, prUrl: 'https://github.com/acme/app/pull/4', prRepository: 'acme/app' }))
  await update(worker)
  const before = calls()
  renameSync(join(home, '.claude'), join(home, 'moved'))
  readFrom('claude', 'moved')
  appendFileSync(claudeLog('moved', 'two'), jsonl(...answer('two', 'm4', 40)))
  expect(await update(worker)).toMatchObject({ calls: 1, turns: 1 })
  expect(calls().slice(0, 3)).toMatchObject(before.map(({ path, ...call }) => call))
  expect(calls()).toHaveLength(4)
  await expectSound()
  expect(await update(worker)).toEqual({})
})

it('keeps what stood only in a deleted log when a shorter copy of it is left, also when that one goes on or the log comes back', async () => {
  vi.stubEnv('CLAUDE_CONFIG_DIR', join(home, 'claude'))
  const log = claudeLog('claude', 's'), copy = log.replace('-work-app', '-work-lib')
  const lines = [...answer('s', 'm1', 10), ...answer('s', 'm2', 20), ...answer('s', 'm3', 30)]
  write(log, jsonl(...lines))
  write(copy, jsonl(...lines.slice(0, 2)))
  const counted = () => database().prepare('SELECT CAST(dedup_key AS TEXT) AS key, count(*) AS n FROM calls WHERE counted = 1 GROUP BY 1 ORDER BY 1').all().map(row => `${row['key']} ${row['n']}`)
  const update = async () => { clearSessionCache(); await refreshUsageDatabase(); return counted() }
  expect(await update()).toEqual(['m1 1', 'm2 1', 'm3 1'])
  rmSync(log)
  expect(await update()).toEqual(['m1 1', 'm2 1', 'm3 1'])
  appendFileSync(copy, jsonl(...answer('s', 'm4', 40)))
  expect(await update()).toEqual(['m1 1', 'm2 1', 'm3 1', 'm4 1'])
  write(log, jsonl(...lines))
  expect(await update()).toEqual(['m1 1', 'm2 1', 'm3 1', 'm4 1'])
})

it('takes a copy under another session for a new log and not for the old one at a new place', async () => {
  await TOOLS.claude!.seed()
  readFrom('claude', '.claude')
  await update()
  const before = paths()
  cpSync(claudeLog('.claude', 'one'), claudeLog('.claude', 'copy'))
  rmSync(claudeLog('.claude', 'one'))
  expect((await update()).calls).toBeGreaterThan(0)
  // The old session stays with the row of its log. The copy has a new one, and counts nothing a second time.
  expect(paths()).toEqual([...before, [expect.any(Number), claudeLog('.claude', 'copy')]])
  expect(perSession()).toEqual({ copy: [2, 0], one: [2, 2], two: [1, 1] })
  await expectSound()
})

it('keeps the session of a deleted log at the old place while the folder with the other logs moves', async () => {
  await TOOLS.claude!.seed()
  // Goes on from the other session: its log repeats what is counted there, and has an answer of its own.
  write(claudeLog('.claude', 'resumed'), jsonl(...answer('resumed', 'm1', 10), ...answer('resumed', 'm2', 20), ...answer('resumed', 'm5', 50)))
  readFrom('claude', '.claude')
  await update()
  expect(perSession()).toEqual({ one: [2, 2], resumed: [1, 1], two: [1, 1] })
  const before = { paths: paths(), calls: calls() }
  const of = (rows: ReturnType<typeof calls>, id: string) => rows.filter(call => String(call.path).endsWith(`${id}.jsonl`))

  rmSync(claudeLog('.claude', 'one'))
  renameSync(join(home, '.claude'), join(home, 'moved'))
  readFrom('claude', 'moved')
  await update()
  const to = (path: string) => path.replace(join(home, '.claude'), join(home, 'moved'))
  // Every log keeps the number of its row, and only the deleted one its place.
  expect(paths()).toEqual(before.paths.map(([id, path]) => [id, path === claudeLog('.claude', 'one') ? path : to(path)]))
  expect(of(calls(), 'one')).toEqual(of(before.calls, 'one'))
  expect(of(calls(), 'two')).toEqual(of(before.calls, 'two').map(call => ({ ...call, path: to(String(call.path)) })))
  expect(perSession()).toEqual({ one: [2, 2], resumed: [3, 1], two: [1, 1] })
  await expectSound()
  expect(await update()).toEqual({})
})

it.each([['in new processes', undefined], ['in a worker that stays open', {} as WorkerBaseline]])(
  'takes up sessions again whose folder was gone for one update and is back at another place, %s', async (_, worker) => {
    await TOOLS.claude!.seed()
    readFrom('claude', '.claude')
    await update(worker)
    const before = { paths: paths(), calls: calls() }
    const kept = () => database().prepare('SELECT count(*) AS n FROM sessions WHERE retained_since IS NOT NULL').get()!.n
    renameSync(join(home, '.claude'), join(home, 'moved'))
    expect(await update(worker)).toEqual({ sessions: 2 })
    expect(kept()).toBe(2)
    expect(calls()).toEqual(before.calls)

    readFrom('claude', 'moved')
    const written = await update(worker)
    expect(kept()).toBe(0)
    expect(written.calls ?? 0).toBe(0)
    const to = (path: string) => path.replace(join(home, '.claude'), join(home, 'moved'))
    expect(paths()).toEqual(before.paths.map(([id, path]) => [id, to(path)]))
    expect(calls()).toEqual(before.calls.map(call => ({ ...call, path: to(String(call.path)) })))
    await expectSound()
    expect(await update(worker)).toEqual({})
  })

it('writes no call again when a session filed under the log of its subagent moves', async () => {
  const agent = join(home, '.claude', 'projects', '-work-app', 'one', 'subagents', 'agent-a1.jsonl')
  write(agent, jsonl(...answer('one', 's1', 12).map(row => ({ ...row, isSidechain: true, agentId: 'a1' }))))
  readFrom('claude', '.claude')
  await update()
  write(claudeLog('.claude', 'one'), jsonl(...answer('one', 'm1', 10), ...answer('one', 'm2', 20)))
  await update()
  renameSync(join(home, '.claude'), join(home, 'moved'))
  readFrom('claude', 'moved')
  expect(await update()).toEqual({})
  await expectSound()
})

it('gives a log with calls of its own no other row when it takes over the calls of a deleted one', async () => {
  await seedAmp(home)
  readFrom('amp', 'amp')
  const [project] = await refreshDbSessions('amp')
  const session = project!.sessions.find(s => s.apiCalls === 2)!
  const file = (ino: number, turns: typeof session.turns) => ({
    fingerprint: { dev: 1, ino, sizeBytes: 120, mtimeMs: 100 }, turns: parsedTurnsToCachedTurns(turns), mcpInventory: [],
  })
  const write = async (files: Record<string, ReturnType<typeof file>>) => {
    await writeParsedProjects([{ ...project!, sessions: [session] }], {
      allTime: true, walked: ['amp'], failed: [], discovered: [], sections: { amp: { envFingerprint: '', files } },
    }, true)
    expect(database().prepare('PRAGMA foreign_key_check').all()).toEqual([])
    return calls().map(call => call.path)
  }
  // Each of the two logs holds one of the two replies.
  expect(await write({ a: file(1, session.turns.slice(0, 1)), b: file(2, session.turns.slice(1)) })).toEqual(['a', 'b'])
  const own = paths().find(([, path]) => path === 'b')
  expect(await write({ b: file(2, session.turns) })).toEqual(['b', 'b'])
  expect(paths()).toEqual([own])
})
