import { createHash, randomBytes } from 'crypto'
import { existsSync } from 'fs'
import { appendFile, link, mkdir, open, readdir, readFile, rename, rmdir, unlink, writeFile } from 'fs/promises'
import { basename, join } from 'path'

// The last copy of session history a cache dropped (its source is gone, or the
// file holding it was superseded), kept until a history archive can import it.
// Nothing reads it, sends it or shows it. It sits outside every
// version-numbered cache folder and carries its own version, so neither a
// cache sweep nor a cache version bump touches it.
export const RESCUE_DIR = 'history-rescue'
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

// link() refuses an existing name, so of two processes rescuing the same entry
// exactly one publishes it, and a reader never sees a partial file.
async function writeOnce(finalPath: string, text: string): Promise<void> {
  const tempPath = `${finalPath}.${randomBytes(8).toString('hex')}.tmp`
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

/// Keep each entry before its cache drops it. The file name is a hash of where
/// it came from and its stored text, so the same eviction seen twice (two
/// processes, or a retried save) keeps one copy. Never throws: an entry that
/// cannot be kept is lost as before and counted in `failed.jsonl`.
export async function rescueEntries(cacheDir: string, entries: Iterable<EvictedEntry>): Promise<void> {
  const dir = join(rescueRoot(cacheDir), 'entries')
  let made = false
  for (const { read, ...origin } of entries) {
    try {
      const text = await read()
      const id = createHash('sha256').update([origin.tool, origin.family, origin.version, origin.path, text].join('\0')).digest('hex')
      const finalPath = join(dir, `${id}.json`)
      if (existsSync(finalPath)) continue
      if (!made) { await mkdir(dir, { recursive: true, mode: 0o700 }); made = true }
      const head = JSON.stringify({ ...origin, at: new Date().toISOString() })
      await writeOnce(finalPath, `${head.slice(0, -1)},"entry":${text}}`)
    } catch (err) {
      await noteFailure(cacheDir, origin, err)
    }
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
      const tempPath = `${path}.${randomBytes(8).toString('hex')}.tmp`
      try {
        await writeFile(tempPath, JSON.stringify(value), { mode: 0o600, flag: 'wx' })
        await rename(tempPath, path)
      } finally {
        await unlink(tempPath).catch(() => {})
      }
    } catch { /* not JSON, or unreadable: left as it is */ }
  }
}
