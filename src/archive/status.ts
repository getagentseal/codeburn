import { existsSync, statSync } from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'
import { MAX_STREAM_SESSION_FILE_BYTES } from '../fs-utils.js'
import { getPricingGenerationKey } from '../models.js'
import { finishClaudeFile, parseClaudeEntries, type ClaudeFileParse } from '../parser.js'
import type { FileFingerprint } from '../session-cache.js'
import { dateOf, parseCursor, readRanges } from './coverage.js'
import { archivePath, openSnapshot } from './database.js'
import { FILTER_VERSION } from './filter.js'
import { StatusInputs } from './projection.js'
import type { FrameInput } from './schema.js'
import { readStep } from './shadow.js'
import { derivationKey } from './writer.js'

type File = (ClaudeFileParse & { fingerprint: FileFingerprint }) | null
type Result = { reason: string } | { version: string; files: Map<string, File> }

async function readFiles(db: DatabaseSync, paths: string[]): Promise<Result> {
  const state = readStep(db)
  if (!state) return { reason: 'archive-incomplete' }
  const today = dateOf(Date.now())!
  // History spans periods, and even older records can own a resumed message ID.
  if (state.boundary.movingFromDay !== today) return { reason: 'moving-day' }
  // Builders can use bundled prices. The projection is repriced on every read.
  if (state.key !== derivationKey() && state.key !== derivationKey(undefined, getPricingGenerationKey('bundled'))) {
    return { reason: 'stale-derivation' }
  }
  const ranges = readRanges(db, 'claude')
  if ((!state.complete && !ranges.length) || ranges.some(range => range.reason !== 'unread' || range.affectedFrom !== today)) {
    return { reason: 'archive-incomplete' }
  }

  const sources = new Map<string, { id: number; cursor: string }>()
  for (const row of db.prepare("SELECT id, path, cursor FROM sources WHERE provider='claude'").iterate()) {
    sources.set(String(row.path), { id: Number(row.id), cursor: String(row.cursor) })
  }
  const frames = db.prepare(`SELECT status, compression, start, end, filter_version FROM frames
    WHERE source_id=$id AND superseded=0 ORDER BY start`)
  function prefix(id: number, offset: number) {
    const input = new StatusInputs()
    let position = 0
    for (const frame of frames.iterate({ id })) {
      if (frame.filter_version !== FILTER_VERSION || frame.start !== position || frame.status === null) return
      if (!input.append(frame.status as string | Uint8Array, frame.compression as FrameInput['compression'])) return
      position = Number(frame.end)
    }
    return position === offset ? input : undefined
  }

  const files = new Map<string, File>()
  const seen = new Set<string>()
  for (const path of paths) {
    const source = sources.get(path)
    sources.delete(path)
    const cursor = parseCursor(source?.cursor)
    if (source && !cursor) return { reason: 'invalid-cursor' }
    const { dev, ino, mtimeMs, size } = statSync(path)
    if (size > MAX_STREAM_SESSION_FILE_BYTES) return { reason: 'oversized-source' }
    if (cursor && (cursor.inode !== `${dev}:${ino}` || size < cursor.size || cursor.offset > cursor.size
      || (size === cursor.size && mtimeMs !== cursor.mtimeMs))) return { reason: 'source-changed' }
    const offset = cursor?.offset ?? 0
    const input = source ? prefix(source.id, offset) : new StatusInputs()
    if (!input) return { reason: 'unsupported-field' }

    if (size > offset) {
      const tracker = { lastCompleteLineOffset: offset }
      const tail = await parseClaudeEntries(path, tracker, offset, input, false)
      if (!tail || tracker.lastCompleteLineOffset !== size) return { reason: 'partial-tail' }
      if (tail.some(entry => dateOf(entry.timestamp) !== today)) return { reason: 'historical-tail' }
      const after = statSync(path)
      if (after.dev !== dev || after.ino !== ino || after.size !== size || after.mtimeMs !== mtimeMs) {
        return { reason: 'source-changed' }
      }
      for (const entry of tail) input.entries.push(entry)
    }
    const parsed = input.entries.length
      ? await finishClaudeFile(path, seen, size, input.entries, input.toolResultMeta, input.sessionMeta)
      : null
    files.set(path, parsed && { ...parsed, fingerprint: { dev, ino, mtimeMs, sizeBytes: size } })
  }

  // The ordinary cache can retain vanished sessions linked to pull requests.
  const links = db.prepare(`SELECT 1 FROM frames WHERE source_id=$id AND superseded=0
    AND json_extract(metrics, '$.kinds."pr-link".lines')>0 LIMIT 1`)
  for (const { id } of sources.values()) {
    if (links.get({ id })) return { reason: 'retained-session' }
  }
  return { version: state.key, files }
}

export async function readArchiveStatus(paths: string[]): Promise<Result> {
  const path = archivePath()
  if (!existsSync(path)) return { reason: 'archive-missing' }
  let db: DatabaseSync | undefined
  try {
    db = openSnapshot(path, 0)
    return await readFiles(db, paths)
  } catch {
    return { reason: 'archive-unavailable' }
  } finally {
    db?.close()
  }
}
