// An update that starts before midnight and ends after it, as a real install runs it: commands of their own, no
// CODEBURN_DB_PATH, an empty home. A made-up clock jumps over midnight in the middle of the update.
import { spawnSync } from 'node:child_process'
import { appendFileSync, chmodSync, cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { databaseHome } from '../src/db/home.js'
import { jsonl, write } from './fixtures/served/index.js'

let home: string
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'db-midnight-')) })
afterEach(() => rmSync(home, { recursive: true, force: true, maxRetries: 3 }))

// JUMP_IN: the function whose first call finds the clock after midnight.
const CLOCK = `
const RealDate = Date
let shift = RealDate.parse(process.env.TEST_CLOCK) - RealDate.now()
const jump = process.env.TEST_JUMP
let jumped = !jump
function now() {
  if (!jumped) {
    const limit = Error.stackTraceLimit
    Error.stackTraceLimit = 60
    const stack = new Error().stack
    Error.stackTraceLimit = limit
    if (new RegExp(process.env.TEST_JUMP_IN).test(stack)) { jumped = true; shift = RealDate.parse(jump) - RealDate.now(); process.stderr.write('jumped over midnight\\n') }
  }
  return RealDate.now() + shift
}
globalThis.Date = class Date extends RealDate {
  constructor(...args) { if (args.length) super(...args); else super(now()) }
  static now() { return now() }
}
`
type Jump = { to: string; in: string }
function cli(clock: string, jump: Jump | undefined, cache: string, ...args: string[]) {
  writeFileSync(join(home, 'clock.mjs'), CLOCK)
  const result = spawnSync(process.execPath, ['--import', 'tsx', '--import', join(home, 'clock.mjs'), 'src/cli.ts', ...args], {
    cwd: process.cwd(), encoding: 'utf8', timeout: 120_000,
    env: {
      PATH: process.env.PATH ?? '', TMPDIR: process.env.TMPDIR ?? '', HOME: home, USERPROFILE: home, TZ: 'UTC', CODEBURN_CACHE_DIR: join(home, cache),
      CODEBURN_PRICING_SNAPSHOT_ONLY: '1', CODEBURN_CURSOR_SYNC: '0', CODEBURN_TELEMETRY: '0', CODEBURN_FX_NO_FETCH: '1',
      TEST_CLOCK: clock, ...jump ? { TEST_JUMP: jump.to, TEST_JUMP_IN: jump.in } : {},
    },
  })
  expect(result.status, result.stderr.slice(-2000)).toBe(0)
  if (jump) expect(result.stderr).toContain('jumped')
  return JSON.parse(result.stdout)
}
const path = () => join(home, '.claude', 'projects', '-work-app', 's1.jsonl')
const ask = (at: string) => ({ type: 'user', sessionId: 's1', cwd: '/work/app', timestamp: at, message: { role: 'user', content: 'fix it' } })
const reply = (id: string, at: string) => ({ type: 'assistant', sessionId: 's1', cwd: '/work/app', timestamp: at, message: {
  id, type: 'message', role: 'assistant', model: 'claude-sonnet-4-5', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 1000, output_tokens: 200 } } })
const update = (clock: string, jump?: Jump) => cli(clock, jump, 'cache-db', 'db', 'refresh')

/** The days of the chart and the calls of the week, from the database and from the logs. Read with no cache: one that
 * has yesterday already does not take in a line of it that comes later. */
function bothWays(clock: string) {
  const menubar = ['status', '--format', 'menubar-json', '--no-optimize', '--no-timeline', '--period', 'week']
  return [cli(clock, undefined, 'cache-db', 'db', 'preview', ...menubar), cli(clock, undefined, `cache-${clock.slice(11, 16).replace(':', '')}`, ...menubar)].map(({ history, current }) => ({
    calls: current.calls, days: history.daily.filter((day: { calls: number }) => day.calls).map((day: { date: string; calls: number; cost: number }) => [day.date, day.calls, Number(day.cost.toFixed(9))]),
  }))
}
const before = () => write(path(), jsonl(ask('2026-12-18T10:00:00.000Z'), reply('m0', '2026-12-18T10:01:00.000Z'),
  ask('2026-12-20T10:00:00.000Z'), reply('m1', '2026-12-20T10:01:00.000Z'), reply('m2', '2026-12-20T10:02:00.000Z')))

const yesterday = (days: Array<[string, number, number]>) => days.find(([day]) => day === '2026-12-20')?.[1]

/** The clock is over midnight now: nothing new, then a line written while the last update was reading, then a new call. */
function afterwards(calls: number) {
  const shows = (clock: string, yesterdays: number) => {
    update(clock)
    const [database, logs] = bothWays(clock.replace('00Z', '10Z'))
    expect(database, clock).toEqual(logs)
    expect(yesterday(database!.days), clock).toBe(yesterdays)
    expect(update(clock.replace('00Z', '20Z')).pass, clock).toBe('none')
  }
  shows('2026-12-21T00:01:00Z', calls)
  appendFileSync(path(), jsonl(reply('late', '2026-12-20T23:59:55.000Z')))
  shows('2026-12-21T00:03:00Z', calls + 1)
  appendFileSync(path(), jsonl(ask('2026-12-21T09:00:00.000Z'), reply('new', '2026-12-21T09:01:00.000Z')))
  shows('2026-12-21T09:02:00Z', calls + 1)
}

it.each([
  ['before the history is made', 'ensureCacheHydrated'],
  ['after the history is made', 'publishSnapshot|certify'],
])('shows yesterday although midnight came during the update, %s', (_, within) => {
  before()
  update('2026-12-20T23:59:50Z', { to: '2026-12-21T00:00:10Z', in: within })
  afterwards(2)
}, 120_000)

it('shows yesterday although midnight came while one log was read', () => {
  before()
  update('2026-12-20T23:58:00Z')
  appendFileSync(path(), jsonl(reply('m3', '2026-12-20T23:59:40.000Z')))
  expect(update('2026-12-20T23:59:50Z', { to: '2026-12-21T00:00:10Z', in: 'db/file-pass' }).pass).toBe('files')
  afterwards(3)
}, 120_000)

// In the home of a real install, which the updates above filled too.
const stored = () => databaseHome(process.platform, {}, home)
/** Everything the update keeps, set aside and put back. */
const swap = (from: string, to: string) => {
  for (const [at, name] of [[join(home, 'cache-db'), 'cache'], [dirname(stored()), 'data']] as const) {
    const aside = join(home, 'evening', name)
    rmSync(to === 'aside' ? aside : at, { recursive: true, force: true })
    cpSync(from === 'aside' ? aside : at, to === 'aside' ? aside : at, { recursive: true })
  }
}

/** What the reports say of every day up to yesterday, and what an update that reads every log writes. */
const saved = () => {
  const db = new DatabaseSync(stored(), { readOnly: true })
  try {
    return Object.fromEntries(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name GLOB 'saved_*' ORDER BY name").all().map(({ name }) => {
      const columns = db.prepare('SELECT name FROM pragma_table_info(?)').all(String(name)).map(row => String(row['name'])).filter(column => column !== 'saved_at')
      return [String(name), db.prepare(`SELECT ${columns.join(', ')} FROM ${name} ORDER BY ${columns.join(', ')}`).all().map(row => JSON.stringify(row))]
    }))
  } finally { db.close() }
}

it.each([
  ['nothing else', 1, () => {}, 'files'],
  ['a line written in the night', 1, () => appendFileSync(path(), jsonl(reply('late', '2026-12-20T23:59:55.000Z'))), 'files'],
  ['a turn that goes on over midnight', 1, () => appendFileSync(path(), jsonl(ask('2026-12-20T23:59:50.000Z'), reply('m3', '2026-12-20T23:59:58.000Z'), reply('m4', '2026-12-21T00:00:20.000Z'))), 'files'],
  ['a log that is gone', 1, () => rmSync(path()), 'all'],
  ['a machine that slept for a month', 31, () => {}, 'all'],
  ['a log emptied in the night', 1, () => write(path(), ''), 'all'],
  ['a session kept since the evening without its log', 1, () => {}, 'files', () => rmSync(path())],
  ['a session kept since the evening because its log is empty', 1, () => {}, 'files', () => write(path(), '')],
  ['a session kept since the evening because its log grew and is locked', 1, () => {}, 'files', () => { appendFileSync(path(), jsonl(reply('m3', '2026-12-20T22:59:00.000Z'))); chmodSync(path(), 0) }],
  ['a kept session whose log is back in the night', 1, () => before(), 'all', () => write(path(), 'nonsense\n')],
] as Array<[string, number, () => void, string, (() => void)?]>)('takes a new day from the rows, with %s, as from every log', (_, days, happens, pass, evening) => {
  before()
  write(path().replace('s1', 's2'), jsonl({ ...ask('2026-12-19T10:00:00.000Z'), sessionId: 's2' }, { ...reply('n1', '2026-12-19T10:01:00.000Z'), sessionId: 's2' }, { ...reply('n2', '2026-12-20T10:01:00.000Z'), sessionId: 's2' }))
  if (evening) {
    update('2026-12-20T22:00:00Z')
    evening()
  }
  update('2026-12-20T23:59:00Z')
  swap('place', 'aside')
  happens()
  const night = new Date(Date.parse('2026-12-20T08:00:00Z') + days * 86_400_000).toISOString()
  const result = update(night)
  expect(result.pass, JSON.stringify(result)).toBe(pass)
  expect(result.why).toContain('a new day')
  const fromRows = saved()
  // Whatever happened to its log, a session that was counted still is.
  if (evening) expect(count()).toBe(5)
  expect(fromRows['saved_days']!.length).toBeGreaterThan(1)

  swap('aside', 'place')
  const db = new DatabaseSync(stored())
  db.prepare("DELETE FROM state WHERE key = 'snapshot:day'").run()
  db.close()
  expect(update(night).pass).toBe('all')
  expect(fromRows).toEqual(saved())
  if (evening) expect(count()).toBe(5)
}, 120_000)
const count = () => {
  const db = new DatabaseSync(stored(), { readOnly: true })
  try { return db.prepare('SELECT count(*) AS n FROM calls WHERE counted = 1').get()!['n'] } finally { db.close() }
}
