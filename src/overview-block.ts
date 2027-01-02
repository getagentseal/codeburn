import { parseDateRangeFlags, shiftDay } from './cli-date.js'
import { CARRIED_MODEL_NAME, toDateString, type DailyEntry, type ProjectDayStats } from './daily-cache.js'
import { aggregateProjectsIntoDays } from './day-aggregator.js'
import { isBehavioralTurn } from './behavioral-weight.js'
import { buildBreakdown, type BreakdownBlock, type BreakdownReports } from './breakdown-block.js'
import { TEMPORARY_PROJECTS } from './git-origin.js'
import { modelRowKey } from './models.js'
import { AGGREGATE_ONLY_PROVIDER } from './parser.js'
import { sessionName } from './session-name.js'
import { callBillableOutputTokens } from './session-output.js'
import type { foldedSessionRows } from './sessions-report.js'
import { partsOf } from './session-why.js'
import { spendProjectIdentity } from './spend-flow.js'
import { toolOf } from './tools.js'
import { CATEGORY_LABELS, type ClassifiedTurn, type DateRange, type ParsedApiCall, type ProjectSummary, type SessionSummary, type TaskCategory } from './types.js'

/// Everything the desktop Overview draws, in one compact answer. Each split adds
/// up to the period's total: what no split can place is the row named null,
/// "Not recorded", because session files expire while the totals are kept.

/// Splits with this many names of their own in the chart; the rest is index -1.
const CHART_NAMES = 8
const FLOW_NAMES = 7
const MAX_ROWS = 80
const MAX_FOLDERS = 20
const MAX_SESSIONS = 600
const TITLED_SESSIONS = 120
/// Silence longer than this inside a session is a pause.
const PAUSE_MS = 900_000
/// So many calls at either end say what one costs there.
const FEW_CALLS = 5
const WEEKS_ABOVE_DAYS = 60
const EACH_DAY_UP_TO = 8
const HALF_DAYS = 92
/// Six months run from 181 to 215 days, by the calendar. They are always held against their own halves.
const LONGEST_COMPARED = 180
/// No tool CodeBurn reads is older. An earlier day comes from a broken clock, and nothing starts there.
export const FIRST_POSSIBLE_DAY = '2020-01-01'

export type OverviewAmount = { cost: number; tokens?: number }
export type OverviewRow = OverviewAmount & {
  /// Null is the part nobody recorded.
  name: string | null
  /// What a filter needs: the tool's id, the project's path, the raw kind of work.
  key?: string
  /// Branches only: the project the branch is in, and the folders its sessions ran in, which a filter needs.
  project?: string
  folders?: string[]
  before?: OverviewAmount
  /// Only when the period is held against its own first half.
  recent?: OverviewAmount
  /// The part of `cost` that is an estimate, as far as its sessions still exist.
  estimated?: number
  /// Used for the first time ever in the days that are compared. Never set for a branch: nobody keeps those.
  isNew?: true
}
/// [bucket, index in `rows` or -1 for all others, cost, tokens]
export type OverviewCell = [number, number, number, number]
export type OverviewSplit = {
  rows: OverviewRow[]
  /// Names beyond the listed rows, summed.
  others?: OverviewAmount & { count: number; before?: OverviewAmount; recent?: OverviewAmount }
  cells: OverviewCell[]
}
export type OverviewTotals = {
  from: string
  to: string
  /// The hour and minute the last day was read to, when it is held against a day that is still running.
  until?: string
  cost: number
  tokens: number
  calls: number
  sessions?: number
  /// Those of `sessions` that still exist, as the session list shows them: a helper is part of the one that started it.
  listedSessions?: number
  /// The sessions that are still there hold every call of every day, so both counts are exact.
  everySession?: true
  inputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
  editTurns: number
  oneShotTurns: number
}
/// [id, tool, project (-1 when unknown), model (-1 when unknown), start in minutes since 1970, cost, prompts, 1 when the cost is estimated, folder, title of the costliest ones]
export type OverviewSession = [string, number, number, number, number, number, number, 0 | 1, number, string?]
export type OverviewBlock = {
  bucket: 'hour' | 'day' | 'week'
  /// First day of each bucket, or the hour of the day (0 to 23).
  buckets: Array<string | number>
  /// First day CodeBurn knows anything about.
  firstDay: string | null
  total: OverviewTotals
  before: OverviewTotals | null
  /// Set for long periods: their last three months are held against the three before.
  recent?: OverviewTotals
  /// In no bucket: an hour is known only while the session file exists.
  unplaced?: OverviewAmount
  /// [bucket, the part of its cost that is an estimate]. Absent when nothing is.
  estimated?: Array<[number, number]>
  splits: { model: OverviewSplit; project: OverviewSplit; tool: OverviewSplit; work: OverviewSplit; branch: OverviewSplit }
  /// [month, tool, cost, estimated part of it]. Only with weeks, which can belong to two months.
  months?: Array<[string, string, number, number]>
  models: Array<{ name: string; prompts: number; promptCost: number; editTurns: number; oneShotTurns: number; work: { name: string; share: number } | null }>
  /// Model to project to kind of work. An index of -1 is all others.
  flow: { models: string[]; projects: string[]; work: string[]; cells: Array<[number, number, number, number]>; missing: number }
  /// Cost by hour of the day: one row for each day in `days`, or, without it, for each weekday from Monday.
  hours: { from: string; to: string; days?: string[]; cells: Array<[number, number, number, estimated?: number]>; missing: number }
  /// Costliest first. `half` is how many of them make up half of the cost. `helpers` are sessions other
  /// sessions started: part of their row here, but sessions of their own in `total`.
  /// `folders` are the projects as the session list knows them. One of `projects` can join several.
  /// `startedBy` are places in `list`: [a session, the one whose shell command started it]. `calls` are fewer than
  /// in `total` when the logs of some sessions are gone.
  sessions: {
    count: number; cost: number; calls: number; half: number; helpers: number; tools: string[]; projects: string[]; models: string[]; folders: string[]; list: OverviewSession[]; startedBy?: Array<[number, number]>
    /// Only for a single day, in the order of `list`. `at` is when a session and its helpers were at work: starts
    /// and ends in minutes since 1970, without silence of more than a quarter of an hour, and empty for a tool that
    /// only knows its days. `call` is what one call of its model paid for reading the conversation at the start of the
    /// day and what it pays now.
    course?: Array<{ at: number[]; call?: [number, number] }>
  }
  /// Only when asked for.
  breakdown?: BreakdownBlock
}

export type OverviewPeriod = {
  range: DateRange
  until?: string
  /// The days behind the headline, expired sessions included.
  days: DailyEntry[]
  /// Sessions that still exist.
  projects: ProjectSummary[]
  /// Missing for a part of a period: its sessions were never counted on their own.
  sessions?: number
  listedSessions?: number
  dayProject: (key: string, stats: ProjectDayStats) => { key: string; name: string } | undefined
  liveProject: (project: ProjectSummary) => { key: string; name: string } | undefined
  /// The folder of a stored day's entry, as the sessions that ran in it call it.
  dayFolder?: (key: string, stats: ProjectDayStats) => string
}
export type OverviewInput = {
  period: OverviewPeriod
  before: OverviewPeriod | null
  /// The week that ends on the day shown, when the period is a single day and those days are read.
  week?: OverviewPeriod
  /// The period's sessions with their helpers folded in.
  sessions: ReturnType<typeof foldedSessionRows>
  firstDay: string | null
  /// A project filter leaves the stored days without models, kinds of work and tokens.
  projectFilter: boolean
  /// Held out of the total, so also out of the tools.
  excludedTool: string | null
  toolNames: ReadonlyMap<string, string>
  /// The first day each name was used, on the whole machine. Null when nobody knows.
  firstUse: Record<'model' | 'project' | 'tool' | 'work', ReadonlyMap<string, string>> | null
  /// What a day cost without a trace of whether it belongs to the chosen account or project, so it is in no total.
  /// Days with much of it are held against nothing: they would look cheaper than they were.
  untraced: ReadonlyMap<string, number>
  /// Set when the answer must also say what is in every name of every split.
  breakdown?: BreakdownReports
}

export type Sum = { cost: number; tokens: number }
export type Row = Sum & { name: string | null; key?: string; project?: string; folders?: Set<string>; before?: Sum; recent?: Sum; estimated?: number; isNew?: true; cells: Map<number, Sum> }
export type Call = {
  day: string
  /// Null for a tool that only knows its days.
  hour: number | null
  cost: number
  estimated: number
  tokens: number
  model: string
  tool: string
  project: { key: string; name: string } | undefined
  category: TaskCategory
  branch: string | null
  folder: string
  account: { key: string; name: string } | undefined
  source: ParsedApiCall
  turn: ClassifiedTurn
  session: SessionSummary
}

export const round = (value: number): number => Math.round(value * 1e6) / 1e6
const amount = (sum: Sum, tokens: boolean): OverviewAmount => ({ cost: round(sum.cost), ...(tokens ? { tokens: Math.round(sum.tokens) } : {}) })
/// Temporary folders are made for one task and there can be thousands: they are one folder.
export const folderOf = (project: { key: string } | undefined, folder: string): string => project?.key === TEMPORARY_PROJECTS ? TEMPORARY_PROJECTS : folder
export const workLabel = (raw: string): string => CATEGORY_LABELS[raw as TaskCategory] ?? raw
export const dayTokens = (d: { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number }): number =>
  (d.inputTokens ?? 0) + (d.outputTokens ?? 0) + (d.cacheReadTokens ?? 0) + (d.cacheWriteTokens ?? 0)

export const rangeOfDays = (from: string, to: string): DateRange => parseDateRangeFlags(from, to)!
function dayCount(from: string, to: string): number {
  const at = (day: string): number => { const [y, m, d] = day.split('-').map(Number); return Date.UTC(y!, m! - 1, d!) }
  return Math.round((at(to) - at(from)) / 86_400_000) + 1
}
const weekday = (day: string): number => { const [y, m, d] = day.split('-').map(Number); return (new Date(y!, m! - 1, d!).getDay() + 6) % 7 }

/// The days a period is held against: this month against the same days of the last one, anything else against as
/// many days right before it. Null for a period with no fair counterpart.
export function daysBefore(from: string, to: string, thisMonth = false): { from: string; to: string } | null {
  const days = dayCount(from, to)
  if (thisMonth && days > 1) {
    const last = shiftDay(from, -1)
    const start = `${last.slice(0, 7)}-01`
    const end = shiftDay(start, days - 1)
    return { from: start, to: end < last ? end : last }
  }
  if (days > LONGEST_COMPARED) return null
  return { from: shiftDay(from, -days), to: shiftDay(from, -1) }
}

function callTokens(call: ParsedApiCall): number {
  return call.usage.inputTokens + callBillableOutputTokens(call) + call.usage.cacheReadInputTokens + call.usage.cacheCreationInputTokens
}

const QUARTER_MS = 900_000

/// Every call of the sessions that still exist, with its local day and hour. No time zone moves by less than a quarter of an hour.
function callsOf({ projects, liveProject }: OverviewPeriod, accountOf?: BreakdownReports['accountOf']): Call[] {
  const clock = new Map<number, { day: string; hour: number }>(), list: Call[] = []
  const when = (ms: number): { day: string; hour: number } => {
    const quarter = Math.floor(ms / QUARTER_MS)
    let held = clock.get(quarter)
    if (!held) { const date = new Date(ms); clock.set(quarter, held = { day: toDateString(date), hour: date.getHours() }) }
    return held
  }
  for (const summary of projects) {
    const project = liveProject(summary), folder = spendProjectIdentity(summary).id
    for (const session of summary.sessions) {
      const account = accountOf?.(session)
      let branch: string | null = null
      for (const turn of session.turns) {
        if (turn.gitBranch) branch = turn.gitBranch
        for (const call of turn.assistantCalls) {
          const own = Date.parse(call.timestamp)
          const { day, hour } = when(Number.isNaN(own) ? Date.parse(turn.timestamp || session.firstTimestamp) || 0 : own)
          list.push({ day, hour: call.provider === AGGREGATE_ONLY_PROVIDER ? null : hour, cost: call.costUSD, estimated: call.isEstimated ? call.estimatedCostUSD ?? call.costUSD : 0, tokens: callTokens(call), model: modelRowKey(call.model, call.route, call.provider), tool: toolOf(call.provider), project, category: turn.category, branch, folder, account, source: call, turn, session })
        }
      }
    }
  }
  return list
}

/// The calls of a period's days, never above what the day itself adds up to: a session priced again since its
/// day was stored would otherwise put more into a chart than the total beside it.
function callsWithin(all: Call[], period: OverviewPeriod, input: OverviewInput): Call[] {
  const days = new Map(period.days.map(day => [day.date, { day, cost: 0, tokens: 0 }]))
  const calls = all.filter(call => {
    const held = days.get(call.day)
    if (held) { held.cost += call.cost; held.tokens += call.tokens }
    return held !== undefined
  })
  const over = (known: number, total: number): number => known > total * (1 + 1e-9) ? total / known : 1
  const scale = new Map([...days].map(([date, held]) => [date, { cost: over(held.cost, held.day.cost), tokens: input.projectFilter ? 1 : over(held.tokens, dayTokens(held.day)) }]))
  return calls.map(call => {
    const by = scale.get(call.day)!
    return by.cost === 1 && by.tokens === 1 ? call : { ...call, cost: call.cost * by.cost, estimated: call.estimated * by.cost, tokens: call.tokens * by.tokens }
  })
}

/// One split of a period: named sums, and where each lies in time.
export class Split {
  readonly rows = new Map<string, Row>()

  add(id: string, name: string | null, bucket: number, cost: number, tokens: number, extra: { key?: string; project?: string } = {}, folder?: string): void {
    if (!cost && !tokens) return
    let row = this.rows.get(id)
    if (!row) this.rows.set(id, row = { name, ...extra, cost: 0, tokens: 0, cells: new Map() })
    if (folder) (row.folders ??= new Set()).add(folder)
    row.cost += cost
    row.tokens += tokens
    const cell = row.cells.get(bucket) ?? { cost: 0, tokens: 0 }
    cell.cost += cost
    cell.tokens += tokens
    row.cells.set(bucket, cell)
  }

  /// Makes the names of every bucket add up to that bucket's own total. What they leave open is the row named
  /// null. Names that say more than the total (a session priced again since its day was stored) are scaled to it.
  fill(totals: Sum[], tokens: boolean): void {
    totals.forEach((total, at) => {
      const cells = [...this.rows.values()].flatMap(row => row.cells.get(at) ?? [])
      const gap = { cost: 0, tokens: 0 }
      for (const field of tokens ? ['cost', 'tokens'] as const : ['cost'] as const) {
        const known = cells.reduce((a, cell) => a + cell[field], 0)
        if (known <= total[field]) gap[field] = total[field] - known
        else for (const cell of cells) cell[field] *= total[field] / known
      }
      if (gap.cost > 1e-9 || gap.tokens > 0) this.add('', null, at, gap.cost, gap.tokens)
    })
    for (const [id, row] of this.rows) {
      row.cost = 0
      row.tokens = 0
      for (const cell of row.cells.values()) { row.cost += cell.cost; row.tokens += cell.tokens }
      if (row.name === null && row.cost < 1e-6 && row.tokens < 1) this.rows.delete(id)
    }
  }

  compare(other: Split, field: 'before' | 'recent'): void {
    for (const [id, theirs] of other.rows) {
      let mine = this.rows.get(id)
      if (!mine) this.rows.set(id, mine = { name: theirs.name, ...(theirs.key !== undefined ? { key: theirs.key } : {}), ...(theirs.project ? { project: theirs.project } : {}), ...(theirs.folders ? { folders: theirs.folders } : {}), cost: 0, tokens: 0, cells: new Map() })
      mine[field] = { cost: theirs.cost, tokens: theirs.tokens }
    }
  }

  out(tokens: boolean, most = MAX_ROWS, more?: (row: Row) => object): OverviewSplit {
    const weight = (row: Row): number => Math.max(row.cost, row.before?.cost ?? 0)
    const named = [...this.rows.values()].filter(row => row.name !== null).sort((a, b) => b.cost - a.cost || weight(b) - weight(a) || b.tokens - a.tokens)
    const listed = named.slice(0, most), rest = named.slice(most)
    const none = [...this.rows.values()].filter(row => row.name === null)
    const rows = [...listed, ...none]
    const cells = new Map<string, OverviewCell>()
    for (const row of [...rows, ...rest]) {
      const at = rows.indexOf(row), index = row.name !== null && (at < 0 || at >= CHART_NAMES) ? -1 : at
      for (const [bucket, cell] of row.cells) {
        const held = cells.get(`${bucket} ${index}`)
        if (held) { held[2] += cell.cost; held[3] += cell.tokens }
        else cells.set(`${bucket} ${index}`, [bucket, index, cell.cost, cell.tokens])
      }
    }
    const sides = (list: Row[]): Pick<OverviewRow, 'before' | 'recent'> => {
      const side = (field: 'before' | 'recent'): OverviewAmount | undefined => list.some(row => row[field])
        ? amount({ cost: list.reduce((a, row) => a + (row[field]?.cost ?? 0), 0), tokens: list.reduce((a, row) => a + (row[field]?.tokens ?? 0), 0) }, tokens) : undefined
      const before = side('before'), recent = side('recent')
      return { ...(before ? { before } : {}), ...(recent ? { recent } : {}) }
    }
    return {
      rows: rows.map(row => ({ name: row.name, ...(row.key !== undefined && row.key !== row.name ? { key: row.key } : {}), ...(row.project ? { project: row.project } : {}), ...(row.folders ? { folders: [...row.folders].slice(0, MAX_FOLDERS) } : {}), ...amount(row, tokens), ...sides([row]), ...(row.estimated ? { estimated: round(Math.min(row.cost, row.estimated)) } : {}), ...(row.isNew ? { isNew: true } : {}), ...more?.(row) })),
      ...(rest.length ? { others: { count: rest.length, ...amount({ cost: rest.reduce((a, r) => a + r.cost, 0), tokens: rest.reduce((a, r) => a + r.tokens, 0) }, tokens), ...sides(rest) } } : {}),
      cells: [...cells.values()].sort((a, b) => a[0] - b[0] || a[1] - b[1]).map(([bucket, index, cost, count]) => [bucket, index, round(cost), Math.round(count)]),
    }
  }
}

const SPLITS = ['model', 'project', 'tool', 'work', 'branch'] as const
const EVERY = [...SPLITS, 'folder', 'account'] as const
export type SplitName = (typeof EVERY)[number]
export type Splits = Record<SplitName, Split>

function byDay(days: DailyEntry[]): Map<string, DailyEntry> { return new Map(days.map(day => [day.date, day])) }

function splitUp(period: OverviewPeriod, calls: Call[], liveDays: DailyEntry[], input: OverviewInput, bucketOf: (day: string) => number, buckets: number): Splits {
  const splits = Object.fromEntries(EVERY.map(name => [name, new Split()])) as Splits
  const sums: Sum[] = Array.from({ length: buckets }, () => ({ cost: 0, tokens: 0 }))
  const detail = input.projectFilter ? byDay(liveDays) : null
  // The stored day files a whole prompt under the day it began, so its kinds of work can miss or exceed the day's
  // own cost. Sessions that still exist say it call by call. For the rest, what a day's kinds say beyond its cost
  // was spent after midnight, and goes to the next day as far as that day has room.
  let late = new Map<string, number>(), next = ''
  const known = new Map(period.days.map(day => [day.date, { cost: 0, of: new Map<string, number>() }]))
  for (const call of calls) {
    const held = known.get(call.day)
    if (!held) continue
    held.cost += call.cost
    held.of.set(call.category, (held.of.get(call.category) ?? 0) + call.cost)
    if (call.branch) splits.branch.add(`${call.project?.key ?? ''}\0${call.branch}`, call.branch, bucketOf(call.day), call.cost, call.tokens, call.project ? { project: call.project.name } : {}, call.folder)
    if (call.account) splits.account.add(call.account.key, call.account.name, bucketOf(call.day), call.cost, call.tokens, { key: call.account.key })
  }
  for (const day of period.days) {
    const at = bucketOf(day.date), rich = detail ? detail.get(day.date) : day
    sums[at]!.cost += day.cost
    sums[at]!.tokens += rich ? dayTokens(rich) : 0
    // What a day holds without a model is the row without a name.
    for (const [raw, m] of Object.entries(rich?.models ?? {})) {
      if (raw === CARRIED_MODEL_NAME) continue
      const owners = Object.entries(rich?.providers ?? {})
        .filter(([, slice]) => slice.models && Object.hasOwn(slice.models, raw))
        .map(([prov]) => prov)
      const label = modelRowKey(raw, undefined, owners.length === 1 ? owners[0] : undefined)
      splits.model.add(label, label, at, m.cost, dayTokens(m))
    }
    const work = known.get(day.date)!, stored = Object.entries(day.categories).map(([raw, c]): [string, number] => [raw, c.cost])
    if (day.date !== next) late = new Map()
    next = shiftDay(day.date, 1)
    const put = (kinds: Iterable<[string, number]>, scale = 1): void => { for (const [raw, cost] of kinds) splits.work.add(raw, workLabel(raw), at, cost * scale, 0, { key: raw }) }
    if (input.projectFilter || (work.of.size && Math.abs(work.cost - day.cost) < 0.005)) {
      put(work.of)
      late = new Map(stored.map(([raw, cost]) => [raw, Math.max(0, cost - (work.of.get(raw) ?? 0))]))
    } else {
      const sum = stored.reduce((a, [, cost]) => a + cost, 0), waiting = [...late.values()].reduce((a, cost) => a + cost, 0)
      const own = sum > day.cost ? day.cost / sum : 1, room = Math.max(0, day.cost - sum), taken = waiting > room ? room / waiting : 1
      put(stored, own)
      put(late, taken)
      late = new Map([...late].map(([raw, cost]) => [raw, cost * (1 - taken)]))
      for (const [raw, cost] of stored) late.set(raw, (late.get(raw) ?? 0) + cost * (1 - own))
    }
    for (const [id, slice] of Object.entries(day.providers)) {
      const tool = toolOf(id)
      if (tool !== input.excludedTool) splits.tool.add(tool, input.toolNames.get(tool) ?? tool, at, slice.cost, dayTokens(slice), { key: tool })
    }
    for (const [key, stats] of Object.entries(day.projects ?? {})) {
      const project = period.dayProject(key, stats)
      if (project) splits.project.add(project.key, project.name, at, stats.cost, 0, { key: project.key })
      const folder = period.dayFolder && folderOf(project, period.dayFolder(key, stats))
      if (folder) splits.folder.add(folder, folder, at, stats.cost, 0, project ? { project: project.name } : {})
    }
  }
  for (const name of EVERY) splits[name].fill(sums, name !== 'project' && name !== 'work' && name !== 'folder' && (name !== 'tool' || !input.projectFilter))
  return splits
}

function monthsOf(period: OverviewPeriod, calls: Call[]): NonNullable<OverviewBlock['months']> {
  const months = new Map<string, [string, string, number, number]>()
  for (const day of period.days) for (const [id, slice] of Object.entries(day.providers)) {
    const month = day.date.slice(0, 7), tool = toolOf(id), held = months.get(`${month} ${tool}`)
    if (held) held[2] += slice.cost
    else months.set(`${month} ${tool}`, [month, tool, slice.cost, 0])
  }
  for (const call of calls) {
    const held = months.get(`${call.day.slice(0, 7)} ${call.tool}`)
    if (held) held[3] += call.estimated
  }
  return [...months.values()].map(([month, tool, cost, estimated]) => [month, tool, round(cost), round(estimated)])
}

export const idsOf = (call: Call): Record<SplitName, string> => ({
  model: call.model, project: call.project?.key ?? '', tool: call.tool, work: call.category, branch: call.branch ? `${call.project?.key ?? ''}\0${call.branch}` : '',
  folder: folderOf(call.project, call.folder), account: call.account?.key ?? '',
})

/// The rows of a single day come from the stored day, so they hold what expired too; its hours come from the sessions.
function byHour(calls: Call[], splits: Splits): Sum {
  for (const name of EVERY) for (const row of splits[name].rows.values()) row.cells.clear()
  const placed = { cost: 0, tokens: 0 }
  const put = (split: Split, id: string, call: Call, hour: number): void => {
    let row = split.rows.get(id) ?? split.rows.get('')
    if (!row) split.rows.set('', row = { name: null, cost: 0, tokens: 0, cells: new Map() })
    const cell = row.cells.get(hour) ?? { cost: 0, tokens: 0 }
    cell.cost += call.cost
    cell.tokens += call.tokens
    row.cells.set(hour, cell)
  }
  for (const call of calls) {
    const { hour } = call
    if (hour === null) continue
    placed.cost += call.cost
    placed.tokens += call.tokens
    const ids = idsOf(call)
    for (const name of EVERY) put(splits[name], ids[name], call, hour)
  }
  return placed
}

/// Stored days don't say which sessions they had, only how many calls.
function everySession({ projects, days, sessions }: OverviewPeriod, calls: Call[]): boolean {
  const found = new Map<string, number>()
  for (const { day } of calls) found.set(day, (found.get(day) ?? 0) + 1)
  return sessions === projects.reduce((a, project) => a + project.sessions.length, 0) && days.every(day => (found.get(day.date) ?? 0) >= day.calls)
}

function totals(period: OverviewPeriod, liveDays: DailyEntry[], calls: Call[], input: OverviewInput): OverviewTotals {
  const rich = input.projectFilter ? liveDays : period.days
  const sum = (days: DailyEntry[], field: 'cost' | 'calls' | 'inputTokens' | 'outputTokens' | 'cacheReadTokens' | 'cacheWriteTokens' | 'editTurns' | 'oneShotTurns'): number => days.reduce((a, day) => a + day[field], 0)
  return {
    from: toDateString(period.range.start),
    to: toDateString(period.range.end),
    ...(period.until ? { until: period.until } : {}),
    cost: sum(period.days, 'cost'),
    tokens: rich.reduce((a, day) => a + dayTokens(day), 0),
    calls: sum(period.days, 'calls'),
    ...(period.listedSessions === undefined ? {} : { listedSessions: period.listedSessions }),
    ...(period.sessions === undefined ? {} : { sessions: period.sessions, ...(everySession(period, calls) ? { everySession: true } : {}) }),
    inputTokens: sum(rich, 'inputTokens'),
    cacheReadTokens: sum(rich, 'cacheReadTokens'),
    cacheWriteTokens: sum(rich, 'cacheWriteTokens'),
    outputTokens: sum(rich, 'outputTokens'),
    editTurns: rich.reduce((a, day) => a + Object.values(day.categories).reduce((b, c) => b + c.editTurns, 0), 0),
    oneShotTurns: rich.reduce((a, day) => a + Object.values(day.categories).reduce((b, c) => b + c.oneShotTurns, 0), 0),
  }
}

export const isHelper = (session: SessionSummary): boolean => Boolean(session.isSidechain || session.agentName || session.lineage?.role === 'child')

/// What a prompt costs on each model: a turn counts for the model that answered it first. Helpers get no prompts of their own.
function perModel(period: OverviewPeriod): OverviewBlock['models'] {
  type Stats = { prompts: number; promptCost: number; editTurns: number; oneShotTurns: number; cost: number; work: Map<string, number> }
  const models = new Map<string, Stats>()
  const of = (name: string): Stats => {
    let held = models.get(name)
    if (!held) models.set(name, held = { prompts: 0, promptCost: 0, editTurns: 0, oneShotTurns: 0, cost: 0, work: new Map() })
    return held
  }
  for (const summary of period.projects) for (const session of summary.sessions) {
    const helper = isHelper(session)
    for (const turn of session.turns) {
      let cost = 0
      for (const call of turn.assistantCalls) {
        const model = of(modelRowKey(call.model, call.route, call.provider))
        model.cost += call.costUSD
        model.work.set(turn.category, (model.work.get(turn.category) ?? 0) + call.costUSD)
        cost += call.costUSD
      }
      const lead = turn.assistantCalls.map(call => modelRowKey(call.model, call.route, call.provider)).find(name => name !== '<synthetic>')
      if (!lead) continue
      const model = of(lead)
      if (!helper) model.promptCost += cost
      if (!isBehavioralTurn(turn)) continue
      if (!helper) model.prompts += 1
      if (turn.hasEdits) { model.editTurns += 1; if (turn.retries === 0) model.oneShotTurns += 1 }
    }
  }
  return [...models].filter(([name]) => name !== '<synthetic>').sort(([, a], [, b]) => b.cost - a.cost).slice(0, MAX_ROWS).map(([name, m]) => {
    const [top] = [...m.work].sort((a, b) => b[1] - a[1])
    return { name, prompts: m.prompts, promptCost: round(m.promptCost), editTurns: m.editTurns, oneShotTurns: m.oneShotTurns, work: top && m.cost > 0 ? { name: workLabel(top[0]), share: round(top[1] / m.cost) } : null }
  })
}

/// Names for projects by their folder, each with as many of its folders in front as tell it from the others.
export function apart(names: ReadonlyMap<string, string>): Map<string, string> {
  const same = new Map<string, string[]>()
  for (const [key, name] of names) same.set(name, [...same.get(name) ?? [], key])
  const tail = (key: string, n: number): string => key.split(/[\\/]/).filter(Boolean).slice(-n).join('/')
  return new Map([...names].map(([key, name]) => {
    const others = same.get(name)!.filter(other => other !== key), parts = key.split(/[\\/]/).filter(Boolean).length
    if (!others.length) return [key, name]
    for (let n = name.split('/').length + 1; n <= parts; n++) if (others.every(other => tail(other, n) !== tail(key, n))) return [key, tail(key, n)]
    return [key, key]
  }))
}

function flowOf(calls: Call[], total: number): OverviewBlock['flow'] {
  const cells = new Map<string, { at: [string, string, string]; cost: number }>()
  const sums = [new Map<string, number>(), new Map<string, number>(), new Map<string, number>()] as const
  let known = 0
  for (const call of calls) {
    if (!call.cost) continue
    const at: [string, string, string] = [call.model, call.project?.name ?? '', workLabel(call.category)]
    at.forEach((name, i) => sums[i]!.set(name, (sums[i]!.get(name) ?? 0) + call.cost))
    const id = at.join('\0'), held = cells.get(id)
    if (held) held.cost += call.cost
    else cells.set(id, { at, cost: call.cost })
    known += call.cost
  }
  const [models, projects, work] = sums.map(m => [...m].filter(([name]) => name).sort((a, b) => b[1] - a[1]).slice(0, FLOW_NAMES).map(([name]) => name)) as [string[], string[], string[]]
  const folded = new Map<string, [number, number, number, number]>()
  for (const { at, cost } of cells.values()) {
    const to: [number, number, number] = [models.indexOf(at[0]), projects.indexOf(at[1]), work.indexOf(at[2])]
    const id = to.join(' '), held = folded.get(id)
    if (held) held[3] += cost
    else folded.set(id, [...to, cost])
  }
  return { models, projects, work, cells: [...folded.values()].sort((a, b) => b[3] - a[3]).map(([m, p, w, cost]) => [m, p, w, round(cost)]), missing: round(Math.max(0, total - known)) }
}

function hoursOf(period: OverviewPeriod, calls: Call[]): OverviewBlock['hours'] {
  const from = toDateString(period.range.start), to = toDateString(period.range.end), count = dayCount(from, to)
  const days = count <= EACH_DAY_UP_TO ? Array.from({ length: count }, (_, i) => shiftDay(from, i)) : undefined
  const cells = new Map<string, [number, number, number, number]>()
  let known = 0
  const rows = new Map(days?.map((day, i) => [day, i]))
  for (const call of calls) {
    if (!call.cost || call.hour === null) continue
    let row = rows.get(call.day)
    if (row === undefined) rows.set(call.day, row = weekday(call.day))
    const id = `${row} ${call.hour}`, held = cells.get(id)
    if (held) { held[2] += call.cost; held[3] += call.estimated }
    else cells.set(id, [row, call.hour, call.cost, call.estimated])
    known += call.cost
  }
  const total = period.days.reduce((a, day) => a + day.cost, 0)
  return { from, to, ...(days ? { days } : {}), cells: [...cells.values()].sort((a, b) => a[0] - b[0] || a[1] - b[1]).map(([row, hour, cost, estimated]) => estimated ? [row, hour, round(cost), round(estimated)] : [row, hour, round(cost)]), missing: round(Math.max(0, total - known)) }
}

function stretchesOf(sessions: SessionSummary[], { start, end }: DateRange): number[] {
  const times = sessions.flatMap(session => session.turns)
    .filter(turn => !turn.assistantCalls.some(call => call.provider === AGGREGATE_ONLY_PROVIDER))
    .flatMap(turn => [turn.timestamp, ...turn.assistantCalls.map(call => call.timestamp)]).map(at => Date.parse(at)).filter(at => at > 0).sort((a, b) => a - b)
  const runs: Array<[number, number]> = []
  for (const at of times) {
    const last = runs.at(-1)
    if (last && at - last[1] <= PAUSE_MS) last[1] = at
    else runs.push([at, at])
  }
  // A prompt that ran past midnight brings its start along.
  return runs.filter(([from, to]) => to >= start.getTime() && from <= end.getTime())
    .flatMap(([from, to]) => [Math.max(from, start.getTime()), Math.min(to, end.getTime())]).map(at => Math.floor(at / 60_000))
}

/// What a call paid for the conversation it was sent, without what it wrote.
function readingCost(call: ParsedApiCall): number {
  const parts = partsOf(call), all = Object.values(parts).reduce((sum, part) => sum + part, 0)
  return all > 0 ? call.costUSD * (parts.input + parts.cacheRead + parts.cacheWrite) / all : 0
}

/// The middle reading cost of the first and of the last calls of the model it uses now. Helpers have a conversation of their own.
function callCost(session: SessionSummary): [number, number] | undefined {
  const calls = session.turns.flatMap(turn => turn.assistantCalls).filter(call => call.costUSD > 0), model = calls.at(-1)?.model
  const own = calls.filter(call => call.model === model)
  const middle = (some: ParsedApiCall[]): number => round(some.map(readingCost).sort((a, b) => a - b)[some.length >> 1]!)
  return own.length < 4 * FEW_CALLS ? undefined : [middle(own.slice(0, FEW_CALLS)), middle(own.slice(-FEW_CALLS))]
}

/// The model most of a session's cost went to. What Claude Code writes in place of an answer is none.
export function mainModel(session: SessionSummary | undefined, models: string[]): string | undefined {
  const real = (name: string): boolean => name !== '<synthetic>'
  return Object.entries(session?.modelBreakdown ?? {}).filter(([name]) => real(name)).sort(([, a], [, b]) => b.costUSD - a.costUSD)[0]?.[0] ?? models.find(real)
}

function sessionsOf(input: OverviewInput, one: boolean): OverviewBlock['sessions'] {
  const rows = [...input.sessions].sort((a, b) => b.cost - a.cost || b.startedAt.localeCompare(a.startedAt))
  const cost = rows.reduce((a, row) => a + row.cost, 0)
  let half = 0
  for (let sum = 0; half < rows.length && sum < cost / 2; half++) sum += rows[half]!.cost
  const tools: string[] = [], projects: string[] = [], models: string[] = [], folders: string[] = []
  const at = (names: string[], name: string | null | undefined): number => name == null ? -1 : names.includes(name) ? names.indexOf(name) : names.push(name) - 1
  const list = rows.slice(0, MAX_SESSIONS).map((row, i): OverviewSession => {
    const own = row.summary.sessions.find(session => session.sessionId === row.sessionId)
    const model = mainModel(own, row.models)
    const title = i < TITLED_SESSIONS ? sessionName(row.title, own) : undefined
    const packed: OverviewSession = [
      row.sessionId, at(tools, row.provider), at(projects, input.period.liveProject(row.summary)?.name), at(models, model),
      Math.floor((Date.parse(row.startedAt) || 0) / 60_000), round(row.cost), row.turns - (row.subagents ?? []).reduce((a, sub) => a + sub.turns, 0),
      row.isEstimated ? 1 : 0, at(folders, row.project),
    ]
    if (title) packed.push(title)
    return packed
  })
  const places = new Map([...list].reverse().map(([id], i) => [id, list.length - 1 - i]))
  const startedBy = rows.slice(0, MAX_SESSIONS).flatMap((row, i): Array<[number, number]> => { const by = places.get(row.startedBy ?? ''); return by === undefined || by === i ? [] : [[i, by]] })
  const course = one ? rows.slice(0, MAX_SESSIONS).map(row => {
    const [own, ...helpers] = [row, ...(row.subagents ?? []) as typeof rows].map(({ summary, sessionId }) => summary.sessions.find(session => session.sessionId === sessionId))
    const call = own && callCost(own)
    return { at: stretchesOf([own, ...helpers].filter(session => session !== undefined), input.period.range), ...(call ? { call } : {}) }
  }) : undefined
  return { ...(course ? { course } : {}), ...(startedBy.length ? { startedBy } : {}), count: rows.length, cost: round(cost), calls: rows.reduce((a, row) => a + row.calls, 0), half, helpers: rows.reduce((a, row) => a + (row.subagents?.length ?? 0), 0), tools, projects, models, folders, list }
}

/// The columns of a chart over a period: the hours of a single day, days, or weeks from Monday. A long period starts on `first`, where the data does.
export function columnsBetween(from: string, to: string, first: string): Pick<OverviewBlock, 'bucket' | 'buckets'> & { bucketOf: (day: string) => number } {
  const start = dayCount(from, to) > LONGEST_COMPARED && first > from ? first : from
  const count = dayCount(start, to)
  if (count === 1) return { bucket: 'hour', buckets: Array.from({ length: 24 }, (_, i) => i), bucketOf: () => 0 }
  if (count <= WEEKS_ABOVE_DAYS) return { bucket: 'day', buckets: Array.from({ length: count }, (_, i) => shiftDay(start, i)), bucketOf: day => Math.max(0, dayCount(start, day) - 1) }
  const monday = shiftDay(start, -weekday(start)), weekOf = (day: string): number => Math.floor((dayCount(monday, day) - 1) / 7)
  return { bucket: 'week', buckets: Array.from({ length: weekOf(to) + 1 }, (_, i) => shiftDay(monday, i * 7)), bucketOf: day => Math.max(0, weekOf(day)) }
}

export function buildOverviewBlock(input: OverviewInput): OverviewBlock {
  const { period, before } = input
  const from = toDateString(period.range.start), to = toDateString(period.range.end)
  // "Lifetime" starts in 1970; its chart starts where the data does.
  const first = period.days.find(day => day.date >= FIRST_POSSIBLE_DAY)?.date ?? shiftDay(to, 1 - EACH_DAY_UP_TO)
  const { bucket, buckets, bucketOf } = columnsBetween(from, to, first)
  const one = bucket === 'hour', week = bucket === 'week'
  const live = input.projectFilter ? aggregateProjectsIntoDays(period.projects) : []
  const everyCall = callsOf(period, input.breakdown?.accountOf), calls = callsWithin(everyCall, period, input)
  const splits = splitUp(period, calls, live, input, bucketOf, one ? 1 : buckets.length)
  const total = totals(period, live, everyCall, input)

  const part = (whole: OverviewPeriod, a: string, b: string): OverviewPeriod => {
    const inside = (day: string): boolean => day >= a && day <= b
    return { ...whole, range: rangeOfDays(a, b), days: whole.days.filter(day => inside(day.date)), sessions: undefined, listedSessions: undefined }
  }
  const held = (other: OverviewPeriod, field: 'before' | 'recent'): OverviewTotals => {
    const days = input.projectFilter ? aggregateProjectsIntoDays(other.projects).filter(day => other.days.some(own => own.date === day.date)) : []
    const theirCalls = other.projects === period.projects ? everyCall : callsOf(other, input.breakdown?.accountOf)
    const theirs = splitUp(other, callsWithin(theirCalls, other, input), days, input, () => 0, 1)
    for (const name of EVERY) splits[name].compare(theirs[name], field)
    return totals(other, days, theirCalls, input)
  }
  const traced = (part: OverviewPeriod): boolean => {
    const a = toDateString(part.range.start), b = toDateString(part.range.end)
    const lost = [...input.untraced].reduce((sum, [day, cost]) => day >= a && day <= b ? sum + cost : sum, 0)
    return lost <= Math.max(0.005, part.days.reduce((sum, day) => sum + day.cost, 0) / 100)
  }
  let earlier: OverviewTotals | null = null, recent: OverviewTotals | undefined
  if (before && input.firstDay && input.firstDay <= toDateString(before.range.start) && traced(before) && traced(period)) earlier = held(before, 'before')
  else if (dayCount(from, to) > LONGEST_COMPARED) {
    const half = Math.min(HALF_DAYS, Math.floor(dayCount(from, to) / 2)), mid = shiftDay(to, 1 - half), oldest = shiftDay(mid, -half)
    const first = part(period, oldest, shiftDay(mid, -1)), second = part(period, mid, to)
    if (input.firstDay && input.firstDay <= oldest && traced(first) && traced(second)) {
      earlier = held(first, 'before')
      recent = held(second, 'recent')
    }
  }
  const placeOf = (call: Call): number | null => one ? call.hour : bucketOf(call.day), guessed = new Map<number, number>()
  for (const call of calls) {
    if (!call.estimated) continue
    const ids = idsOf(call), at = placeOf(call)
    if (at !== null) guessed.set(at, (guessed.get(at) ?? 0) + call.estimated)
    for (const name of EVERY) { const row = splits[name].rows.get(ids[name]); if (row) row.estimated = (row.estimated ?? 0) + call.estimated }
  }
  if (earlier && input.firstUse) for (const name of ['model', 'project', 'tool', 'work'] as const) for (const [id, row] of splits[name].rows) {
    if (row.name !== null && row.cost > 0 && (input.firstUse[name].get(id) ?? '') >= (recent?.from ?? from)) row.isNew = true
  }
  const placed = one ? byHour(calls, splits) : null
  const tokens = !input.projectFilter
  const block: OverviewBlock = {
    bucket,
    buckets,
    firstDay: input.firstDay,
    total, before: earlier, ...(recent ? { recent } : {}),
    ...(placed && (total.cost - placed.cost > 1e-6 || total.tokens - placed.tokens >= 1) ? { unplaced: { cost: round(Math.max(0, total.cost - placed.cost)), tokens: Math.max(0, Math.round(total.tokens - placed.tokens)) } } : {}),
    ...(guessed.size ? { estimated: [...guessed].map(([bucket, cost]): [number, number] => [bucket, round(cost)]) } : {}),
    splits: { model: splits.model.out(true), project: splits.project.out(false), tool: splits.tool.out(tokens), work: splits.work.out(false), branch: splits.branch.out(true) },
    ...(week ? { months: monthsOf(period, calls) } : {}),
    models: perModel(period),
    flow: flowOf(calls, total.cost),
    hours: input.week ? hoursOf(input.week, callsWithin(callsOf(input.week), input.week, input)) : hoursOf(period, calls),
    sessions: sessionsOf(input, one),
  }
  return input.breakdown ? { ...block, breakdown: buildBreakdown(input, input.breakdown, calls, splits, total, placeOf) } : block
}

