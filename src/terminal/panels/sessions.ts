/// Lists of sessions, and one session in detail.

import { isExplained } from '../data/data.js'
import type { Insight } from '../data/insight.js'
import type { SessionView, TokenKinds } from '../data/period.js'
import { clock, compact, dayKey, dayMonth, duration, percent, plural, weekday } from '../draw/numbers.js'
import { bar, chip, type Column, dot, figure, FIGURE_HEIGHT, figureWidth, list, panel, type PanelOptions, paragraph } from '../draw/parts.js'
import type { Area } from '../draw/screen.js'
import { textWidth } from '../draw/text.js'
import { makerTone } from '../draw/theme.js'
import { amount, byTokens, type Context, fullSize, knowsModels, listedSessions, sessionName, shownPeriod, sizeOf, sizeText, sizeTone, waiting, WIDTH } from './context.js'
import { kindColumns } from './splits.js'

export type SessionListOptions = Pick<PanelOptions, 'title' | 'note'> & {
  id?: string
  rows?: SessionView[]
  /// The whole table of the Sessions page, with column heads to sort by.
  full?: boolean
  /// What the title leads to, when not to the page Sessions as a whole.
  open?: PanelOptions['open']
  /// Every row is of the project in the title.
  isOneProject?: boolean
  /// Set when details stand beside the list: a click shows them there.
  chosen?: string
}

const COLUMN_ROOM = 24

export function sessionPanel(ctx: Context, area: Area, options: SessionListOptions = {}): void {
  const { screen, state, now } = ctx, { full } = options, id = options.id ?? `${state.page}-sessions`, rows = options.rows ?? listedSessions(ctx)
  const period = shownPeriod(ctx)
  const more = options.open ?? { action: { do: 'go', page: 'sessions' }, tip: 'Open Sessions' }
  const room = panel(screen, area, 'pink', { title: options.title ?? 'Sessions', open: full ? undefined : more, note: options.note })
  if (!period && !options.rows) { waiting(ctx, room, `period:${state.period}`); return }
  if (!options.rows && state.filter.model !== undefined && !knowsModels(ctx, period!)) { waiting(ctx, room, `details:${period!.id}`); return }
  if (!rows.length) {
    const used = options.rows || state.search ? undefined : period?.rows.tool.find(row => row.name === state.filter.tool)
    if (used && !knowsModels(ctx, period!)) { waiting(ctx, room, `details:${period!.id}`); return }
    screen.put(room.x, room.y, screen.cut(state.search && !options.rows ? `Nothing matches "${state.search}"` : used ? `The files of these sessions are gone. Their cost was kept: ${amount(ctx, used)}` : 'No sessions here', room.w), 'sub')
    if (full && room.h > 2) chip(screen, room.x, room.y + 2, 'Show all', { action: { do: 'go', page: 'sessions' }, tip: 'Remove search and filters' }, { selected: true })
    return
  }
  // In one day only the hour tells its sessions apart.
  const day = period && period.from === period.to ? period.to : dayKey(now)
  const most = Math.max(...rows.map(row => sizeOf(ctx, row) ?? 0), 0.01), short = (text: string): string => screen.cut(text, COLUMN_ROOM)
  const details: Array<Column<SessionView>> = [
    { text: row => short(row.model ?? ''), tone: row => makerTone(row.model ?? row.tool), leaves: byTokens(ctx) ? 7 : 4, head: 'model', sort: 'model' },
    ...(byTokens(ctx) ? kindColumns(rows) : [
      { text: (row: SessionView) => String(row.prompts), leaves: 5, head: 'prompts', sort: 'prompts' as const },
      { text: (row: SessionView) => row.minutes === null ? '' : duration(row.minutes), leaves: 6, head: 'time' },
    ]),
  ]
  list(screen, room, rows, {
    id, scroll: state.scroll[id] ?? 0, heads: full, nameHead: 'session', sorted: full ? state.sort : undefined, nameRoom: 30, barRoom: 6, more,
    columns: [
      { text: row => options.isOneProject ? '' : short(row.project ?? ''), leaves: 2, head: 'project', sort: 'project' },
      ...(full ? details : []),
      { text: row => dayKey(row.start) === day ? clock(row.start) : dayMonth(row.start), tone: 'mute', leaves: 3, head: 'started', sort: 'time' },
      { text: row => sizeText(ctx, row, room.w), tone: row => sizeTone(ctx, row), head: state.unit, sort: 'cost' },
    ],
    name: row => row.title ?? 'No title',
    rowId: row => row.key,
    nameTone: row => row.title ? 'ink' : 'sub',
    tail: row => !row.runs ? '' : full || room.w < WIDTH.roomy ? `+${row.runs.length}` : `+${plural(row.runs.length, 'sub session')}`,
    bar: row => (sizeOf(ctx, row) ?? 0) / most,
    chosen: options.chosen === undefined ? undefined : row => row.key === options.chosen,
    open: row => ({ action: options.chosen === undefined ? { do: 'open', overlay: { kind: 'session', key: row.key } } : { do: 'pick', id: row.key }, tip: sessionName(row, now) + fullSize(ctx, row) }),
  })
}

export function sessionDetails(ctx: Context, area: Area, session: SessionView): void {
  const { screen, data, now } = ctx, end = area.y + area.h
  let y = paragraph(screen, { ...area, h: Math.min(3, area.h) }, session.title ?? 'A session without a title', 'ink', { bold: true })
  const line = (text: string, tone: 'sub' | 'green' | 'gold' = 'sub', x = area.x): void => { if (y < end) screen.put(x, y++, screen.cut(text, area.x + area.w - x), tone) }
  if (y < end) line([session.tool, session.model].filter(Boolean).join(', '), 'sub', dot(screen, area.x, y, makerTone(session.tool)))
  const day = dayKey(session.start) === dayKey(now) ? 'Today' : `${weekday(session.start)} ${dayMonth(session.start)}`
  line([`${day} ${clock(session.start)}`, session.minutes === null ? '' : duration(session.minutes), plural(session.prompts, 'prompt')].filter(Boolean).join(', '))
  if (session.project) line(session.project, 'green')
  if (session.cacheHit !== null) line(`${percent(session.cacheHit)} from cache`)
  if (byTokens(ctx) && session.cost !== null) line(`${amount(ctx, session)} at API prices`)
  y++
  if (byTokens(ctx) && session.tokens?.kinds) y = tokenFigure(ctx, { ...area, y, h: end - y }, session.tokens.sum, session.tokens.kinds)
  else y = costFigure(ctx, { ...area, y, h: end - y }, session)
  if (session.cost === null || session.atLeast) line(session.cost === null ? 'CodeBurn knows no price for its model' : 'One of its models has no price')
  if (session.runs) {
    line(ownShare(session, row => sizeText(ctx, row, 0), area.w))
    y = startedList(ctx, { ...area, y: y + 1, h: Math.min(session.runs.length + 1, MOST_BESIDE, end - y - 1) }, session) + 1
  }
  insight(ctx, { ...area, y, h: end - y }, session.itself ?? session)
  if (data.failures[`insight:${session.id}`] && y < end) screen.put(area.x, y, screen.cut('Its prompts could not be read', area.w), 'mute')
}

const MOST_BESIDE = 7

/// What of a session is its own, in as many words as fit. `size` is what stands above it, in dollars or tokens.
export function ownShare({ runs, itself }: SessionView, size: (row: SessionView) => string, room: number): string {
  const own = `${size(itself!)} itself`, whole = `${own}, the rest in ${plural(runs!.length, 'sub session')}`
  return textWidth(whole) <= room ? whole : own
}

type Started = { id: string; name: string; by: string; size: string; tone: 'sub' | 'ink' | 'gold'; key?: string }

/// The sessions a session started, the dearest first, and in its box, which is about dollars whatever is chosen
/// elsewhere, its helpers once they are known. Answers with the line below.
export function startedList(ctx: Context, area: Area, session: SessionView, box?: { helpers: Insight['helpers'] | undefined }): number {
  const { screen, data, state, now } = ctx, { runs = [] } = session, helpers = box?.helpers, id = `started-${session.id}`
  if (area.h < 2) return area.y
  const rows: Started[] = [
    ...runs.map(run => ({ id: run.key, name: sessionName(run, now), by: run.model ?? run.tool, size: box ? amount(ctx, run, 0) : sizeText(ctx, run, area.w), tone: box ? run.cost === null ? 'sub' : 'gold' : sizeTone(ctx, run), key: run.key })),
    ...(helpers?.list ?? []).map((helper, i) => ({ id: `helper ${i}`, name: helper.name, by: helper.model, size: helper.cost ? data.money.short(helper.cost) : '', tone: 'gold' as const })),
  ]
  screen.put(area.x, area.y, [runs.length ? plural(runs.length, 'sub session') : '', helpers?.count ? plural(helpers.count, 'helper') : ''].filter(Boolean).join(' and '), 'pink', { bold: true })
  list(screen, { ...area, y: area.y + 1, h: area.h - 1 }, rows, {
    id, scroll: state.scroll[id] ?? 0, nameRoom: 24, name: row => row.name, rowId: row => row.id,
    columns: [{ text: row => screen.cut(row.by, COLUMN_ROOM), tone: 'sub', leaves: 2 }, { text: row => row.size, tone: row => row.tone }],
    open: row => ({ action: row.key === undefined ? null : { do: 'open', overlay: { kind: 'session', key: row.key, above: session.key } }, tip: row.name }),
  })
  return area.y + area.h
}

export function costFigure(ctx: Context, area: Area, session: SessionView): number {
  const { screen, data } = ctx
  if (area.h < 1) return area.y
  if (session.cost !== null && !session.estimated && !session.atLeast && !screen.chars.plain && area.h >= FIGURE_HEIGHT + 3) {
    figure(screen, area.x, area.y, data.money.fit(session.cost, area.w, figureWidth), 'gold')
    return area.y + FIGURE_HEIGHT + 1
  }
  screen.put(area.x, area.y, amount(ctx, session), session.cost === null ? 'sub' : 'gold', { bold: true })
  return area.y + 1
}

const LONGEST_KIND = 14

/// Tokens by kind, under their sum.
export function tokenFigure({ screen }: Context, area: Area, sum: number, kinds: TokenKinds): number {
  if (area.h < 1) return area.y
  const text = compact(sum), end = area.y + area.h, bars = Math.max(5, area.w - LONGEST_KIND - 9)
  let { y } = area
  if (!screen.chars.plain && area.h >= FIGURE_HEIGHT + 6) {
    // Below the K or M, which stands at the top.
    screen.put(figure(screen, area.x, y, text, 'blue') - (/\D$/.test(text) ? 2 : 0), y + FIGURE_HEIGHT - 1, 'tokens', 'sub')
    y += FIGURE_HEIGHT + 1
  } else screen.put(screen.put(area.x, y++, text, 'blue', { bold: true }) + 1, y - 1, 'tokens', 'sub')
  for (const [name, value] of [['In', kinds.input], ['Out', kinds.output], ['Cache read', kinds.read], ['Cache written', kinds.written]] as const) {
    if (y >= end) return y
    screen.put(area.x, y, name, 'sub')
    bar(screen, area.x + LONGEST_KIND, y, bars, sum ? value / sum : 0)
    screen.putRight(area.x + area.w, y++, compact(value), 'ink')
  }
  return y + 1
}

/// What the money bought, and the prompt that caused it. Known for the tools `sessions --why` can explain.
function insight(ctx: Context, area: Area, session: SessionView): void {
  const { screen, data, state } = ctx, known = data.insights[session.id], end = area.y + area.h, right = area.x + area.w
  if (!known) {
    if (area.h > 0 && isExplained(session) && !data.failures[`insight:${session.id}`]) screen.put(area.x, area.y, 'Reading its prompts...', 'mute')
    return
  }
  const { parts } = known, kinds: Array<[string, number]> = [['Kept for reuse', parts.written], ['Answers', parts.output], ['New input', parts.input], ['Read again', parts.read]]
  const sum = kinds.reduce((total, [, cost]) => total + cost, 0), bars = Math.max(5, area.w - 28), inTokens = byTokens(ctx) && Boolean(session.tokens?.kinds)
  let y = area.y
  // A conversation that went on from another day or session is explained whole.
  if (!inTokens && sum > (session.cost ?? 0) * 1.05 + 0.01 && y < end) screen.put(area.x, y++, screen.cut(`With what came before, ${data.money.short(sum)}`, area.w), 'ink')
  for (const [name, cost] of inTokens ? [] : kinds) {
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
