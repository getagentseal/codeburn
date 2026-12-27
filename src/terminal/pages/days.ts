/// Breakdown, Day: every day of a period with its exact cost, or every hour of one day, and what was done in it.

import { dayBeside } from '../data/data.js'
import { foldRuns, inBucket, type PeriodView, type Tokens, unpricedSessions } from '../data/period.js'
import { count, dateOf, percent } from '../draw/numbers.js'
import { type Column, list, panel, type PanelOptions } from '../draw/parts.js'
import type { Area } from '../draw/screen.js'
import { atLeast, bucketName, byTokens, type Context, fullSize, sizeOf, sizeText, sizeTone, WIDTH } from '../panels/context.js'
import { sessionPanel } from '../panels/sessions.js'
import { kindColumns } from '../panels/splits.js'
import type { Action, BucketId } from '../state.js'

/// `id` is null for what lies before the first day CodeBurn keeps by itself.
type Row = { id: BucketId | null; name: string; cost: number | null; tokens: Tokens | null; calls: number | null; atLeast?: boolean }

const LIST = 'breakdown-day', LOWEST_LIST = 6

export function dayRows(ctx: Context, period: PeriodView): Row[] {
  const unpriced = unpricedSessions(period)
  return usedRows(ctx, period).map(row => {
    const atLeast = row.id === null ? period.atLeast : unpriced.some(session => inBucket(session, row.id!, period.to))
    return { ...row, cost: atLeast ? row.cost || null : row.cost, atLeast }
  })
}

function usedRows(ctx: Context, period: PeriodView): Array<Row & { cost: number }> {
  if (period.unit === 'hour') {
    return [...period.buckets.map(({ id, cost, tokens }) => ({ id, name: bucketName(period, id), cost, tokens })), { id: null, name: 'At an unknown hour', cost: period.unplaced, tokens: period.unplacedTokens }]
      .filter(({ cost, tokens }) => cost >= 0.005 || tokens >= 1).map(row => ({ ...row, tokens: row.tokens ? { sum: row.tokens, kinds: null } : null, calls: null }))
  }
  const days = [...ctx.data.daily].filter(([day, { cost, tokens }]) => day >= period.from && day <= period.to && (cost > 0 || tokens === null || tokens.sum > 0)), otherYear = period.from.slice(0, 4) !== period.to.slice(0, 4) || dateOf(period.to).getFullYear() !== ctx.now.getFullYear()
  const rows = days.map(([day, use]) => ({ id: day, name: bucketName({ ...period, unit: 'day' }, day) + (otherYear ? ` ${day.slice(0, 4)}` : ''), ...use })).reverse()
  const missing = period.cost - days.reduce((sum, [, { cost }]) => sum + cost, 0), { input, output, read, written } = period.tokens, isKept = days.every(([, use]) => use.tokens)
  const tokens = Math.max(0, input + output + read + written - days.reduce((sum, [, use]) => sum + (use.tokens?.sum ?? 0), 0))
  return missing >= 0.005 && days.length ? [...rows, { id: null, name: 'Before these days', cost: missing, tokens: isKept ? { sum: tokens, kinds: null } : null, calls: null }] : rows
}

export function dayPage(ctx: Context, area: Area, period: PeriodView, tabs: PanelOptions['tabs']): void {
  const { screen, state, data } = ctx, rows = dayRows(ctx, period), side = area.w >= WIDTH.roomy, id = (row: Row): string => `day:${row.id}`
  const chosen = rows.find(row => id(row) === state.pick) ?? rows[0], most = Math.max(...rows.map(row => sizeOf(ctx, row) ?? 0), 0.01), all = byTokens(ctx) && rows.some(row => !row.tokens) ? 0 : rows.reduce((sum, row) => sum + (sizeOf(ctx, row) ?? 0), 0)
  const table: Area = side ? { ...area, w: Math.floor(area.w * 0.6) } : { ...area, h: Math.max(LOWEST_LIST, Math.floor(area.h * 0.55)) }
  const room = panel(screen, table, 'blue', { tabs, note: byTokens(ctx) ? '' : atLeast(ctx, period.atLeast) + data.money.full(period.cost) })
  const details: Array<Column<Row>> = [
    ...(byTokens(ctx) ? kindColumns(rows) : [{ text: (row: Row) => row.calls === null ? '' : count(row.calls), leaves: 2, head: rows.some(row => row.calls !== null) ? 'calls' : undefined }]),
    { text: row => { const size = sizeOf(ctx, row); return size === null || !all ? '?' : percent(size / all) }, leaves: 1, head: 'share' },
  ]
  list(screen, room, rows, {
    id: LIST, scroll: state.scroll[LIST] ?? 0, heads: true, barRoom: 16, name: row => row.name, rowId: id, nameTone: row => row.id === null ? 'sub' : 'ink', bar: row => (sizeOf(ctx, row) ?? 0) / most, chosen: row => row === chosen,
    columns: [...details, { text: row => sizeText(ctx, row, room.w), tone: row => sizeTone(ctx, row), head: state.unit }],
    open: row => ({ action: { do: 'pick', id: id(row) }, tip: row.name + fullSize(ctx, row) }),
  })
  if (!chosen || chosen.id === null) return
  const bucket = chosen.id, day = typeof bucket === 'string' ? dayBeside(data, bucket, 0) : null, own = foldRuns(period.sessionList.filter(session => inBucket(session, bucket, period.to))).sort((a, b) => (sizeOf(ctx, b) ?? -1) - (sizeOf(ctx, a) ?? -1))
  const open: Action = day ? { do: 'go', page: 'overview', period: day } : { do: 'go', page: 'sessions', period: period.id, bucket }
  sessionPanel(ctx, side ? { ...area, x: area.x + table.w, w: area.w - table.w } : { ...area, y: area.y + table.h, h: area.h - table.h }, {
    id: 'day-sessions', rows: own, title: chosen.name, open: { action: open, tip: `Open ${chosen.name}` }, note: sizeText(ctx, chosen) + (byTokens(ctx) ? ' tokens' : ''),
  })
}
