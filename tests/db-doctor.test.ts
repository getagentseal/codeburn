// The database part of `codeburn doctor`: every count of the plan, in plain words, and not a byte of the file changed by asking.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DATABASE_STATES } from '../app/electron/telemetry.js'
import pkg from '../package.json' with { type: 'json' }
import { count, flushCounts, readCounts } from '../src/db/counts.js'
import { ROUTE_REASONS } from '../src/db/route-reasons.js'
import { STATES, type DatabaseReport } from '../src/db/standing.js'
import { noteWorker } from '../src/db/switch.js'
import { CACHE_SCHEMA_VERSION } from '../src/models.js'
import { claude, world } from './db-route-world.js'
import { write } from './fixtures/served/index.js'

let w: ReturnType<typeof world>
beforeEach(() => { w = world() })
afterEach(async () => { vi.unstubAllEnvs(); await w.end() })

function doctor(env: Record<string, string>, ...args: string[]): string {
  const { status, stdout, stderr } = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'doctor', '--no-color', ...args], { env: { ...w.env, ...env }, encoding: 'utf8' })
  expect(status, stderr).toBe(0)
  return stdout
}
const report = (env: Record<string, string> = {}): DatabaseReport => JSON.parse(doctor(env, '--json')).database
const changed = (sql: string) => { const db = new DatabaseSync(w.file); db.exec(sql); db.close() }
const hour = (n: number) => `2026-09-21T0${n}:00:00.000Z`
/** The database and every file beside it. A reader of SQLite can leave an empty -wal. */
const files = () => Object.fromEntries(readdirSync(dirname(w.file)).filter(name => !name.endsWith('-shm') && !(name.endsWith('-wal') && !statSync(join(dirname(w.file), name)).size)).sort()
  .map(name => [name, createHash('sha1').update(readFileSync(join(dirname(w.file), name))).digest('hex')]))

it('says nothing of a database that is not used at all', () => {
  const off = { CODEBURN_DB: 'off' }
  expect(JSON.parse(doctor(off, '--json')).database).toBeUndefined()
  expect(doctor(off)).not.toContain('Usage database')
  // Asked for one tool, it stays with that tool.
  expect(JSON.parse(doctor({}, '--json', '--provider', 'claude')).database).toBeUndefined()
}, 60_000)

it('counts a session as kept when it has a call from a log that is gone, also when another log or a copy is still there', () => {
  const [first, second] = [{ id: 'one', at: hour(1) }, { id: 'two', at: hour(2), model: 'claude-opus-4-6' }]
  claude(w.home, 'alone', [first])
  // Its log is copied into the folder of another session.
  claude(w.home, 'copied', [{ ...second, id: 'c1' }])
  claude(w.home, 'copier', [{ ...second, id: 'c1' }, { ...second, id: 'c2', at: hour(3) }], '/work/lib')
  // Two logs of one session.
  claude(w.home, 'parts', [{ ...first, id: 'p1', at: hour(4) }])
  claude(w.home, 'parts', [{ ...first, id: 'p2', at: hour(5) }], '/work/lib')
  claude(w.home, 'whole', [{ ...first, id: 'w1', at: hour(6) }])
  w.refresh()
  const before = report()
  expect(before).toMatchObject({ state: 'ready', kept: 0, owner: pkg.version, file: w.file })
  for (const session of ['alone', 'copied', 'parts']) rmSync(join(w.home, '.claude', 'projects', '-work-app', session + '.jsonl'))
  w.refresh()
  const after = report()
  expect([after.sessions! >= before.sessions!, after.kept]).toEqual([true, 3])
  expect(doctor({})).toMatch(new RegExp(`Sessions +${after.sessions} sessions\\. 3 of them hold usage from a log that is gone`))
}, 90_000)

it('gives each state its word, and changes nothing by asking', () => {
  expect(report()).toMatchObject({ state: 'missing', bytes: null, sessions: null, kept: null, owner: null, updated: null, running: false })
  expect(existsSync(dirname(w.file))).toBe(false)
  claude(w.home, 's', [{ id: 'a', at: hour(1) }])
  w.refresh()
  const before = files()
  const ready = report()
  expect(ready).toMatchObject({ state: 'ready', sessions: 1, kept: 0, running: false, setAside: [] })
  expect(ready.bytes).toBe(statSync(w.file).size + (statSync(w.file + '-wal', { throwIfNoEntry: false })?.size ?? 0))
  w.note()
  expect(report().running).toBe(true)
  rmSync(w.file + '.worker.json')
  expect(report({ CODEBURN_DB: 'off' })?.state ?? 'off').toBe('off')
  w.config({ usageDatabase: false })
  expect(report().state).toBe('off')
  rmSync(join(w.home, '.config', 'codeburn', 'config.json'))
  write(w.file + '.health.json', JSON.stringify({ version: pkg.version, deaths: 3 }))
  expect(report()).toMatchObject({ state: 'stopped', deathsInARow: 3 })
  rmSync(w.file + '.health.json')
  // Prices, a time zone or a day that are other ones now.
  expect(report({ TZ: 'Asia/Tokyo' }).state).toBe('behind')
  expect(files()).toEqual(before)
  // Another setting, or sums of another version: every screen reads the logs until the worker has taken it in.
  w.config({ currency: { code: 'EUR' } })
  expect(report().state).toBe('behind')
  rmSync(join(w.home, '.config', 'codeburn', 'config.json'))
  changed("UPDATE state SET value = 'x' || value WHERE key = 'store:stamp'")
  expect(report().state).toBe('behind')
  changed("UPDATE state SET value = substr(value, 2) WHERE key = 'store:stamp'")
  expect(report().state).toBe('ready')
  changed("UPDATE state SET value = '2026-09-21' WHERE key = 'snapshot:day'")
  expect(report().state).toBe('behind')
  changed("DELETE FROM state WHERE key = 'snapshot:ready'")
  expect(report().state).toBe('filling')
  changed("UPDATE state SET value = '99.0.0' WHERE key = 'app:version'")
  const newer = report()
  expect(newer).toMatchObject({ state: 'newer', sessions: null })
  for (const end of ['-wal', '-shm', '']) rmSync(w.file + end, { force: true })
  write(w.file, 'no database at all, but long enough to be looked at '.repeat(20))
  expect(report().state).toBe('closed')
}, 120_000)

it('counts the answers of the server by where they came from, and every reason has a word of the list', async () => {
  claude(w.home, 's', [{ id: 'a', at: hour(1) }])
  w.refresh()
  const server = w.server({ CODEBURN_DB_CHECK: 'off' })
  const week = ['models', '--format', 'json', '--min-cost', '0', '--period', 'week']
  w.note()
  for (let i = 0; i < 3; i++) expect((await server.ask(week)).source).toBe('database')
  expect((await server.ask([...week, '--project', 'app'])).reason).toBe('filter')
  w.note({ claude: 20_000 })
  for (let i = 0; i < 2; i++) expect((await server.ask(week)).reason).toBe('waiting')
  // A screen that never asks the database is not one of its answers, and switched off is no failure.
  expect((await server.ask(['sessions', '--format', 'json', '--period', 'week', '--by-pr'])).source).toBe('logs')
  w.config({ usageDatabase: false })
  expect((await server.ask(week)).reason).toBe('off')
  w.config({})
  await server.close()
  const { answers, reasons, since, checkOn } = report()
  expect({ answers, reasons, checkOn }).toEqual({ answers: { database: 3, logs: 3 }, reasons: { filter: 1, waiting: 2 }, checkOn: false })
  expect(Date.parse(since!)).not.toBeNaN()
  for (const reason of Object.keys(reasons)) expect(ROUTE_REASONS).toContain(reason)
  expect(doctor({})).toMatch(/Answers +3 from the database, 3 from the logs \(waiting 2, filter 1\)/)
}, 90_000)

it('counts a new time zone and new prices as what they are, and a new log as neither', () => {
  claude(w.home, 's', [{ id: 'a', at: hour(1) }])
  const once = (env: Record<string, string> = {}) => {
    const { status, stderr } = spawnSync(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'db', 'watch', '--once'], { env: { ...w.env, ...env }, encoding: 'utf8' })
    expect(status, stderr).toBe(0)
    return report(env).rebuilds
  }
  expect(once()).toEqual({ price: 0, zone: 0, settings: 0, version: 0 })
  claude(w.home, 't', [{ id: 'b', at: hour(2), model: 'claude-opus-4-6' }])
  expect(once()).toEqual({ price: 0, zone: 0, settings: 0, version: 0 })
  const tokyo = { TZ: 'Asia/Tokyo' }
  expect(once(tokyo)).toEqual({ price: 0, zone: 1, settings: 0, version: 0 })
  write(join(w.home, 'cache', 'litellm-pricing.json'), JSON.stringify({ version: CACHE_SCHEMA_VERSION, timestamp: Date.now(), data: {
    'claude-sonnet-4-5': { inputCostPerToken: 1, outputCostPerToken: 2, cacheWriteCostPerToken: 3, cacheReadCostPerToken: 4, webSearchCostPerRequest: 5, fastMultiplier: 1 } } }))
  expect(once(tokyo)).toEqual({ price: 1, zone: 1, settings: 0, version: 0 })
  expect(once(tokyo)).toEqual({ price: 1, zone: 1, settings: 0, version: 0 })
}, 120_000)

it('counts deaths and stops of the worker, and lists a file that was set aside', () => {
  vi.stubEnv('CODEBURN_DB_PATH', w.file)
  for (let i = 0; i < 4; i++) noteWorker('died')
  noteWorker('worked')
  noteWorker('died')
  const aside = w.file + '.damaged-2026-12-23T08-00-00-000Z'
  write(aside, 'x'.repeat(3000))
  write(aside + '-wal', 'y'.repeat(1000))
  const { worker, deathsInARow, setAside } = report()
  expect({ worker, deathsInARow, setAside }).toEqual({ worker: { deaths: 5, stops: 1 }, deathsInARow: 1, setAside: [{ file: aside, bytes: 4000 }] })
  expect(doctor({})).toContain(`${aside} (4 KB). It could not be used any more and is not deleted`)
}, 60_000)

it('counts for each build, and for several programs into one file', () => {
  vi.stubEnv('CODEBURN_DB_PATH', w.file)
  // Nothing is made for a count alone.
  count('database')
  flushCounts()
  expect(existsSync(dirname(w.file))).toBe(false)
  write(w.file + '.counts.json', JSON.stringify({ '0.0.1': { since: '2026-01-01T00:00:00.000Z', counts: { database: 7, 'check.compared': 6, 'check.different': 2 } } }))
  // Another program writes at this moment. What was counted waits.
  write(w.file + '.counts.json.lock', '')
  flushCounts()
  expect(readCounts()[pkg.version]).toBeUndefined()
  rmSync(w.file + '.counts.json.lock')
  count('database', 2)
  flushCounts()
  expect(readCounts()[pkg.version]!.counts).toEqual({ database: 3 })
  const { answers, earlierBuilds } = report()
  expect(answers).toEqual({ database: 3, logs: 0 })
  expect(earlierBuilds['0.0.1']).toMatchObject({ answers: { database: 7, logs: 0 }, check: { compared: 6, different: 2 } })
  expect(readdirSync(dirname(w.file))).toEqual(['usage.sqlite.counts.json'])
}, 60_000)

it('has a sentence for every state, and the daily report of the app knows its word', () => {
  for (const word of Object.keys(STATES)) expect(DATABASE_STATES).toContain(word)
  for (const text of Object.values(STATES)) expect(text).toMatch(/^[a-z][^—]+$/)
})
