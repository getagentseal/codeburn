import { createHash } from 'node:crypto'
import { statSync, type Stats } from 'node:fs'
import { stat } from 'node:fs/promises'
import { dirname, sep } from 'node:path'
import { archivePath } from '../archive/database.js'
import { mapWithConcurrency } from '../fs-utils.js'
import type { ArchiveInputs } from '../parser.js'
import { isAbsentFile, type FileFingerprint } from '../session-cache.js'

type Files = Map<string, FileFingerprint>
export type ArchiveAnswer = Pick<ArchiveInputs, 'tails' | 'fingerprint'> & { version: string }
const POLL_ALL_LIMIT = 128

export function sourceFingerprint() {
  const hash = createHash('sha256')
  return {
    add(path: string, { dev, ino, mtimeMs, size }: Pick<Stats, 'dev' | 'ino' | 'mtimeMs' | 'size'>) {
      hash.update(`${path}\0${dev}:${ino}:${mtimeMs}:${size}\0`)
    },
    digest: () => hash.digest('hex'),
  }
}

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

function unchanged(saved: FileFingerprint, { dev, ino, mtimeMs, size }: Stats) {
  return dev === saved.dev && ino === saved.ino && size === saved.sizeBytes && mtimeMs === saved.mtimeMs
}

export function unchangedTails({ tails }: ArchiveAnswer): boolean {
  try {
    for (const [path, saved] of tails) {
      // A file that was missing when read holds while it stays missing.
      const absent = isAbsentFile(saved)
      const info = statSync(path, { throwIfNoEntry: !absent })
      if (info ? !unchanged(saved, info) : !absent) return false
    }
    return true
  } catch {
    return false
  }
}

export function pollInputs(read: ArchiveInputs, roots: string[], started: number): boolean {
  if (!roots.length) return false
  const dirs = new Set(roots)
  for (const [path, saved] of read.recent) read.tails.set(path, saved)
  for (const files of [read.tails, read.inactive]) {
    for (const path of files.keys()) {
      if (!roots.some(root => path.startsWith(root + sep))) return false
      for (let dir = dirname(path); !dirs.has(dir); dir = dirname(dir)) dirs.add(dir)
    }
  }
  if (read.inactive.size <= POLL_ALL_LIMIT) {
    for (const [path, saved] of read.inactive) read.tails.set(path, saved)
  }
  try {
    for (const path of dirs) {
      const { dev, ino, mtimeMs, size } = statSync(path)
      if (mtimeMs >= started) return false
      read.tails.set(path, { dev, ino, mtimeMs, sizeBytes: size })
    }
    return true
  } catch {
    return false
  }
}

// All resident periods share one scan. When a cold session resumes, older
// periods must also lose any cached history or lifetime totals.
export function inactivePoller(live: () => boolean) {
  let files: Files | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let revision = 0

  function stop() {
    clearTimeout(timer)
    timer = undefined
    files = undefined
    revision++
  }

  async function sweep() {
    const current = files
    if (!current || !live()) return stop()
    try {
      await mapWithConcurrency([...current], 16, async ([path, saved]) => {
        if (files !== current) return
        const info = await stat(path)
        if (files === current && !unchanged(saved, info)) stop()
      })
    } catch {
      if (files === current) stop()
    }
    if (files === current) timer = setTimeout(sweep, 4000).unref()
  }

  return {
    stop,
    current: () => revision,
    track(inactive: Files) {
      if (files && (files.size !== inactive.size || [...inactive.keys()].some(path => !files!.has(path)))) stop()
      if (!files && inactive.size > POLL_ALL_LIMIT) {
        files = inactive
        timer = setTimeout(sweep, 4000).unref()
      }
      return revision
    },
  }
}
