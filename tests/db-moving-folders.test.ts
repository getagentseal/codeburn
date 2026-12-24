// A folder, a remote or the file of the saved days that changes while an update runs, after the update looked at it. What is
// stored as known must be what the numbers were made of, so the next update takes the change in. Judge: a fill from nothing.
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest'
import { dailyCachePath } from '../src/daily-cache.js'
import { closeDbWriter, database } from '../src/db/connection.js'
import { refreshUsageDatabase, type WorkerBaseline } from '../src/db/refresh.js'
import { __resetGitOriginCache } from '../src/git-origin.js'
import { clearSessionCache } from '../src/parser.js'
import { clearLoadCacheMemo } from '../src/session-cache.js'
import { jsonl, write } from './fixtures/served/index.js'

/** What happens once the logs are read and before the update is complete. */
const meanwhile = vi.hoisted(() => {
  let act: (() => void) | undefined
  let at = ''
  return { set: (next?: () => void, where = '') => { act = next; at = where }, run: (where: string) => { if (at && at !== where) return; const now = act; act = undefined; now?.() }, get done() { return !act } }
})
vi.mock('../src/db/new-logs.js', async original => {
  const real = await original<typeof import('../src/db/new-logs.js')>()
  return { ...real, makeRoom: (...args: Parameters<typeof real.makeRoom>) => { meanwhile.run('rows'); return real.makeRoom(...args) } }
})
vi.mock('../src/db/history.js', async original => {
  const real = await original<typeof import('../src/db/history.js')>()
  return { ...real, indexHistory: (...args: Parameters<typeof real.indexHistory>) => { meanwhile.run('days'); return real.indexHistory(...args) } }
})

const home = await vi.hoisted(async () => {
  const [{ mkdtempSync, realpathSync }, { tmpdir }, { join }] = await Promise.all([import('node:fs'), import('node:os'), import('node:path')])
  return realpathSync(mkdtempSync(join(tmpdir(), 'codeburn-db-folders-')))
})
afterAll(() => rmSync(home, { recursive: true, force: true }))
const main = join(home, 'work', 'main')
const tree = join(home, 'work', 'tree')
const other = join(home, 'work', 'other')
beforeEach(() => {
  const env = {
    HOME: home, USERPROFILE: home, CODEBURN_CACHE_DIR: join(home, 'cache'), CODEBURN_DB_PATH: join(home, 'usage.sqlite'), CLAUDE_CONFIG_DIR: join(home, '.claude'), CODEX_HOME: join(home, 'codex'),
    CODEBURN_DESKTOP_SESSIONS_DIR: join(home, 'desktop'), CODEBURN_ARCHIVE: 'off', CODEBURN_PRICING_SNAPSHOT_ONLY: '1', TZ: 'UTC',
  }
  for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v)
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-09-22T23:00:00Z') })
  mkdirSync(join(main, '.git', 'worktrees', 'tree'), { recursive: true })
  mkdirSync(join(other, '.git'), { recursive: true })
  mkdirSync(join(other, 'part'), { recursive: true })
  mkdirSync(tree, { recursive: true })
  writeFileSync(join(tree, '.git'), `gitdir: ${join(main, '.git', 'worktrees', 'tree')}\n`)
  restart()
})
afterEach(() => { meanwhile.set(); restart(); vi.useRealTimers(); vi.unstubAllEnvs(); rmSync(home, { recursive: true, force: true }); mkdirSync(home, { recursive: true }) })

function restart() { clearSessionCache(); clearLoadCacheMemo(); __resetGitOriginCache(); closeDbWriter() }
async function update() { restart(); return await refreshUsageDatabase() as { pass: string; why?: string[] } }
/** One update that meets the change in its middle, and the next one. */
async function during(change: () => void, where?: string) {
  meanwhile.set(change, where)
  const { pass } = await update()
  expect(meanwhile.done).toBe(true)
  return [pass, await update()] as const
}

const log = (id: string, cwd: string) => join(home, '.claude', 'projects', cwd.replaceAll(/[^A-Za-z0-9]/g, '-'), `${id}.jsonl`)
let n = 0
const turn = (sessionId: string, cwd: string, day = 22) => {
  const time = `2026-09-${day}T10:${String(++n % 60).padStart(2, '0')}:00.000Z`
  return jsonl({ type: 'user', sessionId, cwd, timestamp: time, message: { role: 'user', content: 'fix it' } }, { type: 'assistant', sessionId, cwd, timestamp: time,
    message: { id: `m${n}`, type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', usage: { input_tokens: 10, output_tokens: 20 }, content: [{ type: 'text', text: 'ok' }] } })
}
const stored = () => ({
  projects: database().prepare(`SELECT s.native_id AS id, group_concat(DISTINCT CAST(p.path_key AS TEXT)) AS project FROM sessions s JOIN turns t ON t.session_id = s.id
    JOIN projects p ON p.id = t.project_id GROUP BY s.id ORDER BY 1`).all().map(row => `${row['id']} ${String(row['project']).replaceAll(home, '')}`),
  origins: database().prepare('SELECT path, own_origin AS origin FROM path_origins WHERE own_origin IS NOT NULL ORDER BY 1').all().map(row => `${String(row['path']).replace(home, '')} ${row['origin']}`),
  branches: database().prepare('SELECT project_key AS path, origin_key AS origin FROM report_branch_origins WHERE origin_key IS NOT NULL ORDER BY 1').all().map(row => `${String(row['path']).replace(home, '')} ${row['origin']}`),
  days: database().prepare('SELECT day, calls FROM saved_days ORDER BY 1, 2').all().map(row => `${row['day']} ${row['calls']}`),
})
/** The same logs, folders and saved days, with nothing known before. */
async function filled() {
  const cache = join(home, 'cache-of-the-fill')
  mkdirSync(cache, { recursive: true })
  writeFileSync(join(cache, dailyCachePath().slice(home.length + '/cache/'.length)), readFileSync(dailyCachePath()))
  vi.stubEnv('CODEBURN_CACHE_DIR', cache)
  vi.stubEnv('CODEBURN_DB_PATH', join(home, 'fill.sqlite'))
  restart()
  try { await refreshUsageDatabase(); return stored() } finally {
    vi.stubEnv('CODEBURN_CACHE_DIR', join(home, 'cache'))
    vi.stubEnv('CODEBURN_DB_PATH', join(home, 'usage.sqlite'))
    restart()
  }
}
const noTree = () => rmSync(join(tree, '.git'))
const remote = (url: string) => writeFileSync(join(other, '.git', 'config'), `[remote "origin"]\n\turl = ${url}\n`)

it('a worktree that goes while another log is read alone', async () => {
  write(log('a', tree), turn('a', tree))
  write(log('b', other), turn('b', other))
  await update()
  expect(stored().projects).toEqual(['a /work/main', 'b /work/other'])
  appendFileSync(log('b', other), turn('b', other))
  const [first, next] = await during(noTree)
  expect([first, next.pass, next.why]).toEqual(['files', 'all', ['folders']])
  expect(stored()).toEqual(await filled())
  expect(stored().projects).toEqual(['a /work/tree', 'b /work/other'])
})

it('a worktree that goes during a pass over every log', async () => {
  write(log('a', tree), turn('a', tree))
  write(log('b', other), turn('b', other))
  await update()
  rmSync(log('b', other))
  const [first, next] = await during(noTree)
  expect([first, next.pass, next.why]).toEqual(['all', 'all', ['folders']])
  expect(stored().projects.filter(line => line.startsWith('a'))).toEqual(['a /work/tree'])
  expect((await update()).pass).toBe('none')
})

it('a worktree that goes during the first fill, which saw it for the first time', async () => {
  write(log('a', tree), turn('a', tree))
  const [first, next] = await during(noTree)
  expect([first, next.pass, next.why]).toEqual(['all', 'all', ['folders']])
  expect(stored()).toEqual(await filled())
  expect((await update()).pass).toBe('none')
})

it('a folder a short update sees for the first time', async () => {
  write(log('b', other), turn('b', other))
  await update()
  const part = join(other, 'part')
  appendFileSync(log('b', other), turn('b', part))
  const [first, next] = await during(() => mkdirSync(join(part, '.git')))
  expect([first, next.pass, next.why]).toEqual(['files', 'all', ['folders']])
  expect(stored().projects).toEqual((await filled()).projects)
  expect(stored().projects).toEqual(['b /work/other,/work/other/part'])
})

it.each(['a pass over every log', 'the first fill'])('a remote that changes during %s', async kind => {
  remote('https://example.com/old/app.git')
  write(log('b', other), turn('b', other))
  if (kind !== 'the first fill') {
    write(log('a', tree), turn('a', tree))
    await update()
    rmSync(log('a', tree))
  }
  const [first, next] = await during(() => remote('https://example.com/new/app.git'))
  expect([first, next.pass, next.why]).toEqual(['all', 'all', ['repositories']])
  expect(stored().origins).toEqual(['/work/other example.com/new/app'])
  expect((await update()).pass).toBe('none')
})

it('a remote that changes while the next pass over every log waits, with a line for a day that is saved', async () => {
  remote('https://example.com/old/app.git')
  write(log('b', other), turn('b', other, 20) + turn('b', other))
  await update()
  remote('https://example.com/new/app.git')
  appendFileSync(log('b', other), turn('b', other, 20))
  // What a worker does for up to ten minutes after such a pass.
  const worker: WorkerBaseline = { fullPass: { why: ['first update'], next: performance.now() + 600_000 } }
  restart()
  expect(await refreshUsageDatabase(undefined, worker)).toMatchObject({ pass: 'none', waitMs: expect.any(Number), why: ['repositories', expect.stringContaining('saved day')] })
  worker.fullPass = undefined
  restart()
  expect(await refreshUsageDatabase(undefined, worker)).toMatchObject({ pass: 'all', why: ['repositories', 'claude'] })
  expect(stored()).toEqual(await filled())
  expect(stored().branches).toEqual(['/work/other example.com/new/app'])
})

it.each(['a pass over every log', 'an update of a saved day from the rows'])('the saved days another command writes during %s', async kind => {
  write(log('a', tree), turn('a', tree, 20))
  write(log('b', other), turn('b', other, 20))
  await update()
  if (kind === 'a pass over every log') write(log('c', main), turn('c', main))
  appendFileSync(log('b', other), turn('b', other, 20))
  const [first, next] = await during(() => {
    const cache = JSON.parse(readFileSync(dailyCachePath(), 'utf8')) as { days: Array<{ providers: Record<string, { calls: number }> }> }
    cache.days[0]!.providers['claude']!.calls += 40
    writeFileSync(dailyCachePath(), JSON.stringify(cache))
  }, 'days')
  expect([first, next.pass, next.why]).toEqual([kind === 'a pass over every log' ? 'all' : 'files', 'files', ['history']])
  expect(stored().days).toEqual((await filled()).days)
  expect(stored().days).toEqual(['20260920 43'])
  expect((await update()).pass).toBe('none')
})
