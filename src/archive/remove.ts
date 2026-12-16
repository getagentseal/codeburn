import { existsSync, readdirSync, rmSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { isSqliteBusyError } from '../sqlite.js'
import { archivePath, openSqlite } from './database.js'

/// Deletes the archive folder: the database, its WAL and shared memory, the
/// frames file and the shadow diagnostics. Logs and the session and daily
/// caches live elsewhere and are kept, so the next build starts from the logs.
export function removeArchive(): { removed: boolean; files: number; bytes: number } {
  const path = archivePath()
  const folder = dirname(path)
  if (!existsSync(folder)) return { removed: false, files: 0, bytes: 0 }
  if (existsSync(path)) {
    // A build holds the write lock for its whole step. Deleting under it would
    // leave the build committing into unlinked files until it exits.
    const db = openSqlite(path, false)
    try {
      db.exec('PRAGMA busy_timeout = 0; BEGIN IMMEDIATE; ROLLBACK')
    } catch (error) {
      if (isSqliteBusyError(error)) throw new Error('An archive build is running; quit CodeBurn and try again')
      throw error
    } finally {
      db.close()
    }
  }
  let files = 0
  let bytes = 0
  for (const entry of readdirSync(folder, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue
    files++
    bytes += statSync(join(entry.parentPath, entry.name)).size
  }
  rmSync(folder, { recursive: true, force: true })
  return { removed: true, files, bytes }
}
