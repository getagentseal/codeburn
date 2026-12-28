import { readFileSync } from 'node:fs'

import { isBehavioralTurn } from './behavioral-weight.js'
import { linearPercentile } from './compare-cohorts.js'
import { hasNoPrice, isExpectedFreeModel, modelRowKey } from './models.js'
import { isHelper } from './overview-block.js'
import { mergeProjectSplits } from './parser.js'
import { sessionName } from './session-name.js'
import { sessionTool } from './session-output.js'
import { spendProjectIdentity } from './spend-flow.js'
import { CATEGORY_LABELS, type ClassifiedTurn, type ParsedApiCall, type ProjectSummary, type SessionSummary } from './types.js'

/// What a prompt costs on each of two models, by kind of work, so that like can be held against like. A prompt
/// counts for the model that answered it first, as on the Overview, with everything that was spent in it, by the
/// helpers it started as well. Helpers have no prompts of their own.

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
  /// What helpers cost whose prompt nobody recorded. It is in none of the numbers above.
  unplaced: number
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

/// The start a helper's side file names. A start that never gave an answer is named nowhere else.
function startInFile(path: string | undefined): string | undefined {
  try {
    const { toolUseId } = JSON.parse(readFileSync(path!, 'utf8')) as { toolUseId?: unknown }
    return typeof toolUseId === 'string' ? toolUseId : undefined
  } catch {
    return undefined
  }
}

/// The prompt each helper was started in, over the helpers in between, where the tool recorded it.
function startsOf(sessions: SessionSummary[]): (helper: SessionSummary) => ClassifiedTurn | undefined {
  const starts = new Map<string, { by: SessionSummary; turn: ClassifiedTurn }>(), links = new Map<string, string>()
  const rootOf = (session: SessionSummary) => session.parentSessionId ?? session.sessionId
  for (const by of sessions) {
    for (const turn of by.turns) for (const id of turn.spawnToolUseIds ?? []) if (!turn.projectContinuation) starts.set(`${rootOf(by)}\0${id}`, { by, turn })
    for (const [agent, id] of Object.entries(by.agentSpawnLinks ?? {})) links.set(`${rootOf(by)}\0${agent}`, id)
  }
  const promptOf = (helper: SessionSummary, below: SessionSummary[] = []): ClassifiedTurn | undefined => {
    const start = starts.get(`${rootOf(helper)}\0${links.get(`${rootOf(helper)}\0${helper.agentId}`) ?? startInFile(helper.agentMetaPath)}`)
    if (!start || below.includes(start.by)) return undefined
    return isHelper(start.by) ? promptOf(start.by, [...below, helper]) : start.turn
  }
  return promptOf
}

const idOf = (session: SessionSummary): string => `${sessionTool(session)}\0${session.sessionId}`

/// The session at the top of a helper. Undefined when it is not among these.
function topsOf(sessions: SessionSummary[]): (helper: SessionSummary) => string | undefined {
  const known = new Map(sessions.map(session => [idOf(session), session]))
  const topOf = (session: SessionSummary, below: SessionSummary[] = []): string | undefined => {
    if (!isHelper(session)) return idOf(session)
    const parent = known.get(`${sessionTool(session)}\0${session.parentSessionId ?? session.lineage?.parentSessionId}`)
    return parent && !below.includes(parent) ? topOf(parent, [...below, session]) : undefined
  }
  return topOf
}

type Measure = (session: SessionSummary, turn: ClassifiedTurn, lead: string, cost: number | null, estimated: number) => void
export function measurePrompts(projects: ProjectSummary[], visit: Measure) {
  collectPrompts(projects, '', '', visit)
}

export function comparePrompts(projects: ProjectSummary[], modelA: string, modelB: string): ComparePrompts {
  return collectPrompts(projects, modelA, modelB)
}
function collectPrompts(projects: ProjectSummary[], modelA: string, modelB: string, visit?: Measure): ComparePrompts {
  const kinds = { a: new Map<string, Held>(), b: new Map<string, Held>() }
  const sessions = { a: [] as PromptSession[], b: [] as PromptSession[] }
  const merged = mergeProjectSplits(projects), all = merged.flatMap(project => project.sessions), promptOf = startsOf(all)
  const helped = new Map<ClassifiedTurn, ParsedApiCall[][]>(), lost: SessionSummary[] = []
  for (const helper of all) {
    if (!isHelper(helper)) continue
    const prompt = promptOf(helper), calls = helper.turns.map(turn => turn.assistantCalls)
    if (!prompt) lost.push(helper)
    else if (helped.has(prompt)) helped.get(prompt)!.push(...calls)
    else helped.set(prompt, calls)
  }
  const compared = new Set<string>()
  for (const project of merged) for (const session of project.sessions) {
    if (isHelper(session)) continue
    const rows: Partial<Record<'a' | 'b', PromptSession>> = {}
    for (const [i, turn] of session.turns.entries()) {
      if (!isBehavioralTurn(turn)) continue
      const lead = turn.assistantCalls.find(call => call.model !== '<synthetic>')?.model
      const side = visit || lead === modelA ? 'a' : lead === modelB ? 'b' : null
      if (!side || !lead) continue
      compared.add(idOf(session))
      let held = kinds[side].get(turn.category)
      if (!held) kinds[side].set(turn.category, held = { costs: [], estimated: 0, sessions: new Set(), unpriced: 0 })
      const calls = [...turn.assistantCalls, ...(helped.get(turn) ?? []).flat()]
      // The rest of a prompt that went on in another folder.
      for (let next = i + 1; session.turns[next]?.projectContinuation && session.turns[next]!.timestamp === turn.timestamp; next++) calls.push(...session.turns[next]!.assistantCalls)
      const cost = calls.reduce((sum, call) => sum + call.costUSD, 0)
      const estimated = calls.reduce((sum, call) => sum + (call.isEstimated ? call.estimatedCostUSD ?? call.costUSD : 0), 0)
      const unknown = calls.some(hasNoPrice) || (!(cost > 0) && !isExpectedFreeModel(lead))
      if (visit) { visit(session, turn, lead, unknown ? null : cost, estimated); continue }
      if (unknown) { held.unpriced++; continue }
      const row = rows[side] ??= { sessionId: session.sessionId, provider: sessionTool(session), project: session.project || project.project, place: spendProjectIdentity(project).label, startedAt: session.firstTimestamp, prompts: 0, cost: 0, estimated: 0 }
      row.prompts++
      row.cost += cost
      row.estimated += estimated
      held.estimated += estimated
      held.costs.push(cost)
      held.sessions.add(row)
    }
    const name = rows.a || rows.b ? sessionName(session.title, session) : undefined
    for (const side of ['a', 'b'] as const) if (rows[side]) sessions[side].push(name ? { ...rows[side], name } : rows[side])
  }
  // The helpers of a session neither model answered in are no part of this.
  const topOf = topsOf(all)
  const unplaced = lost.filter(helper => { const top = topOf(helper); return !top || compared.has(top) })
    .flatMap(helper => helper.turns).flatMap(turn => turn.assistantCalls).reduce((sum, call) => sum + call.costUSD, 0)
  const list = (side: 'a' | 'b') => ({ count: sessions[side].length, list: sessions[side].sort((x, y) => y.startedAt.localeCompare(x.startedAt)).slice(0, MAX_SESSIONS) })
  return {
    kinds: [...new Set([...kinds.a.keys(), ...kinds.b.keys()])]
      .map(category => ({ category, name: CATEGORY_LABELS[category as keyof typeof CATEGORY_LABELS] ?? category, a: costsOf(kinds.a.get(category)), b: costsOf(kinds.b.get(category)) }))
      .sort((x, y) => y.a.prompts + y.b.prompts - x.a.prompts - x.b.prompts || x.category.localeCompare(y.category)),
    sessions: { a: list('a'), b: list('b') },
    unplaced,
  }
}

/// The name of a model as every other report writes it. Two ids can share one.
export const withNames = <T extends { model: string }>(models: T[]): Array<T & { name: string }> => models.map(model => ({ ...model, name: modelRowKey(model.model) }))
