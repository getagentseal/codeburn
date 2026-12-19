import { modelRowKey } from './models.js'
import type { ParsedApiCall, ProjectSummary, SessionSummary } from './types.js'

export type ModelEfficiency = {
  model: string
  editTurns: number
  oneShotTurns: number
  retries: number
  /// Edit turns that contained at least one retry, and what those turns cost.
  retriedTurns: number
  editCostUSD: number
  retriedEditCostUSD: number
  oneShotRate: number | null
  retriesPerEdit: number | null
  costPerEditUSD: number | null
}

export type MutableModelEfficiency = Omit<ModelEfficiency, 'oneShotRate' | 'retriesPerEdit' | 'costPerEditUSD'>

function rate(num: number, den: number): number | null {
  if (den === 0) return null
  return Math.round((num / den) * 1000) / 10
}

function modelKey(call: ParsedApiCall): string {
  return call.provider === 'devin' ? call.model : modelRowKey(call.model, call.route)
}

/// Raw counters per model: sums only, so partials of disjoint sessions merge in any order.
export type EfficiencyPartial = Map<string, MutableModelEfficiency>

function emptyEfficiency(model: string): MutableModelEfficiency {
  return { model, editTurns: 0, oneShotTurns: 0, retries: 0, retriedTurns: 0, editCostUSD: 0, retriedEditCostUSD: 0 }
}

export function accumulateModelEfficiency(sessions: Iterable<SessionSummary>): EfficiencyPartial {
  const byModel: EfficiencyPartial = new Map()
  for (const session of sessions) {
    for (const turn of session.turns) {
      if (!turn.hasEdits || turn.assistantCalls.length === 0) continue

      const primaryCall = turn.assistantCalls.find(c => modelKey(c) !== '<synthetic>')
      if (!primaryCall) continue
      const primaryModel = modelKey(primaryCall)

      let stats = byModel.get(primaryModel)
      if (!stats) byModel.set(primaryModel, stats = emptyEfficiency(primaryModel))
      stats.editTurns++
      if (turn.retries === 0) stats.oneShotTurns++
      stats.retries += turn.retries
      const turnCost = turn.assistantCalls.reduce((sum, call) => {
        return modelKey(call) === '<synthetic>' ? sum : sum + call.costUSD
      }, 0)
      stats.editCostUSD += turnCost
      if (turn.retries > 0) {
        stats.retriedEditCostUSD += turnCost
        stats.retriedTurns++
      }
    }
  }
  return byModel
}

/// A partial from counters keyed by model, such as the efficiency sums of Claude day facts.
export function efficiencyPartialOf(sums: Record<string, Omit<MutableModelEfficiency, 'model'>>): EfficiencyPartial {
  return new Map(Object.entries(sums).map(([model, stats]) => [model, { ...emptyEfficiency(model), ...stats, model }]))
}

/// A new partial; neither input is changed, so a held partial can be merged into every request.
export function mergeModelEfficiency(a: EfficiencyPartial, b: EfficiencyPartial): EfficiencyPartial {
  const out: EfficiencyPartial = new Map([...a].map(([model, stats]) => [model, { ...stats }]))
  for (const [model, stats] of b) {
    const into = out.get(model)
    if (!into) {
      out.set(model, { ...stats })
      continue
    }
    into.editTurns += stats.editTurns
    into.oneShotTurns += stats.oneShotTurns
    into.retries += stats.retries
    into.retriedTurns += stats.retriedTurns
    into.editCostUSD += stats.editCostUSD
    into.retriedEditCostUSD += stats.retriedEditCostUSD
  }
  return out
}

export function aggregateModelEfficiency(projects: ProjectSummary[]): Map<string, ModelEfficiency> {
  return finishModelEfficiency(accumulateModelEfficiency(projects.flatMap(project => project.sessions)).values())
}

/// Ordered by model name, so the rows do not depend on the order sessions were walked.
export function finishModelEfficiency(models: Iterable<MutableModelEfficiency>): Map<string, ModelEfficiency> {
  return new Map([...models].sort((a, b) => a.model.localeCompare(b.model)).map(stats => [stats.model, {
    ...stats,
    oneShotRate: rate(stats.oneShotTurns, stats.editTurns),
    retriesPerEdit: stats.editTurns > 0 ? Math.round((stats.retries / stats.editTurns) * 10) / 10 : null,
    costPerEditUSD: stats.editTurns > 0 ? stats.editCostUSD / stats.editTurns : null,
  }]))
}

/// Retry tax is the real cost of the edit turns that needed a retry — a slice
/// of spend, never a multiple of it.
export function buildRetryTax(models: Iterable<ModelEfficiency>) {
  const retried = [...models].filter(m => m.retriedEditCostUSD > 0)
  return {
    totalUSD: retried.reduce((s, m) => s + m.retriedEditCostUSD, 0),
    retries: retried.reduce((s, m) => s + m.retries, 0),
    editTurns: retried.reduce((s, m) => s + m.retriedTurns, 0),
    byModel: retried
      .map(m => ({ name: m.model, taxUSD: m.retriedEditCostUSD, retries: m.retries, retriesPerEdit: m.retriesPerEdit }))
      .sort((a, b) => b.taxUSD - a.taxUSD || a.name.localeCompare(b.name))
      .slice(0, 5),
  }
}

/// Routing waste: the cheapest reliable model (at least 90% one-shot over 5 or
/// more edits) is the baseline, and each pricier model's overpay is measured
/// against it. Ties rank by model name.
export function buildRoutingWaste(models: Iterable<ModelEfficiency>) {
  const all = [...models]
  const reliableModels = all
    .filter(m => m.oneShotRate !== null && m.oneShotRate >= 90 && m.editTurns >= 5
      && (m.costPerEditUSD ?? 0) >= 0.01)
    .sort((a, b) => (a.costPerEditUSD ?? Infinity) - (b.costPerEditUSD ?? Infinity) || a.model.localeCompare(b.model))
  const baseline = reliableModels[0]
  const byModel = baseline
    ? all
        .filter(m => m.model !== baseline.model && m.editTurns > 0 && (m.costPerEditUSD ?? 0) > (baseline.costPerEditUSD ?? 0))
        .map(m => {
          const counterfactual = m.editTurns * (baseline.costPerEditUSD ?? 0)
          return {
            name: m.model,
            costPerEdit: m.costPerEditUSD ?? 0,
            editTurns: m.editTurns,
            actualUSD: m.editCostUSD,
            counterfactualUSD: counterfactual,
            savingsUSD: m.editCostUSD - counterfactual,
          }
        })
        .filter(m => m.savingsUSD > 0)
        .sort((a, b) => b.savingsUSD - a.savingsUSD || a.name.localeCompare(b.name))
    : []
  return {
    totalSavingsUSD: byModel.reduce((s, m) => s + m.savingsUSD, 0),
    baselineModel: baseline?.model ?? '',
    baselineCostPerEdit: baseline?.costPerEditUSD ?? 0,
    byModel: byModel.slice(0, 5),
  }
}

/// The payload's efficiency fields from a merged partial.
export function finishEfficiency(partial: EfficiencyPartial) {
  const models = finishModelEfficiency(partial.values())
  return {
    models,
    modelEfficiency: [...models.entries()].map(([name, eff]) => ({ name, costPerEdit: eff.costPerEditUSD, oneShotRate: eff.oneShotRate })),
    retryTax: buildRetryTax(models.values()),
    routingWaste: buildRoutingWaste(models.values()),
  }
}
