import { noteReadThoughKept, savedDaysFromRows } from './day-pass.js'
import { liveLogs, readsAlone, updateGrownLogs, type LogUpdate, type RecentLogs } from './file-pass.js'
import { isFilled, noteFill } from './first-fill.js'
import { FullScanRequired, roomy, type FullPassResult } from './full-pass.js'
import { captureIdentities, indexIdentities, type IdentityLog } from './identity.js'
import { indexReportOrigins } from './origins.js'
import { indexBranchOrigins } from './branch-origins.js'
import { captureLive, indexLive, indexLiveRows, liveInputs, type LiveSnapshot } from './live.js'
import { carryKept, KEPT_BY_WRITER } from './kept.js'
import type { SessionSource } from '../providers/types.js'
import { createHash, randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { writeTransaction, database, openReadDatabase, withPublication } from './connection.js'
import type { Rebuild } from './counts.js'
import { noteFolders, type Folders } from './folders.js'
import { NOT_SEEN } from './input-check.js'
import { allMadeAnew, changedFacts, changedInputs, foldersOf, historyFile, historyOf, saveFacts, saveHistory, saveInputs, sha, storedInputs, type Inputs, type ToolChange } from './inputs.js'
import { logFolders } from './log-folders.js'
import { readAhead } from './read-ahead.js'
import { fillStore, loadStoreNames, storeReady } from './store.js'
import { scanInputs } from './watch.js'
import { indexHistory } from './history.js'
import { DAILY_CACHE_VERSION, currentTzKey, toDateString, type DailyCache } from '../daily-cache.js'
import { clearPendingDays, CORRECTIONS_READ, DB_PROJECT, DB_TRANSCRIPT, type DbProject, inFolderOrder, pendingDays, SET_ASIDE_RETRY_MS, setAsideSessions, syncDailyHistory } from '../db-writer.js'
import { refreshDbSessions, summarizeProject, type Piece } from '../parser.js'
import { repairTokenCounts } from './token-repair.js'
import { getDailyCacheConfigHash, hydrateDailyCacheFromNormalizedProjects } from '../usage-aggregator.js'
import { getPricingContentKey, getProxyPathsConfigHash, modelPriceKey } from '../models.js'
import { forgetGitOrigins, getProjectLinksConfigHash } from '../git-origin.js'
import { normalizePricingModel } from '../providers/antigravity.js'
import { getVercelGatewayApiKey } from '../providers/vercel-gateway.js'
import { inferSessionProvider } from '../session-output.js'
import { CACHE_VERSION, PROVIDER_PARSE_VERSIONS, StartNeeded } from '../session-cache.js'
import { observeClaudeIdentities } from '../claude-identity.js'
import { localDateKey } from '../serve.js'
import type { ProjectSummary, SessionSummary } from '../types.js'

/** What the answers in the database were made under. Of the price list only the
 * models it holds count, so a new list with the same prices for them leaves it ready. */
export function snapshotKey(db: DatabaseSync): string {
  return settingsKey(storedPrices(db))
}

function storedPrices(db: DatabaseSync): string {
  const models = new Set<string>()
  for (const { name, display_name } of db.prepare('SELECT name, display_name FROM models').all()) {
    models.add(String(name)).add(String(display_name ?? name))
    // Antigravity's calls are priced by this id.
    models.add(normalizePricingModel(String(name)))
  }
  return modelPriceKey(models)
}

/** The settings by the name `codeburn doctor` has for a change of one. */
function settingsBy(prices: string): Record<Rebuild, unknown[]> {
  return {
    version: [CACHE_VERSION, PROVIDER_PARSE_VERSIONS, CORRECTIONS_READ, DAILY_CACHE_VERSION],
    zone: [currentTzKey()],
    price: [prices],
    settings: [getDailyCacheConfigHash(), getProxyPathsConfigHash(), getProjectLinksConfigHash()],
  }
}

function settingsKey(prices: string): string {
  const { version, zone, price, settings } = settingsBy(prices)
  const [daily, ...others] = settings
  return createHash('sha256')
    .update(
      JSON.stringify([
        ...version, ...zone, daily, ...price, ...others,
        // A prior local publication cannot answer a newly enabled gateway.
        ...(getVercelGatewayApiKey() ? ['network:vercel-gateway'] : []),
      ]),
    )
    .digest('hex')
}

const settingsMarks = (db: DatabaseSync) => Object.entries(settingsBy(storedPrices(db))).map(([name, value]) => [name as Rebuild, sha(value)] as const)

/** Which of the settings the database was made under are other ones now. Empty also when it was made before they were noted one by one. */
export function changedSettings(db: DatabaseSync): Rebuild[] {
  const text = db.prepare("SELECT value FROM state WHERE key = 'snapshot:under'").get()?.['value']
  const before = text === undefined ? undefined : JSON.parse(String(text)) as Record<string, string>
  return before ? settingsMarks(db).filter(([name, mark]) => before[name] !== mark).map(([name]) => name) : []
}

function dataVersion(db: DatabaseSync) {
  return db.prepare('PRAGMA data_version').get()!.data_version
}

// Materialize the exact order after project merging and session splitting.
// Do not duplicate the calls or the text the reader already persisted.
function indexProjects(db: DatabaseSync, projects: ProjectSummary[]) {
  // Stage display order independently of live row IDs. Reconcile parents
  // before children so replacements which cascade through a changed group
  // are repaired from the same complete parse in this transaction.
  const indexes = [
    ['report_projects', 'position'],
    ['report_slices', 'project_position,position'],
    ['report_prs', 'project_position,position,spawn_key,ordinal'],
  ] as const
  for (const [table] of indexes) db.exec(`CREATE TEMP TABLE next_${table} AS SELECT * FROM ${table} WHERE 0`)
  const insertProject = db.prepare('INSERT INTO next_report_projects VALUES (?,?,?)')
  const insertPr = db.prepare('INSERT INTO next_report_prs VALUES (?,?,?,?,?)')
  const insertSlice = db.prepare('INSERT INTO next_report_slices VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
  const lookup = db.prepare(`SELECT s.id, s.provider_id FROM sessions s JOIN providers p ON p.id=s.provider_id
    WHERE p.name=? AND s.native_id=?`)
  const account = db.prepare(`INSERT INTO accounts(provider_id,account_key,label,plan) VALUES (?,?,?,?)
    ON CONFLICT(provider_id,account_key) DO UPDATE SET label=excluded.label,plan=excluded.plan RETURNING id`)
  const offsets = new Map<number, number>()
  const partsOf = new Map<string, SessionSummary[]>()
  for (const { sessions } of projects) for (const session of sessions) {
    const key = `${inferSessionProvider(session)}\0${session.sessionId}`
    const parts = partsOf.get(key)
    if (parts) parts.push(session)
    else partsOf.set(key, [session])
  }
  // Where the turns of each part begin, as the writer stores them.
  const firsts = new Map<SessionSummary, number>()
  for (const parts of partsOf.values()) inFolderOrder(parts, part => part).reduce((first, part) => { firsts.set(part, first); return first + part.turns.length }, 0)
  const positions = new Map<number, number>()
  let turns = 0
  let calls = 0
  for (const [i, project] of projects.entries()) {
    for (const session of project.sessions) {
      const group = (session as typeof session & { [DB_PROJECT]?: DbProject })[DB_PROJECT]
      const position = group?.position ?? i
      const j = positions.get(position) ?? 0
      if (!j) insertProject.run(position, group?.name ?? project.project, group?.path ?? project.projectPath)
      positions.set(position, j + 1)
      const row = lookup.get(inferSessionProvider(session), session.sessionId)
      if (!row) throw new Error('Session missing after database refresh')
      const id = Number(row.id)
      const { projectSplit: split, identity, source } = session
      const accountId = identity
        ? account.get(row.provider_id, identity.hash, identity.label, identity.plan ?? null)!.id
        : null
      insertSlice.run(
        position,
        j,
        id,
        firsts.get(session)!,
        session.turns.length,
        session.project,
        split?.primaryProject ?? null,
        split?.primaryProjectPath ?? null,
        split ? Number(split.primary) : null,
        accountId,
        session.agentId ?? null,
        source?.kind ?? null,
        source?.id ?? null,
        source?.label ?? null,
        source?.path ?? null,
      )
      const transcript = (session as typeof session & { [DB_TRANSCRIPT]?: string[] })[DB_TRANSCRIPT]
      transcript?.forEach((url, n) => insertPr.run(position, j, '', n, url))
      for (const [spawn, urls] of Object.entries(session.spawnPrSets ?? {})) {
        if (!urls.length) insertPr.run(position, j, spawn, 0, null)
        urls.forEach((url, n) => insertPr.run(position, j, spawn, n, url))
      }
      offsets.set(id, (offsets.get(id) ?? 0) + session.turns.length)
      turns += session.turns.length
      for (const turn of session.turns) calls += turn.assistantCalls.length
    }
  }
  const kept = carryKept(db, offsets)
  for (const [table, count] of [
    ['sessions', offsets.size + kept.sessions],
    ['turns', turns + kept.turns],
    ['calls', calls + kept.calls],
  ] as const) {
    if (db.prepare(`SELECT count(*) AS n FROM ${table}`).get()!.n !== count) {
      throw new Error(`Incomplete database refresh: ${table} count differs from the parser`)
    }
  }
  for (const [table, keys] of indexes) {
    db.exec(`
      DELETE FROM ${table} WHERE (${keys}) IN (
        SELECT ${keys} FROM ${table} EXCEPT SELECT ${keys} FROM next_${table}
      );
      INSERT OR REPLACE INTO ${table}
        SELECT * FROM next_${table} EXCEPT SELECT * FROM ${table};
      DROP TABLE next_${table};
    `)
  }
  return { projects: projects.length + kept.projects, sessions: offsets.size + kept.sessions, turns: turns + kept.turns, calls: calls + kept.calls - kept.copies }
}

type Counts = ReturnType<typeof indexProjects> & { days: number }

function lastCounts(db: DatabaseSync): Counts {
  return JSON.parse(String(db.prepare("SELECT value FROM state WHERE key = 'snapshot:counts'").get()!.value)) as Counts
}

/** Counts of the last update, and what it left out. */
function lastResult(db: DatabaseSync) {
  return { ...lastCounts(db), asOf: String(db.prepare("SELECT value FROM state WHERE key = 'snapshot:asOf'").get()!.value), ...leftOut(db) }
}

function assertUnchanged(db: DatabaseSync, version: unknown, settings: string): void {
  if (dataVersion(db) !== version || settingsKey(getPricingContentKey()) !== settings)
    throw new Error('Concurrent change during refresh. Retry.')
}

/** Marks what the open transaction wrote as a complete update. `day`: the saved history was brought up to date by a pass
 * that began on this local day. A pass that leaves the history alone leaves the day too. `piece`: of a first fill, and not the last. */
function certify(db: DatabaseSync, counts: Counts, day?: string, piece?: { from: Date; since?: number; at: Date; left: number }): string {
  const asOf = new Date().toISOString()
  const set = db.prepare('INSERT OR REPLACE INTO state(key,value) VALUES (?,?)')
  // A repeat refresh can finish in the same millisecond. Never use a wall
  // clock alone to decide whether a remembered answer still belongs here.
  set.run('snapshot:generation', randomUUID())
  set.run('snapshot:asOf', asOf)
  noteFill(db, piece && { ...piece, ready: snapshotKey(db) })
  set.run('snapshot:under', JSON.stringify(Object.fromEntries(settingsMarks(db))))
  set.run('snapshot:folders', logFolders())
  if (day) set.run('snapshot:day', day)
  if (piece) return asOf
  set.run('snapshot:ready', snapshotKey(db))
  set.run('snapshot:counts', JSON.stringify(counts))
  return asOf
}

/** Named only when something was left out, so a clean refresh reports what it always did. */
function leftOut(db: DatabaseSync) {
  const setAside = setAsideSessions(db).size
  const unread = Number(db.prepare("SELECT count(*) AS n FROM sources WHERE state='failed'").get()!.n)
  return { ...(setAside ? { setAside } : {}), ...(unread ? { unreadFiles: unread } : {}) }
}

const SETTINGS = 'settings, prices, parser version or an unfinished write'
/** The sums the fast reports read were made by another version of their code. */
const STORED_SUMS = 'stored sums'

/** After a pass that could not read something for now, such as a store another program holds: a worker looks again soon. */
function putOff(db: DatabaseSync) {
  return db.prepare("SELECT 1 FROM state WHERE key >= 'input-tool:' AND key < 'input-tool;' AND value = ?").get(NOT_SEEN) ? { waitMs: 1000 } : {}
}

/** What has changed since the last published update. `why` names what is not in a file of a tool: only a pass
 * over everything can take that in. Without a reason and without a change the database is as the logs are. */
function changesSince(
  db: DatabaseSync, config: string | undefined, inputs: Inputs | undefined, stored?: Inputs, known?: Folders,
): { why: string[]; tools: Map<string, ToolChange>; folders?: Folders } {
  const none = new Map<string, ToolChange>()
  const state = db.prepare('SELECT value FROM state WHERE key = ?')
  if (state.get('snapshot:counts') === undefined) return { why: ['first update'], tools: none }
  if (state.get('snapshot:ready')?.value !== snapshotKey(db)) return { why: [SETTINGS], tools: none }
  if (!inputs) return { why: ['a folder could not be listed'], tools: none }
  const { why, folders } = changedFacts(db, config, known)
  const now = Date.now()
  // Not the time of the last update: one that ran over midnight has read nothing of what came after it began, and its
  // history can end the day before.
  if (state.get('snapshot:day')?.value !== localDateKey()) why.push('a new day')
  if (pendingDays(db).size) why.push('days to rebuild')
  if (!storeReady(db)) why.push(STORED_SUMS)
  if ([...setAsideSessions(db).values()].some(note => now - note.at >= SET_ASIDE_RETRY_MS)) why.push('a session to try again')
  if (db.prepare("SELECT 1 FROM sources WHERE state = 'failed' AND failed_at <= ? LIMIT 1").get(now - SET_ASIDE_RETRY_MS)) why.push('a file to try again')
  return { why, tools: changedInputs(stored ?? storedInputs(db), inputs), folders }
}

/** The writer leaves out a session whose values no table accepts. The session
 * list and the report index after it must describe the same sessions the database
 * holds, across passes that reuse an earlier parse. Saved day history follows
 * its own rule, the one a deleted log follows: a settled day keeps the spend
 * it already recorded. Without such a session the list is returned as is. */
function withoutSetAside(db: DatabaseSync, projects: ProjectSummary[]): ProjectSummary[] {
  const aside = setAsideSessions(db)
  return aside.size ? without(projects, s => aside.has(`${inferSessionProvider(s)}\0${s.sessionId}`)) : projects
}

function without(projects: ProjectSummary[], left: (session: SessionSummary) => boolean): ProjectSummary[] {
  return projects.flatMap(project => {
    const sessions = project.sessions.filter(session => !left(session))
    if (sessions.length === project.sessions.length) return [project]
    return sessions.length ? [{ ...project, ...summarizeProject(project.project, project.projectPath, sessions, project.subagentAnchors) }] : []
  })
}

/** The session list without the sessions the writer keeps although the parse returns something of them. Their
 * stored rows are what counts, and carryKept puts those in the place they had. */
function withoutKept(db: DatabaseSync, projects: ProjectSummary[]): ProjectSummary[] {
  const kept = new Map(db.prepare(`SELECT p.name, s.native_id, s.id FROM sessions s JOIN providers p ON p.id = s.provider_id
    WHERE s.retained_since IS NOT NULL AND ${KEPT_BY_WRITER}`).all().map(row => [`${row['name']}\0${row['native_id']}`, Number(row['id'])]))
  const read = new Set<number>()
  const left = kept.size ? without(projects, session => {
    const id = kept.get(`${inferSessionProvider(session)}\0${session.sessionId}`)
    if (id !== undefined) read.add(id)
    return id !== undefined
  }) : projects
  noteReadThoughKept(db, [...read])
  return left
}

/** Asked over a connection that cannot write, so an update with nothing to do takes no write lock. */
function sinceLastUpdate(
  config: string | undefined, inputs: Inputs | undefined, stored?: Inputs, known?: Folders,
): ReturnType<typeof changesSince> & { result?: ReturnType<typeof lastResult> } {
  let db: DatabaseSync
  try { db = openReadDatabase() } catch { return { why: ['first update'], tools: new Map() } }
  try {
    db.exec('BEGIN')
    const since = changesSince(db, config, inputs, stored, known)
    return since.why.length || since.tools.size ? since : { ...since, result: lastResult(db) }
  } finally { db.close() }
}

/** What the rows of the database can answer when no log says more than they do. */
const IN_THE_ROWS = new Set(['a new day', 'days to rebuild', 'history', STORED_SUMS])

/** What a worker takes in when the next pass over every log is due (`fullPass`), as it does the change of a tool whose logs
 * are not read alone. A setting is not among them: until it is taken in, no report comes from the database. It waits only
 * when the last full pass was for the same reason. */
const PLACES = ['folders', 'repositories']
const CAN_WAIT = new Set([...PLACES, 'a folder could not be listed', 'a session to try again', 'a file to try again'])

/** What two processes can see in different ways although nothing changed, because each keeps something from its start: the time
 * zone, and whatever else a later version remembers. */
const OF_A_PROCESS = new Set([SETTINGS, 'config', ...PLACES])

/** The disk is full, the file is held by another program or may not be written. A pass over every log needs more of the same. */
function cannotWrite(error: unknown): boolean {
  const { errcode, code } = error as { errcode?: number; code?: string }
  return errcode !== undefined ? [5, 6, 8, 10, 13, 14].includes(errcode & 0xff) : ['ENOSPC', 'EDQUOT', 'EROFS'].includes(code ?? '')
}

/** The worker sees a change that the process it starts for a pass over every log does not see. Neither would ever be done. */
export class OutOfStepError extends Error {}

/** What is read of the tools while the full pass waits, and the tools that need it after that. */
function readMeanwhile(tools: ReadonlyMap<string, ToolChange>): { alone: Map<string, ToolChange>; rest: string[] } {
  const alone = new Map<string, ToolChange>()
  const rest: string[] = []
  for (const [tool, change] of tools) {
    const all = readsAlone(tool) && !change.about && !change.gone.length
    if (!all) rest.push(tool)
    // With new folders or logs that are gone, the logs it had before go on.
    if (all) alone.set(tool, change)
    else if (readsAlone(tool) && change.changed.length) alone.set(tool, { added: [], changed: change.changed, gone: [], about: false })
  }
  return { alone, rest }
}

/** Reads the logs that grew and nothing else, and makes the saved days from the rows if one of them is not as it was. */
async function updateFromRows(
  db: DatabaseSync, tools: ReadonlyMap<string, ToolChange>, inputs: Inputs, folders: Folders | undefined, began: Date, recent: RecentLogs | undefined, days: boolean,
  tails: boolean, unchanged: () => void,
): Promise<LogUpdate> {
  const live = await liveInputs(db, liveLogs(inputs))
  const grown = tools.size ? await updateGrownLogs(db, tools, inputs, folders, recent, tails) : { logs: 0, sessions: 0, turns: 0, calls: 0, folders }
  const pending = pendingDays(db)
  // The saved days end before this one, and a day that is not saved needs no other session.
  const open = Number(String(db.prepare("SELECT value FROM state WHERE key = 'snapshot:day'").get()?.['value'] ?? '').replaceAll('-', ''))
  if (!open) throw new FullScanRequired('no day of the last pass over every log')
  const saved = days || [...pending].some(day => day < open)
  // Where every folder belongs is stored with the saved days, so these wait too while the pass that takes in a moved one is not due.
  if (saved && !folders) throw new FullScanRequired('a saved day after a folder or repository moved')
  const before = historyFile()
  const cache = saved ? await savedDaysFromRows(db, pending) : undefined
  const history = historyOf(before)
  if (cache) await syncDailyHistory(cache, `daily-cache.v${DAILY_CACHE_VERSION}`)
  const names = storeReady(db) ? undefined : await loadStoreNames(db)
  writeTransaction(db, () => {
    unchanged()
    if (names) fillStore(db, names)
    if (cache) {
      indexHistory(db, cache)
      indexReportOrigins(db)
      saveHistory(db, history)
    }
    indexLiveRows(db, live)
    clearPendingDays(db)
    const counts = lastCounts(db)
    certify(db, {
      ...counts, sessions: counts.sessions + grown.sessions, turns: counts.turns + grown.turns, calls: counts.calls + grown.calls, ...(cache ? { days: cache.days.length } : {}),
    }, cache && localDateKey(began))
  })
  return grown
}

let refreshing = false

/** What the resident worker keeps from one update to the next. */
export type WorkerBaseline = {
  recent?: RecentLogs
  /** Does the full pass in another process. */
  elsewhere?: () => Promise<FullPassResult>
  /** How often in a row that process found nothing changed where this one did. */
  apart?: number
  /** The stamps its last update left in the database, while no other process has written to it. */
  stored?: { db: DatabaseSync; version: unknown; inputs: Inputs }
  /** The folders as it saw them last. Undefined when they have to be looked at: at the start, after a full pass and once a minute. */
  folders?: Folders
  /** Its last full pass, and the moment (performance.now) before which a change that can wait starts no other. */
  fullPass?: { why: readonly string[]; next: number }
}

/** Ingestion is explicit. Never infer completeness from a report's date range.
 * A second process can write during parsing. data_version detects that race
 * before publishing, and BEGIN IMMEDIATE closes the check-to-publish gap.
 */
export async function refreshUsageDatabase(config?: string, worker?: WorkerBaseline, seen?: Inputs, piece?: Piece) {
  if (refreshing) throw new Error('Database refresh already in progress')
  // Gateway usage is a date-bounded remote report. An unbounded local scan
  // would otherwise publish zero rows as a complete account history.
  if (getVercelGatewayApiKey()) throw new Error('Vercel AI Gateway requires the original reader for current usage')
  refreshing = true
  const began = new Date()
  noteFolders(true)
  try {
    // Before anything is read, so that a later write to a file is a change for the next update.
    await observeClaudeIdentities().catch(() => {})
    const ahead = readAhead(began)
    const inputs = seen ?? await scanInputs().catch(() => undefined)
    // Asked before the comparison, so that what another process writes from here on is noticed.
    let version = worker && dataVersion(database())
    const held = worker?.stored
    if (worker) worker.stored = undefined
    // A command reads each repository once. In a process that stays, that would be the remote of its first update for
    // ever, and after a full pass elsewhere saw another one, every change would ask for a full pass again.
    if (worker && !worker.folders) forgetGitOrigins()
    const { why, tools, folders, result: same } = sinceLastUpdate(config, inputs, held && held.db === database() && held.version === version ? held.inputs : undefined, worker?.folders)
    const places = why.some(reason => PLACES.includes(reason)) ? undefined : folders
    if (worker) worker.folders = places
    const remember = () => { if (worker && inputs) worker.stored = { db: database(), version, inputs } }
    if (same) {
      if (worker) worker.apart = 0
      remember()
      return { ...same, pass: 'none' as const }
    }
    const db = database()
    version ??= dataVersion(db)
    // A pass can bring models the database does not hold yet, so what it was made under is the whole list.
    const settings = settingsKey(getPricingContentKey())
    const waitMs = Math.ceil(Math.max(0, (worker?.fullPass?.next ?? 0) - performance.now()))
    const { alone, rest } = waitMs ? readMeanwhile(tools) : { alone: tools, rest: [] }
    // What waits stays a change, because nothing of it is stored as known. A pass that makes the saved days stores where every
    // folder belongs, so it does not go ahead of one that moved.
    let later = waitMs ? why.filter(reason => CAN_WAIT.has(reason) || worker?.fullPass?.why.includes(reason)).concat(rest) : []
    if (!places && why.some(reason => IN_THE_ROWS.has(reason))) later = []
    const now = why.filter(reason => !later.includes(reason))
    const waiting = () => ({ ...lastResult(db), pass: 'none' as const, waitMs, why: [...why, ...rest] })
    if (later.length && !now.length && !(inputs && alone.size)) return waiting()
    if (inputs && now.every(reason => IN_THE_ROWS.has(reason))) try {
      if (now.length) await ahead
      const update = (tails: boolean) => withPublication(db, () => updateFromRows(db, alone, inputs, places, began, worker?.recent, now.length > 0, tails, () => assertUnchanged(db, version, settings)))
      const { logs, folders: seen } = await update(true).catch(error => {
        if (error instanceof StartNeeded) return update(false)
        throw error
      })
      if (worker) worker.folders = seen
      if (later.length) return { ...lastResult(db), pass: 'files' as const, logs, waitMs, why: [...why, ...rest] }
      remember()
      return { ...lastResult(db), pass: 'files' as const, logs, ...(why.length ? { why } : {}) }
    } catch (error) {
      if (cannotWrite(error)) throw error
      // Nothing of it was written. The full pass finds out for itself whether the fault is in the logs.
      const said = error instanceof Error ? error.message : String(error)
      why.push(said)
      // A log that was cut does not wait: once it is as long again, it looks to the parser as if it had only grown.
      if (waitMs && (!said.endsWith('written anew') || worker?.fullPass?.why.includes(said))) {
        worker?.recent?.drop()
        return waiting()
      }
    }
    // They were read beside other logs than the full pass sees.
    worker?.recent?.drop()
    if (worker?.elsewhere) {
      worker.folders = undefined
      const pass = await worker.elsewhere()
      // Once can be a folder that was gone for a moment.
      worker.apart = pass === 'none' && why.some(reason => OF_A_PROCESS.has(reason)) ? (worker.apart ?? 0) + 1 : 0
      if (worker.apart > (why.includes(SETTINGS) ? 0 : 1)) throw new OutOfStepError(`The worker sees another state than a new process does: ${why.join(', ')}`)
      return { ...lastResult(db), ...putOff(db), pass: 'all' as const, why: [...why, ...tools.keys()] }
    }
    // Importing an existing daily cache into an empty database is not a
    // correction to every historical day. Preserve the reader's sealed
    // days on that pass. Subsequent scans have persisted session digests
    // to distinguish real corrections from rediscovery after a restart.
    const published = isFilled(db)
    // Which project a session belongs to is stored for the folders as they are now. One that changes while the logs are read
    // is a change for the next update.
    const known = folders ?? foldersOf(db)
    let sources: SessionSource[] = []
    let noted = inputs
    // A pass over everything writes into indexes in no order. With the 2 MB SQLite keeps of the file it would fetch the same pages
    // again and again, and a first fill, which writes 1 GB, would with 64 MB.
    db.exec(`PRAGMA cache_size = ${!published && roomy() ? -1048576 : -65536}`)
    let left = 0
    let projects = await refreshDbSessions('all', (found, again, later) => {
      sources = found
      left = later
      // Nothing has to change for these to be read, so what is noted of them is a change for the next update.
      for (const name of again) if (noted?.has(name)) noted = new Map(noted).set(name, { ...noted.get(name)!, about: NOT_SEEN })
    }, inputs && allMadeAnew(storedInputs(db), inputs), piece)
    const part = left && piece?.from ? { from: piece.from, since: piece.since, at: began, left } : undefined
    // Every day the writer reopened and no publish has taken yet, from this pass or an earlier one.
    const changedDays = pendingDays(db)
    // The writer stored each call with its token counts repaired. The day history and the report index read the same calls.
    projects = withoutSetAside(db, repairTokenCounts(projects))
    const before = historyFile()
    const cache = await hydrateDailyCacheFromNormalizedProjects(projects, true, published ? changedDays : undefined, part && toDateString(part.from))
    const history = historyOf(before)
    if (!cache.complete || cache.pendingRederive?.length) throw new Error('Daily history is incomplete')
    await syncDailyHistory(cache, `daily-cache.v${DAILY_CACHE_VERSION}`)
    const identities = await captureIdentities()
    const result = publishSnapshot(db, projects, cache, version, settings, await captureLive(sources), identities, { config, inputs: noted, began, folders: known, history, piece: part })
    return { ...result, ...leftOut(db), ...putOff(db), ...(left && { left }), pass: 'all' as const, why: [...why, ...tools.keys()] }
  } finally {
    refreshing = false
    noteFolders(false)
  }
}

export function publishSnapshot(
  db: DatabaseSync,
  projects: ProjectSummary[],
  cache: DailyCache,
  version = dataVersion(db),
  settings = settingsKey(getPricingContentKey()),
  live?: LiveSnapshot,
  identities?: IdentityLog | null,
  read?: { config?: string; inputs?: Inputs; began?: Date; folders?: Folders; history?: string; piece?: Parameters<typeof certify>[3] },
) {
  return writeTransaction(db, () => {
    assertUnchanged(db, version, settings)
    const first = !isFilled(db)
    projects = withoutKept(db, projects)
    const counts = indexProjects(db, projects)
    indexBranchOrigins(db, projects)
    indexHistory(db, cache)
    indexReportOrigins(db)
    indexLive(db, live)
    indexIdentities(db, identities ?? null)
    // SQLite holds every later write to the references as it comes (`foreign_keys` in connection.ts). The check reads the whole file.
    if (first && db.prepare('PRAGMA foreign_key_check').get()) throw new Error('Database referential integrity check failed')
    const result = { ...counts, days: cache.days.length }
    const asOf = certify(db, result, localDateKey(read?.began), read?.piece)
    if (read?.inputs) saveInputs(db, read.inputs)
    if (read) saveFacts(db, read.config, read.folders, read.history ?? historyFile())
    // The history this step publishes was rebuilt for every day that was waiting. A first publish is the
    // exception: it takes the saved history as it stands and reopens no day, so the list is dropped unused.
    clearPendingDays(db)
    return { ...result, asOf }
  })
}
