import { AsyncLocalStorage } from 'node:async_hooks'
import { appendFileSync } from 'node:fs'
import { setRawSourceSink } from '../fs-utils.js'
import { freeBytes, isDiskFull } from './space.js'
import { markMemory, timeAsync } from './timings.js'
import { scrub, setTraceExitFields, trace, traceError, traceOn } from './trace.js'

/// Notebook-only mode: every answer comes from the archive. A read the archive declines steps the
/// archive (the same build the background step runs) and reads again; what a step cannot fix is a
/// loud error, never an answer from the old path. On with `"experimentalArchiveOnly": true` in
/// config.json or `CODEBURN_ARCHIVE=only`; `CODEBURN_ARCHIVE=off` wins over both.
///
/// Auto mode (`"experimentalArchive": "auto"` or `CODEBURN_ARCHIVE=auto`): each answer is tried as notebook-only
/// makes it, without a step, and stands when the notebook holds what was asked. Otherwise (not built yet, a redo, an
/// older CodeBurn, no room, a full disk, a damaged notebook, any error) the old way makes it, silently, and a quiet
/// background builder is asked to step. The environment wins over config.json, and `experimentalArchiveOnly` over auto.

let configured = false
let autoConfigured = false

export function archiveModeFromEnv(): 'only' | 'off' | 'auto' | undefined {
  const mode = process.env.CODEBURN_ARCHIVE?.trim().toLowerCase()
  return mode === 'only' || mode === 'off' || mode === 'auto' ? mode : undefined
}

export function archiveOnlyWanted(config?: { experimentalArchiveOnly?: boolean }): boolean {
  const mode = archiveModeFromEnv()
  return mode === 'only' || (mode === undefined && config?.experimentalArchiveOnly === true)
}

export function archiveAutoWanted(config?: { experimentalArchiveOnly?: boolean; experimentalArchive?: string }): boolean {
  const mode = archiveModeFromEnv()
  if (mode) return mode === 'auto'
  return config?.experimentalArchiveOnly !== true && config?.experimentalArchive === 'auto'
}

/// Set from the config each time a command or a serve request reads it.
export function setArchiveOnly(on: boolean, auto = false): void {
  configured = on
  autoConfigured = auto && !on
  setRawSourceSink(archiveOnly() ? noteRawSource : undefined)
}

/// Auto mode is on for this process.
export function archiveAuto(): boolean {
  const mode = archiveModeFromEnv()
  return mode ? mode === 'auto' : autoConfigured
}

/// In auto mode, who is making the answer in progress: `notebook` while it is tried from the notebook (notebook-only
/// rules, no steps), `old` once the old way makes it. Undefined outside an answer.
const autoAnswers = new AsyncLocalStorage<'notebook' | 'old'>()

export function autoAnswering(): 'notebook' | 'old' | undefined {
  return archiveAuto() ? autoAnswers.getStore() : undefined
}

export function archiveOnly(): boolean {
  const mode = archiveModeFromEnv()
  if (mode === 'auto' || (mode === undefined && autoConfigured)) return autoAnswers.getStore() === 'notebook' && !newerNotebook
  const on = mode === 'only' || (mode !== 'off' && configured)
  // A notebook a newer CodeBurn wrote is that one's: this process answers the old way and never writes it.
  if (on && newerNotebook) {
    if (!newerNotebook.told) {
      newerNotebook.told = true
      toStderr(`codeburn: the notebook was written by a newer CodeBurn (notebook version ${newerNotebook.stored}, this CodeBurn ${newerNotebook.own}). Answering the old way and leaving the notebook as it is; update CodeBurn to use it.\n`)
    }
    return false
  }
  return on
}

async function countAuto(declined?: string) {
  try {
    const telemetry = await import('./telemetry.js')
    telemetry.noteAutoAnswer(declined)
  } catch { /* telemetry never fails an answer */ }
}

/// Auto mode answers from the notebook only once it is built: Claude and every tool it holds current over every day
/// at the prices loaded now, and the last step's check passed (a damaged notebook is set aside and built again).
/// Undefined when built, else why not. Reads the notebook's state only.
export async function notebookBuilt(): Promise<string | undefined> {
  try {
    const { existsSync } = await import('node:fs')
    const { adapters, defaultAdapter } = await import('./adapter.js')
    const { archivePath, readSnapshot } = await import('./database.js')
    const { archiveReadiness } = await import('./status.js')
    const path = archivePath()
    if (!existsSync(path)) return 'archive-missing'
    return readSnapshot(path, db => {
      const claude = archiveReadiness(db, true, defaultAdapter, '')
      if ('reason' in claude) return claude.reason
      for (const adapter of adapters) {
        if (adapter.provider === 'claude' || !db.prepare('SELECT 1 FROM state WHERE provider=$provider').get({ provider: adapter.provider })) continue
        const tool = archiveReadiness(db, true, adapter)
        if ('reason' in tool) return tool.reason
      }
      return undefined
    }, 0)
  } catch {
    return 'archive-unavailable'
  }
}

/// The old way makes `fn`'s answer, whatever the mode: nothing inside it tries the notebook.
export function withOldWay<T>(fn: () => Promise<T>): Promise<T> {
  if (!traceOn()) return autoAnswers.run('old', fn)
  const started = performance.now()
  return autoAnswers.run('old', fn).then(value => {
    trace('answer', { by: 'old', ms: Math.round(performance.now() - started) })
    return value
  })
}

/// What the background builder is asked to do when an auto answer could not come from the notebook. A long-lived
/// helper schedules its own builder; a one-shot process starts a detached one (src/shadow/build.ts).
let buildRequest: (reason: string) => void | Promise<void> = () => undefined

export function setAutoBuildRequest(request: (reason: string) => void | Promise<void>): void {
  buildRequest = request
}

/// Reasons no step changes: the notebook does not hold this kind of source, or another CodeBurn owns it.
const NO_BUILD = new Set(['desktop-ledger', 'oversized-source', 'unsupported-provider', 'newer-notebook'])

/// Auto mode: `answer` (made as notebook-only makes it) stands when the notebook answers it without a step. Anything
/// else returns the reason, says nothing, counts it among the telemetry fallbacks and asks the builder to step; the
/// caller then answers the old way inside `withOldWay`.
export async function autoNotebook<T>(answer: () => Promise<T>): Promise<{ value: T } | { reason: string }> {
  const started = performance.now()
  let reason = newerNotebook ? 'newer-notebook' : await notebookBuilt()
  if (!reason) {
    try {
      const value = await autoAnswers.run('notebook', answer)
      await countAuto()
      trace('answer', { by: 'notebook', mode: 'auto', ms: Math.round(performance.now() - started) })
      return { value }
    } catch (error) {
      reason = error instanceof ArchiveOnlyError ? error.reason : 'error'
      if (reason === 'error') traceError('auto-answer', error)
    }
  }
  // Opening the notebook is where a newer CodeBurn's is met, whatever the read then said.
  if (newerNotebook) reason = 'newer-notebook'
  await countAuto(reason)
  trace('answer', { by: 'auto-fallback', mode: 'auto', reason, build: !NO_BUILD.has(reason), ms: Math.round(performance.now() - started) })
  if (!NO_BUILD.has(reason)) {
    try { await buildRequest(reason) } catch { /* the next answer asks again */ }
  }
  return { reason }
}

let paintFloor: () => string | undefined = () => undefined

/// The parser names the first day of the first-paint floor it holds (undefined outside one).
export function setNotebookPaintFloor(floor: () => string | undefined): void {
  paintFloor = floor
}

/// Notebook-only: the first day a labelled first paint reads, while one is being made. Reads from earlier days are
/// cut there and nothing it reads is written to the day history.
export function notebookPaintFloor(): string | undefined {
  return archiveOnly() ? paintFloor() : undefined
}

/// Why a parse outside an archive read is allowed in this mode. `feed` refreshes a tool's stored
/// sessions so a step can copy them into the archive; `live` is a tool with nothing on disk to
/// store (a network report), read as the old way reads it on every request.
export type OldPathPurpose = { kind: 'feed' | 'live'; name: string }
const purposes = new AsyncLocalStorage<OldPathPurpose>()

/// The tools a step of the answer being made fed and copied into the notebook ('*' for every one). Their stored
/// sessions show each log as that step read it, a moment into this answer.
const answering = new AsyncLocalStorage<Set<string>>()

/// True while an answer is made whose own step fed `tool`: a log of it that moved since may be answered as the step
/// stored it, which is what the old way, reading a moment earlier, would have read.
export function fedThisAnswer(tool: string): boolean {
  if (committedReads.getStore()) return true
  const fed = answering.getStore()
  return !!fed && (fed.has('*') || fed.has(tool))
}

/// A read made from the notebook writer's last commit: no log is stat'ed or read, each stored log answers as its cursor
/// says, a log not stored yet is left out, and a tool's logs answer as its last feed stored them.
export type CommittedRead = { asOf: string; stamp?: string }
const committedReads = new AsyncLocalStorage<CommittedRead>()

export function committedRead(): CommittedRead | undefined {
  return committedReads.getStore()
}

/// The writer renders its answers from its own commit, never stepping inside them.
export function withCommittedRead<T>(read: CommittedRead, fn: () => Promise<T>): Promise<T> {
  return committedReads.run(read, fn)
}

/// The `asOf` of the last answer this process made from a writer's commit, taken once by whoever replies with it.
let answeredAsOf: string | undefined
export function noteAnsweredAsOf(asOf: string | undefined): void {
  answeredAsOf = asOf
}
export function takeAnsweredAsOf(): string | undefined {
  const asOf = answeredAsOf
  answeredAsOf = undefined
  return asOf
}

/// Per read of an answer: the archived tool whose read declined it, set only once Claude's part of the read answered,
/// and the tools the answer reads as the old way does.
const declines = new AsyncLocalStorage<{ tool?: string; oldWay?: Set<string> }>()

/// True while an answer reads `tool` from its own stored sessions, as the old way does: the last step for it could not
/// bring the notebook up to it (a source the step cannot read), and nothing of it changed since.
export function answersOldWay(tool: string): boolean {
  return !!declines.getStore()?.oldWay?.has(tool)
}

/// By tool, what its inputs were after a step for its decline left the read declining on it again. Until they change a
/// decline on it makes no step: another would read the same and change nothing.
const stalled = new Map<string, string>()

/// Tests only: forget the tools whose steps made no progress.
export function resetStalledTools(): void {
  stalled.clear()
}

/// The read being made declined on `tool`'s part (undefined: on Claude's, or it answered).
export function noteToolDecline(tool: string | undefined): void {
  const decline = declines.getStore()
  if (decline) decline.tool = tool
}

export function withOldPathPurpose<T>(purpose: OldPathPurpose, fn: () => Promise<T>): Promise<T> {
  return purposes.run(purpose, fn)
}

export function oldPathPurpose(): OldPathPurpose | undefined {
  return purposes.getStore()
}

/// The tripwire. `oldParse.answer` counts log files the old parser read while an answer was being
/// made and must stay 0; `oldParse.build` counts files a feed read for a step, by tool in `feed`.
/// `rawSource` and `liveSource` are allowed reads, named by caller or tool.
export type Tripwire = {
  oldParse: { answer: number; build: number }
  feed: Record<string, number>
  rawSource: Record<string, number>
  liveSource: Record<string, number>
  declines: Record<string, number>
  steps: number
  stepMs: number
  /// Claude steps this process made: a step for a tool's decline makes none unless the read still declines.
  claudeSteps: number
  /// Logs this process read into the notebook: only a process holding the writer lock reads any.
  built: number
  /// Steps that found another process building and read the notebook instead.
  waits: number
  answered: number
  errors: Record<string, number>
}

const tripwire: Tripwire = { oldParse: { answer: 0, build: 0 }, feed: {}, rawSource: {}, liveSource: {}, declines: {}, steps: 0, stepMs: 0, claudeSteps: 0, built: 0, waits: 0, answered: 0, errors: {} }
setTraceExitFields(() => ({ tripwire: { ...tripwireCounts(), stepMs: Math.round(tripwire.stepMs) } }))
const bump = (map: Record<string, number>, key: string, by = 1) => { map[key] = (map[key] ?? 0) + by }

/// One log file read by the old parser. Counted in every mode. True when only-mode refuses it: a read
/// for an answer, which the caller turns into a decline so the archive is stepped instead.
export function noteOldParse(): boolean {
  const purpose = purposes.getStore()
  if (purpose?.kind === 'feed') {
    tripwire.oldParse.build++
    bump(tripwire.feed, purpose.name)
    return false
  }
  if (purpose?.kind === 'live') {
    bump(tripwire.liveSource, purpose.name)
    return false
  }
  tripwire.oldParse.answer++
  return archiveOnly()
}

/// A raw log read outside the parsers (session view, context tree, live tails, optimize scans).
export function noteRawSource(caller: string): void {
  bump(tripwire.rawSource, caller)
}

export function tripwireCounts(): Tripwire {
  return JSON.parse(JSON.stringify(tripwire)) as Tripwire
}

export function resetTripwire(): void {
  Object.assign(tripwire, { oldParse: { answer: 0, build: 0 }, feed: {}, rawSource: {}, liveSource: {}, declines: {}, steps: 0, stepMs: 0, claudeSteps: 0, built: 0, waits: 0, answered: 0, errors: {} })
}

/// `CODEBURN_TRIPWIRE_FILE=<path>`: each process appends one JSON line with its cumulative counts
/// when it exits, and a serve helper also after every reply. The last line per pid is current.
export function writeTripwire(role: string): void {
  if (traceOn()) trace('tripwire', { role, ...tripwireCounts(), stepMs: Math.round(tripwire.stepMs) })
  const path = process.env.CODEBURN_TRIPWIRE_FILE
  if (!path) return
  try {
    appendFileSync(path, JSON.stringify({ pid: process.pid, role, argv: process.argv.slice(2), at: new Date().toISOString(), only: archiveOnly(), ...tripwireCounts() }) + '\n')
  } catch { /* diagnostics only */ }
}

let exitHooked = false
export function writeTripwireOnExit(role: string): void {
  if (exitHooked || !process.env.CODEBURN_TRIPWIRE_FILE) return
  exitHooked = true
  process.once('exit', () => writeTripwire(role))
}

/// What a step cannot fix: the archive does not hold this kind of source.
const UNFIXABLE = new Set(['desktop-ledger', 'oversized-source', 'unsupported-provider'])
/// Steps in a row that each read logs and still left the read declining for a source that moved: past this the
/// read is an error, never a loop that lasts as long as a tool writes.
const MOVED_STEPS = 4
/// A log being written right now: wait a moment, step, read again.
const WRITING = new Set(['partial-tail', 'undated-tail', 'resumed-tail', 'tool-result-tail', 'streaming-conflict'])
/// Reads of a log being written that a step leaves as they were, before the decline is an error.
const ATTEMPTS = 4
/// How long a read that met a half-written last line waits before it reads again.
const PARTIAL_TAIL_MS = 250

export class ArchiveOnlyError extends Error {
  constructor(readonly reason: string) {
    super(`codeburn: notebook-only mode: the notebook cannot answer yet (${reason}). It is being built from your logs; try again in a moment.`)
  }
}

/// The notebook was last written by a newer CodeBurn (a desktop-bundled CLI beside a newer npm one). Every read
/// declines it as archive-unavailable and every writer is refused before it writes. Meeting one turns notebook-only
/// off for the rest of the process, with one line saying so: the old way answers, as it does with the notebook off.
/// A notebook-only answer already waiting on the notebook ends in this error, which its caller answers the old way.
export class NewerNotebookError extends ArchiveOnlyError {
  constructor(readonly stored: number, readonly own: number) {
    super('newer-notebook')
    this.message = `codeburn: the notebook was written by a newer CodeBurn (notebook version ${stored}, this CodeBurn ${own}). Update CodeBurn to use it.`
    noteNewerNotebook(stored, own)
  }
}

let newerNotebook: { stored: number; own: number; told: boolean } | undefined

function noteNewerNotebook(stored: number, own: number) {
  if (newerNotebook) return
  newerNotebook = { stored, own, told: false }
  trace('version', { kind: 'newer-notebook', stored, own, answers: 'old' })
  // Once per process: this CodeBurn answers the old way from here on. Auto mode counts each answer it falls back on.
  if (!archiveAuto()) import('./telemetry.js').then(telemetry => telemetry.noteFallback('older-codeburn')).catch(() => undefined)
}

/// Tests only: forget a newer notebook met earlier in the process.
export function resetNewerNotebook(): void {
  newerNotebook = undefined
}

/// The disk holding the notebook had no room for a step: the notebook keeps its last commit.
export class NotebookDiskFullError extends ArchiveOnlyError {
  constructor(free: number) {
    super('disk-full')
    trace('disk', { kind: 'disk-full', freeMiB: Math.floor(free / (1024 * 1024)) })
    this.message = `codeburn: notebook-only mode: the disk holding the notebook is full (${Math.floor(free / (1024 * 1024))} MiB free). The notebook keeps what it last saved, which does not hold what was asked; free some space and try again.`
  }
}

/// `built`: this process held the writer lock and its steps read logs; `still`: it held the lock and nothing was
/// left to read; `busy`: another process is building, and this one read nothing; `full`: a step found no room on the
/// disk, and what was committed before it stays.
export type StepOutcome = 'built' | 'still' | 'busy' | 'full'
/// `ready` reads again; true when the read now answers, which ends the build early. `tool`: the archived tool whose
/// read declined, after Claude's part answered.
type Step = (reason: string, progress: (text: string) => void, ready: () => Promise<boolean>, tool?: string) => Promise<StepOutcome>
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

const BUSY_LIMIT_MS = 10 * 60_000
/// How often a process waiting on another's build looks at the notebook.
const POLL_MS = 500
/// How long the notebook stands still before a waiting process tries for the lock: longer than the moment between
/// two of a builder's steps, so it takes over only from a builder that stopped.
const QUIET_MS = 3000

/// Reads the archive; on a decline builds it (or, while another process builds, reads its commits as they land) and
/// reads again, until the read answers. Throws ArchiveOnlyError when nothing can make it answer: a decline no step
/// fixes, a build with nothing left to read, or another builder that has not moved the notebook for ten minutes. No
/// caller ever falls through to the old path.
/// `periods` (name to first day, as notebookProgress takes them): while the read waits, each period's readiness
/// and share done is told through `progress`, once a second at most and only when it moved.
export async function answerFromArchive<R extends { version: string }>(
  read: () => Promise<{ reason: string } | R>,
  step: Step = (reason, progress, ready, tool) => stepArchive(reason, progress, undefined, ready, { tool }),
  progress: (text: string) => void = toStderr,
  periods?: Record<string, string>,
): Promise<R> {
  const held = committedReads.getStore()
  const writer = held ?? (await import('./one-writer.js')).writerRead()
  if (writer) {
    const answer = await committedAnswer(read, writer)
    if (answer) return answer
    // The writer rendering its own answers never steps inside one.
    if (held) throw new ArchiveOnlyError('writer-declined')
  }
  if (autoAnswers.getStore() === 'notebook') return answerOnce(read)
  if (!traceOn()) return answering.run(new Set(), () => answerSteps(read, step, progress, periods))
  const started = performance.now()
  const before = { steps: tripwire.steps, waits: tripwire.waits, claudeSteps: tripwire.claudeSteps, built: tripwire.built }
  trace('answer.start', { mode: 'only', ...periods ? { periods: Object.keys(periods).map(name => scrub(name, 80)) } : {} })
  const done = (fields: Record<string, unknown>) => trace('answer', {
    mode: 'only', ...fields, ms: Math.round(performance.now() - started), steps: tripwire.steps - before.steps,
    waits: tripwire.waits - before.waits, claudeSteps: tripwire.claudeSteps - before.claudeSteps, filesRead: tripwire.built - before.built,
  })
  const traced = (text: string) => {
    trace('progress', { text: scrub(text.trim(), 300) })
    progress(text)
  }
  return answering.run(new Set(), () => answerSteps(read, step, traced, periods)).then(value => {
    done({ by: 'notebook' })
    return value
  }, (error: unknown) => {
    if (error instanceof ArchiveOnlyError) done({ by: error instanceof NewerNotebookError ? 'old' : 'none', reason: error.reason })
    else {
      done({ by: 'none', reason: 'error' })
      traceError('answer', error)
    }
    throw error
  })
}

/// A live writer holds the notebook: one read of its last commit, no step, no lock. Undefined on a decline (days not
/// built yet, a new day, new prices), which today's path then answers, waiting on the writer's commits.
async function committedAnswer<R extends { version: string }>(read: () => Promise<{ reason: string } | R>, writer: CommittedRead): Promise<R | undefined> {
  const started = performance.now()
  const result = await committedReads.run(writer, () => declines.run({}, read))
  const ms = Math.round(performance.now() - started)
  const asOfAgeMs = Date.now() - Date.parse(writer.asOf)
  if ('reason' in result) {
    bump(tripwire.declines, result.reason)
    trace('answer.committed', { answered: false, reason: result.reason, ms })
    return undefined
  }
  tripwire.answered++
  trace('answer', { mode: autoAnswers.getStore() === 'notebook' ? 'auto' : 'only', by: 'notebook', writer: true, ms, asOfAgeMs, ...writer.stamp ? {} : { stampMoved: true } })
  noteAnsweredAsOf(writer.asOf)
  try { (await import('./telemetry.js')).noteAsOfAge(asOfAgeMs) } catch { /* telemetry never fails an answer */ }
  return result
}

/// Auto mode: one read, no step and no progress line; a decline is the caller's cue to answer the old way.
async function answerOnce<R extends { version: string }>(read: () => Promise<{ reason: string } | R>): Promise<R> {
  const result = await read()
  if (!('reason' in result)) {
    tripwire.answered++
    return result
  }
  bump(tripwire.declines, result.reason)
  throw new ArchiveOnlyError(result.reason)
}

async function answerSteps<R extends { version: string }>(
  read: () => Promise<{ reason: string } | R>,
  step: Step,
  progress: (text: string) => void,
  periods?: Record<string, string>,
): Promise<R> {
  const { archiveChangeNumber } = await import('../shadow/memo.js')
  const change = archiveChangeNumber()
  let reason = ''
  let answer: R | undefined
  let told = ''
  let toldAt = 0
  const tell = async () => {
    if (!periods || (quiet && progress === toStderr) || Date.now() - toldAt < 1000) return
    const line = periodsLine(await notebookProgress(periods))
    toldAt = Date.now()
    if (line === told) return
    told = line
    progress(line)
  }
  const decline: { tool?: string; oldWay: Set<string> } = { oldWay: new Set() }
  const toolStamp = async (tool: string) => (await import('./build.js')).toolStamp(tool)
  /// A tool the last step for could not bring up to, and nothing of which changed since: read as the old way does.
  const oldWay = async () => {
    const tool = decline.tool
    if (!tool || decline.oldWay.has(tool) || !stalled.has(tool) || stalled.get(tool) !== await toolStamp(tool)) return false
    decline.oldWay.add(tool)
    trace('stalled', { tool: scrub(tool, 80), reason })
    return true
  }
  const attempt = async () => {
    decline.tool = undefined
    const result = await declines.run(decline, read)
    if (!('reason' in result)) {
      answer = result
      return true
    }
    reason = result.reason
    bump(tripwire.declines, reason)
    await tell()
    return false
  }
  let writing = 0
  let moved = 0
  let waiting = false
  let triedTakeover = false
  let readAt: number | undefined
  let seen: number | undefined
  let movedAt = Date.now()
  for (;;) {
    const stamp = change()
    // A waiting process reads again only when the notebook has moved.
    if (!waiting || stamp !== readAt) {
      readAt = stamp
      if (await attempt()) break
      if (UNFIXABLE.has(reason)) break
      if (await oldWay()) continue
    }
    if (waiting) {
      if (stamp !== seen) {
        seen = stamp
        movedAt = Date.now()
      }
      const still = Date.now() - movedAt
      if (still > BUSY_LIMIT_MS) break
      if (still < QUIET_MS) {
        await sleep(POLL_MS)
        continue
      }
    }
    if (reason === 'partial-tail' && !waiting) {
      // A line another process is still writing: a step reads whole lines only and cannot finish it. The read is
      // made again a moment later, once; a log still cut there ends the read.
      trace('wait', { kind: 'partial-tail', ms: PARTIAL_TAIL_MS })
      await sleep(PARTIAL_TAIL_MS)
      if (await attempt()) break
      if (UNFIXABLE.has(reason) || reason === 'partial-tail') break
    }
    if (WRITING.has(reason)) {
      trace('wait', { kind: 'writing', reason, ms: 250 * (writing + 1) })
      await sleep(250 * (writing + 1))
    }
    // A waiting process that saw the notebook stand still for QUIET_MS tries for the lock itself.
    if (waiting && !triedTakeover) {
      triedTakeover = true
      trace('lock', { state: 'takeover-try', quietMs: Date.now() - movedAt })
    }
    const started = performance.now()
    const tool = decline.tool
    let checks = 0
    const outcome = await step(reason, progress, () => { checks++; return attempt() }, tool)
    tripwire.steps++
    tripwire.stepMs += performance.now() - started
    if (waiting && outcome !== 'busy') trace('lock', { state: 'taken-over', outcome })
    if (answer) break
    // The step fed and copied the tool, and the read still declines on it: the step cannot bring the notebook up to it.
    if (tool && checks && decline.tool === tool && (outcome === 'built' || outcome === 'still')) {
      stalled.set(tool, await toolStamp(tool))
      if (await oldWay() && await attempt()) break
    }
    if (outcome === 'full') {
      // The last commit answers when it holds what was asked; nothing else can until there is room.
      if (!await attempt()) reason = 'disk-full'
      break
    }
    if (outcome === 'busy') {
      tripwire.waits++
      if (!waiting) {
        trace('lock', { state: 'waiting', reason })
        progress('codeburn: another CodeBurn is building the notebook; answering as soon as it holds the days asked for\n')
        seen = change()
        movedAt = Date.now()
      }
      waiting = true
      await sleep(POLL_MS)
      continue
    }
    waiting = false
    triedTakeover = false
    if (outcome === 'built' && reason === 'source-changed') {
      if (++moved >= MOVED_STEPS) {
        // The read after the last step still answers.
        await attempt()
        break
      }
    } else moved = 0
    if (outcome === 'still' && (!WRITING.has(reason) || ++writing >= ATTEMPTS)) {
      // The read after the last step still answers.
      await attempt()
      break
    }
  }
  if (answer) {
    tripwire.answered++
    return answer
  }
  bump(tripwire.errors, reason)
  if (reason === 'disk-full') {
    const { archivePath } = await import('./database.js')
    throw new NotebookDiskFullError(freeBytes(archivePath()))
  }
  throw new ArchiveOnlyError(reason)
}

let quiet = false

/// An interactive screen owns the terminal: notebook progress lines would draw over it.
export function setNotebookProgressQuiet(on: boolean): void {
  quiet = on
}

function toStderr(text: string): void {
  if (!quiet && !archiveAuto()) process.stderr.write(text)
}

/// One progress line for the periods a command waits on: `ready` or the share done.
export function periodsLine(progress: Record<string, PeriodProgress>): string {
  const parts = Object.entries(progress).map(([name, { ready, percent }]) => `${name} ${ready ? 'ready' : `${percent}%`}`)
  return `codeburn: building the notebook from your logs: ${parts.join(', ')}\n`
}

const STEP_SECONDS = 5

/// Seconds per committed step; `CODEBURN_ARCHIVE_STEP_SECONDS` sets it (0: one log per step).
function stepSeconds(): number {
  const text = process.env.CODEBURN_ARCHIVE_STEP_SECONDS?.trim()
  const value = text ? Number(text) : NaN
  return Number.isFinite(value) && value >= 0 ? value : STEP_SECONDS
}

/// Builds the notebook holding its one writer lock (SQLite's) the whole time: Claude in committed steps of a few
/// seconds, newest logs first and whole logs only, then every other archived tool, fed first from its own logs into
/// its stored sessions, right after the first step, and copied unless `ready` answers once they are fed. After each
/// step `ready` reads again and an answer ends the build; otherwise it goes on until nothing is left or a step reads
/// nothing. A process that finds the lock taken returns `busy` without reading a log: menu bar, desktop, CLI and MCP
/// never build at once, and when the builder exits the next one to step takes the lock and resumes from the last commit.
/// `options` set a quiet background build apart from one someone waits on: fewer workers, shorter steps, a pause
/// between them, and `onStep` after each Claude step.
/// `tool`: the archived tool whose read declined after Claude's part answered; its tools are fed and copied first, and
/// Claude is stepped only if the read still declines.
/// `claudeOnly`: the notebook writer steps Claude alone when only Claude's logs moved; no tool is fed or copied.
export type StepOptions = { workers?: number; seconds?: number; pauseMs?: number; onStep?: (step: { filesRead: number; complete: boolean }) => void; tool?: string; claudeOnly?: boolean }

export async function stepArchive(reason: string, progress: (text: string) => void, only?: string, ready?: () => Promise<boolean>, options: StepOptions = {}): Promise<StepOutcome> {
  const { buildArchive, buildArchivedTools, toolsStepped } = await import('./build.js')
  const { defaultAdapter } = await import('./adapter.js')
  const { archivePath, outsideWriterLease, withWriterLease } = await import('./database.js')
  const { feedArchivedTools } = await import('../parser.js')
  const { isSqliteBusyError } = await import('../sqlite.js')
  const { availableParallelism } = await import('node:os')
  // Someone waits on this build: every core but one, up to the eight results the read queue holds.
  const workers = options.workers ?? Math.max(1, Math.min(7, availableParallelism() - 1))
  const stepped = {
    ...defaultAdapter, newestFirst: true, wholeFiles: true,
    plan: (sources: Parameters<typeof defaultAdapter.plan>[0]) => defaultAdapter.plan(sources, { newestFirst: true, maxWorkers: workers }),
  }
  let read = 0
  let repriced = 0
  let shown = 0
  const traced = traceOn()
  const stepStarted = performance.now()
  const claudeBefore = tripwire.claudeSteps
  const copiedTools: string[] = []
  let readyChecks = 0
  const build = () => withWriterLease(archivePath(), async () => {
    let copied = false
    const feed = async () => {
      markMemory('before-feed')
      await timeAsync('feed.total', () => feedArchivedTools(only))
      markMemory('after-feed')
    }
    const copy = async () => {
      copied = true
      for (const built of await timeAsync('copy.total', () => buildArchivedTools(Infinity, false, only, options.tool))) {
        read += built.filesRead
        tripwire.built += built.filesRead
        if (traced) copiedTools.push(built.name)
      }
      answering.getStore()?.add(only ?? '*')
    }
    if (only) {
      await feed()
      return copy()
    }
    if (options.tool && ready && toolsStepped()) {
      await feed()
      await copy()
      if (await timeAsync('step.readyCheck', () => { readyChecks++; return outsideWriterLease(ready) })) return
    }
    for (;;) {
      let left = 0
      let remained = false
      tripwire.claudeSteps++
      const built = await timeAsync('claude.buildArchive', () => buildArchive(options.seconds ?? stepSeconds(), stepped, (state, workRemained) => {
        left = state.filesRemaining
        remained = workRemained
        if (!left || Date.now() - shown < 1000) return
        shown = Date.now()
        progress(`codeburn: building the notebook (${reason}): ${state.filesRead}/${state.filesRead + left} files\n`)
      }))
      read += built.filesRead
      repriced += built.repricedSources ?? 0
      // Counted as each step lands, so a surface showing files read sees the build move.
      tripwire.built += built.filesRead
      const step = { filesRead: built.filesRead, complete: built.complete }
      let checked = false
      if (!copied && !options.claudeOnly) {
        await feed()
        // Fed, every tool's stored sessions hold its logs, so the read declines on a tool without parsing its logs.
        // A read that answers then needs no tool copied; one that still declines (a tool's log moved or is new, a
        // tool not stepped today) copies the tools whose stored sessions moved and moves the others' steps to today.
        // A notebook holding no tool yet copies them at once.
        if (ready && toolsStepped()) {
          checked = true
          if (await timeAsync('step.readyCheck', () => { readyChecks++; return outsideWriterLease(ready) })) {
            options.onStep?.(step)
            return
          }
        }
        await copy()
        // The copy moved the notebook: the read is made again before another Claude step.
        checked = false
      }
      options.onStep?.(step)
      if (built.complete || !(built.filesRead || built.repricedSources) || !remained) return
      if (!checked && ready && await timeAsync('step.readyCheck', () => { readyChecks++; return outsideWriterLease(ready) })) return
      if (options.pauseMs) await sleep(options.pauseMs)
    }
  })
  const traceStep = (outcome: StepOutcome | 'error') => {
    if (traced) trace('step', {
      reason, ...options.tool ? { tool: options.tool } : {}, ...only ? { only } : {}, outcome,
      ms: Math.round(performance.now() - stepStarted), filesRead: read, ...repriced ? { repriced } : {},
      claudeSteps: tripwire.claudeSteps - claudeBefore, toolsCopied: copiedTools, readyChecks,
      ...options.seconds !== undefined ? { seconds: options.seconds } : {},
    })
    return outcome as StepOutcome
  }
  let held
  try {
    held = await build()
  } catch (error) {
    // A step the disk had no room for rolled back; the commits before it stay and the read after it says what they hold.
    if (isDiskFull(error, archivePath())) return traceStep('full')
    // Another process took the lock in the moment between two transactions: it builds on from the last commit.
    if (!isSqliteBusyError(error) && (error as Error | undefined)?.message !== 'Another archive build is already running') {
      traceStep('error')
      traceError('step', error, { reason })
      throw error
    }
  }
  if (!held && !read && !repriced) return traceStep('busy')
  return traceStep(read || repriced ? 'built' : 'still')
}

/// Auto mode's background builder: notebook-only's step, quiet (`options`). What it stores is what auto answers read.
export async function autoBuild(options: StepOptions = {}): Promise<StepOutcome> {
  return stepArchive('background', () => undefined, undefined, undefined, options)
}

export type PeriodProgress = { ready: boolean; percent: number }

/// Per period, keyed by any name and valued by its first local day (YYYY-MM-DD, '' for all history): whether the
/// notebook answers it now, and the share of the Claude log bytes it needs that the notebook already holds. Reads the
/// notebook and the logs' sizes only, never their contents, so a surface can call it while another process builds.
/// Other tools are copied in one go right after the first step; a copied tool must answer too for a period to be ready.
export async function notebookProgress(periods: Record<string, string>): Promise<Record<string, PeriodProgress>> {
  const { statSync, existsSync } = await import('node:fs')
  const { adapters, defaultAdapter } = await import('./adapter.js')
  const { archivePath, readSnapshot, rows } = await import('./database.js')
  const { archiveReadiness } = await import('./status.js')
  const { dateOf, parseCursor } = await import('./coverage.js')
  const path = archivePath()
  const logs = (await defaultAdapter.discover()).flatMap(log => {
    try {
      const info = statSync(log)
      return [{ log, inode: `${info.dev}:${info.ino}`, size: info.size, day: dateOf(info.mtimeMs) ?? '' }]
    } catch { return [] }
  })
  const empty = () => Object.fromEntries(Object.keys(periods).map(name => [name, { ready: false, percent: logs.length ? 0 : 100 }]))
  if (!existsSync(path)) return empty()
  try {
    return readSnapshot(path, db => {
      const held = new Map<string, number>()
      for (const row of rows(db.prepare("SELECT path, cursor FROM sources WHERE provider='claude'"))) {
        const cursor = parseCursor(String(row.cursor))
        if (cursor) held.set(`${row.path}\u0000${cursor.inode}`, cursor.offset)
      }
      const tools = adapters.filter(adapter => adapter.provider !== 'claude'
        && db.prepare('SELECT 1 FROM state WHERE provider=$provider').get({ provider: adapter.provider }))
      return Object.fromEntries(Object.entries(periods).map(([name, from]) => {
        const ready = !('reason' in archiveReadiness(db, true, defaultAdapter, from))
          && tools.every(adapter => !('reason' in archiveReadiness(db, true, adapter)))
        let total = 0
        let done = 0
        for (const log of logs) {
          if (from && log.day < from) continue
          total += log.size
          done += Math.min(log.size, held.get(`${log.log}\u0000${log.inode}`) ?? 0)
        }
        const percent = ready || !total ? 100 : Math.min(99, Math.floor(done / total * 100))
        return [name, { ready, percent }]
      }))
    }, 0)
  } catch {
    return empty()
  }
}

/// Claude logs on disk and how many of them the notebook holds to their end: the file counts a surface shows beside
/// a labelled first paint. Reads the notebook and the logs' sizes only.
export async function notebookLogCounts(): Promise<{ read: number; total: number }> {
  const { statSync, existsSync } = await import('node:fs')
  const { defaultAdapter } = await import('./adapter.js')
  const { archivePath, readSnapshot, rows } = await import('./database.js')
  const { parseCursor } = await import('./coverage.js')
  const logs = (await defaultAdapter.discover()).flatMap(log => {
    try {
      const info = statSync(log)
      return [{ key: `${log}\u0000${info.dev}:${info.ino}`, size: info.size }]
    } catch { return [] }
  })
  const path = archivePath()
  if (!existsSync(path)) return { read: 0, total: logs.length }
  try {
    const held = readSnapshot(path, db => {
      const offsets = new Map<string, number>()
      for (const row of rows(db.prepare("SELECT path, cursor FROM sources WHERE provider='claude'"))) {
        const cursor = parseCursor(String(row.cursor))
        if (cursor) offsets.set(`${row.path}\u0000${cursor.inode}`, cursor.offset)
      }
      return offsets
    }, 0)
    return { read: logs.filter(log => (held.get(log.key) ?? -1) >= log.size).length, total: logs.length }
  } catch {
    return { read: 0, total: logs.length }
  }
}
