/// What the agents did, and the smaller figures of today's dashboard.

import type { PeriodView } from '../data/period.js'
import { compact, count, duration, percent } from '../draw/numbers.js'
import { list, panel } from '../draw/parts.js'
import type { Area } from '../draw/screen.js'
import type { Tone } from '../draw/theme.js'
import type { Action } from '../state.js'
import { amount, atLeast, type Context, shownPeriod, shownReport, waiting } from './context.js'

type Measure = {
  title: string
  tone: Tone
  unit: string
  /// The payload stops after this many.
  cut?: number
  rows: (ctx: Context, period: PeriodView) => Row[] | null
}
type Row = { name: string; value: number; text: string; times?: string }

const calls = (rows: Array<{ name: string; calls: number }>): Row[] => rows.map(row => ({ name: row.name, value: row.calls, text: count(row.calls) }))
const costs = (ctx: Context, { atLeast }: PeriodView, rows: Array<{ name: string; cost: number; calls?: number }>): Row[] =>
  rows.map(row => ({ name: row.name, value: row.cost, text: amount(ctx, { cost: row.cost || !atLeast ? row.cost : null }, 0), times: row.calls === undefined ? undefined : `${count(row.calls)}x` }))

const MEASURES = {
  tools: { title: 'Agent tools', tone: 'teal', unit: 'calls', cut: 10, rows: (_, period) => calls(period.tools) },
  shell: { title: 'Shell commands', tone: 'amber', unit: 'calls', rows: ctx => { const report = shownReport(ctx); return report && calls(report.shell) } },
  servers: { title: 'MCP servers', tone: 'pink', unit: 'calls', cut: 10, rows: (_, period) => calls(period.servers) },
  skills: { title: 'Skills and agents', tone: 'violet', unit: 'cost', rows: (ctx, period) => costs(ctx, period, period.skills) },
  languages: { title: 'Languages', tone: 'orange', unit: 'answers', rows: ctx => { const report = shownReport(ctx); return report && calls(report.languages) } },
  tokens: {
    title: 'Tokens', tone: 'blue', unit: 'all tools', rows: (ctx, { tokens, tokensAtLeast: least }) => [['Read again', tokens.read], ['Kept for reuse', tokens.written], ['New input', tokens.input], ['Answers', tokens.output]]
      .map(([name, value]) => ({ name: name as string, value: value as number, text: least && !value ? '?' : atLeast(ctx, least) + compact(value as number) })),
  },
  accounts: { title: 'Claude accounts', tone: 'green', unit: 'cost', rows: (ctx, period) => costs(ctx, period, period.accounts.filter(account => account.cost > 0)) },
} satisfies Record<string, Measure>

export type MeasureId = keyof typeof MEASURES
const ACTION_MEASURES = ['tools', 'shell', 'servers', 'skills'] satisfies MeasureId[]
export const hasLanguages = (ctx: Context): boolean => Boolean(shownReport(ctx)?.languages.length)
export const actionMeasures = (ctx: Context): Array<typeof ACTION_MEASURES[number] | 'languages'> => hasLanguages(ctx) ? [...ACTION_MEASURES, 'languages'] : ACTION_MEASURES
export const OTHER_MEASURES: MeasureId[] = ['tokens', 'accounts']

export const measureTitle = (id: MeasureId): string => MEASURES[id].title

/// How many lines a measure has something for.
export const measureRows = (ctx: Context, id: MeasureId): number => { const period = shownPeriod(ctx), measure: Measure = MEASURES[id]; return period && measure.rows(ctx, period)?.length || 1 }

export function measurePanel(ctx: Context, area: Area, id: MeasureId, open?: { action: Action; tip: string }): void {
  const { screen, state } = ctx, measure: Measure = MEASURES[id], period = shownPeriod(ctx), rows = period && measure.rows(ctx, period), scroll = `measure-${id}`
  const room = panel(screen, area, measure.tone, { title: measure.title, open, note: rows?.length ? (!open && measure.cut && rows.length >= measure.cut ? `first ${measure.cut}, ` : '') + measure.unit : '' })
  if (!rows) { waiting(ctx, room, (id === 'shell' || id === 'languages') && period ? `report:${period.id}` : `period:${state.period}`); return }
  const most = Math.max(...rows.map(row => row.value), 0)
  if (!rows.length || (!most && !rows.some(row => row.times))) { screen.put(room.x, room.y, 'None used', 'sub'); return }
  list(screen, room, rows, {
    id: scroll, more: open, scroll: state.scroll[scroll] ?? 0, nameRoom: 8, name: row => row.name, bar: row => most ? row.value / most : 0,
    columns: [{ text: row => row.times ?? '', leaves: 1 }, { text: row => row.text, tone: measure.unit === 'cost' ? 'gold' : 'ink' }],
  })
}

export const WORKFLOW_ROWS = 4

export function workflowPanel(ctx: Context, area: Area): void {
  const { screen } = ctx, room = panel(screen, area, 'green', { title: 'How it went' }), period = shownPeriod(ctx)
  if (!period) { waiting(ctx, room, `period:${ctx.state.period}`); return }
  const { corrections, correctionRate, firstEditMinutes, reworked, priced } = period.workflow
  const lines: Array<[string, string]> = [
    ['Corrected by you', correctionRate === null ? '?' : corrections ? `${percent(correctionRate)}, ${count(corrections)} ${corrections === 1 ? 'time' : 'times'}` : 'never'],
    ['First edit after', firstEditMinutes === null ? '?' : duration(firstEditMinutes)],
    ['Reworked most', reworked ? `${reworked.file}, ${reworked.edits}x` : 'nothing'],
    ['Price known for', priced === null ? '?' : `${percent(priced)} of calls`],
  ]
  lines.slice(0, room.h).forEach(([name, text], i) => {
    screen.put(room.x, room.y + i, name, 'sub')
    screen.putRight(room.x + room.w, room.y + i, screen.cutMiddle(text, Math.max(0, room.w - 18)), 'ink')
  })
}
