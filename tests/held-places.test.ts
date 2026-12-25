// macOS asks the user before a program may open anything in Documents, on a drive or in the data of another app, and open() returns only once
// they answered. A pipe nobody writes to stands for that here. The answer is the file that was there, and a word in the pipe.
import { execFileSync } from 'node:child_process'
import { closeSync, constants, linkSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest'
import { closeDbWriter, database } from '../src/db/connection.js'
import { refreshUsageDatabase } from '../src/db/refresh.js'
import { readWorkerNote, workerNote } from '../src/db/route-note.js'
import { __resetGitOriginCache, gitOriginKey, saveGitOrigins } from '../src/git-origin.js'
import { __forgetPlaces, holdsBackNow, isHeldBack } from '../src/held-places.js'
import { clearSessionCache, isSessionHydrationComplete, parseAllSessions } from '../src/parser.js'
import { clearLoadCacheMemo } from '../src/session-cache.js'
import { jsonl } from './fixtures/served/index.js'

const home = await vi.hoisted(async () => {
  const [{ mkdtempSync, realpathSync }, { tmpdir }, { join }] = await Promise.all([import('node:fs'), import('node:os'), import('node:path')])
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'codeburn-held-')))
  process.env['CODEX_HOME'] = join(home, 'codex') // Read when the tool is loaded.
  return home
})
const main = join(home, 'Documents', 'main'), tree = join(home, 'Documents', 'tree')
const held: string[] = []

function put(path: string, text: string) { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text) }
function hold(...paths: string[]) {
  for (const path of paths) {
    renameSync(path, path + '.real')
    execFileSync('mkfifo', [path])
    linkSync(path, path + '.pipe')
    held.push(path)
  }
}
/** All of Documents, as macOS does it: a `.git` that is a file still looks like one. */
function holdAll() {
  put(join(home, 'Documents', 'closed'), '')
  hold(join(home, 'Documents', 'closed'))
  expect(isHeldBack(join(home, 'Documents', 'closed'))).toBe(true)
}
async function answer() {
  for (const path of held.splice(0)) {
    renameSync(path + '.real', path)
    closeSync(openSync(path + '.pipe', constants.O_RDWR | constants.O_NONBLOCK))
  }
  await vi.waitFor(() => expect(holdsBackNow()).toBe(false), { timeout: 5000 })
}
function restart() { clearSessionCache(); clearLoadCacheMemo(); __resetGitOriginCache(); closeDbWriter() }
function use(name: string) { mkdirSync(join(home, `cache-${name}`), { recursive: true }); vi.stubEnv('CODEBURN_CACHE_DIR', join(home, `cache-${name}`)); vi.stubEnv('CODEBURN_DB_PATH', join(home, `${name}.sqlite`)); restart() }

const at = (n: number) => `2026-09-22T10:0${n}:00.000Z`
const claude = (sessionId: string, cwd: string, n: number) => jsonl({ type: 'user', sessionId, cwd, timestamp: at(n), message: { role: 'user', content: 'fix it' } }, { type: 'assistant', sessionId, cwd, timestamp: at(n),
  message: { id: `${sessionId}-${n}`, type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', usage: { input_tokens: 10 * n, output_tokens: 20 }, content: [{ type: 'text', text: 'ok' }] } })
const claudeLog = (id: string, cwd: string) => join(home, '.claude', 'projects', cwd.replaceAll(/[^A-Za-z0-9]/g, '-'), `${id}.jsonl`)

beforeEach(() => {
  for (const [k, v] of Object.entries({ HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: join(home, '.claude'), CODEBURN_DESKTOP_SESSIONS_DIR: join(home, 'desktop'),
    CODEBURN_ARCHIVE: 'off', CODEBURN_PRICING_SNAPSHOT_ONLY: '1', TZ: 'UTC' })) vi.stubEnv(k, v)
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-09-22T23:00:00Z') })
  put(join(main, '.git', 'config'), '[remote "origin"]\n\turl = git@github.com:me/app.git\n')
  put(join(main, '.git', 'worktrees', 'tree', 'commondir'), '../..\n')
  put(join(tree, '.git'), `gitdir: ${join(main, '.git', 'worktrees', 'tree')}\n`)
  put(claudeLog('in-main', main), claude('in-main', main, 1))
  put(claudeLog('in-tree', tree), claude('in-tree', tree, 2))
  const id = '0199a000-0000-7000-8000-000000000001', used = { input_tokens: 300, cached_input_tokens: 100, output_tokens: 40, reasoning_output_tokens: 0, total_tokens: 340 }
  put(join(home, 'codex', 'sessions', '2026', '09', '22', `rollout-2026-09-22T10-03-00-${id}.jsonl`), jsonl(
    { type: 'session_meta', timestamp: at(3), payload: { id, session_id: id, cwd: tree, originator: 'codex_cli_rs', cli_version: '0.50.0' } }, { type: 'turn_context', timestamp: at(3), payload: { cwd: tree, model: 'gpt-5.3-codex' } },
    { type: 'response_item', timestamp: at(4), payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'fix it' }] } },
    { type: 'event_msg', timestamp: at(4), payload: { type: 'token_count', info: { last_token_usage: used, total_token_usage: used } } }))
  use('first')
  __forgetPlaces()
})
afterEach(async () => { await answer(); restart(); vi.useRealTimers(); vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); mkdirSync(home, { recursive: true }) })
afterAll(() => rmSync(home, { recursive: true, force: true }))

const onMac = it.skipIf(process.platform !== 'darwin')
async function projects() {
  const all = await parseAllSessions({ start: new Date('2026-09-22T00:00:00Z'), end: new Date('2026-09-22T23:59:59Z') }, 'all')
  return all.map(p => [p.project, p.projectPath, gitOriginKey(p.projectPath), p.totalCostUSD, p.totalApiCalls, p.sessions.map(s => [s.sessionId, s.totalCostUSD]).sort()]).sort()
}
const calls = (rows: Awaited<ReturnType<typeof projects>>) => rows.reduce((sum, row) => sum + Number(row[4]), 0)

onMac('waits once for a place, then goes on without it until the user has answered', async () => {
  hold(join(main, '.git', 'config'))
  const began = performance.now()
  expect(isHeldBack(join(main, '.git', 'config'))).toBe(true)
  const first = performance.now() - began
  expect(first).toBeGreaterThan(2500)
  expect(first).toBeLessThan(8000)
  for (let i = 0; i < 1000; i++) expect(isHeldBack(join(tree, '.git'))).toBe(true)
  expect(isHeldBack(join(home, 'cache-first'))).toBe(false)
  expect(performance.now() - began - first).toBeLessThan(500)
  await answer()
  expect(isHeldBack(join(main, '.git', 'config'))).toBe(false)
  expect(isHeldBack(join(tree, 'not there'))).toBe(false)
}, 30_000)

onMac('keeps the repository it knew while a folder is held back, and stores no other', async () => {
  expect(gitOriginKey(main)).toBe('github.com/me/app')
  saveGitOrigins()
  restart()
  __forgetPlaces()
  hold(join(main, '.git', 'config'))
  expect(gitOriginKey(main)).toBe('github.com/me/app')
  expect(gitOriginKey(tree)).toBeNull()
  saveGitOrigins()
  expect(JSON.parse(readFileSync(join(home, 'cache-first', 'git-origins.json'), 'utf8')).paths).toEqual({ [main]: 'github.com/me/app' })
  await answer()
  expect(gitOriginKey(tree)).toBe('github.com/me/app')
}, 30_000)

onMac('reads the logs without the held back folders, and has the same numbers and projects once it is let in', async () => {
  holdAll()
  const without = await projects()
  expect(calls(without), JSON.stringify(without)).toBe(3)
  expect(isSessionHydrationComplete()).toBe(false)
  await answer()
  expect(isSessionHydrationComplete()).toBe(false)
  clearSessionCache()
  const now = await projects()
  expect(isSessionHydrationComplete()).toBe(true)
  use('judge')
  const judge = await projects()
  expect(judge.map(row => row[1])).toEqual([main])
  expect(now).toEqual(judge)
  expect(without).not.toEqual(judge)
}, 60_000)

onMac('fills the database without the held back folders, and takes them in with the next update', async () => {
  const stored = () => ['SELECT path, own_origin FROM path_origins WHERE own_origin IS NOT NULL ORDER BY 1', 'SELECT project_key, origin_key FROM report_branch_origins ORDER BY 1', 'SELECT name, path FROM report_projects ORDER BY 1, 2',
    `SELECT s.native_id AS id, CAST(p.path_key AS TEXT) AS project, count(*) AS turns FROM sessions s JOIN turns t ON t.session_id = s.id JOIN projects p ON p.id = t.project_id GROUP BY 1, 2 ORDER BY 1, 2`]
    .map(sql => database().prepare(sql).all().map(row => Object.values(row).join(' ')))
  holdAll()
  await refreshUsageDatabase()
  const without = stored()
  expect(without[3]).toHaveLength(3)
  // The servers hear of it from the worker.
  const note = workerNote(() => true)
  expect(readWorkerNote()).toMatchObject({ held: true })
  await answer()
  note.waits('folders')
  expect(readWorkerNote()).not.toHaveProperty('held')
  note.end()
  restart()
  await refreshUsageDatabase()
  const now = stored()
  use('judge')
  await refreshUsageDatabase()
  expect(now).toEqual(stored())
  expect(without).not.toEqual(now)
}, 90_000)
