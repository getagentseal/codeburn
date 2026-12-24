// The model comparison read from the stored sums, equal to aggregateModelStats (self-corrections filled in) and buildCompareJson.
import type { DatabaseSync } from 'node:sqlite'
import { computeComparison, type CategoryComparison, type CompareJsonReport, type ModelStats, type WorkingStyleRow } from '../../compare-stats.js'
import { billableOutputTokens } from '../../models.js'
import { dayKey } from '../reader/range.js'
import { folderKey } from './merged.js'
import { all, byFolder, close, openScope, type FastRequest, type Scope } from './models.js'

type Tokens = { model_id: number; calls: number; cost: number; input: number; cacheRead: number; cacheWrite: number; first: number; last: number }
type TurnSums = { turns: number; edits: number; oneShot: number; retries: number; editCost: number; spawns: number; planned: number; tools: number; fast: number }
type DayRow = Tokens & TurnSums & { provider_id: number; category: string; output: number; reasoning: number }
type OddRow = Tokens & Met & {
  turn_id: number; message_day: number; counted: number; project_id: number; provider_id: number; session_id: number; ordinal: number; shown: number; has_edits: number; retries: number; first_real_id: number | null
  spawns: number; planned: number; tools: number; fast: number
}
type Totals = Tokens & TurnSums & { output: number }
type Met = { model_id: number; category: string }
type SplitTurn = Met & { project_id: number; provider_id: number; session_id: number; ordinal: number; lead: boolean }
type Row = { model_id: number; category?: string }
type Log = { folder: number; log: number; session_id: number; first: number; turns: number }

const SPLIT_LOG = 'r.project_position folder, r.position log, r.session_id, r.first_ordinal first, r.turn_count turns'
const TURN_SUMS = ['turns', 'edits', 'oneShot', 'retries', 'editCost', 'spawns', 'planned', 'tools', 'fast'] as const
const noTurns = (): TurnSums => ({ turns: 0, edits: 0, oneShot: 0, retries: 0, editCost: 0, spawns: 0, planned: 0, tools: 0, fast: 0 })
const add = (to: TurnSums, from: TurnSums) => { for (const sum of TURN_SUMS) to[sum] += from[sum] }

/** The models and tasks of one log in the order the old report meets them. */
function meet(q: Scope, log: Log, synthetic: number, leadsOnly: boolean): Met[] {
  const calls = all<Met & { ordinal: number; supplementary: number }>(q, `SELECT t.ordinal, coalesce(t.category, '') category, c.model_id, c.supplementary
    FROM turns t JOIN calls c ON c.turn_id = t.id
    WHERE t.session_id = $session AND t.ordinal BETWEEN $first AND $last AND c.counted = 1 AND ${q.within('c')} ORDER BY t.ordinal, c.id`,
    { $session: log.session_id, $first: log.first, $last: log.first + log.turns - 1 })
  const turns = new Map<number, typeof calls>()
  for (const call of calls) turns.set(call.ordinal, [...(turns.get(call.ordinal) ?? []), call])
  return [...turns.values()].flatMap(turn => {
    const lead = turn.find(call => !call.supplementary)
    if (!lead || lead.model_id === synthetic) return []
    return leadsOnly ? [lead] : [lead, ...turn]
  })
}

/** Level rows in the order the old report first meets them: models by their calls, tasks by the turns their model led. */
function inTurnOrder(q: Scope, split: SplitTurn[], synthetic: number, rows: Row[]): Row[] | undefined {
  if (rows.length < 2) return rows
  const byTask = rows[0]!.category !== undefined
  const led = (table: string) => `${table}.turn_kind = 1 ${byTask ? `AND ${table}.turns + ${table}.continued_turns > 0` : ''}`
  const fits = (row: Row, met: Met) => row.model_id === met.model_id && (!byTask || row.category === met.category)
  const args = { $models: JSON.stringify([...new Set(rows.map(row => row.model_id))]) }
  const parts = split.filter(part => part.lead || !byTask)
  const slots = all<Met & { project_id: number; provider_id: number }>(q, `SELECT DISTINCT d.project_id, d.provider_id, d.model_id, d.category FROM day_totals d
    WHERE ${q.within('d')} AND ${led('d')} AND d.model_id IN (SELECT value FROM json_each($models))`, args)
  const placed = rows.map(row => ({ row, folders: new Set([...slots, ...parts].filter(met => fits(row, met)).map(folderKey)) }))
  return byFolder(q, placed, ({ pieces, places: placeOf }, tied) => {
    const logs = all<Log & Met>(q, `SELECT DISTINCT ${SPLIT_LOG}, x.model_id, x.category
      FROM session_day x JOIN report_slices r ON r.session_id = x.session_id AND x.first_ordinal BETWEEN r.first_ordinal AND r.first_ordinal + r.turn_count - 1
      WHERE x.project_id IN (SELECT value FROM json_each($folders)) AND x.model_id IN (SELECT value FROM json_each($models)) AND ${q.within('x')} AND ${led('x')}`,
      { ...args, $folders: JSON.stringify(pieces.map(({ project }) => project)) })
    const logOf = q.db.prepare(`SELECT ${SPLIT_LOG} FROM report_slices r WHERE r.session_id = ? AND ? BETWEEN r.first_ordinal AND r.first_ordinal + r.turn_count - 1`)
    for (const part of parts) {
      if (!pieces.some(({ project, tool }) => project === part.project_id && tool === part.provider_id) || !tied.some(row => fits(row, part))) continue
      const log = logOf.get(part.session_id, part.ordinal) as unknown as Log | undefined
      if (!log) return undefined
      logs.push({ ...log, model_id: part.model_id, category: part.category })
    }
    const inOrder = (a: Log, b: Log) => placeOf.get(a.folder)! - placeOf.get(b.folder)! || a.log - b.log
    const own = logs.filter(log => placeOf.has(log.folder)).sort(inOrder)
    const places = tied.map(row => ({ row, log: own.find(log => fits(row, log)), at: 0 }))
    if (places.some(place => !place.log)) return undefined
    for (const place of places) {
      if (!places.some(other => other !== place && other.log!.folder === place.log!.folder && other.log!.log === place.log!.log)) continue
      place.at = meet(q, place.log!, synthetic, byTask).findIndex(met => fits(place.row, met))
      if (place.at < 0) return undefined
    }
    return places.sort((a, b) => inOrder(a.log!, b.log!) || a.at - b.at).map(place => place.row)
  })
}

/** Sorts by a value, highest first, and settles level rows. Undefined when that cannot be told from the store. */
function settle<T>(rows: T[], value: (row: T) => number, level: (rows: T[]) => T[] | undefined): T[] | undefined {
  rows.sort((a, b) => value(b) - value(a))
  const out: T[] = []
  for (let i = 0; i < rows.length;) {
    let end = i + 1
    while (end < rows.length && value(rows[end]!) === value(rows[i]!)) end++
    const settled = level(rows.slice(i, end))
    if (!settled) return undefined
    out.push(...settled)
    i = end
  }
  return out
}

/** Replies that admit a mistake, once per model and time, in sessions with calls in the request. */
function readCorrections(q: Scope): Map<string, number> {
  const hits = (q.db.prepare('SELECT session_native_id session, model, ts, at_ms at FROM self_corrections WHERE at_ms BETWEEN ? AND ?')
    .all(+q.range.start, +q.range.end) as Array<{ session: string; model: string; ts: string; at: number }>)
    .filter(hit => !q.days || q.days.has(dayKey(new Date(hit.at))))
  const counts = new Map<string, number>()
  if (!hits.length) return counts
  const live = new Set(all<{ id: string }>(q, `SELECT s.native_id id FROM json_each($sessions) j CROSS JOIN providers p CROSS JOIN sessions s ON s.provider_id = p.id AND s.native_id = j.value
    WHERE EXISTS (SELECT 1 FROM session_day x WHERE x.session_id = s.id AND ${q.within('x')})`, { $sessions: JSON.stringify([...new Set(hits.map(hit => hit.session))]) }).map(row => row.id))
  const seen = new Set<string>()
  for (const { session, model, ts } of hits) {
    const key = `${model}:${ts}`
    if (!live.has(session) || seen.has(key)) continue
    seen.add(key)
    counts.set(model, (counts.get(model) ?? 0) + 1)
  }
  return counts
}

/** First and last seen are the tools' own time texts, compared as text, and the store sums only their milliseconds. A text of the same form with more
 * digits only decides among the calls of its millisecond. Any other one can come before or after one that is less than a day away: undefined then. */
function readSeen(q: Scope, totals: Totals[], synthetic: number): ((model: number, ts: number, last: boolean) => string) | undefined {
  const ends = totals.flatMap(({ model_id: model, first, last }) => [first, last].map(ts => {
    const [start, end] = [ts - 86_400_000, ts + 86_400_000]
    return { model, ts, start, end, day: dayKey(new Date(ts)), from: dayKey(new Date(start)), to: dayKey(new Date(end)) }
  }))
  const args = { $ends: JSON.stringify(ends) }
  if (all(q, `SELECT 1 FROM (SELECT DISTINCT e.value ->> 'start' start, e.value ->> 'end' end, x.session_id, x.model_id FROM json_each($ends) e
      CROSS JOIN session_day x ON x.day BETWEEN e.value ->> 'from' AND e.value ->> 'to' AND x.model_id = e.value ->> 'model' WHERE ${q.within('x')}) near
    CROSS JOIN calls c ON c.session_id = near.session_id AND c.ts BETWEEN near.start AND near.end
    WHERE c.model_id = near.model_id AND c.counted = 1 AND c.ts_text IS NOT NULL
      AND (substr(c.ts_text, 1, 23) || 'Z' <> strftime('%Y-%m-%dT%H:%M:%fZ', c.ts / 1000.0, 'unixepoch') OR substr(c.ts_text, 24) NOT GLOB '[0-9]*Z' OR trim(substr(c.ts_text, 24), '0123456789') <> 'Z')
    LIMIT 1`, args).length) return undefined
  const texts = new Map<string, Array<{ turn: number; text: string | null }>>()
  for (const { model, ts, ...call } of all<{ model: number; ts: number; turn: number; text: string | null }>(q, `SELECT DISTINCT c.model_id model, c.ts, c.id, c.turn_id turn, c.ts_text text
      FROM (SELECT DISTINCT e.value ->> 'ts' ts, x.session_id, x.model_id FROM json_each($ends) e
        CROSS JOIN session_day x ON x.day = e.value ->> 'day' AND x.model_id = e.value ->> 'model' WHERE ${q.within('x')}) at
      CROSS JOIN calls c ON c.session_id = at.session_id AND c.ts = at.ts WHERE c.model_id = at.model_id AND c.counted = 1`, args)) {
    const key = `${model} ${ts}`
    texts.set(key, [...(texts.get(key) ?? []), call])
  }
  // The calls of a turn that has no real model, or begins with a made-up one, are in no row.
  const leads = q.db.prepare(`SELECT c.model_id model FROM calls c INDEXED BY calls_turn WHERE c.turn_id = $turn AND c.counted = 1 AND c.supplementary = 0 AND ${q.within('c')} ORDER BY c.id LIMIT 1`)
  return (model, ts, last) => {
    const plain = new Date(ts).toISOString()
    const calls = texts.get(`${model} ${ts}`) ?? []
    if (!calls.some(({ text }) => text)) return plain
    const seen = calls.filter(({ turn }) => (leads.get({ ...q.args, $turn: turn })?.['model'] ?? synthetic) !== synthetic).map(({ text }) => text ?? plain).sort()
    return seen.at(last ? -1 : 0) ?? plain
  }
}

export type FastCompare = {
  /** aggregateModelStats of the request, selfCorrections filled in. */
  models: ModelStats[]
  /** buildCompareJson for two of these models. Undefined: use the existing reader. */
  report(modelA: ModelStats, modelB: ModelStats, label: string, provider: string): CompareJsonReport | undefined
}

/** Undefined: use the existing reader. */
export function fastCompare(db: DatabaseSync, request: FastRequest): FastCompare | undefined {
  if (request.route || request.billing) return undefined
  const q = openScope(db, request)
  if (!q) return undefined
  const synthetic = [...q.models].find(([, name]) => name === '<synthetic>')?.[0] ?? -1

  const totals = new Map<number, Totals>()
  const tasks = new Map<number, Map<string, TurnSums>>()
  const addCalls = (row: Tokens, output: number) => {
    let to = totals.get(row.model_id)
    if (!to) totals.set(row.model_id, to = { model_id: row.model_id, calls: 0, cost: 0, input: 0, cacheRead: 0, cacheWrite: 0, first: Infinity, last: -Infinity, output: 0, ...noTurns() })
    for (const sum of ['calls', 'cost', 'input', 'cacheRead', 'cacheWrite'] as const) to[sum] += row[sum]
    to.output += output
    to.first = Math.min(to.first, row.first)
    to.last = Math.max(to.last, row.last)
  }
  const addTurns = ({ model_id, category }: Met, turns: TurnSums) => {
    add(totals.get(model_id)!, turns)
    const own = tasks.get(model_id) ?? new Map<string, TurnSums>()
    tasks.set(model_id, own)
    if (!own.has(category)) own.set(category, noTurns())
    add(own.get(category)!, turns)
  }

  for (const row of all<DayRow>(q, `SELECT d.provider_id, d.model_id, d.category, sum(d.calls) calls, sum(d.cost_usd) cost, sum(d.input_tokens) input,
      sum(d.output_tokens) output, sum(d.reasoning_tokens) reasoning, sum(d.cache_read_tokens) cacheRead, sum(d.cache_write_tokens) cacheWrite, min(d.first_ts) first, max(d.last_ts) last,
      sum(d.turns) + sum(d.continued_turns) turns, sum(d.edit_turns) edits, sum(d.one_shot_turns) oneShot, sum(d.retries) retries, sum(d.edit_cost_usd) editCost,
      sum(d.spawns) spawns, sum(d.plan_turns) planned, sum(d.tools) tools, sum(d.fast_calls) fast
    FROM day_totals d WHERE ${q.within('d')} AND d.turn_kind = 1 AND d.model_id <> $synthetic GROUP BY 1, 2, 3`, { $synthetic: synthetic })) {
    addCalls(row, billableOutputTokens(q.tools.get(row.provider_id)!, row.output, row.reasoning))
    if (row.turns) addTurns(row, row)
  }

  // Turns that run over midnight: the first request inside the range leads the turn.
  const oddTurns = new Map<number, OddRow[]>()
  for (const row of all<OddRow>(q, `SELECT o.turn_id, o.message_day, o.counted, o.project_id, o.provider_id, o.session_id, o.ordinal, o.model_id, o.category, o.has_edits, o.retries, o.first_real_id, o.calls, o.cost_usd cost,
      o.input_tokens input, o.output_shown shown, o.cache_read_tokens cacheRead, o.cache_write_tokens cacheWrite, o.first_ts first, o.last_ts last,
      o.spawns, o.planned, o.tools, o.fast_calls fast
    FROM turn_parts o WHERE o.odd = 1 AND ${q.within('o')}`)) oddTurns.set(row.turn_id, [...(oddTurns.get(row.turn_id) ?? []), row])
  const split: SplitTurn[] = []
  const asked = (day: number) => q.days ? q.days.has(day) : day >= q.from && day <= q.to
  // The other folders of a turn are turns of the same session and moment. The first of them has the edits of all.
  const others = db.prepare(`SELECT count(*) AS found, total(o.has_edits OR o.retries) AS edited
    FROM turns t JOIN turns o ON o.session_id = t.session_id AND o.ts = t.ts AND o.id <> t.id WHERE t.id = ?`)
  for (const [id, parts] of oddTurns) {
    // It went on in another folder after midnight. There the old way shows its edit on each of the two days, and once for both.
    if (parts.some(part => !part.counted && !asked(part.message_day))) {
      const { found, edited } = others.get(id)!
      if (!found || edited) return undefined
    }
    const [lead] = parts.filter(part => part.first_real_id !== null).sort((a, b) => a.first_real_id! - b.first_real_id!)
    if (!lead || lead.model_id === synthetic) continue
    const real = parts.filter(part => part.model_id !== synthetic)
    for (const part of real) {
      addCalls(part, part.shown)
      split.push({ ...part, lead: part.model_id === lead.model_id })
    }
    const sum = (name: 'spawns' | 'tools' | 'fast') => parts.reduce((n, part) => n + part[name], 0)
    addTurns(lead, {
      turns: 1, edits: lead.has_edits, oneShot: lead.has_edits && !lead.retries ? 1 : 0, retries: lead.retries,
      editCost: lead.has_edits ? real.reduce((n, part) => n + part.cost, 0) : 0,
      spawns: sum('spawns'), planned: parts.some(part => part.planned) ? 1 : 0, tools: sum('tools'), fast: sum('fast'),
    })
  }

  if ([...totals.keys()].some(id => !q.models.get(id)) || [...tasks.values()].some(own => own.has(''))) return undefined
  const seen = readSeen(q, [...totals.values()], synthetic)
  if (!seen) return undefined
  const order = settle([...totals.values()], row => row.cost, level => inTurnOrder(q, split, synthetic, level) as Totals[] | undefined)
  if (!order || order.some((row, i) => i > 0 && close(order[i - 1]!.cost, row.cost))) return undefined
  const corrections = readCorrections(q)
  const idOf = new Map(order.map(row => [q.models.get(row.model_id)!, row.model_id]))
  const models = order.map((row): ModelStats => ({
    model: q.models.get(row.model_id)!,
    calls: row.calls,
    cost: row.cost,
    outputTokens: row.output,
    inputTokens: row.input,
    cacheReadTokens: row.cacheRead,
    cacheWriteTokens: row.cacheWrite,
    totalTurns: row.turns,
    editTurns: row.edits,
    oneShotTurns: row.oneShot,
    retries: row.retries,
    selfCorrections: corrections.get(q.models.get(row.model_id)!) ?? 0,
    editCost: row.editCost,
    firstSeen: seen(row.model_id, row.first, false),
    lastSeen: seen(row.model_id, row.last, true),
  }))

  return {
    models,
    report(modelA, modelB, label, provider) {
      const a = idOf.get(modelA.model)
      const b = idOf.get(modelB.model)
      if (a === undefined || b === undefined) return undefined
      // A turn counts for one side only: the same model twice leaves side B empty.
      const ofA = tasks.get(a) ?? new Map<string, TurnSums>()
      const ofB = (a === b ? undefined : tasks.get(b)) ?? new Map<string, TurnSums>()
      const rate = (sums?: TurnSums) => sums?.edits ? (sums.oneShot / sums.edits) * 100 : null
      const rows = [...new Set([...ofA.keys(), ...ofB.keys()])].filter(category => ofA.get(category)?.edits || ofB.get(category)?.edits)
        .map((category): CategoryComparison => {
          const [rateA, rateB] = [rate(ofA.get(category)), rate(ofB.get(category))]
          return {
            category,
            turnsA: ofA.get(category)?.turns ?? 0,
            editTurnsA: ofA.get(category)?.edits ?? 0,
            oneShotRateA: rateA,
            turnsB: ofB.get(category)?.turns ?? 0,
            editTurnsB: ofB.get(category)?.edits ?? 0,
            oneShotRateB: rateB,
            winner: rateA === null || rateB === null ? 'none' : rateA === rateB ? 'tie' : rateA > rateB ? 'a' : 'b',
          }
        })
      const ledBy = (model: number, level: CategoryComparison[]) => inTurnOrder(q, split, synthetic, level.map(row => ({ model_id: model, category: row.category })))
        ?.map(placed => level.find(row => row.category === placed.category)!)
      // Two prices of a call or of an edit this near to each other have no certain winner.
      const each = [[modelA.cost / modelA.calls, modelB.cost / modelB.calls], [modelA.editCost / modelA.editTurns, modelB.editCost / modelB.editTurns]]
      if (a !== b && each.some(([ofA, ofB]) => close(ofA!, ofB!))) return undefined
      const categories = settle(rows, row => row.turnsA + row.turnsB, level => {
        const first = ledBy(a, level.filter(row => row.turnsA > 0))
        const rest = ledBy(b, level.filter(row => row.turnsA === 0))
        return first && rest && [...first, ...rest]
      })
      if (!categories) return undefined

      const total = (own: Map<string, TurnSums>) => { const sums = noTurns(); for (const row of own.values()) add(sums, row); return sums }
      const [styleA, styleB] = [total(ofA), total(ofB)]
      const style = (name: string, sum: 'spawns' | 'planned' | 'tools' | 'fast', formatFn: 'percent' | 'decimal'): WorkingStyleRow => {
        const per = (sums: TurnSums) => !sums.turns ? null : formatFn === 'percent' ? (sums[sum] / sums.turns) * 100 : sums[sum] / sums.turns
        return { label: name, valueA: per(styleA), valueB: per(styleB), formatFn }
      }
      return {
        period: { label, provider },
        modelA,
        modelB,
        metrics: computeComparison(modelA, modelB),
        categories,
        workingStyle: [
          style('Delegation rate', 'spawns', 'percent'),
          style('Planning rate', 'planned', 'percent'),
          style('Avg tools / turn', 'tools', 'decimal'),
          style('Fast mode usage', 'fast', 'percent'),
        ],
      }
    },
  }
}
