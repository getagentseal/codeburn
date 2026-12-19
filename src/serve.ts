import { existsSync, statSync, watch, type FSWatcher } from 'fs'
import { readFile, stat } from 'fs/promises'
import { join } from 'path'
import { createHash } from 'crypto'
import { spawn, type ChildProcess } from 'child_process'
import { constants, setPriority } from 'os'
import { createInterface } from 'readline'
import { getHeapStatistics } from 'v8'

import type { Command } from 'commander'
import { getDateRange, parseDayFlag, parseDaysFlag, periodInfoFromQuery } from './cli-date.js'
import { getConfigFilePath, readConfig, type CodeburnConfig } from './config.js'
import type { ParseReuseValidation } from './parser.js'
import type { FileFingerprint } from './session-cache.js'
import { archivePath, readSnapshot } from './archive/database.js'
import { archiveReadiness, keepDecodedTurns } from './archive/status.js'
import { readsArchive } from './archive/tools.js'
import { archiveAuto, archiveOnly, notebookBuilt, takeAnsweredAsOf, writeTripwire, writeTripwireOnExit } from './archive/only.js'
import { liveWriter, setCommandArgs, startWriterCandidate, writerWanted } from './archive/one-writer.js'
import { argvSummary, flushPhases, trace, traceError, traceOn, withTraceContext } from './archive/trace.js'
import { applyPricingConfig, getPricingGenerationKey, loadPricing } from './models.js'
import { getCodeburnCacheDir } from './cache-dir.js'
import { identityLogPath } from './claude-identity.js'
import { SERVE_HYDRATION_ENV } from './usage-aggregator.js'
import { suppressProjectFilterWarnings } from './project-filter-warnings.js'
import { isPathBlocked, isSqliteBusyError } from './sqlite.js'
import { codexSessionIndexFingerprint } from './codex-session-index.js'
import { shadowSettings, type ShadowCapture } from './shadow/capture.js'
import { buildingArchive, fallbackMaintenance, scheduleBuild, stopBuild } from './shadow/build.js'
import { compareStatus, type ShadowSample } from './shadow/compare.js'
import { archiveChangeNumber, inactivePoller, pollInputs, unchangedTails, type ArchiveAnswer } from './shadow/memo.js'
import { readSampler } from './shadow/sample.js'
import { flushComparisonsUntil } from './shadow/stats.js'
import { noteAnswer, noteServeRequest } from './archive/telemetry.js'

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
const SERVE_RSS_CLEAR_MARGIN_BYTES = 256 * 1024 * 1024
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
  if (reading.rss > maxRss && reading.rss > lastRssClear + SERVE_RSS_CLEAR_MARGIN_BYTES) return 'rss'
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
let collect: (() => void) | null | undefined
async function collectGarbage(): Promise<void> {
  if (collect === undefined) {
    try {
      const v8 = await import('v8')
      const vm = await import('vm')
      v8.setFlagsFromString('--expose-gc')
      collect = vm.runInNewContext('gc') as () => void
      v8.setFlagsFromString('--no-expose-gc')
    } catch {
      collect = null
    }
  }
  collect?.()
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
export async function releaseResidentMemos(): Promise<void> {
  const { clearSessionCache, flushPendingShardPublish } = await import('./parser.js')
  const { clearLoadCacheMemo } = await import('./session-cache.js')
  const { clearCodexMemCaches } = await import('./codex-cache.js')
  const { clearAntigravityCacheStates } = await import('./providers/antigravity.js')
  const { clearScanFileMemo } = await import('./optimize.js')
  const { releaseArchiveSums } = await import('./archive/status.js')
  const { releaseSettledPartials } = await import('./usage-aggregator.js')
  await flushPendingShardPublish()
  releaseArchiveSums()
  releaseSettledPartials()
  clearSessionCache()
  clearLoadCacheMemo()
  clearCodexMemCaches()
  clearAntigravityCacheStates()
  clearScanFileMemo()
  await collectGarbage()
}

// Idle recycle. The memos a burst of panel requests built stay resident after
// the burst, and V8 hands their pages back only on a later collection (measured
// on a 9.6k-file archive: 1.5GB resident after all twelve menu bar tabs, 377MB
// after a release and a collection a minute later). Once the requests have
// settled on the same few argv for this long, and the resident set is above the
// threshold, the memos are released between requests and the argv still being
// polled is answered again behind the client's back, so its next answer stays
// warm. The whole-payload memo is kept, so a repeat stays instant. Nothing is
// restarted: the client's pipe and the process stay as they are.
// CODEBURN_SERVE_IDLE_MS and CODEBURN_SERVE_IDLE_RSS_MB override both for tests.
const DEFAULT_SERVE_IDLE_MS = 5 * 60_000
const DEFAULT_SERVE_IDLE_RSS_MB = 1024

export type IdleRecycleOptions = { idleMs: number; rssBytes: number }

function idleRecycleOptions(): IdleRecycleOptions {
  const idle = Number(process.env['CODEBURN_SERVE_IDLE_MS'])
  const mb = Number(process.env['CODEBURN_SERVE_IDLE_RSS_MB'])
  return {
    idleMs: Number.isFinite(idle) && idle > 0 ? idle : DEFAULT_SERVE_IDLE_MS,
    rssBytes: (Number.isFinite(mb) && mb > 0 ? mb : DEFAULT_SERVE_IDLE_RSS_MB) * 1024 * 1024,
  }
}

/// Whether a request for an argv last asked for at `lastAt` widens what the
/// client is polling: a new argv, or one not asked for within the idle window.
export function widensWorkingSet(lastAt: number | undefined, now: number, idleMs: number): boolean {
  return lastAt === undefined || now - lastAt >= idleMs
}

export function idleRecycleDue(
  now: number,
  state: { lastWideAt: number; lastRecycleAt: number; rss: number; pending: number },
  { idleMs, rssBytes }: IdleRecycleOptions,
): boolean {
  return state.pending === 0 && now - state.lastWideAt >= idleMs && now - state.lastRecycleAt >= idleMs && state.rss >= rssBytes
}

/// What a recycle answers again behind the client's back: the badge poll and its today
/// companion, the status argv a quiet client repeats. `polled` is newest last. A tab the
/// client last asked for before the idle window is not polled: warming it again kept a
/// lifetime period resident (about 280MB on a 9.6k-file archive) that nobody was reading.
export function rewarmed(polled: ReadonlyMap<string, string[]>, polledAt: ReadonlyMap<string, number>, now: number, idleMs: number): string[][] {
  return [...polled].filter(([key, args]) => args[0] === 'status' && now - (polledAt.get(key) ?? -Infinity) < idleMs)
    .slice(-2).map(([, args]) => args)
}

// How long a closing serve child waits for an already-accepted request before
// giving up and exiting. CODEBURN_SERVE_DRAIN_MS overrides it so the e2e can
// prove the bound without a 45-second test.
const DEFAULT_DRAIN_MS = 45_000

// How long the background fill waits after a cold first paint before taking the
// queue. Long enough for the client's opening burst (it is serial, so its next
// request is already on the wire) to land in front of the fill, short enough
// that a client which then goes quiet still converges promptly.
// CODEBURN_SERVE_FILL_DELAY_MS overrides it for tests.
const DEFAULT_FILL_DELAY_MS = 3_000

type OutputMemoEntry = {
  createdAt: number
  // Monotonic time at creation. A wall clock that moved apart from it means the
  // machine slept, and a watcher can miss what happened meanwhile.
  createdMono: number
  validatedFrom: number
  output: string
  configFingerprint: string
  generation: ServeGeneration
  shadowSample?: ShadowSample
  fallback?: { reason: string }
  archive?: { change: number; read: ArchiveAnswer; poll?: number }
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
  shadowSample?: ShadowSample,
): OutputMemoEntry {
  return { createdAt: parseCompletedAt, createdMono: performance.now(), validatedFrom: parseStartedAt, output, configFingerprint, generation, shadowSample }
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
///
/// The zone rides along because the same instant is a different local day, and
/// the same day a different window, in another zone. The argv is spelled one
/// way, so `--period=week` and `--period week` share an answer.
export function outputMemoKey(args: string[], now: Date = new Date()): string {
  const range = servedDayRange(args)
  return [canonicalArgs(args).join('\u0000'), localDateKey(now), localZoneKey(now), range?.from ?? '', range?.to ?? ''].join('\u0001')
}

function localZoneKey(now: Date): string {
  return `${Intl.DateTimeFormat().resolvedOptions().timeZone}${now.getTimezoneOffset()}`
}

function canonicalArgs(args: string[]): string[] {
  return args.flatMap(token => {
    const at = token.startsWith('--') ? token.indexOf('=') : -1
    return at < 0 ? [token] : [token.slice(0, at), token.slice(at + 1)]
  })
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
    '-p': 'value', '--period': 'value', '--provider': 'value', '--format': 'value',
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

/// `telemetry`: the client's own telemetry consent, which gates the notebook counters.
type ServeRequest = { id: string | number; args: string[]; telemetry?: boolean }

function isServeRequest(value: unknown): value is ServeRequest {
  if (!value || typeof value !== 'object') return false
  const r = value as Record<string, unknown>
  const idOk = typeof r['id'] === 'string' || typeof r['id'] === 'number'
  return idOk && Array.isArray(r['args']) && (r['args'] as unknown[]).every(a => typeof a === 'string')
}

function allowed(args: string[]): boolean {
  const first = args[0]
  if (!first) return false
  const options = SERVE_OPTIONS[first]
  if (!options) return false

  // Served commands have no positional arguments. Long options may use the
  // standard --name=value form; otherwise every value must immediately
  // follow an option declared as value-bearing in that command's schema.
  for (let i = 1; i < args.length; i++) {
    const token = args[i]!
    const separator = token.startsWith('--') ? token.indexOf('=') : -1
    const option = separator >= 0 ? token.slice(0, separator) : token
    const inlineValue = separator >= 0
    const kind = options[option]
    if (!kind) return false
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

/// A menu bar status the archive sums from day facts (see main.ts).
export function turnlessShape(args: string[]): boolean {
  return args[0] === 'status' && readServeOption(args, '--format') === 'menubar-json' && readsArchive(readServeOption(args, '--provider'))
    && args.includes('--no-timeline') && args.includes('--no-optimize')
    && !['--project', '--exclude', '--claude-config-source', '--days'].some(flag => readServeOption(args, flag) !== undefined)
}

const provenPeriods = new Set(['today', 'week', '30days', 'month', 'all', 'lifetime'])

/// The status shapes the real-data equality matrix (G1) proves equal to the
/// normal path: menu bar JSON without timeline or optimize, provider all or
/// an archived tool, one of the six periods, local or combined scope, optionally a
/// Claude config, `--day` or `--days`.
function provenShape(args: string[]): boolean {
  return args[0] === 'status' && readServeOption(args, '--format') === 'menubar-json'
    && readsArchive(readServeOption(args, '--provider'))
    && args.includes('--no-timeline') && args.includes('--no-optimize') && !args.includes('--combined-details')
    && provenPeriods.has(readServeOption(args, '--period') ?? 'today')
    && !['--project', '--exclude', '--from', '--to'].some(flag => readServeOption(args, flag) !== undefined)
}

/// Whether the request selects the current local day and nothing else, read in
/// the order `status` resolves it: `--days`, then `--day`, then `--period`
/// (default today).
function currentDayOnly(args: string[], now: Date = new Date()): boolean {
  const today = localDateKey(now)
  try {
    const days = parseDaysFlag(readServeOption(args, '--days'))
    if (days) return days.days.size === 1 && days.days.has(today)
    const day = parseDayFlag(readServeOption(args, '--day'))
    if (day) return day.day === today
  } catch {
    return false
  }
  return (readServeOption(args, '--period') ?? 'today') === 'today'
}

/// The one place a request is routed to the archive. Only a served status in a
/// proven shape that selects more than the current day reads it: day facts in
/// this process, or turns (config, day list) in the archive child. The current
/// day alone (`--period today` or its default, `--day` or `--days` naming only
/// today) stays on the normal path, which answers it warm in a quarter of the
/// archive's time with equal numbers; only while that path has nothing loaded
/// for today does the helper answer it from the archive (`coldToday`). Every other status shape (terminal, json,
/// timeline, optimize, other providers, project filters, --from/--to,
/// yesterday, combined details) is answered on the normal path too. Nothing
/// outside `serve` reads the archive in this release: one-shot commands
/// (status, report, models, sessions, export, ...) build their program without
/// a shadow capture, and `web`, `mcp`, `share` and the status snapshot call the
/// aggregators directly.
/// A current-day request the archive may answer while the normal path has nothing loaded for today.
export function todayFromArchive(args: string[]): boolean {
  return args[0] === 'status' && provenShape(args) && currentDayOnly(args)
}

export function serveRoute(args: string[]): 'archive-in-process' | 'archive-child' | 'normal' | 'other' {
  if (args[0] !== 'status') return 'other'
  // Notebook-only: every status shape, today included, reads the archive (src/archive/only.ts). Auto mode routes as
  // notebook-only does; while the notebook is not built the request is not `reading` and the old way answers it here.
  if (archiveOnly() || archiveAuto()) return turnlessShape(args) ? 'archive-in-process' : 'archive-child'
  if (!provenShape(args) || currentDayOnly(args)) return 'normal'
  return turnlessShape(args) ? 'archive-in-process' : 'archive-child'
}

/// The same request for another period, in the spelling the client used.
export function withPeriod(args: string[], period: string): string[] {
  let found = false
  const swapped = args.map((token, index) => {
    if (token.startsWith('--period=')) {
      found = true
      return `--period=${period}`
    }
    if (index > 0 && args[index - 1] === '--period') {
      found = true
      return period
    }
    return token
  })
  return found ? swapped : [...swapped, '--period', period]
}

/// Read a served option's value. `allowed()` has already proven the argv shape
/// (no positionals, every value-bearing option followed by a value that does
/// not start with '-'), so a token equal to the option name is always the
/// option and never someone's value.
function readServeOption(args: string[], name: string): string | undefined {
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
type EncodedRead = { version?: string; reason?: string; fingerprint?: string; tails?: [string, FileFingerprint][]; recent?: [string, FileFingerprint][]; inactive?: [string, FileFingerprint][] }
type ArchiveReply = { id: number; progress?: string; output?: string; code?: number; read?: EncodedRead; readFallback?: string; asOf?: string }
// Large enough for one archive answer over a long history, apart from the helper's own heap.
const ANSWER_HEAP_MB = 4096
const ANSWER_IDLE_MS = 30_000
const AHEAD_DELAY_MS = 200

function decodeRead(read?: EncodedRead): ShadowCapture['read'] {
  if (!read) return undefined
  if (read.reason) return { reason: read.reason }
  return { version: read.version!, fingerprint: read.fingerprint!, tails: new Map(read.tails), recent: new Map(read.recent), inactive: new Map(read.inactive) }
}

/// Archive answers come from a child with its own heap, one at a time.
function archiveAnswerer() {
  let child: ChildProcess | undefined
  let idle: ReturnType<typeof setTimeout> | undefined
  let seq = 0
  const waiting = new Map<number, { resolve: (reply: ArchiveReply) => void; reject: (error: Error) => void; progress: (text: string) => void }>()
  function start(): ChildProcess {
    if (child) return child
    const running = spawn(process.execPath, [...process.execArgv, `--max-old-space-size=${ANSWER_HEAP_MB}`, process.argv[1]!, 'serve', '--archive-answers'], {
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    })
    running.on('message', (message: ArchiveReply) => {
      const waiter = waiting.get(message.id)
      if (!waiter) return
      if (message.progress !== undefined) return waiter.progress(message.progress)
      waiting.delete(message.id)
      waiter.resolve(message)
    })
    running.once('exit', () => {
      if (child === running) child = undefined
      for (const waiter of waiting.values()) waiter.reject(new Error('archive answer child exited'))
      waiting.clear()
    })
    running.unref()
    running.channel?.unref()
    child = running
    return running
  }
  return {
    answer(args: string[], progress: (text: string) => void) {
      clearTimeout(idle)
      const id = ++seq
      const running = start()
      return new Promise<{ output: string; code: number; read: ShadowCapture['read']; readFallback?: string; asOf?: string }>((resolve, reject) => {
        waiting.set(id, {
          progress, reject,
          resolve: reply => resolve({ output: reply.output ?? '', code: reply.code ?? 1, read: decodeRead(reply.read), readFallback: reply.readFallback, asOf: reply.asOf }),
        })
        running.send({ id, args })
      }).finally(() => {
        if (!waiting.size) idle = setTimeout(() => child?.kill(), ANSWER_IDLE_MS).unref()
      })
    },
    stop() {
      clearTimeout(idle)
      child?.kill()
    },
  }
}

/// The archive answer child: each request runs the status command reading the archive.
export async function runArchiveAnswers(buildProgram: (shadow?: ShadowCapture) => Command): Promise<void> {
  keepDecodedTurns(true)
  let queue: Promise<void> = Promise.resolve()
  process.on('message', (message: { id: number; args: string[] }) => {
    queue = queue.then(() => withTraceContext({ req: message.id }, async () => {
      trace('serve.request', argvSummary(message.args))
      const shadow: ShadowCapture = { enabled: false, readEnabled: true }
      const send = (reply: ArchiveReply) => { if (process.connected) process.send!(reply) }
      try {
        const { output, code } = await runCaptured(() => buildProgram(shadow), message.args, progress => send({ id: message.id, progress }))
        const read = shadow.read
        const asOf = takeAnsweredAsOf()
        send({
          id: message.id, output, code, readFallback: shadow.readFallback, ...asOf ? { asOf } : {},
          read: !read ? undefined : 'reason' in read ? { reason: read.reason } : {
            version: read.version, fingerprint: read.fingerprint, tails: [...read.tails], recent: [...read.recent], inactive: [...read.inactive],
          },
        })
      } catch (error) {
        traceError('answer-child', error)
        send({ id: message.id, output: error instanceof Error ? error.message : String(error), code: 1 })
      }
      // This child is stopped by a signal, which runs no exit hook.
      flushPhases()
      writeTripwire('answer-child')
    }))
  })
  await new Promise(resolve => process.once('disconnect', resolve))
}

async function runCaptured(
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
  setCommandArgs(args)

  try {
    const program = buildProgram()
    program.exitOverride()
    await program.parseAsync(['node', 'codeburn', ...args])
    return { output: chunks.join(''), code: 0 }
  } catch (err) {
    if (err instanceof ExitSignal) return { output: chunks.join(''), code: err.code }
    throw err
  } finally {
    setCommandArgs(undefined)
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
///
/// Beside config.json: the identity log (account labels and switch times), the
/// recorded git origins (project names of deleted clones), and the pricing
/// generation (a live price refresh reprices every answer).
export async function getConfigFingerprint(): Promise<string | null> {
  const names = await codexSessionIndexFingerprint()
  if (names === null) return null
  const parts = [`codex-names:${names}`, `pricing:${getPricingGenerationKey()}`]
  for (const path of [getConfigFilePath(), identityLogPath(), join(getCodeburnCacheDir(), 'git-origins.json')]) {
    try {
      parts.push(`${path}\u0000sha256:${createHash('sha256').update(await readFile(path)).digest('hex')}`)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return null
      parts.push(`${path}\u0000missing`)
    }
  }
  return parts.join('\u0000')
}

/// Watch every provider's probe roots (the same paths codeburn doctor reports
/// as "where discovery looks") so the parse-reuse validator can answer "did
/// any session data change since T?" without a stat sweep. macOS fs.watch
/// rides FSEvents and supports recursive directory watches. A probe failure or
/// a watch failure for an existing root disables event-driven reuse for this
/// generation; a root absent at setup is rechecked by the parser's hard cap.
type RootWatcherState = {
  claudeRoots: string[]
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
  const claudeRoots = new Set<string>()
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
        for (const root of await provider.probeRoots()) {
          roots.add(root.path)
          if (provider.name === 'claude') claudeRoots.add(root.path)
        }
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
    claudeRoots: armedRoots.filter(root => claudeRoots.has(root)),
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

export async function runStdioServe(buildProgram: (shadow?: ShadowCapture) => Command): Promise<void> {
  keepDecodedTurns(true)
  writeTripwireOnExit('serve')
  const config = await readConfig()
  const shadow: ShadowCapture = shadowSettings(config)
  const archiveChange = archiveChangeNumber()
  let closing = false
  let queue: Promise<void> = Promise.resolve()
  // Progressive cold start (#1110). Ids of requests received but not yet
  // answered, so work that holds the queue can heartbeat them.
  const awaiting = new Set<string | number>()
  // Each copy of the history lives in a child with its own heap. The normal-path
  // computation and the sampler take turns, after any archive answer in flight.
  let heavy: Promise<unknown> = Promise.resolve()
  let answering: Promise<unknown> = Promise.resolve()
  const exclusive = <T>(work: () => Promise<T>): Promise<T> => {
    const turn = heavy.then(async () => {
      await answering
      return work()
    })
    heavy = turn.catch(() => {})
    return turn
  }
  const sampler = readSampler(archiveChange, exclusive)
  // Today stays on the normal path. Only while that path has nothing loaded for today (no session cache complete
  // for it) does the archive answer it, and a low-priority one-shot child loads today on the normal path meanwhile.
  // Once the session cache covers today, today goes back to the normal path for the life of this helper.
  let todayWarm = false
  let todayLoader: ChildProcess | undefined
  let todayLoadStarted = false
  const coldToday = async (args: string[]): Promise<boolean> => {
    if (todayWarm || !shadow.readEnabled || shadow.readFallback || !todayFromArchive(args)) return false
    const { isCacheCompleteOnDisk } = await import('./session-cache.js')
    const midnight = new Date()
    midnight.setHours(0, 0, 0, 0)
    todayWarm = await isCacheCompleteOnDisk(readServeOption(args, '--provider'), midnight.getTime())
    return !todayWarm
  }
  const loadToday = (args: string[]): void => {
    // One load per helper: a failing one is not retried on every poll, and the archive keeps answering today.
    if (todayLoadStarted || todayWarm || closing) return
    todayLoadStarted = true
    const cli = process.argv[1]!
    const loader = cli.endsWith('.ts') ? ['--import', 'tsx'] : []
    void exclusive(() => new Promise<void>(resolve => {
      if (closing) return resolve()
      const child = todayLoader = spawn(process.execPath, [...loader, cli, ...args], { stdio: 'ignore' })
      child.once('error', () => resolve())
      child.once('exit', code => {
        // The load wrote today's session cache, which the normal path in this helper reads from here on.
        if (code === 0) todayWarm = true
        resolve()
      })
      if (child.pid) {
        try { setPriority(child.pid, constants.priority.PRIORITY_LOW) } catch { /* unsupported */ }
      }
    })).finally(() => { todayLoader = undefined })
  }
  const answers = archiveAnswerer()
  const fallback = fallbackMaintenance(shadow, run => { queue = queue.then(run) })
  let checkedChange: number | undefined | null = null
  let unavailableAt: number | undefined
  let unavailable = 0
  let archiveReadinessTimer: ReturnType<typeof setTimeout> | undefined

  const checkArchiveReadiness = async (settings?: CodeburnConfig): Promise<void> => {
    if (!shadow.readEnabled || closing) return
    const change = archiveChange()
    if (checkedChange === change) return
    checkedChange = change
    if (change === undefined) {
      shadow.readFallback = 'archive-missing'
      return
    }
    try {
      if (process.env.CODEBURN_TZ) process.env.TZ = process.env.CODEBURN_TZ
      // Auto mode prices as its answers and its builder do; read mode as its archive answers do.
      await loadPricing({ localOnly: !shadow.auto })
      applyPricingConfig(settings ?? await readConfig())
      if (shadow.auto) shadow.readFallback = await notebookBuilt()
      else {
        const result = readSnapshot(archivePath(), db => archiveReadiness(db, true), 0)
        shadow.readFallback = 'reason' in result ? result.reason : undefined
      }
      if (!shadow.readFallback) outputMemo.clear()
    } catch (error) {
      // A lock can clear without a commit. An incompatible schema cannot.
      if (isSqliteBusyError(error)) checkedChange = null
      shadow.readFallback = 'archive-unavailable'
    }
  }

  const scheduleArchiveReadiness = (): void => {
    if (archiveReadinessTimer || !shadow.readEnabled || !shadow.readFallback || closing) return
    archiveReadinessTimer = setTimeout(() => {
      // Price settings are process-wide. Only refresh between requests.
      queue = queue.then(async () => {
        if (!buildingArchive()) await checkArchiveReadiness()
        archiveReadinessTimer = undefined
        scheduleArchiveReadiness()
      })
    }, 250)
    archiveReadinessTimer.unref()
  }
  const freshProgram = (): Command => {
    shadow.sample = undefined
    shadow.read = undefined
    return buildProgram(shadow)
  }
  // One notebook writer for every surface: this helper starts it when none is alive, and while one is, no build of
  // this helper's runs beside it.
  let writer: ReturnType<typeof startWriterCandidate> | undefined
  const writerUp = (): boolean => !!writer?.running() || !!liveWriter()
  const refreshShadow = (sample?: ShadowSample): void => {
    if (shadow.readFallback) scheduleArchiveReadiness()
    if (shadow.enabled && !closing && writerUp()) stopBuild()
    else if (shadow.enabled && !closing) {
      if (shadow.readFallback) fallback.schedule()
      else if (!scheduleBuild()) shadow.enabled = false
    }
    if (!shadow.enabled || closing) stopBuild()
    if (shadow.enabled && sample) {
      try {
        compareStatus(sample)
      } catch {
        // The reply is already on the wire. Diagnostics must never send a second frame.
      }
    }
  }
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
  const MEMO_SUSPEND_SLACK_MS = 2_000
  const outputMemo = new Map<string, OutputMemoEntry>()
  const poller = inactivePoller(() => [...outputMemo.values()].some(entry =>
    entry.archive?.poll !== undefined && Date.now() - entry.createdAt < OUTPUT_MEMO_CAP_MS))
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
  const writeFrame = (value: unknown): void => { protocolWrite(JSON.stringify(value) + '\n') }
  const write = writeFrame
  let lastReply: Promise<void> | undefined
  // When each client request arrived, for the answer times the usage snapshot carries.
  const asked = new WeakMap<ServeRequest, number>()
  const replyFrame = (request: ServeRequest, output: string, generation: ServeGeneration, read?: ArchiveAnswer | { reason: string }, change?: number, memo = false, asOf?: string) => {
    const frame = { id: request.id, ok: true, output, generation, usage: serveUsage(), ...asOf ? { asOf } : {} }
    const at = asked.get(request)
    if (at !== undefined) noteAnswer(request.args, (!!read && 'version' in read) || archiveOnly(), performance.now() - at)
    if (!read) return write(frame)
    lastReply = new Promise(resolve => {
      protocolWrite(JSON.stringify(frame) + '\n', error => {
        if (!error) {
          sampler.afterReply(read, request.args, output, change, memo)
          if ('reason' in read && !closing && !writerUp()) fallback.schedule()
        }
        resolve()
      })
    })
  }
  if (shadow.readEnabled) {
    observedConfigFingerprint = await getConfigFingerprint()
    await checkArchiveReadiness(config)
  }
  write({ ready: true, pid: process.pid })
  if (shadow.readEnabled && writerWanted()) {
    writer = startWriterCandidate(() => {
      if (closing) return undefined
      const child = spawn(process.execPath, [...process.execArgv, `--max-old-space-size=${ANSWER_HEAP_MB}`, process.argv[1]!, 'serve', '--notebook-writer'], {
        stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      })
      child.once('error', () => undefined)
      child.unref()
      child.channel?.unref()
      return child
    }, async () => !closing && (shadow.only === true || (shadow.auto === true && !await notebookBuilt())))
  }
  // After a reboot the archive is out of the OS cache; one pass over it spares the first archive answer its
  // scattered reads. It waits for the first answer, usually today's from the normal path, so the two do not
  // compete for the disk, or a second when nothing is asked. Then, between requests, the archive is opened and
  // every log looked at once, so the first archive answer finds that done.
  let warmStarted = false
  const startWarm = () => {
    if (warmStarted || !shadow.readEnabled) return
    warmStarted = true
    void import('./archive/warm.js').then(({ warmFile }) => warmFile(archivePath(), { onlyIfCold: true }))
    queue = queue.then(async () => {
      if (closing || awaiting.size || !shadow.readEnabled || shadow.readFallback) return
      const started = Date.now()
      const ready = await import('./parser.js').then(({ prepareArchiveSetup }) => prepareArchiveSetup())
      if (process.env['CODEBURN_VERBOSE'] === '1') process.stderr.write(`codeburn: archive setup ready=${ready} ms=${Date.now() - started}\n`)
    }).catch(() => {})
  }
  setTimeout(startWarm, 1000).unref()
  if (shadow.readFallback) scheduleArchiveReadiness()
  const startupShadowTimer = shadow.enabled ? setTimeout(() => refreshShadow(), 100).unref() : undefined

  // What this resident child costs, riding along on the answers it already
  // sends. The desktop app cannot measure it: serve is a plain CLI child, so it
  // is absent from Electron's app.getAppMetrics(). The parent turns these into
  // bucket labels for its consent-gated app_close event; the numbers themselves
  // go no further than the pipe.
  let peakRss = 0
  const serveUsage = (): { cpuSec: number; rssMb: number } => {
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

  const beat = (progress: string): void => {
    for (const id of awaiting) write({ id, progress })
  }
  // Cold detection runs at most once per paintable request until it answers
  // "warm"; from then on this child is warm for good and every request takes
  // the ordinary full path.
  let firstPaintSettled = false
  let fillTimer: ReturnType<typeof setTimeout> | undefined

  /// Pass over the heap again a minute from now, and keep passing while each
  /// one is still handing pages back. Queued, so a collection cannot land
  /// inside a request; unref'd, so it cannot hold this child open past its app.
  const scheduleSettlingCollection = (pass = 0): void => {
    if (pass >= RELEASE_SETTLE_PASSES) return
    const timer = setTimeout(() => {
      queue = queue.then(async () => {
        const before = process.memoryUsage().rss
        await collectGarbage()
        if (before - process.memoryUsage().rss >= RELEASE_SETTLE_MIN_GAIN_BYTES) scheduleSettlingCollection(pass + 1)
      })
    }, RELEASE_SETTLE_MS)
    timer.unref?.()
  }

  // Idle recycle (see idleRecycleDue). `polled` is what the client asked for
  // last, newest last; `lastWideAt` the last time it asked for something it had
  // not asked for within the idle window.
  const idle = idleRecycleOptions()
  const polled = new Map<string, string[]>()
  const polledAt = new Map<string, number>()
  let lastWideAt = Date.now()
  let lastRecycleAt = 0
  const notePoll = (args: string[]): void => {
    const key = outputMemoKey(args)
    const now = Date.now()
    if (widensWorkingSet(polledAt.get(key), now, idle.idleMs)) lastWideAt = now
    polled.delete(key)
    polled.set(key, args)
    polledAt.set(key, now)
    if (polled.size > 32) {
      const oldest = polled.keys().next().value!
      polled.delete(oldest)
      polledAt.delete(oldest)
    }
  }
  const recycleTimer = setInterval(() => {
    const state = { lastWideAt, lastRecycleAt, rss: process.memoryUsage().rss, pending: awaiting.size }
    if (closing || !idleRecycleDue(Date.now(), state, idle)) return
    lastRecycleAt = Date.now()
    queue = queue.then(async () => {
      if (closing || awaiting.size) return
      await releaseResidentMemos()
      scheduleSettlingCollection()
      if (liveWriter()) return
      for (const args of rewarmed(polled, polledAt, Date.now(), idle.idleMs)) {
        queue = queue.then(() => closing || awaiting.size ? undefined : handle({ id: 'warm', args }, true, true))
      }
    })
  }, Math.min(60_000, Math.max(50, idle.idleMs / 4)))
  recycleTimer.unref()

  // The other half of the first paint: the same request, unfloored. It is an
  // ordinary parse, so what it writes to the session and daily caches is
  // exactly what a full cold parse would have written — the paint only
  // sequenced those files behind the answer, it never dropped them. Killed
  // mid-fill, nothing is stamped complete and the next launch re-enters cold.
  const scheduleBackgroundFill = (args: string[]): void => {
    if (fillTimer) return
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
            const { output, code } = await runCaptured(freshProgram, args, beat)
            const fingerprint = await getConfigFingerprint()
            // Memoized so the poll that follows the fill answers instantly with
            // the converged payload instead of re-deriving it.
            if ((!shadow.read || 'reason' in shadow.read) && code === 0 && fingerprint !== null) {
              const generation = { n: ++generationCounter, at: new Date().toISOString() }
              const entry = createOutputMemoEntry(startedAt, Date.now(), output, fingerprint, generation, shadow.sample)
              entry.fallback = shadow.read
              outputMemo.set(outputMemoKey(args), entry)
            }
          } catch {
            // Best effort. A failed fill leaves the cache incomplete, which is
            // exactly the state the next cold start knows how to resume from.
          } finally {
            stopProgressKeepalive()
            refreshShadow()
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
        await releaseResidentMemos()
        scheduleSettlingCollection()
      })
    }, delayMs)
    // The app owning this child is gone once stdin closes; an unstarted fill
    // must not keep the process alive past that.
    fillTimer.unref?.()
  }

  // The menu bar's period switches, answered ahead from the archive while idle:
  // the request the client sent with only its period swapped. Not while the
  // client is only polling the same few argv: then nobody is switching. A today
  // request, answered on the normal path, still has its switches answered; today
  // itself is never answered ahead, the client's own poll keeps it warm.
  const switches = ['today', 'week', '30days', 'month', 'all', 'lifetime']
  let ahead: ReturnType<typeof setTimeout> | undefined
  const tried = new Map<string, number | undefined>()
  const answerAhead = (args: string[]): void => {
    clearTimeout(ahead)
    if (closing || !shadow.readEnabled || serveRoute(withPeriod(args, 'week')) !== 'archive-in-process' || Date.now() - lastWideAt >= idle.idleMs) return
    // A live writer's answers are rendered when a surface asks for them, never ahead.
    if (liveWriter()) return
    const own = readServeOption(args, '--period') ?? 'today'
    ahead = setTimeout(() => {
      if (!shadow.readEnabled || shadow.readFallback) return
      const change = archiveChange()
      if (tried.size > 64) tried.clear()
      const next = switches.filter(period => period !== own).map(period => withPeriod(args, period)).filter(other => serveRoute(other) === 'archive-in-process').find(other => {
        const key = outputMemoKey(other)
        const held = outputMemo.get(key)
        return (!held?.archive || held.archive.change !== change) && tried.get(key) !== change
      })
      if (!next || awaiting.size || closing || !shadow.readEnabled || shadow.readFallback) return
      const key = outputMemoKey(next)
      tried.set(key, change)
      // An answer that stepped the notebook moved its change number, which its memo and this mark were taken before:
      // the mark takes the number after it, so the period is asked again only once the notebook moves again.
      queue = queue.then(async () => {
        if (awaiting.size) return
        await handle({ id: 'ahead', args: next }, true)
        tried.set(key, archiveChange())
      }).then(() => answerAhead(args))
    }, AHEAD_DELAY_MS)
    ahead.unref?.()
  }

  /// `refill` derives the answer even when the memo holds a valid one, to warm
  /// what a recycle released.
  let traced = 0
  /// Each request in the trace: its command shape, then how it was answered and how long it took.
  const handle = (request: ServeRequest, silent = false, refill = false): Promise<void> => {
    if (!traceOn()) return handleUntraced(request, silent, refill)
    const req = ++traced
    const started = performance.now()
    return withTraceContext({ req }, async () => {
      trace('serve.request', { ...argvSummary(request.args), ...silent ? { ahead: true } : {}, ...refill ? { refill } : {} })
      try {
        await handleUntraced(request, silent, refill)
      } finally {
        trace('serve.done', { ms: Math.round(performance.now() - started) })
      }
    })
  }

  const handleUntraced = async (request: ServeRequest, silent = false, refill = false): Promise<void> => {
      const reply = silent ? (() => {}) as typeof replyFrame : replyFrame
      const write = silent ? (() => {}) as typeof writeFrame : writeFrame
      if (!allowed(request.args)) {
        // Routing signal, not a failure: the client falls back to a spawn.
        write({ id: request.id, ok: false, refused: true, error: 'command not served' })
        return
      }
      clearTimeout(startupShadowTimer)
      if (!silent) notePoll(request.args)
      const configFingerprint = await getConfigFingerprint()
      if (configFingerprint === null || configFingerprint !== observedConfigFingerprint) {
        const wasReading = shadow.readEnabled
        Object.assign(shadow, shadowSettings(await readConfig()))
        outputMemo.clear()
        checkedChange = null
        if (!shadow.readEnabled) {
          shadow.readFallback = undefined
          poller.stop()
        } else {
          if (!wasReading) shadow.readFallback = existsSync(archivePath()) ? 'archive-unavailable' : 'archive-missing'
          scheduleArchiveReadiness()
        }
      }
      observedConfigFingerprint = configFingerprint
      if (!silent) {
        noteServeRequest(request.telemetry === true)
        asked.set(request, performance.now())
      }

      const memoKey = outputMemoKey(request.args)
      const memoHit = outputMemo.get(memoKey)
      // Day facts answer as fast as a warm session cache, so the archive answers whenever it is current.
      const fromArchiveToday = !silent && serveRoute(request.args) === 'normal' && await coldToday(request.args)
      const route = fromArchiveToday ? turnlessShape(request.args) ? 'archive-in-process' : 'archive-child' : serveRoute(request.args)
      const turnless = route === 'archive-in-process'
      shadow.normal = shadow.readEnabled && route === 'normal'
      // Notebook-only reads past a readiness fallback: the read steps the archive itself.
      const reading = shadow.readEnabled && request.args[0] === 'status' && (shadow.only || (!shadow.readFallback && !memoHit?.fallback)) && !shadow.normal
      if (reading) await watcherSetup
      const change = reading ? archiveChange() : undefined
      // While a writer lives every read answers from its last commit, with the moment it holds: an answer memoized
      // before it came up holds no such moment, and its commits land without touching a watched root.
      const writing = reading && !!liveWriter()
      if (
        !refill
        && !writing
        && configFingerprint !== null
        && memoHit?.configFingerprint === configFingerprint
        && Date.now() - memoHit.createdAt < OUTPUT_MEMO_CAP_MS
        && Math.abs((Date.now() - memoHit.createdAt) - (performance.now() - memoHit.createdMono)) <= MEMO_SUSPEND_SLACK_MS
        && (memoHit.archive?.poll === poller.current() || rootReuseValidation?.(memoHit.validatedFrom) === 'clean')
        && (!shadow.readFallback || !memoHit.archive)
        && (!shadow.normal || !memoHit.archive)
        && (!reading || (memoHit.archive && memoHit.archive.change === change && unchangedTails(memoHit.archive.read)))
      ) {
        trace('serve.answer', { route, by: 'memo', ...memoHit.fallback ? { reason: memoHit.fallback.reason } : {} })
        reply(request, memoHit.output, memoHit.generation, memoHit.fallback ?? memoHit.archive?.read, memoHit.archive?.change, true)
        refreshShadow(memoHit.shadowSample)
        return
      }
      // Progressive cold start (#1110): on a cold cache the menubar payload is
      // answered from the files the requested period can actually show, and the
      // rest are indexed behind it. Same cold test as the TUI (session-cache
      // envelope missing or complete !== true), same floor, and the answer says
      // so in-band via `hydration.complete: false`.
      const paintFrom = reading || firstPaintSettled || shadow.only ? null : coldFirstPaintRangeStart(request.args, getDateRange)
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
      // A comparison's normal-path child must not run beside the work this request needs.
      if (!silent) sampler.preempt()
      await shedIfPressured(startHeapFraction(request.args))
      const { startProgressKeepalive, stopProgressKeepalive, withColdFirstPaintFloor } = await import('./parser.js')
      startProgressKeepalive()
      let servedSample: ShadowSample | undefined
      try {
        const parseStartedAt = Date.now()
        const onProgress = (progress: string) => write({ id: request.id, progress })
        const run = async () => {
          // Sums of day facts fit in this heap; only answers that read turns need their own.
          if (!reading || turnless) return runCaptured(freshProgram, request.args, onProgress)
          shadow.sample = undefined
          const pending = answers.answer(request.args, onProgress)
          answering = pending.catch(() => {})
          try {
            const answer = await pending
            shadow.read = answer.read
            if (answer.readFallback) shadow.readFallback = answer.readFallback
            return answer
          } catch {
            shadow.readFallback = 'archive-child-failed'
            return runCaptured(freshProgram, request.args, onProgress)
          }
        }
        let deferredFiles = 0
        takeAnsweredAsOf()
        let result: Awaited<ReturnType<typeof run>>
        if (floor) {
          const painted = await withColdFirstPaintFloor(floor, run)
          deferredFiles = painted.deferredFiles
          result = painted.result
        } else {
          result = await run()
        }
        const { output, code } = result
        // An answer from the notebook writer's last commit: the moment it holds rides on the reply.
        const asOf = (result as { asOf?: string }).asOf ?? takeAnsweredAsOf()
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
          if (reading && shadow.readFallback) {
            // A read that met a lock says archive-unavailable, as a broken archive does. The readiness
            // check tells them apart, so it decides instead of a pin until the archive next changes.
            // The same failure three times at one change is not a lock.
            unavailable = shadow.readFallback === 'archive-unavailable' && unavailableAt === change ? unavailable + 1 : 1
            unavailableAt = change
            checkedChange = shadow.readFallback === 'archive-unavailable' && unavailable < 3 ? null : change
            outputMemo.clear()
            poller.stop()
          }
          // Notebook-only answers a first paint in the command itself (main.ts), from the notebook's recent days:
          // its payload says so in `hydration`, and like the old way's it is never memoized.
          const partialPaint = shadow.only === true && output.includes('"hydration":{"complete":false')
          // A writer's answer is read again each time: its next commit lands without touching a watched root.
          if (configFingerprint !== null && deferredFiles === 0 && !partialPaint && !asOf) {
            const entry = createOutputMemoEntry(parseStartedAt, Date.now(), output, configFingerprint, generation, shadow.sample)
            if (change !== undefined && shadow.read && 'version' in shadow.read) {
              const watcher = watcherLifecycle.state
              const { version, fingerprint, tails, inactive } = shadow.read
              if (watcher?.healthy()) entry.archive = { change, read: { version, fingerprint, tails } }
              else if (watcher && (watcher.roots.length === watcher.claudeRoots.length || readServeOption(request.args, '--provider') === 'claude')
                && pollInputs(shadow.read, watcher.claudeRoots, parseStartedAt)) {
                entry.archive = { change, read: { version, fingerprint, tails }, poll: poller.track(inactive) }
              }
            }
            if (shadow.read && 'reason' in shadow.read) entry.fallback = shadow.read
            if (!shadow.read || entry.fallback || entry.archive) outputMemo.set(memoKey, entry)
          }
          if (outputMemo.size > 32) {
            const oldest = [...outputMemo.entries()].sort((a, b) => a[1].createdAt - b[1].createdAt)[0]
            if (oldest) outputMemo.delete(oldest[0])
          }
          const archiveAnswered = !!shadow.read && 'version' in shadow.read
          trace('serve.answer', {
            route, by: archiveAnswered ? 'notebook' : 'old', ...shadow.read && 'reason' in shadow.read ? { reason: shadow.read.reason } : {},
            ...shadow.readFallback ? { readFallback: shadow.readFallback } : {}, ...deferredFiles ? { deferredFiles } : {},
          })
          reply(request, output, generation, shadow.read, change, false, asOf)
          shadow.read = undefined
          servedSample = shadow.sample
          if (fromArchiveToday && archiveAnswered) loadToday(request.args)
          if (deferredFiles > 0 && !silent) scheduleBackgroundFill(request.args)
        }
        else {
          trace('serve.answer', { route, by: 'none', code })
          write({ id: request.id, ok: false, error: `exit ${code}`, output })
        }
      } catch (err) {
        traceError('serve', err)
        write({ id: request.id, ok: false, error: err instanceof Error ? err.message : String(err) })
      } finally {
        stopProgressKeepalive()
        refreshShadow(servedSample)
      }
      await shedIfPressured()
      if (!silent) answerAhead(request.args)
      if (!silent) {
        flushPhases()
        writeTripwire('serve')
      }
  }

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
  rl.on('line', (line) => {
    const trimmed = line.trim()
    if (!trimmed) return
    const waitingId = peekRequestId(trimmed)
    if (waitingId !== null) awaiting.add(waitingId)
    clearTimeout(ahead)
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
      await handle(request)
      startWarm()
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
    closing = true
    writer?.stop()
    clearInterval(recycleTimer)
    todayLoader?.kill()
    answers.stop()
    clearTimeout(archiveReadinessTimer)
    archiveReadinessTimer = undefined
    clearTimeout(startupShadowTimer)
    fallback.stop()
    stopBuild()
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
    await Promise.race([queue.then(() => lastReply), new Promise<void>(resolve => { drainTimer = setTimeout(resolve, drainMs) })])
    clearTimeout(drainTimer)
    poller.stop()
    await sampler.drain(drainMs)
    await flushComparisonsUntil(performance.now() + drainMs)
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
      new Promise<void>(resolve => { watcherTimer = setTimeout(resolve, drainMs) }),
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
