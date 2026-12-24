import { execFile } from 'node:child_process'
import { chmodSync, existsSync, linkSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { promisify } from 'node:util'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { DB_TABLES } from '../src/db-schema.js'
import {
  assertWriterVersion, closeDbWriter, database, DB_APPLICATION_ID, DB_VERSION, openReadDatabase, withPublication, writeTransaction,
} from '../src/db/connection.js'

let dir: string
let path: string
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'codeburn-usage-'))
  path = join(dir, 'usage.sqlite')
  process.env['CODEBURN_DB_PATH'] = path
})
afterEach(() => {
  closeDbWriter()
  delete process.env['CODEBURN_DB_PATH']
  rmSync(dir, { recursive: true, force: true })
})

it('creates a private database and supports a consistent read snapshot while writes continue', () => {
  process.env['CODEBURN_DB_PATH'] = join(dir, 'private', 'usage.sqlite')
  const writer = database()
  expect(database()).toBe(writer)
  expect(writer.prepare('PRAGMA application_id').get()?.application_id).toBe(DB_APPLICATION_ID)
  expect(writer.prepare('PRAGMA user_version').get()?.user_version).toBe(DB_VERSION)
  expect(writer.prepare('PRAGMA journal_mode').get()?.journal_mode).toBe('wal')
  expect(writer.prepare('PRAGMA foreign_keys').get()?.foreign_keys).toBe(1)
  writer.exec("INSERT INTO state VALUES ('first','1')")
  const reader = openReadDatabase()
  try {
    reader.exec("CREATE TEMP VIEW snapshot AS SELECT * FROM state WHERE key <> 'app:version'")
    const rows = reader.prepare('SELECT * FROM snapshot ORDER BY key')
    reader.exec('BEGIN')
    expect(rows.all()).toHaveLength(1)
    writer.exec("INSERT INTO state VALUES ('second','2')")
    expect(rows.all()).toHaveLength(1)
    reader.exec('COMMIT')
    expect(rows.all()).toHaveLength(2)
    expect(() => reader.exec('DELETE FROM state')).toThrow(/readonly/i)
    if (process.platform !== 'win32') {
      for (const suffix of ['', '-wal', '-shm']) expect(statSync(process.env['CODEBURN_DB_PATH'] + suffix).mode & 0o077).toBe(0)
      expect(statSync(join(dir, 'private')).mode & 0o077).toBe(0)
    }
  } finally { reader.close() }
})

it('leaves a missing database absent on read and initializes an interrupted zero-length file on write', () => {
  expect(() => openReadDatabase()).toThrow()
  expect(existsSync(path)).toBe(false)
  writeFileSync(path, '')
  expect(() => openReadDatabase()).toThrow()
  expect(database().prepare('PRAGMA quick_check').get()?.quick_check).toBe('ok')
  closeDbWriter()
  expect(database().prepare('PRAGMA foreign_key_check').all()).toEqual([])
})

it('keeps its rows on reopen and makes its files private', () => {
  database().prepare('INSERT INTO state VALUES (?,?)').run('project', 'München')
  closeDbWriter()
  if (process.platform !== 'win32') chmodSync(path, 0o644)
  expect(database().prepare("SELECT value FROM state WHERE key = 'project'").get()).toEqual({ value: 'München' })
  if (process.platform !== 'win32') expect(statSync(path).mode & 0o777).toBe(0o600)
})

it('empties the write-ahead file after a large write while the connection stays open', async () => {
  const limit = 64 * 1024 * 1024
  const wal = () => statSync(path + '-wal').size
  const db = database()
  expect(db.prepare('PRAGMA journal_size_limit').get()?.journal_size_limit).toBe(limit)
  const put = (n: number) => writeTransaction(db, () => {
    db.prepare(`WITH RECURSIVE i(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM i WHERE n < ?)
      INSERT OR REPLACE INTO state SELECT 'row ' || n, hex(randomblob(500000)) FROM i`).run(n)
  })
  put(1)
  // A small write leaves the file to SQLite.
  expect(wal()).toBeGreaterThan(0)
  put(70)
  expect(wal()).toBe(0)
  await withPublication(db, async () => put(70))
  expect(wal()).toBe(0)

  // A report in the middle of its read keeps the file, and the write does not wait for it.
  const reader = openReadDatabase()
  try {
    reader.exec('BEGIN')
    const before = reader.prepare('SELECT sum(length(value)) AS n FROM state').get()
    const start = performance.now()
    put(70)
    put(1)
    expect(performance.now() - start).toBeLessThan(4000)
    expect(wal()).toBeGreaterThan(limit)
    expect(reader.prepare('SELECT sum(length(value)) AS n FROM state').get()).toEqual(before)
  } finally { reader.close() }
  put(1)
  expect(wal()).toBe(0)
  expect(db.prepare('PRAGMA busy_timeout').get()?.timeout).toBe(5000)
  expect(db.prepare("SELECT count(*) AS n FROM state WHERE key LIKE 'row %'").get()?.n).toBe(70)
})

const own = `${DB_TABLES}; PRAGMA application_id = ${DB_APPLICATION_ID};`
const current = `${own} PRAGMA user_version = ${DB_VERSION};`

it.each([
  ['incomplete', current + 'DROP TABLE report_installed'],
  ['changed', current + 'CREATE TABLE api_errors(id INTEGER PRIMARY KEY)'],
  // The files of the trial. Their numbers are below the first step, so none is taken for an older file to bring up to date.
  ['trial step 2', own + 'PRAGMA user_version = 2'],
  ['trial step 3', own + 'PRAGMA user_version = 3'],
  ['trial step 4', own + 'PRAGMA user_version = 4'],
  ['trial step 5', own + 'PRAGMA user_version = 5'],
  ['trial draft without a number', DB_TABLES],
  ['foreign', 'CREATE TABLE personal(data TEXT)'],
  ['partial', 'CREATE TABLE providers(id INTEGER PRIMARY KEY)'],
  ['newer', `PRAGMA application_id=${DB_APPLICATION_ID}; PRAGMA user_version=${DB_VERSION + 1}`],
  ['foreign ID', 'PRAGMA application_id=1234'],
])('refuses a %s database without replacing it', (_, sql) => {
  const other = new DatabaseSync(path)
  other.exec(sql)
  other.close()
  const before = readFileSync(path)
  expect(() => openReadDatabase()).toThrow()
  expect(() => database()).toThrow()
  expect(readFileSync(path)).toEqual(before)
})

it('takes the tables of another program without a number of its own for a foreign file, not for a damaged one', () => {
  const other = new DatabaseSync(path)
  other.exec('CREATE TABLE personal(data TEXT)')
  other.close()
  for (const open of [openReadDatabase, database]) expect(open).toThrow('Not a CodeBurn usage database')
})

it('preserves unreadable files and can retry a new database path', () => {
  writeFileSync(path, 'not a sqlite database')
  expect(() => database()).toThrow()
  expect(readFileSync(path, 'utf8')).toBe('not a sqlite database')
  process.env['CODEBURN_DB_PATH'] = join(dir, 'new.sqlite')
  expect(database().prepare('PRAGMA quick_check').get()?.quick_check).toBe('ok')
})

it.skipIf(process.platform === 'win32')('rejects hard links and symlinks, including dangling links and WAL sidecars', () => {
  const other = join(dir, 'other')
  symlinkSync(other, path)
  expect(() => database()).toThrow(/link/)
  expect(existsSync(other)).toBe(false)
  rmSync(path)
  writeFileSync(other, 'keep')
  linkSync(other, path)
  expect(() => database()).toThrow(/link/)
  rmSync(path)
  symlinkSync(other, path + '-wal')
  expect(() => database()).toThrow(/link/)
  expect(() => openReadDatabase()).toThrow(/link/)
  expect(readFileSync(other, 'utf8')).toBe('keep')
})

it('serializes competing initializers and preserves all writers', async () => {
  const run = promisify(execFile)
  const code = `
    import { database, closeDbWriter } from './src/db/connection.ts'
    import { allowWriting } from './src/db/home.ts'
    allowWriting(() => true)
    database().prepare('INSERT INTO state VALUES (?,?)').run(process.argv[1], 'ok')
    closeDbWriter()
  `
  await Promise.all(['a', 'b', 'c', 'd'].map(key =>
    run(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code, key], {
      env: { ...process.env, CODEBURN_DB_PATH: path },
    }),
  ))
  const db = openReadDatabase()
  try {
    expect(db.prepare("SELECT * FROM state WHERE value = 'ok'").all()).toHaveLength(4)
    expect(db.prepare('PRAGMA quick_check').get()?.quick_check).toBe('ok')
  } finally { db.close() }
})


it('detects an upgrade after opening a long-lived writer', () => {
  const writer = database()
  const other = new DatabaseSync(path)
  other.exec(`PRAGMA user_version=${DB_VERSION + 1}`)
  other.close()
  writer.exec('BEGIN IMMEDIATE')
  try { expect(() => assertWriterVersion(writer)).toThrow(/changed/) }
  finally { writer.exec('ROLLBACK') }
})
