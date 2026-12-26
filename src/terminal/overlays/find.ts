/// Find anything: pages, times, projects, models, tools, plans, sessions and what can be done.

import { dayBeside, readPeriods } from '../data/data.js'
import type { SessionView } from '../data/period.js'
import type { Area } from '../draw/screen.js'
import type { Tone } from '../draw/theme.js'
import { type Context, nameOfPeriod, searchMatcher, sessionTime, shownPeriod } from '../panels/context.js'
import { READ_LIMITS } from '../panels/plans.js'
import { type Action, PERIODS, type PeriodId, showPeriod } from '../state.js'
import { TABS } from '../tabs.js'
import { box } from './box.js'

export const FIND_LIST = 'find'
type Kind = 'page' | 'session' | 'project' | 'model' | 'tool' | 'plan' | 'action' | 'time' | 'list'
export type Found = { name: string; kind: Kind; says?: string; key?: string; action: Action }

const TONES: Record<Kind, Tone> = { page: 'orange', session: 'pink', project: 'green', model: 'purple', tool: 'teal', plan: 'orange', action: 'blue', time: 'sub', list: 'sub' }
const WIDEST = 72

/// How well one word fits a name: 0 is not at all. Letters in the right order are enough, but a word from its start counts most.
function wordScore(name: string, word: string): number {
  const at = name.indexOf(word)
  if (at >= 0) return 100 - Math.min(40, at) + (at === 0 || /\W/.test(name[at - 1]!) ? 30 : 0)
  let from = 0, gaps = 0, last = -1
  for (const letter of word) {
    const next = name.indexOf(letter, from)
    if (next < 0) return 0
    if (last >= 0) gaps += next - last - 1
    last = next
    from = next + 1
  }
  return gaps > word.length ? 0 : 40 - gaps
}

export function score(name: string, words: string[]): number {
  let sum = 0
  for (const word of words) {
    const own = wordScore(name.toLowerCase(), word)
    if (!own) return 0
    sum += own
  }
  return sum / words.length
}

/// Longest first: a project or a search opens with the longest time already read that has it.
const FAR: PeriodId[] = ['custom', 'lifetime', 'all', '30days', 'month', 'week', 'today']

/// Every session read so far. Each time names only its costliest ones, so all of them together know the most titles.
function titledSessions(ctx: Context): SessionView[] {
  const { periods } = ctx.data, known = new Map<string, SessionView>()
  for (const period of [shownPeriod(ctx), ...[...FAR].reverse().map(id => periods[id])]) {
    for (const session of period?.sessionList ?? []) if (session.title && !known.has(session.key)) known.set(session.key, session)
  }
  return [...known.values()]
}

export function findAnything(ctx: Context, text: string, room: number): Found[] {
  const { data, plans, now } = ctx, words = text.toLowerCase().split(/\s+/).filter(Boolean), today = data.periods.today?.to, yesterday = today ? dayBeside(data, today, -1) : null
  const always: Found[] = [
    ...TABS.map(({ page, name, key }): Found => ({ name, kind: 'page', key, action: { do: 'go', page } })),
    { name: 'Read the limits again', kind: 'action', key: 'r', action: READ_LIMITS.action },
    { name: 'Hide or show panels', kind: 'action', key: 'h', action: { do: 'open', overlay: { kind: 'menu', menu: 'panels' } } },
    { name: 'Change the colors', kind: 'action', key: 't', action: { do: 'open', overlay: { kind: 'menu', menu: 'theme' } } },
    { name: 'Mouse and keys', kind: 'action', key: '?', action: { do: 'open', overlay: { kind: 'help' } } },
    { name: 'Mouse on or off', kind: 'action', key: 'm', action: { do: 'effect', effect: { run: 'toggleMouse' } } },
    ...PERIODS.map((period, i): Found => ({ name: nameOfPeriod(ctx, period), kind: 'time', key: String(i + 1), action: showPeriod(ctx.state, period) })),
    ...(yesterday ? [{ name: 'Yesterday', kind: 'time' as const, key: 'd', action: showPeriod(ctx.state, yesterday) }] : []),
  ]
  if (!words.length) return always.slice(0, room)

  const read = FAR.flatMap(id => data.periods[id] ?? [])
  const names = (split: 'project' | 'model' | 'tool'): Found[] => {
    const longest = new Map<string, PeriodId>()
    for (const { id, rows } of read) for (const { name, key } of rows[split]) if (name && key && !longest.has(name)) longest.set(name, id)
    return [...longest].map(([name, period]) => ({ name, kind: split, action: { do: 'go', page: 'sessions', period, filter: { [split]: name } } }))
  }
  // Without a number every day of a month would fit.
  const days = !/\d/.test(text) ? [] : [...data.daily].reverse().flatMap(([day, { cost }]): Found[] => {
    const period = dayBeside(data, day, 0)
    return period && period !== 'today' && cost > 0 ? [{ name: nameOfPeriod(ctx, period), kind: 'time', says: data.money.short(cost), action: showPeriod(ctx.state, period) }] : []
  })
  const sessions = titledSessions(ctx).map((session): Found => ({ name: session.title!, kind: 'session', says: sessionTime(session, now), action: { do: 'open', overlay: { kind: 'session', key: session.key } } }))
  const found = [...always, ...names('project'), ...names('model'), ...names('tool'), ...days, ...plans.map((plan): Found => ({ name: plan.name, kind: 'plan', action: { do: 'go', page: 'plans', pick: plan.id } })), ...sessions]
    // A page or project is more often meant than one of hundreds of sessions.
    .map(entry => { const own = score(entry.name, words); return { entry, points: own && own + (entry.kind === 'session' ? 0 : 5) } })
    .filter(({ points }) => points > 0).sort((a, b) => b.points - a.points).map(({ entry }) => entry).slice(0, room)
  const matching = read.find(period => period.sessionList.some(searchMatcher(text)))
  if (matching) found.splice(room - 1, 1, { name: `All sessions with "${text.trim()}"`, kind: 'list', action: { do: 'go', page: 'sessions', period: matching.id, search: text.trim() } })
  return found
}

export function findBox(ctx: Context, text: string, index: number): void {
  const { screen } = ctx, found = findAnything(ctx, text, findRoom(screen.height)), w = Math.min(screen.width - 2, WIDEST), h = Math.max(1, found.length) + 4
  const area: Area = { x: Math.floor((screen.width - w) / 2), y: screen.height >= 30 ? 4 : 1, w, h }, room = box(screen, area, 'orange', { title: 'Find anything' })
  screen.put(screen.put(room.x, room.y, text ? screen.cut(text, room.w - 2) : '', 'ink', { bold: true }), room.y, '_', 'orange', { bold: true })
  if (!text) screen.put(room.x + 2, room.y, screen.cut('a page, project, model, session or action', room.w - 2), 'mute')
  if (!found.length) screen.put(room.x, room.y + 2, 'Nothing found', 'sub')
  const chosen = Math.min(index, found.length - 1)
  found.forEach((entry, i) => {
    const y = room.y + 2 + i, right = room.x + room.w, keys = entry.key ? 3 : 0, says = entry.says ?? entry.kind
    if (i === chosen) { screen.fill({ x: room.x - 1, y, w: room.w + 2, h: 1 }, 'hover'); if (screen.coarse) screen.put(room.x - 1, y, '>', 'orange', { bold: true }) }
    screen.put(room.x, y, screen.cut(entry.name, room.w - 14 - keys), 'ink', { bold: i === chosen })
    screen.putRight(right - keys, y, says, TONES[entry.kind])
    if (entry.key) screen.putRight(right, y, entry.key, 'orange', { bold: true })
    screen.click({ x: room.x - 1, y, w: room.w + 2, h: 1 }, entry.action, entry.name, { row: { list: FIND_LIST, id: String(i) } })
  })
}

export const findRoom = (height: number): number => Math.max(2, Math.min(height >= 30 ? 14 : 9, height - 7))
