import { ArchiveWriter } from './writer.js'
import { compression } from './codec.js'
import { existsSync, statSync } from 'node:fs'
import { archivePath, readSnapshot } from './database.js'
import { adapters, defaultAdapter, getAdapter, type ArchiveAdapter } from './adapter.js'
import { ARCHIVED_TOOLS } from './tools.js'
import { archiveProgress, type ArchiveProgress } from './plan.js'
import { claudeAccountEmails } from '../claude-identity.js'
import { cursorImportPath, replacedProviders } from '../cursor-import.js'
import { hasCachedEntries, loadCache, storedSectionIds } from '../session-cache.js'
import { dateOf } from './coverage.js'
import { derivationKey, missingStatusSql, olderSourcesSql, statelessSql } from './writer.js'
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
/// A tool's copy that this process last made is skipped while nothing it read can have changed: the tool's
/// stored sessions are the same section, the notebook's last step of it is that copy, made today, under the
/// current derivation and with nothing left to read. Its plan would find every source as stored.
export async function buildArchivedTools(maxSeconds = Infinity, background = false, only?: string) {
  const results = []
  const stored = storedProviders()
  const before = await toolInputs()
  const steps = toolSteps(name => copies.has(copyKey(name)))
  for (const name of ARCHIVED_TOOLS) {
    if (name === 'claude' || (only && name !== only)) continue
    if (stored && !stored.has(name) && !hasCachedEntries(await loadCache(undefined, false, name), name)) continue
    const adapter = getAdapter(name)
    if (copiedAsIs(name, adapter, before?.get(name), steps.get(name))) continue
    results.push({ name, ...await timeAsync(`tool.copy.${name}`, () => buildArchive(maxSeconds, { ...adapter, background })) })
  }
  // A copy is remembered only when no save changed its section while it read it.
  const after = await toolInputs()
  const now = toolSteps(() => false)
  for (const built of results) {
    const key = copyKey(built.name)
    const input = before?.get(built.name)
    const step = now.get(built.name)
    if (built.complete && !('setAside' in built) && input !== undefined && input === after?.get(built.name) && step) copies.set(key, { input, started: step.started })
    else copies.delete(key)
  }
  return results
}

const copies = new Map<string, { input: string; started: string }>()
const copyKey = (name: string) => `${archivePath()}\u0000${name}`

/// `settled`: the last step left nothing for a step to read or redo (checked only when asked).
type ToolStep = { started: string; key: string | null; settled: boolean }

function copiedAsIs(name: string, adapter: ArchiveAdapter, input: string | undefined, step: ToolStep | undefined) {
  const copy = copies.get(copyKey(name))
  return !!copy && !!step && input !== undefined && copy.input === input && copy.started === step.started
    && step.settled && step.key === derivationKey(adapter) && dateOf(step.started) === dateOf(Date.now())
}

/// What a tool's copy reads besides the notebook, by tool: its stored-sessions section, and the Cursor import for
/// the tools it replaces calls of.
async function toolInputs(): Promise<Map<string, string> | undefined> {
  const sections = await storedSectionIds()
  if (!sections) return undefined
  let imported = 'none'
  try {
    const info = statSync(cursorImportPath())
    imported = `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`
  } catch { /* no import */ }
  const replaced = new Set(replacedProviders())
  return new Map([...sections].map(([name, section]) => [name, replaced.has(name) ? `${section}\u0000${imported}` : section]))
}

/// Each tool's last step as the notebook holds it; `check` names the tools whose `settled` is looked at.
function toolSteps(check: (name: string) => boolean): Map<string, ToolStep> {
  const path = archivePath()
  if (!existsSync(path)) return new Map()
  try {
    return readSnapshot(path, db => {
      const ranges = db.prepare('SELECT 1 FROM source_coverage WHERE provider=$provider LIMIT 1')
      const older = db.prepare(olderSourcesSql)
      const stateless = db.prepare(statelessSql)
      const missing = db.prepare(missingStatusSql)
      const settled = (provider: string) => {
        const version = adapters.find(adapter => adapter.provider === provider)?.filterVersion
        return version !== undefined && !ranges.get({ provider }) && !older.get({ provider, version })
          && !stateless.get({ provider }) && !missing.get({ provider })
      }
      return new Map(db.prepare('SELECT provider, complete, derivation_key, step_started_at FROM state').all()
        .filter(row => typeof row.step_started_at === 'string')
        .map(row => {
          const provider = String(row.provider)
          return [provider, {
            started: String(row.step_started_at), key: row.derivation_key == null ? null : String(row.derivation_key),
            settled: !!row.complete && check(provider) && settled(provider),
          }]
        }))
    }, 0)
  } catch {
    return new Map()
  }
}

/// Whether the notebook holds a step of any tool other than Claude.
export function toolsStepped(): boolean {
  const path = archivePath()
  if (!existsSync(path)) return false
  try {
    return readSnapshot(path, db => !!db.prepare("SELECT 1 FROM state WHERE provider<>'claude' LIMIT 1").get(), 0)
  } catch {
    return false
  }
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
