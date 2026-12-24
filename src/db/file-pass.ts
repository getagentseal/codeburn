/** An update after logs of Claude or Codex grew or were begun: it reads the new lines, writes the sessions of those logs
 * and their place in the reports, and opens nothing else. Everything such a log can change in another session is looked up
 * in the database first. Where that is not certain FullScanRequired says why, nothing is written, and the full pass follows. */
import { basename, sep } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { endsInBackground, isBackgroundKey } from '../claude-background.js'
import { readCodexEntry, withCodexEntries, type CodexEntries } from '../codex-cache.js'
import { codexHomes, codexSessionName, readCodexSessionNames } from '../codex-session-index.js'
import {
  captureDbFacts, DB_SLICE, DB_TRANSCRIPT, hash64, setAsideSessions, tailPart, turnsOf, writeCodexResume, writeParsedProjects, type DbSlice,
} from '../db-writer.js'
import { holdsNoEntry } from '../fs-utils.js'
import { LIVE_WINDOW_SECONDS } from '../live-session-model.js'
import { normalizeAbsProjectPathKey, readLogsAlone, sessionsOfLog, subagentId } from '../parser.js'
import { codex, discoverSessionFile } from '../providers/codex.js'
import { getProvider } from '../providers/index.js'
import type { SessionSource } from '../providers/types.js'
import { fingerprintFile, openCacheFiles, StartNeeded, type CachedFile, type CacheIndexes, type FileFingerprint, type OpenCache } from '../session-cache.js'
import type { ProjectSummary, SessionSummary } from '../types.js'
import { writeTransaction } from './connection.js'
import { FullScanRequired } from './full-pass.js'
import type { Folders } from './folders.js'
import { NOT_SEEN } from './input-check.js'
import { gotLonger, saveFolders, saveStamps, wasMadeAnew, type Inputs, type ToolChange } from './inputs.js'
import { sharedNames } from './names.js'
import { codexNeighbours, insertSlice, makeRoom, neighbours, placesOf, type Place } from './new-logs.js'
import { storedTail, tailOf } from './tail.js'

type Tool = 'claude' | 'codex'
/** Whether single logs of a tool can be read, and not only all of them. */
export const readsAlone = (tool: string): tool is Tool => tool === 'claude' || tool === 'codex'
type Row = Record<string, string | number | null>

/** What was last read of the logs that changed in the last minute, and while there are any the index of the cache. */
export class RecentLogs {
  readonly indexes: CacheIndexes = new Map()
  private readonly logs = new Map<string, { at: number; file: CachedFile; codex?: CodexEntries[string] }>()

  take(tool: Tool, path: string) {
    return this.logs.get(`${tool}\0${path}`)
  }
  keep(tool: Tool, path: string, file: CachedFile, codex?: CodexEntries[string]) {
    this.logs.set(`${tool}\0${path}`, { at: performance.now(), file, codex })
  }
  drop(olderThanMs = 0) {
    for (const [key, { at }] of this.logs) if (performance.now() - at >= olderThanMs) this.logs.delete(key)
    if (!this.logs.size) this.indexes.clear()
  }
  get size() { return this.logs.size }
}

/** A session as it is stored. One that is new here has the number 0. */
type Stored = { id: number; nativeId: string; row: Row; slices: Row[]; rank?: number }
/** `places`: of the logs without a session, by path. `begun`: the new sessions of Codex, with the place of their first log. */
type Grown = { tool: Tool; provider: number; read: string[]; logs: string[]; places: Map<string, Place>; begun?: Map<string, number>; order?: Map<string, number>; sessions: Stored[] }

/** The logs of one tool that this pass looks at: what was last read of them, and what is read now. */
class ToolLogs {
  readonly entries: CodexEntries = {}
  /** The logs whose last reading was kept, not taken from the cache. */
  readonly heldBack = new Set<string>()
  /** The logs to read from their start, whatever was last read of them. */
  readonly fromStart = new Set<string>()
  /** The logs that have the size and time they had, but were changed. */
  readonly marked = new Set<string>()
  /** The logs whose earlier turns are asked for. */
  readonly whole = new Set<string>()
  private listed?: Promise<SessionSource[]>

  private constructor(
    readonly tool: Tool, private readonly opened: OpenCache, private readonly recent: RecentLogs | undefined, private readonly changed: ReadonlySet<string>,
    private readonly tailIn: ((path: string) => CachedFile | undefined) | undefined, private readonly holds: (path: string, id: string) => boolean,
    /** Whether a long log may be read from its last turn on. */
    readonly tails: boolean,
  ) {}

  static async open(db: DatabaseSync, tool: Tool, recent: RecentLogs | undefined, changed: ReadonlySet<string>, tails: boolean): Promise<ToolLogs> {
    const cache = await openCacheFiles(tool, recent?.indexes)
    if (!cache) throw new FullScanRequired(`${tool}: a cache of another version`)
    const provider = Number(db.prepare('SELECT id FROM providers WHERE name = ?').get(tool)?.['id'])
    const held = db.prepare('SELECT 1 FROM calls c JOIN sessions s ON s.id = c.session_id WHERE c.provider_id = ? AND c.dedup_hash = ? AND s.native_id = ? LIMIT 1')
    return new ToolLogs(tool, cache, recent, changed, tails && tool === 'claude' ? path => storedTail(db, provider, basename(path, '.jsonl'), path) : undefined,
      (path, id) => held.get(provider, hash64(id), basename(path, '.jsonl')) !== undefined, tails)
  }

  get cache() { return this.opened.cache }
  get files() { return this.cache.providers[this.tool]!.files }

  /** Takes in what was last read of these logs. One without an entry is read from its start. */
  async load(paths: readonly string[]): Promise<void> {
    const missing = paths.filter(path => !this.files[path] && !this.fromStart.has(path))
    for (const path of missing) {
      const tails = this.tailIn && !this.whole.has(path)
      const held = this.recent?.take(this.tool, path)
      const file = held && (tails || !held.file.start) ? held.file : tails ? this.tailIn!(path) : undefined
      if (file) { this.files[path] = file; this.heldBack.add(path) }
      if (file?.start) file.start.holds = id => !file.turns.some(turn => turn.calls.some(call => call.deduplicationKey === id)) && this.holds(path, id)
      if (held?.codex) this.entries[path] = held.codex
    }
    await this.opened.load(missing.filter(path => !this.files[path]))
    // Where the decoder of a rollout stood is asked only for one that is read on.
    if (this.tool === 'codex') for (const path of missing) if (!this.entries[path] && this.files[path] && this.changed.has(path)) {
      const entry = await readCodexEntry(path)
      if (entry) this.entries[path] = entry
    }
  }

  /** A log as it was when the cache was last saved. */
  cached(path: string): FileFingerprint | undefined { return this.opened.fingerprintOf(path) }

  /** Every folder of Claude, in the order a full pass reads them. */
  private async folders(): Promise<SessionSource[]> {
    return this.listed ??= getProvider(this.tool).then(async provider =>
      (await provider!.discoverSessions()).filter(({ sourceKind }) => sourceKind !== 'claude-desktop-ledger'))
  }

  /** The folders of Claude or the logs of Codex, in the order a full pass reads them. */
  async paths(): Promise<string[]> {
    return this.tool === 'codex' ? codex.logPaths() : (await this.folders()).map(({ path }) => path)
  }

  private async sourcesFor(paths: readonly string[]): Promise<SessionSource[]> {
    if (this.tool === 'claude') return (await this.folders()).filter(folder => paths.some(path => path.startsWith(folder.path + sep)))
    return Promise.all(paths.map(async path => {
      const project = this.entries[path]?.project ?? this.files[path]?.turns[0]?.calls[0]?.project
      return project !== undefined ? { provider: 'codex', path, project } : await discoverSessionFile(path) ?? raise('codex: a log that is not listed')
    }))
  }

  async read(paths: readonly string[]): Promise<ProjectSummary[]> {
    await this.load(paths)
    const sources = await this.sourcesFor(paths)
    const files = new Map(paths.map(path => [path, this.files[path]]))
    const before = new Map(paths.flatMap(path => this.files[path] ? [[path, { ...this.files[path].fingerprint }]] : []))
    // What was known of a log that may only have another time now. Of a rollout it does not say where its decoder stood.
    const knew = new Map(this.tool === 'claude' ? paths.flatMap(path => this.marked.has(path) && this.files[path] && !this.files[path].start ? [[path, said(this.files[path])]] : []) : [])
    const projects = await withCodexEntries(this.entries, () => readLogsAlone(this.tool, sources, paths, this.cache))
    // The rest of a long log as it was, to tell what the new lines changed.
    for (const path of paths) if (this.files[path]?.start) {
      const parts = (list: readonly ProjectSummary[]) => new Map(list.flatMap(({ sessions }) => sessions.filter(({ sessionId }) => sessionId === basename(path, '.jsonl')).map(session => [sliceOf(session)!.key, session])))
      const was = parts(await sessionsOfLog(sources, path, files.get(path)!))
      for (const [key, session] of parts(projects)) {
        const old = was.get(key)
        if (!old || old.projectSplit?.primary !== session.projectSplit?.primary) throw new StartNeeded('another folder has the most of it')
        tailPart(session)!.was = old
      }
    }
    for (const path of paths) {
      const file = this.files[path]
      if (file?.failed || file?.retryableFailures) raise(`${this.tool}: a log that could not be read`)
      // This pass leaves the cache as it is. A log that was cut and grows again would look there as if it had only grown.
      const was = before.get(path)
      if (file && was && sameLength(was, file.fingerprint) && knew.get(path) === said(file)) continue
      if (file && was && !(onlyGrew(was, file.fingerprint) && (!this.marked.has(path) || await this.saysTheSame(path, sources)))) raise(`${this.tool}: a log that was written anew`)
    }
    return projects
  }

  /** Whether what is known of a log is what it says from its start. */
  private async saysTheSame(path: string, sources: SessionSource[]): Promise<boolean> {
    const [file, entry] = [this.files[path]!, this.entries[path]]
    delete this.files[path]
    delete this.entries[path]
    await withCodexEntries(this.entries, () => readLogsAlone(this.tool, sources, [path], this.cache))
    const [now, read] = [this.files[path], this.entries[path]]
    this.files[path] = file
    if (entry) this.entries[path] = entry
    // The next line of a rollout is decoded from where the decoder stood, which can be another place although every call is as it was.
    const stood = (at?: CodexEntries[string]) => JSON.stringify([at?.resumeOffset, at?.resumeCallCount, at?.resumeState])
    return !!now && said(now) === said(file) && (entry?.resumeState === undefined || stood(read) === stood(entry))
  }
}

/** What is known of a log, in the same words however many readings it took: each names the folder and the branch it begins
 * with, and after that only another one. */
function said({ fingerprint: _, turns, ...rest }: CachedFile): string {
  let cwd: string | undefined
  let branch: string | undefined
  const known = Object.entries(rest).filter(([, value]) => value !== undefined).sort(([a], [b]) => a < b ? -1 : 1)
  return JSON.stringify([known, turns.map(({ calls, gitBranch, ...turn }) =>
    [turn, branch = gitBranch ?? branch, calls.map(({ cwd: folder, ...call }) => [call, cwd = folder ?? cwd])])])
}

const sliceOf = (session: SessionSummary) => (session as SessionSummary & { [DB_SLICE]?: DbSlice })[DB_SLICE]
const raise = (why: string): never => { throw new FullScanRequired(why) }
/** The same file with another time. The parser reads it from its start. */
const sameLength = (was: FileFingerprint, is: FileFingerprint) => was.dev === is.dev && was.ino === is.ino && is.sizeBytes === was.sizeBytes && is.mtimeMs !== was.mtimeMs
const onlyGrew = (was: FileFingerprint, is: FileFingerprint) => was.dev === is.dev && was.ino === is.ino && (is.sizeBytes > was.sizeBytes || is.sizeBytes === was.sizeBytes && is.mtimeMs === was.mtimeMs)

/** The log a file of Claude or Codex belongs to: itself, or for the note beside the log of a subagent that log. */
function logOf(tool: Tool, path: string): string {
  if (path.endsWith('.jsonl')) return path
  if (tool === 'claude' && AGENT_NOTE.test(path)) return path.replace(/\.meta\.json$/, '.jsonl')
  return raise(`${tool}: a file without sessions`)
}
const AGENT_NOTE = /[\\/]subagents[\\/].*agent-[^\\/]*\.meta\.json$/
/** As many logs whose marks changed are read from their start to see whether that is all. More are left to the pass over every log. */
const MARKED = 20
/** The log of the session whose folder a subagent's log is in. */
const parentLog = (path: string): string | undefined => /^(.*)[\\/]subagents[\\/]/.exec(path)?.[1]?.concat('.jsonl')

/** Codex names its sessions in a list beside its logs, and adds a line for every new one. */
const isNameList = (path: string) => basename(path) === 'session_index.jsonl'

/** The logs of the stored sessions that list gives another name now. */
async function renamedLogs(db: DatabaseSync, provider: number): Promise<string[]> {
  const names = await readCodexSessionNames(await codexHomes())
  return db.prepare(`SELECT s.native_id AS id, s.title, f.path FROM sessions s JOIN sources f ON f.id = s.source_id
    WHERE s.provider_id = ? AND s.retained_since IS NULL`).all(provider)
    .flatMap(({ id, title, path }) => (codexSessionName(names, String(id)) ?? title) === title ? [] : [String(path)])
}

/** The sessions the new and the grown logs belong to, and every log those sessions are read from. */
async function grownLogs(db: DatabaseSync, name: string, change: ToolChange, inputs: Inputs, open: (tool: Tool, changed: ReadonlySet<string>) => Promise<ToolLogs>): Promise<Grown> {
  if (!readsAlone(name)) throw new FullScanRequired(name)
  if (change.about || change.gone.length) throw new FullScanRequired(`${name}: other files than before`)
  if ([...change.added, ...change.changed].some(path => inputs.get(name)?.files.get(path)?.startsWith(NOT_SEEN))) throw new FullScanRequired(`${name}: a file that cannot be looked at`)
  const aside = setAsideSessions(db)
  const sourceOf = db.prepare('SELECT id, state, retain_while_present FROM sources WHERE provider_id = ? AND path = ?')
  const pathOf = db.prepare('SELECT path, state FROM sources WHERE id = ?')
  const named = db.prepare('SELECT * FROM sessions WHERE provider_id = ? AND native_id = ?')
  const byId = db.prepare('SELECT * FROM sessions WHERE id = ?')
  const sessionsOf = db.prepare('SELECT DISTINCT session_id AS id FROM calls WHERE source_id = ?')
  const sourcesOf = db.prepare('SELECT DISTINCT source_id AS id FROM calls WHERE session_id = ?')
  const copies = db.prepare('SELECT 1 FROM calls WHERE session_id = ? AND counted = 0 LIMIT 1')
  const ordered = db.prepare(`SELECT s.path, min(t.ordinal) AS first FROM calls c JOIN turns t ON t.id = c.turn_id JOIN sources s ON s.id = c.source_id
    WHERE c.session_id = ? GROUP BY c.source_id`)
  const background = db.prepare("SELECT 1 FROM calls WHERE session_id = ? AND CAST(dedup_key AS TEXT) LIKE 'claude-background:%' LIMIT 1")
  const started = db.prepare('SELECT 1 FROM agent_spawn_links WHERE parent_session_id = ? AND agent_id = ?')
  // The last turn of the log is the last one of a folder.
  const lastBackground = db.prepare(`SELECT 1 FROM report_slices r JOIN turns t ON t.session_id = r.session_id AND t.ordinal = r.first_ordinal + r.turn_count - 1
    JOIN calls c ON c.turn_id = t.id WHERE r.session_id = ? AND CAST(c.dedup_key AS TEXT) LIKE 'claude-background:%' LIMIT 1`)
  // Which of them that is no row tells, but a log whose tail is kept ends in a turn of its own: one with Background is not kept (noteLogStart).
  const keptTail = db.prepare('SELECT 1 FROM sessions s JOIN log_tails l ON l.session_id = s.id JOIN state k ON k.key = ? || s.native_id WHERE s.id = ? AND l.digest = k.value')
  // A part of a session as the reports list it.
  const slices = db.prepare(`SELECT r.*, j.name AS list_name, j.path AS list_path, t.record, t.project_id, l.folder_key, l.own, f.file_rank
    FROM report_slices r JOIN report_projects j ON j.position = r.project_position JOIN turns t ON t.session_id = r.session_id AND t.ordinal = r.first_ordinal
    JOIN session_slices l ON l.session_id = r.session_id AND l.record = t.record AND l.project_id = t.project_id
    JOIN session_records f ON f.session_id = r.session_id AND f.record = t.record WHERE r.session_id = ? ORDER BY r.first_ordinal`)
  const provider = Number(db.prepare('SELECT id FROM providers WHERE name = ?').get(name)?.['id'])
  const added = new Set(change.added.filter(path => logOf(name, path) === path))
  const lists = name === 'codex' ? change.changed.filter(isNameList) : []
  if (!lists.every(path => gotLonger(db, inputs, name, path))) throw new FullScanRequired('codex: a list of names written anew')
  const read = [...new Set([...change.added, ...change.changed].filter(path => !lists.includes(path)).map(path => logOf(name, path)))]
  const queue = [...read, ...lists.length ? await renamedLogs(db, provider) : []]
  const known = await open(name, new Set(read))
  // A program that makes copies, or one that marks what it looked at, changes a log and not what is in it.
  for (const path of change.changed) if (wasMadeAnew(db, inputs, name, path)) {
    known.marked.add(path)
    known.whole.add(path)
  }
  if (known.marked.size > MARKED) raise(`${name}: a log that was written anew`)
  // Until the log of a subagent is there, what it used counts as Background of its parent, or no Background is told at
  // all if the parent names it. What one adds counts so too while nothing in the parent's log follows the total
  // Background is told from.
  if (name === 'claude') for (const path of read) {
    const parent = parentLog(path)
    const id = parent && Number(named.get(provider, basename(parent, '.jsonl'))?.['id'] ?? 0)
    // One that was empty until now is as good as new.
    const begun = added.has(path) || !sourceOf.get(provider, path)
    const counts = () => begun ? background.get(id!) ?? started.get(id!, subagentId(path)) : lastBackground.get(id!) && !keptTail.get('session:claude\0', id!)
    // The second try can be for one that holds a message of its session (ownsItsMessages). Whose it is takes both logs.
    if (id && (!known.tails || counts())) {
      queue.push(parent)
      known.whole.add(parent)
    }
    // One whose messages all belong to another log has no rows, and gets some with its Background.
    if (parent && !id && added.has(path) && !read.includes(parent) && inputs.get('claude')?.files.has(parent)) raise('claude: a subagent of a session without rows')
  }
  const asked = new Set(queue)
  const logs = new Set<string>()
  const sessions = new Map<number, Stored>()
  // New logs of a Codex session that is stored.
  const joined = new Map<string, number>()
  // Logs without a session in the database, and which new session of Codex is in each.
  const without: string[] = []
  const begun = new Map<string, string>()
  for (const path of queue) {
    if (logs.has(path)) continue
    logs.add(path)
    const source = sourceOf.get(provider, path)
    if (source && (source['state'] !== 'live' || source['retain_while_present'])) throw new FullScanRequired(`${name}: a log that is not read`)
    let rows = name === 'claude' ? [named.get(provider, basename(path, '.jsonl'))].filter(row => row !== undefined)
      : source ? sessionsOf.all(Number(source['id'])).map(({ id }) => byId.get(Number(id))!) : []
    if (name === 'codex' && !rows.length) {
      // A thread that helps another one is part of its session.
      const ids = new Set((await known.read([path])).flatMap(project => project.sessions.map(session => session.sessionId)))
      if (ids.size > 1) throw new FullScanRequired('codex: logs that share several sessions')
      for (const id of ids) {
        const row = named.get(provider, id)
        if (row) { rows = [row]; joined.set(path, Number(row['id'])) }
        else if (aside.has(`codex\0${id}`)) throw new FullScanRequired('codex: a session set aside')
        else begun.set(path, id)
      }
    }
    if (!rows.length) {
      if (aside.has(`${name}\0${basename(path, '.jsonl')}`)) throw new FullScanRequired(`${name}: a session set aside`)
      without.push(path)
    } else if (added.has(path) && name === 'claude') throw new FullScanRequired('claude: a session in several logs')
    for (const row of rows) {
      const id = Number(row['id'])
      if (sessions.has(id)) continue
      if (row['retained_since'] !== null) throw new FullScanRequired(`${name}: a session kept without its log`)
      if (aside.has(`${name}\0${row['native_id']}`)) throw new FullScanRequired(`${name}: a session set aside`)
      if (copies.get(id)) throw new FullScanRequired(`${name}: a session with copied messages`)
      sessions.set(id, { id, nativeId: String(row['native_id']), row: row as Row, slices: slices.all(id) as Row[] })
      for (const { id: other } of sourcesOf.all(id)) {
        const log = pathOf.get(Number(other))!
        if (log['state'] !== 'live') throw new FullScanRequired(`${name}: a session with a log that is not read`)
        if (!logs.has(String(log['path']))) queue.push(String(log['path']))
      }
    }
  }
  // The first log by place names the session and owns what two of them hold. Claude alone has such rules.
  if (name === 'claude' && [...logs].some(path => !asked.has(path))) throw new FullScanRequired('claude: a session in several logs')
  if (name === 'claude') {
    // One that lost a log and goes on in another has its place among the read ones, and only a full pass knows it.
    const logsNow = inputs.get('claude')?.files
    if (without.length && db.prepare('SELECT f.path FROM sessions s JOIN sources f ON f.id = s.source_id WHERE s.provider_id = ? AND s.retained_since IS NOT NULL')
      .all(provider).some(({ path }) => logsNow?.has(String(path)))) throw new FullScanRequired('claude: a session kept beside its log')
    const places = without.length ? await placesOf(db, provider, await known.paths(), new Set(without), added) : new Map<string, Place>()
    await forgetBackground(known, [...logs], inputs)
    return { tool: name, provider, read, logs: [...logs], places, sessions: [...sessions.values()] }
  }
  // The parts of a session follow each other in the order its logs are listed.
  const at = new Map<string, number[]>()
  for (const id of sessions.keys()) for (const { path, first } of ordered.all(id)) at.set(String(path), [...at.get(String(path)) ?? [], id, Number(first)])
  if ([...at.values()].some(({ length }) => length > 2) && logs.size > 1) throw new FullScanRequired('codex: logs that share several sessions')
  const listed = [...logs].every(path => at.has(path)) ? undefined : new Map((await known.paths()).map((path, i) => [path, i]))
  const order = [...logs].sort((a, b) => {
    if (listed) return (listed.get(a) ?? raise('codex: a log that is not listed')) - (listed.get(b) ?? raise('codex: a log that is not listed'))
    const [x, y] = [at.get(a)!, at.get(b)!]
    return x[0]! - y[0]! || x[1]! - y[1]!
  })
  // A session has the place of its first log.
  for (const [path, id] of joined) if (!order.slice(0, order.indexOf(path)).some(log => at.get(log)?.[0] === id)) throw new FullScanRequired('codex: a log before the others of its session')
  const firsts = new Map<string, number>()
  for (const path of order) if (begun.has(path) && !firsts.has(begun.get(path)!)) firsts.set(begun.get(path)!, listed!.get(path)!)
  // The log of the thread itself can be there without an answer, and it says where the session is listed.
  for (const id of firsts.keys()) if (![...begun].some(([path, session]) => session === id && basename(path).replace(/\.zst$/, '').endsWith(`-${id}.jsonl`))) throw new FullScanRequired('codex: a thread that helps one without rows')
  return { tool: name, provider, read, logs: order, places: new Map(), begun: firsts, order: listed, sessions: [...sessions.values()] }
}

/** What was last read of a log with Background calls can be from before the log of a subagent was there, or before that one
 * went on. Then it is read from its start. The reader sees the subagents of this pass itself. */
async function forgetBackground(known: ToolLogs, logs: readonly string[], inputs: Inputs): Promise<void> {
  await known.load(logs)
  for (const path of logs) {
    const calls = known.files[path]?.turns.map(turn => turn.calls.map(call => call.deduplicationKey))
    if (!calls?.some(keys => keys.some(isBackgroundKey)) || known.heldBack.has(path)) continue
    const folder = path.slice(0, -'.jsonl'.length) + sep
    const agents = [...inputs.get('claude')?.files.keys() ?? []].filter(file => file.startsWith(folder) && file.endsWith('.jsonl'))
    const last = endsInBackground(calls)
    for (const agent of agents) {
      const was = known.cached(agent)
      const is = was && last ? await fingerprintFile(agent) : was
      if (was && is && was.ino === is.ino && was.sizeBytes === is.sizeBytes && was.mtimeMs === is.mtimeMs) continue
      // One that cannot be read says nothing, and without it none would be found again.
      if (holdsNoEntry(agent)) continue
      delete known.files[path]
      known.fromStart.add(path)
      break
    }
  }
}

type Part = { stored: Row; session: SessionSummary; project: ProjectSummary }
/** `before`: the session a new one follows in its project. */
type Fresh = { stored: Stored; parts: Part[]; before?: { id: number; ordinal: number } }

/** The parts of each session with the names and places a full pass gives them. A part in a folder the session was not in
 * before can bring a new project, or name one, so it is not placed here. */
function place(db: DatabaseSync, grown: Grown, projects: readonly ProjectSummary[]): Fresh[] {
  const { tool } = grown
  const shared = sharedNames(db)
  const found = new Map<string, Array<{ project: ProjectSummary; session: SessionSummary; slice?: DbSlice }>>()
  for (const project of projects) for (const session of project.sessions) {
    const slice = sliceOf(session)
    const parts = found.get(session.sessionId) ?? []
    parts.push({ project, session, slice })
    found.set(session.sessionId, parts)
  }
  const began = [...found].filter(([id]) => !grown.sessions.some(({ nativeId }) => nativeId === id)).map(([id, parts]): Fresh => {
    if (tool === 'codex') {
      const rank = grown.begun?.get(id)
      if (rank === undefined) throw new FullScanRequired('codex: another set of sessions in a log')
      if (parts.length > 1) throw new FullScanRequired('codex: a new session in two folders')
      const { project, session } = parts[0]!
      const { project: folder, before } = codexNeighbours(db, grown.provider, session, rank, grown.order!)
      return { stored: { id: 0, nativeId: id, row: {}, slices: [], rank }, before, parts: [{ stored: {}, session, project: { ...project, ...shared.get(folder)!.names, sessions: [session] } }] }
    }
    const place = [...grown.places.values()].find(({ path }) => basename(path, '.jsonl') === id)
    if (!place) throw new FullScanRequired(`${tool}: another set of sessions in a log`)
    const { project, session, slice } = parts[0]!
    if (parts.length > 1 || !slice) throw new FullScanRequired(`${tool}: a new session in two folders`)
    const { name, project: folder, before } = neighbours(db, grown.provider, slice.key, place.at)
    if (!slice.own) session.project = name
    slice.rank = place.rank
    return { stored: { id: 0, nativeId: id, row: {}, slices: [], rank: place.rank }, before, parts: [{ stored: {}, session, project: { ...project, ...shared.get(folder)!.names, sessions: [session] } }] }
  })
  return began.concat(grown.sessions.map(stored => {
    const parts = found.get(stored.nativeId)
    if (parts?.length !== stored.slices.length) throw new FullScanRequired(`${tool}: a session in another folder`)
    const primary = parts.find(({ session }) => session.projectSplit?.primary)
    let primaryRow: Row | undefined
    const placed = stored.slices.map((row): Part => {
      const part = parts.find(({ project, slice }) => tool === 'claude' ? slice?.key === row['folder_key'] : project.project === row['list_name'] && project.projectPath === row['list_path'])
      if (!part) throw new FullScanRequired(`${tool}: a session in another folder`)
      const { session, slice } = part
      if (slice) {
        if (Number(slice.own) !== row['own'] || slice.own && session.project !== row['name']) throw new FullScanRequired(`${tool}: a session in another folder`)
        slice.rank = row['file_rank'] === null ? undefined : Number(row['file_rank'])
      }
      session.project = String(row['name'])
      if (part === primary) primaryRow = row
      return { stored: row, session, project: { ...part.project, ...shared.get(Number(row['project_id']))!.names, sessions: [session] } }
    })
    if (new Set(placed.map(({ session }) => session)).size !== parts.length || !!primary !== !!primaryRow) throw new FullScanRequired(`${tool}: a session in another folder`)
    if (primaryRow) for (const { session } of placed) {
      const own = placed.find(part => part.stored === primaryRow)!
      session.projectSplit = { ...session.projectSplit!, primaryProject: own.session.project, primaryProjectPath: String(primaryRow['list_path']) }
    }
    return { stored, parts: placed }
  }))
}

/** A message belongs to one log. One that is new here and stored elsewhere, or no longer here and perhaps a copy
 * elsewhere, is for the pass that sees every log. */
function ownsItsMessages(db: DatabaseSync, { tool, provider, logs }: Grown, { stored, parts }: Fresh, tails: boolean): void {
  const tokens = (...counts: unknown[]) => counts.map(Number).join()
  const columns = 'CAST(c.dedup_hash AS TEXT) AS hash, c.input_tokens, c.output_tokens, c.cache_read_tokens, c.cache_write_tokens'
  // Of a log that was read from its last turn on, the calls of the turns before are not among those that were read.
  const fromTail = parts.flatMap(({ stored: row, session }): Array<[number, number]> => {
    const tail = tailPart(session)
    return tail ? [[Number(row['first_ordinal']) + tail.before, Number(row['first_ordinal']) + Number(row['turn_count'])]] : []
  })
  const ofTurns = db.prepare(`SELECT ${columns} FROM turns t JOIN calls c ON c.turn_id = t.id WHERE t.session_id = ? AND t.ordinal >= ? AND t.ordinal < ?`)
  const lost = new Map((fromTail.length ? fromTail.flatMap(([from, to]) => ofTurns.all(stored.id, from, to)) : db.prepare(`SELECT ${columns} FROM calls c WHERE c.session_id = ?`).all(stored.id))
    .map(row => [String(row['hash']), tokens(row['input_tokens'], row['output_tokens'], row['cache_read_tokens'], row['cache_write_tokens'])]))
  const others = tool === 'claude' ? [provider] : db.prepare('SELECT id FROM providers').all().map(row => Number(row['id']))
  const holder = db.prepare('SELECT session_id FROM calls WHERE provider_id = ? AND dedup_hash = ?')
  // The desktop app lists its requests by their tokens alone, and one that is a message here is left out. Another set of
  // tokens can be one of those stored, or no longer be the one it was.
  const listed = tool !== 'claude' ? [] : db.prepare("SELECT id FROM sources WHERE provider_id = ? AND kind = 'claude-desktop-ledger'").all(provider).map(row => Number(row['id']))
  const request = db.prepare('SELECT 1 FROM calls WHERE source_id = ? AND input_tokens = ? AND output_tokens = ? AND cache_read_tokens = ? AND cache_write_tokens = ? LIMIT 1')
  const times = new Map<string, number>()
  for (const { session } of parts) for (const turn of session.turns) for (const { deduplicationKey: key, usage } of turn.assistantCalls) {
    const same = times.get(key) ?? 0
    times.set(key, same + 1)
    const hash = hash64(same ? `${key}\0${same}` : key)
    const was = lost.get(String(hash))
    const is = [usage.inputTokens, usage.outputTokens, usage.cacheReadInputTokens, usage.cacheCreationInputTokens] as const
    if (listed.length && was !== tokens(...is) && (was !== undefined || listed.some(id => request.get(id, ...is)))) throw new FullScanRequired('claude: a message beside the usage list of the desktop app')
    if (lost.delete(String(hash))) continue
    const holders = others.flatMap(id => holder.all(id, hash).map(row => Number(row['session_id'])))
    if (fromTail.length && holders.includes(stored.id)) throw new StartNeeded('a message of an earlier turn')
    // A fork of a session begins with the message that started it.
    const parent = tails && holders.length && tool === 'claude' && parentLog(logs.find(path => basename(path, '.jsonl') === stored.nativeId) ?? '')
    if (parent && holders.every(id => db.prepare('SELECT 1 FROM sessions WHERE id = ? AND native_id = ?').get(id, basename(parent, '.jsonl')))) throw new StartNeeded('a message of the session that started it')
    if (holders.length) throw new FullScanRequired(`${tool}: a message another log holds`)
  }
  if (lost.size) throw new FullScanRequired(`${tool}: a log without a message it had`)
}

/** The report rows of the sessions. A session that was there keeps its place, a new one is put in. */
function indexSlices(db: DatabaseSync, provider: number, sessions: readonly Fresh[]): void {
  const account = db.prepare('SELECT id FROM accounts WHERE provider_id = ? AND account_key = ?')
  const put = db.prepare(`UPDATE report_slices SET first_ordinal = :first, turn_count = :turns, primary_project = :project, primary_path = :path, is_primary = :own, account_id = :account
    WHERE project_position = :list AND position = :at AND (first_ordinal, turn_count, primary_project, primary_path, is_primary, account_id) IS NOT (:first, :turns, :project, :path, :own, :account)`)
  const links = db.prepare('SELECT spawn_key, ordinal, url FROM report_prs WHERE project_position = ? AND position = ? ORDER BY spawn_key, ordinal')
  const drop = db.prepare('DELETE FROM report_prs WHERE project_position = ? AND position = ?')
  const add = db.prepare('INSERT INTO report_prs(project_position, position, spawn_key, ordinal, url) VALUES (?, ?, ?, ?, ?)')
  // Two that follow the same session: the later one first.
  for (const { stored: { nativeId }, before, parts } of [...sessions].sort((a, b) => (b.stored.rank ?? 0) - (a.stored.rank ?? 0))) {
    let first = 0
    for (const { stored, session } of parts) {
      const { projectSplit: split, identity } = session
      const at = before ? insertSlice(db, before, idOf(db, provider, nativeId), session, identity ? Number(account.get(provider, identity.hash)!['id']) : null)
        : [Number(stored['project_position']), Number(stored['position'])] as const
      put.run({ list: at[0], at: at[1], first, turns: turnsOf(session), project: split?.primaryProject ?? null, path: split?.primaryProjectPath ?? null,
        own: split ? Number(split.primary) : null, account: identity ? Number(account.get(provider, identity.hash)!['id']) : null })
      first += turnsOf(session)
      const transcript = (session as SessionSummary & { [DB_TRANSCRIPT]?: string[] })[DB_TRANSCRIPT] ?? []
      const rows = [['', transcript] as const, ...Object.entries(session.spawnPrSets ?? {})]
        .flatMap(([spawn, urls]): Array<[string, number, string | null]> => urls.length ? urls.map((url, n) => [spawn, n, url]) : spawn ? [[spawn, 0, null]] : [])
      const text = (list: unknown[][]) => JSON.stringify(list.map(row => JSON.stringify(row)).sort())
      if (text(rows) === text(links.all(...at).map(row => [row['spawn_key'], row['ordinal'], row['url']]))) continue
      drop.run(...at)
      for (const row of rows) add.run(...at, ...row)
    }
  }
}

const idOf = (db: DatabaseSync, provider: number, nativeId: string) => Number(db.prepare('SELECT id FROM sessions WHERE provider_id = ? AND native_id = ?').get(provider, nativeId)!['id'])

/** What a pass added. */
export type LogUpdate = { logs: number; sessions: number; turns: number; calls: number; folders?: Folders }

/** Reads and writes the logs that grew, inside the publication of the caller, who makes the update complete.
 * `folders`: as they were last seen, or undefined while a change of one waits for the full pass. `tails`: whether a long
 * log may be read from its last turn on, StartNeeded says when that was not enough. */
export async function updateGrownLogs(db: DatabaseSync, tools: ReadonlyMap<string, ToolChange>, inputs: Inputs, folders: Folders | undefined, recent: RecentLogs | undefined, tails: boolean): Promise<LogUpdate> {
  return captureDbFacts(async () => {
    const open = new Map<string, ToolLogs>()
    const reads: Array<Grown & { fresh: Fresh[] }> = []
    for (const [name, change] of tools) {
      const grown = await grownLogs(db, name, change, inputs, async (tool, changed) => {
        open.set(tool, await ToolLogs.open(db, tool, recent, changed, tails))
        return open.get(tool)!
      })
      const projects = await open.get(name)!.read(grown.logs)
      const fresh = place(db, grown, projects)
      for (const session of fresh) ownsItsMessages(db, grown, session, tails)
      reads.push({ ...grown, fresh })
    }
    const size = db.prepare('SELECT (SELECT count(*) FROM turns WHERE session_id = :id) AS turns, (SELECT count(*) FROM calls WHERE session_id = :id AND counted = 1) AS calls')
    const sizes = (ids: number[]) => ids.map(id => size.get({ id })!).reduce<{ turns: number; calls: number }>((sum, row) =>
      ({ turns: sum.turns + Number(row['turns']), calls: sum.calls + Number(row['calls']) }), { turns: 0, calls: 0 })
    const before = sizes(reads.flatMap(({ sessions }) => sessions.map(({ id }) => id)))
    await writeParsedProjects(reads.flatMap(({ fresh }) => fresh.flatMap(({ parts }) => parts.map(({ project }) => project))), {
      alone: true, allTime: false, walked: [], failed: [], discovered: [],
      sections: Object.fromEntries(reads.map(({ tool }) => [tool, open.get(tool)!.cache.providers[tool]!])),
    }, true)
    for (const { tool, read } of reads) if (tool === 'codex') {
      const { entries } = open.get(tool)!
      await writeCodexResume(Object.fromEntries(read.flatMap(path => entries[path] ? [[path, entries[path]]] : [])), true)
    }
    const created: number[] = []
    writeTransaction(db, () => {
      // The places as they were read come first, a new session moves those behind it.
      for (const { provider, fresh } of reads) indexSlices(db, provider, fresh.filter(({ stored }) => stored.id))
      for (const { provider, fresh, places } of reads) {
        const ids = fresh.filter(({ stored }) => !stored.id).map(({ stored }) => idOf(db, provider, stored.nativeId))
        makeRoom(db, provider, places.values(), ids)
        indexSlices(db, provider, fresh.filter(({ stored }) => !stored.id))
        created.push(...ids)
      }
      saveStamps(db, inputs, tools)
      if (folders) folders = saveFolders(db, folders)
    })
    // A parent read again because a subagent went on is held as it is now, or its next line would go on from an older sum.
    for (const { tool, read, logs } of reads) for (const path of tool === 'claude' ? logs : read) {
      const { files, entries } = open.get(tool)!
      if (files[path]) recent?.keep(tool, path, tailOf(files[path]), entries[path])
    }
    const after = sizes([...created, ...reads.flatMap(({ fresh }) => fresh.flatMap(({ stored }) => stored.id || []))])
    return { logs: reads.reduce((n, { read }) => n + read.length, 0), sessions: created.length, turns: after.turns - before.turns, calls: after.calls - before.calls, folders }
  })
}

/** The Claude logs written to inside the window of the running sessions, by the times the stamps hold. */
export function liveLogs(inputs: Inputs): string[] {
  const since = Date.now() - LIVE_WINDOW_SECONDS * 1000
  return [...inputs.get('claude')?.files ?? []].flatMap(([path, stamp]) => path.endsWith('.jsonl') && Number(stamp.slice(0, stamp.indexOf(':'))) / 1e6 >= since ? [path] : [])
}
