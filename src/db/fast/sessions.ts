// The sessions list read from the stored sums, equal to what aggregateSessions makes of the same sessions. Most sessions are read from
// their sums. The few the sums cannot tell exactly are built from their calls, one session at a time, by the code the old reports use.
// Undefined always means: use the existing reader.
import type { DatabaseSync } from 'node:sqlite'
import { toDateString } from '../../daily-cache.js'
import { billableOutputTokens } from '../../models.js'
import { buildSessionSummary, correlateCrossProviderPrSessions, mergeProjectsByCrossProviderKey, mergeProjectSplits, summarizeProject } from '../../parser.js'
import { buildSessionContributions, contributionPart, foldContributionRows, withContributions, type ContributionSegment, type SessionDrillRow } from '../../session-contributions.js'
import { costBasisShares, modelBreakdownKey } from '../../session-output.js'
import { foldSubagentRows, sessionEffortLabel, sessionRow, type SessionRow, type SessionTurnFacts } from '../../sessions-report.js'
import { toolOf } from '../../tools.js'
import type { ClassifiedTurn, CostBasis, ParsedApiCall, ProjectSummary, SessionSummary } from '../../types.js'
import { resolveWorkUnits, type WorkUnitResolution } from '../../work-units.js'
import { CALL_FLAGS } from '../../db-schema.js'
import { KEPT_BY_WRITER } from '../kept.js'
import { each } from '../rows.js'
import { claudeNames, claudeOf, monthsOf } from './folders.js'
import { linkReader, readLaunches, sessionsWithLinks, type Anchor } from './session-links.js'
import { all, close, foldersMove, onTheEdge, openScope, type FastRequest, type Scope } from './models.js'

const BASES = ['recorded', 'calculated', 'estimated', 'included', 'unpriced'] as const satisfies readonly CostBasis[]

/** The usage of one model of one session in one folder. */
type Part = {
  session: number; record: number; project: number; provider: number; model: number; route: string
  calls: number; cost: number; savings: number; input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number
  turns: number; first: number; last: number; ordinal: number
  estimatedCost: number; effortCalls: number; noEffortCalls: number; effortMin: string | null; effortMax: string | null
} & Record<(typeof BASES)[number], number>

/** One session in one folder, as the lists of the reports hold it. */
export type Slice = {
  session: number; ordinal: number; turnCount: number; place: number; position: number; name: string; split: number | null; account: number | null; agent: string | null
  path: string; folder: string; id: string; provider: number; directory: string | null; sidechain: number; description: string | null; role: 'root' | 'child' | null; source: number | null; retained: number | null; kept: number; claude: number
  /** From its record and its folder. */
  record: number; project: number; title: string | null; parent: string | null; rank: number | null; own: number; parts: Part[]; counted: number
}

type Loaded = {
  projects: ProjectSummary[]; rows: SessionRow[]; resolution: WorkUnitResolution
  /** The sessions read from their sums, for whoever needs their calls. `linked`: they name pull requests themselves. */
  q: Scope; stubs: Map<SessionSummary, Pick<Slice, 'session' | 'record' | 'project' | 'provider'> & { linked: boolean }>
}

const NONE: string[] = []
/** The turns of a session read from its sums: only the tool is asked of them. */
const TURNS_OF = new Map<string, ClassifiedTurn[]>()
const turnsOf = (provider: string) => {
  let turns = TURNS_OF.get(provider)
  if (!turns) TURNS_OF.set(provider, turns = [{ userMessage: '', assistantCalls: [{ provider } as ParsedApiCall], timestamp: '', sessionId: '', category: 'general', retries: 0, hasEdits: false }])
  return turns
}
const EMPTY = {
  firstTimestamp: '', lastTimestamp: '', totalCostUSD: 0, totalSavingsUSD: 0, totalInputTokens: 0, totalOutputTokens: 0, totalReasoningTokens: 0, totalCacheReadTokens: 0, totalCacheWriteTokens: 0, apiCalls: 0,
  turns: [], modelBreakdown: {}, toolBreakdown: {}, mcpBreakdown: {}, bashBreakdown: {}, categoryBreakdown: {} as SessionSummary['categoryBreakdown'], skillBreakdown: {}, subagentBreakdown: {},
}
const iso = (ms: number) => new Date(ms).toISOString()
function groupBy<K, V>(values: Iterable<V>, keyOf: (value: V) => K): Map<K, V[]> {
  const groups = new Map<K, V[]>()
  for (const value of values) {
    const key = keyOf(value), group = groups.get(key)
    if (group) group.push(value)
    else groups.set(key, [value])
  }
  return groups
}
const list = (values: Iterable<number>) => JSON.stringify([...new Set(values)])

// ---- What the database knows of the asked sessions

function readParts(q: Scope): Part[] {
  return all<Part>(q, `SELECT x.session_id session, x.record, x.project_id project, x.provider_id provider, x.model_id model, x.route,
      sum(x.calls) calls, sum(x.cost_usd) cost, sum(x.savings_usd) savings, sum(x.input_tokens) input, sum(x.output_tokens) output, sum(x.reasoning_tokens) reasoning,
      sum(x.cache_read_tokens) cacheRead, sum(x.cache_write_tokens) cacheWrite, sum(x.turns) turns, min(x.first_ts) first, max(x.last_ts) last, min(x.first_ordinal) ordinal,
      sum(x.cost_estimated_usd) estimatedCost, sum(x.effort_calls) effortCalls, sum(x.no_effort_calls) noEffortCalls, min(x.effort_min) effortMin, max(x.effort_max) effortMax,
      ${BASES.map(basis => `sum(x.cost_${basis}_usd) ${basis}`).join(', ')}
    FROM session_day x WHERE ${q.within('x')} GROUP BY 1, 2, 3, 4, 5, 6`)
}

function readSlices(q: Scope, parts: Part[]): Slice[] | undefined {
  const ids = list(parts.map(p => p.session))
  const listed = new Map<number, Slice[]>()
  for (const row of q.db.prepare(`SELECT s.id session, r.first_ordinal ordinal, r.turn_count turnCount, r.project_position place, r.position, r.name, r.is_primary split, r.account_id account,
      r.agent_id agent, j.path, j.name folder, s.native_id id, s.provider_id provider, s.working_directory directory, s.is_sidechain sidechain, s.agent_description description, s.lineage_role role, s.source_id source,
      CASE WHEN s.retained_since IS NULL OR ${KEPT_BY_WRITER} THEN NULL ELSE s.retained_since END retained, s.retained_since IS NOT NULL kept, p.name = 'claude' claude
    FROM json_each(?) i CROSS JOIN sessions s ON s.id = i.value CROSS JOIN providers p ON p.id = s.provider_id
    CROSS JOIN report_slices r ON r.session_id = s.id CROSS JOIN report_projects j ON j.position = r.project_position ORDER BY r.first_ordinal`).all(ids) as unknown as Slice[]) {
    const slices = listed.get(row.session)
    if (slices) slices.push(row)
    else listed.set(row.session, [row])
  }
  const records = new Map((q.db.prepare(`SELECT x.session_id session, x.record, x.title, x.parent_native_id parent, x.file_rank rank FROM json_each(?) i CROSS JOIN session_records x ON x.session_id = i.value`)
    .all(ids) as unknown as Array<Pick<Slice, 'session' | 'record' | 'title' | 'parent' | 'rank'>>).map(r => [`${r.session} ${r.record}`, r]))
  const owned = new Set((q.db.prepare(`SELECT x.session_id session, x.record, x.project_id project FROM json_each(?) i CROSS JOIN session_slices x ON x.session_id = i.value WHERE x.own = 1`)
    .all(ids) as Array<Record<string, number>>).map(r => `${r.session} ${r.record} ${r.project}`))
  const paths = new Map((q.db.prepare('SELECT id, path FROM projects').all() as Array<{ id: number; path: string }>).map(p => [p.id, p.path]))
  const slices = new Map<string, Slice>()
  const taken = new Set<Slice>()
  for (const part of parts) {
    const key = `${part.session} ${part.record} ${part.project}`
    let slice = slices.get(key)
    if (!slice) {
      const found = listed.get(part.session)?.find(s => part.ordinal >= s.ordinal && part.ordinal < s.ordinal + s.turnCount)
      // The lists of the reports and the sums tell different sessions, or another folder for one: a kept session stays in the list as it was.
      // Some tools name a folder in fewer words than the database (work/app for /work/app). There the list is what a report shows.
      if (!found || taken.has(found) || (found.kept || found.claude) && paths.get(part.project) !== found.path) return undefined
      taken.add(found)
      const record = records.get(`${part.session} ${part.record}`)
      slices.set(key, slice = Object.assign(found, {
        record: part.record, project: part.project, title: record?.title ?? null, parent: record?.parent ?? null, rank: record?.rank ?? null, own: owned.has(key) ? 1 : 0, parts: [], counted: 0,
      }))
    }
    slice.parts.push(part)
    slice.counted += part.turns
  }
  // The turns the sums leave out: those not wholly on the day of their message.
  for (const row of all<{ session: number; record: number; project: number; turns: number }>(q, `SELECT session, record, project, count(*) turns FROM (
      SELECT x.session_id session, x.record, x.project_id project FROM odd_turns x WHERE x.counted = 1 AND ${q.within('x')} GROUP BY x.turn_id HAVING sum(x.calls) > 0
    ) GROUP BY 1, 2, 3`)) {
    const slice = slices.get(`${row.session} ${row.record} ${row.project}`)
    if (!slice) return undefined
    slice.counted += row.turns
  }
  return [...slices.values()]
}

type ReadAnchor = Omit<Anchor, 'project'> & { project: number | null; path: string; name: string; rank: number; provider: number; sure: number }

/** Parents without usage in this range whose log is read all the same, for the pull requests of their subagents. They hold the place of the
 * folder their log lies in, also when they never worked there. */
function readAnchors(q: Scope, there: (log: string) => boolean): ReadAnchor[] {
  const { floor, months } = monthsOf(q, claudeOf(q))
  const logs = new Map<string, ReadAnchor>()
  for (const a of q.db.prepare(`SELECT a.session_id session, a.record, j.id project, coalesce(j.path, a.own_key) path, a.own_name name, a.file_rank rank, s.provider_id provider, s.native_id id,
      r.project_position place, r.position, r.is_primary split, s.last_ts >= ? sure
    FROM session_records a JOIN sessions s ON s.id = a.session_id LEFT JOIN projects j ON j.path_key = a.own_key
      JOIN report_slices r ON r.session_id = a.session_id JOIN turns t ON t.session_id = r.session_id AND t.ordinal = r.first_ordinal AND t.record = a.record
    WHERE a.spawn_anchor = 1 AND strftime('%Y-%m', s.first_ts / 1000, 'unixepoch') IN (SELECT value FROM json_each(?)) ORDER BY t.project_id IS j.id DESC, r.first_ordinal`)
    .all(floor, JSON.stringify(months)) as unknown as ReadAnchor[]) {
    const log = `${a.session} ${a.record}`
    if ((q.args.$tool === undefined || q.args.$tool === a.provider) && !there(log) && !logs.has(log)) logs.set(log, a)
  }
  return [...logs.values()]
}

// ---- Sessions built from their calls

type CallRow = {
  id: number; turn: number; ordinal: number; record: number; project: number; turnTs: number; turnText: string | null; category: ClassifiedTurn['category']; branch: string | null; goesOn: number; whole: number
  ts: number; text: string | null; key: Uint8Array | null; model: number; route: string | null; flags: number; cost: number; basis: CostBasis; estimated: number; savings: number; supplementary: number
  requests: number; effort: string | null; input: number; output: number; reasoning: number; cacheRead: number; cacheWrite: number
}
export type LightTurn = ClassifiedTurn & { id: number; ordinal: number; record: number; project: number }

/** The turns of a session in the range, with what a session row and a contribution are made of and nothing else. */
function turnReader(q: Scope) {
  const calls = q.db.prepare(`SELECT c.id, t.id turn, t.ordinal, t.record, t.project_id project, t.ts turnTs, t.ts_text turnText, t.category, t.git_branch branch, t.project_continuation goesOn, t.calls whole,
      c.ts, c.ts_text text, CASE WHEN $keys = 1 THEN CAST(c.dedup_key AS BLOB) END key, c.model_id model, c.route, c.report_flags flags, c.cost_usd cost, c.cost_basis basis, c.estimated_cost_usd estimated,
      c.savings_usd savings, c.supplementary, c.request_count requests, c.effort, c.input_tokens input, c.output_tokens output, c.reasoning_tokens reasoning, c.cache_read_tokens cacheRead, c.cache_write_tokens cacheWrite
    FROM calls c INDEXED BY calls_session CROSS JOIN turns t ON t.id = c.turn_id WHERE c.session_id = $session AND c.ts BETWEEN $start AND $end AND c.counted = 1 ORDER BY t.ordinal, c.id`)
  const pieces = q.db.prepare(`SELECT id, record, ts, project_continuation goesOn, calls FROM turns WHERE session_id = ? AND category <> 'background' ORDER BY ts, project_continuation, ordinal`)
  /** The turns of a session that are stored in pieces: the turn of each piece, and the calls of each turn. */
  const cutTurns = (session: number) => {
    const rows = pieces.all(session) as Array<{ id: number; record: number; ts: number; goesOn: number; calls: number }>
    const turnOf = new Map<number, string>()
    const calls = new Map<string, number>()
    if (!rows.some(row => row.goesOn)) return { turnOf, calls }
    // The pieces of a turn have the time of its message. A log can begin without one: then each piece has the time of its first call.
    const begun = new Set<string>(), first = new Map<number, string>()
    for (const row of rows) if (!row.goesOn) {
      begun.add(`${row.record} ${row.ts}`)
      if (!first.has(row.record)) first.set(row.record, `${row.record} ${row.ts}`)
    }
    for (const row of rows) {
      const own = `${row.record} ${row.ts}`, turn = begun.has(own) ? own : first.get(row.record) ?? own
      turnOf.set(row.id, turn)
      calls.set(turn, (calls.get(turn) ?? 0) + row.calls)
    }
    return { turnOf, calls }
  }
  return (session: number, provider: string, split: boolean): LightTurn[] => {
    const turns: LightTurn[] = []
    const whole = new Map<LightTurn, number>()
    let turn: LightTurn | undefined
    for (const r of each(calls, { $session: session, $start: +q.range.start, $end: +q.range.end, $keys: toolOf(provider) === 'grok' ? 1 : 0 }) as unknown as Iterable<CallRow>) {
      if (turn?.id !== r.turn) {
        turn = {
          id: r.turn, ordinal: r.ordinal, record: r.record, project: r.project, sessionId: '', userMessage: '', assistantCalls: [], timestamp: r.turnText ?? iso(r.turnTs), category: r.category, retries: 0, hasEdits: false,
          ...(r.branch && { gitBranch: r.branch }), ...(r.goesOn && { projectContinuation: true }),
        }
        turns.push(turn)
        whole.set(turn, r.whole)
      }
      const call: ParsedApiCall = {
        provider, model: q.models.get(r.model)!, timestamp: r.text ?? iso(r.ts), deduplicationKey: r.key ? Buffer.from(r.key).toString() : '', speed: 'standard', costUSD: r.cost,
        tools: NONE, mcpTools: NONE, skills: NONE, subagentTypes: NONE, bashCommands: NONE, hasAgentSpawn: false, hasPlanMode: false,
        usage: { inputTokens: r.input, outputTokens: r.output, reasoningTokens: r.reasoning, cacheCreationInputTokens: r.cacheWrite, cacheReadInputTokens: r.cacheRead, cachedInputTokens: 0, webSearchRequests: 0 },
      }
      if (r.flags & CALL_FLAGS.costBasis) call.costBasis = r.basis
      if (r.flags & CALL_FLAGS.estimated) call.isEstimated = true
      if (r.flags & CALL_FLAGS.estimatedCost) call.estimatedCostUSD = r.estimated
      if (r.flags & CALL_FLAGS.savings) call.savingsUSD = r.savings
      if (r.flags & CALL_FLAGS.requestCount) call.requestCount = r.requests
      if (r.supplementary) call.supplementaryAccounting = true
      if (r.effort) call.effort = r.effort
      if (r.route) call.route = r.route
      turn!.assistantCalls.push(call)
    }
    for (const t of turns) if (t.assistantCalls.length < whole.get(t)!) t.timestamp = t.assistantCalls[0]!.timestamp
    if (!split) return turns
    // A turn that went on in another folder is stored in pieces. The range cuts the turn before the folders do: its first call in the
    // range names its time, and the piece with that call counts as the turn.
    const { turnOf, calls: all } = cutTurns(session)
    const groups = groupBy(turns.filter(t => t.category !== 'background' && turnOf.has(t.id)), t => turnOf.get(t.id)!)
    for (const [key, group] of groups) {
      if (group.reduce((n, t) => n + t.assistantCalls.length, 0) === all.get(key)) continue
      const first = group.reduce((a, b) => Date.parse(b.assistantCalls[0]!.timestamp) < Date.parse(a.assistantCalls[0]!.timestamp) ? b : a)
      const { timestamp } = first.assistantCalls[0]!
      for (const t of group) {
        t.timestamp = timestamp
        if (t === first) delete t.projectContinuation
        else t.projectContinuation = true
      }
    }
    return turns
  }
}

// ---- The list

/** What only the calls can tell. */
function callsNeeded(q: Scope, slices: Slice[]): Set<number> {
  const needed = new Set<number>()
  const text = q.db.prepare('SELECT 1 FROM calls WHERE session_id = ? AND ts = ? AND ts_text IS NOT NULL AND counted = 1 LIMIT 1')
  for (const s of slices) {
    if (needed.has(s.session)) continue
    const sum = (key: 'cost' | 'estimatedCost' | (typeof BASES)[number]) => s.parts.reduce((n, p) => n + p[key], 0)
    const cost = sum('cost'), estimated = sum('estimatedCost')
    const based = BASES.reduce((n, basis) => n + sum(basis), 0)
    const from = Math.min(...s.parts.map(p => p.first)), to = Math.max(...s.parts.map(p => p.last))
    if (s.split !== null
      // Whether the session page can lay it out hangs on the keys of its calls.
      || toolOf(q.tools.get(s.provider)!) === 'grok'
      || cost !== based && !close(cost, based)
      || estimated > 0 && (close(estimated, cost * 0.01) || cost < 0.02 && onTheEdge(cost, 2))
      // The old way puts times in order by their text.
      || text.get(s.session, from) || text.get(s.session, to)) needed.add(s.session)
  }
  return needed
}

type Priced = { model: number; route: string | null; cost: number; basis: CostBasis; estimated: number }

/** A session as its sums tell it. */
function fromSums(q: Scope) {
  const inTurn = q.db.prepare(`SELECT c.model_id model, c.route FROM turns t CROSS JOIN calls c ON c.turn_id = t.id
    WHERE t.session_id = ? AND t.ordinal = ? AND c.counted = 1 AND c.ts BETWEEN ? AND ? ORDER BY c.id`)
  const priced = q.db.prepare(`SELECT c.cost_usd cost, c.cost_basis basis, c.estimated_cost_usd estimated FROM turns t CROSS JOIN calls c ON c.turn_id = t.id
    WHERE t.session_id = ? AND t.ordinal >= ? AND t.ordinal < ? AND c.counted = 1 AND c.cost_usd > 0 AND c.ts BETWEEN ? AND ? ORDER BY t.ordinal, c.id`)
  const range = [+q.range.start, +q.range.end] as const
  const keys = new Map<string, string>()
  const keyOf = (provider: string, model: number, route: string | null) => {
    const at = `${provider} ${model} ${route ?? ''}`
    let key = keys.get(at)
    if (key === undefined) keys.set(at, key = modelBreakdownKey({ provider, model: q.models.get(model)!, ...(route && { route }) })!)
    return key
  }
  return (s: Slice): { session: SessionSummary; facts: SessionTurnFacts } => {
    const provider = q.tools.get(s.provider)!
    const sum = (key: { [K in keyof Part]: Part[K] extends number ? K : never }[keyof Part]) => s.parts.reduce((n, p) => n + p[key], 0)
    // Models in the order of their first call.
    const parts = [...s.parts].sort((a, b) => a.ordinal - b.ordinal)
    const places = new Map<Part, number>()
    for (let i = 1; i < parts.length; i++) {
      if (parts[i]!.ordinal !== parts[i - 1]!.ordinal) continue
      const calls = inTurn.all(s.session, parts[i]!.ordinal, ...range) as unknown as Priced[]
      for (const part of [parts[i - 1]!, parts[i]!]) places.set(part, calls.findIndex(c => c.model === part.model && (c.route ?? '') === part.route))
    }
    parts.sort((a, b) => a.ordinal - b.ordinal || places.get(a)! - places.get(b)!)
    const models: SessionSummary['modelBreakdown'] = Object.create(null)
    for (const part of parts) models[keyOf(provider, part.model, part.route || null)] ??= {} as never
    const effort = [...s.parts.flatMap(p => p.effortCalls ? [p.effortMin!, p.effortMax!] : []), ...(sum('noEffortCalls') ? [undefined] : [])]
    const costs = BASES.map(basis => ({ costBasis: basis as CostBasis, costUSD: sum(basis) })).filter(c => c.costUSD > 0)
    if (costs.length > 1) {
      // The shares come in the order in which the session first had each.
      const seen: CostBasis[] = []
      const cheapest = Math.min(...s.parts.filter(p => p.cost > 0).map(p => p.ordinal))
      for (const c of each(priced, s.session, cheapest, s.ordinal + s.turnCount, ...range) as unknown as Iterable<Priced>) {
        const bases: CostBasis[] = c.basis !== 'estimated' ? [c.basis] : [...(c.estimated > 0 ? ['estimated' as const] : []), ...(c.cost - c.estimated > 0 ? ['calculated' as const] : [])]
        for (const basis of bases) if (!seen.includes(basis)) seen.push(basis)
        if (seen.length >= costs.length - 1) break
      }
      const rank = (basis: CostBasis) => seen.includes(basis) ? seen.indexOf(basis) : seen.length
      costs.sort((a, b) => rank(a.costBasis) - rank(b.costBasis))
    }
    const session = {
      sessionId: s.id, project: s.name, firstTimestamp: iso(Math.min(...s.parts.map(p => p.first))), lastTimestamp: iso(Math.max(...s.parts.map(p => p.last))),
      totalCostUSD: sum('cost'), totalSavingsUSD: sum('savings'), totalEstimatedCostUSD: sum('estimatedCost'), totalInputTokens: sum('input'), totalOutputTokens: sum('output'),
      totalReasoningTokens: sum('reasoning'), totalCacheReadTokens: sum('cacheRead'), totalCacheWriteTokens: sum('cacheWrite'), apiCalls: sum('calls'),
      turns: turnsOf(provider), modelBreakdown: models, toolBreakdown: {}, mcpBreakdown: {}, bashBreakdown: {}, categoryBreakdown: {} as SessionSummary['categoryBreakdown'], skillBreakdown: {}, subagentBreakdown: {},
    }
    return {
      session,
      facts: {
        provider: toolOf(provider), turns: s.counted, outputTokens: billableOutputTokens(provider, session.totalOutputTokens, session.totalReasoningTokens),
        costBasis: costBasisShares(costs), effort: sessionEffortLabel(effort.map(level => ({ effort: level }) as ParsedApiCall)),
      },
    }
  }
}

function accountReader(q: Scope) {
  const accounts = new Map((q.db.prepare('SELECT id, account_key hash, label, plan FROM accounts').all() as unknown as Array<{ id: number; hash: string; label: string; plan: string | null }>).map(a => [a.id, a]))
  const at = q.db.prepare('SELECT account_id account FROM calls WHERE session_id = ? AND ts = ? AND counted = 1 AND account_id IS NOT NULL ORDER BY id LIMIT 1')
  /** A session is shown under the account that was in use at its first call of the range. */
  return (slice: Slice, session: SessionSummary): SessionSummary['identity'] => {
    if (slice.account === null) return undefined
    const { hash, label, plan } = accounts.get(Number(at.get(slice.session, Date.parse(session.firstTimestamp))?.['account'] ?? slice.account))!
    return { hash, label, ...(plan && { plan }) }
  }
}

/** `links`: with the pull requests, which only the contributions show. */
function load(db: DatabaseSync, request: FastRequest, links = false): Loaded | undefined {
  if (request.route || request.billing || request.days) return undefined
  const q = openScope(db, request)
  // A folder that moved, or a folder of a log that counts to another one in this range, has another name than the one stored.
  if (!q || q.moved || foldersMove(q)) return undefined
  const hidden = q.args.$hidden
  if (hidden !== undefined && db.prepare('SELECT 1 FROM session_day WHERE provider_id IN (SELECT value FROM json_each(?)) AND day BETWEEN ? AND ? LIMIT 1').get(hidden, q.from, q.to)) return undefined
  const slices = readSlices(q, readParts(q))
  if (!slices || slices.some(s => !q.models.has(s.parts[0]!.model))) return undefined
  const claude = (s: Slice) => q.tools.get(s.provider) === 'claude'
  const used = new Set(slices.filter(claude).map(s => s.project))
  const names = used.size ? claudeNames(q, slices.find(claude)!.provider, used) : new Map<number, never>()
  if (!names) return undefined
  const ownNames = new Map<string, string>()
  for (const r of db.prepare('SELECT session_id session, record, own_name name FROM session_records WHERE own_name IS NOT NULL').all() as Array<{ session: number; record: number; name: string }>) ownNames.set(`${r.session} ${r.record}`, r.name)
  for (const s of slices) {
    const named = claude(s) ? names.get(s.project) : undefined
    if (named) s.name = s.own ? ownNames.get(`${s.session} ${s.record}`) ?? s.name : named.name
  }
  const turns = turnReader(q)
  const sums = fromSums(q)
  const account = accountReader(q)
  const exact = callsNeeded(q, slices)
  const linked = links ? sessionsWithLinks(db) : new Set<number>()
  const linksOf = linkReader(q)
  const agents = new Map<string, Set<string>>()
  if (links) for (const s of slices) if (s.sidechain && s.parent) agents.set(s.parent, (agents.get(s.parent) ?? new Set()).add(s.agent ?? s.id))
  const bySession = groupBy(slices, s => s.session)
  const made = new Map<Slice, { session: SessionSummary; facts?: SessionTurnFacts }>()

  const decorate = (s: Slice, session: SessionSummary) => {
    if (s.title !== null) session.title = s.title
    if (s.directory) session.workingDirectory = s.directory
    if (s.agent) session.agentId = s.agent
    if (s.sidechain) session.isSidechain = true
    if (s.sidechain && s.parent) session.parentSessionId = s.parent
    if (s.sidechain) session.agentDescription = (s.description ?? '').trim()
    if (s.retained !== null) session.retained = { since: toDateString(new Date(s.retained)) }
    if (s.role) session.lineage = { role: s.role, evidence: 'provider-recorded', ...(s.parent && { parentSessionId: s.parent }) }
    const identity = account(s, session)
    if (identity) session.identity = identity
  }
  const build = (id: number) => {
    const own = bySession.get(id)!
    const provider = q.tools.get(own[0]!.provider)!
    const read = turns(id, provider, own.some(s => s.split !== null))
    if (linked.has(id)) linksOf.turns(id, read)
    for (const s of own) {
      const session = buildSessionSummary(s.id, s.name, read.filter(t => t.record === s.record && t.project === s.project))
      decorate(s, session)
      made.set(s, { session })
    }
    if (linked.has(id)) for (const group of groupBy(own, s => s.record).values()) linksOf.log(group.map(slice => ({ slice, session: made.get(slice)!.session })), provider, parent => agents.get(parent))
    for (const group of groupBy(own.filter(s => s.split !== null), s => s.record).values()) {
      if (group.length < 2) continue
      // The main folder holds the most cost, of equal ones the first the session worked in.
      group.sort((a, b) => a.parts.reduce((n, p) => Math.min(n, p.first), Infinity) - b.parts.reduce((n, p) => Math.min(n, p.first), Infinity) || a.ordinal - b.ordinal)
      const main = group.reduce((best, s) => made.get(s)!.session.totalCostUSD > made.get(best)!.session.totalCostUSD ? s : best)
      for (const s of group) made.get(s)!.session.projectSplit = { primaryProject: main.name, primaryProjectPath: main.path, primary: s === main }
    }
  }
  for (const id of exact) build(id)
  for (const s of slices) {
    if (exact.has(s.session)) continue
    const row = sums(s)
    decorate(s, row.session)
    made.set(s, row)
    if (linked.has(s.session)) {
      row.session.turns = linksOf.starts(s, q.tools.get(s.provider)!)
      linksOf.turns(s.session, row.session.turns as LightTurn[])
      linksOf.log([{ slice: s, session: row.session }], q.tools.get(s.provider)!, parent => agents.get(parent))
    // Its own turn, for the pull request it may be given and the prompt that says so.
    } else if (links) row.session.turns = [{ ...row.session.turns[0]! }]
  }

  // The folders as each tool's reader lists them: Claude's in the order in which its logs reach them, then those of the other tools.
  const listed = [...slices].sort((a, b) => a.place - b.place || a.position - b.position)
  const keyOf = (s: Slice) => claude(s) ? `claude ${s.project}` : `${s.provider} ${s.place}`
  const folders = new Map<string, { claude: boolean; rank: number; first: number; place: number; name: string; path: string; slices: Slice[]; anchors: SessionSummary[] }>()
  for (const s of listed) {
    let folder = folders.get(keyOf(s))
    if (!folder) {
      const named = claude(s) ? names.get(s.project) : undefined
      folders.set(keyOf(s), folder = { claude: claude(s), rank: named?.rank ?? Infinity, first: Infinity, place: s.place, name: named?.name ?? (claude(s) ? s.folder : s.name), path: s.path, slices: [], anchors: [] })
    }
    folder.slices.push(s)
    folder.first = Math.min(folder.first, ...s.parts.map(p => p.first))
  }
  const logs = new Set(slices.map(s => `${s.session} ${s.record}`))
  for (const a of readAnchors(q, log => logs.has(log))) {
    const parent = links && agents.has(a.id)
    // Whether the report knows this parent hangs on the other logs of its month; where it puts one without a folder, on those of its directory.
    if (!a.sure || a.path.startsWith('slug:')) {
      if (parent) return undefined
      continue
    }
    const key = `claude ${a.project ?? a.path}`
    let folder = folders.get(key)
    if (!folder) {
      const { name, rank } = names.get(a.project!) ?? a
      folders.set(key, folder = { claude: true, rank, first: Infinity, place: 0, name, path: a.path, slices: [], anchors: [] })
    }
    if (parent) folder.anchors.push(linksOf.anchor(a, { ...EMPTY, sessionId: a.id, project: '' }, parent => agents.get(parent)))
  }
  const inOrder = [...folders.values()].sort((a, b) => Number(b.claude) - Number(a.claude) || (a.claude ? a.rank - b.rank || a.first - b.first : a.place - b.place))
  const merge = () => [...mergeProjectsByCrossProviderKey(inOrder.map(f => summarizeProject(f.name, f.path, f.slices.map(s => made.get(s)!.session), f.anchors))).values()].sort((a, b) => b.totalCostUSD - a.totalCostUSD)
  let merged = merge()
  // Two folders of nearly the same cost: only the sums added call by call, as the old way does, say which comes first.
  const near = (from: ProjectSummary[]) => new Set(from.flatMap((p, i) => i > 0 && close(p.totalCostUSD, from[i - 1]!.totalCostUSD) ? [...from[i - 1]!.sessions, ...p.sessions] : []))
  const unsure = near(merged)
  if (unsure.size) {
    for (const s of slices) if (unsure.has(made.get(s)!.session) && !exact.has(s.session)) exact.add(s.session)
    for (const id of exact) build(id)
    merged = merge()
  }
  // Of folders with the same cost the one read first comes first. For other tools than Claude the database knows that only when they cost the same in all.
  const sliceOf = new Map(slices.map(s => [made.get(s)!.session, s]))
  const total = db.prepare('SELECT sum(cost_usd) cost FROM session_day WHERE project_id = ?')
  for (let i = 1; i < merged.length; i++) {
    const [a, b] = [merged[i - 1]!, merged[i]!]
    if (a.totalCostUSD !== b.totalCostUSD) continue
    const [x, y] = [a, b].map(p => p.sessions.map(session => sliceOf.get(session)!))
    if (x!.some(claude) && y!.some(claude) || !x!.length || !y!.length) continue
    if (x![0]!.project === y![0]!.project || Number(total.get(x![0]!.project)?.['cost']) !== Number(total.get(y![0]!.project)?.['cost'])) return undefined
  }
  if (shuffled(q, listed.filter(s => !claude(s)))) return undefined

  // A session can name pull requests on other days only. In these it takes those of the session that launched it, like one that names none.
  const naming = new Set(slices.map(s => made.get(s)!.session).filter(session => session.prLinks?.length))
  if (links) {
    readLaunches(q, listed.map(slice => ({ slice, session: made.get(slice)!.session, tool: q.tools.get(slice.provider)! })))
    correlateCrossProviderPrSessions(merged)
  }
  const projects = mergeProjectSplits(merged)
  const facts = new Map([...made.values()].map(m => [m.session, m.facts]))
  const rows = projects.flatMap(project => project.sessions.map(session => sessionRow(session, project, facts.get(session))))
  let i = 0
  const resolution = resolveWorkUnits(projects.flatMap(project => project.sessions.map(session => ({ sessionId: session.sessionId, provider: rows[i++]!.provider, lineage: session.lineage }))))
  // What only led to the rows and the links goes. For the parts of a report this waits in memory.
  const stubs: Loaded['stubs'] = new Map()
  if (links) for (const [session, { session: id, record, project, provider }] of sliceOf) {
    if (!facts.get(session)) continue
    stubs.set(session, { session: id, record, project, provider, linked: naming.has(session) })
    session.turns = turnsOf(q.tools.get(provider)!)
    delete session.spawnPrSets
    delete session.agentSpawnLinks
  }
  return { projects, rows, resolution, q, stubs }
}

/** Gives a session its turns and calls. */
function wholeReader({ q, stubs }: Loaded) {
  const turns = turnReader(q)
  const linksOf = linkReader(q)
  return (session: SessionSummary): SessionSummary => {
    const s = stubs.get(session)
    if (!s) return session
    const read = turns(s.session, q.tools.get(s.provider)!, false).filter(t => t.record === s.record && t.project === s.project)
    if (s.linked) linksOf.turns(s.session, read)
    // Another session lent it these, from its first turn on.
    else if (session.prLinks) read[0]!.prRefs = session.prLinks
    return { ...session, turns: read }
  }
}

/** One store can hold many sessions, listed as their first turns come in it. A range that cuts the start of one can put it behind another. */
function shuffled(q: Scope, slices: Slice[]): boolean {
  const stores = [...groupBy(slices.filter(s => s.source !== null), s => `${s.source} ${s.place}`).values()].filter(group => group.length > 1)
  if (!stores.length) return false
  const before = q.db.prepare('SELECT 1 FROM session_day WHERE session_id = ? AND day < ? LIMIT 1')
  const first = (s: Slice) => s.parts.reduce((n, p) => Math.min(n, p.first), Infinity)
  return stores.some(group => {
    let latest = -Infinity
    for (const s of group) {
      if (first(s) < latest) return group.some(cut => before.get(cut.session, q.from))
      latest = Math.max(latest, first(s))
    }
    return false
  })
}

/** The rows of `sessions --format json`. */
export function fastSessions(db: DatabaseSync, request: FastRequest): SessionRow[] | undefined {
  const loaded = load(db, request)
  return loaded && foldSubagentRows(loaded.rows, loaded.resolution)
}

/** The rows of `sessions --format json --contributions`. With a part only the rows of that part have their segments. */
export function fastContributions(db: DatabaseSync, request: FastRequest, part?: { index: number; count: number }): SessionDrillRow[] | undefined {
  const loaded = part ? forParts(db, request, part) : load(db, request, true)
  if (!loaded) return undefined
  // Which segments a row shows is told before they are read, so the calls of one session at a time are in memory.
  const sessionOf = new Map<ContributionSegment, SessionSummary>()
  const promised = withContributions(loaded.rows, loaded.projects, session => {
    const segment = {} as ContributionSegment
    sessionOf.set(segment, session)
    return { segments: [segment] }
  })
  const whole = wholeReader(loaded)
  return foldContributionRows(promised, loaded.resolution).map(row => {
    if (!row.contributions || part && contributionPart(row, part.count) !== part.index) return row
    return { ...row, contributions: { segments: row.contributions.segments.flatMap(segment => buildSessionContributions(whole(sessionOf.get(segment)!)).segments) } }
  })
}

/** The parts of one report are asked one after the other over one connection, so what they have in common is read once. */
const common = new WeakMap<DatabaseSync, { key: string; loaded: Loaded }>()

function forParts(db: DatabaseSync, request: FastRequest, { index, count }: { index: number; count: number }): Loaded | undefined {
  const states = db.prepare("SELECT key, value FROM state WHERE key IN ('snapshot:generation', 'snapshot:ready', 'input-fact:config') ORDER BY key").all()
  const key = JSON.stringify([states, request])
  const there = common.get(db)
  const loaded = there?.key === key ? there.loaded : load(db, request, true)
  if (loaded && index < count - 1) common.set(db, { key, loaded })
  else common.delete(db)
  return loaded
}
