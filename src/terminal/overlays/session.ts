/// One session opened: what its cost was made of, what stood out, and every prompt.

import { isExplained } from '../data/data.js'
import type { Insight, Note, Prompt } from '../data/insight.js'
import type { SessionView, TokenKinds } from '../data/period.js'
import { clock, compact, count, dayKey, dayMonth, duration, percent, plural, weekday } from '../draw/numbers.js'
import { bar, dot, list, paragraph } from '../draw/parts.js'
import type { Area } from '../draw/screen.js'
import { textWidth } from '../draw/text.js'
import { makerTone } from '../draw/theme.js'
import { amount, type Context, sessionName, shownPeriod, WIDTH } from '../panels/context.js'
import { costFigure, ownShare, startedList } from '../panels/sessions.js'
import { box, centered } from './box.js'

const WIDEST = 156, NARROW = 78, FIGURES = 46, GAP = 4, MOST_NOTES = 5, MOST_MODELS = 4
/// Title, facts, figure, kinds of token, models and helpers, with the lines between them.
const FIGURE_LINES = 20
const KINDS: Array<[string, keyof TokenKinds]> = [['Kept for reuse', 'written'], ['Answers', 'output'], ['New input', 'input'], ['Read again', 'read']]
/// In one column the prompts and what the session started keep this many lines, and the figures get no fewer than they need.
const PROMPT_LINES = 12, STARTED_LINES = 7, LEAST_FIGURES = 5
/// What the sessions it started may take of the room above more prompts than fit, and the least that leaves both of them readable.
const STARTED_SHARE = 0.4, LEAST_SHARED = 9

export function sessionBox(ctx: Context, session: SessionView): void {
  const { screen, data } = ctx, known = data.insights[session.id], waits = !known && isExplained(session) && !data.failures[`insight:${session.id}`], started = (session.runs?.length ?? 0) + (known?.helpers.list.length ?? 0), wide = screen.width >= WIDTH.roomy && (known !== undefined || waits || started > 0)
  const notes = Math.min(MOST_NOTES, known?.notes.length ?? 0), below = (known?.prompts.length ?? (waits ? session.prompts : 0)) + (notes ? notes + 2 : 0) + (started ? started + 2 : 0) + 3, h = wide ? Math.max(FIGURE_LINES, below + 5) : FIGURE_LINES + below
  const area = centered(screen, Math.min(screen.width - 4, wide ? WIDEST : NARROW), Math.min(screen.height - 2, h))
  const room = box(screen, area, 'pink', { title: `${screen.chars.back} Back`, open: { action: { do: 'back' }, tip: 'Back' } })
  const top = about(ctx, room, session), rest = { ...room, y: top, h: room.y + room.h - top }
  if (!wide) {
    const kept = (known ? Math.min(PROMPT_LINES, known.prompts.length + (notes ? notes + 2 : 0) + 3) : 0) + (started ? Math.min(started + 2, STARTED_LINES) : 0), y = figures(ctx, { ...rest, h: Math.max(LEAST_FIGURES, rest.h - kept) - 1 }, session, known)
    contents(ctx, { ...rest, y, h: rest.y + rest.h - y }, session, known, started)
    return
  }
  figures(ctx, { ...rest, w: FIGURES }, session, known)
  contents(ctx, { ...rest, x: rest.x + FIGURES + GAP, w: rest.w - FIGURES - GAP }, session, known, started)
}

const MOST_FACT_LINES = 3
/// A new line begins only between two facts, never inside one.
function factLines(facts: string[], room: number): string[] {
  const lines: string[] = []
  for (const fact of facts) {
    const longer = lines.length ? `${lines.at(-1)} ${fact},` : ''
    if (longer && textWidth(longer) <= room) lines[lines.length - 1] = longer
    else lines.push(`${fact},`)
  }
  return lines.map((line, i) => i === lines.length - 1 ? line.slice(0, -1) : line)
}

function about(ctx: Context, area: Area, session: SessionView): number {
  const { screen, now } = ctx
  const y = paragraph(screen, { ...area, h: Math.min(2, area.h) }, session.title ?? 'A session without a title', 'ink', { bold: true })
  if (y >= area.y + area.h) return y
  const day = dayKey(session.start) === dayKey(now) ? 'Today' : `${weekday(session.start)} ${dayMonth(session.start)}`
  const facts = [session.tool, session.model, `${day} ${clock(session.start)}`, session.minutes === null ? '' : duration(session.minutes), plural(session.prompts, 'prompt'), session.project, session.cacheHit === null ? '' : `${percent(session.cacheHit)} from cache`]
  const x = dot(screen, area.x, y, makerTone(session.tool)), w = area.x + area.w - x
  const lines = factLines(facts.filter((fact): fact is string => !!fact), w).slice(0, Math.min(MOST_FACT_LINES, area.y + area.h - y)), below = y + lines.length
  lines.forEach((text, i) => screen.put(x, y + i, screen.cut(text, w), 'sub'))
  const starter = session.startedBy === null ? undefined : [shownPeriod(ctx), ...Object.values(ctx.data.periods)].flatMap(period => period?.sessionList ?? []).find(({ id }) => id === session.startedBy)
  if (!starter || below >= area.y + area.h) return below + 1
  const name = sessionName(starter, now)
  screen.put(x, below, screen.cut(`Started by ${name}`, w), 'pink')
  screen.click({ x, y: below, w, h: 1 }, { do: 'open', overlay: { kind: 'session', key: starter.key } }, name)
  return below + 2
}

/// What cost nothing in a session with a model without a price most likely has none.
const pricedIn = (ctx: Context, session: SessionView) => (cost: number): string => amount(ctx, { cost: cost || (session.cost !== null && !session.atLeast) ? cost : null }, 0)

function figures(ctx: Context, area: Area, whole: SessionView, known: Insight | undefined): number {
  const session = whole.itself ?? whole
  const { screen, data } = ctx, end = area.y + area.h, right = area.x + area.w
  let y = costFigure(ctx, area, whole)
  if (y < end && (whole.cost === null || whole.atLeast)) screen.put(area.x, y++, screen.cut(whole.cost === null ? 'CodeBurn knows no price for its model' : 'One of its models has no price', area.w), 'sub')
  if (y < end && whole.runs) {
    screen.put(area.x, y, screen.cut(ownShare(whole, row => amount(ctx, row, 0), area.w), area.w), 'sub')
    y += 2
  }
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
  if (tokens && all && y + KINDS.length <= end) {
    for (const [name, kind] of KINDS) line(name, known && sum ? known.parts[kind] / sum : tokens[kind] / all, compact(tokens[kind]), known && sum ? data.money.short(known.parts[kind]) : '')
    y++
  }
  const models = known?.models ?? Object.entries(session.byModel ?? {}).map(([name, { cost }]) => ({ name, cost })), most = Math.max(...models.map(({ cost }) => cost))
  if (models.length > 1) {
    for (const { name, cost } of models.slice(0, MOST_MODELS)) line(name, most ? cost / most : 0, '', price(cost), makerTone(name))
    y++
  }
  if (known?.helpers.count && y < end) {
    screen.put(area.x, y, `plus ${plural(known.helpers.count, 'helper')}`, 'sub')
    screen.putRight(right, y++, amount(ctx, { cost: known.helpers.cost || null }, 0), 'gold')
    y++
  }
  // Cut or not, one line stays free below.
  return Math.min(Math.max(y, area.y + 2), end + 1)
}

/// What stood out, what it started, and its prompts, one below the other.
function contents(ctx: Context, area: Area, session: SessionView, known: Insight | undefined, started: number): void {
  const end = area.y + area.h
  let { y } = area
  if (known?.notes.length && area.h > 6) y = notes(ctx, area, session, known)
  if (started && (!known || end - y >= LEAST_SHARED)) {
    const room = end - y, most = known ? Math.max(Math.floor(room * STARTED_SHARE), room - known.prompts.length - 3) : room
    y = startedList(ctx, { ...area, y, h: Math.min(started + 1, most) }, session, { helpers: known?.helpers }) + 1
  }
  if (known) prompts(ctx, { ...area, y, h: end - y }, session.itself ?? session, known)
}

function notes(ctx: Context, area: Area, session: SessionView, known: Insight): number {
  const { screen, state } = ctx, id = `notes-${session.id}`, h = Math.min(MOST_NOTES, known.notes.length, Math.max(1, Math.floor((area.h - 3) / 2)))
  screen.put(area.x, area.y, 'Worth a look', 'orange', { bold: true })
  list<Note>(screen, { ...area, y: area.y + 1, h }, known.notes, {
    id, scroll: state.scroll[id] ?? 0, name: note => note.text, rowId: note => note.text,
    columns: [{ text: note => note.cost === null ? '' : amount(ctx, note), tone: 'gold' }],
  })
  return area.y + h + 2
}

function prompts(ctx: Context, area: Area, session: SessionView, known: Insight): void {
  const { screen, data, state } = ctx, { money } = data, price = pricedIn(ctx, session), end = area.y + area.h, id = `prompts-${session.id}`
  let { y } = area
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
