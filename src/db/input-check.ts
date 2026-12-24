import { type BigIntStats, lstatSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { isPathBlocked } from '../sqlite.js'

/** Begins what stands for the stamp of a file that cannot be looked at. */
export const NOT_SEEN = '!'

// Field order is part of the persisted restart fingerprint.
export function inputStamp(s?: BigIntStats, path?: string) {
  // A SQLite reader can create and remove an empty WAL without changing
  // any data. Nonempty to empty still invalidates the previous generation.
  if (s?.size === 0n && path?.endsWith('-wal') && s.isFile()) return '-'
  return s ? [s.mtimeNs, s.ctimeNs, s.dev, s.ino, s.size].join(':') : '-'
}

/**
 * Worker-only fallback for missing native events. Capture the discovered
 * inputs plus nested directory stamps (an addition changes its parent).
 * Never follow directory links or assume a partial listing is complete.
 * A limit or an IO error leaves the normal comparison path in charge.
 */
export function captureInputs(paths: ReadonlyMap<string, string | undefined>, roots: string[]) {
  const stamps = new Map<string, string>()
  const directories = new Map<string, { dev: bigint; ino: bigint; mode: bigint; entries: string }>()
  // A SQLite reader can create and remove sidecars during a long import.
  // When a directory stamp changes, compare its membership as well as all
  // tracked file stamps. Never accept a replaced directory or a new link.
  function listing(dir: string, dirs?: string[]) {
    const names: string[] = []
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) throw new Error('Linked input')
      const path = join(dir, entry.name)
      if (entry.isDirectory()) dirs?.push(path)
      if (entry.isFile() && (entry.name.endsWith('-shm') ||
          (entry.name.endsWith('-wal') && paths.has(path)))) continue
      names.push((entry.isDirectory() ? 'd' : entry.isFile() ? 'f' : 'o') + entry.name)
    }
    return JSON.stringify(names.sort())
  }
  const started = performance.now()
  function record(path: string, baseline?: string) {
    if (stamps.has(path)) return
    if (stamps.size >= 80_000 || performance.now() - started > 3000 || isPathBlocked(path)) {
      throw new Error('Input coverage unavailable')
    }
    // Keep the discovery timestamp so an edit before capture cannot
    // silently become the baseline for an older publication.
    if (baseline !== undefined) {
      stamps.set(path, baseline)
      return
    }
    const s = lstatSync(path, { bigint: true, throwIfNoEntry: false })
    if (s?.isSymbolicLink()) throw new Error('Linked input')
    stamps.set(path, paths.get(path) ?? inputStamp(s, path))
    return s
  }
  try {
    const dirs = [...roots]
    for (const dir of dirs) {
      const s = record(dir)
      if (!s?.isDirectory()) continue
      directories.set(dir, { dev: s.dev, ino: s.ino, mode: s.mode, entries: listing(dir, dirs) })
    }
    for (const [path, baseline] of paths) record(path, baseline)
  } catch { return }

  return () => {
    try {
      for (const [path, prev] of stamps) {
        const s = lstatSync(path, { bigint: true, throwIfNoEntry: false })
        if (s?.isSymbolicLink()) return false
        if (inputStamp(s, path) === prev) continue
        const dir = directories.get(path)
        if (!dir || !s?.isDirectory() || s.dev !== dir.dev || s.ino !== dir.ino || s.mode !== dir.mode ||
            listing(path) !== dir.entries) return false
      }
      return true
    } catch { return false }
  }
}
