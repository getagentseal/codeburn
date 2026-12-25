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
}

/// Aggregate per-model usage across every session, keyed by the friendly display
/// name rather than the raw model id. A cache can hold more than one raw key that
/// resolves to the same name — e.g. the full Fireworks path
/// `accounts/fireworks/models/glm-5p2` written by an older build and the
/// normalized `glm-5p2`/`GLM-5.2` written by a newer one — and keying by the
/// resolved name merges those into a single row instead of rendering duplicates.
export function aggregateModelTotals(projects: ProjectSummary[]): Record<string, ModelTotals> {
  const modelTotals: Record<string, ModelTotals> = Object.create(null)
  for (const project of projects) {
    for (const session of project.sessions) {
      for (const [model, data] of Object.entries(session.modelBreakdown)) {
        const name = modelRowKey(model)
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
      }
    }
  }
  return modelTotals
}

/// Generated tokens a second while the agent waited for the model, tools left out. Null for a tool that does not say.
export function tokensPerSecond(totals: Pick<ModelTotals, 'activeDurationMs' | 'activeGeneratedTokens'> | undefined): number | null {
  return totals && totals.activeDurationMs > 0 && totals.activeGeneratedTokens > 0 ? Math.round(totals.activeGeneratedTokens / totals.activeDurationMs * 10_000) / 10 : null
}
