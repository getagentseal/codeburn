// The top half of the Overview payload read from the stored sums, equal to what buildMenubarPayloadForRange makes of the same data.
// Undefined always means: use the existing reader.
import type { DatabaseSync } from 'node:sqlite'
import { getDateRange } from '../../cli-date.js'
import { getCurrency } from '../../currency.js'
import { BACKFILL_DAYS } from '../../daily-cache.js'
import { buildLiveSessions } from '../../live-session-model.js'
import type { MenubarPayload } from '../../menubar-json.js'
import { findUnpricedModels, isExpectedFreeModel, modelRowKey } from '../../models.js'
import { sessionCacheHitPercent } from '../../sessions-report.js'
import { toolOf } from '../../tools.js'
import { CATEGORY_LABELS, type TaskCategory } from '../../types.js'
import { HEADLINE_PERIODS } from '../../usage-aggregator.js'
import { computePricingCoverage } from '../../workflow-insights.js'
import { readLiveInputs } from '../live-inputs.js'
import { dayKey, dayText } from '../reader/range.js'
import {
  addSums, daysAgo, hasUsage, inScope, isActive, level, NO_TOOL, noSums, oneDay, readDays, requests, resolveScope, runner, savingCalls, scopeArgs,
  SYNTHETIC, type Day, type DaySet, type ModelSums, type Run, type Scope, type StatusRequest, type Sums,
} from './headline-days.js'

type Current = MenubarPayload['current']
export type FastHeadline = Pick<MenubarPayload, 'generated' | 'periodTotals' | 'streak' | 'liveSessions' | 'currency'> & {
  current: Pick<Current, 'label' | 'cost' | 'calls' | 'sessions' | 'sessionCountBasis' | 'oneShotRate' | 'inputTokens' | 'outputTokens'
    | 'cacheReadTokens' | 'cacheWriteTokens' | 'cacheHitPercent' | 'codexCredits' | 'estimatedCostUSD' | 'costBasis' | 'topActivities'
    | 'topModels' | 'unpricedModels' | 'localModelSavings' | 'providers' | 'providerDetails' | 'pricingCoverage'>
  history: Pick<MenubarPayload['history'], 'daily'>
}

type Work = { turns: number; cost: number; savings: number; edits: number; oneShots: number }
type WorkRow = Work & { category: string }
/** A turn whose calls are not all on the day of its message, one row for each day it has calls on. `start`: its first day in the range. */
type OddPart = WorkRow & { id: number; tool: number; day: number; message: number; first: number; last: number; start: number }
type ModelRow = Sums & { raw: string }

const byText = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0
/** Whether the order of ranked rows hangs on how their sums were added. */
const unranked = <T>(rows: T[], value: (row: T) => number) =>
  rows.some((row, i) => i > 0 && value(row) !== 0 && level(value(rows[i - 1]!), value(row)))

const WORK = `sum(d.turns) AS turns, sum(d.edit_turns) AS edits, sum(d.one_shot_turns) AS oneShots, sum(d.cost_usd) AS cost, sum(d.savings_usd) AS savings`
const plainWork = (run: Run, scope: Scope) => run<WorkRow & { day: number }>(`SELECT d.day, d.category, ${WORK}
  FROM day_totals d WHERE ${inScope(scope, 'd')} AND d.turn_kind < 2 GROUP BY 1, 2`, scopeArgs(scope))

function oddTurns(run: Run, scope: Scope): OddPart[][] {
  const whole = { ...scope, days: null }
  const turns = new Map<number, OddPart[]>()
  for (const part of run<OddPart>(`SELECT o.turn_id AS id, o.provider_id AS tool, o.day, o.message_day AS message, o.first_day AS first, o.last_day AS last, o.category,
      o.counted AS turns, o.counted * o.has_edits AS edits, o.counted * o.one_shot AS oneShots, o.cost_usd AS cost, o.savings_usd AS savings
    FROM odd_turns o WHERE ${inScope(whole, 'o')} ORDER BY o.turn_id, o.day`, scopeArgs(whole))) {
    const parts = turns.get(part.id)
    if (parts) parts.push({ ...part, start: parts[0]!.day })
    else turns.set(part.id, [{ ...part, start: part.day }])
  }
  // A turn that goes on in another folder is stored in pieces. The range cuts it as one turn, so they share its days.
  for (const { id, first, last, start } of run<Pick<OddPart, 'id' | 'first' | 'last' | 'start'>>(`SELECT x.id, min(c.day) AS first, max(c.day) AS last,
      min(CASE WHEN c.day BETWEEN :from AND :to THEN c.day END) AS start
    FROM (SELECT DISTINCT o.turn_id AS id, o.session_id, o.record, o.turn_ts AS ts FROM turn_parts o WHERE o.odd = 1 AND ${inScope(whole, 'o')}
      AND (o.session_id, o.record, o.turn_ts) IN (SELECT m.session_id, m.record, m.ts FROM turns m INDEXED BY turns_day WHERE m.counted = 0 AND m.project_continuation = 1)) x
    CROSS JOIN turns p ON p.session_id = x.session_id AND p.record = x.record AND p.ts = x.ts CROSS JOIN calls c INDEXED BY calls_turn ON c.turn_id = p.id AND c.counted = 1
    GROUP BY x.id`, scopeArgs(whole))) {
    for (const part of turns.get(id)!) Object.assign(part, { first, last, start })
  }
  return [...turns.values()]
}

/** Where a turn counts: on the day of its message, or, once the range or `kept` cuts it, on the day of its first call left. */
function placeTurn(parts: OddPart[], scope: Scope, kept: OddPart[]): WorkRow & { day: number } {
  const { first, last, message, start, category, turns, edits, oneShots } = parts[0]!
  const whole = first >= scope.from && last <= scope.to
  return {
    day: kept.length < parts.length ? kept[0]!.day : whole ? message : start,
    category, turns, edits, oneShots,
    cost: kept.reduce((sum, part) => sum + part.cost, 0),
    savings: kept.reduce((sum, part) => sum + part.savings, 0),
  }
}

/** Models and kinds of work of the days where the saved row counts, and of the saved and live sides of joined days. `counted`: the days on
 *  which cut turns of the asked tool count. */
function savedDetails(run: Run, set: DaySet, since: number, counted: Set<number>) {
  const { scope, models: names } = set
  const columns = `v.model_id AS model, v.calls, v.cost_usd AS cost, v.savings_usd AS savings, v.input_tokens AS input,
    v.output_tokens AS output, v.cache_read_tokens AS cacheRead, v.cache_write_tokens AS cacheWrite`
  type Row = Sums & { day: number; model: number }
  const rows = scope.tool
    ? run<Row>(`SELECT v.day, ${columns} FROM saved_day_models v WHERE v.provider_id = :tool AND v.day >= :since AND v.day < :today
        ORDER BY v.day, v.position`, { tool: scope.tool, since, today: scope.today })
    : run<Row>(`SELECT v.day, ${columns} FROM saved_whole_day_models v WHERE v.day >= :since AND v.day < :today
        ORDER BY v.day, v.position`, { since, today: scope.today })
  const models = new Map<number, ModelRow[]>()
  for (const row of rows) {
    const list = models.get(row.day)
    const model = { ...row, raw: names.get(row.model)! }
    if (list) list.push(model)
    else models.set(row.day, [model])
  }
  // A saved day of a tool with neither calls nor sessions gives way to the logs as soon as these have a turn on it.
  const others = set.days.filter(day => set.inRange(day.day) && (day.source !== 'saved'
    || (counted.has(day.day) && !day.parts.some(([, slice]) => hasUsage(slice))))).map(day => day.day)
  const work = run<WorkRow>(`SELECT v.category, sum(v.turns) AS turns, sum(v.edit_turns) AS edits, sum(v.one_shot_turns) AS oneShots,
      sum(v.cost_usd) AS cost, sum(v.savings_usd) AS savings
    FROM ${scope.tool ? 'saved_day_categories' : 'saved_whole_day_categories'} v
    WHERE ${inScope(scope, 'v')} AND v.day < :today AND v.day NOT IN (SELECT value FROM json_each(:others)) GROUP BY 1`,
  { ...scopeArgs(scope), today: scope.today, others: JSON.stringify(others) })
  const joined: ModelRow[] = []
  for (const [day, kept] of set.joined) {
    for (const { tool, live, slice } of kept) {
      if (live) {
        joined.push(...slice.models!.values())
        work.push(...plainWork(run, oneDay(scope, day, tool)))
        continue
      }
      for (const row of run<Row>(`SELECT v.day, ${columns} FROM saved_day_models v WHERE v.provider_id = :tool AND v.day = :day`, { tool, day })) {
        joined.push({ ...row, raw: names.get(row.model)! })
      }
      work.push(...run<WorkRow>(`SELECT category, turns, edit_turns AS edits, one_shot_turns AS oneShots, cost_usd AS cost, savings_usd AS savings
        FROM saved_day_categories WHERE provider_id = :tool AND day = :day`, { tool, day }))
    }
  }
  return { models, work, joined }
}

function liveModels(day: Day): ModelSums[] {
  const models = new Map<string, ModelSums>()
  for (const [, slice] of day.parts) {
    for (const row of slice.models?.values() ?? []) {
      let model = models.get(row.raw)
      if (!model) models.set(row.raw, model = { ...noSums(), raw: row.raw, first: row.first })
      addSums(model, row)
      model.first = Math.min(model.first, row.first)
    }
  }
  return [...models.values()].sort((a, b) => a.first - b.first)
}

/** `night`: the days before today that only have the message of a turn whose calls came later, with the tool. */
type LiveWork = { work: WorkRow[]; counted: Set<number>; landed: number[]; night: { day: number; tool: number }[] }
/** The kinds of work read from the logs, and for one tool the days its cut turns count on and those they land on in the daily history. */
function liveWork(run: Run, set: DaySet): LiveWork {
  const { scope, inRange, fromLogs, slices, saved, joined } = set
  const { tool, from, to, today } = scope
  const logs = [...fromLogs].filter(inRange)
  const work: WorkRow[] = []
  const counted = new Set<number>()
  if (!tool) {
    const night: LiveWork['night'] = []
    if (logs.includes(today)) work.push(...plainWork(run, oneDay(scope, today)))
    for (const parts of oddTurns(run, scope)) {
      // Closed days come from saved rows, so only the part of a turn that ran today counts here.
      const now = logs.includes(today) ? parts.filter(part => part.day === today) : []
      if (now.length) {
        const turn = placeTurn(parts, scope, now)
        if (turn.day === today) work.push(turn)
      }
      // A closed day that is not saved, or that the logs know more of, is theirs with every turn that counts on it.
      const kept = parts.filter(part => inRange(part.day))
      if (!kept.length) continue
      const turn = placeTurn(parts, scope, kept)
      const { tool } = parts[0]!
      if (turn.day === today || !inRange(turn.day) || (saved.has(turn.day) && !joined.get(turn.day)?.some(part => part.tool === tool && part.live))) continue
      work.push(turn)
      if (!joined.has(turn.day)) night.push({ day: turn.day, tool })
    }
    return { work, counted, landed: [], night }
  }
  if (logs.length) work.push(...plainWork(run, scope).filter(row => fromLogs.has(row.day)))
  const turns = oddTurns(run, scope)
  for (const parts of turns) {
    // Chosen days pick days. They do not cut a turn, which counts whole on its day.
    const turn = placeTurn(parts, scope, parts)
    counted.add(turn.day)
    if (inRange(turn.day) && (fromLogs.has(turn.day) || !isActive(slices.get(turn.day)?.get(tool)))) work.push(turn)
  }
  // The daily history does cut turns at the chosen days.
  const landed = turns.flatMap(parts => {
    const kept = parts.filter(part => inRange(part.day))
    return kept.length ? [placeTurn(parts, { ...scope, from, to }, kept).day] : []
  })
  return { work, counted, landed, night: [] }
}

function dailyHistory(set: DaySet, models: Map<number, ModelRow[]>, landed: number[], since: number): MenubarPayload['history']['daily'] | undefined {
  // For all tools the history is the saved days as they are, then today.
  const days: Array<Sums & { day: number; live?: Day }> = set.days.map(day =>
    day.source === 'joined' ? set.saved.get(day.day) : { ...day, ...(day.source === 'logs' ? { live: day } : {}) }).filter(day => day !== undefined)
  const seen = new Set(set.days.map(day => day.day))
  for (const day of new Set(landed)) if (!seen.has(day)) days.push({ day, ...noSums() })
  const daily: MenubarPayload['history']['daily'] = []
  for (const day of days.sort((a, b) => a.day - b.day)) {
    if (day.day < since) continue
    const merged = new Map<string, MenubarPayload['history']['daily'][number]['topModels'][number] & { rawModels: string[] }>()
    for (const row of day.live ? liveModels(day.live) : models.get(day.day) ?? []) {
      if (row.raw === SYNTHETIC) continue
      const name = modelRowKey(row.raw)
      let model = merged.get(name)
      if (!model) merged.set(name, model = { name, cost: 0, savingsUSD: 0, calls: 0, inputTokens: 0, outputTokens: 0, rawModels: [] })
      model.cost += row.cost
      model.savingsUSD += row.savings
      model.calls += row.calls
      model.inputTokens += row.input
      model.outputTokens += row.output
      if (!model.rawModels.includes(row.raw)) model.rawModels.push(row.raw)
    }
    const ranked = [...merged.values()].sort((a, b) => b.cost - a.cost)
    // Level models of a live day keep the order in which its sessions meet them, and the store does not know it.
    if (day.live && ranked.slice(0, 6).some((model, i) => i > 0 && level(ranked[i - 1]!.cost, model.cost))) return undefined
    daily.push({
      date: dayText(day.day), cost: day.cost, savingsUSD: day.savings, calls: day.calls, inputTokens: day.input, outputTokens: day.output,
      cacheReadTokens: day.cacheRead, cacheWriteTokens: day.cacheWrite,
      topModels: ranked.slice(0, 5).map(({ rawModels, ...model }) => ({ ...model, ...(rawModels.length > 1 ? { rawModels } : {}) })),
    })
  }
  return daily.slice(-BACKFILL_DAYS)
}

type ToolTotal = { cost: number; calls: number; hasUsage: boolean; input?: number; output?: number; sessions?: number; cacheRead?: number; cacheReadUnknown?: boolean }

/** The parts of a day under the tools they are shown as: some tools are read by several readers. */
function partsByTool(parts: Day['parts'], shown: (reader: number) => number): Day['parts'] {
  const byTool = new Map<number, Day['parts'][number][1]>()
  for (const [reader, slice] of parts) {
    const had = byTool.get(shown(reader))
    const sum = (a: number | null, b: number | null) => (a ?? 0) + (b ?? 0)
    byTool.set(shown(reader), !had ? slice : {
      calls: had.calls + slice.calls, cost: had.cost + slice.cost, savings: had.savings + slice.savings, sessions: sum(had.sessions, slice.sessions),
      input: sum(had.input, slice.input), output: sum(had.output, slice.output), cacheWrite: sum(had.cacheWrite, slice.cacheWrite),
      cacheRead: [had, slice].some(part => part.cacheRead === null && hasUsage(part)) ? null : sum(had.cacheRead, slice.cacheRead),
    })
  }
  return [...byTool]
}

/** The reader that has the name of the tool. */
const shownIn = (set: DaySet) => {
  const ids = new Map([...set.tools].map(([id, { name }]) => [name, id]))
  return (reader: number) => ids.get(toolOf(set.tools.get(reader)!.name)) ?? reader
}

/** Tools in the order the days of the period name them, then the installed ones without usage. */
function toolRows(run: Run, set: DaySet, estimated: Map<number, number>, partial: boolean, night: LiveWork['night']): Current['providerDetails'] | undefined {
  const totals = new Map<number, ToolTotal>()
  const shown = shownIn(set)
  const ofTool = (sums: Map<number, number>, tool: number) => [...sums].reduce((sum, [reader, n]) => shown(reader) === tool ? sum + n : sum, 0)
  const early = new Map<number, number>()
  for (const { day, tool } of night) early.set(shown(tool), Math.min(day, early.get(shown(tool)) ?? day))
  for (const day of set.days) {
    if (!set.inRange(day.day)) continue
    const parts = partsByTool(day.parts, shown)
    const before = [...early].filter(([id, first]) => first < day.day && !totals.has(id)).sort((a, b) => a[1] - b[1])
    if (new Set(before.map(([, first]) => first)).size < before.length) return undefined
    for (const [id] of before) totals.set(id, { cost: 0, calls: 0, hasUsage: false })
    if (!day.sure && parts.filter(([id]) => !totals.has(id)).length > 1) return undefined
    for (const [id, slice] of parts) {
      let total = totals.get(id)
      if (!total) totals.set(id, total = { cost: 0, calls: 0, hasUsage: false })
      total.cost += slice.cost
      total.calls += slice.calls
      total.hasUsage ||= hasUsage(slice)
      if (slice.input !== null) total.input = (total.input ?? 0) + slice.input
      if (slice.output !== null) total.output = (total.output ?? 0) + slice.output
      if (slice.sessions !== null) total.sessions = Math.max(total.sessions ?? 0, slice.sessions)
      if (slice.cacheRead !== null) total.cacheRead = (total.cacheRead ?? 0) + slice.cacheRead
      else if (hasUsage(slice)) total.cacheReadUnknown = true
    }
  }
  const rows: Current['providerDetails'] = [...totals].map(([id, total]) => {
    const { name, label } = set.tools.get(id)!
    const live = ofTool(set.sessions.total, id)
    const guessed = ofTool(estimated, id)
    let sessions = total.sessions
    if (!partial) sessions = live > 0 || sessions !== undefined ? live : undefined
    else if (live > 0 || sessions !== undefined) sessions = Math.max(live, sessions ?? 0)
    else if (total.cost > 0) sessions = 0
    return {
      id: name, label, cost: total.cost, calls: total.calls, hasUsage: total.hasUsage,
      ...(total.input === undefined ? {} : { inputTokens: total.input }),
      ...(total.output === undefined ? {} : { outputTokens: total.output }),
      ...(sessions === undefined ? {} : { sessions, sessionCountBasis: partial ? 'partial' as const : 'identity' as const }),
      ...(total.cacheRead === undefined || total.cacheReadUnknown ? {} : { cacheReadTokens: total.cacheRead }),
      ...(guessed ? { estimatedCostUSD: guessed } : {}),
    }
  })
  for (const { reader, label } of run<{ reader: string; label: string }>(`SELECT p.name AS reader, p.display_name AS label
      FROM report_installed i JOIN providers p ON p.name = i.name ORDER BY i.position`)) {
    const id = toolOf(reader)
    if (!rows.some(row => row.id === id)) rows.push({ id, label, cost: 0, calls: 0, hasUsage: false })
  }
  return rows
}

/** What local models saved, from the calls that saved something. */
function localSavings(run: Run, set: DaySet): Current['localModelSavings'] | undefined {
  const none = { totalUSD: 0, calls: 0, byModel: [], byProvider: [] }
  if (!set.live.some(row => row.savings > 0)) return none
  const { scope } = set
  type Row = { tool: number; model: number; route: string; baseline: number | null; calls: number; cost: number; savings: number; input: number; output: number; thinking: number }
  const byModel = new Map<string, Current['localModelSavings']['byModel'][number]>()
  const byTool = new Map<string, Current['localModelSavings']['byProvider'][number]>()
  const total = { ...none }
  for (const row of run<Row>(`SELECT c.provider_id AS tool, c.model_id AS model, coalesce(c.route, '') AS route, c.savings_baseline_model_id AS baseline,
      ${requests} AS calls, sum(c.cost_usd) AS cost,
      sum(c.savings_usd) AS savings, sum(c.input_tokens) AS input, sum(c.output_tokens) AS output, sum(c.reasoning_tokens) AS thinking
    FROM ${savingCalls(scope)} GROUP BY 1, 2, 3, 4`, scopeArgs(scope))) {
    const tool = set.tools.get(row.tool)!
    const name = modelRowKey(set.models.get(row.model)!, row.route || null)
    const baselineModel = row.baseline === null ? '' : set.models.get(row.baseline)!
    let model = byModel.get(name)
    if (!model) byModel.set(name, model = { name, calls: 0, actualUSD: 0, savingsUSD: 0, baselineModel, inputTokens: 0, outputTokens: 0 })
    // The report names the baseline its sessions meet first.
    if (model.baselineModel !== baselineModel) return undefined
    model.calls += row.calls
    model.actualUSD += row.cost
    model.savingsUSD += row.savings
    model.inputTokens += row.input
    model.outputTokens += row.output + (tool.thinkingInOutput ? 0 : row.thinking)
    const shown = toolOf(tool.name)
    let own = byTool.get(shown)
    if (!own) byTool.set(shown, own = { name: shown, calls: 0, savingsUSD: 0 })
    own.calls += row.calls
    own.savingsUSD += row.savings
    total.totalUSD += row.savings
    total.calls += row.calls
  }
  const ranked = <T extends { name: string; savingsUSD: number }>(rows: Map<string, T>) =>
    [...rows.values()].sort((a, b) => b.savingsUSD - a.savingsUSD || byText(a.name, b.name))
  if (unranked(ranked(byModel), row => row.savingsUSD) || unranked(ranked(byTool), row => row.savingsUSD)) return undefined
  return { ...total, byModel: ranked(byModel).slice(0, 5), byProvider: ranked(byTool).slice(0, 5) }
}

/** Runs inside the caller's read transaction, with prices and settings loaded. It leaves out optimize findings, other Claude
 *  configs, identities and plugin sections, which the caller adds. */
export function fastHeadline(db: DatabaseSync, request: StatusRequest & { label: string }): FastHeadline | undefined {
  const now = new Date()
  const run = runner(db)
  const scope = resolveScope(run, request, now)
  if (!scope || scope.tool === NO_TOOL) return undefined
  const { tool, from, to, today } = scope
  const since = daysAgo(now, BACKFILL_DAYS)
  const set = readDays(run, scope, Math.min(from, since), true)
  if (set.lacking) return undefined
  // A tool can write a time that is still to come. The old way leaves such a call out until then.
  const last = run<{ last: number | null }>(`SELECT max(d.last_ts) AS last FROM day_totals d WHERE ${inScope(oneDay(scope, today), 'd')}`, scopeArgs(oneDay(scope, today)))[0]!.last
  if (last !== null && last > now.getTime()) return undefined
  const period = set.days.filter(day => set.inRange(day.day))
  const past = period.filter(day => day.day !== today)
  const sums = noSums()
  for (const day of period) addSums(sums, day)

  // A saved day does not name its sessions, so the count is the larger of the live sessions and the busiest saved day.
  const partial = past.some(day => day.carried || hasUsage(day) || day.parts.some(([, slice]) => hasUsage(slice)))
  const live = [...set.sessions.total.values()].reduce((sum, n) => sum + n, 0)
  const sessions = partial ? Math.max(live, ...past.map(day => day.sessions)) : live
  const sessionCountBasis = partial ? 'partial' as const : 'identity' as const

  // What only the logs hold: estimates, where the money came from, prices and credits.
  const inSessions = new Map<string, Sums & { model: string; estimated: number; tokens: number }>()
  const estimated = new Map<number, number>()
  const basis = { recorded: 0, calculated: 0, estimated: 0, included: 0, unpriced: 0 }
  let codexCredits = 0
  for (const row of set.live) {
    let model = inSessions.get(row.inSession)
    if (!model) inSessions.set(row.inSession, model = { ...noSums(), model: row.inSession, estimated: 0, tokens: 0 })
    addSums(model, row)
    model.estimated += row.estimated
    model.tokens += row.input + row.reported + row.cacheRead + row.cacheWrite
    estimated.set(row.tool, (estimated.get(row.tool) ?? 0) + row.estimated)
    codexCredits += row.credits ?? 0
    for (const key of Object.keys(basis) as Array<keyof typeof basis>) basis[key] += row[key]
  }
  const based = Object.values(basis).reduce((sum, usd) => sum + usd, 0)
  const costBasis = Object.fromEntries(Object.entries(basis).filter(([, usd]) => usd > 0).map(([key, usd]) => [key, usd / based])) as Current['costBasis']
  const unpricedModels = findUnpricedModels(inSessions.values())
  const costBearing = [...inSessions].reduce((sum, [name, model]) => sum + (name === SYNTHETIC || isExpectedFreeModel(name) ? 0 : model.calls), 0)

  const { work, counted, landed, night } = liveWork(run, set)
  const saved = savedDetails(run, set, Math.min(from, since), counted)
  const byKey = new Map<string, ModelRow>()
  for (const row of [...period.flatMap(day => day.source === 'logs' ? liveModels(day) : day.source === 'saved' ? saved.models.get(day.day) ?? [] : []), ...saved.joined]) {
    let model = byKey.get(row.raw)
    if (!model) byKey.set(row.raw, model = { ...noSums(), raw: row.raw })
    addSums(model, row)
  }
  const merged = new Map<string, Sums & { name: string; estimated: number }>()
  for (const row of [...byKey.values()].sort((a, b) => b.cost - a.cost || byText(a.raw, b.raw))) {
    if (row.raw === SYNTHETIC) continue
    const name = modelRowKey(row.raw)
    let model = merged.get(name)
    if (!model) merged.set(name, model = { ...noSums(), name, estimated: 0 })
    addSums(model, row)
    model.estimated += inSessions.get(row.raw)?.estimated ?? 0
  }
  const models = [...merged.values()].sort((a, b) => b.cost - a.cost)

  const byCategory = new Map<string, WorkRow>()
  for (const row of [...saved.work, ...work]) {
    let kind = byCategory.get(row.category)
    if (!kind) byCategory.set(row.category, kind = { category: row.category, turns: 0, cost: 0, savings: 0, edits: 0, oneShots: 0 })
    for (const key of ['turns', 'cost', 'savings', 'edits', 'oneShots'] as const) kind[key] += row[key]
  }
  const activities = [...byCategory.values()].sort((a, b) => b.cost - a.cost || byText(a.category, b.category))
  if (unranked(models, model => model.cost) || unranked(activities, kind => kind.cost)) return undefined
  const edits = activities.reduce((sum, kind) => sum + kind.edits, 0)
  const oneShots = activities.reduce((sum, kind) => sum + kind.oneShots, 0)

  const localModelSavings = localSavings(run, set)
  const daily = dailyHistory(set, saved.models, landed, since)
  const providerDetails = tool ? [oneToolRow(set, sums, sessions, sessionCountBasis, estimated.get(tool))] : toolRows(run, set, estimated, partial, night)
  if (!localModelSavings || !daily || !providerDetails) return undefined
  if (!tool && !scope.days && from === today) {
    const codex = providerDetails.find(row => row.id === 'codex')
    if (codex && !codex.hasUsage && !codex.calls && !codex.cost) {
      const last = run<{ day: number | null }>(`SELECT max(d.day) AS day FROM saved_days d JOIN providers p ON p.id = d.provider_id
        WHERE p.name = 'codex' AND d.calls > 0 AND d.day >= :week AND d.day < :today`, { week: daysAgo(now, 7), today })[0]!.day
      if (last) codex.lastRecordedDay = dayText(last)
    }
  }

  const { code, symbol, rate } = getCurrency()
  return {
    generated: now.toISOString(),
    current: {
      label: request.label,
      cost: sums.cost,
      calls: sums.calls,
      sessions,
      sessionCountBasis,
      oneShotRate: edits ? oneShots / edits : null,
      inputTokens: sums.input,
      outputTokens: sums.output,
      cacheReadTokens: sums.cacheRead,
      cacheWriteTokens: sums.cacheWrite,
      cacheHitPercent: sessionCacheHitPercent(sums.input, sums.cacheRead, sums.cacheWrite) ?? 0,
      codexCredits,
      estimatedCostUSD: basis.estimated,
      ...(based > 0 ? { costBasis } : {}),
      topActivities: activities.slice(0, 20).map(kind => ({
        name: CATEGORY_LABELS[kind.category as TaskCategory] ?? kind.category,
        cost: kind.cost, savingsUSD: kind.savings, turns: kind.turns, oneShotRate: kind.edits ? kind.oneShots / kind.edits : null, rawCategory: kind.category,
      })),
      topModels: models.map(model => ({
        name: model.name, cost: model.cost, calls: model.calls, savingsUSD: model.savings, savingsBaselineModel: '', estimatedCostUSD: model.estimated,
        inputTokens: model.input, outputTokens: model.output, cacheReadTokens: model.cacheRead, cacheWriteTokens: model.cacheWrite,
      })),
      unpricedModels,
      localModelSavings,
      providers: Object.fromEntries(providerDetails.map(row => [row.label.toLowerCase(), row.cost])),
      providerDetails,
      pricingCoverage: computePricingCoverage(costBearing, unpricedModels.reduce((sum, model) => sum + model.calls, 0)),
    },
    history: { daily },
    currency: { code, symbol, rate },
    ...(tool || scope.days ? {} : { periodTotals: periodTotals(set) }),
    ...(tool ? {} : { streak: streak(set, now) }),
    liveSessions: buildLiveSessions(readLiveInputs(db), now.getTime()),
  }
}

function oneToolRow(set: DaySet, sums: Sums, sessions: number, sessionCountBasis: 'partial' | 'identity', estimated: number | undefined): Current['providerDetails'][number] {
  const slices = set.days.filter(day => set.inRange(day.day)).flatMap(day => day.parts.map(([, slice]) => slice))
  const reads = slices.filter(slice => slice.cacheRead !== null)
  const { name, label } = set.tools.get(shownIn(set)(set.scope.tool))!
  return {
    id: name, label, cost: sums.cost, calls: sums.calls, hasUsage: hasUsage({ ...sums, sessions }),
    inputTokens: sums.input, outputTokens: sums.output, sessions, sessionCountBasis,
    ...(reads.length && !slices.some(slice => slice.cacheRead === null && hasUsage(slice)) ? { cacheReadTokens: reads.reduce((sum, slice) => sum + slice.cacheRead!, 0) } : {}),
    ...(estimated ? { estimatedCostUSD: estimated } : {}),
  }
}

/** The headline periods inside the range, all of them ending today. */
function periodTotals(set: DaySet): MenubarPayload['periodTotals'] {
  const totals: NonNullable<MenubarPayload['periodTotals']> = {}
  for (const period of HEADLINE_PERIODS) {
    const start = dayKey(getDateRange(period).range.start)
    if (start < set.scope.from) continue
    const sums = noSums()
    for (const day of set.days) if (day.day >= start) addSums(sums, day)
    totals[period] = {
      cost: sums.cost, calls: sums.calls, inputTokens: sums.input, outputTokens: sums.output, cacheReadTokens: sums.cacheRead, cacheWriteTokens: sums.cacheWrite,
    }
  }
  return totals
}

function streak(set: DaySet, now: Date): number {
  const today = set.days.find(day => day.day === set.scope.today)
  const active = new Set([...set.saved.values(), ...(today ? [today] : [])].filter(day => day.cost > 0 || day.calls > 0).map(day => day.day))
  let length = 0
  for (let ago = active.has(set.scope.today) ? 0 : 1; active.has(daysAgo(now, ago)); ago++) length++
  return length
}
