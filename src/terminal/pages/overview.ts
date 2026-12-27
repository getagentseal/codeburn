/// The first page: four figures, of cost or of tokens, when it was busy, the plans, where the money went and the sessions.

import { compact, count, percent } from '../draw/numbers.js'
import { TALL_TILE, tiles } from '../draw/parts.js'
import { type Area, Screen } from '../draw/screen.js'
import { amount, atLeast, byTokens, type Context, listedSessions, shownPeriod, WIDTH } from '../panels/context.js'
import { CHART_HEIGHT, chartPanel } from '../panels/chart.js'
import { drawLines, heightOf, type Line, linesOf, longPage } from '../panels/long.js'
import { planPanel, plansAtHand } from '../panels/plans.js'
import { sessionPanel } from '../panels/sessions.js'
import { splitPanel, splitRowsOf } from '../panels/splits.js'
import { actionMeasures, measurePanel, measureRows } from '../panels/work.js'
import type { PanelId, SplitId } from '../state.js'

const TILE_HEIGHT = 3, TILES_TALL_FROM = 32
const SPLITS = ['project', 'model', 'work', 'tool'] satisfies SplitId[]
const MOST_ROWS = 8, MOST_ACTIONS = 5, LEAST_SESSIONS = 8
const ACTIONS = { action: { do: 'go', page: 'breakdown', tab: 'actions' }, tip: 'Open Breakdown, Actions' } as const

/// The same panels in the same order in every window. A narrower one has fewer columns, a lower one scrolls.
export function overviewPage(ctx: Context, area: Area): void {
  // A narrower window has no room for four large figures.
  const top: Line = { h: ctx.screen.height >= TILES_TALL_FROM && area.w >= WIDTH.roomy ? TALL_TILE : TILE_HEIGHT, parts: [figures] }
  flow(ctx, area, 'overview', [top, ...stripLines(ctx, area.w)])
}

export const isShown = ({ state }: Context, id: PanelId): boolean => !state.hidden.includes(id)

/// When it was busy, and the plans.
function stripLines(ctx: Context, width: number): Line[] {
  const plans: Line[] = isShown(ctx, 'plans') ? [{ h: (plansAtHand(ctx).length || 3) + 2, parts: [planPanel] }] : [], chart: Line[] = isShown(ctx, 'chart') ? [{ h: CHART_HEIGHT, parts: [chartPanel] }] : []
  return width >= WIDTH.paired && plans.length && chart.length ? [{ h: CHART_HEIGHT, parts: [chartPanel, planPanel] }] : [...chart, ...plans]
}

/// What was used, under whatever a page starts with. The sessions take the lines that are left.
export function flow(ctx: Context, area: Area, name: string, first: Line[]): void {
  const period = shownPeriod(ctx), shownSplits = SPLITS.filter(id => isShown(ctx, id)), measures = actionMeasures(ctx).filter(id => isShown(ctx, id) && (id !== 'languages' || ctx.data.scope.provider !== 'all')), across = area.w >= WIDTH.wide ? 4 : area.w >= WIDTH.paired ? 2 : 1
  const rows = shownSplits.map(split => period ? splitRowsOf(ctx, period, split).rows.length : 3)
  const splits = linesOf(rows.map(count => ({ rows: Math.min(MOST_ROWS, count) + 1, draw: () => {} })), across)
    .map((line, i): Line => ({ ...line, parts: splitLine(shownSplits.slice(i * across, (i + 1) * across), area.w / across < NARROW_PANEL ? SHORT_BAR : LONGEST_BAR), ...(across === SPLITS.length && shownSplits.length === across ? { shares: SHARES } : {}) }))
  const actions = linesOf(measures.map(id => ({ rows: Math.min(MOST_ACTIONS, measureRows(ctx, id)), draw: (own: Context, part: Area) => measurePanel(own, part, id, ACTIONS) })), across === SPLITS.length ? Math.max(1, measures.length) : across)
  const others = heightOf(first) + heightOf(splits) + heightOf(actions), sessions = isShown(ctx, 'sessions') ? Math.max(Math.min(LEAST_SESSIONS, listedSessions(ctx).length || 1) + 2, area.h - others) : 0
  // Without the sessions the lines left go to the lists above that have more to show.
  let left = sessions ? 0 : Math.max(0, area.h - others)
  splits.forEach((line, i) => {
    const more = Math.min(left, Math.max(...rows.slice(i * across, (i + 1) * across)) + 3 - line.h)
    if (more > 0) { line.h += more; left -= more }
  })
  longPage(ctx, area, name, others + sessions, (own, whole) => drawLines(own, whole, [...first, ...splits, ...sessions ? [{ h: sessions, parts: [sessionPanel] }] : [], ...actions]))
}

function figures(ctx: Context, area: Area): void {
  const { screen, data: { money } } = ctx, { chars } = screen, period = shownPeriod(ctx), narrow = area.w < WIDTH.paired
  const first = narrow ? Math.floor(area.w / 4) : Math.max(24, Math.floor(area.w * 0.28)), other = Math.floor((area.w - first) / 3)
  const at = (index: number): Area => ({ x: area.x + (index ? first + (index - 1) * other : 0), y: area.y, w: index === 0 ? first : index === 3 ? area.w - first - 2 * other : other, h: area.h })
  const { input, read, written, output } = period?.tokens ?? { input: 0, read: 0, written: 0, output: 0 }, asked = input + read + written
  const tokens = { action: { do: 'go', page: 'breakdown', tab: 'other' }, tip: 'Open Breakdown, Tokens' } as const, cached = narrow ? 'Cached' : 'From cache'
  if (byTokens(ctx)) {
    const atLeast = period?.tokensAtLeast === true, size = (value: number): { values: string[]; atLeast: boolean } => ({ values: [!period ? '...' : atLeast && !value ? '?' : compact(value)], atLeast: atLeast && value > 0 })
    tiles(screen, [
      { area: at(0), tone: 'orange', label: 'Tokens', valueTone: 'gold', ...size(asked + output), notes: period ? [`${amount(ctx, period)} at API prices`, amount(ctx, period)] : [], open: { action: { do: 'go', page: 'breakdown', tab: 'model' }, tip: 'Open Breakdown, by model' } },
      { area: at(1), tone: 'blue', label: 'In', valueTone: 'blue', ...size(input), open: tokens },
      { area: at(2), tone: 'pink', label: 'Out', valueTone: 'pink', ...size(output), open: tokens },
      { area: at(3), tone: 'teal', label: cached, valueTone: 'teal', ...size(read), notes: asked ? [`${percent(read / asked)}, ${compact(written)} written`, percent(read / asked)] : [], open: tokens },
    ])
    return
  }
  const change = period?.change, hasNoPrice = period?.cost === 0 && period.atLeast, share = change && change.from > 0 && !hasNoPrice ? change.to / change.from - 1 : null
  const turn = share === null ? '' : `${share > 0 ? chars.up : chars.down} ${percent(Math.abs(share))}`
  // A long time is compared by its last months, which only the words can say.
  const turns = !turn || !change ? [] : change.since ? [`${turn} ${change.since}`] : [`${turn} vs ${change.than}`, turn]
  const each = period?.sessions && !hasNoPrice ? [`${amount(ctx, { cost: period.cost / period.sessions, estimated: period.estimated || period.atLeast || period.sessionsAtLeast }, 0)} each`] : []
  tiles(screen, [
    {
      area: at(0), tone: 'orange', label: narrow ? 'Cost' : 'Cost at API prices', valueTone: 'gold',
      values: !period ? ['...'] : hasNoPrice ? ['no price'] : [money.full(period.cost), money.short(period.cost)], atLeast: period?.atLeast && !hasNoPrice,
      notes: turns, open: { action: { do: 'go', page: 'breakdown', tab: 'project' }, tip: period ? `Where it went, ${money.full(period.cost)}` : 'Where it went' },
    },
    {
      area: at(1), tone: 'blue', label: 'Calls', valueTone: 'blue', values: period ? [count(period.calls), compact(period.calls)] : ['...'],
      notes: period ? [`${compact(input)} tokens in, ${compact(output)} out`, `${compact(input)} in, ${compact(output)} out`, `${compact(input)} in`] : [], open: { action: { do: 'go', page: 'breakdown', tab: 'model' }, tip: `Open Breakdown, by model${period ? `, ${count(period.calls)} calls` : ''}` },
    },
    {
      area: at(2), tone: 'pink', label: 'Sessions', valueTone: 'pink', values: period ? [count(period.sessions), compact(period.sessions)] : ['...'], atLeast: period?.sessionsAtLeast,
      notes: each, open: { action: { do: 'go', page: 'sessions' }, tip: 'Open Sessions' },
    },
    {
      area: at(3), tone: 'teal', label: cached, valueTone: 'teal', values: [!period ? '...' : asked ? percent(read / asked) : '?'],
      notes: period ? [`${compact(read)} tokens`, compact(read)] : [], open: tokens,
    },
  ])
}

const LONGEST_BAR = 9, SHORT_BAR = 5, NARROW_PANEL = 52
/// In one line models and activities get more room, for their figures. Two and two are still one half.
const SHARES = [0.21, 0.29, 0.28, 0.22]

/// Bars side by side are only comparable when they are equally long, so all on a line take the shortest one's room.
function splitLine(splits: SplitId[], longest: number): Line['parts'] {
  let shortest = longest
  return splits.map((split, i) => (ctx: Context, area: Area) => {
    if (i === 0) {
      const { screen } = ctx, trial = new Screen(screen.width, screen.height, screen.theme, screen.chars, screen.isLong)
      shortest = Math.min(longest, ...splits.map(other => splitPanel({ ...ctx, screen: trial }, area, other, { barRoom: longest }).bar).filter(room => room > 0))
    }
    splitPanel(ctx, area, split, { barRoom: shortest })
  })
}
