import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, statSync } from 'node:fs'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createRequire } from 'node:module'
import { basename, dirname, join } from 'node:path'
import type { DatabaseSync, SQLInputValue, StatementSync } from 'node:sqlite'
import { getCodeburnCacheDir } from '../cache-dir.js'
import { isSqliteAvailable, isSqliteBusyError } from '../sqlite.js'
import { FrameReader, frameGeneration, FrameWriter } from './frame-file.js'
import { NewerNotebookError } from './only.js'
import { trace } from './trace.js'
import { ARCHIVE_APPLICATION_ID, migrateV1, migrateV2, migrateV3, migrateV4, migrateV5, migrateV6, migrateV7, migrateV8, migrateV9, migrateV10, migrateV11, migrateV13, migrateV16, migrateV18, migrateV19, migrateV20, migrateV21, migrateV22, copyNote, daySums, daySumsTriggers, statusTables, SCHEMA_VERSION, schema, stepIndexes, tablesBefore, type FrameRow } from './schema.js'

/// This CodeBurn's place in the order of notebook writers. Add one in every release that changes what a
/// build stores or derives (the schema, any filter or translator version, the status projection, the
/// bundled prices or anything else in derivationParts): an older CodeBurn then neither writes nor reads
/// a notebook this one wrote, instead of replaying it under its own rules.
export const WRITER_VERSION = 4

/** Whether the notebook's state keeps tools' copy notes; a notebook no step of this CodeBurn wrote has none. */
export function hasCopyNote(db: DatabaseSync) {
  return db.prepare("SELECT 1 FROM pragma_table_info('state') WHERE name='copy_note'").get() !== undefined
}

/** The version of the CodeBurn that last wrote the notebook; 0 for one written before versions were kept. */
export function writerVersion(db: DatabaseSync, schemaName: 'main' | 'stored' = 'main') {
  if (!db.prepare(`SELECT 1 FROM ${schemaName}.sqlite_schema WHERE type='table' AND name='last_writer'`).get()) return 0
  return Number(db.prepare(`SELECT version FROM ${schemaName}.last_writer WHERE id=0`).get()?.version ?? 0)
}

function refuseNewerWriter(db: DatabaseSync, schemaName: 'main' | 'stored' = 'main') {
  const stored = writerVersion(db, schemaName)
  if (stored > WRITER_VERSION) throw new NewerNotebookError(stored, WRITER_VERSION)
}

/** Raises the stored version inside the writer's transaction; an equal one is left untouched, so a step writes no page for it. */
function stampWriter(db: DatabaseSync) {
  const stored = writerVersion(db)
  if (stored > WRITER_VERSION) throw new NewerNotebookError(stored, WRITER_VERSION)
  if (stored < WRITER_VERSION) trace('version', { kind: 'writer-stamp', from: stored, to: WRITER_VERSION })
  if (stored < WRITER_VERSION) db.exec(`CREATE TABLE IF NOT EXISTS last_writer (id INTEGER PRIMARY KEY CHECK (id = 0), version INTEGER NOT NULL);
    INSERT OR REPLACE INTO last_writer (id, version) VALUES (0, ${WRITER_VERSION})`)
}

function backfillLastStoredAt(db: DatabaseSync, path: string) {
  const reader = new FrameReader(path, frameGeneration(db))
  try {
    const sources = db.prepare(`SELECT s.id, s.cursor FROM sources s
      WHERE s.provider='claude' AND json_type(s.cursor, '$.lastStoredAt') IS NULL`)
    const frames = db.prepare(`SELECT file_offset, file_bytes, compression FROM frames
      WHERE source_id=$source_id AND superseded=0 AND line_count>0 ORDER BY start DESC`)
    const update = db.prepare('UPDATE sources SET cursor=$cursor WHERE id=$id')
    for (const source of rows(sources)) {
      let timestamp: string | undefined
      for (const frame of rows(frames, { source_id: source.id })) {
        for (const line of reader.lines(frame as FrameRow).reverse()) {
          const value = (JSON.parse(line) as { timestamp?: unknown } | null)?.timestamp
          if (typeof value === 'string' && Number.isFinite(Date.parse(value))) {
            timestamp = value
            break
          }
        }
        if (timestamp) break
      }
      if (!timestamp) continue
      const cursor = JSON.parse(String(source.cursor)) as Record<string, unknown>
      cursor.lastStoredAt = timestamp
      update.run({ id: source.id, cursor: JSON.stringify(cursor) })
    }
  } finally {
    reader.close()
  }
}

export function openSqlite(path: string, readOnly: boolean) {
  if (!isSqliteAvailable()) throw new Error('SQLite is unavailable in this Node version')
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite')
  return new DatabaseSync(path, { readOnly })
}

/** Node 22.15 finalizes a statement it collects mid-iteration; holding it until the loop ends prevents that. */
export function* rows(statement: StatementSync, params: Record<string, SQLInputValue> = {}) {
  const held = [statement]
  try {
    yield* statement.iterate(params)
  } finally {
    held.length = 0
  }
}

export function archivePath(): string {
  return join(getCodeburnCacheDir(), 'archive', 'archive.sqlite')
}

export function validate(db: DatabaseSync, path: string, schemaName: 'main' | 'stored' = 'main') {
  const version = Number(db.prepare(`PRAGMA ${schemaName}.user_version`).get()!.user_version)
  if (version > SCHEMA_VERSION) throw new Error(`Archive schema is newer than this CodeBurn version: ${version}`)
  const application = Number(db.prepare(`PRAGMA ${schemaName}.application_id`).get()!.application_id)
  if ((version === SCHEMA_VERSION && application !== ARCHIVE_APPLICATION_ID) ||
      (version !== SCHEMA_VERSION && application !== 0 && application !== ARCHIVE_APPLICATION_ID)) {
    throw new Error(`Not a CodeBurn archive: ${path}`)
  }
  const names = new Set(db.prepare(`SELECT name FROM ${schemaName}.sqlite_schema WHERE type='table'`).all().map(row => String(row.name)))
  const tableCount = names.size
  if (version === 0 && tableCount > 0) throw new Error(`Not a CodeBurn archive: ${path}`)
  if (version > 0 && tablesBefore(version).some(name => !names.has(name))) throw new Error(`Not a CodeBurn archive: ${path}`)
  return version
}

export function validateSnapshot(db: DatabaseSync, path: string, schemaName: 'main' | 'stored' = 'main') {
  const version = validate(db, path, schemaName)
  if (version === 0) throw new Error(`Not a CodeBurn archive: ${path}`)
  if (version < SCHEMA_VERSION) throw new Error('Run archive build to update the old archive schema')
  refuseNewerWriter(db, schemaName)
  return version
}

/// The archive holds redacted session text, so only its owner may read it.
/// SQLite gives the WAL and shared-memory files the database file's mode, so
/// creating the database 0600 covers them; files an earlier version left
/// looser are tightened here.
export function keepPrivate(path: string) {
  const folder = dirname(path)
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  if (!existsSync(path)) closeSync(openSync(path, 'a', 0o600))
  const frames = readdirSync(folder).filter(name => name.startsWith(basename(path) + '.frames')).map(name => join(folder, name))
  // A chmod moves ctime, which the serve helper reads as an archive change; only touch a looser file.
  for (const [file, mode] of [[folder, 0o700], [path, 0o600], [path + '-wal', 0o600], [path + '-shm', 0o600], [path + '-journal', 0o600], ...frames.map(file => [file, 0o600] as const)] as const) {
    const info = statSync(file, { throwIfNoEntry: false })
    if (info && (info.mode & 0o777) !== mode) chmodSync(file, mode)
  }
}

const WRITER_WAIT_MS = 1000

/// A connection that may write checkpoints the WAL into the database when it
/// closes, so an archive a newer CodeBurn wrote is refused before one opens.
function refuseNewer(path: string) {
  if (path === ':memory:' || !statSync(path, { throwIfNoEntry: false })?.size) return
  const db = openSqlite(path, true)
  try {
    // Without a wait, a connection that locks the file for a moment turns this build away as if another were running.
    db.exec(`PRAGMA busy_timeout = ${WRITER_WAIT_MS}`)
    const version = Number(db.prepare('PRAGMA user_version').get()!.user_version)
    if (version > SCHEMA_VERSION) throw new Error(`Archive schema is newer than this CodeBurn version: ${version}`)
    refuseNewerWriter(db)
  } finally {
    db.close()
  }
}

/** Compaction turns off foreign keys: none of the fact tables index frame ids, so it checks references once per table instead. */
export function openWriter(path: string, foreignKeys = true, waitMs = WRITER_WAIT_MS) {
  const leased = leasedWriter(path, foreignKeys)
  if (leased) return leased
  refuseNewer(path)
  if (path !== ':memory:') keepPrivate(path)
  const db = openSqlite(path, false)
  try {
    // Long enough to ride out another writer switching a new file to WAL or
    // checkpointing as it closes, short enough that a running build still turns
    // this one away within a second.
    db.exec(`PRAGMA foreign_keys = ${foreignKeys ? 'ON' : 'OFF'}; PRAGMA busy_timeout = ${waitMs}`)
    validate(db, path)
    // FAST would leave the text of deleted overflow pages in the file; ON zeroes those too.
    db.exec('PRAGMA journal_mode = WAL; PRAGMA secure_delete = ON; PRAGMA journal_size_limit = 67108864; PRAGMA synchronous = NORMAL; PRAGMA cache_size = -16384; PRAGMA temp_store = FILE; BEGIN IMMEDIATE')
    const version = validate(db, path)
    const created = version === 0
    if (created) {
      trace('version', { kind: 'created', to: SCHEMA_VERSION })
      // Publish an empty snapshot first so readers can query during the first import.
      db.exec(schema)
      db.exec('COMMIT; BEGIN IMMEDIATE')
    } else {
      if (version < SCHEMA_VERSION) trace('version', { kind: 'schema-upgrade', from: version, to: SCHEMA_VERSION })
      if (version === 1) db.exec(migrateV1)
      if (version <= 2) db.exec(migrateV2)
      if (version <= 3) db.exec(migrateV3)
      if (version <= 4) {
        const file = new FrameWriter(path, null)
        try {
          for (const row of rows(db.prepare('SELECT data FROM frames ORDER BY id'))) file.append(row.data as Uint8Array)
          file.flush()
          db.exec(migrateV4)
        } finally {
          file.close()
        }
      }
      if (version < SCHEMA_VERSION) {
        // Versions 6 to 10 named different steps on separate development lines, so each step checks what the archive holds.
        const has = (table: string, column?: string) => (column
          ? db.prepare('SELECT 1 FROM pragma_table_info($table) WHERE name=$column').get({ table, column })
          : db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=$table").get({ table })) !== undefined
        if (!has('source_coverage')) {
          db.exec(migrateV5)
          backfillLastStoredAt(db, path)
        }
        if (!has('state', 'step_started_at')) db.exec(migrateV6)
        if (!has('calls', 'weight')) db.exec(migrateV7)
        if (!has('calls', 'surface')) db.exec(migrateV8)
        if (!has('git_ops')) db.exec(migrateV9)
        if (!has('accounts')) db.exec(migrateV10)
        if (!has('frames', 'status')) db.exec(migrateV11)
        if (version < 22) {
          // Only the status projection changed. Keep the translated facts and immutable frame inputs.
          for (const table of statusTables) db.exec(`DROP TABLE IF EXISTS ${table}`)
          db.exec(migrateV13)
        }
        db.exec(migrateV16)
        if (!has('state', 'derivation_parts')) db.exec(migrateV18)
        db.exec(migrateV19)
        db.exec(migrateV20)
        db.exec(migrateV21)
        db.exec(migrateV22)
      }
      if (!hasCopyNote(db)) {
        trace('alter', { what: 'state.copy_note' })
        db.exec(copyNote)
      }
      keepDaySums(db)
      db.exec(stepIndexes)
      if (Number(db.prepare('PRAGMA application_id').get()!.application_id) === 0) {
        db.exec(`PRAGMA application_id = ${ARCHIVE_APPLICATION_ID}`)
      }
    }
    // Checked again under the lock: a newer CodeBurn may have written since refuseNewer looked.
    stampWriter(db)
    return { db, created }
  } catch (error) {
    db.close()
    if (isSqliteBusyError(error)) throw new Error('Another archive build is already running')
    throw error
  }
}

export function openSnapshot(path: string, busyTimeout = 5000) {
  const db = openSqlite(path, true)
  try {
    db.exec(`PRAGMA foreign_keys = ON; PRAGMA busy_timeout = ${busyTimeout}`)
    db.exec('BEGIN')
    validateSnapshot(db, path)
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

export function readSnapshot<T>(path: string, query: (db: DatabaseSync) => T, busyTimeout?: number): T {
  const db = openSnapshot(path, busyTimeout)
  try {
    return query(db)
  } finally {
    db.close()
  }
}

type Lease = { path: string; db: DatabaseSync; created: boolean; held: boolean; dropped?: boolean }
const leases = new AsyncLocalStorage<Lease>()
const leasedHandles = new WeakMap<object, Lease>()

/// Starts the held connection's next transaction in one call, so the lock is never free in between: whatever the last
/// writer left is rolled back (as its own close would), and its temporary tables go.
function rebegin(lease: Lease, foreignKeys: boolean) {
  const { db } = lease
  const begin = `PRAGMA foreign_keys = ${foreignKeys ? 'ON' : 'OFF'}; BEGIN IMMEDIATE`
  try {
    const open = (db as { isTransaction?: boolean }).isTransaction
    if (open === undefined) {
      try { db.exec(`ROLLBACK; ${begin}`) } catch { db.exec(begin) }
    } else db.exec(open ? `ROLLBACK; ${begin}` : begin)
    const temp = db.prepare("SELECT type, name FROM temp.sqlite_schema WHERE type IN ('trigger', 'table')").all()
    for (const { type, name } of temp.sort((a, b) => a.type === 'trigger' ? -1 : b.type === 'trigger' ? 1 : 0)) {
      db.exec(`DROP ${type === 'trigger' ? 'TRIGGER' : 'TABLE'} temp."${String(name).replace(/"/g, '""')}"`)
    }
  } catch (error) {
    endLease(lease)
    if (!isSqliteBusyError(error)) throw error
  }
}

function endLease(lease: Lease) {
  if (!lease.held) return
  lease.held = false
  try { lease.db.exec('ROLLBACK') } catch { /* nothing open */ }
  lease.db.close()
}

/// Inside `withWriterLease`, a writer on the leased archive takes the held connection; its close starts the next
/// transaction instead of letting the lock go.
function leasedWriter(path: string, foreignKeys: boolean): { db: DatabaseSync; created: boolean } | undefined {
  const lease = leases.getStore()
  if (lease?.path !== path || lease.dropped) return undefined
  if (lease.held) rebegin(lease, foreignKeys)
  // Another process holds the lock now: this build stops and that one goes on from the last commit.
  if (!lease.held) throw new Error('Another archive build is already running')
  const created = lease.created
  lease.created = false
  const db = new Proxy(lease.db, {
    get(target, key) {
      if (key === 'close') return () => { if (lease.held) rebegin(lease, true) }
      const value = Reflect.get(target, key) as unknown
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  leasedHandles.set(db, lease)
  return { db, created }
}

const commitHooks: ((db: DatabaseSync) => void)[] = []
/// Work a writer does in every transaction just before it commits (day-sums.ts registers the day sums).
export function beforeWriterCommit(hook: (db: DatabaseSync) => void) {
  if (!commitHooks.includes(hook)) commitHooks.push(hook)
}

/// Commits a writer's transaction. Under a lease the next one starts in the same call.
export function commitWriter(db: DatabaseSync) {
  for (const hook of commitHooks) hook(db)
  db.exec(leasedHandles.get(db)?.held ? 'COMMIT; BEGIN IMMEDIATE' : 'COMMIT')
}

/// The day sums and the triggers that mark their days. Without the triggers (a notebook no step of this CodeBurn
/// wrote, or status tables made again) the sums are not known to hold: every day with Claude status rows is marked.
function keepDaySums(db: DatabaseSync) {
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='trigger' AND name='status_days_mark_insert'").get()) return
  trace('alter', { what: 'status_day_sums' })
  db.exec(`${daySums}
    DELETE FROM status_day_sums;
    INSERT OR IGNORE INTO status_day_marks (date, source_id)
      SELECT date, source_id FROM status_days WHERE provider='claude' AND dimension='';
    ${daySumsTriggers}`)
}

/// Runs a statement SQLite refuses inside a transaction (VACUUM, a checkpoint) after a writer's commit. Under a lease
/// the held empty transaction is let go only for that statement.
export function execOutsideTransaction(db: DatabaseSync, sql: string) {
  db.exec(leasedHandles.get(db)?.held ? `ROLLBACK; ${sql}; BEGIN IMMEDIATE` : sql)
}

/// Takes the writer lock for judging the archive's files, without waiting: a build that holds it may be growing the
/// file past what its header says (a checkpoint writes the header first). Undefined when another process holds it;
/// nothing to hold for a missing or empty file or one SQLite cannot open, which no build can be writing.
export function holdWriterLock(path: string): { release(): void } | undefined {
  const free = { release() {} }
  const lease = leases.getStore()
  if (lease?.path === path && lease.held) return free
  if (!statSync(path, { throwIfNoEntry: false })?.size) return free
  const db = openSqlite(path, false)
  try {
    db.exec('PRAGMA busy_timeout = 0; BEGIN IMMEDIATE')
  } catch (error) {
    db.close()
    return isSqliteBusyError(error) ? undefined : free
  }
  let open = true
  return {
    release() {
      if (!open) return
      open = false
      try { db.exec('ROLLBACK') } catch { /* nothing open */ }
      db.close()
    },
  }
}

/// Lets the held lock go before the archive's files are moved aside, so nothing writes into the moved copy.
export function dropWriterLease(path: string) {
  const lease = leases.getStore()
  if (lease?.path !== path) return
  lease.dropped = true
  endLease(lease)
}

/// Runs `work` holding the archive's one writer lock (SQLite's) for its whole length: each writer it opens commits on
/// the held connection, which takes the lock again in the same call, so no other process builds between two steps
/// and a process that waits for it reads the commits as they land. Undefined, without running `work`, when another
/// process holds the lock. A process that exits or is killed lets it go with its open transaction rolled back.
export async function withWriterLease<T>(path: string, work: () => Promise<T>): Promise<{ value: T } | undefined> {
  // The notebook writer holds the lease for its life: a step inside it builds on the held connection.
  const outer = leases.getStore()
  if (outer?.path === path && outer.held && !outer.dropped) return { value: await work() }
  if (outer?.path === path && !outer.held && !outer.dropped) {
    trace('lock', { state: 'busy' })
    return undefined
  }
  let opened: { db: DatabaseSync; created: boolean }
  try {
    // One try, no wait: a process that waited here would take the lock in the moment between two of the builder's
    // transactions and build alongside it.
    opened = openWriter(path, true, 0)
  } catch (error) {
    if ((error as Error).message === 'Another archive build is already running') {
      trace('lock', { state: 'busy' })
      return undefined
    }
    throw error
  }
  const lease: Lease = { path, db: opened.db, created: opened.created, held: true }
  try {
    // An upgrade made while opening is kept before any step.
    opened.db.exec(`PRAGMA busy_timeout = ${WRITER_WAIT_MS}; COMMIT; BEGIN IMMEDIATE`)
  } catch (error) {
    endLease(lease)
    if (isSqliteBusyError(error)) {
      trace('lock', { state: 'busy' })
      return undefined
    }
    throw error
  }
  const taken = performance.now()
  trace('lock', { state: 'taken', ...opened.created ? { created: true } : {} })
  try {
    return { value: await leases.run(lease, work) }
  } finally {
    // `lost`: another process took the lock between two of this build's transactions.
    const lost = !lease.held
    endLease(lease)
    trace('lock', { state: 'released', heldMs: Math.round(performance.now() - taken), ...lost ? { lost } : {} })
  }
}

/// Runs `fn` outside any lease, as an answer read must: it never writes through the held connection.
export function outsideWriterLease<T>(fn: () => T): T {
  return leases.exit(fn)
}
