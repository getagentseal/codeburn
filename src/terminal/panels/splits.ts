/// Where the money went: by project, model, tool, kind of work or branch.

import type { PeriodView, SplitRow } from '../data/period.js'
import { percent } from '../draw/numbers.js'
import { type Column, list, panel, type PanelOptions } from '../draw/parts.js'
import type { Area } from '../draw/screen.js'
import { makerTone, type Tone, workTone } from '../draw/theme.js'
import type { Action, SplitId } from '../state.js'
import { amount, type Context, fullAmount, shownPeriod, waiting } from './context.js'

export const SPLIT_TITLES: Record<SplitId, string> = { project: 'By project', model: 'By model', tool: 'By tool', work: 'By activity', branch: 'By branch' }
export const SPLIT_TONES: Record<SplitId, Tone> = { project: 'green', model: 'purple', tool: 'teal', work: 'amber', branch: 'violet' }

/// The splits a session can be filtered by.
type Filterable = 'project' | 'model' | 'tool'
export const isFilterable = (split: SplitId): split is Filterable => split === 'project' || split === 'model' || split === 'tool'

export const splitRowName = (row: SplitRow): string => row.name === null ? 'Not recorded' : row.project ? `${row.name}  ${row.project}` : row.name
export const splitRowId = (split: SplitId, row: SplitRow): string => `${split}:${row.name}:${row.project ?? ''}`
export const canFilter = (split: SplitId, row: SplitRow): split is Filterable => isFilterable(split) && row.name !== null && row.key !== null

const TREND_COLUMNS = 10

/// The bars of the chart, squeezed into ten characters.
export function trendText(trend: number[] | null, eighths: string): string {
  if (!trend?.length) return ''
  const columns = Array<number>(Math.min(TREND_COLUMNS, trend.length)).fill(0)
  trend.forEach((cost, i) => { columns[Math.floor(i * columns.length / trend.length)]! += cost })
  const most = Math.max(...columns)
  return most > 0 ? columns.map(cost => eighths[cost > 0 ? Math.max(1, Math.round(cost / most * 8)) : 0]).join('') : ''
}

export function changeText(ctx: Context, row: SplitRow): string {
  if (row.isNew) return 'new'
  if (row.change === null || row.cost === null) return ''
  const { chars } = ctx.screen
  return Math.abs(row.change) < 0.005 ? 'same' : `${row.change > 0 ? chars.up : chars.down} ${ctx.data.money.short(Math.abs(row.change))}`
}

export type SplitOptions = {
  tabs?: PanelOptions['tabs']
  heads?: boolean
  trend?: boolean
  barRoom?: number
  /// Set on Breakdown: a click shows the details beside the list instead of leaving the page.
  chosen?: string
}

export function splitPanel(ctx: Context, area: Area, split: SplitId, options: SplitOptions = {}): { bar: number } {
  const { screen, state } = ctx, period = shownPeriod(ctx), picking = options.chosen !== undefined
  const room = panel(screen, area, SPLIT_TONES[split], options.tabs ? { tabs: options.tabs } : { title: SPLIT_TITLES[split], open: { action: { do: 'go', page: 'breakdown', tab: split }, tip: `Open ${SPLIT_TITLES[split].toLowerCase()}` } })
  if (!period) { waiting(ctx, room, `period:${state.period}`); return { bar: 0 } }
  const rows = period.rows[split]
  if (!rows.length) { screen.put(room.x, room.y, screen.cut('Nothing used in this time', room.w), 'sub'); return { bar: 0 } }

  const most = Math.max(...rows.map(row => row.cost ?? 0), 0.01), heads = options.heads
  const columns: Array<Column<SplitRow>> = [
    { text: row => changeText(ctx, row), leaves: 2, head: period.change ? 'change' : undefined },
    ...(options.trend ? [{ text: (row: SplitRow) => trendText(row.trend, screen.chars.eighths), leaves: 3, head: 'trend', tone: 'blue' as const }] : []),
    // Each cost is rounded on its own, so all of it can be a hair less than the total.
    { text: row => row.cost === null || !period.cost ? '?' : percent(period.cost - row.cost < 0.005 ? 1 : row.cost / period.cost), leaves: 1, head: 'share' },
    { text: row => amount(ctx, row, room.w), tone: row => row.cost === null ? 'sub' : 'gold', head: 'cost' },
  ]
  return list(screen, room, rows, {
    id: `${state.page}-${split}`, scroll: state.scroll[`${state.page}-${split}`] ?? 0, columns, heads, barRoom: options.barRoom,
    name: splitRowName,
    rowId: row => splitRowId(split, row),
    nameTone: row => row.name === null || row.key === null ? 'sub' : split === 'work' ? workTone(row.name) : 'ink',
    bar: row => (row.cost ?? 0) / most,
    dot: split === 'model' || split === 'tool' ? row => makerTone(row.name ?? '') : undefined,
    chosen: picking ? row => splitRowId(split, row) === options.chosen : undefined,
    open: row => ({ action: splitAction(split, row, picking), tip: (picking || !canFilter(split, row) ? splitRowName(row) : `Sessions of ${row.name}`) + fullAmount(ctx, row.cost) }),
  })
}

function splitAction(split: SplitId, row: SplitRow, picking: boolean): Action {
  if (picking) return { do: 'pick', id: splitRowId(split, row) }
  return canFilter(split, row) ? { do: 'go', page: 'sessions', filter: { [split]: row.name! } } : { do: 'go', page: 'breakdown', tab: split, pick: splitRowId(split, row) }
}

export type Fact = [value: string, words: string]

/// What today's dashboard prints beside each row. Only what is known: a fact without a figure is left out.
export function splitFacts(period: PeriodView, split: SplitId, row: SplitRow, count: (value: number) => string): Fact[] {
  const facts: Fact[] = [], name = row.name ?? ''
  const model = split === 'model' ? period.models.get(name) : undefined, work = split === 'work' ? period.work.get(name) : undefined
  if (model?.calls != null) facts.push([count(model.calls), 'calls'])
  if (model?.cached != null) facts.push([percent(model.cached), 'from cache'])
  if (work) facts.push([count(work.prompts), 'prompts'])
  const firstTime = model?.firstTime ?? work?.firstTime
  if (firstTime != null) facts.push([percent(firstTime), 'right first time'])
  return facts
}
