// The sessions of a request read from the stored sums: every folder, session, day and model of the existing reader (db/projects.ts),
// but one call for all calls of a model on a day, and one turn for a day and branch. What counts turns, prompts or tools finds nothing here.
import type { DatabaseSync } from 'node:sqlite'
import { claudeConfigSourceId } from '../../providers/claude.js'
import type { ClassifiedTurn, DateRange, ParsedApiCall, ProjectSummary, SessionSourceMetadata, SessionSummary } from '../../types.js'
import { isProxiedPath } from '../../models.js'
import { buildSessionSummary, mergeProjectsByCrossProviderKey, summarizeProject } from '../../parser.js'
import { readIdentities } from '../identity.js'
import { reconcileSlices } from '../projects.js'
import { claudeNames, parentUnsure } from './folders.js'
import { all, type Scope } from './models.js'

/** What one session did in one folder. */
export type Part = {
  place: number; position: number; session: number; record: number; project: number; native: string; tool: string; sidechain: number
  name: string; ownName: string | null; own: number | null; rangeName: string | null; folder: string; path: string; cwd: string | null
  agentName: string | null; agentStarted: number | null; parent: string | null; role: 'root' | 'child' | null
  kind: SessionSourceMetadata['kind'] | null; sourceId: string; sourceLabel: string; sourcePath: string
  account: string | null; accountLabel: string; plan: string | null
  primary: number | null; primaryName: string; primaryPath: string; anchor: number
}
type Sums = {
  session: number; record: number; project: number; day: number; model: number; route: string | null; branch: string; calls: number; cost: number; savings: number
  input: number; output: number; thinking: number; written: number; read: number; cached: number; web: number; estimated: number; first: number; last: number; id: number
}

export type Light = {
  projects: ProjectSummary[]
  /** By `session record project`, the session made of it. */
  sessions: Map<string, SessionSummary>
}

export const partKey = (row: { session: number; record: number; project: number }) => `${row.session} ${row.record} ${row.project}`
const iso = (ms: number) => new Date(ms).toISOString()
const NONE: never[] = []

const COLUMNS = `r.project_position place, r.position, r.session_id session, t.record, t.project_id project, s.native_id native, p.name tool, s.is_sidechain sidechain,
  r.name, sr.own_name ownName, sl.own, rn.name rangeName, j.name folder, j.path, s.working_directory cwd, s.agent_name agentName, s.agent_started_at agentStarted,
  sr.parent_native_id parent, s.lineage_role role, r.source_kind kind, r.source_key sourceId, r.source_label sourceLabel, r.source_path sourcePath,
  a.account_key account, a.label accountLabel, a.plan, r.is_primary "primary", r.primary_project primaryName, r.primary_path primaryPath`
const JOINS = `CROSS JOIN sessions s ON s.id = r.session_id CROSS JOIN providers p ON p.id = s.provider_id CROSS JOIN report_projects j ON j.position = r.project_position
  LEFT JOIN session_records sr ON sr.session_id = r.session_id AND sr.record = t.record
  LEFT JOIN session_slices sl ON sl.session_id = r.session_id AND sl.record = t.record AND sl.project_id = t.project_id
  LEFT JOIN rn ON rn.provider_id = s.provider_id AND rn.project_id = t.project_id
  LEFT JOIN accounts a ON a.id = r.account_id`

/** The parts with usage in the request, and the parents without any whose helpers may have some, in the order of the reports. */
function readParts(q: Scope, claude: number | undefined): Part[] {
  const parts = all<Part>(q, `WITH x AS MATERIALIZED (SELECT DISTINCT d.session_id, d.record, d.project_id FROM session_day d WHERE ${q.within('d')})
    SELECT ${COLUMNS}, 0 anchor FROM x CROSS JOIN report_slices r ON r.session_id = x.session_id
      CROSS JOIN turns t ON t.session_id = r.session_id AND t.ordinal = r.first_ordinal AND t.record = x.record AND t.project_id = x.project_id ${JOINS}`)
  if (claude !== undefined) {
    // Session shards cover months of UTC and keep the one before, for the parents.
    const { start, end } = q.range
    const present = new Set(parts.map(part => part.session))
    parts.push(...(q.db.prepare(`SELECT ${COLUMNS}, 1 anchor FROM session_records x CROSS JOIN report_slices r ON r.session_id = x.session_id
      CROSS JOIN turns t ON t.session_id = r.session_id AND t.ordinal = r.first_ordinal AND t.record = x.record ${JOINS}
      WHERE x.spawn_anchor = 1 AND sl.own = 1 AND s.last_ts >= ? AND s.first_ts < ?
        AND EXISTS (SELECT 1 FROM report_prs u WHERE u.project_position = r.project_position AND u.position = r.position AND u.spawn_key <> '')
        AND EXISTS (SELECT 1 FROM report_prs u WHERE u.project_position = r.project_position AND u.position = r.position AND u.spawn_key = '')`)
      .all(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() - 1, 1), Date.UTC(end.getUTCFullYear(), end.getUTCMonth() + 1, 1)) as Part[])
      .filter(part => !present.has(part.session)))
  }
  return parts.sort((a, b) => a.place - b.place || a.position - b.position)
}

const TOKENS = `sum(%s.cost_usd) cost, sum(%s.savings_usd) savings, sum(%s.input_tokens) input, sum(%s.output_tokens) output, sum(%s.reasoning_tokens) thinking,
  sum(%s.cache_write_tokens) written, sum(%s.cache_read_tokens) read, sum(%s.cached_input_tokens) cached, sum(%s.web_search_requests) web`
const tokens = (table: string) => TOKENS.replaceAll('%s', table)

/** The calls of one part on one day, each with the branch its turn has or goes on with. */
function singleCalls(q: Scope, part: Part): Sums[] {
  const rows = all<Sums & { turn: number }>({ ...q, args: {} }, `SELECT c.session_id session, t.record, t.project_id project, c.day, c.model_id model, coalesce(c.route, '') route,
      coalesce(t.git_branch, '') branch, CASE WHEN c.supplementary = 1 THEN 0 WHEN c.request_count > 0 THEN c.request_count ELSE 1 END calls,
      c.cost_usd cost, c.savings_usd savings, c.input_tokens input, c.output_tokens output, c.reasoning_tokens thinking, c.cache_write_tokens written,
      c.cache_read_tokens read, c.cached_input_tokens cached, c.web_search_requests web, c.estimated_cost_usd estimated, c.ts first, c.ts last, c.id
    FROM turns t CROSS JOIN calls c ON c.turn_id = t.id WHERE t.session_id = $session AND t.record = $record AND t.project_id = $project AND c.counted = 1
    ORDER BY t.ordinal, c.id`, { $session: part.session, $record: part.record, $project: part.project })
  let branch = ''
  return rows.filter(row => {
    // The branch of a turn outside the request is not known to the reports.
    if (row.day < q.from || row.day > q.to || q.days && !q.days.has(row.day)) return false
    if (row.branch) branch = row.branch
    row.branch = branch
    return true
  })
}

/** Undefined: a folder of the request has a name the database cannot tell for certain. */
export function readLight(q: Scope): Light | undefined {
  const { db } = q
  // Only Claude has helpers and folders named by the days of the request.
  const claude = [...q.tools].find(([id, name]) => name === 'claude' && q.asks(id))?.[0]
  if (!claudeNames(q, claude ?? -1) || claude !== undefined && parentUnsure(q, claude)) return undefined
  const parts = readParts(q, claude)
  const rows = new Map<string, Sums[]>()
  for (const row of all<Sums>(q, `SELECT d.session_id session, d.record, d.project_id project, d.day, d.model_id model, d.route, d.git_branch branch, sum(d.calls) calls,
      ${tokens('d')}, sum(d.cost_estimated_usd) estimated, min(d.first_ts) first, max(d.last_ts) last, min(d.first_call_id) id
    FROM session_day d WHERE ${q.within('d')} GROUP BY 1, 2, 3, 4, 5, 6, 7 ORDER BY id`)) {
    const key = partKey(row)
    const list = rows.get(key)
    if (list) list.push(row)
    else rows.set(key, [row])
  }

  // A turn without a branch goes on with the one before it. A log without any branch has no branches at all.
  const unnamed = parts.filter(part => !part.anchor && rows.get(partKey(part))!.some(row => !row.branch))
  const branches = !unnamed.length ? [] : db.prepare(`SELECT DISTINCT t.session_id session, t.record, t.project_id project FROM json_each(?) x
    CROSS JOIN turns t ON t.session_id = x.value WHERE t.git_branch <> '' AND NOT (t.calls = 0 AND EXISTS (SELECT 1 FROM calls c WHERE c.turn_id = t.id))`)
    .all(JSON.stringify([...new Set(unnamed.map(part => part.session))])) as Array<{ session: number; record: number; project: number }>
  const branched = new Set(branches.map(partKey))
  // Of a whole log of Claude, whichever folder its turns are in, and of no other tool.
  const logKey = (row: { session: number; record: number }) => `${row.session} ${row.record}`
  const named = new Set(branches.map(logKey))
  // Whoever changes the account on a day has calls of both on it.
  const log = readIdentities(db)
  const marks = (part: Part) => part.account === null || !log ? NONE
    : log.entries.filter(entry => part.kind !== 'claude-config' ? !entry.configDir : entry.configDir === (log.configKeys === 'source-id' ? claudeConfigSourceId(part.sourcePath) : part.sourcePath))
      .map(entry => Date.parse(entry.observedAt))

  const sessions = new Map<string, SessionSummary>()
  const folders = new Map<number, { project: string; path: string; sessions: SessionSummary[]; anchors: SessionSummary[] }>()
  for (const part of parts) {
    const key = partKey(part)
    let sums = part.anchor ? [] : rows.get(key)!
    const changes = marks(part)
    if (branched.has(key) && sums.some(row => !row.branch) || sums.some(row => changes.some(at => at > row.first && at <= row.last))) sums = singleCalls(q, part)
    if (part.tool === 'claude' && part.rangeName) {
      part.folder = part.rangeName
      part.name = part.own ? part.ownName ?? part.name : part.rangeName
    }
    const session = sessionOf(q, part, sums)
    if (part.tool === 'claude' && (named.has(logKey(part)) || sums.some(row => row.branch))) session.everHadBranch = true
    let folder = folders.get(part.place)
    if (!folder) folders.set(part.place, folder = { project: part.folder, path: part.path, sessions: [], anchors: [] })
    folder[part.anchor ? 'anchors' : 'sessions'].push(session)
    if (!part.anchor) sessions.set(key, session)
  }
  const projects = [...folders.values()].map(folder => summarizeProject(folder.project, folder.path, folder.sessions, folder.anchors))
  reconcileSlices(projects)
  const merged = [...mergeProjectsByCrossProviderKey(projects).values()]
  for (const project of merged) project.totalProxiedCostUSD = isProxiedPath(project.projectPath) ? project.totalCostUSD : 0
  return { projects: merged.sort((a, b) => b.totalCostUSD - a.totalCostUSD), sessions }
}

function sessionOf(q: Scope, part: Part, rows: Sums[]): SessionSummary {
  const turns = new Map<string, ClassifiedTurn>()
  for (const row of rows) {
    const key = `${row.day} ${row.branch}`
    let turn = turns.get(key)
    if (!turn) {
      turn = { sessionId: part.native, userMessage: '', assistantCalls: [], timestamp: iso(row.first), category: 'general', retries: 0, hasEdits: false, ...(row.branch ? { gitBranch: row.branch } : {}) }
      turns.set(key, turn)
    }
    turn.assistantCalls.push(...callsOf(part.tool, q.models.get(row.model)!, row))
  }
  const source = part.kind ? { kind: part.kind, id: part.sourceId, path: part.sourcePath, label: part.sourceLabel } : undefined
  const session = buildSessionSummary(part.native, part.name, [...turns.values()], undefined, source)
  if (part.cwd) session.workingDirectory = part.cwd
  if (part.agentName) session.agentName = part.agentName
  if (part.agentStarted !== null) session.agentStartedAt = iso(part.agentStarted)
  if (part.sidechain) {
    session.isSidechain = true
    if (part.parent) session.parentSessionId = part.parent
  }
  if (part.role) session.lineage = { role: part.role, evidence: 'provider-recorded', ...(part.parent && { parentSessionId: part.parent }) }
  if (part.account) session.identity = { hash: part.account, label: part.accountLabel, ...(part.plan && { plan: part.plan }) }
  if (part.primary !== null) session.projectSplit = { primaryProject: part.primaryName, primaryProjectPath: part.primaryPath, primary: !!part.primary }
  return session
}

/** All calls of a model on a day as one, and an empty one at the time of the last. */
function callsOf(provider: string, model: string, row: Sums): ParsedApiCall[] {
  const call: ParsedApiCall = {
    provider, model, ...(row.route ? { route: row.route } : {}), timestamp: iso(row.first), deduplicationKey: `${row.id}`, speed: 'standard', costUSD: row.cost, costBasis: 'calculated', savingsUSD: row.savings,
    ...(row.estimated > 0 ? { isEstimated: true, estimatedCostUSD: row.estimated } : {}), ...(row.calls > 0 ? { requestCount: row.calls } : { supplementaryAccounting: true }),
    tools: NONE, mcpTools: NONE, skills: NONE, subagentTypes: NONE, bashCommands: NONE, hasAgentSpawn: false, hasPlanMode: false,
    usage: { inputTokens: row.input, outputTokens: row.output, reasoningTokens: row.thinking, cacheCreationInputTokens: row.written, cacheReadInputTokens: row.read, cachedInputTokens: row.cached, webSearchRequests: row.web },
  }
  if (row.last <= row.first) return [call]
  return [call, { ...call, timestamp: iso(row.last), costUSD: 0, savingsUSD: 0, isEstimated: false, estimatedCostUSD: 0, requestCount: undefined, supplementaryAccounting: true,
    usage: { inputTokens: 0, outputTokens: 0, reasoningTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0, cachedInputTokens: 0, webSearchRequests: 0 } }]
}
