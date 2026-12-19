import { FrameReader, frameGeneration, invalidLocations } from './frame-file.js'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import type { DatabaseSync } from 'node:sqlite'
import { openWriter, rows, validateSnapshot } from './database.js'
import { getAdapter } from './adapter.js'
import { derive } from './derive.js'
import { derivedTables, factTables, tables, type SourceRow } from './schema.js'
import { prepareSql } from './commit-sql.js'
import { replayFrames } from './replay.js'
import { derivationKey } from './writer.js'
import { Indexer } from './indexer.js'
import { olderFormat } from './queries.js'
import { decompress } from './codec.js'

function difference(db: DatabaseSync, table: string) {
  // Equal rows may occur more than once for tools without an ID on the same line.
  const columns = db.prepare(`PRAGMA main.table_xinfo(${table})`).all().map(row => row.name)
  const grouped = (name: string) => `SELECT *, count(*) FROM ${name}.${table} GROUP BY ${columns.join(', ')}`
  const result = db.prepare(`
    WITH actual AS (${grouped('stored')}), expected AS (${grouped('main')})
    SELECT (SELECT count(*) FROM (SELECT * FROM actual EXCEPT SELECT * FROM expected))
         + (SELECT count(*) FROM (SELECT * FROM expected EXCEPT SELECT * FROM actual)) AS n
  `).get()!
  return Number(result.n)
}

function danglingPointers(db: DatabaseSync) {
  let total = 0
  for (const table of [...factTables, 'line_ranges']) {
    const row = db.prepare(`
      SELECT count(*) AS n FROM stored.${table} r LEFT JOIN stored.frames f ON r.frame_id=f.id
      WHERE f.id IS NULL OR f.superseded OR r.position<0
      OR r.position+${table === 'line_ranges' ? 'r.length' : '1'}>f.line_count
    `).get()!
    total += Number(row.n)
  }
  return total
}

/** Every status record that points at a stored line must name a line its frame holds. */
function invalidStatusRecords(db: DatabaseSync) {
  let invalid = 0
  for (const frame of rows(db.prepare('SELECT status, compression, line_count FROM stored.frames WHERE superseded=0 AND status IS NOT NULL'))) {
    try {
      const data = frame.status as string | Uint8Array
      const text = typeof data === 'string' ? data : decompress(data, frame.compression as 'zstd' | 'gzip').toString('utf8')
      for (const record of JSON.parse(text) as unknown[]) {
        if (typeof record === 'number' && !(Number.isInteger(record) && record >= 0 && record < Number(frame.line_count))) invalid++
      }
    } catch {
      invalid++
    }
  }
  return invalid
}

export function verify(path: string, resolve = getAdapter) {
  const replay = openWriter(':memory:')
  const db = replay.db
  let file: FrameReader | undefined
  db.exec('PRAGMA busy_timeout = 5000')
  const rowsWritten = Object.fromEntries(tables.map(table => [table, 0]))
  const sql = prepareSql(db, rowsWritten)
  const checks: Record<string, number> = {
    invalidJson: 0, invalidFrames: 0, invalidBlobs: 0, missingBlobs: 0, invalidOffsets: 0, invalidStates: 0, invalidPointers: 0,
    staleDerivationKeys: 0, olderFramesWithLogs: 0, invalidStatusRecords: 0,
  }
  try {
    db.prepare('ATTACH DATABASE $uri AS stored').run({ uri: pathToFileURL(path).href + '?mode=ro' })
    validateSnapshot(db, path, 'stored')
    file = new FrameReader(path, frameGeneration(db, 'stored'))
    db.exec(`INSERT INTO main.sources (id, provider, path, ordinal, cursor, translator_state)
      SELECT id, provider, path, ordinal, cursor, translator_state FROM stored.sources`)
    const sources = new Map<number, SourceRow>()
    for (const row of rows(db.prepare('SELECT * FROM main.sources'))) sources.set(Number(row.id), row as SourceRow)
    const hashes = new Set<string>()
    for (const row of rows(db.prepare('SELECT * FROM stored.blobs'))) {
      if (createHash('sha256').update(String(row.data)).digest('hex') !== row.hash) checks.invalidBlobs++
      hashes.add(String(row.hash))
    }
    db.exec(`
      INSERT INTO main.frames (id, source_id, start, end, filter_version, line_count, compression, metrics, file_offset, file_bytes)
      SELECT id, source_id, start, end, filter_version, line_count, '', '{}', file_offset, file_bytes
      FROM stored.frames WHERE superseded=0`)
    const diagnostics = { invalidFrames: 0, invalidJson: 0, invalidOffsets: 0, invalidStates: 0, missingBlobs: 0, hashes }
    const providers = db.prepare('SELECT provider FROM stored.state UNION SELECT provider FROM stored.sources')
    for (const row of rows(providers)) {
      const provider = String(row.provider)
      const adapter = resolve(provider)
      const state = db.prepare('SELECT derivation_key FROM stored.state WHERE provider=$provider').get({ provider })
      if (state?.derivation_key !== derivationKey(adapter)) checks.staleDerivationKeys++
      checks.olderFramesWithLogs += olderFormat(db, adapter, 'stored', existsSync).frames
      const providerSources = new Map([...sources].filter(([, source]) => source.provider === provider))
      const indexer = new Indexer(sql, rowsWritten, adapter.translatorVersion, 0)
      replayFrames(db, indexer, providerSources, adapter, file, diagnostics)
    }
    checks.invalidStates = diagnostics.invalidStates
    checks.invalidFrames = diagnostics.invalidFrames
    checks.invalidJson = diagnostics.invalidJson
    checks.invalidOffsets = diagnostics.invalidOffsets
    checks.invalidFileOffsets = invalidLocations(db, 'stored')
    checks.invalidStatusRecords = invalidStatusRecords(db)
    checks.missingBlobs = diagnostics.missingBlobs
    derive(db, true, false, undefined)
    checks.invalidPointers = danglingPointers(db)
    for (const table of derivedTables) checks[table] = difference(db, table)
    return checks
  } finally {
    file?.close()
    db.close()
  }
}
