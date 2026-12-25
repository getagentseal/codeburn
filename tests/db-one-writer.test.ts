// One process writes to the database: the one that holds the worker lock, or the one it started for a full pass.
import { type ChildProcess, fork, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { appendFileSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { closeDbWriter, database, withPublication, writeTransaction } from '../src/db/connection.js'
import { allowWriting, databaseHome } from '../src/db/home.js'
import { acquireWorkerLock } from '../src/db/worker-lock.js'
import { dbWriterOn } from '../src/db-writer.js'
import { jsonl, write } from './fixtures/served/index.js'

let home: string
const started: ChildProcess[] = []
beforeEach(() => { home = realpathSync(mkdtempSync(join(tmpdir(), 'db-one-writer-'))) })
afterEach(async () => {
  for (const child of started.splice(0)) if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await once(child, 'close') }
  closeDbWriter()
  vi.unstubAllEnvs()
  rmSync(home, { recursive: true, force: true, maxRetries: 3 })
})

const log = () => join(home, '.claude', 'projects', '-work-app', 's.jsonl')
const line = (type: string, message: unknown) => ({ type, sessionId: 's', cwd: '/work/app', timestamp: new Date(Date.now() - 60_000).toISOString(), message })
const reply = (n: number) => line('assistant', { id: `m${n}`, type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [], usage: { input_tokens: 10, output_tokens: 20 } })
const begin = () => jsonl(line('user', { role: 'user', content: 'fix it' }), reply(0))
const first = () => write(log(), begin())

type Env = Record<string, string>
const plain = (): Env => ({ PATH: process.env.PATH ?? '', TMPDIR: process.env.TMPDIR ?? '', HOME: home, USERPROFILE: home, TZ: 'UTC', CODEBURN_PRICING_SNAPSHOT_ONLY: '1', CODEBURN_TELEMETRY: '0', CODEBURN_FX_NO_FETCH: '1', CODEBURN_CURSOR_SYNC: '0' })
const node = ['--import', 'tsx']
const cli = (env: Env, ...args: string[]) => spawnSync(process.execPath, [...node, 'src/cli.ts', ...args], { env, encoding: 'utf8', timeout: 60_000 })
const child = (env: Env, ...args: string[]) => { const it = spawn(process.execPath, [...node, 'src/cli.ts', ...args], { env }); started.push(it); return it }
/// As the worker starts its full pass: with a channel that ends with it.
const asWorker = (env: Env) => { const it = fork('src/cli.ts', ['db', 'refresh', '--of-worker'], { env, execArgv: node, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] }); started.push(it); return it }
const ended = async (it: ChildProcess) => {
  let said = ''
  it.stderr!.on('data', text => { said += text })
  const [code] = await once(it, 'close')
  return { code, said }
}

/// What the file holds, and a number that moves with every write of any process.
function look(file: string) {
  const db = new DatabaseSync(file, { readOnly: true })
  const one = (sql: string) => Object.values(db.prepare(sql).get() ?? {})[0]
  return {
    writes: () => one('PRAGMA data_version'),
    calls: () => one('SELECT count(*) FROM calls'),
    marks: () => db.prepare("SELECT key, value FROM state WHERE key IN ('snapshot:ready', 'snapshot:asOf', 'snapshot:generation') ORDER BY key").all().map(row => row['value']),
    sound: () => expect([one('PRAGMA quick_check'), db.prepare('PRAGMA foreign_key_check').all()]).toEqual(['ok', []]),
    close: () => db.close(),
  }
}

describe.each(['named by the variable', 'at its home'])('a database %s', where => {
  const named = where === 'named by the variable'
  const env = (): Env => ({ ...plain(), ...(named && { CODEBURN_DB_PATH: join(home, 'usage.sqlite') }) })
  const file = () => named ? join(home, 'usage.sqlite') : databaseHome(process.platform, plain(), home)

  it('is written by its worker alone', async () => {
    first()
    const worker = child(env(), 'db', 'watch')
    const events = createInterface({ input: worker.stdout! })[Symbol.asyncIterator]()
    const until = async (event: string) => { for (;;) { const said = JSON.parse((await events.next()).value) as { event: string }; if (said.event === event) return } }
    await until('ready')
    const db = look(file())
    const before = [db.writes(), db.marks()]
    expect(db.marks()).toHaveLength(3)

    const out = join(home, 'export.json')
    for (const args of [
      ['export', '--format', 'json', '--output', out], ['report', '--format', 'json', '--period', 'lifetime'], ['sessions', '--format', 'json', '--period', 'lifetime'],
      ['status', '--format', 'menubar-json', '--period', 'today', '--no-optimize'], ['db', 'inspect'], ['db', 'preview', 'sessions', '--format', 'json', '--period', 'lifetime'],
    ]) {
      // The second time it reads logs the worker does not have. It would have stored them.
      for (const other of [undefined, join(home, 'other')]) {
        if (other) write(join(other, 'projects', '-work-app', 'more.jsonl'), begin().replaceAll('"sessionId":"s"', '"sessionId":"more"').replaceAll('"m0"', '"more-0"'))
        const { status, stderr } = cli({ ...env(), ...(other && { CLAUDE_CONFIG_DIR: other, CODEBURN_CACHE_DIR: join(other, 'cache') }) }, ...args)
        expect(status, `${args.join(' ')}: ${stderr}`).toBe(0)
        expect([db.writes(), db.marks()], args.join(' ')).toEqual(before)
      }
    }
    expect(JSON.stringify(JSON.parse(readFileSync(out, 'utf8')))).toContain('claude')
    for (const args of [['db', 'refresh'], ['db', 'refresh', '--of-worker']]) {
      expect(cli(env(), ...args).status, args.join(' ')).toBe(1)
      expect([db.writes(), db.marks()], args.join(' ')).toEqual(before)
    }
    const other = child(env(), 'db', 'watch', '--once')
    expect(JSON.parse(String((await once(other.stdout!, 'data'))[0]))).toEqual({ event: 'busy' })
    expect([db.writes(), db.marks()]).toEqual(before)

    // The worker itself goes on.
    appendFileSync(log(), jsonl(reply(1)))
    await until('ready')
    expect(db.calls()).toBe(2)
    db.sound()
    db.close()
  }, 120_000)

  it('is left alone by commands and resident servers when no worker runs', async () => {
    first()
    expect(cli(env(), 'db', 'refresh').status).toBe(0)
    const db = look(file())
    const before = [db.writes(), db.marks(), db.calls()]
    appendFileSync(log(), jsonl(reply(1)))
    // Not today: at midnight the call of a minute ago is yesterday's.
    const status = ['status', '--format', 'menubar-json', '--period', 'week', '--no-optimize', '--no-timeline', '--no-pull-requests']
    expect(JSON.parse(cli(env(), ...status).stdout).current.calls).toBe(2)
    expect(cli(env(), 'export', '--format', 'json', '--output', join(home, 'export.json')).status).toBe(0)
    for (const [args, calls] of [[['serve', '--stdio'], 2], [['db', 'serve', '--stdio'], 1]] as const) {
      // A resident server starts a worker of its own unless it is told not to.
      const server = child({ ...env(), CODEBURN_DB_BACKGROUND: '0' }, ...args)
      const lines = createInterface({ input: server.stdout! })[Symbol.asyncIterator]()
      server.stdin!.write(JSON.stringify({ id: 1, args: status }) + '\n')
      let said: { id?: number; output: string }
      do said = JSON.parse((await lines.next()).value); while (said.id !== 1)
      expect(JSON.parse(said.output).current.calls, args.join(' ')).toBe(calls)
      server.stdin!.end()
      await once(server, 'close')
    }
    expect([db.writes(), db.marks(), db.calls()]).toEqual(before)
    db.close()
  }, 120_000)

  it('takes a full pass for the worker only from the worker', async () => {
    first()
    // Typed by hand, and from a program that has a channel but not the lock.
    expect(cli(env(), 'db', 'refresh', '--of-worker')).toMatchObject({ status: 1, stderr: expect.stringContaining('Only a running worker') })
    expect(await ended(asWorker(env()))).toMatchObject({ code: 1, said: expect.stringContaining('Only a running worker') })
    const lock = acquireWorkerLock(file())!
    try {
      expect(cli(env(), 'db', 'refresh', '--of-worker').status).toBe(1)
      expect(await ended(asWorker(env()))).toEqual({ code: 0, said: '' })
      const db = look(file())
      expect(db.calls()).toBe(1)
      const before = [db.writes(), db.marks()]
      // Its worker is gone before it is done.
      appendFileSync(log(), jsonl(reply(1)))
      const orphan = asWorker(env())
      orphan.disconnect()
      expect((await once(orphan, 'exit'))[0]).toBe(1)
      expect([db.writes(), db.marks()]).toEqual(before)
      db.close()
    } finally { lock.release() }
  }, 120_000)

  it('is updated by one after the other when several start at once', async () => {
    first()
    const all = await Promise.all([1, 2, 3, 4].map(() => ended(child(env(), 'db', 'refresh'))))
    const refused = all.filter(({ code }) => code !== 0)
    expect(refused.length).toBeLessThan(4)
    for (const { said } of refused) expect(said).toContain('already running')
    const db = look(file())
    expect(db.calls()).toBe(1)
    db.sound()
    db.close()
  }, 120_000)
})

describe('the right to write', () => {
  const file = () => join(home, 'usage.sqlite')
  /// The setup of the tests gives it to every test process. Here a process starts as a real one does, with none.
  let giveBack: () => void
  beforeEach(() => { vi.stubEnv('CODEBURN_DB_PATH', file()); giveBack = allowWriting(() => false) })
  afterEach(() => giveBack())

  it('comes and goes with the lock', () => {
    expect(dbWriterOn()).toBe(false)
    expect(() => database()).toThrow(/worker lock/)
    const lock = acquireWorkerLock(file())!
    expect(dbWriterOn()).toBe(true)
    const db = database()
    expect(acquireWorkerLock(file())).toBeNull()
    expect(dbWriterOn()).toBe(true)
    lock.release()
    lock.release()
    expect(dbWriterOn()).toBe(false)
    expect(() => database()).toThrow(/worker lock/)
    expect(() => writeTransaction(db, () => 1)).toThrow(/worker lock/)
  })

  it('lost in the middle of a publication leaves nothing of it', async () => {
    let mine = true
    const end = allowWriting(() => mine)
    const db = database()
    const put = () => writeTransaction(db, () => db.prepare("INSERT INTO state(key, value) VALUES ('x', '1')").run())
    await expect(withPublication(db, async () => { put(); mine = false })).rejects.toThrow(/worker lock/)
    expect(db.prepare("SELECT 1 FROM state WHERE key = 'x'").get()).toBeUndefined()
    mine = true
    await withPublication(db, async () => { put() })
    expect(db.prepare("SELECT 1 FROM state WHERE key = 'x'").get()).toBeDefined()
    end()
  })
})
