import { addSliceInto, emptyModelStats, projectDayKey, type DailyEntry, type ModelDayStats, type ProviderDaySlice } from '../daily-cache.js'
import { aggregateProjectsIntoDays, dateKey, emptyEntry, emptySlice } from '../day-aggregator.js'
import { aggregateModelEfficiency } from '../model-efficiency.js'
import { extractCoreTools } from '../parser.js'
import { callBillableOutputTokens } from '../session-output.js'
import { aggregateModelTaskTurns } from '../telemetry-snapshot.js'
import type { ClassifiedTurn, DateRange, ProjectSummary } from '../types.js'
import type { SessionPart } from './status-sessions.js'

type Dimension = Record<string, ModelDayStats>
type Boundary = {
  anchor: string
  category: string
  editTurns: number
  oneShotTurns: number
  parts: { date: string; cost: number; savingsUSD: number }[]
}
type Sums = Record<string, Record<string, number | string>>
export type StatusDay = DailyEntry & {
  byTool: Dimension
  byCategory: Dimension
  byProject: Dimension
  efficiency: Sums
  modelTasks: Sums
  // Turns with calls on several days, whole, so a range takes exactly its own calls.
  spans: Record<string, ClassifiedTurn>
  boundary?: Boundary[]
  session?: SessionPart
}

export function statusDay(day: DailyEntry): StatusDay {
  return {
    ...day, byTool: Object.create(null), byCategory: Object.create(null), byProject: Object.create(null),
    efficiency: Object.create(null), modelTasks: Object.create(null), spans: Object.create(null),
  }
}

export type TurnFacts = { efficiency: Sums; modelTasks: Sums }
/// The selected dates of a range: `--days` can leave gaps inside it.
export type InSelection = (date: string) => boolean
const efficiencySums = ['editTurns', 'oneShotTurns', 'retries', 'retriedTurns', 'editCostUSD', 'retriedEditCostUSD'] as const

// The turn-level payload fields, from the same functions the session path runs.
export function turnFacts(turns: ClassifiedTurn[]): TurnFacts {
  const projects = [{ sessions: [{ turns }] }] as unknown as ProjectSummary[]
  const efficiency: Sums = Object.create(null)
  for (const [model, stats] of aggregateModelEfficiency(projects)) {
    efficiency[model] = Object.fromEntries(efficiencySums.map(key => [key, stats[key]]))
  }
  const modelTasks: Sums = Object.create(null)
  for (const row of aggregateModelTaskTurns(projects)) modelTasks[`${row.model}\u0000${row.category}`] = row
  return { efficiency, modelTasks }
}

function addSums(target: Sums, source: Sums) {
  for (const [key, row] of Object.entries(source)) {
    const into = target[key]
    if (!into) {
      target[key] = { ...row }
      continue
    }
    for (const [field, value] of Object.entries(row)) if (typeof value === 'number') (into[field] as number) += value
  }
}

/// Turn facts for a range: whole days summed, multi-day turns sliced to the range.
export function rangeTurnFacts(days: StatusDay[], range?: DateRange, inSelection?: InSelection): TurnFacts {
  const facts: TurnFacts = { efficiency: Object.create(null), modelTasks: Object.create(null) }
  const spans = new Map<string, ClassifiedTurn>()
  for (const day of days) {
    if (inSelection && !inSelection(day.date)) continue
    addSums(facts.efficiency, day.efficiency)
    addSums(facts.modelTasks, day.modelTasks)
    for (const [key, turn] of Object.entries(day.spans)) spans.set(key, turn)
  }
  const sliced = [...spans.values()].flatMap(turn => {
    const calls = range || inSelection ? turn.assistantCalls.filter(call => {
      const time = new Date(call.timestamp)
      return (!range || (time >= range.start && time <= range.end)) && (!inSelection || inSelection(dateKey(call.timestamp)))
    }) : turn.assistantCalls
    if (!calls.length) return []
    return [calls.length === turn.assistantCalls.length ? turn : { ...turn, assistantCalls: calls, timestamp: calls[0]!.timestamp }]
  })
  const partial = turnFacts(sliced)
  addSums(facts.efficiency, partial.efficiency)
  addSums(facts.modelTasks, partial.modelTasks)
  return facts
}

function add(target: Dimension, key: string, value: ModelDayStats) {
  const row = target[key] ??= emptyModelStats()
  row.calls += value.calls
  row.cost += value.cost
  row.savingsUSD += value.savingsUSD
  row.inputTokens += value.inputTokens
  row.outputTokens += value.outputTokens
  row.cacheReadTokens += value.cacheReadTokens
  row.cacheWriteTokens += value.cacheWriteTokens
}

export function buildStatusDays(projects: ProjectSummary[], continuation = false): StatusDay[] {
  const days = aggregateProjectsIntoDays(projects).map(statusDay)
  const byDate = new Map(days.map(day => [day.date, day]))

  if (continuation) {
    // The closed prefix already owns the session, including its project counts.
    for (const day of days) for (const slice of [day, ...Object.values(day.providers)]) {
      slice.sessions = 0
      for (const project of Object.values(slice.projects ?? {})) project.sessions = 0
    }
  }
  const single = new Map<string, ClassifiedTurn[]>()
  for (const project of projects) for (const session of project.sessions) {
    const key = projectDayKey(session.project, project.projectPath)
    for (const [index, turn] of session.turns.entries()) {
      const dates = new Set(turn.assistantCalls.map(call => dateKey(call.timestamp)))
      if (dates.size === 1) {
        const date = [...dates][0]!
        single.set(date, [...single.get(date) ?? [], turn])
      } else for (const date of dates) byDate.get(date)!.spans[`${key}\u0000${session.sessionId}\u0000${index}`] = turn
      const parts = new Map<string, Boundary['parts'][number]>()
      for (const call of turn.assistantCalls) {
        const day = byDate.get(dateKey(call.timestamp)) ?? byDate.get(dateKey(turn.timestamp))!
        const totals = {
          calls: 1, cost: call.costUSD, savingsUSD: call.savingsUSD ?? 0,
          inputTokens: call.usage.inputTokens, outputTokens: callBillableOutputTokens(call),
          cacheReadTokens: call.usage.cacheReadInputTokens, cacheWriteTokens: call.usage.cacheCreationInputTokens,
        }
        const part = parts.get(day.date) ?? { date: day.date, cost: 0, savingsUSD: 0 }
        part.cost += totals.cost
        part.savingsUSD += totals.savingsUSD
        parts.set(day.date, part)
        add(day.byProject, key, totals)
        add(day.byCategory, turn.category, totals)
        for (const tool of extractCoreTools(call.tools)) add(day.byTool, tool, totals)
      }
      const anchor = dateKey(turn.timestamp || turn.assistantCalls[0]!.timestamp)
      if (parts.size < 2 && (!parts.size || parts.has(anchor))) continue
      // Only a partial turn changes its anchor. Keep the small cross-midnight
      // split beside each affected day so a range never needs adjacent detail.
      const boundary: Boundary = {
        anchor, category: turn.category,
        editTurns: Number(turn.hasEdits), oneShotTurns: Number(turn.hasEdits && !turn.retries),
        parts: [...parts.values()],
      }
      for (const date of new Set([boundary.anchor, ...parts.keys()])) {
        const day = byDate.get(date)!
        day.boundary ??= []
        day.boundary.push(boundary)
      }
    }
  }
  for (const [date, turns] of single) Object.assign(byDate.get(date)!, turnFacts(turns))
  return days
}

export function addDay(target: DailyEntry, day: DailyEntry) {
  addSliceInto(target, day)
  for (const [name, slice] of Object.entries(day.providers)) {
    addSliceInto(target.providers[name] ??= emptySlice(), slice)
  }
}

function adjustTurn(slice: ProviderDaySlice, turn: Boundary, parts: Boundary['parts'], sign: number) {
  const categories = slice.categories!
  const row = categories[turn.category] ??= { cost: 0, savingsUSD: 0, turns: 0, editTurns: 0, oneShotTurns: 0 }
  row.turns += sign
  row.editTurns += sign * turn.editTurns
  row.oneShotTurns += sign * turn.oneShotTurns
  slice.editTurns! += sign * turn.editTurns
  slice.oneShotTurns! += sign * turn.oneShotTurns
  for (const part of parts) {
    row.cost += sign * part.cost
    row.savingsUSD += sign * part.savingsUSD
  }
  if (!row.turns) delete categories[turn.category]
}

export function mergeStatusDays(days: StatusDay[], from = '', to = '9999-12-31', inSelection?: InSelection): StatusDay[] {
  const merged = new Map<string, StatusDay>()
  for (const day of days) {
    if (inSelection && !inSelection(day.date)) continue
    let target = merged.get(day.date)
    if (!target) {
      target = statusDay(emptyEntry(day.date))
      merged.set(day.date, target)
    }
    addDay(target, day)
    for (const turn of day.boundary ?? []) {
      const kept = turn.parts.filter(part => part.date >= from && part.date <= to && (!inSelection || inSelection(part.date)))
      if (kept.length === turn.parts.length) continue
      for (const slice of [target, ...Object.keys(day.providers).map(name => target!.providers[name]!)]) {
        if (day.date === turn.anchor) adjustTurn(slice, turn, turn.parts, -1)
        if (day.date === kept[0]?.date) adjustTurn(slice, turn, kept, 1)
      }
    }
    for (const dim of ['byTool', 'byCategory', 'byProject'] as const) {
      for (const [key, totals] of Object.entries(day[dim])) add(target[dim], key, totals)
    }
    addSums(target.efficiency, day.efficiency)
    addSums(target.modelTasks, day.modelTasks)
    Object.assign(target.spans, day.spans)
  }
  return [...merged.values()].sort((a, b) => a.date.localeCompare(b.date))
}

/// `mergeStatusDays(settled + fresh)` from the settled days merged once: only
/// the dates fresh rows touch merge again. Callers rewrite a day's project rows
/// and push days, so each day and its provider slices are copied, not shared.
export function overlayStatusDays(merged: StatusDay[], settled: StatusDay[], fresh: StatusDay[], from = '', to = '9999-12-31'): StatusDay[] {
  const dates = new Set(fresh.map(day => day.date))
  const touched = mergeStatusDays([...settled.filter(day => dates.has(day.date)), ...fresh], from, to)
  const kept = merged.filter(day => !dates.has(day.date)).map(day => ({
    ...day, providers: Object.fromEntries(Object.entries(day.providers).map(([name, slice]) => [name, { ...slice }])),
  }))
  return [...kept, ...touched].sort((a, b) => a.date.localeCompare(b.date))
}
