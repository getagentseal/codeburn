import { isBehavioralTurn } from './behavioral-weight.js'
import { getShortModelName, modelRowKey } from './models.js'
import { CATEGORY_LABELS, type ProjectSummary, type SessionSummary } from './types.js'
import type { MenubarPayload } from './menubar-json.js'

/// The anonymised daily aggregate that both the desktop app and the Windows
/// tray send as the consent-gated `usage_snapshot` telemetry event. It is
/// computed here, in the CLI, so the two surfaces cannot drift into two
/// different shapes.
///
/// Privacy contract, held by construction rather than by a caller's discipline:
/// - Every magnitude is a bucket label. No exact dollar amounts, no exact
///   counts, no exact durations.
/// - Names are configuration or model identifiers only: model names, task
///   category labels, provider display names, MCP server / skill / tool names.
///   Nothing here is derived from a working directory, project name, branch
///   name, file path or message text.
/// - Leaves are only short strings, finite numbers and booleans, nested at most
///   two containers deep, so the desktop's whitelist sanitizer passes the block
///   through unchanged.
/// - Arrays are capped (see the limits below) so the block stays small.
/// - One exception to buckets: the `notebook` block carries exact counts of how
///   the local archive answered serve requests on one day, and of the times the
///   old way answered in its place. They describe the tool's own behaviour, not
///   the user's work. Its strings are all from the fixed lists below, its times
///   and sizes are buckets, and every object in it has at most 16 keys, the
///   sanitizers' cap.

export const TELEMETRY_SNAPSHOT_SCHEMA = 2

const MAX_MODELS = 8
const MAX_TASKS_PER_MODEL = 6
const MAX_CATEGORIES = 12
const MAX_MODELS_PER_CATEGORY = 3
const MAX_PROVIDERS = 8
const MAX_NAMED = 12
const MAX_NAME = 64
const SYNTHETIC_MODEL_NAME = '<synthetic>'

/// Shared with the desktop renderer's fallback builder: 1, 10, 50, 200 and
/// 1000 USD boundaries.
export function costBucket(usd: number): string {
  if (!Number.isFinite(usd) || usd < 1) return '<1'
  if (usd < 10) return '1-10'
  if (usd < 50) return '10-50'
  if (usd < 200) return '50-200'
  if (usd < 1000) return '200-1k'
  return '1k+'
}

/// Occurrence counts (turns, calls, sessions) coarsened the same way dollars
/// are, with one extra label at the bottom: `0`. Nothing happened is not the
/// same claim as "between one and ten", and a model the payload lists but that
/// has no behavioural turns behind it would otherwise report activity it never
/// had. A count that is not a finite number is unknown, which is likewise not
/// evidence of use, so it reads as `0` too.
/// Buckets: `0`, `1-10`, `10-100`, `100-1k`, `1k+`.
export function countBucket(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0'
  if (n < 10) return '1-10'
  if (n < 100) return '10-100'
  if (n < 1000) return '100-1k'
  return '1k+'
}

/// Wall-clock session length. Coarse enough that a single session cannot be
/// recognised from its duration.
export function minutesBucket(minutes: number): string {
  if (!Number.isFinite(minutes) || minutes < 5) return '<5'
  if (minutes < 15) return '5-15'
  if (minutes < 60) return '15-60'
  if (minutes < 240) return '60-240'
  return '240+'
}

/// Why the archive did not answer a request: the codes the read path sets.
/// Anything else is counted as `other`, so no unlisted string is ever sent.
export const NOTEBOOK_REASONS: ReadonlySet<string> = new Set([
  'archive-missing', 'archive-unavailable', 'archive-incomplete', 'archive-child-failed', 'moving-day',
  'stale-derivation', 'past-range', 'normal-path', 'unsupported-provider', 'terminal', 'optimize',
  'invalid-cursor', 'oversized-source', 'source-changed', 'source-without-status', 'resumed-owner',
  'resumed-tail', 'partial-tail', 'undated-tail',
])
const MAX_REASONS = 12
const MAX_NOTEBOOK_COUNT = 1_000_000

export function notebookReason(reason: string): string {
  return NOTEBOOK_REASONS.has(reason) ? reason : 'other'
}

/// Bytes in the archive folder. `none` is no archive on disk.
export function archiveSizeBucket(bytes: number): string {
  const gb = bytes / 1024 ** 3
  if (!Number.isFinite(bytes) || bytes <= 0) return 'none'
  if (gb < 0.5) return '<0.5GB'
  if (gb < 1) return '0.5-1GB'
  if (gb < 2) return '1-2GB'
  if (gb < 4) return '2-4GB'
  return '4GB+'
}

/// The last archive build. `none` is no build yet, `failed` one that stopped on an error.
export function buildBucket(build: { seconds: number; error?: string } | null | undefined): string {
  if (!build) return 'none'
  if (build.error) return 'failed'
  const seconds = build.seconds
  if (!Number.isFinite(seconds) || seconds < 10) return '<10s'
  if (seconds < 60) return '10-60s'
  if (seconds < 300) return '1-5m'
  if (seconds < 900) return '5-15m'
  return '15m+'
}

const SIZE_BUCKETS = new Set(['none', '<0.5GB', '0.5-1GB', '1-2GB', '2-4GB', '4GB+'])
const BUILD_BUCKETS = new Set(['none', 'failed', '<10s', '10-60s', '1-5m', '5-15m', '15m+'])

/// Who decides how statuses are answered. `shadow` builds the notebook while the old way answers, `read` answers from
/// the notebook and lets the old way answer what it declines, `only` answers from the notebook alone, `auto` builds it
/// quietly and answers from it once built, the old way answering whatever it cannot.
export const NOTEBOOK_MODES = ['off', 'shadow', 'read', 'only', 'auto'] as const
export type NotebookMode = typeof NOTEBOOK_MODES[number]
/// `user`: a setting in config.json; `env`: CODEBURN_ARCHIVE; `default`: neither.
export const NOTEBOOK_MODE_SOURCES = ['user', 'env', 'default'] as const
/// How a user went from the notebook answering back to the old way.
export const SWITCH_SOURCES = ['config', 'env'] as const
export const BUILD_STATES = ['none', 'building', 'ready'] as const
/// Why the old way answered, or a build could not run, while the notebook was on.
export const FALLBACK_REASONS = ['older-codeburn', 'no-room', 'disk-full', 'damaged', 'declined', 'other'] as const
/// The notebook writer: starts, stops, takeovers from a writer that went away, steps, and how old a read's `asOf` was.
export const WRITER_EVENTS = ['start', 'stop', 'handover', 'step', 'asof-<5s', 'asof-5-30s', 'asof-30-120s', 'asof-2m+'] as const
export function asOfAgeEvent(ms: number): typeof WRITER_EVENTS[number] {
  if (!Number.isFinite(ms) || ms < 5000) return 'asof-<5s'
  if (ms < 30_000) return 'asof-5-30s'
  if (ms < 120_000) return 'asof-30-120s'
  return 'asof-2m+'
}
export const PERIOD_KINDS = ['today', 'week', 'month', 'longer'] as const
export const ANSWERERS = ['old', 'notebook'] as const

/// The `--period` a request asked for, as one of four kinds.
export function periodKind(period: string | undefined): typeof PERIOD_KINDS[number] {
  if (period === undefined || period === 'today') return 'today'
  if (period === 'week' || period === '7days') return 'week'
  if (period === 'month' || period === '30days') return 'month'
  return 'longer'
}

/// A build's duration: the first build from all logs, or a catch-up after the notebook had been ready.
export const DURATION_BUCKETS = ['<10s', '10-60s', '1-5m', '5-15m', '15-60m', '1h+'] as const
export function durationBucket(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 10) return '<10s'
  if (seconds < 60) return '10-60s'
  if (seconds < 300) return '1-5m'
  if (seconds < 900) return '5-15m'
  if (seconds < 3600) return '15-60m'
  return '1h+'
}

/// The time from a request to its answer.
export const ANSWER_TIME_BUCKETS = ['<0.25s', '0.25-1s', '1-3s', '3-10s', '10-30s', '30s+'] as const
export function answerTimeBucket(ms: number): typeof ANSWER_TIME_BUCKETS[number] {
  if (!Number.isFinite(ms) || ms < 250) return '<0.25s'
  if (ms < 1000) return '0.25-1s'
  if (ms < 3000) return '1-3s'
  if (ms < 10_000) return '3-10s'
  if (ms < 30_000) return '10-30s'
  return '30s+'
}

/// Log files the notebook holds.
export const FILES_BUCKETS = ['0', '1-100', '100-1k', '1k-10k', '10k+'] as const
export function filesBucket(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0'
  if (n < 100) return '1-100'
  if (n < 1000) return '100-1k'
  if (n < 10_000) return '1k-10k'
  return '10k+'
}

/// Bytes of one part of the notebook on disk: finer at the low end than `archiveSizeBucket`.
export const DISK_BUCKETS = ['none', '<100MB', '100-500MB', '0.5-1GB', '1-2GB', '2-4GB', '4GB+'] as const
export function diskBucket(bytes: number): string {
  const mb = bytes / 1024 ** 2
  if (!Number.isFinite(bytes) || bytes <= 0) return 'none'
  if (mb < 100) return '<100MB'
  if (mb < 500) return '100-500MB'
  if (mb < 1024) return '0.5-1GB'
  if (mb < 2048) return '1-2GB'
  if (mb < 4096) return '2-4GB'
  return '4GB+'
}

/// Free bytes on the disk holding the notebook. `unknown` when the system cannot say.
export const FREE_BUCKETS = ['unknown', '<1GB', '1-5GB', '5-20GB', '20-100GB', '100GB+'] as const
export function freeBucket(bytes: number): string {
  const gb = bytes / 1024 ** 3
  if (!Number.isFinite(bytes) || bytes < 0) return 'unknown'
  if (gb < 1) return '<1GB'
  if (gb < 5) return '1-5GB'
  if (gb < 20) return '5-20GB'
  if (gb < 100) return '20-100GB'
  return '100GB+'
}

function notebookCount(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? Math.min(value, MAX_NOTEBOOK_COUNT) : 0
}

function listed<T extends string>(list: readonly T[], value: unknown): T | undefined {
  return typeof value === 'string' && (list as readonly string[]).includes(value) ? value as T : undefined
}

/// Counts under the listed keys only, in list order; unlisted keys go to `other` when the list has one, else are dropped.
export function listedCounts(list: readonly string[], raw: unknown): Record<string, number> {
  const out: Record<string, number> = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  const sums = new Map<string, number>()
  for (const [key, value] of Object.entries(raw)) {
    const count = notebookCount(value)
    if (!count) continue
    const into = list.includes(key) ? key : list.includes('other') ? 'other' : undefined
    if (into) sums.set(into, Math.min((sums.get(into) ?? 0) + count, MAX_NOTEBOOK_COUNT))
  }
  for (const key of list) if (sums.has(key)) out[key] = sums.get(key)!
  return out
}

/// Speed keys: a period kind and who answered, `today-old` to `longer-notebook`.
export const SPEED_KEYS: readonly string[] = PERIOD_KINDS.flatMap(kind => ANSWERERS.map(who => `${kind}-${who}`))

/// One answer-time histogram per speed key, listed keys and buckets only.
export function speedCounts(raw: unknown): Record<string, Record<string, number>> {
  const out: Record<string, Record<string, number>> = {}
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  for (const key of SPEED_KEYS) {
    const histogram = listedCounts(ANSWER_TIME_BUCKETS, (raw as Record<string, unknown>)[key])
    if (Object.keys(histogram).length) out[key] = histogram
  }
  return out
}

/// The bucket holding the median answer.
function medianBucket(histogram: Record<string, number>): string | undefined {
  const total = Object.values(histogram).reduce((a, b) => a + b, 0)
  let seen = 0
  for (const bucket of ANSWER_TIME_BUCKETS) {
    seen += histogram[bucket] ?? 0
    if (total && seen * 2 >= total) return bucket
  }
  return undefined
}

/// One day's counts, kept only under telemetry consent (src/archive/telemetry.ts).
export type NotebookCounts = {
  answered: number
  declined: Record<string, number>
  sampled: number
  mismatches: number
  /// Mismatched comparisons by the period kind compared.
  mismatchPeriods?: Record<string, number>
  fallbacks?: Record<string, number>
  writer?: Record<string, number>
  /// Answer-time histograms by speed key.
  speed?: Record<string, Record<string, number>>
  /// The day the notebook stopped answering because the user turned it off.
  switchedBack?: typeof SWITCH_SOURCES[number]
}
export type NotebookBuild = { state: string; first?: string; catchUp?: string; files?: string }
export type NotebookDisk = { database: string; frames: string; broken: string; free: string }
export type NotebookTelemetry = {
  on: boolean
  mode?: NotebookMode
  modeSet?: typeof NOTEBOOK_MODE_SOURCES[number]
  sizeBucket?: string
  buildBucket?: string
  build?: NotebookBuild
  disk?: NotebookDisk
  counts?: NotebookCounts
}
export type SnapshotNotebook = {
  on: boolean
  mode?: string
  modeSet?: string
  switchedBack?: string
  answered?: number
  declined?: Record<string, number>
  sampled?: number
  mismatches?: number
  mismatchPeriods?: Record<string, number>
  fallbacks?: Record<string, number>
  writer?: Record<string, number>
  /// The median answer-time bucket by speed key.
  speed?: Record<string, string>
  build?: NotebookBuild
  disk?: NotebookDisk
  sizeBucket?: string
  buildBucket?: string
}

/// Declined counts under listed codes only, the largest first, the rest folded into `other`.
export function notebookDeclined(raw: unknown): Record<string, number> {
  const sums = new Map<string, number>()
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const [reason, value] of Object.entries(raw)) {
      const count = notebookCount(value)
      if (!count) continue
      const key = notebookReason(reason)
      sums.set(key, Math.min((sums.get(key) ?? 0) + count, MAX_NOTEBOOK_COUNT))
    }
  }
  const ranked = [...sums].filter(([key]) => key !== 'other').sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
  let other = sums.get('other') ?? 0
  for (const [, count] of ranked.slice(MAX_REASONS - 1)) other += count
  const declined = Object.fromEntries(ranked.slice(0, MAX_REASONS - 1))
  if (other > 0) declined.other = Math.min(other, MAX_NOTEBOOK_COUNT)
  return declined
}

function buildBlock(raw: NotebookBuild | undefined): NotebookBuild | undefined {
  const state = listed(BUILD_STATES, raw?.state)
  if (!state) return undefined
  const first = listed(DURATION_BUCKETS, raw?.first)
  const catchUp = listed(DURATION_BUCKETS, raw?.catchUp)
  const files = listed(FILES_BUCKETS, raw?.files)
  return { state, ...(first ? { first } : {}), ...(catchUp ? { catchUp } : {}), ...(files ? { files } : {}) }
}

function diskBlock(raw: NotebookDisk | undefined): NotebookDisk | undefined {
  if (!raw) return undefined
  const database = listed(DISK_BUCKETS, raw.database)
  const frames = listed(DISK_BUCKETS, raw.frames)
  const broken = listed(DISK_BUCKETS, raw.broken)
  const free = listed(FREE_BUCKETS, raw.free)
  return database && frames && broken && free ? { database, frames, broken, free } : undefined
}

function notebookBlock(input: NotebookTelemetry): SnapshotNotebook {
  const counts = input.counts
  const mode = listed(NOTEBOOK_MODES, input.mode)
  const modeSet = listed(NOTEBOOK_MODE_SOURCES, input.modeSet)
  const switchedBack = listed(SWITCH_SOURCES, counts?.switchedBack)
  const mismatchPeriods = listedCounts(PERIOD_KINDS, counts?.mismatchPeriods)
  const fallbacks = listedCounts(FALLBACK_REASONS, counts?.fallbacks)
  const writer = listedCounts(WRITER_EVENTS, counts?.writer)
  const speed = Object.fromEntries(Object.entries(speedCounts(counts?.speed)).flatMap(([key, histogram]) => {
    const bucket = medianBucket(histogram)
    return bucket ? [[key, bucket]] : []
  }))
  const build = buildBlock(input.build)
  const disk = diskBlock(input.disk)
  // The notebook's own answers are sent only while it answers; with it off, only the mode, a switch back and old-way speed.
  const answering = input.on === true
  return {
    on: answering,
    ...(mode ? { mode } : {}),
    ...(modeSet ? { modeSet } : {}),
    ...(switchedBack ? { switchedBack } : {}),
    ...(counts && answering ? {
      answered: notebookCount(counts.answered),
      declined: notebookDeclined(counts.declined),
      sampled: notebookCount(counts.sampled),
      mismatches: notebookCount(counts.mismatches),
      ...(Object.keys(mismatchPeriods).length ? { mismatchPeriods } : {}),
    } : {}),
    ...(Object.keys(fallbacks).length ? { fallbacks } : {}),
    ...(Object.keys(writer).length ? { writer } : {}),
    ...(Object.keys(speed).length ? { speed } : {}),
    ...(build ? { build } : {}),
    ...(disk ? { disk } : {}),
    ...(input.sizeBucket && SIZE_BUCKETS.has(input.sizeBucket) ? { sizeBucket: input.sizeBucket } : {}),
    ...(input.buildBucket && BUILD_BUCKETS.has(input.buildBucket) ? { buildBucket: input.buildBucket } : {}),
  }
}

/// A snapshot carrying the notebook block a fresh build would carry now, or none.
export function withNotebook(snapshot: TelemetrySnapshot, notebook: NotebookTelemetry | undefined): TelemetrySnapshot {
  const { notebook: _kept, ...rest } = snapshot
  return notebook ? { ...rest, notebook: notebookBlock(notebook) } : rest
}

function round2(n: number): number {
  return Math.round(n * 100) / 100
}

/// Rates are reported to 2dp, or -1 when the denominator is empty. -1 is the
/// established "not computable" marker for these fields, so a consumer never
/// has to tell a missing rate apart from a genuine zero.
function rate2(numerator: number, denominator: number): number {
  if (denominator <= 0) return -1
  return round2(numerator / denominator)
}

function safeName(value: unknown): string {
  return typeof value === 'string' ? value.slice(0, MAX_NAME) : ''
}

/// One (model, task category) cell of the model x task cross. Raw counts; only
/// their buckets and shares ever reach the snapshot.
export type ModelTaskTurns = {
  model: string
  category: string
  turns: number
  editTurns: number
  oneShotTurns: number
}

/// What the snapshot needs that the menubar payload does not already carry.
export type TelemetrySnapshotInput = {
  modelTasks?: ModelTaskTurns[]
  /// Session wall-clock durations in minutes. Only the median's bucket is sent.
  sessionMinutes?: number[]
  /// Present only while the client's telemetry consent is on.
  notebook?: NotebookTelemetry
}

export type SnapshotTask = { name: string; turnBucket: string; share: number }
export type SnapshotModel = {
  name: string
  costBucket: string
  turnBucket: string
  oneShotRate: number
  tasks: SnapshotTask[]
}
export type SnapshotCategory = {
  name: string
  turnBucket: string
  oneShotRate: number
  topModels: string[]
}
export type SnapshotProvider = { name: string; costBucket: string }
export type SnapshotNamedCalls = { name: string; callBucket: string }

export type TelemetrySnapshot = {
  schema: number
  period: string
  providerCount: number
  costBucket: string
  models: SnapshotModel[]
  categories: SnapshotCategory[]
  providers: SnapshotProvider[]
  mcpServers: SnapshotNamedCalls[]
  skills: SnapshotNamedCalls[]
  tools: SnapshotNamedCalls[]
  sessions: { countBucket: string; medianMinutesBucket?: string }
  efficiency: { cacheHitRate?: number; retryTaxShare?: number }
  notebook?: SnapshotNotebook
}

/// The telemetry inputs as sums and a sample list, so partials of disjoint
/// sessions merge in any order.
export type TelemetryPartial = { modelTasks: Map<string, ModelTaskTurns>; sessionMinutes: number[] }

/// Buckets each behavioural turn under its primary model and its task
/// category. The primary model is the turn's first non-synthetic assistant
/// call, matching how `aggregateModelEfficiency` attributes a turn, and it is
/// shortened with `getShortModelName` so the keys line up with the payload's
/// `topModels[].name`.
function addModelTasks(rows: Map<string, ModelTaskTurns>, session: SessionSummary) {
  for (const turn of session.turns) {
    if (!isBehavioralTurn(turn)) continue
    const primary = turn.assistantCalls.find(call => getShortModelName(call.model) !== SYNTHETIC_MODEL_NAME)
    if (!primary) continue
    const model = modelRowKey(primary.model, primary.route)
    const category = CATEGORY_LABELS[turn.category] ?? turn.category
    const key = `${model}\u0000${category}`
    let row = rows.get(key)
    if (!row) {
      row = { model, category, turns: 0, editTurns: 0, oneShotTurns: 0 }
      rows.set(key, row)
    }
    row.turns++
    if (turn.hasEdits) {
      row.editTurns++
      if (turn.retries === 0) row.oneShotTurns++
    }
  }
}

/// Wall-clock length in minutes; undefined when the times do not parse or run backwards.
function sessionMinutes(session: SessionSummary): number | undefined {
  const start = Date.parse(session.firstTimestamp)
  const end = Date.parse(session.lastTimestamp)
  return !Number.isFinite(start) || !Number.isFinite(end) || end < start ? undefined : (end - start) / 60_000
}

/// `countTurns` leaves out sessions whose turn facts come from elsewhere (Claude day facts on an archive read); their minutes still count.
export function accumulateTelemetry(sessions: Iterable<SessionSummary>, countTurns: (session: SessionSummary) => boolean = () => true): TelemetryPartial {
  const partial: TelemetryPartial = { modelTasks: new Map(), sessionMinutes: [] }
  for (const session of sessions) {
    if (countTurns(session)) addModelTasks(partial.modelTasks, session)
    const minutes = sessionMinutes(session)
    if (minutes !== undefined) partial.sessionMinutes.push(minutes)
  }
  return partial
}

/// A new partial; neither input is changed.
export function mergeTelemetry(a: TelemetryPartial, b: TelemetryPartial): TelemetryPartial {
  const rows = new Map([...a.modelTasks].map(([key, row]) => [key, { ...row }]))
  for (const [key, row] of b.modelTasks) {
    const into = rows.get(key)
    if (!into) {
      rows.set(key, { ...row })
      continue
    }
    into.turns += row.turns
    into.editTurns += row.editTurns
    into.oneShotTurns += row.oneShotTurns
  }
  return { modelTasks: rows, sessionMinutes: [...a.sessionMinutes, ...b.sessionMinutes] }
}

/// The snapshot input, rows by key and minutes ascending, so it does not depend on walk order.
export function finishTelemetry(partial: TelemetryPartial): Required<Omit<TelemetrySnapshotInput, 'notebook'>> {
  return {
    modelTasks: [...partial.modelTasks].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([, row]) => ({ ...row })),
    sessionMinutes: [...partial.sessionMinutes].sort((a, b) => a - b),
  }
}

export function aggregateModelTaskTurns(projects: ProjectSummary[]): ModelTaskTurns[] {
  const rows = new Map<string, ModelTaskTurns>()
  for (const project of projects) for (const session of project.sessions) addModelTasks(rows, session)
  return [...rows.values()]
}

/// Session wall-clock lengths in minutes, for the median duration bucket.
export function sessionDurationMinutes(projects: ProjectSummary[]): number[] {
  return projects.flatMap(project => project.sessions.flatMap(session => sessionMinutes(session) ?? []))
}

function median(values: number[]): number | null {
  if (values.length === 0) return null
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  if (sorted.length % 2 === 1) return sorted[mid]!
  return (sorted[mid - 1]! + sorted[mid]!) / 2
}

type ModelRollup = {
  turns: number
  editTurns: number
  oneShotTurns: number
  tasks: Map<string, number>
}

export function buildTelemetrySnapshot(
  payload: MenubarPayload,
  input: TelemetrySnapshotInput = {},
): TelemetrySnapshot {
  const current = payload.current
  const byModel = new Map<string, ModelRollup>()
  const byCategory = new Map<string, Map<string, number>>()
  for (const row of input.modelTasks ?? []) {
    const model = safeName(row.model)
    const category = safeName(row.category)
    if (!model || !category || !Number.isFinite(row.turns) || row.turns <= 0) continue
    let rollup = byModel.get(model)
    if (!rollup) {
      rollup = { turns: 0, editTurns: 0, oneShotTurns: 0, tasks: new Map() }
      byModel.set(model, rollup)
    }
    rollup.turns += row.turns
    rollup.editTurns += Number.isFinite(row.editTurns) ? row.editTurns : 0
    rollup.oneShotTurns += Number.isFinite(row.oneShotTurns) ? row.oneShotTurns : 0
    rollup.tasks.set(category, (rollup.tasks.get(category) ?? 0) + row.turns)
    const models = byCategory.get(category) ?? new Map<string, number>()
    models.set(model, (models.get(model) ?? 0) + row.turns)
    byCategory.set(category, models)
  }

  const models: SnapshotModel[] = []
  for (const model of current.topModels ?? []) {
    if (models.length >= MAX_MODELS) break
    const name = safeName(model.name)
    if (!name) continue
    const rollup = byModel.get(name)
    const tasks: SnapshotTask[] = rollup
      ? [...rollup.tasks.entries()]
          .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
          .slice(0, MAX_TASKS_PER_MODEL)
          .map(([category, turns]) => ({
            name: category,
            turnBucket: countBucket(turns),
            share: rate2(turns, rollup.turns),
          }))
      : []
    models.push({
      name,
      costBucket: costBucket(model.cost),
      turnBucket: countBucket(rollup?.turns ?? 0),
      oneShotRate: rate2(rollup?.oneShotTurns ?? 0, rollup?.editTurns ?? 0),
      tasks,
    })
  }

  const categories: SnapshotCategory[] = []
  for (const activity of current.topActivities ?? []) {
    if (categories.length >= MAX_CATEGORIES) break
    const name = safeName(activity.name)
    if (!name) continue
    categories.push({
      name,
      turnBucket: countBucket(activity.turns),
      oneShotRate: activity.oneShotRate == null ? -1 : round2(activity.oneShotRate),
      // Ties by name: day facts and sessions meet models in different orders.
      topModels: [...(byCategory.get(name) ?? new Map<string, number>()).entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, MAX_MODELS_PER_CATEGORY)
        .map(([model]) => model),
    })
  }

  const providers: SnapshotProvider[] = Object.entries(current.providers ?? {})
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, MAX_PROVIDERS)
    .map(([name, cost]) => ({ name: safeName(name), costBucket: costBucket(cost) }))
    .filter(entry => entry.name !== '')

  const named = <T>(rows: T[] | undefined, name: (row: T) => unknown, calls: (row: T) => number): SnapshotNamedCalls[] =>
    (rows ?? [])
      .slice(0, MAX_NAMED)
      .map(row => ({ name: safeName(name(row)), callBucket: countBucket(calls(row)) }))
      .filter(entry => entry.name !== '')

  const medianMinutes = median(input.sessionMinutes ?? [])
  const cacheDenominator = current.inputTokens + current.cacheReadTokens
  const retryTaxUSD = current.retryTax?.totalUSD ?? 0

  return {
    schema: TELEMETRY_SNAPSHOT_SCHEMA,
    period: safeName(current.label),
    providerCount: Object.keys(current.providers ?? {}).length,
    costBucket: costBucket(current.cost),
    models,
    categories,
    providers,
    mcpServers: named(current.mcpServers, row => row.name, row => row.calls),
    skills: named(current.skills, row => row.name, row => row.turns),
    tools: named(current.tools, row => row.name, row => row.calls),
    sessions: {
      countBucket: countBucket(current.sessions),
      ...(medianMinutes === null ? {} : { medianMinutesBucket: minutesBucket(medianMinutes) }),
    },
    efficiency: {
      ...(cacheDenominator > 0 ? { cacheHitRate: round2(current.cacheHitPercent / 100) } : {}),
      ...(current.cost > 0 ? { retryTaxShare: round2(retryTaxUSD / current.cost) } : {}),
    },
    ...(input.notebook ? { notebook: notebookBlock(input.notebook) } : {}),
  }
}
