import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { beforeEach, expect, it, vi } from 'vitest'
import { buildArchive } from '../src/archive/build.js'
import { compactArchive } from '../src/archive/compact.js'
import { archivePath, openSqlite, readSnapshot } from '../src/archive/database.js'
import { days } from '../src/archive/queries.js'
import { SCHEMA_VERSION } from '../src/archive/schema.js'
import { archiveReadiness } from '../src/archive/status.js'
import { verify } from '../src/archive/verify.js'
import { loadPricing } from '../src/models.js'
import { withArchiveRead } from '../src/parser.js'
import { readShadowStatus } from '../src/shadow/stats.js'
import { archiveFixture, cli } from './fixtures/archive.js'
import { schemaLogs } from './fixtures/archive-schemas/logs.js'
import { payloadPair, periods, shapes } from './helpers/menubar-equality.js'
import { configure, menubarArgs, startServe } from './helpers/serve-client.js'

const file = archiveFixture()
// The fixtures were built in UTC; their stored days are UTC days.
beforeEach(() => { vi.stubEnv('TZ', 'UTC') })

type Fixture = { version: number; commit: string; home: string; files: Record<string, string> }
const folder = join(import.meta.dirname, 'fixtures', 'archive-schemas')
const fixtures = readdirSync(folder).filter(name => name.endsWith('.json')).map(name => name.slice(0, -5))
  .sort((a, b) => parseInt(a.slice(1)) - parseInt(b.slice(1)) || a.localeCompare(b))
const load = (name: string) => JSON.parse(readFileSync(join(folder, name + '.json'), 'utf8')) as Fixture
// Mid-afternoon on the last day the logs reach, so every period holds some of them.
const NOW = Date.parse('2026-04-14T15:00:00Z')

/// Builds at that time too: a read answers only for the day the last build stepped to.
async function build() {
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] })
  try { return await buildArchive() } finally { vi.useRealTimers() }
}

function writeLogs(phase: 1 | 2 | 3) {
  const projects = join(dirname(file()), '..')
  for (const [path, text] of Object.entries(schemaLogs(phase))) {
    mkdirSync(dirname(join(projects, path)), { recursive: true })
    appendFileSync(join(projects, path), text)
  }
}

/// Puts the fixture's files where this home keeps its archive. Only the log
/// paths and their file identities change: the same logs now sit here.
function restore(fixture: Fixture) {
  const path = archivePath()
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  for (const [name, data] of Object.entries(fixture.files)) {
    writeFileSync(join(dirname(path), name), gunzipSync(Buffer.from(data, 'base64')), { mode: 0o600 })
  }
  const db = openSqlite(path, false)
  try {
    const update = db.prepare('UPDATE sources SET path=$path, cursor=$cursor WHERE id=$id')
    for (const row of db.prepare('SELECT id, path, cursor FROM sources').all()) {
      const moved = String(row.path).replace(fixture.home, process.env.HOME!)
      const info = statSync(moved)
      const cursor = JSON.parse(String(row.cursor)) as Record<string, unknown>
      cursor.inode = `${info.dev}:${info.ino}`
      if ('mtimeMs' in cursor) cursor.mtimeMs = info.mtimeMs
      update.run({ id: row.id, path: moved, cursor: JSON.stringify(cursor) })
    }
  } finally { db.close() }
}

const userVersion = () => {
  const db = openSqlite(archivePath(), true)
  try { return Number(db.prepare('PRAGMA user_version').get()!.user_version) } finally { db.close() }
}

/// Stored lines per log, and frames in use that start at the same offset twice.
function lines() {
  return readSnapshot(archivePath(), db => ({
    lines: Object.fromEntries(db.prepare(`SELECT s.path, sum(f.line_count) AS n FROM frames f JOIN sources s ON s.id=f.source_id
      WHERE f.superseded IN (0, 2) GROUP BY s.path`).all().map(row => [String(row.path).slice(process.env.HOME!.length), Number(row.n)])),
    duplicates: db.prepare(`SELECT count(*) AS n FROM (SELECT source_id, start FROM frames WHERE superseded IN (0, 2)
      GROUP BY source_id, start HAVING count(*) > 1)`).get()!.n,
  }))
}

function logLines() {
  const projects = join(dirname(file()), '..')
  return Object.fromEntries(readdirSync(projects, { recursive: true }).map(String).filter(name => name.endsWith('.jsonl'))
    .map(name => [join(projects, name).slice(process.env.HOME!.length), readFileSync(join(projects, name), 'utf8').split('\n').filter(Boolean).length]))
}

async function answers() {
  const result: Record<string, unknown> = {}
  for (const [name, shape] of [['all', shapes.all], ['claude', shapes.claude]] as const) {
    for (const period of periods) {
      const { expected, actual } = await payloadPair(shape, period, NOW)
      expect(actual, `${name} ${period}`).toEqual(expected)
      result[`${name} ${period}`] = actual
    }
  }
  return result
}

function checks() {
  const result = verify(archivePath())
  expect(Object.entries(result).filter(([, value]) => value !== 0)).toEqual([])
  const stored = lines()
  expect(stored.duplicates).toBe(0)
  expect(stored.lines).toEqual(logLines())
}

/// Builds the same logs into a second cache folder with this CodeBurn.
async function fresh<T>(read: () => Promise<T> | T): Promise<T> {
  const cache = process.env.CODEBURN_CACHE_DIR!
  vi.stubEnv('CODEBURN_CACHE_DIR', join(process.env.HOME!, 'fresh-cache'))
  try {
    expect((await build()).complete).toBe(true)
    return await read()
  } finally {
    vi.stubEnv('CODEBURN_CACHE_DIR', cache)
  }
}

it('has a fixture for every schema version a build of the archive wrote', () => {
  const versions = new Set(fixtures.map(name => load(name).version))
  expect([...versions].sort((a, b) => a - b)).toEqual(Array.from({ length: SCHEMA_VERSION - 5 }, (_, i) => i + 5))
})

it.each(fixtures)('upgrades a %s archive once, then answers like a fresh build and keeps every line', async name => {
  await loadPricing()
  const fixture = load(name)
  writeLogs(1)
  writeLogs(2)
  restore(fixture)
  expect(userVersion()).toBe(fixture.version)
  // Until a build upgrades it, the archive declines and the old path answers.
  expect(() => readSnapshot(archivePath(), db => archiveReadiness(db, true), 0)).toThrow(/archive build/)

  expect((await build()).complete).toBe(true)
  expect(userVersion()).toBe(SCHEMA_VERSION)
  checks()
  const upgraded = await answers()
  expect(upgraded['all all']).toMatchObject({ current: { calls: 7 } })
  const stamp = () => readdirSync(dirname(archivePath())).filter(entry => /^archive\.sqlite(\.frames.*)?$/.test(entry))
    .map(entry => `${entry} ${statSync(join(dirname(archivePath()), entry)).size}`).sort()
  const before = stamp()
  const again = await build()
  expect(again).toMatchObject({ complete: true, filesRead: 0, sourcesReread: 0 })
  expect(stamp()).toEqual(before)
  expect(userVersion()).toBe(SCHEMA_VERSION)

  const range = (): unknown => days(archivePath(), '', '9999-12-31', 'claude')
  const upgradedDays = range()
  const [freshAnswers, freshDays] = await fresh(async () => [await answers(), range()] as const)
  expect(upgraded).toEqual(freshAnswers)
  expect(upgradedDays).toEqual(freshDays)

  // The logs keep growing after the upgrade.
  writeLogs(3)
  expect((await build()).complete).toBe(true)
  checks()
  const grown = await answers()
  expect(grown['all all']).toMatchObject({ current: { calls: 9 } })
  const [freshGrown, freshGrownDays] = await fresh(async () => [await answers(), range()] as const)
  expect(grown).toEqual(freshGrown)
  expect(range()).toEqual(freshGrownDays)
}, 120_000)

it('leaves an archive a newer CodeBurn wrote as it is, declines to read it and answers from the old path', async () => {
  await loadPricing()
  writeLogs(1)
  writeLogs(2)
  expect((await buildArchive()).complete).toBe(true)
  const path = archivePath()
  // A newer build that stopped before it closed keeps its last commit only in the WAL.
  const newer = spawnSync(process.execPath, ['-e', `
    const { DatabaseSync } = require('node:sqlite')
    const db = new DatabaseSync(${JSON.stringify(path)})
    db.exec('PRAGMA wal_autocheckpoint = 0; CREATE TABLE later (x); INSERT INTO later VALUES (1); PRAGMA user_version = ${SCHEMA_VERSION + 1}')
    process.exit(0)
  `], { encoding: 'utf8' })
  expect(newer.status, newer.stderr).toBe(0)
  // The shared-memory index is rebuilt by any reader; the files that hold data must not change.
  const files = () => Object.fromEntries(readdirSync(dirname(path)).filter(name => /^archive\.sqlite(-wal|\.frames.*)?$/.test(name))
    .map(name => [name, createHash('sha256').update(readFileSync(join(dirname(path), name))).digest('hex')]))
  const before = files()
  expect(Object.keys(before).sort()).toEqual(['archive.sqlite', 'archive.sqlite-wal', 'archive.sqlite.frames'])

  await expect(buildArchive()).rejects.toThrow(/newer/)
  expect(files()).toEqual(before)
  const command = cli('archive', 'build', '--provider', 'claude', '--format', 'json')
  expect(command.status).toBe(1)
  expect(command.stderr).toMatch(/newer/)
  expect(cli('archive', 'verify', '--format', 'json').status).toBe(1)
  expect(() => compactArchive(path)).toThrow(/newer/)
  expect(() => readSnapshot(path, db => archiveReadiness(db, true), 0)).toThrow(/newer/)
  expect(await withArchiveRead(async () => 1, true)).toEqual({ reason: 'archive-unavailable' })
  expect(files()).toEqual(before)

  configure({ experimentalArchiveRead: true })
  const normal = cli(...menubarArgs('lifetime'))
  expect(normal.status, normal.stderr).toBe(0)
  const serve = await startServe()
  try {
    const { output } = await serve.request(menubarArgs('lifetime'))
    expect(output.current).toMatchObject({ calls: 7, cost: JSON.parse(normal.stdout).current.cost })
    // The helper starts a build for the declined read; it stops at the schema check.
    await vi.waitFor(() => expect(readShadowStatus().lastBuild?.error).toBeTruthy(), { timeout: 20_000 })
    expect((await serve.request(menubarArgs('lifetime'))).output.current).toMatchObject({ calls: 7 })
  } finally { await serve.close() }
  expect(files()).toEqual(before)
  expect(readShadowStatus().read.answered).toBe(0)
}, 120_000)
