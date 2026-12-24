// An update with nothing changed reads no log and writes no row. Anything that can change the numbers without a changed log is noticed.
import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { closeDbWriter, database } from '../src/db/connection.js'
import { dailyCachePath } from '../src/daily-cache.js'
import { RecentLogs } from '../src/db/file-pass.js'
import { refreshUsageDatabase, type WorkerBaseline } from '../src/db/refresh.js'
import { clearSessionCache } from '../src/parser.js'
import { clearLoadCacheMemo, PROVIDER_PARSE_VERSIONS } from '../src/session-cache.js'
import { opened } from './db-opened.js'
import { buildHome } from './db-provider-samples.js'
import { isolated } from './fixtures/served/index.js'

let home: string
let env: Record<string, string>
const CLAUDE_VERSION = PROVIDER_PARSE_VERSIONS.claude!

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'db-unchanged-'))
  env = { ...isolated(home), CODEBURN_ARCHIVE: 'off', CODEBURN_TELEMETRY: '0', CODEBURN_DB_PATH: join(home, 'usage.sqlite'), CODEBURN_PRICING_SNAPSHOT_ONLY: '1' }
  for (const tool of ['claude', 'codex', 'gemini'] as const) Object.assign(env, await buildHome(tool, home))
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v)
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-01T12:00:00Z') })
  newProcess()
})

afterEach(() => {
  PROVIDER_PARSE_VERSIONS.claude = CLAUDE_VERSION
  newProcess()
  vi.useRealTimers()
  vi.unstubAllEnvs()
  rmSync(home, { recursive: true, force: true })
})

function newProcess() {
  clearSessionCache()
  clearLoadCacheMemo()
  closeDbWriter()
}
async function update() {
  newProcess()
  return refreshUsageDatabase()
}

/// The list a tool keeps of its projects is part of finding the logs. It is not one.
const logs = (files: string[]) => files.filter(path => !path.endsWith('registry.jsonl')).filter(path => /\.jsonl$|\.meta\.json$|session-.*\.json$/.test(path) || path.includes('session-cache'))
const claudeLog = () => join(home, '.claude', 'projects', '-work-app', 'sess-1.jsonl')
const generation = () => database().prepare("SELECT value FROM state WHERE key = 'snapshot:generation'").get()!['value']

it('opens no log and leaves the database file as it is', async () => {
  // The counter must see a full pass, or it proves nothing below.
  expect(logs(await opened(update)).length).toBeGreaterThan(5)
  const first = await update()
  closeDbWriter()
  const bytes = readFileSync(join(home, 'usage.sqlite'))
  let result: Awaited<ReturnType<typeof update>> | undefined
  const files = await opened(async () => { result = await update() })
  expect(result).toMatchObject({ pass: 'none', sessions: first.sessions, turns: first.turns, calls: first.calls, asOf: first.asOf })
  expect(first.calls).toBeGreaterThan(5)
  expect(logs(files)).toEqual([])
  expect(readFileSync(join(home, 'usage.sqlite')).equals(bytes)).toBe(true)
  expect(statSync(join(home, 'usage.sqlite-wal'), { throwIfNoEntry: false })?.size ?? 0).toBe(0)
})

/// `why` names what only a full pass takes in. Without it the update reads that log alone.
const REASONS: Array<[name: string, why: string | undefined, change: () => void | Promise<void>]> = [
  ['an appended line', undefined, () => appendFileSync(claudeLog(), '{"type":"user","sessionId":"sess-1","timestamp":"2026-09-21T10:00:00Z","message":{"role":"user","content":"more"}}\n')],
  ['a rewrite that keeps size and time', 'claude: a log that was written anew', () => {
    const { atime, mtime } = statSync(claudeLog())
    writeFileSync(claudeLog(), readFileSync(claudeLog(), 'utf8').replace('fix the parser bug', 'fix the parser hug'))
    utimesSync(claudeLog(), atime, mtime)
  }],
  ['a copy put in its place', 'claude: a log that was written anew', () => {
    writeFileSync(claudeLog() + '.new', readFileSync(claudeLog()))
    renameSync(claudeLog() + '.new', claudeLog())
  }],
  ['a new log', 'claude', () => writeFileSync(claudeLog().replace('sess-1', 'sess-9'), readFileSync(claudeLog()))],
  ['a deleted log', 'claude', () => unlinkSync(claudeLog())],
  ['a new folder of logs', 'claude', () => { mkdirSync(join(home, '.claude', 'projects', '-work-new')) }],
  ['a new day', 'a new day', () => { vi.setSystemTime(new Date('2026-12-02T12:00:00Z')) }],
  ['another parser version', 'settings, prices, parser version or an unfinished write', () => { PROVIDER_PARSE_VERSIONS.claude = 'other' }],
  ['a history file another command wrote', 'history', () => writeFileSync(dailyCachePath(), readFileSync(dailyCachePath()))],
  ['days that still wait for the history', 'days to rebuild', () => { database().exec("INSERT INTO state VALUES ('days-pending', '[20260920]')") }],
]

it.each(REASONS)('goes on after %s', async (_name, why, change) => {
  await update()
  expect(await update()).toMatchObject({ pass: 'none' })
  const before = generation()
  await change()
  const result = await update()
  expect(result.pass).not.toBe('none')
  if (why) expect('why' in result && result.why).toContain(why)
  else expect(result).toMatchObject({ pass: 'files', logs: 1 })
  expect(generation()).not.toBe(before)
  expect(await update()).toMatchObject({ pass: 'none' })
})

it('counts what is read of a list a running app writes to all day, not its times', async () => {
  const app = join(home, '.gemini', 'antigravity-cli')
  mkdirSync(join(app, 'conversations'), { recursive: true })
  const list = new DatabaseSync(join(app, 'conversation_summaries.db'))
  try {
    list.exec("PRAGMA journal_mode = WAL; CREATE TABLE conversation_summaries (conversation_id TEXT, title TEXT, heartbeat INTEGER); INSERT INTO conversation_summaries VALUES ('0c4f6c1e-5a7b-4e43-9d0e-2b1f7a6c9e10', 'First', 0)")
    await update()
    list.exec('UPDATE conversation_summaries SET heartbeat = 1')
    expect(await update()).toMatchObject({ pass: 'none' })
    list.exec("UPDATE conversation_summaries SET title = 'Second'")
    expect(await update()).toMatchObject({ pass: 'all', why: ['antigravity', 'antigravity'] })
  } finally { list.close() }
  // The app is closed and takes its second file with it.
  expect(await update()).toMatchObject({ pass: 'none' })
})

it('opens only the log that grew', async () => {
  // The list of running sessions looks at the end of every log of the last ten minutes.
  const old = new Date('2026-11-30T12:00:00Z')
  for (const name of readdirSync(join(home, '.claude'), { recursive: true, encoding: 'utf8' })) if (name.endsWith('.jsonl')) utimesSync(join(home, '.claude', name), old, old)
  await update()
  const before = await update()
  appendFileSync(claudeLog(), JSON.stringify({ type: 'assistant', sessionId: 'sess-1', timestamp: '2026-12-01T11:00:00Z', message: {
    id: 'msg-more', type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [], usage: { input_tokens: 5, output_tokens: 5 } } }) + '\n')
  let result: Awaited<ReturnType<typeof update>> | undefined
  const files = await opened(async () => { result = await update() })
  expect(result).toMatchObject({ pass: 'files', calls: before.calls + 1 })
  expect([...new Set(logs(files).filter(path => !path.includes('session-cache')))]).toEqual([claudeLog()])
})

it('a usage list of the desktop app costs a full pass only when a message can be one of its requests', async () => {
  const folder = join(home, 'desktop', 'app-1', 'space-1', 'usage-ledger')
  vi.stubEnv('CODEBURN_DESKTOP_SESSIONS_DIR', join(home, 'desktop'))
  mkdirSync(folder, { recursive: true })
  writeFileSync(join(folder, '2026-12.ndjson'), JSON.stringify({ ts: Date.parse('2026-12-01T11:00:00Z'), surface: 'code', sessionId: 'local_1', isError: false,
    models: { 'claude-sonnet-4-5': { inputTokens: 71, outputTokens: 72, cacheReadTokens: 73, cacheWriteTokens: 74, webSearchRequests: 0 } } }) + '\n')
  const reply = (id: string, input: number, output: number) => appendFileSync(claudeLog(), JSON.stringify({ type: 'assistant', sessionId: 'sess-1', cwd: '/work/app', timestamp: '2026-12-01T11:00:05.000Z', message: {
    id, type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [], usage: { input_tokens: input, output_tokens: output, cache_read_input_tokens: 73, cache_creation_input_tokens: 74 } } }) + '\n')
  const listed = () => database().prepare("SELECT count(*) AS n FROM calls WHERE CAST(dedup_key AS TEXT) LIKE 'claude-cowork-ledger:%'").get()!['n']
  await update()
  expect(listed()).toBe(1)
  reply('msg-other', 71, 5)
  expect(await update()).toMatchObject({ pass: 'files' })
  expect(listed()).toBe(1)
  // The same message goes on, and its tokens are those of the request.
  reply('msg-other', 71, 72)
  expect(await update()).toMatchObject({ pass: 'all' })
  expect(listed()).toBe(0)
  // One that no longer is a request the list has.
  reply('msg-other', 71, 90)
  expect(await update()).toMatchObject({ pass: 'all' })
  expect(listed()).toBe(1)
  reply('msg-same', 71, 72)
  expect(await update()).toMatchObject({ pass: 'all' })
  expect(listed()).toBe(0)
})

it('goes on when a folder a session ran in becomes a worktree or is gone', async () => {
  const main = join(home, 'code', 'app')
  const tree = join(home, 'code', 'app-fix')
  const git = (...args: string[]) => execFileSync('git', args, { stdio: 'ignore', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' } })
  mkdirSync(tree, { recursive: true })
  writeFileSync(claudeLog(), readFileSync(claudeLog(), 'utf8').replaceAll('/work/app', tree))
  await update()
  expect(await update()).toMatchObject({ pass: 'none' })
  git('init', '-q', main)
  git('-C', main, '-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'first')
  rmSync(tree, { recursive: true })
  git('-C', main, 'worktree', 'add', '-q', tree)
  expect(await update()).toMatchObject({ pass: 'all', why: expect.arrayContaining(['folders']) })
  expect(await update()).toMatchObject({ pass: 'none' })
  rmSync(tree, { recursive: true })
  expect(await update()).toMatchObject({ why: expect.arrayContaining(['folders']) })
  expect(await update()).toMatchObject({ pass: 'none' })
})

it('a worker that keeps what its last update stored sees what another process writes', async () => {
  await update()
  const worker: WorkerBaseline = {}
  const next = () => refreshUsageDatabase(undefined, worker)
  const more = () => appendFileSync(claudeLog(), '{"type":"user","sessionId":"sess-1","timestamp":"2026-09-21T10:00:00Z","message":{"role":"user","content":"more"}}\n')
  expect(await next()).toMatchObject({ pass: 'none' })
  more()
  expect(await next()).toMatchObject({ pass: 'files', logs: 1 })
  expect(await next()).toMatchObject({ pass: 'none' })
  expect(worker.stored?.db).toBe(database())
  // The other one has read the log before the line came in.
  const other = new DatabaseSync(join(home, 'usage.sqlite'))
  expect(other.prepare("UPDATE state SET value = '0:0:0' WHERE CAST(key AS TEXT) = ?").run(`input:claude\0${claudeLog()}`).changes).toBe(1)
  other.close()
  expect(await next()).toMatchObject({ pass: 'files', logs: 1 })
  expect(await next()).toMatchObject({ pass: 'none' })
})

it('a worker writes of a long turn only the calls that are new or changed', async () => {
  const line = (id: string, output: number) => appendFileSync(claudeLog(), JSON.stringify({ type: 'assistant', sessionId: 'sess-1', cwd: '/work/app', timestamp: '2026-12-01T11:00:05.000Z', message: {
    id, type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [{ type: 'tool_use', id: `tu-${id}`, name: 'Bash', input: { command: 'ls' } }], usage: { input_tokens: 5, output_tokens: output } } }) + '\n')
  appendFileSync(claudeLog(), JSON.stringify({ type: 'user', sessionId: 'sess-1', cwd: '/work/app', timestamp: '2026-12-01T11:00:00.000Z', message: { role: 'user', content: 'a long one' } }) + '\n')
  for (let i = 0; i < 20; i++) line(`msg-${i}`, 10)
  await update()
  const worker: WorkerBaseline = { recent: new RecentLogs() }
  const rows = () => database().prepare(`SELECT c.id, c.turn_id, CAST(c.dedup_key AS TEXT) AS name, c.output_tokens AS output, (SELECT t.calls FROM turns t WHERE t.id = c.turn_id) AS calls,
    (SELECT count(*) FROM tool_calls x WHERE x.call_id = c.id) AS tools FROM calls c WHERE CAST(c.dedup_key AS TEXT) GLOB 'msg-[0-9]*' ORDER BY c.id`).all()
  const written = async () => {
    const before = new Set(rows().map(({ id }) => id))
    expect(await refreshUsageDatabase(undefined, worker)).toMatchObject({ pass: 'files' })
    return rows().filter(({ id }) => !before.has(id)).map(({ name }) => name)
  }
  // It does not know yet what the other process wrote.
  line('msg-20', 10)
  await written()
  line('msg-21', 10)
  expect(await written()).toEqual(['msg-21'])
  line('msg-22', 1)
  line('msg-23', 1)
  expect(await written()).toEqual(['msg-22', 'msg-23'])
  // The answer goes on under the same name.
  line('msg-23', 90)
  await written()
  expect(rows().map(({ name, output, calls, tools }) => [name, output, calls, tools])).toEqual(Array.from({ length: 24 }, (_, i) => [`msg-${i}`, i === 23 ? 90 : i === 22 ? 1 : 10, 24, 3]))
  // Another process wrote the turn in between.
  const other = new DatabaseSync(join(home, 'usage.sqlite'))
  other.prepare("UPDATE state SET value = replace(value, ':', '0:') WHERE key = ?").run('session:claude\0sess-1')
  other.close()
  line('msg-24', 10)
  expect((await written()).length).toBeGreaterThan(1)
  expect(rows().length).toBe(25)
})

it('a worker lets what needs a full pass wait for its turn, reads the live log meanwhile and stores nothing of it as known', async () => {
  await update()
  let full = 0
  const worker: WorkerBaseline = { elsewhere: async () => { full++; return 'all' }, fullPass: { why: [], next: performance.now() + 60_000 } }
  const next = async () => ({ ...await refreshUsageDatabase(undefined, worker), full })
  const more = () => appendFileSync(claudeLog(), '{"type":"user","sessionId":"sess-1","timestamp":"2026-09-21T10:00:00Z","message":{"role":"user","content":"more"}}\n')
  const waits = { waitMs: expect.any(Number), full: 0 }
  expect(await next()).toEqual(expect.not.objectContaining({ waitMs: expect.anything() }))

  const gemini = readdirSync(join(home, '.gemini'), { recursive: true, encoding: 'utf8' }).find(name => /session-.*\.json/.test(name))!
  appendFileSync(join(home, '.gemini', gemini), '\n')
  expect(await next()).toMatchObject({ ...waits, pass: 'none', why: ['gemini'] })
  more()
  expect(await next()).toMatchObject({ ...waits, pass: 'files', logs: 1, why: ['gemini'] })
  expect(await next()).toMatchObject({ ...waits, pass: 'none', why: ['gemini'] })

  // A folder that moved does not hold up the live log either, but the saved days name it: a new day takes both in at once.
  database().exec("UPDATE state SET value = 'as it was' WHERE key = 'input-fact:folders'")
  worker.folders = undefined
  more()
  expect(await next()).toMatchObject({ ...waits, pass: 'files', logs: 1, why: ['folders', 'gemini'] })
  vi.setSystemTime(new Date('2026-12-02T12:00:00Z'))
  expect(await next()).toMatchObject({ pass: 'all', full: 1, why: ['folders', 'a new day', 'gemini'] })
  vi.setSystemTime(new Date('2026-12-01T12:00:00Z'))

  // A setting goes at once, unless the last full pass was for the same reason and it came back.
  const setting = 'settings, prices, parser version or an unfinished write'
  PROVIDER_PARSE_VERSIONS.claude = 'other'
  expect(await next()).toMatchObject({ pass: 'all', full: 2, why: [setting] })
  worker.fullPass!.why = [setting]
  expect(await next()).toMatchObject({ pass: 'none', full: 2, why: [setting] })
  worker.fullPass!.next = 0
  expect(await next()).toMatchObject({ pass: 'all', full: 3 })
})

it('a worker reads everything at once after a log was cut, before the log is as long again and looks as if it had grown', async () => {
  await update()
  let full = 0
  const worker: WorkerBaseline = { elsewhere: async () => { full++; return 'all' }, fullPass: { why: [], next: performance.now() + 60_000 } }
  const cut = () => writeFileSync(claudeLog(), readFileSync(claudeLog(), 'utf8').split('\n').slice(0, -3).join('\n') + '\n')
  const why = 'claude: a log that was written anew'
  cut()
  expect(await refreshUsageDatabase(undefined, worker)).toMatchObject({ pass: 'all', why: expect.arrayContaining([why]) })
  expect(full).toBe(1)
  // A tool that keeps writing its logs anew takes turns like the others.
  worker.fullPass!.why = [why]
  expect(await refreshUsageDatabase(undefined, worker)).toMatchObject({ pass: 'none', why: [why], waitMs: expect.any(Number) })
  expect(full).toBe(1)
})

it('tries the cheap way again when the disk is full', async () => {
  let full = 0
  const worker: WorkerBaseline = { recent: new RecentLogs(), elsewhere: async () => { full++; return 'all' } }
  await update()
  const db = database()
  db.exec(`PRAGMA max_page_count = ${Number(db.prepare('PRAGMA page_count').get()!['page_count'])}`)
  const calls = () => db.prepare('SELECT count(*) AS n FROM calls').get()!['n']
  const before = calls()
  const line = (n: number) => JSON.stringify({ type: 'assistant', sessionId: 'sess-1', timestamp: '2026-12-01T11:00:00Z', message: { id: `more-${n}`, type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [], usage: { input_tokens: 10, output_tokens: 20 } } }) + '\n'
  appendFileSync(claudeLog(), Array.from({ length: 3000 }, (_, n) => line(n)).join(''))
  await expect(refreshUsageDatabase(undefined, worker)).rejects.toThrow('full')
  expect([full, calls()]).toEqual([0, before])
  db.exec('PRAGMA max_page_count = 1073741823')
  expect(await refreshUsageDatabase(undefined, worker)).toMatchObject({ pass: 'files' })
  expect([full, calls()]).toEqual([0, Number(before) + 3000])
})

it('lets go of what it keeps of a log when the clock was set back', () => {
  const recent = new RecentLogs()
  recent.keep('claude', claudeLog(), {} as never)
  vi.setSystemTime(Date.now() - 3000)
  recent.drop()
  expect(recent.size).toBe(0)
})

it('ends a worker that sees a change its helper does not see', async () => {
  const worker: WorkerBaseline = { recent: new RecentLogs(), elsewhere: async () => 'none' }
  await update()
  const other = (key: string) => database().prepare("UPDATE state SET value = 'other' WHERE key = ?").run(key)
  // One that is over when the helper looks is no reason.
  other('input-fact:folders')
  expect(await refreshUsageDatabase(undefined, worker)).toMatchObject({ pass: 'all', why: ['folders'] })
  database().prepare("UPDATE state SET value = 'other' WHERE key = 'input-fact:config'").run()
  await expect(refreshUsageDatabase(undefined, worker)).rejects.toThrow('another state than a new process does: config, folders')
  worker.apart = 0
  other('snapshot:ready')
  await expect(refreshUsageDatabase(undefined, worker)).rejects.toThrow('another state than a new process does: settings')
})
