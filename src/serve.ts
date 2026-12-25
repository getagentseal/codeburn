import { statSync, watch, type FSWatcher } from 'fs'
import { readFile, stat } from 'fs/promises'
import { join } from 'path'
import { createHash } from 'crypto'
import { createInterface } from 'readline'
import { constants, setPriority } from 'os'
import { getHeapStatistics, setFlagsFromString } from 'v8'

import type { Command } from 'commander'
import { getDateRange, parseDayFlag, periodInfoFromQuery } from './cli-date.js'
import { getConfigFilePath } from './config.js'
import type { ParseReuseValidation } from './parser.js'
import type { RouteReason } from './db/route-reasons.js'
import { readWorkerNote } from './db/route-note.js'
import { holdsBackNow, onceLetIn } from './held-places.js'
import type { Figures } from './db/standing.js'
import { databaseUsed } from './db/switch.js'
import { SERVE_HYDRATION_ENV } from './usage-aggregator.js'
import { suppressProjectFilterWarnings } from './project-filter-warnings.js'
import { isPathBlocked } from './sqlite.js'
import { codexSessionIndexFingerprint } from './codex-session-index.js'

// ---------------------------------------------------------------------------
// codeburn serve --stdio: a resident query server for the desktop app.
//
// Every CLI spawn on a large corpus pays seconds of fixed cost before any
// work: parsing a 100MB+ session-cache JSON, then re-deriving classification
// at query time. The desktop app fetches one payload per panel, so it pays
// that cost per fetch. This server is the same CLI kept warm: the app sends
// one JSON request per line ({id, args}) and gets the command's stdout back
// ({id, ok, output}); the session-cache memo in session-cache.ts makes every
// request after the first skip the JSON reload (a stat() revalidates, so a
// rewrite by another process still forces a fresh read).
//
// Correctness stance:
// - READ-ONLY allowlist. Only the hot panel queries run in-process; anything
//   else is rejected and the app falls back to a normal spawn. A rejected
//   command is a routing decision, not an error.
// - A FRESH commander program per request (buildProgram()), because commander
//   option state is sticky across parses — reusing one program would leak
//   `--period week` from one request into the defaults of the next.
// - Requests are strictly serialized. The parse/refresh pipeline is not
//   concurrent-safe within one process, and the cross-process refresh lock
//   already guards between processes.
// ---------------------------------------------------------------------------

// Past this resident-set size the serve loop drops its in-memory memos and
// re-parses on the next request. 6GB default leaves generous room for the
// largest observed corpora (a warm ~3GB cache survives) while bounding a
// pathological one. CODEBURN_SERVE_MAX_RSS_MB (integer MB) overrides it.
const DEFAULT_SERVE_MAX_RSS_MB = 6144
const SERVE_MAX_RSS_BYTES = (() => {
  const mb = Number(process.env['CODEBURN_SERVE_MAX_RSS_MB'])
  return (Number.isInteger(mb) && mb > 0 ? mb : DEFAULT_SERVE_MAX_RSS_MB) * 1024 * 1024
})()

// A warm cache holds RSS above the ceiling as a steady state, so clearing on
// every request would thrash the cache. Track the RSS at the last clear and
// require meaningful growth before clearing again — clear once per growth
// plateau, but still clear on real unbounded growth.
const SERVE_MEMORY_GROWTH_BYTES = 256 * 1024 * 1024
let lastClearRss = 0

// V8 aborts the whole child when the old space fills, and that happens long
// before resident size reaches the ceiling above: measured, the child died at
// 5.4GB RSS against a 4.2GB heap limit, after ten minutes of near-limit GC
// thrash, with the RSS guard never firing. So the heap is the primary trigger.
// 70% of a 4GB limit leaves ~1.2GB for the next request, more than one
// optimize over all time adds on top of the memos, and stays below the point
// where V8's own collector starts running back-to-back mark-compacts.
const SERVE_HEAP_PRESSURE_FRACTION = 0.7
// A request that re-reads the raw transcripts (the optimize scan) allocates
// 1.1-1.6GB of its own on a 23GB corpus, measured. Started at 70% it ends at
// the limit, so it starts only with that much room free. The cost is one
// reload of the memos, a few seconds against a scan of a minute.
const SERVE_SCAN_START_FRACTION = 0.4

/// Whether this served request runs the optimize transcript scan. Of the status
/// formats only menubar-json does; json and terminal read durable totals.
export function scansTranscripts(args: string[]): boolean {
  if (args[0] === 'optimize') return true
  return args[0] === 'status' && readServeOption(args, '--format') === 'menubar-json' && !args.includes('--no-optimize')
}

const MANY_MONTHS_MS = 45 * 24 * 60 * 60 * 1000

/** From the logs such a question takes up to 3 GB and most of a minute, beside a full pass of the database more than the machine should give.
 *  It waits for the end of the pass, and the database answers it in a second or two. */
export function readsManyMonths(args: string[]): boolean {
  const days = ['--from', '--from-a', '--from-b'].flatMap(name => readServeOption(args, name) ?? [])
  if (days.length) return days.some(day => Date.now() - Date.parse(day) > MANY_MONTHS_MS)
  return ['all', 'lifetime'].includes(readServeOption(args, '--period') ?? '')
}

/** The first day a question is about, as far as its words say. */
function firstDay(args: string[]): string | undefined {
  try {
    const days = ['--from', '--from-a', '--from-b', '--day', '--days'].flatMap(name => readServeOption(args, name)?.split(',') ?? [])
    return days.length ? localDateKey(parseDayFlag(days.sort()[0])!.range.start) : localDateKey(getDateRange(readServeOption(args, '--period') ?? 'today').range.start)
  } catch { return undefined }
}

/// The heap share this request may start on, or undefined for the ordinary 70%.
/// A lifetime answer needs the scan's room too: measured, a menubar Lifetime
/// tab that started at 68% of the limit, right after the 6-month tab, aborted
/// the child near the limit, while the same request in a fresh child finished.
export function startHeapFraction(args: string[]): number | undefined {
  const period = readServeOption(args, '--period') ?? readServeOption(args, '-p')
  return scansTranscripts(args) || period === 'lifetime' ? SERVE_SCAN_START_FRACTION : undefined
}

export type ServeMemoryReading = { usedHeap: number; heapLimit: number; rss: number }

/// Why the memos should be dropped now, or null. The heap check has no
/// hysteresis: memos still held after a release make it fire again, and a
/// reload per request is the price of not aborting.
export function serveMemoryPressure(
  reading: ServeMemoryReading,
  lastRssClear: number,
  heapFraction: number = SERVE_HEAP_PRESSURE_FRACTION,
  maxRss: number = SERVE_MAX_RSS_BYTES,
): 'heap' | 'rss' | null {
  if (reading.usedHeap > reading.heapLimit * heapFraction) return 'heap'
  if (reading.rss > maxRss && reading.rss > lastRssClear + SERVE_MEMORY_GROWTH_BYTES) return 'rss'
  return null
}

/// serveMemoryPressure, with a heap verdict confirmed after a collection: used
/// heap counts unreachable objects until the next one, and right after a large
/// request that garbage alone can cross the line and drop a healthy child's
/// memos. A collection that fails keeps the first verdict, so the memos are
/// released rather than the request failed. Returns the reading the verdict
/// rests on.
export async function serveMemoryPressureAfterCollect(
  read: () => ServeMemoryReading,
  lastRssClear: number,
  heapFraction?: number,
  collect: () => Promise<void> = collectGarbage,
): Promise<{ pressure: 'heap' | 'rss' | null; reading: ServeMemoryReading }> {
  let reading = read()
  let pressure = serveMemoryPressure(reading, lastRssClear, heapFraction)
  if (pressure === 'heap') {
    try {
      await collect()
    } catch {
      return { pressure, reading }
    }
    reading = read()
    pressure = serveMemoryPressure(reading, lastRssClear, heapFraction)
  }
  return { pressure, reading }
}

// V8 exposes gc() only to a process started with --expose-gc, and no codeburn
// launcher passes it — so `globalThis.gc` was never there for the release below
// to call. Ask V8 for the function directly instead. It is the difference
// between the freed pages going back to the OS and the resident set sitting on
// them for the life of the child: measured on a warm 170MB shard set, a release
// that dropped 323MB of live objects moved RSS by 0MB without this and by
// 712MB with it.
let collect: ((options?: { type: 'major'; execution: 'sync'; flavor: 'last-resort' }) => void) | null | undefined
/// `thorough`: V8 gives back every page it can at once. For a small heap, where that takes some 40 ms.
export async function collectGarbage(thorough = false): Promise<void> {
  if (collect === undefined) {
    try {
      const v8 = await import('v8')
      const vm = await import('vm')
      v8.setFlagsFromString('--expose-gc')
      collect = vm.runInNewContext('gc') as NonNullable<typeof collect>
      v8.setFlagsFromString('--no-expose-gc')
    } catch {
      collect = null
    }
  }
  if (thorough) collect?.({ type: 'major', execution: 'sync', flavor: 'last-resort' })
  else collect?.()
}

// V8 hands pages back a batch at a time, and only on a LATER collection: on a
// cold start the collection that follows the release took the child from 2767MB
// to 1292MB, one a minute after that to 668MB — with no allocation in between,
// and with V8 returning none of it on its own across ten minutes of idle.
// Calling gc() twice in a row buys nothing; the wait between is what does. So
// keep passing while a pass is still worth the margin, bounded so this can
// never become a standing timer.
const RELEASE_SETTLE_MS = 60_000
const RELEASE_SETTLE_MIN_GAIN_BYTES = 64 * 1024 * 1024
const RELEASE_SETTLE_PASSES = 4
/** How long the first question waits for the worker of a filled database. With many new logs that takes longer, and the logs answer. */
const FIRST_LOOK_MS = 5000
/** How long a client that shows no part of the figures waits for the first fill, and how often it is looked at. Then the logs answer. */
const FILL_MS = 5 * 60_000
const FILL_LOOK_MS = 500
/** Reasons that concern this question or this moment. With any other the database is not used. */
const ONE_QUESTION: ReadonlySet<string> = new Set(['waiting', 'updating', 'session', 'filter', 'days', 'question', 'fault'] satisfies RouteReason[])
/** What answers of the database may leave behind before it is collected, and the size up to which this process does that itself. */
const TIDY_AFTER_BYTES = 32 * 1024 * 1024
const TIDY_UP_TO_BYTES = 512 * 1024 * 1024

/** The first fill of the database takes up to 2.5 GB in a process of its own, and the logs a question reads take up to 3 GB in this one. So
 * this one lets go of them before the fill, and as long as it runs after each answer that left more than this. */
const BESIDE_FILL_BYTES = 1000 * 1024 * 1024

/// Drop every in-memory memo this process can re-read from disk, then hand the
/// pages back.
///
/// Ordering is load-bearing, and not the obvious one: the held shard-publish
/// window strongly references the whole cache (so clearing without publishing
/// it first frees nothing), and clearLoadCacheMemo() makes a later flush see a
/// cache that is no longer current and DISCARD the window. Flushing here, while
/// the memo still matches, publishes it instead. Dirty state therefore only
/// ever leaves memory through a publish; a durable provider never waits in that
/// window at all (parser.ts publishes its section on the poll that parsed it).
/// Safe to await: requests and the background fill share one promise chain, so
/// no parse can be mid-flight.
/** `now`: for a full pass of the database that needs the room at once. The pages go back in 50 ms then, not at a collection a minute later. */
export async function releaseResidentMemos(now = false): Promise<void> {
  const { clearSessionCache, flushPendingShardPublish } = await import('./parser.js')
  const { clearLoadCacheMemo } = await import('./session-cache.js')
  const { clearCodexMemCaches } = await import('./codex-cache.js')
  const { clearAntigravityCacheStates } = await import('./providers/antigravity.js')
  const { clearScanFileMemo } = await import('./optimize.js')
  await flushPendingShardPublish()
  clearSessionCache()
  clearLoadCacheMemo()
  clearCodexMemCaches()
  clearAntigravityCacheStates()
  clearScanFileMemo()
  await collectGarbage(now)
}

// How long a closing serve child waits for an already-accepted request before
// giving up and exiting. CODEBURN_SERVE_DRAIN_MS overrides it so the e2e can
// prove the bound without a 45-second test.
const DEFAULT_DRAIN_MS = 45_000
/** The watchers may still be starting, which takes a minute when macOS is slow to tell of files. The program ends right after, and they with it. */
const WATCHER_CLOSE_MS = 1000

// How long the background fill waits after a cold first paint before taking the
// queue. Long enough for the client's opening burst (it is serial, so its next
// request is already on the wire) to land in front of the fill, short enough
// that a client which then goes quiet still converges promptly.
// CODEBURN_SERVE_FILL_DELAY_MS overrides it for tests.
const DEFAULT_FILL_DELAY_MS = 3_000

type OutputMemoEntry = {
  createdAt: number
  validatedFrom: number
  output: string
  configFingerprint: string
  generation: ServeGeneration
}

/// Which derivation a response came from: a counter that advances once per
/// answer this process actually derived, and when that derivation happened. A
/// memoized answer carries the stamp of the derivation it came from, so a
/// client holding several panels can tell which of them share one reading of
/// the corpus and show a single clock for it.
///
/// Deliberately NOT the day range of the query. A menubar payload answers for
/// its period but also carries a year of daily history, live sessions and
/// per-period totals, so the request's own period would have described only a
/// part of what the answer covers - a `today` request stamping `today..today`
/// over a payload whose history reaches back months.
export type ServeGeneration = { n: number; at: string }

// Kept as a small seam so the ordering contract can be tested without relying
// on filesystem watcher scheduling: an event arriving while a parse is in
// flight must be newer than the memo produced by that parse.
export function createOutputMemoEntry(
  parseStartedAt: number,
  parseCompletedAt: number,
  output: string,
  configFingerprint: string,
  generation: ServeGeneration = { n: 0, at: new Date(0).toISOString() },
): OutputMemoEntry {
  return { createdAt: parseCompletedAt, validatedFrom: parseStartedAt, output, configFingerprint, generation }
}

/// Today's date in the local zone, `YYYY-MM-DD`.
export function localDateKey(now: Date = new Date()): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
}

/// The key a served answer is memoized under. The argv alone is not enough:
/// `--period today` resolves to a different day after local midnight, and every
/// relative period shifts with it, so an answer built yesterday would be
/// replayed as today's for the rest of the memo's life. The resolved day range
/// rides along for the same reason, and because a period whose bounds moved is
/// a different question even on the same date.
///
/// The local date is also what makes the payload's clock-derived fields safe to
/// memoize: `periodTotals` (one entry per headline period, each window anchored
/// on the current day) and `streak` (days counted back from today) both change
/// only when the local date does.
export function outputMemoKey(args: string[], now: Date = new Date()): string {
  const range = servedDayRange(args)
  return [args.join('\u0000'), localDateKey(now), range?.from ?? '', range?.to ?? ''].join('\u0001')
}

/// The day range a served request answers for, as `YYYY-MM-DD` bounds. Only the
/// explicit forms are read: a command's own default period lives in main.ts, and
/// guessing it here would stamp a range the answer may not have used.
export function servedDayRange(args: string[]): { from: string; to: string } | null {
  const asDay = (d: Date): string => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  try {
    const day = parseDayFlag(readServeOption(args, '--day'))
    if (day) return { from: day.day, to: day.day }
    const period = readServeOption(args, '--period') ?? readServeOption(args, '-p')
    const from = readServeOption(args, '--from')
    const to = readServeOption(args, '--to')
    if (period === undefined && from === undefined && to === undefined) return null
    const info = periodInfoFromQuery({ period, from, to }, period ?? 'today')
    return { from: asDay(info.range.start), to: asDay(info.range.end) }
  } catch {
    return null
  }
}

type ServeOptionKind = 'flag' | 'value'

// This is intentionally a positive, command-specific option schema rather
// than a shared denylist. If a command later gains a write-capable option it
// remains a normal one-shot CLI action until it is explicitly reviewed here.
// The entries mirror the Commander definitions in main.ts. In particular,
// optimize omits its apply-only surface (--apply, --yes, --dry-run, --only),
// and report omits --refresh, which only paces the interactive dashboard.
const SERVE_OPTIONS: Readonly<Record<string, Readonly<Record<string, ServeOptionKind>>>> = {
  report: {
    '-p': 'value', '--period': 'value', '--day': 'value', '--from': 'value',
    '--to': 'value', '--provider': 'value', '--format': 'value',
    '--project': 'value', '--exclude': 'value',
  },
  status: {
    '--format': 'value', '--scope': 'value', '--provider': 'value', '--project': 'value',
    '--exclude': 'value', '--period': 'value', '--day': 'value', '--from': 'value',
    '--to': 'value', '--days': 'value', '--no-optimize': 'flag', '--no-timeline': 'flag',
    '--no-pull-requests': 'flag', '--claude-config-source': 'value',
  },
  overview: {
    '-p': 'value', '--period': 'value', '--from': 'value', '--to': 'value',
    '--provider': 'value', '--project': 'value', '--exclude': 'value', '--no-color': 'flag',
  },
  models: {
    '-p': 'value', '--period': 'value', '--from': 'value', '--to': 'value',
    '--provider': 'value', '--route': 'value', '--billing': 'value',
    '--task': 'value', '--by-task': 'flag', '--by-agent': 'flag',
    '--top': 'value', '--min-cost': 'value', '--no-totals': 'flag', '--format': 'value',
    '--project': 'value', '--exclude': 'value',
  },
  sessions: {
    '-p': 'value', '--period': 'value', '--from': 'value', '--to': 'value',
    '--provider': 'value', '--route': 'value', '--billing': 'value',
    '--format': 'value', '--by-pr': 'flag', '--no-pager': 'flag',
    '--project': 'value', '--exclude': 'value',
    '--contributions': 'flag', '--part': 'value',
  },
  compare: {
    '-p': 'value', '--period': 'value', '--from': 'value', '--to': 'value',
    '--provider': 'value', '--format': 'value',
    '--model-a': 'value', '--model-b': 'value',
    '--project': 'value', '--exclude': 'value',
    '--category': 'value', '--project-id': 'value',
  },
  yield: {
    '-p': 'value', '--period': 'value', '--from': 'value', '--to': 'value',
    '--provider': 'value', '--format': 'value',
    '--project': 'value', '--exclude': 'value',
  },
  spend: {
    '-p': 'value', '--period': 'value', '--from': 'value', '--to': 'value',
    '--provider': 'value', '--format': 'value',
    '--project': 'value', '--exclude': 'value',
  },
  optimize: {
    '-p': 'value', '--period': 'value', '--from': 'value', '--to': 'value',
    '--provider': 'value', '--format': 'value', '--json': 'flag',
    '--project': 'value', '--exclude': 'value',
  },
  audit: {
    '-p': 'value', '--period': 'value', '--from': 'value', '--to': 'value',
    '--provider': 'value', '--route': 'value', '--billing': 'value', '--format': 'value',
    '--project': 'value', '--exclude': 'value',
  },
}

/** `beside`: the client has another server for the logs, and this one only says when a question is for that. `later` true: nobody waits for the
 *  answer, and the client asks again when the database is filled. False: somebody waited long enough for that. `background`: nobody looks at the
 *  answer now. */
type ServeRequest = { id: string | number; args: string[]; beside?: unknown; later?: unknown; background?: unknown }

function isServeRequest(value: unknown): value is ServeRequest {
  if (!value || typeof value !== 'object') return false
  const r = value as Record<string, unknown>
  const idOk = typeof r['id'] === 'string' || typeof r['id'] === 'number'
  return idOk && Array.isArray(r['args']) && (r['args'] as unknown[]).every(a => typeof a === 'string')
}

// Read-only requests the database readers answer besides the served ones. The
// resident server refuses what the database does not answer of them.
const sqliteOptions: Record<string, Record<string, ServeOptionKind>> = {
  today: { '--format': 'value' },
  month: { '--format': 'value' },
  sessions: { ...SERVE_OPTIONS.sessions, '--by-work-unit': 'flag', '--id': 'value', '--why': 'flag', '--by-prompt': 'flag', '--prompt': 'value', '--pr-work': 'flag', '--stored': 'flag' },
  'compare-periods': {
    '--from-a': 'value', '--to-a': 'value', '--from-b': 'value', '--to-b': 'value',
    '--dimension': 'value', '--key': 'value', '--format': 'value', '--provider': 'value',
    '--project': 'value', '--exclude': 'value', '--no-with-history': 'flag',
  },
}

export function allowed(args: string[], sqlite = false): boolean {
  const first = args[0]
  if (!first) return false
  const options = sqlite && Object.hasOwn(sqliteOptions, first) ? sqliteOptions[first] : SERVE_OPTIONS[first]
  if (!options || (!Object.hasOwn(SERVE_OPTIONS, first) && !sqlite)) return false

  // Served commands have no positional arguments. Long options may use the
  // standard --name=value form; otherwise every value must immediately
  // follow an option declared as value-bearing in that command's schema.
  for (let i = 1; i < args.length; i++) {
    const token = args[i]!
    const separator = token.startsWith('--') ? token.indexOf('=') : -1
    const option = separator >= 0 ? token.slice(0, separator) : token
    const inlineValue = separator >= 0
    const kind = options[option]
    if (!Object.hasOwn(options, option) || !kind) return false
    if (kind === 'flag') {
      if (inlineValue) return false
      continue
    }
    if (inlineValue) continue
    const value = args[++i]
    if (value === undefined || value.startsWith('-')) return false
  }

  // `report` is the interactive dashboard on every format but json, and a TUI
  // cannot run in a resident child whose stdout is the wire. Its JSON form is
  // the only servable one; the rest is refused and falls back to a one-shot.
  if (first === 'report' && readServeOption(args, '--format') !== 'json') return false
  return true
}

/// Read a served option's value. `allowed()` has already proven the argv shape
/// (no positionals, every value-bearing option followed by a value that does
/// not start with '-'), so a token equal to the option name is always the
/// option and never someone's value.
export function readServeOption(args: string[], name: string): string | undefined {
  for (let i = 1; i < args.length; i++) {
    const token = args[i]!
    if (token === name) return args[i + 1]
    if (token.startsWith(`${name}=`)) return token.slice(name.length + 1)
  }
  return undefined
}

/// Opt-in by whichever client spawned this child. A partial answer is only
/// honest on a surface that renders the indicator, and each client holds its
/// OWN serve child: the desktop app sets this (app/electron/cli.ts) and shows
/// `indexing history · N/M files`; the Swift menubar, GNOME and Windows clients
/// do not, so their children keep the full cold parse until those UIs can label
/// a partial payload. Unset means "answer only with complete data".
export const SERVE_PROGRESSIVE_ENV = 'CODEBURN_SERVE_PROGRESSIVE'

/// The Swift menubar requests complete answers, so it never enters the
/// progressive first-paint or background-fill paths that schedule a collection.
/// Settle its first burst too, then only a substantially larger one. Compare
/// heap at the same point (after deriving an answer, before collection) so
/// repeatedly allocating the same scratch space cannot start a timer per poll.
export function createMenubarSettler(
  schedule: () => void,
  heapUsed = () => getHeapStatistics().used_heap_size,
): (args: string[]) => void {
  let nextHeap = 0
  return args => {
    if (process.env[SERVE_PROGRESSIVE_ENV] === '1') return
    if (args[0] !== 'status' || readServeOption(args, '--format') !== 'menubar-json') return
    const used = heapUsed()
    if (used < nextHeap) return
    nextHeap = used + SERVE_MEMORY_GROWTH_BYTES
    schedule()
  }
}

/// The range start a cold first paint of this request may be floored to, or
/// null when the request must not be answered partially (#1110).
///
/// Only `status --format menubar-json` qualifies, because it is the ONLY served
/// output that carries the `hydration` marker. Every other served command
/// (`models`/`sessions`/`spend` --format json ...) is a one-shot shape whose
/// consumer has no in-band way to tell a partial answer from a final one, so it
/// keeps the full parse. Explicit `--day`/`--from`/`--to`/`--days` are excluded
/// for the same reason the TUI excludes them: the floor is derived from a named
/// period, and a custom range is a deliberate question that deserves a real
/// answer.
export function coldFirstPaintRangeStart(
  args: string[],
  rangeForPeriod: (period: string) => { range: { start: Date } },
): Date | null {
  if (process.env[SERVE_PROGRESSIVE_ENV] !== '1') return null
  if (args[0] !== 'status') return null
  if (readServeOption(args, '--format') !== 'menubar-json') return null
  for (const flag of ['--day', '--from', '--to', '--days']) {
    if (readServeOption(args, flag) !== undefined) return null
  }
  // Mirrors the `status` --period default in main.ts.
  const period = readServeOption(args, '--period') ?? 'today'
  try {
    return rangeForPeriod(period).range.start
  } catch {
    return null
  }
}

/// The request id of a protocol line, without committing to handling it. The
/// client's watchdog is a NO-OUTPUT timer, so a request waiting behind the
/// background fill has to be heartbeated by id before its turn comes.
function peekRequestId(line: string): string | number | null {
  try {
    const id = (JSON.parse(line) as { id?: unknown } | null)?.id
    return typeof id === 'string' || typeof id === 'number' ? id : null
  } catch {
    return null
  }
}

class ExitSignal extends Error {
  constructor(public readonly code: number) { super(`exit ${code}`) }
}

function chunkToString(chunk: unknown, encoding: unknown): string {
  if (typeof chunk === 'string') return chunk
  if (chunk instanceof Uint8Array) {
    return Buffer.from(chunk).toString(typeof encoding === 'string' ? encoding as BufferEncoding : 'utf8')
  }
  return String(chunk)
}

function finishWrite(rest: unknown[]): void {
  const callback = rest[rest.length - 1]
  if (typeof callback === 'function') (callback as () => void)()
}

/// Run one argv through a fresh program, capturing command stdout for the
/// final response and forwarding command stderr as progress. process.exit
/// inside a handler is converted to a thrown ExitSignal so a failing request
/// can never take the server down.
export async function runCaptured(
  buildProgram: () => Command,
  args: string[],
  onProgress: (progress: string) => void,
): Promise<{ output: string; code: number }> {
  const chunks: string[] = []
  const originalWrite = process.stdout.write.bind(process.stdout)
  const originalErrorWrite = process.stderr.write.bind(process.stderr)
  const originalExit = process.exit.bind(process)

  process.stdout.write = ((chunk: unknown, ...rest: unknown[]) => {
    chunks.push(chunkToString(chunk, rest[0]))
    finishWrite(rest)
    return true
  }) as typeof process.stdout.write
  process.stderr.write = ((chunk: unknown, ...rest: unknown[]) => {
    const progress = chunkToString(chunk, rest[0])
    if (progress) onProgress(progress)
    finishWrite(rest)
    return true
  }) as typeof process.stderr.write
  process.exit = ((code?: number) => { throw new ExitSignal(code ?? 0) }) as typeof process.exit

  try {
    const program = buildProgram()
    program.exitOverride()
    await program.parseAsync(['node', 'codeburn', ...args])
    return { output: chunks.join(''), code: 0 }
  } catch (err) {
    if (err instanceof ExitSignal) return { output: chunks.join(''), code: err.code }
    throw err
  } finally {
    process.stdout.write = originalWrite
    process.stderr.write = originalErrorWrite
    process.exit = originalExit
  }
}

/// A cheap per-request fingerprint for the configuration that affects query
/// rendering and aggregation. Hashing the small config file tracks effective
/// content rather than filesystem churn: a byte-identical rewrite keeps the
/// memo hot, while any real change invalidates immediately. A missing config
/// is a stable state; every other read failure fails closed (no memo reuse).
async function getConfigFingerprint(): Promise<string | null> {
  const names = await codexSessionIndexFingerprint()
  if (names === null) return null
  const path = getConfigFilePath()
  try {
    const content = await readFile(path)
    const digest = createHash('sha256').update(content).digest('hex')
    return `${path}\u0000sha256:${digest}\u0000codex-names:${names}`
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return `${path}\u0000missing\u0000codex-names:${names}`
    return null
  }
}

/// Watch every provider's probe roots (the same paths codeburn doctor reports
/// as "where discovery looks") so the parse-reuse validator can answer "did
/// any session data change since T?" without a stat sweep. macOS fs.watch
/// rides FSEvents and supports recursive directory watches. A probe failure or
/// a watch failure for an existing root disables event-driven reuse for this
/// generation; a root absent at setup is rechecked by the parser's hard cap.
type RootWatcherState = {
  startedAt: number
  /// The roots actually armed. A path outside them has no event source, so the
  /// incremental sweep must not trust anything it remembered about it.
  roots: string[]
  lastEventAt: () => number
  changedSince: (sinceTs: number) => string[] | null
  healthy: () => boolean
  close: () => void
}

// Past this many distinct changed paths the watcher stops naming them and every
// event becomes unscoped, so a burst of churn costs one verdict instead of an
// unbounded map and a stat storm.
const MAX_TRACKED_PATHS = 512
const MS_PER_DAY = 24 * 60 * 60 * 1000
// Changed paths are only useful while some memo could still be reused; past the
// parser's validated-reuse cap they are dead weight.
const WATCHER_PATH_RETENTION_MS = 5 * 60 * 1000

/// The days a changed file can possibly contribute turns to, as a timestamp
/// span. A session transcript is opened when its session starts and appended to
/// until it ends, so the days it can hold are the ones between its creation and
/// its last write. One day of slack below covers a file created just after local
/// midnight whose first turns are stamped on the previous day, and the same
/// conservative widening a provider with a coarse clock would need.
///
/// This is a stat-only rule: a file rewritten with BACKDATED content that its
/// birth time does not cover is outside it. The five-minute reuse cap in
/// parser.ts remains the backstop for that, exactly as it is for a missed
/// filesystem event.
export function fileDaySpan(
  info: { birthtimeMs: number; mtimeMs: number },
  startOfDay: (ms: number) => number = ms => {
    const d = new Date(ms)
    return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
  },
): { startMs: number; endMs: number } {
  const first = Math.min(info.birthtimeMs, info.mtimeMs)
  return { startMs: startOfDay(first) - MS_PER_DAY, endMs: startOfDay(info.mtimeMs) + MS_PER_DAY - 1 }
}

const daySpanMemo = new Map<string, { mtimeMs: number; span: { startMs: number; endMs: number } }>()

function statDaySpan(path: string): { startMs: number; endMs: number } | null {
  let info: ReturnType<typeof statSync>
  try {
    info = statSync(path)
  } catch {
    // Deleted or unreadable: nothing proves which days it held.
    return null
  }
  const hit = daySpanMemo.get(path)
  if (hit && hit.mtimeMs === info.mtimeMs) return hit.span
  const span = fileDaySpan(info)
  if (daySpanMemo.size > MAX_TRACKED_PATHS) daySpanMemo.clear()
  daySpanMemo.set(path, { mtimeMs: info.mtimeMs, span })
  return span
}

export function classifyRootReuse(
  sinceTs: number,
  state: { startedAt: number; lastEventAt: number; healthy: boolean; changedSince?: (sinceTs: number) => string[] | null },
  // The span the reusable result covers. Given, an event is only disqualifying
  // when the changed file's own days reach into it: a finalized past range is
  // not re-derived because an agent wrote a session file today.
  range?: { startMs: number; endMs: number },
  daySpanOf: (path: string) => { startMs: number; endMs: number } | null = statDaySpan,
): ParseReuseValidation {
  // A known event is conclusive even if watcher coverage degraded afterward.
  // Unknown means only that no dirty evidence exists and cleanliness cannot be
  // established for the whole interval.
  if (state.lastEventAt >= sinceTs) {
    if (!range) return 'dirty'
    const changed = state.changedSince?.(sinceTs)
    if (!changed) return 'dirty'
    for (const path of changed) {
      const span = daySpanOf(path)
      if (!span || (span.startMs <= range.endMs && span.endMs >= range.startMs)) return 'dirty'
    }
  }
  if (!state.healthy || sinceTs < state.startedAt) return 'unknown'
  return 'clean'
}

async function startRootWatchers(): Promise<RootWatcherState | null> {
  let lastEventAt = 0
  let healthy = true
  let closed = false
  const watchers: FSWatcher[] = []
  const armedRoots: string[] = []
  // Changed paths, newest write per path, for day-scoped invalidation. An event
  // that arrives without a filename, or one past the tracking bound, leaves
  // `unscopedAt` behind: from then on nothing older than it can be day-scoped.
  const changed = new Map<string, number>()
  let unscopedAt = 0
  const note = (root: string, filename: string | Buffer | null): void => {
    const name = typeof filename === 'string' ? filename : null
    // SQLite rewrites the shared-memory index when a database is READ, so a
    // provider DB under a watched root reported a change every time codeburn
    // itself opened it - this process invalidating the memo it had just
    // produced, on every request, forever. Real writes still land in the
    // database or its WAL, both of which stay watched.
    if (name?.endsWith('-shm')) return
    lastEventAt = Date.now()
    if (!name) { unscopedAt = lastEventAt; return }
    const path = join(root, name)
    if (!changed.has(path) && changed.size >= MAX_TRACKED_PATHS) { unscopedAt = lastEventAt; return }
    changed.set(path, lastEventAt)
  }
  const changedSince = (sinceTs: number): string[] | null => {
    if (unscopedAt >= sinceTs) return null
    const paths: string[] = []
    for (const [path, at] of changed) {
      // Older than any reuse this validator can bless; drop it rather than
      // letting the map grow for the life of the process.
      if (at < Date.now() - WATCHER_PATH_RETENTION_MS) { changed.delete(path); continue }
      if (at >= sinceTs) paths.push(path)
    }
    return paths
  }
  try {
    const { getAllProviders } = await import('./providers/index.js')
    const providers = await getAllProviders()
    const roots = new Set<string>()
    for (const provider of providers) {
      if (!provider.probeRoots) continue
      try {
        for (const root of await provider.probeRoots()) roots.add(root.path)
      } catch {
        // An unknown probe result could hide an existing input root, so no
        // global all-roots-quiet claim is safe for this watcher generation.
        healthy = false
      }
    }
    for (const root of roots) {
      // A root we refuse to open contributes no sessions, so nothing about it
      // can go stale; watching it would hang this loop the way opening it does.
      if (isPathBlocked(root)) continue
      let info: Awaited<ReturnType<typeof stat>>
      try {
        info = await stat(root)
      } catch (err) {
        // An absent discovery root contains no sessions at arm time. If it is
        // created later there is no child watcher to see that creation, so the
        // parser's hard reuse cap remains the eventual revalidation backstop.
        // Other stat failures mean an existing input could be uncovered.
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') healthy = false
        continue
      }
      try {
        const watcher = watch(root, { recursive: info.isDirectory() }, (_event, filename) => { note(root, filename) })
        watcher.on('error', () => { healthy = false })
        watchers.push(watcher)
        armedRoots.push(root)
      } catch {
        // stat proved this input exists, so failing to arm it invalidates the
        // global quiet predicate even when other roots remain watched.
        healthy = false
      }
    }
  } catch {
    // Discovery itself failed. Existing watchers are still closed normally,
    // but they cannot validate reuse for an incomplete root set.
    healthy = false
  }
  if (watchers.length === 0) return null

  // Coverage begins only after at least one watcher has been successfully
  // armed. A parse performed while provider probing/stat/watch setup was in
  // flight must not be blessed retroactively as watched.
  const startedAt = Date.now()
  return {
    startedAt,
    roots: armedRoots,
    lastEventAt: () => lastEventAt,
    changedSince,
    healthy: () => healthy && !closed,
    close: () => {
      if (closed) return
      closed = true
      for (const w of watchers) w.close()
    },
  }
}

/** The way of the requests to the usage database, with what is counted of it and the check of its answers. */
async function startDatabaseRoute(buildProgram: () => Command, busy: () => boolean) {
  const { askDatabase, takes } = await import('./db/route.js')
  const { count, flushCounts } = await import('./db/counts.js')
  const { answerChecks, checksAnswers } = await import('./db/sample.js')
  const { databaseFigures } = await import('./db/standing.js')
  const checks = checksAnswers() ? answerChecks(busy) : undefined
  return {
    takes,
    ask: (args: string[], firstLook?: Promise<void>, inPieces?: boolean) => askDatabase(buildProgram, args, firstLook, inPieces),
    /** Not for a question that is asked again after the first fill. */
    left(reason: RouteReason) {
      // Switched off, nothing is counted: that is no failure of the database.
      if (reason !== 'off') count(`logs.${reason}`)
    },
    /** After the reply. */
    check(args: string[], { output, asOf, made, part }: Extract<Awaited<ReturnType<typeof askDatabase>>, { source: 'database' }>) {
      count('database')
      if (!part) checks?.add({ args, output, asOf, made })
    },
    figures: databaseFigures,
    end() {
      checks?.stop()
      flushCounts()
    },
  }
}

export async function runStdioServe(buildProgram: () => Command): Promise<void> {
  // Every stderr write becomes a progress frame below, so the project-filter
  // warning has to stay quiet for the life of this process.
  suppressProjectFilterWarnings()
  // Panel bursts (the app fetching every panel for one period) reuse a parse
  // whose through-now range end differs by less than this window, instead of
  // re-running the discovery sweep per panel. Serve-only: one-shot CLI runs
  // never set this, so their results stay byte-exact.
  if (!process.env['CODEBURN_PARSE_BURST_MS']) process.env['CODEBURN_PARSE_BURST_MS'] = '10000'
  // This process is the one producer allowed to answer partially, because its
  // clients poll and therefore converge. The marker makes every menubar payload
  // it emits carry `hydration` — including the warm ones, which report
  // `complete: true` — so a consumer never has to infer completeness from a
  // missing field within a single source.
  process.env[SERVE_HYDRATION_ENV] = '1'
  // Shard publication is coalesced for this process only: one-shot CLI runs
  // keep writing the cache immediately. The flush below is the shutdown half
  // of that contract.
  const { setShardPublishCoalescing } = await import('./parser.js')
  setShardPublishCoalescing(true)
  // Event-driven reuse: while no watched session root has changed, a previous
  // parse stays valid past the burst window (capped in parser.ts, so a missed
  // filesystem event self-heals within minutes). This is what turns a warm
  // no-change fetch into a no-op instead of a stat sweep.
  let rootReuseValidation: ((sinceTs: number) => ParseReuseValidation) | null = null
  // Mutable object properties keep cleanup visible to TypeScript even though
  // setup assigns them from an asynchronous continuation.
  const watcherLifecycle: {
    state: RootWatcherState | null
    resetValidator: (() => void) | null
  } = { state: null, resetValidator: null }
  const watcherSetup = startRootWatchers().then(async (w) => {
    watcherLifecycle.state = w
    if (!w) return
    const { setParseReuseValidator, setSweepWatchSource } = await import('./parser.js')
    // Clean means: the watchers were already armed when the parse happened,
    // and no filesystem event has landed since. lastEventAt of 0 is a quiet
    // system (clean for anything parsed after arming), not an unknown.
    const validate = (sinceTs: number, range?: { startMs: number; endMs: number }): ParseReuseValidation => classifyRootReuse(sinceTs, {
      startedAt: w.startedAt,
      lastEventAt: w.lastEventAt(),
      healthy: w.healthy(),
      changedSince: w.changedSince,
    }, range)
    rootReuseValidation = validate
    setParseReuseValidator(validate)
    // Same watcher, finer grain: the discovery sweep reuses the listing and
    // fingerprint of every path no event has named, instead of re-reading the
    // whole corpus on each poll.
    setSweepWatchSource({ startedAt: w.startedAt, roots: w.roots, healthy: w.healthy, changedSince: w.changedSince })
    watcherLifecycle.resetValidator = () => { setParseReuseValidator(null); setSweepWatchSource(null) }
  }).catch(() => {
    watcherLifecycle.state?.close()
    watcherLifecycle.state = null
  })

  // Output-level memo: an identical panel query while the roots are quiet
  // returns the previous stdout verbatim - the aggregation work is skipped
  // too, not just the parse. Session data uses the same event-or-cap rule as
  // parse reuse; config.json is fingerprinted on every request because it can
  // change rendering without touching a provider root.
  const OUTPUT_MEMO_CAP_MS = 5 * 60 * 1000
  const outputMemo = new Map<string, OutputMemoEntry>()
  // Advances once per answer this process derives; a memo hit re-serves the
  // stamp its output was derived under.
  let generationCounter = 0
  let observedConfigFingerprint: string | null | undefined
  if (process.stdin.isTTY) {
    process.stderr.write('codeburn serve speaks JSON over stdio and exists for the desktop app to hold warm.\nNothing interactive happens here; press Ctrl+C to exit.\n')
  }
  // Keep the protocol transport anchored to the real stdout. runCaptured()
  // temporarily replaces process.stdout.write to collect command output; a
  // dynamic lookup here would swallow progress frames into the final payload.
  const protocolWrite = process.stdout.write.bind(process.stdout)
  const write = (value: unknown): void => { protocolWrite(JSON.stringify(value) + '\n') }
  write({ ready: true, pid: process.pid })

  // What this resident child costs, riding along on the answers it already
  // sends. The desktop app cannot measure it: serve is a plain CLI child, so it
  // is absent from Electron's app.getAppMetrics(). The parent turns these into
  // bucket labels for its consent-gated app_close event; the numbers themselves
  // go no further than the pipe.
  let peakRss = 0
  const serveUsage = (): { cpuSec: number; rssMb: number; database?: Figures } => {
    const rss = process.memoryUsage().rss
    if (rss > peakRss) peakRss = rss
    const cpu = process.cpuUsage()
    return { cpuSec: (cpu.user + cpu.system) / 1e6, rssMb: Math.round(peakRss / (1024 * 1024)) }
  }

  // Memory guard: a resident process accumulates parse memos that a one-shot
  // CLI never lives long enough to hold (up to 10 entries of full
  // ProjectSummary trees, the parsed cache object, up to 32 memoized answers).
  // Under pressure, drop them; the next request re-parses once (seconds),
  // which beats an aborted child. The child itself never exits here, so the
  // client's death counter is untouched.
  const readMemory = (): ServeMemoryReading => {
    const { used_heap_size, heap_size_limit } = getHeapStatistics()
    const rss = process.memoryUsage().rss
    if (rss > peakRss) peakRss = rss
    return { usedHeap: used_heap_size, heapLimit: heap_size_limit, rss }
  }
  const shedIfPressured = async (heapFraction?: number): Promise<void> => {
    const { pressure, reading: { rss } } = await serveMemoryPressureAfterCollect(readMemory, lastClearRss, heapFraction)
    if (pressure === 'heap') outputMemo.clear()
    if (pressure) {
      await releaseResidentMemos()
      lastClearRss = rss
    } else if (rss <= SERVE_MAX_RSS_BYTES) {
      lastClearRss = 0
    }
  }

  // Strict serialization: each request chains on the previous one.
  let queue: Promise<void> = Promise.resolve()

  // A Cursor sync a request left running applies its download between two
  // requests, and nothing derived before it is served again. The import store
  // sits under no watched root, so the watchers would not notice it.
  const { setCursorImportRunner } = await import('./cursor-sync.js')
  const { clearSessionCache } = await import('./parser.js')
  setCursorImportRunner(apply => {
    const applied = queue.then(async () => {
      const result = await apply()
      outputMemo.clear()
      clearSessionCache()
      return result
    })
    queue = applied.then(() => undefined, () => undefined)
    return applied
  })

  // Folders macOS held back can be looked into from now on. Nothing made without them is served again.
  onceLetIn(() => { queue = queue.then(() => { outputMemo.clear(); clearSessionCache() }) })

  const held = () => (holdsBackNow() || readWorkerNote()?.held) && { held: true }

  // Progressive cold start (#1110). Ids of requests received but not yet
  // answered, so work that holds the queue can heartbeat them.
  const awaiting = new Set<string | number>()
  const beat = (progress: string): void => {
    for (const id of awaiting) write({ id, progress })
  }
  // Cold detection runs at most once per paintable request until it answers
  // "warm"; from then on this child is warm for good and every request takes
  // the ordinary full path.
  let firstPaintSettled = false
  const database = databaseUsed() ? await startDatabaseRoute(buildProgram, () => awaiting.size > 0).catch(() => undefined) : undefined
  // Typed in a terminal, or told not to by whoever measures or answers beside another one, this server starts no worker.
  const host = database && !process.stdin.isTTY && process.env['CODEBURN_DB_BACKGROUND'] !== '0' ? (await import('./db/host.js')).workerHost() : undefined
  // The first questions wait for it: whoever reads the logs instead holds them from then on.
  let firstLook = host?.early(FIRST_LOOK_MS)
  void firstLook?.then(() => { firstLook = undefined })
  // Since its last answer nothing said that the database cannot be used.
  let databaseAnswers = false
  // The second server of the app, for what the database does not answer. It gives way to everything else.
  const beside = process.env['CODEBURN_SERVE_LOGS'] === '1'
  if (beside) try { setPriority(constants.priority.PRIORITY_BELOW_NORMAL) } catch { /* It runs like any other. */ }
  const heavy = host || beside ? await import('./db/heavy.js') : undefined
  const logs = beside ? heavy!.besideDatabase(() => awaiting.size === 0, () => { process.stdin.destroy(); rl.close() }) : undefined
  let fillTimer: ReturnType<typeof setTimeout> | undefined
  let filling = false
  /// Between two questions. The sooner the database is filled, the shorter everything comes from the logs.
  const makeRoom = (): Promise<void> => (queue = queue.then(() => releaseResidentMemos(true)).catch(() => undefined))
  /// Once the user has a full answer.
  const startWorker = (): void => {
    if (!filling) host?.begin(makeRoom)
  }

  /// Pass over the heap again a minute from now, and keep passing while each
  /// one is still handing pages back. Queued, so a collection cannot land
  /// inside a request; unref'd, so it cannot hold this child open past its app.
  let settling = false
  const scheduleSettlingCollection = (pass = 0): void => {
    if (settling || pass >= RELEASE_SETTLE_PASSES) return
    settling = true
    const timer = setTimeout(() => {
      queue = queue.then(async () => {
        settling = false
        const before = process.memoryUsage().rss
        await collectGarbage()
        if (before - process.memoryUsage().rss >= RELEASE_SETTLE_MIN_GAIN_BYTES) scheduleSettlingCollection(pass + 1)
      })
    }, RELEASE_SETTLE_MS)
    timer.unref?.()
  }

  const settleMenubar = createMenubarSettler(scheduleSettlingCollection)

  // An answer of the database takes little memory, but V8 lets what it leaves behind lie until it is several times that. So a server that
  // read no logs stays small. In one that did, a collection takes longer than it is worth.
  let tidyHeap = 0
  // The same within an answer: the heap may grow by a quarter before V8 looks what of it is still used. The reader of the logs needs its speed.
  let slowly = false
  const growSlowly = (wanted: boolean): void => {
    if (wanted !== slowly) setFlagsFromString(`--heap-growing-percent=${wanted ? 25 : 0}`)
    slowly = wanted
  }
  const tidyUp = async (): Promise<void> => {
    const { heapUsed } = process.memoryUsage()
    tidyHeap = Math.min(tidyHeap, heapUsed)
    if (heapUsed - tidyHeap < TIDY_AFTER_BYTES || heapUsed > TIDY_UP_TO_BYTES) return
    await collectGarbage(true)
    tidyHeap = process.memoryUsage().heapUsed
  }

  // The other half of the first paint: the same request, unfloored. It is an
  // ordinary parse, so what it writes to the session and daily caches is
  // exactly what a full cold parse would have written — the paint only
  // sequenced those files behind the answer, it never dropped them. Killed
  // mid-fill, nothing is stamped complete and the next launch re-enters cold.
  const scheduleBackgroundFill = (args: string[]): void => {
    if (fillTimer) return
    filling = true
    const delayMs = Number(process.env['CODEBURN_SERVE_FILL_DELAY_MS']) || DEFAULT_FILL_DELAY_MS
    fillTimer = setTimeout(() => {
      queue = queue.then(async () => {
        const { isColdCacheOnDisk } = await import('./session-cache.js')
        // A request that landed in front of the fill may already have done the
        // full parse (only the menubar payload is ever floored) — then there is
        // nothing left to fill, but the cold start is over just the same, so the
        // release below still runs.
        if (await isColdCacheOnDisk()) {
          const { startProgressKeepalive, stopProgressKeepalive } = await import('./parser.js')
          startProgressKeepalive()
          const startedAt = Date.now()
          try {
            const { output, code } = await runCaptured(buildProgram, args, beat)
            const fingerprint = await getConfigFingerprint()
            // Memoized so the poll that follows the fill answers instantly with
            // the converged payload instead of re-deriving it.
            if (code === 0 && fingerprint !== null) {
              outputMemo.set(outputMemoKey(args), createOutputMemoEntry(startedAt, Date.now(), output, fingerprint, { n: ++generationCounter, at: new Date().toISOString() }))
            }
          } catch {
            // Best effort. A failed fill leaves the cache incomplete, which is
            // exactly the state the next cold start knows how to resume from.
          } finally {
            stopProgressKeepalive()
          }
        }
        // The cold start's whole product is on disk: the daily cache holds the
        // per-day summaries and the session cache holds the per-call detail,
        // and the answers already derived are in the output memo above. What
        // stays in memory otherwise is the detail those summaries were derived
        // FROM — an unscoped SessionCache the load memo then serves to every
        // later request, whatever range it asked for, plus the lifetime
        // ProjectSummary trees the parse memo keeps with no sweep to retire
        // them once requests stop. A poll needs neither: it re-reads the month
        // shards its own range covers. Measured on a cold start over a 170MB
        // shard set, holding them was 2198MB resident at idle against 364MB of
        // live heap — and the pages only go back with the collection the
        // release ends in.
        await releaseResidentMemos(host !== undefined)
        scheduleSettlingCollection()
        filling = false
        startWorker()
      })
    }, delayMs)
    // The app owning this child is gone once stdin closes; an unstarted fill
    // must not keep the process alive past that.
    fillTimer.unref?.()
  }

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
  rl.on('line', (line) => {
    const trimmed = line.trim()
    if (!trimmed) return
    const waitingId = peekRequestId(trimmed)
    if (waitingId !== null) awaiting.add(waitingId)
    queue = queue.then(async () => {
      let request: unknown
      try {
        request = JSON.parse(trimmed)
      } catch {
        write({ id: null, ok: false, error: 'malformed request line' })
        return
      }
      if (!isServeRequest(request)) {
        write({ id: (request as { id?: unknown })?.id ?? null, ok: false, error: 'malformed request' })
        return
      }
      const served = allowed(request.args)
      // Routing signal, not a failure: the client falls back to a spawn.
      const refuse = (from = {}) => write({ id: request.id, ok: false, refused: true, error: 'command not served', ...from })
      if (!served && !allowed(request.args, true)) {
        refuse()
        return
      }
      const configFingerprint = await getConfigFingerprint()
      if (observedConfigFingerprint !== undefined && configFingerprint !== observedConfigFingerprint) {
        outputMemo.clear()
      }
      observedConfigFingerprint = configFingerprint
      // A permission or transient read failure must shorten reuse, never make
      // an old result look current.
      if (configFingerprint === null) outputMemo.clear()

      growSlowly(database?.takes(request.args) === true && process.memoryUsage().heapUsed < TIDY_UP_TO_BYTES)
      const ask = () => database?.ask(request.args, firstLook, request.beside === true)
      let routed = await ask()
      if (routed && routed.source !== 'database' && request.later !== false && host?.fills()) {
        startWorker()
        if (request.beside === true && (served || database!.takes(request.args))) {
          const day = request.later === true || request.background === true ? undefined : firstDay(request.args)
          if (day) host.wants(day)
          write({ id: request.id, ok: false, beside: true, later: true, fills: true, error: 'a question for the database, once it is filled', source: routed.source, reason: 'reason' in routed ? routed.reason : undefined, ...held() })
          return
        }
        if (request.beside !== true) {
          for (const until = performance.now() + FILL_MS; host.fills() && !process.stdin.readableEnded && performance.now() < until;) {
            beat('reads the logs into the database\n')
            await new Promise(resolve => setTimeout(resolve, FILL_LOOK_MS))
          }
          routed = await ask()
        }
      }
      if (routed?.source === 'database') {
        const letGo = !databaseAnswers && request.beside === true && process.memoryUsage().rss > BESIDE_FILL_BYTES / 2
        databaseAnswers = true
        const { source, output, asOf, made } = routed
        // `state`: answers with the same one tell of the same state of the database, so they can be shown together.
        write({ id: request.id, ok: true, output, generation: { n: ++generationCounter, at: asOf }, usage: serveUsage(), source, asOf, state: made.generation, ...held() })
        database!.check(request.args, routed)
        startWorker()
        // What it read from the logs until now is for the other server from here on.
        if (letGo) await releaseResidentMemos(true)
        else await tidyUp()
        return
      }
      growSlowly(!!host && !databaseAnswers && heavy!.fullPassRuns())
      const reason = routed && 'reason' in routed ? routed.reason : undefined
      if (reason) database!.left(reason)
      if (reason && !ONE_QUESTION.has(reason)) databaseAnswers = false
      // The app has another server for the logs. This one then never holds them, and has its next answer at once.
      const standing = request.beside === true && !databaseAnswers && request.later === true ? await host?.standing() : undefined
      const later = standing === 'due' || request.beside === true && request.later !== false && (served || database?.takes(request.args) === true)
        && readsManyMonths(request.args) && host?.readsAll() === true
      if (!served && !later) {
        refuse(routed)
        return
      }
      if (later || standing || request.beside === true && databaseAnswers) {
        write({ id: request.id, ok: false, beside: true, ...(later && { later }), error: 'a question for the logs', source: routed?.source, reason, ...held() })
        return
      }
      await logs?.enter(scansTranscripts(request.args), () => beat('waits for another program of CodeBurn\n'))
      const fromLogs = async (generation: ServeGeneration) => routed && { usage: { ...serveUsage(), database: await database!.figures() }, ...routed, asOf: generation.at, ...held() }

      const memoKey = outputMemoKey(request.args)
      const memoHit = outputMemo.get(memoKey)
      if (
        configFingerprint !== null
        && memoHit?.configFingerprint === configFingerprint
        && Date.now() - memoHit.createdAt < OUTPUT_MEMO_CAP_MS
        && rootReuseValidation?.(memoHit.validatedFrom) === 'clean'
      ) {
        write({ id: request.id, ok: true, output: memoHit.output, generation: memoHit.generation, usage: serveUsage(), ...await fromLogs(memoHit.generation) })
        return
      }
      // Progressive cold start (#1110): on a cold cache the menubar payload is
      // answered from the files the requested period can actually show, and the
      // rest are indexed behind it. Same cold test as the TUI (session-cache
      // envelope missing or complete !== true), same floor, and the answer says
      // so in-band via `hydration.complete: false`.
      const paintFrom = firstPaintSettled ? null : coldFirstPaintRangeStart(request.args, getDateRange)
      let floor: Date | null = null
      if (paintFrom) {
        const { isColdCacheOnDisk } = await import('./session-cache.js')
        floor = await isColdCacheOnDisk() ? paintFrom : null
        firstPaintSettled = true
        // A warm start has no fill behind it to release after, but it has the
        // same opening burst, and V8 sits on those pages just the same: 900MB
        // resident against 356MB of live heap, with nothing further returned
        // across ten minutes of idle. Nothing is dropped here — only collected.
        if (!floor) scheduleSettlingCollection()
      }
      // Heartbeat the WHOLE request, not just its parse: the aggregation and
      // payload serialization after a parse measured ~8s of further silence, and
      // it lands back-to-back with the parse's own quiet stretches. Wrapping
      // here (rather than at each command's exits) covers every served command
      // at one seam, and runCaptured routes the beats out as progress frames.
      // Checked before the work as well as after it: what the last request
      // left behind plus what this one allocates is what has to fit.
      await shedIfPressured(startHeapFraction(request.args))
      const { startProgressKeepalive, stopProgressKeepalive, withColdFirstPaintFloor } = await import('./parser.js')
      startProgressKeepalive()
      try {
        const parseStartedAt = Date.now()
        const run = () => runCaptured(
          buildProgram,
          request.args,
          progress => write({ id: request.id, progress }),
        )
        let deferredFiles = 0
        let result: Awaited<ReturnType<typeof run>>
        if (floor) {
          const painted = await withColdFirstPaintFloor(floor, run)
          deferredFiles = painted.deferredFiles
          result = painted.result
        } else {
          result = await run()
        }
        const { output, code } = result
        const generation: ServeGeneration = { n: ++generationCounter, at: new Date().toISOString() }
        if (code === 0) {
          // A partial answer is never memoized. The roots stay quiet while the
          // fill converges, so a memo hit would pin the client to the first
          // paint for the whole memo cap.
          //
          // Same invariant, stated generally: nothing DELIBERATELY DEFERRED
          // may enter this memo. A deferred answer is stale by construction
          // and the event that would retire it has already landed, so the
          // reuse check below it stays 'clean' and replays the stale payload
          // until the cap. The one deferral a served command had was the
          // status snapshot's settle window; main.ts now bypasses the whole
          // snapshot path in this process (SERVE_HYDRATION_ENV), so the only
          // remaining deferral is the cold first paint, counted right here.
          // Any future debounce must either be bypassed in serve too or
          // surface a count like `deferredFiles` for this gate.
          if (configFingerprint !== null && deferredFiles === 0) {
            outputMemo.set(memoKey, createOutputMemoEntry(parseStartedAt, Date.now(), output, configFingerprint, generation))
          }
          if (outputMemo.size > 32) {
            const oldest = [...outputMemo.entries()].sort((a, b) => a[1].createdAt - b[1].createdAt)[0]
            if (oldest) outputMemo.delete(oldest[0])
          }
          write({ id: request.id, ok: true, output, generation, usage: serveUsage(), ...await fromLogs(generation) })
          if (deferredFiles > 0) scheduleBackgroundFill(request.args)
          else {
            settleMenubar(request.args)
            startWorker()
          }
        }
        else write({ id: request.id, ok: false, error: `exit ${code}`, output })
      } catch (err) {
        write({ id: request.id, ok: false, error: err instanceof Error ? err.message : String(err) })
      } finally {
        stopProgressKeepalive()
      }
      if (host && !databaseAnswers && process.memoryUsage().rss > BESIDE_FILL_BYTES && heavy!.fullPassRuns()) await releaseResidentMemos(true)
      else await shedIfPressured()
    }).finally(() => {
      if (waitingId !== null) awaiting.delete(waitingId)
    })
  })

  // The app owns this process: stdin closing (or failing) means the app is
  // gone. Always release FSEvents handles and the module-global validator;
  // otherwise an existing Claude root keeps a naturally closed child alive.
  const transportClosed = new Promise<void>((resolve) => {
    rl.once('close', resolve)
    process.stdin.once('end', resolve)
    process.stdin.once('error', resolve)
  })
  try {
    await transportClosed
  } finally {
    rl.close()
    // Drain the in-flight request BEFORE returning. The caller exits the process
    // once this resolves, and runCaptured() has process.exit monkeypatched into
    // a thrown ExitSignal - returning mid-request would lose that request's
    // response frame and turn a clean exit into a failure.
    //
    // Bounded, because the app is already gone and this child must not become
    // the orphan the drain was added to prevent. The bound is generous: no
    // legitimate request answered at EOF comes close to it, and an ASYNC-wedged
    // one is released cleanly here. Note the ceiling: a parse wedged in a
    // SYNCHRONOUS loop never yields to this timer, or to any other JS path -
    // only a signal can end that process.
    const drainMs = Number(process.env['CODEBURN_SERVE_DRAIN_MS']) || DEFAULT_DRAIN_MS
    let drainTimer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([queue, new Promise<void>(resolve => { drainTimer = setTimeout(resolve, drainMs) })])
    clearTimeout(drainTimer)
    host?.end()
    database?.end()
    logs?.end()
    // Publish whatever the coalescing window still holds. Bounded for the same
    // reason the drain is, and non-fatal: an unpublished window costs the next
    // start a re-parse of those appends, never a wrong number.
    let flushTimer: ReturnType<typeof setTimeout> | undefined
    const { flushPendingShardPublish } = await import('./parser.js')
    await Promise.race([
      flushPendingShardPublish().catch(() => undefined),
      new Promise<void>(resolve => { flushTimer = setTimeout(resolve, drainMs) }),
    ])
    clearTimeout(flushTimer)
    // Bounded and non-fatal for the same reason the drain is: the app is gone,
    // and cleanup that hangs (watcher discovery on a stalled mount) or throws
    // must not stop this child from reaching its exit.
    let watcherTimer: ReturnType<typeof setTimeout> | undefined
    await Promise.race([
      watcherSetup.catch(() => undefined),
      new Promise<void>(resolve => { watcherTimer = setTimeout(resolve, Math.min(drainMs, WATCHER_CLOSE_MS)) }),
    ])
    clearTimeout(watcherTimer)
    rootReuseValidation = null
    try {
      watcherLifecycle.resetValidator?.()
    } finally {
      watcherLifecycle.state?.close()
    }
  }
}
