// The Spend flow read from the stored sums: which models the money went to, and from which projects.
import type { DatabaseSync } from 'node:sqlite'
import { modelRowKey } from '../../models.js'
import { buildSpendFlow, TOP_NODE_LIMIT, type SpendFlow } from '../../spend-flow.js'
import { readPaths } from './folders.js'
import { folderKey } from './merged.js'
import { all, close, openScope, type FastRequest } from './models.js'

/** The name a report of sessions sums a call under (buildSessionSummary in src/parser.ts). */
export const modelRow = (tool: string, model: string, route: string) => tool === 'devin' ? model : modelRowKey(model, route || undefined)

export function fastSpendFlow(db: DatabaseSync, request: FastRequest): SpendFlow | undefined {
  const q = openScope(db, request)
  if (!q) return undefined
  // The flow leaves out what a session got back, session by session.
  if (all(q, `SELECT 1 FROM session_day x WHERE ${q.within('x')} AND x.cost_usd < 0 LIMIT 1`).length) return undefined
  const paths = readPaths(q)
  if (!paths) return undefined
  const costs = new Map<ReturnType<typeof paths>, Map<string, number>>()
  const models = new Map<string, number>()
  for (const row of all<{ project_id: number; provider_id: number; model_id: number; route: string; cost: number }>(q, `SELECT d.project_id, d.provider_id,
      d.model_id, d.route, sum(d.cost_usd) cost FROM day_totals d WHERE ${q.within('d')} GROUP BY 1, 2, 3, 4 HAVING cost > 0`)) {
    const model = modelRow(q.tools.get(row.provider_id)!, q.models.get(row.model_id)!, row.route)
    const names = paths(folderKey(row))
    const folder = costs.get(names) ?? new Map<string, number>()
    costs.set(names, folder.set(model, (folder.get(model) ?? 0) + row.cost))
    models.set(model, (models.get(model) ?? 0) + row.cost)
  }
  // Two sums this close can stand in either order, and only so many are shown by name.
  const unsure = (sums: number[]) => sums.length > TOP_NODE_LIMIT && close(...sums.sort((a, b) => b - a).slice(TOP_NODE_LIMIT - 1, TOP_NODE_LIMIT + 1) as [number, number])
  if (unsure([...models.values()]) || unsure([...costs.values()].map(folder => [...folder.values()].reduce((a, b) => a + b)))) return undefined
  return buildSpendFlow([...costs].map(([names, folder]) => ({
    ...names,
    sessions: [{ modelBreakdown: Object.fromEntries([...folder].map(([model, costUSD]) => [model, { costUSD }])) }],
  })), request.range)
}
