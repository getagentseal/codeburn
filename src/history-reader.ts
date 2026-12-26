/// Reads the whole history once, the newest part first, and holds it in memory for every question that follows.
/// Later it looks again for what is new, but never more than a tenth of the time.

import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'
import { EventEmitter, once } from 'node:events'

import { getDateRange } from './cli-date.js'
import type { DailyCache } from './daily-cache.js'
import { type HeldHistory, type HistoryState, letQuestionsIn, waitForReader } from './held-history.js'
import { withParseWorkers } from './parse-workers.js'
import {
  clearSessionCache, filterProjectsByCall, filterProjectsByDateRange, isCompleteSessionSnapshotAvailable, isSessionHydrationComplete, onScanProgress, parseAllSessions, type ScanProgressEvent, takeSessionNotes, withColdFirstPaintFloor,
} from './parser.js'
import { sessionNotes } from './session-notes.js'
import { readersOf } from './tools.js'
import type { DateRange, ProjectSummary } from './types.js'
import { hydrateDailyCacheFromNormalizedProjects } from './usage-aggregator.js'

/// `today` is what opens first, `week` what it is compared with. `month` is the last 30 days and the whole of this month, so
/// that every shorter time opens with it.
export type HistoryPart = 'today' | 'week' | 'month' | 'all' | 'lifetime'

type Held = {
  part: HistoryPart
  range: DateRange
  projects: ProjectSummary[]
  dailyCache: DailyCache
  signature: string
  /// Every day is in it, and every file could be read.
  isWhole: boolean
}

/// Older days are read while the person already works with the newest ones, so they get one thread.
const THREADS_BEHIND = 1
const LEAST_REST_MS = 5_000, REST = 10, MOST_REST_MS = 2 * 60_000
/// Files are looked at again after this long even if nothing told of a change.
const LONGEST_REST_MS = 5 * 60_000
const RETRY_MS = 30_000
const REPORT_MS = 200

const closedError = (): Error => new Error('codeburn was closed')

export function rangeOf(part: HistoryPart): DateRange {
  const { range } = getDateRange(part)
  return part === 'month' ? { ...range, start: new Date(Math.min(range.start.getTime(), getDateRange('30days').range.start.getTime())) } : range
}

/// The same for two readings that found the same sessions, with the same names, times, totals and pull requests.
function signatureOf(projects: ProjectSummary[]): string {
  // `project` is only a label for `projectPath`, and saved sessions can have another one.
  const sessions = projects.flatMap(({ projectPath, sessions, subagentAnchors = [] }) => [...sessions, ...subagentAnchors].map(({ project, turns, prLinks, prTitles, ...session }) =>
    `${projectPath} ${turns.length} ${JSON.stringify([prLinks, prTitles])} ${Object.values(session).filter(value => typeof value !== 'object').join(' ')}`))
  return createHash('sha1').update(sessions.sort().join('\n')).digest('hex')
}

/// How many bytes of the session files are read, over all tools.
export class ReadingMeter {
  private readonly tools = new Map<string, { done: number; total: number }>()

  hear(event: ScanProgressEvent): void {
    if (event.kind === 'providers') {
      this.tools.clear()
      for (const [tool, total] of Object.entries(event.bytes ?? {})) this.tools.set(tool, { done: 0, total })
    } else if (event.kind === 'tick' && event.bytes) this.tools.set(event.provider, event.bytes)
    else if (event.kind === 'provider' && event.state !== 'start') {
      const tool = this.tools.get(event.provider)
      if (tool) this.tools.set(event.provider, { done: tool.total, total: tool.total })
    }
  }

  get bytes(): { done: number; total: number } {
    return [...this.tools.values()].reduce((sum, { done, total }) => ({ done: sum.done + done, total: sum.total + total }), { done: 0, total: 0 })
  }
}

export class HistoryReader implements HeldHistory {
  private held: Held | null = null
  private version = 0
  private part: HistoryPart | null = null
  private startedAt = 0
  private endedAt = 0
  private isAskedAgain = false
  private isClosed = false
  private meter = new ReadingMeter()
  private report: NodeJS.Timeout | undefined
  private retry: NodeJS.Timeout | undefined
  private readonly slices = new Map<string, ProjectSummary[]>()
  private readonly own = new AsyncLocalStorage<true>()
  private failure: Error | null = null
  /// The last reading failed, and none has ended well since.
  private isBehind = false
  private readonly news = new EventEmitter<{ ended: [] }>()

  constructor(
    private readonly told: (state: HistoryState) => void,
    /// Whether no session file changed since a time, as far as anyone can know.
    private readonly isUnchanged: (since: number) => boolean,
    /// Nothing complete was saved by an earlier start.
    private isCold: boolean,
    private readonly isAfterUpdate = false,
  ) {}

  get state(): HistoryState {
    const { held, part, version, isCold } = this, isShown = part !== null && (isCold || !held)
    return {
      from: held?.range.start.getTime() ?? null, version, reading: isShown ? { from: rangeOf(part).start.getTime(), ...this.meter.bytes } : null, isFirstTime: isCold,
      ...(isCold && this.isAfterUpdate && { isAfterUpdate: true as const }),
      ...(this.failure && { hasFailed: true as const }),
    }
  }

  sessions(range: DateRange | undefined, provider: string | undefined): Promise<ProjectSummary[]> | null {
    if (this.own.getStore()) return null
    return this.whenRead(held => held.part === 'lifetime' || (range !== undefined && range.start >= held.range.start)).then(held => this.slice(held, range, provider ?? 'all'))
  }

  dailyCache(): Promise<DailyCache> { return this.whenRead().then(held => held.dailyCache) }

  /// Every session is in it, as far as anybody can tell.
  get isComplete(): boolean { return this.covers() && !this.isBehind }

  /// Good enough for whoever is not told of what is new: it is complete, from today and at most a few minutes old.
  get isRecent(): boolean {
    return this.isComplete && this.held?.range.end.getTime() === rangeOf('lifetime').end.getTime() && Date.now() - this.endedAt < LONGEST_REST_MS
  }

  covers(since?: Date): boolean {
    if (!this.held) return false
    return since ? since >= this.held.range.start : this.held.isWhole
  }

  get isReading(): boolean { return this.part !== null }

  standsBack(): boolean { return this.held !== null && this.own.getStore() === true }

  hydration(since: Date): { complete: boolean; deferredForFirstPaint: boolean } {
    const { held, isCold } = this
    // Something could not be read, like a database another program was writing.
    if (held?.part === 'lifetime') return { complete: held.isWhole, deferredForFirstPaint: false }
    // The days before are known from an earlier start.
    const complete = !isCold && this.covers(since)
    return { complete, deferredForFirstPaint: !complete }
  }

  async start(): Promise<void> {
    this.tell()
    takeSessionNotes(sessionNotes)
    onScanProgress(event => { this.meter.hear(event); this.tellSoon() })
    try {
      // Shown at once, while the files are looked through for what is new.
      for (const part of ['today', 'week', 'month'] as const) {
        // Whoever waited for this part is answered before the next one is opened.
        await this.own.run(true, letQuestionsIn)
        if (await isCompleteSessionSnapshotAvailable(rangeOf(part), 'all')) await this.read(part, 'saved')
      }
      for (const part of this.isCold ? ['month', 'all', 'lifetime'] as const : ['month', 'lifetime'] as const) await this.read(part, this.isCold ? 'first' : 'again')
      this.isCold = false
      this.tell()
    } catch (error) { this.failed(error) }
  }

  /// For whoever changed what the answers are made from, other than a session file. It ends when they are made anew.
  async readAgain(): Promise<void> {
    this.lookAgain(true)
    while (this.held?.part === 'lifetime' && this.isReading) await waitForReader(once(this.news, 'ended'))
  }

  /// For whoever is not told of what is new: ends when it is in.
  async catchUp(): Promise<void> {
    const ended = async (): Promise<void> => { while (this.isReading && !this.isClosed) await once(this.news, 'ended') }
    await ended()
    if (!this.isReading && this.held?.part === 'lifetime' && Date.now() - this.startedAt > LEAST_REST_MS && !this.isCurrent()) {
      void this.read('lifetime', 'again').catch(error => this.failed(error))
    }
    await ended()
  }

  /// Called after every question: looks for what is new when it is time.
  lookAgain(isDue = false): void {
    if (this.isClosed) return
    if (this.part || this.held?.part !== 'lifetime') { this.isAskedAgain ||= isDue; return }
    if (!isDue && (Date.now() - this.endedAt < Math.min(MOST_REST_MS, Math.max(LEAST_REST_MS, (this.endedAt - this.startedAt) * REST)) || this.isCurrent())) return
    void this.read('lifetime', 'again', isDue).catch(error => this.failed(error))
  }

  private isCurrent(): boolean {
    const now = Date.now(), isSameDay = new Date(this.startedAt).toDateString() === new Date(now).toDateString()
    return this.held?.isWhole === true && isSameDay && now - this.endedAt < LONGEST_REST_MS && this.isUnchanged(this.startedAt)
  }

  /// Gives back what can be cut again from the whole.
  shed(): void { this.slices.clear() }

  /// Nobody waits any longer for days that are not read.
  close(): void {
    this.isClosed = true
    this.failure = closedError()
    this.news.emit('ended')
    clearTimeout(this.report)
    clearTimeout(this.retry)
    onScanProgress(null)
    takeSessionNotes(null)
  }

  /// What is held, once it is enough. Fails when the reading does.
  private async whenRead(isEnough: (held: Held) => boolean = () => true): Promise<Held> {
    while (!this.held || !isEnough(this.held)) {
      if (this.failure) throw this.failure
      await waitForReader(once(this.news, 'ended'))
    }
    return this.held
  }

  private ended(): void {
    this.news.emit('ended')
    this.tell()
  }

  /// With `isChanged` earlier answers are old whatever is found.
  private async read(part: HistoryPart, how: 'first' | 'saved' | 'again', isChanged = false): Promise<void> {
    if (this.isClosed) throw closedError()
    this.part = part
    this.failure = null
    this.startedAt = Date.now()
    this.meter = new ReadingMeter()
    this.tell()
    const range = rangeOf(part), parse = (): Promise<ProjectSummary[]> => parseAllSessions(range, 'all', { includeAggregateOnly: true })
    try {
      await this.own.run(true, () => withParseWorkers(this.held && how === 'first' ? THREADS_BEHIND : Infinity, async () => {
        const projects = how === 'again' ? await parse() : (await withColdFirstPaintFloor(range.start, parse, false, how === 'saved')).result
        const dailyCache = await hydrateDailyCacheFromNormalizedProjects(projects, part === 'lifetime')
        const { held } = this, isWhole = part === 'lifetime' && isSessionHydrationComplete(), signature = signatureOf(projects)
        if (held && !isChanged && held.part === part && held.isWhole === isWhole && held.range.end.getTime() === range.end.getTime() && held.signature === signature) return
        this.held = { part, range, projects, dailyCache, signature, isWhole }
        this.version++
        this.slices.clear()
      }))
      this.isBehind = false
      // It keeps the same sessions a second time.
      clearSessionCache()
    } finally {
      this.part = null
      this.endedAt = Date.now()
    }
    this.ended()
    if (this.isAskedAgain && this.held?.part === 'lifetime') { this.isAskedAgain = false; this.lookAgain(true) }
  }

  private failed(error: unknown): void {
    this.failure = error instanceof Error ? error : new Error(String(error))
    this.isBehind = true
    this.ended()
    if (this.isClosed) return
    this.retry = setTimeout(() => void (this.held?.part === 'lifetime' ? this.lookAgain(true) : this.start()), RETRY_MS)
    this.retry.unref()
  }

  private slice({ projects, range: whole }: Held, range: DateRange | undefined, provider: string): ProjectSummary[] {
    const key = `${provider} ${range ? `${range.start.getTime()} ${range.end.getTime()}` : ''}`, known = this.slices.get(key)
    if (known) return known
    let slice = projects
    if (provider !== 'all') {
      const readers = readersOf(provider)
      slice = range ? this.slice({ projects, range: whole } as Held, undefined, provider) : filterProjectsByCall(projects, call => readers.includes(call.provider))
      // Only Claude's sessions stay without a call of their own, to find the parent of a subagent.
      if (!readers.includes('claude')) slice = slice.filter(project => project.sessions.length > 0).map(project => ({ ...project, subagentAnchors: undefined }))
    }
    if (range && (range.start > whole.start || range.end < whole.end)) slice = filterProjectsByDateRange(slice, range)
    this.slices.set(key, slice)
    return slice
  }

  private tell(): void {
    clearTimeout(this.report)
    this.report = undefined
    if (!this.isClosed) this.told(this.state)
  }

  private tellSoon(): void {
    if (this.isCold || !this.held) this.report ??= setTimeout(() => this.tell(), REPORT_MS)
  }
}
