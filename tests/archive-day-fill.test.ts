import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { appendFileSync, existsSync, mkdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { buildArchive } from '../src/archive/build.js'
import { archivePath, openWriter, readSnapshot } from '../src/archive/database.js'
import { sumMarkedDays, summedStatusDays } from '../src/archive/day-sums.js'
import { mergeStatusDays, type StatusDay } from '../src/archive/status-days.js'
import { readStatusDays } from '../src/archive/status-facts.js'
import { toDateString } from '../src/daily-cache.js'
import { loadPricing } from '../src/models.js'
import { sameNumber } from '../src/payload-equality.js'
import { archiveFixture, at, jsonl, prompt, reply } from './fixtures/archive.js'
import { alignNumbers, rounded } from './helpers/menubar-equality.js'

const file = archiveFixture()
const DAYS = 40
const EVERY = ['', '9999-12-31'] as const

beforeEach(() => {
  vi.stubEnv('CODEBURN_PRICING_SNAPSHOT_ONLY', '1')
  vi.stubEnv('CODEBURN_CURSOR_SYNC', '0')
})

const children: ChildProcess[] = []
afterEach(() => {
  for (const child of children.splice(0)) if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
})

/// One session worked in every day for 40 days, still open today, beside two short ones on a few of its days.
function logs() {
  const turns = []
  for (let daysAgo = DAYS; daysAgo >= 1; daysAgo--) turns.push(prompt(`l${daysAgo}`, at(daysAgo, 9)), reply(`l${daysAgo}r`, 20 + daysAgo, at(daysAgo, 9, 1)))
  writeFileSync(file('long'), jsonl(...turns))
  writeFileSync(file('b'), jsonl(prompt('b1', at(20, 11)), reply('b1r', 10, at(20, 11, 1)), prompt('b2', at(2, 11)), reply('b2r', 12, at(2, 11, 1))))
  const other = join(process.env.CLAUDE_CONFIG_DIR!, 'projects', 'other')
  mkdirSync(other, { recursive: true })
  const c = join(other, 'c.jsonl')
  writeFileSync(c, jsonl(prompt('c1', at(30, 12)), reply('c1r', 15, at(30, 12, 1)), prompt('c2', at(5, 8)), reply('c2r', 5, at(5, 8, 1))))
  for (const [path, daysAgo] of [[file('long'), 1], [file('b'), 2], [c, 5]] as const) utimesSync(path, new Date(at(daysAgo, 12)), new Date(at(daysAgo, 12)))
}

const append = (index: number) => appendFileSync(file('long'), jsonl(prompt(`n${index}`, at(0, 0, 2 * index + 1)), reply(`n${index}r`, 30, at(0, 0, 2 * index + 2))))

function aligned(expected: unknown, actual: unknown): unknown {
  if (typeof expected === 'number' && typeof actual === 'number') return sameNumber(expected, actual) ? expected : actual
  if (Array.isArray(expected) && Array.isArray(actual)) return actual.map((inner, i) => aligned(expected[i], inner))
  if (expected && actual && typeof expected === 'object' && typeof actual === 'object') {
    return Object.fromEntries(Object.entries(actual).map(([key, inner]) => [key, aligned((expected as Record<string, unknown>)[key], inner)]))
  }
  return actual
}
const plain = (days: StatusDay[]) => JSON.parse(JSON.stringify(days)) as unknown
const ids = (db: DatabaseSync) => new Set(db.prepare("SELECT id FROM sources WHERE provider='claude' ORDER BY id").all().map(row => Number(row.id)))
const markedDates = (db: DatabaseSync) => Number(db.prepare('SELECT count(DISTINCT date) AS n FROM status_day_marks').get()!.n)

/// The day sums answer lifetime and the last 30 days as the rows do, and every unmarked day's sum is its recount.
function expectSumsRight(db: DatabaseSync) {
  const all = ids(db)
  const month = [toDateString(new Date(at(29, 12))), toDateString(new Date())] as const
  for (const [from, to] of [EVERY, month]) {
    const expected = plain(mergeStatusDays(readStatusDays(db, all, new Map(), from, to), from, to))
    expect(aligned(expected, plain(summedStatusDays(db, all, from, to)!)), `${from}..${to}`).toEqual(expected)
  }
  const marked = new Set(db.prepare('SELECT date FROM status_day_marks').all().map(row => String(row.date)))
  const sums = new Map(db.prepare('SELECT date, day FROM status_day_sums').all().map(row => [String(row.date), JSON.parse(String(row.day)) as StatusDay]))
  for (const day of readStatusDays(db, all, new Map(), ...EVERY)) {
    if (marked.has(day.date)) continue
    expect(aligned(plain([day]), plain([sums.get(day.date)!])), day.date).toEqual(plain([day]))
  }
}

it('an append to a long open session marks only the days its rows can change, and reads stay right with days left marked', async () => {
  await loadPricing()
  logs()
  expect((await buildArchive()).complete).toBe(true)
  readSnapshot(archivePath(), db => expect(markedDates(db)).toBe(0))
  // One day per commit: what an append leaves marked is what it marked.
  vi.stubEnv('CODEBURN_DAY_SUMS_BUDGET_MS', '0.001')
  const left: number[] = []
  for (let index = 0; index < 4; index++) {
    append(index)
    expect((await buildArchive()).complete).toBe(true)
    left.push(readSnapshot(archivePath(), markedDates))
    readSnapshot(archivePath(), expectSumsRight)
  }
  // Today, and the session's first day with calls (which takes its session when no day holds one).
  expect(Math.max(...left), `dates left marked after each append: ${left}`).toBeLessThanOrEqual(2)
  const { db } = openWriter(archivePath())
  sumMarkedDays(db, Infinity)
  db.exec('COMMIT')
  db.close()
  readSnapshot(archivePath(), db => {
    expect(markedDates(db)).toBe(0)
    expectSumsRight(db)
  })
})

// ---------------------------------------------------------------------------
// The writer, as serve starts it.

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

function traced(): Record<string, unknown>[] {
  const path = join(process.env.CODEBURN_CACHE_DIR!, 'logs', 'notebook-trace.jsonl')
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8').trim().split('\n').flatMap(line => { try { return [JSON.parse(line)] } catch { return [] } })
}

async function until<T>(what: string, check: () => T | undefined | false, ms = 60_000): Promise<T> {
  const deadline = Date.now() + ms
  for (;;) {
    const value = check()
    if (value) return value
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`)
    await sleep(50)
  }
}

async function answer(args: string[], env: Record<string, string>) {
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...args], { env: { ...process.env, ...env } })
  children.push(child)
  let out = ''
  let err = ''
  child.stdout.on('data', chunk => { out += chunk })
  child.stderr.on('data', chunk => { err += chunk })
  const [code] = await once(child, 'exit')
  expect(code, err).toBe(0)
  return JSON.parse(out) as Record<string, unknown>
}

const status = (period: string) => ['status', '--format', 'menubar-json', '--period', period, '--provider', 'all', '--no-timeline', '--no-optimize']
const withoutAsOf = ({ asOf: _asOf, ...rest }: Record<string, unknown>) => rest

it('a writer sums the days its commits left marked while it is idle, and lifetime and 30 days answer as a full recount', async () => {
  logs()
  const only = { CODEBURN_ARCHIVE: 'only', CODEBURN_TRACE: '1' }
  // Commits sum one day each, so what is left to sum is left to the idle writer.
  const writer = spawn(process.execPath, ['--import', 'tsx', 'src/cli.ts', 'serve', '--notebook-writer'], {
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    env: { ...process.env, ...only, CODEBURN_DAY_SUMS_BUDGET_MS: '0.001', CODEBURN_NOTEBOOK_WRITER_INTERVAL_MS: '1000', CODEBURN_NOTEBOOK_WRITER_BEAT_MS: '600000' },
  })
  children.push(writer)
  await until('the first writer step', () => traced().some(line => line.ev === 'writer.step' && line.pid === writer.pid))
  const curve: string[] = []
  const look = (label: string) => curve.push(`${label}:${readSnapshot(archivePath(), markedDates)}`)
  look('built')
  for (let index = 0; index < 5; index++) {
    const appended = Date.now()
    append(index)
    await until('a step after the append', () => traced().some(line => line.ev === 'writer.step' && line.committed === true && Date.parse(String(line.t)) > appended), 20_000)
    look(`append${index}`)
  }
  const idle = Date.now()
  await until(`every marked day summed (${curve.join(' ')})`, () => {
    const left = readSnapshot(archivePath(), markedDates)
    if (curve.at(-1) !== `idle:${left}`) curve.push(`idle:${left}`)
    return left === 0
  }, 30_000)
  expect(Date.now() - idle).toBeLessThan(15_000)
  readSnapshot(archivePath(), expectSumsRight)
  for (const period of ['30days', 'lifetime']) {
    const old = rounded(await answer(status(period), { CODEBURN_ARCHIVE: 'off', CODEBURN_CACHE_DIR: join(process.env.HOME!, `old-${period}`) }))
    const notebook = rounded(withoutAsOf(await answer(status(period), only)))
    expect(alignNumbers(old, notebook), period).toEqual(old)
  }
  writer.kill('SIGTERM')
  await once(writer, 'exit')
}, 180_000)
