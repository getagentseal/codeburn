/// One split of the cost as a full table, with the chosen row in detail; or what the agents did.

import { foldRuns, type PeriodView, type SessionView, type SplitRow } from '../data/period.js'
import { compact, countOrCompact } from '../draw/numbers.js'
import { bar, chip, figure, FIGURE_HEIGHT, figureWidth, list, panel, type PanelOptions } from '../draw/parts.js'
import type { Area } from '../draw/screen.js'
import { textWidth } from '../draw/text.js'
import { makerTone, type Tone } from '../draw/theme.js'
import { amount, atLeast, byTokens, type Context, fullSize, knowsModels, sessionName, shownPeriod, sizeOf, sizeText, sizeTone, waiting, WIDTH, worksWith } from '../panels/context.js'
import { drawLines, heightOf, type Line, linesOf, longPage } from '../panels/long.js'
import { sessionPanel, tokenFigure } from '../panels/sessions.js'
import { canFilter, changeText, type Fact, isFilterable, SPLIT_TONES, splitFacts, splitPanel, splitRowId, splitRowName, splitRowsOf } from '../panels/splits.js'
import { actionMeasures, measurePanel, measureRows, OTHER_MEASURES, WORKFLOW_ROWS, workflowPanel } from '../panels/work.js'
import { type BreakdownTab, BREAKDOWN_TABS, type SplitId } from '../state.js'
import { dayPage } from './days.js'

const TAB_LABELS: Record<BreakdownTab, string> = { project: 'Project', model: 'Model', tool: 'Tool', work: 'Activity', branch: 'Branch', day: 'Day', actions: 'Actions', other: 'Other' }
const LOWEST_LIST = 6, MOST_ROWS = 10

export function breakdownPage(ctx: Context, area: Area): void {
  const { screen, state } = ctx, period = shownPeriod(ctx)
  if (period && !period.calls) {
    const room = panel(screen, { ...area, h: Math.min(5, area.h) }, 'green', { title: 'Nothing used in this time' })
    chip(screen, room.x, room.y + 1, 'Show 7 days', { action: { do: 'period', period: 'week' }, tip: 'Show 7 days' }, { selected: true })
    return
  }
  if (state.tab === 'actions' || state.tab === 'other') { measures(ctx, area, state.tab); return }
  const tabs = tabsOf(state.tab, area.w)
  if (state.tab === 'day') {
    if (period) dayPage(ctx, area, period, tabs)
    else waiting(ctx, panel(screen, area, 'blue', { tabs }), `period:${state.period}`)
    return
  }
  const split = state.tab, { rows, ctx: sized } = period ? splitRowsOf(ctx, period, split) : { rows: [], ctx }
  const chosen = rows.find(row => splitRowId(split, row) === state.pick) ?? rows[0], side = area.w >= WIDTH.roomy, needed = rows.length + 3
  const own = period && chosen ? sessionsOf(ctx, period, split, chosen) : null, isListed = side && own !== null && area.h >= 5 + LOWEST_LIST
  const table: Area = side
    ? { ...area, w: Math.floor(area.w * 0.6), h: isListed ? Math.max(5, Math.min(needed, Math.floor(area.h * 0.55))) : area.h }
    : { ...area, h: Math.max(5, Math.min(needed, Math.floor(area.h * 0.55))) }
  splitPanel(ctx, table, split, { tabs, heads: true, note: !period ? '' : byTokens(sized) ? `${atLeast(ctx, period.tokensAtLeast)}${compact(rows.reduce((sum, row) => sum + (row.tokens?.sum ?? 0), 0))} tokens` : atLeast(ctx, period.atLeast) + ctx.data.money.full(period.cost), trend: side && split !== 'work', barRoom: 16, chosen: chosen ? splitRowId(split, chosen) : '' })
  if (!period || !chosen) return
  if (isListed) rowSessions(ctx, { ...table, y: area.y + table.h, h: area.h - table.h }, period, split, chosen, own)
  rowDetails(sized, side ? { ...area, x: area.x + table.w, w: area.w - table.w } : { ...area, y: area.y + table.h, h: area.h - table.h }, period, split, chosen, isListed)
}

/// A session as far as one of its models goes.
function partOfModel(session: SessionView, model: string, { unpriced }: PeriodView): SessionView {
  const part = session.byModel?.[model]
  return part ? { ...session, cost: part.cost === 0 && unpriced.has(model) ? null : part.cost, tokens: part.tokens ? { sum: part.tokens, kinds: null } : null, atLeast: false } : session
}

/// The sessions behind a row. Null where a session does not say what it belongs to.
function sessionsOf(ctx: Context, period: PeriodView, split: SplitId, row: SplitRow): SessionView[] | null {
  if (!isFilterable(split)) return null
  return (split === 'model' ? period.sessionList.filter(session => worksWith(session, row.name!)).map(session => partOfModel(session, row.name!, period)) : period.sessionList.filter(session => session[split] === row.name))
}

/// The largest first, with the sessions they started folded in.
const folded = (ctx: Context, sessions: SessionView[]): SessionView[] => foldRuns(sessions).sort((a, b) => (sizeOf(ctx, b) ?? -1) - (sizeOf(ctx, a) ?? -1))

const allSessions = (split: SplitId, row: SplitRow): PanelOptions['open'] => canFilter(split, row) ? { action: { do: 'go', page: 'sessions', filter: { [split]: row.name! } }, tip: `Sessions of ${splitRowName(row)}` } : undefined

function rowSessions(ctx: Context, area: Area, period: PeriodView, split: SplitId, row: SplitRow, own: SessionView[]): void {
  const title = `Sessions of ${splitRowName(row)}`, open = allSessions(split, row)
  if (split !== 'model' || knowsModels(ctx, period)) sessionPanel(ctx, area, { title, open, id: TOP_LIST, rows: folded(ctx, own), isOneProject: split === 'project', note: split === 'model' && own.some(({ models }) => models && models.length > 1) ? 'its part of each' : '' })
  else waiting(ctx, panel(ctx.screen, area, 'pink', { title, open }), `details:${period.id}`)
}

function tabsOf(active: BreakdownTab, width: number): Array<{ label: string; active: boolean; action: { do: 'tab'; tab: BreakdownTab } }> {
  return BREAKDOWN_TABS.map(tab => ({ label: tab === 'work' && width < 64 ? 'Work' : TAB_LABELS[tab], active: tab === active, action: { do: 'tab', tab } }))
}

function measures(ctx: Context, area: Area, tab: 'actions' | 'other'): void {
  const { screen } = ctx, ids = tab === 'actions' ? [...actionMeasures(ctx), 'workflow' as const] : OTHER_MEASURES
  const tabs = tabsOf(tab, area.w), pad = tabs.reduce((sum, { label }) => sum + textWidth(label) + 2, 0) > area.w - 4 ? '' : ' '
  let x = area.x + 2
  for (const { label, active, action } of tabs) {
    if (!active) screen.click({ x, y: area.y, w: textWidth(pad + label) + 1, h: 1 }, action, `Show ${label.toLowerCase()}`)
    x = screen.put(x, area.y, `${pad}${label} `, active ? 'teal' : 'sub', { bold: active, underline: active && screen.coarse })
  }
  const linesWith = (most: number): Line[] => linesOf(ids.map(id => ({
    rows: id === 'workflow' ? WORKFLOW_ROWS : Math.min(most, measureRows(ctx, id)),
    draw: (own: Context, part: Area) => id === 'workflow' ? workflowPanel(own, part) : measurePanel(own, part, id),
  })), area.w >= WIDTH.roomy ? 3 : area.w >= WIDTH.paired ? 2 : 1), below = { ...area, y: area.y + 1, h: area.h - 1 }
  // Where all of them fit, long lists scroll by themselves. Where not, the page scrolls, so each list stands in full.
  const fitting = linesWith(MOST_ROWS), lines = heightOf(fitting) <= below.h ? fitting : linesWith(Infinity)
  longPage(ctx, below, tab, heightOf(lines), (own, whole) => drawLines(own, whole, lines))
}

function rowDetails(ctx: Context, area: Area, period: PeriodView, split: SplitId, row: SplitRow, isListed: boolean): void {
  if (area.h < 3) return
  const { screen, data } = ctx, inTokens = byTokens(ctx), name = splitRowName(row), open = isListed ? undefined : allSessions(split, row)
  const room = panel(screen, area, SPLIT_TONES[split], { title: screen.cut(name, area.w - (open ? 24 : 6)), note: open ? 'all sessions' : '', noteOpen: open }), end = room.y + room.h
  const change = changeText(ctx, row), large = room.h >= 14 && !screen.chars.plain && row.cost !== null && !row.estimated && !row.atLeast
  let y = room.y
  if (inTokens && row.tokens?.kinds && room.h >= 6) y = tokenFigure(ctx, { ...room, h: end - y }, row.tokens.sum, row.tokens.kinds)
  else if (large && !inTokens) {
    const text = data.money.fit(row.cost!, room.w - (change ? textWidth(change) + 3 : 0), figureWidth), x = figure(screen, room.x, y, text, 'gold')
    if (change) screen.put(x + 2, y + 1, change, 'sub')
    screen.click({ x: room.x, y, w: figureWidth(text), h: FIGURE_HEIGHT }, null, `${name}, ${data.money.full(row.cost!)}`, { glow: 'none' })
    y += FIGURE_HEIGHT + 1
  } else {
    const x = screen.put(room.x, y, sizeText(ctx, row) + (inTokens ? ' tokens' : ''), sizeTone(ctx, row), { bold: true })
    if (change && !inTokens) screen.put(x + 2, y, change, 'sub')
    y++
  }

  const own = sessionsOf(ctx, period, split, row)
  const complete = period.sessionCount === period.sessionList.length, known = split !== 'model' || knowsModels(ctx, period)
  const facts: Fact[] = [...(inTokens && row.cost ? [[amount(ctx, row), 'at API prices'] as Fact] : []), ...splitFacts(ctx, period, split, row, countOrCompact), ...(own?.length && complete && known ? [[String(own.length), own.length === 1 ? 'session' : 'sessions'] as Fact] : [])]
  const next = factLines(ctx, { ...room, y, h: end - y }, facts)
  y = next > y && room.h >= 8 ? next + 1 : next
  if (!own || y >= end) return
  if (!known) { waiting(ctx, { ...room, y, h: end - y }, `details:${period.id}`); return }
  const size = sizeOf(ctx, row)
  if (room.h >= 14 && size !== null) y = madeOf(ctx, { ...room, y, h: end - y }, size, own, split === 'model' ? 'project' : 'model', period.unpriced)
  if (isListed) return
  if (y < end - 1 && room.h >= 14 && own.length) screen.put(room.x, y++, inTokens ? 'Largest sessions' : 'Most expensive sessions', SPLIT_TONES[split], { bold: true })
  sessionRows(ctx, { ...room, y, h: end - y }, folded(ctx, own))
}

function factLines({ screen }: Context, area: Area, facts: Fact[]): number {
  let { x, y } = area
  for (const [value, words] of facts) {
    const width = textWidth(value) + 1 + textWidth(words)
    if (x > area.x && x + width > area.x + area.w) { x = area.x; y++ }
    if (y >= area.y + area.h) return y
    screen.put(screen.put(x, y, value, 'ink', { bold: true }) + 1, y, words, 'sub')
    x += width + 3
  }
  return facts.length ? y + 1 : y
}

const MADE_OF = 5

/// Which models a project used, or which projects a model worked for.
function madeOf(ctx: Context, area: Area, total: number, sessions: SessionView[], by: 'project' | 'model', unpriced: ReadonlySet<string>): number {
  const { screen, data } = ctx, inTokens = byTokens(ctx), least = inTokens ? 1 : 0.005, sums = new Map<string, number>()
  const add = (name: string, size: number): void => { sums.set(name, (sums.get(name) ?? 0) + size) }
  for (const session of sessions) {
    if (by === 'project') add(session.project ?? 'Not recorded', sizeOf(ctx, session) ?? 0)
    else for (const [model, { cost, tokens }] of Object.entries(session.byModel ?? {})) add(model, inTokens ? tokens : cost)
  }
  const isUnpriced = (name: string): boolean => !inTokens && by === 'model' && unpriced.has(name)
  const all = [...sums].filter(([name, size]) => size >= least || isUnpriced(name)).sort((a, b) => b[1] - a[1]), known = all.reduce((sum, [, size]) => sum + size, 0), missing = total - known
  // A stored day can know less than its sessions, when those were priced again later.
  if (!all.length || missing <= -least) return area.y
  const shown = all.slice(0, all.length > MADE_OF ? MADE_OF - 1 : MADE_OF), others = all.length - shown.length
  const rows: Array<{ name: string; size: number; tone: Tone; tip?: string }> = [
    ...shown.map(([name, size]) => ({ name, size, tone: by === 'model' ? makerTone(name) : 'ink' as const })),
    ...(others ? [{ name: `${others} more`, size: known - shown.reduce((sum, [, size]) => sum + size, 0), tone: 'sub' as const }] : []),
    ...(missing >= least ? [{ name: 'Deleted sessions', size: missing, tone: 'sub' as const, tip: `The files of these sessions are gone, so only their ${inTokens ? 'tokens are' : 'cost is'} known` }] : []),
  ], most = Math.max(...rows.map(({ size }) => size))
  rows.slice(0, area.h).forEach(({ name, size, tone, tip }, i) => {
    const text = size < least && isUnpriced(name) ? 'no price' : inTokens ? compact(size) : data.money.fit(size, 11), y = area.y + i
    bar(screen, area.x, y, 10, size / most)
    screen.put(area.x + 12, y, screen.cut(name, area.w - 14 - textWidth(text)), tone)
    screen.putRight(area.x + area.w, y, text, text === 'no price' ? 'sub' : inTokens ? 'ink' : 'gold')
    screen.click({ x: area.x, y, w: area.w, h: 1 }, null, tip ?? name)
  })
  return area.y + rows.length + 1
}

const TOP_LIST = 'top-sessions'

function sessionRows(ctx: Context, area: Area, sessions: SessionView[]): void {
  if (area.h < 1) return
  list(ctx.screen, area, sessions, {
    id: TOP_LIST, scroll: ctx.state.scroll[TOP_LIST] ?? 0, name: session => sessionName(session, ctx.now), rowId: session => session.key, nameTone: session => session.title ? 'ink' : 'sub', tail: session => session.runs ? `+${session.runs.length}` : '',
    columns: [{ text: session => sizeText(ctx, session, area.w), tone: session => sizeTone(ctx, session) }],
    open: session => ({ action: { do: 'open', overlay: { kind: 'session', key: session.key } }, tip: sessionName(session, ctx.now) + fullSize(ctx, session) }),
  })
}
