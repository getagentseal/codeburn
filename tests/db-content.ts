// What a usage database says, without the numbers of its rows: two databases that were filled another way hold the
// same when their rows read the same here.
import type { DatabaseSync } from 'node:sqlite'

type Row = Record<string, unknown>
const NAMED: Record<string, { key: string[]; columns: string[] }> = {
  providers: { key: ['name'], columns: ['provider_id'] },
  models: { key: ['name'], columns: ['model_id', 'savings_baseline_model_id', 'baseline_model_id'] },
  projects: { key: ['path_key'], columns: ['project_id'] },
  accounts: { key: ['provider_id', 'account_key'], columns: ['account_id'] },
  parsers: { key: ['provider_id', 'version', 'id_rule'], columns: ['parser_id'] },
  sources: { key: ['provider_id', 'path'], columns: ['source_id'] },
  sessions: { key: ['provider_id', 'native_id'], columns: ['session_id', 'parent_session_id', 'root_session_id', 'child_session_id'] },
  turns: { key: ['session_id', 'ordinal'], columns: ['turn_id'] },
  calls: { key: ['source_id', 'dedup_hash'], columns: ['call_id', 'first_real_id'] },
  tool_calls: { key: ['call_id', 'kind', 'step', 'position'], columns: ['tool_call_id'] },
}
/** Which of several calls has the lowest number depends on the order they were stored in. Only the reader of the headline asks for it. */
const BY_NUMBER = new Set(['first_call_id'])
/** Names the cache folder too, which two fills that are compared cannot share. */
const FOLDERS = 'snapshot:folders'

/** Every table's rows as text, sorted. `leave` drops a row (its values are already readable). */
export function contentOf(db: DatabaseSync, leave: (table: string, row: Row) => boolean = () => false): Map<string, string[]> {
  const names = new Map<string, Map<string, unknown>>()
  const read = (table: string): Row[] => {
    const columns = db.prepare(`SELECT name FROM pragma_table_info('${table}')`).all().map(row => String(row['name']))
    const list = columns.map(name => /hash$|_key$|^key$|^path$|native_id$/.test(name) ? `CAST(${name} AS BLOB) AS ${name}` : name)
    return db.prepare(`SELECT ${list.join(', ')} FROM ${table}`).all().map(row => {
      const out: Row = {}
      for (const column of columns) {
        if (BY_NUMBER.has(column)) continue
        const value = row[column]
        const target = value === null ? undefined : Object.entries(NAMED).find(([, { columns }]) => columns.includes(column))?.[0]
        out[column] = target ? names.get(target)?.get(String(value)) ?? `? ${target} ${value}`
          : value instanceof Uint8Array ? Buffer.from(value).toString('utf8')
          // Sums over many rows are added in the order of their numbers.
          : typeof value === 'number' && !Number.isInteger(value) ? Number(value.toPrecision(11)) : value
      }
      return out
    })
  }
  const text = (row: Row) => JSON.stringify(row)
  const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(row => String(row['name']))
  const content = new Map<string, string[]>()
  for (const table of [...Object.keys(NAMED), ...tables.filter(name => !(name in NAMED))]) {
    const own = NAMED[table]
    const named = (rows: Row[]) => { if (own) names.set(table, new Map(rows.map(row => [String(row['id']), own.key.map(column => row[column]).join(' / ')]))) }
    // A session names other sessions.
    named(read(table))
    const rows = read(table)
    content.set(table, rows.filter(row => !(table === 'state' && row['key'] === FOLDERS) && !leave(table, row)).map(({ id, ...row }) => text(own || table !== 'report_configs' ? row : { id, ...row })).sort())
  }
  return content
}

/** What only one of the two holds, a few rows per table. */
export function differences(a: Map<string, string[]>, b: Map<string, string[]>): Record<string, { onlyFirst: string[]; onlySecond: string[] }> {
  const found: Record<string, { onlyFirst: string[]; onlySecond: string[] }> = {}
  for (const table of new Set([...a.keys(), ...b.keys()])) {
    const left = a.get(table) ?? []
    const right = b.get(table) ?? []
    if (left.length === right.length && left.every((row, i) => row === right[i])) continue
    const minus = (from: string[], other: string[]) => {
      const rest = new Map<string, number>()
      for (const row of other) rest.set(row, (rest.get(row) ?? 0) + 1)
      return from.filter(row => { const n = rest.get(row) ?? 0; rest.set(row, n - 1); return n <= 0 })
    }
    found[table] = { onlyFirst: minus(left, right).slice(0, 4), onlySecond: minus(right, left).slice(0, 4) }
  }
  return found
}
