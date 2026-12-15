import { existsSync, statSync } from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'
import { toDateString } from '../daily-cache.js'
import { getPricingGenerationKey } from '../models.js'
import { MAX_STREAM_SESSION_FILE_BYTES } from '../fs-utils.js'
import {
  claudePrompt, getMessageId, parseClaudeEntries, projectClaudeFile, readAgentType, type ClaudeCarry, type ClaudeFileParse, type TurnContinuation,
} from '../parser.js'
import type { CachedTurn, FileFingerprint } from '../session-cache.js'
import type { ClassifiedTurn, DateRange } from '../types.js'
import { dateOf, parseCursor, readRanges } from './coverage.js'
import { archivePath, openSnapshot } from './database.js'
import { StatusInputs } from './projection.js'
import { readStep } from './shadow.js'
import type { StatusDay } from './status-days.js'
import { classify, decodeDetail, sourceDays, type SourceStatus } from './status-derive.js'
import { readStatusDays } from './status-facts.js'
import { derivationKey } from './writer.js'

type File = ClaudeFileParse & { fingerprint: FileFingerprint }
type Source = { path: string; file: File; carry?: ClaudeCarry; closed: number; tail?: Map<CachedTurn, ClassifiedTurn> }

function bounds(range?: DateRange) {
  return range ? { from: toDateString(range.start), to: toDateString(range.end) } : { from: '', to: '9999-12-31' }
}

function details(db: DatabaseSync, active: Map<number, Source>, range?: DateRange) {
  const files = new Map<string, File>()
  const context = new Map<string, ClaudeCarry>()
  const derived = new Map<CachedTurn, ClassifiedTurn>()
  const rows = db.prepare(`SELECT source_id, ordinal, data FROM status_turns
    WHERE first_day BETWEEN $from AND $to
    UNION ALL SELECT source_id, ordinal, data FROM status_turns INDEXED BY status_turns_span
    WHERE first_day<>last_day AND first_day < $from AND last_day >= $from
    ORDER BY source_id, ordinal`)
  for (const row of rows.iterate(bounds(range))) {
    const source = active.get(Number(row.source_id))
    if (!source || (source.tail && Number(row.ordinal) >= source.closed)) continue
    const { turn, classified, carry } = decodeDetail(row.data as string | Uint8Array)
    if (!context.has(source.path)) context.set(source.path, {
      spawnPrSets: source.carry?.spawnPrSets, everHadBranch: source.carry?.everHadBranch, ...carry,
    })
    const file = files.get(source.path) ?? { ...source.file, turns: [] }
    files.set(source.path, file)
    file.turns.push(turn)
    derived.set(turn, classified)
  }
  for (const { path, file, tail, carry } of active.values()) {
    if (!range || tail || carry?.spawnPrSets) {
      if (carry && !context.has(path)) context.set(path, carry)
      const parsed = files.get(path) ?? { ...file, turns: [] }
      for (const [turn, classified] of tail ?? []) {
        parsed.turns.push(turn)
        derived.set(turn, classified)
      }
      files.set(path, parsed)
    }
  }
  return { files, derived, context }
}

export function archiveReadiness(db: DatabaseSync, pricing = false): { version: string; today: string } | { reason: string } {
  const state = readStep(db)
  if (!state) return { reason: 'archive-incomplete' }
  const today = dateOf(Date.now())!
  if (state.boundary.movingFromDay !== today) return { reason: 'moving-day' }
  if (state.key !== derivationKey() && (pricing || state.key !== derivationKey(undefined, getPricingGenerationKey('bundled')))) {
    return { reason: 'stale-derivation' }
  }
  const ranges = readRanges(db, 'claude')
  if ((!state.complete && !ranges.length) || ranges.some(range => range.reason !== 'unread' || range.affectedFrom !== today)) {
    return { reason: 'archive-incomplete' }
  }
  return { version: state.key, today }
}

async function readFiles(db: DatabaseSync, paths: string[], pricing: boolean) {
  const readiness = archiveReadiness(db, pricing)
  if ('reason' in readiness) return readiness
  const { version, today } = readiness

  const sources = new Map<string, { id: number; cursor: string; metadata?: SourceStatus }>()
  for (const row of db.prepare(`SELECT id, path, cursor, metadata FROM sources
    LEFT JOIN status_sources ON source_id=id WHERE provider='claude'`).iterate()) {
    sources.set(String(row.path), {
      id: Number(row.id), cursor: String(row.cursor), metadata: row.metadata ? JSON.parse(String(row.metadata)) : undefined,
    })
  }
  const openTurn = db.prepare('SELECT data FROM status_turns WHERE source_id=$id AND ordinal=$ordinal')
  const archivedTool = db.prepare("SELECT 1 FROM tool_uses WHERE provider='claude' AND source_id=$id AND event_id=$tool LIMIT 1")
  const owner = db.prepare("SELECT source_id FROM calls WHERE provider='claude' AND group_id=$group AND counted=1 LIMIT 1")
  const active = new Map<number, Source>()
  const tails = new Map<string, FileFingerprint>()
  const recent = new Map<string, FileFingerprint>()
  const inactive = new Map<string, FileFingerprint>()
  const additions = new Map<number, { days: StatusDay[]; replaceFrom?: number }>()
  const seen = new Set<string>()
  let next = 0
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
    const meta = source?.metadata
    if (source && !meta) return { reason: 'unsupported-field' }
    if (meta?.owners?.some(owner => !active.has(owner))) return { reason: 'resumed-owner' }
    const id = source?.id ?? --next
    const fingerprint = { dev, ino, mtimeMs, sizeBytes: size }
    if (size > offset) tails.set(path, fingerprint)
    else if (dateOf(mtimeMs) === today || dateOf(cursor?.lastStoredAt) === today) recent.set(path, fingerprint)
    else inactive.set(path, fingerprint)
    const file: File = {
      lastCompleteLineOffset: size, mcpInventory: [], ...meta?.file, fingerprint, turns: [], agentType: await readAgentType(path),
    }
    const closed = meta?.closed ?? 0
    const carry: ClaudeCarry = { spawnPrSets: meta?.spawnPrSets, everHadBranch: !!meta?.after?.branch }
    const live: Source = { path, file, closed, carry }
    if (size > offset) {
      const input = new StatusInputs()
      for (const key of Object.keys(input.sessionMeta) as (keyof typeof input.sessionMeta)[]) {
        if (file[key] !== undefined) Object.assign(input.sessionMeta, { [key]: file[key] })
      }
      const tracker = { lastCompleteLineOffset: offset }
      const tail = await parseClaudeEntries(path, tracker, offset, input, false)
      if (!tail || tracker.lastCompleteLineOffset !== size) return { reason: 'partial-tail' }
      if (tail.some(entry => dateOf(entry.timestamp) !== today)) return { reason: 'historical-tail' }
      const after = statSync(path)
      if (after.dev !== dev || after.ino !== ino || after.size !== size || after.mtimeMs !== mtimeMs) {
        return { reason: 'source-changed' }
      }
      for (const [tool, result] of input.toolResultMeta) {
        if (Object.values(result).some(Boolean) && archivedTool.get({ id, tool })) return { reason: 'tool-result-tail' }
      }
      const continuation: TurnContinuation = { current: meta?.pending }
      const replacesOpen = !!meta?.open && !claudePrompt(tail[0]!)
      if (meta?.open && !replacesOpen) live.closed++
      if (replacesOpen) {
        const row = openTurn.get({ id, ordinal: closed })!
        const { classified, turn } = decodeDetail(row.data as string | Uint8Array)
        continuation.current = { ...classified, gitBranch: turn.gitBranch }
        for (const [i, call] of turn.calls.entries()) if (call.cwd) classified.assistantCalls[i]!.cwd = call.cwd
      }
      for (const entry of tail) {
        const group = getMessageId(entry)
        if (!group) continue
        const prior = owner.get({ group })
        if (!prior) continue
        if (prior.source_id !== id) return { reason: 'resumed-tail' }
        const calls = continuation.current?.assistantCalls
        const index = calls?.findIndex(call => call.deduplicationKey === group) ?? -1
        if (!calls || index < 0 || calls[index]!.tools.length || calls[index]!.isEstimated
          || calls[index + 1]?.deduplicationKey.startsWith(group + ':advisor:')) return { reason: 'streaming-conflict' }
        entry.timestamp = calls[index]!.timestamp
        calls.splice(index, 1)
      }
      const parsed = projectClaudeFile(seen, size, tail, input.toolResultMeta, input.sessionMeta, continuation)
      const mcpInventory = [...new Set([...file.mcpInventory, ...parsed.mcpInventory])].sort()
      const { turns, ...fields } = parsed
      Object.assign(file, fields, { workingDirectory: file.workingDirectory ?? parsed.workingDirectory, mcpInventory })
      Object.assign(carry, replacesOpen ? meta?.before : meta?.after)
      live.tail = classify(turns, carry.branch)
      const days = await sourceDays(path, { ...file, turns }, live.tail, !!live.closed, carry)
      additions.set(id, { days, replaceFrom: replacesOpen ? closed : undefined })
    }
    if (meta?.hasEntries || live.tail) active.set(id, live)
  }

  const links = db.prepare(`SELECT 1 FROM frames WHERE source_id=$id AND superseded=0
    AND json_extract(metrics, '$.kinds."pr-link".lines')>0 LIMIT 1`)
  for (const { id } of sources.values()) {
    if (links.get({ id })) return { reason: 'retained-session' }
  }
  const ids = new Set(active.keys())
  return {
    version, tails, recent, inactive,
    details: (range?: DateRange) => details(db, active, range),
    days(range?: DateRange) {
      const { from, to } = bounds(range)
      return readStatusDays(db, ids, additions, from, to)
    },
    close: () => db.close(),
  }
}

export async function openArchiveStatus(paths: string[], pricing = true) {
  const path = archivePath()
  if (!existsSync(path)) return { reason: 'archive-missing' }
  let db: DatabaseSync | undefined
  try {
    db = openSnapshot(path, 0)
    const result = await readFiles(db, paths, pricing)
    if ('reason' in result) db.close()
    return result
  } catch {
    db?.close()
    return { reason: 'archive-unavailable' }
  }
}

export async function readArchiveStatus(paths: string[]) {
  const result = await openArchiveStatus(paths, false)
  if ('reason' in result) return { reason: result.reason! }
  try {
    return { version: result.version, files: result.details().files }
  } finally { result.close() }
}
