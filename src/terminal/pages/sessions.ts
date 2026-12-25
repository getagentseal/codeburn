/// Every session of a period: search, filter, sort, and one in detail beside the list.

import type { SessionView } from '../data/period.js'
import { compact, dateOf, dayMonth, hourLabel, plural } from '../draw/numbers.js'
import { chip, panel } from '../draw/parts.js'
import type { Area } from '../draw/screen.js'
import { atLeast, byTokens, type Context, countSessions, listedSessions, onlyTool, shownPeriod, WIDTH } from '../panels/context.js'
import { sessionDetails, sessionPanel } from '../panels/sessions.js'
import { type SessionFilter, SESSIONS_LIST, type State } from '../state.js'

const SEARCH_WIDTH = 30

/// Width of the details beside the list, or 0 when they open as a box.
export const detailsWidth = (width: number): number => width >= WIDTH.wide ? 54 : width >= WIDTH.roomy ? 42 : 0

/// The session whose details stand beside the list: the chosen one, or the first.
export const sessionBeside = (state: State, rows: SessionView[]): SessionView | undefined => rows.find(row => row.key === state.pick) ?? rows[0]

export function sessionsPage(ctx: Context, area: Area): void {
  const { state, data } = ctx, rows = listedSessions(ctx), period = shownPeriod(ctx), side = detailsWidth(area.w)
  const top = ctx.screen.height >= 30 ? area.y + 1 : area.y, list = { ...area, y: top + 1, w: area.w - side, h: area.y + area.h - top - 1 }
  filterLine(ctx, { ...area, y: top, h: 1 })

  const chosen = sessionBeside(state, rows)
  const unpriced = rows.some(row => row.cost === null || row.atLeast), sum = rows.reduce((total, row) => total + (row.cost ?? 0), 0)
  const all = !Object.keys(state.filter).length && state.bucket === null && !state.search, listed = period?.sessionList.length ?? 0, { all: count, started } = countSessions(rows)
  const title = !period || !rows.length ? 'Sessions' : period.sessionCount > listed ? `${all ? '' : `${count} of `}the ${plural(listed, 'costliest session')}` : plural(count, 'session') + (started ? `, ${started} of them sub sessions` : '')
  sessionPanel(ctx, list, { id: SESSIONS_LIST, full: true, chosen: side ? chosen?.key ?? '' : undefined, title: title[0]!.toUpperCase() + title.slice(1), note: !rows.length ? '' : !byTokens(ctx) ? atLeast(ctx, unpriced) + data.money.full(sum) : rows.some(row => row.tokens) ? `${atLeast(ctx, rows.some(row => !row.tokens))}${compact(rows.reduce((total, row) => total + (row.tokens?.sum ?? 0), 0))} tokens` : '' })
  if (!side) return
  const room = panel(ctx.screen, { x: area.x + list.w, y: list.y, w: side, h: list.h }, 'pink', { title: 'This session' })
  if (chosen) sessionDetails(ctx, room, chosen)
  else if (period) ctx.screen.put(room.x, room.y, 'Nothing to show', 'sub')
}

function filterLine(ctx: Context, area: Area): void {
  const { screen, state } = ctx, room = Math.min(SEARCH_WIDTH, area.w - 24)
  const text = screen.cut(state.search, room - 3) + (state.typing ? '_' : '') || 'Search'
  screen.put(area.x + 1, area.y, ` ${text}`.padEnd(room), state.search || state.typing ? 'ink' : 'sub', { on: 'chip' })
  screen.click({ x: area.x + 1, y: area.y, w: room, h: 1 }, { do: 'search', text: state.search, typing: true }, 'Search titles, projects, models and tools')
  let x = area.x + room + 2
  const end = area.x + area.w, remove = { tip: 'Remove this filter' }
  if (area.w >= WIDTH.paired) x = chip(screen, x, area.y, `${onlyTool(ctx) ?? 'All tools'} ${screen.chars.down}`, { action: { do: 'open', overlay: { kind: 'menu', menu: 'tool' } }, tip: 'Show one tool' }, { selected: onlyTool(ctx) !== null })
  for (const field of ['project', 'model', 'tool'] as const) {
    const value = state.filter[field]
    if (value === undefined || end - x < 10) continue
    const { [field]: _, ...rest } = state.filter
    x = chip(screen, x, area.y, `${screen.cut(value, Math.min(22, end - x - 5))} x`, { action: { do: 'filter', filter: rest as SessionFilter, bucket: state.bucket }, ...remove }, { selected: true })
  }
  if (state.bucket !== null && end - x >= 10) {
    chip(screen, x, area.y, `${typeof state.bucket === 'number' ? hourLabel(state.bucket) : dayMonth(dateOf(state.bucket))} x`, { action: { do: 'filter', filter: state.filter, bucket: null }, ...remove }, { selected: true })
  }
}
