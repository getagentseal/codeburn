// Compare in cohort mode read from the stored sums: what can be picked, and the edits of two models against each other.
import type { DatabaseSync } from 'node:sqlite'
import { buildCohortComparison, cohortFacets, findModelStat, selectCohortProjects, type CohortComparisonReport, type CohortFacets } from '../../compare-cohorts.js'
import type { ProjectSummary, TaskCategory } from '../../types.js'
import { fastCompare } from './compare.js'
import { foldersById, placeRows, readRange } from './folders.js'
import { all, openScope, type FastRequest, type Scope } from './models.js'

export type CohortQuestion = {
  label: string; modelA?: string; modelB?: string; projectIds: readonly string[]; category?: TaskCategory; from: string | null; to: string | null
}

type Part = {
  turn_id: number; model_id: number; provider_id: number; session_id: number; record: number; project_id: number; category: string; retries: number
  turn_ts: number; ts_text: string | null; first_call_ts: number; first_call_text: string | null; cut: number; unclear: number; first_real_id: number | null; cost: number; real: number; input: number; shown: number
  cacheRead: number; cacheWrite: number; reported: number
}

/** The edit turns of the range, by the log and the folder they belong to. A model has one call in a turn, with the sums of its requests there,
 * and one more for what was only counted afterwards. */
function readEdits(q: Scope): Map<string, unknown[]> | undefined {
  const logs = new Map<string, unknown[]>()
  // The range also cuts a turn that goes on in another folder after its last day.
  const goesOn = new Set(q.db.prepare(`SELECT DISTINCT o.session_id || ' ' || o.record || ' ' || o.turn_ts turn FROM turn_parts o CROSS JOIN turns t ON t.id = o.turn_id
    WHERE o.odd = 1 AND o.message_day BETWEEN ? AND ? AND o.day > ? AND t.project_continuation = 1`).all(q.from, q.to, q.to).map(row => row['turn']))
  let last: { id: number; turn: { timestamp: string; assistantCalls: unknown[] } } | undefined
  for (const part of all<Part>(q, `SELECT o.turn_id, o.model_id, o.provider_id, o.session_id, o.record, o.project_id, o.category, o.retries, o.turn_ts, o.first_call_ts,
      o.first_day < $from OR o.last_day > $to cut, o.provider_id = (SELECT id FROM providers WHERE name = 'claude') AND t.user_message = '' unclear, t.ts_text, k.ts_text first_call_text, o.first_real_id, o.cost_usd cost, o.real_cost_usd real,
      o.input_tokens input, o.output_shown shown, o.cache_read_tokens cacheRead, o.cache_write_tokens cacheWrite, o.reported
    FROM turn_parts o CROSS JOIN turns t ON t.id = o.turn_id CROSS JOIN calls k ON k.id = o.first_call_id WHERE o.has_edits = 1 AND ${q.within('o')} ORDER BY o.session_id, o.ordinal, o.first_call_id`)) {
    // A turn of Claude without a prompt has no time.
    if (part.unclear) return undefined
    if (last?.id !== part.turn_id) {
      const cut = part.cut || goesOn.has(`${part.session_id} ${part.record} ${part.turn_ts}`)
      last = { id: part.turn_id, turn: { timestamp: (cut ? part.first_call_text : part.ts_text) ?? new Date(cut ? part.first_call_ts : part.turn_ts).toISOString(), assistantCalls: [] } }
      const log = `${part.session_id} ${part.record} ${part.project_id}`
      logs.set(log, logs.get(log) ?? [])
      logs.get(log)!.push(Object.assign(last.turn, { hasEdits: true, category: part.category, retries: part.retries }))
    }
    const call = { provider: q.tools.get(part.provider_id)!, model: q.models.get(part.model_id)! }
    const usage = {
      inputTokens: part.input, outputTokens: part.reported ? part.shown : 0, reasoningTokens: part.reported ? 0 : part.shown,
      cacheReadInputTokens: part.cacheRead, cacheCreationInputTokens: part.cacheWrite,
    }
    const none = { inputTokens: 0, outputTokens: 0, reasoningTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 }
    if (part.first_real_id !== null) last.turn.assistantCalls.push({ ...call, usage, costUSD: part.real })
    const later = part.first_real_id === null ? part.cost : part.cost - part.real
    if (part.first_real_id === null || later) last.turn.assistantCalls.push({ ...call, usage: part.first_real_id === null ? usage : none, costUSD: later, supplementaryAccounting: true })
  }
  return logs
}

export function fastCohort(db: DatabaseSync, request: FastRequest, asked: CohortQuestion): CohortFacets | CohortComparisonReport | undefined {
  // One model alone is a mistake, which the command words. What can be picked in some folders only would need their own list of models.
  if (!asked.modelA !== !asked.modelB || !asked.modelA && asked.projectIds.length) return undefined
  const q = openScope(db, request)
  const models = q && fastCompare(db, request)?.models
  const range = models && readRange(q)
  if (!q || !models || !range) return undefined
  const projects = new Map([...range.folders.values()].map(({ id, name, path, cost, idle }) => [id, { project: name, projectPath: path, totalCostUSD: cost, sessions: [] as unknown[], idle }]))
  // A log that started agents and names a pull request is listed under its own folder, also when it did nothing in the range. Whether it is there depends on
  // which months of the logs were read before.
  if ([...q.tools].some(([id, name]) => name === 'claude' && q.asks(id)) && (db.prepare(`SELECT DISTINCT f.project_id FROM session_records r
    LEFT JOIN session_slices f ON f.folder_key = r.own_key WHERE r.spawn_anchor = 1`).all() as Array<{ project_id: number | null }>).some(({ project_id: id }) => id === null || !range.listed.has(id))) return undefined
  if (!asked.modelA || !asked.modelB) {
    for (const slice of range.slices) projects.get(slice.folder)!.sessions.push(slice)
    const facets = cohortFacets([...projects.values()] as unknown as ProjectSummary[], models.map(model => ({ ...model, selfCorrections: 0 })))
    const foldersOf = foldersById(range)
    const placed = placeRows(q, range, facets.projects, row => row.costUSD, row => foldersOf(row.id))
    return placed && { ...facets, projects: placed }
  }
  // The command words this mistake, too.
  const [modelA, modelB] = [findModelStat(models, asked.modelA), findModelStat(models, asked.modelB)]
  const edits = modelA && modelB && readEdits(q)
  if (!edits) return undefined
  for (const slice of range.slices) {
    const turns = edits.get(`${slice.session_id} ${slice.record} ${slice.project_id}`)
    if (turns) projects.get(slice.folder)!.sessions.push({ sessionId: slice.native_id, project: slice.name, turns })
  }
  // The edits stand in the order of their folders.
  const placed = placeRows(q, range, [...projects].filter(([, { sessions }]) => sessions.length), ([, { totalCostUSD }]) => totalCostUSD, ([id]) => [id])
  if (!placed) return undefined
  const inOrder = [...new Map([...placed, ...projects]).values()] as unknown as ProjectSummary[]
  return buildCohortComparison(selectCohortProjects(inOrder, asked.projectIds), modelA.model, modelB.model, asked.label,
    request.provider ?? 'all', { category: asked.category, from: asked.from, to: asked.to })
}
