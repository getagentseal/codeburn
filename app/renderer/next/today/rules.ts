import { t } from '../../i18n'
import { localDateKey } from '../../lib/period'
import type { LiveSession, MenubarPayload, OverviewBlock, OverviewRow } from '../../lib/types'
import { dayOf } from '../frame/dates'
import type { PlanLook } from '../overview/plans'
import { mostlyKnown } from '../overview/story'
import { stateOf, type Pull } from '../pulls/rules'
import { ahead, asOfText, longDay, percentText } from '../text'

export type Shown = 'yesterday' | 'today'

/** "Wednesday, December 23, as of 14:31". */
export function sinceText(data: MenubarPayload | null): string {
  const day = localDateKey(new Date()), at = new Date(data?.generated ?? NaN)
  return localDateKey(at) === day ? t('next.sess.at', { day: longDay(day), time: asOfText(at.getTime()) }) : longDay(day)
}

// --- the sessions of a day ---

export type Worked = {
  key: string
  id: string
  tool: string
  folder: string
  project: string | null
  model: string | null
  title?: string
  cost: number
  estimated: boolean
  prompts: number
  /** Starts and ends in milliseconds. Empty where only the day is known. */
  at: number[]
  /** What one model call paid for reading the conversation at the start of the day, and what it pays now. */
  call?: [number, number]
}

const MINUTE = 60_000
const CENT = 0.01

/** Costliest first. Without `course`, which older command line tools lack, only the start is known. */
export function workedOf({ sessions }: OverviewBlock): Worked[] {
  return sessions.list.map(([id, tool, project, model, began, cost, prompts, estimated, folder, title], i) => {
    const course = sessions.course?.[i]
    return {
      key: `${sessions.tools[tool]}\u0000${sessions.folders[folder]}\u0000${id}`, id, tool: sessions.tools[tool]!, folder: sessions.folders[folder]!,
      project: sessions.projects[project] ?? null, model: sessions.models[model] ?? null, cost, estimated: estimated === 1, prompts,
      at: (course ? course.at : [began, began]).map(minute => minute * MINUTE), ...(title ? { title } : {}), ...(course?.call ? { call: course.call } : {}),
    }
  })
}

export type Row = { project: string | null; cost: number; estimated: number; sessions: Worked[] }

const sum = (sessions: Worked[]) => sessions.reduce((all, session) => all + session.cost, 0)

/** One row for each project, the costliest first and its sessions by time. What has no time stands apart. A session can
 *  work in several projects, so the cost of one is what the split of the day says, as on the other pages. */
export function rowsOf(worked: Worked[], split: readonly OverviewRow[] = []): { rows: Row[]; untimed: Worked[] } {
  const by = new Map<string | null, Worked[]>()
  for (const session of worked) by.set(session.project, [...by.get(session.project) ?? [], session])
  const partOf = (project: string | null, sessions: Worked[]) => {
    const part = split.find(row => row.name === project)
    return part ? { cost: part.cost, estimated: part.estimated ?? 0 } : { cost: sum(sessions), estimated: sum(sessions.filter(session => session.estimated)) }
  }
  const rows = [...by].map(([project, sessions]) => ({ project, ...partOf(project, sessions), sessions: sessions.filter(session => session.at.length > 0).sort((a, b) => a.at[0]! - b.at[0]!) }))
  return { rows: rows.filter(row => row.sessions.length > 0).sort((a, b) => b.cost - a.cost), untimed: worked.filter(session => session.at.length === 0) }
}

/** What the sessions of the day did in projects where none of them began. */
export function elsewhereOf({ splits: { project: { rows, others } }, sessions }: OverviewBlock): { cost: number; count: number; name: string | null } {
  const own = new Set(sessions.list.map(([, , project]) => sessions.projects[project] ?? null))
  const found = rows.filter(row => row.name !== null && row.cost > 0 && !own.has(row.name))
  return { cost: found.reduce((all, row) => all + row.cost, others?.cost ?? 0), count: found.length + (others?.count ?? 0), name: found[0]?.name ?? null }
}

/** What the kept day cost beyond the sessions whose files are still there, less than nothing when prices went up
 *  since. `agree`: near enough to speak of shares. `whole`: nothing is missing. */
export function missingOf({ total, sessions }: OverviewBlock): { missing: number; agree: boolean; whole: boolean } {
  const missing = total.cost - sessions.cost
  return { missing, agree: total.cost > 0 && mostlyKnown(Math.abs(missing), total.cost), whole: Math.abs(missing) < CENT }
}

// --- where it is drawn ---

const EARLY = 8
const LATE = 18

/** The hours to draw, from eight to six and further where something was used. In real time: a day the clocks
 *  change has 23 or 25 hours, and an hour they skip is no hour. A command line tool that runs in another time
 *  zone has another day, which can reach into the days beside this one. */
export function hoursOf(day: string, times: number[]): number[] {
  const date = dayOf(day)
  const at = (hour: number) => new Date(date.getFullYear(), date.getMonth(), date.getDate(), hour).getTime()
  const hours = [...new Set(Array.from({ length: 73 }, (_, i) => at(i - 24)))]
  const first = Math.min(at(EARLY), ...times), last = Math.max(at(LATE), ...times)
  return hours.filter((hour, i) => (hours[i + 1] ?? Infinity) > first && (hours[i - 1] ?? -Infinity) < last)
}

/** The first line of each block that is free where it begins. They come by their start. */
export function lanesOf(blocks: Array<{ from: number; to: number }>, gap: number): number[] {
  const ends: number[] = []
  return blocks.map(({ from, to }) => {
    const free = ends.findIndex(end => end + gap <= from), lane = free < 0 ? ends.length : free
    ends[lane] = to
    return lane
  })
}

// --- what runs now ---

/** The sessions the filters leave, each with what today's list knows of it. */
export function liveOf(live: LiveSession[], worked: Worked[], { provider, account, project }: { provider: string; account: string | null; project: boolean }): Array<{ live: LiveSession; worked?: Worked }> {
  return live
    .filter(session => (provider === 'all' || session.provider === provider) && (!account || session.claudeConfigSourceId === account))
    .map(session => ({ live: session, worked: worked.find(other => other.id === session.id && other.tool === session.provider) }))
    // The live list knows no project the app could choose by, the day's list has only that one.
    .filter(session => !project || session.worked)
}

const DEARER = 1.5

/** What a model call paid for reading the conversation at the start and pays now, when it is worth starting anew. Only for a session that began on this day: of an older one only today's calls are known. */
export function dearOf({ live, worked }: { live: LiveSession; worked?: Worked }, today: string): [number, number] | null {
  const call = worked?.call
  return call && localDateKey(new Date(live.startedAt)) === today && call[1] >= call[0] * DEARER && call[1] - call[0] >= CENT ? call : null
}

// --- which plan has room ---

const ROOMY = 0.1
/** By rank: runs out, used up, lasts, can't be told. */
const PLACES = { 1: 0, 0: 1, 2: 2, 3: 3 }

/** What is left when its tightest limit starts again. Null where that can't be told or it runs out before. */
export function roomOf(plan: PlanLook): number | null {
  return plan.looks.length && plan.looks.every(look => look.rank === 2) ? 1 - Math.max(...plan.looks.map(look => look.end)) : null
}

/** The limit that decides about a plan: one that runs out, else one that can't be told, else the tightest. */
export function decidingOf({ looks }: PlanLook): PlanLook['looks'][number] | undefined {
  return looks[0] && looks[0].rank < 2 ? looks[0] : looks.filter(look => look.rank === 3).sort((a, b) => b.used - a.used)[0] ?? looks[0]
}

/** What needs a look comes first, the soonest on top, then the most room. `out` is the one that runs out first, `alone` when no other does and none is used up.
 *  `best` is only one of those that can be told, unless they are `all`. */
export function roomsOf(plans: PlanLook[]): { rows: Array<{ plan: PlanLook; room: number | null }>; out: PlanLook | null; alone: boolean; best: PlanLook | null; all: boolean } {
  const place = (plan: PlanLook) => { const look = decidingOf(plan); return look ? PLACES[look.rank] : 4 }
  const when = (plan: PlanLook) => decidingOf(plan)?.at ?? Infinity
  const rows = plans.map(plan => ({ plan, room: roomOf(plan) })).sort((a, b) => place(a.plan) - place(b.plan) || (place(a.plan) < 2 ? when(a.plan) - when(b.plan) : (b.room ?? 0) - (a.room ?? 0)))
  const short = rows.filter(({ plan }) => place(plan) < 2), first = short[0]?.plan
  const top = ahead(rows.slice(short.length), one => one.room === null ? '' : percentText(one.room))
  return { rows, out: first && !first.old && decidingOf(first)!.rank === 1 ? first : null, alone: short.length === 1, best: plans.length > 1 && top && (top.room ?? 0) > ROOMY ? top.plan : null, all: plans.every(plan => plan.looks.length > 0 && decidingOf(plan)!.rank !== 3) }
}

// --- what waits ---

/** Oldest first. One that nobody saw being opened comes last. */
export function waitingOf(rows: readonly Pull[]): Pull[] {
  const opened = (pull: Pull) => Date.parse(pull.openedAt ?? '') || Infinity
  return rows.filter(pull => stateOf(pull) === 'open').sort((a, b) => opened(a) === opened(b) ? 0 : opened(a) - opened(b))
}
