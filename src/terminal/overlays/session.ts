/// One session opened: what its cost was made of, what stood out, and every prompt.

import { isExplained } from '../data/data.js'
import type { Insight, Note, Prompt } from '../data/insight.js'
import type { SessionView, TokenKinds } from '../data/period.js'
import { clock, compact, count, dayKey, dayMonth, duration, percent, plural, weekday } from '../draw/numbers.js'
import { bar, dot, list, paragraph } from '../draw/parts.js'
import type { Area } from '../draw/screen.js'
import { textWidth } from '../draw/text.js'
import { makerTone } from '../draw/theme.js'
import { amount, type Context, WIDTH } from '../panels/context.js'
import { costFigure } from '../panels/sessions.js'
import { box, centered, CLOSE } from './box.js'

const WIDEST = 156, NARROW = 78, FIGURES = 46, GAP = 4, MOST_NOTES = 5, MOST_MODELS = 4
/// Title, facts, figure, kinds of token, models and helpers, with the lines between them.
const FIGURE_LINES = 20
/// In one column the prompts keep this many lines, and the figures get no fewer than they need.
const PROMPT_LINES = 12, LEAST_FIGURES = 5

export function sessionBox(ctx: Context, session: SessionView): void {
  const { screen, data } = ctx, known = data.insights[session.id], waits = !known && isExplained(session) && !data.failures[`insight:${session.id}`], wide = screen.width >= WIDTH.roomy && (known !== undefined || waits)
  const notes = Math.min(MOST_NOTES, known?.notes.length ?? 0), below = (known?.prompts.length ?? (waits ? session.prompts : 0)) + (notes ? notes + 2 : 0) + 3, h = wide ? Math.max(FIGURE_LINES, below + 5) : FIGURE_LINES + below
  const area = centered(screen, Math.min(screen.width - 4, wide ? WIDEST : NARROW), Math.min(screen.height - 2, h))
  const room = box(screen, area, 'pink', { title: `${screen.chars.back} Back`, open: { ...CLOSE, tip: 'Back' } })
  const top = about(ctx, room, session), rest = { ...room, y: top, h: room.y + room.h - top }
  if (!wide) {
    const y = figures(ctx, { ...rest, h: known ? Math.max(LEAST_FIGURES, rest.h - PROMPT_LINES) : rest.h }, session, known)
    if (known) prompts(ctx, { ...rest, y, h: rest.y + rest.h - y }, session, known)
    return
  }
  figures(ctx, { ...rest, w: FIGURES }, session, known)
  if (known) prompts(ctx, { ...rest, x: rest.x + FIGURES + GAP, w: rest.w - FIGURES - GAP }, session, known)
}

function about({ screen, now }: Context, area: Area, session: SessionView): number {
  const y = paragraph(screen, { ...area, h: Math.min(2, area.h) }, session.title ?? 'A session without a title', 'ink', { bold: true })
  if (y >= area.y + area.h) return y
  const day = dayKey(session.start) === dayKey(now) ? 'Today' : `${weekday(session.start)} ${dayMonth(session.start)}`
  const facts = [[session.tool, session.model], [`${day} ${clock(session.start)}`], [session.minutes === null ? '' : duration(session.minutes)], [plural(session.prompts, 'prompt')], [session.project], [session.cacheHit === null ? '' : `${percent(session.cacheHit)} from cache`]]
  dot(screen, area.x, y, makerTone(session.tool))
  return paragraph(screen, { x: area.x + 2, y, w: area.w - 2, h: Math.min(2, area.y + area.h - y) }, facts.map(fact => fact.filter(Boolean).join(', ')).filter(Boolean).join('   '), 'sub') + 1
}

/// What cost nothing in a session with a model without a price most likely has none.
const pricedIn = (ctx: Context, session: SessionView) => (cost: number): string => amount(ctx, { cost: cost || (session.cost !== null && !session.atLeast) ? cost : null }, 0)

function figures(ctx: Context, area: Area, session: SessionView, known: Insight | undefined): number {
  const { screen, data } = ctx, end = area.y + area.h, right = area.x + area.w
  let y = costFigure(ctx, area, session)
  if (y < end && (session.cost === null || session.atLeast)) screen.put(area.x, y++, screen.cut(session.cost === null ? 'CodeBurn knows no price for its model' : 'One of its models has no price', area.w), 'sub')
  const sum = known ? Object.values(known.parts).reduce((total, cost) => total + cost, 0) : 0
  // A conversation that went on from another day or session is explained whole.
  if (y < end && sum > (session.cost ?? 0) * 1.05 + 0.01) screen.put(area.x, y++, screen.cut(`With what came before, ${data.money.short(sum)}`, area.w), 'ink')
  if (y < end && !known) {
    screen.put(area.x, y, screen.cut(!isExplained(session) ? `No cost per prompt for ${session.tool} yet` : data.failures[`insight:${session.id}`] ? 'Its prompts could not be read' : 'Reading its prompts...', area.w), 'sub')
    y += 2
  }

  const line = (name: string, share: number, tokens: string, cost: string, tone: 'sub' | 'ink' | ReturnType<typeof makerTone> = 'sub'): void => {
    if (y >= end) return
    screen.put(area.x, y, screen.cut(name, 14), tone)
    bar(screen, area.x + 15, y, Math.max(5, area.w - 15 - 18), share)
    screen.putRight(right - 9, y, tokens, 'sub')
    screen.putRight(right, y++, cost, 'gold')
  }
  const price = pricedIn(ctx, session)
  const tokens = known?.tokens ?? session.tokens?.kinds, all = tokens ? Object.values(tokens).reduce((total, value) => total + value, 0) : 0
  if (tokens && all) {
    const kinds: Array<[string, keyof TokenKinds]> = [['Kept for reuse', 'written'], ['Answers', 'output'], ['New input', 'input'], ['Read again', 'read']]
    for (const [name, kind] of kinds) line(name, known && sum ? known.parts[kind] / sum : tokens[kind] / all, compact(tokens[kind]), known && sum ? data.money.short(known.parts[kind]) : '')
    y++
  }
  const models = known?.models ?? Object.entries(session.byModel ?? {}).map(([name, { cost }]) => ({ name, cost })), most = Math.max(...models.map(({ cost }) => cost))
  if (models.length > 1) {
    for (const { name, cost } of models.slice(0, MOST_MODELS)) line(name, most ? cost / most : 0, '', price(cost), makerTone(name))
    y++
  }
  if (known?.helpers.count && y < end) {
    screen.put(area.x, y, `${plural(known.helpers.count, 'helper')} on top`, 'sub')
    screen.putRight(right, y++, amount(ctx, { cost: known.helpers.cost || null }, 0), 'gold')
    y++
  }
  return Math.min(y, end)
}

function prompts(ctx: Context, area: Area, session: SessionView, known: Insight): void {
  const { screen, data, state } = ctx, { money } = data, price = pricedIn(ctx, session), end = area.y + area.h, id = `prompts-${session.id}`
  let { y } = area
  if (known.notes.length && area.h > 6) {
    screen.put(area.x, y++, 'Worth a look', 'orange', { bold: true })
    const shown = Math.min(MOST_NOTES, known.notes.length, Math.max(1, Math.floor((area.h - 3) / 2)))
    list<Note>(screen, { ...area, y, h: shown }, known.notes, {
      id: `notes-${session.id}`, scroll: state.scroll[`notes-${session.id}`] ?? 0, name: note => note.text, rowId: note => note.text,
      columns: [{ text: note => note.cost === null ? '' : amount(ctx, note), tone: 'gold' }],
    })
    y += shown + 1
  }
  if (y + 1 >= end) return
  const most = Math.max(...known.prompts.map(prompt => prompt.cost), 0.0001), time = (prompt: Prompt): string => dayKey(prompt.at) === dayKey(session.start) ? clock(prompt.at) : dayMonth(prompt.at), room = Math.max(...known.prompts.map(prompt => textWidth(time(prompt))))
  screen.put(area.x, y++, plural(known.prompts.length, 'prompt').replace(/^1 prompt$/, 'Its prompt'), 'pink', { bold: true })
  list(screen, { ...area, y, h: end - y }, known.prompts, {
    id, scroll: state.scroll[id] ?? 0, heads: end - y > 3, nameRoom: 30, barRoom: 6, bar: prompt => prompt.cost / most,
    name: prompt => `${time(prompt).padEnd(room)}  ${prompt.text}`,
    rowId: prompt => `${prompt.at.getTime()} ${prompt.text}`,
    columns: [
      { text: prompt => count(prompt.calls), head: 'calls', leaves: 2 },
      { text: prompt => prompt.minutes >= 1 ? duration(prompt.minutes) : '', head: 'time', leaves: 1 },
      ...(known.helpers.count ? [{ text: (prompt: Prompt) => prompt.helperCost ? money.short(prompt.helperCost) : '', head: 'helpers', leaves: 3, tone: 'gold' as const }] : []),
      { text: prompt => price(prompt.cost), head: 'cost', tone: 'gold' },
    ],
  })
}
