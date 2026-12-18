import { AsyncLocalStorage } from 'node:async_hooks'
import { appendFileSync } from 'node:fs'
import { setRawSourceSink } from '../fs-utils.js'

/// Notebook-only mode: every answer comes from the archive. A read the archive declines steps the
/// archive (the same build the background step runs) and reads again; what a step cannot fix is a
/// loud error, never an answer from the old path. On with `"experimentalArchiveOnly": true` in
/// config.json or `CODEBURN_ARCHIVE=only`; `CODEBURN_ARCHIVE=off` wins over both.

let configured = false

export function archiveModeFromEnv(): 'only' | 'off' | undefined {
  const mode = process.env.CODEBURN_ARCHIVE?.trim().toLowerCase()
  return mode === 'only' || mode === 'off' ? mode : undefined
}

export function archiveOnlyWanted(config?: { experimentalArchiveOnly?: boolean }): boolean {
  const mode = archiveModeFromEnv()
  return mode === 'only' || (mode !== 'off' && config?.experimentalArchiveOnly === true)
}

/// Set from the config each time a command or a serve request reads it.
export function setArchiveOnly(on: boolean): void {
  configured = on
  setRawSourceSink(archiveOnly() ? noteRawSource : undefined)
}

export function archiveOnly(): boolean {
  const mode = archiveModeFromEnv()
  return mode === 'only' || (mode !== 'off' && configured)
}

/// Why a parse outside an archive read is allowed in this mode. `feed` refreshes a tool's stored
/// sessions so a step can copy them into the archive; `live` is a tool with nothing on disk to
/// store (a network report), read as the old way reads it on every request.
export type OldPathPurpose = { kind: 'feed' | 'live'; name: string }
const purposes = new AsyncLocalStorage<OldPathPurpose>()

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
  answered: number
  errors: Record<string, number>
}

const tripwire: Tripwire = { oldParse: { answer: 0, build: 0 }, feed: {}, rawSource: {}, liveSource: {}, declines: {}, steps: 0, stepMs: 0, answered: 0, errors: {} }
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
  Object.assign(tripwire, { oldParse: { answer: 0, build: 0 }, feed: {}, rawSource: {}, liveSource: {}, declines: {}, steps: 0, stepMs: 0, answered: 0, errors: {} })
}

/// `CODEBURN_TRIPWIRE_FILE=<path>`: each process appends one JSON line with its cumulative counts
/// when it exits, and a serve helper also after every reply. The last line per pid is current.
export function writeTripwire(role: string): void {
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
/// A log being written right now: wait a moment, step, read again.
const WRITING = new Set(['partial-tail', 'undated-tail', 'resumed-tail', 'tool-result-tail', 'streaming-conflict'])
const ATTEMPTS = 4

export class ArchiveOnlyError extends Error {
  constructor(readonly reason: string) {
    super(`codeburn: notebook-only mode: the notebook cannot answer yet (${reason}). It is being built from your logs; try again in a moment.`)
  }
}

/// The notebook was last written by a newer CodeBurn. An ArchiveOnlyError so notebook-only mode stops with this
/// line; in the other modes every read declines it as archive-unavailable and the old way answers.
export class NewerNotebookError extends ArchiveOnlyError {
  constructor(readonly stored: number, readonly own: number) {
    super('newer-notebook')
    this.message = `codeburn: the notebook was written by a newer CodeBurn (notebook version ${stored}, this CodeBurn ${own}). Update CodeBurn to use it.`
  }
}

type Step = (reason: string, progress: (text: string) => void, only?: string) => Promise<void>
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))

/// Reads the archive; on a decline steps it and reads again. Throws ArchiveOnlyError when the archive
/// still cannot answer, so no caller ever falls through to the old path.
export async function answerFromArchive<R extends { version: string }>(
  read: () => Promise<{ reason: string } | R>,
  step: Step = stepArchive,
  progress: (text: string) => void = text => process.stderr.write(text),
): Promise<R> {
  let reason = ''
  // ATTEMPTS steps, each followed by a read: the read after the last step still answers.
  for (let attempt = 0; attempt <= ATTEMPTS; attempt++) {
    const result = await read()
    if (!('reason' in result)) {
      tripwire.answered++
      return result
    }
    reason = result.reason
    bump(tripwire.declines, reason)
    if (UNFIXABLE.has(reason) || attempt === ATTEMPTS) break
    if (WRITING.has(reason)) await sleep(250 * (attempt + 1))
    const started = performance.now()
    await step(reason, progress)
    tripwire.steps++
    tripwire.stepMs += performance.now() - started
  }
  bump(tripwire.errors, reason)
  throw new ArchiveOnlyError(reason)
}

const BUSY_WAIT_MS = 250
const BUSY_LIMIT_MS = 10 * 60_000

/// The background step's build, run here to completion: Claude, then every other archived tool, each
/// fed first from its own logs into its stored sessions. Another process building waits for it: the
/// archive's writer lock decides, so menu bar, desktop, CLI and MCP never build at once.
export async function stepArchive(reason: string, progress: (text: string) => void, only?: string): Promise<void> {
  const { buildArchive, buildArchivedTools } = await import('./build.js')
  const { feedArchivedTools } = await import('../parser.js')
  const { isSqliteBusyError } = await import('../sqlite.js')
  const busy = (error: unknown) => isSqliteBusyError(error) || (error as Error | undefined)?.message === 'Another archive build is already running'
  const started = Date.now()
  const retry = async <T>(work: () => Promise<T>): Promise<T | undefined> => {
    for (;;) {
      try {
        return await work()
      } catch (error) {
        if (!busy(error) || Date.now() - started > BUSY_LIMIT_MS) throw error
        await sleep(BUSY_WAIT_MS)
      }
    }
  }
  let shown = 0
  if (!only) await retry(() => buildArchive(Infinity, undefined, built => {
    if (built.filesRemaining > 0 && Date.now() - shown > 1000) {
      shown = Date.now()
      progress(`codeburn: building the notebook (${reason}): ${built.filesRead}/${built.filesRead + built.filesRemaining} files\n`)
    }
  }))
  await feedArchivedTools(only)
  await retry(() => buildArchivedTools(Infinity, false, only))
}
