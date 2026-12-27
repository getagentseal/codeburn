import { localeTag, t } from '../../i18n'
import { formatMoney, isEstimatedCost, shortenProjectPath } from '../../lib/format'
import { sessionFilters, type InvestigationFilters } from '../../lib/investigation'
import { providerLabel } from '../../lib/providers'
import type { MenubarPayload, OverviewBlock } from '../../lib/types'
import { fineMoney } from '../sessions/why'
import { unnamedText } from '../text'

export type Pulls = NonNullable<MenubarPayload['current']['pullRequests']>
export type Pull = Pulls['rows'][number]
type Run = NonNullable<Pull['runList']>[number]

const HOUR = 3_600_000
export const DAY = 24 * HOUR

const round = (amount: number) => Math.round(amount * 100) / 100
const timeOf = (iso: string | null | undefined) => iso ? Date.parse(iso) : NaN

export function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b), half = sorted.length >> 1
  return sorted.length % 2 ? sorted[half]! : (sorted[half - 1]! + sorted[half]!) / 2
}

// --- what is known about one ---

export const STATES = ['open', 'merged', 'closed', 'unknown'] as const
export type State = typeof STATES[number]

/** What the sessions here did last. Nobody asked GitHub, so an open one is only the last that was seen of it. */
export function stateOf(pull: Pull): State {
  if (pull.state) return pull.state === 'draft' ? 'open' : pull.state
  return pull.mergedAt ? 'merged' : pull.openedAt ? 'open' : 'unknown'
}

export const endOf = (pull: Pull) => ({ merged: pull.lastMergeAt ?? pull.mergedAt, closed: pull.closedAt, open: null, unknown: null })[stateOf(pull)] ?? null

/** From the open to the merge, when both were seen here. */
export function tookOf(pull: Pull): number | null {
  const took = stateOf(pull) === 'merged' ? timeOf(endOf(pull)) - timeOf(pull.openedAt) : NaN
  return took > 0 ? took : null
}

export type Split = { building: number; review: number; after: number; /** Without a review nothing can come after one. */ reviewed: boolean }

/** Null where nobody knows: only an even part of whole sessions is left, or an older command line tool answered. */
export function splitOf(pull: Pull): Split | null {
  if (!pull.costSplit || !pull.reviewRuns || pull.linkEvidence === null) return null
  const { buildUSD, reviewUSD, fixesUSD } = pull.costSplit
  return { building: Math.max(0, buildUSD), review: reviewUSD, after: fixesUSD, reviewed: pull.reviewRuns.length > 0 }
}

/** Rounds of pushes after it was opened. Null when the open or its branch wasn't seen: then some may be missing. */
export const roundsOf = (pull: Pull) => pull.oneShot == null ? null : pull.followUpRounds ?? null

const runs = (pull: Pull) => pull.runList ?? []
const guessed = (pull: Pull) => runs(pull).reduce((sum, run) => sum + (run.estimated ? run.costUSD : 0), 0)
export const isGuess = (pull: Pull) => !!pull.approx || isEstimatedCost(pull.cost, guessed(pull))

/** Words where there is no amount: a missing price is not zero. */
export function costText(pull: Pull): { text: string; words?: true } {
  if (pull.cost > 0) return { text: `${isGuess(pull) ? '~' : ''}${fineMoney(pull.cost)}` }
  return { text: t(pull.savingsUSD > 0 ? 'next.sess.free' : 'next.sess.unpriced'), words: true }
}

/** "api #486", with the owner only where two of them have an "api". */
export function idsOf(rows: readonly Pull[]): (pull: Pull) => { repo: string; number: string } {
  const partsOf = (pull: Pull) => /^([^/]+)\/(.+)(#\d+)$/.exec(pull.label)
  const owners = new Map<string, Set<string>>()
  for (const row of rows) {
    const [, owner, repo] = partsOf(row) ?? []
    if (repo) owners.set(repo, (owners.get(repo) ?? new Set()).add(owner!))
  }
  return pull => {
    const parts = partsOf(pull)
    return parts ? { repo: (owners.get(parts[2]!)?.size ?? 0) > 1 ? `${parts[1]}/${parts[2]}` : parts[2]!, number: parts[3]! } : { repo: pull.label, number: '' }
  }
}

// --- its sessions and what happened, by time ---

const REASONS = ['opened', 'gh-pr', 'pushed-head', 'named', 'carried'] as const
export type Worked = { kind: 'session'; at: string; name?: string; cost: number; helpers: number; reason: Run['link']; open?: { filters: InvestigationFilters; key: string } }
export type Happened =
  | { kind: 'opened' | 'merged' | 'closed'; at: string }
  | { kind: 'round'; at: string; n: number }
  | { kind: 'review'; at: string; model: string | null }
  | { kind: 'yours'; at: string; verdict: string }

/** One line for each session, with everything it and its helpers did for this one. */
export function sessionsOf(pull: Pull): Worked[] {
  const found = new Map<string, Worked>()
  runs(pull).forEach((run, i) => {
    const known = run.sessionId && run.provider && run.project !== undefined
    const key = known ? `${run.provider}\0${run.project}\0${run.sessionId}` : `${i}`
    const held = found.get(key), helper = run.kind === 'subagent' ? 1 : 0
    if (!held) {
      const name = run.name ?? (known ? unnamedText(run.sessionId!, providerLabel(run.provider!), shortenProjectPath(run.project!, 1)) : run.description ?? undefined)
      found.set(key, { kind: 'session', at: run.at, ...(name ? { name } : {}), cost: run.costUSD, helpers: known ? helper : 0, reason: run.link, ...(known ? { open: { key, filters: sessionFilters({ provider: run.provider!, sessionId: run.sessionId! }) } } : {}) })
      return
    }
    held.cost += run.costUSD
    held.helpers += helper
    if (!(timeOf(run.at) >= timeOf(held.at))) held.at = run.at || held.at
    if (REASONS.indexOf(run.link) < REASONS.indexOf(held.reason)) held.reason = run.link
  })
  return [...found.values()]
}

export function storyOf(pull: Pull): Array<Worked | Happened> {
  const state = stateOf(pull), end = endOf(pull)
  return [
    ...sessionsOf(pull),
    ...(pull.openedAt ? [{ kind: 'opened' as const, at: pull.openedAt }] : []),
    ...(pull.reviewRuns ?? []).map(run => run.kind === 'you' ? { kind: 'yours' as const, at: run.at, verdict: run.label } : { kind: 'review' as const, at: run.at, model: run.model }),
    ...(pull.followUpAt ?? []).map((at, i) => ({ kind: 'round' as const, at, n: i + 1 })),
    ...(end ? [{ kind: state as 'merged' | 'closed', at: end }] : []),
  ].sort((a, b) => (timeOf(a.at) || 0) - (timeOf(b.at) || 0))
}

/** Much of a cost can be other work of the same session: a tool ties the whole of it to the last pull request. */
export function otherWork(pull: Pull): number {
  const carried = pull.carriedUSD ?? 0
  return carried > 0 && carried >= Math.max(0.5, pull.cost * 0.2) ? carried : 0
}

// --- all of them ---

/** An older command line tool counts a session in full for each pull request it names: those can't be added up. */
export const addsUp = (pulls: Pulls) => pulls.attributedCost !== undefined

/** Below this many a middle says nothing. */
const FEW = 3

export function sumsOf(rows: readonly Pull[]) {
  const priced = rows.filter(row => row.cost > 0), reviewed = rows.filter(row => row.reviewRuns?.length)
  const splits = priced.map(splitOf).filter(split => split?.reviewed) as Split[]
  const took = rows.map(tookOf).filter(ms => ms !== null), cost = rows.reduce((sum, row) => sum + row.cost, 0)
  return {
    cost,
    // An even part of a session is a guess for one pull request, not for all of them together.
    guess: isEstimatedCost(cost, rows.reduce((sum, row) => sum + guessed(row), 0)),
    states: STATES.map(state => ({ state, count: rows.filter(row => stateOf(row) === state).length })).filter(({ count }) => count > 0),
    reviewed: reviewed.length,
    reviewRuns: reviewed.reduce((sum, row) => sum + row.reviewRuns!.length, 0),
    priced: priced.length,
    /** Null without a price. */
    review: splits.length ? splits.reduce((sum, split) => sum + split.review, 0) : null,
    after: splits.length ? splits.reduce((sum, split) => sum + split.after, 0) : null,
    typical: priced.length >= FEW ? median(priced.map(row => row.cost)) : null,
    took: took.length >= FEW ? { typical: median(took), count: took.length, inOneDay: took.filter(ms => Math.round(ms / HOUR) <= 24).length } : null,
  }
}

export type Group = { rounds: 0 | 1 | 2; count: number; cost: number; building: number; review: number; after: number }

/** The average pull request without, with one and with more follow-up rounds. Only those whose rounds were all seen. */
export function roundGroups(rows: readonly Pull[]): { groups: Group[]; /** The last group against the first. */ times: number | null } | null {
  const known = rows.flatMap(row => { const rounds = roundsOf(row), split = splitOf(row); return rounds !== null && split && row.cost > 0 ? [{ rounds: Math.min(2, rounds), split, cost: row.cost }] : [] })
  const groups = ([0, 1, 2] as const).flatMap(rounds => {
    const own = known.filter(row => row.rounds === rounds), count = own.length
    const mean = (of: (row: typeof own[number]) => number) => own.reduce((sum, row) => sum + of(row), 0) / count
    return count ? [{ rounds, count, cost: mean(row => row.cost), building: mean(row => row.split.building), review: mean(row => row.split.review), after: mean(row => row.split.after) }] : []
  })
  if (known.length < FEW || groups.length < 2) return null
  const first = groups[0]!, last = groups.at(-1)!
  const times = last.cost / first.cost
  return { groups, times: first.rounds === 0 && first.count > 1 && last.count > 1 && times >= 1.5 ? times : null }
}

const MARKS: Array<[number, Intl.NumberFormatOptions['unit'], number]> = [[HOUR / 12, 'minute', 5], [HOUR / 3, 'minute', 20], [HOUR, 'hour', 1], [6 * HOUR, 'hour', 6], [DAY, 'day', 1], [3 * DAY, 'day', 3], [7 * DAY, 'week', 1], [30 * DAY, 'month', 1], [90 * DAY, 'month', 3], [365 * DAY, 'year', 1]]

/** Part of the line that a name needs for itself. */
const APART = 0.13

/** Hours and months on one line: each step to the right is as many times longer. */
export function timeLine(took: number[]): { at: (ms: number) => number; names: Array<{ at: number; text: string }> } {
  const from = Math.log(Math.min(HOUR / 2, ...took) / 1.2), to = Math.log(Math.max(1.5 * DAY, ...took) * 1.2)
  const at = (ms: number) => (Math.log(ms) - from) / (to - from)
  const names: Array<{ at: number; text: string }> = []
  for (const [ms, unit, count] of MARKS) {
    const here = at(ms)
    if (here > 0.04 && here < 0.96 && here - (names.at(-1)?.at ?? -1) >= APART) names.push({ at: here, text: inUnits(count, unit!) })
  }
  return { at, names }
}

const inUnits = (count: number, unit: string) => count.toLocaleString(localeTag(), { style: 'unit', unit, unitDisplay: 'long' })

/** "40 minutes", "22 hours", "4 days". */
export function timeText(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000))
  if (minutes < 60) return inUnits(minutes, 'minute')
  const hours = Math.round(ms / HOUR)
  return hours < 48 ? inUnits(hours, 'hour') : inUnits(Math.round(ms / DAY), 'day')
}

// --- the rest ---

export type Rest = {
  total: number
  /** Cost inside pull requests, as the list adds up. */
  pulls: number
  /** Work of their sessions before one was named. */
  before: number
  /** Sessions without any, null when the command line tool doesn't tell them apart from what is gone. */
  without: number | null
  /** Days whose session files are gone: no one can tell. */
  gone: number
  outside: number
}

/** The parts are rounded on their own: a cent or two is no missing session. */
const SLACK = 0.02

/** Everything these days cost, so that each part adds up to what the Overview shows. Null where that can't be: a day
 *  that was stored before its sessions were priced again can hold less than they do. */
export function restOf(pulls: Pulls, current: number, block: OverviewBlock | undefined): Rest | null {
  const all = block?.total.cost ?? current, { distinctCost } = pulls
  const alone = block ? Math.max(0, block.sessions.cost - distinctCost) : 0
  if (!addsUp(pulls) || !(all > 0) || distinctCost > all + SLACK || (alone > SLACK && all - distinctCost < SLACK)) return null
  const total = round(all), inside = round(sumsOf(pulls.rows).cost), outside = Math.max(0, round(total - inside))
  const before = Math.min(outside, round(pulls.unattributedCost ?? 0)), left = round(outside - before)
  if (!block) return { total, pulls: inside, before, without: null, gone: left, outside }
  const missing = all - distinctCost - alone > SLACK, without = missing ? Math.min(left, round(alone)) : left
  return { total, pulls: inside, before, without, gone: missing ? round(left - without) : 0, outside }
}

export type Loose = { id: string; key: string; name?: string; project?: string; tool: string; at: number; cost: number; estimated: boolean; filters: InvestigationFilters }

/** The costliest sessions that belong to no pull request, and how many there are. Null while runs don't say their session. */
export function looseOf(pulls: Pulls, block: OverviewBlock | undefined): { count: number; list: Loose[] } | null {
  const all = pulls.rows.flatMap(runs)
  if (!block || !all.length || !all.every(run => run.sessionId && run.provider)) return null
  const tied = new Set(all.map(run => `${run.provider}\0${run.sessionId}`))
  const { sessions } = block
  const list = sessions.list.flatMap(([id, tool, project, , minutes, cost, , estimated, folder, title]): Loose[] => {
    const provider = sessions.tools[tool]!
    if (tied.has(`${provider}\0${id}`) || cost <= 0) return []
    return [{ id, key: `${provider}\0${sessions.folders[folder]}\0${id}`, ...(title ? { name: title } : {}), ...(sessions.projects[project] ? { project: sessions.projects[project] } : {}), tool: provider, at: minutes * 60_000, cost, estimated: !!estimated, filters: sessionFilters({ provider, sessionId: id }) }]
  })
  return { count: Math.max(list.length, sessions.count - tied.size), list }
}

export const moneyText = (amount: number, guess = false) => amount > 0 ? `${guess ? '~' : ''}${fineMoney(amount)}` : formatMoney(0)
