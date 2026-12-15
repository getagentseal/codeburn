import type { DatabaseSync } from 'node:sqlite'
import type { Call, Fact, FactTable, Tool } from './schema.js'

type Facts = {
  turns: Fact
  calls: Fact & Call & { group_id: string | null; cwd: string | null; date: string | null }
  tool_uses: Fact & Tool
  edits: Fact & { path: string | null }
  errors: Fact & { kind: string }
}

const callDefaults = { weight: 1, surface: null, entrypoint: null, service_tier: null, billing: null, billing_evidence: null, account: null }

function insertFact<T extends FactTable>(db: DatabaseSync, counts: Record<string, number>, table: T) {
  const base = ['provider', 'source_id', 'session_id', 'turn_number', 'event_id', 'timestamp',
    'frame_id', 'position', 'filter_version', 'translator_version', 'counted'] as const
  const extra: Record<FactTable, readonly string[]> = {
    turns: [],
    calls: ['group_id', 'cwd', 'date', 'model', 'cost', 'input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens', 'weight',
      'surface', 'entrypoint', 'service_tier', 'billing', 'billing_evidence', 'account'],
    tool_uses: ['name', 'path'],
    edits: ['path'],
    errors: ['kind'],
  }
  const keys = [...base, ...extra[table]]
  const insert = db.prepare(`INSERT INTO ${table} (${keys.join(', ')}) VALUES (${keys.map(key => '$' + key).join(', ')})`)
  return (row: Facts[T], counted = 1) => {
    insert.run({ ...(table === 'calls' ? callDefaults : {}), ...row, counted })
    counts[table]++
  }
}

export function prepareSql(db: DatabaseSync, counts: Record<string, number>) {
  db.exec(`
    CREATE TEMP TABLE written_sources (id INTEGER PRIMARY KEY);
    CREATE TEMP TABLE written_sessions (
      source_id INTEGER, session_id TEXT, PRIMARY KEY (source_id, session_id)
    ) WITHOUT ROWID;
  `)
  return {
    writtenSource: db.prepare('INSERT OR IGNORE INTO written_sources (id) VALUES ($source_id)'),
    writtenSession: db.prepare('INSERT OR IGNORE INTO written_sessions (source_id, session_id) VALUES ($source_id, $session_id)'),
    checkpoint: db.prepare('UPDATE sources SET translator_state=$state WHERE id=$id'),
    source: db.prepare(`
      INSERT INTO sources (provider, path, ordinal, cursor, translator_state)
      VALUES ($provider, $path, $ordinal, $cursor, $translator_state)
      ON CONFLICT(provider, path) DO UPDATE SET cursor=$cursor, translator_state=$translator_state
      RETURNING *
    `),
    frame: db.prepare(`
      INSERT INTO frames (source_id, start, end, filter_version, line_count, compression, metrics, file_offset, file_bytes)
      VALUES ($source_id, $start, $end, $filter_version, $line_count, $compression, $metrics, $file_offset, $file_bytes)
    `),
    blob: db.prepare('INSERT OR IGNORE INTO blobs (hash, data) VALUES ($hash, $data)'),
    session: db.prepare(`INSERT INTO sessions (source_id, provider, session_id, turn_number, anchor)
      VALUES ($source_id, $provider, $session_id, $turn_number, $anchor)
      ON CONFLICT(source_id, session_id) DO UPDATE SET turn_number=$turn_number, anchor=$anchor`),
    range: db.prepare('INSERT INTO line_ranges (provider, frame_id, position, length, session_id, turn_number) VALUES ($provider, $frame_id, $position, $length, $session_id, $turn_number)'),
    replaceCalls: db.prepare('DELETE FROM calls WHERE provider=$provider AND source_id=$source_id AND group_id=$group_id RETURNING timestamp, frame_id'),
    // A replaced group also drops facts whose IDs it prefixes as `<group>:`.
    replaceFacts: (['tool_uses', 'errors'] as const).map(table => [table, db.prepare(`DELETE FROM ${table}
      WHERE provider=$provider AND source_id=$source_id AND event_id >= $from AND event_id < $to RETURNING frame_id`)] as const),
    turn: insertFact(db, counts, 'turns'),
    call: insertFact(db, counts, 'calls'),
    tool: insertFact(db, counts, 'tool_uses'),
    edit: insertFact(db, counts, 'edits'),
    error: insertFact(db, counts, 'errors'),
  }
}
