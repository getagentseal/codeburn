import { addSliceInto, emptyModelStats, projectDayKey, type DailyEntry, type ModelDayStats } from '../daily-cache.js'
import { aggregateProjectsIntoDays, dateKey, emptyEntry, emptySlice } from '../day-aggregator.js'
import { extractCoreTools } from '../parser.js'
import { callBillableOutputTokens } from '../session-output.js'
import type { ProjectSummary } from '../types.js'

type Dimension = Record<string, ModelDayStats>
export type StatusDay = DailyEntry & { byTool: Dimension; byCategory: Dimension; byProject: Dimension }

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
    for (const turn of session.turns) for (const call of turn.assistantCalls) {
      const day = byDate.get(dateKey(call.timestamp)) ?? byDate.get(dateKey(turn.timestamp))!
      const totals = {
        calls: 1, cost: call.costUSD, savingsUSD: call.savingsUSD ?? 0,
        inputTokens: call.usage.inputTokens, outputTokens: callBillableOutputTokens(call),
        cacheReadTokens: call.usage.cacheReadInputTokens, cacheWriteTokens: call.usage.cacheCreationInputTokens,
      }
      add(day.byProject, key, totals)
      add(day.byCategory, turn.category, totals)
      for (const tool of extractCoreTools(call.tools)) add(day.byTool, tool, totals)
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

export function mergeStatusDays(days: StatusDay[]): StatusDay[] {
  const merged = new Map<string, StatusDay>()
  for (const day of days) {
    let target = merged.get(day.date)
    if (!target) {
      target = statusDay(emptyEntry(day.date))
      merged.set(day.date, target)
    }
    addDay(target, day)
    for (const dim of ['byTool', 'byCategory', 'byProject'] as const) {
      for (const [key, totals] of Object.entries(day[dim])) add(target[dim], key, totals)
    }
  }
  return [...merged.values()].sort((a, b) => a.date.localeCompare(b.date))
}
