import type { DatabaseSync, StatementSync } from 'node:sqlite'
import { modelRowKey } from '../../models.js'
import { AGGREGATE_ONLY_PROVIDER } from '../../parser.js'
import { readersOf } from '../../tools.js'
import { dayKey } from '../reader/range.js'
import { close, type FastRequest } from './models.js'

// A closed day of a tool has a saved row, kept after its logs are gone, and live rows built from the logs:
//   one tool   the live rows count for the last seven days, and wherever they hold at least the saved calls
//   all tools  the saved day counts, unless the live rows of a tool hold more calls: then the day is joined tool by tool
//   today      live rows only
const SETTLE_DAYS = 7
const HALF_A_CENT = 0.005
export const SYNTHETIC = '<synthetic>'

/** Status has no route or billing filter. */
export type StatusRequest = Omit<FastRequest, 'route' | 'billing'> & { identity?: string[]; claudeConfigSourceId?: string | null }

export type Sums = { cost: number; savings: number; calls: number; input: number; output: number; cacheRead: number; cacheWrite: number }
export type ModelSums = Sums & { raw: string; first: number }
/** One tool on one day. A saved row from an old version can lack sessions or tokens. */
export type Slice = Pick<Sums, 'cost' | 'savings' | 'calls'> & {
  sessions: number | null
  input: number | null
  output: number | null
  cacheRead: number | null
  cacheWrite: number | null
  models?: Map<string, ModelSums>
}
export type Day = Sums & { day: number; carried: number; sessions: number; source: 'saved' | 'logs' | 'joined'; parts: [number, Slice][]; sure: boolean }
export type LiveRow = Sums & {
  day: number
  tool: number
  model: number
  route: string
  reported: number
  thinking: number
  estimated: number
  recorded: number
  calculated: number
  included: number
  unpriced: number
  credits: number | null
  /** The cost and savings of Claude's background usage, which has no calls. */
  background: number
  first: number
  /** The key a day keeps this model under, and the one a session does: Devin sessions keep the plain id. */
  raw: string
  inSession: string
}
type LiveSlice = Sums & { first: number; background: number; models: Map<string, ModelSums> }
type SavedDay = Omit<Day, 'source' | 'parts' | 'sure'>
export type Tool = { id: number; name: string; label: string; thinkingInOutput: number }
export type Sessions = { total: Map<number, number>; started: Map<string, number> }

/** Days are yyyymmdd. tool 0 is every tool. */
export type Scope = { now: Date; today: number; from: number; to: number; days: number[] | null; tool: number }

export const daysAgo = (now: Date, days: number) => dayKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - days))
export const noSums = (): Sums => ({ cost: 0, savings: 0, calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 })
export function addSums(into: Sums, from: Sums | Slice): void {
  into.cost += from.cost
  into.savings += from.savings
  into.calls += from.calls
  into.input += from.input ?? 0
  into.output += from.output ?? 0
  into.cacheRead += from.cacheRead ?? 0
  into.cacheWrite += from.cacheWrite ?? 0
}
export const isActive = (x: Sums | Slice | undefined) => x !== undefined && (x.cost > 0 || x.savings > 0 || x.calls > 0 ||
  (x.input ?? 0) > 0 || (x.output ?? 0) > 0 || (x.cacheRead ?? 0) > 0 || (x.cacheWrite ?? 0) > 0)
export const hasUsage = (x: ((Sums | Slice) & { sessions: number | null }) | undefined) => isActive(x) || (x?.sessions ?? 0) > 0

export type Run = <T>(sql: string, args?: Record<string, string | number>) => T[]
export function runner(db: DatabaseSync): Run {
  const statements = new Map<string, StatementSync>()
  return <T>(sql: string, args: Record<string, string | number> = {}) => {
    let statement = statements.get(sql)
    if (!statement) statements.set(sql, statement = db.prepare(sql))
    return statement.all(args) as T[]
  }
}

/** The tool of a scope when nothing of the asked tool is stored. No row has this id, so every sum is empty. */
export const NO_TOOL = -1

/** The request as days and one tool, or undefined when the day tables cannot answer it exactly. `reader`: that one of
 *  the readers of the tool alone. */
export function resolveScope(run: Run, request: StatusRequest, now: Date, reader?: string): Scope | undefined {
  if (request.project?.length || request.exclude?.length || request.identity || request.claudeConfigSourceId?.trim()) return undefined
  const { start, end } = request.range
  const today = dayKey(now)
  const from = dayKey(start)
  let to = dayKey(end)
  // The tables hold whole days. A bare --to starts in the middle of one.
  const midnight = new Date(start.getFullYear(), start.getMonth(), start.getDate())
  const nextDay = new Date(end.getFullYear(), end.getMonth(), end.getDate() + 1)
  if (start.getTime() !== midnight.getTime() || nextDay.getTime() - end.getTime() > 1) return undefined
  if (!(from <= to) || from > today) return undefined
  if (to > today) {
    if (request.days || run('SELECT 1 FROM day_totals WHERE day > :today LIMIT 1', { today }).length) return undefined
    to = today
  }
  if (run('SELECT 1 FROM providers WHERE name = :name', { name: AGGREGATE_ONLY_PROVIDER }).length) return undefined
  const name = request.provider ?? 'all'
  // A tool read by several readers has no single row in the day tables.
  const readers = reader ? [reader] : readersOf(name)
  const ids = name === 'all' ? [0] : run<{ id: number }>('SELECT id FROM providers WHERE name IN (SELECT value FROM json_each(:names))',
    { names: JSON.stringify(readers) }).map(row => row.id)
  if (readers.length > 1 && !ids.length) return undefined
  // Several readers are no hindrance as long as one of them alone found something.
  const used = ids.length < 2 ? ids : ids.filter(tool => run(`SELECT 1 WHERE EXISTS (SELECT 1 FROM day_totals WHERE provider_id = :tool)
    OR EXISTS (SELECT 1 FROM saved_days WHERE provider_id = :tool)`, { tool }).length)
  if (used.length > 1) return undefined
  const tool = used[0] ?? ids[0] ?? NO_TOOL
  const days = request.days ? [...request.days].map(day => Number(day.replaceAll('-', ''))) : null
  return { now, today, from, to, days, tool }
}

export const inScope = (scope: Scope, table: string) =>
  (scope.days ? `${table}.day IN (SELECT value FROM json_each(:days))` : `${table}.day BETWEEN :from AND :to`) +
  (scope.tool ? ` AND ${table}.provider_id = :tool` : '')
export const scopeArgs = (scope: Scope) => ({
  ...(scope.days ? { days: JSON.stringify(scope.days) } : { from: scope.from, to: scope.to }),
  ...(scope.tool ? { tool: scope.tool } : {}),
})
/** Calls that saved something. The plus sign keeps SQLite on the day index: the other index on the tool walks all its calls. */
export const savingCalls = (scope: Scope) => `calls c WHERE c.counted = 1 AND c.savings_usd > 0
  AND c.day IN (SELECT d.day FROM day_totals d WHERE d.savings_usd > 0 AND ${inScope(scope, 'd')})${scope.tool ? ' AND +c.provider_id = :tool' : ''}`
export const requests = `coalesce(sum(CASE WHEN c.supplementary = 1 THEN 0 WHEN c.request_count > 0 THEN c.request_count ELSE 1 END), 0)`
export const oneDay = (scope: Scope, day: number, tool = scope.tool): Scope => ({ ...scope, from: day, to: day, days: null, tool })

const sumsOf = (t: string) => `${t}.calls, ${t}.cost_usd AS cost, ${t}.savings_usd AS savings, ${t}.input_tokens AS input,
  ${t}.output_tokens AS output, ${t}.cache_read_tokens AS cacheRead, ${t}.cache_write_tokens AS cacheWrite`

function liveRows(run: Run, scope: Scope, tools: Map<number, Tool>, names: Map<number, string>): LiveRow[] {
  const rows = run<LiveRow>(`SELECT d.day, d.provider_id AS tool, d.model_id AS model, d.route, sum(d.calls) AS calls, sum(d.cost_usd) AS cost,
      sum(d.savings_usd) AS savings, sum(d.input_tokens) AS input, sum(d.output_tokens) AS reported, sum(d.reasoning_tokens) AS thinking,
      sum(d.cache_read_tokens) AS cacheRead, sum(d.cache_write_tokens) AS cacheWrite, sum(d.cost_estimated_usd) AS estimated,
      sum(d.cost_recorded_usd) AS recorded, sum(d.cost_calculated_usd) AS calculated, sum(d.cost_included_usd) AS included,
      sum(d.cost_unpriced_usd) AS unpriced, sum(d.credits) AS credits,
      sum(CASE WHEN d.category = 'background' THEN d.cost_usd + d.savings_usd ELSE 0 END) AS background, min(d.first_call_id) AS first
    FROM day_totals d WHERE ${inScope(scope, 'd')} GROUP BY d.day, d.provider_id, d.model_id, d.route`, scopeArgs(scope))
  for (const row of rows) {
    const tool = tools.get(row.tool)!
    const name = names.get(row.model)!
    row.output = row.reported + (tool.thinkingInOutput ? 0 : row.thinking)
    row.raw = modelRowKey(name, row.route || null)
    row.inSession = tool.name === 'devin' ? name : row.raw
  }
  return rows
}

/** Distinct sessions of each tool, and by tool and day the log files whose first call in the scope is on that day. */
function readSessions(run: Run, scope: Scope): Sessions {
  const total = new Map<number, number>()
  const started = new Map<string, number>()
  for (const { tool, day, n } of run<{ tool: number; day: number; n: number }>(`SELECT tool, day, count(*) AS n FROM (
      SELECT d.provider_id AS tool, min(d.day) AS day FROM session_day d WHERE ${inScope(scope, 'd')} GROUP BY d.session_id, d.record
    ) GROUP BY 1, 2`, scopeArgs(scope))) {
    total.set(tool, (total.get(tool) ?? 0) + n)
    started.set(`${tool}:${day}`, n)
  }
  // A session with several log files counts once for each main folder among them.
  type File = { session: number; tool: number; record: number; folder: number }
  const files = run<File>(`SELECT d.session_id AS session, d.provider_id AS tool, d.record, d.project_id AS folder FROM session_day d
    WHERE d.session_id IN (SELECT session_id FROM session_records WHERE record > 0) AND ${inScope(scope, 'd')}
    GROUP BY 1, 2, 3, 4 ORDER BY 1, 3, sum(d.cost_usd) DESC, min(d.first_call_id)`, scopeArgs(scope))
  const records = new Set<string>()
  const folders = new Set<string>()
  for (const { session, tool, record, folder } of files) {
    if (records.has(`${session}:${record}`)) continue
    records.add(`${session}:${record}`)
    if (folders.has(`${session}:${folder}`)) total.set(tool, total.get(tool)! - 1)
    folders.add(`${session}:${folder}`)
  }
  return { total, started }
}

/** Tools of a live day in the order the reports meet them: folders by their cost in `parsed`, inside a folder Claude and
 *  then the installed tools in registry order. `sure` is false when level folders leave that order open. */
function toolOrder(run: Run, parsed: Scope, day: number, slices: Map<number, LiveSlice>, tools: Map<number, Tool>): { order: number[]; sure: boolean } {
  if (slices.size < 2) return { order: [...slices.keys()], sure: true }
  const folders = new Map(run<{ folder: number; cost: number }>(`SELECT d.project_id AS folder, sum(d.cost_usd) AS cost FROM day_totals d
    WHERE ${inScope(parsed, 'd')} GROUP BY 1`, scopeArgs(parsed)).map(row => [row.folder, { cost: row.cost, tools: [] as number[] }]))
  const only = oneDay(parsed, day)
  for (const { folder, tool } of run<{ folder: number; tool: number }>(`SELECT DISTINCT d.project_id AS folder, d.provider_id AS tool
    FROM day_totals d WHERE ${inScope(only, 'd')}`, scopeArgs(only))) folders.get(folder)!.tools.push(tool)
  const position = new Map(run<{ name: string; position: number }>('SELECT name, position FROM report_installed').map(row => [row.name, row.position]))
  const place = (tool: number) => tools.get(tool)!.name === 'claude' ? -1 : position.get(tools.get(tool)!.name) ?? Infinity
  const ranked = [...folders.values()].filter(folder => folder.tools.length).sort((a, b) => b.cost - a.cost)
  const order: number[] = []
  let sure = true
  for (let i = 0; i < ranked.length;) {
    let end = i + 1
    while (end < ranked.length && level(ranked[end - 1]!.cost, ranked[end]!.cost)) end++
    const tied = ranked.slice(i, end).map(folder => folder.tools.filter(tool => !order.includes(tool))).filter(list => list.length)
    const met = [...new Set(tied.flat())].sort((a, b) => place(a) - place(b))
    if (met.length > 1 && (tied.length > 1 || met.filter(tool => place(tool) === Infinity).length > 1)) sure = false
    order.push(...met)
    i = end
  }
  return { order, sure }
}
/** Sums that only the order of adding tells apart. */
export const level = (a: number, b: number) => a === b || close(a, b)

export type DaySet = {
  scope: Scope
  inRange(day: number): boolean
  tools: Map<number, Tool>
  models: Map<number, string>
  /** Live rows of the range only. */
  live: LiveRow[]
  slices: Map<number, Map<number, LiveSlice>>
  /** Saved days and today, with the day rule applied, oldest first. */
  days: Day[]
  /** The saved row of every closed day, before the rule. */
  saved: Map<number, SavedDay>
  /** Days whose models and kinds of work come from the logs. */
  fromLogs: Set<number>
  /** For a joined day, which side each tool came from. */
  joined: Map<number, { tool: number; slice: Slice; live: boolean }[]>
  sessions: Sessions
  /** A saved day that counts lacks background usage the logs show. The reports add it (missingBackground), the stored sums do not. */
  lacking: boolean
}

/** `since` is the oldest saved day to read. Without `sessions` every session count is zero. */
export function readDays(run: Run, scope: Scope, since: number, withSessions: boolean): DaySet {
  const { from, to, today, tool } = scope
  const chosen = scope.days && new Set(scope.days)
  const inRange = (day: number) => day >= from && day <= to && (!chosen || chosen.has(day))
  const tools = new Map(run<Tool>('SELECT id, name, display_name AS label, reasoning_in_output AS thinkingInOutput FROM providers').map(t => [t.id, t]))
  const models = new Map(run<{ id: number; name: string }>('SELECT id, name FROM models').map(m => [m.id, m.name]))

  const live = liveRows(run, scope, tools, models)
  // The daily history of all tools always ends with today.
  const late = !tool && to < today ? liveRows(run, oneDay(scope, today), tools, models) : []
  const slices: DaySet['slices'] = new Map()
  for (const row of [...live, ...late]) {
    let day = slices.get(row.day)
    if (!day) slices.set(row.day, day = new Map())
    let slice = day.get(row.tool)
    if (!slice) day.set(row.tool, slice = { ...noSums(), first: row.first, background: 0, models: new Map() })
    addSums(slice, row)
    slice.background += row.background
    let model = slice.models.get(row.raw)
    if (!model) slice.models.set(row.raw, model = { ...noSums(), raw: row.raw, first: row.first })
    addSums(model, row)
    model.first = Math.min(model.first, row.first)
  }
  const sessions = withSessions ? readSessions(run, scope) : { total: new Map(), started: new Map() }

  const saved: DaySet['saved'] = new Map()
  const parts = new Map<number, [number, Slice][]>()
  const addPart = (day: number, id: number, slice: Slice) => {
    const list = parts.get(day)
    if (list) list.push([id, slice])
    else parts.set(day, [[id, slice]])
  }
  if (tool) {
    for (const row of run<Slice & { day: number; carried: number; present: number | null }>(`SELECT w.day, w.carried, d.present, d.sessions, ${sumsOf('d')}
        FROM saved_whole_days w LEFT JOIN saved_days d ON d.provider_id = :tool AND d.day = w.day AND d.present = 1
        WHERE w.day >= :since AND w.day < :today ORDER BY w.day`, { tool, since, today })) {
      const sums = noSums()
      if (row.present) {
        addSums(sums, row)
        addPart(row.day, tool, row)
      }
      saved.set(row.day, { day: row.day, carried: row.carried, ...sums, sessions: row.present ? row.sessions ?? 0 : 0 })
    }
  } else {
    for (const row of run<Slice & { day: number; carried: number }>(`SELECT w.day, w.carried, w.sessions, ${sumsOf('w')}
        FROM saved_whole_days w WHERE w.day >= :since AND w.day < :today ORDER BY w.day`, { since, today })) {
      const sums = noSums()
      addSums(sums, row)
      saved.set(row.day, { day: row.day, carried: row.carried, ...sums, sessions: row.sessions ?? 0 })
    }
    for (const row of run<Slice & { day: number; id: number }>(`SELECT p.day, p.provider_id AS id, d.sessions, ${sumsOf('d')}
        FROM report_providers p JOIN saved_days d ON d.provider_id = p.provider_id AND d.day = p.day
        WHERE p.day BETWEEN :from AND :to AND p.day < :today ORDER BY p.day, p.position`, { from, to, today })) {
      if (inRange(row.day)) addPart(row.day, row.id, row)
    }
  }

  const days = new Map<number, Day>()
  const fromLogs = new Set<number>()
  const joined: DaySet['joined'] = new Map()
  const liveSlice = (slice: LiveSlice, sessions: number | null): Slice => ({ ...slice, sessions })
  const startedOn = (day: number, id: number) => sessions.started.get(`${id}:${day}`) ?? 0
  const savedStays: { day: number; id: number; background: number }[] = []
  const stays = (day: number, id: number, { background }: LiveSlice) => { if (background > 0) savedStays.push({ day, id, background }) }
  for (const [day, row] of saved) days.set(day, { ...row, source: 'saved', parts: parts.get(day) ?? [], sure: true })
  for (const [day, byTool] of slices) {
    if (day === today) continue
    const row = saved.get(day)
    const held = new Map(parts.get(day) ?? [])
    if (tool) {
      const slice = byTool.get(tool)!
      const had = held.get(tool)
      if (!isActive(slice)) continue
      if (row && had && isActive(had) && day < daysAgo(scope.now, SETTLE_DAYS) && slice.calls < had.calls) {
        stays(day, tool, slice)
        continue
      }
      const count = startedOn(day, tool)
      days.set(day, { day, carried: 0, ...sumsOnly(slice), sessions: count, source: 'logs', parts: [[tool, liveSlice(slice, count)]], sure: true })
      fromLogs.add(day)
      continue
    }
    for (const [id, slice] of byTool) if (hasUsage(held.get(id)) && slice.calls <= held.get(id)!.calls) stays(day, id, slice)
    if (row && ![...byTool].some(([id, slice]) => slice.calls > (held.get(id)?.calls ?? 0))) continue
    // The richer side of each tool: the logs in the order they are walked, then what the saved day holds.
    const { order, sure } = toolOrder(run, { ...scope, days: null }, day, byTool, tools)
    const wins = (id: number, slice: LiveSlice) => !hasUsage(held.get(id)) || slice.calls > held.get(id)!.calls
    const kept = [
      ...order.filter(id => isActive(byTool.get(id)!) && wins(id, byTool.get(id)!))
        .map(id => ({ tool: id, live: true, slice: liveSlice(byTool.get(id)!, startedOn(day, id)) })),
      ...[...held].filter(([id, slice]) => hasUsage(slice) && !(isActive(byTool.get(id)) && wins(id, byTool.get(id)!)))
        .map(([id, slice]) => ({ tool: id, live: false, slice })),
    ]
    const sums = noSums()
    let count = 0
    for (const { slice } of kept) {
      addSums(sums, slice)
      count += slice.sessions ?? 0
    }
    const carried = row?.carried && kept.some(k => !k.live && k.slice.calls > (byTool.get(k.tool)?.calls ?? 0)) ? 1 : 0
    days.set(day, { day, carried, ...sums, sessions: count, source: 'joined', parts: kept.map(k => [k.tool, k.slice]), sure: sure && !scope.days })
    joined.set(day, kept)
  }

  const now = slices.get(today)
  if (now) {
    const sums = noSums()
    for (const slice of now.values()) addSums(sums, slice)
    const files = new Map<number, number>()
    if (withSessions && !tool && inRange(today)) {
      const only = oneDay(scope, today)
      for (const row of run<{ id: number; n: number }>(`SELECT id, count(*) AS n FROM (
          SELECT DISTINCT d.provider_id AS id, d.session_id, d.record FROM session_day d WHERE ${inScope(only, 'd')}
        ) GROUP BY 1`, scopeArgs(only))) files.set(row.id, row.n)
    }
    const { order, sure } = toolOrder(run, oneDay(scope, today), today, now, tools)
    days.set(today, {
      day: today, carried: 0, ...sums, sessions: 0, source: 'logs', sure,
      parts: order.map(id => [id, liveSlice(now.get(id)!, tool ? startedOn(today, id) : files.get(id) ?? 0)]),
    })
    fromLogs.add(today)
  }
  return {
    scope, inRange, tools, models, live, slices, saved, fromLogs, joined, sessions, lacking: savedStays.length > 0 && lacksBackground(run, savedStays),
    days: [...days.values()].sort((a, b) => a.day - b.day),
  }
}

function lacksBackground(run: Run, stays: { day: number; id: number; background: number }[]): boolean {
  // A saved day without kinds of work can hold it already, and the reports add nothing to it.
  const held = new Map(run<{ key: string; usd: number }>(`SELECT provider_id || ':' || day AS key,
      sum(CASE WHEN category = 'background' THEN cost_usd + savings_usd ELSE 0 END) AS usd
    FROM saved_day_categories WHERE day BETWEEN :from AND :to GROUP BY 1`,
  { from: Math.min(...stays.map(({ day }) => day)), to: Math.max(...stays.map(({ day }) => day)) }).map(({ key, usd }) => [key, usd]))
  return stays.some(({ day, id, background }) => background - (held.get(`${id}:${day}`) ?? Infinity) >= HALF_A_CENT)
}

const sumsOnly = ({ cost, savings, calls, input, output, cacheRead, cacheWrite }: Sums): Sums => ({ cost, savings, calls, input, output, cacheRead, cacheWrite })
