import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import { callColumns, columnNames, detailColumns, editColumns, toolColumns, turnColumns } from './schema.js'
import type { Call, DetailTable, Fact, FactTable, Row, Tool, Update } from './schema.js'

type Facts = {
  turns: Fact
  calls: Fact & Call & { group_id: string | null; cwd: string | null; date: string | null }
  tool_uses: Fact & Tool
  edits: Fact & { path: string | null }
  errors: Fact & { kind: string }
} & { [T in DetailTable]: Fact & Row }

const nulls = (columns: string) => Object.fromEntries(columnNames(columns).map(column => [column, null]))
const defaults: Partial<Record<FactTable, Record<string, unknown>>> = {
  turns: nulls(turnColumns),
  calls: { weight: 1, surface: null, entrypoint: null, service_tier: null, billing: null, billing_evidence: null, account: null, ...nulls(callColumns) },
  tool_uses: nulls(toolColumns),
  edits: nulls(editColumns),
  ...Object.fromEntries(Object.entries(detailColumns).map(([table, columns]) => [table, nulls(columns)])),
}

function insertFact<T extends FactTable>(db: DatabaseSync, counts: Record<string, number>, table: T) {
  const base = ['provider', 'source_id', 'session_id', 'turn_number', 'event_id', 'timestamp',
    'frame_id', 'position', 'filter_version', 'translator_version', 'counted'] as const
  const extra: Record<string, readonly string[]> = {
    calls: ['group_id', 'cwd', 'date', 'model', 'cost', 'input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens'],
    tool_uses: ['name', 'path'],
    edits: ['path'],
    errors: ['kind'],
  }
  const keys = [...base, ...extra[table] ?? [], ...Object.keys(defaults[table] ?? {})]
  const insert = db.prepare(`INSERT INTO ${table} (${keys.join(', ')}) VALUES (${keys.map(key => '$' + key).join(', ')})`)
  return (row: Facts[T], counted = 1) => {
    const values: Record<string, unknown> = { ...defaults[table], counted }
    for (const key of keys) {
      const value = (row as Record<string, unknown>)[key]
      if (value !== undefined) values[key] = value
    }
    insert.run(values as Record<string, SQLInputValue>)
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
      INSERT INTO frames (source_id, start, end, filter_version, line_count, compression, metrics, file_offset, file_bytes, status)
      VALUES ($source_id, $start, $end, $filter_version, $line_count, $compression, $metrics, $file_offset, $file_bytes, $status)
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
    detail: Object.fromEntries(Object.keys(detailColumns).map(table => [table, insertFact(db, counts, table as DetailTable)])) as
      { [T in DetailTable]: ReturnType<typeof insertFact<T>> },
    update: updater(db),
    sessionOwner: db.prepare(`SELECT account FROM calls
      WHERE provider=$provider AND session_id=$session_id AND account_source='session-owner' LIMIT 1`),
  }
}

function updater(db: DatabaseSync) {
  const statements = new Map<string, ReturnType<DatabaseSync['prepare']>>()
  return (provider: string, source_id: number, { table, where, set, anySource }: Update) => {
    const fields = Object.keys(set)
    const keys = Object.keys(where)
    const sql = `UPDATE ${table} SET ${fields.map(field => `${field}=$set_${field}`).join(', ')}
      WHERE provider=$provider${anySource ? '' : ' AND source_id=$source_id'}${keys.map(key => ` AND ${key}=$where_${key}`).join('')}`
    let statement = statements.get(sql)
    if (!statement) statements.set(sql, statement = db.prepare(sql))
    statement.run({
      provider, ...(anySource ? {} : { source_id }),
      ...Object.fromEntries(fields.map(field => ['set_' + field, set[field] as SQLInputValue])),
      ...Object.fromEntries(keys.map(key => ['where_' + key, where[key]])),
    })
  }
}
