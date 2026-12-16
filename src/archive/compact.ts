import { hash } from 'node:crypto'
import { closeSync, existsSync, fsyncSync, openSync, readSync, rmSync, statSync, unlinkSync, writeSync } from 'node:fs'
import { dirname } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { isSqliteBusyError } from '../sqlite.js'
import { adapters, type ArchiveAdapter } from './adapter.js'
import { openWriter, rows } from './database.js'
import { FrameReader, frameGeneration, framePath, invalidLocations, removeStaleFrameFiles } from './frame-file.js'
import { factTables, type FrameRow } from './schema.js'
import { compression, decompress, FrameEncoder } from './codec.js'
import { redactStored } from './filter.js'
import { encodeStatus, storedRecord } from './projection.js'

export type CompactOptions = {
  /** Rewrite the frame file only when checked superseded frames free at least this many bytes. */
  minReclaimBytes?: number
  /** Vacuum only when free pages add up to this many bytes and this share of the database. */
  minFreeBytes?: number
  minFreeShare?: number
}
export type ArchiveSizes = { sqlite: number; wal: number; frames: number }
export type CompactResult = {
  statusFramesShared: number
  statusBytesSaved: number
  framesReclaimed: number
  bytesReclaimed: number
  framesKept: number
  /** Kept frames an older filter wrote, stored again under the current redactor. */
  framesRedacted: number
  vacuumed: boolean
  skipped: string[]
  before: ArchiveSizes
  after: ArchiveSizes
}

const MiB = 1024 * 1024
const size = (path: string) => existsSync(path) ? statSync(path).size : 0

export function archiveSizes(path: string, generation?: number): ArchiveSizes {
  return { sqlite: size(path), wal: size(path + '-wal'), frames: size(framePath(path, generation)) }
}

/**
 * A superseded frame is dropped only when the source's active frames still hold every
 * line it holds: the same text, or for a frame an older filter wrote, the same logged
 * record in the newer filter's form. Frames whose lines the log no longer has stay.
 * A frame the writer marked 3 was replaced by a reread of the same, only grown, file
 * for a newer filter, so its active frames hold every line it was filtered from.
 */
function reclaimable(db: DatabaseSync, reader: FrameReader) {
  const drop = new Set(db.prepare('SELECT id FROM frames WHERE superseded=3').all().map(row => Number(row.id)))
  let kept = 0
  const candidates = db.prepare(`SELECT DISTINCT f.source_id, s.provider FROM frames f JOIN sources s ON s.id=f.source_id
    WHERE f.superseded=1`)
  const frames = db.prepare(`SELECT id, filter_version, line_count, superseded, compression, file_offset, file_bytes
    FROM frames WHERE source_id=$source_id AND (superseded=0 OR superseded=1) ORDER BY superseded DESC, id`)
  const keep = db.prepare('UPDATE frames SET superseded=2 WHERE id=$id')
  for (const candidate of candidates.all()) {
    const adapter: ArchiveAdapter | undefined = adapters.find(value => value.provider === candidate.provider)
    const old = new Map<number, { version: number; lines: { digest: string; identity?: string }[] }>()
    const exact = new Set<string>()
    const identities = new Map<string, number>()
    for (const row of rows(frames, { source_id: Number(candidate.source_id) })) {
      const frame = row as unknown as FrameRow
      const lines = reader.lines(frame)
      const version = Number(frame.filter_version)
      if (frame.superseded) {
        old.set(frame.id, { version, lines: lines.map(text => ({ digest: hash('sha1', text), identity: lineIdentity(adapter, text) })) })
        continue
      }
      for (const text of lines) {
        exact.add(hash('sha1', text))
        const identity = lineIdentity(adapter, text)
        if (identity !== undefined) identities.set(identity, Math.max(identities.get(identity) ?? 0, version))
      }
    }
    for (const [id, frame] of old) {
      const covered = frame.lines.every(line => exact.has(line.digest)
        || line.identity !== undefined && (identities.get(line.identity) ?? 0) > frame.version)
      if (covered) drop.add(id)
      else {
        keep.run({ id })
        kept++
      }
    }
  }
  return { drop, kept }
}

function lineIdentity(adapter: ArchiveAdapter | undefined, text: string) {
  if (!adapter?.lineIdentity) return undefined
  try {
    return adapter.lineIdentity(JSON.parse(text))
  } catch {
    return undefined
  }
}

/**
 * Archives written before status records could point at stored lines keep a copy of
 * each line's projection. A copy is replaced by a position only when the stored line
 * projects to exactly the same record; any other copy stays as it is.
 */
function shareStatus(db: DatabaseSync, reader: FrameReader) {
  const through = Number(db.prepare('SELECT status_copies_through AS n FROM frame_file WHERE id=1').get()?.n ?? 0)
  let frames = 0
  let bytes = 0
  if (!through) return { frames, bytes }
  const ids = db.prepare(`SELECT id FROM frames WHERE id <= $through AND superseded=0 AND status IS NOT NULL ORDER BY id`)
    .all({ through }).map(row => Number(row.id))
  const read = db.prepare('SELECT id, status, compression, file_offset, file_bytes FROM frames WHERE id=$id')
  const update = db.prepare('UPDATE frames SET status=$status WHERE id=$id')
  for (const id of ids) {
    const frame = read.get({ id }) as unknown as FrameRow & { status: string | Uint8Array }
    const before = frame.status
    const text = typeof before === 'string' ? before : decompress(before, frame.compression).toString('utf8')
    const records = JSON.parse(text) as unknown[]
    if (!records.some(record => record !== null && typeof record === 'object')) continue
    const positions = new Map<string, number>()
    reader.lines(frame).forEach((line, index) => {
      let key: string
      try {
        key = JSON.stringify(storedRecord(line))
      } catch {
        return
      }
      if (!positions.has(key)) positions.set(key, index)
    })
    let shared = false
    const next = records.map(record => {
      if (record === null || typeof record !== 'object') return record
      const position = positions.get(JSON.stringify(record))
      if (position === undefined) return record
      shared = true
      return position
    })
    if (!shared) continue
    const status = encodeStatus(next as Parameters<typeof encodeStatus>[0])
    update.run({ id, status })
    frames++
    bytes += before.length - status.length
  }
  db.prepare('UPDATE frame_file SET status_copies_through=0 WHERE id=1').run()
  return { frames, bytes }
}

function syncDirectory(path: string) {
  let fd: number | undefined
  try {
    fd = openSync(dirname(path), 'r')
    fsyncSync(fd)
  } catch {
    // Windows cannot open or flush a directory; its rename and create are already durable.
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

function unlinkQuietly(path: string) {
  try {
    unlinkSync(path)
  } catch {
    // A reader that still holds the file open on Windows keeps it until the next writer.
  }
}

const currentFilter = (provider: string) =>
  `(CASE ${provider} ${adapters.map(adapter => `WHEN '${adapter.provider}' THEN ${adapter.filterVersion}`).join(' ')} END)`

/**
 * Applies the current redactor to kept frames an older filter wrote: their lines, the
 * blobs those lines point at, and their status copies. Returns the new frame data and
 * the blobs that were replaced by a redacted copy.
 */
function redactKept(db: DatabaseSync, path: string, generation: number, ids: Set<number>) {
  const frames = new Map<number, Buffer>()
  const replaced = new Set<string>()
  if (!ids.size) return { frames, blobs: replaced }
  const read = db.prepare(`SELECT f.id, f.compression, f.file_offset, f.file_bytes, f.status, ${currentFilter('s.provider')} AS version
    FROM frames f JOIN sources s ON s.id=f.source_id WHERE f.id=$id`)
  const blob = db.prepare('SELECT data FROM blobs WHERE hash=$hash')
  const insert = db.prepare('INSERT OR IGNORE INTO blobs (hash, data) VALUES ($hash, $data)')
  const update = db.prepare(`UPDATE frames SET file_bytes=$bytes, compression=$compression, filter_version=$version, status=$status WHERE id=$id`)
  const redactBlob = (ref: Record<string, unknown>) => {
    const data = blob.get({ hash: ref.sha256 as string })?.data
    if (typeof data !== 'string') return ref
    const next = redactStored(data)
    if (next === data) return ref
    const digest = hash('sha256', next)
    insert.run({ hash: digest, data: next })
    replaced.add(ref.sha256 as string)
    return { ...ref, sha256: digest, bytes: Buffer.byteLength(next) }
  }
  const reader = new FrameReader(path, generation)
  try {
    for (const id of ids) {
      const frame = read.get({ id }) as unknown as FrameRow & { status: string | Uint8Array | null; version: number }
      const encoder = new FrameEncoder()
      for (const line of reader.lines(frame)) encoder.add(redactStored(line, redactBlob))
      const data = encoder.finish()
      let status = frame.status
      if (status !== null) {
        const text = typeof status === 'string' ? status : decompress(status, frame.compression).toString('utf8')
        const next = redactStored(text)
        status = next === text && typeof status === 'string' ? status : encodeStatus(JSON.parse(next) as Parameters<typeof encodeStatus>[0])
      }
      update.run({ id, bytes: data.length, compression, version: Number(frame.version), status })
      frames.set(id, data)
    }
  } finally {
    reader.close()
  }
  return { frames, blobs: replaced }
}

/** Copies the frames that stay into the next generation's file, in id order, and returns their new offsets. */
function rewrite(db: DatabaseSync, path: string, generation: number, drop: Set<number>,
  replaced = new Map<number, Buffer>(), replacedBlobs = new Set<string>()) {
  const target = framePath(path, generation + 1)
  const input = openSync(framePath(path, generation), 'r')
  // A file left by an interrupted compaction is not referenced yet. It is replaced, not
  // truncated, so the new file is created private whatever mode the old one had.
  rmSync(target, { force: true })
  const output = openSync(target, 'wx', 0o600)
  const moved: [number, number][] = []
  try {
    let end = 0
    for (const row of rows(db.prepare('SELECT id, file_offset, file_bytes, compression FROM frames ORDER BY id'))) {
      const id = Number(row.id)
      if (drop.has(id)) continue
      let data = replaced.get(id)
      if (!data) {
        data = Buffer.allocUnsafe(Number(row.file_bytes))
        for (let offset = 0; offset < data.length;) {
          const n = readSync(input, data, offset, data.length - offset, Number(row.file_offset) + offset)
          if (!n) throw new Error('Truncated archive frame')
          offset += n
        }
        // A blob replaced by its redacted copy stays while any other stored line points at it.
        if (replacedBlobs.size && data.length) {
          const text = decompress(data, row.compression as 'zstd' | 'gzip').toString('utf8')
          for (const blob of replacedBlobs) if (text.includes(blob)) replacedBlobs.delete(blob)
        }
      }
      const bytes = data.length
      for (let offset = 0; offset < bytes;) {
        const n = writeSync(output, data, offset, bytes - offset, end + offset)
        if (!n) throw new Error('Failed to write archive frame')
        offset += n
      }
      if (Number(row.file_offset) !== end) moved.push([id, end])
      end += bytes
    }
    fsyncSync(output)
    const remove = db.prepare('DELETE FROM blobs WHERE hash=$hash')
    for (const hash of replacedBlobs) remove.run({ hash })
  } catch (error) {
    closeSync(output)
    unlinkQuietly(target)
    throw error
  } finally {
    closeSync(input)
  }
  closeSync(output)
  syncDirectory(target)
  return moved
}

/**
 * Reclaims superseded frames and free database pages after a reread or replay. The
 * frame file is never changed in place: kept frames go to a new file that the same
 * commit switches to, so a crash at any point leaves one complete, referenced file.
 */
export function compactArchive(path: string, options: CompactOptions = {}): CompactResult | null {
  if (!existsSync(path)) return null
  const { minReclaimBytes = 64 * MiB, minFreeBytes = 64 * MiB, minFreeShare = 0.05 } = options
  const { db } = openWriter(path, false)
  const skipped: string[] = []
  let framesReclaimed = 0
  let bytesReclaimed = 0
  let framesKept = 0
  let framesRedacted = 0
  let vacuumed = false
  let before: ArchiveSizes | undefined
  try {
    let generation = frameGeneration(db)
    before = archiveSizes(path, generation)
    removeStaleFrameFiles(path, generation)
    const sharing = new FrameReader(path, generation)
    let shared: { frames: number; bytes: number }
    try {
      shared = shareStatus(db, sharing)
    } finally {
      sharing.close()
    }
    const pending = Number(db.prepare('SELECT coalesce(sum(file_bytes), 0) AS n FROM frames WHERE superseded IN (1, 3)').get()!.n)
    // Frames a newer filter replaced may hold lines an older redactor missed: they go at once.
    const bumped = !!db.prepare(`SELECT 1 FROM frames f JOIN sources s ON s.id=f.source_id
      WHERE f.superseded IN (1, 3) AND f.filter_version < ${currentFilter('s.provider')} LIMIT 1`).get()
    const minimum = bumped ? 0 : minReclaimBytes
    let drop = new Set<number>()
    let reclaim = 0
    if (pending && pending >= minimum) {
      const reader = new FrameReader(path, generation)
      try {
        const checked = reclaimable(db, reader)
        drop = checked.drop
        framesKept = checked.kept
      } finally {
        reader.close()
      }
      reclaim = Number(db.prepare(`SELECT coalesce(sum(file_bytes), 0) AS n FROM frames
        WHERE id IN (SELECT value FROM json_each($ids))`).get({ ids: JSON.stringify([...drop]) })!.n)
    }
    // Kept frames stay, but under the current redactor.
    const redo = new Set(db.prepare(`SELECT f.id FROM frames f JOIN sources s ON s.id=f.source_id
      WHERE f.superseded=2 AND f.filter_version < ${currentFilter('s.provider')}`).all().map(row => Number(row.id)))
    const reclaiming = drop.size > 0 && reclaim >= minimum
    if (!reclaiming && !redo.size) {
      if (framesKept) skipped.push('superseded frames hold lines the active frames lack')
    } else {
      if (!reclaiming) drop = new Set()
      db.exec('CREATE TEMP TABLE dropped_frames (id INTEGER PRIMARY KEY)')
      const dropped = db.prepare('INSERT INTO dropped_frames (id) VALUES ($id)')
      for (const id of drop) dropped.run({ id })
      for (const table of [...factTables, 'line_ranges']) {
        if (db.prepare(`SELECT 1 FROM ${table} WHERE frame_id IN (SELECT id FROM dropped_frames) LIMIT 1`).get()) {
          throw new Error(`A superseded frame still has ${table} rows`)
        }
      }
      // Dropped frames and replaced blobs may hold lines an older filter left unredacted; their pages are zeroed, not just freed.
      db.exec('PRAGMA secure_delete = ON')
      const redone = redactKept(db, path, generation, redo)
      const moved = rewrite(db, path, generation, drop, redone.frames, redone.blobs)
      db.exec('DELETE FROM frames WHERE id IN (SELECT id FROM dropped_frames); DROP TABLE dropped_frames')
      const move = db.prepare('UPDATE frames SET file_offset=$offset WHERE id=$id')
      for (const [id, offset] of moved) move.run({ id, offset })
      db.prepare('UPDATE frame_file SET generation=$generation WHERE id=1').run({ generation: generation + 1 })
      if (invalidLocations(db, 'main')) throw new Error('Invalid archive file offsets after compaction')
      framesReclaimed = drop.size
      bytesReclaimed = reclaim
      framesRedacted = redo.size
      generation++
    }
    db.exec('COMMIT')
    if (framesReclaimed || framesRedacted) removeStaleFrameFiles(path, generation)
    const page = Number(db.prepare('PRAGMA page_size').get()!.page_size)
    const free = Number(db.prepare('PRAGMA freelist_count').get()!.freelist_count) * page
    const total = Number(db.prepare('PRAGMA page_count').get()!.page_count) * page
    if (free && free >= minFreeBytes && free >= total * minFreeShare) {
      try {
        db.exec('VACUUM')
        vacuumed = true
      } catch (error) {
        if (!isSqliteBusyError(error)) throw error
        skipped.push('vacuum stopped: busy')
      }
    }
    // An idle build must leave the files alone: readers key their resident answers on them.
    if (framesReclaimed || framesRedacted || shared.frames || vacuumed) db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    return { statusFramesShared: shared.frames, statusBytesSaved: shared.bytes, framesReclaimed, bytesReclaimed, framesKept, framesRedacted, vacuumed, skipped, before, after: archiveSizes(path, generation) }
  } catch (error) {
    try { db.exec('ROLLBACK') } catch { /* already committed */ }
    throw error
  } finally {
    db.close()
  }
}
