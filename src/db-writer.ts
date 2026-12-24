// Copies what the readers save into one SQLite database (node:sqlite), beside the cache files they write today.
// On only where src/db/home.ts says so; refuses a path that is a link. Creates the file from
// db-schema.ts when it is missing. A unit (a session, a source, a saved file) is rewritten only when its rows
// differ from what was written last, so writing the same input twice leaves every table as it was.
// Report hooks are best effort. Explicit synchronization propagates errors so a failed refresh cannot be published.
import type { DatabaseSync, StatementSync } from 'node:sqlite'
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { writeTransaction, database } from './db/connection.js'
import { databaseOn, mayWrite } from './db/home.js'
import { FullScanRequired } from './db/full-pass.js'
import { NewerOwnerError } from './db/owner.js'
import { CALL_FLAGS } from './db-schema.js'
import { TOKEN_LIMIT, repairTokenCounts, roundTokens } from './db/token-repair.js'
import type { DailyCache, DailyEntry } from './daily-cache.js'
import { readFile, stat } from 'node:fs/promises'
import { getCodeburnCacheDir } from './cache-dir.js'
import { holdsNoEntry } from './fs-utils.js'
import { basename, dirname, isAbsolute, join } from 'node:path'
import { compactionsOf, nameRows, saveTail } from './db/tail.js'
import { StartNeeded, type CachedCall, type CachedFile, type FileFingerprint, type LogStart, type ProviderSection } from './session-cache.js'
import type { SessionSource } from './providers/types.js'
import {
  CALL_FAILURES, CATEGORY_LABELS, SPEEDS, TOOL_STEP_CAUSES,
  type ClassifiedTurn, type CostBasis, type ProjectSummary, type SessionLineage, type SessionSummary,
} from './types.js'
import type { BillingMode } from './models.js'

export { closeDbWriter } from './db/connection.js'

export type ParseWriteContext = {
  /// Only an unbounded, fully hydrated scan may infer deletions from a missing row.
  allTime: boolean
  /// A bounded query can split a session. Rebuild such sessions from the already-normalized cache.
  rebuild?: (provider: string, ids: Set<string>) => Promise<ProjectSummary[]>
  range?: { start: Date; end: Date }
  /// Tools this parse walked; a stored session of one of them that it no longer serves is gone.
  walked: string[]
  /// The parse looked for every tool, so a stored tool it did not walk has no log left.
  everyTool?: boolean
  /// Tools whose discovery or read failed: nothing of theirs is removed.
  failed: string[]
  /// Tools a refresh could not ask in full. A stored log of theirs that was not read says nothing about its sessions.
  unsure?: string[]
  sections: Record<string, ProviderSection>
  discovered: SessionSource[]
  /// Only some logs were read (db/file-pass.ts). Their sessions are whole, and nothing is said about any other.
  alone?: boolean
}

// Do not share transient files or correction hits across concurrently running reports.
const captures = new AsyncLocalStorage<{
  writeError?: Error
  codexFlushed?: boolean
  folders: Map<string, { key: string; name: string } | null>
  correctionSources: Map<string, string>
  corrections: Map<string, CorrectionRead>
}>()

export function captureDbFacts<T>(fn: () => Promise<T>): Promise<T> {
  return captures.run({ folders: new Map(), corrections: new Map(), correctionSources: new Map() }, fn)
}

/** This process takes the parser's results into the database. Every other one leaves them, whatever its command and environment. */
export function dbWriterOn(): boolean {
  return databaseOn() && mayWrite()
}

let ownerNamed = false

function warn(err: unknown): void {
  const capture = captures.getStore()
  if (capture) capture.writeError ??= err instanceof Error ? err : new Error(String(err))
  // Nothing went wrong then, and every hook of every report would say it again.
  if (err instanceof NewerOwnerError) {
    if (ownerNamed) return
    ownerNamed = true
  }
  try { process.stderr.write(`codeburn: database writer: ${err instanceof Error ? err.message : String(err)}\n`) } catch {}
}

// A ready snapshot includes all provider and history rows. A reader must never see
// "ready" with newer rows, even if this process exits immediately after COMMIT.
function inTransaction<T>(db: DatabaseSync, fn: () => T): T {
  return writeTransaction(db, () => {
    const changes = db.prepare('SELECT total_changes() AS n')
    const before = changes.get()!.n
    const result = fn()
    if (changes.get()!.n !== before) db.exec("DELETE FROM state WHERE key = 'snapshot:ready'")
    return result
  })
}

const sha = (value: unknown): string => createHash('sha1').update(JSON.stringify(value)).digest('hex')
/// The indexed form of a request's key.
export const hash64 = (s: string): bigint => createHash('sha1').update(s).digest().readBigInt64BE(0)
const ms = (iso: string | undefined): number | null => {
  if (!iso) return null
  // Read as dayOf reads it: a log can hold its times as numbers.
  const v = new Date(iso).getTime()
  return Number.isFinite(v) ? v : null
}
export const dayOf = (iso: string): number => {
  const d = new Date(iso)
  return d.getFullYear() * 10000 + (d.getMonth() + 1) * 100 + d.getDate()
}
const localMidnight = (date: string): number | null => ms(`${date}T00:00:00`)
const bool = (v: unknown): number => (v ? 1 : 0)
/// A number that is only shown. A fraction the table does not take must not cost the session.
const whole = (v: number | undefined): number | null => v === undefined ? null : Math.round(v)
/// The tool's own time text, kept only when the millisecond form would lose detail.
const textIfFiner = (iso: string | undefined): string | null => iso && Number.isFinite(Date.parse(iso)) && new Date(Date.parse(iso)).toISOString() !== iso ? iso : null
const PR = /github\.com\/([^/]+\/[^/]+)\/pull\/(\d+)/

function stateGet(db: DatabaseSync, key: string): string | undefined {
  return (db.prepare('SELECT value FROM state WHERE key = ?').get(key) as { value: string } | undefined)?.value
}
function stateSet(db: DatabaseSync, key: string, value: string): void {
  db.prepare('INSERT INTO state(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE value IS NOT excluded.value').run(key, value)
}
function stateKeys(db: DatabaseSync, prefix: string): string[] {
  // node:sqlite on Node 22.15 truncates TEXT at embedded NUL separators.
  // Read the UTF-8 bytes so pruning retains the source or session suffix.
  const rows = db.prepare('SELECT CAST(key AS BLOB) AS bytes FROM state WHERE key >= ? AND key < ?').all(prefix, `${prefix}￿`)
  return rows.map(row => Buffer.from(row.bytes as Uint8Array).toString('utf8'))
}

// ── A session's days ───────────────────────────────────────────────────
//
// The saved day history is rebuilt only for the days a session really changed. A session's stored fingerprint
// also covers things that are not usage (the place of its log among all logs, a title, a label), so it cannot
// say which days changed. Beside it the writer keeps what the session adds to each day it touches, one short
// hash per day, and compares that. It is written in the same step as the session's rows, so it always
// describes them, in this process or the next.

const DAYS = 'days:'
/// What the kept days were made under. Another time zone, day-history version or price setting voids them.
const DAYS_STAMP = 'days-stamp'
/// Days whose saved history must be rebuilt. They stay until a refresh has rebuilt them and published.
const DAYS_PENDING = 'days-pending'
const DAY_MAP_FORMAT = 2

type DayMap = Map<number, string>
type SessionPart = { project: ProjectSummary; session: SessionSummary }

/// A value with every object's keys in order, so the same totals always read the same.
function ordered(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(ordered)
  if (value && typeof value === 'object') {
    return Object.keys(value).sort().map(key => [key, ordered((value as Record<string, unknown>)[key])])
  }
  return value
}

/// A day's projects without the git origin of each. That is read from the folder on disk, not from the log, so
/// it can change with no usage changing, and it must not reopen an old day.
function withoutOrigins(projects: Record<string, { originKey?: string }> | undefined): Record<string, unknown> | undefined {
  if (!projects) return undefined
  const plain: Record<string, unknown> = Object.create(null)
  for (const [key, { originKey: _origin, ...stats }] of Object.entries(projects)) plain[key] = stats
  return plain
}

type AddUp = { aggregate(projects: ProjectSummary[]): DailyEntry[]; upTo(projects: ProjectSummary[], end: Date): ProjectSummary[] }

/// What one session adds to each day it touches, as one number per day: the hashes of what each of its turns adds there and
/// of where the session itself is counted, added up. So what a turn adds can be taken out and put in again without the others.
/// The saved history holds a turn as far as yesterday (ensureCacheHydrated), so what an earlier turn does today changes
/// nothing on the day it began. `now`: the moment the history is looked at.
function sessionDays(parts: SessionPart[], { aggregate, upTo }: AddUp, now = new Date()): DayMap {
  const midnight = new Date(now)
  midnight.setHours(0, 0, 0, 0)
  const today = dayOf(midnight.toISOString())
  const sums = new Map<number, bigint>()
  const dayInt = ({ date }: DailyEntry) => Number(date.replaceAll('-', ''))
  const add = (days: DailyEntry[]) => {
    for (const day of days) if (day.date !== UNCOUNTED) {
      const tools: Record<string, unknown> = {}
      for (const [name, slice] of Object.entries(day.providers)) tools[name] = { ...slice, projects: withoutOrigins(slice.projects) }
      const hash = BigInt(`0x${sha(ordered({ ...day, projects: withoutOrigins(day.projects), providers: tools })).slice(0, 16)}`)
      sums.set(dayInt(day), BigInt.asUintN(64, (sums.get(dayInt(day)) ?? 0n) + hash))
    }
  }
  // In a fixed order: of two parts that begin at the same moment the first counts for the session.
  const order = parts.map(({ project, session }) => ({ key: [session.firstTimestamp, project.projectPath, project.project].join('\0'), slice: { ...project, sessions: [{ ...session, turns: [] }] } }))
  add(aggregate(order.sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0).map(({ slice }) => slice)))
  for (const { project, session } of parts) for (const turn of session.turns) {
    const alone = (session: SessionSummary) => [{ ...project, sessions: [{ ...session, firstTimestamp: `${UNCOUNTED}T12:00:00`, projectSplit: undefined }] }]
    const one = alone({ ...session, turns: [turn] })
    const [began, last] = turnSpan(turn)
    if (began < today && last >= today) {
      const yet = upTo(one, new Date(midnight.getTime() - 1)).flatMap(({ sessions }) => sessions.flatMap(alone))
      add([...aggregate(yet).filter(day => dayInt(day) < today), ...aggregate(one).filter(day => dayInt(day) >= today)])
    } else add(aggregate(one))
  }
  return new Map([...sums].map(([day, sum]) => [day, sum.toString(16).padStart(16, '0')]))
}
/// A day no log has. The turns are added up as those of a session that is counted then.
const UNCOUNTED = '1970-01-02'

/// The day a turn began and the day of its last call.
export const turnSpan = ({ timestamp, assistantCalls }: ClassifiedTurn): [began: number, last: number] =>
  [dayOf(timestamp || assistantCalls[0]!.timestamp), Math.max(...assistantCalls.map(call => dayOf(call.timestamp)))]

/// The same for a log that was read from its last turn on: what the turns before add is in the kept numbers.
function tailDays(parts: SessionPart[], { overMidnight }: LogStart, kept: KeptDays, addUp: AddUp): DayMap {
  const today = dayOf(new Date().toISOString())
  // Since the numbers were kept, the day it began on has got all of it.
  if (overMidnight.some(([, last]) => last >= kept.asOf && last < today)) throw new StartNeeded('a turn that went on after midnight')
  const before = repairTokenCounts(parts.map(({ project, session }) => ({ ...project, sessions: [{ ...tailPart(session)!.was!, project: session.project, projectSplit: session.projectSplit }] })))
  const was = sessionDays(before.map(project => ({ project, session: project.sessions[0]! })), addUp, dayStart(kept.asOf))
  const now = sessionDays(parts, addUp)
  const days = new Map(kept.days)
  const number = (map: DayMap, day: number) => BigInt(`0x${map.get(day) ?? '0'}`)
  for (const day of new Set([...was.keys(), ...now.keys()])) {
    const sum = BigInt.asUintN(64, number(days, day) - number(was, day) + number(now, day))
    if (sum) days.set(day, sum.toString(16).padStart(16, '0'))
    else days.delete(day)
  }
  return days
}
const dayStart = (day: number): Date => new Date(Math.floor(day / 10000), Math.floor(day / 100) % 100 - 1, day % 100)

/// `asOf`: the day on which they were added up.
type KeptDays = { asOf: number; days: DayMap }
const daysText = (days: DayMap): string => `${dayOf(new Date().toISOString())}:${JSON.stringify(Object.fromEntries([...days].sort((a, b) => a[0] - b[0])))}`

function daysOf(text: string | undefined): KeptDays | undefined {
  const at = text?.indexOf(':') ?? -1
  if (!text || at < 0) return undefined
  try {
    return { asOf: Number(text.slice(0, at)), days: new Map(Object.entries(JSON.parse(text.slice(at + 1)) as Record<string, string>).map(([day, hash]) => [Number(day), hash])) }
  } catch {
    return undefined
  }
}

/// The days still waiting for their saved history to be rebuilt.
export function pendingDays(db: DatabaseSync): Set<number> {
  try {
    return new Set(JSON.parse(stateGet(db, DAYS_PENDING) ?? '[]') as number[])
  } catch {
    return new Set()
  }
}

/// Called in the step that publishes the rebuilt history.
export function clearPendingDays(db: DatabaseSync): void {
  db.prepare('DELETE FROM state WHERE key = ?').run(DAYS_PENDING)
}

async function providerId(db: DatabaseSync, name: string): Promise<number> {
  const row = db.prepare('SELECT id FROM providers WHERE name = ?').get(name) as { id: number } | undefined
  if (row) return Number(row.id)
  const { getProvider } = await import('./providers/index.js')
  const { billableOutputTokens } = await import('./models.js')
  const { DURABLE_PROVIDER_NAMES } = await import('./session-cache.js')
  const provider = await getProvider(name).catch(() => undefined)
  const durable = DURABLE_PROVIDER_NAMES.has(name) || provider?.durableSources === true
  // Another process may have registered the same provider during the imports.
  return inTransaction(db, () => {
    db.prepare(`INSERT INTO providers(name, display_name, durable, reasoning_in_output)
      VALUES (?, ?, ?, ?) ON CONFLICT(name) DO NOTHING`)
      .run(name, provider?.displayName ?? name, bool(durable), bool(billableOutputTokens(name, 100, 10) === 100))
    return Number(db.prepare('SELECT id FROM providers WHERE name = ?').get(name)!.id)
  })
}

function modelIds(db: DatabaseSync, modelRowKey: (m: string) => string, seen: Map<string, number>): (name: string) => number {
  const ins = db.prepare('INSERT INTO models(name, display_name) VALUES (?, ?) ON CONFLICT(name) DO UPDATE SET name = name RETURNING id')
  return name => {
    let id = seen.get(name)
    if (id === undefined) { id = Number((ins.get(name, name === '<synthetic>' ? name : modelRowKey(name)) as { id: number }).id); seen.set(name, id) }
    return id
  }
}

// ── A session the database cannot hold ───────────────────────────────
// One session with values no table accepts must not stop every other session.
// It is left out of the generation and noted in state under this prefix, so
// a database with no such session holds no such key.
const SET_ASIDE = 'setaside:'
export const SET_ASIDE_RETRY_MS = 24 * 60 * 60 * 1000
export type SetAside = { digest: string | null; reason: string; source: string | null; at: number }

class Unstorable extends Error {}

/// The rejections that come from one session's own values. A trigger abort, a
/// broken link between tables, a full disk or a busy file is never one of them.
const VALUE_REJECTIONS = new Set([275 /* CHECK */, 1299 /* NOT NULL */, 1555 /* PRIMARY KEY */, 2067 /* UNIQUE */, 3091 /* STRICT type */])

export function sessionFault(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined
  if (error instanceof Unstorable) return error.message
  const sqlite = error as Error & { code?: string; errcode?: number }
  if (sqlite.code === 'ERR_SQLITE_ERROR') return VALUE_REJECTIONS.has(sqlite.errcode ?? 0) ? error.message : undefined
  // A missing field, or one of the wrong kind, met while laying out the rows.
  return error instanceof TypeError || error instanceof RangeError ? `${error.name}: ${error.message}` : undefined
}

/// Sessions left out of the current generation, as `<tool>\0<session id>`.
export function setAsideSessions(db: DatabaseSync): Map<string, SetAside> {
  const found = new Map<string, SetAside>()
  for (const key of stateKeys(db, SET_ASIDE)) {
    try {
      found.set(key.slice(SET_ASIDE.length), JSON.parse(stateGet(db, key) ?? '') as SetAside)
    } catch {
      found.set(key.slice(SET_ASIDE.length), { digest: null, reason: 'unknown', source: null, at: 0 })
    }
  }
  return found
}

// ── Values this build does not know ──────────────────────────────────
// No table lists the values of a text column. A value from a newer tool is stored as written and counted here, one
// note per session that holds one. The note comes and goes with the session's rows, so no value is counted twice.
const UNKNOWN = 'unknown:'
const keysOf = (known: Record<string, 1>): ReadonlySet<string> => new Set(Object.keys(known))
/// Only the columns a log can fill. The writer sets the others itself.
const KNOWN_VALUES: Record<string, Array<[column: string, known: ReadonlySet<unknown>]>> = {
  sessions: [
    ['lineage_role', keysOf({ root: 1, child: 1 } satisfies Record<SessionLineage['role'], 1>)],
    ['pr_attribution_source', keysOf({
      transcript: 1, 'explicit-reference': 1, 'working-directory': 1, 'launcher-prompt': 1,
    } satisfies Record<NonNullable<SessionSummary['prAttributionSource']>, 1>)],
  ],
  turns: [['category', new Set(Object.keys(CATEGORY_LABELS))]],
  calls: [
    ['speed', new Set(SPEEDS)],
    ['billing', keysOf({ subscription: 1, metered: 1 } satisfies Record<BillingMode, 1>)],
    ['failure', new Set(CALL_FAILURES)],
    ['cost_basis', keysOf({ recorded: 1, calculated: 1, estimated: 1, included: 1, unpriced: 1 } satisfies Record<CostBasis, 1>)],
  ],
  tool_calls: [['cause', new Set(TOOL_STEP_CAUSES)]],
}
type UnknownValue = [column: string, value: string, rows: number]

function unknownIn(payload: SessionPayload): UnknownValue[] {
  const found = new Map<string, UnknownValue>()
  const look = (table: string, row: Row) => {
    for (const [column, known] of KNOWN_VALUES[table]!) {
      const value = row[column]
      if (value === null || value === undefined || known.has(value)) continue
      const name = `${table}.${column}`
      const held = found.get(`${name}\0${value}`)
      if (held) held[2]++
      else found.set(`${name}\0${value}`, [name, String(value), 1])
    }
  }
  look('sessions', payload.session)
  for (const { turn, calls } of payload.turns) {
    look('turns', turn)
    for (const { call, tools } of calls) {
      look('calls', call)
      for (const tool of tools) look('tool_calls', tool)
    }
  }
  return [...found.values()]
}

/// The unknown values the database holds, with the number of rows that hold each. A value a newer build has learned
/// is no longer unknown, even while its note is still there.
export function unknownValues(db: DatabaseSync): Array<{ tool: string; column: string; value: string; rows: number }> {
  const found = new Map<string, { tool: string; column: string; value: string; rows: number }>()
  for (const key of stateKeys(db, UNKNOWN)) {
    const tool = key.slice(UNKNOWN.length).split('\0')[0]!
    for (const [name, value, rows] of JSON.parse(stateGet(db, key)!) as UnknownValue[]) {
      const [table, column] = name.split('.')
      if (KNOWN_VALUES[table!]?.some(([known, values]) => known === column && values.has(value))) continue
      const id = [tool, name, value].join('\0')
      const held = found.get(id)
      if (held) held.rows += rows
      else found.set(id, { tool, column: name, value, rows })
    }
  }
  return [...found.values()]
}

// ── Which reader made a call ─────────────────────────────────────────

/// The parser every call of a tool with a log still there is stamped with.
const PARSER = 'parser:'

function parserRow(db: DatabaseSync, provider: number, { version, idRule }: { version: string; idRule: number }): number {
  const row = db.prepare('SELECT id FROM parsers WHERE provider_id = ? AND version = ? AND id_rule = ?').get(provider, version, idRule)
    ?? db.prepare('INSERT INTO parsers(provider_id, version, id_rule) VALUES (?, ?, ?) RETURNING id').get(provider, version, idRule)
  return Number(row!.id)
}

/// A new reader reads every log again, but a session it reads the same keeps its rows and their old stamp. After a
/// complete scan they get the new one. A session whose log is gone was not read again and keeps the old one.
function stampLiveCalls(db: DatabaseSync, provider: number, tool: string, parser: number): void {
  if (stateGet(db, PARSER + tool) === String(parser)) return
  if (db.prepare('SELECT 1 FROM parsers WHERE provider_id = ? AND id <> ? LIMIT 1').get(provider, parser)) {
    db.prepare(`UPDATE calls SET parser_id = ? WHERE parser_id <> ? AND session_id IN
      (SELECT id FROM sessions WHERE provider_id = ? AND retained_since IS NULL)`).run(parser, parser, provider)
  }
  stateSet(db, PARSER + tool, String(parser))
}

/// One refused session is that session's fault. When most of a tool's sessions
/// or files are refused for the first time in one pass, the cause is shared: a
/// fault in the reader or the writer, or a history that changed shape as a
/// whole. Nothing is published then, and the last complete generation stays.
const SHARED_FAULT_FLOOR = 20
const sharedFault = (refused: number, total: number): boolean => refused > SHARED_FAULT_FLOOR && refused * 2 > total

/// The one uniqueness rule that spans sessions: a request counts once per source.
/// Sessions that wait for each other in a circle would wait for ever. This
/// names one of them.
function givesWay(waitsFor: Map<string, string>): string | undefined {
  let at = waitsFor.keys().next().value
  const seen = new Set<string>()
  while (at !== undefined && !seen.has(at)) {
    seen.add(at)
    const next = waitsFor.get(at)
    if (next === undefined) return at
    at = next
  }
  return at
}

const callKeyClash = (error: unknown): boolean =>
  (error as { errcode?: number }).errcode === 2067 && /calls\.source_id, calls\.dedup_hash/.test((error as Error).message)

/// The number columns of a table, each with its limit if it has one.
function numberColumns(db: DatabaseSync, table: string): Map<string, number | undefined> {
  const columns = new Map<string, number | undefined>()
  for (const column of db.prepare(`SELECT name, type FROM pragma_table_info('${table}')`).all() as Array<{ name: string; type: string }>) {
    if (column.type === 'INTEGER' || column.type === 'REAL') columns.set(column.name, column.name.endsWith('_tokens') ? TOKEN_LIMIT : undefined)
  }
  return columns
}

/// A token count that reaches this as text is not a plain number, and one past
/// the limit is damage: neither can be repaired. SQLite would turn text into a
/// number, but the day sums add the parsed values in JavaScript, where text
/// joins instead of adding. Every other value is left to the table's own rules.
function checkNumber(table: string, column: string, limit: number | undefined, value: unknown): void {
  if (typeof value === 'string') throw new Unstorable(`${table}.${column} is text where a number belongs`)
  if (limit !== undefined && typeof value === 'number' && Math.abs(value) > limit) throw new Unstorable(`${table}.${column} is out of range`)
}

/// A stored session leaves with its rows. The three links SQLite will not clear by itself go first.
function dropSession(db: DatabaseSync, id: number): void {
  db.prepare('UPDATE sessions SET parent_session_id = NULL WHERE parent_session_id = ?').run(id)
  db.prepare('UPDATE sessions SET root_session_id = NULL WHERE root_session_id = ?').run(id)
  db.prepare('UPDATE session_records SET parent_session_id = NULL WHERE parent_session_id = ?').run(id)
  db.prepare('DELETE FROM sessions WHERE id = ?').run(id)
}

// ── What the Claude reader hands over while it reads ─────────────────
// Kept under symbol keys, so no report output carries them; set only while the writer is on.

/// The provider's own project before the all-tools view merges shared paths.
export const DB_PROJECT = Symbol('codeburn.db.project')
export type DbProject = { name: string; path: string; position: number }
/// Where a Claude session slice came from: its file's place in the read order, its own folder, and the folder it lands in.
/// Puts the parts of a session that lies in several folders in the order in which its tool's folders are read. The list of all
/// projects is sorted by cost, so there one line can change it, and every turn of the session would get another place.
export function inFolderOrder<T>(parts: T[], sessionOf: (part: T) => SessionSummary): T[] {
  const at = (part: T) => (sessionOf(part) as SessionSummary & { [DB_PROJECT]?: DbProject })[DB_PROJECT]?.position
  return parts.length > 1 && parts.every(part => at(part) !== undefined) ? parts.sort((a, b) => at(a)! - at(b)!) : parts
}
export const DB_TRANSCRIPT = Symbol('codeburn.db.transcript')
/// A part of a log that was read from its last turn on (db/tail.ts): how many of its turns are stored and were not read
/// again, and the rest of it as it was before this update.
export const DB_TAIL = Symbol('codeburn.db.tail')
export type DbTail = { before: number; was?: SessionSummary }
export const tailPart = (session: SessionSummary): DbTail | undefined => (session as SessionSummary & { [DB_TAIL]?: DbTail })[DB_TAIL]
export const turnsOf = (session: SessionSummary): number => session.turns.length + (tailPart(session)?.before ?? 0)
export const DB_SLICE = Symbol('codeburn.db.slice')
/// A Claude call's working folder, carried forward over the file's turns.
export const DB_CWD = Symbol('codeburn.db.cwd')
export type DbSlice = { rank?: number; own: boolean; resolved: string; ownName: string; spawnAnchor: boolean; key: string; ownKey: string }
/// One reply that admits a mistake: model, timestamp as written, instant. The reply text is never kept.
export type CorrectionHit = [model: string, ts: string, atMs: number | null]

/// A working folder's own folder key and name (null: not a real folder), as the reader resolved it.
export function noteCwdFolder(cwd: string, folder: { key: string; name: string } | null): void {
  captures.getStore()?.folders.set(cwd, folder)
}

/// `from`: where the reading before this one ended, in bytes, or 0 for one from the start. `to`: where this one ended.
type CorrectionRead = { from: number; to: number; hits: CorrectionHit[] }
/// The self-correction hits of one read of a Claude file: a full read replaces the file's hits, one that goes on adds to them.
export function noteCorrectionRead(path: string, hits: CorrectionHit[], from: number, to: number): void {
  const reads = captures.getStore()?.corrections
  const before = reads?.get(path)
  if (from && before?.to === from) {
    before.hits.push(...hits)
    before.to = to
  } else reads?.set(path, { from, to, hits: [...hits] })
}

const CORRECTIONS = 'corrections:claude\0'
const stemOf = (path: string): string => basename(path, '.jsonl')

const CORRECTION_VERSION = 'correction-version:claude\0'
/// Raised when what was stored of the corrections cannot be trusted: every log is then looked through again.
export const CORRECTIONS_READ = 3

/// A log that is listed and cannot be looked at, such as a link whose file is gone, has no fingerprint. The parser passes
/// over it, and so does this.
export function noteCorrectionSource(path: string, fingerprint: FileFingerprint | null): void {
  if (fingerprint) captures.getStore()?.correctionSources.set(path, sha([fingerprint]))
}

/// How far a log was looked through, and as which file: `<rules>:<byte>:<file>`.
function correctionsUpTo(db: DatabaseSync): (path: string) => { to: number; file: string } | undefined {
  const get = db.prepare('SELECT value FROM state WHERE key = ?')
  return path => {
    const [rules, to, file] = String(get.get(CORRECTION_VERSION + path)?.value).split(':')
    return rules === String(CORRECTIONS_READ) && file ? { to: Number(to), file } : undefined
  }
}

/** The session cache holds what the reader of the logs read before this process did, and it does not say which of those
 * replies admit a mistake. So a log is looked through from its start when the parser took it from there without reading
 * it, or read on from another place than where this ended. A log without a hit needs a stamp too, otherwise every
 * refresh would read it again. */
async function completeCorrections(db: DatabaseSync): Promise<void> {
  const capture = captures.getStore()
  if (!capture?.correctionSources.size) return
  const { scanFileCorrections } = await import('./compare-stats.js')
  const upTo = correctionsUpTo(db)
  for (const [path, file] of capture.correctionSources) {
    const read = capture.corrections.get(path)
    if (read?.from === 0) continue
    const known = upTo(path)
    if (read ? known?.to === read.from : known?.file === file) continue
    if (holdsNoEntry(path)) continue
    const { facts, offset } = await scanFileCorrections(path)
    noteCorrectionRead(path, facts, 0, offset)
  }
}

/// Folder keys of the working folders and the self-corrections of the files read since the last write. Each file's
/// hits are kept in state; a session id's rows are rebuilt from every file of that id whenever one of them changed.
function writeClaudeReadFacts(db: DatabaseSync, held: Set<string>, removeGone: boolean): void {
  const capture = captures.getStore()
  if (!capture) return
  const { folders: cwdFolders, corrections: correctionReads } = capture
  const folder = db.prepare(`INSERT INTO cwd_folders(cwd, folder_key, name) VALUES (?, ?, ?)
    ON CONFLICT(cwd) DO UPDATE SET folder_key = excluded.folder_key, name = excluded.name
    WHERE folder_key IS NOT excluded.folder_key OR name IS NOT excluded.name`)
  for (const [cwd, f] of cwdFolders) folder.run(cwd, f?.key ?? null, f?.name ?? null)
  const stems = new Set<string>()
  const drop = db.prepare('DELETE FROM state WHERE key = ?')
  const upTo = correctionsUpTo(db)
  for (const [path, read] of correctionReads) {
    const file = capture.correctionSources.get(path)
    // One that went on says nothing of the lines before it.
    if (file && (!read.from || upTo(path)?.to === read.from)) stateSet(db, CORRECTION_VERSION + path, `${CORRECTIONS_READ}:${read.to}:${file}`)
    const key = CORRECTIONS + path
    const before = stateGet(db, key)
    const hits: CorrectionHit[] = read.from && before ? JSON.parse(before) : []
    const seen = new Set(hits.map(([model, ts]) => `${model}:${ts}`))
    for (const hit of read.hits) {
      const k = `${hit[0]}:${hit[1]}`
      if (!seen.has(k)) { seen.add(k); hits.push(hit) }
    }
    const value = hits.length ? JSON.stringify(hits) : undefined
    if (value === before) continue
    if (value) stateSet(db, key, value)
    else drop.run(key)
    stems.add(stemOf(path))
  }
  if (removeGone) {
    for (const key of stateKeys(db, CORRECTION_VERSION)) {
      const path = key.slice(CORRECTION_VERSION.length)
      if (!held.has(path) && existsSync(path)) drop.run(key)
    }
    for (const key of stateKeys(db, CORRECTIONS)) {
      const path = key.slice(CORRECTIONS.length)
      // The session of a file that is gone is kept, and so is what its replies admitted.
      if (!held.has(path) && existsSync(path)) { drop.run(key); stems.add(stemOf(path)) }
    }
  }
  if (!stems.size) return
  const del = db.prepare('DELETE FROM self_corrections WHERE session_native_id = ?')
  const ins = db.prepare('INSERT INTO self_corrections(session_native_id, model, ts, at_ms) VALUES (?, ?, ?, ?)')
  for (const stem of stems) del.run(stem)
  for (const key of stateKeys(db, CORRECTIONS)) {
    const stem = stemOf(key.slice(CORRECTIONS.length))
    if (!stems.has(stem)) continue
    for (const [model, ts, at] of JSON.parse(stateGet(db, key)!) as CorrectionHit[]) ins.run(stem, model, ts, at)
  }
}

// ── Sessions, turns and calls of one parse ─────────────────────────────

type Origin = { path: string; call: CachedCall; cwd?: string }
/// `again`: the same key in further files. Replies without an id are named by their time, so the copy of a log has them too.
type CallIndex = { byKey: Map<string, Origin>; again: Map<string, Origin[]>; sessionPath: Map<string, string>; pricedAs: Set<string> }

/// Each cached call by its key, with the file it came from and (Claude) the working folder carried forward.
function indexSection(
  provider: string, section: ProviderSection | undefined, storedPath?: (sessionId: string) => string | undefined,
): CallIndex {
  const byKey: CallIndex['byKey'] = new Map()
  const again: CallIndex['again'] = new Map()
  const pricedAs = new Set<string>()
  const sessionPath = new Map<string, string>()
  const rivals = new Map<string, Set<string>>()
  for (const [path, file] of Object.entries(section?.files ?? {})) {
    let cwd = file.start?.cwd
    for (const turn of file.turns) {
      const first = sessionPath.get(turn.sessionId)
      if (first === undefined) sessionPath.set(turn.sessionId, path)
      else if (first !== path) {
        const others = rivals.get(turn.sessionId)
        if (others) others.add(path)
        else rivals.set(turn.sessionId, new Set([path]))
      }
      for (const call of turn.calls) {
        if (provider === 'claude' && call.cwd) cwd = call.cwd
        if (call.pricedAs) pricedAs.add(call.pricedAs)
        const key = call.deduplicationKey
        const known = byKey.get(key)
        if (known?.path === path) continue
        const origin = { path, call, ...(cwd ? { cwd } : {}) }
        if (!known) byKey.set(key, origin)
        else if (!again.has(key)) again.set(key, [origin])
        else if (!again.get(key)!.some(other => other.path === path)) again.get(key)!.push(origin)
      }
    }
  }
  // Several files can name one session, and the reader does not hold them in the same order on every start.
  // The file a session is stored under stays its file for as long as that file still names it.
  for (const [id, others] of rivals) {
    const kept = storedPath?.(id)
    if (kept !== undefined && others.has(kept)) sessionPath.set(id, kept)
  }
  return { byKey, again, sessionPath, pricedAs }
}

/// Where a call of the session kept in the file `own` was read: there, if its key stands in it.
const originOf = (index: CallIndex, key: string, own: string): Origin | undefined => {
  const first = index.byKey.get(key)
  return first && first.path !== own ? index.again.get(key)?.find(other => other.path === own) ?? first : first
}

type Row = Record<string, unknown>

/// The saved file that holds a session: the one naming its id, else the one holding its first call.
function sessionSourcePath(provider: string, sessions: SessionSummary[], index: CallIndex): string {
  const id = sessions[0]!.sessionId
  const byId = index.sessionPath.get(id)
  if (byId) return byId
  for (const s of sessions) for (const t of s.turns) for (const c of t.assistantCalls) {
    const origin = index.byKey.get(c.deduplicationKey)
    if (origin) return origin.path
  }
  return `${provider}:session:${id}`
}

/// A network report's saved fingerprint is the time of the fetch, not a file: it is left out.
const isFileFingerprint = (file: CachedFile | undefined): boolean =>
  !!file && !(file.fingerprint.dev === 0 && file.fingerprint.ino === 0 && file.fingerprint.sizeBytes === 0)
type Account = NonNullable<SessionSummary['identity']>
type AccountResolver = (configDir: string | undefined, timestamp: string) => Account
type SourceId = (path: string) => number | undefined

type SessionGroups = Map<string, SessionPart[]>

/// A session's fingerprint is made from this, so a log is named by the number of its row and never by its path.
type SessionPayload = {
  account?: Account
  session: Row
  source: number
  records: Row[]
  slices: Row[]
  mcp: string[]
  turns: Array<{ turn: Row; prs: Row[]; calls: Array<{ account?: Account; call: Row; tools: Row[]; refs: Row[]; skills: string[]; subagents: Row[] }> }>
  sessionPrs: Row[]
  compactions: Row[]
  copies: Row[]
  spawnLinks: Row[]
}


function agentDescription(metaPath: string | undefined): string | null {
  if (!metaPath) return null
  try {
    const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as { description?: unknown }
    return typeof meta.description === 'string' ? meta.description.slice(0, 200) : null
  } catch { return null }
}

function prRow(url: string, how: string): Row | null {
  const m = PR.exec(url)
  return m ? { url, repo: m[1], number: Number(m[2]), how } : null
}

/// How a session got the pull request links its own log names. A link it got from another session, by the folder both ran in
/// or by the prompt one gave the other, is not stored: which links those are depends on every other session and on the
/// period of a report, so the reader gives them again (correlateCrossProviderPrSessions, in db/projects.ts).
const ownPrSource = ({ prAttributionSource: source }: SessionSummary) => source === 'transcript' || source === 'explicit-reference' ? source : undefined

/// The session in whose folder a sub-agent log lies. A resumed session takes the logs of its sub-agents along, and such a
/// copy can still name the old session as its parent.
const agentFolder = (path: string | undefined): string | undefined => /[\\/]([^\\/]+)[\\/]subagents[\\/]/.exec(path ?? '')?.[1]

/// The parent a session names, as its own tool recorded it.
const parentOf = (s: SessionSummary): string | undefined => s.lineage?.evidence === 'provider-recorded' && s.lineage.role === 'child'
  ? s.lineage.parentSessionId ?? s.parentSessionId : s.parentSessionId

function buildSession(
  provider: string,
  parts: SessionPart[],
  index: CallIndex,
  section: ProviderSection | undefined,
  matchesCorrection: (text: string) => boolean,
  description: string | null,
  sourcePath: string,
  sourceId: SourceId,
  accountAt?: AccountResolver,
): SessionPayload {
  const first = parts[0]!.session
  const nativeId = first.sessionId
  const pick = <T>(f: (s: SessionSummary) => T | undefined): T | undefined => {
    for (const { session } of parts) { const v = f(session); if (v !== undefined && v !== null) return v }
    return undefined
  }
  const ownPrs = pick(ownPrSource) ?? null
  const how = ownPrs ?? 'transcript'
  const firstTs = Math.min(...parts.map(p => ms(p.session.firstTimestamp) ?? Infinity))
  const lastTs = Math.max(...parts.map(p => ms(p.session.lastTimestamp) ?? -Infinity))
  const session: Row = {
    project: parts[0]!.project.projectPath || parts[0]!.project.project,
    working_directory: pick(s => s.workingDirectory) ?? null,
    title: pick(s => s.title) ?? null,
    first_ts: Number.isFinite(firstTs) ? firstTs : 0,
    last_ts: Number.isFinite(lastTs) ? lastTs : 0,
    lineage_role: pick(s => s.lineage?.evidence === 'provider-recorded' ? s.lineage.role : undefined) ?? null,
    parent_native_id: pick(parentOf) ?? null,
    is_sidechain: bool(parts.some(p => p.session.isSidechain)),
    agent_type: pick(s => s.agentType) ?? null,
    agent_name: pick(s => s.agentName) ?? null,
    agent_started_at: ms(pick(s => s.agentStartedAt)),
    agent_description: description,
    pr_attribution_source: ownPrs,
    retained_since: (() => { const since = pick(s => s.retained?.since); return since ? localMidnight(since) : null })(),
  }
  const records: Row[] = []
  const slices: Row[] = []
  const recordOf = new Map<string, number>()
  const mcp = new Set<string>()
  const turns: SessionPayload['turns'] = []
  const sessionPrs: Row[] = []
  const sessionPrSeen = new Set<string>()
  const compactions = new Map<number, Row>(section?.files[sourcePath]?.start?.compactions.map(ts => [ts, { ts }]))
  const spawnLinks = new Map<string, Row>()
  for (const [i, { project, session: s }] of parts.entries()) {
    const projectKey = project.projectPath || project.project
    const recordKey = s.projectSplit ? `split\0${s.projectSplit.primaryProjectPath}` : `summary\0${i}`
    let record = recordOf.get(recordKey)
    const from = (s as unknown as Record<symbol, DbSlice | undefined>)[DB_SLICE]
    if (record === undefined) {
      record = records.length
      recordOf.set(recordKey, record)
      records.push({ record, parent_native_id: parentOf(s) ?? null, title: s.title ?? null, agent_type: s.agentType ?? null,
        file_rank: from?.rank ?? null, own_name: from?.ownName ?? null, spawn_anchor: bool(from?.spawnAnchor), own_key: from?.ownKey ?? null })
    }
    if (!slices.some(x => x['record'] === record && x['project'] === projectKey)) {
      slices.push({ record, project: projectKey, project_path: project.projectPath || '', project_name: project.project, name: s.project || project.project,
        own: bool(from?.own), resolved: from?.resolved ?? null, folder_key: from?.key ?? null })
    }
    for (const m of s.mcpInventory ?? []) mcp.add(m)
    const given = s.prAttributionSource !== undefined && !ownPrSource(s)
    for (const url of given ? [] : s.prLinks ?? []) {
      const row = prRow(url, how)
      if (row && !sessionPrSeen.has(url)) { sessionPrSeen.add(url); sessionPrs.push(row) }
    }
    for (const [agentId, toolUseId] of Object.entries(s.agentSpawnLinks ?? {})) spawnLinks.set(agentId, { agent_id: agentId, tool_use_id: toolUseId, ambiguous: 0 })
    for (const agentId of s.ambiguousSpawnAgentIds ?? []) if (!spawnLinks.has(agentId)) spawnLinks.set(agentId, { agent_id: agentId, tool_use_id: null, ambiguous: 1 })
    // Account switches can happen mid-session. The legacy identity split
    // credits calls at their own timestamps and sessions at their start.
    const config = s.source?.kind === 'claude-config' ? s.source.path : undefined
    const accountOf = s.identity ? (ts: string) => accountAt?.(config, ts) ?? s.identity : undefined
    for (const t of s.turns) turns.push(buildTurn(provider, given ? { ...t, prRefs: undefined } : t, projectKey, record, how, index, sourcePath, compactions, matchesCorrection, sourceId, accountOf))
  }
  const copies: Row[] = []
  const origin = section?.files[sourcePath]?.copyOrigin
  if (Array.isArray(origin)) {
    for (const o of origin as Array<{ id?: unknown; forkAt?: unknown }>) {
      if (typeof o?.id === 'string' && !copies.some(c => c['parent_native_id'] === o.id)) {
        copies.push({ parent_native_id: o.id, fork_at_step: typeof o.forkAt === 'number' ? o.forkAt : null })
      }
    }
  }
  return {
    account: first.identity, session, source: sourceId(sourcePath)!, records, slices, mcp: [...mcp].sort(), turns, sessionPrs,
    compactions: [...compactions.values()].sort((a, b) => Number(a['ts']) - Number(b['ts'])),
    // The reader of a grown log names them in another order than one that reads it whole.
    copies, spawnLinks: [...spawnLinks].sort(([a], [b]) => a < b ? -1 : 1).map(([, row]) => row),
  }
}

function buildTurn(
  provider: string, t: ClassifiedTurn, projectKey: string, record: number, how: string,
  index: CallIndex, own: string, compactions: Map<number, Row>, matchesCorrection: (text: string) => boolean,
  sourceId: SourceId, accountOf?: (ts: string) => Account | undefined,
): SessionPayload['turns'][number] {
  // A time nobody can read is as good as none.
  const asked = ms(t.timestamp)
  const tsIso = (asked === null ? undefined : t.timestamp) ?? t.assistantCalls[0]?.timestamp ?? ''
  const behavioral = !t.projectContinuation && t.assistantCalls.some(c => !c.supplementaryAccounting)
  const origins = t.assistantCalls.map(c => originOf(index, c.deduplicationKey, own))
  const firstOf = <K extends keyof CachedCall>(k: K): CachedCall[K] | undefined => origins.find(o => o?.call[k] !== undefined)?.call[k]
  const turn: Row = {
    project: projectKey, ts: asked ?? ms(tsIso) ?? 0, ts_text: textIfFiner(t.timestamp), day: tsIso ? dayOf(tsIso) : 0,
    user_message: (t.userMessage ?? '').slice(0, 2000), git_branch: t.gitBranch ?? null, category: t.category, sub_category: t.subCategory ?? null,
    counted: bool(behavioral), retries: t.retries, has_edits: bool(t.hasEdits), one_shot: bool(behavioral && t.hasEdits && t.retries === 0),
    project_continuation: bool(t.projectContinuation), interaction_key: firstOf('interactionKey') ?? null, prompt_at: ms(firstOf('promptAt')),
    correction: bool(t.userMessage && matchesCorrection(t.userMessage)), calls: t.assistantCalls.length,
    cost_usd: t.assistantCalls.reduce((a, c) => a + c.costUSD, 0), record, native_id: null,
  }
  const prs: Row[] = []
  for (const url of new Set(t.prRefs ?? [])) { const row = prRow(url, how); if (row) prs.push(row) }
  const spawnIds = [...(t.spawnToolUseIds ?? [])]
  const calls = t.assistantCalls.map((c, ci) => {
    const origin = origins[ci]
    const cc = origin?.call
    if (cc) for (const ts of compactionsOf(cc)) if (!compactions.has(ts)) compactions.set(ts, { ts })
    const u = c.usage
    const call: Row = {
      source: origin ? sourceId(origin.path) ?? null : null, model: c.model, ts: ms(c.timestamp) ?? 0, ts_text: textIfFiner(c.timestamp), day: dayOf(c.timestamp),
      dedup_key: c.deduplicationKey, row_kind: provider === 'vercel-gateway' ? 'daily' : 'request',
      report_flags: (c.costBasis !== undefined ? CALL_FLAGS.costBasis : 0)
        | (c.isEstimated ? CALL_FLAGS.estimated : 0)
        | (c.isLocalSavings ? CALL_FLAGS.localSavings : 0)
        | (c.cwd !== undefined ? CALL_FLAGS.cwd : 0)
        | (c.estimatedCostUSD !== undefined ? CALL_FLAGS.estimatedCost : 0)
        | (c.savingsUSD !== undefined ? CALL_FLAGS.savings : 0)
        | (c.requestCount !== undefined ? CALL_FLAGS.requestCount : 0)
        | (c.cacheCreationOneHourTokens !== undefined ? CALL_FLAGS.oneHour : 0),
      supplementary: bool(c.supplementaryAccounting), twin_of: c.twinOf ?? null, request_count: c.requestCount ?? 1,
      speed: c.speed, effort: c.effort ?? null, route: c.route ?? null, billing: c.billing ?? null, failure: c.failure ?? null, interrupted: bool(c.interrupted),
      input_tokens: u.inputTokens, output_tokens: u.outputTokens, reasoning_tokens: u.reasoningTokens, cache_write_tokens: u.cacheCreationInputTokens,
      cache_write_1h_tokens: c.cacheCreationOneHourTokens ?? 0, cache_read_tokens: u.cacheReadInputTokens, cached_input_tokens: u.cachedInputTokens,
      web_search_requests: u.webSearchRequests,
      cost_usd: c.costUSD, cost_basis: c.costBasis ?? 'calculated', list_cost_usd: c.listCostUSD ?? null, tool_cost_usd: cc?.costUSD ?? null,
      fallback_cost_usd: cc?.fallbackCostUSD ?? null, estimated_cost_usd: c.isEstimated ? (c.estimatedCostUSD ?? c.costUSD) : 0,
      cost_rung: cc?.costRung ?? null, savings_usd: c.savingsUSD ?? 0, savings_baseline_model: c.savingsBaselineModel ?? null,
      nano_aiu: c.nanoAiu ?? null, request_multiplier: cc?.requestMultiplier ?? null,
      generation_ms: c.generationMs ?? null, active_duration_ms: c.activeDurationMs ?? null, active_generated_tokens: c.activeGeneratedTokens ?? null,
      tool_wait_ms: c.toolWaitMs ?? null,
      cwd: c.cwd ?? (c as unknown as Record<symbol, string | undefined>)[DB_CWD] ?? origin?.cwd ?? (cc?.workingDirectoryProvenance === 'provider-field' ? cc.workingDirectory ?? null : null),
      loc_added: c.locAdded ?? 0, loc_removed: c.locRemoved ?? 0, edit_failed: cc?.editFailed ?? 0, tool_errors: c.toolErrors ?? 0,
      user_modified: bool(c.userModified), has_agent_spawn: bool(c.hasAgentSpawn), has_plan_mode: bool(c.hasPlanMode),
      api_call_id: cc?.apiCallId ?? null, helper_run: c.helperRun ?? null, usage_record: c.usageRecord ?? null, initiator: cc?.initiator ?? null, compacted_at: ms(cc?.compactedAt),
      project_from_steps: bool(c.projectFromSteps),
    }
    const tools: Row[] = []
    const refs: Row[] = []
    c.tools.forEach((tool, i) => {
      const step = c.toolSteps?.[i]
      tools.push({ kind: 'name', step: 0, position: i, tool, mcp_server: tool.startsWith('mcp__') ? tool.split('__')[1] ?? null : null,
        file_path: null, command: null, bash_command: null, cwd: null,
        at_ms: whole(step?.at), duration_ms: whole(step?.ms), output_chars: whole(step?.chars), exit_code: step?.exitCode ?? null, cause: step?.cause ?? null })
    })
    c.bashCommands.forEach((cmd, i) => tools.push({ kind: 'bash', step: 0, position: i, tool: 'Bash', mcp_server: null, file_path: null, command: null,
      bash_command: cmd, cwd: null, at_ms: null, duration_ms: null, output_chars: null, exit_code: null, cause: null }))
    ;(c.toolSequence ?? []).forEach((step, si) => step.forEach((tc, pi) => {
      tools.push({ kind: 'seq', step: si, position: pi, tool: tc.tool, mcp_server: null, file_path: tc.file ?? null, command: tc.command ?? null,
        bash_command: null, cwd: tc.cwd ?? null, at_ms: null, duration_ms: null, output_chars: null, exit_code: null, cause: null })
      for (const v of new Set(tc.commits ?? [])) refs.push({ step: si, position: pi, kind: 'commit', value: v })
      for (const v of new Set(tc.printed ?? [])) refs.push({ step: si, position: pi, kind: 'printed', value: v })
    }))
    const subagents = (c.subagentTypes ?? []).map((type, i) => ({ position: i, subagent_type: type, spawn_tool_use_id: spawnIds.shift() ?? null }))
    return { account: accountOf?.(c.timestamp), call, tools, refs, skills: [...new Set(c.skills ?? [])], subagents }
  })
  return { turn, prs, calls }
}

type Statements = Record<string, StatementSync>

// Millions of rows go into these two. Values bound by place, and the row number taken from the run instead of asked back,
// cost a quarter of what names and RETURNING do.
export const CALL_COLUMNS = ['session_id', 'turn_id', 'source_id', 'provider_id', 'model_id', 'account_id', 'parser_id', 'ts', 'ts_text', 'day',
  'dedup_key', 'dedup_hash', 'counted', 'row_kind', 'report_flags', 'supplementary', 'twin_of', 'request_count', 'speed', 'effort', 'route',
  'billing', 'failure', 'interrupted', 'input_tokens', 'output_tokens', 'reasoning_tokens', 'cache_write_tokens', 'cache_write_1h_tokens',
  'cache_read_tokens', 'cached_input_tokens', 'web_search_requests', 'cost_usd', 'cost_basis', 'list_cost_usd', 'tool_cost_usd',
  'fallback_cost_usd', 'estimated_cost_usd', 'cost_rung', 'savings_usd', 'savings_baseline_model_id', 'nano_aiu', 'request_multiplier',
  'generation_ms', 'active_duration_ms', 'active_generated_tokens', 'tool_wait_ms', 'cwd', 'loc_added', 'loc_removed', 'edit_failed',
  'tool_errors', 'user_modified', 'has_agent_spawn', 'has_plan_mode', 'api_call_id', 'helper_run', 'usage_record', 'initiator',
  'compacted_at', 'project_from_steps'] as const
export const TOOL_COLUMNS = ['kind', 'step', 'position', 'tool', 'mcp_server', 'file_path', 'command', 'bash_command', 'cwd', 'at_ms', 'duration_ms',
  'output_chars', 'exit_code', 'cause'] as const
type Value = string | number | bigint | null

function prepare(db: DatabaseSync): Statements {
  const s = (sql: string) => db.prepare(sql)
  return {
    project: s(`INSERT INTO projects(path_key, path, name, repo_key, repo_by_folder, temporary) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(path_key) DO UPDATE SET path_key = path_key RETURNING id`),
    source: s(`INSERT INTO sources(provider_id, path, kind, label, dev, ino, mtime_ms, size_bytes, read_offset, state, failed_at, retry_count,
      retain_while_present, parser_version, root_key, root_path, durable, first_seen, last_seen)
      VALUES ($p, $path, $kind, $label, $dev, $ino, $mtime, $size, $offset, $state, $failed_at, $retry, $retain, $version, $root_key, $root_path, $durable, $now, $now)
      ON CONFLICT(provider_id, path) DO UPDATE SET kind = excluded.kind, label = excluded.label, dev = excluded.dev, ino = excluded.ino,
        mtime_ms = excluded.mtime_ms, size_bytes = excluded.size_bytes, read_offset = excluded.read_offset, state = excluded.state,
        failed_at = excluded.failed_at, retry_count = excluded.retry_count, retain_while_present = excluded.retain_while_present,
        parser_version = excluded.parser_version, root_key = excluded.root_key, root_path = excluded.root_path, durable = excluded.durable,
        last_seen = excluded.last_seen RETURNING id`),
    sourceId: s('SELECT id, state FROM sources WHERE provider_id = ? AND path = ?'),
    account: s(`INSERT INTO accounts(provider_id,account_key,label,plan) VALUES (?,?,?,?)
      ON CONFLICT(provider_id,account_key) DO UPDATE SET label=excluded.label,plan=excluded.plan RETURNING id`),
    session: s(`INSERT INTO sessions(provider_id, source_id, native_id, project_id, account_id, working_directory, title, first_ts, last_ts, lineage_role,
      parent_native_id, is_sidechain, agent_type, agent_name, agent_started_at, agent_description, pr_attribution_source, retained_since)
      VALUES ($p, $source, $native, $project, $account, $working_directory, $title, $first_ts, $last_ts, $lineage_role, $parent_native_id, $is_sidechain,
        $agent_type, $agent_name, $agent_started_at, $agent_description, $pr_attribution_source, $retained_since)
      ON CONFLICT(provider_id, native_id) DO UPDATE SET source_id = excluded.source_id, project_id = excluded.project_id, account_id = excluded.account_id,
        working_directory = excluded.working_directory, title = excluded.title, first_ts = excluded.first_ts, last_ts = excluded.last_ts,
        lineage_role = excluded.lineage_role, parent_native_id = excluded.parent_native_id, is_sidechain = excluded.is_sidechain,
        agent_type = excluded.agent_type, agent_name = excluded.agent_name, agent_started_at = excluded.agent_started_at,
        agent_description = excluded.agent_description, pr_attribution_source = excluded.pr_attribution_source,
        retained_since = excluded.retained_since RETURNING id`),
    sessionId: s('SELECT id, first_ts, last_ts, parent_native_id, retained_since FROM sessions WHERE provider_id = ? AND native_id = ?'),
    record: s(`INSERT INTO session_records(session_id, record, parent_native_id, title, agent_type, file_rank, own_name, spawn_anchor, own_key)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    slice: s('INSERT OR IGNORE INTO session_slices(session_id, record, project_id, name, own, resolved, folder_key) VALUES (?, ?, ?, ?, ?, ?, ?)'),
    mcp: s('INSERT OR IGNORE INTO session_mcp_servers(session_id, server) VALUES (?, ?)'),
    turn: s(`INSERT INTO turns(session_id, provider_id, project_id, ordinal, ts, ts_text, day, user_message, git_branch, category, sub_category,
      counted, retries, has_edits, one_shot, project_continuation, interaction_key, prompt_at, correction, calls, cost_usd, record, native_id)
      VALUES ($session, $p, $project, $ordinal, $ts, $ts_text, $day, $user_message, $git_branch, $category, $sub_category, $counted, $retries,
        $has_edits, $one_shot, $project_continuation, $interaction_key, $prompt_at, $correction, $calls, $cost_usd, $record, $native_id) RETURNING id`),
    turnAgain: s(`UPDATE turns SET (provider_id, project_id, ts, ts_text, day, user_message, git_branch, category, sub_category, counted, retries,
      has_edits, one_shot, project_continuation, interaction_key, prompt_at, correction, calls, cost_usd, record, native_id)
      = ($p, $project, $ts, $ts_text, $day, $user_message, $git_branch, $category, $sub_category, $counted, $retries,
        $has_edits, $one_shot, $project_continuation, $interaction_key, $prompt_at, $correction, $calls, $cost_usd, $record, $native_id)
      WHERE session_id = $session AND ordinal = $ordinal RETURNING id`),
    call: s(`INSERT INTO calls(${CALL_COLUMNS.join(', ')}) VALUES (${CALL_COLUMNS.map(() => '?').join(', ')})`),
    tool: s(`INSERT INTO tool_calls(call_id, ${TOOL_COLUMNS.join(', ')}) VALUES (?, ${TOOL_COLUMNS.map(() => '?').join(', ')})`),
    ref: s('INSERT OR IGNORE INTO tool_call_refs(tool_call_id, kind, value) VALUES (?, ?, ?)'),
    skill: s('INSERT OR IGNORE INTO call_skills(call_id, skill) VALUES (?, ?)'),
    subagent: s('INSERT INTO call_subagents(call_id, position, subagent_type, spawn_tool_use_id) VALUES (?, ?, ?, ?)'),
    pr: s('INSERT INTO pr_links(session_id, turn_id, url, repo, number, how) VALUES (?, ?, ?, ?, ?, ?)'),
    compaction: s('INSERT OR IGNORE INTO compactions(session_id, ts) VALUES (?, ?)'),
    copy: s('INSERT OR IGNORE INTO session_copies(session_id, parent_native_id, fork_at_step) VALUES (?, ?, ?)'),
    spawn: s('INSERT OR REPLACE INTO agent_spawn_links(parent_session_id, agent_id, tool_use_id, ambiguous) VALUES (?, ?, ?, ?)'),
  }
}

/// Turns that stay as they are stored: `count` of them, stored from place `was` on, now from place `at` on.
type Stay = { was: number; at: number; count: number }
/// `stays` is left out when nothing is known of the stored turns, `of` in number.
type SessionChange = { digest: string; hashes: string[]; stays?: Stay[]; of: number }

const TURN_HASH = 12
const turnHash = (turn: SessionPayload['turns'][number]): string => sha(turn).slice(0, TURN_HASH)
const chained = (before: string, turn: string): string => createHash('sha1').update(before + turn).digest('hex')

function metadataHash({ turns: _, ...rest }: SessionPayload): string {
  // The place of its log among the others is not of the session: a new log before it moves it on.
  return sha({ ...rest, records: rest.records.map(record => ({ ...record, file_rank: null })) })
}

// A source append can reprice, reclassify or move an earlier turn. Only reuse
// rows when *every* normalized field (including tool details and ownership)
// in the entire old prefix still matches. The fingerprint holds how many turns there are, a hash of them all, one of the
// rest and one of all turns but the last, which can still receive tool results. A hash of turns is made from the one before
// it and the next turn. No raw session data is kept in state.
function sessionChange(payload: SessionPayload, previous?: string, lastTs?: number): SessionChange {
  const { turns } = payload
  const hashes = turns.map(turnHash)
  const upTo = [sha(payload.source)]
  for (const hash of hashes) upTo.push(chained(upTo.at(-1)!, hash))
  const digest = [turns.length, upTo[turns.length], metadataHash(payload), upTo[turns.length - 1] ?? ''].join(':')
  const parts = previous?.split(':') ?? []
  const of = parts.length === 4 && /^\d+$/.test(parts[0]!) ? Number(parts[0]) : 0
  const count = !of || of > turns.length ? undefined : upTo[of] === parts[1] ? of
    : lastTs !== undefined && Number(payload.session['last_ts']) >= lastTs && upTo[of - 1] === parts[3] ? of - 1 : undefined
  return { digest, hashes, stays: count === undefined ? undefined : count ? [{ was: 0, at: 0, count }] : [], of }
}

/// The turns of a session that is read from several logs or lies in several folders, each as a short hash, one list per
/// record and folder. Such a session grows in the middle, where the log or the folder that grew has its turns. The lists are
/// bound to the fingerprint of the turns they describe.
const TURNS = 'turns:'

function turnLists({ source, turns, slices }: SessionPayload, hashes: string[]): Array<[key: string, hashes: string[]]> | undefined {
  const several = slices.length > 1 || new Set(turns.flatMap(({ calls }) => calls.map(({ call }) => call['source'] ?? source))).size > 1
  if (!several) return undefined
  const lists: Array<[string, string[]]> = []
  let last: string | undefined
  for (const [i, { turn }] of turns.entries()) {
    const key = listKey(turn)
    if (key !== last) lists.push([key, []])
    last = key
    lists.at(-1)![1].push(hashes[i]!)
  }
  return lists
}
const listKey = ({ record, project }: Row): string => sha(`${record}\0${project}`).slice(0, TURN_HASH)
const listsText = (lists: Array<[string, string[]]>): string => lists.map(([key, hashes]) => `${key}=${hashes.join('')}`).join(';')
/// What is stored of them, if it is of these turns.
function listsOf(held: string | undefined, digest: string | undefined): Array<[key: string, hashes: string[]]> | undefined {
  const [bound, text] = held?.split(':') ?? []
  if (!text || bound !== digest?.split(':')[1]) return undefined
  return text.split(';').map(list => [list.slice(0, TURN_HASH), list.slice(TURN_HASH + 1).match(new RegExp(`.{${TURN_HASH}}`, 'g')) ?? []])
}

/// What changed in a session whose log was read from its last turn on (db/tail.ts). The turns before are those of the stored
/// fingerprint, and the new one is as the whole log would give it. `places`: where each of the turns that were read is.
function tailChange(
  db: DatabaseSync, sessionId: number, payload: SessionPayload, parts: SessionPart[], start: LogStart, previous: string | undefined, held: string | undefined,
): SessionChange & { stays: Stay[]; places: number[]; total: number; lists?: Array<[key: string, hashes: string[]]> } {
  if (!previous || previous !== start.digest) throw new StartNeeded('other rows than those the tail goes on from')
  // The links of the turns before are stored with how the session got them.
  if (start.prLinks?.length && db.prepare('SELECT pr_attribution_source AS how FROM sessions WHERE id = ?').get(sessionId)!['how'] !== payload.session['pr_attribution_source']) throw new StartNeeded('the first pull request line')
  const stored = db.prepare('SELECT first_ordinal, turn_count FROM report_slices WHERE session_id = ? ORDER BY first_ordinal').all(sessionId)
    .map(row => ({ first: Number(row['first_ordinal']), count: Number(row['turn_count']) }))
  const known = parts.length > 1 ? listsOf(held, previous) : undefined
  if (parts.length > 1 && known?.length !== parts.length || stored.length !== parts.length || payload.slices.length !== parts.length) throw new StartNeeded('the turns of each folder are not known')
  const hashes = payload.turns.map(turnHash)
  const stays: Stay[] = [], places: number[] = [], lists: Array<[string, string[]]> = []
  let total = 0
  for (const [i, { session }] of parts.entries()) {
    const { before } = tailPart(session)!, { first, count } = stored[i]!, own = hashes.slice(places.length, places.length + session.turns.length)
    // Of the turn it goes on from a folder can have no call, and the only folder has it.
    if (count - before !== 1 && (!known || count !== before)) throw new StartNeeded('other turns than those stored')
    if (known) {
      const key = listKey(payload.slices[i]!)
      if (known[i]![0] !== key || known[i]![1].length !== count) throw new StartNeeded('the turns of each folder are not known')
      lists.push([key, [...known[i]![1].slice(0, before), ...own]])
    }
    if (before) stays.push({ was: first, at: total, count: before })
    for (let n = 0; n < own.length; n++) places.push(total + before + n)
    total += before + own.length
  }
  let last = '', upTo = known ? sha(payload.source) : previous.split(':')[3]!
  for (const hash of known ? lists.flatMap(([, hashes]) => hashes) : hashes) [last, upTo] = [upTo, chained(upTo, hash)]
  return { digest: [total, upTo, metadataHash(payload), last].join(':'), hashes, stays, of: stored.reduce((sum, { count }) => sum + count, 0), places, total, ...(known ? { lists } : {}) }
}

/// The turns that are as they were, at the start and at the end of each list. Undefined when that is not certain.
function turnsThatStay(
  db: DatabaseSync, sessionId: number, payload: SessionPayload, lists: Array<[string, string[]]>, held: string | undefined, digest: string | undefined,
): { stays: Stay[]; of: number } | undefined {
  const known = listsOf(held, digest)
  if (!known) return undefined
  let of = 0
  const was = new Map<string, { from: number; hashes: string[] }>()
  for (const [key, hashes] of known) {
    if (was.has(key)) return undefined
    was.set(key, { from: of, hashes })
    of += hashes.length
  }
  const stays: Stay[] = []
  let at = 0
  for (const [key, hashes] of lists) {
    const old = was.get(key)
    was.delete(key)
    if (old) {
      const most = Math.min(old.hashes.length, hashes.length)
      let start = 0
      while (start < most && old.hashes[start] === hashes[start]) start++
      let end = 0
      while (end < most - start && old.hashes[old.hashes.length - 1 - end] === hashes[hashes.length - 1 - end]) end++
      if (start) stays.push({ was: old.from, at, count: start })
      if (end) stays.push({ was: old.from + old.hashes.length - end, at: at + hashes.length - end, count: end })
    }
    at += hashes.length
  }
  // The folders of a session can change places, and a key can come twice.
  if (new Set(lists.map(([key]) => key)).size < lists.length || stays.some((stay, i) => i > 0 && stay.was < stays[i - 1]!.was)) return undefined
  // Calls of one name are told apart by their order, so none of them may be among the turns that change and those that stay after the first of these.
  const names = (turns: SessionPayload['turns']) => turns.flatMap(({ calls }) => calls.map(({ call }) => `${call['source'] ?? payload.source}\0${call['dedup_key']}`))
  const first = stays[0]?.at === 0 && stays[0].was === 0 ? stays[0].count : 0
  const after = new Set(names(payload.turns.filter((_, i) => i >= first && stays.some(({ at, count }) => i >= at && i < at + count))))
  if (after.size) {
    const callsOf = db.prepare('SELECT c.source_id, CAST(c.dedup_key AS BLOB) AS name FROM turns t JOIN calls c ON c.turn_id = t.id WHERE t.session_id = ? AND t.ordinal >= ? AND t.ordinal < ?')
    const gone = gaps(of, stays.map(({ was, count }) => [was, count])).flatMap(([from, count]) => callsOf.all(sessionId, from, from + count).map(row => `${row['source_id']}\0${Buffer.from(row['name'] as Uint8Array)}`))
    const come = gaps(payload.turns.length, stays.map(({ at, count }) => [at, count])).flatMap(([from, count]) => names(payload.turns.slice(from, from + count)))
    if ([...come, ...gone].some(name => after.has(name))) return undefined
  }
  return { stays, of }
}

/// Where the turn is now that was stored at `ordinal` and is no longer as it was: as far behind the turns before it that stay.
function placeOf(stays: Stay[], now: Array<[from: number, count: number]>, ordinal: number): number | undefined {
  const before = stays.filter(({ was }) => was < ordinal).at(-1)
  const from = before ? before.at + before.count : 0, place = from + ordinal - (before ? before.was + before.count : 0)
  return now.some(([start, count]) => start === from && place < start + count) ? place : undefined
}

/// The stretches of `of` places that are in none of `parts` (in order).
function gaps(of: number, parts: Array<[from: number, count: number]>): Array<[from: number, count: number]> {
  const out: Array<[number, number]> = []
  let next = 0
  for (const [from, count] of [...parts, [of, 0]] as Array<[number, number]>) {
    if (from > next) out.push([next, from - next])
    next = from + count
  }
  return out
}

/// Moves the turns that stay to their new places. A session has each place only once, so those that move back begin with the
/// first and those that move on with the last.
function movePlaces(db: DatabaseSync, sessionId: number, stays: Stay[]): void {
  const move = db.prepare('UPDATE turns SET ordinal = ? WHERE session_id = ? AND ordinal = ?')
  const back = stays.filter(({ was, at }) => at < was), on = stays.filter(({ was, at }) => at > was)
  for (const { was, at, count } of back) for (let i = 0; i < count; i++) move.run(at + i, sessionId, was + i)
  for (const { was, at, count } of on.reverse()) for (let i = count - 1; i >= 0; i--) move.run(at + i, sessionId, was + i)
  if (!back.length && !on.length) return
  const moved = JSON.stringify([...back, ...on])
  for (const [table, column] of [['session_day', 'first_ordinal'], ['turn_parts', 'ordinal']] as const) {
    db.prepare(`UPDATE ${table} SET ${column} = ${column} + m.by FROM (SELECT value ->> 'was' AS was, value ->> 'count' AS n, (value ->> 'at') - (value ->> 'was') AS by FROM json_each(?)) m
      WHERE session_id = ? AND ${column} >= m.was AND ${column} < m.was + m.n`).run(moved, sessionId)
  }
}

const SESSION_METADATA = ['compactions', 'session_records', 'session_slices', 'session_mcp_servers', 'session_copies', 'agent_spawn_links']

/// The lists of a session that are stored as this update has them, and so stay.
function sameLists(db: DatabaseSync, sessionId: number, { mcp, spawnLinks, records, slices, compactions, copies, sessionPrs }: SessionPayload): Set<string> {
  const lists = new Set<string>()
  const compare = (table: string, columns: string[], rows: Row[], where = 'session_id = ?', from = table) => {
    const stored = db.prepare(`SELECT ${columns.join(', ')} FROM ${from} WHERE ${where}`).all(sessionId).map(row => JSON.stringify(Object.values(row)))
    const now = [...new Set(rows.map(row => JSON.stringify(columns.map(column => row[column.split(' ').at(-1)!] ?? null))))]
    // The links stand in the order in which the session named them.
    const inOrder = (list: string[]) => JSON.stringify(table === 'pr_links' ? list : list.sort())
    if (inOrder(stored) === inOrder(now)) lists.add(table)
  }
  compare('session_mcp_servers', ['server'], mcp.map(server => ({ server })))
  compare('agent_spawn_links', ['agent_id', 'tool_use_id', 'ambiguous'], spawnLinks, 'parent_session_id = ?')
  compare('session_records', ['record', 'parent_native_id', 'title', 'agent_type', 'file_rank', 'own_name', 'spawn_anchor', 'own_key'], records)
  compare('session_slices', ['record', 'p.path_key AS project', 'l.name AS name', 'own', 'resolved', 'folder_key'], slices, 'session_id = ?', 'session_slices l JOIN projects p ON p.id = l.project_id')
  compare('compactions', ['ts'], compactions)
  compare('session_copies', ['parent_native_id', 'fork_at_step'], copies)
  compare('pr_links', ['url', 'repo', 'number', 'how'], sessionPrs, 'session_id = ? AND turn_id IS NULL ORDER BY id')
  return lists
}

/// `turnsStay`: some of its turns do. `same`: the lists that stay.
function clearSession(db: DatabaseSync, sessionId: number, turnsStay: boolean, same: ReadonlySet<string>): void {
  if (turnsStay) {
    if (!same.has('pr_links')) db.prepare('DELETE FROM pr_links WHERE session_id = ? AND turn_id IS NULL').run(sessionId)
  } else {
    for (const table of ['calls', 'pr_links', 'turns']) {
      db.prepare(`DELETE FROM ${table} WHERE session_id = ?`).run(sessionId)
    }
  }
  for (const table of SESSION_METADATA) if (!same.has(table)) {
    db.prepare(`DELETE FROM ${table} WHERE ${table === 'agent_spawn_links' ? 'parent_session_id' : 'session_id'} = ?`).run(sessionId)
  }
}

/// The columns that say what a call was. The others say where it is stored and who read it.
const CALL_FACTS = CALL_COLUMNS.filter(column => !['session_id', 'turn_id', 'parser_id', 'dedup_hash'].includes(column))
type CallParts = { tools: Row[]; refs: Row[]; skills: string[]; subagents: Row[] }
const callText = (values: Record<string, unknown>, { tools, refs, skills, subagents }: CallParts): string => JSON.stringify([
  CALL_FACTS.map(column => values[column]), tools.map(tool => TOOL_COLUMNS.map(column => tool[column])),
  refs.map(({ step, position, kind, value }) => [step, position, kind, value].join('\0')).sort(), [...skills].sort(),
  subagents.map(({ position, subagent_type, spawn_tool_use_id }) => [position, subagent_type, spawn_tool_use_id])])

/// The calls of a stored turn in their order, each as a text to compare. A turn can go on for hours and hold hundreds, and one
/// that is stored as this update has it stays. Asked of the rows themselves, so it holds in every process.
function storedTurnCalls(db: DatabaseSync, turnId: number): Array<{ id: number; text: string }> {
  const calls = db.prepare(`SELECT id, ${CALL_FACTS.join(', ')} FROM calls WHERE turn_id = ? ORDER BY id`).all(turnId)
  const parts = new Map(calls.map(({ id }) => [Number(id), { tools: [], refs: [], skills: [], subagents: [] } as CallParts]))
  const each = (sql: string, add: (parts: CallParts, row: Row) => void) => { for (const row of db.prepare(sql).all(turnId)) add(parts.get(Number(row['call_id']))!, row) }
  each(`SELECT k.call_id, ${TOOL_COLUMNS.map(column => `k.${column}`).join(', ')} FROM calls c JOIN tool_calls k ON k.call_id = c.id WHERE c.turn_id = ? ORDER BY k.id`, ({ tools }, row) => tools.push(row))
  each('SELECT k.call_id, k.step, k.position, r.kind, r.value FROM calls c JOIN tool_calls k ON k.call_id = c.id JOIN tool_call_refs r ON r.tool_call_id = k.id WHERE c.turn_id = ?', ({ refs }, row) => refs.push(row))
  each('SELECT s.call_id, s.skill FROM calls c JOIN call_skills s ON s.call_id = c.id WHERE c.turn_id = ?', ({ skills }, row) => skills.push(String(row['skill'])))
  each('SELECT a.call_id, a.position, a.subagent_type, a.spawn_tool_use_id FROM calls c JOIN call_subagents a ON a.call_id = c.id WHERE c.turn_id = ? ORDER BY a.position', ({ subagents }, row) => subagents.push(row))
  return calls.map(({ id, ...values }) => ({ id: Number(id), text: callText(values, parts.get(Number(id))!) }))
}

function callDays(db: DatabaseSync, sessionId: number): number[] {
  return (db.prepare('SELECT DISTINCT day FROM calls WHERE session_id = ?').all(sessionId) as Array<{ day: number }>).map(r => Number(r.day))
}

/// The days a session's stored turns count on. A turn asked before midnight and answered after it counts on
/// the first day and has its calls on the second, so the call days alone can miss one.
function turnDays(db: DatabaseSync, sessionId: number): number[] {
  return (db.prepare('SELECT DISTINCT day FROM turns WHERE session_id = ?').all(sessionId) as Array<{ day: number }>).map(r => Number(r.day))
}

// Warm session-cache hits bypass provider saves. During explicit refresh, seed
// checkpoints from the exact versioned result file (legacy only on ENOENT).
// These files can span hundreds of MB, so skip unchanged files on later runs.
async function mirrorResultFile(current: string, legacy: string, mirror: (text: string) => Promise<void>): Promise<void> {
  for (const name of [current, legacy]) {
    const path = join(getCodeburnCacheDir(), name)
    const file = await stat(path).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== 'ENOENT') throw err
      return null
    })
    if (!file) continue
    const db = database()
    const key = 'checkpoint:' + current
    const digest = sha([path, file.dev, file.ino, file.size, file.mtimeMs, file.ctimeMs])
    if (stateGet(db, key) === digest) return
    await mirror(await readFile(path, 'utf8'))
    const error = captures.getStore()?.writeError
    if (error) throw error
    inTransaction(db, () => stateSet(db, key, digest))
    return
  }
}

export async function mirrorStoredCheckpoints(provider?: string): Promise<void> {
  if (!dbWriterOn()) return
  if ((!provider || provider === 'all' || provider === 'codex') && !captures.getStore()?.codexFlushed) {
    const codex = await import('./codex-cache.js')
    await mirrorResultFile(codex.codexCacheFileName(), codex.CODEX_LEGACY_CACHE_FILE, codex.mirrorStoredCodexResume)
  }
  if (!provider || provider === 'all' || provider === 'cursor') {
    const cursor = await import('./cursor-cache.js')
    await mirrorResultFile(cursor.cursorCacheFileName(), cursor.CURSOR_LEGACY_CACHE_FILE, cursor.mirrorStoredCursorCoverage)
    const { loadCursorImport, cursorImportPath } = await import('./cursor-import.js')
    const store = await loadCursorImport()
    if (store) await writeImportCoverage(store.ranges)
    else if (stateGet(database(), 'coverage:cursor-import')) {
      // The legacy loader treats inaccessible files as absent. Only ENOENT
      // authorizes deleting a previous import's coverage.
      await stat(cursorImportPath()).catch(async (err: NodeJS.ErrnoException) => {
        if (err.code !== 'ENOENT') throw err
        await writeImportCoverage([])
      })
    }
  }
}

/** Publish the report under its refresh lock. Explicit refreshes fail closed.
 * A failed ordinary mirror must never change the result of a legacy report. */
export async function writeParsedProjects(projects: ProjectSummary[], context: ParseWriteContext, strict: boolean): Promise<void> {
  try {
    const sideError = captures.getStore()?.writeError
    if (sideError) {
      if (strict) throw sideError
      context = { ...context, allTime: false }
    }
    // A file that could not be read is settled, and a complete scan publishes
    // around it. A partial scan holds back its whole tool, as it always has.
    if (!context.allTime) {
      const unread = context.walked.filter(name => Object.values(context.sections[name]?.files ?? {}).some(file => file.failed))
      if (unread.length) context = { ...context, failed: [...new Set([...context.failed, ...unread])] }
    }
    if (strict && !context.alone && (!context.allTime || context.failed.length)) {
      throw new Error('Incomplete session scan, cannot publish SQLite snapshot')
    }
    if (strict) await completeCorrections(database())
    await writeParse(projects, context, strict)
  } catch (err) {
    if (strict) throw err
    warn(err)
  }
}

/// A log that only moved keeps the number of its row, so its sessions and calls stay as they are and the row alone gets
/// the new path. The old place of a log without a stored call is a path this scan no longer has, when a call of the log
/// is stored under it and the session of that call was read again. A sub-agent log under another parent, or in the folder
/// of another session, is a copy. Some tools put the path of the log into the name of its calls: such a call is looked
/// for under the name it had in each log of the same file name. A log with less than is stored of the one that is gone is
/// a shorter copy of it and not its new place: the calls it does not have would leave with the row.
function movedSources(
  db: DatabaseSync, P: number, provider: string, paths: ReadonlyMap<string, unknown>,
  index: CallIndex, section: ProviderSection | undefined, sessions: SessionGroups,
): ((path: string) => { id: number; state: string; session: string } | undefined) | undefined {
  const gone = new Set<number>()
  const byName = new Map<string, string[]>()
  for (const row of db.prepare('SELECT id, path FROM sources WHERE provider_id = ?').all(P)) {
    const path = String(row.path), name = basename(path)
    if (paths.has(path)) continue
    gone.add(Number(row.id))
    const same = byName.get(name)
    if (same) same.push(path)
    else byName.set(name, [path])
  }
  if (!gone.size) return undefined
  const stored = db.prepare(`SELECT f.id, f.path, f.state, s.native_id AS session, s.parent_native_id AS parent FROM calls c JOIN sources f ON f.id = c.source_id
    JOIN sessions s ON s.id = c.session_id WHERE c.provider_id = ? AND c.dedup_hash = ?`)
  const known = db.prepare(`SELECT id, EXISTS (SELECT 1 FROM calls WHERE source_id = sources.id) OR EXISTS (SELECT 1 FROM sessions WHERE source_id = sources.id) AS used
    FROM sources WHERE provider_id = ? AND path = ?`)
  const callsOf = db.prepare('SELECT CAST(dedup_key AS BLOB) AS bytes FROM calls WHERE source_id = ?')
  const holdsAllOf = (path: string, old: { id: number; path: string }): boolean => {
    // Replies without an id of one moment share a name.
    const held = new Map<string, number>()
    for (const turn of section?.files[path]?.turns ?? []) for (const call of turn.calls) {
      const key = call.deduplicationKey.replace(path, () => old.path)
      held.set(key, (held.get(key) ?? 0) + 1)
    }
    return callsOf.all(old.id).every(row => {
      const key = Buffer.from(row['bytes'] as Uint8Array).toString('utf8'), left = held.get(key) ?? 0
      held.set(key, left - 1)
      return left > 0
    })
  }
  return path => {
    const taken = known.get(P, path)
    if (taken?.used) return undefined
    const copies = new Set<number>()
    for (const turn of section?.files[path]?.turns ?? []) for (const call of turn.calls) {
      const key = call.deduplicationKey
      if (index.byKey.get(key)?.path !== path) continue
      const names = key.includes(path) ? (byName.get(basename(path)) ?? []).map(was => key.replace(path, () => was)) : [key]
      const old = names.flatMap(name => stored.all(P, hash64(name))).find(row => gone.has(Number(row.id)) && !copies.has(Number(row.id))
        && agentFolder(path) === agentFolder(String(row.path))
        && sessions.get(String(row.session))?.some(({ session }) => (parentOf(session) ?? null) === row.parent))
      if (!old) continue
      const id = Number(old.id)
      if (!holdsAllOf(path, { id, path: String(old.path) })) {
        copies.add(id)
        continue
      }
      // The new path can have a row already, from its side results (writeCodexResume) or while the old copy was still kept.
      if (taken) {
        db.prepare('DELETE FROM source_resume WHERE source_id = ?').run(id)
        db.exec('PRAGMA defer_foreign_keys = ON')
        for (const table of ['source_resume', 'source_resume_items']) db.prepare(`UPDATE ${table} SET source_id = ? WHERE source_id = ?`).run(id, taken.id!)
        db.exec('PRAGMA defer_foreign_keys = OFF')
        db.prepare('DELETE FROM sources WHERE id = ?').run(taken.id!)
      }
      db.prepare('UPDATE sources SET path = ? WHERE id = ?').run(path, id)
      // A session several logs name stays under the one it is stored under.
      for (const { native_id } of db.prepare('SELECT native_id FROM sessions WHERE source_id = ?').all(id)) {
        if (section?.files[path]?.turns.some(turn => turn.sessionId === native_id)) index.sessionPath.set(String(native_id), path)
      }
      for (const each of [path, old.path]) db.prepare('DELETE FROM state WHERE key = ?').run(`source:${provider}\0${each}`)
      gone.delete(id)
      return { id, state: String(old.state), session: String(old.session) }
    }
    return undefined
  }
}

// A session the parse no longer returns stays when its log is gone or was not read (db/kept.ts). Once the log is
// read, a corrected source can move the same request to a new session ID.
// Release its unique (source, deduplication) key before adding the new owner.
// This and the replacement rows share a transaction and roll back together.
function pruneMissingSessions(
  db: DatabaseSync, find: StatementSync, providerId: number, provider: string,
  sessions: SessionGroups, reopen: (day: number) => void, gone: Set<number>, keep: (id: number, key: string) => boolean,
  stays: (id: number, key: string) => boolean, resting: ReadonlySet<string>,
): boolean {
  let changed = false
  const kept = new Set<string>()
  for (const key of stateKeys(db, `session:${provider}\0`)) {
    const nativeId = key.slice(`session:${provider}\0`.length)
    if (sessions.has(nativeId)) continue
    const row = find.get(providerId, nativeId) as { id: number; retained_since: number | null } | undefined
    if (row && (row.retained_since !== null ? resting.has(nativeId) || stays(Number(row.id), key) : keep(Number(row.id), key))) {
      kept.add(nativeId)
      continue
    }
    if (row) {
      const id = Number(row.id)
      for (const d of [...callDays(db, id), ...turnDays(db, id)]) reopen(d)
      dropSession(db, id)
      gone.add(id)
    }
    db.prepare('DELETE FROM state WHERE key IN (?, ?, ?)').run(key, `${UNKNOWN}${provider}\0${nativeId}`, `${TURNS}${provider}\0${nativeId}`)
    changed = true
  }
  // Its kept days leave the saved history with it.
  for (const key of stateKeys(db, `${DAYS}${provider}\0`)) {
    const nativeId = key.slice(`${DAYS}${provider}\0`.length)
    if (sessions.has(nativeId) || kept.has(nativeId)) continue
    for (const day of daysOf(stateGet(db, key))?.days.keys() ?? []) reopen(day)
    db.prepare('DELETE FROM state WHERE key = ?').run(key)
    changed = true
  }
  // A note about a session the tool no longer serves has nothing left to describe.
  for (const key of stateKeys(db, `${SET_ASIDE}${provider}\0`)) {
    const nativeId = key.slice(`${SET_ASIDE}${provider}\0`.length)
    if (sessions.has(nativeId) || resting.has(nativeId)) continue
    db.prepare('DELETE FROM state WHERE key = ?').run(key)
    changed = true
  }
  return changed
}

async function completeWindowSessions(
  context: ParseWriteContext, provider: string, sessions?: SessionGroups,
): Promise<void> {
  const range = context.range
  if (!range || !sessions?.size) return
  const split = new Set<string>()
  for (const [path, file] of Object.entries(context.sections[provider]?.files ?? {})) {
    for (const turn of file.turns) {
      const id = provider === 'claude' && sessions.has(stemOf(path)) ? stemOf(path) : turn.sessionId.split(':', 1)[0]!
      if (!sessions.has(id) || split.has(id)) continue
      if (turn.calls.some(c => {
        const time = Date.parse(c.timestamp)
        return !(time >= range.start.getTime() && time <= range.end.getTime())
      })) split.add(id)
    }
  }
  if (!split.size) return
  // A window that sees one leg of a session must not truncate earlier legs.
  for (const id of split) sessions.delete(id)
  for (const project of repairTokenCounts(await context.rebuild?.(provider, split) ?? [])) {
    for (const session of project.sessions) {
      if (!split.has(session.sessionId)) continue
      const parts = sessions.get(session.sessionId) ?? []
      parts.push({ project, session })
      sessions.set(session.sessionId, parts)
    }
  }
}

async function writeParse(parsed: ProjectSummary[], context: ParseWriteContext, strict: boolean): Promise<void> {
  const db = database()
  const projects = repairTokenCounts(parsed)
  const { inferSessionProvider } = await import('./session-output.js')
  const { matchesCorrection } = await import('./workflow-insights.js')
  const { aggregateProjectsIntoDays } = await import('./day-aggregator.js')
  const { filterProjectsByDateRange } = await import('./parser.js')
  const addUp: AddUp = { aggregate: aggregateProjectsIntoDays, upTo: (list, end) => filterProjectsByDateRange(list, { start: new Date(0), end }) }
  const { DAILY_CACHE_VERSION, currentTzKey } = await import('./daily-cache.js')
  const pricing = await import('./models.js')
  const { modelRowKey } = pricing
  const origins = await import('./git-origin.js')
  const { folderNameOriginKey, isTemporaryProjectPath, linkedOriginKey, projectOriginKey } = origins
  const store = await import('./db/store.js')
  const { parserOf } = await import('./db/parsers.js')
  const keptRows = await import('./db/kept.js')
  if (context.everyTool && context.allTime) {
    const stored = db.prepare('SELECT name FROM providers p WHERE EXISTS (SELECT 1 FROM sessions s WHERE s.provider_id = p.id)').all()
    context = { ...context, walked: [...new Set([...context.walked, ...stored.map(row => String(row['name']))])] }
  }
  const byProvider = new Map<string, SessionGroups>()
  for (const project of projects) {
    for (const session of project.sessions) {
      // A part that has no turn of the rest of a long log.
      const provider = tailPart(session) ? 'claude' : inferSessionProvider(session)
      let sessions = byProvider.get(provider)
      if (!sessions) byProvider.set(provider, sessions = new Map())
      const parts = sessions.get(session.sessionId) ?? []
      parts.push({ project, session })
      sessions.set(session.sessionId, parts)
    }
  }
  for (const sessions of byProvider.values()) for (const parts of sessions.values()) inFolderOrder(parts, part => part.session)
  // A log that holds no answer yet is written too.
  const providers = [...new Set([...byProvider.keys(), ...context.walked, ...context.alone ? Object.keys(context.sections) : []])]
  const discovered = new Map(context.discovered.map(s => [s.path, s]))
  const ids = new Map<string, number>()
  for (const provider of providers) {
    if (context.failed.includes(provider)) continue
    ids.set(provider, await providerId(db, provider))
    await completeWindowSessions(context, provider, byProvider.get(provider))
  }
  let accountAt: AccountResolver | undefined
  if (projects.some(project => project.sessions.some(s => s.identity))) {
    const { readIdentityLog, identityResolver } = await import('./claude-identity.js')
    const log = await readIdentityLog()
    if (log) accountAt = identityResolver(log)
  }
  const storeNames = await store.loadStoreNames(db)
  // One transaction for the complete parse, including cross-provider attribution.
  // The watcher joins this write to its pending publication.
  inTransaction(db, () => {
    const st = prepare(db)
    const moveRecord = db.prepare('UPDATE session_records SET file_rank = ? WHERE session_id = ? AND record = ?')
    const ranksOf = db.prepare('SELECT record, file_rank FROM session_records WHERE session_id = ?')
    const storedCalls = db.prepare('SELECT CAST(dedup_key AS BLOB) AS bytes FROM calls WHERE session_id = ?')
    const storedStamps = db.prepare('SELECT CAST(dedup_hash AS TEXT) AS hash, parser_id FROM calls WHERE session_id = ?')
    const storedFolders = db.prepare(`SELECT sl.record, p.path_key AS project, sl.name, sl.own, sl.resolved, sl.folder_key
      FROM session_slices sl JOIN projects p ON p.id = sl.project_id WHERE sl.session_id = ?`)
    // Whether a stored session sits in the same folders, under the same names, as the rows about to replace it.
    const folderLine = (row: Row) => JSON.stringify([Number(row['record']), row['project'], row['name'], Number(row['own']), row['resolved'] ?? null, row['folder_key'] ?? null])
    const sameFolders = (sessionId: number, slices: Row[]) =>
      JSON.stringify((storedFolders.all(sessionId) as Row[]).map(folderLine).sort()) === JSON.stringify(slices.map(folderLine).sort())
    const storedAgents = db.prepare('SELECT agent_type FROM session_records WHERE session_id = ? ORDER BY record')
    const agentsOf = (records: Row[]) => JSON.stringify(records.map(row => row['agent_type'] ?? null))
    const getDigest = db.prepare('SELECT value FROM state WHERE key = ?')
    const setDigest = db.prepare('INSERT INTO state(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    const dropNote = db.prepare('DELETE FROM state WHERE key = ?')
    const models = new Map<string, number>()
    const modelId = modelIds(db, modelRowKey, models)
    const callNumbers = numberColumns(db, 'calls')
    const callHolder = db.prepare(`SELECT s.id, s.native_id FROM calls c JOIN sessions s ON s.id = c.session_id
      WHERE c.source_id = ? AND c.dedup_hash = ? AND s.provider_id = ?`)
    const aside = setAsideSessions(db)
    const now = Date.now()
    const storedSource = db.prepare('SELECT f.path FROM sessions s JOIN sources f ON f.id = s.source_id WHERE s.provider_id = ? AND s.native_id = ?')
    // Days kept under other settings say nothing here. Only a refresh starts them afresh, because only a
    // refresh publishes afterwards; any other pass leaves them unused.
    // The settings are named as the day history names them (getDailyCacheConfigHash). They are spelled out
    // here so that the workers which load the writer without a database do not load the report code too.
    const settings = `localModelSavings=${pricing.getLocalModelSavingsConfigHash()}\u0002priceOverrides=${pricing.getPriceOverridesConfigHash()}` +
      `\u0002flatRateModels=${pricing.getFlatRateModelsConfigHash()}\u0002modelAliases=${pricing.getModelAliasesConfigHash()}`
    const stamp = sha([DAY_MAP_FORMAT, DAILY_CACHE_VERSION, currentTzKey(), settings])
    let daysUsable = stateGet(db, DAYS_STAMP) === stamp
    if (!daysUsable && strict) {
      db.prepare('DELETE FROM state WHERE key >= ? AND key < ?').run(DAYS, 'days;')
      stateSet(db, DAYS_STAMP, stamp)
      daysUsable = true
    }
    const reopened = new Set<number>()
    const reopen = (day: number) => { if (Number.isInteger(day) && day > 0) reopened.add(day) }
    // Every session whose rows this write changes or removes, for the stored summaries (db/store.ts).
    const stored = new Set<number>()
    const agentChanged = new Set<number>()
    /** The first day on which a session that kept its first turns can differ, for those of `stored` where that is known. */
    const since = new Map<number, number>()
    const newlyKept: number[] = []
    type LogSource = import('./db/kept.js').LogSource
    const logOf = db.prepare('SELECT f.path, f.kind FROM sessions s JOIN sources f ON f.id = s.source_id WHERE s.id = ?')
    const callLogs = db.prepare('SELECT DISTINCT f.path, f.kind FROM calls c JOIN sources f ON f.id = c.source_id WHERE c.session_id = ?')
    // A session can be filed under the log of its sub-agent, which outlives its own.
    const noLogLeft = (id: number, isAway: (log: unknown) => boolean): boolean => {
      if (isAway(logOf.get(id))) return true
      const logs = callLogs.all(id)
      return logs.length > 0 && logs.every(isAway)
    }
    const partlyGone = new Set<number>()
    const markKept = db.prepare('UPDATE sessions SET retained_since = ? WHERE id = ?')
    const keepRows = (id: number, key: string): void => {
      markKept.run(now, id)
      setDigest.run(key, keptRows.keptDigest(stateGet(db, key)))
      newlyKept.push(id)
    }
    // The parser remembers some deleted logs for a while and marks their session itself. Once it no longer returns them,
    // the database alone has these rows.
    const keepAlone = (key: string): void => {
      const digest = stateGet(db, key)
      if (!keptRows.isKeptDigest(digest)) setDigest.run(key, keptRows.keptDigest(digest))
    }
    for (const [provider, P] of ids) {
      const sessions = byProvider.get(provider) ?? new Map<string, SessionPart[]>()
      const section = context.sections[provider]
      const index = indexSection(provider, section, id =>
        (storedSource.get(P, id)?.path as string | undefined) ?? aside.get(`${provider}\0${id}`)?.source ?? undefined)
      const accountIds = new Map<string, number>()
      const accountId = (account?: Account): number | null => {
        if (!account) return null
        let id = accountIds.get(account.hash)
        if (id === undefined) {
          id = Number(st['account']!.get(P, account.hash, account.label, account.plan ?? null)!.id)
          accountIds.set(account.hash, id)
        }
        return id
      }
      // With a row of its own, a new price of such an id is noticed like that of every stored model.
      for (const id of index.pricedAs) modelId(id)
      const projectIds = new Map<string, number>()
      const projectId = (key: string, path: string, name: string): number => {
        let id = projectIds.get(key)
        if (id === undefined) {
          const real = path ? linkedOriginKey(path) ?? projectOriginKey(path) : null
          const byName = real || !path ? null : folderNameOriginKey(path)
          id = Number((st['project']!.get(key, path, name, real ?? byName, byName ? 1 : 0, bool(path && isTemporaryProjectPath(path))) as { id: number }).id)
          projectIds.set(key, id)
        }
        return id
      }
      // sources: every file the reader's saved results hold, and any a session names without one
      const sourceRows = new Map<string, Row>()
      const sessionMeta = new Map<string, SessionSummary>()
      for (const parts of sessions.values()) {
        const path = sessionSourcePath(provider, parts.map(p => p.session), index)
        if (!sessionMeta.has(path)) sessionMeta.set(path, parts[0]!.session)
      }
      const sourceRow = (path: string, file: CachedFile | undefined): Row => {
        const found = discovered.get(path)
        const meta = sessionMeta.get(path)?.source
        const fp = isFileFingerprint(file) ? file!.fingerprint : undefined
        return {
          path, kind: found?.sourceKind ?? meta?.kind ?? (!file ? 'derived' : fp ? null : 'network'), label: found?.sourceLabel ?? meta?.label ?? null,
          dev: fp?.dev ?? null, ino: fp?.ino ?? null, mtime: fp ? Math.floor(fp.mtimeMs) : null, size: fp?.sizeBytes ?? null,
          offset: file?.lastCompleteLineOffset ?? null, state: file?.failed ? 'failed' : 'live', failed_at: ms(file?.failedAt),
          retry: file?.retryableFailures ?? 0, retain: bool(found?.retainWhilePresent),
          version: section?.envFingerprint ?? null, root_key: found?.sourceId ?? meta?.id ?? null, root_path: found?.sourcePath ?? meta?.path ?? null,
          durable: found?.durable !== undefined ? bool(found.durable) : file?.durable ? 1 : null,
        }
      }
      for (const [path, file] of Object.entries(section?.files ?? {})) sourceRows.set(path, sourceRow(path, file))
      for (const path of sessionMeta.keys()) if (!sourceRows.has(path)) sourceRows.set(path, sourceRow(path, undefined))
      const sourceIds = new Map<string, number>()
      const authoritative = context.allTime && context.walked.includes(provider)
      // A log that is gone, or is there and was not read, says nothing about its sessions. Those that were unread
      // before this pass are looked at again: once such a log is read, its sessions follow it as usual.
      const unreadNow = keptRows.unreadLogs(discovered, section?.files ?? {}, context.unsure?.includes(provider))
      const isGone = (log: unknown) => keptRows.logGone(log as LogSource | undefined)
      const unread = new Set<string>()
      const isAway = (log: unknown): boolean => {
        if (isGone(log)) return true
        if (!unreadNow(log as LogSource | undefined)) return false
        unread.add((log as LogSource).path)
        return true
      }
      const unreadBefore = new Set(authoritative ? db.prepare(`SELECT s.id FROM sources f JOIN sessions s ON s.source_id = f.id WHERE f.provider_id = :tool AND f.state = 'failed' AND s.retained_since IS NOT NULL
        UNION SELECT c.session_id FROM sources f JOIN calls c ON c.source_id = f.id JOIN sessions s ON s.id = c.session_id WHERE f.provider_id = :tool AND f.state = 'failed' AND s.retained_since IS NOT NULL`).all({ tool: P }).map(row => Number(row['id'])) : [])
      const moves = authoritative ? movedSources(db, P, provider, sourceRows, index, section, sessions) : undefined
      let failed = 0
      for (const [path, asListed] of sourceRows) {
        const moved = moves?.(path)
        // Its session was filed under the old path when the rows were made.
        if (moved && !sessionMeta.has(path)) sessionMeta.set(path, sessions.get(moved.session)![0]!.session)
        const row = moved ? sourceRow(path, section?.files[path]) : asListed
        const key = `source:${provider}\0${path}`
        const digest = sha(row)
        const existing = moved ?? st['sourceId']!.get(P, path) as { id: number; state: string } | undefined
        if (row['state'] === 'failed' && existing?.state !== 'failed') failed++
        let id = existing?.id
        if (!id || getDigest.get(key)?.value !== digest) {
          const params: Record<string, string | number | null> = { $p: P, $now: now }
          for (const [k, v] of Object.entries(row)) params[`$${k}`] = v as string | number | null
          id = Number(st['source']!.get(params)!.id)
          setDigest.run(key, digest)
        }
        sourceIds.set(path, id)
      }
      // One file that could not be read keeps its sessions as they are stored. Most of a tool at once is a fault of the pass.
      if (authoritative && sharedFault(failed, sourceRows.size)) {
        throw new Error(`${failed} of ${sourceRows.size} ${provider} files could not be read in one pass`)
      }
      if (provider === 'claude') writeClaudeReadFacts(db, new Set(captures.getStore()?.correctionSources.keys()), context.allTime)
      // The metadata file can change independently of its transcript.
      // Compare and persist the same observation, even if it is absent.
      const rowsOf = (parts: SessionPart[], source: string) => buildSession(provider, parts, index, section, matchesCorrection,
        agentDescription(parts.find(p => p.session.agentMetaPath)?.session.agentMetaPath), source, path => sourceIds.get(path), accountAt)
      // A stored session whose log holds a value no table takes stays as it is stored for as long as the log says the
      // same. Meanwhile it counts like one whose log is gone.
      const resting = new Set<string>()
      if (authoritative) for (const [nativeId, parts] of sessions) {
        const noted = aside.get(`${provider}\0${nativeId}`)
        if (!noted || now - noted.at >= SET_ASIDE_RETRY_MS || !st['sessionId']!.get(P, nativeId)) continue
        let digest: string | null = null
        try { digest = sessionChange(rowsOf(parts, sessionSourcePath(provider, parts.map(p => p.session), index))).digest } catch (error) {
          if (sessionFault(error) === undefined) throw error
        }
        if (digest === noted.digest) resting.add(nativeId)
      }
      for (const id of resting) sessions.delete(id)
      // A session with a log gone or unread stays as it is stored, or goes on beside what only the database still has.
      // A scan of part of the history leaves both to the next complete one.
      const held = context.alone ? new Map<string, import('./db/kept.js').Held>() : keptRows.heldSessions(db, P, provider, sessions, section?.files ?? {}, isAway, hash64, s => (s as SessionSummary & { [DB_SLICE]?: DbSlice })[DB_SLICE]?.rank, parentOf,
        (id, path) => agentFolder(index.sessionPath.get(id)) === agentFolder(path))
      const goesOn = new Map([...held].flatMap(([id, { lost }]) => lost && authoritative ? [[id, sessions.get(id)!] as const] : []))
      for (const [id, { id: row }] of held) {
        sessions.delete(id)
        partlyGone.add(row)
      }
      // sessions: rewrite the ones whose rows changed
      const keptBefore = newlyKept.length
      const lost: number[] = []
      let changed = authoritative && pruneMissingSessions(db, st['sessionId']!, P, provider, sessions, reopen, stored, (id, key) => {
        if (!partlyGone.has(id) && !noLogLeft(id, isAway)) return false
        keepRows(id, key)
        return true
      }, (id, key) => {
        if (partlyGone.has(id)) keepAlone(key)
        if (!unreadBefore.has(id)) return true
        if (noLogLeft(id, isGone)) lost.push(id)
        return partlyGone.has(id) || noLogLeft(id, isAway)
      }, new Set([...resting, ...goesOn.keys()]))
      // A log that is there keeps its place in the read order.
      if (provider === 'claude') keptRows.closeRanks(db, P, [...newlyKept.slice(keptBefore).filter(id => isGone(logOf.get(id)) || callLogs.all(id).some(isGone)), ...lost], new Map([...held.values()].map(({ id, live }) => [id, live])))
      const counting = keptRows.keptRequests(db, P, provider, sessions, authoritative, isAway, hash64)
      const recount = counting.again()
      for (const [id, parts] of goesOn) sessions.set(id, keptRows.besideLost(db, parts, held.get(id)!.lost!))
      const parser = sessions.size ? parserRow(db, P, parserOf(provider)) : 0
      let needsRelink = changed || !context.alone
      let refused = 0
      // Project one session at a time so memory for additional SQL payloads
      // grows with the largest session instead of the full history.
      // A session whose call is still held by a row another session has yet
      // to give up waits for that session, and is tried again once it is done.
      const order = [...sessions.keys()]
      const unsettled = new Set(order)
      const waiters = new Map<string, string[]>()
      const waitsFor = new Map<string, string>()
      let done: string | undefined
      let yielding: string | undefined
      for (let at = 0; ; at++) {
        const woken = done === undefined ? undefined : waiters.get(done)
        if (woken) {
          waiters.delete(done!)
          for (const id of woken) waitsFor.delete(id)
          order.push(...woken)
        }
        if (at === order.length) {
          // Whatever is left waits in a circle. One session gives way so the others can move.
          yielding = givesWay(waitsFor)
          if (yielding === undefined) break
          const queue = waiters.get(waitsFor.get(yielding)!)!
          queue.splice(queue.indexOf(yielding), 1)
          waitsFor.delete(yielding)
          order.push(yielding)
        }
        const nativeId = order[at]!
        const parts = sessions.get(nativeId)!
        done = nativeId
        unsettled.delete(nativeId)
        const noted = aside.get(`${provider}\0${nativeId}`)
        const key = `session:${provider}\0${nativeId}`
        const daysKey = `${DAYS}${provider}\0${nativeId}`
        const unknownKey = `${UNKNOWN}${provider}\0${nativeId}`
        const turnsKey = `${TURNS}${provider}\0${nativeId}`
        let digest: string | null = null
        let offered: string | null = null
        let source: string | null = null
        let open = false
        let lastCall: Record<string, Value> | undefined
        try {
          source = sessionSourcePath(provider, parts.map(p => p.session), index)
          const payload = rowsOf(parts, source)
          const old = st['sessionId']!.get(P, nativeId) as
            { id: number, first_ts: number, last_ts: number, parent_native_id: string | null, retained_since: number | null } | undefined
          const beside = goesOn.has(nativeId) ? held.get(nativeId)! : undefined
          const previous = old && !beside && !recount.has(nativeId) ? getDigest.get(key)?.value as string | undefined : undefined
          const log = provider === 'claude' && !beside ? section?.files[source] : undefined
          if (log?.start && (!old || !daysUsable)) throw new StartNeeded('the days are not known')
          const tail = log?.start ? tailChange(db, old!.id, payload, parts, log.start, previous, getDigest.get(turnsKey)?.value as string | undefined) : undefined
          const change = tail ?? sessionChange(payload, previous, authoritative || context.alone ? old?.last_ts : undefined)
          const total = tail?.total ?? payload.turns.length
          const turnAt = (ordinal: number) => payload.turns[tail ? tail.places.indexOf(ordinal) : ordinal]!
          offered = digest = change.digest
          // The same rows were refused before. Offer them again after a day, or once they change.
          if (noted && noted.digest === digest && now - noted.at < SET_ASIDE_RETRY_MS) continue
          // Days are kept with a session's rows. Without rows there is nothing to compare with.
          const keptDays = old && daysUsable ? getDigest.get(daysKey)?.value as string | undefined : undefined
          if (previous === digest) {
            // A database from before days were kept: write them down once. Nothing changed, so no day is reopened.
            if (strict && keptDays === undefined) {
              setDigest.run(daysKey, daysText(sessionDays(counting.leaveOut(payload, parts, old?.id) ?? parts, addUp)))
            }
            nameRows(log, parts.length, digest)
            if (old) saveTail(db, old.id, log)
            if (old && provider === 'claude') for (const { record, file_rank: held } of ranksOf.all(old.id)) {
              const rank = payload.records.find(r => r['record'] === record)?.['file_rank'] ?? null
              if (rank !== held) moveRecord.run(rank as number | null, old.id, record!)
            }
            continue
          }
          const lists = tail ? tail.lists : turnLists(payload, change.hashes)
          // All but the last turn are as they were: it went on, or another log has a new turn before it.
          const inLists = lists && old && !tail && change.stays?.[0]?.count !== change.of && keptDays && (authoritative || context.alone)
            ? turnsThatStay(db, old.id, payload, lists, getDigest.get(turnsKey)?.value as string | undefined, previous) : undefined
          // The stored turns that stay, and how many there are. Without `stays` every one is made anew.
          const { stays, of } = inLists ?? change
          const keep = stays?.length ? stays.reduce((sum, { count }) => sum + count, 0) : 0
          if (old && !authoritative && !context.alone && !stays) {
            // A different month shard may contain calls from the same native ID.
            // Only an authoritative scan can retract an already-persisted call.
            const keys = new Set(payload.turns.flatMap(t => t.calls.map(c => c.call['dedup_key'])))
            if (storedCalls.all(old.id).some(row => !keys.has(Buffer.from(row.bytes as Uint8Array).toString('utf8')))) continue
          }
          // A request a kept session already counts is stored, and changes no figure.
          const counted = counting.leaveOut(payload, parts, old?.id)
          if (!counted) {
            if (context.alone) throw new FullScanRequired('a message a kept session counts')
            continue
          }
          if (beside) {
            keptRows.putBack(db, beside.id, payload, beside.lost!, hash64)
            // Its fingerprint describes no log, so it is never taken for the rows of one.
            digest = keptRows.keptDigest(sha(digest))
            payload.session['retained_since'] ??= now
          }
          const valuesOf = (call: Row, account: Account | undefined): Record<string, Value> => ({
            ...call, provider_id: P, account_id: accountId(account), source_id: (call['source'] ?? payload.source) as number, model_id: modelId(String(call['model'])),
            savings_baseline_model_id: call['savings_baseline_model'] ? modelId(String(call['savings_baseline_model'])) : null, counted: call['counted'] === 0 ? 0 : 1,
          } as Record<string, Value>)
          // How many calls of a turn that changed stay, by the place it has now.
          const callsStay = new Map<number, number>()
          // The days to reopen once the rows are in. A refused session reopens nothing here.
          const heldDays = daysOf(keptDays), before = heldDays?.days
          const same = old ? sameLists(db, old.id, payload) : new Set<string>()
          // What the turns before add was kept under the names of their folders.
          if (tail && (!heldDays || !same.has('session_slices'))) throw new StartNeeded('the days are not known')
          const days = tail ? tailDays(parts, log!.start!, heldDays!, addUp) : sessionDays(counted, addUp)
          const own = new Set<number>()
          if (beside) for (const at of beside.fresh) own.add(dayOf(at))
          else if (before) {
            for (const day of before.keys()) if (!days.has(day)) own.add(day)
            for (const [day, value] of days) if (before.get(day) !== value) own.add(day)
          } else if (old && keep && sameFolders(old.id, payload.slices) && (parts.length === 1 || payload.turns.length === keep)) {
            // No days were kept for these rows, but the stored turns before `keep` are proven the same and
            // the session sits in the same folders under the same names. Only the turns from there on, and
            // the day the session is counted on, can differ. A session in several folders is counted once
            // per folder, on that folder's first day, so one that gained a turn takes the long way below.
            for (const { turn, calls } of payload.turns.slice(keep)) {
              if (calls.length && calls.every(({ call }) => call['counted'] === 0)) continue
              own.add(turn['day'] as number)
              for (const { call } of calls) if (call['counted'] !== 0) own.add(call['day'] as number)
            }
            const first = payload.session['first_ts'] as number
            if (Number(old.first_ts) !== first) for (const at of [Number(old.first_ts), first]) own.add(dayOf(new Date(at).toISOString()))
          } else for (const day of days.keys()) own.add(day)
          changed = true
          db.exec('SAVEPOINT session_rows')
          open = true
          const projectRow = parts[0]!.project
          const s = payload.session
          const stamps = new Map<string, number>()
          const agents = old ? agentsOf(storedAgents.all(old.id)) : undefined
          // Updating an existing root that started no other subagents than before
          // cannot change any child's ancestry. Replaced records with parents need linking.
          const parents = payload.records.some(r => r['parent_native_id'] !== null)
          needsRelink ||= !old || old.parent_native_id !== s['parent_native_id'] || (parents && !same.has('session_records')) || !same.has('agent_spawn_links')
          if (old) {
            // A log that is gone was not read again, so its calls keep the stamp they have until it is back.
            if (s['retained_since'] !== null) for (const row of storedStamps.all(old.id)) stamps.set(String(row.hash), Number(row.parser_id))
            else if (old.retained_since !== null) db.prepare('UPDATE calls SET parser_id = ? WHERE session_id = ? AND parser_id IS NOT ?').run(parser, old.id, parser)
            if (stays) {
              const was = gaps(of, stays.map(({ was, count }) => [was, count])), at = gaps(total, stays.map(({ at, count }) => [at, count]))
              const touched = at.flatMap(([from, count]) => Array.from({ length: count }, (_, i) => turnAt(from + i))).flatMap(({ calls }) => calls.map(({ call }) => call['day'] as number))
              const places = [...stays]
              for (const [from, count] of was) for (let ordinal = from; ordinal < from + count; ordinal++) {
                const turn = db.prepare('SELECT id, day FROM turns WHERE session_id=? AND ordinal=?').get(old.id, ordinal)
                // The stored digest promised this turn. Its absence is a fault in the database, not in the session.
                if (!turn) throw new Error(`Stored turn ${ordinal} of ${provider} session ${nativeId} is missing`)
                const id = Number(turn['id'])
                const left = db.prepare('SELECT DISTINCT day FROM calls WHERE session_id=? AND turn_id=?').all(old.id, id).map(row => Number(row.day))
                touched.push(...left)
                // The turn itself counts on the day it was asked, which can be the day before its calls.
                if (!before) for (const day of [...left, Number(turn['day'])]) own.add(day)
                db.prepare('DELETE FROM pr_links WHERE session_id=? AND turn_id=?').run(old.id, id)
                // The turn that is now where this one was, seen from the turns before it.
                const place = placeOf(stays, at, ordinal)
                if (place !== undefined) {
                  const now = turnAt(place).calls, stored = storedTurnCalls(db, id)
                  let n = 0
                  while (n < stored.length && n < now.length && stored[n]!.text === callText(valuesOf(now[n]!.call, now[n]!.account), now[n]!)) n++
                  if (n) {
                    callsStay.set(place, n)
                    places.push({ was: ordinal, at: place, count: 1 })
                    for (const { id } of stored.slice(n)) db.prepare('DELETE FROM calls WHERE id=?').run(id)
                    continue
                  }
                }
                db.prepare('DELETE FROM calls WHERE session_id=? AND turn_id=?').run(old.id, id)
                db.prepare('DELETE FROM turns WHERE id=?').run(id)
              }
              if (keep && !beside && touched.length && !stored.has(Number(old.id))) since.set(Number(old.id), touched.reduce((a, b) => Math.min(a, b)))
              movePlaces(db, old.id, places.sort((a, b) => a.was - b.was))
            // Without kept days, every day the old rows touched may have lost something.
            } else if (!before && !beside) for (const day of [...callDays(db, old.id), ...turnDays(db, old.id)]) own.add(day)
            // Stored whole after it was stored from a later turn on, none of its days is as it was.
            if (!keep) since.delete(Number(old.id))
            clearSession(db, old.id, !!stays, same)
          }
          const sessionId = Number((st['session']!.get({
            $p: P, $source: payload.source, $native: nativeId,
            $account: accountId(payload.account),
            $project: projectId(String(s['project']), projectRow.projectPath || '', projectRow.project),
            $working_directory: s['working_directory'] as string | null, $title: s['title'] as string | null,
            $first_ts: s['first_ts'] as number, $last_ts: s['last_ts'] as number, $lineage_role: s['lineage_role'] as string | null,
            $parent_native_id: s['parent_native_id'] as string | null, $is_sidechain: s['is_sidechain'] as number,
            $agent_type: s['agent_type'] as string | null, $agent_name: s['agent_name'] as string | null,
            $agent_started_at: s['agent_started_at'] as number | null, $agent_description: s['agent_description'] as string | null,
            $pr_attribution_source: s['pr_attribution_source'] as string | null, $retained_since: s['retained_since'] as number | null,
          }) as { id: number }).id)
          if (!same.has('session_records')) for (const r of payload.records) {
            st['record']!.run(sessionId, r['record'] as number, r['parent_native_id'] as string | null, r['title'] as string | null,
              r['agent_type'] as string | null, r['file_rank'] as number | null, r['own_name'] as string | null, r['spawn_anchor'] as number, r['own_key'] as string | null)
          }
          for (const sl of payload.slices) projectId(String(sl['project']), String(sl['project_path']), String(sl['project_name']))
          if (!same.has('session_slices')) for (const sl of payload.slices) {
            st['slice']!.run(sessionId, sl['record'] as number, projectId(String(sl['project']), String(sl['project_path']), String(sl['project_name'])), String(sl['name']),
              sl['own'] as number, sl['resolved'] as string | null, sl['folder_key'] as string | null)
          }
          if (!same.has('session_mcp_servers')) for (const m of payload.mcp) st['mcp']!.run(sessionId, m)
          if (!stays || !same.has('pr_links')) for (const pr of payload.sessionPrs) st['pr']!.run(sessionId, null, pr['url'] as string, pr['repo'] as string, pr['number'] as number, pr['how'] as string)
          if (!same.has('compactions')) for (const c of payload.compactions) st['compaction']!.run(sessionId, c['ts'] as number)
          if (!same.has('session_copies')) for (const c of payload.copies) st['copy']!.run(sessionId, c['parent_native_id'] as string, c['fork_at_step'] as number | null)
          if (!same.has('agent_spawn_links')) for (const l of payload.spawnLinks) st['spawn']!.run(sessionId, l['agent_id'] as string, l['tool_use_id'] as string | null, l['ambiguous'] as number)
          // A log without request ids names a call by its time, and two calls can share one. Each is a row of its own.
          const named = new Map<string, number>()
          const repeatOf = (call: Row): number => {
            const key = `${call['source'] ?? payload.source}\0${call['dedup_key']}`
            const n = named.get(key) ?? 0
            named.set(key, n + 1)
            return n
          }
          const stay = new Set(tail ? [] : stays?.flatMap(({ at, count }) => Array.from({ length: count }, (_, i) => at + i)))
          payload.turns.forEach(({ turn, prs, calls }, i) => {
            const ordinal = tail ? tail.places[i]! : i
            if (stay.has(ordinal)) {
              for (const { call } of calls) repeatOf(call)
              return
            }
            const params: Record<string, string | number | null> = { $session: sessionId, $p: P, $ordinal: ordinal }
            for (const [k, v] of Object.entries(turn)) if (k !== 'project') params[`$${k}`] = v as string | number | null
            params['$project'] = projectIds.get(String(turn['project'])) ?? projectId(String(turn['project']), '', String(turn['project']))
            const from = callsStay.get(ordinal) ?? 0
            const turnId = Number((st[from ? 'turnAgain' : 'turn']!.get(params) as { id: number }).id)
            for (const { call } of calls.slice(0, from)) repeatOf(call)
            for (const pr of prs) st['pr']!.run(sessionId, turnId, pr['url'] as string, pr['repo'] as string, pr['number'] as number, pr['how'] as string)
            for (const { account, call, tools, refs, skills, subagents } of calls.slice(from)) {
              for (const [k, kind] of callNumbers) if (k in call) checkNumber('calls', k, kind, call[k])
              const same = repeatOf(call)
              const cp: Record<string, Value> = {
                ...valuesOf(call, account), session_id: sessionId, turn_id: turnId,
                dedup_hash: hash64(same ? `${call['dedup_key']}\0${same}` : String(call['dedup_key'])),
              }
              if (!cp['counted']) keptRows.freeSource(db, cp['source_id'] as number, cp['dedup_hash'] as bigint, sessionId)
              cp['parser_id'] = stamps.get(String(cp['dedup_hash'])) ?? parser
              lastCall = cp
              const callId = Number(st['call']!.run(...CALL_COLUMNS.map(k => cp[k]!)).lastInsertRowid)
              const toolIds = new Map<string, number>()
              for (const t of tools) {
                const toolId = Number(st['tool']!.run(callId, ...TOOL_COLUMNS.map(k => t[k] as Value)).lastInsertRowid)
                if (refs.length) toolIds.set(`${t['kind']}\0${t['step']}\0${t['position']}`, toolId)
              }
              for (const r of refs) st['ref']!.run(toolIds.get(`seq\0${r['step']}\0${r['position']}`)!, r['kind'] as string, r['value'] as string)
              for (const sk of skills) st['skill']!.run(callId, sk)
              if (subagents.length && payload.spawnLinks.length) needsRelink = true
              for (const sa of subagents) st['subagent']!.run(callId, sa['position'] as number, sa['subagent_type'] as string, sa['spawn_tool_use_id'] as string | null)
            }
          })
          setDigest.run(key, digest)
          if (lists) setDigest.run(turnsKey, `${digest.split(':')[1]}:${listsText(lists)}`)
          else dropNote.run(turnsKey)
          const unknown = unknownIn(payload)
          if (tail && (unknown.length || getDigest.get(unknownKey))) throw new StartNeeded('a value this version does not know')
          if (unknown.length) setDigest.run(unknownKey, JSON.stringify(unknown))
          else dropNote.run(unknownKey)
          if (!daysUsable || beside) db.prepare('DELETE FROM state WHERE key = ?').run(daysKey)
          else if (daysText(days) !== keptDays) setDigest.run(daysKey, daysText(days))
          db.exec('RELEASE session_rows')
          open = false
          // Kept turns and their calls are as they were, so a session that only got its own row again has the
          // same summaries. Its agent type is part of a day's sums but of no row of the session's own.
          const agentNow = agents !== undefined && agents !== agentsOf(payload.records)
          if (!keep || keep < of || keep < total || agentNow) stored.add(sessionId)
          // A new session can have the number, and so the day rows, of one that was just dropped: a copy that took all its calls.
          if (agentNow || !old) agentChanged.add(sessionId)
          for (const day of own) reopen(day)
          nameRows(log, parts.length, digest)
          saveTail(db, sessionId, log)
          if (noted) {
            db.prepare('DELETE FROM state WHERE key = ?').run(`${SET_ASIDE}${provider}\0${nativeId}`)
            aside.delete(`${provider}\0${nativeId}`)
          }
        } catch (error) {
          const reason = sessionFault(error)
          // Only a complete scan may set a session aside. A partial one fails as a whole, as it always has.
          if (reason === undefined || !authoritative) throw error
          if (open) db.exec('ROLLBACK TO session_rows; RELEASE session_rows')
          // A row undone here frees its id for the next insert, so no id met under the savepoint is safe to keep.
          accountIds.clear()
          projectIds.clear()
          models.clear()
          const kept = st['sessionId']!.get(P, nativeId) as { id: number; retained_since: number | null } | undefined
          if (callKeyClash(error) && lastCall && nativeId !== yielding) {
            const holder = callHolder.get(lastCall['source_id']!, lastCall['dedup_hash']!, P) as { id: number; native_id: string } | undefined
            if (holder && Number(holder.id) !== Number(kept?.id) && unsettled.has(holder.native_id)) {
              const queue = waiters.get(holder.native_id)
              if (queue) queue.push(nativeId)
              else waiters.set(holder.native_id, [nativeId])
              waitsFor.set(nativeId, holder.native_id)
              unsettled.add(nativeId)
              done = undefined
              continue
            }
          }
          // One without a single readable time is in no report. Unless it had rows before, it speaks for no fault of the pass.
          const timed = kept || parts.some(({ session }) => session.turns.some(turn => turn.assistantCalls.some(call => ms(call.timestamp) !== null)))
          if (!noted && timed && sharedFault(++refused, sessions.size + resting.size)) {
            throw new Error(`${refused} of ${sessions.size + resting.size} ${provider} sessions were refused in one pass. Last reason: ${reason}`, { cause: error })
          }
          if (kept) {
            // What is stored stays as it is, without what is new in it. It goes on counting its requests, so a session
            // of this pass that took one over is stored again without it.
            if (kept.retained_since === null) keepRows(Number(kept.id), key)
            for (const id of counting.stays(Number(kept.id))) if (sessions.has(id) && !unsettled.has(id)) {
              recount.add(id)
              unsettled.add(id)
              order.push(id)
            }
          } else for (const held of [key, daysKey, unknownKey]) dropNote.run(held)
          const note: SetAside = noted && noted.digest === offered && noted.reason === reason && now - noted.at < SET_ASIDE_RETRY_MS
            ? noted : { digest: offered, reason: reason.slice(0, 300), source, at: now }
          if (note !== noted) {
            stateSet(db, `${SET_ASIDE}${provider}\0${nativeId}`, JSON.stringify(note))
            aside.set(`${provider}\0${nativeId}`, note)
            try { process.stderr.write(`codeburn: ${provider} session ${nativeId} ${kept ? 'stays as it was' : 'is set aside'}: ${note.reason}\n`) } catch {}
          }
          changed = true
        }
      }
      if (authoritative) {
        for (const key of stateKeys(db, `source:${provider}\0`)) {
          const path = key.slice(`source:${provider}\0`.length)
          if (sourceRows.has(path)) continue
          const row = st['sourceId']!.get(P, path) as { id: number } | undefined
          const used = row && (db.prepare('SELECT 1 FROM calls WHERE source_id = ? UNION ALL SELECT 1 FROM sessions WHERE source_id = ? LIMIT 1').get(row.id, row.id))
          if (row && !used) db.prepare('DELETE FROM sources WHERE id = ?').run(row.id)
          if (!used) db.prepare('DELETE FROM state WHERE key = ?').run(key)
        }
      }
      if (authoritative) {
        // A log with a stored session that was not read is named like one whose reader failed. Every full pass tries it again.
        for (const path of unread) if (!section?.files[path]?.failed) {
          db.prepare("UPDATE sources SET state = 'failed', failed_at = ? WHERE provider_id = ? AND path = ?").run(now, P, path)
          dropNote.run(`source:${provider}\0${path}`)
        }
        for (const { id, path } of db.prepare("SELECT id, path FROM sources WHERE provider_id = ? AND state = 'failed'").all(P)) {
          if (!sourceRows.has(String(path)) && !unread.has(String(path))) db.prepare("UPDATE sources SET state = 'live', failed_at = NULL WHERE id = ?").run(id!)
        }
      }
      if (authoritative && sessions.size) stampLiveCalls(db, P, provider, parser)
      if (!changed) continue
      if (needsRelink) relink(db, P)
      fillPathOrigins(db, origins)
    }
    // Kept with the rows that caused them, so a stop before the history is rebuilt loses none. They wait
    // for the next update that publishes.
    if (reopened.size) {
      for (const day of pendingDays(db)) reopened.add(day)
      stateSet(db, DAYS_PENDING, JSON.stringify([...reopened].sort((a, b) => a - b)))
    }
    for (const id of keptRows.rezone(db, currentTzKey(), newlyKept)) { stored.add(id); since.delete(id) }
    store.updateStore(db, storeNames, stored, agentChanged, since)
  })
}

type Origins = Pick<typeof import('./git-origin.js'), 'folderNameOriginKey' | 'isTemporaryProjectPath' | 'linkedOriginKey' | 'projectOriginKey'>

/// Git origins of every folder a project row or a saved day names, read once per path (project lists group checkouts by them).
function fillPathOrigins(db: DatabaseSync, o: Origins): void {
  const missing = db.prepare(`SELECT path FROM projects UNION SELECT path FROM saved_day_projects WHERE path IS NOT NULL
    EXCEPT SELECT path FROM path_origins`).all() as Array<{ path: string }>
  const ins = db.prepare('INSERT INTO path_origins(path, linked_origin, own_origin, folder_origin, temporary) VALUES (?, ?, ?, ?, ?)')
  for (const { path } of missing) ins.run(path, o.linkedOriginKey(path), o.projectOriginKey(path), o.folderNameOriginKey(path), bool(o.isTemporaryProjectPath(path)))
  // A deleted folder joins a repository by its folder name only through checkouts the reader's cache recorded.
  // Each tool can read with its own cache, so the checkouts this database already holds count as recorded too.
  const parents = new Map<string, Array<[string, string]>>()
  for (const r of db.prepare('SELECT path, own_origin FROM path_origins WHERE own_origin IS NOT NULL').all() as Array<{ path: string; own_origin: string }>) {
    const list = parents.get(dirname(r.path)) ?? []
    list.push([basename(r.path), r.own_origin]); parents.set(dirname(r.path), list)
  }
  const byRows = (path: string): string | null => {
    if (!isAbsolute(path)) return null
    const name = basename(path)
    let longest = 0
    let found = new Set<string>()
    for (const [base, origin] of parents.get(dirname(path)) ?? []) {
      if (base.length < longest || name.length <= base.length + 1 || !name.startsWith(base) || !'-_'.includes(name[base.length]!)) continue
      if (base.length > longest) { longest = base.length; found = new Set() }
      found.add(origin)
    }
    // Asked last, a database can name thousands of folders and few have such a neighbour.
    return found.size === 1 && !existsSync(path) ? [...found][0]! : null
  }
  const setOrigin = db.prepare('UPDATE path_origins SET folder_origin = ? WHERE path = ?')
  for (const { path } of db.prepare('SELECT path FROM path_origins WHERE linked_origin IS NULL AND own_origin IS NULL AND folder_origin IS NULL').all() as Array<{ path: string }>) {
    const match = o.folderNameOriginKey(path) ?? byRows(path)
    if (match) setOrigin.run(match, path)
  }
  const setRepo = db.prepare('UPDATE projects SET repo_key = ?, repo_by_folder = 1 WHERE id = ?')
  for (const { id, path } of db.prepare("SELECT id, path FROM projects WHERE repo_key IS NULL AND temporary = 0 AND path <> ''").all() as Array<{ id: number; path: string }>) {
    const match = o.folderNameOriginKey(path) ?? byRows(path)
    if (match) setRepo.run(match, id)
  }
}

/// Parent, root and sub-agent links by the ids the tool recorded (a missing parent or a loop stops the walk).
function relink(db: DatabaseSync, P: number): void {
  // A new parent can resolve existing orphans. Inspect the provider's edges,
  // but do not rewrite unaffected children or their ancestors on every append.
  db.prepare(`WITH links AS MATERIALIZED (
      SELECT c.id, p.id parent FROM sessions c LEFT JOIN sessions p
      ON p.provider_id = c.provider_id AND p.native_id = c.parent_native_id AND p.id <> c.id
      WHERE c.provider_id = ? AND (c.parent_native_id IS NOT NULL OR c.parent_session_id IS NOT NULL)
    ) UPDATE sessions SET parent_session_id = links.parent FROM links
    WHERE sessions.id = links.id AND sessions.parent_session_id IS NOT links.parent`).run(P)
  db.prepare(`WITH links AS MATERIALIZED (
      SELECT r.session_id, r.record, p.id parent FROM session_records r JOIN sessions s ON s.id = r.session_id
      LEFT JOIN sessions p ON p.provider_id = s.provider_id AND p.native_id = r.parent_native_id AND p.id <> s.id
      WHERE s.provider_id = ? AND (r.parent_native_id IS NOT NULL OR r.parent_session_id IS NOT NULL)
    ) UPDATE session_records AS r SET parent_session_id = links.parent FROM links
    WHERE r.session_id = links.session_id AND r.record = links.record AND r.parent_session_id IS NOT links.parent`).run(P)
  // Seed the recursive walk at this child's parent, never at the whole provider.
  db.prepare(`WITH roots AS MATERIALIZED (
      SELECT child.id, (
        WITH RECURSIVE up(cur, depth) AS (
          SELECT child.parent_session_id, 1 WHERE child.parent_session_id IS NOT NULL
          UNION ALL SELECT s.parent_session_id, depth + 1 FROM up JOIN sessions s ON s.id = up.cur
          WHERE s.parent_session_id IS NOT NULL AND depth < 64)
        SELECT cur FROM up ORDER BY depth DESC LIMIT 1
      ) root FROM sessions child
      WHERE child.provider_id = ? AND (child.parent_session_id IS NOT NULL OR child.root_session_id IS NOT NULL)
    ) UPDATE sessions SET root_session_id = roots.root FROM roots
    WHERE sessions.id = roots.id AND sessions.root_session_id IS NOT roots.root`).run(P)
  db.prepare(`WITH links AS MATERIALIZED (
      SELECT l.parent_session_id, l.agent_id, c.id child FROM agent_spawn_links l
      JOIN sessions p ON p.id = l.parent_session_id
      LEFT JOIN sessions c ON c.provider_id = p.provider_id AND c.native_id = 'agent-' || l.agent_id
      WHERE p.provider_id = ?
    ) UPDATE agent_spawn_links AS l SET child_session_id = links.child FROM links
    WHERE l.parent_session_id = links.parent_session_id AND l.agent_id = links.agent_id
      AND l.child_session_id IS NOT links.child`).run(P)
  // Drive the lookup from the small set of spawns instead of materializing
  // every call id in the provider just to discover which calls have children.
  // A session can have started thousands, so they are looked up by the start and not walked through for each call.
  db.prepare(`WITH starts AS MATERIALIZED (
      SELECT parent_session_id parent, tool_use_id tool, min(agent_id), child_session_id child FROM agent_spawn_links
      WHERE tool_use_id IS NOT NULL GROUP BY 1, 2
    ), links AS MATERIALIZED (
      SELECT a.call_id, a.position, l.child FROM call_subagents a CROSS JOIN calls c ON c.id = a.call_id
      LEFT JOIN starts l ON l.parent = c.session_id AND l.tool = a.spawn_tool_use_id
      WHERE c.provider_id = ?
    ) UPDATE call_subagents AS a SET child_session_id = links.child FROM links
    WHERE a.call_id = links.call_id AND a.position = links.position AND a.child_session_id IS NOT links.child`).run(P)
}

// ── Side results each reader saves beside its sessions ─────────────────

function sourceFor(db: DatabaseSync, P: number, path: string): number {
  const now = Date.now()
  return Number((db.prepare(`INSERT INTO sources(provider_id, path, first_seen, last_seen) VALUES (?, ?, ?, ?)
    ON CONFLICT(provider_id, path) DO UPDATE SET path = path RETURNING id`).get(P, path, now, now) as { id: number }).id)
}

type CodexEntry = { resumeOffset?: number; resumeState?: unknown; resumeCallCount?: number }

/// Codex: each rollout's decoder state at its last task boundary, as the results file saves it.
export async function writeCodexResume(files: Record<string, CodexEntry>, alone = false): Promise<void> {
  if (!dbWriterOn()) return
  try {
    const db = database()
    const P = await providerId(db, 'codex')
    inTransaction(db, () => {
      const live = new Set<string>()
      for (const [path, entry] of Object.entries(files)) {
        const state = entry.resumeState as Record<string, any> | undefined
        if (!state || typeof state !== 'object' || entry.resumeOffset === undefined) continue
        live.add(path)
        const key = `resume:codex\0${path}`
        const digest = sha([entry.resumeOffset, entry.resumeCallCount ?? 0, state])
        if (stateGet(db, key) === digest) continue
        const id = sourceFor(db, P, path)
        db.prepare('DELETE FROM source_resume WHERE source_id = ?').run(id)
        const fork = state['forkReplayState'] as { startedAtMs?: number; lastReplayAtMs?: number; active?: boolean } | undefined
        const effort = state['effortContext'] as [string | null, string | null, string | null] | undefined
        db.prepare(`INSERT INTO source_resume(source_id, resume_offset, call_count, session_model, session_native_id, thread_id, session_cwd,
          forked_from_id, fork_started_at, fork_last_replay_at, fork_active, prev_cumulative_total, restart_epoch, prev_info_identity,
          has_token_usage_record, service_tier, has_effort_context, effort_turn_id, effort_model, effort_level, prev_input, prev_cached,
          prev_cache_write, prev_output, prev_reasoning, pending_user_message, pending_output_chars, pending_loc_added, pending_loc_removed,
          pending_edit_failed, est_counter, turn_counter, current_turn_id, task_started_at, task_active_started_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          id, entry.resumeOffset, entry.resumeCallCount ?? 0, state['sessionModel'] ?? null, state['sessionId'], state['threadId'] ?? null,
          state['sessionCwd'] ?? null, state['forkedFromId'], fork?.startedAtMs ?? null, fork?.lastReplayAtMs ?? null,
          fork ? bool(fork.active) : null, state['prevCumulativeTotal'] ?? null, state['restartEpoch'] ?? null, state['prevInfoIdentity'] ?? null,
          state['hasTokenUsageRecord'] === undefined ? null : bool(state['hasTokenUsageRecord']), state['serviceTier'] ?? null,
          bool(effort), effort?.[0] ?? null, effort?.[1] ?? null, effort?.[2] ?? null,
          state['prevInput'], state['prevCached'], state['prevCacheWrite'], state['prevOutput'], state['prevReasoning'],
          state['pendingUserMessage'], state['pendingOutputChars'], state['pendingLocAdded'], state['pendingLocRemoved'], state['pendingEditFailed'],
          state['estCounter'], state['turnCounter'], state['currentTurnId'], state['taskStartedAt'] ?? null, state['taskActiveStartedAt'] ?? null)
        const item = db.prepare(`INSERT INTO source_resume_items(source_id, list, position, step, value, file_path, command, cwd, tool_index,
          sequence_index, model, level) VALUES ($id, $list, $position, $step, $value, $file, $command, $cwd, $toolIndex, $sequenceIndex, $model, $level)`)
        const add = (list: string, position: number, extra: Record<string, string | number | null> = {}) =>
          item.run({ $id: id, $list: list, $position: position, $step: 0, $value: null, $file: null, $command: null, $cwd: null,
            $toolIndex: null, $sequenceIndex: null, $model: null, $level: null, ...extra })
        ;(state['pendingTools'] as string[] ?? []).forEach((v, i) => add('tool', i, { $value: v }))
        ;(state['pendingSkills'] as string[] ?? []).forEach((v, i) => add('skill', i, { $value: v }))
        ;(state['nativeToolEventIdentities'] as string[] ?? []).forEach((v, i) => add('native_identity', i, { $value: v }))
        ;(state['pendingNativeToolEvents'] as Array<{ tool: string; toolIndex: number; sequenceIndex: number }> ?? []).forEach((e, i) =>
          add('native_event', i, { $value: e.tool, $toolIndex: e.toolIndex, $sequenceIndex: e.sequenceIndex }))
        ;(state['pendingToolSequence'] as Array<Array<{ tool: string; file?: string; command?: string; cwd?: string }>> ?? []).forEach((step, i) =>
          step.forEach((tc, j) => add('sequence', i, { $step: j, $value: tc.tool, $file: tc.file ?? null, $command: tc.command ?? null, $cwd: tc.cwd ?? null })))
        Object.entries(state['effortContexts'] as Record<string, [string | null, string | null]> ?? {}).forEach(([turnId, [model, level]], i) =>
          add('effort', i, { $value: turnId, $model: model, $level: level }))
        stateSet(db, key, digest)
      }
      for (const key of alone ? [] : stateKeys(db, 'resume:codex\0')) {
        const path = key.slice('resume:codex\0'.length)
        if (live.has(path)) continue
        db.prepare('DELETE FROM source_resume WHERE source_id = (SELECT id FROM sources WHERE provider_id = ? AND path = ?)').run(P, path)
        db.prepare('DELETE FROM state WHERE key = ?').run(key)
      }
    })
    const capture = captures.getStore()
    if (capture) capture.codexFlushed = true
  } catch (err) {
    warn(err)
  }
}

type HermesLedgerShape = { cursors: Record<string, Record<string, { profile: string; sessionId: string; lastSeen: Record<string, any>; rebuild?: true }>> }

/// Hermes: the running totals each session's next snapshot is differenced against.
export async function writeHermesCursors(ledger: HermesLedgerShape): Promise<void> {
  if (!dbWriterOn()) return
  try {
    const db = database()
    const digest = sha(ledger.cursors)
    if (stateGet(db, 'cursors:hermes') === digest) return
    const P = await providerId(db, 'hermes')
    inTransaction(db, () => {
      db.prepare('DELETE FROM usage_cursors WHERE provider_id = ?').run(P)
      const ins = db.prepare(`INSERT INTO usage_cursors(provider_id, scope, session_native_id, input_tokens, output_tokens, cache_read_tokens,
        cache_write_tokens, reasoning_tokens, cost_usd, cost_basis, rebuild) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      for (const [profile, sessions] of Object.entries(ledger.cursors)) {
        for (const [sessionId, cursor] of Object.entries(sessions)) {
          const l = cursor.lastSeen
          ins.run(P, profile, sessionId, l['inputTokens'], l['outputTokens'], l['cacheReadTokens'], l['cacheWriteTokens'], l['reasoningTokens'],
            l['costUSD'], l['costBasis'], bool(cursor.rebuild))
        }
      }
      stateSet(db, 'cursors:hermes', digest)
    })
  } catch (err) {
    warn(err)
  }
}

/// Cursor: the earliest time the saved results of one Cursor database cover.
export async function writeCursorCoverage(dbPath: string, lookbackFloor: string, mtimeMs: number, sizeBytes: number): Promise<void> {
  if (!dbWriterOn()) return
  try {
    const db = database()
    const P = await providerId(db, 'cursor')
    const key = `coverage:cursor\0${dbPath}`
    const digest = sha([lookbackFloor, mtimeMs, sizeBytes])
    if (stateGet(db, key) === digest) return
    inTransaction(db, () => {
      const id = sourceFor(db, P, dbPath)
      db.prepare(`UPDATE sources SET kind = 'results-db', mtime_ms = ?, size_bytes = ?, covered_from = ? WHERE id = ?`)
        .run(Math.trunc(mtimeMs), sizeBytes, ms(lookbackFloor), id)
      stateSet(db, key, digest)
    })
  } catch (err) {
    warn(err)
  }
}

/// Cursor usage export: the time ranges it covers.
export async function writeImportCoverage(ranges: Array<{ start: string; end: string; source?: string; account?: string }>): Promise<void> {
  if (!dbWriterOn()) return
  try {
    const db = database()
    const digest = sha(ranges)
    if (stateGet(db, 'coverage:cursor-import') === digest) return
    const P = await providerId(db, 'cursor')
    inTransaction(db, () => {
      db.prepare('DELETE FROM import_coverage WHERE provider_id = ?').run(P)
      const ins = db.prepare(`INSERT OR IGNORE INTO import_coverage(provider_id, start_ms, end_ms, origin, account, start_text, end_text) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      for (const r of ranges) ins.run(P, ms(r.start) ?? 0, ms(r.end) ?? 0, r.source ?? 'csv', r.account ?? '', r.start, r.end)
      stateSet(db, 'coverage:cursor-import', digest)
    })
  } catch (err) {
    warn(err)
  }
}

/// The daily history file: each tool's saved day totals, and each day's own totals over every tool.
export async function writeDailyHistory(cache: DailyCache, origin: string): Promise<void> {
  if (!dbWriterOn()) return
  try {
    await syncDailyHistory(cache, origin)
  } catch (err) {
    warn(err)
  }
}

// When the digest of a complete file changes, compare its slices per day.
// Deleting a day cascades to its models, categories and projects, so keep
// unchanged rows (and their saved_at timestamps) intact. A partial input may
// add rows absent from the last full file. Always compare against actual days.
function reconcileSavedDays(
  db: DatabaseSync, name: string, providerId: number | null, days: Record<number, string>,
): Set<number> {
  const key = `history-days:${name}`
  const previous = JSON.parse(stateGet(db, key) ?? '{}') as Record<number, string>
  const existing = providerId === null
    ? db.prepare('SELECT day FROM saved_whole_days').all()
    : db.prepare('SELECT day FROM saved_days WHERE provider_id=?').all(providerId)
  const remove = providerId === null
    ? db.prepare('DELETE FROM saved_whole_days WHERE day=?')
    : db.prepare('DELETE FROM saved_days WHERE day=? AND provider_id=?')
  const kept = new Set<number>()
  for (const row of existing) {
    const day = Number(row.day)
    if (days[day] && days[day] === previous[day]) kept.add(day)
    else if (providerId === null) remove.run(day)
    else remove.run(day, providerId)
  }
  stateSet(db, key, JSON.stringify(days))
  return kept
}

/// A saved day's token sum as a whole number. The saved file can hold a day the
/// reports summed from damaged counts: a fraction is rounded, and a sum that is
/// not a number is 0, which is what reading the file back makes of it. Such a
/// day keeps what the file recorded, as a settled day always does: its sum is
/// not rebuilt from the repaired calls.
function wholeSum(sum: number | null): number | null {
  if (sum === null) return null
  if (typeof sum !== 'number') return 0
  return Number.isFinite(sum) && !Number.isInteger(sum) ? roundTokens(sum) : sum
}

/** Explicit refresh must fail if even one history row cannot be stored. */
export async function syncDailyHistory(cache: DailyCache, origin: string): Promise<void> {
  const db = database()
  const { modelRowKey } = await import('./models.js')
  const origins = await import('./git-origin.js')
  const store = await import('./db/store.js')
  const tools = [...new Set(cache.days.flatMap(day => Object.keys(day.providers ?? {})))]
  const ids = new Map<string, number>()
  for (const tool of tools) ids.set(tool, await providerId(db, tool))
  const dayInt = (d: string) => Number(d.replaceAll('-', ''))
  const complete = cache.complete === true && !cache.pendingRederive?.length
  const save = () => {
    const modelId = modelIds(db, modelRowKey, new Map())
    const now = Date.now()
    const SEP = '\u0000'
    // A complete replacement may remove a provider entirely. Remove its
    // digest as well, or reintroducing identical data will skip the insert.
    if (complete) {
      for (const key of stateKeys(db, 'saved:')) {
        const name = key.slice('saved:'.length)
        if (name === 'whole' || ids.has(name)) continue
        db.prepare('DELETE FROM saved_days WHERE provider_id = (SELECT id FROM providers WHERE name = ?)').run(name)
        db.prepare('DELETE FROM state WHERE key IN (?,?)').run(key, `history-days:${name}`)
      }
    }
    // Partial hydration can seed missing historical rows, but it cannot
    // replace an existing day with fewer sessions or remove unseen days.
    const hasProviderDay = db.prepare('SELECT 1 FROM saved_days WHERE provider_id = ? AND day = ?')
    const hasDay = db.prepare('SELECT 1 FROM saved_whole_days WHERE day = ?')
    for (const tool of tools) {
      const P = ids.get(tool)!
      const slices = cache.days.map(day => [day.date, day.carried ?? null, day.providers?.[tool] ?? null])
      const key = `saved:${tool}`
      const digest = sha([complete, cache.tzKey ?? '', origin, slices])
      if (stateGet(db, key) === digest) continue
      const kept = complete ? reconcileSavedDays(db, tool, P, Object.fromEntries(cache.days.map((day, i) =>
        [dayInt(day.date), sha([cache.tzKey ?? '', origin, slices[i]])]))) : undefined
      const insDay = db.prepare(`INSERT INTO saved_days(provider_id, day, time_zone, origin, carried, calls, sessions, input_tokens, output_tokens,
        cache_write_tokens, cache_read_tokens, cost_usd, savings_usd, edit_turns, one_shot_turns, saved_at, present) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      const insModel = db.prepare(`INSERT INTO saved_day_models(provider_id, day, model_id, position, calls, input_tokens, output_tokens, cache_write_tokens,
        cache_read_tokens, cost_usd, savings_usd) VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
      const insCat = db.prepare(`INSERT INTO saved_day_categories(provider_id, day, category, turns, cost_usd, savings_usd, edit_turns, one_shot_turns) VALUES (?,?,?,?,?,?,?,?)`)
      const insProj = db.prepare(`INSERT INTO saved_day_projects(provider_id, day, project_key, project_name, path, origin_key, repo_key, calls, sessions,
        cost_usd, savings_usd, unknown_accounting) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
      for (const day of cache.days) {
        const s = day.providers?.[tool]
        const has = s != null
        const v = (x: number | undefined) => x ?? (has ? null : 0)
        const tokens = (x: number | undefined) => wholeSum(v(x))
        const d = dayInt(day.date)
        if (kept ? kept.has(d) : hasProviderDay.get(P, d)) continue
        insDay.run(P, d, cache.tzKey ?? '', origin, bool(day.carried), s?.calls ?? 0, v(s?.sessions), tokens(s?.inputTokens), tokens(s?.outputTokens),
          tokens(s?.cacheWriteTokens), tokens(s?.cacheReadTokens), s?.cost ?? 0, s?.savingsUSD ?? 0, v(s?.editTurns), v(s?.oneShotTurns), now, bool(has))
        for (const [position, [raw, m]] of Object.entries(s?.models ?? {}).entries()) {
          insModel.run(P, d, modelId(raw), position, m.calls ?? 0, wholeSum(m.inputTokens ?? 0), wholeSum(m.outputTokens ?? 0), wholeSum(m.cacheWriteTokens ?? 0),
            wholeSum(m.cacheReadTokens ?? 0), m.cost ?? 0, m.savingsUSD ?? 0)
        }
        for (const [cat, c] of Object.entries(s?.categories ?? {})) {
          insCat.run(P, d, cat, c.turns ?? 0, c.cost ?? 0, c.savingsUSD ?? 0, c.editTurns ?? 0, c.oneShotTurns ?? 0)
        }
        for (const [pk, p] of Object.entries(s?.projects ?? {})) {
          const sep = pk.indexOf(SEP)
          const unknown = [p.cost, p.calls, p.savingsUSD, p.sessions].some(x => (x ?? 0) > 0)
          insProj.run(P, d, pk, sep === -1 ? pk : pk.slice(0, sep), p.path ?? null, p.originKey ?? null, null, p.calls ?? 0, p.sessions ?? 0, p.cost ?? 0, p.savingsUSD ?? 0, bool(unknown))
        }
      }
      stateSet(db, key, digest)
    }
    fillPathOrigins(db, origins)
    // Day-level projects and cache metadata affect a snapshot even though
    // the report index (rather than the sums tables) holds those fields.
    const whole = cache.days.map(day => ({ ...day, providers: undefined }))
    const digest = sha({ ...cache, days: whole })
    if (stateGet(db, 'saved:whole') === digest) return
    const kept = complete ? reconcileSavedDays(db, 'whole', null, Object.fromEntries(whole.map(day =>
      [dayInt(day.date), sha(day)]))) : undefined
    const insDay = db.prepare(`INSERT INTO saved_whole_days(day, carried, calls, sessions, input_tokens, output_tokens, cache_write_tokens, cache_read_tokens,
      cost_usd, savings_usd, edit_turns, one_shot_turns) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
    const insModel = db.prepare(`INSERT INTO saved_whole_day_models(day, model_id, position, calls, input_tokens, output_tokens, cache_write_tokens,
      cache_read_tokens, cost_usd, savings_usd) VALUES (?,?,?,?,?,?,?,?,?,?)`)
    const insCat = db.prepare(`INSERT INTO saved_whole_day_categories(day, category, turns, cost_usd, savings_usd, edit_turns, one_shot_turns) VALUES (?,?,?,?,?,?,?)`)
    for (const day of cache.days) {
      const d = dayInt(day.date)
      if (kept ? kept.has(d) : hasDay.get(d)) continue
      insDay.run(d, bool(day.carried), day.calls ?? 0, day.sessions ?? null, wholeSum(day.inputTokens ?? null), wholeSum(day.outputTokens ?? null),
        wholeSum(day.cacheWriteTokens ?? null), wholeSum(day.cacheReadTokens ?? null), day.cost ?? 0, day.savingsUSD ?? 0, day.editTurns ?? null, day.oneShotTurns ?? null)
      for (const [position, [raw, m]] of Object.entries(day.models ?? {}).entries()) {
        insModel.run(d, modelId(raw), position, m.calls ?? 0, wholeSum(m.inputTokens ?? 0), wholeSum(m.outputTokens ?? 0), wholeSum(m.cacheWriteTokens ?? 0),
          wholeSum(m.cacheReadTokens ?? 0), m.cost ?? 0, m.savingsUSD ?? 0)
      }
      for (const [cat, c] of Object.entries(day.categories ?? {})) insCat.run(d, cat, c.turns ?? 0, c.cost ?? 0, c.savingsUSD ?? 0, c.editTurns ?? 0, c.oneShotTurns ?? 0)
    }
    stateSet(db, 'saved:whole', digest)
  }
  inTransaction(db, () => {
    save()
    // A saved day can name a model no session has. Its shown name gets its stored row in the same write.
    if (store.storeReady(db)) store.syncModelNames(db)
  })
}
