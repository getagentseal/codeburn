import { ArchiveWriter } from './writer.js'
import { compression } from './codec.js'
import { existsSync } from 'node:fs'
import { archivePath, readSnapshot } from './database.js'
import { defaultAdapter, getAdapter, type ArchiveAdapter } from './adapter.js'
import { ARCHIVED_TOOLS } from './tools.js'
import { archiveProgress, type ArchiveProgress } from './plan.js'
import { claudeAccountEmails } from '../claude-identity.js'
import { hasCachedEntries, loadCache } from '../session-cache.js'
import { compactArchive, redactStale, type CompactResult } from './compact.js'
import { brokenBy, framesUnreadable, pruneBrokenCopies, setAside, type SetAside } from './repair.js'
import { ensureRoom, freeBytes, isDiskFull } from './space.js'
import { noteBuildStep, noteFallback } from './telemetry.js'
import { markMemory, timeAsync, timeSync, timedIterator } from './timings.js'

type Progress = (progress: ArchiveProgress, workRemained: boolean) => void

/**
 * A broken archive is moved aside and built again from the logs: before the
 * step when a quick check or the step's share of the frame check finds it, or
 * after the step's error when a full check confirms what the error pointed at.
 */
/// Steps every tool other than Claude whose reads come from the archive; until a tool
/// is stepped, a read for it or for all declines. A tool with no stored sessions and
/// nothing in the archive is not stepped: it reads its own (empty) sessions, as a tool
/// outside the set does, and each step would hold the archive for nothing.
export async function buildArchivedTools(maxSeconds = Infinity, background = false, only?: string) {
  const results = []
  const stored = storedProviders()
  for (const name of ARCHIVED_TOOLS) {
    if (name === 'claude' || (only && name !== only)) continue
    if (stored && !stored.has(name) && !hasCachedEntries(await loadCache(undefined, false, name), name)) continue
    results.push({ name, ...await timeAsync(`tool.copy.${name}`, () => buildArchive(maxSeconds, { ...getAdapter(name), background })) })
  }
  return results
}

/// The tools the archive holds sources for, or undefined when it cannot say.
export function storedProviders(): Set<string> | undefined {
  const path = archivePath()
  if (!existsSync(path)) return new Set()
  try {
    return readSnapshot(path, db => new Set(db.prepare('SELECT DISTINCT provider FROM sources').all().map(row => String(row.provider))), 0)
  } catch {
    return undefined
  }
}

export async function buildArchive(maxSeconds = Infinity, adapter: ArchiveAdapter = defaultAdapter, onProgress?: Progress) {
  const path = archivePath()
  // A step starts only with room for it; a write that still meets a full disk rolls back to the last commit.
  try {
    ensureRoom(path)
  } catch (error) {
    noteFallback('no-room')
    throw error
  }
  let remaining: number | undefined
  const watched: Progress = (progress, workRemained) => {
    remaining = progress.filesRemaining
    onProgress?.(progress, workRemained)
  }
  const timed = (result: { seconds: number; filesRead: number; filesFound: number; complete: boolean }, rebuilt: boolean) => {
    if (rebuilt) noteFallback('damaged')
    if (adapter.provider === 'claude') noteBuildStep({ ...result, remaining: remaining ?? (result.complete ? 0 : 1), rebuilt })
  }
  const before = setAside(path) ?? (framesUnreadable(path) ? setAside(path, 'frames-unreadable') : undefined)
  let moved: SetAside | undefined
  try {
    const result = await buildStep(maxSeconds, adapter, watched)
    const failed = [result.redaction, 'compaction' in result ? result.compaction : null].find(step => step && 'error' in step) as { error: string } | undefined
    const reason = !before && failed && brokenBy(new Error(failed.error))
    moved = reason ? setAside(path, reason) : undefined
    if (!moved) {
      timed(result, !!before)
      return before ? { ...result, setAside: before } : result
    }
  } catch (error) {
    if (isDiskFull(error, path)) noteFallback('disk-full')
    const reason = !before && brokenBy(error)
    moved = reason ? setAside(path, reason) : undefined
    if (!moved) throw error
  }
  const rebuilt = await buildStep(maxSeconds, adapter, watched)
  timed(rebuilt, true)
  return { ...rebuilt, setAside: moved }
}

const LOOK_EVERY_MS = 60 * 60_000
let lookedAt = -Infinity
let told = false

/// After a complete step, at most once an hour: removes broken copies the live notebook now holds all of, and says
/// once per process which kept ones are large or crowd a low disk.
function lookAtBrokenCopies(path: string) {
  if (Date.now() - lookedAt < LOOK_EVERY_MS) return
  lookedAt = Date.now()
  try {
    const { notice } = pruneBrokenCopies(path, freeBytes(path))
    if (notice && !told) {
      told = true
      process.stderr.write(notice + '\n')
    }
  } catch { /* the next look tries again */ }
}

async function buildStep(maxSeconds: number, adapter: ArchiveAdapter, onProgress?: Progress) {
  const started = performance.now()
  const expired = () => performance.now() - started >= maxSeconds * 1000
  const emails = await claudeAccountEmails()
  const path = archivePath()
  // Frames no reread will replace are stored under the current redactor before the writer reads facts from them.
  let redaction: CompactResult | { error: string } | null = null
  try {
    redaction = timeSync('step.redactStale', () => redactStale(path))
  } catch (error) {
    redaction = { error: (error as Error).message }
  }
  const writer = new ArchiveWriter(path, adapter)
  let built
  try {
    const { paths, changes, skipped, errors, pending: planned, sources: plannedSources = [] } = await timeAsync(`step.plan.${adapter.provider}`, () => adapter.plan(writer.sources))
    const pending = new Map(planned ?? [])
    const result = {
      filesFound: paths.length,
      filesRead: 0,
      filesSkipped: skipped,
      filesGone: 0,
      bytesRead: 0,
      bytesSkipped: 0,
      oversizedLines: [] as { path: string; offset: number; bytes: number }[],
      bytesKept: 0,
      bytesDropped: Object.assign(Object.create(null), Object.fromEntries(adapter.filterRules.map(rule => [rule, 0]))) as Record<string, number>,
      bytesWrittenCompressed: 0,
      compression,
      sourcesReread: 0,
      olderFormat: { sources: 0, frames: 0 },
      rowsWritten: writer.rowsWritten,
      seconds: 0,
      // A whole-file step reads one log however long planning took, so every step moves.
      complete: paths.length === skipped || !!adapter.wholeFiles || !expired(),
      errors,
      ...(writer.repricing ? { repriced: true } : {}),
      /** Sources whose status sums a step checked against new prices. */
      repricedSources: undefined as number | undefined,
    }
    let endSource: ((ok: boolean) => void) | undefined
    if (result.complete) {
      for await (const input of timedIterator(`main.waitForWorkers.${adapter.provider}`, changes)) {
        if (expired() && (!adapter.wholeFiles || (input.first && result.filesRead > 0))) {
          endSource?.(true)
          result.complete = false
          break
        }
        const { path, first, last } = input
        if ('error' in input) {
          endSource?.(false)
          endSource = undefined
          const previous = planned?.get(path)
          if (previous) pending.set(path, { ...previous, reason: 'failed' })
          errors.push(input.error)
          continue
        }
        if (first && !last) {
          const release = writer.beginSource(path, input.translator)
          const before = {
            filesRead: result.filesRead,
            bytesRead: result.bytesRead,
            bytesSkipped: result.bytesSkipped,
            oversizedCount: result.oversizedLines.length,
            bytesKept: result.bytesKept,
            bytesWrittenCompressed: result.bytesWrittenCompressed,
            bytesDropped: Object.assign(Object.create(null), result.bytesDropped),
          }
          endSource = ok => {
            release(ok)
            if (!ok) {
              const { oversizedCount, ...snapshot } = before
              Object.assign(result, snapshot)
              result.oversizedLines.length = oversizedCount
            }
          }
        }
        if (first) result.filesRead++

        result.bytesRead += input.bytes
        const { frame } = input
        if (frame || last || first) writer.commit(input)
        if (input.remaining) {
          if (last || !planned?.get(path)?.affectedThrough) pending.set(path, input.remaining)
        } else pending.delete(path)
        if (last && input.remaining?.reason === 'changed') result.complete = false
        if (last && input.older) result.sourcesReread++
        if (last) {
          endSource?.(true)
          endSource = undefined
        }
        if (!frame) continue
        const oversized = input.skipped
        if (oversized) {
          result.bytesSkipped += oversized.bytes
          result.oversizedLines.push({ path, offset: oversized.offset, bytes: oversized.bytes })
        }
        result.bytesWrittenCompressed += frame.data.byteLength
        for (const metric of Object.values(frame.metrics.kinds)) result.bytesKept += metric.bytesKept
        for (const [rule, metric] of Object.entries(frame.metrics.rules)) {
          result.bytesDropped[rule] = (result.bytesDropped[rule] ?? 0) + metric.bytesDropped
        }
      }
    }
    let workRemained = !result.complete && [...pending.values()].some(value => value.reason !== 'failed')
    result.complete &&= !errors.length
    markMemory(`before-finish.${adapter.provider}`)
    result.filesGone = await timeAsync(`finish.total.${adapter.provider}`, () => writer.finish(result.complete, paths, pending, emails, expired))
    result.olderFormat = writer.olderFormat()
    result.seconds = (performance.now() - started) / 1000
    // A price change not yet redone for every day goes on in the next step.
    if (writer.repriceLeft !== undefined) {
      result.complete = false
      workRemained = true
    }
    onProgress?.(archiveProgress(plannedSources, writer.sources), workRemained)
    if (writer.repricedSources) result.repricedSources = writer.repricedSources
    built = result
  } finally {
    writer.close()
  }
  const redacted: { redaction?: CompactResult | { error: string } } = redaction && ('error' in redaction || redaction.framesRedacted) ? { redaction } : {}
  if (!built.complete) return { ...built, ...redacted }
  // A finished reread or replay leaves superseded frames and free pages behind.
  let compaction: CompactResult | { error: string } | null
  try {
    compaction = timeSync(`step.compaction.${adapter.provider}`, () => compactArchive(path))
    markMemory(`after-compaction.${adapter.provider}`)
  } catch (error) {
    compaction = { error: (error as Error).message }
  }
  lookAtBrokenCopies(path)
  return compaction && ('error' in compaction || compaction.framesReclaimed || compaction.framesRedacted || compaction.statusFramesShared || compaction.vacuumed) ? { ...built, ...redacted, compaction } : { ...built, ...redacted }
}
