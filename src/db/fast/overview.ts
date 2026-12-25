// The Overview payload read from the stored sums, equal to what buildMenubarPayloadForRange makes of the logs.
// That function itself puts it together, from sessions as light as light.ts reads them. What such sessions cannot tell comes from headline.ts
// (days, kinds of work, models) and from the cards below (turns, edits, prompts, tools). Undefined always means: use the existing reader.
import type { DatabaseSync } from 'node:sqlite'
import { EDIT_TOOLS } from '../../classifier.js'
import type { GranularHistory } from '../../granular-history.js'
import { buildModelEfficiency, buildTopReworkedFiles, type MenubarPayload } from '../../menubar-json.js'
import { buildRetryTax, buildRoutingWaste, editRates, modelEfficiencyRows, type ModelEdits } from '../../model-efficiency.js'
import { getShortModelName, modelRowKey } from '../../models.js'
import { buildTelemetrySnapshot, sessionDurationMinutes, type ModelTaskTurns } from '../../telemetry-snapshot.js'
import { CATEGORY_LABELS, type ProjectSummary, type SessionSummary, type TaskCategory } from '../../types.js'
import { buildBreakdowns, buildMenubarPayloadForRange, type AggregateOpts, type PeriodInfo } from '../../usage-aggregator.js'
import { medianMs, normalizeSlashes, rankReworkedFiles, relativizePath } from '../../workflow-insights.js'
import { withUsageSnapshot } from '../context.js'
import type { snapshot } from '../snapshot.js'
import { clearUp } from './clear-up.js'
import { fastHeadline } from './headline.js'
import { level, SYNTHETIC } from './headline-days.js'
import { partKey, readLight, type Light } from './light.js'
import { all, close, foldersMove, openScope, type FastRequest, type Scope } from './models.js'
import { fastPullRequests } from './pull-requests.js'
import { fastTimeline } from './timeline.js'

export type OverviewRequest = PeriodInfo & AggregateOpts & { moved?: boolean }
type Current = MenubarPayload['current']

/** Two parts of the payload have readers of their own. While one is missing, a question that asks for it goes to the logs. */
export type OverviewPieces = {
  /** history.timeline, asked for unless --no-timeline is given. */
  timeline?: (db: DatabaseSync, request: FastRequest) => GranularHistory | undefined
  /** current.pullRequests, asked for unless --no-pull-requests is given, for all tools. Null: there are none. */
  pullRequests?: (db: DatabaseSync, request: FastRequest) => Current['pullRequests'] | null | undefined
}
export const PIECES: OverviewPieces = { timeline: fastTimeline, pullRequests: fastPullRequests }

/** Runs inside the caller's read transaction, with prices and settings loaded. */
export async function fastOverview(db: DatabaseSync, request: OverviewRequest, rest: ReturnType<typeof snapshot>, pieces = PIECES): Promise<MenubarPayload | undefined> {
  const { range, label, provider = 'all', project, exclude, optimize, identity, claudeConfigSourceId, daysSelection, moved } = request
  if (optimize !== false || project?.length || exclude?.length || identity || claudeConfigSourceId?.trim() || daysSelection || moved) return undefined
  const withTimeline = request.timeline !== false
  const withPullRequests = request.pullRequests !== false && provider === 'all'
  if (withTimeline && !pieces.timeline || withPullRequests && !pieces.pullRequests) return undefined

  const asked: FastRequest = { range, provider }
  const top = fastHeadline(db, { ...asked, label })
  const q = openScope(db, asked)
  if (!top || !q || foldersMove(q) || startsInSecondPart(q) || keptOnAnotherDay(db, provider)) return undefined

  const light = readLight(q)
  if (!light) return undefined
  const others = new Map<string, Light>()
  let unsure = false
  const payload = await withUsageSnapshot({ ...rest, fast: undefined, projects: (span, tool = 'all') => {
    if (span && +span.start === +range.start && +span.end === +range.end && tool === provider) return light.projects
    // The daily history of all tools ends with today, also when the request ends before.
    const scope = span && openScope(db, { range: wholeDay(span), provider: tool })
    const key = scope && `${scope.from} ${scope.to} ${tool}`
    const other = key && (others.get(key) ?? readLight(scope))
    if (!other) {
      unsure = true
      return []
    }
    others.set(key, other)
    return other.projects
  } }, () => buildMenubarPayloadForRange({ range, label }, { provider, optimize: false, timeline: false, pullRequests: false, claudeConfigSourceId: null }))

  // Two ways to the same sums. Where they part, one of them does not know something about these days.
  if (unsure || !alike(payload, top) || anyOrder(payload.current)) return undefined
  // How far this process has read the logs says nothing about an answer without them.
  delete payload.hydration
  const { current } = payload
  const walk = walkOf(light)
  Object.assign(current, top.current)
  payload.history.daily = top.history.daily
  const rows = Object.values(editsByModel(q)).map(editRates)
  current.modelEfficiency = buildModelEfficiency(modelEfficiencyRows(rows))
  current.retryTax = buildRetryTax(rows)
  current.routingWaste = buildRoutingWaste(rows)
  current.workflow = workflow(q)
  current.topReworkedFiles = reworkedFiles(q, walk)
  const { tools, skills, subagents, mcpServers } = buildBreakdowns([...light.projects, usedTools(q)])
  Object.assign(current, { tools, skills, subagents, mcpServers })
  payload.telemetrySnapshot = buildTelemetrySnapshot(payload, { modelTasks: modelTasks(q, walk), sessionMinutes: sessionDurationMinutes(light.projects) })

  // Each of the two needs about as much memory again as all before it.
  if (withTimeline) {
    await clearUp()
    const timeline = pieces.timeline!(db, asked)
    if (!timeline) return undefined
    payload.history = { ...payload.history, timeline }
  }
  if (withPullRequests) {
    // Which part of such a turn goes on with the pull requests of the turn before it is not worked out.
    if (cutMoves(q).length) return undefined
    await clearUp()
    const pullRequests = pieces.pullRequests!(db, asked)
    if (pullRequests === undefined) return undefined
    const { byBranch, identities, ...before } = current
    payload.current = { ...before, ...(pullRequests ? { pullRequests } : {}), ...(byBranch ? { byBranch } : {}), ...(identities ? { identities } : {}) }
  }
  return payload
}

const wholeDay = ({ start, end }: FastRequest['range']) => ({
  start: new Date(start.getFullYear(), start.getMonth(), start.getDate()), end: new Date(end.getFullYear(), end.getMonth(), end.getDate(), 23, 59, 59, 999),
})

function alike(payload: MenubarPayload, top: ReturnType<typeof fastHeadline> & {}): boolean {
  const same = (a: number, b: number) => a === b || close(a, b)
  const sums = ['cost', 'calls', 'inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens', 'sessions', 'estimatedCostUSD'] as const
  const tools = (rows: Current['providerDetails']) => new Map(rows.map(row => [row.id, row]))
  const mine = tools(top.current.providerDetails)
  return sums.every(key => same(payload.current[key]!, top.current[key]!))
    && payload.current.providerDetails.length === mine.size && payload.current.providerDetails.every(row => same(row.cost, mine.get(row.id)?.cost ?? NaN))
    && payload.history.daily.length === top.history.daily.length && payload.history.daily.every((day, i) => day.date === top.history.daily[i]!.date && same(day.cost, top.history.daily[i]!.cost))
    && payload.streak === top.streak
}

/** Whether the order of folders, of sessions or of the models of a session hangs on how their costs were added up. The cost of one call does not. */
function anyOrder({ topProjects, topSessions }: Current): boolean {
  const open = <T extends { cost: number }>(rows: T[], sure: (a: T, b: T) => boolean) =>
    rows.some((row, i) => i > 0 && row.cost !== 0 && level(row.cost, rows[i - 1]!.cost) && !sure(row, rows[i - 1]!))
  const single = (a: { calls: number }, b: { calls: number }) => a.calls === 1 && b.calls === 1
  return open(topProjects, (a, b) => a.cost === b.cost) || open(topSessions, single)
    || topProjects.some(({ sessionDetails }) => open(sessionDetails, single) || sessionDetails.some(({ models }) => open(models, () => false)))
}

/** A turn that goes on in another folder is stored in parts, and only the first counts. When the request begins after the first call of that part,
 * the reports count the turn where its first call left is, and that can be in another part. */
const startsInSecondPart = (q: Scope) => all(q, `SELECT 1 FROM turn_parts o CROSS JOIN turns t ON t.id = o.turn_id
  WHERE o.odd = 1 AND ${q.within('o')} AND t.project_continuation = 1 AND NOT EXISTS (
    SELECT 1 FROM turns f CROSS JOIN calls c INDEXED BY calls_turn ON c.turn_id = f.id
    WHERE f.session_id = t.session_id AND f.record = t.record AND f.ts = t.ts AND f.project_continuation = 0 AND c.counted = 1 AND ${q.within('c')} AND c.ts < o.first_ts) LIMIT 1`).length > 0

/** The turns that go on in another folder and have calls on the days asked for and on others, with their first call on these days. */
const cutMoves = (q: Scope) => all<{ session: number; record: number; ts: number; start: number }>(q, `SELECT x.session, x.record, x.ts, min(CASE WHEN ${q.within('c')} THEN c.ts END) start
  FROM (SELECT DISTINCT o.session_id session, o.record, o.turn_ts ts FROM turn_parts o WHERE o.odd = 1 AND (o.session_id, o.record, o.turn_ts) IN (
    SELECT m.session_id, m.record, m.ts FROM turns m INDEXED BY turns_day WHERE m.counted = 0 AND m.project_continuation = 1)) x
  CROSS JOIN turns f ON f.session_id = x.session AND f.record = x.record AND f.ts = x.ts CROSS JOIN calls c INDEXED BY calls_turn ON c.turn_id = f.id AND c.counted = 1
  GROUP BY 1, 2, 3 HAVING max(NOT (${q.within('c')})) AND start IS NOT NULL`)

/** After a change of the time zone a session whose log is gone can lie on another day than the saved day that holds it, and would count on
 * both. Such a day has more calls in the logs than were saved of it. The payload shows every day of a year, whatever is asked for. */
function keptOnAnotherDay(db: DatabaseSync, provider: string): boolean {
  if (!db.prepare('SELECT 1 FROM sessions WHERE retained_since IS NOT NULL LIMIT 1').get()) return false
  const today = new Date()
  const past = openScope(db, { range: { start: new Date(1970, 0, 1), end: new Date(today.getFullYear(), today.getMonth(), today.getDate(), 0, 0, 0, -1) }, provider })
  return !past || all(past, `SELECT 1 FROM (SELECT d.day, d.provider_id, sum(d.calls) calls, max(s.retained_since IS NOT NULL) kept
      FROM session_day d JOIN sessions s ON s.id = d.session_id WHERE ${past.within('d')} GROUP BY 1, 2) x
    LEFT JOIN saved_days v ON v.day = x.day AND v.provider_id = x.provider_id WHERE x.kept AND x.calls > coalesce(v.calls, 0) LIMIT 1`).length > 0
}

/** A turn that is not wholly on the day of its message, or whose first request has no real model, with its parts on the days asked for. */
type OddPart = {
  id: number; model: number; category: string; skill: string; counted: number; edits: number; retries: number; cost: number; first: number; request: number | null; session: number; record: number; project: number
}
const oddParts = (q: Scope) => all<OddPart>(q, `SELECT o.turn_id id, o.model_id model, o.category, o.skill, o.counted, o.has_edits edits, o.retries, o.cost_usd cost,
    o.first_call_id first, o.first_real_id request, o.session_id session, o.record, o.project_id project
  FROM turn_parts o WHERE o.odd = 1 AND ${q.within('o')} ORDER BY o.turn_id, o.first_call_id`)

/** The model a turn is counted under: of its first call with a real one. The parts do not hold the route of that call. */
function leader(q: Scope, parts: OddPart[]): { model: string; route: string | null; tool: string } | undefined {
  const part = parts.find(({ model }) => q.models.get(model) !== SYNTHETIC)
  if (!part) return undefined
  const call = q.db.prepare('SELECT route, provider_id tool FROM calls WHERE id = ?').get(part.first) as { route: string | null; tool: number }
  return { model: q.models.get(part.model)!, route: call.route, tool: q.tools.get(call.tool)! }
}

const groupBy = <T>(rows: T[], keyOf: (row: T) => number | string): T[][] => {
  const groups = new Map<number | string, T[]>()
  for (const row of rows) {
    const list = groups.get(keyOf(row))
    if (list) list.push(row)
    else groups.set(keyOf(row), [row])
  }
  return [...groups.values()]
}

function editsByModel(q: Scope): Record<string, ModelEdits> {
  const byModel: Record<string, ModelEdits> = Object.create(null)
  const add = (tool: string, name: string, route: string | null, row: Omit<ModelEdits, 'model'>) => {
    const model = tool === 'devin' ? name : modelRowKey(name, route)
    if (model === SYNTHETIC) return
    const sums = byModel[model] ??= { model, editTurns: 0, oneShotTurns: 0, retries: 0, retriedTurns: 0, editCostUSD: 0, retriedEditCostUSD: 0 }
    for (const key of ['editTurns', 'oneShotTurns', 'retries', 'retriedTurns', 'editCostUSD', 'retriedEditCostUSD'] as const) sums[key] += row[key]
  }
  for (const row of all<Omit<ModelEdits, 'model'> & { tool: number; name: number; route: string }>(q, `SELECT d.provider_id tool, d.model_id name, d.route, sum(d.edit_turns) editTurns,
      sum(d.one_shot_turns) oneShotTurns, sum(d.retries) retries, sum(d.edit_turns - d.one_shot_turns) retriedTurns, sum(d.edit_cost_usd) editCostUSD, sum(d.retried_edit_cost_usd) retriedEditCostUSD
    FROM day_totals d WHERE ${q.within('d')} AND d.edit_turns > 0 GROUP BY 1, 2, 3`)) add(q.tools.get(row.tool)!, q.models.get(row.name)!, row.route || null, row)
  for (const parts of groupBy(oddParts(q).filter(part => part.edits), part => part.id)) {
    const lead = leader(q, parts)
    if (!lead) continue
    const { retries } = parts[0]!
    const cost = parts.reduce((sum, part) => q.models.get(part.model) === SYNTHETIC ? sum : sum + part.cost, 0)
    add(lead.tool, lead.model, lead.route, {
      editTurns: 1, oneShotTurns: retries ? 0 : 1, retries, retriedTurns: retries ? 1 : 0, editCostUSD: cost, retriedEditCostUSD: retries ? cost : 0,
    })
  }
  return byModel
}

/** The parts of the request with their place in the order the reports walk them, and the folder they are shown under. */
type Walk = Map<string, { place: number; path: string; session: SessionSummary }>
function walkOf({ projects, sessions }: Light): Walk {
  const places = new Map<SessionSummary, { place: number; path: string }>()
  for (const project of projects) for (const session of project.sessions) places.set(session, { place: places.size, path: project.projectPath })
  return new Map([...sessions].map(([key, session]) => [key, { ...places.get(session)!, session }]))
}

type TaskRow = { session: number; record: number; project: number; name: string; route: string | null; kind: string; turns: number; edits: number; oneShots: number }
const taskOf = ({ name, route, kind }: Pick<TaskRow, 'name' | 'route' | 'kind'>) => ({ model: modelRowKey(name, route), category: CATEGORY_LABELS[kind as TaskCategory] ?? kind })
const taskKey = (row: { model: string; category: string }) => `${row.model}\0${row.category}`
const SYNTHETIC_NAME = getShortModelName(SYNTHETIC)

/** For the telemetry of the payload only. Rows of the same count stand there in the order the reports meet them. */
function modelTasks(q: Scope, walk: Walk): ModelTaskTurns[] {
  const found = all<Omit<TaskRow, 'name'> & { model: number }>(q, `SELECT d.session_id session, d.record, d.project_id project, d.model_id model, d.route, d.category kind, sum(d.turns) turns,
      sum(d.edit_turns) edits, sum(d.one_shot_turns) oneShots FROM session_day d WHERE ${q.within('d')} AND d.turns > 0 GROUP BY 1, 2, 3, 4, 5, 6`)
    .map((row): TaskRow => ({ ...row, name: q.models.get(row.model)!, route: row.route || null }))
  for (const parts of groupBy(oddParts(q).filter(part => part.counted), part => part.id)) {
    const lead = parts.some(part => part.request !== null) && leader(q, parts)
    const { session, record, project, category: kind, edits, retries } = parts[0]!
    if (lead) found.push({ session, record, project, name: lead.model, route: lead.route, kind, turns: 1, edits, oneShots: edits && !retries ? 1 : 0 })
  }
  const rows = new Map<string, ModelTaskTurns>()
  const inOrder = groupBy(found.filter(({ name }) => getShortModelName(name) !== SYNTHETIC_NAME), partKey)
    .map(part => ({ part, place: walk.get(partKey(part[0]!))!.place })).sort((a, b) => a.place - b.place)
  for (const { part } of inOrder) {
    const fresh = new Set(part.map(row => taskKey(taskOf(row))).filter(key => !rows.has(key)))
    if (fresh.size > 1) for (const row of tasksOf(q, part[0]!)) if (fresh.has(taskKey(row)) && !rows.has(taskKey(row))) rows.set(taskKey(row), { ...row, turns: 0, editTurns: 0, oneShotTurns: 0 })
    for (const row of part) {
      const task = taskOf(row)
      let sums = rows.get(taskKey(task))
      if (!sums) rows.set(taskKey(task), sums = { ...task, turns: 0, editTurns: 0, oneShotTurns: 0 })
      sums.turns += row.turns
      sums.editTurns += row.edits
      sums.oneShotTurns += row.oneShots
    }
  }
  return [...rows.values()]
}

/** Model and kind of work of the turns of one part, first to last. */
const tasksOf = (q: Scope, part: { session: number; record: number; project: number }) => (q.db.prepare(`SELECT t.id, t.category kind, c.model_id model, c.route FROM turns t CROSS JOIN calls c INDEXED BY calls_turn ON c.turn_id = t.id
    WHERE t.session_id = $session AND t.record = $record AND t.project_id = $project AND t.counted = 1 AND c.counted = 1 AND ${q.within('c')} ORDER BY t.ordinal, c.id`)
  .all({ ...q.args, $session: part.session, $record: part.record, $project: part.project }) as Array<{ id: number; kind: string; model: number; route: string | null }>)
  .map(row => ({ ...row, name: q.models.get(row.model)! })).filter(({ name }) => getShortModelName(name) !== SYNTHETIC_NAME)
  .filter((row, i, rows) => row.id !== rows[i - 1]?.id).map(taskOf)

/** One session without calls that holds what all others used, for the code that ranks it. */
function usedTools(q: Scope): ProjectSummary {
  const toolBreakdown: SessionSummary['toolBreakdown'] = Object.create(null)
  const mcpBreakdown: SessionSummary['mcpBreakdown'] = Object.create(null)
  const skillBreakdown: SessionSummary['skillBreakdown'] = Object.create(null)
  const subagentBreakdown: SessionSummary['subagentBreakdown'] = Object.create(null)
  for (const { name, calls } of all<{ name: string; calls: number }>(q, `SELECT t.tool name, count(*) calls FROM calls c INDEXED BY calls_day CROSS JOIN tool_calls t ON t.call_id = c.id AND t.kind = 'name'
      WHERE c.counted = 1 AND ${q.within('c')} GROUP BY 1`)) {
    const mcp = name.startsWith('mcp__')
    const used = mcp ? mcpBreakdown : toolBreakdown
    const key = mcp ? name.split('__')[1] ?? name : name
    used[key] = { calls: (used[key]?.calls ?? 0) + calls }
  }
  for (const row of all<{ name: string; calls: number; costUSD: number; savingsUSD: number }>(q, `SELECT a.subagent_type name, count(*) calls, sum(c.cost_usd) costUSD, sum(c.savings_usd) savingsUSD
      FROM call_subagents a CROSS JOIN calls c ON c.id = a.call_id WHERE c.counted = 1 AND ${q.within('c')} GROUP BY 1`)) subagentBreakdown[row.name] = row
  const skill = (name: string) => skillBreakdown[name] ??= { turns: 0, costUSD: 0, savingsUSD: 0, editTurns: 0, oneShotTurns: 0 }
  for (const { name, turns, cost } of all<{ name: string; turns: number; cost: number }>(q, `SELECT d.skill name, sum(d.turns) turns, sum(d.cost_usd) cost FROM session_day d
      WHERE d.skill <> '' AND ${q.within('d')} GROUP BY 1`)) Object.assign(skill(name), { turns, costUSD: cost })
  for (const parts of groupBy(oddParts(q).filter(part => part.skill && part.counted && part.request !== null), part => part.id)) skill(parts[0]!.skill).turns++
  const session = { sessionId: '', turns: [], toolBreakdown, mcpBreakdown, skillBreakdown, subagentBreakdown } as unknown as SessionSummary
  return { project: '', projectPath: '', sessions: [session] } as unknown as ProjectSummary
}

/** All that JavaScript trims. */
const BLANKS = [9, 10, 11, 12, 13, 32, 160, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff]
const said = (table: string) => `trim(${table}.user_message, char(${BLANKS.join(',')})) <> ''`
/** A turn with calls on the days asked for, wherever its message stands. */
const usedTurn = (q: Scope, table: string) => `CASE WHEN ${table}.id IN (SELECT o.turn_id FROM turn_parts o WHERE o.odd = 1)
  THEN ${table}.id IN (SELECT o.turn_id FROM turn_parts o WHERE o.odd = 1 AND ${q.within('o')}) ELSE ${table}.calls > 0 AND ${q.within(table)} END`
/** The second parts of turns that changed the folder. They do not count as turns, and do not say whether they edit. With them come all odd turns. */
const resumed = (q: Scope) => `SELECT t.id FROM turns t INDEXED BY turns_day WHERE ${q.within('t')} AND t.counted = 0 AND t.project_continuation = 1
  UNION SELECT o.turn_id FROM turn_parts o WHERE o.odd = 1 AND ${q.within('o')}`
const EDITS = [...EDIT_TOOLS].map(tool => `'${tool}'`).join(',')

function workflow(q: Scope): Current['workflow'] {
  // The turns of the days, and the odd ones whose message is of another day.
  const turns = `(SELECT id FROM turns t WHERE ${q.within('t')} UNION SELECT o.turn_id FROM turn_parts o WHERE o.odd = 1 AND ${q.within('o')})`
  const prompts = all<{ session: number; record: number; project: number; prompts: number; corrections: number; first: number }>(q, `SELECT t.session_id session, t.record, t.project_id project,
      count(*) prompts, sum(t.correction) corrections, min(t.ordinal * 2 + 1 - t.correction) first
    FROM ${turns} x CROSS JOIN turns t ON t.id = x.id CROSS JOIN sessions s ON s.id = t.session_id
    WHERE s.is_sidechain = 0 AND ${usedTurn(q, 't')} AND ${said('t')} GROUP BY 1, 2, 3`)
  let userTurns = 0
  let corrections = 0
  for (const row of prompts) {
    userTurns += row.prompts
    // The first prompt of a session corrects nothing.
    corrections += row.corrections - (row.first % 2 ? 0 : 1)
  }
  return { corrections, correctionRate: userTurns > 0 ? corrections / userTurns : null, medianTimeToFirstEditMs: medianMs(timesToFirstEdit(q)) }
}

/** From the first message of a session to its first call that edits. A turn that began before the days asked for begins with its first call on them.
 * A log of Claude can begin with a reply. Nothing says when its first turn began, and the reports leave the session out. */
function timesToFirstEdit(q: Scope): number[] {
  const turns = all<{ id: number; session: number; record: number; project: number }>(q, `SELECT DISTINCT o.turn_id id, o.session_id session, o.record, o.project_id project, o.ordinal
      FROM turn_parts o CROSS JOIN sessions s ON s.id = o.session_id WHERE s.is_sidechain = 0 AND o.has_edits = 1 AND ${q.within('o')}
    UNION SELECT t.id, t.session_id, t.record, t.project_id, t.ordinal FROM (${resumed(q)}) x CROSS JOIN turns t ON t.id = x.id CROSS JOIN sessions s ON s.id = t.session_id
      WHERE s.is_sidechain = 0
    ORDER BY 2, 3, 4, 5`)
  if (!turns.length) return []
  const firstEdit = q.db.prepare(`SELECT c.ts FROM calls c INDEXED BY calls_turn WHERE c.turn_id = $turn AND c.counted = 1 AND ${q.within('c')}
    AND EXISTS (SELECT 1 FROM tool_calls t WHERE t.call_id = c.id AND t.kind = 'name' AND t.tool IN (${EDITS})) ORDER BY c.id LIMIT 1`)
  const cut = new Map(cutMoves(q).map(turn => [`${turn.session} ${turn.record} ${turn.ts}`, turn.start]))
  const begin = new Map(all<{ session: number; record: number; project: number; turn: number; ts: number | null }>(q, `SELECT x.*, t.ts turn,
      CASE WHEN t.id IN (SELECT o.turn_id FROM turn_parts o WHERE o.odd = 1 AND NOT (${q.within('o')}))
        THEN (SELECT c.ts FROM calls c INDEXED BY calls_turn WHERE c.turn_id = t.id AND c.counted = 1 AND ${q.within('c')} ORDER BY c.id LIMIT 1)
        WHEN t.user_message = '' AND t.provider_id = (SELECT id FROM providers WHERE name = 'claude') THEN NULL ELSE t.ts END ts FROM (
      SELECT d.session_id session, d.record, d.project_id project, min(d.first_ordinal) ordinal FROM session_day d WHERE ${q.within('d')} GROUP BY 1, 2, 3
    ) x CROSS JOIN turns t ON t.session_id = x.session AND t.ordinal = x.ordinal`).map(row => [partKey(row), cut.get(`${row.session} ${row.record} ${row.turn}`) ?? row.ts]))
  const times: number[] = []
  let done = ''
  for (const turn of turns) {
    const key = partKey(turn)
    if (key === done) continue
    const edit = firstEdit.get({ ...q.args, $turn: turn.id })
    if (!edit) continue
    done = key
    const start = begin.get(key)!
    if (start !== null) times.push(Math.max(0, Number(edit.ts) - start))
  }
  return times
}

function reworkedFiles(q: Scope, walk: Walk): Current['topReworkedFiles'] {
  // The reader of Claude takes the names of the tools and their steps from the same list, so its files are in turns that say they edit.
  const claude = [...q.tools].find(([, name]) => name === 'claude')?.[0] ?? -1
  const EDITED = `CROSS JOIN tool_calls t ON t.call_id = c.id AND t.kind = 'seq' WHERE c.counted = 1 AND ${q.within('c')} AND t.file_path <> '' AND t.tool IN (${EDITS})`
  const files = new Map<string, { sessions: Set<string>; edits: number; place: number; path: string }>()
  for (const row of all<{ session: number; record: number; project: number; file: string; edits: number }>(q, `SELECT u.session_id session, u.record, u.project_id project, x.file, sum(x.edits) edits
      FROM (SELECT c.turn_id turn, t.file_path file, count(*) edits FROM calls c INDEXED BY calls_day ${EDITED} AND +c.provider_id <> ${claude} GROUP BY 1, 2
        UNION ALL SELECT c.turn_id, t.file_path, count(*) FROM (SELECT o.turn_id id FROM turn_parts o WHERE o.has_edits = 1 AND ${q.within('o')} UNION ${resumed(q)}) x
          CROSS JOIN calls c INDEXED BY calls_turn ON c.turn_id = x.id ${EDITED} AND +c.provider_id = ${claude} GROUP BY 1, 2) x
      CROSS JOIN turns u ON u.id = x.turn GROUP BY 1, 2, 3, 4`)) {
    const { session, place, path } = walk.get(partKey(row))!
    if (session.isSidechain) continue
    // A file is shown as seen from the first folder that touched it.
    const name = normalizeSlashes(row.file)
    let file = files.get(name)
    if (!file) files.set(name, file = { sessions: new Set(), edits: 0, place, path })
    if (place < file.place) Object.assign(file, { place, path })
    file.sessions.add(session.sessionId)
    file.edits += row.edits
  }
  return buildTopReworkedFiles(rankReworkedFiles([...files].map(([name, file]) => ({ path: relativizePath(name, file.path), sessions: file.sessions.size, edits: file.edits }))))
}
