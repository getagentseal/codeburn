import { statSync } from 'node:fs'
import { dirname, sep } from 'node:path'
import { archivePath } from '../archive/database.js'
import type { FileFingerprint } from '../session-cache.js'

export type ArchiveAnswer = { version: string; paths: Set<string>; tails: Map<string, FileFingerprint> }

export function archiveChangeNumber() {
  let previous: string | undefined
  let change = 0
  return (): number | undefined => {
    try {
      const path = archivePath()
      const db = statSync(path, { bigint: true })
      const wal = statSync(path + '-wal', { bigint: true, throwIfNoEntry: false })
      // A reader may create an empty WAL. Only a nonempty one can carry commits.
      const stamp = [db.dev, db.ino, db.size, db.ctimeNs, ...(wal?.size ? [wal.ino, wal.size, wal.ctimeNs] : [])].join(':')
      if (stamp !== previous) change++
      previous = stamp
      return change
    } catch {
      previous = undefined
      return undefined
    }
  }
}

export function unchangedTails({ tails }: ArchiveAnswer): boolean {
  try {
    for (const [path, saved] of tails) {
      const { dev, ino, size, mtimeMs } = statSync(path)
      if (dev !== saved.dev || ino !== saved.ino || size !== saved.sizeBytes || mtimeMs !== saved.mtimeMs) return false
    }
    return true
  } catch {
    return false
  }
}

// A large archive cannot afford a full stat sweep per poll. Bound the blind
// interval for a previously inactive session that receives its first append.
export const POLL_CAP_MS = 5_000
const POLL_ALL_LIMIT = 128

export function pollInputs(read: ArchiveAnswer, roots: string[], started: number): boolean {
  const inputs = new Set(roots)
  for (const path of read.paths) {
    if (!roots.some(root => path.startsWith(root + sep))) return false
    for (let dir = dirname(path); !inputs.has(dir); dir = dirname(dir)) inputs.add(dir)
  }
  if (read.paths.size <= POLL_ALL_LIMIT) {
    for (const path of read.paths) if (!read.tails.has(path)) inputs.add(path)
  }
  try {
    for (const path of inputs) {
      const { dev, ino, mtimeMs, size } = statSync(path)
      if (mtimeMs >= started) return false
      read.tails.set(path, { dev, ino, mtimeMs, sizeBytes: size })
    }
    return true
  } catch {
    return false
  }
}
