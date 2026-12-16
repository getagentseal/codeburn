import { existsSync, statSync } from 'node:fs'
import type { DatabaseSync } from 'node:sqlite'
import { toDateString } from '../daily-cache.js'
import { getPricingGenerationKey } from '../models.js'
import { MAX_STREAM_SESSION_FILE_BYTES } from '../fs-utils.js'
import { addLiveLine, type LivePrefixes, type TranscriptTail } from '../live-sessions.js'
import {
  getMessageId, parseClaudeEntries, readAgentType, type ClaudeCarry, type ClaudeFileParse,
} from '../parser.js'
import type { CachedTurn, FileFingerprint } from '../session-cache.js'
import { archiveChangeNumber, sourceFingerprint } from '../shadow/memo.js'
import type { ClassifiedTurn, DateRange, JournalEntry } from '../types.js'
import { dateOf, parseCursor, readRanges, type Cursor } from './coverage.js'
import { archivePath, openSnapshot, rows } from './database.js'
import { StatusInputs } from './projection.js'
import { readStep } from './shadow.js'
import type { StatusDay } from './status-days.js'
import type { SessionPart } from './status-sessions.js'
import { affectsTurn, classify, decodeDetail, sourceDays, statusProjector, type SourceStatus } from './status-derive.js'
import { readStatusDays } from './status-facts.js'
import { derivationKey } from './writer.js'

type File = ClaudeFileParse & { fingerprint: FileFingerprint }
type Source = { path: string; file: File; carry?: ClaudeCarry; closed: number; tail?: Map<CachedTurn, ClassifiedTurn> }

function bounds(range?: DateRange) {
  return range ? { from: toDateString(range.start), to: toDateString(range.end) } : { from: '', to: '9999-12-31' }
}

function details(db: DatabaseSync, active: Map<number, Source>, range?: DateRange, only?: Set<string>, keep?: Set<string>) {
  const files = new Map<string, File>()
  const context = new Map<string, ClaudeCarry>()
  const derived = new Map<CachedTurn, ClassifiedTurn>()
  const select = db.prepare(`SELECT source_id, ordinal, data FROM status_turns
    WHERE first_day BETWEEN $from AND $to
    UNION ALL SELECT source_id, ordinal, data FROM status_turns INDEXED BY status_turns_span
    WHERE first_day<>last_day AND first_day < $from AND last_day >= $from
    ORDER BY source_id, ordinal`)
  const one = db.prepare(`SELECT source_id, ordinal, data FROM status_turns WHERE source_id=$id
    AND (first_day BETWEEN $from AND $to OR (first_day < $from AND last_day >= $from)) ORDER BY ordinal`)
  const selected = only ? [...active].filter(([, source]) => only.has(source.path)).flatMap(([id]) => [...rows(one, { id, ...bounds(range) })])
    : rows(select, bounds(range))
  for (const row of selected) {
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
    if (only && !only.has(path)) {
      if (!keep?.has(path) && !carry?.spawnPrSets) continue
      if (!files.has(path)) files.set(path, { ...file, turns: [] })
      if (carry?.spawnPrSets && !context.has(path)) context.set(path, carry)
      continue
    }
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

type StoredSource = { id: number; cursor?: Cursor; metadata?: SourceStatus; recent: boolean; key: string; day: string }
const archiveChange = archiveChangeNumber()
let sourceIndex: { change: number; sources: Map<string, StoredSource>; prefixes: LivePrefixes } | undefined

function storedSources(db: DatabaseSync, today: string, change?: number) {
  if (sourceIndex && sourceIndex.change === change) return sourceIndex
  const sources = new Map<string, StoredSource>()
  const previous = sourceIndex?.sources
  const metadata = db.prepare('SELECT metadata FROM status_sources WHERE source_id=$id')
  // A source keeps its parsed metadata until its cursor or stored metadata changes.
  for (const row of rows(db.prepare(`SELECT id, path, cursor, octet_length(metadata) AS size FROM sources
    LEFT JOIN status_sources ON source_id=id WHERE provider='claude'`))) {
    const path = String(row.path)
    const key = `${row.id}\u0000${row.cursor}\u0000${row.size}`
    const held = previous?.get(path)
    if (held?.key === key && held.day === today) {
      sources.set(path, held)
      continue
    }
    const cursor = parseCursor(String(row.cursor))
    const text = row.size === null ? undefined : metadata.get({ id: row.id })?.metadata
    sources.set(path, {
      id: Number(row.id), cursor, metadata: text ? JSON.parse(String(text)) : undefined, key, day: today,
      recent: dateOf(cursor?.mtimeMs) === today || dateOf(cursor?.lastStoredAt) === today,
    })
  }
  const index = { change, sources, prefixes: new Map() }
  if (change !== undefined) sourceIndex = { ...index, change }
  return index
}

async function readFiles(db: DatabaseSync, paths: string[], pricing: boolean, change?: number) {
  const readiness = archiveReadiness(db, pricing)
  if ('reason' in readiness) return readiness
  const { version, today } = readiness

  const stored = storedSources(db, today, change)
  const sources = new Map(stored.sources)
  const transcripts = new Map<string, TranscriptTail>()
  const projectTail = statusProjector(db)
  const archivedTool = db.prepare("SELECT 1 FROM tool_uses WHERE provider='claude' AND source_id=$id AND event_id=$tool LIMIT 1")
  const owner = db.prepare("SELECT source_id FROM calls WHERE provider='claude' AND group_id=$group AND counted=1 LIMIT 1")
  const active = new Map<number, Source>()
  const inputs = sourceFingerprint()
  const tails = new Map<string, FileFingerprint>()
  const recent = new Map<string, FileFingerprint>()
  const inactive = new Map<string, FileFingerprint>()
  const additions = new Map<number, { days: StatusDay[]; replaceFrom?: number }>()
  const seen = new Set<string>()
  let next = 0
  for (const path of paths) {
    const source = sources.get(path)
    sources.delete(path)
    const cursor = source?.cursor
    if (source && !cursor) return { reason: 'invalid-cursor' }
    const info = statSync(path)
    inputs.add(path, info)
    const { dev, ino, mtimeMs, size } = info
    if (size > MAX_STREAM_SESSION_FILE_BYTES) return { reason: 'oversized-source' }
    if (cursor && (cursor.inode !== `${dev}:${ino}` || size < cursor.size || cursor.offset > cursor.size
      || (size === cursor.size && mtimeMs !== cursor.mtimeMs))) return { reason: 'source-changed' }
    const offset = cursor?.offset ?? 0
    // The parser adds links and child agents to session metadata in place.
    const meta = size > offset ? structuredClone(source?.metadata) : source?.metadata
    if (source && !meta) return { reason: 'source-without-status' }
    if (meta?.owners?.some(owner => !active.has(owner))) return { reason: 'resumed-owner' }
    const id = source?.id ?? --next
    const fingerprint = { dev, ino, mtimeMs, sizeBytes: size }
    if (size > offset) tails.set(path, fingerprint)
    else if (source?.recent) recent.set(path, fingerprint)
    else inactive.set(path, fingerprint)
    if (size > offset || source?.recent) transcripts.set(path, { offset, size, added: [], prefixes: stored.prefixes })
    const file: File = {
      lastCompleteLineOffset: size, mcpInventory: [], ...meta?.file, fingerprint, turns: [],
      agentType: path.includes('subagents') ? await readAgentType(path) : undefined,
    }
    const closed = meta?.closed ?? 0
    const carry: ClaudeCarry = { spawnPrSets: meta?.spawnPrSets, everHadBranch: !!meta?.after?.branch }
    const live: Source = { path, file, closed, carry }
    if (size > offset) {
      const input = new StatusInputs(meta?.file)
      const tracker = { lastCompleteLineOffset: offset }
      const transcript = transcripts.get(path)!
      const tail = await parseClaudeEntries(path, tracker, offset, {
        sessionMeta: input.sessionMeta, toolResultMeta: input.toolResultMeta,
        onLine: line => addLiveLine(transcript, line, tracker.lastCompleteLineOffset),
      }, false)
      if (!tail || tracker.lastCompleteLineOffset !== size) return { reason: 'partial-tail' }
      // Some record kinds carry no timestamp and never start, end or price a turn.
      const dated = (entry: JournalEntry) => entry.timestamp !== undefined || affectsTurn(entry)
      if (tail.some(entry => dated(entry) && dateOf(entry.timestamp) !== today)) return { reason: 'historical-tail' }
      const after = statSync(path)
      if (after.dev !== dev || after.ino !== ino || after.size !== size || after.mtimeMs !== mtimeMs) {
        return { reason: 'source-changed' }
      }
      const tools = [...input.toolResultMeta.keys()].filter(tool => archivedTool.get({ id, tool }))
      const groups: string[] = []
      for (const entry of tail) {
        const group = getMessageId(entry)
        if (!group) continue
        const prior = owner.get({ group })
        if (!prior) continue
        if (prior.source_id !== id) return { reason: 'resumed-tail' }
        groups.push(group)
      }
      input.entries = tail
      const projected = projectTail(id, size, meta, input, groups, tools, seen)
      if ('reason' in projected) return { reason: projected.reason! }
      const { first, turns } = projected
      live.closed = first
      Object.assign(file, projected.file)
      Object.assign(carry, projected.carry)
      live.tail = classify(turns, carry.branch)
      const days = await sourceDays(path, { ...file, turns }, live.tail, first, carry)
      additions.set(id, { days, replaceFrom: first })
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
    version, fingerprint: inputs.digest(), tails, recent, inactive, live: { inactive, transcripts },
    details: (range?: DateRange, only?: Set<string>, keep?: Set<string>) => details(db, active, range, only, keep),
    sessions(range?: DateRange) {
      const { from, to } = bounds(range)
      const parts = new Map<string, SessionPart[]>()
      const add = (id: number, part: SessionPart) => {
        const path = active.get(id)?.path
        if (path) parts.set(path, [...parts.get(path) ?? [], part])
      }
      const select = db.prepare('SELECT source_id, first_turn, facts FROM status_sessions WHERE date BETWEEN $from AND $to')
      for (const row of rows(select, { from, to })) {
        const id = Number(row.source_id)
        if (Number(row.first_turn) < (additions.get(id)?.replaceFrom ?? Infinity)) add(id, JSON.parse(String(row.facts)))
      }
      for (const [id, { days }] of additions) {
        for (const day of days) if (day.session && day.date >= from && day.date <= to) add(id, day.session)
      }
      return parts
    },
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
    const before = archiveChange()
    db = openSnapshot(path, 0)
    // A concurrent commit while pinning the snapshot makes its generation ambiguous.
    const result = await readFiles(db, paths, pricing, before === archiveChange() ? before : undefined)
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
