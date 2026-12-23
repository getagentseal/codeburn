import { t } from '../../i18n'
import { shortenProjectPath } from '../../lib/format'
import type { IncludedRow } from '../../lib/investigation'
import { localDateKey } from '../../lib/period'
import type { SessionRow, YieldCategory, YieldJsonReport } from '../../lib/types'
import { sessionRowKey } from '../../sections/Sessions'
import { unnamedText } from '../text'

// --- what became of the work ---

export type Outcome = 'committed' | 'notShipped' | 'reverted' | 'unclear'
export const OUTCOMES: readonly Outcome[] = ['committed', 'notShipped', 'reverted', 'unclear']
export const OUTCOME_OF: Record<YieldCategory, Outcome> = { productive: 'committed', abandoned: 'notShipped', reverted: 'reverted', ambiguous: 'unclear', untracked: 'unclear' }

export type Results = Map<string, YieldJsonReport['details'][number]>

export function resultsOf(report: YieldJsonReport | null): Results | null {
  return report && new Map(report.details.flatMap(detail => [[detail.sessionId, detail], [`${detail.project}\0${detail.sessionId}`, detail]]))
}

export const resultOf = (results: Results, row: Pick<SessionRow, 'project' | 'sessionId'>) => results.get(`${row.project}\0${row.sessionId}`) ?? results.get(row.sessionId)

export function outcomeOf(results: Results | null, row: Pick<SessionRow, 'project' | 'sessionId'>): Outcome | null {
  const found = results && resultOf(results, row)
  return found ? OUTCOME_OF[found.category] : null
}

// --- one session's words ---

export type ToolName = (provider: string) => string

export const projectOf = (row: SessionRow) => row.place?.name ?? shortenProjectPath(row.project, 2)
export const projectKey = (row: SessionRow) => row.place?.key ?? row.project

/** Its own title, else what was asked first, else where it ran. */
export function nameOf(row: SessionRow, tool: ToolName): string {
  return row.title || row.opening || unnamedText(row.sessionId, tool(row.provider), projectOf(row))
}

/** One key for each row. The days of an imported bill all have the same id. */
export function rowKeys(rows: SessionRow[]): Map<SessionRow, string> {
  const copies = new Map<string, number>(), used = new Set<string>()
  for (const row of rows) copies.set(sessionRowKey(row), (copies.get(sessionRowKey(row)) ?? 0) + 1)
  return new Map(rows.map(row => {
    const plain = sessionRowKey(row)
    let key = copies.get(plain)! > 1 ? `${plain}\0${row.startedAt}` : plain
    while (used.has(key)) key += '+'
    used.add(key)
    return [row, key]
  }))
}

export const allTokens = (row: SessionRow) => row.inputTokens + row.outputTokens + row.cacheReadTokens + row.cacheWriteTokens

/** Prompts of the session itself: its helpers' are in `turns` as well. */
export const ownPrompts = (row: SessionRow) => row.turns - (row.subagents ?? []).reduce((sum, child) => sum + child.turns, 0)

export function dayKey(iso: string): string | null {
  const when = new Date(iso)
  return Number.isNaN(when.getTime()) ? null : localDateKey(when)
}

/** The middle cost of the project's sessions. Under five it says nothing. */
export function typicalIn(rows: SessionRow[], row: SessionRow): number | null {
  const costs = rows.filter(other => projectKey(other) === projectKey(row) && other.cost > 0).map(other => other.cost).sort((a, b) => a - b)
  if (costs.length < 5) return null
  const half = costs.length >> 1
  return costs.length % 2 ? costs[half]! : (costs[half - 1]! + costs[half]!) / 2
}

export function searchRows(entries: IncludedRow[], query: string, tool: ToolName): IncludedRow[] {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (words.length === 0) return entries
  return entries.filter(({ row }) => {
    const text = [nameOf(row, tool), row.project, projectOf(row), row.sessionId, tool(row.provider), ...row.models, ...row.branches ?? [], ...(row.subagents ?? []).flatMap(child => [child.title ?? '', child.opening ?? '', child.sessionId])].join('\n').toLowerCase()
    return words.every(word => text.includes(word))
  })
}

// --- order ---

export const COLUMNS = ['title', 'recent', 'turns', 'tokens', 'cache', 'result', 'cost'] as const
export type Column = typeof COLUMNS[number]
export type Sort = { by: Column; up: boolean }

/** The saved text comes from any version of the app. */
export function readSort(text: string): Sort {
  const [by, way] = text.split(':')
  const known = COLUMNS.find(column => column === by)
  return known ? { by: known, up: way === 'up' } : { by: 'cost', up: false }
}

/** A click on a column: names start at A, numbers with the largest, and a second click turns it around. */
export function sortText(sort: Sort, clicked: Column): string {
  const up = sort.by === clicked ? !sort.up : clicked === 'title' || clicked === 'result'
  return up ? `${clicked}:up` : clicked
}

export function sortRows(entries: IncludedRow[], sort: Sort, results: Results | null, tool: ToolName): IncludedRow[] {
  const began = new Map(entries.map(({ row }) => [row, new Date(row.startedAt).getTime() || 0]))
  const value = ({ row, cost }: IncludedRow): number | string => {
    switch (sort.by) {
      case 'title': return nameOf(row, tool).toLowerCase()
      case 'recent': return began.get(row)!
      case 'turns': return ownPrompts(row)
      case 'tokens': return allTokens(row)
      case 'cache': return row.cacheHitPercent ?? -1
      case 'result': { const outcome = outcomeOf(results, row); return outcome ? OUTCOMES.indexOf(outcome) : OUTCOMES.length }
      case 'cost': return cost
    }
  }
  const values = new Map(entries.map(entry => [entry, value(entry)]))
  const order = (a: number | string, b: number | string) => typeof a === 'string' ? a.localeCompare(b as string) : a - (b as number)
  return [...entries].sort((a, b) => order(values.get(a)!, values.get(b)!) * (sort.up ? 1 : -1) || b.cost - a.cost || began.get(b.row)! - began.get(a.row)!)
}

// --- groups ---

export const GROUPS = ['none', 'tool', 'project', 'day'] as const
export type Group = typeof GROUPS[number]
export type RowGroup = { key: string; entries: IncludedRow[]; cost: number }

/** Days with the newest first, everything else with the costliest first. Rows keep their order. */
export function groupRows(entries: IncludedRow[], by: Group): RowGroup[] {
  const groups = new Map<string, RowGroup>()
  for (const entry of entries) {
    const key = by === 'tool' ? entry.row.provider : by === 'project' ? projectKey(entry.row) : by === 'day' ? dayKey(entry.row.startedAt) ?? '' : ''
    const group = groups.get(key) ?? { key, entries: [], cost: 0 }
    group.entries.push(entry)
    group.cost += entry.cost
    groups.set(key, group)
  }
  return [...groups.values()].sort((a, b) => by === 'day' ? (a.key < b.key ? 1 : -1) : b.cost - a.cost || a.key.localeCompare(b.key))
}

/** The first `count` rows, in their groups. */
export function firstRows(groups: RowGroup[], count: number): Array<{ group: RowGroup; entries: IncludedRow[] }> {
  let left = count
  return groups.flatMap(group => {
    const entries = group.entries.slice(0, Math.max(0, left))
    left -= entries.length
    return entries.length ? [{ group, entries }] : []
  })
}
