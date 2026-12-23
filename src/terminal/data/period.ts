/// One period as the screens show it, made from the payload every CodeBurn app reads.

import { isEstimatedCost } from '../../format.js'
import type { MenubarPayload } from '../../menubar-json.js'
import type { OverviewBlock, OverviewRow, OverviewSplit } from '../../overview-block.js'
import type { SessionRow } from '../../sessions-report.js'
import { dateOf, dayKey, MONTH_NAMES } from '../draw/numbers.js'
import { type BucketId, type PeriodId, type SplitId, SPLITS } from '../state.js'

/// A cost of null has no price. It is never shown as zero.
export type SplitRow = {
  /// Null is the part nobody recorded.
  name: string | null
  key: string | null
  project: string | null
  cost: number | null
  estimated: boolean
  /// Against the time before. Null when nothing can be compared.
  change: number | null
  isNew: boolean
  /// Cost per bar of the chart, for the names the payload keeps it for.
  trend: number[] | null
}

export type SessionView = {
  id: string
  title: string | null
  tool: string
  toolKey: string
  project: string | null
  model: string | null
  start: Date
  end: Date | null
  minutes: number | null
  cost: number | null
  estimated: boolean
  prompts: number
  cacheHit: number | null
}

export type Bucket = { id: BucketId; cost: number }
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
  tokens: { input: number; output: number; read: number; written: number }
  /// What the cost is held against, and the words for it.
  change: { from: number; to: number; than: string; since: string } | null
  /// Some files are not read yet, or another CodeBurn is reading them.
  isPartial: boolean
  buckets: Bucket[]
  rows: Record<SplitId, SplitRow[]>
  /// Costliest first. The payload keeps the 600 costliest of `sessionCount`.
  sessionList: SessionView[]
  sessionCount: number
  models: Map<string, { calls: number | null; cached: number | null; firstTime: number | null }>
  work: Map<string, { prompts: number; firstTime: number | null }>
  tools: Usage[]
  servers: Usage[]
  skills: Usage[]
  helpers: Array<{ name: string; cost: number }>
  accounts: Array<{ name: string; cost: number }>
  workflow: { corrections: number; correctionRate: number | null; firstEditMinutes: number | null; reworked: { file: string; edits: number } | null; priced: number | null }
}

export const PERIOD_NAMES: Record<PeriodId, string> = { today: 'Today', week: '7 days', '30days': '30 days', month: 'This month', all: '6 months', lifetime: 'Lifetime', custom: 'Your dates' }

export function periodName(id: PeriodId, now: Date): string {
  return id === 'month' ? MONTH_NAMES[now.getMonth()]! : PERIOD_NAMES[id]
}

function comparison(id: PeriodId, block: OverviewBlock): PeriodView['change'] {
  if (!block.before) return null
  const before = block.before.cost
  if (block.recent) return { from: before, to: block.recent.cost, than: 'the 3 months before', since: 'in the last 3 months' }
  const days = Math.round((dateOf(block.total.to).getTime() - dateOf(block.total.from).getTime()) / 86_400_000) + 1
  const lastMonth = MONTH_NAMES[dateOf(block.before.from).getMonth()]!
  const than: Record<PeriodId, string> = {
    today: 'yesterday by now', week: 'the week before', '30days': 'the 30 days before', month: `${lastMonth} by now`,
    all: 'the time before', lifetime: 'the time before', custom: days === 1 ? 'the day before' : `the ${days} days before`,
  }
  return { from: before, to: block.total.cost, than: than[id], since: '' }
}

function splitRows(block: OverviewBlock, split: OverviewSplit, isUnpriced: (row: OverviewRow) => boolean): SplitRow[] {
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
    estimated: isEstimatedCost(row.cost, row.estimated),
    change: change(row),
    isNew: row.isNew === true,
    trend: trends.get(i) ?? null,
  }] : [])
  if (split.others?.cost) rows.push({ name: `${split.others.count} more`, key: null, project: null, cost: split.others.cost, estimated: false, change: null, isNew: false, trend: null })
  return rows
}

function bucketsOf(block: OverviewBlock): Bucket[] {
  const sums = Array<number>(block.buckets.length).fill(0)
  for (const [bucket, , cost] of block.splits.model.cells) sums[bucket] = (sums[bucket] ?? 0) + cost
  return block.buckets.map((id, i) => ({ id, cost: sums[i]! }))
}

export type SessionDetailRow = Pick<SessionRow, 'sessionId' | 'title' | 'endedAt' | 'durationMs' | 'cacheHitPercent'>

function sessionViews(block: OverviewBlock, unpriced: ReadonlySet<string>): SessionView[] {
  const { sessions } = block
  const toolNames = new Map(block.splits.tool.rows.map(row => [row.key ?? row.name, row.name]))
  return sessions.list.map(([id, tool, project, model, startMinute, cost, prompts, estimated, , title]) => ({
    id,
    title: title ?? null,
    tool: toolNames.get(sessions.tools[tool]!) ?? sessions.tools[tool]!,
    toolKey: sessions.tools[tool]!,
    project: sessions.projects[project] ?? null,
    model: sessions.models[model] ?? null,
    start: new Date(startMinute * 60_000),
    end: null,
    minutes: null,
    cost: cost === 0 && unpriced.has(sessions.models[model] ?? '') ? null : cost,
    estimated: estimated === 1,
    prompts,
    cacheHit: null,
  }))
}

/// Adds what only the session report knows: the end, the length, and titles beyond the costliest sessions.
export function withSessionDetails(period: PeriodView, details: SessionDetailRow[]): PeriodView {
  const known = new Map(details.map(row => [row.sessionId, row]))
  return {
    ...period,
    sessionList: period.sessionList.map(session => {
      const row = known.get(session.id)
      if (!row) return session
      const end = new Date(row.endedAt)
      return {
        ...session,
        title: session.title ?? (row.title || null),
        end: Number.isNaN(end.getTime()) ? null : end,
        minutes: Number.isFinite(row.durationMs) ? row.durationMs / 60_000 : null,
        cacheHit: row.cacheHitPercent === null ? null : row.cacheHitPercent / 100,
      }
    }),
  }
}

const share = (part: number, whole: number): number | null => whole > 0 ? part / whole : null

export function periodView(id: PeriodId, payload: MenubarPayload): PeriodView | null {
  const { overview: block, current } = payload
  if (!block) return null
  const missingPrice = (current.unpricedModels ?? []).filter(model => model.tokens > 0)
  const unpriced = new Set(missingPrice.map(model => model.model)), partial = payload.hydration?.complete === false
  const perModel = new Map(current.topModels.map(model => {
    const input = model.inputTokens, read = model.cacheReadTokens, written = model.cacheWriteTokens ?? 0
    return [model.name, { calls: model.calls as number | null, cached: input === undefined || read === undefined ? null : share(read, input + read + written), firstTime: null as number | null }]
  }))
  for (const model of block.models) {
    const known = perModel.get(model.name) ?? { calls: null, cached: null, firstTime: null }
    perModel.set(model.name, { ...known, firstTime: share(model.oneShotTurns, model.editTurns) })
  }
  const reworked = current.topReworkedFiles?.[0]
  return {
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
    sessionsAtLeast: current.sessionCountBasis === 'partial' || partial,
    tokens: { input: block.total.inputTokens, output: block.total.outputTokens, read: block.total.cacheReadTokens, written: block.total.cacheWriteTokens },
    change: partial ? null : comparison(id, block),
    isPartial: partial,
    buckets: bucketsOf(block),
    rows: Object.fromEntries(SPLITS.map(split => [split, splitRows(block, block.splits[split], split === 'model' ? row => row.name !== null && unpriced.has(row.name) : () => missingPrice.length > 0)])) as Record<SplitId, SplitRow[]>,
    sessionList: sessionViews(block, unpriced),
    sessionCount: block.sessions.count,
    models: perModel,
    work: new Map(current.topActivities.map(activity => [activity.name, { prompts: activity.turns, firstTime: activity.oneShotRate }])),
    tools: current.tools,
    servers: current.mcpServers,
    skills: [...current.skills.map(skill => ({ name: skill.name, calls: skill.turns })), ...current.subagents].sort((a, b) => b.calls - a.calls),
    helpers: current.subagents,
    accounts: (current.identities ?? []).map(account => ({ name: account.label, cost: account.cost })),
    workflow: {
      corrections: current.workflow.corrections,
      correctionRate: current.workflow.correctionRate,
      firstEditMinutes: current.workflow.medianTimeToFirstEditMs === null ? null : current.workflow.medianTimeToFirstEditMs / 60_000,
      reworked: reworked ? { file: reworked.path, edits: reworked.edits } : null,
      priced: current.pricingCoverage ?? null,
    },
  }
}

/// Whether a session was at work in one bar of the chart: an hour of `day`, or a whole day.
export function inBucket(session: SessionView, bucket: BucketId, day: string): boolean {
  const end = session.end ?? session.start
  if (typeof bucket === 'string') return dayKey(session.start) <= bucket && dayKey(end) >= bucket
  const from = dateOf(day)
  from.setHours(bucket, 0, 0, 0)
  return session.start.getTime() < from.getTime() + 3_600_000 && end.getTime() >= from.getTime()
}
