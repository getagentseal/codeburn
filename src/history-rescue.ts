import { createHash, randomBytes } from 'crypto'
import { existsSync } from 'fs'
import { appendFile, chmod, link, lstat, mkdir, open, readdir, readFile, rename, rmdir, stat, unlink, writeFile } from 'fs/promises'
import { basename, dirname, join } from 'path'

// The last copy of session history a cache dropped (its source is gone, or the
// file holding it was superseded), kept until a history archive can import it.
// Nothing reads it, sends it or shows it. It sits outside every
// version-numbered cache folder and carries its own version, so neither a
// cache sweep nor a cache version bump touches it.
const RESCUE_DIR = 'history-rescue'
const RESCUE_VERSION = 'v1'

export function rescueRoot(cacheDir: string): string {
  return join(cacheDir, RESCUE_DIR, RESCUE_VERSION)
}

export type EvictedEntry = {
  tool: string
  family: string
  version: number
  path: string
  reason: string
  /** The entry's JSON exactly as its cache stored it. */
  read: () => Promise<string> | string
}

type Origin = { tool?: string; family: string; version: number; path?: string; reason: string }

function errorCode(err: unknown): string {
  return (err as NodeJS.ErrnoException)?.code ?? String((err as Error)?.message ?? err)
}

// One line per entry or file that could not be kept, so a later status check
// can count what was lost. Best effort: a rescue area too broken for this
// line loses the count too.
async function noteFailure(cacheDir: string, origin: Origin, err: unknown): Promise<void> {
  try {
    const root = rescueRoot(cacheDir)
    await mkdir(root, { recursive: true, mode: 0o700 })
    await appendFile(join(root, 'failed.jsonl'), JSON.stringify({ ...origin, at: new Date().toISOString(), error: errorCode(err) }) + '\n', { mode: 0o600 })
  } catch { /* nothing left to record it in */ }
}

// Temp files live in their own folder, so a crash's leftovers are found
// without listing the entries.
function tempPathIn(cacheDir: string): string {
  return join(rescueRoot(cacheDir), 'tmp', `${randomBytes(8).toString('hex')}.tmp`)
}

const TEMP_MAX_AGE_MS = 24 * 60 * 60 * 1000

async function sweepTemps(cacheDir: string): Promise<void> {
  const dir = join(rescueRoot(cacheDir), 'tmp')
  const now = Date.now()
  for (const name of await readdir(dir).catch(() => [] as string[])) {
    if (!name.endsWith('.tmp')) continue
    const path = join(dir, name)
    if (now - ((await stat(path).catch(() => null))?.mtimeMs ?? now) > TEMP_MAX_AGE_MS) await unlink(path).catch(() => {})
  }
}

// link() refuses an existing name, so of two processes rescuing the same entry
// exactly one publishes it, and a reader never sees a partial file.
async function writeOnce(cacheDir: string, finalPath: string, text: string): Promise<void> {
  const tempPath = tempPathIn(cacheDir)
  const handle = await open(tempPath, 'wx', 0o600)
  try {
    try {
      await handle.writeFile(text, { encoding: 'utf-8' })
      await handle.sync()
    } finally {
      await handle.close()
    }
    await link(tempPath, finalPath).catch((err: NodeJS.ErrnoException) => { if (err.code !== 'EEXIST') throw err })
  } finally {
    await unlink(tempPath).catch(() => {})
  }
}

// What a cache stores about its source file rather than about the session:
// the file's identity and size (fingerprint, dev, ino, mtimeMs, sizeBytes),
// where to resume reading it (lastCompleteLineOffset, resumeOffset,
// resumeState, resumeCallCount), and when it was last kept or failed
// (retainedSince, failedAt, retryableFailures). Two parses of the same history
// differ only here, so none of it takes part in an entry's identity.
const BOOKKEEPING = ['fingerprint', 'dev', 'ino', 'mtimeMs', 'sizeBytes', 'lastCompleteLineOffset', 'resumeOffset', 'resumeState', 'resumeCallCount', 'retainedSince', 'failedAt', 'retryableFailures']

function historyId(origin: Omit<EvictedEntry, 'read'>, text: string): string {
  const entry = JSON.parse(text) as Record<string, unknown>
  if (entry && typeof entry === 'object') for (const key of BOOKKEEPING) delete entry[key]
  return createHash('sha256').update([origin.tool, origin.family, origin.path, JSON.stringify(entry)].join('\0')).digest('hex')
}

type Mark = { timestamp?: string; userMessage?: string }

// Where a conversation starts: its earliest turn or call, by time and then
// prompt, so the order a tool lists them in does not matter.
function startOf(items: Iterable<Mark>): string | undefined {
  let start: string | undefined
  for (const item of items) {
    const mark = `${item.timestamp ?? ''}\0${item.userMessage ?? ''}`
    if (start === undefined || mark < start) start = mark
  }
  return start
}

/// True when a re-read entry carries on from the stored one: every call it
/// held is still there by key, and it starts with the same turn (time and
/// prompt). Growth passes; a source replaced by another conversation does not,
/// even when the tool's keys (an id and a position) come out the same. A call
/// updated in place later in the conversation still counts as carrying on.
export function continues(beforeKeys: Iterable<string>, beforeMarks: Iterable<Mark>, afterKeys: Iterable<string>, afterMarks: Iterable<Mark>): boolean {
  const kept = new Set(afterKeys)
  for (const key of beforeKeys) if (!kept.has(key)) return false
  const start = startOf(beforeMarks)
  return start === undefined || start === startOf(afterMarks)
}

/// Keep each entry before its cache drops it. The file name is a hash of the
/// tool, family, path and the entry's history (BOOKKEEPING left out), so the
/// same history evicted again, by two processes, a retried save or a later
/// run, keeps one copy. Never throws: an entry that cannot be kept is lost as
/// before and counted in `failed.jsonl`.
export async function rescueEntries(cacheDir: string, entries: Iterable<EvictedEntry>): Promise<void> {
  const dir = join(rescueRoot(cacheDir), 'entries')
  let made = false
  for (const { read, ...origin } of entries) {
    try {
      const text = await read()
      const finalPath = join(dir, `${historyId(origin, text)}.json`)
      if (existsSync(finalPath)) continue
      if (!made) {
        await mkdir(dir, { recursive: true, mode: 0o700 })
        await mkdir(join(rescueRoot(cacheDir), 'tmp'), { recursive: true, mode: 0o700 })
        await sweepTemps(cacheDir)
        made = true
      }
      const head = JSON.stringify({ ...origin, at: new Date().toISOString() })
      await writeOnce(cacheDir, finalPath, `${head.slice(0, -1)},"entry":${text}}`)
    } catch (err) {
      await noteFailure(cacheDir, origin, err)
    }
  }
}

// A moved file keeps the mode it had in the cache; the rescue area holds
// everything private whatever that was.
async function makePrivate(path: string): Promise<void> {
  if (process.platform === 'win32') return
  const info = await lstat(path).catch(() => null)
  if (!info || info.isSymbolicLink()) return
  if (info.isDirectory()) {
    await chmod(path, 0o700).catch(() => {})
    for (const name of await readdir(path).catch(() => [] as string[])) await makePrivate(join(path, name))
  } else {
    await chmod(path, 0o600).catch(() => {})
  }
}

/// Move files or folders a cache is about to delete into the rescue area,
/// together under one folder with a note of where they came from. A path that
/// cannot be moved is deleted by `fallback` exactly as before, and counted.
/// A path already gone was taken by another process, so it is skipped.
export async function rescueFiles(cacheDir: string, paths: string[], origin: Origin, fallback: (path: string) => Promise<unknown>): Promise<void> {
  if (paths.length === 0) return
  const at = new Date().toISOString()
  const target = join(rescueRoot(cacheDir), 'files', `${at.replace(/[:.]/g, '-')}-${randomBytes(4).toString('hex')}`)
  const moved: string[] = []
  let ready = true
  try {
    await mkdir(target, { recursive: true, mode: 0o700 })
  } catch (err) {
    ready = false
    await noteFailure(cacheDir, origin, err)
  }
  for (const path of paths) {
    try {
      if (!ready) throw new Error('rescue folder unavailable')
      await rename(path, join(target, basename(path)))
      moved.push(path)
      await makePrivate(join(target, basename(path)))
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT' && !existsSync(path)) continue
      if (ready) await noteFailure(cacheDir, { ...origin, path }, err)
      await fallback(path).catch(() => {})
    }
  }
  if (!ready) return
  if (moved.length === 0) { await rmdir(target).catch(() => {}); return }
  await writeFile(join(target, 'rescue.json'), JSON.stringify({ ...origin, at, from: moved }), { mode: 0o600 }).catch(() => {})
}

// The text a rescued entry can carry: the prompt (cut at 2,000 or 500
// characters), each call's shell commands, the command of each recorded tool
// call, and a session's title. Counts, tokens, costs, times, paths and ids stay.
function stripText(value: unknown): boolean {
  let changed = false
  if (Array.isArray(value)) {
    for (const item of value) if (stripText(item)) changed = true
    return changed
  }
  if (!value || typeof value !== 'object') return false
  const o = value as Record<string, unknown>
  if (typeof o['userMessage'] === 'string' && o['userMessage'] !== '') { o['userMessage'] = ''; changed = true }
  if (Array.isArray(o['bashCommands']) && o['bashCommands'].length > 0) { o['bashCommands'] = []; changed = true }
  if (typeof o['tool'] === 'string' && typeof o['command'] === 'string') { delete o['command']; changed = true }
  if (Array.isArray(o['turns']) && typeof o['title'] === 'string') { delete o['title']; changed = true }
  for (const child of Object.values(o)) if (stripText(child)) changed = true
  return changed
}

async function* jsonFiles(dir: string): AsyncGenerator<string> {
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) yield* jsonFiles(path)
    else if (entry.isFile() && entry.name.endsWith('.json')) yield path
  }
}

/// Remove prompt and command text from everything the rescue area holds,
/// rescued entries and moved cache files alike, for an owner who declines
/// keeping it. Each file is rewritten atomically; one that is not JSON is left.
export async function stripRescuedText(cacheDir: string): Promise<void> {
  for await (const path of jsonFiles(rescueRoot(cacheDir))) {
    try {
      const value: unknown = JSON.parse(await readFile(path, 'utf-8'))
      if (!stripText(value)) continue
      const tempPath = tempPathIn(cacheDir)
      try {
        await mkdir(dirname(tempPath), { recursive: true, mode: 0o700 })
        await writeFile(tempPath, JSON.stringify(value), { mode: 0o600, flag: 'wx' })
        await rename(tempPath, path)
      } finally {
        await unlink(tempPath).catch(() => {})
      }
    } catch { /* not JSON, or unreadable: left as it is */ }
  }
}
