import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { APP_VERSION_KEY } from '../src/db-schema.js'
import { closeDbWriter, database, DB_VERSION, openReadDatabase, writeTransaction } from '../src/db/connection.js'
import { compareAppVersions, NewerOwnerError } from '../src/db/owner.js'
import { refreshUsageDatabase } from '../src/db/refresh.js'
import { acquireWorkerLock } from '../src/db/worker-lock.js'
import { clearSessionCache } from '../src/parser.js'
import { clearLoadCacheMemo } from '../src/session-cache.js'
import { isolated, jsonl, run, write } from './fixtures/served/index.js'

const app = vi.hoisted(() => ({ version: '0.9.30-rc.3' }))
vi.mock('../package.json', () => ({ default: app }))
/// Runs in the middle of an update: the sessions are stored, and nothing is published yet.
const between = vi.hoisted(() => ({ run: () => {} }))
vi.mock('../src/usage-aggregator.js', async original => {
  const real = await original<typeof import('../src/usage-aggregator.js')>()
  return { ...real, hydrateDailyCacheFromNormalizedProjects: (...args: Parameters<typeof real.hydrateDailyCacheFromNormalizedProjects>) => {
    between.run()
    return real.hydrateDailyCacheFromNormalizedProjects(...args)
  } }
})
const RELEASED = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'package.json'), 'utf8')).version as string
const NEWER = '99.0.0'

let home: string
let path: string
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'db-owner-'))
  path = join(home, 'usage.sqlite')
  app.version = '0.9.30-rc.3'
  between.run = () => {}
  vi.stubEnv('CODEBURN_DB_PATH', path)
})
afterEach(() => {
  closeDbWriter()
  vi.unstubAllEnvs()
  rmSync(home, { recursive: true, force: true, maxRetries: 3 })
})

function direct<T>(fn: (db: DatabaseSync) => T, file = path): T {
  const db = new DatabaseSync(file)
  try { return fn(db) } finally { db.close() }
}
const owner = () => direct(db => db.prepare('SELECT value FROM state WHERE key = ?').get(APP_VERSION_KEY)?.value)
const stamp = (version: string) => direct(db => db.prepare('INSERT OR REPLACE INTO state VALUES (?, ?)').run(APP_VERSION_KEY, version))

it('orders versions with their build number', () => {
  const versions = ['0.9.9', '0.9.29', '0.9.30-beta.4', '0.9.30-rc.3', '0.9.30-rc.10', '0.9.30', '0.9.31-rc.1', '0.10.0', '1.0.0', '2027.1.0']
  for (const [i, a] of versions.entries()) for (const [j, b] of versions.entries()) {
    expect(Math.sign(compareAppVersions(a, b)), `${a} against ${b}`).toBe(Math.sign(i - j))
  }
})

it('gives the file to the newest CodeBurn that opens it for writing', () => {
  database()
  closeDbWriter()
  expect(owner()).toBe('0.9.30-rc.3')
  const before = readFileSync(path)
  // The same version again writes nothing.
  database()
  closeDbWriter()
  expect(readFileSync(path)).toEqual(before)

  for (const version of ['0.9.30-rc.4', '0.9.30']) {
    app.version = version
    // Reading takes nothing over.
    openReadDatabase().close()
    expect(owner()).not.toBe(version)
    database()
    closeDbWriter()
    expect(owner()).toBe(version)
  }
})

it.each([['a higher version', '0.9.31'], ['only a higher build number', '0.9.30-rc.4'], ['the release of this build', '0.9.30']])(
  'neither writes nor reads a file with %s', (_, version) => {
    database()
    closeDbWriter()
    stamp(version)
    const before = readFileSync(path)
    const refused = new RegExp(`belongs to CodeBurn ${version.replaceAll('.', '\\.')}\\. CodeBurn 0\\.9\\.30-rc\\.3 leaves it`)
    expect(() => database()).toThrow(refused)
    expect(() => database()).toThrow(NewerOwnerError)
    expect(() => openReadDatabase()).toThrow(refused)
    expect(readFileSync(path)).toEqual(before)
  })

it('names the owner of a file whose tables it does not know, and takes no such file for a broken one', () => {
  database()
  closeDbWriter()
  stamp('1.2.0')
  direct(db => db.exec(`CREATE TABLE later(id INTEGER PRIMARY KEY); PRAGMA user_version = ${DB_VERSION + 1}`))
  expect(() => database()).toThrow(/belongs to CodeBurn 1\.2\.0/)
  direct(db => db.exec(`PRAGMA user_version = ${DB_VERSION}`))
  expect(() => database()).toThrow(/belongs to CodeBurn 1\.2\.0/)
  // Without a name in it, the number of its format still says so.
  direct(db => db.exec(`DROP TABLE state; PRAGMA user_version = ${DB_VERSION + 1}`))
  expect(() => database()).toThrow(/belongs to a newer CodeBurn/)
  expect(() => database()).toThrow(NewerOwnerError)
})

it('leaves the log of a newer CodeBurn beside the file as it is', () => {
  database()
  closeDbWriter()
  const copy = join(home, 'copy.sqlite')
  direct(db => {
    db.exec('PRAGMA wal_autocheckpoint = 0')
    db.prepare('INSERT OR REPLACE INTO state VALUES (?, ?)').run(APP_VERSION_KEY, '0.9.31')
    for (const suffix of ['', '-wal']) copyFileSync(path + suffix, copy + suffix)
  })
  const files = () => ['', '-wal'].map(suffix => readFileSync(copy + suffix))
  const before = files()
  expect(before[1]!.length).toBeGreaterThan(0)
  vi.stubEnv('CODEBURN_DB_PATH', copy)
  expect(() => database()).toThrow(/belongs to CodeBurn 0\.9\.31/)
  expect(files()).toEqual(before)
})

it('stops a process that had the file open when a newer CodeBurn took it', () => {
  const db = database()
  stamp('0.9.31')
  expect(() => writeTransaction(db, () => db.exec("INSERT INTO state VALUES ('late', '1')"))).toThrow(/belongs to CodeBurn 0\.9\.31/)
  expect(() => database()).toThrow(/belongs to CodeBurn 0\.9\.31/)
  expect(direct(other => other.prepare("SELECT count(*) AS n FROM state WHERE key = 'late'").get()!.n)).toBe(0)
})

// ── The commands. They run in their own process with the version of package.json ──

const report = ['sessions', '--format', 'json', '--from', '2026-09-20', '--to', '2026-09-22', '--provider', 'claude']
const plain = () => ({ ...isolated(home), CODEBURN_TELEMETRY: '0', CODEBURN_FX_NO_FETCH: '1' })
const withDatabase = () => ({ ...plain(), CODEBURN_DB_PATH: path })

function seed(...inputs: number[]) {
  const common = { sessionId: 'one', cwd: '/synthetic/work' }
  write(join(home, '.claude', 'projects', '-synthetic-work', 'one.jsonl'), jsonl(...inputs.flatMap((input, i) => {
    const timestamp = `2026-09-21T12:0${i}:00Z`
    return [
      { ...common, timestamp, type: 'user', message: { role: 'user', content: 'check' } },
      { ...common, timestamp, type: 'assistant', message: { role: 'assistant', id: 'm' + i, type: 'message', model: 'claude-sonnet-4-5',
        content: [{ type: 'text', text: 'done' }], usage: { input_tokens: input, output_tokens: 10 } } },
    ]
  })))
}

function cli(...args: string[]) {
  return spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...args], {
    encoding: 'utf8', timeout: 60_000, env: { PATH: process.env.PATH ?? '', TMPDIR: process.env.TMPDIR ?? '', ...withDatabase() },
  })
}

it('answers the old way, and says who owns the file when a db command asks', () => {
  seed(100)
  run(withDatabase(), 'db', 'refresh')
  expect(run(withDatabase(), 'db', 'inspect')).toMatchObject({ ready: true, owner: RELEASED })
  stamp(NEWER)
  const before = readFileSync(path)
  seed(100, 300)

  // An ordinary command reads the logs and has no business with the file.
  const month = ['report', '--format', 'json', '--from', '2026-09-20', '--to', '2026-09-22']
  for (const args of [report, month]) {
    const old = run({ ...plain(), CODEBURN_CACHE_DIR: join(home, 'other-cache') }, ...args)
    expect((old[0] ?? old.overview).calls).toBe(2)
    const answer = cli(...args)
    expect(answer.status).toBe(0)
    expect({ ...JSON.parse(answer.stdout), generated: 0 }).toEqual({ ...old, generated: 0 })
    expect(answer.stderr).not.toMatch(/database/i)
  }

  // The worker of the newer CodeBurn runs.
  const lock = acquireWorkerLock(path)
  for (const args of [['db', 'refresh'], ['db', 'watch', '--once'], ['db', 'preview', ...report]]) {
    const refused = cli(...args)
    expect(refused.status, args.join(' ')).toBe(1)
    expect(refused.stderr, args.join(' ')).toContain('The database belongs to CodeBurn 99.0.0')
  }
  lock!.release()
  expect(run(withDatabase(), 'db', 'inspect')).toEqual({
    ready: false, file: path, owner: NEWER,
    message: `The database belongs to CodeBurn ${NEWER}. CodeBurn ${RELEASED} leaves it as it is and reads the logs.`,
  })
  expect(readFileSync(path)).toEqual(before)
}, 60_000)

it.each(['before', 'in the middle of'])('leaves the first fill to a newer CodeBurn that takes the file %s it', async when => {
  for (const [name, value] of Object.entries({ ...plain(), CODEBURN_ARCHIVE: 'off', CLAUDE_CONFIG_DIR: join(home, '.claude') })) vi.stubEnv(name, value)
  seed(100, 300)
  const restart = () => { closeDbWriter(); clearSessionCache(); clearLoadCacheMemo() }
  const held = () => direct(db => ({
    calls: db.prepare('SELECT count(*) AS n FROM calls').get()!.n, ready: !!db.prepare("SELECT 1 FROM state WHERE key = 'snapshot:ready'").get(),
  }))
  restart()
  database()
  if (when === 'before') stamp('0.9.31')
  else between.run = () => stamp('0.9.31')
  await expect(refreshUsageDatabase()).rejects.toThrow(NewerOwnerError)
  expect(held()).toEqual({ calls: when === 'before' ? 0 : 2, ready: false })
  expect(owner()).toBe('0.9.31')

  // What the older one left is no complete history. The newer one fills it.
  between.run = () => {}
  app.version = '0.9.31'
  restart()
  expect(await refreshUsageDatabase()).toMatchObject({ sessions: 1, calls: 2 })
  expect(held()).toEqual({ calls: 2, ready: true })
  restart()
})

async function watch(during?: (next: () => Promise<Record<string, unknown>>) => Promise<void>) {
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'db', 'watch', '--safety-ms', '500'], {
    env: { PATH: home, TMPDIR: home, ...withDatabase() }, stdio: ['ignore', 'pipe', 'ignore'],
  })
  const closed = once(child, 'close')
  const events: Record<string, unknown>[] = []
  try {
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
    const next = async () => {
      const line = await lines.next()
      return line.done ? {} : JSON.parse(line.value) as Record<string, unknown>
    }
    await during?.(next)
    for (let event = await next(); event.event; event = await next()) events.push(event)
    const [code] = await closed
    return { code, events }
  } finally {
    child.kill('SIGKILL')
    await closed
  }
}

it('ends the worker with one line, before it asks for the lock', async () => {
  seed(100)
  run(withDatabase(), 'db', 'refresh')
  rmSync(path + '.worker.lock')
  stamp(NEWER)
  const before = readFileSync(path)
  expect(await watch()).toEqual({ code: 0, events: [{ event: 'newer-owner', owner: NEWER, message: expect.stringContaining(NEWER) }] })
  expect(existsSync(path + '.worker.lock')).toBe(false)
  expect(readFileSync(path)).toEqual(before)
}, 60_000)

it('ends a running worker once a newer CodeBurn took the file', async () => {
  seed(100)
  const { code, events } = await watch(async next => {
    for (let event = await next(); event.event !== 'ready'; event = await next()) expect(event.event).toBeTruthy()
    stamp(NEWER)
    seed(100, 300)
  })
  expect(code).toBe(0)
  expect(events.filter(event => event.event === 'newer-owner')).toEqual([{ event: 'newer-owner', owner: NEWER, message: expect.stringContaining(NEWER) }])
  expect(events.at(-1)).toEqual({ event: 'stopped' })
  expect(events.some(event => event.event === 'retry')).toBe(false)
  expect(direct(db => db.prepare('SELECT count(*) AS n FROM calls').get()!.n)).toBe(1)
  const lock = acquireWorkerLock(path)
  expect(lock).toBeTruthy()
  lock?.release()
}, 60_000)
