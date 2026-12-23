/// What is running at this moment, and how busy the computer is with it.

import type { ComputerView } from '../data/computer.js'
import { clock, compact, dayKey, duration, moment, percent, plural } from '../draw/numbers.js'
import { filled } from '../draw/dots.js'
import { bar, dot, panel } from '../draw/parts.js'
import type { Area } from '../draw/screen.js'
import { textWidth } from '../draw/text.js'
import { makerTone, type Tone } from '../draw/theme.js'
import type { LiveSession } from '../../live-sessions.js'
import { isPart, isPartOfProjects } from '../data/data.js'
import type { SessionView } from '../data/period.js'
import { amount, type Context } from './context.js'

export const RUN_CARD_HEIGHT = 5
/// An answer that takes longer than this to grow is rather a pause.
const QUIET_AFTER_SECONDS = 90
const MINUTE = 60_000

/// What a running session did in one period. In two folders it is two rows, and only one of them is running.
function sessionOf(run: LiveSession, sessions: SessionView[] = []): SessionView | undefined {
  const own = sessions.filter(session => session.id === run.id)
  return own.find(session => session.project === run.project) ?? own.sort((a, b) => b.start.getTime() - a.start.getTime())[0]
}

/// CodeBurn reports what runs in every project. For one of them only its counted sessions are sure to belong.
export function runningSessions({ data: { live, scope, periods } }: Context): LiveSession[] {
  const runs = [...live ?? []].sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt))
  if (!isPart(scope)) return runs
  return runs.filter(run => isPartOfProjects(scope) ? sessionOf(run, periods.today?.sessionList) : run.provider === scope.provider)
}

function activity(run: LiveSession, now: Date): { words: string; tone: Tone } {
  const quiet = (now.getTime() - Date.parse(run.lastActivityAt)) / 1000
  return quiet < QUIET_AFTER_SECONDS ? { words: 'working', tone: 'green' } : { words: `quiet for ${duration(quiet / 60)}`, tone: 'amber' }
}

export function runCard(ctx: Context, area: Area, run: LiveSession): void {
  const { screen, data, now } = ctx, session = sessionOf(run, data.periods.today?.sessionList), before = session ?? Object.values(data.periods).map(period => sessionOf(run, period.sessionList)).find(Boolean), { words, tone } = activity(run, now), narrow = area.w < 48
  const title = before?.title ?? run.project
  const room = panel(screen, area, tone, { title: screen.cut(title, area.w - (narrow ? 6 : textWidth(words) + 12)), note: narrow ? '' : `${screen.chars.dot} ${words}`, noteTone: tone })
  screen.click(area, before ? { do: 'open', overlay: { kind: 'session', key: before.key } } : { do: 'say', message: 'Its first answer is not counted yet.' }, title, { glow: 'frame', row: { list: 'running', id: run.id } })

  const right = room.x + room.w, about = [run.model, run.project, room.w >= 44 ? run.branch : null].filter(Boolean).join(', ')
  screen.put(dot(screen, room.x, room.y, makerTone(run.model ?? run.provider)), room.y, screen.cut(about, room.w - 2 - (narrow ? textWidth(words) + 1 : 0)), 'sub')
  if (narrow) screen.putRight(right, room.y, words, tone)

  if (room.h > 1) contextLine(ctx, { ...room, y: room.y + 1, h: 1 }, run)
  if (room.h > 2) {
    const start = new Date(run.startedAt), y = room.y + 2
    const next = screen.put(room.x, y, session ? amount(ctx, session, room.w) : before ? 'no answer yet today' : 'cost not known yet', session?.cost == null ? 'sub' : 'gold', { bold: true })
    // Cost and prompts are today's, however long ago it began.
    const rest = [session && dayKey(start) !== dayKey(now) ? 'today' : '', session ? plural(session.prompts, 'prompt') : '', `since ${moment(start, now)}`].filter(Boolean).join(', ')
    screen.put(next + 2, y, screen.cut(rest, Math.max(0, right - next - 2)), 'sub')
  }
}

function contextLine({ screen }: Context, area: Area, run: LiveSession): void {
  const right = area.x + area.w
  screen.put(area.x, area.y, 'context', 'sub')
  if (run.contextTokens === null) { screen.putRight(right, area.y, 'not known', 'mute'); return }
  const share = run.contextWindow ? run.contextTokens / run.contextWindow : null, of = run.contextWindow ? `${compact(run.contextTokens)} of ${compact(run.contextWindow)}` : compact(run.contextTokens)
  const room = area.w - 8 - 6 - (area.w >= 44 ? textWidth(of) + 2 : 0)
  bar(screen, area.x + 8, area.y, Math.max(5, room), share ?? 0)
  screen.putRight(area.x + 8 + Math.max(5, room) + 5, area.y, share === null ? '?' : percent(share), 'ink')
  if (area.w >= 44) screen.putRight(right, area.y, of, 'mute')
}

const QUARTERS_SHOWN = 24, STILL_NOW = 2 * MINUTE

/// CodeBurn keeps the cost of every quarter of an hour. Finer would be invented.
export function recentCostPanel(ctx: Context, area: Area): void {
  const { screen, data } = ctx, { money } = data, read = data.readAt.today ?? ctx.now
  // Nothing is known about the time since the last reading, so an old one ends the chart.
  const isNow = ctx.now.getTime() - read.getTime() < STILL_NOW, now = isNow ? ctx.now : read
  const quarter = (time: number): number => Math.floor(time / (15 * MINUTE)), current = quarter(now.getTime())
  const known = new Map(data.quarters.map(({ start, cost }) => [quarter(start.getTime()), cost]))
  const midnight = quarter(new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime()), count = Math.min(QUARTERS_SHOWN, current - midnight + 1)
  const values = Array.from({ length: count }, (_, i) => known.get(current - count + 1 + i) ?? 0)
  const hour = values.slice(-4).reduce((sum, cost) => sum + cost, 0), most = Math.max(...values)
  const room = panel(screen, area, 'blue', { title: area.w >= 60 ? 'Cost, every 15 minutes' : 'Every 15 minutes', note: `${isNow ? 'last hour' : `the hour before ${clock(now)}`} ${(area.w < 60 ? money.short : money.full)(hour)}` })
  if (!data.periods.today) { screen.put(room.x, room.y, 'Reading...', 'sub'); return }
  const axis = textWidth(money.short(most)) + 1, labels = room.h > 3 ? 1 : 0, plot = { x: room.x + axis, y: room.y, w: room.w - axis, h: room.h - labels }
  screen.putRight(plot.x - 1, room.y, money.short(most), 'mute')
  filled(screen, plot, values)
  if (!labels) return
  const y = plot.y + plot.h, ago = duration(count * 15)
  screen.put(plot.x, y, isNow ? `${ago} ago` : clock(new Date((current - count + 1) * 15 * MINUTE)), 'mute')
  screen.putRight(plot.x + plot.w, y, isNow ? 'now' : clock(now), 'mute')
}

const one = (value: number): string => value.toFixed(1)
const GB = 1024 ** 3
const coresText = (cores: number): string => cores < 0.05 ? 'no core' : `${one(cores)} ${one(cores) === '1.0' ? 'core' : 'cores'}`

export function computerPanel(ctx: Context, area: Area): void {
  const { screen, data: { computer } } = ctx
  if (!computer) { const room = panel(screen, area, 'teal', { title: 'This computer' }); screen.put(room.x, room.y, 'Reading...', 'sub'); return }
  const { cores, memory, agents } = computer, busy = cores.reduce((sum, load) => sum + load, 0)
  const names = agents?.names.join(', ') ?? ''
  const room = panel(screen, area, 'teal', {
    title: 'This computer', note: `${one(busy)} of ${cores.length} cores busy`,
    foot: agents && area.w >= 40 ? agents.names.length ? `${names}: ${coresText(agents.cores)}` : 'no agent found' : '',
  })
  const label = 8, lines = agents?.names.length ? 2 : 1, height = Math.max(1, room.h - lines)
  coreBars(ctx, { x: room.x + label, y: room.y, w: room.w - label, h: height }, cores)
  screen.put(room.x, room.y + height - 1, 'cores', 'sub')
  const line = (y: number, name: string, bytes: number, text: string): void => {
    if (y >= room.y + room.h) return
    const bars = room.w - label - 13
    screen.put(room.x, y, name, 'sub')
    if (bars >= 4) bar(screen, room.x + label, y, bars, bytes / memory.total)
    screen.putRight(room.x + room.w, y, text, 'ink')
  }
  line(room.y + height, 'memory', memory.used, `${Math.round(memory.used / GB)} of ${Math.round(memory.total / GB)} GB`)
  if (lines > 1) line(room.y + height + 1, 'agents', agents!.memory, `${one(agents!.memory / GB)} GB`)
}

function coreBars({ screen }: Context, area: Area, cores: ComputerView['cores']): void {
  const step = Math.min(5, Math.floor((area.w + 1) / cores.length)), width = Math.max(1, step - 1)
  // More cores than columns: neighbours share one, so every core still counts.
  const loads = step >= 1 ? cores : Array.from({ length: area.w }, (_, i) => { const part = cores.slice(Math.floor(i * cores.length / area.w), Math.floor((i + 1) * cores.length / area.w)); return part.reduce((sum, load) => sum + load, 0) / part.length })
  loads.forEach((load, i) => {
    const filledTo = Math.max(1, Math.round(load * area.h * 8))
    for (let row = 0; row < area.h; row++) {
      const part = Math.min(8, filledTo - row * 8)
      if (part > 0) screen.put(area.x + i * Math.max(1, step), area.y + area.h - 1 - row, screen.chars.eighths[part]!.repeat(width), 'ink', { color: screen.theme.heat(area.h === 1 ? load : (row + 0.5) / area.h) })
    }
  })
}
