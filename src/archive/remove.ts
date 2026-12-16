import { existsSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { isSqliteBusyError } from '../sqlite.js'
import { archivePath, openSqlite } from './database.js'

const IN_USE = new Set(['EBUSY', 'EPERM', 'EACCES'])

/// Deletes the archive folder: the database, its WAL and shared memory, the
/// frames file and the shadow diagnostics. Logs and the session and daily
/// caches live elsewhere and are kept, so the next build starts from the logs.
export function removeArchive(): { removed: boolean; files: number; bytes: number } {
  const path = archivePath()
  const folder = dirname(path)
  const parent = dirname(folder)
  // A removal an open file stopped halfway on Windows finishes now.
  if (existsSync(parent)) {
    for (const entry of readdirSync(parent)) {
      if (!entry.startsWith(basename(folder) + '.removing-')) continue
      try { rmSync(join(parent, entry), { recursive: true, force: true, maxRetries: 5 }) } catch { /* still held; the next removal tries again */ }
    }
  }
  if (!existsSync(folder)) return { removed: false, files: 0, bytes: 0 }
  if (existsSync(path)) {
    // A build holds the write lock for its whole step. Deleting under it would
    // leave the build committing into unlinked files until it exits. An archive
    // too damaged to lock has no build running in it and is removed all the same.
    let db
    try {
      db = openSqlite(path, false)
      db.exec('PRAGMA busy_timeout = 0; BEGIN IMMEDIATE; ROLLBACK')
    } catch (error) {
      if (isSqliteBusyError(error)) throw new Error('An archive build is running; quit CodeBurn and try again')
    } finally {
      db?.close()
    }
  }
  let files = 0
  let bytes = 0
  for (const entry of readdirSync(folder, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue
    files++
    bytes += statSync(join(entry.parentPath, entry.name)).size
  }
  // One rename takes the whole folder away first. Windows refuses it while any
  // process holds a file inside open, and then nothing has been deleted.
  const removing = join(parent, `${basename(folder)}.removing-${process.pid}-${Date.now()}`)
  try {
    renameSync(folder, removing)
  } catch (error) {
    if (IN_USE.has((error as NodeJS.ErrnoException).code ?? '')) throw new Error('The archive is in use; quit CodeBurn and try again')
    throw error
  }
  rmSync(removing, { recursive: true, force: true, maxRetries: 5 })
  return { removed: true, files, bytes }
}
