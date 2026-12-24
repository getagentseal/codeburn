/** The stored sums (section 5 of db-schema.ts) and the step that keeps
 * them right. The writer runs the step in the transaction that changes the base
 * rows, so no reader meets base rows of one write beside summaries of another. */
import { createHash } from 'node:crypto'
import { each } from './rows.js'
import type { DatabaseSync, StatementSync } from 'node:sqlite'
import { codexCredits } from '../codex-credits.js'
import { DAILY_CACHE_VERSION, currentTzKey } from '../daily-cache.js'
import {
  billedCostsFor, cacheWriteCostPerToken, fallbackRawModelDisplayName, findUnpricedModels, getFlatRateModelsConfigHash,
  getLocalModelSavingsConfigHash, getModelAliasesConfigHash, getModelCosts, getModelRoute, getPriceOverridesConfigHash,
  getRouteById, getShortModelName, isExpectedFreeModel, modelPriceKey, modelRowKey, pricingModelAt, routeSuffix,
  sanitizeModelForDisplay,
} from '../models.js'
import { classifyPeak, peakBillingKind } from '../peak-hours.js'

/** Raise when the rows below are worked out differently, also by what they are worked out with: the credits, the peak
 * hours, and the names and routes of models. A new version of the package alone fills nothing again. */
export const STORE_VERSION = 1

const STAMP = 'store:stamp'
const SYNTHETIC = '<synthetic>'
// The turn-planning tools of compare-stats.ts.
const PLAN_TOOLS = ['TaskCreate', 'TaskUpdate', 'TodoWrite', 'EnterPlanMode', 'ExitPlanMode']

type Value = number | string | null
type Row = Record<string, Value>
type TableName = 'session_day' | 'turn_parts'
const KEYS: Record<TableName, string[]> = {
  session_day: ['day', 'session_id', 'record', 'project_id', 'model_id', 'git_branch', 'route', 'category', 'skill', 'billing', 'turn_kind'],
  turn_parts: ['day', 'turn_id', 'model_id'],
}
const TOTALS_KEY = ['day', 'provider_id', 'project_id', 'model_id', 'route', 'category', 'agent', 'billing', 'turn_kind']
const TOTALS_HOW: Record<string, string> = { first_ts: 'min', first_call_id: 'min', last_ts: 'max', baseline_model_id: 'max', credits_unrated: 'max' }

/** Everything the rows were computed with. A reader in another process works
 * it out for itself, so a store filled under other prices, settings, time zone
 * or code is not ready for it. Of the price list only the models the rows are
 * for count, so a model that a write brings asks for no other row again. */
export function storeStamp(db: DatabaseSync): string {
  const models = db.prepare('SELECT m.name FROM model_labels l JOIN models m ON m.id = l.model_id UNION SELECT name FROM model_names').all()
  return createHash('sha256').update(JSON.stringify([
    STORE_VERSION, DAILY_CACHE_VERSION, currentTzKey(), modelPriceKey(models.map(m => String(m.name))),
    getPriceOverridesConfigHash(), getModelAliasesConfigHash(), getFlatRateModelsConfigHash(), getLocalModelSavingsConfigHash(),
  ])).digest('hex')
}

/** True only when the tables exist and were filled under the current stamp. */
export function storeReady(db: DatabaseSync): boolean {
  try {
    const row = db.prepare(`SELECT (SELECT count(*) FROM sqlite_schema WHERE type = 'table'
      AND name IN ('session_day', 'day_totals', 'turn_parts', 'model_labels', 'model_names')) AS tables,
      (SELECT value FROM state WHERE key = ?) AS stamp`).get(STAMP)
    return row?.tables === 5 && row.stamp === storeStamp(db)
  } catch {
    return false
  }
}

/** What a label needs from the provider registry, which loads asynchronously. */
export type StoreNames = {
  display: Map<string, (model: string) => string>
  foldKey: (model: string, routeId: string | null) => string
}

/** Load before the write transaction, after every provider of the write has its row. */
export async function loadStoreNames(db: DatabaseSync): Promise<StoreNames> {
  const { getProvider } = await import('../providers/index.js')
  const { modelFoldKey } = await import('../models-report.js')
  const display = new Map<string, (model: string) => string>()
  for (const { name } of db.prepare('SELECT name FROM providers').all() as Array<{ name: string }>) {
    const provider = await getProvider(name).catch(() => undefined)
    if (provider) display.set(name, model => provider.modelDisplayName(model))
  }
  return { display, foldKey: modelFoldKey }
}

type Table = { columns: string[]; key: string[]; ofSession: StatementSync; put: StatementSync; drop: StatementSync }
export type StoreContext = {
  db: DatabaseSync
  names: StoreNames
  synthetic: number
  provider: (id: number) => { name: string; inOutput: boolean }
  model: (id: number) => string
  peakKind: Map<string, ReturnType<typeof peakBillingKind>>
  tables: Record<TableName, Table>
  /** The turns of a session with a call at or after a time and a day. */
  turnsSince: StatementSync
  turns: StatementSync
  calls: StatementSync
  tools: StatementSync
  /** The same two for a list of turns. */
  since: { calls: StatementSync; tools: StatementSync }
  /** Days whose session_day rows changed, and the labels those rows need or may have left behind. */
  days: Set<number>
  seen: Map<string, Row>
  gone: Map<string, Row>
}

const columnsOf = (db: DatabaseSync, table: string): string[] =>
  (db.prepare(`SELECT name FROM pragma_table_info(?) ORDER BY cid`).all(table) as Array<{ name: string }>).map(c => c.name)

function table(db: DatabaseSync, name: TableName): Table {
  const columns = columnsOf(db, name)
  const key = KEYS[name]
  return {
    columns, key,
    ofSession: db.prepare(`SELECT * FROM ${name} WHERE session_id = ? AND day >= ?`),
    put: db.prepare(`INSERT OR REPLACE INTO ${name} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`),
    drop: db.prepare(`DELETE FROM ${name} WHERE ${key.map(k => `${k} = ?`).join(' AND ')}`),
  }
}

/** Statements and lookups for one step. Open it inside the write transaction, after the base rows are in. */
export function storeContext(db: DatabaseSync, names: StoreNames): StoreContext {
  const providers = new Map<number, { name: string; inOutput: boolean }>()
  const providerRow = db.prepare('SELECT name, reasoning_in_output FROM providers WHERE id = ?')
  const models = new Map<number, string>()
  const modelRow = db.prepare('SELECT name FROM models WHERE id = ?')
  return {
    db, names,
    synthetic: Number(db.prepare('SELECT id FROM models WHERE name = ?').get(SYNTHETIC)?.id ?? -1),
    provider: id => {
      let found = providers.get(id)
      if (!found) {
        const row = providerRow.get(id)!
        providers.set(id, found = { name: String(row.name), inOutput: row.reasoning_in_output === 1 })
      }
      return found
    },
    model: id => {
      let name = models.get(id)
      if (name === undefined) models.set(id, name = String(modelRow.get(id)!.name))
      return name
    },
    peakKind: new Map(),
    tables: { session_day: table(db, 'session_day'), turn_parts: table(db, 'turn_parts') },
    turnsSince: db.prepare('SELECT json_group_array(DISTINCT turn_id) AS ids FROM calls WHERE session_id = ? AND ts >= ? AND day >= ?'),
    turns: db.prepare(`SELECT id, record, project_id, ordinal, ts, day, coalesce(category, '') AS category, coalesce(sub_category, '') AS skill,
      coalesce(git_branch, '') AS branch, counted, has_edits, retries FROM turns WHERE session_id = :session AND (:some IS NULL OR id IN (SELECT value FROM json_each(:some))) ORDER BY ordinal`),
    ...callStatements(db, 'c.session_id = ?'),
    since: callStatements(db, 'c.turn_id IN (SELECT value FROM json_each(?))'),
    days: new Set(), seen: new Map(), gone: new Map(),
  }
}

const callStatements = (db: DatabaseSync, which: string): { calls: StatementSync; tools: StatementSync } => ({
  calls: db.prepare(`SELECT id, turn_id, day, model_id, provider_id, ts, supplementary, request_count, coalesce(route, '') AS route,
    coalesce(billing, '') AS billing, effort, input_tokens, output_tokens, reasoning_tokens, cache_write_tokens, cache_write_1h_tokens,
    cache_read_tokens, cached_input_tokens, web_search_requests, cost_usd, cost_basis, list_cost_usd, estimated_cost_usd, savings_usd,
    savings_baseline_model_id, speed, has_agent_spawn, has_plan_mode FROM calls c WHERE ${which} AND counted = 1 ORDER BY id`),
  tools: db.prepare(`SELECT k.call_id, count(*) AS tools, max(k.tool IN (${PLAN_TOOLS.map(() => '?').join(', ')})) AS plan
    FROM calls c CROSS JOIN tool_calls k ON k.call_id = c.id AND k.kind = 'name' WHERE ${which} AND c.counted = 1 GROUP BY k.call_id`),
})

type TurnRow = {
  id: number; record: number; project_id: number; ordinal: number; ts: number; day: number; category: string; skill: string; branch: string
  counted: number; has_edits: number; retries: number
}
type CallRow = {
  id: number; turn_id: number; day: number; model_id: number; provider_id: number; ts: number; supplementary: number; request_count: number
  route: string; billing: string; effort: string | null; input_tokens: number; output_tokens: number; reasoning_tokens: number
  cache_write_tokens: number; cache_write_1h_tokens: number; cache_read_tokens: number; cached_input_tokens: number; web_search_requests: number
  cost_usd: number; cost_basis: string; list_cost_usd: number | null; estimated_cost_usd: number; savings_usd: number
  savings_baseline_model_id: number | null; speed: string; has_agent_spawn: number; has_plan_mode: number
}
/** A call with what the rows add up: its weight, the output and cache read a report shows, its tool use. */
type Call = CallRow & { weight: number; shown: number; read: number; fast: number; plan: number; tools: number }
type Turn = TurnRow & { calls: Call[]; days: number[]; anchor?: Call; kind: number; row?: DayRow }

const dayRow = (sessionId: number, t: Turn, x: Call) => ({
  day: x.day, session_id: sessionId, record: t.record, project_id: t.project_id, model_id: x.model_id, git_branch: t.branch, route: x.route,
  category: t.category, skill: t.skill, billing: x.billing, turn_kind: t.kind, provider_id: x.provider_id,
  calls: 0, cost_usd: 0, savings_usd: 0, input_tokens: 0, output_tokens: 0, reasoning_tokens: 0, cache_write_tokens: 0,
  cache_read_tokens: 0, cached_input_tokens: 0, cache_read_shown: 0,
  turns: 0, continued_turns: 0, edit_turns: 0, one_shot_turns: 0, retries: 0, turn_cost_usd: 0, edit_cost_usd: 0,
  retried_edit_cost_usd: 0, spawns: 0, plan_turns: 0, tools: 0, fast_calls: 0,
  first_ts: x.ts, last_ts: x.ts, first_call_id: x.id, first_ordinal: t.ordinal,
  cost_recorded_usd: 0, cost_calculated_usd: 0, cost_estimated_usd: 0, cost_included_usd: 0, cost_unpriced_usd: 0, list_cost_usd: 0,
  baseline_model_id: null as number | null, requests: 0, cache_write_1h_tokens: 0, web_search_requests: 0, effort_calls: 0, no_effort_calls: 0,
  effort_min: null as string | null, effort_max: null as string | null, credits: null as number | null, credits_unrated: 0,
  peak_cost_usd: 0, off_peak_cost_usd: 0, peak_calls: 0, off_peak_calls: 0,
  audit_input_usd: 0, audit_output_usd: 0, audit_cache_write_usd: 0, audit_cache_read_usd: 0, audit_web_usd: 0,
})
type DayRow = ReturnType<typeof dayRow>

const partRow = (sessionId: number, t: Turn, x: Call, day: number, anchor: number, firstCallTs: number) => ({
  day, turn_id: t.id, model_id: x.model_id, odd: t.kind === 2 ? 1 : 0, anchor: x.model_id === anchor ? 1 : 0, provider_id: x.provider_id,
  session_id: sessionId, record: t.record, project_id: t.project_id, ordinal: t.ordinal, message_day: t.day, first_day: t.days[0]!,
  last_day: t.days[t.days.length - 1]!, category: t.category, skill: t.skill, counted: t.counted, has_edits: t.has_edits,
  one_shot: t.counted && t.has_edits && t.retries === 0 ? 1 : 0, retries: t.retries, turn_ts: t.ts, first_call_ts: firstCallTs,
  first_ts: x.ts, last_ts: x.ts, first_call_id: x.id, first_real_id: null as number | null,
  real_calls: 0, calls: 0, cost_usd: 0, real_cost_usd: 0, savings_usd: 0, input_tokens: 0, output_shown: 0, cache_read_tokens: 0,
  cache_write_tokens: 0, reported: 0, spawns: 0, planned: 0, tools: 0, fast_calls: 0,
})

/** The five parts of a call's price at today's rates, as the audit report works them out. */
function auditParts(model: string, provider: string, iso: string, x: Call): [number, number, number, number, number] {
  const priced = pricingModelAt(model, iso)
  const rates = getModelCosts(priced)
  if (!rates) return [0, 0, 0, 0, 0]
  const tier = billedCostsFor(priced, x.input_tokens + x.read + x.cache_write_tokens, provider) ?? rates
  return [x.input_tokens * tier.inputCostPerToken, x.shown * tier.outputCostPerToken, x.cache_write_tokens * cacheWriteCostPerToken(priced, tier),
    x.read * tier.cacheReadCostPerToken, x.web_search_requests * rates.webSearchCostPerRequest]
}

/** Every session_day and turn_parts row of one session, from that session's base rows alone. `since`: only those of that
 * day and later. A turn that reaches into them is read whole. */
export function sessionRows(c: StoreContext, sessionId: number, since?: number): Record<TableName, Row[]> {
  const syn = c.synthetic
  const turns: Turn[] = []
  const byId = new Map<number, Turn>()
  // Days are local, so the first call of one can be up to 14 hours before that day in UTC.
  const some = since === undefined ? null
    : String(c.turnsSince.get(sessionId, Date.UTC(Math.trunc(since / 10_000), Math.trunc(since / 100) % 100 - 1, since % 100) - 15 * 3_600_000, since)!['ids'])
  const { calls, tools: toolsOf } = some === null ? c : c.since
  for (const r of each(c.turns, { session: sessionId, some }) as unknown as Iterable<TurnRow>) {
    const t: Turn = { ...r, calls: [], days: [], kind: 2 }
    turns.push(t)
    byId.set(t.id, t)
  }
  const tools = new Map<number, { tools: number; plan: number }>()
  for (const r of each(toolsOf, ...PLAN_TOOLS, some ?? sessionId)) tools.set(Number(r['call_id']), { tools: Number(r['tools']), plan: Number(r['plan']) })
  for (const r of each(calls, some ?? sessionId) as unknown as Iterable<CallRow>) {
    const t = byId.get(r.turn_id)
    if (!t) continue
    const used = tools.get(r.id)
    t.calls.push({
      ...r,
      weight: r.supplementary === 1 ? 0 : r.request_count > 0 ? Math.trunc(r.request_count) : 1,
      shown: c.provider(r.provider_id).inOutput ? r.output_tokens : r.output_tokens + r.reasoning_tokens,
      read: Math.max(r.cache_read_tokens, r.cached_input_tokens),
      fast: r.speed === 'fast' ? 1 : 0, plan: r.has_plan_mode || (used?.plan ?? 0), tools: used?.tools ?? 0,
    })
  }
  // A turn is plain (1, or 0 when its first real call has no real model) when all its calls fall on the day
  // of its message and that call's model is the model that carries it. Any other turn is odd (2).
  for (const t of turns) {
    if (!t.calls.length) continue
    t.days = [...new Set(t.calls.map(x => x.day))].sort((a, b) => a - b)
    const first = t.calls.find(x => x.supplementary === 0)
    t.anchor = t.calls.find(x => x.model_id !== syn) ?? t.calls[0]!
    t.kind = t.days.length > 1 || t.days[0] !== t.day ? 2 : !first || first.model_id === syn ? 0 : first.model_id === t.anchor.model_id ? 1 : 2
  }

  const days = new Map<string, DayRow>()
  for (const t of turns) {
    if (!t.calls.length) continue
    const turnKey = [t.record, t.project_id, t.branch, t.category, t.skill, t.kind].join('\0')
    let cost = 0, real = 0, spawns = 0, plan = 0, used = 0, fast = 0
    for (const x of t.calls) {
      const key = [x.day, x.model_id, x.route, x.billing, turnKey].join('\0')
      let r = days.get(key)
      if (!r) days.set(key, r = dayRow(sessionId, t, x))
      if (x === t.anchor) t.row = r
      r.calls += x.weight; r.cost_usd += x.cost_usd; r.savings_usd += x.savings_usd
      r.input_tokens += x.input_tokens; r.output_tokens += x.output_tokens; r.reasoning_tokens += x.reasoning_tokens
      r.cache_write_tokens += x.cache_write_tokens; r.cache_read_tokens += x.cache_read_tokens
      r.cached_input_tokens += x.cached_input_tokens; r.cache_read_shown += x.read
      if (x.ts < r.first_ts) r.first_ts = x.ts
      if (x.ts > r.last_ts) r.last_ts = x.ts
      if (x.id < r.first_call_id) r.first_call_id = x.id
      if (t.ordinal < r.first_ordinal) r.first_ordinal = t.ordinal
      r.cost_estimated_usd += x.estimated_cost_usd
      if (x.cost_basis === 'recorded') r.cost_recorded_usd += x.cost_usd
      else if (x.cost_basis === 'included') r.cost_included_usd += x.cost_usd
      else if (x.cost_basis === 'unpriced') r.cost_unpriced_usd += x.cost_usd
      else r.cost_calculated_usd += x.cost_basis === 'estimated' ? Math.max(x.cost_usd - x.estimated_cost_usd, 0) : x.cost_usd
      r.list_cost_usd += x.list_cost_usd ?? x.cost_usd
      const baseline = x.savings_baseline_model_id
      if (baseline !== null && (r.baseline_model_id === null || baseline > r.baseline_model_id)) r.baseline_model_id = baseline
      r.requests += x.request_count; r.cache_write_1h_tokens += x.cache_write_1h_tokens; r.web_search_requests += x.web_search_requests
      if (x.supplementary === 0) {
        if (x.effort === null) r.no_effort_calls++
        else {
          r.effort_calls++
          if (r.effort_min === null || x.effort < r.effort_min) r.effort_min = x.effort
          if (r.effort_max === null || x.effort > r.effort_max) r.effort_max = x.effort
        }
      }
      const provider = c.provider(x.provider_id).name, model = c.model(x.model_id), iso = new Date(x.ts).toISOString()
      if (provider === 'codex') {
        const credits = codexCredits(model, { inputTokens: x.input_tokens, cachedReadTokens: x.read, outputTokens: x.shown }, iso)
        if (credits === null) r.credits_unrated = 1
        else r.credits = (r.credits ?? 0) + credits
      }
      const peakKey = `${x.provider_id}\0${x.model_id}`
      let kind = c.peakKind.get(peakKey)
      if (kind === undefined) c.peakKind.set(peakKey, kind = peakBillingKind(provider, model))
      if (kind) {
        const peak = classifyPeak(provider, model, iso)
        if (peak === 'peak') { r.peak_cost_usd += x.cost_usd; r.peak_calls += x.weight }
        else if (peak === 'off-peak') { r.off_peak_cost_usd += x.cost_usd; r.off_peak_calls += x.weight }
      }
      const audit = auditParts(model, provider, iso, x)
      r.audit_input_usd += audit[0]; r.audit_output_usd += audit[1]; r.audit_cache_write_usd += audit[2]
      r.audit_cache_read_usd += audit[3]; r.audit_web_usd += audit[4]
      cost += x.cost_usd
      if (x.model_id !== syn) real += x.cost_usd
      if (x.supplementary === 0) { spawns += x.has_agent_spawn; if (x.plan) plan = 1; used += x.tools; fast += x.fast }
    }
    // An odd turn's own counts are read from turn_parts (the view odd_turns).
    if (t.kind === 2) continue
    const r = t.row!
    if (t.counted) r.turns++
    else r.continued_turns++
    r.turn_cost_usd += cost; r.spawns += spawns; r.plan_turns += plan; r.tools += used; r.fast_calls += fast
    if (t.has_edits) {
      r.edit_turns++; r.retries += t.retries; r.edit_cost_usd += real
      if (t.retries === 0) r.one_shot_turns++
      else r.retried_edit_cost_usd += real
    }
  }

  const parts: Row[] = []
  for (const t of turns) {
    if (!t.calls.length || (!t.has_edits && t.kind !== 2)) continue
    for (const day of t.days) {
      const calls = t.calls.filter(x => x.day === day)
      const anchor = (calls.find(x => x.model_id !== syn) ?? calls[0]!).model_id
      const byModel = new Map<number, ReturnType<typeof partRow>>()
      for (const x of calls) {
        let r = byModel.get(x.model_id)
        if (!r) byModel.set(x.model_id, r = partRow(sessionId, t, x, day, anchor, calls[0]!.ts))
        if (x.ts < r.first_ts) r.first_ts = x.ts
        if (x.ts > r.last_ts) r.last_ts = x.ts
        r.calls += x.weight; r.cost_usd += x.cost_usd; r.savings_usd += x.savings_usd; r.input_tokens += x.input_tokens; r.output_shown += x.shown
        r.cache_read_tokens += x.cache_read_tokens; r.cache_write_tokens += x.cache_write_tokens
        if (x.input_tokens > 0 || x.output_tokens > 0 || x.cache_read_tokens > 0 || x.cache_write_tokens > 0) r.reported = 1
        if (x.supplementary === 0) {
          if (r.first_real_id === null) r.first_real_id = x.id
          if (x.model_id !== syn) r.real_calls++
          r.real_cost_usd += x.cost_usd; r.spawns += x.has_agent_spawn; r.tools += x.tools; r.fast_calls += x.fast
          if (x.plan) r.planned = 1
        }
      }
      parts.push(...byModel.values())
    }
  }
  const late = <T extends { day: number }>(rows: T[]) => since === undefined ? rows : rows.filter(({ day }) => day >= since)
  return { session_day: late([...days.values()]), turn_parts: late(parts as Array<Row & { day: number }>) }
}

const labelKey = (r: Row): string => [r['provider_id'], r['model_id'], r['route']].join('\0')
const valuesOf = (row: Row, columns: string[]): Value[] => columns.map(col => {
  const value = row[col]
  if (value === undefined) throw new Error(`Store column ${col} is not set`)
  return value
})

/** Puts one session's stored rows right and notes what follows from it: only
 * rows that differ are written, and each one marks its day for sumDays. A
 * session that no longer exists loses its rows. `allDays` marks every day of
 * the session, for a change the rows do not show (its agent type). `since`:
 * the first day of the turns that are not as they were, when that is known. */
export function replaceSession(c: StoreContext, sessionId: number, allDays = false, since?: number): void {
  if (allDays) since = undefined
  const next = sessionRows(c, sessionId, since)
  for (const name of ['session_day', 'turn_parts'] as const) {
    const t = c.tables[name]
    const keyOf = (r: Row) => JSON.stringify(t.key.map(k => r[k]))
    const held = new Map((t.ofSession.all(sessionId, since ?? 0) as Row[]).map(r => [keyOf(r), r]))
    const changed: Row[] = []
    for (const row of next[name]) {
      const key = keyOf(row), old = held.get(key)
      held.delete(key)
      if (old) {
        if (t.columns.every(col => old[col] === row[col])) {
          if (allDays && name === 'session_day') c.days.add(row['day'] as number)
          continue
        }
        changed.push(old)
      }
      t.put.run(...valuesOf(row, t.columns))
      changed.push(row)
      if (name === 'session_day') c.seen.set(labelKey(row), row)
    }
    for (const old of held.values()) {
      t.drop.run(...valuesOf(old, t.key))
      changed.push(old)
      if (name === 'session_day') c.gone.set(labelKey(old), old)
    }
    if (name === 'session_day') for (const row of changed) c.days.add(row['day'] as number)
  }
}

function totalsStatements(db: DatabaseSync): { clear: StatementSync; sum: StatementSync } {
  const sums = columnsOf(db, 'day_totals').filter(col => !TOTALS_KEY.includes(col))
  return {
    clear: db.prepare('DELETE FROM day_totals WHERE day = ?'),
    // The outer table is fixed so that a day always adds up in the same order.
    sum: db.prepare(`INSERT INTO day_totals (${TOTALS_KEY.join(', ')}, ${sums.join(', ')})
      SELECT d.day, d.provider_id, d.project_id, d.model_id, d.route, d.category, coalesce(r.agent_type, ''), d.billing, d.turn_kind,
        ${sums.map(col => `${TOTALS_HOW[col] ?? 'sum'}(d.${col})`).join(', ')}
      FROM session_day d LEFT JOIN session_records r ON r.session_id = d.session_id AND r.record = d.record WHERE d.day = ?
      GROUP BY d.day, d.provider_id, d.project_id, d.model_id, d.route, d.category, coalesce(r.agent_type, ''), d.billing, d.turn_kind`),
  }
}

/** day_totals of the given days again, from session_day and the agent type of each log copy. */
export function sumDays(db: DatabaseSync, days: Iterable<number>): void {
  let st: ReturnType<typeof totalsStatements> | undefined
  for (const day of days) {
    st ??= totalsStatements(db)
    st.clear.run(day)
    st.sum.run(day)
  }
}

function putLabel(c: StoreContext, put: StatementSync, r: Row): void {
  const provider = c.provider(r['provider_id'] as number).name, name = c.model(r['model_id'] as number), route = r['route'] as string
  const display = c.names.display.get(provider)
  const plain = sanitizeModelForDisplay(display ? fallbackRawModelDisplayName(display(name), name) : getShortModelName(name))
  const routeId = getRouteById(route || null)?.id ?? getModelRoute(name)?.id ?? null
  const suffix = routeSuffix(name, routeId)
  // The label the models report gives a routed row (routedDisplayName in models-report.ts).
  const routed = !suffix ? plain
    : plain === name || plain === getShortModelName(name) ? modelRowKey(name, routeId)
    : plain.endsWith(suffix) ? plain : `${plain} ${suffix}`
  const rates = getModelCosts(name)
  put.run(r['provider_id'] as number, r['model_id'] as number, route, routeId, c.names.foldKey(name, routeId), sanitizeModelForDisplay(routed), plain,
    modelRowKey(name, route || null), Number(isExpectedFreeModel(name)), peakBillingKind(provider, name),
    rates?.inputCostPerToken ?? null, rates?.outputCostPerToken ?? null, rates?.cacheWriteCostPerToken ?? null,
    rates?.cacheReadCostPerToken ?? null, rates?.webSearchCostPerRequest ?? null, rates?.fastMultiplier ?? null,
    rates ? Number(!!rates.cacheWriteCostIsExplicit) : null, modelPriceKey([name]), getRouteById(routeId)?.billing ?? null,
    findUnpricedModels([{ model: name, calls: 1, cost: 0, tokens: 1 }]).length, rates ? JSON.stringify(rates) : null)
}

/** A model_names row for every shown name that has none (`all`: every row again), and the stamp, which covers the
 * models there are rows for. Needs no provider. */
export function syncModelNames(db: DatabaseSync, all = false): void {
  if (all) db.prepare('DELETE FROM model_names').run()
  const missing = db.prepare(`SELECT DISTINCT coalesce(display_name, name) AS name FROM models
    WHERE coalesce(display_name, name) NOT IN (SELECT name FROM model_names)`).all() as Array<{ name: string }>
  const put = db.prepare('INSERT INTO model_names (name, free, unpriced_at_zero, price_key) VALUES (?, ?, ?, ?)')
  for (const { name } of missing) {
    put.run(name, Number(isExpectedFreeModel(name)), findUnpricedModels([{ model: name, calls: 1, cost: 0, tokens: 1 }]).length, modelPriceKey([name]))
  }
  db.prepare('INSERT INTO state(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE value <> excluded.value')
    .run(STAMP, storeStamp(db))
}

/** Labels follow session_day: one for every (tool, model, route) the rows of this
 * step brought, none for one they took away for good (`all`: every row again). */
export function syncLabels(c: StoreContext, all = false): void {
  const { db } = c
  const put = () => db.prepare(`INSERT INTO model_labels (provider_id, model_id, route, route_id, fold_key, report_name, plain_name, row_key,
    free, peak_kind, input_per_token, output_per_token, cache_write_per_token, cache_read_per_token, web_search_per_request, fast_multiplier,
    cache_write_explicit, price_key, route_billing, unpriced_at_zero, rates_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
  if (all) {
    db.prepare('DELETE FROM model_labels').run()
    const insert = put()
    for (const r of db.prepare('SELECT DISTINCT provider_id, model_id, route FROM session_day').all() as Row[]) putLabel(c, insert, r)
  } else if (c.seen.size || c.gone.size) {
    const labelled = db.prepare('SELECT 1 FROM model_labels WHERE provider_id = ? AND model_id = ? AND route = ?')
    const used = db.prepare('SELECT 1 FROM session_day WHERE provider_id = ? AND model_id = ? AND route = ? LIMIT 1')
    const keyOf = (r: Row) => valuesOf(r, ['provider_id', 'model_id', 'route'])
    for (const [key, r] of c.gone) {
      if (c.seen.has(key) || used.get(...keyOf(r))) continue
      db.prepare('DELETE FROM model_labels WHERE provider_id = ? AND model_id = ? AND route = ?').run(...keyOf(r))
    }
    let insert: StatementSync | undefined
    for (const r of c.seen.values()) if (!labelled.get(...keyOf(r))) putLabel(c, insert ??= put(), r)
  }
  c.seen.clear()
  c.gone.clear()
  syncModelNames(db, all)
}

/** Every stored row again from the base rows, and the stamp they were made under. */
export function fillStore(db: DatabaseSync, names: StoreNames): void {
  for (const name of ['session_day', 'turn_parts', 'day_totals']) db.prepare(`DELETE FROM ${name}`).run()
  const c = storeContext(db, names)
  for (const { id } of db.prepare('SELECT id FROM sessions ORDER BY id').all() as Array<{ id: number }>) {
    const rows = sessionRows(c, id)
    for (const name of ['session_day', 'turn_parts'] as const) {
      const t = c.tables[name]
      for (const row of rows[name]) t.put.run(...valuesOf(row, t.columns))
    }
  }
  sumDays(db, (db.prepare('SELECT DISTINCT day FROM session_day ORDER BY day').all() as Array<{ day: number }>).map(r => r.day))
  syncLabels(c, true)
}

/** The writer's step, inside the transaction that changed the base rows.
 * `sessions`: every session id that was written, appended to, dropped or set
 * aside. `agentChanged`: those among them whose agent type is now another.
 * A store made under another stamp, or none, is filled from nothing. Returns
 * whether it was. */
export function updateStore(db: DatabaseSync, names: StoreNames, sessions: Iterable<number>, agentChanged?: ReadonlySet<number>, since?: ReadonlyMap<number, number>): boolean {
  if (db.prepare('SELECT value FROM state WHERE key = ?').get(STAMP)?.value !== storeStamp(db)) {
    fillStore(db, names)
    return true
  }
  let c: StoreContext | undefined
  for (const id of sessions) replaceSession(c ??= storeContext(db, names), id, agentChanged?.has(id), since?.get(id))
  if (c) {
    sumDays(db, c.days)
    syncLabels(c)
  }
  return false
}
