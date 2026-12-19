import { randomUUID } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { archivePath } from '../archive/database.js'
import type { ShadowMismatch } from './compare.js'

export type ReadCounters = {
  answered: number
  fallbacksByReason: Record<string, number>
  sampled: number
  skippedMoved: number
  skippedBudget: number
  lastSample?: { repliedAt: string; startedAt: string; milliseconds: number }
  mismatches: number
  failed: number
}

export function emptyRead(): ReadCounters {
  return { answered: 0, fallbacksByReason: {}, sampled: 0, skippedMoved: 0, skippedBudget: 0, mismatches: 0, failed: 0 }
}

export type ShadowDelta = {
  read: ReadCounters
  requestsCompared: number
  daysCompared: number
  daysSkippedByReason: Record<string, number>
  daysMoving: number
  mismatches: number
  firstMismatchTime: string | null
  lastMismatchTime: string | null
  firstComparedTime: string | null
  lastComparedTime: string | null
  droppedRecords: number
  incomplete: boolean
  lastTenLines: ShadowMismatch[]
}

export type PendingDelta = { name: string; delta: ShadowDelta }
export type PendingRead = { ok: boolean; files: PendingDelta[] }

const pendingName = /^pending-[0-9a-f-]+\.json$/

export function shadowDirectory(): string {
  return join(dirname(archivePath()), 'shadow')
}

export function writeMismatchLines(lines: ShadowMismatch[]): void {
  if (!lines.length) return
  const directory = shadowDirectory()
  const target = join(directory, 'mismatches.jsonl')
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    writeFileSync(target + '.tmp', lines.map(line => JSON.stringify(line) + '\n').join(''), { mode: 0o600 })
    renameSync(target + '.tmp', target)
  } catch {
    // The database row remains authoritative when the diagnostic tail cannot be published.
  }
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function parseDelta(raw: unknown): ShadowDelta | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const value = raw as Partial<ShadowDelta>
  if (![value.requestsCompared, value.daysCompared, value.daysMoving, value.mismatches, value.droppedRecords].every(finite)) return undefined
  if (!value.daysSkippedByReason || typeof value.daysSkippedByReason !== 'object') return undefined
  const skipped: Record<string, number> = {}
  for (const [reason, count] of Object.entries(value.daysSkippedByReason)) {
    if (!finite(count)) return undefined
    if (count > 0) skipped[reason] = count
  }
  const times = ['firstMismatchTime', 'lastMismatchTime', 'firstComparedTime', 'lastComparedTime'] as const
  if (times.some(key => value[key] !== null && typeof value[key] !== 'string')) return undefined
  const read = { ...emptyRead(), ...value.read }
  if (![read.answered, read.sampled, read.skippedMoved, read.skippedBudget, read.mismatches, read.failed].every(finite)
    || !read.fallbacksByReason || typeof read.fallbacksByReason !== 'object'
    || !Object.values(read.fallbacksByReason).every(finite)) return undefined
  return {
    read,
    requestsCompared: value.requestsCompared!,
    daysCompared: value.daysCompared!,
    daysSkippedByReason: skipped,
    daysMoving: value.daysMoving!,
    mismatches: value.mismatches!,
    firstMismatchTime: value.firstMismatchTime ?? null,
    lastMismatchTime: value.lastMismatchTime ?? null,
    firstComparedTime: value.firstComparedTime ?? null,
    lastComparedTime: value.lastComparedTime ?? null,
    droppedRecords: value.droppedRecords!,
    incomplete: value.incomplete === true,
    lastTenLines: [],
  }
}

export function readPendingDeltas(): PendingRead {
  const directory = shadowDirectory()
  let names: string[]
  try {
    names = readdirSync(directory).filter(name => pendingName.test(name))
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? { ok: true, files: [] } : { ok: false, files: [] }
  }
  const files: PendingDelta[] = []
  for (const name of names) {
    try {
      const delta = parseDelta(JSON.parse(readFileSync(join(directory, name), 'utf8')))
      if (!delta) return { ok: false, files: [] }
      files.push({ name, delta })
    } catch {
      return { ok: false, files: [] }
    }
  }
  return { ok: true, files }
}

export function removePending(name: string): void {
  try { unlinkSync(join(shadowDirectory(), name)) } catch { /* a later update can retry cleanup */ }
}

export function writePending(delta: ShadowDelta): boolean {
  const directory = shadowDirectory()
  const name = `pending-${randomUUID()}.json`
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    const temporary = join(directory, `.${name}.tmp`)
    writeFileSync(temporary, JSON.stringify({ ...delta, lastTenLines: [] }), { mode: 0o600 })
    renameSync(temporary, join(directory, name))
    return true
  } catch {
    return false
  }
}
