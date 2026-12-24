// A file that is damaged or was made by other table text is set aside, and a new one is filled from the logs. What no log holds any
// more is in the old file alone: the sessions kept since their log went, and those whose log went while no worker ran. They are copied
// into the new file before anything else.
import { readdirSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import type { DatabaseSync, SQLInputValue, StatementSync } from 'node:sqlite'
import { openSetAside, writeTransaction } from './connection.js'
import { databasePath } from './home.js'
import { isKeptDigest, keptDigest, logGone, type LogSource } from './kept.js'
import { each } from './rows.js'

type Row = Record<string, unknown>

const LOOKUPS: Record<string, string[]> = {
  providers: ['name'], models: ['name'], projects: ['path_key'], accounts: ['provider_id', 'account_key'], parsers: ['provider_id', 'version', 'id_rule'], sources: ['provider_id', 'path'],
}
const REFERS: Record<string, string> = {
  provider_id: 'providers', model_id: 'models', savings_baseline_model_id: 'models', project_id: 'projects', account_id: 'accounts', parser_id: 'parsers', source_id: 'sources',
}
/** The rows of a session, each table after the one its rows belong to. */
const ROWS: Array<{ table: string; owner: string; of?: 'calls' | 'tool_calls' }> = [
  { table: 'sessions', owner: 'id' }, { table: 'turns', owner: 'session_id' }, { table: 'calls', owner: 'session_id' },
  { table: 'tool_calls', owner: 'call_id', of: 'calls' }, { table: 'tool_call_refs', owner: 'tool_call_id', of: 'tool_calls' },
  { table: 'call_skills', owner: 'call_id', of: 'calls' }, { table: 'call_subagents', owner: 'call_id', of: 'calls' },
  { table: 'session_records', owner: 'session_id' }, { table: 'session_slices', owner: 'session_id' }, { table: 'session_mcp_servers', owner: 'session_id' },
  { table: 'pr_links', owner: 'session_id' }, { table: 'compactions', owner: 'session_id' }, { table: 'session_copies', owner: 'session_id' }, { table: 'agent_spawn_links', owner: 'parent_session_id' },
]
/** Other rows name these by their number. The new file has none yet, so the numbers stay. */
const NUMBERED = new Set(['sessions', 'turns', 'calls', 'tool_calls'])
/** They name another session, which may not be there. The next pass over every log ties the sessions together again. */
const TIES = ['parent_session_id', 'root_session_id', 'child_session_id']

type Column = { name: string; text: boolean }
const columnsOf = (db: DatabaseSync, table: string): Column[] =>
  db.prepare('SELECT name, type FROM pragma_table_info(?)').all(table).map(row => ({ name: String(row['name']), text: String(row['type']).toUpperCase() === 'TEXT' }))
/** Text goes over as it is stored. As a string of this language a part of a cut character would come out changed. */
const read = ({ name, text }: Column) => text ? `CAST(${name} AS BLOB) AS ${name}` : name
const put = ({ text }: Column) => text ? 'CAST(? AS TEXT)' : '?'
const insertInto = (db: DatabaseSync, table: string, columns: readonly Column[], how = '') =>
  db.prepare(`INSERT INTO ${table}(${columns.map(({ name }) => name).join(', ')}) VALUES (${columns.map(put).join(', ')}) ${how}`)
const valuesOf = (columns: readonly Column[], row: Row) => columns.map(({ name }) => row[name] as SQLInputValue)

function copier(from: DatabaseSync, to: DatabaseSync) {
  const shared = (table: string, leave: readonly string[] = []): Column[] => {
    const there = new Set(columnsOf(to, table).map(({ name }) => name))
    return columnsOf(from, table).filter(({ name }) => there.has(name) && !leave.includes(name))
  }
  const numbers = new Map<string, unknown>()
  const lookups = new Map<string, { row: StatementSync; insert: StatementSync; find: StatementSync; columns: Column[]; key: Column[] }>()
  /** The number in the new file of a tool, model, project, account, parser or log of the old one. */
  function numberOf(table: string, id: unknown): unknown {
    if (id === null) return null
    const known = numbers.get(`${table} ${id}`)
    if (known !== undefined) return known
    let use = lookups.get(table)
    if (!use) {
      const columns = shared(table, ['id'])
      const key = columns.filter(({ name }) => LOOKUPS[table]!.includes(name))
      lookups.set(table, use = {
        columns, key,
        row: from.prepare(`SELECT ${columns.map(read).join(', ')} FROM ${table} WHERE id = ?`),
        insert: insertInto(to, table, columns, 'ON CONFLICT DO NOTHING'),
        find: to.prepare(`SELECT id FROM ${table} WHERE ${key.map(column => `${column.name} = ${put(column)}`).join(' AND ')}`),
      })
      use.row.setReadBigInts(true)
    }
    const row = translated(use.row.get(id as SQLInputValue)!)
    use.insert.run(...valuesOf(use.columns, row))
    const found = use.find.get(...valuesOf(use.key, row))!['id']
    numbers.set(`${table} ${id}`, found)
    return found
  }
  function translated(row: Row): Row {
    for (const name of Object.keys(row)) if (REFERS[name]) row[name] = numberOf(REFERS[name], row[name])
    return row
  }
  const tables = ROWS.map(({ table, owner, of }) => {
    const columns = shared(table, [...TIES.filter(name => name !== owner), ...NUMBERED.has(table) ? [] : ['id']])
    const calls = 'SELECT id FROM calls WHERE session_id = ?'
    const whose = !of ? '= ?' : of === 'calls' ? `IN (${calls})` : `IN (SELECT id FROM tool_calls WHERE call_id IN (${calls}))`
    const rows = columns.length ? from.prepare(`SELECT ${columns.map(read).join(', ')} FROM ${table} WHERE ${owner} ${whose}`) : undefined
    rows?.setReadBigInts(true)
    return { rows, columns, insert: columns.length ? insertInto(to, table, columns) : undefined }
  })
  return {
    session(id: unknown) {
      for (const { rows, columns, insert } of tables) for (const row of rows ? each(rows, id as SQLInputValue) : []) insert!.run(...valuesOf(columns, translated(row)))
    },
    /** What was written of the last session is taken back, and with it numbers that were given out. */
    forget: () => numbers.clear(),
  }
}

/** What the writer noted of a session, with the mark that says it is kept. `name`: its tool and its id, as they stand in the keys. */
function copyNotes(from: DatabaseSync, to: DatabaseSync, name: Uint8Array): void {
  const get = from.prepare('SELECT value FROM state WHERE key = ? || CAST(? AS TEXT)')
  const set = to.prepare('INSERT OR REPLACE INTO state(key, value) VALUES (? || CAST(? AS TEXT), ?)')
  for (const note of ['session:', 'turns:', 'unknown:']) {
    const value = get.get(note, name)?.['value'] as string | undefined
    if (note === 'session:') set.run(note, name, isKeptDigest(value) ? value! : keptDigest(value))
    else if (value !== undefined) set.run(note, name, value)
  }
}

/** Set aside earlier, the last one first. */
function setAside(): string[] {
  const file = databasePath()
  const start = basename(file) + '.damaged-'
  try {
    return readdirSync(dirname(file)).filter(name => name.startsWith(start) && !/-(wal|shm)$/.test(name)).sort().reverse().map(name => join(dirname(file), name))
  } catch { return [] }
}

/** The sessions with a call from a log that is gone. None where the file cannot say it: those it keeps come over all the same. */
function withoutLog(from: DatabaseSync): Set<number> {
  try {
    return new Set(from.prepare('SELECT DISTINCT c.session_id AS id, f.path, f.kind FROM calls c JOIN sources f ON f.id = c.source_id').all()
      .filter(row => logGone(row as LogSource)).map(row => Number(row['id'])))
  } catch { return new Set() }
}

export type Rescued = { file: string; sessions: number; lost: number }

/** Not a fault of the file set aside: another program holds it, it may not be read now, or the disk of the new one is full. */
function canPass(error: unknown): boolean {
  const { errcode, code } = error as { errcode?: number; code?: string }
  return errcode !== undefined && [3, 5, 6, 10, 13, 14].includes(errcode & 0xff) || ['EACCES', 'EPERM', 'EBUSY', 'EMFILE', 'ENFILE'].includes(code ?? '')
}

/** Into a file without any session. It takes the last file set aside that can be read and gives one of such sessions. One session that
 * cannot be copied is left where it is, and the others come over. Once the new file has a session this does nothing any more, so
 * `patient` throws where another try can still find them. */
export function rescueKept(db: DatabaseSync, patient: boolean): Rescued | undefined {
  if (db.prepare('SELECT 1 FROM sessions LIMIT 1').get()) return undefined
  let none: Rescued | undefined
  for (const file of setAside()) {
    let from: DatabaseSync | undefined
    try {
      from = openSetAside(file)
      const gone = withoutLog(from)
      const kept = from.prepare(`SELECT s.id, s.retained_since AS since, CAST(p.name || char(0) || s.native_id AS BLOB) AS name FROM sessions s JOIN providers p ON p.id = s.provider_id
        ORDER BY s.id`).all().filter(({ id, since }) => since !== null || gone.has(Number(id)))
      if (!kept.length) continue
      const old = from
      const rescued = writeTransaction(db, () => {
        const copy = copier(old, db)
        // What is still there of such a session the next pass over every log puts right.
        const keep = db.prepare('UPDATE sessions SET retained_since = ? WHERE id = ? AND retained_since IS NULL')
        const now = Date.now()
        let lost = 0
        for (const { id, name } of kept) {
          db.exec('SAVEPOINT kept')
          try {
            copy.session(id)
            copyNotes(old, db, name as Uint8Array)
            keep.run(now, id!)
          } catch {
            lost++
            db.exec('ROLLBACK TO kept')
            copy.forget()
          }
          db.exec('RELEASE kept')
        }
        copyRest(old, db)
        return { file, sessions: kept.length - lost, lost }
      })
      if (rescued.sessions) return rescued
      none ??= rescued
    } catch (error) {
      // What is wrong with the file itself stays so. The one before it may be better.
      if (patient && canPass(error)) throw new Error(`Cannot take the kept sessions out of ${file} now: ${error instanceof Error ? error.message : error}`, { cause: error })
    } finally { from?.close() }
  }
  return none
}

/** Not of one session: the folders calls ran in, and the replies of a log that is gone which admit a mistake. */
const REST = [
  { table: 'cwd_folders', where: '1' },
  { table: 'self_corrections', where: 'session_native_id IN (SELECT native_id FROM sessions WHERE retained_since IS NOT NULL)' },
  { table: 'state', where: `key GLOB 'corrections:*' AND EXISTS (SELECT 1 FROM sessions WHERE retained_since IS NOT NULL AND instr(key, native_id || '.jsonl'))` },
]
function copyRest(from: DatabaseSync, to: DatabaseSync): void {
  for (const { table, where } of REST) try {
    const there = new Set(columnsOf(to, table).map(({ name }) => name))
    const columns = columnsOf(from, table).filter(({ name }) => there.has(name))
    const insert = insertInto(to, table, columns, 'ON CONFLICT DO NOTHING')
    const rows = from.prepare(`SELECT ${columns.map(read).join(', ')} FROM ${table} WHERE ${where}`)
    rows.setReadBigInts(true)
    for (const row of each(rows)) insert.run(...valuesOf(columns, row))
  } catch { /* The sessions are what matters. */ }
}
