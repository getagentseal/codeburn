import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmdirSync, rmSync, statSync, unlinkSync, writeFileSync, writeSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { dropWriterLease, holdWriterLock, openSqlite, rows, validate, writerVersion, WRITER_VERSION } from './database.js'
import { FrameReader, frameGeneration, framePath } from './frame-file.js'
import { SCHEMA_VERSION, type FrameRow } from './schema.js'

export type BrokenReason = 'not-a-database' | 'truncated-database' | 'corrupt-database' | 'empty-database'
  | 'frames-missing' | 'frames-truncated' | 'frames-unreadable'
/** Why the archive was moved, and the folder beside it that now holds its files. */
export type SetAside = { reason: BrokenReason; keptAs: string }

const MAGIC = Buffer.from('SQLite format 3\0', 'latin1')
const SQLITE_CORRUPT = 11
const SQLITE_NOTADB = 26
const STALE_LOCK_MS = 60_000
const CHECK_BYTES = 4 * 1024 * 1024

const sqliteCode = (error: unknown) => {
  const code = (error as { errcode?: unknown } | null)?.errcode
  return typeof code === 'number' ? code & 0xff : undefined
}

function frameFiles(path: string) {
  const name = basename(path) + '.frames'
  try {
    return readdirSync(dirname(path)).filter(entry => entry === name || /^\.\d+$/.test(entry.slice(name.length)) && entry.startsWith(name))
      .map(entry => join(dirname(path), entry))
  } catch {
    return []
  }
}

function header(path: string, size: number): BrokenReason | undefined {
  if (size < 100) return 'not-a-database'
  const bytes = Buffer.alloc(100)
  const fd = openSync(path, 'r')
  try { readSync(fd, bytes, 0, 100, 0) } finally { closeSync(fd) }
  if (!bytes.subarray(0, 16).equals(MAGIC)) return 'not-a-database'
  const pageSize = bytes.readUInt16BE(16) === 1 ? 65536 : bytes.readUInt16BE(16)
  // The page count in the header counts only when written by the same change as the counter beside it.
  const pages = bytes.readUInt32BE(92) === bytes.readUInt32BE(24) ? bytes.readUInt32BE(28) : 0
  return size < pages * pageSize ? 'truncated-database' : undefined
}

/**
 * What is wrong with the archive's files, from a header read, two stats and one
 * query. Nothing for a whole or missing archive, and nothing for one a newer
 * CodeBurn wrote (a newer schema or last writer): that one is not this version's to judge.
 */
export function brokenArchive(path: string): BrokenReason | undefined {
  const info = statSync(path, { throwIfNoEntry: false })
  // SQLite starts an empty file as a new archive, and that first writer would cut the frames beside it.
  if (!info || !info.size) return frameFiles(path).some(file => statSync(file).size > 0) ? 'empty-database' : undefined
  const wrong = header(path, info.size)
  if (wrong) return wrong
  let db
  try {
    db = openSqlite(path, true)
    const version = Number(db.prepare('PRAGMA user_version').get()!.user_version)
    // Before version 5 the frames sat in the database.
    if (version > SCHEMA_VERSION || version < 5 || writerVersion(db) > WRITER_VERSION) return undefined
    const end = Number(db.prepare('SELECT file_offset + file_bytes AS end FROM frames ORDER BY id DESC LIMIT 1').get()?.end ?? 0)
    const frames = statSync(framePath(path, frameGeneration(db)), { throwIfNoEntry: false })
    if (end > 0 && !frames) return 'frames-missing'
    return frames && frames.size < end ? 'frames-truncated' : undefined
  } catch (error) {
    const code = sqliteCode(error)
    return code === SQLITE_NOTADB ? 'not-a-database' : code === SQLITE_CORRUPT ? 'corrupt-database' : undefined
  } finally {
    db?.close()
  }
}

/**
 * Decodes the frames after those the last step checked, up to a budget, and
 * notes how far it got beside the archive: damage anywhere in the frame file
 * is found within a bounded number of steps, at a bounded cost to each.
 */
export function framesUnreadable(path: string, budget = CHECK_BYTES): boolean {
  if (!existsSync(path)) return false
  const marker = join(dirname(path), 'frames-checked.json')
  let db
  let reader: FrameReader | undefined
  try {
    db = openSqlite(path, true)
    const version = Number(db.prepare('PRAGMA user_version').get()!.user_version)
    if (version > SCHEMA_VERSION || version < 5 || writerVersion(db) > WRITER_VERSION) return false
    const generation = frameGeneration(db)
    let saved = { generation: -1, through: 0 }
    try { saved = JSON.parse(readFileSync(marker, 'utf8')) as typeof saved } catch { /* none yet */ }
    const last = Number(db.prepare('SELECT coalesce(max(id), 0) AS id FROM frames').get()!.id)
    let through = saved.generation === generation && saved.through < last ? saved.through : 0
    reader = new FrameReader(path, generation)
    let bytes = 0
    for (const frame of rows(db.prepare('SELECT id, file_offset, file_bytes, compression FROM frames WHERE id > $through ORDER BY id'), { through })) {
      try {
        for (const line of reader.lines(frame as unknown as FrameRow)) JSON.parse(line)
      } catch {
        return true
      }
      through = Number(frame.id)
      bytes += Number(frame.file_bytes)
      if (bytes >= budget) break
    }
    if (generation !== saved.generation || through !== saved.through) writeFileSync(marker, JSON.stringify({ generation, through }), { mode: 0o600 })
    return false
  } catch {
    return false
  } finally {
    reader?.close()
    db?.close()
  }
}

/** The kind of damage an error a build met points at, before it is confirmed. */
export function brokenBy(error: unknown): BrokenReason | undefined {
  const code = sqliteCode(error)
  if (code === SQLITE_NOTADB) return 'not-a-database'
  if (code === SQLITE_CORRUPT) return 'corrupt-database'
  const { code: name, message = '', path = '' } = (error ?? {}) as { code?: unknown; message?: string; path?: string }
  if (name === 'ENOENT' && /\.frames(\.\d+)?$/.test(path)) return 'frames-missing'
  if (/^Not a CodeBurn archive/.test(message)) return 'not-a-database'
  if (/^(Archive file is shorter than its committed length|Truncated archive frame)$/.test(message)) return 'frames-truncated'
  if (typeof name === 'string' && /^(ZSTD_error_|Z_DATA_ERROR|Z_BUF_ERROR)/.test(name)) return 'frames-unreadable'
  if (message === 'Invalid archive file offsets' || error instanceof SyntaxError) return 'frames-unreadable'
  return undefined
}

/** Checks the whole archive for the damage an error pointed at; only run after such an error. */
function confirmed(path: string, reason: BrokenReason): BrokenReason | undefined {
  const quick = brokenArchive(path)
  if (quick) return quick
  if (!existsSync(path)) return undefined
  let db
  try {
    db = openSqlite(path, true)
    validate(db, path)
    if (writerVersion(db) > WRITER_VERSION) return undefined
    const check = db.prepare('PRAGMA quick_check(1)').get()
    if (check && Object.values(check)[0] !== 'ok') return 'corrupt-database'
    if (reason === 'corrupt-database' || reason === 'not-a-database') return undefined
    const reader = new FrameReader(path, frameGeneration(db))
    try {
      for (const frame of rows(db.prepare('SELECT file_offset, file_bytes, compression FROM frames'))) {
        for (const line of reader.lines(frame as unknown as FrameRow)) JSON.parse(line)
      }
    } catch (error) {
      return brokenBy(error) ?? 'frames-unreadable'
    } finally {
      reader.close()
    }
    return undefined
  } catch (error) {
    const code = sqliteCode(error)
    if (code === SQLITE_NOTADB || /^Not a CodeBurn archive/.test((error as Error).message)) return 'not-a-database'
    return code === SQLITE_CORRUPT ? 'corrupt-database' : undefined
  } finally {
    db?.close()
  }
}

/// A repair lock is stale once the process that took it has gone (a helper's
/// child is killed when the helper quits), or a minute after it was taken.
function staleLock(lock: string): boolean {
  let pid = NaN
  try { pid = Number(readFileSync(lock, 'utf8')) } catch { return true }
  if (Number.isInteger(pid) && pid > 0) {
    try {
      process.kill(pid, 0)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return true
    }
  }
  return Date.now() - (statSync(lock, { throwIfNoEntry: false })?.mtimeMs ?? 0) >= STALE_LOCK_MS
}

const KEPT_AS = /^broken-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/
const MiB = 1024 * 1024
/// Above this much in kept copies, or with less than LOW_FREE on the disk, the user is told once which to look at.
export const BROKEN_COPIES_CAP = 1024 * MiB
export const LOW_FREE = 1024 * MiB
/// A copy stays at least this long after it was set aside, for a look at what broke.
export const BROKEN_COPY_DAYS = 7

type Held = { inode?: string; end: number; lines: number }

/// What each source of a notebook holds in its active frames, by provider and path; undefined when it cannot be read.
function heldSources(file: string): Map<string, Held> | undefined {
  let db
  try {
    db = openSqlite(file, true)
    const held = new Map<string, Held>()
    for (const row of rows(db.prepare(`SELECT s.provider, s.path, s.cursor, coalesce(max(f.end), 0) AS end, coalesce(sum(f.line_count), 0) AS lines
      FROM sources s LEFT JOIN frames f ON f.source_id=s.id AND f.superseded=0 GROUP BY s.id`))) {
      let inode: string | undefined
      try { inode = (JSON.parse(String(row.cursor)) as { inode?: unknown }).inode as string | undefined } catch { /* none */ }
      held.set(`${row.provider}\u0000${row.path}`, { inode: typeof inode === 'string' ? inode : undefined, end: Number(row.end), lines: Number(row.lines) })
    }
    return held
  } catch {
    return undefined
  } finally {
    db?.close()
  }
}

/// True when every source `copy` holds a line of is held as far, from the same file, by one of `others`.
function covered(copy: Map<string, Held>, others: Map<string, Held>[]) {
  for (const [key, held] of copy) {
    if (!held.lines) continue
    if (!others.some(other => {
      const next = other.get(key)
      return next !== undefined && next.inode === held.inode && next.end >= held.end && next.lines >= held.lines
    })) return false
  }
  return true
}

function folderBytes(folder: string): number {
  let bytes = 0
  try {
    for (const name of readdirSync(folder)) bytes += statSync(join(folder, name), { throwIfNoEntry: false })?.size ?? 0
  } catch { /* gone */ }
  return bytes
}

export type BrokenCopies = { removed: string[]; kept: { name: string; bytes: number }[]; notice?: string }

/// A broken copy may hold the only stored lines of logs the tools have since deleted, so it is removed only when every
/// source it holds is held as far by the live notebook or by a newer kept copy, and BROKEN_COPY_DAYS after it was set
/// aside; a copy that cannot be read is kept.
/// When the kept copies pass BROKEN_COPIES_CAP or the disk is low, `notice` names them and their size: deleting them
/// is the user's choice. Only folders setAside made are looked at.
export function pruneBrokenCopies(path: string, free = Infinity, now = Date.now()): BrokenCopies {
  const folder = dirname(path)
  const result: BrokenCopies = { removed: [], kept: [] }
  let names: string[]
  try {
    names = readdirSync(folder).filter(name => KEPT_AS.test(name) && existsSync(join(folder, name, 'reason.txt'))).sort().reverse()
  } catch {
    return result
  }
  if (!names.length) return result
  const live = existsSync(path) ? heldSources(path) : undefined
  const coverers = live ? [live] : []
  for (const name of names) {
    const copy = heldSources(join(folder, name, basename(path)))
    const setAsideAt = Date.parse(name.slice('broken-'.length).replace(/T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/, 'T$1:$2:$3.$4Z'))
    const old = now - setAsideAt >= BROKEN_COPY_DAYS * 86_400_000
    if (copy && old && covered(copy, coverers)) {
      try {
        rmSync(join(folder, name), { recursive: true, force: true })
        result.removed.push(name)
        continue
      } catch { /* held open (Windows): kept until a later look */ }
    }
    if (copy) coverers.push(copy)
    result.kept.push({ name, bytes: folderBytes(join(folder, name)) })
  }
  const bytes = result.kept.reduce((sum, copy) => sum + copy.bytes, 0)
  if (result.kept.length && (bytes > BROKEN_COPIES_CAP || free < LOW_FREE)) {
    const list = result.kept.map(copy => `${join(folder, copy.name)} (${Math.ceil(copy.bytes / MiB)} MiB)`).join(', ')
    result.notice = `codeburn: ${list} ${result.kept.length > 1 ? 'are earlier notebooks' : 'is an earlier notebook'} set aside as broken, holding history the live notebook lacks. Delete ${result.kept.length > 1 ? 'them' : 'it'} if you do not need that history.`
  }
  return result
}

/**
 * Moves a broken archive's files into a folder beside it, so the next build
 * starts from the logs; pruneBrokenCopies removes it once the live notebook holds all it held. Without a
 * suspected reason it moves only what the quick check finds. Returns nothing
 * when the archive is whole after all or the files cannot be moved yet (on
 * Windows while a process holds the database open); the next step tries again.
 * Throws as a running build while another live process is repairing it.
 */
export function setAside(path: string, suspected?: BrokenReason): SetAside | undefined {
  if (!suspected && !brokenArchive(path)) return undefined
  const folder = dirname(path)
  const lock = join(folder, 'repair.lock')
  let fd: number | undefined
  try {
    fd = openSync(lock, 'wx', 0o600)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return undefined
    // Building on would meet the broken files and count as a failed step; the caller retries a busy one soon.
    if (!staleLock(lock)) throw new Error('Another archive build is already running')
    // A repair that stopped midway left its lock behind.
    try {
      unlinkSync(lock)
      fd = openSync(lock, 'wx', 0o600)
    } catch {
      return undefined
    }
  }
  writeSync(fd, String(process.pid))
  // Only the process holding the writer lock judges the files: a build writing them can show a header ahead of the
  // file for a moment. Another process reads the last commit or waits for the build.
  const writer = holdWriterLock(path)
  try {
    if (!writer) return undefined
    // Judged again under the lock: another process may have rebuilt the archive meanwhile.
    const reason = suspected ? confirmed(path, suspected) : brokenArchive(path)
    if (!reason) return undefined
    const keptAs = `broken-${new Date().toISOString().replace(/[:.]/g, '-')}`
    const target = join(folder, keptAs)
    // The WAL goes first: a WAL left beside a new database would be read into it. On
    // Windows a file SQLite holds open cannot be moved, so a reader still holding the
    // archive stops the move before anything has moved.
    // A held writer lock would keep writing into the moved files.
    writer.release()
    dropWriterLease(path)
    const files = [path + '-wal', path + '-shm', path + '-journal', path, ...frameFiles(path)].filter(file => existsSync(file))
    let moved = 0
    try {
      mkdirSync(target, { mode: 0o700 })
      for (const file of files) {
        renameSync(file, join(target, basename(file)))
        moved++
      }
    } catch (error) {
      if (moved) throw error
      try { rmdirSync(target) } catch { /* never made */ }
      return undefined
    }
    writeFileSync(join(target, 'reason.txt'), reason + '\n', { mode: 0o600 })
    return { reason, keptAs }
  } finally {
    writer?.release()
    closeSync(fd)
    try { unlinkSync(lock) } catch { /* the next repair treats it as stale */ }
  }
}
