import { closeSync, lstatSync, mkdirSync, openSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, join, resolve } from 'node:path'
import { isSqliteAvailable, isSqliteBusyError } from '../sqlite.js'
import { allowWriting } from './home.js'

/** `stands`: the file that is locked is still the one another worker would find. */
export type WorkerLock = { stands(): boolean; release(): void }

/**
 * Elect one background worker per usage database without holding a write
 * transaction on the usage database itself. SQLite takes an OS file lock on
 * an empty sibling file. A crash drops the lock even during a long synchronous
 * import. Never unlink the file on release: another process may already have
 * opened that inode. Only contention returns null. Setup errors propagate.
 * Whoever holds the lock may write, and nobody else.
 */
export function acquireWorkerLock(path: string): WorkerLock | null {
  if (!isSqliteAvailable()) throw new Error('SQLite is unavailable in this Node version')
  const target = resolve(path)
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
  const file = join(realpathSync(dirname(target)), basename(target) + '.worker.lock')
  try {
    closeSync(openSync(file, 'wx', 0o600))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
  const stat = lstatSync(file)
  if (!stat.isFile() || stat.nlink !== 1 || stat.size !== 0) throw new Error('Expected a private empty worker lock file')
  // An empty lock never has sidecars. Do not recover an unrelated journal.
  for (const suffix of ['-journal', '-wal', '-shm']) {
    if (lstatSync(file + suffix, { throwIfNoEntry: false })) throw new Error('Unexpected worker lock sidecar')
  }

  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite')
  const db = new DatabaseSync(file)
  try {
    // IMMEDIATE reserves the sole writer slot while contenders briefly
    // read the header. EXCLUSIVE can make every simultaneous starter back
    // off when another reader prevents the winner's lock upgrade.
    db.exec('PRAGMA busy_timeout = 0; PRAGMA journal_mode = MEMORY; BEGIN IMMEDIATE')
  } catch (error) {
    db.close()
    if (isSqliteBusyError(error)) return null
    throw error
  }

  let held = true
  const number = () => { const info = lstatSync(file, { bigint: true, throwIfNoEntry: false }); return info && `${info.dev} ${info.ino}` }
  const own = number()
  const giveBack = allowWriting(() => held)
  return {
    stands: () => number() === own,
    release() {
      if (!held) return
      held = false
      giveBack()
      db.close()
    },
  }
}
