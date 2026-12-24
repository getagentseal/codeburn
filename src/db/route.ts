// The way of a request of the resident server to the usage database. It answers only when it is certain to say what the logs say now.
// Everything else goes on to the reader of the logs, which is asked as if nothing had been tried.
import { existsSync } from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'
import type { Command } from 'commander'
import { readConfig } from '../config.js'
import { getCurrency } from '../currency.js'
import { toDateString } from '../daily-cache.js'
import { allProviderNames } from '../providers/index.js'
import { getVercelGatewayApiKey } from '../providers/vercel-gateway.js'
import { localDateKey, readServeOption, runCaptured } from '../serve.js'
import { parseContributionPart } from '../session-contributions.js'
import { isSqliteAvailable } from '../sqlite.js'
import { readersOf } from '../tools.js'
import type { DateRange } from '../types.js'
import { openReadDatabase } from './connection.js'
import { withUsageSnapshot, type UsageSnapshot } from './context.js'
import { openFast, type FastReaders } from './fast/index.js'
import { wholeDays } from './fast/models.js'
import { fillOf } from './first-fill.js'
import { databasePath } from './home.js'
import { historyFile, sha } from './inputs.js'
import { logFolders } from './log-folders.js'
import { onNetworkDrive } from './network-drive.js'
import { NewerOwnerError } from './owner.js'
import { snapshotKey } from './refresh.js'
import { PLACES, readWorkerNote, type WorkerNote } from './route-note.js'
import type { RouteReason } from './route-reasons.js'
import type { Made } from './sample.js'
import { storeReady } from './store.js'
import { databaseOff, workerGivenUp } from './switch.js'

/** Where an answer comes from. `reason` only when the logs answer a question the database takes. `part`: older days are still being read. */
export type Route = { source: 'database'; output: string; asOf: string; made: Made; part?: true } | { source: 'logs'; reason?: RouteReason }

/** Two looks of the worker (one every five seconds). A server that hears nothing for longer cannot say that nothing changed. A line of Claude
 * or Codex is read on its own, so it is never later than this. */
const LATE_MS = 10_000
/** While the system tells nobody of changes. The worker then looks at least once a minute, sooner than the reader of the logs, who keeps what
 * he read for five. The answer names the time of that look. */
const DEAF_LATE_MS = 75_000
const READ_ALONE = ['claude', 'codex']
/** Every other tool comes with a pass over all logs, and the next one waits ten minutes at most (`fullPassPause`). A tool that writes all day
 * would keep each question about all tools from the database otherwise, for good. The answer names the time its change waits since. */
const OTHERS_LATE_MS = 12 * 60_000
/** Readers do not wait for the writer. Whoever holds the whole file may hold it for good. */
const WAIT_MS = 200

class StepAside extends Error {
  constructor(readonly reason: RouteReason) { super(reason) }
}

/** What `sessions` can be asked that the stored sums do not answer. The transcript of a session is only in its log. */
const OTHER_SESSIONS = /^--(id|why|by-pr|by-work-unit|identity|route|billing)(=|$)/

/** Overview, Models, Models by task and by agent, Audit, Compare, Plans, Spend, the compare of two periods and the sessions list. */
const TAKEN: Record<string, readonly string[]> = {
  models: ['json'], audit: ['json'], compare: ['json', 'cohort-json'], status: ['json', 'menubar-json'], spend: ['flow-json', 'branch-json'],
  'compare-periods': ['json', 'sessions'], sessions: ['json'],
}

/** Whether the database is asked at all. */
export function takes(args: string[]): boolean {
  const format = readServeOption(args, '--format') ?? ''
  if (!Object.hasOwn(TAKEN, args[0]!) || !TAKEN[args[0]!]!.includes(format)) return false
  if (args[0] === 'sessions') return !args.some(arg => OTHER_SESSIONS.test(arg))
  // Overview as long as it asks for this machine without findings.
  return format !== 'menubar-json'
    || args.includes('--no-optimize') && readServeOption(args, '--scope') !== 'combined' && !readServeOption(args, '--claude-config-source')
}

/** A time up to which the database surely holds every change of the asked tools, and whether a folder moved since. */
function heard(note: WorkerNote | undefined, tools: readonly string[] | undefined): { asOf: number; moved: boolean } {
  const now = Date.now()
  // It runs, and its first update is not done.
  if (note?.looked === 0) throw new StepAside('updating')
  const late = note?.deaf ? DEAF_LATE_MS : LATE_MS
  if (!note || now - note.looked > late || note.looked - now > LATE_MS) throw new StepAside('stopped')
  const names = allProviderNames()
  // What is not the name of a tool concerns all of them: a setting, new prices, a new day.
  if (Object.keys(note.waiting).some(name => !PLACES.includes(name) && !names.includes(name))) throw new StepAside('updating')
  let asOf = note.looked
  for (const [name, since] of Object.entries(note.waiting)) {
    if (PLACES.includes(name) || tools && !tools.includes(name)) continue
    // A time to come was told before the clock was set back, and says nothing of how long it is.
    if (now - since > (READ_ALONE.includes(name) ? late : OTHERS_LATE_MS) || since - now > late) throw new StepAside('waiting')
    asOf = Math.min(asOf, since)
  }
  // A line is heard of after it was written: the system takes a moment to tell, seconds on a busy machine, and then the worker looks at the
  // files. The answer must not name a time after a line it lacks.
  return { asOf: asOf - LATE_MS, moved: PLACES.some(name => name in note.waiting) }
}

/** `firstLook`: done when the worker has looked at the logs for the first time since this process started. Most of the first answer is
 * waiting for the disk, so it is made meanwhile, from what the database holds. `inPieces`: also answer from a first fill that goes on,
 * about the days it has read. */
export async function askDatabase(build: () => Command, args: string[], firstLook?: Promise<void>, inPieces = false): Promise<Route> {
  if (!takes(args)) return asksPage(args) ? await askPage(build, args).catch(() => undefined) ?? { source: 'logs' } : { source: 'logs' }
  try {
    const config = await readConfig()
    if (databaseOff(config)) throw new StepAside('off')
    const text = JSON.stringify(config)
    if (firstLook) {
      const ahead = readServeOption(args, '--part') ? undefined : await answer(build, args, text, false, true).catch(() => undefined)
      await firstLook
      const asOf = ahead && await stillHolds(ahead.made, args, text).catch(() => undefined)
      if (asOf) return { ...ahead, asOf }
    }
    return await answer(build, args, text, inPieces)
  } catch (error) {
    return { source: 'logs', reason: error instanceof StepAside ? error.reason : 'fault' }
  }
}

/** The page of one session (`src/db/session-page.ts`). Whether the worker has just looked does not matter: a log that is another than the
 * one the database read is read itself. Only the settings and prices have to be those of now. */
const asksPage = (args: string[]) => args[0] === 'sessions' && args.includes('--why') && (args.includes('--by-prompt') || args.some(arg => /^--(prompt|pr-work|stored)(=|$)/.test(arg)))

async function askPage(build: () => Command, args: string[]): Promise<Route | undefined> {
  const config = await readConfig()
  if (databaseOff(config) || !isSqliteAvailable() || getVercelGatewayApiKey() || onNetworkDrive(databasePath()) || !existsSync(databasePath())) return undefined
  const db = openReadDatabase(undefined, WAIT_MS)
  const never = (): never => { throw new StepAside('question') }
  const snapshot: UsageSnapshot = {
    projects: never, identityLog: never, live: never, history: never, origin: never, branchOrigin: never, agentDescription: never, corrections: never,
    async page(id, question) {
      if (state('snapshot:ready') !== snapshotKey(db) || !storeReady(db)) return undefined
      return (await import('./session-page.js')).sessionPage(db, id, question)
    },
  }
  const state = (key: string) => db.prepare('SELECT value FROM state WHERE key = ?').get(key)?.['value']
  try {
    db.exec('BEGIN')
    const text = JSON.stringify(config)
    if (state('snapshot:folders') !== logFolders() || state('input-fact:config') !== sha(text)) return undefined
    const { code, output } = await withUsageSnapshot(snapshot, () => runCaptured(build, args, () => {}))
    if (code !== 0 || !output) return undefined
    return { source: 'database', output, asOf: new Date().toISOString(), made: { generation: String(state('snapshot:generation')), ready: String(state('snapshot:ready')), config: sha(text), day: localDateKey(), rate: getCurrency().rate } }
  } finally {
    snapshot.closed = true
    db.close()
  }
}

/** The parts of one report are asked one after the other and shown together. All are read from the state of the database the first one
 * found, as old as the first says. The next part must come soon, and more reports than these are not asked at the same time. */
const HOLD_MS = 10_000
const HOLD_REPORTS = 3
const held = new Map<string, { db: DatabaseSync; asOf: number; moved: boolean; timer: NodeJS.Timeout }>()

function takeHeld(report: string) {
  const found = held.get(report)
  held.delete(report)
  clearTimeout(found?.timer)
  return found
}

function hold(report: string, db: DatabaseSync, asOf: number, moved: boolean): void {
  const letGo = (key: string) => takeHeld(key)?.db.close()
  letGo(report)
  for (const oldest of [...held.keys()].slice(0, held.size + 1 - HOLD_REPORTS)) letGo(oldest)
  held.set(report, { db, asOf, moved, timer: setTimeout(() => letGo(report), HOLD_MS).unref() })
}

/** Whether the database was brought up to date on this day, under these settings. */
function checkState(state: (key: string) => unknown, args: string[], config: string): void {
  if (state('snapshot:day') !== localDateKey() || state('input-fact:config') !== sha(config)) throw new StepAside('updating')
  // The month and the compare of two periods are made of saved days, too. Another command can have written those although no log changed.
  if (['status', 'compare-periods'].includes(args[0]!) && state('input-fact:history') !== historyFile()) throw new StepAside('updating')
}

/** The time up to which an answer made before the worker looked is right, or undefined when it has to be made again. */
async function stillHolds(made: Made, args: string[], config: string): Promise<string | undefined> {
  if (JSON.stringify(await readConfig()) !== config) return undefined
  // The note comes first. An update that ends after it gives the database a new generation.
  const { asOf, moved } = heard(readWorkerNote(), toolsOf(args))
  if (moved) return undefined
  const db = openReadDatabase(undefined, WAIT_MS)
  try {
    const state = (key: string) => db.prepare('SELECT value FROM state WHERE key = ?').get(key)?.['value']
    checkState(state, args, config)
    return made.day === localDateKey() && String(state('snapshot:generation')) === made.generation && String(state('snapshot:ready')) === made.ready ? new Date(asOf).toISOString() : undefined
  } finally { db.close() }
}

/** `ahead`: before anybody can say whether the database is up to date. The answer must not be given then without `stillHolds`. */
async function answer(build: () => Command, args: string[], config: string, inPieces: boolean, ahead = false): Promise<Extract<Route, { source: 'database' }>> {
  if (!isSqliteAvailable()) throw new StepAside('absent')
  if (getVercelGatewayApiKey()) throw new StepAside('gateway')
  if (onNetworkDrive(databasePath())) throw new StepAside('closed')
  const there = existsSync(databasePath())
  const note = readWorkerNote()
  // Not filled, and nobody is at it: the worker of this build failed three times, had no space, or was stopped in the middle.
  const unfilled = () => new StepAside(workerGivenUp() || there && !note ? 'stopped' : 'filling')
  if (!there) throw unfilled()
  const part = parseContributionPart(readServeOption(args, '--part') ?? '')
  const report = JSON.stringify([args.filter((arg, i) => !arg.startsWith('--part') && args[i - 1] !== '--part'), config, localDateKey()])
  const before = part?.index ? takeHeld(report) : undefined
  const db = before?.db ?? open(unfilled)
  let snapshot: UsageSnapshot | undefined
  let goesOn = false
  try {
    if (!before) db.exec('BEGIN')
    const state = (key: string) => db.prepare('SELECT value FROM state WHERE key = ?').get(key)?.['value']
    const today = localDateKey()
    // What a worker that is gone has read says nothing of the lines since.
    const held = state('snapshot:ready') === undefined && inPieces && note?.pass ? fillOf(db) : undefined
    const fill = held?.by === note?.pid ? held : undefined
    const current = fill ? fill.ready : state('snapshot:ready')
    if (current === undefined) throw unfilled()
    if (state('snapshot:folders') !== logFolders()) throw new StepAside('folders')
    const tools = toolsOf(args)
    const { asOf, moved } = before ?? (fill ? { asOf: fill.at, moved: false } : ahead ? { asOf: 0, moved: false } : heard(note, tools))
    checkState(state, args, config)

    let answered = false
    let asked: Made['range']
    // Asked by the command once it has loaded its settings, prices and currency, so the database is held against just those.
    const ready = ({ range, project, exclude }: { range?: DateRange; project?: readonly string[]; exclude?: readonly string[] }, ranges = range ? [range] : []): FastReaders => {
      if (project?.length || exclude?.length) throw new StepAside('filter')
      if (!ranges.every(wholeDays)) throw new StepAside('days')
      if (fill && !(ranges.length && ranges.every(({ start }) => toDateString(start) >= fill.from))) throw new StepAside('filling')
      const fast = current === snapshotKey(db) ? openFast(db, moved) : undefined
      if (!fast) throw new StepAside('updating')
      if (ranges.length) asked = { from: Math.min(...ranges.map(({ start }) => +start)), to: Math.max(...ranges.map(({ end }) => +end)) }
      return fast
    }
    const got = <T>(fast: FastReaders, rows: T | undefined): T => {
      if (rows === undefined) throw new StepAside(fast.why())
      answered = true
      return rows
    }
    // An older session in the same folder can say which pull request a session of these days worked on.
    const withPullRequests = () => { if (fill) throw new StepAside('filling') }
    // Whatever else a command asks for would build sessions from the database, which takes longer than the logs do.
    const never = (): never => { throw new StepAside('question') }
    snapshot = {
      projects: never, identityLog: never, live: never, history: never, origin: never, branchOrigin: never, agentDescription: never, corrections: never,
      fast: {
        async models(request, floor) { const fast = ready(request); return got(fast, await fast.models(request, floor)) },
        async audit(request) { const fast = ready(request); return got(fast, await fast.audit(request)) },
        compare(request, ...rest) { const fast = ready(request); return got(fast, fast.compare(request, ...rest)) },
        cohort(request, asked) { const fast = ready(request); return got(fast, fast.cohort(request, asked)) },
        async overview(request) {
          const fast = ready(request)
          if (request.pullRequests !== false && (request.provider ?? 'all') === 'all') withPullRequests()
          const payload = got(fast, await fast.overview(request))
          if (!fill) return payload
          const read = Number(db.prepare('SELECT count(*) AS n FROM sources').get()!['n'])
          return { ...payload, hydration: { complete: false, indexedFiles: read, totalFiles: read + fill.left } }
        },
        sessions(request) { const fast = ready(request); return got(fast, fast.sessions(request)) },
        contributions(request, ...rest) { const fast = ready(request); withPullRequests(); return got(fast, fast.contributions(request, ...rest)) },
        async plans(request) { const fast = ready(request); return got(fast, await fast.plans(request)) },
        periods(request, withHistory) { const fast = ready(request, [request.rangeA, request.rangeB]); return got(fast, fast.periods(request, withHistory)) },
        periodSessions(request, ...rest) { const fast = ready(request, [request.rangeA, request.rangeB]); return got(fast, fast.periodSessions(request, ...rest)) },
        spendFlow(request) { const fast = ready(request); return got(fast, fast.spendFlow(request)) },
        branchSpend(request) { const fast = ready(request); return got(fast, fast.branchSpend(request)) },
        headline: never, sessionsLoaded: never, why: never, outcome: never,
      },
    }
    const { code, output } = await withUsageSnapshot(snapshot, () => runCaptured(build, args, () => {}))
    if (code !== 0 || !answered) throw new StepAside('question')
    if (today !== localDateKey() || JSON.stringify(await readConfig()) !== config) throw new StepAside('updating')
    const made = { generation: String(state('snapshot:generation')), ready: String(current), config: sha(config), day: today, rate: getCurrency().rate, tools, range: asked }
    if (part && part.index < part.count - 1) {
      hold(report, db, asOf, moved)
      goesOn = true
    }
    return { source: 'database', output, asOf: new Date(asOf).toISOString(), made, ...(fill && { part: true }) }
  } finally {
    if (snapshot) snapshot.closed = true
    if (!goesOn) db.close()
  }
}

function open(unfilled: () => StepAside) {
  try { return openReadDatabase(undefined, WAIT_MS) } catch (error) {
    if (error instanceof NewerOwnerError) throw new StepAside('newer')
    throw /has not been initialized/.test(String(error)) ? unfilled() : new StepAside('closed')
  }
}

/** Undefined for all of them. The plans of a status can be for another tool than the one it is asked for. */
function toolsOf(args: string[]): readonly string[] | undefined {
  const tool = readServeOption(args, '--provider') ?? 'all'
  return args[0] === 'status' || tool === 'all' ? undefined : readersOf(tool)
}
