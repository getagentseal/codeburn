import { constants, existsSync } from 'fs'
import { access, stat } from 'fs/promises'
import { basename, dirname } from 'path'

import { MAX_STREAM_SESSION_FILE_BYTES, readSessionLines } from './fs-utils.js'
import { findRawObjectField, getRawJsonStringFieldAtObject } from './codex-jsonl-fields.js'
import { rolloutStem, walkRolloutFiles } from './launcher-homes.js'

/** Maximum timestamp gap between copied records in Codex's fork replay burst. */
export const CODEX_FORK_REPLAY_MAX_GAP_MS = 1000

export type CodexForkReplayState = {
  startedAtMs: number
  lastReplayAtMs: number
  active: boolean
}

export function startCodexForkReplay(timestamp: string | undefined): CodexForkReplayState | undefined {
  if (!timestamp) return undefined
  const startedAtMs = Date.parse(timestamp)
  if (!Number.isFinite(startedAtMs)) return undefined
  return { startedAtMs, lastReplayAtMs: startedAtMs, active: true }
}

/**
 * Codex rewrites fork history into a timestamp cluster near `session_meta`.
 * A gap over one second ends that cluster, even when the first real turn lands
 * within five seconds of the fork. Entries carrying original parent timestamps
 * stay replay records as long as they precede the fork's metadata timestamp.
 */
export function isCodexForkReplay(state: CodexForkReplayState | undefined, timestamp: string | undefined): boolean {
  if (!state?.active || !timestamp) return false
  const timestampMs = Date.parse(timestamp)
  if (!Number.isFinite(timestampMs)) return false

  // Some spawned sub-agent rollouts retain the parent's original timestamps.
  if (timestampMs < state.startedAtMs) return true

  // A burst that never sees a >1s gap (e.g. rapid tool-call chatter) must
  // still end; five seconds past the fork is well outside any real replay.
  if (timestampMs - state.startedAtMs > 5000) {
    state.active = false
    return false
  }

  // Keep a slightly out-of-order record in the burst without moving the
  // boundary backwards; rollout records are usually ordered, but not required
  // to be strictly monotonic.
  if (timestampMs < state.lastReplayAtMs) return true
  if (timestampMs - state.lastReplayAtMs > CODEX_FORK_REPLAY_MAX_GAP_MS) {
    state.active = false
    return false
  }

  state.lastReplayAtMs = timestampMs
  return true
}

export function isCodexForkReplayState(value: unknown): value is CodexForkReplayState {
  if (!value || typeof value !== 'object') return false
  const state = value as Record<string, unknown>
  return typeof state['startedAtMs'] === 'number'
    && Number.isFinite(state['startedAtMs'])
    && typeof state['lastReplayAtMs'] === 'number'
    && Number.isFinite(state['lastReplayAtMs'])
    && typeof state['active'] === 'boolean'
}

type CodexUsageCounters = {
  input_tokens?: number
  cached_input_tokens?: number
  cache_write_input_tokens?: number
  output_tokens?: number
  reasoning_output_tokens?: number
  total_tokens?: number
}

const usageCounters = (u: CodexUsageCounters | undefined) => u
  ? [u.input_tokens ?? 0, u.cached_input_tokens ?? 0, u.cache_write_input_tokens ?? 0, u.output_tokens ?? 0, u.reasoning_output_tokens ?? 0, u.total_tokens ?? 0]
  : null

/** Identity of one token_count record, shared by a parent and the fork that copied it. */
export function codexReplayUsageIdentity(info: { total_token_usage?: CodexUsageCounters; last_token_usage?: CodexUsageCounters }): string {
  return JSON.stringify([usageCounters(info.total_token_usage), usageCounters(info.last_token_usage)])
}

export const codexReplayResponseIdentity = (responseId: string): string => `response:${responseId}`
export const codexReplayNativeToolIdentity = (tool: string, itemId: string): string => `native:${tool}:${itemId}`

// Rollout names are `rollout-YYYY-MM-DDTHH-MM-SS-<id>.jsonl` (or `.jsonl.zst`).
const ROLLOUT_ID_OFFSET = 'rollout-YYYY-MM-DDTHH-MM-SS-'.length
const rolloutIndexes = new Map<string, Map<string, string | null>>()

// A remembered path is checked before use: Codex archives rollouts into
// archived_sessions and compresses .jsonl to .zst, so a long-running process
// would otherwise keep reading a file that has moved. A parent found missing
// stays missing only until the next discovery (forgetMissingCodexRollouts).
function findRollout(home: string, id: string, fresh = false): string | undefined {
  let index = rolloutIndexes.get(home)
  const known = fresh ? undefined : index?.get(id)
  if (known && existsSync(known)) return known
  if (known === null) return undefined
  const earlier = index
  index = new Map()
  walkRolloutFiles(home, path => {
    const id = rolloutStem(basename(path)).slice(ROLLOUT_ID_OFFSET)
    // Plain wins over its .zst twin, as in discovery.
    if (path.endsWith('.zst') && index!.get(id)?.endsWith('.jsonl')) return
    index!.set(id, path)
  })
  if (!index.has(id)) index.set(id, null)
  // Ids already seen missing in this scan stay missing until the next
  // discovery, so a few absent parents do not walk the tree once each.
  for (const [other, path] of earlier ?? []) if (path === null && !index.has(other)) index.set(other, null)
  rolloutIndexes.set(home, index)
  return index.get(id) ?? undefined
}

/// True when a child's cache entry recorded `copyOrigin` as counting its burst
/// against an absent parent, and that parent's rollout is now on disk: the
/// entry must be re-parsed so the copy is dropped, not counted twice.
export function codexAbsentParentArrived(forkPath: string, absentParent: unknown): boolean {
  if (typeof absentParent !== 'string' || absentParent === '') return false
  const home = codexHomeOf(forkPath)
  return home !== undefined && findRollout(home, absentParent) !== undefined
}

/// Called at each Codex discovery: a parent seen missing in an earlier scan may
/// have arrived since, and a copy must not keep counting against it.
export function forgetMissingCodexRollouts(): void {
  for (const index of rolloutIndexes.values()) {
    for (const [id, path] of index) if (path === null) index.delete(id)
  }
}

function codexHomeOf(path: string): string | undefined {
  for (let dir = dirname(path); dir !== dirname(dir); dir = dirname(dir)) {
    const name = basename(dir)
    if (name === 'sessions' || name === 'archived_sessions') return dirname(dir)
  }
  return undefined
}

type ParentReplayRecords = { sig: string; records: Promise<Array<[number, string]>> }
const parentReplayRecords = new Map<string, ParentReplayRecords>()

function nativeToolForResponseType(type: string | undefined): 'WebSearch' | 'ToolSearch' | 'ImageGeneration' | undefined {
  if (type === 'web_search_call') return 'WebSearch'
  if (type === 'tool_search_call') return 'ToolSearch'
  if (type === 'image_generation_call') return 'ImageGeneration'
  return undefined
}

function addBufferParentReplayRecord(records: Array<[number, string]>, source: Buffer): void {
  const entryType = getRawJsonStringFieldAtObject(source, 0, 'type')
  if (!entryType) return
  const timestamp = getRawJsonStringFieldAtObject(source, 0, 'timestamp')
  const at = timestamp ? Date.parse(timestamp) : NaN
  const payload = findRawObjectField(source, 0, 'payload')
  if (!payload || source[payload.valueStart] !== 0x7b) return
  const payloadStart = payload.valueStart
  const payloadType = getRawJsonStringFieldAtObject(source, payloadStart, 'type')

  // Keep the original usage identity semantics exactly: historical counters
  // still pass through JSON.parse, including when a large line is a Buffer.
  if (entryType === 'token_usage_record' || (entryType === 'event_msg' && payloadType === 'token_count')) {
    addParsedParentReplayRecord(records, source.toString('utf-8'))
    return
  }

  if (entryType === 'response_item') {
    const tool = nativeToolForResponseType(payloadType)
    if (!tool) return
    const itemId = getRawJsonStringFieldAtObject(source, payloadStart, 'id')
      ?? getRawJsonStringFieldAtObject(source, payloadStart, 'call_id')
    if (itemId) records.push([at, codexReplayNativeToolIdentity(tool, itemId)])
    return
  }

  if (entryType !== 'event_msg' || payloadType !== 'item_completed') return
  const item = findRawObjectField(source, payloadStart, 'item')
  if (!item || source[item.valueStart] !== 0x7b) return
  const itemType = getRawJsonStringFieldAtObject(source, item.valueStart, 'type')
  const itemKind = getRawJsonStringFieldAtObject(source, item.valueStart, 'kind')
  if (itemType !== 'WebSearch' && !(itemType === 'Extension' && itemKind === 'web.search')) return
  const itemId = getRawJsonStringFieldAtObject(source, item.valueStart, 'id')
  if (itemId) records.push([at, codexReplayNativeToolIdentity('WebSearch', itemId)])
}

function addParsedParentReplayRecord(records: Array<[number, string]>, line: string): void {
  let entry: { type?: string; timestamp?: string; payload?: { type?: string; response_id?: unknown; id?: unknown; call_id?: unknown; info?: Parameters<typeof codexReplayUsageIdentity>[0]; item?: { type?: unknown; id?: unknown; kind?: unknown } } }
  try { entry = JSON.parse(line) } catch { return }
  const at = entry.timestamp ? Date.parse(entry.timestamp) : NaN
  if (entry.type === 'token_usage_record' && typeof entry.payload?.response_id === 'string') {
    records.push([at, codexReplayResponseIdentity(entry.payload.response_id)])
  } else if (entry.type === 'event_msg' && entry.payload?.type === 'token_count' && entry.payload.info) {
    records.push([at, codexReplayUsageIdentity(entry.payload.info)])
  } else if (entry.type === 'response_item') {
    const tool = nativeToolForResponseType(entry.payload?.type)
    const itemId = typeof entry.payload?.id === 'string' && entry.payload.id
      ? entry.payload.id
      : typeof entry.payload?.call_id === 'string' && entry.payload.call_id
        ? entry.payload.call_id
        : undefined
    if (tool && itemId) records.push([at, codexReplayNativeToolIdentity(tool, itemId)])
  } else if (entry.type === 'event_msg' && entry.payload?.type === 'item_completed'
    && (entry.payload.item?.type === 'WebSearch'
      || (entry.payload.item?.type === 'Extension' && entry.payload.item.kind === 'web.search'))
    && typeof entry.payload.item.id === 'string' && entry.payload.item.id) {
    records.push([at, codexReplayNativeToolIdentity('WebSearch', entry.payload.item.id)])
  }
}

async function readParentReplayRecords(path: string): Promise<Array<[number, string]>> {
  const records: Array<[number, string]> = []
  const skip = (head: string) => !head.includes('"token_count"')
    && !head.includes('"token_usage_record"')
    && !head.includes('"web_search_call"')
    && !head.includes('"tool_search_call"')
    && !head.includes('"image_generation_call"')
    && !head.includes('"item_completed"')
  for await (const line of readSessionLines(path, skip, { largeLineAsBuffer: true })) {
    if (Buffer.isBuffer(line)) addBufferParentReplayRecord(records, line)
    else addParsedParentReplayRecord(records, line)
  }
  return records
}

// `missing` marks a parent with no rollout in this home: it is never counted
// here, so there is nothing a copy of it could be counted twice against.
export type CodexParentReplayIndex = { usageIdentities: Set<string>; nativeIdentities: Set<string>; missing?: true }

type ParentReplayLoader = (forkPath: string, parentId: string, forkedAtMs: number) => Promise<CodexParentReplayIndex | null>
let parentReplayRequest: ParentReplayLoader | null = null

/** A parse worker hands the lookup to the parent thread, so each parent is indexed and read once, not once per worker. */
export function routeCodexParentReplay(request: ParentReplayLoader): void {
  parentReplayRequest = request
}

// The line reader skips what it cannot open or will not read and yields
// nothing, which would pass for a parent with no usage. A parent that is there
// but cannot be read now is unknown (null), not empty.
async function readableSignature(path: string): Promise<string | null | 'gone'> {
  try {
    const st = await stat(path)
    if (st.size > MAX_STREAM_SESSION_FILE_BYTES) return null
    await access(path, constants.R_OK)
    return `${st.size}:${st.mtimeMs}`
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'gone' : null
  }
}

/**
 * Usage and native item identities the parent rollout recorded up to the fork,
 * read from the parent's raw file (its own copied history included, so a chain
 * resolves one level at a time). A null result means the parent is not readable
 * next to the fork, though it exists; `missing` means there is no parent rollout
 * at all; an empty native set means it was read and contains no items.
 */
export async function loadCodexParentReplayIndex(forkPath: string, parentId: string, forkedAtMs: number): Promise<CodexParentReplayIndex | null> {
  if (parentReplayRequest) return parentReplayRequest(forkPath, parentId, forkedAtMs)
  const home = codexHomeOf(forkPath)
  const missing: CodexParentReplayIndex = { usageIdentities: new Set(), nativeIdentities: new Set(), missing: true }
  if (!home) return missing
  // A parent that vanished between lookup and read has moved: look again
  // before calling it absent.
  let path = findRollout(home, parentId)
  let sig = path ? await readableSignature(path) : null
  if (sig === 'gone') {
    path = findRollout(home, parentId, true)
    sig = path ? await readableSignature(path) : null
  }
  if (!path) return missing
  if (path === forkPath || sig === null || sig === 'gone') return null
  let cached = parentReplayRecords.get(path)
  if (cached?.sig !== sig) {
    cached = { sig, records: readParentReplayRecords(path) }
    parentReplayRecords.set(path, cached)
  }
  // Records the parent wrote after the fork were never copied into it.
  const records = (await cached.records).filter(([at]) => !(at > forkedAtMs))
  return {
    usageIdentities: new Set(records.map(([, id]) => id).filter(id => !id.startsWith('native:'))),
    nativeIdentities: new Set(records.map(([, id]) => id).filter(id => id.startsWith('native:'))),
  }
}
