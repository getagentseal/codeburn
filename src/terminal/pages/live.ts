/// What is running now, and how busy the computer is with it.

import { foldRuns } from '../data/period.js'
import { panel, paragraph } from '../draw/parts.js'
import type { Area } from '../draw/screen.js'
import { type Context, waiting, WIDTH } from '../panels/context.js'
import { computerPanel, RUN_CARD_HEIGHT, runCard, runningSessions } from '../panels/live.js'
import { sessionPanel } from '../panels/sessions.js'

const CARD_WIDTH = 52, COMPUTER_WIDTH = 60, COMPUTER_HEIGHT = 5, LOWEST_LIST = 6

export function livePage(ctx: Context, area: Area): void {
  const runs = runningSessions(ctx), isNarrow = area.w < WIDTH.paired, side = isNarrow ? 0 : Math.min(COMPUTER_WIDTH, Math.floor(area.w / 2)), room = area.w - side
  const across = Math.max(1, Math.min(runs.length, Math.floor(room / CARD_WIDTH))), below = LOWEST_LIST + (isNarrow ? COMPUTER_HEIGHT : 0)
  const down = Math.max(1, Math.min(Math.ceil(runs.length / across), Math.floor((area.h - below) / RUN_CARD_HEIGHT))), shown = runs.slice(0, across * down)
  const width = Math.floor(room / across), height = down * RUN_CARD_HEIGHT

  shown.forEach((run, i) => {
    const column = i % across, isLast = column === across - 1 || i === shown.length - 1
    runCard(ctx, { x: area.x + column * width, y: area.y + Math.floor(i / across) * RUN_CARD_HEIGHT, w: isLast ? room - column * width : width, h: RUN_CARD_HEIGHT }, run)
  })
  if (!runs.length) nothingRuns(ctx, { ...area, w: room, h: height })
  computerPanel(ctx, isNarrow ? { ...area, y: area.y + height, h: COMPUTER_HEIGHT } : { ...area, x: area.x + room, w: side, h: height })

  // A running session without room for its card is still in the list.
  const rows = foldRuns((ctx.data.periods.today?.sessionList ?? []).filter(session => !shown.some(run => run.id === session.id))).sort((a, b) => b.start.getTime() - a.start.getTime())
  const y = area.y + height + (isNarrow ? COMPUTER_HEIGHT : 0), left = area.y + area.h - y
  if (left >= 3) sessionPanel(ctx, { ...area, y, h: Math.min(left, Math.max(1, rows.length) + 2) }, { title: shown.length < runs.length ? 'Also today' : 'Earlier today', id: 'earlier', rows })
}

function nothingRuns(ctx: Context, area: Area): void {
  const known = ctx.data.live !== null, room = panel(ctx.screen, area, 'green', { title: known ? 'Nothing is running' : 'Running' })
  if (known) paragraph(ctx.screen, room, 'Claude Code and Kimi Code sessions show up here while they work.', 'sub')
  else if (ctx.data.periods.today) ctx.screen.put(room.x, room.y, 'CodeBurn could not look for running sessions.', 'sub')
  else waiting(ctx, room, 'period:today')
}
