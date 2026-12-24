// Some hosts cannot deliver file events (for example macOS EMFILE). A small
// tree can still be checked before serving a cached report. Unknown or costly
// input trees must be read through the normal parser.
import { lstatSync, opendirSync } from 'node:fs'
import { join } from 'node:path'

const MAX_FILES = 1024
const MAX_MS = 20

function sample(roots: ReadonlySet<string>): Map<string, string> | undefined {
  const end = performance.now() + MAX_MS
  const files = new Map<string, string>()
  function visit(path: string, root: boolean): boolean {
    if (files.has(path)) return true
    if (files.size >= MAX_FILES || performance.now() > end) return false
    const st = lstatSync(path, { bigint: true, throwIfNoEntry: false })
    if (!st) {
      files.set(path, '-')
      return true
    }
    if (!st.isFile() && !st.isDirectory()) return false
    files.set(path, [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join(':'))
    if (st.isFile()) {
      // A file root may be a database. Writes to its WAL can leave the main
      // file untouched. Directory roots already enumerate their sidecars.
      return !root || (visit(path + '-wal', false) && visit(path + '-journal', false))
    }
    const dir = opendirSync(path)
    try {
      for (let entry = dir.readSync(); entry; entry = dir.readSync()) {
        if (!visit(join(path, entry.name), false)) return false
      }
    } finally { dir.closeSync() }
    return true
  }
  try {
    for (const root of roots) if (!visit(root, true)) return
    return files
  } catch { return }
}

export function sampleServeInputs(roots: ReadonlySet<string>) {
  let previous: Map<string, string> | undefined
  let changedAt = 0
  return (since: number): boolean => {
    const current = sample(roots)
    const unchanged = current && previous && current.size === previous.size &&
      [...current].every(([path, value]) => previous!.get(path) === value)
    if (!unchanged) changedAt = Math.max(changedAt, since, Date.now())
    previous = current
    return !!unchanged && changedAt < since
  }
}
