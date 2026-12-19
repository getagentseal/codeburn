import { basename, dirname, sep } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { rows } from './database.js'
import {
  archiveSourceProjects, buildSessionSummary, buildSpawnPrSets, cachedTurnToClassified, claudePrompt, dedupeStreamingMessageIds, getMessageId, projectClaudeFile,
  type ClaudeCarry, type ToolResultMeta, type ClaudeFileParse, type TurnContinuation,
} from '../parser.js'
import type { CachedTurn } from '../session-cache.js'
import type { ClassifiedTurn, JournalEntry } from '../types.js'
import { compress, decompress } from './codec.js'
import { dateOf, parseCursor } from './coverage.js'
import { FILTER_VERSION } from './filter.js'
import { StatusInputs, turnText, type SignalledEntry, type StatusInputsData } from './projection.js'
import { POOL_SOURCES, StatusPool, statusWorkers } from './status-pool.js'
import type { MessageSignals } from '../classifier.js'
import type { FrameRow } from './schema.js'
import { buildStatusDays } from './status-days.js'
import { sessionParts } from './status-sessions.js'
import { dateKey } from '../day-aggregator.js'
import { dayWriter } from './status-facts.js'

export type SourceStatus = {
  file: Omit<ClaudeFileParse, 'turns'>
  closed: number
  open: boolean
  before?: ClaudeCarry
  after?: ClaudeCarry
  owners?: number[]
  spawnPrSets?: Record<string, string[]>
  hasEntries: boolean
}
export type Detail = { turn: CachedTurn; classified: ClassifiedTurn; carry: ClaudeCarry }

export function encode(value: unknown) {
  const text = JSON.stringify(value)
  return text.length < 2048 ? text : compress(Buffer.from(text))
}

export function decodeDetail<T = Detail>(data: string | Uint8Array): T {
  return JSON.parse(typeof data === 'string' ? data : decompress(data, data[0] === 31 ? 'gzip' : 'zstd').toString('utf8'))
}

export function classify(turns: CachedTurn[], branch?: string, entries: SignalledEntry[] = []) {
  const signals = new Map<string, MessageSignals>()
  for (const entry of entries) {
    const prompt = entry.classifierSignals && claudePrompt(entry)
    if (prompt) signals.set(turnText(prompt), entry.classifierSignals!)
  }
  const derived = new Map<CachedTurn, ClassifiedTurn>()
  for (const turn of turns) {
    branch = turn.gitBranch ?? branch
    derived.set(turn, cachedTurnToClassified(turn, branch, signals.get(turn.userMessage)))
  }
  return derived
}

export async function sourceDays(path: string, file: ClaudeFileParse, derived: Map<CachedTurn, ClassifiedTurn>, first: number, carry?: ClaudeCarry) {
  const dirs = dirname(path).split(sep)
  const project = dirs.lastIndexOf('projects')
  const dirName = dirs[project < 0 ? dirs.length - 1 : project + 1]!
  const days = buildStatusDays(await archiveSourceProjects(path, dirName, file, derived, carry), !!first)
  // The session path places each call by its folder, carried forward like the parser does.
  let cwd = carry?.cwd ?? file.workingDirectory
  const cwds = file.turns.map(turn => {
    const folders = new Set(turn.calls.map(call => (cwd = call.cwd ?? cwd)))
    return folders.size > 1 ? null : [...folders][0]
  })
  const sessionId = basename(path, '.jsonl')
  const parts = sessionParts(file.turns.map(turn => derived.get(turn)!), cwds, first, dateKey,
    turns => buildSessionSummary(sessionId, '', turns))
  for (const day of days) {
    const part = parts.get(day.date)
    if (part) day.session = part
  }
  return days
}

type Resume = { entries: JournalEntry[]; results: [string, ToolResultMeta][] }

function toolIds(entries: JournalEntry[]) {
  const ids = new Set<string>()
  for (const entry of entries) {
    const content = entry.message?.content
    if (!Array.isArray(content)) continue
    for (const block of content) if (block.type === 'tool_use' && typeof block.id === 'string') ids.add(block.id)
  }
  return ids
}

export function affectsTurn(entry: JournalEntry) {
  return entry.type === 'assistant' || entry.type === 'pr-link' || !!claudePrompt(entry)
}

// A streamed message or a late tool result can change how the parser interprets
// earlier blocks. Keep only the compact inputs of the unfinished exchange.
function openInputs(entries: JournalEntry[], results: Map<string, ToolResultMeta>) {
  let start = entries.length - 1
  while (start > 0 && !claudePrompt(entries[start]!)) start--
  const tail = entries.slice(start).filter(affectsTurn)
  const ids = new Set(tail.map(getMessageId))
  const earlier: JournalEntry[] = []
  for (let i = 0; i < start; i++) {
    const id = getMessageId(entries[i]!)
    if (id && ids.has(id)) earlier.push(entries[i]!)
  }
  const resume: Resume = { entries: earlier.length ? dedupeStreamingMessageIds(earlier.concat(tail)) : tail, results: [] }
  for (const id of toolIds(resume.entries)) if (results.has(id)) resume.results.push([id, results.get(id)!])
  return encode(resume)
}

export function statusProjector(db: DatabaseSync) {
  const resume = db.prepare('SELECT resume FROM status_sources WHERE source_id=$id')
  const unowned = db.prepare(`SELECT DISTINCT copy.group_id, owner.source_id FROM calls copy JOIN calls owner
    ON owner.provider=copy.provider AND owner.group_id=copy.group_id AND owner.counted=1
    WHERE copy.source_id=$id AND copy.counted=0`)
  return (id: number, offset: number, previous: SourceStatus | undefined, input: StatusInputs,
    groups: string[], tools: string[], seen = new Set<string>()) => {
    let entries = input.entries
    let first = previous?.closed ?? 0
    let carry = previous?.after
    let metadataOnly = false
    if (previous) {
      const leading = entries.find(affectsTurn)
      if (!groups.length && !tools.length && (!leading || claudePrompt(leading))) {
        metadataOnly = !leading
        if (previous.open) first++
      } else {
        const prior = decodeDetail<Resume>(resume.get({ id })!.resume as string | Uint8Array)
        if (groups.length) {
          const ids = new Set(prior.entries.map(getMessageId))
          if (groups.some(group => !ids.has(group))) return { reason: 'streaming-conflict' }
        }
        if (tools.length) {
          const uses = toolIds(prior.entries)
          if (tools.some(tool => !uses.has(tool))) return { reason: 'tool-result-tail' }
        }
        entries = prior.entries.concat(entries)
        for (const [tool, value] of prior.results) if (!input.toolResultMeta.has(tool)) input.toolResultMeta.set(tool, value)
        if (previous.open) carry = previous.before
      }
    }
    const copies = previous && !previous.owners ? [] : unowned.all({ id })
    for (const copy of copies) seen.add(String(copy.group_id))
    const continuation: TurnContinuation = {}
    const parsed = projectClaudeFile(seen, offset, entries, input.toolResultMeta, input.sessionMeta, continuation)
    const { turns, ...file } = parsed
    if (previous) {
      if (!previous.file.workingDirectory && file.workingDirectory && first) return { reason: 'project-changed' }
      file.workingDirectory = previous.file.workingDirectory ?? file.workingDirectory
      file.mcpInventory = [...new Set([...previous.file.mcpInventory, ...file.mcpInventory])].sort()
    }
    return { first, carry, entries, file, turns, continuation, copies, metadataOnly }
  }
}

/** A stored frame's status projection and where its lines are. */
export type StatusFrame = Pick<FrameRow, 'compression' | 'file_offset' | 'file_bytes'> & {
  status: string | Uint8Array | null
  start: number
  end: number
  filter_version: number
}

/**
 * The inputs of a source's status from its frames after `start`: undefined when a frame is from another filter, out of
 * order or without a projection, when a record asks for the log again, or when the frames stop short of `offset`.
 */
export function statusInputs(previous: SourceStatus['file'] | undefined, frames: Iterable<StatusFrame>, start: number, offset: number,
  frameLines: (frame: Pick<FrameRow, 'compression' | 'file_offset' | 'file_bytes'>) => string[]) {
  const input = new StatusInputs(previous)
  let position = start
  for (const frame of frames) {
    if (frame.filter_version !== FILTER_VERSION || frame.start !== position || frame.status === null) return
    if (!input.append(frame.status, frame.compression, () => frameLines(frame))) return
    position = Number(frame.end)
  }
  if (position !== offset) return
  return input
}

export const changedStatusSql = `SELECT id, path, cursor FROM sources WHERE provider='claude' AND (id IN (SELECT id FROM written_sources)
  OR id IN (SELECT id FROM changed_owners) OR id NOT IN (SELECT +source_id FROM status_sources))`

export async function deriveStatus(db: DatabaseSync, counts: Record<string, number>, fresh: boolean,
  frameLines: (frame: Pick<FrameRow, 'compression' | 'file_offset' | 'file_bytes'>) => string[], frameFile?: { path: string; generation: number }) {
  const frames = db.prepare(`SELECT status, compression, start, end, filter_version, file_offset, file_bytes FROM frames
    WHERE source_id=$id AND superseded=0 AND start >= $start ORDER BY start`)
  const projectTail = statusProjector(db)
  const replaced = !fresh && db.prepare('SELECT group_id FROM replaced_groups WHERE source_id=$id')
  const oldTool = !fresh && db.prepare(`SELECT 1 FROM tool_uses INDEXED BY tool_uses_events
    WHERE provider='claude' AND event_id=$tool AND source_id=$id AND frame_id <= (SELECT last FROM prior_frames) LIMIT 1`)
  const checkpoint = !fresh && db.prepare(`SELECT metadata FROM status_sources WHERE source_id=$id
    AND source_id NOT IN (SELECT id FROM changed_owners)`)
  const save = db.prepare(`INSERT OR REPLACE INTO status_sources (source_id, metadata, resume)
    VALUES ($id, $metadata, $resume)`)
  const updateMeta = db.prepare('UPDATE status_sources SET metadata=$metadata WHERE source_id=$id')
  const detail = db.prepare(`INSERT INTO status_turns (source_id, first_day, last_day, ordinal, data)
    VALUES ($id, $first, $last, $ordinal, $data)`)
  const writeDays = dayWriter(db, 'claude')
  const clearDays = db.prepare('DELETE FROM status_days WHERE source_id=$id AND first_turn >= $first')
  const clearTurns = db.prepare('DELETE FROM status_turns WHERE source_id=$id AND ordinal >= $first')
  const clearSessions = db.prepare('DELETE FROM status_sessions WHERE source_id=$id AND first_turn >= $first')

  const frameRows = (id: number, start: number) => rows(frames, { id, start }) as unknown as Iterable<StatusFrame>

  // `gathered`: the inputs a worker read from the same frames; null when it found none, undefined when not asked.
  function project(id: number, offset: number, previous?: SourceStatus, gathered?: StatusInputs | null) {
    const start = previous?.file.lastCompleteLineOffset ?? 0
    const input = gathered !== undefined ? gathered : statusInputs(previous?.file, frameRows(id, start), start, offset, frameLines)
    if (!input) return
    const groups = previous && replaced ? replaced.all({ id }).map(row => String(row.group_id)) : []
    const tools = previous && oldTool ? [...input.toolResultMeta.keys()].filter(tool => oldTool.get({ id, tool })) : []
    const projected = projectTail(id, offset, previous, input, groups, tools)
    if ('reason' in projected) return project(id, offset)
    const { first, carry, entries, file, turns, continuation, copies } = projected
    if (previous && projected.metadataOnly) {
      const metadata = { ...previous, file, hasEntries: previous.hasEntries || !!entries.length }
      return { metadata, turns, first, carry, entries, resume: null }
    }
    const open = !!continuation.current?.assistantCalls.length
    const closed = first + turns.length - Number(open)
    const metadata: SourceStatus = {
      file, closed, open, hasEntries: !!previous?.hasEntries || !!entries.length,
    }
    if (copies.length) metadata.owners = [...new Set(copies.map(row => Number(row.source_id)))]
    if (turns.some(turn => turn.spawnToolUseIds?.length)) {
      metadata.spawnPrSets = { ...previous?.spawnPrSets, ...buildSpawnPrSets([{ prRefs: carry?.prRefs }, ...turns]) }
    } else metadata.spawnPrSets = previous?.spawnPrSets
    return { metadata, turns, first, carry, entries, resume: openInputs(entries, input.toolResultMeta) }
  }

  const work: { row: Record<string, unknown>; id: number; offset: number; previous?: SourceStatus }[] = []
  for (const row of db.prepare(fresh ? `SELECT id, path, cursor FROM sources WHERE provider='claude'` : changedStatusSql).all()) {
    const id = Number(row.id)
    const stored = checkpoint && checkpoint.get({ id })
    const previous: SourceStatus | undefined = stored && stored.metadata ? JSON.parse(String(stored.metadata)) : undefined
    const offset = parseCursor(String(row.cursor))?.offset ?? -1
    if (stored && (!previous || previous.file.lastCompleteLineOffset === offset)) continue
    work.push({ row, id, offset, previous })
  }
  // Reading frames back into status inputs is most of the work; with many sources, workers do it ahead of this loop.
  const pool = frameFile && work.length >= POOL_SOURCES && statusWorkers() ? new StatusPool(frameFile.path, frameFile.generation) : undefined
  const ahead: Promise<StatusInputsData | null | Error>[] = []
  const ask = (index: number) => {
    const item = work[index]
    if (!pool || !item) return
    const start = item.previous?.file.lastCompleteLineOffset ?? 0
    ahead[index] = pool.inputs({ previous: item.previous?.file, frames: [...frameRows(item.id, start)], start, offset: item.offset })
  }
  try {
    for (let index = 0; index < Math.min(work.length, pool?.depth ?? 0); index++) ask(index)
    for (const [at, { row, id, offset, previous }] of work.entries()) {
      ask(at + (pool?.depth ?? 0))
      const reply = pool ? await ahead[at] : undefined
      delete ahead[at]
      // A worker that failed leaves the source to this thread, which reads the frames itself.
      const gathered = reply === undefined || reply instanceof Error ? undefined : reply && StatusInputs.restore(previous?.file, reply)
      const result = project(id, offset, previous, gathered)
      counts.status_sources++
      if (result && result.resume === null) {
        updateMeta.run({ id, metadata: JSON.stringify(result.metadata) })
        continue
      }
      const first = result?.first ?? 0
      clearDays.run({ id, first })
      clearTurns.run({ id, first })
      clearSessions.run({ id, first })
      if (!result) {
        save.run({ id, metadata: null, resume: null })
        continue
      }
      const { metadata, turns } = result
      const { file, closed } = metadata
      const carry = { ...result.carry }
      const derived = classify(turns, carry.branch, result.entries)
      for (const [index, turn] of turns.entries()) {
        const ordinal = first + index
        const classified = derived.get(turn)!
        const dates = turn.calls.map(call => dateOf(call.timestamp) ?? dateOf(turn.timestamp) ?? '').sort()
        const data = encode({ turn, classified, carry })
        detail.run({ id, ordinal, first: dates[0]!, last: dates.at(-1)!, data })
        counts.status_turns++
        if (ordinal === closed) metadata.before = { ...carry }
        carry.branch = classified.gitBranch
        if (turn.prRefs?.length) carry.prRefs = turn.prRefs
        for (const call of turn.calls) if (call.cwd) carry.cwd = call.cwd
      }
      metadata.after = carry
      for (const open of [false, true]) {
        const subset = open ? turns.slice(closed - first) : turns.slice(0, closed - first)
        if (!subset.length) continue
        const start = open ? closed : first
        const days = await sourceDays(String(row.path), { ...file, turns: subset }, derived, start, open ? metadata.before : result.carry)
        counts.status_days += writeDays(id, start, days)
      }
      save.run({ id, metadata: JSON.stringify(metadata), resume: result.resume })
    }
  } finally {
    await pool?.close()
  }
}
