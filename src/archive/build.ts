import { ArchiveWriter } from './writer.js'
import { compression } from './codec.js'
import { existsSync, statSync } from 'node:fs'
import { archivePath, commitWriter, hasCopyNote, openWriter, readSnapshot } from './database.js'
import { adapters, defaultAdapter, getAdapter, type ArchiveAdapter } from './adapter.js'
import { ARCHIVED_TOOLS } from './tools.js'
import { archiveProgress, type ArchiveProgress } from './plan.js'
import { claudeAccountEmails } from '../claude-identity.js'
import { cursorImportPath, replacedProviders } from '../cursor-import.js'
import { hasCachedEntries, loadCache, storedSectionIds } from '../session-cache.js'
import { dateOf } from './coverage.js'
import { derivationKey, missingStatusSql, statelessSql } from './writer.js'
import { compactArchive, redactStale, type CompactResult } from './compact.js'
import { brokenBy, framesUnreadable, pruneBrokenCopies, setAside, type SetAside } from './repair.js'
import { ensureRoom, freeBytes, isDiskFull } from './space.js'
import { noteBuildStep, noteFallback } from './telemetry.js'
import { markMemory, timeAsync, timeSync, timedIterator } from './timings.js'
import { scrub, trace, traceOn } from './trace.js'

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
/// A tool's copy is skipped while nothing it read can have changed: the notebook's last step of the tool noted, in
/// the same commit, the stored-sessions section it copied, that section is the one stored now, and the step was made
/// under the current derivation with nothing left to read. Its plan would find every source as stored. A step made on
/// an earlier day only moves to today: the copy would write nothing but its step time and note.
/// `declined`: the tool whose read declined; it is copied whatever its note says, since the read found it stale.
export async function buildArchivedTools(maxSeconds = Infinity, background = false, only?: string, declined?: string) {
  const results = []
  const stored = storedProviders()
  // A resident helper holds a feed's stored sessions back from the disk for a while; the note names what is on disk,
  // so it would match while the copy has newer sessions to read. They are saved first.
  const { flushPendingShardPublish, hasPendingShardPublish } = await import('../parser.js')
  if (hasPendingShardPublish()) await timeAsync('tool.flushStored', flushPendingShardPublish)
  const inputs = await toolInputs()
  const steps = toolSteps(inputs)
  const skipped: Record<string, string> = {}
  const moving: { name: string; step: ToolStep; key: string; input: string }[] = []
  for (const name of ARCHIVED_TOOLS) {
    if (name === 'claude' || (only && name !== only)) continue
    if (stored && !stored.has(name) && !hasCachedEntries(await loadCache(undefined, false, name), name)) {
      skipped[name] = 'nothing-stored'
      continue
    }
    const adapter = getAdapter(name)
    const step = steps.get(name)
    const key = derivationKey(adapter)
    if (step?.settled && step.key === key && name !== declined) {
      if (dateOf(step.started) === dateOf(Date.now())) {
        skipped[name] = 'copy-note'
        continue
      }
      moving.push({ name, step, key, input: inputs!.get(name)! })
      continue
    }
    // A save that changes the section while the copy reads it names a new one, which the next step finds unnoted.
    const copyNote = inputs?.get(name)
    results.push({ name, ...await timeAsync(`tool.copy.${name}`, () => buildArchive(maxSeconds, { ...adapter, background, copyNote })) })
  }
  for (const name of moving.length ? timeSync('tool.dayMove', () => moveToToday(moving)) : []) skipped[name] = 'day-moved'
  if (traceOn()) {
    trace('tools', {
      copied: Object.fromEntries(results.map(built => [built.name, built.filesRead])), skipped,
      copyNoteHits: Object.values(skipped).filter(why => why === 'copy-note').length,
      dayMoved: Object.values(skipped).filter(why => why === 'day-moved').length,
      ...background ? { background } : {}, ...only ? { only } : {},
    })
  }
  return results
}

/// Moves the steps of tools whose copy would read nothing to today, in one commit: the step time and the note a copy
/// of the same section would write. A tool another process stepped since `toolSteps` looked is left for its next step.
function moveToToday(moving: { name: string; step: ToolStep; key: string; input: string }[]): string[] {
  const { db } = openWriter(archivePath())
  try {
    const move = db.prepare(`UPDATE state SET step_started_at=$started, step_completed_at=$started, copy_note=$note
      WHERE provider=$provider AND complete=1 AND derivation_key=$key AND step_started_at=$was AND copy_note=$noted`)
    const moved = []
    for (const { name, step, key, input } of moving) {
      const started = new Date().toISOString()
      const changes = move.run({ provider: name, started, key, was: step.started, noted: JSON.stringify([input, step.started]),
        note: JSON.stringify([input, started]) }).changes
      if (Number(changes)) moved.push(name)
    }
    commitWriter(db)
    return moved
  } finally {
    db.close()
  }
}

/// `settled`: the step's note names the section stored now and the step left nothing for a step to read or redo.
type ToolStep = { started: string; key: string | null; settled: boolean }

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

/// Each tool's last step as the notebook holds it; `settled` is looked at only for a tool whose note names its input.
function toolSteps(inputs: Map<string, string> | undefined): Map<string, ToolStep> {
  const path = archivePath()
  if (!existsSync(path)) return new Map()
  try {
    return readSnapshot(path, db => {
      const ranges = db.prepare('SELECT 1 FROM source_coverage WHERE provider=$provider LIMIT 1')
      const stateless = db.prepare(statelessSql)
      const missing = db.prepare(missingStatusSql)
      // Lines stored under an older filter are not looked at: the step's derivation key holds the filter version, and
      // a complete copy under it rewrote every such source its plan reads. One left (a log gone from the stored
      // sessions) no copy reads again, and would have the tool copied on every step.
      const settled = (provider: string) => adapters.some(adapter => adapter.provider === provider)
        && !ranges.get({ provider }) && !stateless.get({ provider }) && !missing.get({ provider })
      const note = hasCopyNote(db) ? 'copy_note' : 'NULL AS copy_note'
      return new Map(db.prepare(`SELECT provider, complete, derivation_key, step_started_at, ${note} FROM state`).all()
        .filter(row => typeof row.step_started_at === 'string')
        .map(row => {
          const provider = String(row.provider)
          const started = String(row.step_started_at)
          const input = inputs?.get(provider)
          const noted = input !== undefined && row.copy_note === JSON.stringify([input, started])
          return [provider, {
            started, key: row.derivation_key == null ? null : String(row.derivation_key),
            settled: !!row.complete && noted && settled(provider),
          }]
        }))
    }, 0)
  } catch {
    return new Map()
  }
}

/// What a step for `tool` reads and leaves: its stored-sessions section and the notebook's state of it. Unchanged, a
/// step for it would read the same and leave the same.
export async function toolStamp(tool: string): Promise<string> {
  const input = (await toolInputs())?.get(tool) ?? null
  const path = archivePath()
  let state: unknown = null
  try {
    if (existsSync(path)) {
      state = readSnapshot(path, db => {
        const row = db.prepare('SELECT complete, derivation_key FROM state WHERE provider=$tool').get({ tool })
        return row ? [Number(row.complete), row.derivation_key ?? null] : null
      }, 0)
    }
  } catch { /* unreadable: the stamp says so and a step is made */ }
  return JSON.stringify([input, state])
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
    trace('disk', { kind: 'no-room', provider: adapter.provider, freeMiB: Math.floor(((error as { free?: number }).free ?? freeBytes(path)) / (1024 * 1024)) })
    throw error
  }
  let remaining: number | undefined
  const watched: Progress = (progress, workRemained) => {
    remaining = progress.filesRemaining
    onProgress?.(progress, workRemained)
  }
  const timed = (result: { seconds: number; filesRead: number; filesFound: number; complete: boolean; filesSkipped?: number; errors?: string[]; repricedSources?: number; repriced?: boolean }, rebuilt: boolean) => {
    if (traceOn()) {
      trace('build', {
        provider: adapter.provider, filesFound: result.filesFound, filesRead: result.filesRead, filesSkipped: result.filesSkipped,
        complete: result.complete, seconds: Math.round(result.seconds * 1000) / 1000, ...rebuilt ? { rebuilt } : {},
        ...result.repriced ? { repriced: true } : {}, ...result.repricedSources ? { repricedSources: result.repricedSources } : {},
        ...result.errors?.length ? { errors: result.errors.length, firstError: scrub(result.errors[0]!, 300) } : {},
      })
    }
    if (rebuilt) noteFallback('damaged')
    if (adapter.provider === 'claude') noteBuildStep({ ...result, remaining: remaining ?? (result.complete ? 0 : 1), rebuilt })
  }
  const before = setAside(path) ?? (framesUnreadable(path) ? setAside(path, 'frames-unreadable') : undefined)
  if (before) trace('repair', { provider: adapter.provider, when: 'before-step', reason: before.reason })
  let moved: SetAside | undefined
  try {
    const result = await buildStep(maxSeconds, adapter, watched)
    const failed = [result.redaction, 'compaction' in result ? result.compaction : null].find(step => step && 'error' in step) as { error: string } | undefined
    const reason = !before && failed && brokenBy(new Error(failed.error))
    moved = reason ? setAside(path, reason) : undefined
    if (moved) trace('repair', { provider: adapter.provider, when: 'after-step', reason: moved.reason })
    if (!moved) {
      timed(result, !!before)
      return before ? { ...result, setAside: before } : result
    }
  } catch (error) {
    if (isDiskFull(error, path)) {
      noteFallback('disk-full')
      trace('disk', { kind: 'disk-full', provider: adapter.provider, freeMiB: Math.floor(freeBytes(path) / (1024 * 1024)) })
    }
    const reason = !before && brokenBy(error)
    moved = reason ? setAside(path, reason) : undefined
    if (moved) trace('repair', { provider: adapter.provider, when: 'after-error', reason: moved.reason })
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
    const free = freeBytes(path)
    const { notice, removed, kept } = pruneBrokenCopies(path, free)
    if (notice || removed.length) trace('disk', { kind: 'broken-copies', removed: removed.length, kept: kept.length, keptMiB: Math.round(kept.reduce((sum, copy) => sum + copy.bytes, 0) / (1024 * 1024)), freeMiB: Math.floor(free / (1024 * 1024)), notice: !!notice })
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
