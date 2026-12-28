import { hasObservations, type Report } from '../../../../src/sharing/sync-types'
import { viewReports } from '../../../../src/sharing/sync-view'
import { computeBandCohortStats, linearPercentile } from '../../lib/cohortStats'
import type {
  DateRange,
  ComparePrompts,
  PromptSession,
  CohortObservation,
  CohortComparisonReport,
  CohortFacets,
} from '../../lib/types'

export function samples(reports: Report[], range: DateRange, pair: { a: string; b: string }) {
  if (!reports.some((p) => !p.local && hasObservations(p.categories))) return
  const edits: CohortObservation[] = []
  const prompts: ComparePrompts = { sessions: { a: { count: 0, list: [] }, b: { count: 0, list: [] } }, kinds: [], unplaced: 0 }
  const sessions = { a: new Map<string, PromptSession>(), b: new Map<string, PromptSession>() }
  const buckets = new Map<string, { values: number[]; ids: Set<string>; estimated: number; unknown: number }>()
  const tasks = new Set<string>()
  for (const peer of viewReports(reports)) {
    if (!hasObservations(peer.categories)) continue
    for (const day of peer.days) {
      if (day.date < range.from || day.date > range.to) continue
      for (const row of day.rows) {
        if (row.kind !== 'sessions' || !row.tool || !row.start) continue
        const sessionId = row.localId ?? 'sync-' + row.name,
          project = row.project ?? peer.name,
          provider = row.tool
        for (const [model, category, cost, estimated] of row.promptsMeasured ?? []) {
          const side = model === pair.a ? 'a' : model === pair.b ? 'b' : null
          if (!side) continue
          tasks.add(category)
          const key = side + category
          const group = buckets.get(key) ?? { values: [] as number[], ids: new Set<string>(), estimated: 0, unknown: 0 }
          buckets.set(key, group)
          if (cost == null) {
            group.unknown++
            continue
          }
          group.values.push(cost)
          group.estimated += estimated
          group.ids.add(row.name)
          const s = sessions[side].get(row.name) ?? {
            sessionId,
            project,
            provider,
            startedAt: row.start,
            place: project,
            prompts: 0,
            cost: 0,
            estimated: 0,
          }
          s.prompts++
          s.cost += cost
          s.estimated += estimated
          sessions[side].set(row.name, s)
        }
        for (const [
          model,
          category,
          costUSD,
          costKnown,
          retries,
          inputTokens,
          outputTokens,
          cacheReadTokens,
          cacheWriteTokens,
        ] of row.editsMeasured ?? []) {
          if (model !== pair.a && model !== pair.b) continue
          edits.push({
            model,
            category,
            costUSD,
            costKnown,
            retries,
            oneShot: retries === 0,
            sessionId,
            project,
            provider,
            timestamp: row.start,
            inputTokens,
            outputTokens,
            cacheReadTokens,
            cacheWriteTokens,
            contextProxyTokens: inputTokens + cacheReadTokens,
            tokensReported: inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens > 0,
          })
        }
      }
    }
  }
  const stats = (key: string) => {
    const g = buckets.get(key),
      v = (g?.values ?? []).sort((a, b) => a - b)
    return {
      prompts: v.length,
      sessions: g?.ids.size ?? 0,
      cost: v.reduce((a, b) => a + b, 0),
      estimated: g?.estimated ?? 0,
      unpriced: g?.unknown ?? 0,
      low: linearPercentile(v, 0.25),
      typical: linearPercentile(v, 0.5),
      high: linearPercentile(v, 0.75),
    }
  }
  for (const category of tasks) prompts.kinds.push({ category, name: category, a: stats('a' + category), b: stats('b' + category) })
  for (const side of ['a', 'b'] as const)
    prompts.sessions[side] = {
      count: sessions[side].size,
      list: [...sessions[side].values()].sort((a, b) => b.startedAt.localeCompare(a.startedAt)).slice(0, 600),
    }
  const facets: CohortFacets = {
    kind: 'cohort-facets',
    models: [],
    projects: [...new Set(edits.map((e) => e.project))].map((id) => ({
      id,
      project: id,
      projectPath: id,
      sessions: new Set(edits.filter((e) => e.project === id).map((e) => e.sessionId)).size,
      costUSD: edits.reduce((n, e) => n + (e.project === id ? e.costUSD : 0), 0),
    })),
    categories: [...new Set(edits.map((e) => e.category))].map((id) => ({ id, label: id })),
  }
  function cohort(project: string, category: string): CohortComparisonReport {
    function side(model: string) {
      const observations = edits.filter(
        (e) => e.model === model && (!project || e.project === project) && (!category || e.category === category),
      )
      return {
        model,
        label: model,
        observations,
        stats: computeBandCohortStats(model, observations),
        exclusions: { multiModelTurnCount: 0, combinedMultiModelCostUSD: 0, noBehavioralModelTurns: 0 },
      }
    }
    return {
      kind: 'cohort-comparison',
      modelA: side(pair.a),
      modelB: side(pair.b),
      selection: { projects: project ? [project] : [], category: category || null, from: range.from, to: range.to },
      period: { provider: 'all', label: range.from + ' – ' + range.to },
      conventions: { percentile: 'linear', contextProxy: 'input + cache read', attribution: 'single-model edits' },
    }
  }
  return { prompts, facets, cohort }
}
