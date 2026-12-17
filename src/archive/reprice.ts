import type { DatabaseSync } from 'node:sqlite'
import { cachedCallToApiCall } from '../parser.js'
import type { Speed } from '../types.js'
import { rows } from './database.js'
import type { FrameRow } from './schema.js'
import { translateLine } from './translate.js'

type StoredCall = {
  id: number
  provider: string
  event_id: string | null
  timestamp: string | null
  model: string
  input_tokens: number | null
  output_tokens: number | null
  cache_read_tokens: number | null
  cache_write_tokens: number | null
  cache_write_1h: number | null
  web_search_requests: number | null
  speed: string | null
  cost: number
  frame_id: number
  position: number
}

export type ReadFrame = (frame: FrameRow) => string[]

const columns = `rowid AS id, provider, event_id, timestamp, model, input_tokens, output_tokens, cache_read_tokens,
  cache_write_tokens, cache_write_1h, web_search_requests, speed, cost, frame_id, position`

/** The calls a step wrote or changed, for checking only those. */
export const writtenCalls = 'AND rowid IN (SELECT id FROM temp.priced_calls)'

export function pricedSql(only = '') {
  // A step's few calls are found by row id; an index on the provider would scan every call.
  const where = `${only ? '+' : ''}provider=$provider ${only}`
  return {
    calls: `SELECT ${columns} FROM calls WHERE ${where}`,
    shared: `SELECT ${columns} FROM calls WHERE ${where} AND (source_id, frame_id, position) IN (
      SELECT source_id, frame_id, position FROM calls WHERE ${where} GROUP BY 1, 2, 3 HAVING count(*) > 1)
    ORDER BY frame_id, position, rowid`,
  }
}

/**
 * A call's cost at the current prices, from the fields its row stores, through the same
 * pricing path the translator used. Output is stored already billable, so it carries no
 * separate reasoning count.
 */
export function storedCallCost(call: Omit<StoredCall, 'id' | 'cost' | 'frame_id' | 'position'>): number {
  return cachedCallToApiCall({
    provider: call.provider,
    model: call.model,
    usage: {
      inputTokens: call.input_tokens ?? 0,
      outputTokens: call.output_tokens ?? 0,
      cacheCreationInputTokens: call.cache_write_tokens ?? 0,
      cacheReadInputTokens: call.cache_read_tokens ?? 0,
      cachedInputTokens: 0,
      reasoningTokens: 0,
      webSearchRequests: call.web_search_requests ?? 0,
      cacheCreationOneHourTokens: call.cache_write_1h ?? 0,
    },
    speed: (call.speed ?? 'standard') as Speed,
    timestamp: call.timestamp ?? '',
    tools: [],
    bashCommands: [],
    skills: [],
    subagentTypes: [],
    deduplicationKey: call.event_id ?? '',
  }).costUSD
}

/**
 * Advisor iterations share their message's line, and the row's speed, one-hour cache
 * writes and web searches are the message's, not the iteration's. Their cost comes from
 * the stored line instead. The first row keeps its columns when the line was an output
 * estimate, which later lines of the same message re-price.
 */
function sharedLineCosts(db: DatabaseSync, provider: string, read: ReadFrame, only = '') {
  const costs = new Map<number, number>()
  const frame = db.prepare('SELECT * FROM frames WHERE id=$id')
  let lines: { id: number; text: string[] } | undefined
  let group: StoredCall[] = []
  const flush = () => {
    if (!group.length) return
    const { frame_id, position } = group[0]!
    if (lines?.id !== frame_id) lines = { id: frame_id, text: read(frame.get({ id: frame_id }) as unknown as FrameRow) }
    let translated: ReturnType<typeof translateLine> | undefined
    try { translated = translateLine(JSON.parse(lines.text[position] ?? 'null')) } catch {}
    const calls = translated?.calls ?? []
    for (const [index, row] of group.entries()) {
      // A line that no longer translates to these rows cannot be priced; NaN never equals a stored cost.
      costs.set(row.id, calls.length !== group.length ? NaN
        : index === 0 && translated!.estimate ? storedCallCost(row) : calls[index]!.cost ?? NaN)
    }
    group = []
  }
  for (const row of rows(db.prepare(pricedSql(only).shared), { provider }) as unknown as Iterable<StoredCall>) {
    if (group.length && (group[0]!.frame_id !== row.frame_id || group[0]!.position !== row.position)) flush()
    group.push(row)
  }
  flush()
  return costs
}

function* priced(db: DatabaseSync, provider: string, read: ReadFrame, only = '') {
  const shared = sharedLineCosts(db, provider, read, only)
  for (const row of rows(db.prepare(pricedSql(only).calls), { provider }) as unknown as Iterable<StoredCall>) {
    yield { row, cost: shared.get(row.id) ?? storedCallCost(row) }
  }
}

/**
 * Counts the calls whose stored cost the archive does not give back at the prices it was
 * written with. One such call means a price change needs a full derivation.
 */
export function unpriceableCalls(db: DatabaseSync, provider: string, read: ReadFrame, only?: string): number {
  let count = 0
  for (const { row, cost } of priced(db, provider, read, only)) if (cost !== row.cost) count++
  return count
}

/**
 * Writes each call's cost at the current prices. Returns how many calls could not be
 * priced; those keep their cost, and the caller must not mark the archive repriced.
 */
export function repriceCalls(db: DatabaseSync, provider: string, read: ReadFrame): number {
  const update = db.prepare('UPDATE calls SET cost=$cost WHERE rowid=$id')
  const changes: [number, number][] = []
  let failed = 0
  for (const { row, cost } of priced(db, provider, read)) {
    if (Number.isNaN(cost)) failed++
    else if (cost !== row.cost) changes.push([row.id, cost])
  }
  for (const [id, cost] of changes) update.run({ id, cost })
  return failed
}
