import { dirname, sep } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import {
  archiveSourceProjects, buildSpawnPrSets, cachedTurnToClassified, projectClaudeFile, type ClaudeCarry, type ClaudeFileParse, type TurnContinuation,
} from '../parser.js'
import type { CachedTurn } from '../session-cache.js'
import type { ClassifiedTurn, ParsedTurn } from '../types.js'
import { compress, decompress } from './codec.js'
import { dateOf, parseCursor } from './coverage.js'
import { FILTER_VERSION } from './filter.js'
import { StatusInputs } from './projection.js'
import type { FrameInput } from './schema.js'
import { buildStatusDays } from './status-days.js'
import { dayWriter } from './status-facts.js'

export type SourceStatus = {
  file: Omit<ClaudeFileParse, 'turns'>
  closed: number
  open: boolean
  pending?: ParsedTurn
  before?: ClaudeCarry
  after?: ClaudeCarry
  owners?: number[]
  spawnPrSets?: Record<string, string[]>
  hasEntries: boolean
}
export type Detail = { turn: CachedTurn; classified: ClassifiedTurn; carry: ClaudeCarry }

export function decodeDetail(data: string | Uint8Array): Detail {
  return JSON.parse(typeof data === 'string' ? data : decompress(data, data[0] === 31 ? 'gzip' : 'zstd').toString('utf8'))
}

export function classify(turns: CachedTurn[], branch?: string) {
  const derived = new Map<CachedTurn, ClassifiedTurn>()
  for (const turn of turns) {
    branch = turn.gitBranch ?? branch
    derived.set(turn, cachedTurnToClassified(turn, branch))
  }
  return derived
}

export async function sourceDays(path: string, file: ClaudeFileParse, derived: Map<CachedTurn, ClassifiedTurn>, continuation: boolean, carry?: ClaudeCarry) {
  const dirs = dirname(path).split(sep)
  const project = dirs.lastIndexOf('projects')
  const dirName = dirs[project < 0 ? dirs.length - 1 : project + 1]!
  return buildStatusDays(await archiveSourceProjects(path, dirName, file, derived, carry), continuation)
}

export async function deriveStatus(db: DatabaseSync, counts: Record<string, number>, fresh: boolean) {
  const frames = db.prepare(`SELECT status, compression, start, end, filter_version FROM frames
    WHERE source_id=$id AND superseded=0 ORDER BY start`)
  const unowned = db.prepare(`SELECT DISTINCT copy.group_id, owner.source_id FROM calls copy JOIN calls owner
    ON owner.provider=copy.provider AND owner.group_id=copy.group_id AND owner.counted=1
    WHERE copy.source_id=$id AND copy.counted=0`)
  const save = db.prepare('INSERT OR REPLACE INTO status_sources (source_id, metadata) VALUES ($id, $metadata)')
  const detail = db.prepare(`INSERT INTO status_turns (source_id, first_day, last_day, ordinal, data)
    VALUES ($id, $first, $last, $ordinal, $data)`)
  const writeDays = dayWriter(db)
  const clearDays = db.prepare('DELETE FROM status_days WHERE source_id=$id')
  const clearTurns = db.prepare('DELETE FROM status_turns WHERE source_id=$id')
  function project(id: number, offset: number) {
    const input = new StatusInputs()
    let position = 0
    for (const frame of frames.iterate({ id })) {
      if (frame.filter_version !== FILTER_VERSION || frame.start !== position || frame.status === null) return
      if (!input.append(frame.status as string | Uint8Array, frame.compression as FrameInput['compression'])) return
      position = Number(frame.end)
    }
    if (position !== offset) return
    const copies = unowned.all({ id })
    const seen = new Set(copies.map(row => String(row.group_id)))
    const continuation: TurnContinuation = {}
    const parsed = projectClaudeFile(seen, offset, input.entries, input.toolResultMeta, input.sessionMeta, continuation)
    const { turns, ...file } = parsed
    const open = !!continuation.current?.assistantCalls.length
    const closed = turns.length - Number(open)
    const metadata: SourceStatus = {
      file, closed, open, pending: open ? undefined : continuation.current, hasEntries: !!input.entries.length,
    }
    if (copies.length) metadata.owners = [...new Set(copies.map(row => Number(row.source_id)))]
    if (file.prLinks?.length && turns.some(turn => turn.spawnToolUseIds?.length)) metadata.spawnPrSets = buildSpawnPrSets(turns)
    return { metadata, turns }
  }

  const changed = fresh ? '' : `AND (id IN (SELECT id FROM written_sources)
    OR id IN (SELECT id FROM changed_owners) OR id NOT IN (SELECT source_id FROM status_sources))`
  for (const row of db.prepare(`SELECT id, path, cursor FROM sources WHERE provider='claude' ${changed}`).all()) {
    const id = Number(row.id)
    clearDays.run({ id })
    clearTurns.run({ id })
    const result = project(id, parseCursor(String(row.cursor))?.offset ?? -1)
    counts.status_sources++
    if (!result) {
      save.run({ id, metadata: null })
      continue
    }
    const { metadata, turns } = result
    const { file, closed } = metadata
    const derived = classify(turns)
    const carry: ClaudeCarry = {}
    for (const [ordinal, turn] of turns.entries()) {
      const classified = derived.get(turn)!
      const dates = turn.calls.map(call => dateOf(call.timestamp) ?? dateOf(turn.timestamp) ?? '').sort()
      const text = JSON.stringify({ turn, classified, carry })
      const data = text.length < 2048 ? text : compress(Buffer.from(text))
      detail.run({ id, ordinal, first: dates[0]!, last: dates.at(-1)!, data })
      counts.status_turns++
      if (ordinal === closed) metadata.before = { ...carry }
      carry.branch = classified.gitBranch
      if (turn.prRefs?.length) carry.prRefs = turn.prRefs
      for (const call of turn.calls) if (call.cwd) carry.cwd = call.cwd
    }
    metadata.after = carry
    for (const open of [0, 1]) {
      const subset = open ? turns.slice(closed) : turns.slice(0, closed)
      if (!subset.length) continue
      const days = await sourceDays(String(row.path), { ...file, turns: subset }, derived, !!open && !!closed, open ? metadata.before : undefined)
      counts.status_days += writeDays(id, open ? closed : 0, days)
    }
    save.run({ id, metadata: JSON.stringify(metadata) })
  }
}
