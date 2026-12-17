import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { ArchiveProgress } from '../archive/plan.js'
import { archivePath, keepPrivate, openSqlite } from '../archive/database.js'
import type { SetAside } from '../archive/repair.js'
import type { ShadowMismatch } from './compare.js'
import { emptyRead, readPendingDeltas, removePending, type ShadowDelta, writeMismatchLines, writePending } from './diagnostics.js'

type ShadowBuildProgress = ArchiveProgress & {
  mode: 'catching-up' | 'keeping-up'
  estimatedSecondsRemaining: number | null
}

export type ShadowBuild = {
  time: string
  seconds: number
  filesRead: number
  complete: boolean
  error?: string
  progress?: ShadowBuildProgress
  /** A broken archive this build moved aside before building again from the logs. */
  setAside?: SetAside
}

type ShadowStatus = ShadowDelta & {
  lastBuild: ShadowBuild | null
  startedAt?: number
  /** The process that reserved the build at startedAt. */
  startedBy?: number
  appliedIds?: string[]
}

const TAIL_SIZE = 10
const RETRY_LIMIT = 3
const RETRY_DELAYS_MS = [25, 100, 500, 1000]

function emptyStatus(): ShadowStatus {
  return {
    read: emptyRead(),
    requestsCompared: 0,
    daysCompared: 0,
    daysSkippedByReason: {},
    daysMoving: 0,
    mismatches: 0,
    firstMismatchTime: null,
    lastMismatchTime: null,
    firstComparedTime: null,
    lastComparedTime: null,
    droppedRecords: 0,
    incomplete: false,
    lastTenLines: [],
    lastBuild: null,
  }
}

function emptyDelta(): ShadowDelta {
  const { lastBuild: _lastBuild, startedAt: _startedAt, startedBy: _startedBy, appliedIds: _appliedIds, ...delta } = emptyStatus()
  return delta
}

function database() {
  return join(dirname(archivePath()), 'shadow.sqlite')
}

function mergeStored(raw: unknown): ShadowStatus {
  const value = raw && typeof raw === 'object' ? raw as Partial<ShadowStatus> : {}
  const status: ShadowStatus = {
    ...emptyStatus(),
    ...value,
    read: { ...emptyRead(), ...value.read },
    daysSkippedByReason: value.daysSkippedByReason && typeof value.daysSkippedByReason === 'object'
      ? value.daysSkippedByReason
      : {},
    lastTenLines: Array.isArray(value.lastTenLines) ? value.lastTenLines.slice(-TAIL_SIZE) : [],
    appliedIds: Array.isArray(value.appliedIds) ? value.appliedIds.filter(id => typeof id === 'string') : [],
  }
  if ((status.daysCompared > 0 || status.mismatches > 0)
    && (!status.firstComparedTime || !status.lastComparedTime)) status.incomplete = true
  return status
}

function readRow(db: DatabaseSync): ShadowStatus {
  const row = db.prepare('SELECT data FROM stats WHERE id=1').get() as { data?: unknown } | undefined
  return row ? mergeStored(JSON.parse(String(row.data))) : emptyStatus()
}

function tail(lines: readonly ShadowMismatch[]): ShadowMismatch[] {
  return [...lines].sort((a, b) => a.time.localeCompare(b.time)).slice(-TAIL_SIZE)
}

function addDelta(target: ShadowDelta, source: ShadowDelta): void {
  for (const key of ['answered', 'sampled', 'skippedMoved', 'skippedBudget', 'mismatches', 'failed'] as const) target.read[key] += source.read[key]
  const timing = source.read.lastSample
  if (timing && timing.startedAt >= (target.read.lastSample?.startedAt ?? '')) target.read.lastSample = timing
  const reasons = target.read.fallbacksByReason
  for (const [reason, count] of Object.entries(source.read.fallbacksByReason)) reasons[reason] = (reasons[reason] ?? 0) + count
  target.requestsCompared += source.requestsCompared
  target.daysCompared += source.daysCompared
  target.daysMoving += source.daysMoving
  target.mismatches += source.mismatches
  target.droppedRecords += source.droppedRecords
  target.lastTenLines = tail([...target.lastTenLines, ...source.lastTenLines])
  for (const reason of Object.keys(source.daysSkippedByReason)) {
    target.daysSkippedByReason[reason] = (target.daysSkippedByReason[reason] ?? 0) + source.daysSkippedByReason[reason]!
  }
  for (const [key, value] of [
    ['firstComparedTime', source.firstComparedTime],
    ['firstMismatchTime', source.firstMismatchTime],
  ] as const) {
    if (value !== null && (target[key] === null || value < target[key]!)) target[key] = value
  }
  for (const [key, value] of [
    ['lastComparedTime', source.lastComparedTime],
    ['lastMismatchTime', source.lastMismatchTime],
  ] as const) {
    if (value !== null && (target[key] === null || value > target[key]!)) target[key] = value
  }
}

function applyDelta(status: ShadowStatus, delta: ShadowDelta): void {
  addDelta(status, delta)
  if (delta.droppedRecords > 0) status.incomplete = true
}

function hasPending(delta: ShadowDelta): boolean {
  return delta.read.answered > 0 || delta.read.sampled > 0 || delta.read.skippedMoved > 0 || delta.read.skippedBudget > 0 || delta.read.failed > 0
    || Object.keys(delta.read.fallbacksByReason).length > 0
    || delta.requestsCompared > 0 || delta.daysCompared > 0 || delta.daysMoving > 0
    || delta.mismatches > 0 || delta.droppedRecords > 0
    || Object.keys(delta.daysSkippedByReason).length > 0
}

let pending = emptyDelta()
let failedFlushes = 0
let flushTimer: ReturnType<typeof setTimeout> | undefined
let spillWarningIssued = false

function spillPending(): boolean {
  if (!hasPending(pending)) return true
  // Detail lines are expendable at shutdown; aggregate counts are not.
  const delta = { ...pending, droppedRecords: pending.droppedRecords + pending.lastTenLines.length, lastTenLines: [] }
  if (!writePending(delta)) {
    if (!spillWarningIssued) {
      spillWarningIssued = true
      process.stderr.write('codeburn archive shadow: failed to persist pending diagnostics\n')
    }
    return false
  }
  pending = emptyDelta()
  failedFlushes = 0
  return true
}

function scheduleFlush(): void {
  if (flushTimer || !hasPending(pending)) return
  const delay = RETRY_DELAYS_MS[Math.min(failedFlushes, RETRY_DELAYS_MS.length - 1)]!
  flushTimer = setTimeout(() => {
    flushTimer = undefined
    flushComparisons()
  }, delay)
  flushTimer.unref?.()
}

// A build's start and result are written once each and must land: a reader holding the status for a moment
// would otherwise drop them, and a dropped result leaves the next step waiting a whole interval.
const BUILD_WRITE_WAIT_MS = 2000

function update(change: (status: ShadowStatus) => void | false = () => undefined, waitMs = 0): boolean {
  const path = database()
  let db: DatabaseSync | undefined
  try {
    keepPrivate(path)
    db = openSqlite(path, false)
    db.exec(`PRAGMA busy_timeout = ${waitMs}; PRAGMA synchronous = NORMAL; BEGIN IMMEDIATE; CREATE TABLE IF NOT EXISTS stats (id INTEGER PRIMARY KEY, data TEXT NOT NULL)`)
    const status = readRow(db)
    const recovered = readPendingDeltas()
    if (!recovered.ok) {
      db.exec('ROLLBACK')
      return false
    }
    // Keep names through commit so a crash before deletion cannot apply twice.
    const applied = new Set(status.appliedIds ?? [])
    for (const { name, delta } of recovered.files) {
      if (!applied.has(name)) applyDelta(status, delta)
    }
    status.appliedIds = recovered.files.map(({ name }) => name)
    const hadFreshTail = pending.lastTenLines.length > 0
    applyDelta(status, pending)
    if (change(status) === false) {
      db.exec('ROLLBACK')
      return false
    }
    db.prepare('INSERT OR REPLACE INTO stats (id, data) VALUES (1, $data)').run({ data: JSON.stringify(status) })
    if (hadFreshTail) writeMismatchLines(status.lastTenLines)
    db.exec('COMMIT')
    pending = emptyDelta()
    failedFlushes = 0
    for (const { name } of recovered.files) removePending(name)
    return true
  } catch {
    try { db?.exec('ROLLBACK') } catch { /* no transaction */ }
    return false
  } finally {
    db?.close()
  }
}

function flush(schedule: boolean): boolean {
  if (flushTimer) {
    clearTimeout(flushTimer)
    flushTimer = undefined
  }
  if (!hasPending(pending)) return true
  if (!update()) {
    failedFlushes++
    if (failedFlushes >= RETRY_LIMIT && pending.lastTenLines.length > 0) {
      pending.droppedRecords += pending.lastTenLines.length
      pending.lastTenLines = []
    }
    if (schedule) scheduleFlush()
    return false
  }
  return true
}

export function flushComparisons(): boolean {
  return flush(true)
}

export async function flushComparisonsUntil(deadline: number): Promise<void> {
  let delay = 25
  while (!flush(false)) {
    const remaining = deadline - performance.now()
    if (remaining <= 0) {
      spillPending()
      return
    }
    await new Promise<void>(resolve => setTimeout(resolve, Math.min(delay, remaining)))
    delay = Math.min(delay * 2, 1000)
  }
}

export function readShadowStatus(): Omit<ShadowStatus, 'startedAt' | 'startedBy'> {
  const path = database()
  let status: ShadowStatus
  if (!existsSync(path)) {
    status = emptyStatus()
  } else {
    try {
      const db = openSqlite(path, true)
      // A build's start or result holds the file while it commits; reading then would see an empty status.
      try {
        db.exec(`PRAGMA busy_timeout = ${BUILD_WRITE_WAIT_MS}`)
        status = readRow(db)
      } finally { db.close() }
    } catch {
      status = { ...emptyStatus(), incomplete: true }
    }
  }
  if (hasPending(pending)) applyDelta(status, pending)
  const recovered = readPendingDeltas()
  if (!recovered.ok || recovered.files.length > 0) status.incomplete = true
  const { startedAt: _startedAt, startedBy: _startedBy, appliedIds: _appliedIds, ...visible } = status
  return visible
}

export function recordComparison(
  daysCompared: number,
  skipped: Record<string, number>,
  moving: number,
  mismatches: ShadowMismatch[],
): void {
  const now = new Date().toISOString()
  const delta = emptyDelta()
  delta.requestsCompared = daysCompared > 0 ? 1 : 0
  delta.daysCompared = Math.max(0, daysCompared)
  delta.daysMoving = Math.max(0, moving)
  delta.daysSkippedByReason = Object.fromEntries(
    Object.entries(skipped).filter(([, count]) => Number.isFinite(count) && count > 0),
  )
  delta.mismatches = mismatches.length
  delta.firstMismatchTime = mismatches.reduce<string | null>((value, row) => value === null || row.time < value ? row.time : value, null)
  delta.lastMismatchTime = mismatches.reduce<string | null>((value, row) => value === null || row.time > value ? row.time : value, null)
  if (daysCompared > 0) {
    delta.firstComparedTime = now
    delta.lastComparedTime = now
  }
  delta.lastTenLines = mismatches.slice(-TAIL_SIZE)
  addDelta(pending, delta)
  scheduleFlush()
}

export function recordRead(result: 'answered' | 'sampled' | 'skippedMoved' | 'skippedBudget' | 'failed' | { reason: string }, mismatch?: ShadowMismatch, timing?: ShadowDelta['read']['lastSample']): void {
  if (timing) pending.read.lastSample = timing
  if (typeof result === 'string') pending.read[result]++
  else {
    const reasons = pending.read.fallbacksByReason
    reasons[result.reason] = (reasons[result.reason] ?? 0) + 1
  }
  if (mismatch) {
    pending.read.mismatches++
    pending.lastTenLines = tail([...pending.lastTenLines, mismatch])
    pending.firstMismatchTime ??= mismatch.time
    pending.lastMismatchTime = mismatch.time
  }
  if (typeof result === 'string') scheduleFlush()
}

export function recordBuild(build: ShadowBuild): void {
  update(status => {
    delete status.startedAt
    delete status.startedBy
    status.lastBuild = build
  }, BUILD_WRITE_WAIT_MS)
}

/// Whether the process that reserved a build is gone. A step its helper killed mid-build never records, and its
/// reservation would turn every later step away for a whole interval.
function reservationGone(pid: number | undefined): boolean {
  if (!Number.isInteger(pid) || pid! <= 0 || pid === process.pid) return false
  try {
    process.kill(pid!, 0)
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH'
  }
}

export function tryStartBuild(time: string, intervalMs: number, pid = process.pid): boolean {
  return update(status => {
    const reserved = status.startedAt !== undefined && !reservationGone(status.startedBy) ? status.startedAt : undefined
    const previous = reserved ?? (status.lastBuild && (status.lastBuild.complete || status.lastBuild.error)
      ? Date.parse(status.lastBuild.time) : null)
    const now = Date.parse(time)
    if (previous !== null && now - previous < intervalMs) return false
    status.startedAt = now
    status.startedBy = pid
  }, BUILD_WRITE_WAIT_MS)
}
