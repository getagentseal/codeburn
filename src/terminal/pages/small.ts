/// Two views for a small window: a narrow one beside a coding agent, and a few lines below it.

import { shownPeriodId } from '../data/data.js'
import { clock, percent } from '../draw/numbers.js'
import { figure, FIGURE_HEIGHT, figureWidth, panel } from '../draw/parts.js'
import type { Area } from '../draw/screen.js'
import { headline } from '../panels/headline.js'
import { atLeast, type Context, nameOfPeriod, scopeWords, waiting, WIDTH } from '../panels/context.js'
import { CHART_HEIGHT, chartPanel } from '../panels/chart.js'
import type { Line } from '../panels/long.js'
import { computerPanel, RUN_CARD_HEIGHT, runCard, runningSessions } from '../panels/live.js'
import { planPanel, plansAtHand } from '../panels/plans.js'
import { sessionPanel } from '../panels/sessions.js'
import { flow, isShown } from './overview.js'

const LARGE_FROM = 22, COMPUTER_HEIGHT = 5

/// Today's cost, what runs now, the plans and the computer, and under them all that the Overview has.
export function narrowPage(ctx: Context, area: Area): void {
  const { screen, data, now } = ctx, { today } = data.periods, runs = runningSessions(ctx)
  const next = screen.put(area.x + 1, area.y, 'CodeBurn', 'orange', { bold: true, color: screen.theme.brand })
  screen.put(next + 1, area.y, screen.cut(scopeWords(ctx), area.x + area.w - next - 8), 'sub')
  screen.putRight(area.x + area.w - 1, area.y, clock(now), 'sub')
  const room = { ...area, y: area.y + 1, h: area.h - 1 }
  if (!today) { waiting(ctx, { ...room, x: area.x + 1, w: area.w - 2 }, 'period:today'); return }
  const shown = shownPeriodId(ctx)
  flow(ctx, room, 'narrow', [
    { h: hasFigure(ctx) ? FIGURE_HEIGHT + 2 : 1, parts: [todayCost] },
    ...runs.length ? runs.map((run): Line => ({ h: RUN_CARD_HEIGHT, parts: [(own, part) => runCard(own, part, run)] })) : [{ h: 3, parts: [nothingRuns] }],
    ...isShown(ctx, 'plans') ? [{ h: (plansAtHand(ctx).length || 3) + 2, parts: [(own: Context, part: Area) => planPanel(own, part, { box: true })] }] : [],
    ...data.computer ? [{ h: COMPUTER_HEIGHT, parts: [computerPanel] }] : [],
    // Today has nothing to list yet.
    ...shown === ctx.state.period ? [] : [{ h: 1, parts: [(own: Context, part: Area) => own.screen.put(part.x + 1, part.y, `The last ${nameOfPeriod(own, shown)}`, 'ink', { bold: true })] }],
    ...isShown(ctx, 'chart') ? [{ h: CHART_HEIGHT, parts: [chartPanel] }] : [],
  ])
}

function nothingRuns({ screen, data }: Context, area: Area): void {
  const inside = panel(screen, area, 'green', { title: 'Running' })
  screen.put(inside.x, inside.y, data.live ? 'Nothing at the moment' : 'Not known', 'sub')
}

const hasFigure = ({ screen }: Context): boolean => screen.height >= LARGE_FROM && !screen.chars.plain

function todayCost(ctx: Context, area: Area): void {
  const { screen, data } = ctx, today = data.periods.today!, { chars } = screen, mark = atLeast(ctx, today.atLeast)
  const change = today.change && today.change.from > 0 ? today.cost / today.change.from - 1 : null
  if (area.h < FIGURE_HEIGHT) {
    screen.put(screen.put(area.x + 1, area.y, mark + data.money.full(today.cost), 'gold', { bold: true }), area.y, ' today', 'ink')
    return
  }
  const y = area.y + 1, x = screen.put(area.x + 1, y, mark, 'gold', { bold: true }), text = data.money.fit(today.cost, area.w - 12 - mark.length, figureWidth), end = figure(screen, x, y, text, 'gold') + 2
  screen.put(end, y, 'today', 'ink')
  if (change !== null) screen.put(end, y + 1, `${change > 0 ? chars.up : chars.down} ${percent(Math.abs(change))}`, 'sub')
}

export function lowPage(ctx: Context, area: Area): number {
  const { screen } = ctx, runs = runningSessions(ctx), h = area.h - 1, y = area.y + 1, cards = runs.length > 0 && h >= RUN_CARD_HEIGHT
  headline(ctx, { ...area, h: 1 })
  const columns = area.w >= WIDTH.wide && cards ? 4 : area.w >= WIDTH.roomy ? 3 : area.w >= WIDTH.paired ? 2 : 1, width = Math.floor(area.w / columns)
  const at = (column: number): Area => ({ x: area.x + column * width, y, w: column === columns - 1 ? area.w - column * width : width, h })
  let shown = 0
  if (columns > 1) { if (cards) { runCard(ctx, at(0), runs[0]!); shown++ } else chartPanel(ctx, at(0)) }
  if (columns > 2) { if (cards && runs[1]) { runCard(ctx, at(1), runs[1]); shown++ } else sessionPanel(ctx, at(1)) }
  if (columns > 3) computerPanel(ctx, at(2))
  planPanel(ctx, at(columns - 1), { box: true })
  return screen.width >= WIDTH.small ? runs.length - shown : 0
}
