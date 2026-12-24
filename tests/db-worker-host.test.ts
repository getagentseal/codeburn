// The resident server starts the worker, tries again after an end, and gives up after three deaths.
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const at = vi.hoisted(() => ({ file: '' }))
vi.mock('../src/db/home.js', async original => ({ ...await original<object>(), databasePath: () => at.file }))
vi.mock('../src/config.js', async original => ({ ...await original<object>(), readConfig: async () => ({}) }))
import { DB_TABLES } from '../src/db-schema.js'
import { DB_APPLICATION_ID, DB_VERSION } from '../src/db/connection.js'
import { workerHost, type WorkerHost } from '../src/db/host.js'
import { noteWorker, workerGivenUp } from '../src/db/switch.js'
import { emptyCache, saveCache } from '../src/session-cache.js'
import { wait } from './db-resident.js'

/** Short looks, so that an hour of waiting is over in seconds. */
const LOOK = 40
let home: string
let program: string
let host: WorkerHost | undefined
const starts = () => existsSync(program + '.starts') ? readFileSync(program + '.starts', 'utf8').trim().split('\n').map(Number) : []
/** A worker that ends as it is told: a number, or a signal it gives itself. */
function stand(end: string) { writeFileSync(program + '.end', end) }
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'codeburn-host-'))
  at.file = join(home, 'usage.sqlite')
  program = join(home, 'program.mjs')
  vi.stubEnv('CODEBURN_CACHE_DIR', join(home, 'cache'))
  writeFileSync(program, `import { appendFileSync, readFileSync } from 'node:fs'
appendFileSync(process.argv[1] + '.pid', String(process.pid))
appendFileSync(process.argv[1] + '.starts', Date.now() + '\\n')
appendFileSync(process.argv[1] + '.args', JSON.stringify([process.argv.slice(2), process.execArgv.at(-1)]) + '\\n')
const end = readFileSync(process.argv[1] + '.end', 'utf8')
if (end === 'stay') process.once('disconnect', () => { appendFileSync(process.argv[1] + '.left', 'x'); process.exit() })
else if (/^\\d+$/.test(end)) process.exit(Number(end))
else process.kill(process.pid, end)
`)
})
afterEach(() => {
  host?.end()
  host = undefined
  vi.unstubAllEnvs()
  rmSync(home, { recursive: true, force: true, maxRetries: 3 })
})
/** The time of the file says when the worker looked. */
function note(looked: boolean, waiting = {}, more = {}) {
  const [file, time] = [at.file + '.worker.json', new Date(looked ? Date.now() : 0)]
  writeFileSync(file + '.new', JSON.stringify({ pid: process.pid, waiting, ...more }))
  utimesSync(file + '.new', time, time)
  renameSync(file + '.new', file)
}
/** All logs were read into it. */
const cached = () => saveCache({ ...emptyCache(), complete: true })
const nothing = async () => {}

it('starts no worker before it is told to, then one with its own limit of memory', async () => {
  stand('stay')
  host = workerHost(program, LOOK)
  await wait(300)
  expect(starts()).toEqual([])
  let rooms = 0
  host.begin(async () => { rooms++; expect(starts()).toEqual([]) })
  host.begin(nothing)
  await expect.poll(() => starts().length, { timeout: 5000 }).toBe(1)
  await wait(400)
  expect(starts()).toHaveLength(1)
  expect(rooms).toBe(1)
  expect(JSON.parse(readFileSync(program + '.args', 'utf8'))).toEqual([['db', 'watch'], '--max-old-space-size=2048'])
  host.end()
  await expect.poll(() => existsSync(program + '.left'), { timeout: 5000 }).toBe(true)
})

it('starts the worker of a filled database at once, and says when it has looked at the logs', async () => {
  stand('stay')
  const early = async (limitMs: number) => { const before = performance.now(); await host!.early(limitMs); return performance.now() - before }
  const db = new DatabaseSync(at.file)
  db.exec(`${DB_TABLES}; PRAGMA application_id = ${DB_APPLICATION_ID}; PRAGMA user_version = ${DB_VERSION}`)
  const state = (key: string, value: string) => db.prepare('INSERT OR REPLACE INTO state(key, value) VALUES (?, ?)').run(key, value)
  try {
    await cached()
    host = workerHost(program, LOOK)
    // One that is empty, and one of a CodeBurn that counts in another way, take a full pass. The first question does not wait for it.
    expect(await early(5000)).toBeLessThan(2000)
    state('snapshot:counts', '{}')
    state('snapshot:under', '{"version":"of another CodeBurn"}')
    expect(await early(5000)).toBeLessThan(2000)
    expect(starts()).toEqual([])

    db.exec("DELETE FROM state WHERE key = 'snapshot:under'")
    let done = false
    const ready = host.early(20_000).then(() => { done = true })
    await expect.poll(() => starts().length, { timeout: 5000 }).toBe(1)
    note(false)
    await wait(300)
    note(true, { '*': 1 })
    await wait(300)
    expect(done).toBe(false)
    note(true)
    await ready
    // No second one beside it, and no waiting for one that has looked. One that takes too long is not waited for.
    host.begin(nothing)
    expect(await early(5000)).toBeLessThan(2000)
    note(false)
    expect(await early(300)).toBeLessThan(2000)
    expect(starts()).toHaveLength(1)
  } finally {
    db.close()
  }
}, 40_000)

it('starts the worker of a first fill at once when no log was read before, and says while it fills', async () => {
  stand('stay')
  host = workerHost(program, LOOK)
  expect(host.fills()).toBe(false)
  const before = performance.now()
  await host.early(20_000)
  expect(performance.now() - before).toBeLessThan(2000)
  await expect.poll(() => starts().length, { timeout: 5000 }).toBe(1)
  expect(host.fills()).toBe(true)
  const pid = Number(readFileSync(program + '.pid', 'utf8'))
  note(false, { '*': 1 }, { pid, pass: true })
  expect(host.fills()).toBe(true)
  // It failed, or had no space: then the logs answer, until it tries again.
  note(false, { '*': 1 }, { pid })
  expect(host.fills()).toBe(false)
  note(false, { '*': 1 }, { pid, pass: true })
  expect(host.fills()).toBe(true)
  const db = new DatabaseSync(at.file)
  db.exec(`${DB_TABLES}; PRAGMA application_id = ${DB_APPLICATION_ID}; PRAGMA user_version = ${DB_VERSION}; INSERT INTO state(key, value) VALUES ('snapshot:counts', '{}')`)
  db.close()
  // Filled, and not looked at the logs since.
  note(false, { '*': 1 }, { pid })
  expect(host.fills()).toBe(true)
  note(true, {}, { pid })
  expect(host.fills()).toBe(false)
  note(false, { '*': 1 }, { pid, pass: true })
  expect(host.fills()).toBe(false)
}, 40_000)

it('waits for the first fill of another program, and for none that only writes down what was read before', async () => {
  stand('stay')
  note(false, { '*': 1 }, { pass: true })
  host = workerHost(program, LOOK)
  await host.early(20_000)
  expect([host.fills(), starts()]).toEqual([true, []])
  host.end()
  expect(host.fills()).toBe(false)
  await cached()
  host = workerHost(program, LOOK)
  await host.early(0)
  expect([host.fills(), starts()]).toEqual([false, []])
}, 40_000)

it.each(['1', 'SIGKILL'])('gives up after three deaths in a row (%s), also in the next program, until it is told to try again', async end => {
  stand(end)
  host = workerHost(program, LOOK)
  host.begin(nothing)
  await expect.poll(() => starts().length, { timeout: 15_000 }).toBe(3)
  await expect.poll(workerGivenUp).toBe(true)
  const [a, b, c] = starts() as [number, number, number]
  // Half a minute, then a minute, in looks.
  expect(b - a).toBeGreaterThanOrEqual(5 * LOOK)
  expect(c - b).toBeGreaterThanOrEqual(11 * LOOK)
  await wait(30 * LOOK)
  host.end()
  for (let more = 0; more < 2; more++) {
    host = workerHost(program, LOOK)
    host.begin(nothing)
    await wait(10 * LOOK)
    host.end()
  }
  expect(starts()).toHaveLength(3)
  // Another build starts fresh.
  const health = at.file + '.health.json'
  const { version, ...rest } = JSON.parse(readFileSync(health, 'utf8'))
  writeFileSync(health, JSON.stringify({ version: version + '-next', ...rest }))
  expect(workerGivenUp()).toBe(false)
  writeFileSync(health, JSON.stringify({ version, ...rest }))
  expect(workerGivenUp()).toBe(true)
  noteWorker('worked')
  stand('stay')
  host = workerHost(program, LOOK)
  host.begin(nothing)
  await expect.poll(() => starts().length, { timeout: 5000 }).toBe(4)
}, 30_000)

it('counts none of the other ends as a death, waits longer each time, and leaves a file alone that is not its own', async () => {
  stand('77')
  host = workerHost(program, LOOK)
  host.begin(nothing)
  await expect.poll(() => starts().length, { timeout: 15_000 }).toBe(3)
  const [a, b, c] = starts() as [number, number, number]
  expect(b - a).toBeGreaterThanOrEqual(11 * LOOK)
  expect(c - b).toBeGreaterThanOrEqual(23 * LOOK)
  expect(existsSync(at.file + '.health.json')).toBe(false)
  host.end()

  rmSync(program + '.starts')
  stand('75')
  host = workerHost(program, LOOK)
  host.begin(nothing)
  await expect.poll(() => starts().length, { timeout: 5000 }).toBeGreaterThanOrEqual(3)
  host.end()
  await wait(5 * LOOK)

  rmSync(program + '.starts')
  stand('0')
  host = workerHost(program, LOOK)
  host.begin(nothing)
  await wait(40 * LOOK)
  expect(starts()).toHaveLength(1)
  expect(existsSync(at.file + '.health.json')).toBe(false)
}, 30_000)

it('starts nothing beside a worker of another program, and takes over once that one is gone', async () => {
  stand('stay')
  const note = at.file + '.worker.json'
  writeFileSync(note, JSON.stringify({ pid: process.pid, waiting: {} }))
  host = workerHost(program, LOOK)
  host.begin(nothing)
  await wait(20 * LOOK)
  expect(starts()).toEqual([])
  rmSync(note)
  await expect.poll(() => starts().length, { timeout: 3000 }).toBe(1)
})

it('asks the worker of an older CodeBurn for its place when it counts in another way, and no other', async () => {
  stand('stay')
  const [note, asks] = [at.file + '.worker.json', at.file + '.worker.newer']
  const { version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  const db = new DatabaseSync(at.file)
  db.exec(`${DB_TABLES}; PRAGMA application_id = ${DB_APPLICATION_ID}; PRAGMA user_version = ${DB_VERSION}`)
  const made = (under: string) => db.prepare("INSERT OR REPLACE INTO state(key, value) VALUES ('snapshot:under', ?)").run(under)
  made('{"version":"of another CodeBurn"}')
  host = workerHost(program, LOOK)
  for (const other of [undefined, version, version.replace(/^\d+/, '99'), version + '-rc.1']) {
    // The last one is older, and what it made is as this one would make it.
    if (other?.endsWith('-rc.1')) db.exec("DELETE FROM state WHERE key = 'snapshot:under'")
    writeFileSync(note, JSON.stringify({ pid: process.pid, version: other, waiting: {} }))
    host.begin(nothing)
    await wait(10 * LOOK)
    expect([existsSync(asks), starts()]).toEqual([false, []])
  }
  made('{"version":"of another CodeBurn"}')
  await expect.poll(() => existsSync(asks) && readFileSync(asks, 'utf8'), { timeout: 3000 }).toBe(version)
  expect(starts()).toEqual([])
  db.close()
  rmSync(note)
  await expect.poll(() => starts().length, { timeout: 3000 }).toBe(1)
})

it('starts none when its own program file is gone', async () => {
  stand('stay')
  host = workerHost(program + '.gone', LOOK)
  host.begin(nothing)
  await wait(10 * LOOK)
  expect(starts()).toEqual([])
  expect(existsSync(at.file + '.health.json')).toBe(false)
})
