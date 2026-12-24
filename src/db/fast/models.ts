// The Models rows read from the stored sums, equal to what aggregateModels makes of the same sessions.
// Undefined always means: use the existing reader.
import type { DatabaseSync } from 'node:sqlite'
import { BILLING_FILTER_VALUES, ROUTE_FILTER_VALUES } from '../../billing-filter.js'
import { dayRangeForDate } from '../../cli-date.js'
import { billableOutputTokens, callBillingMode, effectiveRouteId } from '../../models.js'
import type { AggregateOptions, ModelReportRow } from '../../models-report.js'
import { AGGREGATE_ONLY_PROVIDERS, excludesAggregateOnlyProviders } from '../../parser.js'
import { getProvider } from '../../providers/index.js'
import { readersOf, toolOf } from '../../tools.js'
import type { DateRange, TaskCategory } from '../../types.js'
import { dayKey } from '../reader/range.js'
import { folderKey, readMerged, settleCosts, type Folders, type Merged } from './merged.js'

export type FastRequest = {
  range: DateRange
  provider?: string
  /** Chosen days, YYYY-MM-DD. The range then runs from the first to the last of them. */
  days?: Iterable<string>
  project?: readonly string[]
  exclude?: readonly string[]
  route?: string
  billing?: string
  /** A folder or its repository is another one than the database knows, so nothing is put in the order of the folders. */
  moved?: boolean
}

/** The columns a report row can be keyed on, in day_totals and session_day alike. '' = none. */
export type Slot = { provider_id: number; model_id: number; route: string; category: string; agent: string; billing: string }

type Label = {
  provider_id: number; model_id: number; route: string; route_id: string | null; fold_key: string
  report_name: string; plain_name: string; row_key: string; peak_kind: ModelReportRow['peakKind'] | null; rates_json: string | null
}

export type Scope = {
  db: DatabaseSync
  range: DateRange
  from: number
  to: number
  days?: Set<number>
  args: Record<string, string | number>
  tools: Map<number, string>
  models: Map<number, string>
  /** The WHERE part for the days and the tool. A statement that uses it binds args. */
  within: (table: string) => string
  /** Whether a tool is one of the asked ones. */
  asks: (tool: number) => boolean
  /** False for calls that --route or --billing leaves out. */
  keep: (slot: Slot) => boolean
  routed: boolean
  moved: boolean
  folders?: Folders | null
}

export const all = <Row>(q: Scope, sql: string, args: Record<string, string | number> = {}) =>
  q.db.prepare(sql).all({ ...q.args, ...args }) as unknown as Row[]

/** The old reports add call by call, the store by day. Two sums this close may rank either way. */
export const close = (a: number, b: number) =>
  (a !== 0 || b !== 0) && Math.abs(a - b) <= 1e-9 * Math.max(Math.abs(a), Math.abs(b))

/** A value this near to the middle between two shown ones can be rounded either way. */
export const onTheEdge = (value: number, digits: number) => close(value * 10 ** digits, Math.floor(value * 10 ** digits) + 0.5)

/** --to without --from starts in the middle of a day. */
export const wholeDays = ({ start, end }: DateRange) => +dayRangeForDate(start).start === +start && +dayRangeForDate(end).end === +end

export function openScope(db: DatabaseSync, request: FastRequest): Scope | undefined {
  const { range, route, billing } = request
  const provider = request.provider ?? 'all'
  if (request.project?.length || request.exclude?.length) return undefined
  if (route && !ROUTE_FILTER_VALUES.includes(route)) return undefined
  if (billing && !BILLING_FILTER_VALUES.includes(billing)) return undefined
  if (!wholeDays(range)) return undefined
  const from = dayKey(range.start)
  const to = dayKey(range.end)

  const args: Scope['args'] = {}
  let span: (table: string) => string
  let days: Set<number> | undefined
  if (request.days) {
    days = new Set([...request.days].map(day => /^\d{4}-\d{2}-\d{2}$/.test(day) ? Number(day.replaceAll('-', '')) : NaN))
    if (!days.size || ![...days].every(day => day >= from && day <= to)) return undefined
    args.$days = JSON.stringify([...days])
    span = table => `${table}.day IN (SELECT value FROM json_each($days))`
  } else {
    args.$from = from
    args.$to = to
    span = table => `${table}.day BETWEEN $from AND $to`
  }

  const tools = new Map((db.prepare('SELECT id, name FROM providers').all() as Array<{ id: number; name: string }>).map(t => [t.id, t.name]))
  let tool = (_table: string) => ''
  let asks = (_tool: number) => true
  if (provider !== 'all') {
    const ids = [...tools].filter(([, name]) => readersOf(provider).includes(name)).map(([id]) => id)
    if (!ids.length) return undefined
    args.$tool = ids.length > 1 ? JSON.stringify(ids) : ids[0]!
    asks = id => ids.includes(id)
    tool = table => ` AND ${table}.provider_id ${ids.length > 1 ? 'IN (SELECT value FROM json_each($tool))' : '= $tool'}`
  } else if (excludesAggregateOnlyProviders(provider)) {
    const hidden = [...tools].filter(([, name]) => AGGREGATE_ONLY_PROVIDERS.has(name)).map(([id]) => id)
    if (hidden.length) {
      args.$hidden = JSON.stringify(hidden)
      asks = id => !hidden.includes(id)
      tool = table => ` AND ${table}.provider_id NOT IN (SELECT value FROM json_each($hidden))`
    }
  }

  const models = new Map((db.prepare('SELECT id, name FROM models').all() as Array<{ id: number; name: string }>).map(m => [m.id, m.name]))
  const routed = !!(route || billing)
  const keep = (slot: Slot) => {
    if (!routed) return true
    const call = { model: models.get(slot.model_id)!, route: slot.route || null, billing: slot.billing || null }
    if (route) {
      const door = effectiveRouteId(call.model, call.route)
      if (route === 'direct' ? door !== null : door !== route) return false
    }
    return !billing || callBillingMode(call) === billing
  }
  return { db, range, from, to, days, args, tools, models, within: table => span(table) + tool(table), asks, keep, routed, moved: !!request.moved }
}

export function readLabels(q: Scope): (slot: Pick<Slot, 'provider_id' | 'model_id' | 'route'>) => Label | undefined {
  const rows = q.db.prepare(`SELECT provider_id, model_id, route, route_id, fold_key, report_name, plain_name, row_key, peak_kind, rates_json
    FROM model_labels`).all() as unknown as Label[]
  const labels = new Map(rows.map(l => [`${l.provider_id} ${l.model_id} ${l.route}`, l]))
  return slot => labels.get(`${slot.provider_id} ${slot.model_id} ${slot.route}`)
}

// ---- Rows of equal cost keep the order in which the old reports first meet them: folders by cost, then the
// logs of a folder, then turns, then calls.

/** A log that does not say where it worked goes to the folder of another log of its directory, if one of those is in the range. Without another one it stays
 * where it is. No log of Claude Desktop says where it worked, and their directories have names of their own. */
function lostMove(q: Scope): boolean {
  const lost = new Set((q.db.prepare(`SELECT DISTINCT r.own_key key FROM session_records r WHERE r.own_key >= 'slug:' AND r.own_key < 'slug;'
    AND EXISTS (SELECT 1 FROM session_day x WHERE x.session_id = r.session_id AND x.record = r.record AND x.day BETWEEN ? AND ?)`).all(q.from, q.to) as Array<{ key: string }>).map(({ key }) => key.slice('slug:'.length)))
  if (!lost.size) return false
  const files = new Map((q.db.prepare("SELECT f.id, f.path, f.kind FROM providers p CROSS JOIN sources f ON f.provider_id = p.id WHERE p.name = 'claude'").all() as Array<{ id: number; path: string; kind: string | null }>).map(file => [file.id, file]))
  const beside = ({ path }: { path: string }) => path.split(/[/\\]/).some(part => lost.has(part))
  const unread = new Set([...files.values()].filter(({ kind }) => !kind?.startsWith('claude-desktop')))
  for (const { id, key } of q.db.prepare(`SELECT s.source_id id, r.own_key key FROM providers p CROSS JOIN sessions s ON s.provider_id = p.id CROSS JOIN session_records r ON r.session_id = s.id
    WHERE p.name = 'claude'`).all() as Array<{ id: number | null; key: string | null }>) {
    const file = files.get(id!)
    if (file) unread.delete(file)
    if (key?.startsWith('slug:') || file?.kind === 'claude-desktop-ledger') continue
    if (!file || file.kind === 'claude-desktop' || beside(file)) return true
  }
  // One without work, or not read yet.
  return [...unread].some(beside)
}

/** A subfolder a log worked in belongs to its outer folder only in ranges where that log also worked in the outer one.
 *  The store keeps the folder of the whole log, so a range that cuts such a log cannot be ordered from it. */
export function foldersMove(q: Scope): boolean {
  if (lostMove(q)) return true
  const parts = q.db.prepare(`SELECT sl.session_id session, sl.record, sl.project_id project, sl.folder_key folder
    FROM providers p JOIN sessions s ON s.provider_id = p.id JOIN session_slices sl ON sl.session_id = s.id
    WHERE p.name = 'claude' AND sl.own = 0
      AND EXISTS (SELECT 1 FROM session_day x WHERE x.session_id = sl.session_id AND x.day BETWEEN $from AND $to
        AND x.record = sl.record AND +x.project_id = sl.project_id)
      AND EXISTS (SELECT 1 FROM session_day x WHERE x.session_id = sl.session_id AND x.day NOT BETWEEN $from AND $to)`)
    .all({ $from: q.from, $to: q.to })
  const workedInFolder = q.db.prepare(`SELECT 1 FROM calls d CROSS JOIN turns t ON t.id = d.turn_id CROSS JOIN calls c ON c.turn_id = t.id CROSS JOIN cwd_folders f ON f.cwd = c.cwd
    WHERE d.session_id = ? AND d.ts BETWEEN ? AND ? AND t.record = ? AND t.project_id = ? AND f.folder_key = ? LIMIT 1`)
  return parts.some(p => !workedInFolder.get(p.session!, +q.range.start, +q.range.end, p.record!, p.project!, p.folder!))
}

/** Puts rows into the order of the folder that meets them first. inFolder settles rows that share that folder. `folders`: the keys of the folders of a row. */
export function byFolder<T>(q: Scope, rows: Array<{ row: T; folders: Set<string> }>, inFolder: (folder: Merged, rows: T[]) => T[] | undefined): T[] | undefined {
  if (rows.length < 2) return rows.map(r => r.row)
  const known = q.folders ??= readMerged(q) ?? null
  if (!known) return undefined
  const waiting = new Map(rows.map(r => [r.row, new Set([...r.folders].map(key => known.of(key)))]))
  const folders = [...new Set([...waiting.values()].flatMap(set => [...set]))]
  if (folders.includes(undefined)) return undefined
  const ranked = (folders as Merged[]).sort((a, b) => b.cost - a.cost || a.at - b.at)
  const out: T[] = []
  const metIn = (level: Merged[]) => [...waiting].filter(([, set]) => level.some(folder => set.has(folder))).map(([row]) => row)
  for (let i = 0; i < ranked.length && waiting.size;) {
    let end = i + 1
    while (end < ranked.length && (ranked[end]!.cost === ranked[i]!.cost || close(ranked[end]!.cost, ranked[end - 1]!.cost))) end++
    const level = ranked.slice(i, end)
    const placed = level.length > 1 && metIn(level).length > 1 ? settleCosts(q, level) : level
    if (!placed) return undefined
    for (const folder of placed) {
      const met = metIn([folder])
      const order = met.length > 1 ? inFolder(folder, met) : met
      if (!order) return undefined
      for (const row of order) waiting.delete(row)
      out.push(...order)
    }
    i = end
  }
  return waiting.size ? undefined : out
}

export type Part = { models: number[]; has: (slot: Slot) => boolean }

export function inWalkOrder<T extends Part>(q: Scope, parts: T[]): T[] | undefined {
  if (parts.length < 2) return parts
  const models = JSON.stringify([...new Set(parts.flatMap(p => p.models))])
  const slots = all<Slot & { project_id: number }>(q, `SELECT DISTINCT d.project_id, d.provider_id, d.model_id, d.route, d.category, d.agent, d.billing
    FROM day_totals d WHERE ${q.within('d')} AND d.model_id IN (SELECT value FROM json_each($models))`, { $models: models }).filter(q.keep)
  const rows = parts.map(row => ({ row, folders: new Set(slots.filter(row.has).map(folderKey)) }))
  return byFolder(q, rows, ({ pieces, places }, tied) => {
    const logs = all<Slot & { folder: number; log: number; session_id: number; turn: number }>(q, `SELECT r.project_position folder, r.position log, x.session_id,
        x.provider_id, x.model_id, x.route, x.category, coalesce(sr.agent_type, '') agent, x.billing, min(x.first_ordinal) turn
      FROM session_day x LEFT JOIN session_records sr ON sr.session_id = x.session_id AND sr.record = x.record
      JOIN report_slices r ON r.session_id = x.session_id AND x.first_ordinal BETWEEN r.first_ordinal AND r.first_ordinal + r.turn_count - 1
      WHERE x.project_id IN (SELECT value FROM json_each($folders)) AND x.model_id IN (SELECT value FROM json_each($models)) AND ${q.within('x')}
      GROUP BY 1, 2, 3, 4, 5, 6, 7, 8, 9`, { $folders: JSON.stringify(pieces.map(({ project }) => project)), $models: models }).filter(log => places.has(log.folder) && q.keep(log))
      .sort((a, b) => places.get(a.folder)! - places.get(b.folder)! || a.log - b.log || a.turn - b.turn)
    const met = tied.map(row => ({ row, first: logs.find(row.has), call: 0 }))
    if (met.some(p => !p.first)) return undefined
    const turns = new Map<string, typeof met>()
    for (const place of met) {
      const key = `${place.first!.session_id} ${place.first!.turn}`
      turns.set(key, [...(turns.get(key) ?? []), place])
    }
    for (const level of turns.values()) {
      if (level.length < 2) continue
      const first = level[0]!.first!
      const calls = all<Pick<Slot, 'model_id' | 'route' | 'billing'>>(q, `SELECT c.model_id, coalesce(c.route, '') route, coalesce(c.billing, '') billing
        FROM turns t JOIN calls c ON c.turn_id = t.id WHERE t.session_id = $session AND t.ordinal = $turn AND c.counted = 1 AND ${q.within('c')} ORDER BY c.id`,
        { $session: first.session_id, $turn: first.turn })
      for (const place of level) {
        place.call = calls.findIndex(call => q.keep({ ...place.first!, ...call }) && place.row.has({ ...place.first!, ...call }))
      }
    }
    return met.sort((a, b) => places.get(a.first!.folder)! - places.get(b.first!.folder)! || a.first!.log - b.first!.log || a.first!.turn - b.first!.turn || a.call - b.call).map(p => p.row)
  })
}

export async function toolNames(q: Scope, ids: Iterable<number>): Promise<Map<number, string>> {
  const names = new Map<number, string>()
  for (const id of new Set(ids)) names.set(id, (await getProvider(q.tools.get(id)!))?.displayName ?? q.tools.get(id)!)
  return names
}

// ---- Models

type Sums = {
  input: number; output: number; reasoning: number; cacheWrite: number; cacheRead: number; calls: number
  cost: number; list: number; estimated: number; savings: number
  peakCost: number; offPeakCost: number; peakCalls: number; offPeakCalls: number
}
type DayRow = Slot & Sums & { credits: number | null; unrated: number; baseline: number | null; otherBaseline: number | null }
type Bucket = Part & Slot & Sums & { label: Label; credits: number | null; unrated: boolean; baseline: number | null }

const byText = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0
const SUMS = ['input', 'output', 'reasoning', 'cacheWrite', 'cacheRead', 'calls', 'cost', 'list', 'estimated', 'savings', 'peakCost', 'offPeakCost', 'peakCalls', 'offPeakCalls'] as const

/** Highest first. Undefined when two different sums are too close to rank. */
function ranked<T>(rows: T[], compare: (a: T, b: T) => number, unsure: (a: T, b: T) => boolean): T[] | undefined {
  rows.sort(compare)
  return rows.some((row, i) => i > 0 && unsure(rows[i - 1]!, row)) ? undefined : rows
}

export async function fastModels(db: DatabaseSync, request: FastRequest & AggregateOptions): Promise<ModelReportRow[] | undefined> {
  const { byTask, byAgent, taskFilter, minCost, topN } = request
  if (byTask && byAgent) return undefined
  const q = openScope(db, request)
  if (!q) return undefined
  const labelOf = readLabels(q)

  const buckets = new Map<string, Bucket>()
  const categoryCost = new Map<string, Map<TaskCategory, number>>()
  const totalCost = new Map<string, number>()
  const foldOf = (part: Bucket) => `${toolOf(q.tools.get(part.provider_id)!)} ${part.label.fold_key}`
  for (const row of all<DayRow>(q, `SELECT d.provider_id, d.model_id, d.route, d.category, ${byAgent ? 'd.agent' : "'' agent"}, ${q.routed ? 'd.billing' : "'' billing"},
      sum(d.input_tokens) input, sum(d.output_tokens) output, sum(d.reasoning_tokens) reasoning, sum(d.cache_write_tokens) cacheWrite, sum(d.cache_read_shown) cacheRead,
      sum(d.calls) calls, sum(d.cost_usd) cost, sum(d.list_cost_usd) list, sum(d.cost_estimated_usd) estimated, sum(d.savings_usd) savings,
      sum(d.peak_cost_usd) peakCost, sum(d.off_peak_cost_usd) offPeakCost, sum(d.peak_calls) peakCalls, sum(d.off_peak_calls) offPeakCalls,
      sum(d.credits) credits, max(d.credits_unrated) unrated, min(d.baseline_model_id) baseline, max(d.baseline_model_id) otherBaseline
    FROM day_totals d WHERE ${q.within('d')} ${taskFilter ? 'AND d.category = $task' : ''} GROUP BY 1, 2, 3, 4, 5, 6`, taskFilter ? { $task: taskFilter } : {})) {
    if (!q.keep(row)) continue
    const label = labelOf(row)
    if (!label || !row.category || !q.models.get(row.model_id)) return undefined
    const { provider_id, model_id, route, category, agent } = row
    const key = `${provider_id} ${model_id} ${route} ${byTask ? category : ''} ${agent}`
    let bucket = buckets.get(key)
    if (!bucket) {
      const has = (s: Slot) => s.provider_id === provider_id && s.model_id === model_id && s.route === route &&
        (byTask ? s.category === category : !taskFilter || s.category === taskFilter) && (!byAgent || s.agent === agent)
      buckets.set(key, bucket = { ...row, label, models: [model_id], has, unrated: !!row.unrated })
    } else {
      for (const sum of SUMS) bucket[sum] += row[sum]
      if (row.credits !== null) bucket.credits = (bucket.credits ?? 0) + row.credits
      bucket.unrated ||= !!row.unrated
      bucket.baseline ??= row.baseline
    }
    // Which of two baselines counts depends on the first call that named one.
    if (row.baseline !== row.otherBaseline || (row.baseline !== null && row.baseline !== bucket.baseline)) return undefined
    const fold = foldOf(bucket)
    const costs = categoryCost.get(fold) ?? new Map<TaskCategory, number>()
    costs.set(category as TaskCategory, (costs.get(category as TaskCategory) ?? 0) + row.cost)
    categoryCost.set(fold, costs)
    totalCost.set(fold, (totalCost.get(fold) ?? 0) + row.cost)
  }

  const groups = new Map<string, Bucket[]>()
  for (const bucket of buckets.values()) {
    const key = `${foldOf(bucket)}  ${byTask ? bucket.category : ''} ${byAgent ? bucket.agent || '(main)' : ''}`
    groups.set(key, [...(groups.get(key) ?? []), bucket])
  }
  const names = await toolNames(q, [...buckets.values()].map(b => b.provider_id))
  const rows: Array<{ key: string; fold: string; row: ModelReportRow }> = []
  for (const [key, group] of groups) {
    const parts = inWalkOrder(q, group)
    if (!parts) return undefined
    const first = parts[0]!
    const sum = (name: (typeof SUMS)[number], from = parts) => from.reduce((n, part) => n + part[name], 0)
    const output = parts.reduce((n, part) => n + billableOutputTokens(q.tools.get(part.provider_id)!, part.output, part.reasoning), 0)
    const baselines = new Set(parts.flatMap(part => part.baseline === null ? [] : [part.baseline]))
    const rated = parts.filter(part => part.credits !== null)
    const split = parts.filter(part => part.label.peak_kind && (part.peakCost !== 0 || part.offPeakCost !== 0))
    const row: ModelReportRow = {
      provider: toolOf(q.tools.get(first.provider_id)!),
      providerDisplayName: names.get(first.provider_id)!,
      model: q.models.get(first.model_id)!,
      modelDisplayName: first.label.report_name,
      route: first.label.route_id,
      category: byTask ? first.category as TaskCategory : null,
      agentType: byAgent ? first.agent || '(main)' : null,
      inputTokens: sum('input'),
      outputTokens: output,
      cacheWriteTokens: sum('cacheWrite'),
      cacheReadTokens: sum('cacheRead'),
      totalTokens: sum('input') + output + sum('cacheWrite') + sum('cacheRead'),
      costUSD: sum('cost'),
      listCostUSD: sum('list'),
      estimatedCostUSD: sum('estimated'),
      savingsUSD: sum('savings'),
      savingsBaselineModel: baselines.size === 1 ? q.models.get([...baselines][0]!) ?? '' : '',
      calls: sum('calls'),
      rawModels: [...new Set(parts.map(part => q.models.get(part.model_id)!))],
      credits: rated.length ? rated.reduce((n, part) => n + part.credits!, 0) : null,
      ...(rated.length && (rated.length < parts.length || rated.some(part => part.unrated)) ? { creditsIncomplete: true } : {}),
      ...(split.length
        ? {
            peakUSD: sum('peakCost', split), offPeakUSD: sum('offPeakCost', split),
            peakCalls: sum('peakCalls', split), offPeakCalls: sum('offPeakCalls', split), peakKind: split.at(-1)!.label.peak_kind!,
          }
        : { peakUSD: null, offPeakUSD: null, peakCalls: null, offPeakCalls: null }),
    }
    const fold = foldOf(first)
    if (!byTask && !byAgent) {
      const costs = [...categoryCost.get(fold)!].sort(([a, x], [b, y]) => y - x || byText(a, b))
      const [topCategory, topCategoryCost] = costs[0]!
      if (costs[1] && close(topCategoryCost, costs[1][1])) return undefined
      const total = costs.reduce((n, [, cost]) => n + cost, 0)
      Object.assign(row, { topCategory, topCategoryCost, topCategoryShare: total > 0 ? topCategoryCost / total : 0 })
    }
    rows.push({ key, fold, row })
  }

  const value = ({ row }: (typeof rows)[number]) => row.costUSD + row.savingsUSD
  const total = ({ fold }: (typeof rows)[number]) => totalCost.get(fold)!
  const sorted = byTask || byAgent
    ? ranked(rows, (a, b) => total(b) - total(a) || a.row.provider.localeCompare(b.row.provider) ||
        a.row.modelDisplayName.localeCompare(b.row.modelDisplayName) || value(b) - value(a) || byText(a.key, b.key),
      (a, b) => a.fold === b.fold ? close(value(a), value(b)) : close(total(a), total(b)))
    : ranked(rows, (a, b) => value(b) - value(a) || byText(a.key, b.key), (a, b) => close(value(a), value(b)))
  if (!sorted) return undefined
  let result = sorted.map(r => r.row)
  if (minCost !== undefined) {
    if (result.some(r => close(r.costUSD, minCost) || close(r.savingsUSD, minCost))) return undefined
    result = result.filter(r => r.costUSD >= minCost || r.savingsUSD >= minCost)
  }
  return topN === undefined ? result : result.slice(0, topN)
}
