// When the worker stops, what it does with a file it cannot use, and what it leaves alone.
import { fork, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { appendFileSync, chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, closeSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { acquireCacheRefreshLock } from '../src/cache-refresh-lock.js'
import { fullPassElsewhere, heapLimitMb, PassDiedError, roomy } from '../src/db/full-pass.js'
import { databaseHome } from '../src/db/home.js'
import { mountsIn, remoteKind } from '../src/db/network-drive.js'
import { acquireWorkerLock } from '../src/db/worker-lock.js'
import { sessionCacheDir } from '../src/session-cache.js'
import { contentOf } from './db-content.js'
import { residentEnv, wait, worker } from './db-resident.js'
import { jsonl, run, write } from './fixtures/served/index.js'

let home: string
let file: string
const running: Array<ReturnType<typeof worker>> = []
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'codeburn-worker-rules-'))
  file = databaseHome(process.platform, residentEnv(home), home)
})
afterEach(async () => {
  for (const { child } of running.splice(0)) if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await once(child, 'close') }
  if (existsSync(dirname(file))) chmodSync(dirname(file), 0o700)
  rmSync(home, { recursive: true, force: true, maxRetries: 3 })
})

const log = (name: string) => join(home, '.claude', 'projects', '-made-up', name + '.jsonl')
const lines = (sessionId: string, input: number, said = 'done') => jsonl(
  { sessionId, cwd: '/made-up/work', timestamp: '2026-09-21T12:00:00Z', type: 'user', message: { role: 'user', content: 'look at the numbers' } },
  { sessionId, cwd: '/made-up/work', timestamp: '2026-09-21T12:00:05Z', type: 'assistant', message: { role: 'assistant', type: 'message', id: sessionId + input,
    model: 'claude-sonnet-4-5', content: [{ type: 'text', text: said }, { type: 'tool_use', id: 'toolu_' + input, name: 'Bash', input: { command: 'npm test' } }],
    usage: { input_tokens: input, output_tokens: 10 } } })
const start = (safetyMs = 1200, more?: Record<string, string>) => {
  const one = worker(home, safetyMs, more)
  running.push(one)
  return one
}
const named = (one: ReturnType<typeof worker>, name: string) => one.events.filter(({ event }) => event === name)
const ended = async ({ child }: ReturnType<typeof worker>) => { if (child.exitCode === null) await once(child, 'close') }
const inside = <T>(path: string, ask: (db: DatabaseSync) => T): T => {
  const db = new DatabaseSync(path)
  try { return ask(db) } finally { db.close() }
}
const aside = () => readdirSync(dirname(file)).filter(name => name.includes('.damaged-') && !/-(wal|shm)$/.test(name)).map(name => join(dirname(file), name))
const kept = (path: string) => inside(path, db => contentOf(db, (table, row) => {
  if (table === 'state') return !/^(session|turns|corrections):[^]*gone/.test(String(row['key']))
  delete row['saved_at']
  // A new file has no earlier list to take the place of a session without a log from: it comes last.
  if (table === 'report_slices') delete row['position']
  return ['sources', 'providers', 'parsers', 'source_resume', 'source_resume_items'].includes(table)
}))
/** The rows of the session alone. */
const rowsOfGone = () => ['sessions', 'turns', 'calls', 'tool_calls', 'session_day'].map(table => kept(file).get(table)!.filter(row => /\bgone\b/.test(row)))
/** Until an update found nothing more to do. */
const settled = (one: ReturnType<typeof worker>) => expect.poll(() => one.events.at(-1), { timeout: 30_000 }).toMatchObject({ event: 'ready', pending: false })

/** Two sessions in the database, and the log of one is gone. */
async function filled() {
  write(log('gone'), lines('gone', 700, 'caf\u00e9'))
  write(log('here'), lines('here', 300))
  const one = start()
  await one.updates()
  rmSync(log('gone'))
  await one.updates()
  await one.stop()
  expect(inside(file, db => db.prepare('SELECT native_id FROM sessions WHERE retained_since IS NOT NULL').all().map(row => row['native_id']))).toEqual(['gone'])
}

it('fills a new file when the old one has other tables, and takes the sessions only the old one holds', async () => {
  await filled()
  const before = kept(file)
  expect([...before].filter(([, rows]) => rows.length).map(([table]) => table)).toEqual(expect.arrayContaining(['sessions', 'turns', 'calls', 'tool_calls']))
  inside(file, db => db.exec('ALTER TABLE calls ADD COLUMN of_a_later_time TEXT'))

  const one = start()
  await one.updates()
  await one.stop()
  expect(named(one, 'set-aside')).toEqual([{ event: 'set-aside', file: aside()[0] }])
  expect(named(one, 'kept-sessions')).toEqual([{ event: 'kept-sessions', file: aside()[0], sessions: 1, lost: 0 }])
  expect(aside()).toHaveLength(1)
  expect(kept(file)).toEqual(before)
  expect(inside(file, db => db.prepare('SELECT native_id FROM sessions ORDER BY native_id').all().map(row => row['native_id']))).toEqual(['gone', 'here'])

  // The old file stays as it is, and nothing is asked of it again.
  const two = start()
  await settled(two)
  await two.stop()
  expect(named(two, 'set-aside')).toEqual([])
  expect(named(two, 'kept-sessions')).toEqual([])
  expect(named(two, 'ready').every(({ pass }) => pass === 'none')).toBe(true)
  expect(aside()).toHaveLength(1)
}, 90_000)

it('does the same with a file whose pages are damaged, and keeps one nobody can read', async () => {
  await filled()
  const before = rowsOfGone()
  expect(before.every(rows => rows.length > 0)).toBe(true)
  // The pages of one index. What the tables say is still there.
  const page = inside(file, db => {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    return { size: Number(db.prepare('PRAGMA page_size').get()!['page_size']), root: Number(db.prepare("SELECT rootpage FROM sqlite_schema WHERE type = 'index' AND tbl_name = 'calls' AND sql IS NOT NULL LIMIT 1").get()!['rootpage']) }
  })
  const handle = openSync(file, 'r+')
  writeSync(handle, Buffer.alloc(page.size, 0xff), 0, page.size, (page.root - 1) * page.size)
  closeSync(handle)
  // The worker meets the damage when it has something to write.
  write(log('here'), lines('here', 300) + lines('here', 301))
  const one = start()
  await one.updates()
  // The process of the full pass says what it met.
  await one.stop(/^(database disk image is malformed\n)*$/)
  expect(named(one, 'set-aside')).toHaveLength(1)
  expect(named(one, 'kept-sessions')).toMatchObject([{ sessions: 1, lost: 0 }])
  expect(rowsOfGone()).toEqual(before)

  rmSync(file)
  for (const more of ['-wal', '-shm']) rmSync(file + more, { force: true })
  for (const path of aside()) rmSync(path)
  writeFileSync(file, 'this was never a database, but it is no other program\'s either '.repeat(100))
  const two = start()
  await two.updates()
  await two.stop()
  expect(named(two, 'set-aside')).toHaveLength(1)
  expect(named(two, 'kept-sessions')).toEqual([])
  expect(readFileSync(aside()[0]!, 'utf8')).toContain('never a database')
  expect(inside(file, db => db.prepare('SELECT native_id FROM sessions').all().map(row => row['native_id']))).toEqual(['here'])
}, 120_000)

it.each(['is gone', 'has moved'])('keeps a session whose log %s while no worker ran, when the file is replaced', async how => {
  write(log('gone'), lines('gone', 700))
  write(log('here'), lines('here', 300))
  const one = start()
  await one.updates()
  await one.stop()
  if (how === 'has moved') write(join(home, '.claude', 'projects', '-made-up-elsewhere', 'gone.jsonl'), lines('gone', 700))
  rmSync(log('gone'))
  inside(file, db => db.exec('ALTER TABLE calls ADD COLUMN of_a_later_time TEXT'))
  const two = start()
  await two.updates()
  await two.stop()
  expect(named(two, 'kept-sessions')).toMatchObject([{ sessions: 1, lost: 0 }])
  expect(inside(file, db => db.prepare(`SELECT s.native_id AS id, s.retained_since IS NOT NULL AS kept, count(*) AS calls, sum(c.input_tokens) AS input FROM sessions s JOIN calls c ON c.session_id = s.id
    GROUP BY s.id ORDER BY 1`).all().map(row => ({ ...row })))).toEqual([{ id: 'gone', kept: Number(how === 'is gone'), calls: 1, input: 700 }, { id: 'here', kept: 0, calls: 1, input: 300 }])
}, 90_000)

// The one who kills it can come between any two steps. What only the log of writes holds must be with the file afterwards.
it.each([1, 2, 3])('loses no kept session when it is killed at step %i of setting a file aside', async step => {
  write(log('here'), lines('here', 300))
  const one = start()
  await one.updates()
  const reader = new DatabaseSync(file, { readOnly: true })
  try {
    reader.exec('BEGIN')
    reader.prepare('SELECT count(*) FROM calls').get()
    write(log('gone'), lines('gone', 700))
    await one.updates()
    rmSync(log('gone'))
    await one.updates()
    await one.stop()
    inside(file, db => db.exec('ALTER TABLE calls ADD COLUMN of_a_later_time TEXT'))
    expect(statSync(file + '-wal').size).toBeGreaterThan(0)
    write(join(home, 'killed.mjs'), `import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
let left = ${step}
for (const name of ['renameSync', 'copyFileSync', 'rmSync']) {
  const was = fs[name]
  fs[name] = (...args) => {
    was(...args)
    if (args.some(arg => /usage\\.sqlite(\\.damaged-.*|-wal)$/.test(String(arg))) && --left === 0) { process.kill(process.pid, 'SIGKILL'); for (;;); }
  }
}
syncBuiltinESMExports()`)
    const killed = start(1200, { NODE_OPTIONS: `--import=${pathToFileURL(join(home, 'killed.mjs')).href}` })
    await ended(killed)
    expect(killed.child.signalCode).toBe('SIGKILL')
    const two = start()
    await two.updates()
    await two.stop()
    expect(inside(file, db => db.prepare('SELECT native_id FROM sessions ORDER BY 1').all().map(row => row['native_id']))).toEqual(['gone', 'here'])
  } finally { reader.close() }
}, 90_000)

it.each([['db', 'refresh'], ['db', 'watch', '--once']])('takes the kept sessions of the file before with %s %s %s, too', async (...args) => {
  await filled()
  const before = rowsOfGone()
  renameSync(file, file + '.damaged-2026-01-01T00-00-00-000Z')
  const { status, stderr } = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...args.filter(Boolean)], { env: residentEnv(home), encoding: 'utf8' })
  expect(status, stderr).toBe(0)
  expect(rowsOfGone()).toEqual(before)
}, 90_000)

it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('waits for a file set aside that another program holds, before it fills a new one', async () => {
  await filled()
  const before = rowsOfGone()
  const old = file + '.damaged-2026-01-01T00-00-00-000Z'
  renameSync(file, old)
  chmodSync(old, 0)
  const one = start(6000)
  await expect.poll(() => named(one, 'retry'), { timeout: 30_000 }).toMatchObject([{ message: expect.stringContaining(old) }])
  chmodSync(old, 0o600)
  // Not `updates`: it counts the retry, and would stop the worker in the middle of a slow fill.
  await settled(one)
  await one.stop()
  expect(named(one, 'kept-sessions')).toEqual([{ event: 'kept-sessions', file: old, sessions: 1, lost: 0 }])
  expect(rowsOfGone()).toEqual(before)
}, 90_000)

it('takes a new price for what the logs still give of a session that came from the file before, and keeps the rest', async () => {
  const second = join(home, '.claude', 'projects', '-made-up-elsewhere', 'gone.jsonl')
  write(log('gone'), lines('gone', 700))
  write(second, lines('gone', 1300))
  const one = start()
  await one.updates()
  await one.stop()
  const costs = () => inside(file, db => Object.fromEntries(db.prepare('SELECT input_tokens AS input, cost_usd AS cost FROM calls WHERE counted = 1').all().map(row => [row['input'], Number(row['cost'])])))
  const before = costs()
  rmSync(log('gone'))
  inside(file, db => db.exec('ALTER TABLE calls ADD COLUMN of_a_later_time TEXT'))
  const two = start()
  await two.updates()
  expect(named(two, 'kept-sessions')).toMatchObject([{ sessions: 1, lost: 0 }])
  expect(costs()).toEqual(before)
  write(join(home, '.config', 'codeburn', 'config.json'), JSON.stringify({ priceOverrides: { 'claude-sonnet-4-5': { input: 1_000_000, output: 0 } } }))
  await two.updates()
  await two.stop()
  expect(costs()).toEqual({ 700: before[700], 1300: 1300 })
  expect(inside(file, db => db.prepare('SELECT native_id AS id, retained_since IS NOT NULL AS kept FROM sessions').all().map(row => ({ ...row })))).toEqual([{ id: 'gone', kept: 1 }])
}, 90_000)

it('takes the kept sessions of an earlier file when the last one gives none', async () => {
  await filled()
  const before = rowsOfGone()
  const root = inside(file, db => {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    return { size: Number(db.prepare('PRAGMA page_size').get()!['page_size']), page: Number(db.prepare("SELECT rootpage FROM sqlite_schema WHERE name = 'calls'").get()!['rootpage']) }
  })
  copyFileSync(file, file + '.damaged-2026-01-01T00-00-00-000Z')
  const handle = openSync(file, 'r+')
  writeSync(handle, Buffer.alloc(root.size, 0xff), 0, root.size, (root.page - 1) * root.size)
  closeSync(handle)
  write(log('here'), lines('here', 300) + lines('here', 301))
  const one = start()
  await one.updates()
  await one.stop(/^(database disk image is malformed\n)*$/)
  expect(named(one, 'set-aside')).toHaveLength(1)
  expect(named(one, 'kept-sessions')).toEqual([{ event: 'kept-sessions', file: file + '.damaged-2026-01-01T00-00-00-000Z', sessions: 1, lost: 0 }])
  expect(rowsOfGone()).toEqual(before)
}, 90_000)

it('goes when a newer CodeBurn asks for its place, not when an older one does or one that has not asked for a while', async () => {
  write(log('here'), lines('here', 300))
  const asks = file + '.worker.newer'
  const one = start()
  await one.updates()
  write(asks, '0.0.1')
  await wait(1500)
  write(asks, '99.0.0')
  await ended(one)
  expect(named(one, 'newer-asks')).toEqual([{ event: 'newer-asks', version: '99.0.0' }])
  expect(existsSync(file + '.worker.json')).toBe(false)
  // It is taken for old after a minute, and gone with the next worker.
  const two = start()
  await two.updates()
  expect(existsSync(asks)).toBe(false)
  await two.stop()
}, 90_000)

it('knows a pass that ran out of memory by what it said, whatever number it ends with', async () => {
  const program = join(home, 'pass.mjs')
  write(program, `process.stderr.write('FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory\\n----- Native stack trace -----\\n' + ' 1: 0x7ff6 node::Abort\\n'.repeat(80), () => process.exit(5))`)
  const before = process.argv[1]!
  process.argv[1] = program
  try {
    await expect(fullPassElsewhere(new AbortController().signal)).rejects.toThrow(PassDiedError)
  } finally { process.argv[1] = before }
})

it('starts a first fill only with room for the file and its log of writes', async () => {
  write(log('here'), lines('here', 300) + ' '.repeat(1_000_000))
  // A disk with as much room as it is told.
  write(join(home, 'disk.mjs'), `import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
fs.statfsSync = () => ({ bavail: Number(process.env.FREE), bsize: 1 })
syncBuiltinESMExports()`)
  const disk = (free: number) => start(1200, { FREE: String(free), NODE_OPTIONS: `--import=${pathToFileURL(join(home, 'disk.mjs')).href}` })
  const small = disk(120_000)
  await ended(small)
  expect(named(small, 'no-space')).toMatchObject([{ free: 120_000, needed: expect.any(Number) }])
  expect(named(small, 'ready')).toEqual([])
  const large = disk(140_000)
  expect(await large.updates()).toEqual(['all'])
  await large.stop()
}, 60_000)

it('leaves the database of another program alone', async () => {
  write(log('here'), lines('here', 300))
  write(file, '')
  inside(file, db => db.exec('CREATE TABLE theirs(x); INSERT INTO theirs VALUES (1); PRAGMA application_id = 77'))
  const bytes = readFileSync(file)
  const one = start()
  await ended(one)
  expect(one.events.map(({ event }) => event).filter(event => event !== 'started' && event !== 'refreshing')).toEqual(['not-ours', 'stopped'])
  expect(readFileSync(file)).toEqual(bytes)
  expect(aside()).toEqual([])
}, 60_000)

it('leaves one alone that has tables and no number of its own', async () => {
  write(file, '')
  inside(file, db => db.exec("CREATE TABLE personal(data TEXT); INSERT INTO personal VALUES ('mine')"))
  const bytes = readFileSync(file)
  const one = start()
  await ended(one)
  expect(named(one, 'not-ours')).toHaveLength(1)
  expect(readFileSync(file)).toEqual(bytes)
  expect(aside()).toEqual([])
}, 60_000)

it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('stops with one line when the file may not be written', async () => {
  await filled()
  chmodSync(file, 0o400)
  chmodSync(dirname(file), 0o500)
  write(log('here'), lines('here', 300) + lines('here', 301))
  const one = start()
  await ended(one)
  expect(named(one, 'read-only')).toHaveLength(1)
  expect(named(one, 'retry')).toEqual([])
  chmodSync(dirname(file), 0o700)
  expect(aside()).toEqual([])
}, 90_000)

it('ends at once when it is switched off, leaves the file, and builds nothing again when it is switched on', async () => {
  await filled()
  const one = start(60_000)
  await settled(one)
  const since = Date.now()
  const off = run(residentEnv(home), 'database', 'off', '--format', 'json')
  // The command waits for the worker, which looks every 5 s. By then the database is closed and the lock is free. What the process
  // does after that is to close its watches of folders, for which macOS takes seconds while many files change anywhere.
  await expect.poll(() => one.events.slice(-2), { timeout: 1000 }).toEqual([{ event: 'switched-off' }, { event: 'stopped' }])
  expect(Date.now() - since).toBeLessThan(10_000)
  await ended(one)
  expect(off).toMatchObject({ file, bytes: statSync(file).size })
  const bytes = readFileSync(file)
  // Told not to, another one does not even begin.
  const two = start()
  await ended(two)
  expect(two.events).toEqual([{ event: 'switched-off' }])
  write(log('later'), lines('later', 40))
  await wait(1500)
  expect(readFileSync(file).equals(bytes)).toBe(true)
  rmSync(log('later'))

  run(residentEnv(home), 'database', 'on', '--format', 'json')
  const three = start()
  await settled(three)
  await three.stop()
  expect(named(three, 'ready').map(({ pass }) => pass)).toEqual(['none'])
}, 90_000)

it('waits for a program that holds the session cache, and does not call that a failure', async () => {
  write(log('here'), lines('here', 300))
  const first = start()
  await first.updates()
  await first.stop()
  const was = process.env['CODEBURN_CACHE_DIR']
  process.env['CODEBURN_CACHE_DIR'] = residentEnv(home).CODEBURN_CACHE_DIR
  const lock = await acquireCacheRefreshLock({ lockFile: `${basename(sessionCacheDir())}.refresh.lock` })
  try {
    if (lock.outcome !== 'acquired') throw new Error('The lock was free')
    // Another set of settings asks for a pass over every log.
    write(join(home, '.config', 'codeburn', 'config.json'), JSON.stringify({ modelAliases: { a: 'b' } }))
    const one = start()
    await wait(6000)
    expect(named(one, 'ready')).toEqual([])
    expect(named(one, 'retry')).toEqual([])
    await lock.handle.release()
    expect(await one.updates()).toEqual(['all'])
    await one.stop()
  } finally { process.env['CODEBURN_CACHE_DIR'] = was }
}, 90_000)

it('ends when the program it belongs to is gone', async () => {
  write(log('here'), lines('here', 300))
  const program = join(home, 'program.ts')
  copyFileSync(resolve('src/cli.ts'), program)
  writeFileSync(program, `import ${JSON.stringify(resolve('src/cli.ts'))}\n`)
  const one = worker(home, 1200, {}, program)
  running.push(one)
  await one.updates()
  rmSync(program)
  await ended(one)
  expect(one.events.slice(-2)).toEqual([{ event: 'program-gone' }, { event: 'stopped' }])
}, 60_000)

it.skipIf(process.platform === 'win32')('gives its place back although a drive does not answer', async () => {
  // Whoever opens this waits for a writer that never comes, as for a server that is gone.
  const settings = join(home, '.pi', 'agent', 'settings.json')
  mkdirSync(dirname(settings), { recursive: true })
  expect(spawnSync('mkfifo', [settings]).status).toBe(0)
  const one = fork('src/cli.ts', ['db', 'watch'], { env: residentEnv(home), execArgv: ['--import', 'tsx'], stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })
  running.push({ child: one } as unknown as ReturnType<typeof worker>)
  await expect.poll(() => existsSync(file + '.worker.json'), { timeout: 30_000 }).toBe(true)
  expect(acquireWorkerLock(file)).toBeNull()
  one.disconnect()
  await once(one, 'exit')
  const lock = acquireWorkerLock(file)
  expect(lock).not.toBeNull()
  lock!.release()
}, 60_000)

it('collects what a look at many files leaves while it only waits, and then leaves it at that', async () => {
  write(log('here'), lines('here', 300))
  const [now, told, watch] = [join(home, 'now'), join(home, 'collected'), join(home, 'watch.mjs')]
  writeFileSync(watch, `import { appendFileSync, existsSync } from 'node:fs'
import { constants, PerformanceObserver } from 'node:perf_hooks'
if (process.argv.includes('watch')) {
  new PerformanceObserver(list => { for (const { detail } of list.getEntries())
    if (detail.kind === constants.NODE_PERFORMANCE_GC_MAJOR && detail.flags & constants.NODE_PERFORMANCE_GC_FLAGS_FORCED) appendFileSync(${JSON.stringify(told)}, '.') }).observe({ entryTypes: ['gc'] })
  const timer = setInterval(() => {
    if (!existsSync(${JSON.stringify(now)})) return
    clearInterval(timer)
    let rows = Array.from({ length: 3e6 }, (_, i) => ({ i }))
    setTimeout(() => { rows = undefined }, 100)
  }, 100)
}`)
  const one = start(60_000, { NODE_OPTIONS: `--import=${pathToFileURL(watch).href}` })
  expect(await one.updates()).toEqual(['all'])
  const times = () => existsSync(told) ? readFileSync(told, 'utf8').length : 0
  // The collections of the pass itself, and one round for what the start left.
  await wait(12_000)
  const before = times()
  writeFileSync(now, '')
  await wait(12_000)
  const after = times()
  expect(after).toBeGreaterThanOrEqual(before + 2)
  await wait(11_000)
  expect(times()).toBe(after)
  await one.stop()
}, 90_000)

it.skipIf(process.platform === 'win32')('ends when its lock lies in another file than the next worker would take', async () => {
  write(log('here'), lines('here', 300))
  const one = start()
  await one.updates()
  rmSync(dirname(file), { recursive: true })
  await ended(one)
  expect(one.events.slice(-2)).toEqual([{ event: 'lock-gone' }, { event: 'stopped' }])
  const two = start()
  expect(await two.updates()).toEqual(['all'])
  await two.stop()
}, 60_000)

it('writes nothing to the database while nothing changes', async () => {
  write(log('here'), lines('here', 300))
  const one = start(500)
  await one.updates()
  const now = () => ['', '-wal'].map(more => existsSync(file + more) ? [statSync(file + more, { bigint: true }).mtimeNs, readFileSync(file + more).toString('base64')] : [])
  const before = now()
  await wait(4000)
  expect(now()).toEqual(before)
  expect(named(one, 'ready').at(-1)).toMatchObject({ pending: false })
}, 60_000)

it.skipIf(process.platform === 'win32')('asks for old Antigravity conversations when their service comes back', async () => {
  write(join(home, '.gemini', 'antigravity', 'conversations', 'old.pb'), 'an old conversation')
  const list = join(home, 'programs.txt')
  writeFileSync(list, '')
  write(join(home, 'bin', 'ps'), `#!/bin/sh\ncat '${list}'\n`)
  chmodSync(join(home, 'bin', 'ps'), 0o755)
  const today = (input: number) => lines('here', input).replaceAll('2026-09-21T12:00:0', new Date().toISOString().slice(0, 18))
  write(log('here'), today(300))
  const one = start(250, { PATH: `${join(home, 'bin')}:${process.env.PATH}` })
  expect(await one.updates()).toEqual(['all'])
  // After an update that read a single log the worker remembers what it stored.
  appendFileSync(log('here'), today(301))
  expect(await one.updates()).toEqual(['files'])
  writeFileSync(list, '4242 /Applications/Antigravity.app/language_server --app_data_dir antigravity --https_server_port 9 --csrf_token 0123456789abcdef0123\n')
  // It looks once in sixty of its regular looks.
  await expect.poll(() => named(one, 'ready').at(-1), { timeout: 40_000 }).toMatchObject({ pass: 'all', why: expect.arrayContaining(['antigravity']) })
}, 90_000)

it('gives a pass over every log a quarter of a small machine and never more than four gigabytes', () => {
  const GB = 1024 ** 3
  expect([4, 8, 16, 64].map(size => heapLimitMb(size * GB))).toEqual([1024, 2048, 4096, 4096])
  expect([16, 32].map(size => roomy(size * GB))).toEqual([false, true])
})

it('knows a network drive from the table of mounts', () => {
  const mac = mountsIn(['/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)', '/dev/disk3s5 on /System/Volumes/Data (apfs, local, journaled)',
    '//me@server/home on /Volumes/my home (smbfs, nodev, nosuid)', 'server:/export on /Users/of/all (nfs)'].join('\n'), 'darwin')
  expect(remoteKind('/Volumes/my home/.local/share', mac)).toBe('smbfs')
  expect(remoteKind('/Users/of/all/me', mac)).toBe('nfs')
  expect(remoteKind('/Users/of/alleys', mac)).toBeUndefined()
  expect(remoteKind('/System/Volumes/Data/Users/me', mac)).toBeUndefined()
  const linux = mountsIn(['/dev/sda1 / ext4 rw 0 0', 'server:/home /home nfs4 rw,vers=4.2 0 0', '/dev/sdb1 /home/me/disk ext4 rw 0 0', 'me@host: /mnt/a\\040b fuse.sshfs rw 0 0', 'C:\\134 /mnt/c 9p rw 0 0'].join('\n'), 'linux')
  expect(remoteKind('/home/me/.local/share', linux)).toBe('nfs4')
  expect(remoteKind('/home/me/disk/share', linux)).toBeUndefined()
  expect(remoteKind('/mnt/a b', linux)).toBe('fuse.sshfs')
  expect(remoteKind('/mnt/c/Users/me', linux)).toBe('9p')
  expect(remoteKind('/root', linux)).toBeUndefined()
})
