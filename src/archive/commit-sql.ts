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

/**
 * What the insert triggers of `trackChanges` and the priced-calls trigger record, kept here and written to their
 * temporary tables at `flush`: the changed identities and days of a step, and the row ids of the Claude calls it wrote.
 */
export class InsertLog {
  private readonly events = new Map<string, Set<SQLInputValue>>()
  private readonly days = new Map<string, Set<SQLInputValue>>()
  private priced: number[] = []

  constructor(private readonly db: DatabaseSync, private readonly changes: boolean, private readonly claude: boolean) {}

  /** The values as bound: SQLite stores them in the temporary tables with the same conversions the triggers saw. */
  record(table: FactTable, provider: string, id: SQLInputValue, date: SQLInputValue, rowid: number | bigint) {
    this.removed(table, provider, id, date)
    if (this.claude && table === 'calls' && provider === 'claude') this.priced.push(Number(rowid))
  }

  /** A row deleted in the same step it was inserted in: what the delete triggers record for it. */
  removed(table: FactTable, provider: string, id: SQLInputValue, date: SQLInputValue) {
    if (!this.changes) return
    if (id !== null) {
      const key = table + '\0' + provider
      let ids = this.events.get(key)
      if (!ids) this.events.set(key, ids = new Set())
      ids.add(id)
    }
    if (table === 'calls' && date !== null) {
      let dates = this.days.get(provider)
      if (!dates) this.days.set(provider, dates = new Set())
      dates.add(date)
    }
  }

  flush() {
    if (this.events.size) {
      const insert = this.db.prepare('INSERT OR IGNORE INTO changed_events (kind, provider, event_id) VALUES (?, ?, ?)')
      for (const [key, ids] of this.events) {
        const [kind, provider] = key.split('\0') as [string, string]
        for (const id of ids) insert.run(kind, provider, id)
      }
    }
    if (this.days.size) {
      const insert = this.db.prepare('INSERT OR IGNORE INTO changed_days (provider, date) VALUES (?, ?)')
      for (const [provider, dates] of this.days) for (const date of dates) insert.run(provider, date)
    }
    if (this.priced.length) {
      const insert = this.db.prepare('INSERT OR IGNORE INTO priced_calls VALUES (?)')
      for (const id of this.priced) insert.run(id)
    }
    this.clear()
  }

  /** Drops what was recorded since the last flush, as a rollback to a savepoint taken right after it. */
  clear() {
    this.events.clear()
    this.days.clear()
    this.priced = []
  }
}

function insertFact<T extends FactTable>(db: DatabaseSync, counts: Record<string, number>, table: T, log?: InsertLog) {
  const base = ['provider', 'source_id', 'session_id', 'turn_number', 'event_id', 'timestamp',
    'frame_id', 'position', 'filter_version', 'translator_version', 'counted'] as const
  const extra: Record<string, readonly string[]> = {
    calls: ['group_id', 'cwd', 'date', 'model', 'cost', 'input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_write_tokens'],
    tool_uses: ['name', 'path'],
    edits: ['path'],
    errors: ['kind'],
  }
  const keys = [...new Set([...base, ...extra[table] ?? [], ...Object.keys(defaults[table] ?? {})])]
  // A column neither the row nor the defaults name binds NULL, as an unbound named parameter did.
  const fallback = keys.map(key => key === 'counted' ? undefined : (defaults[table]?.[key] ?? null) as SQLInputValue)
  const countedAt = keys.indexOf('counted')
  const providerAt = keys.indexOf('provider')
  const idAt = keys.indexOf(table === 'calls' ? 'group_id' : 'event_id')
  const dateAt = keys.indexOf('date')
  // Bound by position: naming each of a row's columns costs more than the insert itself.
  const insert = db.prepare(`INSERT INTO ${table} (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`)
  /** A row's values in column order, as the insert binds them. */
  const valuesOf = (row: Facts[T], counted = 1) => {
    const values: SQLInputValue[] = new Array(keys.length)
    for (let i = 0; i < keys.length; i++) {
      const value = (row as Record<string, unknown>)[keys[i]!] as SQLInputValue | undefined
      values[i] = value !== undefined ? value : fallback[i] as SQLInputValue
    }
    if (values[countedAt] === undefined) values[countedAt] = counted
    return values
  }
  const put = (values: SQLInputValue[]) => {
    const { lastInsertRowid } = insert.run(...values)
    log?.record(table, values[providerAt] as string, values[idAt]!, dateAt < 0 ? null : values[dateAt]!, lastInsertRowid)
    counts[table]++
  }
  /** What the delete triggers record for a row removed before it was inserted. */
  const dropped = (values: SQLInputValue[]) => log?.removed(table, values[providerAt] as string, values[idAt]!, dateAt < 0 ? null : values[dateAt]!)
  return Object.assign((row: Facts[T], counted = 1) => put(valuesOf(row, counted)), { table, keys, valuesOf, put, dropped })
}

/** A fact table's writer, whatever its row type. */
export type FactWriter = {
  (row: object, counted?: number): void
  readonly table: FactTable
  readonly keys: readonly string[]
  valuesOf(row: object, counted?: number): SQLInputValue[]
  put(values: SQLInputValue[]): void
  dropped(values: SQLInputValue[]): void
}

export function prepareSql(db: DatabaseSync, counts: Record<string, number>, log?: InsertLog) {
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
    turn: insertFact(db, counts, 'turns', log),
    call: insertFact(db, counts, 'calls', log),
    tool: insertFact(db, counts, 'tool_uses', log),
    edit: insertFact(db, counts, 'edits', log),
    error: insertFact(db, counts, 'errors', log),
    detail: Object.fromEntries(Object.keys(detailColumns).map(table => [table, insertFact(db, counts, table as DetailTable, log)])) as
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
    const sql = `UPDATE ${table} SET ${fields.map(field => `${field}=?`).join(', ')}
      WHERE provider=?${anySource ? '' : ' AND source_id=?'}${keys.map(key => ` AND ${key}=?`).join('')}`
    let statement = statements.get(sql)
    if (!statement) statements.set(sql, statement = db.prepare(sql))
    const values = fields.map(field => set[field] as SQLInputValue)
    values.push(provider)
    if (!anySource) values.push(source_id)
    for (const key of keys) values.push(where[key]!)
    statement.run(...values)
  }
}
