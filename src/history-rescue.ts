import { createHash, randomBytes } from 'crypto'
import { existsSync } from 'fs'
import { appendFile, chmod, lstat, mkdir, open, readdir, readFile, rename, rmdir, stat, unlink, writeFile } from 'fs/promises'
import { basename, dirname, join, relative } from 'path'

import type { ParsedProviderCall } from './providers/types.js'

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

// Each folder is made, and old temps cleared, once per process; a folder
// removed since is made again on the first write that misses it.
const prepared = new Set<string>()

async function prepare(cacheDir: string): Promise<void> {
  const root = rescueRoot(cacheDir)
  if (prepared.has(root)) return
  for (const dir of ['entries', 'ids', 'tmp']) await mkdir(join(root, dir), { recursive: true, mode: 0o700 })
  await sweepTemps(cacheDir)
  prepared.add(root)
}

type Held = { id: string; line: string }

// One file per batch, synced once: a sync is a full device flush on macOS
// (about 5 ms) and does not overlap, so one per entry made a large eviction
// take seconds. Written aside, synced, then renamed into place, so a batch
// is whole whenever it is visible.
async function writeBatch(cacheDir: string, finalPath: string, held: Held[]): Promise<void> {
  const tempPath = tempPathIn(cacheDir)
  let handle
  try {
    handle = await open(tempPath, 'wx', 0o600)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    prepared.delete(rescueRoot(cacheDir))
    await prepare(cacheDir)
    handle = await open(tempPath, 'wx', 0o600)
  }
  try {
    try {
      for (let i = 0; i < held.length; i += 256) await handle.writeFile(held.slice(i, i + 256).map(h => h.line + '\n').join(''), { encoding: 'utf-8' })
      await handle.sync()
    } finally {
      await handle.close()
    }
    await rename(tempPath, finalPath)
  } finally {
    await unlink(tempPath).catch(() => {})
  }
}

// An identity is claimed by creating `ids/<id>` exclusively, after the batch
// holding it is on disk: of two processes keeping the same entry exactly one
// claim succeeds, and the other takes the entry back out of its batch. Plain
// exclusive creates need no hard links, so this works on exFAT and network
// shares too.
async function claim(cacheDir: string, id: string): Promise<boolean> {
  try {
    await (await open(join(rescueRoot(cacheDir), 'ids', id), 'wx', 0o600)).close()
    return true
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EEXIST') return false
    throw err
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
export type CallView = { key: string; model: string; timestamp: string; tokens: number[] }
/** A conversation as the continuation rule sees it: its calls, and the turns
 *  (or calls) whose earliest one marks where it starts. */
export type ConversationView = { calls: CallView[]; starts: Mark[] }

// Tools that date some calls by their source file's modification time, so two
// parses of the same bytes can disagree on a call's time: for them a call's
// time is not history, and only the keys and the opening prompt are compared.
const FILE_TIMED_TOOLS: ReadonlySet<string> = new Set(['codewhale', 'cursor', 'cursor-agent', 'kiro', 'openclaw', 'pi', 'qwen'])

// Where a conversation starts: its earliest turn or call, by time and then
// prompt, so the order a tool lists them in does not matter.
function startOf(items: Iterable<Mark>, timed: boolean): string | undefined {
  let start: string | undefined
  for (const item of items) {
    const mark = `${timed ? item.timestamp ?? '' : ''}\0${item.userMessage ?? ''}`
    if (start === undefined || mark < start) start = mark
  }
  return start
}

function sameCall(a: CallView, b: CallView): boolean {
  return a.model === b.model && a.timestamp === b.timestamp && a.tokens.length === b.tokens.length && a.tokens.every((n, i) => n === b.tokens[i])
}

/// True when a re-read entry carries on from the stored one: it starts with
/// the same turn (time and prompt), and every stored call is still there under
/// its key with the same model, time and token figures, except the latest
/// call, which a tool may still be updating. Growth passes; a source replaced
/// by other content does not, even when the tool's keys (an id and a
/// position) come out the same. For FILE_TIMED_TOOLS only the keys and the
/// opening prompt are compared. Malformed input never throws: it is not a
/// continuation, so the stored entry is kept.
export function continues(tool: string, before: ConversationView, after: ConversationView): boolean {
  try {
    const timed = !FILE_TIMED_TOOLS.has(tool)
    const now = new Map(after.calls.map(call => [call.key, call]))
    let latest: CallView | undefined
    for (const call of before.calls) if (!latest || call.timestamp >= latest.timestamp) latest = call
    for (const call of before.calls) {
      const current = now.get(call.key)
      if (!current) return false
      if (timed && call !== latest && !sameCall(call, current)) return false
    }
    const start = startOf(before.starts, timed)
    return start === undefined || start === startOf(after.starts, timed)
  } catch {
    return false
  }
}

/// The view of a results cache's calls (Codex, Antigravity).
export function callsView(calls: ParsedProviderCall[]): ConversationView {
  return {
    calls: calls.map(c => ({ key: c.deduplicationKey, model: c.model, timestamp: c.timestamp, tokens: [c.inputTokens, c.outputTokens, c.cacheCreationInputTokens, c.cacheReadInputTokens, c.cachedInputTokens, c.reasoningTokens, c.webSearchRequests] })),
    starts: calls,
  }
}

/// Keep each entry before its cache drops it. All entries of one call go to
/// one batch file, `entries/<time>-<rand>.jsonl`, one line each, synced once
/// before this returns (so before the save that drops them is published). An
/// entry's identity is a hash of the tool, family, path and its history
/// (BOOKKEEPING left out); `ids/<id>` marks it held, so the same history
/// evicted again, by two processes, a retried save or a later run, is kept
/// once. Never throws: an entry that cannot be kept is lost as before and
/// counted in `failed.jsonl`.
export async function rescueEntries(cacheDir: string, entries: Iterable<EvictedEntry>): Promise<void> {
  const ids = join(rescueRoot(cacheDir), 'ids')
  const pending = new Map<string, { origin: Omit<EvictedEntry, 'read'>; text: string }>()
  for (const { read, ...origin } of entries) {
    try {
      const text = await read()
      const id = historyId(origin, text)
      if (!pending.has(id) && !existsSync(join(ids, id))) pending.set(id, { origin, text })
    } catch (err) {
      await noteFailure(cacheDir, origin, err)
    }
  }
  if (pending.size === 0) return
  const at = new Date().toISOString()
  const held: Held[] = [...pending].map(([id, { origin, text }]) => {
    const head = JSON.stringify({ id, ...origin, at })
    return { id, line: `${head.slice(0, -1)},"entry":${text}}` }
  })
  const batch = join(rescueRoot(cacheDir), 'entries', `${at.replace(/[:.]/g, '-')}-${randomBytes(4).toString('hex')}.jsonl`)
  try {
    await prepare(cacheDir)
    await writeBatch(cacheDir, batch, held)
  } catch (err) {
    for (const { origin } of pending.values()) await noteFailure(cacheDir, origin, err)
    return
  }
  const taken = new Set<string>()
  for (const { id } of held) {
    try {
      if (!await claim(cacheDir, id)) taken.add(id)
    } catch { /* unclaimed: held in the batch, though a later eviction may keep it again */ }
  }
  if (taken.size === 0) return
  const rest = held.filter(h => !taken.has(h.id))
  try {
    if (rest.length > 0) await writeBatch(cacheDir, batch, rest)
    else await unlink(batch)
  } catch { /* the batch keeps a copy another process also holds */ }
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
  const names = new Set<string>()
  for (const [i, path] of paths.entries()) {
    try {
      if (!ready) throw new Error('rescue folder unavailable')
      const name = names.has(basename(path)) ? `${i}-${basename(path)}` : basename(path)
      names.add(name)
      await rename(path, join(target, name))
      moved.push(path)
      await makePrivate(join(target, name))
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
// characters) on a turn or call and Codex's prompt held for the next call
// (`pendingUserMessage`), each call's shell commands (`bashCommands`), the
// command of each recorded tool call (`command` beside `tool`), and a
// session's title (`title` beside `turns`). Counts, tokens, costs, times,
// paths, ids and tool names stay.
function stripText(value: unknown): boolean {
  let changed = false
  if (Array.isArray(value)) {
    for (const item of value) if (stripText(item)) changed = true
    return changed
  }
  if (!value || typeof value !== 'object') return false
  const o = value as Record<string, unknown>
  for (const key of ['userMessage', 'pendingUserMessage']) {
    if (typeof o[key] === 'string' && o[key] !== '') { o[key] = ''; changed = true }
  }
  if (Array.isArray(o['bashCommands']) && o['bashCommands'].length > 0) { o['bashCommands'] = []; changed = true }
  if (typeof o['tool'] === 'string' && typeof o['command'] === 'string') { delete o['command']; changed = true }
  if (Array.isArray(o['turns']) && typeof o['title'] === 'string') { delete o['title']; changed = true }
  for (const child of Object.values(o)) if (stripText(child)) changed = true
  return changed
}

async function* allFiles(dir: string): AsyncGenerator<string> {
  for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) yield* allFiles(path)
    else if (entry.isFile()) yield path
  }
}

function parseAll(text: string, path: string): unknown[] {
  if (!path.endsWith('.jsonl')) return [JSON.parse(text)]
  return text.split('\n').filter(line => line.trim()).map(line => JSON.parse(line) as unknown)
}

/// Remove prompt and command text from everything the rescue area holds, for
/// an owner who declines keeping it. Every file is read as JSON (a `.jsonl`
/// file line by line), stripped and rewritten atomically. A file that cannot
/// be read that way (a partial temp, a torn write) is removed, and
/// `stripped.jsonl` says which and why. The area's own logs and the empty
/// identity markers hold no such text and are left as they are.
export async function stripRescuedText(cacheDir: string): Promise<void> {
  const root = rescueRoot(cacheDir)
  const logs = new Set([join(root, 'failed.jsonl'), join(root, 'stripped.jsonl')])
  for await (const path of allFiles(root)) {
    if (logs.has(path)) continue
    let values: unknown[]
    try {
      const text = await readFile(path, 'utf-8')
      if (text === '') continue
      values = parseAll(text, path)
    } catch {
      try {
        await unlink(path)
        await appendFile(join(root, 'stripped.jsonl'), JSON.stringify({ at: new Date().toISOString(), removed: relative(root, path), why: 'not readable as JSON, so its text could not be stripped' }) + '\n', { mode: 0o600 })
      } catch { /* left; the next run tries again */ }
      continue
    }
    let changed = false
    for (const value of values) if (stripText(value)) changed = true
    if (!changed) continue
    const tempPath = tempPathIn(cacheDir)
    try {
      await mkdir(dirname(tempPath), { recursive: true, mode: 0o700 })
      await writeFile(tempPath, path.endsWith('.jsonl') ? values.map(v => JSON.stringify(v) + '\n').join('') : JSON.stringify(values[0]), { mode: 0o600, flag: 'wx' })
      await rename(tempPath, path)
    } catch { /* unwritable: left as it is */ } finally {
      await unlink(tempPath).catch(() => {})
    }
  }
}
