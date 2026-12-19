import type { DatabaseSync } from 'node:sqlite'
import { cachedProjects } from '../parser.js'
import { computeEnvFingerprint, emptyCache, type CachedFile, type SessionCache } from '../session-cache.js'
import type { ArchiveAdapter } from './adapter.js'
import { dateOf } from './coverage.js'
import { rows } from './database.js'
import type { FrameRow } from './schema.js'
import { buildStatusDays } from './status-days.js'
import { decodeDetail, encode } from './status-derive.js'
import { dayWriter } from './status-facts.js'

type FrameLines = (frame: Pick<FrameRow, 'compression' | 'file_offset' | 'file_bytes'>) => string[]
type Stored = { path: string; file: CachedFile }

/**
 * Status rows of a tool other than Claude: each changed source's stored lines
 * rebuild its session cache entries, kept as one status turn per entry, and
 * the day facts a report would sum from them.
 */
export async function deriveToolStatus(db: DatabaseSync, adapter: ArchiveAdapter, counts: Record<string, number>, fresh: boolean, frameLines: FrameLines) {
  const { provider } = adapter
  const frames = db.prepare('SELECT compression, file_offset, file_bytes FROM frames WHERE source_id=$id AND superseded=0 ORDER BY start')
  const clear = ['status_days', 'status_turns', 'status_sessions'].map(table => db.prepare(`DELETE FROM ${table} WHERE source_id=$id`))
  const entry = db.prepare(`INSERT INTO status_turns (source_id, first_day, last_day, ordinal, data)
    VALUES ($id, $first, $last, $ordinal, $data)`)
  const save = db.prepare('INSERT OR REPLACE INTO status_sources (source_id, metadata, resume) VALUES ($id, $metadata, NULL)')
  const writeDays = dayWriter(db, provider)
  const changed = fresh ? '' : 'AND (id IN (SELECT id FROM written_sources) OR id NOT IN (SELECT source_id FROM status_sources))'
  const env = computeEnvFingerprint(provider)
  for (const row of db.prepare(`SELECT id, path FROM sources WHERE provider=$provider ${changed}`).all({ provider })) {
    const id = Number(row.id)
    for (const statement of clear) statement.run({ id })
    const lines = [...rows(frames, { id })].flatMap(frame => frameLines(frame as unknown as FrameRow).map(line => JSON.parse(line) as unknown))
    const files = adapter.cachedFiles!(String(row.path), lines)
    let ordinal = 0
    for (const [path, file] of Object.entries(files)) {
      const dates = file.turns.flatMap(turn => turn.calls.map(call => dateOf(call.timestamp) ?? dateOf(turn.timestamp) ?? '')).sort()
      entry.run({ id, ordinal: ordinal++, first: dates[0] ?? '', last: dates.at(-1) ?? '', data: encode({ path, file } satisfies Stored) })
      counts.status_turns++
    }
    counts.status_days += writeDays(id, 0, buildStatusDays(await cachedProjects(provider, files)))
    const durable = adapter.durableSection?.(String(row.path), lines) ?? false
    save.run({ id, metadata: JSON.stringify({ env, entries: ordinal, ...durable ? { durable } : {} }) })
    counts.status_sources++
  }
}

/// A tool's session cache section as the archive stored it, or why it cannot stand in for the tool's own.
export function storedToolCache(db: DatabaseSync, provider: string): SessionCache | { reason: string } {
  const env = computeEnvFingerprint(provider)
  const sources = db.prepare(`SELECT json_extract(metadata, '$.env') AS env, json_extract(metadata, '$.durable') AS durable
    FROM sources LEFT JOIN status_sources ON source_id=id WHERE provider=$provider`).all({ provider })
  if (sources.some(source => source.env === null)) return { reason: 'source-without-status' }
  // The tool reads its logs differently now (a new parse version or setting).
  if (sources.some(source => source.env !== env)) return { reason: 'stale-tool-parse' }
  const cache = emptyCache()
  const files: Record<string, CachedFile> = {}
  // A durable section's entries are read with no source left, as from the tool's own cache.
  cache.providers[provider] = { envFingerprint: env, files, ...sources.some(source => source.durable === 1) ? { durable: true } : {} }
  for (const row of rows(db.prepare(`SELECT t.data FROM status_turns t JOIN sources s ON s.id=t.source_id
    WHERE s.provider=$provider ORDER BY s.ordinal, t.ordinal`), { provider })) {
    const { path, file } = decodeDetail<Stored>(row.data as string | Uint8Array)
    files[path] = file
  }
  return cache
}
