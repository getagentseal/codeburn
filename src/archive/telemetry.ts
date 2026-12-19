import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { getCodeburnCacheDir } from '../cache-dir.js'
import { getConfigFilePath, type CodeburnConfig } from '../config.js'
import { toDateString } from '../daily-cache.js'
import { shadowSettings } from '../shadow/capture.js'
import { readShadowStatus } from '../shadow/stats.js'
import {
  FALLBACK_REASONS, NOTEBOOK_MODES, PERIOD_KINDS, SWITCH_SOURCES, WRITER_EVENTS, asOfAgeEvent,
  answerTimeBucket, archiveSizeBucket, buildBucket, diskBucket, durationBucket, filesBucket, freeBucket, listedCounts,
  notebookDeclined, notebookReason, periodKind, speedCounts,
  type NotebookBuild, type NotebookCounts, type NotebookDisk, type NotebookMode, type NotebookTelemetry,
} from '../telemetry-snapshot.js'
import { archivePath } from './database.js'
import { archiveBytes } from './setting.js'
import { freeBytes } from './space.js'
import { trace } from './trace.js'

/// How the archive answered serve requests, per local day, for the usage
/// snapshot the client sends under its own telemetry consent. serve learns that
/// consent from each request (`telemetry: true`), a one-shot status run from
/// CODEBURN_TELEMETRY (`1` or `0`, set by the Windows tray); without it nothing
/// is counted and the file is deleted. The CLI never sees a send, so a day's
/// counts go out in the next day's snapshots (clients send one a day) and are
/// then dropped.
///
/// Kept beside the answer counts: the mode, a switch back to the old way, the
/// old way's stand-ins for the notebook (`fallbacks`) and answer times. A
/// process that was never told the consent (a background build, a terminal
/// run) counts its fallbacks only into a file a consenting client keeps.

type Store = { version: 1; day: string; on: boolean; mode?: NotebookMode; current: NotebookCounts; closed?: NotebookCounts }

let consented: boolean | undefined

function storePath(): string {
  return join(getCodeburnCacheDir(), 'notebook-telemetry.json')
}

function today(): string {
  return toDateString(new Date())
}

function empty(): NotebookCounts {
  return { answered: 0, declined: {}, sampled: 0, mismatches: 0 }
}

function counts(raw: unknown): NotebookCounts {
  const value = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {}
  const count = (n: unknown) => typeof n === 'number' && Number.isInteger(n) && n > 0 ? n : 0
  const switchedBack = SWITCH_SOURCES.find(source => source === value.switchedBack)
  return {
    answered: count(value.answered), declined: notebookDeclined(value.declined), sampled: count(value.sampled), mismatches: count(value.mismatches),
    mismatchPeriods: listedCounts(PERIOD_KINDS, value.mismatchPeriods),
    fallbacks: listedCounts(FALLBACK_REASONS, value.fallbacks),
    writer: listedCounts(WRITER_EVENTS, value.writer),
    speed: speedCounts(value.speed),
    ...(switchedBack ? { switchedBack } : {}),
  }
}

function load(): Store | undefined {
  try {
    const raw = JSON.parse(readFileSync(storePath(), 'utf8')) as Record<string, unknown>
    if (raw?.version !== 1 || typeof raw.day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(raw.day)) return undefined
    const mode = NOTEBOOK_MODES.find(name => name === raw.mode)
    return {
      version: 1, day: raw.day, on: raw.on === true, ...(mode ? { mode } : {}),
      current: counts(raw.current), ...(raw.closed ? { closed: counts(raw.closed) } : {}),
    }
  } catch {
    return undefined
  }
}

function update(change: (store: Store) => void): void {
  const day = today()
  const held = load()
  const store: Store = !held ? { version: 1, day, on: false, current: empty() }
    : held.day === day ? held
    : { version: 1, day, on: held.on, ...(held.mode ? { mode: held.mode } : {}), current: empty(), ...(held.day < day ? { closed: held.current } : {}) }
  change(store)
  trace('telemetry', { day: store.day, mode: store.mode, on: store.on, current: store.current })
  const path = storePath()
  try {
    mkdirSync(dirname(path), { recursive: true })
    const temp = `${path}.${process.pid}.tmp`
    writeFileSync(temp, JSON.stringify(store), { mode: 0o600 })
    renameSync(temp, path)
  } catch { /* a lost count is not worth a failed request */ }
}

const bump = (map: Record<string, number> | undefined, key: string): Record<string, number> => {
  const into = map ?? {}
  into[key] = (into[key] ?? 0) + 1
  return into
}

/// The config file read synchronously: payloads are built in sync code.
function readConfigSync(): CodeburnConfig {
  try { return JSON.parse(readFileSync(getConfigFilePath(), 'utf8')) as CodeburnConfig } catch { return {} }
}

const answering = (mode: NotebookMode | undefined) => mode === 'read' || mode === 'only' || mode === 'auto'

/// The mode statuses are answered in, and whether a setting or the environment chose it.
export function notebookMode(config: CodeburnConfig = readConfigSync()): { mode: NotebookMode; modeSet: 'user' | 'env' | 'default' } {
  const settings = shadowSettings(config)
  const mode = settings.only ? 'only' : settings.auto ? 'auto' : settings.readEnabled ? 'read' : settings.enabled ? 'shadow' : 'off'
  const env = process.env.CODEBURN_ARCHIVE?.trim().toLowerCase()
  const modeSet = env === 'only' || env === 'off' || env === 'auto' ? 'env'
    : config.experimentalArchiveOnly !== undefined || config.experimentalArchive !== undefined || config.experimentalArchiveRead !== undefined || config.experimentalArchiveShadow !== undefined ? 'user'
    : 'default'
  return { mode, modeSet }
}

/// A client told this process its telemetry consent. Without it the kept file is deleted. With it the mode is kept,
/// and a move from the notebook answering to the old way is marked as a switch back, once.
export function noteConsent(consent: boolean): void {
  consented = consent
  if (!consent) {
    try { unlinkSync(storePath()) } catch { /* nothing kept */ }
    return
  }
  const { mode } = notebookMode()
  const held = load()
  if (held?.day === today() && held.mode === mode && held.on === answering(mode)) return
  // A file an older CodeBurn kept has no mode: `on` was the notebook answering.
  const was = held?.mode ?? (held?.on ? 'read' : undefined)
  update(store => {
    if (answering(was) && !answering(mode)) store.current.switchedBack = process.env.CODEBURN_ARCHIVE?.trim().toLowerCase() === 'off' ? 'env' : 'config'
    store.mode = mode
    store.on = answering(mode)
  })
}

/// Called by serve for every request a client sent.
export function noteServeRequest(consent: boolean): void {
  noteConsent(consent)
}

/// True when counts may be kept: the client said so, or, in a process no client spoke to, a consenting client's file is there.
function counting(): boolean {
  return consented ?? existsSync(storePath())
}

export function noteRead(read: object): void {
  if (consented !== true) return
  update(store => countRead(store, 'reason' in read && typeof read.reason === 'string' ? read.reason : undefined))
}

function countRead(store: Store, declined: string | undefined) {
  if (declined === undefined) {
    store.current.answered++
    return
  }
  const reason = notebookReason(declined)
  store.current.declined[reason] = (store.current.declined[reason] ?? 0) + 1
  store.current.fallbacks = bump(store.current.fallbacks, fallbackKind(declined))
}

/// The fallback a declined read counts as: a newer CodeBurn's notebook, a full disk, an error, or any other decline.
export function fallbackKind(reason: string): typeof FALLBACK_REASONS[number] {
  if (reason === 'newer-notebook') return 'older-codeburn'
  if (reason === 'disk-full') return 'disk-full'
  if (reason === 'error') return 'other'
  return 'declined'
}

/// An auto-mode answer outside serve: from the notebook (no reason) or the old way's in its place. Serve counts its
/// replies itself (noteRead), its answer child included.
export function noteAutoAnswer(declined?: string): void {
  if (process.env.CODEBURN_SERVE_HYDRATION === '1' || !counting()) return
  update(store => countRead(store, declined))
}

/// `args` are the compared request's, for the period kind a mismatch was in.
export function noteSample(mismatch: boolean, args: readonly string[] = []): void {
  if (consented !== true) return
  update(store => {
    store.current.sampled++
    if (!mismatch) return
    store.current.mismatches++
    store.current.mismatchPeriods = bump(store.current.mismatchPeriods, periodKind(periodOf(args)))
  })
}

/// The old way answered in the notebook's place, or a build could not run: `older-codeburn`, `no-room`, `disk-full`, `damaged`.
export function noteFallback(reason: string): void {
  if (!counting()) return
  const key = (FALLBACK_REASONS as readonly string[]).includes(reason) ? reason : 'other'
  update(store => { store.current.fallbacks = bump(store.current.fallbacks, key) })
}

/// The notebook writer started, stopped, took over from one that went away, or stepped. Counted like fallbacks: only
/// into a file a consenting client keeps.
export function noteWriter(event: 'start' | 'stop' | 'handover' | 'step'): void {
  if (!counting()) return
  update(store => { store.current.writer = bump(store.current.writer, event) })
}

/// A read answered from the writer's last commit, by how old that commit's `asOf` was.
export function noteAsOfAge(ms: number): void {
  if (!counting()) return
  update(store => { store.current.writer = bump(store.current.writer, asOfAgeEvent(ms)) })
}

/// One status answer a client waited `ms` for, by the period it asked for and who answered.
export function noteAnswer(args: readonly string[], notebook: boolean, ms: number): void {
  if (consented !== true || args[0] !== 'status') return
  const key = `${periodKind(periodOf(args))}-${notebook ? 'notebook' : 'old'}`
  const bucket = answerTimeBucket(ms)
  update(store => {
    const speed = store.current.speed ?? {}
    speed[key] = bump(speed[key], bucket)
    store.current.speed = speed
  })
}

function periodOf(args: readonly string[]): string | undefined {
  const at = args.indexOf('--period')
  return at >= 0 ? args[at + 1] : undefined
}

/// A one-shot status run (the Windows tray's) told its consent by CODEBURN_TELEMETRY: counts its answer time at exit.
/// Inside serve, serve counts.
export function noteOneShotStatus(args: readonly string[], notebook: () => boolean): void {
  const flag = process.env.CODEBURN_TELEMETRY?.trim()
  if ((flag !== '1' && flag !== '0') || process.env.CODEBURN_SERVE_HYDRATION === '1') return
  noteConsent(flag === '1')
  if (flag === '1') process.once('exit', () => { try { noteAnswer(args, notebook(), performance.now()) } catch { /* diagnostics only */ } })
}

// ---------------------------------------------------------------------------
// Build times: local, like the shadow status's last build, and read only for a consenting snapshot.

type Times = { version: 1; ready: boolean; building: number; first?: number; catching?: number; catchUp?: number; files?: number; watched?: boolean }

function timesPath(): string {
  return join(getCodeburnCacheDir(), 'notebook-build-times.json')
}

function loadTimes(): Times | undefined {
  try {
    const raw = JSON.parse(readFileSync(timesPath(), 'utf8')) as Record<string, unknown>
    if (raw?.version !== 1) return undefined
    const num = (n: unknown) => typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : undefined
    return {
      version: 1, ready: raw.ready === true, building: num(raw.building) ?? 0, watched: raw.watched === true,
      first: num(raw.first), catching: num(raw.catching), catchUp: num(raw.catchUp), files: num(raw.files),
    }
  } catch {
    return undefined
  }
}

/// One Claude build step: its seconds, logs read, logs found and logs still to read; `rebuilt` when a broken notebook
/// was set aside first. The first build is timed from a step that found the notebook empty to the first step that
/// leaves nothing to read; a catch-up from the first step after that with something to read, to nothing left again.
export function noteBuildStep(step: { seconds: number; filesRead: number; filesFound: number; remaining: number; rebuilt?: boolean }): void {
  try {
    const held = loadTimes()
    const times: Times = held && !step.rebuilt ? held : { version: 1, ready: false, building: 0 }
    if (!held || step.rebuilt) times.watched = step.filesFound - step.remaining - step.filesRead <= 0
    const done = step.remaining === 0
    if (!times.ready) {
      times.building += step.seconds
      if (done) {
        times.ready = true
        if (times.watched && times.first === undefined) times.first = times.building
        times.building = 0
      }
    } else if (step.filesRead > 0 || !done || times.catching !== undefined) {
      times.catching = (times.catching ?? 0) + step.seconds
      if (done) {
        times.catchUp = times.catching
        times.catching = undefined
      }
    }
    times.files = Math.max(0, step.filesFound - step.remaining)
    trace('telemetry.build', { ...times })
    const path = timesPath()
    mkdirSync(dirname(path), { recursive: true })
    const temp = `${path}.${process.pid}.tmp`
    writeFileSync(temp, JSON.stringify(times), { mode: 0o600 })
    renameSync(temp, path)
  } catch { /* diagnostics only */ }
}

function buildOf(): NotebookBuild | undefined {
  const times = loadTimes()
  if (!times) return existsSync(archivePath()) ? undefined : { state: 'none' }
  return {
    state: times.ready ? 'ready' : 'building',
    ...(times.first !== undefined ? { first: durationBucket(times.first) } : {}),
    ...(times.catchUp !== undefined ? { catchUp: durationBucket(times.catchUp) } : {}),
    ...(times.files !== undefined ? { files: filesBucket(times.files) } : {}),
  }
}

/// The notebook's parts on disk: the numbers database with its journal, the compressed frames, and the broken copies kept.
function diskOf(path = archivePath()): NotebookDisk | undefined {
  const folder = dirname(path)
  const name = basename(path)
  let names: string[]
  try { names = readdirSync(folder) } catch { return undefined }
  let database = 0
  let frames = 0
  let broken = 0
  const size = (file: string) => statSync(file, { throwIfNoEntry: false })
  for (const entry of names) {
    const file = join(folder, entry)
    const info = size(file)
    if (!info) continue
    if (info.isFile() && (entry === name || entry === `${name}-wal` || entry === `${name}-shm` || entry === `${name}-journal`)) database += info.size
    else if (info.isFile() && entry.startsWith(`${name}.frames`)) frames += info.size
    else if (info.isDirectory() && entry.startsWith('broken-')) {
      try { for (const inner of readdirSync(file)) broken += size(join(file, inner))?.size ?? 0 } catch { /* gone */ }
    }
  }
  return { database: diskBucket(database), frames: diskBucket(frames), broken: diskBucket(broken), free: freeBucket(freeBytes(path)) }
}

/// The snapshot's input, undefined without a consenting client's file. With the notebook off only a switch back and
/// the old way's answer times are sent, and nothing about the notebook is read.
export function readNotebookTelemetry(): NotebookTelemetry | undefined {
  const config = readConfigSync()
  const { mode, modeSet } = notebookMode(config)
  const store = load()
  if (!store) return undefined
  const day = today()
  const window = store.day < day ? store.current : store.day === day ? store.closed : undefined
  if (mode === 'off') {
    if (!window || (!window.switchedBack && !Object.keys(window.speed ?? {}).length)) return undefined
    return { on: false, mode, modeSet, counts: { ...empty(), speed: window.speed, ...(window.switchedBack ? { switchedBack: window.switchedBack } : {}) } }
  }
  let build: ReturnType<typeof readShadowStatus>['lastBuild'] = null
  try { build = readShadowStatus().lastBuild } catch { /* unreadable reads as no build */ }
  const parts = buildOf()
  const disk = diskOf()
  return {
    on: answering(mode), mode, modeSet,
    sizeBucket: archiveSizeBucket(archiveBytes()), buildBucket: buildBucket(build),
    ...(parts ? { build: parts } : {}),
    ...(disk ? { disk } : {}),
    ...(window ? { counts: window } : {}),
  }
}

/// Tests only: forget the consent a client told this process.
export function resetNotebookConsent(): void {
  consented = undefined
}
