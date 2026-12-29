import { modelRowKey, ownValue } from './models.js'
import type { ProjectSummary } from './types.js'

export interface ModelTotals {
  calls: number
  costUSD: number
  estimatedCostUSD: number
  freshInput: number
  cacheRead: number
  cacheWrite: number
  activeDurationMs: number
  activeGeneratedTokens: number
  /** Single provider owning every call in this model bucket; undefined when mixed or unknown. */
  provider?: string
}

/// Aggregate per-model usage across every session, keyed by the friendly display
/// name rather than the raw model id. A cache can hold more than one raw key that
/// resolves to the same name — e.g. the full Fireworks path
/// `accounts/fireworks/models/glm-5p2` written by an older build and the
/// normalized `glm-5p2`/`GLM-5.2` written by a newer one — and keying by the
/// resolved name merges those into a single row instead of rendering duplicates.
export function aggregateModelTotals(projects: ProjectSummary[]): Record<string, ModelTotals> {
  const modelTotals: Record<string, ModelTotals> = Object.create(null)
  const providersByModel = new Map<string, Set<string>>()
  for (const project of projects) {
    for (const session of project.sessions) {
      const sessionProvider = session.turns?.[0]?.assistantCalls?.[0]?.provider
      for (const [model, data] of Object.entries(session.modelBreakdown)) {
        const name = modelRowKey(model, undefined, sessionProvider)
        const totals = ownValue(modelTotals, name) ?? (modelTotals[name] = {
          calls: 0, costUSD: 0, estimatedCostUSD: 0, freshInput: 0, cacheRead: 0, cacheWrite: 0,
          activeDurationMs: 0, activeGeneratedTokens: 0,
        })
        totals.calls += data.calls
        totals.costUSD += data.costUSD
        totals.estimatedCostUSD += data.estimatedCostUSD ?? 0
        totals.freshInput += data.tokens.inputTokens
        totals.cacheRead += data.tokens.cacheReadInputTokens
        totals.cacheWrite += data.tokens.cacheCreationInputTokens
        totals.activeDurationMs += data.activeDurationMs ?? 0
        totals.activeGeneratedTokens += data.activeGeneratedTokens ?? 0
        const set = providersByModel.get(name) ?? new Set<string>()
        set.add(sessionProvider ?? '')
        providersByModel.set(name, set)
      }
    }
  }
  for (const [name, set] of providersByModel) {
    if (set.size === 1) {
      const [only] = set
      if (only) modelTotals[name]!.provider = only
    }
  }
  return modelTotals
}

/// Generated tokens a second while the agent waited for the model, tools left out. Null for a tool that does not say.
export function tokensPerSecond(totals: Pick<ModelTotals, 'activeDurationMs' | 'activeGeneratedTokens'> | undefined): number | null {
  return totals && totals.activeDurationMs > 0 && totals.activeGeneratedTokens > 0 ? Math.round(totals.activeGeneratedTokens / totals.activeDurationMs * 10_000) / 10 : null
}
