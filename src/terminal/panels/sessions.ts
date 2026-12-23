/// Lists of sessions, and one session in detail.

import { isExplained } from '../data/data.js'
import type { SessionView } from '../data/period.js'
import { clock, dayKey, dayMonth, duration, percent, plural, weekday } from '../draw/numbers.js'
import { bar, chip, dot, figure, FIGURE_HEIGHT, figureWidth, list, panel, type PanelOptions, paragraph } from '../draw/parts.js'
import type { Area } from '../draw/screen.js'
import { makerTone } from '../draw/theme.js'
import { amount, type Context, fullAmount, knowsModels, listedSessions, sessionName, shownPeriod, waiting } from './context.js'

export type SessionListOptions = Pick<PanelOptions, 'title' | 'note'> & {
  id?: string
  rows?: SessionView[]
  /// The whole table of the Sessions page, with column heads to sort by.
  full?: boolean
  /// Set when details stand beside the list: a click shows them there.
  chosen?: string
}

const COLUMN_ROOM = 24

export function sessionPanel(ctx: Context, area: Area, options: SessionListOptions = {}): void {
  const { screen, state, now } = ctx, { full } = options, id = options.id ?? `${state.page}-sessions`, rows = options.rows ?? listedSessions(ctx)
  const period = shownPeriod(ctx)
  const room = panel(screen, area, 'pink', { title: options.title ?? 'Sessions', open: full ? undefined : { action: { do: 'go', page: 'sessions' }, tip: 'Open Sessions' }, note: options.note ?? (period ? String(rows.length) : '') })
  if (!period && !options.rows) { waiting(ctx, room, `period:${state.period}`); return }
  if (!options.rows && state.filter.model !== undefined && !knowsModels(ctx, period!)) { waiting(ctx, room, `details:${period!.id}`); return }
  if (!rows.length) {
    screen.put(room.x, room.y, screen.cut(state.search && !options.rows ? `Nothing matches "${state.search}"` : 'No sessions here', room.w), 'sub')
    if (full && room.h > 2) chip(screen, room.x, room.y + 2, 'Show all', { action: { do: 'go', page: 'sessions' }, tip: 'Remove search and filters' }, { selected: true })
    return
  }
  const most = Math.max(...rows.map(row => row.cost ?? 0), 0.01), short = (text: string): string => screen.cut(text, COLUMN_ROOM)
  const head = (text: string): string | undefined => full ? text : undefined
  list(screen, room, rows, {
    id, scroll: state.scroll[id] ?? 0, heads: full, nameHead: 'session', sorted: full ? state.sort : undefined, nameRoom: 30, barRoom: 6,
    columns: [
      { text: row => short(row.project ?? ''), leaves: 2, head: head('project'), sort: 'project' },
      { text: row => short(row.model ?? ''), tone: row => makerTone(row.model ?? row.tool), leaves: 4, head: head('model'), sort: 'model' },
      { text: row => String(row.prompts), leaves: 5, head: head('prompts'), sort: 'prompts' },
      { text: row => row.minutes === null ? '' : duration(row.minutes), leaves: 6, head: head('time') },
      { text: row => dayKey(row.start) === dayKey(now) ? clock(row.start) : dayMonth(row.start), tone: 'mute', leaves: 3, head: head('started'), sort: 'time' },
      { text: row => amount(ctx, row, room.w), tone: row => row.cost === null ? 'sub' : 'gold', head: head('cost'), sort: 'cost' },
    ],
    name: row => sessionName(row, now),
    rowId: row => row.key,
    nameTone: row => row.title ? 'ink' : 'sub',
    bar: row => (row.cost ?? 0) / most,
    chosen: options.chosen === undefined ? undefined : row => row.key === options.chosen,
    open: row => ({ action: options.chosen === undefined ? { do: 'open', overlay: { kind: 'session', key: row.key } } : { do: 'pick', id: row.key }, tip: sessionName(row, now) + fullAmount(ctx, row.cost) }),
  })
}

export function sessionDetails(ctx: Context, area: Area, session: SessionView): void {
  const { screen, data, now } = ctx, end = area.y + area.h
  let y = paragraph(screen, { ...area, h: Math.min(3, area.h) }, session.title ?? 'A session without a title', 'ink', { bold: true })
  const line = (text: string, tone: 'sub' | 'green' | 'gold' = 'sub', x = area.x): void => { if (y < end) screen.put(x, y++, screen.cut(text, area.x + area.w - x), tone) }
  if (y < end) dot(screen, area.x, y, makerTone(session.tool))
  line([session.tool, session.model].filter(Boolean).join(', '), 'sub', area.x + 2)
  const day = dayKey(session.start) === dayKey(now) ? 'Today' : `${weekday(session.start)} ${dayMonth(session.start)}`
  line([`${day} ${clock(session.start)}`, session.minutes === null ? '' : duration(session.minutes), plural(session.prompts, 'prompt')].filter(Boolean).join(', '))
  if (session.project) line(session.project, 'green')
  if (session.cacheHit !== null) line(`${percent(session.cacheHit)} from cache`)
  y++
  y = costFigure(ctx, { ...area, y, h: end - y }, session)
  if (session.cost === null || session.atLeast) line(session.cost === null ? 'CodeBurn knows no price for its model' : 'One of its models has no price')
  insight(ctx, { ...area, y, h: end - y }, session)
  if (data.failures[`insight:${session.id}`] && y < end) screen.put(area.x, y, screen.cut('Its prompts could not be read', area.w), 'mute')
}

function costFigure(ctx: Context, area: Area, session: SessionView): number {
  const { screen, data } = ctx
  if (area.h < 1) return area.y
  if (session.cost !== null && !session.estimated && !session.atLeast && !screen.chars.plain && area.h >= FIGURE_HEIGHT + 3) {
    figure(screen, area.x, area.y, data.money.fit(session.cost, area.w, figureWidth), 'gold')
    return area.y + FIGURE_HEIGHT + 1
  }
  screen.put(area.x, area.y, amount(ctx, session), session.cost === null ? 'sub' : 'gold', { bold: true })
  return area.y + 1
}

/// What the money bought, and the prompt that caused it. Known for the tools `sessions --why` can explain.
function insight(ctx: Context, area: Area, session: SessionView): void {
  const { screen, data, state } = ctx, known = data.insights[session.id], end = area.y + area.h, right = area.x + area.w
  if (!known) {
    if (area.h > 0 && isExplained(session) && !data.failures[`insight:${session.id}`]) screen.put(area.x, area.y, 'Reading its prompts...', 'mute')
    return
  }
  const { parts } = known, kinds: Array<[string, number]> = [['Kept for reuse', parts.written], ['Answers', parts.output], ['New input', parts.input], ['Read again', parts.read]]
  const sum = kinds.reduce((total, [, cost]) => total + cost, 0), bars = Math.max(5, area.w - 28)
  let y = area.y
  // A conversation that went on from another day or session is explained whole.
  if (sum > (session.cost ?? 0) * 1.05 + 0.01 && y < end) screen.put(area.x, y++, screen.cut(`With what came before, ${data.money.short(sum)}`, area.w), 'ink')
  for (const [name, cost] of kinds) {
    if (y >= end) return
    screen.put(area.x, y, name, 'sub')
    bar(screen, area.x + 15, y, bars, sum ? cost / sum : 0)
    screen.putRight(right, y++, data.money.short(cost), 'gold')
  }
  if (y + 2 >= end) return
  screen.put(area.x, ++y, 'Prompts', 'pink', { bold: true })
  const room = { x: area.x, y: y + 1, w: area.w, h: end - y - 1 }, id = `prompts-${session.id}`
  list(screen, room, known.prompts, {
    id, scroll: state.scroll[id] ?? 0, nameRoom: 8,
    columns: [{ text: prompt => data.money.short(prompt.cost), tone: 'gold' }],
    name: prompt => `${clock(prompt.at)}  ${prompt.text}`,
    rowId: prompt => `${prompt.at.getTime()} ${prompt.text}`,
  })
}
