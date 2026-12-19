import { accessSync, constants, existsSync, statSync, type Stats } from 'node:fs'
import { dirname } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { toDateString } from '../daily-cache.js'
import { getPricingContentKey } from '../models.js'
import { MAX_STREAM_SESSION_FILE_BYTES } from '../fs-utils.js'
import { addLiveLine, type LivePrefixes, type TranscriptTail } from '../live-sessions.js'
import {
  getMessageId, parseClaudeEntries, readAgentType, releaseSettledSlices, type ClaudeCarry, type ClaudeFileParse,
} from '../parser.js'
import { computeEnvFingerprint, type CachedTurn, type FileFingerprint, type SessionCache } from '../session-cache.js'
import { archiveChangeNumber, sourceFingerprint } from '../shadow/memo.js'
import type { ClassifiedTurn, DateRange, JournalEntry } from '../types.js'
import { dateOf, OutsideDeclaredDays, parseCursor, readRanges, type Coverage, type Cursor } from './coverage.js'
import { archivePath, openSnapshot, readSnapshot, rows } from './database.js'
import { unreadableSource } from './plan.js'
import { StatusInputs } from './projection.js'
import { readStep } from './shadow.js'
import { mergeStatusDays, overlayStatusDays, type StatusDay } from './status-days.js'
import type { SessionPart } from './status-sessions.js'
import { affectsTurn, classify, decodeDetail, sourceDays, statusProjector, type Detail, type SourceStatus } from './status-derive.js'
import { readStatusDays } from './status-facts.js'
import { overlayMergedDays, summedStatusDays } from './day-sums.js'
import { adapters, defaultAdapter, type ArchiveAdapter } from './adapter.js'
import { storedToolCache } from './tool-status.js'
import { derivationKey } from './writer.js'

type File = ClaudeFileParse & { fingerprint: FileFingerprint }
export type StatusSource = Source
type Source = { path: string; file: File; carry?: ClaudeCarry; closed: number; tail?: Map<CachedTurn, ClassifiedTurn> }

function bounds(range?: DateRange) {
  return range ? { from: toDateString(range.start), to: toDateString(range.end) } : { from: '', to: '9999-12-31' }
}

type Decoded = { id: number; ordinal: number; detail: Detail }

// Decoded stored turns of each source by ordinal, kept while its stored key
// (derivation, cursor and metadata size) holds; a source a step changed decodes again.
const decodedBySource = new Map<number, { key: string; turns: Map<number, Decoded> }>()
let decodedIdle: ReturnType<typeof setTimeout> | undefined
// Only a long-lived process (serve and its answer child) reads the same turns again; a one-shot command keeping every
// decoded turn to its exit held them beside the copies its answer is made of.
let keepingDecoded = false
export function keepDecodedTurns(on: boolean) {
  keepingDecoded = on
  if (!on) releaseDecodedTurns()
}
function keepDecoded() {
  if (!keepingDecoded) return
  clearTimeout(decodedIdle)
  decodedIdle = setTimeout(() => decodedBySource.clear(), SUMS_IDLE_MS)
  decodedIdle.unref?.()
}

function details(db: DatabaseSync, active: Map<number, Source>, keys: Map<number, string>, range?: DateRange, only?: Set<string>, keep?: Set<string>) {
  const files = new Map<string, File>()
  const context = new Map<string, ClaudeCarry>()
  const derived = new Map<CachedTurn, ClassifiedTurn>()
  const inRange = 'source_id=$id AND (first_day BETWEEN $from AND $to OR (first_day < $from AND last_day >= $from)) ORDER BY ordinal'
  const listed = db.prepare(`SELECT ordinal FROM status_turns WHERE ${inRange}`)
  const withData = db.prepare(`SELECT ordinal, data FROM status_turns WHERE ${inRange}`)
  const one = db.prepare('SELECT data FROM status_turns WHERE source_id=$id AND ordinal=$ordinal')
  const decode = (id: number, ordinal: number, data: unknown): Decoded => ({ id, ordinal, detail: decodeDetail(data as string | Uint8Array) })
  const period = bounds(range)
  const stored = (id: number): Decoded[] => {
    const key = keys.get(id)
    if (key === undefined) return []
    if (!keepingDecoded) return [...rows(withData, { id, ...period })].map(row => decode(id, Number(row.ordinal), row.data))
    let held = decodedBySource.get(id)
    if (held?.key !== key) {
      held = { key, turns: new Map() }
      decodedBySource.set(id, held)
    }
    const turns = held.turns
    if (!turns.size) return [...rows(withData, { id, ...period })].map(row => {
      const turn = decode(id, Number(row.ordinal), row.data)
      turns.set(turn.ordinal, turn)
      return turn
    })
    return [...rows(listed, { id, ...period })].map(row => {
      const ordinal = Number(row.ordinal)
      let turn = turns.get(ordinal)
      if (!turn) turns.set(ordinal, turn = decode(id, ordinal, one.get({ id, ordinal })?.data))
      return turn
    })
  }
  keepDecoded()
  const ids = only ? [...active].filter(([, source]) => only.has(source.path)).map(([id]) => id) : [...active.keys()].sort((a, b) => a - b)
  // Source by source, so a one-shot read drops each source's decoded turns once their copies are made.
  for (const sourceId of ids) {
    for (const { id, ordinal, detail } of stored(sourceId)) {
      const source = active.get(id)
      if (!source || (source.tail && ordinal >= source.closed)) continue
      const { carry } = detail
      // Decoded turns outlive the read; the session path assigns fields on the turns it is given.
      const turn = { ...detail.turn }
      const classified = { ...detail.classified }
      if (!context.has(source.path)) context.set(source.path, {
        spawnPrSets: source.carry?.spawnPrSets, everHadBranch: source.carry?.everHadBranch, ...carry,
      })
      const file = files.get(source.path) ?? { ...source.file, turns: [] }
      files.set(source.path, file)
      file.turns.push(turn)
      derived.set(turn, classified)
    }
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

/// A read that needs only the days from `from` (a local date) on answers once no coverage range touches those days;
/// '' needs every day. An unread range is the tail of a log (or a whole new log) that the read parses itself from the
/// stored cursor: it never blocks when it holds only today, nor a read of today alone, whatever earlier days it holds.
export function archiveReadiness(db: DatabaseSync, pricing = false, adapter: ArchiveAdapter = defaultAdapter, from = ''): { version: string; today: string } | { reason: string } {
  const { provider } = adapter
  const state = readStep(db, provider)
  if (!state) return { reason: 'archive-incomplete' }
  const today = dateOf(Date.now())!
  if (state.boundary.movingFromDay !== today) return { reason: 'moving-day' }
  if (state.key !== derivationKey(adapter) && (pricing || state.key !== derivationKey(adapter, getPricingContentKey('bundled')))) {
    return { reason: 'stale-derivation' }
  }
  const ranges = readRanges(db, provider)
  const blocks = (range: Coverage) => !(range.reason === 'unread' && (range.affectedFrom === today || from === today))
    && (!range.affectedThrough || range.affectedThrough >= from)
  if ((!state.complete && !ranges.length) || ranges.some(blocks)) {
    return { reason: 'archive-incomplete' }
  }
  return { version: state.key, today }
}

// Per period sums of settled sources, without their turn details, for the
// periods used last; an idle period is dropped.
type Sums = { version: string; settled: Map<number, string>; days?: StatusDay[]; merged?: StatusDay[]; summed?: StatusDay[] | null; parts?: Map<string, SessionPart[]>; idle?: ReturnType<typeof setTimeout> }
const SUMS_PERIODS = 12
const SUMS_IDLE_MS = 5 * 60_000
const sumsByPeriod = new Map<string, Sums>()
let sumsBuilt = 0
export function releaseDecodedTurns() {
  clearTimeout(decodedIdle)
  decodedBySource.clear()
}
function forgetSums(key: string) {
  clearTimeout(sumsByPeriod.get(key)?.idle)
  sumsByPeriod.delete(key)
}
export function releaseArchiveSums() {
  for (const key of [...sumsByPeriod.keys()]) forgetSums(key)
  releaseDecodedTurns()
  releaseSettledSlices()
  sourceIndex = undefined
  toolIndex = undefined
}
/// How often settled sums were started over, for tests of what a step recomputes.
export const settledSumsBuilt = () => sumsBuilt
/// What the process keeps between reads, for tests of its memory.
export function archiveMemory() {
  return {
    periods: sumsByPeriod.size,
    detailRows: [...sumsByPeriod.values()].filter(sums => 'turns' in sums).length,
    inventories: [...sourceIndex?.sources.values() ?? []].filter(source => source.metadata?.file?.mcpInventory?.length).length,
    decodedSources: decodedBySource.size,
    tools: toolIndex?.held.size ?? 0,
  }
}

function settledSums(version: string, settled: Map<number, string>, from: string, to: string): Sums {
  const key = `${from}\u0000${to}`
  const held = sumsByPeriod.get(key)
  const valid = held && held.version === version && held.settled.size === settled.size
    && [...settled].every(([id, source]) => held.settled.get(id) === source)
  forgetSums(key)
  const sums: Sums = valid ? held : { version, settled }
  if (!valid) sumsBuilt++
  while (sumsByPeriod.size >= SUMS_PERIODS) forgetSums(sumsByPeriod.keys().next().value!)
  sumsByPeriod.set(key, sums)
  sums.idle = setTimeout(() => { if (sumsByPeriod.get(key) === sums) sumsByPeriod.delete(key) }, SUMS_IDLE_MS)
  sums.idle.unref?.()
  return sums
}

type StoredSource = { id: number; cursor?: Cursor; metadata?: SourceStatus; inventory?: boolean; recent: boolean; key: string; day: string }
const archiveChange = archiveChangeNumber()
let sourceIndex: { change: number; sources: Map<string, StoredSource>; prefixes: LivePrefixes } | undefined
// A tool's stored entries, decoded once per archive change and tool settings.
let toolIndex: { change: number; held: Map<string, SessionCache | { reason: string }> } | undefined

function toolCache(db: DatabaseSync, provider: string, change?: number): SessionCache | { reason: string } {
  if (change === undefined) return storedToolCache(db, provider)
  if (toolIndex?.change !== change) toolIndex = { change, held: new Map() }
  const key = `${provider}\u0000${computeEnvFingerprint(provider)}`
  let held = toolIndex.held.get(key)
  if (!held) toolIndex.held.set(key, held = storedToolCache(db, provider))
  if ('reason' in held) return held
  // A read files the sources it reparses into its section; the held one stays as stored.
  const section = held.providers[provider]!
  return { ...held, providers: { [provider]: { ...section, files: { ...section.files } } } }
}

function storedSources(db: DatabaseSync, today: string, change?: number) {
  if (sourceIndex && sourceIndex.change === change) return sourceIndex
  const sources = new Map<string, StoredSource>()
  const previous = sourceIndex?.sources
  const metadata = db.prepare('SELECT metadata FROM status_sources WHERE source_id=$id')
  // A source keeps its parsed metadata until its cursor or stored metadata changes.
  for (const row of rows(db.prepare(`SELECT id, path, cursor, octet_length(metadata) AS size FROM sources
    LEFT JOIN status_sources ON source_id=id WHERE provider='claude'`))) {
    const path = String(row.path)
    // The path too: another archive can hold the same id and cursor for another log, as when Linux gives a new log a deleted one's inode.
    const key = `${row.id}\u0000${path}\u0000${row.cursor}\u0000${row.size}`
    const held = previous?.get(path)
    if (held?.key === key && held.day === today) {
      sources.set(path, held)
      continue
    }
    const cursor = parseCursor(String(row.cursor))
    const text = row.size === null ? undefined : metadata.get({ id: row.id })?.metadata
    const parsed: SourceStatus | undefined = text ? JSON.parse(String(text)) : undefined
    // Tool inventories are large and only a few reads use them; they load from the archive on use.
    const inventory = !!parsed?.file.mcpInventory?.length
    if (parsed) delete (parsed.file as Partial<SourceStatus['file']>).mcpInventory
    sources.set(path, {
      id: Number(row.id), cursor, metadata: parsed, inventory, key, day: today,
      recent: dateOf(cursor?.mtimeMs) === today || dateOf(cursor?.lastStoredAt) === today,
    })
  }
  const index = { change, sources, prefixes: new Map() }
  if (change !== undefined) sourceIndex = { ...index, change }
  return index
}

// A subagent's sidecar names its type once written; only a missing one is read again,
// and only after its folder changed, since writing the sidecar changes the folder.
const agentTypes = new Map<string, string>()
const missingSidecars = new Map<string, { folder: number; value: undefined }>()
async function agentType(path: string, folderTime: (folder: string) => number) {
  const known = agentTypes.get(path)
  if (known !== undefined) return known
  const folder = folderTime(dirname(path))
  const missing = missingSidecars.get(path)
  if (missing && missing.folder === folder) return missing.value
  const read = await readAgentType(path)
  if (read !== undefined) agentTypes.set(path, read)
  else if (!existsSync(path.replace(/\.jsonl$/, '.meta.json'))) missingSidecars.set(path, { folder, value: undefined })
  return read
}

export type StatOf = (path: string) => Pick<Stats, 'dev' | 'ino' | 'mtimeMs' | 'size'>

async function readFiles(db: DatabaseSync, paths: string[], pricing: boolean, change?: number, stat: StatOf = statSync, ready?: ArchiveAdapter, from = '', clamp?: () => void, committed = false) {
  const readiness = archiveReadiness(db, pricing, ready, from)
  if ('reason' in readiness) return readiness
  const { version, today } = readiness

  const stored = storedSources(db, today, change)
  const sources = new Map(stored.sources)
  const transcripts = new Map<string, TranscriptTail>()
  const projectTail = statusProjector(db)
  const archivedTool = db.prepare("SELECT 1 FROM tool_uses WHERE provider='claude' AND source_id=$id AND event_id=$tool LIMIT 1")
  const owner = db.prepare("SELECT source_id FROM calls WHERE provider='claude' AND group_id=$group AND counted=1 LIMIT 1")
  const inventoryOf = db.prepare("SELECT json_extract(metadata, '$.file.mcpInventory') AS inventory FROM status_sources WHERE source_id=$id")
  // Most sources list the same tools; each distinct list is parsed once per read.
  const inventories = new Map<string, string[]>()
  const inventory = (id: number): string[] => {
    const text = String(inventoryOf.get({ id })?.inventory ?? '[]')
    const list: string[] = inventories.get(text) ?? JSON.parse(text)
    inventories.set(text, list)
    return list
  }
  const active = new Map<number, Source>()
  const inputs = sourceFingerprint()
  const tails = new Map<string, FileFingerprint>()
  const recent = new Map<string, FileFingerprint>()
  const inactive = new Map<string, FileFingerprint>()
  const additions = new Map<number, { days: StatusDay[]; replaceFrom?: number }>()
  const seen = new Set<string>()
  const folders = new Map<string, number>()
  const folderTime = (folder: string) => {
    let time = folders.get(folder)
    if (time === undefined) {
      try { time = statSync(folder).mtimeMs } catch { time = NaN }
      folders.set(folder, time)
    }
    return time
  }
  // A PR-linked transcript the tool removed stays in the session path's cache, which
  // keeps serving it; here the stored copy answers for it.
  const listed = new Set(paths)
  const retained = [...stored.sources].filter(([path, source]) => !listed.has(path) && source.metadata?.file.prLinks?.length)
  const retainedIds = new Set(retained.map(([, source]) => source.id))
  let next = 0
  for (const path of paths) {
    const source = sources.get(path)
    sources.delete(path)
    const cursor = source?.cursor
    if (source && !cursor) return { reason: 'invalid-cursor' }
    let info: ReturnType<StatOf>
    if (committed) {
      // The writer's last commit: a log answers as its cursor says, and one not stored yet came after that commit.
      if (!cursor) continue
      const [dev = 0, ino = 0] = cursor.inode.split(':').map(Number)
      info = { dev, ino, mtimeMs: cursor.mtimeMs ?? 0, size: cursor.offset }
    } else {
      try { info = stat(path) } catch (error) {
        if (!unreadableSource(error)) throw error
        inputs.add(path, { dev: 0, ino: 0, mtimeMs: 0, size: -1 })
        continue
      }
    }
    inputs.add(path, info)
    const { dev, ino, mtimeMs, size } = info
    // A log the notebook has not read yet, last written before the first day the read needs, holds none of
    // those days: the old way skips it the same way.
    if (!source && from && dateOf(mtimeMs)! < from) continue
    if (size > MAX_STREAM_SESSION_FILE_BYTES) return { reason: 'oversized-source' }
    if (!committed && cursor && (cursor.inode !== `${dev}:${ino}` || size < cursor.size || cursor.offset > cursor.size
      || (size === cursor.size && mtimeMs !== cursor.mtimeMs))) return { reason: 'source-changed' }
    const offset = cursor?.offset ?? 0
    // The parser adds links and child agents to session metadata in place.
    const meta = size > offset ? structuredClone(source?.metadata) : source?.metadata
    if (source && !meta) return { reason: 'source-without-status' }
    if (meta && size > offset) meta.file.mcpInventory = source?.inventory ? inventory(source.id) : []
    if (meta?.owners?.some(owner => !active.has(owner) && !retainedIds.has(owner))) return { reason: 'resumed-owner' }
    const id = source?.id ?? --next
    const fingerprint = { dev, ino, mtimeMs, sizeBytes: size }
    if (size > offset) tails.set(path, fingerprint)
    else if (source?.recent) recent.set(path, fingerprint)
    else inactive.set(path, fingerprint)
    if (size > offset || source?.recent) transcripts.set(path, { offset, size, added: [], prefixes: stored.prefixes })
    const file: File = {
      lastCompleteLineOffset: size, mcpInventory: [], ...meta?.file, fingerprint, turns: [],
      agentType: path.includes('subagents') ? await agentType(path, folderTime) : undefined,
    }
    if (source?.inventory && size <= offset) {
      let loaded: string[] | undefined
      Object.defineProperty(file, 'mcpInventory', {
        enumerable: true, configurable: true,
        get: () => loaded ??= inventory(source.id), set: (value: string[]) => { loaded = value },
      })
    }
    const closed = meta?.closed ?? 0
    const carry: ClaudeCarry = { spawnPrSets: meta?.spawnPrSets, everHadBranch: !!meta?.after?.branch }
    const live: Source = { path, file, closed, carry }
    if (size > offset) {
      const input = new StatusInputs(meta?.file)
      const tracker = { lastCompleteLineOffset: offset }
      const transcript = transcripts.get(path)!
      try { accessSync(path, constants.R_OK) } catch (error) {
        // The session path records a file it cannot open as failed and serves nothing from it.
        if (!unreadableSource(error)) throw error
        tails.delete(path)
        transcripts.delete(path)
        continue
      }
      const tail = await parseClaudeEntries(path, tracker, offset, {
        sessionMeta: input.sessionMeta, toolResultMeta: input.toolResultMeta,
        onLine: line => addLiveLine(transcript, line, tracker.lastCompleteLineOffset),
        // The log as it was at the stat: a session still writing adds lines the next read takes.
        endByteOffset: size,
      }, false)
      // A last line still being written counts as the old way counts it: only once it parses. With nothing else
      // after the cursor, the log answers as stored; a later read takes the line once it is whole.
      if (!tail) {
        if (tracker.lastCompleteLineOffset !== offset) return { reason: 'partial-tail' }
        if (meta?.hasEntries) active.set(id, live)
        continue
      }
      // Some record kinds carry no timestamp and never start, end or price a turn. A
      // record stamped on an earlier day (a reply begun before midnight) is placed on
      // that day like any other; one that should carry a date and does not is not.
      const dated = (entry: JournalEntry) => entry.timestamp !== undefined || affectsTurn(entry)
      if (tail.some(entry => dated(entry) && !dateOf(entry.timestamp))) return { reason: 'undated-tail' }
      const after = statSync(path)
      // Appended since the stat is fine, the read stopped at it; a log replaced or cut short is not.
      if (after.dev !== dev || after.ino !== ino || after.size < size) {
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
      const projected = projectTail(id, tracker.lastCompleteLineOffset, meta, input, groups, tools, seen)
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

  for (const [path, { id, cursor, metadata: meta, inventory: listsTools }] of retained) {
    if (!cursor) return { reason: 'invalid-cursor' }
    if (meta!.owners?.some(owner => !active.has(owner))) return { reason: 'resumed-owner' }
    const [dev = 0, ino = 0] = cursor.inode.split(':').map(Number)
    const file: File = {
      ...meta!.file, mcpInventory: [], turns: [],
      fingerprint: { dev, ino, mtimeMs: cursor.mtimeMs ?? 0, sizeBytes: cursor.size },
    }
    if (listsTools) {
      let loaded: string[] | undefined
      Object.defineProperty(file, 'mcpInventory', {
        enumerable: true, configurable: true,
        get: () => loaded ??= inventory(id), set: (value: string[]) => { loaded = value },
      })
    }
    if (meta!.hasEntries) active.set(id, { path, file, closed: meta!.closed ?? 0, carry: { spawnPrSets: meta!.spawnPrSets, everHadBranch: !!meta!.after?.branch } })
  }
  const ids = new Set(active.keys())
  // Sources untouched today keep their stored facts, so their sums are kept per period.
  const settled = new Map<number, string>()
  for (const [id, { path }] of active) {
    const source = stored.sources.get(path)
    if (source && !source.recent && !additions.has(id)) settled.set(id, source.key)
  }
  const hot = new Set([...ids].filter(id => !settled.has(id)))
  const settledPaths = new Map([...settled].map(([id, key]) => [active.get(id)!.path, `${version}\u0000${key}`]))
  const keys = new Map<number, string>()
  for (const [id, { path }] of active) {
    const source = stored.sources.get(path)
    if (source) keys.set(id, `${version}\u0000${source.key}`)
  }
  const held = (from: string, to: string) => settledSums(version, settled, from, to)
  // A period that starts before the declared first day may lean on logs this read skipped: never a partial number.
  // The earliest day asked for is kept, so a caller that swallowed the throw still declines, and can widen to it.
  // With `clamp` (a labelled first paint) such a period is cut to the declared days instead.
  let needs: string | undefined
  const declared = (range?: DateRange): DateRange | undefined => {
    if (!from || (range && toDateString(range.start) >= from)) return range
    if (clamp) {
      clamp()
      const [year, month, day] = from.split('-').map(Number) as [number, number, number]
      return { start: new Date(year, month - 1, day), end: range?.end ?? new Date(9999, 11, 31) }
    }
    const asked = range ? toDateString(range.start) : ''
    if (needs === undefined || asked < needs) needs = asked
    throw new OutsideDeclaredDays()
  }
  const partsOf = (only: Set<number>, from: string, to: string, bySource: boolean) => {
    const parts = new Map<string, SessionPart[]>()
    const add = (id: number, part: SessionPart, date: string) => {
      const path = active.get(id)!.path
      parts.set(path, [...parts.get(path) ?? [], Array.isArray(part) ? part : { ...part, date }])
    }
    const select = db.prepare('SELECT date, source_id, first_turn, facts FROM status_sessions WHERE date BETWEEN $from AND $to ORDER BY date, source_id, first_turn')
    const one = db.prepare('SELECT date, source_id, first_turn, facts FROM status_sessions WHERE source_id=$id AND date BETWEEN $from AND $to ORDER BY date, first_turn')
    for (const row of bySource ? [...only].flatMap(id => [...rows(one, { id, from, to })]) : rows(select, { from, to })) {
      const id = Number(row.source_id)
      if (only.has(id) && Number(row.first_turn) < (additions.get(id)?.replaceFrom ?? Infinity)) add(id, JSON.parse(String(row.facts)), String(row.date))
    }
    for (const id of only) {
      for (const day of additions.get(id)?.days ?? []) if (day.session && day.date >= from && day.date <= to) add(id, day.session, day.date)
    }
    return parts
  }
  return {
    version, fingerprint: inputs.digest(), tails, recent, inactive, live: { inactive, transcripts },
    /// Removed transcripts answered from the stored copy, with the day their file last changed.
    retained: new Map(retained.filter(([, { id }]) => active.has(id)).map(([path, { cursor }]) => [path, dateOf(cursor!.mtimeMs) ?? today])),
    /// The stored key of a source no step touched today; undefined for hot sources.
    settledKey: (path: string) => settledPaths.get(path),
    /// Each active source's stored file facts and carry, by path.
    sources: () => new Map([...active.values()].map(source => [source.path, source])),
    details: (range?: DateRange, only?: Set<string>, keep?: Set<string>) => details(db, active, keys, declared(range), only, keep),
    sessions(range?: DateRange) {
      const { from, to } = bounds(declared(range))
      const sums = held(from, to)
      sums.parts ??= partsOf(new Set(settled.keys()), from, to, false)
      return new Map([...sums.parts, ...partsOf(hot, from, to, true)])
    },
    days(range?: DateRange) {
      const { from, to } = bounds(declared(range))
      const sums = held(from, to)
      const fresh = readStatusDays(db, hot, additions, from, to, true)
      if (sums.summed === undefined) sums.summed = summedStatusDays(db, new Set(settled.keys()), from, to) ?? null
      if (sums.summed) return overlayMergedDays(sums.summed, fresh, from, to)
      sums.days ??= readStatusDays(db, new Set(settled.keys()), new Map(), from, to)
      sums.merged ??= mergeStatusDays(sums.days, from, to)
      return overlayStatusDays(sums.merged, sums.days, fresh, from, to)
    },
    tool(provider: string) {
      const adapter = adapters.find(candidate => candidate.provider === provider)
      if (!adapter?.cachedFiles) return { reason: 'unsupported-provider' }
      if (!db.prepare('SELECT 1 FROM state WHERE provider = ?').get(provider)) return { reason: 'tool-not-built' }
      const ready = archiveReadiness(db, pricing, adapter)
      return 'reason' in ready ? ready : toolCache(db, provider, change)
    },
    /// The earliest day this read was asked for before its declared first day ('' for every day), if any.
    outside: () => needs,
    /// Whether the read declared `day`, so asking for it neither declines nor widens the read.
    declares: (day: string) => !from || day >= from,
    close: () => db.close(),
  }
}

/// The Claude logs on disk the notebook holds, and those with no turn: what the old way's session cache
/// counts as cached files and lists as `no-turns`.
export function archivedClaudeFiles(): { files: number; noTurn: string[] } {
  const path = archivePath()
  if (!existsSync(path)) return { files: 0, noTurn: [] }
  try {
    return readSnapshot(path, db => {
      const held = (db.prepare(`SELECT path, json_extract(metadata, '$.closed') AS closed, json_extract(metadata, '$.open') AS open
        FROM sources JOIN status_sources ON source_id=id WHERE provider='claude'`).all() as { path: string; closed: number | null; open: number | boolean | null }[])
        .filter(row => existsSync(row.path))
      return { files: held.length, noTurn: held.filter(row => !row.closed && !row.open).map(row => row.path) }
    }, 0)
  } catch {
    return { files: 0, noTurn: [] }
  }
}

/// `ready`: a read scoped to one tool answers on that tool's own step, with no Claude source in `paths`.
/// `from`: the first local day the read needs; '' needs every day.
/// `clamp`: periods asked for before `from` are cut to start there, and it is called each time (a labelled first paint).
/// `committed`: answer from the last commit alone (the notebook writer keeps it current); no log is stat'ed or read.
export async function openArchiveStatus(paths: string[], pricing = true, stat?: StatOf, ready?: ArchiveAdapter, from = '', clamp?: () => void, committed = false) {
  const path = archivePath()
  if (!existsSync(path)) return { reason: 'archive-missing' }
  let db: DatabaseSync | undefined
  try {
    const before = archiveChange()
    db = openSnapshot(path, 0)
    // A concurrent commit while pinning the snapshot makes its generation ambiguous.
    const result = await readFiles(db, paths, pricing, before === archiveChange() ? before : undefined, stat, ready, from, clamp, committed)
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
