import { addSliceInto, emptyModelStats, projectDayKey, type DailyEntry, type ModelDayStats, type ProviderDaySlice } from '../daily-cache.js'
import { aggregateProjectsIntoDays, dateKey, emptyEntry, emptySlice } from '../day-aggregator.js'
import { extractCoreTools } from '../parser.js'
import { callBillableOutputTokens } from '../session-output.js'
import type { ProjectSummary } from '../types.js'

type Dimension = Record<string, ModelDayStats>
type Boundary = {
  anchor: string
  category: string
  editTurns: number
  oneShotTurns: number
  parts: { date: string; cost: number; savingsUSD: number }[]
}
export type StatusDay = DailyEntry & {
  byTool: Dimension
  byCategory: Dimension
  byProject: Dimension
  boundary?: Boundary[]
}

function statusDay(day: DailyEntry): StatusDay {
  return { ...day, byTool: Object.create(null), byCategory: Object.create(null), byProject: Object.create(null) }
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
  for (const project of projects) for (const session of project.sessions) {
    const key = projectDayKey(session.project, project.projectPath)
    for (const turn of session.turns) {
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
      if (parts.size < 2) continue
      // Only a partial turn changes its anchor. Keep the small cross-midnight
      // split beside each affected day so a range never needs adjacent detail.
      const boundary: Boundary = {
        anchor: dateKey(turn.timestamp || turn.assistantCalls[0]!.timestamp), category: turn.category,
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

export function mergeStatusDays(days: StatusDay[], from = '', to = '9999-12-31'): StatusDay[] {
  const merged = new Map<string, StatusDay>()
  for (const day of days) {
    let target = merged.get(day.date)
    if (!target) {
      target = statusDay(emptyEntry(day.date))
      merged.set(day.date, target)
    }
    addDay(target, day)
    for (const turn of day.boundary ?? []) {
      const kept = turn.parts.filter(part => part.date >= from && part.date <= to)
      if (kept.length === turn.parts.length) continue
      for (const slice of [target, target.providers.claude]) {
        if (day.date === turn.anchor) adjustTurn(slice, turn, turn.parts, -1)
        if (day.date === kept[0]?.date) adjustTurn(slice, turn, kept, 1)
      }
    }
    for (const dim of ['byTool', 'byCategory', 'byProject'] as const) {
      for (const [key, totals] of Object.entries(day[dim])) add(target[dim], key, totals)
    }
  }
  return [...merged.values()].sort((a, b) => a.date.localeCompare(b.date))
}
