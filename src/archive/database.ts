import { mkdirSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import type { DatabaseSync, SQLInputValue, StatementSync } from 'node:sqlite'
import { getCodeburnCacheDir } from '../cache-dir.js'
import { isSqliteAvailable, isSqliteBusyError } from '../sqlite.js'
import { FrameReader, FrameWriter } from './frame-file.js'
import { ARCHIVE_APPLICATION_ID, migrateV1, migrateV2, migrateV3, migrateV4, migrateV5, migrateV6, migrateV7, migrateV8, migrateV9, migrateV10, migrateV11, migrateV13, statusTables, SCHEMA_VERSION, schema, tablesBefore, type FrameRow } from './schema.js'

function backfillLastStoredAt(db: DatabaseSync, path: string) {
  const reader = new FrameReader(path)
  try {
    const sources = db.prepare(`SELECT s.id, s.cursor FROM sources s
      WHERE s.provider='claude' AND json_type(s.cursor, '$.lastStoredAt') IS NULL`).iterate()
    const frames = db.prepare(`SELECT file_offset, file_bytes, compression FROM frames
      WHERE source_id=$source_id AND superseded=0 AND line_count>0 ORDER BY start DESC`)
    const update = db.prepare('UPDATE sources SET cursor=$cursor WHERE id=$id')
    for (const source of sources) {
      let timestamp: string | undefined
      for (const frame of frames.iterate({ source_id: source.id })) {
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
  return version
}

export function openWriter(path: string) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const db = openSqlite(path, false)
  try {
    db.exec('PRAGMA foreign_keys = ON')
    validate(db, path)
    db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA cache_size = -16384; PRAGMA temp_store = FILE; BEGIN IMMEDIATE')
    const version = validate(db, path)
    const created = version === 0
    if (created) {
      // Publish an empty snapshot first so readers can query during the first import.
      db.exec(schema)
      db.exec('COMMIT; BEGIN IMMEDIATE')
    } else {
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
      if (version <= 5) {
        db.exec(migrateV5)
        backfillLastStoredAt(db, path)
      }
      if (version <= 6) db.exec(migrateV6)
      if (version <= 7) db.exec(migrateV7)
      if (version <= 8) db.exec(migrateV8)
      if (version <= 9) db.exec(migrateV9)
      if (version <= 10) db.exec(migrateV10)
      if (version <= 11) db.exec(migrateV11)
      if (version <= 13) {
        // Only the status projection changed. Keep the translated facts and immutable frame inputs.
        for (const table of statusTables) db.exec(`DROP TABLE IF EXISTS ${table}`)
        db.exec(migrateV13)
      }
      if (Number(db.prepare('PRAGMA application_id').get()!.application_id) === 0) {
        db.exec(`PRAGMA application_id = ${ARCHIVE_APPLICATION_ID}`)
      }
    }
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
