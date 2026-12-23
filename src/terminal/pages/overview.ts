/// The first page: four figures, the chart, the plans, where the money went and the sessions.

import { FINDINGS_KEY } from '../data/data.js'
import { compact, count, percent } from '../draw/numbers.js'
import { TALL_TILE, tile } from '../draw/parts.js'
import type { Area } from '../draw/screen.js'
import { atLeast, type Context, shownPeriod, WIDTH } from '../panels/context.js'
import { chartPanel } from '../panels/chart.js'
import { planPanel } from '../panels/plans.js'
import { sessionPanel } from '../panels/sessions.js'
import { SPLIT_TITLES, splitPanel } from '../panels/splits.js'
import { ACTION_MEASURES, measurePanel } from '../panels/work.js'
import type { SplitId } from '../state.js'

const TILE_HEIGHT = 3, TILES_TALL_FROM = 32
const ACTIONS_HEIGHT = 8

export function overviewPage(ctx: Context, area: Area): void {
  const tiles = ctx.screen.height >= TILES_TALL_FROM ? TALL_TILE : TILE_HEIGHT, rest = { ...area, y: area.y + tiles, h: area.h - tiles }
  figures(ctx, { ...area, h: tiles })
  if (area.w < WIDTH.paired) stacked(ctx, rest)
  else if (area.w < WIDTH.roomy || rest.h < 17) paired(ctx, rest)
  else spread(ctx, rest)
}

function figures(ctx: Context, area: Area): void {
  const { screen, data } = ctx, { chars } = screen, period = shownPeriod(ctx), tall = area.h >= TALL_TILE, narrow = area.w < WIDTH.paired
  const change = period?.change, share = change && change.from > 0 ? change.to / change.from - 1 : null
  const turn = share === null ? '' : `${share > 0 ? chars.up : chars.down} ${percent(Math.abs(share))}`
  // A long time is compared by its last months, which only a line with room for the words can say.
  const turnNote = !turn || !change ? '' : change.since ? tall ? `${turn} ${change.since}` : '' : tall ? `${turn} on ${change.than}` : turn
  const { input, read, written, output } = period?.tokens ?? { input: 0, read: 0, written: 0, output: 0 }, asked = input + read + written
  const findings = data.findings?.summary, saving = findings?.potentialSavingsCostUSD ?? 0

  const first = narrow ? Math.floor(area.w / 4) : Math.max(24, Math.floor(area.w * 0.28)), other = Math.floor((area.w - first) / 3), last = area.w - first - 2 * other
  const at = (index: number): Area => ({ x: area.x + (index ? first + (index - 1) * other : 0), y: area.y, w: index === 0 ? first : index === 3 ? last : other, h: area.h })
  tile(screen, at(0), 'orange', {
    label: narrow ? 'Cost' : 'Cost at API prices', valueTone: 'gold',
    value: period ? { usd: period.cost, money: data.money, atLeast: period.atLeast } : '...',
    note: turnNote, open: { action: { do: 'go', page: 'breakdown', tab: 'project' }, tip: period ? `Where it went, ${data.money.full(period.cost)}` : 'Where it went' },
  })
  tile(screen, at(1), 'pink', {
    label: 'Sessions', valueTone: 'pink', value: period ? atLeast(ctx, period.sessionsAtLeast) + count(period.sessions) : '...',
    note: period && tall ? `${count(period.calls)} calls` : '', open: { action: { do: 'go', page: 'sessions' }, tip: 'Open Sessions' },
  })
  tile(screen, at(2), 'teal', {
    label: narrow ? 'Cached' : 'From cache', valueTone: 'teal', value: period ? asked ? percent(read / asked) : '?' : '...',
    note: period && tall ? `${compact(input + output)} new tokens` : '', open: { action: { do: 'go', page: 'breakdown', tab: 'model' }, tip: 'Open Breakdown, by model' },
  })
  const unread = data.failures[FINDINGS_KEY] ? '?' : '...'
  tile(screen, at(3), 'violet', {
    label: narrow ? 'Look at' : 'Worth a look', valueTone: 'violet', value: !findings ? unread : saving >= 0.005 ? { usd: saving, money: data.money, atLeast: false } : 'nothing',
    note: tall ? 'in 30 days, estimated' : '', open: { action: { do: 'go', page: 'optimize' }, tip: 'Open Optimize' },
  })
}

/// One list with tabs, where a window has no room for several side by side.
function tabbedSplit(ctx: Context, area: Area): void {
  const chosen = ctx.state.tab, split: SplitId = chosen === 'actions' || chosen === 'other' || chosen === 'branch' ? 'project' : chosen
  const tabs = (['project', 'model', 'work', 'tool'] as const).map(id => ({ label: SPLIT_TITLES[id].replace(/^By (.)/, (_, letter: string) => letter.toUpperCase()), active: id === split, action: { do: 'tab', tab: id } as const }))
  splitPanel(ctx, area, split, { tabs })
}

function stacked(ctx: Context, area: Area): void {
  const plans = Math.min(ctx.plans.length + 2 || 5, Math.max(5, Math.floor(area.h * 0.42))), split = Math.floor((area.h - plans) / 2)
  planPanel(ctx, { ...area, h: plans })
  tabbedSplit(ctx, { ...area, y: area.y + plans, h: split })
  sessionPanel(ctx, { ...area, y: area.y + plans + split, h: area.h - plans - split })
}

function paired(ctx: Context, area: Area): void {
  const half = Math.floor(area.w / 2), top = Math.ceil(area.h / 2)
  const left = { x: area.x, w: half }, right = { x: area.x + half, w: area.w - half }, upper = { y: area.y, h: top }, lower = { y: area.y + top, h: area.h - top }
  chartPanel(ctx, { ...left, ...upper })
  planPanel(ctx, { ...right, ...upper })
  tabbedSplit(ctx, { ...left, ...lower })
  sessionPanel(ctx, { ...right, ...lower })
}

function spread(ctx: Context, area: Area): void {
  const wide = area.w >= WIDTH.wide, half = Math.floor(area.w / 2), third = Math.floor(area.h * 0.34)
  const splits: SplitId[] = wide ? ['project', 'model', 'work', 'tool'] : ['project', 'model', 'work']
  const longest = Math.max(1, ...splits.map(split => shownPeriod(ctx)?.rows[split].length ?? 0)) + 2
  const top = Math.max(8, Math.min(ctx.screen.height < 50 ? 10 : 14, third)), middle = Math.max(5, Math.min(longest, 10, third))
  let y = area.y
  chartPanel(ctx, { x: area.x, y, w: half, h: top })
  planPanel(ctx, { x: area.x + half, y, w: area.w - half, h: top })
  y += top
  splitRow(ctx, { ...area, y, h: middle }, splits)
  y += middle
  if (wide && area.y + area.h - y >= ACTIONS_HEIGHT + 9) {
    columns({ ...area, y, h: ACTIONS_HEIGHT }, ACTION_MEASURES).forEach(([id, part]) => measurePanel(ctx, part, id, { action: { do: 'go', page: 'breakdown', tab: 'actions' }, tip: 'Open Breakdown, Actions' }))
    y += ACTIONS_HEIGHT
  }
  sessionPanel(ctx, { ...area, y, h: area.y + area.h - y })
}

const LONGEST_BAR = 9

/// Bars side by side are only comparable when they are equally long, so all take the shortest one's room.
function splitRow(ctx: Context, area: Area, splits: SplitId[]): void {
  const { screen } = ctx, parts = columns(area, splits), draw = (barRoom: number): number[] => parts.map(([split, part]) => splitPanel(ctx, part, split, { barRoom }).bar)
  const before = { clicks: screen.clicks.length, wheels: screen.wheels.length }, shortest = Math.min(...draw(LONGEST_BAR).filter(room => room > 0))
  if (!Number.isFinite(shortest) || shortest === LONGEST_BAR) return
  screen.clicks.length = before.clicks
  screen.wheels.length = before.wheels
  draw(shortest)
}

function columns<Id>(area: Area, ids: Id[]): Array<[Id, Area]> {
  const width = Math.floor(area.w / ids.length)
  return ids.map((id, i) => [id, { ...area, x: area.x + i * width, w: i === ids.length - 1 ? area.w - i * width : width }])
}
