/// What is running now, and what it costs while it runs.

import { panel, paragraph } from '../draw/parts.js'
import type { Area } from '../draw/screen.js'
import { type Context, waiting, WIDTH } from '../panels/context.js'
import { computerPanel, recentCostPanel, RUN_CARD_HEIGHT, runCard, runningSessions } from '../panels/live.js'
import { planPanel } from '../panels/plans.js'
import { sessionPanel } from '../panels/sessions.js'

const NOTHING_HEIGHT = 5, COMPUTER_WIDTH = 48, LOWEST_CHART = 5, HIGHEST_CHART = 24, LOWEST_LIST = 4

export function livePage(ctx: Context, area: Area): void {
  const narrow = area.w < WIDTH.paired, half = Math.floor(area.w / 2), runs = runningSessions(ctx), across = narrow ? 1 : 2
  const sessions = ctx.data.periods.today?.sessionList ?? []

  const cards = runs.length ? Math.ceil(runs.length / across) * RUN_CARD_HEIGHT : NOTHING_HEIGHT
  const below = Math.max(LOWEST_LIST, Math.min(Math.max(0, sessions.length - runs.length), 12), Math.min(ctx.plans.length, 12)) + 2
  const chart = narrow ? LOWEST_CHART : Math.max(LOWEST_CHART, Math.min(HIGHEST_CHART, area.h - cards - below)), room = Math.max(0, area.h - chart)
  const fitting = Math.max(1, Math.floor((room - LOWEST_LIST - 2) / RUN_CARD_HEIGHT)) * RUN_CARD_HEIGHT
  const shownCards = cards <= room ? Math.min(cards, runs.length > across ? fitting : cards) : Math.min(fitting, room), shown = runs.slice(0, shownCards / RUN_CARD_HEIGHT * across)
  // A running session without room for its card is still in the list.
  const others = sessions.filter(session => !shown.some(run => run.id === session.id)).sort((a, b) => b.start.getTime() - a.start.getTime())

  if (narrow) recentCostPanel(ctx, { ...area, h: chart })
  else {
    const computer = area.w >= WIDTH.roomy ? COMPUTER_WIDTH : half
    recentCostPanel(ctx, { ...area, w: area.w - computer, h: chart })
    computerPanel(ctx, { ...area, x: area.x + area.w - computer, w: computer, h: chart })
  }

  const y = area.y + chart
  if (runs.length) {
    shown.forEach((run, i) => {
      const column = i % across
      runCard(ctx, { x: area.x + column * half, y: y + Math.floor(i / across) * RUN_CARD_HEIGHT, w: narrow ? area.w : column ? area.w - half : half, h: RUN_CARD_HEIGHT }, run, i)
    })
  } else nothingRuns(ctx, { ...area, y, h: Math.min(NOTHING_HEIGHT, room) })

  const under = y + (runs.length ? shownCards : NOTHING_HEIGHT), left = area.y + area.h - under
  if (left < 3) return
  if (narrow) { planPanel(ctx, { ...area, y: under, h: left }); return }
  planPanel(ctx, { ...area, y: under, w: half, h: left })
  sessionPanel(ctx, { x: area.x + half, y: under, w: area.w - half, h: left }, { title: shown.length < runs.length ? 'Also today' : 'Earlier today', id: 'earlier', rows: others })
}

function nothingRuns(ctx: Context, area: Area): void {
  const known = ctx.data.live !== null, room = panel(ctx.screen, area, 'green', { title: known ? 'Nothing is running' : 'Running' })
  if (known) paragraph(ctx.screen, room, 'Claude Code and Kimi Code sessions show up here by themselves while they work: what they work on, how full their context is, what they cost.', 'sub')
  else if (ctx.data.periods.today) ctx.screen.put(room.x, room.y, 'CodeBurn could not look for running sessions.', 'sub')
  else waiting(ctx, room, 'period:today')
}
