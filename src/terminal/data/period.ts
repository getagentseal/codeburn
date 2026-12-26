/// One period as the screens show it, made from the payload every CodeBurn app reads.

import { isEstimatedCost } from '../../format.js'
import type { MenubarPayload } from '../../menubar-json.js'
import type { OverviewBlock, OverviewRow, OverviewSplit } from '../../overview-block.js'
import type { SessionRow } from '../../sessions-report.js'
import { dateOf, dayKey, dayMonth, MONTH_NAMES, weekday } from '../draw/numbers.js'
import { type BucketId, dayOf, type PeriodId, type SplitId } from '../state.js'

/// `input` is what was new, `read` came from the cache and `written` went into it.
export type TokenKinds = { input: number; output: number; read: number; written: number }
/// `kinds` is null where only the sum is known.
export type Tokens = { sum: number; kinds: TokenKinds | null }

/// A cost of null has no price. It is never shown as zero.
export type SplitRow = {
  /// Null is the part nobody recorded.
  name: string | null
  key: string | null
  project: string | null
  cost: number | null
  /// Null where nobody counted them.
  tokens: Tokens | null
  estimated: boolean
  /// Part of it ran on a model without a price.
  atLeast?: boolean
  /// Against the time before. Null when nothing can be compared.
  change: number | null
  isNew: boolean
  /// Cost per bar of the chart, for the names the payload keeps it for.
  trend: number[] | null
}

export type SessionView = {
  /// One session can have worked in two folders: each has a row, a cost and a `key` of its own.
  key: string
  id: string
  /// The project as the session report knows it.
  folder: string
  title: string | null
  tool: string
  toolKey: string
  project: string | null
  /// The one that cost the most, and all of them once the session report is read.
  model: string | null
  models: string[] | null
  /// What each of them had of the cost and of the tokens, once the session report is read.
  byModel: Record<string, { cost: number; tokens: number }> | null
  start: Date
  end: Date | null
  minutes: number | null
  cost: number | null
  /// Known once the session report is read.
  tokens: Tokens | null
  estimated: boolean
  atLeast?: boolean
  prompts: number
  cacheHit: number | null
  /// The id of the session whose shell command started it.
  startedBy: string | null
  /// Set by `foldRuns`: the sessions it started, the dearest first. Cost and tokens then hold them, and `itself` does not.
  runs?: SessionView[]
  itself?: SessionView
}

export type Bucket = { id: BucketId; cost: number; tokens: number }
export type Usage = { name: string; calls: number }

export type PeriodView = {
  id: PeriodId
  unit: OverviewBlock['bucket']
  /// Real dates of the first and last day.
  from: string
  to: string
  cost: number
  /// Some models have no price, or some files are not read yet.
  atLeast: boolean
  estimated: boolean
  calls: number
  sessions: number
  sessionsAtLeast: boolean
  tokens: TokenKinds
  /// Some tools say what they cost, but not how many tokens that was.
  tokensAtLeast: boolean
  /// What the cost is held against, and the words for it.
  change: { from: number; to: number; than: string; since: string } | null
  /// Some files are not read yet, or another CodeBurn is reading them.
  isPartial: boolean
  buckets: Bucket[]
  /// Cost that no hour is known for, so no bar has it.
  unplaced: number
  unplacedTokens: number
  rows: Record<SplitId, SplitRow[]>
  /// The 600 costliest of `sessionCount`, and all of them once the session report is read.
  sessionList: SessionView[]
  sessionCount: number
  unpriced: ReadonlySet<string>
  models: Map<string, { calls: number | null; cached: number | null; firstTime: number | null }>
  work: Map<string, { prompts: number; firstTime: number | null }>
  /// Every tool with files on this computer, used in this time or not.
  toolsFound: Array<{ key: string; name: string }>
  tools: Usage[]
  servers: Usage[]
  /// The skills and the helpers that were used, the dearest first.
  skills: Array<Usage & { cost: number }>
  accounts: Array<{ name: string; cost: number }>
  workflow: { corrections: number; correctionRate: number | null; firstEditMinutes: number | null; reworked: { file: string; edits: number } | null; priced: number | null }
}

const PERIOD_NAMES: Record<string, string> = { today: 'Today', week: '7 days', '30days': '30 days', month: 'This month', all: '6 months', lifetime: 'Lifetime', custom: 'Your dates' }

export function periodName(id: PeriodId, now: Date): string {
  const day = dayOf(id)
  if (day !== null) { const date = dateOf(day); return `${weekday(date)} ${dayMonth(date)}${date.getFullYear() === now.getFullYear() ? '' : ` ${date.getFullYear()}`}` }
  return id === 'month' ? MONTH_NAMES[now.getMonth()]! : PERIOD_NAMES[id]!
}

function comparison(id: PeriodId, block: OverviewBlock): PeriodView['change'] {
  if (!block.before) return null
  const before = block.before.cost
  if (block.recent) return { from: before, to: block.recent.cost, than: 'the 3 months before', since: 'in the last 3 months' }
  const days = Math.round((dateOf(block.total.to).getTime() - dateOf(block.total.from).getTime()) / 86_400_000) + 1
  // On the first of a month there is no month so far to hold against the last one, only a day.
  const since = dateOf(block.before.from), lastMonth = since.getDate() === 1 ? `${MONTH_NAMES[since.getMonth()]!} by now` : 'the day before'
  const than: Record<string, string> = {
    today: 'yesterday by now', week: 'the week before', '30days': 'the 30 days before', month: lastMonth,
    all: 'the time before', lifetime: 'the time before', custom: days === 1 ? 'the day before' : `the ${days} days before`,
  }
  return { from: before, to: block.total.cost, than: than[id] ?? 'the day before', since: '' }
}

export const sumOf = ({ input, output, read, written }: TokenKinds): number => input + output + read + written
const counted = (kinds: TokenKinds): Tokens => ({ sum: sumOf(kinds), kinds })
/// A cost without a single token means that nobody counted them.
const measured = (tokens: Tokens | null, cost: number | null): Tokens | null => tokens?.sum === 0 && cost !== 0 ? null : tokens
const sumOnly = (sum: number | undefined): Tokens | null => sum === undefined ? null : { sum, kinds: null }

function splitRows(block: OverviewBlock, split: OverviewSplit, isUnpriced: (row: OverviewRow) => boolean, kinds?: ReadonlyMap<string, TokenKinds>): SplitRow[] {
  const position = new Map(block.buckets.map((id, i) => [i, id]))
  const trends = new Map<number, number[]>()
  for (const [bucket, row, cost] of split.cells) {
    if (row < 0 || !position.has(bucket)) continue
    if (!trends.has(row)) trends.set(row, Array<number>(block.buckets.length).fill(0))
    trends.get(row)![bucket] = cost
  }
  const change = (row: OverviewRow): number | null => {
    if (!block.before || row.name === null) return null
    return (block.recent ? row.recent?.cost ?? 0 : row.cost) - (row.before?.cost ?? 0)
  }
  // Nothing spent and nothing measured is a name from the time before only.
  const used = (row: OverviewRow): boolean => row.cost > 0 || (row.tokens ?? 0) > 0 || (row.tokens === undefined && !row.before)
  const rows = split.rows.flatMap((row, i): SplitRow[] => used(row) ? [{
    name: row.name,
    key: row.key ?? row.name,
    project: row.project ?? null,
    cost: row.cost === 0 && isUnpriced(row) ? null : row.cost,
    tokens: measured(row.name !== null && kinds?.has(row.name) ? counted(kinds.get(row.name)!) : sumOnly(row.tokens), row.cost),
    estimated: isEstimatedCost(row.cost, row.estimated),
    change: change(row),
    isNew: row.isNew === true,
    trend: trends.get(i) ?? null,
  }] : [])
  if (split.others?.cost) rows.push({ name: `${split.others.count} more`, key: null, project: null, cost: split.others.cost, tokens: sumOnly(split.others.tokens), estimated: false, change: null, isNew: false, trend: null })
  return rows
}

function bucketsOf(block: OverviewBlock): Bucket[] {
  const buckets = block.buckets.map((id): Bucket => ({ id, cost: 0, tokens: 0 }))
  for (const [at, , cost, tokens] of block.splits.model.cells) {
    const bucket = buckets[at]
    if (bucket) { bucket.cost += cost; bucket.tokens += tokens }
  }
  return buckets
}

export type SessionDetailRow = Pick<SessionRow, 'sessionId' | 'project' | 'place' | 'provider' | 'models' | 'byModel' | 'title' | 'opening' | 'startedBy' | 'cost' | 'isEstimated' | 'turns' | 'subagents' | 'startedAt' | 'endedAt' | 'durationMs' | 'cacheHitPercent' | 'inputTokens' | 'outputTokens' | 'cacheReadTokens' | 'cacheWriteTokens'>

function sessionViews(block: OverviewBlock, unpriced: ReadonlySet<string>): SessionView[] {
  const { sessions } = block
  const toolNames = new Map(block.splits.tool.rows.map(row => [row.key ?? row.name, row.name])), starters = new Map(sessions.startedBy)
  return sessions.list.map(([id, tool, project, model, startMinute, cost, prompts, estimated, folder, title], i) => ({
    key: sessionKey(id, sessions.folders[folder]),
    id,
    folder: sessions.folders[folder] ?? '',
    title: title ?? null,
    tool: toolNames.get(sessions.tools[tool]!) ?? sessions.tools[tool]!,
    toolKey: sessions.tools[tool]!,
    project: sessions.projects[project] ?? null,
    model: sessions.models[model] ?? null,
    models: null,
    byModel: null,
    start: new Date(startMinute * 60_000),
    end: null,
    minutes: null,
    cost: cost === 0 && unpriced.has(sessions.models[model] ?? '') ? null : cost,
    tokens: null,
    estimated: estimated === 1,
    prompts,
    cacheHit: null,
    startedBy: sessions.list[starters.get(i) ?? -1]?.[0] ?? null,
  }))
}

/// Written as the model of an answer that is only an error message.
const FAILED_REQUEST = '<synthetic>'
const sessionKey = (id: string, folder = ''): string => `${id} ${folder}`

/// Adds what only the session report knows: the end, the length, every model and titles, and the sessions beyond the costliest 600.
export function withSessionDetails(period: PeriodView, details: SessionDetailRow[]): PeriodView {
  const known = new Map(details.map(row => [sessionKey(row.sessionId, row.project), row]))
  const listed = new Set(period.sessionList.map(session => session.key)), folders = new Map(period.sessionList.map(session => [session.folder, session.project]))
  // One that worked in two folders can be in the list under the one and here under the other. A copy is here under both.
  const elsewhere = new Map(period.sessionList.filter(session => !known.has(session.key)).map(session => [sessionKey(session.id, session.toolKey), session.key]))
  const isBeyond = (row: SessionDetailRow): boolean => {
    if (listed.has(sessionKey(row.sessionId, row.project))) return false
    const own = sessionKey(row.sessionId, row.provider), key = elsewhere.get(own)
    if (key === undefined) return true
    elsewhere.delete(own)
    known.set(key, row)
    return false
  }
  const beyond = details.filter(isBeyond).map((row): SessionView => ({
    key: sessionKey(row.sessionId, row.project), id: row.sessionId, folder: row.project, title: null,
    tool: period.rows.tool.find(tool => tool.key === row.provider)?.name ?? row.provider, toolKey: row.provider,
    project: folders.get(row.project) ?? period.rows.project.find(project => project.key === row.project)?.name ?? row.place?.name ?? row.project.split(/[\\/]/).filter(Boolean).at(-1) ?? null,
    model: row.models.find(model => model !== FAILED_REQUEST) ?? null, models: null, byModel: null, start: new Date(row.startedAt), end: null, minutes: null,
    cost: row.cost === 0 && row.models.some(model => period.unpriced.has(model)) ? null : row.cost, tokens: null, estimated: row.isEstimated,
    prompts: row.turns - (row.subagents ?? []).reduce((sum, helper) => sum + helper.turns, 0), cacheHit: null, startedBy: null,
  }))
  const sessionList = [...period.sessionList, ...beyond.filter(session => !Number.isNaN(session.start.getTime()))].map((session): SessionView => {
    const row = known.get(session.key)
    if (!row) return session
    const end = new Date(row.endedAt)
    return {
      ...session,
      models: row.models.filter(model => model !== FAILED_REQUEST),
      byModel: row.byModel ?? null,
      tokens: measured(counted(kindsOf(row)), session.cost),
      atLeast: session.cost !== null && row.models.some(model => period.unpriced.has(model)),
      title: (row.title || row.opening) ?? session.title,
      end: Number.isNaN(end.getTime()) ? null : end,
      minutes: Number.isFinite(row.durationMs) ? row.durationMs / 60_000 : null,
      cacheHit: row.cacheHitPercent === null ? null : row.cacheHitPercent / 100,
      startedBy: row.startedBy ?? null,
    }
  })
  return withMarks({ ...period, sessionList, rows: { ...period.rows, project: withSessionTokens(period.rows.project, sessionList) } })
}

const kindsOf = (row: SessionDetailRow): TokenKinds => ({ input: row.inputTokens, output: row.outputTokens, read: row.cacheReadTokens, written: row.cacheWriteTokens })

const NO_TOKENS: TokenKinds = { input: 0, output: 0, read: 0, written: 0 }
const addKinds = (all: TokenKinds[]): TokenKinds => all.reduce((sum, kinds) => ({ input: sum.input + kinds.input, output: sum.output + kinds.output, read: sum.read + kinds.read, written: sum.written + kinds.written }), NO_TOKENS)

/// Stored days keep the cost of a project without its tokens, so its sessions have to say them.
function withSessionTokens(rows: SplitRow[], sessions: SessionView[]): SplitRow[] {
  const sums = new Map<string | null, TokenKinds>()
  for (const { project, tokens } of sessions) if (tokens?.kinds) sums.set(project, addKinds([sums.get(project) ?? NO_TOKENS, tokens.kinds]))
  return rows.map(row => { const sum = row.name === null ? undefined : sums.get(row.name); return { ...row, tokens: sum ? counted(sum) : null } })
}

const LEAST_REST = 0.005

/// The rows of a split by tokens. What no row can claim is said as such: sessions whose files are gone, or beyond
/// those the payload lists. Rows with a cost alone come last. Null where nobody counts tokens at all.
export function rowsByTokens(period: PeriodView, split: SplitId): SplitRow[] | null {
  const rows = period.rows[split].filter(row => row.name !== null && row.tokens?.sum), total = sumOf(period.tokens)
  if (!rows.length) return null
  const rest = total - rows.reduce((sum, row) => sum + row.tokens!.sum, 0)
  rows.sort((a, b) => b.tokens!.sum - a.tokens!.sum)
  return [
    ...rows,
    ...rest > total * LEAST_REST ? [{ name: null, key: null, project: null, cost: null, tokens: sumOnly(rest), estimated: false, change: null, isNew: false, trend: null }] : [],
    ...period.rows[split].filter(row => row.key !== null && row.cost !== 0 && !row.tokens?.sum),
  ]
}

/// Marks each row a model without a price is missing from. Nobody can tell which kinds of work and branches those are, so all of them could be.
function withMarks(period: PeriodView): PeriodView {
  if (!period.unpriced.size) return period
  const short = (split: 'project' | 'tool'): Set<string | null> => new Set(period.sessionList.flatMap(session => session.atLeast || session.cost === null ? [session[split]] : []))
  const marked = (rows: SplitRow[], names?: Set<string | null>): SplitRow[] => rows.map(row => row.cost !== null && (!names || row.key === null || names.has(row.name)) ? { ...row, atLeast: true } : row)
  const { project, tool, work, branch } = period.rows
  return { ...period, rows: { ...period.rows, project: marked(project, short('project')), tool: marked(tool, short('tool')), work: marked(work), branch: marked(branch) } }
}

/// The payload has no row for a project whose every model lacks a price. Its sessions still name it. One that has a
/// priced session as well is among those the payload adds up as "more".
function withUnpricedProjects(rows: SplitRow[], sessions: SessionView[]): SplitRow[] {
  const known = new Set([...rows.map(row => row.name), ...sessions.flatMap(({ cost, project }) => cost === null ? [] : [project])]), missing = new Set(sessions.flatMap(({ cost, project }) => cost === null && project !== null && !known.has(project) ? [project] : []))
  if (!missing.size) return rows
  return [...rows.filter(row => row.name !== null || row.cost), ...[...missing].map((name): SplitRow => ({ name, key: name, project: null, cost: null, tokens: null, estimated: false, change: null, isNew: false, trend: null }))]
}

/// Fewer edits say nothing about how often a model is right at once.
const FEWEST_EDITS = 5
const share = (part: number, whole: number): number | null => whole > 0 ? part / whole : null

export function periodView(id: PeriodId, payload: MenubarPayload): PeriodView | null {
  const { overview: block, current } = payload
  if (!block) return null
  const missingPrice = (current.unpricedModels ?? []).filter(model => model.tokens > 0)
  const unpriced = new Set(missingPrice.map(model => model.model)), partial = payload.hydration?.complete === false && !payload.hydration.wholePeriod
  const perModel = new Map(current.topModels.map(model => {
    const input = model.inputTokens, read = model.cacheReadTokens, written = model.cacheWriteTokens ?? 0
    return [model.name, { calls: model.calls as number | null, cached: input === undefined || read === undefined ? null : share(read, input + read + written), firstTime: null as number | null }]
  }))
  const kinds = new Map(current.topModels.flatMap(({ name, inputTokens: input, outputTokens: output, cacheReadTokens: read, cacheWriteTokens: written }): Array<[string, TokenKinds]> => input === undefined || output === undefined || read === undefined || written === undefined ? [] : [[name, { input, output, read, written }]]))
  for (const model of block.models) {
    const known = perModel.get(model.name) ?? { calls: null, cached: null, firstTime: null }
    perModel.set(model.name, { ...known, firstTime: model.editTurns < FEWEST_EDITS ? null : share(model.oneShotTurns, model.editTurns) })
  }
  const reworked = current.topReworkedFiles?.[0], sessionList = sessionViews(block, unpriced)
  const rows = (split: SplitId): SplitRow[] => splitRows(block, block.splits[split], split === 'model' ? row => row.name !== null && unpriced.has(row.name) : () => missingPrice.length > 0, split === 'model' ? kinds : undefined), model = rows('model')
  return withMarks({
    id,
    unit: block.bucket,
    from: typeof block.buckets[0] === 'string' ? block.buckets[0] : block.total.from,
    to: block.total.to,
    cost: block.total.cost,
    atLeast: missingPrice.length > 0 || partial,
    estimated: isEstimatedCost(block.total.cost, current.estimatedCostUSD),
    calls: block.total.calls,
    // The total counts every helper a session started as one more. Expired sessions are only in the total.
    sessions: Math.max(block.sessions.count, current.sessions - block.sessions.helpers),
    // The days that are kept can't say whether the logs of all their sessions are still there. The calls can.
    sessionsAtLeast: partial || (current.sessionCountBasis === 'partial' && block.sessions.calls < block.total.calls),
    tokensAtLeast: partial || model.some(row => row.name !== null && !row.tokens),
    tokens: { input: block.total.inputTokens, output: block.total.outputTokens, read: block.total.cacheReadTokens, written: block.total.cacheWriteTokens },
    change: partial ? null : comparison(id, block),
    isPartial: partial,
    buckets: bucketsOf(block),
    unplaced: block.unplaced?.cost ?? 0,
    unplacedTokens: block.unplaced?.tokens ?? 0,
    rows: { model, project: withUnpricedProjects(rows('project'), sessionList), tool: rows('tool'), work: rows('work'), branch: rows('branch') },
    sessionList,
    sessionCount: block.sessions.count,
    unpriced,
    models: perModel,
    work: new Map(current.topActivities.map(activity => [activity.name, { prompts: activity.turns, firstTime: activity.oneShotRate }])),
    toolsFound: current.providerDetails.map(({ id, label }) => ({ key: id, name: label })),
    tools: current.tools,
    servers: current.mcpServers,
    skills: [...current.skills.map(({ name, turns, cost }) => ({ name, calls: turns, cost })), ...current.subagents.map(({ name, calls, cost }) => ({ name, calls, cost }))].sort((a, b) => b.cost - a.cost || b.calls - a.calls),
    accounts: (current.identities ?? []).map(account => ({ name: account.label, cost: account.cost })),
    workflow: {
      corrections: current.workflow.corrections,
      correctionRate: current.workflow.correctionRate,
      firstEditMinutes: current.workflow.medianTimeToFirstEditMs === null ? null : current.workflow.medianTimeToFirstEditMs / 60_000,
      reworked: reworked ? { file: reworked.path, edits: reworked.edits } : null,
      priced: current.pricingCoverage ?? null,
    },
  })
}

/// A session with those it started. What they cost is part of it then.
function withRuns(session: SessionView, started: SessionView[]): SessionView {
  if (!started.length) return session
  const runs = [...started].sort((a, b) => (b.cost ?? -1) - (a.cost ?? -1)), all = [session, ...runs], priced = all.filter(({ cost }) => cost !== null), counts = all.flatMap(({ tokens }) => tokens ?? [])
  const cost = priced.length ? priced.reduce((sum, row) => sum + row.cost!, 0) : null
  return {
    ...session, runs, itself: session, cost,
    estimated: isEstimatedCost(cost ?? 0, priced.reduce((sum, row) => sum + (row.estimated ? row.cost! : 0), 0)),
    atLeast: cost !== null && all.some(row => row.atLeast || row.cost === null),
    tokens: counts.length ? { sum: counts.reduce((sum, tokens) => sum + tokens.sum, 0), kinds: counts.every(({ kinds }) => kinds) ? addKinds(counts.map(({ kinds }) => kinds!)) : null } : null,
  }
}

/// Each session once: those another one of `sessions` started are part of that one.
export function foldRuns(sessions: SessionView[]): SessionView[] {
  const byId = new Map([...sessions].reverse().map(session => [session.id, session])), runs = new Map<SessionView, SessionView[]>()
  const tops = sessions.filter(session => {
    const by = session.startedBy === null ? undefined : byId.get(session.startedBy)
    if (!by || by === session) return true
    runs.set(by, [...runs.get(by) ?? [], session])
    return false
  })
  return tops.map(session => withRuns(session, runs.get(session) ?? []))
}

/// The sessions whose cost is not known, or only a part of it.
export const unpricedSessions = ({ sessionList }: PeriodView): SessionView[] => sessionList.filter(session => session.cost === null || session.atLeast)

/// Whether a session was at work in one bar of the chart: an hour of `day`, or a whole day.
export function inBucket(session: SessionView, bucket: BucketId, day: string): boolean {
  const end = session.end ?? session.start
  if (typeof bucket === 'string') return dayKey(session.start) <= bucket && dayKey(end) >= bucket
  // From one full hour to the next: when the clocks go back, that is two hours.
  const from = dateOf(day), to = dateOf(day)
  from.setHours(bucket)
  to.setHours(bucket + 1)
  return session.start < to && end >= from
}
