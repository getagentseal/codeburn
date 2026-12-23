/// Two small views for a split: a narrow one beside a coding agent, a low one below it.

import { clock, percent } from '../draw/numbers.js'
import { figure, FIGURE_HEIGHT, figureWidth, panel } from '../draw/parts.js'
import type { Area } from '../draw/screen.js'
import { headline } from '../panels/headline.js'
import { atLeast, type Context, scopeWords, WIDTH } from '../panels/context.js'
import { chartPanel } from '../panels/chart.js'
import { computerPanel, RUN_CARD_HEIGHT, runCard, runningSessions } from '../panels/live.js'
import { planPanel } from '../panels/plans.js'
import { sessionPanel } from '../panels/sessions.js'
import { splitPanel } from '../panels/splits.js'

const LARGE_FROM = 22, COMPUTER_HEIGHT = 5

/// Answers with how many running sessions found no room.
export function narrowPage(ctx: Context, area: Area): number {
  const { screen, data, now } = ctx, today = data.periods.today, runs = runningSessions(ctx), end = area.y + area.h
  const next = screen.put(area.x + 1, area.y, 'CodeBurn', 'orange', { bold: true })
  screen.put(next + 1, area.y, screen.cut(scopeWords(ctx), area.x + area.w - next - 8), 'sub')
  screen.putRight(area.x + area.w - 1, area.y, clock(now), 'sub')
  let y = area.y + 1, shown = 0
  const room = (): number => end - y
  if (!today) { screen.put(area.x + 1, y, 'Reading...', 'sub'); y++ }
  else y = todayCost(ctx, { ...area, y, h: room() })
  for (const run of runs) if (room() - RUN_CARD_HEIGHT > 3) { runCard(ctx, { ...area, y, h: RUN_CARD_HEIGHT }, run); shown++; y += RUN_CARD_HEIGHT }
  if (!runs.length && room() > 6) {
    const inside = panel(screen, { ...area, y, h: 3 }, 'green', { title: 'Running' })
    screen.put(inside.x, inside.y, data.live ? 'Nothing at the moment' : 'Not known', 'sub')
    y += 3
  }
  const plans = Math.min(ctx.plans.length + 2 || 5, room())
  if (plans >= 3) { planPanel(ctx, { ...area, y, h: plans }, { box: true }); y += plans }
  if (room() >= COMPUTER_HEIGHT && data.computer) { computerPanel(ctx, { ...area, y, h: COMPUTER_HEIGHT }); y += COMPUTER_HEIGHT }
  if (room() >= 4 && today?.rows.project.length) splitPanel(ctx, { ...area, y, h: Math.min(room(), today.rows.project.length + 2) }, 'project')
  return runs.length - shown
}

function todayCost(ctx: Context, area: Area): number {
  const { screen, data } = ctx, today = data.periods.today!, { chars } = screen, mark = atLeast(ctx, today.atLeast)
  const change = today.change && today.change.from > 0 ? today.cost / today.change.from - 1 : null
  if (screen.height < LARGE_FROM || chars.plain) {
    screen.put(screen.put(area.x + 1, area.y, mark + data.money.full(today.cost), 'gold', { bold: true }), area.y, ' today', 'ink')
    return area.y + 1
  }
  const y = area.y + 1, x = screen.put(area.x + 1, y, mark, 'gold', { bold: true }), text = data.money.fit(today.cost, area.w - 12 - mark.length, figureWidth), end = figure(screen, x, y, text, 'gold') + 2
  screen.put(end, y, 'today', 'ink')
  if (change !== null) screen.put(end, y + 1, `${change > 0 ? chars.up : chars.down} ${percent(Math.abs(change))}`, 'sub')
  return y + FIGURE_HEIGHT + 1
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
