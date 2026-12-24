// history.timeline of the status payload, read from the stored sums and, for eight days or less, from the calls of those days.
// Undefined always means: use the existing reader.
import type { DatabaseSync } from 'node:sqlite'
import { buildGranularHistory, granularBucketMinutes, type GranularHistory } from '../../granular-history.js'
import type { ParsedApiCall } from '../../types.js'
import { all, close, foldersMove, openScope, type FastRequest, type Scope } from './models.js'
import { partFinder, readParts, thinCall, thinProjects, thinSession, type Part } from './parts.js'

/** Calls of one turn or part of a log, one model and one stretch of time. */
type Row = { session: number; ordinal: number; model: number; cost: number; input: number; output: number; at: number; last: number; call: number; day?: number }

const QUARTER_MS = 15 * 60_000
const ONE_DAY = 24 * 60

const byDay = (q: Scope): Row[] => all(q, `SELECT d.session_id session, min(d.first_ordinal) ordinal, d.model_id model, sum(d.cost_usd) cost, sum(d.input_tokens) input,
    sum(d.output_tokens) output, min(d.first_ts) at, max(d.last_ts) last, min(d.first_call_id) call, d.day
  FROM session_day d WHERE ${q.within('d')} GROUP BY d.session_id, d.record, d.project_id, d.model_id, d.day`)

/** Every bucket shorter than a day is made of whole quarter hours. */
const byQuarter = (q: Scope): Row[] => all(q, `WITH quarters AS MATERIALIZED (
    SELECT c.turn_id turn, c.model_id model, sum(c.cost_usd) cost, sum(c.input_tokens) input, sum(c.output_tokens) output, min(c.ts) at, max(c.ts) last, min(c.id) call
    FROM calls c INDEXED BY calls_day WHERE c.counted = 1 AND ${q.within('c')} GROUP BY c.turn_id, c.model_id, c.ts / ${QUARTER_MS})
  SELECT t.session_id session, t.ordinal, x.model, x.cost, x.input, x.output, x.at, x.last, x.call FROM quarters x CROSS JOIN turns t ON t.id = x.turn`)

/** Puts the rows of one part in the order of their first calls. Calls that are written again, after a new price or when their turn goes on, get higher
 * numbers than those of later turns. So the lowest number of a day says nothing, only the one inside the first turn does. */
function callOrder(q: Scope): (rows: Row[]) => void {
  const firsts = q.db.prepare(`SELECT c.model_id model, c.day, min(c.id) call FROM turns t CROSS JOIN calls c INDEXED BY calls_turn ON c.turn_id = t.id
    WHERE t.session_id = ? AND t.ordinal = ? AND c.counted = 1 GROUP BY 1, 2`)
  return rows => {
    rows.sort((a, b) => a.ordinal - b.ordinal)
    for (let from = 0, to = 1; from < rows.length; from = to++) {
      const { session, ordinal } = rows[from]!
      while (to < rows.length && rows[to]!.ordinal === ordinal) to++
      if (to - from === 1) continue
      const calls = new Map(firsts.all(session, ordinal).map(({ model, day, call }) => [`${model} ${day}`, Number(call)]))
      for (const row of rows.slice(from, to)) row.call = calls.get(`${row.model} ${row.day}`)!
    }
    rows.sort((a, b) => a.ordinal - b.ordinal || a.call - b.call)
  }
}

type Counted = Part & { calls: Row[] }

/** Ranks that hang on the order the money was added in. Only the first six are shown by name. */
const unranked = (sums: Map<unknown, number>) => {
  const top = [...sums.values()].sort((a, b) => b - a).slice(0, 7)
  return top.some((sum, i) => i > 0 && close(top[i - 1]!, sum))
}

export function fastTimeline(db: DatabaseSync, request: FastRequest, now = new Date()): GranularHistory | undefined {
  const { range } = request
  // Chosen days are cut out of a longer period, and a turn over midnight with them.
  if (request.days || request.moved) return undefined
  const q = openScope(db, request)
  if (!q) return undefined
  const minutes = granularBucketMinutes(range)
  if (minutes < ONE_DAY && [range.start, range.end].some(time => time.getTimezoneOffset() % 15)) return undefined
  const rows = minutes < ONE_DAY ? byQuarter(q) : byDay(q)
  if (!rows.length) return buildGranularHistory([], range, now)
  // A call from the future is in the sums and not in the report.
  if (rows.some(row => row.last > now.getTime()) || foldersMove(q)) return undefined

  const parts: Counted[] = readParts(q, rows.map(row => row.session)).map(part => ({ ...part, calls: [] }))
  const partOf = partFinder(parts)
  const models = new Map<number, number>()
  const add = <Key>(sums: Map<Key, number>, key: Key, cost: number) => sums.set(key, (sums.get(key) ?? 0) + cost)
  for (const row of rows) {
    const part = partOf(row.session, row.ordinal)
    if (!part) return undefined
    part.calls.push(row)
    add(models, row.model, row.cost)
  }
  const inOrder = minutes < ONE_DAY ? (calls: Row[]) => calls.sort((a, b) => a.ordinal - b.ordinal || a.call - b.call) : callOrder(q)
  const projects = thinProjects(q, parts, ({ calls, native, name, title, cwd, tool }) => {
    if (!calls.length) return undefined
    inOrder(calls)
    const assistantCalls = calls.map(({ model, at, cost, input, output }): ParsedApiCall => thinCall({
      provider: tool, model: q.models.get(model)!, timestamp: new Date(at).toISOString(), costUSD: cost,
      usage: { inputTokens: input, outputTokens: output, reasoningTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, cachedInputTokens: 0, webSearchRequests: 0 },
    }))
    return thinSession({
      sessionId: native, project: name, totalCostUSD: calls.reduce((sum, call) => sum + call.cost, 0),
      lastTimestamp: new Date(calls.reduce((last, call) => Math.max(last, call.last), 0)).toISOString(),
      turns: [{ userMessage: '', timestamp: assistantCalls[0]!.timestamp, sessionId: native, category: 'general', retries: 0, hasEdits: false, assistantCalls }],
      ...(title !== null && { title }), ...(cwd !== null && { workingDirectory: cwd }),
    })
  })
  if (!projects) return undefined
  const sessions = new Map<string, number>()
  for (const project of projects) for (const { sessionId, totalCostUSD } of project.sessions) add(sessions, `${sessionId}\0${project.projectPath}`, totalCostUSD)
  if (unranked(models) || unranked(sessions)) return undefined
  return buildGranularHistory(projects, range, now)
}
