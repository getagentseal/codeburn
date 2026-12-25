/// Plans: how much is used, and whether it lasts.

import { isShort, type LimitView, modelOf, type PlanView, scarceModel, wasAsked, willLast } from '../data/plans.js'
import { moment, percent, shortMoment } from '../draw/numbers.js'
import { bar, chip, panel, paragraph } from '../draw/parts.js'
import type { Area } from '../draw/screen.js'
import { textWidth } from '../draw/text.js'
import type { Tone } from '../draw/theme.js'
import type { Action } from '../state.js'
import type { Context } from './context.js'

export const READ_LIMITS: { action: Action; tip: string } = { action: { do: 'effect', effect: { run: 'readLimits' } }, tip: 'Ask your tools for the limits' }

const past = (date: Date, now: Date): boolean => date.getTime() <= now.getTime()

/// What stands beside a limit: when it runs out, or when it starts again.
export function limitNote(limit: LimitView, now: Date, room = Infinity): string {
  const reset = limit.resetsAt && moment(limit.resetsAt, now)
  switch (limit.outlook) {
    case 'reset': return 'has reset since'
    case 'usedUp': return reset ? `resets ${reset}` : 'used up'
    case 'runsOut': return past(limit.outAt!, now) ? 'likely used up' : [`runs out ${moment(limit.outAt!, now)}`, `out ${moment(limit.outAt!, now)}`].find(text => textWidth(text) <= room) ?? 'runs out'
    case 'fast': return `fast, till ${reset}`
    case 'nearly': return 'almost used up'
    default: return reset ? `resets ${reset}` : 'reset unknown'
  }
}

export function shortNote(limit: LimitView, now: Date): string {
  switch (limit.outlook) {
    case 'reset': return 'reset'
    case 'usedUp': return 'used up'
    case 'runsOut': return past(limit.outAt!, now) ? 'used up?' : `out ${shortMoment(limit.outAt!, now)}`
    case 'nearly': return 'almost up'
    default: return limit.resetsAt ? shortMoment(limit.resetsAt, now) : '?'
  }
}

/// What is said of a model that is scarcer than its plan, in as many words as fit.
export function modelNote(limit: LimitView, now: Date, room = Infinity): string {
  const model = modelOf(limit.label), isOut = limit.outlook === 'usedUp', isNearly = limit.outlook === 'nearly', isLikely = !isOut && !isNearly && past(limit.outAt!, now)
  const says = isOut ? ['used up', 'is out', 'out'] : isNearly ? ['almost used up', 'almost up', 'low'] : isLikely ? ['likely used up', 'used up?', 'out?'] : [`out ${moment(limit.outAt!, now)}`, `out ${shortMoment(limit.outAt!, now)}`, 'out']
  return says.map(words => `${model} ${words}`).find(text => textWidth(text) <= room) ?? says.at(-1)!
}

/// The verdict on a whole plan, or on the model that will be missing in it.
export function planVerdict(plan: PlanView, now: Date): string {
  const limit = plan.limits[0], model = scarceModel(plan)
  if (!limit) return plan.problem ?? 'no limits known'
  if (model) return modelNote(model, now)
  switch (limit.outlook) {
    case 'reset': return 'has reset since'
    case 'usedUp': return 'used up'
    case 'runsOut': return past(limit.outAt!, now) ? 'likely used up by now' : `runs out ${moment(limit.outAt!, now)}`
    case 'nearly': return 'almost used up'
    case 'fast': return 'going fast'
    case 'lasts': return willLast(plan) ? 'will last' : ''
    case 'unknown': return ''
  }
}

export const usedText = (limit: LimitView | undefined): string => limit?.used == null ? '?' : percent(limit.used)
export const limitTone = (limit: LimitView | undefined, calm: Tone = 'ink'): Tone => isShort(limit) ? 'red' : limit?.outlook === 'nearly' ? 'amber' : calm
export const limitBar = (ctx: Context, x: number, y: number, room: number, limit: LimitView | undefined): void => bar(ctx.screen, x, y, room, limit?.used ?? 0, { until: limit?.projected ?? 0 })

/// When the oldest of the readings was taken.
export function readNote(plans: PlanView[], now: Date): string {
  const times = plans.flatMap(plan => plan.readAt ? [plan.readAt.getTime()] : [])
  return times.length ? `read ${moment(new Date(Math.min(...times)), now)}` : ''
}

export function invitePlans(ctx: Context, area: Area): void {
  const next = paragraph(ctx.screen, { ...area, h: Math.max(1, area.h - 2) }, 'See how much of each plan is left, and if it lasts.')
  if (next + 1 < area.y + area.h) chip(ctx.screen, area.x, next + 1, 'Read my limits', READ_LIMITS, { selected: true })
}

const PLANS_LIST = 'plans'
const AWAY = { signedOut: ['no login found', 'no login'], notRunning: ['app not open', 'not open'] }

/// The page Plans has them all.
export const plansAtHand = ({ plans }: Context): PlanView[] => plans.filter(plan => !plan.isIdle)

/// A click on a plan nobody has asked about yet asks.
export const planLink = (plan: PlanView, usual: { action: Action; tip: string }): { action: Action; tip: string } => wasAsked(plan) ? usual : { ...READ_LIMITS, tip: `Read the limits of ${plan.name}` }

export function planPanel(ctx: Context, area: Area, options: { box?: boolean } = {}): void {
  const { screen, state, now } = ctx, plans = plansAtHand(ctx)
  const room = panel(screen, area, 'orange', { title: 'Plans', open: options.box ? undefined : { action: { do: 'go', page: 'plans' }, tip: 'Open Plans' }, note: readNote(plans, now), noteOpen: READ_LIMITS })
  if (!plans.length) { invitePlans(ctx, room); return }
  const last = Math.max(0, plans.length - room.h), top = Math.min(state.scroll[PLANS_LIST] ?? 0, last), tight = room.w < 46
  const names = Math.min(Math.max(...plans.map(plan => textWidth(plan.name))), room.w >= 50 ? 20 : 15), notes = tight ? 9 : 18, bars = Math.min(26, room.w - names - notes - 7)
  plans.slice(top, top + room.h).forEach((plan, i) => {
    const limit = plan.limits[0], model = scarceModel(plan), y = room.y + i, short = isShort(limit), used = room.x + room.w - notes - 1
    screen.put(room.x, y, screen.cut(plan.name, names), 'ink', { bold: short })
    if (bars >= 5) limitBar(ctx, room.x + names + 1, y, bars, limit)
    screen.putRight(used, y, usedText(limit), limitTone(limit))
    const note = model ? modelNote(model, now, notes) : limit ? tight ? shortNote(limit, now) : limitNote(limit, now, notes) : plan.away ? AWAY[plan.away][tight ? 1 : 0] : tight ? 'not read' : wasAsked(plan) ? 'limits not read' : 'click to read'
    screen.put(used + 1, y, screen.cut(note, notes), limitTone(model ?? limit, 'sub'))
    const action: Action = options.box ? { do: 'open', overlay: { kind: 'plan', id: plan.id } } : { do: 'go', page: 'plans', pick: plan.id }
    const link = planLink(plan, { action, tip: plan.problem ? `${plan.name}: ${plan.problem}` : `Open ${plan.name}` })
    screen.click({ x: room.x - 1, y, w: room.w + 2, h: 1 }, link.action, link.tip, { row: { list: PLANS_LIST, id: plan.id } })
  })
  screen.wheels.push({ ...area, list: PLANS_LIST, top, last, page: room.h, ids: plans.map(plan => plan.id) })
  if (last > 0) {
    const atEnd = top >= last, text = ` ${atEnd ? top : last - top} more ${atEnd ? screen.chars.up : screen.chars.down} `
    screen.put(room.x, area.y + area.h - 1, text, 'sub')
    screen.click({ x: room.x, y: area.y + area.h - 1, w: textWidth(text), h: 1 }, { do: 'scroll', list: PLANS_LIST, to: atEnd ? 0 : last }, atEnd ? 'Back to the first' : 'Show the rest')
  }
}
