import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { databaseHome, databaseOn, databasePath } from '../src/db/home.js'
import { acquireWorkerLock } from '../src/db/worker-lock.js'
import { isolated, jsonl, run, write } from './fixtures/served/index.js'

// A path here is where people's only copies are. An older CodeBurn looks there too, so it never changes.
it.each([
  ['darwin', {}, '/Users/ana', '/Users/ana/Library/Application Support/CodeBurn/Data/usage.sqlite'],
  ['darwin', { XDG_DATA_HOME: '/data', LOCALAPPDATA: 'D:\\Local' }, '/Users/ana', '/Users/ana/Library/Application Support/CodeBurn/Data/usage.sqlite'],
  ['win32', { LOCALAPPDATA: 'D:\\Local' }, 'C:\\Users\\ana', 'D:\\Local\\CodeBurn\\Data\\usage.sqlite'],
  ['win32', {}, 'C:\\Users\\ana', 'C:\\Users\\ana\\AppData\\Local\\CodeBurn\\Data\\usage.sqlite'],
  ['linux', {}, '/home/ana', '/home/ana/.local/share/codeburn/usage.sqlite'],
  ['linux', { XDG_DATA_HOME: '' }, '/home/ana', '/home/ana/.local/share/codeburn/usage.sqlite'],
  ['linux', { XDG_DATA_HOME: '/data' }, '/home/ana', '/data/codeburn/usage.sqlite'],
  ['linux', { XDG_DATA_HOME: 'data' }, '/home/ana', '/home/ana/.local/share/codeburn/usage.sqlite'],
])('has one home on %s with %o', (system, env, home, path) => {
  expect(databaseHome(system, env, home)).toBe(path)
})

it('is off in a test, and its home lies in the redirected one', () => {
  expect(databaseOn()).toBe(false)
  expect(databasePath()).toBe(databaseHome())
  const redirected = process.env.HOME!.replaceAll('\\', '/')
  expect(redirected).toContain('codeburn-test-env-')
  for (const system of ['darwin', 'win32', 'linux']) {
    expect(databaseHome(system).replaceAll('\\', '/').startsWith(redirected + '/'), system).toBe(true)
  }
  vi.stubEnv('CODEBURN_DB_PATH', '/somewhere/usage.sqlite')
  expect(databasePath()).toBe('/somewhere/usage.sqlite')
  expect(databaseOn()).toBe(true)
})

let home: string
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'db-home-')) })
afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(home, { recursive: true, force: true, maxRetries: 3 })
})

/// No CODEBURN_DB_PATH and none of the variables that move the home.
const plain = () => ({ ...isolated(home), CODEBURN_TELEMETRY: '0', CODEBURN_FX_NO_FETCH: '1' })
const file = () => databaseHome(process.platform, {}, home)
const report = ['sessions', '--format', 'json', '--from', '2026-09-20', '--to', '2026-09-22', '--provider', 'claude']

function seed(id: string) {
  const common = { sessionId: id, cwd: '/synthetic/work', timestamp: '2026-09-21T12:00:00Z' }
  write(join(home, '.claude', 'projects', '-synthetic-work', id + '.jsonl'), jsonl(
    { ...common, type: 'user', message: { role: 'user', content: 'check' } },
    { ...common, type: 'assistant', message: { role: 'assistant', id: 'm-' + id, type: 'message', model: 'claude-sonnet-4-5',
      content: [{ type: 'text', text: 'done' }], usage: { input_tokens: 100, output_tokens: 10 } } },
  ))
}

function databasesUnder(folder: string): string[] {
  return readdirSync(folder, { recursive: true, encoding: 'utf8' }).filter(name => {
    const path = join(folder, name)
    return statSync(path).isFile() && (/usage\.sqlite/.test(name) || readFileSync(path).subarray(0, 13).toString('latin1') === 'SQLite format')
  })
}

function sessions(): number {
  const db = new DatabaseSync(file(), { readOnly: true })
  try { return Number(db.prepare('SELECT count(*) AS n FROM sessions').get()!.n) } finally { db.close() }
}

it('fills the file at its home, outside the cache folder, and keeps the sessions when that folder is emptied', () => {
  seed('one')
  seed('two')
  // An ordinary command does not use the database yet.
  expect(run(plain(), ...report)).toHaveLength(2)
  expect(existsSync(file())).toBe(false)

  expect(run(plain(), 'db', 'refresh')).toMatchObject({ sessions: 2 })
  expect(sessions()).toBe(2)
  expect(run(plain(), 'db', 'inspect')).toMatchObject({ file: file(), ready: true })
  expect(run(plain(), 'db', 'preview', ...report)).toHaveLength(2)
  const cache = plain().CODEBURN_CACHE_DIR
  expect(databasesUnder(cache)).toEqual([])
  if (process.platform !== 'win32') {
    expect(statSync(file()).mode & 0o077).toBe(0)
    expect(statSync(join(file(), '..')).mode & 0o077).toBe(0)
  }

  rmSync(cache, { recursive: true })
  expect(run(plain(), 'db', 'refresh')).toMatchObject({ sessions: 2 })
  expect(sessions()).toBe(2)
  // The file is then the only place that still has the session of a deleted log.
  rmSync(join(home, '.claude', 'projects', '-synthetic-work', 'one.jsonl'))
  rmSync(cache, { recursive: true })
  expect(run(plain(), 'db', 'refresh')).toMatchObject({ sessions: 2 })
  expect(run(plain(), ...report)).toHaveLength(1)
  expect(run(plain(), 'db', 'preview', ...report)).toHaveLength(2)
}, 60_000)

it('lets the worker of a host find the home by itself', async () => {
  seed('one')
  const host = spawn(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'serve', '--stdio'], {
    env: { ...plain(), PATH: home, TMPDIR: home, TEMP: home, TMP: home },
    stdio: ['pipe', 'ignore', 'ignore'],
  })
  const closed = once(host, 'close')
  host.stdin.write(JSON.stringify({ id: 1, args: report }) + '\n')
  try {
    await expect.poll(() => {
      if (!existsSync(file())) return false
      const db = new DatabaseSync(file(), { readOnly: true })
      try {
        return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE name='state'").get() &&
          !!db.prepare("SELECT 1 FROM state WHERE key='snapshot:ready'").get()
      } finally { db.close() }
    }, { timeout: 15_000 }).toBe(true)
    expect(sessions()).toBe(1)
  } finally {
    host.stdin.end()
    await closed
    await expect.poll(() => {
      const lock = acquireWorkerLock(file())
      lock?.release()
      return !!lock
    }, { timeout: 5000 }).toBe(true)
  }
}, 30_000)
