/// Where the money went: by project, model, tool, kind of work or branch.

import { type PeriodView, rowsByTokens, type SplitRow, type TokenKinds, type Tokens } from '../data/period.js'
import { compact, percent } from '../draw/numbers.js'
import { type Column, list, panel, type PanelOptions } from '../draw/parts.js'
import type { Area } from '../draw/screen.js'
import { makerTone, type Tone, workTone } from '../draw/theme.js'
import type { Action, SplitId } from '../state.js'
import { amount, byTokens, type Context, fullSize, inCost, knowsModels, shownPeriod, shownReport, sizeOf, sizeText, sizeTone, waiting } from './context.js'

export const SPLIT_TITLES: Record<SplitId, string> = { project: 'By project', model: 'By model', tool: 'By tool', work: 'By activity', branch: 'By branch' }
export const SPLIT_TONES: Record<SplitId, Tone> = { project: 'green', model: 'purple', tool: 'teal', work: 'amber', branch: 'violet' }

/// The splits a session can be filtered by.
type Filterable = 'project' | 'model' | 'tool'
export const isFilterable = (split: SplitId): split is Filterable => split === 'project' || split === 'model' || split === 'tool'

export const splitRowName = (row: SplitRow): string => row.name === null ? 'Not recorded' : row.project ? `${row.name}  ${row.project}` : row.name
export const splitRowId = (split: SplitId, row: SplitRow): string => `${split}:${row.name}:${row.project ?? ''}`
export const canFilter = (split: SplitId, row: SplitRow): split is Filterable => isFilterable(split) && row.name !== null && row.key !== null

const TREND_COLUMNS = 10
const ONE_SHOT = '1-shot'
const speedText = (speed: number): string => speed.toFixed(1)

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

const KIND_HEADS: Array<[head: string, kind: keyof TokenKinds, leaves: number]> = [['in', 'input', 4], ['out', 'output', 5], ['cached', 'read', 6], ['written', 'written', 8]]
/// The four kinds a sum of tokens is made of, as columns of a table.
export const kindColumns = <Row extends { tokens: Tokens | null }>(rows: Row[]): Array<Column<Row>> => rows.some(row => row.tokens?.kinds)
  ? KIND_HEADS.map(([head, kind, leaves]) => ({ head, leaves, text: row => row.tokens?.kinds ? compact(row.tokens.kinds[kind]) : '' })) : []

/// The rows of a split as they are counted now. Nobody counts tokens by kind of work, so those stay in dollars.
export function splitRowsOf(ctx: Context, period: PeriodView, split: SplitId): { rows: SplitRow[]; ctx: Context } {
  const rows = byTokens(ctx) ? rowsByTokens(period, split) : null
  return rows ? { rows, ctx } : { rows: period.rows[split], ctx: inCost(ctx) }
}

export type SplitOptions = {
  tabs?: PanelOptions['tabs']
  /// The whole table, with change, trend and share. Without it a row is a bar, a name, its figures as far as they fit, and its cost.
  heads?: boolean
  note?: string
  trend?: boolean
  barRoom?: number
  /// Set on Breakdown: a click shows the details beside the list instead of leaving the page.
  chosen?: string
}

/// What the old dashboard has beside each row. The figure that says most stays longest when there is little room.
function figureColumns(ctx: Context, period: PeriodView, split: SplitId): Array<Column<SplitRow>> {
  const known = <Value>(value: Value | null | undefined, text: (value: Value) => string): string => value == null ? '' : text(value)
  const oneShot = (of: (row: SplitRow) => number | null | undefined): Column<SplitRow> => ({ head: ONE_SHOT, leaves: 4, text: row => known(of(row), percent), tone: row => of(row) === 1 ? 'green' : 'sub' })
  const report = shownReport(ctx)
  if (split === 'model') {
    const of = (row: SplitRow) => period.models.get(row.name ?? '')
    return [{ head: 'tok/s', leaves: 7, text: row => known(report?.speed.get(row.name ?? ''), speedText) }, { head: 'calls', leaves: 6, text: row => known(of(row)?.calls, compact) }, { head: 'cache', leaves: 5, text: row => known(of(row)?.cached, percent) }, oneShot(row => of(row)?.firstTime)]
  }
  if (split === 'work') {
    const of = (row: SplitRow) => period.work.get(row.name ?? '')
    return [{ head: 'prompts', leaves: 5, text: row => known(of(row)?.prompts, compact) }, oneShot(row => of(row)?.firstTime)]
  }
  if (split !== 'project') return []
  const overhead: Column<SplitRow> = { head: 'overhead', leaves: 7, text: row => known(report?.overhead.get(row.key ?? ''), compact) }
  // Only when every session is listed do those of a project add up.
  if (period.sessionCount !== period.sessionList.length) return [overhead]
  const counts = new Map<string | null, number>()
  for (const { project } of period.sessionList) counts.set(project, (counts.get(project) ?? 0) + 1)
  const of = (row: SplitRow) => row.name === null ? undefined : counts.get(row.name)
  return [
    overhead,
    { head: 'sessions', leaves: 6, text: row => known(of(row), compact) },
    { head: 'each', leaves: 5, text: row => known(of(row), sessions => row.cost ? amount(ctx, { ...row, cost: row.cost / sessions }, 0) : '') },
  ]
}

export function splitPanel(given: Context, area: Area, split: SplitId, options: SplitOptions = {}): { bar: number } {
  const { screen, state } = given, period = shownPeriod(given), picking = options.chosen !== undefined
  const { rows, ctx } = period ? splitRowsOf(given, period, split) : { rows: [], ctx: given }, inTokens = byTokens(ctx)
  const note = options.note ?? (byTokens(given) && !inTokens && rows.length ? 'cost' : '')
  const more = { action: { do: 'go', page: 'breakdown', tab: split } as const, tip: `Open ${SPLIT_TITLES[split].toLowerCase()}` }
  const room = panel(screen, area, SPLIT_TONES[split], options.tabs ? { tabs: options.tabs, note } : { note, title: SPLIT_TITLES[split], open: more })
  if (!period) { waiting(ctx, room, `period:${state.period}`); return { bar: 0 } }
  if (byTokens(given) && !inTokens && split === 'project' && !knowsModels(ctx, period)) { waiting(ctx, room, `details:${period.id}`); return { bar: 0 } }
  if (!rows.length) { screen.put(room.x, room.y, screen.cut('Nothing used in this time', room.w), 'sub'); return { bar: 0 } }

  const most = Math.max(...rows.map(row => sizeOf(ctx, row) ?? 0), 0.01), heads = options.heads, all = inTokens ? rows.reduce((sum, row) => sum + (row.tokens?.sum ?? 0), 0) : period.cost
  const details: Array<Column<SplitRow>> = [
    ...(inTokens ? kindColumns(rows) : [{ text: (row: SplitRow) => changeText(ctx, row), leaves: 2, head: period.change ? 'change' : undefined }]),
    ...(options.trend && !inTokens ? [{ text: (row: SplitRow) => trendText(row.trend, screen.chars.eighths), leaves: 3, head: 'trend', tone: 'blue' as const }] : []),
    // Each cost is rounded on its own, so all of it can be a hair less than the total.
    { text: row => { const size = sizeOf(ctx, row); return size === null || !all ? '?' : percent(all - size < 0.005 ? 1 : size / all) }, leaves: 1, head: 'share' },
  ]
  const columns: Array<Column<SplitRow>> = [
    ...(inTokens ? [] : figureColumns(ctx, period, split)),
    ...(heads ? details : []),
    { text: row => sizeText(ctx, row, room.w), tone: row => sizeTone(ctx, row), head: ctx.state.unit },
  ]
  return list(screen, room, rows, {
    id: `${state.page}-${split}`, scroll: state.scroll[`${state.page}-${split}`] ?? 0, columns, heads: true, barRoom: options.barRoom, more,
    name: splitRowName,
    rowId: row => splitRowId(split, row),
    nameTone: row => row.name === null || row.key === null ? 'sub' : split === 'work' ? workTone(row.name) : 'ink',
    bar: row => (sizeOf(ctx, row) ?? 0) / most,
    dot: split === 'model' || split === 'tool' ? row => makerTone(row.name ?? '') : undefined,
    chosen: picking ? row => splitRowId(split, row) === options.chosen : undefined,
    open: row => ({ action: splitAction(split, row, picking), tip: (picking || !canFilter(split, row) ? splitRowName(row) : `Sessions of ${row.name}`) + fullSize(ctx, row) }),
  })
}

function splitAction(split: SplitId, row: SplitRow, picking: boolean): Action {
  if (picking) return { do: 'pick', id: splitRowId(split, row) }
  return canFilter(split, row) ? { do: 'go', page: 'sessions', filter: { [split]: row.name! } } : { do: 'go', page: 'breakdown', tab: split, pick: splitRowId(split, row) }
}

export type Fact = [value: string, words: string]

/// What today's dashboard prints beside each row. Only what is known: a fact without a figure is left out.
export function splitFacts(ctx: Context, period: PeriodView, split: SplitId, row: SplitRow, count: (value: number) => string): Fact[] {
  const facts: Fact[] = [], name = row.name ?? ''
  const model = split === 'model' ? period.models.get(name) : undefined, work = split === 'work' ? period.work.get(name) : undefined
  if (model?.calls != null) facts.push([count(model.calls), 'calls'])
  if (model?.cached != null) facts.push([percent(model.cached), 'from cache'])
  if (work) facts.push([count(work.prompts), 'prompts'])
  const firstTime = model?.firstTime ?? work?.firstTime
  if (firstTime != null) facts.push([percent(firstTime), ONE_SHOT])
  const report = shownReport(ctx), speed = split === 'model' ? report?.speed.get(name) : undefined, overhead = split === 'project' ? report?.overhead.get(row.key ?? '') : undefined
  if (speed) facts.push([speedText(speed), 'tokens a second'])
  if (overhead) facts.push([`~${compact(overhead)}`, 'tokens before the first prompt'])
  return facts
}
