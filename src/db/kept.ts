/** A session whose log file is gone, or was not read in this pass, stays in the database as it was stored. Only
 * sessions.retained_since is set. The parser no longer returns it, or returns less of it than is stored. What follows
 * from that is here: when a log counts as gone or as not read, what stays of a session with one log gone and another
 * still read, which requests a kept session already counts, its days in another time zone, and its place in the report
 * lists. */
import { existsSync, opendirSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, sep } from 'node:path'
import { each } from './rows.js'
import type { DatabaseSync, StatementSync } from 'node:sqlite'
import { isBehavioralTurn } from '../behavioral-weight.js'
import { classifyTurn } from '../classifier.js'
import { cursorImportPath } from '../cursor-import.js'
import { cannotOpen, holdsNoEntry, readTextHeadSync } from '../fs-utils.js'
import { CLAUDE_LEDGER_KEY_PREFIX, claudeLedgerCallMatchesTranscript, claudeLedgerUsageKey, type LedgerComparable } from '../parser.js'
import { sourcePathStatCandidates } from '../session-cache.js'
import { openDatabase } from '../sqlite.js'
import type { ClassifiedTurn, ProjectSummary, SessionSummary } from '../types.js'

type Row = Record<string, unknown>
type SessionPart = { project: ProjectSummary; session: SessionSummary }
/** The rows of one session about to be stored, of the kinds changed here. */
type Payload = { session: Row; turns: Array<{ turn: Row; calls: Array<{ call: Row }> }> }
type Turn = { turn: Row; prs: Row[]; calls: Array<{ account?: { hash: string; label: string; plan?: string }; call: Row; tools: Row[]; refs: Row[]; skills: string[]; subagents: Row[] }> }
type FullPayload = { session: Row; turns: Turn[]; records: Row[]; slices: Row[]; mcp: string[]; sessionPrs: Row[]; compactions: Row[]; copies: Row[]; spawnLinks: Row[] }
type Listed = { has(path: string): boolean; keys(): Iterable<string> }
export type LogSource = { path: string; kind: string | null }

const ids = (rows: Iterable<Row>): number[] => [...rows].map(row => Number(row['id']))

// ── When a session is kept ───────────────────────────────────────────

const isFile = (path: string): boolean => {
  // A place that may not be looked at holds no log anyone can read.
  try { return statSync(path, { throwIfNoEntry: false })?.isFile() ?? false } catch { return false }
}

/** Asked of the disk alone: a log this pass listed can have been deleted before it was read. A session inside a
 * database file (`<file>:<id>`, `<file>#<id>`) has lost its log only when that file is gone. */
export function logGone(source: LogSource | undefined): boolean {
  // A network report has no file, and a derived name says nothing about one.
  if (!source || source.kind === 'network' || source.kind === 'derived') return false
  // An import is no log. Once it is taken out, the logs it stood in for count again.
  if (basename(source.path) === basename(cursorImportPath())) return false
  return !existsSync(source.path) && !sourcePathStatCandidates(source.path).slice(1).some(isFile)
}

type FileRead = { turns: readonly unknown[]; failed?: boolean }

/** Names a log that is there and was not read in this pass: it cannot be opened, a folder above it cannot be listed, its
 * reader failed, or it holds nothing a log holds. Its stored sessions stay. Rows go only when a log was read and says
 * something else, so a healthy log without the session is not named. `files`: what the parser holds of the tool's logs.
 * `unsure`: the tool could not say which logs it has, so every one it did not read is named. */
export function unreadLogs(listed: Listed, files: Readonly<Record<string, FileRead>>, unsure = false): (source: LogSource | undefined) => boolean {
  const asked = new Map<string, boolean>()
  const once = (key: string, ask: () => boolean): boolean => {
    let answer = asked.get(key)
    if (answer === undefined) asked.set(key, answer = ask())
    return answer
  }
  // What a reader kept of a log it no longer lists is not from this pass.
  const read = (path: string): boolean => listed.has(path) && !!files[path]?.turns.length
  // One session of a file that holds several, others of which were read.
  const servesOthers = (file: string) => Object.keys(files).some(path => path.startsWith(file) && /[:#]/.test(path[file.length] ?? '') && read(path))
  return source => {
    if (unsure) return !!source && !read(source.path)
    if (!source || source.kind === 'network' || source.kind === 'derived' || basename(source.path) === basename(cursorImportPath())) return false
    const { path } = source
    const file = sourcePathStatCandidates(path).find(candidate => existsSync(candidate))
    if (!file) return false
    if (read(path)) return false
    if (!listed.has(path) && once(`${dirname(file)}/`, () => outOfSight(file, listed))) return true
    return !!files[path]?.failed || once(file, () => (file === path || !servesOthers(file)) && damaged(file))
  }
}

const LOG_NAME = /\.(jsonl?|ndjson|zst|db|sqlite3?|vscdb)$/i

function damaged(path: string): boolean {
  if (cannotOpen(path)) return true
  try {
    if (statSync(path).isDirectory()) {
      const logs = readdirSync(path, { withFileTypes: true }).filter(each => each.isFile() && LOG_NAME.test(each.name))
      return !logs.length || logs.some(each => damaged(join(path, each.name)))
    }
    return readTextHeadSync(path, 15).toString('latin1') === 'SQLite format 3' ? !soundDatabase(path) : holdsNoEntry(path)
  } catch { return true }
}

function soundDatabase(path: string): boolean {
  const db = openDatabase(path, { copy: false })
  try { return Object.values(db.query('PRAGMA quick_check(1)')[0] ?? {})[0] === 'ok' } finally { db.close() }
}

/** A folder that cannot be listed hides every log below it. One where this pass found something hides nothing, nor does any
 * above it: a tool's logs can lie outside the home, below a folder that lets nobody list it. */
function outOfSight(path: string, listed: Listed): boolean {
  for (let folder = dirname(path); folder !== homedir() && folder !== dirname(folder); folder = dirname(folder)) {
    try { opendirSync(folder).closeSync() } catch { return true }
    if (listed.has(folder)) return false
    for (const found of listed.keys()) if (found.startsWith(folder + sep)) return false
  }
  return false
}

const KEPT = 'kept-'

/** The fingerprint of a session from the moment it is kept. Its turns stay described, so a log that comes back
 * the same rewrites the session's own row alone. */
export function keptDigest(held: string | undefined): string {
  const parts = held?.split(':') ?? []
  return parts.length === 4 ? [parts[0], parts[1], KEPT + parts[2], parts[3]].join(':') : KEPT + (held ?? '')
}

export const isKeptDigest = (held: string | undefined): boolean => !!held?.includes(KEPT)

/** SQL, with `s` a sessions row and `p` its tool: true for a session the writer kept. Copilot and Quick Desktop
 * keep the usage of their own deleted logs and set retained_since themselves; the parser still returns those. */
export const KEPT_BY_WRITER = `EXISTS (SELECT 1 FROM state k
  WHERE k.key = 'session:' || p.name || char(0) || s.native_id AND instr(k.value, '${KEPT}'))`

/** The logs that went away no longer count in the read order, so every kept place moves up past them. A record of a
 * kept session whose own log is still read takes the place the parse gives that log (`live`). */
export function closeRanks(db: DatabaseSync, provider: number, newly: readonly number[], live: ReadonlyMap<number, ReadonlyMap<number, number>>): void {
  const rankOf = db.prepare('SELECT record, file_rank AS rank FROM session_records WHERE session_id = ? AND file_rank IS NOT NULL')
  const gone = [...new Set(newly.flatMap(id => rankOf.all(id).filter(row => !live.get(id)?.has(Number(row['record']))).map(row => Number(row['rank']))))].sort((a, b) => a - b)
  const move = db.prepare('UPDATE session_records SET file_rank = :rank WHERE session_id = :id AND record = :record AND file_rank IS NOT :rank')
  if (gone.length) closeGaps(db, provider, gone, move)
  for (const [id, records] of live) for (const [record, rank] of records) move.run({ rank, id, record })
}

function closeGaps(db: DatabaseSync, provider: number, gone: readonly number[], move: StatementSync): void {
  const kept = db.prepare(`SELECT r.session_id AS id, r.record, r.file_rank AS rank FROM sessions s JOIN session_records r ON r.session_id = s.id
    WHERE s.provider_id = ? AND s.retained_since IS NOT NULL AND r.file_rank IS NOT NULL`).all(provider)
  for (const row of kept) {
    const rank = Number(row['rank'])
    const before = gone.filter(place => place < rank).length
    if (before) move.run({ rank: rank - before, id: row['id']!, record: row['record']! })
  }
}

// ── One log gone, another still read ─────────────────────────────────

/** `lost`: the turns only the database still has, for a session that goes on. `fresh`: the times of what is new in it.
 * `live`: the places of its records whose log is still read. */
export type Held = { id: number; lost?: ReadonlySet<number>; fresh: string[]; live: Map<number, number> }

/** The sessions of the parse with a stored call whose log is gone: another log of the session is still read, a copy
 * of the log under another parent is, or the parser remembers the deleted one. With nothing new in it such a session
 * stays as it is stored, like one the parser no longer returns. One that goes on has its lost turns put back. Not
 * named here is a session that lost nothing: its log is read at another place, or it goes on in the copy.
 * `sameFolder`: is the session's log read in the folder of the session that log lay in?
 * `files`: the logs the parser holds. */
export function heldSessions(
  db: DatabaseSync, provider: number, tool: string, served: ReadonlyMap<string, SessionPart[]>, files: Readonly<Record<string, FileRead & { retainedSince?: unknown }>>,
  isAway: (source: LogSource) => boolean, hashOf: (key: string) => bigint, rankOf: (session: SessionSummary) => number | undefined, parentOf: (session: SessionSummary) => string | undefined,
  sameFolder: (nativeId: string, path: string) => boolean,
): Map<string, Held> {
  const held = new Map<string, Held>()
  const read = (path: string): boolean => !!files[path]?.turns.length && files[path].retainedSince === undefined
  const away = db.prepare('SELECT id, path, kind FROM sources WHERE provider_id = ?').all(provider).filter(row => !read(String(row['path'])))
  if (!away.length) return held
  const sources = new Map(away.map(row => [Number(row['id']), row]))
  const gone = new Map<number, boolean>()
  const sessions = new Map<string, { id: number; parent: unknown; path: string }>()
  for (const row of db.prepare(`SELECT DISTINCT c.source_id, s.id, s.native_id, s.parent_native_id FROM calls c JOIN sessions s ON s.id = c.session_id
    WHERE c.source_id IN (SELECT value FROM json_each(?))`).all(JSON.stringify([...sources.keys()]))) {
    const parts = served.get(String(row['native_id']))
    // Copilot and Quick Desktop count the usage of a deleted log themselves for a while, with a mark of their own.
    if (!parts || tool !== 'claude' && parts.some(part => part.session.retained)) continue
    const source = Number(row['source_id'])
    if (!gone.has(source)) gone.set(source, isAway(sources.get(source) as unknown as LogSource))
    if (gone.get(source)) sessions.set(String(row['native_id']), { id: Number(row['id']), parent: row['parent_native_id'], path: String(sources.get(source)!['path']) })
  }
  const holds = (row: Row, said: Row) => Object.keys(said).every(name => row[name] === said[name])
  const calls = db.prepare(`SELECT CAST(c.dedup_hash AS TEXT) AS hash, c.turn_id, c.source_id, t.record, c.input_tokens, c.output_tokens,
    c.cache_read_tokens, c.cache_write_tokens, m.name AS model, c.ts, c.cost_usd, c.savings_usd
    FROM calls c JOIN turns t ON t.id = c.turn_id JOIN models m ON m.id = c.model_id WHERE c.session_id = ?`)
  for (const [nativeId, { id, parent, path }] of sessions) {
    const stored = new Map(calls.all(id).map(row => [String(row['hash']), row]))
    const found = new Set<string>()
    const times = new Map<string, Row[]>()
    const fresh: string[] = []
    const live = new Map<number, number>()
    for (const { session } of served.get(nativeId)!) for (const [n, turn] of session.turns.entries()) for (const [i, call] of turn.assistantCalls.entries()) {
      const { deduplicationKey: key, usage } = call
      const same = times.get(key)
      const hash = String(hashOf(same ? `${key}\0${same.length}` : key))
      const row = stored.get(hash)
      const tokens = { input_tokens: usage.inputTokens, output_tokens: usage.outputTokens, cache_read_tokens: usage.cacheReadInputTokens, cache_write_tokens: usage.cacheCreationInputTokens }
      if (same) same.push(tokens)
      else times.set(key, [tokens])
      found.add(hash)
      if (!row || !holds(row, { ...tokens, model: call.model, ts: new Date(call.timestamp).getTime() || 0, cost_usd: call.costUSD, savings_usd: call.savingsUSD ?? 0 })) fresh.push(turn.timestamp || call.timestamp, call.timestamp)
      const rank = n || i ? undefined : rankOf(session)
      if (row && rank !== undefined && !gone.get(Number(row['source_id']))) live.set(Number(row['record']), rank)
    }
    // A reply without an id is named by its time, so the copy of a log holds a second one of each. It is not lost with
    // one of the two logs.
    for (const [key, left] of times) for (let n = left.length; ; n++) {
      const hash = String(hashOf(`${key}\0${n}`)), row = stored.get(hash)
      if (!row) break
      if (left.some(tokens => holds(row, tokens))) found.add(hash)
    }
    const lost = new Set([...stored].filter(([hash, row]) => !found.has(hash) && gone.get(Number(row['source_id']))).map(([, row]) => Number(row['turn_id'])))
    const elsewhere = !lost.size && sameFolder(nativeId, path) && served.get(nativeId)!.some(({ session }) => !session.retained && (parentOf(session) ?? null) === parent)
    if (elsewhere) continue
    if (!fresh.length) held.set(nativeId, { id, fresh, live })
    else if (lost.size) held.set(nativeId, { id, lost, fresh, live })
  }
  return held
}

/** A session of the parse without the requests its lost turns hold. */
export function besideLost(db: DatabaseSync, parts: SessionPart[], lost: ReadonlySet<number>): SessionPart[] {
  const keys = new Set(db.prepare('SELECT CAST(dedup_key AS BLOB) AS bytes FROM calls WHERE turn_id IN (SELECT value FROM json_each(?))').all(JSON.stringify([...lost]))
    .map(row => Buffer.from(row['bytes'] as Uint8Array).toString('utf8')))
  return parts.map(({ project, session }) => {
    const turns = session.turns.flatMap(turn => without(turn, keys) ?? [])
    return { project, session: turns.length === session.turns.length && turns.every((turn, i) => turn === session.turns[i]) ? session : { ...session, turns } }
  })
}

/** Looked up or worked out when a row is stored, or not written at all. */
const NOT_IN_A_ROW = ['id', 'session_id', 'turn_id', 'call_id', 'provider_id', 'project_id', 'source_id', 'model_id', 'account_id', 'parser_id',
  'dedup_key', 'dedup_hash', 'savings_baseline_model_id', 'weight', 'in_progress', 'ordinal', 'tokens_estimated', 'price_key']

/** The columns of a table the writer gives values for, those above and `also` left out. */
const rowColumns = (db: DatabaseSync, table: string, alias: string, also: readonly string[] = []): string =>
  db.prepare(`SELECT name FROM pragma_table_info('${table}')`).all().map(row => String(row['name']))
    .filter(name => !NOT_IN_A_ROW.includes(name) && !also.includes(name)).map(name => `${alias}.${name}`).join(', ')

/** Puts the turns only the database still has back into the rows of a session about to be stored, each where it was. */
export function putBack(db: DatabaseSync, id: number, payload: FullPayload, lost: ReadonlySet<number>, hashOf: (key: string) => bigint): void {
  const all = (sql: string, ...args: number[]): Row[] => db.prepare(sql).all(...args)
  const places = new Map(all('SELECT id, ordinal, record FROM turns WHERE session_id = ?', id).map(row => [Number(row['id']), { at: Number(row['ordinal']), record: Number(row['record']) }]))
  const stored = new Map(all('SELECT CAST(dedup_hash AS TEXT) AS hash, turn_id FROM calls WHERE session_id = ?', id).map(row => [String(row['hash']), places.get(Number(row['turn_id']))]))
  const placeOf = ({ calls }: Turn) => {
    for (const { call } of calls) {
      const place = stored.get(String(hashOf(String(call['dedup_key']))))
      if (place) return place
    }
    return undefined
  }
  const records = all(`SELECT r.record, r.parent_native_id, r.title, r.agent_type, r.file_rank, r.own_name, r.spawn_anchor, r.own_key FROM session_records r
    WHERE r.session_id = ? ORDER BY r.record`, id)
  // A record of the parse is the stored one its calls are in.
  const numbers = new Map<number, number>()
  for (const turn of payload.turns) {
    const own = Number(turn.turn['record']), place = placeOf(turn)
    if (place && !numbers.has(own) && ![...numbers.values()].includes(place.record)) numbers.set(own, place.record)
  }
  let next = Math.max(-1, ...records.map(row => Number(row['record']))) + 1
  for (const { record } of payload.records) if (!numbers.has(Number(record))) numbers.set(Number(record), records.length === 1 && payload.records.length === 1 ? Number(records[0]!['record']) : next++)
  for (const row of [...payload.records, ...payload.slices, ...payload.turns.map(({ turn }) => turn)]) row['record'] = numbers.get(Number(row['record']))

  const call = db.prepare(`SELECT c.id, c.source_id AS source, m.name AS model, b.name AS savings_baseline_model, CAST(c.dedup_key AS BLOB) AS dedup_key,
      a.account_key, a.label AS account_label, a.plan, ${rowColumns(db, 'calls', 'c')}
    FROM calls c JOIN models m ON m.id = c.model_id LEFT JOIN models b ON b.id = c.savings_baseline_model_id LEFT JOIN accounts a ON a.id = c.account_id
    WHERE c.turn_id = ? ORDER BY c.id`)
  const tools = db.prepare(`SELECT ${rowColumns(db, 'tool_calls', 't', ['native_id'])} FROM tool_calls t WHERE t.call_id = ? ORDER BY t.id`)
  const refs = db.prepare(`SELECT t.step, t.position, r.kind, r.value FROM tool_calls t JOIN tool_call_refs r ON r.tool_call_id = t.id WHERE t.call_id = ?`)
  const skills = db.prepare('SELECT skill FROM call_skills WHERE call_id = ?')
  const subagents = db.prepare('SELECT position, subagent_type, spawn_tool_use_id FROM call_subagents WHERE call_id = ? ORDER BY position')
  const links = db.prepare('SELECT url, repo, number, how FROM pr_links WHERE turn_id = ? ORDER BY id')
  const back = all(`SELECT t.id, p.path_key AS project, ${rowColumns(db, 'turns', 't')} FROM turns t JOIN projects p ON p.id = t.project_id
    WHERE t.session_id = ? ORDER BY t.ordinal`, id).filter(row => lost.has(Number(row['id']))).map(({ id: turn, ...row }): Turn & { at: number } => ({
    at: places.get(Number(turn))!.at, turn: row, prs: links.all(Number(turn)),
    calls: call.all(Number(turn)).map(({ id: own, account_key, account_label, plan, dedup_key, ...fields }) => ({
      ...(account_key ? { account: { hash: String(account_key), label: String(account_label), ...(plan ? { plan: String(plan) } : {}) } } : {}),
      call: { ...fields, dedup_key: Buffer.from(dedup_key as Uint8Array).toString('utf8') },
      tools: tools.all(Number(own)), refs: refs.all(Number(own)), skills: skills.all(Number(own)).map(row => String(row['skill'])), subagents: subagents.all(Number(own)),
    })),
  }))
  for (const row of records) if (back.some(({ turn }) => turn['record'] === row['record']) && !payload.records.some(own => own['record'] === row['record'])) payload.records.push(row)
  for (const row of all(`SELECT sl.record, p.path_key AS project, p.path AS project_path, p.name AS project_name, sl.name, sl.own, sl.resolved, sl.folder_key
    FROM session_slices sl JOIN projects p ON p.id = sl.project_id WHERE sl.session_id = ?`, id)) {
    const same = (other: Row) => other['record'] === row['record'] && other['project'] === row['project']
    if (back.some(({ turn }) => same(turn)) && !payload.slices.some(same)) payload.slices.push(row)
  }
  // The parts keep their order, and in each part the turns. What was never stored comes last.
  const parts = new Map<string, number>()
  const partOf = ({ turn }: { turn: Row }) => JSON.stringify([turn['record'], turn['project']])
  for (const row of all('SELECT t.record, p.path_key AS project FROM turns t JOIN projects p ON p.id = t.project_id WHERE t.session_id = ? ORDER BY t.ordinal', id)) {
    const part = partOf({ turn: row })
    if (!parts.has(part)) parts.set(part, parts.size)
  }
  const placed = [...back, ...payload.turns.map(turn => ({ ...turn, at: placeOf(turn)?.at ?? Infinity }))]
  for (const turn of placed) if (!parts.has(partOf(turn))) parts.set(partOf(turn), parts.size)
  payload.turns = placed.sort((a, b) => parts.get(partOf(a))! - parts.get(partOf(b))! || (a.at === b.at ? 0 : a.at - b.at)).map(({ at: _at, ...turn }) => turn)

  const { first_ts, last_ts, is_sidechain, ...fields } = db.prepare(`SELECT first_ts, last_ts, is_sidechain, working_directory, title, lineage_role, parent_native_id,
    agent_type, agent_name, agent_started_at, agent_description, pr_attribution_source, retained_since FROM sessions WHERE id = ?`).get(id)!
  Object.assign(payload.session, { first_ts: Math.min(Number(first_ts), Number(payload.session['first_ts'])), last_ts: Math.max(Number(last_ts), Number(payload.session['last_ts'])),
    is_sidechain: Math.max(Number(is_sidechain), Number(payload.session['is_sidechain'])) })
  for (const [name, value] of Object.entries(fields)) payload.session[name] ??= value
  payload.mcp = [...new Set([...payload.mcp, ...all('SELECT server FROM session_mcp_servers WHERE session_id = ?', id).map(row => String(row['server']))])].sort()
  for (const [list, key, sql] of [
    [payload.sessionPrs, 'url', 'SELECT url, repo, number, how FROM pr_links WHERE session_id = ? AND turn_id IS NULL ORDER BY id'],
    [payload.compactions, 'ts', 'SELECT ts FROM compactions WHERE session_id = ? ORDER BY ts'],
    [payload.copies, 'parent_native_id', 'SELECT parent_native_id, fork_at_step FROM session_copies WHERE session_id = ?'],
    [payload.spawnLinks, 'agent_id', 'SELECT agent_id, tool_use_id, ambiguous FROM agent_spawn_links WHERE parent_session_id = ?'],
  ] as const) for (const row of all(sql, id)) if (!list.some(own => own[key] === row[key])) list.push(row)
}

// ── Requests a kept session already counts ───────────────────────────

/** What every copy of a call shares, for the tools that give each copy a key of its own. Pi and OMP put the path of
 * the log before the id of the entry. A copied Copilot event keeps the name of its usage record. */
const entryOf = (call: Row): string => `${String(call['dedup_key']).replace(/^.*?\.jsonl:/s, '')}\n${call['ts']}`
const COPY_OF: Record<string, ((call: Row) => string | undefined) | undefined> = {
  pi: entryOf, omp: entryOf, copilot: call => call['usage_record'] as string | null ?? undefined,
}

/** SQL: what a row of the usage list is compared by, and the rows of that list. */
const COMPARED = 'c.ts, c.input_tokens, c.output_tokens, c.cache_write_tokens, c.cache_read_tokens, c.web_search_requests, m.name AS model'
const LISTED = `FROM sources f JOIN sessions s ON s.source_id = f.id JOIN calls c ON c.session_id = s.id JOIN models m ON m.id = c.model_id
  WHERE f.provider_id = ? AND f.kind = 'claude-desktop-ledger'`

/** The Claude desktop app lists the requests of its transcripts once more, and the parser leaves such a row out while the
 * transcript is there (deduplicateClaudeDesktopLedger). Here the same is asked of the transcripts only the database still
 * has: a row of the list is the copy of one stored call, the nearest in time that no other row has. */
function ledgerCopies(db: DatabaseSync, provider: number, isKept: (id: number) => boolean): (session: string) => (call: Row) => boolean {
  const comparable = (row: Row): LedgerComparable => ({ model: String(row['model']), timestamp: new Date(Number(row['ts'])).toISOString(), usage: {
    inputTokens: Number(row['input_tokens']), outputTokens: Number(row['output_tokens']), cacheCreationInputTokens: Number(row['cache_write_tokens']),
    cacheReadInputTokens: Number(row['cache_read_tokens']), webSearchRequests: Number(row['web_search_requests']) } })
  /** The calls of the kept transcripts, and for each session of the list those it has a copy of. */
  let calls: Map<string, LedgerComparable[]> | undefined
  const copies = new Map<string, LedgerComparable[]>()
  const taken = new Set<LedgerComparable>()
  const take = (row: LedgerComparable, session: string): boolean => {
    let best: LedgerComparable | undefined, least = Infinity
    for (const call of calls!.get(claudeLedgerUsageKey(row)) ?? []) {
      const apart = Math.abs(Date.parse(row.timestamp) - Date.parse(call.timestamp))
      if (apart < least && claudeLedgerCallMatchesTranscript(row, call) && !taken.has(call)) [best, least] = [call, apart]
    }
    if (!best) return false
    taken.add(best)
    const own = copies.get(session)
    if (own) own.push(best)
    else copies.set(session, [best])
    return true
  }
  const read = (): void => {
    calls = new Map()
    const ofSession = db.prepare(`SELECT ${COMPARED} FROM calls c JOIN models m ON m.id = c.model_id WHERE c.session_id = ? AND c.counted = 1 AND c.dedup_key NOT GLOB '${CLAUDE_LEDGER_KEY_PREFIX}*'`)
    for (const id of ids(db.prepare('SELECT id FROM sessions WHERE provider_id = ?').all(provider)).filter(isKept)) for (const row of ofSession.all(id)) {
      const call = comparable(row), key = claudeLedgerUsageKey(call), same = calls.get(key)
      if (same) same.push(call)
      else calls.set(key, [call])
    }
    for (const row of db.prepare(`SELECT ${COMPARED}, s.native_id ${LISTED} AND c.counted = 0 ORDER BY c.id`).all(provider)) take(comparable(row), String(row['native_id']))
  }
  return session => {
    let begun = false
    return call => {
      if (!String(call['dedup_key']).startsWith(CLAUDE_LEDGER_KEY_PREFIX)) return false
      if (!calls) read()
      // Its rows are about to be stored anew, all of them.
      if (!begun) for (const own of copies.get(session)?.splice(0) ?? []) taken.delete(own)
      begun = true
      return take(comparable(call), session)
    }
  }
}

/** `served`: the sessions of one tool in this parse. `complete`: the parse saw all of the tool, so every session
 * that is to be kept is already marked, and one whose log is back counts like any other. */
export function keptRequests(
  db: DatabaseSync, provider: number, tool: string, served: ReadonlyMap<string, SessionPart[]>, complete: boolean, isAway: (source: LogSource) => boolean,
  hashOf: (key: string) => bigint,
) {
  const copyOf = COPY_OF[tool]
  const marked = db.prepare('SELECT id, native_id FROM sessions WHERE provider_id = ? AND retained_since IS NOT NULL').all(provider)
  // The parser itself still returns some sessions whose log is gone, and gives their requests to them alone.
  const byParser = (row: Row): boolean => !!served.get(String(row['native_id']))?.some(part => part.session.retained)
  const back = (row: Row): boolean => complete && !byParser(row) && served.has(String(row['native_id']))
  const kept = new Map(marked.map(row => [Number(row['id']), !back(row) && !byParser(row)]))
  let waiting = !complete || [...kept.values()].includes(true)
  /** What a session took over from one that then stayed. */
  const given = new Set<string>()
  const holders = db.prepare('SELECT session_id AS id FROM calls WHERE provider_id = ? AND dedup_hash = ? AND counted = 1')
  const holder = db.prepare('SELECT s.native_id, f.path, f.kind FROM sessions s LEFT JOIN sources f ON f.id = s.source_id WHERE s.id = ?')
  const isKept = (id: number): boolean => {
    if (!kept.has(id)) {
      const row = complete ? undefined : holder.get(id)
      kept.set(id, !!row && row['path'] !== null && !served.has(String(row['native_id'])) && isAway(row as LogSource))
    }
    return kept.get(id)!
  }
  // What the kept sessions count, read once a session is about to be stored.
  let keptCopies: Set<string | undefined> | undefined
  const isCopy = (call: Row): boolean => {
    if (!copyOf) return false
    const copy = copyOf(call)
    if (copy === undefined) return false
    if (!keptCopies) {
      const calls = db.prepare('SELECT CAST(dedup_key AS BLOB) AS bytes, ts, usage_record FROM calls WHERE session_id = ? AND counted = 1')
      const sessions = complete ? [...kept.keys()] : ids(db.prepare('SELECT id FROM sessions WHERE provider_id = ?').all(provider))
      keptCopies = new Set(sessions.filter(isKept).flatMap(id => calls.all(id)
        .map(row => copyOf({ ...row, dedup_key: Buffer.from(row['bytes'] as Uint8Array).toString('utf8') }))))
    }
    return keptCopies.has(copy)
  }
  let ofLedger = tool === 'claude' ? ledgerCopies(db, provider, isKept) : undefined
  /** The rows of the usage list this pass counts for the first time. The others were compared with the transcripts then. */
  const newlyListed = new Set<string>()
  return {
    /** Sessions that left requests to a kept one whose log is back. They are stored again, whatever they say. */
    again(): Set<string> {
      const returned = marked.filter(back)
      // Which session such a copy was left to is not stored, so each that holds one is looked at.
      if (copyOf && returned.length) {
        return new Set(db.prepare('SELECT native_id FROM sessions s WHERE provider_id = ? AND EXISTS (SELECT 1 FROM calls WHERE session_id = s.id AND counted = 0)')
          .all(provider).map(row => String(row['native_id'])))
      }
      const copies = db.prepare(`SELECT DISTINCT s.native_id FROM calls c CROSS JOIN calls x ON x.provider_id = c.provider_id
        AND x.dedup_hash = c.dedup_hash AND x.counted = 0 JOIN sessions s ON s.id = x.session_id WHERE c.session_id = ?`)
      // A row of the usage list shares no key with the message it repeats either.
      const listed = ofLedger && returned.length ? db.prepare(`SELECT DISTINCT s.native_id ${LISTED} AND c.counted = 0`).all(provider) : []
      return new Set([...listed, ...returned.flatMap(row => copies.all(Number(row['id'])))].map(copy => String(copy['native_id'])))
    },
    /** A session that was to be stored again and was refused goes on counting what is stored. Returns the sessions that
     * count one of its requests by now. */
    stays(id: number): Set<string> {
      kept.set(id, true)
      waiting = true
      keptCopies = undefined
      if (ofLedger) ofLedger = ledgerCopies(db, provider, isKept)
      const taken = db.prepare(`SELECT s.native_id, CAST(x.dedup_hash AS TEXT) AS hash FROM calls c CROSS JOIN calls x ON x.provider_id = c.provider_id
        AND x.dedup_hash = c.dedup_hash AND x.counted = 1 AND x.session_id <> c.session_id JOIN sessions s ON s.id = x.session_id WHERE c.session_id = ? AND c.counted = 1`).all(id)
      // A copy with a key of its own is found by what it says.
      const lists = new Map<string, (call: Row) => boolean>()
      if (copyOf || ofLedger) for (const { bytes, ...call } of each(db.prepare(`SELECT s.id, s.native_id, CAST(c.dedup_hash AS TEXT) AS hash, CAST(c.dedup_key AS BLOB) AS bytes, c.usage_record, ${COMPARED}
        ${ofLedger ? LISTED : 'FROM sessions s JOIN calls c ON c.session_id = s.id JOIN models m ON m.id = c.model_id WHERE s.provider_id = ?'} AND c.counted = 1`), provider)) {
        if (isKept(Number(call['id'])) || ofLedger && !newlyListed.has(String(call['hash']))) continue
        const row = { ...call, dedup_key: Buffer.from(bytes as Uint8Array).toString('utf8') }
        const session = String(call['native_id'])
        if (ofLedger && !lists.has(session)) lists.set(session, ofLedger(session))
        if (isCopy(row) || lists.get(session)?.(row)) taken.push(call)
      }
      for (const { hash } of taken) given.add(String(hash))
      return new Set(taken.map(row => String(row['native_id'])))
    },
    /** Marks the requests of a session that a kept one counts, and returns the session as it counts. `stored`: its
     * own row. What it already counts goes on counting. A scan of part of the history returns nothing for a session
     * with such requests: a complete pass stores it. */
    leaveOut(payload: Payload, parts: SessionPart[], stored: number | undefined): SessionPart[] | undefined {
      const listed = ofLedger ? payload.turns.flatMap(({ calls }) => calls.map(({ call }) => String(call['dedup_key'])).filter(key => key.startsWith(CLAUDE_LEDGER_KEY_PREFIX))) : []
      if (!waiting && !listed.length) return parts
      const own = new Set(stored === undefined ? [] : db.prepare('SELECT CAST(dedup_hash AS TEXT) AS hash FROM calls WHERE session_id = ? AND counted = 1')
        .all(stored).map(row => String(row['hash'])))
      for (const hash of listed.map(key => String(hashOf(key)))) if (!own.has(hash)) newlyListed.add(hash)
      if (!waiting) return parts
      const copied = new Set<string>()
      const isListed = ofLedger?.(parts[0]!.session.sessionId)
      for (const { calls } of payload.turns) for (const { call } of calls) {
        const key = String(call['dedup_key'])
        const hash = hashOf(key)
        if ((!own.has(String(hash)) || given.has(String(hash))) && (holders.all(provider, hash).some(row => isKept(Number(row['id']))) || isCopy(call) || isListed?.(call))) copied.add(key)
      }
      if (!copied.size) return parts
      return complete ? leaveOut(payload, parts, copied) : undefined
    },
  }
}

/** The turn as the parser returns it while the log of the copied requests is still there. */
function without(turn: ClassifiedTurn, copied: ReadonlySet<string>): ClassifiedTurn | undefined {
  const assistantCalls = turn.assistantCalls.filter(call => !copied.has(call.deduplicationKey))
  if (assistantCalls.length === turn.assistantCalls.length) return turn
  if (!assistantCalls.length) return undefined
  if (turn.category === 'background') return { ...turn, assistantCalls }
  const { subCategory: _first, ...rest } = turn
  return classifyTurn({ ...rest, assistantCalls })
}

/** Marks the copied requests in the rows about to be stored and takes them out of the turns' and the session's own
 * figures. Returns the session as it counts. */
function leaveOut(payload: Payload, parts: SessionPart[], copied: ReadonlySet<string>): SessionPart[] {
  let at = 0
  const times: number[] = []
  const counted = parts.flatMap(({ project, session }) => {
    const turns = session.turns.flatMap(turn => {
      const { turn: row, calls } = payload.turns[at++]!
      const left = without(turn, copied)
      for (const { call } of calls) {
        if (copied.has(String(call['dedup_key']))) call['counted'] = 0
        else times.push(Number(call['ts']))
      }
      if (left === turn) return [turn]
      if (!left) {
        Object.assign(row, { counted: 0, calls: 0, cost_usd: 0, retries: 0, has_edits: 0, one_shot: 0 })
        return []
      }
      const first = calls.find(({ call }) => call['counted'] !== 0)!.call
      const real = isBehavioralTurn(left)
      Object.assign(row, {
        category: left.category, sub_category: left.subCategory ?? null, counted: Number(real), retries: left.retries,
        has_edits: Number(left.hasEdits), one_shot: Number(real && left.hasEdits && left.retries === 0),
        calls: left.assistantCalls.length, cost_usd: left.assistantCalls.reduce((sum, call) => sum + call.costUSD, 0),
        ...(turn.timestamp ? {} : { ts: first['ts'], day: first['day'] }),
      })
      return [left]
    })
    if (!turns.length) return []
    const firstTimestamp = turns.flatMap(turn => turn.assistantCalls).reduce((min, call) => !min || call.timestamp < min ? call.timestamp : min, '')
    return [{ project, session: { ...session, turns, firstTimestamp: firstTimestamp || turns[0]!.timestamp } }]
  })
  if (times.length) {
    payload.session['first_ts'] = times.reduce((a, b) => Math.min(a, b))
    payload.session['last_ts'] = times.reduce((a, b) => Math.max(a, b))
  }
  return counted
}

/** A request is stored once per source. A kept row can name the very log the copy comes from, when the parser's
 * results listed that log first. It then goes back to the log of its own session. */
export function freeSource(db: DatabaseSync, source: number, hash: bigint, session: number): void {
  db.prepare(`UPDATE calls SET source_id = (SELECT s.source_id FROM sessions s WHERE s.id = calls.session_id)
    WHERE source_id = ? AND dedup_hash = ? AND session_id <> ? AND counted = 1`).run(source, hash, session)
}

// ── Another time zone ────────────────────────────────────────────────

const ZONE = 'kept:zone'

/** Puts the days of kept sessions right: of all of them after a change of the time zone, else of those in `newly`,
 * whose log may have gone before a complete pass saw the zone. Returns the sessions that changed. */
export function rezone(db: DatabaseSync, zone: string, newly: readonly number[]): number[] {
  const held = db.prepare('SELECT value FROM state WHERE key = ?').get(ZONE)?.['value']
  const sessions = held === zone ? newly : ids(db.prepare('SELECT id FROM sessions WHERE retained_since IS NOT NULL').all())
  if (!sessions.length) return []
  const changed = new Set<number>()
  for (const table of ['calls', 'turns']) {
    const rows = db.prepare(`SELECT id, ts, day FROM ${table} WHERE session_id = ? AND ts <> 0`)
    const set = db.prepare(`UPDATE ${table} SET day = ? WHERE id = ?`)
    for (const session of sessions) {
      for (const row of rows.all(session)) {
        const at = new Date(Number(row['ts']))
        const day = at.getFullYear() * 10000 + (at.getMonth() + 1) * 100 + at.getDate()
        if (day === row['day']) continue
        set.run(day, Number(row['id']))
        changed.add(session)
      }
    }
  }
  if (held !== zone) db.prepare('INSERT OR REPLACE INTO state(key, value) VALUES (?, ?)').run(ZONE, zone)
  return [...changed]
}

// ── Their place in the report lists ──────────────────────────────────

type Slice = Row & { session_id: number; project_position: number; position: number }
type Group = { name: string; path: string; tool: number; slices: Slice[]; carried?: boolean }

/** The parser's order is written to next_report_projects, next_report_slices and next_report_prs. This puts the
 * kept sessions the parser no longer returns in the place they had: after the session, and the project after the
 * project, that came before it in the last published order. `live`: the sessions of the parse. */
export function carryKept(db: DatabaseSync, live: ReadonlyMap<number, unknown>) {
  const missing = new Set(ids(db.prepare('SELECT id FROM sessions WHERE retained_since IS NOT NULL ORDER BY id').all()).filter(id => !live.has(id)))
  const count = { projects: 0, sessions: missing.size, turns: 0, calls: 0, copies: 0 }
  if (!missing.size) return count
  resizeSlices(db, missing)
  // Both parts are read from an index alone.
  count.copies = Number(db.prepare('SELECT (SELECT count(*) FROM calls) - (SELECT count(*) FROM calls WHERE counted = 1) AS n').get()!['n'])
  const turns = db.prepare('SELECT count(*) AS n FROM turns WHERE session_id = ?')
  const calls = db.prepare('SELECT count(*) AS n FROM calls WHERE session_id = ?')
  for (const id of missing) {
    count.turns += Number(turns.get(id)!['n'])
    count.calls += Number(calls.get(id)!['n'])
  }

  const tools = new Map(db.prepare('SELECT id, provider_id FROM sessions').all().map(row => [Number(row['id']), Number(row['provider_id'])]))
  const read = (prefix: string): Group[] => {
    const groups = new Map<number, Group>()
    for (const row of db.prepare(`SELECT position, name, path FROM ${prefix}report_projects ORDER BY position`).all()) {
      groups.set(Number(row['position']), { name: String(row['name']), path: String(row['path']), tool: 0, slices: [] })
    }
    for (const row of db.prepare(`SELECT *, '${prefix}' AS list FROM ${prefix}report_slices ORDER BY project_position, position`).all() as Slice[]) {
      const group = groups.get(row.project_position)!
      group.tool = tools.get(row.session_id)!
      group.slices.push(row)
    }
    return [...groups.values()]
  }
  const lists = read('next_')
  const published = read('')
  const same = (a: Group) => (b: Group): boolean => a.tool === b.tool && a.path === b.path && a.name === b.name
  // One folder can be two projects with two names. Another name is the same project only when it is a new one.
  const find = (group: Group): Group | undefined => lists.find(same(group)) ??
    (group.path ? lists.find(other => other.tool === group.tool && other.path === group.path && !published.some(same(other))) : undefined)

  let last: Group | undefined
  for (const old of published) {
    const kept = old.slices.filter(slice => missing.has(slice.session_id))
    let group = find(old)
    if (!group && kept.length) {
      group = { ...old, slices: [], carried: true }
      lists.splice(last ? lists.indexOf(last) + 1 : 0, 0, group)
    }
    if (!group) continue
    last = group
    if (!kept.length) continue
    const first = group.slices[0]
    const places = new Map(group.slices.map(slice => [slice.session_id, slice]))
    let before: Slice | undefined
    for (const slice of old.slices) {
      if (missing.has(slice.session_id)) group.slices.splice(before ? group.slices.indexOf(before) + 1 : 0, 0, slice)
      else if (!places.has(slice.session_id)) continue
      before = missing.has(slice.session_id) ? slice : places.get(slice.session_id)
    }
    // A project is named by its first session.
    if (group.slices[0] !== first) group.name = old.name
  }
  const placed = new Set(lists.flatMap(group => group.slices.map(slice => slice.session_id)))
  for (const id of missing) if (!placed.has(id)) for (const own of slicesOf(db, id, tools.get(id)!)) {
    const group = find(own)
    if (group) group.slices.push(...own.slices)
    else lists.push(own)
  }
  count.projects = lists.filter(group => group.carried).length

  const prs = new Map<string, Row[]>()
  for (const prefix of ['', 'next_']) for (const row of db.prepare(`SELECT * FROM ${prefix}report_prs`).all()) {
    const key = `${prefix}\0${row['project_position']}\0${row['position']}`
    const held = prs.get(key)
    if (held) held.push(row)
    else prs.set(key, [row])
  }
  db.exec('DELETE FROM next_report_prs; DELETE FROM next_report_slices; DELETE FROM next_report_projects')
  const columns = (table: string) => db.prepare(`SELECT name FROM pragma_table_info('${table}') ORDER BY cid`).all().map(row => String(row['name']))
  const put = (table: string) => {
    const names = columns(table)
    const insert = db.prepare(`INSERT INTO next_${table} (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`)
    return (row: Row) => insert.run(...names.map(name => (row[name] ?? null) as string | number | null))
  }
  const project = put('report_projects'), slice = put('report_slices'), pr = put('report_prs')
  for (const [i, group] of lists.entries()) {
    project({ position: i, name: group.name, path: group.path })
    for (const [j, row] of group.slices.entries()) {
      const place = { project_position: i, position: j }
      slice({ ...row, ...place })
      for (const link of prs.get(`${row['list']}\0${row.project_position}\0${row.position}`) ?? []) pr({ ...link, ...place })
    }
  }
  return count
}

/** The published rows of a kept session that went on in another log, with the turns it has now. */
function resizeSlices(db: DatabaseSync, missing: ReadonlySet<number>): void {
  const sizes = db.prepare('SELECT r.session_id AS id, sum(r.turn_count) AS n FROM report_slices r GROUP BY r.session_id').all()
  const turns = db.prepare('SELECT count(*) AS n FROM turns WHERE session_id = ?')
  const drop = db.prepare('DELETE FROM report_slices WHERE session_id = ?')
  const set = db.prepare('UPDATE report_slices SET first_ordinal = ?, turn_count = ? WHERE project_position = ? AND position = ?')
  for (const { id, n } of sizes) {
    if (!missing.has(Number(id)) || turns.get(Number(id))!['n'] === n) continue
    const parts = slicesOf(db, Number(id), 0).flatMap(group => group.slices)
    const old = db.prepare('SELECT project_position, position FROM report_slices WHERE session_id = ? ORDER BY first_ordinal').all(Number(id))
    // A part that was not there before has no place yet: the session is placed anew, as one kept before anything was published.
    if (parts.length !== old.length) drop.run(Number(id))
    else for (const [i, place] of old.entries()) set.run(Number(parts[i]!['first_ordinal']), Number(parts[i]!['turn_count']), Number(place['project_position']), Number(place['position']))
  }
}

/** The report rows of a session that was kept before anything was published. */
function slicesOf(db: DatabaseSync, id: number, tool: number): Group[] {
  const rows = db.prepare(`SELECT t.project_id, min(t.ordinal) AS first_ordinal, count(*) AS turn_count, p.name AS project_name, p.path AS project_path,
      coalesce(sl.name, p.name) AS name, s.account_id, f.kind, f.root_key, f.label, f.root_path
    FROM turns t JOIN sessions s ON s.id = t.session_id JOIN projects p ON p.id = t.project_id LEFT JOIN sources f ON f.id = s.source_id
    LEFT JOIN session_slices sl ON sl.session_id = t.session_id AND sl.record = t.record AND sl.project_id = t.project_id
    WHERE t.session_id = ? GROUP BY t.record, t.project_id ORDER BY first_ordinal`).all(id)
  const main = rows[0]
  return rows.map(row => ({
    name: String(row['project_name']), path: String(row['project_path']), tool, carried: true,
    slices: [{
      ...row, session_id: id, project_position: -1, position: -1,
      ...(rows.length > 1 ? { primary_project: main!['name'], primary_path: main!['project_path'], is_primary: Number(row === main) } : {}),
      ...(row['root_key'] ? { source_kind: row['kind'], source_key: row['root_key'], source_label: row['label'], source_path: row['root_path'] } : {}),
    }],
  }))
}
