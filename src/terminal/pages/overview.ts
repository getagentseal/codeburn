/// The first page: four figures, of cost or of tokens, when it was busy, the plans, where the money went and the sessions.

import { compact, count, percent } from '../draw/numbers.js'
import { TALL_TILE, tile } from '../draw/parts.js'
import { type Area, Screen } from '../draw/screen.js'
import { textWidth } from '../draw/text.js'
import { amount, atLeast, byTokens, type Context, listedSessions, shownPeriod, WIDTH } from '../panels/context.js'
import { CHART_HEIGHT, chartPanel } from '../panels/chart.js'
import { drawLines, heightOf, type Line, linesOf, longPage } from '../panels/long.js'
import { planPanel, plansAtHand } from '../panels/plans.js'
import { sessionPanel } from '../panels/sessions.js'
import { splitPanel, splitRowsOf } from '../panels/splits.js'
import { ACTION_MEASURES, measurePanel, measureRows } from '../panels/work.js'
import type { PanelId, SplitId } from '../state.js'

const TILE_HEIGHT = 3, TILES_TALL_FROM = 32
const SPLITS = ['project', 'model', 'work', 'tool'] satisfies SplitId[]
const MOST_ROWS = 8, MOST_ACTIONS = 5, LEAST_SESSIONS = 8
const ACTIONS = { action: { do: 'go', page: 'breakdown', tab: 'actions' }, tip: 'Open Breakdown, Actions' } as const

/// The same panels in the same order in every window. A narrower one has fewer columns, a lower one scrolls.
export function overviewPage(ctx: Context, area: Area): void {
  const tiles: Line = { h: ctx.screen.height >= TILES_TALL_FROM ? TALL_TILE : TILE_HEIGHT, parts: [figures] }
  flow(ctx, area, 'overview', [tiles, ...stripLines(ctx, area.w)])
}

export const isShown = ({ state }: Context, id: PanelId): boolean => !state.hidden.includes(id)

/// When it was busy, and the plans.
function stripLines(ctx: Context, width: number): Line[] {
  const plans: Line[] = isShown(ctx, 'plans') ? [{ h: (plansAtHand(ctx).length || 3) + 2, parts: [planPanel] }] : [], chart: Line[] = isShown(ctx, 'chart') ? [{ h: CHART_HEIGHT, parts: [chartPanel] }] : []
  return width >= WIDTH.paired && plans.length && chart.length ? [{ h: CHART_HEIGHT, parts: [chartPanel, planPanel] }] : [...chart, ...plans]
}

/// What was used, under whatever a page starts with. The sessions take the lines that are left.
export function flow(ctx: Context, area: Area, name: string, first: Line[]): void {
  const period = shownPeriod(ctx), shownSplits = SPLITS.filter(id => isShown(ctx, id)), measures = ACTION_MEASURES.filter(id => isShown(ctx, id)), across = area.w >= WIDTH.wide ? 4 : area.w >= WIDTH.paired ? 2 : 1
  const rows = shownSplits.map(split => period ? splitRowsOf(ctx, period, split).rows.length : 3)
  const splits = linesOf(rows.map(count => ({ rows: Math.min(MOST_ROWS, count), draw: () => {} })), across)
    .map((line, i): Line => ({ ...line, parts: splitLine(shownSplits.slice(i * across, (i + 1) * across)) }))
  const actions = linesOf(measures.map(id => ({ rows: Math.min(MOST_ACTIONS, measureRows(ctx, id)), draw: (own: Context, part: Area) => measurePanel(own, part, id, ACTIONS) })), across)
  const others = heightOf(first) + heightOf(splits) + heightOf(actions), sessions = isShown(ctx, 'sessions') ? Math.max(Math.min(LEAST_SESSIONS, listedSessions(ctx).length || 1) + 2, area.h - others) : 0
  // Without the sessions the lines left go to the lists above that have more to show.
  let left = sessions ? 0 : Math.max(0, area.h - others)
  splits.forEach((line, i) => {
    const more = Math.min(left, Math.max(...rows.slice(i * across, (i + 1) * across)) + 2 - line.h)
    if (more > 0) { line.h += more; left -= more }
  })
  longPage(ctx, area, name, others + sessions, (own, whole) => drawLines(own, whole, [...first, ...splits, ...sessions ? [{ h: sessions, parts: [sessionPanel] }] : [], ...actions]))
}

function figures(ctx: Context, area: Area): void {
  const { screen, data } = ctx, { chars } = screen, period = shownPeriod(ctx), tall = area.h >= TALL_TILE, narrow = area.w < WIDTH.paired
  const change = period?.change, hasNoPrice = period?.cost === 0 && period.atLeast, share = change && change.from > 0 && !hasNoPrice ? change.to / change.from - 1 : null
  const turn = share === null ? '' : `${share > 0 ? chars.up : chars.down} ${percent(Math.abs(share))}`
  const first = narrow ? Math.floor(area.w / 4) : Math.max(24, Math.floor(area.w * 0.28)), other = Math.floor((area.w - first) / 3), last = area.w - first - 2 * other
  // A long time is compared by its last months, which only a line with room for the words can say.
  const turnNote = !turn || !change ? '' : change.since ? tall ? `${turn} ${change.since}` : '' : tall && textWidth(`${turn} on ${change.than}`) + 6 <= first ? `${turn} on ${change.than}` : turn
  const { input, read, written, output } = period?.tokens ?? { input: 0, read: 0, written: 0, output: 0 }, asked = input + read + written, tokens = { do: 'go', page: 'breakdown', tab: 'other' } as const

  const at = (index: number): Area => ({ x: area.x + (index ? first + (index - 1) * other : 0), y: area.y, w: index === 0 ? first : index === 3 ? last : other, h: area.h })
  if (byTokens(ctx)) {
    const least = atLeast(ctx, period?.tokensAtLeast === true), size = (value: number): string => !period ? '...' : least && !value ? '?' : least + compact(value)
    tile(screen, at(0), 'orange', { label: 'Tokens', valueTone: 'gold', value: size(asked + output), note: period && tall ? [`${amount(ctx, period)} at API prices`, amount(ctx, period)].find(text => textWidth(text) + 6 <= first) ?? '' : '', open: { action: { do: 'go', page: 'breakdown', tab: 'model' }, tip: 'Open Breakdown, by model' } })
    tile(screen, at(1), 'blue', { label: 'In', valueTone: 'blue', value: size(input), open: { action: tokens, tip: 'Open Breakdown, Tokens' } })
    tile(screen, at(2), 'pink', { label: 'Out', valueTone: 'pink', value: size(output), open: { action: tokens, tip: 'Open Breakdown, Tokens' } })
    tile(screen, at(3), 'teal', { label: narrow ? 'Cached' : 'From cache', valueTone: 'teal', value: size(read), note: tall && asked ? [`${percent(read / asked)}, ${compact(written)} written`, percent(read / asked)].find(text => textWidth(text) + 6 <= last) ?? '' : '', open: { action: tokens, tip: 'Open Breakdown, Tokens' } })
    return
  }
  tile(screen, at(0), 'orange', {
    label: narrow ? 'Cost' : 'Cost at API prices', valueTone: 'gold',
    value: hasNoPrice ? 'no price' : period ? { usd: period.cost, money: data.money, atLeast: period.atLeast } : '...',
    note: turnNote, open: { action: { do: 'go', page: 'breakdown', tab: 'project' }, tip: period ? `Where it went, ${data.money.full(period.cost)}` : 'Where it went' },
  })
  tile(screen, at(1), 'blue', {
    label: 'Calls', valueTone: 'blue', value: period ? count(period.calls) : '...',
    note: period && tall ? `${compact(input)} in, ${compact(output)} out` : '', open: { action: { do: 'go', page: 'breakdown', tab: 'model' }, tip: 'Open Breakdown, by model' },
  })
  const each = period?.sessions && tall && !hasNoPrice ? `${amount(ctx, { cost: period.cost / period.sessions, estimated: period.estimated || period.atLeast || period.sessionsAtLeast }, 0)} each` : ''
  tile(screen, at(2), 'pink', {
    label: 'Sessions', valueTone: 'pink', value: period ? atLeast(ctx, period.sessionsAtLeast) + count(period.sessions) : '...',
    note: textWidth(each) + 6 <= other ? each : '', open: { action: { do: 'go', page: 'sessions' }, tip: 'Open Sessions' },
  })
  tile(screen, at(3), 'teal', {
    label: narrow ? 'Cached' : 'From cache', valueTone: 'teal', value: period ? asked ? percent(read / asked) : '?' : '...',
    note: period && tall ? `${compact(read)} tokens` : '', open: { action: tokens, tip: 'Open Breakdown, Tokens' },
  })
}

const LONGEST_BAR = 9

/// Bars side by side are only comparable when they are equally long, so all on a line take the shortest one's room.
function splitLine(splits: SplitId[]): Line['parts'] {
  let shortest = LONGEST_BAR
  return splits.map((split, i) => (ctx: Context, area: Area) => {
    if (i === 0) {
      const { screen } = ctx, trial = new Screen(screen.width, screen.height, screen.theme, screen.chars, screen.isLong)
      shortest = Math.min(LONGEST_BAR, ...splits.map(other => splitPanel({ ...ctx, screen: trial }, area, other, { barRoom: LONGEST_BAR }).bar).filter(room => room > 0))
    }
    splitPanel(ctx, area, split, { barRoom: shortest })
  })
}
