import { mkdirSync, utimesSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { archivePath, readSnapshot } from '../../src/archive/database.js'
import { tables } from '../../src/archive/schema.js'
import { at, jsonl, prompt, reply } from '../fixtures/archive.js'

// Columns that name where a row sits (row ids, file offsets, step times and the cache section a tool's step copied),
// not what it holds.
const placement = new Set(['id', 'frame_id', 'file_offset', 'step_started_at', 'step_completed_at', 'copy_note'])

/// Every table of the notebook, row for row, with sources named by path: two builds of the same logs hold the same.
export function notebookContent(): Record<string, string[]> {
  return readSnapshot(archivePath(), db => {
    const paths = new Map(db.prepare('SELECT id, path FROM sources').all().map(row => [Number(row.id), String(row.path)]))
    // A log found between two stored ones takes a rank between theirs: only the order of the ranks counts.
    const ranks = new Map(db.prepare('SELECT id, rank() OVER (PARTITION BY provider ORDER BY ordinal) AS rank FROM sources').all()
      .map(row => [Number(row.id), Number(row.rank)]))
    return Object.fromEntries(tables.map(table => [table, db.prepare(`SELECT * FROM ${table}`).all().map(row => {
      const named: Record<string, unknown> = {}
      for (const [key, value] of Object.entries(row)) {
        if (placement.has(key)) continue
        named[key] = key === 'source_id' ? paths.get(Number(value))
          : key === 'ordinal' && table === 'sources' ? ranks.get(Number(row.id))
          // A resumed log names the logs it continues by row id.
          : key === 'metadata' && table === 'status_sources' ? ownersByPath(String(value), paths)
          : value instanceof Uint8Array ? Buffer.from(value).toString('base64') : value
      }
      return JSON.stringify(named)
    }).sort()]))
  })
}

function ownersByPath(metadata: string, paths: Map<number, string>) {
  const parsed = JSON.parse(metadata) as { owners?: number[] }
  if (parsed.owners) parsed.owners = parsed.owners.map(id => paths.get(id)) as never
  return JSON.stringify(parsed)
}

/// Older Claude logs in a second project, one call each, last written on the day of their call.
export function fillerLogs(count: number, firstDaysAgo = 20) {
  const dir = join(process.env.CLAUDE_CONFIG_DIR!, 'projects', 'filler')
  mkdirSync(dir, { recursive: true })
  for (let index = 0; index < count; index++) {
    const daysAgo = firstDaysAgo + index
    const path = join(dir, `filler-${index}.jsonl`)
    writeFileSync(path, jsonl(
      { ...prompt(`f${index}`, at(daysAgo, 10)), sessionId: `filler-${index}` },
      { ...reply(`f${index}r`, 10 + index, at(daysAgo, 10, 1)), sessionId: `filler-${index}` },
    ))
    const time = new Date(at(daysAgo, 11))
    utimesSync(path, time, time)
  }
}
