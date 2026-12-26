/// Every plan with all its limits, and what the work of this month would have cost without them.

import { isPartOfProjects } from '../data/data.js'
import type { SplitRow } from '../data/period.js'
import { isShort, type PlanView, scarceModel, wasAsked } from '../data/plans.js'
import { MONTH_NAMES } from '../draw/numbers.js'
import { bar, panel, paragraph } from '../draw/parts.js'
import type { Area } from '../draw/screen.js'
import { textWidth, wrap } from '../draw/text.js'
import { amount, type Context, roundAmount, WIDTH } from '../panels/context.js'
import { invitePlans, limitBar, limitNote, planLink, planVerdict, shortNote, usedText, limitTone } from '../panels/plans.js'

const CARDS_LIST = 'plan-cards', LOWEST_CARD = 5, NARROWEST_CARD = 38, LONGEST_BAR = 60
/// Of a limit on its card: "resets Thu 12:57" takes NOTE, or "Thu" SHORT_NOTE, the percent PERCENT, and the bar at least SHORT_BAR.
const LONGEST_NAME = 28, NOTE = 18, SHORT_NOTE = 11, PERCENT = 6, SHORT_BAR = 6, FRAME = 4

export function plansPage(ctx: Context, area: Area): void {
  const { screen, state, plans } = ctx
  if (!plans.length) { invitePlans(ctx, panel(screen, { ...area, h: Math.min(5, area.h) }, 'orange', { title: 'Plans' })); return }
  const names = Math.min(LONGEST_NAME, Math.max(10, ...plans.flatMap(limitsOnCard).map(limit => textWidth(limit.label)))) + 1
  const fitting = (card: number): number => Math.max(1, Math.min(4, plans.length, Math.floor(area.w / card)))
  const tallest = Math.max(LOWEST_CARD, Math.max(...plans.map(plan => limitsOnCard(plan).length)) + 3)
  // Fewer cards beside each other leave room for whole names and times, as long as every limit stays on screen.
  const across = [NOTE, SHORT_NOTE].map(note => fitting(names + note + PERCENT + SHORT_BAR + FRAME)).find(count => Math.ceil(plans.length / count) * tallest <= area.h) ?? fitting(NARROWEST_CARD), down = Math.ceil(plans.length / across), width = Math.floor(area.w / across)
  const told = Math.max(...plans.map(plan => plan.limits.length ? 0 : wrap(emptyText(plan), width - FRAME).length + 4))
  const height = Math.max(LOWEST_CARD, Math.min(Math.max(tallest, told), Math.floor(area.h / down)))
  const visible = Math.max(1, Math.floor(area.h / height)), last = Math.max(0, down - visible)
  const picked = plans.findIndex(plan => plan.id === state.pick), top = Math.min(state.scroll[CARDS_LIST] ?? (picked < 0 ? 0 : Math.max(0, Math.floor(picked / across) - visible + 1)), last)
  plans.slice(top * across, (top + visible) * across).forEach((plan, i) => {
    const column = i % across, x = area.x + column * width
    planCard(ctx, { x, y: area.y + Math.floor(i / across) * height, w: column === across - 1 ? area.x + area.w - x : width, h: height }, plan, names)
  })
  screen.wheels.push({ ...area, list: CARDS_LIST, top, last, page: visible, ids: plans.map(plan => plan.id), across })
  const used = Math.min(down, visible) * height
  if (area.h - used >= LOWEST_CARD) worthPanel(ctx, { ...area, y: area.y + used, h: area.h - used })
}

/// What a card without limits says in their place.
const emptyText = (plan: PlanView): string => !wasAsked(plan) ? 'click to read its limits' : plan.problem ?? 'no limits known'

/// What is left in a pool inside the plan is a detail, shown with all its limits.
const limitsOnCard = (plan: PlanView): PlanView['limits'] => plan.limits.filter(limit => limit.part !== 'pool')

/// The month's work with a plan's tool. Null when two plans share the tool, because nobody can tell them apart.
function monthOf(ctx: Context, plan: PlanView): SplitRow | null {
  // A plan pays for every project, so part of them would say too little about it.
  if (!plan.tool || isPartOfProjects(ctx.data.scope) || ctx.plans.filter(other => other.tool === plan.tool).length > 1) return null
  const row = ctx.data.periods.month?.rows.tool.find(row => row.key === plan.tool)
  return row ?? null
}

function planCard(ctx: Context, area: Area, plan: PlanView, longestName: number): void {
  const { screen, state, now } = ctx, tone = isShort(plan.limits[0]) ? 'red' : 'orange', month = monthOf(ctx, plan), says = plan.limits.length ? planVerdict(plan, now) : '', room = area.w - textWidth(says) - (says ? 9 : 6)
  const inside = panel(screen, area, tone, { title: screen.cut(plan.name, Math.max(12, room)), note: says, noteTone: limitTone(scarceModel(plan) ?? plan.limits[0], 'sub') })
  if (plan.id === state.pick) screen.put(area.x, area.y, screen.chars.dot, tone, { bold: true })
  const { action, tip } = planLink(plan, { action: { do: 'open', overlay: { kind: 'plan', id: plan.id } }, tip: plan.problem ?? `All limits of ${plan.name}` })
  screen.click(area, action, tip, { glow: 'frame', row: { list: CARDS_LIST, id: plan.id } })

  const right = inside.x + inside.w, names = Math.min(longestName, inside.w - PERCENT - SHORT_BAR), left = inside.w - names - PERCENT - SHORT_BAR, notes = left >= NOTE ? NOTE : left >= SHORT_NOTE ? SHORT_NOTE : 0, bars = inside.w - names - notes - PERCENT
  const lines = Math.max(1, inside.h - 1), limits = limitsOnCard(plan)
  limits.slice(0, lines).forEach((limit, i) => {
    const y = inside.y + i
    screen.put(inside.x, y, screen.cut(limit.label, names - 1), 'sub')
    if (bars >= 3) limitBar(ctx, inside.x + names, y, bars, limit)
    screen.putRight(right - notes, y, usedText(limit), limitTone(limit), { bold: true })
    if (notes) screen.putRight(right, y, screen.cut(notes === NOTE ? limitNote(limit, now, notes - 1) : shortNote(limit, now), notes - 1), limitTone(limit, 'mute'))
  })
  if (!plan.limits.length) paragraph(screen, { ...inside, h: Math.max(1, inside.h - 2) }, emptyText(plan), 'sub')
  if (inside.h - 1 < Math.max(1, Math.min(limits.length, lines))) return
  worthLine(ctx, { ...inside, y: inside.y + inside.h - 1, h: 1 }, plan, month)
}

function worthLine(ctx: Context, area: Area, plan: PlanView, month: SplitRow | null): void {
  const { screen } = ctx, pays = plan.price === null ? '' : `${wasAsked(plan) ? 'pay' : 'you entered'} ${roundAmount(ctx, plan.price)}`
  let x = screen.put(area.x, area.y, screen.cut(pays, area.w), 'sub')
  if (!month) return
  const text = month.cost === null ? 'work has no price' : `${pays ? 'work' : 'Work'} worth `
  if (x + 2 + textWidth(text) > area.x + area.w) return
  const start = x
  x = screen.put(x, area.y, `${pays ? ', ' : ''}${text}`, 'sub')
  if (month.cost !== null) screen.put(x, area.y, screen.cut(amount(ctx, month, area.w), area.x + area.w - x), 'gold')
  if (month.name) screen.click({ x: start, y: area.y, w: area.x + area.w - start, h: 1 }, { do: 'go', page: 'sessions', period: 'month', filter: { tool: month.name } }, `Sessions with ${month.name}`)
}

function worthPanel(ctx: Context, area: Area): void {
  const { screen, plans, now } = ctx
  const rows = plans.flatMap(plan => { const month = monthOf(ctx, plan); return month?.cost != null && plan.price !== null ? [{ plan, cost: month.cost, price: plan.price, estimated: month.estimated, atLeast: month.atLeast }] : [] })
  if (!rows.length) return
  const room = panel(screen, { ...area, h: Math.min(area.h, rows.length + 2) }, 'gold', {
    title: `${MONTH_NAMES[now.getMonth()]}: the work at API prices against what you pay`, note: rows.length < plans.length && area.w >= WIDTH.roomy ? 'only plans with a price of their own' : '',
  })
  const names = Math.min(24, Math.max(...rows.map(row => textWidth(row.plan.name)))) + 2, bars = Math.min(LONGEST_BAR, room.w - names - 38), most = Math.max(...rows.map(row => Math.max(row.cost, row.price)), 0.01)
  rows.slice(0, room.h).forEach((row, i) => {
    const y = room.y + i, end = room.x + names + Math.max(0, bars) + 13
    screen.put(room.x, y, screen.cut(row.plan.name, names - 2), 'ink')
    if (bars >= 5) bar(screen, room.x + names, y, bars, row.cost / most)
    screen.putRight(end, y, amount(ctx, row, 40), 'gold')
    screen.put(end + 2, y, screen.cut(`you pay ${roundAmount(ctx, row.price)}`, room.x + room.w - end - 2), 'sub')
  })
}
