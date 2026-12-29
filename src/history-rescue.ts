import { createHash, randomBytes } from 'crypto'
import { constants, existsSync, type Stats } from 'fs'
import { chmod, lstat, mkdir, open, readdir, rename, rmdir, unlink, type FileHandle } from 'fs/promises'
import { basename, dirname, join, relative } from 'path'
import { createInterface } from 'readline'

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

// Each folder from `history-rescue` down to `names` is made when missing and
// must be a real folder, not a link: a planted link would send every write,
// move and delete below it out of the area.
async function realDir(cacheDir: string, ...names: string[]): Promise<string> {
  let dir = cacheDir
  for (const name of [RESCUE_DIR, RESCUE_VERSION, ...names]) {
    dir = join(dir, name)
    let info = await lstat(dir).catch(() => null)
    if (!info) {
      await mkdir(dir, { mode: 0o700 }).catch(() => {})
      info = await lstat(dir)
    }
    if (!info.isDirectory()) throw Object.assign(new Error('not a real folder'), { code: 'ENOTDIR' })
  }
  return dir
}

// Windows has neither flag; the type check still refuses a link or a pipe there.
const { O_APPEND, O_CREAT, O_RDONLY, O_WRONLY, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = constants

function plainFile(info: Stats): boolean {
  return info.isFile() && info.nlink === 1
}

// A file the area reads or appends to must be a regular file with no other
// name: a link would send the write elsewhere, a hard link would change a
// file outside, and a pipe would block the open until something reads it.
async function openPlain(path: string, flags: number): Promise<FileHandle> {
  const info = await lstat(path).catch(err => { if ((err as NodeJS.ErrnoException).code === 'ENOENT' && flags & O_CREAT) return null; throw err })
  if (info && !plainFile(info)) throw Object.assign(new Error('not a plain file'), { code: 'EFTYPE' })
  return open(path, flags | O_NOFOLLOW | O_NONBLOCK, 0o600)
}

async function appendLine(path: string, line: string): Promise<void> {
  const handle = await openPlain(path, O_WRONLY | O_APPEND | O_CREAT)
  try { await handle.write(line + '\n', null, 'utf-8') } finally { await handle.close() }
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

// The code or the error's kind only: a message can quote the entry it failed
// on (a JSON parse error does), and the log must hold no session text.
function errorCode(err: unknown): string {
  return (err as NodeJS.ErrnoException)?.code ?? (err as Error)?.name ?? 'Error'
}

// One line per entry or file that could not be kept, so a later status check
// can count what was lost. Best effort: a rescue area too broken for this
// line loses the count too.
async function noteFailure(cacheDir: string, origin: Origin, err: unknown): Promise<void> {
  try {
    await appendLine(join(await realDir(cacheDir), 'failed.jsonl'), JSON.stringify({ ...origin, at: new Date().toISOString(), error: errorCode(err) }))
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
    const info = await lstat(path).catch(() => null)
    if (info && plainFile(info) && now - info.mtimeMs > TEMP_MAX_AGE_MS) await unlink(path).catch(() => {})
  }
}

// The folders are checked on every use, and old temps cleared once per process.
const prepared = new Set<string>()

async function prepare(cacheDir: string): Promise<void> {
  for (const dir of ['entries', 'ids', 'tmp']) await realDir(cacheDir, dir)
  const root = rescueRoot(cacheDir)
  if (prepared.has(root)) return
  await sweepTemps(cacheDir)
  prepared.add(root)
}

type Held = { id: string; line: string; origin: Omit<EvictedEntry, 'read'> }

// A batch is closed at this size. Far under V8's string limit (about 512 MB),
// so no batch ever has to be one string, and a failed batch loses little.
// Lines are written one at a time; an entry larger than the cap gets a batch
// of its own.
let batchMaxBytes = 64 * 1024 * 1024

export function setRescueBatchCap(bytes: number): void {
  batchMaxBytes = bytes
}

// Syncing a folder makes the names in it (a rename, a create) survive a power
// loss. Not every platform can open a folder (Windows cannot), so a failure
// costs only that guarantee.
async function syncFolder(dir: string): Promise<void> {
  try {
    const handle = await open(dir, 'r')
    try { await handle.sync() } finally { await handle.close() }
  } catch { /* not supported here */ }
}

// One file per batch, synced once: a sync is a full device flush on macOS
// (about 5 ms) and does not overlap, so one per entry made a large eviction
// take seconds. Written aside, synced, renamed into place and the folder
// synced, so a batch is whole whenever it is visible and stays visible.
async function writeBatch(cacheDir: string, finalPath: string, held: Held[]): Promise<void> {
  const tempPath = tempPathIn(cacheDir)
  let handle
  try {
    handle = await open(tempPath, 'wx', 0o600)
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    await realDir(cacheDir, 'tmp')
    handle = await open(tempPath, 'wx', 0o600)
  }
  try {
    try {
      for (const { line } of held) await handle.write(line + '\n', null, 'utf-8')
      await handle.sync()
    } finally {
      await handle.close()
    }
    await rename(tempPath, finalPath)
    await syncFolder(dirname(finalPath))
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
// where to resume reading it (lastCompleteLineOffset, openTurn, resumeOffset,
// resumeState, resumeCallCount), and when it was last kept or failed
// (retainedSince, failedAt, retryableFailures). Two parses of the same history
// differ only here, so none of it takes part in an entry's identity.
const BOOKKEEPING = ['fingerprint', 'dev', 'ino', 'mtimeMs', 'sizeBytes', 'lastCompleteLineOffset', 'openTurn', 'resumeOffset', 'resumeState', 'resumeCallCount', 'retainedSince', 'failedAt', 'retryableFailures']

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

// Tools whose parser gives every earlier call the same model, time and token
// figures on each re-read of a growing source, proven by a test that re-reads
// a growing fixture of the tool five times and once unchanged, and keeps
// nothing. Only these get the stronger rule; a tool that rewrites earlier
// calls as it grows (droid splits the session total over every call) would be
// kept again on every turn.
export const STRONGER_RULE_TOOLS: ReadonlySet<string> = new Set(['antigravity', 'claude', 'codex'])

// Where a conversation starts: its earliest turn or call, by time and then
// prompt, so the order a tool lists them in does not matter.
function startOf(items: Iterable<Mark>, timed: boolean): string | undefined {
  let start: string | undefined
  for (const item of items) {
    const mark = markOf(item, timed)
    if (start === undefined || mark < start) start = mark
  }
  return start
}

const markOf = (item: Mark, timed: boolean): string => `${timed ? item.timestamp ?? '' : ''}\0${item.userMessage ?? ''}`

/// The view with no more prompts than the rule needs, for a caller that holds very many of them.
export function smallView(tool: string, { calls, starts }: ConversationView): ConversationView {
  const timed = STRONGER_RULE_TOOLS.has(tool)
  const start = startOf(starts, timed)
  const first = starts.find(item => markOf(item, timed) === start)
  return { calls, starts: first ? [{ timestamp: first.timestamp, userMessage: first.userMessage }] : [] }
}

function sameCall(a: CallView, b: CallView): boolean {
  return a.model === b.model && a.timestamp === b.timestamp && a.tokens.length === b.tokens.length && a.tokens.every((n, i) => n === b.tokens[i])
}

/// True when a re-read entry carries on from the stored one. Every tool: every
/// stored call is still there under its key, and the conversation opens with
/// the same prompt. Tools in STRONGER_RULE_TOOLS also: the same opening time,
/// and every stored call but the latest (which a tool may still be updating)
/// with the same model, time and token figures. Growth passes; a source
/// replaced by other content does not, even when the tool's keys (an id and a
/// position) come out the same. Malformed input never throws: it is not a
/// continuation, so the stored entry is kept.
export function continues(tool: string, before: ConversationView, after: ConversationView, strong = STRONGER_RULE_TOOLS.has(tool)): boolean {
  try {
    const timed = strong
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
/// counted in `failed.jsonl`. Returns whether all that could be read are held.
export async function rescueEntries(cacheDir: string, entries: Iterable<EvictedEntry>): Promise<boolean> {
  const pending = new Map<string, { origin: Omit<EvictedEntry, 'read'>; text: string }>()
  for (const { read, ...origin } of entries) {
    try {
      const text = await read()
      const id = historyId(origin, text)
      if (!pending.has(id)) pending.set(id, { origin, text })
    } catch (err) {
      await noteFailure(cacheDir, origin, err)
    }
  }
  if (pending.size === 0) return true
  const at = new Date().toISOString()
  try {
    await prepare(cacheDir)
  } catch (err) {
    for (const { origin } of pending.values()) await noteFailure(cacheDir, origin, err)
    return false
  }
  const isHeld = (id: string) => existsSync(join(rescueRoot(cacheDir), 'ids', id))
  for (const id of pending.keys()) if (isHeld(id)) pending.delete(id)
  if (pending.size === 0) return true
  let batch: Held[] = []
  let bytes = 0
  for (const [id, { origin, text }] of pending) {
    const head = JSON.stringify({ id, ...origin, at })
    const line = `${head.slice(0, -1)},"entry":${text}}`
    const size = Buffer.byteLength(line) + 1
    if (batch.length > 0 && bytes + size > batchMaxBytes) {
      await keepBatch(cacheDir, at, batch)
      batch = []
      bytes = 0
    }
    batch.push({ id, line, origin })
    bytes += size
  }
  if (batch.length > 0) await keepBatch(cacheDir, at, batch)
  return [...pending.keys()].every(isHeld)
}

// A batch that cannot be written is retried an entry at a time, so one entry
// that fails never takes the others with it.
async function keepBatch(cacheDir: string, at: string, held: Held[]): Promise<void> {
  const batch = join(rescueRoot(cacheDir), 'entries', `${at.replace(/[:.]/g, '-')}-${randomBytes(4).toString('hex')}.jsonl`)
  try {
    await writeBatch(cacheDir, batch, held)
  } catch (err) {
    if (held.length > 1) for (const one of held) await keepBatch(cacheDir, at, [one])
    else await noteFailure(cacheDir, held[0]!.origin, err)
    return
  }
  const taken = new Set<string>()
  for (const { id } of held) {
    try {
      if (!await claim(cacheDir, id)) taken.add(id)
    } catch { /* unclaimed: held in the batch, though a later eviction may keep it again */ }
  }
  // A claim lost to a power loss only means a later eviction keeps that
  // history once more; one sync per batch keeps even that from happening.
  await syncFolder(join(rescueRoot(cacheDir), 'ids'))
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
  if (!info) return
  if (info.isDirectory()) {
    await chmod(path, 0o700).catch(() => {})
    for (const name of await readdir(path).catch(() => [] as string[])) await makePrivate(join(path, name))
  } else if (plainFile(info)) {
    await chmod(path, 0o600).catch(() => {})
  }
}

/// Move files or folders a cache is about to delete into the rescue area,
/// together under one folder with a note of where they came from. A path that
/// cannot be moved is deleted by `fallback` exactly as before, and counted.
/// A path already gone was taken by another process, so it is skipped. The
/// note is in place before the first move, naming every path meant to move,
/// and rewritten to name only those that moved, so a stop at any point leaves
/// no folder, an empty one, or one whose note names at least what it holds.
export async function rescueFiles(cacheDir: string, paths: string[], origin: Origin, fallback: (path: string) => Promise<unknown>): Promise<void> {
  if (paths.length === 0) return
  const at = new Date().toISOString()
  const target = join(rescueRoot(cacheDir), 'files', `${at.replace(/[:.]/g, '-')}-${randomBytes(4).toString('hex')}`)
  const moved: string[] = []
  const note = (from: string[]) => replaceWith(cacheDir, join(target, 'rescue.json'), async handle => { await handle.write(JSON.stringify({ ...origin, at, from }), null, 'utf-8') })
  let ready = true
  try {
    await realDir(cacheDir, 'files', basename(target))
    await note(paths).catch(async err => { await rmdir(target).catch(() => {}); throw err })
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
  if (moved.length === 0) {
    await unlink(join(target, 'rescue.json')).catch(() => {})
    await rmdir(target).catch(() => {})
    return
  }
  if (moved.length < paths.length) await note(moved).catch(() => {})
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

async function logStrip(root: string, path: string, what: string): Promise<void> {
  await appendLine(join(root, 'stripped.jsonl'), JSON.stringify({ at: new Date().toISOString(), path: relative(root, path), what })).catch(() => {})
}

async function replaceWith(cacheDir: string, path: string, write: (handle: Awaited<ReturnType<typeof open>>) => Promise<void>): Promise<void> {
  const tempPath = tempPathIn(cacheDir)
  try {
    await realDir(cacheDir, 'tmp')
    const handle = await open(tempPath, 'wx', 0o600)
    try {
      await write(handle)
      await handle.sync()
    } finally {
      await handle.close()
    }
    await rename(tempPath, path)
  } finally {
    await unlink(tempPath).catch(() => {})
  }
}

// A `.jsonl` file is streamed a line at a time, whatever its size, and never
// removed: a line that cannot be read is dropped and, when it is a batch line
// whose id can still be read, its identity marker with it, so every marker
// keeps its entry and every entry its marker.
async function stripLines(cacheDir: string, root: string, path: string): Promise<void> {
  let changed = false
  const dropped: string[] = []
  const source = await openPlain(path, O_RDONLY)
  await replaceWith(cacheDir, path, async handle => {
    try {
      for await (const line of createInterface({ input: source.createReadStream({ encoding: 'utf-8', autoClose: false }), crlfDelay: Infinity })) {
        if (!line.trim()) continue
        let value: unknown
        try {
          value = JSON.parse(line)
        } catch {
          changed = true
          const id = /^\{"id":"([0-9a-f]{64})"/.exec(line)?.[1]
          if (id) dropped.push(id)
          continue
        }
        if (stripText(value)) changed = true
        await handle.write(JSON.stringify(value) + '\n', null, 'utf-8')
      }
    } finally {
      // Windows refuses to replace a file that is still open.
      await source.close()
    }
    if (!changed) throw new Error('unchanged')
  }).catch(err => { if ((err as Error).message !== 'unchanged') throw err }).finally(() => source.close())
  if (dropped.length > 0) {
    const ids = await realDir(cacheDir, 'ids')
    for (const id of dropped) await unlink(join(ids, id)).catch(() => {})
  }
  if (dropped.length > 0) await logStrip(root, path, `dropped ${dropped.length} unreadable line(s) and their identity markers`)
}

// Larger files are not read as one string, which could pass V8's limit.
let stripWholeMaxBytes = 256 * 1024 * 1024

export function setStripWholeLimit(bytes: number): void {
  stripWholeMaxBytes = bytes
}

/// Remove prompt and command text from everything the rescue area holds, for
/// an owner who declines keeping it, and rewrite each file atomically.
/// `.jsonl` files (the batches) stream line by line, whatever their size, and
/// are never removed. Any other file is read whole as JSON and rewritten. A
/// strip can therefore remove whole files: one that cannot be read as JSON (a
/// partial temp, a torn write) and one too large to read whole (over 256 MiB)
/// are removed, since the caller asked for their text to go, and
/// `stripped.jsonl` records each by name, size and reason. The area's logs and
/// the empty identity markers hold no such text.
export async function stripRescuedText(cacheDir: string): Promise<void> {
  if (!existsSync(rescueRoot(cacheDir))) return
  const root = await realDir(cacheDir).catch(() => null)
  if (!root) return
  const logs = new Set([join(root, 'failed.jsonl'), join(root, 'stripped.jsonl')])
  for await (const path of allFiles(root)) {
    if (logs.has(path)) continue
    try {
      if (path.endsWith('.jsonl')) { await stripLines(cacheDir, root, path); continue }
      const info = await lstat(path)
      if (!plainFile(info)) continue
      const size = info.size
      if (size === 0) continue
      if (size > stripWholeMaxBytes) {
        await unlink(path)
        await logStrip(root, path, `removed ${size} bytes: too large to read whole and strip`)
        continue
      }
      let value: unknown
      try {
        const source = await openPlain(path, O_RDONLY)
        try { value = JSON.parse(await source.readFile('utf-8')) } finally { await source.close() }
      } catch {
        await unlink(path)
        await logStrip(root, path, `removed ${size} bytes: not readable as JSON, so its text could not be stripped`)
        continue
      }
      if (stripText(value)) await replaceWith(cacheDir, path, async handle => { await handle.write(JSON.stringify(value), null, 'utf-8') })
    } catch { /* unreadable or unwritable: left; the next run tries again */ }
  }
}
