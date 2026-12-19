import { statfsSync } from 'node:fs'
import { dirname } from 'node:path'

const MiB = 1024 * 1024

/// Free bytes a build step needs before it starts: a step writes whole logs, its frames and their rows, and the
/// notebook stops short of filling the disk the rest of the machine needs.
export const STEP_MIN_FREE = 128 * MiB
/// Room kept free beside what a compaction or vacuum is about to write.
export const COMPACT_MARGIN = 64 * MiB

let probe: ((folder: string) => number) | undefined

/// Tests only: answers free bytes in place of the file system.
export function setFreeSpaceProbe(next: ((folder: string) => number) | undefined): void {
  probe = next
}

/// Free bytes a non-root process may use on the disk holding `path`'s folder; Infinity when the system cannot say,
/// so an unknown never stops a build.
export function freeBytes(path: string): number {
  const folder = dirname(path)
  if (probe) return probe(folder)
  try {
    const stats = statfsSync(folder)
    return Number(stats.bavail) * Number(stats.bsize)
  } catch {
    return Infinity
  }
}

export class DiskFullError extends Error {
  readonly code = 'ENOSPC'
  constructor(readonly free: number, readonly need: number) {
    super(`No room to write the notebook: ${Math.floor(free / MiB)} MiB free, ${Math.ceil(need / MiB)} MiB needed`)
  }
}

/// Throws DiskFullError when the disk holding `path` has less than `need` bytes free.
export function ensureRoom(path: string, need = STEP_MIN_FREE): void {
  const free = freeBytes(path)
  if (free < need) throw new DiskFullError(free, need)
}

const SQLITE_FULL = 13
const SQLITE_IOERR = 10

/// A write the disk had no room for: ENOSPC or a quota from the file system, SQLITE_FULL from SQLite, or a SQLite I/O
/// error while the disk holding `path` is below a step's room (SQLite reports a failed WAL write as an I/O error).
export function isDiskFull(error: unknown, path?: string): boolean {
  if (error instanceof DiskFullError) return true
  const { code, errcode, message = '' } = (error ?? {}) as { code?: unknown; errcode?: unknown; message?: string }
  if (code === 'ENOSPC' || code === 'EDQUOT') return true
  const primary = typeof errcode === 'number' ? errcode & 0xff : undefined
  if (primary === SQLITE_FULL || /database or disk is full/.test(message)) return true
  return primary === SQLITE_IOERR && path !== undefined && freeBytes(path) < STEP_MIN_FREE
}
