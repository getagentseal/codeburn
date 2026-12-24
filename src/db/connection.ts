import { AsyncLocalStorage } from 'node:async_hooks'
import { chmodSync, closeSync, lstatSync, mkdirSync, openSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, join, resolve } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { DB_TABLES } from '../db-schema.js'
import { isSqliteAvailable, isSqliteBusyError } from '../sqlite.js'
import { databasePath, mayWrite } from './home.js'
import { assertOwner, NewerOwnerError, takeOwnership } from './owner.js'

export const DB_APPLICATION_ID = 0x43425553 // CBUS: CodeBurn usage, distinct from the notebook archive
/** The numbered steps of the table text, replayed in order to recognize a file and to bring it up to date.
 * The first is 10: files of the trial were numbered 2 to 5 and are refused. A step that has left this machine
 * is never edited, because a file is recognized by its whole text. A change is a new step at the end. */
export const DB_STEPS: ReadonlyArray<{ version: number; sql: string }> = [
  { version: 10, sql: DB_TABLES },
]
export const DB_VERSION = DB_STEPS[DB_STEPS.length - 1]!.version
const WAIT_MS = 5000
/** SQLite leaves the WAL file as large as it ever was while a connection stays open. */
const WAL_LIMIT = 64 * 1024 * 1024

/** Only the writer creates directories. Never change the permissions on a
 * user-selected parent directory, which may contain unrelated files. */
function target(path: string, write: boolean): string {
  const absolute = resolve(path)
  if (write) mkdirSync(dirname(absolute), { recursive: true, mode: 0o700 })
  return join(realpathSync(dirname(absolute)), basename(absolute))
}

function checkFiles(path: string, tighten = false): void {
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    const file = path + suffix
    const info = lstatSync(file, { throwIfNoEntry: false })
    if (!info) continue
    if (!info.isFile() || info.nlink !== 1) throw new Error(`Refusing a link or non-regular file: ${file}`)
    if (tighten && process.platform !== 'win32' && (info.mode & 0o077) !== 0) chmodSync(file, info.mode & 0o600)
  }
}

// Load through the same warning guard as provider SQLite readers. Importing
// a parser with database persistence disabled should never load node:sqlite.
function open(path: string, readOnly: boolean, waitMs = WAIT_MS): DatabaseSync {
  if (!isSqliteAvailable()) throw new Error('SQLite is unavailable in this Node version')
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite')
  const db = new DatabaseSync(path, { readOnly })
  try {
    db.exec(`PRAGMA busy_timeout = ${waitMs}; PRAGMA foreign_keys = ON; PRAGMA trusted_schema = OFF`)
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

/** Table text as files are compared: whitespace and comments may change without a new step. */
export const plainSql = (sql: string): string => sql.replace(/--[^\n]*/g, '').replace(/\s+/g, ' ').trim()

// The entire schema, including indices, constraints, and the absence of unexpected triggers.
function structure(db: DatabaseSync): string {
  const rows = db.prepare(`SELECT sql FROM sqlite_schema
    WHERE sql IS NOT NULL AND name NOT GLOB 'sqlite_*' ORDER BY type, name`).all()
  return rows.map(({ sql }) => plainSql(String(sql))).join('\n')
}

let expected: Map<number, string> | undefined
function schemas() {
  if (!expected) {
    const db = open(':memory:', false)
    try {
      const signatures = new Map<number, string>()
      for (const { version, sql } of DB_STEPS) {
        db.exec(sql)
        signatures.set(version, structure(db))
      }
      expected = signatures
    } finally { db.close() }
  }
  return expected
}

function version(db: DatabaseSync): number {
  const app = Number(db.prepare('PRAGMA application_id').get()!.application_id)
  const stored = Number(db.prepare('PRAGMA user_version').get()!.user_version)
  if (app !== DB_APPLICATION_ID && (app !== 0 || stored !== 0)) throw new Error('Not a CodeBurn usage database')
  // Before the text is compared: a file of a newer CodeBurn is not a broken one.
  if (app === DB_APPLICATION_ID) assertOwner(db)
  if (stored > DB_VERSION) throw new NewerOwnerError()
  const actual = structure(db)
  if (!stored && !app && !actual) return 0
  // The number is written with the tables, in one transaction. Tables without it are of another program, not a damaged file of ours.
  if (!app) throw new Error('Not a CodeBurn usage database')
  if (actual === schemas().get(stored)) return stored
  throw new Error('Unrecognized or incomplete CodeBurn usage database. Original file preserved.')
}

function assertMayWrite(): void {
  if (!mayWrite()) throw new Error('Only the process that holds the worker lock writes to the usage database')
}

/** Recheck under the write lock. A long-running process can outlive a schema
 * upgrade performed by another CodeBurn installation on the same machine. */
export function assertWriterVersion(db: DatabaseSync): void {
  assertOwner(db)
  const stored = db.prepare('PRAGMA user_version').get()!.user_version
  if (stored !== DB_VERSION) throw new Error('Usage database schema changed. Reopen with a compatible CodeBurn.')
}

/** The caller owns this connection. The main database is read-only. TEMP
 * views remain available for per-request provider and date filters. */
export function openReadDatabase(path = databasePath(), waitMs = WAIT_MS): DatabaseSync {
  const file = target(path, false)
  checkFiles(file)
  const db = open(file, true, waitMs)
  try {
    db.exec('BEGIN')
    if (!version(db)) throw new Error('CodeBurn usage database has not been initialized')
    db.exec('COMMIT')
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

/** A file that was set aside, for what can still be read of it. Whoever asks it for something may be told that it is damaged. */
export function openSetAside(path: string): DatabaseSync {
  checkFiles(path)
  return open(path, true)
}

/** Whether SQLite finds the file itself at fault. A database of a tool can say the same of itself while its sessions are read. */
export function isDamaged(path = databasePath()): boolean {
  let db: DatabaseSync | undefined
  try {
    db = openReadDatabase(path)
    return db.prepare('PRAGMA quick_check(1)').get()?.['quick_check'] !== 'ok'
  } catch (error) {
    return /malformed|not a database|Unrecognized or incomplete/i.test(String(error))
  } finally { db?.close() }
}

/** Throws when the file belongs to a newer CodeBurn. Read-only, because a connection that can write moves the
 * pages of the WAL into the file when it closes. Whatever else is wrong, the open for writing reports. */
export function refuseNewerOwner(path = databasePath()): void {
  let db: DatabaseSync | undefined
  try {
    db = open(path, true)
    version(db)
  } catch (error) {
    if (error instanceof NewerOwnerError) throw error
  } finally { db?.close() }
}

// SQLite's journal mode upgrade can return BUSY immediately when two
// processes attempt the same lock upgrade, even with busy_timeout set.
function useWal(db: DatabaseSync): void {
  const until = Date.now() + WAIT_MS
  for (;;) {
    try {
      const mode = db.prepare('PRAGMA journal_mode = WAL').get()!.journal_mode
      if (mode !== 'wal') throw new Error('Cannot enable WAL for the CodeBurn usage database')
      return
    } catch (error) {
      if (!isSqliteBusyError(error) || Date.now() >= until) throw error
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10)
    }
  }
}

function openWriter(path: string): DatabaseSync {
  // Create privately before SQLite derives the journal and WAL permissions.
  // Exclusive creation also handles two writers reaching a missing file.
  try { closeSync(openSync(path, 'wx', 0o600)) } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  checkFiles(path)
  refuseNewerOwner(path)
  const db = open(path, false)
  try {
    db.exec('BEGIN IMMEDIATE')
    const previous = version(db)
    checkFiles(path, true)
    if (previous < DB_VERSION) {
      for (const step of DB_STEPS) {
        if (previous < step.version) db.exec(step.sql)
      }
      db.exec(`PRAGMA application_id = ${DB_APPLICATION_ID}; PRAGMA user_version = ${DB_VERSION}`)
    }
    takeOwnership(db)
    db.exec('COMMIT')
    useWal(db)
    db.exec(`PRAGMA journal_size_limit = ${WAL_LIMIT}`)
    return db
  } catch (error) {
    // Closing also rolls back interrupted initialization and migration.
    db.close()
    throw error
  }
}

let writer: { path: string; db: DatabaseSync; dev: number; ino: number } | undefined

/** Process-local writer. If a database is removed or replaced while serving
 * requests, never continue reporting successful writes to an unlinked file. */
export function database(): DatabaseSync {
  assertMayWrite()
  const path = target(databasePath(), true)
  if (writer?.path === path) {
    const info = lstatSync(path, { throwIfNoEntry: false })
    if (info?.isFile() && info.nlink === 1 && info.dev === writer.dev && info.ino === writer.ino) {
      assertOwner(writer.db)
      return writer.db
    }
  }
  closeDbWriter()
  const db = openWriter(path)
  try {
    const { dev, ino } = lstatSync(path)
    writer = { path, db, dev, ino }
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

export function closeDbWriter(): void {
  const db = writer?.db
  writer = undefined
  db?.close()
}

// A watcher publication spans provider checkpoints, history and indexes.
// Only its async call chain may join the same transaction.
// Acquire the write lock lazily so initial discovery can run without it.
type Publication = { db?: DatabaseSync; locked: boolean; closed: boolean; failure?: Error }
const publishing = new AsyncLocalStorage<Publication>()

function rollback(db: DatabaseSync) {
  // A full disk or I/O error can already have aborted the transaction.
  try { db.exec('ROLLBACK') } catch { /* Preserve the original failure. */ }
}

/** Empties the WAL file after a write that made it large. The write itself is done: a report that still reads from the
 * file is not waited for, and the next write tries again. */
function commit(db: DatabaseSync): void {
  assertMayWrite()
  db.exec('COMMIT')
  if (writer?.db !== db || (lstatSync(writer.path + '-wal', { throwIfNoEntry: false })?.size ?? 0) <= WAL_LIMIT) return
  try {
    db.exec('PRAGMA busy_timeout = 100; PRAGMA wal_checkpoint(TRUNCATE)')
  } catch { /* As above. */ } finally {
    db.exec(`PRAGMA busy_timeout = ${WAIT_MS}`)
  }
}

/** Everything `run` writes becomes visible at once. The lock is taken at the first write, which also names the database
 * when `db` is left out: a run that writes nothing then opens no writer. */
export async function withPublication<T>(db: DatabaseSync | undefined, run: () => Promise<T>): Promise<T> {
  const tx: Publication = { db, locked: false, closed: false }
  try {
    const result = await publishing.run(tx, run)
    // A best-effort mirror can catch its own exception. Never commit the
    // other writes if any part of this publication failed.
    if (tx.failure) throw tx.failure
    if (tx.locked) commit(tx.db!)
    return result
  } catch (error) {
    if (tx.locked) rollback(tx.db!)
    throw error
  } finally {
    tx.closed = true
  }
}

export function writeTransaction<T>(db: DatabaseSync, fn: () => T): T {
  const tx = publishing.getStore()
  if (tx?.failure) throw tx.failure
  if (tx && (tx.closed || (tx.db ??= db) !== db)) throw new Error('SQLite publication writer changed')
  assertMayWrite()
  if (!tx?.locked) {
    db.exec('BEGIN IMMEDIATE')
    if (tx) tx.locked = true
  }
  try {
    assertWriterVersion(db)
    const result = fn()
    if (!tx) commit(db)
    return result
  } catch (error) {
    if (tx) tx.failure = error instanceof Error ? error : new Error(String(error))
    else rollback(db)
    throw error
  }
}
