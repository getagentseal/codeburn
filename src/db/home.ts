import { homedir } from 'node:os'
import { posix, win32 } from 'node:path'

/** The one home of the database, outside the cache folder: it holds sessions whose log is gone, so nothing that
 * empties a cache may take it along. Never change a path here. An older CodeBurn looks in the old place, and a
 * machine would hold two files. */
export function databaseHome(system: string = process.platform, env: NodeJS.ProcessEnv = process.env, home = homedir()): string {
  if (system === 'darwin') return posix.join(home, 'Library', 'Application Support', 'CodeBurn', 'Data', 'usage.sqlite')
  // A relative value would name another file from every working folder. The XDG rules say to ignore one.
  if (system === 'win32') {
    const local = env['LOCALAPPDATA']
    return win32.join(local && win32.isAbsolute(local) ? local : win32.join(home, 'AppData', 'Local'), 'CodeBurn', 'Data', 'usage.sqlite')
  }
  const data = env['XDG_DATA_HOME']
  return posix.join(data && posix.isAbsolute(data) ? data : posix.join(home, '.local', 'share'), 'codeburn', 'usage.sqlite')
}

/** CODEBURN_DB_PATH is for tests and measurements only. */
export function databasePath(): string {
  return process.env['CODEBURN_DB_PATH'] || databaseHome()
}

let chosen = false

/** For this process. The `db` commands ask for the database by their name. */
export function useDatabase(): void {
  chosen = true
}

/** Off unless a `db` command runs or a test names a file. That a process reads for the database, or from it, does not
 * mean that it may write to it. */
export function databaseOn(): boolean {
  return chosen || !!process.env['CODEBURN_DB_PATH']
}

let allowed: (() => boolean) | undefined

/** One process writes: the one that holds the worker lock, and in its place the one it started for a full pass.
 * Asked again before every transaction. */
export function mayWrite(): boolean {
  return allowed?.() ?? false
}

/** For the lock and for the process of a full pass. Returns what sets it back. */
export function allowWriting(still: () => boolean): () => void {
  const before = allowed
  allowed = still
  return () => { allowed = before }
}
