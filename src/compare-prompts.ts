import { isBehavioralTurn } from './behavioral-weight.js'
import { linearPercentile } from './compare-cohorts.js'
import { isExpectedFreeModel, modelRowKey } from './models.js'
import { isHelper } from './overview-block.js'
import { sessionName } from './session-name.js'
import { sessionTool } from './session-output.js'
import { spendProjectIdentity } from './spend-flow.js'
import { CATEGORY_LABELS, type ProjectSummary } from './types.js'

/// What a prompt costs on each of two models, by kind of work, so that like can be held against like. A prompt
/// counts for the model that answered it first, as on the Overview, with everything that was spent in it. Helpers
/// have no prompts of their own.

const MAX_SESSIONS = 600

export type PromptCosts = {
  prompts: number
  /// Sessions these prompts are in.
  sessions: number
  cost: number
  /// The part of the cost that is an estimate.
  estimated: number
  /// A quarter of the prompts cost less than `low`, half less than `typical`, three quarters less than `high`.
  low: number | null
  typical: number | null
  high: number | null
  /// Prompts nobody knows a price for. They are in none of the numbers above.
  unpriced: number
}
/// `place` is the folder it ran in, `project` what the session list knows it by.
export type PromptSession = { sessionId: string; provider: string; project: string; place: string; name?: string; startedAt: string; prompts: number; cost: number; estimated: number }
export type ComparePrompts = {
  kinds: Array<{ category: string; name: string; a: PromptCosts; b: PromptCosts }>
  /// Every session with a priced prompt, the newest first. The list ends after 600.
  sessions: Record<'a' | 'b', { count: number; list: PromptSession[] }>
}

type Held = { costs: number[]; estimated: number; sessions: Set<PromptSession>; unpriced: number }

function costsOf(held: Held | undefined): PromptCosts {
  const costs = [...held?.costs ?? []].sort((x, y) => x - y)
  return {
    prompts: costs.length, sessions: held?.sessions.size ?? 0, cost: costs.reduce((sum, cost) => sum + cost, 0), estimated: held?.estimated ?? 0,
    low: linearPercentile(costs, 0.25), typical: linearPercentile(costs, 0.5), high: linearPercentile(costs, 0.75),
    unpriced: held?.unpriced ?? 0,
  }
}

export function comparePrompts(projects: ProjectSummary[], modelA: string, modelB: string): ComparePrompts {
  const kinds = { a: new Map<string, Held>(), b: new Map<string, Held>() }
  const sessions = { a: [] as PromptSession[], b: [] as PromptSession[] }
  for (const project of projects) for (const session of project.sessions) {
    if (isHelper(session)) continue
    const rows: Partial<Record<'a' | 'b', PromptSession>> = {}
    for (const turn of session.turns) {
      if (!isBehavioralTurn(turn)) continue
      const lead = turn.assistantCalls.find(call => call.model !== '<synthetic>')?.model
      const side = lead === modelA ? 'a' : lead === modelB ? 'b' : null
      if (!side || !lead) continue
      let held = kinds[side].get(turn.category)
      if (!held) kinds[side].set(turn.category, held = { costs: [], estimated: 0, sessions: new Set(), unpriced: 0 })
      const cost = turn.assistantCalls.reduce((sum, call) => sum + call.costUSD, 0)
      if (!(cost > 0) && !isExpectedFreeModel(lead)) { held.unpriced++; continue }
      const row = rows[side] ??= { sessionId: session.sessionId, provider: sessionTool(session), project: session.project || project.project, place: spendProjectIdentity(project).label, startedAt: session.firstTimestamp, prompts: 0, cost: 0, estimated: 0 }
      row.prompts++
      const estimated = turn.assistantCalls.reduce((sum, call) => sum + (call.isEstimated ? call.estimatedCostUSD ?? call.costUSD : 0), 0)
      row.cost += cost
      row.estimated += estimated
      held.estimated += estimated
      held.costs.push(cost)
      held.sessions.add(row)
    }
    const name = rows.a || rows.b ? sessionName(session.title, session) : undefined
    for (const side of ['a', 'b'] as const) if (rows[side]) sessions[side].push(name ? { ...rows[side], name } : rows[side])
  }
  const list = (side: 'a' | 'b') => ({ count: sessions[side].length, list: sessions[side].sort((x, y) => y.startedAt.localeCompare(x.startedAt)).slice(0, MAX_SESSIONS) })
  return {
    kinds: [...new Set([...kinds.a.keys(), ...kinds.b.keys()])]
      .map(category => ({ category, name: CATEGORY_LABELS[category as keyof typeof CATEGORY_LABELS] ?? category, a: costsOf(kinds.a.get(category)), b: costsOf(kinds.b.get(category)) }))
      .sort((x, y) => y.a.prompts + y.b.prompts - x.a.prompts - x.b.prompts || x.category.localeCompare(y.category)),
    sessions: { a: list('a'), b: list('b') },
  }
}

/// The name of a model as every other report writes it. Two ids can share one.
export const withNames = <T extends { model: string }>(models: T[]): Array<T & { name: string }> => models.map(model => ({ ...model, name: modelRowKey(model.model) }))
