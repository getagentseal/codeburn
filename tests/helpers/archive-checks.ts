import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect } from 'vitest'
import { archivePath, readSnapshot } from '../../src/archive/database.js'
import { verify } from '../../src/archive/verify.js'

const relative = (path: string) => path.slice(process.env.HOME!.length)

/// Stored lines per log in the frames in use, and those frames that start at the same offset twice.
export function storedLines() {
  return readSnapshot(archivePath(), db => ({
    lines: Object.fromEntries(db.prepare(`SELECT s.path, sum(f.line_count) AS n FROM frames f JOIN sources s ON s.id=f.source_id
      WHERE f.superseded IN (0, 2) GROUP BY s.path`).all().map(row => [relative(String(row.path)), Number(row.n)])),
    duplicates: Number(db.prepare(`SELECT count(*) AS n FROM (SELECT source_id, start FROM frames WHERE superseded IN (0, 2)
      GROUP BY source_id, start HAVING count(*) > 1)`).get()!.n),
  }))
}

/// Lines per log under a projects folder.
export function logLines(projects: string) {
  return Object.fromEntries(readdirSync(projects, { recursive: true }).map(String).filter(name => name.endsWith('.jsonl'))
    .map(name => [relative(join(projects, name)), readFileSync(join(projects, name), 'utf8').split('\n').filter(Boolean).length]))
}

/// Verify finds nothing, no frame is stored twice and every log line is stored once.
export function expectClean(projects: string) {
  expect(Object.entries(verify(archivePath())).filter(([, value]) => value !== 0)).toEqual([])
  const stored = storedLines()
  expect(stored.duplicates).toBe(0)
  expect(stored.lines).toEqual(logLines(projects))
}
