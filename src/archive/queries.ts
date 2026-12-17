import type { DatabaseSync } from 'node:sqlite'
import { FrameReader, frameGeneration } from './frame-file.js'
import { adapters } from './adapter.js'
import { openSnapshot, readSnapshot, rows } from './database.js'
import { tables, type Day, type FilterMetrics, type FrameRow, type RuleDelta } from './schema.js'
import type { ArchiveAdapter } from './adapter.js'
import { dayCoverage, oldestAffectedDay, readRanges } from './coverage.js'

const currentFilter = (provider: string) =>
  `(CASE ${provider} ${adapters.map(adapter => `WHEN '${adapter.provider}' THEN ${adapter.filterVersion}`).join(' ')} END)`

const maxFilter = Math.max(...adapters.map(adapter => adapter.filterVersion))

// $max bounds the version from above, so the partial version index finds the older frames without reading the rest.
export const olderFormatSql = (schema: string) => `
  SELECT s.path, count(*) AS frames FROM ${schema}.frames f CROSS JOIN ${schema}.sources s ON s.id=f.source_id
  WHERE f.superseded=0 AND f.filter_version < $max AND ($provider IS NULL OR s.provider=$provider)
    AND f.filter_version < coalesce($version, ${currentFilter('s.provider')})
  GROUP BY s.id`

// Active frames written by an older filter version, optionally only those whose source still exists.
export function olderFormat(db: DatabaseSync, adapter?: Pick<ArchiveAdapter, 'provider' | 'filterVersion'>,
  schema = 'main', present?: (path: string) => boolean) {
  const rows = db.prepare(olderFormatSql(schema)).all({
    provider: adapter?.provider ?? null, version: adapter?.filterVersion ?? null, max: adapter?.filterVersion ?? maxFilter,
  })
  const held = present ? rows.filter(row => present(String(row.path))) : rows
  return { sources: held.length, frames: held.reduce((sum, row) => sum + Number(row.frames), 0) }
}

export function days(path: string, from = '', to = '9999-12-31', provider?: string) {
  return readSnapshot(path, db => {
    const ranges = readRanges(db, provider ?? null)
    const days = db.prepare(`
      SELECT date, sum(calls) AS calls, sum(cost) AS cost,
        sum(inputTokens) AS inputTokens, sum(outputTokens) AS outputTokens,
        sum(cacheReadTokens) AS cacheReadTokens, sum(cacheWriteTokens) AS cacheWriteTokens
      FROM days WHERE ($provider IS NULL OR provider=$provider) AND date BETWEEN $from AND $to
      GROUP BY date ORDER BY date
    `).all({ from, to, provider: provider ?? null }) as Day[]
    const older = new Set(db.prepare(`
      SELECT DISTINCT date FROM calls WHERE counted=1 AND ($provider IS NULL OR provider=$provider)
        AND date BETWEEN $from AND $to AND filter_version < ${currentFilter('provider')}
    `).all({ from, to, provider: provider ?? null }).map(row => row.date))
    const totals = { calls: 0, cost: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
    for (const day of days) {
      for (const key of Object.keys(totals) as (keyof typeof totals)[]) totals[key] += day[key]
    }
    const complete = provider === undefined
      ? [...rows(db.prepare('SELECT complete FROM state'))].every(row => row.complete)
      : !!db.prepare('SELECT complete FROM state WHERE provider=$provider').get({ provider })?.complete
    return {
      days: days.map(day => {
        return { ...day, olderFormat: older.has(day.date), ...dayCoverage(ranges, day.date, complete) }
      }),
      totals: { ...totals, olderFormatDays: older.size }, complete,
      oldestAffectedDay: oldestAffectedDay(ranges, from, to),
    }
  })
}

export function* show(path: string, session: string, turn?: number, provider?: string): Generator<unknown> {
  const db = openSnapshot(path)
  const file = new FrameReader(path, frameGeneration(db))
  try {
    const ranges = db.prepare(`
      SELECT r.frame_id, r.position, r.length FROM line_ranges r
      JOIN frames f ON r.frame_id=f.id JOIN sources s ON f.source_id=s.id
      WHERE ($provider IS NULL OR r.provider=$provider) AND r.session_id=$session AND ($turn IS NULL OR r.turn_number=$turn)
      ORDER BY s.ordinal, s.id, f.start, r.position
    `)
    const frame = db.prepare('SELECT file_offset, file_bytes, compression FROM frames WHERE id=$id')
    let current = -1
    let lines: string[] = []
    for (const row of rows(ranges, { session, turn: turn ?? null, provider: provider ?? null })) {
      if (current !== row.frame_id) {
        current = Number(row.frame_id)
        lines = file.lines(frame.get({ id: current }) as FrameRow)
      }
      const start = Number(row.position)
      for (let index = start; index < start + Number(row.length); index++) yield JSON.parse(lines[index])
    }
  } finally {
    file.close()
    db.close()
  }
}

function tableStats(db: DatabaseSync) {
  let sizes: Map<unknown, unknown> | undefined
  try {
    sizes = new Map(db.prepare(`
      SELECT s.tbl_name, sum(d.pgsize) AS bytes FROM dbstat d
      JOIN sqlite_schema s ON s.name=d.name GROUP BY s.tbl_name
    `).all().map(row => [row.tbl_name, row.bytes]))
  } catch (error) {
    // SQLite builds without the dbstat table, such as Node 22.15's, size only the whole database.
    if (!/dbstat/.test((error as Error).message)) throw error
  }
  const pragma = (name: string) => Number(db.prepare(`PRAGMA ${name}`).get()![name])
  return {
    tables: Object.fromEntries(tables.map(table => {
      const rows = Number(db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n)
      return [table, { rows, bytes: sizes ? Number(sizes.get(table) ?? 0) : null }]
    })),
    databaseBytes: pragma('page_count') * pragma('page_size'),
    tableSizes: sizes ? 'Table sizes are exact.' : 'Table sizes are unavailable in this SQLite build. databaseBytes covers all tables.',
  }
}

function empty() {
  return { lines: 0, bytesIn: 0, bytesKept: 0, bytesDropped: 0, compressedBytes: 0 }
}

function add(target: ReturnType<typeof empty>, delta: RuleDelta) {
  target.lines += delta.lines
  target.bytesIn += delta.bytesIn
  target.bytesKept += delta.bytesKept
  target.bytesDropped += delta.bytesDropped
}

function estimate(target: ReturnType<typeof empty>, delta: RuleDelta, compressed: number, kept: number) {
  if (kept > 0) target.compressedBytes += Math.round(compressed * delta.bytesKept / kept)
}

export function stats(path: string) {
  return readSnapshot(path, db => {
    const totals = empty()
    let unattributedCompressedBytes = 0
    const kinds: Record<string, ReturnType<typeof empty>> = Object.create(null)
    const rules: Record<string, ReturnType<typeof empty>> = Object.create(null)
    for (const adapter of adapters) for (const rule of adapter.filterRules) rules[rule] = empty()
    const codecs = new Set<string>()
    const redactions: Record<string, number> = Object.create(null)
    const frames = db.prepare('SELECT compression, metrics, file_bytes AS bytes FROM frames')
    for (const row of rows(frames)) {
      const metrics = JSON.parse(String(row.metrics)) as FilterMetrics
      const bytes = Number(row.bytes)
      codecs.add(String(row.compression))
      totals.compressedBytes += bytes
      for (const [kind, delta] of Object.entries(metrics.kinds)) {
        add(totals, delta)
        add(kinds[kind] ??= empty(), delta)
      }
      for (const [rule, delta] of Object.entries(metrics.rules)) add(rules[rule] ??= empty(), delta)
      const kept = Object.values(metrics.kinds).reduce((sum, delta) => sum + delta.bytesKept, 0)
      if (kept > 0) {
        for (const [kind, delta] of Object.entries(metrics.kinds)) estimate(kinds[kind], delta, bytes, kept)
        for (const [rule, delta] of Object.entries(metrics.rules)) estimate(rules[rule], delta, bytes, kept)
      } else {
        unattributedCompressedBytes += bytes
      }
      for (const [kind, count] of Object.entries(metrics.redactions)) redactions[kind] = (redactions[kind] ?? 0) + count
    }
    const blobs = db.prepare('SELECT count(*) AS count, total(length(CAST(data AS BLOB))) AS bytes FROM blobs').get()!
    return {
      compression: codecs.size > 1 ? 'mixed' : [...codecs][0] ?? null,
      kinds, rules, redactions, blobs, ...tableStats(db), totals, olderFormat: olderFormat(db),
      compressionRatio: totals.compressedBytes ? totals.bytesIn / totals.compressedBytes : null,
      compressedByteAttribution: 'Kind and rule sizes are estimates based on kept bytes. Totals are exact.',
      unattributedCompressedBytes,
    }
  })
}
