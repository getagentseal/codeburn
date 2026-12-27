/// What is running at this moment, and how busy the computer is with it.

import type { ComputerView } from '../data/computer.js'
import { compact, dayKey, duration, moment, percent, plural } from '../draw/numbers.js'
import { bar, dot, panel } from '../draw/parts.js'
import type { Area } from '../draw/screen.js'
import { textWidth } from '../draw/text.js'
import { makerTone, type Tone } from '../draw/theme.js'
import type { LiveSession } from '../../live-sessions.js'
import { isPart, isPartOfProjects, readPeriods } from '../data/data.js'
import type { SessionView } from '../data/period.js'
import { amount, type Context } from './context.js'

export const RUN_CARD_HEIGHT = 5
/// An answer that takes longer than this to grow is rather a pause.
const QUIET_AFTER_SECONDS = 90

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
  const { screen, data, now } = ctx, session = sessionOf(run, data.periods.today?.sessionList), before = session ?? readPeriods(data).map(period => sessionOf(run, period.sessionList)).find(Boolean), { words, tone } = activity(run, now), narrow = area.w < 48
  const title = before?.title ?? run.project
  const room = panel(screen, area, tone, { title: screen.cut(title, area.w - (narrow ? 6 : textWidth(words) + 12)), note: narrow ? '' : `${screen.chars.dot} ${words}`, noteTone: tone })
  screen.click(area, before ? { do: 'open', overlay: { kind: 'session', key: before.key } } : { do: 'say', message: 'Its first answer is not counted yet.' }, title, { glow: 'frame', row: { list: 'running', id: run.id } })

  const right = room.x + room.w, about = [run.model, run.project, room.w >= 44 ? run.branch : null].filter(Boolean).join(', ')
  const x = dot(screen, room.x, room.y, makerTone(run.model ?? run.provider))
  screen.put(x, room.y, screen.cut(about, right - x - (narrow ? textWidth(words) + 1 : 0)), 'sub')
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
  // More than the window holds means that the model has a larger window than CodeBurn knows.
  const share = run.contextWindow && run.contextTokens <= run.contextWindow ? run.contextTokens / run.contextWindow : null
  if (share !== null) bar(screen, area.x + 8, area.y, Math.max(5, area.w - 14), share)
  screen.putRight(right, area.y, share === null ? `${compact(run.contextTokens)} tokens` : percent(share), 'ink')
}

const one = (value: number): string => value.toFixed(1)
const GB = 1024 ** 3
const coresText = (cores: number): string => cores < 0.05 ? 'no core' : `${one(cores)} ${one(cores) === '1.0' ? 'core' : 'cores'}`

export function computerPanel(ctx: Context, area: Area): void {
  const { screen, data: { computer } } = ctx
  if (!computer) { const room = panel(screen, area, 'teal', { title: 'This computer' }); screen.put(room.x, room.y, 'Reading...', 'sub'); return }
  const { cores, memory, agents } = computer, busy = cores.reduce((sum, load) => sum + load, 0)
  const used = agents ? coresText(agents.cores) : '', names = screen.cut(agents?.names.join(', ') ?? '', area.w - 8 - textWidth(used))
  const room = panel(screen, area, 'teal', {
    title: 'This computer', note: `${one(busy)} of ${cores.length} cores busy`,
    foot: agents && area.w >= 40 ? agents.names.length ? `${names}: ${used}` : 'no agent found' : '',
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
