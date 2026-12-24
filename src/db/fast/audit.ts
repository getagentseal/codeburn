// The Audit rows read from the stored sums, equal to what aggregateAudit makes of the same sessions.
import type { DatabaseSync } from 'node:sqlite'
import type { AuditRow } from '../../audit-report.js'
import { billableOutputTokens } from '../../models.js'
import { toolOf } from '../../tools.js'
import { all, close, inWalkOrder, openScope, readLabels, toolNames, type FastRequest, type Part, type Slot } from './models.js'

type Sums = {
  calls: number; input: number; output: number; reasoning: number; cacheWrite: number; cacheRead: number; cachedInput: number; cacheReadShown: number
  webSearches: number; inputCost: number; outputCost: number; cacheWriteCost: number; cacheReadCost: number; webSearchCost: number; cost: number
}
type Bucket = Part & Sums & { provider_id: number; model_id: number; label: { plain_name: string; rates_json: string | null } }

const SUMS = ['calls', 'input', 'output', 'reasoning', 'cacheWrite', 'cacheRead', 'cachedInput', 'cacheReadShown', 'webSearches',
  'inputCost', 'outputCost', 'cacheWriteCost', 'cacheReadCost', 'webSearchCost', 'cost'] as const

/** Undefined: use the existing reader. */
export async function fastAudit(db: DatabaseSync, request: FastRequest): Promise<AuditRow[] | undefined> {
  const q = openScope(db, request)
  if (!q) return undefined
  const labelOf = readLabels(q)
  const buckets = new Map<string, Bucket>()
  for (const row of all<Slot & Sums>(q, `SELECT d.provider_id, d.model_id, d.route, '' category, '' agent, ${q.routed ? 'd.billing' : "'' billing"},
      sum(d.calls) calls, sum(d.input_tokens) input, sum(d.output_tokens) output, sum(d.reasoning_tokens) reasoning, sum(d.cache_write_tokens) cacheWrite,
      sum(d.cache_read_tokens) cacheRead, sum(d.cached_input_tokens) cachedInput, sum(d.cache_read_shown) cacheReadShown, sum(d.web_search_requests) webSearches,
      sum(d.audit_input_usd) inputCost, sum(d.audit_output_usd) outputCost, sum(d.audit_cache_write_usd) cacheWriteCost, sum(d.audit_cache_read_usd) cacheReadCost,
      sum(d.audit_web_usd) webSearchCost, sum(d.cost_usd) cost
    FROM day_totals d WHERE ${q.within('d')} GROUP BY 1, 2, 3, 6`)) {
    if (!q.keep(row)) continue
    const label = labelOf(row)
    if (!label || !q.models.get(row.model_id)) return undefined
    const { model_id } = row
    const tool = toolOf(q.tools.get(row.provider_id)!)
    const key = `${tool} ${model_id}`
    const bucket = buckets.get(key)
    // The first reader met names a row two readers share.
    if (bucket && bucket.label.plain_name !== label.plain_name) return undefined
    if (bucket) for (const sum of SUMS) bucket[sum] += row[sum]
    else buckets.set(key, { ...row, label, models: [model_id], has: slot => toolOf(q.tools.get(slot.provider_id)!) === tool && slot.model_id === model_id })
  }

  const rows = [...buckets.values()].sort((a, b) => b.cost - a.cost)
  if (rows.some((row, i) => i > 0 && close(rows[i - 1]!.cost, row.cost))) return undefined
  // What is left level costs nothing.
  const free = inWalkOrder(q, rows.filter(row => row.cost === 0))
  if (!free) return undefined
  const above = rows.filter(row => row.cost > 0)
  const below = rows.filter(row => row.cost < 0)
  const names = await toolNames(q, rows.map(row => row.provider_id))
  return [...above, ...free, ...below].map(row => {
    const provider = q.tools.get(row.provider_id)!
    return {
      provider: toolOf(provider),
      providerDisplayName: names.get(row.provider_id)!,
      model: q.models.get(row.model_id)!,
      modelDisplayName: row.label.plain_name,
      calls: row.calls,
      raw: {
        inputTokens: row.input,
        outputTokens: row.output,
        reasoningTokens: row.reasoning,
        cacheCreationInputTokens: row.cacheWrite,
        cacheReadInputTokens: row.cacheRead,
        cachedInputTokens: row.cachedInput,
        webSearchRequests: row.webSearches,
      },
      displayed: {
        inputTokens: row.input,
        outputTokens: billableOutputTokens(provider, row.output, row.reasoning),
        cacheWriteTokens: row.cacheWrite,
        cacheReadTokens: row.cacheReadShown,
      },
      rates: row.label.rates_json === null ? null : JSON.parse(row.label.rates_json) as AuditRow['rates'],
      cost: {
        input: row.inputCost,
        output: row.outputCost,
        cacheWrite: row.cacheWriteCost,
        cacheRead: row.cacheReadCost,
        webSearch: row.webSearchCost,
        recomputedTotalUSD: row.inputCost + row.outputCost + row.cacheWriteCost + row.cacheReadCost + row.webSearchCost,
      },
      attributedCostUSD: row.cost,
    }
  })
}
