/// The larger boxes: keys, one session, one plan, and the fixes made earlier.

import type { PlanView } from '../data/plans.js'
import type { SessionView } from '../data/period.js'
import { fixedPanel } from '../pages/optimize.js'
import { type Context, isSmall, roundAmount } from '../panels/context.js'
import { limitBar, limitNote, usedText } from '../panels/plans.js'
import { sessionDetails } from '../panels/sessions.js'
import { box, centered, CLOSE, coverPage } from './box.js'

const KEYS: Array<[keys: string, does: string]> = [
  ['Click', 'open anything'], ['Wheel', 'scroll the panel under the mouse'], ['Shift + drag', 'select text'], ['Arrows, 1-6', 'time'], ['d', 'one day, the arrows change it'], ['i s e l o c', 'the pages'], ['Tab', 'next panel'],
  ['j k, up down', 'choose a row'], ['g G', 'first and last row'], ['Space', 'a page further'], ['Enter', 'open it'], ['v', 'next tab in a panel'], ['x', 'sort by the next column'], ['Esc, b', 'back'], ['/', 'find anything'],
  ['p', 'one tool, on every page'], ['u', 'cost or tokens'], ['h', 'hide or show panels'], ['t', 'colors'], ['r', 'read the limits again'], ['f', 'fix it, on Optimize'], ['m', 'mouse on or off'], ['q', 'quit'],
]
const SMALL_KEYS: typeof KEYS = [
  ['Esc, b', 'back'], ['q', 'quit'], ['Click', 'open a session or plan'], ['Wheel', 'scroll the panel'], ['j k, up down', 'choose'], ['Tab', 'next panel'], ['Enter', 'open it'], ['Space', 'scroll the page'], ['u', 'cost or tokens'], ['h', 'hide or show panels'], ['t', 'colors'], ['m', 'mouse on or off'],
]
const KEY_ROOM = 15

export function helpBox({ screen }: Context): void {
  const keys = isSmall(screen.width, screen.height) ? SMALL_KEYS : KEYS
  // Too low for one column: two keep every key on the screen.
  const across = keys.length + 2 > screen.height - 2 && screen.width >= 90 ? 2 : 1, down = Math.ceil(keys.length / across)
  const room = box(screen, centered(screen, Math.min(screen.width - 4, across === 2 ? 88 : 54), Math.min(screen.height - 2, down + 2)), 'orange', { title: 'Mouse and keys' }), width = Math.floor(room.w / across)
  keys.forEach(([key, does], i) => {
    const x = room.x + Math.floor(i / down) * width, y = room.y + i % down
    if (y >= room.y + room.h) return
    screen.put(x, y, key, 'orange', { bold: true })
    screen.put(x + KEY_ROOM, y, screen.cut(does, width - KEY_ROOM - 1), 'ink')
  })
}

export function sessionBox(ctx: Context, session: SessionView): void {
  const { screen, data } = ctx, prompts = data.insights[session.id]?.prompts.length ?? 0
  const area = centered(screen, Math.min(screen.width - 4, 74), Math.min(screen.height - 2, 18 + Math.min(prompts, 14)))
  sessionDetails(ctx, box(screen, area, 'pink', { title: `${screen.chars.back} Back`, open: { ...CLOSE, tip: 'Back' } }), session)
}

export function planBox(ctx: Context, plan: PlanView): void {
  const { screen, now } = ctx, lines = Math.max(1, plan.limits.length) * 2 + 1
  const room = box(screen, centered(screen, Math.min(screen.width - 2, 56), Math.min(screen.height - 1, lines + 2)), 'orange', { title: screen.cut(plan.name, screen.width - 20) })
  if (!plan.limits.length) screen.put(room.x, room.y, screen.cut(plan.problem ?? 'no limits known', room.w), 'ink')
  plan.limits.slice(0, Math.max(1, Math.floor(room.h / 2))).forEach((limit, i) => {
    const y = room.y + i * 2, short = limit.outlook === 'usedUp' || limit.outlook === 'runsOut'
    screen.put(room.x, y, screen.cut(`${limit.label}, ${limitNote(limit, now)}`, room.w), short ? 'red' : 'ink')
    if (y + 1 >= room.y + room.h) return
    limitBar(ctx, room.x, y + 1, room.w - 6, limit)
    screen.putRight(room.x + room.w, y + 1, usedText(limit), 'ink')
  })
  if (room.h >= lines) screen.put(room.x, room.y + room.h - 1, plan.price === null ? 'price not known' : `you pay ${roundAmount(ctx, plan.price)} a month`, 'sub')
}

export function fixedBox(ctx: Context): void {
  const { screen, data } = ctx, area = centered(screen, Math.min(screen.width - 2, 78), Math.min(screen.height - 2, (data.findings?.appliedFixes.length ?? 0) + 2))
  coverPage(screen)
  screen.click(area, null, '', { glow: 'none' })
  fixedPanel(ctx, area, { box: true })
}

/// Shown for a moment when the thing asked for is no longer there.
export function goneBox({ screen }: Context): void {
  const room = box(screen, centered(screen, Math.min(screen.width - 2, 48), 3), 'orange', { title: 'Not here any more' })
  screen.put(room.x, room.y, screen.cut('It is not among the sessions read so far.', room.w), 'sub')
}
