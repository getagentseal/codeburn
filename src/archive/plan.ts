import { accessSync, constants, statSync } from 'node:fs'
import type { ArchivePlanOptions, ArchiveTranslator, Change, JsonlAdapter } from './adapter.js'
import { pipeline } from './pipeline.js'
import { readFrame } from './read.js'
import type { KnownSource } from './schema.js'
import { dateOf, parseCursor, type Coverage, type Cursor } from './coverage.js'

export type Source = {
  path: string
  ordinal: number
  inode: string
  size: number
  offset: number
  reset: boolean
  older: boolean
  /** The file is the one stored, only grown; a reset reads it again for a newer filter. */
  sameFile?: boolean
  modified: number
  lastStoredAt: string | null
}

export type ArchiveProgress = {
  filesRead: number
  bytesRead: number
  filesRemaining: number
  bytesRemaining: number
  oldestAffectedDay: string | null
}

export function archiveProgress(sources: readonly Source[], committed: ReadonlyMap<string, { cursor: string; older?: boolean }>): ArchiveProgress {
  let bytesRead = 0
  let bytesRemaining = 0
  let filesRemaining = 0
  let oldestAffectedDay: string | null = null
  for (const source of sources) {
    const stored = committed.get(source.path)
    const cursor = stored ? parseCursor(stored.cursor) : undefined
    const staleReset = source.reset && (!cursor || stored?.older || cursor.inode !== source.inode
      || cursor.size > source.size || (cursor.size === source.size && cursor.mtimeMs !== undefined && cursor.mtimeMs !== source.modified))
    const offset = Math.min(source.size, staleReset ? 0 : Math.max(source.offset, cursor?.offset ?? source.offset))
    const remaining = source.size - offset
    bytesRead += offset
    if (!remaining) continue
    filesRemaining++
    bytesRemaining += remaining
    const day = dateOf(source.lastStoredAt ?? source.modified)
    if (day && (oldestAffectedDay === null || day < oldestAffectedDay)) oldestAffectedDay = day
  }
  return {
    filesRead: sources.length - filesRemaining,
    bytesRead,
    filesRemaining,
    bytesRemaining,
    oldestAffectedDay,
  }
}

// A listed transcript the session path cannot stat or open (a dangling link, a
// locked file) adds nothing there, so it is left out here instead of failing the build.
export function unreadableSource(error: unknown) {
  const code = (error as NodeJS.ErrnoException | undefined)?.code
  return code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP' || code === 'EACCES' || code === 'EPERM'
}

export function validFileCursor(cursor: string, end: number) {
  const file = parseCursor(cursor)
  return !!file && file.offset === end && file.size >= end
}

export async function planFiles(this: JsonlAdapter, sources: ReadonlyMap<string, KnownSource>, options?: ArchivePlanOptions) {
  const adapter = this
  const paths = await adapter.discover()
  const errors: string[] = []
  const changed: Source[] = []
  const plannedSources: Source[] = []
  const pending = new Map<string, Coverage>()
  let skipped = 0
  let bytes = 0
  for (const [ordinal, path] of paths.entries()) {
    try {
      const file = statSync(path)
      if (!file.isFile()) throw new Error(`Not a regular file: ${path}`)
      const inode = `${file.dev}:${file.ino}`
      const stored = sources.get(path)
      const previous: Cursor | undefined = stored && parseCursor(stored.cursor)
      const older = !!stored?.older
      const rewritten = previous?.size === file.size && previous.mtimeMs !== undefined && previous.mtimeMs !== file.mtimeMs
      const rewrote = !!previous && (previous.inode !== inode || file.size < previous.size || rewritten)
      const reset = rewrote || !!previous && older
      const source: Source = {
        path, ordinal, inode, size: file.size, reset, older, sameFile: !rewrote,
        offset: reset ? 0 : previous?.offset ?? 0,
        modified: file.mtimeMs, lastStoredAt: reset ? null : previous?.lastStoredAt ?? null,
      }
      if (!reset && previous?.size === file.size) {
        plannedSources.push(source)
        if (previous.offset < file.size) pending.set(path, {
          affectedFrom: previous.lastStoredAt ? dateOf(previous.lastStoredAt) : null,
          affectedThrough: null, reason: 'unread',
        })
        skipped++
        continue
      }
      // Only a log this step reads is checked for access: the check costs more than the stat on every log.
      accessSync(path, constants.R_OK)
      plannedSources.push(source)
      const offset = source.offset
      bytes += file.size - offset
      const lastStoredAt = source.lastStoredAt
      pending.set(path, {
        affectedFrom: !reset && lastStoredAt ? dateOf(lastStoredAt) : null,
        affectedThrough: !stored ? dateOf(file.mtimeMs) : null,
        reason: reset ? 'changed' : 'unread',
      })
      changed.push(source)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      // A vanished or dangling log adds nothing, as on the session path. A log that exists but is locked
      // or denied is skipped unread, so it is recorded as a failed range and the period is not complete.
      if (unreadableSource(error) && code !== 'EACCES' && code !== 'EPERM') continue
      const previous = sources.get(path) && parseCursor(sources.get(path)!.cursor)
      pending.set(path, { affectedFrom: previous?.lastStoredAt ? dateOf(previous.lastStoredAt) : null,
        affectedThrough: null, reason: 'failed' })
      if (!unreadableSource(error)) errors.push((error as Error).message)
    }
  }
  // Sources written by an older filter are read again last, newest first, so a time limit keeps new data and recent days.
  const newestFirst = options?.newestFirst ?? adapter.newestFirst
  changed.sort((a, b) => Number(a.older) - Number(b.older) || (a.older || newestFirst ? b.modified - a.modified : 0))
  async function* readChanges(): AsyncGenerator<Change> {
    let translator: ArchiveTranslator
    let offset = 0
    let failed: string | undefined
    for await (const { window, result } of pipeline(changed, bytes, adapter, options?.maxWorkers)) {
      const { source, start, end } = window
      const { path, ordinal, inode } = source
      if (failed === path) continue
      const first = start === source.offset
      const last = end === source.size
      if (first) {
        translator = adapter.createTranslator(path, source.reset ? null : sources.get(path)?.translator_state)
        offset = source.offset
      }
      const change = { path, ordinal, first, last, reset: first && source.reset, older: source.older, sameFile: source.sameFile, bytes: end - start, translator: translator! }
      // Only a dependency on an earlier window invalidates speculative filtering.
      const input = !('error' in result) && result.dependencies.length && adapter.needsContext(translator!, result.dependencies)
        ? readFrame(window, false, adapter, translator!) : result
      if ('error' in input) {
        failed = path
        yield { ...change, error: input.error }
        continue
      }
      for (let index = input.frame?.lines.length ?? 0; index > 0; index--) {
        const line = input.frame?.lines[index - 1] as { timestamp?: unknown } | null | undefined
        const timestamp = line?.timestamp
        if (typeof timestamp === 'string' && Number.isFinite(Date.parse(timestamp))) {
          source.lastStoredAt = timestamp
          break
        }
      }
      offset = input.frame?.end ?? offset
      let statStable = true
      let appendOnly = false
      if (last) {
        try {
          const current = statSync(path)
          const sameFile = `${current.dev}:${current.ino}` === inode
          appendOnly = sameFile && current.size > source.size
          statStable = sameFile && current.size === source.size && current.mtimeMs === source.modified
        } catch {
          statStable = false
        }
      }
      // An interrupted build must resume even if the stat size never changes.
      const cursor = JSON.stringify({ inode, offset, size: last ? source.size : offset, mtimeMs: source.modified, lastStoredAt: source.lastStoredAt })
      const remaining = last && statStable && offset >= source.size ? undefined : {
        affectedFrom: (statStable || appendOnly) && source.lastStoredAt ? dateOf(source.lastStoredAt) : null,
        affectedThrough: null,
        reason: statStable || appendOnly ? 'unread' : 'changed',
      }
      yield { ...change, cursor, frame: input.frame, skipped: input.skipped, remaining }
    }
  }
  return { paths, skipped, errors, pending, sources: plannedSources, changes: readChanges() }
}

export type Window = { source: Source; start: number; end: number }

const FRAME_BYTES = 2 * 1024 * 1024
export const RESULT_BYTES = 8 * 1024 * 1024

export function* batches(files: Source[]): Generator<Window[]> {
  let batch: Window[] = []
  let bytes = 0
  for (const source of files) {
    let start = source.offset
    do {
      const end = Math.min(start + FRAME_BYTES, source.size)
      if (batch.length >= 32 || bytes + end - start > FRAME_BYTES) {
        yield batch
        batch = []
        bytes = 0
      }
      batch.push({ source, start, end })
      bytes += end - start
      start = end
    } while (start < source.size)
  }
  if (batch.length) yield batch
}
